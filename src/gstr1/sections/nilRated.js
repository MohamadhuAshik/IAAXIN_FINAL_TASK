/** Port of sections/nil_rated.py — nil rated, exempted and non-GST supplies (table 8). */
import { NilRatedCategory, SubCategory } from '../fields.js';
import * as s from './shared.js';

const { doc, raw } = s;
const SUBCATEGORY = SubCategory.NIL_EXEMPT;
const KEYS = { [raw.SUPPLY_TYPE]: doc.DOC_TYPE, [raw.EXEMPTED_AMOUNT]: doc.EXEMPTED_AMOUNT, [raw.NIL_RATED_AMOUNT]: doc.NIL_RATED_AMOUNT, [raw.NON_GST_AMOUNT]: doc.NON_GST_AMOUNT };
const SUPPLY_TYPES = { INTRB2B: NilRatedCategory.INTER_B2B, INTRB2C: NilRatedCategory.INTER_B2C, INTRAB2B: NilRatedCategory.INTRA_B2B, INTRAB2C: NilRatedCategory.INTRA_B2C };
const SUPPLY_CODES = s.flip(SUPPLY_TYPES);
const AMOUNTS = [doc.EXEMPTED_AMOUNT, doc.NIL_RATED_AMOUNT, doc.NON_GST_AMOUNT];
const MONEY = [raw.EXEMPTED_AMOUNT, raw.NIL_RATED_AMOUNT, raw.NON_GST_AMOUNT];

export function toCanonical(govData) {
  const output = {};
  const header = { [doc.ERROR_CD]: govData[raw.ERROR_CD], [doc.ERROR_MSG]: govData[raw.ERROR_MSG] };
  for (const e of govData[raw.INVOICES]) {
    const row = s.withDefaults(s.pick(e, KEYS), header);
    s.remap(row, doc.DOC_TYPE, SUPPLY_TYPES);
    if (AMOUNTS.every((f) => !row[f])) continue;
    row[doc.TAXABLE_VALUE] = s.sumMoney(row, AMOUNTS);
    (output[row[doc.DOC_TYPE]] ||= []).push(row);
  }
  return { [SUBCATEGORY]: output };
}

export function toGov(rows) {
  return { [raw.INVOICES]: rows.map((row) => { const out = s.roundMoney(s.pickBack(row, KEYS), MONEY); s.remap(out, raw.SUPPLY_TYPE, SUPPLY_CODES); return out; }) };
}
