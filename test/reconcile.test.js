/**
 * Matching engine vs upstream Reconciler with real RapidFuzz (250 randomised cases:
 * exact, suggested, mismatch, PAN-level, CDNR credit/debit split, IMPG/ISD without PAN level).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { reconcileCategory, getCleanerBillNo, getFy } from '../src/reconcile/engine.js';

const V = createRequire(import.meta.url)('./reconcile-vectors.json');

test(`matches equal upstream Reconciler (${V.length} cases, ${V.reduce((a, v) => a + v.matches.length, 0)} matches)`, () => {
  for (const [i, v] of V.entries()) {
    const got = reconcileCategory(v.category,
      (isReturn) => structuredClone(v.purchases.filter((p) => (p.is_return ?? 0) === isReturn)),
      (docType) => structuredClone(v.supplies.filter((s) => docType === null || s.doc_type === docType)));
    assert.deepEqual(got, v.matches, `case #${i} (${v.category})`);
  }
});

test('bill number cleaning drops FY, separators, leading zeros', () => {
  assert.equal(getCleanerBillNo('INV/2026-27/0042', getFy('2026-05-01')), 'INV 0042');
  assert.equal(getCleanerBillNo('00SB-17-26-27', '2026-2027'), 'SB 17');
  assert.equal(getFy('2027-03-31'), '2026-2027');
});
