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
  // Verify that probing did not change the visible text. If, for instance, a
  // marker disrupts block Markdown, retry smaller groups with a fixed budget.
  // Never guess by quote alone: identical text can occur anywhere in the doc.
  let budget = source.length <= 250_000 ? 7 : 1;
  const probe = notes => {
    if (!notes.length || budget <= 0) return;
    budget--;
    const boundaries = notes.flatMap(({ start, end }, i) => [{ at: start, id: i * 2 }, { at: end, id: i * 2 + 1 }]);
    boundaries.sort((a, b) => a.at - b.at || a.id - b.id);
    const chunks = [];
    let previous = 0;
    for (const { at, id } of boundaries) {
      chunks.push(source.slice(previous, at), `${delimiter}${id}${delimiter}`);
      previous = at;
    }
    chunks.push(source.slice(previous));
    template.innerHTML = renderDocument(chunks.join(''));
    const offsets = new Map();
    let removed = 0;
    const clean = template.content.textContent.replace(new RegExp(`${delimiter}(\\d+)${delimiter}`, 'g'), (marker, id, at) => {
      id = Number(id);
      offsets.set(id, offsets.has(id) ? null : at - removed);
      removed += marker.length;
      return '';
    });
    if (clean === text) {
      notes.forEach((note, i) => {
        const start = offsets.get(i * 2), end = offsets.get(i * 2 + 1);
        if (Number.isInteger(start) && end > start) {
          const mapped = range(start, end);
          if (mapped) result.set(note.id, mapped);
        }
      });
    } else if (notes.length > 1) {
      const mid = notes.length >>> 1;
      probe(notes.slice(0, mid));
      probe(notes.slice(mid));
    }
  };
  probe(comments);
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
