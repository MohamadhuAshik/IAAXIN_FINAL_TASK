/**
 * Invoice Management System (IMS): download mapping, actions, and the save/reset upload payload.
 * Port of utils/gstr_2/ims.py (IMS, IMSB2B, IMSB2BA, IMSB2BDN, IMSB2BDNA, IMSB2BCN, IMSB2BCNA),
 * doctype/gst_invoice_management_system update_action / get_data_for_upload and
 * gst_inward_supply update_previous_ims_action. Verified on upstream's data/test_ims.json + variants.
 */
import { createRequire } from 'node:module';
import { ACTION_MAP, GST_CATEGORY_MAP, STATE_NUMBERS } from '../constants/index.js';
import { DocField as doc2 } from '../gstr2/fields.js';
import { parseDatetime } from '../gstr2/dates.js';
import { take } from '../gstr2/sections.js';
import { createInwardSupply } from '../gstr2/importer.js';
import { getInwardSupplyFilters } from '../gstr2/transactions.js';
import { bankersRoundingLegacy } from '../util/rounding.js';
import { GstValidationError } from '../errors.js';
import { setItcClaimPeriodOnImsAction } from '../itc/claimPeriod.js';

const F = createRequire(import.meta.url)('./fields.json');
const doc = { ...doc2, ...F.DocField };
const raw = F.RawField;
export const CLASSIFICATION_MAP = F.CLASSIFICATION_MAP;
const STATES = Object.fromEntries(Object.entries(STATE_NUMBERS).map(([n, num]) => [num, `${num}-${n}`]));
const REVERSE_ACTION = Object.fromEntries(Object.entries(ACTION_MAP).map(([c, v]) => [v, c]));
const REVERSE_GST_CATEGORY = Object.fromEntries(Object.entries(GST_CATEGORY_MAP).map(([c, v]) => [v, c]));
const mapped = (v, table) => (v !== null && v !== undefined && Object.hasOwn(table, v) ? table[v] : null);
const flt = (v, p) => { const n = Number(v) || 0; return p === undefined ? n : bankersRoundingLegacy(n, p); };
/** frappe format_date(date, "dd-mm-yyyy") on our "YYYY-MM-DD[ HH:MM:SS]" strings */
const ddmmyyyy = (d) => { if (!d) return ''; const [y, m, dd] = String(d).slice(0, 10).split('-'); return `${dd}-${m}-${y}`; };

const INVOICE_KEYS = {
  [raw.SUPPLIER_GSTIN]: doc.SUPPLIER_GSTIN, [raw.SUP_RETURN_PERIOD]: doc.SUP_RETURN_PERIOD, [raw.SUP_RETURN_FORM]: doc.SUPPLIER_RETURN_FORM,
  [raw.DOC_VALUE]: doc.DOC_VALUE, [raw.TAXABLE_VALUE]: doc.TAXABLE_VALUE, [raw.IGST]: doc.IGST, [raw.CGST]: doc.CGST, [raw.SGST]: doc.SGST,
  [raw.CESS]: doc.CESS, [raw.REMARKS]: doc.REMARKS,
};

/** Category behaviour: note vs invoice numbering, amendments, whether ITC reduction is declared */
const CATS = {
  B2B: { note: false, amended: false, emits: false },
  B2BA: { note: false, amended: true, emits: true },
  B2BDN: { note: true, amended: false, emits: false },
  B2BDNA: { note: true, amended: true, emits: true, originalDocType: 'Debit Note' },
  B2BCN: { note: true, amended: false, emits: true },
  B2BCNA: { note: true, amended: true, emits: true, originalDocType: 'Credit Note' }, // IMSB2BCNA(IMSB2BDNA)
};

export class ImsCategory {
  constructor(category, { company = '', gstin }) {
    if (!CATS[category]) throw new GstValidationError('IMS_CATEGORY', `Unknown IMS category ${category}`);
    Object.assign(this, { category, company, gstin, ...CATS[category] });
  }

  declaredReversal(declared, supplier, itcRedReq) {
    if (this.emits && itcRedReq !== 'N' && (declared === null || declared === undefined)) return supplier;
    return declared ?? null;
  }

  /** IMS.get_transaction: portal invoice -> inward supply fields */
  getTransaction(inv) {
    const [classification, docType] = CLASSIFICATION_MAP[this.category];
    const itcRed = inv[raw.ITC_REDUCTION_REQUIRED];
    const t = take(inv, INVOICE_KEYS);
    Object.assign(t, {
      [doc.CLASSIFICATION]: classification, [doc.DOC_TYPE]: docType, [doc.COMPANY]: this.company, [doc.COMPANY_GSTIN]: this.gstin,
      [doc.FROM_IMS]: 1, [doc.SUPPLY_TYPE]: mapped(inv[raw.SUPPLY_TYPE], GST_CATEGORY_MAP), [doc.POS]: mapped(inv[raw.POS], STATES),
      [doc.PREVIOUS_IMS_ACTION]: mapped(inv[raw.ACTION], ACTION_MAP),
      [doc.IS_PENDING_ACTION_ALLOWED]: inv[raw.PENDING_ACTION_BLOCKED] === 'N',
      [doc.IS_SUPPLIER_RETURN_FILED]: inv[raw.SUP_FILING_STATUS] === 'Not Filed' ? 0 : 1,
      [doc.ITC_REDUCTION_REQUIRED]: itcRed === 'Y' ? 1 : 0,
      [doc.IS_ITC_REDUCTION_BLOCKED]: inv[raw.ITC_REDUCTION_BLOCKED] === 'Y' ? 1 : 0,
      [doc.IS_REMARKS_BLOCKED]: inv[raw.REMARKS_BLOCKED] === 'Y' ? 1 : 0,
      [doc.DECLARED_IGST]: this.declaredReversal(inv[raw.DECLARED_IGST], inv[raw.IGST], itcRed),
      [doc.DECLARED_CGST]: this.declaredReversal(inv[raw.DECLARED_CGST], inv[raw.CGST], itcRed),
      [doc.DECLARED_SGST]: this.declaredReversal(inv[raw.DECLARED_SGST], inv[raw.SGST], itcRed),
      [doc.DECLARED_CESS]: this.declaredReversal(inv[raw.DECLARED_CESS], inv[raw.CESS], itcRed),
    });
    // get_invoice_details
    t[doc.BILL_NO] = inv[this.note ? raw.NOTE_NUMBER : raw.DOC_NUMBER] ?? null;
    t[doc.BILL_DATE] = parseDatetime(inv[this.note ? raw.NOTE_DATE : raw.DOC_DATE], true);
    if (this.amended) {
      t[doc.ORIGINAL_BILL_NO] = inv[this.note ? raw.ORIGINAL_NOTE_NUMBER : raw.ORIGINAL_DOC_NUMBER] ?? null;
      t[doc.ORIGINAL_BILL_DATE] = parseDatetime(inv[this.note ? raw.ORIGINAL_NOTE_DATE : raw.ORIGINAL_DOC_DATE], true);
      t[doc.IS_AMENDED] = true;
      if (this.originalDocType) t[doc.ORIGINAL_DOC_TYPE] = this.originalDocType;
    }
    return t;
  }

  /** convert_data_to_gov_format + get_category_details: stored row -> upload JSON */
  toGov(src) {
    const inv = { ...src };
    for (const f of ['cgst', 'sgst', 'igst', 'cess', 'taxable_value']) inv[f] = Math.abs(flt(inv[f]));
    const data = {
      [raw.SUPPLIER_GSTIN]: inv[doc.SUPPLIER_GSTIN] ?? null, [raw.SUPPLY_TYPE]: mapped(inv[doc.SUPPLY_TYPE], REVERSE_GST_CATEGORY),
      [raw.SUP_RETURN_FORM]: inv[doc.SUPPLIER_RETURN_FORM] ?? null, [raw.SUP_RETURN_PERIOD]: inv[doc.SUP_RETURN_PERIOD] ?? null,
      [raw.DOC_VALUE]: inv[doc.DOC_VALUE] ?? null, [raw.POS]: mapped(inv[doc.POS].split('-')[1], STATE_NUMBERS),
      [raw.PREVIOUS_ACTION]: mapped(inv[doc.PREVIOUS_IMS_ACTION], REVERSE_ACTION),
      [raw.IGST]: inv[doc.IGST], [raw.CGST]: inv[doc.CGST], [raw.SGST]: inv[doc.SGST], [raw.CESS]: inv[doc.CESS], [raw.TAXABLE_VALUE]: inv[doc.TAXABLE_VALUE],
    };
    if (inv[doc.IMS_ACTION] !== 'No Action') data[raw.ACTION] = mapped(inv[doc.IMS_ACTION], REVERSE_ACTION);
    // set_itc_reduction
    if (['Accepted', 'Rejected', 'Pending'].includes(inv[doc.IMS_ACTION]) && inv[doc.REMARKS] && !inv[doc.IS_REMARKS_BLOCKED]) data[raw.REMARKS] = inv[doc.REMARKS];
    if (this.emits && inv[doc.IMS_ACTION] === 'Accepted' && !inv[doc.IS_ITC_REDUCTION_BLOCKED]) {
      const declared = {
        [raw.DECLARED_IGST]: flt(inv[doc.DECLARED_IGST]), [raw.DECLARED_CGST]: flt(inv[doc.DECLARED_CGST]),
        [raw.DECLARED_SGST]: flt(inv[doc.DECLARED_SGST]), [raw.DECLARED_CESS]: flt(inv[doc.DECLARED_CESS]),
      };
      if (!Object.values(declared).some(Boolean)) data[raw.ITC_REDUCTION_REQUIRED] = 'N';
      else {
        data[raw.ITC_REDUCTION_REQUIRED] = 'Y';
        const supplier = [inv[doc.IGST], inv[doc.CGST], inv[doc.SGST], inv[doc.CESS]];
        if (Object.values(declared).some((d, i) => flt(d, 2) !== flt(supplier[i], 2))) Object.assign(data, declared);
      }
    }
    // get_category_details
    if (this.note) Object.assign(data, { [raw.NOTE_NUMBER]: inv[doc.BILL_NO] ?? null, [raw.NOTE_DATE]: ddmmyyyy(inv[doc.BILL_DATE]) });
    else Object.assign(data, { [raw.DOC_NUMBER]: inv[doc.BILL_NO] ?? null, [raw.DOC_DATE]: ddmmyyyy(inv[doc.BILL_DATE]) });
    if (this.amended) {
      if (this.note) Object.assign(data, { [raw.ORIGINAL_NOTE_NUMBER]: inv[doc.ORIGINAL_BILL_NO] ?? null, [raw.ORIGINAL_NOTE_DATE]: ddmmyyyy(inv[doc.ORIGINAL_BILL_DATE]) });
      else Object.assign(data, { [raw.ORIGINAL_DOC_NUMBER]: inv[doc.ORIGINAL_BILL_NO] ?? null, [raw.ORIGINAL_DOC_DATE]: ddmmyyyy(inv[doc.ORIGINAL_BILL_DATE]) });
    }
    return data;
  }
}

/** IMS download -> gst_inward_supply (IMS.create_transactions for every category) */
export async function importIms(repo, orgId, { gstin, company = '' }, json) {
  const stats = { created: 0, deleted: 0, warnings: [] };
  for (const category of Object.keys(CATS)) {
    const [classification, docType] = CLASSIFICATION_MAP[category];
    const scope = { company_gstin: gstin, classification, doc_type: docType };
    // reset_previous_ims_action
    await repo.updateInwardSupplies(orgId, await repo.listInwardSupplyKeys(orgId, scope), { previous_ims_action: '', is_declaration_pending_upload: 0 });
    // get_existing_transactions: IMS-only rows whose supplier has not filed
    const existing = new Set(await repo.listInwardSupplyKeys(orgId, { ...scope, is_downloaded_from_2b: { $in: [0, null] }, is_downloaded_from_2a: { $in: [0, null] }, is_downloaded_from_ims: 1, is_supplier_return_filed: 0 }));
    const h = new ImsCategory(category, { company, gstin });
    for (const inv of json[category.toLowerCase()] || []) {
      const key = await createInwardSupply(repo, orgId, h.getTransaction(inv), stats.warnings);
      existing.delete(key); stats.created++;
    }
    for (const k of existing) { await repo.deleteInwardSupply(orgId, k); stats.deleted++; }
  }
  return stats;
}

/** GSTInvoiceManagementSystem.update_action */
export async function updateImsAction(repo, orgId, keys, action, imsPeriod = null) {
  if (!['Accepted', 'Rejected', 'Pending', 'No Action'].includes(action)) throw new GstValidationError('IMS_ACTION', 'action must be Accepted, Rejected, Pending or No Action');
  for (const k of keys) {
    const r = await repo.getInwardSupply(orgId, k);
    if (!r) continue;
    const patch = { ims_action: action };
    if (!r.link_name) {
      if (action === 'Rejected') Object.assign(patch, { previous_action: r.action ?? null, action: 'Ignore' });
      else if (r.ims_action === 'Rejected') patch.action = r.previous_action ?? null;
    }
    await repo.updateInwardSupplies(orgId, [k], patch);
  }
  await setItcClaimPeriodOnImsAction(repo, orgId, keys, action, imsPeriod);
}

const CATEGORY_BY_KEY = { Invoice_0: 'B2B', Invoice_1: 'B2BA', 'Debit Note_0': 'B2BDN', 'Debit Note_1': 'B2BDNA', 'Credit Note_0': 'B2BCN', 'Credit Note_1': 'B2BCNA' };

/** get_data_for_upload: 'save' = rows whose action changed (or declaration pending); 'reset' = changed back to No Action */
export async function getImsUploadData(repo, orgId, gstin, requestType = 'save') {
  const rows = (await repo.listInwardSupplies(orgId, { company_gstin: gstin, is_downloaded_from_ims: 1 }))
    .filter((r) => (r.ims_action ?? null) !== (r.previous_ims_action ?? null) || r.is_declaration_pending_upload === 1)
    .filter((r) => (requestType === 'save' ? r.ims_action !== 'No Action' : r.ims_action === 'No Action'));
  const out = {};
  for (const r of rows) {
    const cat = CATEGORY_BY_KEY[`${r.doc_type}_${r.is_amended ? 1 : 0}`];
    if (!cat) continue;
    (out[cat.toLowerCase()] ||= []).push(new ImsCategory(cat, { gstin }).toGov(r));
  }
  return out;
}

/** After a successful upload: previous_ims_action := ims_action, except invoices the portal rejected */
export async function markImsUploaded(repo, orgId, gstin, uploaded, errorReport = []) {
  const errors = new Set();
  for (const s of errorReport) for (const inv of s[raw.INVOICES] || []) errors.add(`${inv[raw.DOC_NUMBER]}_${s[raw.SUPPLIER_GSTIN]}`);
  for (const [cat, invoices] of Object.entries(uploaded)) {
    const h = new ImsCategory(cat.toUpperCase(), { gstin });
    for (const inv of invoices) {
      const t = h.getTransaction(inv);
      if (errors.has(`${t.bill_no}_${t.supplier_gstin}`)) continue;
      const found = await repo.findInwardSupply(orgId, { ...getInwardSupplyFilters(t), company_gstin: gstin });
      if (found) await repo.updateInwardSupplies(orgId, [found._key], { previous_ims_action: found.ims_action || 'No Action', is_declaration_pending_upload: 0 });
    }
  }
}
