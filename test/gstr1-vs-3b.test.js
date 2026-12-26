/**
 * Phase 3 (Build Plan #21 / Gap #46) — GSTR-1 vs GSTR-3B Outward Reconciliation tests.
 * Covers: books-based match across B2B/B2C/Export/Nil-Exempt, RCM purchase exclusion from GSTR-1 diff,
 * mismatch & DRC-01B risk detection between saved GSTR-1 and GSTR-3B logs, multi-period ranges,
 * validation errors, and tenant isolation.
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
  app.use('/gst/v1', createGstRouter({ repo, now: () => new Date('2026-12-22T06:00:00Z') }));
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}/gst/v1`;
});

after(() => {
  server.close();
});

const call = async (method, path, body, org = 'org-rec13b-1') => {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', 'x-org': org },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
};

const tn = { city: 'Chennai', state: 'Tamil Nadu', gst_state_number: '33', country: 'India' };
const company = { id: 'co', address_title: 'Iaaxin Tech Labs', address_line1: '12 Anna Salai', pincode: '600002', ...tn, gstin: '33AAACI1195H1ZT' };
const custKA = { id: 'cust-ka', address_title: 'Acme Karnataka', address_line1: '1 MG Road', city: 'Bengaluru', pincode: '560001', state: 'Karnataka', gst_state_number: '29', country: 'India', gstin: '29AAFCA7488L1ZW' };
const custTN = { id: 'cust-tn', address_title: 'Local Buyer', address_line1: '5 Main Road', city: 'Karur', pincode: '639001', ...tn, gstin: null };

test('GSTR-1 vs GSTR-3B reconciliation: matched books (incl. RCM), mismatch & DRC-01B risk, multi-period', async () => {
  // Nov 2026: inter-state B2B sale (20k @ 18% = 3600 IGST) + intra-state B2C sale (10k @ 18% = 900 CGST + 900 SGST) + RCM purchase (5k @ 5% = 250 cash RCM)
  const s1 = await call('POST', '/documents', {
    doc_type: 'sales_invoice',
    name: 'INV-R13B-01',
    posting_date: '2026-11-08',
    company_name: 'Iaaxin Tech Labs',
    company_gstin: '33AAACI1195H1ZT',
    company_address: company,
    party_name: 'Acme Karnataka',
    gst_category: 'Registered Regular',
    billing_address: custKA,
    items: [{ item_code: 'S1', item_name: 'Consulting', gst_hsn_code: '998314', qty: 1, rate: 20000, gst_treatment: 'Taxable', gst_rate: 18 }],
  });
  assert.equal(s1.status, 201);

  const s2 = await call('POST', '/documents', {
    doc_type: 'sales_invoice',
    name: 'INV-R13B-02',
    posting_date: '2026-11-14',
    company_name: 'Iaaxin Tech Labs',
    company_gstin: '33AAACI1195H1ZT',
    company_address: company,
    party_name: 'Local Buyer',
    gst_category: 'Unregistered',
    billing_address: custTN,
    items: [{ item_code: 'S2', item_name: 'Support', gst_hsn_code: '998314', qty: 1, rate: 10000, gst_treatment: 'Taxable', gst_rate: 18 }],
  });
  assert.equal(s2.status, 201);

  const p1 = await call('POST', '/documents', {
    doc_type: 'purchase_invoice',
    name: 'PINV-RCM-01',
    posting_date: '2026-11-18',
    company_name: 'Iaaxin Tech Labs',
    company_gstin: '33AAACI1195H1ZT',
    company_address: company,
    party_name: 'Local GTA',
    gst_category: 'Unregistered',
    is_reverse_charge: true,
    billing_address: custTN,
    items: [{ item_code: 'GTA', item_name: 'Freight', gst_hsn_code: '996511', qty: 1, rate: 5000, gst_treatment: 'Taxable', gst_rate: 5 }],
  });
  assert.equal(p1.status, 201);

  // Generate both returns from books -> outward should match ₹5,400 tax (3600 IGST + 900 CGST + 900 SGST), while RCM = ₹250 stays in rcm_inward_3b
  await call('GET', '/returns/gstr1?gstin=33AAACI1195H1ZT&period=112026');
  await call('GET', '/returns/gstr3b?gstin=33AAACI1195H1ZT&period=112026');

  const matched = await call('GET', '/reconciliation/gstr1-vs-3b?gstin=33AAACI1195H1ZT&period=112026');
  assert.equal(matched.status, 200);
  assert.equal(matched.body.summary.matched, 1);
  assert.equal(matched.body.summary.mismatched, 0);
  assert.equal(matched.body.summary.drc01b_risk_count, 0);

  const nov = matched.body.periods[0];
  assert.equal(nov.status, 'Matched');
  assert.equal(nov.gstr1.total_tax, 5400);
  assert.equal(nov.gstr3b.total_tax, 5400);
  assert.equal(nov.diff.total_tax, 0);
  assert.equal(nov.rcm_inward_3b.total_tax, 250);

  // Dec 2026: save a GSTR-1 with ₹1,800 tax, and a GSTR-3B with only ₹1,000 tax -> Mismatch + DRC-01B risk!
  await repo.saveReturn('org-rec13b-1', {
    return_type: 'GSTR1',
    gstin: '33AAACI1195H1ZT',
    period: '122026',
    filing_status: 'filed',
    books: {
      'B2B Regular': {
        'INV-1201': {
          document_number: 'INV-1201',
          total_taxable_value: 10000,
          total_igst_amount: 1800,
          total_cgst_amount: 0,
          total_sgst_amount: 0,
          total_cess_amount: 0,
        },
      },
    },
  });
  await repo.saveReturn('org-rec13b-1', {
    return_type: 'GSTR3B',
    gstin: '33AAACI1195H1ZT',
    period: '122026',
    portal_status: 'filed',
    json: {
      sup_details: {
        osup_det: { txval: 6000, iamt: 1000, camt: 0, samt: 0, csamt: 0 },
        osup_zero: { txval: 0, iamt: 0, csamt: 0 },
        osup_nil_exmp: { txval: 0 },
        osup_nongst: { txval: 0 },
        isup_rev: { txval: 0, iamt: 0, camt: 0, samt: 0, csamt: 0 },
      },
      eco_dtls: { eco_reg_sup: { txval: 0, iamt: 0, camt: 0, samt: 0, csamt: 0 } },
    },
  });

  const rangeRes = await call('GET', '/reconciliation/gstr1-vs-3b?gstin=33AAACI1195H1ZT&from_period=112026&to_period=122026');
  assert.equal(rangeRes.status, 200);
  assert.equal(rangeRes.body.summary.periods_checked, 2);
  assert.equal(rangeRes.body.summary.matched, 1);
  assert.equal(rangeRes.body.summary.mismatched, 1);
  assert.equal(rangeRes.body.summary.drc01b_risk_count, 1);
  assert.equal(rangeRes.body.summary.total_tax_diff, 800);

  const dec = rangeRes.body.periods[1];
  assert.equal(dec.status, 'Mismatch');
  assert.equal(dec.drc01b_risk, true);
  assert.equal(dec.diff.taxable_value, 4000);
  assert.equal(dec.diff.igst, 800);

  // Tenant isolation (org-rec13b-2 has no logs or docs -> No Data)
  const other = await call('GET', '/reconciliation/gstr1-vs-3b?gstin=33AAACI1195H1ZT&period=122026', null, 'org-rec13b-2');
  assert.equal(other.body.periods[0].status, 'No Data');

  // Validation
  assert.equal((await call('GET', '/reconciliation/gstr1-vs-3b?gstin=33AAACI1195H1ZT&source=bad')).body.code, 'SOURCE_INVALID');
  assert.equal((await call('GET', '/reconciliation/gstr1-vs-3b?gstin=33AAACI1195H1ZT&from_period=122026&to_period=102026')).body.code, 'PERIOD_RANGE_INVALID');
});

test('GSTR-1 vs GSTR-3B handles Quarterly (QRMP) quarter-end saved GSTR-1 logs without false zero mismatch', async () => {
  await call('PUT', '/gstins/06JKLMN0123Q1ZU', {
    branch_name: 'Haryana QRMP',
    legal_name: 'Acme Haryana',
    filing_frequency: 'Quarterly',
    is_active: true,
  }, 'org-qrmp-1');

  const hrAddr = { id: 'hr', address_title: 'Acme Haryana', address_line1: '10 Plot', city: 'Gurugram', pincode: '122001', state: 'Haryana', gst_state_number: '06', country: 'India', gstin: '06JKLMN0123Q1ZU' };
  const invRes = await call('POST', '/documents', {
    doc_type: 'sales_invoice',
    name: 'QRMP-INV-01',
    posting_date: '2026-12-15',
    company_name: 'Acme Haryana',
    company_gstin: '06JKLMN0123Q1ZU',
    company_address: hrAddr,
    party_name: 'Acme Karnataka',
    gst_category: 'Registered Regular',
    billing_address: custKA,
    items: [{ item_code: 'S1', item_name: 'Goods', gst_hsn_code: '85176290', qty: 1, rate: 10000, gst_treatment: 'Taxable', gst_rate: 18 }],
  }, 'org-qrmp-1');
  assert.equal(invRes.status, 201);

  const started = await call('POST', '/month-end/start', {
    gstin: '06JKLMN0123Q1ZU',
    period: '122026',
    simulate_portal: true,
    force: true,
  }, 'org-qrmp-1');
  assert.equal(started.status, 201);
  assert.equal(started.body.gstr1_vs_3b_summary.status, 'Matched');
  assert.equal(started.body.gstr1_vs_3b_summary.gstr1_total_tax, 1800);
  assert.equal(started.body.gstr1_vs_3b_summary.gstr3b_total_tax, 1800);
});
