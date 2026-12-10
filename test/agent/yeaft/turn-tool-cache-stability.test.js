import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Engine } from '../../../agent/yeaft/engine.js';
import { NullTrace } from '../../../agent/yeaft/debug-trace.js';
import { ConversationStore } from '../../../agent/yeaft/conversation/persist.js';
import { closeConversationHistoryIndexes } from '../../../agent/yeaft/conversation/history-index.js';
import { fitProviderRequestToContext } from '../../../agent/yeaft/history-window.js';
import { LLMServerError } from '../../../agent/yeaft/llm/adapter.js';
import { AnthropicAdapter } from '../../../agent/yeaft/llm/anthropic.js';
import { AdapterRouter } from '../../../agent/yeaft/llm/router.js';
import { createProviderContext, providerProjectionDigest } from '../../../agent/yeaft/llm/provider-state.js';
import { ToolRegistry, isToolErrorOutput } from '../../../agent/yeaft/tools/registry.js';
import { ALWAYS_VISIBLE_TOOL_NAMES, resolveActiveToolNames } from '../../../agent/yeaft/tools/activation.js';
import { renderSessionScene } from '../../../agent/yeaft/sessions/scene-prompts.js';
import { parseSkill, SkillManager } from '../../../agent/yeaft/skills.js';
import skillTool from '../../../agent/yeaft/tools/skill.js';

async function collect(gen) {
  const events = [];
  for await (const ev of gen) events.push(ev);
  return events;
}

function makeRegistry(names) {
  const registry = new ToolRegistry();
  for (const name of names) {
    registry.register({
      name,
      description: name,
      parameters: { type: 'object', properties: { step: { type: 'number' } } },
      execute: async () => `ok:${name}`,
    });
  }
  return registry;
}

describe('Engine turn tool-list cache stability', () => {
  it('exposes ApplyPatch by default without keyword triggers while keeping JsRepl and Worktree tools conditional', () => {
    expect(ALWAYS_VISIBLE_TOOL_NAMES).toContain('ApplyPatch');
    expect(ALWAYS_VISIBLE_TOOL_NAMES).not.toContain('JsRepl');
    expect(ALWAYS_VISIBLE_TOOL_NAMES).not.toContain('EnterWorktree');
    expect(ALWAYS_VISIBLE_TOOL_NAMES).not.toContain('ExitWorktree');

    const active = resolveActiveToolNames({
      toolNames: ['Bash', 'FileRead', 'FileEdit', 'ApplyPatch', 'JsRepl', 'GitRead', 'EnterWorktree', 'ExitWorktree'],
      prompt: 'The service is slow under load',
      messages: [],
    });
    expect(active.has('ApplyPatch')).toBe(true);
    expect(active.has('JsRepl')).toBe(false);
    expect(active.has('GitRead')).toBe(false);
    expect(active.has('EnterWorktree')).toBe(false);
    expect(active.has('ExitWorktree')).toBe(false);

    const gitActive = resolveActiveToolNames({
      toolNames: ['Bash', 'FileRead', 'GitRead', 'EnterWorktree', 'ExitWorktree'],
      prompt: 'Create a worktree and inspect the branch diff',
      messages: [],
    });
    expect(gitActive.has('GitRead')).toBe(true);
    expect(gitActive.has('EnterWorktree')).toBe(true);
    expect(gitActive.has('ExitWorktree')).toBe(true);
  });

  it('retains stable tools across turns only in the same live conversation scope', async () => {
    const requests = [];
    const engine = new Engine({
      adapter: {
        async *stream(req) {
          requests.push(req.tools.map(t => t.name));
          yield { type: 'text_delta', text: 'done' };
          yield { type: 'stop', stopReason: 'end_turn' };
        },
      },
      trace: new NullTrace(),
      toolRegistry: makeRegistry(['Bash', 'GitRead', 'HistorySearch', 'EnterWorktree', 'ExitWorktree', 'WaitTask', 'SpawnAgent']),
      config: { model: 'gpt-5', maxOutputTokens: 1024, projectDocMaxBytes: 0 },
    });

    const query = (prompt, sessionId, threadId = 'main') => collect(engine.query({ prompt, sessionId, threadId, messages: [] }));
    await query('Inspect the git diff and delegate this work', 'session-a');
    await query('What did we decide?', 'session-a');
    await query('Continue', 'session-a');
    await query('Start here', 'session-a', 'another-thread');
    await query('Inspect the branch', 'session-a', 'another-thread');
    await query('Start here', 'session-b', 'another-thread');

    expect(requests).toEqual([
      ['Bash', 'GitRead', 'WaitTask', 'SpawnAgent'],
      ['Bash', 'GitRead', 'HistorySearch', 'WaitTask'],
      ['Bash', 'GitRead', 'HistorySearch', 'WaitTask'],
      ['Bash', 'WaitTask'],
      ['Bash', 'GitRead', 'WaitTask'],
      ['Bash', 'WaitTask'],
    ]);
  });

  it('exposes background task tools from loop 1 when Bash is registered so starting a background task never busts KV cache', async () => {
    let activeTasks = [];
    const requests = [];
    let callIdx = 0;

    const registry = makeRegistry([
      'Bash',
      'FileRead',
      'ListTasks',
      'ReadTaskLog',
      'WaitTask',
      'CancelTask',
    ]);

    const engine = new Engine({
      adapter: {
        async *stream(req) {
          requests.push(req.tools.map(t => t.name));
          callIdx += 1;
          if (callIdx === 1) {
            activeTasks = [{ id: 'task_1', status: 'running', kind: 'shell' }];
            yield { type: 'tool_call', id: 'tc-1', name: 'Bash', input: { step: 1 } };
            yield { type: 'stop', stopReason: 'tool_use' };
            return;
          }
          if (callIdx === 2) {
            activeTasks = [];
            yield { type: 'tool_call', id: 'tc-2', name: 'WaitTask', input: { step: 2 } };
            yield { type: 'stop', stopReason: 'tool_use' };
            return;
          }
          yield { type: 'text_delta', text: 'done' };
          yield { type: 'stop', stopReason: 'end_turn' };
        },
      },
      trace: new NullTrace(),
      toolRegistry: registry,
      taskManager: {
        listActiveTasks: () => activeTasks,
      },
      config: { model: 'gpt-5', maxOutputTokens: 1024, projectDocMaxBytes: 0 },
    });

    await collect(engine.query({ prompt: 'Run a quick check', messages: [] }));
    await collect(engine.query({ prompt: 'Say hello', messages: [] }));

    expect(requests).toHaveLength(4);
    const expected = ['Bash', 'FileRead', 'ListTasks', 'ReadTaskLog', 'WaitTask', 'CancelTask'];
    for (const toolNames of requests) {
      expect(toolNames).toEqual(expected);
    }
  });

  it('without Bash, ignores sub_agent tasks for background task tools and keeps shell task tools sticky within the turn', async () => {
    let activeTasks = [{ id: 'task_sub_1', status: 'running', kind: 'sub_agent' }];
    const requests = [];
    let callIdx = 0;

    const registry = makeRegistry([
      'FileRead',
      'ListTasks',
      'ReadTaskLog',
      'WaitTask',
      'CancelTask',
    ]);

    const engine = new Engine({
      adapter: {
        async *stream(req) {
          requests.push(req.tools.map(t => t.name));
          callIdx += 1;
          if (callIdx === 1) {
            // Only sub_agent task active -> background shell task tools stay hidden;
            // now a real shell task starts.
            activeTasks = [
              { id: 'task_sub_1', status: 'running', kind: 'sub_agent' },
              { id: 'task_sh_1', status: 'running', kind: 'shell' },
            ];
            yield { type: 'tool_call', id: 'tc-1', name: 'FileRead', input: { step: 1 } };
            yield { type: 'stop', stopReason: 'tool_use' };
            return;
          }
          if (callIdx === 2) {
            activeTasks = [];
            yield { type: 'tool_call', id: 'tc-2', name: 'WaitTask', input: { step: 2 } };
            yield { type: 'stop', stopReason: 'tool_use' };
            return;
          }
          yield { type: 'text_delta', text: 'done' };
          yield { type: 'stop', stopReason: 'end_turn' };
        },
      },
      trace: new NullTrace(),
      toolRegistry: registry,
      taskManager: {
        listActiveTasks: () => activeTasks,
      },
      config: { model: 'gpt-5', maxOutputTokens: 1024, projectDocMaxBytes: 0 },
    });

    await collect(engine.query({ prompt: 'Inspect output', messages: [] }));

    expect(requests).toHaveLength(3);
    expect(requests[0]).toEqual(['FileRead']);
    expect(requests[1]).toEqual(['FileRead', 'ListTasks', 'ReadTaskLog', 'WaitTask', 'CancelTask']);
    expect(requests[2]).toEqual(requests[1]);

    // Next turn with only sub_agent tasks or none resets back to FileRead only.
    activeTasks = [{ id: 'task_sub_2', status: 'running', kind: 'sub_agent' }];
    await collect(engine.query({ prompt: 'Say hello', messages: [] }));
    expect(requests).toHaveLength(4);
    expect(requests[3]).toEqual(['FileRead']);
  });

  it('avoids false-positive SpawnAgent and GitRead activation on ordinary engineering terms while preserving explicit intents', () => {
    const toolNames = [
      'Bash', 'FileRead', 'GitRead', 'SpawnAgent', 'UpdateAgent', 'PromptAgent', 'WaitAgent', 'CloseAgent', 'ListAgents',
    ];
    for (const prompt of [
      'Fix parallel submissions, independent transactions, user agent headers, and needs_review ledger status',
      'Spawn a child process to run the task and verify independently',
      'Run agent tests and check coding agent config',
      'Run two agent tests before pushing',
      'Run two parallel agent tests before pushing',
      'Run two parallel worker tests before pushing',
      'Run another worker test before pushing',
      '修复表单提交和合并数组的并行处理逻辑，独立测试模块要通过',
    ]) {
      const active = resolveActiveToolNames({ toolNames, prompt, messages: [] });
      expect(active.has('SpawnAgent'), prompt).toBe(false);
      expect(active.has('WaitAgent'), prompt).toBe(false);
      expect(active.has('GitRead'), prompt).toBe(false);
    }

    const delegateActive = resolveActiveToolNames({
      toolNames,
      prompt: 'Delegate this audit to a sub-agent',
      messages: [],
    });
    expect(delegateActive.has('SpawnAgent')).toBe(true);
    expect(delegateActive.has('WaitAgent')).toBe(true);
    expect(delegateActive.has('GitRead')).toBe(false);

    for (const prompt of [
      'Launch an agent to audit the patch',
      'Launch two agents to audit the patch',
      'Launch two independent reviewers to inspect the patch',
      '启动两个子 Agent 来并行检查',
    ]) {
      const launchAgent = resolveActiveToolNames({ toolNames, prompt, messages: [] });
      expect(launchAgent.has('SpawnAgent'), prompt).toBe(true);
      expect(launchAgent.has('WaitAgent'), prompt).toBe(true);
    }

    const reviewActive = resolveActiveToolNames({
      toolNames,
      prompt: 'Run an independent code review on this PR',
      messages: [],
    });
    expect(reviewActive.has('SpawnAgent')).toBe(true);
    expect(reviewActive.has('GitRead')).toBe(true);

    for (const prompt of [
      'Review the diff before commit on this branch',
      'Review the staged changes',
      'Review the latest staged changes',
      '审查本次改动',
      '审查一下本次改动',
      '查看 git 提交历史并合并分支',
    ]) {
      const gitOnly = resolveActiveToolNames({ toolNames, prompt, messages: [] });
      expect(gitOnly.has('GitRead'), prompt).toBe(true);
      expect(gitOnly.has('SpawnAgent'), prompt).toBe(false);
    }

    const zhReview = resolveActiveToolNames({
      toolNames,
      prompt: '请做一次独立代码审查并委派给子 Agent',
      messages: [],
    });
    expect(zhReview.has('SpawnAgent')).toBe(true);
    expect(zhReview.has('GitRead')).toBe(true);
  });

  it('activates SessionList and SessionCollaborate on natural cross-session prompts while keeping unrelated turns clean', () => {
    const toolNames = ['Bash', 'FileRead', 'SessionList', 'SessionCollaborate'];
    for (const prompt of [
      'Fix the CSS alignment in ChatInput',
      'Explain how SQLite transactions work',
      '优化一下登录表单的校验逻辑',
    ]) {
      const active = resolveActiveToolNames({ toolNames, prompt, messages: [] });
      expect(active.has('SessionList'), prompt).toBe(false);
      expect(active.has('SessionCollaborate'), prompt).toBe(false);
    }
    for (const prompt of [
      '问一下「评测迁移」这个会话，上次跑到哪了？',
      '让设计讨论 session 帮我起草一个方案',
      'Ask the Rollout session to confirm whether verification passed',
      'Which active sessions do I have on this agent?',
      '看看当前有哪些会话',
    ]) {
      const active = resolveActiveToolNames({ toolNames, prompt, messages: [] });
      expect(active.has('SessionList'), prompt).toBe(true);
      expect(active.has('SessionCollaborate'), prompt).toBe(true);
    }
  });

  it('delivers async task completions append-only without mutating earlier cached tool rows, and avoids double injection when truncated', async () => {
    const yeaftDir = mkdtempSync(join(tmpdir(), 'yeaft-async-kv-cache-'));
    try {
      const store = new ConversationStore(yeaftDir);
      const requests = [];
      let callIdx = 0;
      const hugePayload = 'COMPLETED_FINDING\n' + 'x'.repeat(40_000) + '\nTAIL_SENTINEL';

      const registry = makeRegistry(['FileRead']);
      registry.register({
        name: 'SpawnProbe',
        description: 'Starts a background async task',
        parameters: { type: 'object', properties: {} },
        execute: async (_input, ctx) => {
          ctx.registerAsyncTask('task-kv-1');
          return 'spawned-initial';
        },
      });

      const engine = new Engine({
        yeaftDir,
        conversationStore: store,
        toolRegistry: registry,
        trace: new NullTrace(),
        config: { model: 'gpt-5', maxOutputTokens: 1024, projectDocMaxBytes: 0, language: 'en' },
        adapter: {
          async *stream(req) {
            requests.push(structuredClone(req.messages));
            callIdx += 1;
            if (callIdx === 1) {
              yield { type: 'tool_call', id: 'tc-spawn', name: 'SpawnProbe', input: {} };
              yield { type: 'stop', stopReason: 'tool_use' };
              return;
            }
            if (callIdx === 2) {
              yield { type: 'tool_call', id: 'tc-read', name: 'FileRead', input: { step: 1 } };
              yield { type: 'stop', stopReason: 'tool_use' };
              return;
            }
            if (callIdx === 3) {
              // Simulate async completion arriving right before waiting completes.
              yield { type: 'text_delta', text: 'Waiting for sub-agent.' };
              yield { type: 'stop', stopReason: 'end_turn' };
              return;
            }
            yield { type: 'text_delta', text: 'All done.' };
            yield { type: 'stop', stopReason: 'end_turn' };
          },
        },
      });

      const events = [];
      for await (const ev of engine.query({ prompt: 'Run probe and finish', sessionId: 'sess-kv' })) {
        events.push(ev);
        if (ev.type === 'async_task_wait_start') {
          expect(engine.notifyAsyncTaskCompleted('task-kv-1', hugePayload)).toBe(true);
        }
      }

      expect(requests).toHaveLength(4);
      const req2SpawnTool = requests[1].find(m => m.role === 'tool' && m.toolCallId === 'tc-spawn');
      const req4SpawnTool = requests[3].find(m => m.role === 'tool' && m.toolCallId === 'tc-spawn');
      // Prefix preservation: earlier tool row MUST stay byte-identical across loops.
      expect(req2SpawnTool?.content).toBe('spawned-initial');
      expect(req4SpawnTool?.content).toBe('spawned-initial');

      // Completion is delivered via exactly one appended system note (no duplicate fallback injection).
      const asyncNotes = requests[3].filter(m => m.role === 'user' && typeof m.content === 'string'
        && m.content.includes('Async task completion'));
      expect(asyncNotes).toHaveLength(1);
      expect(asyncNotes[0].content).toContain('SpawnProbe (tc-spawn)');
      expect(asyncNotes[0].content).toContain('COMPLETED_FINDING');

      // Live UI event and durable tool row still receive the full completion without polluting visible user history.
      expect(events.filter(e => e.type === 'tool_result_update')).toEqual([
        expect.objectContaining({ toolCallId: 'tc-spawn', taskId: 'task-kv-1', content: hugePayload }),
      ]);
      const visibleUsers = store.loadRecentBySession('sess-kv', 20).filter(r => r.role === 'user');
      expect(visibleUsers.map(r => r.content)).toEqual(['Run probe and finish']);
      const durableTool = store.loadAllBySession('sess-kv').find(r => r.role === 'tool' && r.toolCallId === 'tc-spawn');
      expect(durableTool?.content).toContain('spawned-initial');
      expect(durableTool?.content).toContain('TAIL_SENTINEL');
    } finally {
      await closeConversationHistoryIndexes();
      rmSync(yeaftDir, { recursive: true, force: true });
    }
  });

  it('defers peer context, queued supplements, and async completion notes while resuming an Anthropic pause_turn server operation, then delivers once resolved', async () => {
    const yeaftDir = mkdtempSync(join(tmpdir(), 'yeaft-async-pause-turn-'));
    try {
      const store = new ConversationStore(yeaftDir);
      const requests = [];
      let callIdx = 0;
      const inbox = [];
      let pendingPeerDelta = '';
      const nativeState = {
        version: 1,
        protocol: 'anthropic',
        responseId: 'resp-pause-1',
        items: [{ type: 'text', text: 'Server tool paused.' }],
        projectionDigest: providerProjectionDigest({ content: 'Server tool paused.' }),
      };

      const registry = makeRegistry(['FileRead']);
      registry.register({
        name: 'SpawnProbe',
        description: 'Starts a background async task',
        parameters: { type: 'object', properties: {} },
        execute: async (_input, ctx) => {
          ctx.registerAsyncTask('task-pause-1');
          return 'spawned-initial';
        },
      });

      const engine = new Engine({
        yeaftDir,
        conversationStore: store,
        toolRegistry: registry,
        trace: new NullTrace(),
        config: { model: 'claude-test', maxOutputTokens: 1024, projectDocMaxBytes: 0, language: 'en' },
        adapter: {
          async *stream(req) {
            requests.push(structuredClone(req.messages));
            callIdx += 1;
            if (callIdx === 1) {
              yield { type: 'tool_call', id: 'tc-spawn', name: 'SpawnProbe', input: {} };
              yield { type: 'stop', stopReason: 'tool_use' };
              return;
            }
            if (callIdx === 2) {
              yield { type: 'text_delta', text: 'Server tool paused.' };
              yield { type: 'provider_state', providerState: nativeState };
              yield { type: 'stop', stopReason: 'pause_turn' };
              return;
            }
            if (callIdx === 3) {
              yield { type: 'text_delta', text: 'Server tool finished.' };
              yield { type: 'stop', stopReason: 'end_turn' };
              return;
            }
            yield { type: 'text_delta', text: 'Consumed deferred updates.' };
            yield { type: 'stop', stopReason: 'end_turn' };
          },
        },
      });

      const events = [];
      for await (const ev of engine.query({
        prompt: 'Run probe with pause_turn',
        sessionId: 'sess-pause',
        drainPendingUserMessages: () => inbox.splice(0),
        getPeerContext: () => {
          const delta = pendingPeerDelta;
          pendingPeerDelta = '';
          return delta;
        },
      })) {
        events.push(ev);
        if (ev.type === 'turn_end' && ev.stopReason === 'pause_turn_continue') {
          pendingPeerDelta = '[Session peer context] sibling peer note during pause';
          inbox.push({ content: 'queued user supplement during pause', internal: false });
          expect(engine.notifyAsyncTaskCompleted('task-pause-1', 'sub-agent finished during pause')).toBe(true);
        }
      }

      expect(requests).toHaveLength(4);
      // Request 3 resumes the paused Anthropic assistant turn verbatim — MUST NOT append peer context,
      // queued supplements, or async completion notes during pause_turn.
      expect(requests[2].at(-1)).toMatchObject({ role: 'assistant', content: 'Server tool paused.' });
      const pausedReqText = JSON.stringify(requests[2]);
      expect(pausedReqText).not.toContain('sibling peer note during pause');
      expect(pausedReqText).not.toContain('queued user supplement during pause');
      expect(pausedReqText).not.toContain('sub-agent finished during pause');

      // Once pause_turn resolves, Request 4 receives all deferred updates append-only without mutating tc-spawn.
      expect(requests[3].find(m => m.role === 'tool' && m.toolCallId === 'tc-spawn')?.content).toBe('spawned-initial');
      const postPauseText = JSON.stringify(requests[3]);
      expect(postPauseText).toContain('sibling peer note during pause');
      expect(postPauseText).toContain('queued user supplement during pause');
      expect(postPauseText).toContain('sub-agent finished during pause');
      expect(events.filter(e => e.type === 'tool_result_update')).toEqual([
        expect.objectContaining({ toolCallId: 'tc-spawn', taskId: 'task-pause-1', content: 'sub-agent finished during pause' }),
      ]);
      expect(store.loadRecentBySession('sess-pause', 20).filter(r => r.role === 'user').map(r => r.content))
        .toEqual(['Run probe with pause_turn', 'queued user supplement during pause']);
    } finally {
      await closeConversationHistoryIndexes();
      rmSync(yeaftDir, { recursive: true, force: true });
    }
  });

  it('keeps pause_turn recovery on the exact paused route (retries pre-text transient errors, never appends continuation after partial text or switches fallbackModel, and retains sticky dedup)', async () => {
    const nativeState = {
      version: 1,
      protocol: 'anthropic',
      responseId: 'resp-pause-rec',
      items: [{ type: 'text', text: 'Paused server op.' }],
      projectionDigest: providerProjectionDigest({ content: 'Paused server op.' }),
    };

    // 1. Pre-text transient 500 during pause_turn retries the exact unchanged continuation on the same model,
    //    and preserves both a previously sampled tool row AND a deduplicated repeated read across the unsigned pause.
    {
      const requests = [];
      let callIdx = 0;
      const uniqueBulkyBody = 'UNIQUE_EARLY_LOG_PAYLOAD_'.repeat(240);
      const repeatedBody = 'REPEATED_READ_FOR_PAUSE_'.repeat(160);
      const triggerBody = 'LATEST_READ_TRIGGERS_SOFT_DEDUP_'.repeat(65);
      const registry = new ToolRegistry();
      registry.register({
        name: 'FileRead',
        description: 'Reads a fixed file',
        parameters: { type: 'object', properties: { n: { type: 'number' } } },
        isReadOnly: () => true,
        execute: async ({ n }) => (n === 0 ? uniqueBulkyBody : n === 2 ? triggerBody : repeatedBody),
      });
      const engine = new Engine({
        toolRegistry: registry,
        trace: new NullTrace(),
        config: {
          model: 'claude-primary',
          fallbackModel: 'claude-fallback',
          maxOutputTokens: 256,
          modelInfo: { contextWindow: 4_100, maxOutput: 256 },
          projectDocMaxBytes: 0,
          llmRetry: { maxRetries: 1, baseDelayMs: 0, maxDelayMs: 0, jitterRatio: 0 },
        },
        adapter: {
          async *stream(req) {
            requests.push({ model: req.model, messages: structuredClone(req.messages) });
            callIdx += 1;
            if (callIdx === 1) {
              yield { type: 'tool_call', id: 'r0', name: 'FileRead', input: { n: 0 } };
              yield { type: 'stop', stopReason: 'tool_use' };
              return;
            }
            if (callIdx === 2) {
              yield { type: 'tool_call', id: 'r1', name: 'FileRead', input: { n: 1 } };
              yield { type: 'stop', stopReason: 'tool_use' };
              return;
            }
            if (callIdx === 3) {
              yield { type: 'tool_call', id: 'r2', name: 'FileRead', input: { n: 1 } };
              yield { type: 'stop', stopReason: 'tool_use' };
              return;
            }
            if (callIdx === 4) {
              yield { type: 'tool_call', id: 'r3', name: 'FileRead', input: { n: 2 } };
              yield { type: 'stop', stopReason: 'tool_use' };
              return;
            }
            if (callIdx === 5) {
              // On this call, r0 was sampled and r2 is deduplicated under soft budget; now pause_turn fires.
              yield { type: 'text_delta', text: 'Paused server op.' };
              yield { type: 'provider_state', providerState: nativeState };
              yield { type: 'stop', stopReason: 'pause_turn' };
              return;
            }
            if (callIdx === 6) {
              // Pre-text transient 500 on first continuation attempt.
              throw new LLMServerError('transient 500', 500);
            }
            yield { type: 'text_delta', text: 'Resumed cleanly.' };
            yield { type: 'stop', stopReason: 'end_turn' };
          },
        },
      });
      const events = await collect(engine.query({ prompt: 'run paused recovery', messages: [] }));
      expect(requests).toHaveLength(7);
      const r0PrePause = requests[4].messages.find(m => m.toolCallId === 'r0')?.content;
      const r2PrePause = requests[4].messages.find(m => m.toolCallId === 'r2')?.content;
      expect(r0PrePause.length).toBeLessThan(uniqueBulkyBody.length);
      expect(r2PrePause).toContain('Unchanged read output');
      // Both continuation attempts stay on claude-primary, keep r0 and r2 byte-identical to pre-pause,
      // and end on the exact paused assistant.
      for (const req of [requests[5], requests[6]]) {
        expect(req.model).toBe('claude-primary');
        expect(req.messages.at(-1)).toMatchObject({ role: 'assistant', content: 'Paused server op.' });
        expect(req.messages.find(m => m.toolCallId === 'r0')?.content).toBe(r0PrePause);
        expect(req.messages.find(m => m.toolCallId === 'r2')?.content).toBe(r2PrePause);
      }
      expect(events.some(e => e.type === 'fallback')).toBe(false);
      expect(events.find(e => e.type === 'turn_end' && e.terminal)).toMatchObject({ stopReason: 'end_turn', terminal: true });
    }

    // 2. Partial text OR thinking_delta emitted before a transient 500 on pause_turn continuation
    //    MUST NOT retry, append a synthetic continuation prompt, or switch to fallbackModel.
    for (const partialEvent of [
      { type: 'text_delta', text: 'Partial output before crash' },
      { type: 'thinking_delta', text: 'Partial reasoning before crash' },
    ]) {
      const requests = [];
      let callIdx = 0;
      const engine = new Engine({
        trace: new NullTrace(),
        config: {
          model: 'claude-primary',
          fallbackModel: 'claude-fallback',
          maxOutputTokens: 256,
          projectDocMaxBytes: 0,
          llmRetry: { maxRetries: 2, baseDelayMs: 0, maxDelayMs: 0, jitterRatio: 0 },
        },
        adapter: {
          async *stream(req) {
            requests.push({ model: req.model, messages: structuredClone(req.messages) });
            callIdx += 1;
            if (callIdx === 1) {
              yield { type: 'text_delta', text: 'Paused server op.' };
              yield { type: 'provider_state', providerState: nativeState };
              yield { type: 'stop', stopReason: 'pause_turn' };
              return;
            }
            yield partialEvent;
            throw new LLMServerError('mid-stream 500', 500);
          },
        },
      });
      const events = await collect(engine.query({ prompt: 'partial pause failure', messages: [] }));
      expect(requests).toHaveLength(2);
      expect(requests.every(r => r.model === 'claude-primary')).toBe(true);
      expect(events.some(e => e.type === 'llm_retry')).toBe(false);
      expect(events.some(e => e.type === 'fallback')).toBe(false);
      expect(events.find(e => e.type === 'turn_end' && e.terminal)).toMatchObject({ stopReason: 'error', terminal: true });
    }

    // 3. Exhausted retries on pause_turn MUST NOT switch to fallbackModel.
    {
      const requests = [];
      let callIdx = 0;
      const engine = new Engine({
        trace: new NullTrace(),
        config: {
          model: 'claude-primary',
          fallbackModel: 'claude-fallback',
          maxOutputTokens: 256,
          projectDocMaxBytes: 0,
          llmRetry: { maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0, jitterRatio: 0 },
        },
        adapter: {
          async *stream(req) {
            requests.push({ model: req.model, messages: structuredClone(req.messages) });
            callIdx += 1;
            if (callIdx === 1) {
              yield { type: 'text_delta', text: 'Paused server op.' };
              yield { type: 'provider_state', providerState: nativeState };
              yield { type: 'stop', stopReason: 'pause_turn' };
              return;
            }
            throw new LLMServerError('down 500', 500);
          },
        },
      });
      const events = await collect(engine.query({ prompt: 'no fallback on pause', messages: [] }));
      expect(requests).toHaveLength(2);
      expect(requests.every(r => r.model === 'claude-primary')).toBe(true);
      expect(events.some(e => e.type === 'fallback')).toBe(false);
      expect(events.find(e => e.type === 'turn_end' && e.terminal)).toMatchObject({ stopReason: 'error', terminal: true });
    }

    // 4. Wire-level AdapterRouter regression (signed prefix-bound Anthropic + SpawnAgent catalog notice):
    //    refreshing config, availableModels, and provider catalog to OpenAI during pause_turn retry backoff
    //    MUST keep the frozen prompt, schemas, route, and signed paused server_tool_use tail intact without
    //    triggering ProviderStateError or switching providers.
    {
      const anthropicProvider = {
        name: 'anth',
        protocol: 'anthropic',
        baseUrl: 'https://anthropic-paused.invalid',
        apiKey: 'anth-key',
        models: ['claude-opus-4-8'],
      };
      const openaiProvider = {
        name: 'oai',
        protocol: 'openai-responses',
        baseUrl: 'https://openai-replacement.invalid/v1',
        apiKey: 'oai-key',
        models: ['gpt-5.4'],
      };
      const router = new AdapterRouter({ providers: [anthropicProvider] });
      const wireCalls = [];
      const sse = events => new Response(
        new TextEncoder().encode(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join('')),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
      vi.stubGlobal('fetch', vi.fn(async (url, init) => {
        const body = JSON.parse(init.body);
        wireCalls.push({ url: String(url), body });
        if (wireCalls.length === 1) {
          return sse([
            { type: 'message_start', message: { id: 'msg_pause_1', model: 'claude-opus-4-8', usage: { input_tokens: 100, output_tokens: 10 } } },
            { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
            { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Checking search.' } },
            { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig-pause-1' } },
            { type: 'content_block_stop', index: 0 },
            { type: 'content_block_start', index: 1, content_block: { type: 'server_tool_use', id: 'srv_1', name: 'web_search', input: {} } },
            { type: 'content_block_stop', index: 1 },
            { type: 'message_delta', delta: { stop_reason: 'pause_turn' }, usage: { output_tokens: 12 } },
            { type: 'message_stop' },
          ]);
        }
        if (wireCalls.length === 2) {
          return new Response(JSON.stringify({ error: { type: 'api_error', message: 'transient outage' } }), { status: 500 });
        }
        return sse([
          { type: 'message_start', message: { id: 'msg_pause_2', model: 'claude-opus-4-8', usage: { input_tokens: 120, output_tokens: 10 } } },
          { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'Completed on original route.' } },
          { type: 'content_block_stop', index: 0 },
          { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 8 } },
          { type: 'message_stop' },
        ]);
      }));
      const yeaftDir = mkdtempSync(join(tmpdir(), 'yeaft-pause-route-'));
      try {
        const registry = makeRegistry(['SpawnAgent', 'FileRead']);
        const engine = new Engine({
          yeaftDir,
          adapter: router,
          toolRegistry: registry,
          trace: new NullTrace(),
          config: {
            model: 'anth/claude-opus-4-8',
            maxOutputTokens: 1024,
            projectDocMaxBytes: 0,
            availableModels: [
              { id: 'claude-opus-4-8', ref: 'anth/claude-opus-4-8', provider: 'anth', protocol: 'anthropic', supportsEffort: true, effortOptions: ['medium', 'xhigh', 'max'] },
            ],
            llmRetry: { maxRetries: 1, baseDelayMs: 0, maxDelayMs: 0, jitterRatio: 0 },
          },
        });
        const events = [];
        for await (const ev of engine.query({ prompt: 'Delegate to a sub-agent or run server search', sessionId: 'pause-route-session', messages: [] })) {
          events.push(ev);
          if (ev.type === 'llm_retry') {
            // Simulate a live config + catalog refresh removing availableModels and switching primary to OpenAI during backoff.
            router.refreshProviders([openaiProvider]);
            engine.refreshConfig({ model: 'oai/gpt-5.4', availableModels: [] });
          }
        }
        expect(wireCalls).toHaveLength(3);
        expect(wireCalls.map(c => c.url)).toEqual([
          'https://anthropic-paused.invalid/v1/messages',
          'https://anthropic-paused.invalid/v1/messages',
          'https://anthropic-paused.invalid/v1/messages',
        ]);
        expect(wireCalls[1].body.model).toBe('claude-opus-4-8');
        expect(wireCalls[2].body.model).toBe('claude-opus-4-8');
        expect(wireCalls[2].body.system).toEqual(wireCalls[0].body.system);
        expect(wireCalls[2].body.tools).toEqual(wireCalls[0].body.tools);
        expect(wireCalls[2].body.messages.at(-1)).toMatchObject({
          role: 'assistant',
          content: expect.arrayContaining([
            expect.objectContaining({ type: 'thinking', signature: 'sig-pause-1' }),
            expect.objectContaining({ type: 'server_tool_use', id: 'srv_1' }),
          ]),
        });
        expect(events.find(e => e.type === 'turn_end' && e.terminal)).toMatchObject({ stopReason: 'end_turn', terminal: true });
      } finally {
        vi.unstubAllGlobals();
        rmSync(yeaftDir, { recursive: true, force: true });
      }
    }

    // 5. Wire-level unsigned pause_turn overflow (large native-only web_search_tool_result with ZERO
    //    projected text) AND manual-thinking max_tokens expansion above contextOutputLimit MUST fail
    //    closed before a second fetch rather than dispatching over budget.
    {
      const wireCalls = [];
      const sse = events => new Response(
        new TextEncoder().encode(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join('')),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
      const hugeNativeResult = 'NATIVE_SEARCH_RESULT_CHUNK_'.repeat(160);
      vi.stubGlobal('fetch', vi.fn(async (url, init) => {
        wireCalls.push({ url: String(url), body: JSON.parse(init.body) });
        return sse([
          { type: 'message_start', message: { id: 'msg_native_ovf', model: 'claude-sonnet-4.6', usage: { input_tokens: 100, output_tokens: 10 } } },
          { type: 'content_block_start', index: 0, content_block: { type: 'server_tool_use', id: 'srv_ovf', name: 'web_search', input: { query: 'test' } } },
          { type: 'content_block_stop', index: 0 },
          { type: 'content_block_start', index: 1, content_block: { type: 'web_search_tool_result', tool_use_id: 'srv_ovf', content: [{ type: 'text', text: hugeNativeResult }] } },
          { type: 'content_block_stop', index: 1 },
          { type: 'message_delta', delta: { stop_reason: 'pause_turn' }, usage: { output_tokens: 20 } },
          { type: 'message_stop' },
        ]);
      }));
      const yeaftDir = mkdtempSync(join(tmpdir(), 'yeaft-pause-native-ovf-'));
      try {
        const router = new AdapterRouter({
          providers: [{
            name: 'anth',
            protocol: 'anthropic',
            baseUrl: 'https://anthropic-paused.invalid',
            apiKey: 'anth-key',
            models: ['claude-sonnet-4.6'],
          }],
        });
        const engine = new Engine({
          yeaftDir,
          adapter: router,
          trace: new NullTrace(),
          config: {
            model: 'anth/claude-sonnet-4.6',
            maxOutputTokens: 256,
            modelInfo: { contextWindow: 1_200, maxOutput: 256 },
            projectDocMaxBytes: 0,
            llmRetry: { maxRetries: 1, baseDelayMs: 0, maxDelayMs: 0, jitterRatio: 0 },
          },
        });
        const events = await collect(engine.query({
          prompt: 'Search large docs',
          sessionId: 'pause-native-ovf-session',
          messages: [],
        }));
        expect(wireCalls).toHaveLength(1);
        expect(events.find(e => e.type === 'turn_end' && e.terminal)).toMatchObject({ stopReason: 'error', terminal: true });
      } finally {
        vi.unstubAllGlobals();
        rmSync(yeaftDir, { recursive: true, force: true });
      }
    }

    // 6. Wire-level unsigned textless pause_turn MUST fail closed before fetch when the live
    //    credential scope changes between pause and continuation (never dropping the paused
    //    server_tool_use assistant and resending the opening prompt under the new scope).
    {
      const wireCalls = [];
      const sse = events => new Response(
        new TextEncoder().encode(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join('')),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
      vi.stubGlobal('fetch', vi.fn(async (url, init) => {
        wireCalls.push({ url: String(url), body: JSON.parse(init.body) });
        return sse([
          { type: 'message_start', message: { id: 'msg_scope_1', model: 'claude-sonnet-4.6', usage: { input_tokens: 100, output_tokens: 10 } } },
          { type: 'content_block_start', index: 0, content_block: { type: 'server_tool_use', id: 'srv_scope_1', name: 'web_search', input: {} } },
          { type: 'content_block_stop', index: 0 },
          { type: 'message_delta', delta: { stop_reason: 'pause_turn' }, usage: { output_tokens: 12 } },
          { type: 'message_stop' },
        ]);
      }));
      const yeaftDir = mkdtempSync(join(tmpdir(), 'yeaft-pause-scope-'));
      try {
        const inner = new AnthropicAdapter({ apiKey: 'acct-a-key', baseUrl: 'https://anthropic-paused.invalid' });
        let currentScope = 'scope-account-a';
        const scopeChangingAdapter = {
          stream(params) {
            return inner.stream({
              ...params,
              providerContext: createProviderContext({
                protocol: 'anthropic',
                baseUrl: 'https://anthropic-paused.invalid',
                providerId: 'anth',
                credentialScopeId: currentScope,
                model: params.model,
              }),
            });
          },
        };
        const engine = new Engine({
          yeaftDir,
          adapter: scopeChangingAdapter,
          trace: new NullTrace(),
          config: {
            model: 'claude-sonnet-4.6',
            maxOutputTokens: 1024,
            projectDocMaxBytes: 0,
            llmRetry: { maxRetries: 1, baseDelayMs: 0, maxDelayMs: 0, jitterRatio: 0 },
          },
        });
        const events = [];
        for await (const ev of engine.query({
          prompt: 'Run textless server tool',
          sessionId: 'pause-scope-session',
          messages: [],
        })) {
          events.push(ev);
          if (ev.type === 'turn_end' && ev.stopReason === 'pause_turn_continue') {
            currentScope = 'scope-account-b';
          }
        }
        expect(wireCalls).toHaveLength(1);
        expect(events.find(e => e.type === 'turn_end' && e.terminal)).toMatchObject({ stopReason: 'error', terminal: true });
      } finally {
        vi.unstubAllGlobals();
        rmSync(yeaftDir, { recursive: true, force: true });
      }
    }

    // 7. Wire-level unsigned pause_turn with manual thinking raising max_tokens above contextOutputLimit
    //    MUST fail closed before a second fetch (validateSignedOutputBudget enforces ceiling on pause_turn).
    {
      const wireCalls = [];
      const sse = events => new Response(
        new TextEncoder().encode(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join('')),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
      vi.stubGlobal('fetch', vi.fn(async (url, init) => {
        wireCalls.push({ url: String(url), body: JSON.parse(init.body) });
        return sse([
          { type: 'message_start', message: { id: 'msg_manual_1', model: 'claude-3-7-sonnet', usage: { input_tokens: 100, output_tokens: 10 } } },
          { type: 'content_block_start', index: 0, content_block: { type: 'server_tool_use', id: 'srv_man_1', name: 'web_search', input: {} } },
          { type: 'content_block_stop', index: 0 },
          { type: 'message_delta', delta: { stop_reason: 'pause_turn' }, usage: { output_tokens: 12 } },
          { type: 'message_stop' },
        ]);
      }));
      const yeaftDir = mkdtempSync(join(tmpdir(), 'yeaft-pause-manual-ceiling-'));
      try {
        const router = new AdapterRouter({
          providers: [{
            name: 'anth',
            protocol: 'anthropic',
            baseUrl: 'https://anthropic-paused.invalid',
            apiKey: 'anth-key',
            models: [{
              id: 'claude-3-7-sonnet',
              supportsEffort: true,
              effortOptions: ['medium', 'high'],
              thinkingProtocol: 'anthropic',
              maxBudgetTokens: 4_096,
            }],
          }],
        });
        const engine = new Engine({
          yeaftDir,
          adapter: router,
          trace: new NullTrace(),
          config: {
            model: 'anth/claude-3-7-sonnet',
            modelEffort: 'medium',
            maxOutputTokens: 256,
            modelInfo: {
              contextWindow: 1_800,
              maxOutput: 256,
            },
            availableModels: [{
              id: 'claude-3-7-sonnet',
              ref: 'anth/claude-3-7-sonnet',
              provider: 'anth',
              protocol: 'anthropic',
              supportsEffort: true,
              effortOptions: ['medium', 'high'],
              thinkingProtocol: 'anthropic',
              maxBudgetTokens: 4_096,
            }],
            projectDocMaxBytes: 0,
            llmRetry: { maxRetries: 1, baseDelayMs: 0, maxDelayMs: 0, jitterRatio: 0 },
          },
        });
        const events = await collect(engine.query({
          prompt: 'Trigger manual thinking budget expansion on pause_turn',
          sessionId: 'pause-manual-ceiling-session',
          messages: [],
        }));
        expect(wireCalls).toHaveLength(1);
        expect(events.find(e => e.type === 'turn_end' && e.terminal)).toMatchObject({ stopReason: 'error', terminal: true });
      } finally {
        vi.unstubAllGlobals();
        rmSync(yeaftDir, { recursive: true, force: true });
      }
    }
  });

  it('keeps in-budget tool results byte-stable: archiveToolResults defaults off and repeated reads only deduplicate under budget pressure', async () => {
    const yeaftDir = mkdtempSync(join(tmpdir(), 'yeaft-archive-default-'));
    try {
      const bulkyBody = 'BULKY_LINE_CONTENT_'.repeat(200);
      const runWithArchiveConfig = async archive => {
        const requests = [];
        let callIdx = 0;
        const inbox = [];
        const registry = new ToolRegistry();
        registry.register({
          name: 'BigRead',
          description: 'Returns a large read output',
          parameters: { type: 'object', properties: {} },
          execute: async () => bulkyBody,
        });
        const engine = new Engine({
          yeaftDir,
          toolRegistry: registry,
          trace: new NullTrace(),
          config: { model: 'gpt-5', maxOutputTokens: 1024, projectDocMaxBytes: 0, ...(archive ? { archive } : {}) },
          adapter: {
            async *stream(req) {
              requests.push(structuredClone(req.messages));
              callIdx += 1;
              if (callIdx === 1) {
                yield { type: 'tool_call', id: 'tc-old', name: 'BigRead', input: {} };
                yield { type: 'stop', stopReason: 'tool_use' };
                return;
              }
              if (callIdx === 2) {
                // Append 6 user/control messages in the active turn so tc-old has turn_age > 5.
                for (let i = 1; i <= 6; i += 1) inbox.push({ content: `follow-up ${i}`, internal: true });
                yield { type: 'text_delta', text: 'continuing' };
                yield { type: 'stop', stopReason: 'end_turn' };
                return;
              }
              yield { type: 'text_delta', text: 'ok' };
              yield { type: 'stop', stopReason: 'end_turn' };
            },
          },
        });
        await collect(engine.query({
          prompt: 'start work',
          messages: [],
          drainPendingUserMessages: () => inbox.splice(0),
        }));
        return requests.at(-1);
      };

      const defaultMsgs = await runWithArchiveConfig(null);
      const defaultTool = defaultMsgs.find(m => m.role === 'tool' && m.toolCallId === 'tc-old');
      expect(defaultTool?.content).toBe(bulkyBody);

      const optInMsgs = await runWithArchiveConfig({ toolResults: true });
      const optInTool = optInMsgs.find(m => m.role === 'tool' && m.toolCallId === 'tc-old');
      expect(optInTool?.content).toContain('[archived:');
    } finally {
      rmSync(yeaftDir, { recursive: true, force: true });
    }

    // Repeated read deduplication: preserve KV cache when comfortably within budget,
    // deduplicate under budget pressure, and keep previously deduplicated IDs sticky.
    const repeatedBody = 'UNCHANGED_FILE_CHUNK_'.repeat(120);
    const messages = [
      { role: 'user', content: 'inspect file' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'FileRead', input: {} }] },
      { role: 'tool', toolCallId: 'c1', content: repeatedBody },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c2', name: 'FileRead', input: {} }] },
      { role: 'tool', toolCallId: 'c2', content: repeatedBody },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c3', name: 'FileRead', input: {} }] },
      { role: 'tool', toolCallId: 'c3', content: 'latest small result' },
    ];
    const repeatedToolResultRefs = new Map([['c2', 'c1']]);

    const inBudget = fitProviderRequestToContext(messages, {
      contextWindow: 100_000,
      toolResultCompactionRatio: 0.8,
      repeatedToolResultRefs,
    });
    expect(inBudget.meta.deduplicatedToolResults).toBe(0);
    expect(inBudget.meta.deduplicatedToolCallIds).toEqual([]);
    expect(inBudget.messages[4].content).toBe(repeatedBody);

    const underPressure = fitProviderRequestToContext(messages, {
      contextWindow: 2_000,
      toolResultCompactionRatio: 0.5,
      repeatedToolResultRefs,
    });
    expect(underPressure.meta.deduplicatedToolResults).toBe(1);
    expect(underPressure.meta.deduplicatedToolCallIds).toEqual(['c2']);
    expect(underPressure.messages[4].content).toContain('Unchanged read output');

    const stickyAfterPressure = fitProviderRequestToContext(messages, {
      contextWindow: 100_000,
      toolResultCompactionRatio: 0.8,
      repeatedToolResultRefs,
      deduplicatedToolCallIds: new Set(underPressure.meta.deduplicatedToolCallIds),
    });
    expect(stickyAfterPressure.meta.deduplicatedToolResults).toBe(1);
    expect(stickyAfterPressure.messages[4].content).toContain('Unchanged read output');

    // Sticky deduplication is applied BEFORE measuring hard or soft budget pressure:
    // with c1 + c2 + c3 (~1,920 raw tokens), sticky c2 alone brings the request down
    // to ~1,330 tokens so neither c3 (at softBudget=1,500) nor c1 (at hard budget=1,500)
    // is prematurely rewritten.
    const threeCopies = [
      { role: 'user', content: 'inspect file' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'FileRead', input: {} }] },
      { role: 'tool', toolCallId: 'c1', content: repeatedBody },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c2', name: 'FileRead', input: {} }] },
      { role: 'tool', toolCallId: 'c2', content: repeatedBody },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c3', name: 'FileRead', input: {} }] },
      { role: 'tool', toolCallId: 'c3', content: repeatedBody },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c4', name: 'FileRead', input: {} }] },
      { role: 'tool', toolCallId: 'c4', content: 'latest small result' },
    ];
    const threeCopyRefs = new Map([['c2', 'c1'], ['c3', 'c1']]);
    const stickyPreventsSoftBust = fitProviderRequestToContext(threeCopies, {
      contextWindow: 3_000,
      toolResultCompactionRatio: 0.5,
      repeatedToolResultRefs: threeCopyRefs,
      deduplicatedToolCallIds: new Set(['c2']),
    });
    expect(stickyPreventsSoftBust.meta.compactedToolResults).toBe(0);
    expect(stickyPreventsSoftBust.meta.deduplicatedToolCallIds).toEqual(['c2']);
    expect(stickyPreventsSoftBust.messages[2].content).toBe(repeatedBody);
    expect(stickyPreventsSoftBust.messages[4].content).toContain('Unchanged read output');
    expect(stickyPreventsSoftBust.messages[6].content).toBe(repeatedBody);

    const stickyPreventsHardCompact = fitProviderRequestToContext(threeCopies, {
      contextWindow: 1_500,
      repeatedToolResultRefs: threeCopyRefs,
      deduplicatedToolCallIds: new Set(['c2']),
    });
    expect(stickyPreventsHardCompact.meta.compactedToolResults).toBe(0);
    expect(stickyPreventsHardCompact.messages[2].content).toBe(repeatedBody);
    expect(stickyPreventsHardCompact.messages[4].content).toContain('Unchanged read output');
    expect(stickyPreventsHardCompact.messages[6].content).toBe(repeatedBody);

    // Under severe soft-budget pressure with a sticky reference AND prior history that
    // fits only while c2 is deduplicated, sampling original c1 triggers the sticky
    // fallback: c2 loses its dangling reference, history capacity is rebudgeted to
    // respect contextWindow, and estimatedTokens stays within the hard window.
    const priorHistory = [
      { role: 'user', content: 'OLDER_HISTORY_BLOCK_'.repeat(80) },
      { role: 'assistant', content: 'older ack' },
      { role: 'user', content: 'RECENT_HISTORY_BLOCK_'.repeat(30) },
      { role: 'assistant', content: 'recent ack' },
    ];
    const severeSoftPressure = fitProviderRequestToContext([...priorHistory, ...messages], {
      contextWindow: 1_800,
      historyMessageCount: priorHistory.length,
      toolResultCompactionRatio: 0.25,
      repeatedToolResultRefs,
      deduplicatedToolCallIds: new Set(['c2']),
    });
    const severeC1 = severeSoftPressure.messages.find(m => m.role === 'tool' && m.toolCallId === 'c1');
    const severeC2 = severeSoftPressure.messages.find(m => m.role === 'tool' && m.toolCallId === 'c2');
    expect(severeSoftPressure.meta.compactedToolResults).toBeGreaterThanOrEqual(1);
    expect(severeC1?.content.length).toBeLessThan(repeatedBody.length);
    expect(severeC2?.content).not.toContain('Unchanged read output');
    expect(severeSoftPressure.meta.historyMessagesAfter).toBeLessThan(priorHistory.length);
    expect(severeSoftPressure.meta.estimatedTokens).toBeLessThanOrEqual(1_800);

    // Streamlined software scene stays focused (dropping unrelated encyclopedia checklists)
    // and includes line-by-line spec boundary checks.
    const softwareEn = renderSessionScene('software', 'en');
    const softwareZh = renderSessionScene('software', 'zh');
    expect(softwareEn.length).toBeLessThan(4_500);
    expect(softwareEn).not.toContain('ISO/IEC 25010:2023');
    expect(softwareEn).not.toContain('WCAG 2.2 AA');
    expect(softwareEn).toContain('re-check the original requirements and spec line by line');
    expect(softwareZh).toContain('对照原始需求与规格逐条核对');
  });

  it('does not mutate the active tool list mid-turn when assistant text mentions conditional tool keywords', async () => {
    const requests = [];
    let callIdx = 0;

    const registry = makeRegistry([
      'Bash',
      'FileRead',
      'GitRead',
      'DiskUsage',
      'HistorySearch',
      'SpawnAgent',
    ]);

    const engine = new Engine({
      adapter: {
        async *stream(req) {
          requests.push(req.tools.map(t => t.name));
          callIdx += 1;
          if (callIdx === 1) {
            yield {
              type: 'text_delta',
              text: 'Next I will check git diff, disk usage, prior conversation history, and consider a sub-agent.',
            };
            yield { type: 'tool_call', id: 'tc-1', name: 'FileRead', input: { step: 1 } };
            yield { type: 'stop', stopReason: 'tool_use' };
            return;
          }
          yield { type: 'text_delta', text: 'finished' };
          yield { type: 'stop', stopReason: 'end_turn' };
        },
      },
      trace: new NullTrace(),
      toolRegistry: registry,
      config: { model: 'gpt-5', maxOutputTokens: 1024, projectDocMaxBytes: 0 },
    });

    await collect(engine.query({ prompt: 'Inspect the config file', messages: [] }));

    expect(requests).toHaveLength(2);
    expect(requests[0]).toEqual(['Bash', 'FileRead']);
    expect(requests[1]).toEqual(requests[0]);
  });

  it('retains prompt-activated conditional tools across long tool loops (>6 assistant steps)', async () => {
    const requests = [];
    let callIdx = 0;

    const registry = makeRegistry(['Bash', 'FileRead', 'GitRead']);

    const engine = new Engine({
      adapter: {
        async *stream(req) {
          requests.push(req.tools.map(t => t.name));
          callIdx += 1;
          if (callIdx <= 8) {
            yield { type: 'text_delta', text: `step ${callIdx} progress` };
            yield { type: 'tool_call', id: `tc-${callIdx}`, name: 'Bash', input: { step: callIdx } };
            yield { type: 'stop', stopReason: 'tool_use' };
            return;
          }
          yield { type: 'text_delta', text: 'all done' };
          yield { type: 'stop', stopReason: 'end_turn' };
        },
      },
      trace: new NullTrace(),
      toolRegistry: registry,
      config: { model: 'gpt-5', maxOutputTokens: 1024, projectDocMaxBytes: 0 },
    });

    await collect(engine.query({ prompt: 'Inspect the git diff and resolve the issue', messages: [] }));

    expect(requests).toHaveLength(9);
    for (const toolNames of requests) {
      expect(toolNames).toEqual(['Bash', 'FileRead', 'GitRead']);
    }
  });
});

describe('Skill frontmatter and name discovery', () => {
  const tmpDirs = [];
  afterEach(() => {
    while (tmpDirs.length) rmSync(tmpDirs.pop(), { recursive: true, force: true });
  });

  it('parses YAML literal (|) and folded (>) block scalars without returning bare indicator symbols', () => {
    const literalSkill = parseSkill([
      '---',
      'name: ceo-review',
      'description: |',
      '  Founder-mode plan review.',
      '  Rethink the problem from first principles.',
      'metadata:',
      '  name: nested-must-not-override',
      'category: planning',
      '---',
      'Body instructions',
    ].join('\n'));
    expect(literalSkill.name).toBe('ceo-review');
    expect(literalSkill.description).toBe('Founder-mode plan review.\nRethink the problem from first principles.');
    expect(literalSkill.category).toBe('planning');

    const foldedSkill = parseSkill([
      '---',
      'name: folded-skill',
      'description: >-',
      '  Optimize graph matching',
      '  using pruned candidate sets.',
      '',
      '  Second paragraph.',
      '---',
      'Body',
    ].join('\r\n'));
    expect(foldedSkill.description).toBe('Optimize graph matching using pruned candidate sets.\nSecond paragraph.');

    const emptyBlockSkill = parseSkill([
      '---',
      'name: empty-block',
      'description: |',
      'category: misc',
      '---',
      'Body',
    ].join('\n'));
    expect(emptyBlockSkill.description).toBe('');
    expect(emptyBlockSkill.category).toBe('misc');
  });

  it('suggests a bounded set of canonical names on exact lookup miss without loading an ambiguous skill', async () => {
    const root = mkdtempSync(join(tmpdir(), 'yeaft-skill-suggestions-'));
    tmpDirs.push(root);
    const user = join(root, 'user');
    const project = join(root, 'project');
    mkdirSync(user);
    mkdirSync(project);
    function add(dir, name, body = 'fixture', metadata = '') {
      writeFileSync(join(dir, `${name}.md`), `---\nname: ${name}\n${metadata}---\n${body}\n`);
    }
    add(user, 'code-review', 'user version');
    add(project, 'code-review', 'project version');
    add(user, 'code_review');
    add(user, 'code-revision');
    for (let i = 0; i < 12; i++) add(user, `code-review-addon-${i}`);
    add(user, 'unrelated');
    const otherPlatform = process.platform === 'win32' ? 'linux' : 'windows';
    add(user, 'code-review-other-platform', 'fixture', `platforms: [${otherPlatform}]\n`);
    const mgr = new SkillManager([user, project], { userDir: user, tierByDir: { [user]: 'user', [project]: 'project' } });
    mgr.load();
    const ctx = { skillManager: mgr };

    for (const action of ['view', 'load']) {
      const output = await skillTool.execute({ action, name: 'CODE REVIEW' }, ctx);
      expect(isToolErrorOutput(output)).toBe(true);
      const miss = JSON.parse(output);
      expect(miss.error).toBe('Skill "CODE REVIEW" not found');
      expect(miss.suggestions).toHaveLength(5);
      expect(miss.suggestions.slice(0, 2)).toEqual(['code-review', 'code_review']);
      expect(new Set(miss.suggestions).size).toBe(5);
      for (const key of ['available', 'content', 'name']) expect(miss).not.toHaveProperty(key);
    }
    const typo = JSON.parse(await skillTool.execute({ action: 'view', name: 'code-reveiw' }, ctx));
    expect(typo.suggestions).toEqual(['code-review', 'code_review']);
    for (const name of ['zzzz', '---', 'code-review-other-platform']) {
      const unknown = JSON.parse(await skillTool.execute({ action: 'view', name }, ctx));
      expect(unknown).toMatchObject({ error: `Skill "${name}" not found`, suggestions: [], next_steps: expect.stringMatching(/search/) });
    }
    const exact = JSON.parse(await skillTool.execute({ action: 'view', name: 'code-review' }, ctx));
    expect(exact).toMatchObject({ name: 'code-review', content: 'project version' });
  });

  it('does not mass-match unrelated skills when a prompt contains pipe or punctuation characters', () => {
    const dir = mkdtempSync(join(tmpdir(), 'yeaft-skills-match-'));
    tmpDirs.push(dir);

    mkdirSync(join(dir, 'ceo-review'));
    writeFileSync(join(dir, 'ceo-review', 'SKILL.md'), [
      '---',
      'name: ceo-review',
      'description: |',
      '  Founder-mode plan review for product strategy.',
      '---',
      '# CEO Review',
    ].join('\n'));

    writeFileSync(join(dir, 'punct-desc.md'), [
      '---',
      'name: punct-desc',
      'description: |',
      '---',
      '# Punct',
    ].join('\n'));

    writeFileSync(join(dir, 'symbol-desc.md'), [
      '---',
      'name: symbol-desc',
      'description: |!?',
      '---',
      '# Symbol',
    ].join('\n'));

    const mgr = new SkillManager(dir);
    mgr.load();

    // Prompt containing markdown table / shell pipe / symbols must NOT match unrelated skills.
    const matched = mgr.findRelevant('Run `pytest | tee out.log` and inspect |A| <= |B| bounds |!?');
    expect(matched).toEqual([]);
  });

  it('preserves name, block-scalar description, and platform restrictions for indented root frontmatter mappings', () => {
    const dir = mkdtempSync(join(tmpdir(), 'yeaft-skills-indented-'));
    tmpDirs.push(dir);

    const otherPlatform = process.platform === 'win32' ? 'linux' : 'windows';
    writeFileSync(join(dir, 'fallback-filename.md'), [
      '---',
      '  name: deploy-win',
      '  description: |',
      '    Deploy service on target host.',
      '    Handles rollback.',
      '  metadata:',
      '    name: nested-must-not-override',
      `  platforms: [${otherPlatform}]`,
      '---',
      '# Deploy',
    ].join('\n'));

    const parsed = parseSkill([
      '---',
      '  name: deploy-win',
      '  description: |',
      '    Deploy service on target host.',
      '    Handles rollback.',
      '  metadata:',
      '    name: nested-must-not-override',
      `  platforms: [${otherPlatform}]`,
      '---',
      '# Deploy',
    ].join('\n'), 'fallback-filename.md');

    expect(parsed.name).toBe('deploy-win');
    expect(parsed.description).toBe('Deploy service on target host.\nHandles rollback.');
    expect(parsed.platforms).toEqual([otherPlatform]);

    const mgr = new SkillManager(dir);
    mgr.load();
    // Skill restricted to another platform must be filtered out on current host.
    expect(mgr.get('deploy-win')).toBeNull();
    expect(mgr.get('fallback-filename')).toBeNull();
  });
});
