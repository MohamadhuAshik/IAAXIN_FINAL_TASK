/**
 * GST PMT-06 Challan Tracking Service (Build Plan #37 / Gap Analysis #66 / Collections #6).
 *
 * Tracks cash GST tax deposits via Form PMT-06:
 *   1. Generate CPIN (Common Portal Identification Number) with Major/Minor tax breakup
 *      (IGST, CGST, SGST, Cess x Tax, Interest, Penalty, Fee, Others) — 15-day validity.
 *   2. Record Bank Payment (CPIN -> CIN) with Bank Reference, Payment Mode, and Paid Date.
 *   3. Track Generated / Paid / Expired / Cancelled status + summary KPIs.
 */
import { randomInt, randomUUID } from 'node:crypto';
import { validateGstin } from '../gstin.js';
import { GstValidationError } from '../errors.js';
import { assertIsoDate, assertPeriod, toIsoDate } from './calendar.js';

export const CHALLAN_REASONS = ['Monthly Payment', 'On Demand', 'QRMP', 'Notice / SCN', 'Other'];
export const PAYMENT_MODES = ['E-Payment', 'NEFT / RTGS', 'Over the Counter'];
export const CHALLAN_STATUSES = ['Generated', 'Paid', 'Expired', 'Cancelled'];
export const MAJOR_HEADS = ['igst', 'cgst', 'sgst', 'cess'];
export const MINOR_HEADS = ['tax', 'interest', 'penalty', 'fee', 'others'];

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

function addDaysIso(isoDate, days) {
  const dt = new Date(`${isoDate}T00:00:00.000Z`);
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

function diffDays(fromIso, toIso) {
  const a = Date.parse(`${fromIso}T00:00:00.000Z`);
  const b = Date.parse(`${toIso}T00:00:00.000Z`);
  return Math.round((b - a) / 86400000);
}

function generateCpin(gstin, cpinDate) {
  const yy = cpinDate.slice(2, 4);
  const mm = cpinDate.slice(5, 7);
  const state = gstin.slice(0, 2);
  const rand = String(randomInt(10000000, 99999999));
  return `${yy}${mm}${state}${rand}`;
}

export function normalizeBreakup(input = {}) {
  const out = {};
  let grandTotal = 0;

  for (const major of MAJOR_HEADS) {
    const raw = input[major];
    const head = {};
    let majorTotal = 0;

    if (typeof raw === 'number' || typeof raw === 'string') {
      const val = r2(raw);
      if (val < 0) throw new GstValidationError('CHALLAN_AMOUNT_INVALID', `${major} amount cannot be negative`, { field: major });
      for (const minor of MINOR_HEADS) head[minor] = minor === 'tax' ? val : 0;
      majorTotal = val;
    } else {
      const obj = raw && typeof raw === 'object' ? raw : {};
      for (const minor of MINOR_HEADS) {
        const val = r2(obj[minor] ?? 0);
        if (val < 0) {
          throw new GstValidationError('CHALLAN_AMOUNT_INVALID', `${major}.${minor} cannot be negative`, { field: `breakup.${major}.${minor}` });
        }
        head[minor] = val;
        majorTotal = r2(majorTotal + val);
      }
    }

    head.total = majorTotal;
    out[major] = head;
    grandTotal = r2(grandTotal + majorTotal);
  }

  return { breakup: out, totalAmount: grandTotal };
}

export function decorateChallan(doc, todayIso = toIsoDate(new Date())) {
  if (!doc) return null;
  let effectiveStatus = doc.status;
  if (doc.status === 'Generated' && doc.cpin_expiry_date && todayIso > doc.cpin_expiry_date) {
    effectiveStatus = 'Expired';
  }
  const daysToExpiry = doc.status === 'Paid' || doc.status === 'Cancelled'
    ? null
    : diffDays(todayIso, doc.cpin_expiry_date);

  return {
    ...doc,
    status: effectiveStatus,
    days_to_expiry: daysToExpiry,
    is_expired: effectiveStatus === 'Expired',
  };
}

export async function createChallan(repo, orgId, payload = {}, today = new Date()) {
  const cleanGstin = validateGstin(payload.gstin, { label: 'GSTIN' });
  const cleanPeriod = payload.period ? assertPeriod(payload.period) : null;
  const reason = payload.reason || 'Monthly Payment';
  if (!CHALLAN_REASONS.includes(reason)) {
    throw new GstValidationError('CHALLAN_REASON_INVALID', `reason must be one of ${CHALLAN_REASONS.join(', ')}`, { field: 'reason' });
  }
  const paymentMode = payload.payment_mode || 'E-Payment';
  if (!PAYMENT_MODES.includes(paymentMode)) {
    throw new GstValidationError('PAYMENT_MODE_INVALID', `payment_mode must be one of ${PAYMENT_MODES.join(', ')}`, { field: 'payment_mode' });
  }

  const todayIso = toIsoDate(today);
  const cpinDate = payload.cpin_date ? assertIsoDate(payload.cpin_date, 'cpin_date') : todayIso;
  const cpinExpiry = payload.cpin_expiry_date
    ? assertIsoDate(payload.cpin_expiry_date, 'cpin_expiry_date')
    : addDaysIso(cpinDate, 15);
  if (cpinExpiry < cpinDate) {
    throw new GstValidationError('CHALLAN_DATES_INVALID', 'cpin_expiry_date cannot be before cpin_date', { field: 'cpin_expiry_date' });
  }

  const cpin = payload.cpin
    ? String(payload.cpin).trim().toUpperCase()
    : generateCpin(cleanGstin, cpinDate);
  if (!/^[A-Z0-9]{8,20}$/.test(cpin)) {
    throw new GstValidationError('CPIN_INVALID', 'cpin must be 8–20 alphanumeric characters (14 digits standard)', { field: 'cpin' });
  }

  const { breakup, totalAmount } = normalizeBreakup(payload.breakup || {
    igst: payload.igst ?? 0,
    cgst: payload.cgst ?? 0,
    sgst: payload.sgst ?? 0,
    cess: payload.cess ?? 0,
  });
  if (totalAmount <= 0) {
    throw new GstValidationError('CHALLAN_AMOUNT_REQUIRED', 'Total challan amount must be greater than zero', { field: 'breakup' });
  }

  const gstinReg = repo.getGstinRegistration ? await repo.getGstinRegistration(orgId, cleanGstin) : null;
  const doc = {
    challan_id: payload.challan_id ? String(payload.challan_id).trim() : randomUUID(),
    gstin: cleanGstin,
    branch_name: gstinReg?.branch_name || null,
    period: cleanPeriod,
    cpin,
    cin: null,
    reason,
    payment_mode: paymentMode,
    bank_name: payload.bank_name ? String(payload.bank_name).trim() : null,
    bank_ref_no: payload.bank_ref_no ? String(payload.bank_ref_no).trim() : null,
    cpin_date: cpinDate,
    cpin_expiry_date: cpinExpiry,
    paid_on: null,
    status: 'Generated',
    breakup,
    total_amount: totalAmount,
    notes: payload.notes ? String(payload.notes).trim() : null,
  };

  const saved = await repo.saveChallan(orgId, doc);
  return decorateChallan(saved, todayIso);
}

export async function payChallan(repo, orgId, challanId, payload = {}, today = new Date()) {
  const existing = await repo.getChallan(orgId, challanId);
  if (!existing) {
    throw new GstValidationError('NOT_FOUND', `Challan ${challanId} not found`);
  }

  const todayIso = toIsoDate(today);
  const current = decorateChallan(existing, todayIso);
  if (current.status === 'Paid') {
    throw new GstValidationError('CHALLAN_ALREADY_PAID', `Challan CPIN ${current.cpin} is already marked Paid (CIN: ${current.cin})`);
  }
  if (current.status === 'Cancelled' || current.status === 'Expired') {
    throw new GstValidationError('CHALLAN_NOT_PAYABLE', `Cannot pay challan in "${current.status}" state`);
  }

  const cin = String(payload.cin || '').trim().toUpperCase();
  if (!/^[A-Z0-9]{8,24}$/.test(cin)) {
    throw new GstValidationError('CIN_INVALID', 'cin must be 8–24 alphanumeric characters (17 chars standard)', { field: 'cin' });
  }

  const paidOn = payload.paid_on ? assertIsoDate(payload.paid_on, 'paid_on') : todayIso;
  if (paidOn < existing.cpin_date) {
    throw new GstValidationError('CHALLAN_DATES_INVALID', 'paid_on cannot be before cpin_date', { field: 'paid_on' });
  }

  const paymentMode = payload.payment_mode || existing.payment_mode || 'E-Payment';
  if (!PAYMENT_MODES.includes(paymentMode)) {
    throw new GstValidationError('PAYMENT_MODE_INVALID', `payment_mode must be one of ${PAYMENT_MODES.join(', ')}`, { field: 'payment_mode' });
  }

  const updated = await repo.saveChallan(orgId, {
    ...existing,
    cin,
    paid_on: paidOn,
    payment_mode: paymentMode,
    bank_name: payload.bank_name !== undefined ? (payload.bank_name ? String(payload.bank_name).trim() : null) : existing.bank_name,
    bank_ref_no: payload.bank_ref_no !== undefined ? (payload.bank_ref_no ? String(payload.bank_ref_no).trim() : null) : existing.bank_ref_no,
    notes: payload.notes !== undefined ? (payload.notes ? String(payload.notes).trim() : null) : existing.notes,
    status: 'Paid',
  });
  return decorateChallan(updated, todayIso);
}

export async function updateChallan(repo, orgId, challanId, patch = {}, today = new Date()) {
  const existing = await repo.getChallan(orgId, challanId);
  if (!existing) {
    throw new GstValidationError('NOT_FOUND', `Challan ${challanId} not found`);
  }

  const todayIso = toIsoDate(today);
  const next = { ...existing };

  if (patch.status !== undefined) {
    if (patch.status !== 'Cancelled') {
      throw new GstValidationError('CHALLAN_STATUS_INVALID', 'Use POST /pay to mark Paid; PATCH supports status="Cancelled"', { field: 'status' });
    }
    if (existing.status === 'Paid') {
      throw new GstValidationError('CHALLAN_PAID_LOCKED', 'Paid challans with CIN cannot be cancelled');
    }
    next.status = 'Cancelled';
  }
  if (patch.bank_name !== undefined) next.bank_name = patch.bank_name ? String(patch.bank_name).trim() : null;
  if (patch.bank_ref_no !== undefined) next.bank_ref_no = patch.bank_ref_no ? String(patch.bank_ref_no).trim() : null;
  if (patch.notes !== undefined) next.notes = patch.notes ? String(patch.notes).trim() : null;
  if (patch.period !== undefined) next.period = patch.period ? assertPeriod(patch.period) : null;

  const saved = await repo.saveChallan(orgId, next);
  return decorateChallan(saved, todayIso);
}

export async function getChallanById(repo, orgId, challanId, today = new Date()) {
  const existing = await repo.getChallan(orgId, challanId);
  if (!existing) {
    throw new GstValidationError('NOT_FOUND', `Challan ${challanId} not found`);
  }
  return decorateChallan(existing, toIsoDate(today));
}

export async function deleteChallanById(repo, orgId, challanId) {
  const existing = await repo.getChallan(orgId, challanId);
  if (!existing) {
    throw new GstValidationError('NOT_FOUND', `Challan ${challanId} not found`);
  }
  if (existing.status === 'Paid') {
    throw new GstValidationError('CHALLAN_PAID_LOCKED', 'Paid challans cannot be deleted from the audit register');
  }
  return repo.deleteChallan(orgId, challanId);
}

export async function listChallansWithSummary(repo, orgId, filters = {}, today = new Date()) {
  const todayIso = toIsoDate(today);
  const query = {};
  if (filters.gstin) query.gstin = validateGstin(filters.gstin, { label: 'GSTIN' });
  if (filters.period) query.period = assertPeriod(filters.period);
  if (filters.reason) query.reason = filters.reason;

  let items = (await repo.listChallans(orgId, query)).map((c) => decorateChallan(c, todayIso));
  if (filters.status) {
    if (!CHALLAN_STATUSES.includes(filters.status)) {
      throw new GstValidationError('CHALLAN_STATUS_INVALID', `status must be one of ${CHALLAN_STATUSES.join(', ')}`, { field: 'status' });
    }
    items = items.filter((c) => c.status === filters.status);
  }
  if (filters.search) {
    const q = String(filters.search).trim().toLowerCase();
    items = items.filter((c) =>
      c.cpin.toLowerCase().includes(q)
      || (c.cin || '').toLowerCase().includes(q)
      || c.gstin.toLowerCase().includes(q)
      || (c.bank_name || '').toLowerCase().includes(q),
    );
  }

  const summary = {
    total: items.length,
    generated: items.filter((c) => c.status === 'Generated').length,
    paid: items.filter((c) => c.status === 'Paid').length,
    expired: items.filter((c) => c.status === 'Expired').length,
    cancelled: items.filter((c) => c.status === 'Cancelled').length,
    total_paid_amount: r2(items.filter((c) => c.status === 'Paid').reduce((s, c) => s + (c.total_amount || 0), 0)),
    total_pending_amount: r2(items.filter((c) => c.status === 'Generated').reduce((s, c) => s + (c.total_amount || 0), 0)),
  };

  return { summary, items };
}
