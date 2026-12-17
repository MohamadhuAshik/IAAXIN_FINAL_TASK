/**
 * Place of Supply. Port of get_place_of_supply() and get_overseas_place_of_supply()
 * from gst_india/utils/__init__.py.
 *
 * WHAT CHANGED VS UPSTREAM
 * Upstream reads the Address doctype and Accounts Settings from the Frappe DB inside
 * the function. Here both are INJECTED so the function stays testable and the
 * MongoDB access lives in your repository layer:
 *
 *   const pos = await getPlaceOfSupply(partyDetails, 'Sales Invoice', {
 *     posBasis: settings.determineAddressTaxCategoryFrom, // 'Billing Address' | 'Shipping Address'
 *     getAddress: (id) => db.collection('addresses').findOne(
 *       { _id: id }, { projection: { gstin: 1, gst_state_number: 1, gst_state: 1, country: 1 } }),
 *   });
 *
 * Field names on `partyDetails` are kept as upstream snake_case on purpose, so
 * documents ported from ERPNext-shaped data work unchanged.
 *
 * Returns a string like "33-Tamil Nadu", "96-Other Countries", or undefined.
 */
import {
  SALES_DOCTYPE_SET, CUSTOM_ADDRESS_FIELDS_DOCTYPES,
} from './constants/index.js';
import { getState } from './gstin.js';

const OTHER_COUNTRIES = '96-Other Countries';

/**
 * Upstream: get_overseas_place_of_supply(party_details)
 * Export = goods shipped outside India. If shipped to an Indian address, PoS is that state.
 */
export async function getOverseasPlaceOfSupply(partyDetails, { getAddress }) {
  // Payment Entry has no shipping address field
  if (!partyDetails.shipping_address_name) return OTHER_COUNTRIES;

  const ship = (await getAddress(partyDetails.shipping_address_name)) ?? {};
  if (ship.country === 'India' && ship.gst_state_number) {
    return `${ship.gst_state_number}-${ship.gst_state}`;
  }
  return OTHER_COUNTRIES;
}

/**
 * Upstream: get_place_of_supply(party_details, doctype)
 *
 * @param {object} partyDetails  document or plain object with party/GSTIN/address fields
 * @param {string} doctype       upstream doctype name, e.g. 'Sales Invoice', 'Purchase Invoice'
 * @param {object} deps
 * @param {(id:string)=>Promise<object|null>} deps.getAddress  address lookup (MongoDB)
 * @param {'Billing Address'|'Shipping Address'} [deps.posBasis='Billing Address']
 *        replaces Accounts Settings.determine_address_tax_category_from
 */
export async function getPlaceOfSupply(partyDetails, doctype, { getAddress, posBasis = 'Billing Address' }) {
  let posGstin;

  // fallback to company GSTIN for sales or supplier GSTIN for purchases
  // (in retail scenarios, customer / company GSTIN may not be set)
  if (SALES_DOCTYPE_SET.has(doctype) || doctype === 'Payment Entry') {
    // for exports, Place of Supply is set using GST category in absence of GSTIN
    if (partyDetails.gst_category === 'Overseas') {
      return getOverseasPlaceOfSupply(partyDetails, { getAddress });
    }

    let customerAddress = partyDetails.customer_address;
    let shippingGstin = null;
    if (doctype !== 'Payment Entry' && posBasis === 'Shipping Address' && partyDetails.shipping_address_name) {
      customerAddress = partyDetails.shipping_address_name;
      shippingGstin = (await getAddress(customerAddress))?.gstin ?? null;
    }

    const customerGstin = shippingGstin || partyDetails.billing_address_gstin;

    // for unregistered: take state from the customer's address
    if (!customerGstin && customerAddress) {
      const addr = (await getAddress(customerAddress)) ?? {};
      if (addr.gst_state_number && addr.gst_state) return `${addr.gst_state_number}-${addr.gst_state}`;
    }

    // for registered
    posGstin = customerGstin || partyDetails.company_gstin;
  } else if (CUSTOM_ADDRESS_FIELDS_DOCTYPES.includes(doctype)) {
    // Place of supply for goods is where the movement terminates (s.10(1)(a)), so read it
    // off the Bill To address whenever that party has no GSTIN to derive it from.
    if (!partyDetails.bill_to_gstin && partyDetails.bill_to_address) {
      const addr = (await getAddress(partyDetails.bill_to_address)) ?? {};
      if (addr.gst_state_number && addr.gst_state) return `${addr.gst_state_number}-${addr.gst_state}`;
    }
    posGstin = partyDetails.bill_to_gstin || partyDetails.bill_from_gstin;
  } else {
    // for purchase, subcontracting order and receipt
    posGstin = partyDetails.company_gstin || partyDetails.supplier_gstin;
  }

  if (!posGstin) return undefined;

  const stateCode = posGstin.slice(0, 2);
  const state = getState(stateCode);
  return state ? `${stateCode}-${state}` : undefined;
}

/**
 * Convenience used across GST logic: is this an inter-state supply (IGST) or
 * intra-state (CGST+SGST)? Compares the 2-digit code of PoS with the seller GSTIN.
 * (Upstream does this inline in several places, e.g. transaction.py.)
 */
export function isInterStateSupply(placeOfSupply, companyGstin) {
  if (!placeOfSupply || !companyGstin) return false;
  return placeOfSupply.slice(0, 2) !== companyGstin.slice(0, 2);
}
