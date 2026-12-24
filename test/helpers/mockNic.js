/**
 * A small fake NIC/GSP server implementing the encrypted protocol, so the portal client can be
 * tested end to end without government sandbox access. It is a test double, not a spec:
 * behaviour mirrors what upstream's StandardAuth expects (auth -> SEK, AES payloads, REK + HMAC).
 */
import http from 'node:http';
import crypto from 'node:crypto';
import { aesEncrypt, aesDecrypt, hmacSha256 } from '../../src/portal/crypto.js';

/** PKCS#1 v1.5 unpad (Node 22 blocks PKCS1 decryption by default, so do it by hand in the test server) */
function rsaDecryptPkcs1(privateKey, b64) {
  const raw = crypto.privateDecrypt({ key: privateKey, padding: crypto.constants.RSA_NO_PADDING }, Buffer.from(b64, 'base64'));
  return raw.subarray(raw.indexOf(0, 2) + 1);
}

export function startMockNic({ expireFirstInvoiceToken = false, expireFirstEwbToken = false, liveClock = false } = {}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const state = { sek: crypto.randomBytes(32), tokens: new Set(), logins: { einv: 0, ewb: 0 }, irns: new Map(), cancelled: new Set(), expireFirstInvoiceToken, expireFirstEwbToken, seenHeaders: [] };
  const fmtPortal = (d = new Date()) => d.toISOString().slice(0, 19).replace('T', ' ');
  const nowPortal = () => (liveClock ? fmtPortal() : '2026-11-25 10:00:00');
  const validTillPortal = () => (liveClock ? new Date(Date.now() + 86400e3).toISOString() : '2026-11-26 23:59:00');

  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    const url = new URL(req.url, 'http://x');
    state.seenHeaders.push(req.headers);
    if (state.down) { res.statusCode = 503; res.end('Service Unavailable'); return; }
    const send = (o) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(o)); };

    // ---- e-Invoice ----
    if (url.pathname === '/standard/ei/api/auth') {
      const login = JSON.parse(Buffer.from(rsaDecryptPkcs1(privateKey, body.Data).toString(), 'base64').toString());
      if (login.Password !== 'secret') return send({ Status: 0, ErrorDetails: [{ ErrorCode: '1006', ErrorMessage: 'Invalid user' }] });
      const token = `tok-${++state.logins.einv}`; state.tokens.add(token);
      return send({ Status: 1, Data: { AuthToken: token, Sek: aesEncrypt(state.sek, Buffer.from(login.AppKey, 'base64')), UserName: login.UserName } });
    }
    if (url.pathname.startsWith('/standard/ei/api/')) {
      if (!state.tokens.has(req.headers.authtoken)) return send({ Status: 0, ErrorDetails: [{ ErrorCode: '1005', ErrorMessage: 'Invalid Token' }] });
      if (state.expireFirstInvoiceToken) { state.expireFirstInvoiceToken = false; state.tokens.clear(); return send({ Status: 0, ErrorDetails: [{ ErrorCode: '1005', ErrorMessage: 'Invalid Token' }] }); }
      if (url.pathname.endsWith('/invoice')) {
        const inv = JSON.parse(aesDecrypt(body.Data, state.sek).toString());
        if (inv.DocDtls.No === 'BAD-IRN') return send({ Status: 0, ErrorDetails: [{ ErrorCode: '2172', ErrorMessage: 'Buyer GSTIN cannot be same as seller' }] });
        const key = `${inv.SellerDtls.Gstin}/${inv.DocDtls.No}`;
        if (state.irns.has(key)) {
          const prev = state.irns.get(key);
          if (state.cancelled.has(prev.Irn)) {
            return send({ Status: 0, ErrorDetails: [{ ErrorCode: '2265', ErrorMessage: 'IRN is already generated and cancelled for this document number' }] });
          }
          return send({ Status: 0, ErrorDetails: [{ ErrorCode: '2150', ErrorMessage: 'Duplicate IRN' }], InfoDtls: [{ InfCd: 'DUPIRN', Desc: prev }] });
        }
        const irn = crypto.createHash('sha256').update(key).digest('hex');
        const qrText = JSON.stringify({
          Irn: irn,
          AckNo: 112010000000001,
          DocNo: inv.DocDtls?.No,
          DocDt: inv.DocDtls?.Dt,
          SellerGstin: inv.SellerDtls?.Gstin,
          BuyerGstin: inv.BuyerDtls?.Gstin,
          TotInvVal: inv.ValDtls?.TotInvVal,
        });
        const ackDt = nowPortal();
        const result = { AckNo: 112010000000001, AckDt: ackDt, Irn: irn, SignedQRCode: qrText, Status: 'ACT', InfoDtls: [{ InfCd: 'EWBPPD', Desc: 'Pin-Pin calc distance: 37KM' }] };
        state.irns.set(key, { AckNo: result.AckNo, AckDt: ackDt, Irn: result.Irn, SignedQRCode: qrText });
        const rek = crypto.randomBytes(32); const plain = Buffer.from(JSON.stringify(result));
        return send({ Status: 1, Rek: aesEncrypt(rek, state.sek), Data: aesEncrypt(plain, rek), Hmac: hmacSha256(Buffer.from(plain.toString('base64')), rek) });
      }
      if (url.pathname.endsWith('/ewaybill') && req.method === 'POST') {
        const e = JSON.parse(aesDecrypt(body.Data, state.sek).toString());
        state.lastEwbByIrn = e;
        return send({ Status: 1, Data: aesEncrypt(JSON.stringify({ EwbNo: 391009149370, EwbDt: liveClock ? new Date().toISOString() : '2026-11-25 10:05:00', EwbValidTill: validTillPortal() }), state.sek) });
      }
      if (url.pathname.endsWith('/master/gstin') && req.method === 'GET') {
        const g = url.searchParams.get('gstin');
        if (g === '29AAFCA7488L1ZW') return send({ Status: 1, Data: aesEncrypt(JSON.stringify({ Gstin: g, LegalName: 'ACME KARNATAKA PRIVATE LIMITED', TradeName: 'Acme', Status: 'ACT', BlkStatus: 'U', AddrBnm: 'Acme House', AddrSt: 'MG Road', AddrLoc: 'Bengaluru', StateCode: 29, AddrPncd: 560001 }), state.sek) });
        if (g === '24AANFA2641L1ZF') return send({ Status: 0, ErrorDetails: [{ ErrorCode: '3029', ErrorMessage: 'GSTIN is not active' }] });
        return send({ Status: 0, ErrorDetails: [{ ErrorCode: '3028', ErrorMessage: 'GSTIN is invalid' }] });
      }
      if (url.pathname.endsWith('/invoice/cancel')) {
        const c = JSON.parse(aesDecrypt(body.Data, state.sek).toString());
        state.cancelled.add(c.Irn);
        return send({ Status: 1, Data: aesEncrypt(JSON.stringify({ Irn: c.Irn, CancelDate: liveClock ? fmtPortal() : '2026-11-25 11:00:00' }), state.sek) });
      }
      if (url.pathname.endsWith('/invoice/irn') && req.method === 'GET') {
        const irn = url.searchParams.get('irn');
        const found = [...state.irns.values()].find((v) => v.Irn === irn);
        if (!found) return send({ Status: 0, ErrorDetails: [{ ErrorCode: '2148', ErrorMessage: 'Requested IRN data is not available' }] });
        const result = { AckNo: found.AckNo, AckDt: found.AckDt || nowPortal(), Irn: found.Irn, SignedInvoice: 'eyJ.signed.invoice', SignedQRCode: found.SignedQRCode || 'eyJ.qr.sig', Status: 'ACT' };
        const rek = crypto.randomBytes(32); const plain = Buffer.from(JSON.stringify(result));
        return send({ Status: 1, Rek: aesEncrypt(rek, state.sek), Data: aesEncrypt(plain, rek), Hmac: hmacSha256(Buffer.from(plain.toString('base64')), rek) });
      }
    }

    // ---- e-Waybill ----
    if (url.pathname === '/standard/ewb/auth') {
      const login = JSON.parse(Buffer.from(rsaDecryptPkcs1(privateKey, body.data).toString(), 'base64').toString());
      const token = `ewb-${++state.logins.ewb}`; state.tokens.add(token);
      return send({ status: '1', authtoken: token, sek: aesEncrypt(state.sek, Buffer.from(login.app_key, 'base64')) });
    }
    if (url.pathname === '/standard/ewb/ewayapi') {
      const err = (codes) => send({ status: '0', error: Buffer.from(JSON.stringify({ errorCodes: codes })).toString('base64') });
      if (!state.tokens.has(req.headers.authtoken)) return err('238');
      if (state.expireFirstEwbToken) { state.expireFirstEwbToken = false; state.tokens.clear(); return err('238'); }
      const data = JSON.parse(aesDecrypt(body.data, state.sek).toString());
      if (url.searchParams.get('action') === 'GENEWAYBILL') {
        if (data.docNo === 'DUP') return err('604');
        if (data.docNo === 'BAD') return err('201,202');
        return send({ status: '1', data: aesEncrypt(JSON.stringify({ ewayBillNo: 391009149369, ewayBillDate: liveClock ? new Date().toISOString() : '25/11/2026 10:00:00 AM', validUpto: validTillPortal(), alert: ', Distance between these two pincodes is 37, ' }), state.sek) });
      }
      const ok = (o) => send({ status: '1', data: aesEncrypt(JSON.stringify(o), state.sek) });
      state.lastEwbAction = { action: url.searchParams.get('action'), data };
      if (url.searchParams.get('action') === 'VEHEWB') return ok({ vehUpdDate: '25/11/2026 11:00:00 AM', validUpto: '26/11/2026 11:59:00 PM' });
      if (url.searchParams.get('action') === 'UPDATETRANSPORTER') return ok({ ewayBillNo: data.ewbNo, transporterId: data.transporterId, transUpdateDate: '25/11/2026 11:00:00 AM' });
      if (url.searchParams.get('action') === 'EXTENDVALIDITY') return ok({ ewayBillNo: data.ewbNo, updatedDate: '25/11/2026 11:00:00 AM', validUpto: '27/11/2026 11:59:00 PM' });
      if (url.searchParams.get('action') === 'CANEWB') {
        return send({ status: '1', data: aesEncrypt(JSON.stringify({ ewayBillNo: data.ewbNo, cancelDate: '25/11/2026 11:00:00 AM' }), state.sek) });
      }
    }
    res.statusCode = 404; send({ message: 'not found' });
  });

  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    resolve({ url: `http://127.0.0.1:${port}`, publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }), state, close: () => new Promise((r) => server.close(r)) });
  }));
}
