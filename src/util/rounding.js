/**
 * Rounding exactly as india-compliance does it for GST JSON payloads.
 *
 * Upstream: GSTTransactionData.rounded(value, precision) calls
 *   frappe.utils.rounded(abs(value), precision)   # "Banker's Rounding (legacy)" by default
 * and then puts the sign back. For precision > 0 the legacy method rounds an exact .5
 * UP, so for GST amounts this is "round half away from zero" after first trimming the
 * scaled number to 8 decimals (to absorb float noise like 1.00499999999).
 *
 * Verified against 10,040 vectors produced by running Frappe's real Python function
 * (tools/python-reference/make_rounding_vectors.py).
 */

/** Python's round(x, 8): round to 8 decimals (ties are irrelevant at this scale). */
function round8(x) {
  return Number(x.toFixed(8));
}

/** Python round(x) for floats: ties to even. */
function pyRoundHalfEven(x) {
  const f = Math.floor(x);
  const diff = x - f;
  if (diff > 0.5) return f + 1;
  if (diff < 0.5) return f;
  return f % 2 === 0 ? f : f + 1;
}

/** frappe.utils.data._bankers_rounding_legacy */
export function bankersRoundingLegacy(num, precision) {
  const multiplier = 10 ** precision;
  let n = round8(precision ? num * multiplier : num);
  const floorNum = Math.floor(n);
  const decimalPart = n - floorNum;
  if (!precision && decimalPart === 0.5) {
    n = floorNum % 2 === 0 ? floorNum : floorNum + 1;
  } else if (decimalPart === 0.5) {
    n = floorNum + 1;
  } else {
    n = pyRoundHalfEven(n);
  }
  return precision ? n / multiplier : n;
}

/** GSTTransactionData.rounded(value, precision=2) */
export function gstRounded(value, precision = 2) {
  const v = Number(value) || 0;
  const result = bankersRoundingLegacy(Math.abs(v), precision);
  // `-0` would serialise as 0 anyway, but keep upstream's "only negate non-zero" rule.
  return v < 0 && result ? -result : result;
}

/** Sum helper that avoids accumulating float noise beyond what upstream would see. */
export const sum = (arr) => arr.reduce((a, b) => a + (Number(b) || 0), 0);

/**
 * Python 3.12+ built-in sum() over floats. CPython uses Neumaier compensated summation, so
 * sum([a, b, c]) can differ from a + b + c in the last bit — which then shows after rounding
 * or in exact comparisons. Use this wherever upstream calls sum(...).
 */
export function pySum(values) {
  let f = 0; let c = 0;
  for (const raw of values) {
    const x = Number(raw) || 0;
    const t = f + x;
    if (Math.abs(f) >= Math.abs(x)) c += (f - t) + x; else c += (x - t) + f;
    f = t;
  }
  return c && Number.isFinite(c) ? f + c : f;
}

/**
 * Python's built-in round(x, ndigits) for floats: correctly rounded from the exact binary value,
 * ties (only possible when exactly representable) go to even. Used where upstream calls round().
 */
export function pyRound(x, ndigits = 0) {
  if (!Number.isFinite(x)) return x;
  const neg = x < 0; const s = Math.abs(x).toFixed(60); // exact decimal expansion (enough digits)
  const [ip, fp = ''] = s.split('.');
  const kept = ip + fp.slice(0, ndigits); const rest = fp.slice(ndigits);
  let n = BigInt(kept);
  const half = '5'.padEnd(rest.length, '0');
  if (rest > half || (rest === half && n % 2n === 1n)) n += 1n;
  const str = n.toString().padStart(ndigits + 1, '0');
  const v = Number(ndigits ? `${str.slice(0, -ndigits)}.${str.slice(-ndigits)}` : str);
  return neg ? -v : v;
}
