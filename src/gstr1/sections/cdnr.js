/** Port of sections/cdnr.py — credit/debit notes to registered buyers (table 9B). Stored signed, filed unsigned. */
import { CreditDebitNoteType, SubCategory } from '../fields.js';
import * as s from './shared.js';
import { INVOICE_CODES, INVOICE_TYPES } from './b2b.js';

const { doc, item, raw } = s;
const SUBCATEGORY = SubCategory.CDNR;
const LEGACY_INVOICE_CODES = { ...INVOICE_CODES, [SubCategory.DE]: 'DE' };
const KEYS = {
  [raw.FLAG]: doc.FLAG, [raw.NOTE_TYPE]: doc.TRANSACTION_TYPE, [raw.NOTE_NUMBER]: doc.DOC_NUMBER, [raw.NOTE_DATE]: doc.DOC_DATE,
  [raw.POS]: doc.POS, [raw.REVERSE_CHARGE]: doc.REVERSE_CHARGE, [raw.INVOICE_TYPE]: doc.DOC_TYPE, [raw.DOC_VALUE]: doc.DOC_VALUE,
  [raw.DIFF_PERCENTAGE]: doc.DIFF_PERCENTAGE, [raw.ITEMS]: doc.ITEMS, [raw.TAX_RATE]: item.TAX_RATE, [raw.TAXABLE_VALUE]: item.TAXABLE_VALUE,
  [raw.IGST]: item.IGST, [raw.SGST]: item.SGST, [raw.CGST]: item.CGST, [raw.CESS]: item.CESS,
};
export const NOTE_TYPES = { C: CreditDebitNoteType.C, D: CreditDebitNoteType.D };
export const NOTE_CODES = s.flip(NOTE_TYPES);
const ITEM_DEFAULTS = Object.fromEntries(Object.keys(s.ITEM_TOTALS).map((k) => [k, 0]));
const ITEM_AMOUNTS = Object.keys(ITEM_DEFAULTS);
const MONEY = [raw.DOC_VALUE, raw.DIFF_PERCENTAGE];
const ITEM_MONEY = [raw.TAXABLE_VALUE, raw.IGST, raw.SGST, raw.CGST, raw.CESS];
export const sign = (noteType) => (noteType === 'C' ? -1 : 1);

export function toCanonical(govData, { partyLookup } = {}) {
  const names = {}; const output = {};
  const buyer = (g) => ({ [doc.CUST_GSTIN]: g[raw.CUST_GSTIN], [doc.CUST_NAME]: s.customerName(g[raw.CUST_GSTIN], names, partyLookup), [doc.ERROR_CD]: g[raw.ERROR_CD], [doc.ERROR_MSG]: g[raw.ERROR_MSG] });
  const read = (note, header) => {
    const m = sign(note[raw.NOTE_TYPE]);
    const row = s.dropFlag(s.withDefaults(s.pick(note, KEYS), header));
    s.remap(row, doc.TRANSACTION_TYPE, NOTE_TYPES);
    s.remap(row, doc.DOC_TYPE, INVOICE_TYPES);
    s.convert(row, doc.DOC_DATE, s.dateFromGov);
    s.convert(row, doc.POS, s.posFromGov);
    s.flipSigns(row, m, [doc.DOC_VALUE]);
    row[doc.ITEMS] = s.wrappedItemsFromGov(note[raw.ITEMS], KEYS, ITEM_DEFAULTS).map((l) => s.flipSigns(l, m, ITEM_AMOUNTS));
    s.addItemTotals(row, row[doc.ITEMS], s.ITEM_TOTALS);
    return row;
  };
  for (const row of s.rowsFromGroups(govData, raw.NOTE_DETAILS, buyer, read)) output[row[doc.DOC_NUMBER]] = row;
  return { [SUBCATEGORY]: output };
}

export function toGov(rows) {
  const write = (row) => {
    const out = s.roundMoney(s.absAmounts(s.pickBack(row, KEYS), [raw.DOC_VALUE]), MONEY);
    s.remap(out, raw.NOTE_TYPE, NOTE_CODES);
    s.remap(out, raw.INVOICE_TYPE, LEGACY_INVOICE_CODES);
    s.convert(out, raw.NOTE_DATE, s.dateToGov);
    s.convert(out, raw.POS, s.posToGov);
    const items = row[doc.ITEMS].map((l) => s.absAmounts({ ...l }, ITEM_AMOUNTS));
    out[raw.ITEMS] = s.wrappedItemsToGov(items, KEYS, ITEM_MONEY);
    return s.dropZeroDiff(out);
  };
  return s.groupsFromRows(rows, (r) => r[doc.CUST_GSTIN], (r) => ({ [raw.CUST_GSTIN]: r[doc.CUST_GSTIN] }), raw.NOTE_DETAILS, write);
}
