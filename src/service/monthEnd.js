/**
 * Month-End GST Filing Workflow service (Phase 5 / Gap #33 / Build Plan #34-#36).
 *
 * Orchestrates the 6-step month-end close per GSTIN & tax period (MMYYYY):
 *   1. books_check   -> Books Check (transactions vs Trial Balance / ledger)
 *   2. recon_2b      -> Purchase Reconciliation vs GSTR-2B
 *   3. prepare_drafts-> Generate GSTR-1 & GSTR-3B drafts + GSTR-1 vs 3B check -> wait Approval
 *   4. portal_otp    -> Verify/refresh GST portal session (or pause for OTP / simulated mode)
 *   5. file_returns  -> File GSTR-1 & GSTR-3B (wait for EVC sign-off, record ARNs)
 *   6. finalize      -> Mark Compliance Calendar Filed + emit completion notification
 *
 * Each step is idempotent so both the Temporal `monthEndClose` workflow and the HTTP fallback
 * runner execute the exact same state machine stored in `gst_approvals`.
 */
import { randomBytes } from 'node:crypto';
import { validateGstin } from '../gstin.js';
import { GstValidationError } from '../errors.js';
import { buildGstr1 } from '../gstr1/json.js';
import { summarizeGstr1 } from '../gstr1/summary.js';
import { storeShape } from '../exports/gstr1Excel.js';
import { buildGstr3b } from '../gstr3b/gstr3b.js';
import { coreTotals, runBooksCheck } from '../reports/booksCheck.js';
import { runReconciliation, getReconciliationData } from '../reconcile/service.js';
import { reconcileGstr1Vs3b } from '../reconcile/gstr1Vs3b.js';
import { OtpRequiredError } from '../portal/returnsClient.js';
import {
  downloadGstr2b,
  uploadGstr1,
  proceedGstr1,
  fileGstr1,
  saveGstr3bToPortal,
  submitGstr3b,
  offsetGstr3bLiability,
  fileGstr3b,
} from '../returns/portalFlows.js';
import { fiscalYear } from './repository.js';
import { mergeEffectiveSettings } from './gstinRegistry.js';
import { assertPeriod, generateCalendarForOrg, toIsoDate, updateCalendarStatus } from './calendar.js';
import { emitAlert } from './notifications.js';

export const MONTH_END_STEPS = [
  'books_check',
  'recon_2b',
  'prepare_drafts',
  'approval',
  'portal_otp',
  'file_returns',
  'completed',
];

export const MONTH_END_STATUSES = [
  'Running',
  'Pending',
  'Approved',
  'Rejected',
  'OtpRequired',
  'EvcRequired',
  'Completed',
  'Failed',
];

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

export function periodBounds(period) {
  const clean = assertPeriod(period);
  const m = Number(clean.slice(0, 2));
  const y = Number(clean.slice(2));
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return {
    fromDate: `${y}-${String(m).padStart(2, '0')}-01`,
    toDate: `${y}-${String(m).padStart(2, '0')}-${String(last).padStart(2, '0')}`,
  };
}

function periodLabel(period) {
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const m = Number(period.slice(0, 2));
  return `${months[m - 1] || period.slice(0, 2)} ${period.slice(2)}`;
}

async function settingsOf(repo, orgId, gstin) {
  const orgSettings = (await repo.getSettings(orgId)) || {};
  const gstinEntry = gstin && repo.getGstinRegistration ? await repo.getGstinRegistration(orgId, gstin) : null;
  return mergeEffectiveSettings(orgSettings, gstinEntry);
}

function computeLiabilitySummary(gstr3bJson = {}) {
  const sup = gstr3bJson.sup_details || {};
  const eco = gstr3bJson.eco_dtls || {};
  const itcNet = gstr3bJson.itc_elg?.itc_net || {};
  const read = (node = {}) => ({
    taxable_value: r2(node.txval),
    igst: r2(node.iamt),
    cgst: r2(node.camt),
    sgst: r2(node.samt),
    cess: r2(node.csamt),
  });
  const osup = read(sup.osup_det);
  const zero = read(sup.osup_zero);
  const ecoSup = read(eco.eco_reg_sup);
  const rcm = read(sup.isup_rev);

  const outward = {
    taxable_value: r2(osup.taxable_value + zero.taxable_value + ecoSup.taxable_value),
    igst: r2(osup.igst + zero.igst + ecoSup.igst),
    cgst: r2(osup.cgst + zero.cgst + ecoSup.cgst),
    sgst: r2(osup.sgst + zero.sgst + ecoSup.sgst),
    cess: r2(osup.cess + zero.cess + ecoSup.cess),
  };
  outward.total_tax = r2(outward.igst + outward.cgst + outward.sgst + outward.cess);

  const rcmTotal = r2(rcm.igst + rcm.cgst + rcm.sgst + rcm.cess);
  const itc = {
    igst: r2(itcNet.iamt),
    cgst: r2(itcNet.camt),
    sgst: r2(itcNet.samt),
    cess: r2(itcNet.csamt),
  };
  itc.total_tax = r2(itc.igst + itc.cgst + itc.sgst + itc.cess);

  // Under GST rules RCM is always paid in cash; outward liability can be offset by ITC.
  const netOutwardCash = r2(Math.max(0, outward.total_tax - itc.total_tax));
  const netPayableTotal = r2(netOutwardCash + rcmTotal);

  return {
    outward,
    rcm: { ...rcm, total_tax: rcmTotal },
    itc_available: itc,
    net_outward_cash: netOutwardCash,
    net_tax_payable: netPayableTotal,
  };
}

function appendHistory(existing, event) {
  const list = Array.isArray(existing?.history) ? [...existing.history] : [];
  list.push({ at: new Date().toISOString(), ...event });
  return list;
}

function demoArn(gstin, period, tag) {
  const rnd = randomBytes(2).toString('hex').toUpperCase();
  return `AA${gstin.slice(0, 2)}${period}${tag}${rnd}`;
}

export async function initMonthEndRun(repo, orgId, opts = {}) {
  const cleanGstin = validateGstin(opts.gstin, { label: 'GSTIN' });
  const cleanPeriod = assertPeriod(opts.period);
  const existing = await repo.getApproval(orgId, cleanGstin, cleanPeriod);
  if (existing && existing.status === 'Completed' && !opts.force) {
    throw new GstValidationError(
      'ALREADY_COMPLETED',
      `Month-end close for ${cleanGstin} (${cleanPeriod}) is already Completed`,
      { field: 'period' },
    );
  }

  const gstinReg = repo.getGstinRegistration ? await repo.getGstinRegistration(orgId, cleanGstin) : null;
  const nowIso = new Date().toISOString();
  const doc = {
    gstin: cleanGstin,
    period: cleanPeriod,
    branch_name: gstinReg?.branch_name || null,
    state: gstinReg?.state || null,
    workflow_id: opts.workflowId || existing?.workflow_id || `month-end-${orgId}-${cleanGstin}-${cleanPeriod}`,
    step: 'books_check',
    status: 'Running',
    requested_by: opts.requestedBy || 'Finance User',
    approver: null,
    decision_comment: null,
    decided_at: null,
    started_at: existing?.started_at || nowIso,
    completed_at: null,
    simulate_portal: opts.simulatePortal ?? !opts.hasPortalApi,
    require_otp: Boolean(opts.requireOtp),
    require_evc: opts.requireEvc !== false,
    otp_verified: false,
    evc_verified: false,
    gstr1_ack_num: null,
    gstr3b_ack_num: null,
    books_check_summary: null,
    recon_summary: null,
    gstr1_summary: null,
    gstr1_vs_3b_summary: null,
    liability_summary: null,
    exceptions: [],
    history: appendHistory(existing, {
      action: 'started',
      step: 'books_check',
      status: 'Running',
      actor: opts.requestedBy || 'Finance User',
      note: opts.simulatePortal ? 'Started in portal simulation mode' : 'Month-end close started',
    }),
  };
  return repo.saveApproval(orgId, doc);
}

export async function stepBooksCheck(repo, orgId, { gstin, period, ledger, tolerance = 1 }) {
  const cleanGstin = validateGstin(gstin, { label: 'GSTIN' });
  const cleanPeriod = assertPeriod(period);
  const { fromDate, toDate } = periodBounds(cleanPeriod);
  const existing = await repo.getApproval(orgId, cleanGstin, cleanPeriod);

  let effectiveLedger = ledger;
  if (!Array.isArray(effectiveLedger)) {
    const docs = (await repo.listDocuments({ orgId, companyGstin: cleanGstin, fromDate, toDate })).filter(
      (d) => (d.docstatus ?? 1) === 1,
    );
    effectiveLedger = docs.map((d) => ({ doc_type: d.doc_type, name: d.name, ...coreTotals(d), docstatus: d.docstatus ?? 1 }));
  }

  const check = await runBooksCheck(repo, orgId, {
    companyGstin: cleanGstin,
    period: cleanPeriod,
    fromDate,
    toDate,
    ledger: effectiveLedger,
    tolerance,
  });

  const inSync = check.status === 'OK';
  const booksTotals = check.totals?.books || {};
  const gstTotals = check.totals?.gst || {};
  const taxableDiff = r2((booksTotals.taxable_value ?? 0) - (gstTotals.taxable_value ?? 0));
  const igstDiff = r2((booksTotals.igst ?? 0) - (gstTotals.igst ?? 0));
  const cgstDiff = r2((booksTotals.cgst ?? 0) - (gstTotals.cgst ?? 0));
  const sgstDiff = r2((booksTotals.sgst ?? 0) - (gstTotals.sgst ?? 0));
  const cessDiff = r2((booksTotals.cess ?? 0) - (gstTotals.cess ?? 0));

  const exceptions = (existing?.exceptions || []).filter((e) => e.code !== 'BOOKS_OUT_OF_SYNC');
  if (!inSync) {
    exceptions.push({
      code: 'BOOKS_OUT_OF_SYNC',
      severity: 'warning',
      message: `Books vs GL diff detected (Tax diff IGST=${igstDiff}, CGST=${cgstDiff}, SGST=${sgstDiff})`,
    });
  }

  return repo.saveApproval(orgId, {
    ...(existing || { gstin: cleanGstin, period: cleanPeriod }),
    step: 'recon_2b',
    status: 'Running',
    books_check_summary: {
      in_sync: inSync,
      taxable_diff: taxableDiff,
      igst_diff: igstDiff,
      cgst_diff: cgstDiff,
      sgst_diff: sgstDiff,
      cess_diff: cessDiff,
      missing_in_gst: check.missing_in_gst?.length ?? 0,
      missing_in_books: check.missing_in_books?.length ?? 0,
      differences_count: check.differences?.length ?? 0,
      books_totals: gstTotals,
    },
    exceptions,
    history: appendHistory(existing, {
      action: 'books_check',
      step: 'recon_2b',
      status: 'Running',
      note: inSync ? 'Books and GL are in sync' : 'Books check found variance',
    }),
  });
}

export async function stepRecon2b({ repo, returnsApiFor }, orgId, { gstin, period, otp } = {}) {
  const cleanGstin = validateGstin(gstin, { label: 'GSTIN' });
  const cleanPeriod = assertPeriod(period);
  const { fromDate, toDate } = periodBounds(cleanPeriod);
  const existing = await repo.getApproval(orgId, cleanGstin, cleanPeriod);

  let portal2bStatus = 'cached_in_db';
  if (returnsApiFor && !existing?.simulate_portal) {
    try {
      const api = await returnsApiFor(orgId, cleanGstin);
      await downloadGstr2b(api, repo, orgId, { gstin: cleanGstin, period: cleanPeriod, otp });
      portal2bStatus = 'downloaded';
    } catch (err) {
      if (err instanceof OtpRequiredError) {
        portal2bStatus = 'skipped_otp_pending';
      } else {
        throw err;
      }
    }
  }

  const recoRun = await runReconciliation(repo, orgId, {
    companyGstin: cleanGstin,
    fromDate,
    toDate,
    gstReturn: 'GSTR 2B',
  });
  const rows = await getReconciliationData(repo, orgId, {
    companyGstin: cleanGstin,
    fromDate,
    toDate,
    gstReturn: 'GSTR 2B',
  });

  const onlyInBooks = rows.filter((r) => r.match_status === 'Only in Books').length;
  const onlyIn2b = rows.filter((r) => r.match_status === 'Only in 2A/2B').length;
  const mismatch = rows.filter((r) => r.match_status === 'Mismatch').length;
  const matched = rows.filter((r) => ['Reconciled', 'Match Found'].includes(r.match_status)).length;
  const itcAtRisk = r2(
    rows
      .filter((r) => r.match_status === 'Only in Books' || r.match_status === 'Mismatch')
      .reduce((acc, r) => {
        const b = r.books || r;
        return acc + Math.abs((b.igst ?? b.purchase_igst ?? 0) + (b.cgst ?? b.purchase_cgst ?? 0) + (b.sgst ?? b.purchase_sgst ?? 0) + (b.cess ?? b.purchase_cess ?? 0));
      }, 0),
  );

  const exceptions = (existing?.exceptions || []).filter((e) => e.code !== 'RECON_2B_VARIANCE');
  if (onlyInBooks + onlyIn2b + mismatch > 0) {
    exceptions.push({
      code: 'RECON_2B_VARIANCE',
      severity: mismatch || onlyInBooks ? 'warning' : 'info',
      message: `2B Recon: ${onlyInBooks} only in books, ${onlyIn2b} only in 2B, ${mismatch} mismatched`,
    });
  }

  return repo.saveApproval(orgId, {
    ...(existing || { gstin: cleanGstin, period: cleanPeriod }),
    step: 'prepare_drafts',
    status: 'Running',
    recon_summary: {
      portal_2b_status: portal2bStatus,
      total_rows: rows.length,
      newly_matched: recoRun.matched,
      matched,
      only_in_books: onlyInBooks,
      only_in_2b: onlyIn2b,
      mismatch,
      itc_at_risk: itcAtRisk,
    },
    exceptions,
    history: appendHistory(existing, {
      action: 'recon_2b',
      step: 'prepare_drafts',
      status: 'Running',
      note: `2B recon complete (${matched}/${rows.length} matched)`,
    }),
  });
}

export async function stepPrepareDrafts(repo, orgId, { gstin, period, advancesReceived = [], advancesAdjusted = [] }) {
  const cleanGstin = validateGstin(gstin, { label: 'GSTIN' });
  const cleanPeriod = assertPeriod(period);
  const { fromDate, toDate } = periodBounds(cleanPeriod);
  const existing = await repo.getApproval(orgId, cleanGstin, cleanPeriod);

  const gstinEntry = repo.getGstinRegistration ? await repo.getGstinRegistration(orgId, cleanGstin) : null;
  const filingPreference = gstinEntry?.filing_frequency || 'Monthly';
  const settings = await settingsOf(repo, orgId, cleanGstin);
  const docs = await repo.listDocuments({ orgId, companyGstin: cleanGstin, fromDate, toDate });

  const { books, json: gstr1Json } = buildGstr1(docs, {
    companyGstin: cleanGstin,
    period: cleanPeriod,
    fromDate,
    toDate,
    advancesReceived,
    advancesAdjusted,
    filingPreference,
    filedDocKeys: [],
  });
  const prev1 = await repo.getReturn(orgId, 'GSTR1', cleanGstin, cleanPeriod);
  await repo.saveReturn(orgId, {
    ...(prev1 || {}),
    return_type: 'GSTR1',
    gstin: cleanGstin,
    period: cleanPeriod,
    filing_preference: filingPreference,
    books,
    json: gstr1Json,
    generated_at: new Date(),
    fiscal_year: fiscalYear(fromDate),
  });
  const gstr1Summary = summarizeGstr1(storeShape(books), fromDate);

  const gstr3bJson = buildGstr3b(docs, {
    companyGstin: cleanGstin,
    period: cleanPeriod,
    fromDate,
    toDate,
    filterBy: 'Posting Date',
    advancesReceived,
    advancesAdjusted,
    settings,
  });
  const prev3b = await repo.getReturn(orgId, 'GSTR3B', cleanGstin, cleanPeriod);
  await repo.saveReturn(orgId, {
    ...(prev3b || {}),
    return_type: 'GSTR3B',
    gstin: cleanGstin,
    period: cleanPeriod,
    json: gstr3bJson,
    generated_at: new Date(),
    fiscal_year: fiscalYear(fromDate),
  });

  const g1Vs3b = await reconcileGstr1Vs3b(repo, orgId, {
    gstin: cleanGstin,
    period: cleanPeriod,
    source: 'auto',
    tolerance: 1,
    settingsOf: (o, g) => settingsOf(repo, o, g),
  });
  const row = g1Vs3b.periods?.[0] || g1Vs3b.rows?.[0] || {};
  const liabilitySummary = computeLiabilitySummary(gstr3bJson);

  const exceptions = (existing?.exceptions || []).filter((e) => e.code !== 'GSTR1_VS_3B_MISMATCH');
  if (row.status === 'Mismatch') {
    exceptions.push({
      code: 'GSTR1_VS_3B_MISMATCH',
      severity: 'critical',
      message: `GSTR-1 vs 3B variance of ${row.difference?.total_tax ?? row.diff?.total_tax ?? 0} in tax liability`,
    });
  }

  const nextDoc = await repo.saveApproval(orgId, {
    ...(existing || { gstin: cleanGstin, period: cleanPeriod }),
    step: 'approval',
    status: 'Pending',
    gstr1_summary: {
      filing_preference: filingPreference,
      rows: gstr1Summary,
      invoice_count: docs.filter((d) => d.doc_type === 'sales_invoice' && (d.docstatus ?? 1) === 1).length,
    },
    gstr1_vs_3b_summary: {
      status: row.status || 'No Data',
      gstr1_total_tax: row.gstr1?.total_tax ?? 0,
      gstr3b_total_tax: row.gstr3b?.total_tax ?? 0,
      difference_total_tax: row.difference?.total_tax ?? row.diff?.total_tax ?? 0,
    },
    liability_summary: liabilitySummary,
    exceptions,
    history: appendHistory(existing, {
      action: 'prepare_drafts',
      step: 'approval',
      status: 'Pending',
      note: `Drafts ready. Net payable: ${liabilitySummary.net_tax_payable}. Waiting for finance approval.`,
    }),
  });

  await emitAlert(repo, orgId, {
    category: 'month_end',
    severity: exceptions.some((e) => e.severity === 'critical') ? 'critical' : exceptions.length ? 'warning' : 'info',
    title: `Month-End Approval Required: ${cleanGstin} (${periodLabel(cleanPeriod)})`,
    message: `GSTR-1 & GSTR-3B drafts ready. Net payable INR ${liabilitySummary.net_tax_payable}. Exceptions: ${exceptions.length}.`,
    gstin: cleanGstin,
    period: cleanPeriod,
    return_type: 'GSTR3B',
    dedup_key: `month-end:${cleanGstin}:${cleanPeriod}:approval`,
  });

  return nextDoc;
}

export async function recordApprovalDecision(
  repo,
  orgId,
  { gstin, period, decision, approver = 'Finance Approver', comment = '' },
) {
  const cleanGstin = validateGstin(gstin, { label: 'GSTIN' });
  const cleanPeriod = assertPeriod(period);
  if (!['Approved', 'Rejected'].includes(decision)) {
    throw new GstValidationError('DECISION_INVALID', 'decision must be Approved or Rejected', { field: 'decision' });
  }
  const existing = await repo.getApproval(orgId, cleanGstin, cleanPeriod);
  if (!existing) {
    throw new GstValidationError('NOT_FOUND', `No month-end close found for ${cleanGstin} (${cleanPeriod})`);
  }
  if (existing.status === decision) return existing;
  if (!['Pending', 'Approved'].includes(existing.status)) {
    throw new GstValidationError(
      'INVALID_STATE',
      `Cannot ${decision.toLowerCase()} run in "${existing.status}" status`,
      { field: 'status' },
    );
  }

  const nextStep = decision === 'Approved' ? 'portal_otp' : 'approval';
  const saved = await repo.saveApproval(orgId, {
    ...existing,
    step: nextStep,
    status: decision,
    approver: String(approver || 'Finance Approver').trim(),
    decision_comment: comment ? String(comment).trim() : null,
    decided_at: new Date().toISOString(),
    history: appendHistory(existing, {
      action: decision === 'Approved' ? 'approved' : 'rejected',
      step: nextStep,
      status: decision,
      actor: String(approver || 'Finance Approver').trim(),
      note: comment ? String(comment).trim() : `Drafts ${decision.toLowerCase()}`,
    }),
  });

  await emitAlert(repo, orgId, {
    category: 'month_end',
    severity: decision === 'Approved' ? 'info' : 'warning',
    title: `Month-End ${decision}: ${cleanGstin} (${periodLabel(cleanPeriod)})`,
    message: comment
      ? `${decision} by ${saved.approver}: ${comment}`
      : `Month-end close ${decision.toLowerCase()} by ${saved.approver}.`,
    gstin: cleanGstin,
    period: cleanPeriod,
    dedup_key: `month-end:${cleanGstin}:${cleanPeriod}:decision:${decision.toLowerCase()}`,
  });

  return saved;
}

export async function stepPortalOtp({ repo, returnsApiFor }, orgId, { gstin, period, otp } = {}) {
  const cleanGstin = validateGstin(gstin, { label: 'GSTIN' });
  const cleanPeriod = assertPeriod(period);
  const existing = await repo.getApproval(orgId, cleanGstin, cleanPeriod);
  if (!existing) {
    throw new GstValidationError('NOT_FOUND', `No month-end close found for ${cleanGstin} (${cleanPeriod})`);
  }

  const cleanOtp = otp ? String(otp).trim() : '';
  const simulate = Boolean(existing.simulate_portal || (!returnsApiFor && existing.simulate_portal !== false));

  if (simulate) {
    if (existing.require_otp && !cleanOtp && !existing.otp_verified) {
      const paused = await repo.saveApproval(orgId, {
        ...existing,
        step: 'portal_otp',
        status: 'OtpRequired',
        history: appendHistory(existing, {
          action: 'otp_requested',
          step: 'portal_otp',
          status: 'OtpRequired',
          note: 'Waiting for GST portal OTP',
        }),
      });
      await emitAlert(repo, orgId, {
        category: 'month_end',
        severity: 'warning',
        title: `Portal OTP Required: ${cleanGstin} (${periodLabel(cleanPeriod)})`,
        message: 'Submit GST portal OTP in Month-End Wizard to proceed with filing.',
        gstin: cleanGstin,
        period: cleanPeriod,
        dedup_key: `month-end:${cleanGstin}:${cleanPeriod}:otp`,
      });
      return { paused: 'OtpRequired', doc: paused };
    }
    if (existing.require_otp && cleanOtp && cleanOtp.length < 4) {
      throw new GstValidationError('INVALID_OTP', 'OTP must be at least 4 characters', { field: 'otp' });
    }
  } else {
    if (!returnsApiFor) {
      throw new GstValidationError('GSP_NOT_CONFIGURED', 'GST portal (returns) access is not configured');
    }
    try {
      const api = await returnsApiFor(orgId, cleanGstin);
      if (cleanOtp && typeof api.authenticate === 'function') {
        await api.authenticate(cleanOtp);
      } else if (typeof api.requestOtp === 'function' && !api.hasValidSession?.()) {
        await api.requestOtp();
        throw new OtpRequiredError('GST portal OTP required');
      }
    } catch (err) {
      if (err instanceof OtpRequiredError) {
        const paused = await repo.saveApproval(orgId, {
          ...existing,
          step: 'portal_otp',
          status: 'OtpRequired',
          history: appendHistory(existing, {
            action: 'otp_requested',
            step: 'portal_otp',
            status: 'OtpRequired',
            note: 'GST portal session requires OTP verification',
          }),
        });
        await emitAlert(repo, orgId, {
          category: 'month_end',
          severity: 'warning',
          title: `Portal OTP Required: ${cleanGstin} (${periodLabel(cleanPeriod)})`,
          message: 'Enter GST portal OTP to continue month-end return upload.',
          gstin: cleanGstin,
          period: cleanPeriod,
          dedup_key: `month-end:${cleanGstin}:${cleanPeriod}:otp`,
        });
        return { paused: 'OtpRequired', doc: paused };
      }
      throw err;
    }
  }

  const next = await repo.saveApproval(orgId, {
    ...existing,
    step: 'file_returns',
    status: 'Running',
    otp_verified: true,
    history: appendHistory(existing, {
      action: 'otp_verified',
      step: 'file_returns',
      status: 'Running',
      note: simulate ? 'Portal session verified (simulation mode)' : 'Portal OTP verified',
    }),
  });
  return { paused: null, doc: next };
}

export async function stepFileReturns({ repo, returnsApiFor }, orgId, { gstin, period, evc, pan, otp } = {}) {
  const cleanGstin = validateGstin(gstin, { label: 'GSTIN' });
  const cleanPeriod = assertPeriod(period);
  const existing = await repo.getApproval(orgId, cleanGstin, cleanPeriod);
  if (!existing) {
    throw new GstValidationError('NOT_FOUND', `No month-end close found for ${cleanGstin} (${cleanPeriod})`);
  }

  const cleanEvc = evc ? String(evc).trim() : '';
  if (existing.require_evc !== false && !cleanEvc && !existing.evc_verified) {
    const paused = await repo.saveApproval(orgId, {
      ...existing,
      step: 'file_returns',
      status: 'EvcRequired',
      history: appendHistory(existing, {
        action: 'evc_requested',
        step: 'file_returns',
        status: 'EvcRequired',
        note: 'Waiting for EVC OTP to sign & file GSTR-1 and GSTR-3B',
      }),
    });
    await emitAlert(repo, orgId, {
      category: 'month_end',
      severity: 'warning',
      title: `EVC Verification Required: ${cleanGstin} (${periodLabel(cleanPeriod)})`,
      message: 'Enter EVC code to electronically sign and file GSTR-1 & GSTR-3B.',
      gstin: cleanGstin,
      period: cleanPeriod,
      dedup_key: `month-end:${cleanGstin}:${cleanPeriod}:evc`,
    });
    return { paused: 'EvcRequired', doc: paused };
  }

  if (cleanEvc && cleanEvc.length < 4) {
    throw new GstValidationError('EVC_INVALID', 'EVC code must be at least 4 characters', { field: 'evc' });
  }

  const simulate = Boolean(existing.simulate_portal || (!returnsApiFor && existing.simulate_portal !== false));
  const signerPan = (pan && String(pan).trim().toUpperCase()) || cleanGstin.slice(2, 12);
  let gstr1Ack = existing.gstr1_ack_num;
  let gstr3bAck = existing.gstr3b_ack_num;
  const now = new Date();

  if (!simulate) {
    if (!returnsApiFor) {
      throw new GstValidationError('GSP_NOT_CONFIGURED', 'GST portal (returns) access is not configured');
    }
    const api = await returnsApiFor(orgId, cleanGstin);
    await uploadGstr1(api, repo, orgId, { gstin: cleanGstin, period: cleanPeriod, otp });
    await proceedGstr1(api, { gstin: cleanGstin, period: cleanPeriod, otp });
    const f1 = await fileGstr1(api, repo, orgId, { gstin: cleanGstin, period: cleanPeriod, pan: signerPan, evc: cleanEvc, otp });
    gstr1Ack = f1?.ack_num || f1?.ackNum || demoArn(cleanGstin, cleanPeriod, 'R1');

    const log3b = await repo.getReturn(orgId, 'GSTR3B', cleanGstin, cleanPeriod);
    if (log3b?.json) {
      await saveGstr3bToPortal(api, { gstin: cleanGstin, period: cleanPeriod, data: log3b.json, otp });
    }
    await submitGstr3b(api, { gstin: cleanGstin, period: cleanPeriod, otp });
    await offsetGstr3bLiability(api, { gstin: cleanGstin, period: cleanPeriod, otp });
    const f3 = await fileGstr3b(api, repo, orgId, { gstin: cleanGstin, period: cleanPeriod, pan: signerPan, evc: cleanEvc, otp });
    gstr3bAck = f3?.ack_num || f3?.ackNum || demoArn(cleanGstin, cleanPeriod, 'R3');
  } else {
    gstr1Ack = gstr1Ack || demoArn(cleanGstin, cleanPeriod, 'R1');
    gstr3bAck = gstr3bAck || demoArn(cleanGstin, cleanPeriod, 'R3');

    const prev1 = await repo.getReturn(orgId, 'GSTR1', cleanGstin, cleanPeriod);
    await repo.saveReturn(orgId, {
      ...(prev1 || {}),
      return_type: 'GSTR1',
      gstin: cleanGstin,
      period: cleanPeriod,
      filing_status: 'filed',
      ack_num: gstr1Ack,
      filed_at: now,
      filed_via: 'month_end_simulation',
    });

    const prev3 = await repo.getReturn(orgId, 'GSTR3B', cleanGstin, cleanPeriod);
    await repo.saveReturn(orgId, {
      ...(prev3 || {}),
      return_type: 'GSTR3B',
      gstin: cleanGstin,
      period: cleanPeriod,
      filing_status: 'filed',
      ack_num: gstr3bAck,
      filed_at: now,
      filed_via: 'month_end_simulation',
    });
  }

  const next = await repo.saveApproval(orgId, {
    ...existing,
    step: 'completed',
    status: 'Running',
    evc_verified: true,
    gstr1_ack_num: gstr1Ack,
    gstr3b_ack_num: gstr3bAck,
    history: appendHistory(existing, {
      action: 'filed',
      step: 'completed',
      status: 'Running',
      note: `Filed GSTR-1 (${gstr1Ack}) & GSTR-3B (${gstr3bAck})`,
    }),
  });
  return { paused: null, doc: next };
}

export async function stepFinalize(repo, orgId, { gstin, period, today = new Date() }) {
  const cleanGstin = validateGstin(gstin, { label: 'GSTIN' });
  const cleanPeriod = assertPeriod(period);
  const existing = await repo.getApproval(orgId, cleanGstin, cleanPeriod);
  if (!existing) {
    throw new GstValidationError('NOT_FOUND', `No month-end close found for ${cleanGstin} (${cleanPeriod})`);
  }

  let cal1 = await repo.getCalendarEntry(orgId, cleanGstin, 'GSTR1', cleanPeriod);
  let calIff = !cal1 ? await repo.getCalendarEntry(orgId, cleanGstin, 'IFF', cleanPeriod) : null;
  let cal3b = await repo.getCalendarEntry(orgId, cleanGstin, 'GSTR3B', cleanPeriod);
  let calCmp = await repo.getCalendarEntry(orgId, cleanGstin, 'CMP08', cleanPeriod);
  let cal6 = await repo.getCalendarEntry(orgId, cleanGstin, 'GSTR6', cleanPeriod);
  if (!cal1 && !calIff && !cal3b && !calCmp && !cal6) {
    await generateCalendarForOrg(repo, orgId, { periods: [cleanPeriod], gstin: cleanGstin, today });
    cal1 = await repo.getCalendarEntry(orgId, cleanGstin, 'GSTR1', cleanPeriod);
    calIff = !cal1 ? await repo.getCalendarEntry(orgId, cleanGstin, 'IFF', cleanPeriod) : null;
    cal3b = await repo.getCalendarEntry(orgId, cleanGstin, 'GSTR3B', cleanPeriod);
    calCmp = await repo.getCalendarEntry(orgId, cleanGstin, 'CMP08', cleanPeriod);
    cal6 = await repo.getCalendarEntry(orgId, cleanGstin, 'GSTR6', cleanPeriod);
  }

  const filedIso = toIsoDate(today);
  const filedTargets = [
    [cal1, 'GSTR1', existing.gstr1_ack_num],
    [calIff, 'IFF', existing.gstr1_ack_num],
    [cal3b, 'GSTR3B', existing.gstr3b_ack_num],
    [calCmp, 'CMP08', existing.gstr3b_ack_num || existing.gstr1_ack_num],
    [cal6, 'GSTR6', existing.gstr1_ack_num || existing.gstr3b_ack_num],
  ];
  for (const [entry, returnType, ackNum] of filedTargets) {
    if (!entry) continue;
    await updateCalendarStatus(repo, orgId, {
      gstin: cleanGstin,
      returnType,
      period: cleanPeriod,
      status: 'Filed',
      filedOn: filedIso,
      ackNum,
      today,
    });
  }

  const completed = await repo.saveApproval(orgId, {
    ...existing,
    step: 'completed',
    status: 'Completed',
    completed_at: new Date().toISOString(),
    history: appendHistory(existing, {
      action: 'completed',
      step: 'completed',
      status: 'Completed',
      note: 'Compliance Calendar marked Filed',
    }),
  });

  await emitAlert(repo, orgId, {
    category: 'month_end',
    severity: 'info',
    title: `Month-End Close Completed: ${cleanGstin} (${periodLabel(cleanPeriod)})`,
    message: `GSTR-1 (${existing.gstr1_ack_num}) and GSTR-3B (${existing.gstr3b_ack_num}) filed and Compliance Calendar updated.`,
    gstin: cleanGstin,
    period: cleanPeriod,
    dedup_key: `month-end:${cleanGstin}:${cleanPeriod}:completed`,
  });

  return completed;
}

/** In-process helper used when running without an external Temporal server (or inside tests). */
export async function runMonthEndPreparePhase(deps, orgId, opts) {
  const { repo, returnsApiFor } = deps;
  await initMonthEndRun(repo, orgId, { ...opts, hasPortalApi: Boolean(returnsApiFor) });
  await stepBooksCheck(repo, orgId, { gstin: opts.gstin, period: opts.period, ledger: opts.ledger, tolerance: opts.tolerance });
  await stepRecon2b({ repo, returnsApiFor }, orgId, { gstin: opts.gstin, period: opts.period, otp: opts.otp });
  return stepPrepareDrafts(repo, orgId, {
    gstin: opts.gstin,
    period: opts.period,
    advancesReceived: opts.advancesReceived,
    advancesAdjusted: opts.advancesAdjusted,
  });
}

export async function runMonthEndPostApprovalPhase(deps, orgId, opts) {
  const { repo, returnsApiFor } = deps;
  const otpRes = await stepPortalOtp({ repo, returnsApiFor }, orgId, { gstin: opts.gstin, period: opts.period, otp: opts.otp });
  if (otpRes.paused) return otpRes.doc;
  const fileRes = await stepFileReturns({ repo, returnsApiFor }, orgId, {
    gstin: opts.gstin,
    period: opts.period,
    evc: opts.evc,
    pan: opts.pan,
    otp: opts.otp,
  });
  if (fileRes.paused) return fileRes.doc;
  return stepFinalize(repo, orgId, { gstin: opts.gstin, period: opts.period, today: opts.today });
}

export async function listMonthEndRuns(repo, orgId, filters = {}) {
  const query = {};
  if (filters.gstin) query.gstin = validateGstin(filters.gstin, { label: 'GSTIN' });
  if (filters.period) query.period = assertPeriod(filters.period);
  if (filters.status) {
    if (!MONTH_END_STATUSES.includes(filters.status)) {
      throw new GstValidationError('STATUS_INVALID', `status must be one of ${MONTH_END_STATUSES.join(', ')}`, { field: 'status' });
    }
    query.status = filters.status;
  }
  const items = await repo.listApprovals(orgId, query);
  const summary = {
    total: items.length,
    pending_approval: items.filter((r) => r.status === 'Pending').length,
    action_required: items.filter((r) => r.status === 'OtpRequired' || r.status === 'EvcRequired').length,
    completed: items.filter((r) => r.status === 'Completed').length,
    rejected: items.filter((r) => r.status === 'Rejected').length,
  };
  return { summary, items };
}

export async function getMonthEndRun(repo, orgId, { gstin, period }) {
  const cleanGstin = validateGstin(gstin, { label: 'GSTIN' });
  const cleanPeriod = assertPeriod(period);
  const doc = await repo.getApproval(orgId, cleanGstin, cleanPeriod);
  if (!doc) {
    throw new GstValidationError('NOT_FOUND', `No month-end close found for ${cleanGstin} (${cleanPeriod})`);
  }
  return doc;
}
