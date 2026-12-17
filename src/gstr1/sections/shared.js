/**
 * Port of india_compliance/gst_india/utils/gstr_1/sections/_shared.py
 */
import { DocField as doc, ItemField as item, RawField as raw } from '../fields.js';
import { STATE_NUMBERS, UOM_MAP, SERVICE_HSN_PREFIX } from '../../constants/index.js';
import { bankersRoundingLegacy, pySum } from '../../util/rounding.js';
import { GstValidationError } from '../../errors.js';
import { pick, pickBack, convert, isBlank } from '../steps.js';

export * from '../steps.js';

export const STATE_NAMES = Object.fromEntries(Object.entries(STATE_NUMBERS).map(([n, num]) => [num, n]));
export const ITEM_TOTALS = { [item.TAXABLE_VALUE]: doc.TAXABLE_VALUE, [item.IGST]: doc.IGST, [item.CGST]: doc.CGST, [item.SGST]: doc.SGST, [item.CESS]: doc.CESS };
export const ITEM_TOTALS_IGST = { [item.TAXABLE_VALUE]: doc.TAXABLE_VALUE, [item.IGST]: doc.IGST, [item.CESS]: doc.CESS };

export function dropFlag(row) { delete row[doc.FLAG]; return row; }
export function dropZeroDiff(row) { if (!row[raw.DIFF_PERCENTAGE]) delete row[raw.DIFF_PERCENTAGE]; return row; }

export const posFromGov = (n) => (STATE_NAMES[n] ? `${n}-${STATE_NAMES[n]}` : n);
export const posToGov = (pos) => pos.split('-')[0];
export const dateFromGov = (v) => { const [d, m, y] = v.split('-'); return `${y}-${m}-${d}`; };
export const dateToGov = (v) => { const [y, m, d] = v.slice(0, 10).split('-'); return `${d}-${m}-${y}`; };

function uomNorm(uom) {
  const u = uom.toUpperCase();
  if (u.includes('-')) return u.split('-')[0];
  if (Object.hasOwn(UOM_MAP, u)) return `${u}-${UOM_MAP[u]}`;
  return `OTH-${UOM_MAP.OTH}`;
}
export const uomFromGov = (uom) => uomNorm(uom);
export function uomToGov(uom, hsnCode) {
  if (uom.toUpperCase().includes('-') && hsnCode && hsnCode.startsWith(SERVICE_HSN_PREFIX)) return 'NA';
  return uomNorm(uom);
}

/** frappe flt(value, 2): signed legacy rounding (NOT the abs-based GST JSON rounding) */
export const money = (v) => bankersRoundingLegacy(Number(v) || 0, 2);
export function roundMoney(row, fields) { for (const f of fields) convert(row, f, money); return row; }
export const sumMoney = (row, fields) => money(pySum(fields.map((f) => row[f] || 0)));
export const sumColumn = (rows, field) => money(pySum(rows.map((r) => r[field] || 0)));

/** Share `total` over `weights` so the rounded pieces add back to it exactly. */
export function split(total, weights) {
  const pieces = [];
  let last = -1;
  weights.forEach((w, i) => { if (w) last = i; });
  if (last === -1) last = weights.length - 1;
  let seen = 0; let done = 0;
  weights.forEach((w, i) => {
    if (i > last) { pieces.push(0); return; }
    seen += w;
    const upto = i === last ? total : money(seen);
    pieces.push(money(upto - done));
    done = upto;
  });
  return pieces;
}

export function flipSigns(row, multiplier, fields) {
  if (multiplier === 1) return row;
  for (const f of fields) if (!isBlank(row[f])) row[f] *= multiplier;
  return row;
}
export function absAmounts(row, fields) { for (const f of fields) convert(row, f, Math.abs); return row; }

export function supplyType(pos, companyGstin) {
  if (!companyGstin) throw new GstValidationError('COMPANY_GSTIN_REQUIRED', 'Company GSTIN is needed to tell an intra-state supply from an inter-state one');
  return pos === companyGstin.slice(0, 2) ? 'INTRA' : 'INTER';
}

/** Name behind a GSTIN; injectable lookup (upstream: get_party_for_gstin) */
export function customerName(gstin, cache, lookup = () => null) {
  if (!Object.hasOwn(cache, gstin)) cache[gstin] = lookup(gstin) || 'Unknown';
  return cache[gstin];
}

export const wrappedItemsFromGov = (items, keys, defaults) => (items || []).map((l) => ({ ...defaults, ...pick(l[raw.ITEM_DETAILS] || {}, keys) }));
export const wrappedItemsToGov = (items, keys, moneyFields) => items.map((l, i) => ({ [raw.INDEX]: i + 1, [raw.ITEM_DETAILS]: roundMoney(pickBack(l, keys), moneyFields) }));
export const flatItemsFromGov = (items, keys, defaults) => (items || []).map((l) => ({ ...defaults, ...pick(l, keys) }));
export const flatItemsToGov = (items, keys, moneyFields) => items.map((l) => roundMoney(pickBack(l, keys), moneyFields));

export { doc, item, raw };
