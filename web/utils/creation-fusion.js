/**
 * Merge-draft model for the multi-model compare stage.
 *
 * A draft is `{ base, picks, edits }` keyed by aligned row index:
 * - `base`: a candidate that fills every row without an explicit choice.
 * - `picks[row]`: the candidate cell chosen for that row (text kept so a
 *   re-alignment can never silently drop what the writer picked).
 * - `edits[row]`: the writer's own text for that row; an empty string removes
 *   the row from the merged result.
 *
 * Drafts persist per browser in localStorage (bounded, least-recently-used)
 * so leaving halfway resumes exactly where the writer stopped.
 */

const INDEX_KEY = 'yeaft.creation.fusion-index';
const MAX_STORED_DRAFTS = 24;
const MAX_STORED_CHARS = 600_000;

/** Short stable fingerprint for change detection (not a security hash). */
export function textFingerprint(text) {
  const src = String(text ?? '');
  let hash = 0x811c9dc5;
  for (let i = 0; i < src.length; i += 1) {
    hash ^= src.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `${hash.toString(36)}.${src.length.toString(36)}`;
}

/** Signature of the finished candidate texts that row indices depend on. */
export function fusionAlignmentSignature(candidates, extra = '') {
  return [extra, ...(candidates || []).map(c => `${c.id}:${textFingerprint(c.text)}`)].join('|');
}

export function emptyFusionState() {
  return { base: '', picks: {}, edits: {} };
}

function rowKeyOk(key) {
  const row = Number(key);
  return Number.isInteger(row) && row >= 0 ? row : -1;
}

export function normalizeFusionState(raw) {
  const state = emptyFusionState();
  if (!raw || typeof raw !== 'object') return state;
  if (typeof raw.base === 'string') state.base = raw.base;
  for (const [key, pick] of Object.entries(raw.picks || {})) {
    const row = rowKeyOk(key);
    if (row >= 0 && typeof pick?.versionId === 'string' && pick.versionId && typeof pick.text === 'string') {
      state.picks[row] = { versionId: pick.versionId, text: pick.text };
    }
  }
  for (const [key, edit] of Object.entries(raw.edits || {})) {
    const row = rowKeyOk(key);
    if (row >= 0 && typeof edit?.text === 'string') {
      state.edits[row] = { text: edit.text, anchor: typeof edit.anchor === 'string' ? edit.anchor : '' };
    }
  }
  return state;
}

export function fusionStateIsEmpty(state) {
  return !state?.base && !Object.keys(state?.picks || {}).length && !Object.keys(state?.edits || {}).length;
}

function cellFor(row, versionId) {
  return row?.cells?.find(cell => cell.versionId === versionId) || null;
}

function cleanEditText(text) {
  return String(text ?? '').replace(/^(?:[ \t]*\r?\n)+/, '').trimEnd();
}

/**
 * Resolve what each aligned row contributes to the merged draft.
 * @param {Array<object>} rows aligned rows from `alignBatchParagraphs`
 * @param {{ base: string, picks: object, edits: object }} state
 * @param {Set<string>} usable candidate ids whose cells may contribute (finished)
 * @returns {Array<{ rowIndex: number, kind: 'edit'|'pick'|'base'|'empty', versionId: string, text: string, block: object|null }>}
 */
export function resolveFusionRows(rows, state, usable) {
  return (rows || []).map((row) => {
    const rowIndex = row.rowIndex;
    const edit = state?.edits?.[rowIndex];
    if (edit) return { rowIndex, kind: 'edit', versionId: '', text: cleanEditText(edit.text), block: null };
    const pick = state?.picks?.[rowIndex];
    if (pick) {
      const cell = cellFor(row, pick.versionId);
      const exact = cell?.block && cell.block.text === pick.text;
      return { rowIndex, kind: 'pick', versionId: pick.versionId, text: pick.text, block: exact ? cell.block : null };
    }
    if (state?.base && usable?.has(state.base)) {
      const cell = cellFor(row, state.base);
      if (cell?.block) return { rowIndex, kind: 'base', versionId: state.base, text: cell.block.text, block: cell.block };
    }
    return { rowIndex, kind: 'empty', versionId: '', text: '', block: null };
  });
}

/**
 * Join resolved rows into one document. Consecutive rows taken from the same
 * candidate keep that candidate's original spacing, so choosing one version
 * everywhere reproduces it exactly.
 * @param {ReturnType<typeof resolveFusionRows>} resolved
 * @param {Map<string, string>} sourceTexts candidate id -> full display text
 * @param {string} eol
 */
export function composeFusionText(resolved, sourceTexts, eol = '\n') {
  let out = '';
  let prev = null;
  for (const item of resolved || []) {
    if (!item?.text) continue;
    if (out) {
      let separator = `${eol}${eol}`;
      if (prev?.block && item.block && prev.versionId === item.versionId && item.block.start >= prev.block.end) {
        const gap = sourceTexts?.get?.(item.versionId)?.slice(prev.block.end, item.block.start);
        if (gap && !gap.trim()) separator = gap;
      }
      out += separator;
    }
    out += item.text;
    prev = item;
  }
  return out;
}

function nearestRow(rows, preferred, test) {
  let best = -1;
  let bestDistance = Infinity;
  for (const row of rows) {
    if (!test(row)) continue;
    const distance = Math.abs(row.rowIndex - preferred);
    if (distance < bestDistance) {
      best = row.rowIndex;
      bestDistance = distance;
    }
  }
  return best;
}

/**
 * Carry a draft across a re-alignment (a candidate was retried, continued or
 * finished later). Picks follow their exact text; anything that no longer
 * matches becomes an edit at the closest row so no chosen words are lost.
 */
export function remapFusionState(state, rows) {
  const source = normalizeFusionState(state);
  const next = emptyFusionState();
  const list = Array.isArray(rows) ? rows : [];
  if (!list.length) return source;
  const lastRow = list[list.length - 1].rowIndex;
  const versionIds = new Set(list.flatMap(row => row.cells.map(cell => cell.versionId)));
  next.base = versionIds.has(source.base) ? source.base : '';

  const place = (row, text) => {
    if (next.edits[row]) {
      next.edits[row] = { ...next.edits[row], text: `${next.edits[row].text}\n\n${text}` };
    } else if (next.picks[row]) {
      next.edits[row] = { text: `${next.picks[row].text}\n\n${text}`, anchor: '' };
      delete next.picks[row];
    } else {
      next.edits[row] = { text, anchor: '' };
    }
  };

  for (const [key, edit] of Object.entries(source.edits)) {
    const original = Number(key);
    let target = edit.anchor
      ? nearestRow(list, original, row => cellFor(row, list[0].anchorId)?.block?.text === edit.anchor)
      : -1;
    if (target < 0) target = Math.min(original, lastRow);
    if (next.edits[target]) place(target, edit.text);
    else next.edits[target] = { text: edit.text, anchor: edit.anchor };
  }
  for (const [key, pick] of Object.entries(source.picks)) {
    const original = Number(key);
    const target = nearestRow(list, original, row => (
      cellFor(row, pick.versionId)?.block?.text === pick.text && !next.picks[row.rowIndex] && !next.edits[row.rowIndex]
    ));
    if (target >= 0) next.picks[target] = { versionId: pick.versionId, text: pick.text };
    else place(Math.min(original, lastRow), pick.text);
  }
  return next;
}

function storage() {
  try { return typeof localStorage !== 'undefined' ? localStorage : null; } catch { return null; }
}

function readIndex(store) {
  try {
    const list = JSON.parse(store.getItem(INDEX_KEY));
    return Array.isArray(list) ? list.filter(item => typeof item?.key === 'string') : [];
  } catch {
    return [];
  }
}

/** @returns {object|null} stored draft with normalized `state` */
export function loadFusionDraft(key) {
  const store = key ? storage() : null;
  if (!store) return null;
  try {
    const raw = JSON.parse(store.getItem(key));
    if (!raw || typeof raw !== 'object' || raw.v !== 1) return null;
    return {
      v: 1,
      sig: typeof raw.sig === 'string' ? raw.sig : '',
      state: normalizeFusionState(raw.state),
      mode: raw.mode === 'diff' ? 'diff' : 'fuse',
      activeRow: Number.isInteger(raw.activeRow) && raw.activeRow >= 0 ? raw.activeRow : 0,
      focusedId: typeof raw.focusedId === 'string' ? raw.focusedId : '',
      progress: raw.progress && Number.isInteger(raw.progress.done) && Number.isInteger(raw.progress.total)
        ? { done: raw.progress.done, total: raw.progress.total } : null,
      updatedAt: Number(raw.updatedAt) || 0,
    };
  } catch {
    return null;
  }
}

/** Persist a draft; returns false when storage is unavailable or the draft is too large. */
export function saveFusionDraft(key, draft) {
  const store = key ? storage() : null;
  if (!store) return false;
  try {
    const payload = JSON.stringify({ ...draft, v: 1, updatedAt: Date.now() });
    if (payload.length > MAX_STORED_CHARS) return false;
    store.setItem(key, payload);
    const index = readIndex(store).filter(item => item.key !== key);
    index.push({ key, at: Date.now() });
    while (index.length > MAX_STORED_DRAFTS) store.removeItem(index.shift().key);
    store.setItem(INDEX_KEY, JSON.stringify(index));
    return true;
  } catch {
    return false;
  }
}

export function clearFusionDraft(key) {
  const store = key ? storage() : null;
  if (!store) return;
  try {
    store.removeItem(key);
    store.setItem(INDEX_KEY, JSON.stringify(readIndex(store).filter(item => item.key !== key)));
  } catch {
    // Storage is optional; the in-memory draft still works.
  }
}
