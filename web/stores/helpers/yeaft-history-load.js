import { yeaftHistoryIdentityKey } from './yeaft-history-identity.js';
import { clearPendingYeaftHistoryPage } from './yeaft-history-pagination.js';

export const YEAFT_HISTORY_SLOW_MS = 15_000;
export const YEAFT_HISTORY_LOAD_TIMEOUT_MS = 60_000;
export const YEAFT_HISTORY_PAGE_TIMEOUT_MS = 15_000;

function normalizeRequestId(value) {
  return typeof value === 'string' && value ? value : null;
}

function loadState(store, sessionKey) {
  return store?.yeaftSessionHistoryState?.[sessionKey] || null;
}

export function yeaftHistoryNeedsReconnectValidation(store, state) {
  return !!state?.loaded && (state.validatedConnectionGeneration ?? 0) !== (store.chatHistoryConnectionGeneration ?? 0);
}

export function activeYeaftHistoryIdentity(store) {
  let sessionId = store?.yeaftActiveSessionFilter || null;
  if (!sessionId) {
    try {
      const sessions = typeof window !== 'undefined' && window.Pinia?.useSessionsStore?.();
      sessionId = sessions?.activeSessionId || null;
    } catch (_) {}
  }
  if (!sessionId) return { agentId: store?.currentAgent || null, sessionId: null, sessionKey: '' };
  const agentId = (() => {
    try {
      const sessions = typeof window !== 'undefined' && window.Pinia?.useSessionsStore?.();
      const activeSession = sessions?.activeSessionKey
        ? sessions.sessions?.[sessions.activeSessionKey]
        : null;
      if (activeSession?.id === sessionId && activeSession.agentId) return activeSession.agentId;
    } catch (_) {}
    return typeof store?.resolveYeaftSessionAgentId === 'function'
      ? store.resolveYeaftSessionAgentId(sessionId)
      : store?.currentAgent || null;
  })();
  return {
    agentId,
    sessionId,
    sessionKey: yeaftHistoryIdentityKey(agentId, sessionId),
  };
}

export function beginYeaftHistoryLoad(store, {
  agentId,
  sessionId,
  mode = 'recent',
  preserveLoaded = false,
  latestSeq = null,
} = {}) {
  if (!agentId || !sessionId) return null;
  const sessionKey = yeaftHistoryIdentityKey(agentId, sessionId);
  const previous = loadState(store, sessionKey) || {};
  const generation = Number(previous.generation || 0) + 1;
  const requestId = `yeaft_history_${generation}_${crypto.randomUUID()}`;
  const next = {
    ...previous,
    // Refreshes are stale-while-revalidate. Once a Session has a committed
    // history window, starting a recent replay must not make that window look
    // unloaded or clear its pagination metadata before the replacement lands.
    // A first-ever load still starts with loaded=false because `previous` is
    // empty. `preserveLoaded` remains relevant for delta/older callers that may
    // begin from a partially initialized state.
    loaded: !!previous.loaded,
    loading: true,
    slow: false,
    error: null,
    requestId,
    generation,
    mode,
    background: mode === 'prefetch',
    requestedAt: Date.now(),
    latestSeq: Number.isFinite(latestSeq) ? latestSeq : (previous.latestSeq ?? null),
  };
  if (!preserveLoaded) {
    // With a new tail fence, keep committed cursors but retire the superseded
    // request's in-flight work. A failed replay can then retry the same page.
    next.syncingAfterSeq = null;
    clearPendingYeaftHistoryPage(next);
    if (!previous.loaded) {
      next.hasMore = false;
      next.oldestSeq = null;
      next.serverOldestFetchedSeq = null;
      next.serverHasMore = false;
      next.gapQueue = [];
      next.requestedBeforeSeqs = [];
      next.count = 0;
    }
  }
  store.yeaftSessionHistoryState = {
    ...(store.yeaftSessionHistoryState || {}),
    [sessionKey]: next,
  };
  syncActiveYeaftHistoryLoad(store);
  return { sessionKey, requestId, generation, state: next };
}

export function isCurrentYeaftHistoryResponse(store, msg = {}) {
  const sessionId = msg.sessionId ?? msg.groupId ?? null;
  if (!sessionId) return false;
  const agentId = msg.agentId || store?.yeaftSessionAgentById?.[sessionId] || null;
  const sessionKey = yeaftHistoryIdentityKey(agentId, sessionId);
  const state = loadState(store, sessionKey);
  const responseRequestId = normalizeRequestId(msg.requestId);
  // Once a mutation fences this Session, uncorrelated legacy replays can
  // never prove they reflect it (including after a fresh chunk has landed).
  if (!responseRequestId && store.yeaftTurnDeleteHistoryBySession?.[sessionKey]) return false;
  if (!state) return responseRequestId === null;
  const pendingRequestId = normalizeRequestId(state.requestId);
  if (responseRequestId) return responseRequestId === pendingRequestId;
  return pendingRequestId === null;
}

export function finishYeaftHistoryLoad(store, msg = {}, patch = {}) {
  if (!isCurrentYeaftHistoryResponse(store, msg)) return null;
  const sessionId = msg.sessionId ?? msg.groupId ?? null;
  const agentId = msg.agentId || store?.yeaftSessionAgentById?.[sessionId] || null;
  const sessionKey = yeaftHistoryIdentityKey(agentId, sessionId);
  const previous = loadState(store, sessionKey) || {};
  const next = {
    ...previous,
    ...patch,
    loading: false,
    slow: false,
    error: null,
    requestId: null,
    completedAt: Date.now(),
  };
  store.yeaftSessionHistoryState = {
    ...(store.yeaftSessionHistoryState || {}),
    [sessionKey]: next,
  };
  syncActiveYeaftHistoryLoad(store);
  return next;
}

export function markYeaftHistoryLoadSlow(store, { agentId, sessionId, requestId }) {
  const sessionKey = yeaftHistoryIdentityKey(agentId, sessionId);
  const previous = loadState(store, sessionKey);
  if (!previous?.loading || previous.requestId !== requestId) return false;
  store.yeaftSessionHistoryState = {
    ...store.yeaftSessionHistoryState,
    [sessionKey]: { ...previous, slow: true },
  };
  return true;
}

export function failYeaftHistoryLoad(store, {
  agentId, sessionId, requestId, error = 'history_load_failed', acceptLateChunk = false,
} = {}) {
  if (!agentId || !sessionId || !requestId) return false;
  const sessionKey = yeaftHistoryIdentityKey(agentId, sessionId);
  const previous = loadState(store, sessionKey);
  if (!previous || previous.requestId !== requestId
      || (!previous.loading && (acceptLateChunk || previous.error !== 'history_load_timeout'))) return false;
  store.yeaftSessionHistoryState = {
    ...(store.yeaftSessionHistoryState || {}),
    [sessionKey]: {
      ...previous,
      loading: false,
      slow: false,
      error,
      // Only the current read can recover. Retry replaces this ID, and
      // interruption/eviction retires it with the rest of the request state.
      requestId: acceptLateChunk ? requestId : null,
      syncingAfterSeq: null,
      completedAt: Date.now(),
    },
  };
  syncActiveYeaftHistoryLoad(store);
  return true;
}

// A new socket cannot receive the old socket's correlated chunks. Keep the
// committed cache but release the request fences so revalidation can start.
export function interruptYeaftHistoryLoads(store) {
  const entries = Object.entries(store.yeaftSessionHistoryState || {});
  if (!entries.some(([, state]) => state.loading || state.requestId)) return;
  store.yeaftSessionHistoryState = Object.fromEntries(entries.map(([key, state]) => [key, state.loading || state.requestId
    ? { ...state, loading: false, slow: false, requestId: null, syncingAfterSeq: null }
    : state]));
  syncActiveYeaftHistoryLoad(store);
}

export function syncActiveYeaftHistoryLoad(store) {
  const { sessionKey } = activeYeaftHistoryIdentity(store);
  const state = sessionKey ? loadState(store, sessionKey) : null;
  // Background prefetch owns the per-Session request fence but no visible
  // spinner or manual-load gate; scrolling can continue against resident rows.
  store.yeaftLoadingMoreHistory = !!state?.loading && state?.mode !== 'prefetch';
  store.yeaftHistoryLoadError = state?.error || null;
  store.yeaftHasMoreHistory = !!state?.hasMore;
  store.yeaftOldestLoadedSeq = Number.isFinite(state?.serverOldestFetchedSeq)
    ? state.serverOldestFetchedSeq
    : (Number.isFinite(state?.oldestSeq) ? state.oldestSeq : null);
  return state;
}

export function activeYeaftHistoryLoadState(store) {
  const { sessionKey } = activeYeaftHistoryIdentity(store);
  return sessionKey ? loadState(store, sessionKey) : null;
}
