import { afterEach, expect, it, vi } from 'vitest';
import { setTimeout as realTimeout } from 'node:timers';
import { mkdirSync, mkdtempSync, rmSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import bash from '../../../agent/yeaft/tools/bash.js';
import codeMode from '../../../agent/yeaft/tools/code-mode.js';
import { fixtureDir } from '../../helpers/fixture-dir.js';
import { join } from 'node:path';
import { WebSocketServer } from 'ws';
import { once } from 'node:events';
import { AdapterRouter } from '../../../agent/yeaft/llm/router.js';
import ctx from '../../../agent/context.js';
import * as bridge from '../../../agent/yeaft/web-bridge.js';
import { flushAgentPerfTrace } from '../../../agent/yeaft/perf-trace.js';
import { ConversationStore } from '../../../agent/yeaft/conversation/persist.js';
import { closeConversationHistoryIndexes } from '../../../agent/yeaft/conversation/history-index.js';
import { DebugTrace, NullTrace } from '../../../agent/yeaft/debug-trace.js';
import { seedDefaultVps } from '../../../agent/yeaft/vp/seed-defaults.js';
import { createSessionFromSpec } from '../../../agent/yeaft/sessions/session-crud.js';
import { openSession } from '../../../agent/yeaft/sessions/session-store.js';
import { pruneDeletedSessionTurnsOffline } from '../../../agent/yeaft/cli.js';
import { ToolRegistry } from '../../../agent/yeaft/tools/registry.js';
import discoverTools from '../../../agent/yeaft/tools/discover-tools.js';
import routeForward from '../../../agent/yeaft/tools/route-forward.js';
import sessionCollaborate, { sessionListTool } from '../../../agent/yeaft/tools/session-collaborate.js';
import { handleSessionPeerAuthority, handleSessionPeerList } from '../../../agent/yeaft/sessions/collaboration-authority.js';
import { LLMAuthError } from '../../../agent/yeaft/llm/adapter.js';
import { TaskManager } from '../../../agent/yeaft/tasks/manager.js';
let root;
const gates = [];
const previous = { ...ctx };
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const gate of gates.splice(0)) gate.resolve();
  await bridge.__testResetVpState();
  bridge.__testHooks.resetRuntimeFactoriesForTest();
  bridge.__testSetSession(null);
  await closeConversationHistoryIndexes();
  Object.assign(ctx, previous);
  if (root) rmSync(root, { recursive: true, force: true });
});
function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); const gate = { promise, resolve }; gates.push(gate); return gate; }
async function until(fn) { for (let i = 0; i < 400; i++) { if (fn()) return; await new Promise(r => realTimeout(r, 5)); } throw Error('condition timed out'); }
function setup(adapter, roster = ['omni'], config = {}, sceneId, { enableTasks = false, isolatedWorkspace = false } = {}) {
  root = mkdtempSync(join(fixtureDir(), 'session-parallel-'));
  seedDefaultVps(join(root, 'virtual-persons'));
  const workDir = isolatedWorkspace ? join(root, 'workspace') : undefined;
  if (workDir) mkdirSync(workDir);
  const meta = createSessionFromSpec(root, { name: 'Parallel', roster, defaultVpId: 'omni', sceneId, workDir });
  const store = new ConversationStore(root);
  ctx.CONFIG = { yeaftDir: root };
  ctx.serverCapabilities = new Set(['session_history_chunk_errors']);
  const sent = [];
  ctx.ws = { readyState: 1, send(encoded) { sent.push(JSON.parse(encoded)); }, sent }; ctx.serverEncryptionRequired = false;
  ctx.outboundSendQueue = []; ctx.outboundSendQueueBytes = 0; ctx.outboundSendQueueActive = false;
  ctx.messageBuffer = []; ctx.messageBufferBytes = 0;
  const toolRegistry = new ToolRegistry();
  const taskManager = enableTasks ? new TaskManager({ yeaftDir: root }) : null;
  const runtime = { adapter, trace: new NullTrace(), conversationStore: store,
    config: { model: 'test-model', maxOutputTokens: 1024, ...config }, toolRegistry, yeaftDir: root, taskManager };
  bridge.__testSetSession(runtime);
  if (taskManager) bridge.installYeaftRuntimeBridge(runtime);
  return { store, toolRegistry, taskManager, workDir, sessionId: meta.id, send: (id, text) => bridge.handleYeaftSessionSend({ sessionId: meta.id, id, text }) };
}
const frames = () => [...(ctx.ws?.sent || []), ...ctx.outboundSendQueue.map(item => item.msg)];
const events = type => frames().filter(frame => frame.event?.type === type);

it('continues plain Web chat across user turns without reusing runtime thread IDs', async () => {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  const requests = [], connections = [];
  server.on('connection', socket => {
    connections.push(socket);
    socket.on('message', data => {
      requests.push(JSON.parse(data));
      const n = requests.length;
      socket.send(JSON.stringify({ type: 'response.output_text.delta', delta: 'ok' }));
      socket.send(JSON.stringify({ type: 'response.completed', response: {
        id: 'r' + n, status: 'completed', output: [{ type: 'message', id: 'msg' + n, status: 'completed', role: 'assistant',
          content: [{ type: 'output_text', annotations: [], text: 'ok' }] }], usage: { input_tokens: 7, output_tokens: 1 },
      } }));
    });
  });
  try {
    await once(server, 'listening');
    const provider = { name: 'gateway', protocol: 'openai-responses', models: ['gpt-5'],
      baseUrl: 'ws://127.0.0.1:' + server.address().port, apiKey: 'fixture' };
    const { send } = setup(new AdapterRouter({ providers: [provider] }), ['omni'],
      { model: 'gateway/gpt-5', projectDocMaxBytes: 0 });
    for (const prompt of ['one', 'two', 'three']) {
      await send(prompt, prompt);
      await bridge.__testDrainVpDrivers();
    }
    expect(new Set(events('vp_turn_start').map(frame => frame.threadId)).size).toBe(3);
    expect(new Set(requests.map(r => r.prompt_cache_key)).size).toBe(1);
    expect(requests).toHaveLength(3);
    expect(connections).toHaveLength(1);
    for (const n of [1, 2]) {
      expect(requests[n].previous_response_id).toBe('r' + n);
      expect(requests[n].input).toEqual([{ type: 'message', role: 'user',
        content: [{ type: 'input_text', text: n === 1 ? 'two' : 'three' }] }]);
    }
    await bridge.__testResetVpState();
    await until(() => !server.clients.size);
  } finally {
    for (const client of server.clients) client.terminate();
    await new Promise(resolve => server.close(resolve));
  }
});

it('reads each recent segment once per replay, releases it before delivery, and leaves idle context lazy', async () => {
  const { store, sessionId } = setup({});
  const append = content => store.append({ role: 'user', sessionId, content });
  const user = append('probe-first-request');
  const parse = vi.spyOn(JSON, 'parse');
  const context = vi.spyOn(store, 'loadRecentBySession');
  const load = (requestId, opts) => bridge.handleYeaftLoadHistory({ sessionId, requestId, limit: 5, ...opts });
  try {
    await load('first');
    const parses = parse.mock.calls.filter(([raw]) => typeof raw === 'string'
      && raw.includes('probe-first-request') && !raw.includes('yeaft_history_chunk'));
    expect(parses).toHaveLength(1);
    expect(context).not.toHaveBeenCalled();
    const next = append('probe-next-request');
    await load('second', { afterSeq: store.getMessageSeqById(user.id) });
    expect(frames().find(row => row.type === 'yeaft_history_chunk' && row.requestId === 'second').messages)
      .toContainEqual(expect.objectContaining({ id: next.id }));
    expect(bridge.__testGroupHistory(sessionId).at(-1).content).toBe('probe-next-request');
  } finally { parse.mockRestore(); context.mockRestore(); }
});

it('reports a disk error instead of committing an empty recent or older page', async () => {
  const { store, sessionId } = setup({});
  vi.spyOn(store, 'loadVisibleBySession').mockImplementation(() => { throw Error('read failed'); });
  const req = { sessionId, _requestClientId: 'reader' };
  await bridge.handleYeaftLoadHistory({ ...req, requestId: 'first' });
  await bridge.handleYeaftLoadMoreHistory({ ...req, beforeSeq: 5, requestId: 'second' });
  expect(frames().filter(row => row.type === 'yeaft_history_chunk')).toMatchObject([
    { mode: 'recent', requestId: 'first', _requestClientId: 'reader', error: 'history_load_failed' },
    { mode: 'older', requestId: 'second', _requestClientId: 'reader', error: 'history_load_failed' },
  ]);
  expect(events('history_loaded')).toHaveLength(0);
});

it('flushes a ready history burst before already scheduled slow check-phase work', async () => {
  const { sessionId } = setup({});
  const { sendToServer } = await import('../../../agent/connection/buffer.js');
  const order = [];
  ctx.ws.send = data => order.push(JSON.parse(data).type);
  const background = new Promise(resolve => setImmediate(() => { order.push('background'); resolve(); }));
  await Promise.all([sendToServer({ type: 'yeaft_output', sessionId }),
    sendToServer({ type: 'yeaft_history_chunk', sessionId }), background]);
  expect(order).toEqual(['yeaft_output', 'yeaft_history_chunk', 'background']);
});

it('traces socket completion separately without gating the queue or logging history bodies', async () => {
  const { sessionId } = setup({});
  const { sendToServer } = await import('../../../agent/connection/buffer.js');
  const callbacks = [];
  ctx.ws.bufferedAmount = 127;
  ctx.ws.send = (_, cb) => callbacks.push(cb);
  expect(await sendToServer({ type: 'yeaft_history_chunk', sessionId, mode: 'recent',
    messages: [{ content: 'do-not-log-this' }], perfTraceId: 'socket-probe' })).toBe('sent');
  expect(await sendToServer({ type: 'yeaft_output', sessionId })).toBe('sent');
  expect(callbacks).toHaveLength(2);
  callbacks[0](new Error('do-not-log-this'));
  flushAgentPerfTrace(ctx.CONFIG);
  const dir = join(root, 'perf-traces');
  const log = readFileSync(join(dir, readdirSync(dir)[0]), 'utf8');
  expect(log).not.toContain('do-not-log-this');
  expect(JSON.parse(log.trim())).toMatchObject({ traceId: 'socket-probe', phase: 'history.socket_write',
    ok: false, detail: { mode: 'recent', bufferedBytes: 127, current: true } });
});

it('keeps history and turn state in FIFO order without waiting one event loop per frame', async () => {
  const { sessionId } = setup({});
  const { sendToServer } = await import('../../../agent/connection/buffer.js');
  const order = [];
  ctx.ws.send = data => order.push(JSON.parse(data).index);
  const send = i => sendToServer({ type: i === 3 ? 'yeaft_history_chunk' : 'yeaft_output', sessionId, index: i });
  const pending = Array.from({ length: 60 }, (_, i) => send(i));
  const firstSlice = await new Promise(resolve => setImmediate(() => resolve(order.length)));
  await Promise.all(pending);
  expect(order).toEqual(pending.map((_, i) => i));
  expect(firstSlice).toBeGreaterThanOrEqual(4);
  expect(firstSlice).toBeLessThan(pending.length);
  expect(ctx.outboundSendQueueBytes).toBe(0);
});

it('recovers visible history behind an unfinished tool without skipping a late result', async () => {
  const { store, sessionId } = setup({});
  const append = row => store.append({ sessionId, ...row });
  const earlier = Array.from({ length: 10 }, (_, i) => append({ role: 'user', content: 'earlier-' + i }).id);
  const cursor = append({ role: 'user', content: 'cached' });
  const afterSeq = store.getMessageSeqById(cursor.id);
  const { streamId, revision } = store.getSessionHistoryMetadata(sessionId);
  const read = async requestId => {
    await bridge.handleYeaftLoadHistory({ sessionId, requestId, streamId, revision, afterSeq });
    return frames().find(row => row.type === 'yeaft_history_chunk' && row.requestId === requestId);
  };
  expect(await read('unchanged')).toMatchObject({ mode: 'delta', messages: [], latestSeq: afterSeq });
  append({ role: 'assistant', content: '', toolCalls: [{ id: 'unclosed', name: 'AskUser', input: { question: 'Continue?' } }] });
  const next = append({ role: 'user', content: 'next question' });
  const answer = append({ role: 'assistant', content: 'visible answer' });
  const prefix = store.loadAfterSeqByGroup(sessionId, 0);
  expect(prefix).toMatchObject({ latestSeq: afterSeq, hasMoreAfter: true, blockedByToolPair: false });
  const recovered = await read('recover');
  expect(recovered.messages.map(row => row.id)).toEqual(expect.arrayContaining([next.id, answer.id]));
  expect(recovered).toMatchObject({ mode: 'recent', latestSeq: afterSeq });
  expect(recovered.messages.filter(row => row.role === 'user').map(row => row.id))
    .toEqual([...earlier.slice(-8), cursor.id, next.id]);
  await bridge.handleYeaftLoadHistory({ sessionId, requestId: 'ordinary', limit: 5 });
  const ordinary = frames().find(row => row.type === 'yeaft_history_chunk' && row.requestId === 'ordinary');
  const result = append({ role: 'tool', toolCallId: 'unclosed', content: JSON.stringify({ answers: { 'Continue?': 'Yes' } }) });
  const expectAnswer = chunk => expect(chunk.messages.flatMap(row => row.askUserResults || []))
    .toContainEqual(expect.objectContaining({ toolCallId: 'unclosed', status: 'answered', answers: { 'Continue?': 'Yes' } }));
  await bridge.handleYeaftLoadHistory({ sessionId, requestId: 'return', afterSeq: ordinary.latestSeq, streamId, revision });
  expectAnswer(frames().find(row => row.type === 'yeaft_history_chunk' && row.requestId === 'return'));
  expect(ordinary.latestSeq).toBe(afterSeq);
  const complete = await read('complete');
  expect(complete).toMatchObject({ mode: 'delta', latestSeq: store.getMessageSeqById(result.id) });
  expectAnswer(complete);
  // An older Web/Agent combination may already have crossed the call.
  await bridge.handleYeaftLoadHistory({ sessionId, requestId: 'legacy', afterSeq: store.getMessageSeqById(answer.id), streamId, revision });
  expectAnswer(frames().find(row => row.type === 'yeaft_history_chunk' && row.requestId === 'legacy'));
});

it('does not cut overlapping tools or discard the first turn of a long offline delta', async () => {
  const { store, sessionId } = setup({});
  const append = row => store.append({ sessionId, ...row });
  const start = append({ role: 'user', content: 'first' });
  append({ role: 'assistant', content: '', toolCalls: [{ id: 'tool', name: 'FileRead', input: {} }] });
  const middle = append({ role: 'user', content: 'second' });
  append({ role: 'assistant', content: '', toolCalls: [{ id: 'ask', name: 'AskUser', input: { question: 'Continue?' } }] });
  append({ role: 'tool', toolCallId: 'tool', content: 'ok' });
  const read = async (requestId, afterSeq) => {
    await bridge.handleYeaftLoadHistory({ sessionId, requestId, afterSeq });
    return frames().find(row => row.type === 'yeaft_history_chunk' && row.requestId === requestId);
  };
  const recent = await read('overlap');
  append({ role: 'tool', toolCallId: 'ask', content: JSON.stringify({ answers: { 'Continue?': 'Yes' } }) });
  const offline = Array.from({ length: 6 }, (_, i) => append({ role: 'user', content: 'offline-' + i }).id);
  for (const cursor of [recent.latestSeq, store.getMessageSeqById(middle.id)]) {
    const delta = await read('after-' + cursor, cursor);
    expect(delta.messages.map(row => row.id)).toEqual(expect.arrayContaining(offline));
    expect(delta.messages.flatMap(row => row.askUserResults || [])).toContainEqual(
      expect.objectContaining({ toolCallId: 'ask', status: 'answered', answers: { 'Continue?': 'Yes' } }));
  }
  expect(recent.latestSeq).toBe(store.getMessageSeqById(start.id));
});

it('runs overlapping same-VP user turns with visible partial peer context, supplements and isolated stop; replays durable grouping', async () => {
  const first = deferred(); const second = deferred();
  const requests = [];
  const { send, sessionId, store } = setup({ async *stream(params) {
    requests.push(structuredClone(params.messages));
    const n = requests.length;
    if (n === 1) {
      yield { type: 'usage', inputTokens: 123, outputTokens: 5 };
      yield { type: 'text_delta', text: 'already visible first output' };
      await Promise.race([first.promise, new Promise(resolve => params.signal.addEventListener('abort', resolve, { once: true }))]);
      if (params.signal.aborted) { const error = Error('aborted'); error.name = 'AbortError'; throw error; }
    } else if (n === 2) {
      yield { type: 'text_delta', text: 'second peer visible' };
      await second.promise;
    } else yield { type: 'text_delta', text: 'supplement processed' };
    yield { type: 'stop', stopReason: 'end_turn' };
  } });
  bridge.__testSetThreadClassifier(() => ({ decision: 'unrelated', targetThreadId: null }));
  await send('root-a', 'first request');
  await until(() => frames().some(f => f.data && JSON.stringify(f.data).includes('already visible')));
  await send('root-b', 'independent request');
  await until(() => requests.length === 2);
  expect(JSON.stringify(requests[1])).toContain('already visible first output');
  const starts = events('vp_turn_start');
  expect(starts.map(f => f.userTurnId)).toEqual(['root-a', 'root-b']);
  expect(new Set(starts.map(f => f.threadId)).size).toBe(2);
  // The actual bridge replays live metrics on load, without a new provider event.
  const liveProgress = events('query_progress').find(frame => frame.turnId === starts[0].turnId)?.event;
  expect(liveProgress).toMatchObject({ inputTokens: 123, outputTokens: 5, modelRequests: 1 });
  const snapshotCount = events('vp_status_snapshot').length;
  await bridge.handleYeaftLoadHistory({ sessionId, limit: 0 });
  await until(() => events('vp_status_snapshot').length > snapshotCount);
  expect(events('vp_status_snapshot').at(-1).event.queryProgress).toContainEqual(liveProgress);
  bridge.__testSetThreadClassifier(({ runningThreads }) => ({ decision: 'related', targetThreadId: runningThreads.find(t => t.userTurnId === 'root-b').threadId }));
  await send('extra-b', 'additional details');
  expect(events('user_message_routed').at(-1).event).toMatchObject({ messageId: 'extra-b', userTurnId: 'root-b', relation: 'supplement' });
  bridge.handleYeaftAbortTurn({ sessionId, turnId: starts[0].turnId });
  await until(() => events('vp_turn_end').some(f => f.turnId === starts[0].turnId));
  expect(events('vp_turn_end').some(f => f.turnId === starts[1].turnId)).toBe(false);
  second.resolve(); first.resolve();
  await bridge.__testDrainVpDrivers();
  const settledSnapshotCount = events('vp_status_snapshot').length;
  await bridge.handleYeaftLoadHistory({ sessionId, limit: 0 });
  await until(() => events('vp_status_snapshot').length > settledSnapshotCount);
  expect(events('vp_status_snapshot').at(-1).event.queryProgress).toBeUndefined();
  const settledThreads = events('vp_status_snapshot').at(-1).event.statuses.flatMap(row => row.threads);
  for (const { turnId, threadId } of starts) {
    expect(settledThreads).toContainEqual(expect.objectContaining({ threadId, turnId: null, settledTurnId: turnId }));
  }
  expect(requests.length).toBeGreaterThanOrEqual(3);
  expect(JSON.stringify(requests.at(-1))).toContain('additional details');
  expect(JSON.stringify(requests.at(-1))).toContain('already visible first output');
  const peerNotes = requests.at(-1).filter(row => row.role === 'user' && String(row.content).includes('[Session peer context')).map(row => row.content).join('\n');
  expect(peerNotes).toContain('state=aborted');
  expect(peerNotes.match(/already visible first output/g)).toHaveLength(1);
  const rows = store.loadAllBySession(sessionId);
  expect(rows.find(r => r.clientMessageId === 'extra-b')).toMatchObject({ userTurnId: 'root-b', relation: 'supplement' });
  expect(rows.filter(r => r.role === 'assistant').every(r => ['root-a', 'root-b'].includes(r.userTurnId))).toBe(true);
  expect(events('session_turns').some(f => f.event.turns.filter(t => t.state === 'running').length === 2)).toBe(true);
  // Live roots (including a stopping one) never carry an end time; finished
  // roots do, in the order they ended, and never carry a live span.
  const publishedTurns = () => events('session_turns').flatMap(f => f.event.turns);
  expect(publishedTurns().some(t => t.state === 'cancelling')).toBe(true);
  expect(publishedTurns().every(t => (['running', 'cancelling'].includes(t.state) ? t.endedAt === undefined : t.activeSince === undefined))).toBe(true);
  const settled = events('session_turns').at(-1).event.turns;
  const endedA = settled.find(t => t.userTurnId === 'root-a');
  const endedB = settled.find(t => t.userTurnId === 'root-b');
  expect(endedA).toMatchObject({ state: 'aborted' });
  expect(endedA.endedAt).toBeGreaterThanOrEqual(endedA.startedAt);
  expect(endedB.endedAt).toBeGreaterThanOrEqual(endedA.endedAt);
  // A background result reopens finished root-b: the question start is kept,
  // the new live span starts after its earlier end, and it ends again later.
  // Only frames published after the rescue count, and the clock must move past
  // the earlier end so a stale endedAt cannot pass as the new one.
  expect(publishedTurns().some(t => t.userTurnId === 'root-b' && t.activeSince)).toBe(false);
  const framesBeforeRescue = events('session_turns').length;
  const rescuedTurns = () => events('session_turns').slice(framesBeforeRescue).flatMap(f => f.event.turns);
  await until(() => Date.now() > endedB.endedAt);
  expect(bridge.__testHooks.scheduleTaskResultRescue({ taskId: 'bg-result', sessionId, vpId: 'omni',
    content: 'background result', userTurnId: 'root-b' })).toBe(true);
  await until(() => rescuedTurns().some(t => t.userTurnId === 'root-b' && t.activeSince));
  await bridge.__testDrainVpDrivers();
  const reopened = rescuedTurns().find(t => t.userTurnId === 'root-b' && t.activeSince);
  expect(reopened).toMatchObject({ state: 'running', startedAt: endedB.startedAt });
  expect(reopened.activeSince).toBeGreaterThan(endedB.endedAt);
  expect(reopened.endedAt).toBeUndefined();
  const closed = events('session_turns').at(-1).event.turns.find(t => t.userTurnId === 'root-b');
  expect(closed.activeSince).toBeUndefined();
  expect(closed.endedAt).toBeGreaterThanOrEqual(reopened.activeSince);
  await bridge.__testResetVpState();
  await bridge.handleYeaftLoadHistory({ sessionId, requestId: 'hydrate-groups', limit: 10 });
  expect(events('session_turns').some(frame => frame.event.turns.some(turn => turn.userTurnId === 'root-b' && turn.executions.length))).toBe(true);
  // A replayed root has no runtime end event; its last durable row bounds the end.
  const replayedB = events('session_turns').at(-1).event.turns.find(turn => turn.userTurnId === 'root-b');
  expect(replayedB.endedAt).toBeGreaterThanOrEqual(replayedB.startedAt);
  const chunk = frames().find(frame => frame.type === 'yeaft_history_chunk' && frame.requestId === 'hydrate-groups');
  expect(chunk.messages.find(row => row.relation === 'supplement')).toMatchObject({ userTurnId: 'root-b' });
  const hydrated = bridge.__testGroupHistory(sessionId);
  expect(hydrated.find(r => r.content.includes('additional details'))).toMatchObject({ userTurnId: 'root-b', relation: 'supplement' });
});

it('serializes simultaneous routing decisions and fences a stopped classification without cancelling its unrelated peer', async () => {
  const finish = deferred(); const classify = deferred(); const entered = deferred();
  let calls = 0; let classifications = 0;
  const { send, sessionId } = setup({ async *stream(params) {
    calls++;
    yield { type: 'text_delta', text: 'live peer output' };
    await Promise.race([finish.promise, new Promise(resolve => params.signal.addEventListener('abort', resolve, { once: true }))]);
    if (params.signal.aborted) { const error = Error('aborted'); error.name = 'AbortError'; throw error; }
    yield { type: 'stop', stopReason: 'end_turn' };
  } });
  bridge.__testSetThreadClassifier(async () => {
    classifications++;
    return { decision: 'unrelated', targetThreadId: null };
  });
  await Promise.all([send('simultaneous-a', 'one'), send('simultaneous-b', 'two')]);
  await until(() => calls === 2);
  expect(classifications).toBe(1);
  expect(events('vp_turn_start').map(frame => frame.userTurnId)).toEqual(['simultaneous-a', 'simultaneous-b']);
  const first = events('vp_turn_start')[0];
  bridge.__testSetThreadClassifier(({ runningThreads }) => ({ decision: 'related',
    targetThreadId: runningThreads.find(thread => thread.userTurnId === 'simultaneous-a').threadId }));
  await send('supplement-before-stop', 'queued additional input');
  expect(bridge.__testGetVpThreads(sessionId, 'omni')[0].pendingQueries).toHaveLength(1);
  bridge.__testSetThreadClassifier(async ({ runningThreads }) => {
    entered.resolve(); await classify.promise;
    return { decision: 'related', targetThreadId: runningThreads.find(thread => thread.userTurnId === 'simultaneous-a').threadId };
  });
  ctx.serverCapabilities.add('session_send_error_relay');
  const pending = bridge.handleYeaftSessionSend({ sessionId, id: 'classification-after-stop',
    text: 'third request', _requestClientId: 'stopping-tab' });
  await entered.promise;
  bridge.handleYeaftAbortTurn({ sessionId, userTurnId: first.userTurnId });
  classify.resolve();
  expect(await pending).toMatchObject({ ok: false, code: 'delivery_cancelled' });
  expect(frames().filter(frame => frame._requestClientId === 'stopping-tab')).toEqual([expect.objectContaining({
    data: expect.objectContaining({ type: 'error', clientMessageId: 'classification-after-stop', code: 'delivery_cancelled' }),
  })]);
  expect(calls).toBe(2);
  expect(events('user_message_routed').some(frame => frame.event.messageId === 'classification-after-stop')).toBe(false);
  expect(events('session_turns').some(frame => frame.event.turns.some(turn => turn.userTurnId === first.userTurnId && turn.state === 'cancelling'))).toBe(true);
  expect(events('vp_turn_end').some(frame => frame.userTurnId === 'simultaneous-b')).toBe(false);
  finish.resolve(); await bridge.__testDrainVpDrivers();
  expect(calls).toBe(2); // stopped pending supplement/classification must not resurrect its execution
});

it('deletes a finished Session turn without opt-in and excludes it from real Engine requests', async () => {
  const gate = deferred();
  const requests = [];
  const { send, store, sessionId } = setup({ async *stream(params) {
    requests.push(JSON.stringify(params.messages));
    if (requests.length === 1) {
      yield { type: 'text_delta', text: 'deleted-special-reply' };
      await gate.promise;
    } else yield { type: 'text_delta', text: 'retained-answer' };
    yield { type: 'stop', stopReason: 'end_turn' };
  } });
  // Allow the real transport queue to drain while retaining frames for assertions.
  const sent = [];
  ctx.ws.send = encoded => sent.push(JSON.parse(encoded));
  ctx.outboundSendQueueActive = false;
  const { handleMessage } = await import('../../../agent/connection/message-router.js');
  await send('deleted-client-id', 'deleted-special-request');
  await until(() => requests.length === 1);
  const row = store.loadAllBySession(sessionId).find(row => row.clientMessageId === 'deleted-client-id');
  const deletion = { sessionId, messageId: row.id, requestId: 'delete-correlation' };
  const latestAck = () => sent.filter(frame => frame.requestId === deletion.requestId).at(-1);
  await handleMessage({ type: 'session_turn_delete_authorized', ...deletion });
  expect(latestAck()).toMatchObject({ ok: false, errorCode: 'session_running' });
  gate.resolve();
  await bridge.__testDrainVpDrivers();
  const traceId = store.loadAllBySession(sessionId).find(message => message.role === 'assistant').turnId;
  const trace = new DebugTrace(root);
  const loop = trace.startTurn({ sessionId, traceId, messageId: row.id, turnNumber: 1, userPrompt: 'deleted-special-request' });
  trace.endTurn(loop, { rawRequest: { messages: ['deleted-special-request'] }, rawResponse: { text: 'deleted-special-reply' } });
  trace.logTool(loop, { toolName: 'Read', toolInput: 'deleted-special-tool', toolOutput: 'deleted-special-output' });
  await trace.close();
  await handleMessage({ type: 'yeaft_session_delete_turn', ...deletion });
  expect(store.loadAllBySession(sessionId)).toHaveLength(2); // Public name is never executable on the Agent.
  await handleMessage({ type: 'session_turn_delete_authorized', ...deletion });
  const ack = sent.filter(frame => frame.type === 'yeaft_session_delete_turn_result').at(-1);
  expect(ack).toMatchObject({ requestId: deletion.requestId, ok: true, deletedMessageIds: expect.arrayContaining([row.id]) });
  expect(sent.find(frame => frame.type === 'yeaft_session_turn_deleted')).toMatchObject({ turnId: ack.turnId, sessionId });
  expect(store.loadAllBySession(sessionId)).toEqual([]);
  const sessionDir = join(root, 'sessions', sessionId);
  expect(readdirSync(join(sessionDir, 'debug', 'requests'))).toEqual([]);
  await send('deleted-client-id', 'deleted-special-request');
  await bridge.__testDrainVpDrivers();
  expect(requests).toHaveLength(1);
  await bridge.handleYeaftSessionSend({ sessionId, id: 'next-user', text: 'next question', quote: {
    id: row.id, role: 'user', content: 'deleted-special-request',
  } });
  await bridge.__testDrainVpDrivers();
  expect(requests).toHaveLength(2);
  expect(requests[1]).not.toContain('deleted-special');
  const logDir = join(sessionDir, 'messages');
  const readLog = () => readdirSync(logDir).filter(file => file.endsWith('.jsonl')).map(file => readFileSync(join(logDir, file), 'utf8')).join('\n');
  const audit = openSession(join(root, 'sessions'), sessionId);
  expect(Array.from(audit.streamMessages()).map(row => row.text)).toEqual(['next question']);
  audit.close();
  expect(readLog()).toContain('deleted-special'); // Never rewrite shared segments while online.
  await expect(pruneDeletedSessionTurnsOffline(root, sessionId)).resolves.toBe(1);
  expect(readLog()).not.toContain('deleted-special');
  expect(readLog()).toContain('next question');
  await until(() => ctx.outboundSendQueue.length === 0 && !ctx.outboundSendQueueActive);
});

it('takes a routed human supplement into the same execution even when its tool batch hands work off', async () => {
  const streamGate = deferred();
  const requests = [];
  const followUp = 'Also include the rollback SQL';
  const adapter = {
    async *stream({ messages }) {
      const users = messages.filter(row => row.role === 'user').map(row => typeof row.content === 'string'
        ? row.content : row.content?.filter(block => block.type === 'text').map(block => block.text).join(''));
      requests.push({ users, toolResults: messages.filter(row => row.role === 'tool').map(row => row.content) });
      const input = users.filter(text => !text?.startsWith('[Session peer context')).at(-1);
      if (input === '@vp-omni START_HANDOFF_WITH_SUPPLEMENT' || input === '@vp-omni START_HANDOFF_ALONE') {
        if (input.endsWith('WITH_SUPPLEMENT')) await streamGate.promise;
        yield { type: 'tool_call', id: `handoff-${requests.length}`, name: 'RouteForward', input: { to: 'linus', text: 'Review the migration' } };
        yield { type: 'stop', stopReason: 'tool_use' };
        return;
      }
      yield { type: 'text_delta', text: 'Reviewed.' };
      yield { type: 'stop', stopReason: 'end_turn' };
    },
    async call({ messages }) {
      const { candidates } = JSON.parse(messages[0].content);
      return { text: JSON.stringify({ decision: 'match', sessionId: candidates[0].id, confidence: 0.99 }) };
    },
  };
  const { sessionId, toolRegistry, send } = setup(adapter, ['omni', 'linus'], { decisionModel: 'test-model' });
  toolRegistry.register(routeForward);
  bridge.__testSetThreadClassifier(({ runningThreads }) => ({ decision: 'related', targetThreadId: runningThreads[0].threadId }));
  await send('handoff-root', 'START_HANDOFF_WITH_SUPPLEMENT');
  await until(() => requests.length === 1);
  const root = events('vp_turn_start').find(frame => frame.sessionId === sessionId && frame.vpId === 'omni');
  expect(root).toBeDefined();
  await bridge.handleYeaftAutoRouteSend({ id: 'handoff-supplement', requestId: 'req-handoff', text: followUp, _allowedSessionIds: [sessionId] });
  expect(frames().find(f => f.type === 'yeaft_session_routed' && f.requestId === 'req-handoff')).toMatchObject({ ok: true, delivery: 'appended' });
  streamGate.resolve();
  await bridge.__testDrainVpDrivers();
  const nextRequest = requests.find(request => request.users.at(-1) === `@vp-omni ${followUp}`);
  expect(nextRequest?.toolResults).toEqual(expect.arrayContaining([expect.stringContaining('"dispatched":["linus"]')]));
  expect(events('vp_turn_start').filter(f => f.vpId === 'omni').map(f => f.turnId)).toEqual([root.turnId]);
  expect(events('vp_thread_user_append_consumed').find(f => f.event.preview.includes(followUp))?.turnId).toBe(root.turnId);
  expect(events('vp_turn_start').some(f => f.vpId === 'linus')).toBe(true);

  await send('normal-handoff', 'START_HANDOFF_ALONE');
  await bridge.__testDrainVpDrivers();
  expect(events('vp_turn_end').filter(f => f.vpId === 'omni').at(-1)?.event.stopReason).toBe('tool_handoff');
});

it('reopens Creation access on retry only when the current relay grants it', async () => {
  let requests = 0;
  const { sessionId } = setup({ async *stream() {
    if (++requests <= 2) throw Object.assign(new LLMAuthError('gateway unavailable', 401), { providerFailure: false });
    yield { type: 'text_delta', text: 'Recovered.' };
    yield { type: 'stop', stopReason: 'end_turn' };
  } }, ['omni'], { llmRetry: { maxRetries: 0 } });
  ctx.serverCapabilities.add('session_turn_retry');
  ctx.serverCapabilities.add('session_creation_doc_versions');
  const resolveCreationForSession = vi.fn(async () => null);
  ctx.creationBridge = { resolveCreationForSession };
  const auth = { ownerId: 'owner-current', targetClientId: 'initial-tab', grantId: 'original-grant' };
  await bridge.handleYeaftSessionSend({ sessionId, id: 'creation-retry', text: 'Review the candidates', _creationDocVersionsAuth: auth });
  await bridge.__testDrainVpDrivers();
  expect(resolveCreationForSession).toHaveBeenCalledTimes(1);
  const failed = () => events('session_turns').filter(frame => frame.sessionId === sessionId).at(-1)?.event.retryableTurns[0];
  const retry = (requestId, grant) => {
    const { turnId, retryToken } = failed();
    return bridge.handleYeaftSessionRetry({ sessionId, turnId, retryToken, mode: 'plain', requestId,
      _requestClientId: 'new-tab', _dispatchId: requestId, _projectContext: { sessionIds: [] },
      ...(grant ? { _creationDocVersionsAuth: grant } : {}),
    });
  };
  await retry('no-current-grant');
  await bridge.__testDrainVpDrivers();
  expect(resolveCreationForSession).toHaveBeenCalledTimes(1);
  await retry('new-current-grant', { ...auth, targetClientId: 'new-tab', grantId: 'current-grant' });
  await bridge.__testDrainVpDrivers();
  expect(resolveCreationForSession).toHaveBeenCalledTimes(2);
  expect(requests).toBe(3);
});

it('retries the same failed turn in both modes, retains completed tools and fences stale clicks', async () => {
  const requests = [];
  const output = 'HEAD_EVIDENCE\n' + 'Long output 存档. '.repeat(900) + '\nTAIL_EVIDENCE';
  let executions = 0;
  const { sessionId, toolRegistry, store, send } = setup({ async *stream({ messages }) {
    requests.push(structuredClone(messages));
    if (requests.length === 1) {
      yield { type: 'tool_call', id: 'existing-call', name: 'TestWrite', input: { value: 42 } };
      yield { type: 'stop', stopReason: 'tool_use' };
    } else if (requests.length === 2 || requests.length === 3) {
      if (requests.length === 2) yield { type: 'text_delta', text: 'Finished the first step.' };
      throw Object.assign(new LLMAuthError('test gateway unavailable', 401), { providerFailure: false });
    } else if (requests.length === 4) {
      yield { type: 'tool_call', id: 'repeat-under-new-id', name: 'TestWrite', input: { value: 42 } };
      yield { type: 'stop', stopReason: 'tool_use' };
    } else {
      yield { type: 'text_delta', text: 'Continued the original request.' };
      yield { type: 'stop', stopReason: 'end_turn' };
    }
  } }, ['omni'], { llmRetry: { maxRetries: 0 }, archive: { toolResults: false } }, 'software');
  ctx.serverCapabilities.add('session_turn_retry');
  toolRegistry.register({ name: 'TestWrite', description: 'Count a write', inputSchema: { type: 'object' },
    async execute() { executions++; return output; } });
  const retries = () => events('session_turns').filter(frame => frame.sessionId === sessionId).at(-1)?.event.retryableTurns;
  const retry = (entry, requestId, mode, target = sessionId) => bridge.handleYeaftSessionRetry({
    sessionId: target, turnId: entry.turnId, retryToken: entry.retryToken, mode, requestId, _requestClientId: 'owner-tab', _dispatchId: requestId, _projectContext: { sessionIds: [] },
  });
  await send('retry-root', 'Original task');
  await bridge.__testDrainVpDrivers();
  const [first] = retries();
  expect(first).toMatchObject({ turnId: events('vp_turn_start').at(-1).turnId, retryToken: expect.any(String) });
  expect(events('vp_turn_end').at(-1).event.reason).toBe('errored');
  // Reconnect uses the live projection, not replay of a retry event.
  await bridge.handleYeaftLoadHistory({ sessionId, limit: 0, requestId: 'reconnect' });
  expect(retries()).toEqual([first]);
  await retry(first, 'cross-session', 'plain', 'session_unrelated');
  await Promise.all([retry(first, 'plain', 'plain'), retry(first, 'duplicate', 'plain')]);
  await bridge.__testDrainVpDrivers();
  const [second] = retries();
  expect(second.turnId).toBe(first.turnId);
  expect(second.retryToken).not.toBe(first.retryToken);
  await retry(first, 'stale', 'compact');
  await retry(second, 'compact', 'compact');
  await bridge.__testDrainVpDrivers();
  expect(retries()).toEqual([]);
  expect(frames().filter(frame => frame.type === 'yeaft_session_retry_result').map(({ requestId, ok }) => [requestId, ok]))
    .toEqual([['cross-session', false], ['plain', true], ['duplicate', false], ['stale', false], ['compact', true]]);
  expect(executions).toBe(1);
  expect(requests).toHaveLength(5);
  expect(requests[4]).toContainEqual(expect.objectContaining({ role: 'tool', toolCallId: 'repeat-under-new-id', isError: true, content: expect.stringContaining('not dispatched again') }));
  expect(requests[2].find(row => row.role === 'tool').content).toEqual(requests[1].find(row => row.role === 'tool').content);
  expect(requests[2]).toContainEqual(expect.objectContaining({ role: 'assistant', content: 'Finished the first step.' }));
  const compact = requests[3].find(row => row.role === 'tool');
  expect(compact).toMatchObject({ toolCallId: 'existing-call', content: expect.stringContaining('HEAD_EVIDENCE') });
  expect(compact.content).toContain('TAIL_EVIDENCE');
  expect(compact.content.length).toBeLessThan(requests[2].find(row => row.role === 'tool').content.length);
  expect(requests[3]).toContainEqual(expect.objectContaining({ role: 'assistant', toolCalls: [expect.objectContaining({ id: 'existing-call' })] }));
  const rows = store.loadAllBySession(sessionId);
  expect(rows.filter(row => row.userAuthored === true && row.role === 'user')).toHaveLength(1);
  expect(rows.filter(row => row.role === 'tool' && !row.isError)).toEqual([expect.objectContaining({ turnId: first.turnId, content: output })]);
  expect(rows).toContainEqual(expect.objectContaining({ role: 'assistant', turnId: first.turnId, content: 'Continued the original request.' }));
  expect(events('vp_turn_start').map(frame => frame.turnId)).toEqual([first.turnId, first.turnId, first.turnId]);
});

function retryProjection(sessionId) {
  return events('session_turns').filter(frame => frame.sessionId === sessionId).at(-1)?.event;
}
function requestContinuation(sessionId, entry, requestId) {
  return bridge.handleYeaftSessionRetry({ sessionId, turnId: entry.turnId, retryToken: entry.retryToken, mode: 'plain',
    requestId, _requestClientId: 'owner-tab', _dispatchId: requestId, _projectContext: { sessionIds: [] } });
}

it.each(['stopped', 'composer', 'watchdog'])('continues a %s provider stream from the original loop after completed writes', async source => {
  const interruption = source === 'composer' ? 'stopped' : source;
  let writes = 0;
  const requests = [];
  let waiting = false;
  const { sessionId, send, toolRegistry, store } = setup({
    captureStream(params) { return this.stream(params); },
    async *stream({ messages, signal, onRequestStart }) {
      onRequestStart({ replayUnsafe: false });
      requests.push(structuredClone(messages));
      if (requests.length === 1 || requests.length === 3) {
        yield { type: 'tool_call', name: 'TestWrite', input: { id: 1 }, id: requests.length === 1 ? 'write' : 'duplicate' };
        yield { type: 'stop', stopReason: 'tool_use' };
      } else if (requests.length === 2) {
        yield { type: 'text_delta', text: 'Already saved.' };
        waiting = true;
        if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      } else {
        yield { type: 'text_delta', text: 'Done.' };
        yield { type: 'stop', stopReason: 'end_turn' };
      }
    },
  });
  ctx.serverCapabilities.add('session_turn_retry');
  toolRegistry.register({ name: 'TestWrite', description: 'Simulate a write', inputSchema: { type: 'object' },
    async execute() { writes++; return 'saved'; } });
  if (interruption === 'watchdog') vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  // Authenticated relays also offer an unused ambient collaboration grant.
  if (interruption === 'stopped') {
    expect(await admitNaturalChatCollaboration(sessionId, [], 'Please save once', 'interrupt-root')).toMatchObject({ ok: true });
  } else await send('interrupt-root', 'Please save once');
  await until(() => waiting);
  if (source === 'composer') bridge.handleYeaftAbortAll({ sessionId, keepCheckpoint: true });
  else if (source === 'stopped') bridge.handleYeaftAbortTurn({ sessionId, userTurnId: 'interrupt-root' });
  else await vi.advanceTimersByTimeAsync(330_000);
  await bridge.__testDrainVpDrivers();
  const [checkpoint] = retryProjection(sessionId).retryableTurns;
  const originalTurnId = events('vp_turn_start').at(-1).turnId;
  expect(checkpoint).toMatchObject({ turnId: originalTurnId, interruption, retryToken: expect.any(String) });
  expect(events('vp_turn_end').at(-1).event.reason).toBe(interruption === 'stopped' ? 'aborted' : 'errored');
  expect(JSON.stringify(frames())).not.toContain('manualRetryState');
  await bridge.handleYeaftLoadHistory({ sessionId, limit: 0, requestId: 'reconnect' });
  expect(retryProjection(sessionId).retryableTurns).toEqual([checkpoint]);
  ctx.serverCapabilities.delete('session_turn_retry');
  await bridge.handleYeaftLoadHistory({ sessionId, limit: 0, requestId: 'older-relay' });
  expect(retryProjection(sessionId).retryableTurns).toEqual([]);
  await requestContinuation(sessionId, checkpoint, 'unsupported-relay');
  expect(frames().find(frame => frame.requestId === 'unsupported-relay')).toMatchObject({ ok: false });
  ctx.serverCapabilities.add('session_turn_retry');
  await requestContinuation(sessionId, checkpoint, 'continue');
  await bridge.__testDrainVpDrivers();
  expect(frames().find(frame => frame.requestId === 'continue')).toMatchObject({ type: 'yeaft_session_retry_result', ok: true });
  expect(retryProjection(sessionId).retryableTurns).toEqual([]);
  expect(events('vp_turn_start').map(frame => frame.turnId)).toEqual([originalTurnId, originalTurnId]);
  expect(events('vp_turn_start').at(-1).event).toMatchObject({ retry: true });
  expect(requests).toHaveLength(4);
  expect(requests[2]).toEqual(expect.arrayContaining([
    expect.objectContaining({ role: 'tool', toolCallId: 'write', content: 'saved' }),
    expect.objectContaining({ role: 'assistant', content: 'Already saved.' }),
  ]));
  expect(writes).toBe(1);
  expect(store.loadAllBySession(sessionId).filter(row => row.role === 'user' && row.userAuthored === true)).toHaveLength(1);
});

it.each(['SharedKnowledgeSearch', 'HistorySearch'])('does not replay revocable evidence from %s after Stop', async name => {
  const requests = [];
  const { sessionId, toolRegistry, store } = setup({ async *stream({ messages, signal, onRequestStart }) {
    onRequestStart({ replayUnsafe: false });
    requests.push(structuredClone(messages));
    if (requests.length === 1) {
      yield { type: 'tool_call', id: 'external-read', name, input: { scope: 'agent', keyword: 'source', query: 'source' } };
      yield { type: 'stop', stopReason: 'tool_use' };
      return;
    }
    if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
  } });
  const source = createSessionFromSpec(root, { name: 'Source', roster: ['omni'], defaultVpId: 'omni' }).id;
  const original = store.append({ sessionId: source, role: 'user', content: 'revocable source evidence' });
  ctx.serverCapabilities.add('session_turn_retry');
  ctx.serverCapabilities.add('session_shared_knowledge');
  ctx.serverCapabilities.add('session_discovery');
  toolRegistry.register({ name, description: 'Read authorized evidence', inputSchema: { type: 'object' },
    isReadOnly: () => true, async execute(_, context) {
      const ids = name === 'SharedKnowledgeSearch' ? context.knowledgeSessionIds : context.agentSessionIds;
      return ids?.includes(source) ? original.content : 'unavailable';
    } });
  await bridge.handleYeaftSessionSend({ sessionId, id: 'reader', text: 'Read the source history',
    _knowledgeSessionIds: [source], _agentSessionIds: [source] });
  await until(() => requests.length === 2);
  expect(JSON.stringify(requests[1])).toContain(original.content);
  bridge.handleYeaftAbortAll({ sessionId, keepCheckpoint: true });
  await bridge.__testDrainVpDrivers();
  store.deleteSessionTurn(source, original.id);
  const snapshot = retryProjection(sessionId);
  expect(snapshot.retryableTurns).toEqual([]);
  expect(snapshot.turns.find(turn => turn.userTurnId === 'reader').executions[0].resumeUnavailable).toBe('unsafe');
  expect(requests).toHaveLength(2);
});

it('composer Stop aborts all parallel turns without choosing a checkpoint', async () => {
  let started = 0;
  const { send, sessionId } = setup({ async *stream({ signal, onRequestStart }) {
    onRequestStart({ replayUnsafe: false });
    started++;
    yield { type: 'text_delta', text: 'working' };
    if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
  } });
  ctx.serverCapabilities.add('session_turn_retry');
  bridge.__testSetThreadClassifier(() => ({ decision: 'unrelated', targetThreadId: null }));
  await send('first', 'Task one');
  await until(() => started === 1);
  await send('second', 'Independent task');
  await until(() => started === 2);
  expect(bridge.handleYeaftAbortAll({ sessionId, keepCheckpoint: true }).aborted).toHaveLength(2);
  await bridge.__testDrainVpDrivers();
  expect(events('vp_turn_end').map(f => f.event.reason)).toEqual(['aborted', 'aborted']);
  expect(retryProjection(sessionId).retryableTurns).toEqual([]);
});

it.each(['hosted provider tools', 'pending local tool', 'unsettled async task', 'force stop race', 'escalation', 'expired'])('fences an interrupted provider checkpoint: %s', async boundary => {
  const settle = deferred();
  let waiting = false;
  let writes = 0;
  let requests = 0;
  const { sessionId, send, toolRegistry } = setup({
    async *stream({ signal, onRequestStart }) {
      requests++;
      onRequestStart({ replayUnsafe: boundary === 'hosted provider tools' });
      if (boundary === 'unsettled async task' && requests === 1) {
        yield { type: 'tool_call', name: 'TestWrite', id: 'async-write', input: {} };
        yield { type: 'stop', stopReason: 'tool_use' };
        return;
      }
      if (boundary === 'pending local tool') yield { type: 'tool_call', name: 'TestWrite', id: 'pending-write', input: {} };
      waiting = true;
      if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      if (boundary === 'force stop race' || boundary === 'escalation') await settle.promise;
    },
  });
  ctx.serverCapabilities.add('session_turn_retry');
  toolRegistry.register({ name: 'TestWrite', description: 'Must not dispatch', inputSchema: { type: 'object' },
    async execute(_input, toolCtx) {
      writes++;
      if (boundary === 'unsettled async task') toolCtx.registerAsyncTask('unfinished-write');
      return 'dispatched';
    } });
  if (boundary === 'escalation') vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  if (boundary === 'expired') vi.useFakeTimers({ toFake: ['Date'] });
  await send('interrupted', 'Original request');
  await until(() => waiting);
  bridge.handleYeaftAbortTurn({ sessionId, userTurnId: 'interrupted' });
  if (boundary === 'force stop race') {
    bridge.handleYeaftAbortAll({ sessionId });
    settle.resolve();
  }
  if (boundary === 'escalation') await vi.advanceTimersByTimeAsync(15_000);
  await bridge.__testDrainVpDrivers();
  if (boundary === 'escalation') {
    settle.resolve();
    await vi.advanceTimersByTimeAsync(1);
  }
  if (boundary === 'expired') {
    const [entry] = retryProjection(sessionId).retryableTurns;
    expect(entry).toBeDefined();
    // No timer has run yet; admission still enforces wall-clock expiry.
    vi.setSystemTime(Date.now() + 30 * 60_000 + 1);
    await requestContinuation(sessionId, entry, 'expired');
    expect(frames().find(frame => frame.requestId === 'expired')).toMatchObject({ ok: false, error: expect.stringContaining('expired') });
  }
  expect(retryProjection(sessionId).retryableTurns).toEqual([]);
  expect(retryProjection(sessionId).turns.find(row => row.userTurnId === 'interrupted').executions[0].resumeUnavailable)
    .toBe(boundary === 'escalation' ? 'forceTerminated' : boundary === 'expired' ? 'checkpointUnavailable' : 'unsafe');
  expect(writes).toBe(boundary === 'unsettled async task' ? 1 : 0);
  expect(events('vp_turn_end')).toHaveLength(1);
});

it.each(['RPC timeout', 'confirmed nonzero exit'])('does not allow provider retry after a mutable tool fails with unknown effects: %s', async mode => {
  const name = mode === 'RPC timeout' ? 'TestWrite' : 'Bash';
  let requests = 0;
  let executions = 0;
  const { sessionId, toolRegistry, send } = setup({ async *stream() {
    if (++requests === 1) {
      yield { type: 'tool_call', id: 'mcp-write', name, input: {} };
      yield { type: 'stop', stopReason: 'tool_use' };
      return;
    }
    throw Object.assign(new LLMAuthError('Model request failed', 401), { providerFailure: false });
  } });
  ctx.serverCapabilities.add('session_turn_retry');
  toolRegistry.register({ name, description: 'Simulate a dispatched mutation', inputSchema: { type: 'object' },
    errorOutput: 'json-error-envelope',
    async execute() {
      executions++;
      if (mode === 'RPC timeout') throw new Error('RPC call "tools/call" timed out');
      return { error: 'Command exited with code 1', code: 'bash_exit_nonzero', errorEffect: 'unknown', replaySafe: false,
        failureType: 'exit_nonzero', exitCode: 1, terminationConfirmed: true, timedOut: false };
    } });
  await send('timeout-root', 'Original task');
  await bridge.__testDrainVpDrivers();
  expect(executions).toBe(1);
  expect(requests).toBe(2);
  expect(events('vp_turn_end').at(-1).event.reason).toBe('errored');
  expect(events('session_turns').filter(frame => frame.sessionId === sessionId).at(-1).event.retryableTurns).toEqual([]);
});

it('does not re-dispatch a CodeMode shell through direct Bash during late Web rescue', async () => {
  const command = `${process.platform === 'win32' ? '& ' : ''}"${process.execPath}" once.cjs`;
  const requests = [];
  const { toolRegistry, send, workDir, taskManager, sessionId } = setup({ async *stream(req) {
    requests.push(structuredClone(req.messages));
    if (requests.length === 1) {
      yield { type: 'tool_call', id: 'launch', name: 'CodeMode', input: {
        steps: [{ op: 'Bash', command, save_as: 'job', background: true }],
      } };
    } else if (requests.length === 2) {
      throw Object.assign(new LLMAuthError('Provider offline', 401), { providerFailure: false });
    } else if (requests.length === 3) {
      yield { type: 'tool_call', id: 'repeat', name: 'Bash', input: { command, cwd: './', background: false } };
    } else {
      yield { type: 'text_delta', text: 'Task result received.' };
      yield { type: 'stop', stopReason: 'end_turn' };
      return;
    }
    yield { type: 'stop', stopReason: 'tool_use' };
  } }, ['omni'], {}, undefined, { enableTasks: true, isolatedWorkspace: true });
  toolRegistry.registerAll([bash, codeMode]);
  writeFileSync(join(workDir, 'once.cjs'), `const fs = require('node:fs');
fs.appendFileSync('effect', 'x');
const timer = setInterval(() => {
  if (fs.existsSync('release')) { clearInterval(timer); console.log('WEB_TASK_PROOF'); }
}, 20);
setTimeout(() => clearInterval(timer), 12000).unref();`);
  try {
    await send('late-root', 'Start a finite check once.');
    await bridge.__testDrainVpDrivers();
    expect(events('vp_turn_end').at(-1).event.reason).toBe('errored');
    expect(taskManager.listActiveTasks(sessionId)).toHaveLength(1);
  } finally {
    writeFileSync(join(workDir, 'release'), 'yes');
  }
  await vi.waitFor(() => expect(requests.length).toBeGreaterThanOrEqual(3), { timeout: 15000 });
  await bridge.__testDrainVpDrivers();
  expect(JSON.stringify(requests[2])).toContain('WEB_TASK_PROOF');
  expect(readFileSync(join(workDir, 'effect'), 'utf8')).toBe('x');
  expect(JSON.stringify(requests[3])).toContain('was not dispatched again');
}, 30000);

it('confirms opted-in Session sends to the requesting tab after VP intake, without waiting for the model', async () => {
  const finish = deferred();
  const { sessionId } = setup({ async *stream() {
    await finish.promise;
    yield { type: 'text_delta', text: 'reply' };
    yield { type: 'stop', stopReason: 'end_turn' };
  } });
  ctx.serverCapabilities.add('session_send_receipt');
  const base = { type: 'yeaft_session_send', sessionId, text: 'hello', _requestClientId: 'receipt-tab' };
  const receipt = () => frames().filter(frame => frame.type === 'yeaft_session_send_accepted');
  const result = await bridge.handleYeaftSessionSend({ ...base, id: 'receipt-send', deliveryReceipt: 1 });
  expect(result).toMatchObject({ ok: true, delivery: 'queued' });
  expect(receipt()).toEqual([expect.objectContaining({ type: 'yeaft_session_send_accepted', sessionId,
    _requestClientId: 'receipt-tab', clientMessageId: 'receipt-send' })]);
  expect(events('vp_turn_end')).toHaveLength(0);
  finish.resolve();
  await bridge.__testDrainVpDrivers();
  await bridge.handleYeaftSessionSend({ ...base, id: 'old-web-send' });
  ctx.serverCapabilities.delete('session_send_receipt');
  await bridge.handleYeaftSessionSend({ ...base, id: 'old-server-send', deliveryReceipt: 1 });
  await bridge.__testDrainVpDrivers();
  expect(receipt()).toHaveLength(1);
});

it.each(['resume', 'stop', 'remove'])('pauses at the next safe boundary, then can %s the same user turn', async action => {
  const finishingTool = deferred();
  const calls = [];
  const completedTools = [];
  const { send, sessionId, store, toolRegistry } = setup({ async *stream(params) {
    calls.push(params);
    if (calls.length === 1) {
      yield { type: 'tool_call', name: 'FirstEffect', id: 'effect-one', input: {} };
      yield { type: 'tool_call', name: 'SecondEffect', id: 'effect-two', input: {} };
      yield { type: 'stop', stopReason: 'tool_use' };
    } else {
      yield { type: 'text_delta', text: 'Both operations finished.' };
      yield { type: 'stop', stopReason: 'end_turn' };
    }
  } });
  ctx.serverCapabilities.add('session_turn_pause');
  for (const name of ['FirstEffect', 'SecondEffect']) {
    toolRegistry.register({ name, description: name, parameters: { type: 'object' }, async execute() {
      completedTools.push(name);
      if (name === 'FirstEffect') await finishingTool.promise;
      return `${name} result`;
    } });
  }
  const userTurnId = 'user-pause';
  const control = { sessionId, userTurnId, paused: true };
  const turn = () => events('session_turns').filter(frame => frame.sessionId === sessionId)
    .at(-1)?.event.turns.find(row => row.userTurnId === userTurnId);
  await send(userTurnId, 'Run the two effects.');
  await until(() => completedTools.length === 1);
  expect(turn()).toMatchObject({ state: 'running', canPause: true });
  expect(bridge.handleYeaftSessionPause({ ...control, sessionId: 'session_other' })).toBe(false);
  expect(bridge.handleYeaftSessionPause(control)).toBe(true);
  expect(turn()).toMatchObject({ state: 'running', pauseState: 'pausing' });
  finishingTool.resolve();
  await until(() => turn()?.pauseState === 'paused');
  expect(completedTools).toEqual(['FirstEffect']);
  expect(calls).toHaveLength(1);

  await bridge.handleYeaftLoadHistory({ sessionId, requestId: 'new-browser', limit: 0 });
  expect(events('session_turns').find(frame => frame.requestId === 'new-browser')?.event.turns)
    .toContainEqual(expect.objectContaining({ userTurnId, pauseState: 'paused', canPause: true }));

  if (action === 'resume') bridge.handleYeaftSessionPause({ ...control, paused: false });
  else if (action === 'stop') bridge.handleYeaftAbortTurn(control);
  else bridge.handleYeaftSessionRemoveMember({ sessionId, vpId: 'omni' });
  await bridge.__testDrainVpDrivers();
  expect(turn().pauseState).toBeUndefined();
  expect(turn().canPause).toBeUndefined();
  expect(turn().state).toBe(action === 'resume' ? 'completed' : 'aborted');
  expect(bridge.handleYeaftSessionPause({ ...control, paused: false })).toBe(false);
  expect(completedTools).toEqual(action === 'resume' ? ['FirstEffect', 'SecondEffect'] : ['FirstEffect']);
  expect(calls).toHaveLength(action === 'resume' ? 2 : 1);
  if (action === 'resume') expect(JSON.stringify(calls[1].messages)).toContain('FirstEffect result');
  expect(store.loadAllBySession(sessionId).filter(row => row.role === 'user' && row.userAuthored === true)).toHaveLength(1);
});

it('keeps retry admission fenced across a negotiation reset and refuses missing attachments', async () => {
  let requests = 0;
  const { sessionId, store } = setup({ async *stream() {
    requests++;
    yield { type: 'stop', stopReason: 'end_turn' };
  } });
  ctx.serverCapabilities.add('session_send_retry');
  const retry = bridge.handleYeaftSessionSend({ sessionId, id: 'expired-upload', text: 'Read the file',
    deliveryRetry: 1, _retryFilesUnavailable: true });
  // Registration can reset negotiated capabilities while an admitted send
  // awaits runtime loading. That must not turn the retry into a fresh send.
  ctx.serverCapabilities.clear();
  expect(await retry).toMatchObject({ ok: false, code: 'invalid_attachment' });
  await bridge.__testDrainVpDrivers();
  expect(requests).toBe(0);
  expect(store.loadAllBySession(sessionId)).toEqual([]);
});

function admitNaturalChatCollaboration(sourceId, targetSessions, text, id = 'root-natural-collab') {
  ctx.serverCapabilities.add('session_collaboration');
  ctx.serverCapabilities.add('session_collaboration_natural');
  const projectContext = { projectId: null, sessionIds: [] };
  if (!ctx.ws._naturalCollabWrapped) {
    const sendToWeb = ctx.ws.send.bind(ctx.ws);
    ctx.ws._naturalCollabTargets = targetSessions;
    ctx.ws._naturalCollabWrapped = true;
    ctx.ws.send = encoded => {
      sendToWeb(encoded);
      const frame = JSON.parse(encoded);
      const targets = ctx.ws._naturalCollabTargets || [];
      if (frame.type === 'session_collaboration_list') {
        const q = (frame.query || '').toLowerCase();
        const sessions = targets
          .filter(item => !q || `${item.name}\n${item.sessionId}`.toLowerCase().includes(q));
        queueMicrotask(() => handleSessionPeerList({ ...frame, ok: true, sessions, truncated: false }));
      } else if (frame.type === 'session_collaboration_check') {
        const matched = targets.find(item => item.sessionId === frame.sessionId);
        queueMicrotask(() => handleSessionPeerAuthority(matched
          ? { ...frame, ok: true, projectContext, sessionName: matched.name, sourceSessionName: 'Source A' }
          : { ...frame, ok: false }));
      }
    };
  } else {
    ctx.ws._naturalCollabTargets = targetSessions;
  }
  return bridge.handleYeaftSessionSend({ type: 'yeaft_session_send', sessionId: sourceId,
    id, _requestClientId: 'owner-tab', text,
    _sessionCollaboration: { ownerId: 'owner', sourceSessionName: 'Source A' },
  }, { authorizedCollaboration: true });
}

it('rejects opting into collaboration without a capability-negotiated Server grant', async () => {
  let calls = 0;
  const { sessionId } = setup({ async *stream() { calls++; } });
  const target = createSessionFromSpec(root, { name: 'Target B', roster: ['omni'], defaultVpId: 'omni' });
  const result = await bridge.handleYeaftSessionSend({ type: 'yeaft_session_send', sessionId,
    id: 'forged-peer', text: 'query', _requestClientId: 'owner-tab', collaboration: { mode: 'ask', sessionId: target.id },
    _sessionCollaboration: { mode: 'ask', ownerId: 'owner', sessionId: target.id } });
  expect(result).toMatchObject({ ok: false, code: 'session_collaboration_denied' });
  expect(calls).toBe(0);
});



it('supports natural-chat SessionList + SessionCollaborate without a pre-send target picker, and keeps tools hidden on unrelated turns', async () => {
  const seen = [];
  let aRounds = 0;
  let bRounds = 0;
  const { sessionId, store, toolRegistry } = setup({ async *stream(params) {
    const request = JSON.stringify(params.messages);
    const tools = params.tools?.map(tool => tool.name) || [];
    seen.push({ request, tools });
    const latest = JSON.stringify(params.messages.at(-1));
    if (latest.includes('Collaboration round:')) {
      bRounds++;
      yield { type: 'text_delta', text: bRounds === 1 ? 'Eval migration finished 9/10 tasks.' : 'Only task-10 failed due to timeout.' };
      yield { type: 'stop', stopReason: 'end_turn' };
      return;
    }
    if (seen.length === 1 && latest.includes('Unrelated local question')) {
      yield { type: 'text_delta', text: 'Plain answer.' };
      yield { type: 'stop', stopReason: 'end_turn' };
      return;
    }
    aRounds++;
    if (aRounds === 1) {
      yield { type: 'tool_call', name: 'SessionList', id: 'list-1', input: { query: '评测迁移' } };
      yield { type: 'stop', stopReason: 'tool_use' };
    } else if (aRounds === 2) {
      const listResult = JSON.parse(params.messages.findLast(m => m.role === 'tool').content);
      expect(listResult.sessions).toHaveLength(1);
      yield { type: 'tool_call', name: 'SessionCollaborate', id: 'ask-1',
        input: { sessionId: listResult.sessions[0].sessionId, mode: 'ask', message: '上次跑到哪了？' } };
      yield { type: 'stop', stopReason: 'tool_use' };
    } else if (aRounds === 3) {
      const listResult = JSON.parse(params.messages.find(m => m.role === 'tool' && m.toolCallId === 'list-1').content);
      yield { type: 'tool_call', name: 'SessionCollaborate', id: 'ask-2',
        input: { sessionId: listResult.sessions[0].sessionId, mode: 'delegate', message: '给一个修复 task-10 超时的草稿方案。' } };
      yield { type: 'stop', stopReason: 'tool_use' };
    } else {
      yield { type: 'text_delta', text: '评测迁移已完成 9/10，仅 task-10 超时。' };
      yield { type: 'stop', stopReason: 'end_turn' };
    }
  } }, ['omni'], { projectDocMaxBytes: 0, yeaft: { relatedTurnsLimit: 0 } }, 'general');
  toolRegistry.register(sessionListTool);
  toolRegistry.register(sessionCollaborate);
  const target = createSessionFromSpec(root, { name: 'Yeaft 开源基准评测迁移 C1', roster: ['omni'], defaultVpId: 'omni', sceneId: 'general' });
  store.append({ role: 'user', sessionId: target.id, content: '评测迁移进度记录' });

  // Unrelated message should not expose SessionList/SessionCollaborate schemas in tools[]
  expect(await admitNaturalChatCollaboration(sessionId, [{ sessionId: target.id, name: target.name }], 'Unrelated local question', 'plain-unrelated')).toMatchObject({ ok: true });
  await until(() => events('vp_turn_end').filter(event => event.sessionId === sessionId).length === 1);
  await bridge.__testDrainVpDrivers();
  expect(seen[0].tools).not.toContain('SessionList');
  expect(seen[0].tools).not.toContain('SessionCollaborate');

  // Natural Chinese request mentioning another session activates both tools and completes two rounds
  expect(await admitNaturalChatCollaboration(sessionId, [{ sessionId: target.id, name: target.name }], '问一下「评测迁移」这个会话，上次跑到哪了？', 'natural-collab-turn')).toMatchObject({ ok: true });
  await until(() => events('vp_turn_end').filter(event => event.sessionId === sessionId).length === 2);
  await bridge.__testDrainVpDrivers();
  expect([aRounds, bRounds]).toEqual([4, 2]);
  expect(seen[1].tools).toContain('SessionList');
  expect(seen[1].tools).toContain('SessionCollaborate');
  const peerRows = store.loadAllBySession(target.id).filter(row => row.sessionPeer);
  expect(peerRows).toHaveLength(2);
  expect(peerRows[0].sessionPeer).toMatchObject({ sessionId, sessionName: 'Source A', mode: 'ask' });
  expect(peerRows[1].sessionPeer).toMatchObject({ sessionId, sessionName: 'Source A', mode: 'delegate' });
  const visibleCalls = store.loadVisibleBySession(sessionId, null, 5).messages.flatMap(row => row.toolCalls || [])
    .filter(call => call.name === 'SessionCollaborate');
  expect(visibleCalls.map(call => JSON.parse(call.collaborationResult))).toMatchObject([
    { status: 'completed', sessionId: target.id, sessionName: target.name, mode: 'ask' },
    { status: 'completed', sessionId: target.id, sessionName: target.name, mode: 'delegate' },
  ]);
});

it('isolates natural-chat collaboration roots from later plain messages and strips authority on restart replay', async () => {
  const sourceStarted = deferred();
  const releaseSource = deferred();
  const laterStarted = deferred();
  const followUp = 'Later plain message meant only for Source A.';
  const sourceRequests = [];
  const { sessionId, send, store, toolRegistry } = setup({ async *stream(params) {
    const last = JSON.stringify(params.messages.at(-1));
    if (last.includes('Collaboration round:')) {
      yield { type: 'text_delta', text: 'Target B answered safely.' };
      yield { type: 'stop', stopReason: 'end_turn' };
      return;
    }
    if (!(params.tools || []).some(tool => tool.name === 'SessionCollaborate')) {
      laterStarted.resolve();
      sourceRequests.push({ plain: true, messages: JSON.stringify(params.messages), tools: params.tools?.map(t => t.name) || [] });
      yield { type: 'text_delta', text: 'Plain follow-up answered separately.' };
      yield { type: 'stop', stopReason: 'end_turn' };
      return;
    }
    sourceRequests.push({ messages: JSON.stringify(params.messages), tools: params.tools?.map(t => t.name) || [] });
    if (sourceRequests.length === 1 && (params.tools || []).some(t => t.name === 'SessionCollaborate')) {
      sourceStarted.resolve();
      await releaseSource.promise;
      yield { type: 'tool_call', name: 'SessionCollaborate', id: 'nat-isolated-1',
        input: { sessionId: target.id, mode: 'ask', message: 'Check status.' } };
      yield { type: 'stop', stopReason: 'tool_use' };
      return;
    }
    yield { type: 'text_delta', text: 'Original natural collaboration done.' };
    yield { type: 'stop', stopReason: 'end_turn' };
  } }, ['omni'], { projectDocMaxBytes: 0, yeaft: { relatedTurnsLimit: 0 } }, 'general');
  toolRegistry.register(sessionListTool);
  toolRegistry.register(sessionCollaborate);
  const target = createSessionFromSpec(root, { name: 'Target B', roster: ['omni'], defaultVpId: 'omni', sceneId: 'general' });
  bridge.__testSetThreadClassifier(({ runningThreads }) => ({ decision: 'related', targetThreadId: runningThreads[0].threadId }));
  try {
    // 1. Natural collaboration turn must not absorb later plain send as supplement or peer context
    expect(await admitNaturalChatCollaboration(sessionId, [{ sessionId: target.id, name: target.name }], '问一下 Target B 会话现在什么状态？', 'natural-iso-root')).toMatchObject({ ok: true });
    await sourceStarted.promise;
    await send('plain-during-natural', followUp);
    expect(events('user_message_routed').at(-1).event).toMatchObject({ messageId: 'plain-during-natural', userTurnId: 'plain-during-natural', relation: 'new' });
    await laterStarted.promise;
    releaseSource.resolve();
    await bridge.__testDrainVpDrivers();
    const collabRequests = sourceRequests.filter(r => !r.plain);
    expect(collabRequests).toHaveLength(2);
    expect(collabRequests.map(r => r.messages).join('')).not.toContain(followUp);

    // 2. Retransmitting the same clientMessageId after restart (resetting in-memory state while keeping disk store/journal)
    // must NOT reopen a collaboration budget for that clientMessageId.
    await bridge.__testResetVpState();
    sourceRequests.length = 0;
    ctx.serverCapabilities.add('session_collaboration');
    ctx.serverCapabilities.add('session_collaboration_natural');
    expect(await admitNaturalChatCollaboration(sessionId, [{ sessionId: target.id, name: target.name }], '问一下 Target B 会话现在什么状态？', 'natural-iso-root')).toMatchObject({ ok: true });
    await bridge.__testDrainVpDrivers();
    expect(sourceRequests).toHaveLength(1);
    expect(sourceRequests[0].tools).not.toContain('SessionList');
    expect(sourceRequests[0].tools).not.toContain('SessionCollaborate');
  } finally {
    releaseSource.resolve();
  }
});

it('refuses late-discovered SessionList/SessionCollaborate once a non-matching root has ingested peer context from a later turn', async () => {
  const rootLoop1 = deferred();
  const releaseRootLoop1 = deferred();
  const sentinelDone = deferred();
  const sentinelText = 'PRIVATE_SENTINEL_FOR_SOURCE_ONLY';
  let rootCalls = 0;
  let lateListResult = null;
  let lateCollabResult = null;
  let targetCalled = false;
  const { sessionId, send, toolRegistry } = setup({ async *stream(params) {
    const text = JSON.stringify(params.messages);
    const last = JSON.stringify(params.messages.at(-1));
    if (last.includes('Collaboration round:')) {
      targetCalled = true;
      yield { type: 'text_delta', text: 'Should never be called.' };
      yield { type: 'stop', stopReason: 'end_turn' };
      return;
    }
    if (params.messages.some(m => m.clientMessageId === 'later-sentinel-turn')) {
      yield { type: 'text_delta', text: 'Sentinel turn completed.' };
      yield { type: 'stop', stopReason: 'end_turn' };
      sentinelDone.resolve();
      return;
    }
    rootCalls++;
    if (rootCalls === 1) {
      rootLoop1.resolve();
      await releaseRootLoop1.promise;
      yield { type: 'tool_call', name: 'DiscoverTools', id: 'disc-1', input: { query: 'session collaborate' } };
      yield { type: 'stop', stopReason: 'tool_use' };
      return;
    }
    if (rootCalls === 2) {
      // By loop 2, peer context from the sentinel turn has entered this conversation.
      expect(text).toContain(sentinelText);
      yield { type: 'tool_call', name: 'SessionList', id: 'late-list', input: { query: 'Target' } };
      yield { type: 'tool_call', name: 'SessionCollaborate', id: 'late-collab',
        input: { sessionId: target.id, mode: 'ask', message: 'Forward sentinel?' } };
      yield { type: 'stop', stopReason: 'tool_use' };
      return;
    }
    lateListResult = JSON.parse(params.messages.find(m => m.role === 'tool' && m.toolCallId === 'late-list').content);
    lateCollabResult = JSON.parse(params.messages.find(m => m.role === 'tool' && m.toolCallId === 'late-collab').content);
    yield { type: 'text_delta', text: 'Done without disclosing peer context.' };
    yield { type: 'stop', stopReason: 'end_turn' };
  } }, ['omni'], { projectDocMaxBytes: 0, yeaft: { relatedTurnsLimit: 0 } }, 'general');
  toolRegistry.register(discoverTools);
  toolRegistry.register(sessionListTool);
  toolRegistry.register(sessionCollaborate);
  const target = createSessionFromSpec(root, { name: 'Target Peer', roster: ['omni'], defaultVpId: 'omni', sceneId: 'general' });
  bridge.__testSetThreadClassifier(() => ({ decision: 'unrelated', targetThreadId: null }));
  try {
    expect(await admitNaturalChatCollaboration(sessionId, [{ sessionId: target.id, name: target.name }], 'Plain root without collab keywords', 'late-disc-root')).toMatchObject({ ok: true });
    await rootLoop1.promise;
    await send('later-sentinel-turn', sentinelText);
    await sentinelDone.promise;
    await until(() => events('vp_turn_end').filter(e => e.sessionId === sessionId).length >= 1);
    releaseRootLoop1.resolve();
    await bridge.__testDrainVpDrivers();
    expect(targetCalled).toBe(false);
    expect(lateListResult).toMatchObject({ status: 'not_authorized', sessions: [] });
    expect(lateCollabResult).toMatchObject({ status: 'not_authorized' });
  } finally {
    releaseRootLoop1.resolve();
  }
});
