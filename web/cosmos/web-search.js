/**
 * Cosmic Web Search Helpers — Client-side query validation (mirroring server
 * `parseSearchQuery`) and NFKC + case-insensitive highlight span mapping.
 */

export const COSMIC_WEB_SEARCH_MAX_LENGTH = 200;
export const COSMIC_WEB_SEARCH_MAX_TERMS = 12;

function normalizeFold(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase();
}

/**
 * Mirrors server `parseSearchQuery` exactly:
 * - Omitted / blank -> `{ active: false, valid: true, errorCode: null, terms: [], fullLower: '' }`
 * - > 200 chars -> `errorCode: 'too_long'`
 * - Unclosed quote / empty quoted phrase `""` or `"   "` -> `errorCode: 'invalid_syntax'`
 * - > 12 unique terms -> `errorCode: 'too_many_terms'`
 */
export function parseCosmicWebSearchQuery(raw) {
  if (raw === undefined || raw === null) {
    return { active: false, valid: true, errorCode: null, terms: [], fullLower: '' };
  }
  if (typeof raw !== 'string') {
    return { active: true, valid: false, errorCode: 'invalid_syntax', terms: [], fullLower: '' };
  }
  const clean = raw.trim();
  if (!clean) {
    return { active: false, valid: true, errorCode: null, terms: [], fullLower: '' };
  }
  if (clean.length > COSMIC_WEB_SEARCH_MAX_LENGTH) {
    return { active: true, valid: false, errorCode: 'too_long', terms: [], fullLower: '' };
  }

  const terms = [];
  const seen = new Set();
  let i = 0;
  const n = clean.length;
  while (i < n) {
    while (i < n && /\s/.test(clean[i])) i += 1;
    if (i >= n) break;
    if (clean[i] === '"') {
      const end = clean.indexOf('"', i + 1);
      if (end < 0) {
        return { active: true, valid: false, errorCode: 'invalid_syntax', terms: [], fullLower: '' };
      }
      const phrase = normalizeFold(clean.slice(i + 1, end).trim());
      if (!phrase) {
        return { active: true, valid: false, errorCode: 'invalid_syntax', terms: [], fullLower: '' };
      }
      if (!seen.has(phrase)) {
        seen.add(phrase);
        terms.push(phrase);
        if (terms.length > COSMIC_WEB_SEARCH_MAX_TERMS) {
          return { active: true, valid: false, errorCode: 'too_many_terms', terms: [], fullLower: '' };
        }
      }
      i = end + 1;
    } else {
      let end = i;
      while (end < n && !/\s/.test(clean[end]) && clean[end] !== '"') end += 1;
      const word = normalizeFold(clean.slice(i, end).trim());
      if (word && !seen.has(word)) {
        seen.add(word);
        terms.push(word);
        if (terms.length > COSMIC_WEB_SEARCH_MAX_TERMS) {
          return { active: true, valid: false, errorCode: 'too_many_terms', terms: [], fullLower: '' };
        }
      }
      i = end;
    }
  }
  if (!terms.length) {
    return { active: true, valid: false, errorCode: 'invalid_syntax', terms: [], fullLower: '' };
  }
  return {
    active: true,
    valid: true,
    errorCode: null,
    terms,
    fullLower: normalizeFold(clean.replace(/"/g, '').trim()),
  };
}

/**
 * Splits `text` into `{ text, hit }` segments using NFKC + lowercase equivalence
 * so full-width ASCII (`ＡＩ`), composed/decomposed accents (`e\u0301` vs `é`),
 * and ligatures highlight identically to server search matches while preserving
 * the exact original escaped characters.
 */
export function splitNfkcHighlightSegments(text, normalizedTerms) {
  const str = String(text ?? '');
  if (!str || !Array.isArray(normalizedTerms) || !normalizedTerms.length) {
    return [{ text: str, hit: false }];
  }

  // Group base code points with trailing combining marks so NFKC decomposition/composition
  // maps cleanly back to original UTF-16 slices.
  const normChars = [];
  const origStarts = [];
  const origEnds = [];
  let idx = 0;
  while (idx < str.length) {
    const start = idx;
    const cp = str.codePointAt(idx);
    idx += cp > 0xffff ? 2 : 1;
    while (idx < str.length) {
      const nextCp = str.codePointAt(idx);
      const nextChar = String.fromCodePoint(nextCp);
      if (!/^\p{M}$/u.test(nextChar)) break;
      idx += nextCp > 0xffff ? 2 : 1;
    }
    const cluster = str.slice(start, idx);
    const folded = cluster.normalize('NFKC').toLowerCase();
    for (let k = 0; k < folded.length; k += 1) {
      normChars.push(folded[k]);
      origStarts.push(start);
      origEnds.push(idx);
    }
  }

  const foldedStr = normChars.join('');
  if (!foldedStr) return [{ text: str, hit: false }];

  const sortedTerms = normalizedTerms
    .map((t) => normalizeFold(t))
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  if (!sortedTerms.length) return [{ text: str, hit: false }];

  const intervals = [];
  for (const term of sortedTerms) {
    let from = 0;
    while (from <= foldedStr.length - term.length) {
      const hitIdx = foldedStr.indexOf(term, from);
      if (hitIdx < 0) break;
      const endNormIdx = hitIdx + term.length - 1;
      intervals.push([origStarts[hitIdx], origEnds[endNormIdx]]);
      from = hitIdx + term.length;
    }
  }
  if (!intervals.length) return [{ text: str, hit: false }];

  intervals.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [];
  for (const [s, e] of intervals) {
    if (!merged.length || s > merged[merged.length - 1][1]) {
      merged.push([s, e]);
    } else if (e > merged[merged.length - 1][1]) {
      merged[merged.length - 1][1] = e;
    }
  }

  const segments = [];
  let cursor = 0;
  for (const [s, e] of merged) {
    if (s > cursor) segments.push({ text: str.slice(cursor, s), hit: false });
    if (e > s) segments.push({ text: str.slice(s, e), hit: true });
    cursor = e;
  }
  if (cursor < str.length) segments.push({ text: str.slice(cursor), hit: false });
  return segments.length ? segments : [{ text: str, hit: false }];
}
