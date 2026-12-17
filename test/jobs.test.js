import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runNightlyBooksCheck, currentAndPreviousPeriod } from '../src/jobs/nightly.js';
import { MemoryRepository } from '../src/service/repository.js';
import { computeTaxes } from '../src/tax/engine.js';

test('nightly books check: every GSTIN, current + previous month, mismatches notified, errors isolated', async () => {
  assert.deepEqual(currentAndPreviousPeriod(new Date('2027-01-05')), ['012027', '122026']);
  const repo = new MemoryRepository();
  const tn = { city: 'Chennai', state: 'Tamil Nadu', gst_state_number: '33', country: 'India' };
  const company = { id: 'co', address_title: 'Iaaxin', address_line1: '1 Road', pincode: '600002', ...tn, gstin: '33AAACI1195H1ZT' };
  const doc = await computeTaxes({ doc_type: 'sales_invoice', name: 'S-1', posting_date: '2026-12-02', company_name: 'Iaaxin', company_gstin: '33AAACI1195H1ZT', company_address: company,
    party_name: 'Walk-in', gst_category: 'Unregistered', billing_address: { ...company, id: 'c', gstin: null }, items: [{ item_code: 'S', item_name: 'S', gst_hsn_code: '998315', qty: 1, rate: 100, gst_treatment: 'Taxable', gst_rate: 18 }] });
  await repo.saveDocument('o1', doc);
  const alerts = [];
  const out = await runNightlyBooksCheck({
    repo, orgIds: ['o1'], now: new Date('2026-12-20'), notify: async (r) => alerts.push(r),
    gstinsOf: async () => ['33AAACI1195H1ZT', '29AAFCA7488L1ZW'],
    ledgerSource: async (_o, gstin, period) => {
      if (gstin === '29AAFCA7488L1ZW') throw new Error('ledger API down');
      return period === '122026' ? [{ doc_type: 'sales_invoice', name: 'S-1', taxable_value: 100, igst: 0, cgst: 9, sgst: 25, cess: 0 }] : [];
    },
  });
  assert.deepEqual(out.map((r) => [r.gstin, r.period, r.status]), [
    ['33AAACI1195H1ZT', '122026', 'MISMATCH'], ['33AAACI1195H1ZT', '112026', 'OK'],
    ['29AAFCA7488L1ZW', '122026', 'ERROR'], ['29AAFCA7488L1ZW', '112026', 'ERROR'],
  ]);
  assert.equal(alerts.length, 1); assert.deepEqual(alerts[0].differences, [{ doc_type: 'sales_invoice', name: 'S-1', difference: { sgst: 16 } }]);
});
