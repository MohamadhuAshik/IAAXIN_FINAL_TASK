/**
 * GSTR-1 "Books" and "Reconcile" workbooks. Port of doctype/gstr_1/gstr_1_export.py BooksExcel and
 * ReconcileExcel and of utils/exporter.py Worksheet.create (merged header row, header row, data rows,
 * conditional formatting for compared columns). Column specs come from upstream (generated JSON).
 * Verified cell by cell (values and merged ranges) against upstream's own output.
 */
import { createRequire } from 'node:module';
import ExcelJS from 'exceljs';
import { JsonKey, SheetName, DocField, ItemField } from '../gstr1/fields.js';
import { getCategoryWiseData, normalizeData } from '../gstr1/json.js';
import { summarizeGstr1 } from '../gstr1/summary.js';
import { saveWorkbook, xlNum } from './templateExporter.js';
import { storeShape } from './gstr1Excel.js';

const SPECS = createRequire(import.meta.url)('./gstr1-books-reconcile-columns.json');
const CATEGORIES_WITH_ITEMS = new Set([JsonKey.B2B, JsonKey.B2CL, JsonKey.EXP, JsonKey.CDNR, JsonKey.CDNUR]);
const colLetter = (n) => { let s = ''; while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); } return s; };
const toDate = (v) => (v ? new Date(`${String(v).slice(0, 10)}T00:00:00Z`) : '');

/** Worksheet.create without totals (all GSTR-1 sheets use add_totals=False) */
function createSheet(wb, { name, headers, data, mergedHeaders }) {
  const ws = wb.addWorksheet(name);
  let row = 1;
  const idx = (field) => headers.findIndex((h) => h.fieldname === field) + 1;
  if (mergedHeaders && Object.keys(mergedHeaders).length) {
    for (const [label, [from, to]] of Object.entries(mergedHeaders)) {
      ws.getCell(row, idx(from)).value = label;
      ws.mergeCells(row, idx(from), row, idx(to));
    }
    row++;
  }
  headers.forEach((h, j) => { if (h.label) ws.getCell(row, j + 1).value = h.label; });
  row++;
  const dataRow = row;
  for (const r of data) {
    headers.forEach((h, j) => { const v = r[h.fieldname]; if (v !== null && v !== undefined && v !== '') ws.getCell(row, j + 1).value = xlNum(v); });
    row++;
  }
  // apply_conditional_formatting: red bold where books and GSTR-1 differ
  if (data.length) {
    for (const h of headers) {
      if (!h.compare_with) continue;
      const c = colLetter(idx(h.fieldname)); const cmp = colLetter(idx(h.compare_with));
      ws.addConditionalFormatting({ ref: `${c}${dataRow}:${c}${row - 1}`, rules: [{ type: 'expression', formulae: [`IF(ISBLANK(${c}${dataRow}), FALSE, ${c}${dataRow}<>${cmp}${dataRow})`], stopIfTrue: true, style: { font: { bold: true, color: { argb: 'FFFF0000' } } } }] });
    }
  }
  return ws;
}

/** BooksExcel.process_data */
function booksData(stored) {
  const byCat = getCategoryWiseData(structuredClone(stored));
  const out = {};
  for (let [cat, rows] of Object.entries(byCat)) {
    if (CATEGORIES_WITH_ITEMS.has(cat)) rows = rows.flatMap((inv) => inv[DocField.ITEMS].map((it) => ({ ...inv, ...it })));
    rows = rows.filter((d) => d.upload_status !== 'Missing in Books');
    if (cat === JsonKey.B2CS) {
      const MAP = { [DocField.TAXABLE_VALUE]: ItemField.TAXABLE_VALUE, [DocField.IGST]: ItemField.IGST, [DocField.CGST]: ItemField.CGST, [DocField.SGST]: ItemField.SGST, [DocField.CESS]: ItemField.CESS };
      for (const d of rows) for (const [df, itf] of Object.entries(MAP)) d[itf] = d[df] ?? 0;
    }
    out[cat] = rows;
  }
  return out;
}

/** BooksExcel.export_data */
export async function exportGstr1BooksExcel({ books, stored, gstin, period }) {
  const data = booksData(stored ?? storeShape(books));
  const wb = new ExcelJS.Workbook();
  const docCats = [JsonKey.B2B, JsonKey.EXP, JsonKey.B2CL, JsonKey.CDNR, JsonKey.CDNUR, JsonKey.B2CS];
  createSheet(wb, { name: 'invoices', headers: SPECS.books.document, data: Object.entries(data).filter(([k]) => docCats.includes(k)).flatMap(([, v]) => v) });
  for (const cat of ['NIL_EXEMPT', 'HSN', 'AT', 'TXP', 'DOC_ISSUE']) {
    const rows = data[JsonKey[cat]];
    if (rows?.length) createSheet(wb, { name: SheetName[cat], headers: SPECS.books[cat.toLowerCase()], data: rows });
  }
  return { name: `GSTR-1-Books-${gstin}-${period}.xlsx`, buffer: await saveWorkbook(wb) };
}

/** ReconcileExcel.get_row_dict */
function rowDict(row) {
  const { books = {}, gov = {}, ...rest } = row;
  const r = { ...rest };
  for (const [k, v] of Object.entries(books)) r[`books_${k}`] = v;
  for (const [k, v] of Object.entries(gov)) r[`gstr_1_${k}`] = v;
  r[DocField.DOC_DATE] = toDate(r[DocField.DOC_DATE]);
  const b = (k) => Number(r[`books_${k}`]) || 0; const g = (k) => Number(r[`gstr_1_${k}`]) || 0;
  r.taxable_value_difference = b(DocField.TAXABLE_VALUE) - g(DocField.TAXABLE_VALUE);
  r.tax_difference = 0;
  for (const k of [DocField.IGST, DocField.CGST, DocField.SGST, DocField.CESS]) r.tax_difference += b(k) - g(k);
  return r;
}

/**
 * ReconcileExcel.export_data
 * @param {object} o.reconcile  reconcileGstr1() output (subcategory -> key -> row)
 * @param {string} o.filingFrom 'YYYY-MM-DD' first day of the period (HSN layout)
 */
export async function exportGstr1ReconcileExcel({ reconcile, summary, filingFrom, gstin, period }) {
  const normalized = normalizeData(structuredClone(reconcile));
  const sum = summary ?? summarizeGstr1(structuredClone(normalized), filingFrom);
  const byCat = getCategoryWiseData(normalized);
  const wb = new ExcelJS.Workbook();
  createSheet(wb, { name: 'reconcile summary', headers: SPECS.reconcile.summary, data: sum.filter((r) => r.indent !== 1) });
  for (const cat of ['B2B', 'EXP', 'B2CL', 'B2CS', 'NIL_EXEMPT', 'CDNR', 'CDNUR', 'AT', 'TXP', 'HSN', 'DOC_ISSUE']) {
    const key = JsonKey[cat];
    const rows = (byCat[key] || []).map(rowDict);
    if (!rows.length) continue;
    createSheet(wb, { name: SheetName[cat], headers: SPECS.reconcile[key], data: rows, mergedHeaders: SPECS.reconcile_merged[key] });
  }
  return { name: `GSTR-1-Reconcile-${gstin}-${period}.xlsx`, buffer: await saveWorkbook(wb) };
}
