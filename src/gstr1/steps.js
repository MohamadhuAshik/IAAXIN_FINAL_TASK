/**
 * Port of india_compliance/gst_returns/steps.py (pure mapping helpers shared by all returns).
 * Object key order is significant: the GST portal reads key order off its table definition,
 * and JS objects preserve insertion order for string keys just like Python dicts.
 */
export const isBlank = (v) => v === null || v === undefined || v === ''
  || (Array.isArray(v) && v.length === 0)
  || (v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0);

/** Portal row -> our row, table order. Unlisted keys go, blanks stay. */
export const pick = (src, keys) => Object.fromEntries(Object.entries(keys).filter(([o]) => Object.hasOwn(src, o)).map(([o, n]) => [n, src[o]]));

/** Our row -> portal row. */
export const pickBack = (src, keys) => Object.fromEntries(Object.entries(keys).filter(([, n]) => Object.hasOwn(src, n)).map(([o, n]) => [o, src[n]]));

export const flip = (m) => Object.fromEntries(Object.entries(m).map(([k, v]) => [v, k]));

/** Fixed fields in front of a row. Blank ones (but not 0) are dropped. */
export const withDefaults = (row, defaults) => ({
  ...Object.fromEntries(Object.entries(defaults).filter(([, v]) => v || v === 0)), ...row,
});

/** Rewrite one field. Blanks pass through, zero does not. */
export function convert(row, field, using) {
  if (Object.hasOwn(row, field) && !isBlank(row[field])) row[field] = using(row[field]);
  return row;
}

/** Swap one coded value using the given table, if the row has it. */
export function remap(row, field, table) {
  if (Object.hasOwn(row, field)) row[field] = Object.hasOwn(table, row[field]) ? table[row[field]] : row[field];
  return row;
}

/** Item amounts into the invoice totals. */
export function addItemTotals(row, items, totals) {
  for (const line of items || []) {
    for (const [field, total] of Object.entries(totals)) {
      if (!isBlank(line[field])) row[total] = (row[total] || 0) + line[field];
    }
  }
  return row;
}

/** Our rows -> the portal's groups. First row of a key writes the header. */
export function groupsFromRows(rows, groupKey, groupHeader, rowsField, writeRow) {
  const groups = new Map();
  for (const row of rows) {
    const k = groupKey(row);
    if (!groups.has(k)) groups.set(k, { ...groupHeader(row), [rowsField]: [] });
    groups.get(k)[rowsField].push(writeRow(row));
  }
  return [...groups.values()];
}

/** The portal's groups -> our rows, group fields copied onto each. */
export function* rowsFromGroups(groups, rowsField, groupHeader, readRow) {
  for (const g of groups) {
    const header = groupHeader(g);
    for (const r of g[rowsField] || []) yield readRow(r, header);
  }
}

/** Drop the blanks the portal rejects. Zero and False stay. */
export function stripEmpty(v) {
  if (Array.isArray(v)) return v.map(stripEmpty);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).filter(([, x]) => !isBlank(x)).map(([k, x]) => [k, stripEmpty(x)]));
  return v;
}
