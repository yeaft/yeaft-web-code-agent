import { stagePairExcerpt } from '../../utils/canvas-context.js';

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

export function stagePairQuote(routeKey, source, guard) {
  if (source.text.length > PAIR_QUOTE_LIMIT) return { ok: false, reason: 'quoteLimit' };
  if (!guard?.valid()) return { ok: false, reason: 'referenceDenied' };
  return stagePairExcerpt(routeKey, source, guard);
}

// Creation's tool-free diagnose mode accepts 32 KiB of selection plus 32 KiB
// of references. Chunk on code point boundaries to meet the 8 KiB/item limit.
export function comparisonReferences(text) {
  if (!pairText(text) || !text.trim() || pairBytes(text) > 32 * 1024) return null;
  const references = [];
  let part = '', size = 0;
  const push = () => references.push({ id: 'reading-' + references.length, source: 'reading-pane',
    label: 'Reference manuscript, part ' + (references.length + 1), text: part });
  for (const point of text) {
    const bytes = pairBytes(point);
    if (size + bytes > PAIR_INLINE_BYTES) { push(); part = ''; size = 0; }
    size += bytes;
    part += point;
  }
  // A final newline just beyond a chunk boundary is not a valid reference
  // by itself. Move the previous word's last code point with the trailing space.
  if (!part.trim() && references.length) {
    const prev = references.at(-1);
    const tail = prev.text.match(/\S\s*$/u)?.[0];
    if (!tail || pairBytes(tail + part) > PAIR_INLINE_BYTES) return null;
    prev.text = prev.text.slice(0, -tail.length);
    part = tail + part;
  }
  if (part) push();
  return references.every(ref => ref.text.trim()) ? references : null;
}
