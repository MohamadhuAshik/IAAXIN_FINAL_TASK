/**
 * Port of EInvoiceData (india_compliance/gst_india/utils/e_invoice.py) — builds the IRP
 * e-Invoice JSON (schema v1.1) from a computed canonical document.
 *
 * Verified against upstream golden payloads in data/test_e_invoice.json
 * (test/einvoice-golden.test.js).
 */
import {
  GST_CATEGORIES, EXPORT_TYPES, SERVICE_HSN_PREFIX, CURRENCY_CODES, PORT_CODES, STATE_NUMBERS, TAXABLE_GST_TREATMENTS,
} from '../constants/index.js';
import { GstValidationError } from '../errors.js';
import { GSTTransactionData, formatDate, isShipToGstinApplicable } from '../payload/transactionData.js';
import { isOverseasDoc, isForeignDoc, isInterStateSupply, getSourceStateCode, partyGstin } from '../docAdapter.js';

export const ITEM_LIMIT = 1000;
export const CANCEL_REASON_CODES = { Duplicate: '1', 'Order Cancelled': '3', 'Data Entry Mistake': '2', Others: '4' };
const SANDBOX_SHIP_TO = { gstin: '02AMBPG7773M002', state_number: '02', pincode: 171302 };

/** Upstream: _get_e_waybill_threshold / get_intrastate_threshold. null = not applicable. */
export function getEWaybillThreshold(doc, settings) {
  if (isInterStateSupply(doc)) return settings.e_waybill_threshold;
  const state = getSourceStateCode(doc);
  const row = (settings.e_waybill_threshold_for_intrastate || []).find((r) => STATE_NUMBERS[r.state] === state);
  if (row) return row.intrastate_applicable ? row.intrastate_threshold : null;
  return settings.e_waybill_threshold;
}

/** Upstream: are_goods_supplied(doc) */
export const areGoodsSupplied = (doc) => doc.items.some(
  (it) => it.gst_hsn_code && !it.gst_hsn_code.startsWith(SERVICE_HSN_PREFIX) && it.qty !== 0,
);

/**
 * Upstream: validate_e_invoice_applicability(doc, settings, throw)
 * @returns {true|string} true, or the reason when throwErr=false
 */
export function validateEInvoiceApplicability(doc, settings, { throwErr = true } = {}) {
  const fail = (code, msg) => {
    if (throwErr) throw new GstValidationError(code, msg, { title: 'e-Invoice Not Applicable' });
    return msg;
  };
  if (doc.irn) return fail('EINV_ALREADY_GENERATED', `e-Invoice has already been generated for Sales Invoice ${doc.name}`);
  if (doc.einvoice_status === 'Cancelled') {
    return fail('EINV_ALREADY_CANCELLED', `e-Invoice IRN for Sales Invoice ${doc.name} was already cancelled and cannot be regenerated on the same document number`);
  }
  if (doc.company_gstin === partyGstin(doc)) return fail('EINV_SAME_GSTIN', 'e-Invoice is not applicable for invoices with same company and billing GSTIN');
  if (!(doc.place_of_supply === '96-Other Countries' || partyGstin(doc))) return fail('EINV_B2C', 'e-Invoice is not applicable for B2C invoices');
  if (!settings.enable_e_invoice) return fail('EINV_DISABLED', 'e-Invoice is not enabled in GST Settings');
  if (settings.nil_exempt_e_invoice_treatment === 'Do Not Generate'
    && !doc.items.some((it) => TAXABLE_GST_TREATMENTS.includes(it.gst_treatment))) {
    return fail('EINV_NON_TAXABLE', 'GST Settings for e-Invoice for non-taxable items set as `Do Not Generate`. Hence e-Invoice is not applicable for this invoice as all items are non-taxable.');
  }
  if (!settings.e_invoice_applicable_from) return fail('EINV_NOT_APPLICABLE_COMPANY', `e-Invoice is not applicable for company ${doc.company_name}`);
  if (settings.e_invoice_applicable_from > doc.posting_date) {
    return fail('EINV_BEFORE_APPLICABLE_DATE', `e-Invoice is not applicable for invoices before ${settings.e_invoice_applicable_from} as per your GST Settings`);
  }
  return true;
}

export class EInvoiceData extends GSTTransactionData {
  /** Upstream: get_data() */
  getData() {
    this.validateTransaction();
    this.setTransactionDetails();
    this.itemList = this.getAllItemDetails().map((d) => this.getItemData(d));
    this.setTransporterDetails();
    this.setPartyAddressDetails();
    return GSTTransactionData.sanitizeData(this.getInvoiceData());
  }

  validateTransaction() {
    super.validateTransaction();
    validateEInvoiceApplicability(this.doc, this.settings);
    if (!this.doc.billing_address) {
      throw new GstValidationError('MANDATORY', 'Customer Address is a mandatory field for generating e-Invoices', { field: 'billing_address' });
    }
    if (this.doc.items.length > ITEM_LIMIT) {
      throw new GstValidationError('ITEM_LIMIT', `e-Invoice can only be generated for upto ${ITEM_LIMIT} items`, { title: 'Item Limit Exceeded' });
    }
  }

  generateNilExemptAsTaxable() {
    return this.settings.nil_exempt_e_invoice_treatment === 'Generate with Taxable Values';
  }

  updateItemDetails(d, item) {
    const R = GSTTransactionData;
    if (this.generateNilExemptAsTaxable()) {
      d.taxable_amount += d.non_taxable_amount;
      d.non_taxable_amount = 0;
    }
    Object.assign(d, {
      discount_amount: 0,
      serial_no: '',
      is_service_item: item.gst_hsn_code.startsWith(SERVICE_HSN_PREFIX) ? 'Y' : 'N',
      unit_rate: item.qty ? Math.abs(R.rounded(d.taxable_amount / item.qty, 3)) : Math.abs(R.rounded(d.taxable_amount, 3)),
      barcode: R.sanitizeValue(item.barcode, { maxLength: 30, truncate: false }),
    });
    const batch = R.sanitizeValue(item.batch_no, { maxLength: 20, truncate: false });
    if (batch) Object.assign(d, { batch_no: batch, batch_expiry_date: formatDate(item.batch_expiry_date) });
    if (this.doc.is_reverse_charge) d.total_value = Math.abs(R.rounded(item.base_taxable_value ?? item.taxable_value, 2));
  }

  updateTransactionDetails() {
    const R = GSTTransactionData;
    let invoiceType = 'INV';
    if (this.doc.is_debit_note) invoiceType = 'DBN';
    else if (this.doc.is_return) {
      invoiceType = 'CRN';
      if (this.doc.return_against) {
        this.td.original_name = this.doc.return_against.name;
        this.td.original_date = formatDate(this.doc.return_against.posting_date);
      }
    }
    if (this.generateNilExemptAsTaxable()) {
      this.td.total_taxable_value = R.rounded(this.td.total_taxable_value + this.td.total_non_taxable_value);
      this.td.total_non_taxable_value = 0;
    }
    Object.assign(this.td, {
      tax_scheme: 'GST',
      supply_type: this.getSupplyType(),
      reverse_charge: this.doc.is_reverse_charge ? 'Y' : 'N',
      invoice_type: invoiceType,
      ecommerce_gstin: this.doc.ecommerce_gstin,
    });
    this.updatePaymentDetails();
  }

  /** Upstream: update_payment_details() */
  updatePaymentDetails() {
    const R = GSTTransactionData;
    const p = this.doc.payment || {};
    let creditDays = 0;
    if (this.doc.due_date && this.doc.due_date > this.doc.posting_date) {
      creditDays = Math.round((Date.parse(this.doc.due_date) - Date.parse(this.doc.posting_date)) / 86400000);
    }
    const paid = p.paid_amount ? Math.abs(R.rounded(p.paid_amount)) : 0;
    const outstanding = p.outstanding_amount ?? (this.doc.disable_rounded_total ? this.doc.base_grand_total : this.doc.base_rounded_total) - (p.paid_amount || 0);
    const modes = [...new Set(p.modes || [])];
    Object.assign(this.td, {
      payee_name: paid ? R.sanitizeValue(this.doc.company_name) : '',
      mode_of_payment: modes.length ? R.sanitizeValue(modes.join(', '), { maxLength: 18 }) : undefined,
      paid_amount: paid,
      credit_days: creditDays,
      outstanding_amount: Math.abs(R.rounded(outstanding)),
      payment_terms: R.sanitizeValue(p.payment_terms),
    });
  }

  /** Upstream: get_supply_type() */
  getSupplyType() {
    let t = GST_CATEGORIES[this.doc.gst_category];
    if (isOverseasDoc(this.doc)) t = `${t}${EXPORT_TYPES[this.doc.is_export_with_gst ? 1 : 0]}`;
    return t;
  }

  /** Upstream: set_transporter_details() — only when e-Waybill rides along with the e-Invoice */
  setTransporterDetails() {
    const threshold = getEWaybillThreshold(this.doc, this.settings);
    if (threshold === null || threshold === undefined || this.td.grand_total < threshold
      || !this.settings.generate_e_waybill_with_e_invoice || this.doc.ewaybill) return;
    super.setTransporterDetails();
  }

  /** Upstream: set_party_address_details() */
  setPartyAddressDetails() {
    const doc = this.doc;
    this.billingAddress = this.getAddressDetails(doc.billing_address, {
      validateGstin: doc.gst_category !== 'Overseas', label: 'Customer Address', gstinOverride: partyGstin(doc),
    });
    this.companyAddress = this.getAddressDetails(doc.company_address, {
      validateGstin: true, label: 'Company Address', gstinOverride: doc.company_gstin,
    });
    const shipTo = isForeignDoc(doc) && doc.port_address ? doc.port_address : doc.shipping_address;
    this.shippingAddress = null;
    this.dispatchAddress = null;
    if (shipTo && !sameAddress(doc.billing_address, shipTo)) {
      this.shippingAddress = this.getAddressDetails(shipTo, { label: 'Shipping Address' });
      if (isShipToGstinApplicable(this.settings, this.today) && this.shippingAddress.gstin !== 'URP'
        && this.shippingAddress.gstin === this.billingAddress.gstin) this.shippingAddress = null;
    }
    if (doc.dispatch_address && !sameAddress(doc.company_address, doc.dispatch_address)) {
      this.dispatchAddress = this.getAddressDetails(doc.dispatch_address, { label: 'Dispatch Address' });
    }
    this.billingAddress.legal_name = this.td.party_name;
    this.companyAddress.legal_name = this.td.company_name;
  }

  /** Upstream: get_invoice_data() */
  getInvoiceData() {
    const R = GSTTransactionData;
    const td = this.td;
    if (this.sandboxMode) {
      const seller = { gstin: '02AMBPG7773M002', state_number: '02', pincode: 171302 };
      Object.assign(this.companyAddress, seller);
      if (this.dispatchAddress) Object.assign(this.dispatchAddress, seller);
      td.name = this.inTest ? 'test_invoice_no' : Math.random().toString(36).slice(2, 8).replace(/^0+/, '');
      if (!isForeignDoc(this.doc)) {
        Object.assign(this.billingAddress, { gstin: '36AMBPG7773M002', state_number: '36', pincode: 500055 });
        if (this.shippingAddress && this.shippingAddress.gstin !== 'URP') Object.assign(this.shippingAddress, SANDBOX_SHIP_TO);
        td.pos_state_code = td.total_igst_amount > 0 ? '36' : '02';
      }
    }
    const c = this.companyAddress; const b = this.billingAddress;
    const data = {
      Version: '1.1',
      TranDtls: { TaxSch: td.tax_scheme, SupTyp: td.supply_type, RegRev: td.reverse_charge, EcmGstin: td.ecommerce_gstin },
      DocDtls: { Typ: td.invoice_type, No: td.name, Dt: td.date },
      SellerDtls: { Gstin: c.gstin, LglNm: c.legal_name, TrdNm: c.legal_name, Loc: c.city, Pin: c.pincode, Stcd: c.state_number, Addr1: c.address_line1, Addr2: c.address_line2 },
      BuyerDtls: { Gstin: b.gstin, LglNm: b.legal_name, TrdNm: b.legal_name, Addr1: b.address_line1, Addr2: b.address_line2, Loc: b.city, Pin: b.pincode, Stcd: b.state_number, Pos: td.pos_state_code },
      ItemList: this.itemList,
      ValDtls: {
        AssVal: td.total_taxable_value, CgstVal: td.total_cgst_amount, SgstVal: td.total_sgst_amount, IgstVal: td.total_igst_amount,
        CesVal: R.rounded(td.total_cess_amount + td.total_cess_non_advol_amount),
        Discount: td.discount_amount, RndOffAmt: td.rounding_adjustment, OthChrg: td.other_charges,
        TotInvVal: td.grand_total, TotInvValFc: td.grand_total_in_foreign_currency,
      },
      PayDtls: { Nm: td.payee_name, Mode: td.mode_of_payment, PayTerm: td.payment_terms, PaidAmt: td.paid_amount, PaymtDue: td.outstanding_amount, CrDay: td.credit_days },
      RefDtls: { PrecDocDtls: [{ InvNo: td.original_name, InvDt: td.original_date }] },
      EwbDtls: {
        TransId: td.gst_transporter_id, TransName: td.transporter_name,
        TransMode: td.mode_of_transport === undefined || td.mode_of_transport === null ? '' : String(td.mode_of_transport),
        Distance: td.distance, TransDocNo: td.lr_no, TransDocDt: td.lr_date, VehNo: td.vehicle_no, VehType: td.vehicle_type,
      },
    };
    if (this.dispatchAddress) {
      const d = this.dispatchAddress;
      data.DispDtls = { Nm: d.address_title, Addr1: d.address_line1, Addr2: d.address_line2, Loc: d.city, Pin: d.pincode, Stcd: d.state_number };
    }
    if (this.shippingAddress) {
      const s = this.shippingAddress;
      data.ShipDtls = { Gstin: s.gstin, LglNm: s.address_title, TrdNm: s.address_title, Addr1: s.address_line1, Addr2: s.address_line2, Loc: s.city, Pin: s.pincode, Stcd: s.state_number };
    }
    if (isForeignDoc(this.doc)) data.ExpDtls = this.getExportDetails();
    return data;
  }

  /** Upstream: get_item_data() */
  getItemData(d) {
    return {
      SlNo: String(d.item_no), PrdDesc: d.item_name, IsServc: d.is_service_item, HsnCd: d.hsn_code, Barcde: d.barcode,
      Unit: d.uom, Qty: d.qty, UnitPrice: d.unit_rate, TotAmt: d.taxable_amount, Discount: d.discount_amount,
      AssAmt: d.taxable_amount, PrdSlNo: d.serial_no, GstRt: d.tax_rate,
      IgstAmt: d.igst_amount, CgstAmt: d.cgst_amount, SgstAmt: d.sgst_amount,
      CesRt: d.cess_rate, CesAmt: d.cess_amount, CesNonAdvlAmt: d.cess_non_advol_amount,
      OthChrg: d.non_taxable_amount, TotItemVal: d.total_value,
      BchDtls: { Nm: d.batch_no, ExpDt: d.batch_expiry_date },
    };
  }

  /** Upstream: get_export_details() */
  getExportDetails() {
    const out = { CntCode: this.billingAddress.country_code };
    const cur = this.doc.currency && this.doc.currency.toUpperCase();
    // CURRENCY_CODES / PORT_CODES are dicts upstream (code -> description)
    if (cur !== 'INR' && Object.hasOwn(CURRENCY_CODES, cur ?? '')) out.ForCur = cur;
    if (!areGoodsSupplied(this.doc)) return out;
    const e = this.doc.export || {};
    out.ShipBNo = e.shipping_bill_number;
    out.ShipBDt = formatDate(e.shipping_bill_date);
    if (Object.hasOwn(PORT_CODES, e.port_code ?? '')) out.Port = e.port_code;
    return out;
  }
}

/** Same address? Canonical docs embed addresses, so compare by id or content. */
function sameAddress(a, b) {
  if (!a || !b) return false;
  if (a.id && b.id) return a.id === b.id;
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Convenience: computed doc + settings -> e-Invoice JSON */
export const buildEInvoicePayload = (doc, settings, opts) => new EInvoiceData(doc, settings, opts).getData();
