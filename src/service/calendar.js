/**
 * GST Compliance Calendar (Phase 1, Build Plan #9).
 * Computes statutory GST return due dates per registered GSTIN and period, preserves manual
 * extensions, syncs filing status from `gst_return_log`, and powers `dueDateReminders`.
 */
import { GstValidationError } from '../errors.js';
import { validateGstin, guessGstCategory } from '../gstin.js';

export const CALENDAR_RETURN_TYPES = ['GSTR1', 'IFF', 'GSTR3B', 'GSTR2B', 'GSTR6', 'CMP08', 'GSTR4', 'GSTR9'];
export const CALENDAR_STATUSES = ['Pending', 'Filed', 'Overdue', 'Not Applicable'];

// QRMP GSTR-3B Group X states/UTs (due 22nd of month after quarter; Group Y = 24th)
const QRMP_GROUP_X_STATES = new Set(['22', '23', '24', '26', '27', '29', '30', '31', '32', '33', '34', '35', '36', '37']);
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const PERIOD_RE = /^(0[1-9]|1[0-2])\d{4}$/;

export function assertPeriod(period) {
  if (!PERIOD_RE.test(period || '')) {
    throw new GstValidationError('PERIOD_INVALID', 'period must be MMYYYY, e.g. 112026', { field: 'period' });
  }
  return period;
}

export function assertIsoDate(value, field = 'date') {
  if (!ISO_DATE_RE.test(value || '')) {
    throw new GstValidationError('DATE_INVALID', `${field} must be YYYY-MM-DD`, { field });
  }
  const parsed = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    throw new GstValidationError('DATE_INVALID', `${field} is not a valid calendar date`, { field });
  }
  return value;
}

export function toIsoDate(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

/** Format "MMYYYY" from a Date (UTC). */
export function periodFromDate(date = new Date()) {
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const y = date.getUTCFullYear();
  return `${m}${y}`;
}

/** Default periods when generating calendar without explicit period: previous month + current month. */
export function defaultCalendarPeriods(today = new Date()) {
  const y = today.getUTCFullYear();
  const m = today.getUTCMonth() + 1;
  const prevY = m === 1 ? y - 1 : y;
  const prevM = m === 1 ? 12 : m - 1;
  return [
    `${String(prevM).padStart(2, '0')}${prevY}`,
    `${String(m).padStart(2, '0')}${y}`,
  ];
}

/** Return YYYY-MM-DD in the month immediately following `period` ("MMYYYY"). */
export function dueDateInFollowingMonth(period, day) {
  assertPeriod(period);
  const m = Number(period.slice(0, 2));
  const y = Number(period.slice(2));
  const nextM = m === 12 ? 1 : m + 1;
  const nextY = m === 12 ? y + 1 : y;
  return `${nextY}-${String(nextM).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** Whole-day difference (due - today). Positive = days left, negative = days overdue. */
export function daysBetween(todayIso, dueDateIso) {
  const t = Date.parse(`${todayIso}T00:00:00Z`);
  const d = Date.parse(`${dueDateIso}T00:00:00Z`);
  return Math.round((d - t) / 86_400_000);
}

/**
 * Compute statutory return obligations and due dates for one GSTIN and one period ("MMYYYY").
 * @param {object} gstinEntry
 * @param {string} period
 */
export function computeStatutorySchedule(gstinEntry, period) {
  assertPeriod(period);
  const m = Number(period.slice(0, 2));
  const stateNum = gstinEntry.state_number || gstinEntry.gstin.slice(0, 2);
  const regType = gstinEntry.registration_type || guessGstCategory(gstinEntry.gstin, 'India');
  const freq = gstinEntry.filing_frequency === 'Quarterly' ? 'Quarterly' : 'Monthly';

  if (regType === 'Registered Composition') {
    if (m % 3 !== 0) return [];
    return [{ return_type: 'CMP08', period, statutory_due_date: dueDateInFollowingMonth(period, 18), filing_frequency: 'Quarterly' }];
  }

  if (regType === 'Input Service Distributor') {
    return [{ return_type: 'GSTR6', period, statutory_due_date: dueDateInFollowingMonth(period, 13), filing_frequency: 'Monthly' }];
  }

  if (freq === 'Quarterly') {
    if (m % 3 !== 0) {
      return [{ return_type: 'IFF', period, statutory_due_date: dueDateInFollowingMonth(period, 13), filing_frequency: 'Quarterly' }];
    }
    const gstr3bDay = QRMP_GROUP_X_STATES.has(stateNum) ? 22 : 24;
    return [
      { return_type: 'GSTR1', period, statutory_due_date: dueDateInFollowingMonth(period, 13), filing_frequency: 'Quarterly' },
      { return_type: 'GSTR3B', period, statutory_due_date: dueDateInFollowingMonth(period, gstr3bDay), filing_frequency: 'Quarterly' },
    ];
  }

  return [
    { return_type: 'GSTR1', period, statutory_due_date: dueDateInFollowingMonth(period, 11), filing_frequency: 'Monthly' },
    { return_type: 'GSTR3B', period, statutory_due_date: dueDateInFollowingMonth(period, 20), filing_frequency: 'Monthly' },
  ];
}

function resolveStatus({ existing, returnLog, dueDate, todayIso }) {
  if (existing?.status === 'Not Applicable') return 'Not Applicable';
  if (returnLog?.filing_status && /^filed$/i.test(returnLog.filing_status)) return 'Filed';
  if (existing?.status === 'Filed') return 'Filed';
  return todayIso > dueDate ? 'Overdue' : 'Pending';
}

export function decorateCalendarEntry(entry, todayIso) {
  const status = entry.status === 'Filed' || entry.status === 'Not Applicable'
    ? entry.status
    : (todayIso > entry.due_date ? 'Overdue' : 'Pending');
  const daysRemaining = daysBetween(todayIso, entry.due_date);
  return {
    ...entry,
    status,
    days_remaining: daysRemaining,
    is_extended: Boolean(entry.extended_due_date && entry.extended_due_date !== entry.statutory_due_date),
  };
}

/**
 * Generate or refresh `gst_calendar` entries for all active registered GSTINs (or a single GSTIN).
 * Preserves manual extensions and picks up filed statuses from `gst_return_log`.
 */
export async function generateCalendarForOrg(repo, orgId, { period, periods, gstin, today = new Date() } = {}) {
  const todayIso = toIsoDate(today);
  const targetPeriods = periods?.length ? periods.map(assertPeriod) : (period ? [assertPeriod(period)] : defaultCalendarPeriods(today));

  let registrations = await repo.listGstinRegistrations(orgId, { is_active: true });
  if (gstin) {
    const clean = validateGstin(gstin, { label: 'GSTIN' });
    const match = await repo.getGstinRegistration(orgId, clean);
    registrations = match ? [match] : [{ gstin: clean, state_number: clean.slice(0, 2), filing_frequency: 'Monthly', is_active: true }];
  }

  const saved = [];
  for (const reg of registrations) {
    for (const p of targetPeriods) {
      const obligations = computeStatutorySchedule(reg, p);
      for (const ob of obligations) {
        const existing = await repo.getCalendarEntry(orgId, reg.gstin, ob.return_type, p);
        const logType = ob.return_type === 'IFF' ? 'GSTR1' : ob.return_type;
        const returnLog = await repo.getReturn(orgId, logType, reg.gstin, p);

        const extendedDue = existing?.extended_due_date || null;
        const effectiveDue = extendedDue || ob.statutory_due_date;
        const status = resolveStatus({ existing, returnLog, dueDate: effectiveDue, todayIso });

        const doc = await repo.saveCalendarEntry(orgId, {
          gstin: reg.gstin,
          branch_name: reg.branch_name ?? null,
          state: reg.state ?? null,
          return_type: ob.return_type,
          period: p,
          filing_frequency: ob.filing_frequency,
          statutory_due_date: ob.statutory_due_date,
          extended_due_date: extendedDue,
          extension_reason: existing?.extension_reason ?? null,
          due_date: effectiveDue,
          status,
          filed_on: existing?.filed_on || (returnLog?.filed_at ? String(returnLog.filed_at).slice(0, 10) : null),
          ack_num: existing?.ack_num || returnLog?.ack_num || null,
        });
        saved.push(decorateCalendarEntry(doc, todayIso));
      }
    }
  }
  return { periods: targetPeriods, count: saved.length, items: saved };
}

/** List calendar entries with computed live status, `days_remaining`, and summary counts. */
export async function listCalendarWithSummary(repo, orgId, filters = {}, today = new Date()) {
  const todayIso = toIsoDate(today);
  const query = {};
  if (filters.gstin) query.gstin = validateGstin(filters.gstin, { label: 'GSTIN' });
  if (filters.period) query.period = assertPeriod(filters.period);
  if (filters.return_type) query.return_type = filters.return_type;

  let items = (await repo.listCalendarEntries(orgId, query)).map((e) => decorateCalendarEntry(e, todayIso));
  if (filters.from_date) items = items.filter((e) => e.due_date >= filters.from_date);
  if (filters.to_date) items = items.filter((e) => e.due_date <= filters.to_date);
  if (filters.status) items = items.filter((e) => e.status === filters.status);

  const summary = {
    total: items.length,
    pending: items.filter((e) => e.status === 'Pending').length,
    overdue: items.filter((e) => e.status === 'Overdue').length,
    filed: items.filter((e) => e.status === 'Filed').length,
  };
  return { summary, items };
}

/** Apply a manual due-date extension (notification / portal extension) to an existing calendar entry. */
export async function extendCalendarDueDate(repo, orgId, { gstin, returnType, period, extendedDueDate, reason = null, today = new Date() }) {
  const cleanGstin = validateGstin(gstin, { label: 'GSTIN' });
  if (!CALENDAR_RETURN_TYPES.includes(returnType)) {
    throw new GstValidationError('RETURN_TYPE_INVALID', `return_type must be one of ${CALENDAR_RETURN_TYPES.join(', ')}`, { field: 'return_type' });
  }
  assertPeriod(period);
  const extIso = assertIsoDate(extendedDueDate, 'extended_due_date');
  const existing = await repo.getCalendarEntry(orgId, cleanGstin, returnType, period);
  if (!existing) {
    throw new GstValidationError('NOT_FOUND', `Calendar entry for ${cleanGstin} ${returnType} ${period} not found`);
  }

  const todayIso = toIsoDate(today);
  const nextStatus = existing.status === 'Filed' || existing.status === 'Not Applicable'
    ? existing.status
    : (todayIso > extIso ? 'Overdue' : 'Pending');

  const saved = await repo.saveCalendarEntry(orgId, {
    ...existing,
    extended_due_date: extIso,
    due_date: extIso,
    extension_reason: reason ? String(reason).trim() : null,
    status: nextStatus,
  });
  return decorateCalendarEntry(saved, todayIso);
}

/** Manually update filing status (e.g. Filed outside NDE or Not Applicable). */
export async function updateCalendarStatus(repo, orgId, { gstin, returnType, period, status, filedOn = null, ackNum = null, today = new Date() }) {
  const cleanGstin = validateGstin(gstin, { label: 'GSTIN' });
  if (!CALENDAR_RETURN_TYPES.includes(returnType)) {
    throw new GstValidationError('RETURN_TYPE_INVALID', `return_type must be one of ${CALENDAR_RETURN_TYPES.join(', ')}`, { field: 'return_type' });
  }
  assertPeriod(period);
  if (!CALENDAR_STATUSES.includes(status)) {
    throw new GstValidationError('CALENDAR_STATUS_INVALID', `status must be one of ${CALENDAR_STATUSES.join(', ')}`, { field: 'status' });
  }
  const existing = await repo.getCalendarEntry(orgId, cleanGstin, returnType, period);
  if (!existing) {
    throw new GstValidationError('NOT_FOUND', `Calendar entry for ${cleanGstin} ${returnType} ${period} not found`);
  }
  if (filedOn) assertIsoDate(filedOn, 'filed_on');

  const todayIso = toIsoDate(today);
  const computedStatus = status === 'Pending' && todayIso > existing.due_date ? 'Overdue' : status;
  const saved = await repo.saveCalendarEntry(orgId, {
    ...existing,
    status: computedStatus,
    filed_on: computedStatus === 'Filed' ? (filedOn || todayIso) : null,
    ack_num: computedStatus === 'Filed' ? (ackNum || existing.ack_num || null) : null,
  });
  return decorateCalendarEntry(saved, todayIso);
}

/**
 * Daily due-date reminder job (Temporal `dueDateReminders` activity).
 * Finds Overdue items and Pending items due within `daysAhead` days for each org.
 */
export async function runDueDateReminders({ repo, orgIds, notify = () => {}, today = new Date(), daysAhead = 5 }) {
  const todayIso = toIsoDate(today);
  const out = [];
  for (const orgId of orgIds) {
    const entries = (await repo.listCalendarEntries(orgId)).map((e) => decorateCalendarEntry(e, todayIso));
    const alerts = entries.filter((e) =>
      e.status === 'Overdue' || (e.status === 'Pending' && e.days_remaining >= 0 && e.days_remaining <= daysAhead),
    );
    if (alerts.length) await notify(orgId, alerts);
    out.push({ orgId, alertCount: alerts.length, overdue: alerts.filter((a) => a.status === 'Overdue').length, dueSoon: alerts.filter((a) => a.status === 'Pending').length });
  }
  return out;
}
