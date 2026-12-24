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
import { GstValidationError } from '../errors.js';

const flt2 = (v) => bankersRoundingLegacy(Number(v) || 0, 2);
const AMOUNTS = ['taxable_value', 'cgst_amount', 'sgst_amount', 'igst_amount', 'cess_amount'];

/** Convert "YYYY-YY" (e.g. "2026-27") to { fromDate: "2026-04-01", toDate: "2027-03-31" }. */
export function fiscalYearRange(fy) {
  if (!/^\d{4}-\d{2}$/.test(fy || '')) {
    throw new GstValidationError('FISCAL_YEAR_INVALID', 'fiscal_year must be YYYY-YY, e.g. 2026-27', { field: 'fiscal_year' });
  }
  const startYear = Number(fy.slice(0, 4));
  const expectedShort = String((startYear + 1) % 100).padStart(2, '0');
  if (fy.slice(5) !== expectedShort) {
    throw new GstValidationError('FISCAL_YEAR_INVALID', `fiscal_year ${fy} is invalid`, { field: 'fiscal_year' });
  }
  return { fromDate: `${startYear}-04-01`, toDate: `${startYear + 1}-03-31` };
}

export function resolveReportBounds({ from_date: fromDate, to_date: toDate, fiscal_year: fiscalYear }, { required = true } = {}) {
  if (fiscalYear && !fromDate && !toDate) return fiscalYearRange(fiscalYear);
  if (fromDate && toDate) {
    if (toDate < fromDate) throw new GstValidationError('REPORT_DATES', 'to_date must not be before from_date');
    return { fromDate, toDate };
  }
  if (required) {
    throw new GstValidationError('REPORT_DATES', 'from_date and to_date (or fiscal_year) are required');
  }
  return { fromDate: fromDate || undefined, toDate: toDate || undefined };
}

function docFiscalYear(d) {
  if (d.fiscal_year) return d.fiscal_year;
  const date = String(d.posting_date || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return 'Unknown';
  const y = Number(date.slice(0, 4));
  const m = Number(date.slice(5, 7));
  const sy = m < 4 ? y - 1 : y;
  return `${sy}-${String((sy + 1) % 100).padStart(2, '0')}`;
}

function docTaxTotals(d) {
  const taxable = flt2((d.items || []).reduce((a, it) => a + (it.base_taxable_value ?? it.taxable_value ?? 0), 0));
  const igst = flt2(d.taxes?.igst ?? 0);
  const cgst = flt2(d.taxes?.cgst ?? 0);
  const sgst = flt2(d.taxes?.sgst ?? 0);
  const cess = flt2((d.taxes?.cess ?? 0) + (d.taxes?.cess_non_advol ?? 0));
  const totalTax = flt2(igst + cgst + sgst + cess);
  const value = flt2(d.base_rounded_total ?? d.base_grand_total ?? (taxable + totalTax));
  return { taxable, igst, cgst, sgst, cess, totalTax, value };
}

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
    if ((companyGstin && d.company_gstin !== companyGstin) || (fromDate && d.posting_date < fromDate) || (toDate && d.posting_date > toDate)) continue;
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
    && (!fromDate || d.posting_date >= fromDate) && (!toDate || d.posting_date <= toDate))
    .sort((a, b) => (a.posting_date < b.posting_date ? -1 : a.posting_date > b.posting_date ? 1 : a.name < b.name ? -1 : 1))
    .map((d) => ({
      company_gstin: d.company_gstin,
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
    const d = docs.find((x) => x.doc_type === 'sales_invoice' && x.company_gstin === r.company_gstin && x.name === r.name && x.posting_date === r.posting_date);
    const applicable = validateEInvoiceApplicability({ ...d, irn: null }, settings, { throwErr: false });
    const status = d.einvoice_status || (d.irn ? 'Generated' : applicable === true ? 'Pending' : 'Not Applicable');
    return { ...r, irn: d.irn || null, einvoice_status: status, reason: applicable === true ? null : applicable };
  });
}

function parseValidDateIso(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const dmy = s.match(/^(\d{2})\/(\d{2})\/(\d{4})/);
  if (dmy) return `${dmy[3]}-${dmy[2]}-${dmy[1]}`;
  const dt = new Date(s);
  return Number.isNaN(dt.getTime()) ? null : dt.toISOString().slice(0, 10);
}

/** E-Way Bill register (Gap #75): joins gst_transactions with gst_e_waybill_log */
export function ewayBillRegister(docs, ewbLogs = [], { companyGstin, fromDate, toDate, status: filterStatus, today = new Date() } = {}) {
  const todayIso = today instanceof Date ? today.toISOString().slice(0, 10) : String(today).slice(0, 10);
  const tomorrowDt = new Date(`${todayIso}T00:00:00Z`);
  tomorrowDt.setUTCDate(tomorrowDt.getUTCDate() + 1);
  const tomorrowIso = tomorrowDt.toISOString().slice(0, 10);
  console.log("ewbLogs", ewbLogs)
  console.log("docs", docs)
  const byEwbNo = new Map();
  const byDocName = new Map();
  for (const log of ewbLogs) {
    if (log.e_waybill_number) byEwbNo.set(String(log.e_waybill_number), log);
    if (log.reference_name) byDocName.set(log.reference_name, log);
  }

  const eligibleTypes = new Set(['sales_invoice', 'purchase_invoice', 'delivery_note']);
  const items = [];

  for (const d of docs) {
    if (!eligibleTypes.has(d.doc_type) || (d.docstatus ?? 1) !== 1 || d.is_opening) continue;
    if (companyGstin && d.company_gstin !== companyGstin) continue;
    if (fromDate && d.posting_date < fromDate) continue;
    if (toDate && d.posting_date > toDate) continue;

    const log = (d.ewaybill && byEwbNo.get(String(d.ewaybill))) || byDocName.get(d.name) || null;
    const ewbNo = d.ewaybill || log?.e_waybill_number || null;
    if (!ewbNo && !d.e_waybill_status) continue;

    const validIso = parseValidDateIso(log?.valid_upto || d.valid_upto);
    let computedStatus = d.e_waybill_status || 'Generated';
    if (log?.is_cancelled || computedStatus === 'Cancelled') {
      computedStatus = 'Cancelled';
    } else if (ewbNo && validIso) {
      if (validIso < todayIso) computedStatus = 'Expired';
      else if (validIso <= tomorrowIso) computedStatus = 'Expiring Soon';
      else computedStatus = 'Active';
    } else if (ewbNo && computedStatus === 'Generated') {
      computedStatus = 'Active';
    }

    const totals = docTaxTotals(d);
    items.push({
      company_gstin: d.company_gstin,
      doc_type: d.doc_type,
      name: d.name,
      posting_date: d.posting_date,
      fiscal_year: docFiscalYear(d),
      party_name: d.party_name || null,
      party_gstin: d.billing_address?.gstin || null,
      place_of_supply: d.place_of_supply || null,
      e_waybill_number: ewbNo,
      e_waybill_date: log?.e_waybill_date || d.e_waybill_date || d.posting_date,
      valid_upto: log?.valid_upto || d.valid_upto || null,
      with_irn: Boolean(log?.with_irn || d.irn),
      transporter_name: d.transport?.transporter_name || log?.transporter_name || null,
      transporter_id: d.transport?.transporter_id || log?.transporter_id || null,
      vehicle_no: d.transport?.vehicle_no || log?.vehicle_no || null,
      distance: d.transport?.distance ?? log?.distance ?? null,
      taxable_value: totals.taxable,
      total_tax: totals.totalTax,
      invoice_value: totals.value,
      status: computedStatus,
    });
  }

  items.sort((a, b) => (a.posting_date < b.posting_date ? -1 : a.posting_date > b.posting_date ? 1 : (a.name < b.name ? -1 : 1)));
  const filtered = filterStatus ? items.filter((r) => r.status === filterStatus) : items;

  const summary = {
    total: filtered.length,
    active: filtered.filter((r) => r.status === 'Active').length,
    expiring_soon: filtered.filter((r) => r.status === 'Expiring Soon').length,
    expired: filtered.filter((r) => r.status === 'Expired').length,
    cancelled: filtered.filter((r) => r.status === 'Cancelled').length,
    pending_or_failed: filtered.filter((r) => r.status === 'Pending' || r.status === 'Failed' || r.status === 'Auto-Retry').length,
    total_invoice_value: flt2(filtered.reduce((s, r) => s + (r.invoice_value || 0), 0)),
  };

  return { summary, items: filtered };
}

function emptyRollupBucket() {
  return {
    sales_count: 0,
    sales_taxable: 0,
    output_igst: 0,
    output_cgst: 0,
    output_sgst: 0,
    output_cess: 0,
    output_total_tax: 0,
    purchase_count: 0,
    purchase_taxable: 0,
    itc_igst: 0,
    itc_cgst: 0,
    itc_sgst: 0,
    itc_cess: 0,
    itc_total_tax: 0,
    net_tax: 0,
  };
}

function accumulateDoc(bucket, d) {
  const t = docTaxTotals(d);
  const sign = d.is_return ? -1 : 1;
  if (d.doc_type === 'sales_invoice') {
    bucket.sales_count += 1;
    bucket.sales_taxable = flt2(bucket.sales_taxable + sign * t.taxable);
    bucket.output_igst = flt2(bucket.output_igst + sign * t.igst);
    bucket.output_cgst = flt2(bucket.output_cgst + sign * t.cgst);
    bucket.output_sgst = flt2(bucket.output_sgst + sign * t.sgst);
    bucket.output_cess = flt2(bucket.output_cess + sign * t.cess);
    bucket.output_total_tax = flt2(bucket.output_total_tax + sign * t.totalTax);
  } else if (d.doc_type === 'purchase_invoice' || d.doc_type === 'bill_of_entry') {
    bucket.purchase_count += 1;
    bucket.purchase_taxable = flt2(bucket.purchase_taxable + sign * t.taxable);
    bucket.itc_igst = flt2(bucket.itc_igst + sign * t.igst);
    bucket.itc_cgst = flt2(bucket.itc_cgst + sign * t.cgst);
    bucket.itc_sgst = flt2(bucket.itc_sgst + sign * t.sgst);
    bucket.itc_cess = flt2(bucket.itc_cess + sign * t.cess);
    bucket.itc_total_tax = flt2(bucket.itc_total_tax + sign * t.totalTax);
  }
  bucket.net_tax = flt2(bucket.output_total_tax - bucket.itc_total_tax);
}

/** GSTIN-wise roll-up across all registered GSTINs / branches (Gap #78) */
export function gstinWiseSummary(docs, { gstinRegistry = [], companyGstin, fromDate, toDate } = {}) {
  const regMap = new Map(gstinRegistry.map((r) => [r.gstin, r]));
  const buckets = new Map();

  for (const reg of gstinRegistry) {
    if (companyGstin && reg.gstin !== companyGstin) continue;
    buckets.set(reg.gstin, {
      gstin: reg.gstin,
      branch_name: reg.branch_name || null,
      state: reg.state || null,
      filing_frequency: reg.filing_frequency || 'Monthly',
      ...emptyRollupBucket(),
    });
  }

  for (const d of docs) {
    if ((d.docstatus ?? 1) !== 1 || d.is_opening) continue;
    if (companyGstin && d.company_gstin !== companyGstin) continue;
    if (fromDate && d.posting_date < fromDate) continue;
    if (toDate && d.posting_date > toDate) continue;
    if (!['sales_invoice', 'purchase_invoice', 'bill_of_entry'].includes(d.doc_type)) continue;

    if (!buckets.has(d.company_gstin)) {
      const reg = regMap.get(d.company_gstin);
      buckets.set(d.company_gstin, {
        gstin: d.company_gstin,
        branch_name: reg?.branch_name || null,
        state: reg?.state || null,
        filing_frequency: reg?.filing_frequency || 'Monthly',
        ...emptyRollupBucket(),
      });
    }
    accumulateDoc(buckets.get(d.company_gstin), d);
  }

  const items = [...buckets.values()].sort((a, b) => (a.gstin < b.gstin ? -1 : a.gstin > b.gstin ? 1 : 0));
  const totals = emptyRollupBucket();
  for (const row of items) {
    for (const k of Object.keys(totals)) totals[k] = flt2(totals[k] + row[k]);
  }
  return { from_date: fromDate || null, to_date: toDate || null, totals, items };
}

/** Year-wise (and optional monthly) roll-up across FYs (Gap #78) */
export function yearWiseSummary(docs, { companyGstin, fiscalYear, fromDate, toDate, groupBy = 'year' } = {}) {
  const buckets = new Map();
  const mode = groupBy === 'month' ? 'month' : 'year';

  for (const d of docs) {
    if ((d.docstatus ?? 1) !== 1 || d.is_opening) continue;
    if (companyGstin && d.company_gstin !== companyGstin) continue;
    const fy = docFiscalYear(d);
    if (fiscalYear && fy !== fiscalYear) continue;
    if (fromDate && d.posting_date < fromDate) continue;
    if (toDate && d.posting_date > toDate) continue;
    if (!['sales_invoice', 'purchase_invoice', 'bill_of_entry'].includes(d.doc_type)) continue;

    const ym = String(d.posting_date || '').slice(0, 7);
    const periodMMYYYY = /^\d{4}-\d{2}$/.test(ym) ? `${ym.slice(5, 7)}${ym.slice(0, 4)}` : 'Unknown';
    const key = mode === 'month' ? `${fy}|${ym}` : fy;

    if (!buckets.has(key)) {
      buckets.set(key, {
        fiscal_year: fy,
        ...(mode === 'month' ? { month: ym, period: periodMMYYYY } : {}),
        gstins: new Set(),
        ...emptyRollupBucket(),
      });
    }
    const row = buckets.get(key);
    row.gstins.add(d.company_gstin);
    accumulateDoc(row, d);
  }

  const items = [...buckets.entries()]
    .sort(([ka], [kb]) => (ka < kb ? -1 : ka > kb ? 1 : 0))
    .map(([, row]) => {
      const { gstins, ...rest } = row;
      return { ...rest, active_gstins: gstins.size };
    });

  const totals = emptyRollupBucket();
  for (const row of items) {
    for (const k of Object.keys(totals)) totals[k] = flt2(totals[k] + row[k]);
  }
  return { group_by: mode, fiscal_year: fiscalYear || null, company_gstin: companyGstin || null, totals, items };
}
function docEligibleItcTax(d) {
  const items = Array.isArray(d.items) ? d.items : [];
  if (!items.length) return docTaxTotals(d).totalTax;
  let sum = 0;
  for (const it of items) {
    if (it.is_ineligible_for_itc) continue;
    sum += (it.igst_amount || 0) + (it.cgst_amount || 0) + (it.sgst_amount || 0)
      + (it.cess_amount || 0) + (it.cess_non_advol_amount || 0);
  }
  return flt2(sum);
}

/**
 * Monthly GST Liability Summary (#70 & Gap #6):
 * Running monthly liability tracker per GSTIN & period (MMYYYY) combining:
 *   - Output Tax (sales) + RCM Cash Liability (reverse-charge purchases)
 *   - Eligible Purchase ITC (excluding Section 17(5) ineligible items)
 *   - Paid PMT-06 Challans (`gst_challans`) & GSTR-3B filing status (`gst_return_log`)
 */
export function monthlyLiabilitySummary(
  docs,
  { gstinRegistry = [], returns = [], challans = [], companyGstin, fiscalYear, fromDate, toDate } = {},
) {
  const regMap = new Map(gstinRegistry.map((r) => [r.gstin, r]));
  const ret3bMap = new Map();
  for (const ret of returns) {
    if (ret.return_type !== 'GSTR3B') continue;
    ret3bMap.set(`${ret.gstin}|${ret.period}`, ret);
  }

  const paidByPeriod = new Map();
  for (const c of challans) {
    if (c.status !== 'Paid' || !c.period) continue;
    if (companyGstin && c.gstin !== companyGstin) continue;
    const k = `${c.gstin}|${c.period}`;
    paidByPeriod.set(k, flt2((paidByPeriod.get(k) || 0) + (c.total_amount || 0)));
  }

  const buckets = new Map();
  const ensureBucket = (gstin, ym, fy) => {
    const period = `${ym.slice(5, 7)}${ym.slice(0, 4)}`;
    const k = `${gstin}|${ym}`;
    if (!buckets.has(k)) {
      const reg = regMap.get(gstin);
      const r3 = ret3bMap.get(`${gstin}|${period}`);
      const r3Status = !r3
        ? 'Not Started'
        : ((String(r3.filing_status || '').toLowerCase() === 'filed' || Boolean(r3.ack_num)) ? 'Filed' : 'Generated');
      buckets.set(k, {
        gstin,
        branch_name: reg?.branch_name || null,
        state: reg?.state || null,
        month: ym,
        period,
        fiscal_year: fy,
        output_igst: 0,
        output_cgst: 0,
        output_sgst: 0,
        output_cess: 0,
        output_tax: 0,
        rcm_liability: 0,
        gross_liability: 0,
        eligible_itc: 0,
        net_tax_payable: 0,
        challan_paid: paidByPeriod.get(`${gstin}|${period}`) || 0,
        balance_due: 0,
        gstr3b_status: r3Status,
        gstr3b_ack_num: r3?.ack_num || null,
      });
    }
    return buckets.get(k);
  };

  for (const d of docs) {
    if ((d.docstatus ?? 1) !== 1 || d.is_opening) continue;
    if (companyGstin && d.company_gstin !== companyGstin) continue;
    const fy = docFiscalYear(d);
    if (fiscalYear && fy !== fiscalYear) continue;
    if (fromDate && d.posting_date < fromDate) continue;
    if (toDate && d.posting_date > toDate) continue;
    if (!['sales_invoice', 'purchase_invoice', 'bill_of_entry'].includes(d.doc_type)) continue;

    const ym = String(d.posting_date || '').slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(ym)) continue;

    const row = ensureBucket(d.company_gstin, ym, fy);
    const t = docTaxTotals(d);
    const sign = d.is_return ? -1 : 1;

    if (d.doc_type === 'sales_invoice') {
      row.output_igst = flt2(row.output_igst + sign * t.igst);
      row.output_cgst = flt2(row.output_cgst + sign * t.cgst);
      row.output_sgst = flt2(row.output_sgst + sign * t.sgst);
      row.output_cess = flt2(row.output_cess + sign * t.cess);
      row.output_tax = flt2(row.output_tax + sign * t.totalTax);
    } else if (d.doc_type === 'purchase_invoice' || d.doc_type === 'bill_of_entry') {
      if (d.is_reverse_charge) {
        row.rcm_liability = flt2(row.rcm_liability + sign * t.totalTax);
      }
      row.eligible_itc = flt2(row.eligible_itc + sign * docEligibleItcTax(d));
    }

    row.gross_liability = flt2(row.output_tax + row.rcm_liability);
    row.net_tax_payable = flt2(Math.max(0, row.output_tax - row.eligible_itc) + Math.max(0, row.rcm_liability));
    row.balance_due = flt2(Math.max(0, row.net_tax_payable - row.challan_paid));
  }

  const items = [...buckets.values()].sort((a, b) =>
    a.month !== b.month ? (a.month < b.month ? 1 : -1) : (a.gstin < b.gstin ? -1 : a.gstin > b.gstin ? 1 : 0),
  );

  const totals = {
    output_tax: flt2(items.reduce((s, r) => s + r.output_tax, 0)),
    rcm_liability: flt2(items.reduce((s, r) => s + r.rcm_liability, 0)),
    gross_liability: flt2(items.reduce((s, r) => s + r.gross_liability, 0)),
    eligible_itc: flt2(items.reduce((s, r) => s + r.eligible_itc, 0)),
    net_tax_payable: flt2(items.reduce((s, r) => s + r.net_tax_payable, 0)),
    challan_paid: flt2(items.reduce((s, r) => s + r.challan_paid, 0)),
    balance_due: flt2(items.reduce((s, r) => s + r.balance_due, 0)),
  };

  return { fiscal_year: fiscalYear || null, company_gstin: companyGstin || null, totals, items };
}

/**
 * Input Tax Credit (ITC) Summary Report (#71):
 * Breaks down Total Purchase Tax vs Eligible ITC vs Blocked 17(5) Ineligible ITC vs Deferred ITC,
 * classified by ITC category & month, plus GSTR-2B reconciliation match coverage.
 */
export function itcSummaryReport(
  docs,
  { gstinRegistry = [], inwardSupplies = [], companyGstin, fiscalYear, fromDate, toDate } = {},
) {
  const regMap = new Map(gstinRegistry.map((r) => [r.gstin, r]));
  const buckets = new Map();
  const byClass = new Map();

  for (const d of docs) {
    if ((d.docstatus ?? 1) !== 1 || d.is_opening) continue;
    if (companyGstin && d.company_gstin !== companyGstin) continue;
    const fy = docFiscalYear(d);
    if (fiscalYear && fy !== fiscalYear) continue;
    if (fromDate && d.posting_date < fromDate) continue;
    if (toDate && d.posting_date > toDate) continue;
    if (!['purchase_invoice', 'bill_of_entry'].includes(d.doc_type)) continue;

    const ym = String(d.posting_date || '').slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(ym)) continue;
    const period = `${ym.slice(5, 7)}${ym.slice(0, 4)}`;
    const k = `${d.company_gstin}|${ym}`;
    const reg = regMap.get(d.company_gstin);

    if (!buckets.has(k)) {
      buckets.set(k, {
        gstin: d.company_gstin,
        branch_name: reg?.branch_name || null,
        month: ym,
        period,
        fiscal_year: fy,
        doc_count: 0,
        taxable_value: 0,
        total_purchase_tax: 0,
        eligible_itc: 0,
        ineligible_itc: 0,
        deferred_itc: 0,
        rcm_itc: 0,
        import_itc: 0,
      });
    }

    const row = buckets.get(k);
    const t = docTaxTotals(d);
    const sign = d.is_return ? -1 : 1;
    const eligible = docEligibleItcTax(d);
    const ineligible = flt2(Math.max(0, t.totalTax - eligible));
    const isDeferred = d.itc_claim_period === 'Deferred';
    const cls = d.itc_classification || (d.doc_type === 'bill_of_entry' ? 'Import Of Goods' : 'All Other ITC');

    row.doc_count += 1;
    row.taxable_value = flt2(row.taxable_value + sign * t.taxable);
    row.total_purchase_tax = flt2(row.total_purchase_tax + sign * t.totalTax);
    row.eligible_itc = flt2(row.eligible_itc + sign * eligible);
    row.ineligible_itc = flt2(row.ineligible_itc + sign * ineligible);
    if (isDeferred) row.deferred_itc = flt2(row.deferred_itc + sign * eligible);
    if (d.is_reverse_charge) row.rcm_itc = flt2(row.rcm_itc + sign * eligible);
    if (d.doc_type === 'bill_of_entry' || cls === 'Import Of Goods') row.import_itc = flt2(row.import_itc + sign * eligible);

    if (!byClass.has(cls)) {
      byClass.set(cls, { classification: cls, doc_count: 0, total_tax: 0, eligible_itc: 0, ineligible_itc: 0 });
    }
    const cRow = byClass.get(cls);
    cRow.doc_count += 1;
    cRow.total_tax = flt2(cRow.total_tax + sign * t.totalTax);
    cRow.eligible_itc = flt2(cRow.eligible_itc + sign * eligible);
    cRow.ineligible_itc = flt2(cRow.ineligible_itc + sign * ineligible);
  }

  let matched2bCount = 0;
  let only2bCount = 0;
  let matched2bTax = 0;
  let only2bTax = 0;
  for (const s of inwardSupplies) {
    if (companyGstin && s.company_gstin !== companyGstin) continue;
    const tax = flt2((s.igst || 0) + (s.cgst || 0) + (s.sgst || 0) + (s.cess || 0));
    if (s.link_name || ['Exact Match', 'Suggested Match', 'Manual Match', 'Match Found', 'Reconciled'].includes(s.match_status)) {
      matched2bCount += 1;
      matched2bTax = flt2(matched2bTax + tax);
    } else {
      only2bCount += 1;
      only2bTax = flt2(only2bTax + tax);
    }
  }

  const items = [...buckets.values()].sort((a, b) =>
    a.month !== b.month ? (a.month < b.month ? 1 : -1) : (a.gstin < b.gstin ? -1 : a.gstin > b.gstin ? 1 : 0),
  );
  const byClassification = [...byClass.values()].sort((a, b) => b.eligible_itc - a.eligible_itc);

  const summary = {
    doc_count: items.reduce((s, r) => s + r.doc_count, 0),
    taxable_value: flt2(items.reduce((s, r) => s + r.taxable_value, 0)),
    total_purchase_tax: flt2(items.reduce((s, r) => s + r.total_purchase_tax, 0)),
    eligible_itc: flt2(items.reduce((s, r) => s + r.eligible_itc, 0)),
    ineligible_itc: flt2(items.reduce((s, r) => s + r.ineligible_itc, 0)),
    deferred_itc: flt2(items.reduce((s, r) => s + r.deferred_itc, 0)),
    rcm_itc: flt2(items.reduce((s, r) => s + r.rcm_itc, 0)),
    import_itc: flt2(items.reduce((s, r) => s + r.import_itc, 0)),
    matched_in_2b_count: matched2bCount,
    only_in_2b_count: only2bCount,
    matched_in_2b_tax: matched2bTax,
    only_in_2b_tax: only2bTax,
  };

  return { fiscal_year: fiscalYear || null, company_gstin: companyGstin || null, summary, by_classification: byClassification, items };
}

/**
 * GST Payable vs Paid Report (#72):
 * Reconciles Gross Tax Payable (Output + RCM) against ITC Credit Offset + Cash Paid via PMT-06 Challans.
 */
export function payableVsPaidReport(
  docs,
  { gstinRegistry = [], returns = [], challans = [], companyGstin, fiscalYear, fromDate, toDate } = {},
) {
  const base = monthlyLiabilitySummary(docs, { gstinRegistry, returns, challans, companyGstin, fiscalYear, fromDate, toDate });
  const pendingCpinByKey = new Map();
  const paidCountByKey = new Map();

  for (const c of challans) {
    if (!c.period) continue;
    if (companyGstin && c.gstin !== companyGstin) continue;
    const k = `${c.gstin}|${c.period}`;
    if (c.status === 'Paid') paidCountByKey.set(k, (paidCountByKey.get(k) || 0) + 1);
    else if (c.status === 'Generated') pendingCpinByKey.set(k, flt2((pendingCpinByKey.get(k) || 0) + (c.total_amount || 0)));
  }

  const items = base.items.map((r) => {
    const k = `${r.gstin}|${r.period}`;
    const paidViaItc = flt2(Math.min(Math.max(0, r.output_tax), Math.max(0, r.eligible_itc)));
    const totalSettled = flt2(paidViaItc + r.challan_paid);
    const balanceDue = flt2(Math.max(0, r.gross_liability - totalSettled));
    const paymentStatus = balanceDue <= 0.01 ? 'Settled' : (r.challan_paid > 0 || paidViaItc > 0 ? 'Partially Paid' : 'Unpaid');
    return {
      gstin: r.gstin,
      branch_name: r.branch_name,
      month: r.month,
      period: r.period,
      fiscal_year: r.fiscal_year,
      output_tax: r.output_tax,
      rcm_liability: r.rcm_liability,
      gross_payable: r.gross_liability,
      paid_via_itc: paidViaItc,
      cash_payable: r.net_tax_payable,
      cash_paid_challans: r.challan_paid,
      paid_challan_count: paidCountByKey.get(k) || 0,
      pending_cpin_amount: pendingCpinByKey.get(k) || 0,
      total_settled: totalSettled,
      balance_due: balanceDue,
      payment_status: paymentStatus,
      gstr3b_status: r.gstr3b_status,
    };
  });

  const totals = {
    gross_payable: flt2(items.reduce((s, r) => s + r.gross_payable, 0)),
    paid_via_itc: flt2(items.reduce((s, r) => s + r.paid_via_itc, 0)),
    cash_payable: flt2(items.reduce((s, r) => s + r.cash_payable, 0)),
    cash_paid_challans: flt2(items.reduce((s, r) => s + r.cash_paid_challans, 0)),
    pending_cpin_amount: flt2(items.reduce((s, r) => s + r.pending_cpin_amount, 0)),
    total_settled: flt2(items.reduce((s, r) => s + r.total_settled, 0)),
    balance_due: flt2(items.reduce((s, r) => s + r.balance_due, 0)),
    settled_periods: items.filter((r) => r.payment_status === 'Settled').length,
    unpaid_or_partial_periods: items.filter((r) => r.payment_status !== 'Settled').length,
  };

  return { source: 'books_and_challans', fiscal_year: fiscalYear || null, company_gstin: companyGstin || null, totals, items };
}

/**
 * Return Filing & Compliance Status Report (#77 & Compliance Dashboard #27):
 * Unified health scorecard (Green/Amber/Red) across Calendar, Notices, Approvals, Challans, Duplicates, and Alerts.
 */
export function complianceStatusReport({
  gstinRegistry = [],
  calendar = { summary: { total: 0, pending: 0, overdue: 0, filed: 0 }, items: [] },
  notices = { summary: { total: 0, open: 0, in_progress: 0, overdue: 0, total_demand: 0 }, items: [] },
  approvals = { summary: { total: 0, pending_approval: 0, action_required: 0, completed: 0, rejected: 0 }, items: [] },
  challans = { summary: { total: 0, generated: 0, paid: 0, expired: 0, total_paid_amount: 0, total_pending_amount: 0 }, items: [] },
  notifications = { summary: { total: 0, unread: 0, critical_unread: 0 } },
  duplicates = { summary: { flagged_pairs: 0, itc_at_risk: 0 } },
  returns = [],
  companyGstin,
} = {}) {
  const calItems = companyGstin ? (calendar.items || []).filter((i) => i.gstin === companyGstin) : (calendar.items || []);
  const noticeItems = companyGstin ? (notices.items || []).filter((i) => i.gstin === companyGstin) : (notices.items || []);
  const approvalItems = companyGstin ? (approvals.items || []).filter((i) => i.gstin === companyGstin) : (approvals.items || []);
  const challanItems = companyGstin ? (challans.items || []).filter((i) => i.gstin === companyGstin) : (challans.items || []);
  const retItems = companyGstin ? returns.filter((r) => r.gstin === companyGstin) : returns;

  const calSummary = {
    total: calItems.length,
    filed: calItems.filter((i) => i.status === 'Filed').length,
    pending: calItems.filter((i) => i.status === 'Pending').length,
    overdue: calItems.filter((i) => i.status === 'Overdue').length,
  };
  const noticeSummary = {
    total: noticeItems.length,
    open: noticeItems.filter((n) => n.status === 'Open' || n.status === 'In Progress').length,
    overdue: noticeItems.filter((n) => n.is_overdue).length,
    total_demand: flt2(noticeItems.reduce((s, n) => s + (n.demand_amount || 0), 0)),
  };
  const approvalSummary = {
    total: approvalItems.length,
    pending_approval: approvalItems.filter((a) => a.status === 'Pending').length,
    action_required: approvalItems.filter((a) => a.status === 'OtpRequired' || a.status === 'EvcRequired').length,
    completed: approvalItems.filter((a) => a.status === 'Completed').length,
    rejected: approvalItems.filter((a) => a.status === 'Rejected').length,
  };
  const challanSummary = {
    total: challanItems.length,
    generated: challanItems.filter((c) => c.status === 'Generated').length,
    paid: challanItems.filter((c) => c.status === 'Paid').length,
    expired: challanItems.filter((c) => c.status === 'Expired').length,
    total_pending_amount: flt2(challanItems.filter((c) => c.status === 'Generated').reduce((s, c) => s + (c.total_amount || 0), 0)),
    total_paid_amount: flt2(challanItems.filter((c) => c.status === 'Paid').reduce((s, c) => s + (c.total_amount || 0), 0)),
  };
  const returnsFiled = retItems.filter((r) => String(r.filing_status || '').toLowerCase() === 'filed' || Boolean(r.ack_num)).length;

  const calByGstin = new Map();
  for (const r of calItems) {
    if (!calByGstin.has(r.gstin)) calByGstin.set(r.gstin, []);
    calByGstin.get(r.gstin).push(r);
  }
  const allGstins = new Set([
    ...gstinRegistry.map((g) => g.gstin),
    ...calItems.map((i) => i.gstin),
    ...noticeItems.map((i) => i.gstin),
  ]);

  const gstinRows = [];
  for (const g of allGstins) {
    if (companyGstin && g !== companyGstin) continue;
    const reg = gstinRegistry.find((x) => x.gstin === g);
    const gCal = calByGstin.get(g) || [];
    const gNot = noticeItems.filter((n) => n.gstin === g);
    const gApp = approvalItems.filter((a) => a.gstin === g).sort((a, b) => (a.period < b.period ? 1 : -1));
    const gChal = challanItems.filter((c) => c.gstin === g);
    const gRetFiled = retItems.filter((r) => r.gstin === g && (String(r.filing_status || '').toLowerCase() === 'filed' || Boolean(r.ack_num))).length;

    const overdue = gCal.filter((i) => i.status === 'Overdue').length;
    const pending = gCal.filter((i) => i.status === 'Pending').length;
    const filed = gCal.filter((i) => i.status === 'Filed').length;
    const openNotices = gNot.filter((n) => n.status === 'Open' || n.status === 'In Progress').length;
    const overdueNotices = gNot.filter((n) => n.is_overdue).length;
    const unpaidChallans = gChal.filter((c) => c.status === 'Generated').length;

    const health = (overdue > 0 || overdueNotices > 0)
      ? 'Red'
      : (pending > 0 || openNotices > 0 || unpaidChallans > 0 || gApp[0]?.status === 'Pending' || gApp[0]?.status === 'OtpRequired' || gApp[0]?.status === 'EvcRequired')
        ? 'Amber'
        : 'Green';

    gstinRows.push({
      gstin: g,
      branch_name: reg?.branch_name || null,
      state: reg?.state || null,
      filing_frequency: reg?.filing_frequency || 'Monthly',
      calendar_filed: filed,
      calendar_pending: pending,
      calendar_overdue: overdue,
      open_notices: openNotices,
      overdue_notices: overdueNotices,
      demand_amount: flt2(gNot.reduce((s, n) => s + (n.demand_amount || 0), 0)),
      latest_month_end_status: gApp[0]?.status || 'Not Started',
      latest_month_end_period: gApp[0]?.period || null,
      unpaid_challans: unpaidChallans,
      returns_filed: gRetFiled,
      health,
    });
  }
  gstinRows.sort((a, b) => (a.gstin < b.gstin ? -1 : a.gstin > b.gstin ? 1 : 0));

  const overallHealth = (calSummary.overdue > 0 || noticeSummary.overdue > 0)
    ? 'Red'
    : (calSummary.pending > 0 || noticeSummary.open > 0 || approvalSummary.pending_approval > 0
      || approvalSummary.action_required > 0 || challanSummary.generated > 0 || (duplicates.summary?.flagged_pairs || 0) > 0)
      ? 'Amber'
      : 'Green';

  const upcomingDeadlines = calItems
    .filter((i) => i.status === 'Overdue' || i.status === 'Pending')
    .sort((a, b) => (a.due_date < b.due_date ? -1 : a.due_date > b.due_date ? 1 : 0))
    .slice(0, 8);

  return {
    health: overallHealth,
    summary: {
      gstins_count: gstinRows.length,
      calendar: calSummary,
      notices: noticeSummary,
      approvals: approvalSummary,
      challans: challanSummary,
      duplicates: duplicates.summary || { flagged_pairs: 0, itc_at_risk: 0 },
      notifications: notifications.summary || { total: 0, unread: 0, critical_unread: 0 },
      returns_filed: returnsFiled,
    },
    gstins: gstinRows,
    upcoming_deadlines: upcomingDeadlines,
  };
}
