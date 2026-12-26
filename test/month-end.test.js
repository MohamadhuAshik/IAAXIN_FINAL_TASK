/**
 * Phase 5 (Gap #33 / Build Plan #34-#36) — Month-End GST Filing Workflow tests.
 * Covers:
 *   1. Full 6-step lifecycle (Books Check -> 2B Recon -> Drafts -> Approval -> OTP -> EVC -> Calendar Filed + Alerts)
 *   2. Rejection path + restart protection (ALREADY_COMPLETED without force:true)
 *   3. Mock Temporal workflow start & Signal dispatch (approve / otp / evc)
 *   4. Validation & tenant isolation
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { makeRepo } from './helpers/repo.js';
import { createGstRouter } from '../src/service/app.js';

let server;
let base;
let temporalServer;
let temporalBase;
const repo = makeRepo();

before(async () => {
  await repo.ready;

  const app = express();
  app.use((req, _res, next) => { req.orgId = req.headers['x-org'] || undefined; next(); });
  app.use('/gst/v1', createGstRouter({ repo, now: () => new Date('2026-12-22T06:00:00Z') }));
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}/gst/v1`;
});

after(() => {
  server.close();
  if (temporalServer) temporalServer.close();
});

const call = async (method, path, body, org = 'org-me-1', targetBase = base) => {
  const res = await fetch(targetBase + path, {
    method,
    headers: { 'content-type': 'application/json', 'x-org': org },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
};

const tn = { city: 'Chennai', state: 'Tamil Nadu', gst_state_number: '33', country: 'India' };
const company = { id: 'co', address_title: 'Iaaxin Tech Labs', address_line1: '12 Anna Salai', pincode: '600002', ...tn, gstin: '33AAACI1195H1ZT' };
const custKA = { id: 'cust-ka', address_title: 'Acme Karnataka', address_line1: '1 MG Road', city: 'Bengaluru', pincode: '560001', state: 'Karnataka', gst_state_number: '29', country: 'India', gstin: '29AAFCA7488L1ZW' };

test('Month-End full workflow: prepare -> approve -> OTP -> EVC -> returns filed & calendar Filed', async () => {
  // Register GSTIN & post one November 2026 sales invoice
  const reg = await call('PUT', '/gstins/33AAACI1195H1ZT', {
    branch_name: 'Chennai HQ',
    legal_name: 'Iaaxin Tech Labs',
    filing_frequency: 'Monthly',
    is_active: true,
  });
  assert.equal(reg.status, 200);

  const doc = await call('POST', '/documents', {
    doc_type: 'sales_invoice',
    name: 'ME-SINV-001',
    posting_date: '2026-11-12',
    company_name: 'Iaaxin Tech Labs',
    company_gstin: '33AAACI1195H1ZT',
    company_address: company,
    party_name: 'Acme Karnataka',
    gst_category: 'Registered Regular',
    billing_address: custKA,
    items: [
      { item_code: 'SVC-1', item_name: 'Consulting', gst_hsn_code: '998314', qty: 1, rate: 50000, gst_treatment: 'Taxable', gst_rate: 18 },
    ],
  });
  assert.equal(doc.status, 201);

  // 1. Start month-end run with OTP + EVC checkpoints enabled
  const started = await call('POST', '/month-end/start', {
    gstin: '33AAACI1195H1ZT',
    period: '112026',
    requested_by: 'Ashik',
    simulate_portal: true,
    require_otp: true,
    require_evc: true,
  });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  assert.equal(started.body.status, 'Pending');
  assert.equal(started.body.step, 'approval');
  assert.equal(started.body.books_check_summary.in_sync, true);
  assert.equal(started.body.gstr1_vs_3b_summary.status, 'Matched');
  assert.equal(started.body.liability_summary.outward.igst, 9000);
  assert.equal(started.body.liability_summary.net_tax_payable, 9000);

  // Notification for Approval Required emitted
  const notifs1 = await call('GET', '/notifications?category=month_end');
  assert.equal(notifs1.status, 200);
  assert.ok(notifs1.body.items.some((n) => n.dedup_key === 'month-end:33AAACI1195H1ZT:112026:approval'));

  // 2. Approve -> should pause at OtpRequired (because require_otp: true)
  const approved = await call('POST', '/month-end/33AAACI1195H1ZT/112026/approve', {
    approver: 'CA Reviewer',
    comment: 'Verified GSTR-1 and 3B match',
  });
  assert.equal(approved.status, 200);
  assert.equal(approved.body.status, 'OtpRequired');
  assert.equal(approved.body.step, 'portal_otp');
  assert.equal(approved.body.approver, 'CA Reviewer');

  // 3. Submit OTP -> should advance to EvcRequired
  const otpRes = await call('POST', '/month-end/33AAACI1195H1ZT/112026/otp', { otp: '123456' });
  assert.equal(otpRes.status, 200);
  assert.equal(otpRes.body.status, 'EvcRequired');
  assert.equal(otpRes.body.step, 'file_returns');
  assert.equal(otpRes.body.otp_verified, true);

  // Short EVC should fail validation
  const badEvc = await call('POST', '/month-end/33AAACI1195H1ZT/112026/evc', { evc: '12' });
  assert.equal(badEvc.status, 422);
  assert.equal(badEvc.body.code, 'EVC_INVALID');

  // 4. Submit EVC -> files returns, marks calendar Filed, completes close
  const evcRes = await call('POST', '/month-end/33AAACI1195H1ZT/112026/evc', { evc: '654321' });
  assert.equal(evcRes.status, 200);
  assert.equal(evcRes.body.status, 'Completed');
  assert.equal(evcRes.body.step, 'completed');
  assert.match(evcRes.body.gstr1_ack_num, /^AA33112026R1/);
  assert.match(evcRes.body.gstr3b_ack_num, /^AA33112026R3/);

  // Verify Compliance Calendar shows both GSTR1 and GSTR3B Filed
  const cal = await call('GET', '/calendar?gstin=33AAACI1195H1ZT&period=112026');
  assert.equal(cal.status, 200);
  const g1Cal = cal.body.items.find((i) => i.return_type === 'GSTR1');
  const g3Cal = cal.body.items.find((i) => i.return_type === 'GSTR3B');
  assert.equal(g1Cal.status, 'Filed');
  assert.equal(g3Cal.status, 'Filed');
  assert.equal(g1Cal.ack_num, evcRes.body.gstr1_ack_num);

  // Verify Return History shows both returns filed
  const ret = await call('GET', '/returns?gstin=33AAACI1195H1ZT&period=112026');
  assert.equal(ret.status, 200);
  assert.equal(ret.body.summary.filed, 2);

  // Re-starting completed month without force should return 422 ALREADY_COMPLETED
  const blockedRestart = await call('POST', '/month-end/start', {
    gstin: '33AAACI1195H1ZT',
    period: '112026',
  });
  assert.equal(blockedRestart.status, 422);
  assert.equal(blockedRestart.body.code, 'ALREADY_COMPLETED');

  // Tenant isolation check
  const otherOrgList = await call('GET', '/month-end', null, 'org-me-2');
  assert.equal(otherOrgList.body.summary.total, 0);
  const otherOrgGet = await call('GET', '/month-end/33AAACI1195H1ZT/112026', null, 'org-me-2');
  assert.equal(otherOrgGet.status, 422);
  assert.equal(otherOrgGet.body.code, 'NOT_FOUND');
});

test('Month-End reject flow and listing filter', async () => {
  const started = await call('POST', '/month-end/start', {
    gstin: '33AAACI1195H1ZT',
    period: '102026',
    requested_by: 'Ashik',
  });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  assert.equal(started.body.status, 'Pending');

  const rejected = await call('POST', '/month-end/33AAACI1195H1ZT/102026/reject', {
    approver: 'CFO',
    comment: 'Missing B2B purchase invoice',
  });
  assert.equal(rejected.status, 200);
  assert.equal(rejected.body.status, 'Rejected');
  assert.equal(rejected.body.decision_comment, 'Missing B2B purchase invoice');

  const listRejected = await call('GET', '/month-end?status=Rejected');
  assert.equal(listRejected.status, 200);
  assert.equal(listRejected.body.items.length, 1);
  assert.equal(listRejected.body.items[0].period, '102026');
});

test('Month-End Temporal signal dispatch when temporalClientFor is wired', async () => {
  const events = [];
  const mockTemporalClient = {
    workflow: {
      start: async (name, opts) => {
        events.push({ type: 'start', name, workflowId: opts.workflowId, args: opts.args });
        return { workflowId: opts.workflowId };
      },
      getHandle: (workflowId) => ({
        signal: async (signalName, payload) => {
          events.push({ type: 'signal', workflowId, signalName, payload });
        },
        query: async () => ({ step: 'approval', status: 'Pending' }),
      }),
    },
  };

  const tApp = express();
  tApp.use((req, _res, next) => { req.orgId = req.headers['x-org'] || undefined; next(); });
  tApp.use('/gst/v1', createGstRouter({ repo, temporalClientFor: async () => mockTemporalClient }));
  temporalServer = tApp.listen(0);
  temporalBase = `http://127.0.0.1:${temporalServer.address().port}/gst/v1`;

  const started = await call('POST', '/month-end/start', {
    gstin: '33AAACI1195H1ZT',
    period: '092026',
    use_temporal: true,
  }, 'org-me-1', temporalBase);
  assert.equal(started.status, 202);
  assert.equal(started.body.execution_mode, 'temporal');
  assert.ok(events.some((e) => e.type === 'start' && e.name === 'monthEndClose'));

  const got = await call('GET', '/month-end/33AAACI1195H1ZT/092026', null, 'org-me-1', temporalBase);
  assert.equal(got.status, 200);
  assert.equal(got.body.temporal_state.step, 'approval');

  const sig = await call('POST', '/month-end/33AAACI1195H1ZT/092026/approve', {
    approver: 'Temporal Approver',
  }, 'org-me-1', temporalBase);
  assert.equal(sig.status, 200);
  assert.equal(sig.body.signalled, 'approve');
  assert.ok(events.some((e) => e.type === 'signal' && e.signalName === 'approve'));
});

test('Month-End finalize handles Quarterly (QRMP) mid-quarter period using IFF without GSTR1 NOT_FOUND', async () => {
  await call('PUT', '/gstins/06JKLMN0123Q1ZU', {
    branch_name: 'Haryana Branch',
    legal_name: 'Acme Haryana',
    filing_frequency: 'Quarterly',
    is_active: true,
  });

  const started = await call('POST', '/month-end/start', {
    gstin: '06JKLMN0123Q1ZU',
    period: '112026',
    simulate_portal: true,
    require_otp: false,
    require_evc: true,
  });
  assert.equal(started.status, 201, JSON.stringify(started.body));

  const approved = await call('POST', '/month-end/06JKLMN0123Q1ZU/112026/approve', {
    approver: 'Finance Lead',
  });
  assert.equal(approved.status, 200);
  assert.equal(approved.body.status, 'EvcRequired');

  const evcRes = await call('POST', '/month-end/06JKLMN0123Q1ZU/112026/evc', {
    evc: '12345',
    pan: 'JKLMN0123Q',
  });
  assert.equal(evcRes.status, 200, JSON.stringify(evcRes.body));
  assert.equal(evcRes.body.status, 'Completed');

  const cal = await call('GET', '/calendar?gstin=06JKLMN0123Q1ZU&period=112026');
  assert.equal(cal.status, 200);
  assert.ok(cal.body.items.some((e) => e.return_type === 'IFF' && e.status === 'Filed'));
});
