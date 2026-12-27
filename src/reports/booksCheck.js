/**
 * Nightly books check (risk R9): GST returns are built from gst_transactions, so they must agree
 * with NDE Books' own ledger. NDE Books sends its per-document GST totals; this compares them with
 * what GST core holds and reports missing documents and amount differences per GSTIN and period.
 * Run it from a Temporal schedule each night and before every filing; `assertBooksInSync` is the
 * filing guard.
 */
import { bankersRoundingLegacy } from '../util/rounding.js';
import { GstValidationError } from '../errors.js';

const r2 = (v) => bankersRoundingLegacy(Number(v) || 0, 2);
const FIELDS = ['taxable_value', 'igst', 'cgst', 'sgst', 'cess'];

/** GST core's view of one stored document, in the ledger's shape */
export function coreTotals(d) {
  const items = Array.isArray(d.items) ? d.items : [];
  return {
    taxable_value: r2(items.reduce((a, it) => a + (it.base_taxable_value ?? it.taxable_value ?? 0), 0)),
    igst: r2(d.taxes?.igst ?? d.igst),
    cgst: r2(d.taxes?.cgst ?? d.cgst),
    sgst: r2(d.taxes?.sgst ?? d.sgst),
    cess: r2((d.taxes?.cess ?? d.cess ?? 0) + (d.taxes?.cess_non_advol ?? 0)),
  };
}

/**
 * @param {object} repo
 * @param {string} orgId
 * @param {{companyGstin:string, fromDate:string, toDate:string, period:string,
 *   ledger: {doc_type:string, name:string, taxable_value:number, igst:number, cgst:number, sgst:number, cess:number, docstatus?:number}[],
 *   tolerance?: number}} o  tolerance in rupees per field (default 1, like reconciliation's rounding rule)
 */
export async function runBooksCheck(repo, orgId, { companyGstin, fromDate, toDate, period, ledger, tolerance = 1 }) {
  const docs = (await repo.listDocuments({ orgId, companyGstin, fromDate, toDate })).filter((d) => (d.docstatus ?? 1) === 1);
  const key = (t, n) => `${t}\u0000${n}`;
  const core = new Map(docs.map((d) => [key(d.doc_type, d.name), d]));
  const books = new Map(ledger.filter((l) => (l.docstatus ?? 1) === 1).map((l) => [key(l.doc_type, l.name), l]));
  const missingInGst = []; const missingInBooks = []; const differences = [];
  const totals = { books: Object.fromEntries(FIELDS.map((f) => [f, 0])), gst: Object.fromEntries(FIELDS.map((f) => [f, 0])) };
  for (const [k, l] of books) {
    for (const f of FIELDS) totals.books[f] += Number(l[f]) || 0;
    const d = core.get(k);
    if (!d) { missingInGst.push({ doc_type: l.doc_type, name: l.name }); continue; }
    const c = coreTotals(d);
    const diff = Object.fromEntries(FIELDS.map((f) => [f, r2((Number(l[f]) || 0) - c[f])]).filter(([, v]) => Math.abs(v) > tolerance));
    if (Object.keys(diff).length) differences.push({ doc_type: l.doc_type, name: l.name, difference: diff });
  }
  for (const [k, d] of core) {
    const c = coreTotals(d);
    for (const f of FIELDS) totals.gst[f] += c[f];
    if (!books.has(k)) missingInBooks.push({ doc_type: d.doc_type, name: d.name });
  }
  for (const side of ['books', 'gst']) for (const f of FIELDS) totals[side][f] = r2(totals[side][f]);
  const ok = !missingInGst.length && !missingInBooks.length && !differences.length;
  const result = { gstin: companyGstin, period, from_date: fromDate, to_date: toDate, status: ok ? 'OK' : 'MISMATCH', checked_at: new Date(),
    totals, missing_in_gst: missingInGst, missing_in_books: missingInBooks, differences };
  await repo.saveReturn(orgId, { return_type: 'BOOKS_CHECK', ...result });
  return result;
}

/** Filing guard: the latest books check for this GSTIN and period must be OK */
export async function assertBooksInSync(repo, orgId, gstin, period) {
  const last = await repo.getReturn(orgId, 'BOOKS_CHECK', gstin, period);
  if (!last) throw new GstValidationError('BOOKS_CHECK_MISSING', `Run the books check for ${gstin} ${period} before filing`);
  if (last.status !== 'OK') throw new GstValidationError('BOOKS_OUT_OF_SYNC', `GST data for ${gstin} ${period} does not match NDE Books (${last.missing_in_gst.length} missing, ${last.differences.length} different). Fix and re-run the check before filing.`);
  return last;
}
