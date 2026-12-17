/**
 * GSTR-3B, reports and the books check over the HTTP API on a small hand-checked month.
 */
import { makeRepo } from './helpers/repo.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createGstRouter } from '../src/service/app.js';
import { MemoryRepository } from '../src/service/repository.js';

const repo = makeRepo(); let srv; let base;
const call = async (m, p, b) => { const r = await fetch(base + p, { method: m, headers: { 'content-type': 'application/json' }, body: b && JSON.stringify(b) }); return { status: r.status, body: await r.json() }; };
const tn = { city: 'Chennai', state: 'Tamil Nadu', gst_state_number: '33', country: 'India' };
const company = { id: 'co', address_title: 'Iaaxin', address_line1: '1 Road', pincode: '600002', ...tn, gstin: '33AAACI1195H1ZT' };
const ka = { id: 'ka', address_title: 'Acme KA', address_line1: '2 Road', city: 'Bengaluru', pincode: '560001', state: 'Karnataka', gst_state_number: '29', country: 'India', gstin: '29AAFCA7488L1ZW' };
const urpTn = { id: 'urp', address_title: 'Walk-in', address_line1: '3 Road', pincode: '639001', city: 'Karur', ...tn, gstin: null };
const urpKa = { ...urpTn, id: 'urpka', city: 'Bengaluru', pincode: '560001', state: 'Karnataka', gst_state_number: '29' };
const svc = (rate, over = {}) => ({ item_code: 'SRV', item_name: 'Service', gst_hsn_code: '998315', qty: 1, rate, gst_treatment: 'Taxable', gst_rate: 18, ...over });
const base0 = { posting_date: '2026-11-10', company_name: 'Iaaxin', company_gstin: '33AAACI1195H1ZT', company_address: company };
const si = (name, party, addr, cat, items, over = {}) => ({ doc_type: 'sales_invoice', name, party_name: party, billing_address: addr, gst_category: cat, items, ...base0, ...over });
const pi = (name, addr, cat, items, over = {}) => ({ doc_type: 'purchase_invoice', name, bill_no: `B-${name}`, party_name: 'Supplier', billing_address: addr, gst_category: cat, items, ...base0, ...over });

before(async () => {
  await repo.ready;
  const app = express();
  app.use((r, _s, n) => { r.orgId = 'org'; n(); });
  app.use('/', createGstRouter({ repo, now: () => new Date('2026-12-05') }));
  srv = app.listen(0); base = `http://127.0.0.1:${srv.address().port}`;
  const docs = [
    si('S-1', 'Acme KA', ka, 'Registered Regular', [svc(10000)]),                       // B2B inter: IGST 1800
    si('S-2', 'Walk-in', urpTn, 'Unregistered', [svc(1000)]),                            // B2C intra: CGST/SGST 90/90
    si('S-3', 'Walk-in KA', urpKa, 'Unregistered', [svc(2000)]),                         // B2C inter -> table 3.2: IGST 360
    si('S-4', 'Walk-in', urpTn, 'Unregistered', [svc(500, { gst_treatment: 'Exempted', gst_rate: 0 })]), // nil/exempt 500
    pi('P-1', ka, 'Registered Regular', [svc(5000)], { place_of_supply: '33-Tamil Nadu' }), // ITC all other: IGST 900
    pi('P-2', urpTn, 'Unregistered', [svc(3000)], { is_reverse_charge: true }),         // RCM: 3.1(d) + ITC on RC 270/270
    pi('P-3', ka, 'Registered Regular', [svc(1000, { is_ineligible_for_itc: true })]),  // 17(5): avl + reversed 180
  ];
  for (const d of docs) assert.equal((await call('POST', '/documents', d)).status, 201, d.name);
});
after(() => srv.close());

test('GSTR-3B for the month', async () => {
  const { status, body: j } = await call('GET', '/returns/gstr3b?gstin=33AAACI1195H1ZT&period=112026');
  assert.equal(status, 200);
  assert.equal(j.ret_period, '112026');
  assert.deepEqual(j.sup_details.osup_det, { samt: 90, csamt: 0, txval: 13000, camt: 90, iamt: 2160 });
  assert.deepEqual(j.sup_details.osup_nil_exmp, { txval: 500 });
  assert.deepEqual(j.sup_details.isup_rev, { samt: 270, csamt: 0, txval: 3000, camt: 270, iamt: 0 });
  assert.deepEqual(j.inter_sup.unreg_details, [{ txval: 2000, pos: '29', iamt: 360 }]);
  const avl = Object.fromEntries(j.itc_elg.itc_avl.map((r) => [r.ty, r]));
  assert.equal(avl.OTH.iamt, 900 + 180); assert.equal(avl.ISRC.camt, 270); assert.equal(avl.ISRC.samt, 270);
  assert.equal(j.itc_elg.itc_rev.find((r) => r.ty === 'RUL').iamt, 180);
  assert.deepEqual(j.itc_elg.itc_net, { samt: 270, csamt: 0, camt: 270, iamt: 900 });
});

test('reports: tax-rate summary, HSN outward = GSTR-1 HSN, registers, e-Invoice summary', async () => {
  const q = '?gstin=33AAACI1195H1ZT&from_date=2026-11-01&to_date=2026-11-30';
  const rate = (await call('GET', `/reports/tax-rate-summary${q}`)).body;
  assert.deepEqual(rate.map((r) => r.description), ['18 %', 'Exempted']);
  assert.equal(rate[0].taxable_value, 13000); assert.equal(rate[0].igst_amount, 2160);
  const hsn = (await call('GET', `/reports/hsn-outward${q}`)).body;
  const g1 = (await call('GET', '/returns/gstr1?gstin=33AAACI1195H1ZT&period=112026&format=json')).body;
  const g1Txval = [...(g1.hsn.hsn_b2b || []), ...(g1.hsn.hsn_b2c || [])].reduce((a, h) => a + h.txval, 0);
  assert.equal(hsn.reduce((a, h) => a + h.total_taxable_value, 0), g1Txval);
  assert.ok(hsn.every((h) => h.uom === 'NA'));
  assert.equal((await call('GET', `/reports/sales-register${q}`)).body.length, 4);
  const pr = (await call('GET', `/reports/purchase-register${q}`)).body;
  assert.equal(pr.find((r) => r.name === 'P-2').itc_classification, 'ITC on Reverse Charge');
  const einv = (await call('GET', `/reports/e-invoice-summary${q}`)).body;
  assert.ok(einv.every((r) => r.einvoice_status === 'Not Applicable'));
  assert.equal((await call('GET', `/reports/nope${q}`)).status, 422);
});

test('books check: mismatch blocks strict filing, clean books allow it', async () => {
  const ledger = [
    { doc_type: 'sales_invoice', name: 'S-1', taxable_value: 10000, igst: 1800, cgst: 0, sgst: 0, cess: 0 },
    { doc_type: 'sales_invoice', name: 'S-2', taxable_value: 1000, igst: 0, cgst: 90, sgst: 90, cess: 0 },
    { doc_type: 'sales_invoice', name: 'S-3', taxable_value: 2000, igst: 360, cgst: 0, sgst: 0, cess: 0 },
    { doc_type: 'sales_invoice', name: 'S-4', taxable_value: 500, igst: 0, cgst: 0, sgst: 0, cess: 0 },
    { doc_type: 'purchase_invoice', name: 'P-1', taxable_value: 5000, igst: 900, cgst: 0, sgst: 0, cess: 0 },
    { doc_type: 'purchase_invoice', name: 'P-2', taxable_value: 3000, igst: 0, cgst: 270, sgst: 270, cess: 0 },
    { doc_type: 'purchase_invoice', name: 'P-3', taxable_value: 1000, igst: 180, cgst: 0, sgst: 0, cess: 0 },
  ];
  const bad = structuredClone(ledger); bad[1].cgst = 95; bad.push({ doc_type: 'sales_invoice', name: 'S-9', taxable_value: 1, igst: 0, cgst: 0, sgst: 0, cess: 0 });
  const r1 = (await call('POST', '/books-check', { gstin: '33AAACI1195H1ZT', period: '112026', ledger: bad })).body;
  assert.equal(r1.status, 'MISMATCH');
  assert.deepEqual(r1.differences, [{ doc_type: 'sales_invoice', name: 'S-2', difference: { cgst: 5 } }]);
  assert.deepEqual(r1.missing_in_gst, [{ doc_type: 'sales_invoice', name: 'S-9' }]);
  const blocked = await call('GET', '/returns/gstr3b?gstin=33AAACI1195H1ZT&period=112026&strict=1');
  assert.equal(blocked.status, 422); assert.equal(blocked.body.code, 'BOOKS_OUT_OF_SYNC');
  const r2 = (await call('POST', '/books-check', { gstin: '33AAACI1195H1ZT', period: '112026', ledger })).body;
  assert.equal(r2.status, 'OK');
  assert.deepEqual(r2.totals.books, r2.totals.gst);
  assert.equal((await call('GET', '/returns/gstr1?gstin=33AAACI1195H1ZT&period=112026&strict=1&format=json')).status, 200);
  assert.equal((await call('GET', '/returns/gstr3b?gstin=33AAACI1195H1ZT&period=102026&strict=1')).body.code, 'BOOKS_CHECK_MISSING');
});

test('GSTIN lookup without portal access answers offline from the GSTIN itself', async () => {
  const r = await call('GET', '/gstin/29AAFCA7488L1ZW');
  assert.deepEqual(r.body, { gstin: '29AAFCA7488L1ZW', gst_category: 'Registered Regular', source: 'offline' });
});

test('API odds and ends: /calculate, payload preview, document cancel, bad JSON', async () => {
  const doc = { doc_type: 'sales_invoice', name: 'S-CALC', party_name: 'Acme KA', billing_address: ka, gst_category: 'Registered Regular', items: [svc(100)], ...base0 };
  const c = await call('POST', '/calculate', doc);
  assert.equal(c.body.taxes.igst, 18);
  assert.equal((await repo.getDocument('org', 'sales_invoice', 'S-CALC')), null, '/calculate does not store');
  await call('PUT', '/settings', { enable_e_invoice: true, e_invoice_applicable_from: '2026-04-01' });
  const prev = await call('GET', '/documents/sales_invoice/S-1/e-invoice/payload');
  assert.equal(prev.body.DocDtls.No, 'S-1'); assert.equal(prev.body.ValDtls.IgstVal, 1800);
  assert.equal((await call('POST', '/documents/sales_invoice/S-1/e-invoice')).body.code, 'GSP_NOT_CONFIGURED');
  const cancelled = await call('POST', '/documents/sales_invoice/S-2/cancel');
  assert.equal(cancelled.body.docstatus, 2);
  await repo.updateDocument('org', (await repo.getDocument('org', 'sales_invoice', 'S-3')), { irn: 'x'.repeat(64) });
  assert.equal((await call('POST', '/documents/sales_invoice/S-3/cancel')).body.code, 'CANCEL_EINVOICE_FIRST');
  const r = await fetch(`${base}/documents`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{bad' });
  assert.equal(r.status, 400); assert.equal((await r.json()).code, 'BAD_JSON');
});

test('GSTR-1 for a quarterly (QRMP) filer: IFF month keeps only B2B; quarter month covers the quarter', async () => {
  const iff = (await call('GET', '/returns/gstr1?gstin=33AAACI1195H1ZT&period=112026&filing_preference=Quarterly')).body;
  assert.ok(iff.books['B2B Regular']['S-1']);
  assert.equal(iff.books['B2C (Others)'], undefined);
  assert.ok(iff.books.excluded_docs_for_quarterly.some((r) => r.sub_category === 'B2C (Others)'));
  assert.equal(iff.json.b2cs, undefined); assert.ok(iff.json.b2b);
  const q = (await call('GET', '/returns/gstr1?gstin=33AAACI1195H1ZT&period=122026&filing_preference=Quarterly')).body;
  assert.ok(q.books.already_included_docs_for_quarterly.some((r) => r.document_number === 'S-1'), 'Nov B2B seen in the December (quarter) return');
});

test('Bill of Entry: import ITC in GSTR-3B (not the purchase invoice), and matched with 2B IMPG', async () => {
  const us = { id: 'us', address_title: 'US Vendor Inc', address_line1: '5th Ave', city: 'New York', pincode: '10001', country: 'United States', country_code: 'US' };
  const item = { item_code: 'SRV-HW', item_name: 'Server hardware', gst_hsn_code: '84715000', qty: 1, gst_treatment: 'Taxable', gst_rate: 18 };
  await call('POST', '/documents', { doc_type: 'purchase_invoice', name: 'P-IMP', bill_no: 'US-77', party_name: 'US Vendor Inc', billing_address: us, gst_category: 'Overseas',
    items: [{ ...item, rate: 100000 }], ...base0, posting_date: '2026-11-12' });
  const boe = await call('POST', '/documents', { doc_type: 'bill_of_entry', name: 'BOE-1', bill_of_entry_no: '7766554', bill_of_entry_date: '2026-11-14', port_code: 'INMAA1',
    purchase_invoice: 'P-IMP', party_name: 'US Vendor Inc', billing_address: us, gst_category: 'Overseas', items: [{ ...item, rate: 110000 }], ...base0, posting_date: '2026-11-15' });
  assert.equal(boe.status, 201); assert.equal(boe.body.taxes.igst, 19800);
  assert.equal((await call('POST', '/documents', { ...boe.body, name: 'BOE-X', bill_of_entry_no: undefined })).body.code, 'SCHEMA_INVALID');
  const j = (await call('GET', '/returns/gstr3b?gstin=33AAACI1195H1ZT&period=112026')).body;
  const avl = Object.fromEntries(j.itc_elg.itc_avl.map((r) => [r.ty, r]));
  assert.equal(avl.IMPG.iamt, 19800, 'BoE IGST is import ITC');
  assert.equal(avl.OTH.iamt, 900 + 180, 'overseas purchase invoice adds nothing (its ITC comes via the BoE)');
  await call('POST', '/returns/gstr2b/import', { data: { gstin: '33AAACI1195H1ZT', rtnprd: '112026', gendt: '14-12-2026', docdata: { impg: [
    { refdt: '16-11-2026', recdt: '16-11-2026', portcode: 'INMAA1', boenum: 7766554, boedt: '14-11-2026', isamd: 'N', txval: 110000, igst: 19800, cess: 0 }] } } });
  const run = await call('POST', '/reconciliation/run', { company_gstin: '33AAACI1195H1ZT', from_date: '2026-11-01', to_date: '2026-11-30' });
  const row = run.body.data.find((r) => r.classification === 'IMPG');
  assert.equal(row.match_status, 'Exact Match');
  assert.equal((await repo.getDocument('org', 'bill_of_entry', 'BOE-1')).reconciliation_status, 'Match Found');
  assert.equal((await repo.getDocument('org', 'bill_of_entry', 'BOE-1')).itc_claim_period, '112026');
});

test('ISD recipient invoices and ITC reversal / reclaim journals in GSTR-3B table 4', async () => {
  const before = (await call('GET', '/returns/gstr3b?gstin=33AAACI1195H1ZT&period=112026')).body.itc_elg;
  const isd = await call('POST', '/adjustments', { doc_type: 'isd_recipient_invoice', name: 'ISD-1', posting_date: '2026-11-20', company_gstin: '33AAACI1195H1ZT',
    isd_gstin: '29AAFCA7488L1ZW', isd_invoice_no: 'ISD/26/9', items: [{ distributed_expense: 10000, distributed_igst: 1800 }] });
  assert.equal(isd.status, 201); assert.equal(isd.body.itc_claim_period, '112026');
  await call('POST', '/adjustments', { doc_type: 'itc_journal', name: 'JV-REV', posting_date: '2026-11-25', company_gstin: '33AAACI1195H1ZT', voucher_type: 'Reversal Of ITC', ineligibility_reason: 'Others', igst: 50 });
  await call('POST', '/adjustments', { doc_type: 'itc_journal', name: 'JV-REC', posting_date: '2026-11-26', company_gstin: '33AAACI1195H1ZT', voucher_type: 'Reclaim of ITC Reversal', cgst: 30, sgst: 30 });
  assert.equal((await call('POST', '/adjustments', { doc_type: 'itc_journal', name: 'JV-X', posting_date: '2026-11-26', company_gstin: '33AAACI1195H1ZT', voucher_type: 'Something' })).body.code, 'SCHEMA_INVALID');
  const e = (await call('GET', '/returns/gstr3b?gstin=33AAACI1195H1ZT&period=112026')).body.itc_elg;
  const row = (sec, ty) => e[sec].find((r) => r.ty === ty); const old = (sec, ty) => before[sec].find((r) => r.ty === ty);
  assert.equal(row('itc_avl', 'ISD').iamt - old('itc_avl', 'ISD').iamt, 1800);
  assert.equal(row('itc_rev', 'OTH').iamt - old('itc_rev', 'OTH').iamt, 50);
  assert.equal(row('itc_avl', 'OTH').camt - old('itc_avl', 'OTH').camt, 30);
  assert.equal(row('itc_inelg', 'RUL').camt - old('itc_inelg', 'RUL').camt, 30, 'reclaim also reported as Reclaim of ITC Reversal (4D(1))');
  assert.equal(e.itc_net.iamt - before.itc_net.iamt, 1800 - 50);
});

test('ISD recipient invoice is matched with the ISD document in 2B', async () => {
  await call('POST', '/returns/gstr2b/import', { data: { gstin: '33AAACI1195H1ZT', rtnprd: '112026', gendt: '14-12-2026', docdata: { isd: [
    { ctin: '29AAFCA7488L1ZW', trdnm: 'Acme ISD', supprd: '112026', supfildt: '10-12-2026', doclist: [{ doctyp: 'ISDI', docnum: 'ISD/26/9', docdt: '20-11-2026', itcelg: 'Y', igst: 1800, cgst: 0, sgst: 0, cess: 0 }] }] } } });
  const run = await call('POST', '/reconciliation/run', { company_gstin: '33AAACI1195H1ZT', from_date: '2026-11-01', to_date: '2026-11-30' });
  const row = run.body.data.find((r) => r.classification === 'ISD');
  assert.equal(row.match_status, 'Exact Match');
  assert.equal((await repo.getDocument('org', 'isd_recipient_invoice', 'ISD-1')).reconciliation_status, 'Match Found');
});
