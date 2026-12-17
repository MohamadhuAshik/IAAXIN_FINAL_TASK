/**
 * GSTR-1: books vs what is on the portal. Port of generate_gstr_1.py ReconcileGSTR1
 * (get_reconcile_gstr1_data, get_reconciled_row, get_empty_row, comparable_books_values) and
 * the upload-status marking it does on books rows. Verified against upstream (test/gstr1-books.test.js).
 */
import { SubCategory, DocField as doc } from './fields.js';
import { bankersRoundingLegacy, pySum } from '../util/rounding.js';

const IGNORED = new Set([doc.TAX_RATE, doc.DOC_VALUE]);
const UNREQUIRED = new Set([doc.TRANSACTION_TYPE, doc.DOC_NUMBER, doc.DOC_DATE, doc.CUST_GSTIN, doc.CUST_NAME, doc.REVERSE_CHARGE]);
const isNum = (v) => typeof v === 'number' || typeof v === 'boolean';
/** Python str.title() over unscrub's output */
const unscrub = (t) => t.replace(/[_-]/g, ' ').toLowerCase().replace(/(^|[^a-z])([a-z])/g, (m, p, c) => p + c.toUpperCase());

function emptyRow(row, unrequired) {
  const e = { ...row };
  for (const [k, v] of Object.entries(e)) {
    if (IGNORED.has(k)) continue;
    if (unrequired && unrequired.has(k)) { e[k] = null; continue; }
    if (isNum(v)) e[k] = 0;
    if (k === 'items') e[k] = [{}];
  }
  return e;
}
function aggregate(invoices) {
  const keys = Object.entries(invoices[0]).filter(([k, v]) => isNum(v) && !IGNORED.has(k)).map(([k]) => k);
  const agg = { ...invoices[0] };
  for (const k of keys) agg[k] = pySum(invoices.map((i) => Number(i[k]) || 0));
  return agg;
}
function comparableBooks(row) {
  if (!(doc.DRAFT_COUNT in row)) return row;
  const { [doc.DRAFT_COUNT]: draft, ...rest } = row;
  rest[doc.CANCELLED_COUNT] = (rest[doc.CANCELLED_COUNT] || 0) + (draft || 0);
  return rest;
}

/** get_reconciled_row: difference between books and portal, or undefined when they match */
export function reconciledRow(booksRow, govRow) {
  const isList = Array.isArray(govRow || booksRow);
  let rec;
  if (isList) {
    rec = emptyRow(govRow ? govRow[0] : booksRow[0], UNREQUIRED);
    govRow = govRow ? govRow[0] : {};
    booksRow = booksRow ? aggregate(booksRow) : {};
  } else {
    rec = emptyRow(govRow || booksRow);
    govRow = govRow || {}; booksRow = booksRow || {};
  }
  rec.match_status = 'Matched'; rec.differences = [];
  if (!Object.keys(govRow).length) rec.match_status = 'Missing in GSTR-1';
  if (!Object.keys(booksRow).length) rec.match_status = 'Missing in Books';
  const books = comparableBooks(booksRow);
  const amountKeys = new Set();
  for (const r of [rec, books, govRow]) for (const [k, v] of Object.entries(r)) if (isNum(v)) amountKeys.add(k);
  const order = [...Object.keys(rec), ...[...amountKeys].filter((k) => !(k in rec)).sort()];
  for (const k of order) {
    let different;
    if (amountKeys.has(k) && !IGNORED.has(k)) {
      rec[k] = bankersRoundingLegacy((Number(books[k]) || 0) - (Number(govRow[k]) || 0), 2);
      different = rec[k] !== 0;
    } else if (k === 'customer_gstin' || k === 'place_of_supply') different = (booksRow[k] ?? null) !== (govRow[k] ?? null);
    else continue;
    if (!different) continue;
    if (!rec.match_status.includes('Missing')) { rec.match_status = 'Mismatch'; rec.differences.push(unscrub(k)); }
  }
  rec.differences = rec.differences.join(', ');
  if (rec.match_status === 'Matched') return undefined;
  rec.books = booksRow; rec.gov = govRow;
  return isList ? [rec] : rec;
}

/**
 * get_reconcile_gstr1_data: compares every subcategory; marks books rows Uploaded / Mismatch /
 * Not Uploaded and adds "Missing in Books" placeholders unless the return is filed. Mutates books.
 */
export function reconcileGstr1(govData, booksData, { filingStatus = 'Not Filed' } = {}) {
  const out = {}; const updateBooks = filingStatus !== 'Filed';
  for (const sub of Object.values(SubCategory)) {
    const b = booksData[sub] || {}; const g = govData[sub] || {};
    if (!Object.keys(b).length && !Object.keys(g).length) continue;
    const first = Object.values(b)[0] ?? Object.values(g)[0];
    const isList = Array.isArray(first);
    for (const [k, v] of Object.entries({ ...b })) { // sanitize_books_data
      const vals = isList ? v : [v];
      if (vals[0]?.upload_status === 'Missing in Books') { delete b[k]; continue; }
      for (const r of vals) delete r.upload_status;
    }
    const rec = {};
    for (const [k, bv] of Object.entries(b)) {
      const gv = g[k];
      const r = reconciledRow(bv, gv);
      if (r) rec[k] = r;
      if (!updateBooks) continue;
      for (const row of isList ? bv : [bv]) row.upload_status = !gv ? 'Not Uploaded' : r ? 'Mismatch' : 'Uploaded';
    }
    for (const [k, gv] of Object.entries(g)) {
      if (k in b) continue;
      rec[k] = reconciledRow(undefined, gv);
      if (!updateBooks) continue;
      const empty = { ...emptyRow(isList ? gv[0] : gv), upload_status: 'Missing in Books' };
      b[k] = isList ? [empty] : empty;
    }
    if (updateBooks && !(booksData[sub] && Object.keys(booksData[sub]).length)) booksData[sub] = b;
    if (Object.keys(rec).length) out[sub] = rec;
  }
  return out;
}
