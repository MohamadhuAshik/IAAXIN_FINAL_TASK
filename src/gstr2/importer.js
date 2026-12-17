/**
 * Save GSTR-2A / 2B downloads into gst_inward_supply.
 * Port of utils/gstr_2 save_gstr / GSTR.create_transactions / handle_missing_transactions and
 * doctype/gst_inward_supply create_inward_supply + before_save rules.
 *
 * Includes update_docs_for_amendment: an amendment inherits its original's reconciliation match
 * and the original is marked "Amended" (and the reverse when the original arrives later).
 */
import { transactionsFromReturn, getInwardSupplyFilters, GSTR2a, GSTR2b } from './transactions.js';
import { GstValidationError } from '../errors.js';
import { ORIGINAL_VS_AMENDED } from '../constants/index.js';

const DECLARATION_FIELDS = ['itc_reduction_required', 'declared_igst', 'declared_cgst', 'declared_sgst', 'declared_cess'];
const num = (v) => Number(v) || 0;

/** preserve_pending_itc_declaration: keep our un-uploaded IMS declaration over stale portal values */
function preservePendingItcDeclaration(existing, t) {
  if (!(existing.ims_action && existing.ims_action !== existing.previous_ims_action)) return;
  if (DECLARATION_FIELDS.every((f) => num(existing[f]) === num(t[f])) && (existing.remarks || '') === (t.remarks || '')) return;
  for (const f of [...DECLARATION_FIELDS, 'remarks']) delete t[f];
  t.is_declaration_pending_upload = 1;
}

/** update_reco_action: a rejected (IMS) invoice that is not matched is ignored in reconciliation */
function updateRecoAction(linkedDoc, recoAction, t) {
  if (t.previous_ims_action !== 'Rejected') return;
  if (!linkedDoc) { t.previous_action = recoAction; t.action = 'Ignore'; }
}

/** GSTInwardSupply.before_save (minus amendment linking) */
function beforeSave(row) {
  // Data fields are text in the stored document (Frappe casts them on save); the portal sends
  // Bill of Entry numbers as numbers, so without this 7766554 would never equal "7766554".
  for (const f of ['bill_no', 'original_bill_no']) if (typeof row[f] === 'number') row[f] = String(row[f]);
  if (row.classification?.endsWith('A')) row.is_amended = true;
  if (row.gstr_1_filing_date) { row.gstr_1_filled = true; row.is_supplier_return_filed = true; }
  if (row.previous_ims_action && !row.ims_action) row.ims_action = row.previous_ims_action;
  return row;
}

/** get_other_classification: B2BA <-> B2B etc. */
export function getOtherClassification(d) {
  if (d.is_amended) {
    for (const r of ORIGINAL_VS_AMENDED) if (d.classification.includes(r.original)) return r.original;
  }
  for (const r of ORIGINAL_VS_AMENDED) if (r.original === d.classification) return r.amended || r.original;
  return undefined;
}

const LINK_FIELDS = ['match_status', 'action', 'link_doctype', 'link_name', 'sup_return_period'];
const pickLink = (r) => r && { _key: r._key, ...Object.fromEntries(LINK_FIELDS.map((f) => [f, r[f] ?? null])) };

/** ensure_valid_match: no credit on the original when the receiver GSTIN was amended away */
function ensureValidMatch(d, original, warnings) {
  if (d.amendment_type !== 'Receiver GSTIN Amended') return;
  if (original.link_doctype) warnings.push(`Credit claimed for ${original.link_doctype} ${original.link_name} against inward supply ${original._key} whose receiver GSTIN is amended has been reversed.`);
  Object.assign(d, { match_status: 'Amended', action: 'No Action', link_doctype: null, link_name: null });
}

/** update_docs_for_amendment: tie an amendment and its original together for reconciliation */
async function updateDocsForAmendment(repo, orgId, d, isNew, warnings) {
  if (d.is_amended) {
    let original = pickLink(await repo.findInwardSupply(orgId, {
      bill_no: d.original_bill_no ?? null, bill_date: d.original_bill_date ?? null, supplier_gstin: d.supplier_gstin ?? null,
      classification: getOtherClassification(d), company_gstin: d.company_gstin,
    }));
    if (!original) {
      // amendment of an amendment whose original is not available
      original = pickLink(await repo.findInwardSupply(orgId, {
        original_bill_no: d.original_bill_no ?? null, original_bill_date: d.original_bill_date ?? null, supplier_gstin: d.supplier_gstin ?? null,
        classification: d.classification, company_gstin: d.company_gstin, _key: ['!=', d._key],
      }));
      if (!original) return;
    }
    if (original.match_status === 'Amended' && original.link_name && original.link_name !== d._key && isNew) {
      await repo.updateInwardSupplies(orgId, [original._key], { link_name: d._key });
      original = pickLink(await repo.getInwardSupply(orgId, original.link_name)); // the newer original
      if (!original) return;
    }
    if (original.match_status === 'Amended') return;
    await repo.updateInwardSupplies(orgId, [original._key], { match_status: 'Amended', action: 'No Action', link_doctype: 'GST Inward Supply', link_name: d._key });
    Object.assign(d, { match_status: original.match_status, action: original.action, link_doctype: original.link_doctype, link_name: original.link_name });
    if (!d.other_return_period) d.other_return_period = original.sup_return_period;
    ensureValidMatch(d, original, warnings);
  } else {
    // original imported after its amendment
    ensureValidMatch(d, d, warnings);
    if (d.match_status === 'Amended') return;
    Object.assign(d, { match_status: 'Amended', action: 'No Action' });
    const amended = await repo.findInwardSupply(orgId, {
      original_bill_no: d.bill_no ?? null, original_bill_date: d.bill_date ?? null, supplier_gstin: d.supplier_gstin ?? null,
      classification: getOtherClassification(d), company_gstin: d.company_gstin,
    });
    if (!amended) return;
    Object.assign(d, { link_doctype: 'GST Inward Supply', link_name: amended._key });
  }
}

/** create_inward_supply */
export async function createInwardSupply(repo, orgId, t, warnings = []) {
  for (const f of ['bill_no', 'original_bill_no']) if (typeof t[f] === 'number') t[f] = String(t[f]);
  const filters = { ...getInwardSupplyFilters(t), company_gstin: t.company_gstin };
  const existing = await repo.findInwardSupply(orgId, filters);
  if (existing) preservePendingItcDeclaration(existing, t);
  updateRecoAction(existing?.link_name, existing?.action, t);
  const key = existing?._key || repo.newInwardSupplyKey();
  const row = beforeSave({ ...(existing || {}), ...t, _key: key });
  if (row.match_status !== 'Amended' && (row.other_return_period || row.is_amended)) {
    await updateDocsForAmendment(repo, orgId, row, !existing, warnings);
  }
  return repo.saveInwardSupply(orgId, row, key);
}

/**
 * Import one downloaded return.
 * @param {object} repo  repository with inward-supply methods
 * @param {string} orgId
 * @param {'2A'|'2B'} type
 * @param {object} json   for 2B: the portal's `data` object ({gstin, rtnprd, gendt, docdata, docRejdata}); for 2A: {gstin, fp, b2b, ...}
 * @param {{gstin:string, company?:string}} opts
 * @returns {Promise<{created:number, cleared:number, deleted:number}>}
 */
export async function importReturn(repo, orgId, type, json, { gstin, company = '' }) {
  if (!json || json.gstin !== gstin) throw new GstValidationError('INVALID_RETURN_DATA', 'Data received seems to be invalid from the GST Portal (GSTIN mismatch).');
  const returnPeriod = type === '2B' ? json.rtnprd : json.fp;
  if (type === '2A' && !returnPeriod) throw new GstValidationError('INVALID_RETURN_DATA', 'GSTR-2A data has no return period');
  const docData = type === '2B' ? json.docdata || {} : json;
  const rejected = type === '2B' ? json.docRejdata || {} : {};
  const Cls = type === '2B' ? GSTR2b : GSTR2a;
  const all = transactionsFromReturn(type, docData, { gstin, company, returnPeriod, genDate2b: json.gendt });
  const stats = { created: 0, cleared: 0, deleted: 0, warnings: [] };

  for (const cat of Object.keys(Cls.SECTIONS)) {
    // GSTR.get_existing_transaction: rows this download should refresh
    const existingQuery = type === '2B'
      ? { company_gstin: gstin, classification: cat, return_period_2b: returnPeriod }
      : { company_gstin: gstin, classification: cat, sup_return_period: returnPeriod, gstr_1_filled: false };
    const existing = new Set(await repo.listInwardSupplyKeys(orgId, existingQuery));

    for (const t of all[cat] || []) {
      const key = await createInwardSupply(repo, orgId, t, stats.warnings);
      existing.delete(key);
      stats.created++;
    }
    if (!existing.size) continue;

    if (type === '2A') {
      // 2A: removed from supplier's GSTR-1 before filing -> delete
      for (const k of existing) { await repo.deleteInwardSupply(orgId, k); stats.deleted++; }
    } else {
      // 2B: no longer in 2B (pending/rejected in IMS) -> clear 2B period; rejected ones are deleted
      await repo.updateInwardSupplies(orgId, [...existing], { return_period_2b: '', is_downloaded_from_2b: 0 });
      stats.cleared += existing.size;
      const rej = transactionsFromReturn('2B', { [cat.toLowerCase()]: rejected[cat.toLowerCase()] || [] }, { gstin, company, returnPeriod, genDate2b: json.gendt })[cat] || [];
      for (const t of rej) {
        const found = await repo.findInwardSupply(orgId, { ...getInwardSupplyFilters(t), company_gstin: gstin });
        if (found) { await repo.deleteInwardSupply(orgId, found._key); stats.deleted++; }
      }
    }
  }
  await repo.saveReturn(orgId, { return_type: `GSTR${type}`, gstin, period: returnPeriod, raw: json, imported_at: new Date(), stats });
  return stats;
}

/** Translate upstream-style filters to a plain matcher (used by MemoryRepository and for Mongo queries) */
export function filtersToMongo(filters) {
  const q = {};
  for (const [k, v] of Object.entries(filters)) {
    if (Array.isArray(v) && v[0] === 'between') q[k] = { $gte: v[1][0], $lte: `${v[1][1]} 23:59:59` };
    else if (Array.isArray(v) && v[0] === 'is' && v[1] === 'not set') q[k] = { $in: [null, ''] };
    else q[k] = v;
  }
  return q;
}
