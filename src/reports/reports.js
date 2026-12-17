/**
 * GST reports built from gst_transactions. Ported logic where upstream's is reusable:
 *  - gst_tax_rate_wise_summary  (process_data + sort order)               -> taxRateWiseSummary
 *  - hsn_wise_summary_of_outward_supplies / inward (process_hsn_data)    -> hsnSummaryOutward / Inward
 * Registers and the e-Invoice summary are simpler listings of the same rows (column sets follow
 * upstream's reports, but they are not line-for-line ports).
 */
import { GST_TAX_RATES, SERVICE_HSN_PREFIX } from '../constants/index.js';
import { bankersRoundingLegacy } from '../util/rounding.js';
import { itemRowsFromDocuments, processInvoices, settleAmounts, prepareHsnData, HSN_BIFURCATION_FROM } from '../gstr1/books.js';
import { inwardRowsFromDocuments, processInward } from '../gstr3b/gstr3b.js';
import { validateEInvoiceApplicability } from '../einvoice/payload.js';

const flt2 = (v) => bankersRoundingLegacy(Number(v) || 0, 2);
const AMOUNTS = ['taxable_value', 'cgst_amount', 'sgst_amount', 'igst_amount', 'cess_amount'];

/** voucher types of gst_tax_rate_wise_summary */
const VOUCHER_TYPES = {
  'Sales Invoice': { docType: 'sales_invoice', rc: 0 }, 'Sales Reverse Charge': { docType: 'sales_invoice', rc: 1 },
  'Purchase Invoice': { docType: 'purchase_invoice', rc: 0 }, 'Purchase Reverse Charge': { docType: 'purchase_invoice', rc: 1 },
};

/** gst_tax_rate_wise_summary: one row per tax rate (taxable) or per treatment */
export function taxRateWiseSummary(docs, { voucherType = 'Sales Invoice', companyGstin, fromDate, toDate }) {
  const vt = VOUCHER_TYPES[voucherType];
  const rows = [];
  for (const d of docs) {
    if (d.doc_type !== vt.docType || (d.docstatus ?? 1) !== 1 || d.is_opening) continue;
    if ((companyGstin && d.company_gstin !== companyGstin) || d.posting_date < fromDate || d.posting_date > toDate) continue;
    if (d.company_gstin === (d.billing_address?.gstin || '') || Number(Boolean(d.is_reverse_charge)) !== vt.rc) continue;
    for (const it of d.items) {
      rows.push({
        taxable_value: it.base_taxable_value ?? it.taxable_value, cgst_amount: it.cgst_amount || 0, sgst_amount: it.sgst_amount || 0,
        igst_amount: it.igst_amount || 0, cess_amount: (it.cess_amount || 0) + (it.cess_non_advol_amount || 0),
        gst_treatment: it.gst_treatment, tax_rate: (it.igst_rate || 0) + (it.cgst_rate || 0) + (it.sgst_rate || 0),
      });
    }
  }
  const grouped = new Map();
  for (const inv of rows) {
    const byRate = inv.gst_treatment === 'Taxable';
    const key = byRate ? inv.tax_rate : inv.gst_treatment;
    if (!grouped.has(key)) grouped.set(key, inv);
    else for (const f of AMOUNTS) grouped.get(key)[f] += inv[f];
    grouped.get(key).description = byRate ? `${key} %` : key;
  }
  const order = [...GST_TAX_RATES, 'Zero-Rated', 'Nil-Rated', 'Exempted', 'Non-GST'];
  return [...grouped.entries()].sort((a, b) => order.indexOf(a[0]) - order.indexOf(b[0])).map(([, v]) => v);
}

/** map_uom of the HSN reports */
const mapUom = (uom, row) => {
  const u = String(uom).toUpperCase();
  if (u.includes('-')) return row?.hsn_code && row.hsn_code.startsWith(SERVICE_HSN_PREFIX) ? 'NA' : u.split('-')[0];
  return u;
};
const HSN_PRECISION = ['quantity', 'document_value', 'tax_rate', 'total_taxable_value', 'total_igst_amount', 'total_cgst_amount', 'total_sgst_amount', 'total_cess_amount'];

/** process_hsn_data */
function processHsnData(rows, hsnDescriptions) {
  const summary = prepareHsnData(rows, hsnDescriptions);
  return Object.values(summary).flatMap((h) => Object.values(h)).map((row) => ({
    ...row, uom: mapUom(row.uom, row), invoice_type: row.document_type.split('-').at(-1).trim(),
    ...Object.fromEntries(HSN_PRECISION.map((f) => [f, flt2(row[f])])),
  }));
}

/** hsn_wise_summary_of_outward_supplies */
export function hsnSummaryOutward(docs, { companyGstin, fromDate, toDate, bifurcateHsn = fromDate >= HSN_BIFURCATION_FROM, hsnDescriptions = {} }) {
  const rows = itemRowsFromDocuments(docs, { companyGstin, fromDate, toDate });
  settleAmounts(rows);
  processInvoices(rows, { bifurcateHsn });
  return processHsnData(rows, hsnDescriptions);
}

/** hsn_wise_summary_of_inward_supplies (Purchase Invoice part) */
export function hsnSummaryInward(docs, { companyGstin, fromDate, toDate, hsnDescriptions = {} }) {
  return processHsnData(processInward(inwardRowsFromDocuments(docs, { companyGstin, fromDate, toDate })), hsnDescriptions);
}

/** Invoice-level register for sales or purchases (one row per document) */
export function register(docs, { docType = 'sales_invoice', companyGstin, fromDate, toDate }) {
  return docs.filter((d) => d.doc_type === docType && (d.docstatus ?? 1) === 1 && (!companyGstin || d.company_gstin === companyGstin)
    && d.posting_date >= fromDate && d.posting_date <= toDate)
    .sort((a, b) => (a.posting_date < b.posting_date ? -1 : a.posting_date > b.posting_date ? 1 : a.name < b.name ? -1 : 1))
    .map((d) => ({
      posting_date: d.posting_date, name: d.name, bill_no: d.bill_no ?? null, party_name: d.party_name, party_gstin: d.billing_address?.gstin || null,
      gst_category: d.gst_category, place_of_supply: d.place_of_supply, is_reverse_charge: d.is_reverse_charge ? 1 : 0,
      is_return: d.is_return ? 1 : 0, is_debit_note: d.is_debit_note ? 1 : 0, itc_classification: d.itc_classification ?? null,
      taxable_value: flt2(d.items.reduce((a, it) => a + (it.base_taxable_value ?? it.taxable_value), 0)),
      igst_amount: d.taxes?.igst ?? 0, cgst_amount: d.taxes?.cgst ?? 0, sgst_amount: d.taxes?.sgst ?? 0,
      cess_amount: flt2((d.taxes?.cess ?? 0) + (d.taxes?.cess_non_advol ?? 0)),
      invoice_value: d.base_rounded_total ?? d.base_grand_total,
    }));
}

/** e-Invoice summary: every sales invoice in the period with its e-Invoice status */
export function eInvoiceSummary(docs, { companyGstin, fromDate, toDate, settings }) {
  return register(docs, { docType: 'sales_invoice', companyGstin, fromDate, toDate }).map((r) => {
    const d = docs.find((x) => x.doc_type === 'sales_invoice' && x.name === r.name);
    const applicable = validateEInvoiceApplicability({ ...d, irn: null }, settings, { throwErr: false });
    const status = d.einvoice_status || (d.irn ? 'Generated' : applicable === true ? 'Pending' : 'Not Applicable');
    return { ...r, irn: d.irn || null, einvoice_status: status, reason: applicable === true ? null : applicable };
  });
}
