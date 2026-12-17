/** Port of sections/cdnur.py — notes to unregistered buyers and exports (table 9B). */
import { SubCategory } from '../fields.js';
import * as s from './shared.js';
import { NOTE_CODES, NOTE_TYPES, sign } from './cdnr.js';

const { doc, item, raw } = s;
const SUBCATEGORY = SubCategory.CDNUR;
const KEYS = {
  [raw.FLAG]: doc.FLAG, [raw.TYPE]: doc.DOC_TYPE, [raw.NOTE_TYPE]: doc.TRANSACTION_TYPE, [raw.NOTE_NUMBER]: doc.DOC_NUMBER,
  [raw.NOTE_DATE]: doc.DOC_DATE, [raw.DOC_VALUE]: doc.DOC_VALUE, [raw.POS]: doc.POS, [raw.DIFF_PERCENTAGE]: doc.DIFF_PERCENTAGE,
  [raw.ITEMS]: doc.ITEMS, [raw.TAX_RATE]: item.TAX_RATE, [raw.TAXABLE_VALUE]: item.TAXABLE_VALUE, [raw.IGST]: item.IGST,
  [raw.CESS]: item.CESS, [raw.ERROR_CD]: doc.ERROR_CD, [raw.ERROR_MSG]: doc.ERROR_MSG,
};
const EXPORT_TYPES = ['EXPWP', 'EXPWOP'];
const ITEM_DEFAULTS = Object.fromEntries(Object.keys(s.ITEM_TOTALS_IGST).map((k) => [k, 0]));
const ITEM_AMOUNTS = Object.keys(ITEM_DEFAULTS);
const MONEY = [raw.DOC_VALUE, raw.DIFF_PERCENTAGE];
const ITEM_MONEY = [raw.TAXABLE_VALUE, raw.IGST, raw.CESS];

export function toCanonical(govData) {
  const output = {};
  for (const note of govData) {
    const m = sign(note[raw.NOTE_TYPE]);
    const row = s.dropFlag(s.pick(note, KEYS));
    s.remap(row, doc.TRANSACTION_TYPE, NOTE_TYPES);
    s.convert(row, doc.DOC_DATE, s.dateFromGov);
    s.convert(row, doc.POS, s.posFromGov);
    s.flipSigns(row, m, [doc.DOC_VALUE]);
    row[doc.ITEMS] = s.wrappedItemsFromGov(note[raw.ITEMS], KEYS, ITEM_DEFAULTS).map((l) => s.flipSigns(l, m, ITEM_AMOUNTS));
    s.addItemTotals(row, row[doc.ITEMS], s.ITEM_TOTALS_IGST);
    output[row[doc.DOC_NUMBER]] = row;
  }
  return { [SUBCATEGORY]: output };
}

export function toGov(rows) {
  return rows.map((row) => {
    const out = s.roundMoney(s.absAmounts(s.pickBack(row, KEYS), [raw.DOC_VALUE]), MONEY);
    s.remap(out, raw.NOTE_TYPE, NOTE_CODES);
    s.convert(out, raw.NOTE_DATE, s.dateToGov);
    s.convert(out, raw.POS, s.posToGov);
    if (EXPORT_TYPES.includes(row[doc.DOC_TYPE])) delete out[raw.POS];
    const items = row[doc.ITEMS].map((l) => s.absAmounts({ ...l }, ITEM_AMOUNTS));
    out[raw.ITEMS] = s.wrappedItemsToGov(items, KEYS, ITEM_MONEY);
    return s.dropZeroDiff(out);
  });
}
