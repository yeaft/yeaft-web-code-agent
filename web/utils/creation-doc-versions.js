/**
 * Pure text helpers for Creation Document Versions:
 * - Fence-aware paragraph block splitting with exact raw UTF-16 offsets & 1-based line numbers
 * - Copy/insert/append/replace helpers that preserve CRLF/LF and never drop editor selections
 */

/**
 * Split raw Markdown/text into logical paragraph/section blocks while keeping
 * fenced code blocks intact, recording exact raw UTF-16 `[start, end]` offsets
 * and 1-based inclusive `[lineStart, lineEnd]` line numbers.
 *
 * @param {string} raw
 * @returns {Array<{ index: number, text: string, start: number, end: number, lineStart: number, lineEnd: number, isFence: boolean }>}
 */
export function splitVersionParagraphs(raw) {
  const src = String(raw ?? '');
  if (!src) return [];
  const lineTokens = src.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) || [];
  const blocks = [];
  let offset = 0;
  let blockStart = -1;
  let blockEnd = -1;
  let blockLineStart = 0;
  let blockLineEnd = 0;
  let blockHasFence = false;
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  const flush = () => {
    if (blockStart < 0 || blockEnd <= blockStart) {
      blockStart = -1;
      blockEnd = -1;
      blockHasFence = false;
      return;
    }
    // Trim trailing line terminator from the visible block span so excerpts stay clean.
    let end = blockEnd;
    while (end > blockStart && (src[end - 1] === '\n' || src[end - 1] === '\r')) {
      end -= 1;
    }
    const text = src.slice(blockStart, end);
    if (text.trim()) {
      blocks.push({
        index: blocks.length,
        text,
        start: blockStart,
        end,
        lineStart: blockLineStart,
        lineEnd: blockLineEnd,
        isFence: blockHasFence,
      });
    }
    blockStart = -1;
    blockEnd = -1;
    blockHasFence = false;
  };

  for (let i = 0; i < lineTokens.length; i += 1) {
    const token = lineTokens[i];
    const lineNum = i + 1;
    const stripped = token.replace(/\r\n|\r|\n$/, '');
    const fenceMatch = stripped.match(/^\s*(`{3,}|~{3,})/);

    if (!inFence && !stripped.trim()) {
      flush();
      offset += token.length;
      continue;
    }

    if (blockStart < 0) {
      blockStart = offset;
      blockLineStart = lineNum;
    }
    blockEnd = offset + token.length;
    blockLineEnd = lineNum;

    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
        blockHasFence = true;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen && stripped.trim().slice(marker.length).trim() === '') {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
      }
    }

    offset += token.length;
  }
  flush();
  return blocks;
}

/**
 * Detect preferred line terminator (`\r\n` vs `\n`) in `content`.
 * @param {string} content
 * @returns {'\r\n'|'\n'}
 */
export function detectLineEnding(content) {
  const src = String(content || '');
  const crlf = (src.match(/\r\n/g) || []).length;
  const lf = (src.match(/(?<!\r)\n/g) || []).length;
  return crlf > lf ? '\r\n' : '\n';
}

/**
 * Convert line endings of an excerpt to match the target document's line ending
 * only when appending/inserting into a CRLF document if requested; by default
 * preserves the exact selected text.
 *
 * @param {string} content
 * @param {string} excerpt
 * @param {{ mode: 'insert' | 'append' | 'replace', cursorStart?: number, cursorEnd?: number }} op
 * @returns {{ content: string, nextCursorStart: number, nextCursorEnd: number }}
 */
export function spliceExcerptIntoDocument(content, excerpt, { mode = 'append', cursorStart = 0, cursorEnd = 0 } = {}) {
  const src = String(content ?? '');
  const piece = String(excerpt ?? '');
  if (!piece) {
    return { content: src, nextCursorStart: cursorStart, nextCursorEnd: cursorEnd };
  }
  const eol = detectLineEnding(src);
  if (mode === 'insert') {
    // Insertion NEVER swallows an active selection: insert at the caret / end of selection.
    const at = Math.max(0, Math.min(src.length, Number.isInteger(cursorEnd) ? cursorEnd : src.length));
    const next = src.slice(0, at) + piece + src.slice(at);
    return { content: next, nextCursorStart: at, nextCursorEnd: at + piece.length };
  }
  if (mode === 'replace') {
    const start = Math.max(0, Math.min(src.length, Number.isInteger(cursorStart) ? cursorStart : 0));
    const end = Math.max(start, Math.min(src.length, Number.isInteger(cursorEnd) ? cursorEnd : start));
    const next = src.slice(0, start) + piece + src.slice(end);
    return { content: next, nextCursorStart: start, nextCursorEnd: start + piece.length };
  }
  // mode === 'append'
  if (!src) {
    return { content: piece, nextCursorStart: 0, nextCursorEnd: piece.length };
  }
  const trailingNewlines = src.endsWith(`${eol}${eol}`) || src.endsWith('\n\n')
    ? ''
    : (src.endsWith('\n') || src.endsWith('\r') ? eol : `${eol}${eol}`);
  const start = src.length + trailingNewlines.length;
  const next = src + trailingNewlines + piece;
  return { content: next, nextCursorStart: start, nextCursorEnd: start + piece.length };
}

import { sanitizeCreationHtml } from '../components/cosmos/creations/sanitize.js';

export const SOFT_REFERENCE_CHAR_WARNING = 5000;

/**
 * Compute 1-based inclusive line range for `[start, end]` inside `content`.
 * @param {string} content
 * @param {number} start
 * @param {number} end
 * @returns {{ lineStart?: number, lineEnd?: number }}
 */
export function versionLineRange(content, start, end) {
  const src = String(content || '');
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > src.length) {
    return { lineStart: undefined, lineEnd: undefined };
  }
  const lineStart = src.slice(0, start).split(/\r\n|\r|\n/).length;
  const lineEnd = src.slice(0, Math.max(start, end - 1)).split(/\r\n|\r|\n/).length;
  return { lineStart, lineEnd };
}

/**
 * Group a flat newest-first list of document versions into batch review entries
 * (preserving ordinal order A/B/C within each batch) and standalone versions.
 *
 * @param {Array<object>} versions
 * @returns {Array<{ kind: 'batch'|'single', key: string, batchId?: string, createdAt: string, mode?: string, prompt?: string, baseContentHash?: string|null, referenceMeta?: Array<object>, triggeredBy?: string, versions: Array<object> }>}
 */
export function groupVersionsIntoBatches(versions) {
  const list = Array.isArray(versions) ? versions.filter(Boolean) : [];
  const groups = [];
  const byBatch = new Map();

  for (const ver of list) {
    if (ver.batchId && ver.source === 'model') {
      const reviewBatchId = ver.reviewBatchId || ver.batchId;
      let group = byBatch.get(reviewBatchId);
      if (!group) {
        group = {
          kind: 'batch',
          key: `batch:${reviewBatchId}`,
          batchId: reviewBatchId,
          createdAt: ver.createdAt || '',
          mode: ver.mode || 'rewrite_doc',
          prompt: ver.prompt || '',
          baseContentHash: ver.baseContentHash ?? null,
          referenceMeta: Array.isArray(ver.referenceMeta) ? ver.referenceMeta : [],
          triggeredBy: ver.triggeredBy || 'ui',
          versions: [],
        };
        byBatch.set(reviewBatchId, group);
        groups.push(group);
      }
      group.versions.push(ver);
      if (ver.createdAt && (!group.createdAt || ver.createdAt > group.createdAt)) {
        group.createdAt = ver.createdAt;
      }
      if (!group.referenceMeta.length && Array.isArray(ver.referenceMeta) && ver.referenceMeta.length) {
        group.referenceMeta = ver.referenceMeta;
      }
    } else {
      groups.push({
        kind: 'single',
        key: `single:${ver.id}`,
        createdAt: ver.createdAt || '',
        mode: ver.mode || null,
        prompt: ver.prompt || '',
        baseContentHash: ver.baseContentHash ?? null,
        referenceMeta: Array.isArray(ver.referenceMeta) ? ver.referenceMeta : [],
        triggeredBy: ver.triggeredBy || 'ui',
        versions: [ver],
      });
    }
  }

  for (const g of groups) {
    if (g.kind === 'batch') {
      const bySlot = new Map();
      for (const version of g.versions) {
        const slot = version.ordinal ?? version.id;
        const selected = bySlot.get(slot);
        if (!selected || version.sourceVersionId === selected.id
          || (selected.sourceVersionId !== version.id && String(version.createdAt || '') > String(selected.createdAt || ''))) {
          bySlot.set(slot, version);
        }
      }
      g.versions = [...bySlot.values()];
      g.versions.sort((a, b) => {
        const oa = Number.isFinite(a?.ordinal) ? a.ordinal : 999;
        const ob = Number.isFinite(b?.ordinal) ? b.ordinal : 999;
        if (oa !== ob) return oa - ob;
        return String(a?.createdAt || '').localeCompare(String(b?.createdAt || ''));
      });
    }
  }
  return groups;
}

/**
 * Align paragraph blocks across multiple candidate versions by paragraph slot
 * index so reviewers can compare and cherry-pick row by row.
 *
 * @param {Array<{ id: string, letter: string, label: string, text: string }>} candidates
 * @returns {Array<{ rowIndex: number, cells: Array<{ versionId: string, letter: string, label: string, block: object|null }> }>}
 */
export function alignBatchParagraphs(candidates) {
  const list = Array.isArray(candidates) ? candidates : [];
  const splitList = list.map(c => ({
    ...c,
    blocks: splitVersionParagraphs(c?.text || ''),
  }));
  const maxRows = splitList.reduce((max, c) => Math.max(max, c.blocks.length), 0);
  const rows = [];
  for (let i = 0; i < maxRows; i += 1) {
    rows.push({
      rowIndex: i,
      cells: splitList.map(c => ({
        versionId: c.id,
        letter: c.letter,
        label: c.label,
        block: c.blocks[i] || null,
      })),
    });
  }
  return rows;
}

function stripInlineMarkdownForMatch(text) {
  return String(text || '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/(\*\*|__|\*|_|~~)/g, '')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Locate a reading-mode selection inside raw Markdown source. First tries exact
 * unique match; if inline formatting broke exact match, falls back to uniquely
 * matching the containing paragraph block(s).
 *
 * @param {string} rawContent
 * @param {string} selectedText
 * @returns {{ rawStart: number, rawEnd: number, exact: boolean, matchedText: string } | null}
 */
export function locateSelectionInRawMarkdown(rawContent, selectedText) {
  const raw = String(rawContent ?? '');
  const needle = String(selectedText ?? '').trim();
  if (!raw || !needle) return null;

  const first = raw.indexOf(needle);
  if (first >= 0 && raw.indexOf(needle, first + 1) < 0) {
    return { rawStart: first, rawEnd: first + needle.length, exact: true, matchedText: needle };
  }

  const normNeedle = stripInlineMarkdownForMatch(needle);
  if (!normNeedle || normNeedle.length < 4) return null;

  const blocks = splitVersionParagraphs(raw);
  const matchingBlocks = blocks.filter(b => stripInlineMarkdownForMatch(b.text).includes(normNeedle));
  if (matchingBlocks.length === 1) {
    const b = matchingBlocks[0];
    return { rawStart: b.start, rawEnd: b.end, exact: false, matchedText: b.text };
  }

  // Multi-paragraph selection: check if consecutive blocks together match
  if (blocks.length > 1) {
    const hits = [];
    for (let i = 0; i < blocks.length; i += 1) {
      let combined = '';
      for (let j = i; j < Math.min(blocks.length, i + 8); j += 1) {
        const piece = stripInlineMarkdownForMatch(blocks[j].text);
        combined = combined ? `${combined} ${piece}` : piece;
        if (combined.includes(normNeedle)) {
          hits.push({ rawStart: blocks[i].start, rawEnd: blocks[j].end });
          break;
        }
        if (combined.length > normNeedle.length + 1200) break;
      }
    }
    if (hits.length === 1) {
      const h = hits[0];
      return { rawStart: h.rawStart, rawEnd: h.rawEnd, exact: false, matchedText: raw.slice(h.rawStart, h.rawEnd) };
    }
  }
  return null;
}

/**
 * Compute total character count across selected project reference files,
 * temporary local attachments, and optional manual notes.
 */
export function computeReferenceChars({ refFileCharsMap = {}, selectedRefFiles = [], attachments = [], extraContext = '' } = {}) {
  let total = 0;
  for (const relPath of selectedRefFiles || []) {
    const n = Number(refFileCharsMap[relPath]);
    if (Number.isFinite(n) && n > 0) total += n;
  }
  for (const att of attachments || []) {
    if (typeof att?.content === 'string') total += att.content.length;
  }
  if (typeof extraContext === 'string' && extraContext.trim()) {
    total += extraContext.length;
  }
  return total;
}

function escapeHtmlBasic(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Safely render Markdown prose for candidate version reading (strips external
 * <img> tags so untrusted model outputs cannot trigger passive network fetches).
 */
export function renderSafeVersionMarkdown(text) {
  const raw = String(text ?? '');
  if (!raw.trim()) return '';
  let html = '';
  try {
    if (typeof marked !== 'undefined' && typeof marked.parse === 'function') {
      html = marked.parse(raw);
    } else {
      html = `<p>${escapeHtmlBasic(raw).replace(/\n{2,}/g, '</p><p>').replace(/\n/g, '<br>')}</p>`;
    }
  } catch {
    html = `<p>${escapeHtmlBasic(raw).replace(/\n/g, '<br>')}</p>`;
  }
  return sanitizeCreationHtml(html, { stripImages: true });
}

/**
 * Format elapsed milliseconds as `mm:ss` for live generation indicators.
 */
export function formatElapsedDuration(ms) {
  const secs = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}
