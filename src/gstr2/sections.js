/**
 * Port of india_compliance/gst_india/utils/gstr_2/sections/*.py — portal 2A/2B documents to
 * GST Inward Supply fields. Read-only direction (2A/2B are never uploaded).
 */
import { DocField as doc, RawField2a as raw2a, RawField2b as raw2b, Y_N_TO_CHECK, YES_NO, NOTE_TYPE, ISD_TYPE_2A, ISD_TYPE_2B, AMEND_TYPE, decodeDiffPercent } from './fields.js';
import { GST_CATEGORY_MAP, STATE_NUMBERS } from '../constants/index.js';
import { parseDatetime, toPeriod } from './dates.js';

/** steps.take: every listed field, absent -> null */
export const take = (src, keys) => Object.fromEntries(Object.entries(keys).map(([o, n]) => [n, Object.hasOwn(src, o) ? src[o] : null]));
/** steps.decode: coded value via table, unknown -> null */
export function decode(row, field, table) { const v = row[field]; row[field] = (v !== null && v !== undefined && Object.hasOwn(table, v)) ? table[v] : null; return row; }
const STATES = Object.fromEntries(Object.entries(STATE_NUMBERS).map(([n, num]) => [num, `${num}-${n}`]));

function addOriginalDetails(row, document, keys) {
  Object.assign(row, take(document, keys));
  row[doc.ORIGINAL_BILL_DATE] = parseDatetime(row[doc.ORIGINAL_BILL_DATE], true);
  return row;
}

// ---------------- B2B / ECOM ----------------
const B2B_KEYS_2A = {
  [raw2a.DOC_NUMBER]: doc.BILL_NO, [raw2a.INVOICE_TYPE]: doc.SUPPLY_TYPE, [raw2a.DOC_DATE]: doc.BILL_DATE, [raw2a.DOC_VALUE]: doc.DOC_VALUE,
  [raw2a.POS]: doc.POS, [raw2a.OTHER_PERIOD]: doc.OTHER_RETURN_PERIOD, [raw2a.AMEND_TYPE]: doc.AMENDMENT_TYPE, [raw2a.REVERSE_CHARGE]: doc.REVERSE_CHARGE,
  [raw2a.DIFF_PERCENT]: doc.DIFF_PERCENTAGE, [raw2a.IRN_SOURCE]: doc.IRN_SOURCE, [raw2a.IRN]: doc.IRN_NUMBER, [raw2a.IRN_DATE]: doc.IRN_GEN_DATE,
};
const B2B_ORIG_2A = { [raw2a.ORIGINAL_DOC_NUMBER]: doc.ORIGINAL_BILL_NO, [raw2a.ORIGINAL_DOC_DATE]: doc.ORIGINAL_BILL_DATE };
export function getInvoiceDetails2a(inv) {
  const d = take(inv, B2B_KEYS_2A);
  decode(d, doc.SUPPLY_TYPE, GST_CATEGORY_MAP);
  d[doc.BILL_DATE] = parseDatetime(d[doc.BILL_DATE], true);
  decode(d, doc.POS, STATES);
  d[doc.OTHER_RETURN_PERIOD] = toPeriod(d[doc.OTHER_RETURN_PERIOD]);
  decode(d, doc.AMENDMENT_TYPE, AMEND_TYPE);
  decode(d, doc.REVERSE_CHARGE, Y_N_TO_CHECK);
  d[doc.DIFF_PERCENTAGE] = decodeDiffPercent(d[doc.DIFF_PERCENTAGE]);
  d[doc.IRN_GEN_DATE] = parseDatetime(d[doc.IRN_GEN_DATE], true);
  d[doc.DOC_TYPE] = 'Invoice';
  return d;
}
export const getAmendedInvoiceDetails2a = (inv) => addOriginalDetails(getInvoiceDetails2a(inv), inv, B2B_ORIG_2A);

const B2B_KEYS_2B = {
  [raw2b.DOC_NUMBER]: doc.BILL_NO, [raw2b.INVOICE_TYPE]: doc.SUPPLY_TYPE, [raw2b.DOC_DATE]: doc.BILL_DATE, [raw2b.TAXABLE_VALUE]: doc.TAXABLE_VALUE,
  [raw2b.IGST]: doc.IGST, [raw2b.CGST]: doc.CGST, [raw2b.SGST]: doc.SGST, [raw2b.CESS]: doc.CESS, [raw2b.DOC_VALUE]: doc.DOC_VALUE, [raw2b.POS]: doc.POS,
  [raw2b.REVERSE_CHARGE]: doc.REVERSE_CHARGE, [raw2b.ITC_AVAILABILITY]: doc.ITC_AVAILABILITY, [raw2b.ITC_REASON]: doc.ITC_REASON,
  [raw2b.DIFF_PERCENT]: doc.DIFF_PERCENTAGE, [raw2b.IRN_SOURCE]: doc.IRN_SOURCE, [raw2b.IRN]: doc.IRN_NUMBER, [raw2b.IRN_DATE]: doc.IRN_GEN_DATE,
};
const B2B_ORIG_2B = { [raw2b.ORIGINAL_DOC_NUMBER]: doc.ORIGINAL_BILL_NO, [raw2b.ORIGINAL_DOC_DATE]: doc.ORIGINAL_BILL_DATE };
const ITC_AVAILABILITY = { ...YES_NO, T: 'Temporary' };
const ITC_REASONS = { P: 'POS and supplier state are same but recipient state is different', C: 'Return filed post annual cut-off' };
export function getInvoiceDetails2b(inv) {
  const d = take(inv, B2B_KEYS_2B);
  decode(d, doc.SUPPLY_TYPE, GST_CATEGORY_MAP);
  d[doc.BILL_DATE] = parseDatetime(d[doc.BILL_DATE], true);
  decode(d, doc.POS, STATES);
  decode(d, doc.REVERSE_CHARGE, Y_N_TO_CHECK);
  decode(d, doc.ITC_AVAILABILITY, ITC_AVAILABILITY);
  decode(d, doc.ITC_REASON, ITC_REASONS);
  d[doc.DIFF_PERCENTAGE] = decodeDiffPercent(d[doc.DIFF_PERCENTAGE]);
  d[doc.IRN_GEN_DATE] = parseDatetime(d[doc.IRN_GEN_DATE], true);
  d[doc.DOC_TYPE] = 'Invoice';
  return d;
}
export const getAmendedInvoiceDetails2b = (inv) => addOriginalDetails(getInvoiceDetails2b(inv), inv, B2B_ORIG_2B);

// ---------------- CDNR ----------------
const NOTE_KEYS_2A = { [raw2a.NOTE_NUMBER]: doc.BILL_NO, [raw2a.NOTE_TYPE]: doc.DOC_TYPE, [raw2a.NOTE_DATE]: doc.BILL_DATE };
const NOTE_ORIG_2A = { [raw2a.ORIGINAL_NOTE_NUMBER]: doc.ORIGINAL_BILL_NO, [raw2a.ORIGINAL_NOTE_DATE]: doc.ORIGINAL_BILL_DATE };
export function getNoteDetails2a(note) {
  const d = getInvoiceDetails2a(note);
  Object.assign(d, take(note, NOTE_KEYS_2A));
  decode(d, doc.DOC_TYPE, NOTE_TYPE);
  d[doc.BILL_DATE] = parseDatetime(d[doc.BILL_DATE], true);
  return d;
}
export function getAmendedNoteDetails2a(note) {
  const d = addOriginalDetails(getNoteDetails2a(note), note, NOTE_ORIG_2A);
  d[doc.ORIGINAL_DOC_TYPE] = NOTE_TYPE[note[raw2a.NOTE_TYPE]] ?? null;
  return d;
}
const NOTE_KEYS_2B = { [raw2b.NOTE_NUMBER]: doc.BILL_NO, [raw2b.INVOICE_TYPE]: doc.DOC_TYPE, [raw2b.SUPPLY_TYPE]: doc.SUPPLY_TYPE };
const NOTE_ORIG_2B = { [raw2b.ORIGINAL_NOTE_NUMBER]: doc.ORIGINAL_BILL_NO, [raw2b.ORIGINAL_NOTE_DATE]: doc.ORIGINAL_BILL_DATE, [raw2b.ORIGINAL_NOTE_TYPE]: doc.ORIGINAL_DOC_TYPE };
export function getNoteDetails2b(note) {
  const d = getInvoiceDetails2b(note);
  Object.assign(d, take(note, NOTE_KEYS_2B));
  decode(d, doc.DOC_TYPE, NOTE_TYPE);
  decode(d, doc.SUPPLY_TYPE, GST_CATEGORY_MAP);
  return d;
}
export function getAmendedNoteDetails2b(note) {
  const d = addOriginalDetails(getNoteDetails2b(note), note, NOTE_ORIG_2B);
  decode(d, doc.ORIGINAL_DOC_TYPE, NOTE_TYPE);
  return d;
}

// ---------------- IMPG ----------------
const IMPG_KEYS_2A = { [raw2a.BOE_NUMBER]: doc.BILL_NO, [raw2a.BOE_DATE]: doc.BILL_DATE, [raw2a.IS_AMENDED]: doc.IS_AMENDED, [raw2a.PORT_CODE]: doc.PORT_CODE, [raw2a.TAXABLE_VALUE]: doc.TAXABLE_VALUE, [raw2a.IGST]: doc.IGST, [raw2a.CESS]: doc.CESS };
const SEZ_KEYS_2A = { [raw2a.SEZ_GSTIN]: doc.SUPPLIER_GSTIN, [raw2a.SEZ_TRADE_NAME]: doc.SUPPLIER_NAME };
export function getEntryDetails2a(e) {
  const d = { [doc.DOC_TYPE]: 'Bill of Entry', ...take(e, IMPG_KEYS_2A) };
  d[doc.BILL_DATE] = parseDatetime(d[doc.BILL_DATE], true);
  decode(d, doc.IS_AMENDED, Y_N_TO_CHECK);
  d[doc.DOC_VALUE] = (d[doc.TAXABLE_VALUE] || 0) + (d[doc.IGST] || 0) + (d[doc.CESS] || 0);
  return d;
}
export const getSezEntryDetails2a = (e) => Object.assign(getEntryDetails2a(e), take(e, SEZ_KEYS_2A));
const IMPG_KEYS_2B = { [raw2b.BOE_NUMBER]: doc.BILL_NO, [raw2b.BOE_DATE]: doc.BILL_DATE, [raw2b.IS_AMENDED]: doc.IS_AMENDED, [raw2b.PORT_CODE]: doc.PORT_CODE, [raw2b.TAXABLE_VALUE]: doc.TAXABLE_VALUE, [raw2b.IGST]: doc.IGST, [raw2b.CESS]: doc.CESS };
export function getEntryDetails2b(e) {
  const d = { [doc.DOC_TYPE]: 'Bill of Entry', ...take(e, IMPG_KEYS_2B) };
  d[doc.BILL_DATE] = parseDatetime(d[doc.BILL_DATE], true);
  decode(d, doc.IS_AMENDED, Y_N_TO_CHECK);
  d[doc.DOC_VALUE] = (d[doc.TAXABLE_VALUE] || 0) + (d[doc.IGST] || 0) + (d[doc.CESS] || 0);
  d[doc.ITC_AVAILABILITY] = 'Yes';
  return d;
}

// ---------------- ISD ----------------
const ISD_KEYS_2A = {
  [raw2a.ISD_DOC_TYPE]: doc.DOC_TYPE, [raw2a.ISD_DOC_NUMBER]: doc.BILL_NO, [raw2a.ISD_DOC_DATE]: doc.BILL_DATE, [raw2a.ITC_ELIGIBILITY]: doc.ITC_AVAILABILITY,
  [raw2a.OTHER_PERIOD]: doc.OTHER_RETURN_PERIOD, [raw2a.AMEND_TYPE]: doc.AMENDMENT_TYPE, [raw2a.IGST]: doc.IGST, [raw2a.CGST]: doc.CGST, [raw2a.SGST]: doc.SGST, [raw2a.ISD_CESS]: doc.CESS,
};
const isdValue = (d) => (d[doc.IGST] || 0) + (d[doc.CGST] || 0) + (d[doc.SGST] || 0) + (d[doc.CESS] || 0);
export function getIsdDetails2a(document) {
  const d = take(document, ISD_KEYS_2A);
  decode(d, doc.DOC_TYPE, ISD_TYPE_2A);
  d[doc.BILL_DATE] = parseDatetime(d[doc.BILL_DATE], true);
  decode(d, doc.ITC_AVAILABILITY, YES_NO);
  d[doc.OTHER_RETURN_PERIOD] = toPeriod(d[doc.OTHER_RETURN_PERIOD]);
  d[doc.IS_AMENDED] = document[raw2a.AMEND_TYPE] ? 1 : 0;
  decode(d, doc.AMENDMENT_TYPE, AMEND_TYPE);
  d[doc.DOC_VALUE] = isdValue(d);
  return d;
}
const ISD_KEYS_2B = {
  [raw2b.ISD_DOC_TYPE]: doc.DOC_TYPE, [raw2b.ISD_DOC_NUMBER]: doc.BILL_NO, [raw2b.ISD_DOC_DATE]: doc.BILL_DATE, [raw2b.ITC_ELIGIBILITY]: doc.ITC_AVAILABILITY,
  [raw2b.IGST]: doc.IGST, [raw2b.CGST]: doc.CGST, [raw2b.SGST]: doc.SGST, [raw2b.CESS]: doc.CESS,
};
const ISD_ORIG_2B = { [raw2b.ORIGINAL_ISD_DOC_NUMBER]: doc.ORIGINAL_BILL_NO, [raw2b.ORIGINAL_ISD_DOC_DATE]: doc.ORIGINAL_BILL_DATE, [raw2b.ORIGINAL_ISD_DOC_TYPE]: doc.ORIGINAL_DOC_TYPE };
export function getIsdDetails2b(document) {
  const d = take(document, ISD_KEYS_2B);
  decode(d, doc.DOC_TYPE, ISD_TYPE_2B);
  d[doc.BILL_DATE] = parseDatetime(d[doc.BILL_DATE], true);
  decode(d, doc.ITC_AVAILABILITY, YES_NO);
  d[doc.DOC_VALUE] = isdValue(d);
  return d;
}
export function getAmendedIsdDetails2b(document) {
  const d = addOriginalDetails(getIsdDetails2b(document), document, ISD_ORIG_2B);
  decode(d, doc.ORIGINAL_DOC_TYPE, ISD_TYPE_2B);
  return d;
}

// ---------------- TDS / TCS (2A only) ----------------
const TDS_KEYS = { [raw2a.DEDUCTOR_GSTIN]: doc.SUPPLIER_GSTIN, [raw2a.DEDUCTOR_NAME]: doc.SUPPLIER_NAME, [raw2a.DEDUCTION_MONTH]: doc.SUP_RETURN_PERIOD, [raw2a.DEDUCTED_VALUE]: doc.TAXABLE_VALUE, [raw2a.IGST]: doc.IGST, [raw2a.CGST]: doc.CGST, [raw2a.SGST]: doc.SGST };
const TCS_KEYS = { [raw2a.ECOM_GSTIN]: doc.SUPPLIER_GSTIN, [raw2a.TCS_TAXABLE_VALUE]: doc.TAXABLE_VALUE, [raw2a.IGST]: doc.IGST, [raw2a.CGST]: doc.CGST, [raw2a.SGST]: doc.SGST, [raw2a.CESS]: doc.CESS, [raw2a.SUPPLY_VALUE]: doc.DOC_VALUE };
export function getTdsDetails(r) { const d = take(r, TDS_KEYS); d[doc.DOC_VALUE] = d[doc.TAXABLE_VALUE]; return d; }
export function getTcsDetails(r, gstr) { const d = take(r, TCS_KEYS); d[doc.SUP_RETURN_PERIOD] = gstr.returnPeriod; return d; }

/** category: [getDetails, list key or null for flat records, hasItems] */
export const SECTIONS_2A = {
  B2B: [getInvoiceDetails2a, raw2a.INVOICES, true], B2BA: [getAmendedInvoiceDetails2a, raw2a.INVOICES, true],
  CDNR: [getNoteDetails2a, raw2a.NOTES, true], CDNRA: [getAmendedNoteDetails2a, raw2a.NOTES, true],
  ISD: [getIsdDetails2a, raw2a.ISD_DOCS, false], ISDA: [getIsdDetails2a, raw2a.ISD_DOCS, false],
  IMPG: [getEntryDetails2a, null, false], IMPGSEZ: [getSezEntryDetails2a, null, false],
  ECOM: [getInvoiceDetails2a, raw2a.INVOICES, true], ECOMA: [getAmendedInvoiceDetails2a, raw2a.INVOICES, true],
  TDS: [getTdsDetails, null, false], TCS: [getTcsDetails, null, false],
};
export const SECTIONS_2B = {
  B2B: [getInvoiceDetails2b, raw2b.INVOICES, true], B2BA: [getAmendedInvoiceDetails2b, raw2b.INVOICES, true],
  CDNR: [getNoteDetails2b, raw2b.NOTES, true], CDNRA: [getAmendedNoteDetails2b, raw2b.NOTES, true],
  ISD: [getIsdDetails2b, raw2b.ISD_DOCS, false], ISDA: [getAmendedIsdDetails2b, raw2b.ISD_DOCS, false],
  ECOM: [getInvoiceDetails2b, raw2b.INVOICES, true], ECOMA: [getAmendedInvoiceDetails2b, raw2b.INVOICES, true],
  IMPG: [getEntryDetails2b, null, false], IMPGSEZ: [getEntryDetails2b, raw2b.BOE_DOCS, false],
};
