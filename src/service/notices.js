/**
 * GST Notices Register (Phase 1, Build Plan #10).
 * Manual entry + attachment metadata/upload + reply/status tracking (GSTN has no public Notices API).
 */
import { randomUUID } from 'node:crypto';
import { GstValidationError } from '../errors.js';
import { validateGstin } from '../gstin.js';
import { assertIsoDate, daysBetween, toIsoDate } from './calendar.js';

export const NOTICE_TYPES = [
  'ASMT-10',
  'ASMT-14',
  'DRC-01',
  'DRC-01A',
  'DRC-01B',
  'DRC-01C',
  'SCN',
  'GSTR-3A',
  'REG-03',
  'REG-17',
  'REG-18',
  'RFD-08',
  'RFD-09',
  'ADT-01',
  'ADT-03',
  'Other',
];
export const NOTICE_STATUSES = ['Open', 'In Progress', 'Replied', 'Closed', 'Appealed'];
export const CLOSED_NOTICE_STATUSES = new Set(['Replied', 'Closed']);

const MAX_ATTACHMENTS = 10;
const MAX_ATTACHMENT_BASE64_LEN = 2_000_000;

export function normalizeNoticeAttachments(attachments) {
  if (attachments === undefined) return undefined;
  if (!Array.isArray(attachments)) {
    throw new GstValidationError('ATTACHMENTS_INVALID', 'attachments must be an array', { field: 'attachments' });
  }
  if (attachments.length > MAX_ATTACHMENTS) {
    throw new GstValidationError('ATTACHMENTS_LIMIT', `Maximum ${MAX_ATTACHMENTS} attachments allowed per notice`, { field: 'attachments' });
  }
  return attachments.map((att, idx) => {
    if (!att || typeof att !== 'object' || !String(att.name || '').trim()) {
      throw new GstValidationError('ATTACHMENT_INVALID', `attachments[${idx}].name is required`, { field: 'attachments' });
    }
    const contentBase64 = att.content_base64 ? String(att.content_base64) : null;
    if (contentBase64 && contentBase64.length > MAX_ATTACHMENT_BASE64_LEN) {
      throw new GstValidationError('ATTACHMENT_TOO_LARGE', `Attachment "${att.name}" exceeds 1.5 MB limit`, { field: 'attachments' });
    }
    return {
      id: att.id || randomUUID(),
      name: String(att.name).trim(),
      mime_type: att.mime_type ? String(att.mime_type) : 'application/octet-stream',
      size: Number.isFinite(Number(att.size)) ? Number(att.size) : 0,
      uploaded_at: att.uploaded_at || new Date().toISOString(),
      url: att.url ? String(att.url).trim() : null,
      ...(contentBase64 ? { content_base64: contentBase64 } : {}),
    };
  });
}

function cleanOptionalText(val) {
  if (val === undefined) return undefined;
  if (val === null) return null;
  const trimmed = String(val).trim();
  return trimmed || null;
}

function parseNonNegativeAmount(raw, field) {
  const value = raw === '' || raw === null || raw === undefined ? 0 : Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new GstValidationError('DEMAND_AMOUNT_INVALID', `${field} must be a non-negative number`, { field });
  }
  return value;
}

export function normalizeNoticeInput(body = {}, existing = null, today = new Date()) {
  const gstinSource = body.gstin !== undefined ? body.gstin : existing?.gstin;
  const gstin = validateGstin(gstinSource, { label: 'GSTIN' });

  const noticeType = body.notice_type !== undefined ? body.notice_type : (existing?.notice_type || 'ASMT-10');
  if (!NOTICE_TYPES.includes(noticeType)) {
    throw new GstValidationError('NOTICE_TYPE_INVALID', `notice_type must be one of ${NOTICE_TYPES.join(', ')}`, { field: 'notice_type' });
  }

  const dueDateRaw = body.due_date !== undefined ? body.due_date : existing?.due_date;
  const dueDate = assertIsoDate(dueDateRaw, 'due_date');

  const issueDateRaw = body.issue_date !== undefined ? body.issue_date : existing?.issue_date;
  const issueDate = issueDateRaw ? assertIsoDate(issueDateRaw, 'issue_date') : null;

  const replyDateRaw = body.reply_date !== undefined ? body.reply_date : existing?.reply_date;
  const replyDate = replyDateRaw ? assertIsoDate(replyDateRaw, 'reply_date') : null;

  const status = body.status !== undefined ? body.status : (existing?.status || 'Open');
  if (!NOTICE_STATUSES.includes(status)) {
    throw new GstValidationError('NOTICE_STATUS_INVALID', `status must be one of ${NOTICE_STATUSES.join(', ')}`, { field: 'status' });
  }

  const taxAmount = parseNonNegativeAmount(
    body.tax_amount !== undefined ? body.tax_amount : (existing?.tax_amount ?? 0),
    'tax_amount',
  );
  const interestAmount = parseNonNegativeAmount(
    body.interest_amount !== undefined ? body.interest_amount : (existing?.interest_amount ?? 0),
    'interest_amount',
  );
  const penaltyAmount = parseNonNegativeAmount(
    body.penalty_amount !== undefined ? body.penalty_amount : (existing?.penalty_amount ?? 0),
    'penalty_amount',
  );
  const breakdownTotal = taxAmount + interestAmount + penaltyAmount;
  const hasBreakdownInput = ['tax_amount', 'interest_amount', 'penalty_amount'].some((k) => body[k] !== undefined);

  const demandAmount = body.demand_amount !== undefined
    ? parseNonNegativeAmount(body.demand_amount, 'demand_amount')
    : (hasBreakdownInput || breakdownTotal > 0 ? breakdownTotal : (existing?.demand_amount ?? 0));

  const attachments = body.attachments !== undefined
    ? normalizeNoticeAttachments(body.attachments)
    : (existing?.attachments || []);

  const pickText = (field) => (
    body[field] !== undefined ? cleanOptionalText(body[field]) : (existing?.[field] ?? null)
  );

  return {
    notice_id: existing?.notice_id || body.notice_id || randomUUID(),
    gstin,
    legal_name: pickText('legal_name'),
    notice_type: noticeType,
    reference_no: pickText('reference_no'),
    return_type: pickText('return_type'),
    act: pickText('act'),
    section: pickText('section'),
    tax_period: pickText('tax_period'),
    issue_date: issueDate,
    due_date: dueDate,
    tax_amount: taxAmount,
    interest_amount: interestAmount,
    penalty_amount: penaltyAmount,
    demand_amount: demandAmount,
    owner: pickText('owner'),
    status,
    summary: pickText('summary'),
    reason: pickText('reason'),
    required_action: pickText('required_action'),
    notes: pickText('notes'),
    reply_date: status === 'Replied' && !replyDate ? toIsoDate(today) : replyDate,
    reply_ack_num: pickText('reply_ack_num'),
    attachments,
  };
}

export function decorateNotice(notice, todayIso) {
  const daysRemaining = daysBetween(todayIso, notice.due_date);
  const isClosed = CLOSED_NOTICE_STATUSES.has(notice.status);
  const isOverdue = !isClosed && todayIso > notice.due_date;
  return {
    ...notice,
    days_remaining: daysRemaining,
    is_overdue: isOverdue,
    is_due_soon: !isClosed && !isOverdue && daysRemaining >= 0 && daysRemaining <= 7,
    effective_status: isOverdue ? 'Overdue' : notice.status,
  };
}

export async function createNotice(repo, orgId, body, { today = new Date() } = {}) {
  const normalized = normalizeNoticeInput(body, null, today);
  if (!normalized.legal_name && repo.getGstinRegistration) {
    const reg = await repo.getGstinRegistration(orgId, normalized.gstin);
    if (reg?.legal_name) normalized.legal_name = reg.legal_name;
  }
  const saved = await repo.saveNotice(orgId, normalized);
  return decorateNotice(saved, toIsoDate(today));
}

export async function updateNotice(repo, orgId, noticeId, patch, { today = new Date() } = {}) {
  const existing = await repo.getNotice(orgId, noticeId);
  if (!existing) {
    throw new GstValidationError('NOT_FOUND', `Notice ${noticeId} not found`);
  }
  const normalized = normalizeNoticeInput(patch, existing, today);
  const saved = await repo.saveNotice(orgId, normalized);
  return decorateNotice(saved, toIsoDate(today));
}

export async function getNoticeById(repo, orgId, noticeId, today = new Date()) {
  const found = await repo.getNotice(orgId, noticeId);
  if (!found) {
    throw new GstValidationError('NOT_FOUND', `Notice ${noticeId} not found`);
  }
  return decorateNotice(found, toIsoDate(today));
}

export async function deleteNoticeById(repo, orgId, noticeId) {
  const out = await repo.deleteNotice(orgId, noticeId);
  if (!out.deleted) {
    throw new GstValidationError('NOT_FOUND', `Notice ${noticeId} not found`);
  }
  return { deleted: true, notice_id: noticeId };
}

export async function listNoticesWithSummary(repo, orgId, filters = {}, today = new Date()) {
  const todayIso = toIsoDate(today);
  const query = {};
  if (filters.gstin) query.gstin = validateGstin(filters.gstin, { label: 'GSTIN' });
  if (filters.notice_type) {
    if (!NOTICE_TYPES.includes(filters.notice_type)) {
      throw new GstValidationError('NOTICE_TYPE_INVALID', `notice_type must be one of ${NOTICE_TYPES.join(', ')}`, { field: 'notice_type' });
    }
    query.notice_type = filters.notice_type;
  }
  if (filters.status && filters.status !== 'Overdue') {
    if (!NOTICE_STATUSES.includes(filters.status)) {
      throw new GstValidationError('NOTICE_STATUS_INVALID', `status must be one of ${NOTICE_STATUSES.join(', ')}`, { field: 'status' });
    }
    query.status = filters.status;
  }

  let items = (await repo.listNotices(orgId, query)).map((n) => decorateNotice(n, todayIso));
  if (filters.status === 'Overdue' || String(filters.overdue_only) === 'true') {
    items = items.filter((n) => n.is_overdue);
  }

  const summary = {
    total: items.length,
    open: items.filter((n) => n.status === 'Open').length,
    in_progress: items.filter((n) => n.status === 'In Progress').length,
    replied: items.filter((n) => n.status === 'Replied').length,
    closed: items.filter((n) => n.status === 'Closed').length,
    overdue: items.filter((n) => n.is_overdue).length,
    due_soon: items.filter((n) => n.is_due_soon).length,
    total_demand: items.reduce((sum, n) => sum + (Number(n.demand_amount) || 0), 0),
    open_demand: items
      .filter((n) => !CLOSED_NOTICE_STATUSES.has(n.status))
      .reduce((sum, n) => sum + (Number(n.demand_amount) || 0), 0),
  };

  return { summary, items };
}
