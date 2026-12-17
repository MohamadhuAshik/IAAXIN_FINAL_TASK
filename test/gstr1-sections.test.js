/**
 * GSTR-1 JSON sections vs upstream: every vector was produced by running upstream's
 * sections/*.py. Compared as serialised JSON, so KEY ORDER must match too (the GST
 * portal reads key order off its table definition).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { SECTIONS, stripEmpty } from '../src/gstr1/sections/index.js';
import { split } from '../src/gstr1/sections/shared.js';
import { GstValidationError } from '../src/errors.js';

const V = createRequire(import.meta.url)('./gstr1-vectors.json');
const same = (a, b, msg) => assert.equal(JSON.stringify(a), JSON.stringify(b), msg);

for (const [key, [toCanonical, toGov]] of Object.entries(SECTIONS)) {
  test(`${key}: toGov + toCanonical match upstream (${V[key].length} vectors)`, () => {
    for (const [i, v] of V[key].entries()) {
      const rows = structuredClone(v.rows);
      if (v.throws) {
        assert.throws(() => toGov(rows, v.gstin), GstValidationError, `${key}#${i}`);
        continue;
      }
      const gov = toGov(rows, v.gstin);
      same(gov, v.gov, `${key}#${i} toGov`);
      same(stripEmpty(gov), v.strip, `${key}#${i} stripEmpty`);
      same(toCanonical(structuredClone(v.gov)), v.canonical, `${key}#${i} toCanonical`);
    }
  });
}

test(`split() shares totals exactly like upstream (${V.split.length} vectors)`, () => {
  for (const v of V.split) same(split(v.total, v.weights), v.out, JSON.stringify(v));
});
