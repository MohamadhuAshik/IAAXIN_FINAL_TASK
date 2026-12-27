/**
 * Runnable Temporal Worker entrypoint for local verification & production.
 * Connects MongoDB + Temporal, registers schedules, and logs every reminder execution.
 *
 * Usage:
 *   npm run worker
 *   TEMPORAL_REMINDER_CRON="* * * * *" npm run worker
 */
import 'dotenv/config';
import { MongoClient } from 'mongodb';
import { MongoRepository } from '../src/service/repository.js';
import { ensureCollections } from '../src/service/collections.js';
import { buildPortalForFromEnv, buildReturnsApiForFromEnv } from '../src/portal/factory.js';
import { createMailerService } from '../src/service/mailer.js';
import { ensureNightlySchedule, startGstWorker } from './worker.js';
// import { GstReturnsApi } from '../src/index.js';
const MONGODB_URI = process.env.MONGODB_URI || 'mongodb://localhost:27017';
const MONGODB_DB = process.env.MONGODB_DB || 'ndedb';
const TEMPORAL_ADDRESS = process.env.TEMPORAL_ADDRESS || 'localhost:7233';
const TEMPORAL_NAMESPACE = process.env.TEMPORAL_NAMESPACE || 'default';

// Defaults to daily 09:00 IST ("0 9 * * *").
// For quick local testing, run with TEMPORAL_REMINDER_CRON="* * * * *" and TEMPORAL_TRIGGER_NOW="true".
//developement
const REMINDER_CRON = process.env.TEMPORAL_REMINDER_CRON || '0 9 * * *';
const BOOKS_CHECK_CRON = process.env.BOOKS_CHECK_CRON || '30 1 * * *';
const MONTH_END_CRON = process.env.MONTH_END_CRON || '0 10 1 * *';
const DUPLICATE_SCAN_CRON = process.env.TEMPORAL_DUPLICATE_CRON || '0 9 * * *';
const EWB_EXPIRY_CRON = process.env.TEMPORAL_EWB_EXPIRY_CRON || '0 * * * *';
const EWB_STATUS_SYNC_CRON = process.env.TEMPORAL_EWB_STATUS_CRON || '15 2 * * *';
// Testing
// const REMINDER_CRON = process.env.TEMPORAL_REMINDER_CRON || '*/3 * * * *';
// const BOOKS_CHECK_CRON = process.env.BOOKS_CHECK_CRON || '*/3 * * * *';
// const MONTH_END_CRON = process.env.MONTH_END_CRON || '*/3 * * * *';
// const DUPLICATE_SCAN_CRON = process.env.TEMPORAL_DUPLICATE_CRON || '*/3 * * * *';
// const EWB_EXPIRY_CRON = process.env.TEMPORAL_EWB_EXPIRY_CRON || '0/3 * * * *';
// const EWB_STATUS_SYNC_CRON = process.env.TEMPORAL_EWB_STATUS_CRON || '0/3 * * * *';


const TRIGGER_NOW = process.env.TEMPORAL_TRIGGER_NOW === 'true';

async function resolveOrgIds(db) {
  if (process.env.TEMPORAL_ORG_IDS) {
    return process.env.TEMPORAL_ORG_IDS.split(',').map((s) => s.trim()).filter(Boolean);
  }
  const sets = await Promise.all([
    db.collection('gst_gstin_registry').distinct('org_id'),
    db.collection('gst_calendar').distinct('org_id'),
    db.collection('gst_notices').distinct('org_id'),
  ]);
  const orgs = [...new Set(sets.flat().filter(Boolean))];
  return orgs.length ? orgs : ['org-1'];
}

async function main() {
  const mongo = new MongoClient(MONGODB_URI);
  await mongo.connect();
  const db = mongo.db(MONGODB_DB);
  const repo = new MongoRepository(db);
  await ensureCollections(db);
  console.log(`[Temporal Bootstrap] MongoDB connected (${MONGODB_DB})`);

  const orgIds = await resolveOrgIds(db);
  console.log(`[Temporal Bootstrap] Watching orgIds=${JSON.stringify(orgIds)}, reminderCron="${REMINDER_CRON}"`);

  const portalFor = await buildPortalForFromEnv(repo);
  const returnsApiFor = await buildReturnsApiForFromEnv(repo);
  const mailer = createMailerService(repo);
  if (mailer.isConfigured) {
    repo.__defaultSendEmail = mailer.sendEmail;
  }
  console.log(`[Temporal Bootstrap] portalFor=${portalFor ? 'configured' : 'not-configured (set USE_MOCK_NIC=true or GSP_BASE_URL)'}`);
  console.log(`[Temporal Bootstrap] mailer=${mailer.isConfigured ? mailer.provider : 'not-configured (in-app alerts only)'}`);

  const deps = {
    repo,
    portalFor,
    returnsApiFor,
    sendEmail: mailer.sendEmail,
    gstinsOf: async (orgId) => (await repo.listGstinRegistrations(orgId, { is_active: true })).map((g) => g.gstin),
    ledgerSource: async () => [],
    notify: async (orgId, alerts) => {
      console.log(`[Temporal Notify] org="${orgId}" emitted ${alerts.length} alert(s):`);
      for (const a of alerts) {
        console.log(`  - [${a.severity.toUpperCase()}] (${a.category}) ${a.title} -> ${a.message}`);
      }
    },
  };

  await ensureNightlySchedule({
    address: TEMPORAL_ADDRESS,
    namespace: TEMPORAL_NAMESPACE,
    orgIds,
    reminderCron: REMINDER_CRON,
    booksCheckCron: BOOKS_CHECK_CRON,
    monthEndCron: MONTH_END_CRON,
    duplicateScanCron: DUPLICATE_SCAN_CRON,
    ewbExpiryCron: EWB_EXPIRY_CRON,
    ewbStatusSyncCron: EWB_STATUS_SYNC_CRON,
    triggerRemindersNow: TRIGGER_NOW,
  });

  await startGstWorker({
    address: TEMPORAL_ADDRESS,
    namespace: TEMPORAL_NAMESPACE,
    deps,
  });
}

main().catch((err) => {
  console.error('[Temporal Bootstrap] Failed:', err.message);
  process.exit(1);
});
