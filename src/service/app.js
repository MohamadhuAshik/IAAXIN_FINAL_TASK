/**
 * GST core HTTP API (Express). Mount under /gst/v1 in your API gateway.
 *
 * Auth is NOT done here: put your NDE auth middleware in front and set req.orgId (tenant).
 * Portal clients are created per request through `portalFor(orgId, settings)`, so credentials
 * come from your vault and each org uses its own GSP login and GSTIN.
 *
 * Errors: GstValidationError -> 422, GstApiError -> 502 (portal said no), GstServerError -> 503
 * (portal down; safe to retry — queue it in Temporal for bulk/background work).
 */
import express from 'express';
import { assertGstDocument, assertGstAdjustment } from '../schema/index.js';
import { computeTaxes } from '../tax/engine.js';
import { buildEInvoicePayload, CANCEL_REASON_CODES as EINV_CANCEL } from '../einvoice/payload.js';
import { EWaybillData } from '../ewaybill/payload.js';
import { buildGstr1 } from '../gstr1/json.js';
import { validateGstin, guessGstCategory } from '../gstin.js';
import { withDefaults } from '../settings.js';
import { GstValidationError } from '../errors.js';
import { GstApiError, GstServerError } from '../portal/client.js';
import { fiscalYear } from './repository.js';
import { importReturn } from '../gstr2/importer.js';
import {
  generateWithRetry,
  syncEInvoiceByIrn,
  cancelDocumentWithAutoIrn,
  cancelActiveEWaybillBeforeIrn,
  autoGenerateForDocument,
  isEligibleForAutoGeneration,
  createBulkGenerationJob,
  runBulkGenerationInProcess,
  summarizeBulkJob,
} from './generation.js';
import { buildInvoicePdfBuffer, buildQrPayload } from '../exports/invoicePdf.js';
import { buildReturnAckPdfBuffer } from '../exports/returnAckPdf.js';
import { encodeQrMatrix, qrMatrixToSvg } from '../exports/qrCode.js';
import { searchHsn } from './hsn.js';
import { assertNoSecrets, mapPortalGstinInfo, mergeEffectiveSettings, normalizeGstinRegistration } from './gstinRegistry.js';
import { lookupTransporterFromPortal, normalizeTransporterPayload } from './transporters.js';
import {
  appendEwbHistory,
  getEWaybillHistory,
  listEwbTracker,
  listEwbValidity,
  runEwbExpiryWatch,
  runEwbStatusSync,
  syncEWaybillByNumber,
  syncEWaybillsByDate,
} from './ewaybillMonitor.js';
import { extendCalendarDueDate, generateCalendarForOrg, listCalendarWithSummary, updateCalendarStatus } from './calendar.js';
import { createNotice, deleteNoticeById, getNoticeById, listNoticesWithSummary, updateNotice } from './notices.js';
import { emitAlert, generateAllDueReminders, listNotificationsWithSummary, markAlertRead, markAllAlertsRead } from './notifications.js';
import { createMailerService } from './mailer.js';
import { getReturnHistoryDetail, listReturnHistory } from './returnHistory.js';
import {
  getMonthEndRun,
  initMonthEndRun,
  listMonthEndRuns,
  recordApprovalDecision,
  runMonthEndPostApprovalPhase,
  runMonthEndPreparePhase,
  stepFileReturns,
  stepFinalize,
  stepPortalOtp,
} from './monthEnd.js';
import {
  createChallan,
  deleteChallanById,
  getChallanById,
  listChallansWithSummary,
  payChallan,
  updateChallan,
} from './challans.js';
import { exportGstr2b, exportGstr2a } from '../exports/gstr2Excel.js';
import { exportGstr1Excel, storeShape } from '../exports/gstr1Excel.js';
import { exportGstr1BooksExcel, exportGstr1ReconcileExcel } from '../exports/gstr1BooksReconcileExcel.js';
import { exportReconciliationExcel } from '../exports/reconciliationExcel.js';
import { summarizeGstr1 } from '../gstr1/summary.js';
import { formatPeriod, DEFERRED } from '../itc/claimPeriod.js';
import { computeStatutoryItcSetOff, extractGstr3bLiabilityAndItc } from '../itc/setOff.js';
import { buildItcLedger } from '../itc/ledger.js';
import { buildVendorItcSummary, upsertVendorFollowup } from '../itc/vendorFollowup.js';
import { OtpRequiredError, InvalidOtpError } from '../portal/returnsClient.js';
import {
  downloadGstr2b, downloadGstr2a, downloadIms, completeQueuedIms, uploadIms, checkImsUpload, uploadGstr1, gstr1UploadStatus, proceedGstr1, fileGstr1, compareGstr1WithPortal,
  saveGstr3bToPortal, gstr3bPortalView, submitGstr3b, offsetGstr3bLiability, fileGstr3b, completeQueuedReturn, regenerateGstr2b, gstr2bRegenerationStatus
} from '../returns/portalFlows.js';
import { buildGstr3b } from '../gstr3b/gstr3b.js';
import { buildGstr1a, fileGstr1a } from '../returns/gstr1a.js';
import {
  taxRateWiseSummary, hsnSummaryOutward, hsnSummaryInward, register, eInvoiceSummary,
  ewayBillRegister,
  gstinWiseSummary,
  yearWiseSummary,
  monthlyLiabilitySummary,
  itcSummaryReport,
  payableVsPaidReport,
  complianceStatusReport,
  resolveReportBounds,
} from '../reports/reports.js';
import { runBooksCheck, assertBooksInSync } from '../reports/booksCheck.js';
import { importIms, updateImsAction, getImsUploadData, markImsUploaded } from '../ims/ims.js';
import { runReconciliation, getReconciliationData, linkDocuments, unlinkDocuments, applyAction } from '../reconcile/service.js';
import { reconcileGstr1Vs3b } from '../reconcile/gstr1Vs3b.js';
import { resolveDuplicatePurchase, scanDuplicatePurchases } from '../reconcile/duplicates.js';

const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/** Quarterly (QRMP) filers: the quarter-end month covers the whole quarter (get_gstr_1_from_and_to_date) */
export function gstr1Range(period, filingPreference) {
  const r = periodRange(period);
  const m = Number(period.slice(0, 2));
  if (filingPreference === 'Quarterly' && m % 3 === 0) r.fromDate = `${period.slice(2)}-${String(m - 2).padStart(2, '0')}-01`;
  return r;
}

/** Invoice keys already filed in this quarter's IFF months (get_already_filed_docs) */
async function filedIffKeys(repo, orgId, gstin, period) {
  const m = Number(period.slice(0, 2)); const y = period.slice(2); const keys = [];
  for (const mm of [m - 1, m - 2]) {
    const log = await repo.getReturn(orgId, 'GSTR1', gstin, `${String(mm).padStart(2, '0')}${y}`);
    if (!log?.books || log.filing_status !== 'filed') continue;
    for (const sub of ['B2B Regular', 'B2B Reverse Charge', 'SEZ With Payment of Tax', 'SEZ Without Payment of Tax', 'Deemed Exports', 'Credit/Debit Notes (Registered)']) {
      keys.push(...Object.keys(log.books[sub] || {}));
    }
  }
  return keys;
}

/** "MMYYYY" -> first and last day */
export function periodRange(period) {
  if (!/^(0[1-9]|1[0-2])\d{4}$/.test(period || '')) throw new GstValidationError('PERIOD_INVALID', 'period must be MMYYYY, e.g. 042026', { field: 'period' });
  const m = Number(period.slice(0, 2)); const y = Number(period.slice(2));
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { fromDate: `${y}-${String(m).padStart(2, '0')}-01`, toDate: `${y}-${String(m).padStart(2, '0')}-${last}` };
}

/**
 * @param {object} deps
 * @param {import('./repository.js').MongoRepository} deps.repo
 * @param {(orgId:string, settings:object)=>Promise<{einvoice:import('../portal/client.js').EInvoiceApi, ewaybill:import('../portal/client.js').EWaybillApi}>} [deps.portalFor]
 * @param {()=>Promise<import('@temporalio/client').Client|null>} [deps.temporalClientFor]
 * @param {()=>Date} [deps.now]
 * @param {(gstin:string)=>Promise<string|null>} [deps.hsnDescriptions]
 */
export function createGstRouter({ repo, portalFor, returnsApiFor, temporalClientFor, mailer = null, now = () => new Date() }) {
  const effectiveMailer = mailer || createMailerService(repo);
  if (mailer || effectiveMailer.isConfigured) {
    repo.__defaultSendEmail = effectiveMailer.sendEmail;
  }
  const r = express.Router();
  r.use(express.json({ limit: '10mb' }));
  r.use((req, _res, next) => (req.orgId ? next() : next(new GstValidationError('NO_TENANT', 'Missing tenant (req.orgId) — mount behind NDE auth'))));

  const settingsOf = async (orgId, gstin) => {
    const orgSettings = (await repo.getSettings(orgId)) || {};
    const gstinEntry = gstin && repo.getGstinRegistration ? await repo.getGstinRegistration(orgId, gstin) : null;
    return mergeEffectiveSettings(orgSettings, gstinEntry);
  };
  const filingPrefOf = async (orgId, gstin, explicit) => {
    if (explicit) return explicit;
    const reg = gstin && repo.getGstinRegistration ? await repo.getGstinRegistration(orgId, gstin) : null;
    return reg?.filing_frequency || 'Monthly';
  };
  const load = async (req) => {
    const d = await repo.getDocument(req.orgId, req.params.docType, req.params.name, req.query.fy);
    if (!d) throw new GstValidationError('NOT_FOUND', `${req.params.docType} ${req.params.name} not found`);
    return d;
  };
  const portal = async (orgId, settings) => {
    if (!portalFor) throw new GstValidationError('GSP_NOT_CONFIGURED', 'GST portal access is not configured');
    return portalFor(orgId, settings);
  };
  const opts = () => ({ today: now() });

  // ---------- settings ----------
  r.get('/settings', ah(async (req, res) => res.json(await settingsOf(req.orgId, req.query.gstin))));
  r.put('/settings', ah(async (req, res) => {
    const { org_id: _ignored, ...s } = req.body || {};
    assertNoSecrets(s, 'GST settings');
    await repo.saveSettings(req.orgId, s);
    res.json(await settingsOf(req.orgId));
  }));

  // ---------- GSTIN registry (Phase 1: multi-GSTIN masters, business profile, per-GSTIN settings) ----------
  r.get('/gstins', ah(async (req, res) => {
    const q = {};
    if (req.query.active !== undefined) q.is_active = req.query.active === 'true';
    const items = await repo.listGstinRegistrations(req.orgId, q);
    const orgSettings = (await repo.getSettings(req.orgId)) || {};
    res.json(items.map((entry) => ({ ...entry, effective_settings: mergeEffectiveSettings(orgSettings, entry) })));
  }));

  r.get('/gstins/:gstin', ah(async (req, res) => {
    const gstin = validateGstin(req.params.gstin);
    const entry = await repo.getGstinRegistration(req.orgId, gstin);
    if (!entry) throw new GstValidationError('NOT_FOUND', `GSTIN ${gstin} is not registered for this organisation`);
    res.json({ ...entry, effective_settings: await settingsOf(req.orgId, gstin) });
  }));

  r.put('/gstins/:gstin', ah(async (req, res) => {
    const gstin = validateGstin(req.params.gstin);
    const existing = await repo.getGstinRegistration(req.orgId, gstin);
    const normalized = normalizeGstinRegistration(gstin, req.body || {}, existing);
    const saved = await repo.saveGstinRegistration(req.orgId, normalized);
    res.json({ ...saved, effective_settings: await settingsOf(req.orgId, gstin) });
  }));

  r.post('/gstins/:gstin/refresh', ah(async (req, res) => {
    const gstin = validateGstin(req.params.gstin);
    const existing = await repo.getGstinRegistration(req.orgId, gstin);
    const settings = await settingsOf(req.orgId, gstin);
    const { einvoice } = await portal(req.orgId, settings);
    const info = await einvoice.getGstinInfo(gstin);
    const portalProfile = mapPortalGstinInfo(gstin, info);
    await repo.saveGstin(portalProfile);
    const addresses = portalProfile.address
      ? [portalProfile.address, ...(existing?.addresses || []).filter((a) => a.source !== 'portal')]
      : (existing?.addresses || []);
    if (portalProfile.address) portalProfile.address.source = 'portal';
    const merged = normalizeGstinRegistration(gstin, {
      legal_name: portalProfile.legal_name ?? existing?.legal_name ?? null,
      trade_name: portalProfile.trade_name ?? existing?.trade_name ?? null,
      registration_type: existing?.registration_type ?? portalProfile.gst_category,
      portal_status: portalProfile.status ?? null,
      is_blocked: Boolean(portalProfile.is_blocked),
      registration_date: portalProfile.registration_date ?? existing?.registration_date ?? null,
      cancelled_date: portalProfile.cancelled_date ?? existing?.cancelled_date ?? null,
      addresses,
      portal_refreshed_at: now(),
    }, existing);
    const saved = await repo.saveGstinRegistration(req.orgId, merged);
    res.json({ ...saved, effective_settings: await settingsOf(req.orgId, gstin) });
  }));

  r.delete('/gstins/:gstin', ah(async (req, res) => {
    const gstin = validateGstin(req.params.gstin);
    const out = await repo.deleteGstinRegistration(req.orgId, gstin);
    if (!out.deleted) throw new GstValidationError('NOT_FOUND', `GSTIN ${gstin} is not registered for this organisation`);
    res.json({ deleted: true, gstin });
  }));

  // ---------- Transporters Master & NIC Lookup (Gap #55 / Build Plan #17) ----------
  r.get('/transporters', ah(async (req, res) => {
    const q = {};
    if (req.query.active !== undefined) q.is_active = req.query.active === 'true';
    const items = await repo.listTransporters(req.orgId, q);
    const search = String(req.query.search || '').trim().toLowerCase();
    const filtered = search
      ? items.filter((t) => [t.transporter_id, t.transporter_name, t.legal_name, t.trade_name, t.state, t.default_vehicle_no]
        .filter(Boolean).some((v) => String(v).toLowerCase().includes(search)))
      : items;
    res.json(filtered);
  }));

  r.get('/transporters/lookup', ah(async (req, res) => {
    const trnNo = String(req.query.trn_no || req.query.transporter_id || '').trim();
    const save = req.query.save === 'true';
    const settings = await settingsOf(req.orgId);
    const api = await portal(req.orgId, settings);
    res.json(await lookupTransporterFromPortal({ repo, orgId: req.orgId, trnNo, api, save, now: now() }));
  }));

  r.get('/transporters/:id', ah(async (req, res) => {
    const id = validateGstin(req.params.id, { label: 'Transporter ID', isTransporterId: true });
    const entry = await repo.getTransporter(req.orgId, id);
    if (!entry) throw new GstValidationError('NOT_FOUND', `Transporter ${id} not found`);
    res.json(entry);
  }));

  r.post('/transporters', ah(async (req, res) => {
    const normalized = normalizeTransporterPayload(null, req.body || {});
    const existing = await repo.getTransporter(req.orgId, normalized.transporter_id);
    const merged = existing ? normalizeTransporterPayload(normalized.transporter_id, req.body || {}, existing) : normalized;
    const saved = await repo.saveTransporter(req.orgId, merged);
    res.status(201).json(saved);
  }));

  r.put('/transporters/:id', ah(async (req, res) => {
    const id = validateGstin(req.params.id, { label: 'Transporter ID', isTransporterId: true });
    const existing = await repo.getTransporter(req.orgId, id);
    const normalized = normalizeTransporterPayload(id, req.body || {}, existing);
    res.json(await repo.saveTransporter(req.orgId, normalized));
  }));

  r.delete('/transporters/:id', ah(async (req, res) => {
    const id = validateGstin(req.params.id, { label: 'Transporter ID', isTransporterId: true });
    const out = await repo.deleteTransporter(req.orgId, id);
    if (!out.deleted) throw new GstValidationError('NOT_FOUND', `Transporter ${id} not found`);
    res.json({ deleted: true, transporter_id: id });
  }));

  // ---------- Compliance calendar (Phase 1, Build Plan #9) ----------
  r.get('/calendar', ah(async (req, res) => {
    res.json(await listCalendarWithSummary(repo, req.orgId, req.query, now()));
  }));

  r.post('/calendar/generate', ah(async (req, res) => {
    const { period, periods, gstin } = req.body || {};
    res.json(await generateCalendarForOrg(repo, req.orgId, { period, periods, gstin, today: now() }));
  }));

  r.patch('/calendar/:gstin/:returnType/:period/extend', ah(async (req, res) => {
    const { extended_due_date: extendedDueDate, reason } = req.body || {};
    res.json(await extendCalendarDueDate(repo, req.orgId, {
      gstin: req.params.gstin,
      returnType: req.params.returnType,
      period: req.params.period,
      extendedDueDate,
      reason,
      today: now(),
    }));
  }));

  r.patch('/calendar/:gstin/:returnType/:period/status', ah(async (req, res) => {
    const { status, filed_on: filedOn, ack_num: ackNum } = req.body || {};
    res.json(await updateCalendarStatus(repo, req.orgId, {
      gstin: req.params.gstin,
      returnType: req.params.returnType,
      period: req.params.period,
      status,
      filedOn,
      ackNum,
      today: now(),
    }));
  }));

  // ---------- GST Notices Register (Phase 1, Build Plan #10) ----------
  r.get('/notices', ah(async (req, res) => {
    res.json(await listNoticesWithSummary(repo, req.orgId, req.query, now()));
  }));

  r.post('/notices', ah(async (req, res) => {
    res.status(201).json(await createNotice(repo, req.orgId, req.body || {}, { today: now() }));
  }));

  r.get('/notices/:noticeId', ah(async (req, res) => {
    res.json(await getNoticeById(repo, req.orgId, req.params.noticeId, now()));
  }));

  r.patch('/notices/:noticeId', ah(async (req, res) => {
    res.json(await updateNotice(repo, req.orgId, req.params.noticeId, req.body || {}, { today: now() }));
  }));

  r.delete('/notices/:noticeId', ah(async (req, res) => {
    res.json(await deleteNoticeById(repo, req.orgId, req.params.noticeId));
  }));

  // ---------- Alerts & Notifications (Phase 1, Build Plan #11) ----------
  r.get('/notifications', ah(async (req, res) => {
    res.json(await listNotificationsWithSummary(repo, req.orgId, req.query));
  }));

  r.post('/notifications', ah(async (req, res) => {
    res.status(201).json(await emitAlert(repo, req.orgId, req.body || {}, { sendEmail: effectiveMailer.sendEmail }));
  }));

  r.post('/notifications/read-all', ah(async (req, res) => {
    res.json(await markAllAlertsRead(repo, req.orgId, req.body || {}));
  }));

  r.patch('/notifications/:notificationId/read', ah(async (req, res) => {
    const read = req.body?.read !== undefined ? Boolean(req.body.read) : true;
    res.json(await markAlertRead(repo, req.orgId, req.params.notificationId, read));
  }));

  r.post('/notifications/run-reminders', ah(async (req, res) => {
    const { calendar_days_ahead: calDays, notice_days_ahead: noticeDays } = req.body || {};
    res.json(await generateAllDueReminders({
      repo,
      orgIds: [req.orgId],
      today: now(),
      sendEmail: effectiveMailer.sendEmail,
      ...(calDays !== undefined ? { calendarDaysAhead: Number(calDays) } : {}),
      ...(noticeDays !== undefined ? { noticeDaysAhead: Number(noticeDays) } : {}),
    }));
  }));

  r.post('/notifications/test-email', ah(async (req, res) => {
    res.json(await effectiveMailer.sendTestEmail(req.orgId, req.body?.to, req.body?.gstin));
  }));

  // ---------- documents ----------
  r.post('/calculate', ah(async (req, res) => {
    const doc = assertGstDocument(req.body);
    res.json(await computeTaxes(doc, { posBasis: (await settingsOf(req.orgId, doc.company_gstin)).pos_basis }));
  }));

  r.post('/documents', ah(async (req, res) => {
    const doc = assertGstDocument(req.body);
    validateGstin(doc.company_gstin, { label: 'Company GSTIN' });
    if (doc.billing_address?.gstin) validateGstin(doc.billing_address.gstin, { label: 'Party GSTIN' });
    const settings = await settingsOf(req.orgId, doc.company_gstin);
    const computed = await computeTaxes(doc, { posBasis: settings.pos_basis });
    if (computed.doc_type === 'purchase_invoice') {
      // set_or_validate_itc_claim_period: default to the posting month; later matches / IMS actions move it
      const existing = await repo.getDocument(req.orgId, computed.doc_type, computed.name, fiscalYear(computed.posting_date));
      if (!computed.itc_claim_period) computed.itc_claim_period = existing?.itc_claim_period || formatPeriod(computed.posting_date);
      if (computed.itc_claim_period !== DEFERRED && !/^(0[1-9]|1[0-2])\d{4}$/.test(computed.itc_claim_period)) {
        throw new GstValidationError('ITC_CLAIM_PERIOD_FORMAT', `ITC Claim Period '${computed.itc_claim_period}' must be in MMYYYY format`, { field: 'itc_claim_period' });
      }
    }
    const saved = await repo.saveDocument(req.orgId, computed);

    // Gap #18 / Build Plan #12: Auto-generate e-Invoice / e-Waybill when enabled & eligible
    const autoParam = String(req.query.auto_generate || '').toLowerCase();
    const elig = isEligibleForAutoGeneration(saved, settings);
    if ((elig.einvoice || elig.ewaybill) && autoParam !== 'false') {
      const tc = temporalClientFor ? await temporalClientFor() : null;
      if (tc) {
        const workflowId = `auto-gen-${req.orgId}-${saved.doc_type}-${saved.name}-${saved.fiscal_year}`.replace(/[^A-Za-z0-9_.-]+/g, '_');
        let alreadyStarted = false;
        try {
          await tc.workflow.start('autoGenerateEInvoiceEwb', {
            taskQueue: 'gst',
            workflowId,
            args: [{ orgId: req.orgId, docType: saved.doc_type, name: saved.name, fy: saved.fiscal_year }],
          });
        } catch (err) {
          if (/already started|already exists/i.test(err?.message || '')) alreadyStarted = true;
          else throw err;
        }
        const queuePatch = {};
        if (elig.einvoice && !saved.irn) queuePatch.einvoice_status = 'Queued';
        if (elig.ewaybill && !saved.ewaybill) queuePatch.e_waybill_status = 'Queued';
        if (Object.keys(queuePatch).length > 0) {
          await repo.updateDocument(req.orgId, saved, queuePatch);
        }
        const refreshed = await repo.getDocument(req.orgId, saved.doc_type, saved.name, saved.fiscal_year);
        return res.status(201).json({
          ...refreshed,
          auto_generation: { mode: 'temporal', workflow_id: workflowId, already_started: alreadyStarted },
        });
      }
      if (autoParam === 'true' && portalFor) {
        const autoRes = await autoGenerateForDocument({ repo, orgId: req.orgId, doc: saved, settings, portalFor: portal, today: now() });
        const refreshed = await repo.getDocument(req.orgId, saved.doc_type, saved.name, saved.fiscal_year);
        return res.status(201).json({
          ...refreshed,
          auto_generation: { mode: 'in_process', ...autoRes },
        });
      }
    }
    return res.status(201).json(saved);
  }));

  r.get('/documents', ah(async (req, res) => {
    const docs = await repo.listDocuments({
      orgId: req.orgId,
      docType: req.query.doc_type || undefined,
      companyGstin: req.query.company_gstin || undefined,
      fromDate: req.query.from_date || undefined,
      toDate: req.query.to_date || undefined,
    });
    const ewbLogs = repo.listEWaybills ? await repo.listEWaybills(req.orgId) : [];
    const ewbByNo = new Map(ewbLogs.filter((e) => e.e_waybill_number).map((e) => [String(e.e_waybill_number), e]));
    const q = String(req.query.search || '').trim().toLowerCase();
    const statusFilter = String(req.query.status || '').trim();
    const enriched = docs.map((d) => {
      const ewbLog = d.ewaybill ? ewbByNo.get(String(d.ewaybill)) : null;
      return {
        ...d,
        ewaybill_date: ewbLog?.e_waybill_date ?? null,
        ewaybill_valid_upto: ewbLog?.valid_upto ?? null,
      };
    });
    const filtered = enriched
      .filter((d) => {
        if (q) {
          const hay = [d.name, d.party_name, d.bill_no, d.irn, d.ewaybill, d.company_gstin, d.place_of_supply]
            .filter(Boolean)
            .join(' ')
            .toLowerCase();
          if (!hay.includes(q)) return false;
        }
        if (statusFilter === 'cancelled') return d.docstatus === 2;
        if (statusFilter === 'irn_generated') return Boolean(d.irn);
        if (statusFilter === 'irn_pending') return d.doc_type === 'sales_invoice' && !d.irn && d.docstatus !== 2;
        if (statusFilter === 'ewb_generated') return Boolean(d.ewaybill);
        if (statusFilter === 'ewb_pending') return d.doc_type !== 'bill_of_entry' && !d.ewaybill && d.docstatus !== 2;
        return true;
      })
      .sort((a, b) => {
        const pd = String(b.posting_date || '').localeCompare(String(a.posting_date || ''));
        if (pd !== 0) return pd;
        return new Date(b.modified || b.creation || 0).getTime() - new Date(a.modified || a.creation || 0).getTime();
      });
    const summary = {
      total: filtered.length,
      sales_invoices: filtered.filter((d) => d.doc_type === 'sales_invoice').length,
      purchase_invoices: filtered.filter((d) => d.doc_type === 'purchase_invoice').length,
      einvoice_generated: filtered.filter((d) => Boolean(d.irn)).length,
      ewaybill_generated: filtered.filter((d) => Boolean(d.ewaybill)).length,
      cancelled: filtered.filter((d) => d.docstatus === 2).length,
    };
    res.json({ summary, items: filtered });
  }));

  r.get('/documents/:docType/:name', ah(async (req, res) => res.json(await load(req))));

  r.get('/documents/:docType/:name/pdf', ah(async (req, res) => {
    const doc = await load(req);
    const einvoiceLog = doc.irn && repo.getEInvoice ? await repo.getEInvoice(req.orgId, doc.irn) : null;
    const ewbLogs = doc.ewaybill && repo.listEWaybills ? await repo.listEWaybills(req.orgId, { e_waybill_number: String(doc.ewaybill) }) : [];
    const ewaybillLog = ewbLogs[0] || null;
    const buffer = buildInvoicePdfBuffer(doc, { einvoiceLog, ewaybillLog });
    const safeName = String(doc.name || 'document').replace(/[^A-Za-z0-9_.-]+/g, '_');
    const suffix = doc.irn ? '_einvoice' : '';
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}${suffix}.pdf"`);
    res.send(buffer);
  }));

  // ISD recipient invoices and ITC reversal / reclaim journals: amounts as given, no tax computation
  r.post('/adjustments', ah(async (req, res) => {
    const doc = assertGstAdjustment(req.body);
    validateGstin(doc.company_gstin, { label: 'Company GSTIN' });
    if (doc.isd_gstin) validateGstin(doc.isd_gstin, { label: 'ISD GSTIN' });
    if (doc.doc_type === 'isd_recipient_invoice' && !doc.itc_claim_period) {
      const existing = await repo.getDocument(req.orgId, doc.doc_type, doc.name, fiscalYear(doc.posting_date));
      doc.itc_claim_period = existing?.itc_claim_period || formatPeriod(doc.posting_date);
    }
    res.status(201).json(await repo.saveDocument(req.orgId, doc));
  }));

  r.post('/documents/:docType/:name/cancel', ah(async (req, res) => {
    const d = await load(req);
    const settings = await settingsOf(req.orgId, d.company_gstin);
    const autoCancelIrn = Boolean(req.body?.auto_cancel_irn);
    if (d.irn && autoCancelIrn && temporalClientFor) {
      const tc = await temporalClientFor();
      if (tc) {
        const workflowId = `auto-cancel-${req.orgId}-${d.doc_type}-${d.name}-${d.fiscal_year}`.replace(/[^A-Za-z0-9_.-]+/g, '_');
        try {
          const result = await tc.workflow.execute('autoCancel', {
            taskQueue: 'gst',
            workflowId,
            args: [{
              orgId: req.orgId,
              docType: d.doc_type,
              name: d.name,
              fy: d.fiscal_year,
              reason: req.body?.reason,
              remark: req.body?.remark,
            }],
          });
          return res.json({ ...result, execution_mode: 'temporal', workflow_id: workflowId });
        } catch (err) {
          const inner = err?.cause?.cause || err?.cause || err;
          if (inner?.type && ['EINV_CANCEL_WINDOW_EXPIRED', 'EWB_ACTIVE_CANCEL_FIRST', 'CANCEL_REASON', 'CANCEL_EINVOICE_FIRST', 'EWB_CANCEL_WINDOW'].includes(inner.type)) {
            throw new GstValidationError(inner.type, inner.message, inner.details || {});
          }
          throw err;
        }
      }
    }
    const result = await cancelDocumentWithAutoIrn({
      repo,
      orgId: req.orgId,
      doc: d,
      portalFor: portal,
      settings,
      autoCancelIrn,
      reason: req.body?.reason,
      remark: req.body?.remark,
      today: now(),
    });
    return res.json(result);
  }));

  // ---------- e-Invoice ----------
  const assertEInvoiceDoctype = (doc) => {
    if (doc.doc_type !== 'sales_invoice') {
      throw new GstValidationError(
        'EINV_NOT_APPLICABLE_DOCTYPE',
        `e-Invoice is only applicable to sales_invoice, not ${doc.doc_type}`,
        { title: 'e-Invoice Not Applicable' },
      );
    }
  };

  r.get('/documents/:docType/:name/e-invoice', ah(async (req, res) => {
    const doc = await load(req);
    assertEInvoiceDoctype(doc);
    if (!doc.irn) throw new GstValidationError('EINV_NOT_GENERATED', 'No e-Invoice found for this document');
    const log = repo.getEInvoice ? await repo.getEInvoice(req.orgId, doc.irn) : null;
    res.json({ irn: doc.irn, einvoice_status: doc.einvoice_status || 'Generated', ...(log || {}) });
  }));

  r.get('/documents/:docType/:name/e-invoice/qr', ah(async (req, res) => {
    const doc = await load(req);
    assertEInvoiceDoctype(doc);
    if (!doc.irn) throw new GstValidationError('EINV_NOT_GENERATED', 'No e-Invoice found for this document');
    const log = repo.getEInvoice ? await repo.getEInvoice(req.orgId, doc.irn) : null;
    const svg = qrMatrixToSvg(encodeQrMatrix(buildQrPayload(doc, log)));
    res.setHeader('Content-Type', 'image/svg+xml');
    res.setHeader('Cache-Control', 'no-store');
    res.send(svg);
  }));

  r.post('/documents/:docType/:name/e-invoice/sync', ah(async (req, res) => {
    const doc = await load(req);
    assertEInvoiceDoctype(doc);
    const settings = await settingsOf(req.orgId, doc.company_gstin);
    const entry = await syncEInvoiceByIrn({ repo, orgId: req.orgId, doc, api: await portal(req.orgId, settings), today: now() });
    res.json(entry);
  }));

  r.get('/documents/:docType/:name/e-invoice/download', ah(async (req, res) => {
    const doc = await load(req);
    assertEInvoiceDoctype(doc);
    if (!doc.irn) throw new GstValidationError('EINV_NOT_GENERATED', 'No e-Invoice found for this document');
    const log = repo.getEInvoice ? await repo.getEInvoice(req.orgId, doc.irn) : null;
    if (log && !log.archived_at && repo.logEInvoice) {
      log.archived_at = now().toISOString();
      await repo.logEInvoice(req.orgId, log);
    }
    const safeName = String(doc.name || 'einvoice').replace(/[^A-Za-z0-9_.-]+/g, '_');
    const format = String(req.query.format || 'json').toLowerCase();
    if (format === 'pdf') {
      const ewbLogs = doc.ewaybill && repo.listEWaybills ? await repo.listEWaybills(req.orgId, { e_waybill_number: String(doc.ewaybill) }) : [];
      const buffer = buildInvoicePdfBuffer(doc, { einvoiceLog: log, ewaybillLog: ewbLogs[0] || null });
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${safeName}_einvoice.pdf"`);
      return res.send(buffer);
    }
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}_einvoice.json"`);
    return res.send(JSON.stringify({
      irn: doc.irn,
      einvoice_status: doc.einvoice_status || 'Generated',
      ...(log || {}),
      document: doc,
    }, null, 2));
  }));

  r.get('/documents/:docType/:name/e-invoice/payload', ah(async (req, res) => {
    const doc = await load(req);
    assertEInvoiceDoctype(doc);
    res.json(buildEInvoicePayload(doc, await settingsOf(req.orgId, doc.company_gstin), opts()));
  }));

  r.post('/documents/:docType/:name/e-invoice', ah(async (req, res) => {
    const doc = await load(req);
    assertEInvoiceDoctype(doc);
    const settings = await settingsOf(req.orgId, doc.company_gstin);
    const payload = buildEInvoicePayload(doc, settings, opts()); // validation errors before any portal call
    void payload;
    res.json(await generateWithRetry('e-Invoice', { repo, orgId: req.orgId, doc, settings, api: await portal(req.orgId, settings), today: now() }));
  }));

  r.post('/documents/:docType/:name/e-invoice/cancel', ah(async (req, res) => {
    const d = await load(req); const settings = await settingsOf(req.orgId, d.company_gstin);
    const { reason, remark, auto_cancel_ewb } = req.body || {};
    if (!d.irn) throw new GstValidationError('EINV_NOT_GENERATED', 'No e-Invoice found for this document');
    if (!EINV_CANCEL[reason]) throw new GstValidationError('CANCEL_REASON', `reason must be one of ${Object.keys(EINV_CANCEL).join(', ')}`);
    const ewbRes = await cancelActiveEWaybillBeforeIrn({
      repo,
      orgId: req.orgId,
      doc: d,
      portalFor: portal,
      settings,
      reason,
      remark,
      autoCancelEwb: Boolean(auto_cancel_ewb),
      today: now(),
    });
    const { einvoice } = await portal(req.orgId, settings);
    const result = await einvoice.cancelIrn({ Irn: d.irn, Cnlrsn: EINV_CANCEL[reason], Cnlrem: remark || reason });
    await repo.logEInvoice(req.orgId, { irn: d.irn, is_cancelled: true, cancel_reason_code: reason, cancel_remark: remark || reason, cancelled_on: result.CancelDate ?? now().toISOString() });
    await repo.updateDocument(req.orgId, d, { irn: null, einvoice_status: 'Cancelled' });
    res.json({ cancelled: true, irn: d.irn, ...ewbRes });
  }));

  // ---------- e-Waybill ----------
  const assertEWaybillDoctype = (doc) => {
    if (doc.doc_type === 'bill_of_entry') {
      throw new GstValidationError(
        'EWB_NOT_APPLICABLE_DOCTYPE',
        'e-Waybill is not applicable for bill_of_entry',
        { title: 'e-Waybill Not Applicable' },
      );
    }
  };

  r.post('/documents/:docType/:name/e-waybill', ah(async (req, res) => {
    const doc = await load(req);
    assertEWaybillDoctype(doc);
    const settings = await settingsOf(req.orgId, doc.company_gstin);
    res.json(await generateWithRetry('e-Waybill', { repo, orgId: req.orgId, doc, settings, api: await portal(req.orgId, settings), today: now() }));
  }));

  const ewbAction = (path, build, call) => r.post(`/documents/:docType/:name/e-waybill/${path}`, ah(async (req, res) => {
    const d = await load(req);
    assertEWaybillDoctype(d);
    const settings = await settingsOf(req.orgId, d.company_gstin);
    const b = req.body || {};
    const transportPatch = {};
    if (path === 'vehicle') {
      for (const k of ['vehicle_no', 'mode_of_transport', 'gst_vehicle_type']) {
        if (b[k] !== undefined && b[k] !== '') {
          transportPatch[k] = k === 'vehicle_no' ? String(b[k]).trim().toUpperCase() : b[k];
        }
      }
      for (const k of ['lr_no', 'lr_date']) {
        if (b[k] !== undefined) {
          const val = String(b[k] ?? '').trim();
          transportPatch[k] = val || null;
        }
      }
      if (b.place_of_change !== undefined && String(b.place_of_change).trim()) {
        transportPatch.place_of_change = String(b.place_of_change).trim();
      }
      if (b.state !== undefined && String(b.state).trim()) {
        transportPatch.part_b_state = String(b.state).trim();
      }
    }
    const existingLogs = d.ewaybill && repo.listEWaybills
      ? await repo.listEWaybills(req.orgId, { e_waybill_number: String(d.ewaybill) })
      : [];
    const effectiveValidUpto = (b.valid_upto !== undefined && b.valid_upto !== '')
      ? b.valid_upto
      : existingLogs?.[0]?.valid_upto;
    const effectiveDoc = Object.keys(transportPatch).length > 0
      ? { ...d, transport: { ...(d.transport || {}), ...transportPatch } }
      : d;
    const data = build(new EWaybillData(effectiveDoc, settings, opts()), { ...b, valid_upto: effectiveValidUpto }, now());
    const { ewaybill } = await portal(req.orgId, settings);
    const result = await ewaybill[call](data);
    if (path === 'cancel') {
      await repo.updateDocument(req.orgId, d, { ewaybill: '', e_waybill_status: 'Cancelled' });
      if (d.ewaybill) {
        await repo.logEWaybill(req.orgId, {
          e_waybill_number: String(d.ewaybill),
          portal_status: 'CNL',
          is_cancelled: true,
          history: appendEwbHistory(existingLogs?.[0]?.history, {
            event_type: 'Cancelled',
            timestamp: now().toISOString(),
            summary: `Cancelled (${b.reason || 'Reason'}${b.remark ? `: ${b.remark}` : ''})`,
            details: { reason: b.reason, remark: b.remark },
          }),
        });
      }
    }
    if (path === 'vehicle' && Object.keys(transportPatch).length > 0) {
      await repo.updateDocument(req.orgId, d, { transport: effectiveDoc.transport });
    }
    if (path === 'extend' && result?.validUpto && d.ewaybill) {
      const nextExt = Number(existingLogs?.[0]?.extended_times || 0) + 1;
      await repo.logEWaybill(req.orgId, {
        e_waybill_number: String(d.ewaybill),
        valid_upto: result.validUpto,
        extended_times: nextExt,
        history: appendEwbHistory(existingLogs?.[0]?.history, {
          event_type: 'Validity Extended',
          timestamp: now().toISOString(),
          summary: `Validity extended to ${result.validUpto} (${b.reason || 'Others'})`,
          details: { valid_upto: result.validUpto, remaining_distance: b.remaining_distance, reason: b.reason },
        }),
      });
    } else if (path === 'vehicle' && d.ewaybill && repo.logEWaybill) {
      const vehPatch = {
        e_waybill_number: String(d.ewaybill),
        portal_vehicle_no: effectiveDoc.transport?.vehicle_no || null,
        history: appendEwbHistory(existingLogs?.[0]?.history, {
          event_type: 'Vehicle Updated (Part-B)',
          timestamp: now().toISOString(),
          summary: `${effectiveDoc.transport?.mode_of_transport || 'Road'} ${effectiveDoc.transport?.vehicle_no || ''} at ${b.place_of_change || ''}`.trim(),
          details: { ...transportPatch, place_of_change: b.place_of_change, state: b.state, reason: b.reason },
        }),
      };
      if (result?.validUpto && !existingLogs?.[0]?.valid_upto) {
        vehPatch.valid_upto = result.validUpto;
      }
      await repo.logEWaybill(req.orgId, vehPatch);
    }
    if (path === 'transporter' && data.transporterId) {
      await repo.updateDocument(req.orgId, d, {
        transport: {
          ...(d.transport || {}),
          gst_transporter_id: data.transporterId,
          ...(b.transporter_name ? { transporter_name: b.transporter_name } : {}),
        },
      });
      if (d.ewaybill && repo.logEWaybill) {
        await repo.logEWaybill(req.orgId, {
          e_waybill_number: String(d.ewaybill),
          portal_transporter_id: data.transporterId,
          history: appendEwbHistory(existingLogs?.[0]?.history, {
            event_type: 'Transporter Updated',
            timestamp: now().toISOString(),
            summary: `Transporter updated to ${data.transporterId}${b.transporter_name ? ` (${b.transporter_name})` : ''}`,
            details: { transporter_id: data.transporterId, transporter_name: b.transporter_name || null },
          }),
        });
      }
    }
    res.json({ ok: true, result });
  }));
  ewbAction('cancel', (e, b, n) => e.getDataForCancellation(b, { createdOn: b.created_on, now: n }), 'cancelEWaybill');
  ewbAction('vehicle', (e, b, n) => e.getUpdateVehicleData(b, { validUpto: b.valid_upto, now: n }), 'updateVehicleInfo');
  ewbAction('transporter', (e, b, n) => e.getUpdateTransporterData(b, { validUpto: b.valid_upto, now: n }), 'updateTransporter');
  ewbAction('extend', (e, b, n) => e.getExtendValidityData(b, { validUpto: b.valid_upto, now: n }), 'extendValidity');

  // ---------- e-Waybill Validity Tracking & Expiry Watch (Gap #58 / Build Plan #16) ----------
  r.get('/e-waybills/validity', ah(async (req, res) => {
    const warnHours = req.query.warn_hours ? Number(req.query.warn_hours) : 8;
    res.json(await listEwbValidity(repo, req.orgId, {
      companyGstin: req.query.company_gstin || undefined,
      status: req.query.status || undefined,
      warnHours: Number.isFinite(warnHours) && warnHours > 0 ? warnHours : 8,
      now: now(),
    }));
  }));

  r.post('/e-waybills/expiry-watch', ah(async (req, res) => {
    const warnHours = req.body?.warn_hours ? Number(req.body.warn_hours) : 8;
    res.json(await runEwbExpiryWatch({
      repo,
      orgIds: [req.orgId],
      warnHours: Number.isFinite(warnHours) && warnHours > 0 ? warnHours : 8,
      now: now(),
      sendEmail: effectiveMailer.sendEmail,
    }));
  }));

  // ---------- e-Waybill Status Monitoring & History (Gap #59 / Build Plan #16) ----------
  r.get('/e-waybills', ah(async (req, res) => {
    const warnHours = req.query.warn_hours ? Number(req.query.warn_hours) : 8;
    res.json(await listEwbTracker(repo, req.orgId, {
      companyGstin: req.query.company_gstin || undefined,
      status: req.query.status || undefined,
      fromDate: req.query.from_date || undefined,
      toDate: req.query.to_date || undefined,
      search: req.query.search || undefined,
      warnHours: Number.isFinite(warnHours) && warnHours > 0 ? warnHours : 8,
      now: now(),
    }));
  }));

  r.get('/e-waybills/:ewbNo/history', ah(async (req, res) => {
    res.json(await getEWaybillHistory(repo, req.orgId, req.params.ewbNo, { now: now() }));
  }));

  r.post('/documents/:docType/:name/e-waybill/sync', ah(async (req, res) => {
    const doc = await load(req);
    assertEWaybillDoctype(doc);
    const settings = await settingsOf(req.orgId, doc.company_gstin);
    const api = await portal(req.orgId, settings);
    res.json(await syncEWaybillByNumber({
      repo,
      orgId: req.orgId,
      doc,
      ewbNo: req.body?.ewaybill || doc.ewaybill,
      api,
      now: now(),
    }));
  }));

  r.post('/e-waybills/sync-by-date', ah(async (req, res) => {
    const settings = await settingsOf(req.orgId, req.body?.company_gstin);
    const api = await portal(req.orgId, settings);
    res.json(await syncEWaybillsByDate({
      repo,
      orgId: req.orgId,
      date: req.body?.date || now(),
      api,
      companyGstin: req.body?.company_gstin || undefined,
      now: now(),
    }));
  }));

  r.post('/e-waybills/status-sync', ah(async (req, res) => {
    res.json(await runEwbStatusSync({
      repo,
      orgIds: [req.orgId],
      portalFor: portal,
      date: req.body?.date || now(),
      syncByDate: req.body?.sync_by_date !== false,
      now: now(),
    }));
  }));

  // ---------- Bulk e-Invoice / e-Waybill Generation (Gap #24 / Build Plan #14) ----------
  r.get('/e-invoice/bulk', ah(async (req, res) => {
    const q = {};
    if (req.query.kind) q.kind = req.query.kind;
    if (req.query.status) q.status = req.query.status;
    res.json(await repo.listBulkJobs(req.orgId, q));
  }));

  r.get('/e-invoice/bulk/:jobId', ah(async (req, res) => {
    const job = await repo.getBulkJob(req.orgId, req.params.jobId);
    if (!job) throw new GstValidationError('NOT_FOUND', `Bulk job ${req.params.jobId} not found`);
    if (job.execution_mode === 'temporal' && job.workflow_id && ['Queued', 'Running'].includes(job.status) && temporalClientFor) {
      try {
        const tc = await temporalClientFor();
        if (tc) {
          const live = await tc.workflow.getHandle(job.workflow_id).query('bulkProgress');
          return res.json({ ...job, temporal_progress: live });
        }
      } catch {
        // workflow completed or query unavailable; return DB job state
      }
    }
    return res.json(job);
  }));

  r.post('/e-invoice/bulk', ah(async (req, res) => {
    const { kind = 'e-Invoice', documents = [] } = req.body || {};
    const job = await createBulkGenerationJob(repo, req.orgId, { kind, documents, now: now() });
    const tc = temporalClientFor ? await temporalClientFor() : null;
    if (tc) {
      const workflowId = `bulk-gen-${req.orgId}-${job.job_id}`;
      const queued = await repo.saveBulkJob(req.orgId, { ...job, execution_mode: 'temporal', workflow_id: workflowId });
      await tc.workflow.start('bulkGenerate', {
        taskQueue: 'gst',
        workflowId,
        args: [{ orgId: req.orgId, jobId: job.job_id, kind: job.kind, items: job.items }],
      });
      return res.status(202).json(queued);
    }
    const done = await runBulkGenerationInProcess({
      repo,
      orgId: req.orgId,
      jobId: job.job_id,
      portalFor: portal,
      settingsOf,
      today: now(),
    });
    return res.status(201).json(done);
  }));

  r.post('/e-invoice/bulk/:jobId/retry', ah(async (req, res) => {
    const job = await repo.getBulkJob(req.orgId, req.params.jobId);
    if (!job) throw new GstValidationError('NOT_FOUND', `Bulk job ${req.params.jobId} not found`);
    const retryItems = (job.items || []).filter((it) => ['Failed', 'Auto-Retry'].includes(it.status));
    if (retryItems.length === 0) {
      throw new GstValidationError('BULK_NOTHING_TO_RETRY', 'No failed items left to retry in this job');
    }
    const reset = summarizeBulkJob({
      ...job,
      items: (job.items || []).map((it) => (['Failed', 'Auto-Retry'].includes(it.status) ? { ...it, status: 'Pending', error_code: null, error_message: null } : it)),
    });
    await repo.saveBulkJob(req.orgId, reset);

    const tc = temporalClientFor ? await temporalClientFor() : null;
    if (tc) {
      const workflowId = `bulk-retry-${req.orgId}-${job.job_id}-${Date.now()}`;
      const queued = await repo.saveBulkJob(req.orgId, { ...reset, execution_mode: 'temporal', workflow_id: workflowId });
      await tc.workflow.start('bulkGenerate', {
        taskQueue: 'gst',
        workflowId,
        args: [{ orgId: req.orgId, jobId: job.job_id, kind: job.kind, items: retryItems }],
      });
      return res.status(202).json(queued);
    }
    const done = await runBulkGenerationInProcess({
      repo,
      orgId: req.orgId,
      jobId: job.job_id,
      portalFor: portal,
      settingsOf,
      onlyStatuses: ['Pending'],
      today: now(),
    });
    return res.json(done);
  }));

  // ---------- HSN / SAC lookup ----------
  r.get('/hsn', ah(async (req, res) => {
    if (!repo.db) throw new GstValidationError('HSN_NOT_AVAILABLE', 'HSN master is available with MongoRepository only');
    res.json(await searchHsn(repo.db, req.query.q, { minLength: Number(req.query.min_length) || 4 }));
  }));

  // ---------- GSTIN ----------
  r.get('/gstin/:gstin', ah(async (req, res) => {
    const gstin = validateGstin(req.params.gstin);
    const cached = await repo.getGstin(gstin);
    if (cached && !req.query.refresh) return res.json(cached);
    const settings = await settingsOf(req.orgId, gstin);
    if (!portalFor) return res.json({ gstin, gst_category: guessGstCategory(gstin, 'India'), source: 'offline' });
    const { einvoice } = await portal(req.orgId, settings);
    const info = await einvoice.getGstinInfo(gstin);
    // 3028 = GSTIN does not exist; 3029 = exists but not active (IGNORED_ERROR_CODES upstream)
    const out = mapPortalGstinInfo(gstin, info);
    await repo.saveGstin(out);
    res.json(out);
  }));

  // ---------- Returns ----------
  r.get('/returns', ah(async (req, res) => {
    res.json(await listReturnHistory(repo, req.orgId, req.query));
  }));

  const gstr1 = ah(async (req, res) => {
    const { gstin, period } = req.query;
    validateGstin(gstin, { label: 'GSTIN' });
    const filingPreference = await filingPrefOf(req.orgId, gstin, req.query.filing_preference);
    if (req.query.strict) await assertBooksInSync(repo, req.orgId, gstin, period);
    const { advances_received: advancesReceived = [], advances_adjusted: advancesAdjusted = [] } = req.method === 'POST' ? req.body || {} : {};
    const { fromDate, toDate } = gstr1Range(period, filingPreference);
    const filedDocKeys = filingPreference === 'Quarterly' ? await filedIffKeys(repo, req.orgId, gstin, period) : [];
    const docs = await repo.listDocuments({ orgId: req.orgId, companyGstin: gstin, fromDate, toDate });
    const { books, json } = buildGstr1(docs, { companyGstin: gstin, period, fromDate, toDate, advancesReceived, advancesAdjusted, filingPreference, filedDocKeys });
    const prev = await repo.getReturn(req.orgId, 'GSTR1', gstin, period);
    await repo.saveReturn(req.orgId, { ...(prev || {}), return_type: 'GSTR1', gstin, period, filing_preference: filingPreference, books, json, generated_at: now(), fiscal_year: fiscalYear(fromDate) });
    res.json(req.query.format === 'json' ? json : { books, json, summary: summarizeGstr1(storeShape(books), fromDate) });
  });
  r.get('/returns/gstr1', gstr1);
  // GSTR-1A: amendment / additional outward supplies before GSTR-3B filing (#28)
  const gstr1a = ah(async (req, res) => {
    const src = { ...req.query, ...(req.method === 'POST' ? req.body || {} : {}) };
    const { gstin, period } = src;
    validateGstin(gstin, { label: 'GSTIN' });
    const filingPreference = await filingPrefOf(req.orgId, gstin, src.filing_preference);
    if (src.strict) await assertBooksInSync(repo, req.orgId, gstin, period);
    const { fromDate, toDate } = gstr1Range(period, filingPreference);
    const docs = await repo.listDocuments({ orgId: req.orgId, companyGstin: gstin, fromDate, toDate });
    const baseGstr1Log = await repo.getReturn(req.orgId, 'GSTR1', gstin, period);
    const result = buildGstr1a(docs, {
      companyGstin: gstin,
      period,
      fromDate,
      toDate,
      filingPreference,
      baseGstr1Log,
      onlyNames: Array.isArray(src.invoice_names) ? src.invoice_names : null,
      includeAll: Boolean(src.include_all),
      advancesReceived: src.advances_received || [],
      advancesAdjusted: src.advances_adjusted || [],
    });
    const prev = await repo.getReturn(req.orgId, 'GSTR1A', gstin, period);
    await repo.saveReturn(req.orgId, {
      ...(prev || {}),
      return_type: 'GSTR1A',
      gstin,
      period,
      filing_preference: filingPreference,
      scope: result.scope,
      included_invoices: result.included_invoices,
      books: result.books,
      json: result.json,
      generated_at: now(),
      fiscal_year: fiscalYear(fromDate),
    });
    res.json(result);
  });
  r.get('/returns/gstr1a', gstr1a);
  r.post('/returns/gstr1a', gstr1a);
  // GSTR-3B: GET for the JSON; POST to include advances (11A/11B) rows
  const gstr3b = ah(async (req, res) => {
    const { gstin, period } = req.query;
    validateGstin(gstin, { label: 'GSTIN' });
    const { fromDate, toDate } = periodRange(period);
    if (req.query.strict) await assertBooksInSync(repo, req.orgId, gstin, period);
    const body = req.method === 'POST' ? req.body || {} : {};
    const docs = await repo.listDocuments({ orgId: req.orgId, companyGstin: gstin, fromDate, toDate });
    const filterBy = req.query.filter_by === 'ITC Claim Period' ? 'ITC Claim Period' : 'Posting Date';
    // with ITC Claim Period, purchases posted earlier but claimed this month count too
    const pool = filterBy === 'ITC Claim Period' ? await repo.listDocuments({ orgId: req.orgId, companyGstin: gstin }) : docs;
    const json = buildGstr3b(pool, { companyGstin: gstin, period, fromDate, toDate, filterBy, advancesReceived: body.advances_received, advancesAdjusted: body.advances_adjusted, settings: await settingsOf(req.orgId, gstin) });
    await repo.saveReturn(req.orgId, { return_type: 'GSTR3B', gstin, period, json, generated_at: now() });
    res.json(json);
  });
  r.get('/returns/gstr3b', gstr3b);
  // update_gstr3b_filing_status: frozen ITC claim periods follow this
  r.post('/returns/gstr3b/filing-status', ah(async (req, res) => {
    const { gstin, period, status } = req.body || {};
    validateGstin(gstin, { label: 'GSTIN' }); periodRange(period);
    if (!['Filed', 'Not Filed'].includes(status)) throw new GstValidationError('FILING_STATUS', 'status must be Filed or Not Filed');
    const prev = await repo.getReturn(req.orgId, 'GSTR3B', gstin, period);
    await repo.saveReturn(req.orgId, { ...(prev || {}), return_type: 'GSTR3B', gstin, period, filing_status: status });
    res.json({ gstin, period, filing_status: status });
  }));
  r.post('/returns/gstr3b', gstr3b);

  r.get('/returns/:returnType/:gstin/:period/ack-pdf', ah(async (req, res) => {
    const cleanGstin = validateGstin(req.params.gstin, { label: 'GSTIN' });
    const returnType = String(req.params.returnType || '').toUpperCase();
    const period = req.params.period;
    periodRange(period);
    const log = await repo.getReturn(req.orgId, returnType, cleanGstin, period);
    if (!log) throw new GstValidationError('NOT_FOUND', `No ${returnType} return record found for ${cleanGstin} (${period})`);
    const registration = repo.getGstinRegistration ? await repo.getGstinRegistration(req.orgId, cleanGstin) : null;
    const buffer = buildReturnAckPdfBuffer(log, { registration });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${returnType}_ARN_${cleanGstin}_${period}.pdf"`);
    res.send(buffer);
  }));

  r.get('/returns/:returnType/:gstin/:period', ah(async (req, res) => {
    res.json(await getReturnHistoryDetail(repo, req.orgId, {
      returnType: req.params.returnType,
      gstin: req.params.gstin,
      period: req.params.period,
    }));
  }));

  // ---------- Reports ----------
  const ROLLUP_REPORTS = new Set([
    'e-waybill-register',
    'gstin-summary',
    'year-summary',
    'monthly-liability',
    'itc-summary',
    'payable-vs-paid',
    'compliance-status',
  ]);
  const reportArgs = (q, { requireGstin = true, requireDates = true } = {}) => {
    const cleanGstin = q.gstin ? validateGstin(q.gstin, { label: 'GSTIN' }) : undefined;
    if (requireGstin && !cleanGstin) validateGstin(q.gstin, { label: 'GSTIN' });
    const bounds = resolveReportBounds(q, { required: requireDates });
    return { companyGstin: cleanGstin, fromDate: bounds.fromDate, toDate: bounds.toDate, fiscalYear: q.fiscal_year || undefined };
  };
  const docsFor = (req, a) => repo.listDocuments({ orgId: req.orgId, companyGstin: a.companyGstin, fromDate: a.fromDate, toDate: a.toDate });
  r.get('/reports/:name', ah(async (req, res) => {
    const name = req.params.name;
    const isRollup = ROLLUP_REPORTS.has(name);
    const a = reportArgs(req.query, { requireGstin: !isRollup, requireDates: !isRollup });
    const docs = await docsFor(req, a);
    if (name === 'e-waybill-register') {
      const ewbLogs = repo.listEWaybills ? await repo.listEWaybills(req.orgId) : [];
      return res.json(ewayBillRegister(docs, ewbLogs, { ...a, status: req.query.status, today: now() }));
    }
    if (name === 'gstin-summary') {
      const gstinRegistry = repo.listGstinRegistrations ? await repo.listGstinRegistrations(req.orgId) : [];
      return res.json(gstinWiseSummary(docs, { ...a, gstinRegistry }));
    }
    if (name === 'year-summary') {
      return res.json(yearWiseSummary(docs, { ...a, groupBy: req.query.group_by || 'year' }));
    }
    if (name === 'monthly-liability') {
      const [gstinRegistry, returns, challans] = await Promise.all([
        repo.listGstinRegistrations ? repo.listGstinRegistrations(req.orgId) : [],
        repo.listReturns ? repo.listReturns(req.orgId, a.companyGstin ? { gstin: a.companyGstin } : {}) : [],
        repo.listChallans ? repo.listChallans(req.orgId, a.companyGstin ? { gstin: a.companyGstin } : {}) : [],
      ]);
      return res.json(monthlyLiabilitySummary(docs, { ...a, gstinRegistry, returns, challans }));
    }
    if (name === 'itc-summary') {
      const [gstinRegistry, inwardSupplies] = await Promise.all([
        repo.listGstinRegistrations ? repo.listGstinRegistrations(req.orgId) : [],
        repo.listInwardSupplies ? repo.listInwardSupplies(req.orgId, a.companyGstin ? { company_gstin: a.companyGstin } : {}) : [],
      ]);
      return res.json(itcSummaryReport(docs, { ...a, gstinRegistry, inwardSupplies }));
    }
    if (name === 'payable-vs-paid') {
      const [gstinRegistry, returns, challans] = await Promise.all([
        repo.listGstinRegistrations ? repo.listGstinRegistrations(req.orgId) : [],
        repo.listReturns ? repo.listReturns(req.orgId, a.companyGstin ? { gstin: a.companyGstin } : {}) : [],
        repo.listChallans ? repo.listChallans(req.orgId, a.companyGstin ? { gstin: a.companyGstin } : {}) : [],
      ]);
      return res.json(payableVsPaidReport(docs, { ...a, gstinRegistry, returns, challans }));
    }
    if (name === 'compliance-status') {
      const todayDate = now();
      const [gstinRegistry, calendar, notices, approvals, challans, notifications, duplicates, returns] = await Promise.all([
        repo.listGstinRegistrations ? repo.listGstinRegistrations(req.orgId) : [],
        listCalendarWithSummary(repo, req.orgId, a.companyGstin ? { gstin: a.companyGstin } : {}, todayDate),
        listNoticesWithSummary(repo, req.orgId, a.companyGstin ? { gstin: a.companyGstin } : {}, todayDate),
        listMonthEndRuns(repo, req.orgId, a.companyGstin ? { gstin: a.companyGstin } : {}),
        listChallansWithSummary(repo, req.orgId, a.companyGstin ? { gstin: a.companyGstin } : {}, todayDate),
        listNotificationsWithSummary(repo, req.orgId, {}),
        scanDuplicatePurchases(repo, req.orgId, a.companyGstin ? { gstin: a.companyGstin } : {}),
        repo.listReturns ? repo.listReturns(req.orgId, a.companyGstin ? { gstin: a.companyGstin } : {}) : [],
      ]);
      return res.json(complianceStatusReport({
        gstinRegistry,
        calendar,
        notices,
        approvals,
        challans,
        notifications,
        duplicates,
        returns,
        companyGstin: a.companyGstin,
      }));
    }
    if (name === 'tax-rate-summary') return res.json(taxRateWiseSummary(docs, { ...a, voucherType: req.query.voucher_type || 'Sales Invoice' }));
    if (name === 'hsn-outward') return res.json(hsnSummaryOutward(docs, a));
    if (name === 'hsn-inward') return res.json(hsnSummaryInward(docs, a));
    if (name === 'sales-register') return res.json(register(docs, { ...a, docType: 'sales_invoice' }));
    if (name === 'purchase-register') return res.json(register(docs, { ...a, docType: 'purchase_invoice' }));
    if (name === 'e-invoice-summary') return res.json(eInvoiceSummary(docs, { ...a, settings: await settingsOf(req.orgId, a.companyGstin) }));
    throw new GstValidationError('REPORT_UNKNOWN', `Unknown report ${name}`);
  }));

  // ---------- Books check (nightly + before filing) ----------
  r.post('/books-check', ah(async (req, res) => {
    const { gstin, period, ledger = [], tolerance } = req.body || {};
    validateGstin(gstin, { label: 'GSTIN' });
    res.json(await runBooksCheck(repo, req.orgId, { companyGstin: gstin, period, ...periodRange(period), ledger, tolerance }));
  }));
  r.post('/returns/gstr1', gstr1); // POST to include advances (11A/11B) rows in the body

  // GSTR-2A / 2B: upload the JSON downloaded from the portal (or fetched by a portal job)
  r.post('/returns/:type(gstr2a|gstr2b)/import', ah(async (req, res) => {
    const type = req.params.type === 'gstr2b' ? '2B' : '2A';
    const body = req.body || {};
    const json = type === '2B' && body.data ? body.data : body; // accept the portal envelope or its data
    validateGstin(json.gstin, { label: 'GSTIN' });
    res.json(await importReturn(repo, req.orgId, type, json, { gstin: json.gstin }));
  }));
  // ---------- Purchase reconciliation ----------
  const recoOpts = (src) => ({ companyGstin: src.company_gstin, fromDate: src.from_date, toDate: src.to_date, gstReturn: src.gst_return || 'GSTR 2B', includeIgnored: Boolean(src.include_ignored) });
  r.post('/reconciliation/run', ah(async (req, res) => {
    const opts = recoOpts(req.body || {});
    const { matches, ...summary } = await runReconciliation(repo, req.orgId, opts);
    if (repo.listVendorFollowups) {
      await buildVendorItcSummary(repo, req.orgId, { companyGstin: opts.companyGstin, fromDate: opts.fromDate, toDate: opts.toDate, autoCloseResolved: true });
    }
    res.json({ ...summary, data: await getReconciliationData(repo, req.orgId, opts) });
  }));
  r.get('/reconciliation', ah(async (req, res) => res.json(await getReconciliationData(repo, req.orgId, recoOpts(req.query)))));
  r.post('/reconciliation/link', ah(async (req, res) => {
    await linkDocuments(repo, req.orgId, { inwardSupply: req.body.inward_supply, purchaseInvoice: req.body.purchase_invoice, fiscalYear: req.body.fiscal_year });
    res.json({ ok: true });
  }));
  r.post('/reconciliation/unlink', ah(async (req, res) => { await unlinkDocuments(repo, req.orgId, { inwardSupply: req.body.inward_supply }); res.json({ ok: true }); }));
  r.post('/reconciliation/action', ah(async (req, res) => { await applyAction(repo, req.orgId, { inwardSupply: req.body.inward_supply, purchaseInvoice: req.body.purchase_invoice, action: req.body.action }); res.json({ ok: true }); }));
  r.get('/reconciliation/gstr1-vs-3b', ah(async (req, res) => {
    const q = req.query;
    const periods = q.periods ? String(q.periods).split(',').map((s) => s.trim()).filter(Boolean) : undefined;
    res.json(await reconcileGstr1Vs3b(repo, req.orgId, {
      gstin: q.gstin,
      period: q.period,
      periods,
      from_period: q.from_period,
      to_period: q.to_period,
      source: q.source || 'auto',
      tolerance: q.tolerance !== undefined ? Number(q.tolerance) : 1,
      settingsOf,
    }));
  }));

  r.get('/reconciliation/duplicates', ah(async (req, res) => {
    const q = req.query;
    res.json(await scanDuplicatePurchases(repo, req.orgId, {
      gstin: q.gstin,
      from_date: q.from_date,
      to_date: q.to_date,
      fiscal_year: q.fiscal_year,
      min_score: q.min_score !== undefined ? Number(q.min_score) : undefined,
      include_ignored: q.include_ignored === 'true',
      emit_alerts: q.emit_alerts === 'true',
    }));
  }));

  r.post('/reconciliation/duplicates/scan', ah(async (req, res) => {
    const b = req.body || {};
    res.json(await scanDuplicatePurchases(repo, req.orgId, {
      gstin: b.gstin,
      from_date: b.from_date,
      to_date: b.to_date,
      fiscal_year: b.fiscal_year,
      min_score: b.min_score !== undefined ? Number(b.min_score) : undefined,
      include_ignored: Boolean(b.include_ignored),
      emit_alerts: b.emit_alerts !== false,
    }));
  }));

  r.post('/reconciliation/duplicates/resolve', ah(async (req, res) => {
    const b = req.body || {};
    res.json(await resolveDuplicatePurchase(repo, req.orgId, {
      name: b.name,
      fiscal_year: b.fiscal_year,
      status: b.status,
      note: b.note,
    }));
  }));

  // ---------- Month-End Close Workflow (Phase 5) ----------
  r.get('/month-end', ah(async (req, res) => {
    res.json(await listMonthEndRuns(repo, req.orgId, req.query));
  }));

  r.get('/month-end/:gstin/:period', ah(async (req, res) => {
    const doc = await getMonthEndRun(repo, req.orgId, { gstin: req.params.gstin, period: req.params.period });
    if (doc.execution_mode === 'temporal' && doc.temporal_workflow_run_id && temporalClientFor) {
      try {
        const tc = await temporalClientFor();
        if (tc) {
          const handle = tc.workflow.getHandle(doc.temporal_workflow_run_id);
          doc.temporal_state = await handle.query('monthEndStatus');
        }
      } catch {
        // Temporal query is best-effort if workflow already completed/closed
      }
    }
    res.json(doc);
  }));

  r.post('/month-end/start', ah(async (req, res) => {
    const b = req.body || {};
    const useTemporal = b.use_temporal === true || (b.use_temporal !== false && process.env.USE_TEMPORAL_MONTH_END === 'true');
    const simulatePortal = b.simulate_portal !== undefined ? Boolean(b.simulate_portal) : !returnsApiFor;
    const workflowId = `month-end-${req.orgId}-${String(b.gstin || '').trim().toUpperCase()}-${String(b.period || '').trim()}`;

    if (useTemporal && temporalClientFor) {
      const tc = await temporalClientFor();
      if (tc) {
        const runWorkflowId = `${workflowId}-${Date.now()}`;
        const initial = await initMonthEndRun(repo, req.orgId, {
          gstin: b.gstin,
          period: b.period,
          requestedBy: b.requested_by,
          workflowId,
          force: Boolean(b.force),
          simulatePortal,
          requireOtp: Boolean(b.require_otp),
          requireEvc: b.require_evc !== false,
          hasPortalApi: Boolean(returnsApiFor),
        });
        await repo.saveApproval(req.orgId, { ...initial, execution_mode: 'temporal', temporal_workflow_run_id: runWorkflowId });
        await tc.workflow.start('monthEndClose', {
          taskQueue: 'gst',
          workflowId: runWorkflowId,
          args: [{
            orgId: req.orgId,
            gstin: initial.gstin,
            period: initial.period,
            requestedBy: initial.requested_by,
            workflowId,
            force: Boolean(b.force),
            simulatePortal,
            requireOtp: Boolean(b.require_otp),
            requireEvc: b.require_evc !== false,
            ledger: b.ledger || [],
            tolerance: b.tolerance ?? 1,
          }],
        });
        return res.status(202).json(await getMonthEndRun(repo, req.orgId, { gstin: initial.gstin, period: initial.period }));
      }
    }

    const doc = await runMonthEndPreparePhase({ repo, returnsApiFor }, req.orgId, {
      gstin: b.gstin,
      period: b.period,
      requestedBy: b.requested_by,
      workflowId,
      force: Boolean(b.force),
      simulatePortal,
      requireOtp: Boolean(b.require_otp),
      requireEvc: b.require_evc !== false,
      ledger: b.ledger,
      tolerance: b.tolerance ?? 1,
      otp: b.otp,
      advancesReceived: b.advances_received,
      advancesAdjusted: b.advances_adjusted,
    });
    const saved = await repo.saveApproval(req.orgId, { ...doc, execution_mode: 'in_process' });
    return res.status(201).json(saved);
  }));

  r.post('/month-end/:gstin/:period/approve', ah(async (req, res) => {
    const b = req.body || {};
    const current = await getMonthEndRun(repo, req.orgId, { gstin: req.params.gstin, period: req.params.period });
    if (current.execution_mode === 'temporal' && current.temporal_workflow_run_id && temporalClientFor) {
      const tc = await temporalClientFor();
      if (tc) {
        await tc.workflow.getHandle(current.temporal_workflow_run_id).signal('approve', { approver: b.approver, comment: b.comment });
        return res.json({ signalled: 'approve', workflow_id: current.workflow_id });
      }
    }
    await recordApprovalDecision(repo, req.orgId, {
      gstin: req.params.gstin,
      period: req.params.period,
      decision: 'Approved',
      approver: b.approver,
      comment: b.comment,
    });
    const next = await runMonthEndPostApprovalPhase({ repo, returnsApiFor }, req.orgId, {
      gstin: req.params.gstin,
      period: req.params.period,
      otp: b.otp,
      evc: b.evc,
      pan: b.pan,
      today: now(),
    });
    return res.json(next);
  }));

  r.post('/month-end/:gstin/:period/reject', ah(async (req, res) => {
    const b = req.body || {};
    const current = await getMonthEndRun(repo, req.orgId, { gstin: req.params.gstin, period: req.params.period });
    if (current.execution_mode === 'temporal' && current.temporal_workflow_run_id && temporalClientFor) {
      const tc = await temporalClientFor();
      if (tc) {
        await tc.workflow.getHandle(current.temporal_workflow_run_id).signal('reject', { approver: b.approver, comment: b.comment });
        return res.json({ signalled: 'reject', workflow_id: current.workflow_id });
      }
    }
    return res.json(await recordApprovalDecision(repo, req.orgId, {
      gstin: req.params.gstin,
      period: req.params.period,
      decision: 'Rejected',
      approver: b.approver,
      comment: b.comment,
    }));
  }));

  r.post('/month-end/:gstin/:period/otp', ah(async (req, res) => {
    const b = req.body || {};
    const current = await getMonthEndRun(repo, req.orgId, { gstin: req.params.gstin, period: req.params.period });
    if (current.execution_mode === 'temporal' && current.temporal_workflow_run_id && temporalClientFor) {
      const tc = await temporalClientFor();
      if (tc) {
        await tc.workflow.getHandle(current.temporal_workflow_run_id).signal('otp', { otp: b.otp });
        return res.json({ signalled: 'otp', workflow_id: current.workflow_id });
      }
    }
    const otpRes = await stepPortalOtp({ repo, returnsApiFor }, req.orgId, {
      gstin: req.params.gstin,
      period: req.params.period,
      otp: b.otp,
    });
    if (otpRes.paused) return res.json(otpRes.doc);
    const fileRes = await stepFileReturns({ repo, returnsApiFor }, req.orgId, {
      gstin: req.params.gstin,
      period: req.params.period,
      evc: b.evc,
      pan: b.pan,
      otp: b.otp,
    });
    if (fileRes.paused) return res.json(fileRes.doc);
    return res.json(await stepFinalize(repo, req.orgId, { gstin: req.params.gstin, period: req.params.period, today: now() }));
  }));

  r.post('/month-end/:gstin/:period/evc', ah(async (req, res) => {
    const b = req.body || {};
    const current = await getMonthEndRun(repo, req.orgId, { gstin: req.params.gstin, period: req.params.period });
    if (current.execution_mode === 'temporal' && current.temporal_workflow_run_id && temporalClientFor) {
      const tc = await temporalClientFor();
      if (tc) {
        await tc.workflow.getHandle(current.temporal_workflow_run_id).signal('evc', { evc: b.evc, pan: b.pan });
        return res.json({ signalled: 'evc', workflow_id: current.workflow_id });
      }
    }
    const fileRes = await stepFileReturns({ repo, returnsApiFor }, req.orgId, {
      gstin: req.params.gstin,
      period: req.params.period,
      evc: b.evc,
      pan: b.pan,
      otp: b.otp,
    });
    if (fileRes.paused) return res.json(fileRes.doc);
    return res.json(await stepFinalize(repo, req.orgId, { gstin: req.params.gstin, period: req.params.period, today: now() }));
  }));

  // ---------- GST PMT-06 Challans (Build Plan #37) ----------
  r.get('/challans', ah(async (req, res) => {
    res.json(await listChallansWithSummary(repo, req.orgId, req.query, now()));
  }));

  r.get('/challans/:challanId', ah(async (req, res) => {
    res.json(await getChallanById(repo, req.orgId, req.params.challanId, now()));
  }));

  r.post('/challans', ah(async (req, res) => {
    res.status(201).json(await createChallan(repo, req.orgId, req.body || {}, now()));
  }));

  r.post('/challans/:challanId/pay', ah(async (req, res) => {
    res.json(await payChallan(repo, req.orgId, req.params.challanId, req.body || {}, now()));
  }));

  r.patch('/challans/:challanId', ah(async (req, res) => {
    res.json(await updateChallan(repo, req.orgId, req.params.challanId, req.body || {}, now()));
  }));

  r.delete('/challans/:challanId', ah(async (req, res) => {
    await getChallanById(repo, req.orgId, req.params.challanId, now());
    res.json(await deleteChallanById(repo, req.orgId, req.params.challanId));
  }));

  // ---------- IMS (Invoice Management System) ----------
  r.post('/ims/import', ah(async (req, res) => {
    const { gstin, data } = req.body || {};
    validateGstin(gstin, { label: 'GSTIN' });
    res.json(await importIms(repo, req.orgId, { gstin }, data || {}));
  }));
  r.post('/ims/action', ah(async (req, res) => {
    await updateImsAction(repo, req.orgId, req.body?.inward_supplies || [], req.body?.action, req.body?.ims_period || null);
    res.json({ ok: true });
  }));
  r.get('/ims/upload', ah(async (req, res) => res.json(await getImsUploadData(repo, req.orgId, req.query.gstin, req.query.type || 'save'))));
  r.post('/ims/uploaded', ah(async (req, res) => {
    await markImsUploaded(repo, req.orgId, req.body.gstin, req.body.uploaded || {}, req.body.error_report || []);
    res.json({ ok: true });
  }));

  r.get('/inward-supplies', ah(async (req, res) => {
    const { gstin, return_period_2b: p2b, classification } = req.query;
    const q = { ...(gstin && { company_gstin: gstin }), ...(p2b && { return_period_2b: p2b }), ...(classification && { classification }) };
    res.json(await repo.listInwardSupplies(req.orgId, q));
  }));

  // ---------- ITC Management (#41 Set-off, #42 Ledger, #43 Vendor follow-ups) ----------
  const computePeriodSetOff = async (orgId, { gstin, period, priority = 'cgst_first' }) => {
    validateGstin(gstin, { label: 'GSTIN' });
    const { fromDate, toDate } = periodRange(period);
    const saved3b = await repo.getReturn(orgId, 'GSTR3B', gstin, period);
    const settings = await settingsOf(orgId, gstin);
    const docs = await repo.listDocuments({ orgId, companyGstin: gstin, fromDate, toDate });
    const json3b = saved3b?.json || buildGstr3b(docs, { companyGstin: gstin, period, fromDate, toDate, filterBy: 'Posting Date', settings });
    const { forward, rcm } = extractGstr3bLiabilityAndItc(json3b);
    const ledger = await buildItcLedger(repo, orgId, { gstin, toPeriod: period, settingsOf });
    const entry = ledger.items.find((e) => e.period === period);
    const availableItc = entry?.available_pool || extractGstr3bLiabilityAndItc(json3b).itc;
    const setoff = computeStatutoryItcSetOff({ forwardLiability: forward, rcmLiability: rcm, availableItc, priority });
    return { gstin, period, gstr3b_source: saved3b?.json ? 'saved_return' : 'computed_books', ...setoff };
  };

  r.get('/itc/set-off', ah(async (req, res) => {
    res.json(await computePeriodSetOff(req.orgId, {
      gstin: req.query.gstin,
      period: req.query.period,
      priority: req.query.priority || 'cgst_first',
    }));
  }));

  r.get('/itc/ledger', ah(async (req, res) => {
    const q = req.query;
    res.json(await buildItcLedger(repo, req.orgId, {
      gstin: q.gstin,
      fromPeriod: q.from_period || null,
      toPeriod: q.to_period || null,
      settingsOf,
    }));
  }));

  r.get('/itc/vendor-summary', ah(async (req, res) => {
    const q = req.query;
    res.json(await buildVendorItcSummary(repo, req.orgId, {
      companyGstin: q.company_gstin || q.gstin,
      fromDate: q.from_date,
      toDate: q.to_date,
      gstReturn: q.gst_return || 'GSTR 2B',
      autoCloseResolved: q.auto_close !== 'false',
    }));
  }));

  r.post('/itc/vendor-followups', ah(async (req, res) => {
    res.json(await upsertVendorFollowup(repo, req.orgId, req.body || {}, {
      sendVendorFollowupEmail: effectiveMailer.sendVendorFollowupEmail,
    }));
  }));

  // ---------- GST portal (taxpayer returns API, OTP based) ----------
  const rapi = async (req, gstin) => {
    validateGstin(gstin, { label: 'GSTIN' });
    if (!returnsApiFor) throw new GstValidationError('GSP_NOT_CONFIGURED', 'GST portal (returns) access is not configured');
    return returnsApiFor(req.orgId, gstin);
  };
  r.post('/portal/otp/request', ah(async (req, res) => { const api = await rapi(req, req.body?.gstin); await api.requestOtp(); res.json({ requested: true }); }));
  r.post('/portal/otp/verify', ah(async (req, res) => res.json(await (await rapi(req, req.body?.gstin)).authenticate(String(req.body?.otp || '')))));
  r.get('/portal/filing-preference', ah(async (req, res) => res.json((await (await rapi(req, req.query.gstin)).fetchFilingPreference(req.query.fy)).result)));
  const flow = (fn) => ah(async (req, res) => {
    const src = { ...req.query, ...(req.body || {}) };
    res.json(await fn(await rapi(req, src.gstin), req, src));
  });
  r.post('/portal/gstr2b/download', flow((api, req, q) => downloadGstr2b(api, repo, req.orgId, { gstin: q.gstin, period: q.period })));
  r.post('/portal/gstr2a/download', flow((api, req, q) => downloadGstr2a(api, repo, req.orgId, { gstin: q.gstin, period: q.period })));
  r.post('/portal/ims/download', flow((api, req, q) => downloadIms(api, repo, req.orgId, { gstin: q.gstin })));
  r.post('/portal/ims/download/complete', flow((api, req, q) => completeQueuedIms(api, repo, req.orgId, { gstin: q.gstin, token: q.token })));
  r.post('/portal/ims/upload', flow((api, req, q) => uploadIms(api, repo, req.orgId, { gstin: q.gstin, requestType: q.type || 'save' })));
  r.get('/portal/ims/upload/status', flow((api, req, q) => checkImsUpload(api, repo, req.orgId, { gstin: q.gstin, transactionId: q.transaction_id })));
  r.post('/portal/gstr1/upload', flow(async (api, req, q) => {
    const pref = await filingPrefOf(req.orgId, q.gstin, q.filing_preference);
    const { fromDate, toDate } = gstr1Range(q.period, pref);
    await assertBooksInSync(repo, req.orgId, q.gstin, q.period);
    const docs = await repo.listDocuments({ orgId: req.orgId, companyGstin: q.gstin, fromDate, toDate });
    const filedDocKeys = pref === 'Quarterly' ? await filedIffKeys(repo, req.orgId, q.gstin, q.period) : [];
    const { books, json } = buildGstr1(docs, { companyGstin: q.gstin, period: q.period, fromDate, toDate, advancesReceived: q.advances_received, advancesAdjusted: q.advances_adjusted, filingPreference: pref, filedDocKeys });
    const prev = await repo.getReturn(req.orgId, 'GSTR1', q.gstin, q.period);
    await repo.saveReturn(req.orgId, { ...(prev || {}), return_type: 'GSTR1', gstin: q.gstin, period: q.period, filing_preference: pref, books, json, generated_at: now() });
    return uploadGstr1(api, repo, req.orgId, { gstin: q.gstin, period: q.period, json });
  }));
  r.post('/portal/gstr1/compare', flow((api, req, q) => compareGstr1WithPortal(api, repo, req.orgId, { gstin: q.gstin, period: q.period })));
  // GSTR-3B on the portal
  r.post('/portal/gstr3b/save', flow(async (api, req, q) => {
    await assertBooksInSync(repo, req.orgId, q.gstin, q.period);
    const { fromDate, toDate } = periodRange(q.period);
    const filterBy = q.filter_by === 'ITC Claim Period' ? 'ITC Claim Period' : 'Posting Date';
    const docs = filterBy === 'ITC Claim Period' ? await repo.listDocuments({ orgId: req.orgId, companyGstin: q.gstin }) : await repo.listDocuments({ orgId: req.orgId, companyGstin: q.gstin, fromDate, toDate });
    const json = buildGstr3b(docs, { companyGstin: q.gstin, period: q.period, fromDate, toDate, filterBy, advancesReceived: q.advances_received, advancesAdjusted: q.advances_adjusted, settings: await settingsOf(req.orgId, q.gstin) });
    return saveGstr3bToPortal(api, repo, req.orgId, { gstin: q.gstin, period: q.period, json });
  }));
  r.get('/portal/gstr3b/view', flow((api, req, q) => gstr3bPortalView(api, repo, req.orgId, { gstin: q.gstin, period: q.period })));
  r.post('/portal/gstr3b/submit', flow((api, req, q) => submitGstr3b(api, repo, req.orgId, { gstin: q.gstin, period: q.period })));
  r.post('/portal/gstr3b/offset', flow(async (api, req, q) => {
    let offset = q.offset;
    if (!offset) {
      const calc = await computePeriodSetOff(req.orgId, { gstin: q.gstin, period: q.period, priority: q.priority || 'cgst_first' });
      offset = calc.portal_offset;
    }
    return offsetGstr3bLiability(api, repo, req.orgId, { gstin: q.gstin, period: q.period, offset });
  }));
  r.post('/portal/gstr3b/file', flow(async (api, req, q) => {
    await assertBooksInSync(repo, req.orgId, q.gstin, q.period);
    return fileGstr3b(api, repo, req.orgId, { gstin: q.gstin, period: q.period, pan: q.pan, evcOtp: q.evc_otp });
  }));
  r.post('/portal/returns/complete', flow((api, req, q) => completeQueuedReturn(api, repo, req.orgId, { gstin: q.gstin, type: q.type === '2A' ? '2A' : '2B', period: q.period, token: q.token })));
  r.post('/portal/gstr2b/regenerate', flow((api, req, q) => regenerateGstr2b(api, { period: q.period })));
  r.get('/portal/gstr2b/regenerate/status', flow((api, req, q) => gstr2bRegenerationStatus(api, { transactionId: q.transaction_id })));
  r.get('/portal/gstr1/status', flow((api, req, q) => gstr1UploadStatus(api, repo, req.orgId, { gstin: q.gstin, period: q.period })));
  r.post('/portal/gstr1/proceed', flow((api, req, q) => proceedGstr1(api, repo, req.orgId, { gstin: q.gstin, period: q.period, isNil: Boolean(q.is_nil) })));
  r.post('/portal/gstr1/file', flow(async (api, req, q) => {
    await assertBooksInSync(repo, req.orgId, q.gstin, q.period);
    return fileGstr1(api, repo, req.orgId, { gstin: q.gstin, period: q.period, pan: q.pan, evcOtp: q.evc_otp });
  }));
  r.post('/portal/gstr1a/file', ah(async (req, res) => {
    const q = { ...req.query, ...(req.body || {}) };
    if (q.strict) await assertBooksInSync(repo, req.orgId, q.gstin, q.period);
    const simulate = q.simulate !== undefined ? Boolean(q.simulate) : !returnsApiFor;
    const api = !simulate && returnsApiFor ? await returnsApiFor(req.orgId, q.gstin) : null;
    res.json(await fileGstr1a(
      { returnsApi: api, repo, orgId: req.orgId },
      { gstin: q.gstin, period: q.period, pan: q.pan, evcOtp: q.evc_otp, otp: q.otp, simulate, today: now() },
    ));
  }));

  // ---------- Excel exports in the portal's own formats ----------
  r.get('/exports/gstr1', ah(async (req, res) => {
    const { gstin, period } = req.query;
    const retType = String(req.query.return_type || 'GSTR1').toUpperCase();
    validateGstin(gstin, { label: 'GSTIN' }); periodRange(period);
    const log = await repo.getReturn(req.orgId, retType === 'GSTR1A' ? 'GSTR1A' : 'GSTR1', gstin, period);
    if (!log?.books) throw new GstValidationError('NOT_FOUND', 'Generate GSTR-1 for this period first');
    const type = req.query.type || 'gov';
    let out;
    if (type === 'gov') out = await exportGstr1Excel({ books: log.books, gstin, period });
    else if (type === 'books') out = await exportGstr1BooksExcel({ books: log.books, gstin, period });
    else if (type === 'reconcile') {
      if (!log.reconcile) throw new GstValidationError('NOT_FOUND', 'Compare GSTR-1 with the portal first');
      out = await exportGstr1ReconcileExcel({ reconcile: log.reconcile, filingFrom: periodRange(period).fromDate, gstin, period });
    } else throw new GstValidationError('EXPORT_TYPE', 'type must be gov, books or reconcile');
    res.setHeader('content-type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('content-disposition', `attachment; filename="${out.name}"`);
    res.end(out.buffer);
  }));
  r.get('/exports/purchase-reconciliation', ah(async (req, res) => {
    const q = req.query; validateGstin(q.company_gstin, { label: 'GSTIN' });
    const rows = await getReconciliationData(repo, req.orgId, recoOpts(q));
    const out = await exportReconciliationExcel({ rows, gstin: q.company_gstin, fromDate: q.from_date, toDate: q.to_date });
    res.setHeader('content-type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('content-disposition', `attachment; filename="${out.name}"`);
    res.end(out.buffer);
  }));
  r.get('/exports/:type(gstr2a|gstr2b)', ah(async (req, res) => {
    const { gstin } = req.query;
    validateGstin(gstin, { label: 'GSTIN' });
    const periods = String(req.query.periods || '').split(',').filter(Boolean);
    periods.forEach(periodRange);
    if (!periods.length) throw new GstValidationError('PERIODS_REQUIRED', 'periods=MMYYYY[,MMYYYY...] is required');
    const type = req.params.type === 'gstr2b' ? 'GSTR2B' : 'GSTR2A';
    const rawByPeriod = {};
    for (const p of periods) { const log = await repo.getReturn(req.orgId, type, gstin, p); if (log?.raw) rawByPeriod[p] = log.raw; }
    if (!Object.keys(rawByPeriod).length) throw new GstValidationError('NOT_FOUND', `No ${type} data downloaded for ${periods.join(', ')}`);
    const names = (await repo.getGstin(gstin)) || {};
    let out;
    if (type === 'GSTR2B') out = await exportGstr2b({ gstin, periods, rawByPeriod, names });
    else {
      const supplierNames = {};
      for (const s of await repo.listInwardSupplies(req.orgId, { company_gstin: gstin })) if (s.supplier_name) supplierNames[s.supplier_gstin] = s.supplier_name;
      out = await exportGstr2a({ gstin, periods, rawByPeriod, names, supplierNames });
    }
    if (!out) throw new GstValidationError('NOT_FOUND', 'Nothing to export');
    res.setHeader('content-type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('content-disposition', `attachment; filename="${out.name}"`);
    res.end(out.buffer);
  }));

  // ---------- errors ----------
  // eslint-disable-next-line no-unused-vars
  r.use((err, _req, res, _next) => {
    if (err instanceof GstValidationError) return res.status(422).json({ ...err.toJSON(), details: err.details });
    if (err instanceof OtpRequiredError) return res.status(428).json({ code: 'OTP_REQUIRED', message: err.message });
    if (err instanceof InvalidOtpError) return res.status(422).json({ code: 'INVALID_OTP', message: err.message });
    if (err instanceof GstServerError) return res.status(503).json({ code: 'PORTAL_UNAVAILABLE', message: err.message, retryable: true, auto_retry: Boolean(err.autoRetry) });
    if (err instanceof GstApiError) return res.status(502).json({ code: 'PORTAL_ERROR', message: err.message, portal_codes: err.codes });
    if (err.type === 'entity.parse.failed') return res.status(400).json({ code: 'BAD_JSON', message: 'Invalid JSON body' });
    console.error(err); // eslint-disable-line no-console
    return res.status(500).json({ code: 'INTERNAL', message: 'Internal error' });
  });
  return r;
}
