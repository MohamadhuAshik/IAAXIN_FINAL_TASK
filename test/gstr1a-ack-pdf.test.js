/**
 * Section 4 (#28 GSTR-1A amendments) & Section 8 (#69 ARN Acknowledgement PDF) tests.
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
  app.use((req, _res, next) => { req.orgId = req.headers['x-org'] || 'org-1a-1'; next(); });
  app.use('/gst/v1', createGstRouter({ repo, now: () => new Date('2026-12-26T10:00:00Z') }));
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}/gst/v1`;
});

after(() => server.close());

const call = async (method, path, body) => {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null };
};

const tn = { city: 'Chennai', state: 'Tamil Nadu', gst_state_number: '33', country: 'India' };
const company = { id: 'co', address_title: 'Iaaxin Tech', address_line1: '1 Anna Salai', pincode: '600002', ...tn, gstin: '33AAACI1195H1ZT' };
const custKA = { id: 'ka', address_title: 'Acme KA', address_line1: '1 MG Road', city: 'Bengaluru', pincode: '560001', state: 'Karnataka', gst_state_number: '29', country: 'India', gstin: '29AAFCA7488L1ZW' };

test('GSTR-1A delta preparation, filing, and ARN Acknowledgement PDF generation', async () => {
  await call('PUT', '/gstins/33AAACI1195H1ZT', {
    branch_name: 'Chennai HQ',
    legal_name: 'Iaaxin Tech Labs',
    filing_frequency: 'Monthly',
    is_active: true,
  });

  // Initial invoice reported in GSTR-1
  await call('POST', '/documents', {
    doc_type: 'sales_invoice',
    name: 'INV-ORIG-01',
    posting_date: '2026-12-10',
    company_name: 'Iaaxin Tech Labs',
    company_gstin: '33AAACI1195H1ZT',
    company_address: company,
    party_name: 'Acme KA',
    gst_category: 'Registered Regular',
    billing_address: custKA,
    items: [{ item_code: 'S1', item_name: 'Svc', gst_hsn_code: '998314', qty: 1, rate: 10000, gst_treatment: 'Taxable', gst_rate: 18 }],
  });

  const g1 = await call('GET', '/returns/gstr1?gstin=33AAACI1195H1ZT&period=122026');
  assert.equal(g1.status, 200);

  // Late missed invoice added AFTER GSTR-1 was prepared
  await call('POST', '/documents', {
    doc_type: 'sales_invoice',
    name: 'INV-LATE-02',
    posting_date: '2026-12-18',
    company_name: 'Iaaxin Tech Labs',
    company_gstin: '33AAACI1195H1ZT',
    company_address: company,
    party_name: 'Acme KA',
    gst_category: 'Registered Regular',
    billing_address: custKA,
    items: [{ item_code: 'S2', item_name: 'Late Fee', gst_hsn_code: '998314', qty: 1, rate: 5000, gst_treatment: 'Taxable', gst_rate: 18 }],
  });

  // Prepare GSTR-1A -> delta should detect only INV-LATE-02
  const r1a = await call('POST', '/returns/gstr1a', { gstin: '33AAACI1195H1ZT', period: '122026' });
  assert.equal(r1a.status, 200);
  assert.equal(r1a.body.scope, 'delta_since_gstr1');
  assert.equal(r1a.body.json.form_typ, 'R1A');
  assert.deepEqual(r1a.body.included_invoices.map((i) => i.name), ['INV-LATE-02']);

  // File GSTR-1A (simulated)
  const filed = await call('POST', '/portal/gstr1a/file', { gstin: '33AAACI1195H1ZT', period: '122026', simulate: true });
  assert.equal(filed.status, 200);
  assert.equal(filed.body.filing_status, 'filed');
  assert.ok(filed.body.ack_num.includes('R1A'));

  // Return History includes GSTR1A
  const hist = await call('GET', '/returns?return_type=GSTR1A&gstin=33AAACI1195H1ZT');
  assert.equal(hist.status, 200);
  assert.equal(hist.body.items.length, 1);
  assert.equal(hist.body.items[0].status, 'Filed');

  // ARN PDF download for GSTR1A produces valid PDF
  const pdfRes = await fetch(`${base}/returns/GSTR1A/33AAACI1195H1ZT/122026/ack-pdf`);
  assert.equal(pdfRes.status, 200);
  assert.equal(pdfRes.headers.get('content-type'), 'application/pdf');
  const buf = Buffer.from(await pdfRes.arrayBuffer());
  assert.ok(buf.subarray(0, 8).toString('utf8').startsWith('%PDF-1.4'));

  // GSTR-3B ARN PDF + blocking GSTR-1A once GSTR-3B is Filed
  await call('GET', '/returns/gstr3b?gstin=33AAACI1195H1ZT&period=122026');
  await call('POST', '/returns/gstr3b/filing-status', { gstin: '33AAACI1195H1ZT', period: '122026', status: 'Filed' });

  const blocked = await call('POST', '/portal/gstr1a/file', { gstin: '33AAACI1195H1ZT', period: '122026', simulate: true });
  assert.equal(blocked.status, 422);
  assert.equal(blocked.body.code, 'GSTR3B_ALREADY_FILED');

  const pdf3bRes = await fetch(`${base}/returns/GSTR3B/33AAACI1195H1ZT/122026/ack-pdf`);
  assert.equal(pdf3bRes.status, 200);
  const buf3b = Buffer.from(await pdf3bRes.arrayBuffer());
  assert.ok(buf3b.subarray(0, 8).toString('utf8').startsWith('%PDF-1.4'));
});
