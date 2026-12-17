/**
 * GSTR-1 in the GST Returns Offline Tool Excel format. Port of doctype/gstr_1/gstr_1_export.py
 * GovExcel (+ DataProcessor) and utils/exporter.py insert_data. Column specs (label, field,
 * transform) are generated from upstream's GovExcel into gstr1-excel-columns.json.
 * Verified cell by cell against workbooks produced by upstream's own code (test/exports.test.js).
 */
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { DocField, JsonKey, SubCategory, JSON_CATEGORY_EXCEL_CATEGORY_MAPPING } from '../gstr1/fields.js';
import { getCategoryWiseData, aggregateData, normalizeData } from '../gstr1/json.js';
import { HSN_BIFURCATION_FROM } from '../gstr1/books.js';
import { loadWorkbook, saveWorkbook, xlNum } from './templateExporter.js';

const COLUMNS = createRequire(import.meta.url)('./gstr1-excel-columns.json');
const TEMPLATE = {
  'V2.0': fileURLToPath(new URL('./gstr1_excel_template_v2.0.xlsx', import.meta.url)),
  'V2.1': fileURLToPath(new URL('./gstr1_excel_template_v2.1.xlsx', import.meta.url)),
};
const CATEGORIES_WITH_ITEMS = new Set([JsonKey.B2B, JsonKey.B2CL, JsonKey.EXP, JsonKey.CDNR, JsonKey.CDNUR]);
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** strftime("%d-%b-%y") on a YYYY-MM-DD date */
const ddMonYy = (iso) => { const [y, m, d] = String(iso).slice(0, 10).split('-'); return `${d}-${MON[Number(m) - 1]}-${y.slice(2)}`; };

const TRANSFORMS = {
  date: (v) => (v ? ddMonYy(v) : null),
  truthy: (v) => (v ? v : null),
  first: (v) => v[0],
  ignore_if_export: (v, row) => (['EXPWP', 'EXPWOP'].includes(row[DocField.DOC_TYPE]) ? null : v),
};

/** GovExcel.process_data on data stored the way the GSTR-1 log stores books (aggregate + normalized) */
export function processForExcel(stored) {
  const data = structuredClone(stored);
  Object.assign(data, data.aggregate_data || {}); delete data.aggregate_data;
  const byCat = getCategoryWiseData(data);
  const out = {};
  for (let [cat, rows] of Object.entries(byCat)) {
    if (CATEGORIES_WITH_ITEMS.has(cat)) rows = rows.flatMap((inv) => inv[DocField.ITEMS].map((it) => ({ ...inv, ...it })));
    rows = rows.map((r) => {
      // FIELD_TRANSFORMATIONS: diff % to a percentage, dates kept as text (formatted at write time)
      if (r[DocField.DIFF_PERCENTAGE]) r[DocField.DIFF_PERCENTAGE] = r[DocField.DIFF_PERCENTAGE] !== 0 ? r[DocField.DIFF_PERCENTAGE] * 100 : null;
      return r;
    });
    rows = rows.filter((r) => r.upload_status !== 'Missing in Books');
    if (cat === JsonKey.DOC_ISSUE) {
      rows = rows.filter((d) => !String(d[DocField.DOC_TYPE]).startsWith('Excluded from Report'));
      for (const d of rows) d[DocField.CANCELLED_COUNT] += d[DocField.DRAFT_COUNT] ?? 0;
    }
    if ([JsonKey.CDNR, JsonKey.CDNUR, JsonKey.TXP].includes(cat)) {
      for (const d of rows) {
        if (d[DocField.DOC_TYPE] === 'D') continue;
        for (const [k, v] of Object.entries(d)) if (typeof v === 'number') d[k] = Math.abs(v); else if (typeof v === 'boolean') d[k] = Number(v);
      }
    }
    out[cat] = rows;
  }
  // process_hsn_data: hsn rows go to the B2B / B2C sheet named by their sub category
  const hsn = out[JsonKey.HSN]; delete out[JsonKey.HSN];
  if (hsn) {
    const MAP = { [SubCategory.HSN]: 'hsn', [SubCategory.HSN_B2B]: 'hsn_b2b', [SubCategory.HSN_B2C]: 'hsn_b2c' };
    for (const r of hsn) { const k = MAP[r[DocField.DOC_TYPE]]; if (k) (out[k] ||= []).push(r); }
  }
  return out;
}

/** Books data as prepareBooksData returns it -> the shape the GSTR-1 log stores */
export function storeShape(books) {
  const data = structuredClone(books);
  data.aggregate_data = aggregateData(data);
  return normalizeData(data);
}

/**
 * @param {object} o
 * @param {object} o.books   prepareBooksData output (or o.stored, already in stored shape)
 * @param {string} o.gstin
 * @param {string} o.period  MMYYYY
 * @returns {Promise<{name:string, buffer:Buffer}>}
 */
export async function exportGstr1Excel({ books, stored, gstin, period }) {
  const data = processForExcel(stored ?? storeShape(books));
  const from = `${period.slice(2)}-${period.slice(0, 2)}-01`;
  const wb = await loadWorkbook(TEMPLATE[from >= HSN_BIFURCATION_FROM ? 'V2.1' : 'V2.0']);
  if (wb.getWorksheet('Sheet')) wb.removeWorksheet(wb.getWorksheet('Sheet').id);
  for (const [cat, rows] of Object.entries(data)) {
    const sheetName = JSON_CATEGORY_EXCEL_CATEGORY_MAPPING[cat];
    const cols = COLUMNS[cat];
    let ws = sheetName && wb.getWorksheet(sheetName);
    if (!ws) {
      // the older template has no hsn(b2b)/hsn(b2c) tabs: upstream creates a plain sheet with headers
      ws = wb.addWorksheet(sheetName || cat);
      cols.forEach((c, j) => { ws.getCell(1, j + 1).value = c.label; });
      rows.forEach((row, i) => cols.forEach((c, j) => { const v = c.transform ? TRANSFORMS[c.transform](row[c.fieldname], row) : row[c.fieldname]; if (v !== null && v !== undefined) ws.getCell(i + 2, j + 1).value = xlNum(v); }));
      continue;
    }
    rows.forEach((row, i) => cols.forEach((c, j) => {
      const v = c.transform ? TRANSFORMS[c.transform](row[c.fieldname], row) : row[c.fieldname];
      ws.getCell(5 + i, j + 1).value = v === null || v === undefined ? '' : xlNum(v);
    }));
  }
  return { name: `GSTR-1-Gov-${gstin}-${period}.xlsx`, buffer: await saveWorkbook(wb) };
}
