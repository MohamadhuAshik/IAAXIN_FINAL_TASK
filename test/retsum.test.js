import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { retsumToCanonical, retsumOverview } from '../src/gstr1/filedSummary.js';

const V = createRequire(import.meta.url)('./retsum-vectors.json');
test(`filed GSTR-1 summary (RETSUM) matches upstream (${V.length} vectors)`, () => {
  for (const [i, v] of V.entries()) {
    const can = retsumToCanonical(structuredClone(v.entries));
    assert.equal(JSON.stringify(can), JSON.stringify(v.canonical), `#${i} canonical`);
    assert.equal(JSON.stringify(retsumOverview(Object.values(can.summary || {}))), JSON.stringify(v.overview), `#${i} overview`);
  }
});
