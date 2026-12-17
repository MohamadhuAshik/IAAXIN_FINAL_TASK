import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { documentSummary, mapDocumentIssued, mapAdvances } from '../src/gstr1/docIssued.js';

const V = createRequire(import.meta.url)('./gstr1-docissue-vectors.json');
const same = (a, b, m) => assert.equal(JSON.stringify(a), JSON.stringify(b), m);

test(`table 13 ranges + mapping match upstream (${V.docissue.length} vectors)`, () => {
  for (const [i, v] of V.docissue.entries()) {
    const summary = documentSummary(structuredClone(v.rows), v.doctype);
    same(summary, v.summary, `#${i} summary`);
    same(mapDocumentIssued(summary), v.mapped, `#${i} mapped`);
  }
});

test(`advances 11A/11B mapping matches upstream (${V.advances.length} vectors)`, () => {
  for (const [i, v] of V.advances.entries()) same(mapAdvances(v.rows, v.multiplier), v.out, `#${i}`);
});
