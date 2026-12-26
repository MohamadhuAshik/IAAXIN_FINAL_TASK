/** Worker + schedule bootstrap. NOT run in this package's tests. */
import { fileURLToPath } from 'node:url';
import { Worker, NativeConnection } from '@temporalio/worker';
import { Client, Connection } from '@temporalio/client';
import { createActivities } from './activities.js';

export async function startGstWorker({ address = 'localhost:7233', namespace = 'default', deps }) {
  console.log(`[Temporal Worker] Connecting to ${address} (namespace="${namespace}")...`);
  const connection = await NativeConnection.connect({ address });
  const workflowsPath = fileURLToPath(new URL('./workflows.js', import.meta.url));
  const worker = await Worker.create({
    connection,
    namespace,
    taskQueue: 'gst',
    workflowsPath,
    activities: createActivities(deps),
  });
  console.log('[Temporal Worker] Registered workflows & activities. Polling taskQueue="gst"...');
  return worker.run();
}

async function upsertCronSchedule(client, { scheduleId, cronExpression, timezone = 'Asia/Kolkata', workflowType, orgIds }) {
  const spec = { cronExpressions: [cronExpression], timezone };
  const action = { type: 'startWorkflow', workflowType, taskQueue: 'gst', args: [orgIds] };
  try {
    await client.schedule.create({ scheduleId, spec, action });
    console.log(`[Temporal Schedule] Created "${scheduleId}" (${cronExpression} ${timezone}) -> ${workflowType}`);
  } catch (e) {
    if (!/already/i.test(e.message)) throw e;
    const handle = client.schedule.getHandle(scheduleId);
    await handle.update((prev) => ({ ...prev, spec, action }));
    console.log(`[Temporal Schedule] Updated "${scheduleId}" (${cronExpression} ${timezone}) -> ${workflowType}`);
  }
}

/** Create or update Temporal schedules (nightly books check, retry, due-date reminders, month-end close). */
export async function ensureNightlySchedule({
  address = 'localhost:7233',
  namespace = 'default',
  orgIds,
  //developement
  reminderCron = process.env.TEMPORAL_REMINDER_CRON || '0 9 * * *',
  booksCheckCron = process.env.BOOKS_CHECK_CRON || '30 1 * * *',
  monthEndCron = process.env.TEMPORAL_MONTH_END_CRON || '0 10 1 * *',
  duplicateScanCron = process.env.TEMPORAL_DUPLICATE_CRON || '0 2 * * *',
  ewbExpiryCron = process.env.TEMPORAL_EWB_EXPIRY_CRON || '0 * * * *',
  ewbStatusSyncCron = process.env.TEMPORAL_EWB_STATUS_CRON || '15 2 * * *',
  //testing
  // reminderCron = process.env.TEMPORAL_REMINDER_CRON || '*/3 * * * *',
  // booksCheckCron = process.env.BOOKS_CHECK_CRON || '*/3 * * * *',
  // monthEndCron = process.env.TEMPORAL_MONTH_END_CRON || '*/3 * * * *',
  //  duplicateScanCron = process.env.TEMPORAL_DUPLICATE_CRON || '*/3 ** * *',
  //  ewbExpiryCron = process.env.TEMPORAL_EWB_EXPIRY_CRON || '0 * * * *',
  // ewbStatusSyncCron = process.env.TEMPORAL_EWB_STATUS_CRON || '15 2 * * *',
  triggerRemindersNow = false,
}) {
  const client = new Client({ connection: await Connection.connect({ address }), namespace });

  await upsertCronSchedule(client, {
    scheduleId: 'gst-nightly-books-check',
    cronExpression: booksCheckCron,
    workflowType: 'gstNightly',
    orgIds,
  });

  try {
    await client.schedule.create({
      scheduleId: 'gst-retry-einv-ewb',
      spec: { intervals: [{ every: '5 minutes' }] },
      action: { type: 'startWorkflow', workflowType: 'gstRetryGenerations', taskQueue: 'gst', args: [orgIds] },
    });
    console.log('[Temporal Schedule] Created "gst-retry-einv-ewb" (every 5m) -> gstRetryGenerations');
  } catch (e) {
    if (!/already/i.test(e.message)) throw e;
    console.log('[Temporal Schedule] Already exists: "gst-retry-einv-ewb"');
  }

  await upsertCronSchedule(client, {
    scheduleId: 'gst-due-date-reminders',
    cronExpression: reminderCron,
    workflowType: 'gstDueDateReminders',
    orgIds,
  });

  await upsertCronSchedule(client, {
    scheduleId: 'gst-month-end-prepare',
    cronExpression: monthEndCron,
    workflowType: 'gstMonthEndPrepare',
    orgIds,
  });

  await upsertCronSchedule(client, {
    scheduleId: 'gst-duplicate-scan',
    cronExpression: duplicateScanCron,
    workflowType: 'duplicateScan',
    orgIds,
  });

  await upsertCronSchedule(client, {
    scheduleId: 'gst-ewb-expiry-watch',
    cronExpression: ewbExpiryCron,
    workflowType: 'ewbExpiryWatch',
    orgIds,
  });

  await upsertCronSchedule(client, {
    scheduleId: 'gst-ewb-status-sync',
    cronExpression: ewbStatusSyncCron,
    workflowType: 'ewbStatusSync',
    orgIds,
  });

  if (triggerRemindersNow) {
    await client.schedule.getHandle('gst-due-date-reminders').trigger();
    console.log('[Temporal Schedule] Triggered "gst-due-date-reminders" immediately!');
  }

  await client.connection.close();
}
