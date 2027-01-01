// Keep the reader's Marked instance isolated from the chat renderers (which may
// render images, math, diagrams, and other active content).
let readerMarkdown;
const escapeHtml = (text) => text.replace(/[&<>]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[char]);

export function readerHtml(text, name, Marked = globalThis.marked?.Marked) {
  if (Marked && !/\.(?:txt|text|log|csv|tsv)$/i.test(name)) {
    try {
      readerMarkdown ??= new Marked({ gfm: true, breaks: true }, { renderer: {
        html: ({ text }) => escapeHtml(text),
        image: ({ text }) => escapeHtml(text),
        link({ tokens }) { return this.parser.parseInline(tokens); },
        checkbox: ({ checked }) => checked ? '☑ ' : '☐ ',
      } });
      return readerMarkdown.parse(text);
    } catch {
      // A failed parse must still display the original text safely.
    }
  }
  return text.replace(/\r\n?/g, '\n').split(/\n(?:[\t ]*\n)+/).filter(Boolean)
    .map((paragraph) => `<p class="pair-reader-plain">${escapeHtml(paragraph)}</p>`).join('');
}

// Two independent accumulators plus length. Fingerprints are presence/position
// guards, not secrets or document content; raw text is never stored.
export function readerFingerprint(text) {
  let a = 0x811c9dc5, b = 0x9e3779b9;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    a = Math.imul(a ^ code, 0x01000193);
    b = Math.imul(b ^ code, 0x85ebca6b);
    b ^= b >>> 13;
  }
  return `${text.length}:${a >>> 0}:${b >>> 0}`;
}

export function readerBlockIndex(keys) {
  const unique = new Map();
  keys.forEach((key, index) => unique.set(key, unique.has(key) ? -1 : index));
  return { keys, unique };
}

export function readerAnchor(documentKey, { keys, unique }, index, offset) {
  const key = keys[index];
  if (!key) return null;
  return { documentKey, key, index, offset, unique: unique.get(key) === index,
    before: keys[index - 1] ?? null, after: keys[index + 1] ?? null };
}

export function resolveReaderAnchor(anchor, documentKey, { keys, unique }) {
  if (!anchor || !Number.isInteger(anchor.index)) return -1;
  if (anchor.documentKey === documentKey) return keys[anchor.index] === anchor.key ? anchor.index : -1;
  // Never use a stale index/offset as a fallback for changed prose. Moving a
  // mark requires the same unique block and at least one unchanged neighbor.
  if (!anchor.unique) return -1;
  const index = unique.get(anchor.key) ?? -1;
  if (index < 0) return -1;
  const before = keys[index - 1], after = keys[index + 1];
  return (before && before === anchor.before) || (after && after === anchor.after) ? index : -1;
}
