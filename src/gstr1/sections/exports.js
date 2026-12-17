/** Port of sections/exports.py — exports grouped by tax paid or not (table 6A). */
import { SubCategory } from '../fields.js';
import * as s from './shared.js';

const { doc, item, raw } = s;
const KEYS = {
  [raw.FLAG]: doc.FLAG, [raw.DOC_NUMBER]: doc.DOC_NUMBER, [raw.DOC_DATE]: doc.DOC_DATE, [raw.DOC_VALUE]: doc.DOC_VALUE,
  [raw.SHIPPING_PORT_CODE]: doc.SHIPPING_PORT_CODE, [raw.SHIPPING_BILL_NUMBER]: doc.SHIPPING_BILL_NUMBER,
  [raw.SHIPPING_BILL_DATE]: doc.SHIPPING_BILL_DATE, [raw.ITEMS]: doc.ITEMS, [raw.TAXABLE_VALUE]: item.TAXABLE_VALUE,
  [raw.TAX_RATE]: item.TAX_RATE, [raw.IGST]: item.IGST, [raw.CESS]: item.CESS,
};
const SUBCATEGORY_OF = { WPAY: SubCategory.EXPWP, WOPAY: SubCategory.EXPWOP };
const ITEM_DEFAULTS = Object.fromEntries(Object.keys(s.ITEM_TOTALS_IGST).map((k) => [k, 0]));
const MONEY = [raw.DOC_VALUE];
const ITEM_MONEY = [raw.TAXABLE_VALUE, raw.IGST, raw.CESS];

export function toCanonical(govData) {
  const output = {};
  for (const g of govData) {
    const t = g[raw.EXPORT_TYPE];
    const invoices = (output[SUBCATEGORY_OF[t] ?? t] ||= {});
    const header = { [doc.DOC_TYPE]: t, [doc.ERROR_CD]: g[raw.ERROR_CD], [doc.ERROR_MSG]: g[raw.ERROR_MSG] };
    for (const inv of g[raw.INVOICES] || []) {
      const row = s.dropFlag(s.withDefaults(s.pick(inv, KEYS), header));
      s.convert(row, doc.DOC_DATE, s.dateFromGov);
      s.convert(row, doc.SHIPPING_BILL_DATE, s.dateFromGov);
      s.convert(row, doc.ITEMS, (items) => s.flatItemsFromGov(items, KEYS, ITEM_DEFAULTS));
      s.addItemTotals(row, row[doc.ITEMS], s.ITEM_TOTALS_IGST);
      invoices[row[doc.DOC_NUMBER]] = row;
    }
  }
  return output;
}

export function toGov(rows) {
  const write = (row) => {
    const out = s.roundMoney(s.pickBack(row, KEYS), MONEY);
    s.convert(out, raw.DOC_DATE, s.dateToGov);
    s.convert(out, raw.SHIPPING_BILL_DATE, s.dateToGov);
    s.convert(out, raw.ITEMS, (items) => s.flatItemsToGov(items, KEYS, ITEM_MONEY));
    return out;
  };
  return s.groupsFromRows(rows, (r) => r[doc.DOC_TYPE], (r) => ({ [raw.EXPORT_TYPE]: r[doc.DOC_TYPE] }), raw.INVOICES, write);
}
