/**
 * Fill the GST portal's own Excel templates (GSTR-2A / GSTR-2B offline formats) from raw return
 * JSON. Port of doctype/gst_return_export/template_exporter.py (GovReturnExporter, header
 * detection, label matching, value formatters) on ExcelJS (MIT) instead of openpyxl.
 */
import fs from 'node:fs/promises';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { STATE_NUMBERS } from '../constants/index.js';
import { bankersRoundingLegacy } from '../util/rounding.js';
import { mergeDicts } from '../portal/returnsClient.js';

export const HEADER_START_ROW = 5;
export const EXCEL_MAX_ROW = 1_048_576;
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
/** openpyxl writes numbers as "%.16g"; do the same so files match upstream's (100.00000000000001 -> 100) */
export const xlNum = (v) => (typeof v === 'number' && Number.isFinite(v) ? Number(v.toPrecision(16)) : v);

/**
 * Some portal templates (the GSTR-2A one) point sheet -> drawing relationships at absolute
 * part names ("/xl/drawings/drawing1.xml"). That is valid OOXML, but ExcelJS only resolves
 * relative targets and crashes. Rewrite them to the equivalent relative form before loading.
 */
export async function loadWorkbook(source) {
  const zip = await JSZip.loadAsync(Buffer.isBuffer(source) ? source : await fs.readFile(source));
  const sheetFiles = await sheetFileMap(zip);
  const preserved = {};
  for (const name of Object.keys(zip.files)) {
    // drawings written with a default namespace (<wsDr xmlns=...>) instead of the usual xdr: prefix
    if (/^xl\/drawings\/[^/]+\.xml$/.test(name)) {
      const xml = await zip.file(name).async('string');
      if (/<wsDr[\s>]/.test(xml)) {
        zip.file(name, xml
          .replace(/<wsDr xmlns="([^"]+)"/, '<wsDr xmlns:xdr="$1"')
          .replace(/<(\/?)([A-Za-z][\w]*)(?=[\s>/])/g, '<$1xdr:$2'));
      }
      continue;
    }
    // Data validations over whole columns (A5:A1048576) make ExcelJS expand a million cells each and
    // hang. Take them out before loading and put them back verbatim when saving (saveWorkbook).
    if (/^xl\/worksheets\/[^/]+\.xml$/.test(name)) {
      const xml = await zip.file(name).async('string');
      const m = xml.match(/<dataValidations[\s\S]*?<\/dataValidations>/);
      if (m) {
        const sheetName = Object.keys(sheetFiles).find((k) => sheetFiles[k] === name);
        // drop prefixed attributes (xr:uid) whose namespace ExcelJS will not declare on output
        if (sheetName) preserved[sheetName] = m[0].replace(/\s[A-Za-z0-9]+:[A-Za-z0-9]+="[^"]*"/g, '');
        zip.file(name, xml.replace(m[0], ''));
      }
      continue;
    }
    if (!/^xl\/(worksheets|drawings|chartsheets)\/_rels\/.+\.rels$/.test(name)) continue;
    const xml = await zip.file(name).async('string');
    if (xml.includes('Target="/xl/')) zip.file(name, xml.replace(/Target="\/xl\//g, 'Target="../'));
  }
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(await zip.generateAsync({ type: 'nodebuffer' }));
  wb.preservedValidations = preserved;
  return wb;
}

/** sheet name -> part name (xl/worksheets/sheetN.xml) from workbook.xml + its rels */
async function sheetFileMap(zip) {
  const wbXml = await zip.file('xl/workbook.xml').async('string');
  const rels = await zip.file('xl/_rels/workbook.xml.rels').async('string');
  const targets = Object.fromEntries([...rels.matchAll(/<Relationship[^>]*?Id="([^"]+)"[^>]*?Target="([^"]+)"/g)].map((m) => [m[1], m[2]]));
  for (const m of rels.matchAll(/<Relationship[^>]*?Target="([^"]+)"[^>]*?Id="([^"]+)"/g)) targets[m[2]] = m[1];
  const out = {};
  for (const m of wbXml.matchAll(/<sheet [^>]*?name="([^"]+)"[^>]*?r:id="([^"]+)"/g)) {
    const t = targets[m[2]]; if (!t) continue;
    out[m[1].replace(/&amp;/g, '&')] = t.startsWith('/') ? t.slice(1) : `xl/${t.replace(/^\.\//, '')}`;
  }
  return out;
}

/** Write the workbook, putting back any data validations taken out in loadWorkbook */
export async function saveWorkbook(wb) {
  const buf = Buffer.from(await wb.xlsx.writeBuffer());
  const preserved = wb.preservedValidations || {};
  if (!Object.keys(preserved).length) return buf;
  const zip = await JSZip.loadAsync(buf);
  const files = await sheetFileMap(zip);
  const AFTER = ['<hyperlinks', '<printOptions', '<pageMargins', '<pageSetup', '<headerFooter', '<rowBreaks', '<colBreaks', '<drawing', '<legacyDrawing', '<tableParts', '<extLst', '</worksheet>'];
  for (const [sheet, block] of Object.entries(preserved)) {
    const f = files[sheet]; if (!f || !zip.file(f)) continue;
    let xml = await zip.file(f).async('string');
    xml = xml.replace(/<dataValidations[\s\S]*?<\/dataValidations>/, '');
    const at = Math.min(...AFTER.map((t) => xml.indexOf(t)).filter((i) => i >= 0));
    zip.file(f, xml.slice(0, at) + block + xml.slice(at));
  }
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

/** Cell text, whatever ExcelJS hands back (rich text, formula results, numbers) */
function text(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'object') {
    if (Array.isArray(v.richText)) return v.richText.map((t) => t.text).join('');
    if ('result' in v) return v.result;
    if ('text' in v) return v.text;
  }
  return v;
}
export function normalizeLabel(value) {
  const v = text(value);
  if (v === null || v === undefined) return '';
  return String(v).replace(/\(₹\)|\(%\)|₹/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
}
/** ExcelJS returns the merge master's value for every cell of a merged range */
const mergedValue = (ws, r, c) => text(ws.getCell(r, c).value);

export function headerExtent(ws) {
  let row = HEADER_START_ROW;
  while (row <= ws.rowCount) {
    let empty = true;
    for (let c = 1; c <= ws.columnCount; c++) { const v = mergedValue(ws, row, c); if (v !== null && v !== undefined && v !== '') { empty = false; break; } }
    if (empty) break;
    row++;
  }
  return [Array.from({ length: row - HEADER_START_ROW }, (_, i) => HEADER_START_ROW + i), row];
}
export function columnLabels(ws, headerRows) {
  const labels = {};
  for (let c = 1; c <= ws.columnCount; c++) {
    const parts = [];
    for (const r of headerRows) { const v = normalizeLabel(mergedValue(ws, r, c)); if (v && (!parts.length || parts.at(-1) !== v)) parts.push(v); }
    labels[c] = parts.join(' | ');
  }
  return labels;
}
export function splitLabel(label) {
  if (label.startsWith('original details | ')) return [label.slice('original details | '.length), true];
  if (label.startsWith('revised details | ')) return [label.slice('revised details | '.length), false];
  return [label, false];
}
/** Portal sometimes wraps a block in a list: fold every element */
export function asSectionDict(obj) {
  if (Array.isArray(obj)) { const m = {}; for (const it of obj) if (it && typeof it === 'object') mergeDicts(m, it); return m; }
  return obj || {};
}

// ---- value formatters (formats are the portal's: DD-MM-YYYY in, DD/MM/YYYY out) ----
export const rawDateText = (v) => { const m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(v || ''); return m ? `${m[1]}/${m[2]}/${m[3]}` : (v || ''); };
export const periodText = (v) => { const m = /^(\d{2})(\d{4})$/.exec(v || ''); return m && Number(m[1]) >= 1 && Number(m[1]) <= 12 ? `${MONTHS[Number(m[1]) - 1].slice(0, 3)}'${m[2].slice(2)}` : (v || ''); };
const NUMBER_TO_STATE = Object.fromEntries(Object.entries(STATE_NUMBERS).map(([n, num]) => [num, n]));
export const stateFromCode = (v) => NUMBER_TO_STATE[String(v).padStart(2, '0')] ?? v;
/** Python f"{x:g}" for the percentages the portal uses */
export const percentText = (v) => `${Number(((Number(v) || 0) * 100).toPrecision(6))}%`;
export const amendText = (v) => ({ A: 'Amendment', G: 'Addition', D: 'Addition' }[v] ?? (v || ''));
export function financialYear(period) { const m = Number(period.slice(0, 2)); const y = Number(period.slice(2)); const s = m >= 4 ? y : y - 1; return `${s}-${String(s + 1).slice(-2)}`; }
export const monthName = (period) => MONTHS[Number(period.slice(0, 2)) - 1];
export const flt = (v) => bankersRoundingLegacy(Number(v) || 0, 9);

export function specValue(spec, source, exporter) {
  if (!spec) return null;
  if (typeof spec === 'function') return spec(source, exporter);
  const [field, fmt] = Array.isArray(spec) ? spec : [spec, null];
  const v = source[field];
  if (v === null || v === undefined || v === '') return null;
  return fmt ? fmt(v) : v;
}

export class GovReturnExporter {
  static FIELDS = {}; static ORIGINAL_FIELDS = {}; static SHEET_FIELDS = {}; static NUMERIC_KEYS = []; static NUMBER_FORMAT = null;

  /** @param {{gstin:string, periods:string[], rawByPeriod:Record<string,object>, names?:{legal_name?:string, trade_name?:string}}} o */
  constructor({ gstin, periods, rawByPeriod, names = {} }) {
    Object.assign(this, { gstin, periods, rawByPeriod, gstinNames: names });
    this.raw = {};
    for (const p of periods) if (rawByPeriod[p] && typeof rawByPeriod[p] === 'object') mergeDicts(this.raw, structuredClone(rawByPeriod[p]));
  }

  async load(templatePath) { this.wb = await loadWorkbook(templatePath); }
  sheet(name) { return this.wb.getWorksheet(name); }

  specFor(label, sheet) {
    const C = this.constructor;
    const over = C.SHEET_FIELDS[sheet] || {};
    if (label in over) return over[label];
    const [base, isOriginal] = splitLabel(label);
    return (isOriginal ? C.ORIGINAL_FIELDS : C.FIELDS)[base];
  }

  rowsFor(sheet, labels, sources) {
    const specs = Object.fromEntries(Object.values(labels).map((l) => [l, this.specFor(l, sheet)]));
    return sources.map((s) => (s === null ? {} : Object.fromEntries(Object.entries(specs).map(([l, spec]) => [l, specValue(spec, s, this)]))));
  }

  /**
   * Write rows under the headers; 0 stays 0, blanks are skipped. Rows beyond Excel's
   * 1,048,576-row limit go to "<sheet> Part N" copies of the sheet (_sheets_for upstream).
   */
  render(sheet, buildRows) {
    const ws = this.sheet(sheet);
    if (!ws) return false;
    const [headerRows, start] = headerExtent(ws);
    const labels = columnLabels(ws, headerRows);
    const rows = buildRows(labels);
    if (!rows.length) return false;
    const capacity = (this.maxRow ?? EXCEL_MAX_ROW) - start + 1;
    const targets = [ws];
    for (let part = 2; (part - 1) * capacity < rows.length; part++) targets.push(this.copySheetHeader(ws, `${sheet} Part ${part}`.slice(0, 31), start));
    rows.forEach((row, n) => {
      const target = targets[Math.floor(n / capacity)];
      const i = n % capacity;
      for (const [col, label] of Object.entries(labels)) {
        const v = row[label];
        if (v === null || v === undefined || v === '') continue;
        const cell = target.getCell(start + i, Number(col));
        cell.value = xlNum(v); // strings starting with "=" stay strings in ExcelJS
        if (this.constructor.NUMBER_FORMAT && typeof v === 'number') cell.numFmt = this.constructor.NUMBER_FORMAT;
      }
    });
    return true;
  }

  /** New sheet with the template's header block (values, styles, merges, widths) */
  copySheetHeader(ws, name, dataStart) {
    const copy = this.wb.addWorksheet(name);
    for (let r = 1; r < dataStart; r++) {
      const src = ws.getRow(r); const dst = copy.getRow(r);
      dst.height = src.height;
      src.eachCell({ includeEmpty: true }, (cell, c) => { const d = dst.getCell(c); d.value = cell.isMerged && cell.master !== cell ? null : cell.value; d.style = structuredClone(cell.style); });
    }
    ws.columns.forEach((col, i) => { if (col.width) copy.getColumn(i + 1).width = col.width; });
    for (const range of Object.values(ws._merges || {})) {
      const m = range.model; if (m.bottom < dataStart) copy.mergeCells(m.top, m.left, m.bottom, m.right);
    }
    return copy;
  }

  source(supplier, record, item) {
    const s = { ...supplier, ...record, ...(item || {}) };
    for (const k of this.constructor.NUMERIC_KEYS) if (s[k] === null || s[k] === undefined) s[k] = 0;
    return s;
  }

  setMerged(ws, r, c, v) { ws.getCell(r, c).value = v; }

  async build() {
    if (!this.fill()) return null;
    this.fillReadme();
    const name = `${this.constructor.RETURN_LABEL}-${this.gstin}-${this.periods.length === 1 ? this.periods[0] : `${this.periods[0]}_${this.periods.at(-1)}`}.xlsx`;
    return { name, buffer: await saveWorkbook(this.wb) };
  }
}

/** (supplier, document) pairs; no key means the group is the document */
export const documents = (groups, docsKey) => groups.flatMap((g) => (docsKey ? (g[docsKey] || []).map((r) => [g, r]) : [[g, g]]));
