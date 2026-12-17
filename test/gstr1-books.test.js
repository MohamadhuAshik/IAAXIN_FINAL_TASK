/**
 * GSTR-1 books aggregation vs upstream GSTR1Invoices + BooksDataMapper (real Python classes,
 * see tools/python-reference/make_gstr1_books_vectors.py). Compared as JSON incl. key order.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { prepareBooksData } from '../src/gstr1/books.js';

const V = createRequire(import.meta.url)('./gstr1-books-vectors.json');
const DESCR = { 61149090: 'Cotton garments', 998314: 'IT consulting' };

test(`categorise + settle + aggregate match upstream (${V.length} vectors)`, () => {
  for (const [i, v] of V.entries()) {
    const got = prepareBooksData(structuredClone(v.rows), {
      fromDate: v.from_date, hsnDescriptions: DESCR, operatorName: (g) => `Operator ${g.slice(0, 2)}`,
    });
    assert.equal(JSON.stringify(got), JSON.stringify(v.out), `vector #${i}`);
  }
});

import { booksToUploadJson } from '../src/gstr1/json.js';

test(`upload JSON (aggregate -> normalize -> gov format -> strip) matches upstream (${V.length} vectors)`, () => {
  for (const [i, v] of V.entries()) {
    const got = booksToUploadJson(v.out, { companyGstin: '24AAQCA8719H1ZC', period: '042026' });
    assert.equal(JSON.stringify(got), JSON.stringify(v.upload), `vector #${i}`);
  }
});

import { convertToInternalDataFormat } from '../src/gstr1/json.js';

test(`portal JSON -> internal rows (incl. errors-only) matches upstream (${V.length} vectors)`, () => {
  const lookup = (g) => `Operator ${g.slice(0, 2)}`;
  for (const [i, v] of V.entries()) {
    const { gstin, fp, ...gov } = v.upload;
    assert.equal(JSON.stringify(convertToInternalDataFormat(structuredClone(gov), { partyLookup: lookup })), JSON.stringify(v.internal), `#${i} internal`);
    assert.equal(JSON.stringify(convertToInternalDataFormat(structuredClone(v.gov_with_errors), { forErrors: true, partyLookup: lookup })), JSON.stringify(v.errors), `#${i} errors`);
  }
});

import { processForQuarterly } from '../src/gstr1/books.js';
const Q = createRequire(import.meta.url)('./qrmp-vectors.json');
test(`QRMP (quarterly filers) processing matches upstream (${Q.length} vectors, months 1-3 of a quarter)`, () => {
  for (const [i, v] of Q.entries()) {
    const got = processForQuarterly(structuredClone(v.data), { filingPreference: 'Quarterly', month: v.month, filedDocKeys: v.filed });
    assert.equal(JSON.stringify(got), JSON.stringify(v.out), `#${i} month ${v.month}`);
  }
});

import { reconcileGstr1 } from '../src/gstr1/reconcile.js';
test(`GSTR-1 books vs portal reconciliation matches upstream (${V.length * 2} vectors, filed and not filed)`, () => {
  for (const [i, v] of V.entries()) {
    for (const r of v.reconcile) {
      const books = structuredClone(v.out);
      const got = reconcileGstr1(structuredClone(r.gov), books, { filingStatus: r.filing_status });
      assert.equal(JSON.stringify(got), JSON.stringify(r.result), `#${i} ${r.filing_status} result`);
      assert.equal(JSON.stringify(books), JSON.stringify(r.books_after), `#${i} ${r.filing_status} books`);
    }
  }
});
