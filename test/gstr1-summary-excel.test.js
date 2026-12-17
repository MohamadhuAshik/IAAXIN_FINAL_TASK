import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { summarizeGstr1 } from '../src/gstr1/summary.js';

const req = createRequire(import.meta.url);
const V = req('./gstr1-summary-excel-vectors.json');

test(`GSTR-1 summary (books and reconcile) matches upstream SummarizeGSTR1 (${V.vectors.length * 2} vectors)`, () => {
  for (const [i, v] of V.vectors.entries()) {
    assert.equal(JSON.stringify(summarizeGstr1(structuredClone(v.stored), v.from_date)), JSON.stringify(v.summary), `#${i} books`);
    assert.equal(JSON.stringify(summarizeGstr1(structuredClone(v.reconcile), v.from_date)), JSON.stringify(v.reconcile_summary), `#${i} reconcile`);
  }
});

import { exportGstr1BooksExcel, exportGstr1ReconcileExcel } from '../src/exports/gstr1BooksReconcileExcel.js';
import { loadWorkbook } from '../src/exports/templateExporter.js';

async function cellsOf(buffer) {
  const wb = await loadWorkbook(buffer);
  const data = {};
  wb.eachSheet((ws) => {
    const m = {};
    ws.eachRow({ includeEmpty: false }, (row, r) => row.eachCell({ includeEmpty: false }, (cell, c) => {
      if (cell.isMerged && cell.master !== cell) return;
      let v = cell.value;
      if (v instanceof Date) v = v.toISOString().replace(/\.000Z$/, '');
      if (v !== null && v !== undefined && v !== '') m[`${r},${c}`] = v;
    }));
    const merged = Object.keys(ws._merges || {}).map((k) => ws._merges[k].range).sort();
    data[ws.name] = { cells: m, merged };
  });
  return { sheets: wb.worksheets.map((w) => w.name), data };
}
function compareBook(got, want, tag) {
  assert.deepEqual(got.sheets, want.sheets, `${tag} sheets`);
  const diffs = [];
  for (const s of want.sheets) {
    const g = got.data[s].cells; const w = want.data[s].cells;
    for (const k of new Set([...Object.keys(g), ...Object.keys(w)])) if (g[k] !== w[k]) diffs.push(`${tag} ${s}!${k}: got ${JSON.stringify(g[k])} want ${JSON.stringify(w[k])}`);
    assert.deepEqual(got.data[s].merged, want.data[s].merged, `${tag} ${s} merged`);
  }
  assert.deepEqual(diffs.slice(0, 10), []);
}

test(`GSTR-1 Books and Reconcile workbooks equal upstream output (${V.vectors.length * 2} workbooks)`, async () => {
  for (const [i, v] of V.vectors.entries()) {
    compareBook(await cellsOf((await exportGstr1BooksExcel({ stored: v.stored, gstin: 'G', period: '042026' })).buffer), v.books_excel, `#${i} books`);
    compareBook(await cellsOf((await exportGstr1ReconcileExcel({ reconcile: v.reconcile, summary: v.reconcile_summary, filingFrom: v.from_date, gstin: 'G', period: '042026' })).buffer), v.reconcile_excel, `#${i} reconcile`);
  }
});
