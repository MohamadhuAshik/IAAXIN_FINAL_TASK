/**
 * Date helpers matching what upstream gets from dateutil.parser.parse(...) and
 * datetime.strptime(value, "%b-%y"). Output is "YYYY-MM-DD HH:MM:SS" (Python datetime str).
 */
const MON = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const pad = (n) => String(n).padStart(2, '0');
/** dateutil two-digit-year rule: within 50 years of now */
function fullYear(y) {
  if (y >= 100) return y;
  const now = new Date().getFullYear(); const century = Math.floor(now / 100) * 100;
  let full = century + y;
  if (full > now + 50) full -= 100; else if (full < now - 50) full += 100;
  return full;
}

/** upstream parse_datetime(value, day_first) for the formats the GST portal sends */
export function parseDatetime(value, dayFirst = false) {
  if (!value) return null;
  const v = String(value).trim();
  let m = v.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (m) {
    let [a, b] = [Number(m[1]), Number(m[2])];
    let d; let mo;
    if (dayFirst || a > 12) { d = a; mo = b; } else { mo = a; d = b; }
    if (mo > 12 && d <= 12) [d, mo] = [mo, d];
    return `${fullYear(Number(m[3]))}-${pad(mo)}-${pad(d)} ${pad(m[4] || 0)}:${pad(m[5] || 0)}:${pad(m[6] || 0)}`;
  }
  m = v.match(/^(\d{1,2})[- ]([A-Za-z]{3})[a-z]*[- ](\d{2,4})$/);
  if (m) return `${fullYear(Number(m[3]))}-${pad(MON[m[2].toLowerCase()])}-${pad(m[1])} 00:00:00`;
  m = v.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/);
  if (m) return `${m[1]}-${m[2]}-${m[3]} ${m[4] || '00'}:${m[5] || '00'}:${m[6] || '00'}`;
  throw new Error(`Unrecognised date: ${value}`);
}

/** upstream to_period: "Feb-19" -> "022019" */
export function toPeriod(value) {
  if (!value) return value;
  const m = String(value).match(/^([A-Za-z]{3})-(\d{2})$/);
  if (!m) throw new Error(`Unrecognised period: ${value}`);
  return `${pad(MON[m[1].toLowerCase()])}20${m[2]}`;
}

/** GST financial year (April-March) for a date string */
export function gstFyRange(dateStr) {
  const [y, mth] = dateStr.slice(0, 10).split('-').map(Number);
  const start = mth >= 4 ? y : y - 1;
  return [`${start}-04-01`, `${start + 1}-03-31`];
}
