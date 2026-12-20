/**
 * Temporal workflows (deterministic code only: no I/O here). NOT run in this package's tests.
 */
import { proxyActivities, sleep } from '@temporalio/workflow';

const a = proxyActivities({ startToCloseTimeout: '30 minutes', retry: { maximumAttempts: 5, initialInterval: '1 minute', backoffCoefficient: 2 } });

/** Every night: books check for all orgs (schedule it, see schedule.js) */
export async function gstNightly(orgIds) { return a.nightlyBooksCheck(orgIds); }

/** Daily: compliance calendar due-date reminders for all orgs */
export async function gstDueDateReminders(orgIds) { return a.dueDateReminders(orgIds); }

/** Every 5 minutes: retry e-Invoices / e-Waybills that failed because the portal was down */
export async function gstRetryGenerations(orgIds) { return a.retryPendingGenerations(orgIds); }

/** Portal said "queued": wait the suggested time, then fetch the files; retry while still queued */
export async function gstCompleteQueued({ kind, retryAfterMins = 5, ...args }) {
  for (let attempt = 0; attempt < 12; attempt++) {
    await sleep(`${Math.max(1, retryAfterMins)} minutes`);
    const r = kind === 'ims' ? await a.completeQueuedIms(args) : await a.completeQueuedReturn(args);
    if (r.status !== 'queued') return r;
  }
  return { status: 'gave_up' };
}

/** After an upload: poll the portal until it has processed the request */
export async function gstPollUpload({ kind, ...args }) {
  for (let attempt = 0; attempt < 30; attempt++) {
    await sleep('1 minute');
    const r = kind === 'ims' ? await a.imsUploadStatus(args) : await a.gstr1UploadStatus(args);
    if (!['in_progress', 'received'].includes(r.status)) return r;
  }
  return { status: 'timed_out' };
}
