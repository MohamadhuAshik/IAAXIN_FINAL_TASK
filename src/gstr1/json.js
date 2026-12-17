/**
 * GSTR-1 portal JSON <-> internal rows.
 * Port of gstr_1_json_map.py (convert_to_gov_data_format / convert_to_internal_data_format),
 * generate_gstr_1.py AggregateInvoices + GenerateGSTR1.normalize_data, and the upload path of
 * gstr_1_export.py (aggregate -> normalize -> to gov -> strip blanks -> {gstin, fp, ...}).
 */
import { SubCategory, DocField, SUB_CATEGORY_GOV_CATEGORY_MAPPING } from './fields.js';
import { SECTIONS, stripEmpty } from './sections/index.js';
import { prepareBooksData, itemRowsFromDocuments, processForQuarterly } from './books.js';
import { pySum } from '../util/rounding.js';
import { docIssuedRowsFromDocuments } from './docIssued.js';

const IGNORED_FIELDS = new Set([DocField.TAX_RATE, DocField.DOC_VALUE]);
const NEEDS_AGGREGATION = [SubCategory.B2CS, SubCategory.NIL_EXEMPT, SubCategory.AT, SubCategory.TXP];

/** AggregateInvoices.get_value_keys: numeric fields (bool counts, as in Python) minus ignored */
const valueKeys = (inv) => Object.entries(inv).filter(([k, v]) => (typeof v === 'number' || typeof v === 'boolean') && !IGNORED_FIELDS.has(k)).map(([k]) => k);

/** AggregateInvoices.get_aggregate_data: several books rows -> one portal row per key */
export function aggregateData(data) {
  const out = {};
  for (const sub of NEEDS_AGGREGATION) {
    const subData = data[sub];
    if (!subData || !Object.keys(subData).length) continue;
    let keys = null;
    out[sub] = Object.fromEntries(Object.entries(subData).map(([id, invoices]) => {
      keys ||= valueKeys(invoices[0]);
      const agg = { ...invoices[0] };
      for (const k of keys) agg[k] = pySum(invoices.map((i) => Number(i[k]) || 0));
      return [id, [agg]];
    }));
  }
  return out;
}

/** GenerateGSTR1.normalize_data: keyed objects -> flat row lists, in place */
export function normalizeData(data) {
  for (const [sub, subData] of Object.entries(data)) {
    if (sub === 'aggregate_data') { data[sub] = normalizeData(subData); continue; }
    if (Array.isArray(subData) || typeof subData === 'string' || !subData || typeof subData !== 'object') continue;
    const first = Object.values(subData)[0];
    data[sub] = Array.isArray(first) ? Object.values(subData).flat() : Object.values(subData);
  }
  return data;
}

/** get_category_wise_data: put subcategory rows under the portal category that reports them */
export function getCategoryWiseData(subWise) {
  const out = {};
  for (const [sub, cat] of Object.entries(SUB_CATEGORY_GOV_CATEGORY_MAPPING)) {
    const rows = subWise[sub];
    if (!rows || !rows.length) continue;
    (out[cat] ||= []).push(...rows);
  }
  return out;
}

/** convert_to_gov_data_format */
export function convertToGovDataFormat(internal, companyGstin) {
  const byCat = getCategoryWiseData(internal);
  const out = {};
  for (const [cat, [, write]] of Object.entries(SECTIONS)) {
    if (!write || !byCat[cat]?.length) continue;
    out[cat] = write(byCat[cat], companyGstin);
  }
  return out;
}

/** convert_to_internal_data_format: portal download -> our rows (for reconciling books vs portal) */
export function convertToInternalDataFormat(govData, { forErrors = false, partyLookup } = {}) {
  const output = {};
  for (const [cat, [read]] of Object.entries(SECTIONS)) {
    if (!govData[cat] || (Array.isArray(govData[cat]) && !govData[cat].length)) continue;
    Object.assign(output, read(govData[cat], { partyLookup }));
  }
  if (!forErrors) return output;
  const errors = [];
  for (const [category, rows] of Object.entries(output)) {
    for (const value of Object.values(rows)) {
      for (const row of Array.isArray(value) ? value : [value]) {
        if (!(row[DocField.ERROR_CD] || row[DocField.ERROR_MSG])) continue;
        row.category = category; errors.push(row);
      }
    }
  }
  return errors;
}

/** Books data (from prepareBooksData) -> portal upload JSON { gstin, fp, b2b, ... } */
export function booksToUploadJson(booksData, { companyGstin, period }) {
  const data = structuredClone(booksData);
  Object.assign(data, aggregateData(data));
  normalizeData(data);
  return { gstin: companyGstin, fp: period, ...stripEmpty(convertToGovDataFormat(data, companyGstin)) };
}

/**
 * One call: computed GST documents for a GSTIN and month -> GSTR-1 books data + upload JSON.
 * @param {object[]} docs computed canonical documents (gst_transactions)
 * @param {{companyGstin:string, period:string, fromDate:string, toDate:string, hsnDescriptions?:object, operatorName?:Function,
 *   advancesReceived?:object[], advancesAdjusted?:object[], documentIssued?:object[]}} opts
 *   advances rows: {name, posting_date, party, place_of_supply, taxable_value, tax_amount, cess_amount, company_gstin}
 *   period is GSTN "MMYYYY", e.g. "042026"
 */
export function buildGstr1(docs, opts) {
  const rows = itemRowsFromDocuments(docs, opts);
  const inPeriod = docs.filter((d) => (!opts.fromDate || d.posting_date >= opts.fromDate) && (!opts.toDate || d.posting_date <= opts.toDate));
  const documentIssued = opts.documentIssued ?? docIssuedRowsFromDocuments(inPeriod, opts);
  const books = prepareBooksData(rows, { ...opts, documentIssued });
  if (opts.filingPreference === 'Quarterly') {
    processForQuarterly(books, { filingPreference: 'Quarterly', month: Number(String(opts.period).slice(0, 2)), filedDocKeys: opts.filedDocKeys });
    // rounding_difference must stay the last key, as upstream adds it after quarterly processing
    const rd = books.rounding_difference; delete books.rounding_difference; books.rounding_difference = rd;
  }
  return { books, json: booksToUploadJson(books, opts) };
}
