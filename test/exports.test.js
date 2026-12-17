/**
 * Excel exports vs upstream's golden workbooks (data/test_gstr2b_export_golden.xlsx,
 * test_gstr2a_export_golden.xlsx): every non-empty cell of every sheet must match.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { loadWorkbook } from '../src/exports/templateExporter.js';
import { exportGstr2b, exportGstr2a } from '../src/exports/gstr2Excel.js';

const req = createRequire(import.meta.url);
const NAMES = { legal_name: 'LEGAL NAME', trade_name: 'TRADE NAME' };
const val = (v) => (v && typeof v === 'object' ? (v.richText ? v.richText.map((t) => t.text).join('') : 'result' in v ? JSON.stringify(v) : JSON.stringify(v)) : v);
async function cells(src) {
  const wb = await loadWorkbook(src);
  const out = {};
  wb.eachSheet((ws) => {
    const m = {};
    ws.eachRow({ includeEmpty: false }, (row, r) => row.eachCell({ includeEmpty: false }, (cell, c) => {
      if (cell.isMerged && cell.master !== cell) return;
      const v = val(cell.value);
      if (v !== null && v !== undefined && v !== '') m[`${r},${c}`] = v;
    }));
    out[ws.name] = m;
  });
  return out;
}
function compare(got, want) {
  assert.deepEqual(Object.keys(got), Object.keys(want), 'sheet names and order');
  const diffs = [];
  for (const sheet of Object.keys(want)) {
    for (const k of new Set([...Object.keys(want[sheet]), ...Object.keys(got[sheet])])) {
      if (got[sheet][k] !== want[sheet][k]) diffs.push(`${sheet}!${k}: got ${JSON.stringify(got[sheet][k])} want ${JSON.stringify(want[sheet][k])}`);
    }
  }
  assert.deepEqual(diffs.slice(0, 15), []);
}

test('GSTR-2B Excel equals upstream golden workbook, cell for cell', async () => {
  const raw = req('./upstream-test_gstr_2b_v4_0.json').data;
  const r = await exportGstr2b({ gstin: '01AABCE2207R1Z5', periods: ['032020'], rawByPeriod: { '032020': raw }, names: NAMES });
  assert.equal(r.name, 'GSTR-2B-01AABCE2207R1Z5-032020.xlsx');
  compare(await cells(r.buffer), await cells(fileURLToPath(new URL('./fixtures/test_gstr2b_export_golden.xlsx', import.meta.url))));
});

test('GSTR-2A Excel equals upstream golden workbook, cell for cell', async () => {
  const raw = req('./fixtures/raw_2a.json');
  const r = await exportGstr2a({ gstin: '24AACT1234F1Z5', periods: ['052024'], rawByPeriod: { '052024': raw }, names: NAMES, supplierNames: {} });
  compare(await cells(r.buffer), await cells(fileURLToPath(new URL('./fixtures/test_gstr2a_export_golden.xlsx', import.meta.url))));
});

import { exportGstr1Excel } from '../src/exports/gstr1Excel.js';
const X = req('./gstr1-excel-vectors.json');
test(`GSTR-1 Excel (offline tool format) equals upstream GovExcel output (${X.vectors.length} workbooks)`, async () => {
  for (const [i, v] of X.vectors.entries()) {
    const r = await exportGstr1Excel({ stored: v.stored, gstin: '24AAQCA8719H1ZC', period: v.from_date >= '2025-05-01' ? '042026' : '042024' });
    const got = await cells(r.buffer);
    assert.deepEqual(Object.keys(got), v.sheets, `#${i} sheets`);
    const diffs = [];
    for (const sheet of v.sheets) {
      const g = Object.fromEntries(Object.entries(got[sheet]).filter(([k]) => Number(k.split(',')[0]) >= 5));
      for (const k of new Set([...Object.keys(g), ...Object.keys(v.cells[sheet])])) if (g[k] !== v.cells[sheet][k]) diffs.push(`#${i} ${sheet}!${k}: got ${JSON.stringify(g[k])} want ${JSON.stringify(v.cells[sheet][k])}`);
    }
    assert.deepEqual(diffs.slice(0, 10), []);
  }
});

test('rows beyond the sheet limit continue on "<sheet> Part N" copies with the same headers', async () => {
  const raw = req('./upstream-test_gstr_2b_v4_0.json').data;
  const big = structuredClone(raw);
  const inv = big.docdata.b2b[0].inv[0];
  big.docdata.b2b[0].inv = Array.from({ length: 7 }, (_, i) => ({ ...inv, inum: `S-${i + 1}` }));
  // pretend the sheet holds 3 data rows (rows 7..9) so 7 invoices need three sheets
  const r = await exportGstr2b({ gstin: '01AABCE2207R1Z5', periods: ['032020'], rawByPeriod: { '032020': big }, names: NAMES, maxRow: 9 });
  const wb = await loadWorkbook(r.buffer);
  const nums = (n) => { const ws = wb.getWorksheet(n); return [7, 8, 9].map((row) => ws.getCell(row, 3).value).filter(Boolean); };
  assert.deepEqual([nums('B2B'), nums('B2B Part 2'), nums('B2B Part 3')], [['S-1', 'S-2', 'S-3'], ['S-4', 'S-5', 'S-6'], ['S-7']]);
  assert.equal(wb.getWorksheet('B2B Part 2').getCell(5, 1).value, wb.getWorksheet('B2B').getCell(5, 1).value, 'header copied');
});
