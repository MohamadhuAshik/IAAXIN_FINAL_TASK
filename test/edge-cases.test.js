/**
 * Paths not reached by the golden tests: upstream's own unit-test expectations for cess,
 * nil/exempt e-Invoice treatments and HSN grouping (copied from utils/test_e_invoice.py and
 * test_e_waybill.py), plus hand-checked tax-engine cases and every validation error.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeTaxes } from '../src/tax/engine.js';
import { buildEInvoicePayload, EInvoiceData } from '../src/einvoice/payload.js';
import { buildEWaybillPayload, EWaybillData } from '../src/ewaybill/payload.js';
import { withDefaults } from '../src/settings.js';

const OPTS = { today: new Date('2026-11-25'), inTest: true };
const EINV = (o = {}) => withDefaults({ enable_e_invoice: true, e_invoice_applicable_from: '2021-01-01', sandbox_mode: true, ...o });
const EWB = withDefaults({ sandbox_mode: true });
const gj = { city: 'Test City', pincode: '380015', state: 'Gujarat', gst_state_number: '24', country: 'India' };
const company = { id: 'co', address_title: '_Test Indian Registered Company', address_line1: 'Test Address - 1', ...gj, gstin: '24AAQCA8719H1ZC' };
const customer = { id: 'cu', address_title: '_Test Registered Customer', address_line1: 'Test Address - 3', ...gj, gstin: '24AANFA2641L1ZF' };
const goods = { item_code: '_Test Trading Goods 1', item_name: '_Test Trading Goods 1', gst_hsn_code: '61149090', uom: 'Nos', gst_treatment: 'Taxable' };
const nil = { item_code: '_Test Nil Rated Item', item_name: '_Test Nil Rated Item', gst_hsn_code: '61149090', uom: 'Nos', gst_treatment: 'Nil-Rated', qty: 1, rate: 100 };
const sales = (over) => ({ doc_type: 'sales_invoice', name: 'SINV-1', posting_date: '2024-01-10', company_name: '_Test Indian Registered Company', company_gstin: '24AAQCA8719H1ZC', company_address: company, party_name: '_Test Registered Customer', gst_category: 'Registered Regular', billing_address: customer, ...over });
const einv = async (doc, s = EINV()) => buildEInvoicePayload(await computeTaxes(doc), s, OPTS);
const code = (c) => (e) => { assert.equal(e.code, c); return true; };

// ---------------- upstream test_e_invoice.py expectations ----------------
test('cess ad valorem + non-advol, progressive rounding (test_progressive_item_tax_amount)', async () => {
  const p = await einv(sales({ items: [1, 2].map(() => ({ ...goods, qty: 1, rate: 7.6, gst_rate: 12, cess_rate: 3, cess_non_advol_rate: 0.2 })) }));
  const pick = (r) => ({ CgstAmt: r.CgstAmt, SgstAmt: r.SgstAmt, CesRt: r.CesRt, CesAmt: r.CesAmt, CesNonAdvlAmt: r.CesNonAdvlAmt, TotItemVal: r.TotItemVal, GstRt: r.GstRt });
  assert.deepEqual(p.ItemList.map(pick), [
    { CgstAmt: 0.46, SgstAmt: 0.46, CesRt: 3, CesAmt: 0.23, CesNonAdvlAmt: 0.2, TotItemVal: 8.95, GstRt: 12 },
    { CgstAmt: 0.45, SgstAmt: 0.45, CesRt: 3, CesAmt: 0.23, CesNonAdvlAmt: 0.2, TotItemVal: 8.93, GstRt: 12 },
  ]);
  assert.equal(p.ValDtls.CgstVal, 0.91);
  assert.equal(p.ValDtls.CesVal, 0.86);
});

test('nil-only invoice with "Generate with Other Charges"', async () => {
  const p = await einv(sales({ items: [nil] }), EINV({ nil_exempt_e_invoice_treatment: 'Generate with Other Charges' }));
  const [it] = p.ItemList;
  assert.deepEqual([it.AssAmt, it.TotAmt, it.UnitPrice, it.OthChrg, it.TotItemVal], [0, 0, 0, 100, 100]);
  assert.deepEqual([p.ValDtls.AssVal, p.ValDtls.OthChrg, p.ValDtls.TotInvVal], [0, 0, 100]);
});

test('nil-only invoice with "Generate with Taxable Values"', async () => {
  const p = await einv(sales({ items: [nil] }), EINV({ nil_exempt_e_invoice_treatment: 'Generate with Taxable Values' }));
  const [it] = p.ItemList;
  assert.deepEqual([it.AssAmt, it.TotAmt, it.UnitPrice, it.OthChrg, it.TotItemVal], [100, 100, 100, 0, 100]);
  assert.deepEqual([p.ValDtls.AssVal, p.ValDtls.OthChrg, p.ValDtls.TotInvVal], [100, 0, 100]);
});

test('nil-only invoice with "Do Not Generate" is refused; mixed invoice still generates', async () => {
  await assert.rejects(einv(sales({ items: [nil] })), code('EINV_NON_TAXABLE'));
  const p = await einv(sales({ items: [nil, { ...goods, qty: 1, rate: 10, gst_rate: 12 }] }));
  const n = p.ItemList.find((i) => i.GstRt === 0); const t = p.ItemList.find((i) => i.GstRt === 12);
  assert.deepEqual([n.AssAmt, n.OthChrg, n.TotItemVal], [0, 100, 100]);
  assert.deepEqual([t.AssAmt, t.OthChrg, t.TotItemVal], [10, 0, 11.2]);
  assert.equal(p.ValDtls.AssVal, 10);
});

test('mixed invoice with "Generate with Other Charges" (TotInvVal 111) and with taxable values (10.04)', async () => {
  const p = await einv(sales({ items: [nil, { ...goods, qty: 1, rate: 10, gst_rate: 12 }] }), EINV({ nil_exempt_e_invoice_treatment: 'Generate with Other Charges' }));
  assert.deepEqual([p.ValDtls.AssVal, p.ValDtls.OthChrg, p.ValDtls.TotInvVal], [10, 0, 111]);
  const q = await einv(sales({ items: [nil, { ...goods, qty: 1, rate: 10.04, gst_rate: 12 }] }), EINV({ nil_exempt_e_invoice_treatment: 'Generate with Taxable Values' }));
  const n = q.ItemList.find((i) => i.GstRt === 0);
  assert.deepEqual([n.AssAmt, n.TotAmt, n.UnitPrice, n.IgstAmt, n.CgstAmt, n.SgstAmt, n.OthChrg, n.TotItemVal], [100, 100, 100, 0, 0, 0, 0, 100]);
});

// ---------------- tax engine, hand-checked ----------------
test('trade discount reduces taxable value pro rata; last line takes the remainder', async () => {
  const d = await computeTaxes(sales({ additional_discount: { amount: 100 }, items: [{ ...goods, qty: 1, rate: 600, gst_rate: 18 }, { ...goods, qty: 1, rate: 400, gst_rate: 18 }] }));
  assert.deepEqual(d.items.map((i) => i.taxable_value), [540, 360]);
  assert.deepEqual([d.taxes.cgst, d.taxes.sgst, d.base_grand_total], [81, 81, 1062]);
});

test('cash / non-trade discount is after tax: shows in ValDtls.Discount', async () => {
  const d = await computeTaxes(sales({ additional_discount: { amount: 100, is_cash_or_non_trade_discount: true }, items: [{ ...goods, qty: 1, rate: 1000, gst_rate: 18 }] }));
  assert.deepEqual([d.base_net_total, d.base_total_taxes_and_charges, d.base_grand_total], [1000, 180, 1080]);
  const p = buildEInvoicePayload(d, EINV(), OPTS);
  assert.deepEqual([p.ValDtls.AssVal, p.ValDtls.Discount, p.ValDtls.TotInvVal], [1000, 100, 1080]);
});

test('tax-inclusive price, line discount, per-unit cess, rounding to rupee', async () => {
  const d = await computeTaxes(sales({ items: [
    { ...goods, qty: 2, rate: 118, gst_rate: 18, price_includes_tax: true },                 // 236 incl -> 200 + 36
    { ...goods, qty: 10, rate: 50, discount_amount: 25, gst_rate: 12 },                      // 475 taxable
    { ...goods, qty: 10, rate: 100, gst_rate: 28, cess_rate: 12, cess_non_advol_rate: 5 },  // cess 120 + 50
  ] }));
  assert.deepEqual(d.items.map((i) => Number(i.taxable_value.toFixed(6))), [200, 475, 1000]);
  assert.equal(d.taxes.cess, 120); assert.equal(d.taxes.cess_non_advol, 50);
  assert.equal(d.base_grand_total, 200 + 36 + 475 + 57 + 1000 + 280 + 170);
  assert.equal(d.base_rounded_total, 2218); assert.equal(d.base_rounding_adjustment, 0);
});

test('SEZ: IGST even within the state when with payment; no tax under LUT', async () => {
  const sez = { ...customer, gst_category: 'SEZ' };
  const wp = await computeTaxes(sales({ gst_category: 'SEZ', billing_address: sez, is_export_with_gst: true, items: [{ ...goods, qty: 1, rate: 100, gst_rate: 18, gst_treatment: 'Zero-Rated' }] }));
  assert.deepEqual([wp.is_inter_state, wp.taxes.igst, wp.taxes.cgst], [true, 18, 0]);
  const wop = await computeTaxes(sales({ gst_category: 'SEZ', billing_address: sez, items: [{ ...goods, qty: 1, rate: 100, gst_rate: 18, gst_treatment: 'Zero-Rated' }] }));
  assert.deepEqual([wop.taxes.igst, wop.base_grand_total], [0, 100]);
  const p = buildEInvoicePayload(wop, EINV(), OPTS);
  assert.equal(p.TranDtls.SupTyp, 'SEZWOP');
});

test('sales under reverse charge: tax shown, not part of invoice value', async () => {
  const d = await computeTaxes(sales({ is_reverse_charge: true, items: [{ ...goods, qty: 1, rate: 1000, gst_rate: 18 }] }));
  assert.deepEqual([d.taxes.cgst, d.base_grand_total], [90, 1000]);
  const p = buildEInvoicePayload(d, EINV(), OPTS);
  assert.equal(p.TranDtls.RegRev, 'Y'); assert.equal(p.ValDtls.TotInvVal, 1000); assert.equal(p.ItemList[0].TotItemVal, 1000);
});

test('purchase ITC fields: import of goods / services, reverse charge, PoS-restricted, 17(5)', async () => {
  const sup = { id: 's', address_title: 'Foreign Co', address_line1: 'X', city: 'NY', pincode: '10001', country: 'United States', country_code: 'US' };
  const p = (over) => computeTaxes({ doc_type: 'purchase_invoice', name: 'P', bill_no: 'B', posting_date: '2026-11-10', company_name: 'C', company_gstin: '24AAQCA8719H1ZC', company_address: company, party_name: 'S', ...over });
  assert.equal((await p({ gst_category: 'Overseas', billing_address: sup, items: [{ ...goods, qty: 1, rate: 1, gst_rate: 18 }] })).itc_classification, 'Import Of Goods');
  assert.equal((await p({ gst_category: 'Overseas', billing_address: sup, items: [{ ...goods, gst_hsn_code: '998314', qty: 1, rate: 1, gst_rate: 18 }] })).itc_classification, 'Import Of Service');
  assert.equal((await p({ gst_category: 'Unregistered', billing_address: { ...customer, gstin: null }, is_reverse_charge: true, items: [{ ...goods, qty: 1, rate: 1, gst_rate: 18 }] })).itc_classification, 'ITC on Reverse Charge');
  const pos = await p({ gst_category: 'Registered Regular', billing_address: customer, place_of_supply: '29-Karnataka', items: [{ ...goods, qty: 1, rate: 1, gst_rate: 18 }] });
  assert.equal(pos.ineligibility_reason, 'ITC restricted due to PoS rules');
  const blocked = await p({ gst_category: 'Registered Regular', billing_address: customer, items: [{ ...goods, qty: 1, rate: 1, gst_rate: 18, is_ineligible_for_itc: true }] });
  assert.deepEqual([blocked.itc_classification, blocked.ineligibility_reason], ['All Other ITC', 'Ineligible As Per Section 17(5)']);
});

// ---------------- e-Invoice extras and validations ----------------
test('group same items, batch details, barcode', async () => {
  const p = await einv(sales({ group_same_items: true, items: [
    { ...goods, qty: 1, rate: 100, gst_rate: 18, batch_no: 'B-01', batch_expiry_date: '2027-03-31', barcode: '8901234567890' },
    { ...goods, qty: 2, rate: 100, gst_rate: 18 },
  ] }));
  assert.equal(p.ItemList.length, 1);
  assert.deepEqual([p.ItemList[0].Qty, p.ItemList[0].AssAmt, p.ItemList[0].Barcde], [3, 300, '8901234567890']);
  assert.deepEqual(p.ItemList[0].BchDtls, { Nm: 'B-01', ExpDt: '31/03/2027' });
  await assert.rejects(einv(sales({ group_same_items: true, items: [{ ...goods, qty: 1, rate: 1, gst_rate: 18 }, { ...goods, gst_hsn_code: '61149091', qty: 1, rate: 1, gst_rate: 18 }] })), code('GROUP_ITEMS_MISMATCH'));
});

test('e-Invoice validation errors carry stable codes', async () => {
  const one = [{ ...goods, qty: 1, rate: 100, gst_rate: 18 }];
  await assert.rejects(einv(sales({ posting_date: '2027-01-01', items: one })), code('POSTING_DATE_FUTURE'));
  await assert.rejects(einv(sales({ name: 'INV 0001', items: one })), code('INVOICE_NUMBER_INVALID'));
  await assert.rejects(einv(sales({ docstatus: 2, items: one })), code('DOC_CANCELLED'));
  await assert.rejects(einv(sales({ items: [{ ...goods, gst_hsn_code: '61149', qty: 1, rate: 1, gst_rate: 18 }] })), code('HSN_INVALID'));
  await assert.rejects(einv(sales({ items: [{ ...goods, qty: 1, rate: 1, gst_rate: 7 }] })), code('GST_RATE_NOT_PERMITTED'));
  await assert.rejects(einv(sales({ items: Array.from({ length: 1001 }, () => ({ ...goods, qty: 1, rate: 1, gst_rate: 18 })) })), code('ITEM_LIMIT'));
  await assert.rejects(einv(sales({ posting_date: '2020-12-31', items: one })), code('EINV_BEFORE_APPLICABLE_DATE'));
  await assert.rejects(einv(sales({ items: one }), EINV({ enable_e_invoice: false })), code('EINV_DISABLED'));
  await assert.rejects(einv(sales({ irn: 'x', items: one })), code('EINV_ALREADY_GENERATED'));
  await assert.rejects(einv(sales({ transport: { lr_no: 'LR1', lr_date: '2024-01-01', mode_of_transport: 'Rail' }, items: one })), code('POSTING_AFTER_LR'));
  const noCity = { ...customer, city: '' };
  await assert.rejects(einv(sales({ billing_address: noCity, items: one })), code('ADDRESS_MISSING_FIELD'));
  await assert.rejects(einv(sales({ billing_address: { ...customer, address_title: '##' }, items: one })), code('INVALID_GST_UPLOAD_DATA'));
});

// ---------------- e-Waybill: upstream test_get_all_item_details + validations ----------------
test('more than 250 lines are grouped by HSN/UOM/rate (upstream expectation)', async () => {
  const d = await computeTaxes(sales({ items: Array.from({ length: 251 }, () => ({ ...goods, qty: 1, rate: 100, gst_rate: 18 })), transport: { mode_of_transport: 'Road', vehicle_no: 'GJ07DL9009', distance: 10 } }));
  const items = new EWaybillData(d, EWB, OPTS).getAllItemDetails();
  assert.deepEqual(JSON.parse(JSON.stringify(items)), [{ hsn_code: '61149090', uom: 'NOS', item_name: '', cgst_rate: 9, sgst_rate: 9, igst_rate: 0, cess_rate: 0, cess_non_advol_rate: 0, item_no: 1, qty: 251, taxable_amount: 25100, non_taxable_amount: 0 }]);
  const many = await computeTaxes(sales({ items: Array.from({ length: 260 }, (_, i) => ({ ...goods, gst_hsn_code: String(61000000 + i), qty: 1, rate: 1, gst_rate: 18 })) }));
  assert.throws(() => new EWaybillData(many, EWB, OPTS).getAllItemDetails(), code('EWB_HSN_LIMIT'));
});

test('transporter only (no mode/vehicle): Part-A e-Waybill with transporter ID', async () => {
  const p = buildEWaybillPayload(await computeTaxes(sales({ items: [{ ...goods, qty: 1, rate: 100, gst_rate: 18 }], transport: { gst_transporter_id: '05AAACG2140A1ZL', transporter_name: 'Test Transporter', distance: 10 } })), EWB, OPTS);
  assert.equal(p.transporterId, '05AAACG2140A1ZL');
  assert.equal(p.transporterName, 'Test Transporter');
  assert.equal(p.transMode, undefined); assert.equal(p.vehicleNo, undefined);
});

test('e-Waybill validation errors (upstream test_validate_applicability and friends)', async () => {
  const one = [{ ...goods, qty: 1, rate: 100, gst_rate: 18 }];
  const road = { mode_of_transport: 'Road', vehicle_no: 'GJ07DL9009', distance: 10 };
  const build = async (over, s = EWB) => buildEWaybillPayload(await computeTaxes(sales({ items: one, transport: road, ...over })), s, OPTS);
  await assert.rejects(build({ items: [{ ...goods, gst_hsn_code: '998314', qty: 1, rate: 1, gst_rate: 18 }] }), code('EWB_ALL_SERVICES'));
  await assert.rejects(build({ transport: {} }), code('TRANSPORT_DETAILS'));
  await assert.rejects(build({ transport: { mode_of_transport: 'Road' } }), code('TRANSPORT_DETAILS'));
  await assert.rejects(build({ transport: { mode_of_transport: 'Rail' } }), code('TRANSPORT_DETAILS'));
  await assert.rejects(build({ billing_address: { ...customer, gstin: '24AAQCA8719H1ZC' } }), code('EWB_SAME_GSTIN'));
  await assert.rejects(build({ ewaybill: '391009149369' }), code('EWB_ALREADY_GENERATED'));
  await assert.rejects(build({ transport: { ...road, distance: 150 } }), code('EWB_DISTANCE_SAME_PIN'));
  await assert.rejects(build({}, withDefaults({ enable_e_waybill: false })), code('EWB_DISABLED'));
  await assert.rejects(build({ billing_address: null }), code('MANDATORY'));
  await assert.rejects(async () => buildEWaybillPayload(await computeTaxes({ ...sales({ items: one, transport: road }), doc_type: 'purchase_invoice', bill_no: null }), EWB, OPTS), code('MANDATORY'));

  const doc = await computeTaxes(sales({ items: one, transport: road, ewaybill: '391009149369' }));
  const e = () => new EWaybillData(doc, EWB, OPTS);
  const now = new Date('2026-11-25T10:00:00Z');
  assert.throws(() => e().getUpdateVehicleData({ state: 'Gujarat', reason: 'Others' }, { validUpto: '2026-11-24T00:00:00Z', now }), code('EWB_EXPIRED'));
  assert.throws(() => e().getDataForCancellation({ reason: 'Duplicate' }, { createdOn: '2026-11-23T00:00:00Z', now }), code('EWB_CANCEL_WINDOW'));
  assert.throws(() => e().getExtendValidityData({ remaining_distance: 5 }, { validUpto: '2026-11-26T10:00:00Z', now }), code('EWB_EXTEND_WINDOW'));
  const near = { validUpto: '2026-11-25T12:00:00Z', now };
  assert.throws(() => e().getExtendValidityData({ consignment_status: 'In Movement', remaining_distance: null }, near), code('EWB_DISTANCE'));
  assert.throws(() => e().getExtendValidityData({ consignment_status: 'In Movement', remaining_distance: 15 }, near), code('EWB_DISTANCE'));
  assert.throws(() => e().getExtendValidityData({ consignment_status: 'In Transit', remaining_distance: 5 }, near), code('EWB_TRANSIT_TYPE'));
  const transit = e().getExtendValidityData({ consignment_status: 'In Transit', transit_type: 'Warehouse', remaining_distance: 5, current_place: 'Surat', current_state: 'Gujarat', current_pincode: '395003', reason: 'Transshipment', address_line1: 'Godown 4' }, near);
  assert.deepEqual([transit.consignmentStatus, transit.transitType, transit.transMode, transit.extnRsnCode, transit.addressLine1], ['T', 'W', 'In Transit', 4, 'Godown 4']);
  const withTransporter = await computeTaxes(sales({ items: one, ewaybill: '391009149369', transport: { ...road, gst_transporter_id: '05AAACG2140A1ZL' } }));
  assert.throws(() => new EWaybillData(withTransporter, EWB, OPTS).getExtendValidityData({ remaining_distance: 5 }, near), code('EWB_EXTEND_TRANSPORTER'));
  assert.throws(() => new EWaybillData({ ...doc, ewaybill: null }, EWB, OPTS).getDataForCancellation({ reason: 'Duplicate' }), code('EWB_NOT_FOUND'));
});

test('e-Waybill against an IRN (generate by IRN payload)', async () => {
  const d = await computeTaxes(sales({ irn: 'a'.repeat(64), items: [{ ...goods, qty: 1, rate: 100, gst_rate: 18 }], transport: { mode_of_transport: 'Road', vehicle_no: 'GJ07DL9009', distance: 20, lr_no: 'LR-7', lr_date: '2024-01-11' } }));
  const p = new EWaybillData(d, EWB, OPTS).getData({ withIrn: true });
  assert.deepEqual(p, { Irn: 'a'.repeat(64), Distance: 20, TransMode: '1', TransDocDt: '11/01/2024', TransDocNo: 'LR-7', VehNo: 'GJ07DL9009', VehType: 'R' });
});
