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

function isHangulL(cp) {
  return cp >= 0x1100 && cp <= 0x1112;
}

function isHangulV(cp) {
  return cp >= 0x1161 && cp <= 0x1175;
}

function isHangulT(cp) {
  return cp >= 0x11a8 && cp <= 0x11c2;
}

function isHangulLV(cp) {
  return cp >= 0xac00 && cp <= 0xd7a3 && ((cp - 0xac00) % 28 === 0);
}

function isCombiningMark(cp) {
  return /^\p{M}$/u.test(String.fromCodePoint(cp));
}

/**
 * Splits `text` into `{ text, hit }` segments using whole-string NFKC + lowercase
 * equivalence (matching server `lower()`), so full-width ASCII (`ＡＩ`),
 * Greek final sigma (`ΛΟΓΟΣ` -> `λογος`), composed/decomposed Hangul syllables
 * (`가\u11A8`, `\u1100\u1161\u1102\u1161`), accents (`e\u0301` vs `é`), and ligatures
 * highlight identically to server matches while preserving exact original characters.
 */
export function splitNfkcHighlightSegments(text, normalizedTerms) {
  const str = String(text ?? '');
  if (!str || !Array.isArray(normalizedTerms) || !normalizedTerms.length) {
    return [{ text: str, hit: false }];
  }

  // Step 1: Group exact canonical-composition syllables (UAX #15 Hangul L+V(+T),
  // precomposed LV+T, and base + trailing combining marks) so each syllable has its
  // own exact UTF-16 span and per-cluster NFKC concatenation equals whole-string NFKC.
  const nfkcParts = [];
  const nfkcOrigStarts = [];
  const nfkcOrigEnds = [];
  let idx = 0;
  while (idx < str.length) {
    const start = idx;
    const cp = str.codePointAt(idx);
    idx += cp > 0xffff ? 2 : 1;
    if (isHangulL(cp) && idx < str.length) {
      const nextCp = str.codePointAt(idx);
      if (isHangulV(nextCp)) {
        idx += 1;
        if (idx < str.length && isHangulT(str.codePointAt(idx))) {
          idx += 1;
        }
      }
    } else if (isHangulLV(cp) && idx < str.length) {
      if (isHangulT(str.codePointAt(idx))) {
        idx += 1;
      }
    }
    while (idx < str.length) {
      const nextCp = str.codePointAt(idx);
      if (!isCombiningMark(nextCp)) break;
      idx += nextCp > 0xffff ? 2 : 1;
    }
    const cluster = str.slice(start, idx);
    const nfkc = cluster.normalize('NFKC');
    for (let k = 0; k < nfkc.length; k += 1) {
      nfkcParts.push(nfkc[k]);
      nfkcOrigStarts.push(start);
      nfkcOrigEnds.push(idx);
    }
  }

  const nfkcStr = nfkcParts.join('');
  // Step 2: Fold the ENTIRE normalized string at once so context-sensitive rules
  // like Greek final sigma (`ΟΣ` -> `ος`) match server `lower()` exactly.
  const fullFolded = str.normalize('NFKC').toLowerCase();
  if (!fullFolded) return [{ text: str, hit: false }];

  // Step 3: Map each UTF-16 code unit of `fullFolded` back to original `[start, end)`.
  const origStarts = [];
  const origEnds = [];
  if (nfkcStr === str.normalize('NFKC')) {
    let nIdx = 0;
    while (nIdx < nfkcStr.length) {
      const cp = nfkcStr.codePointAt(nIdx);
      const width = cp > 0xffff ? 2 : 1;
      const ch = nfkcStr.slice(nIdx, nIdx + width);
      const foldedLen = ch === '\u03a3' ? 1 : ch.toLowerCase().length;
      const oStart = nfkcOrigStarts[nIdx];
      const oEnd = nfkcOrigEnds[nIdx + width - 1];
      for (let k = 0; k < foldedLen; k += 1) {
        origStarts.push(oStart);
        origEnds.push(oEnd);
      }
      nIdx += width;
    }
  }
  const hasExactMap = origStarts.length === fullFolded.length;

  const sortedTerms = normalizedTerms
    .map((t) => normalizeFold(t))
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  if (!sortedTerms.length) return [{ text: str, hit: false }];

  const intervals = [];
  for (const term of sortedTerms) {
    let from = 0;
    while (from <= fullFolded.length - term.length) {
      const hitIdx = fullFolded.indexOf(term, from);
      if (hitIdx < 0) break;
      const endFoldIdx = hitIdx + term.length - 1;
      if (hasExactMap) {
        intervals.push([origStarts[hitIdx], origEnds[endFoldIdx]]);
      } else {
        const s = Math.max(0, Math.min(str.length - 1, Math.floor((hitIdx / fullFolded.length) * str.length)));
        const e = Math.max(s + 1, Math.min(str.length, Math.ceil(((endFoldIdx + 1) / fullFolded.length) * str.length)));
        intervals.push([s, e]);
      }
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
