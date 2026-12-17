/**
 * GST portal client for the NIC e-Invoice (IRP) and e-Waybill APIs.
 * Port of api_classes/base.py + api_classes/nic/{auth,e_invoice,e_waybill}.py.
 *
 * Two auth strategies, as upstream:
 *  - 'standard' (StandardAuth): this client does NIC's encryption itself — RSA-encrypt the
 *    login with NIC's public key, AES-256-ECB every payload with the session key (SEK),
 *    verify HMAC on responses. Works with NIC direct access or a GSP "pass-through" endpoint.
 *  - 'enriched' (EnrichedAuth): the GSP does encryption; we send plain JSON.
 *
 * Provider = base URL + path layout + extra headers. Upstream's own provider (Resilient
 * Tech ASP) is NOT used; you fill in your GSP's values (see PROVIDER_TEMPLATE) during onboarding.
 */
import { randomBytes } from 'node:crypto';
import { aesEncrypt, aesDecrypt, hmacSha256, rsaEncrypt, generateAppKey } from './crypto.js';
import { MemorySessionStore } from './sessionStore.js';
import { GstValidationError } from '../errors.js';

export class GstApiError extends Error {
  constructor(message, { api, codes = [], status, response } = {}) {
    super(message);
    this.name = 'GstApiError';
    Object.assign(this, { api, codes, status, response });
  }
}
/** Network failure / timeout / 5xx — callers (Temporal activities) should retry these. */
export class GstServerError extends GstApiError {}

/**
 * Fill this in from your GSP's onboarding pack. Paths are relative to baseUrl.
 * The path layout below mirrors upstream's pass-through ("standard") endpoints.
 */
export const PROVIDER_TEMPLATE = Object.freeze({
  name: 'your-gsp',
  baseUrl: 'https://gsp.example.com',
  auth: 'standard', // or 'enriched'
  headers: {}, // e.g. GSP client id / secret headers, injected from the vault at runtime
  einvoice: { base: 'standard/ei/api', auth: 'auth', generate: 'invoice', cancel: 'invoice/cancel', byIrn: 'invoice/irn', ewbByIrn: 'ewaybill/irn', generateEwb: 'ewaybill', cancelEwb: 'ewayapi', gstin: 'master/gstin', syncGstin: 'master/syncgstin' },
  ewaybill: { base: 'standard/ewb/ewayapi', authBase: 'standard/ewb', auth: 'auth', masterBase: 'standard/ewb/master' },
});

const EINV_KEYS = { token: 'AuthToken', user: 'UserName', pass: 'Password', appKey: 'AppKey', data: 'Data', sek: 'Sek', rek: 'Rek', hmac: 'Hmac' };
const EWB_KEYS = { token: 'authtoken', user: 'username', pass: 'password', appKey: 'app_key', data: 'data', sek: 'sek', rek: 'rek', hmac: 'hmac' };

class BaseNicApi {
  /**
   * @param {object} cfg
   * @param {object} cfg.provider       see PROVIDER_TEMPLATE
   * @param {{gstin:string, username:string, password:string}} cfg.credentials  from the vault
   * @param {string} [cfg.nicPublicKey] PEM (key or certificate) for 'standard' auth
   * @param {object} [cfg.sessionStore] MemorySessionStore | ValkeySessionStore
   * @param {Function} [cfg.fetch]      fetch implementation (defaults to global fetch)
   * @param {Function} [cfg.onLog]      receives masked request/response logs (store in gst_api_log)
   * @param {number} [cfg.timeoutMs]    upstream uses (10s connect, 30s read)
   */
  constructor(cfg) {
    this.cfg = { timeoutMs: 30000, sessionStore: new MemorySessionStore(), fetch: globalThis.fetch, onLog: () => {}, ...cfg };
    this.session = null;
  }

  get sessionKeyName() { return `${this.cfg.credentials.gstin}:${this.cfg.credentials.username}:${this.API_NAME}`; }

  url(base, path) {
    return new URL([base, path].filter(Boolean).map((p) => p.replace(/^\/|\/$/g, '')).join('/'), this.cfg.provider.baseUrl.replace(/\/?$/, '/')).toString();
  }

  headers(extra = {}) {
    const c = this.cfg.credentials;
    return {
      'content-type': 'application/json', ...this.cfg.provider.headers,
      gstin: c.gstin, user_name: c.username, password: c.password,
      requestid: randomBytes(6).toString('hex'), ...extra,
    };
  }

  async loadSession() {
    this.session ||= await this.cfg.sessionStore.get(this.sessionKeyName);
    return this.session;
  }

  /** Low-level HTTP with timeout; maps network errors to GstServerError (retryable). */
  async http(method, url, { params, json, headers }) {
    const u = new URL(url);
    for (const [k, v] of Object.entries(params || {})) u.searchParams.set(k, v);
    let res;
    try {
      res = await this.cfg.fetch(u, { method, headers, body: json ? JSON.stringify(json) : undefined, signal: AbortSignal.timeout(this.cfg.timeoutMs) });
    } catch (e) {
      throw new GstServerError(`${this.API_NAME} server unreachable: ${e.message}`, { api: this.API_NAME });
    }
    const text = await res.text();
    let body; try { body = JSON.parse(text); } catch { body = null; }
    if (res.status >= 500 || [401, 403, 429].includes(res.status)) {
      throw new (res.status >= 500 ? GstServerError : GstApiError)(`${this.API_NAME} HTTP ${res.status}`, { api: this.API_NAME, status: res.status, response: body ?? text });
    }
    if (!body) throw new GstApiError(`Error parsing response: ${text.slice(0, 200)}`, { api: this.API_NAME, status: res.status });
    return body;
  }

  /** Mask secrets before logging (upstream: mask_sensitive_info) */
  mask(obj) {
    const SENSITIVE = /^(password|Password|AppKey|app_key|Sek|sek|AuthToken|authtoken|Data|data|Rek|rek|client_secret|requestid)$/;
    return JSON.parse(JSON.stringify(obj ?? null, (k, v) => (SENSITIVE.test(k) && typeof v === 'string' ? '*****' : v)));
  }

  /** StandardAuth._encrypt_request */
  encryptBody(json, { isAuth }) {
    if (!json || this.cfg.provider.auth !== 'standard') return json;
    if (isAuth) {
      const { action, ...rest } = json;
      const enc = rsaEncrypt(Buffer.from(JSON.stringify(rest)).toString('base64'), this.cfg.nicPublicKey);
      return action ? { action, [this.KEYS.data]: enc } : { [this.KEYS.data]: enc };
    }
    return { [this.KEYS.data]: aesEncrypt(JSON.stringify(json), Buffer.from(this.session.sek, 'base64')) };
  }

  /** StandardAuth._decrypt_response_data: decrypt Data with REK (or SEK) and verify HMAC */
  decryptBody(body) {
    if (this.cfg.provider.auth !== 'standard') return body;
    const K = this.KEYS;
    const sek = Buffer.from(this.session.sek, 'base64');
    const rek = body[K.rek] ? aesDecrypt(body[K.rek], sek) : null;
    if (typeof body[K.data] === 'string' && body[K.data]) {
      const plain = aesDecrypt(body[K.data], rek || sek);
      if (body[K.hmac] && hmacSha256(Buffer.from(plain.toString('base64')), rek) !== body[K.hmac]) {
        throw new GstApiError('HMAC mismatch', { api: this.API_NAME });
      }
      body.result = JSON.parse(plain.toString('utf8'));
      delete body[K.data];
    }
    return body;
  }

  /** StandardAuth._decrypt_session_key: store token + SEK (valid 6 h) */
  async acceptLogin(resp, appKey) {
    const K = this.KEYS;
    const d = resp[K.data] && typeof resp[K.data] === 'object' ? resp[K.data] : resp;
    if (!d[K.token]) throw new GstApiError(`${this.API_NAME} authentication failed`, { api: this.API_NAME, response: this.mask(resp) });
    const sek = this.cfg.provider.auth === 'standard' ? aesDecrypt(d[K.sek], appKey).toString('base64') : null;
    this.session = { token: d[K.token], sek, expiresAt: Date.now() + 6 * 3600 * 1000 };
    await this.cfg.sessionStore.set(this.sessionKeyName, this.session);
  }

  async ensureSession() {
    if (await this.loadSession()) return;
    await this.authenticate();
  }

  async invalidateSession() {
    this.session = null;
    await this.cfg.sessionStore.delete(this.sessionKeyName);
  }

  /** One API call with one transparent re-login when the token was rejected (1005 / 238). */
  async call(method, base, path, { params, json } = {}, retried = false) {
    await this.ensureSession();
    const url = this.url(base, path);
    const headers = this.headers({ [this.KEYS.token]: this.session.token });
    const started = Date.now();
    let body;
    try {
      body = await this.http(method, url, { params, json: this.encryptBody(json, { isAuth: false }), headers });
      const outcome = this.checkErrors(body);
      if (outcome?.tokenExpired && !retried) {
        await this.invalidateSession();
        return this.call(method, base, path, { params, json }, true);
      }
      if (outcome?.ignored) return outcome.ignored;
      const decrypted = this.decryptBody(body);
      return decrypted.result ?? decrypted;
    } finally {
      this.cfg.onLog({ api: this.API_NAME, method, url, params, request: this.mask(json), response: this.mask(body), ms: Date.now() - started });
    }
  }
}

/** e-Invoice (IRP) API — upstream EInvoiceAPI / StandardEInvoiceAPI */
export class EInvoiceApi extends BaseNicApi {
  API_NAME = 'e-Invoice';
  KEYS = EINV_KEYS;
  static IGNORED_ERROR_CODES = {
    1005: 'Invalid Token', 2150: 'Duplicate IRN', 2283: 'IRN details cannot be provided as it is generated more than 2 days ago',
    9999: 'Invoice is not active', 4002: 'EwayBill is already generated for this IRN', 2148: 'Requested IRN data is not available',
    3028: 'GSTIN is invalid', 3029: 'GSTIN is not active', 3001: 'Requested data is not available',
  };

  get p() { return this.cfg.provider.einvoice; }

  async authenticate() {
    const appKey = generateAppKey();
    const c = this.cfg.credentials;
    const json = { UserName: c.username, Password: c.password, AppKey: appKey.toString('base64'), ForceRefreshAccessToken: false };
    const body = await this.http('POST', this.url(this.p.base, this.p.auth), { json: this.encryptBody(json, { isAuth: true }), headers: this.headers() });
    this.checkErrors(body, { auth: true });
    await this.acceptLogin(body, appKey);
  }

  /** StandardEInvoiceAPI.handle_error_response + is_ignored_error */
  checkErrors(body, { auth = false } = {}) {
    if (body.Status !== 0 && body.Status !== '0') return null;
    const details = body.ErrorDetails || [];
    const code = details[0]?.ErrorCode;
    if (!auth && String(code) === '1005') return { tokenExpired: true };
    if (code && EInvoiceApi.IGNORED_ERROR_CODES[code]) {
      return { ignored: { ...body, error_code: String(code), error_message: `${code}: ${details[0].ErrorMessage || ''}` } };
    }
    const msgs = details.map((e) => `${e.ErrorCode ?? ''}: ${e.ErrorMessage ?? ''}`);
    throw new GstApiError(`Error generating e-Invoice: ${msgs.join('; ') || JSON.stringify(body)}`, { api: this.API_NAME, codes: details.map((d) => String(d.ErrorCode)), response: body });
  }

  /** generate_irn + handle_duplicate_irn_response + update_distance */
  async generateIrn(payload) {
    const result = await this.call('POST', this.p.base, this.p.generate, { json: payload });
    let out = result;
    if (result.error_code === '2150' && Array.isArray(result.InfoDtls)) {
      const dup = result.InfoDtls.find((i) => i.InfCd === 'DUPIRN') || result.InfoDtls[0];
      out = { ...dup, error_code: '2150' };
    }
    const info = (result.InfoDtls || result.info || []).find?.((i) => i.InfCd === 'EWBPPD');
    const m = info?.Desc && String(info.Desc).match(/\d+/);
    if (m) out.distance = parseInt(m[0], 10);
    return out;
  }

  cancelIrn(data) { return this.call('POST', this.p.base, this.p.cancel, { json: data }); }
  getEInvoiceByIrn(irn) { return this.call('GET', this.p.base, this.p.byIrn, { params: { irn } }); }
  getEWaybillByIrn(irn) { return this.call('GET', this.p.base, this.p.ewbByIrn, { params: { irn } }); }
  generateEWaybill(data) { return this.call('POST', this.p.base, this.p.generateEwb, { json: data }); }
  cancelEWaybill(data) { return this.call('POST', this.p.base, this.p.cancelEwb, { json: data }); }
  getGstinInfo(gstin) { return this.call('GET', this.p.base, this.p.gstin, { params: { gstin } }); }
  syncGstinInfo(gstin) { return this.call('GET', this.p.base, this.p.syncGstin, { params: { gstin } }); }
}

/** e-Waybill API — upstream EWaybillAPI / StandardEWaybillAPI */
export class EWaybillApi extends BaseNicApi {
  API_NAME = 'e-Waybill';
  KEYS = EWB_KEYS;
  static IGNORED_ERROR_CODES = {
    238: 'Invalid auth token', 312: 'This eway bill is either not generated by you or cancelled',
    604: 'E-way bill(s) are already generated for the same document number, you cannot generate again on same document number',
    328: 'Could not retrieve transporter details from gstin', 418: 'No record found',
  };

  get p() { return this.cfg.provider.ewaybill; }

  async authenticate() {
    const appKey = generateAppKey();
    const c = this.cfg.credentials;
    const json = { action: 'ACCESSTOKEN', username: c.username, password: c.password, app_key: appKey.toString('base64') };
    const body = await this.http('POST', this.url(this.p.authBase, this.p.auth), { json: this.encryptBody(json, { isAuth: true }), headers: this.headers() });
    this.checkErrors(body, { auth: true });
    await this.acceptLogin(body, appKey);
  }

  /** StandardEWaybillAPI.handle_error_response: error is base64 JSON with errorCodes "238,..." */
  checkErrors(body, { auth = false } = {}) {
    if (body.status !== 0 && body.status !== '0') return null;
    let err = body.error;
    if (typeof err === 'string') { try { err = JSON.parse(Buffer.from(err, 'base64').toString()); } catch { /* keep raw */ } }
    const codes = String(err?.errorCodes || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (!auth && codes.includes('238')) return { tokenExpired: true };
    const ignored = codes.find((c) => EWaybillApi.IGNORED_ERROR_CODES[c]);
    if (ignored) return { ignored: { ...body, error: err, error_code: ignored, error_message: EWaybillApi.IGNORED_ERROR_CODES[ignored] } };
    throw new GstApiError(`Error generating e-Waybill: ${codes.join(', ') || JSON.stringify(body)}`, { api: this.API_NAME, codes, response: body });
  }

  post(action, json) { return this.call('POST', this.p.base, '', { params: { action }, json }); }
  async generateEWaybill(data) {
    const r = await this.post('GENEWAYBILL', data);
    const m = typeof r.alert === 'string' && r.alert.includes('Distance') && r.alert.match(/\d+/);
    if (m) r.distance = parseInt(m[0], 10);
    return r;
  }
  cancelEWaybill(data) { return this.post('CANEWB', data); }
  updateVehicleInfo(data) { return this.post('VEHEWB', data); }
  updateTransporter(data) { return this.post('UPDATETRANSPORTER', data); }
  extendValidity(data) { return this.post('EXTENDVALIDITY', data); }
  getEWaybill(ewbNo) { return this.call('GET', this.p.base, 'GetEwayBill', { params: { ewbNo } }); }
  async getEWaybillsByDate(date) {
    const r = await this.call('GET', this.p.base, 'GetEwayBillsByDate', { params: { date } });
    return r?.error_code === '418' ? [] : r;
  }
  getTransporterDetails(trnNo) { return this.call('GET', this.p.masterBase, 'GetTransporterDetails', { params: { trn_no: trnNo } }); }
}

/** Guard used by services: refuse to call production without explicit provider config */
export function assertProviderConfigured(provider) {
  if (!provider?.baseUrl || provider.baseUrl.includes('example.com')) {
    throw new GstValidationError('GSP_NOT_CONFIGURED', 'GST portal provider is not configured. Add your GSP base URL and credentials in GST Settings.');
  }
}
