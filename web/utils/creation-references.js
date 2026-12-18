import { libraryBytes, libraryPath } from './inline-library.js';

export const sourcePath = path => /\.(md|markdown|mdx|txt)$/i.test(path) ? libraryPath(path) : '';
export const identity = path => libraryPath(path).normalize('NFC').toLowerCase();
export const newBoard = () => ({ open: false, cards: [], active: '', tabs: false, notes: [], width: 340, follow: false, excluded: [] });
export const normalize = text => text.replace(/\r\n?/g, '\n');
export function rawOffset(text, offset) {
  let raw = offset;
  for (let i = 0; i < raw && i < text.length; i++) if (text[i] === '\r' && text[i + 1] === '\n') { i++; raw++; }
  return raw;
}

// ATX sections include descendants but not headings inside fenced code.
export function sections(text) {
  const result = [], stack = [];
  let fence;
  for (const match of text.matchAll(/^ {0,3}(`{3,}|~{3,}|#{1,6}(?=[ \t]))([^\r\n]*)(?:\r\n?|\n|$)/gm)) {
    const [, token, label] = match;
    if (fence) {
      if (token.startsWith(fence) && !label.trim()) fence = null;
    } else if (token[0] !== '#') fence = token;
    else {
      while (stack.length && stack.at(-1).level >= token.length) stack.pop().end = match.index;
      const heading = { title: label.trim(), start: match.index, body: match.index + match[0].length, level: token.length, end: text.length };
      stack.push(heading);
      result.push(heading);
    }
  }
  return result;
}

// Compact relocation evidence, not a second editable copy. File equality and
// write preconditions use the Agent's SHA-256, never this search fingerprint.
function fingerprint(text) {
  let a = 2166136261, b = 5381;
  for (let i = 0; i < text.length; i++) {
    a = Math.imul(a ^ text.charCodeAt(i), 16777619);
    b = Math.imul(b, 33) ^ text.charCodeAt(i);
  }
  return `${text.length}:${a}:${b}`;
}
function proof(text, start, end) {
  const slice = text.slice(start, end);
  return { head: slice.slice(0, 64), size: slice.length, digest: fingerprint(slice),
    left: text.slice(Math.max(0, start - 48), start), right: text.slice(end, end + 48) };
}
export function pinRange(file, start, end, heading = false) {
  const text = file.content;
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= end || end > text.length) return null;
  const part = heading && sections(text).find(h => h.start === start && h.end === end);
  if (heading && !part) return null;
  const body = part && text.slice(part.body, end).trimEnd();
  const anchor = { start, end, hash: file.contentHash, ...proof(text, start, end),
    ...(part ? { section: true, body: body && fingerprint(body), title: part.title } : {}) };
  if (!heading) anchor.occurrences = occurrences(text, anchor);
  anchor.ambiguous = !relocate({ content: text }, anchor);
  return anchor;
}
function occurrences(text, { head, size, digest }) {
  let count = 0, attempts = 0;
  for (let i = text.indexOf(head); i !== -1; i = text.indexOf(head, i + 1)) {
    if (++attempts > 128) return -1;
    if (fingerprint(text.slice(i, i + size)) === digest) count++;
  }
  return count;
}
export function relocate(file, anchor) {
  const text = file.content;
  if (!anchor) return { start: 0, end: text.length };
  const { start, end, size, head, digest } = anchor;
  if (file.contentHash && anchor.hash === file.contentHash && start >= 0 && end <= text.length
    && end > start && fingerprint(text.slice(start, end)) === digest) return { start, end };
  if (anchor.ambiguous || !head || !Number.isSafeInteger(size) || size <= 0) return null;
  if (anchor.section) {
    if (!anchor.body) return null;
    // Never use heading text or ordinal as identity. Even an exact title can
    // now belong to a sibling. A rename is safe only with unique body proof.
    const hits = sections(text).filter(h => fingerprint(text.slice(h.body, h.end).trimEnd()) === anchor.body);
    return hits.length === 1 ? { start: hits[0].start, end: hits[0].end } : null;
  }
  // In particular, never attach a deleted second quote to the first one
  // just because its new right neighbor now matches the previous proof.
  if (anchor.occurrences < 1 || occurrences(text, anchor) !== anchor.occurrences) return null;
  let found, candidates = 0;
  for (let i = text.indexOf(head); i !== -1; i = text.indexOf(head, i + 1)) {
    if (++candidates > 128) return null;
    if (fingerprint(text.slice(i, i + size)) !== digest) continue;
    const left = anchor.left && text.slice(Math.max(0, i - anchor.left.length), i) === anchor.left;
    const right = anchor.right && text.slice(i + size, i + size + anchor.right.length) === anchor.right;
    if (anchor.occurrences > 1 ? !left || !right : !left && !right) continue;
    if (found) return null;
    found = { start: i, end: i + size };
  }
  return found || null;
}

// Change only the selected source span, preserving untouched CRLF and any
// common prefix/suffix inside a mixed-EOL selection.
export function patchSource(file, span, draft) {
  const { start, end } = span;
  const original = file.content.slice(start, end), before = normalize(original);
  let a = 0, z = 0;
  while (a < Math.min(before.length, draft.length) && before[a] === draft[a]) a++;
  while (z < Math.min(before.length, draft.length) - a && before.at(-z - 1) === draft.at(-z - 1)) z++;
  const eol = file.content.match(/\r\n?|\n/)?.[0] || '\n';
  const middle = draft.slice(a, draft.length - z).replace(/\n/g, eol);
  const value = original.slice(0, rawOffset(original, a)) + middle + original.slice(rawOffset(original, before.length - z));
  return { content: file.content.slice(0, start) + value + file.content.slice(end), end: start + value.length };
}

export function deniedPaths(board) {
  return new Set([...board.excluded, ...board.cards.filter(c => c.policy === 'style').map(c => c.path)].map(identity).filter(Boolean));
}
export function permittedItems(items, denied) {
  if (!denied.size) return items;
  return items.filter(row => !denied.has(identity(row.source?.path))).map(row => ({ ...row,
    facts: row.facts?.filter(f => !denied.has(identity(f.origin?.path))) }));
}
function styleMetrics(text) {
  const n = pattern => (text.match(pattern) || []).length;
  return JSON.stringify({ styleOnly: true, characters: Array.from(text).length, paragraphs: n(/\n+/g) + 1,
    stops: n(/[。.!?！？]/g), commas: n(/[,，]/g), pauses: n(/[;；:：—]/g), quotes: n(/[「“”」"]/g) });
}
const terms = text => text.toLowerCase().match(/[\p{Script=Han}]{2}|[a-z0-9\u00c0-\u024f]{3,}/gu) || [];

/** A one-shot grant is taken by the caller before awaiting I/O. A bound KB
 * file must *never* bypass the knowledge resolver via a raw reference. */
export async function collectReferences({ board, items, request, once, read, references }) {
  if (request.textOnly) return [];
  const denied = new Set(board.excluded.map(identity));
  const restricted = deniedPaths(board);
  for (const row of items) {
    if (row.source) restricted.add(identity(row.source.path));
    for (const fact of row.facts || []) if (fact.origin?.path) restricted.add(identity(fact.origin.path));
  }
  let left = 32768 - references.reduce((sum, ref) => sum + libraryBytes(ref.text), 0);
  const query = `${request.selectedText} ${request.instruction} ${request.before || ''}`.toLowerCase();
  const out = [];
  const cards = [...board.cards].sort((a,b) => Number(once.has(b.id)) - Number(once.has(a.id)));
  for (const card of cards) {
    if (out.length + references.length >= 8 || left < 16) break;
    const style = card.policy === 'style';
    const explicit = once.has(card.id) || (card.policy === 'auto' && request.refIds?.includes(card.id));
    if (!style && !explicit && card.policy !== 'auto') continue;
    if (!style && (restricted.has(identity(card.path)) || (!explicit && /word|synonym|rephrase/i.test(request.action)))) continue;
    if (denied.has(identity(card.path)) || card.edit) continue;
    if (Array.isArray(request.refIds) && !explicit && !request.refIds.includes(card.id)) continue;
    const file = await read(card.path);
    const span = file && relocate(file, card.anchor);
    if (!span || (card.approvedHash && card.approvedHash !== file.contentHash)
      || (once.get?.(card.id) && once.get(card.id) !== file.contentHash)) {
      if (explicit) throw new Error('STALE');
      continue;
    }
    const content = file.content.slice(span.start, span.end);
    if (!content.trim()) continue;
    let text;
    if (style) text = styleMetrics(content);
    else if (explicit) text = content.slice(0, 1800).toWellFormed();
    else {
      const matches = new Set(terms(query));
      text = content.split(/\r?\n/).filter(line => terms(line).some(token => matches.has(token))).slice(0, 3).join('\n').slice(0, 900).toWellFormed();
    }
    if (!text || libraryBytes(text) > left) continue;
    out.push({ id: card.id, label: style ? 'Style metrics only' : 'Reference', source: style ? 'metrics' : card.path, text });
    left -= libraryBytes(text);
  }
  return out;
}
