/**
 * Vendor-Wise ITC Risk & Follow-Up Tracker (Section 5 #43).
 *
 * Groups GSTR-2B reconciliation status per supplier GSTIN (`Only in Books` & `Mismatch` ITC at risk),
 * persists follow-up records (`gst_vendor_followups`), emits reminders, and auto-closes
 * resolved follow-ups once all bills for that vendor match in GSTR-2B.
 */
import { bankersRoundingLegacy } from '../util/rounding.js';
import { validateGstin } from '../gstin.js';
import { GstValidationError } from '../errors.js';
import { getReconciliationData } from '../reconcile/service.js';
import { emitAlert } from '../service/notifications.js';

const r2 = (v) => bankersRoundingLegacy(Number(v) || 0, 2);
export const FOLLOWUP_STATUSES = ['Open', 'Follow-up Sent', 'Promise to File', 'Resolved'];

function taxSum(row = {}) {
  return r2((Number(row.igst) || 0) + (Number(row.cgst) || 0) + (Number(row.sgst) || 0) + (Number(row.cess) || 0));
}

export async function buildVendorItcSummary(
  repo,
  orgId,
  { companyGstin, fromDate, toDate, gstReturn = 'GSTR 2B', autoCloseResolved = true } = {},
) {
  const cleanGstin = companyGstin ? validateGstin(companyGstin, { label: 'Company GSTIN' }) : undefined;
  const gstins = cleanGstin
    ? [cleanGstin]
    : (await repo.listGstinRegistrations?.(orgId, { is_active: true }))?.map((g) => g.gstin) || [];

  const todayYear = new Date().getUTCFullYear();
  const effectiveFrom = fromDate || `${todayYear}-01-01`;
  const effectiveTo = toDate || `${todayYear}-12-31`;

  const [docs, followups] = await Promise.all([
    repo.listDocuments({ orgId, ...(cleanGstin ? { companyGstin: cleanGstin } : {}), docType: 'purchase_invoice' }),
    repo.listVendorFollowups ? repo.listVendorFollowups(orgId, cleanGstin ? { company_gstin: cleanGstin } : {}) : [],
  ]);

  const partyNameByGstin = new Map();
  for (const d of docs) {
    const sg = d.billing_address?.gstin;
    if (sg && d.party_name) partyNameByGstin.set(sg, d.party_name);
  }

  const followupMap = new Map((followups || []).map((f) => [`${f.company_gstin}|${f.supplier_gstin}`, f]));
  const vendorMap = new Map();

  for (const cg of gstins) {
    const rows = await getReconciliationData(repo, orgId, {
      companyGstin: cg,
      fromDate: effectiveFrom,
      toDate: effectiveTo,
      gstReturn,
      includeIgnored: true,
    });

    for (const r of rows) {
      const sg = r.supplier_gstin || 'UNREGISTERED';
      const key = `${cg}|${sg}`;
      if (!vendorMap.has(key)) {
        vendorMap.set(key, {
          company_gstin: cg,
          supplier_gstin: sg,
          supplier_name: partyNameByGstin.get(sg) || r.inward?.supplier_name || sg,
          total_bills: 0,
          matched_count: 0,
          only_in_books_count: 0,
          only_in_2b_count: 0,
          mismatch_count: 0,
          matched_itc: 0,
          itc_at_risk: 0,
          missed_2b_itc: 0,
          at_risk_bills: [],
        });
      }
      const agg = vendorMap.get(key);
      const isIgnored = r.action === 'Ignore' || r.action === 'Ignored';
      const isManualOk = r.action === 'Accept' || r.action === 'Reconciled';

      if (r.match_status === 'Only in 2A/2B') {
        if (!isIgnored) {
          agg.only_in_2b_count += 1;
          agg.missed_2b_itc = r2(agg.missed_2b_itc + taxSum(r.inward));
        }
        continue;
      }

      agg.total_bills += 1;
      const booksTax = taxSum(r.books || r.inward);

      if (['Exact Match', 'Suggested Match', 'Manual Match', 'Reconciled', 'Match Found'].includes(r.match_status) || isManualOk) {
        agg.matched_count += 1;
        agg.matched_itc = r2(agg.matched_itc + booksTax);
      } else if (r.match_status === 'Only in Books' && !isIgnored) {
        agg.only_in_books_count += 1;
        agg.itc_at_risk = r2(agg.itc_at_risk + booksTax);
        agg.at_risk_bills.push({
          bill_no: r.bill_no || r.purchase_invoice || null,
          bill_date: r.bill_date || null,
          purchase_invoice: r.purchase_invoice || null,
          match_status: r.match_status,
          tax_amount: booksTax,
        });
      } else if (r.match_status === 'Mismatch' && !isIgnored) {
        agg.mismatch_count += 1;
        agg.itc_at_risk = r2(agg.itc_at_risk + booksTax);
        agg.at_risk_bills.push({
          bill_no: r.bill_no || r.purchase_invoice || null,
          bill_date: r.bill_date || null,
          purchase_invoice: r.purchase_invoice || null,
          match_status: r.match_status,
          tax_amount: booksTax,
        });
      }
    }
  }

  const items = [];
  for (const [key, v] of vendorMap.entries()) {
    let f = followupMap.get(key) || null;
    const atRiskDocs = v.only_in_books_count + v.mismatch_count;

    // Auto-close active follow-up when vendor invoices have all matched in 2B
    if (autoCloseResolved && f && f.status !== 'Resolved' && atRiskDocs === 0 && v.total_bills > 0 && repo.saveVendorFollowup) {
      f = await repo.saveVendorFollowup(orgId, {
        ...f,
        status: 'Resolved',
        auto_closed_at: new Date().toISOString(),
        notes: [f.notes, 'Auto-closed: all invoices matched in GSTR-2B'].filter(Boolean).join(' · '),
      });
    }

    const compliancePct = v.total_bills > 0 ? Math.round((v.matched_count / v.total_bills) * 100) : 100;
    items.push({
      ...v,
      at_risk_docs: atRiskDocs,
      compliance_pct: compliancePct,
      followup: f
        ? {
            status: f.status,
            email: f.email || null,
            notes: f.notes || null,
            next_followup_date: f.next_followup_date || null,
            last_followed_up_at: f.last_followed_up_at || null,
            auto_closed_at: f.auto_closed_at || null,
            email_status: f.email_status || null,
            email_sent_at: f.email_sent_at || null,
            email_error: f.email_error || null,
          }
        : null,
    });
  }

  items.sort((a, b) => b.itc_at_risk - a.itc_at_risk || a.compliance_pct - b.compliance_pct);

  const summary = {
    total_vendors: items.length,
    at_risk_vendors: items.filter((i) => i.itc_at_risk > 0).length,
    total_itc_at_risk: r2(items.reduce((s, i) => s + i.itc_at_risk, 0)),
    total_matched_itc: r2(items.reduce((s, i) => s + i.matched_itc, 0)),
    open_followups: items.filter((i) => i.followup && i.followup.status !== 'Resolved').length,
  };

  return { summary, items };
}

export async function upsertVendorFollowup(repo, orgId, payload = {}, { sendVendorFollowupEmail } = {}) {
  const companyGstin = validateGstin(payload.company_gstin, { label: 'Company GSTIN' });
  const supplierGstin = payload.supplier_gstin === 'UNREGISTERED'
    ? 'UNREGISTERED'
    : validateGstin(payload.supplier_gstin, { label: 'Supplier GSTIN' });
  const status = payload.status || 'Follow-up Sent';
  if (!FOLLOWUP_STATUSES.includes(status)) {
    throw new GstValidationError('FOLLOWUP_STATUS_INVALID', `status must be one of ${FOLLOWUP_STATUSES.join(', ')}`);
  }

  const prev = repo.getVendorFollowup ? await repo.getVendorFollowup(orgId, companyGstin, supplierGstin) : null;
  const effectiveEmail = payload.email ?? prev?.email ?? null;
  let emailPatch = {};

  if (payload.send_email && effectiveEmail && sendVendorFollowupEmail) {
    const summaryRes = await buildVendorItcSummary(repo, orgId, {
      companyGstin,
      fromDate: payload.from_date,
      toDate: payload.to_date,
      autoCloseResolved: false,
    });
    const vendorItem = summaryRes.items.find((i) => i.supplier_gstin === supplierGstin);
    const mailResult = await sendVendorFollowupEmail(orgId, {
      companyGstin,
      supplierName: payload.supplier_name || vendorItem?.supplier_name || prev?.supplier_name || supplierGstin,
      supplierGstin,
      email: effectiveEmail,
      itcAtRisk: vendorItem?.itc_at_risk ?? 0,
      atRiskDocs: vendorItem?.at_risk_docs ?? 0,
      matchedCount: vendorItem?.matched_count ?? 0,
      totalBills: vendorItem?.total_bills ?? 0,
      bills: vendorItem?.at_risk_bills || [],
      notes: payload.notes ?? prev?.notes ?? '',
      nextFollowupDate: payload.next_followup_date ?? prev?.next_followup_date ?? '',
    });
    emailPatch = {
      email_status: mailResult?.status || null,
      email_sent_at: mailResult?.sent_at || null,
      email_error: mailResult?.error || mailResult?.reason || null,
    };
  }

  const saved = await repo.saveVendorFollowup(orgId, {
    ...(prev || {}),
    company_gstin: companyGstin,
    supplier_gstin: supplierGstin,
    supplier_name: payload.supplier_name || prev?.supplier_name || null,
    email: effectiveEmail,
    status,
    notes: payload.notes ?? prev?.notes ?? null,
    next_followup_date: payload.next_followup_date ?? prev?.next_followup_date ?? null,
    last_followed_up_at: status === 'Follow-up Sent' ? new Date().toISOString() : (prev?.last_followed_up_at ?? null),
    auto_closed_at: status === 'Resolved' ? (prev?.auto_closed_at ?? null) : null,
    ...emailPatch,
  });

  if (payload.emit_alert) {
    await emitAlert(repo, orgId, {
      category: 'general',
      severity: 'warning',
      title: `Vendor ITC Follow-up: ${payload.supplier_name || supplierGstin}`,
      message: `Sent GSTR-1/2B filing reminder for ${companyGstin}${payload.notes ? ` (${payload.notes})` : ''}.`,
      gstin: companyGstin,
      dedup_key: `vendor-followup:${companyGstin}:${supplierGstin}:${new Date().toISOString().slice(0, 10)}`,
    });
  }

  return saved;
}
