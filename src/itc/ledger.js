/**
 * Running Monthly ITC Ledger (Section 5 #42 — Opening + Claimed - Reversed + Reclaimed - Utilised = Closing).
 * Derived cleanly from `gst_transactions` + `gst_return_log` (`GSTR3B` & stored offsets).
 */
import { bankersRoundingLegacy } from '../util/rounding.js';
import { validateGstin } from '../gstin.js';
import { buildGstr3b } from '../gstr3b/gstr3b.js';
import { assertPeriod } from '../service/calendar.js';
import { computeStatutoryItcSetOff, extractGstr3bLiabilityAndItc } from './setOff.js';

function boundsOfPeriod(period) {
  assertPeriod(period);
  const m = Number(period.slice(0, 2));
  const y = Number(period.slice(2));
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const mm = String(m).padStart(2, '0');
  return { fromDate: `${y}-${mm}-01`, toDate: `${y}-${mm}-${String(last).padStart(2, '0')}` };
}

const r2 = (v) => bankersRoundingLegacy(Number(v) || 0, 2);
const HEADS = ['igst', 'cgst', 'sgst', 'cess'];
const emptyHeads = () => ({ igst: 0, cgst: 0, sgst: 0, cess: 0, total: 0 });
const withTotal = (h) => ({ ...h, total: r2(HEADS.reduce((s, k) => s + (Number(h[k]) || 0), 0)) });

function toPeriod(postingDate) {
  if (!/^\d{4}-\d{2}/.test(postingDate || '')) return null;
  return `${postingDate.slice(5, 7)}${postingDate.slice(0, 4)}`;
}

function periodSortKey(p) {
  return `${p.slice(2)}${p.slice(0, 2)}`;
}

function extractUtilisedFromOffset(offset = null) {
  const pd = offset?.pditc || offset;
  if (!pd || typeof pd !== 'object') return null;
  if (!('i_pdi' in pd) && !('c_pdc' in pd) && !('s_pds' in pd)) return null;
  return withTotal({
    igst: r2((Number(pd.i_pdi) || 0) + (Number(pd.i_pdc) || 0) + (Number(pd.i_pds) || 0)),
    cgst: r2((Number(pd.c_pdc) || 0) + (Number(pd.c_pdi) || 0)),
    sgst: r2((Number(pd.s_pds) || 0) + (Number(pd.s_pdi) || 0)),
    cess: r2(Number(pd.cs_pdcs) || 0),
  });
}

function readItcBuckets(gstr3bJson) {
  const claimed = { igst: 0, cgst: 0, sgst: 0, cess: 0 };
  const reversed = { igst: 0, cgst: 0, sgst: 0, cess: 0 };
  for (const row of gstr3bJson.itc_elg?.itc_avl || []) {
    claimed.igst = r2(claimed.igst + (Number(row.iamt) || 0));
    claimed.cgst = r2(claimed.cgst + (Number(row.camt) || 0));
    claimed.sgst = r2(claimed.sgst + (Number(row.samt) || 0));
    claimed.cess = r2(claimed.cess + (Number(row.csamt) || 0));
  }
  for (const row of gstr3bJson.itc_elg?.itc_rev || []) {
    reversed.igst = r2(reversed.igst + (Number(row.iamt) || 0));
    reversed.cgst = r2(reversed.cgst + (Number(row.camt) || 0));
    reversed.sgst = r2(reversed.sgst + (Number(row.samt) || 0));
    reversed.cess = r2(reversed.cess + (Number(row.csamt) || 0));
  }
  return { claimed: withTotal(claimed), reversed: withTotal(reversed) };
}

export async function buildItcLedger(
  repo,
  orgId,
  { gstin, fromPeriod = null, toPeriod: toPeriodFilter = null, settingsOf = async () => ({}) } = {},
) {
  const cleanGstin = validateGstin(gstin, { label: 'GSTIN' });
  const [docs, returns] = await Promise.all([
    repo.listDocuments({ orgId, companyGstin: cleanGstin }),
    repo.listReturns ? repo.listReturns(orgId, { gstin: cleanGstin, return_type: 'GSTR3B' }) : [],
  ]);

  const retByPeriod = new Map((returns || []).map((r) => [r.period, r]));
  const periodSet = new Set([...retByPeriod.keys()]);
  for (const d of docs) {
    if ((d.docstatus ?? 1) !== 1 || d.is_opening) continue;
    const p = d.itc_claim_period && /^\d{6}$/.test(d.itc_claim_period) ? d.itc_claim_period : toPeriod(d.posting_date);
    if (p) periodSet.add(p);
  }

  let periods = [...periodSet].filter((p) => /^\d{6}$/.test(p)).sort((a, b) => periodSortKey(a).localeCompare(periodSortKey(b)));
  if (fromPeriod) periods = periods.filter((p) => periodSortKey(p) >= periodSortKey(fromPeriod));
  if (toPeriodFilter) periods = periods.filter((p) => periodSortKey(p) <= periodSortKey(toPeriodFilter));

  const settings = await settingsOf(orgId, cleanGstin);
  let opening = emptyHeads();
  const entries = [];

  for (const period of periods) {
    const { fromDate, toDate } = boundsOfPeriod(period);
    const saved3b = retByPeriod.get(period);
    const gstr3bJson = saved3b?.json || buildGstr3b(docs, { companyGstin: cleanGstin, period, fromDate, toDate, filterBy: 'Posting Date', settings });

    const { claimed, reversed } = readItcBuckets(gstr3bJson);
    const reclaimed = emptyHeads();
    for (const d of docs) {
      if (
        d.doc_type === 'itc_journal'
        && d.voucher_type === 'Reclaim of ITC Reversal'
        && (d.docstatus ?? 1) === 1
        && d.posting_date >= fromDate
        && d.posting_date <= toDate
      ) {
        reclaimed.igst = r2(reclaimed.igst + (Number(d.igst) || 0));
        reclaimed.cgst = r2(reclaimed.cgst + (Number(d.cgst) || 0));
        reclaimed.sgst = r2(reclaimed.sgst + (Number(d.sgst) || 0));
        reclaimed.cess = r2(reclaimed.cess + (Number(d.cess) || 0));
      }
    }
    const reclaimedT = withTotal(reclaimed);

    // gstr3b.js places Reclaim journals inside `itc_avl` ('All Other ITC'), so separate fresh claims from reclaims
    // to keep `opening + claimed - reversed + reclaimed - utilised = closing` exact.
    const freshClaimed = withTotal({
      igst: r2(Math.max(0, claimed.igst - reclaimedT.igst)),
      cgst: r2(Math.max(0, claimed.cgst - reclaimedT.cgst)),
      sgst: r2(Math.max(0, claimed.sgst - reclaimedT.sgst)),
      cess: r2(Math.max(0, claimed.cess - reclaimedT.cess)),
    });
    const availablePool = withTotal({
      igst: r2(opening.igst + freshClaimed.igst - reversed.igst + reclaimedT.igst),
      cgst: r2(opening.cgst + freshClaimed.cgst - reversed.cgst + reclaimedT.cgst),
      sgst: r2(opening.sgst + freshClaimed.sgst - reversed.sgst + reclaimedT.sgst),
      cess: r2(opening.cess + freshClaimed.cess - reversed.cess + reclaimedT.cess),
    });

    const isFiled = Boolean(saved3b && (/^filed$/i.test(saved3b.filing_status || '') || /^filed$/i.test(saved3b.portal_status || '') || saved3b.portal_status === 'offset'));
    let utilised = extractUtilisedFromOffset(saved3b?.offset);
    let setoffDetails = null;
    if (!utilised && isFiled) {
      const { forward, rcm } = extractGstr3bLiabilityAndItc(gstr3bJson);
      const calc = computeStatutoryItcSetOff({ forwardLiability: forward, rcmLiability: rcm, availableItc: availablePool });
      utilised = calc.utilised_itc;
      setoffDetails = calc;
    } else if (!utilised) {
      utilised = emptyHeads();
    }

    const closing = withTotal({
      igst: r2(Math.max(0, availablePool.igst - utilised.igst)),
      cgst: r2(Math.max(0, availablePool.cgst - utilised.cgst)),
      sgst: r2(Math.max(0, availablePool.sgst - utilised.sgst)),
      cess: r2(Math.max(0, availablePool.cess - utilised.cess)),
    });

    entries.push({
      gstin: cleanGstin,
      period,
      gstr3b_status: isFiled ? 'Filed' : saved3b ? 'Draft' : 'Books Only',
      opening,
      claimed: freshClaimed,
      reversed,
      reclaimed: reclaimedT,
      available_pool: availablePool,
      utilised,
      closing,
      estimated_setoff: setoffDetails,
    });
    opening = closing;
  }

  const totals = {
    claimed: r2(entries.reduce((s, e) => s + e.claimed.total, 0)),
    reversed: r2(entries.reduce((s, e) => s + e.reversed.total, 0)),
    reclaimed: r2(entries.reduce((s, e) => s + e.reclaimed.total, 0)),
    utilised: r2(entries.reduce((s, e) => s + e.utilised.total, 0)),
    closing_balance: entries.length ? entries[entries.length - 1].closing : emptyHeads(),
  };

  return { gstin: cleanGstin, summary: totals, items: entries };
}
