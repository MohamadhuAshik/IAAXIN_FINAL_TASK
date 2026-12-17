/**
 * Port of the RapidFuzz scorers india-compliance uses for bill-number matching
 * (rapidfuzz/fuzz_py.py + distance/Indel_py.py, MIT, (c) Max Bachmann):
 * ratio, partial_ratio, token_sort_ratio, token_set_ratio, token_ratio, partial_token_ratio, WRatio,
 * and process.extractOne(query, [choice]) with its defaults (scorer WRatio, no processor).
 *
 * Score cutoffs are omitted: in WRatio they only turn already-losing scores into 0, so the
 * returned maximum is unchanged. Verified against the C++ RapidFuzz upstream runs on
 * (test/fuzz.test.js).
 */
const chars = (s) => Array.from(s);

/** Longest common subsequence length (bill numbers are short; plain DP is fine) */
function lcs(a, b) {
  if (!a.length || !b.length) return 0;
  let prev = new Array(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    const cur = new Array(b.length + 1).fill(0);
    for (let j = 1; j <= b.length; j++) cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]);
    prev = cur;
  }
  return prev[b.length];
}

/** Indel normalized similarity in 0..1 */
function indelNormSim(a, b) {
  const max = a.length + b.length;
  const dist = max - 2 * lcs(a, b);
  const normDist = max ? dist / max : 0;
  return 1.0 - normDist;
}
const indelDistance = (a, b) => a.length + b.length - 2 * lcs(a, b);
const normDistance = (dist, lensum) => (lensum ? 100 - (100 * dist) / lensum : 100);

export const ratio = (s1, s2) => indelNormSim(chars(s1), chars(s2)) * 100;

function partialRatioImpl(s1, s2) {
  const set1 = new Set(s1); const len1 = s1.length; const len2 = s2.length;
  let best = 0;
  const consider = (sub) => {
    const r = indelNormSim(s1, sub);
    if (r > best) { best = r; if (best === 1) return true; }
    return false;
  };
  for (let i = 1; i < len1; i++) { if (set1.has(s2[i - 1]) && consider(s2.slice(0, i))) return 100; }
  for (let i = 0; i < len2 - len1; i++) { if (set1.has(s2[i + len1 - 1]) && consider(s2.slice(i, i + len1))) return 100; }
  for (let i = Math.max(0, len2 - len1); i < len2; i++) { if (set1.has(s2[i]) && consider(s2.slice(i))) return 100; }
  return best * 100;
}

export function partialRatio(a, b) {
  const s1 = chars(a); const s2 = chars(b);
  if (!s1.length && !s2.length) return 100.0;
  const [shorter, longer] = s1.length <= s2.length ? [s1, s2] : [s2, s1];
  let score = partialRatioImpl(shorter, longer);
  if (score !== 100 && s1.length === s2.length) score = Math.max(score, partialRatioImpl(longer, shorter));
  return score;
}

const split = (s) => s.split(/\s+/).filter(Boolean);
const joinSorted = (tokens) => [...tokens].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0)).join(' ');

export const tokenSortRatio = (s1, s2) => ratio(joinSorted(split(s1)), joinSorted(split(s2)));

export function tokenSetRatio(s1, s2) {
  const a = new Set(split(s1)); const b = new Set(split(s2));
  if (!a.size || !b.size) return 0;
  const inter = [...a].filter((t) => b.has(t));
  const diffAB = [...a].filter((t) => !b.has(t)); const diffBA = [...b].filter((t) => !a.has(t));
  if (inter.length && (!diffAB.length || !diffBA.length)) return 100;
  const ab = joinSorted(diffAB); const ba = joinSorted(diffBA);
  const abLen = chars(ab).length; const baLen = chars(ba).length;
  const sectLen = chars(inter.join(' ')).length;
  const sep = sectLen !== 0 ? 1 : 0;
  const sectAbLen = sectLen + sep + abLen; const sectBaLen = sectLen + sep + baLen;
  const result = normDistance(indelDistance(chars(ab), chars(ba)), sectAbLen + sectBaLen);
  if (!sectLen) return result;
  const sectAbRatio = normDistance(sep + abLen, sectLen + sectAbLen);
  const sectBaRatio = normDistance(sep + baLen, sectLen + sectBaLen);
  return Math.max(result, sectAbRatio, sectBaRatio);
}

export const tokenRatio = (s1, s2) => Math.max(tokenSetRatio(s1, s2), tokenSortRatio(s1, s2));

export function partialTokenRatio(s1, s2) {
  const ta = split(s1); const tb = split(s2);
  const a = new Set(ta); const b = new Set(tb);
  if ([...a].some((t) => b.has(t))) return 100;
  const diffAB = [...a].filter((t) => !b.has(t)); const diffBA = [...b].filter((t) => !a.has(t));
  const result = partialRatio(joinSorted(ta), joinSorted(tb));
  if (ta.length === diffAB.length && tb.length === diffBA.length) return result;
  return Math.max(result, partialRatio(joinSorted(diffAB), joinSorted(diffBA)));
}

export function WRatio(s1, s2) {
  if (!s1 || !s2) return 0;
  const UNBASE = 0.95;
  const l1 = chars(s1).length; const l2 = chars(s2).length;
  const lenRatio = l1 > l2 ? l1 / l2 : l2 / l1;
  let end = ratio(s1, s2);
  if (lenRatio < 1.5) return Math.max(end, tokenRatio(s1, s2) * UNBASE);
  const PARTIAL = lenRatio <= 8.0 ? 0.9 : 0.6;
  end = Math.max(end, partialRatio(s1, s2) * PARTIAL);
  return Math.max(end, partialTokenRatio(s1, s2) * UNBASE * PARTIAL);
}
