/**
 * GSTR-2B / GSTR-2A in the portal's Excel formats. Port of
 * doctype/gst_return_export/gstr_2_export.py (GSTR2BExporter, GSTR2AExporter).
 * Verified cell by cell against upstream's golden workbooks (test/exports.test.js).
 */
import { fileURLToPath } from 'node:url';
import { GST_CATEGORY_MAP } from '../constants/index.js';
import { RawField2a as raw2a, RawField2b as raw2b, ISD_TYPE_2B, NOTE_TYPE, YES_NO } from '../gstr2/fields.js';
import { SECTIONS_2A, SECTIONS_2B } from '../gstr2/sections.js';
import { pySum, pyRound } from '../util/rounding.js';
import {
  GovReturnExporter, documents, rawDateText, periodText, stateFromCode, percentText, amendText, financialYear,
  monthName, normalizeLabel, splitLabel, asSectionDict, flt,
} from './templateExporter.js';

const TEMPLATE_2B = fileURLToPath(new URL('./gstr2b_excel_template_v1.1.xlsx', import.meta.url));
const TEMPLATE_2A = fileURLToPath(new URL('./gstr2a_excel_template_v1.0.xlsx', import.meta.url));
const ITC_AVAILABILITY = { ...YES_NO, T: 'Temporary' };
const ITC_REASONS = { P: 'POS and supplier state are same but recipient state is different', C: 'Return filed post annual cut-off' };
const DIFF = (v) => (v === null || v === undefined ? 1 : v === 1 ? 1 : v === 0.65 ? 0.65 : null);
const SUPPLIER_HEADERS = ['gstr-1/iff', 'gstr-1/1a/iff', 'gstr-1/iff/1a', 'gstr-1/iff/gstr-1a', 'gstr-1/iff/gstr-5', 'gstr-1/1a/iff/gstr-5', 'gstr-1/iff/1a/gstr-5', 'isd gstr-6'];
/** steps.set_item_totals */
const setItemTotals = (row, items, fields) => { for (const f of fields) row[f] = pySum(items.filter((l) => l[f]).map((l) => l[f])); return row; };
const get = (t) => (v) => t[v];
const applicablePercent = (s) => { const r = DIFF(s[raw2b.DIFF_PERCENT]); return r === null ? null : percentText(r); };

export class Gstr2bExcel extends GovReturnExporter {
  static RETURN_LABEL = 'GSTR-2B';
  static NUMBER_FORMAT = '0.00';
  static FIELDS = {
    'gstin of supplier': raw2b.SUPPLIER_GSTIN, 'gstin of isd': raw2b.SUPPLIER_GSTIN, 'gstin of eco': raw2b.SUPPLIER_GSTIN,
    'trade/legal name': raw2b.SUPPLIER_NAME,
    ...Object.fromEntries(SUPPLIER_HEADERS.map((h) => [`${h} period`, [raw2b.SUP_RETURN_PERIOD, periodText]])),
    ...Object.fromEntries(SUPPLIER_HEADERS.map((h) => [`${h} filing date`, [raw2b.GSTR_1_FILING_DATE, rawDateText]])),
    'invoice details | invoice number': raw2b.DOC_NUMBER, 'invoice details | invoice type': [raw2b.INVOICE_TYPE, get(GST_CATEGORY_MAP)],
    'invoice details | invoice date': [raw2b.DOC_DATE, rawDateText], 'invoice details | invoice value': raw2b.DOC_VALUE,
    'document details | document number': raw2b.DOC_NUMBER, 'document details | document type': [raw2b.INVOICE_TYPE, get(GST_CATEGORY_MAP)],
    'document details | document date': [raw2b.DOC_DATE, rawDateText], 'document details | document value': raw2b.DOC_VALUE,
    'credit note/debit note details | note number': raw2b.NOTE_NUMBER, 'credit note/debit note details | note type': [raw2b.INVOICE_TYPE, get(NOTE_TYPE)],
    'credit note/debit note details | note supply type': [raw2b.SUPPLY_TYPE, get(GST_CATEGORY_MAP)],
    'credit note/debit note details | note date': [raw2b.DOC_DATE, rawDateText], 'credit note/debit note details | note value': raw2b.DOC_VALUE,
    'debit note details | note number': raw2b.NOTE_NUMBER, 'debit note details | note type': [raw2b.INVOICE_TYPE, get(NOTE_TYPE)],
    'debit note details | note supply type': [raw2b.SUPPLY_TYPE, get(GST_CATEGORY_MAP)],
    'debit note details | note date': [raw2b.DOC_DATE, rawDateText], 'debit note details | note value': raw2b.DOC_VALUE,
    'place of supply': [raw2b.POS, stateFromCode], 'supply attract reverse charge': [raw2b.REVERSE_CHARGE, get(YES_NO)],
    'taxable value': raw2b.TAXABLE_VALUE, 'tax amount | integrated tax': raw2b.IGST, 'tax amount | central tax': raw2b.CGST,
    'tax amount | state/ut tax': raw2b.SGST, 'tax amount | cess': raw2b.CESS,
    'itc availability': [raw2b.ITC_AVAILABILITY, get(ITC_AVAILABILITY)], 'eligibility of itc': [raw2b.ITC_ELIGIBILITY, get(YES_NO)],
    reason: [raw2b.ITC_REASON, get(ITC_REASONS)], 'applicable % of tax rate': applicablePercent,
    source: raw2b.IRN_SOURCE, irn: raw2b.IRN, 'irn date': [raw2b.IRN_DATE, rawDateText],
    'isd document type': [raw2b.ISD_DOC_TYPE, get(ISD_TYPE_2B)], 'isd document number': raw2b.ISD_DOC_NUMBER,
    'isd document date': [raw2b.ISD_DOC_DATE, rawDateText],
    'input tax distribution by isd | integrated tax': raw2b.IGST, 'input tax distribution by isd | central tax': raw2b.CGST,
    'input tax distribution by isd | state/ut tax': raw2b.SGST, 'input tax distribution by isd | cess': raw2b.CESS,
    'port code': raw2b.PORT_CODE, 'bill of entry details | number': raw2b.BOE_NUMBER, 'bill of entry details | date': [raw2b.BOE_DATE, rawDateText],
    'bill of entry details | taxable value': raw2b.TAXABLE_VALUE, 'amount of tax | integrated tax': raw2b.IGST, 'amount of tax | cess': raw2b.CESS,
    'original invoice number': raw2b.ORIGINAL_INVOICE_NUMBER, 'original invoice date': [raw2b.ORIGINAL_INVOICE_DATE, rawDateText],
    'icegate reference date': [raw2b.ICEGATE_REF_DATE, rawDateText], 'type of amendment': [raw2b.AMEND_TYPE, amendText],
    "whether itc to be reduced (taxpayer's input)": [raw2b.ITC_REDUCTION_REQUIRED, get(YES_NO)],
    'amount declared by taxpayer for itc reduction | integrated tax': raw2b.DECLARED_IGST,
    'amount declared by taxpayer for itc reduction | central tax': raw2b.DECLARED_CGST,
    'amount declared by taxpayer for itc reduction | state/ut tax': raw2b.DECLARED_SGST,
    'amount declared by taxpayer for itc reduction | cess': raw2b.DECLARED_CESS,
    remarks: raw2b.REMARKS,
  };
  static ORIGINAL_FIELDS = {
    'invoice number': raw2b.ORIGINAL_DOC_NUMBER, 'invoice date': [raw2b.ORIGINAL_DOC_DATE, rawDateText],
    'document number': raw2b.ORIGINAL_DOC_NUMBER, 'document date': [raw2b.ORIGINAL_DOC_DATE, rawDateText],
    'note type': [raw2b.ORIGINAL_NOTE_TYPE, get(NOTE_TYPE)], 'note number': raw2b.ORIGINAL_NOTE_NUMBER, 'note date': [raw2b.ORIGINAL_NOTE_DATE, rawDateText],
    'isd document type': [raw2b.ORIGINAL_ISD_DOC_TYPE, get(ISD_TYPE_2B)],
  };
  static SHEET_FIELDS = Object.fromEntries(['ISDA', 'ISDA(Rejected)'].map((s) => [s, {
    'original details | document number': raw2b.ORIGINAL_ISD_DOC_NUMBER, 'original details | document date': [raw2b.ORIGINAL_ISD_DOC_DATE, rawDateText],
  }]));
  static NUMERIC_KEYS = [raw2b.TAXABLE_VALUE, raw2b.IGST, raw2b.CGST, raw2b.SGST, raw2b.CESS];
  static SHEETS = {
    B2B: ['docdata', 'B2B', null], B2BA: ['docdata', 'B2BA', null], 'B2B-CDNR': ['docdata', 'CDNR', null], 'B2B-CDNRA': ['docdata', 'CDNRA', null],
    ECO: ['docdata', 'ECOM', null], ECOA: ['docdata', 'ECOMA', null], ISD: ['docdata', 'ISD', null], ISDA: ['docdata', 'ISDA', null],
    IMPG: ['docdata', 'IMPG', false], IMPGA: ['docdata', 'IMPG', true], IMPGSEZ: ['docdata', 'IMPGSEZ', false], IMPGSEZA: ['docdata', 'IMPGSEZ', true],
    'B2B (ITC Reversal)': ['itcrev', 'B2B', null], 'B2BA (ITC Reversal)': ['itcrev', 'B2BA', null], 'B2B-DNR': ['itcrev', 'CDNR', null], 'B2B-DNRA': ['itcrev', 'CDNRA', null],
    'B2B(Rejected)': ['docRejdata', 'B2B', null], 'B2BA(Rejected)': ['docRejdata', 'B2BA', null], 'B2B-CDNR(Rejected)': ['docRejdata', 'CDNR', null],
    'B2B-CDNRA(Rejected)': ['docRejdata', 'CDNRA', null], 'ECO(Rejected)': ['docRejdata', 'ECOM', null], 'ECOA(Rejected)': ['docRejdata', 'ECOMA', null],
    'ISD(Rejected)': ['docRejdata', 'ISD', null], 'ISDA(Rejected)': ['docRejdata', 'ISDA', null],
  };
  static ITC_SHEET_BLOCK = { 'ITC Available': raw2b.ITC_AVAILABLE, 'ITC not available': raw2b.ITC_NOT_AVAILABLE, 'ITC Reversal': raw2b.ITC_REVERSAL, 'ITC Rejected': raw2b.ITC_REJECTED };
  static ITC_TAX_COLUMNS = { igst: 4, cgst: 5, sgst: 6, cess: 7 };
  static ITC_BUCKETS = {
    'all other itc - supplies from registered persons other than reverse charge': raw2b.NON_REVERSE_CHARGE_SUPPLIES,
    'all other itc - supplies from registered persons other than reverse charge (ims)': raw2b.NON_REVERSE_CHARGE_SUPPLIES,
    'itc reversal on account of rule 37a': raw2b.NON_REVERSE_CHARGE_SUPPLIES,
    'inward supplies from isd': raw2b.ISD_SUPPLIES, 'inward supplies liable for reverse charge': raw2b.REVERSE_CHARGE_SUPPLIES,
    'import of goods': raw2b.IMPORTS, others: raw2b.CREDIT_NOTES,
  };
  static ITC_DETAILS = {
    'b2b - invoices': 'b2b', 'b2b - invoices (ims)': 'b2b', 'b2b - invoices (amendment)': 'b2ba', 'b2b - invoices (amendment) (ims)': 'b2ba',
    'b2b - debit notes': 'cdnr', 'b2b - debit notes (ims)': 'cdnr', 'b2b - credit notes (ims)': 'cdnr', 'b2b - credit notes - ims': 'cdnr',
    'b2b - debit notes (amendment)': 'cdnra', 'b2b - debit notes (amendment) (ims)': 'cdnra', 'b2b - credit notes (amendment) (ims)': 'cdnra',
    'b2b - credit notes (amendment) - ims': 'cdnra', 'b2b - credit notes (reverse charge)': 'cdnrrev', 'b2b - credit notes (reverse charge)(amendment)': 'cdnrarev',
    'isd - invoices': 'isd', 'isd - credit notes': 'isd', 'isd - invoices (amendment)': 'isda', 'isd - credit notes (amendment)': 'isda',
    'eco - documents': 'ecom', 'eco - documents (ims)': 'ecom', 'eco - documents (amendment)': 'ecoma', 'eco - documents (amendment) (ims)': 'ecoma',
    'impg - import of goods from overseas': 'impg', 'impg (amendment)': 'impga', 'impgsez - import of goods from sez': 'impgsez', 'impgsez (amendment)': 'impgasez',
  };

  async load() { await super.load(TEMPLATE_2B); }

  fill() {
    const C = this.constructor;
    const docdata = this.raw[raw2b.DOC_DATA] || {};
    const blocks = { docdata, itcrev: asSectionDict(docdata[raw2b.ITC_REVERSAL]), docRejdata: asSectionDict(this.raw[raw2b.DOC_REJECTED]) };
    let filled = false;
    for (const [sheet, [block, category, amended]] of Object.entries(C.SHEETS)) {
      let sources = this.sources(category, blocks[block][category.toLowerCase()] || []);
      if (amended !== null) sources = sources.filter((s) => (s[raw2b.IS_AMENDED] === 'Y') === amended);
      if (sources.length && this.render(sheet, (labels) => this.rowsFor(sheet, labels, sources))) filled = true;
    }
    const itcsumm = this.raw[raw2b.ITC_SUMMARY];
    if (itcsumm && Object.keys(itcsumm).length) {
      for (const sheet of Object.keys(C.ITC_SHEET_BLOCK)) if (this.sheet(sheet)) { this.fillItcSheet(sheet, itcsumm); filled = true; }
    }
    return filled;
  }

  sources(category, groups) {
    const [, docsKey] = SECTIONS_2B[category];
    const out = documents(groups, docsKey).map(([s, r]) => this.source(s, r));
    for (const s of out) if (s[raw2b.ITEMS]?.length) setItemTotals(s, s[raw2b.ITEMS], this.constructor.NUMERIC_KEYS);
    return out;
  }

  fillItcSheet(sheet, itcsumm) {
    const C = this.constructor; const block = itcsumm[C.ITC_SHEET_BLOCK[sheet]] || {}; const ws = this.sheet(sheet);
    let bucket = null;
    for (let r = 1; r <= ws.rowCount; r++) {
      const heading = normalizeLabel(ws.getCell(r, 2).value);
      const nb = C.ITC_BUCKETS[heading];
      if (nb) { bucket = nb; this.writeItcRow(ws, r, block[bucket]); } else if (bucket && C.ITC_DETAILS[heading]) this.writeItcRow(ws, r, (block[bucket] || {})[C.ITC_DETAILS[heading]]);
    }
  }

  writeItcRow(ws, r, values) {
    for (const [f, c] of Object.entries(this.constructor.ITC_TAX_COLUMNS)) { const cell = ws.getCell(r, c); cell.value = flt((values || {})[f]); cell.numFmt = this.constructor.NUMBER_FORMAT; }
  }

  fillReadme() {
    const ws = this.sheet('Read me'); if (!ws) return;
    const p = this.periods.at(-1); const gendt = this.raw[raw2b.GENERATION_DATE];
    this.setMerged(ws, 4, 3, financialYear(p)); this.setMerged(ws, 5, 3, monthName(p)); this.setMerged(ws, 6, 3, this.gstin);
    this.setMerged(ws, 7, 3, this.gstinNames.legal_name || ''); this.setMerged(ws, 8, 3, this.gstinNames.trade_name || '');
    this.setMerged(ws, 9, 3, gendt ? rawDateText(gendt) : '');
  }
}

// ---------------- GSTR-2A ----------------
const supplierName = (s, e) => s[raw2a.SUPPLIER_NAME] || e.names[s[raw2a.SUPPLIER_GSTIN]];
const ecomName = (s, e) => e.names[s[raw2a.ECOM_GSTIN]];
const suppliesReturned = (s) => pyRound((Number(s[raw2a.SUPPLY_VALUE]) || 0) - (Number(s[raw2a.TCS_TAXABLE_VALUE]) || 0), 2);
const isdColumn = (key, creditNote) => (s) => ((s[raw2a.ISD_DOC_TYPE] === 'ISDCN') === creditNote ? s[key] : undefined);
const SOURCE_PERIOD = '_period';

export class Gstr2aExcel extends GovReturnExporter {
  static RETURN_LABEL = 'GSTR-2A';
  static NUMERIC_KEYS = [raw2a.TAX_RATE, raw2a.TAXABLE_VALUE, raw2a.IGST, raw2a.CGST, raw2a.SGST, raw2a.CESS, raw2a.ISD_CESS];
  static FIELDS = {
    'gstin of supplier': raw2a.SUPPLIER_GSTIN, 'gstin of isd': raw2a.SUPPLIER_GSTIN, 'gstin of eco': raw2a.SUPPLIER_GSTIN,
    ...Object.fromEntries(['', ' of the supplier', ' of the eco', ' of the isd'].map((w) => [`trade/legal name${w}`, supplierName])),
    ...Object.fromEntries(['gstr-1/iff/gstr-1a/5', 'gstr-1/iff/gstr-1a'].flatMap((h) => [[`${h} filing status`, raw2a.GSTR_1_FILING_STATUS], [`${h} filing date`, raw2a.GSTR_1_FILING_DATE], [`${h} filing period`, raw2a.SUP_RETURN_PERIOD]])),
    'isd gstr-6 filing status': raw2a.GSTR_1_FILING_STATUS, 'gstr-3b filing status': raw2a.GSTR_3B_FILED, 'effective date of cancellation': raw2a.CANCEL_DATE,
    'document details | document number': raw2a.DOC_NUMBER, 'document details | document type': raw2a.INVOICE_TYPE,
    'document details | document date': raw2a.DOC_DATE, 'document details | document value': raw2a.DOC_VALUE,
    'invoice details | invoice number': raw2a.DOC_NUMBER, 'invoice details | invoice type': raw2a.INVOICE_TYPE,
    'invoice details | invoice date': raw2a.DOC_DATE, 'invoice details | invoice value': raw2a.DOC_VALUE,
    'credit note/debit note details | note type': raw2a.NOTE_TYPE, 'credit note/debit note details | note number': raw2a.NOTE_NUMBER,
    'credit note/debit note details | note supply type': raw2a.INVOICE_TYPE, 'credit note/debit note details | note date': raw2a.NOTE_DATE,
    'credit note/debit note details | note value': raw2a.DOC_VALUE,
    'place of supply': [raw2a.POS, stateFromCode], 'supply attract reverse charge': raw2a.REVERSE_CHARGE,
    'tax period in which amended': raw2a.OTHER_PERIOD, 'original tax period in which reported': raw2a.OTHER_PERIOD,
    'tax period in which reported earlier': raw2a.OTHER_PERIOD, 'amendment made, if any': raw2a.AMEND_TYPE,
    source: raw2a.IRN_SOURCE, irn: raw2a.IRN, 'irn date': raw2a.IRN_DATE, 'eligibility of itc': raw2a.ITC_ELIGIBILITY,
    'isd document type': raw2a.ISD_DOC_TYPE,
    'isd invoice number': isdColumn(raw2a.ISD_DOC_NUMBER, false), 'isd invoice date': isdColumn(raw2a.ISD_DOC_DATE, false),
    'isd credit note number': isdColumn(raw2a.ISD_DOC_NUMBER, true), 'isd credit note date': isdColumn(raw2a.ISD_DOC_DATE, true),
    'original invoice number': raw2a.ORIGINAL_INVOICE_NUMBER, 'original invoice date': raw2a.ORIGINAL_INVOICE_DATE,
    'input tax distribution by isd | integrated tax': raw2a.IGST, 'input tax distribution by isd | central tax': raw2a.CGST,
    'input tax distribution by isd | state/ut tax': raw2a.SGST, 'input tax distribution by isd | cess': raw2a.ISD_CESS,
    'reference date (icegate)': raw2a.ICEGATE_REF_DATE, 'port code': raw2a.PORT_CODE,
    'bill of entry details | number': raw2a.BOE_NUMBER, 'bill of entry details | date': raw2a.BOE_DATE,
    'bill of entry details | taxable value': raw2a.TAXABLE_VALUE, 'amount of tax | integrated tax': raw2a.IGST, 'amount of tax | cess': raw2a.CESS,
    'amended (yes)': raw2a.IS_AMENDED, 'amended(yes)': raw2a.IS_AMENDED, rate: raw2a.TAX_RATE, 'taxable value': raw2a.TAXABLE_VALUE,
    'tax amount | integrated tax': raw2a.IGST, 'tax amount | central tax': raw2a.CGST, 'tax amount | state/ut tax': raw2a.SGST,
    'tax amount | state tax': raw2a.SGST, 'tax amount | cess': raw2a.CESS, 'tax amount | cess amount': raw2a.CESS,
  };
  static ORIGINAL_FIELDS = {
    'invoice number': raw2a.ORIGINAL_DOC_NUMBER, 'invoice date': raw2a.ORIGINAL_DOC_DATE, 'note type': raw2a.NOTE_TYPE,
    'note number': raw2a.ORIGINAL_NOTE_NUMBER, 'note date': raw2a.ORIGINAL_NOTE_DATE,
  };
  static SHEET_FIELDS = {
    ECOA: { 'original details | document number': raw2a.ORIGINAL_DOC_NUMBER, 'original details | document date': raw2a.ORIGINAL_DOC_DATE },
    TDS: {
      'gstin of deductor': raw2a.DEDUCTOR_GSTIN, "deductor's name": raw2a.DEDUCTOR_NAME, 'tax period of gstr 7': raw2a.DEDUCTION_MONTH,
      'taxable value': raw2a.DEDUCTED_VALUE, 'amount of tax deducted by deductors | integrated tax': raw2a.IGST,
      'amount of tax deducted by deductors | central tax': raw2a.CGST, 'amount of tax deducted by deductors | state/ut tax': raw2a.SGST,
    },
    TCS: {
      'gstin of e-com. operator': raw2a.ECOM_GSTIN, "e-com. operator's name": ecomName, 'tax period of gstr 8': SOURCE_PERIOD,
      'gross value of supplies': raw2a.SUPPLY_VALUE, 'value of supplies returned': suppliesReturned, 'net amount liable for tcs': raw2a.TCS_TAXABLE_VALUE,
      'total tcs amount | integrated tax': raw2a.IGST, 'total tcs amount | central tax': raw2a.CGST, 'total tcs amount | state/ut tax': raw2a.SGST,
    },
  };
  static SUPPLIER_ALIASES = { IMPGSEZ: { [raw2a.SUPPLIER_GSTIN]: raw2a.SEZ_GSTIN, [raw2a.SUPPLIER_NAME]: raw2a.SEZ_TRADE_NAME } };
  static SHEETS = {
    B2B: ['B2B', raw2a.INVOICES, raw2a.ITEMS], B2BA: ['B2BA', raw2a.INVOICES, raw2a.ITEMS], CDNR: ['CDNR', raw2a.NOTES, raw2a.ITEMS],
    CDNRA: ['CDNRA', raw2a.NOTES, raw2a.ITEMS], ECO: ['ECOM', raw2a.INVOICES, raw2a.ITEMS], ECOA: ['ECOMA', raw2a.INVOICES, raw2a.ITEMS],
    ISD: ['ISD', raw2a.ISD_DOCS, ''], ISDA: null, TDS: ['TDS', '', ''], TDSA: null, TCS: ['TCS', '', ''], IMPG: ['IMPG', '', ''], 'IMPG SEZ': ['IMPGSEZ', '', ''],
  };
  static NUMBER_LABELS = ['invoice number', 'note number', 'document number'];

  /** @param {object} o  plus names: {gstin: name} for suppliers (from inward supplies / GSTIN cache) */
  constructor(o) { super(o); this.supplierNames = o.supplierNames || {}; }
  async load() { await super.load(TEMPLATE_2A); }
  /** 2A raw: cdn/cdna arrive under their portal keys */
  static rawSections(raw) { raw = raw || {}; return { ...raw, ...(raw.cdn && { cdnr: raw.cdn }), ...(raw.cdna && { cdnra: raw.cdna }) }; }

  fill() {
    this.names = this.supplierNames;
    let filled = false;
    for (const [sheet, spec] of Object.entries(this.constructor.SHEETS)) {
      if (!spec) continue;
      const [category, listKey, itemKey] = spec;
      const groups = this.sectionGroups(category);
      if (groups.length && this.render(sheet, (labels) => this.buildRows(sheet, groups, listKey, itemKey, labels))) filled = true;
    }
    return filled;
  }

  sectionGroups(category) {
    const alias = this.constructor.SUPPLIER_ALIASES[category] || {};
    return Object.entries(this.rawByPeriod).flatMap(([period, raw]) => (Gstr2aExcel.rawSections(raw)[category.toLowerCase()] || [])
      .map((g) => ({ [SOURCE_PERIOD]: period, ...g, ...Object.fromEntries(Object.entries(alias).map(([k, src]) => [k, g[src]])) })));
  }

  buildRows(sheet, groups, listKey, itemKey, labels) {
    const sources = []; const totals = [];
    for (const [supplier, record] of documents(groups, listKey)) {
      if (!itemKey) { sources.push(this.source(supplier, record)); continue; }
      const items = (record[itemKey] || []).map((e) => e[raw2a.ITEM_DETAILS] ?? e);
      sources.push(...items.map((it) => this.source(supplier, record, it)));
      sources.push(this.source(supplier, record, setItemTotals({}, items, this.constructor.NUMERIC_KEYS)));
      totals.push(sources.length - 1);
      sources.push(null);
    }
    const rows = this.rowsFor(sheet, labels, sources);
    for (const i of totals) {
      for (const label of Object.values(labels)) {
        const [base, isOriginal] = splitLabel(label);
        if (base === 'rate') rows[i][label] = '-';
        else if (!isOriginal && this.constructor.NUMBER_LABELS.some((n) => base.endsWith(n)) && rows[i][label] !== null && rows[i][label] !== undefined) rows[i][label] = `${rows[i][label]}-Total`;
      }
    }
    return rows;
  }

  fillReadme() {
    const ws = this.sheet('Read me'); if (!ws) return;
    const p = this.periods.at(-1);
    ws.getCell(2, 3).value = this.gstin; ws.getCell(3, 3).value = this.gstinNames.legal_name || ''; ws.getCell(4, 3).value = this.gstinNames.trade_name || '';
    ws.getCell(2, 5).value = p; ws.getCell(3, 5).value = financialYear(p); ws.getCell(4, 5).value = this.syncedOn || '';
  }
}

/** Convenience: raw 2B JSON (portal `data`) per period -> {name, buffer} or null when empty */
export async function exportGstr2b({ gstin, periods, rawByPeriod, names, maxRow }) {
  const x = new Gstr2bExcel({ gstin, periods, rawByPeriod, names }); x.maxRow = maxRow; await x.load(); return x.build();
}
export async function exportGstr2a({ gstin, periods, rawByPeriod, names, supplierNames, syncedOn }) {
  const x = new Gstr2aExcel({ gstin, periods, rawByPeriod, names, supplierNames }); x.syncedOn = syncedOn; await x.load(); return x.build();
}
