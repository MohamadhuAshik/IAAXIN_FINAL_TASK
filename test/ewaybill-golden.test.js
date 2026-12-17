/**
 * Golden tests against upstream data/test_e_waybill.json request payloads.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { computeTaxes } from '../src/tax/engine.js';
import { buildEWaybillPayload, EWaybillData } from '../src/ewaybill/payload.js';
import { withDefaults } from '../src/settings.js';

const G = createRequire(import.meta.url)('./upstream-test_e_waybill.json');
const SETTINGS = withDefaults({ sandbox_mode: true });
const OPTS = { today: new Date('2026-11-25'), inTest: true };
const norm = (x) => JSON.parse(JSON.stringify(x));

const gj = { city: 'Test City', pincode: '380015', state: 'Gujarat', gst_state_number: '24', country: 'India' };
const company = { id: 'company-billing', address_title: '_Test Indian Registered Company', address_line1: 'Test Address - 1', ...gj, gstin: '24AAQCA8719H1ZC' };
const customer = { id: 'customer-billing', address_title: '_Test Registered Customer', address_line1: 'Test Address - 3', ...gj, gstin: '24AANFA2641L1ZF' };
const regSupplier = { id: 'supplier-billing', address_title: '_Test Registered Supplier', address_line1: 'Test Address - 7', ...gj, gstin: '24AABCR6898M1ZN' };
const urpSupplier = { id: 'urp-supplier-billing', address_title: '_Test Unregistered Supplier', address_line1: 'Test Address - 10', ...gj, gstin: null };
const goods = { item_code: '_Test Trading Goods 1', item_name: '_Test Trading Goods 1', gst_hsn_code: '61149090', uom: 'Nos', gst_treatment: 'Taxable' };
const transporter = { mode_of_transport: 'Road', vehicle_no: 'GJ07DL9009', distance: 10, transporter_name: 'Test Transporter Without GST ID' };

const sales = (over) => ({
  doc_type: 'sales_invoice', name: 'SINV-0001', company_name: '_Test Indian Registered Company', company_gstin: '24AAQCA8719H1ZC',
  company_address: company, party_name: '_Test Registered Customer', gst_category: 'Registered Regular', billing_address: customer, ...over,
});
const purchase = (over) => ({
  doc_type: 'purchase_invoice', name: 'PINV-0001', bill_no: 'BILL-0001', company_name: '_Test Indian Registered Company', company_gstin: '24AAQCA8719H1ZC',
  company_address: company, party_name: '_Test Registered Supplier', gst_category: 'Registered Regular', billing_address: regSupplier, ...over,
});
const run = async (doc) => buildEWaybillPayload(await computeTaxes(doc), SETTINGS, OPTS);

test('goods_item_with_ewaybill', async () => {
  const got = await run(sales({ posting_date: '2022-10-05', items: [{ ...goods, qty: 1, rate: 100, gst_rate: 18 }], transport: transporter }));
  assert.deepEqual(norm(got), norm(G.goods_item_with_ewaybill.request_data));
});

test('goods_with_taxes (round off goes to otherValue; same PIN => distance 1)', async () => {
  const got = await run(sales({
    posting_date: '2024-01-11', items: [{ ...goods, qty: 1, rate: 7.6, gst_rate: 12 }, { ...goods, qty: 1, rate: 7.6, gst_rate: 12 }],
    transport: { mode_of_transport: 'Road', vehicle_no: 'GJ05DL9009', distance: 0 },
  }));
  assert.deepEqual(norm(got), norm(G.goods_with_taxes.request_data));
});

test('credit_note (sales return: inward, CHL, parties swapped)', async () => {
  const got = await run(sales({
    posting_date: '2023-05-22', is_return: true, return_against: { name: 'SINV-0000', posting_date: '2023-05-20' },
    items: [{ ...goods, qty: -1, rate: 7.6, gst_rate: 12 }, { ...goods, qty: -1, rate: 7.6, gst_rate: 12 }],
    transport: { mode_of_transport: 'Road', vehicle_no: 'GJ05DL9009', distance: 0 },
  }));
  assert.deepEqual(norm(got), norm(G.credit_note.request_data));
});

test('non_taxable_goods_item (bill of supply)', async () => {
  const got = await run(sales({
    posting_date: '2024-02-25',
    items: [{ item_code: '_Test Nil Rated Item', item_name: '_Test Nil Rated Item', gst_hsn_code: '61149090', uom: 'Nos', gst_treatment: 'Nil-Rated', qty: 1, rate: 100 }],
    transport: { ...transporter, vehicle_no: 'GJ06AA1123' },
  }));
  assert.deepEqual(norm(got), norm(G.non_taxable_goods_item.request_data));
});

test('pi_data_for_registered_supplier', async () => {
  const got = await run(purchase({ posting_date: '2023-08-08', items: [{ ...goods, qty: 1000, rate: 100, gst_rate: 18 }], transport: { mode_of_transport: 'Road', vehicle_no: 'GJ05DL9009', distance: 10 } }));
  assert.deepEqual(norm(got), norm(G.pi_data_for_registered_supplier.request_data));
});

test('pi_data_for_unregistered_supplier (reverse charge: no tax in e-Waybill)', async () => {
  const got = await run(purchase({
    posting_date: '2023-08-08', party_name: '_Test Unregistered Supplier', gst_category: 'Unregistered', billing_address: urpSupplier, bill_no: null,
    is_reverse_charge: true, items: [{ ...goods, qty: 1000, rate: 100, gst_rate: 18 }], transport: { mode_of_transport: 'Road', vehicle_no: 'GJ05DL9009', distance: 10 },
  }));
  assert.deepEqual(norm(got), norm(G.pi_data_for_unregistered_supplier.request_data));
});

test('purchase_return_for_registered_supplier', async () => {
  const got = await run(purchase({
    posting_date: '2023-08-08', is_return: true, return_against: { name: 'PINV-0000', posting_date: '2023-08-01' },
    items: [{ ...goods, qty: -1000, rate: 100, gst_rate: 18 }], transport: { mode_of_transport: 'Road', vehicle_no: 'GJ05DL9009', distance: 10 },
  }));
  assert.deepEqual(norm(got), norm(G.purchase_return_for_registered_supplier.request_data));
});

test('dn_with_different_gstin (delivery note for job work, sub supply type 4)', async () => {
  const got = await run(sales({
    doc_type: 'delivery_note', name: 'DN-0001', posting_date: '2023-08-07', sub_supply_type: 4,
    items: [{ ...goods, qty: 1000, rate: 100, gst_rate: 0 }], transport: { mode_of_transport: 'Road', vehicle_no: 'GJ07DL9009', distance: 100 },
  }));
  assert.deepEqual(norm(got), norm(G.dn_with_different_gstin.request_data));
});

test('overseas_customer_domestic_shipping (Bill To - Ship To with ship-to GSTIN)', async () => {
  const foreign = { id: 'foreign-billing', address_title: '_Test Foreign Customer-1', address_line1: 'Test Address - 12', city: 'Test City', pincode: '10001', country: 'United States', country_code: 'US' };
  const ship = { id: 'foreign-shipping', address_title: '_Test Foreign Customer-1', address_line1: 'Test Address - 13', ...gj, gstin: '24AANFA2641L1ZF' };
  const got = await run(sales({
    posting_date: '2026-01-09', party_name: '_Test Foreign Customer-1', gst_category: 'Overseas', billing_address: foreign, shipping_address: ship,
    items: [{ ...goods, qty: 1, rate: 100, gst_rate: 18 }], transport: transporter,
  }));
  assert.deepEqual(norm(got), norm(G.overseas_customer_domestic_shipping.request_data));
});

test('update_vehicle_info, update_transporter, extend_validity, cancel_e_waybill', async () => {
  const doc = await computeTaxes(sales({
    posting_date: '2024-01-11', ewaybill: '301002999920', items: [{ ...goods, qty: 1, rate: 100, gst_rate: 18 }],
    transport: { mode_of_transport: 'Road', vehicle_no: 'GJ07DL9001', distance: 10 },
  }));
  const now = new Date('2024-01-11T10:00:00Z');
  const upd = new EWaybillData(doc, SETTINGS, OPTS).getUpdateVehicleData(
    { place_of_change: 'Test City', state: 'Gujarat', reason: 'Others', remark: 'Vehicle Info added' }, { now });
  assert.deepEqual(norm(upd), norm(G.update_vehicle_info.request_data));

  const tr = new EWaybillData(doc, SETTINGS, OPTS).getUpdateTransporterData({ gst_transporter_id: '05AAACG2140A1ZL' }, { now });
  assert.deepEqual(norm(tr), norm(G.update_transporter.request_data));

  const doc2 = await computeTaxes(sales({
    posting_date: '2024-01-11', ewaybill: '301002999920', items: [{ ...goods, qty: 1, rate: 100, gst_rate: 18 }],
    transport: { mode_of_transport: 'Road', vehicle_no: 'GJ07DL9009', distance: 10 },
  }));
  const ext = new EWaybillData(doc2, SETTINGS, OPTS).getExtendValidityData({
    current_place: 'Test', current_state: 'Gujarat', current_pincode: '391510', remaining_distance: 5,
    consignment_status: 'In Movement', reason: 'Natural Calamity',
  }, { validUpto: '2024-01-11T12:00:00Z', now });
  assert.deepEqual(norm(ext), norm(G.extend_validity.request_data));

  const c = new EWaybillData(doc, SETTINGS, OPTS).getDataForCancellation({ reason: 'Data Entry Mistake', remark: 'For Test' });
  assert.deepEqual(c, G.cancel_e_waybill.request_data);
});
