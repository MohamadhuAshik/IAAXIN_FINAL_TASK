/**
 * Nightly jobs, written as plain async functions so they run the same way from a Temporal
 * activity, a cron container or a test. See temporal/ for the Temporal wiring.
 *
 *  - books check for the current and previous month, every GSTIN of every org (risk R9)
 *  - optional: refresh GSTR-2B / IMS downloads where a portal session is still valid
 */
import { runBooksCheck } from '../reports/booksCheck.js';
import { periodRange } from '../service/app.js';

/** "MMYYYY" for a date, and the month before it */
export function currentAndPreviousPeriod(now = new Date()) {
  const y = now.getUTCFullYear(); const m = now.getUTCMonth() + 1;
  const pm = m === 1 ? 12 : m - 1; const py = m === 1 ? y - 1 : y;
  return [`${String(m).padStart(2, '0')}${y}`, `${String(pm).padStart(2, '0')}${py}`];
}

/**
 * @param {object} o
 * @param {object} o.repo
 * @param {(orgId:string)=>Promise<string[]>} o.gstinsOf         GSTINs registered for an org
 * @param {(orgId:string, gstin:string, period:string)=>Promise<object[]>} o.ledgerSource  NDE Books ledger rows
 * @param {string[]} o.orgIds
 * @param {Date} [o.now]
 * @param {(result:object)=>Promise<void>} [o.notify]          called for every MISMATCH (mail / NDE Chat alert)
 * @returns {Promise<object[]>} one summary per org, GSTIN and period
 */
export async function runNightlyBooksCheck({ repo, gstinsOf, ledgerSource, orgIds, now = new Date(), notify = async () => { } }) {
  const out = [];
  console.log("repo", repo)
  console.log("gstinsOf", gstinsOf)
  console.log("ledgerSource", ledgerSource)
  console.log("orgIds", orgIds)
  console.log("now", now)
  console.log("notify", notify)

  for (const orgId of orgIds) {
    for (const gstin of await gstinsOf(orgId)) {
      for (const period of currentAndPreviousPeriod(now)) {
        try {
          const ledger = await ledgerSource(orgId, gstin, period);
          const r = await runBooksCheck(repo, orgId, { companyGstin: gstin, period, ...periodRange(period), ledger });
          if (r.status !== 'OK') await notify({ orgId, ...r });
          out.push({ orgId, gstin, period, status: r.status, missing_in_gst: r.missing_in_gst.length, missing_in_books: r.missing_in_books.length, differences: r.differences.length });
        } catch (e) {
          // one failing GSTIN must not stop the rest of the run
          out.push({ orgId, gstin, period, status: 'ERROR', error: e.message });
        }
      }
    }
  }
  return out;
}
