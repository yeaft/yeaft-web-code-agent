// These are projections, not a second editable copy. Offsets always address the
// live, raw manuscript (including CRLF), never rendered Markdown or preview text.
const encoder = new TextEncoder();
const bytes = text => encoder.encode(text).length;
const valid = value => typeof value === 'string' && value.isWellFormed() && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(value);

export function annotatedDraft(text, notes, brief = '') {
  if (!valid(text) || !valid(brief) || brief.length > 1000) return null;
  const comments = [];
  for (const note of notes) {
    const { start, end, instruction } = note;
    if (note.conflict || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0
      || end <= start || end > text.length || text.slice(start, end) !== note.original || !valid(note.original)
      || !valid(instruction) || !instruction.trim() || instruction.length > 1000) return null;
    comments.push({ id: `C${comments.length + 1}`, start, end, instruction });
  }
  return { text, comments, brief: brief.trim() };
}

// Paired boundary events represent even crossing comments without duplicating
// text. JSON keeps manuscript characters and author opinions in distinct fields.
export function draftSegments({ text, comments }) {
  const boundaries = comments.flatMap(({ id, start, end, instruction }) => [
    { at: start, mark: { begin: id, comment: instruction } }, { at: end, mark: { end: id } },
  ]).sort((a, b) => a.at - b.at || Number(!!a.mark.begin) - Number(!!b.mark.begin));
  const parts = [];
  let cursor = 0;
  for (const { at, mark } of boundaries) {
    if (at > cursor) parts.push(text.slice(cursor, at));
    parts.push(mark);
    cursor = at;
  }
  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts;
}

export function annotatedMarkdown(draft, label) {
  const quote = value => value.split(/\r\n?|\n/).map(line => `> ${line.replace(/[\\`*_[\]<>]/gu, '\\$&')}`).join('\n');
  return (draft.brief ? `${quote(`${label}: ${draft.brief}`)}\n\n` : '') + draftSegments(draft).map(part => {
    if (typeof part === 'string') return part;
    if (part.end) return `【/${part.end}】`;
    return `\n\n${quote(`${part.begin}: ${part.comment}`)}\n\n【${part.begin}】`;
  }).join('');
}

// Fit a whole chapter in a single request whenever possible. Split only at
// safe gaps between comments and prefer scene/paragraph boundaries. Windows
// without a target need no call; keep nearby prose on both sides of a target.
export function chapterWindows({ text, comments }) {
  const limit = 256 * 1024;
  if (!comments.length) return [];
  if (comments.length <= 100 && bytes(text) <= limit) return [{ selectedText: text, comments }];
  const windows = [];
  for (let i = 0; i < comments.length;) {
    const first = comments[i];
    const floor = Math.max(i ? comments[i - 1].end : 0, first.start - 12000);
    const prefix = text.slice(floor, first.start);
    const heading = [...prefix.matchAll(/^(?:#{1,6} |\*\*\*|---$)/gm)].at(-1)?.index;
    let start = floor + (heading ?? Math.max(0, prefix.indexOf('\n') + 1));
    if (/[\uDC00-\uDFFF]/.test(text[start])) start++;
    const group = [];
    let cursor = start, size = 0;
    while (i < comments.length && group.length < 100) {
      const note = comments[i];
      const chunk = bytes(text.slice(cursor, note.end));
      if (size + chunk > limit - 16000) break;
      group.push({ ...note, start: note.start - start, end: note.end - start });
      size += chunk;
      cursor = note.end;
      i++;
    }
    if (!group.length) throw new RangeError('Invalid comment size');
    const ceiling = Math.min(comments[i]?.start ?? text.length, cursor + 5000);
    const tail = text.slice(cursor, ceiling);
    const breakAt = ceiling === text.length ? -1 : tail.lastIndexOf('\n');
    const suffix = (breakAt < 0 ? tail : tail.slice(0, breakAt + 1)).replace(/[\uD800-\uDBFF]$/, '');
    windows.push({ selectedText: text.slice(start, cursor) + suffix, comments: group });
  }
  return windows;
}

export function collectRevisions(raw, comments) {
  const result = new Map();
  const ids = new Set(comments.map(note => note.id));
  const { edits } = JSON.parse(raw);
  if (!Array.isArray(edits) || edits.length !== ids.size) return null;
  for (const edit of edits) {
    if (!ids.delete(edit?.id) || !valid(edit.text) || !edit.text.trim() || bytes(edit.text) > 32 * 1024) return null;
    result.set(edit.id, edit.text);
  }
  return result;
}
