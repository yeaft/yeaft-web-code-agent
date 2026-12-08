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
