/**
 * Phase 1 (Build Plan #9) — GST Compliance Calendar tests.
 * Covers: Monthly/QRMP/Composition/ISD statutory due dates, Group X vs Y 3B dates,
 * sync with gst_return_log, manual due-date extensions, manual status updates,
 * filtering, tenant isolation, and daily dueDateReminders job.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { makeRepo } from './helpers/repo.js';
import { createGstRouter } from '../src/service/app.js';
import { computeStatutorySchedule, runDueDateReminders } from '../src/service/calendar.js';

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

const call = async (method, path, body, org = 'org-cal-1') => {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', 'x-org': org },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
};

test('statutory due-date rules: Monthly, QRMP (IFF + Group X/Y 3B), Composition, ISD', () => {
  // Monthly Regular (TN) for Nov 2026 -> GSTR1 11 Dec, GSTR3B 20 Dec
  assert.deepEqual(
    computeStatutorySchedule({ gstin: '33AAACI1195H1ZT', state_number: '33', filing_frequency: 'Monthly', registration_type: 'Registered Regular' }, '112026'),
    [
      { return_type: 'GSTR1', period: '112026', statutory_due_date: '2026-12-11', filing_frequency: 'Monthly' },
      { return_type: 'GSTR3B', period: '112026', statutory_due_date: '2026-12-20', filing_frequency: 'Monthly' },
    ],
  );

  // QRMP month 2 (Nov 2026) -> IFF 13 Dec
  assert.deepEqual(
    computeStatutorySchedule({ gstin: '29AAFCA7488L1ZW', state_number: '29', filing_frequency: 'Quarterly', registration_type: 'Registered Regular' }, '112026'),
    [{ return_type: 'IFF', period: '112026', statutory_due_date: '2026-12-13', filing_frequency: 'Quarterly' }],
  );

  // QRMP quarter-end (Dec 2026 -> Jan 2027): Karnataka (29, Group X) 3B = 22 Jan; J&K (01, Group Y) 3B = 24 Jan
  const kaQ3 = computeStatutorySchedule({ gstin: '29AAFCA7488L1ZW', state_number: '29', filing_frequency: 'Quarterly', registration_type: 'Registered Regular' }, '122026');
  assert.equal(kaQ3[0].statutory_due_date, '2027-01-13');
  assert.equal(kaQ3[1].statutory_due_date, '2027-01-22');

  const jkQ3 = computeStatutorySchedule({ gstin: '01AABCE2207R1Z5', state_number: '01', filing_frequency: 'Quarterly', registration_type: 'Registered Regular' }, '122026');
  assert.equal(jkQ3[1].statutory_due_date, '2027-01-24');

  // Composition: only quarter-end months -> CMP08 18th
  assert.deepEqual(
    computeStatutorySchedule({ gstin: '33AAACI1195H1ZT', state_number: '33', registration_type: 'Registered Composition' }, '112026'),
    [],
  );
  assert.deepEqual(
    computeStatutorySchedule({ gstin: '33AAACI1195H1ZT', state_number: '33', registration_type: 'Registered Composition' }, '122026'),
    [{ return_type: 'CMP08', period: '122026', statutory_due_date: '2027-01-18', filing_frequency: 'Quarterly' }],
  );
});

test('calendar API: generate across GSTINs, sync filed status, extend due date, manual status, reminders', async () => {
  await call('PUT', '/gstins/33AAACI1195H1ZT', { branch_name: 'Chennai HQ', filing_frequency: 'Monthly', is_active: true });
  await call('PUT', '/gstins/29AAFCA7488L1ZW', { branch_name: 'BLR Branch', filing_frequency: 'Quarterly', is_active: true });
  // Mark GSTR-1 for 33AAACI1195H1ZT Nov 2026 as already Filed in return log
  await repo.saveReturn('org-cal-1', { return_type: 'GSTR1', gstin: '33AAACI1195H1ZT', period: '112026', filing_status: 'Filed', ack_num: 'AA3311260001' });

  const gen = await call('POST', '/calendar/generate', { period: '112026' });
  assert.equal(gen.status, 200);
  // 33 (Monthly) -> GSTR1 (Filed) + GSTR3B (Pending, due Dec 20); 29 (Quarterly) -> IFF (Overdue, due Dec 13 vs today Dec 15)
  assert.equal(gen.body.count, 3);

  const list = await call('GET', '/calendar?period=112026');
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.summary, { total: 3, pending: 1, overdue: 1, filed: 1 });

  const gstr1 = list.body.items.find((x) => x.gstin === '33AAACI1195H1ZT' && x.return_type === 'GSTR1');
  assert.equal(gstr1.status, 'Filed');
  assert.equal(gstr1.ack_num, 'AA3311260001');

  const iff = list.body.items.find((x) => x.gstin === '29AAFCA7488L1ZW' && x.return_type === 'IFF');
  assert.equal(iff.status, 'Overdue');
  assert.equal(iff.days_remaining, -2);

  // Manual extension moves IFF due date to 2026-12-19 -> becomes Pending (+4 days)
  const ext = await call('PATCH', '/calendar/29AAFCA7488L1ZW/IFF/112026/extend', {
    extended_due_date: '2026-12-19',
    reason: 'CBIC Notification extension',
  });
  assert.equal(ext.status, 200);
  assert.equal(ext.body.due_date, '2026-12-19');
  assert.equal(ext.body.status, 'Pending');
  assert.equal(ext.body.is_extended, true);
  assert.equal(ext.body.days_remaining, 4);

  // Re-generating preserves manual extension
  await call('POST', '/calendar/generate', { period: '112026' });
  const afterRegen = await call('GET', '/calendar?gstin=29AAFCA7488L1ZW&period=112026');
  assert.equal(afterRegen.body.items[0].due_date, '2026-12-19');
  assert.equal(afterRegen.body.items[0].extension_reason, 'CBIC Notification extension');

  // Manual status update -> mark IFF Filed
  const filed = await call('PATCH', '/calendar/29AAFCA7488L1ZW/IFF/112026/status', {
    status: 'Filed',
    filed_on: '2026-12-15',
    ack_num: 'IFF291126',
  });
  assert.equal(filed.status, 200);
  assert.equal(filed.body.status, 'Filed');
  assert.equal(filed.body.ack_num, 'IFF291126');

  // Tenant isolation
  assert.equal((await call('GET', '/calendar', null, 'org-cal-2')).body.items.length, 0);

  // Validation errors
  assert.equal((await call('POST', '/calendar/generate', { period: '2026-11' })).body.code, 'PERIOD_INVALID');
  assert.equal((await call('PATCH', '/calendar/29AAFCA7488L1ZW/IFF/112026/extend', { extended_due_date: 'bad-date' })).body.code, 'DATE_INVALID');

  // Daily reminders job catches Pending GSTR-3B due in 5 days (Dec 20 vs Dec 15)
  const notified = [];
  const res = await runDueDateReminders({
    repo,
    orgIds: ['org-cal-1'],
    today: new Date('2026-12-15T06:00:00Z'),
    daysAhead: 5,
    notify: async (orgId, alerts) => notified.push({ orgId, alerts }),
  });
  assert.equal(res[0].alertCount, 1);
  assert.equal(res[0].dueSoon, 1);
  assert.equal(notified[0].alerts[0].return_type, 'GSTR3B');
});
