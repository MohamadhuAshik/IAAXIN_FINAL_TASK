import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { gstRounded } from '../src/util/rounding.js';

const V = createRequire(import.meta.url)('./rounding-vectors.json');

test(`gstRounded matches Frappe legacy rounding (${V.length} vectors)`, () => {
  for (const [v, p, want] of V) {
    assert.equal(gstRounded(v, p), want, `rounded(${v}, ${p})`);
  }
});

import { pySum } from '../src/util/rounding.js';
const S = createRequire(import.meta.url)('./pysum-vectors.json');
test(`pySum matches Python 3.12 sum() exactly (${S.length} vectors)`, () => {
  for (const [xs, want] of S) assert.equal(pySum(xs), want, JSON.stringify(xs));
});

import { pyRound } from '../src/util/rounding.js';
const R = createRequire(import.meta.url)('./pyround-vectors.json');
test(`pyRound matches Python round() (${R.length} vectors)`, () => {
  for (const [x, nd, want] of R) assert.equal(pyRound(x, nd), want, `round(${x}, ${nd})`);
});
