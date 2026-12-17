/**
 * Differential tests: every vector in vectors.json was produced by executing the
 * UPSTREAM Python function (see tools/python-reference/make_vectors.py).
 * The Node port must give the same result - same return value, or throw where
 * upstream throws. Error messages are not compared verbatim (we add codes/titles),
 * only "threw vs did not throw".
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
  validateGstin, guessGstCategory, validateGstCategory, getPanFromGstin, validatePincode,
  validateInvoiceNumber, getPlaceOfSupply, isOverseasTransaction, GstValidationError,
} from '../src/index.js';

const V = createRequire(import.meta.url)('./vectors.json');

/** Run fn and shape the result like the Python harness: {ok: value} | {throws: true} */
async function capture(fn) {
  try {
    const r = await fn();
    return { ok: r === undefined ? null : r };
  } catch (e) {
    if (!(e instanceof GstValidationError)) throw e; // unexpected crash = real bug
    return { throws: true };
  }
}

function check(name, vectors, call, normalise = (x) => x) {
  test(`${name} (${vectors.length} upstream vectors)`, async () => {
    let n = 0;
    for (const v of vectors) {
      const got = await capture(() => call(v.in));
      const want = 'throws' in v.out ? { throws: true } : { ok: normalise(v.out.ok) };
      if ('ok' in got) got.ok = normalise(got.ok);
      assert.deepEqual(got, want, `${name} input=${JSON.stringify(v.in)}`);
      n++;
    }
    assert.equal(n, vectors.length);
  });
}

check('validate_gstin', V.validate_gstin, (g) => validateGstin(g));
check('validate_gstin (TCS)', V.validate_gstin_tcs, (g) => validateGstin(g, { isTcsGstin: true }));
check('validate_gstin (transporter)', V.validate_gstin_transporter, (g) => validateGstin(g, { isTransporterId: true }));
check('guess_gst_category', V.guess_gst_category, ([g, c, cat]) => guessGstCategory(g, c, cat));
check('validate_gst_category', V.validate_gst_category, ([cat, g]) => validateGstCategory(cat, g));
check('get_pan_from_gstin', V.get_pan_from_gstin, (g) => getPanFromGstin(g));
check('validate_pincode', V.validate_pincode, (a) => validatePincode(a));
// upstream returns Match/None/False -> compare truthiness
check('validate_invoice_number', V.validate_invoice_number,
  (name) => validateInvoiceNumber({ name, doctype: 'Purchase Invoice' }, { throwOnInvalid: false }),
  (x) => Boolean(x));
check('is_overseas_transaction', V.is_overseas_transaction, ([dt, cat, pos]) => isOverseasTransaction(dt, cat, pos));
check('get_place_of_supply', V.get_place_of_supply, ({ doctype, posBasis, party }) =>
  getPlaceOfSupply(party, doctype, { posBasis, getAddress: async (id) => V._addresses[id] ?? null }));

// ---- A few hand-written behavioural tests on top of the vectors ----
test('known real GSTINs pass, one-char typo fails', () => {
  assert.equal(validateGstin(' 33aaaci1195h1zt '), '33AAACI1195H1ZT');
  assert.throws(() => validateGstin('33AAACI1195H1ZU'), (e) => e.code === 'GSTIN_CHECK_DIGIT');
});
test('errors carry stable codes for the UI', () => {
  assert.throws(() => validateGstin('123'), (e) => e.code === 'GSTIN_LENGTH' && e.field === 'gstin');
  assert.throws(() => validateGstCategory('Unregistered', '33AAACI1195H1ZT'),
    (e) => e.code === 'GST_CATEGORY_UNREGISTERED_WITH_GSTIN');
});
test('Sales Invoice with bad number throws, Purchase Invoice only warns', () => {
  assert.throws(() => validateInvoiceNumber({ name: 'INV 1', doctype: 'Sales Invoice' }));
  assert.deepEqual(Object.keys(validateInvoiceNumber({ name: 'INV 1', doctype: 'Purchase Invoice' })), ['warning']);
});
