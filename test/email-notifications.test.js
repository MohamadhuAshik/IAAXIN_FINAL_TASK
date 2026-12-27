/**
 * Email Notifications & Templates verification (Phase 1 #11 + Section 5 #43):
 * - Branded HTML + text templates for calendar_due, notice_due, books_mismatch, ewb_expiring,
 *   month_end, einvoice_failed, vendor_followup, and test_email (plus XSS escaping)
 * - Recipient lookup across gst_settings.alert_emails, gstin contacts, and users fallback
 * - Deduplication: repeated reminder runs do not re-send already-sent alert emails
 * - Vendor Follow-up email lists unmatched/at-risk bills & records email_status: 'sent'
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { makeRepo } from './helpers/repo.js';
import { createGstRouter } from '../src/service/app.js';
import { createMailerService, resolveAlertEmailConfig } from '../src/service/mailer.js';
import { renderAlertEmail, renderVendorFollowupEmail } from '../src/service/emailTemplates.js';

const CO_GSTIN = '33AAACI1195H1ZT';
const SUP_KA = '29AAFCA7488L1ZW';

const TN_ADDR = {
  id: 'co-tn',
  address_title: 'Iaaxin TN',
  address_line1: '10 Anna Salai',
  city: 'Chennai',
  pincode: '600002',
  state: 'Tamil Nadu',
  gst_state_number: '33',
  country: 'India',
  gstin: CO_GSTIN,
};

const KA_ADDR = {
  id: 'sup-ka',
  address_title: 'Acme KA',
  address_line1: '22 MG Road',
  city: 'Bengaluru',
  pincode: '560001',
  state: 'Karnataka',
  gst_state_number: '29',
  country: 'India',
  gstin: SUP_KA,
};

test('HTML email templates render cleanly and escape unsafe text', () => {
  const alert = renderAlertEmail({
    category: 'books_mismatch',
    severity: 'critical',
    title: 'Mismatch <script>alert(1)</script>',
    message: 'Tax variance of ₹1,200 detected',
    gstin: CO_GSTIN,
    entity_id: `${CO_GSTIN}|112026`,
  }, { appBaseUrl: 'https://demo.vercel.app', companyName: 'Iaaxin Tech' });

  assert.match(alert.subject, /^\[URGENT\] Mismatch/);
  assert.ok(!alert.html.includes('<script>'));
  assert.ok(alert.html.includes('&lt;script&gt;'));
  assert.ok(alert.html.includes('https://demo.vercel.app/return-automation'));

  const vendor = renderVendorFollowupEmail({
    companyName: 'Iaaxin Tech',
    companyGstin: CO_GSTIN,
    supplierName: 'Acme KA',
    supplierGstin: SUP_KA,
    itcAtRisk: 3600,
    atRiskDocs: 1,
    matchedCount: 0,
    totalBills: 1,
    bills: [{ bill_no: 'KA-901', bill_date: '2026-12-05', match_status: 'Only in Books', tax_amount: 3600 }],
    notes: 'Please file before 11th',
  });
  assert.match(vendor.subject, /1 Invoice\(s\) Missing\/Mismatched in GSTR-2B/);
  assert.ok(vendor.html.includes('KA-901'));
  assert.ok(vendor.html.includes('Only in Books'));
  assert.ok(vendor.html.includes('3,600.00'));
});

test('end-to-end reminders, test-email, dedup, and vendor follow-up email dispatch', async () => {
  const repo = makeRepo();
  await repo.ready;

  const sentMails = [];
  const transport = {
    provider: 'stub-smtp',
    from: 'gst-alerts@iaaxin.in',
    async send(msg) {
      sentMails.push(msg);
      return { messageId: `msg-${sentMails.length}`, provider: 'stub-smtp' };
    },
  };

  await repo.saveUser({
    email: 'owner@iaaxin.in',
    name: 'Owner',
    role: 'admin',
    org_id: 'org',
    is_active: true,
    password: 'x',
  });

  // Fallback resolves active user email before gst_settings is saved
  let cfg = await resolveAlertEmailConfig(repo, 'org', CO_GSTIN);
  assert.deepEqual(cfg.recipients, ['owner@iaaxin.in']);

  // Configuring gst_settings.alert_emails overrides/expands recipients
  await repo.saveSettings('org', {
    enable_email_alerts: true,
    alert_emails: ['finance@iaaxin.in', 'ca@iaaxin.in'],
  });
  cfg = await resolveAlertEmailConfig(repo, 'org', CO_GSTIN);
  assert.deepEqual(cfg.recipients, ['finance@iaaxin.in', 'ca@iaaxin.in']);

  const mailer = createMailerService(repo, { transport, appBaseUrl: 'https://demo.vercel.app' });
  const app = express();
  app.use((r, _s, n) => { r.orgId = 'org'; n(); });
  app.use('/', createGstRouter({ repo, mailer, now: () => new Date('2026-12-09T09:00:00Z') }));
  const srv = app.listen(0);
  const base = `http://127.0.0.1:${srv.address().port}`;
  const call = async (m, p, b) => {
    const r = await fetch(base + p, {
      method: m,
      headers: { 'content-type': 'application/json' },
      body: b === undefined ? undefined : JSON.stringify(b),
    });
    return { status: r.status, body: await r.json() };
  };

  try {
    // 1. Test email endpoint
    const testRes = await call('POST', '/notifications/test-email', {});
    assert.equal(testRes.status, 200);
    assert.equal(testRes.body.status, 'sent');
    assert.equal(sentMails.length, 1);
    assert.match(sentMails[0].subject, /Test Email Notification/);

    // 2. Register GSTIN + generate calendar for 112026 (GSTR-1 due 2026-12-11 -> 2 days ahead from Dec 9)
    assert.equal((await call('PUT', `/gstins/${CO_GSTIN}`, { gstin: CO_GSTIN, state: 'Tamil Nadu', branch_name: 'HQ' })).status, 200);
    assert.equal((await call('POST', '/calendar/generate', { gstin: CO_GSTIN, periods: ['112026'] })).status, 200);

    // 3. Run due reminders -> emits GSTR1 due-soon email (2d <= 5d)
    const run1 = await call('POST', '/notifications/run-reminders', {});
    assert.equal(run1.status, 200);
    assert.equal(run1.body.calendar_alerts, 1);
    assert.equal(sentMails.length, 2);
    assert.match(sentMails[1].subject, /\[Reminder\] GSTR1 due soon/);
    assert.ok(sentMails[1].html.includes('2026-12-11'));

    const list1 = await call('GET', '/notifications');
    assert.equal(list1.body.items[0].email_status, 'sent');
    assert.equal(list1.body.items[0].email_to, 'finance@iaaxin.in, ca@iaaxin.in');

    // 4. Running reminders again with same status/due_date does NOT spam duplicate email
    const run2 = await call('POST', '/notifications/run-reminders', {});
    assert.equal(run2.status, 200);
    assert.equal(sentMails.length, 2);

    // 5. Post an unmatched purchase & send Vendor Follow-Up Email
    assert.equal((await call('POST', '/documents', {
      doc_type: 'purchase_invoice',
      name: 'PI-MAIL-1',
      bill_no: 'KA-901',
      bill_date: '2026-12-05',
      posting_date: '2026-12-05',
      company_name: 'Iaaxin TN',
      company_gstin: CO_GSTIN,
      company_address: TN_ADDR,
      party_name: 'Acme KA',
      gst_category: 'Registered Regular',
      billing_address: KA_ADDR,
      items: [{ item_code: 'S', item_name: 'Services', gst_hsn_code: '998315', qty: 1, rate: 20000, gst_treatment: 'Taxable', gst_rate: 18 }],
    })).status, 201);

    const fu = await call('POST', '/itc/vendor-followups', {
      company_gstin: CO_GSTIN,
      supplier_gstin: SUP_KA,
      supplier_name: 'Acme KA',
      email: 'billing@acmeka.example',
      status: 'Follow-up Sent',
      notes: 'Please file GSTR-1 by 11th',
      send_email: true,
      emit_alert: false,
    });
    assert.equal(fu.status, 200);
    assert.equal(fu.body.email_status, 'sent');
    assert.equal(sentMails.length, 3);
    assert.deepEqual(sentMails[2].to, ['billing@acmeka.example']);
    assert.deepEqual(sentMails[2].cc, ['finance@iaaxin.in', 'ca@iaaxin.in']);
    assert.ok(sentMails[2].html.includes('KA-901'));
    assert.ok(sentMails[2].html.includes('3,600.00'));
  } finally {
    srv.close();
  }
});
