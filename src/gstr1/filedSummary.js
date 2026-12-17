/**
 * Summary of a filed GSTR-1 as the portal reports it (RETSUM), and the overview built from it.
 * Port of utils/gstr_1/sections/summary.py (to_canonical, to_overview). Verified against upstream.
 */
import F, { Category, SubCategory, DocField as doc } from './fields.js';
import { pick, remap, sumMoney } from './sections/shared.js';

const AMENDED = '(Amended)';
const KEYS = {
  sec_nm: doc.DESCRIPTION, typ: doc.DESCRIPTION, ttl_rec: 'no_of_records', ttl_val: 'total_document_value',
  ttl_igst: doc.IGST, ttl_cgst: doc.CGST, ttl_sgst: doc.SGST, ttl_cess: doc.CESS, ttl_tax: doc.TAXABLE_VALUE,
  act_val: 'actual_document_value', act_igst: 'actual_igst', act_sgst: 'actual_sgst', act_cgst: 'actual_cgst', act_cess: 'actual_cess', act_tax: 'actual_taxable_value',
  ttl_expt_amt: `total_${doc.EXEMPTED_AMOUNT}`, ttl_ngsup_amt: `total_${doc.NON_GST_AMOUNT}`, ttl_nilsup_amt: `total_${doc.NIL_RATED_AMOUNT}`,
  ttl_doc_issued: doc.TOTAL_COUNT, ttl_doc_cancelled: doc.CANCELLED_COUNT,
};
const NIL_AMOUNTS = ['ttl_expt_amt', 'ttl_nilsup_amt', 'ttl_ngsup_amt'];
const A = (v) => `${v} ${AMENDED}`;
export const SECTION_NAMES = {
  AT: Category.AT, B2B_4A: SubCategory.B2B_REGULAR, B2B_4B: SubCategory.B2B_REVERSE_CHARGE, B2B_6C: SubCategory.DE,
  B2B_SEZWOP: SubCategory.SEZWOP, B2B_SEZWP: SubCategory.SEZWP, B2B: Category.B2B, B2CL: Category.B2CL, B2CS: Category.B2CS,
  TXPD: Category.TXP, EXP: Category.EXP, CDNR: Category.CDNR, CDNUR: Category.CDNUR, SUPECOM: Category.SUPECOM,
  ECOM: 'ECOM', ECOM_REG: 'ECOM_REG', ECOM_DE: 'ECOM_DE', ECOM_SEZWOP: 'ECOM_SEZWOP', ECOM_SEZWP: 'ECOM_SEZWP', ECOM_UNREG: 'ECOM_UNREG',
  ATA: A(Category.AT), B2BA_4A: A(SubCategory.B2B_REGULAR), B2BA_4B: A(SubCategory.B2B_REVERSE_CHARGE), B2BA_6C: A(SubCategory.DE),
  B2BA_SEZWOP: A(SubCategory.SEZWOP), B2BA_SEZWP: A(SubCategory.SEZWP), B2BA: A(Category.B2B), B2CLA: A(Category.B2CL), B2CSA: A(Category.B2CS),
  TXPDA: A(Category.TXP), EXPA: A(Category.EXP), CDNRA: A(Category.CDNR), CDNURA: A(Category.CDNUR), SUPECOMA: A(Category.SUPECOM),
  ECOMA: 'ECOMA', ECOMA_REG: 'ECOMA_REG', ECOMA_DE: 'ECOMA_DE', ECOMA_SEZWOP: 'ECOMA_SEZWOP', ECOMA_SEZWP: 'ECOMA_SEZWP', ECOMA_UNREG: 'ECOMA_UNREG',
  HSN: Category.HSN, HSN_B2B: SubCategory.HSN_B2B, HSN_B2C: SubCategory.HSN_B2C, NIL: Category.NIL_EXEMPT, DOC_ISSUE: Category.DOC_ISSUE, TTL_LIAB: 'Total Liability',
};
const SUBSECTION_NAMES = {
  SUPECOM: { SUPECOM_14A: SubCategory.SUPECOM_52, SUPECOM_14B: SubCategory.SUPECOM_9_5 },
  SUPECOMA: { SUPECOM_14A: A(SubCategory.SUPECOM_52), SUPECOM_14B: A(SubCategory.SUPECOM_9_5), SUPECOMA_14A: A(SubCategory.SUPECOM_52), SUPECOMA_14B: A(SubCategory.SUPECOM_9_5) },
  EXP: { EXPWP: SubCategory.EXPWP, EXPWOP: SubCategory.EXPWOP },
  EXPA: { EXPWP: A(SubCategory.EXPWP), EXPWOP: A(SubCategory.EXPWOP) },
};
const TOTAL_FIELDS = ['no_of_records', doc.IGST, doc.CGST, doc.SGST, doc.CESS, doc.TAXABLE_VALUE];

function readRow(entry) {
  const row = pick(entry, KEYS);
  remap(row, doc.DESCRIPTION, SECTION_NAMES);
  if (entry.sec_nm === 'DOC_ISSUE') row.no_of_records = entry.net_doc_issued ?? 0;
  else if (entry.sec_nm === 'NIL') row[doc.TAXABLE_VALUE] = sumMoney(entry, NIL_AMOUNTS);
  return row;
}

/** to_canonical: RETSUM sec_sum list -> {summary: {description: row}} ({} for the older API without breakdowns) */
export function retsumToCanonical(govData) {
  const out = {};
  for (const entry of govData) {
    const section = entry.sec_nm;
    out[SECTION_NAMES[section] ?? section] = readRow(entry);
    if (!(section in SUBSECTION_NAMES)) continue;
    const subs = entry.sub_sections || [];
    if (!subs.length) return {};
    for (const sub of subs) {
      const row = readRow(sub);
      const code = sub.typ || sub.sec_nm;
      row[doc.DESCRIPTION] = SUBSECTION_NAMES[section][code] ?? code;
      out[row[doc.DESCRIPTION]] = row;
    }
  }
  return { summary: out };
}

const totalOf = (row) => sumMoney(row, TOTAL_FIELDS);
const NOT_TAXABLE = new Set(F.SUBCATEGORIES_NOT_CONSIDERED_IN_TOTAL_TAXABLE_VALUE);
const NOT_TAX = new Set(F.SUBCATEGORIES_NOT_CONSIDERED_IN_TOTAL_TAX);

/** to_overview: the indented overview for a filed return */
export function retsumOverview(rows) {
  if (!rows?.length) return [];
  const out = []; const amended = Object.fromEntries(TOTAL_FIELDS.map((f) => [f, 0]));
  const by = Object.fromEntries(rows.map((r) => [r[doc.DESCRIPTION], r]));
  for (const [category, subs] of Object.entries(F.CATEGORY_SUB_CATEGORY_MAPPING)) {
    if (!(category in by)) continue;
    for (const f of TOTAL_FIELDS) amended[f] += (by[A(category)] || {})[f] || 0;
    if (totalOf(by[category]) === 0) continue;
    out.push({ ...by[category], indent: 0 });
    for (const sub of subs) {
      if (!(sub in by) || totalOf(by[sub]) === 0) continue;
      out.push({ ...by[sub], indent: 1, consider_in_total_taxable_value: !NOT_TAXABLE.has(sub), consider_in_total_tax: !NOT_TAX.has(sub) });
    }
  }
  if (totalOf(amended) !== 0) {
    out.push({ [doc.DESCRIPTION]: 'Net Liability from Amendments', ...amended, indent: 0, consider_in_total_taxable_value: true, consider_in_total_tax: true, no_of_records: 0 });
  }
  return out;
}

/** summarize_retsum_data for a portal RETSUM response (its sec_sum list) */
export const summarizeFiledGstr1 = (secSum) => retsumOverview(Object.values(retsumToCanonical(secSum).summary || {}));
