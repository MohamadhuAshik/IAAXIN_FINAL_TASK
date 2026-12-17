/**
 * GSTIN / PAN / GST Category logic.
 * Port of functions in india_compliance/gst_india/utils/__init__.py
 * (upstream commit 2a5530bf, 18 Nov 2026). Each function names its upstream
 * counterpart so you can diff behaviour when upstream changes.
 *
 * Every function here is pure (no DB, no network) and is covered by the
 * differential vectors in test/vectors.json, which were produced by running the
 * upstream Python code itself.
 */
import { GstValidationError } from './errors.js';
import {
  GSTIN_FORMATS, TCS, PAN_NUMBER, OIDAR, STATE_BY_NUMBER,
} from './constants/index.js';

const CODE_POINT_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const MOD = CODE_POINT_CHARS.length; // 36

/**
 * Compute the expected 15th (check) character for the first 14 characters.
 * This is the GSTN "Luhn mod 36" algorithm, exactly as upstream implements it.
 *
 * NOTE: upstream uses str.find(), which returns -1 for characters outside
 * 0-9A-Z (e.g. lowercase or symbols). We use indexOf(), which behaves the same,
 * so even garbage input yields the same (wrong) check char as upstream.
 *
 * @param {string} first14
 * @returns {string} single character
 */
export function computeGstinCheckChar(first14) {
  let factor = 1;
  let total = 0;
  for (const ch of first14) {
    let digit = factor * CODE_POINT_CHARS.indexOf(ch);
    // Python `//` is FLOOR division. With indexOf() == -1 the product is negative,
    // and floor(-1/36) = -1 while Math.trunc would give 0. Use Math.floor to match.
    // Python `%` is also floor-mod (result takes the sign of the divisor), so emulate it.
    digit = Math.floor(digit / MOD) + (((digit % MOD) + MOD) % MOD);
    total += digit;
    factor = factor === 1 ? 2 : 1;
  }
  const idx = (((MOD - (((total % MOD) + MOD) % MOD)) % MOD) + MOD) % MOD;
  return CODE_POINT_CHARS[idx];
}

/**
 * Upstream: validate_gstin_check_digit(gstin, label)
 * Throws if the last character is not the expected check character.
 */
export function validateGstinCheckDigit(gstin, label = 'GSTIN') {
  // Split by code point (not UTF-16 unit) to mirror Python string indexing.
  const chars = [...gstin];
  if (chars.at(-1) !== computeGstinCheckChar(chars.slice(0, -1).join(''))) {
    throw new GstValidationError(
      'GSTIN_CHECK_DIGIT',
      `Invalid ${label}! The check digit validation has failed. Please ensure you've typed the ${label} correctly.`,
      { title: `Invalid ${label}`, field: 'gstin' },
    );
  }
}

/**
 * Upstream: validate_gstin(gstin, label, *, is_tcs_gstin, is_transporter_id)
 *
 * Returns the normalised (upper-cased, trimmed) GSTIN, or undefined for empty input
 * (upstream returns None for falsy input - it does NOT throw on empty).
 *
 * @param {string|null|undefined} gstin
 * @param {object} [opts]
 * @param {string} [opts.label='GSTIN']
 * @param {boolean} [opts.isTcsGstin=false]  e-Commerce Operator (TCS) GSTIN format check
 * @param {boolean} [opts.isTransporterId=false] skip check digit (transporter IDs fail it)
 */
export function validateGstin(gstin, { label = 'GSTIN', isTcsGstin = false, isTransporterId = false } = {}) {
  if (!gstin) return undefined;

  // Python str.strip() strips Unicode whitespace; JS trim() does too.
  const value = gstin.toUpperCase().trim();

  // Python len() counts code points; JS .length counts UTF-16 units.
  // Use spread to count code points so emoji etc. behave like upstream.
  if ([...value].length !== 15) {
    throw new GstValidationError('GSTIN_LENGTH', `${label} ${value} must have 15 characters`, {
      title: `Invalid ${label}`, field: 'gstin',
    });
  }

  // e.g. 29AAFCA7488L1Z0 has an invalid check digit but is a valid transporter id
  if (!isTransporterId) validateGstinCheckDigit(value, label);

  if (isTcsGstin && !TCS.match(value)) {
    throw new GstValidationError('GSTIN_TCS_FORMAT', 'Invalid format for e-Commerce Operator (TCS) GSTIN', {
      title: 'Invalid GSTIN', field: 'gstin',
    });
  }

  return value;
}

/**
 * Upstream: validate_gst_category(gst_category, gstin)
 * - Parties without GSTIN must be Unregistered or Overseas.
 * - A party with GSTIN cannot be Unregistered.
 * - GSTIN must match the regex for its category.
 */
export function validateGstCategory(gstCategory, gstin) {
  if (!gstin) {
    if (gstCategory !== 'Unregistered' && gstCategory !== 'Overseas') {
      throw new GstValidationError('GST_CATEGORY_WITHOUT_GSTIN',
        'GST Category should be one of Unregistered or Overseas', {
          title: 'Invalid GST Category', field: 'gst_category',
        });
    }
    return;
  }

  if (gstCategory === 'Unregistered') {
    throw new GstValidationError('GST_CATEGORY_UNREGISTERED_WITH_GSTIN',
      'GST Category cannot be Unregistered for party with GSTIN', { field: 'gst_category' });
  }

  const format = GSTIN_FORMATS[gstCategory];
  // Upstream would crash with AttributeError on an unknown category; we raise a clean error.
  if (!format) {
    throw new GstValidationError('GST_CATEGORY_UNKNOWN', `Unknown GST Category ${gstCategory}`, {
      title: 'Invalid GST Category', field: 'gst_category',
    });
  }
  if (!format.match(gstin)) {
    throw new GstValidationError('GSTIN_CATEGORY_MISMATCH',
      `The GSTIN you've entered doesn't match the format for GST Category ${gstCategory}.`
      + ' Please ensure you\'ve entered the correct GSTIN and GST Category.', {
        title: 'Invalid GSTIN or GST Category', field: 'gstin',
      });
  }
}

/** Upstream: is_valid_pan(pan) */
export const isValidPan = (pan) => PAN_NUMBER.match(pan);

/** Upstream: is_oidar_gstin(gstin) */
export const isOidarGstin = (gstin) => OIDAR.match(gstin);

/** Upstream: get_pan_from_gstin(gstin). Returns '' when chars 3-12 are not a PAN. */
export function getPanFromGstin(gstin) {
  const pan = gstin.slice(2, 12);
  return isValidPan(pan) ? pan : '';
}

/** Upstream: get_state(state_number). Returns state name or undefined. */
export const getState = (stateNumber) => STATE_BY_NUMBER[stateNumber];

/**
 * Upstream: guess_gst_category(gstin, country, gst_category)
 * Infers GST Category from GSTIN shape, keeping the user's choice when it is
 * compatible (e.g. SEZ / Composition share the "Registered" GSTIN format).
 */
export function guessGstCategory(gstin, country, gstCategory) {
  if (!gstin) {
    if (country && country !== 'India') return 'Overseas';
    if (!country && gstCategory === 'Overseas') return 'Overseas';
    return 'Unregistered';
  }

  if (GSTIN_FORMATS['Tax Deductor'].match(gstin)) return 'Tax Deductor';
  if (GSTIN_FORMATS['Tax Collector'].match(gstin)) return 'Tax Collector';

  if (GSTIN_FORMATS['Registered Regular'].match(gstin)) {
    if ([
      'Registered Regular', 'Registered Composition', 'SEZ', 'Deemed Export', 'Input Service Distributor',
    ].includes(gstCategory)) return gstCategory;
    return 'Registered Regular';
  }

  if (GSTIN_FORMATS['UIN Holders'].match(gstin)) return 'UIN Holders';
  if (isOidarGstin(gstin)) return 'Overseas';
  if (GSTIN_FORMATS.Overseas.match(gstin)) return 'Overseas';

  // e.g. e-Commerce Operator (TCS)
  return 'Registered Regular';
}
