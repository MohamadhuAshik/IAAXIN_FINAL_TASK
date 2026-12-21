/** Worker + schedule bootstrap. NOT run in this package's tests. */
import { Worker, NativeConnection } from '@temporalio/worker';
import { Client, Connection } from '@temporalio/client';
import { createActivities } from './activities.js';

export async function startGstWorker({ address, namespace = 'default', deps }) {
  const connection = await NativeConnection.connect({ address });
  const worker = await Worker.create({
    connection, namespace, taskQueue: 'gst',
    workflowsPath: new URL('./workflows.js', import.meta.url).pathname,
    activities: createActivities(deps),
  });
  return worker.run();
}

/** Create (once) the nightly schedule: 01:30 IST */
export async function ensureNightlySchedule({ address, namespace = 'default', orgIds }) {
  const client = new Client({ connection: await Connection.connect({ address }), namespace });
  try {
    await client.schedule.create({
      scheduleId: 'gst-nightly-books-check',
      spec: { cronExpressions: ['30 1 * * *'], timezone: 'Asia/Kolkata' },
      action: { type: 'startWorkflow', workflowType: 'gstNightly', taskQueue: 'gst', args: [orgIds] },
    });
  } catch (e) { if (!/already/i.test(e.message)) throw e; }
  try {
    await client.schedule.create({
      scheduleId: 'gst-retry-einv-ewb', spec: { intervals: [{ every: '5 minutes' }] },
      action: { type: 'startWorkflow', workflowType: 'gstRetryGenerations', taskQueue: 'gst', args: [orgIds] },
    });
  } catch (e) { if (!/already/i.test(e.message)) throw e; }
  try {
    await client.schedule.create({
      scheduleId: 'gst-due-date-reminders',
      spec: { cronExpressions: ['0 9 * * *'], timezone: 'Asia/Kolkata' },
      action: { type: 'startWorkflow', workflowType: 'gstDueDateReminders', taskQueue: 'gst', args: [orgIds] },
    });
  } catch (e) { if (!/already/i.test(e.message)) throw e; }
}
