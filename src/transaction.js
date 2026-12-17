/**
 * Transaction-level helpers from gst_india/utils/__init__.py that do not need the DB.
 */
import { GST_INVOICE_NUMBER_FORMAT, SALES_DOCTYPE_SET } from './constants/index.js';
import { GstValidationError } from './errors.js';

/** Upstream: is_foreign_transaction(gst_category, place_of_supply) */
export const isForeignTransaction = (gstCategory, placeOfSupply) =>
  gstCategory === 'Overseas' && placeOfSupply === '96-Other Countries';

/** Upstream: is_overseas_transaction(doctype, gst_category, place_of_supply) */
export function isOverseasTransaction(doctype, gstCategory, placeOfSupply) {
  if (gstCategory === 'SEZ') return true;
  if (SALES_DOCTYPE_SET.has(doctype) || doctype === 'Payment Entry') {
    return isForeignTransaction(gstCategory, placeOfSupply);
  }
  return gstCategory === 'Overseas';
}

/**
 * Upstream: validate_invoice_number(doc, throw=True)
 * GST invoice numbers: max 16 chars; first char alphanumeric; then A-Z a-z 0-9 - / only.
 *
 * @param {{name: string, doctype?: string}} doc
 * @param {{throwOnInvalid?: boolean}} [opts]
 * @returns {boolean|undefined} when throwOnInvalid=false: true if valid, false otherwise.
 *   (Upstream returns a Match/None/False; we normalise to boolean.)
 *   When throwOnInvalid=true: throws for Sales Invoice; for other doctypes upstream only
 *   shows a msgprint warning, so we return { warning } instead of throwing.
 */
export function validateInvoiceNumber(doc, { throwOnInvalid = true } = {}) {
  const isValidLength = [...doc.name].length <= 16;
  const isValidFormat = GST_INVOICE_NUMBER_FORMAT.match(doc.name);

  if (!throwOnInvalid) return isValidLength && isValidFormat;
  if (isValidLength && isValidFormat) return undefined;

  const message = !isValidLength
    ? 'Transaction Name must be 16 characters or fewer to meet GST requirements'
    : 'Transaction Name should start with an alphanumeric character and can only contain'
      + ' alphanumeric characters, dash (-) and slash (/) to meet GST requirements';

  if (doc.doctype === 'Sales Invoice') {
    throw new GstValidationError('INVOICE_NUMBER_INVALID', message, {
      title: 'Invalid GST Transaction Name', field: 'name',
    });
  }
  return { warning: message };
}
