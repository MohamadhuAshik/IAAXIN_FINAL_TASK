/** Port of sections/advances.py — advances received (11A) and adjusted (11B). */
import { SubCategory } from '../fields.js';
import * as s from './shared.js';
import { pyFloatStr } from './b2cs.js';

const { doc, item, raw } = s;
const RECEIVED = 1; const ADJUSTED = -1;
const KEYS = {
  [raw.FLAG]: doc.FLAG, [raw.POS]: doc.POS, [raw.DIFF_PERCENTAGE]: doc.DIFF_PERCENTAGE, [raw.ITEMS]: doc.ITEMS,
  [raw.TAX_RATE]: item.TAX_RATE, [raw.ADVANCE_AMOUNT]: doc.TAXABLE_VALUE, [raw.IGST]: doc.IGST, [raw.CGST]: doc.CGST,
  [raw.SGST]: doc.SGST, [raw.CESS]: doc.CESS, [raw.ERROR_CD]: doc.ERROR_CD, [raw.ERROR_MSG]: doc.ERROR_MSG,
};
const AMOUNTS = [doc.IGST, doc.CESS, doc.CGST, doc.SGST, doc.TAXABLE_VALUE];
const ITEM_DEFAULTS = Object.fromEntries(AMOUNTS.map((k) => [k, 0]));
const GOV_ITEM_FIELDS = [raw.IGST, raw.CESS, raw.CGST, raw.SGST, raw.ADVANCE_AMOUNT, raw.TAX_RATE];
const MONEY = [raw.DIFF_PERCENTAGE, raw.ADVANCE_AMOUNT, raw.IGST, raw.CGST, raw.SGST, raw.CESS];
const groupKey = (row) => [row[doc.POS] || '', pyFloatStr(row[item.TAX_RATE] ?? '')].join(' - ');

function toCanonical(govData, multiplier) {
  const output = {};
  for (const e of govData) {
    const row = s.dropFlag(s.pick(e, KEYS));
    s.convert(row, doc.POS, s.posFromGov);
    const items = row[doc.ITEMS] || []; delete row[doc.ITEMS];
    for (const line of s.flatItemsFromGov(items, KEYS, ITEM_DEFAULTS)) {
      s.flipSigns(line, multiplier, AMOUNTS);
      output[groupKey({ ...row, ...line })] = [{ ...row, ...line }];
    }
  }
  return output;
}

function toGov(rows, companyGstin, multiplier) {
  const byPos = new Map();
  for (const r of rows) {
    const row = s.flipSigns({ ...r }, multiplier, AMOUNTS);
    const out = s.dropZeroDiff(s.roundMoney(s.pickBack(row, KEYS), MONEY));
    s.convert(out, raw.POS, s.posToGov);
    out[raw.SUPPLY_TYPE] = s.supplyType(out[raw.POS], companyGstin);
    // Python: {field: out.pop(field) for field in GOV_ITEM_FIELDS} -> KeyError if absent; rows always carry them
    const line = Object.fromEntries(GOV_ITEM_FIELDS.map((f) => { const v = out[f]; delete out[f]; return [f, v]; }));
    if (!byPos.has(row[doc.POS])) byPos.set(row[doc.POS], out);
    (byPos.get(row[doc.POS])[raw.ITEMS] ||= []).push(line);
  }
  return [...byPos.values()];
}

export const receivedToCanonical = (g) => ({ [SubCategory.AT]: toCanonical(g, RECEIVED) });
export const receivedToGov = (rows, gstin = '') => toGov(rows, gstin, RECEIVED);
export const adjustedToCanonical = (g) => ({ [SubCategory.TXP]: toCanonical(g, ADJUSTED) });
export const adjustedToGov = (rows, gstin = '') => toGov(rows, gstin, ADJUSTED);
