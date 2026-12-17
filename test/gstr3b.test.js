/**
 * GSTR-3B vs upstream GSTR3BOutwardInvoices / GSTR3BInwardInvoices / GSTR3BReport (200 cases),
 * compared as JSON including key order and list order.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
  processOutward, advanceAdjustmentRows, outwardInvoiceWise, updateOutwardJson,
  processInward, inwardInvoiceWise, updateInwardJson, formatValues,
} from '../src/gstr3b/gstr3b.js';

const req = createRequire(import.meta.url);
const V = req('./gstr3b-vectors.json');
const TEMPLATE = req('../src/gstr3b/template.json');

test(`GSTR-3B tables 3.1/3.1.1/3.2/4/5 (incl. ISD + ITC journals) match upstream (${V.length} cases)`, () => {
  for (const [i, v] of V.entries()) {
    const report = structuredClone(TEMPLATE);
    const out = [
      ...processOutward('Sales Invoice', structuredClone(v.sales)),
      ...processOutward('Purchase Invoice', structuredClone(v.purchases).filter((r) => r.is_reverse_charge).map((r) => ({ ...r, invoice_no: r.voucher_no, total_cess_amount: r.cess_amount }))),
      ...advanceAdjustmentRows(v.advances_received.map((r) => ({ ...r, invoice_no: r.name, customer_name: r.party })), 1),
    ];
    updateOutwardJson(report, outwardInvoiceWise(out));
    updateInwardJson(report, inwardInvoiceWise(processInward([...structuredClone(v.purchases), ...structuredClone(v.je), ...structuredClone(v.isd)])));
    assert.equal(JSON.stringify(formatValues(report)), JSON.stringify(v.report), `case #${i}`);
  }
});
