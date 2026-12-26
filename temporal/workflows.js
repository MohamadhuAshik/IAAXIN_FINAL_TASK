/**
 * Temporal workflows (deterministic code only: no I/O here). NOT run in this package's tests.
 */
import { proxyActivities, sleep, defineSignal, defineQuery, setHandler, condition, executeChild } from '@temporalio/workflow';

const a = proxyActivities({ startToCloseTimeout: '30 minutes', retry: { maximumAttempts: 5, initialInterval: '1 minute', backoffCoefficient: 2 } });

export const approveSignal = defineSignal('approve');
export const rejectSignal = defineSignal('reject');
export const otpSignal = defineSignal('otp');
export const evcSignal = defineSignal('evc');
export const monthEndStatusQuery = defineQuery('monthEndStatus');
export const bulkProgressQuery = defineQuery('bulkProgress');

/** Every night: books check for all orgs (schedule it, see worker.js) */
export async function gstNightly(orgIds) { return a.nightlyBooksCheck(orgIds); }

/** Daily: generate due-date & notice reminder alerts in notifications collection */
export async function gstDueDateReminders(orgIds) { return a.dueDateReminders(orgIds); }

/** Periodic: retry pending e-Invoice / e-Waybill generations */
export async function gstRetryGenerations(orgIds) { return a.retryPendingGenerations(orgIds); }

/** Long-running: complete a queued return download (GSTR-2B / 2A / 1) */
export async function gstCompleteQueued({ kind, ...args }) {
  return kind === 'ims' ? a.completeQueuedIms(args) : a.completeQueuedReturn(args);
}

/** Long-running: poll a GSTR-1 / IMS upload until the portal finishes validating it */
export async function gstPollUpload({ kind, ...args }) {
  for (let i = 0; i < 60; i++) {
    const res = kind === 'ims' ? await a.imsUploadStatus(args) : await a.gstr1UploadStatus(args);
    if (res.status !== 'IP') return res;
    await sleep('30 seconds');
  }
  throw new Error('GST portal upload timed out after 30 minutes');
}

/**
 * Month-End Close workflow (Phase 5):
 * Prepares Books Check -> 2B Recon -> GSTR-1 & 3B drafts + GSTR-1 vs 3B check,
 * pauses for human Finance Approval (approve/reject signals), handles portal OTP & EVC
 * signals, files returns, and marks the Compliance Calendar Filed.
 */
export async function monthEndClose(params) {
  const state = {
    orgId: params.orgId,
    gstin: params.gstin,
    period: params.period,
    step: 'books_check',
    status: 'Running',
    approvalDecision: null,
    otp: params.otp || null,
    evc: params.evc || null,
    pan: params.pan || null,
    gstr1_ack_num: null,
    gstr3b_ack_num: null,
  };

  setHandler(monthEndStatusQuery, () => state);
  setHandler(approveSignal, (payload = {}) => {
    state.approvalDecision = { decision: 'Approved', ...payload };
  });
  setHandler(rejectSignal, (payload = {}) => {
    state.approvalDecision = { decision: 'Rejected', ...payload };
  });
  setHandler(otpSignal, (payload = {}) => {
    state.otp = payload?.otp ? String(payload.otp).trim() : '';
  });
  setHandler(evcSignal, (payload = {}) => {
    state.evc = payload?.evc ? String(payload.evc).trim() : '';
    if (payload?.pan) state.pan = payload.pan;
  });

  await a.initMonthEndRunActivity(params);

  state.step = 'books_check';
  await a.stepBooksCheckActivity(params);

  state.step = 'recon_2b';
  await a.stepRecon2bActivity(params);

  state.step = 'prepare_drafts';
  await a.stepPrepareDraftsActivity(params);

  state.step = 'approval';
  state.status = 'Pending';
  const decided = await condition(() => Boolean(state.approvalDecision), '14 days');
  if (!decided) {
    state.approvalDecision = { decision: 'Rejected', approver: 'System Timeout', comment: 'Approval timed out after 14 days' };
  }
  await a.recordApprovalDecisionActivity({ ...params, ...state.approvalDecision });
  if (state.approvalDecision.decision === 'Rejected') {
    state.status = 'Rejected';
    return { status: 'Rejected', step: 'approval', gstin: params.gstin, period: params.period };
  }

  state.step = 'portal_otp';
  state.status = 'Approved';
  for (let i = 0; i < 5; i++) {
    const otpRes = await a.stepPortalOtpActivity({ ...params, otp: state.otp });
    if (!otpRes.paused) break;
    state.status = 'OtpRequired';
    state.otp = null;
    await condition(() => Boolean(state.otp), '7 days');
  }

  state.step = 'file_returns';
  state.status = 'Running';
  let fileRes = await a.stepFileReturnsActivity({ ...params, otp: state.otp, evc: state.evc, pan: state.pan });
  while (fileRes.paused === 'EvcRequired') {
    state.status = 'EvcRequired';
    state.evc = null;
    await condition(() => Boolean(state.evc), '7 days');
    fileRes = await a.stepFileReturnsActivity({ ...params, otp: state.otp, evc: state.evc, pan: state.pan });
  }

  state.step = 'completed';
  const done = await a.stepFinalizeActivity(params);
  state.status = done.status;
  state.gstr1_ack_num = done.gstr1_ack_num;
  state.gstr3b_ack_num = done.gstr3b_ack_num;
  return done;
}

/** Monthly schedule trigger: prepare drafts & alerts for all active GSTINs across orgIds. */
export async function gstMonthEndPrepare(orgIds) {
  return a.prepareMonthlyClosesForOrgs(orgIds);
}

/** Nightly schedule: scan purchase invoices for duplicates across orgIds. */
export async function duplicateScan(orgIds) {
  return a.scanDuplicatesActivity(orgIds);
}

/** Gap #58 / Temporal #5: Hourly scan of e-Waybills expiring within ±8h extend window. */
export async function ewbExpiryWatch(orgIds) { return a.ewbExpiryWatchActivity(orgIds); }

/** Gap #59 / Temporal #6: Nightly e-Waybill portal status sync and history refresh. */
export async function ewbStatusSync(orgIds) { return a.ewbStatusSyncActivity(orgIds); }

/** Auto-cancel IRN (within 24h portal window) and cancel document. */
export async function autoCancel(params) {
  return a.autoCancelActivity(params);
}

/** Gap #18 / Build Plan #12: Auto-generate e-Invoice (and e-Waybill) when an eligible document is saved. */
export async function autoGenerateEInvoiceEwb(params) {
  return a.autoGenerateActivity(params);
}

/** Child workflow for a single document inside a bulk generation batch. */
export async function bulkGenerateItem(params) {
  return a.bulkGenerateItemActivity(params);
}

/** Gap #24 / Build Plan #14: Parent workflow spawning rate-limited child workflows for bulk generation. */
export async function bulkGenerate({ orgId, jobId, kind = 'e-Invoice', items = [], batchSize = 3 }) {
  const progress = { jobId, kind, total: items.length, processed: 0, status: 'Running' };
  setHandler(bulkProgressQuery, () => progress);

  await a.markBulkJobRunningActivity({ orgId, jobId });

  for (let i = 0; i < items.length; i += batchSize) {
    const chunk = items.slice(i, i + batchSize);
    await Promise.all(
      chunk.map((itemRef, idx) =>
        executeChild(bulkGenerateItem, {
          workflowId: `bulk-${jobId}-${i + idx}-${itemRef.doc_type}-${itemRef.name}`,
          args: [{ orgId, jobId, itemRef, kind }],
        })),
    );
    progress.processed += chunk.length;
    if (i + batchSize < items.length) {
      await sleep('500 milliseconds');
    }
  }

  const finalJob = await a.finalizeBulkJobActivity({ orgId, jobId });
  progress.status = finalJob?.status || 'Completed';
  return finalJob;
}
