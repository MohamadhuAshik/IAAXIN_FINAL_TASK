/**
 * ITC claim period: the GSTR-3B month in which a purchase's input tax credit is claimed.
 * Port of utils/itc_claim.py (_calculate_itc_claim_period, set_itc_claim_period_on_match,
 * set_itc_claim_period_on_ims_action, _get_section_16_4_deadline, period helpers).
 * Verified on 3,000 upstream vectors (test/itc.test.js).
 */
export const DEFERRED = 'Deferred';
export const formatPeriod = (date) => { const [y, m] = String(date).slice(0, 10).split('-'); return `${m}${y}`; };
export const periodSortKey = (p) => p.slice(2) + p.slice(0, 2);
export const maxPeriod = (a, b) => (periodSortKey(b) > periodSortKey(a) ? b : a);
/** section 16(4): ITC of a FY can be claimed until November of the next year */
export const section164Deadline = (postingDate) => { const [y, m] = String(postingDate).slice(0, 10).split('-').map(Number); return `11${m >= 4 ? y + 1 : y}`; };

/** _calculate_itc_claim_period; returns undefined when the period must not change */
export function calculateItcClaimPeriod(doc, inward = null, filed = new Set(), imsAction = null, imsPeriod = null) {
  if (filed.size && doc.itc_claim_period && filed.has(doc.itc_claim_period)) return undefined; // its 3B is filed: frozen
  if (imsAction === 'Rejected' || imsAction === 'Pending') return DEFERRED;
  if (imsAction === 'Accepted' && imsPeriod) return imsPeriod;
  if (inward && ['Rejected', 'Pending'].includes(inward.ims_action)) return DEFERRED;
  const posting = formatPeriod(doc.posting_date);
  return inward?.return_period_2b ? maxPeriod(posting, inward.return_period_2b) : posting;
}

/** GSTR-3B months marked filed for a GSTIN (_get_filed_periods) */
export async function filedPeriods(repo, orgId, gstin) {
  return new Set((await repo.listReturns(orgId, { return_type: 'GSTR3B', gstin, filing_status: 'Filed' })).map((r) => r.period));
}

async function apply(repo, orgId, doc, period, source) {
  if (!period || period === doc.itc_claim_period) return;
  const history = [...(doc.itc_claim_history || []), { period, source, at: new Date() }];
  await repo.updateDocument(orgId, doc, { itc_claim_period: period, itc_claim_history: history });
}

/** set_itc_claim_period_on_match: [{purchase, supply, doctype}] from reconciliation */
export async function setItcClaimPeriodOnMatch(repo, orgId, matches) {
  const cache = new Map();
  for (const m of matches) {
    const docType = { 'Purchase Invoice': 'purchase_invoice', 'Bill of Entry': 'bill_of_entry', 'ISD Recipient Invoice': 'isd_recipient_invoice' }[m.doctype || 'Purchase Invoice'];
    if (!docType) continue;
    const doc = await repo.getDocument(orgId, docType, m.purchase);
    if (!doc) continue;
    if (!cache.has(doc.company_gstin)) cache.set(doc.company_gstin, await filedPeriods(repo, orgId, doc.company_gstin));
    const inward = await repo.getInwardSupply(orgId, m.supply);
    await apply(repo, orgId, doc, calculateItcClaimPeriod(doc, inward, cache.get(doc.company_gstin)), 'Reconciliation');
  }
}

/** set_itc_claim_period_on_ims_action: purchases linked to the acted-on inward supplies */
export async function setItcClaimPeriodOnImsAction(repo, orgId, inwardKeys, action, imsPeriod = null) {
  if (!['Accepted', 'Rejected', 'Pending'].includes(action)) return;
  for (const k of inwardKeys) {
    const s = await repo.getInwardSupply(orgId, k);
    if (!s?.link_name || s.link_doctype !== 'Purchase Invoice') continue;
    const doc = await repo.getDocument(orgId, 'purchase_invoice', s.link_name);
    if (!doc) continue;
    if (['Rejected', 'Pending'].includes(action) && !doc.itc_claim_period) continue; // only_claim_period_set
    const filed = await filedPeriods(repo, orgId, doc.company_gstin);
    await apply(repo, orgId, doc, calculateItcClaimPeriod(doc, null, filed, action, imsPeriod), `IMS Action (${action})`);
  }
}
