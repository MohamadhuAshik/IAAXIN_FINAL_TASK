/**
 * GSTR-1 table 13 (documents issued) and tables 11A/11B (advances).
 * Port of gstr_1_data.py GSTR1DocumentIssuedSummary (handle_amended_docs,
 * seperate_data_by_nature_of_document, seperate_data_by_naming_series, is_same_naming_series)
 * and gstr_1_books_map.py process_data_for_document_issued_summary /
 * process_data_for_advances_received_or_adjusted.
 */
import { DocField } from './fields.js';
import { validateInvoiceNumber } from '../transaction.js';
import { pyFloatStr } from './sections/b2cs.js';
import { pyRound } from '../util/rounding.js';

/** is_same_naming_series: consecutive numbers in the same alphabetic series (upstream limitations apply) */
export function isSameNamingSeries(a, b) {
  const al = (s) => (s.match(/[A-Za-z]+/g) || []).join('');
  const nu = (s) => (s.match(/\d+/g) || []).join('');
  let n0 = nu(a); let n1 = nu(b);
  if (al(a) !== al(b) || n0.length !== n1.length) return false;
  let suffix = 0;
  for (let i = n0.length - 1; i > 0; i--) { if (n0[i] === n1[i]) suffix++; else break; }
  if (suffix) { n0 = n0.slice(0, -suffix); n1 = n1.slice(0, -suffix); }
  return (parseInt(n1, 10) || 0) - (parseInt(n0, 10) || 0) === 1;
}

/** handle_amended_docs: move amended docs (SINV-0001-1) to the end */
export function handleAmendedDocs(data) {
  const main = new Map(data.map((d) => [d.name, d])); const amended = new Map();
  for (const d of data) {
    if ((d.amended_from && d.amended_from.length !== d.name.length) || amended.has(d.amended_from)) {
      amended.set(d.name, d); main.delete(d.name);
    }
  }
  for (const [k, v] of amended) { main.delete(k); main.set(k, v); }
  return [...main.values()];
}

const NATURES = [
  'Excluded from Report (Invalid Invoice Number)', 'Excluded from Report (Same GSTIN Billing)', 'Excluded from Report (Is Opening Entry)',
  'Invoices for outward supply', 'Debit Note', 'Credit Note', 'Invoices for inward supply from unregistered person', 'Delivery Challan for job work',
];

/** seperate_data_by_nature_of_document */
export function separateByNature(data, doctype) {
  const out = Object.fromEntries(NATURES.map((n) => [n, []]));
  for (const d of data) {
    if (!validateInvoiceNumber({ name: d.name }, { throwOnInvalid: false })) out[NATURES[0]].push(d);
    else if (d.is_opening === 'Yes') out[NATURES[2]].push(d);
    else if (d.same_gstin_billing) out[NATURES[1]].push(d);
    else if (doctype === 'Purchase Invoice') out[NATURES[6]].push(d);
    else if (doctype === 'Stock Entry' || doctype === 'Subcontracting Receipt') out[NATURES[7]].push(d);
    else if (d.is_return) out['Credit Note'].push(d);
    else if (d.is_debit_note) out['Debit Note'].push(d);
    else out['Invoices for outward supply'].push(d);
  }
  return out;
}

/** seperate_data_by_naming_series: consecutive runs -> one range row each */
export function separateByNamingSeries(data, nature) {
  if (!data.length) return [];
  const cuts = [];
  for (let i = 1; i < data.length; i++) if (!isSameNamingSeries(data[i - 1].name, data[i].name)) cuts.push(i);
  const bounds = [0, ...cuts]; const ends = [...cuts, data.length];
  return bounds.map((s, i) => {
    const series = data.slice(s, ends[i]);
    const draft = series.filter((d) => d.docstatus === 0).length;
    const submitted = series.filter((d) => d.docstatus === 1).length;
    const cancelled = series.filter((d) => d.docstatus === 2).length;
    return {
      naming_series: (series[0].naming_series || '').replaceAll('.', ''), nature_of_document: nature,
      from_serial_no: series[0].name, to_serial_no: series.at(-1).name,
      total_submitted: submitted, cancelled, total_draft: draft, total_issued: draft + submitted + cancelled,
    };
  });
}

/** Full summary for one doctype's rows (already sorted by name, as upstream's ORDER BY name) */
export function documentSummary(rows, doctype) {
  const data = handleAmendedDocs(rows);
  return Object.entries(separateByNature(data, doctype)).flatMap(([n, sep]) => separateByNamingSeries(sep, n));
}

/** process_data_for_document_issued_summary */
export function mapDocumentIssued(summary, prepared = {}) {
  for (const row of summary) {
    const key = `${row.nature_of_document} - ${row.from_serial_no}`;
    if (key in prepared) continue;
    prepared[key] = {
      [DocField.DOC_TYPE]: row.nature_of_document, [DocField.FROM_SR]: row.from_serial_no, [DocField.TO_SR]: row.to_serial_no,
      [DocField.TOTAL_COUNT]: row.total_issued, [DocField.DRAFT_COUNT]: row.total_draft, [DocField.CANCELLED_COUNT]: row.cancelled,
      [DocField.NET_ISSUE]: row.total_submitted,
    };
  }
  return prepared;
}

/** Python round(): half to even */
const pyRoundInt = (x) => pyRound(x, 0);

/**
 * process_data_for_advances_received_or_adjusted
 * @param {object[]} rows {name, posting_date, party, place_of_supply, taxable_value, tax_amount, cess_amount, company_gstin, reference_name?}
 * @param {1|-1} multiplier 1 = received (11A), -1 = adjusted (11B)
 */
export function mapAdvances(rows, multiplier = 1, prepared = {}) {
  for (const row of rows) {
    const taxRate = pyRoundInt((row.tax_amount / row.taxable_value) * 100);
    const key = `${row.place_of_supply} - ${pyFloatStr(taxRate)}`;
    const a = {
      [DocField.CUST_NAME]: row.party, [DocField.DOC_NUMBER]: row.name, [DocField.DOC_DATE]: row.posting_date, [DocField.POS]: row.place_of_supply,
      [DocField.TAXABLE_VALUE]: row.taxable_value * multiplier, [DocField.TAX_RATE]: taxRate, [DocField.CESS]: row.cess_amount * multiplier,
    };
    if (row.reference_name) a.against_voucher = row.reference_name;
    if (row.place_of_supply.slice(0, 2) === row.company_gstin.slice(0, 2)) {
      a[DocField.CGST] = (row.tax_amount / 2) * multiplier; a[DocField.SGST] = (row.tax_amount / 2) * multiplier; a[DocField.IGST] = 0;
    } else {
      a[DocField.IGST] = row.tax_amount * multiplier; a[DocField.CGST] = 0; a[DocField.SGST] = 0;
    }
    (prepared[key] ||= []).push(a);
  }
  return prepared;
}

/**
 * Document rows for table 13 from stored canonical documents (drafts and cancelled included).
 * Sales: invoices / debit notes / credit notes. Purchases: reverse-charge bills from unregistered suppliers.
 */
export function docIssuedRowsFromDocuments(docs, { companyGstin }) {
  const sales = []; const purchases = [];
  for (const d of docs) {
    if (companyGstin && d.company_gstin !== companyGstin) continue;
    const row = {
      name: d.name, naming_series: d.naming_series || '', docstatus: d.docstatus ?? 1, amended_from: d.amended_from || null,
      same_gstin_billing: (d.billing_address?.gstin || '') === d.company_gstin ? 1 : 0,
      is_return: d.is_return ? 1 : 0, is_debit_note: d.is_debit_note ? 1 : 0, is_opening: d.is_opening ? 'Yes' : 'No',
    };
    if (d.doc_type === 'sales_invoice') sales.push(row);
    else if (d.doc_type === 'purchase_invoice' && d.is_reverse_charge && !d.billing_address?.gstin) purchases.push(row);
  }
  const byName = (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  return [...documentSummary(sales.sort(byName), 'Sales Invoice'), ...documentSummary(purchases.sort(byName), 'Purchase Invoice')];
}
