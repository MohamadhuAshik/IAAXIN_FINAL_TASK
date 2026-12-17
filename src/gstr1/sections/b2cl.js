/** Port of sections/b2cl.py — large invoices to unregistered buyers (table 5). */
import { SubCategory } from '../fields.js';
import * as s from './shared.js';

const { doc, item, raw } = s;
const SUBCATEGORY = SubCategory.B2CL;
const KEYS = {
  [raw.FLAG]: doc.FLAG, [raw.DOC_NUMBER]: doc.DOC_NUMBER, [raw.DOC_DATE]: doc.DOC_DATE, [raw.DOC_VALUE]: doc.DOC_VALUE,
  [raw.DIFF_PERCENTAGE]: doc.DIFF_PERCENTAGE, [raw.ITEMS]: doc.ITEMS, [raw.ITEM_DETAILS]: item.ITEM_DETAILS,
  [raw.TAX_RATE]: item.TAX_RATE, [raw.TAXABLE_VALUE]: item.TAXABLE_VALUE, [raw.IGST]: item.IGST, [raw.CESS]: item.CESS,
};
const ITEM_DEFAULTS = Object.fromEntries(Object.keys(s.ITEM_TOTALS_IGST).map((k) => [k, 0]));
const MONEY = [raw.DOC_VALUE, raw.DIFF_PERCENTAGE];
const ITEM_MONEY = [raw.TAXABLE_VALUE, raw.IGST, raw.CESS];

export function toCanonical(govData) {
  const output = {};
  const state = (g) => ({ [doc.POS]: s.posFromGov(g[raw.POS]), [doc.DOC_TYPE]: SUBCATEGORY, [doc.ERROR_CD]: g[raw.ERROR_CD], [doc.ERROR_MSG]: g[raw.ERROR_MSG] });
  const read = (inv, header) => {
    const row = s.dropFlag(s.withDefaults(s.pick(inv, KEYS), header));
    s.convert(row, doc.DOC_DATE, s.dateFromGov);
    s.convert(row, doc.ITEMS, (items) => s.wrappedItemsFromGov(items, KEYS, ITEM_DEFAULTS));
    s.addItemTotals(row, row[doc.ITEMS], s.ITEM_TOTALS_IGST);
    return row;
  };
  for (const row of s.rowsFromGroups(govData, raw.INVOICES, state, read)) output[row[doc.DOC_NUMBER]] = row;
  return { [SUBCATEGORY]: output };
}

export function toGov(rows) {
  const write = (row) => {
    const out = s.roundMoney(s.pickBack(row, KEYS), MONEY);
    s.convert(out, raw.DOC_DATE, s.dateToGov);
    s.convert(out, raw.ITEMS, (items) => s.wrappedItemsToGov(items, KEYS, ITEM_MONEY));
    return s.dropZeroDiff(out);
  };
  return s.groupsFromRows(rows, (r) => r[doc.POS], (r) => ({ [raw.POS]: s.posToGov(r[doc.POS]) }), raw.INVOICES, write);
}
