// All ranges are half-open UTF-16 offsets into raw editor text (no normalization).
function validRange(item) {
  return item && Number.isSafeInteger(item.start) && Number.isSafeInteger(item.end) &&
    item.start >= 0 && item.end >= item.start && typeof item.original === 'string' &&
    item.end - item.start === item.original.length;
}

function hasBaseline(content, item) {
  return validRange(item) && item.end <= content.length && content.slice(item.start, item.end) === item.original;
}

/** Insertions at the same point or inside another range conflict; edge insertions do not. */
export function overlaps(a, b) {
  if (a.start === a.end && b.start === b.end) return a.start === b.start;
  return a.start < b.end && b.start < a.end;
}

function before(a, b) {
  // At b's start, an insertion precedes nonempty b, but conflicts with empty b.
  return a.end <= b.start && !overlaps(a, b);
}

export function hintedChange(previous, next, hint) {
  if (!hint || !Number.isSafeInteger(hint.start) || !Number.isSafeInteger(hint.end) ||
      hint.start < 0 || hint.start > hint.end || hint.end > previous.length) return null;
  let { start, end } = hint;
  const { inputType } = hint;
  if (typeof inputType !== 'string') return null;
  const delta = next.length - previous.length;
  if (/^(?:deleteContent|deleteWord|deleteSoftLine|deleteHardLine)(?:Backward|Forward)$/.test(inputType)) {
    if (delta >= 0) return null;
    if (start === end) {
      if (inputType.endsWith('Backward')) start += delta;
      else end -= delta;
    }
    if (end - start !== -delta) return null;
  } else if (inputType === 'deleteByCut') {
    if (delta >= 0 || end - start !== -delta) return null;
  } else if (!['insertText', 'insertLineBreak', 'insertParagraph', 'insertFromPaste'].includes(inputType)) {
    return null;
  }
  const nextEnd = end + delta;
  if (start < 0 || end > previous.length || nextEnd < start ||
      previous.slice(0, start) !== next.slice(0, start) || previous.slice(end) !== next.slice(nextEnd)) return null;
  return { start, end };
}

/**
 * Track anchors in-place across one editor input. A beforeinput hint must refer
 * to the same event and use the same raw offset space as the text and anchors.
 * Conflicts are sticky until explicitly re-anchored.
 */
export function trackRanges(previous, next, items, hint) {
  const delta = next.length - previous.length;
  let first, last;
  if (previous !== next) {
    first = last = hintedChange(previous, next, hint);
    if (!first) {
      const limit = Math.min(previous.length, next.length);
      let prefix = 0, suffix = 0;
      while (prefix < limit && previous[prefix] === next[prefix]) prefix++;
      while (suffix < limit && previous[previous.length - suffix - 1] === next[next.length - suffix - 1]) suffix++;
      // A shortest contiguous splice may slide through repeated text. Keep all legal
      // placements, rather than trusting the longest prefix (or searching for original).
      const preserved = Math.min(limit, prefix + suffix);
      const size = previous.length - preserved;
      const earliest = Math.max(0, preserved - suffix);
      const latest = Math.min(prefix, preserved);
      first = { start: earliest, end: earliest + size };
      last = { start: latest, end: latest + size };
    }
  }
  for (const item of items) {
    if (item.conflict) continue;
    if (!hasBaseline(previous, item)) item.conflict = true;
    // A queued caret note is left-affine only for an observed author insertion.
    // An ambiguous reload or two AI edits at that point still conflict.
    else if (item.mode === 'insert' && item.status === 'pending' && first && first === last
      && first.start === first.end && first.start === item.start && delta > 0) continue;
    else if (!first || before(item, first)) continue;
    else if (before(last, item)) {
      item.start += delta;
      item.end += delta;
    } else item.conflict = true;
  }
}

function fail(code, message, edit, lock) {
  const error = new Error(message);
  error.code = code;
  if (edit) error.editId = edit.id;
  if (lock) error.lockId = lock.id;
  throw error;
}

const modes = new Set(['replace', 'insert', 'weave', 'diagnose']);
const levels = new Set(['fixed', 'proof', 'meaning']);

function orderedWrites(edits) {
  return edits.filter(edit => edit.mode !== 'diagnose' && edit.replacement !== edit.original)
    .sort((a, b) => a.start - b.start || a.end - b.end);
}

function weaveChanges(edit) {
  const { start, original, replacement } = edit;
  const changes = [];
  const add = (offset, text) => {
    if (text) changes.push({ start: start + offset, end: start + offset, original: '', replacement: text, edit });
  };
  // Prefer keeping the entire original together. Otherwise keep its common
  // prefix/suffix together and match the middle from left to right.
  const exact = replacement.indexOf(original);
  if (exact !== -1) {
    add(0, replacement.slice(0, exact));
    add(original.length, replacement.slice(exact + original.length));
    return changes;
  }
  let head = 0, tail = 0;
  while (head < original.length && head < replacement.length && original[head] === replacement[head]) head++;
  if (head && (splitsPair(original, head) || splitsPair(replacement, head))) head--;
  while (tail < original.length - head && tail < replacement.length - head &&
      original[original.length - 1 - tail] === replacement[replacement.length - 1 - tail]) tail++;
  if (tail && (splitsPair(original, original.length - tail) || splitsPair(replacement, replacement.length - tail))) tail--;
  let pos = head;
  const stop = replacement.length - tail;
  for (let i = head; i < original.length - tail; i++) {
    // Match complete code points so inserted material never splits a surrogate pair.
    const char = String.fromCodePoint(original.codePointAt(i));
    const at = replacement.indexOf(char, pos);
    if (at === -1 || at + char.length > stop) fail('INVALID_WEAVE', 'Weave must preserve the original in order', edit);
    add(i, replacement.slice(pos, at));
    pos = at + char.length;
    i += char.length - 1;
  }
  add(original.length - tail, replacement.slice(pos, stop));
  return changes;
}

function splitsPair(text, offset) {
  const left = text.charCodeAt(offset - 1), right = text.charCodeAt(offset);
  return left >= 0xd800 && left <= 0xdbff && right >= 0xdc00 && right <= 0xdfff;
}

function changesFor(writes) {
  return writes.flatMap(edit => edit.mode === 'weave' ? weaveChanges(edit) : [{ ...edit, edit }]);
}

function allowedByLock(change, lock) {
  if (lock.level === 'fixed' || change.start < lock.start || change.end > lock.end) return false;
  // An inverse insertion cannot distinguish a deleted lock edge from a new
  // insertion outside the lock. Include a surviving character of the lock in
  // a boundary correction so the inverse also has an unambiguous extent.
  if (!change.replacement && (change.start === lock.start || change.end === lock.end)) return false;
  if (lock.level === 'meaning') return change.edit.reviewed === true;
  // The pure engine can verify punctuation and canonically equivalent spelling,
  // not decide whether arbitrary character substitutions preserve the author's words.
  const proofBase = text => text.normalize('NFC').replace(/\p{P}/gu, '');
  return proofBase(change.original) === proofBase(change.replacement);
}

/**
 * Validate a batch against one snapshot, then construct new text and its inverse.
 * No input objects are mutated; an inverse is subject to the same validation on undo.
 */
export function applyRanges(content, edits, locks = []) {
  if (typeof content !== 'string' || !Array.isArray(edits) || !Array.isArray(locks)) {
    fail('INVALID_RANGE', 'Expected raw text and arrays of edits and locks');
  }
  for (const edit of edits) {
    if (!validRange(edit) || typeof edit.replacement !== 'string' || !modes.has(edit.mode) ||
        (edit.mode === 'insert' && edit.start !== edit.end) || (edit.mode === 'weave' && edit.start === edit.end)) {
      fail('INVALID_RANGE', 'Invalid edit range or mode', edit);
    }
    if (edit.conflict || !hasBaseline(content, edit)) fail('BASELINE_CONFLICT', 'Edit baseline has changed', edit);
  }
  const writes = orderedWrites(edits);
  for (let i = 1; i < writes.length; i++) {
    if (overlaps(writes[i - 1], writes[i])) fail('OVERLAP', 'Edit ranges overlap', writes[i]);
  }
  const changes = changesFor(writes);
  if (!changes.length) return { content, inverse: [] };
  for (let i = 1; i < changes.length; i++) {
    if (overlaps(changes[i - 1], changes[i])) fail('OVERLAP', 'Edit writes overlap', changes[i].edit);
  }
  for (const lock of locks) {
    if (!validRange(lock) || lock.start === lock.end || !levels.has(lock.level)) {
      fail('INVALID_RANGE', 'Locks require a nonempty range and known level', null, lock);
    }
    if (lock.conflict || !hasBaseline(content, lock)) fail('LOCK_CONFLICT', 'Lock anchor must be resolved before writing', null, lock);
    for (const change of changes) {
      if (overlaps(change, lock) && !allowedByLock(change, lock)) {
        fail('LOCKED', 'Edit violates the current lock', change.edit, lock);
      }
    }
  }
  const pieces = [];
  const inverse = [];
  let cursor = 0, length = 0;
  for (const change of changes) {
    const unchanged = content.slice(cursor, change.start);
    pieces.push(unchanged, change.replacement);
    const start = length + unchanged.length;
    const end = start + change.replacement.length;
    const undo = { id: change.edit.id, start, end, original: change.replacement, replacement: change.original,
      mode: start === end ? 'insert' : 'replace', reviewed: change.edit.reviewed === true };
    const last = inverse[inverse.length - 1];
    // Consecutive deletions collapse to one point. Their inverse must be one
    // insertion (in original order), not a conflicting batch of same-point writes.
    if (start === end && last?.start === start && last.end === end) {
      last.replacement += undo.replacement;
      last.reviewed = last.reviewed && undo.reviewed;
    } else inverse.push(undo);
    cursor = change.end;
    length = end;
  }
  pieces.push(content.slice(cursor));
  return { content: pieces.join(''), inverse };
}

/**
 * Project other anchors in-place after applyRanges succeeds, using the same
 * edits and pre-write coordinates. Do not include the edits just accepted.
 */
export function projectRanges(items, edits) {
  const changes = changesFor(orderedWrites(edits));
  for (const item of items) {
    if (item.conflict) continue;
    if (!validRange(item)) {
      item.conflict = true;
      continue;
    }
    let shift = 0, delta = 0, cursor = 0;
    const pieces = [];
    for (const change of changes) {
      const size = change.replacement.length - change.original.length;
      if (before(change, item)) shift += size;
      else if (overlaps(change, item)) {
        if (!levels.has(item.level) || !allowedByLock(change, item)) {
          item.conflict = true;
          break;
        }
        pieces.push(item.original.slice(cursor, change.start - item.start), change.replacement);
        cursor = change.end - item.start;
        delta += size;
      }
    }
    if (item.conflict) continue;
    item.start += shift;
    item.end += shift + delta;
    if (pieces.length) item.original = pieces.join('') + item.original.slice(cursor);
  }
}
