/**
 * Port of utils/gstr_2/gstr.py, gstr_2a.py, gstr_2b.py (reading side) and
 * doctype/gst_inward_supply get_inward_supply_filters: portal 2A/2B JSON -> inward supply rows.
 * Verified against upstream on its fixtures + randomised variants (test/gstr2.test.js).
 */
import { DocField as doc, ItemField as item, RawField2a as raw2a, RawField2b as raw2b, Y_N_TO_CHECK } from './fields.js';
import { SECTIONS_2A, SECTIONS_2B, take, decode } from './sections.js';
import { parseDatetime, toPeriod, gstFyRange } from './dates.js';
import { pySum } from '../util/rounding.js';

const TOTAL_FIELDS = [doc.TAXABLE_VALUE, doc.IGST, doc.CGST, doc.SGST, doc.CESS];
/** steps.set_item_totals: Python sum([...]) of truthy values */
function setItemTotals(row, items, fields) {
  for (const f of fields) row[f] = pySum(items.filter((l) => l[f]).map((l) => l[f]));
}

class GSTR {
  constructor({ company, gstin, returnPeriod, category, genDate2b }) {
    Object.assign(this, { company, gstin, returnPeriod, category, genDate2b });
    this.downloadDetails = this.getDownloadDetails();
  }

  getDownloadDetails() { return {}; }
  getSupplierDetails() { return {}; }
  getItems() { return null; }

  /** GSTR.get_all_transactions */
  getAllTransactions(suppliers) {
    const [getDetails, docsKey, hasItems] = this.constructor.SECTIONS[this.category];
    if (!docsKey) return (suppliers || []).map((r) => this.getTransaction(getDetails(r, this)));
    const out = [];
    for (const s of suppliers || []) {
      for (const document of s[docsKey] || []) {
        const details = { ...this.getSupplierDetails(s), ...getDetails(document, this) };
        out.push(this.getTransaction(details, hasItems ? this.getItems(document) : null));
      }
    }
    return out;
  }

  getTransaction(details, items = null) {
    const t = { company: this.company, company_gstin: this.gstin, classification: this.category, ...details, ...this.downloadDetails, items };
    if (items && items.length) setItemTotals(t, items, TOTAL_FIELDS);
    return t;
  }
}

const SUPPLIER_2A = { [raw2a.SUPPLIER_GSTIN]: doc.SUPPLIER_GSTIN, [raw2a.GSTR_3B_FILED]: doc.GSTR_3B_FILLED, [raw2a.GSTR_1_FILING_DATE]: doc.GSTR_1_FILING_DATE, [raw2a.CANCEL_DATE]: doc.REGISTRATION_CANCEL_DATE, [raw2a.SUP_RETURN_PERIOD]: doc.SUP_RETURN_PERIOD };
const ITEM_2A = { [raw2a.TAX_RATE]: item.TAX_RATE, [raw2a.TAXABLE_VALUE]: item.TAXABLE_VALUE, [raw2a.IGST]: item.IGST, [raw2a.CGST]: item.CGST, [raw2a.SGST]: item.SGST, [raw2a.CESS]: item.CESS };

export class GSTR2a extends GSTR {
  static SECTIONS = SECTIONS_2A;
  constructor(o) { super(o); this.allGstins = new Set(); this.cancelledGstins = {}; }
  getDownloadDetails() { return { is_downloaded_from_2a: 1 }; }
  getSupplierDetails(s) {
    const d = take(s, SUPPLIER_2A);
    decode(d, doc.GSTR_3B_FILLED, Y_N_TO_CHECK);
    d[doc.GSTR_1_FILING_DATE] = parseDatetime(d[doc.GSTR_1_FILING_DATE]);
    d[doc.REGISTRATION_CANCEL_DATE] = parseDatetime(d[doc.REGISTRATION_CANCEL_DATE]);
    d[doc.SUP_RETURN_PERIOD] = toPeriod(d[doc.SUP_RETURN_PERIOD]);
    this.allGstins.add(d[doc.SUPPLIER_GSTIN]);
    if (d[doc.REGISTRATION_CANCEL_DATE]) this.cancelledGstins[d[doc.SUPPLIER_GSTIN]] ??= d[doc.REGISTRATION_CANCEL_DATE];
    return d;
  }
  getItems(document) {
    return (document[raw2a.ITEMS] || []).map((l) => ({ [item.ITEM_NUMBER]: l[raw2a.ITEM_NUMBER] ?? 0, ...take(l[raw2a.ITEM_DETAILS] || {}, ITEM_2A) }));
  }
}

const SUPPLIER_2B = { [raw2b.SUPPLIER_GSTIN]: doc.SUPPLIER_GSTIN, [raw2b.SUPPLIER_NAME]: doc.SUPPLIER_NAME, [raw2b.GSTR_1_FILING_DATE]: doc.GSTR_1_FILING_DATE, [raw2b.SUP_RETURN_PERIOD]: doc.SUP_RETURN_PERIOD };
const ITEM_2B = { [raw2b.ITEM_NUMBER]: item.ITEM_NUMBER, [raw2b.TAX_RATE]: item.TAX_RATE, [raw2b.TAXABLE_VALUE]: item.TAXABLE_VALUE, [raw2b.IGST]: item.IGST, [raw2b.CGST]: item.CGST, [raw2b.SGST]: item.SGST, [raw2b.CESS]: item.CESS };

export class GSTR2b extends GSTR {
  static SECTIONS = SECTIONS_2B;
  getDownloadDetails() { return { is_downloaded_from_2b: 1, return_period_2b: this.returnPeriod, gen_date_2b: parseDatetime(this.genDate2b, true) }; }
  getSupplierDetails(s) {
    const d = take(s, SUPPLIER_2B);
    d[doc.GSTR_1_FILING_DATE] = parseDatetime(d[doc.GSTR_1_FILING_DATE], true);
    return d;
  }
  getItems(document) { return (document[raw2b.ITEMS] || []).map((l) => take(l, ITEM_2B)); }
  getTransaction(details, items = null) { return super.getTransaction(details, items ?? []); }
}

/** doctype/gst_inward_supply get_inward_supply_filters: identity of an inward supply row */
export function getInwardSupplyFilters(t) {
  let billDate = t.bill_date;
  if (billDate) billDate = ['between', gstFyRange(billDate)];
  // Python transaction.get(...) -> None for absent keys; keep null so the identity is explicit
  const f = { bill_no: t.bill_no ?? null, bill_date: billDate ?? null, classification: t.classification, supplier_gstin: t.supplier_gstin ?? null };
  if (t.doc_type) f.doc_type = t.doc_type;
  if (!t.bill_no) f.sup_return_period = t.sup_return_period ?? null;
  if (['ISD', 'ISDA'].includes(t.classification)) f.itc_availability = t.itc_availability || ['is', 'not set'];
  return f;
}

/** "2A" / "2B" JSON -> transactions per category (2A raw keys cdn/cdna are renamed as upstream does) */
export function transactionsFromReturn(type, json, { gstin, company = '', returnPeriod, genDate2b } = {}) {
  const Cls = type === '2B' ? GSTR2b : GSTR2a;
  const data = type === '2A' ? Object.fromEntries(Object.entries(json).map(([k, v]) => [{ cdn: 'cdnr', cdna: 'cdnra' }[k] ?? k, v])) : json;
  const out = {};
  for (const cat of Object.keys(Cls.SECTIONS)) {
    const rows = data[cat.toLowerCase()];
    if (!rows || !rows.length) continue;
    out[cat] = new Cls({ company, gstin, returnPeriod, category: cat, genDate2b }).getAllTransactions(rows);
  }
  return out;
}
