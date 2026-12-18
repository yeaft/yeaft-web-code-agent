// @vitest-environment happy-dom

import { describe, expect, it, vi } from 'vitest';
import * as Vue from 'vue';
import { mount } from '@vue/test-utils';
import { liveSessionToolsByExecution } from '../../web/stores/helpers/session-tool-details.js';
import { sessionActivityRows } from '../../web/stores/helpers/session-activity.js';
import { sessionExecutionKey } from '../../web/stores/helpers/yeaft-session-identity.js';
import en from '../../web/i18n/en.js';
import { applySubAgentUsage } from '../../web/stores/helpers/sub-agent-usage.js';
import { createI18n } from '../../web/utils/i18n.js';
const storeFactories = new Map();
function defineStore(id, options) {
  return () => {
    if (storeFactories.has(id)) return storeFactories.get(id);
    const instance = Vue.reactive({ ...(typeof options.state === 'function' ? options.state() : {}) });
    for (const [name, getter] of Object.entries(options.getters || {})) {
      Object.defineProperty(instance, name, {
        enumerable: true,
        get() { return getter.call(instance, instance); },
      });
    }
    for (const [name, action] of Object.entries(options.actions || {})) {
      instance[name] = action.bind(instance);
    }
    storeFactories.set(id, instance);
    return instance;
  };
}
const runtimeSessionsStore = Vue.reactive({
  sessionList: [],
  activeSessionId: null,
  activeAgentId: null,
  activeSessionKey: null,
  sessions: {},
  sessionById(sessionId, agentId = null) {
    return this.sessionList.find(row => row.id === sessionId && (!agentId || row.agentId === agentId)) || null;
  },
  setActive(sessionId, agentId = null) {
    this.activeSessionId = sessionId;
    this.activeAgentId = agentId;
    this.activeSessionKey = agentId && sessionId ? `${agentId}\u001f${sessionId}` : sessionId;
    if (this.activeSessionKey && !this.sessions[this.activeSessionKey]) {
      this.sessions[this.activeSessionKey] = { id: sessionId, agentId };
    }
  },
});
globalThis.Pinia = {
  ...(globalThis.Pinia || {}),
  defineStore,
  useSessionsStore: () => runtimeSessionsStore,
};
const { useChatStore } = await import('../../web/stores/chat.js');
const { useSessionsStore } = await import('../../web/stores/sessions.js');
const { handleAgentList } = await import('../../web/stores/helpers/handlers/agentHandler.js');
const { handleYeaftHistoryChunk } = await import('../../web/stores/helpers/handlers/conversationHandler.js');
const { default: ChatInput } = await import('../../web/components/ChatInput.js');
const { default: MessageItem } = await import('../../web/components/MessageItem.js');
const { default: ToolLine } = await import('../../web/components/ToolLine.js');

describe('Session collaboration UI and attribution', () => {
  function setup() {
    storeFactories.clear();
    runtimeSessionsStore.sessionList = ['source', 'target', 'task', 'hidden'].map(id => ({
      id, agentId: 'agent-a', ...(id === 'task' ? { task: {} } : {}),
    })).concat({ id: 'target', agentId: 'agent-b' });
    runtimeSessionsStore.setActive('source', 'agent-a');
    const store = useChatStore();
    Object.assign(store, {
      currentView: 'yeaft', currentAgent: 'agent-a', yeaftAgentId: 'agent-a', yeaftActiveSessionFilter: 'source',
      yeaftConversationId: 'conv', yeaftConversationIdsByAgent: { 'agent-a': 'conv' }, activeConversations: ['conv'],
      authenticated: true, _hasHandledAgentList: true, connectionState: 'connected',
      sessionCollaborationSupported: true,
      agents: ['agent-a', 'agent-b'].map(id => ({ id, online: true, capabilities: ['session_collaboration', 'session_send_retry'] })),
      sessionCatalogProtocolSupported: true, sessionCatalogLoaded: true, sidebarCatalogAuthGeneration: 0,
      sessionCatalog: runtimeSessionsStore.sessionList.map(({ id, agentId }) => ({
        catalogKey: `${agentId}/${id}`, title: id, availability: 'online', hidden: id === 'hidden',
        routeRef: { agentId, sessionId: id, runtimeProvider: 'yeaft' },
      })),
      sendWsMessage: vi.fn(() => true),
    });
    Object.assign(globalThis.Pinia, { useChatStore, useAuthStore: () => ({}), useVpStore: () => ({}) });
    globalThis.Vue = Vue;
    return store;
  }

  const i18n = { install: app => createI18n(app, { en }) };
  it('sends plain natural-chat messages without a composer collaboration picker or extra wire field', async () => {
    const store = setup();
    const sendFn = vi.fn(() => true);
    const input = mount(ChatInput, { props: { sendFn, enableCanvasRefs: false }, global: { plugins: [i18n] } });
    try {
      expect(input.find('.session-collaboration-picker').exists()).toBe(false);
      expect(input.find('select').exists()).toBe(false);
      await input.get('textarea').setValue('Ask target session for the latest rollout status');
      input.vm.send();
      await Vue.nextTick();
      expect(sendFn).toHaveBeenCalledWith('Ask target session for the latest rollout status', undefined);
      expect(store.sendYeaftSessionMessage({ groupId: 'source', text: 'Ask target session for status' })).toBe(true);
      const [plain] = store.sendWsMessage.mock.calls.map(args => args[0]);
      expect(plain).toMatchObject({ type: 'yeaft_session_send', agentId: 'agent-a', sessionId: 'source' });
      expect(plain).not.toHaveProperty('collaboration');
    } finally {
      input.unmount();
      store.finishStreamingForConversation('conv');
    }
  });

});

describe('message flow regressions', () => {
  it('keeps concurrent user-turn identities, tools and terminal state isolated through live routing and replay', async () => {
    storeFactories.clear();
    runtimeSessionsStore.sessionList = [{ id: 'parallel', agentId: 'agent-a' }];
    runtimeSessionsStore.setActive('parallel', 'agent-a');
    const store = useChatStore();
    store.currentView = 'yeaft';
    store.currentAgent = 'agent-a';
    store.yeaftAgentId = 'agent-a';
    store.yeaftActiveSessionFilter = 'parallel';
    store.yeaftSessionAgentById = { parallel: 'agent-a' };
    store.yeaftConversationId = 'parallel-conversation';
    store.yeaftConversationIdsByAgent = { 'agent-a': 'parallel-conversation' };
    store.activeConversations = ['parallel-conversation'];
    store.connectionState = 'connected';
    store.agents = [{ id: 'agent-a', online: true }];
    store.sendWsMessage = vi.fn(() => true);
    const envelope = { agentId: 'agent-a', conversationId: 'parallel-conversation', sessionId: 'parallel' };
    const event = data => store.handleYeaftOutput({ ...envelope, event: { sessionId: 'parallel', ...data } });
    const frame = (turnId, userTurnId, data) => store.handleYeaftOutput({ ...envelope, vpId: 'omni',
      turnId, threadId: turnId, userTurnId, data });
    const rows = () => store.messagesMap['parallel-conversation'] || [];
    try {
      store.sendYeaftSessionMessage({ groupId: 'parallel', text: 'fix login' });
      const a = rows()[0].clientMessageId;
      event({ type: 'user_message_routed', messageId: a, userTurnId: a, relation: 'new' });
      event({ type: 'vp_turn_start', vpId: 'omni', turnId: 'engine-a', userTurnId: a, threadId: 'engine-a' });
      frame('engine-a', a, { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tool-a', name: 'Bash', input: { command: 'sleep 1' } }] } });
      store.sendYeaftSessionMessage({ groupId: 'parallel', text: 'explain SQL' });
      const b = rows().find(row => row.content === 'explain SQL').clientMessageId;
      event({ type: 'user_message_routed', messageId: b, userTurnId: b, relation: 'new' });
      event({ type: 'vp_turn_start', vpId: 'omni', turnId: 'engine-b', userTurnId: b, threadId: 'engine-b' });
      frame('engine-b', b, { type: 'assistant', message: { content: 'SQL reply' } });
      expect(rows().find(row => row.toolId === 'tool-a').hasResult).not.toBe(true);
      const aTools = () => liveSessionToolsByExecution(store, envelope, new Set([sessionExecutionKey({
        turnId: 'engine-a', threadId: 'engine-a', vpId: 'omni',
      })])).values().next().value || [];
      frame('engine-a', a, { type: 'user', tool_use_result: [{ type: 'tool_result', tool_use_id: 'late-call', content: 'belongs to late call', is_error: true }] });
      expect(rows().find(row => row.toolId === 'tool-a').hasResult).not.toBe(true);
      expect(aTools().map(row => row.toolId)).toEqual(['tool-a']);
      expect(aTools()[0].hasResult).not.toBe(true);
      frame('engine-a', a, { type: 'user', tool_use_result: [{ type: 'tool_result', tool_use_id: 'tool-a', content: 'login evidence', is_error: true }] });
      frame('engine-a', a, { type: 'assistant', ts: 1, message: { content: [{ type: 'tool_use', id: 'late-call', name: 'FileRead', input: { path: 'late.txt' } }] } });
      expect(aTools().map(row => row.toolId)).toEqual(['tool-a', 'late-call']);
      expect(aTools().at(-1)).toMatchObject({ hasResult: true, isError: true, toolResult: 'belongs to late call' });
      expect(rows().find(row => row.toolId === 'late-call')).toMatchObject({ hasResult: true, isError: true });
      frame('engine-a', a, { type: 'assistant', message: { content: 'login reply' } });
      expect(rows().find(row => row.toolId === 'tool-a')).toMatchObject({ userTurnId: a, toolResult: 'login evidence', isError: true });
      expect(aTools()[0]).toMatchObject({ toolResult: 'login evidence', isError: true });
      expect(rows().filter(row => row.type === 'assistant').map(row => [row.userTurnId, row.content])).toEqual([[b, 'SQL reply'], [a, 'login reply']]);
      store.sendYeaftSessionMessage({ groupId: 'parallel', text: 'frontend only' });
      const supplement = rows().find(row => row.content === 'frontend only').clientMessageId;
      event({ type: 'user_message_routed', messageId: supplement, userTurnId: a, relation: 'supplement' });
      expect(rows().find(row => row.clientMessageId === supplement)).toMatchObject({ userTurnId: a, turnRelation: 'supplement' });
      const turns = [a, b].map((root, index) => ({ userTurnId: root, userMessageId: root, startedAt: index + 1,
        state: 'running', executions: [{ vpId: 'omni', threadId: `engine-${index ? 'b' : 'a'}`, turnId: `engine-${index ? 'b' : 'a'}`, state: 'running' }] }));
      event({ type: 'session_turns', turns });
      expect(store.yeaftSessionTurns.map(row => row.userTurnId)).toEqual([a, b]);
      store.handleYeaftOutput({ ...envelope, agentId: 'agent-b', conversationId: 'other', event: { type: 'session_turns', sessionId: 'parallel', turns: [] } });
      expect(store.yeaftSessionTurns).toHaveLength(2);
      event({ type: 'yeaft_turn_aborted', turnId: 'engine-a', turnIds: ['engine-a'], vpId: 'omni', success: true });
      expect(aTools()).toEqual([]);
      expect(Object.values(store.activeVpTurns).map(row => row.turnId)).toEqual(['engine-b']);
      // Restore A to continue exercising terminal frame isolation independently.
      event({ type: 'vp_turn_start', vpId: 'omni', turnId: 'engine-a', userTurnId: a, threadId: 'engine-a' });
      frame('engine-b', b, { type: 'result', result_text: '' });
      expect(store.processingConversations['parallel-conversation']).toBe(true);
      expect(rows().find(row => row.content === 'login reply').isStreaming).toBe(true);
      expect(rows().find(row => row.content === 'SQL reply').isStreaming).toBe(false);
      expect(store._turnCompletedConvs?.has('parallel-conversation')).not.toBe(true);
      frame('engine-a', a, { type: 'result', result_text: '' });
      expect(rows().find(row => row.content === 'login reply').isStreaming).toBe(false);
      event({ type: 'session_turns', turns: [] });
      expect(store.yeaftSessionTurns).toEqual([]);
      // A reconnect history projection retains identity for body and folded tools.
      const settledScope = { sessionId: 'parallel', vpId: 'omni', turnId: 'persisted-engine', threadId: 'main' };
      const replay = (usage = {}) => {
        const request = store.beginYeaftHistoryLoad({ agentId: 'agent-a', sessionId: 'parallel', mode: 'recent' });
        store.handleMessage({ type: 'yeaft_history_chunk', ...envelope, requestId: request.requestId, mode: 'recent', messages: [
          { id: 'm0100', role: 'user', content: 'persisted input', sessionId: 'parallel', userTurnId: 'persisted-root', turnRelation: 'new', ts: 100 },
          { id: 'm0101', role: 'assistant', content: 'persisted reply', ...settledScope, userTurnId: 'persisted-root', ts: 200,
            toolCalls: [{ id: 'history-tool', name: 'Read', input: {} }], ...usage },
        ], oldestSeq: 100, latestSeq: 101, hasMore: false });
      };
      replay();
      expect(rows().filter(row => row.userTurnId === 'persisted-root')).toHaveLength(3);
      expect(store.yeaftDebugTurnsById['persisted-engine']).toBeUndefined();
      const receipt = { subAgentInputTokens: 32, subAgentOutputTokens: 7 };
      store.handleYeaftOutput({ ...envelope, ...settledScope, event: { type: 'turn_sub_agent_usage', ...settledScope, ...receipt } });
      const persistedReply = () => rows().find(row => row.content === 'persisted reply');
      expect(persistedReply()).toMatchObject({ agentId: 'agent-a', ...receipt });
      replay({ subAgentInputTokens: 20, subAgentOutputTokens: 3 });
      expect(persistedReply()).toMatchObject(receipt);
    } finally {
      store.clearYeaftSessionProcessingIfIdle('parallel', { agentId: 'agent-a', ignoreStatuses: true });
      storeFactories.clear();
      runtimeSessionsStore.sessionList = [];
      runtimeSessionsStore.setActive(null, null);
    }
  });

  it('updates only the original reply when child usage arrives after the parent turn, and ignores duplicate or stale totals', () => {
    const scope = { sessionId: 'session', vpId: 'vp', threadId: 'main', turnId: 'older' };
    const owner = { ...scope, type: 'assistant', agentId: 'agent-a', inputTokens: 120, outputTokens: 10 };
    const otherAgent = { ...owner, agentId: 'agent-b' };
    const otherThread = { ...owner, threadId: 'parallel' };
    const later = { ...owner, turnId: 'later' };
    const store = { yeaftConversationIdsByAgent: { 'agent-a': 'c' }, messagesMap: { c: [owner, otherAgent, otherThread, later] },
      yeaftDebugTurnsById: { older: { ...owner, agentId: 'agent-b' } } };
    const send = (usage, msg = {}) => applySubAgentUsage(store, { agentId: 'agent-a', conversationId: 'c', ...scope,
      event: { type: 'turn_sub_agent_usage', ...scope, ...usage }, ...msg });
    send({ subAgentInputTokens: 25, subAgentOutputTokens: 3 });
    const updated = store.messagesMap.c[0];
    expect(updated).toStrictEqual({ ...owner, subAgentInputTokens: 25, subAgentOutputTokens: 3 });
    send({ subAgentInputTokens: 25, subAgentOutputTokens: 3 });
    send({ subAgentInputTokens: 20, subAgentOutputTokens: -1 });
    send({ subAgentInputTokens: 200 }, { threadId: 'parallel' });
    send({ subAgentInputTokens: 200 }, { conversationId: 'obsolete' });
    expect(store.messagesMap.c[0]).toBe(updated);
    expect(store.messagesMap.c.slice(1)).toEqual([otherAgent, otherThread, later]);
    expect(store.yeaftDebugTurnsById.older).not.toHaveProperty('subAgentInputTokens');
  });

});

describe('Cosmos send lifecycle', () => {
  function setup() {
    storeFactories.clear();
    runtimeSessionsStore.sessionList = [{ id: 'target', agentId: 'agent-a' }];
    runtimeSessionsStore.setActive('target', 'agent-a');
    const store = useChatStore();
    const envelope = { type: 'yeaft_output', agentId: 'agent-a', sessionId: 'target', conversationId: 'native' };
    Object.assign(store, {
      currentView: 'yeaft', currentAgent: 'agent-a', yeaftAgentId: 'agent-a', yeaftActiveSessionFilter: 'target',
      yeaftConversationId: 'native', yeaftConversationIdsByAgent: { 'agent-a': 'native' },
      yeaftSessionAgentById: { target: 'agent-a' }, activeConversations: ['native'],
      connectionState: 'connected', chatHistoryConnectionGeneration: 1,
      agents: [{ id: 'agent-a', online: true }], sendWsMessage: vi.fn(() => true),
    });
    return { store, envelope, send() {
      expect(store.sendYeaftSessionMessage({ groupId: 'target', text: 'quick send', cosmosDelivery: true,
        quickSend: { model: 'provider/removed-model' } })).toBe(true);
      return store.sendWsMessage.mock.lastCall[0].id;
    } };
  }

  it.each([false, true])('settles an Agent-rejected direct send without ending a sibling turn (sibling=%s)', sibling => {
    vi.useFakeTimers();
    try {
      const { store, envelope, send } = setup();
      if (sibling) {
        store.handleMessage({ ...envelope, event: { type: 'vp_turn_start', sessionId: 'target', vpId: 'omni', turnId: 'execution-a', userTurnId: 'root-a' } });
        store.handleMessage({ ...envelope, vpId: 'omni', turnId: 'execution-a', userTurnId: 'root-a',
          data: { type: 'assistant', message: { content: 'still going' } } });
      }
      const id = send();
      const error = { ...envelope, vpId: 'omni', data: { type: 'error', code: 'invalid_quick_send',
        message: 'Selected model is no longer available', clientMessageId: id } };
      store.handleMessage(error);
      store.handleMessage(error); // Duplicate delivery is harmless.
      store.handleMessage({ ...envelope, vpId: 'omni', data: { type: 'result', is_error: true, result_text: '' } }); // Old Agent.
      store.handleMessage({ ...envelope, turnId: `send-rejected:${id}`, data: {
        type: 'result', clientMessageId: id, is_error: true, result_text: `⚠️ ${error.data.message}`,
      } }); // Old Server.
      expect(store.activeVpTurns[`agent-a\u001fsend-rejected:${id}`]).toBeUndefined();
      const rows = store.messagesMap.native;
      expect(rows.find(row => row.clientMessageId === id)).toMatchObject({ status: 'error', error: error.data.message });
      expect(rows.filter(row => row.type === 'error')).toHaveLength(1);
      expect(rows.some(row => row.turnId === `send-rejected:${id}`)).toBe(false);
      expect(store.isYeaftSessionProcessing('target', 'agent-a')).toBe(sibling);
      expect(store.yeaftSessionReplyPreviewByKey['yeaft:agent-a:target'].roots[id].hasLiveExecution).toBe(false);
      if (sibling) {
        expect(rows.find(row => row.turnId === 'execution-a')).toMatchObject({ isStreaming: true, status: 'pending' });
        expect(Object.values(store.activeVpTurns).some(turn => turn.turnId === 'execution-a')).toBe(true);
      }
    } finally { vi.useRealTimers(); }
  });

});

describe('session turn pause/resume status controls', () => {
  it('projects authoritative pauseState/canPause, sends yeaft_session_pause without optimistic state, and gates on capability/reconnect/verification', () => {
    storeFactories.clear();
    const store = useChatStore();
    const agent = { id: 'a', online: true, capabilities: ['session_scenes', 'session_turn_pause'] };
    store.agents = [agent];
    store._hasHandledAgentList = true;
    store.connectionState = 'connected';
    store.authenticated = true;
    store.wsVerifying = false;
    store.yeaftConversationIdsByAgent = { a: 'conv' };
    store.sendWsMessage = vi.fn(() => true);
    const scope = { agentId: 'a', sessionId: 'session_s1' };
    const frame = event => store.handleYeaftOutput({ ...scope, conversationId: 'conv', event });
    const execution = { vpId: 'omni', turnId: 'engine-1', threadId: 'thread-1', state: 'running' };
    const read = () => sessionActivityRows(store, scope);

    // Running root with canPause: true
    frame({
      type: 'session_turns',
      sessionId: 'session_s1',
      turns: [{ userTurnId: 'root-1', startedAt: 1000, state: 'running', canPause: true, executions: [execution] }],
    });
    expect(read()).toMatchObject([{ userTurnId: 'root-1', canStop: true, canPause: true, pauseState: null }]);

    // Sending pause does NOT optimistically flip pauseState; it only dispatches yeaft_session_pause.
    expect(store.setYeaftTurnPaused({ agentId: 'a', sessionId: 'session_s1', userTurnId: 'root-1', paused: true })).toBe(true);
    expect(store.sendWsMessage).toHaveBeenLastCalledWith({
      type: 'yeaft_session_pause',
      agentId: 'a',
      sessionId: 'session_s1',
      userTurnId: 'root-1',
      paused: true,
    });
    expect(read()[0].pauseState).toBeNull();

    // Authoritative pausing -> paused -> resumed transitions via session_turns
    frame({
      type: 'session_turns',
      sessionId: 'session_s1',
      turns: [{ userTurnId: 'root-1', startedAt: 1000, state: 'running', canPause: true, pauseState: 'pausing', executions: [execution] }],
    });
    expect(read()).toMatchObject([{ userTurnId: 'root-1', canStop: true, canPause: true, pauseState: 'pausing' }]);
    // Cancel pause request before checkpoint by sending paused: false
    expect(store.setYeaftTurnPaused({ agentId: 'a', sessionId: 'session_s1', userTurnId: 'root-1', paused: false })).toBe(true);
    expect(store.sendWsMessage).toHaveBeenLastCalledWith({
      type: 'yeaft_session_pause',
      agentId: 'a',
      sessionId: 'session_s1',
      userTurnId: 'root-1',
      paused: false,
    });
    expect(read()[0].pauseState).toBe('pausing');

    frame({
      type: 'session_turns',
      sessionId: 'session_s1',
      turns: [{ userTurnId: 'root-1', startedAt: 1000, state: 'running', canPause: true, pauseState: 'paused', executions: [execution] }],
    });
    expect(read()).toMatchObject([{ userTurnId: 'root-1', canStop: true, canPause: true, pauseState: 'paused' }]);

    // Never send during wsVerifying, disconnect, or stale reconnect generation
    store.sendWsMessage.mockClear();
    store.wsVerifying = true;
    expect(store.setYeaftTurnPaused({ agentId: 'a', sessionId: 'session_s1', userTurnId: 'root-1', paused: false })).toBe(false);
    store.wsVerifying = false;
    store.connectionState = 'reconnecting';
    expect(store.setYeaftTurnPaused({ agentId: 'a', sessionId: 'session_s1', userTurnId: 'root-1', paused: false })).toBe(false);
    store.connectionState = 'connected';
    store.chatHistoryConnectionGeneration++;
    expect(read()).toEqual([]);
    expect(store.setYeaftTurnPaused({ agentId: 'a', sessionId: 'session_s1', userTurnId: 'root-1', paused: false })).toBe(false);
    expect(store.sendWsMessage).not.toHaveBeenCalled();

    // Fresh snapshot after reconnect restores paused state and control eligibility
    frame({
      type: 'session_turns',
      sessionId: 'session_s1',
      turns: [{ userTurnId: 'root-1', startedAt: 1000, state: 'running', canPause: true, pauseState: 'paused', executions: [execution] }],
    });
    expect(read()).toMatchObject([{ userTurnId: 'root-1', canStop: true, canPause: true, pauseState: 'paused' }]);
    expect(store.setYeaftTurnPaused({ agentId: 'a', sessionId: 'session_s1', userTurnId: 'root-1', paused: false })).toBe(true);

    // Without Agent capability, canPause is hidden and control send is rejected
    store.sendWsMessage.mockClear();
    store.agents = [{ id: 'a', online: true, capabilities: ['session_scenes'] }];
    expect(read()).toMatchObject([{ userTurnId: 'root-1', canStop: true, canPause: false, pauseState: 'paused' }]);
    expect(store.setYeaftTurnPaused({ agentId: 'a', sessionId: 'session_s1', userTurnId: 'root-1', paused: false })).toBe(false);
    expect(store.sendWsMessage).not.toHaveBeenCalled();
  });

});
