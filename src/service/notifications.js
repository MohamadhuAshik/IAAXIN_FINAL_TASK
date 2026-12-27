/**
 * Alerts & Notification Service (Phase 1, Build Plan #11).
 * Persists deduplicated in-app/email alerts from compliance calendar reminders,
 * GST notice due dates, and nightly books checks.
 */
import { randomUUID } from 'node:crypto';
import { GstValidationError } from '../errors.js';
import { validateGstin } from '../gstin.js';
import { listCalendarWithSummary, toIsoDate } from './calendar.js';
import { CLOSED_NOTICE_STATUSES, decorateNotice } from './notices.js';

export const NOTIFICATION_CATEGORIES = ['calendar_due', 'notice_due', 'books_mismatch', 'einvoice_failed', 'ewb_expiring', 'month_end', 'general'];
export const NOTIFICATION_SEVERITIES = ['info', 'warning', 'critical'];

/** Create or idempotently update an alert in `notifications`, optionally dispatching via `sendEmail`. */
export async function emitAlert(repo, orgId, alert = {}, { sendEmail } = {}) {
  const category = alert.category || 'general';
  if (!NOTIFICATION_CATEGORIES.includes(category)) {
    throw new GstValidationError('NOTIFICATION_CATEGORY_INVALID', `category must be one of ${NOTIFICATION_CATEGORIES.join(', ')}`, { field: 'category' });
  }
  const severity = alert.severity || 'info';
  if (!NOTIFICATION_SEVERITIES.includes(severity)) {
    throw new GstValidationError('NOTIFICATION_SEVERITY_INVALID', `severity must be one of ${NOTIFICATION_SEVERITIES.join(', ')}`, { field: 'severity' });
  }
  const title = String(alert.title || '').trim();
  const message = String(alert.message || '').trim();
  if (!title || !message) {
    throw new GstValidationError('NOTIFICATION_TEXT_REQUIRED', 'title and message are required');
  }

  const saved = await repo.saveNotification(orgId, {
    notification_id: alert.notification_id || randomUUID(),
    dedup_key: alert.dedup_key ? String(alert.dedup_key) : null,
    category,
    severity,
    title,
    message,
    gstin: alert.gstin ? validateGstin(alert.gstin, { label: 'GSTIN' }) : null,
    entity_type: alert.entity_type || null,
    entity_id: alert.entity_id || null,
    due_date: alert.due_date || null,
    channel: alert.channel === 'email' ? 'email' : 'in_app',
    is_read: false,
    read_at: null,
  });

  const effectiveSendEmail = sendEmail ?? repo?.__defaultSendEmail;
  if (effectiveSendEmail && !saved.is_read && (alert.force_email || saved.email_status !== 'sent')) {
    const emailMeta = await effectiveSendEmail(orgId, saved);
    if (emailMeta && typeof emailMeta === 'object') {
      return {
        ...saved,
        email_status: emailMeta.email_status ?? saved.email_status ?? null,
        email_to: emailMeta.email_to ?? saved.email_to ?? null,
        email_sent_at: emailMeta.email_sent_at ?? saved.email_sent_at ?? null,
        email_error: emailMeta.email_error ?? saved.email_error ?? null,
      };
    }
  }
  return saved;
}

export async function listNotificationsWithSummary(repo, orgId, filters = {}) {
  const query = {};
  if (filters.category) {
    if (!NOTIFICATION_CATEGORIES.includes(filters.category)) {
      throw new GstValidationError('NOTIFICATION_CATEGORY_INVALID', `category must be one of ${NOTIFICATION_CATEGORIES.join(', ')}`, { field: 'category' });
    }
    query.category = filters.category;
  }
  if (filters.severity) {
    if (!NOTIFICATION_SEVERITIES.includes(filters.severity)) {
      throw new GstValidationError('NOTIFICATION_SEVERITY_INVALID', `severity must be one of ${NOTIFICATION_SEVERITIES.join(', ')}`, { field: 'severity' });
    }
    query.severity = filters.severity;
  }
  if (filters.gstin) query.gstin = validateGstin(filters.gstin, { label: 'GSTIN' });

  const allMatching = await repo.listNotifications(orgId, query);
  const unreadCount = allMatching.filter((n) => !n.is_read).length;
  let items = String(filters.unread_only) === 'true'
    ? allMatching.filter((n) => !n.is_read)
    : allMatching;

  const limit = Number(filters.limit);
  if (Number.isInteger(limit) && limit > 0) {
    items = items.slice(0, limit);
  }

  return {
    unread_count: unreadCount,
    total: allMatching.length,
    items,
  };
}

export async function markAlertRead(repo, orgId, notificationId, read = true) {
  const updated = await repo.markNotificationRead(orgId, notificationId, Boolean(read));
  if (!updated) {
    throw new GstValidationError('NOT_FOUND', `Notification ${notificationId} not found`);
  }
  return updated;
}

export async function markAllAlertsRead(repo, orgId, filters = {}) {
  const query = {};
  if (filters.category) query.category = filters.category;
  if (filters.gstin) query.gstin = validateGstin(filters.gstin, { label: 'GSTIN' });
  return repo.markAllNotificationsRead(orgId, query);
}

/**
 * Adapter for `runNightlyBooksCheck(..., { notify })`: stores mismatch alerts into `notifications`.
 */
export function buildBooksMismatchNotifyHook({ repo, sendEmail } = {}) {
  return async ({ orgId, company_gstin: gstin, period, missing_in_gst: missingGst = [], missing_in_books: missingBooks = [], differences = [] }) => {
    const issueCount = missingGst.length + missingBooks.length + differences.length;
    return emitAlert(repo, orgId, {
      dedup_key: `books_mismatch|${gstin}|${period}`,
      category: 'books_mismatch',
      severity: differences.length > 0 || missingGst.length > 0 ? 'critical' : 'warning',
      title: `Books mismatch for ${gstin} (${period})`,
      message: `${issueCount} discrepancy(s): ${missingGst.length} missing in GST, ${missingBooks.length} missing in books, ${differences.length} value differences.`,
      gstin,
      entity_type: 'books_check',
      entity_id: `${gstin}|${period}`,
    }, { sendEmail });
  };
}

/**
 * Scan both `gst_calendar` and `gst_notices` for overdue / due-soon items and persist
 * deduplicated alerts into `notifications`.
 */
export async function generateAllDueReminders({
  repo,
  orgIds,
  today = new Date(),
  calendarDaysAhead = 5,
  noticeDaysAhead = 7,
  sendEmail,
  notify,
} = {}) {
  const todayIso = toIsoDate(today);
  // console.log("todayIso", todayIso)
  const results = [];
  let totalCalendarAlerts = 0;
  let totalNoticeAlerts = 0;

  for (const orgId of orgIds) {
    const createdForOrg = [];

    const { items: calItems } = await listCalendarWithSummary(repo, orgId, {}, today);
    console.log("items===>", calItems)
    const calAlerts = calItems.filter(
      (e) => e.status === 'Overdue' || (e.status === 'Pending' && e.days_remaining >= 0 && e.days_remaining <= calendarDaysAhead),
    );

    for (const item of calAlerts) {
      const overdue = item.status === 'Overdue';
      const msg = overdue
        ? `${item.return_type} for ${item.gstin} (period ${item.period}) was due on ${item.due_date} (${Math.abs(item.days_remaining)} day(s) overdue).`
        : `${item.return_type} for ${item.gstin} (period ${item.period}) is due on ${item.due_date} (${item.days_remaining} day(s) remaining).`;

      const saved = await emitAlert(repo, orgId, {
        dedup_key: `calendar_due|${item.gstin}|${item.return_type}|${item.period}|${item.status}|${item.due_date}`,
        category: 'calendar_due',
        severity: overdue ? 'critical' : 'warning',
        title: overdue ? `Overdue ${item.return_type} — ${item.gstin}` : `${item.return_type} due soon — ${item.gstin}`,
        message: msg,
        gstin: item.gstin,
        entity_type: 'calendar',
        entity_id: `${item.gstin}|${item.return_type}|${item.period}`,
        due_date: item.due_date,
      }, { sendEmail });
      createdForOrg.push(saved);
    }

    const rawNotices = repo.listNotices ? await repo.listNotices(orgId) : [];
    const dueNotices = rawNotices
      .map((n) => decorateNotice(n, todayIso))
      .filter((n) => !CLOSED_NOTICE_STATUSES.has(n.status) && (n.is_overdue || (n.days_remaining >= 0 && n.days_remaining <= noticeDaysAhead)));

    for (const notice of dueNotices) {
      const stateTag = notice.is_overdue ? 'Overdue' : 'DueSoon';
      const refLabel = notice.reference_no ? ` (${notice.reference_no})` : '';
      const msg = notice.is_overdue
        ? `${notice.notice_type}${refLabel} for ${notice.gstin} passed its reply due date ${notice.due_date} (${Math.abs(notice.days_remaining)} day(s) overdue).`
        : `${notice.notice_type}${refLabel} for ${notice.gstin} is due on ${notice.due_date} (${notice.days_remaining} day(s) remaining).`;

      const saved = await emitAlert(repo, orgId, {
        dedup_key: `notice_due|${notice.notice_id}|${stateTag}|${notice.due_date}`,
        category: 'notice_due',
        severity: notice.is_overdue ? 'critical' : 'warning',
        title: notice.is_overdue ? `Overdue GST Notice ${notice.notice_type}` : `GST Notice ${notice.notice_type} due soon`,
        message: msg,
        gstin: notice.gstin,
        entity_type: 'notice',
        entity_id: notice.notice_id,
        due_date: notice.due_date,
      }, { sendEmail });
      createdForOrg.push(saved);
    }

    if (notify && createdForOrg.length) {
      await notify(orgId, createdForOrg);
    }

    totalCalendarAlerts += calAlerts.length;
    totalNoticeAlerts += dueNotices.length;
    results.push({
      orgId,
      calendar_alerts: calAlerts.length,
      notice_alerts: dueNotices.length,
      alert_count: createdForOrg.length,
    });
  }

  return {
    checked_orgs: orgIds.length,
    calendar_alerts: totalCalendarAlerts,
    notice_alerts: totalNoticeAlerts,
    total_alerts: totalCalendarAlerts + totalNoticeAlerts,
    results,
  };
}
