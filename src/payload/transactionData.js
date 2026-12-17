/**
 * Port of india_compliance/gst_india/utils/transaction_data.py (GSTTransactionData):
 * shared base for e-Invoice and e-Waybill JSON. Method names keep upstream names in camelCase.
 *
 * Input is a document that has been through tax/engine.js computeTaxes(), so items carry
 * taxable_value and <tax>_rate / <tax>_amount, and the doc carries base_grand_total etc.
 */
import {
  GST_TAX_TYPES, TAXABLE_GST_TREATMENTS, GST_TAX_RATES, UOM_MAP, VALID_HSN_LENGTHS,
  E_INVOICE_MASTER_CODES_URL, SHIP_TO_GSTIN_APPLICABLE_DATE,
} from '../constants/index.js';
import { gstRounded } from '../util/rounding.js';
import { GstValidationError } from '../errors.js';
import { validatePincode } from '../address.js';
import { validateInvoiceNumber } from '../transaction.js';
import { isSales } from '../docAdapter.js';

const TAXABLE = new Set(TAXABLE_GST_TREATMENTS);
const RATES = new Set(GST_TAX_RATES);
const HSN_LENGTHS = new Set(VALID_HSN_LENGTHS);

// Upstream REGEX_MAP: characters NOT allowed in GST JSON (global replace = re.sub)
const REGEX_MAP = {
  1: /[^A-Za-z0-9]/g,
  2: /[^A-Za-z0-9\-/. ]/g,
  3: /[^A-Za-z0-9@#\-/,&.(*) ]/g,
};

export const TRANSPORT_MODES = { Road: 1, Rail: 2, Air: 3, Ship: 4, 'In Transit': 5 };
export const VEHICLE_TYPES = { Regular: 'R', 'Over Dimensional Cargo (ODC)': 'O' };

/** 'YYYY-MM-DD' -> 'dd/mm/yyyy' (upstream DATE_FORMAT) */
export function formatDate(iso) {
  if (!iso) return '';
  const [y, m, d] = String(iso).slice(0, 10).split('-');
  return `${d}/${m}/${y}`;
}

/** Upstream: get_gst_uom(uom, settings) */
export function getGstUom(uom, settings) {
  for (const row of settings.gst_uom_map || []) {
    if (row.uom === uom) return row.gst_uom.split('(')[0].trim();
  }
  const u = String(uom || '').toUpperCase();
  if (Object.hasOwn(UOM_MAP, u)) return u;
  return Object.keys(UOM_MAP).find((k) => UOM_MAP[k] === u) ?? 'OTH';
}

/** Upstream: is_ship_to_gstin_applicable(settings) */
export function isShipToGstinApplicable(settings, today = new Date()) {
  return Boolean(settings.sandbox_mode) || today.toISOString().slice(0, 10) >= SHIP_TO_GSTIN_APPLICABLE_DATE;
}

/** Upstream: validate_gst_tax_rate(tax_rate, item) */
export function validateGstTaxRate(taxRate, item) {
  if (!RATES.has(taxRate)) {
    throw new GstValidationError('GST_RATE_NOT_PERMITTED',
      `Row #${item.idx}: GST tax rate ${taxRate}% for Item ${item.item_code} is not permitted for generating`
      + ` e-Invoice as it doesn't adhere to the e-Invoice Masters (${E_INVOICE_MASTER_CODES_URL}).`,
      { title: 'Invalid Tax Rate', field: `items[${item.idx - 1}].gst_rate` });
  }
}

/** Upstream: _validate_hsn_codes (strict version used for e-Invoice / e-Waybill) */
export function validateHsnCodes(doc) {
  const bad = doc.items.filter((it) => !it.gst_hsn_code || !HSN_LENGTHS.has(it.gst_hsn_code.length));
  if (bad.length) {
    throw new GstValidationError('HSN_INVALID',
      'Since HSN/SAC Code is mandatory for generating e-Waybill/e-Invoices. Please enter a valid'
      + ` HSN/SAC code (${VALID_HSN_LENGTHS.join(', ')} digits) for rows: ${bad.map((b) => b.idx).join(', ')}`,
      { title: 'Invalid HSN/SAC', field: 'items' });
  }
}

export class GSTTransactionData {
  static DATE_FORMAT = 'dd/mm/yyyy';

  /**
   * @param {object} doc computed canonical document
   * @param {object} settings org GST settings (see settings.js)
   * @param {object} [opts] { today: Date } for deterministic tests
   */
  constructor(doc, settings, opts = {}) {
    this.doc = doc;
    this.settings = settings;
    this.sandboxMode = Boolean(settings.sandbox_mode);
    this.today = opts.today ?? new Date();
    this.inTest = Boolean(opts.inTest);
    this.td = {}; // upstream: self.transaction_details
    this.isPurchaseRcm = !isSales(doc) && Boolean(doc.is_reverse_charge);
    this.partyName = doc.party_name;
  }

  get items() { return this.doc.items; }

  static rounded(value, precision = 2) { return gstRounded(value, precision); }

  /** Upstream: sanitize_value(...). Returns undefined (None) when value is unusable and no field context. */
  static sanitizeValue(value, { regex, minLength = 3, maxLength = 100, truncate = true, field, ref } = {}) {
    // Python returns None here; keep null (not undefined) so un-sanitised payloads such as the
    // update-vehicle JSON serialise exactly like upstream ("transDocNo": null).
    const fail = (message) => {
      if (!(field && ref)) return null;
      throw new GstValidationError('INVALID_GST_UPLOAD_DATA', `${ref}: ${message}`, {
        title: 'Invalid Data for GST Upload', field,
      });
    };
    if (!value || [...value].length < minLength) return fail(`${field} must be at least ${minLength} characters long`);
    const original = value;
    if (regex) value = value.replace(REGEX_MAP[regex], '');
    if ([...value].length < minLength) {
      // eslint-disable-next-line no-control-regex
      if (!/^[\x00-\x7F]*$/.test(original)) return fail(`${field} must only consist of ASCII characters`);
      const invalid = [...new Set([...original].filter((c) => !value.includes(c)))].join('');
      return fail(`${field} consists of invalid characters: ${invalid}`);
    }
    if (!truncate && [...value].length > maxLength) return null;
    return [...value].slice(0, maxLength).join('');
  }

  /** Upstream: sanitize_data(d) — drop None/''/False/empty containers, keep 0. */
  static sanitizeData(d) {
    const truthy = (v) => v === 0 || (v !== null && v !== undefined && v !== '' && v !== false
      && !(Array.isArray(v) && v.length === 0) && !(typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0));
    if (Array.isArray(d)) return d.map((x) => GSTTransactionData.sanitizeData(x)).filter(truthy);
    if (d && typeof d === 'object') {
      return Object.fromEntries(Object.entries(d)
        .map(([k, v]) => [k, GSTTransactionData.sanitizeData(v)])
        .filter(([, v]) => truthy(v)));
    }
    return d;
  }

  /** Upstream: validate_transaction() */
  validateTransaction() {
    const R = GSTTransactionData;
    if (this.doc.docstatus === 2) {
      throw new GstValidationError('DOC_CANCELLED', 'Cannot generate e-Waybill or e-Invoice for a cancelled transaction',
        { title: 'Invalid Document State' });
    }
    if (isSales(this.doc)) validateInvoiceNumber({ name: this.doc.name, doctype: 'Sales Invoice' });
    const today = this.today.toISOString().slice(0, 10);
    if (this.doc.posting_date > today) {
      throw new GstValidationError('POSTING_DATE_FUTURE', "Posting Date cannot be greater than Today's Date", { field: 'posting_date' });
    }
    const t = this.doc.transport || {};
    if (t.lr_no && t.lr_date && this.doc.posting_date > t.lr_date) {
      throw new GstValidationError('POSTING_AFTER_LR', 'Posting Date cannot be greater than LR Date', { field: 'transport.lr_date' });
    }
    validateHsnCodes(this.doc);
    return R;
  }

  /** Upstream: set_transaction_details() */
  setTransactionDetails() {
    const R = GSTTransactionData;
    const doc = this.doc;
    let roundingAdjustment = R.rounded(doc.base_rounding_adjustment || 0);
    if (doc.is_return) roundingAdjustment = -roundingAdjustment;
    const grandTotal = doc.disable_rounded_total ? doc.base_grand_total : doc.base_rounded_total;

    let total = 0;
    let totalTaxable = 0;
    const taxKeys = GST_TAX_TYPES.map((t) => `total_${t}_amount`);
    for (const k of taxKeys) this.td[k] = 0;

    for (const row of this.items) {
      const tv = R.rounded(row.base_taxable_value ?? row.taxable_value);
      total += tv;
      if (TAXABLE.has(row.gst_treatment)) totalTaxable += tv;
      if (this.isPurchaseRcm) continue;
      if (doc.is_reverse_charge && this.excludeReverseChargeTax) continue;
      for (const k of taxKeys) this.td[k] += Math.abs(row[k.slice(6)] || 0);
    }

    Object.assign(this.td, {
      company_name: R.sanitizeValue(doc.company_name),
      party_name: R.sanitizeValue(this.partyName),
      date: formatDate(doc.posting_date),
      total: Math.abs(R.rounded(total)),
      total_taxable_value: Math.abs(R.rounded(totalTaxable)),
      total_non_taxable_value: Math.abs(R.rounded(total - totalTaxable)),
      rounding_adjustment: roundingAdjustment,
      grand_total: Math.abs(R.rounded(grandTotal)),
      grand_total_in_foreign_currency: (doc.currency || 'INR') !== 'INR' ? Math.abs(R.rounded(doc.grand_total)) : '',
      discount_amount: doc.is_cash_or_non_trade_discount ? Math.abs(R.rounded(doc.base_discount_amount)) : 0,
      company_gstin: doc.company_gstin,
      name: doc.name,
      other_charges: 0,
      pos_state_code: doc.place_of_supply.split('-')[0],
    });
    for (const k of taxKeys) this.td[k] = R.rounded(this.td[k]);

    this.updateTransactionDetails();
    this.updateDiscountAndOtherCharges(taxKeys);
  }

  updateTransactionDetails() {}

  /** Upstream: update_discount_and_other_charges(). (Refund tax types do not occur in canonical docs.) */
  updateDiscountAndOtherCharges(taxKeys) {
    const R = GSTTransactionData;
    this.td.grand_total = R.rounded(this.td.grand_total);
    const keys = this.doc.is_reverse_charge ? [] : taxKeys;
    let current = 0;
    for (const k of ['total', 'rounding_adjustment', ...keys]) current += this.td[k];
    current -= this.td.discount_amount;
    const other = this.td.grand_total - current;
    if (other < 0 && other > -0.1) {
      this.td.rounding_adjustment = R.rounded(this.td.rounding_adjustment + other);
    } else if (other > 0) {
      this.td.other_charges = R.rounded(other);
    } else {
      this.td.discount_amount = R.rounded(Math.abs(other) + this.td.discount_amount);
    }
  }

  /** Upstream: validate_mode_of_transport(throw) */
  validateModeOfTransport(throwErr = true) {
    const t = this.doc.transport || {};
    const fail = (msg) => {
      if (throwErr) throw new GstValidationError('TRANSPORT_DETAILS', msg, { title: 'Invalid Transporter Details', field: 'transport' });
      return false;
    };
    if (!t.mode_of_transport) return fail('Either GST Transporter ID or Mode of Transport is required to generate e-Waybill');
    if (t.mode_of_transport === 'Road' && !t.vehicle_no) return fail('Vehicle Number is required to generate e-Waybill for supply via Road');
    if (t.mode_of_transport === 'Ship' && !(t.vehicle_no && t.lr_no)) return fail('Vehicle Number and L/R No is required to generate e-Waybill for supply via Ship');
    if (['Rail', 'Air'].includes(t.mode_of_transport) && !t.lr_no) return fail('L/R No. is required to generate e-Waybill for supply via Rail or Air');
    return true;
  }

  /** Upstream: set_transporter_details() */
  setTransporterDetails() {
    const R = GSTTransactionData;
    const t = this.doc.transport || {};
    const distance = Math.trunc(Number(t.distance) || 0);
    this.td.distance = distance < 4000 ? distance : 0;
    if (this.validateModeOfTransport(false)) {
      Object.assign(this.td, {
        mode_of_transport: TRANSPORT_MODES[t.mode_of_transport],
        vehicle_type: VEHICLE_TYPES[t.gst_vehicle_type] || 'R',
        vehicle_no: R.sanitizeValue(t.vehicle_no, { regex: 1 }),
        lr_no: R.sanitizeValue(t.lr_no, { regex: 2, maxLength: 15 }),
        lr_date: t.lr_no ? formatDate(t.lr_date) : '',
        gst_transporter_id: t.gst_transporter_id || '',
        transporter_name: t.transporter_name ? R.sanitizeValue(t.transporter_name, { regex: 3, maxLength: 100 }) : '',
      });
    } else if (t.gst_transporter_id) {
      Object.assign(this.td, {
        mode_of_transport: this.forJson ? 1 : '',
        vehicle_type: this.forJson ? 'R' : '',
        vehicle_no: '', lr_no: '', lr_date: '',
        gst_transporter_id: t.gst_transporter_id,
        transporter_name: t.transporter_name || '',
      });
    }
  }

  /** Upstream: get_all_item_details() with progressive rounding of item tax amounts */
  getAllItemDetails() {
    const R = GSTTransactionData;
    this.roundingErrors = Object.fromEntries(GST_TAX_TYPES.map((t) => [t, 0]));
    const items = this.doc.group_same_items ? this.groupSameItems() : this.items;
    return items.map((row) => {
      const lineValue = Math.abs(R.rounded(row.base_taxable_value ?? row.taxable_value));
      const isTaxable = TAXABLE.has(row.gst_treatment);
      const d = {
        item_no: row.idx,
        qty: Math.abs(R.rounded(row.qty, 3)),
        taxable_amount: isTaxable ? lineValue : 0,
        non_taxable_amount: isTaxable ? 0 : lineValue,
        hsn_code: row.gst_hsn_code,
        item_name: R.sanitizeValue(row.item_name, { regex: 3, maxLength: 300 }),
        uom: getGstUom(row.uom || 'Nos', this.settings),
        gst_treatment: row.gst_treatment,
      };
      this.updateItemTaxDetails(d, row);
      this.updateItemDetails(d, row);
      return d;
    });
  }

  /** Upstream: group_same_items() (+ validate_unique_hsn_and_uom) */
  groupSameItems() {
    const groups = new Map();
    let idx = 1;
    for (const row of this.items) {
      let g = groups.get(row.item_code);
      if (!g) {
        g = { ...row, idx: idx++, qty: 0, taxable_value: 0, base_taxable_value: 0 };
        for (const t of GST_TAX_TYPES) g[`${t}_amount`] = 0;
        groups.set(row.item_code, g);
      } else if (g.gst_hsn_code !== row.gst_hsn_code || (g.uom || 'Nos') !== (row.uom || 'Nos')) {
        throw new GstValidationError('GROUP_ITEMS_MISMATCH',
          `Row #${row.idx}: HSN Code or UOM is different for Item: ${row.item_code}. Grouping of items is not possible.`);
      }
      g.qty += row.qty;
      g.taxable_value += GSTTransactionData.rounded(row.taxable_value);
      g.base_taxable_value += GSTTransactionData.rounded(row.base_taxable_value ?? row.taxable_value);
      for (const t of GST_TAX_TYPES) g[`${t}_amount`] += row[`${t}_amount`] || 0;
    }
    return [...groups.values()];
  }

  updateItemDetails() {}

  /** Upstream: update_item_tax_details() */
  updateItemTaxDetails(d, item) {
    const R = GSTTransactionData;
    for (const t of GST_TAX_TYPES) {
      d[`${t}_amount`] = this.getProgressiveItemTaxAmount(item[`${t}_amount`] || 0, t);
      d[`${t}_rate`] = item[`${t}_rate`];
    }
    const taxRate = ['cgst', 'sgst', 'igst'].reduce((a, t) => a + R.rounded(d[`${t}_rate`] || 0, 3), 0);
    validateGstTaxRate(taxRate, item);
    d.tax_rate = taxRate;
    d.total_value = Math.abs(R.rounded(
      d.taxable_amount + d.non_taxable_amount + GST_TAX_TYPES.reduce((a, t) => a + R.rounded(d[`${t}_amount`] || 0), 0),
    ));
  }

  /** Upstream: get_progressive_item_tax_amount() — carries rounding error to the next row. */
  getProgressiveItemTaxAmount(amount, taxType) {
    const err = this.roundingErrors[taxType];
    const response = GSTTransactionData.rounded(amount + err);
    this.roundingErrors[taxType] = amount + err - response;
    return Math.abs(response);
  }

  /**
   * Upstream: get_address_details(address_name, validate_gstin)
   * @param {object} address canonical address object
   * @param {string|null} gstinOverride GSTIN set on the document for this address (address_gstin_map)
   */
  getAddressDetails(address, { validateGstin = false, label = 'Address', gstinOverride } = {}) {
    const R = GSTTransactionData;
    const a = { ...address };
    if (a.gst_state_number === '97') a.pincode = '999999'; // Other Territory
    if (a.country !== 'India') { a.gst_state_number = '96'; a.pincode = '999999'; }

    const required = ['address_title', 'address_line1', 'city', 'pincode', 'gst_state_number', ...(validateGstin ? ['gstin'] : [])];
    for (const f of required) {
      if (!a[f]) {
        throw new GstValidationError('ADDRESS_MISSING_FIELD',
          `${f} is missing in ${label} ${a.id ?? ''}. Please update it and try again.`,
          { title: 'Missing Address Details', field: f });
      }
    }
    validatePincode({ country: a.country, pincode: a.pincode, state: a.state, name: a.id ?? label });
    if (a.country !== 'India' && !a.country_code) {
      throw new GstValidationError('COUNTRY_CODE_MISSING', `Country Code not found for ${a.country}. Please set it as per the e-Invoice Master Codes (${E_INVOICE_MASTER_CODES_URL}).`, { field: 'country_code' });
    }
    const ref = `${label} ${a.id ?? a.address_title}`;
    return {
      gstin: gstinOverride || a.gstin || 'URP',
      state_number: a.gst_state_number,
      address_title: R.sanitizeValue(a.address_title, { regex: 2, field: 'address_title', ref }),
      address_line1: R.sanitizeValue(a.address_line1, { regex: 3, minLength: 1, field: 'address_line1', ref }),
      address_line2: R.sanitizeValue(a.address_line2, { regex: 3 }),
      city: R.sanitizeValue(a.city, { regex: 3, maxLength: 50, field: 'city', ref }),
      pincode: parseInt(a.pincode, 10),
      country_code: a.country === 'India' ? undefined : a.country_code,
      gst_category: a.gst_category,
    };
  }
}
