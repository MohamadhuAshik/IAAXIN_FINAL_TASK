/**
 * HTTP API end to end: Express router + MemoryRepository + portal client against the fake NIC.
 * Covers: ingest -> tax -> store, idempotent resend, e-Invoice generate/duplicate/cancel,
 * e-Waybill generate, GSTR-1 build from stored docs, error mapping (422/502/503), tenancy.
 */
import { makeRepo } from './helpers/repo.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createGstRouter } from '../src/service/app.js';
import { MemoryRepository } from '../src/service/repository.js';
import { EInvoiceApi, EWaybillApi, PROVIDER_TEMPLATE } from '../src/portal/client.js';
import { MemorySessionStore } from '../src/portal/sessionStore.js';
import { startMockNic } from './helpers/mockNic.js';

let nic; let server; let base; let portalForTest; const repo = makeRepo();
const tn = { city: 'Chennai', state: 'Tamil Nadu', gst_state_number: '33', country: 'India' };
const company = { id: 'co', address_title: 'Iaaxin Tech Labs', address_line1: '12 Anna Salai', pincode: '600002', ...tn, gstin: '33AAACI1195H1ZT' };
const custKA = { id: 'cust-ka', address_title: 'Acme Karnataka', address_line1: '1 MG Road', city: 'Bengaluru', pincode: '560001', state: 'Karnataka', gst_state_number: '29', country: 'India', gstin: '29AAFCA7488L1ZW' };
const custTN = { id: 'cust-tn', address_title: 'Local Buyer', address_line1: '5 Main Road', pincode: '639001', city: 'Karur', ...tn, gstin: null };
const line = { item_code: 'NDE-MAIL', item_name: 'NDE Mail Business', gst_hsn_code: '998315', qty: 10, rate: 1000, gst_treatment: 'Taxable', gst_rate: 18 };
const goods = { item_code: 'ROUTER', item_name: 'Edge Router', gst_hsn_code: '85176290', qty: 4, rate: 25000, gst_treatment: 'Taxable', gst_rate: 18 };
const inv = (over) => ({ doc_type: 'sales_invoice', name: 'NDE/26-27/0001', posting_date: '2026-11-20', company_name: 'Iaaxin Tech Labs', company_gstin: '33AAACI1195H1ZT', company_address: company, party_name: 'Acme Karnataka', gst_category: 'Registered Regular', billing_address: custKA, items: [line], ...over });

before(async () => {
  await repo.ready;
  nic = await startMockNic();
  const provider = { ...PROVIDER_TEMPLATE, baseUrl: nic.url };
  const sessions = new MemorySessionStore();
  const portalFor = async () => {
    const cfg = { provider, credentials: { gstin: '33AAACI1195H1ZT', username: 'nde', password: 'secret' }, nicPublicKey: nic.publicKeyPem, sessionStore: sessions, onLog: (l) => repo.logApi(l) };
    return { einvoice: new EInvoiceApi(cfg), ewaybill: new EWaybillApi(cfg) };
  };
  portalForTest = portalFor;
  const app = express();
  app.use((req, _res, next) => { req.orgId = req.headers['x-org'] || undefined; next(); });
  app.use('/gst/v1', createGstRouter({ repo, portalFor, now: () => new Date('2026-11-25T06:00:00Z') }));
  server = app.listen(0); base = `http://127.0.0.1:${server.address().port}/gst/v1`;
});
after(async () => { server.close(); await nic.close(); });

const call = async (method, path, body, org = 'org-1') => {
  const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', 'x-org': org }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json() };
};

test('settings: secrets rejected; e-Invoice switched on', async () => {
  assert.equal((await call('PUT', '/settings', { gsp_password: 'x' })).status, 422);
  const s = await call('PUT', '/settings', { enable_e_invoice: true, e_invoice_applicable_from: '2026-04-01' });
  assert.equal(s.body.enable_e_invoice, true);
  assert.equal(s.body.e_waybill_threshold, 50000);
});

test('ingest: inter-state invoice gets IGST, is stored, resend is idempotent', async () => {
  const r = await call('POST', '/documents', inv());
  assert.equal(r.status, 201);
  assert.equal(r.body.place_of_supply, '29-Karnataka');
  assert.equal(r.body.taxes.igst, 1800);
  assert.equal(r.body.base_rounded_total, 11800);
  await call('POST', '/documents', inv());
  assert.equal((await repo.listDocuments({ orgId: 'org-1' })).length, 1);
});

test('ingest: schema and GSTIN errors are 422 with codes', async () => {
  const bad = await call('POST', '/documents', { ...inv(), items: [] });
  assert.equal(bad.status, 422); assert.equal(bad.body.code, 'SCHEMA_INVALID');
  const g = await call('POST', '/documents', inv({ company_gstin: '33AAACI1195H1ZU' }));
  assert.equal(g.status, 422); assert.equal(g.body.code, 'GSTIN_CHECK_DIGIT');
});

test('tenancy: another org cannot see the document; missing tenant rejected', async () => {
  assert.equal((await call('GET', `/documents/sales_invoice/${encodeURIComponent('NDE/26-27/0001')}`, null, 'org-2')).status, 422);
  assert.equal((await call('GET', '/settings', null, '')).status, 422);
});

test('e-Invoice: generate, duplicate returns same IRN, cancel', async () => {
  const path = `/documents/sales_invoice/${encodeURIComponent('NDE/26-27/0001')}`;
  const g = await call('POST', `${path}/e-invoice`);
  assert.equal(g.status, 200); assert.match(g.body.irn, /^[0-9a-f]{64}$/);
  const doc = await call('GET', path);
  assert.equal(doc.body.irn, g.body.irn);
  // resend same invoice to portal (e.g. retry after timeout) -> duplicate handled
  await repo.updateDocument('org-1', doc.body, { irn: null });
  const dup = await call('POST', `${path}/e-invoice`);
  assert.equal(dup.body.duplicate, true); assert.equal(dup.body.irn, g.body.irn);
  const c = await call('POST', `${path}/e-invoice/cancel`, { reason: 'Data Entry Mistake' });
  assert.equal(c.body.cancelled, true);
  assert.equal((await call('GET', path)).body.irn, null);
  const regen = await call('POST', `${path}/e-invoice`);
  assert.equal(regen.status, 422);
  assert.equal(regen.body.code, 'EINV_ALREADY_CANCELLED');
});

test('e-Waybill: generate for goods invoice', async () => {
  await call('POST', '/documents', inv({ name: 'NDE/26-27/0002', items: [goods], transport: { mode_of_transport: 'Road', vehicle_no: 'TN47AB1234', distance: 0 } }));
  const r = await call('POST', `/documents/sales_invoice/${encodeURIComponent('NDE/26-27/0002')}/e-waybill`);
  assert.equal(r.status, 200); assert.equal(r.body.ewaybill, '391009149369'); assert.equal(r.body.distance, 37);
});

test('portal down -> 503 retryable', async () => {
  const app = express();
  app.use((req, _res, next) => { req.orgId = 'org-1'; next(); });
  const { publicKey } = (await import('node:crypto')).generateKeyPairSync('rsa', { modulusLength: 2048 });
  app.use('/', createGstRouter({ repo, now: () => new Date('2026-11-25'), portalFor: async () => ({ einvoice: new EInvoiceApi({ provider: { ...PROVIDER_TEMPLATE, baseUrl: 'http://127.0.0.1:9' }, credentials: { gstin: 'x', username: 'u', password: 'p' }, nicPublicKey: publicKey.export({ type: 'spki', format: 'pem' }), timeoutMs: 1500 }) }) }));
  const s = app.listen(0);
  const res = await fetch(`http://127.0.0.1:${s.address().port}/documents/sales_invoice/${encodeURIComponent('NDE/26-27/0002')}/e-invoice`, { method: 'POST' });
  s.close();
  assert.equal(res.status, 503); assert.equal((await res.json()).retryable, true);
});

test('GSTR-1: built from stored documents (B2B + B2CS + HSN)', async () => {
  await call('POST', '/documents', inv({ name: 'NDE/26-27/0003', party_name: 'Local Buyer', gst_category: 'Unregistered', billing_address: custTN, items: [{ ...line, qty: 1, rate: 500 }] }));
  const r = await call('GET', '/returns/gstr1?gstin=33AAACI1195H1ZT&period=112026&format=json');
  assert.equal(r.status, 200);
  const j = r.body;
  assert.equal(j.gstin, '33AAACI1195H1ZT'); assert.equal(j.fp, '112026');
  assert.equal(j.b2b[0].ctin, '29AAFCA7488L1ZW');
  assert.deepEqual(j.b2b[0].inv.map((i) => i.inum).sort(), ['NDE/26-27/0001', 'NDE/26-27/0002']);
  assert.equal(j.b2cs[0].sply_ty, 'INTRA'); assert.equal(j.b2cs[0].txval, 500); assert.equal(j.b2cs[0].camt, 45);
  const hsnTotal = [...(j.hsn.hsn_b2b || []), ...(j.hsn.hsn_b2c || [])].reduce((a, h) => a + h.txval, 0);
  assert.equal(hsnTotal, 10000 + 100000 + 500);
});

test('GSTR-1 table 13 from stored documents, advances via POST', async () => {
  await call('POST', '/documents', inv({ name: 'NDE/26-27/0004', docstatus: 2 }));
  const r = await call('POST', '/returns/gstr1?gstin=33AAACI1195H1ZT&period=112026&format=json', {
    advances_received: [{ name: 'ADV-1', posting_date: '2026-11-10', party: 'Acme', place_of_supply: '29-Karnataka', taxable_value: 1000, tax_amount: 180, cess_amount: 0, company_gstin: '33AAACI1195H1ZT' }],
  });
  const docs = r.body.doc_issue.doc_det[0];
  assert.equal(docs.doc_num, 1);
  assert.deepEqual(docs.docs[0], { num: 1, from: 'NDE/26-27/0001', to: 'NDE/26-27/0004', totnum: 4, cancel: 1, net_issue: 3 });
  assert.equal(r.body.at[0].pos, '29'); assert.equal(r.body.at[0].sply_ty, 'INTER'); assert.equal(r.body.at[0].itms[0].iamt, 180);
});

test('GSTR-2B import through the API, then listed as inward supplies', async () => {
  const { createRequire } = await import('node:module');
  const b = structuredClone(createRequire(import.meta.url)('./upstream-test_gstr_2b_v4_0.json'));
  b.data.gstin = '01AABCE2207R1ZV'; // upstream fixture GSTIN fails the check digit; the API validates it
  const r = await call('POST', '/returns/gstr2b/import', b, 'org-9');
  assert.equal(r.status, 200); assert.ok(r.body.created > 5);
  const list = await call('GET', `/inward-supplies?gstin=${b.data.gstin}&classification=B2B`, null, 'org-9');
  assert.equal(list.body[0].supplier_gstin, '01AABCE2207R1Z5');
  assert.equal((await call('GET', `/inward-supplies?gstin=${b.data.gstin}`, null, 'org-1')).body.length, 0, 'tenant isolation');
});

test('e-Waybill actions over the API: vehicle, transporter, extend, cancel', async () => {
  const path = `/documents/sales_invoice/${encodeURIComponent('NDE/26-27/0002')}/e-waybill`;
  const v = await call('POST', `${path}/vehicle`, { place_of_change: 'Karur', state: 'Tamil Nadu', reason: 'Due to Break Down', remark: 'Breakdown', valid_upto: '2026-11-26T18:29:00Z' });
  assert.equal(v.status, 200); assert.equal(nic.state.lastEwbAction.action, 'VEHEWB');
  assert.deepEqual([nic.state.lastEwbAction.data.fromState, nic.state.lastEwbAction.data.reasonCode, nic.state.lastEwbAction.data.vehicleNo], [33, 1, 'TN47AB1234']);
  const e = await call('POST', `${path}/extend`, { current_place: 'Karur', current_state: 'Tamil Nadu', current_pincode: '639001', remaining_distance: 10, consignment_status: 'In Movement', reason: 'Natural Calamity', valid_upto: '2026-11-25T10:00:00Z' });
  assert.equal(e.status, 200); assert.equal(nic.state.lastEwbAction.action, 'EXTENDVALIDITY'); assert.equal(nic.state.lastEwbAction.data.extnRsnCode, 1);
  const tooEarly = await call('POST', `${path}/extend`, { remaining_distance: 10, consignment_status: 'In Movement', valid_upto: '2026-11-27T10:00:00Z' });
  assert.equal(tooEarly.status, 422); assert.equal(tooEarly.body.code, 'EWB_EXTEND_WINDOW');
  const expired = await call('POST', `${path}/vehicle`, { state: 'Tamil Nadu', reason: 'Others', valid_upto: '2026-11-24T00:00:00Z' });
  assert.equal(expired.body.code, 'EWB_EXPIRED');
  const t = await call('POST', `${path}/transporter`, { gst_transporter_id: '05AAACG2140A1ZL', valid_upto: '2026-11-26T18:29:00Z' });
  assert.equal(t.status, 200); assert.equal(nic.state.lastEwbAction.data.transporterId, '05AAACG2140A1ZL');
  const c = await call('POST', `${path}/cancel`, { reason: 'Data Entry Mistake', remark: 'wrong qty' });
  assert.equal(c.status, 200); assert.equal(nic.state.lastEwbAction.data.cancelRsnCode, '3');
  assert.equal((await call('GET', `/documents/sales_invoice/${encodeURIComponent('NDE/26-27/0002')}`)).body.ewaybill, '');
  assert.equal((await call('POST', `${path}/cancel`, { reason: 'Duplicate' })).body.code, 'EWB_NOT_FOUND');
});

test('e-Waybill against an IRN goes through the e-Invoice API', async () => {
  await call('POST', '/documents', inv({ name: 'NDE/26-27/0005', items: [goods], transport: { mode_of_transport: 'Road', vehicle_no: 'TN47AB1234', distance: 120 } }));
  const path = `/documents/sales_invoice/${encodeURIComponent('NDE/26-27/0005')}`;
  assert.equal((await call('POST', `${path}/e-invoice`)).status, 200);
  const r = await call('POST', `${path}/e-waybill`);
  assert.equal(r.status, 200); assert.equal(r.body.ewaybill, '391009149370');
  assert.match(nic.state.lastEwbByIrn.Irn, /^[0-9a-f]{64}$/);
  // the IRP's pin-to-pin distance (37 km) replaced ours when the IRN was generated, as upstream does
  assert.deepEqual([nic.state.lastEwbByIrn.Distance, nic.state.lastEwbByIrn.VehNo], [37, 'TN47AB1234']);
});

test('GSTIN lookup: validation, portal lookup, cache, portal rejection', async () => {
  assert.equal((await call('GET', '/gstin/29AAFCA7488L1Z0')).body.code, 'GSTIN_CHECK_DIGIT');
  const r = await call('GET', '/gstin/29AAFCA7488L1ZW');
  assert.equal(r.status, 200); assert.equal(r.body.legal_name, 'ACME KARNATAKA PRIVATE LIMITED'); assert.equal(r.body.source, 'portal');
  const logins = nic.state.logins.einv;
  const cached = await call('GET', '/gstin/29AAFCA7488L1ZW');
  assert.equal(cached.body.legal_name, 'ACME KARNATAKA PRIVATE LIMITED');
  assert.equal(nic.state.logins.einv, logins);
  assert.deepEqual([r.body.status, r.body.is_blocked, r.body.address.city, r.body.address.gst_state_number], ['Active', false, 'Bengaluru', '29']);
  const unknown = await call('GET', '/gstin/27AAPFU0939F1ZV');
  assert.equal(unknown.status, 422); assert.equal(unknown.body.code, 'GSTIN_NOT_FOUND');
  assert.equal(await repo.getGstin('27AAPFU0939F1ZV'), null, 'a rejected lookup is not cached');
});

test('portal says no -> 502 with portal codes; inactive GSTIN is reported, not rejected', async () => {
  await call('POST', '/documents', inv({ name: 'BAD-IRN' }));
  const r = await call('POST', '/documents/sales_invoice/BAD-IRN/e-invoice');
  assert.equal(r.status, 502); assert.equal(r.body.code, 'PORTAL_ERROR'); assert.deepEqual(r.body.portal_codes, ['2172']);
  const g = await call('GET', '/gstin/24AANFA2641L1ZF');
  assert.equal(g.status, 200); assert.equal(g.body.status, 'Inactive');
});

test('portal down: e-Invoice marked Auto-Retry, retried by the job once the portal is back', async () => {
  const { retryPendingGenerations } = await import('../src/service/generation.js');
  await call('POST', '/documents', inv({ name: 'RETRY-1' }));
  nic.state.down = true;
  const r = await call('POST', '/documents/sales_invoice/RETRY-1/e-invoice');
  assert.equal(r.status, 503); assert.equal(r.body.auto_retry, true); assert.match(r.body.message, /retried every 5 minutes/);
  assert.equal((await repo.getDocument('org-1', 'sales_invoice', 'RETRY-1')).einvoice_status, 'Auto-Retry');
  assert.equal((await repo.getSettings('org-1')).is_retry_einv_ewb_generation_pending, true);
  // still down: stays queued, pending flag re-armed
  const still = await retryPendingGenerations({ repo, orgIds: ['org-1'], portalFor: portalForTest });
  assert.equal(still.find((x) => x.name === 'RETRY-1').status, 'Auto-Retry');
  nic.state.down = false;
  const done = await retryPendingGenerations({ repo, orgIds: ['org-1'], portalFor: portalForTest });
  assert.equal(done.find((x) => x.name === 'RETRY-1').status, 'Generated');
  const d = await repo.getDocument('org-1', 'sales_invoice', 'RETRY-1');
  assert.equal(d.einvoice_status, 'Generated'); assert.match(d.irn, /^[0-9a-f]{64}$/);
  assert.deepEqual(await retryPendingGenerations({ repo, orgIds: ['org-1'], portalFor: portalForTest }), [], 'nothing pending any more');
});

test('e-Waybill already generated on the portal (604) is an error, not an "undefined" number', async () => {
  await call('POST', '/documents', inv({ name: 'DUP', items: [goods], transport: { mode_of_transport: 'Road', vehicle_no: 'TN47AB1234', distance: 0 } }));
  const r = await call('POST', '/documents/sales_invoice/DUP/e-waybill');
  assert.equal(r.status, 502); assert.deepEqual(r.body.portal_codes, ['604']);
  assert.equal((await repo.getDocument('org-1', 'sales_invoice', 'DUP')).ewaybill, undefined);
});

test('list documents: filters, summary counts, and search work', async () => {
  const all = await call('GET', '/documents');
  assert.equal(all.status, 200);
  assert.ok(all.body.summary.total >= 3);
  assert.ok(Array.isArray(all.body.items));
  const hit = await call('GET', '/documents?search=RETRY-1&status=irn_generated');
  assert.equal(hit.status, 200);
  assert.equal(hit.body.items.length, 1);
  assert.equal(hit.body.items[0].name, 'RETRY-1');
  assert.equal(hit.body.summary.einvoice_generated, 1);
});

test('doctype guards and saved e-Invoice log endpoint', async () => {
  const saved = await call('GET', '/documents/sales_invoice/RETRY-1/e-invoice');
  assert.equal(saved.status, 200);
  assert.match(saved.body.irn, /^[0-9a-f]{64}$/);
  assert.equal(saved.body.reference_name, 'RETRY-1');

  await call('POST', '/documents', inv({ doc_type: 'purchase_invoice', name: 'PINV-NOEINV', bill_no: 'B-1', bill_date: '2026-11-20', billing_address: custKA, place_of_supply: '33-Tamil Nadu' }));
  const piPayload = await call('GET', '/documents/purchase_invoice/PINV-NOEINV/e-invoice/payload');
  assert.equal(piPayload.status, 422);
  assert.equal(piPayload.body.code, 'EINV_NOT_APPLICABLE_DOCTYPE');
  const piGen = await call('POST', '/documents/purchase_invoice/PINV-NOEINV/e-invoice');
  assert.equal(piGen.status, 422);
  assert.equal(piGen.body.code, 'EINV_NOT_APPLICABLE_DOCTYPE');

  await call('POST', '/documents', {
    doc_type: 'bill_of_entry',
    name: 'BOE-NOEWB',
    bill_of_entry_no: 'BOE-99',
    bill_of_entry_date: '2026-11-20',
    posting_date: '2026-11-20',
    company_name: 'Iaaxin Tech Labs',
    company_gstin: '33AAACI1195H1ZT',
    company_address: company,
    party_name: 'Foreign Supplier',
    gst_category: 'Overseas',
    items: [goods],
  });
  const boeEwb = await call('POST', '/documents/bill_of_entry/BOE-NOEWB/e-waybill');
  assert.equal(boeEwb.status, 422);
  assert.equal(boeEwb.body.code, 'EWB_NOT_APPLICABLE_DOCTYPE');

  const pdfRes = await fetch(`${base}/documents/sales_invoice/RETRY-1/pdf`, { headers: { 'x-org': 'org-1' } });
  assert.equal(pdfRes.status, 200);
  assert.equal(pdfRes.headers.get('content-type'), 'application/pdf');
  const pdfText = Buffer.from(await pdfRes.arrayBuffer()).toString('utf8');
  assert.match(pdfText, /^%PDF-1\.4/);
  assert.match(pdfText, /RETRY-1/);
  assert.match(pdfText, /%%EOF\s*$/);
});

test('Phase 2 Part A: e-Invoice QR SVG, portal sync, archive download, and auto-cancel within 24h vs expired', async () => {
  await call('POST', '/documents', inv({ name: 'PARTA-1' }));
  const gen = await call('POST', '/documents/sales_invoice/PARTA-1/e-invoice');
  assert.equal(gen.status, 200);

  // 1. QR SVG endpoint
  const qrRes = await fetch(`${base}/documents/sales_invoice/PARTA-1/e-invoice/qr`, { headers: { 'x-org': 'org-1' } });
  assert.equal(qrRes.status, 200);
  assert.match(qrRes.headers.get('content-type'), /image\/svg\+xml/);
  const svg = await qrRes.text();
  assert.match(svg, /^<svg /);
  assert.match(svg, /<path /);

  // 2. Sync from IRP (getEInvoiceByIrn) & Download archived JSON
  const syncRes = await call('POST', '/documents/sales_invoice/PARTA-1/e-invoice/sync');
  assert.equal(syncRes.status, 200);
  assert.equal(syncRes.body.signed_invoice, 'eyJ.signed.invoice');
  assert.ok(syncRes.body.synced_at);
  assert.ok(syncRes.body.archived_at);

  const dlRes = await fetch(`${base}/documents/sales_invoice/PARTA-1/e-invoice/download?format=json`, { headers: { 'x-org': 'org-1' } });
  assert.equal(dlRes.status, 200);
  assert.match(dlRes.headers.get('content-disposition'), /PARTA-1_einvoice\.json/);
  const dlJson = JSON.parse(await dlRes.text());
  assert.equal(dlJson.irn, gen.body.irn);
  assert.equal(dlJson.signed_invoice, 'eyJ.signed.invoice');
  assert.equal(dlJson.document.name, 'PARTA-1');

  // 3. Cancel without auto_cancel_irn preserves CANCEL_EINVOICE_FIRST; with auto_cancel_irn within 24h cancels both
  const blocked = await call('POST', '/documents/sales_invoice/PARTA-1/cancel');
  assert.equal(blocked.status, 422);
  assert.equal(blocked.body.code, 'CANCEL_EINVOICE_FIRST');

  const auto = await call('POST', '/documents/sales_invoice/PARTA-1/cancel', { auto_cancel_irn: true, reason: 'Order Cancelled' });
  assert.equal(auto.status, 200);
  assert.equal(auto.body.docstatus, 2);
  assert.equal(auto.body.irn_cancelled, true);

  // 4. Expired 24h window -> EINV_CANCEL_WINDOW_EXPIRED (suggest Credit Note)
  await call('POST', '/documents', inv({ name: 'PARTA-OLD' }));
  const genOld = await call('POST', '/documents/sales_invoice/PARTA-OLD/e-invoice');
  await repo.logEInvoice('org-1', { irn: genOld.body.irn, acknowledged_on: '2026-11-20 09:00:00' });
  const expired = await call('POST', '/documents/sales_invoice/PARTA-OLD/cancel', { auto_cancel_irn: true, reason: 'Order Cancelled' });
  assert.equal(expired.status, 422);
  assert.equal(expired.body.code, 'EINV_CANCEL_WINDOW_EXPIRED');

  // 5. Active e-Waybill blocks IRN cancel unless cancelled first or auto_cancel_ewb: true
  await call('POST', '/documents', inv({ name: 'PARTA-EWB', items: [goods], transport: { mode_of_transport: 'Road', vehicle_no: 'TN47AB1234', distance: 50 } }));
  const gIrn = await call('POST', '/documents/sales_invoice/PARTA-EWB/e-invoice');
  assert.equal(gIrn.status, 200);
  const gEwb = await call('POST', '/documents/sales_invoice/PARTA-EWB/e-waybill');
  assert.equal(gEwb.status, 200);
  assert.ok(gEwb.body.ewaybill);
  const blockIrn = await call('POST', '/documents/sales_invoice/PARTA-EWB/e-invoice/cancel', { reason: 'Order Cancelled' });
  assert.equal(blockIrn.status, 422);
  assert.equal(blockIrn.body.code, 'EWB_ACTIVE_CANCEL_FIRST');
  const okIrn = await call('POST', '/documents/sales_invoice/PARTA-EWB/e-invoice/cancel', { reason: 'Order Cancelled', auto_cancel_ewb: true });
  assert.equal(okIrn.status, 200);
  assert.equal(okIrn.body.cancelled, true);
  assert.equal(okIrn.body.ewaybill_cancelled, true);
});

test('Phase 2 Part B (#18): inline ?auto_generate=true generates IRN + auto e-Waybill and respects ?auto_generate=false', async () => {
  const skipped = await call('POST', '/documents?auto_generate=false', inv({
    name: 'AUTOGEN-OFF',
    items: [goods],
    transport: { mode_of_transport: 'Road', vehicle_no: 'TN47AB1234', distance: 50 },
  }));
  assert.equal(skipped.status, 201);
  assert.equal(skipped.body.irn || null, null);
  assert.equal(skipped.body.auto_generation, undefined);

  const autoRes = await call('POST', '/documents?auto_generate=true', inv({
    name: 'AUTOGEN-ON',
    items: [goods],
    transport: { mode_of_transport: 'Road', vehicle_no: 'TN47AB1234', distance: 50 },
  }));
  assert.equal(autoRes.status, 201);
  assert.ok(autoRes.body.irn);
  assert.ok(autoRes.body.ewaybill);
  assert.equal(autoRes.body.auto_generation?.mode, 'in_process');
  assert.equal(autoRes.body.auto_generation?.einvoice?.irn, autoRes.body.irn);
  assert.equal(autoRes.body.auto_generation?.ewaybill?.ewaybill, autoRes.body.ewaybill);
});

test('Phase 2 Part B (#24): bulk e-Invoice generation partial failure -> list/get -> retry failed to completion', async () => {
  await call('POST', '/documents', inv({ name: 'BULK-OK-1' }));
  await call('POST', '/documents', inv({
    name: 'BULK-OK-2',
    items: [goods],
    transport: { mode_of_transport: 'Road', vehicle_no: 'TN47AB1234', distance: 50 },
  }));
  await call('POST', '/documents', inv({
    name: 'BULK-FAIL-3',
    gst_category: 'Unregistered',
    billing_address: custTN,
  }));

  const bulk = await call('POST', '/e-invoice/bulk', {
    kind: 'e-Invoice',
    documents: [
      { doc_type: 'sales_invoice', name: 'BULK-OK-1' },
      { doc_type: 'sales_invoice', name: 'BULK-FAIL-3' },
      { doc_type: 'sales_invoice', name: 'BULK-OK-2' },
    ],
  });
  assert.equal(bulk.status, 201);
  assert.equal(bulk.body.execution_mode, 'in_process');
  assert.equal(bulk.body.status, 'Completed with Errors');
  assert.equal(bulk.body.total, 3);
  assert.equal(bulk.body.succeeded, 2);
  assert.equal(bulk.body.failed, 1);

  const listRes = await call('GET', '/e-invoice/bulk');
  assert.equal(listRes.status, 200);
  assert.ok(listRes.body.some((j) => j.job_id === bulk.body.job_id));

  const getRes = await call('GET', `/e-invoice/bulk/${bulk.body.job_id}`);
  assert.equal(getRes.status, 200);
  const failedItem = getRes.body.items.find((i) => i.name === 'BULK-FAIL-3');
  assert.equal(failedItem.status, 'Failed');
  assert.ok(failedItem.error_code);

  // Fix the failing document (B2C -> B2B Registered Regular), then retry the failed item
  await call('POST', '/documents', inv({ name: 'BULK-FAIL-3' }));
  const retried = await call('POST', `/e-invoice/bulk/${bulk.body.job_id}/retry`);
  assert.equal(retried.status, 200);
  assert.equal(retried.body.status, 'Completed');
  assert.equal(retried.body.succeeded, 3);
  assert.equal(retried.body.failed, 0);
});

test('Phase 2 Part B (#18, #22, #24): Temporal client wiring (idempotent auto-gen, autoCancel unwrap, bulk 202)', async () => {
  await call('PUT', '/settings', { auto_generate_e_invoice: true });
  const startedIds = new Set();
  const calls = [];
  const fakeTemporal = {
    workflow: {
      start: async (workflowName, opts) => {
        calls.push({ kind: 'start', workflowName, opts });
        if (startedIds.has(opts.workflowId)) {
          const err = new Error('Workflow execution already started');
          err.name = 'WorkflowExecutionAlreadyStartedError';
          throw err;
        }
        startedIds.add(opts.workflowId);
        return { workflowId: opts.workflowId };
      },
      execute: async (workflowName, opts) => {
        calls.push({ kind: 'execute', workflowName, opts });
        if (workflowName === 'autoCancel') {
          throw Object.assign(new Error('Workflow failed'), {
            cause: Object.assign(new Error('Portal 24h cancel window expired'), {
              type: 'EINV_CANCEL_WINDOW_EXPIRED',
            }),
          });
        }
        return {};
      },
      getHandle: () => ({ query: async () => ({ processed: 1, total: 1 }) }),
    },
  };

  const tApp = express();
  tApp.use((req, _res, next) => { req.orgId = req.headers['x-org'] || undefined; next(); });
  tApp.use('/gst/v1', createGstRouter({
    repo,
    portalFor: portalForTest,
    temporalClientFor: async () => fakeTemporal,
    now: () => new Date('2026-11-25T06:00:00Z'),
  }));
  const tServer = tApp.listen(0);
  const tBase = `http://127.0.0.1:${tServer.address().port}/gst/v1`;
  const tCall = async (method, path, body) => {
    const res = await fetch(tBase + path, {
      method,
      headers: { 'content-type': 'application/json', 'x-org': 'org-1' },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  };

  try {
    // 1. Idempotent Temporal autoGenerateEInvoiceEwb start on save
    const s1 = await tCall('POST', '/documents', inv({ name: 'TEMP-AUTOGEN-1' }));
    assert.equal(s1.status, 201);
    assert.equal(s1.body.auto_generation?.mode, 'temporal');
    assert.equal(s1.body.auto_generation?.already_started, false);
    assert.match(s1.body.auto_generation?.workflow_id, /^auto-gen-org-1-sales_invoice-TEMP-AUTOGEN-1-/);

    const s2 = await tCall('POST', '/documents', inv({ name: 'TEMP-AUTOGEN-1' }));
    assert.equal(s2.status, 201);
    assert.equal(s2.body.auto_generation?.already_started, true);

    // 2. Generate IRN so cancel triggers autoCancel Temporal dispatch & 422 error unwrap
    const g1 = await tCall('POST', '/documents/sales_invoice/TEMP-AUTOGEN-1/e-invoice');
    assert.equal(g1.status, 200);
    const c1 = await tCall('POST', '/documents/sales_invoice/TEMP-AUTOGEN-1/cancel', { auto_cancel_irn: true });
    assert.equal(c1.status, 422);
    assert.equal(c1.body.code, 'EINV_CANCEL_WINDOW_EXPIRED');
    assert.ok(calls.some((c) => c.kind === 'execute' && c.workflowName === 'autoCancel'));

    // 3. Bulk 202 Queued via Temporal parent workflow
    const b1 = await tCall('POST', '/e-invoice/bulk', {
      kind: 'e-Invoice',
      documents: [{ doc_type: 'sales_invoice', name: 'TEMP-AUTOGEN-1' }],
    });
    assert.equal(b1.status, 202);
    assert.equal(b1.body.status, 'Queued');
    assert.equal(b1.body.execution_mode, 'temporal');
    assert.ok(calls.some((c) => c.kind === 'start' && c.workflowName === 'bulkGenerate'));
  } finally {
    tServer.close();
  }
});

test('Phase 2 Part B (#24 e-Waybill): bulk e-Waybill generation across sales & purchase invoices + ewb_pending filter', async () => {
  await call('POST', '/documents', inv({
    doc_type: 'purchase_invoice',
    name: 'BULK-EWB-PI',
    bill_no: 'SUP-901',
    bill_date: '2026-11-20',
    billing_address: custKA,
    company_address: company,
    items: [goods],
    transport: { mode_of_transport: 'Road', vehicle_no: 'TN47AB1234', distance: 50 },
  }));
  await call('POST', '/documents', inv({
    doc_type: 'sales_invoice',
    name: 'BULK-EWB-SI',
    items: [goods],
    transport: { mode_of_transport: 'Road', vehicle_no: 'TN47AB1234', distance: 50 },
  }));

  const pendingList = await call('GET', '/documents?status=ewb_pending');
  assert.equal(pendingList.status, 200);
  assert.ok(pendingList.body.items.some((d) => d.name === 'BULK-EWB-PI'));
  assert.ok(pendingList.body.items.some((d) => d.name === 'BULK-EWB-SI'));

  const bulkEwb = await call('POST', '/e-invoice/bulk', {
    kind: 'e-Waybill',
    documents: [
      { doc_type: 'purchase_invoice', name: 'BULK-EWB-PI' },
      { doc_type: 'sales_invoice', name: 'BULK-EWB-SI' },
    ],
  });
  assert.equal(bulkEwb.status, 201);
  assert.equal(bulkEwb.body.kind, 'e-Waybill');
  assert.equal(bulkEwb.body.status, 'Completed');
  assert.equal(bulkEwb.body.succeeded, 2);
  assert.ok(bulkEwb.body.items.every((it) => Boolean(it.ewaybill)));
});

test('Gap #55: transporter master CRUD, NIC GetTransporterDetails lookup, and Part-B transport sync', async () => {
  // 1. Lookup from NIC & cache to gst_transporters
  const look = await call('GET', '/transporters/lookup?trn_no=06JKLMN0123Q1Z5&save=true');
  assert.equal(look.status, 200);
  assert.equal(look.body.transporter_id, '06JKLMN0123Q1Z5');
  assert.equal(look.body.transporter_name, 'BlueDart Logistics');
  assert.equal(look.body.saved, true);

  // Non-check-digit Transporter ID (88/0 suffix) still passes isTransporterId validation
  const trnNoCheck = await call('GET', '/transporters/lookup?trn_no=29AAFCA7488L1Z0');
  assert.equal(trnNoCheck.status, 200);
  assert.equal(trnNoCheck.body.transporter_name, 'VRL Logistics');

  // Portal 328 -> 422 TRANSPORTER_NOT_FOUND
  const missing = await call('GET', '/transporters/lookup?trn_no=99AAAAA0000A1Z5');
  assert.equal(missing.status, 422);
  assert.equal(missing.body.code, 'TRANSPORTER_NOT_FOUND');

  // 2. Manual create, update, list search, delete
  const created = await call('POST', '/transporters', {
    transporter_id: '33AAACI1195H1Z0',
    transporter_name: 'Chennai Cargo',
    default_mode: 'Road',
    default_vehicle_no: 'TN09XY9999',
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.state, 'Tamil Nadu');

  const updated = await call('PUT', '/transporters/33AAACI1195H1Z0', {
    transporter_name: 'Chennai Cargo Updated',
    is_active: true,
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.transporter_name, 'Chennai Cargo Updated');

  const listed = await call('GET', '/transporters?search=BlueDart');
  assert.equal(listed.status, 200);
  assert.equal(listed.body.length, 1);

  // 3. Part-B vehicle & transporter update syncs transport back onto gst_transactions
  await call('POST', '/documents', inv({
    name: 'TRN-PARTB-1',
    items: [goods],
    transport: { mode_of_transport: 'Road', vehicle_no: 'TN01AA1111', distance: 80 },
  }));
  const ewbGen = await call('POST', '/documents/sales_invoice/TRN-PARTB-1/e-waybill');
  assert.equal(ewbGen.status, 200);

  const vehUpd = await call('POST', '/documents/sales_invoice/TRN-PARTB-1/e-waybill/vehicle', {
    vehicle_no: 'TN47ZZ8888',
    mode_of_transport: 'Road',
    place_of_change: 'Salem',
    state: 'Tamil Nadu',
    reason: 'Due to Break Down',
  });
  assert.equal(vehUpd.status, 200);

  const trnUpd = await call('POST', '/documents/sales_invoice/TRN-PARTB-1/e-waybill/transporter', {
    gst_transporter_id: '06JKLMN0123Q1Z5',
    transporter_name: 'BlueDart Logistics',
  });
  assert.equal(trnUpd.status, 200);

  const docAfter = await call('GET', '/documents/sales_invoice/TRN-PARTB-1');
  assert.equal(docAfter.status, 200);
  assert.equal(docAfter.body.transport.vehicle_no, 'TN47ZZ8888');
  assert.equal(docAfter.body.transport.gst_transporter_id, '06JKLMN0123Q1Z5');
  assert.equal(docAfter.body.transport.transporter_name, 'BlueDart Logistics');

  const del = await call('DELETE', '/transporters/33AAACI1195H1Z0');
  assert.equal(del.status, 200);
  assert.equal(del.body.deleted, true);
});

test('Gap #58: e-Waybill validity tracking, ±8h extend prompt classification, expiry-watch alerts, and valid_upto sync', async () => {
  // Server `now` in service.test.js is 2026-11-25T06:00:00Z
  await call('POST', '/documents', inv({
    name: 'EWB-EXP-SOON',
    items: [goods],
    transport: { mode_of_transport: 'Road', vehicle_no: 'TN47AB1234', distance: 120 },
  }));
  const g1 = await call('POST', '/documents/sales_invoice/EWB-EXP-SOON/e-waybill');
  assert.equal(g1.status, 200);

  // Set log valid_upto to 2026-11-25T10:00:00Z (4h remaining from 06:00Z -> Expiring Soon + can_extend_now)
  await repo.logEWaybill('org-1', {
    e_waybill_number: String(g1.body.ewaybill),
    valid_upto: '2026-11-25T10:00:00Z',
    reference_name: 'EWB-EXP-SOON',
  });

  const valRes = await call('GET', '/e-waybills/validity?status=Expiring%20Soon');
  assert.equal(valRes.status, 200);
  const item = valRes.body.items.find((x) => x.name === 'EWB-EXP-SOON');
  assert.ok(item);
  assert.equal(item.validity_state, 'Expiring Soon');
  assert.equal(item.hours_remaining, 4);
  assert.equal(item.can_extend_now, true);

  // Hourly expiry-watch emits deduplicated ewb_expiring notification
  const watch1 = await call('POST', '/e-waybills/expiry-watch', {});
  assert.equal(watch1.status, 200);
  assert.ok(watch1.body.total_alerts >= 1);

  const notifs = await call('GET', '/notifications?category=ewb_expiring');
  assert.equal(notifs.status, 200);
  const alert = notifs.body.items.find((n) => n.entity_id === 'sales_invoice|EWB-EXP-SOON');
  assert.ok(alert);
  assert.equal(alert.severity, 'warning');

  // Re-running expiry-watch dedupes cleanly (no duplicate notification)
  const countBefore = notifs.body.items.length;
  await call('POST', '/e-waybills/expiry-watch', {});
  const notifsAfter = await call('GET', '/notifications?category=ewb_expiring');
  assert.equal(notifsAfter.body.items.length, countBefore);

  // Extend validity -> persists updated valid_upto back to gst_e_waybill_log (moves from Expiring Soon to Active)
  const ext = await call('POST', '/documents/sales_invoice/EWB-EXP-SOON/e-waybill/extend', {
    current_place: 'Salem',
    current_state: 'Tamil Nadu',
    current_pincode: '636001',
    remaining_distance: 40,
    consignment_status: 'In Movement',
    reason: 'Natural Calamity',
    valid_upto: '2026-11-25T10:00:00Z',
  });
  assert.equal(ext.status, 200);

  const valAfter = await call('GET', '/e-waybills/validity');
  assert.equal(valAfter.status, 200);
  const updatedItem = valAfter.body.items.find((x) => x.name === 'EWB-EXP-SOON');
  assert.equal(updatedItem.validity_state, 'Active');
});

test('Gap #59: e-Waybill status sync, GetEwayBillsByDate, chronological history, and external portal cancel detection', async () => {
  await call('POST', '/documents', inv({
    name: 'EWB-SYNC-1',
    items: [goods],
    transport: { mode_of_transport: 'Road', vehicle_no: 'TN47AA1010', distance: 60 },
  }));
  const gen = await call('POST', '/documents/sales_invoice/EWB-SYNC-1/e-waybill');
  assert.equal(gen.status, 200);
  const ewbNo = String(gen.body.ewaybill);

  // Update Part-B vehicle so timeline has multiple events
  const veh = await call('POST', '/documents/sales_invoice/EWB-SYNC-1/e-waybill/vehicle', {
    vehicle_no: 'TN47BB2020',
    mode_of_transport: 'Road',
    place_of_change: 'Madurai',
    state: 'Tamil Nadu',
    reason: 'Due to Trans Shipment',
  });
  assert.equal(veh.status, 200);

  // Sync single e-Waybill via NIC GetEwayBill
  const singleSync = await call('POST', '/documents/sales_invoice/EWB-SYNC-1/e-waybill/sync');
  assert.equal(singleSync.status, 200);
  assert.equal(singleSync.body.synced, true);
  assert.equal(singleSync.body.portal_status, 'ACT');

  // Seed a counterparty portal-only EWB on mock NIC for 25/11/2026 & call sync-by-date
  nic.state.ewbs.set('391999888777', {
    ewbNo: 391999888777,
    ewayBillDate: '25/11/2026 09:30:00 AM',
    genDateDmy: '25/11/2026',
    validUpto: '2026-11-26 23:59:00',
    status: 'ACT',
    genGstin: '29AAFCA7488L1ZW',
    docNo: 'SUP-9001',
    docDate: '2026-11-25',
    totInvValue: 18500,
    vehicleNo: 'KA01CC3344',
    VehiclListDetails: [],
  });

  const dateSync = await call('POST', '/e-waybills/sync-by-date', { date: '2026-11-25' });
  assert.equal(dateSync.status, 200);
  assert.ok(dateSync.body.total_fetched >= 1);
  assert.ok(dateSync.body.portal_only >= 1);

  // Full tracker lists both local and portal-only EWBs
  const tracker = await call('GET', '/e-waybills');
  assert.equal(tracker.status, 200);
  assert.ok(tracker.body.summary.portal_only >= 1);
  assert.ok(tracker.body.items.some((x) => x.ewaybill === ewbNo));
  assert.ok(tracker.body.items.some((x) => x.ewaybill === '391999888777' && x.source === 'portal_only'));

  // Chronological history includes Generated, Part-B, and Portal Synced
  const hist = await call('GET', `/e-waybills/${ewbNo}/history`);
  assert.equal(hist.status, 200);
  assert.equal(hist.body.ewaybill, ewbNo);
  assert.ok(hist.body.timeline.length >= 2);

  // Simulate external portal cancellation -> status-sync reconciles doc & emits alert
  const existingPortalRow = nic.state.ewbs.get(ewbNo);
  nic.state.ewbs.set(ewbNo, { ...existingPortalRow, status: 'CNL' });

  const fullSync = await call('POST', '/e-waybills/status-sync', { date: '2026-11-25' });
  assert.equal(fullSync.status, 200);
  assert.ok(fullSync.body.external_cancellations >= 1);

  const docAfter = await call('GET', '/documents/sales_invoice/EWB-SYNC-1');
  assert.equal(docAfter.body.e_waybill_status, 'Cancelled');
  assert.equal(docAfter.body.ewaybill, '');
});
