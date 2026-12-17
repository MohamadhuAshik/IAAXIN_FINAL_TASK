/**
 * Address validation. Port of validate_pincode() from gst_india/utils/__init__.py.
 *
 * In upstream this runs as a hook on the Frappe "Address" doctype. In NDE you call
 * it from the Mongoose/Express layer before saving an address document.
 */
import { GstValidationError } from './errors.js';
import { PINCODE_FORMAT, STATE_PINCODE_MAPPING, E_INVOICE_MASTER_CODES_URL } from './constants/index.js';

/**
 * Validate an Indian postal code against the e-Invoice master code state ranges.
 *
 * @param {{country?: string, pincode?: string, state?: string, name?: string}} address
 *   `state` must be the GST state name exactly as in STATE_NUMBERS (e.g. "Tamil Nadu").
 */
export function validatePincode(address) {
  if (address.country !== 'India' || !address.pincode) return;

  if (!PINCODE_FORMAT.match(address.pincode)) {
    throw new GstValidationError('PINCODE_FORMAT',
      `Postal Code for Address ${address.name ?? ''} must be a 6-digit number and cannot start with 0`,
      { title: 'Invalid Postal Code', field: 'pincode' });
  }

  // States not in the mapping (e.g. "Other Territory") are not range-checked upstream.
  if (!Object.hasOwn(STATE_PINCODE_MAPPING, address.state)) return;

  const firstThree = parseInt(address.pincode.slice(0, 3), 10);
  let ranges = STATE_PINCODE_MAPPING[address.state];
  // Upstream stores either a single (lo, hi) tuple or a tuple of tuples.
  if (typeof ranges[0] === 'number') ranges = [ranges];

  for (const [lo, hi] of ranges) {
    if (lo <= firstThree && firstThree <= hi) return;
  }

  throw new GstValidationError('PINCODE_STATE_MISMATCH',
    `Postal Code ${address.pincode} for address ${address.name ?? ''} is not associated with`
    + ` ${address.state}. Ensure the initial three digits of your postal code align correctly`
    + ` with the state as per the e-Invoice Master Codes (${E_INVOICE_MASTER_CODES_URL}).`,
    { title: 'Invalid Postal Code', field: 'pincode' });
}
