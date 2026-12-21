/**
 * Phase 1 (Build Plan #10 & #11) — GST Notices Register & Alerts / Notification Service tests.
 * Covers: notice CRUD, validation, attachments, summary KPIs, overdue/due-soon flags,
 * deduplicated alerts, read/unread state, tenant isolation, books-check notify hook,
 * and combined calendar + notice due-date reminder generation.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { makeRepo } from './helpers/repo.js';
import { createGstRouter } from '../src/service/app.js';
import { buildBooksMismatchNotifyHook } from '../src/service/notifications.js';
import { runNightlyBooksCheck } from '../src/jobs/nightly.js';

let server;
let base;
const repo = makeRepo();

before(async () => {
  await repo.ready;
  const app = express();
  app.use((req, _res, next) => { req.orgId = req.headers['x-org'] || undefined; next(); });
  // Fixed "today" = 2026-12-15
  app.use('/gst/v1', createGstRouter({ repo, now: () => new Date('2026-12-15T06:00:00Z') }));
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}/gst/v1`;
});

after(() => {
  server.close();
});

const call = async (method, path, body, org = 'org-notif-1') => {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', 'x-org': org },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
};

test('notices API: create, summary KPIs, attachments, reply update, tenant isolation, validation', async () => {
  // Invalid GSTIN / notice type / demand rejected
  const badGstin = await call('POST', '/notices', { gstin: 'BAD', notice_type: 'ASMT-10', due_date: '2026-12-20' });
  assert.equal(badGstin.status, 422);

  const badType = await call('POST', '/notices', { gstin: '33AAACI1195H1ZT', notice_type: 'UNKNOWN', due_date: '2026-12-20' });
  assert.equal(badType.body.code, 'NOTICE_TYPE_INVALID');

  // 1) Overdue ASMT-10 (due Dec 10 vs today Dec 15) with attachment >100kb base64 (verifies >100kb Express limit)
  const samplePdfBase64 = 'JVBERi0xLjQK'.repeat(16000);
  const n1 = await call('POST', '/notices', {
    gstin: '33AAACI1195H1ZT',
    notice_type: 'ASMT-10',
    reference_no: 'DIN-2026-ASMT-001',
    section: 'Section 61',
    tax_period: '102026',
    issue_date: '2026-11-25',
    due_date: '2026-12-10',
    demand_amount: 125000,
    owner: 'Ashik',
    summary: 'GSTR-1 vs GSTR-3B turnover difference',
    attachments: [{ name: 'asmt10.pdf', mime_type: 'application/pdf', size: 144000, content_base64: samplePdfBase64 }],
  });
  assert.equal(n1.status, 201);
  assert.equal(n1.body.is_overdue, true);
  assert.equal(n1.body.days_remaining, -5);
  assert.equal(n1.body.effective_status, 'Overdue');
  assert.equal(n1.body.attachments.length, 1);

  // 2) Due-soon DRC-01 with full statutory breakdown (Tax + Interest + Penalty auto-sums to demand_amount)
  const n2 = await call('POST', '/notices', {
    gstin: '33AAACI1195H1ZT',
    legal_name: 'ABC Technologies Pvt Ltd',
    notice_type: 'DRC-01',
    reference_no: 'SCN/2026/00125',
    return_type: 'GSTR-3B',
    act: 'CGST / SGST',
    section: 'Section 73',
    tax_period: 'November 2026',
    due_date: '2026-12-19',
    tax_amount: 10000,
    interest_amount: 500,
    penalty_amount: 1000,
    status: 'In Progress',
    summary: 'Difference in GST liability',
    reason: 'Discrepancy between GSTR-1 outward supplies and GSTR-3B tax liability.',
    required_action: 'Submit explanation and supporting documents on the GST portal.',
  });
  assert.equal(n2.status, 201);
  assert.equal(n2.body.is_overdue, false);
  assert.equal(n2.body.is_due_soon, true);
  assert.equal(n2.body.legal_name, 'ABC Technologies Pvt Ltd');
  assert.equal(n2.body.return_type, 'GSTR-3B');
  assert.equal(n2.body.act, 'CGST / SGST');
  assert.equal(n2.body.tax_amount, 10000);
  assert.equal(n2.body.interest_amount, 500);
  assert.equal(n2.body.penalty_amount, 1000);
  assert.equal(n2.body.demand_amount, 11500);
  assert.equal(n2.body.reason, 'Discrepancy between GSTR-1 outward supplies and GSTR-3B tax liability.');
  assert.equal(n2.body.required_action, 'Submit explanation and supporting documents on the GST portal.');

  // 3) Replied SCN (even though due date is past, closed/replied is not overdue)
  const n3 = await call('POST', '/notices', {
    gstin: '29AAFCA7488L1ZW',
    notice_type: 'SCN',
    due_date: '2026-12-05',
    demand_amount: 20000,
    status: 'Replied',
    reply_ack_num: 'ARN-998877',
  });
  assert.equal(n3.status, 201);
  assert.equal(n3.body.is_overdue, false);

  const list = await call('GET', '/notices');
  assert.equal(list.status, 200);
  assert.equal(list.body.summary.total, 3);
  assert.equal(list.body.summary.overdue, 1);
  assert.equal(list.body.summary.due_soon, 1);
  assert.equal(list.body.summary.open, 1);
  assert.equal(list.body.summary.in_progress, 1);
  assert.equal(list.body.summary.replied, 1);
  assert.equal(list.body.summary.open_demand, 136500);

  // Patch n1 -> Replied with ARN -> overdue count drops to 0
  const replied = await call('PATCH', `/notices/${n1.body.notice_id}`, {
    status: 'Replied',
    reply_ack_num: 'ARN-112233',
  });
  assert.equal(replied.status, 200);
  assert.equal(replied.body.is_overdue, false);
  assert.equal(replied.body.reply_date, '2026-12-15');

  // Reopen n1 back to Open so reminder test below sees an overdue notice
  await call('PATCH', `/notices/${n1.body.notice_id}`, { status: 'Open', reply_date: null });

  // Tenant isolation
  const otherOrg = await call('GET', '/notices', null, 'org-notif-2');
  assert.equal(otherOrg.body.items.length, 0);

  // Delete n3
  const del = await call('DELETE', `/notices/${n3.body.notice_id}`);
  assert.equal(del.status, 200);
  assert.equal(del.body.deleted, true);
});

test('notifications API: reminders generation, deduplication, read/read-all, nightly books check hook', async () => {
  // Register GSTIN & generate Nov 2026 calendar (Dec 11 GSTR1 overdue, Dec 20 GSTR3B due in 5 days)
  await call('PUT', '/gstins/33AAACI1195H1ZT', { branch_name: 'Chennai HQ', filing_frequency: 'Monthly', is_active: true });
  await call('POST', '/calendar/generate', { period: '112026' });

  const run1 = await call('POST', '/notifications/run-reminders', { calendar_days_ahead: 5, notice_days_ahead: 7 });
  assert.equal(run1.status, 200);
  assert.equal(run1.body.calendar_alerts, 2); // GSTR1 overdue + GSTR3B pending (+5d)
  assert.equal(run1.body.notice_alerts, 2);   // n1 overdue + n2 due in +4d

  const list1 = await call('GET', '/notifications');
  assert.equal(list1.status, 200);
  assert.equal(list1.body.unread_count, 4);
  assert.equal(list1.body.items.length, 4);

  // Mark one alert read, then re-run reminders -> should deduplicate and keep read state!
  const firstId = list1.body.items[0].notification_id;
  const marked = await call('PATCH', `/notifications/${firstId}/read`, { read: true });
  assert.equal(marked.status, 200);
  assert.equal(marked.body.is_read, true);

  await call('POST', '/notifications/run-reminders', { calendar_days_ahead: 5, notice_days_ahead: 7 });
  const list2 = await call('GET', '/notifications');
  assert.equal(list2.body.items.length, 4);
  assert.equal(list2.body.unread_count, 3);

  // Nightly books check wired to buildBooksMismatchNotifyHook creates a books_mismatch alert
  await repo.saveDocument('org-notif-1', {
    doc_type: 'sales_invoice',
    name: 'INV-MISMATCH-1',
    posting_date: '2026-12-10',
    company_gstin: '33AAACI1195H1ZT',
    billing_address: { gstin: '29AAFCA7488L1ZW', state: 'Karnataka' },
    items: [{ item_code: 'S1', hsn_code: '998314', taxable_value: 10000, tax_rate: 18 }],
  });
  await runNightlyBooksCheck({
    repo,
    orgIds: ['org-notif-1'],
    gstinsOf: async () => ['33AAACI1195H1ZT'],
    ledgerSource: async () => [], // empty ledger -> missing_in_books mismatch
    now: new Date('2026-12-15T06:00:00Z'),
    notify: buildBooksMismatchNotifyHook({ repo }),
  });

  const mismatchList = await call('GET', '/notifications?category=books_mismatch');
  assert.equal(mismatchList.status, 200);
  assert.equal(mismatchList.body.items.length, 1);
  assert.equal(mismatchList.body.items[0].category, 'books_mismatch');

  // Filter unread_only and mark all read
  const unreadBefore = await call('GET', '/notifications?unread_only=true');
  assert.equal(unreadBefore.body.items.length, 4);

  const readAll = await call('POST', '/notifications/read-all', {});
  assert.equal(readAll.status, 200);
  assert.equal(readAll.body.updated, 4);

  const unreadAfter = await call('GET', '/notifications?unread_only=true');
  assert.equal(unreadAfter.body.unread_count, 0);
  assert.equal(unreadAfter.body.items.length, 0);
});
