import { yeaftHistoryIdentityKey } from './yeaft-history-identity.js';
import { activeYeaftHistoryIdentity, syncActiveYeaftHistoryLoad } from './yeaft-history-load.js';

export const YEAFT_HISTORY_MAX_TURNS = 500;

export const YEAFT_HISTORY_CACHE_LIMITS = Object.freeze({
  maxTurnsPerSession: YEAFT_HISTORY_MAX_TURNS,
  maxBytes: 128 * 1024 * 1024,
});

function rowSessionId(row) {
  // `groupId` is a legacy hydrated-row alias retained during rolling upgrades.
  return row?.sessionId ?? row?.groupId ?? null;
}

function persistedMessageId(row) {
  for (const value of [row?.persistedMessageId, row?.messageId, row?.id]) {
    if (typeof value !== 'string') continue;
    const match = value.match(/^(m\d+)/);
    if (match) return match[1];
  }
  return null;
}

export function isDurableYeaftHistoryRow(row) {
  if (row?.isStreaming || row?.status === 'pending') return false;
  return Number.isFinite(row?.seq) || !!persistedMessageId(row)
    || (row?.isHistory === true && !row?.clientMessageId);
}

export function yeaftHistoryRowSeq(row) {
  if (Number.isFinite(row?.seq)) return Number(row.seq);
  const id = persistedMessageId(row);
  const match = id?.match(/^m(\d+)$/);
  if (match) return Number(match[1]);
  const leading = typeof row?.id === 'string' ? row.id.match(/^(\d+)/) : null;
  return leading ? Number(leading[1]) : null;
}

function isUnsafeResidentRow(row) {
  if (!row) return false;
  if (row.isStreaming || row.status === 'pending' || row.deliveryState === 'pending'
      || row.deliveryState === 'unconfirmed' || row.deliveryState === 'rejected') return true;
  if (row.type === 'tool-use' && (row.askPending || (!row.hasResult
    && (row.toolName === 'AskUser' || row.toolName === 'AskUserQuestion')))) return true;
  if (row.type !== 'user' || !row.clientMessageId) return false;
  return !row.dbMessageId && !persistedMessageId(row);
}

// Keep the anchor as soon as the user requests older history. A concurrent
// terminal or outline response must not trim it before the page commits.
function hasPinnedHistory(store, key) {
  const load = store.yeaftSessionHistoryState?.[key];
  return store.yeaftHistoryCacheState?.[key]?.expanded || (load?.loading && load.mode === 'older');
}

function residentTurns(rows) {
  const turns = [];
  const byUserTurn = new Map();
  let current = null;
  for (const row of rows) {
    if (row?.userTurnId) {
      let turn = byUserTurn.get(row.userTurnId);
      if (!turn) {
        turn = { rows: [], protected: false };
        byUserTurn.set(row.userTurnId, turn);
        turns.push(turn);
      }
      turn.rows.push(row);
      if (isUnsafeResidentRow(row)) turn.protected = true;
      current = turn;
      continue;
    }
    if (row?.type === 'user' || !current) {
      current = { rows: [], protected: false };
      turns.push(current);
    }
    current.rows.push(row);
    if (isUnsafeResidentRow(row)) current.protected = true;
  }
  return turns;
}

/**
 * Bound automatic retention for one native Session. This also covers live
 * assistant/tool projections that have no standalone persisted message id.
 * Whole user turns are retained so eviction never leaves an orphan response.
 */
export function pruneConversationMessageRetention(store, {
  conversationId,
  agentId = null,
  sessionId = null,
  limits = YEAFT_HISTORY_CACHE_LIMITS,
} = {}) {
  const allRows = store?.messagesMap?.[conversationId];
  if (!Array.isArray(allRows) || allRows.length === 0 || !agentId || !sessionId) {
    return { evictedRows: 0, keptRows: 0 };
  }
  const matchesScope = row => rowSessionId(row) === sessionId;
  const scopedRows = allRows.filter(matchesScope);
  const key = yeaftHistoryIdentityKey(agentId, sessionId);
  if (!scopedRows.length) return { evictedRows: 0, keptRows: 0 };
  if (hasPinnedHistory(store, key) || scopedRows.length <= (limits.maxTurnsPerSession ?? YEAFT_HISTORY_MAX_TURNS)) {
    recordSession(store, { conversationId, agentId, sessionId }, scopedRows);
    enforceYeaftHistoryBudget(store, limits);
    const keptRows = store.yeaftHistoryCacheState[key] ? scopedRows.length : 0;
    return { evictedRows: scopedRows.length - keptRows, keptRows };
  }
  const turns = residentTurns(scopedRows);

  const protectedTurns = turns.filter(turn => turn.protected
    || turn.rows.some(row => row._historyWindowDetached));
  const selected = new Set(protectedTurns);
  const maxTurns = Number.isFinite(limits.maxTurnsPerSession)
    ? Math.max(0, Math.floor(limits.maxTurnsPerSession))
    : YEAFT_HISTORY_MAX_TURNS;
  // Protected live turns stay resident even if they temporarily take the count
  // above the durable limit. Completed turns fill the remaining newest slots.
  let completedSlots = Math.max(0, maxTurns - protectedTurns.length);
  for (let index = turns.length - 1; index >= 0 && completedSlots > 0; index -= 1) {
    const turn = turns[index];
    if (selected.has(turn)) continue;
    selected.add(turn);
    completedSlots -= 1;
  }
  const keptRows = new Set(turns.filter(turn => selected.has(turn)).flatMap(turn => turn.rows));
  const evicted = scopedRows.filter(row => !keptRows.has(row));
  if (evicted.length) {
    const nextRows = allRows.filter(row => !matchesScope(row) || keptRows.has(row));
    allRows.splice(0, allRows.length, ...nextRows);
  }
  const summary = recordSession(store, { conversationId, agentId, sessionId }, [...keptRows]);
  enforceYeaftHistoryBudget(store, limits);
  if (!store.yeaftHistoryCacheState[key]) return { evictedRows: scopedRows.length, keptRows: 0 };
  if (evicted.some(isDurableYeaftHistoryRow)) {
    const oldestResidentSeq = summary.ranges[0]?.startSeq ?? null;
    const previousHistory = store.yeaftSessionHistoryState?.[key] || {};
    store.yeaftSessionHistoryState = {
      ...(store.yeaftSessionHistoryState || {}),
      [key]: {
        ...previousHistory,
        serverOldestFetchedSeq: oldestResidentSeq,
        oldestSeq: oldestResidentSeq,
        serverHasMore: oldestResidentSeq !== null,
        hasMore: oldestResidentSeq !== null,
        gapTraversalInitialized: false,
        gapQueue: [],
        requestedBeforeSeqs: [],
        completedHistoryWorkKeys: [],
        pendingPageKind: null,
        pendingPageBeforeSeq: null,
        pendingGapStopAtSeq: null,
        pendingCacheEpoch: null,
        pendingHistoryWorkKey: null,
        paginationError: null,
        count: summary.rowCount,
      },
    };
    const active = activeYeaftHistoryIdentity(store);
    if (active.agentId === agentId && active.sessionId === sessionId) {
      syncActiveYeaftHistoryLoad(store);
    }
  }
  return {
    evictedRows: evicted.length,
    keptRows: keptRows.size,
  };
}

export function yeaftHistoryUnitKey(row) {
  if (row?.historyEntryId) return `entry:${row.historyEntryId}`;
  const seq = yeaftHistoryRowSeq(row);
  return Number.isFinite(seq) ? `seq:${seq}` : (row?.stableKey || row?.uiKey || row?.id || row?.messageId || 'legacy');
}

function durableTurnRows(rows) {
  const turns = [];
  const roots = new Map();
  let current = null;
  for (const row of rows) {
    if (!isDurableYeaftHistoryRow(row)) continue;
    if (row.userTurnId) {
      if (!roots.has(row.userTurnId)) {
        roots.set(row.userTurnId, []);
        turns.push(roots.get(row.userTurnId));
      }
      current = roots.get(row.userTurnId);
    } else if (row?.type === 'user' || !current) {
      current = [];
      turns.push(current);
    }
    current.push(row);
  }
  return turns;
}

function chooseDurableRows(rows, limits) {
  const maxTurns = Number.isFinite(limits.maxTurnsPerSession)
    ? Math.max(0, Math.floor(limits.maxTurnsPerSession))
    : YEAFT_HISTORY_MAX_TURNS;
  const turns = durableTurnRows(rows);
  const selected = new Set(turns.slice(-maxTurns).flat());
  // A click-driven search/outline window is the user's current read surface.
  // Keep its complete turns resident even when the recent tail already fills the
  // normal retention budget; it is removed when another window replaces it or
  // when Session memory is cleared. Hover prefetch rows are not pinned.
  for (const turn of turns) {
    if (!turn.some(row => row?._historyWindowDetached === true)) continue;
    for (const row of turn) selected.add(row);
  }
  return selected;
}

function compactRanges(rows) {
  const seqs = Array.from(new Set(rows.map(yeaftHistoryRowSeq).filter(Number.isFinite))).sort((a, b) => a - b);
  const ranges = [];
  for (const seq of seqs) {
    const current = ranges.at(-1);
    if (current && seq <= current.endSeq + 1) current.endSeq = seq;
    else ranges.push({ startSeq: seq, endSeq: seq });
  }
  return ranges;
}

// Estimate data retained by the projection, not browser heap or wire size.
// Count string lengths and object slots without copying/serializing text or
// executing accessors. Use raw data to avoid subscribing to nested Vue state.
function estimateBytes(rows) {
  const seen = new Set();
  const stack = rows.slice();
  let bytes = 0;
  while (stack.length) {
    const value = stack.pop();
    if (typeof value === 'string') bytes += value.length * 2;
    if (!value || typeof value !== 'object') continue;
    const raw = globalThis.Vue?.toRaw?.(value) ?? value;
    if (seen.has(raw)) continue;
    seen.add(raw);
    bytes += 64;
    for (const key of Object.keys(raw)) {
      bytes += 16;
      stack.push(Object.getOwnPropertyDescriptor(raw, key)?.value);
    }
  }
  return bytes;
}

function recordSession(store, { conversationId, agentId, sessionId, now = Date.now(), expanded }, rows) {
  const key = yeaftHistoryIdentityKey(agentId, sessionId);
  const previous = store.yeaftHistoryCacheState?.[key];
  const durable = rows.filter(isDurableYeaftHistoryRow);
  const ranges = compactRanges(durable);
  const changed = JSON.stringify(previous?.ranges || []) !== JSON.stringify(ranges);
  const entry = {
    agentId, sessionId, conversationId,
    lastAccessed: previous?.lastAccessed ?? now,
    visits: previous?.visits ?? 1,
    expanded: !!(expanded || previous?.expanded),
    estimatedBytes: estimateBytes(rows),
    rangeEpoch: (previous?.rangeEpoch || 0) + Number(changed),
    rowCount: durable.length,
    ranges,
  };
  store.yeaftHistoryCacheState = { ...store.yeaftHistoryCacheState, [key]: entry };
  return entry;
}

// A visit loses half its weight every ten minutes. Compare visits per byte,
// so a large, infrequently read transcript is cheaper to reload than many hot ones.
function heat(entry, now) {
  return entry.visits * 2 ** (-Math.max(0, now - entry.lastAccessed) / 600_000);
}

/** Soft page-wide budget. Never punch a hole between a reading position and
 * the synced tail: discard only whole idle Sessions, including their cursors. */
export function enforceYeaftHistoryBudget(store, limits = YEAFT_HISTORY_CACHE_LIMITS, now = Date.now(),
  activeKey = activeYeaftHistoryIdentity(store).sessionKey) {
  const budget = limits.maxBytes ?? YEAFT_HISTORY_CACHE_LIMITS.maxBytes;
  const entries = Object.entries(store.yeaftHistoryCacheState || {});
  let total = entries.reduce((sum, [, entry]) => sum + (entry.estimatedBytes || 0), 0);
  if (total <= budget) return;
  const score = entry => heat(entry, now) / Math.max(1, entry.estimatedBytes);
  entries.sort(([, a], [, b]) => score(a) - score(b) || a.lastAccessed - b.lastAccessed);
  for (const [key, entry] of entries) {
    if (total <= budget) break;
    const { agentId, sessionId, conversationId } = entry;
    const history = store.yeaftSessionHistoryState?.[key];
    if (key === activeKey || !entry.estimatedBytes || history?.loading
        || Object.values(store._yeaftHistoryWindowPendingByKey || {}).some(p => p.agentId === agentId && p.sessionId === sessionId)
        || store._yeaftTurnDeletePending?.[key] || store.yeaftTurnDeleteHistoryBySession?.[key]?.needsReplay
        || store.isYeaftSessionProcessing?.(sessionId, agentId)
        || store.yeaftConversationIdsByAgent?.[agentId] !== conversationId) continue;
    // A background session_ready can leave the visible source around until
    // the next foreground frame merges it. Both copies must be safe to drop.
    const promotion = store._yeaftPendingConversationPromotions?.[agentId];
    const ids = [conversationId, promotion?.sourceConversationId].filter(Boolean);
    if (ids.some(id => store.messagesMap[id]?.some(row =>
      rowSessionId(row) === sessionId && isUnsafeResidentRow(row)))) continue;
    store.clearYeaftHistoryMemory({ agentId, sessionId, cacheOnly: true, preserveSessionOwner: true });
    total -= entry.estimatedBytes;
  }
}

export function countResidentYeaftHistoryTurns(store, conversationId, sessionId) {
  const rows = store?.messagesMap?.[conversationId];
  if (!Array.isArray(rows)) return 0;
  return durableTurnRows(rows.filter(row => rowSessionId(row) === sessionId)).length;
}

export function touchYeaftHistoryCache(store, agentId, sessionId, now = Date.now()) {
  if (!agentId || !sessionId) return;
  const key = yeaftHistoryIdentityKey(agentId, sessionId);
  const entry = store.yeaftHistoryCacheState?.[key];
  if (entry) {
    store.yeaftHistoryCacheState = {
      ...store.yeaftHistoryCacheState,
      [key]: { ...entry, lastAccessed: now, visits: heat(entry, now) + 1 },
    };
  }
  // The sessions store still points at the previous Session during activation.
  enforceYeaftHistoryBudget(store, YEAFT_HISTORY_CACHE_LIMITS, now, key);
}

export function pruneYeaftHistoryCache(store, {
  conversationId, agentId, sessionId, mode, incomingRows = [], now = Date.now(),
  limits = YEAFT_HISTORY_CACHE_LIMITS,
} = {}) {
  if (!store || !conversationId || !agentId || !sessionId) return;
  const key = yeaftHistoryIdentityKey(agentId, sessionId);
  const previous = store.yeaftHistoryCacheState?.[key];
  if (mode === 'delta' && !incomingRows.length && previous?.conversationId === conversationId) return;
  const allRows = store.messagesMap?.[conversationId] || [];
  const scoped = allRows.filter(row => rowSessionId(row) === sessionId);
  // The cursor advances on an older page. Trimming either end would silently
  // lose that page or invalidate latestSeq. Preserve the contiguous transcript
  // through later deltas, replays and terminal events until whole-cache eviction.
  const expanded = previous?.expanded || (mode === 'older' && store.yeaftSessionHistoryState?.[key]?.mode !== 'prefetch');
  let kept = scoped;
  if (!expanded && !hasPinnedHistory(store, key) && scoped.length > (limits.maxTurnsPerSession ?? YEAFT_HISTORY_MAX_TURNS)) {
    const selected = chooseDurableRows(scoped, limits);
    kept = scoped.filter(row => !isDurableYeaftHistoryRow(row) || selected.has(row));
    if (kept.length < scoped.length) {
      const keptSet = new Set(kept);
      const next = allRows.filter(row => rowSessionId(row) !== sessionId || keptSet.has(row));
      allRows.splice(0, allRows.length, ...next);
    }
  }
  recordSession(store, { conversationId, agentId, sessionId, now, expanded }, kept);
}
