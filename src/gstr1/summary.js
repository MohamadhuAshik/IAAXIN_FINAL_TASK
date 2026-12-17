/**
 * GSTR-1 summary per category / subcategory, as shown above the return.
 * Port of doctype/gst_return_log/generate_gstr_1.py SummarizeGSTR1. Verified against upstream.
 */
import F, { SubCategory, DocField } from './fields.js';
import { bankersRoundingLegacy } from '../util/rounding.js';
import { HSN_BIFURCATION_FROM } from './books.js';

const AMOUNT_FIELDS = ['total_taxable_value', 'total_igst_amount', 'total_cgst_amount', 'total_sgst_amount', 'total_cess_amount'];
const NOT_TAXABLE = new Set(F.SUBCATEGORIES_NOT_CONSIDERED_IN_TOTAL_TAXABLE_VALUE);
const NOT_TAX = new Set(F.SUBCATEGORIES_NOT_CONSIDERED_IN_TOTAL_TAX);
const unscrub = (t) => t.replace(/[_-]/g, ' ').toLowerCase().replace(/(^|[^a-z])([a-z])/g, (m, p, c) => p + c.toUpperCase());
const zero = () => Object.fromEntries(AMOUNT_FIELDS.map((k) => [k, 0]));

function defaultRow(sub) {
  return { description: sub, no_of_records: 0, indent: 1, consider_in_total_taxable_value: !NOT_TAXABLE.has(sub), consider_in_total_tax: !NOT_TAX.has(sub), unique_records: new Set(), ...zero() };
}

/** get_subcategory_summary (rows: normalized data, subcategory -> list) */
export function subcategorySummary(data) {
  const out = {};
  for (const sub of Object.values(SubCategory)) {
    if (!(sub in data)) continue;
    const row = (out[sub] ||= defaultRow(sub));
    for (const r of data[sub]) {
      if (r.upload_status === 'Missing in Books') continue;
      for (const k of AMOUNT_FIELDS) row[k] += Number(r[k]) || 0;
      if (r.document_number) row.unique_records.add(r.document_number);
      else if (sub === SubCategory.DOC_ISSUE) {
        if (!['Excluded from Report (Invalid Invoice Number)', 'Excluded from Report (Same GSTIN Billing)', 'Excluded from Report (Is Opening Entry)'].includes(r[DocField.DOC_TYPE])) {
          row.no_of_records += (r[DocField.TOTAL_COUNT] || 0) - (r[DocField.CANCELLED_COUNT] || 0) - (r[DocField.DRAFT_COUNT] || 0);
        }
      } else if ([SubCategory.HSN_B2B, SubCategory.HSN_B2C, SubCategory.HSN, SubCategory.SUPECOM_52, SubCategory.SUPECOM_9_5].includes(sub)) row.no_of_records += 1;
    }
  }
  for (const row of Object.values(out)) {
    if (row.unique_records.size) row.no_of_records = row.unique_records.size;
    delete row.unique_records;
  }
  for (const key of F.QUARTERLY_KEYS) {
    if (!(key in data)) continue;
    const row = (out[key] ||= defaultRow(unscrub(key)));
    delete row.unique_records;
    Object.assign(row, { indent: 0, consider_in_total_taxable_value: true, consider_in_total_tax: true });
    for (const r of data[key]) {
      if (NOT_TAXABLE.has(r.sub_category)) continue;
      for (const f of AMOUNT_FIELDS) {
        if (f !== 'total_taxable_value' && NOT_TAX.has(r.sub_category)) continue;
        row[f] += Number(r[f]) || 0;
      }
    }
  }
  return out;
}

/** get_overall_summary */
export function overallSummary(subSummary, filingFrom) {
  const out = [];
  for (const [category, subs] of Object.entries(F.CATEGORY_SUB_CATEGORY_MAPPING)) {
    const row = { description: category, no_of_records: 0, indent: 0, ...zero() };
    out.push(row);
    let remove = true;
    const list = filingFrom < HSN_BIFURCATION_FROM && F.PREVIOUS_VERSION[category] ? F.PREVIOUS_VERSION[category] : subs;
    for (const sub of list) {
      if (!(sub in subSummary)) continue;
      const s = subSummary[sub];
      row.no_of_records += s.no_of_records || 0;
      for (const k of AMOUNT_FIELDS) row[k] += s[k];
      out.push(s); remove = false;
    }
    if (!row.no_of_records) row.no_of_records = '';
    if (remove) out.splice(out.indexOf(row), 1);
  }
  for (const key of F.QUARTERLY_KEYS) if (key in subSummary) out.push(subSummary[key]);
  // flt(value, 2) on every number (booleans are ints in Python, so they become 1.0 / 0.0 too)
  for (const row of out) for (const [k, v] of Object.entries(row)) if (typeof v === 'number' || typeof v === 'boolean') row[k] = bankersRoundingLegacy(Number(v), 2);
  return out;
}

/** get_summarized_data for books / reconcile / unfiled data (normalized shape) */
export const summarizeGstr1 = (data, filingFrom) => overallSummary(subcategorySummary(data), filingFrom);
