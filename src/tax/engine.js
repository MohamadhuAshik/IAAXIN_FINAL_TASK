/**
 * GST tax engine.
 *
 * WHY THIS IS NEW CODE (not a port): in ERPNext + india-compliance the line-level tax maths
 * happens in ERPNext's taxes_and_totals.py (GPL, ~1.3k lines, generic for all countries);
 * india-compliance only picks the tax template and validates. Here we compute GST directly,
 * reproducing ERPNext's numeric behaviour where it is visible in GST payloads:
 *   - item-level tax amounts are kept UNROUNDED (ERPNext item_wise_tax_detail),
 *   - each tax head's document total is rounded to 2 decimals,
 *   - grand total rounded to the rupee unless disable_rounded_total,
 *   - rounding uses Frappe's legacy method (see util/rounding.js).
 * Golden e-Invoice payloads from upstream (test/einvoice-golden.test.js) exercise this end to end.
 *
 * Input: canonical document (see schema). Output: a NEW object with
 *   place_of_supply, is_inter_state, items[*].{taxable_value, <tax>_rate, <tax>_amount},
 *   taxes{cgst,sgst,igst,cess,cess_non_advol}, net_total, total_taxes_and_charges,
 *   grand_total, rounded_total, rounding_adjustment, base_* (INR) fields.
 */
import { GST_TAX_TYPES, TAXABLE_GST_TREATMENTS, IMPORT_GST_CATEGORIES, ISD_GST_CATEGORY, SERVICE_HSN_PREFIX } from '../constants/index.js';
import { gstRounded, bankersRoundingLegacy } from '../util/rounding.js';
import { resolvePlaceOfSupply, isInterStateSupply, isOverseasDoc, isSales as isSalesDoc } from '../docAdapter.js';

const TAXABLE = new Set(TAXABLE_GST_TREATMENTS); // ['Taxable', 'Zero-Rated']

/** Is tax actually charged on this line? */
function lineAttractsTax(doc, item) {
  if (!TAXABLE.has(item.gst_treatment)) return false; // Nil-Rated, Exempted, Non-GST
  // Bill of Entry: customs collects IGST on the assessable value
  if (doc.doc_type === 'bill_of_entry') return true;
  if (!isSalesDoc(doc)) {
    // Imports: goods bear IGST through the Bill of Entry, not on the supplier's invoice;
    // services are taxed under reverse charge in the buyer's books (mark is_reverse_charge).
    if (isOverseasDoc(doc) && doc.gst_category === 'Overseas') return Boolean(doc.is_reverse_charge);
    return true;
  }
  // Zero-rated (export / SEZ) without payment of tax (under LUT/bond) => no tax
  if (item.gst_treatment === 'Zero-Rated' && !doc.is_export_with_gst) return false;
  // Overseas/SEZ document with an item marked Taxable: same LUT rule applies
  if (isOverseasDoc(doc) && !doc.is_export_with_gst) return false;
  return true;
}

/**
 * Line net amount before tax, in document currency.
 * qty * rate - line discount; if price includes tax, back out GST + ad-valorem cess.
 */
function lineNetAmount(doc, item, taxPct) {
  let gross;
  if (!item.qty && doc.is_return) gross = -item.rate; // ERPNext: rate-only credit note
  else if (!item.qty && doc.is_debit_note) gross = item.rate; // ERPNext: rate-only debit note
  else gross = item.qty * item.rate - (Math.sign(item.qty || 1) * (item.discount_amount || 0));
  if (!item.price_includes_tax || !taxPct) return gross;
  return gross / (1 + taxPct / 100);
}

/**
 * Spread a header discount over lines in proportion to their net amount.
 * Last line absorbs the remainder (ERPNext does the same) so totals stay exact.
 */
function distributeDiscount(nets, discount) {
  const total = nets.reduce((a, b) => a + b, 0);
  if (!discount || !total) return nets;
  let given = 0;
  return nets.map((n, i) => {
    if (i === nets.length - 1) return n - (discount - given);
    const share = gstRounded((n / total) * discount, 2);
    given += share;
    return n - share;
  });
}

/**
 * Compute GST for a canonical document.
 * @param {object} input canonical document (already schema-validated)
 * @param {object} [opts]
 * @param {'Billing Address'|'Shipping Address'} [opts.posBasis]
 * @returns {Promise<object>} computed document (input is not mutated)
 */
export async function computeTaxes(input, opts = {}) {
  const doc = structuredClone(input);
  doc.place_of_supply ||= await resolvePlaceOfSupply(doc, opts);
  doc.is_inter_state = isInterStateSupply(doc);
  const conv = doc.conversion_rate || 1;

  // 1. line net amounts (taxable values), then header discount
  const prelim = doc.items.map((it, i) => {
    it.idx ||= i + 1;
    const charge = lineAttractsTax(doc, it);
    const pct = charge ? (it.gst_rate || 0) + (it.cess_rate || 0) : 0;
    return { charge, net: lineNetAmount(doc, it, pct) };
  });
  const tradeDiscount = doc.additional_discount && !doc.additional_discount.is_cash_or_non_trade_discount
    ? doc.additional_discount.amount || 0 : 0;
  const nets = distributeDiscount(prelim.map((p) => p.net), tradeDiscount * (doc.is_return ? -1 : 1));

  // 2. item-wise taxes (unrounded, like ERPNext item_wise_tax_detail)
  const totals = Object.fromEntries(GST_TAX_TYPES.map((t) => [t, 0]));
  doc.items.forEach((it, i) => {
    const { charge } = prelim[i];
    const net = nets[i];
    it.taxable_value = net;
    it.base_taxable_value = net * conv;
    const rate = charge ? it.gst_rate || 0 : 0;
    const rates = {
      igst: doc.is_inter_state ? rate : 0,
      cgst: doc.is_inter_state ? 0 : rate / 2,
      sgst: doc.is_inter_state ? 0 : rate / 2,
      cess: charge ? it.cess_rate || 0 : 0,
    };
    for (const t of ['cgst', 'sgst', 'igst', 'cess']) {
      it[`${t}_rate`] = rates[t];
      it[`${t}_amount`] = (net * conv * rates[t]) / 100; // tax is always computed in INR
    }
    it.cess_non_advol_rate = charge ? it.cess_non_advol_rate || 0 : 0;
    it.cess_non_advol_amount = it.cess_non_advol_rate * it.qty; // INR per unit
    for (const t of GST_TAX_TYPES) totals[t] += it[`${t}_amount`];
  });

  // 3. document totals
  doc.taxes = Object.fromEntries(GST_TAX_TYPES.map((t) => [t, gstRounded(totals[t])]));
  doc.base_net_total = gstRounded(doc.items.reduce((a, it) => a + it.base_taxable_value, 0));
  doc.net_total = gstRounded(doc.items.reduce((a, it) => a + it.taxable_value, 0));
  doc.base_total_taxes_and_charges = gstRounded(GST_TAX_TYPES.reduce((a, t) => a + doc.taxes[t], 0));
  // Reverse charge: tax is paid by the recipient, so it is not part of the invoice value
  const taxInValue = doc.is_reverse_charge ? 0 : doc.base_total_taxes_and_charges;
  const cashDiscount = doc.additional_discount?.is_cash_or_non_trade_discount
    ? (doc.additional_discount.amount || 0) * (doc.is_return ? -1 : 1) : 0;
  doc.base_discount_amount = Math.abs(cashDiscount * conv);
  doc.is_cash_or_non_trade_discount = Boolean(cashDiscount);

  doc.base_grand_total = gstRounded(doc.base_net_total + taxInValue - cashDiscount * conv);
  doc.grand_total = gstRounded(doc.base_grand_total / conv);
  if (doc.disable_rounded_total) {
    doc.base_rounded_total = doc.base_grand_total;
    doc.base_rounding_adjustment = 0;
  } else {
    // ERPNext rounds the grand total to whole rupees with frappe.utils.rounded(x, 0)
    const mag = bankersRoundingLegacy(Math.abs(doc.base_grand_total), 0);
    doc.base_rounded_total = doc.base_grand_total < 0 ? -mag : mag;
    doc.base_rounding_adjustment = gstRounded(doc.base_rounded_total - doc.base_grand_total);
  }
  if (!isSalesDoc(doc)) setPurchaseItcFields(doc);
  return doc;
}

/** overrides/purchase_invoice.py set_itc_classification + get_ineligibility_reason (unless given) */
function setPurchaseItcFields(doc) {
  const goods = doc.items.some((it) => it.gst_hsn_code && !it.gst_hsn_code.startsWith(SERVICE_HSN_PREFIX) && it.qty !== 0);
  if (!doc.itc_classification) {
    if (IMPORT_GST_CATEGORIES.includes(doc.gst_category) && goods) doc.itc_classification = 'Import Of Goods';
    else if (doc.gst_category === 'Overseas' && !goods) doc.itc_classification = 'Import Of Service';
    else if (doc.is_reverse_charge) doc.itc_classification = 'ITC on Reverse Charge';
    else if (doc.gst_category === ISD_GST_CATEGORY) doc.itc_classification = 'Input Service Distributor';
    else doc.itc_classification = 'All Other ITC';
  }
  if (doc.ineligibility_reason === undefined) {
    let reason = '';
    if (doc.items.some((it) => it.is_ineligible_for_itc)) reason = 'Ineligible As Per Section 17(5)';
    if (doc.place_of_supply && !['96-Other Countries', '97-Other Territory'].includes(doc.place_of_supply)
      && doc.place_of_supply.slice(0, 2) !== doc.company_gstin.slice(0, 2)) reason = 'ITC restricted due to PoS rules';
    doc.ineligibility_reason = reason;
  }
}
