/**
 * GSTR-2A/2B reading vs upstream (real GSTR2a/GSTR2b classes on upstream fixtures + 80
 * randomised variants; see tools/python-reference/make_gstr2_vectors.py).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { transactionsFromReturn, getInwardSupplyFilters } from '../src/gstr2/transactions.js';

const V = createRequire(import.meta.url)('./gstr2-vectors.json');

test(`2A/2B transactions + inward-supply identity match upstream (${V.length} returns)`, () => {
  let n = 0;
  for (const [i, v] of V.entries()) {
    const got = transactionsFromReturn(v.type, structuredClone(v.data), { gstin: '01AABCE2207R1Z5', company: 'Company', returnPeriod: v.period, genDate2b: v.gendt });
    for (const [cat, rows] of Object.entries(v.out)) {
      assert.equal(got[cat]?.length, rows.length, `#${i} ${cat} count`);
      rows.forEach((r, k) => {
        assert.equal(JSON.stringify(got[cat][k]), JSON.stringify(r.tx), `#${i} ${cat}[${k}] tx`);
        assert.equal(JSON.stringify(getInwardSupplyFilters(got[cat][k])), JSON.stringify(r.filters), `#${i} ${cat}[${k}] filters`);
        n++;
      });
    }
    assert.deepEqual(Object.keys(got).sort(), Object.keys(v.out).sort(), `#${i} categories`);
  }
  assert.ok(n > 2000);
});
