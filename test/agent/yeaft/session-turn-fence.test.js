import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { createCliSessionRunner } from '../../../agent/yeaft/cli-session-runner.js';
import { runStreamSessionTurn } from '../../../agent/yeaft/stdio-protocol.js';
import { ConversationStore } from '../../../agent/yeaft/conversation/persist.js';
import { closeConversationHistoryIndexes } from '../../../agent/yeaft/conversation/history-index.js';
import { createSession, openSession, pruneDeletedCoordinatorMessages } from '../../../agent/yeaft/sessions/session-store.js';
import { tryAcquireSessionTurnDeletion } from '../../../agent/yeaft/sessions/session-turn-fence.js';

import { Engine } from '../../../agent/yeaft/engine.js';
import { NullTrace } from '../../../agent/yeaft/debug-trace.js';
import { createFullRegistry } from '../../../agent/yeaft/tools/index.js';
import { createCliTaskRecovery, renderCliTaskRecovery } from '../../../agent/yeaft/cli-task-recovery.js';
import { savePostCompact, postCompactPath } from '../../../agent/yeaft/post-compact.js';

const sessionId = 'session_turn_fence';
const roots = [];
function session() {
  const root = mkdtempSync(join(tmpdir(), 'yeaft-session-fence-'));
  roots.push(root);
  const sessionsRoot = join(root, 'sessions');
  const handle = createSession(sessionsRoot, { id: sessionId, roster: ['alpha', 'beta'], defaultVpId: 'alpha' });
  return { root, sessionsRoot, handle };
}
afterEach(async () => {
  await closeConversationHistoryIndexes();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

it('keeps a second handle writable after the segment it used is physically pruned', () => {
  const { sessionsRoot, handle } = session();
  handle.appendMessage({ id: 'target', from: 'user', text: 'remove' });
  const second = openSession(sessionsRoot, sessionId);
  handle.close();
  pruneDeletedCoordinatorMessages(handle.dir, { clientMessageIds: ['target'], referenceIds: [] });
  second.appendMessage({ id: 'keep', from: 'user', text: 'preserve' });
  expect([...second.readMessageRange('keep', 'keep')].map(row => row.id)).toEqual(['keep']);
  second.close();
  const fresh = openSession(sessionsRoot, sessionId);
  expect([...fresh.streamMessages()].map(row => row.id)).toEqual(['keep']);
  fresh.close();
});

it('fences deletion against queued CLI work across processes and resumes from the committed projection', async () => {
  const { root, handle } = session();
  const store = new ConversationStore(root);
  const deletionStore = new ConversationStore(root);
  const old = store.append({ sessionId, role: 'user', content: 'remove me', clientMessageId: 'old', causalRootId: 'old' });
  handle.appendMessage({ id: 'old', from: 'user', text: 'remove me' });
  const { promise: paused, resolve: resume } = Promise.withResolvers();
  const requests = [];
  const runner = createCliSessionRunner({
    loaded: { yeaftDir: root, conversationStore: store }, sessionId, personaFactory: () => ({}),
    engineFactory: () => ({ async *query(options) {
      requests.push(options);
      if (options.prompt === 'active') await paused;
      yield { type: 'text_delta', text: 'done' };
    } }),
  });
  const moduleUrl = new URL('../../../agent/yeaft/sessions/session-turn-fence.js', import.meta.url).href;
  const childCanDelete = () => execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { tryAcquireSessionTurnDeletion } from ${JSON.stringify(moduleUrl)};
    const release = tryAcquireSessionTurnDeletion(process.argv[1]);
    console.log(release ? 'yes' : 'no');
    // Deliberately exit holding the lock; no stale PID cleanup is needed.
  `, handle.dir], { encoding: 'utf8', timeout: 5000 }).trim();
  try {
    const turn = runner.run('active');
    const queued = runner.run('queued');
    expect(childCanDelete()).toBe('no');
    resume();
    await Promise.all([turn, queued]);
    expect(childCanDelete()).toBe('yes');

    const release = tryAcquireSessionTurnDeletion(handle.dir);
    expect(release).toBeTypeOf('function');
    try {
      await expect(runner.run('not admitted')).rejects.toMatchObject({ code: 'session_running' });
      deletionStore.deleteSessionTurn(sessionId, old.id);
    } finally { release?.(); }
    await runner.run('after deletion');
    const history = requests.at(-1).messages.map(row => row.content);
    expect(history).toContain('queued');
    expect(history).not.toContain('remove me');
    expect(store.loadAllBySession(sessionId).map(row => row.content)).toEqual(['active', 'queued', 'after deletion']);
    expect([...handle.streamMessages()].map(row => row.text)).toEqual(['active', 'queued', 'after deletion']);
    // Logical deletion leaves the physical segment in place for older writers.
    expect(readFileSync(join(handle.dir, 'messages', '000001.jsonl'), 'utf8')).toContain('remove me');
  } finally {
    resume();
    await runner.close();
    handle.close();
  }
});


it.each([false, true])('binds recovery evidence to each actual envelope (internal=%s)', async (internal) => {
  const { root, handle } = session();
  const store = new ConversationStore(root);
  const requests = [];
  const runner = createCliSessionRunner({
    loaded: { yeaftDir: root, conversationStore: store }, sessionId, workDir: root,
    personaFactory: () => ({}), engineFactory: () => ({}),
  });
  const routingIntent = { targetVpIds: ['alpha'], explicit: true };
  const human = 'original user instructions';
  const privateResult = 'raw task log with confidential field';
  const handoff = 'specific delegated work';
  const anchor = internal ? store.append({
    sessionId, role: 'user', content: human, clientMessageId: 'source-root', causalRootId: 'source-root',
  }) : null;
  try {
    const result = await runStreamSessionTurn({
      runner, sessionId, routingIntent, internal, write() {},
      prompt: internal ? privateResult : human,
      ...(internal ? {
        taskId: 'task_1', recoveryPrompt: 'bounded recovery evidence', originalPrompt: human,
        taskSource: { causalRootId: 'source-root', turnId: 'source-vp-turn', workDir: root },
        meta: { threadId: 'task-origin-thread' },
      } : {}),
      async *query(_engine, opts, originalPrompt) {
        const { senderVpId: vp, inboundEnvelope, prompt, causalRootId, router, threadId } = opts;
        const injectedBy = inboundEnvelope.msg.meta.injectedBy;
        requests.push({ vp, injectedBy, prompt, originalPrompt, causalRootId, threadId });
        if (requests.length === 1) {
          expect(router.forward({ from: vp, to: 'beta', text: handoff, inboundEnvelope }).ok).toBe(true);
          yield { type: 'turn_end', terminal: true, stopReason: 'tool_handoff' };
        } else {
          if (internal) store.append({ sessionId, role: 'assistant', content: 'delegated output',
            causalRootId, turnId: opts.vpTurnId, speakerVpId: vp, threadId });
          yield { type: 'text_delta', text: 'delegated output' };
        }
      },
    });
    expect(result.is_error).toBe(false);
    expect(requests).toHaveLength(3);
    expect(requests[0]).toMatchObject({ vp: 'alpha', originalPrompt: human,
      prompt: internal ? 'bounded recovery evidence' : human,
      threadId: internal ? 'task-origin-thread' : 'main' });
    expect(requests[1]).toMatchObject({ vp: 'beta', injectedBy: 'route_forward', prompt: handoff, originalPrompt: handoff });
    expect(requests[2]).toMatchObject({ vp: 'alpha', injectedBy: 'route_forward_result',
      prompt: expect.stringContaining('delegated output') });
    expect(requests[2].originalPrompt).toBe(requests[2].prompt);
    expect(requests.map(row => row.causalRootId)).toEqual(Array(3).fill(internal ? 'source-root' : requests[0].causalRootId));
    if (internal) {
      const durable = readFileSync(join(handle.dir, 'messages', '000001.jsonl'), 'utf8');
      expect(durable).not.toContain(privateResult);
      expect(durable).not.toContain('bounded recovery evidence');
      expect([...handle.streamMessages()]).toHaveLength(3);
      expect(store.loadAllBySession(sessionId)).toHaveLength(3);
      store.deleteSessionTurn(sessionId, anchor.id);
      expect(store.loadAllBySession(sessionId)).toEqual([]);
      expect([...handle.streamMessages()]).toEqual([]);
    }
  } finally {
    await runner.close();
    handle.close();
  }
});

it('keeps failed-task isolation through real Engine forwarding and its return, without sharing owner receipts', async () => {
  const { root, handle } = session();
  const store = new ConversationStore(root);
  const recovery = createCliTaskRecovery();
  const source = { async *query() {
    yield { type: 'turn_start', turnId: 'original' };
    yield { type: 'error', error: new Error('OWNER_FAILURE') };
  } };
  let snapshot;
  for await (const _ of recovery.query(source, { prompt: 'OWNER_ONLY' })) snapshot = recovery.forEngine(source);
  const task = { id: 'task_1', source: { causalRootId: 'root-A', turnId: 'original', workDir: root } };
  store.append({ sessionId, role: 'user', content: 'LATER_HISTORY', clientMessageId: 'root-B', causalRootId: 'root-B' });
  for (const vpId of ['alpha', 'beta']) {
    await savePostCompact(postCompactPath(root, { sessionId, vpId, threadId: 'main' }),
      { summary: 'LATER_COMPACT', sourceTurnId: 'root-B' });
  }
  const requests = [];
  const runner = createCliSessionRunner({
    loaded: { yeaftDir: root, conversationStore: store }, sessionId, workDir: root,
    personaFactory: vpId => ({ vpId }),
    engineFactory: (_loaded, _session, vpId) => new Engine({
      yeaftDir: root, sessionId, vpId, trace: new NullTrace(), toolRegistry: createFullRegistry(),
      config: { model: 'test-model' }, conversationStore: store,
      adapter: { async *stream({ system, messages }) {
        requests.push({ vpId, payload: JSON.stringify({ system, messages }) });
        if (requests.length === 1) {
          yield { type: 'tool_call', id: 'forward', name: 'RouteForward', input: { to: 'beta', text: 'DELEGATED_TASK' } };
          yield { type: 'stop', stopReason: 'tool_use' };
        } else {
          yield { type: 'text_delta', text: vpId === 'beta' ? 'DELEGATED_ANSWER' : 'done' };
          yield { type: 'stop', stopReason: 'end_turn' };
        }
      } },
    }),
  });
  try {
    await runner.run('task result', { internal: true, taskId: task.id, taskSource: task.source,
      routingIntent: { targetVpIds: ['alpha'], explicit: true }, query: recovery.forRescue(snapshot, task),
      originalPrompt: snapshot.originalTask, recoveryPrompt: await renderCliTaskRecovery(snapshot, task) });
    expect(requests.map(r => r.vpId)).toEqual(['alpha', 'beta', 'alpha']);
    expect(requests[0].payload).toContain('OWNER_FAILURE');
    expect(requests[1].payload).toContain('DELEGATED_TASK');
    expect(requests[1].payload).not.toContain('OWNER_ONLY');
    expect(requests[2].payload).toContain('DELEGATED_ANSWER');
    for (const request of requests) expect(request.payload.match(/LATER_(COMPACT|HISTORY)/g)).toBeNull();
  } finally { await runner.close(); handle.close(); }
});

it.each(['unrelated deletion', 'source deletion', 'workspace changed', 'owner replaced'])(
  'rechecks task recovery after the deletion fence: %s', async (change) => {
    const { root, handle } = session();
    const store = new ConversationStore(root);
    const append = id => store.append({ sessionId, role: 'user', content: id, clientMessageId: id, causalRootId: id });
    const source = append('source');
    const unrelated = append('unrelated');
    const calls = [];
    const runner = createCliSessionRunner({
      loaded: { yeaftDir: root, conversationStore: store }, sessionId, workDir: root,
      personaFactory: () => ({}), engineFactory: () => ({ async *query(options) { calls.push(options); } }),
    });
    const rescue = target => runner.run('private task output', {
      internal: true, taskId: 'task_2', taskSource: { causalRootId: 'source', workDir: root },
      routingIntent: { targetVpIds: [target] },
    });
    const release = tryAcquireSessionTurnDeletion(handle.dir);
    expect(release).toBeTypeOf('function');
    try {
      const recovery = rescue('alpha');
      try {
        if (change === 'unrelated deletion') store.deleteSessionTurn(sessionId, unrelated.id);
        if (change === 'source deletion') store.deleteSessionTurn(sessionId, source.id);
        if (change === 'workspace changed') handle.saveMeta({ ...handle.getMeta(), workDir: join(root, 'changed') });
        if (change === 'owner replaced') handle.saveMeta({ ...handle.getMeta(), roster: ['vp-alpha', 'beta'], defaultVpId: 'beta' });
        expect(calls).toEqual([]);
      } finally { release(); }
      const result = await recovery;
      if (change === 'unrelated deletion') {
        expect(result.report.dispatched).toEqual(['alpha']);
        expect([...handle.streamMessages()].map(row => row.text)).toEqual(['[Background task result]']);
        expect(calls).toHaveLength(1);
        expect(calls[0]).toMatchObject({ prompt: 'private task output', causalRootId: 'source' });
        // User selectors may resolve vp-alpha to alpha, but internal owners never do.
        expect(await rescue('vp-alpha')).toBeNull();
        expect(calls).toHaveLength(1);
      } else {
        expect(result).toBeNull();
        expect(calls).toEqual([]);
        expect([...handle.streamMessages()]).toEqual([]);
      }
    } finally {
      release();
      await runner.close();
      handle.close();
    }
  },
);
