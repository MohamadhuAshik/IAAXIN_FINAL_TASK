/**
 * Company GSTIN Registry, Business Profile, and Per-GSTIN Settings (Phase 1).
 * Stores per-GSTIN masters (branch, state, registration type, filing frequency, e-invoice
 * applicability, signatories, addresses, contacts) in `gst_gstin_registry`, and resolves
 * effective settings as: DEFAULT_GST_SETTINGS -> org gst_settings -> per-GSTIN settings.
 */
import { GstValidationError } from '../errors.js';
import { validateGstin, getPanFromGstin, getState, guessGstCategory, validateGstCategory } from '../gstin.js';
import { withDefaults } from '../settings.js';

const FILING_FREQUENCIES = ['Monthly', 'Quarterly'];
const PORTAL_STATUS_MAP = { ACT: 'Active', CNL: 'Cancelled', INA: 'Inactive', PRO: 'Provisional', SUS: 'Suspended' };

/** Reject secret-like keys so credentials stay in the vault, not in MongoDB settings. */
export function assertNoSecrets(obj, label = 'GST settings') {
  if (!obj || typeof obj !== 'object') return;
  for (const k of Object.keys(obj)) {
    if (/password|secret|token/i.test(k)) {
      throw new GstValidationError('SECRET_IN_SETTINGS', `${k}: store secrets in the vault, not in ${label}`, { field: k });
    }
  }
}

/** Map a NIC/IRP GetGstinDetails response into canonical GSTIN profile fields. */
export function mapPortalGstinInfo(gstin, info) {
  if (info.error_code === '3028') {
    throw new GstValidationError('GSTIN_NOT_FOUND', `GSTIN ${gstin} is not registered on the GST portal`, { field: 'gstin' });
  }
  if (info.error_code) {
    return {
      gstin,
      status: 'Inactive',
      gst_category: guessGstCategory(gstin, 'India'),
      source: 'portal',
      portal_message: info.error_message,
    };
  }
  return {
    gstin,
    legal_name: info.LegalName ?? null,
    trade_name: info.TradeName ?? null,
    status: PORTAL_STATUS_MAP[info.Status] ?? info.Status ?? null,
    is_blocked: info.BlkStatus === 'B',
    gst_category: guessGstCategory(gstin, 'India'),
    registration_date: info.DtReg ?? null,
    cancelled_date: info.DtDReg ?? null,
    address: info.AddrBnm || info.AddrSt
      ? {
          address_line1: [info.AddrBno, info.AddrBnm].filter(Boolean).join(', ') || null,
          address_line2: [info.AddrFlno, info.AddrSt].filter(Boolean).join(', ') || null,
          city: info.AddrLoc ?? null,
          pincode: info.AddrPncd ? String(info.AddrPncd) : null,
          gst_state_number: info.StateCode ? String(info.StateCode).padStart(2, '0') : gstin.slice(0, 2),
        }
      : null,
    source: 'portal',
  };
}

/**
 * Validate and normalize a GSTIN registry payload (create or partial update).
 * @param {string} gstinParam GSTIN from URL/key
 * @param {object} body request payload
 * @param {object|null} [existing] existing record for partial merge
 */
export function normalizeGstinRegistration(gstinParam, body = {}, existing = null) {
  const gstin = validateGstin(gstinParam, { label: 'GSTIN' });
  if (!gstin) throw new GstValidationError('GSTIN_REQUIRED', 'GSTIN is required', { field: 'gstin' });

  const { org_id: _ignoredOrg, gstin: bodyGstin, ...rest } = body || {};
  if (bodyGstin && validateGstin(bodyGstin, { label: 'GSTIN' }) !== gstin) {
    throw new GstValidationError('GSTIN_MISMATCH', 'GSTIN in body does not match URL parameter', { field: 'gstin' });
  }

  const filingFrequency = rest.filing_frequency ?? existing?.filing_frequency ?? 'Monthly';
  if (!FILING_FREQUENCIES.includes(filingFrequency)) {
    throw new GstValidationError('FILING_FREQUENCY', `filing_frequency must be one of ${FILING_FREQUENCIES.join(', ')}`, { field: 'filing_frequency' });
  }

  const registrationType = rest.registration_type ?? existing?.registration_type ?? guessGstCategory(gstin, 'India');
  validateGstCategory(registrationType, gstin);

  const mergedSettings = rest.settings !== undefined
    ? (() => {
        if (rest.settings === null || typeof rest.settings !== 'object' || Array.isArray(rest.settings)) {
          throw new GstValidationError('SETTINGS_INVALID', 'settings must be an object', { field: 'settings' });
        }
        assertNoSecrets(rest.settings, 'per-GSTIN settings');
        return { ...rest.settings };
      })()
    : (existing?.settings || {});

  for (const listField of ['addresses', 'contacts', 'signatories']) {
    if (rest[listField] !== undefined && !Array.isArray(rest[listField])) {
      throw new GstValidationError('FIELD_TYPE', `${listField} must be an array`, { field: listField });
    }
  }

  const stateNumber = gstin.slice(0, 2);
  const out = {
    ...(existing || {}),
    ...rest,
    gstin,
    pan: getPanFromGstin(gstin) || null,
    state_number: stateNumber,
    state: getState(stateNumber) || null,
    registration_type: registrationType,
    filing_frequency: filingFrequency,
    is_active: rest.is_active !== undefined ? Boolean(rest.is_active) : (existing?.is_active ?? true),
    legal_name: rest.legal_name !== undefined ? rest.legal_name : (existing?.legal_name ?? null),
    trade_name: rest.trade_name !== undefined ? rest.trade_name : (existing?.trade_name ?? null),
    branch_name: rest.branch_name !== undefined ? rest.branch_name : (existing?.branch_name ?? null),
    addresses: rest.addresses ?? existing?.addresses ?? [],
    contacts: rest.contacts ?? existing?.contacts ?? [],
    signatories: rest.signatories ?? existing?.signatories ?? [],
    settings: mergedSettings,
  };
  if (rest.e_invoice_applicable !== undefined) out.e_invoice_applicable = Boolean(rest.e_invoice_applicable);
  return out;
}

/**
 * Resolve effective GST settings for an org + optional company GSTIN.
 * Precedence: DEFAULT_GST_SETTINGS < org gst_settings < gstinEntry.e_invoice_applicable < gstinEntry.settings.
 */
export function mergeEffectiveSettings(orgSettings, gstinEntry) {
  const gstinOverrides = { ...(gstinEntry?.settings || {}) };
  if (gstinEntry?.e_invoice_applicable !== undefined && gstinOverrides.enable_e_invoice === undefined) {
    gstinOverrides.enable_e_invoice = Boolean(gstinEntry.e_invoice_applicable);
  }
  return withDefaults({ ...(orgSettings || {}), ...gstinOverrides });
}
