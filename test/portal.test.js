/**
 * Portal client against a local fake NIC server (test/helpers/mockNic.js):
 * login + SEK exchange, AES payloads, REK/HMAC verification, token-expiry re-login,
 * duplicate IRN, ignored vs fatal error codes, secret masking in logs.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startMockNic } from './helpers/mockNic.js';
import { EInvoiceApi, EWaybillApi, PROVIDER_TEMPLATE, GstApiError, GstServerError } from '../src/portal/client.js';
import { MemorySessionStore } from '../src/portal/sessionStore.js';

const creds = { gstin: '24AAQCA8719H1ZC', username: 'nde_api', password: 'secret' };
const invoice = { Version: '1.1', SellerDtls: { Gstin: '24AAQCA8719H1ZC' }, DocDtls: { Typ: 'INV', No: 'INV-1', Dt: '25/11/2026' } };

async function setup(opts) {
  const nic = await startMockNic(opts);
  const logs = [];
  const cfg = { provider: { ...PROVIDER_TEMPLATE, baseUrl: nic.url }, credentials: creds, nicPublicKey: nic.publicKeyPem, sessionStore: new MemorySessionStore(), onLog: (l) => logs.push(l) };
  return { nic, logs, cfg };
}

test('e-Invoice: login, encrypted generate IRN with REK+HMAC, distance parsed, duplicate IRN', async () => {
  const { nic, logs, cfg } = await setup();
  try {
    const api = new EInvoiceApi(cfg);
    const r = await api.generateIrn(invoice);
    assert.match(r.Irn, /^[0-9a-f]{64}$/);
    assert.equal(r.distance, 37);
    assert.equal(nic.state.logins.einv, 1);
    const dup = await api.generateIrn(invoice);
    assert.equal(dup.error_code, '2150');
    assert.equal(dup.Desc.Irn, r.Irn);
    assert.equal(nic.state.logins.einv, 1, 'session reused');
    const c = await api.cancelIrn({ Irn: r.Irn, CnlRsn: '1', CnlRem: 'Duplicate' });
    assert.equal(c.Irn, r.Irn);
    // secrets never reach the logs
    const logged = JSON.stringify(logs);
    assert.ok(!logged.includes('secret') && !logged.includes(nic.state.sek.toString('base64')));
  } finally { await nic.close(); }
});

test('e-Invoice: expired token (1005) triggers exactly one re-login', async () => {
  const { nic, cfg } = await setup({ expireFirstInvoiceToken: true });
  try {
    const r = await new EInvoiceApi(cfg).generateIrn({ ...invoice, DocDtls: { ...invoice.DocDtls, No: 'INV-2' } });
    assert.ok(r.Irn);
    assert.equal(nic.state.logins.einv, 2);
  } finally { await nic.close(); }
});

test('e-Invoice: wrong password is a GstApiError', async () => {
  const { nic, cfg } = await setup();
  try {
    await assert.rejects(new EInvoiceApi({ ...cfg, credentials: { ...creds, password: 'nope' } }).generateIrn(invoice), GstApiError);
  } finally { await nic.close(); }
});

test('e-Waybill: generate, ignored 604, fatal codes, 238 re-login, cancel', async () => {
  const { nic, cfg } = await setup({ expireFirstEwbToken: true });
  try {
    const api = new EWaybillApi(cfg);
    const r = await api.generateEWaybill({ docNo: 'INV-1' });
    assert.equal(r.ewayBillNo, 391009149369);
    assert.equal(r.distance, 37);
    assert.equal(nic.state.logins.ewb, 2, 're-login after 238');
    const dup = await api.generateEWaybill({ docNo: 'DUP' });
    assert.equal(dup.error_code, '604');
    await assert.rejects(api.generateEWaybill({ docNo: 'BAD' }), (e) => e instanceof GstApiError && e.codes.join() === '201,202');
    const c = await api.cancelEWaybill({ ewbNo: 391009149369, cancelRsnCode: '2', cancelRmrk: 'Order Cancelled' });
    assert.equal(c.ewayBillNo, 391009149369);
  } finally { await nic.close(); }
});

test('server down is a retryable GstServerError', async () => {
  const { publicKey } = (await import('node:crypto')).generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = publicKey.export({ type: 'spki', format: 'pem' });
  const api = new EInvoiceApi({ provider: { ...PROVIDER_TEMPLATE, baseUrl: 'http://127.0.0.1:9' }, credentials: creds, nicPublicKey: pem, timeoutMs: 2000 });
  await assert.rejects(api.generateIrn(invoice), GstServerError);
});
