/** Port of sections/b2cs.py — small sales to unregistered buyers (table 7). */
import { SubCategory } from '../fields.js';
import * as s from './shared.js';

const { doc, raw } = s;
const SUBCATEGORY = SubCategory.B2CS;
const KEYS = {
  [raw.FLAG]: doc.FLAG, [raw.TAXABLE_VALUE]: doc.TAXABLE_VALUE, [raw.TYPE]: doc.DOC_TYPE, [raw.DIFF_PERCENTAGE]: doc.DIFF_PERCENTAGE,
  [raw.POS]: doc.POS, [raw.TAX_RATE]: doc.TAX_RATE, [raw.IGST]: doc.IGST, [raw.CGST]: doc.CGST, [raw.SGST]: doc.SGST,
  [raw.CESS]: doc.CESS, [raw.ERROR_CD]: doc.ERROR_CD, [raw.ERROR_MSG]: doc.ERROR_MSG,
};
const MONEY = [raw.TAXABLE_VALUE, raw.DIFF_PERCENTAGE, raw.IGST, raw.CGST, raw.SGST, raw.CESS];
/** Python str(flt(x)) -> "5.0" */
export const pyFloatStr = (v) => { const n = Number(v) || 0; return Number.isInteger(n) ? `${n}.0` : String(n); };
export const groupKey = (row) => [row[doc.POS] || '', pyFloatStr(row[doc.TAX_RATE] ?? '')].join(' - ');

export function toCanonical(govData) {
  const output = {};
  for (const e of govData) {
    const row = s.dropFlag(s.pick(e, KEYS));
    s.convert(row, doc.POS, s.posFromGov);
    (output[groupKey(row)] ||= []).push(row);
  }
  return { [SUBCATEGORY]: output };
}

export function toGov(rows, companyGstin = '') {
  return rows.map((row) => {
    const out = s.roundMoney(s.pickBack(row, KEYS), MONEY);
    s.convert(out, raw.POS, s.posToGov);
    s.dropZeroDiff(out);
    out[raw.SUPPLY_TYPE] = s.supplyType(out[raw.POS], companyGstin);
    return out;
  });
}
