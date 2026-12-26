/**
 * e-Waybill Validity Tracking & Hourly Expiry Watch (Gap #58 / Build Plan #16).
 * Evaluates valid_upto against NIC's ±8h extend window and emits deduplicated alerts.
 */
import { emitAlert } from './notifications.js';
import { GstValidationError } from '../errors.js';

const EIGHT_HOURS_MS = 8 * 3600 * 1000;
const TWENTY_FOUR_HOURS_MS = 24 * 3600 * 1000;

/**
 * Convert ISO ('YYYY-MM-DD') / Date / 'DD/MM/YYYY' into 'DD/MM/YYYY' for NIC GetEwayBillsByDate.
 */
export function formatDateDDMMYYYY(input, fallback = new Date()) {
  if (!input) {
    const dt = fallback instanceof Date ? fallback : new Date(fallback);
    return `${String(dt.getUTCDate()).padStart(2, '0')}/${String(dt.getUTCMonth() + 1).padStart(2, '0')}/${dt.getUTCFullYear()}`;
  }
  const s = String(input).trim();
  if (/^\d{2}\/\d{2}\/\d{4}$/.test(s)) return s;
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[3]}/${iso[2]}/${iso[1]}`;
  const dt = new Date(s);
  if (Number.isNaN(dt.getTime())) {
    throw new GstValidationError('INVALID_DATE', `Invalid date format "${s}". Use YYYY-MM-DD or DD/MM/YYYY.`, { field: 'date' });
  }
  return `${String(dt.getUTCDate()).padStart(2, '0')}/${String(dt.getUTCMonth() + 1).padStart(2, '0')}/${dt.getUTCFullYear()}`;
}

export function appendEwbHistory(prevHistory = [], entry) {
  const list = Array.isArray(prevHistory) ? [...prevHistory] : [];
  const next = {
    event_type: entry.event_type || 'Synced',
    timestamp: entry.timestamp || new Date().toISOString(),
    summary: entry.summary || '',
    details: entry.details || {},
  };
  const dup = list.some(
    (x) => x.event_type === next.event_type && x.timestamp === next.timestamp && x.summary === next.summary,
  );
  if (!dup) list.push(next);
  return list.slice(-50);
}

/**
 * Parse ISO or NIC DD/MM/YYYY hh:mm:ss AM/PM timestamp into a Date, or null.
 */
export function parseEwbTimestamp(val) {
  if (!val) return null;
  if (val instanceof Date) return Number.isNaN(val.getTime()) ? null : val;
  const s = String(val).trim();
  if (!s) return null;

  // NIC format: "26/11/2026 11:59:00 PM" or "26/11/2026 23:59:00"
  const dmy = s.match(/^(\d{2})\/(\d{2})\/(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*(AM|PM))?$/i);
  if (dmy) {
    const day = Number(dmy[1]);
    const month = Number(dmy[2]) - 1;
    const year = Number(dmy[3]);
    let hour = Number(dmy[4]);
    const minute = Number(dmy[5]);
    const second = Number(dmy[6] || 0);
    const ampm = dmy[7]?.toUpperCase();
    if (ampm === 'PM' && hour < 12) hour += 12;
    if (ampm === 'AM' && hour === 12) hour = 0;
    // NIC timestamps are IST (UTC+05:30)
    const utcMs = Date.UTC(year, month, day, hour - 5, minute - 30, second);
    const d = new Date(utcMs);
    return Number.isNaN(d.getTime()) ? null : d;
  }

  // Space-separated SQL/ISO-like: "2026-11-26 10:05:00"
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(s) ? `${s.replace(' ', 'T')}Z` : s;
  const dt = new Date(normalized);
  return Number.isNaN(dt.getTime()) ? null : dt;
}

/**
 * Evaluate validity and NIC ±8h extend eligibility for a single EWB document.
 */
export function evaluateEwbValidity(doc, log = null, { now = new Date(), warnHours = 8 } = {}) {
  const nowDate = now instanceof Date ? now : new Date(now);
  const nowMs = nowDate.getTime();
  const ewbNo = doc?.ewaybill ? String(doc.ewaybill) : (log?.e_waybill_number ? String(log.e_waybill_number) : null);
  const rawValidUpto = log?.valid_upto || doc?.ewaybill_valid_upto || doc?.valid_upto || null;
  const validDate = parseEwbTimestamp(rawValidUpto);
  const validUptoIso = validDate ? validDate.toISOString() : null;

  const isCancelled = Boolean(log?.is_cancelled || doc?.e_waybill_status === 'Cancelled' || !doc?.ewaybill);
  const assignedTransporter = doc?.transport?.gst_transporter_id && doc.transport.gst_transporter_id !== doc.company_gstin
    ? doc.transport.gst_transporter_id
    : null;

  let validityState = 'Active';
  let hoursRemaining = null;
  let withinExtendWindow = false;
  let canExtendNow = false;
  let extendBlockedReason = null;

  if (isCancelled) {
    validityState = 'Cancelled';
  } else if (validDate) {
    const diffMs = validDate.getTime() - nowMs;
    hoursRemaining = Math.round((diffMs / 3600000) * 10) / 10;
    withinExtendWindow = Math.abs(diffMs) <= EIGHT_HOURS_MS;

    if (diffMs < 0) {
      validityState = 'Expired';
    } else if (diffMs <= warnHours * 3600 * 1000) {
      validityState = 'Expiring Soon';
    } else {
      validityState = 'Active';
    }

    if (withinExtendWindow) {
      if (assignedTransporter) {
        extendBlockedReason = `Assigned transporter (${assignedTransporter}) must extend this e-Waybill.`;
      } else {
        canExtendNow = true;
      }
    }
  }

  return {
    doc_type: doc.doc_type,
    name: doc.name,
    fiscal_year: doc.fiscal_year,
    company_gstin: doc.company_gstin,
    party_name: doc.party_name || null,
    posting_date: doc.posting_date,
    ewaybill: ewbNo,
    ewaybill_date: log?.e_waybill_date || doc.ewaybill_date || null,
    valid_upto: validUptoIso || rawValidUpto,
    valid_upto_raw: rawValidUpto,
    hours_remaining: hoursRemaining,
    validity_state: validityState,
    within_extend_window: withinExtendWindow,
    can_extend_now: canExtendNow,
    extend_blocked_reason: extendBlockedReason,
    assigned_transporter_id: assignedTransporter,
    vehicle_no: doc.transport?.vehicle_no || null,
    distance: doc.transport?.distance ?? null,
    base_grand_total: doc.base_rounded_total ?? doc.base_grand_total ?? 0,
  };
}

/**
 * List e-Waybills with live validity/extend status for an org.
 */
export async function listEwbValidity(repo, orgId, { companyGstin, status, now = new Date(), warnHours = 8 } = {}) {
  const [docs, ewbLogs] = await Promise.all([
    repo.listDocuments({ orgId, companyGstin: companyGstin || undefined }),
    repo.listEWaybills ? repo.listEWaybills(orgId) : [],
  ]);

  const byEwb = new Map();
  const byDoc = new Map();
  for (const log of ewbLogs) {
    if (log.e_waybill_number) byEwb.set(String(log.e_waybill_number), log);
    if (log.reference_name) byDoc.set(log.reference_name, log);
  }

  const all = [];
  for (const d of docs) {
    if ((d.docstatus ?? 1) !== 1 || !d.ewaybill) continue;
    const log = byEwb.get(String(d.ewaybill)) || byDoc.get(d.name) || null;
    all.push(evaluateEwbValidity(d, log, { now, warnHours }));
  }

  all.sort((a, b) => {
    const aMs = parseEwbTimestamp(a.valid_upto)?.getTime() ?? Number.MAX_SAFE_INTEGER;
    const bMs = parseEwbTimestamp(b.valid_upto)?.getTime() ?? Number.MAX_SAFE_INTEGER;
    return aMs - bMs;
  });

  const filtered = status
    ? all.filter((r) => (status === 'Extendable' ? r.can_extend_now || r.within_extend_window : r.validity_state === status))
    : all;

  const summary = {
    total: all.length,
    active: all.filter((r) => r.validity_state === 'Active').length,
    expiring_soon: all.filter((r) => r.validity_state === 'Expiring Soon').length,
    expired: all.filter((r) => r.validity_state === 'Expired').length,
    extendable_now: all.filter((r) => r.within_extend_window).length,
  };

  return { summary, items: filtered };
}

/**
 * Hourly Temporal activity / on-demand scanner: alerts for Expiring Soon and recently Expired EWBs.
 */
export async function runEwbExpiryWatch({
  repo,
  orgIds,
  now = new Date(),
  warnHours = 8,
  sendEmail,
  notify,
} = {}) {
  const nowDate = now instanceof Date ? now : new Date(now);
  const nowMs = nowDate.getTime();
  const results = [];
  let totalAlerts = 0;

  for (const orgId of orgIds) {
    const { summary, items } = await listEwbValidity(repo, orgId, { now: nowDate, warnHours });
    const createdForOrg = [];

    for (const item of items) {
      const validMs = parseEwbTimestamp(item.valid_upto)?.getTime();
      const isExpiring = item.validity_state === 'Expiring Soon';
      const isRecentExpired = item.validity_state === 'Expired' && validMs && (nowMs - validMs) <= TWENTY_FOUR_HOURS_MS;
      if (!isExpiring && !isRecentExpired) continue;

      const graceHoursLeft = validMs ? Math.max(0, Math.round(((validMs + EIGHT_HOURS_MS - nowMs) / 3600000) * 10) / 10) : 0;
      let msg;
      if (isExpiring) {
        msg = `e-Waybill ${item.ewaybill} (${item.name}) expires in ${Math.max(0, item.hours_remaining)}h (${item.valid_upto}). Extend validity before it expires.`;
      } else if (item.within_extend_window) {
        msg = `e-Waybill ${item.ewaybill} (${item.name}) expired ${Math.abs(item.hours_remaining)}h ago — extend grace window closes in ${graceHoursLeft}h!`;
      } else {
        msg = `e-Waybill ${item.ewaybill} (${item.name}) expired ${Math.abs(item.hours_remaining)}h ago and the 8h extend window has closed.`;
      }
      if (item.extend_blocked_reason) {
        msg += ` ${item.extend_blocked_reason}`;
      }

      const saved = await emitAlert(repo, orgId, {
        dedup_key: `ewb_expiring|${item.ewaybill}|${item.validity_state}|${item.valid_upto || 'unknown'}`,
        category: 'ewb_expiring',
        severity: isRecentExpired ? 'critical' : 'warning',
        title: isRecentExpired
          ? `Expired e-Waybill ${item.ewaybill} (${item.name})`
          : `e-Waybill ${item.ewaybill} expiring soon (${item.name})`,
        message: msg,
        gstin: item.company_gstin,
        entity_type: 'ewaybill',
        entity_id: `${item.doc_type}|${item.name}`,
        due_date: item.valid_upto ? String(item.valid_upto).slice(0, 10) : null,
      }, { sendEmail });

      createdForOrg.push(saved);
    }

    if (notify && createdForOrg.length) {
      await notify(orgId, createdForOrg);
    }

    totalAlerts += createdForOrg.length;
    results.push({
      orgId,
      ...summary,
      alerts_emitted: createdForOrg.length,
    });
  }

  return {
    checked_orgs: orgIds.length,
    total_alerts: totalAlerts,
    results,
  };
}

function isPortalCancelled(portalRow = {}) {
  const st = String(portalRow.status || portalRow.ewbStatus || '').trim().toUpperCase();
  const reject = String(portalRow.rejectStatus || '').trim().toUpperCase();
  return st === 'CNL' || st === 'CANCELLED' || st === 'C' || reject === 'Y';
}

function mapPortalVehHistory(list = []) {
  if (!Array.isArray(list)) return [];
  return list.map((v) => ({
    upd_mode: v.updMode || v.upd_mode || 'API',
    vehicle_no: v.vehicleNo || v.vehicle_no || null,
    from_place: v.fromPlace || v.from_place || null,
    trans_mode: v.transMode || v.trans_mode || null,
    entered_date: v.enteredDate || v.entered_date || null,
  }));
}

/**
 * Sync a single e-Waybill from NIC GetEwayBill, update gst_e_waybill_log, and reconcile external cancellations.
 */
export async function syncEWaybillByNumber({
  repo,
  orgId,
  doc = null,
  ewbNo = null,
  api,
  now = new Date(),
} = {}) {
  const nowDate = now instanceof Date ? now : new Date(now);
  const resolvedNo = String(ewbNo || doc?.ewaybill || '').trim();
  if (!resolvedNo) {
    throw new GstValidationError('EWB_NOT_FOUND', 'No e-Waybill number found for this document');
  }
  const existingLogs = repo.listEWaybills
    ? await repo.listEWaybills(orgId, { e_waybill_number: resolvedNo })
    : [];
  const prevLog = existingLogs[0] || {};
  const portalRes = await api.ewaybill.getEWaybill(resolvedNo);
  const cancelled = isPortalCancelled(portalRes);
  const parsedValid = parseEwbTimestamp(portalRes?.validUpto);
  const validUpto = parsedValid ? parsedValid.toISOString() : (portalRes?.validUpto || prevLog.valid_upto || null);
  const parsedEwbDt = parseEwbTimestamp(portalRes?.ewayBillDate || portalRes?.ewbDate);
  const ewbDate = parsedEwbDt ? parsedEwbDt.toISOString() : (portalRes?.ewayBillDate || prevLog.e_waybill_date || null);
  const vehHistory = mapPortalVehHistory(portalRes?.VehiclListDetails || portalRes?.vehicleListDetails || []);
  const latestVeh = vehHistory.length ? vehHistory[vehHistory.length - 1] : null;
  const portalStatus = String(portalRes?.status || (cancelled ? 'CNL' : 'ACT')).toUpperCase();

  const syncEvent = {
    event_type: cancelled ? 'Cancelled on Portal' : 'Portal Synced',
    timestamp: nowDate.toISOString(),
    summary: cancelled
      ? `Portal status ${portalStatus}${portalRes?.cancelDate ? ` on ${portalRes.cancelDate}` : ''}`
      : `Portal status ${portalStatus}${validUpto ? ` · Valid upto ${validUpto}` : ''}`,
    details: {
      portal_status: portalStatus,
      extended_times: Number(portalRes?.extendedTimes ?? prevLog.extended_times ?? 0),
      vehicle_no: portalRes?.vehicleNo || latestVeh?.vehicle_no || null,
    },
  };

  const logEntry = {
    e_waybill_number: resolvedNo,
    ...(prevLog.reference_name || doc?.name ? { reference_name: prevLog.reference_name || doc.name } : {}),
    ...(doc?.doc_type ? { reference_doctype: doc.doc_type } : {}),
    ...(ewbDate ? { e_waybill_date: ewbDate } : {}),
    ...(validUpto ? { valid_upto: validUpto } : {}),
    portal_status: portalStatus,
    is_cancelled: cancelled,
    extended_times: Number(portalRes?.extendedTimes ?? prevLog.extended_times ?? 0),
    reject_status: portalRes?.rejectStatus || prevLog.reject_status || 'N',
    portal_vehicle_no: portalRes?.vehicleNo || latestVeh?.vehicle_no || prevLog.portal_vehicle_no || null,
    portal_transporter_id: portalRes?.transporterId || prevLog.portal_transporter_id || null,
    gen_gstin: portalRes?.genGstin || prevLog.gen_gstin || doc?.company_gstin || null,
    doc_no: portalRes?.docNo || prevLog.doc_no || doc?.name || null,
    portal_vehicle_history: vehHistory.length ? vehHistory : (prevLog.portal_vehicle_history || []),
    last_synced_at: nowDate.toISOString(),
    history: appendEwbHistory(prevLog.history, syncEvent),
  };

  if (repo.logEWaybill) {
    await repo.logEWaybill(orgId, logEntry);
  }

  let externalCancelDetected = false;
  if (doc && cancelled && (doc.e_waybill_status !== 'Cancelled' || doc.ewaybill)) {
    externalCancelDetected = true;
    await repo.updateDocument(orgId, doc, { ewaybill: '', e_waybill_status: 'Cancelled' });
  }

  return {
    synced: true,
    ewaybill: resolvedNo,
    portal_status: portalStatus,
    is_cancelled: cancelled,
    valid_upto: validUpto,
    extended_times: logEntry.extended_times,
    external_cancel_detected: externalCancelDetected,
    last_synced_at: logEntry.last_synced_at,
    log: logEntry,
  };
}

/**
 * Sync generated / counterparty e-Waybills for a date via NIC GetEwayBillsByDate.
 */
export async function syncEWaybillsByDate({
  repo,
  orgId,
  date,
  api,
  companyGstin,
  now = new Date(),
} = {}) {
  const nowDate = now instanceof Date ? now : new Date(now);
  const dmy = formatDateDDMMYYYY(date, nowDate);
  const raw = await api.ewaybill.getEWaybillsByDate(dmy);
  const portalRows = Array.isArray(raw) ? raw : [];

  const [docs, existingLogs] = await Promise.all([
    repo.listDocuments({ orgId }),
    repo.listEWaybills ? repo.listEWaybills(orgId) : [],
  ]);

  const docByEwb = new Map(docs.filter((d) => d.ewaybill).map((d) => [String(d.ewaybill), d]));
  const docByName = new Map(docs.map((d) => [d.name, d]));
  const logByEwb = new Map(existingLogs.filter((l) => l.e_waybill_number).map((l) => [String(l.e_waybill_number), l]));

  let matchedLocal = 0;
  let portalOnly = 0;
  const syncedItems = [];

  for (const row of portalRows) {
    const ewbNo = String(row.ewbNo || row.ewayBillNo || '').trim();
    if (!ewbNo) continue;
    const prevLog = logByEwb.get(ewbNo) || {};
    const matchedDoc = docByEwb.get(ewbNo) || (row.docNo ? docByName.get(String(row.docNo)) : null) || null;
    if (matchedDoc) matchedLocal += 1;
    else portalOnly += 1;

    const cancelled = isPortalCancelled(row);
    const parsedValid = parseEwbTimestamp(row.validUpto);
    const validUpto = parsedValid ? parsedValid.toISOString() : (row.validUpto || prevLog.valid_upto || null);
    const parsedDt = parseEwbTimestamp(row.ewayBillDate || row.ewbDate);
    const ewbDate = parsedDt ? parsedDt.toISOString() : (row.ewayBillDate || row.ewbDate || prevLog.e_waybill_date || null);
    const portalStatus = String(row.status || (cancelled ? 'CNL' : 'ACT')).toUpperCase();

    const entry = {
      e_waybill_number: ewbNo,
      ...(matchedDoc ? { reference_name: matchedDoc.name, reference_doctype: matchedDoc.doc_type } : {}),
      ...(ewbDate ? { e_waybill_date: ewbDate } : {}),
      ...(validUpto ? { valid_upto: validUpto } : {}),
      portal_status: portalStatus,
      is_cancelled: cancelled,
      gen_gstin: row.genGstin || prevLog.gen_gstin || matchedDoc?.company_gstin || companyGstin || null,
      doc_no: row.docNo || prevLog.doc_no || matchedDoc?.name || null,
      doc_date: row.docDate || prevLog.doc_date || null,
      tot_inv_val: row.totInvValue ?? prevLog.tot_inv_val ?? matchedDoc?.base_grand_total ?? null,
      portal_vehicle_no: row.vehicleNo || prevLog.portal_vehicle_no || null,
      portal_transporter_id: row.transporterId || prevLog.portal_transporter_id || null,
      source: matchedDoc ? 'local' : 'portal_only',
      last_synced_at: nowDate.toISOString(),
      history: appendEwbHistory(prevLog.history, {
        event_type: 'Date Sync',
        timestamp: nowDate.toISOString(),
        summary: `Synced via GetEwayBillsByDate (${dmy}) · Status ${portalStatus}`,
        details: { date: dmy, gen_gstin: row.genGstin || null },
      }),
    };

    if (repo.logEWaybill) {
      await repo.logEWaybill(orgId, entry);
    }
    if (matchedDoc && cancelled && (matchedDoc.e_waybill_status !== 'Cancelled' || matchedDoc.ewaybill)) {
      await repo.updateDocument(orgId, matchedDoc, { ewaybill: '', e_waybill_status: 'Cancelled' });
    }
    syncedItems.push(entry);
  }

  return {
    date: dmy,
    total_fetched: syncedItems.length,
    matched_local: matchedLocal,
    portal_only: portalOnly,
    items: syncedItems,
  };
}

/**
 * Nightly Temporal job / manual trigger: sync active EWBs + today's portal EWBs across orgs.
 */
export async function runEwbStatusSync({
  repo,
  orgIds,
  portalFor,
  date,
  syncByDate = true,
  now = new Date(),
  sendEmail,
  notify,
} = {}) {
  if (!portalFor) {
    return { skipped: true, reason: 'PORTAL_NOT_CONFIGURED', checked_orgs: 0, total_synced: 0, results: [] };
  }
  const nowDate = now instanceof Date ? now : new Date(now);
  const results = [];
  let totalSynced = 0;
  let totalPortalFetched = 0;
  let totalExternalCancellations = 0;

  for (const orgId of orgIds || []) {
    const [docs, settings] = await Promise.all([
      repo.listDocuments({ orgId }),
      repo.getSettings ? repo.getSettings(orgId) : {},
    ]);
    const activeEwbDocs = docs.filter((d) => (d.docstatus ?? 1) === 1 && d.ewaybill && d.e_waybill_status !== 'Cancelled');
    const orgAlerts = [];
    let syncedCount = 0;
    let extCancelCount = 0;
    const errors = [];

    for (const doc of activeEwbDocs) {
      try {
        const api = await portalFor(orgId, settings || {});
        const res = await syncEWaybillByNumber({ repo, orgId, doc, api, now: nowDate });
        syncedCount += 1;
        if (res.external_cancel_detected) {
          extCancelCount += 1;
          const alert = await emitAlert(repo, orgId, {
            dedup_key: `ewb_external_cancel|${res.ewaybill}`,
            category: 'ewb_expiring',
            severity: 'warning',
            title: `e-Waybill ${res.ewaybill} cancelled on portal (${doc.name})`,
            message: `Nightly status sync detected e-Waybill ${res.ewaybill} for ${doc.name} is Cancelled on GST portal and updated local status.`,
            gstin: doc.company_gstin,
            entity_type: 'ewaybill',
            entity_id: `${doc.doc_type}|${doc.name}`,
          }, { sendEmail });
          orgAlerts.push(alert);
        }
      } catch (err) {
        errors.push({ name: doc.name, ewaybill: doc.ewaybill, message: err.message });
      }
    }

    let dateFetched = 0;
    if (syncByDate) {
      try {
        const api = await portalFor(orgId, settings || {});
        const byDateRes = await syncEWaybillsByDate({ repo, orgId, date: date || nowDate, api, now: nowDate });
        dateFetched = byDateRes.total_fetched;
      } catch (err) {
        errors.push({ stage: 'syncByDate', message: err.message });
      }
    }

    if (notify && orgAlerts.length) {
      await notify(orgId, orgAlerts);
    }

    totalSynced += syncedCount;
    totalPortalFetched += dateFetched;
    totalExternalCancellations += extCancelCount;
    results.push({
      orgId,
      synced_count: syncedCount,
      portal_date_fetched: dateFetched,
      external_cancellations: extCancelCount,
      errors,
    });
  }

  return {
    checked_orgs: (orgIds || []).length,
    total_synced: totalSynced,
    total_portal_fetched: totalPortalFetched,
    external_cancellations: totalExternalCancellations,
    results,
  };
}

/**
 * Full E-Waybill Tracker list (linked active/expired/cancelled EWBs + portal-only counterparty EWBs).
 */
export async function listEwbTracker(
  repo,
  orgId,
  { companyGstin, status, fromDate, toDate, search, now = new Date(), warnHours = 8 } = {},
) {
  const [docs, ewbLogs] = await Promise.all([
    repo.listDocuments({ orgId, companyGstin: companyGstin || undefined }),
    repo.listEWaybills ? repo.listEWaybills(orgId) : [],
  ]);

  const docByEwb = new Map();
  const docByName = new Map();
  for (const d of docs) {
    if (d.ewaybill) docByEwb.set(String(d.ewaybill), d);
    docByName.set(d.name, d);
  }

  const rowsByEwb = new Map();
  for (const log of ewbLogs) {
    const ewbNo = log.e_waybill_number ? String(log.e_waybill_number) : '';
    if (!ewbNo) continue;
    const doc = docByEwb.get(ewbNo) || (log.reference_name ? docByName.get(log.reference_name) : null) || null;
    if (companyGstin && (doc?.company_gstin || log.gen_gstin) !== companyGstin) continue;

    const syntheticDoc = doc || {
      doc_type: log.reference_doctype || 'portal_ewaybill',
      name: log.reference_name || log.doc_no || ewbNo,
      fiscal_year: null,
      company_gstin: log.gen_gstin || '',
      party_name: null,
      posting_date: log.doc_date || (log.e_waybill_date ? String(log.e_waybill_date).slice(0, 10) : ''),
      ewaybill: ewbNo,
      e_waybill_status: log.is_cancelled ? 'Cancelled' : 'Generated',
      transport: { vehicle_no: log.portal_vehicle_no || null, gst_transporter_id: log.portal_transporter_id || null },
      base_grand_total: log.tot_inv_val ?? 0,
    };

    const ev = evaluateEwbValidity(syntheticDoc, log, { now, warnHours });
    rowsByEwb.set(ewbNo, {
      ...ev,
      source: doc ? 'local' : (log.source || 'portal_only'),
      portal_status: log.portal_status || (log.is_cancelled ? 'CNL' : 'ACT'),
      is_cancelled: Boolean(log.is_cancelled || syntheticDoc.e_waybill_status === 'Cancelled'),
      extended_times: Number(log.extended_times || 0),
      doc_no: log.doc_no || doc?.name || null,
      doc_date: log.doc_date || doc?.posting_date || null,
      gen_gstin: log.gen_gstin || doc?.company_gstin || null,
      vehicle_no: doc?.transport?.vehicle_no || log.portal_vehicle_no || null,
      transporter_id: doc?.transport?.gst_transporter_id || log.portal_transporter_id || null,
      last_synced_at: log.last_synced_at || null,
      history_count: (log.history?.length || 0) + (log.portal_vehicle_history?.length || 0),
    });
  }

  // Ensure any local doc with an EWB that has no log yet also appears
  for (const doc of docs) {
    if (!doc.ewaybill) continue;
    const ewbNo = String(doc.ewaybill);
    if (rowsByEwb.has(ewbNo)) continue;
    const ev = evaluateEwbValidity(doc, null, { now, warnHours });
    rowsByEwb.set(ewbNo, {
      ...ev,
      source: 'local',
      portal_status: doc.e_waybill_status === 'Cancelled' ? 'CNL' : 'ACT',
      is_cancelled: doc.e_waybill_status === 'Cancelled',
      extended_times: 0,
      doc_no: doc.name,
      doc_date: doc.posting_date,
      gen_gstin: doc.company_gstin,
      vehicle_no: doc.transport?.vehicle_no || null,
      transporter_id: doc.transport?.gst_transporter_id || null,
      last_synced_at: null,
      history_count: 0,
    });
  }

  const all = [...rowsByEwb.values()].sort((a, b) => {
    const aMs = new Date(a.ewaybill_date || a.doc_date || 0).getTime();
    const bMs = new Date(b.ewaybill_date || b.doc_date || 0).getTime();
    return bMs - aMs;
  });

  const q = String(search || '').trim().toLowerCase();
  const filtered = all.filter((r) => {
    if (status) {
      if (status === 'Portal Only' && r.source !== 'portal_only') return false;
      else if (status === 'Extendable' && !(r.can_extend_now || r.within_extend_window)) return false;
      else if (!['Portal Only', 'Extendable'].includes(status) && r.validity_state !== status) return false;
    }
    const rowDate = String(r.posting_date || r.doc_date || (r.ewaybill_date ? String(r.ewaybill_date).slice(0, 10) : '')).slice(0, 10);
    if (fromDate && rowDate && rowDate < fromDate) return false;
    if (toDate && rowDate && rowDate > toDate) return false;
    if (q) {
      const hay = [r.ewaybill, r.name, r.doc_no, r.party_name, r.company_gstin, r.gen_gstin, r.vehicle_no, r.transporter_id]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const summary = {
    total: filtered.length,
    active: filtered.filter((r) => r.validity_state === 'Active').length,
    expiring_soon: filtered.filter((r) => r.validity_state === 'Expiring Soon').length,
    expired: filtered.filter((r) => r.validity_state === 'Expired').length,
    cancelled: filtered.filter((r) => r.validity_state === 'Cancelled').length,
    portal_only: filtered.filter((r) => r.source === 'portal_only').length,
    last_synced_at: filtered.map((r) => r.last_synced_at).filter(Boolean).sort().at(-1) || null,
  };

  return { summary, items: filtered };
}

/**
 * Unified chronological audit history for a single e-Waybill (log history + portal vehicle history + gst_api_log).
 */
export async function getEWaybillHistory(repo, orgId, ewbNo, { now = new Date() } = {}) {
  const num = String(ewbNo || '').trim();
  const [logs, docs, apiLogs] = await Promise.all([
    repo.listEWaybills ? repo.listEWaybills(orgId, { e_waybill_number: num }) : [],
    repo.listDocuments({ orgId }),
    repo.listApiLogs ? repo.listApiLogs(orgId, {}, 300) : [],
  ]);

  const log = logs[0] || null;
  const doc = docs.find((d) => String(d.ewaybill) === num)
    || (log?.reference_name ? docs.find((d) => d.name === log.reference_name) : null)
    || null;

  if (!log && !doc) {
    throw new GstValidationError('EWB_NOT_FOUND', `e-Waybill ${num} not found in local tracker`);
  }

  const validity = doc
    ? evaluateEwbValidity(doc, log, { now })
    : evaluateEwbValidity({
      doc_type: log?.reference_doctype || 'portal_ewaybill',
      name: log?.reference_name || log?.doc_no || num,
      company_gstin: log?.gen_gstin || '',
      ewaybill: num,
      e_waybill_status: log?.is_cancelled ? 'Cancelled' : 'Generated',
    }, log, { now });

  const timeline = [];
  const seen = new Set();
  const pushEvent = (ev) => {
    const key = `${ev.event_type}|${String(ev.timestamp || '').slice(0, 19)}|${ev.summary}`;
    if (seen.has(key)) return;
    seen.add(key);
    timeline.push(ev);
  };

  if (log?.e_waybill_date) {
    pushEvent({
      event_type: 'Generated',
      timestamp: log.e_waybill_date,
      summary: `e-Waybill ${num} generated${log.valid_upto ? ` · Valid upto ${log.valid_upto}` : ''}`,
      source: 'log',
      details: { valid_upto: log.valid_upto || null },
    });
  }

  for (const h of log?.history || []) {
    pushEvent({ ...h, source: 'log' });
  }

  for (const v of log?.portal_vehicle_history || []) {
    pushEvent({
      event_type: v.upd_mode === 'EXTENDVALIDITY' ? 'Validity Extended' : 'Portal Part-B Entry',
      timestamp: v.entered_date || log?.last_synced_at || null,
      summary: `Vehicle ${v.vehicle_no || 'N/A'}${v.from_place ? ` at ${v.from_place}` : ''} (${v.upd_mode || 'NIC'})`,
      source: 'portal',
      details: v,
    });
  }

  for (const a of apiLogs) {
    const reqEwb = a.request?.ewbNo != null ? String(a.request.ewbNo) : null;
    const resEwb = a.response?.result?.ewayBillNo != null
      ? String(a.response.result.ewayBillNo)
      : (a.response?.result?.EwbNo != null ? String(a.response.result.EwbNo) : null);
    const paramEwb = a.params?.ewbNo != null ? String(a.params.ewbNo) : null;
    if (reqEwb !== num && resEwb !== num && paramEwb !== num) continue;

    const action = a.params?.action || (a.url?.includes('GetEwayBill') ? 'GetEwayBill' : a.url?.includes('/ewaybill') ? 'GENEWAYBILL_IRN' : 'API');
    const labelMap = {
      GENEWAYBILL: 'Generated (Direct NIC)',
      GENEWAYBILL_IRN: 'Generated (by IRN)',
      VEHEWB: 'Vehicle Updated (Part-B)',
      UPDATETRANSPORTER: 'Transporter Updated',
      EXTENDVALIDITY: 'Validity Extended',
      CANEWB: 'Cancelled',
      GetEwayBill: 'Portal Status Checked',
    };
    const ts = a.created_at instanceof Date ? a.created_at.toISOString() : a.created_at;
    let summary = `${labelMap[action] || action}`;
    if (action === 'VEHEWB' && a.request?.vehicleNo) {
      summary += ` → ${a.request.vehicleNo}${a.request.fromPlace ? ` (${a.request.fromPlace})` : ''}`;
    } else if (action === 'UPDATETRANSPORTER' && a.request?.transporterId) {
      summary += ` → ${a.request.transporterId}`;
    } else if (action === 'EXTENDVALIDITY' && a.response?.result?.validUpto) {
      summary += ` → Valid upto ${a.response.result.validUpto}`;
    } else if (action === 'CANEWB') {
      summary += ` (${a.request?.cancelRmrk || 'Cancelled'})`;
    }
    pushEvent({
      event_type: labelMap[action] || action,
      timestamp: ts,
      summary,
      source: 'api_log',
      details: { action, request: a.request || null, response: a.response?.result || null },
    });
  }

  timeline.sort((a, b) => new Date(b.timestamp || 0).getTime() - new Date(a.timestamp || 0).getTime());

  return {
    ewaybill: num,
    validity,
    document: doc
      ? {
          doc_type: doc.doc_type,
          name: doc.name,
          fiscal_year: doc.fiscal_year,
          posting_date: doc.posting_date,
          party_name: doc.party_name,
          company_gstin: doc.company_gstin,
          base_grand_total: doc.base_rounded_total ?? doc.base_grand_total ?? 0,
          transport: doc.transport || null,
        }
      : null,
    log,
    timeline,
  };
}
