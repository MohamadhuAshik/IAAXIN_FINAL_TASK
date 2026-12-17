/**
 * Fake GSTN taxpayer (returns) API, implementing the encrypted OTP session protocol that
 * upstream's TaxpayerAuthenticate / TaxpayerBaseAPI / FilesAPI speak. Test double, not a spec.
 */
import http from 'node:http';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { aesEncrypt, aesDecrypt, hmacSha256 } from '../../src/portal/crypto.js';

const OTP = '575757';
function rsaDecryptPkcs1(privateKey, b64) {
  const raw = crypto.privateDecrypt({ key: privateKey, padding: crypto.constants.RSA_NO_PADDING }, Buffer.from(b64, 'base64'));
  return raw.subarray(raw.indexOf(0, 2) + 1);
}
/** minimal ustar archive with one file, gzipped */
export function tarGz(name, content) {
  const body = Buffer.from(content);
  const h = Buffer.alloc(512);
  h.write(name, 0); h.write('0000644\0', 100); h.write('0000000\0', 108); h.write('0000000\0', 116);
  h.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124); h.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136);
  h.write('        ', 148); h.write('0', 156); h.write('ustar\0', 257); h.write('00', 263);
  let sum = 0; for (const b of h) sum += b; h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  const pad = Buffer.alloc((512 - (body.length % 512)) % 512);
  return zlib.gzipSync(Buffer.concat([h, body, pad, Buffer.alloc(1024)]));
}

export function startMockGstn({ twoB = { docdata: {} }, largeTwoB = false } = {}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const st = { sessions: new Map(), otpRequests: 0, saved: {}, filed: [], files: new Map(), calls: [], expireNext: false, ims: { saved: [] } };

  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    const url = new URL(req.url, 'http://x');
    const send = (o) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(o)); };
    const fail = (code, message = code) => send({ status_cd: 0, error: { error_cd: code, message } });

    if (url.pathname.startsWith('/standard/gstn_/files/')) {
      const f = st.files.get(url.pathname.split('/').pop());
      res.end(st.corruptFiles ? Buffer.concat([f, Buffer.from('x')]) : f); return;
    }
    if (url.pathname === '/standard/gstn_/authenticate' && req.method === 'POST') {
      st.calls.push(body.action);
      if (body.action === 'OTPREQUEST') { st.otpRequests++; return send({ status_cd: 1 }); }
      if (body.action === 'AUTHTOKEN') {
        const appKey = rsaDecryptPkcs1(privateKey, body.app_key).toString();
        if (aesDecrypt(body.otp, appKey).toString() !== OTP) return fail('AUTH4033', 'Invalid Session');
        const sek = crypto.randomBytes(32); const token = crypto.randomBytes(8).toString('hex');
        st.sessions.set(token, { appKey, sek });
        return send({ status_cd: 1, auth_token: token, expiry: 360, sek: aesEncrypt(sek, appKey) });
      }
      if (body.action === 'REFRESHTOKEN') {
        const s = st.sessions.get(body.auth_token);
        if (!s || aesDecrypt(body.app_key, s.sek).toString() !== s.appKey) return fail('AUTH4038', 'Session Expired');
        const token = crypto.randomBytes(8).toString('hex'); st.sessions.set(token, s);
        return send({ status_cd: 1, auth_token: token, expiry: 360 });
      }
    }
    // everything else needs a session
    const s = st.sessions.get(req.headers['auth-token']);
    if (!s || st.expireNext) { st.expireNext = false; if (s) st.sessions.delete(req.headers['auth-token']); return fail('AUTH4038', 'Session Expired'); }
    const action = url.searchParams.get('action') || body.action;
    st.calls.push(action);
    const reply = (obj) => { const rek = crypto.randomBytes(32); const b64 = Buffer.from(JSON.stringify(obj)).toString('base64'); return send({ status_cd: 1, rek: aesEncrypt(rek, s.sek), data: aesEncrypt(b64, rek), hmac: hmacSha256(Buffer.from(b64), rek) }); };
    const readData = () => {
      const b64 = aesDecrypt(body.data, s.sek).toString();
      if (body.st === 'EVC') { if (hmacSha256(Buffer.from(b64), Buffer.from(body.sid)) !== body.sign) throw new Error('bad EVC sign'); }
      else if (hmacSha256(Buffer.from(b64), s.sek) !== body.hmac) throw new Error('bad hmac');
      return JSON.parse(Buffer.from(b64, 'base64').toString());
    };
    const p = url.pathname.replace('/standard/gstn_/', '');
    if (p === 'returns' && action === 'GETPREF') return reply({ response: [{ quarter: 'Q1', preference: 'M' }, { quarter: 'Q3', preference: 'Q' }] });
    if (p === 'returns' && action === 'RETSTATUS') return reply({ status_cd: 'P', form_typ: 'R1', action: 'SAVE' });
    if (p === 'returns/gstr1' && action === 'RETSAVE') { st.saved[req.headers.ret_period] = readData(); return reply({ reference_id: 'REF-1' }); }
    if (p === 'returns/gstr1' && action === 'RESET') { readData(); delete st.saved[req.headers.ret_period]; return reply({ reference_id: 'REF-2' }); }
    if (p === 'returns/gstr1' && action === 'RETSUM') return reply({ gstin: req.headers.gstin, ret_period: req.headers.ret_period, chksum: 'abc', sec_sum: [{ sec_nm: 'B2B', ttl_rec: Object.keys(st.saved[req.headers.ret_period]?.b2b || {}).length }] });
    if (p === 'returns/gstr1' && action === 'B2B') return (st.saved[req.headers.ret_period]?.b2b ? reply({ b2b: st.saved[req.headers.ret_period].b2b }) : fail('RET11416', 'No Invoices found'));
    if (p === 'returns/gstr1' && req.method === 'GET' && !['RETSUM', 'B2B'].includes(action)) return fail('RET11416', 'No Invoices found');
    if (p === 'returns/gstrptf' && action === 'RETNEWPTF') { readData(); return reply({ reference_id: 'REF-PTF' }); }
    if (p === 'returns/gstr1' && action === 'RETFILE') { st.filed.push({ form: 'GSTR1', period: req.headers.ret_period, summary: readData() }); return reply({ ack_num: 'AA3311260000001' }); }
    if (p === 'returns/gstr3b' && action === 'RETSAVE') { st.saved3b = readData(); return reply({ reference_id: 'REF-3B' }); }
    if (p === 'returns/gstr3b' && action === 'RETSUM') return reply({ ret_period: req.headers.ret_period, sup_details: st.saved3b?.sup_details ?? null, itc_elg: st.saved3b?.itc_elg ?? null });
    if (p === 'returns/gstr3b' && action === 'AUTOLIAB') return reply({ r3bautopop: { liabitc: { elgitc: { itc4a5: { subtotal: { iamt: 900 } } } } } });
    if (p === 'returns/gstr3b' && action === 'RETSUBMIT') { readData(); return reply({ reference_id: 'REF-3B-SUB' }); }
    if (p === 'returns/gstr3b' && action === 'RETOFFSET') { st.offset3b = readData(); return reply({ reference_id: 'REF-3B-OFF' }); }
    if (p === 'returns/gstr2b' && action === 'GEN2B') { readData(); return reply({ int_tran_id: 'GEN-1' }); }
    if (p === 'returns/gstr2b' && action === 'GENSTS2B') return reply({ sts: 'P' });
    if ((p === 'returns/gstr2b' || p === 'returns/gstr2a') && action === 'FILEDET') {
      const ek = crypto.randomBytes(32);
      const payload = p === 'returns/gstr2b' ? { data: { gstin: req.headers.gstin, rtnprd: url.searchParams.get('ret_period'), gendt: '14-11-2026', docdata: twoB.docdata } } : { b2b: twoB.docdata.b2b };
      const enc = aesEncrypt(Buffer.from(JSON.stringify(payload)).toString('base64'), ek);
      const f = tarGz('part0.json', enc); st.files.set('ret_0.tar.gz', f);
      return reply({ ek: ek.toString('base64'), urls: [{ ul: 'ret_0.tar.gz', hash: crypto.createHash('sha256').update(f).digest('hex') }] });
    }
    if (p === 'returns/gstr3b' && action === 'RETFILE') { st.filed.push({ form: 'GSTR3B', data: readData() }); return reply({ ack_num: 'AA3311260000002' }); }
    if (p === 'returns/gstr2b' && action === 'GET2B') {
      if (!largeTwoB) return reply({ data: { gstin: req.headers.gstin, rtnprd: url.searchParams.get('rtnprd'), gendt: '14-11-2026', ...twoB } });
      return fail('RTN_24', 'large file: use FILEDET'); // not used: large path goes through FILEDET below
    }
    if (p === 'returns/gstr2a') return (twoB.docdata?.[url.searchParams.get('action').toLowerCase()] ? reply({ [url.searchParams.get('action').toLowerCase()]: twoB.docdata[url.searchParams.get('action').toLowerCase()] }) : fail('RET13509', 'No document found'));
    if (p === 'returns/ims' && action === 'GETINV') {
      const sec = url.searchParams.get('section');
      if (sec !== 'B2B') return fail('RET11416', 'No Invoices found');
      return reply({ b2b: [{ stin: '29AAFCA7488L1ZW', inum: 'IMS-9', inv_typ: 'R', action: 'N', ispendactblocked: 'N', srcform: 'R1', rtnprd: '102026', srcfilstatus: 'Filed', idt: '07-10-2026', val: 590, pos: '33', txval: 500, iamt: 90, camt: 0, samt: 0, cess: 0 }] });
    }
    if (p === 'returns/ims' && action === 'FILEDET') {
      const ek = crypto.randomBytes(32);
      const parts = [{ b2b: [{ stin: '29AAFCA7488L1ZW', inum: 'IMS-1', inv_typ: 'R', action: 'N', ispendactblocked: 'N', srcform: 'R1', rtnprd: '102026', srcfilstatus: 'Filed', idt: '05-10-2026', val: 118, pos: '33', txval: 100, iamt: 18, camt: 0, samt: 0, cess: 0 }] },
        { b2b: [{ stin: '29AAFCA7488L1ZW', inum: 'IMS-2', inv_typ: 'R', action: 'N', ispendactblocked: 'N', srcform: 'R1', rtnprd: '102026', srcfilstatus: 'Filed', idt: '06-10-2026', val: 236, pos: '33', txval: 200, iamt: 36, camt: 0, samt: 0, cess: 0 }] }];
      const urls = parts.map((d, i) => { const name = `ims_${i}.tar.gz`; const enc = aesEncrypt(Buffer.from(JSON.stringify(d)).toString('base64'), ek); const f = tarGz(`ims_${i}.json`, enc); st.files.set(name, f); return { ul: name, hash: crypto.createHash('sha256').update(f).digest('hex') }; });
      return reply({ ek: ek.toString('base64'), urls });
    }
    if (p === 'returns/ims' && action === 'SAVE') { st.ims.saved.push(readData()); return reply({ reference_id: 'IMS-REF-1', int_tran_id: 'T1' }); }
    if (p === 'returns/ims' && action === 'REQSTS') return reply({ st: 'P', reqtyp: 'SAVE' });
    return fail('TEST404', `fake GSTN: no handler for ${p} ${action}`);
  });

  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    url: `http://127.0.0.1:${server.address().port}`, publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }), state: st, otp: OTP,
    close: () => new Promise((r) => server.close(r)),
  })));
}
