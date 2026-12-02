import { describe, it, expect } from 'vitest';
import { Engine } from '../../../agent/yeaft/engine.js';
import { NullTrace } from '../../../agent/yeaft/debug-trace.js';
import { ToolRegistry } from '../../../agent/yeaft/tools/registry.js';
import { ALWAYS_VISIBLE_TOOL_NAMES, resolveActiveToolNames } from '../../../agent/yeaft/tools/activation.js';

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
  it('exposes ApplyPatch by default without keyword triggers while keeping JsRepl conditional', () => {
    expect(ALWAYS_VISIBLE_TOOL_NAMES).toContain('ApplyPatch');
    expect(ALWAYS_VISIBLE_TOOL_NAMES).not.toContain('JsRepl');

    const active = resolveActiveToolNames({
      toolNames: ['Bash', 'FileRead', 'FileEdit', 'ApplyPatch', 'JsRepl', 'GitRead'],
      prompt: 'The service is slow under load',
      messages: [],
    });
    expect(active.has('ApplyPatch')).toBe(true);
    expect(active.has('JsRepl')).toBe(false);
    expect(active.has('GitRead')).toBe(false);
  });

  it('keeps background task tools sticky for the rest of the turn after tasks finish, then resets on the next turn', async () => {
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
            // Simulate Bash starting a background task.
            activeTasks = [{ id: 'task_1', status: 'running', kind: 'bash' }];
            yield { type: 'tool_call', id: 'tc-1', name: 'Bash', input: { step: 1 } };
            yield { type: 'stop', stopReason: 'tool_use' };
            return;
          }
          if (callIdx === 2) {
            // Simulate WaitTask observing task completion; activeTasks becomes empty.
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

    expect(requests).toHaveLength(3);
    // Loop 1: no active tasks yet.
    expect(requests[0]).toEqual(['Bash', 'FileRead']);
    // Loop 2: background task active -> task tools added.
    expect(requests[1]).toEqual(['Bash', 'FileRead', 'ListTasks', 'ReadTaskLog', 'WaitTask', 'CancelTask']);
    // Loop 3: background task finished -> task tools stay sticky within the turn to preserve KV cache.
    expect(requests[2]).toEqual(requests[1]);

    // Next user turn starts fresh without active tasks -> task tools are omitted again.
    await collect(engine.query({ prompt: 'Say hello', messages: [] }));
    expect(requests).toHaveLength(4);
    expect(requests[3]).toEqual(['Bash', 'FileRead']);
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
