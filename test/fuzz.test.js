import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { ratio, partialRatio, tokenSortRatio, tokenSetRatio, partialTokenRatio, WRatio } from '../src/reconcile/fuzz.js';

const V = createRequire(import.meta.url)('./fuzz-vectors.json');
const close = (a, b) => Math.abs(a - b) < 1e-9;

test(`RapidFuzz scorers match the C++ library (${V.length} pairs)`, () => {
  const bad = [];
  for (const [a, b, r, pr, tsr, tset, ptr, wr, ext] of V) {
    const got = [ratio(a, b), partialRatio(a, b), tokenSortRatio(a, b), tokenSetRatio(a, b), partialTokenRatio(a, b), WRatio(a, b)];
    const want = [r, pr, tsr, tset, ptr, wr];
    got.forEach((g, i) => { if (!close(g, want[i])) bad.push([['ratio', 'partial', 'tsort', 'tset', 'ptoken', 'WRatio'][i], a, b, g, want[i]]); });
    if (!close(WRatio(a, b), ext)) bad.push(['extractOne', a, b, WRatio(a, b), ext]);
    // the decisions upstream takes on these numbers
    assert.equal(partialRatio(a, b) === 100, pr === 100, `partial==100 ${a}|${b}`);
    assert.equal(WRatio(a, b) >= 90, ext >= 90, `WRatio>=90 ${a}|${b}`);
  }
  assert.deepEqual(bad.slice(0, 5), []);
});
