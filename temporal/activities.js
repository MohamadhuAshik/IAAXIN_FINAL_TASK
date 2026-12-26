/**
 * Temporal activities for GST core. NOT run in this package's tests (needs @temporalio/* and a
 * Temporal server). They only call functions that are tested elsewhere.
 */
import { runNightlyBooksCheck } from '../src/jobs/nightly.js';
import {
  retryPendingGenerations,
  cancelDocumentWithAutoIrn,
  autoGenerateForDocument,
  processBulkItem,
  summarizeBulkJob,
} from '../src/service/generation.js';
import { mergeEffectiveSettings } from '../src/service/gstinRegistry.js';
import { GstValidationError } from '../src/errors.js';

async function throwNonRetryableIfValidation(err) {
  if (err instanceof GstValidationError) {
    const common = await import('@temporalio/common').catch(() => null);
    if (common?.ApplicationFailure) {
      throw common.ApplicationFailure.nonRetryable(err.message, err.code, { title: err.title, status: err.status });
    }
  }
  throw err;
}
import { buildBooksMismatchNotifyHook, generateAllDueReminders } from '../src/service/notifications.js';
import { runEwbExpiryWatch, runEwbStatusSync } from '../src/service/ewaybillMonitor.js';
import {
  initMonthEndRun,
  stepBooksCheck,
  stepRecon2b,
  stepPrepareDrafts,
  recordApprovalDecision,
  stepPortalOtp,
  stepFileReturns,
  stepFinalize,
  runMonthEndPreparePhase,
} from '../src/service/monthEnd.js';
import { runNightlyDuplicateScan } from '../src/reconcile/duplicates.js';
import { completeQueuedReturn, completeQueuedIms, gstr1UploadStatus, checkImsUpload } from '../src/returns/portalFlows.js';

function previousPeriodMMYYYY(now = new Date()) {
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth() + 1; // 1..12
  const pm = m === 1 ? 12 : m - 1;
  const py = m === 1 ? y - 1 : y;
  return `${String(pm).padStart(2, '0')}${py}`;
}

/** @param {{repo, gstinsOf, ledgerSource, notify, sendEmail, returnsApiFor}} deps */
export const createActivities = (deps) => (
  {
    nightlyBooksCheck: async (orgIds) => {
      console.log(`[Temporal Activity] nightlyBooksCheck started at ${new Date().toISOString()} for orgIds=${JSON.stringify(orgIds)}`);
      const res = await runNightlyBooksCheck({
        ...deps,
        orgIds,
        notify: deps.notify || buildBooksMismatchNotifyHook({ repo: deps.repo, sendEmail: deps.sendEmail }),
      });
      console.log(`[Temporal Activity] nightlyBooksCheck finished (${res.length} check(s))`);
      return res;
    },
    retryPendingGenerations: async (orgIds) => {
      console.log(`[Temporal Activity] retryPendingGenerations started for orgIds=${JSON.stringify(orgIds)}`);
      const res = await retryPendingGenerations({ repo: deps.repo, portalFor: deps.portalFor, orgIds });
      console.log('[Temporal Activity] retryPendingGenerations finished:', res);
      return res;
    },
    dueDateReminders: async (orgIds) => {
      console.log(`[Temporal Activity] dueDateReminders STARTED at ${new Date().toISOString()} for orgIds=${JSON.stringify(orgIds)}`);
      const res = await generateAllDueReminders({
        repo: deps.repo,
        orgIds,
        sendEmail: deps.sendEmail,
        notify: deps.notify,
      });
      console.log(
        `[Temporal Activity] dueDateReminders FINISHED -> total=${res.total_alerts} (calendar=${res.calendar_alerts}, notices=${res.notice_alerts})`,
      );
      return res;
    },
    initMonthEndRunActivity: async (params) => {
      console.log(`[Temporal Activity] initMonthEndRun -> ${params.gstin} (${params.period})`);
      return initMonthEndRun(deps.repo, params.orgId, { ...params, hasPortalApi: Boolean(deps.returnsApiFor) });
    },
    stepBooksCheckActivity: async (params) => {
      console.log(`[Temporal Activity] stepBooksCheck -> ${params.gstin} (${params.period})`);
      return stepBooksCheck(deps.repo, params.orgId, params);
    },
    stepRecon2bActivity: async (params) => {
      console.log(`[Temporal Activity] stepRecon2b -> ${params.gstin} (${params.period})`);
      return stepRecon2b({ repo: deps.repo, returnsApiFor: deps.returnsApiFor }, params.orgId, params);
    },
    stepPrepareDraftsActivity: async (params) => {
      console.log(`[Temporal Activity] stepPrepareDrafts -> ${params.gstin} (${params.period})`);
      return stepPrepareDrafts(deps.repo, params.orgId, params);
    },
    recordApprovalDecisionActivity: async (params) => {
      console.log(`[Temporal Activity] recordApprovalDecision (${params.decision}) -> ${params.gstin} (${params.period})`);
      return recordApprovalDecision(deps.repo, params.orgId, params);
    },
    stepPortalOtpActivity: async (params) => {
      console.log(`[Temporal Activity] stepPortalOtp -> ${params.gstin} (${params.period})`);
      return stepPortalOtp({ repo: deps.repo, returnsApiFor: deps.returnsApiFor }, params.orgId, params);
    },
    stepFileReturnsActivity: async (params) => {
      console.log(`[Temporal Activity] stepFileReturns -> ${params.gstin} (${params.period})`);
      return stepFileReturns({ repo: deps.repo, returnsApiFor: deps.returnsApiFor }, params.orgId, params);
    },
    stepFinalizeActivity: async (params) => {
      console.log(`[Temporal Activity] stepFinalize -> ${params.gstin} (${params.period})`);
      return stepFinalize(deps.repo, params.orgId, params);
    },
    prepareMonthlyClosesForOrgs: async (orgIds) => {
      const period = previousPeriodMMYYYY();
      const results = [];
      for (const orgId of orgIds || []) {
        const gstins = deps.gstinsOf ? await deps.gstinsOf(orgId) : [];
        for (const gstin of gstins) {
          const existing = await deps.repo.getApproval(orgId, gstin, period);
          if (existing?.status === 'Completed') continue;
          const doc = await runMonthEndPreparePhase(
            { repo: deps.repo, returnsApiFor: deps.returnsApiFor },
            orgId,
            { gstin, period, requestedBy: 'Temporal Monthly Schedule', simulatePortal: !deps.returnsApiFor },
          );
          results.push({ orgId, gstin, period, status: doc.status });
        }
      }
      return results;
    },
    scanDuplicatesActivity: async (orgIds) => {
      console.log(`[Temporal Activity] scanDuplicates started for orgIds=${JSON.stringify(orgIds)}`);
      return runNightlyDuplicateScan({ repo: deps.repo, orgIds });
    },
    ewbExpiryWatchActivity: async (orgIds) => {
      console.log(`[Temporal Activity] ewbExpiryWatch started for orgIds=${JSON.stringify(orgIds)}`);
      const res = await runEwbExpiryWatch({
        repo: deps.repo,
        orgIds,
        sendEmail: deps.sendEmail,
        notify: deps.notify,
      });
      console.log(`[Temporal Activity] ewbExpiryWatch finished -> total_alerts=${res.total_alerts}`);
      return res;
    },
    ewbStatusSyncActivity: async (orgIds) => {
      console.log(`[Temporal Activity] ewbStatusSync started for orgIds=${JSON.stringify(orgIds)}`);
      const res = await runEwbStatusSync({
        repo: deps.repo,
        orgIds,
        portalFor: deps.portalFor,
        sendEmail: deps.sendEmail,
        notify: deps.notify,
      });
      console.log(`[Temporal Activity] ewbStatusSync finished -> total_synced=${res.total_synced}, portal_fetched=${res.total_portal_fetched}`);
      return res;
    },
    autoCancelActivity: async ({ orgId, docType, name, fy, reason, remark }) => {
      const doc = await deps.repo.getDocument(orgId, docType, name, fy);
      if (!doc) throw new Error(`${docType} ${name} not found`);
      const orgSettings = (await deps.repo.getSettings(orgId)) || {};
      const reg = doc.company_gstin && deps.repo.getGstinRegistration
        ? await deps.repo.getGstinRegistration(orgId, doc.company_gstin)
        : null;
      const settings = mergeEffectiveSettings(orgSettings, reg);
      try {
        return await cancelDocumentWithAutoIrn({
          repo: deps.repo,
          orgId,
          doc,
          portalFor: deps.portalFor,
          settings,
          autoCancelIrn: true,
          reason,
          remark,
        });
      } catch (e) {
        return throwNonRetryableIfValidation(e);
      }
    },
    autoGenerateActivity: async ({ orgId, docType, name, fy }) => {
      const doc = await deps.repo.getDocument(orgId, docType, name, fy);
      if (!doc) return { skipped: true, reason: 'NOT_FOUND' };
      const orgSettings = (await deps.repo.getSettings(orgId)) || {};
      const reg = doc.company_gstin && deps.repo.getGstinRegistration
        ? await deps.repo.getGstinRegistration(orgId, doc.company_gstin)
        : null;
      const settings = mergeEffectiveSettings(orgSettings, reg);
      return autoGenerateForDocument({
        repo: deps.repo,
        orgId,
        doc,
        settings,
        portalFor: deps.portalFor,
      });
    },
    markBulkJobRunningActivity: async ({ orgId, jobId }) => {
      const job = await deps.repo.getBulkJob(orgId, jobId);
      if (!job) return null;
      return deps.repo.saveBulkJob(orgId, summarizeBulkJob(job, { markRunning: true }));
    },
    bulkGenerateItemActivity: async ({ orgId, jobId, itemRef, kind }) => {
      const settingsOf = async (o, gstin) => {
        const orgSettings = (await deps.repo.getSettings(o)) || {};
        const reg = gstin && deps.repo.getGstinRegistration ? await deps.repo.getGstinRegistration(o, gstin) : null;
        return mergeEffectiveSettings(orgSettings, reg);
      };
      return processBulkItem({
        repo: deps.repo,
        orgId,
        jobId,
        itemRef,
        kind,
        portalFor: deps.portalFor,
        settingsOf,
      });
    },
    finalizeBulkJobActivity: async ({ orgId, jobId }) => {
      const job = await deps.repo.getBulkJob(orgId, jobId);
      if (!job) return null;
      return deps.repo.saveBulkJob(orgId, summarizeBulkJob(job));
    },
    completeQueuedReturn: async ({ orgId, gstin, type, period, token }) => completeQueuedReturn(await deps.returnsApiFor(orgId, gstin), deps.repo, orgId, { gstin, type, period, token }),
    completeQueuedIms: async ({ orgId, gstin, token }) => completeQueuedIms(await deps.returnsApiFor(orgId, gstin), deps.repo, orgId, { gstin, token }),
    gstr1UploadStatus: async ({ orgId, gstin, period }) => gstr1UploadStatus(await deps.returnsApiFor(orgId, gstin), deps.repo, orgId, { gstin, period }),
    imsUploadStatus: async ({ orgId, gstin, transactionId }) => checkImsUpload(await deps.returnsApiFor(orgId, gstin), deps.repo, orgId, { gstin, transactionId }),
  });
