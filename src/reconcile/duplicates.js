/**
 * Duplicate Purchase Invoice Detection (Gap #38 & #49 / Build Plan #23 / Temporal #9).
 *
 * Scans active Purchase Invoices per (company_gstin, supplier, fiscal_year, is_return) using:
 *   1. Normalized bill number matching (`getCleanerBillNo` + leading-zero/separator stripping)
 *   2. Fuzzy bill number similarity (`WRatio` / `partialRatio` from RapidFuzz port)
 *   3. Same Supplier + Tax/Taxable Amount + Date proximity fallback
 */
import { validateGstin } from '../gstin.js';
import { GstValidationError } from '../errors.js';
import { WRatio, partialRatio } from './fuzz.js';
import { getCleanerBillNo, getFy } from './engine.js';
import { purchaseRow } from './service.js';
import { emitAlert } from '../service/notifications.js';

export const DUPLICATE_MATCH_TYPES = ['Exact Normalized', 'Fuzzy Match', 'Same Amount & Date'];
export const DUPLICATE_RESOLUTIONS = ['Pending Review', 'Confirmed Duplicate', 'Ignored'];

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

function daysApart(d1, d2) {
  if (!d1 || !d2) return 9999;
  const t1 = Date.parse(`${String(d1).slice(0, 10)}T00:00:00Z`);
  const t2 = Date.parse(`${String(d2).slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(t1) || Number.isNaN(t2)) return 9999;
  return Math.abs(Math.round((t1 - t2) / 86400000));
}

export function normalizeBillForDuplicate(billNo, fy) {
  const raw = String(billNo || '').trim().toUpperCase();
  if (!raw) return { raw: '', clean: '', compact: '' };
  const clean = (fy ? getCleanerBillNo(raw, fy) : raw).toUpperCase().trim();
  const compact = clean
    .replace(/\b0+(\d+)/g, '$1')
    .replace(/[^A-Z0-9]/g, '');
  return { raw, clean, compact };
}

function buildRow(doc) {
  const pr = purchaseRow(doc);
  const billDate = pr?.bill_date || doc.bill_date || doc.posting_date;
  const fy = pr?.fy || getFy(billDate) || doc.fiscal_year || '';
  const billNo = pr?.bill_no ?? doc.bill_no ?? '';
  const norm = normalizeBillForDuplicate(billNo, fy);

  const igst = r2(pr ? pr.igst : doc.taxes?.igst);
  const cgst = r2(pr ? pr.cgst : doc.taxes?.cgst);
  const sgst = r2(pr ? pr.sgst : doc.taxes?.sgst);
  const cess = r2(pr ? pr.cess : (doc.taxes?.cess ?? 0) + (doc.taxes?.cess_non_advol ?? 0));
  const taxable = r2(
    pr ? pr.taxable_value : (doc.items || []).reduce((s, it) => s + (it.base_taxable_value ?? it.taxable_value ?? 0), 0),
  );
  const totalTax = r2(igst + cgst + sgst + cess);

  const supGstin = (pr?.supplier_gstin || doc.billing_address?.gstin || '').trim().toUpperCase();
  const party = String(doc.party_name || doc.billing_address?.address_title || '').trim();
  const supplierKey = supGstin || (party ? `UNREG:${party.toUpperCase()}` : null);

  return {
    name: doc.name,
    fiscal_year: doc.fiscal_year,
    company_gstin: doc.company_gstin,
    supplier_gstin: supGstin || null,
    supplier_name: party || supGstin || 'Unknown Supplier',
    supplier_key: supplierKey,
    bill_no: billNo,
    bill_clean: norm.clean,
    bill_compact: norm.compact,
    bill_date: String(billDate || '').slice(0, 10),
    posting_date: String(doc.posting_date || '').slice(0, 10),
    fy,
    is_return: Boolean(doc.is_return),
    taxable_value: taxable,
    igst,
    cgst,
    sgst,
    cess,
    total_tax: totalTax,
    duplicate_status: doc.duplicate_status || 'Pending Review',
    duplicate_note: doc.duplicate_note || null,
  };
}

function scorePair(a, b, { minScore = 90, amountTolerance = 1, maxDaysApart = 3 }) {
  const gapDays = daysApart(a.bill_date, b.bill_date);
  const amountDiff = r2(Math.abs(a.taxable_value - b.taxable_value) + Math.abs(a.total_tax - b.total_tax));

  if (a.bill_compact && b.bill_compact && a.bill_compact === b.bill_compact) {
    return {
      match_type: 'Exact Normalized',
      similarity_score: 100,
      days_apart: gapDays,
      amount_diff: amountDiff,
    };
  }

  if (a.bill_compact.length >= 3 && b.bill_compact.length >= 3) {
    const wScore = Math.max(
      WRatio(a.bill_compact, b.bill_compact),
      WRatio(a.bill_clean, b.bill_clean),
    );
    const lenDiff = Math.abs(a.bill_compact.length - b.bill_compact.length);
    const pScore = Math.min(a.bill_compact.length, b.bill_compact.length) >= 4 && lenDiff <= 2
      ? partialRatio(a.bill_compact, b.bill_compact)
      : 0;
    const score = r2(Math.max(wScore, pScore >= 100 ? 95 : 0));

    if (score >= minScore) {
      return {
        match_type: 'Fuzzy Match',
        similarity_score: score,
        days_apart: gapDays,
        amount_diff: amountDiff,
      };
    }
  }

  if (
    (a.total_tax > 0 || a.taxable_value > 0)
    && gapDays <= maxDaysApart
    && Math.abs(a.taxable_value - b.taxable_value) <= amountTolerance
    && Math.abs(a.total_tax - b.total_tax) <= amountTolerance
  ) {
    const sim = a.bill_compact && b.bill_compact ? r2(WRatio(a.bill_compact, b.bill_compact)) : 0;
    return {
      match_type: 'Same Amount & Date',
      similarity_score: sim,
      days_apart: gapDays,
      amount_diff: amountDiff,
    };
  }

  return null;
}

export async function scanDuplicatePurchases(repo, orgId, opts = {}) {
  console.log("repo", repo.listDocuments)
  console.log("orgId", orgId)
  console.log("opts", opts)
  const cleanGstin = opts.gstin ? validateGstin(opts.gstin, { label: 'GSTIN' }) : undefined;
  const minScore = opts.min_score !== undefined ? Number(opts.min_score) : 90;
  if (Number.isNaN(minScore) || minScore < 50 || minScore > 100) {
    throw new GstValidationError('MIN_SCORE_INVALID', 'min_score must be between 50 and 100', { field: 'min_score' });
  }
  const includeIgnored = Boolean(opts.include_ignored);

  const rawDocs = await repo.listDocuments({
    orgId,
    companyGstin: cleanGstin,
    fromDate: opts.from_date || undefined,
    toDate: opts.to_date || undefined,
    docType: 'purchase_invoice',
  });
  console.log("rawDocs", rawDocs)
  const active = rawDocs
    .filter((d) => !opts.fiscal_year || d.fiscal_year === opts.fiscal_year)
    .map(buildRow)
    .sort((a, b) => (a.posting_date !== b.posting_date ? (a.posting_date < b.posting_date ? -1 : 1) : (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)));
  console.log("Active", active)
  const buckets = new Map();
  for (const row of active) {
    const key = `${row.company_gstin}|${row.supplier_key}|${row.fy}|${row.is_return ? 1 : 0}`;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(row);
  }
  console.log("bucket", buckets)
  const pairs = [];
  const riskDocs = new Map();

  for (const list of buckets.values()) {
    if (list.length < 2) continue;
    for (let i = 0; i < list.length; i += 1) {
      for (let j = i + 1; j < list.length; j += 1) {
        const a = list[i];
        const b = list[j];
        if (!includeIgnored && (a.duplicate_status === 'Ignored' || b.duplicate_status === 'Ignored')) {
          continue;
        }
        const match = scorePair(a, b, { minScore });
        if (!match) continue;

        const resolution = a.duplicate_status === 'Confirmed Duplicate' || b.duplicate_status === 'Confirmed Duplicate'
          ? 'Confirmed Duplicate'
          : (a.duplicate_status === 'Ignored' || b.duplicate_status === 'Ignored' ? 'Ignored' : 'Pending Review');

        if (resolution !== 'Ignored') {
          riskDocs.set(`${b.company_gstin}|${b.name}|${b.fiscal_year}`, b.total_tax);
        }

        pairs.push({
          pair_id: `${a.name}::${b.name}`,
          company_gstin: a.company_gstin,
          supplier_gstin: a.supplier_gstin,
          supplier_name: a.supplier_name,
          fy: a.fy,
          match_type: match.match_type,
          similarity_score: match.similarity_score,
          days_apart: match.days_apart,
          amount_diff: match.amount_diff,
          itc_at_risk: b.total_tax,
          resolution_status: resolution,
          primary: {
            name: a.name,
            fiscal_year: a.fiscal_year,
            bill_no: a.bill_no,
            normalized_bill_no: a.bill_compact,
            bill_date: a.bill_date,
            posting_date: a.posting_date,
            taxable_value: a.taxable_value,
            total_tax: a.total_tax,
            duplicate_status: a.duplicate_status,
          },
          duplicate: {
            name: b.name,
            fiscal_year: b.fiscal_year,
            bill_no: b.bill_no,
            normalized_bill_no: b.bill_compact,
            bill_date: b.bill_date,
            posting_date: b.posting_date,
            taxable_value: b.taxable_value,
            total_tax: b.total_tax,
            duplicate_status: b.duplicate_status,
          },
        });
      }
    }
  }

  const itcAtRisk = r2([...riskDocs.values()].reduce((s, v) => s + v, 0));
  const summary = {
    total_scanned: active.length,
    flagged_pairs: pairs.length,
    unique_flagged_docs: riskDocs.size,
    exact_normalized: pairs.filter((p) => p.match_type === 'Exact Normalized').length,
    fuzzy_match: pairs.filter((p) => p.match_type === 'Fuzzy Match').length,
    same_amount_date: pairs.filter((p) => p.match_type === 'Same Amount & Date').length,
    itc_at_risk: itcAtRisk,
  };

  if (opts.emit_alerts && summary.flagged_pairs > 0) {
    await emitAlert(repo, orgId, {
      category: 'books_mismatch',
      severity: 'warning',
      title: `Duplicate Purchase Invoices Detected (${summary.flagged_pairs})`,
      message: `Found ${summary.flagged_pairs} potential duplicate pair(s) with INR ${itcAtRisk} ITC at risk.`,
      gstin: cleanGstin || null,
      dedup_key: `duplicates:${cleanGstin || 'ALL'}:${summary.flagged_pairs}`,
    });
  }
  console.log("summary", summary)
  console.log("pairs", pairs)
  return { summary, items: pairs };
}

export async function resolveDuplicatePurchase(repo, orgId, { name, fiscal_year: fy, status, note = null }) {
  if (!name) throw new GstValidationError('DOC_NAME_REQUIRED', 'name is required', { field: 'name' });
  if (!DUPLICATE_RESOLUTIONS.includes(status)) {
    throw new GstValidationError('RESOLUTION_INVALID', `status must be one of ${DUPLICATE_RESOLUTIONS.join(', ')}`, { field: 'status' });
  }
  const docs = await repo.listDocuments({ orgId, docType: 'purchase_invoice' });
  const target = docs.find((d) => d.name === name && (!fy || d.fiscal_year === fy));
  if (!target) {
    throw new GstValidationError('NOT_FOUND', `Purchase Invoice ${name} not found`);
  }
  const cleanNote = note ? String(note).trim() : null;
  await repo.updateDocument(orgId, target, {
    duplicate_status: status,
    duplicate_note: cleanNote,
  });
  return {
    name: target.name,
    fiscal_year: target.fiscal_year,
    duplicate_status: status,
    duplicate_note: cleanNote,
  };
}

/** Nightly Temporal job helper (`duplicateScan` workflow). */
export async function runNightlyDuplicateScan({ repo, orgIds }) {
  const results = [];
  for (const orgId of orgIds || []) {
    const res = await scanDuplicatePurchases(repo, orgId, { emit_alerts: true });
    results.push({ orgId, ...res.summary });
  }
  return results;
}
