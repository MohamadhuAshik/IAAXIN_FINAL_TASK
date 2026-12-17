/**
 * GSTR-3B summary return. Port of
 *  - utils/gstr3b/gstr3b_outward_data.py  (tables 3.1, 3.1.1, 3.2 + advances 11A/11B rows)
 *  - utils/gstr3b/gstr3b_inward_data.py   (tables 4 and 5, Purchase Invoice part)
 *  - doctype/gstr_3b_report update_outward_json / update_inward_json / format_values
 * Bill of Entry, ISD Recipient Invoice and ITC-reversal Journal Entries are not NDE documents yet;
 * pass their rows through `extraInward` if you need them (same row shape as upstream).
 * Verified against upstream on randomised data (test/gstr3b.test.js).
 */
import { createRequire } from 'node:module';
import { bankersRoundingLegacy, pyRound } from '../util/rounding.js';
import { itemRowsFromDocuments, getFullGstUom } from '../gstr1/books.js';
import { SERVICE_HSN_PREFIX } from '../constants/index.js';

const TEMPLATE = createRequire(import.meta.url)('./template.json');
const pyRound2 = (x) => pyRound(x, 2); // Python round(x, 2)

// ---------------- outward (3.1, 3.1.1, 3.2) ----------------
export const INTER_STATE_GST_CATEGORIES = new Set(['Unregistered', 'Registered Composition', 'UIN Holders']);
const GSTR1_FIELD_MAP = { iamt: 'igst_amount', camt: 'cgst_amount', samt: 'sgst_amount', csamt: 'total_cess_amount' };
const OUTWARD_SECTION_TAX_FIELDS = { osup_zero: ['iamt', 'csamt'], osup_det: ['iamt', 'camt', 'samt', 'csamt'], isup_rev: ['iamt', 'camt', 'samt', 'csamt'] };
const INTER_STATE_SECTION_MAP = { Unregistered: 'unreg_details', 'Registered Composition': 'comp_details', 'UIN Holders': 'uin_details' };
const DETAILS = 'Details of Outward Supplies and inward supplies liable to reverse charge';
const ECO95 = 'Supplies notified under section 9(5) of the CGST Act, 2017';
const OUTWARD_CATEGORY_MAP = { [DETAILS]: 'sup_details', [ECO95]: 'eco_dtls' };
const OUTWARD_SUB_CATEGORY_MAP = { 'Nil-Rated, Exempted': 'osup_nil_exmp', 'Non-GST': 'osup_nongst', 'E-Commerce 9(5)': 'eco_reg_sup', 'Zero-Rated': 'osup_zero', Taxable: 'osup_det', 'Inward Reverse Charge': 'isup_rev' };
const OUTWARD_AMOUNT_FIELDS = ['taxable_value', 'igst_amount', 'cgst_amount', 'sgst_amount', 'total_cess_amount'];

const isNilExempt = (i) => ['Nil-Rated', 'Exempted'].includes(i.gst_treatment);
const isNonGst = (i) => i.gst_treatment === 'Non-GST';
const isEcom95 = (i) => Boolean(i.ecommerce_gstin) && Boolean(i.is_reverse_charge);
const isZero = (i) => i.gst_treatment === 'Zero-Rated';
const SALES_CONDITIONS = [
  ['Nil-Rated, Exempted', isNilExempt, DETAILS], ['Non-GST', isNonGst, DETAILS], ['E-Commerce 9(5)', isEcom95, ECO95],
  ['Zero-Rated', isZero, DETAILS], ['Taxable', (i) => !(isNilExempt(i) || isNonGst(i) || isEcom95(i) || isZero(i)), DETAILS],
];
const PURCHASE_RC_CONDITIONS = [['Inward Reverse Charge', (i) => Boolean(i.is_reverse_charge), DETAILS]];

/** GSTR3BOutwardInvoices.get_processed_invoices */
export function processOutward(doctype, rows) {
  const conds = doctype === 'Sales Invoice' ? SALES_CONDITIONS : PURCHASE_RC_CONDITIONS;
  const out = [];
  for (const inv of rows) {
    inv.is_part_of_inter_state_supplies = 0;
    const hit = conds.find(([, c]) => c(inv));
    if (!hit) continue;
    [inv.invoice_sub_category, , inv.invoice_category] = hit;
    if (doctype === 'Sales Invoice' && inv.is_reverse_charge) Object.assign(inv, { igst_amount: 0, cgst_amount: 0, sgst_amount: 0, total_cess_amount: 0 });
    inv.is_part_of_inter_state_supplies = Number(doctype === 'Sales Invoice' && inv.invoice_sub_category === 'Taxable'
      && INTER_STATE_GST_CATEGORIES.has(inv.gst_category) && (inv.igst_amount || 0) > 0 && (inv.gst_rate || 0) > 0);
    out.push(inv);
  }
  return out;
}

/** get_advance_adjustment_rows (multiplier 1 = 11A received, -1 = 11B adjusted) */
export function advanceAdjustmentRows(data, multiplier) {
  return data.map((row) => {
    const intra = (row.place_of_supply || '').slice(0, 2) === (row.company_gstin || '').slice(0, 2);
    const tax = row.tax_amount * multiplier;
    const inv = {
      invoice_category: DETAILS, invoice_sub_category: 'Taxable', invoice_no: row.invoice_no ?? row.name, customer_name: row.customer_name ?? row.party,
      voucher_type: 'Payment Entry', posting_date: row.posting_date, company_gstin: row.company_gstin, taxable_value: row.taxable_value * multiplier,
      gst_rate: row.taxable_value ? pyRound2((row.tax_amount / row.taxable_value) * 100) : 0,
      igst_amount: intra ? 0 : tax, cgst_amount: intra ? pyRound2(tax / 2) : 0, sgst_amount: intra ? pyRound2(tax / 2) : 0,
      total_cess_amount: row.cess_amount * multiplier, gst_category: '', place_of_supply: row.place_of_supply, is_part_of_inter_state_supplies: 0,
    };
    if (row.return_against) inv.return_against = row.return_against;
    return inv;
  });
}

function invoiceWise(invoices, keyFields, amountFields) {
  const map = new Map();
  for (const inv of invoices) {
    const k = keyFields.map((f) => inv[f]).join('\u0000');
    if (!map.has(k)) { map.set(k, inv); continue; }
    const agg = map.get(k);
    for (const f of amountFields) agg[f] += inv[f];
  }
  return [...map.values()];
}
export const outwardInvoiceWise = (inv) => invoiceWise(inv, ['voucher_type', 'invoice_no', 'invoice_category', 'invoice_sub_category'], OUTWARD_AMOUNT_FIELDS);

/** GSTR3BReport.update_outward_json */
export function updateOutwardJson(report, data) {
  const inter = new Map();
  for (const inv of data) {
    if (!inv.invoice_category || !inv.invoice_sub_category) continue;
    const rowKey = OUTWARD_SUB_CATEGORY_MAP[inv.invoice_sub_category];
    const target = report[OUTWARD_CATEGORY_MAP[inv.invoice_category]][rowKey];
    target.txval += inv.taxable_value || 0;
    for (const k of OUTWARD_SECTION_TAX_FIELDS[rowKey] || []) target[k] += inv[GSTR1_FIELD_MAP[k]] || 0;
    if (rowKey === 'osup_det' && inv.is_part_of_inter_state_supplies && inv.igst_amount) {
      const pos = inv.place_of_supply || '';
      const key = `${inv.gst_category}\u0000${pos}`;
      if (!inter.has(key)) inter.set(key, { cat: inv.gst_category, row: { txval: 0.0, pos: pos.split('-')[0], iamt: 0.0 } });
      inter.get(key).row.txval += inv.taxable_value || 0;
      inter.get(key).row.iamt += inv.igst_amount || 0;
    }
  }
  for (const { cat, row } of inter.values()) {
    const sec = INTER_STATE_SECTION_MAP[cat];
    if (sec) report.inter_sup[sec].push(row);
  }
}

// ---------------- inward (4, 5) ----------------
const ITC_AMOUNT_KEYS = { iamt: 'igst_amount', camt: 'cgst_amount', samt: 'sgst_amount', csamt: 'cess_amount' };
const INWARD_ITC_SECTION_MAP = {
  'Import Of Goods': ['itc_avl', 'IMPG', 1], 'Import Of Service': ['itc_avl', 'IMPS', 1], 'ITC on Reverse Charge': ['itc_avl', 'ISRC', 1],
  'Input Service Distributor': ['itc_avl', 'ISD', 1], 'All Other ITC': ['itc_avl', 'OTH', 1],
  'As per rules 42 & 43 of CGST Rules and section 17(5)': ['itc_rev', 'RUL', -1], Others: ['itc_rev', 'OTH', -1],
  'Reclaim of ITC Reversal': ['itc_inelg', 'RUL', 0], 'ITC restricted due to PoS rules': ['itc_inelg', 'OTH', 0],
};
const INWARD_NIL_EXEMPT_SECTION_MAP = { 'Composition Scheme, Exempted, Nil Rated': 'GST', 'Non-GST': 'NONGST' };
const INWARD_AMOUNT_FIELDS = ['taxable_value', 'igst_amount', 'cgst_amount', 'sgst_amount', 'cess_amount', 'total_tax', 'total_amount', 'inter', 'intra'];
const POS_RULES = 'ITC restricted due to PoS rules';
const isIneligible = (i) => i.ineligibility_reason === POS_RULES;
const reversedSub = (i) => (i.ineligibility_reason === 'Others' ? 'Others' : 'As per rules 42 & 43 of CGST Rules and section 17(5)');
const PURCHASE_CONDITIONS = [
  ['Composition Scheme, Exempted, Nil Rated', (i) => ['Nil-Rated', 'Exempted'].includes(i.gst_treatment) || i.gst_category === 'Registered Composition', () => 'Composition Scheme, Exempted, Nil Rated'],
  ['Non-GST', (i) => i.gst_treatment === 'Non-GST', () => 'Non-GST'],
  ['ITC Available', (i) => !isIneligible(i), (i) => i.itc_classification],
  ['Ineligible ITC', isIneligible, () => POS_RULES],
  ['ITC Reversed', (i) => Boolean(i.is_ineligible_for_itc) && !isIneligible(i), reversedSub],
];

/** overrides.transaction.is_inter_state_supply for an inward row without doctype */
function inwardIsInterState(i) {
  if (i.gst_category === 'SEZ') return true;
  if (!i.place_of_supply) return false;
  const src = i.gst_category === 'Overseas' ? '96' : (i.supplier_gstin || i.company_gstin).slice(0, 2);
  return i.place_of_supply.slice(0, 2) !== src;
}

/** GSTR3BInwardInvoices.get_processed_invoices (Purchase Invoice) */
export function processInward(rows, settings = {}) {
  const out = []; const uoms = {};
  for (const inv of rows) {
    const isBoe = inv.voucher_type === 'Bill of Entry';
    const isIsd = inv.voucher_type === 'ISD Recipient Invoice';
    const isJe = inv.voucher_type === 'Journal Entry';
    if (!inv.invoice_sub_category) {
      // BOE / ISD / JE_CATEGORY_CONDITIONS, in upstream order
      let hit;
      if (isBoe) hit = ['ITC Available', null, () => 'Import Of Goods'];
      else if (isIsd) hit = ['ITC Available', null, () => 'Input Service Distributor'];
      else if (isJe) {
        if (inv.ineligibility_type === 'Reversal Of ITC') hit = ['ITC Reversed', null, reversedSub];
        else if (inv.ineligibility_type === 'Reclaim of ITC Reversal') hit = ['ITC Available', null, () => 'All Other ITC'];
      } else hit = PURCHASE_CONDITIONS.find(([, c]) => c(inv));
      if (hit) { inv.invoice_category = hit[0]; inv.invoice_sub_category = hit[2](inv); }
    }
    inv.hsn_sub_category = 'HSN Summary';
    let inter = 0; let intra = 0; let type = '';
    if (['Composition Scheme, Exempted, Nil Rated', 'Non-GST'].includes(inv.invoice_category)) {
      if (inwardIsInterState(inv)) { inter = inv.taxable_value; type = 'Inter State'; } else { intra = inv.taxable_value; type = 'Intra State'; }
    }
    Object.assign(inv, { inter, intra, invoice_type: type });
    if (inv.gst_hsn_code && inv.gst_hsn_code.startsWith(SERVICE_HSN_PREFIX)) inv.uom = 'OTH-OTHERS';
    else { const u = inv.uom ?? ''; uoms[u] ??= getFullGstUom(u, settings); inv.uom = uoms[u]; }
    out.push(inv);
    if (inv.invoice_category !== 'ITC Available') continue;
    if (isJe) {
      // JE: a reclaim also shows as "ITC Reclaimed" (Reclaim of ITC Reversal)
      if (inv.ineligibility_type === 'Reclaim of ITC Reversal') out.push({ ...inv, invoice_category: 'ITC Reclaimed', invoice_sub_category: 'Reclaim of ITC Reversal' });
      continue;
    }
    if ((isBoe || isIsd) ? inv.is_ineligible_for_itc : (inv.is_ineligible_for_itc && !isIneligible(inv))) out.push({ ...inv, invoice_category: 'ITC Reversed', invoice_sub_category: reversedSub(inv) });
  }
  return out;
}
export const inwardInvoiceWise = (inv) => invoiceWise(inv, ['voucher_type', 'voucher_no', 'invoice_category', 'invoice_sub_category'], INWARD_AMOUNT_FIELDS);

/** GSTR3BReport.update_inward_json */
export function updateInwardJson(report, data) {
  const elg = report.itc_elg;
  const idx = Object.fromEntries(Object.entries(elg).filter(([, v]) => Array.isArray(v)).map(([s, rows]) => [s, Object.fromEntries(rows.map((r) => [r.ty, r]))]));
  const sup = Object.fromEntries(report.inward_sup.isup_details.map((r) => [r.ty, r]));
  for (const inv of data) {
    if (Object.hasOwn(INWARD_NIL_EXEMPT_SECTION_MAP, inv.invoice_category)) {
      const e = sup[INWARD_NIL_EXEMPT_SECTION_MAP[inv.invoice_sub_category]];
      if (!e) continue;
      e.inter += inv.inter || 0; e.intra += inv.intra || 0;
    } else {
      const s = INWARD_ITC_SECTION_MAP[inv.invoice_sub_category];
      if (!s) continue;
      const [section, ty, sign] = s; const e = idx[section]?.[ty];
      if (!e) continue;
      for (const [k, f] of Object.entries(ITC_AMOUNT_KEYS)) { const a = inv[f] || 0; e[k] += a; elg.itc_net[k] += a * sign; }
    }
  }
}

/** format_values: every number -> flt(x, 2) */
export function formatValues(d) {
  if (Array.isArray(d)) return d.map((x) => (typeof x === 'number' ? bankersRoundingLegacy(x, 2) : x && typeof x === 'object' ? formatValues(x) : x));
  if (d && typeof d === 'object') for (const [k, v] of Object.entries(d)) d[k] = typeof v === 'number' ? bankersRoundingLegacy(v, 2) : v && typeof v === 'object' ? formatValues(v) : v;
  return d;
}

/** Inward query rows (get_base_purchase_query) from computed purchase documents */
export function inwardRowsFromDocuments(docs, { companyGstin, fromDate, toDate, filterBy = 'Posting Date', period }) {
  const rows = [];
  for (const d of docs) {
    if (!['purchase_invoice', 'bill_of_entry'].includes(d.doc_type) || (d.docstatus ?? 1) !== 1 || d.is_opening) continue;
    const boe = d.doc_type === 'bill_of_entry';
    // get_base_purchase_query: is_boe_applicable = 0 (the import ITC comes from the Bill of Entry instead)
    if (!boe && (d.is_boe_applicable ?? d.itc_classification === 'Import Of Goods')) continue;
    if (companyGstin && d.company_gstin !== companyGstin) continue;
    if (!boe && d.company_gstin === (d.billing_address?.gstin || '')) continue;
    // apply_period_filter: ITC Claim Period (purchases) or posting date
    if (filterBy === 'ITC Claim Period') { if (d.itc_claim_period !== period) continue; } else if (d.posting_date < fromDate || d.posting_date > toDate) continue;
    for (const it of d.items) {
      const cess = (it.cess_amount || 0) + (it.cess_non_advol_amount || 0);
      const tax = (it.cgst_amount || 0) + (it.sgst_amount || 0) + (it.igst_amount || 0) + cess;
      const tv = it.base_taxable_value ?? it.taxable_value;
      rows.push({
        voucher_type: boe ? 'Bill of Entry' : 'Purchase Invoice', voucher_no: d.name, posting_date: d.posting_date, itc_classification: boe ? 'Import Of Goods' : d.itc_classification,
        ineligibility_reason: d.ineligibility_reason || '', place_of_supply: d.place_of_supply || '', gst_category: d.gst_category || '',
        company_gstin: d.company_gstin, supplier_gstin: d.billing_address?.gstin || '', is_reverse_charge: d.is_reverse_charge ? 1 : 0,
        is_ineligible_for_itc: it.is_ineligible_for_itc ? 1 : 0, item_code: it.item_code, gst_treatment: it.gst_treatment || '',
        gst_hsn_code: it.gst_hsn_code, uom: it.uom, qty: it.qty, gst_rate: (it.cgst_rate || 0) + (it.sgst_rate || 0) + (it.igst_rate || 0),
        taxable_value: tv, cgst_amount: it.cgst_amount || 0, sgst_amount: it.sgst_amount || 0, igst_amount: it.igst_amount || 0,
        cess_amount: cess, total_tax: tax, total_amount: tv + tax,
      });
    }
  }
  return rows;
}

/** get_base_isd_query + get_base_je_query rows from stored adjustment documents */
export function adjustmentRowsFromDocuments(docs, { companyGstin, fromDate, toDate, filterBy = 'Posting Date', period }) {
  const rows = [];
  const inPeriod = (d) => (filterBy === 'ITC Claim Period' && d.doc_type === 'isd_recipient_invoice' ? d.itc_claim_period === period : d.posting_date >= fromDate && d.posting_date <= toDate);
  for (const d of docs) {
    if ((d.docstatus ?? 1) !== 1 || d.is_opening || (companyGstin && d.company_gstin !== companyGstin) || !inPeriod(d)) continue;
    if (d.doc_type === 'isd_recipient_invoice') {
      for (const it of d.items) {
        const cess = (it.distributed_cess || 0) + (it.distributed_cess_non_advol || 0);
        const tax = (it.distributed_cgst || 0) + (it.distributed_sgst || 0) + (it.distributed_igst || 0) + cess;
        rows.push({ voucher_type: 'ISD Recipient Invoice', voucher_no: d.name, posting_date: d.posting_date, itc_classification: 'Input Service Distributor',
          company_gstin: d.company_gstin, is_ineligible_for_itc: d.is_ineligible_for_itc ? 1 : 0, item_code: it.item_code ?? null, gst_hsn_code: it.gst_hsn_code ?? null,
          taxable_value: it.distributed_expense, cgst_amount: it.distributed_cgst || 0, sgst_amount: it.distributed_sgst || 0, igst_amount: it.distributed_igst || 0,
          cess_amount: cess, total_tax: tax, total_amount: it.distributed_expense + tax });
      }
    } else if (d.doc_type === 'itc_journal') {
      const tax = (d.cgst || 0) + (d.sgst || 0) + (d.igst || 0) + (d.cess || 0);
      rows.push({ voucher_type: 'Journal Entry', ineligibility_type: d.voucher_type, voucher_no: d.name, posting_date: d.posting_date,
        ineligibility_reason: d.ineligibility_reason || '', cgst_amount: d.cgst || 0, sgst_amount: d.sgst || 0, igst_amount: d.igst || 0, cess_amount: d.cess || 0,
        taxable_value: 0, total_tax: tax, total_amount: tax });
    }
  }
  return rows;
}

/** RCM purchase rows for table 3.1(d) (get_inward_invoices) */
const rcmRows = (inward) => inward.filter((r) => r.is_reverse_charge && r.voucher_type === 'Purchase Invoice').map((r) => ({ ...r, invoice_no: r.voucher_no, total_cess_amount: r.cess_amount }));

/**
 * Build the GSTR-3B JSON for one GSTIN and period.
 * @param {object[]} docs computed documents (sales + purchase) from gst_transactions
 * @param {{companyGstin:string, period:string, fromDate:string, toDate:string, advancesReceived?:object[], advancesAdjusted?:object[], extraInward?:object[], settings?:object}} o
 */
export function buildGstr3b(docs, o) {
  const report = structuredClone(TEMPLATE);
  report.gstin = o.companyGstin; report.ret_period = o.period;
  const sales = itemRowsFromDocuments(docs, o).map((r) => ({ ...r, voucher_type: undefined }));
  const inward = inwardRowsFromDocuments(docs, o);
  // RCM liability (3.1(d)) always follows the posting date, whatever the ITC filter
  const rcmSource = o.filterBy === 'ITC Claim Period' ? inwardRowsFromDocuments(docs, { ...o, filterBy: 'Posting Date' }) : inward;
  const outward = [
    ...processOutward('Sales Invoice', sales),
    ...processOutward('Purchase Invoice', rcmRows(rcmSource)),
    ...advanceAdjustmentRows(o.advancesReceived || [], 1), ...advanceAdjustmentRows(o.advancesAdjusted || [], -1),
  ];
  updateOutwardJson(report, outwardInvoiceWise(outward));
  const adj = adjustmentRowsFromDocuments(docs, o);
  const order = ['Purchase Invoice', 'Bill of Entry', 'Journal Entry', 'ISD Recipient Invoice'];
  const rowsInOrder = order.flatMap((t) => [...inward, ...adj].filter((r) => r.voucher_type === t));
  updateInwardJson(report, inwardInvoiceWise([...processInward(rowsInOrder, o.settings), ...(o.extraInward || [])]));
  return formatValues(report);
}
