/**
 * Temporal activities for GST core. NOT run in this package's tests (needs @temporalio/* and a
 * Temporal server). They only call functions that are tested elsewhere.
 */
import { runNightlyBooksCheck } from '../src/jobs/nightly.js';
import { retryPendingGenerations } from '../src/service/generation.js';
import { runDueDateReminders } from '../src/service/calendar.js';
import { completeQueuedReturn, completeQueuedIms, gstr1UploadStatus, checkImsUpload } from '../src/returns/portalFlows.js';

/** @param {{repo, gstinsOf, ledgerSource, notify, returnsApiFor}} deps */
export const createActivities = (deps) => ({
  nightlyBooksCheck: (orgIds) => runNightlyBooksCheck({ ...deps, orgIds }),
  retryPendingGenerations: (orgIds) => retryPendingGenerations({ repo: deps.repo, portalFor: deps.portalFor, orgIds }),
  dueDateReminders: (orgIds) => runDueDateReminders({ repo: deps.repo, orgIds, notify: deps.notify }),
  completeQueuedReturn: async ({ orgId, gstin, type, period, token }) => completeQueuedReturn(await deps.returnsApiFor(orgId, gstin), deps.repo, orgId, { gstin, type, period, token }),
  completeQueuedIms: async ({ orgId, gstin, token }) => completeQueuedIms(await deps.returnsApiFor(orgId, gstin), deps.repo, orgId, { gstin, token }),
  gstr1UploadStatus: async ({ orgId, gstin, period }) => gstr1UploadStatus(await deps.returnsApiFor(orgId, gstin), deps.repo, orgId, { gstin, period }),
  imsUploadStatus: async ({ orgId, gstin, transactionId }) => checkImsUpload(await deps.returnsApiFor(orgId, gstin), deps.repo, orgId, { gstin, transactionId }),
});
