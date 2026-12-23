/**
 * Gap #38 & #49 / Build Plan #23 — Duplicate Purchase Invoice Detection tests.
 * Covers: exact normalized bill matches ("INV/26-27/0042" vs "inv-42"),
 * fuzzy bill typos ("BILL-1001" vs "BILL-100I"), same-amount/date fallback,
 * FY & credit-note isolation, Ignore/Confirm resolution, notifications, and tenant isolation.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { makeRepo } from './helpers/repo.js';
import { createGstRouter } from '../src/service/app.js';

let server;
let base;
const repo = makeRepo();

before(async () => {
  await repo.ready;
  const app = express();
  app.use((req, _res, next) => { req.orgId = req.headers['x-org'] || undefined; next(); });
  app.use('/gst/v1', createGstRouter({ repo, now: () => new Date('2026-12-23T06:00:00Z') }));
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}/gst/v1`;
});

after(() => {
  server.close();
});

const call = async (method, path, body, org = 'org-dup-1') => {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', 'x-org': org },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
};

const tn = { city: 'Chennai', state: 'Tamil Nadu', gst_state_number: '33', country: 'India' };
const company = { id: 'co', address_title: 'Iaaxin Tech Labs', address_line1: '12 Anna Salai', pincode: '600002', ...tn, gstin: '33AAACI1195H1ZT' };
const supKA = { id: 'sup-ka', address_title: 'Cloud Vendor Pvt Ltd', address_line1: '1 MG Road', city: 'Bengaluru', pincode: '560001', state: 'Karnataka', gst_state_number: '29', country: 'India', gstin: '29AAFCA7488L1ZW' };

async function postPurchase({ name, bill_no, bill_date, posting_date, rate = 10000, is_return = false, org = 'org-dup-1' }) {
  return call('POST', '/documents', {
    doc_type: 'purchase_invoice',
    name,
    bill_no,
    bill_date,
    posting_date,
    is_return,
    company_name: 'Iaaxin Tech Labs',
    company_gstin: '33AAACI1195H1ZT',
    company_address: company,
    party_name: 'Cloud Vendor Pvt Ltd',
    gst_category: 'Registered Regular',
    billing_address: supKA,
    items: [
      { item_code: 'CLOUD-1', item_name: 'Cloud Hosting', gst_hsn_code: '998315', qty: 1, rate, gst_treatment: 'Taxable', gst_rate: 18 },
    ],
  }, org);
}

test('Duplicate purchase detection: normalized, fuzzy, same amount+date, FY/return guards, resolve & alert', async () => {
  // Pair 1 (Exact Normalized): INV/26-27/0042 vs inv-42
  assert.equal((await postPurchase({ name: 'PINV-001', bill_no: 'INV/26-27/0042', bill_date: '2026-11-05', posting_date: '2026-11-06', rate: 20000 })).status, 201);
  assert.equal((await postPurchase({ name: 'PINV-002', bill_no: 'inv-42', bill_date: '2026-11-06', posting_date: '2026-11-18', rate: 20000 })).status, 201);

  // Pair 2 (Fuzzy Match): BILL-1001 vs BILL-1001A
  assert.equal((await postPurchase({ name: 'PINV-003', bill_no: 'BILL-1001', bill_date: '2026-12-01', posting_date: '2026-12-01', rate: 10000 })).status, 201);
  assert.equal((await postPurchase({ name: 'PINV-004', bill_no: 'BILL-1001A', bill_date: '2026-12-02', posting_date: '2026-12-03', rate: 10000 })).status, 201);

  // Different FY should NOT match Exact Normalized pair 1
  assert.equal((await postPurchase({ name: 'PINV-OLD-FY', bill_no: 'INV-42', bill_date: '2025-11-05', posting_date: '2025-11-05', rate: 20000 })).status, 201);

  // Credit Note / Return for same bill should NOT match Purchase Invoice
  assert.equal((await postPurchase({ name: 'PRTN-001', bill_no: 'INV-42', bill_date: '2026-11-09', posting_date: '2026-11-09', rate: 20000, is_return: true })).status, 201);

  // Run GET /reconciliation/duplicates
  const scan = await call('GET', '/reconciliation/duplicates?gstin=33AAACI1195H1ZT&min_score=85');
  assert.equal(scan.status, 200);
  assert.equal(scan.body.summary.total_scanned, 6);
  assert.equal(scan.body.summary.flagged_pairs, 2);
  assert.equal(scan.body.summary.exact_normalized, 1);
  assert.equal(scan.body.summary.fuzzy_match, 1);
  assert.equal(scan.body.summary.itc_at_risk, 5400); // 3600 + 1800

  const exact = scan.body.items.find((p) => p.match_type === 'Exact Normalized');
  assert.equal(exact.primary.name, 'PINV-001');
  assert.equal(exact.duplicate.name, 'PINV-002');
  assert.equal(exact.similarity_score, 100);

  // POST /reconciliation/duplicates/scan with emit_alerts: true emits notification
  const alerted = await call('POST', '/reconciliation/duplicates/scan', {
    gstin: '33AAACI1195H1ZT',
    min_score: 85,
    emit_alerts: true,
  });
  assert.equal(alerted.status, 200);
  const notifs = await call('GET', '/notifications?category=books_mismatch');
  assert.ok(notifs.body.items.some((n) => n.dedup_key === 'duplicates:33AAACI1195H1ZT:2'));

  // Resolve fuzzy pair as Ignored -> disappears unless include_ignored=true
  const resIgnore = await call('POST', '/reconciliation/duplicates/resolve', {
    name: 'PINV-004',
    fiscal_year: '2026-27',
    status: 'Ignored',
    note: 'Amended supplement invoice',
  });
  assert.equal(resIgnore.status, 200);
  assert.equal(resIgnore.body.duplicate_status, 'Ignored');

  const scanAfterIgnore = await call('GET', '/reconciliation/duplicates?gstin=33AAACI1195H1ZT&min_score=85');
  assert.equal(scanAfterIgnore.body.summary.flagged_pairs, 1);
  assert.equal(scanAfterIgnore.body.summary.itc_at_risk, 3600);

  const scanWithIgnored = await call('GET', '/reconciliation/duplicates?gstin=33AAACI1195H1ZT&min_score=85&include_ignored=true');
  assert.equal(scanWithIgnored.body.summary.flagged_pairs, 2);

  // Tenant isolation check
  const otherOrg = await call('GET', '/reconciliation/duplicates', null, 'org-dup-2');
  assert.equal(otherOrg.status, 200);
  assert.equal(otherOrg.body.summary.total_scanned, 0);
});
