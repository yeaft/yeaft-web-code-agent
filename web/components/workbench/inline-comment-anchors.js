// The stored range belongs to the raw manuscript, not to its rendered text.
// Both surfaces index their actual DOM text, without modifying the reader's
// sanitized DOM or inserting width-changing markers into the textarea mirror.
function lowerBound(items, value, get) {
  let low = 0, high = items.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (get(items[mid]) < value) low = mid + 1;
    else high = mid;
  }
  return low;
}

function textRanges(root) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes = [];
  let end = 0;
  for (let node; (node = walker.nextNode());) {
    if (!node.length) continue;
    nodes.push({ node, start: end, end: end += node.length });
  }
  return (start, end) => {
    if (start >= end || !nodes.length) return null;
    const first = nodes[lowerBound(nodes, start + 1, node => node.end)];
    const last = nodes[lowerBound(nodes, end, node => node.end)];
    if (!first || !last) return null;
    const range = document.createRange();
    range.setStart(first.node, start - first.start);
    range.setEnd(last.node, end - last.start);
    return range;
  };
}

export function editorCommentRanges(root, source, comments) {
  const range = textRanges(root);
  const joins = [...source.matchAll(/\r\n/g)].map(match => match.index + 1);
  const offset = raw => raw - lowerBound(joins, raw, pos => pos);
  const result = new Map();
  for (const note of comments) {
    const mapped = range(offset(note.start), offset(note.end));
    if (mapped) result.set(note.id, mapped);
  }
  return result;
}

export function readerCommentRanges(root, source, comments, renderDocument) {
  const result = new Map();
  if (!comments.length) return result;
  const text = root.textContent;
  const delimiter = ['\uE000', '\uE001', '\uE002'].find(char => !source.includes(char) && !text.includes(char));
  if (!delimiter) return result;
  const range = textRanges(root);
  const template = document.createElement('template');
  const mark = id => delimiter + id + delimiter;
  function offsets(html) {
    template.innerHTML = html;
    const found = new Map();
    let removed = 0;
    const clean = template.content.textContent.replace(new RegExp(delimiter + '(\\d+)' + delimiter, 'g'), (marker, id, at) => {
      id = Number(id);
      found.set(id, found.has(id) ? null : at - removed);
      removed += marker.length;
      return '';
    });
    return clean === text ? found : null;
  }

  // Parse first. Marking raw Markdown alters its grammar (e.g. closing hashes,
  // indented lists, link definitions). Instrument only literal text tokens in
  // the disposable parse, never the syntax or the reader DOM. Each leaf has an
  // independently verified raw interval and rendered interval.
  if (root.classList.contains('canvas-markdown-body') && globalThis.marked?.lexer) {
    const normalized = source.replace(/\r\n?/g, '\n');
    const joins = [...source.matchAll(/\r\n/g)].map(m => m.index + 1);
    const pos = raw => raw - lowerBound(joins, raw, index => index);
    const leaves = [];
    const targets = comments.map(note => ({ start: pos(note.start), end: pos(note.end) })).sort((a, b) => a.start - b.start);
    let target = 0;
    function visit(list, raw, start) {
      // Definitions can disappear from Marked's token list. Locate each raw
      // token from both ends, in order. Only use unambiguous positions inside
      // this parent, never search for a rendered quote across the document.
      let left = 0, right = raw.length;
      const latest = [];
      for (let i = list.length - 1; i >= 0; i--) {
        const chunk = list[i].raw;
        // Marked reconstructs some nested blockquotes. A synthesized raw
        // token may not exist in its parent: skip only that token, keeping
        // the last known boundary intact for its siblings in both passes.
        if (!chunk || right < chunk.length) continue;
        const offset = raw.lastIndexOf(chunk, right - chunk.length);
        if (offset < 0) continue;
        latest[i] = right = offset;
      }
      for (const [i, token] of list.entries()) {
        if (!token.raw) continue;
        const offset = raw.indexOf(token.raw, left);
        if (offset < 0) continue;
        left = offset + token.raw.length;
        if (offset !== latest[i]) continue;
        const cursor = start + offset, end = start + left;
        while (target < targets.length && targets[target].end <= cursor) target++;
        if (target >= targets.length || targets[target].start >= end) continue;
        if (token.items || token.tokens) visit(token.items || token.tokens, token.raw, cursor);
        else if (token.text && (token.type === 'codespan' || (token.type === 'text' && token.text === token.raw))) {
          const inner = token.raw.indexOf(token.text);
          if (inner < 0 || inner !== token.raw.lastIndexOf(token.text)) continue;
          const id = leaves.length * 2;
          leaves.push({ id, start: cursor + inner, end: cursor + inner + token.text.length });
          token.text = mark(id) + token.text + mark(id + 1);
        }
      }
    }
    let tokens;
    try {
      tokens = marked.lexer(normalized);
      visit(tokens, normalized, 0);
    } catch { leaves.length = 0; }
    const rendered = leaves.length && offsets(renderDocument(source, tokens));
    if (rendered) {
      const verified = leaves.filter(leaf => {
        leaf.at = rendered.get(leaf.id);
        const end = rendered.get(leaf.id + 1);
        return Number.isInteger(leaf.at) && Number.isInteger(end)
          && text.slice(leaf.at, end) === normalized.slice(leaf.start, leaf.end);
      });
      for (const note of comments) {
        const start = pos(note.start), end = pos(note.end);
        const first = verified[lowerBound(verified, start + 1, leaf => leaf.end)];
        const last = verified[lowerBound(verified, end, leaf => leaf.start) - 1];
        if (!first || !last || first.start >= end || last.end <= start) continue;
        const from = first.at + Math.max(0, start - first.start);
        const to = last.at + Math.min(last.end, end) - last.start;
        const mapped = range(from, to);
        if (mapped) result.set(note.id, mapped);
      }
    }
  }

  // Plain text and unusual constructs (entities, tables, code, etc.): allow
  // one verified fallback. Failure can only affect the unmapped ranges.
  const pending = comments.filter(note => !result.has(note.id));
  if (!pending.length) return result;
  const boundaries = pending.flatMap(({ start, end }, i) => [{ at: start, id: i * 2 }, { at: end, id: i * 2 + 1 }]);
  boundaries.sort((a, b) => a.at - b.at || a.id - b.id);
  const chunks = [];
  let previous = 0;
  for (const { at, id } of boundaries) {
    chunks.push(source.slice(previous, at), mark(id));
    previous = at;
  }
  chunks.push(source.slice(previous));
  const fallback = offsets(renderDocument(chunks.join('')));
  if (fallback) pending.forEach((note, i) => {
    const start = fallback.get(i * 2), end = fallback.get(i * 2 + 1);
    if (Number.isInteger(start) && end > start) {
      const mapped = range(start, end);
      if (mapped) result.set(note.id, mapped);
    }
  });
  return result;
}

// CSS highlights don't change DOM offsets, geometry, copy, or link behavior.
// Multiple mounted canvases contribute their own ranges to the same styles.
export function paintReaderComments(name, ranges) {
  if (!globalThis.CSS?.highlights || !globalThis.Highlight || !ranges.length) return;
  let highlight = CSS.highlights.get(name);
  if (!highlight) CSS.highlights.set(name, highlight = new Highlight());
  if (name === 'creation-comment-active') highlight.priority = 1;
  for (const range of ranges) highlight.add(range);
  return () => {
    for (const range of ranges) highlight.delete(range);
    if (!highlight.size && CSS.highlights.get(name) === highlight) CSS.highlights.delete(name);
  };
}

export function rangeTop(range) {
  if (!range) return null;
  // Measuring the whole range can allocate a rectangle per wrapped line.
  const start = range.cloneRange();
  start.collapse(true);
  const caret = start.getBoundingClientRect();
  if (caret.height) return caret.top;
  for (const rect of range.getClientRects()) if (rect.height && rect.width) return rect.top;
  return null;
}

export function hitsComment(range, { clientX, clientY }) {
  const rects = range?.getClientRects();
  if (!rects) return false;
  for (const rect of rects) {
    if (rect.width && rect.height && clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom) return true;
  }
  return false;
}
