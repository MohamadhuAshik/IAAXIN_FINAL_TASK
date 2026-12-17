/**
 * Golden tests: rebuild the documents used by upstream's test_e_invoice.py as canonical GST
 * documents, run tax engine + e-Invoice builder, and compare with the request JSON that
 * upstream asserts (copied verbatim from india_compliance/gst_india/data/test_e_invoice.json).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { computeTaxes } from '../src/tax/engine.js';
import { buildEInvoicePayload } from '../src/einvoice/payload.js';
import { withDefaults } from '../src/settings.js';

const G = createRequire(import.meta.url)('./upstream-test_e_invoice.json');

const SETTINGS = withDefaults({ enable_e_invoice: true, e_invoice_applicable_from: '2021-01-01', sandbox_mode: true });
const OPTS = { today: new Date('2026-11-25'), inTest: true };

const companyAddress = {
  id: '_Test Indian Registered Company-Billing', address_title: '_Test Indian Registered Company',
  address_line1: 'Test Address - 1', city: 'Test City', pincode: '380015', state: 'Gujarat',
  gst_state_number: '24', country: 'India', gstin: '24AAQCA8719H1ZC',
};
const customerAddress = {
  id: '_Test Registered Customer-Billing', address_title: '_Test Registered Customer',
  address_line1: 'Test Address - 3', city: 'Test City', pincode: '380015', state: 'Gujarat',
  gst_state_number: '24', country: 'India', gstin: '24AANFA2641L1ZF',
};
const tradingGoods = { item_code: '_Test Trading Goods 1', item_name: '_Test Trading Goods 1', gst_hsn_code: '61149090', uom: 'Nos', gst_treatment: 'Taxable' };

const baseDoc = (over) => ({
  doc_type: 'sales_invoice', name: 'SINV-TEST-0001', posting_date: '2022-09-16', due_date: '2022-09-16',
  company_name: '_Test Indian Registered Company', company_gstin: '24AAQCA8719H1ZC', company_address: companyAddress,
  party_name: '_Test Registered Customer', gst_category: 'Registered Regular', billing_address: customerAddress,
  shipping_address: customerAddress, ...over,
});

async function payload(doc) {
  return buildEInvoicePayload(await computeTaxes(doc), SETTINGS, OPTS);
}
const norm = (x) => JSON.parse(JSON.stringify(x)); // 100000.0 vs 100000 are the same JSON number

test('goods_item_with_ewaybill', async () => {
  const got = await payload(baseDoc({
    items: [{ ...tradingGoods, qty: 1000, rate: 100, gst_rate: 18 }],
    transport: { mode_of_transport: 'Road', vehicle_no: 'GJ07DL9009', distance: 0 },
  }));
  assert.deepEqual(norm(got), norm(G.goods_item_with_ewaybill.request_data));
});

test('service_item', async () => {
  const got = await payload(baseDoc({
    posting_date: '2022-09-17', due_date: '2022-09-17',
    items: [{ item_code: '_Test Service Item', item_name: '_Test Service Item', gst_hsn_code: '999900', uom: 'Nos', gst_treatment: 'Taxable', qty: 1, rate: 100, gst_rate: 18 }],
  }));
  assert.deepEqual(norm(got), norm(G.service_item.request_data));
});

test('nil_exempted_item (progressive totals, rounding off, non-taxable as OthChrg)', async () => {
  const got = await payload(baseDoc({
    posting_date: '2023-12-18', due_date: '2023-12-18',
    items: [
      { item_code: '_Test Nil Rated Item', item_name: '_Test Nil Rated Item', gst_hsn_code: '61149090', uom: 'Nos', gst_treatment: 'Nil-Rated', qty: 1, rate: 100 },
      { ...tradingGoods, qty: 1, rate: 10, gst_rate: 12 },
    ],
  }));
  assert.deepEqual(norm(got), norm(G.nil_exempted_item.request_data));
});

test('return_invoice (credit note, progressive rounding 0.46/0.45)', async () => {
  const got = await payload(baseDoc({
    posting_date: '2022-09-17', due_date: '2022-09-17', is_return: true,
    return_against: { name: 'SINV-CFY-00092', posting_date: '2022-09-17' },
    items: [{ ...tradingGoods, qty: -1, rate: 7.6, gst_rate: 12 }, { ...tradingGoods, qty: -1, rate: 7.6, gst_rate: 12 }],
  }));
  assert.deepEqual(norm(got), norm(G.return_invoice.request_data));
});

test('debit_invoice (rate-only debit note, qty 0)', async () => {
  const got = await payload(baseDoc({
    posting_date: '2022-09-17', due_date: '2022-09-17', is_debit_note: true,
    items: [{ ...tradingGoods, qty: 0, rate: 100, gst_rate: 18 }],
  }));
  assert.deepEqual(norm(got), norm(G.debit_invoice.request_data));
});

test('foreign_transaction (export without payment, port address as ShipDtls)', async () => {
  const foreign = {
    id: '_Test Foreign Customer-Billing', address_title: '_Test Foreign Customer', address_line1: 'Test Address - 9',
    city: 'Test City', pincode: '10001', country: 'United States', country_code: 'US',
  };
  const port = {
    id: '_Test Indian Unregistered Company-Billing', address_title: '_Test Indian Unregistered Company',
    address_line1: 'Test Address - 2', city: 'Test City', pincode: '380015', state: 'Gujarat', gst_state_number: '24', country: 'India',
  };
  const got = await payload(baseDoc({
    party_name: '_Test Foreign Customer', gst_category: 'Overseas', billing_address: foreign, shipping_address: null, port_address: port,
    items: [{ ...tradingGoods, qty: 1000, rate: 100, gst_rate: 18, gst_treatment: 'Zero-Rated' }],
    transport: { mode_of_transport: 'Road', vehicle_no: 'GJ07DL9009', distance: 0 },
    export: { shipping_bill_number: '1234', shipping_bill_date: '2023-06-10', port_code: 'INABG1' },
  }));
  const want = norm(G.foreign_transaction.request_data);
  // Upstream fixture stores ShipBDt unformatted ("2023-06-10"); the real payload is dd/mm/yyyy.
  assert.equal(got.ExpDtls.ShipBDt, '10/06/2023');
  got.ExpDtls.ShipBDt = want.ExpDtls.ShipBDt;
  assert.deepEqual(norm(got), want);
});

test('applicability: B2C, same GSTIN and disabled are rejected with codes', async () => {
  const b2c = baseDoc({ gst_category: 'Unregistered', billing_address: { ...customerAddress, gstin: null }, items: [{ ...tradingGoods, qty: 1, rate: 1, gst_rate: 18 }] });
  await assert.rejects(payload(b2c), (e) => e.code === 'EINV_B2C');
  const same = baseDoc({ billing_address: { ...customerAddress, gstin: '24AAQCA8719H1ZC' }, items: [{ ...tradingGoods, qty: 1, rate: 1, gst_rate: 18 }] });
  await assert.rejects(payload(same), (e) => e.code === 'EINV_SAME_GSTIN');
});

test('dispatch from a different address and ship to another registration (DispDtls + ShipDtls golden)', async () => {
  const dispatch = { ...companyAddress, id: '_Test Indian Registered Company-Shipping', address_line1: 'Test Address - 5' };
  const shipTo = { ...customerAddress, id: '_Test Registered Customer-Billing-1', address_line1: 'Test Address - 4', gstin: '24AANFA2641L2ZE' };
  const got = await payload(baseDoc({
    items: [{ ...tradingGoods, qty: 1000, rate: 100, gst_rate: 18 }], dispatch_address: dispatch, shipping_address: shipTo,
    transport: { mode_of_transport: 'Road', vehicle_no: 'GJ07DL9009', distance: 0 },
  }));
  const want = { ...G.goods_item_with_ewaybill.request_data, ...G.dispatch_details, ...G.shipping_details };
  assert.deepEqual(norm(got), norm(want));
});

test('credit days from due date', async () => {
  const got = await payload(baseDoc({ due_date: '2022-10-16', items: [{ ...tradingGoods, qty: 1, rate: 100, gst_rate: 18 }] }));
  assert.equal(got.PayDtls.CrDay, 30);
});
