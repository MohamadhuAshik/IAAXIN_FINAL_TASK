/**
 * Bridges the canonical GST document to the field names upstream logic expects.
 * Upstream reads ERPNext documents ("Sales Invoice", customer_address, supplier_gstin...);
 * the canonical document is flatter. Everything that maps between the two lives here, so the
 * ported modules can keep upstream variable names.
 */
import { SALES_DOCTYPE_SET } from './constants/index.js';
import { getPlaceOfSupply } from './placeOfSupply.js';
import { isOverseasTransaction } from './transaction.js';

export const DOCTYPE_MAP = Object.freeze({
  sales_invoice: 'Sales Invoice',
  purchase_invoice: 'Purchase Invoice',
  delivery_note: 'Delivery Note',
  purchase_receipt: 'Purchase Receipt',
  bill_of_entry: 'Bill of Entry',
});

/** Upstream doctype name for a canonical doc_type. */
export const upstreamDoctype = (doc) => DOCTYPE_MAP[doc.doc_type];

/** True for outward (sales-side) documents. */
export const isSales = (doc) => SALES_DOCTYPE_SET.has(upstreamDoctype(doc));

/** The counter-party's GSTIN (customer for sales, supplier for purchases), or null. */
export const partyGstin = (doc) => doc.billing_address?.gstin || null;

/**
 * Compute place of supply for a canonical document using the ported upstream function.
 * Addresses are embedded in the canonical doc, so the injected lookup is a tiny in-memory map.
 *
 * @param {object} doc canonical document
 * @param {object} [opts]
 * @param {'Billing Address'|'Shipping Address'} [opts.posBasis] from org GST settings
 */
export async function resolvePlaceOfSupply(doc, { posBasis = 'Billing Address' } = {}) {
  const book = { billing: doc.billing_address, shipping: doc.shipping_address };
  const partyDetails = isSales(doc)
    ? {
      gst_category: doc.gst_category,
      company_gstin: doc.company_gstin,
      billing_address_gstin: partyGstin(doc),
      customer_address: doc.billing_address ? 'billing' : null,
      shipping_address_name: doc.shipping_address ? 'shipping' : null,
    }
    : {
      gst_category: doc.gst_category,
      company_gstin: doc.company_gstin,
      supplier_gstin: partyGstin(doc),
    };
  return getPlaceOfSupply(partyDetails, upstreamDoctype(doc), {
    posBasis,
    getAddress: async (key) => {
      const a = book[key];
      return a ? { gstin: a.gstin ?? null, gst_state_number: a.gst_state_number, gst_state: a.state, country: a.country } : null;
    },
  });
}

/** Upstream: is_overseas_doc(doc) */
export const isOverseasDoc = (doc) => isOverseasTransaction(upstreamDoctype(doc), doc.gst_category, doc.place_of_supply);

/** Upstream: is_foreign_doc(doc) */
export const isForeignDoc = (doc) => doc.gst_category === 'Overseas' && doc.place_of_supply === '96-Other Countries';

/**
 * Upstream: get_source_state_code(doc) — the state goods/services are supplied FROM.
 * (Opposite of place of supply.)
 */
export function getSourceStateCode(doc) {
  if (isSales(doc)) return doc.company_gstin.slice(0, 2);
  if (doc.gst_category === 'Overseas') return '96';
  if (doc.gst_category === 'Unregistered' && doc.billing_address) return doc.billing_address.gst_state_number;
  return (partyGstin(doc) || doc.company_gstin).slice(0, 2);
}

/** Upstream: is_inter_state_supply(doc) */
export function isInterStateSupply(doc) {
  if (doc.gst_category === 'SEZ') return true;
  if (!doc.place_of_supply) return false;
  return doc.place_of_supply.slice(0, 2) !== getSourceStateCode(doc);
}
