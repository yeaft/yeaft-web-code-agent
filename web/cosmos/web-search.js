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

function endsWithHangulLV(nfkd) {
  if (!nfkd || nfkd.length < 2) return false;
  return isHangulL(nfkd.charCodeAt(nfkd.length - 2)) && isHangulV(nfkd.charCodeAt(nfkd.length - 1));
}

function firstCodePoint(s) {
  return s ? s.codePointAt(0) : -1;
}

function lastCodePoint(s) {
  if (!s) return -1;
  const len = s.length;
  if (len >= 2) {
    const lo = s.charCodeAt(len - 1);
    const hi = s.charCodeAt(len - 2);
    if (lo >= 0xdc00 && lo <= 0xdfff && hi >= 0xd800 && hi <= 0xdbff) {
      return s.codePointAt(len - 2);
    }
  }
  return s.charCodeAt(len - 1);
}

/**
 * Splits `text` into `{ text, hit }` segments using whole-string NFKC + lowercase
 * equivalence (matching server `lower()`), so full-width ASCII (`ＡＩ`),
 * Greek final sigma (`ΛΟΓΟΣ` -> `λογος`), composed/decomposed & compatibility Hangul
 * (`가\u11A8 ﬃ ㄱㅏ`, `\u1100\u1161\u1102\u1161`), accents (`e\u0301` vs `é`), and ligatures
 * highlight identically to server matches while preserving exact original characters.
 */
export function splitNfkcHighlightSegments(text, normalizedTerms) {
  const str = String(text ?? '');
  if (!str || !Array.isArray(normalizedTerms) || !normalizedTerms.length) {
    return [{ text: str, hit: false }];
  }

  // Step 1: Decompose each code point via NFKD first so both canonical Jamo and
  // Hangul Compatibility Jamo (`ㄱㅏ` -> `\u1100` + `\u1161`) as well as `가\u11A8`
  // (`\u1100\u1161` + `\u11A8`) group into exact UAX #15 canonical-composition spans.
  const units = [];
  for (let i = 0; i < str.length;) {
    const cp = str.codePointAt(i);
    const width = cp > 0xffff ? 2 : 1;
    const raw = str.slice(i, i + width);
    units.push({ start: i, end: i + width, nfkd: raw.normalize('NFKD') });
    i += width;
  }

  const nfkcParts = [];
  const nfkcOrigStarts = [];
  const nfkcOrigEnds = [];
  let uIdx = 0;
  while (uIdx < units.length) {
    const start = units[uIdx].start;
    let end = units[uIdx].end;
    let tailCp = lastCodePoint(units[uIdx].nfkd);
    uIdx += 1;

    // Group L + V (+ optional T) across both canonical and NFKD-decomposed compatibility Jamo.
    if (isHangulL(tailCp) && uIdx < units.length && isHangulV(firstCodePoint(units[uIdx].nfkd))) {
      end = units[uIdx].end;
      tailCp = lastCodePoint(units[uIdx].nfkd);
      uIdx += 1;
      if (isHangulV(tailCp) && uIdx < units.length && isHangulT(firstCodePoint(units[uIdx].nfkd))) {
        end = units[uIdx].end;
        tailCp = lastCodePoint(units[uIdx].nfkd);
        uIdx += 1;
      }
    } else if (endsWithHangulLV(units[uIdx - 1].nfkd) && uIdx < units.length && isHangulT(firstCodePoint(units[uIdx].nfkd))) {
      // Precomposed LV (`가` -> NFKD `L + V`) followed by canonical or compatibility T (`\u11A8` / `ㄱ`).
      end = units[uIdx].end;
      uIdx += 1;
    }

    // Attach any trailing combining marks (raw or compatibility-decomposed).
    while (uIdx < units.length) {
      const nextFirst = firstCodePoint(units[uIdx].nfkd);
      if (nextFirst < 0 || !isCombiningMark(nextFirst)) break;
      end = units[uIdx].end;
      uIdx += 1;
    }

    const cluster = str.slice(start, end);
    const nfkc = cluster.normalize('NFKC');
    for (let k = 0; k < nfkc.length; k += 1) {
      nfkcParts.push(nfkc[k]);
      nfkcOrigStarts.push(start);
      nfkcOrigEnds.push(end);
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
