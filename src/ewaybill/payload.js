/**
 * Port of EWaybillData (india_compliance/gst_india/utils/e_waybill.py): builds the NIC
 * e-Waybill JSON for generate, generate-by-IRN, cancel, update vehicle (Part-B),
 * update transporter and extend validity.
 *
 * Verified against upstream golden payloads in data/test_e_waybill.json
 * (test/ewaybill-golden.test.js).
 */
import { GST_TAX_TYPES, SERVICE_HSN_PREFIX, TAXABLE_GST_TREATMENTS, STATE_NUMBERS } from '../constants/index.js';
import { GstValidationError } from '../errors.js';
import { GSTTransactionData, isShipToGstinApplicable } from '../payload/transactionData.js';
import { upstreamDoctype, isSales, isForeignDoc, partyGstin } from '../docAdapter.js';

export const ITEM_LIMIT = 250;
export const CANCEL_REASON_CODES = { Duplicate: '1', 'Order Cancelled': '2', 'Data Entry Mistake': '3', Others: '4' };
export const UPDATE_VEHICLE_REASON_CODES = { 'Due to Break Down': '1', 'Due to Trans Shipment': '2', 'First Time': '4', Others: '3' };
export const EXTEND_VALIDITY_REASON_CODES = { 'Natural Calamity': 1, 'Law and Order Situation': 2, Transshipment: 4, Accident: 5, Others: 99 };
export const TRANSIT_TYPES = { Road: 'R', Warehouse: 'W', Others: 'O' };
export const CONSIGNMENT_STATUS = { 'In Movement': 'M', 'In Transit': 'T' };
const SHIP_TO_TRANSACTION_TYPES = [2, 4];
const SANDBOX_SHIPPING_GSTIN = '02AMBPG7773M002';
const BUYING = new Set(['Purchase Invoice', 'Purchase Receipt']);

/** Upstream default_supply_types keyed by (doctype, is_inward) */
function defaultSupplyTypes(doc) {
  const sub = doc.sub_supply_type ?? '';
  const desc = doc.sub_supply_desc ?? '';
  return {
    'Sales Invoice|0': { supply_type: 'O', sub_supply_type: 1, document_type: 'INV' },
    'Sales Invoice|1': { supply_type: 'I', sub_supply_type: 7, document_type: 'CHL' },
    'Delivery Note|0': { supply_type: 'O', sub_supply_type: sub, sub_supply_desc: desc, document_type: 'CHL' },
    'Delivery Note|1': { supply_type: 'I', sub_supply_type: sub, sub_supply_desc: desc, document_type: 'CHL' },
    'Purchase Invoice|0': { supply_type: 'I', sub_supply_type: 1, document_type: 'INV' },
    'Purchase Invoice|1': { supply_type: 'O', sub_supply_type: 8, document_type: 'OTH', sub_supply_desc: 'Purchase Return' },
    'Purchase Receipt|0': { supply_type: 'I', sub_supply_type: 1, document_type: 'INV' },
    'Purchase Receipt|1': { supply_type: 'O', sub_supply_type: 8, document_type: 'CHL', sub_supply_desc: 'Purchase Return' },
  }[`${upstreamDoctype(doc)}|${doc.is_return ? 1 : 0}`] ?? {};
}

/** Upstream: get_e_waybill_doc_no(doc) — supplier's bill no for a purchase */
export const getEWaybillDocNo = (doc) => (upstreamDoctype(doc) === 'Purchase Invoice' && !doc.is_return ? doc.bill_no || doc.name : doc.name);

/**
 * Upstream: get_billing_shipping_address_map(doc) in canonical terms.
 * Returns { bill_from, bill_to, ship_from, ship_to } as [address, gstinOverride, label].
 */
function addressMap(doc) {
  const company = [doc.company_address, doc.company_gstin, 'Company Address'];
  const party = [doc.billing_address, partyGstin(doc), isSales(doc) ? 'Customer Address' : 'Supplier Address'];
  const m = isSales(doc)
    ? { bill_from: company, bill_to: party, ship_from: [doc.dispatch_address, null, 'Dispatch Address'], ship_to: [doc.shipping_address, null, 'Shipping Address'] }
    : { bill_from: party, bill_to: company, ship_from: [doc.dispatch_address, null, 'Dispatch Address'], ship_to: [doc.shipping_address, null, 'Shipping Address'] };
  if (isForeignDoc(doc) && doc.port_address) m.ship_to = [doc.port_address, null, 'Port Address'];
  if (doc.is_return) {
    [m.bill_from, m.bill_to] = [m.bill_to, m.bill_from];
    [m.ship_from, m.ship_to] = [m.ship_to, m.ship_from];
  }
  return m;
}

const sameAddress = (a, b) => (a && b ? (a.id && b.id ? a.id === b.id : JSON.stringify(a) === JSON.stringify(b)) : false);

export class EWaybillData extends GSTTransactionData {
  constructor(doc, settings, opts = {}) {
    super(doc, settings, opts);
    this.forJson = Boolean(opts.forJson);
    this.excludeReverseChargeTax = true;
    if (!settings.enable_e_waybill) {
      throw new GstValidationError('EWB_DISABLED', 'Please enable e-Waybill in GST Settings', { title: 'e-Waybill Not Applicable' });
    }
  }

  /** Upstream: get_data(with_irn) */
  getData({ withIrn = false } = {}) {
    this.validateTransaction();
    if (withIrn) return this.getDataWithIrn();
    this.setTransactionDetails();
    this.itemList = this.getAllItemDetails().map((d) => this.getItemData(d));
    this.setTransporterDetails();
    this.setPartyAddressDetails();
    this.validateDistanceForSamePincode();
    return this.getTransactionData();
  }

  /** Upstream: get_data_with_irn() — e-Waybill generated against an existing IRN */
  getDataWithIrn() {
    this.setTransporterDetails();
    this.setPartyAddressDetails();
    this.validateDistanceForSamePincode();
    const td = this.td;
    return GSTTransactionData.sanitizeData({
      Irn: this.doc.irn, Distance: td.distance, TransMode: String(td.mode_of_transport ?? ''),
      TransId: td.gst_transporter_id, TransName: td.transporter_name, TransDocDt: td.lr_date,
      TransDocNo: td.lr_no, VehNo: td.vehicle_no, VehType: td.vehicle_type,
    });
  }

  /** Upstream: get_data_for_cancellation(values) */
  getDataForCancellation({ reason, remark }, { createdOn, now = new Date() } = {}) {
    this.validateIfEWaybillIsSet();
    if (createdOn && new Date(createdOn).getTime() + 86400000 < now.getTime()) {
      throw new GstValidationError('EWB_CANCEL_WINDOW', 'e-Waybill can be cancelled only within 24 Hours of its generation');
    }
    return { ewbNo: this.doc.ewaybill, cancelRsnCode: CANCEL_REASON_CODES[reason], cancelRmrk: remark || reason };
  }

  /** Upstream: get_update_vehicle_data(values) — Part-B update */
  getUpdateVehicleData(values, { validUpto, now = new Date() } = {}) {
    const R = GSTTransactionData;
    this.validateIfEWaybillIsSet();
    this.checkEWaybillValidity(validUpto, now);
    this.validateModeOfTransport();
    this.setTransporterDetails();
    const td = this.td;
    return {
      ewbNo: this.doc.ewaybill, vehicleNo: td.vehicle_no,
      fromPlace: R.sanitizeValue(values.place_of_change, { regex: 3, maxLength: 50 }),
      fromState: parseInt(STATE_NUMBERS[values.state], 10),
      reasonCode: parseInt(UPDATE_VEHICLE_REASON_CODES[values.reason], 10),
      reasonRem: R.sanitizeValue(values.remark, { regex: 3 }),
      transDocNo: td.lr_no, transDocDate: td.lr_date, transMode: td.mode_of_transport, vehicleType: td.vehicle_type,
    };
  }

  /** Upstream: get_update_transporter_data(values) */
  getUpdateTransporterData(values, { validUpto, now = new Date() } = {}) {
    this.validateIfEWaybillIsSet();
    this.checkEWaybillValidity(validUpto, now);
    return { ewbNo: this.doc.ewaybill, transporterId: values.gst_transporter_id };
  }

  /** Upstream: get_extend_validity_data(values) */
  getExtendValidityData(values, { validUpto, now = new Date() } = {}) {
    const R = GSTTransactionData;
    this.validateIfEWaybillIsSet();
    const vu = new Date(validUpto).getTime();
    if (now.getTime() < vu - 8 * 3600e3 || now.getTime() > vu + 8 * 3600e3) {
      throw new GstValidationError('EWB_EXTEND_WINDOW', 'e-Waybill can be extended between 8 hours before expiry time and 8 hours after expiry time.', { title: 'Cannot Extend Now' });
    }
    const tid = this.doc.transport?.gst_transporter_id;
    if (tid && tid !== this.doc.company_gstin) {
      throw new GstValidationError('EWB_EXTEND_TRANSPORTER', 'e-Waybill cannot be extended by you as GST Transporter ID is assigned. Ask the transporter to extend the e-Waybill.');
    }
    this.validateModeOfTransport();
    if (values.consignment_status === 'In Movement') values.transit_type = '';
    if (values.consignment_status === 'In Transit' && !values.transit_type) {
      throw new GstValidationError('EWB_TRANSIT_TYPE', `Transit Type is should be one of ${Object.keys(TRANSIT_TYPES).join(' ,')}`);
    }
    if (!values.remaining_distance) throw new GstValidationError('EWB_DISTANCE', 'Distance is mandatory to extend the validity of e-Waybill');
    if (this.doc.transport?.distance && values.remaining_distance > this.doc.transport.distance) {
      throw new GstValidationError('EWB_DISTANCE', 'Remaining distance should be less than or equal to actual distance mentioned during the generation of e-Waybill');
    }
    this.setTransporterDetails();
    const td = this.td;
    const out = {
      ewbNo: parseInt(this.doc.ewaybill, 10), vehicleNo: td.vehicle_no,
      fromPlace: R.sanitizeValue(values.current_place, { regex: 3, maxLength: 50 }),
      fromState: STATE_NUMBERS[values.current_state], fromPincode: parseInt(values.current_pincode, 10),
      remainingDistance: Math.trunc(Number(values.remaining_distance)), transDocNo: td.lr_no, transDocDate: td.lr_date,
      transMode: td.mode_of_transport, consignmentStatus: CONSIGNMENT_STATUS[values.consignment_status],
      transitType: values.transit_type ? TRANSIT_TYPES[values.transit_type] : '',
      extnRsnCode: EXTEND_VALIDITY_REASON_CODES[values.reason],
      extnRemarks: R.sanitizeValue(values.remark || values.reason, { regex: 3 }),
    };
    if (values.consignment_status === 'In Transit') {
      Object.assign(out, {
        addressLine1: R.sanitizeValue(values.address_line1, { regex: 3 }),
        addressLine2: R.sanitizeValue(values.address_line2, { regex: 3 }),
        addressLine3: R.sanitizeValue(values.address_line3, { regex: 3 }),
        transMode: 'In Transit',
      });
    }
    return out;
  }

  validateIfEWaybillIsSet() {
    if (!this.doc.ewaybill) throw new GstValidationError('EWB_NOT_FOUND', 'No e-Waybill found for this document');
  }

  checkEWaybillValidity(validUpto, now) {
    if (validUpto && new Date(validUpto) < now) throw new GstValidationError('EWB_EXPIRED', 'e-Waybill cannot be modified after its validity is over');
  }

  /** Upstream: validate_transaction() + validate_applicability() + validate_bill_no_for_purchase() */
  validateTransaction() {
    super.validateTransaction();
    const doc = this.doc;
    if (doc.ewaybill) throw new GstValidationError('EWB_ALREADY_GENERATED', `e-Waybill already generated for ${upstreamDoctype(doc)} ${doc.name}`);
    const m = addressMap(doc);
    for (const k of ['bill_from', 'bill_to']) {
      if (!m[k][0]) throw new GstValidationError('MANDATORY', `${m[k][2]} is required to generate e-Waybill`);
    }
    if (!doc.items.some((it) => !it.gst_hsn_code.startsWith(SERVICE_HSN_PREFIX))) {
      throw new GstValidationError('EWB_ALL_SERVICES', 'e-Waybill cannot be generated because all items have service HSN codes', { title: 'Invalid Data' });
    }
    if (!doc.transport?.gst_transporter_id) this.validateModeOfTransport();
    // same-GSTIN check (stock transfers between own branches go as Delivery Note, which is exempt)
    if (upstreamDoctype(doc) !== 'Delivery Note' && doc.company_gstin === partyGstin(doc)) {
      throw new GstValidationError('EWB_SAME_GSTIN', 'e-Waybill cannot be generated because party GSTIN is same as company GSTIN', { title: 'Invalid Data' });
    }
    if (upstreamDoctype(doc) === 'Purchase Invoice' && !doc.is_return && !doc.bill_no && doc.gst_category !== 'Unregistered') {
      throw new GstValidationError('MANDATORY', 'Bill No is mandatory to generate e-Waybill for Purchase Invoice', { field: 'bill_no' });
    }
  }

  /** Upstream: get_all_item_details() — HSN-wise grouping above 250 lines */
  getAllItemDetails() {
    const all = super.getAllItemDetails();
    if (this.items.length <= ITEM_LIMIT) return all;
    const groups = new Map();
    for (const it of all) {
      const key = `${it.hsn_code}|${it.uom}|${it.tax_rate}`;
      let g = groups.get(key);
      if (!g) {
        g = { hsn_code: it.hsn_code, uom: it.uom, item_name: '', cgst_rate: it.cgst_rate, sgst_rate: it.sgst_rate, igst_rate: it.igst_rate, cess_rate: it.cess_rate, cess_non_advol_rate: it.cess_non_advol_rate, item_no: it.item_no, qty: 0, taxable_amount: 0, non_taxable_amount: 0 };
        groups.set(key, g);
      }
      g.qty += it.qty; g.taxable_amount += it.taxable_amount; g.non_taxable_amount += it.non_taxable_amount;
    }
    if (groups.size > ITEM_LIMIT) throw new GstValidationError('EWB_HSN_LIMIT', `e-Waybill can only be generated for upto ${ITEM_LIMIT} HSN/SAC Codes`, { title: 'HSN/SAC Limit Exceeded' });
    return [...groups.values()];
  }

  updateItemDetails(d) {
    if (!this.doc.is_reverse_charge) return;
    for (const t of GST_TAX_TYPES) { d[`${t}_amount`] = 0; d[`${t}_rate`] = 0; }
  }

  /** Upstream: update_transaction_details() */
  updateTransactionDetails() {
    const doc = this.doc;
    this.td.sub_supply_desc = '';
    this.td.main_hsn_code = doc.items.find((r) => !r.gst_hsn_code.startsWith(SERVICE_HSN_PREFIX)).gst_hsn_code;
    Object.assign(this.td, defaultSupplyTypes(doc));
    if (isForeignDoc(doc)) {
      this.td.sub_supply_type = 3; // Export
      if (!doc.is_export_with_gst) this.td.document_type = 'BIL';
    }
    if (['Sales Invoice', 'Purchase Invoice'].includes(upstreamDoctype(doc)) && !doc.is_return
      && doc.items.every((it) => !TAXABLE_GST_TREATMENTS.includes(it.gst_treatment))) this.td.document_type = 'BIL';
    this.td.name = getEWaybillDocNo(doc);
  }

  getAddressDetails(address, opts) {
    const d = super.getAddressDetails(address, opts);
    d.state_number = parseInt(d.state_number, 10);
    return d;
  }

  /** Upstream: set_party_address_details() */
  setPartyAddressDetails() {
    const doc = this.doc;
    const m = addressMap(doc);
    const load = ([addr, gstin, label]) => this.getAddressDetails(addr, { label, gstinOverride: gstin });
    let transactionType = 1;
    let diffTo = Boolean(m.ship_to[0]) && !sameAddress(m.ship_to[0], m.bill_to[0]);
    const diffFrom = Boolean(m.ship_from[0]) && !sameAddress(m.ship_from[0], m.bill_from[0]);

    this.billTo = load(m.bill_to);
    this.billFrom = load(m.bill_from);
    this.shipTo = { ...this.billTo };
    this.shipFrom = { ...this.billFrom };
    // SEZ: e-Waybill API wants billing state 96 (error 641/642)
    for (const side of [this.billFrom, this.billTo]) if (side.gst_category === 'SEZ') side.state_number = 96;

    if (diffTo) {
      this.shipTo = load(m.ship_to);
      if (isShipToGstinApplicable(this.settings, this.today)) {
        diffTo = this.shipTo.gstin !== this.billTo.gstin || this.shipTo.gstin === 'URP';
      }
    }
    if (diffTo && diffFrom) { transactionType = 4; this.shipFrom = load(m.ship_from); }
    else if (diffFrom) { transactionType = 3; this.shipFrom = load(m.ship_from); }
    else if (diffTo) transactionType = 2;
    this.td.transaction_type = transactionType;

    let toParty = this.td.party_name;
    let fromParty = this.td.company_name;
    if (BUYING.has(upstreamDoctype(doc))) [toParty, fromParty] = [fromParty, toParty];
    if (doc.is_return) [toParty, fromParty] = [fromParty, toParty];
    this.billTo.legal_name = toParty || this.billTo.address_title;
    this.billFrom.legal_name = fromParty || this.billFrom.address_title;
    this.shipTo.legal_name = this.shipTo.gstin === this.billTo.gstin ? this.billTo.legal_name : this.shipTo.address_title;
  }

  /** Upstream: validate_distance_for_same_pincode() */
  validateDistanceForSamePincode() {
    if (this.shipFrom.pincode !== this.shipTo.pincode) return;
    if (this.td.distance > 100) {
      throw new GstValidationError('EWB_DISTANCE_SAME_PIN', 'Distance should be less than 100km when the PIN Code is same for Dispatch and Shipping Address');
    }
    if (this.td.distance === 0) this.td.distance = 1;
  }

  /** Upstream: get_transaction_data() */
  getTransactionData() {
    const td = this.td;
    const doc = this.doc;
    if (this.sandboxMode) {
      const REG = '05AAACG2115R1ZN'; const OTHER = '05AAACG2140A1ZL'; const SEZ = '27AAJCS5738D1Z6';
      td.company_gstin = REG;
      td.name = this.inTest ? 'test_invoice_no' : Math.random().toString(36).slice(2, 8).replace(/^0+/, '');
      const map = {
        'Sales Invoice|0': [REG, OTHER], 'Sales Invoice|1': [OTHER, REG],
        'Purchase Invoice|0': [OTHER, REG], 'Purchase Invoice|1': [REG, OTHER],
        'Purchase Receipt|0': [OTHER, REG], 'Purchase Receipt|1': [REG, OTHER],
        'Delivery Note|0': [REG, OTHER], 'Delivery Note|1': [OTHER, REG],
      };
      if (this.billFrom.gstin === this.billTo.gstin) Object.assign(map, { 'Delivery Note|0': [REG, REG], 'Delivery Note|1': [REG, REG] });
      const key = `${upstreamDoctype(doc)}|${doc.is_return ? 1 : 0}`;
      const pick = (addr, i) => {
        if (addr.gstin === 'URP') return addr.gstin;
        const g = map[key][i];
        return addr.gst_category === 'SEZ' && g === OTHER ? SEZ : g;
      };
      this.billFrom.gstin = pick(this.billFrom, 0);
      this.billTo.gstin = pick(this.billTo, 1);
      if (this.shipTo.gstin !== 'URP' && SHIP_TO_TRANSACTION_TYPES.includes(td.transaction_type)) this.shipTo.gstin = SANDBOX_SHIPPING_GSTIN;
    }
    const toStateCode = doc.is_return || this.billTo.gst_category === 'SEZ' ? this.billTo.state_number : parseInt(td.pos_state_code, 10);
    const f = this.billFrom; const sf = this.shipFrom; const t = this.billTo; const st = this.shipTo;
    const data = {
      userGstin: td.company_gstin, supplyType: td.supply_type, subSupplyType: td.sub_supply_type, subSupplyDesc: td.sub_supply_desc,
      docType: td.document_type, docNo: td.name, docDate: td.date, transactionType: td.transaction_type,
      fromTrdName: f.legal_name, fromGstin: f.gstin, fromAddr1: sf.address_line1, fromAddr2: sf.address_line2, fromPlace: sf.city,
      fromPincode: sf.pincode, fromStateCode: f.state_number, actFromStateCode: sf.state_number,
      toTrdName: t.legal_name, toGstin: t.gstin, toAddr1: st.address_line1, toAddr2: st.address_line2, toPlace: st.city,
      toPincode: st.pincode, toStateCode, actToStateCode: st.state_number,
      totalValue: td.total, cgstValue: td.total_cgst_amount, sgstValue: td.total_sgst_amount, igstValue: td.total_igst_amount,
      cessValue: td.total_cess_amount, cessNonAdvolValue: td.total_cess_non_advol_amount,
      otherValue: td.rounding_adjustment + td.other_charges - td.discount_amount,
      totInvValue: td.grand_total, transMode: td.mode_of_transport, transDistance: td.distance,
      transporterName: td.transporter_name, transporterId: td.gst_transporter_id, transDocNo: td.lr_no, transDocDate: td.lr_date,
      vehicleNo: td.vehicle_no, vehicleType: td.vehicle_type, itemList: this.itemList, mainHsnCode: td.main_hsn_code,
    };
    if (isShipToGstinApplicable(this.settings, this.today) && SHIP_TO_TRANSACTION_TYPES.includes(td.transaction_type)) {
      Object.assign(data, { shipToGSTIN: st.gstin, shipToTradeName: st.legal_name });
    }
    if (this.forJson) {
      const rename = { transactionType: 'transType', actFromStateCode: 'actualFromStateCode', actToStateCode: 'actualToStateCode', otherValue: 'OthValue', cessNonAdvolValue: 'TotNonAdvolVal' };
      for (const [k, v] of Object.entries(rename)) { data[v] = data[k]; delete data[k]; }
      return data;
    }
    return GSTTransactionData.sanitizeData(data);
  }

  /** Upstream: get_item_data() */
  getItemData(d) {
    return {
      itemNo: d.item_no, productName: '', productDesc: d.item_name, hsnCode: d.hsn_code, qtyUnit: d.uom, quantity: d.qty,
      taxableAmount: d.taxable_amount + d.non_taxable_amount,
      sgstRate: d.sgst_rate, cgstRate: d.cgst_rate, igstRate: d.igst_rate, cessRate: d.cess_rate, cessNonAdvol: d.cess_non_advol_rate,
    };
  }
}

export const buildEWaybillPayload = (doc, settings, opts) => new EWaybillData(doc, settings, opts).getData(opts);
