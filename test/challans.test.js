/**
 * Build Plan #37 (Gap #66 / Collections #6) — GST PMT-06 Challans API tests.
 * Covers: CPIN creation with major/minor head breakup, 15-day CPIN expiry calculation,
 * CPIN -> CIN payment recording, summary KPIs, paid challan lock against cancel/delete,
 * validation errors, and tenant isolation.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { makeRepo } from './helpers/repo.js';
import { createGstRouter } from '../src/service/app.js';

let server;
let base;
let currentNow = new Date('2026-12-23T06:00:00Z');
const repo = makeRepo();

before(async () => {
  await repo.ready;
  const app = express();
  app.use((req, _res, next) => { req.orgId = req.headers['x-org'] || undefined; next(); });
  app.use('/gst/v1', createGstRouter({ repo, now: () => currentNow }));
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}/gst/v1`;
});

after(() => {
  server.close();
});

const call = async (method, path, body, org = 'org-ch-1') => {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', 'x-org': org },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
};

test('PMT-06 Challan lifecycle: create CPIN -> list KPIs -> pay CIN -> lock protection', async () => {
  await call('PUT', '/gstins/33AAACI1195H1ZT', {
    branch_name: 'Chennai HQ',
    legal_name: 'Iaaxin Tech Labs',
    filing_frequency: 'Monthly',
    is_active: true,
  });

  // Zero amount rejected
  const zeroRes = await call('POST', '/challans', {
    gstin: '33AAACI1195H1ZT',
    period: '112026',
    breakup: { igst: { tax: 0 } },
  });
  assert.equal(zeroRes.status, 422);
  assert.equal(zeroRes.body.code, 'CHALLAN_AMOUNT_REQUIRED');

  // Create PMT-06 CPIN
  const created = await call('POST', '/challans', {
    gstin: '33AAACI1195H1ZT',
    period: '112026',
    reason: 'Monthly Payment',
    payment_mode: 'E-Payment',
    bank_name: 'HDFC Bank',
    breakup: {
      igst: { tax: 9000, interest: 150 },
      cgst: { tax: 2000, fee: 500 },
      sgst: { tax: 2000, fee: 500 },
      cess: { tax: 0 },
    },
    notes: 'Nov 2026 GSTR-3B tax deposit',
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.status, 'Generated');
  assert.equal(created.body.branch_name, 'Chennai HQ');
  assert.equal(created.body.total_amount, 14150);
  assert.equal(created.body.cpin_date, '2026-12-23');
  assert.equal(created.body.cpin_expiry_date, '2027-01-07');
  assert.match(created.body.cpin, /^261233\d{8}$/);
  const challanId = created.body.challan_id;

  // Create second challan (QRMP) and verify summary KPIs before payment
  const second = await call('POST', '/challans', {
    gstin: '33AAACI1195H1ZT',
    period: '122026',
    reason: 'QRMP',
    payment_mode: 'NEFT / RTGS',
    cpin: '26123399887766',
    igst: 3000,
  });
  assert.equal(second.status, 201);
  assert.equal(second.body.total_amount, 3000);

  const list1 = await call('GET', '/challans');
  assert.equal(list1.status, 200);
  assert.equal(list1.body.summary.total, 2);
  assert.equal(list1.body.summary.generated, 2);
  assert.equal(list1.body.summary.total_pending_amount, 17150);

  // Invalid short CIN rejected
  const badCin = await call('POST', `/challans/${challanId}/pay`, { cin: '123' });
  assert.equal(badCin.status, 422);
  assert.equal(badCin.body.code, 'CIN_INVALID');

  // Record CPIN -> CIN payment
  const paid = await call('POST', `/challans/${challanId}/pay`, {
    cin: 'HDFC2612230098712',
    paid_on: '2026-12-23',
    bank_name: 'HDFC Bank',
    bank_ref_no: 'UTR99881122',
  });
  assert.equal(paid.status, 200);
  assert.equal(paid.body.status, 'Paid');
  assert.equal(paid.body.cin, 'HDFC2612230098712');
  assert.equal(paid.body.paid_on, '2026-12-23');

  // Paid challan cannot be cancelled or deleted
  const cancelPaid = await call('PATCH', `/challans/${challanId}`, { status: 'Cancelled' });
  assert.equal(cancelPaid.status, 422);
  assert.equal(cancelPaid.body.code, 'CHALLAN_PAID_LOCKED');

  const delPaid = await call('DELETE', `/challans/${challanId}`);
  assert.equal(delPaid.status, 422);
  assert.equal(delPaid.body.code, 'CHALLAN_PAID_LOCKED');

  // Summary updates properly
  const list2 = await call('GET', '/challans');
  assert.equal(list2.body.summary.paid, 1);
  assert.equal(list2.body.summary.generated, 1);
  assert.equal(list2.body.summary.total_paid_amount, 14150);
  assert.equal(list2.body.summary.total_pending_amount, 3000);

  // Tenant isolation check
  const otherList = await call('GET', '/challans', null, 'org-ch-2');
  assert.equal(otherList.body.summary.total, 0);
  const otherGet = await call('GET', `/challans/${challanId}`, null, 'org-ch-2');
  assert.equal(otherGet.status, 422);
  assert.equal(otherGet.body.code, 'NOT_FOUND');

  // Unpaid challan expiry check when date advances past 15 days
  const prevNow = currentNow;
  currentNow = new Date('2027-01-10T06:00:00Z');
  const expiredView = await call('GET', `/challans/${second.body.challan_id}`);
  assert.equal(expiredView.status, 200);
  assert.equal(expiredView.body.status, 'Expired');
  assert.equal(expiredView.body.is_expired, true);

  // Delete unpaid/expired challan works cleanly
  const delSecond = await call('DELETE', `/challans/${second.body.challan_id}`);
  assert.equal(delSecond.status, 200);
  assert.equal(delSecond.body.deleted, true);
  currentNow = prevNow;
});
