import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { calculateItcClaimPeriod, section164Deadline } from '../src/itc/claimPeriod.js';

const V = createRequire(import.meta.url)('./itc-vectors.json');
test(`ITC claim period matches upstream (${V.length} vectors)`, () => {
  for (const [i, v] of V.entries()) {
    assert.equal(calculateItcClaimPeriod(v.doc, v.inward, new Set(v.filed), v.action, v.ims_period) ?? null, v.out, `#${i}`);
    assert.equal(section164Deadline(v.doc.posting_date), v.deadline);
  }
});
