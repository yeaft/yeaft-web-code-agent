import { canonicalizeCreationUrl, isSafeCreationUrl, isSafeSameOriginPreviewUrl, sanitizeCreationHtml } from '../cosmos/creations/sanitize.js';
import { openImagePreview } from '../../utils/imagePreview.js';
import { getLocale } from '../../utils/i18n.js';
import InlineActions from './InlineActions.js';
import InlineDesk from './InlineDesk.js';
import { useInlineCanvas } from './inline-canvas.js';
import { comparisonReferences, PAIR_INLINE_BYTES, PAIR_QUOTE_LIMIT, pairBytes, pairSource, pairText, stagePairQuote } from './canvas-pair-ai.js';
import { hintedChange } from '../../utils/inline-ranges.js';
import { readCreationResume, writeCreationResume } from '../../utils/creation-resume.js';
import {
  addCanvasContextRef, addVersionExcerptRef, getCanvasContextRefs, removeCanvasContextRef, stageCanvasSelection,
  retainCanvasSelection, isCanvasSelectionRef, MAX_CANVAS_REFS, MAX_RETAINED_SELECTIONS, formatTimestampLabel,
} from '../../utils/canvas-context.js';
import { workbenchRouteKey } from '../../utils/workbench-route.js';
import {
  DOC_WORKFLOW_STATUSES,
  STUDY_ASSISTANT_ACTIONS,
  buildStudyActionPrompt,
} from '../../utils/creation-categories.js';
import {
  groupVersionsIntoBatches,
  locateSelectionInRawMarkdown,
  spliceExcerptIntoDocument,
} from '../../utils/creation-doc-versions.js';
import { fusionStateIsEmpty, loadFusionDraft } from '../../utils/creation-fusion.js';
import { useCreationsStore } from '../../stores/creations.js';
import { useCreationDocVersionsStore, supportsCreationDocVersions, isRetryableDocVersion } from '../../stores/creation-doc-versions.js';
import { useChatStore } from '../../stores/chat.js';
import SvgPreview from '../files/SvgPreview.js';
import CanvasInlineEditPopover from './CanvasInlineEditPopover.js';
import CanvasReadingQaPopover, { isAgentAiCapable } from './CanvasReadingQaPopover.js';
import CanvasReviewPanel from './CanvasReviewPanel.js';
import PaneResizeHandle, { paneSplitStyle } from '../PaneResizeHandle.js';
import NavigationIcon from '../NavigationIcon.js';
import CanvasVersionsPanel from './CanvasVersionsPanel.js';
import CanvasVersionCompareStage from './CanvasVersionCompareStage.js';

const DOC_EXTS = new Set(['.md', '.markdown', '.mdx', '.txt']);
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp', '.avif']);
const VIDEO_EXTS = new Set(['.mp4', '.webm', '.mov', '.m4v', '.ogg', '.ogv']);
const MARKDOWN_EXTS = new Set(['.md', '.markdown', '.mdx']);
const FALLBACK_DOC_STATUSES = ['draft', 'review', 'final'];
const stackSplit = { minSize: 144, minRemaining: 184, defaultSize: 260 };

function getExtension(fileOrName) {
  const raw = typeof fileOrName === 'string'
    ? fileOrName
    : (fileOrName?.name || fileOrName?.path || '');
  const trimmed = String(raw || '').trim();
  const slash = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  const base = slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return '';
  return base.slice(dot).toLowerCase();
}

/**
 * Determine whether a file is supported by FileCanvasView.
 *
 * @param {string|{name?:string,path?:string}} fileOrName
 * @returns {'doc'|'image'|'video'|null}
 */
export function isCanvasSupportedFile(fileOrName) {
  const ext = getExtension(fileOrName);
  if (!ext) return null;
  if (DOC_EXTS.has(ext)) return 'doc';
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (VIDEO_EXTS.has(ext)) return 'video';
  return null;
}

export function isBinaryDocument(file) {
  return isCanvasSupportedFile(file) === 'doc'
    && (file.isBinary === true || file.fileType === 'binary' || typeof file.content !== 'string');
}

export function binaryDraftWarning() {
  return getLocale() === 'zh-CN'
    ? '磁盘上的文件已变为二进制文件，无法在此覆盖。你的文本草稿已保留。'
    : 'The file on disk is now binary and cannot be overwritten here. Your draft text is preserved.';
}

function basenameOf(filePath) {
  const raw = String(filePath || '').trim();
  if (!raw) return '';
  const parts = raw.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || raw;
}

/**
 * Resolve a workspace-relative Markdown href/src against `baseFilePath`'s directory.
 * Returns `null` for external/scheme URLs (`http:`, `https:`, `mailto:`, `tel:`,
 * `data:`, `blob:`, `javascript:`, `//`, `#` fragments, absolute `/...`, or empty).
 *
 * @param {string} baseFilePath
 * @param {string} rawHref
 * @returns {string|null}
 */
export function resolveWorkspaceRelativePath(baseFilePath, rawHref) {
  const ref = canonicalizeCreationUrl(rawHref);
  const cleanRef = ref.split(/[?#]/)[0];
  const isRelative = value => value && !value.startsWith('/')
    && !/^[a-z][a-z0-9+.-]*:/i.test(value.replace(/\s+/g, ''));
  if (!isRelative(cleanRef)) return null;

  let decodedRef;
  try {
    // Decode the original path, not the slash-normalized validation form.
    decodedRef = decodeURIComponent(rawHref.trim().split(/[?#]/)[0]);
  } catch {
    return null;
  }
  const canonicalRef = canonicalizeCreationUrl(decodedRef);
  if (!isRelative(canonicalRef)) return null;

  const baseStr = typeof baseFilePath === 'string' ? baseFilePath.trim() : '';
  const drive = /^[A-Za-z]:[\\/]/.test(baseStr);
  const unc = /^(\\\\|\/\/)[^\\/]/.test(baseStr);
  const relativePath = drive || unc ? canonicalRef : decodedRef.trim();
  const baseParts = (drive || unc ? baseStr.replace(/\\/g, '/') : baseStr).split('/').filter(Boolean);
  let root = baseStr.startsWith('/') ? '/' : '';
  if (unc) {
    const [host, share] = baseParts.splice(0, 2);
    if (!host || !share || [host, share].some(part => part === '.' || part === '..')) return null;
    root = `//${host}/${share}/`;
  } else if (drive) {
    root = `${baseParts.shift()}/`;
  }
  baseParts.pop(); // Resolve from the directory containing the Markdown file.

  const resolvedParts = [];
  for (const seg of [...baseParts, ...relativePath.split('/')]) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (resolvedParts.length > 0) {
        resolvedParts.pop();
      } else if (!root) {
        return null;
      }
    } else {
      resolvedParts.push(seg);
    }
  }

  return resolvedParts.length ? root + resolvedParts.join('/') : null;
}

function isSafeMarkdownTarget(rawUrl, options) {
  if (!isSafeCreationUrl(rawUrl, options)) return false;
  // The workspace resolver decodes paths. Reject targets that would become
  // network paths or acquire an unsafe scheme during that same decode.
  try {
    return isSafeCreationUrl(decodeURIComponent(rawUrl.split(/[?#]/)[0] || rawUrl), options);
  } catch {
    return false;
  }
}

function rewriteRelativeMarkdownNodes(cleanHtml, baseFilePath, resolveMediaUrl, inert = false) {
  if (!cleanHtml || typeof DOMParser === 'undefined') return cleanHtml;
  const template = inert ? document.createElement('template') : null;
  if (template) template.innerHTML = cleanHtml;
  const doc = template?.content.ownerDocument || new DOMParser().parseFromString(cleanHtml, 'text/html');
  const body = template?.content || doc?.body;
  if (!body) return cleanHtml;

  for (const img of body.querySelectorAll('img')) {
    const rawSrc = img.getAttribute('src') || '';
    if (!isSafeMarkdownTarget(rawSrc)) {
      img.removeAttribute('src');
      continue;
    }
    const resolved = resolveWorkspaceRelativePath(baseFilePath, rawSrc);
    if (!resolved) continue;
    const previewUrl = typeof resolveMediaUrl === 'function' ? (resolveMediaUrl(resolved) || '') : '';
    if (getExtension(resolved) !== '.svg' && isSafeSameOriginPreviewUrl(previewUrl)) {
      img.setAttribute('src', previewUrl);
      img.setAttribute('data-workspace-src', resolved);
      img.setAttribute('loading', 'lazy');
    } else {
      const btn = doc.createElement('button');
      btn.setAttribute('type', 'button');
      btn.setAttribute('class', 'canvas-rel-media-link canvas-rel-img-pending');
      btn.setAttribute('data-workspace-href', resolved);
      btn.setAttribute('data-workspace-src', resolved);
      const label = (img.getAttribute('alt') || '').trim() || basenameOf(resolved);
      btn.textContent = label;
      img.replaceWith(btn);
    }
  }

  for (const link of body.querySelectorAll('a')) {
    const rawHref = link.getAttribute('href') || '';
    if (!isSafeMarkdownTarget(rawHref, { allowMailto: true })) {
      link.removeAttribute('href');
      continue;
    }
    const resolved = resolveWorkspaceRelativePath(baseFilePath, rawHref);
    if (!resolved) continue;
    link.setAttribute('data-workspace-href', resolved);
    link.setAttribute('href', '#');
    link.removeAttribute('target');
    link.removeAttribute('rel');
  }

  for (const table of body.querySelectorAll('table')) {
    if (table.parentElement?.classList?.contains('table-scroll-wrapper')) continue;
    const wrapper = doc.createElement('div');
    wrapper.setAttribute('class', 'table-scroll-wrapper');
    table.replaceWith(wrapper);
    wrapper.appendChild(table);
  }

  return template ? template.innerHTML : body.innerHTML;
}

function escapeHtml(text) {
  return String(text ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    '\'': '&#39;',
  })[ch]);
}

function countWords(text) {
  const src = String(text || '').trim();
  if (!src) return 0;
  const cjkMatches = src.match(/[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/g);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const nonCjk = src
    .replace(/[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/g, ' ')
    .trim();
  const latinCount = nonCjk ? nonCjk.split(/\s+/).filter(Boolean).length : 0;
  return cjkCount + latinCount;
}

function extractHeadings(markdown) {
  const lines = String(markdown || '').split(/\r?\n/);
  const headings = [];
  let inFence = false;
  let fenceChar = '';

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      const ch = fenceMatch[1][0];
      if (!inFence) {
        inFence = true;
        fenceChar = ch;
      } else if (ch === fenceChar) {
        inFence = false;
        fenceChar = '';
      }
      continue;
    }
    if (inFence) continue;
    const match = line.match(/^(#{1,4})\s+(.+?)\s*#*\s*$/);
    if (match) {
      const text = match[2]
        .replace(/`([^`]+)`/g, '$1')
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
        .replace(/[*_~]+/g, '')
        .trim();
      if (text) {
        headings.push({
          index: headings.length,
          level: match[1].length,
          text,
          line: i + 1,
        });
      }
    }
  }
  return headings;
}

/**
 * Map a DOM `<textarea>` LF-normalized character offset back to the exact
 * character index in a raw string that may contain CRLF (`\r\n`) or CR (`\r`).
 *
 * @param {string} rawContent
 * @param {number} normOffset
 * @returns {number}
 */
export function normalizedOffsetToRawOffset(rawContent, normOffset) {
  const raw = String(rawContent ?? '');
  const target = Math.max(0, Number.isFinite(normOffset) ? Math.floor(normOffset) : 0);
  let rawIdx = 0;
  let normIdx = 0;
  while (rawIdx < raw.length && normIdx < target) {
    if (raw[rawIdx] === '\r') {
      rawIdx += raw[rawIdx + 1] === '\n' ? 2 : 1;
    } else {
      rawIdx += 1;
    }
    normIdx += 1;
  }
  return rawIdx;
}

// Textareas expose LF offsets. Splice only the changed span back into the raw
// document so typing elsewhere cannot rewrite existing CRLF or mixed endings.
export function spliceEditorInput(raw, value, hint) {
  if (!raw.includes('\r')) return value;
  const previous = raw.replace(/\r\n?/g, '\n');
  if (previous === value) return raw;
  // Use the same verified edit as trackRanges, but in textarea (LF) space.
  // A longest-prefix guess can delete the wrong line in CRLF/LF duplicates.
  const change = hintedChange(previous, value, hint);
  let start = change?.start ?? 0, end = change?.end ?? previous.length;
  let nextEnd = end + value.length - previous.length;
  if (!change) {
    while (start < end && start < nextEnd && previous[start] === value[start]) start++;
    while (end > start && nextEnd > start && previous[end - 1] === value[nextEnd - 1]) {
      end--;
      nextEnd--;
    }
  }
  const newline = raw.match(/\r\n|[\r\n]/)[0];
  return raw.slice(0, normalizedOffsetToRawOffset(raw, start))
    + value.slice(start, nextEnd).replace(/\n/g, newline)
    + raw.slice(normalizedOffsetToRawOffset(raw, end));
}

function buildLineOffsets(src) {
  const starts = [0];
  for (let i = 0; i < src.length; i += 1) {
    if (src[i] === '\r') {
      if (src[i + 1] === '\n') i += 1;
      starts.push(i + 1);
    } else if (src[i] === '\n') {
      starts.push(i + 1);
    }
  }
  return starts;
}

function findNormalizedOccurrences(src, needle, { maxMatches = Infinity, rawOffset = 0 } = {}) {
  const raw = String(src ?? '');
  const target = String(needle ?? '');
  if (!raw || !target || maxMatches <= 0) return [];

  // Fast path: no CR characters anywhere -> direct indexOf on raw string in O(N) with zero allocation
  if (raw.indexOf('\r') === -1 && target.indexOf('\r') === -1) {
    const results = [];
    let pos = 0;
    while (pos <= raw.length - target.length && results.length < maxMatches) {
      const idx = raw.indexOf(target, pos);
      if (idx < 0) break;
      results.push({ rawStart: rawOffset + idx, rawEnd: rawOffset + idx + target.length });
      pos = idx + 1;
    }
    return results;
  }

  const normSrc = raw.replace(/\r\n|\r/g, '\n');
  const normNeedle = target.replace(/\r\n|\r/g, '\n');
  if (!normNeedle) return [];

  // Single-pass O(N) forward mapping using two monotonically advancing cursors
  let startNorm = 0;
  let startRaw = 0;
  let endNorm = 0;
  let endRaw = 0;

  const advanceStart = (targetNorm) => {
    while (startNorm < targetNorm && startRaw < raw.length) {
      startRaw += raw[startRaw] === '\r' && raw[startRaw + 1] === '\n' ? 2 : 1;
      startNorm += 1;
    }
    return startRaw;
  };

  const advanceEnd = (targetNorm) => {
    while (endNorm < targetNorm && endRaw < raw.length) {
      endRaw += raw[endRaw] === '\r' && raw[endRaw + 1] === '\n' ? 2 : 1;
      endNorm += 1;
    }
    return endRaw;
  };

  const results = [];
  let pos = 0;
  while (pos <= normSrc.length - normNeedle.length && results.length < maxMatches) {
    const idx = normSrc.indexOf(normNeedle, pos);
    if (idx < 0) break;
    const mappedStart = advanceStart(idx);
    const mappedEnd = advanceEnd(idx + normNeedle.length);
    results.push({ rawStart: rawOffset + mappedStart, rawEnd: rawOffset + mappedEnd });
    pos = idx + 1;
  }
  return results;
}

/**
 * Detect whether `[rawStart, rawEnd)` falls inside hidden Markdown syntax
 * (link/image destination or title `](...)`, reference link definition
 * `[id]: url "title"`, HTML comment, or HTML tag attributes) rather than
 * visible rendered prose.
 *
 * @param {string} rawContent
 * @param {number} rawStart
 * @param {number} rawEnd
 * @returns {boolean}
 */
export function isInsideHiddenMarkdownSyntax(src, rawStart, rawEnd) {
  if (!src || rawStart < 0 || rawEnd <= rawStart || rawEnd > src.length) return false;

  const limit = 2048;
  const left = Math.max(0, rawStart - limit);
  const right = Math.min(src.length, rawEnd + limit);
  const window = src.slice(left, right);
  const start = rawStart - left;
  const end = rawEnd - left;
  // Visit each character once. In particular, never scan ahead from each `](`:
  // only a matching close can establish that a span is hidden.
  const parens = [];
  let linkDepth = 0;
  let titleQuote = '';
  let tagStart = -1;
  let tagQuote = '';
  let comment = false;
  let priorBracket = false;
  let lineStart = 0;
  for (let i = 0; i < window.length; i += 1) {
    const ch = window[i];
    if (ch === '\n' || ch === '\r') {
      const crlf = ch === '\r' && window[i + 1] === '\n';
      if (i === lineStart) {
        parens.length = 0;
        linkDepth = 0;
        titleQuote = '';
        tagStart = -1;
        tagQuote = '';
        comment = false;
      }
      if (crlf) i += 1;
      lineStart = i + 1;
    }
    if (ch === '\\' && !comment && /[\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e]/.test(window[i + 1] || '')) {
      i += 1;
      priorBracket = false;
      continue;
    }
    if (tagStart !== -1) {
      if (comment ? window.startsWith('-->', i) : ch === '>' && !tagQuote) {
        const close = i + (comment ? 3 : 1);
        if (tagStart < start && end <= close) return true;
        i = close - 1;
        tagStart = -1;
        comment = false;
      } else if (!comment && tagQuote) {
        if (ch === tagQuote) tagQuote = '';
      } else if (!comment && (ch === '"' || ch === "'")) {
        tagQuote = ch;
      }
      continue;
    }
    if (titleQuote) {
      if (ch === titleQuote) titleQuote = '';
      continue;
    }
    if (linkDepth && (ch === '"' || ch === "'") && /\s/.test(window[i - 1] || '')) {
      titleQuote = ch;
    } else if (ch === '<' && /[A-Za-z/!]/.test(window[i + 1] || '')) {
      tagStart = i;
      comment = window.startsWith('<!--', i);
    } else if (ch === '(' && (priorBracket || linkDepth)) {
      parens.push(priorBracket ? i : -1);
      if (priorBracket) linkDepth += 1;
    } else if (ch === ')' && parens.length) {
      const open = parens.pop();
      if (open !== -1) {
        linkDepth -= 1;
        if (open < start && end <= i) return true;
      }
    }
    priorBracket = ch === ']';
  }
  // Match a reference definition only on the line where the candidate starts.
  const line = window.slice(Math.max(window.lastIndexOf('\n', start - 1), window.lastIndexOf('\r', start - 1)) + 1, start + 1);
  return /^ {0,3}\[[^\]\r\n]+\]:\s/.test(line);
}

function lineRangeFromOffsets(content, startOffset, endOffset) {
  const src = String(content || '');
  if (startOffset < 0 || endOffset <= startOffset) {
    return { lineStart: undefined, lineEnd: undefined };
  }
  const lineStart = src.slice(0, startOffset).split(/\r\n|\r|\n/).length;
  const lineEnd = src.slice(0, Math.max(startOffset, endOffset - 1)).split(/\r\n|\r|\n/).length;
  return { lineStart, lineEnd };
}

function useSafeCreationsStore() {
  try {
    return useCreationsStore();
  } catch {
    return null;
  }
}

/**
 * Exact, unambiguous text replacement with zero blind fallbacks.
 *
 * Mode A: Exact raw offsets (`rawStart`, `rawEnd`) must verify against `originalText`.
 * Mode B: Quote + optional 1-based inclusive `[lineStart..lineEnd]` window;
 *         uses a globally unique match only when no window is supplied.
 *
 * @param {string} content
 * @param {{ originalText: string, revisedText: string, rawStart?: number|null, rawEnd?: number|null, lineStart?: number, lineEnd?: number }} anchor
 * @returns {{ applied: boolean, content: string, reason?: 'stale' | 'ambiguous' }}
 */
export function applyTextReplacement(content, anchor) {
  const src = String(content ?? '');
  const orig = String(anchor?.originalText ?? '');
  const rev = String(anchor?.revisedText ?? '');
  if (!orig) {
    return { applied: false, content: src, reason: 'stale' };
  }

  // Mode A: Exact raw offsets provided
  if (Number.isInteger(anchor?.rawStart) && Number.isInteger(anchor?.rawEnd)) {
    const { rawStart, rawEnd } = anchor;
    if (
      rawStart >= 0
      && rawEnd >= rawStart
      && rawEnd <= src.length
      && src.slice(rawStart, rawEnd) === orig
    ) {
      return {
        applied: true,
        content: src.slice(0, rawStart) + rev + src.slice(rawEnd),
      };
    }
    return { applied: false, content: src, reason: 'stale' };
  }

  // Mode B: Quote + optional 1-based inclusive line range
  const hasLineStart = Number.isInteger(anchor?.lineStart) && anchor.lineStart >= 1;
  if (anchor?.rawStart != null || anchor?.rawEnd != null) {
    return { applied: false, content: src, reason: 'stale' };
  }
  if (hasLineStart) {
    const lineStart = anchor.lineStart;
    const lineEnd = Number.isInteger(anchor?.lineEnd) && anchor.lineEnd >= lineStart
      ? anchor.lineEnd
      : lineStart;
    const lineStarts = buildLineOffsets(src);
    const winRawStart = lineStart <= lineStarts.length ? lineStarts[lineStart - 1] : src.length;
    const winRawEnd = lineEnd < lineStarts.length ? lineStarts[lineEnd] : src.length;

    const windowSlice = src.slice(winRawStart, winRawEnd);
    const inWindow = findNormalizedOccurrences(windowSlice, orig, {
      maxMatches: 2,
      rawOffset: winRawStart,
    }).filter(occ => occ.rawStart >= winRawStart && occ.rawEnd <= winRawEnd);

    if (inWindow.length === 1) {
      const match = inWindow[0];
      return {
        applied: true,
        content: src.slice(0, match.rawStart) + rev + src.slice(match.rawEnd),
      };
    }
    return { applied: false, content: src, reason: inWindow.length > 1 ? 'ambiguous' : 'stale' };
  }

  const globalMatches = findNormalizedOccurrences(src, orig, { maxMatches: 2 });
  if (globalMatches.length === 0) {
    return { applied: false, content: src, reason: 'stale' };
  }
  if (globalMatches.length === 1) {
    const match = globalMatches[0];
    return {
      applied: true,
      content: src.slice(0, match.rawStart) + rev + src.slice(match.rawEnd),
    };
  }

  return { applied: false, content: src, reason: 'ambiguous' };
}

export default {
  name: 'FileCanvasView',
  components: { SvgPreview, InlineActions, InlineDesk, CanvasInlineEditPopover, CanvasReadingQaPopover, CanvasReviewPanel, CanvasVersionsPanel, CanvasVersionCompareStage, PaneResizeHandle, NavigationIcon },
  props: {
    file: { type: Object, required: true },
    routeKey: { type: String, default: '' },
    saving: { type: Boolean, default: false },
    isBinary: { type: Boolean, default: false },
    showHeader: { type: Boolean, default: true },
    showOpenInFiles: { type: Boolean, default: false },
    showPromoteFolder: { type: Boolean, default: false },
    resolveMediaUrl: { type: Function, default: null },
    mediaUrlVersion: { type: Number, default: 0 },
    agentId: { type: String, default: '' },
    creationId: { type: String, default: '' },
    bindingRevision: { type: String, default: '' },
    selectionScope: { type: String, default: '' },
    selectionCopyEnabled: { type: Boolean, default: true },
    modelSessionId: { type: String, default: '' },
    persistedDocPath: { type: String, default: undefined },
    markdownPaths: { type: Array, default: () => [] },
    category: { type: String, default: 'book' },
    docStatus: { type: String, default: 'draft' },
    autoSaveState: { type: String, default: '' },
    versionApplyInFlight: { type: Boolean, default: false },
    mediaNav: { type: Object, default: null },
    showDocTreeToggle: { type: Boolean, default: false },
    docTreeOpen: { type: Boolean, default: false },
    sourceBusy: Function,
    workspaceFiles: { type: Array, default: () => [] },
    readWorkspaceFile: { type: Function, default: null },
    currentContentHash: { type: String, default: '' },
    externalFocusBatch: { type: Object, default: null },
    resumeViewKey: { type: String, default: '' },
    /** Mode for documents without a remembered one: Creation writes, Files reads. */
    defaultDocMode: { type: String, default: 'read' },
  },
  emits: [
    'update:content',
    'composition-change',
    'update:doc-status',
    'save',
    'reload-from-disk',
    'retry-read',
    'overwrite-disk',
    'verify-unconfirmed-apply',
    'apply-doc-version',
    'snapshot-disk-version',
    'download',
    'open-in-files',
    'promote-folder',
    'referenced',
    'media-load',
    'media-error',
    'open-relative-link',
    'media-back',
    'media-prev',
    'media-next',
    'toggle-doc-tree',
  ],
  template: `
    <div class="file-canvas-view" :class="'canvas-kind-' + (canvasKind || 'unknown')">
      <!-- Loading / Error states -->
      <div v-if="file.loading" class="canvas-state" role="status" aria-live="polite">
        <span class="spinner-mini" aria-hidden="true"></span>
        <span>{{ $t('files.loadingFile') }}</span>
      </div>
      <div v-else-if="file.loadError" class="canvas-state canvas-state-error" role="alert">
        <span>{{ file.loadError }}</span>
        <div v-if="showDocTreeToggle" class="canvas-state-actions">
          <button type="button" class="btn-secondary" @click="$emit('retry-read')">{{ $t('common.retry') }}</button>
          <button v-if="!docTreeOpen" type="button" class="btn-secondary" @click="$emit('toggle-doc-tree')">{{ $t('files.showTree') }}</button>
        </div>
      </div>

      <div v-else-if="binaryDocument" class="canvas-state" role="status">
        <div class="canvas-binary-notice">
          {{ $t('files.binaryFile') }}
          <button v-if="file.blobUrl" type="button" class="btn-secondary" @click="$emit('download')">
            {{ $t('files.download') }}
          </button>
          <button v-else-if="showOpenInFiles" type="button" class="btn-secondary" @click="$emit('open-in-files')">
            {{ $t('creation.canvas.openInFiles') }}
          </button>
        </div>
      </div>

      <!-- ===================== DOCUMENT CANVAS ===================== -->
      <template v-else-if="canvasKind === 'doc'">
        <div v-if="file?.diskChangedToBinary" class="creation-wb-banner" role="alert"
          style="background: var(--warn-bg); color: var(--text-primary); border-inline-start: 3px solid var(--warn-text)">
          {{ binaryDraftWarning() }}
        </div>
        <div v-else-if="file?.unconfirmedApply" class="creation-wb-banner" style="flex-wrap: wrap;
          background: var(--warn-bg); color: var(--text-primary); border-inline-start: 3px solid var(--warn-text)">
          <span role="alert">{{ tr('creation.versions.applyOutcomeUnknown', 'Apply could not be confirmed. Check disk status before continuing.') }}</span>
          <div class="canvas-toolbar-group" style="flex-wrap: wrap">
            <button type="button" class="btn-secondary" :disabled="saving || file.probingDisk"
              @click="$emit('verify-unconfirmed-apply')">{{ tr('creation.versions.verifyApplyBtn', 'Check disk status') }}</button>
          </div>
        </div>
        <div v-else-if="file?.diskChangedOnDisk" class="creation-wb-banner" style="flex-wrap: wrap;
          background: var(--warn-bg); color: var(--text-primary); border-inline-start: 3px solid var(--warn-text)">
          <span role="alert">{{ diskConflictMessage }}</span>
          <div class="canvas-toolbar-group" style="flex-wrap: wrap">
            <button type="button" class="btn-secondary" :disabled="saving || file.probingDisk"
              @click="$emit('reload-from-disk')">{{ reloadFromDiskLabel }}</button>
            <button type="button" class="btn-secondary" :disabled="saving || file.probingDisk || !file.isDirty"
              @click="$emit('overwrite-disk')">{{ overwriteDiskLabel }}</button>
          </div>
        </div>

        <div v-if="showHeader" class="canvas-toolbar" role="toolbar">
          <div class="canvas-toolbar-group">
            <button
              v-if="showDocTreeToggle"
              type="button"
              class="canvas-tool-btn canvas-tool-icon canvas-doc-tree-toggle"
              :class="{ active: docTreeOpen }"
              :aria-pressed="docTreeOpen"
              :title="docTreeOpen ? $t('files.hideTree') : $t('files.showTree')"
              :aria-label="docTreeOpen ? $t('files.hideTree') : $t('files.showTree')"
              @click.stop="$emit('toggle-doc-tree')"
            >
              <svg viewBox="0 0 20 20" width="15" height="15" aria-hidden="true">
                <rect x="2.5" y="3.5" width="15" height="13" rx="2" fill="none" stroke="currentColor" stroke-width="1.5" />
                <line x1="7.5" y1="3.5" x2="7.5" y2="16.5" stroke="currentColor" stroke-width="1.5" />
              </svg>
            </button>

            <div class="canvas-segmented" role="group">
              <button
                type="button"
                class="canvas-seg-btn"
                :class="{ active: docMode === 'read' }"
                :aria-pressed="docMode === 'read'"
                @click="setDocMode('read')"
              >{{ $t('creation.canvas.read') }}</button>
              <button
                type="button"
                class="canvas-seg-btn"
                :class="{ active: docMode === 'edit' }"
                :aria-pressed="docMode === 'edit'"
                @click="setDocMode('edit')"
              >{{ $t('creation.canvas.edit') }}</button>
            </div>

            <button v-if="writing.supported && !compareStageVisible" type="button" class="canvas-tool-btn canvas-comments" @mousedown.prevent
              :aria-expanded="desk?.open && desk.commentsOpen && !focusWriting" :class="{ active: desk?.open && desk.commentsOpen && !focusWriting }"
              :disabled="!desk?.ready && !desk?.syncError" :title="$t('creation.writing.comments')" :aria-label="$t('creation.writing.comments')" @click="toggleComments()">
              <NavigationIcon name="comment" /><span>{{ $t('creation.writing.comments') }}</span>{{ desk?.comments.length || '' }}{{ desk?.syncError ? ' !' : '' }}
            </button>
            <template v-if="writing.supported && docMode === 'edit' && !compareStageVisible">
              <button type="button" class="canvas-tool-btn reference-toggle" :class="{ active: desk?.state.board.open && !focusWriting }" @mousedown.prevent :disabled="!desk?.ready"
                :aria-expanded="desk?.state.board.open && !focusWriting" @click="focusWriting && desk.state.board.open ? focusWriting = false : desk.refs.toggle()">
                <svg viewBox="0 0 20 20" width="15" height="15" aria-hidden="true">
                  <rect x="2.5" y="3.5" width="15" height="13" rx="2" fill="none" stroke="currentColor" stroke-width="1.5" />
                  <path d="M12.5 4v12" stroke="currentColor" stroke-width="1.5" />
                </svg>{{ $t('creation.ref.title') }}
              </button>
              <button type="button" class="canvas-tool-btn focus-writing" :class="{ active: focusWriting }"
                :aria-label="$t('creation.ref.focus')" :title="$t('creation.ref.focus')" :aria-pressed="focusWriting" @click="focusWriting = !focusWriting">
                <svg width="15" height="15" viewBox="0 0 20 20" aria-hidden="true" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" fill="none">
                  <path :d="focusWriting ? 'M3 7h4V3m6 0v4h4m0 6h-4v4m-6 0v-4H3' : 'M3 7V3h4m6 0h4v4m0 6v4h-4m-6 0H3v-4'" />
                </svg><span>{{ $t('creation.ref.focus') }}</span>
              </button>
              <button class="canvas-tool-btn" type="button" @mousedown.prevent @click="writing.invoke()" :disabled="!desk?.ready"
                :aria-label="$t('creation.writing.insertHint')" :title="$t('creation.writing.insertHint')"><NavigationIcon name="add" /></button>
              <button class="canvas-tool-btn" :class="{ active: desk?.open && !desk.commentsOpen && !focusWriting }" type="button" @mousedown.prevent
                @click="desk.open && !desk.commentsOpen && !focusWriting ? desk.close() : (focusWriting = false, desk.show())"
                :aria-expanded="desk?.open && !desk.commentsOpen && !focusWriting">{{ $t('creation.writing.title') }} {{ desk?.pending.length || 0 }}{{ desk?.syncError ? ' !' : '' }}</button>
            </template>
            <button
              v-if="isMarkdown && headings.length > 1 && !compareStageVisible"
              type="button"
              class="canvas-tool-btn"
              :class="{ active: tocOpen }"
              :aria-pressed="tocOpen"
              @click.stop="toggleTocMenu"
              :title="$t('creation.canvas.toc')"
            >
              <span>{{ $t('creation.canvas.toc') }}</span>
              <span class="canvas-badge">{{ headings.length }}</span>
            </button>

            <div v-if="creationId && persistedDocKey" class="canvas-popover-wrap" @click.stop>
              <button
                type="button"
                class="canvas-status-pill"
                :class="'is-' + normalizedDocStatus"
                :aria-expanded="statusMenuOpen"
                :title="tr('creation.docStatus.label', 'Status')"
                @click="toggleStatusMenu"
              >{{ docStatusLabel(normalizedDocStatus) }} ▾</button>

              <div v-if="statusMenuOpen" class="canvas-more-menu canvas-status-menu" role="menu">
                <button
                  v-for="st in workflowStatuses"
                  :key="st"
                  type="button"
                  role="menuitem"
                  class="canvas-tool-btn"
                  :class="{ active: normalizedDocStatus === st }"
                  :disabled="st === 'final' && finalSaveBlocked"
                  :title="st === 'final' && finalSaveBlocked ? tr('creation.review.saveBeforeFinal', 'Save the document before marking it final.') : undefined"
                  @click="selectDocStatus(st)"
                >{{ docStatusLabel(st) }}</button>
              </div>
            </div>

            <span
              v-if="showDocTreeToggle && !docTreeOpen && file?.name"
              class="canvas-toolbar-doc-name"
              :title="file.relPath || file.name"
            >
              {{ file.name }}<span v-if="file.isDirty" class="creation-wb-dirty-dot" aria-hidden="true"> ●</span>
            </span>
          </div>

          <div class="canvas-toolbar-group canvas-toolbar-right">
            <!-- Study Assistant Menu (Study category only) -->
            <div v-if="category === 'study'" class="canvas-popover-wrap" @click.stop>
              <button
                type="button"
                class="canvas-tool-btn canvas-study-trigger"
                :class="{ active: studyMenuOpen }"
                :aria-expanded="studyMenuOpen"
                :title="tr('creation.study.assistant', 'Study AI')"
                @click="toggleStudyMenu"
              >
                <span aria-hidden="true">◈</span>
                <span>{{ tr('creation.study.assistant', 'Study AI') }}</span>
              </button>

              <div v-if="studyMenuOpen" class="canvas-more-menu canvas-study-menu" role="menu">
                <button
                  v-for="act in studyAssistantActions"
                  :key="act.id"
                  type="button"
                  role="menuitem"
                  class="canvas-tool-btn canvas-study-menu-item"
                  @click="triggerStudyAction(act.id)"
                >
                  <span class="canvas-study-menu-label">{{ tr(act.labelKey, act.id) }}</span>
                  <span v-if="act.descKey" class="canvas-study-menu-desc">{{ tr(act.descKey, '') }}</span>
                </button>
              </div>
            </div>

            <button
              v-if="showVersionsButton"
              ref="versionsTriggerRef"
              type="button"
              class="canvas-tool-btn canvas-versions-trigger"
              :class="{ active: versionsOpen }"
              :aria-pressed="versionsOpen"
              @click="toggleVersions"
            >
              <NavigationIcon name="layers" />
              <span>{{ tr('creation.versions.trigger', 'Versions') }}</span>
              <span v-if="docVersionCount > 0" class="canvas-badge">{{ docVersionCount }}</span>
            </button>

            <button
              v-if="fuseEntryBatch"
              type="button"
              class="canvas-tool-btn canvas-fuse-trigger"
              :class="{ active: compareStageOpen && Boolean(liveCompareBatch), 'has-draft': Boolean(fuseEntryDraft) }"
              :aria-pressed="compareStageOpen && Boolean(liveCompareBatch)"
              :title="tr('creation.versions.fuseEntryTitle', 'Open the latest multi-model batch to compare and merge paragraph by paragraph')"
              @click="toggleFuseStage"
            >
              <svg viewBox="0 0 20 20" width="15" height="15" aria-hidden="true">
                <path d="M4 3.5v4.5c0 2 1.5 3 3 3.5l3 1M16 3.5v4.5c0 2-1.5 3-3 3.5l-3 1M10 3.5v13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
              </svg>
              <span>{{ fuseEntryDraft ? tr('creation.versions.fuseResumeEntry', 'Resume merge') : tr('creation.versions.fuseEntry', 'Compare & merge') }}</span>
              <span v-if="fuseEntryRunning" class="spinner-mini" aria-hidden="true"></span>
              <span v-else class="canvas-badge">{{ fuseEntryBadge }}</span>
            </button>

            <button
              type="button"
              class="canvas-tool-btn canvas-review-trigger"
              :class="{ active: reviewOpen }"
              :aria-pressed="reviewOpen"
              @click="toggleReview"
            >
              <NavigationIcon name="review" />
              <span>{{ tr('creation.canvas.review', 'Review') }}</span>
              <span v-if="openAnnotationCount > 0" class="canvas-badge">{{ openAnnotationCount }}</span>
            </button>

            <span
              v-if="autoSaveState"
              class="canvas-auto-save-state"
              role="status"
              :data-save-state="autoSaveState"
              :title="file.saveError || undefined"
            >{{ $t('creation.workbench.autoSave.' + autoSaveState) }}</span>
            <button
              v-if="file.isDirty"
              type="button"
              class="canvas-tool-btn canvas-save-btn"
              :disabled="saveBlocked"
              @click="$emit('save')"
              :title="$t('common.save') + ' (Ctrl+S)'"
            >{{ $t('common.save') }}</button>

            <!-- More Actions Menu (···): typography and occasional actions -->
            <div class="canvas-popover-wrap" @click.stop>
              <button
                type="button"
                class="canvas-tool-btn canvas-tool-icon"
                :class="{ active: moreMenuOpen }"
                :aria-expanded="moreMenuOpen"
                :title="tr('creation.canvas.moreActions', 'More actions')"
                :aria-label="tr('creation.canvas.moreActions', 'More actions')"
                @click="toggleMoreMenu"
              >···</button>

              <div v-if="moreMenuOpen" class="canvas-more-menu" role="menu">
                <div class="canvas-typography-row" role="group" :aria-label="tr('creation.canvas.typography', 'Typography')">
                  <div class="canvas-font-controls">
                    <button
                      type="button"
                      role="menuitem"
                      class="canvas-tool-btn canvas-tool-compact"
                      :disabled="docFontSize <= 12"
                      @click="adjustFontSize(-1)"
                      :title="$t('git.zoomOut')"
                      :aria-label="$t('git.zoomOut')"
                    >A−</button>
                    <span class="canvas-zoom-readout">{{ docFontSize }}px</span>
                    <button
                      type="button"
                      role="menuitem"
                      class="canvas-tool-btn canvas-tool-compact"
                      :disabled="docFontSize >= 24"
                      @click="adjustFontSize(1)"
                      :title="$t('git.zoomIn')"
                      :aria-label="$t('git.zoomIn')"
                    >A+</button>
                  </div>
                  <span class="canvas-word-count">{{ $t('creation.canvas.wordCount', { count: wordCount }) }}</span>
                </div>
                <button
                  type="button"
                  role="menuitem"
                  class="canvas-tool-btn"
                  @mousedown.prevent
                  @click="referenceDocument(); closeAllMenus()"
                >
                  <span aria-hidden="true">✦</span>
                  <span>{{ hasActiveDocSelection ? $t('creation.canvas.quoteToSession') : $t('creation.canvas.referenceFile') }}</span>
                </button>
                <button
                  v-if="showOpenInFiles"
                  type="button"
                  role="menuitem"
                  class="canvas-tool-btn"
                  @click="$emit('open-in-files'); closeAllMenus()"
                >{{ $t('creation.canvas.openInFiles') }}</button>
                <button
                  v-if="showPromoteFolder"
                  type="button"
                  role="menuitem"
                  class="canvas-tool-btn"
                  @click="$emit('promote-folder'); closeAllMenus()"
                >{{ $t('creation.canvas.promoteFolder') }}</button>
              </div>
            </div>
          </div>
        </div>

        <!-- Inline replacement undo toast -->
        <div v-if="undoSnapshot" class="canvas-undo-toast" role="status" aria-live="polite">
          <span>{{ undoSnapshot.label }}</span>
          <button
            type="button"
            class="btn-secondary"
            :disabled="undoInFlight"
            @click="undoLastReplacement"
          >{{ tr('creation.canvas.undoReplace', 'Undo') }}</button>
          <button
            type="button"
            class="canvas-tool-btn canvas-tool-icon"
            :title="$t('common.close')"
            :aria-label="$t('common.close')"
            @click="undoSnapshot = null"
          >×</button>
        </div>

        <div v-if="applyConflictNotice" class="canvas-undo-toast" role="alert">
          <span>{{ applyConflictNotice }}</span>
          <button
            type="button"
            class="canvas-tool-btn canvas-tool-icon"
            :title="$t('common.close')"
            :aria-label="$t('common.close')"
            @click="applyConflictNotice = ''"
          >×</button>
        </div>

        <div v-if="canvasNotice" class="canvas-undo-toast" role="status" aria-live="polite">
          <span>{{ canvasNotice }}</span>
          <button
            type="button"
            class="canvas-tool-btn canvas-tool-icon"
            :title="$t('common.close')"
            :aria-label="$t('common.close')"
            @click="canvasNotice = ''"
          >×</button>
        </div>

        <div v-if="pairReference" class="canvas-pair-next-edit">
          <span class="canvas-pair-reference-description" role="status" aria-live="polite" :title="pairReference.relPath">
            <strong>{{ $t('pairAI.nextEdit') }}</strong> · {{ pairReference.relPath }} · {{ pairReference.text.slice(0, 160) }}
          </span>
          <button type="button" class="btn-ghost canvas-pair-remove-reference" @mousedown.prevent
            :aria-label="$t('pairAI.removeReference')" :title="$t('pairAI.removeReference')" @click="clearPairReference">×</button>
        </div>

        <!-- Narrow / 320px pane switcher when Versions is open; the compare stage covers both panes -->
        <div v-if="showVersionsButton && versionsOpen && !compareStageVisible" class="canvas-versions-narrow-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            class="canvas-seg-btn"
            :class="{ active: versionsNarrowTab === 'draft' }"
            :aria-selected="versionsNarrowTab === 'draft'"
            @click="versionsNarrowTab = 'draft'"
          >{{ tr('creation.versions.tabDraft', 'Draft') }}</button>
          <button
            type="button"
            role="tab"
            class="canvas-seg-btn"
            :class="{ active: versionsNarrowTab === 'reference' }"
            :aria-selected="versionsNarrowTab === 'reference'"
            @click="versionsNarrowTab = 'reference'"
          >{{ tr('creation.versions.tabReference', 'Reference') }}</button>
        </div>

        <div class="canvas-doc-layout" :class="{ 'focus-writing-mode': focusWriting, 'has-versions-open': showVersionsButton && versionsOpen, 'is-narrow-ref': showVersionsButton && versionsOpen && versionsNarrowTab === 'reference', 'stack-writing-tools pane-split': panes.stack }" :style="panes.stackStyle">
          <CanvasReadingQaPopover
            :visible="studyQaPanel.visible"
            scope="document"
            :full-content="file.content || ''"
            :file-path="reviewFilePath"
            :file-name="file.name || ''"
            :agent-id="agentId"
            :creation-id="creationId"
            :category="category"
            :initial-preset="studyQaPanel.preset"
            :initial-title="studyQaPanel.title"
            :run-trigger="studyQaPanel.trigger"
            @close="closeStudyQaPanel"
            @send-to-session="onQaSendToSession"
          />
          <aside
            v-if="isMarkdown && tocOpen && headings.length > 0"
            class="canvas-toc-rail"
            :aria-label="$t('creation.canvas.toc')"
            @click.stop
          >
            <div class="canvas-toc-head">
              <div class="canvas-toc-title-wrap">
                <div class="canvas-toc-title">{{ $t('creation.canvas.toc') }}</div>
                <span class="canvas-toc-count">{{ headings.length }}</span>
              </div>
              <button
                type="button"
                class="canvas-tool-btn canvas-tool-icon canvas-toc-close"
                :title="$t('common.close')"
                :aria-label="$t('common.close')"
                @click="tocOpen = false"
              >×</button>
            </div>
            <nav class="canvas-toc-list" ref="tocListRef">
              <button
                v-for="h in headings"
                :key="h.index"
                type="button"
                class="canvas-toc-item"
                :class="['canvas-toc-level-' + h.level, { active: activeHeadingIndex === h.index }]"
                :title="h.text"
                @click="jumpToHeading(h)"
              ><span class="canvas-toc-item-text">{{ h.text }}</span></button>
            </nav>
          </aside>

          <div class="canvas-doc-scroll" ref="docScrollRef" @scroll="onDocScroll">
            <!-- Reading Mode Selection Q&A Popover (never blocked by raw-source ambiguity) -->
            <CanvasReadingQaPopover
              v-if="docMode === 'read'"
              :visible="activePopoverVisible"
              :can-copy-selection="copyableSelection"
              :can-multi-model-rewrite="showVersionsButton"
              scope="selection"
              :top="activePopoverTop"
              :left="activePopoverLeft"
              :selected-text="activePopoverText"
              :full-content="file.content || ''"
              :line-start="activePopoverLineStart"
              :line-end="activePopoverLineEnd"
              :file-path="reviewFilePath"
              :file-name="file.name || ''"
              :agent-id="agentId"
              :creation-id="creationId"
              :category="category"
              @close="closeSelectionPopover"
              @busy-change="popoverLocked = $event"
              @quote-to-session="quoteActiveSelection"
              @copy-selection="copyActiveSelection"
              @send-to-session="onQaSendToSession"
              @multi-model-rewrite="onReadingMultiModelRewrite"
            >
              <template #comment><button v-if="desk?.ready" type="button" class="canvas-inline-preset-btn" @mousedown.prevent @click="addComment">{{ $t('creation.writing.addComment') }}</button></template>
            </CanvasReadingQaPopover>

            <template v-else-if="writing.supported">
              <div v-if="desk?.ready && (activePopoverVisible || writing.cursor) && !writing.previewTask" ref="writingPopup" class="canvas-inline-popover writing-popover"
                role="dialog" :aria-label="$t('creation.writing.title')" @keydown.esc.stop="writing.resume()" @mousedown.stop
                :style="{top: activePopoverTop + 'px', left: activePopoverLeft + 'px'}">
                <InlineActions ref="actions" :key="JSON.stringify([writing.target?.start,writing.target?.end])" :prefs="desk.prefs" :library="desk.refs.mentions"
                  :selection="writing.target?.original || ''" :category="category" :cursor="writing.cursor"
                  :before="writing.target ? file.content.slice(Math.max(0, writing.target.start - 500), writing.target.start) : ''"
                  :after="writing.target ? file.content.slice(writing.target.end, writing.target.end + 500) : ''"
                  :add-speaker="desk.saveSpeaker" :voices-ready="desk.voicesReady" @manage="focusWriting = false; desk.show()"
                  @action="writing.action" @lock="writing.action({level: $event})" @close="writing.resume()">
                  <button v-if="writing.target?.original?.trim()" type="button" class="btn-ghost inline-comment" @mousedown.prevent @click="addComment"
                    :title="$t('creation.writing.addComment') + ' (Ctrl+Alt+M)'" :aria-label="$t('creation.writing.addComment')"><NavigationIcon name="comment" />{{ $t('creation.writing.comment') }}</button>
                  <button v-if="copyableSelection" type="button" class="btn-ghost" @mousedown.prevent @click="copyActiveSelection">{{ $t('common.copy') }}</button>
                  <button v-if="canKeepEditorSelection" type="button" class="btn-ghost" @mousedown.prevent @click="quoteActiveSelection">{{ $t('creation.canvas.keepSelection') }}</button>
                </InlineActions>
              </div>
            </template>
            <!-- Older Agents keep their selection workflow. -->
            <CanvasInlineEditPopover
              v-else
              :visible="activePopoverVisible"
              :can-copy-selection="copyableSelection"
              :keep-selection-mode="Boolean(selectionScope)"
              :can-keep-selection="canKeepEditorSelection"
              :top="activePopoverTop"
              :left="activePopoverLeft"
              :selected-text="activePopoverText"
              :full-content="file.content || ''"
              :raw-start="activePopoverRawStart"
              :raw-end="activePopoverRawEnd"
              :ambiguous="activePopoverAmbiguous"
              :can-persist="Boolean(creationId && persistedDocKey)"
              :line-start="activePopoverLineStart"
              :line-end="activePopoverLineEnd"
              :file-path="reviewFilePath"
              :file-name="file.name || ''"
              :agent-id="agentId"
              :creation-id="creationId"
              :category="category"
              :route-key="selectionScope ? routeKey : ''"
              :model-session-id="modelSessionId"
              @close="closeSelectionPopover"
              @busy-change="popoverLocked = $event"
              @apply-replacement="applyInlineReplacement"
              @quote-to-session="quoteActiveSelection"
              @copy-selection="copyActiveSelection"
            />

            <!-- Read mode -->
            <article
              v-if="docMode === 'read'"
              class="canvas-doc-page"
              :style="{ fontSize: docFontSize + 'px', '--canvas-doc-font-size': docFontSize + 'px' }"
              @mouseup="onReaderSelectionChange"
              @keyup="onReaderSelectionChange"
            >
              <div
                ref="readerContentRef"
                class="canvas-doc-content"
                :class="{ 'markdown-body': isMarkdown, 'canvas-markdown-body': isMarkdown, 'canvas-txt-content': !isMarkdown }"
                :style="{ fontSize: docFontSize + 'px' }"
                v-html="sanitizedDocHtml"
                @click="onMarkdownClick($event); writing.clickComment($event) && (focusWriting = false)"
              ></div>
            </article>

            <!-- Edit mode -->
            <div v-else class="canvas-doc-editor-wrap" @focusout="rememberDocPosition" @keyup="rememberDocPosition">
              <article v-if="writing.previewTask" class="writing-preview" :style="{fontSize: docFontSize + 'px'}"><span>{{ file.content.slice(0, writing.previewTask.start) }}</span><mark ref="previewMark"><template v-if="desk.preview === 'diff'"><span v-for="(part,i) in writing.changes" :key="i" :class="'writing-' + part.type">{{ part.text }}</span></template><template v-else>{{ desk.preview === 'original' ? writing.previewTask.original : writing.previewTask.replacement }}</template></mark><span>{{ file.content.slice(writing.previewTask.end) }}</span></article>
              <div v-if="writing.highlights.length" aria-hidden="true" ref="commentMirror" class="comment-mirror"
                :style="{ fontSize: docFontSize + 'px' }"><span v-for="(part, index) in writing.highlights" :key="index" :class="{ 'comment-highlight': part.mark }">{{ part.text }}</span></div>
              <textarea v-show="!writing.previewTask"
                ref="editorRef"
                class="canvas-doc-editor"
                :style="{ fontSize: docFontSize + 'px' }"
                v-model="editableContent"
                :placeholder="$t('creation.canvas.docPlaceholder')"
                spellcheck="false"
                @scroll="rememberDocPosition(); writing.scrollHighlights()"
                @compositionstart="setEditorComposing(true)"
                @compositionend="setEditorComposing(false)"
                @change="setEditorComposing(false)"
                @keydown="onEditorKeydown"
                @beforeinput="writing.beforeInput"
                @contextmenu="writing.contextMenu"
                @select="onEditorSelectionChange"
                @mouseup="onEditorSelectionChange"
                @keyup="onEditorSelectionChange"
                @click="captureEditorCaret($event); writing.clickComment($event) && (focusWriting = false)"
                @blur="captureEditorCaret"
                :disabled="versionApplyInFlight"
              ></textarea>
            </div>
          </div>

          <PaneResizeHandle v-if="panes.wide && panes.rail && desk.ready" class="writing-resize"
            :controls="paneId + '-writing'" :label="desk.state.board.open ? $t('creation.ref.width') : $t('creation.writing.title')"
            :min-size="248" :max-limit="panes.railMax" :min-remaining="340" :default-size="340"
            :model-value="panes.width" @update:model-value="desk.state.board.width = $event" />
          <InlineDesk v-if="writing.supported" :key="writing.key" ref="desk" v-show="panes.rail"
            :id="paneId + '-writing'" :style="{ '--reference-width': panes.width + 'px' }"
            :workspace-files="workspaceFiles" :source-busy="sourceBusy"
            :agent-id="agentId" :creation-id="creationId" :binding-revision="bindingRevision" :resume-view-key="resumeViewKey"
            :file="file" :file-path="persistedDocKey" :model-session-id="modelSessionId" :route-key="routeKey" :category="category"
            :get-pair-reference="getPairReference" :claim-pair-reference="claimPairReference"
            :editor="editorRef" :reading="docMode === 'read'" :selection="writing.target" :markdown-paths="markdownPaths" :disabled="versionApplyInFlight || binaryDocument"
            :chapter-supported="chapterSupported" @edit-comments="setDocMode('edit', { focusEditor: false })"
            :comment-source="writing.commentSource" :active-comment="writing.activeComment"
            :follow-comments="panes.wide && !panes.stack && writing.commentSource.ranges.size > 0 && (docMode === 'read' || !desk?.state.board.open) && !desk?.draft"
            @change="writing.publish" @save-comment="$emit('save', $event)" @dismiss="writing.dismiss" @resume="writing.resume" @locate="writing.locate" />

          <!-- Document Versions & Compare Panel (mutually exclusive with Review) -->
          <PaneResizeHandle v-if="panes.wide && panes.side && !panes.stack" class="canvas-side-resize"
            :controls="paneId + '-' + panes.side" :label="reviewOpen ? tr('creation.review.panelTitle', 'Review Team') : tr('creation.versions.panelTitle', 'Versions')"
            :min-size="300" :max-limit="panes.sideMax" :min-remaining="340" :default-size="reviewOpen ? 340 : 440"
            :model-value="panes.sideWidth" @update:model-value="resizeSide" />
          <PaneResizeHandle v-if="panes.stack" :key="panes.side" class="canvas-stack-resize" horizontal pane="next"
            v-bind="stackSplit" :controls="paneId + '-' + panes.side"
            :label="reviewOpen ? tr('creation.review.panelTitle', 'Review Team') : tr('creation.versions.panelTitle', 'Versions')"
            :model-value="panes.stackSize" @update:model-value="resizeStack" />
          <CanvasVersionsPanel
            :id="paneId + '-versions'" :style="panes.style"
            :visible="showVersionsButton && versionsOpen"
            :agent-id="agentId"
            :creation-id="creationId"
            :binding-revision="bindingRevision"
            :file-path="persistedDocKey"
            :file-name="file.name || ''"
            :content="file.content || ''"
            :current-content-hash="currentContentHash"
            :category="category"
            :route-key="routeKey"
            :is-dirty="Boolean(file.isDirty)"
            :has-disk-conflict="hasDiskConflict"
            :editor-busy="editorPickBlocked"
            :editor-cursor-valid="editorCursorValid"
            :editor-selection-valid="editorSelectionValid"
            :editor-selection-info="activeEditorRangeForVersions"
            :reading-selection-info="readingSelectionForVersions"
            :workspace-files="workspaceFiles"
            :read-workspace-file="readWorkspaceFile"
            :external-focus-batch="panelFocusBatch"
            :apply-in-flight="versionApplyInFlight"
            :can-quote-to-session="Boolean(selectionScope && routeKey)"
            @close="closeVersionsPanel"
            @pick-excerpt="onPickVersionExcerpt"
            @copy-excerpt="onCopyVersionExcerpt"
            @quote-excerpt="onQuoteVersionExcerpt"
            @apply-version="onApplyReviewedVersion"
            @snapshot-disk-copy="$emit('snapshot-disk-version', $event)"
            @open-compare-stage="onOpenCompareStage"
            @continue-version="onContinueDocVersion"
          />

          <!-- Full-width 3-Model Side-by-Side Review & Fusion Overlay -->
          <CanvasVersionCompareStage
            :visible="compareStageVisible"
            :agent-id="agentId"
            :creation-id="creationId"
            :binding-revision="bindingRevision"
            :file-path="persistedDocKey"
            :file-name="file.name || ''"
            :content="file.content || ''"
            :current-content-hash="currentContentHash"
            :batch="liveCompareBatch"
            :has-disk-conflict="hasDiskConflict"
            :editor-busy="editorPickBlocked"
            :apply-in-flight="versionApplyInFlight"
            :draft-key="liveCompareBatch ? fuseDraftKeyFor(liveCompareBatch.key) : ''"
            @close="closeCompareStage"
            @apply-version="onApplyReviewedVersion"
            @apply-fused-draft="onApplyFusedDraft"
            @save-fused-version="onSaveFusedVersion"
            @continue-version="onContinueDocVersion"
            @retry-candidate="onContinueDocVersion"
            @cancel-version="onCancelCompareVersion"
            @copy-excerpt="onCopyVersionExcerpt"
            @draft-change="fuseDraftRev += 1"
          />

          <!-- Multi-Lens Review Panel -->
          <CanvasReviewPanel
            :id="paneId + '-review'" :style="panes.style"
            :visible="reviewOpen"
            :agent-id="agentId"
            :creation-id="creationId"
            :file-path="reviewFilePath"
            :persisted-doc-path="persistedDocKey"
            :file-name="file.name || ''"
            :content="file.content || ''"
            :category="category"
            :doc-status="normalizedDocStatus"
            :route-key="routeKey"
            :selection="reviewSelection"
            :review-context="chapterSupported && desk?.ready && (desk.comments.length || desk.state.board.chapterBrief?.trim()) ? desk.reviewContext : null"
            :reopened-annotation="reopenedAnnotation"
            :reopened-annotation-event="reopenedAnnotation"
            :apply-annotation-fix="applyReviewAnnotation"
            :preview-annotation-fix="previewReviewAnnotationFix"
            :is-dirty="Boolean(file.isDirty)"
            :has-disk-conflict="hasDiskConflict"
            :stage-annotations-to-session="stageReviewAnnotationsToSession"
            @close="reviewOpen = false"
            @jump-to-line="jumpToLine"
            @send-to-session="sendReviewAnnotationsToSession"
            @update:doc-status="$emit('update:doc-status', $event)"
          >
            <template #comments>
              <button v-if="desk?.ready && desk.comments.length" type="button" class="btn-secondary review-comments" :disabled="desk.busy || desk.batch || desk.blocked()"
                @click="toggleComments(true)"><NavigationIcon name="comment" /> {{ $t(chapterSupported ? 'creation.writing.chapterReview' : 'creation.writing.reviewComments') }} · {{ desk.reviewable.length }}</button>
            </template>
          </CanvasReviewPanel>
        </div>
      </template>

      <!-- ===================== IMAGE CANVAS ===================== -->
      <template v-else-if="canvasKind === 'image'">
        <div v-if="showHeader" class="canvas-toolbar" role="toolbar">
          <div class="canvas-toolbar-group">
            <div v-if="mediaNav" class="canvas-media-nav-inline">
              <button
                type="button"
                class="canvas-tool-btn canvas-tool-icon"
                :title="tr('creation.canvas.backToGrid', 'Back to grid')"
                :aria-label="tr('creation.canvas.backToGrid', 'Back to grid')"
                @click="$emit('media-back')"
              >←</button>
              <span class="canvas-media-nav-name" :title="file.name">{{ file.name }}</span>
              <span class="canvas-zoom-readout">{{ (mediaNav.index ?? 0) + 1 }} / {{ mediaNav.total ?? 1 }}</span>
              <button
                type="button"
                class="canvas-tool-btn canvas-tool-compact"
                :disabled="(mediaNav.index ?? 0) <= 0"
                @click="$emit('media-prev')"
              >‹</button>
              <button
                type="button"
                class="canvas-tool-btn canvas-tool-compact"
                :disabled="(mediaNav.index ?? 0) >= (mediaNav.total ?? 1) - 1"
                @click="$emit('media-next')"
              >›</button>
            </div>

            <button
              v-if="imageZoomMode === 'custom'"
              type="button"
              class="canvas-tool-btn canvas-zoom-readout"
              :title="$t('creation.canvas.fit')"
              @click="setImageFit"
            >{{ Math.round(imageZoom * 100) }}%</button>
          </div>

          <div class="canvas-toolbar-group canvas-toolbar-right">
            <button
              type="button"
              class="canvas-tool-btn canvas-ref-btn"
              @click="referenceImage"
            >
              <span aria-hidden="true">✦</span>
              <span>{{ $t('creation.canvas.referenceFile') }}</span>
            </button>

            <div class="canvas-popover-wrap" @click.stop>
              <button
                type="button"
                class="canvas-tool-btn canvas-tool-icon"
                :class="{ active: moreMenuOpen }"
                :aria-expanded="moreMenuOpen"
                :title="tr('creation.canvas.moreActions', 'More actions')"
                :aria-label="tr('creation.canvas.moreActions', 'More actions')"
                @click="toggleMoreMenu"
              >···</button>

              <div v-if="moreMenuOpen" class="canvas-more-menu" role="menu">
                <button
                  type="button"
                  role="menuitem"
                  class="canvas-tool-btn"
                  :class="{ active: imageZoomMode === 'fit' }"
                  @click="setImageFit(); closeAllMenus()"
                >{{ $t('creation.canvas.fit') }}</button>
                <button
                  type="button"
                  role="menuitem"
                  class="canvas-tool-btn"
                  :class="{ active: imageZoomMode === 'custom' && imageZoom === 1 }"
                  @click="setImageActualSize(); closeAllMenus()"
                >{{ $t('creation.canvas.actualSize') }}</button>
                <button
                  v-if="!isSvgText && file.blobUrl"
                  type="button"
                  role="menuitem"
                  class="canvas-tool-btn"
                  @click="openLightbox($event.currentTarget); closeAllMenus()"
                >{{ $t('creation.canvas.openLightbox') }}</button>
                <button
                  type="button"
                  role="menuitem"
                  class="canvas-tool-btn"
                  @click="$emit('download'); closeAllMenus()"
                >{{ $t('files.download') }}</button>
                <button
                  v-if="showOpenInFiles"
                  type="button"
                  role="menuitem"
                  class="canvas-tool-btn"
                  @click="$emit('open-in-files'); closeAllMenus()"
                >{{ $t('creation.canvas.openInFiles') }}</button>
                <button
                  v-if="showPromoteFolder"
                  type="button"
                  role="menuitem"
                  class="canvas-tool-btn"
                  @click="$emit('promote-folder'); closeAllMenus()"
                >{{ $t('creation.canvas.promoteFolder') }}</button>
              </div>
            </div>
          </div>
        </div>

        <div class="canvas-image-stage" @wheel="onImageWheel">
          <div v-if="file.previewError" class="canvas-state canvas-state-error" role="alert">
            <span>{{ file.previewError }}</span>
          </div>
          <div v-else-if="isSvgText" class="canvas-image-svg-wrap" :style="svgZoomStyle" @dblclick="toggleImageFitActual">
            <SvgPreview :key="file.path" :content="file.content || ''" :name="file.name" />
          </div>
          <div v-else-if="!file.blobUrl" class="canvas-state" role="status">
            <span class="spinner-mini" aria-hidden="true"></span>
            <span>{{ $t('files.loadingPreview') }}</span>
          </div>
          <div v-else class="canvas-image-viewport" :class="{ 'is-fit': imageZoomMode === 'fit' }" @dblclick="toggleImageFitActual">
            <div v-if="file.previewLoading" class="canvas-media-loading-overlay" role="status" aria-live="polite">
              <span class="spinner-mini" aria-hidden="true"></span>
              <span>{{ $t('files.loadingPreview') }}</span>
            </div>
            <img
              :key="file.blobUrl"
              :src="file.blobUrl"
              :data-canvas-path="file.path"
              :data-canvas-url="file.blobUrl"
              :alt="file.name"
              class="canvas-image-el"
              :class="{ 'is-fit': imageZoomMode === 'fit' }"
              :style="imageZoomStyle"
              @load="onImageLoad"
              @error="onImageError"
              @click="openLightbox($event.currentTarget)"
            />
          </div>
        </div>
      </template>

      <!-- ===================== VIDEO CANVAS ===================== -->
      <template v-else-if="canvasKind === 'video'">
        <div v-if="showHeader" class="canvas-toolbar" role="toolbar">
          <div class="canvas-toolbar-group">
            <div v-if="mediaNav" class="canvas-media-nav-inline">
              <button
                type="button"
                class="canvas-tool-btn canvas-tool-icon"
                :title="tr('creation.canvas.backToGrid', 'Back to grid')"
                :aria-label="tr('creation.canvas.backToGrid', 'Back to grid')"
                @click="$emit('media-back')"
              >←</button>
              <span class="canvas-media-nav-name" :title="file.name">{{ file.name }}</span>
              <span class="canvas-zoom-readout">{{ (mediaNav.index ?? 0) + 1 }} / {{ mediaNav.total ?? 1 }}</span>
              <button
                type="button"
                class="canvas-tool-btn canvas-tool-compact"
                :disabled="(mediaNav.index ?? 0) <= 0"
                @click="$emit('media-prev')"
              >‹</button>
              <button
                type="button"
                class="canvas-tool-btn canvas-tool-compact"
                :disabled="(mediaNav.index ?? 0) >= (mediaNav.total ?? 1) - 1"
                @click="$emit('media-next')"
              >›</button>
            </div>
          </div>

          <div class="canvas-toolbar-group canvas-toolbar-right">
            <button
              type="button"
              class="canvas-tool-btn"
              @click="addVideoMarker"
            >+ {{ $t('creation.canvas.addBookmark') }}</button>

            <button
              type="button"
              class="canvas-tool-btn canvas-ref-btn"
              @click="referenceVideoAtCurrentTime"
            >
              <span aria-hidden="true">✦</span>
              <span>{{ $t('creation.canvas.referenceAtTime') }} @ {{ currentTimeLabel }}</span>
            </button>

            <div class="canvas-popover-wrap" @click.stop>
              <button
                type="button"
                class="canvas-tool-btn canvas-tool-icon"
                :class="{ active: moreMenuOpen }"
                :aria-expanded="moreMenuOpen"
                :title="tr('creation.canvas.moreActions', 'More actions')"
                :aria-label="tr('creation.canvas.moreActions', 'More actions')"
                @click="toggleMoreMenu"
              >···</button>

              <div v-if="moreMenuOpen" class="canvas-more-menu" role="menu">
                <button
                  type="button"
                  role="menuitem"
                  class="canvas-tool-btn"
                  @click="$emit('download'); closeAllMenus()"
                >{{ $t('files.download') }}</button>
                <button
                  v-if="showOpenInFiles"
                  type="button"
                  role="menuitem"
                  class="canvas-tool-btn"
                  @click="$emit('open-in-files'); closeAllMenus()"
                >{{ $t('creation.canvas.openInFiles') }}</button>
                <button
                  v-if="showPromoteFolder"
                  type="button"
                  role="menuitem"
                  class="canvas-tool-btn"
                  @click="$emit('promote-folder'); closeAllMenus()"
                >{{ $t('creation.canvas.promoteFolder') }}</button>
              </div>
            </div>
          </div>
        </div>

        <div class="canvas-video-stage">
          <div v-if="file.previewError" class="canvas-state canvas-state-error" role="alert">
            <span>{{ file.previewError }}</span>
          </div>
          <div v-else-if="!file.blobUrl" class="canvas-state" role="status">
            <span class="spinner-mini" aria-hidden="true"></span>
            <span>{{ $t('files.loadingPreview') }}</span>
          </div>
          <template v-else>
            <div class="canvas-video-player-wrap">
              <div v-if="file.previewLoading" class="canvas-media-loading-overlay" role="status" aria-live="polite">
                <span class="spinner-mini" aria-hidden="true"></span>
                <span>{{ $t('files.loadingPreview') }}</span>
              </div>
              <video
                ref="videoRef"
                :key="file.blobUrl"
                :src="file.blobUrl"
                :data-canvas-path="file.path"
                :data-canvas-url="file.blobUrl"
                :aria-label="file.name"
                class="canvas-video-el"
                controls
                preload="metadata"
                playsinline
                @timeupdate="onVideoTimeUpdate"
                @loadedmetadata="onVideoLoadedMetadata"
                @loadeddata="onVideoMediaLoad"
                @canplay="onVideoMediaLoad"
                @error="onVideoMediaError"
                @ratechange="onVideoRateChange"
              ></video>
            </div>

            <div v-if="videoMarkers.length > 0" class="canvas-video-markers">
              <div
                v-for="marker in videoMarkers"
                :key="marker.id"
                class="canvas-video-marker"
              >
                <button
                  type="button"
                  class="canvas-marker-jump"
                  @click="seekToMarker(marker)"
                >
                  <span class="canvas-marker-time">{{ marker.label }}</span>
                </button>
                <button
                  type="button"
                  class="canvas-marker-action"
                  @click="referenceVideoMarker(marker)"
                  :title="$t('creation.canvas.referenceAtTime') + ' @ ' + marker.label"
                  :aria-label="$t('creation.canvas.referenceAtTime') + ' @ ' + marker.label"
                >✦</button>
                <button
                  type="button"
                  class="canvas-marker-action canvas-marker-remove"
                  @click="removeVideoMarker(marker.id)"
                  :title="$t('common.delete')"
                  :aria-label="$t('common.delete')"
                >×</button>
              </div>
            </div>
          </template>
        </div>
      </template>
    </div>
  `,
  setup(props, { emit }) {
    const t = Vue.inject('t', key => key);
    const tr = (key, fallback, params) => {
      const translated = typeof t === 'function' ? t(key, params) : key;
      if (translated && translated !== key) return translated;
      let text = fallback ?? key;
      if (params && typeof text === 'string') {
        for (const [k, v] of Object.entries(params)) {
          text = text.replace(new RegExp(`\\{${k}\\}`, 'g'), String(v));
        }
      }
      return text;
    };

    const creationsStore = useSafeCreationsStore();
    const versionsStore = (() => { try { return useCreationDocVersionsStore(); } catch { return null; } })();
    const chatStore = (() => { try { return useChatStore(); } catch { return null; } })();
    const workflowStatuses = Array.isArray(DOC_WORKFLOW_STATUSES) && DOC_WORKFLOW_STATUSES.length > 0
      ? DOC_WORKFLOW_STATUSES
      : FALLBACK_DOC_STATUSES;
    const normalizedDocStatus = Vue.computed(() => (
      workflowStatuses.includes(props.docStatus) ? props.docStatus : 'draft'
    ));
    const docStatusLabel = (status) => {
      if (status === 'final') return tr('creation.docStatus.final', 'Final');
      if (status === 'review') return tr('creation.docStatus.review', 'In Review');
      return tr('creation.docStatus.draft', 'Draft');
    };

    const isChinese = Vue.computed(() => getLocale() === 'zh-CN');
    const diskConflictMessage = Vue.computed(() => isChinese.value
      ? '磁盘上的文件在你开始编辑后发生了变化。重新加载会丢弃草稿，覆盖则会替换磁盘上的版本。'
      : 'The file on disk changed since you started editing. Reloading discards your draft; overwriting replaces the version on disk.');
    const reloadFromDiskLabel = Vue.computed(() => isChinese.value ? '从磁盘重新加载' : 'Reload from disk');
    const overwriteDiskLabel = Vue.computed(() => isChinese.value ? '覆盖磁盘文件' : 'Overwrite disk');
    const hasDiskConflict = Vue.computed(() => Boolean(props.file?.diskChangedToBinary
      || props.file?.diskChangedOnDisk || props.file?.unconfirmedApply || props.file?.bindingMismatch || props.file?.probingDisk));
    const saveBlocked = Vue.computed(() => props.saving || hasDiskConflict.value);
    const isReviewSyncBlocked = Vue.computed(() => {
      if (!props.agentId || !props.creationId || !persistedDocKey.value) return false;
      return Boolean(
        creationsStore?.isDocReviewRefreshing?.(props.agentId, props.creationId, persistedDocKey.value)
        || creationsStore?.isDocReviewStale?.(props.agentId, props.creationId, persistedDocKey.value),
      );
    });
    const finalSaveBlocked = Vue.computed(() => props.file?.isDirty || hasDiskConflict.value || isReviewSyncBlocked.value);
    const canvasKind = Vue.computed(() => isCanvasSupportedFile(props.file));
    const binaryDocument = Vue.computed(() => canvasKind.value === 'doc' && (props.isBinary || isBinaryDocument(props.file)));
    const isMarkdown = Vue.computed(() => MARKDOWN_EXTS.has(getExtension(props.file)));
    const isSvgText = Vue.computed(() => (
      getExtension(props.file) === '.svg'
      && (!props.file?.fileType || props.file.fileType === 'text')
    ));

    // --- Toolbar Popover / Menu state ---
    const statusMenuOpen = Vue.ref(false);
    const moreMenuOpen = Vue.ref(false);
    const studyMenuOpen = Vue.ref(false);
    const tocOpen = Vue.ref(false);
    const activeHeadingIndex = Vue.ref(0);
    const tocListRef = Vue.ref(null);

    const closeAllMenus = () => {
      statusMenuOpen.value = false;
      moreMenuOpen.value = false;
      studyMenuOpen.value = false;
      tocOpen.value = false;
    };

    const updateActiveHeading = () => {
      if (docMode.value !== 'read') return;
      const scrollEl = docScrollRef.value;
      const container = readerContentRef.value;
      if (!scrollEl || !container || !scrollEl.clientHeight || headings.value.length === 0) return;
      const nodes = container.querySelectorAll('h1, h2, h3, h4');
      if (!nodes.length) return;
      const scrollTop = scrollEl.getBoundingClientRect().top;
      let current = 0;
      for (let i = 0; i < nodes.length; i += 1) {
        const rect = nodes[i].getBoundingClientRect();
        if (rect.top - scrollTop <= 48) {
          current = i;
        } else {
          break;
        }
      }
      activeHeadingIndex.value = Math.min(current, headings.value.length - 1);
    };

    const toggleTocMenu = () => {
      const next = !tocOpen.value;
      closeAllMenus();
      tocOpen.value = next;
      if (next) {
        updateActiveHeading();
        Vue.nextTick(() => {
          const activeEl = tocListRef.value?.querySelector?.('.canvas-toc-item.active');
          activeEl?.scrollIntoView?.({ block: 'nearest' });
        });
      }
    };

    const toggleStudyMenu = () => {
      const next = !studyMenuOpen.value;
      closeAllMenus();
      studyMenuOpen.value = next;
    };

    const canvasNotice = Vue.ref('');
    let canvasNoticeTimer = null;
    const showCanvasNotice = (message) => {
      canvasNotice.value = String(message || '');
      clearTimeout(canvasNoticeTimer);
      if (canvasNotice.value) {
        canvasNoticeTimer = setTimeout(() => {
          canvasNotice.value = '';
        }, 2800);
      }
    };

    const studyQaPanel = Vue.reactive({
      visible: false,
      actionId: '',
      preset: '',
      title: '',
      trigger: 0,
    });

    const closeStudyQaPanel = () => {
      studyQaPanel.visible = false;
    };

    const triggerStudyAction = (actionId) => {
      closeAllMenus();
      const action = STUDY_ASSISTANT_ACTIONS.find(a => a.id === actionId);
      const label = action ? tr(action.labelKey, action.id) : actionId;
      let chatStore = null;
      try { chatStore = useChatStore(); } catch { chatStore = null; }
      const canRunQa = Boolean(props.agentId)
        && Boolean(action?.qaPreset)
        && typeof creationsStore?.startReadingQa === 'function'
        && isAgentAiCapable(chatStore, props.agentId);
      if (canRunQa) {
        studyQaPanel.actionId = actionId;
        studyQaPanel.preset = action.qaPreset;
        studyQaPanel.title = label;
        studyQaPanel.visible = true;
        studyQaPanel.trigger += 1;
        return;
      }
      const prompt = buildStudyActionPrompt({
        action: actionId,
        fileName: props.file?.name || '',
        locale: getLocale(),
      });
      const ref = addCanvasContextRef(props.routeKey, {
        kind: 'doc',
        filePath: props.file?.path || '',
        fileName: props.file?.name || '',
        snippet: prompt,
      });
      showCanvasNotice(tr('creation.study.actionQueued', 'Study request added to Session'));
      emit('referenced', ref);
    };

    const onQaSendToSession = (detail = {}) => {
      const isDoc = detail.scope === 'document';
      let snippet = '';
      if (isDoc && studyQaPanel.actionId) {
        const basePrompt = buildStudyActionPrompt({
          action: studyQaPanel.actionId,
          fileName: props.file?.name || '',
          locale: getLocale(),
        });
        const extras = [];
        if (detail.question) extras.push(`关注点：${String(detail.question).trim()}`);
        if (detail.answer) extras.push(`参考结果：\n${String(detail.answer).trim()}`);
        snippet = (extras.length ? `${basePrompt}\n\n${extras.join('\n\n')}` : basePrompt).slice(0, 800);
      } else {
        const parts = [];
        if (detail.selectedText) parts.push(`「${String(detail.selectedText).trim()}」`);
        if (detail.question) parts.push(`问题：${String(detail.question).trim()}`);
        if (detail.answer) parts.push(`AI 初步解答：\n${String(detail.answer).trim()}`);
        snippet = parts.join('\n\n').slice(0, 800);
      }
      const ref = addCanvasContextRef(props.routeKey, {
        kind: 'doc',
        filePath: props.file?.path || '',
        fileName: props.file?.name || '',
        snippet,
        ...(isDoc ? {} : { lineStart: selectionBar.lineStart, lineEnd: selectionBar.lineEnd }),
      });
      if (isDoc) {
        closeStudyQaPanel();
        showCanvasNotice(tr('creation.study.actionQueued', 'Study request added to Session'));
      } else {
        closeSelectionPopover();
        showCanvasNotice(tr('creation.readingQa.quotedNotice', 'Added to session input'));
      }
      emit('referenced', ref);
    };

    const toggleStatusMenu = () => {
      const next = !statusMenuOpen.value;
      closeAllMenus();
      statusMenuOpen.value = next;
    };

    const toggleMoreMenu = () => {
      const next = !moreMenuOpen.value;
      closeAllMenus();
      moreMenuOpen.value = next;
    };

    const selectDocStatus = (status) => {
      closeAllMenus();
      if (status === 'final' && finalSaveBlocked.value) return;
      if (status && status !== normalizedDocStatus.value) {
        emit('update:doc-status', status);
      }
    };

    const onDocumentClick = () => {
      closeAllMenus();
    };

    const onDocumentKeydown = (e) => {
      if (e.key === 'Escape') {
        closeAllMenus();
      }
    };

    if (typeof document !== 'undefined') {
      document.addEventListener('click', onDocumentClick);
      document.addEventListener('keydown', onDocumentKeydown);
    }

    // --- Document state ---
    const docMode = Vue.ref(props.defaultDocMode === 'edit' ? 'edit' : 'read');
    const reviewOpen = Vue.ref(false);
    const versionsOpen = Vue.ref(false);
    const versionsNarrowTab = Vue.ref('draft');
    const versionsTriggerRef = Vue.ref(null);
    const reviewSelection = Vue.ref(null);
    const undoSnapshot = Vue.ref(null);
    const undoInFlight = Vue.ref(false);
    let mounted = true;
    const applyConflictNotice = Vue.ref('');
    const reopenedAnnotation = Vue.ref(null);
    const popoverLocked = Vue.ref(false);
    const DOC_FONT_SIZE_KEY = 'yeaft.canvas.docFontSize';
    const DOC_FONT_MIN = 12;
    const DOC_FONT_MAX = 24;
    const loadInitialFontSize = () => {
      try {
        if (typeof localStorage !== 'undefined') {
          const saved = Number(localStorage.getItem(DOC_FONT_SIZE_KEY));
          if (Number.isFinite(saved) && saved >= DOC_FONT_MIN && saved <= DOC_FONT_MAX) {
            return Math.round(saved);
          }
        }
      } catch { /* ignore storage errors */ }
      return 16;
    };
    const docFontSize = Vue.ref(loadInitialFontSize());
    const docScrollRef = Vue.ref(null);
    const readerContentRef = Vue.ref(null);
    const editorRef = Vue.ref(null);
    const selectionBar = Vue.reactive({
      visible: false,
      top: 0,
      left: 0,
      text: '',
      rawStart: null,
      rawEnd: null,
      ambiguous: false,
      lineStart: undefined,
      lineEnd: undefined,
    });
    const editorSelection = Vue.reactive({
      visible: false,
      top: 12,
      left: 16,
      text: '',
      rawStart: null,
      rawEnd: null,
      ambiguous: false,
      lineStart: undefined,
      lineEnd: undefined,
    });

    const reviewFilePath = Vue.computed(() => props.file?.relPath || props.file?.path || '');
    const persistedDocKey = Vue.computed(() => (
      props.persistedDocPath !== undefined ? props.persistedDocPath : reviewFilePath.value
    ));

    const showVersionsButton = Vue.computed(() => Boolean(
      props.creationId
      && props.bindingRevision
      && persistedDocKey.value
      && supportsCreationDocVersions(chatStore, props.agentId),
    ));

    const docVersionCount = Vue.computed(() => {
      if (!showVersionsButton.value) return 0;
      const b = versionsStore?.getBucket?.(props.agentId, props.creationId, props.bindingRevision, persistedDocKey.value);
      return Array.isArray(b?.versions) ? b.versions.length : 0;
    });

    const openAnnotationCount = Vue.computed(() => {
      if (!props.agentId || !props.creationId || !persistedDocKey.value) return 0;
      if (typeof creationsStore?.getDocReview === 'function') {
        const review = creationsStore.getDocReview(props.agentId, props.creationId, persistedDocKey.value);
        if (review && Array.isArray(review.annotations)) {
          return review.annotations.filter(a => (a.status || 'open') === 'open').length;
        }
      }
      if (typeof creationsStore?.getDocState === 'function') {
        const state = creationsStore.getDocState(props.agentId, props.creationId, persistedDocKey.value);
        if (state && typeof state.openReviewCount === 'number') return state.openReviewCount;
      }
      return 0;
    });

    const wordCount = Vue.computed(() => countWords(props.file?.content || ''));
    const headings = Vue.computed(() => (
      isMarkdown.value ? extractHeadings(props.file?.content || '') : []
    ));

    const renderDocument = (content, resolveMediaUrl = props.resolveMediaUrl, inert = false, tokens = null) => {
      if (binaryDocument.value || typeof content !== 'string' || !content) return '';
      if (isMarkdown.value) {
        let rawHtml = '';
        try {
          if (typeof marked !== 'undefined' && typeof marked.parse === 'function') {
            rawHtml = tokens ? marked.parser(tokens) : marked.parse(content);
          } else {
            rawHtml = `<pre>${escapeHtml(content)}</pre>`;
          }
        } catch {
          rawHtml = `<pre>${escapeHtml(content)}</pre>`;
        }
        const cleanHtml = sanitizeCreationHtml(rawHtml);
        return rewriteRelativeMarkdownNodes(cleanHtml, props.file?.path || '', resolveMediaUrl, inert);
      }
      // Plain text (.txt): preserve paragraphs and line breaks safely
      const paragraphs = content
        .split(/\r?\n\r?\n/)
        .map(block => `<p>${escapeHtml(block).replace(/\r?\n/g, '<br>')}</p>`)
        .join('');
      return sanitizeCreationHtml(paragraphs);
    };
    const sanitizedDocHtml = Vue.computed(() => {
      // Reactive dependency so Markdown re-renders when parent finishes loading workspace previews
      void props.mediaUrlVersion;
      return renderDocument(props.file?.content);
    });
    const readerProbe = reader => {
      // A probe may modify a Markdown URL boundary. Resolve only previews
      // already rendered for this reader; never dispatch new thumbnail work.
      const previews = new Map(Array.from(reader.querySelectorAll('img[data-workspace-src]'), img =>
        [img.getAttribute('data-workspace-src'), img.getAttribute('src')]));
      return (content, tokens) => renderDocument(content, path => previews.get(path), true, tokens);
    };

    const onMarkdownClick = (event) => {
      const target = event?.target?.closest?.('[data-workspace-href], [data-workspace-src]');
      if (!target) return;
      const targetPath = target.getAttribute('data-workspace-href') || target.getAttribute('data-workspace-src') || '';
      if (!targetPath) return;
      event.preventDefault();
      const kind = isCanvasSupportedFile(targetPath) || 'other';
      emit('open-relative-link', { targetPath, rawHref: targetPath, kind });
    };

    const assignHeadingAnchors = () => {
      const el = readerContentRef.value;
      if (!el) return;
      const nodes = el.querySelectorAll('h1, h2, h3, h4');
      nodes.forEach((node, index) => {
        node.id = `canvas-h-${index}`;
      });
    };

    Vue.watch([sanitizedDocHtml, docMode], () => {
      if (docMode.value === 'read') {
        Vue.nextTick(assignHeadingAnchors);
      }
    }, { immediate: true });

    // Clipboard actions require a visible workspace. Its staged chat reference
    // can outlive collapse so the user can reach the composer on narrow screens.
    const canCaptureCopySelection = Vue.computed(() => Boolean(props.selectionScope && props.selectionCopyEnabled));
    const copySnapshot = Vue.shallowRef(null);
    const clearCopySelection = () => { copySnapshot.value = null; };
    const copyableSelection = Vue.computed(() => Boolean(
      canCaptureCopySelection.value && copySnapshot.value?.mode === docMode.value
      && (docMode.value === 'read' ? selectionBar.visible : editorSelection.visible)
    ));
    // A reload can replace the source DOM at the same path, even with identical
    // content. Copy stays unavailable until the user makes a fresh selection.
    Vue.watch([
      () => props.routeKey, () => props.selectionScope, () => props.file?.path, docMode, canCaptureCopySelection,
      () => props.file?.content, () => props.file?.loading, () => props.file?.loadError, binaryDocument,
      () => canCaptureCopySelection.value && docMode.value === 'read' ? sanitizedDocHtml.value : '',
    ], clearCopySelection, { flush: 'sync' });

    const checkReaderCopySelection = () => {
      const snapshot = copySnapshot.value;
      if (snapshot?.mode !== 'read') return;
      const selection = window.getSelection?.();
      const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
      if (!range || range.collapsed || range.startContainer !== snapshot.startNode || range.endContainer !== snapshot.endNode
        || range.startOffset !== snapshot.start || range.endOffset !== snapshot.end) clearCopySelection();
    };
    Vue.onMounted(() => document.addEventListener('selectionchange', checkReaderCopySelection));

    const stagedSelection = Vue.shallowRef(null);
    const canKeepEditorSelection = Vue.computed(() => Boolean(
      docMode.value === 'edit' && copyableSelection.value && stagedSelection.value?.id
      && getCanvasContextRefs(props.routeKey).some(item => item.automatic && item.id === stagedSelection.value.id)
    ));
    let copyAttempt = 0;
    const checkedCopySelection = () => {
      if (!copyableSelection.value) return null;
      checkReaderCopySelection();
      const snapshot = copySnapshot.value;
      if (snapshot?.mode === 'edit') {
        const editor = editorRef.value;
        if (!editor || editor !== snapshot.editor || editor.selectionStart !== snapshot.start
          || editor.selectionEnd !== snapshot.end || editor.value.slice(snapshot.start, snapshot.end) !== snapshot.text) {
          clearCopySelection();
          return null;
        }
      }
      return snapshot;
    };
    const removeStagedRef = () => {
      const current = stagedSelection.value;
      if (current?.id) removeCanvasContextRef(current.routeKey, current.id);
    };
    const copyActiveSelection = async () => {
      const snapshot = checkedCopySelection();
      if (!snapshot) return;
      const { text } = snapshot;
      const attempt = ++copyAttempt;

      // Copy is not a chat action. Remove only the automatic quote and retain
      // its selection fingerprint so a duplicate native event cannot restore it.
      removeStagedRef();

      let copied = false;
      try {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(text);
          copied = true;
        } else {
          // Plain HTTP deployments have no Clipboard API. Use the native copy
          // event during this click, without changing the selection or focus.
          const onCopy = event => {
            if (!event.clipboardData) return;
            event.clipboardData.setData('text/plain', text);
            event.preventDefault();
            copied = true;
          };
          document.addEventListener('copy', onCopy, true);
          try { copied = document.execCommand('copy') && copied; }
          finally { document.removeEventListener('copy', onCopy, true); }
        }
      } catch { copied = false; }

      if (mounted && attempt === copyAttempt && snapshot === copySnapshot.value) {
        showCanvasNotice(copied ? tr('common.copied', 'Copied') : tr('creation.canvas.selectionCopyFailed',
          'Could not access the clipboard. Select the text again and use your system’s copy command.'));
      }
    };
    const clearStagedSelection = () => {
      removeStagedRef();
      stagedSelection.value = null;
    };
    const stageSelection = (selection) => {
      const routeKey = props.routeKey;
      if (!props.selectionScope || !props.creationId || !routeKey || !props.file?.path) return;
      const { text: snippet, rawStart, rawEnd, lineStart, lineEnd } = selection;
      const before = selection.before ?? (Number.isInteger(rawStart)
        ? props.file.content.slice(Math.max(0, rawStart - 1000), rawStart) : '');
      const after = selection.after ?? (Number.isInteger(rawEnd)
        ? props.file.content.slice(rawEnd, rawEnd + 1000) : '');
      const previous = stagedSelection.value;
      // Mouseup, keyup, and native select can all report the same range. Do not
      // recreate a chip the user removed or whose message was already sent.
      if (previous?.routeKey === routeKey && previous.rawStart === rawStart
        && previous.rawEnd === rawEnd && previous.snippet === snippet
        && previous.before === before && previous.after === after) return;
      const ref = stageCanvasSelection(routeKey, {
        kind: 'doc', filePath: props.file.path, fileName: props.file.name, snippet, rawStart, rawEnd, lineStart, lineEnd, before, after,
      });
      stagedSelection.value = { routeKey, id: ref?.id, rawStart, rawEnd, snippet, before, after };
    };
    Vue.watch(() => [props.routeKey, props.selectionScope, props.creationId, props.file?.content],
      clearStagedSelection, { flush: 'sync' });

    const hideSelectionBar = () => {
      selectionBar.visible = false;
      selectionBar.text = '';
      if (copySnapshot.value?.mode === 'read') clearCopySelection();
      selectionBar.rawStart = null;
      selectionBar.rawEnd = null;
      selectionBar.ambiguous = false;
      selectionBar.lineStart = undefined;
      selectionBar.lineEnd = undefined;
    };

    const hideEditorSelection = () => {
      editorSelection.visible = false;
      editorSelection.text = '';
      if (copySnapshot.value?.mode === 'edit') clearCopySelection();
      editorSelection.rawStart = null;
      editorSelection.rawEnd = null;
      editorSelection.ambiguous = false;
      editorSelection.lineStart = undefined;
      editorSelection.lineEnd = undefined;
    };

    const closeSelectionPopover = () => {
      popoverLocked.value = false;
      hideSelectionBar();
      editorSelection.visible = false;
    };

    const onDocScroll = () => {
      if (docMode.value === 'read' && !popoverLocked.value) {
        hideSelectionBar();
      }
      if (tocOpen.value) {
        updateActiveHeading();
      }
      rememberDocPosition();
    };

    const setDocMode = (mode, { focusEditor = true } = {}) => {
      if (binaryDocument.value) return;
      if (docMode.value !== mode) clearStagedSelection();
      docMode.value = mode;
      hideSelectionBar();
      hideEditorSelection();
      if (mode === 'edit' && focusEditor) {
        Vue.nextTick(() => editorRef.value?.focus());
      }
    };

    const adjustFontSize = (delta) => {
      const next = Math.max(DOC_FONT_MIN, Math.min(DOC_FONT_MAX, docFontSize.value + delta));
      docFontSize.value = next;
      try {
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem(DOC_FONT_SIZE_KEY, String(next));
        }
      } catch { /* ignore storage errors */ }
    };

    const jumpToHeading = (heading) => {
      activeHeadingIndex.value = heading.index;
      tocOpen.value = false;
      if (docMode.value === 'read') {
        const container = readerContentRef.value;
        if (!container) return;
        const target = container.querySelector(`#canvas-h-${heading.index}`)
          || container.querySelectorAll('h1, h2, h3, h4')[heading.index];
        target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        return;
      }
      const textarea = editorRef.value;
      if (!textarea) return;
      const lines = String(props.file?.content || '').split(/\r?\n/);
      let offset = 0;
      const targetLineIdx = Math.max(0, Math.min(lines.length - 1, heading.line - 1));
      for (let i = 0; i < targetLineIdx; i += 1) {
        offset += lines[i].length + 1;
      }
      textarea.focus();
      textarea.setSelectionRange(offset, offset + (lines[targetLineIdx]?.length || 0));
      const approxLineHeight = docFontSize.value * 1.75;
      if (docScrollRef.value) {
        docScrollRef.value.scrollTop = Math.max(0, targetLineIdx * approxLineHeight - 48);
      }
    };

    const jumpToLine = (lineNumber) => {
      const targetLine = Number(lineNumber);
      if (!Number.isFinite(targetLine) || targetLine < 1) return;
      const lines = String(props.file?.content || '').split(/\r?\n/);
      const targetLineIdx = Math.max(0, Math.min(lines.length - 1, Math.floor(targetLine) - 1));

      if (docMode.value === 'edit') {
        const textarea = editorRef.value;
        if (!textarea) return;
        let offset = 0;
        for (let i = 0; i < targetLineIdx; i += 1) {
          offset += lines[i].length + 1;
        }
        textarea.focus();
        textarea.setSelectionRange(offset, offset + (lines[targetLineIdx]?.length || 0));
        const approxLineHeight = docFontSize.value * 1.75;
        if (docScrollRef.value) {
          docScrollRef.value.scrollTop = Math.max(0, targetLineIdx * approxLineHeight - 48);
        }
        return;
      }

      const scrollEl = docScrollRef.value;
      const container = readerContentRef.value;
      if (!scrollEl || !container) return;
      const probe = (lines[targetLineIdx] || '').replace(/^[#>*\-\d.\s]+/, '').trim().slice(0, 48);
      if (probe) {
        const blocks = container.querySelectorAll('p, li, h1, h2, h3, h4, blockquote, pre');
        for (const block of blocks) {
          if ((block.textContent || '').includes(probe)) {
            block.scrollIntoView({ behavior: 'smooth', block: 'center' });
            return;
          }
        }
      }
      const ratio = lines.length > 1 ? targetLineIdx / (lines.length - 1) : 0;
      scrollEl.scrollTo?.({
        top: Math.max(0, ratio * Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight)),
        behavior: 'smooth',
      });
    };

    const disambiguateReaderOccurrence = (rawContent, occurrences, container, range) => {
      if (occurrences.length <= 1 || !container || !range || typeof document === 'undefined') {
        return occurrences;
      }
      try {
        const prefixRange = document.createRange();
        prefixRange.setStart(container, 0);
        prefixRange.setEnd(range.startContainer, range.startOffset);
        const domPrefix = prefixRange.toString().replace(/\s+/g, ' ').trim();

        const suffixRange = document.createRange();
        suffixRange.setStart(range.endContainer, range.endOffset);
        suffixRange.setEnd(container, container.childNodes.length);
        const domSuffix = suffixRange.toString().replace(/\s+/g, ' ').trim();

        const prefixProbe = domPrefix.slice(-24).trim();
        const suffixProbe = domSuffix.slice(0, 24).trim();
        const matchPrefix = (occ) => {
          if (!prefixProbe) return false;
          const rawBefore = rawContent.slice(Math.max(0, occ.rawStart - 160), occ.rawStart)
            .replace(/\s+/g, ' ')
            .trim();
          return rawBefore.endsWith(prefixProbe) || rawBefore.includes(prefixProbe);
        };
        const matchSuffix = (occ) => {
          if (!suffixProbe) return false;
          const rawAfter = rawContent.slice(occ.rawEnd, Math.min(rawContent.length, occ.rawEnd + 160))
            .replace(/\s+/g, ' ')
            .trim();
          return rawAfter.startsWith(suffixProbe) || rawAfter.includes(suffixProbe);
        };

        if (prefixProbe && suffixProbe) {
          const both = occurrences.filter(occ => matchPrefix(occ) && matchSuffix(occ));
          if (both.length === 1) return both;
        }
        if (prefixProbe.length >= 4) {
          const byPrefix = occurrences.filter(matchPrefix);
          if (byPrefix.length === 1) return byPrefix;
        }
        if (suffixProbe.length >= 4) {
          const bySuffix = occurrences.filter(matchSuffix);
          if (bySuffix.length === 1) return bySuffix;
        }
      } catch {
        // ignore DOM Range disambiguation errors
      }
      return occurrences;
    };

    const onReaderSelectionChange = () => {
      if (docMode.value !== 'read') return;
      const sel = typeof window !== 'undefined' ? window.getSelection?.() : null;
      const container = readerContentRef.value;
      const scrollEl = docScrollRef.value;
      if (!sel || sel.isCollapsed || !container || !scrollEl) {
        clearStagedSelection();
        hideSelectionBar();
        return;
      }
      const copyText = sel.toString();
      const text = copyText.trim();
      if (!text) {
        clearStagedSelection();
        hideSelectionBar();
        return;
      }
      const anchorIn = container.contains(sel.anchorNode);
      const focusIn = container.contains(sel.focusNode);
      if (!anchorIn || !focusIn) {
        clearStagedSelection();
        hideSelectionBar();
        return;
      }
      try {
        const range = sel.getRangeAt(0);
        const rect = range.getBoundingClientRect();
        const scrollRect = scrollEl.getBoundingClientRect();
        const top = Math.max(8, rect.top - scrollRect.top + scrollEl.scrollTop - 44);
        const centerX = rect.left - scrollRect.left + rect.width / 2;
        const popW = Math.min(420, Math.max(240, scrollRect.width - 16));
        const left = Math.max(8, Math.min(scrollRect.width - popW - 8, centerX - popW / 2));

        const rawContent = props.file?.content || '';
        const MAX_DISAMBIGUATE_CANDIDATES = 50;
        const allOccurrences = findNormalizedOccurrences(rawContent, text, {
          maxMatches: MAX_DISAMBIGUATE_CANDIDATES + 1,
        });
        let resolvedText = text;
        let rawStart = null;
        let rawEnd = null;
        let lineStart;
        let lineEnd;
        let ambiguous = false;

        if (allOccurrences.length === 1) {
          const occ = allOccurrences[0];
          rawStart = occ.rawStart;
          rawEnd = occ.rawEnd;
          resolvedText = rawContent.slice(rawStart, rawEnd);
          ({ lineStart, lineEnd } = lineRangeFromOffsets(rawContent, rawStart, rawEnd));
        } else if (allOccurrences.length > 1 && allOccurrences.length <= MAX_DISAMBIGUATE_CANDIDATES) {
          const narrowed = disambiguateReaderOccurrence(rawContent, allOccurrences, container, range);
          if (narrowed.length === 1) {
            const occ = narrowed[0];
            rawStart = occ.rawStart;
            rawEnd = occ.rawEnd;
            resolvedText = rawContent.slice(rawStart, rawEnd);
            ({ lineStart, lineEnd } = lineRangeFromOffsets(rawContent, rawStart, rawEnd));
          } else {
            ambiguous = true;
            rawStart = null;
            rawEnd = null;
          }
        } else if (allOccurrences.length > MAX_DISAMBIGUATE_CANDIDATES) {
          ambiguous = true;
          rawStart = null;
          rawEnd = null;
        } else {
          ambiguous = true;
        }

        // Guard against Read-mode Markdown selections matching hidden link/image
        // destination/title syntax (`](...)`), reference definitions, or HTML tags.
        if (
          isMarkdown.value
          && !ambiguous
          && Number.isInteger(rawStart)
          && Number.isInteger(rawEnd)
          && isInsideHiddenMarkdownSyntax(rawContent, rawStart, rawEnd)
        ) {
          ambiguous = true;
        }
        if (ambiguous) {
          rawStart = null;
          rawEnd = null;
          lineStart = undefined;
          lineEnd = undefined;
          resolvedText = text;
        }

        selectionBar.top = top;
        selectionBar.left = left;
        selectionBar.text = resolvedText;
        selectionBar.rawStart = rawStart;
        selectionBar.rawEnd = rawEnd;
        selectionBar.ambiguous = ambiguous;
        selectionBar.lineStart = lineStart;
        selectionBar.lineEnd = lineEnd;
        selectionBar.visible = true;
        if (canCaptureCopySelection.value) {
          copySnapshot.value = {
            mode: 'read', text: copyText, startNode: range.startContainer, endNode: range.endContainer,
            start: range.startOffset, end: range.endOffset,
          };
        }
        if (props.selectionScope) {
          // The rendered range is authoritative for chat context. A literal
          // source match may be a different occurrence when Markdown renders
          // formatting between the selected words. Don't claim source lines.
          const before = document.createRange();
          before.selectNodeContents(container);
          before.setEnd(range.startContainer, range.startOffset);
          const after = document.createRange();
          after.selectNodeContents(container);
          after.setStart(range.endContainer, range.endOffset);
          stageSelection({ text, before: before.toString().slice(-1000), after: after.toString().slice(0, 1000) });
        }
      } catch {
        if (!popoverLocked.value) hideSelectionBar();
      }
    };

    const quoteReaderSelection = () => {
      const snippet = selectionBar.text.trim();
      if (!snippet) return;
      const { lineStart, lineEnd } = selectionBar;
      clearStagedSelection();
      const ref = addCanvasContextRef(props.routeKey, {
        kind: 'doc',
        filePath: props.file?.path || '',
        fileName: props.file?.name || '',
        snippet,
        lineStart,
        lineEnd,
      });
      if (typeof window !== 'undefined') {
        window.getSelection?.()?.removeAllRanges?.();
      }
      hideSelectionBar();
      showCanvasNotice(tr('creation.readingQa.quotedNotice', 'Added to session input'));
      emit('referenced', ref);
    };

    const quoteActiveSelection = () => {
      if (docMode.value === 'read' && selectionBar.visible && selectionBar.text) {
        quoteReaderSelection();
        return;
      }
      if (docMode.value === 'edit' && editorSelection.text) {
        if (props.selectionScope) {
          const snapshot = checkedCopySelection();
          if (!snapshot || !canKeepEditorSelection.value) return;
          const { routeKey, id } = stagedSelection.value;
          const result = retainCanvasSelection(routeKey, id);
          if (result === 'limit') {
            showCanvasNotice(tr('creation.canvas.keepSelectionLimit',
              'You can keep {count} selections. The current selection can still be sent.', { count: MAX_RETAINED_SELECTIONS }));
          } else if (result === 'retained') {
            // The retained reference belongs to the composer now, not to the
            // native editor selection. Return focus so another range can be selected.
            stagedSelection.value = null;
            hideEditorSelection();
            snapshot.editor.setSelectionRange(snapshot.end, snapshot.end);
            snapshot.editor.focus({ preventScroll: true });
            showCanvasNotice(tr('creation.canvas.selectionKept', 'Selection kept. Select another or send a message.'));
          }
          return;
        }
        clearStagedSelection();
        const ref = addCanvasContextRef(props.routeKey, {
          kind: 'doc',
          filePath: props.file?.path || '',
          fileName: props.file?.name || '',
          snippet: editorSelection.text,
          lineStart: editorSelection.lineStart,
          lineEnd: editorSelection.lineEnd,
        });
        editorSelection.visible = false;
        emit('referenced', ref);
      }
    };

    // Vue's text v-model leaves the textarea value alone during an IME composition.
    const editableContent = Vue.computed({
      get: () => {
        const raw = props.file?.content || '';
        return writing.supported ? raw.replace(/\r\n?/g, '\n') : raw;
      },
      set: value => {
        if (!binaryDocument.value) emit('update:content', writing.supported
          ? spliceEditorInput(props.file.content || '', value, writing.takeInputHint()) : value);
      },
    });
    let composingFile = null;
    const setEditorComposing = (composing) => {
      if (composing && !composingFile) {
        composingFile = props.file;
        emit('composition-change', true, composingFile);
      } else if (!composing && composingFile) {
        emit('composition-change', false, composingFile);
        composingFile = null;
      }
    };
    Vue.watch(() => [props.file, docMode.value], () => setEditorComposing(false));

    const onEditorKeydown = (event) => {
      if (binaryDocument.value || event.isComposing) return;
      if (writing.desk?.ready && (event.ctrlKey || event.metaKey) && event.altKey && event.code === 'KeyM') {
        event.preventDefault();
        addComment();
        return;
      }
      writing.keydown(event);
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        if (!saveBlocked.value) emit('save');
      }
    };

    const onEditorSelectionChange = (event) => {
      if (composingFile || event?.isComposing) return;
      captureEditorCaret();
      const textarea = editorRef.value;
      if (!textarea) return;
      const startNorm = textarea.selectionStart ?? 0;
      const endNorm = textarea.selectionEnd ?? 0;
      if (endNorm <= startNorm) {
        writing.selected(event);
        clearStagedSelection();
        hideEditorSelection();
        return;
      }
      const rawContent = props.file?.content || '';
      const rawStart0 = normalizedOffsetToRawOffset(rawContent, startNorm);
      const rawEnd0 = normalizedOffsetToRawOffset(rawContent, endNorm);
      const rawSlice = rawContent.slice(rawStart0, rawEnd0);
      if (!rawSlice.trim()) {
        // A whitespace selection is neither the last passage nor an insertion caret.
        writing.target = null;
        writing.cursor = false;
        clearStagedSelection();
        hideEditorSelection();
        return;
      }
      const leadingWs = rawSlice.length - rawSlice.trimStart().length;
      const trailingWs = rawSlice.length - rawSlice.trimEnd().length;
      const rawStart = rawStart0 + leadingWs;
      const rawEnd = rawEnd0 - trailingWs;
      const text = rawContent.slice(rawStart, rawEnd);
      if (!text) {
        clearStagedSelection();
        hideEditorSelection();
        return;
      }
      const { lineStart, lineEnd } = lineRangeFromOffsets(rawContent, rawStart, rawEnd);
      const scrollEl = docScrollRef.value;
      const scrollTop = scrollEl?.scrollTop || 0;
      const width = scrollEl?.clientWidth || 420;
      const popW = Math.min(420, Math.max(240, width - 16));
      editorSelection.text = text;
      editorSelection.rawStart = rawStart;
      editorSelection.rawEnd = rawEnd;
      editorSelection.ambiguous = false;
      editorSelection.lineStart = lineStart;
      editorSelection.lineEnd = lineEnd;
      editorSelection.top = scrollTop + 12;
      editorSelection.left = Math.max(8, Math.min(width - popW - 8, (width - popW) / 2));
      editorSelection.visible = true;
      if (canCaptureCopySelection.value) {
        copySnapshot.value = {
          mode: 'edit', text: textarea.value.slice(startNorm, endNorm), editor: textarea, start: startNorm, end: endNorm,
        };
      }
      stageSelection(editorSelection);
      writing.selected(event);
    };

    const chapterSupported = Vue.computed(() => !!chatStore?.agents?.find(a => a.id === props.agentId)?.capabilities?.includes('creation_comment_review'));
    const inline = useInlineCanvas({ props, emit, chatStore, docMode, persistedDocKey, editorRef, editorSelection,
      docScrollRef, readerContentRef, sanitizedDocHtml, readerProbe, docFontSize, closeSelectionPopover, clearStagedSelection,
      onEditorSelectionChange, normalizedOffsetToRawOffset, showCanvasNotice });
    const writing = Vue.reactive(inline);
    const focusWriting = Vue.ref(false);
    const pairReference = Vue.shallowRef(null);
    const clearPairReference = () => { pairReference.value = null; };
    const pairScope = Vue.computed(() => JSON.stringify([props.routeKey, props.selectionScope, props.agentId,
      props.creationId, props.bindingRevision, props.file?.path, persistedDocKey.value, props.modelSessionId]));
    Vue.watch(pairScope, clearPairReference, { flush: 'sync' });
    const pairCanQuote = Vue.computed(() => Boolean(props.selectionScope && props.creationId && props.routeKey
      && props.routeKey === workbenchRouteKey(chatStore?.activeSessionRoute)
      && canvasKind.value === 'doc' && !binaryDocument.value && !props.file.loading && !props.file.loadError
      && writing.desk?.ready && !writing.desk.syncError && !writing.desk.blocked()));
    const pairCanCompare = Vue.computed(() => pairCanQuote.value && !!props.modelSessionId && !!persistedDocKey.value
      && typeof props.file.content === 'string' && !props.file.composingCount && !props.file.bindingMismatch);
    const pairCanUse = Vue.computed(() => pairCanCompare.value && !!props.modelSessionId && writing.supported
      && !!writing.desk?.ready && !writing.desk.blocked());
    Vue.watch(() => workbenchRouteKey(chatStore?.activeSessionRoute), clearPairReference, { flush: 'sync' });
    Vue.watch(() => props.workspaceFiles, files => {
      if (pairReference.value && !pairSource(pairReference.value, files, props.file.path)) clearPairReference();
    });
    function getPairReference() {
      const ref = pairReference.value;
      return mounted && pairCanUse.value && ref?.scope === pairScope.value
        && pairSource(ref, props.workspaceFiles, props.file.path) ? ref : null;
    }
    function claimPairReference(ref) {
      if (getPairReference() !== ref) return false;
      clearPairReference();
      return true;
    }
    function pairFeedback(result, message, params) {
      showCanvasNotice(t(`pairAI.${result.ok ? message : result.reason}`, params));
      if (result.ref) emit('referenced', result.ref);
      return result;
    }
    function pairGuard(source) {
      const scope = pairScope.value;
      const desk = writing.desk;
      const valid = () => mounted && scope === pairScope.value && desk === writing.desk && pairCanQuote.value
        && !!pairSource(source, props.workspaceFiles, props.file.path) && desk.permitsPairReference(source.relPath);
      return { valid, async verify() {
        if (!valid()) return false;
        try { await desk.verify(); } catch { return false; }
        return valid();
      } };
    }
    const stagedPairQuotes = new Map();
    const clearPairQuotes = () => {
      for (const [id, item] of stagedPairQuotes) removeCanvasContextRef(item.route, id);
      stagedPairQuotes.clear();
    };
    Vue.watch(pairScope, clearPairQuotes, { flush: 'sync' });
    Vue.onBeforeUnmount(clearPairQuotes);
    Vue.onDeactivated(clearPairQuotes);
    async function pairQuote(input) {
      if (!mounted || !pairCanQuote.value) return pairFeedback({ ok: false, reason: 'unavailable' });
      const source = pairSource(input, props.workspaceFiles, props.file.path);
      if (!source) return pairFeedback({ ok: false, reason: 'invalidSource' });
      const guard = pairGuard(source);
      if (!await guard.verify()) return pairFeedback({ ok: false, reason: 'referenceDenied' });
      const route = props.routeKey;
      const result = stagePairQuote(route, source, guard);
      if (result.ok) {
        for (const id of stagedPairQuotes.keys()) {
          if (!getCanvasContextRefs(route).some(item => item.id === id)) stagedPairQuotes.delete(id);
        }
        stagedPairQuotes.set(result.ref.id, { route });
      }
      return pairFeedback(result, 'quoted', { count: PAIR_QUOTE_LIMIT });
    }
    function pairUse(input) {
      if (!mounted || !pairCanUse.value) return pairFeedback({ ok: false, reason: 'unavailable' });
      const source = pairSource(input, props.workspaceFiles, props.file.path);
      if (!source) return pairFeedback({ ok: false, reason: 'invalidSource' });
      if (pairBytes(source.text) > PAIR_INLINE_BYTES || pairBytes(source.relPath) > 1024) {
        return pairFeedback({ ok: false, reason: 'inlineLimit' }, '', { count: PAIR_INLINE_BYTES / 1024 });
      }
      if (!writing.desk.permitsPairReference(source.relPath)) return pairFeedback({ ok: false, reason: 'referenceDenied' });
      pairReference.value = { ...source, scope: pairScope.value };
      return pairFeedback({ ok: true }, 'used');
    }
    async function pairCompare(input, signal) {
      const mode = input?.mode;
      if (!mounted || !pairCanCompare.value || !['missing', 'drift', 'bridge', 'remaining', 'reverse'].includes(mode)) return;
      const source = pairSource(input, props.workspaceFiles, props.file.path);
      const selectedText = props.file.content;
      if (!source || !pairText(selectedText) || !selectedText.trim()) return;
      const references = comparisonReferences(source.text);
      if (!references || pairBytes(selectedText) > 32 * 1024) return { error: 'compareLimit' };
      const guard = pairGuard(source);
      if (!await guard.verify()) return { error: 'referenceDenied' };
      if (signal.aborted || !guard.valid() || props.file.content !== selectedText) return;
      const desk = writing.desk;
      const id = Symbol('pair-analysis');
      const cancel = () => desk.stopJob(id);
      signal.addEventListener('abort', cancel, { once: true });
      try {
        const text = await desk.generate({ id, mode: 'diagnose', selectedText, references,
          instruction: t('pairAI.' + mode + 'Prompt') + ' ' + t('pairAI.compareRule') });
        if (!signal.aborted && guard.valid() && props.file.content === selectedText) return { text };
      } finally { signal.removeEventListener('abort', cancel); }
    }
    // Verify the source candidate against the actual rendered Range. A single
    // literal match elsewhere is not evidence (e.g. Rain **falls**. / Rain falls.).
    // Probe an inert render only on explicit comment creation, not on selection.
    function matchesReader(span) {
      const container = readerContentRef.value, selection = window.getSelection();
      if (!container || !selection?.rangeCount || selection.isCollapsed) return false;
      const range = selection.getRangeAt(0);
      if (!container.contains(range.commonAncestorContainer)) return false;
      const selected = range.toString(), label = selected.trim();
      if (!label || label !== span.original.replace(/\r\n?/g, '\n')) return false;
      const prefix = document.createRange();
      prefix.selectNodeContents(container);
      prefix.setEnd(range.startContainer, range.startOffset);
      const offset = prefix.toString().length + selected.length - selected.trimStart().length;
      const source = props.file.content, text = container.textContent;
      const marker = '\uE000';
      if (source.includes(marker) || text.includes(marker)) return false;
      const probe = document.createElement('template');
      probe.innerHTML = readerProbe(container)(source.slice(0, span.start) + marker + span.original + marker + source.slice(span.end));
      return probe.content.textContent === text.slice(0, offset) + marker + label + marker + text.slice(offset + label.length);
    }
    function addComment() {
      const span = docMode.value === 'read' ? { start: selectionBar.rawStart, end: selectionBar.rawEnd, original: selectionBar.text } : writing.capture();
      if (!Number.isInteger(span?.start) || !span.original.trim() || props.file.content.slice(span.start, span.end) !== span.original
        || (docMode.value === 'read' && !matchesReader(span))) {
        return showCanvasNotice(t('creation.writing.commentRange'));
      }
      focusWriting.value = false;
      clearStagedSelection();
      writing.desk?.beginComment(span);
    }
    async function toggleComments(review = false) {
      const desk = writing.desk;
      if (!desk?.ready && (review || !desk?.syncError)) return;
      if (!review && desk.open && desk.commentsOpen && !focusWriting.value) return desk.close();
      focusWriting.value = false;
      if (review) reviewOpen.value = false;
      // Preserve the compact editor management path on small screens. A wide
      // canvas can reveal the comment rail without leaving the reader.
      if (docMode.value !== 'edit' && (review || canvasWidth.value <= 720)) {
        setDocMode('edit', { focusEditor: false });
        await Vue.nextTick();
      }
      if (desk !== writing.desk) return;
      desk.showComments();
      if (review) void desk.reviseComments();
    }
    Vue.watch([() => writing.key, docMode], () => { focusWriting.value = false; });
    Vue.watch(() => [inline.desk.value?.open, inline.desk.value?.state?.board?.open], ([queue, board], old) => {
      if ((queue && !old[0]) || (board && !old[1])) focusWriting.value = false;
    });

    const activePopoverVisible = Vue.computed(() => (
      (docMode.value === 'read' && selectionBar.visible && !!selectionBar.text)
      || (docMode.value === 'edit' && editorSelection.visible && !!editorSelection.text)
    ));
    const activePopoverTop = Vue.computed(() => (
      docMode.value === 'read' ? selectionBar.top : editorSelection.top
    ));
    const activePopoverLeft = Vue.computed(() => (
      docMode.value === 'read' ? selectionBar.left : editorSelection.left
    ));
    const activePopoverText = Vue.computed(() => (
      docMode.value === 'read' ? selectionBar.text : editorSelection.text
    ));
    const activePopoverRawStart = Vue.computed(() => (
      docMode.value === 'read' ? selectionBar.rawStart : editorSelection.rawStart
    ));
    const activePopoverRawEnd = Vue.computed(() => (
      docMode.value === 'read' ? selectionBar.rawEnd : editorSelection.rawEnd
    ));
    const activePopoverAmbiguous = Vue.computed(() => (
      docMode.value === 'read' ? selectionBar.ambiguous : editorSelection.ambiguous
    ));
    const activePopoverLineStart = Vue.computed(() => (
      docMode.value === 'read' ? selectionBar.lineStart : editorSelection.lineStart
    ));
    const activePopoverLineEnd = Vue.computed(() => (
      docMode.value === 'read' ? selectionBar.lineEnd : editorSelection.lineEnd
    ));

    const hasActiveDocSelection = Vue.computed(() => (
      (docMode.value === 'read' && selectionBar.visible && !!selectionBar.text)
      || (docMode.value === 'edit' && !!editorSelection.text)
    ));

    // Invalidate one-shot Undo immediately if content diverges after replacement
    Vue.watch(() => props.file?.content, (newContent) => {
      if (undoSnapshot.value && newContent !== undoSnapshot.value.expectedPostContent) {
        undoSnapshot.value = null;
      }
    });

    const previewContentMutation = (anchor, selection) => {
      const prevContent = props.file?.content || '';
      const docPath = reviewFilePath.value;
      const stale = { applied: false, reason: 'stale', prevContent, docPath };
      if (binaryDocument.value) return stale;
      if (selection && (selection.content !== prevContent || selection.docPath !== docPath)) return stale;
      // Intersect both constraints: search only in the verified selection, and on
      // the annotation's document lines (adjusted to that selection's origin).
      const searchContent = selection ? prevContent.slice(selection.rawStart, selection.rawEnd) : prevContent;
      if (selection && Number.isInteger(anchor.lineStart) && anchor.lineStart < selection.lineStart) return stale;
      const searchAnchor = selection && Number.isInteger(anchor.lineStart) ? {
        ...anchor,
        lineStart: anchor.lineStart - selection.lineStart + 1,
        lineEnd: Number.isInteger(anchor.lineEnd) ? anchor.lineEnd - selection.lineStart + 1 : undefined,
      } : anchor;
      const result = applyTextReplacement(searchContent, searchAnchor);
      if (!result.applied) return { ...stale, reason: result.reason };
      const nextContent = selection
        ? prevContent.slice(0, selection.rawStart) + result.content + prevContent.slice(selection.rawEnd)
        : result.content;
      return { applied: true, prevContent, nextContent, docPath };
    };

    const publishContentMutation = (preview, meta = {}) => {
      if (!preview.applied) return preview;
      if (!writing.guard()) return { applied: false, reason: 'stale' };
      const { prevContent, nextContent, docPath } = preview;
      if (!mounted || binaryDocument.value || docPath !== reviewFilePath.value || prevContent !== (props.file?.content || '')) {
        return { applied: false, reason: 'stale' };
      }
      applyConflictNotice.value = '';
      if (nextContent !== prevContent) {
        undoSnapshot.value = {
          docPath,
          persistedDocPath: persistedDocKey.value,
          agentId: props.agentId,
          creationId: props.creationId,
          prevContent,
          expectedPostContent: nextContent,
          annotationId: meta.annotationId || null,
          isDurable: Boolean(meta.isDurable),
          reviewJobId: meta.reviewJobId || '',
          label: tr('creation.canvas.replacedNotice', 'Passage replaced'),
        };
        if (writing.supported) emit('update:content', nextContent, []);
        else emit('update:content', nextContent);
      }
      return preview;
    };

    const applyInlineReplacement = (payload) => {
      if (!payload) return { applied: false, reason: 'stale' };
      const res = publishContentMutation(previewContentMutation({
        originalText: payload.originalText,
        revisedText: payload.revisedText,
        rawStart: payload.rawStart,
        rawEnd: payload.rawEnd,
        lineStart: payload.lineStart,
        lineEnd: payload.lineEnd,
      }));
      if (!res.applied) {
        applyConflictNotice.value = tr(
          'creation.canvas.applyConflict',
          'Document changed since selection; cannot safely apply this replacement.',
        );
      }
      if (typeof window !== 'undefined') {
        window.getSelection?.()?.removeAllRanges?.();
      }
      popoverLocked.value = false;
      hideSelectionBar();
      hideEditorSelection();
      return res;
    };

    const previewReviewAnnotationFix = (ann, selection) => previewContentMutation({
      originalText: ann?.suggestedReplacement ? ann.quote : '',
      revisedText: ann?.suggestedReplacement,
      lineStart: ann?.lineStart,
      lineEnd: ann?.lineEnd,
    }, selection);

    const applyReviewAnnotation = (ann, { precomputed, selection, ...meta } = {}) => (
      publishContentMutation(precomputed || previewReviewAnnotationFix(ann, selection), {
        ...meta,
        annotationId: ann?.id,
      })
    );

    const undoLastReplacement = async () => {
      const snap = undoSnapshot.value;
      if (!snap || undoInFlight.value || !writing.guard()) return;
      const sameDocument = () => mounted && reviewFilePath.value === snap.docPath
        && persistedDocKey.value === snap.persistedDocPath
        && props.agentId === snap.agentId && props.creationId === snap.creationId;
      const canRestore = () => sameDocument() && undoSnapshot.value === snap
        && props.file?.content === snap.expectedPostContent;
      if (!canRestore()) {
        undoSnapshot.value = null;
        return;
      }
      const restore = () => {
        if (!canRestore() || !writing.guard()) return false;
        if (writing.supported) emit('update:content', snap.prevContent, []);
        else emit('update:content', snap.prevContent);
        undoSnapshot.value = null;
        return true;
      };

      if (snap.isDurable && snap.annotationId) {
        if (creationsStore?.isDocReviewRefreshing?.(snap.agentId, snap.creationId, snap.persistedDocPath)
          || creationsStore?.isDocReviewStale?.(snap.agentId, snap.creationId, snap.persistedDocPath)) {
          applyConflictNotice.value = tr('creation.review.refreshFailed', 'Failed to sync latest review state; retry sync before continuing.');
          return;
        }
        const resolve = status => creationsStore.resolveReviewAnnotation(
          snap.agentId, snap.creationId, snap.persistedDocPath, snap.annotationId, status,
        );
        undoInFlight.value = true;
        try {
          await resolve('open');
          if (!restore()) await resolve('accepted').catch(() => {});
        } catch {
          if (sameDocument()) {
            applyConflictNotice.value = tr('creation.review.reopenFailed', 'Could not reopen the review item. Undo was cancelled; the text is unchanged.');
          }
        } finally {
          undoInFlight.value = false;
        }
        return;
      }

      if (restore() && snap.annotationId) {
        reopenedAnnotation.value = {
          id: snap.annotationId,
          annotationId: snap.annotationId,
          nonce: Date.now() + Math.random(),
        };
      }
    };

    // Track verified main-editor caret / selection range before blur so picking
    // from a reference version inserts at the exact confirmed spot without
    // relying on stale offsets.
    const savedCaret = Vue.ref(null);
    const captureEditorCaret = () => {
      if (docMode.value !== 'edit') return;
      const textarea = editorRef.value;
      if (!textarea) return;
      const startNorm = textarea.selectionStart ?? 0;
      const endNorm = textarea.selectionEnd ?? 0;
      const rawContent = props.file?.content || '';
      const rawStart = normalizedOffsetToRawOffset(rawContent, startNorm);
      const rawEnd = normalizedOffsetToRawOffset(rawContent, endNorm);
      savedCaret.value = {
        routeKey: props.routeKey,
        bindingRevision: props.bindingRevision,
        filePath: reviewFilePath.value,
        bufferVersion: props.file?.bufferVersion ?? null,
        content: rawContent,
        rawStart,
        rawEnd,
      };
    };
    const isSavedCaretCurrent = () => {
      const c = savedCaret.value;
      if (!c || docMode.value !== 'edit') return false;
      return c.routeKey === props.routeKey
        && c.bindingRevision === props.bindingRevision
        && c.filePath === reviewFilePath.value
        && c.content === (props.file?.content || '')
        && (c.bufferVersion == null || c.bufferVersion === (props.file?.bufferVersion ?? null));
    };
    const editorCursorValid = Vue.computed(() => isSavedCaretCurrent());
    const editorSelectionValid = Vue.computed(() => Boolean(
      isSavedCaretCurrent() && savedCaret.value && savedCaret.value.rawEnd > savedCaret.value.rawStart,
    ));
    const activeEditorRangeForVersions = Vue.computed(() => (
      editorSelectionValid.value ? { rawStart: savedCaret.value.rawStart, rawEnd: savedCaret.value.rawEnd } : null
    ));
    const editorPickBlocked = Vue.computed(() => Boolean(
      binaryDocument.value || props.versionApplyInFlight || props.file?.composingCount > 0 || props.file?.loading,
    ));

    const readingSelectionForVersions = Vue.ref(null);
    const panelFocusBatch = Vue.ref(null);
    let panelFocusSeq = 0;
    const compareStageOpen = Vue.ref(false);
    const compareBatchKey = Vue.ref('');

    const liveCompareBatch = Vue.computed(() => {
      if (!compareStageOpen.value || !compareBatchKey.value || !versionsStore) return null;
      const bucket = versionsStore.getBucket?.(props.agentId, props.creationId, props.bindingRevision, persistedDocKey.value);
      const groups = groupVersionsIntoBatches(bucket?.versions || []);
      return groups.find(g => g.key === compareBatchKey.value || g.batchId === compareBatchKey.value) || null;
    });
    const compareStageVisible = Vue.computed(() => Boolean(
      showVersionsButton.value && compareStageOpen.value && liveCompareBatch.value,
    ));
    // The outline navigates the document the stage covers; close it rather than leave it buried.
    Vue.watch(compareStageVisible, (visible) => {
      if (visible) tocOpen.value = false;
    });

    // Measure the actual canvas (not the viewport): the file tree and chat
    // can both resize independently. Never persist a temporary width clamp.
    const paneId = `creation-canvas-${Vue.getCurrentInstance()?.uid}`;
    const canvasWidth = Vue.ref(0);
    Vue.watch(docScrollRef, (el, _, cleanup) => {
      const layout = el?.parentElement;
      if (!layout || !props.creationId || typeof ResizeObserver === 'undefined') return;
      const measure = () => { canvasWidth.value = layout.clientWidth; };
      const observer = new ResizeObserver(measure);
      observer.observe(layout);
      measure();
      cleanup(() => observer.disconnect());
    });
    const sideKey = Vue.computed(() => props.resumeViewKey && `${props.resumeViewKey}:canvas-widths`);
    const sideSizes = Vue.ref({});
    Vue.watch(sideKey, key => { sideSizes.value = readCreationResume(key) || {}; }, { immediate: true });
    const stackKey = Vue.computed(() => props.resumeViewKey && `${props.resumeViewKey}:canvas-stack-heights`);
    const stackSizes = Vue.ref({});
    Vue.watch(stackKey, key => { stackSizes.value = readCreationResume(key) || {}; }, { immediate: true });
    const panes = Vue.computed(() => {
      const desk = inline.desk.value;
      const rail = writing.supported && !compareStageVisible.value && (docMode.value === 'edit'
        ? !!(desk?.open || (desk?.ready && desk.state.board.open)) : !!(desk?.open && desk.commentsOpen));
      const side = reviewOpen.value ? 'review' : showVersionsButton.value && versionsOpen.value ? 'versions' : '';
      const wide = !!props.creationId && canvasWidth.value > 720 && !focusWriting.value && !compareStageVisible.value;
      const available = canvasWidth.value - 340;
      const stack = wide && rail && !!side && available < 660;
      const both = rail && side && !stack;
      const preferred = sideSizes.value[side];
      const sideWidth = Math.max(300, Math.min(720, available - (both ? 248 : 0),
        Number.isInteger(preferred) ? preferred : side === 'review' ? 340 : 440));
      const railMax = Math.min(660, available - (both ? sideWidth : 0));
      const width = Math.max(248, Math.min(railMax, Number(desk?.state.board.width) || 340));
      const sideMax = Math.min(720, available - (both ? width : 0));
      const style = wide ? { width: `${stack ? width : sideWidth}px`, minWidth: '0', maxWidth: 'none', boxSizing: 'border-box' } : null;
      const savedHeight = stackSizes.value[side];
      const stackSize = Number.isInteger(savedHeight) ? savedHeight : stackSplit.defaultSize;
      const stackStyle = stack ? paneSplitStyle(stackSize, stackSplit) : null;
      return { wide, rail, side, stack, width, railMax, sideWidth, sideMax, style, stackSize, stackStyle };
    });
    const pairToolsOpen = Vue.computed(() => compareStageVisible.value
      || (!focusWriting.value && Boolean(panes.value.rail || panes.value.side)));
    function collapsePairTools() {
      const desk = inline.desk.value;
      desk?.close();
      if (desk?.ready && desk.state.board.open) desk.state.board.open = false;
      reviewOpen.value = false;
      closeVersionsPanel(false);
    }
    function resizeSide(width) {
      sideSizes.value[panes.value.side] = width;
      writeCreationResume(sideKey.value, sideSizes.value);
    }
    function resizeStack(height) {
      const { stack, side } = panes.value;
      if (!stack) return;
      stackSizes.value[side] = height;
      writeCreationResume(stackKey.value, stackSizes.value);
    }

    const toggleVersions = () => {
      if (versionsOpen.value) {
        closeVersionsPanel();
        return;
      }
      reviewOpen.value = false;
      versionsNarrowTab.value = 'reference';
      versionsOpen.value = true;
    };

    const closeVersionsPanel = (focusTrigger = true) => {
      versionsOpen.value = false;
      compareStageOpen.value = false;
      compareBatchKey.value = '';
      versionsNarrowTab.value = 'draft';
      if (focusTrigger) Vue.nextTick(() => versionsTriggerRef.value?.focus?.());
    };

    const onReadingMultiModelRewrite = () => {
      const content = props.file?.content || '';
      const rawStart = activePopoverRawStart.value;
      const rawEnd = activePopoverRawEnd.value;
      const selectedText = activePopoverText.value || '';
      if (!activePopoverAmbiguous.value && Number.isInteger(rawStart) && Number.isInteger(rawEnd) && rawEnd > rawStart && rawEnd <= content.length) {
        readingSelectionForVersions.value = { rawStart, rawEnd, text: content.slice(rawStart, rawEnd), exact: true };
      } else {
        const located = locateSelectionInRawMarkdown(content, selectedText);
        if (located) {
          readingSelectionForVersions.value = {
            rawStart: located.rawStart,
            rawEnd: located.rawEnd,
            text: located.matchedText,
            exact: located.exact,
          };
        } else {
          readingSelectionForVersions.value = null;
          showCanvasNotice(tr('creation.versions.readingSelectionFallbackDoc', 'Selection spanned complex formatting; switch to Edit mode to pick exact range, or rewrite whole doc.'));
        }
      }
      closeSelectionPopover();
      reviewOpen.value = false;
      versionsNarrowTab.value = 'reference';
      versionsOpen.value = true;
      panelFocusSeq += 1;
      panelFocusBatch.value = { seq: panelFocusSeq, openSubPanel: 'generate' };
    };

    const onOpenCompareStage = ({ batch } = {}) => {
      if (!batch?.key && !batch?.batchId) return;
      compareBatchKey.value = batch.key || batch.batchId;
      compareStageOpen.value = true;
    };

    const closeCompareStage = () => {
      compareStageOpen.value = false;
      compareBatchKey.value = '';
    };

    // --- One-click Compare & merge entry ---
    const fuseDraftRev = Vue.ref(0);
    const rememberedBatchKey = Vue.ref('');
    const fuseDraftKeyFor = batchKey => (
      props.resumeViewKey && persistedDocKey.value && batchKey
        ? `${props.resumeViewKey}:fusion:${JSON.stringify([persistedDocKey.value, batchKey])}`
        : ''
    );
    const reviewableBatches = Vue.computed(() => {
      if (!showVersionsButton.value || !versionsStore) return [];
      const bucket = versionsStore.getBucket?.(props.agentId, props.creationId, props.bindingRevision, persistedDocKey.value);
      return groupVersionsIntoBatches(bucket?.versions || [])
        .filter(group => group.kind === 'batch' && group.versions.length >= 2);
    });
    // The batch last worked on wins; otherwise the newest one.
    const fuseEntryBatch = Vue.computed(() => {
      const groups = reviewableBatches.value;
      const remembered = rememberedBatchKey.value;
      return (remembered && groups.find(group => group.key === remembered || group.batchId === remembered)) || groups[0] || null;
    });
    const fuseEntryDraft = Vue.computed(() => {
      void fuseDraftRev.value;
      const key = fuseEntryBatch.value ? fuseDraftKeyFor(fuseEntryBatch.value.key) : '';
      const draft = key ? loadFusionDraft(key) : null;
      return draft && !fusionStateIsEmpty(draft.state) ? draft : null;
    });
    const fuseEntryRunning = Vue.computed(() => Boolean(fuseEntryBatch.value?.versions.some(v => v?.status === 'running')));
    const fuseEntryBadge = Vue.computed(() => {
      const progress = fuseEntryDraft.value?.progress;
      if (progress?.total) return `${progress.done}/${progress.total}`;
      return String(fuseEntryBatch.value?.versions.filter(v => v?.status === 'ready').length || 0);
    });
    const toggleFuseStage = () => {
      if (compareStageOpen.value && liveCompareBatch.value) {
        closeCompareStage();
        return;
      }
      const batch = fuseEntryBatch.value;
      if (!batch) return;
      reviewOpen.value = false;
      closeAllMenus();
      onOpenCompareStage({ batch });
    };
    Vue.watch(liveCompareBatch, (batch) => {
      if (batch?.key) rememberedBatchKey.value = batch.key;
    });

    // Keep this document's version list live so the entry knows about new batches
    // without opening the Versions panel first.
    let docVersionsScopeKey = '';
    Vue.watch(
      () => [showVersionsButton.value, props.agentId, props.creationId, props.bindingRevision, persistedDocKey.value],
      ([enabled, agentId, creationId, bindingRevision, filePath]) => {
        if (docVersionsScopeKey) {
          versionsStore?.unregisterOpenScope?.(docVersionsScopeKey);
          docVersionsScopeKey = '';
        }
        if (!enabled || !versionsStore) return;
        docVersionsScopeKey = versionsStore.registerOpenScope?.(agentId, creationId, bindingRevision, filePath) || '';
        Promise.resolve(versionsStore.loadVersions?.(agentId, creationId, bindingRevision, filePath)).catch(() => {});
      },
      { immediate: true },
    );
    Vue.onBeforeUnmount(() => {
      if (docVersionsScopeKey) versionsStore?.unregisterOpenScope?.(docVersionsScopeKey);
      docVersionsScopeKey = '';
    });

    const onContinueDocVersion = async (ver) => {
      if (!ver?.id || !versionsStore || !props.agentId || !props.creationId || !props.bindingRevision || !persistedDocKey.value) return;
      try {
        const res = await versionsStore.continueVersion(
          props.agentId, props.creationId, props.bindingRevision, persistedDocKey.value, ver.id,
          { locale: getLocale() },
        );
        if (res) {
          const reviewBatchId = res.versions?.[0]?.reviewBatchId || res.batchId;
          if (reviewBatchId) onOpenCompareStage({ batch: { batchId: reviewBatchId } });
          showCanvasNotice(isRetryableDocVersion(ver)
            ? tr('creation.versions.retryingNotice', 'Retrying candidate…')
            : tr('creation.versions.continuingNotice', 'Continuing generation…'));
        }
      } catch (err) {
        showCanvasNotice(err?.errorCode === 'unsupported_capability'
          ? tr('creation.versions.enhancedUpgrade', 'Upgrade the Agent to use reference files, presets, or retry and continue candidates.')
          : err?.message || tr('creation.versions.generateFailed', 'Failed to resume version generation'));
      }
    };

    const onCancelCompareVersion = async (versionId) => {
      if (!versionId || !versionsStore) return;
      try {
        await versionsStore.cancelVersion(props.agentId, props.creationId, props.bindingRevision, persistedDocKey.value, versionId);
      } catch (err) {
        showCanvasNotice(err?.message || tr('creation.versions.cancelFailed', 'Failed to cancel'));
      }
    };

    const onSaveFusedVersion = async ({ label, content: fusedContent } = {}) => {
      if (!versionsStore || typeof fusedContent !== 'string') return;
      try {
        await versionsStore.createManualVersion(
          props.agentId, props.creationId, props.bindingRevision, persistedDocKey.value,
          { label: label || tr('creation.versions.fusedLabelPrefix', 'Merged'), content: fusedContent },
        );
        showCanvasNotice(tr('creation.versions.fusedSavedNotice', 'Merged draft saved as a new version.'));
      } catch (err) {
        showCanvasNotice(err?.message || tr('creation.versions.saveFailed', 'Failed to save version'));
      }
    };

    const captureApplyView = () => ({
      agentId: props.agentId,
      creationId: props.creationId,
      bindingRevision: props.bindingRevision,
      filePath: persistedDocKey.value,
      routeKey: props.routeKey,
      content: props.file?.content || '',
      baseContentHash: props.file?.baseContentHash || '',
      bufferVersion: props.file?.bufferVersion,
    });

    const onApplyReviewedVersion = (detail) => {
      if (!writing.guard()) { detail.onDone?.(false, tr('creation.writing.guard')); return; }
      emit('apply-doc-version', { ...detail, reviewedView: captureApplyView() });
    };

    const onApplyFusedDraft = async ({ label, content: fusedContent, onApplied } = {}) => {
      if (!writing.guard()) return;
      if (!versionsStore || typeof fusedContent !== 'string') return;
      const reviewedView = captureApplyView();
      try {
        const created = await versionsStore.createManualVersion(
          reviewedView.agentId, reviewedView.creationId, reviewedView.bindingRevision, reviewedView.filePath,
          { label: label || tr('creation.versions.fusedLabelPrefix', 'Merged'), content: fusedContent },
        );
        if (!created?.version?.id) throw new Error('Failed to stage merged version');
        if (!writing.guard()) return;
        emit('apply-doc-version', {
          version: created.version,
          reviewedView,
          onDone: (ok, message) => {
            if (ok) {
              onApplied?.();
              fuseDraftRev.value += 1;
              closeCompareStage();
            }
            if (message) showCanvasNotice(message);
          },
        });
      } catch (err) {
        showCanvasNotice(err?.message || tr('creation.versions.applyFailed', 'Failed to apply merged draft'));
      }
    };

    // --- Resume: mode is per workspace; panels, merge stage and reading
    // position are per document, so returning continues where work stopped.
    const MAX_RESUMED_DOCS = 40;
    const docResumeOf = (saved, filePath) => {
      const entry = saved?.docs?.[filePath];
      if (entry && typeof entry === 'object') return entry;
      if (saved?.filePath !== filePath) return null;
      // Earlier format: one document, the stage only reopened with the panel.
      const batchKey = typeof saved.batchKey === 'string' ? saved.batchKey : '';
      return { versionsOpen: saved.versionsOpen === true, compareOpen: saved.versionsOpen === true && Boolean(batchKey), batchKey };
    };
    const writeDocResume = (key, filePath, patch) => {
      if (!key || !filePath) return;
      const saved = readCreationResume(key) || {};
      const docs = saved.docs && typeof saved.docs === 'object' && !Array.isArray(saved.docs) ? { ...saved.docs } : {};
      docs[filePath] = { ...(docs[filePath] || docResumeOf(saved, filePath) || {}), ...patch, at: Date.now() };
      const names = Object.keys(docs);
      if (names.length > MAX_RESUMED_DOCS) {
        names.sort((a, b) => (Number(docs[a]?.at) || 0) - (Number(docs[b]?.at) || 0))
          .slice(0, names.length - MAX_RESUMED_DOCS)
          .forEach((name) => { delete docs[name]; });
      }
      const { versionsOpen: _open, batchKey: _batch, ...rest } = saved;
      writeCreationResume(key, { ...rest, filePath, mode: docMode.value, docs });
    };

    let pendingDocPosition = null;
    let positionTimer = null;
    let positionTarget = null;
    const captureDocPosition = () => {
      const position = {};
      if (docScrollRef.value) position.readTop = Math.max(0, Math.round(docScrollRef.value.scrollTop || 0));
      const editor = editorRef.value;
      if (docMode.value === 'edit' && editor) {
        position.editTop = Math.max(0, Math.round(editor.scrollTop || 0));
        if (Number.isInteger(editor.selectionStart) && Number.isInteger(editor.selectionEnd)) {
          position.selStart = editor.selectionStart;
          position.selEnd = editor.selectionEnd;
        }
      }
      return position;
    };
    const flushDocPosition = () => {
      clearTimeout(positionTimer);
      positionTimer = null;
      const target = positionTarget;
      positionTarget = null;
      if (target?.position) writeDocResume(target.key, target.filePath, target.position);
    };
    const rememberDocPosition = () => {
      if (pendingDocPosition || !props.resumeViewKey || !persistedDocKey.value || props.file?.loading) return;
      positionTarget = { key: props.resumeViewKey, filePath: persistedDocKey.value, position: captureDocPosition() };
      clearTimeout(positionTimer);
      positionTimer = setTimeout(flushDocPosition, 400);
    };
    const applyPendingDocPosition = () => {
      const position = pendingDocPosition;
      if (!position || props.file?.loading || typeof props.file?.content !== 'string') return;
      Vue.nextTick(() => {
        if (pendingDocPosition !== position) return;
        pendingDocPosition = null;
        const editor = editorRef.value;
        if (docMode.value === 'edit' && editor) {
          const length = editor.value.length;
          if (Number.isInteger(position.selStart) && Number.isInteger(position.selEnd)
            && position.selStart <= position.selEnd && position.selEnd <= length) {
            try { editor.setSelectionRange(position.selStart, position.selEnd); } catch { /* detached */ }
          }
          if (Number.isFinite(position.editTop)) editor.scrollTop = position.editTop;
        }
        if (docScrollRef.value && Number.isFinite(position.readTop)) docScrollRef.value.scrollTop = position.readTop;
      });
    };

    Vue.watch(
      [() => props.agentId, () => props.creationId, () => props.bindingRevision, () => props.resumeViewKey, persistedDocKey],
      () => {
        flushDocPosition();
        readingSelectionForVersions.value = null;
        compareStageOpen.value = false;
        compareBatchKey.value = '';
        rememberedBatchKey.value = '';
        pendingDocPosition = null;
        if (!persistedDocKey.value) return;
        const saved = readCreationResume(props.resumeViewKey);
        // Only the current format records a deliberate mode; older entries saved
        // the previous Read default, so they fall back to `defaultDocMode`.
        if (saved?.docs && (saved.mode === 'edit' || saved.mode === 'read')) docMode.value = saved.mode;
        else if (saved) docMode.value = props.defaultDocMode === 'edit' ? 'edit' : 'read';
        const doc = docResumeOf(saved, persistedDocKey.value);
        reviewOpen.value = false;
        versionsOpen.value = doc?.versionsOpen === true;
        versionsNarrowTab.value = versionsOpen.value ? 'reference' : 'draft';
        const batchKey = typeof doc?.batchKey === 'string' ? doc.batchKey : '';
        rememberedBatchKey.value = batchKey;
        if (doc?.compareOpen === true && batchKey) {
          compareBatchKey.value = batchKey;
          compareStageOpen.value = true;
        }
        if (doc && (Number.isFinite(doc.readTop) || Number.isFinite(doc.editTop))) {
          pendingDocPosition = {
            readTop: doc.readTop, editTop: doc.editTop, selStart: doc.selStart, selEnd: doc.selEnd,
          };
          applyPendingDocPosition();
        }
      },
      { immediate: true },
    );
    Vue.watch([() => props.file?.loading, () => typeof props.file?.content === 'string', docMode], applyPendingDocPosition);

    Vue.watch(
      [() => props.resumeViewKey, persistedDocKey, docMode, versionsOpen, compareStageOpen, () => liveCompareBatch.value?.key || compareBatchKey.value],
      ([key, filePath, , open, compareOpen, batchKey], [previousKey]) => {
        if (!key || key !== previousKey || !filePath) return;
        const patch = { versionsOpen: open, compareOpen: Boolean(compareOpen && batchKey) };
        // Closing the stage keeps the batch so the entry resumes the same merge.
        if (batchKey) patch.batchKey = batchKey;
        writeDocResume(key, filePath, patch);
      },
      { flush: 'post' },
    );
    Vue.onMounted(() => window.addEventListener('pagehide', flushDocPosition));
    Vue.onBeforeUnmount(() => {
      window.removeEventListener('pagehide', flushDocPosition);
      flushDocPosition();
    });

    // React to external triggers (e.g. Session conversation launched a multi-model batch!)
    Vue.watch(
      () => props.externalFocusBatch?.seq,
      () => {
        const trigger = props.externalFocusBatch;
        if (!trigger || (trigger.filePath && trigger.filePath !== persistedDocKey.value)) return;
        closeCompareStage();
        reviewOpen.value = false;
        versionsNarrowTab.value = 'reference';
        versionsOpen.value = true;
        panelFocusSeq += 1;
        panelFocusBatch.value = { ...trigger, seq: panelFocusSeq };
        if (trigger.batchId && versionsStore) {
          void versionsStore.loadVersions(props.agentId, props.creationId, props.bindingRevision, persistedDocKey.value).catch(() => {});
        }
      },
      { immediate: true },
    );

    const onPickVersionExcerpt = (detail) => {
      if (!detail?.text || editorPickBlocked.value || hasDiskConflict.value) return;
      const prevContent = props.file?.content || '';
      const mode = detail.mode || 'append';
      if (mode === 'insert' && !editorCursorValid.value) {
        showCanvasNotice(tr('creation.versions.placeCursorFirst', 'Click in the editor to set a cursor position first'));
        return;
      }
      if (mode === 'replace' && !editorSelectionValid.value) {
        showCanvasNotice(tr('creation.versions.selectTargetFirst', 'Select text in the main draft to replace'));
        return;
      }
      const caret = savedCaret.value;
      const spliced = spliceExcerptIntoDocument(prevContent, detail.text, {
        mode,
        cursorStart: caret?.rawStart ?? prevContent.length,
        cursorEnd: caret?.rawEnd ?? prevContent.length,
      });
      if (spliced.content === prevContent) return;
      if (!writing.guard()) return;
      undoSnapshot.value = {
        docPath: reviewFilePath.value,
        persistedDocPath: persistedDocKey.value,
        agentId: props.agentId,
        creationId: props.creationId,
        prevContent,
        expectedPostContent: spliced.content,
        annotationId: null,
        isDurable: false,
        reviewJobId: '',
        label: tr('creation.versions.excerptAppliedNotice', 'Excerpt added to draft'),
      };
      if (writing.supported) emit('update:content', spliced.content, []);
      else emit('update:content', spliced.content);
      if (docMode.value !== 'edit') docMode.value = 'edit';
      savedCaret.value = {
        routeKey: props.routeKey,
        bindingRevision: props.bindingRevision,
        filePath: reviewFilePath.value,
        bufferVersion: null,
        content: spliced.content,
        rawStart: spliced.nextCursorEnd,
        rawEnd: spliced.nextCursorEnd,
      };
      showCanvasNotice(tr('creation.versions.excerptAppliedNotice', 'Excerpt added to draft'));
    };

    const onCopyVersionExcerpt = async (detail) => {
      const text = detail?.text || '';
      if (!text) return;
      let copied = false;
      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(text);
          copied = true;
        }
      } catch { copied = false; }
      if (!copied && typeof document !== 'undefined') {
        try {
          const helper = document.createElement('textarea');
          helper.value = text;
          helper.setAttribute('readonly', '');
          helper.style.position = 'fixed';
          helper.style.opacity = '0';
          document.body.appendChild(helper);
          helper.select();
          copied = document.execCommand('copy');
          document.body.removeChild(helper);
        } catch { copied = false; }
      }
      showCanvasNotice(copied
        ? tr('common.copied', 'Copied')
        : tr('creation.canvas.selectionCopyFailed', 'Could not access the clipboard.'));
    };

    const onQuoteVersionExcerpt = (detail) => {
      if (!detail?.text || !detail?.version) return;
      const result = addVersionExcerptRef(props.selectionScope ? props.routeKey : '', {
        filePath: persistedDocKey.value || props.file?.path || '',
        fileName: props.file?.name || '',
        versionId: detail.version.id,
        versionLabel: detail.version.label,
        snippet: detail.text,
        lineStart: detail.lineStart,
        lineEnd: detail.lineEnd,
      });
      if (!result.ok) {
        if (result.reason === 'too_long') {
          showCanvasNotice(tr('creation.versions.quoteTooLong', 'Selection is too long to quote (max {count} chars).', { count: result.maxLength || 800 }));
        } else if (result.reason === 'limit') {
          showCanvasNotice(tr('creation.versions.quoteLimit', 'Reference slots are full (max {count}). Remove one in chat first.', { count: result.maxRefs || 6 }));
        } else {
          showCanvasNotice(tr('creation.versions.quoteNoSession', 'No active session available to quote into.'));
        }
        return;
      }
      showCanvasNotice(tr('creation.readingQa.quotedNotice', 'Added to session input'));
      emit('referenced', result.ref);
    };

    const toggleReview = () => {
      if (!reviewOpen.value) versionsOpen.value = false;
      const rawStart = activePopoverRawStart.value;
      const rawEnd = activePopoverRawEnd.value;
      const selectedText = activePopoverText.value;
      const content = props.file?.content || '';
      if (activePopoverVisible.value && !activePopoverAmbiguous.value
        && Number.isInteger(rawStart) && Number.isInteger(rawEnd) && rawStart >= 0
        && rawEnd > rawStart && rawEnd <= content.length && content.slice(rawStart, rawEnd) === selectedText) {
        reviewSelection.value = {
          selectedText, rawStart, rawEnd, content, docPath: reviewFilePath.value,
          ...lineRangeFromOffsets(content, rawStart, rawEnd),
        };
        reviewOpen.value = true;
        closeSelectionPopover();
        return;
      }
      reviewSelection.value = null;
      reviewOpen.value = !reviewOpen.value;
    };

    const MAX_REF_SNIPPET_CHARS = 760;

    const formatAnnotationFull = (ann, idx) => {
      const loc = ann.lineStart ? `[L${ann.lineStart}] ` : '';
      const title = ann.title ? `${ann.title}: ` : '';
      const detail = ann.comment || ann.quote || '';
      return `${idx + 1}. ${loc}${title}${detail}`;
    };

    const splitLosslessChunks = (fullText, maxLen = MAX_REF_SNIPPET_CHARS) => {
      const chars = Array.from(fullText);
      let k = Math.max(2, Math.ceil(chars.length / Math.max(1, maxLen - 14)));
      while (true) {
        const maxHeaderLen = `[Part ${k}/${k}] `.length;
        const bodyCap = maxLen - maxHeaderLen;
        if (bodyCap <= 0) return null;
        const needed = Math.ceil(chars.length / bodyCap);
        if (needed <= k) {
          const parts = [];
          for (let p = 0; p < needed; p += 1) {
            const slice = chars.slice(p * bodyCap, (p + 1) * bodyCap).join('');
            parts.push(`[Part ${p + 1}/${needed}] ${slice}`);
          }
          return parts;
        }
        k = needed;
      }
    };

    const stageReviewAnnotationsToSession = (selectedAnnotations) => {
      if (!Array.isArray(selectedAnnotations) || selectedAnnotations.length === 0) {
        return { stagedIds: [], remainingIds: [] };
      }

      const filePath = props.file?.path || '';
      const fileName = props.file?.name || '';
      const existingRefs = getCanvasContextRefs(props.routeKey);
      let remainingSlots = Math.max(0, MAX_CANVAS_REFS - existingRefs.filter(ref => !isCanvasSelectionRef(ref)).length);

      const plannedRefs = [];
      const remainingIds = [];
      let currentBatch = null;

      for (let i = 0; i < selectedAnnotations.length; i += 1) {
        const ann = selectedAnnotations[i];
        if (!ann) continue;
        const fullText = formatAnnotationFull(ann, i);
        if (!fullText) continue;

        const length = Array.from(fullText).length;
        if (length <= MAX_REF_SNIPPET_CHARS) {
          if (currentBatch && currentBatch.length + 1 + length <= MAX_REF_SNIPPET_CHARS) {
            currentBatch.length += 1 + length;
            currentBatch.anns.push(ann);
            currentBatch.text = `${currentBatch.text}\n${fullText}`;
          } else if (remainingSlots > 0) {
            remainingSlots -= 1;
            currentBatch = { anns: [ann], text: fullText, length };
            plannedRefs.push(currentBatch);
          } else if (ann.id) {
            remainingIds.push(ann.id);
          }
        } else {
          // Annotation exceeds single-ref budget: split losslessly into `[Part 1/k] ...` chunks
          // and stage ALL chunks atomically only if enough route slots remain.
          currentBatch = null;
          const parts = splitLosslessChunks(fullText);
          if (parts && parts.length <= remainingSlots) {
            remainingSlots -= parts.length;
            for (const partText of parts) {
              plannedRefs.push({ anns: [ann], text: partText });
            }
          } else if (ann.id) {
            remainingIds.push(ann.id);
          }
        }
      }

      const stagedSet = new Set();
      for (const chunk of plannedRefs) {
        const lineNumbers = chunk.anns
          .map(a => Number(a.lineStart))
          .filter(n => Number.isInteger(n) && n > 0);
        const lineStart = lineNumbers.length > 0 ? Math.min(...lineNumbers) : undefined;
        const lineEnd = lineNumbers.length > 0
          ? Math.max(...chunk.anns.map(a => Number(a.lineEnd || a.lineStart)).filter(n => Number.isInteger(n) && n > 0))
          : undefined;
        const ref = addCanvasContextRef(props.routeKey, {
          kind: 'doc',
          filePath,
          fileName,
          snippet: chunk.text,
          preserveWhitespace: true,
          ...(lineStart !== undefined ? { lineStart, lineEnd } : {}),
        });
        emit('referenced', ref);
        for (const ann of chunk.anns) {
          if (ann.id) stagedSet.add(ann.id);
        }
      }

      return { stagedIds: Array.from(stagedSet), remainingIds };
    };

    const sendReviewAnnotationsToSession = (selectedAnnotations) => {
      stageReviewAnnotationsToSession(selectedAnnotations);
    };

    const referenceDocument = () => {
      if (docMode.value === 'read' && selectionBar.visible && selectionBar.text) {
        quoteReaderSelection();
        return;
      }
      if (docMode.value === 'edit' && editorSelection.text) {
        const ref = addCanvasContextRef(props.routeKey, {
          kind: 'doc',
          filePath: props.file?.path || '',
          fileName: props.file?.name || '',
          snippet: editorSelection.text,
          lineStart: editorSelection.lineStart,
          lineEnd: editorSelection.lineEnd,
        });
        emit('referenced', ref);
        return;
      }
      const ref = addCanvasContextRef(props.routeKey, {
        kind: 'doc',
        filePath: props.file?.path || '',
        fileName: props.file?.name || '',
      });
      emit('referenced', ref);
    };

    // --- Image state ---
    const imageZoomMode = Vue.ref('fit'); // 'fit' | 'custom'
    const imageZoom = Vue.ref(1);
    let lightboxController = null;

    const closeLightbox = () => {
      lightboxController?.abort();
      lightboxController = null;
    };

    const setImageFit = () => {
      imageZoomMode.value = 'fit';
      imageZoom.value = 1;
    };

    const setImageActualSize = () => {
      imageZoomMode.value = 'custom';
      imageZoom.value = 1;
    };

    const toggleImageFitActual = () => {
      if (imageZoomMode.value === 'fit') {
        setImageActualSize();
      } else {
        setImageFit();
      }
    };

    const zoomImage = (delta) => {
      imageZoomMode.value = 'custom';
      imageZoom.value = Math.max(0.25, Math.min(4, Math.round((imageZoom.value + delta) * 100) / 100));
    };

    const onImageWheel = (event) => {
      if (!event || (!event.ctrlKey && !event.metaKey)) return;
      event.preventDefault();
      const delta = event.deltaY < 0 ? 0.15 : -0.15;
      zoomImage(delta);
    };

    const imageZoomStyle = Vue.computed(() => (
      imageZoomMode.value === 'fit'
        ? {}
        : { transform: `scale(${imageZoom.value})`, transformOrigin: 'center top' }
    ));

    const svgZoomStyle = Vue.computed(() => (
      imageZoomMode.value === 'fit'
        ? {}
        : { transform: `scale(${imageZoom.value})`, transformOrigin: 'center top' }
    ));

    const openLightbox = (trigger) => {
      if (!props.file?.blobUrl) return;
      closeLightbox();
      lightboxController = new AbortController();
      openImagePreview(props.file.blobUrl, {
        signal: lightboxController.signal,
        alt: props.file.name || t('message.imagePreview'),
        closeLabel: t('common.close'),
        zoomOutLabel: t('message.zoomOut'),
        zoomInLabel: t('message.zoomIn'),
        resetZoomLabel: t('message.resetZoom'),
        trigger,
      });
    };

    const readMediaEventMeta = (e) => {
      const target = e?.currentTarget;
      const path = target?.dataset?.canvasPath || props.file?.path || '';
      const url = target?.dataset?.canvasUrl || props.file?.blobUrl || '';
      return { path, url };
    };

    const onImageLoad = (e) => {
      emit('media-load', readMediaEventMeta(e));
    };

    const onImageError = (e) => {
      emit('media-error', readMediaEventMeta(e));
    };

    const referenceImage = () => {
      const ref = addCanvasContextRef(props.routeKey, {
        kind: 'image',
        filePath: props.file?.path || '',
        fileName: props.file?.name || '',
      });
      emit('referenced', ref);
    };

    // --- Video state ---
    const videoRef = Vue.ref(null);
    const playbackRate = Vue.ref(1);
    const currentTime = Vue.ref(0);
    const duration = Vue.ref(0);
    const videoMarkers = Vue.ref([]);
    let markerSeq = 0;

    const currentTimeLabel = Vue.computed(() => formatTimestampLabel(currentTime.value));
    const durationLabel = Vue.computed(() => formatTimestampLabel(duration.value));

    const onVideoTimeUpdate = () => {
      if (!videoRef.value) return;
      currentTime.value = videoRef.value.currentTime || 0;
    };

    const onVideoMediaLoad = (e) => {
      emit('media-load', readMediaEventMeta(e));
    };

    const onVideoMediaError = (e) => {
      emit('media-error', readMediaEventMeta(e));
    };

    const onVideoLoadedMetadata = (e) => {
      const target = e?.currentTarget || videoRef.value;
      if (target) {
        duration.value = Number.isFinite(target.duration) ? target.duration : 0;
        target.playbackRate = playbackRate.value;
      }
      onVideoMediaLoad(e);
    };

    const onVideoRateChange = () => {
      if (!videoRef.value) return;
      playbackRate.value = videoRef.value.playbackRate || 1;
    };

    const setPlaybackRate = (rate) => {
      playbackRate.value = rate;
      if (videoRef.value) {
        videoRef.value.playbackRate = rate;
      }
    };

    const addVideoMarker = () => {
      const sec = Math.max(0, Math.floor(currentTime.value || 0));
      if (videoMarkers.value.some(m => m.timeSec === sec)) return;
      videoMarkers.value = [
        ...videoMarkers.value,
        { id: `marker-${++markerSeq}`, timeSec: sec, label: formatTimestampLabel(sec) },
      ].sort((a, b) => a.timeSec - b.timeSec);
    };

    const seekToMarker = (marker) => {
      if (!videoRef.value) return;
      videoRef.value.currentTime = marker.timeSec;
      currentTime.value = marker.timeSec;
    };

    const removeVideoMarker = (id) => {
      videoMarkers.value = videoMarkers.value.filter(m => m.id !== id);
    };

    const referenceVideoAtCurrentTime = () => {
      const sec = Math.max(0, Math.floor(currentTime.value || 0));
      const label = formatTimestampLabel(sec);
      const ref = addCanvasContextRef(props.routeKey, {
        kind: 'video',
        filePath: props.file?.path || '',
        fileName: props.file?.name || '',
        timestampSec: sec,
        timestampLabel: label,
      });
      emit('referenced', ref);
    };

    const referenceVideoMarker = (marker) => {
      const ref = addCanvasContextRef(props.routeKey, {
        kind: 'video',
        filePath: props.file?.path || '',
        fileName: props.file?.name || '',
        timestampSec: marker.timeSec,
        timestampLabel: marker.label,
      });
      emit('referenced', ref);
    };

    // Reset per-file ephemeral UI state when switching files
    Vue.watch(() => props.file?.path, () => {
      clearStagedSelection();
      closeAllMenus();
      savedCaret.value = null;
      activeHeadingIndex.value = 0;
      closeStudyQaPanel();
      popoverLocked.value = false;
      hideSelectionBar();
      hideEditorSelection();
      undoSnapshot.value = null;
      applyConflictNotice.value = '';
      canvasNotice.value = '';
      reviewSelection.value = null;
      setImageFit();
      closeLightbox();
      currentTime.value = 0;
      duration.value = 0;
      videoMarkers.value = [];
    }, { flush: 'sync' });

    const cleanup = () => {
      mounted = false;
      clearTimeout(canvasNoticeTimer);
      closeLightbox();
      if (typeof document !== 'undefined') {
        document.removeEventListener('click', onDocumentClick);
        document.removeEventListener('keydown', onDocumentKeydown);
        document.removeEventListener('selectionchange', checkReaderCopySelection);
      }
    };

    Vue.onBeforeUnmount(() => {
      clearStagedSelection();
      setEditorComposing(false);
      cleanup();
    });
    Vue.onDeactivated?.(() => {
      clearCopySelection();
      clearStagedSelection();
      clearPairReference();
      closeLightbox();
    });

    return {
      tr,
      workflowStatuses,
      normalizedDocStatus,
      docStatusLabel,
      canvasKind,
      binaryDocument,
      binaryDraftWarning,
      diskConflictMessage,
      reloadFromDiskLabel,
      overwriteDiskLabel,
      saveBlocked,
      isMarkdown,
      isSvgText,
      // Menus
      statusMenuOpen,
      moreMenuOpen,
      studyMenuOpen,
      studyAssistantActions: STUDY_ASSISTANT_ACTIONS,
      closeAllMenus,
      toggleTocMenu,
      toggleStatusMenu,
      toggleMoreMenu,
      toggleStudyMenu,
      triggerStudyAction,
      studyQaPanel,
      closeStudyQaPanel,
      onQaSendToSession,
      canvasNotice,
      pairCanQuote, pairCanUse, pairCanCompare, pairQuote, pairUse, pairCompare,
      pairReference, clearPairReference, getPairReference, claimPairReference, pairToolsOpen, collapsePairTools,
      selectDocStatus,
      // Document
      docMode,
      tocOpen,
      activeHeadingIndex,
      tocListRef,
      reviewOpen,
      versionsOpen,
      versionsNarrowTab,
      versionsTriggerRef,
      showVersionsButton,
      docVersionCount,
      editorCursorValid,
      editorSelectionValid,
      activeEditorRangeForVersions,
      readingSelectionForVersions,
      panelFocusBatch,
      compareStageOpen,
      compareStageVisible,
      liveCompareBatch,
      editorPickBlocked,
      captureEditorCaret,
      toggleVersions,
      closeVersionsPanel,
      onReadingMultiModelRewrite,
      onOpenCompareStage,
      closeCompareStage,
      fuseDraftRev,
      fuseDraftKeyFor,
      fuseEntryBatch,
      fuseEntryDraft,
      fuseEntryRunning,
      fuseEntryBadge,
      toggleFuseStage,
      rememberDocPosition,
      onContinueDocVersion,
      onCancelCompareVersion,
      onSaveFusedVersion,
      onApplyReviewedVersion,
      onApplyFusedDraft,
      onPickVersionExcerpt,
      onCopyVersionExcerpt,
      onQuoteVersionExcerpt,
      reviewFilePath,
      persistedDocKey,
      reviewSelection,
      undoSnapshot,
      undoInFlight,
      applyConflictNotice,
      reopenedAnnotation,
      popoverLocked,
      openAnnotationCount,
      docFontSize,
      docScrollRef,
      readerContentRef,
      editorRef,
      focusWriting, panes, paneId, resizeSide, resizeStack, stackSplit, writing, desk: inline.desk, actions: inline.actions, writingPopup: inline.popup, previewMark: inline.previewMark,
      selectionBar,
      activePopoverVisible,
      chapterSupported, addComment, toggleComments, commentMirror: inline.commentMirror,
      activePopoverTop,
      activePopoverLeft,
      activePopoverText,
      activePopoverRawStart,
      activePopoverRawEnd,
      activePopoverAmbiguous,
      activePopoverLineStart,
      activePopoverLineEnd,
      wordCount,
      headings,
      sanitizedDocHtml,
      onMarkdownClick,
      hasActiveDocSelection,
      setDocMode,
      adjustFontSize,
      jumpToHeading,
      jumpToLine,
      hideSelectionBar,
      closeSelectionPopover,
      onDocScroll,
      onReaderSelectionChange,
      quoteReaderSelection,
      quoteActiveSelection,
      copyableSelection,
      canKeepEditorSelection,
      copyActiveSelection,
      editableContent,
      setEditorComposing,
      onEditorKeydown,
      onEditorSelectionChange,
      applyInlineReplacement,
      applyReviewAnnotation,
      previewReviewAnnotationFix,
      hasDiskConflict,
      finalSaveBlocked,
      undoLastReplacement,
      toggleReview,
      stageReviewAnnotationsToSession,
      sendReviewAnnotationsToSession,
      referenceDocument,
      // Image
      imageZoomMode,
      imageZoom,
      imageZoomStyle,
      svgZoomStyle,
      setImageFit,
      setImageActualSize,
      toggleImageFitActual,
      zoomImage,
      onImageWheel,
      openLightbox,
      onImageLoad,
      onImageError,
      referenceImage,
      // Video
      videoRef,
      playbackRate,
      currentTimeLabel,
      durationLabel,
      videoMarkers,
      onVideoTimeUpdate,
      onVideoLoadedMetadata,
      onVideoMediaLoad,
      onVideoMediaError,
      onVideoRateChange,
      setPlaybackRate,
      addVideoMarker,
      seekToMarker,
      removeVideoMarker,
      referenceVideoAtCurrentTime,
      referenceVideoMarker,
    };
  },
};
