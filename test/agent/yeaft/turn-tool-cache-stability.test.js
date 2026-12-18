import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Engine } from '../../../agent/yeaft/engine.js';
import { NullTrace } from '../../../agent/yeaft/debug-trace.js';
import { ConversationStore } from '../../../agent/yeaft/conversation/persist.js';
import { closeConversationHistoryIndexes } from '../../../agent/yeaft/conversation/history-index.js';
import { ToolRegistry } from '../../../agent/yeaft/tools/registry.js';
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

});
