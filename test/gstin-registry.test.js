/**
 * Phase 1 — GSTIN Registry, Business Profile, and Per-GSTIN Settings.
 * Covers: multi-GSTIN CRUD, auto-derived PAN/state/registration_type, validation (422),
 * secret rejection, tenant isolation, portal refresh, and org -> GSTIN settings inheritance.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { makeRepo } from './helpers/repo.js';
import { createGstRouter } from '../src/service/app.js';
import { EInvoiceApi, EWaybillApi, PROVIDER_TEMPLATE } from '../src/portal/client.js';
import { MemorySessionStore } from '../src/portal/sessionStore.js';
import { startMockNic } from './helpers/mockNic.js';

let nic;
let server;
let base;
const repo = makeRepo();

before(async () => {
  await repo.ready;
  nic = await startMockNic();
  const provider = { ...PROVIDER_TEMPLATE, baseUrl: nic.url };
  const sessions = new MemorySessionStore();
  const portalFor = async () => {
    const cfg = {
      provider,
      credentials: { gstin: '33AAACI1195H1ZT', username: 'nde', password: 'secret' },
      nicPublicKey: nic.publicKeyPem,
      sessionStore: sessions,
      onLog: (l) => repo.logApi(l),
    };
    return { einvoice: new EInvoiceApi(cfg), ewaybill: new EWaybillApi(cfg) };
  };
  const app = express();
  app.use((req, _res, next) => { req.orgId = req.headers['x-org'] || undefined; next(); });
  app.use('/gst/v1', createGstRouter({ repo, portalFor, now: () => new Date('2026-11-25T06:00:00Z') }));
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}/gst/v1`;
});

after(async () => {
  server.close();
  await nic.close();
});

const call = async (method, path, body, org = 'org-reg-1') => {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', 'x-org': org },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
};

test('GSTIN registry: create, auto-derive PAN/state, list, filter active, delete', async () => {
  const tn = await call('PUT', '/gstins/33AAACI1195H1ZT', {
    branch_name: 'Chennai HQ',
    legal_name: 'Iaaxin Tech Labs Pvt Ltd',
    trade_name: 'Iaaxin Tech',
    filing_frequency: 'Monthly',
    e_invoice_applicable: true,
    signatories: [{ name: 'Ashik', designation: 'Director', pan: 'AAACI1195H' }],
    contacts: [{ email: 'gst@iaaxin.example', phone: '9876543210' }],
    settings: { e_waybill_threshold: 100000 },
  });
  assert.equal(tn.status, 200);
  assert.equal(tn.body.pan, 'AAACI1195H');
  assert.equal(tn.body.state_number, '33');
  assert.equal(tn.body.state, 'Tamil Nadu');
  assert.equal(tn.body.registration_type, 'Registered Regular');
  assert.equal(tn.body.effective_settings.enable_e_invoice, true);
  assert.equal(tn.body.effective_settings.e_waybill_threshold, 100000);

  const ka = await call('PUT', '/gstins/29AAFCA7488L1ZW', {
    branch_name: 'Bengaluru Branch',
    filing_frequency: 'Quarterly',
    is_active: false,
  });
  assert.equal(ka.status, 200);
  assert.equal(ka.body.state, 'Karnataka');

  const all = await call('GET', '/gstins');
  assert.equal(all.status, 200);
  assert.deepEqual(all.body.map((x) => x.gstin), ['29AAFCA7488L1ZW', '33AAACI1195H1ZT']);

  const activeOnly = await call('GET', '/gstins?active=true');
  assert.deepEqual(activeOnly.body.map((x) => x.gstin), ['33AAACI1195H1ZT']);

  // Tenant isolation: org-reg-2 cannot see org-reg-1's GSTINs
  assert.equal((await call('GET', '/gstins', null, 'org-reg-2')).body.length, 0);
  assert.equal((await call('GET', '/gstins/33AAACI1195H1ZT', null, 'org-reg-2')).status, 422);

  // Partial update preserves existing fields
  const patched = await call('PUT', '/gstins/33AAACI1195H1ZT', { trade_name: 'Iaaxin Cloud' });
  assert.equal(patched.status, 200);
  assert.equal(patched.body.branch_name, 'Chennai HQ');
  assert.equal(patched.body.trade_name, 'Iaaxin Cloud');
  assert.equal(patched.body.effective_settings.e_waybill_threshold, 100000);

  const del = await call('DELETE', '/gstins/29AAFCA7488L1ZW');
  assert.equal(del.status, 200);
  assert.equal(del.body.deleted, true);
  assert.equal((await call('GET', '/gstins/29AAFCA7488L1ZW')).status, 422);
});

test('GSTIN registry: validation errors and secret rejection', async () => {
  assert.equal((await call('PUT', '/gstins/33AAACI1195H1ZU', {})).body.code, 'GSTIN_CHECK_DIGIT');
  assert.equal((await call('PUT', '/gstins/33AAACI1195H1ZT', { filing_frequency: 'Weekly' })).body.code, 'FILING_FREQUENCY');
  assert.equal((await call('PUT', '/gstins/33AAACI1195H1ZT', { settings: { gsp_secret: 'nope' } })).body.code, 'SECRET_IN_SETTINGS');
  assert.equal((await call('PUT', '/gstins/33AAACI1195H1ZT', { gstin: '29AAFCA7488L1ZW' })).body.code, 'GSTIN_MISMATCH');
});

test('GSTIN registry: per-GSTIN settings inherit org defaults and drive computeTaxes/e-Invoice', async () => {
  await call('PUT', '/settings', { pos_basis: 'Billing Address', enable_e_invoice: false, e_waybill_threshold: 50000 }, 'org-reg-inherit');
  await call('PUT', '/gstins/33AAACI1195H1ZT', {
    branch_name: 'TN',
    e_invoice_applicable: true,
    settings: { pos_basis: 'Shipping Address', e_invoice_applicable_from: '2026-04-01' },
  }, 'org-reg-inherit');

  // GET /settings?gstin=... resolves merged effective settings
  const eff = await call('GET', '/settings?gstin=33AAACI1195H1ZT', null, 'org-reg-inherit');
  assert.equal(eff.status, 200);
  assert.equal(eff.body.pos_basis, 'Shipping Address');
  assert.equal(eff.body.enable_e_invoice, true);
  assert.equal(eff.body.e_waybill_threshold, 50000);

  // Per-GSTIN pos_basis ('Shipping Address') drives Place of Supply in /calculate
  const calc = await call('POST', '/calculate', {
    doc_type: 'sales_invoice',
    name: 'INV-POS-1',
    posting_date: '2026-11-20',
    company_name: 'Iaaxin',
    company_gstin: '33AAACI1195H1ZT',
    company_address: { address_title: 'Iaaxin HQ', address_line1: '12 Anna Salai', city: 'Chennai', pincode: '600002', state: 'Tamil Nadu', gst_state_number: '33', country: 'India', gstin: '33AAACI1195H1ZT' },
    party_name: 'Retail Buyer',
    gst_category: 'Unregistered',
    billing_address: { address_title: 'Buyer Billing', address_line1: '1 MG Rd', city: 'Bengaluru', pincode: '560001', state: 'Karnataka', gst_state_number: '29', country: 'India' },
    shipping_address: { address_title: 'Buyer TN', address_line1: '5 Main Rd', city: 'Karur', pincode: '639001', state: 'Tamil Nadu', gst_state_number: '33', country: 'India' },
    items: [{ item_code: 'SVC', item_name: 'Service', gst_hsn_code: '998315', qty: 1, rate: 1000, gst_treatment: 'Taxable', gst_rate: 18 }],
  }, 'org-reg-inherit');
  assert.equal(calc.status, 200);
  assert.equal(calc.body.place_of_supply, '33-Tamil Nadu');
  assert.equal(calc.body.is_inter_state, false);

  // Per-GSTIN e_invoice_applicable enables e-Invoice payload even when org enable_e_invoice is false
  const savedDoc = await call('POST', '/documents', {
    doc_type: 'sales_invoice',
    name: 'NDE/26-27/0101',
    posting_date: '2026-11-20',
    company_name: 'Iaaxin',
    company_gstin: '33AAACI1195H1ZT',
    company_address: { address_title: 'Iaaxin HQ', address_line1: '12 Anna Salai', city: 'Chennai', pincode: '600002', state: 'Tamil Nadu', gst_state_number: '33', country: 'India', gstin: '33AAACI1195H1ZT' },
    party_name: 'Acme',
    gst_category: 'Registered Regular',
    billing_address: { address_title: 'Acme Billing', address_line1: '1 MG Rd', city: 'Bengaluru', pincode: '560001', state: 'Karnataka', gst_state_number: '29', country: 'India', gstin: '29AAFCA7488L1ZW' },
    items: [{ item_code: 'SVC', item_name: 'Service', gst_hsn_code: '998315', qty: 1, rate: 1000, gst_treatment: 'Taxable', gst_rate: 18 }],
  }, 'org-reg-inherit');
  assert.equal(savedDoc.status, 201);
  const preview = await call('GET', `/documents/sales_invoice/${encodeURIComponent('NDE/26-27/0101')}/e-invoice/payload`, null, 'org-reg-inherit');
  assert.equal(preview.status, 200);
  assert.equal(preview.body.SellerDtls.Gstin, '33AAACI1195H1ZT');
});

test('GSTIN registry: refresh from portal updates legal/trade name, status, and portal address', async () => {
  await call('PUT', '/gstins/29AAFCA7488L1ZW', { branch_name: 'BLR Office', addresses: [{ address_line1: 'Custom Warehouse', city: 'Mysuru' }] }, 'org-reg-refresh');
  const refreshed = await call('POST', '/gstins/29AAFCA7488L1ZW/refresh', null, 'org-reg-refresh');
  assert.equal(refreshed.status, 200);
  assert.equal(refreshed.body.legal_name, 'ACME KARNATAKA PRIVATE LIMITED');
  assert.equal(refreshed.body.portal_status, 'Active');
  assert.equal(refreshed.body.branch_name, 'BLR Office');
  assert.equal(refreshed.body.addresses.length, 2);
  assert.equal(refreshed.body.addresses[0].source, 'portal');
  assert.equal(refreshed.body.addresses[0].city, 'Bengaluru');
});

test('GSTIN registry: filing_frequency Quarterly drives GSTR-1 QRMP without explicit query param', async () => {
  await call('PUT', '/gstins/33AAACI1195H1ZT', { branch_name: 'Chennai QRMP', filing_frequency: 'Quarterly' }, 'org-reg-qrmp');
  // Post a B2CS invoice in month 1 of Q3 (Oct 2026); IFF month excludes B2CS and includes only B2B
  await call('POST', '/documents', {
    doc_type: 'sales_invoice',
    name: 'QRMP-B2CS-1',
    posting_date: '2026-10-15',
    company_name: 'Iaaxin',
    company_gstin: '33AAACI1195H1ZT',
    company_address: { address_title: 'Iaaxin HQ', address_line1: '12 Anna Salai', city: 'Chennai', pincode: '600002', state: 'Tamil Nadu', gst_state_number: '33', country: 'India', gstin: '33AAACI1195H1ZT' },
    party_name: 'Walkin',
    gst_category: 'Unregistered',
    billing_address: { address_title: 'Walkin', address_line1: '5 Main Rd', city: 'Karur', pincode: '639001', state: 'Tamil Nadu', gst_state_number: '33', country: 'India' },
    items: [{ item_code: 'SVC', item_name: 'Service', gst_hsn_code: '998315', qty: 1, rate: 500, gst_treatment: 'Taxable', gst_rate: 18 }],
  }, 'org-reg-qrmp');
  const iff = await call('GET', '/returns/gstr1?gstin=33AAACI1195H1ZT&period=102026&format=json', null, 'org-reg-qrmp');
  assert.equal(iff.status, 200);
  assert.equal(iff.body.b2cs, undefined, 'IFF month uses Quarterly preference from GSTIN registry');
});
