/** Port of sections/hsn.py — quantity and tax per HSN, split B2B/B2C (table 12). */
import { SubCategory } from '../fields.js';
import * as s from './shared.js';
import { pyFloatStr } from './b2cs.js';

const { doc, item, raw } = s;
const KEYS = {
  [raw.HSN_CODE]: doc.HSN_CODE, [raw.DESCRIPTION]: doc.DESCRIPTION, [raw.UOM]: doc.UOM, [raw.QUANTITY]: doc.QUANTITY,
  [raw.TAXABLE_VALUE]: doc.TAXABLE_VALUE, [raw.IGST]: doc.IGST, [raw.CGST]: doc.CGST, [raw.SGST]: doc.SGST,
  [raw.CESS]: doc.CESS, [raw.TAX_RATE]: item.TAX_RATE,
};
const SECTIONS = { [raw.HSN_B2B]: SubCategory.HSN_B2B, [raw.HSN_B2C]: SubCategory.HSN_B2C, [raw.HSN_DATA]: SubCategory.HSN };
const SECTION_KEYS = s.flip(SECTIONS);
const VALUE_PARTS = [doc.TAXABLE_VALUE, doc.IGST, doc.CGST, doc.SGST, doc.CESS];
const MONEY = [raw.QUANTITY, raw.TAXABLE_VALUE, raw.IGST, raw.CGST, raw.SGST, raw.CESS];
export const HSN_DESCRIPTION_LIMIT = 30;
export const truncateHsnDescription = (d) => [...d.trim()].slice(0, HSN_DESCRIPTION_LIMIT).join('').trimEnd();
const groupKey = (e) => [e[raw.HSN_CODE] ?? '', s.uomFromGov(e[raw.UOM] ?? ''), pyFloatStr(e[raw.TAX_RATE])].join(' - ');

export function toCanonical(govData) {
  const output = {};
  for (const payload of Array.isArray(govData) ? govData : [govData]) {
    const errors = { [doc.ERROR_CD]: payload[raw.ERROR_CD], [doc.ERROR_MSG]: payload[raw.ERROR_MSG] };
    for (const [section, entries] of Object.entries(payload)) {
      if (!Object.hasOwn(SECTIONS, section)) continue;
      const sub = SECTIONS[section]; const rows = {};
      for (const e of entries) {
        const row = s.withDefaults(s.pick(e, KEYS), { ...errors, [doc.DOC_TYPE]: sub });
        s.convert(row, doc.UOM, s.uomFromGov);
        row[doc.DOC_VALUE] = s.sumMoney(row, VALUE_PARTS);
        const msg = (row[doc.ERROR_MSG] || '').trim();
        if (msg && row[doc.HSN_CODE]) row[doc.ERROR_MSG] = `HSN Code: ${row[doc.HSN_CODE]} - ${msg}`;
        rows[groupKey(e)] = row;
      }
      Object.assign((output[sub] ||= {}), rows);
    }
  }
  return output;
}

export function toGov(rows) {
  const output = {}; const counts = {};
  for (const row of rows) {
    const sub = row[doc.DOC_TYPE] || SubCategory.HSN;
    const section = SECTION_KEYS[sub] ?? sub;
    counts[section] = (counts[section] || 0) + 1;
    const out = s.roundMoney(s.withDefaults(s.pickBack(row, KEYS), { [raw.INDEX]: counts[section] }), MONEY);
    s.convert(out, raw.UOM, (u) => s.uomToGov(u, row[doc.HSN_CODE]));
    s.convert(out, raw.DESCRIPTION, truncateHsnDescription);
    (output[section] ||= []).push(out);
  }
  return output;
}
