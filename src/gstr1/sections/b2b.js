/** Port of sections/b2b.py — invoices to registered buyers, SEZ and deemed exports (table 4). */
import { B2BInvoiceType, SubCategory } from '../fields.js';
import * as s from './shared.js';

const { doc, item, raw } = s;
export const KEYS = {
  [raw.FLAG]: doc.FLAG, [raw.DOC_NUMBER]: doc.DOC_NUMBER, [raw.DOC_DATE]: doc.DOC_DATE, [raw.DOC_VALUE]: doc.DOC_VALUE,
  [raw.POS]: doc.POS, [raw.REVERSE_CHARGE]: doc.REVERSE_CHARGE, [raw.INVOICE_TYPE]: doc.DOC_TYPE, [raw.DIFF_PERCENTAGE]: doc.DIFF_PERCENTAGE,
  [raw.ITEMS]: doc.ITEMS, [raw.ITEM_DETAILS]: item.ITEM_DETAILS, [raw.TAX_RATE]: item.TAX_RATE, [raw.TAXABLE_VALUE]: item.TAXABLE_VALUE,
  [raw.IGST]: item.IGST, [raw.CGST]: item.CGST, [raw.SGST]: item.SGST, [raw.CESS]: item.CESS,
};
export const INVOICE_TYPES = { R: B2BInvoiceType.R, SEWP: B2BInvoiceType.SEWP, SEWOP: B2BInvoiceType.SEWOP, DE: B2BInvoiceType.DE };
export const INVOICE_CODES = s.flip(INVOICE_TYPES);
const SUBCATEGORY_OF = { SEWP: SubCategory.SEZWP, SEWOP: SubCategory.SEZWOP, DE: SubCategory.DE };
const ITEM_DEFAULTS = Object.fromEntries(Object.keys(s.ITEM_TOTALS).map((k) => [k, 0]));
const MONEY = [raw.DOC_VALUE, raw.DIFF_PERCENTAGE];
const ITEM_MONEY = [raw.TAXABLE_VALUE, raw.IGST, raw.CGST, raw.SGST, raw.CESS];

export function subcategoryOf(inv) {
  if (Object.hasOwn(SUBCATEGORY_OF, inv[raw.INVOICE_TYPE])) return SUBCATEGORY_OF[inv[raw.INVOICE_TYPE]];
  if (inv[raw.REVERSE_CHARGE] === 'Y') return SubCategory.B2B_REVERSE_CHARGE;
  return SubCategory.B2B_REGULAR;
}

export function toCanonical(govData, { partyLookup } = {}) {
  const names = {}; const output = {};
  const buyer = (g) => ({ [doc.CUST_GSTIN]: g[raw.CUST_GSTIN], [doc.CUST_NAME]: s.customerName(g[raw.CUST_GSTIN], names, partyLookup), [doc.ERROR_CD]: g[raw.ERROR_CD], [doc.ERROR_MSG]: g[raw.ERROR_MSG] });
  const read = (inv, header) => {
    const row = s.dropFlag(s.withDefaults(s.pick(inv, KEYS), header));
    s.convert(row, doc.DOC_DATE, s.dateFromGov);
    s.convert(row, doc.POS, s.posFromGov);
    s.remap(row, doc.DOC_TYPE, INVOICE_TYPES);
    s.convert(row, doc.ITEMS, (items) => s.wrappedItemsFromGov(items, KEYS, ITEM_DEFAULTS));
    s.addItemTotals(row, row[doc.ITEMS], s.ITEM_TOTALS);
    return [subcategoryOf(inv), row];
  };
  for (const [sub, row] of s.rowsFromGroups(govData, raw.INVOICES, buyer, read)) (output[sub] ||= {})[row[doc.DOC_NUMBER]] = row;
  return output;
}

export function toGov(rows) {
  const write = (row) => {
    const out = s.roundMoney(s.pickBack(row, KEYS), MONEY);
    s.convert(out, raw.DOC_DATE, s.dateToGov);
    s.convert(out, raw.POS, s.posToGov);
    s.remap(out, raw.INVOICE_TYPE, INVOICE_CODES);
    s.convert(out, raw.ITEMS, (items) => s.wrappedItemsToGov(items, KEYS, ITEM_MONEY));
    return s.dropZeroDiff(out);
  };
  return s.groupsFromRows(rows, (r) => r[doc.CUST_GSTIN], (r) => ({ [raw.CUST_GSTIN]: r[doc.CUST_GSTIN] }), raw.INVOICES, write);
}
