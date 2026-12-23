/**
 * Purchase reconciliation on stored data: purchase invoices from gst_transactions vs
 * inward supplies from gst_inward_supply. Port of the data side of
 * purchase_reconciliation_tool (PurchaseInvoice/InwardSupply.get_unmatched, Reconciler.update_*,
 * reconcile_and_generate_data) plus the basic actions (link, unlink, accept, ignore).
 * Bill of Entry and ISD recipient invoices are out of scope (no such documents in NDE Books yet),
 * so IMPG/IMPGSEZ have nothing to match on the books side.
 */
import { reconcileCategory, getFy, MatchStatus, CREDIT_NOTE_DOC_TYPES } from './engine.js';
import { ORIGINAL_VS_AMENDED, GST_TAX_TYPES, TAXABLE_GST_TREATMENTS } from '../constants/index.js';
import { bankersRoundingLegacy, pySum } from '../util/rounding.js';
import { GstValidationError } from '../errors.js';
import { setItcClaimPeriodOnMatch } from '../itc/claimPeriod.js';

const money = (v) => bankersRoundingLegacy(v, 2);
const B2B_CATEGORIES = ['B2B', 'CDNR', 'ISD', 'ECOM'];
const B2B_GST_CATEGORIES = ['Registered Regular', 'Tax Deductor', 'Tax Collector', 'Input Service Distributor'];
const OTHER_GST_CATEGORIES = ['SEZ', 'Overseas', 'UIN Holders'];
const MATCHED = ['Reconciled', 'Match Found'];

/** months "MMYYYY" between two dates inclusive (get_periods_between_dates) */
export function periodsBetween(fromDate, toDate) {
  const out = []; let [y, m] = fromDate.split('-').map(Number); const [ty, tm] = toDate.split('-').map(Number);
  while (y < ty || (y === ty && m <= tm)) { out.push(`${String(m).padStart(2, '0')}${y}`); m++; if (m > 12) { m = 1; y++; } }
  return out;
}
/** BaseReconciliation.purchase_from_date: start of the GST FY one year before from_date */
export function purchaseFromDate(fromDate) {
  const [y, m] = fromDate.split('-').map(Number); const yy = y - 1;
  return `${m >= 4 ? yy : yy - 1}-04-01`;
}

/** PurchaseInvoice.get_fields: one row per invoice, taxable items only */
export function purchaseRow(d) {
  const items = d.items.filter((it) => TAXABLE_GST_TREATMENTS.includes(it.gst_treatment));
  if (!items.length) return null;
  const sum = (f) => money(pySum(items.map((it) => it[f] || 0)));
  const row = {
    name: d.name, doctype: 'Purchase Invoice', supplier_gstin: d.billing_address?.gstin || null, company_gstin: d.company_gstin,
    bill_no: d.bill_no || null,
    place_of_supply: d.place_of_supply,
    is_reverse_charge: d.is_reverse_charge ? 1 : 0,
    itc_classification: d.itc_classification || null,
    is_return: d.is_return ? 1 : 0,
    taxable_value: sum('base_taxable_value'),
    bill_date: d.is_return ? d.posting_date : (d.bill_date || d.posting_date),
    posting_date: d.posting_date, fiscal_year: d.fiscal_year,
  };
  for (const t of GST_TAX_TYPES) row[t] = sum(`${t}_amount`);
  row.fy = getFy(row.bill_date);
  return row;
}

/** BillOfEntry.get_fields: one row per Bill of Entry (taxable items), supplier only for SEZ */
export function billOfEntryRow(d) {
  const items = d.items.filter((it) => TAXABLE_GST_TREATMENTS.includes(it.gst_treatment));
  if (!items.length) return null;
  const sum = (f) => money(Math.abs(pySum(items.map((it) => it[f] || 0))));
  const sez = d.gst_category === 'SEZ';
  const row = {
    name: d.name, doctype: 'Bill of Entry', bill_no: d.bill_of_entry_no, bill_date: d.bill_of_entry_date, posting_date: d.posting_date,
    company_gstin: d.company_gstin, is_reverse_charge: d.is_reverse_charge ? 1 : 0, taxable_value: money(pySum(items.map((it) => it.base_taxable_value ?? it.taxable_value))),
    supplier_gstin: sez ? (d.billing_address?.gstin || null) : null, gst_category: sez ? 'SEZ' : null, place_of_supply: sez ? d.place_of_supply : null,
    fiscal_year: d.fiscal_year,
  };
  for (const t of GST_TAX_TYPES) row[t] = sum(`${t}_amount`);
  row.fy = getFy(row.bill_date || row.posting_date);
  return row;
}

/** ISDInvoice.get_fields: ITC distributed by an ISD (no taxable value / place of supply) */
export function isdInvoiceRow(d) {
  const row = {
    name: d.name, doctype: 'ISD Recipient Invoice', bill_no: d.isd_invoice_no, supplier_gstin: d.isd_gstin, company_gstin: d.company_gstin,
    bill_date: d.posting_date, posting_date: d.posting_date, place_of_supply: null, taxable_value: 0, is_reverse_charge: 0, is_return: d.is_credit_note ? 1 : 0
  };
  for (const t of GST_TAX_TYPES) row[t] = pySum(d.items.map((it) => it[`distributed_${t}`] || 0));
  row.fy = getFy(row.bill_date);
  return row;
}

/** InwardSupply.get_fields: credit notes signed negative, date only */
export function supplyRow(s) {
  const neg = CREDIT_NOTE_DOC_TYPES.includes(s.doc_type) ? -1 : 1;
  const row = {
    name: s._key, doctype: 'GST Inward Supply', bill_no: s.bill_no, bill_date: s.bill_date ? String(s.bill_date).slice(0, 10) : null,
    // Python None for absent values: undefined vs null would split the supplier grouping
    supplier_gstin: s.supplier_gstin ?? null, company_gstin: s.company_gstin, is_reverse_charge: s.is_reverse_charge ?? 0,
    place_of_supply: s.place_of_supply ?? null, doc_type: s.doc_type, classification: s.classification,
  };
  for (const f of ['cgst', 'sgst', 'igst', 'taxable_value']) row[f] = (s[f] ?? 0) * neg;
  // upstream signs GST_TAX_TYPES[:-1] (cgst, sgst, igst, cess) and taxable_value
  row.cess = (s.cess ?? 0) * neg;
  row.fy = getFy(row.bill_date);
  return row;
}

function supplyQuery({ companyGstin, fromDate, toDate, gstReturn, includeIgnored }) {
  const periods = periodsBetween(fromDate, toDate);
  const q = { company_gstin: companyGstin, match_status: { $ne: 'Amended' }, classification: { $nin: ['TDS', 'TCS'] } };
  if (!includeIgnored) q.action = { $ne: 'Ignore' };
  if (gstReturn === 'GSTR 2B') q.return_period_2b = { $in: periods };
  else q.$or = [{ return_period_2b: { $in: periods } }, { sup_return_period: { $in: periods } }, { other_return_period: { $in: periods } }];
  return q;
}

/**
 * Run reconciliation (reconcile_and_generate_data minus the report).
 * @returns {Promise<{matched:number, by_status:object}>}
 */
export async function runReconciliation(repo, orgId, { companyGstin, fromDate, toDate, gstReturn = 'GSTR 2B', includeIgnored = false }) {
  if (!companyGstin || !fromDate || !toDate) throw new GstValidationError('RECO_PARAMS', 'company_gstin, from_date and to_date are required');
  const docs = (await repo.listDocuments({ orgId, companyGstin, fromDate: purchaseFromDate(fromDate), toDate, docType: 'purchase_invoice' }))
    .filter((d) => (d.docstatus ?? 1) === 1 && !d.is_opening && !MATCHED.includes(d.reconciliation_status)
      && d.reconciliation_status !== 'Not Applicable' && (includeIgnored || d.reconciliation_status !== 'Ignored'))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const docByName = new Map(docs.map((d) => [d.name, d]));
  const purchaseRows = docs.map(purchaseRow).filter(Boolean);
  const boes = (await repo.listDocuments({ orgId, companyGstin, fromDate, toDate, docType: 'bill_of_entry' }))
    .filter((d) => (d.docstatus ?? 1) === 1 && !MATCHED.includes(d.reconciliation_status) && d.reconciliation_status !== 'Not Applicable');
  const boeByName = new Map(boes.map((d) => [d.name, d]));
  const boeRows = boes.map(billOfEntryRow).filter(Boolean);
  const isds = (await repo.listDocuments({ orgId, companyGstin, fromDate, toDate, docType: 'isd_recipient_invoice' }))
    .filter((d) => (d.docstatus ?? 1) === 1 && !MATCHED.includes(d.reconciliation_status) && d.reconciliation_status !== 'Not Applicable');
  const isdByName = new Map(isds.map((d) => [d.name, d]));
  const isdRows = isds.map(isdInvoiceRow);
  const supplies = await repo.listInwardSupplies(orgId, { ...supplyQuery({ companyGstin, fromDate, toDate, gstReturn, includeIgnored }), match_status: { $in: [null, ''] } });

  const all = [];
  for (const { original: category, amended } of ORIGINAL_VS_AMENDED) {
    const gstCats = B2B_CATEGORIES.includes(category) ? B2B_GST_CATEGORIES : OTHER_GST_CATEGORIES;
    const importCat = ['IMPG', 'IMPGSEZ'].includes(category);
    const matches = reconcileCategory(category,
      (isReturn) => (['ISD', 'ISDA'].includes(category) ? isdRows.filter((r) => r.is_return === isReturn && !all.some((m) => m.purchase === r.name)).map((r) => ({ ...r }))
        : importCat ? boeRows.filter((b) => (category === 'IMPGSEZ') === (boeByName.get(b.name).gst_category === 'SEZ') && !all.some((m) => m.purchase === b.name)).map((b) => ({ ...b })) : purchaseRows.filter((p) => p.is_return === isReturn && gstCats.includes(docByName.get(p.name).gst_category)
          && !all.some((m) => m.purchase === p.name)).map((p) => ({ ...p }))),
      (docType) => supplies.filter((s) => [category, amended || null].includes(s.classification) && (!docType || s.doc_type === docType)
        && !all.some((m) => m.supply === s._key)).map(supplyRow));
    all.push(...matches);
  }
  for (const m of all) {
    await repo.updateInwardSupplies(orgId, [m.supply], { match_status: m.match_status, link_doctype: m.doctype, link_name: m.purchase });
    const src = { 'Bill of Entry': boeByName, 'ISD Recipient Invoice': isdByName }[m.doctype] ?? docByName;
    await repo.updateDocument(orgId, src.get(m.purchase), { reconciliation_status: 'Match Found' });
  }
  await setItcClaimPeriodOnMatch(repo, orgId, all);
  const byStatus = {};
  for (const m of all) byStatus[m.match_status] = (byStatus[m.match_status] || 0) + 1;
  return { matched: all.length, by_status: byStatus, matches: all };
}

const AMOUNT_FIELDS = ['taxable_value', 'igst', 'cgst', 'sgst', 'cess'];
/** Reconciliation view: matched pairs with differences, plus Only in Books / Only in 2A/2B */
export async function getReconciliationData(repo, orgId, opts) {
  const { companyGstin, fromDate, toDate } = opts;
  const supplies = await repo.listInwardSupplies(orgId, supplyQuery({ ...opts, gstReturn: opts.gstReturn || 'GSTR 2B' }));
  const docs = (await repo.listDocuments({ orgId, companyGstin, fromDate: purchaseFromDate(fromDate), toDate, docType: 'purchase_invoice' }))
    .filter((d) => (d.docstatus ?? 1) === 1 && !d.is_opening && d.reconciliation_status !== 'Not Applicable');
  const purchases = new Map(docs.map((d) => [d.name, purchaseRow(d)]).filter(([, r]) => r));
  const rows = []; const linked = new Set();
  for (const s of supplies) {
    const sr = supplyRow(s);
    const p = s.link_doctype === 'Purchase Invoice' ? purchases.get(s.link_name) : null;
    if (p) linked.add(p.name);
    const diff = p ? Object.fromEntries(AMOUNT_FIELDS.map((f) => [f, money((p[f] ?? 0) - (sr[f] ?? 0))])) : null;
    rows.push({
      inward_supply: s._key, purchase_invoice: p?.name ?? null, match_status: s.match_status || MatchStatus.ONLY_IN_2A_2B,
      action: s.action || 'No Action', classification: s.classification, supplier_gstin: s.supplier_gstin, bill_no: s.bill_no,
      bill_date: sr.bill_date, inward: sr, books: p ?? null, differences: diff
    });
  }
  for (const p of purchases.values()) {
    if (linked.has(p.name) || p.bill_date < fromDate || p.posting_date > toDate) continue;
    rows.push({
      inward_supply: null, purchase_invoice: p.name, match_status: MatchStatus.ONLY_IN_BOOKS, action: docByAction(docs, p.name),
      supplier_gstin: p.supplier_gstin, bill_no: p.bill_no, bill_date: p.bill_date, books: p, inward: null, differences: null
    });
  }
  return rows;
}
const docByAction = (docs, name) => docs.find((d) => d.name === name)?.reconciliation_status || 'Unreconciled';

/** Manual link of an inward supply to a purchase invoice (link_documents) */
export async function linkDocuments(repo, orgId, { inwardSupply, purchaseInvoice, fiscalYear }) {
  const s = await repo.getInwardSupply(orgId, inwardSupply);
  const p = await repo.getDocument(orgId, 'purchase_invoice', purchaseInvoice, fiscalYear);
  if (!s || !p) throw new GstValidationError('NOT_FOUND', 'Inward supply or purchase invoice not found');
  await repo.updateInwardSupplies(orgId, [inwardSupply], { match_status: MatchStatus.MANUAL_MATCH, link_doctype: 'Purchase Invoice', link_name: purchaseInvoice, action: 'No Action' });
  await repo.updateDocument(orgId, p, { reconciliation_status: 'Match Found' });
  await setItcClaimPeriodOnMatch(repo, orgId, [{ purchase: purchaseInvoice, supply: inwardSupply, doctype: 'Purchase Invoice' }]);
}

/** Unlink: both sides go back to unreconciled */
export async function unlinkDocuments(repo, orgId, { inwardSupply }) {
  const s = await repo.getInwardSupply(orgId, inwardSupply);
  if (!s) throw new GstValidationError('NOT_FOUND', 'Inward supply not found');
  if (s.link_doctype === 'Purchase Invoice' && s.link_name) {
    const p = await repo.getDocument(orgId, 'purchase_invoice', s.link_name);
    if (p) await repo.updateDocument(orgId, p, { reconciliation_status: 'Unreconciled' });
  }
  await repo.updateInwardSupplies(orgId, [inwardSupply], { match_status: '', link_doctype: null, link_name: null, action: 'No Action' });
}

/** Actions on a row: 'Accept' (purchase becomes Reconciled), 'Ignore', 'Pending' */
export async function applyAction(repo, orgId, { inwardSupply, purchaseInvoice, action }) {
  if (!['Accept', 'Ignore', 'Pending', 'No Action'].includes(action)) throw new GstValidationError('RECO_ACTION', 'action must be Accept, Ignore, Pending or No Action');
  if (inwardSupply) await repo.updateInwardSupplies(orgId, [inwardSupply], { action });
  const name = purchaseInvoice || (inwardSupply && (await repo.getInwardSupply(orgId, inwardSupply))?.link_name);
  if (name) {
    const p = await repo.getDocument(orgId, 'purchase_invoice', name);
    const status = action === 'Accept' ? 'Reconciled' : action === 'Ignore' ? 'Ignored' : 'Unreconciled';
    if (p) await repo.updateDocument(orgId, p, { reconciliation_status: status });
  }
}
