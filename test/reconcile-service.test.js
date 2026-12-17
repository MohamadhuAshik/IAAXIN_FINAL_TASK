/**
 * Reconciliation on stored data: purchase invoices posted through /documents and a GSTR-2B
 * imported through /returns/gstr2b/import, then run, view, link/unlink, accept.
 * Also amendment linking on import (B2B original vs B2BA amendment from upstream's fixture).
 */
import { makeRepo } from './helpers/repo.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import express from 'express';
import { createGstRouter } from '../src/service/app.js';
import { MemoryRepository } from '../src/service/repository.js';
import { importReturn } from '../src/gstr2/importer.js';

const req = createRequire(import.meta.url);

test('amendment import: original B2B is marked Amended and linked to its B2BA', async () => {
  const repo = makeRepo(); await repo.ready;
  const B = req('./upstream-test_gstr_2b_v4_0.json').data;
  await importReturn(repo, 'o', '2B', structuredClone(B), { gstin: B.gstin });
  const [orig] = await repo.listInwardSupplies('o', { classification: 'B2B' });
  const [amd] = await repo.listInwardSupplies('o', { classification: 'B2BA' });
  assert.equal(orig.match_status, 'Amended');
  assert.equal(orig.link_doctype, 'GST Inward Supply');
  assert.equal(orig.link_name, amd._key);
  assert.ok(amd.is_amended);
});

test('amendment import: match on the original carries over to the amendment', async () => {
  const repo = makeRepo(); await repo.ready;
  const B = structuredClone(req('./upstream-test_gstr_2b_v4_0.json').data);
  const b2ba = B.docdata.b2ba; delete B.docdata.b2ba;
  await importReturn(repo, 'o', '2B', structuredClone(B), { gstin: B.gstin });
  const [orig] = await repo.listInwardSupplies('o', { classification: 'B2B' });
  await repo.updateInwardSupplies('o', [orig._key], { match_status: 'Exact Match', link_doctype: 'Purchase Invoice', link_name: 'PINV-1' });
  B.docdata.b2ba = b2ba;
  await importReturn(repo, 'o', '2B', B, { gstin: B.gstin });
  const [amd] = await repo.listInwardSupplies('o', { classification: 'B2BA' });
  const origAfter = await repo.getInwardSupply('o', orig._key);
  assert.equal(amd.match_status, 'Exact Match'); assert.equal(amd.link_name, 'PINV-1');
  assert.equal(origAfter.match_status, 'Amended'); assert.equal(origAfter.link_name, amd._key);
});

test('end to end: books vs 2B -> exact, suggested (fuzzy bill no), mismatch, only-in lists; link/unlink/accept', async () => {
  const repo = makeRepo(); await repo.ready;
  const app = express();
  app.use((r, _s, n) => { r.orgId = 'org'; n(); });
  app.use('/', createGstRouter({ repo, now: () => new Date('2026-11-25') }));
  const srv = app.listen(0); const base = `http://127.0.0.1:${srv.address().port}`;
  const call = async (m, p, b) => { const r = await fetch(base + p, { method: m, headers: { 'content-type': 'application/json' }, body: b && JSON.stringify(b) }); return { status: r.status, body: await r.json() }; };
  try {
    const company = { id: 'co', address_title: 'Iaaxin', address_line1: '1 Road', city: 'Chennai', pincode: '600002', state: 'Tamil Nadu', gst_state_number: '33', country: 'India', gstin: '33AAACI1195H1ZT' };
    const sup = { id: 'sup', address_title: 'Supplier KA', address_line1: '2 Road', city: 'Bengaluru', pincode: '560001', state: 'Karnataka', gst_state_number: '29', country: 'India', gstin: '29AAFCA7488L1ZW' };
    const pi = (name, billNo, rate, date = '2026-10-05') => ({ doc_type: 'purchase_invoice', name, bill_no: billNo, bill_date: date, posting_date: date,
      company_name: 'Iaaxin', company_gstin: '33AAACI1195H1ZT', company_address: company, party_name: 'Supplier KA', gst_category: 'Registered Regular', billing_address: sup,
      items: [{ item_code: 'SRV', item_name: 'Hosting', gst_hsn_code: '998315', qty: 1, rate, gst_treatment: 'Taxable', gst_rate: 18 }] });
    for (const d of [pi('PI-1', 'KA/101', 10000), pi('PI-2', 'KA-0102', 20000), pi('PI-3', 'KA/103', 30000.5), pi('PI-4', 'KA/999', 5000)]) {
      assert.equal((await call('POST', '/documents', d)).status, 201);
    }
    const inv = (inum, txval) => ({ inum, typ: 'R', dt: '05-10-2026', val: txval * 1.18, pos: '33', rev: 'N', itcavl: 'Y', txval, igst: txval * 0.18, cgst: 0, sgst: 0, cess: 0 });
    const twoB = { data: { gstin: '33AAACI1195H1ZT', rtnprd: '102026', gendt: '14-11-2026', docdata: { b2b: [{ ctin: '29AAFCA7488L1ZW', trdnm: 'Supplier KA', supfildt: '11-11-2026', supprd: '102026',
      inv: [inv('KA/101', 10000), inv('KA/102', 20000), inv('KA/103', 30000), inv('KA/777', 1234)] }] } } };
    assert.equal((await call('POST', '/returns/gstr2b/import', twoB)).status, 200);

    const run = await call('POST', '/reconciliation/run', { company_gstin: '33AAACI1195H1ZT', from_date: '2026-10-01', to_date: '2026-10-31' });
    assert.equal(run.status, 200);
    const by = Object.fromEntries(run.body.data.map((r) => [r.bill_no || r.purchase_invoice, r]));
    assert.equal(by['KA/101'].match_status, 'Exact Match');
    assert.equal(by['KA/102'].match_status, 'Suggested Match'); // KA-0102 vs KA/102: same after cleaning
    assert.equal(by['KA/103'].match_status, 'Suggested Match'); // 0.5 rounding difference
    assert.equal(by['KA/103'].differences.taxable_value, 0.5);
    assert.equal(by['KA/777'].match_status, 'Only in 2A/2B');
    assert.equal(run.body.data.find((r) => r.purchase_invoice === 'PI-4').match_status, 'Only in Books');

    await call('POST', '/reconciliation/link', { inward_supply: by['KA/777'].inward_supply, purchase_invoice: 'PI-4' });
    let view = (await call('GET', '/reconciliation?company_gstin=33AAACI1195H1ZT&from_date=2026-10-01&to_date=2026-10-31')).body;
    assert.equal(view.find((r) => r.bill_no === 'KA/777').match_status, 'Manual Match');
    assert.ok(!view.some((r) => r.match_status === 'Only in Books'));
    await call('POST', '/reconciliation/unlink', { inward_supply: by['KA/777'].inward_supply });
    await call('POST', '/reconciliation/action', { inward_supply: by['KA/101'].inward_supply, action: 'Accept' });
    view = (await call('GET', '/reconciliation?company_gstin=33AAACI1195H1ZT&from_date=2026-10-01&to_date=2026-10-31')).body;
    assert.equal(view.find((r) => r.bill_no === 'KA/777').match_status, 'Only in 2A/2B');
    assert.equal(view.find((r) => r.bill_no === 'KA/101').action, 'Accept');
    assert.equal((await repo.getDocument('org', 'purchase_invoice', 'PI-1')).reconciliation_status, 'Reconciled');
    // re-running does not re-match already matched documents
    const again = await call('POST', '/reconciliation/run', { company_gstin: '33AAACI1195H1ZT', from_date: '2026-10-01', to_date: '2026-10-31' });
    assert.equal(again.body.matched, 0);
  } finally { srv.close(); }
});

test('IMS over the API: import, act, build upload, mark uploaded', async () => {
  const repo = makeRepo(); await repo.ready;
  const app = express();
  app.use((r, _s, n) => { r.orgId = 'org'; n(); });
  app.use('/', createGstRouter({ repo, now: () => new Date('2026-11-25') }));
  const srv = app.listen(0); const base = `http://127.0.0.1:${srv.address().port}`;
  const call = async (m, p, b) => { const r = await fetch(base + p, { method: m, headers: { 'content-type': 'application/json' }, body: b && JSON.stringify(b) }); return { status: r.status, body: await r.json() }; };
  try {
    const data = req('./upstream-test_ims.json');
    const imp = await call('POST', '/ims/import', { gstin: '33AAACI1195H1ZT', data });
    assert.equal(imp.status, 200); assert.ok(imp.body.created >= 6);
    const rows = (await call('GET', '/inward-supplies?gstin=33AAACI1195H1ZT&classification=CDNR')).body;
    await call('POST', '/ims/action', { inward_supplies: rows.map((r) => r._key), action: 'Pending' });
    const up = (await call('GET', '/ims/upload?gstin=33AAACI1195H1ZT&type=save')).body;
    assert.ok(up.b2bcn?.length || up.b2bdn?.length);
    assert.ok([...(up.b2bcn || []), ...(up.b2bdn || [])].every((x) => x.action === 'P'));
    assert.equal((await call('POST', '/ims/uploaded', { gstin: '33AAACI1195H1ZT', uploaded: up })).status, 200);
    const after = (await call('GET', '/ims/upload?gstin=33AAACI1195H1ZT&type=save')).body;
    assert.equal(after.b2bcn, undefined); assert.equal(after.b2bdn, undefined);
    assert.equal((await call('POST', '/ims/action', { inward_supplies: [], action: 'Maybe' })).status, 422);
  } finally { srv.close(); }
});

test('bad inward-supply ids from callers are "not found", not a crash', async () => {
  const repo = makeRepo(); await repo.ready;
  const app = express();
  app.use((r, _s, n) => { r.orgId = 'org'; n(); });
  app.use('/', createGstRouter({ repo }));
  const srv = app.listen(0);
  try {
    const r = await fetch(`http://127.0.0.1:${srv.address().port}/reconciliation/unlink`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ inward_supply: 'not-an-id' }) });
    assert.equal(r.status, 422); assert.equal((await r.json()).code, 'NOT_FOUND');
  } finally { srv.close(); }
});

test('ITC claim period: defaults to posting month, follows 2B on match, deferred by IMS reject, frozen once 3B is filed; 3B by claim period', async () => {
  const repo = makeRepo(); await repo.ready;
  const app = express();
  app.use((r, _s, n) => { r.orgId = 'org'; n(); });
  app.use('/', createGstRouter({ repo, now: () => new Date('2026-12-05') }));
  const srv = app.listen(0); const base = `http://127.0.0.1:${srv.address().port}`;
  const call = async (m, p, b) => { const r = await fetch(base + p, { method: m, headers: { 'content-type': 'application/json' }, body: b && JSON.stringify(b) }); return { status: r.status, body: await r.json() }; };
  try {
    const company = { id: 'co', address_title: 'Iaaxin', address_line1: '1 Road', city: 'Chennai', pincode: '600002', state: 'Tamil Nadu', gst_state_number: '33', country: 'India', gstin: '33AAACI1195H1ZT' };
    const sup = { id: 'sup', address_title: 'Supplier KA', address_line1: '2 Road', city: 'Bengaluru', pincode: '560001', state: 'Karnataka', gst_state_number: '29', country: 'India', gstin: '29AAFCA7488L1ZW' };
    const pi = (name, billNo, date) => ({ doc_type: 'purchase_invoice', name, bill_no: billNo, bill_date: date, posting_date: date, company_name: 'Iaaxin', company_gstin: '33AAACI1195H1ZT', company_address: company, party_name: 'Supplier KA', gst_category: 'Registered Regular', billing_address: sup, items: [{ item_code: 'S', item_name: 'Hosting', gst_hsn_code: '998315', qty: 1, rate: 1000, gst_treatment: 'Taxable', gst_rate: 18 }] });
    assert.equal((await call('POST', '/documents', pi('PI-9', 'KA/9', '2026-09-28'))).body.itc_claim_period, '092026');
    assert.equal((await call('POST', '/documents', { ...pi('PI-10', 'KA/10', '2026-09-29'), itc_claim_period: '13-2026' })).body.code, 'ITC_CLAIM_PERIOD_FORMAT');
    await call('POST', '/documents', pi('PI-10', 'KA/10', '2026-09-29'));
    const inv = (inum) => ({ inum, typ: 'R', dt: inum === 'KA/9' ? '28-09-2026' : '29-09-2026', val: 1180, pos: '33', rev: 'N', itcavl: 'Y', txval: 1000, igst: 180, cgst: 0, sgst: 0, cess: 0 });
    await call('POST', '/returns/gstr2b/import', { data: { gstin: '33AAACI1195H1ZT', rtnprd: '102026', gendt: '14-11-2026', docdata: { b2b: [{ ctin: '29AAFCA7488L1ZW', trdnm: 'Supplier KA', supfildt: '11-10-2026', supprd: '092026', inv: [inv('KA/9'), inv('KA/10')] }] } } });
    await call('POST', '/reconciliation/run', { company_gstin: '33AAACI1195H1ZT', from_date: '2026-10-01', to_date: '2026-10-31' });
    const p9 = await repo.getDocument('org', 'purchase_invoice', 'PI-9');
    assert.equal(p9.itc_claim_period, '102026', 'moved to the 2B month (max of posting and 2B period)');
    assert.equal(p9.itc_claim_history.at(-1).source, 'Reconciliation');
    const s10 = (await repo.listInwardSupplies('org', { bill_no: 'KA/10' }))[0];
    await call('POST', '/ims/action', { inward_supplies: [s10._key], action: 'Rejected' });
    assert.equal((await repo.getDocument('org', 'purchase_invoice', 'PI-10')).itc_claim_period, 'Deferred');
    await call('POST', '/returns/gstr3b/filing-status', { gstin: '33AAACI1195H1ZT', period: '102026', status: 'Filed' });
    const s9 = (await repo.listInwardSupplies('org', { bill_no: 'KA/9' }))[0];
    await call('POST', '/ims/action', { inward_supplies: [s9._key], action: 'Pending' });
    assert.equal((await repo.getDocument('org', 'purchase_invoice', 'PI-9')).itc_claim_period, '102026', 'frozen: GSTR-3B for 10/2026 is filed');
    const byPosting = (await call('GET', '/returns/gstr3b?gstin=33AAACI1195H1ZT&period=102026')).body;
    const byClaim = (await call('GET', '/returns/gstr3b?gstin=33AAACI1195H1ZT&period=102026&filter_by=ITC%20Claim%20Period')).body;
    assert.equal(byPosting.itc_elg.itc_avl.find((r) => r.ty === 'OTH').iamt, 0, 'no purchase posted in October');
    assert.equal(byClaim.itc_elg.itc_avl.find((r) => r.ty === 'OTH').iamt, 180, 'PI-9 is claimed in October');
  } finally { srv.close(); }
});
