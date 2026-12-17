/** Port of sections/supecom.py — supplies through e-commerce operators (table 14). */
import { SubCategory } from '../fields.js';
import * as s from './shared.js';

const { doc, raw } = s;
const KEYS = {
  [raw.ECOMMERCE_GSTIN]: doc.ECOMMERCE_GSTIN, [raw.NET_TAXABLE_VALUE]: doc.TAXABLE_VALUE, [raw.ECOM_IGST]: doc.IGST,
  [raw.ECOM_CGST]: doc.CGST, [raw.ECOM_SGST]: doc.SGST, [raw.ECOM_CESS]: doc.CESS, [raw.FLAG]: doc.FLAG,
};
const SECTIONS = { [raw.SUPECOM_52]: SubCategory.SUPECOM_52, [raw.SUPECOM_9_5]: SubCategory.SUPECOM_9_5 };
const SECTION_KEYS = s.flip(SECTIONS);
const MONEY = [raw.NET_TAXABLE_VALUE];

export function toCanonical(govData) {
  const output = {};
  for (const [section, entries] of Object.entries(govData)) {
    const sub = SECTIONS[section] ?? section;
    output[sub] = Object.fromEntries(entries.map((e) => [e[raw.ECOMMERCE_GSTIN] ?? '', s.dropFlag(s.withDefaults(s.pick(e, KEYS), { [doc.DOC_TYPE]: sub }))]));
  }
  return output;
}

export function toGov(rows) {
  const output = {};
  for (const row of rows) {
    const sub = row[doc.DOC_TYPE];
    (output[SECTION_KEYS[sub] ?? sub] ||= []).push(s.roundMoney(s.pickBack(row, KEYS), MONEY));
  }
  return output;
}
