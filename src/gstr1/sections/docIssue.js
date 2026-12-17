/** Port of sections/doc_issue.py — serial number ranges used in the period (table 13). */
import { DocumentNature, SubCategory } from '../fields.js';
import * as s from './shared.js';

const { doc, raw } = s;
const SUBCATEGORY = SubCategory.DOC_ISSUE;
const KEYS = { [raw.FROM_SR]: doc.FROM_SR, [raw.TO_SR]: doc.TO_SR, [raw.TOTAL_COUNT]: doc.TOTAL_COUNT, [raw.CANCELLED_COUNT]: doc.CANCELLED_COUNT, [raw.NET_ISSUE]: doc.NET_ISSUE };
const DOC_NATURE = {
  1: DocumentNature.OUTWARD_SUPPLY, 2: DocumentNature.INWARD_SUPPLY_UNREGISTERED, 3: DocumentNature.REVISED_INVOICE,
  4: DocumentNature.DEBIT_NOTE, 5: DocumentNature.CREDIT_NOTE, 6: DocumentNature.RECEIPT_VOUCHER, 7: DocumentNature.PAYMENT_VOUCHER,
  8: DocumentNature.REFUND_VOUCHER, 9: DocumentNature.DELIVERY_CHALLAN_JOB_WORK, 10: DocumentNature.DELIVERY_CHALLAN_APPROVAL,
  11: DocumentNature.DELIVERY_CHALLAN_LIQUID_GAS, 12: DocumentNature.DELIVERY_CHALLAN_OTHER,
};
// Python keys are ints; keep numbers when writing doc_num
const DOC_NATURE_CODES = Object.fromEntries(Object.entries(DOC_NATURE).map(([k, v]) => [v, Number(k)]));
const NOT_REPORTED = 'Excluded from Report';

export function toCanonical(govData) {
  const output = {};
  for (const g of govData[raw.DOC_ISSUE_DETAILS]) {
    const code = g[raw.DOC_ISSUE_NUMBER] ?? '';
    const nature = DOC_NATURE[code] ?? code;
    for (const e of g[raw.DOC_ISSUE_LIST]) output[`${nature} - ${e[raw.FROM_SR]}`] = s.withDefaults(s.pick(e, KEYS), { [doc.DOC_TYPE]: nature });
  }
  return { [SUBCATEGORY]: output };
}

export function netIssued(row) {
  const cancelled = (row[doc.CANCELLED_COUNT] || 0) + (row[doc.DRAFT_COUNT] || 0);
  return { ...row, [doc.CANCELLED_COUNT]: cancelled, [doc.NET_ISSUE]: row[doc.TOTAL_COUNT] - cancelled };
}

export function toGov(rows) {
  const byNature = new Map();
  for (const row of rows) {
    if (row[doc.DOC_TYPE].startsWith(NOT_REPORTED)) continue;
    if (!byNature.has(row[doc.DOC_TYPE])) byNature.set(row[doc.DOC_TYPE], []);
    byNature.get(row[doc.DOC_TYPE]).push(row);
  }
  return {
    [raw.DOC_ISSUE_DETAILS]: [...byNature.entries()].map(([nature, ranges]) => ({
      [raw.DOC_ISSUE_NUMBER]: DOC_NATURE_CODES[nature] ?? nature,
      [raw.DOC_ISSUE_LIST]: ranges.map((row, i) => s.withDefaults(s.pickBack(netIssued(row), KEYS), { [raw.INDEX]: i + 1 })),
    })),
  };
}
