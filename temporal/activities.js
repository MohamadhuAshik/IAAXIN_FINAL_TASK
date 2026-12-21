/**
 * Temporal activities for GST core. NOT run in this package's tests (needs @temporalio/* and a
 * Temporal server). They only call functions that are tested elsewhere.
 */
import { runNightlyBooksCheck } from '../src/jobs/nightly.js';
import { retryPendingGenerations } from '../src/service/generation.js';
import { buildBooksMismatchNotifyHook, generateAllDueReminders } from '../src/service/notifications.js';
import { completeQueuedReturn, completeQueuedIms, gstr1UploadStatus, checkImsUpload } from '../src/returns/portalFlows.js';

/** @param {{repo, gstinsOf, ledgerSource, notify, sendEmail, returnsApiFor}} deps */
export const createActivities = (deps) => ({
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
  completeQueuedReturn: async ({ orgId, gstin, type, period, token }) => completeQueuedReturn(await deps.returnsApiFor(orgId, gstin), deps.repo, orgId, { gstin, type, period, token }),
  completeQueuedIms: async ({ orgId, gstin, token }) => completeQueuedIms(await deps.returnsApiFor(orgId, gstin), deps.repo, orgId, { gstin, token }),
  gstr1UploadStatus: async ({ orgId, gstin, period }) => gstr1UploadStatus(await deps.returnsApiFor(orgId, gstin), deps.repo, orgId, { gstin, period }),
  imsUploadStatus: async ({ orgId, gstin, transactionId }) => checkImsUpload(await deps.returnsApiFor(orgId, gstin), deps.repo, orgId, { gstin, transactionId }),
});
