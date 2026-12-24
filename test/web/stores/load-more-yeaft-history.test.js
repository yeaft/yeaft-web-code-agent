import { describe, it, expect, vi } from 'vitest';

// `conversationHandler.js` transitively imports `web/stores/auth.js`,
// which does `const { defineStore } = Pinia;` against a global Pinia
// (loaded before the browser modules). Shim it for Node-side tests.
const storeOptions = {};
globalThis.Pinia = {
  defineStore: (id, options) => { storeOptions[id] = options; return () => ({}); },
};

const { handleYeaftHistoryChunk } = await import('../../../web/stores/helpers/handlers/conversationHandler.js');
const { yeaftHistoryIdentityKey } = await import('../../../web/stores/helpers/yeaft-history-identity.js');

const { beginYeaftHistoryLoad, finishYeaftHistoryLoad, isCurrentYeaftHistoryResponse, syncActiveYeaftHistoryLoad } = await import('../../../web/stores/helpers/yeaft-history-load.js');

const { conversationRepositoryFor } = await import('../../../web/stores/helpers/conversation-repository.js');

function mkStore(overrides = {}) {
  const sent = [];
  const store = {
    currentView: 'yeaft',
    yeaftConversationId: 'yeaft-1',
    currentAgent: 'agent-1',
    yeaftHasMoreHistory: true,
    yeaftLoadingMoreHistory: false,
    yeaftOldestLoadedSeq: 100,
    yeaftSessionHistoryState: {},
    yeaftMessageWindowState: {},
    messagesMap: {},
    continueYeaftHistoryDelta: vi.fn(() => true),
    clearYeaftHistoryMemory: vi.fn(),
    sendWsMessage(msg) { sent.push(msg); },
    _sent: sent,
    ...overrides,
  };
  store.conversationRepository = conversationRepositoryFor(store);
  return store;
}

describe('Yeaft conversation loading state', () => {

  it('restores CLI conversations with ten recent turns or just the delta over resident history', async () => {
    await import('../../../web/stores/chat.js');
    const { restoreLastViewedConversation } = await import('../../../web/stores/helpers/handlers/agentHandler.js');
    vi.useFakeTimers();
    try {
      for (const count of [0, 26]) {
        const cached = Array.from({ length: count }, (_, i) => ({ dbMessageId: i + 1 }));
        const store = mkStore({ ...storeOptions.chat.actions, chatHistoryRequests: {},
          currentView: 'chat', lastViewedConversation: 'cli', conversations: [{ id: 'cli', agentId: 'agent-1' }],
          chatSessionState: count ? { cli: { hasMoreOlder: true } } : {},
          messagesMap: { cli: cached }, sendWsMessage: vi.fn(() => true) });
        expect(restoreLastViewedConversation(store)).toBe(true);
        const synced = store.sendWsMessage.mock.calls.map(([m]) => m).filter(m => m.type === 'sync_messages');
        expect(synced).toHaveLength(1);
        expect(synced[0].turns).toBe(count ? undefined : 10);
        expect(synced[0].afterMessageId).toBe(count || undefined);
        expect(store.hasMoreMessages).toBe(count > 0);
        if (count) expect(store.messagesMap.cli).toBe(cached);
      }
    } finally { vi.useRealTimers(); }
  });

  it('fills only missing prompts after a complete warm return, unless switched, stalled or exhausted', async () => {
    await import('../../../web/stores/chat.js');
    const key = yeaftHistoryIdentityKey('agent-1', 's');
    const row = { sessionId: 's', type: 'user' };
    for (const reason of ['fill', 'full', 'switch', 'stall', 'partial', 'manual', 'short']) {
      const state = { requestId: 'id', generation: 1, mode: reason === 'manual' ? 'older' : 'delta',
        serverHasMore: reason !== 'short', serverOldestFetchedSeq: 40,
        paginationError: reason === 'stall' ? 'history_cursor_no_progress' : null };
      const store = mkStore({ yeaftActiveSessionFilter: 's', yeaftSessionHistoryState: { [key]: state },
        messagesMap: { 'yeaft-1': [...Array(reason === 'full' ? 12 : 7).fill(row),
          { ...row, sessionId: 'other' }, { ...row, type: 'assistant' }, { ...row, _historyWindowDetached: true }] },
        loadMoreYeaftHistory: vi.fn() });
      storeOptions.chat.actions.finishYeaftHistoryLoad.call(store, {
        agentId: 'agent-1', sessionId: 's', requestId: 'id', mode: state.mode,
        hasMoreAfter: reason === 'partial',
      });
      if (reason === 'switch') store.yeaftActiveSessionFilter = 'other';
      await Promise.resolve();
      if (reason === 'fill') expect(store.loadMoreYeaftHistory).toHaveBeenCalledExactlyOnceWith(3,
        { agentId: 'agent-1', sessionId: 's', background: true });
      else expect(store.loadMoreYeaftHistory).not.toHaveBeenCalled();
    }
  });

  it.each([true, false])('refresh supersedes an older request (background=%s) without changing its committed cursor until the reply', async (background) => {
    await import('../../../web/stores/chat.js');
    vi.useFakeTimers();
    try {
      const scope = { agentId: 'agent-1', sessionId: 's', conversationId: 'yeaft-1' };
      const key = yeaftHistoryIdentityKey(scope.agentId, scope.sessionId);
      const siblingKey = yeaftHistoryIdentityKey('agent-2', scope.sessionId);
      const sibling = { loaded: true, loading: true, requestId: 'sibling-request', oldestSeq: 7 };
      const sent = [];
      const store = mkStore({ ...storeOptions.chat.actions, yeaftActiveSessionFilter: 's',
        yeaftConversationIdsByAgent: { 'agent-1': 'yeaft-1', 'agent-2': 'yeaft-2' },
        yeaftSessionHistoryState: { [siblingKey]: sibling }, sendWsMessage: msg => !!sent.push(msg) });
      const state = () => store.yeaftSessionHistoryState[key];
      const chunk = (requestId, mode, seq, patch = {}) => handleYeaftHistoryChunk(store, {
        ...scope, requestId, mode, oldestSeq: seq, hasMore: true,
        messages: [{ id: `m${seq}`, seq, role: 'user', content: `Q${seq}` }], ...patch,
      });
      const latestContents = () => store.messagesMap[scope.conversationId].map(row => row.content);
      chunk(null, 'recent', 50, { latestSeq: 50 });
      const live = { id: 'live', sessionId: 's', type: 'assistant', isStreaming: true, content: 'Live' };
      store.messagesMap[scope.conversationId].push(live);
      expect(store.loadMoreYeaftHistory(1, { background })).toBe(true);
      const older = sent.at(-1);
      expect(store.reloadYeaftMessages()).toBe(true);
      const refresh = sent.at(-1);
      expect(refresh).toMatchObject({ type: 'yeaft_load_history', agentId: scope.agentId, sessionId: scope.sessionId });
      expect(refresh.requestId).not.toBe(older.requestId);
      expect(store.reloadYeaftMessages()).toBe(refresh.requestId);
      expect(sent).toHaveLength(2);
      expect(state()).toMatchObject({ requestId: refresh.requestId, loading: true,
        serverOldestFetchedSeq: 50, hasMore: true, latestSeq: 50 });
      expect(state().pendingPageBeforeSeq).toBeUndefined();
      chunk(older.requestId, 'older', 40, { error: 'history_load_failed' });
      chunk(older.requestId, 'older', 40);
      vi.advanceTimersByTime(15_000);
      expect(state()).toMatchObject({ requestId: refresh.requestId, loading: true, error: null, serverOldestFetchedSeq: 50 });
      expect(latestContents()).toEqual(['Q50', 'Live']);
      chunk(refresh.requestId, 'recent', 60, { latestSeq: 60 });
      chunk(older.requestId, 'older', 40);
      expect(latestContents()).toEqual(['Q50', 'Q60', 'Live']);
      expect(store.yeaftSessionHistoryState[siblingKey]).toBe(sibling);
      expect(state()).toMatchObject({ loading: false, hasMore: true, serverOldestFetchedSeq: 60, latestSeq: 60 });
      expect(store.loadMoreYeaftHistory(1)).toBe(true);
      expect(sent.at(-1)).toMatchObject({ type: 'yeaft_load_more_history', beforeSeq: 60, pageKind: 'server' });
    } finally { vi.useRealTimers(); }
  });

  it('stops automatic backfill without limiting manual pagination or independent search', async () => {
    await import('../../../web/stores/chat.js');
    vi.useFakeTimers();
    try {
      const scope = { agentId: 'agent-1', sessionId: 's', conversationId: 'yeaft-1' };
      const sent = [];
      const searchRequests = [];
      const store = mkStore({ ...storeOptions.chat.actions, yeaftActiveSessionFilter: 's',
        agents: [{ id: scope.agentId, capabilities: ['session_history_search'] }],
        sendWsMessage: msg => !!(msg.type === 'yeaft_search_history' ? searchRequests : sent).push(msg) });
      const chunk = (mode, seq) => handleYeaftHistoryChunk(store, {
        ...scope, requestId: sent.at(-1).requestId, mode, oldestSeq: seq, latestSeq: 100, hasMore: true,
        messages: [{ id: `m${seq}`, seq, role: 'assistant', content: `A${seq}` }],
      });
      expect(store.reloadYeaftMessages()).toBe(true);
      chunk('recent', 100);
      await Promise.resolve();
      expect(sent).toHaveLength(2);
      expect(sent.at(-1)).toMatchObject({ type: 'yeaft_load_more_history', beforeSeq: 100 });
      expect(store.searchYeaftHistory('older match')).toBe(true);
      const search = searchRequests[0];
      expect(search).toMatchObject({ agentId: scope.agentId, sessionId: scope.sessionId, query: 'older match' });
      chunk('older', 90);
      await Promise.resolve();
      expect(sent).toHaveLength(2);
      expect(store.yeaftHasMoreHistory).toBe(true);
      expect(store.handleYeaftHistorySearchResult({ ...search, results: [{ messageId: 'm10' }],
        hasMore: true, nextBeforeSeq: 10 })).toBe(true);
      expect(store.searchYeaftHistory('older match', { append: true })).toBe(true);
      expect(searchRequests.at(-1)).toMatchObject({ beforeSeq: 10 });
      expect(store.loadMoreYeaftHistory(1)).toBe(true);
      expect(sent.at(-1)).toMatchObject({ type: 'yeaft_load_more_history', beforeSeq: 90 });
      chunk('older', 80);
      await Promise.resolve();
      expect(sent).toHaveLength(3);
    } finally { vi.useRealTimers(); }
  });

  it('projects resident history without reading message bodies or exposing prefetched and other Session rows', async () => {
    const { sliceScopedYeaftMessagesByRecentTurns: project, hasHiddenScopedYeaftMessageTurns: hidden } =
      await import('../../../web/stores/helpers/yeaft-message-window.js');
    const content = vi.fn(() => 'older');
    const first = { groupId: 's', type: 'user', get content() { return content(); } };
    const last = { sessionId: 's', type: 'user', content: 'newer' };
    const rows = [first, { ...last, sessionId: 'other' }, { ...last, _historyWindowPrefetched: true }, last];
    const visible = project(rows, 's');
    expect(hidden(rows, 's')).toBe(false);
    expect(content).not.toHaveBeenCalled();
    expect(visible).toHaveLength(2);
    expect(visible[0]).toBe(first);
    expect(visible[1]).toBe(last);
    expect(project(rows, 's', 1)).toEqual([last]);
    expect(hidden(rows, 's', 1)).toBe(true);
  });

  it('retains the entire explicitly paged prefix past 500 turns through delta and terminal cleanup', async () => {
    const { pruneConversationMessageRetention } = await import('../../../web/stores/helpers/yeaft-history-cache.js');
    const scope = { agentId: 'agent-1', sessionId: 's', conversationId: 'yeaft-1' };
    const key = yeaftHistoryIdentityKey(scope.agentId, scope.sessionId);
    const store = mkStore({ yeaftActiveSessionFilter: 's' });
    const page = (mode, first, last) => handleYeaftHistoryChunk(store, {
      ...scope, mode, oldestSeq: first, latestSeq: Math.max(last, 540), hasMore: first > 1,
      messages: Array.from({ length: last - first + 1 }, (_, index) => {
        const seq = first + index;
        return { id: `m${seq}`, seq, role: 'user', content: `Q${seq}`, userTurnId: `u${seq}` };
      }),
    });
    page('recent', 41, 540);
    page('older', 21, 40);
    const rows = store.messagesMap[scope.conversationId];
    expect(rows[0].content).toBe('Q21');
    expect(store.yeaftSessionHistoryState[key].oldestSeq).toBe(21);
    page('older', 1, 20);
    expect(store.yeaftSessionHistoryState[key].hasMore).toBe(false);
    page('delta', 541, 541);
    pruneConversationMessageRetention(store, scope);
    expect(rows.map(row => row.seq)).toEqual(Array.from({ length: 541 }, (_, index) => index + 1));
    expect(store.yeaftHistoryCacheState[key].ranges).toEqual([{ startSeq: 1, endSeq: 541 }]);
  });


  it('pins the boundary and request metadata while the first older page races terminal delivery', async () => {
    const { pruneConversationMessageRetention, pruneYeaftHistoryCache } = await import('../../../web/stores/helpers/yeaft-history-cache.js');
    const scope = { agentId: 'agent-1', sessionId: 's', conversationId: 'yeaft-1' };
    const key = yeaftHistoryIdentityKey(scope.agentId, scope.sessionId);
    const rows = [41, 42].map(seq => ({ sessionId: 's', type: 'user', seq, id: `m${seq}` }));
    const store = mkStore({ yeaftActiveSessionFilter: 's', messagesMap: { 'yeaft-1': rows },
      yeaftSessionHistoryState: { [key]: { loaded: true, serverOldestFetchedSeq: 41, pendingPageBeforeSeq: 41 } },
      finishYeaftHistoryLoad(...args) { finishYeaftHistoryLoad(this, ...args); } });
    const { requestId } = beginYeaftHistoryLoad(store, { ...scope, mode: 'older', preserveLoaded: true });
    rows.push({ sessionId: 's', type: 'user', seq: 43, id: 'm43' });
    const limits = { maxTurnsPerSession: 2 };
    pruneConversationMessageRetention(store, { ...scope, limits });
    pruneYeaftHistoryCache(store, { ...scope, limits }); // Concurrent outline response.
    expect(store.yeaftSessionHistoryState[key].pendingPageBeforeSeq).toBe(41);
    handleYeaftHistoryChunk(store, { ...scope, requestId, mode: 'older', oldestSeq: 40, hasMore: true,
      messages: [{ id: 'm40', seq: 40, role: 'user', content: 'Q40' }] });
    expect(rows.map(row => row.seq)).toEqual([40, 41, 42, 43]);
    expect(store.yeaftSessionHistoryState[key].serverOldestFetchedSeq).toBe(40);
  });

  it('removes idle history from both bridge projections without losing sibling or live rows', async () => {
    await import('../../../web/stores/chat.js');
    const { pruneYeaftHistoryCache, enforceYeaftHistoryBudget } = await import('../../../web/stores/helpers/yeaft-history-cache.js');
    const { migrateYeaftConversationState, rememberYeaftConversationPromotion } =
      await import('../../../web/stores/helpers/yeaft-conversation-state.js');
    for (const readyFirst of [true, false]) {
      const key = yeaftHistoryIdentityKey('a', 's');
      const store = mkStore({ ...storeOptions.chat.actions, currentAgent: 'b', yeaftActiveSessionFilter: 'b',
        yeaftConversationId: 'cb', yeaftConversationIdsByAgent: { a: 'old', b: 'cb' },
        messagesMap: { old: [{ sessionId: 's', id: 'm1', type: 'user', content: 'stale' },
          { sessionId: 'other', id: 'm2', type: 'user', content: 'keep' }] },
        yeaftSessionHistoryState: { [key]: { loaded: true, streamId: 'old' } }, syncActiveYeaftHistoryLoad: vi.fn() });
      pruneYeaftHistoryCache(store, { agentId: 'a', sessionId: 's', conversationId: 'old' });
      const ready = () => {
        migrateYeaftConversationState(store, 'old', 'new', { removeSource: false });
        rememberYeaftConversationPromotion(store, 'a', 'old', 'new');
        store.yeaftConversationIdsByAgent.a = 'new';
      };
      if (readyFirst) ready();
      handleYeaftHistoryChunk(store, { agentId: 'a', sessionId: 's', conversationId: 'new', mode: 'delta',
        messages: [{ id: 'm3', seq: 3, role: 'assistant', content: 'tail' }] });
      if (!readyFirst) ready();
      store.messagesMap.old.push({ sessionId: 's', type: 'assistant', isStreaming: true });
      enforceYeaftHistoryBudget(store, { maxBytes: 0 });
      expect(store.yeaftHistoryCacheState[key]).toBeDefined();
      store.messagesMap.old.pop();
      enforceYeaftHistoryBudget(store, { maxBytes: 0 });
      expect(store.yeaftHistoryCacheState[key]).toBeUndefined();
      expect(store.yeaftSessionHistoryState[key]).toBeUndefined();
      for (const id of ['old', 'new']) expect(store.messagesMap[id].map(row => row.content)).toEqual(['keep']);
      migrateYeaftConversationState(store, 'old', 'new');
      expect(store.messagesMap.new.some(row => row.sessionId === 's')).toBe(false);
    }
  });

  it('evicts whole idle Sessions by decaying visits per byte, then requires a cold replay', async () => {
    await import('../../../web/stores/chat.js');
    const { pruneYeaftHistoryCache, enforceYeaftHistoryBudget, touchYeaftHistoryCache } =
      await import('../../../web/stores/helpers/yeaft-history-cache.js');
    const { shouldReplayYeaftSessionHistory } = await import('../../../web/stores/helpers/messages.js');
    const key = yeaftHistoryIdentityKey;
    const store = mkStore({ ...storeOptions.chat.actions, currentAgent: 'a', yeaftActiveSessionFilter: 'same',
      yeaftConversationId: 'ca', yeaftConversationIdsByAgent: { a: 'ca', b: 'cb' },
      yeaftSessionAgentById: { same: 'b' }, resolveYeaftSessionAgentId: () => 'a', messagesMap: { ca: [], cb: [] },
      yeaftUnreadSessionKeys: { [key('b', 'same')]: true },
      isYeaftSessionProcessing: id => id === 'running', syncActiveYeaftHistoryLoad: vi.fn(),
      transcriptReadingPositions: new Map(),
    });
    const add = (agentId, sessionId, length, extra = {}) => {
      const conversationId = store.yeaftConversationIdsByAgent[agentId];
      const id = key(agentId, sessionId);
      store.messagesMap[conversationId].push({ type: 'user', sessionId, seq: 1 },
        { type: 'assistant', sessionId, seq: 2, toolResult: { content: 'x'.repeat(length) }, ...extra });
      store.yeaftSessionHistoryState[id] = { loaded: true, latestSeq: 2, generation: 1 };
      pruneYeaftHistoryCache(store, { agentId, sessionId, conversationId, now: 1 });
      return id;
    };
    const active = add('a', 'same', 9000);
    const cold = add('b', 'same', 4000);
    const hot = add('b', 'warm', 5000);
    const small = add('b', 'tiny', 100);
    const protectedKeys = [active, add('a', 'running', 8000), add('a', 'pending', 8000, { isStreaming: true }),
      add('a', 'ask', 8000, { type: 'tool-use', askPending: true }), add('b', 'loading', 8000),
      add('b', 'unsent', 8000, { type: 'user', deliveryState: 'unconfirmed' })];
    store.yeaftSessionHistoryState[key('b', 'loading')].loading = true;
    touchYeaftHistoryCache(store, 'b', 'warm', 2);
    // Background responses do not count as visits or erase past visits.
    pruneYeaftHistoryCache(store, { agentId: 'b', sessionId: 'same', conversationId: 'cb', now: 3 });
    const total = () => Object.values(store.yeaftHistoryCacheState).reduce((n, entry) => n + entry.estimatedBytes, 0);
    const maxBytes = total() - store.yeaftHistoryCacheState[cold].estimatedBytes;
    enforceYeaftHistoryBudget(store, { maxBytes }, 4);
    expect(total()).toBe(maxBytes);
    expect(store.yeaftHistoryCacheState[hot]).toBeDefined();
    expect(store.yeaftHistoryCacheState[small]).toBeDefined();
    expect(store.messagesMap.cb.some(row => row.sessionId === 'same')).toBe(false);
    expect(store.yeaftSessionHistoryState[cold]).toBeUndefined();
    expect(shouldReplayYeaftSessionHistory({ sessionState: store.yeaftSessionHistoryState[cold],
      hasCachedSessionRows: false, force: true })).toBe(true);
    expect(store.yeaftUnreadSessionKeys[cold]).toBe(true);
    expect(store.yeaftSessionAgentById.same).toBe('b');
    expect(store.messagesMap.ca.filter(row => row.sessionId === 'same')).toHaveLength(2);
    add('b', 'new', 5000);
    touchYeaftHistoryCache(store, 'b', 'new', 1_800_001);
    enforceYeaftHistoryBudget(store, { maxBytes: total() - 1 }, 1_800_001);
    expect(store.yeaftHistoryCacheState[hot]).toBeUndefined();
    enforceYeaftHistoryBudget(store, { maxBytes: 0 });
    expect(Object.keys(store.yeaftHistoryCacheState).sort()).toEqual(protectedKeys.sort());
  });

  it('updates cache ranges without serializing bodies or rewriting rows unless a turn is evicted', async () => {
    const { pruneYeaftHistoryCache } = await import('../../../web/stores/helpers/yeaft-history-cache.js');
    const content = vi.fn(() => 'long reply');
    const rows = [
      { sessionId: 's', seq: 1, type: 'user' },
      { sessionId: 's', seq: 2, type: 'assistant', get content() { return content(); } },
      { sessionId: 'other', seq: 3, type: 'user' },
      { sessionId: 's', seq: 4, type: 'user' },
    ];
    const splice = vi.spyOn(rows, 'splice');
    const store = { messagesMap: { c: rows } };
    const scope = { agentId: 'a', sessionId: 's', conversationId: 'c' };
    const summary = () => store.yeaftHistoryCacheState[yeaftHistoryIdentityKey('a', 's')];
    pruneYeaftHistoryCache(store, scope);
    pruneYeaftHistoryCache(store, scope);
    expect(splice).not.toHaveBeenCalled();
    expect(content).not.toHaveBeenCalled();
    expect(summary()).toMatchObject({ rangeEpoch: 1, rowCount: 3, ranges: [{ startSeq: 1, endSeq: 2 }, { startSeq: 4, endSeq: 4 }] });
    pruneYeaftHistoryCache(store, { ...scope, limits: { maxTurnsPerSession: 1 } });
    expect(rows.map(row => row.seq)).toEqual([3, 4]);
    expect(summary()).toMatchObject({ rangeEpoch: 2, rowCount: 1, ranges: [{ startSeq: 4, endSeq: 4 }] });
  });

  it('keeps the active Agent cursor intact when a same-id Session chunk arrives late from another Agent', () => {
    const sessionId = 'session_default';
    const agentAKey = yeaftHistoryIdentityKey('agent-a', sessionId);
    const agentBKey = yeaftHistoryIdentityKey('agent-b', sessionId);
    const store = mkStore({
      currentAgent: 'agent-b',
      yeaftActiveSessionFilter: sessionId,
      yeaftConversationId: 'conv-b',
      yeaftConversationIdsByAgent: { 'agent-a': 'conv-a', 'agent-b': 'conv-b' },
      yeaftLoadingMoreHistory: true,
      yeaftHasMoreHistory: true,
      yeaftOldestLoadedSeq: 10,
      yeaftSessionHistoryState: {
        [agentAKey]: { loaded: true, loading: true, latestSeq: 7, hasMore: true, oldestSeq: 3 },
        [agentBKey]: { loaded: true, loading: true, latestSeq: 20, hasMore: true, oldestSeq: 10 },
      },
      messagesMap: { 'conv-a': [], 'conv-b': [{ type: 'user', content: 'B', sessionId }] },
    });

    handleYeaftHistoryChunk(store, {
      type: 'yeaft_history_chunk',
      agentId: 'agent-a',
      conversationId: 'conv-a',
      sessionId,
      mode: 'recent',
      messages: [{ id: '000001-a', role: 'user', content: 'A', sessionId }],
      latestSeq: 1,
      oldestSeq: 1,
      hasMore: false,
    });

    expect(store.messagesMap['conv-a']).toEqual(expect.arrayContaining([
      expect.objectContaining({ content: 'A', sessionId }),
    ]));
    expect(store.messagesMap['conv-b']).toEqual([expect.objectContaining({ content: 'B' })]);
    expect(store.yeaftConversationId).toBe('conv-b');
    expect(store.yeaftConversationIdsByAgent).toEqual({ 'agent-a': 'conv-a', 'agent-b': 'conv-b' });

    expect(store.yeaftSessionHistoryState[agentAKey]).toEqual(expect.objectContaining({
      loading: false, latestSeq: 1, hasMore: false, oldestSeq: 1,
    }));
    expect(store.yeaftSessionHistoryState[agentBKey]).toEqual({
      loaded: true, loading: true, latestSeq: 20, hasMore: true, oldestSeq: 10,
    });
    expect(store.yeaftHasMoreHistory).toBe(true);
    expect(store.yeaftOldestLoadedSeq).toBe(10);
    expect(store.yeaftLoadingMoreHistory).toBe(true);

    handleYeaftHistoryChunk(store, {
      type: 'yeaft_history_chunk',
      agentId: 'agent-b',
      conversationId: 'conv-b-replacement',
      sessionId,
      mode: 'delta',
      messages: [{ id: '000021-b', role: 'assistant', content: 'replacement', sessionId }],
      latestSeq: 21,
      hasMore: false,
    });
    expect(store.yeaftConversationId).toBe('conv-b');
    expect(store.activeConversations || []).not.toContain('conv-b-replacement');
    expect(store.messagesMap['conv-b']).toEqual([expect.objectContaining({ content: 'B' })]);
    expect(store.messagesMap['conv-b-replacement']).toEqual([
      expect.objectContaining({ content: 'replacement', sessionId }),
    ]);
  });
});

describe('IndexedDB recent Session snapshots', () => {
  it('only caches search rows once a regular page confirms them, without advancing past missing rows', async () => {
    const { handleYeaftHistoryWindow } = await import('../../../web/stores/helpers/handlers/conversationHandler.js');
    const db = await import('../../../web/stores/helpers/yeaft-tail-db.js');
    const { saveReloadTail } = await import('../../../web/stores/helpers/yeaft-reload-tail.js');
    vi.stubGlobal('indexedDB', {});
    const put = vi.spyOn(db, 'putTail').mockResolvedValue(null);
    const auth = { userId: 'owner', isAuthenticated: true, skipAuth: true, authGeneration: 1 };
    const scope = { agentId: 'agent-1', sessionId: 's', conversationId: 'yeaft-1' };
    const rows = [95, 96, 97, 98, 99, 100].map(seq => ({ id: `m${seq}`, seq, ts: seq,
      role: [96, 98].includes(seq) ? 'user' : 'assistant', content: `row ${seq}` }));
    try {
      for (const prefetch of [true, false]) {
        const store = mkStore({ yeaftActiveSessionFilter: 's', yeaftConversationIdsByAgent: { 'agent-1': 'yeaft-1' },
          sidebarCatalogOwnerId: 'owner', sidebarCatalogAuthGeneration: 1,
          hasAgentCapability: () => true, hasKnownYeaftSession: () => true });
        handleYeaftHistoryChunk(store, { ...scope, mode: 'recent', requestId: 'recent', streamId: 'stream',
          revision: 1, latestSeq: 100, oldestSeq: 98, hasMore: true, messages: rows.slice(3) });
        handleYeaftHistoryWindow(store, { ...scope, prefetch, messages: rows.slice(0, 3) });
        handleYeaftHistoryChunk(store, { ...scope, mode: 'older', requestId: 'older', oldestSeq: 96,
          hasMore: true, messages: rows.slice(1, 3) });
        await saveReloadTail(store, auth, 'agent-1', 's');
        const tail = put.mock.lastCall?.[1].payload;
        expect(tail).toMatchObject({ oldestSeq: 96, latestSeq: 100, hasMore: true });
        expect(tail.rows.map(row => row.seq)).toEqual([96, 97, 98, 99, 100]);
        expect(store.messagesMap['yeaft-1']).toHaveLength(6);
        put.mockClear();
        // If a page advances across a search-only row without confirming it,
        // retain the previous snapshot rather than caching a hole.
        handleYeaftHistoryChunk(store, { ...scope, mode: 'older', requestId: 'hidden', oldestSeq: 94,
          hasMore: true, messages: [] });
        await saveReloadTail(store, auth, 'agent-1', 's');
        expect(put).not.toHaveBeenCalled();
      }
    } finally {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  it('encrypts the ten-turn projection and rejects stale owners, scopes, keys, expiry and delayed reads', async () => {
    const db = await import('../../../web/stores/helpers/yeaft-tail-db.js');
    const { saveReloadTail, tryDiskBootstrap, discardReloadTail } = await import('../../../web/stores/helpers/yeaft-reload-tail.js');
    const { yeaftPersistedMessageIdentity } = await import('../../../web/stores/helpers/yeaft-history-identity.js');
    const nacl = (await import('tweetnacl')).default;
    vi.stubGlobal('nacl', { ...nacl, util: (await import('tweetnacl-util')).default });
    vi.stubGlobal('pako', (await import('pako')).default);
    vi.stubGlobal('indexedDB', {});
    const put = vi.spyOn(db, 'putTail').mockResolvedValue(null);
    const read = vi.spyOn(db, 'readTail');
    const key = yeaftHistoryIdentityKey('agent-1', 's');
    const auth = { userId: 'owner', isAuthenticated: true, sessionKey: nacl.randomBytes(32), authGeneration: 1 };
    const fresh = () => mkStore({ yeaftActiveSessionFilter: 's', yeaftConversationIdsByAgent: { 'agent-1': 'yeaft-1' },
      sidebarCatalogOwnerId: 'owner', sidebarCatalogAuthGeneration: 1, syncActiveYeaftHistoryLoad: vi.fn(),
      hasAgentCapability: () => true, hasKnownYeaftSession: () => true });
    try {
      const source = fresh();
      source.yeaftSessionHistoryState[key] = { loaded: true, revision: 1, streamId: 'stream', latestSeq: 30, replaySeq: 12 };
      source.messagesMap['yeaft-1'] = Array.from({ length: 12 }, (_, i) => ({
        seq: i + 1, id: `m${i + 1}`, sessionId: 's', type: 'user', content: `secret prompt ${i + 1}`, isHistory: true,
        stableKey: yeaftPersistedMessageIdentity('agent-1', 's', `m${i + 1}`),
      }));
      source.messagesMap['yeaft-1'].push({ type: 'assistant', sessionId: 's', isStreaming: true, seq: 30 });
      await saveReloadTail(source, auth, 'agent-1', 's');
      const [scope, record] = put.mock.calls[0];
      expect(scope).toEqual(['owner', 'agent-1', 's']);
      expect(JSON.stringify(record)).not.toContain('secret prompt');
      const live = { type: 'user', id: 'm13', messageId: 'm13', sessionId: 's', content: 'live',
        stableKey: yeaftPersistedMessageIdentity('agent-1', 's', 'm13') };
      source.messagesMap['yeaft-1'].push(live);
      source.yeaftSessionHistoryState[key].replaySeq = 13;
      await saveReloadTail(source, auth, 'agent-1', 's');
      expect(put).toHaveBeenCalledTimes(1); // never skip an unprojected durable m13
      handleYeaftHistoryChunk(source, { agentId: 'agent-1', sessionId: 's', conversationId: 'yeaft-1',
        mode: 'delta', latestSeq: 13, streamId: 'stream', revision: 1,
        messages: [{ role: 'user', id: 'm13', content: 'live' }] });
      expect(live).toMatchObject({ seq: 13, isHistory: true });
      expect(source.messagesMap['yeaft-1'].filter(row => row.id === 'm13')).toHaveLength(1);
      await saveReloadTail(source, auth, 'agent-1', 's');
      expect(put).toHaveBeenCalledTimes(2);
      vi.spyOn(db, 'touchTail').mockResolvedValue(null);
      const day = 86400000;
      const now = Date.now();
      vi.useFakeTimers();
      vi.setSystemTime(now + 45 * day);
      for (const reason of ['ok', 'account', 'session', 'agent', 'expired', 'key', 'switched', 'timeout']) {
        discardReloadTail(null);
        const store = fresh();
        const identity = { ...auth };
        if (reason === 'account') store.sidebarCatalogOwnerId = identity.userId = 'other';
        if (reason === 'agent') {
          store.currentAgent = 'b';
          store.yeaftConversationIdsByAgent.b = 'yeaft-1';
        }
        if (reason === 'session') store.yeaftActiveSessionFilter = 'other';
        if (reason === 'key') identity.sessionKey = nacl.randomBytes(32);
        const resume = vi.fn();
        let complete;
        read.mockReturnValueOnce(new Promise(resolve => { complete = resolve; }));
        expect(tryDiskBootstrap(store, identity, store.currentAgent, store.yeaftActiveSessionFilter, resume)).toBe(true);
        if (reason === 'switched') store.yeaftActiveSessionFilter = 'another';
        if (reason === 'ok') {
          // A cold browser can take >100ms even though the entire tail is on disk.
          await vi.advanceTimersByTimeAsync(200);
          expect(resume).not.toHaveBeenCalled();
        }
        if (reason === 'timeout') {
          await vi.advanceTimersByTimeAsync(300);
          expect(resume).toHaveBeenCalledOnce();
        }
        complete({ ...record, lastAccessed: Date.now() - 14 * day + (reason === 'expired' ? 0 : 1) });
        await vi.advanceTimersByTimeAsync(0);
        expect(resume).toHaveBeenCalledTimes(reason === 'switched' ? 0 : 1);
        if (reason === 'ok') {
          expect(db.touchTail).toHaveBeenCalledOnce();
          expect(store.messagesMap['yeaft-1']).toHaveLength(10);
          expect(store.yeaftSessionHistoryState[key]).toMatchObject({ latestSeq: 12, oldestSeq: 3, hasMore: true });
        } else expect(store.messagesMap['yeaft-1']).toBeUndefined();
      }
      expect(db.touchTail).toHaveBeenCalledOnce();
    } finally {
      discardReloadTail(null);
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });
});
