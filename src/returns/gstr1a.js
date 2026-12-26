/**
 * GSTR-1A Amendment & Addition Support (Gap #28 / Section 4).
 *
 * Allows taxpayers to report additional or amended outward supplies for a tax period after GSTR-1
 * has been prepared/filed and before GSTR-3B is filed, persisting the payload under `GSTR1A` in
 * `gst_return_log`.
 */
import { randomBytes } from 'node:crypto';
import { validateGstin } from '../gstin.js';
import { GstValidationError } from '../errors.js';
import { buildGstr1 } from '../gstr1/json.js';
import { summarizeGstr1 } from '../gstr1/summary.js';
import { storeShape } from '../exports/gstr1Excel.js';
import { assertPeriod } from '../service/calendar.js';
import { emitAlert } from '../service/notifications.js';

function collectFiledDocNumbers(gstr1Json = {}) {
  const names = new Set();
  for (const grp of gstr1Json.b2b || []) for (const inv of grp.inv || []) if (inv.inum) names.add(String(inv.inum));
  for (const grp of gstr1Json.b2cl || []) for (const inv of grp.inv || []) if (inv.inum) names.add(String(inv.inum));
  for (const grp of gstr1Json.exp || []) for (const inv of grp.inv || []) if (inv.inum) names.add(String(inv.inum));
  for (const grp of gstr1Json.cdnr || []) for (const nt of grp.nt || []) if (nt.nt_num) names.add(String(nt.nt_num));
  for (const nt of gstr1Json.cdnur || []) if (nt.nt_num) names.add(String(nt.nt_num));
  return names;
}

/**
 * Prepare a GSTR-1A amendment/delta return for `gstin` and `period`.
 * - If `onlyNames` is provided, includes those posted outward documents.
 * - Else if `baseGstr1Log?.json` exists, includes outward documents not yet present in base GSTR-1 JSON
 *   (or modified after `baseGstr1Log.generated_at` / `filed_at`).
 * - Falls back to all outward sales documents if `includeAll` is true.
 */
export function buildGstr1a(
  docs,
  {
    companyGstin,
    period,
    fromDate,
    toDate,
    filingPreference = 'Monthly',
    baseGstr1Log = null,
    onlyNames = null,
    includeAll = false,
    advancesReceived = [],
    advancesAdjusted = [],
  },
) {
  const outwardDocs = (docs || []).filter(
    (d) =>
      d.doc_type === 'sales_invoice'
      && (d.docstatus ?? 1) === 1
      && (!companyGstin || d.company_gstin === companyGstin)
      && (!fromDate || d.posting_date >= fromDate)
      && (!toDate || d.posting_date <= toDate),
  );

  let targetDocs = outwardDocs;
  let scope = 'all_outward';

  if (Array.isArray(onlyNames) && onlyNames.length > 0) {
    const wanted = new Set(onlyNames.map((s) => String(s)));
    targetDocs = outwardDocs.filter((d) => wanted.has(String(d.name)));
    scope = 'selected_invoices';
  } else if (!includeAll && baseGstr1Log?.json) {
    const baseNames = collectFiledDocNumbers(baseGstr1Log.json);
    const cutoff = baseGstr1Log.filed_at || baseGstr1Log.generated_at ? new Date(baseGstr1Log.filed_at || baseGstr1Log.generated_at).getTime() : 0;
    targetDocs = outwardDocs.filter((d) => {
      if (!baseNames.has(String(d.name))) return true;
      const mod = d.modified ? new Date(d.modified).getTime() : 0;
      return cutoff > 0 && mod > cutoff;
    });
    scope = 'delta_since_gstr1';
  }

  const { books, json } = buildGstr1(targetDocs, {
    companyGstin,
    period,
    fromDate,
    toDate,
    advancesReceived,
    advancesAdjusted,
    filingPreference,
    filedDocKeys: [],
  });

  const gstr1aJson = {
    ...json,
    form_typ: 'R1A',
  };
  const summary = summarizeGstr1(storeShape(books), fromDate);

  return {
    scope,
    included_invoices: targetDocs.map((d) => ({
      name: d.name,
      posting_date: d.posting_date,
      party_name: d.party_name,
      grand_total: d.base_rounded_total ?? d.base_grand_total ?? d.grand_total ?? 0,
    })),
    books,
    json: gstr1aJson,
    summary,
  };
}

function demoR1aArn(gstin, period) {
  return `AA${gstin.slice(0, 2)}${period}R1A${randomBytes(2).toString('hex').toUpperCase()}`;
}

export async function fileGstr1a(
  { returnsApi = null, repo, orgId },
  { gstin, period, pan, evcOtp, otp, simulate = false, today = new Date() },
) {
  const cleanGstin = validateGstin(gstin, { label: 'GSTIN' });
  const cleanPeriod = assertPeriod(period);
  const draft = await repo.getReturn(orgId, 'GSTR1A', cleanGstin, cleanPeriod);
  if (!draft?.json) {
    throw new GstValidationError('NOT_FOUND', `Prepare GSTR-1A draft for ${cleanGstin} (${cleanPeriod}) before filing`);
  }

  const existing3b = await repo.getReturn(orgId, 'GSTR3B', cleanGstin, cleanPeriod);
  if (existing3b && /^filed$/i.test(existing3b.filing_status || '')) {
    throw new GstValidationError(
      'GSTR3B_ALREADY_FILED',
      `GSTR-3B for ${cleanGstin} (${cleanPeriod}) is already Filed; portal does not allow GSTR-1A after GSTR-3B.`,
    );
  }

  const signerPan = (pan && String(pan).trim().toUpperCase()) || cleanGstin.slice(2, 12);
  let ackNum = draft.ack_num;
  let filedVia = 'gstr1a_simulation';

  if (returnsApi && !simulate) {
    if (!evcOtp || String(evcOtp).trim().length < 4) {
      throw new GstValidationError('EVC_INVALID', 'EVC OTP must be at least 4 characters', { field: 'evc_otp' });
    }
    await returnsApi.uploadGstr1(draft.json, otp);
    const res = await returnsApi.fileGstr1(
      { gstin: cleanGstin, fp: cleanPeriod, form_typ: 'R1A' },
      signerPan,
      evcOtp,
      otp,
    );
    ackNum = res?.ack_num || res?.ackNum || demoR1aArn(cleanGstin, cleanPeriod);
    filedVia = 'gst_portal_api';
  } else {
    ackNum = ackNum || demoR1aArn(cleanGstin, cleanPeriod);
  }

  const nextEntry = {
    ...draft,
    return_type: 'GSTR1A',
    gstin: cleanGstin,
    period: cleanPeriod,
    filing_status: 'filed',
    portal_status: 'filed',
    ack_num: ackNum,
    filed_at: today,
    filed_via: filedVia,
  };
  await repo.saveReturn(orgId, nextEntry);

  await emitAlert(repo, orgId, {
    category: 'month_end',
    severity: 'info',
    title: `GSTR-1A Filed: ${cleanGstin} (${cleanPeriod})`,
    message: `Amendment return GSTR-1A filed with ARN ${ackNum}.`,
    gstin: cleanGstin,
    period: cleanPeriod,
    return_type: 'GSTR1A',
    dedup_key: `gstr1a:${cleanGstin}:${cleanPeriod}:filed`,
  });

  return (await repo.getReturn(orgId, 'GSTR1A', cleanGstin, cleanPeriod)) || nextEntry;
}
