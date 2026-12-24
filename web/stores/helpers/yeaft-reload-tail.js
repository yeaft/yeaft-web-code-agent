import { sidebarCatalogAuthIsCurrent } from './sidebar-session-catalog.js';
import { yeaftHistoryIdentityKey, yeaftPersistedMessageIdentity } from './yeaft-history-identity.js';
import { pruneYeaftHistoryCache, yeaftHistoryRowSeq } from './yeaft-history-cache.js';
import { deleteTail, putTail, readTail, touchTail, TAIL_IDLE_MS } from './yeaft-tail-db.js';
import { encrypt, decrypt } from '../../utils/encryption.js';

const MAX_CHARS = 1024 * 1024;
const MAX_ROWS = 2000;
// A cold WebKit/Firefox open can overlap selection even after prewarming.
const DISK_WAIT_MS = 300;
export const RECENT_HISTORY_TURNS = 10;
let lookup;
const attempted = new Set();

export function discardReloadTail(owner, agentId, sessionId) {
  if (!agentId) attempted.clear();
  if (!agentId || (lookup?.agentId === agentId && lookup?.sessionId === sessionId)) lookup = null;
  return deleteTail(owner, agentId, sessionId);
}

function eligible(store, auth, agentId, sessionId, key) {
  return auth?.isAuthenticated && auth.userId && (auth.skipAuth || auth.sessionKey) && sidebarCatalogAuthIsCurrent(store, auth)
    && agentId && sessionId && store.currentView === 'yeaft' && store.currentAgent === agentId
    && store.yeaftActiveSessionFilter === sessionId && store.yeaftConversationId
    && store.yeaftConversationIdsByAgent?.[agentId] === store.yeaftConversationId
    && !store.yeaftTurnDeleteHistoryBySession?.[key]?.needsReplay && !store._yeaftTurnDeletePending?.[key]
    && store.hasAgentCapability(agentId, 'session_history_safe_delta')
    && store.hasKnownYeaftSession(sessionId, agentId);
}

function validRow(row, agentId, sessionId, latestSeq) {
  if (!row?.isHistory || row.sessionId !== sessionId || (row.agentId && row.agentId !== agentId)
      || !Number.isSafeInteger(row.seq) || row.seq < 0 || row.seq > latestSeq
      || row.isStreaming || row.askPending || row.status === 'pending'
      || row._historyWindowDetached || row._historyWindowPrefetched
      || !['user', 'assistant', 'tool-use', 'chat-image'].includes(row.type)) return false;
  const key = yeaftPersistedMessageIdentity(agentId, sessionId, row.persistedMessageId || row.id);
  return !!key && typeof row.stableKey === 'string' && (row.stableKey === key || row.stableKey.startsWith(`${key}:`));
}

function snapshot(store, auth, agentId, sessionId) {
  const key = yeaftHistoryIdentityKey(agentId, sessionId);
  const state = store.yeaftSessionHistoryState?.[key];
  if (!state?.loaded || state.error || state.paginationError || !eligible(store, auth, agentId, sessionId, key)) return;
  // Live events and older pages can advance latestSeq without committing the tail.
  // Only resume after a correlated recent/delta history projection.
  const { streamId, revision, replaySeq: latestSeq } = state;
  if (!streamId || !Number.isSafeInteger(revision) || !Number.isSafeInteger(latestSeq)) return;
  const all = store.messagesMap[store.yeaftConversationId] || [];
  const rows = [];
  let turns = 0;
  let trimmed = false;
  for (let i = all.length - 1; i >= 0; i--) {
    const row = globalThis.Vue?.toRaw?.(all[i]) ?? all[i];
    if (row.sessionId !== sessionId) continue;
    if (row._historyWindowKey || row._historyWindowDetached || row._historyWindowPrefetched) {
      // A detached search result outside the page is irrelevant. Inside it,
      // never persist a cursor past a row that was not confirmed by the page.
      const seq = yeaftHistoryRowSeq(row);
      if (!Number.isSafeInteger(seq)) return;
      if (seq >= (state.serverOldestFetchedSeq ?? 0) && seq <= latestSeq) return;
      continue;
    }
    if (turns === RECENT_HISTORY_TURNS) { trimmed = true; break; }
    // A reply may be newer than the last verified cursor. Let the delta replay
    // those rows rather than persisting the live overlay or skipping a tool.
    const seq = yeaftHistoryRowSeq(row);
    if (seq > latestSeq) continue;
    if (!row.isHistory && !Number.isFinite(seq) && !row.stableKey?.includes('\u001fmessage:')) continue;
    if (rows.length >= MAX_ROWS || !validRow(row, agentId, sessionId, latestSeq)) return;
    rows.push(row);
    if (row.type === 'user') turns++;
  }
  // Ten prompts is a target, not a completeness fence. A bounded scan can
  // stop inside a single long reply even after the one automatic older page.
  // Keep the confirmed suffix and its server frontier together so validation
  // can resume in both directions without waiting for older history to paint.
  if (!rows.length || (!turns && !state.serverHasMore)) return;
  rows.reverse();
  const hasMore = trimmed || !!state.serverHasMore;
  const oldestSeq = trimmed ? rows[0].seq : (state.serverOldestFetchedSeq ?? rows[0].seq);
  return { savedAt: Date.now(), owner: auth.userId, agentId, sessionId,
    streamId, revision, latestSeq, hasMore, oldestSeq, rows };
}

// Only the confirmed, UI-visible projection is resumable. Authenticated caches
// use the login's existing secretbox key; never put the key in browser storage.
export function saveReloadTail(store, auth, agentId, sessionId) {
  try {
    if (!globalThis.indexedDB) return;
    const tail = snapshot(store, auth, agentId, sessionId);
    if (!tail || JSON.stringify(tail).length > MAX_CHARS) return;
    const payload = auth.skipAuth ? tail : encrypt(tail, auth.sessionKey);
    const key = yeaftHistoryIdentityKey(agentId, sessionId);
    const lastAccessed = store.yeaftHistoryCacheState?.[key]?.lastAccessed ?? tail.savedAt;
    return putTail([auth.userId, agentId, sessionId], { lastAccessed, payload });
  } catch { /* No storage or serialization failure may interrupt history commit. */ }
}

// Defer only a first cold request, never resident memory, deletion replays or
// manual refreshes. The timeout races a read, not an operation mutating Pinia.
export function tryDiskBootstrap(store, auth, agentId, sessionId, resume) {
  const key = yeaftHistoryIdentityKey(agentId, sessionId);
  try {
    if (!globalThis.indexedDB || store.yeaftSessionHistoryState[key]
        || !eligible(store, auth, agentId, sessionId, key)) return false;
  } catch { return false; }
  const { authGeneration, userId } = auth;
  const connection = store.chatHistoryConnectionGeneration;
  if (lookup?.key === key && lookup.connection === connection && lookup.authGeneration === authGeneration) return true;
  // Respect explicit in-page budget eviction. A fresh document has a new Set.
  if (attempted.has(key)) return false;
  attempted.add(key);
  const ticket = { key, agentId, sessionId, authGeneration, connection };
  lookup = ticket;
  let timeout;
  Promise.race([readTail([userId, agentId, sessionId]),
    new Promise(resolve => { timeout = setTimeout(resolve, DISK_WAIT_MS); })]).then(record => {
    clearTimeout(timeout);
    if (lookup !== ticket) return;
    lookup = null;
    if (auth.authGeneration !== authGeneration || auth.userId !== userId || !auth.isAuthenticated
        || connection !== store.chatHistoryConnectionGeneration || store.currentView !== 'yeaft'
        || store.currentAgent !== agentId || store.yeaftActiveSessionFilter !== sessionId
        || store.yeaftSessionHistoryState[key]?.loading) return;
    try {
      const idle = Date.now() - record?.lastAccessed;
      if (idle >= 0 && idle < TAIL_IDLE_MS) {
        const tail = auth.skipAuth ? record.payload : decrypt(record.payload, auth.sessionKey);
        if (tail && restoreReloadTail(store, auth, agentId, sessionId, tail)) {
          touchTail([userId, agentId, sessionId]);
        }
      }
    } catch { /* Corrupt or unreadable cache: fetch recent history instead. */ }
    resume();
  });
  return true;
}

function restoreReloadTail(store, auth, agentId, sessionId, tail) {
  const key = yeaftHistoryIdentityKey(agentId, sessionId);
  const { rows, latestSeq, oldestSeq, hasMore, streamId, revision } = tail;
  if (tail.owner !== auth.userId || tail.agentId !== agentId || tail.sessionId !== sessionId
      || !eligible(store, auth, agentId, sessionId, key)
      || store.yeaftSessionHistoryState[key] || typeof streamId !== 'string' || !streamId
      || ![latestSeq, oldestSeq, revision].every(n => Number.isSafeInteger(n) && n >= 0)
      || oldestSeq > latestSeq || typeof hasMore !== 'boolean'
      || !Array.isArray(rows) || !rows.length || rows.length > MAX_ROWS
      || !rows.every(row => validRow(row, agentId, sessionId, latestSeq))) return false;
  const prompts = rows.filter(row => row.type === 'user').length;
  if (prompts > RECENT_HISTORY_TURNS || (!prompts && !hasMore)) return false;
  const conversationId = store.yeaftConversationId;
  const existing = store.messagesMap[conversationId] || [];
  if (existing.some(row => (row.sessionId ?? row.groupId) === sessionId)) return false;
  store.messagesMap[conversationId] = existing.concat(rows);
  pruneYeaftHistoryCache(store, { conversationId, agentId, sessionId, mode: 'recent' });
  store.yeaftSessionHistoryState[key] = {
    loaded: true, loading: false, count: rows.length, streamId, revision, latestSeq, replaySeq: latestSeq,
    oldestSeq, serverOldestFetchedSeq: oldestSeq, hasMore, serverHasMore: hasMore,
    validatedConnectionGeneration: -1,
  };
  store.syncActiveYeaftHistoryLoad();
  return true;
}
