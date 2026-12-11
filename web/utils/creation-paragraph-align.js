/**
 * Content-based paragraph alignment for multi-model Creation candidates.
 *
 * Different models rewrite the same chapter with different paragraph counts,
 * so aligning by index drifts after the first split or merge. Each candidate
 * is aligned to an anchor (the stable candidate with the most paragraphs)
 * with a banded Needleman-Wunsch pass over IDF-weighted character bigrams.
 * Unmatched paragraphs join the neighbouring row they resemble most, so every
 * row reads as one story beat across all candidates.
 */
import { splitVersionParagraphs } from './creation-doc-versions.js';

// A pair scoring below this similarity only aligns when position is the
// sole evidence left (two gaps cost exactly the same as a zero-similarity pair).
const MATCH_FLOOR = 0.12;
const GAP_COST = 0.06;
// When wording shares nothing, a paragraph at the same relative position is
// the most likely counterpart (e.g. two different openings of a chapter).
const POSITION_WEIGHT = 0.03;
// Index alignment beyond this many paragraph pairs keeps the UI responsive.
const MAX_DP_CELLS = 2_500_000;

function normalizeForMatch(text) {
  return String(text || '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

function bigramsOf(text) {
  const compact = normalizeForMatch(text);
  const grams = new Set();
  if (compact.length === 1) grams.add(compact);
  for (let i = 0; i + 1 < compact.length; i += 1) grams.add(compact.slice(i, i + 2));
  return grams;
}

/** Build sorted integer bigram ids plus IDF weights shared by every candidate. */
function buildFeatures(blockLists) {
  const idByGram = new Map();
  const docFreq = [];
  const raw = blockLists.map(blocks => blocks.map((block) => {
    const ids = [];
    for (const gram of bigramsOf(block.text)) {
      let id = idByGram.get(gram);
      if (id === undefined) {
        id = docFreq.length;
        idByGram.set(gram, id);
        docFreq.push(0);
      }
      docFreq[id] += 1;
      ids.push(id);
    }
    return Int32Array.from(ids).sort();
  }));
  const blockCount = raw.reduce((sum, list) => sum + list.length, 0) || 1;
  const weight = new Float64Array(docFreq.length);
  for (let id = 0; id < docFreq.length; id += 1) weight[id] = Math.log(1 + blockCount / docFreq[id]);
  const features = raw.map(list => list.map((ids) => {
    let sum = 0;
    for (const id of ids) sum += weight[id];
    return { ids, sum };
  }));
  return { features, weight };
}

function similarity(a, b, weight) {
  if (!a?.sum || !b?.sum) return 0;
  const x = a.ids;
  const y = b.ids;
  let i = 0;
  let j = 0;
  let shared = 0;
  while (i < x.length && j < y.length) {
    if (x[i] === y[j]) {
      shared += weight[x[i]];
      i += 1;
      j += 1;
    } else if (x[i] < y[j]) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return (2 * shared) / (a.sum + b.sum);
}

/**
 * Align `other` paragraph features to `anchor`, returning the anchor row of
 * each `other` paragraph (monotone, every paragraph assigned).
 * @returns {Int32Array}
 */
function assignRows(anchor, other, weight) {
  const n = anchor.length;
  const m = other.length;
  const rows = new Int32Array(m).fill(-1);
  if (!m) return rows;
  if (!n) return rows.fill(0);
  if ((n + 1) * (m + 1) > MAX_DP_CELLS) {
    for (let j = 0; j < m; j += 1) rows[j] = Math.min(n - 1, Math.floor((j * n) / m));
    return rows;
  }
  const width = m + 1;
  const band = Math.max(8, Math.ceil(Math.max(n, m) * 0.35));
  const inBand = (i, j) => Math.abs(j - (i * m) / n) <= band;
  const score = new Float64Array((n + 1) * width).fill(Number.NEGATIVE_INFINITY);
  // 1 = diagonal (paired), 2 = anchor row without a partner, 3 = extra `other` paragraph
  const move = new Uint8Array((n + 1) * width);
  score[0] = 0;
  for (let i = 0; i <= n; i += 1) {
    for (let j = 0; j <= m; j += 1) {
      if ((i === 0 && j === 0) || !inBand(i, j)) continue;
      let best = Number.NEGATIVE_INFINITY;
      let step = 0;
      if (i > 0 && j > 0) {
        const prev = score[(i - 1) * width + (j - 1)];
        if (prev > Number.NEGATIVE_INFINITY) {
          const drift = Math.abs((i - 0.5) / n - (j - 0.5) / m);
          best = prev + similarity(anchor[i - 1], other[j - 1], weight) - MATCH_FLOOR
            + POSITION_WEIGHT * Math.max(0, 1 - drift * 4);
          step = 1;
        }
      }
      if (i > 0) {
        const prev = score[(i - 1) * width + j] - GAP_COST;
        if (prev > best) { best = prev; step = 2; }
      }
      if (j > 0) {
        const prev = score[i * width + (j - 1)] - GAP_COST;
        if (prev > best) { best = prev; step = 3; }
      }
      score[i * width + j] = best;
      move[i * width + j] = step;
    }
  }
  let i = n;
  let j = m;
  let paired = 0;
  while (i > 0 || j > 0) {
    const step = move[i * width + j];
    if (step === 1) {
      rows[j - 1] = i - 1;
      paired += 1;
      i -= 1;
      j -= 1;
    } else if (step === 2) {
      i -= 1;
    } else if (step === 3) {
      j -= 1;
    } else {
      break;
    }
  }
  if (!paired) {
    for (let k = 0; k < m; k += 1) rows[k] = Math.min(n - 1, Math.floor((k * n) / m));
    return rows;
  }

  // Attach each run of unpaired paragraphs to the neighbouring row(s) it
  // resembles most, keeping candidate order monotone.
  let start = 0;
  while (start < m) {
    if (rows[start] >= 0) { start += 1; continue; }
    let end = start;
    while (end < m && rows[end] < 0) end += 1;
    const prevRow = start > 0 ? rows[start - 1] : -1;
    const nextRow = end < m ? rows[end] : -1;
    if (prevRow < 0 || nextRow < 0) {
      const target = prevRow >= 0 ? prevRow : (nextRow >= 0 ? nextRow : 0);
      for (let k = start; k < end; k += 1) rows[k] = target;
    } else {
      // Choose split so [start, split) joins prevRow and [split, end) joins nextRow.
      let toPrev = 0;
      let toNext = 0;
      for (let k = start; k < end; k += 1) toNext += similarity(other[k], anchor[nextRow], weight);
      let bestSplit = start;
      let bestScore = toNext;
      for (let split = start + 1; split <= end; split += 1) {
        toPrev += similarity(other[split - 1], anchor[prevRow], weight);
        toNext -= similarity(other[split - 1], anchor[nextRow], weight);
        if (toPrev + toNext >= bestScore) {
          bestScore = toPrev + toNext;
          bestSplit = split;
        }
      }
      for (let k = start; k < end; k += 1) rows[k] = k < bestSplit ? prevRow : nextRow;
    }
    start = end;
  }
  return rows;
}

function mergeCellBlocks(text, blocks) {
  if (!blocks.length) return null;
  const first = blocks[0];
  const last = blocks[blocks.length - 1];
  return {
    text: text.slice(first.start, last.end),
    start: first.start,
    end: last.end,
    lineStart: first.lineStart,
    lineEnd: last.lineEnd,
    count: blocks.length,
  };
}

/**
 * Align candidate paragraphs into story-beat rows.
 *
 * @param {Array<{ id: string, letter?: string, label?: string, text: string, stable?: boolean }>} candidates
 *   `stable` marks finished candidates; the anchor prefers them so streaming
 *   output never reshuffles rows of completed versions.
 * @param {{ anchorId?: string }} [options]
 * @returns {Array<{ rowIndex: number, anchorId: string, cells: Array<{ versionId: string, letter: string, label: string, blocks: Array<object>, block: object|null }> }>}
 */
export function alignBatchParagraphs(candidates, { anchorId = '' } = {}) {
  const list = (Array.isArray(candidates) ? candidates : []).filter(Boolean);
  const texts = list.map(c => String(c?.text || ''));
  const blockLists = texts.map(text => splitVersionParagraphs(text));
  let anchorIdx = anchorId ? list.findIndex(c => c.id === anchorId) : -1;
  if (anchorIdx < 0 || !blockLists[anchorIdx]?.length) {
    const pickFrom = list.some((c, idx) => c.stable !== false && blockLists[idx].length)
      ? (idx => list[idx].stable !== false)
      : (() => true);
    anchorIdx = -1;
    for (let idx = 0; idx < list.length; idx += 1) {
      if (!pickFrom(idx)) continue;
      if (anchorIdx < 0 || blockLists[idx].length > blockLists[anchorIdx].length) anchorIdx = idx;
    }
  }
  const anchorBlocks = anchorIdx >= 0 ? blockLists[anchorIdx] : [];
  if (!anchorBlocks.length) return [];

  const { features, weight } = buildFeatures(blockLists);
  const assigned = list.map((_, idx) => (
    idx === anchorIdx
      ? Int32Array.from(anchorBlocks.map((__, row) => row))
      : assignRows(features[anchorIdx], features[idx], weight)
  ));

  const rows = anchorBlocks.map((_, rowIndex) => ({
    rowIndex,
    anchorId: list[anchorIdx].id,
    cells: list.map(c => ({ versionId: c.id, letter: c.letter || '', label: c.label || '', blocks: [], block: null })),
  }));
  for (let idx = 0; idx < list.length; idx += 1) {
    const rowsOf = assigned[idx];
    blockLists[idx].forEach((block, b) => {
      const row = rows[rowsOf[b]];
      if (row) row.cells[idx].blocks.push(block);
    });
  }
  for (const row of rows) {
    row.cells.forEach((cell, idx) => { cell.block = mergeCellBlocks(texts[idx], cell.blocks); });
  }
  return rows;
}
