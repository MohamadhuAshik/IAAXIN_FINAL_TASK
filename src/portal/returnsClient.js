/**
 * GST Returns (taxpayer) API: OTP-based session, GSTN encryption, and the return endpoints used
 * for GSTR-1, GSTR-2A, GSTR-2B, GSTR-3B and IMS.
 * Port of api_classes/taxpayer_base.py (TaxpayerAuthenticate, TaxpayerBaseAPI, FilesAPI) and
 * api_classes/taxpayer_returns.py (ReturnsAPI, GSTR1API, GSTR2aAPI, GSTR2bAPI, GSTR3bAPI, IMSAPI).
 *
 * Sessions: the portal sends an OTP to the taxpayer's registered mobile. requestOtp() starts it,
 * the user types the OTP into NDE, authenticate(otp) creates a session (default 6 h on the portal),
 * which is stored in the session store and refreshed with refreshToken(). Any call without a valid
 * session throws OtpRequiredError so the UI can ask for the OTP and retry.
 */
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { aesEncrypt, aesDecrypt, hmacSha256, rsaEncrypt } from './crypto.js';
import { MemorySessionStore } from './sessionStore.js';
import { GstApiError, GstServerError } from './client.js';

export class OtpRequiredError extends GstApiError {
  constructor(message = 'OTP required: an OTP has been sent to the mobile number registered on the GST portal', extra = {}) {
    super(message, { api: 'GST Returns', ...extra }); this.name = 'OtpRequiredError'; this.code = 'OTP_REQUIRED';
  }
}
export class InvalidOtpError extends GstApiError {
  constructor(message = 'Invalid or expired OTP', extra = {}) { super(message, { api: 'GST Returns', ...extra }); this.name = 'InvalidOtpError'; this.code = 'INVALID_OTP'; }
}

/** IGNORED_ERROR_CODES of TaxpayerAuthenticate + TaxpayerBaseAPI + ReturnsAPI */
export const IGNORED_ERROR_CODES = {
  RETOTPREQUEST: 'otp_requested', EVCREQUEST: 'otp_requested', AUTH158: 'authorization_failed', AUTH4033: 'invalid_otp',
  AUTH4038: 'authorization_failed', OTP0011: 'authorization_failed', TEC4002: 'invalid_public_key',
  RET13506: 'OTP is either expired or incorrect', RET00003: 'Return Form already ready to be filed',
  RET09001: 'Latest Summary is not available. Please generate summary and try again.',
  'RT-R1R3BAV-1007': 'authorization_failed',
  RET11416: 'no_docs_found', RET12501: 'no_docs_found', RET13508: 'no_docs_found', RET13509: 'no_docs_found', RET13510: 'no_docs_found',
  RET2B1023: 'not_generated', RET2B1016: 'no_docs_found', 'RT-3BAS1009': 'no_docs_found', RET11417: 'no_docs_found', RETWEB_04: 'no_docs_found',
  RET2B1018: 'requested_before_cutoff_date', RTN_24: 'queued', RET11402: 'authorization_failed', RET2B1010: 'authorization_failed',
  'GTR2B-002': 'not_generated', 'GTR2B-001': 'not_applicable', IMS2005: 'not_needed', 'RTNECO-01': 'not_applicable',
};

/** utils.merge_dicts: dicts recurse, lists join, numbers add, null never erases, else d2 wins */
export function mergeDicts(d1, d2) {
  for (const k of new Set([...Object.keys(d1), ...Object.keys(d2)])) {
    if (k in d2 && k in d1) {
      const a = d1[k]; const b = d2[k];
      if (a && b && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) mergeDicts(a, b);
      else if (Array.isArray(a) && Array.isArray(b)) d1[k] = [...a, ...b];
      else if (typeof a === 'number' && typeof b === 'number') d1[k] = a + b;
      else if (b === null || b === undefined) continue;
      else d1[k] = structuredClone(b);
    } else if (k in d2) d1[k] = structuredClone(d2[k]);
  }
  return d1;
}

/** utils.tar_gz_bytes_to_data: first *.json inside a .tar.gz (ustar, GNU long names, PAX paths) */
export function tarGzFirstJson(buf) {
  const tar = zlib.gunzipSync(buf);
  const str = (a, b) => tar.subarray(a, b).toString('utf8').replace(/\0.*$/s, '');
  let nextName = null;
  for (let off = 0; off + 512 <= tar.length;) {
    if (tar.subarray(off, off + 512).every((b) => b === 0)) break;
    const size = parseInt(str(off + 124, off + 136).trim() || '0', 8);
    const type = String.fromCharCode(tar[off + 156] || 48);
    const body = tar.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
    if (type === 'L') { nextName = body.toString('utf8').replace(/\0.*$/s, ''); continue; }          // GNU long name
    if (type === 'x' || type === 'g') {                                                            // PAX header
      const m = body.toString('utf8').match(/^\d+ path=(.*)$/m);
      if (m && type === 'x') nextName = m[1];
      continue;
    }
    const prefix = str(off - 512 - Math.ceil(size / 512) * 512 + 345, off - 512 - Math.ceil(size / 512) * 512 + 500);
    const base = str(off - 512 - Math.ceil(size / 512) * 512, off - 512 - Math.ceil(size / 512) * 512 + 100);
    const name = nextName ?? (prefix ? `${prefix}/${base}` : base);
    nextName = null;
    if ((type === '0' || type === '\0') && name.endsWith('.json')) return body.toString('utf8');
  }
  return null;
}

const fyOf = (d = new Date()) => { const y = d.getFullYear(); return d.getMonth() < 3 ? `${y - 1}-${String(y).slice(2)}` : `${y}-${String(y + 1).slice(2)}`; };

export class GstReturnsApi {
  /**
   * @param {object} cfg
   * @param {{baseUrl:string, headers?:object, returnsBase?:string, filesBase?:string, authEndpoint?:string}} cfg.provider
   * @param {{gstin:string, username:string}} cfg.credentials  GST portal username (no password: OTP based)
   * @param {string} cfg.gstnCertificate  GSTN public certificate (PEM) for encrypting the app key
   * @param {string} [cfg.publicIp]       IP of the taxpayer's session (ip-usr header), as GSTN requires
   */
  constructor(cfg) {
    this.cfg = { sessionStore: new MemorySessionStore(), fetch: globalThis.fetch, timeoutMs: 60000, onLog: () => {}, now: () => new Date(), ...cfg };
    this.p = { returnsBase: 'standard/gstn_', filesBase: 'standard/gstn_/files', ...this.cfg.provider };
    this.session = null;
  }

  get key() { return `${this.cfg.credentials.gstin}:${this.cfg.credentials.username}:Returns`; }
  url(path) { return new URL([this.p.returnsBase, path].map((s) => s.replace(/^\/|\/$/g, '')).filter(Boolean).join('/'), this.p.baseUrl.replace(/\/?$/, '/')); }

  async loadSession() { this.session ||= await this.cfg.sessionStore.get(this.key); return this.session; }
  async saveSession(s) { this.session = s; await this.cfg.sessionStore.set(this.key, s); }

  /** app key: 32 random hex characters, kept with the session (frappe.generate_hash(32)) */
  async appKey() {
    const s = await this.loadSession();
    if (s?.appKey) return s.appKey;
    const appKey = crypto.randomBytes(16).toString('hex');
    await this.saveSession({ ...(s || {}), appKey, expiresAt: Date.now() + 30 * 86400e3 });
    return appKey;
  }

  headers(extra = {}) {
    const c = this.cfg.credentials;
    return { 'content-type': 'application/json', ...this.p.headers, gstin: c.gstin, 'state-cd': c.gstin.slice(0, 2), username: c.username,
      txn: crypto.randomBytes(16).toString('hex'), ...(this.cfg.publicIp && { 'ip-usr': this.cfg.publicIp }), ...extra };
  }

  async http(method, url, { headers, json, raw = false }) {
    let res;
    try { res = await this.cfg.fetch(url, { method, headers, body: json ? JSON.stringify(json) : undefined, signal: AbortSignal.timeout(this.cfg.timeoutMs) }); } catch (e) {
      throw new GstServerError(`GST portal unreachable: ${e.message}`, { api: 'GST Returns' });
    }
    if (res.status >= 500) throw new GstServerError(`GST portal HTTP ${res.status}`, { api: 'GST Returns', status: res.status });
    if (raw) return Buffer.from(await res.arrayBuffer());
    const text = await res.text();
    try { return JSON.parse(text); } catch { throw new GstApiError(`Error parsing response: ${text.slice(0, 200)}`, { api: 'GST Returns', status: res.status }); }
  }

  /** TaxpayerAuthenticate.encrypt_request + TaxpayerBaseAPI.encrypt_request */
  async encrypt(json) {
    if (!json) return json;
    const out = { ...json };
    const appKey = await this.appKey();
    if (out.app_key) {
      out.app_key = out.action === 'REFRESHTOKEN'
        ? aesEncrypt(appKey, Buffer.from(this.session.sek, 'base64'))
        : rsaEncrypt(appKey, this.cfg.gstnCertificate, { now: this.cfg.now() });
    }
    if (out.otp) out.otp = aesEncrypt(out.otp, appKey);
    if (out.data !== undefined && out.action !== 'OTPREQUEST' && out.action !== 'AUTHTOKEN') {
      const b64 = Buffer.from(JSON.stringify(out.data)).toString('base64');
      const sek = Buffer.from(this.session.sek, 'base64');
      out.data = aesEncrypt(b64, sek);
      if (out.st === 'EVC') out.sign = hmacSha256(Buffer.from(b64), Buffer.from(out.sid));
      else out.hmac = hmacSha256(Buffer.from(b64), sek);
    }
    return out;
  }

  /** handle_error_response + is_ignored_error; returns {errorType} for ignored codes */
  checkErrors(resp) {
    if (resp.status_cd !== 0 && resp.status_cd !== '0') return null;
    const codeCd = resp.error?.error_cd;
    const type = IGNORED_ERROR_CODES[codeCd];
    if (!type) throw new GstApiError(resp.error?.message || JSON.stringify(resp), { api: 'GST Returns', codes: codeCd ? [codeCd] : [], response: resp });
    if (type === 'otp_requested') throw new OtpRequiredError(undefined, { codes: [codeCd] });
    if (type === 'invalid_otp') throw new InvalidOtpError(undefined, { codes: [codeCd] });
    if (type === 'invalid_public_key') throw new GstApiError('GSTN public certificate is invalid; update it in GST settings', { api: 'GST Returns', codes: [codeCd] });
    return { errorType: type, errorCode: codeCd, message: resp.error?.message };
  }

  /** TaxpayerBaseAPI.decrypt_response */
  decrypt(resp) {
    if (!resp.data || !resp.rek) return resp;
    const sek = Buffer.from(this.session.sek, 'base64');
    const rek = aesDecrypt(resp.rek, sek);
    const plain = aesDecrypt(resp.data, rek); // base64 text
    if (resp.hmac && hmacSha256(plain, rek) !== resp.hmac) throw new GstApiError('HMAC mismatch', { api: 'GST Returns' });
    const { data, ...rest } = resp;
    return { ...rest, result: JSON.parse(Buffer.from(plain.toString(), 'base64').toString('utf8')) };
  }

  // ---------------- authentication ----------------
  async authPost(json) {
    const body = await this.encrypt(json);
    const resp = await this.http('POST', this.url('authenticate'), { headers: this.headers(), json: body });
    this.cfg.onLog({ api: 'GST Returns', action: json.action, response: { status_cd: resp.status_cd, error: resp.error } });
    return resp;
  }

  /** request_otp: always ends in OtpRequiredError (the OTP is on its way) */
  async requestOtp() {
    const resp = await this.authPost({ action: 'OTPREQUEST', app_key: true, username: this.cfg.credentials.username });
    this.checkErrors(resp);
    throw new OtpRequiredError();
  }

  /** autheticate_with_otp(otp): AUTHTOKEN -> auth token, expiry (minutes), SEK */
  async authenticate(otp) {
    const resp = await this.authPost({ action: 'AUTHTOKEN', app_key: true, username: this.cfg.credentials.username, otp });
    this.checkErrors(resp);
    const appKey = await this.appKey();
    const sek = aesDecrypt(resp.sek, appKey).toString('base64');
    await this.saveSession({ appKey, authToken: resp.auth_token, sek, sessionExpiry: this.cfg.now().getTime() + Number(resp.expiry || 360) * 60000, expiresAt: Date.now() + 30 * 86400e3 });
    return { authenticated: true, expires_in_minutes: Number(resp.expiry || 360) };
  }

  async refreshToken() {
    const s = await this.loadSession();
    if (!this.validToken(s)) throw new OtpRequiredError('Session expired; authenticate with OTP again');
    const resp = await this.authPost({ action: 'REFRESHTOKEN', app_key: true, username: this.cfg.credentials.username, auth_token: s.authToken });
    this.checkErrors(resp);
    const sek = resp.sek ? aesDecrypt(resp.sek, s.appKey).toString('base64') : s.sek;
    await this.saveSession({ ...s, authToken: resp.auth_token || s.authToken, sek, sessionExpiry: this.cfg.now().getTime() + Number(resp.expiry || 360) * 60000 });
  }

  validToken(s) { return Boolean(s?.authToken && s.sessionExpiry && s.sessionExpiry > this.cfg.now().getTime()); }

  /** TaxpayerBaseAPI._request */
  async request(method, { action, endpoint, params = {}, json, returnType, returnPeriod }) {
    const s = await this.loadSession();
    if (!this.validToken(s)) await this.requestOtp();
    const headers = this.headers({ 'auth-token': s.authToken, ...(returnType && { rtn_typ: returnType, userrole: returnType }), ...(returnPeriod && { ret_period: returnPeriod }) });
    const url = this.url(endpoint);
    for (const [k, v] of Object.entries({ ...(action && { action }), ...params })) url.searchParams.set(k, v);
    const resp = await this.http(method, url, { headers, json: await this.encrypt(json) });
    this.cfg.onLog({ api: 'GST Returns', method, endpoint, action: action || json?.action, response: { status_cd: resp.status_cd, error: resp.error } });
    const ignored = this.checkErrors(resp);
    if (ignored?.errorType === 'authorization_failed') {
      await this.saveSession({ appKey: s.appKey, expiresAt: Date.now() + 30 * 86400e3 });
      await this.requestOtp();
    }
    if (ignored) return { error_type: ignored.errorType, error_code: ignored.errorCode, message: ignored.message };
    return this.decrypt(resp);
  }

  get(endpoint, action, params, extra = {}) { return this.request('GET', { endpoint, action, params: { gstin: this.cfg.credentials.gstin, ...params }, ...extra }); }
  post(endpoint, json, extra = {}) { return this.request('POST', { endpoint, json, ...extra }); }
  put(endpoint, json, extra = {}) { return this.request('PUT', { endpoint, json, ...extra }); }

  /** FilesAPI.get_all: large downloads come as encrypted .tar.gz parts (urls + ek) */
  async downloadFiles(urlDetails) {
    const ek = Buffer.from(urlDetails.ek, 'base64');
    let out = null;
    for (const row of urlDetails.urls || []) {
      const url = new URL([this.p.filesBase, row.ul].map((x) => x.replace(/^\/|\/$/g, '')).join('/'), this.p.baseUrl.replace(/\/?$/, '/'));
      const buf = await this.http('GET', url, { headers: this.headers(), raw: true });
      if (crypto.createHash('sha256').update(buf).digest('hex') !== row.hash) throw new GstApiError(`Hash of file doesn't match for ${row.ul}. File may be corrupted or tampered.`, { api: 'GST Returns' });
      const enc = tarGzFirstJson(buf);
      const data = JSON.parse(Buffer.from(aesDecrypt(enc, ek).toString(), 'base64').toString('utf8'));
      out = out ? mergeDicts(out, data) : data;
    }
    return out ?? {};
  }

  /** get_files: token-based (large return) download */
  async getFiles(endpoint, returnPeriod, token, params = {}) {
    const r = await this.get(endpoint, 'FILEDET', { ret_period: returnPeriod, token, ...params }, { returnPeriod });
    if (['queued', 'no_docs_found'].includes(r.error_type)) return r;
    return this.downloadFiles(r.result);
  }

  // ---------------- ReturnsAPI ----------------
  fetchFilingPreference(fy = fyOf(this.cfg.now())) { return this.get('returns', 'GETPREF', { fy }); }
  getReturnStatus(returnPeriod, referenceId) { return this.get('returns', 'RETSTATUS', { ret_period: returnPeriod, ref_id: referenceId }, { returnPeriod }); }
  proceedToFile(returnType, returnPeriod, isNil = false) {
    const data = { gstin: this.cfg.credentials.gstin, ret_period: returnPeriod, ...(isNil && { isnil: 'Y' }) };
    return this.post('returns/gstrptf', { action: 'RETNEWPTF', data }, { returnType, returnPeriod });
  }
  initiateEvcOtp(pan, formType) { return this.get('authenticate', 'EVCOTP', { pan, form_type: formType }); }

  // GSTR-1
  getGstr1(action, returnPeriod) { return this.get('returns/gstr1', action, { ret_period: returnPeriod }, { returnPeriod }); }
  getEInvoiceData(section, returnPeriod) { return this.get('returns/einvoice', 'EINV', { ret_period: returnPeriod, sec: section }, { returnPeriod }); }
  saveGstr1(returnPeriod, data) { return this.put('returns/gstr1', { action: 'RETSAVE', data }, { returnPeriod }); }
  resetGstr1(returnPeriod) { return this.post('returns/gstr1', { action: 'RESET', data: { gstin: this.cfg.credentials.gstin, ret_period: returnPeriod } }, { returnPeriod }); }
  fileGstr1(returnPeriod, summary, pan, evcOtp) { return this.post('returns/gstr1', { action: 'RETFILE', data: summary, st: 'EVC', sid: `${pan}|${evcOtp}` }, { returnPeriod }); }

  // GSTR-2A / 2B
  getGstr2a(action, returnPeriod) { return this.get('returns/gstr2a', action, { ret_period: returnPeriod }, { returnPeriod }); }
  getGstr2b(returnPeriod, fileNum) { return this.get('returns/gstr2b', 'GET2B', { rtnprd: returnPeriod, ...(fileNum && { file_num: fileNum }) }, { returnPeriod }); }
  regenerateGstr2b(returnPeriod) { return this.put('returns/gstr2b', { action: 'GEN2B', data: { rtin: this.cfg.credentials.gstin, itcprd: returnPeriod } }); }
  gstr2bGenerationStatus(transactionId) { return this.get('returns/gstr2b', 'GENSTS2B', { int_tran_id: transactionId }); }

  // GSTR-3B
  getGstr3b(returnPeriod) { return this.get('returns/gstr3b', 'RETSUM', { ret_period: returnPeriod }, { returnPeriod }); }
  saveGstr3b(returnPeriod, data) { return this.put('returns/gstr3b', { action: 'RETSAVE', data }, { returnPeriod }); }
  submitGstr3b(returnPeriod, data) { return this.post('returns/gstr3b', { action: 'RETSUBMIT', data }, { returnPeriod }); }
  offsetLiabilityGstr3b(returnPeriod, data) { return this.put('returns/gstr3b', { action: 'RETOFFSET', data }, { returnPeriod }); }
  fileGstr3b(returnPeriod, data, pan, evcOtp) { return this.post('returns/gstr3b', { action: 'RETFILE', data, st: 'EVC', sid: `${pan}|${evcOtp}` }, { returnPeriod }); }
  getItcLiability(returnPeriod) { return this.get('returns/gstr3b', 'AUTOLIAB', { ret_period: returnPeriod }, { returnPeriod }); }

  // IMS
  getIms(section) { return this.get('returns/ims', 'GETINV', { section }); }
  getImsFiles(returnPeriod, token) { return this.getFiles('returns/ims', returnPeriod, token); }
  saveIms(invdata) { return this.put('returns/ims', { action: 'SAVE', data: { rtin: this.cfg.credentials.gstin, reqtyp: 'SAVE', invdata } }); }
  resetIms(invdata) { return this.put('returns/ims', { action: 'RESETIMS', data: { rtin: this.cfg.credentials.gstin, reqtyp: 'RESET', invdata } }); }
  imsRequestStatus(transactionId) { return this.get('returns/ims', 'REQSTS', { int_tran_id: transactionId }); }
}
