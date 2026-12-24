/**
 * Gap #75 (E-Way Bill Register) & Gap #78 (Year-Wise & GSTIN-Wise Tax Roll-Ups) tests.
 * Covers: EWB register joined with gst_e_waybill_log (Active/Expired/Cancelled),
 * multi-GSTIN roll-up across TN & KA branches, multi-FY & monthly roll-ups,
 * fiscal_year parameter on existing reports, and tenant isolation.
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

const call = async (method, path, body, org = 'org-rep-1') => {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', 'x-org': org },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
};

const tn = { city: 'Chennai', state: 'Tamil Nadu', gst_state_number: '33', country: 'India' };
const ka = { city: 'Bengaluru', state: 'Karnataka', gst_state_number: '29', country: 'India' };
const gj = { city: 'Ahmedabad', state: 'Gujarat', gst_state_number: '24', country: 'India' };
const compTN = { id: 'co-tn', address_title: 'Iaaxin TN', address_line1: '12 Anna Salai', pincode: '600002', ...tn, gstin: '33AAACI1195H1ZT' };
const compKA = { id: 'co-ka', address_title: 'Iaaxin KA', address_line1: '5 MG Road', pincode: '560001', ...ka, gstin: '29AAFCA7488L1ZW' };
const buyerGJ = { id: 'b-gj', address_title: 'GJ Buyer', address_line1: '8 CG Road', pincode: '380009', ...gj, gstin: '24AANFA2641L1ZF' };
const supTN = { id: 's-tn', address_title: 'TN Vendor', address_line1: '45 Mount Rd', pincode: '600006', ...tn, gstin: '33AABCU9603R1ZM' };

test('E-Way Bill Register (#75) + GSTIN-wise & Year-wise Roll-ups (#78)', async () => {
  // Register two branches (TN + KA)
  assert.equal((await call('PUT', '/gstins/33AAACI1195H1ZT', { branch_name: 'Chennai HQ', filing_frequency: 'Monthly' })).status, 200);
  assert.equal((await call('PUT', '/gstins/29AAFCA7488L1ZW', { branch_name: 'Bengaluru Branch', filing_frequency: 'Monthly' })).status, 200);

  const inv1 = await call('POST', '/documents', {
    doc_type: 'sales_invoice',
    name: 'RPT-TN-S1',
    posting_date: '2026-11-10',
    company_name: 'Iaaxin TN',
    company_gstin: '33AAACI1195H1ZT',
    company_address: compTN,
    party_name: 'KA Buyer',
    gst_category: 'Registered Regular',
    billing_address: compKA,
    ewaybill: '111000222333',
    transport: { vehicle_no: 'TN09AB1234', distance: 350, transporter_name: 'BlueDart' },
    items: [{ item_code: 'LAP-1', item_name: 'Laptops', gst_hsn_code: '847130', qty: 1, rate: 60000, gst_treatment: 'Taxable', gst_rate: 18 }],
  });
  assert.equal(inv1.status, 201, JSON.stringify(inv1.body));
  await repo.logEWaybill('org-rep-1', {
    e_waybill_number: '111000222333',
    e_waybill_date: '2026-11-10',
    valid_upto: '2026-12-28',
    reference_name: 'RPT-TN-S1',
    with_irn: true,
  });

  // TN Purchase Invoice (FY 2026-27) -> ITC 1800 IGST
  const pur1 = await call('POST', '/documents', {
    doc_type: 'purchase_invoice',
    name: 'RPT-TN-P1',
    bill_no: 'V-101',
    bill_date: '2026-11-12',
    posting_date: '2026-11-12',
    place_of_supply: '33-Tamil Nadu',
    company_name: 'Iaaxin TN',
    company_gstin: '33AAACI1195H1ZT',
    company_address: compTN,
    party_name: 'KA Vendor',
    gst_category: 'Registered Regular',
    billing_address: compKA,
    items: [{ item_code: 'SRV-1', item_name: 'Audit Fee', gst_hsn_code: '998221', qty: 1, rate: 10000, gst_treatment: 'Taxable', gst_rate: 18 }],
  });
  assert.equal(pur1.status, 201, JSON.stringify(pur1.body));

  // KA Sales Invoice (FY 2025-26) + expired EWB log
  const inv2 = await call('POST', '/documents', {
    doc_type: 'sales_invoice',
    name: 'RPT-KA-S1',
    posting_date: '2026-02-15',
    company_name: 'Iaaxin KA',
    company_gstin: '29AAFCA7488L1ZW',
    company_address: compKA,
    party_name: 'TN Buyer',
    gst_category: 'Registered Regular',
    billing_address: compTN,
    ewaybill: '444555666777',
    items: [{ item_code: 'SVC-2', item_name: 'Cloud', gst_hsn_code: '998315', qty: 1, rate: 20000, gst_treatment: 'Taxable', gst_rate: 18 }],
  });
  assert.equal(inv2.status, 201, JSON.stringify(inv2.body));
  await repo.logEWaybill('org-rep-1', {
    e_waybill_number: '444555666777',
    e_waybill_date: '2026-02-15',
    valid_upto: '2026-02-20',
    reference_name: 'RPT-KA-S1',
  });

  // 1. E-Way Bill Register across all GSTINs
  const ewbRes = await call('GET', '/reports/e-waybill-register');
  assert.equal(ewbRes.status, 200);
  assert.equal(ewbRes.body.summary.total, 2);
  assert.equal(ewbRes.body.summary.active, 1);
  assert.equal(ewbRes.body.summary.expired, 1);
  const activeEwb = ewbRes.body.items.find((r) => r.e_waybill_number === '111000222333');
  assert.equal(activeEwb.status, 'Active');
  assert.equal(activeEwb.vehicle_no, 'TN09AB1234');
  assert.equal(activeEwb.with_irn, true);

  // Filter EWB by status & fiscal_year
  const ewb26 = await call('GET', '/reports/e-waybill-register?fiscal_year=2026-27&status=Active');
  assert.equal(ewb26.body.summary.total, 1);
  assert.equal(ewb26.body.items[0].name, 'RPT-TN-S1');

  // 2. GSTIN-wise Roll-up (all branches)
  const gRoll = await call('GET', '/reports/gstin-summary');
  assert.equal(gRoll.status, 200);
  assert.equal(gRoll.body.items.length, 2);
  const tnRow = gRoll.body.items.find((r) => r.gstin === '33AAACI1195H1ZT');
  const kaRow = gRoll.body.items.find((r) => r.gstin === '29AAFCA7488L1ZW');
  assert.equal(tnRow.branch_name, 'Chennai HQ');
  assert.equal(tnRow.sales_taxable, 60000);
  assert.equal(tnRow.output_total_tax, 10800);
  assert.equal(tnRow.itc_total_tax, 1800);
  assert.equal(tnRow.net_tax, 9000);
  assert.equal(kaRow.sales_taxable, 20000);
  assert.equal(kaRow.output_total_tax, 3600);
  assert.equal(gRoll.body.totals.output_total_tax, 14400);
  assert.equal(gRoll.body.totals.net_tax, 12600);

  // 3. Year-wise Roll-up + Monthly group_by
  const yRoll = await call('GET', '/reports/year-summary');
  assert.equal(yRoll.status, 200);
  assert.equal(yRoll.body.items.length, 2);
  assert.equal(yRoll.body.items[0].fiscal_year, '2025-26');
  assert.equal(yRoll.body.items[1].fiscal_year, '2026-27');
  assert.equal(yRoll.body.totals.sales_taxable, 80000);

  const mRoll = await call('GET', '/reports/year-summary?fiscal_year=2026-27&group_by=month');
  assert.equal(mRoll.status, 200);
  assert.equal(mRoll.body.items.length, 1);
  assert.equal(mRoll.body.items[0].month, '2026-11');
  assert.equal(mRoll.body.items[0].period, '112026');
  assert.equal(mRoll.body.items[0].net_tax, 9000);

  // 4. Existing register supports fiscal_year param
  const srFy = await call('GET', '/reports/sales-register?gstin=33AAACI1195H1ZT&fiscal_year=2026-27');
  assert.equal(srFy.status, 200);
  assert.equal(srFy.body.length, 1);

  // 5. Monthly GST Liability Summary (#70 & #6): Output + RCM + Ineligible ITC + Paid Challans + GSTR-3B status
  assert.equal((await call('POST', '/documents', {
    doc_type: 'purchase_invoice',
    name: 'RPT-TN-P2-RCM',
    bill_no: 'V-102',
    bill_date: '2026-11-15',
    posting_date: '2026-11-15',
    place_of_supply: '33-Tamil Nadu',
    is_reverse_charge: true,
    company_name: 'Iaaxin TN',
    company_gstin: '33AAACI1195H1ZT',
    company_address: compTN,
    party_name: 'KA Vendor',
    gst_category: 'Registered Regular',
    billing_address: compKA,
    items: [{ item_code: 'RCM-1', item_name: 'Freight', gst_hsn_code: '996511', qty: 1, rate: 5000, gst_treatment: 'Taxable', gst_rate: 5 }],
  })).status, 201);

  assert.equal((await call('POST', '/documents', {
    doc_type: 'purchase_invoice',
    name: 'RPT-TN-P3-17_5',
    bill_no: 'V-103',
    bill_date: '2026-11-18',
    posting_date: '2026-11-18',
    place_of_supply: '33-Tamil Nadu',
    company_name: 'Iaaxin TN',
    company_gstin: '33AAACI1195H1ZT',
    company_address: compTN,
    party_name: 'KA Vendor',
    gst_category: 'Registered Regular',
    billing_address: compKA,
    items: [{ item_code: 'FOOD-1', item_name: 'Catering', gst_hsn_code: '996331', qty: 1, rate: 4000, gst_treatment: 'Taxable', gst_rate: 5, is_ineligible_for_itc: true }],
  })).status, 201);

  const challan = await call('POST', '/challans', {
    gstin: '33AAACI1195H1ZT',
    period: '112026',
    reason: 'Monthly Payment',
    igst: 4000,
  });
  assert.equal(challan.status, 201);
  assert.equal((await call('POST', `/challans/${challan.body.challan_id}/pay`, { cin: 'HDFC2611200012345' })).status, 200);

  await repo.saveReturn('org-rep-1', {
    return_type: 'GSTR3B',
    gstin: '33AAACI1195H1ZT',
    period: '112026',
    filing_status: 'filed',
    ack_num: 'AA33112026R3TEST',
  });

  const liab = await call('GET', '/reports/monthly-liability?fiscal_year=2026-27');
  assert.equal(liab.status, 200);
  assert.equal(liab.body.items.length, 1);
  const novRow = liab.body.items[0];
  assert.equal(novRow.period, '112026');
  assert.equal(novRow.output_tax, 10800);
  assert.equal(novRow.rcm_liability, 250);
  assert.equal(novRow.gross_liability, 11050);
  assert.equal(novRow.eligible_itc, 2050); // 1800 P1 + 250 RCM P2 (200 blocked 17(5) excluded)
  assert.equal(novRow.net_tax_payable, 9000); // max(0, 10800 - 2050) + 250
  assert.equal(novRow.challan_paid, 4000);
  assert.equal(novRow.balance_due, 5000);
  assert.equal(novRow.gstr3b_status, 'Filed');
  assert.equal(novRow.gstr3b_ack_num, 'AA33112026R3TEST');

  // 6. Input Tax Credit (ITC) Summary Report (#71)
  const itc = await call('GET', '/reports/itc-summary?fiscal_year=2026-27');
  assert.equal(itc.status, 200);
  assert.equal(itc.body.summary.total_purchase_tax, 2250); // 1800 + 250 + 200
  assert.equal(itc.body.summary.eligible_itc, 2050); // 1800 + 250
  assert.equal(itc.body.summary.ineligible_itc, 200); // blocked 17(5)
  assert.equal(itc.body.summary.rcm_itc, 250);
  assert.ok(itc.body.by_classification.some((c) => c.classification === 'All Other ITC'));

  // 7. GST Payable vs Paid Report (#72) — create a pending CPIN + check Settled vs Partially Paid
  assert.equal((await call('POST', '/challans', {
    gstin: '33AAACI1195H1ZT',
    period: '112026',
    reason: 'Monthly Payment',
    igst: 5000,
  })).status, 201);

  const pvp = await call('GET', '/reports/payable-vs-paid?fiscal_year=2026-27');
  assert.equal(pvp.status, 200);
  assert.equal(pvp.body.source, 'books_and_challans');
  assert.equal(pvp.body.items[0].gross_payable, 11050);
  assert.equal(pvp.body.items[0].paid_via_itc, 2050);
  assert.equal(pvp.body.items[0].cash_payable, 9000);
  assert.equal(pvp.body.items[0].cash_paid_challans, 4000);
  assert.equal(pvp.body.items[0].pending_cpin_amount, 5000);
  assert.equal(pvp.body.items[0].balance_due, 5000);
  assert.equal(pvp.body.items[0].payment_status, 'Partially Paid');

  // 8. Return Filing & Compliance Status Report (#77) — generate calendar + open notice -> Red health
  assert.equal((await call('POST', '/calendar/generate', { period: '112026' })).status, 200);
  assert.equal((await call('POST', '/notices', {
    gstin: '33AAACI1195H1ZT',
    notice_type: 'DRC-01',
    reference_no: 'SCN/2026/RPT1',
    due_date: '2026-12-30',
    demand_amount: 11500,
    summary: 'Liability mismatch SCN',
  })).status, 201);

  const comp = await call('GET', '/reports/compliance-status');
  assert.equal(comp.status, 200);
  assert.equal(comp.body.health, 'Red'); // Nov 2026 returns due Dec 11/20 are Overdue on Dec 23
  assert.equal(comp.body.summary.gstins_count, 2);
  assert.equal(comp.body.summary.notices.open, 1);
  assert.equal(comp.body.summary.notices.total_demand, 11500);
  assert.equal(comp.body.summary.returns_filed, 1);
  assert.ok(comp.body.upcoming_deadlines.length >= 2);
  const tnComp = comp.body.gstins.find((g) => g.gstin === '33AAACI1195H1ZT');
  assert.equal(tnComp.health, 'Red');
  assert.equal(tnComp.unpaid_challans, 1);

  // 9. Tenant isolation
  const other = await call('GET', '/reports/gstin-summary', null, 'org-rep-2');
  assert.equal(other.status, 200);
  assert.equal(other.body.items.length, 0);
  const otherLiab = await call('GET', '/reports/monthly-liability', null, 'org-rep-2');
  assert.equal(otherLiab.status, 200);
  assert.equal(otherLiab.body.items.length, 0);
  const otherComp = await call('GET', '/reports/compliance-status', null, 'org-rep-2');
  assert.equal(otherComp.status, 200);
  assert.equal(otherComp.body.health, 'Green');
  assert.equal(otherComp.body.summary.gstins_count, 0);
});
