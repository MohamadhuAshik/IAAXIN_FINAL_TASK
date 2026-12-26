/**
 * GSTR-1 vs GSTR-3B Outward Reconciliation (Phase 3, Build Plan #21 / Gap #46).
 * Compares outward taxable value and tax liability (IGST, CGST, SGST, Cess) between
 * GSTR-1 (filed/saved log or computed books) and GSTR-3B Table 3.1/3.1.1 so mismatches
 * that trigger DRC-01B / ASMT-10 notices are caught before filing.
 */
import { bankersRoundingLegacy } from '../util/rounding.js';
import { validateGstin } from '../gstin.js';
import { GstValidationError } from '../errors.js';
import { SubCategory } from '../gstr1/fields.js';
import { buildGstr1 } from '../gstr1/json.js';
import { summarizeGstr1 } from '../gstr1/summary.js';
import { storeShape } from '../exports/gstr1Excel.js';
import { buildGstr3b } from '../gstr3b/gstr3b.js';
import { assertPeriod } from '../service/calendar.js';

const r2 = (v) => bankersRoundingLegacy(Number(v) || 0, 2);
const HEADS = ['taxable_value', 'igst', 'cgst', 'sgst', 'cess'];
const emptyTotals = () => ({ taxable_value: 0, igst: 0, cgst: 0, sgst: 0, cess: 0, total_tax: 0 });

const ZERO_RATED_SUBS = new Set([
  SubCategory.EXPWP,
  SubCategory.EXPWOP,
  SubCategory.SEZWP,
  SubCategory.SEZWOP,
]);

const TAXABLE_SUBS = new Set([
  SubCategory.B2B_REGULAR,
  SubCategory.B2B_REVERSE_CHARGE,
  SubCategory.DE,
  SubCategory.B2CL,
  SubCategory.B2CS,
  SubCategory.CDNR,
  SubCategory.CDNUR,
  SubCategory.AT,
  SubCategory.TXP,
]);

function addInto(target, row, includeTax = true) {
  target.taxable_value = r2(target.taxable_value + (Number(row.taxable_value) || 0));
  if (includeTax) {
    target.igst = r2(target.igst + (Number(row.igst) || 0));
    target.cgst = r2(target.cgst + (Number(row.cgst) || 0));
    target.sgst = r2(target.sgst + (Number(row.sgst) || 0));
    target.cess = r2(target.cess + (Number(row.cess) || 0));
  }
  target.total_tax = r2(target.igst + target.cgst + target.sgst + target.cess);
}

function normalizeSummaryRow(row) {
  return {
    taxable_value: Number(row.total_taxable_value) || 0,
    igst: Number(row.total_igst_amount) || 0,
    cgst: Number(row.total_cgst_amount) || 0,
    sgst: Number(row.total_sgst_amount) || 0,
    cess: Number(row.total_cess_amount) || 0,
  };
}

function addSubcategoryInto(buckets, desc, vals, includeTax = true) {
  if (ZERO_RATED_SUBS.has(desc)) {
    addInto(buckets.osup_zero, vals, includeTax);
  } else if (desc === SubCategory.NIL_EXEMPT) {
    addInto(buckets.osup_nil_nongst, vals, false);
  } else if (desc === SubCategory.SUPECOM_9_5) {
    addInto(buckets.eco_9_5, vals, includeTax);
  } else if (TAXABLE_SUBS.has(desc)) {
    addInto(buckets.osup_det, vals, includeTax);
  }
}

function bucketGstr1Rows(summaryRows, rawBooks1 = null) {
  const buckets = {
    osup_det: emptyTotals(),
    osup_zero: emptyTotals(),
    osup_nil_nongst: emptyTotals(),
    eco_9_5: emptyTotals(),
  };

  for (const row of summaryRows || []) {
    if (row.indent !== 1) continue;
    addSubcategoryInto(buckets, row.description, normalizeSummaryRow(row), row.consider_in_total_tax !== false);
  }

  // QRMP (Quarterly) moves some or all outward subcategories into quarterly arrays (summarized at indent 0);
  // fold them back into their outward buckets so QRMP periods compare cleanly against GSTR-3B.
  if (rawBooks1) {
    for (const qKey of ['already_included_docs_for_quarterly', 'excluded_docs_for_quarterly']) {
      for (const r of rawBooks1[qKey] || []) {
        if (!r?.sub_category) continue;
        addSubcategoryInto(buckets, r.sub_category, normalizeSummaryRow(r), true);
      }
    }
  }

  return buckets;
}

function read3bNode(node = {}) {
  return {
    taxable_value: Number(node.txval) || 0,
    igst: Number(node.iamt) || 0,
    cgst: Number(node.camt) || 0,
    sgst: Number(node.samt) || 0,
    cess: Number(node.csamt) || 0,
  };
}

function bucketGstr3bJson(json = {}) {
  const sup = json.sup_details || {};
  const eco = json.eco_dtls || {};

  const buckets = {
    osup_det: emptyTotals(),
    osup_zero: emptyTotals(),
    osup_nil_nongst: emptyTotals(),
    eco_9_5: emptyTotals(),
    rcm_inward: emptyTotals(),
  };

  addInto(buckets.osup_det, read3bNode(sup.osup_det), true);
  addInto(buckets.osup_zero, read3bNode(sup.osup_zero), true);
  addInto(buckets.osup_nil_nongst, read3bNode(sup.osup_nil_exmp), false);
  addInto(buckets.osup_nil_nongst, read3bNode(sup.osup_nongst), false);
  addInto(buckets.eco_9_5, read3bNode(eco.eco_reg_sup), true);
  addInto(buckets.rcm_inward, read3bNode(sup.isup_rev), true);

  return buckets;
}

function sumOutwardBuckets(buckets) {
  const total = emptyTotals();
  for (const key of ['osup_det', 'osup_zero', 'osup_nil_nongst', 'eco_9_5']) {
    addInto(total, buckets[key], true);
  }
  return total;
}

function diffTotals(a, b) {
  const out = {};
  for (const f of [...HEADS, 'total_tax']) {
    out[f] = r2((Number(a[f]) || 0) - (Number(b[f]) || 0));
  }
  return out;
}

function periodBounds(period) {
  assertPeriod(period);
  const m = Number(period.slice(0, 2));
  const y = Number(period.slice(2));
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return {
    fromDate: `${y}-${String(m).padStart(2, '0')}-01`,
    toDate: `${y}-${String(m).padStart(2, '0')}-${last}`,
  };
}

function expandPeriodList({ period, periods, from_period: fromPeriod, to_period: toPeriod }) {
  if (Array.isArray(periods) && periods.length) return periods.map(assertPeriod);
  if (period) return [assertPeriod(period)];
  if (fromPeriod && toPeriod) {
    assertPeriod(fromPeriod);
    assertPeriod(toPeriod);
    let m = Number(fromPeriod.slice(0, 2));
    let y = Number(fromPeriod.slice(2));
    const em = Number(toPeriod.slice(0, 2));
    const ey = Number(toPeriod.slice(2));
    if (y > ey || (y === ey && m > em)) {
      throw new GstValidationError('PERIOD_RANGE_INVALID', 'from_period must not be after to_period');
    }
    const list = [];
    while (y < ey || (y === ey && m <= em)) {
      list.push(`${String(m).padStart(2, '0')}${y}`);
      m += 1;
      if (m > 12) { m = 1; y += 1; }
      if (list.length > 24) break;
    }
    return list;
  }
  const now = new Date();
  const cm = String(now.getUTCMonth() + 1).padStart(2, '0');
  return [`${cm}${now.getUTCFullYear()}`];
}

const SECTION_META = [
  { key: 'osup_det', label: '3.1(a) Taxable Outward Supplies (B2B, B2C, Notes, Advances)' },
  { key: 'osup_zero', label: '3.1(b) Zero-Rated Supplies (Exports & SEZ)' },
  { key: 'osup_nil_nongst', label: '3.1(c)+(e) Nil-Rated, Exempted & Non-GST' },
  { key: 'eco_9_5', label: '3.1.1 E-Commerce Operator u/s 9(5)' },
];

/**
 * Reconcile GSTR-1 vs GSTR-3B outward supplies for one GSTIN across one or more periods.
 * `source`: 'auto' (prefer saved return logs, fallback to books), 'saved', or 'books'.
 */
export async function reconcileGstr1Vs3b(
  repo,
  orgId,
  { gstin, period, periods, from_period: fromPeriod, to_period: toPeriod, source = 'auto', tolerance = 1, settingsOf } = {},
) {
  const cleanGstin = validateGstin(gstin, { label: 'GSTIN' });
  const targetPeriods = expandPeriodList({ period, periods, from_period: fromPeriod, to_period: toPeriod });
  if (!['auto', 'saved', 'books'].includes(source)) {
    throw new GstValidationError('SOURCE_INVALID', 'source must be auto, saved, or books', { field: 'source' });
  }

  const periodResults = [];

  for (const p of targetPeriods) {
    const { fromDate, toDate } = periodBounds(p);
    const log1 = source !== 'books' ? await repo.getReturn(orgId, 'GSTR1', cleanGstin, p) : null;
    const log3 = source !== 'books' ? await repo.getReturn(orgId, 'GSTR3B', cleanGstin, p) : null;

    let docs = null;
    const getDocs = async () => {
      if (!docs) docs = await repo.listDocuments({ orgId, companyGstin: cleanGstin, fromDate, toDate });
      return docs;
    };

    let gstr1Source = 'none';
    let summaryRows1 = [];
    let rawBooks1 = null;
    if (log1?.filed_summary?.length) {
      gstr1Source = 'filed_log';
      summaryRows1 = log1.filed_summary;
    } else if (log1?.books) {
      gstr1Source = 'saved_log';
      rawBooks1 = log1.books;
      summaryRows1 = summarizeGstr1(storeShape(log1.books), fromDate);
    } else if (source !== 'saved') {
      const { books } = buildGstr1(await getDocs(), { companyGstin: cleanGstin, period: p, fromDate, toDate });
      gstr1Source = 'computed_books';
      rawBooks1 = books;
      summaryRows1 = summarizeGstr1(storeShape(books), fromDate);
    }

    let gstr3bSource = 'none';
    let json3b = {};
    if (log3?.portal_summary) {
      gstr3bSource = 'portal_summary';
      json3b = log3.portal_summary;
    } else if (log3?.json) {
      gstr3bSource = 'saved_log';
      json3b = log3.json;
    } else if (source !== 'saved') {
      const settings = settingsOf ? await settingsOf(orgId, cleanGstin) : undefined;
      json3b = buildGstr3b(await getDocs(), { companyGstin: cleanGstin, period: p, fromDate, toDate, settings });
      gstr3bSource = 'computed_books';
    }

    const b1 = bucketGstr1Rows(summaryRows1, rawBooks1);
    const b3 = bucketGstr3bJson(json3b);
    const total1 = sumOutwardBuckets(b1);
    const total3 = sumOutwardBuckets(b3);
    const diff = diffTotals(total1, total3);

    const sections = SECTION_META.map((sec) => {
      const sDiff = diffTotals(b1[sec.key], b3[sec.key]);
      const secMismatch = HEADS.some((f) => Math.abs(sDiff[f]) > tolerance);
      return {
        key: sec.key,
        label: sec.label,
        gstr1: b1[sec.key],
        gstr3b: b3[sec.key],
        diff: sDiff,
        status: secMismatch ? 'Mismatch' : 'Matched',
      };
    });

    const hasMismatch = HEADS.some((f) => Math.abs(diff[f]) > tolerance);
    const drc01bRisk = diff.total_tax > tolerance;
    const isEmpty = total1.taxable_value === 0 && total1.total_tax === 0 && total3.taxable_value === 0 && total3.total_tax === 0;
    const noTransactions = !log1 && !log3 && (docs === null || docs.length === 0);

    periodResults.push({
      period: p,
      gstin: cleanGstin,
      status: hasMismatch ? 'Mismatch' : (isEmpty && noTransactions ? 'No Data' : 'Matched'),
      drc01b_risk: drc01bRisk,
      gstr1_source: gstr1Source,
      gstr3b_source: gstr3bSource,
      gstr1_filing_status: log1?.filing_status || null,
      gstr3b_filing_status: log3?.filing_status || log3?.portal_status || null,
      gstr1: total1,
      gstr3b: total3,
      diff,
      rcm_inward_3b: b3.rcm_inward,
      sections,
    });
  }

  const gstr1TotalTax = r2(periodResults.reduce((s, r) => s + r.gstr1.total_tax, 0));
  const gstr3bTotalTax = r2(periodResults.reduce((s, r) => s + r.gstr3b.total_tax, 0));

  return {
    summary: {
      gstin: cleanGstin,
      source,
      periods_checked: periodResults.length,
      matched: periodResults.filter((r) => r.status === 'Matched').length,
      mismatched: periodResults.filter((r) => r.status === 'Mismatch').length,
      drc01b_risk_count: periodResults.filter((r) => r.drc01b_risk).length,
      gstr1_total_tax: gstr1TotalTax,
      gstr3b_total_tax: gstr3bTotalTax,
      total_tax_diff: r2(gstr1TotalTax - gstr3bTotalTax),
    },
    periods: periodResults,
  };
}
