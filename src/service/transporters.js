/**
 * Transporter Master & NIC GetTransporterDetails Lookup (Gap #55 / Build Plan #17).
 * Reusable org-level transporter profiles stored in `gst_transporters`.
 */
import { GstValidationError } from '../errors.js';
import { getState, validateGstin } from '../gstin.js';

const TRANSPORT_MODES = ['Road', 'Rail', 'Air', 'Ship'];

/**
 * Validate and normalize a transporter master payload.
 * @param {string|null} idParam Transporter ID from URL (optional on POST)
 * @param {object} body Request body
 * @param {object|null} [existing] Existing record for partial updates
 */
export function normalizeTransporterPayload(idParam, body = {}, existing = null) {
  const rawId = idParam || body.transporter_id || existing?.transporter_id || '';
  const transporterId = validateGstin(rawId, { label: 'Transporter ID', isTransporterId: true });
  if (!transporterId) {
    throw new GstValidationError('TRANSPORTER_ID_REQUIRED', 'Transporter ID (15-character GSTIN/TRN) is required', { field: 'transporter_id' });
  }
  if (idParam && body.transporter_id && validateGstin(body.transporter_id, { label: 'Transporter ID', isTransporterId: true }) !== transporterId) {
    throw new GstValidationError('TRANSPORTER_ID_MISMATCH', 'transporter_id in body does not match URL parameter', { field: 'transporter_id' });
  }

  const defaultMode = body.default_mode !== undefined ? (body.default_mode || null) : (existing?.default_mode ?? 'Road');
  if (defaultMode && !TRANSPORT_MODES.includes(defaultMode)) {
    throw new GstValidationError('TRANSPORT_MODE', `default_mode must be one of ${TRANSPORT_MODES.join(', ')}`, { field: 'default_mode' });
  }

  const stateNumber = transporterId.slice(0, 2);
  const legalName = body.legal_name !== undefined ? (body.legal_name?.trim() || null) : (existing?.legal_name ?? null);
  const tradeName = body.trade_name !== undefined ? (body.trade_name?.trim() || null) : (existing?.trade_name ?? null);
  const explicitName = body.transporter_name !== undefined ? (body.transporter_name?.trim() || null) : (existing?.transporter_name ?? null);
  const transporterName = explicitName || tradeName || legalName || null;

  const rawVeh = body.default_vehicle_no !== undefined ? body.default_vehicle_no : existing?.default_vehicle_no;
  const defaultVehicleNo = rawVeh ? String(rawVeh).trim().toUpperCase() : null;

  return {
    ...(existing || {}),
    transporter_id: transporterId,
    transporter_name: transporterName,
    legal_name: legalName,
    trade_name: tradeName,
    state_number: stateNumber,
    state: body.state !== undefined ? (body.state?.trim() || null) : (existing?.state ?? getState(stateNumber) ?? null),
    address: body.address !== undefined ? (body.address?.trim() || null) : (existing?.address ?? null),
    phone: body.phone !== undefined ? (body.phone?.trim() || null) : (existing?.phone ?? null),
    default_mode: defaultMode,
    default_vehicle_no: defaultVehicleNo,
    is_active: body.is_active !== undefined ? Boolean(body.is_active) : (existing?.is_active ?? true),
    portal_status: body.portal_status !== undefined ? (body.portal_status || null) : (existing?.portal_status ?? null),
    portal_synced_at: body.portal_synced_at !== undefined ? body.portal_synced_at : (existing?.portal_synced_at ?? null),
  };
}

/**
 * Normalize a NIC GetTransporterDetails response payload.
 */
export function mapPortalTransporterInfo(trnNo, info) {
  if (!info || info.error_code === '328' || info.error_code === '418') {
    throw new GstValidationError(
      'TRANSPORTER_NOT_FOUND',
      info?.error_message || `Could not retrieve transporter details for ${trnNo}`,
      { field: 'trn_no', portal_code: info?.error_code || '328' },
    );
  }
  const legalName = info.legalName ?? info.LegalName ?? null;
  const tradeName = info.tradeName ?? info.TradeName ?? null;
  const addressParts = [info.address ?? info.Address, info.address1 ?? info.AddrBnm, info.address2 ?? info.AddrSt, info.city ?? info.AddrLoc, info.pincode ?? info.AddrPncd]
    .filter((v) => v !== undefined && v !== null && String(v).trim() !== '');
  const stateCode = info.stateCode ?? info.StateCode ?? trnNo.slice(0, 2);
  const stateNumber = String(stateCode).padStart(2, '0');

  return {
    transporter_id: trnNo,
    transporter_name: tradeName || legalName || null,
    legal_name: legalName,
    trade_name: tradeName,
    state_number: stateNumber,
    state: info.state ?? info.State ?? getState(stateNumber) ?? null,
    address: addressParts.length ? addressParts.join(', ') : null,
    portal_status: info.status ?? info.Status ?? 'Active',
  };
}

/**
 * Lookup transporter details via NIC e-Waybill API (GetTransporterDetails) and optionally persist.
 */
export async function lookupTransporterFromPortal({ repo, orgId, trnNo, api, save = false, now = new Date() }) {
  const validId = validateGstin(trnNo, { label: 'Transporter ID', isTransporterId: true });
  if (!validId) {
    throw new GstValidationError('TRANSPORTER_ID_REQUIRED', 'Transporter ID is required', { field: 'trn_no' });
  }
  const raw = await api.ewaybill.getTransporterDetails(validId);
  const mapped = mapPortalTransporterInfo(validId, raw);
  const syncedAt = now instanceof Date ? now : new Date(now);

  if (save) {
    const existing = repo.getTransporter ? await repo.getTransporter(orgId, validId) : null;
    const normalized = normalizeTransporterPayload(validId, { ...mapped, portal_synced_at: syncedAt }, existing);
    const saved = await repo.saveTransporter(orgId, normalized);
    return { ...saved, source: 'portal', saved: true };
  }
  return { ...mapped, portal_synced_at: syncedAt, source: 'portal', saved: false };
}
