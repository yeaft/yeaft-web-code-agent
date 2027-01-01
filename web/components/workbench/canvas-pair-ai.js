import { addCanvasContextRef, getCanvasContextRefs, isCanvasSelectionRef, MAX_CANVAS_REFS } from '../../utils/canvas-context.js';

export const PAIR_QUOTE_LIMIT = 800;
export const PAIR_INLINE_BYTES = 8 * 1024;
const encoder = new TextEncoder();
export const pairBytes = text => encoder.encode(text).length;
export const pairText = text => typeof text === 'string' && text.isWellFormed()
  && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(text);

// The parent owns reading and selection; match its current authorized inventory
// so a late click on a stale pane cannot attach arbitrary client-provided paths.
export function pairSource(input, files, draftPath) {
  const { path, relPath, text } = input || {};
  if (!path || !relPath || path === draftPath || !pairText(relPath)
    || !files.some(file => file.path === path && file.relPath === relPath)) return null;
  if (!pairText(text) || !text.trim()) return null;
  return { path, relPath, text };
}

export function stagePairQuote(routeKey, source) {
  const snippet = source.text;
  if (snippet.length > PAIR_QUOTE_LIMIT) return { ok: false, reason: 'quoteLimit' };
  const refs = getCanvasContextRefs(routeKey).filter(ref => !isCanvasSelectionRef(ref));
  if (refs.length >= MAX_CANVAS_REFS && !refs.some(ref => ref.kind === 'doc'
    && ref.filePath === source.path && ref.snippet === snippet && ref.timestampSec == null)) {
    return { ok: false, reason: 'refsFull' };
  }
  const ref = addCanvasContextRef(routeKey, { filePath: source.path, fileName: source.relPath, snippet, preserveWhitespace: true });
  return { ok: true, ref };
}
