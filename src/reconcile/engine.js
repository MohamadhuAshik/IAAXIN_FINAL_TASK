/**
 * Purchase reconciliation matching engine.
 * Port of doctype/purchase_reconciliation_tool/__init__.py: Fields, Rule, MatchStatus,
 * GSTIN_RULES, PAN_RULES, Reconciler.reconcile / reconcile_for_rules / reconcile_for_rule /
 * is_doc_matching / is_field_matching / fuzzy_match / get_amount_difference / get_pan_level_data,
 * and BaseUtil.get_fy / get_cleaner_bill_no / update_cess_amount / update_total_gst_amount.
 *
 * Pure: takes purchase and inward-supply rows, returns the matches. Storage is in ./service.js.
 * Verified against upstream's Reconciler on randomised data (test/reconcile.test.js).
 */
import { partialRatio, WRatio } from './fuzz.js';

export const MatchStatus = {
  EXACT_MATCH: 'Exact Match', SUGGESTED_MATCH: 'Suggested Match', MISMATCH: 'Mismatch',
  MANUAL_MATCH: 'Manual Match', ONLY_IN_2A_2B: 'Only in 2A/2B', ONLY_IN_BOOKS: 'Only in Books',
};
const E = 'Exact Match'; const F = 'Fuzzy Match'; const R = 'Rounding Difference';
const FIELDS11 = ['fy', 'supplier_gstin', 'company_gstin', 'bill_no', 'place_of_supply', 'is_reverse_charge', 'taxable_value', 'cgst', 'sgst', 'igst', 'cess'];
const rule = (status, pairs) => ({ status, rule: pairs });
const r11 = (status, codes) => rule(status, FIELDS11.map((f, i) => [f, codes[i]]).filter(([, c]) => c));

/** GSTIN level, in upstream order (null = field not compared) */
export const GSTIN_RULES = [
  r11(MatchStatus.EXACT_MATCH, [E, E, E, E, E, E, E, E, E, E, E]),
  r11(MatchStatus.SUGGESTED_MATCH, [E, E, E, F, E, E, E, E, E, E, E]),
  r11(MatchStatus.SUGGESTED_MATCH, [E, E, E, E, E, E, R, R, R, R, R]),
  r11(MatchStatus.SUGGESTED_MATCH, [E, E, E, F, E, E, R, R, R, R, R]),
  r11(MatchStatus.MISMATCH, [E, E, null, E, null, null, null, null, null, null, null]),
  r11(MatchStatus.MISMATCH, [E, E, null, F, null, null, null, null, null, null, null]),
  r11(MatchStatus.MISMATCH, [E, E, E, null, E, E, R, R, R, R, R]),
];
/** PAN level: supplier GSTIN differs by definition; compares total GST instead of the split */
export const PAN_RULES = [
  rule(MatchStatus.MISMATCH, [['fy', E], ['company_gstin', E], ['bill_no', E], ['place_of_supply', E], ['is_reverse_charge', E], ['taxable_value', R], ['total_gst', R], ['cess', R]]),
  rule(MatchStatus.MISMATCH, [['fy', E], ['company_gstin', E], ['bill_no', F], ['place_of_supply', E], ['is_reverse_charge', E], ['taxable_value', R], ['total_gst', R], ['cess', R]]),
  rule(MatchStatus.MISMATCH, [['fy', E], ['bill_no', F]]),
  rule(MatchStatus.MISMATCH, [['fy', E], ['company_gstin', E], ['place_of_supply', E], ['is_reverse_charge', E], ['taxable_value', R], ['total_gst', R], ['cess', R]]),
];

/** categories covering more than one document type: [inward doc_type, purchase is_return] */
export const DOC_TYPES_BY_CATEGORY = {
  CDNR: [['Debit Note', 0], ['Credit Note', 1]],
  ISD: [['ISD Invoice', 0], ['ISD Credit Note', 1]], ISDA: [['ISD Invoice', 0], ['ISD Credit Note', 1]],
};
export const CREDIT_NOTE_DOC_TYPES = ['Credit Note', 'ISD Credit Note'];

const day = (d) => Date.parse(`${String(d).slice(0, 10)}T00:00:00Z`) / 86400000;
const daysApart = (a, b) => Math.abs(day(a) - day(b));

/** BaseUtil.get_fy */
export function getFy(date) {
  if (!date) return undefined;
  const [y, m] = String(date).slice(0, 10).split('-').map(Number);
  return m < 4 ? `${y - 1}-${y}` : `${y}-${y + 1}`;
}

/** BaseUtil.get_cleaner_bill_no: drop the financial year and separators, then leading zeros */
export function getCleanerBillNo(billNo, fy) {
  const [a, b] = fy.split('-');
  const list = [`${a}-${b}`, `${a}/${b}`, `${a}${b}`, `${a}-${b.slice(2)}`, `${a}/${b.slice(2)}`, `${a}${b.slice(2)}`,
    `${a.slice(2)}-${b.slice(2)}`, `${a.slice(2)}/${b.slice(2)}`, `${a.slice(2)}${b.slice(2)}`, '/', '-'];
  let inv = billNo;
  for (const r of list) inv = inv.split(r).join(' ');
  return inv.split(/\s+/).filter(Boolean).join(' ').replace(/^0+/, '');
}

function fuzzyMatch(p, s) {
  if (!p.bill_no || !s.bill_no) return false;
  if (daysApart(p.bill_date, s.bill_date) > 10) return false;
  p._bill_no ||= getCleanerBillNo(p.bill_no, p.fy);
  s._bill_no ||= getCleanerBillNo(s.bill_no, s.fy);
  if (partialRatio(p._bill_no, s._bill_no) === 100) return true;
  return WRatio(p._bill_no, s._bill_no) >= 90.0; // process.extractOne(query, [choice])[1]
}

function amountDifference(p, s, field) {
  if (field === 'cess' && p.cess_non_advol) { p.cess = (p.cess ?? 0) + (p.cess_non_advol ?? 0); p.cess_non_advol = 0; }
  if (field === 'total_gst') {
    for (const d of [p, s]) if (!d.total_gst) d.total_gst = d.cgst + d.sgst + d.igst;
  }
  return Math.abs((p[field] ?? 0) - (s[field] ?? 0));
}

function isFieldMatching(p, s, field, r) {
  if (r === E) return (p[field] || '') === (s[field] || ''); // None == ""
  if (r === F) return fuzzyMatch(p, s);
  if (r === R) return amountDifference(p, s, field) <= 1;
  throw new Error(`Invalid rule ${r} for field ${field}`);
}

/**
 * Reconciler.reconcile_for_rule. purchases / supplies: Map(key -> Map(name -> row)), mutated
 * (matched rows are removed so each matches once). Returns [{match_status, purchase, supply, doctype}].
 */
export function reconcileForRule(purchases, supplies, status, rules, category) {
  const matches = [];
  const hasBillNo = rules.some(([f]) => f === 'bill_no');
  for (const [key, pMap] of purchases) {
    const sMap = supplies.get(key);
    if (!sMap || !sMap.size) continue;
    for (const [pName, p] of [...pMap]) {
      for (const [sName, s] of [...sMap]) {
        if (!hasBillNo && category !== 'CDNR' && daysApart(p.bill_date, s.bill_date) > 10) continue;
        if (!rules.every(([f, r]) => isFieldMatching(p, s, f, r))) continue;
        matches.push({ match_status: status, purchase: p.name, supply: s.name, doctype: p.doctype });
        pMap.delete(pName); sMap.delete(sName);
        break;
      }
    }
  }
  return matches;
}

export function reconcileForRules(rules, purchases, supplies, category) {
  const hasAny = (m) => m.size > 0; // Python: `if not (purchases and inward_supplies)` on the dicts
  if (!(hasAny(purchases) && hasAny(supplies))) return [];
  return rules.flatMap((r) => reconcileForRule(purchases, supplies, r.status, r.rule, category));
}

/** Reconciler.get_pan_level_data: regroup by PAN (gstin[2:-3]) */
export function getPanLevelData(data) {
  const out = new Map();
  for (const [gstin, invoices] of data) {
    if (!gstin) continue;
    const pan = gstin.slice(2, -3);
    if (!out.has(pan)) out.set(pan, new Map());
    for (const [k, v] of invoices) out.get(pan).set(k, v);
  }
  return out;
}

/** BaseUtil.get_dict_for_key('supplier_gstin', rows) with insertion order kept */
export function bySupplier(rows) {
  const m = new Map();
  for (const r of rows) {
    const k = r.supplier_gstin;
    if (!m.has(k)) m.set(k, new Map());
    m.get(k).set(r.name, r);
  }
  return m;
}

/**
 * Reconciler.reconcile for one category, given loaders for the unmatched rows.
 * @param {string} category e.g. 'B2B'
 * @param {(isReturn:0|1)=>object[]} loadPurchases  purchases (fy set) not yet matched
 * @param {(docType:string|null)=>object[]} loadSupplies inward supplies (fy set, credit notes negative)
 */
export function reconcileCategory(category, loadPurchases, loadSupplies) {
  const out = [];
  for (const [docType, isReturn] of DOC_TYPES_BY_CATEGORY[category] ?? [[null, 0]]) {
    let purchases = bySupplier(loadPurchases(isReturn));
    let supplies = bySupplier(loadSupplies(docType));
    out.push(...reconcileForRules(GSTIN_RULES, purchases, supplies, category));
    if (['IMPG', 'ISD', 'ISDA'].includes(category)) continue;
    purchases = getPanLevelData(purchases);
    supplies = getPanLevelData(supplies);
    out.push(...reconcileForRules(PAN_RULES, purchases, supplies, category));
  }
  return out;
}
