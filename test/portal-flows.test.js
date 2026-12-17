/**
 * End to end over the HTTP API with the fake GSTN: OTP session, 2B / 2A / IMS download into
 * storage, IMS upload + status, and GSTR-1 upload -> status -> proceed -> file (EVC), guarded by
 * the books check.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import express from 'express';
import { makeRepo } from './helpers/repo.js';
import { startMockGstn } from './helpers/mockGstn.js';
import { createGstRouter } from '../src/service/app.js';
import { GstReturnsApi } from '../src/portal/returnsClient.js';
import { MemorySessionStore } from '../src/portal/sessionStore.js';

const req = createRequire(import.meta.url);
const GSTIN = '33AAACI1195H1ZT';
let g; let srv; let base; const repo = makeRepo(); const sessions = new MemorySessionStore();
const call = async (m, p, b) => { const r = await fetch(base + p, { method: m, headers: { 'content-type': 'application/json' }, body: b && JSON.stringify(b) }); return { status: r.status, body: await r.json() }; };

before(async () => {
  await repo.ready;
  const B = structuredClone(req('./upstream-test_gstr_2b_v4_0.json').data);
  g = await startMockGstn({ twoB: { docdata: B.docdata } });
  const app = express();
  app.use((r, _s, n) => { r.orgId = 'org'; n(); });
  app.use('/', createGstRouter({ repo, now: () => new Date('2026-12-05'), returnsApiFor: async (_o, gstin) => new GstReturnsApi({ provider: { baseUrl: g.url }, credentials: { gstin, username: 'iaaxin' }, gstnCertificate: g.publicKeyPem, sessionStore: sessions }) }));
  srv = app.listen(0); base = `http://127.0.0.1:${srv.address().port}`;
});
after(async () => { srv.close(); await g.close(); });

test('OTP: download without a session asks for OTP (428); bad OTP 422; good OTP opens the session', async () => {
  const r = await call('POST', '/portal/gstr2b/download', { gstin: GSTIN, period: '032020' });
  assert.equal(r.status, 428); assert.equal(r.body.code, 'OTP_REQUIRED');
  assert.equal((await call('POST', '/portal/otp/verify', { gstin: GSTIN, otp: '111111' })).body.code, 'INVALID_OTP');
  assert.deepEqual((await call('POST', '/portal/otp/verify', { gstin: GSTIN, otp: g.otp })).body, { authenticated: true, expires_in_minutes: 360 });
  assert.equal((await call('GET', `/portal/filing-preference?gstin=${GSTIN}&fy=2026-27`)).body.response[0].preference, 'M');
});

test('GSTR-2B and GSTR-2A download land in inward supplies', async () => {
  const b = await call('POST', '/portal/gstr2b/download', { gstin: GSTIN, period: '032020' });
  assert.equal(b.status, 200); assert.equal(b.body.status, 'imported'); assert.ok(b.body.created > 5);
  const a = await call('POST', '/portal/gstr2a/download', { gstin: GSTIN, period: '032020' });
  assert.equal(a.status, 200); assert.ok(a.body.not_found.includes('TDS'));
  assert.ok((await call('GET', `/inward-supplies?gstin=${GSTIN}&classification=B2B`)).body.some((x) => x.is_downloaded_from_2a === 1 || x.is_downloaded_from_2b === 1));
});

test('IMS: download, act, upload, poll status -> previous action recorded', async () => {
  const d = await call('POST', '/portal/ims/download', { gstin: GSTIN });
  assert.equal(d.body.status, 'imported'); assert.equal(d.body.created, 1);
  const [row] = (await call('GET', `/inward-supplies?gstin=${GSTIN}`)).body.filter((x) => x.bill_no === 'IMS-9');
  await call('POST', '/ims/action', { inward_supplies: [row._key], action: 'Accepted' });
  const u = await call('POST', '/portal/ims/upload', { gstin: GSTIN });
  assert.equal(u.body.status, 'submitted');
  assert.equal(g.state.ims.saved[0].invdata.b2b[0].action, 'A');
  const s = await call('GET', `/portal/ims/upload/status?gstin=${GSTIN}&transaction_id=${u.body.transaction_id}`);
  assert.equal(s.body.status, 'processed');
  assert.equal((await call('POST', '/portal/ims/upload', { gstin: GSTIN })).body.status, 'nothing_to_upload');
});

test('IMS queued download completes from encrypted file parts', async () => {
  const r = await call('POST', '/portal/ims/download/complete', { gstin: GSTIN, token: 'TOKEN-1' });
  assert.equal(r.body.status, 'imported'); assert.equal(r.body.created, 2);
});

test('GSTR-1: refused until books check passes; then upload, status, proceed, file with EVC', async () => {
  const tn = { city: 'Chennai', state: 'Tamil Nadu', gst_state_number: '33', country: 'India' };
  const company = { id: 'co', address_title: 'Iaaxin', address_line1: '1 Road', pincode: '600002', ...tn, gstin: GSTIN };
  const ka = { id: 'ka', address_title: 'Acme KA', address_line1: '2 Road', city: 'Bengaluru', pincode: '560001', state: 'Karnataka', gst_state_number: '29', country: 'India', gstin: '29AAFCA7488L1ZW' };
  await call('POST', '/documents', { doc_type: 'sales_invoice', name: 'S-1', posting_date: '2026-11-10', company_name: 'Iaaxin', company_gstin: GSTIN, company_address: company, party_name: 'Acme KA', gst_category: 'Registered Regular', billing_address: ka, items: [{ item_code: 'S', item_name: 'Svc', gst_hsn_code: '998315', qty: 1, rate: 10000, gst_treatment: 'Taxable', gst_rate: 18 }] });
  const blocked = await call('POST', '/portal/gstr1/upload', { gstin: GSTIN, period: '112026' });
  assert.equal(blocked.status, 422); assert.equal(blocked.body.code, 'BOOKS_CHECK_MISSING');
  await call('POST', '/books-check', { gstin: GSTIN, period: '112026', ledger: [{ doc_type: 'sales_invoice', name: 'S-1', taxable_value: 10000, igst: 1800, cgst: 0, sgst: 0, cess: 0 }] });
  const up = await call('POST', '/portal/gstr1/upload', { gstin: GSTIN, period: '112026' });
  assert.deepEqual(up.body, { status: 'submitted', reference_id: 'REF-1' });
  assert.equal(g.state.saved['112026'].b2b[0].inv[0].inum, 'S-1');
  assert.equal((await call('GET', `/portal/gstr1/status?gstin=${GSTIN}&period=112026`)).body.status, 'processed');
  const cmp = await call('POST', '/portal/gstr1/compare', { gstin: GSTIN, period: '112026' });
  assert.equal(cmp.body.status, 'compared');
  assert.equal(cmp.body.reconcile['B2B Regular'], undefined, 'uploaded invoice matches the portal');
  assert.equal((await repo.getReturn('org', 'GSTR1', GSTIN, '112026')).books['B2B Regular']['S-1'].upload_status, 'Uploaded');
  g.state.saved['112026'].b2b[0].inv[0].val = 99999; g.state.saved['112026'].b2b[0].inv[0].itms = [{ num: 1, itm_det: { rt: 18, txval: 5000, iamt: 900, csamt: 0 } }];
  const cmp2 = await call('POST', '/portal/gstr1/compare', { gstin: GSTIN, period: '112026' });
  assert.equal(cmp2.body.reconcile['B2B Regular']['S-1'].match_status, 'Mismatch');
  assert.equal(cmp2.body.reconcile['B2B Regular']['S-1'].total_taxable_value, 5000);
  const pr = await call('POST', '/portal/gstr1/proceed', { gstin: GSTIN, period: '112026' });
  assert.equal(pr.body.status, 'ready_to_file'); assert.equal(pr.body.summary.sec_sum[0].ttl_rec, 1);
  assert.equal((await call('POST', '/portal/gstr1/file', { gstin: GSTIN, period: '112026' })).body.code, 'EVC_REQUIRED');
  const f = await call('POST', '/portal/gstr1/file', { gstin: GSTIN, period: '112026', pan: 'AAACI1195H', evc_otp: '987654' });
  assert.deepEqual(f.body, { status: 'filed', ack_num: 'AA3311260000001' });
  assert.equal((await repo.getReturn('org', 'GSTR1', GSTIN, '112026')).filing_status, 'filed');
});

test('Excel export of the downloaded 2B (portal format)', async () => {
  const res = await fetch(`${base}/exports/gstr2b?gstin=${GSTIN}&periods=032020`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-disposition'), /GSTR-2B-33AAACI1195H1ZT-032020\.xlsx/);
  const { loadWorkbook } = await import('../src/exports/templateExporter.js');
  const wb = await loadWorkbook(Buffer.from(await res.arrayBuffer()));
  assert.equal(wb.getWorksheet('B2B').getCell(7, 3).value, 'S008400');
  assert.equal((await call('GET', `/exports/gstr2b?gstin=${GSTIN}&periods=012020`)).body.code, 'NOT_FOUND');
});

test('GSTR-3B on the portal: save -> view -> submit -> offset -> file; claim periods freeze', async () => {
  const save = await call('POST', '/portal/gstr3b/save', { gstin: GSTIN, period: '112026' });
  assert.deepEqual(save.body, { status: 'saved', reference_id: 'REF-3B' });
  assert.equal(g.state.saved3b.sup_details.osup_det.iamt, 1800);
  const view = await call('GET', `/portal/gstr3b/view?gstin=${GSTIN}&period=112026`);
  assert.equal(view.body.summary.sup_details.osup_det.iamt, 1800); assert.ok(view.body.auto_calculated);
  assert.equal((await call('POST', '/portal/gstr3b/offset', { gstin: GSTIN, period: '112026', offset: {} })).body.code, 'NOT_READY');
  assert.equal((await call('POST', '/portal/gstr3b/submit', { gstin: GSTIN, period: '112026' })).body.status, 'submitted');
  const offset = { pdcash: [{ ipd: 1800 }], pditc: { i_pdi: 0 } };
  assert.equal((await call('POST', '/portal/gstr3b/offset', { gstin: GSTIN, period: '112026', offset })).body.status, 'offset');
  assert.deepEqual(g.state.offset3b, offset);
  const f = await call('POST', '/portal/gstr3b/file', { gstin: GSTIN, period: '112026', pan: 'AAACI1195H', evc_otp: '123456' });
  assert.deepEqual(f.body, { status: 'filed', ack_num: 'AA3311260000002' });
  assert.equal((await repo.getReturn('org', 'GSTR3B', GSTIN, '112026')).filing_status, 'Filed');
});

test('queued 2B / 2A downloads complete from file parts; 2B regeneration', async () => {
  const b = await call('POST', '/portal/returns/complete', { gstin: GSTIN, type: '2B', period: '032020', token: 'TOK-2B' });
  assert.equal(b.body.status, 'imported'); assert.ok(b.body.created > 5);
  const a = await call('POST', '/portal/returns/complete', { gstin: GSTIN, type: '2A', period: '032020', token: 'TOK-2A' });
  assert.equal(a.body.status, 'imported');
  const r = await call('POST', '/portal/gstr2b/regenerate', { gstin: GSTIN, period: '112026' });
  assert.deepEqual(r.body, { status: 'requested', transaction_id: 'GEN-1' });
  assert.equal((await call('GET', `/portal/gstr2b/regenerate/status?gstin=${GSTIN}&transaction_id=GEN-1`)).body.status, 'processed');
});

test('GSTR-1 Excel download in the offline-tool format', async () => {
  const res = await fetch(`${base}/exports/gstr1?gstin=${GSTIN}&period=112026`);
  assert.equal(res.status, 200);
  const { loadWorkbook } = await import('../src/exports/templateExporter.js');
  const wb = await loadWorkbook(Buffer.from(await res.arrayBuffer()));
  const ws = wb.getWorksheet('b2b,sez,de');
  assert.equal(ws.getCell(5, 3).value, 'S-1'); assert.equal(ws.getCell(5, 4).value, '10-Nov-26');
});

test('GSTR-1 Books / Reconcile workbooks and purchase reconciliation workbook download', async () => {
  const { loadWorkbook } = await import('../src/exports/templateExporter.js');
  const get = async (p) => { const r = await fetch(base + p); assert.equal(r.status, 200, p); return loadWorkbook(Buffer.from(await r.arrayBuffer())); };
  assert.ok((await get(`/exports/gstr1?gstin=${GSTIN}&period=112026&type=books`)).getWorksheet('invoices'));
  assert.ok((await get(`/exports/gstr1?gstin=${GSTIN}&period=112026&type=reconcile`)).getWorksheet('reconcile summary'));
  const pr = await get(`/exports/purchase-reconciliation?company_gstin=${GSTIN}&from_date=2020-03-01&to_date=2020-03-31`);
  assert.equal(pr.getWorksheet('Reconciliation').getCell(1, 1).value, 'Match Status');
  assert.equal((await call('GET', `/exports/gstr1?gstin=${GSTIN}&period=112026&type=pdf`)).body.code, 'EXPORT_TYPE');
  const s = (await call('GET', `/returns/gstr1?gstin=${GSTIN}&period=112026`)).body.summary;
  assert.equal(s.find((r) => r.description === 'B2B Regular').no_of_records, 1);
});

test('compare after filing uses the portal summary and stores the filed overview', async () => {
  const r = await call('POST', '/portal/gstr1/compare', { gstin: GSTIN, period: '112026' });
  assert.equal(r.status, 200);
  assert.ok(Array.isArray(r.body.filed_summary));
  assert.equal(r.body.filed_summary[0].description, 'B2B, SEZ, DE');
  assert.equal(r.body.filed_summary[0].no_of_records, 1);
  assert.ok((await repo.getReturn('org', 'GSTR1', GSTIN, '112026')).filed_summary.length);
});
