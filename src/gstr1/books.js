/**
 * GSTR-1 from your own books (gst_transactions), without ERPNext.
 *
 * Port of:
 *  - gstr_1_data.py   GSTR1Conditions / GSTR1CategoryConditions / GSTR1Subcategory /
 *                     GSTR1Invoices.process_invoices + settle_amounts   (categorisation)
 *  - gstr_1_books_map.py BooksDataMapper.get_structured_data + process_data_for_*  (aggregation)
 *
 * The SQL query upstream runs on Sales Invoice x Sales Invoice Item is replaced by
 * itemRowsFromDocuments(), which flattens computed canonical documents into the same row shape.
 * Verified against upstream with test/gstr1-books.test.js (vectors from the real Python classes).
 */
import { Category, SubCategory, DocField, ItemField, B2BInvoiceType } from './fields.js';
import { money, sumColumn, sumMoney, split } from './sections/shared.js';
import { SERVICE_HSN_PREFIX, UOM_MAP } from '../constants/index.js';
import { getGstUom } from '../payload/transactionData.js';
import { pyFloatStr } from './sections/b2cs.js';
import { pySum } from '../util/rounding.js';
import { mapAdvances, mapDocumentIssued } from './docIssued.js';

export const HSN_BIFURCATION_FROM = '2025-05-01';
const B2C_LIMIT = [['2024-07-31', 250000], ['2099-03-31', 100000]];
export function getB2cLimit(date) {
  for (const [d, limit] of B2C_LIMIT) if (date <= d) return limit;
  return B2C_LIMIT.at(-1)[1];
}
const AMOUNT_FIELDS = ['taxable_value', 'igst_amount', 'cgst_amount', 'sgst_amount', 'total_cess_amount'];
const NIL_RATED_AMOUNTS = { 'Nil-Rated': DocField.NIL_RATED_AMOUNT, Exempted: DocField.EXEMPTED_AMOUNT, 'Non-GST': DocField.NON_GST_AMOUNT };

/** Upstream get_full_gst_uom */
export const getFullGstUom = (uom, settings = {}) => { const u = getGstUom(uom || '', settings); return `${u}-${UOM_MAP[u]}`; };

/**
 * Flatten computed sales documents into upstream's query rows (one per item).
 * Mirrors the WHERE clause: submitted only, same-GSTIN (stock transfer) excluded.
 * @param {object[]} docs computed canonical sales documents for one company GSTIN and period
 */
export function itemRowsFromDocuments(docs, { companyGstin, fromDate, toDate } = {}) {
  const rows = [];
  for (const d of docs) {
    if (d.doc_type !== 'sales_invoice' || (d.docstatus ?? 1) !== 1) continue;
    if (companyGstin && d.company_gstin !== companyGstin) continue;
    if ((d.billing_address?.gstin || '') === d.company_gstin) continue;
    if (fromDate && d.posting_date < fromDate) continue;
    if (toDate && d.posting_date > toDate) continue;
    const total = (doc) => (doc.base_rounded_total ? doc.base_rounded_total : doc.base_grand_total) || 0;
    for (const it of d.items) {
      const tax = (it.cgst_amount || 0) + (it.sgst_amount || 0) + (it.igst_amount || 0) + (it.cess_amount || 0) + (it.cess_non_advol_amount || 0);
      rows.push({
        item_code: it.item_code || it.item_name, qty: it.qty, gst_hsn_code: it.gst_hsn_code, uom: it.uom || 'Nos',
        billing_address_gstin: d.billing_address?.gstin || null, company_gstin: d.company_gstin, customer_name: d.party_name,
        invoice_no: d.name, posting_date: d.posting_date, place_of_supply: d.place_of_supply || '',
        is_reverse_charge: d.is_reverse_charge ? 1 : 0, ecommerce_gstin: d.ecommerce_gstin || '',
        is_return: d.is_return ? 1 : 0, is_debit_note: d.is_debit_note ? 1 : 0, return_against: d.return_against?.name || null,
        is_export_with_gst: d.is_export_with_gst ? 1 : 0, shipping_port_code: d.export?.port_code || null,
        shipping_bill_number: d.export?.shipping_bill_number || null, shipping_bill_date: d.export?.shipping_bill_date || null,
        gst_category: d.gst_category, gst_treatment: it.gst_treatment || 'Not Defined',
        gst_rate: (it.cgst_rate || 0) + (it.sgst_rate || 0) + (it.igst_rate || 0),
        taxable_value: it.base_taxable_value ?? it.taxable_value,
        cgst_amount: it.cgst_amount || 0, sgst_amount: it.sgst_amount || 0, igst_amount: it.igst_amount || 0,
        cess_amount: it.cess_amount || 0, cess_non_advol_amount: it.cess_non_advol_amount || 0,
        total_cess_amount: (it.cess_amount || 0) + (it.cess_non_advol_amount || 0),
        total_tax: tax, total_amount: (it.base_taxable_value ?? it.taxable_value) + tax,
        invoice_total: total(d),
        returned_invoice_total: d.return_against?.grand_total ?? 0,
      });
    }
  }
  // upstream ORDER BY posting_date DESC, name DESC, item_code DESC
  const cmp = (a, b) => (a < b ? 1 : a > b ? -1 : 0);
  return rows.sort((a, b) => cmp(a.posting_date, b.posting_date) || cmp(a.invoice_no, b.invoice_no) || cmp(a.item_code, b.item_code));
}

// ---------------- conditions (GSTR1Conditions / GSTR1CategoryConditions) ----------------
const C = {
  isNilRated: (i) => i.gst_treatment === 'Nil-Rated',
  isExempted: (i) => i.gst_treatment === 'Exempted',
  isNonGst: (i) => i.gst_treatment === 'Non-GST',
  isExport: (i) => i.place_of_supply === '96-Other Countries' && i.gst_category === 'Overseas',
  isNilRatedExemptedOrNonGst: (i) => !C.isExport(i) && (C.isNilRated(i) || C.isExempted(i) || C.isNonGst(i)),
  isCnDn: (i) => Boolean(i.is_return || i.is_debit_note),
  isEcomRcm: (i) => Boolean(i.ecommerce_gstin) && Boolean(i.is_reverse_charge),
  hasGstinAndIsNotExport: (i) => Boolean(i.billing_address_gstin) && !C.isExport(i),
  isInterState: (i) => (i.place_of_supply ? i.company_gstin.slice(0, 2) !== i.place_of_supply.slice(0, 2) : false),
  isB2clCnDn: (i) => {
    const t = i.return_against ? Math.max(Math.abs(i.invoice_total), Math.abs(i.returned_invoice_total)) : i.invoice_total;
    return Math.abs(t) > getB2cLimit(i.posting_date) && C.isInterState(i);
  },
  isB2clInv: (i) => Math.abs(i.invoice_total) > getB2cLimit(i.posting_date) && C.isInterState(i),
};
const CATEGORY_CONDITIONS = [
  [Category.ECOM_RCM, (i) => C.isEcomRcm(i), null],
  [Category.B2B, (i) => !C.isEcomRcm(i) && !C.isNilRatedExemptedOrNonGst(i) && !C.isCnDn(i) && C.hasGstinAndIsNotExport(i), setForB2bAndCdnr],
  [Category.B2CL, (i) => !C.isEcomRcm(i) && !C.isNilRatedExemptedOrNonGst(i) && !C.isCnDn(i) && !C.hasGstinAndIsNotExport(i) && !C.isExport(i) && C.isB2clInv(i), (i) => { i.invoice_sub_category = SubCategory.B2CL; }],
  [Category.EXP, (i) => !C.isEcomRcm(i) && !C.isNilRatedExemptedOrNonGst(i) && !C.isCnDn(i) && C.isExport(i), (i) => {
    if (i.is_export_with_gst) { i.invoice_sub_category = SubCategory.EXPWP; i.invoice_type = 'WPAY'; } else { i.invoice_sub_category = SubCategory.EXPWOP; i.invoice_type = 'WOPAY'; }
  }],
  [Category.B2CS, (i) => !C.isEcomRcm(i) && !C.isNilRatedExemptedOrNonGst(i) && !C.hasGstinAndIsNotExport(i) && !C.isExport(i) && !C.isB2clCnDn(i) && !C.isB2clInv(i), (i) => { i.invoice_sub_category = SubCategory.B2CS; }],
  [Category.NIL_EXEMPT, (i) => !C.isEcomRcm(i) && (C.isNilRated(i) || C.isExempted(i) || C.isNonGst(i)), (i) => {
    i.invoice_type = `${C.isInterState(i) ? 'Inter-State' : 'Intra-State'} supplies to ${C.hasGstinAndIsNotExport(i) ? 'registered' : 'unregistered'} persons`;
    i.invoice_sub_category = SubCategory.NIL_EXEMPT;
  }],
  [Category.CDNR, (i) => !C.isEcomRcm(i) && !C.isNilRatedExemptedOrNonGst(i) && C.isCnDn(i) && C.hasGstinAndIsNotExport(i), (i) => { setForB2bAndCdnr(i); i.invoice_sub_category = SubCategory.CDNR; }],
  [Category.CDNUR, (i) => !C.isEcomRcm(i) && !C.isNilRatedExemptedOrNonGst(i) && C.isCnDn(i) && !C.hasGstinAndIsNotExport(i) && (C.isExport(i) || C.isB2clCnDn(i)), (i) => {
    i.invoice_sub_category = SubCategory.CDNUR;
    i.invoice_type = C.isExport(i) ? (i.is_export_with_gst ? 'EXPWP' : 'EXPWOP') : 'B2CL';
  }],
  [Category.SUPECOM, (i) => Boolean(i.ecommerce_gstin), setForEcommerceSupplyType],
];

function setForB2bAndCdnr(i) {
  if (i.gst_category === 'Deemed Export') { i.invoice_type = B2BInvoiceType.DE; i.invoice_sub_category = SubCategory.DE; }
  else if (i.gst_category === 'SEZ') {
    if (i.is_export_with_gst) { i.invoice_type = B2BInvoiceType.SEWP; i.invoice_sub_category = SubCategory.SEZWP; }
    else { i.invoice_type = B2BInvoiceType.SEWOP; i.invoice_sub_category = SubCategory.SEZWOP; }
  } else if (i.is_reverse_charge) { i.invoice_type = B2BInvoiceType.R; i.invoice_sub_category = SubCategory.B2B_REVERSE_CHARGE; }
  else { i.invoice_type = B2BInvoiceType.R; i.invoice_sub_category = SubCategory.B2B_REGULAR; }
}
function setForEcommerceSupplyType(i) {
  i.ecommerce_supply_type = i.is_reverse_charge ? SubCategory.SUPECOM_9_5 : SubCategory.SUPECOM_52;
}

/** GSTR1Invoices.assign_categories */
function assignCategories(i) {
  if (!i.invoice_sub_category) {
    const hit = CATEGORY_CONDITIONS.find(([, cond]) => cond(i));
    if (hit) { i.invoice_category = hit[0]; hit[2]?.(i); }
  }
  if (i.ecommerce_gstin && !i.ecommerce_supply_type) setForEcommerceSupplyType(i);
}

/** GSTR1Subcategory.set_hsn_sub_category */
function setHsnSubCategory(i, bifurcate) {
  if (i.invoice_category === Category.ECOM_RCM) return;
  if (!bifurcate) i.hsn_sub_category = SubCategory.HSN;
  else if (['Unregistered', 'Overseas'].includes(i.gst_category)) i.hsn_sub_category = SubCategory.HSN_B2C;
  else i.hsn_sub_category = SubCategory.HSN_B2B;
}

/** GSTR1Invoices.settle_amounts: round per invoice+rate total, share it back over rows. Returns lost rounding. */
export function settleAmounts(invoices) {
  const byRate = new Map();
  for (const inv of invoices) {
    const k = `${inv.invoice_no}\u0000${Number(inv.gst_rate) || 0}`;
    if (!byRate.has(k)) byRate.set(k, []);
    byRate.get(k).push(inv);
  }
  const lost = Object.fromEntries(AMOUNT_FIELDS.map((f) => [f, 0]));
  for (const rows of byRate.values()) {
    for (const f of AMOUNT_FIELDS) {
      const weights = rows.map((r) => r[f] || 0);
      const raw = pySum(weights);
      const total = money(raw);
      lost[f] += raw - total;
      split(total, weights).forEach((share, idx) => { rows[idx][f] = share; });
    }
  }
  for (const inv of invoices) {
    inv.total_tax = money(pySum(AMOUNT_FIELDS.filter((f) => f !== 'taxable_value').map((f) => inv[f] || 0)));
    inv.total_amount = money((inv.taxable_value || 0) + inv.total_tax);
  }
  return lost;
}

/** GSTR1Invoices.process_invoices */
export function processInvoices(invoices, { bifurcateHsn, settings = {} } = {}) {
  for (const inv of invoices) {
    assignCategories(inv);
    setHsnSubCategory(inv, bifurcateHsn);
    if (inv.gst_hsn_code && inv.gst_hsn_code.startsWith(SERVICE_HSN_PREFIX)) { inv.uom = 'OTH-OTHERS'; inv.qty = 0; continue; }
    inv.uom = getFullGstUom(inv.uom || '', settings);
  }
}

const transactionType = (i) => (i.is_debit_note ? 'Debit Note' : i.is_return ? 'Credit Note' : 'Invoice');
const ITEM_TO_INVOICE = { [ItemField.TAXABLE_VALUE]: 'taxable_value', [ItemField.IGST]: 'igst_amount', [ItemField.CGST]: 'cgst_amount', [ItemField.SGST]: 'sgst_amount', [ItemField.CESS]: 'total_cess_amount' };
const DATA_TO_ITEM = { [DocField.TAXABLE_VALUE]: ItemField.TAXABLE_VALUE, [DocField.IGST]: ItemField.IGST, [DocField.CGST]: ItemField.CGST, [DocField.SGST]: ItemField.SGST, [DocField.CESS]: ItemField.CESS };
const DATA_TO_INVOICE = { [DocField.TAXABLE_VALUE]: 'taxable_value', [DocField.IGST]: 'igst_amount', [DocField.CGST]: 'cgst_amount', [DocField.SGST]: 'sgst_amount', [DocField.CESS]: 'total_cess_amount' };
const zeroValues = () => ({ [DocField.TAXABLE_VALUE]: 0, [DocField.IGST]: 0, [DocField.CGST]: 0, [DocField.SGST]: 0, [DocField.CESS]: 0 });


/** BooksDataMapper.process_data_for_hsn_summary: grouped rows -> {subCategory: {key: row}} */
export function processHsnSummary(hsn, hsnDescriptions = {}) {
  const hsnOut = {};
  const taxFields = Object.keys(DATA_TO_INVOICE);
  for (const [sub, keyed] of hsn) {
    const subDict = (hsnOut[sub] ||= {});
    for (const [key, items] of keyed) {
      const it = items[0];
      const row = {
        [DocField.DOC_TYPE]: sub, [DocField.HSN_CODE]: it.gst_hsn_code, [DocField.DESCRIPTION]: hsnDescriptions[it.gst_hsn_code] ?? null,
        [DocField.UOM]: it.uom, [DocField.QUANTITY]: 0, [DocField.TAX_RATE]: it.gst_rate, ...zeroValues(),
      };
      for (const [total, f] of Object.entries({ ...DATA_TO_INVOICE, [DocField.QUANTITY]: 'qty' })) row[total] = sumColumn(items, f);
      row[DocField.DOC_VALUE] = sumMoney(row, taxFields);
      subDict[key] = row;
    }
  }
  return hsnOut;
}

/** GSTR1BooksData.prepare_hsn_data: item rows that already went through processInvoices */
export function prepareHsnData(rows, hsnDescriptions = {}) {
  const hsn = new Map();
  for (const it of rows) {
    if (!it.hsn_sub_category) continue;
    const rate = Number(it.gst_rate) || 0;
    bucket(bucket(hsn, it.hsn_sub_category, () => new Map()), `${it.gst_hsn_code} - ${it.uom} - ${pyFloatStr(rate)}`, () => []).push(it);
  }
  return processHsnSummary(hsn, hsnDescriptions);
}

/** nested Map helper preserving insertion order (Python defaultdict order) */
const bucket = (m, k, make) => { if (!m.has(k)) m.set(k, make()); return m.get(k); };

/** BooksDataMapper.get_structured_data */
function getStructuredData(data) {
  const hsn = new Map(); const invNo = new Map(); const nil = new Map(); const b2cs = new Map(); const supecom = new Map();
  for (const it of data) {
    const rate = Number(it.gst_rate) || 0;
    if (it.hsn_sub_category) bucket(bucket(hsn, it.hsn_sub_category, () => new Map()), `${it.gst_hsn_code} - ${it.uom} - ${pyFloatStr(rate)}`, () => []).push(it);
    if (!AMOUNT_FIELDS.some((f) => it[f])) continue;
    const key = `${it.invoice_sub_category}\u0000${it.invoice_no}`;
    const cat = it.invoice_category;
    const target = [Category.B2B, Category.EXP, Category.B2CL, Category.CDNR, Category.CDNUR].includes(cat) ? invNo
      : cat === Category.NIL_EXEMPT ? nil : cat === Category.B2CS ? b2cs : null;
    if (target) bucket(bucket(target, key, () => new Map()), rate, () => []).push(it);
    if (it.ecommerce_gstin && it.ecommerce_supply_type) bucket(bucket(supecom, it.ecommerce_supply_type, () => new Map()), it.invoice_no, () => []).push(it);
  }
  return { hsn, invNo, nil, b2cs, supecom };
}

/**
 * Build GSTR-1 "books" data in upstream's canonical shape (what sections/*.toGov consume).
 * @param {object[]} itemRows from itemRowsFromDocuments()
 * @param {object} opts
 * @param {string} opts.fromDate period start (decides HSN B2B/B2C bifurcation)
 * @param {Record<string,string>} [opts.hsnDescriptions] HSN -> description (gst_hsn_code collection)
 * @param {(gstin:string)=>string} [opts.operatorName] e-commerce operator name lookup
 */
export function prepareBooksData(itemRows, {
  fromDate, hsnDescriptions = {}, operatorName = () => '', settings = {},
  advancesReceived = [], advancesAdjusted = [], documentIssued = [],
} = {}) {
  const data = itemRows.map((r) => ({ ...r }));
  const lost = settleAmounts(data);
  processInvoices(data, { bifurcateHsn: fromDate >= HSN_BIFURCATION_FROM, settings });
  const { hsn, invNo, nil, b2cs, supecom } = getStructuredData(data);
  const out = {};

  // process_data_for_invoice_no_key
  for (const [key, rateWise] of invNo) {
    const subCategory = key.split('\u0000')[0];
    const d = [...rateWise.values()][0][0];
    const inv = {
      [DocField.TRANSACTION_TYPE]: transactionType(d), [DocField.CUST_GSTIN]: d.billing_address_gstin, [DocField.CUST_NAME]: d.customer_name,
      [DocField.DOC_DATE]: d.posting_date, [DocField.DOC_NUMBER]: d.invoice_no, [DocField.DOC_VALUE]: d.invoice_total,
      [DocField.POS]: d.place_of_supply, [DocField.REVERSE_CHARGE]: d.is_reverse_charge ? 'Y' : 'N', [DocField.DOC_TYPE]: d.invoice_type ?? null,
      ...zeroValues(), [DocField.DIFF_PERCENTAGE]: 0, [DocField.SHIPPING_PORT_CODE]: d.shipping_port_code,
      [DocField.SHIPPING_BILL_NUMBER]: d.shipping_bill_number, [DocField.SHIPPING_BILL_DATE]: d.shipping_bill_date, items: [],
    };
    for (const [rate, items] of rateWise) {
      const ti = Object.fromEntries(Object.entries(ITEM_TO_INVOICE).map(([k, f]) => [k, sumColumn(items, f)]));
      ti[ItemField.TAX_RATE] = rate;
      inv.items.push(ti);
    }
    for (const [total, f] of Object.entries(DATA_TO_ITEM)) inv[total] = sumColumn(inv.items, f);
    (out[subCategory] ||= {})[d.invoice_no] = inv;
  }

  // process_data_for_nil_exempt
  if (nil.size) {
    const bucketNil = (out[SubCategory.NIL_EXEMPT] ||= {});
    for (const rateWise of nil.values()) {
      const lines = [...rateWise.values()].flat();
      const it = lines[0];
      const inv = {
        [DocField.TRANSACTION_TYPE]: transactionType(it), [DocField.CUST_GSTIN]: it.billing_address_gstin, [DocField.CUST_NAME]: it.customer_name,
        [DocField.DOC_NUMBER]: it.invoice_no, [DocField.DOC_DATE]: it.posting_date, [DocField.DOC_VALUE]: it.invoice_total,
        [DocField.POS]: it.place_of_supply, [DocField.REVERSE_CHARGE]: it.is_reverse_charge ? 'Y' : 'N', [DocField.DOC_TYPE]: it.invoice_type ?? null,
        [DocField.TAXABLE_VALUE]: 0, [DocField.NIL_RATED_AMOUNT]: 0, [DocField.EXEMPTED_AMOUNT]: 0, [DocField.NON_GST_AMOUNT]: 0,
      };
      (bucketNil[it.invoice_type] ||= []).push(inv);
      inv[DocField.TAXABLE_VALUE] = sumColumn(lines, 'taxable_value');
      for (const [t, f] of Object.entries(NIL_RATED_AMOUNTS)) inv[f] = sumColumn(lines.filter((l) => l.gst_treatment === t), 'taxable_value');
    }
  }

  // process_data_for_b2cs (note: keyed under Category.B2CS, same text as SubCategory.B2CS)
  if (b2cs.size) {
    const others = (out[Category.B2CS] ||= {});
    for (const rateWise of b2cs.values()) {
      for (const [rate, items] of rateWise) {
        const it = items[0];
        const inv = {
          [DocField.DOC_DATE]: it.posting_date, [DocField.DOC_NUMBER]: it.invoice_no, [DocField.DOC_VALUE]: it.invoice_total,
          [DocField.CUST_NAME]: it.customer_name, [DocField.DOC_TYPE]: 'OE', [DocField.TRANSACTION_TYPE]: transactionType(it),
          [DocField.POS]: it.place_of_supply, [DocField.TAX_RATE]: it.gst_rate, [DocField.ECOMMERCE_GSTIN]: it.ecommerce_gstin, ...zeroValues(),
        };
        (others[`${it.place_of_supply} - ${pyFloatStr(rate)}`] ||= []).push(inv);
        for (const [total, f] of Object.entries(DATA_TO_INVOICE)) inv[total] = sumColumn(items, f);
      }
    }
  }

  // process_data_for_supecom
  const names = {};
  for (const [supplyType, invoiceWise] of supecom) {
    const sub = (out[supplyType] ||= {});
    for (const items of invoiceWise.values()) {
      const g = items[0].ecommerce_gstin || '';
      names[g] ??= operatorName(g) || '';
      const e = (sub[g] ||= { [DocField.DOC_TYPE]: supplyType, [DocField.ECOMMERCE_GSTIN]: g, [DocField.ECOMMERCE_OPERATOR_NAME]: names[g], ...zeroValues() });
      for (const [total, f] of Object.entries(DATA_TO_INVOICE)) e[total] = money(e[total] + sumColumn(items, f));
    }
  }

  const hsnOut = processHsnSummary(hsn, hsnDescriptions);

  // other_categories in upstream order: advances received, adjusted, documents issued, then HSN
  const at = mapAdvances(advancesReceived, 1); const txp = mapAdvances(advancesAdjusted, -1); const di = mapDocumentIssued(documentIssued);
  if (Object.keys(at).length) out[Category.AT] = at;
  if (Object.keys(txp).length) out[Category.TXP] = txp;
  if (Object.keys(di).length) out[Category.DOC_ISSUE] = di;
  // upstream puts each HSN subcategory ("HSN Summary - B2B" ...) at the top level
  for (const [sub, rows] of Object.entries(hsnOut)) if (Object.keys(rows).length) out[sub] = rows;
  out.rounding_difference = { rounding_difference: Object.fromEntries(Object.entries(lost).map(([c, v]) => [Object.entries(DATA_TO_INVOICE).find(([, f]) => f === c)?.[0] ?? c, money(v)])) };
  return out;
}

const M1_M2_SUBCATEGORIES = [SubCategory.B2B_REGULAR, SubCategory.B2B_REVERSE_CHARGE, SubCategory.SEZWP, SubCategory.SEZWOP, SubCategory.DE, SubCategory.CDNR];

/**
 * GSTR1BooksData.process_for_quarterly (QRMP filers), in place.
 *  - Month 1/2 (IFF): only B2B-type sections stay; everything else moves to
 *    `excluded_docs_for_quarterly` (HSN and documents-issued are dropped).
 *  - Month 3 (books cover the whole quarter): B2B-type rows whose key is NOT among the documents
 *    already filed in the M1/M2 IFF are moved to `already_included_docs_for_quarterly`.
 * Ported as is; upstream has no tests for this path, so review month-3 results with your CA.
 * @param {object} data books data from prepareBooksData
 * @param {{filingPreference:string, month:number, filedDocKeys?:Set<string>|string[]}} o
 */
export function processForQuarterly(data, { filingPreference, month, filedDocKeys = [] }) {
  if (filingPreference !== 'Quarterly' || !data || typeof data !== 'object') return data;
  if (month % 3 === 0) {
    const filed = new Set(filedDocKeys);
    const cats = Object.keys(data).filter((c) => M1_M2_SUBCATEGORIES.includes(c));
    if (!cats.length) return data;
    const included = (data.already_included_docs_for_quarterly ||= []);
    for (const c of cats) {
      for (const [k, row] of Object.entries({ ...data[c] })) {
        if (filed.has(k)) continue;
        row.sub_category = c; included.push(row); delete data[c][k];
      }
    }
    return data;
  }
  for (const c of Object.keys(data)) {
    if (M1_M2_SUBCATEGORIES.includes(c)) continue;
    if ([SubCategory.HSN, SubCategory.HSN_B2B, SubCategory.HSN_B2C, SubCategory.DOC_ISSUE].includes(c)) { delete data[c]; continue; }
    const excluded = (data.excluded_docs_for_quarterly ||= []);
    for (const row of Object.values(data[c])) {
      if (Array.isArray(row)) { for (const it of row) it.sub_category = c; excluded.push(...row); }
      else if (row && typeof row === 'object') { row.sub_category = c; excluded.push(row); }
    }
    delete data[c];
  }
  return data;
}
