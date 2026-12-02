import { describe, it, expect } from 'vitest';
import { Engine } from '../../../agent/yeaft/engine.js';
import { NullTrace } from '../../../agent/yeaft/debug-trace.js';
import { ToolRegistry } from '../../../agent/yeaft/tools/registry.js';
import { ALWAYS_VISIBLE_TOOL_NAMES, resolveActiveToolNames } from '../../../agent/yeaft/tools/activation.js';
import { jsRepl } from '../../../agent/yeaft/tools/js-repl.js';

async function collect(gen) {
  const events = [];
  for await (const ev of gen) events.push(ev);
  return events;
}

describe('Always-visible ApplyPatch & JsRepl read-only batch orchestration', () => {
  it('exposes ApplyPatch and JsRepl by default without keyword triggers', () => {
    expect(ALWAYS_VISIBLE_TOOL_NAMES).toContain('ApplyPatch');
    expect(ALWAYS_VISIBLE_TOOL_NAMES).toContain('JsRepl');

    const active = resolveActiveToolNames({
      toolNames: ['Bash', 'FileRead', 'FileEdit', 'ApplyPatch', 'JsRepl', 'GitRead'],
      prompt: 'The service is slow under load',
      messages: [],
    });
    expect(active.has('ApplyPatch')).toBe(true);
    expect(active.has('JsRepl')).toBe(true);
    expect(active.has('GitRead')).toBe(false);
  });

  it('supports async Promise.all batching over allowed read-only tools inside Engine while blocking write and disallowed tools', async () => {
    const registry = new ToolRegistry();
    registry.register(jsRepl);
    registry.register({
      name: 'FileRead',
      description: 'Read file',
      parameters: { type: 'object', properties: { file_path: { type: 'string' } } },
      isReadOnly: () => true,
      isConcurrencySafe: () => true,
      execute: async (input) => `content:${input.file_path}`,
    });
    registry.register({
      name: 'Grep',
      description: 'Search',
      parameters: { type: 'object', properties: { pattern: { type: 'string' } } },
      isReadOnly: () => true,
      isConcurrencySafe: () => true,
      execute: async (input) => `match:${input.pattern}`,
    });
    registry.register({
      name: 'Bash',
      description: 'Shell',
      parameters: { type: 'object', properties: { command: { type: 'string' } } },
      isReadOnly: () => false,
      isConcurrencySafe: () => false,
      execute: async () => 'bash-should-never-run',
    });

    const toolOutputs = [];
    let step = 0;
    const engine = new Engine({
      adapter: {
        async *stream() {
          step += 1;
          if (step === 1) {
            yield {
              type: 'tool_call',
              id: 'repl-1',
              name: 'JsRepl',
              input: {
                code: `
                  const [a, b, g] = await Promise.all([
                    tools.FileRead({ file_path: 'a.js' }),
                    tools.FileRead({ file_path: 'b.js' }),
                    tools.Grep({ pattern: 'foo' }),
                  ]);
                  const exposed = Object.keys(tools).sort();
                  return { a, b, g, exposed, hasBash: 'Bash' in tools };
                `,
              },
            };
            yield { type: 'stop', stopReason: 'tool_use' };
            return;
          }
          yield { type: 'text_delta', text: 'done' };
          yield { type: 'stop', stopReason: 'end_turn' };
        },
      },
      trace: new NullTrace(),
      toolRegistry: registry,
      config: { model: 'gpt-5', maxOutputTokens: 1024, projectDocMaxBytes: 0 },
    });

    const events = await collect(engine.query({
      prompt: 'Inspect a.js and b.js',
      messages: [],
      sessionId: 'sess-batch-1',
    }));
    for (const ev of events) {
      if (ev.type === 'tool_end' && ev.name === 'JsRepl') {
        toolOutputs.push(ev.output);
      }
    }

    expect(toolOutputs).toHaveLength(1);
    const parsed = JSON.parse(toolOutputs[0].replace(/^→\s*/, ''));
    expect(parsed).toEqual({
      a: 'content:a.js',
      b: 'content:b.js',
      g: 'match:foo',
      exposed: ['FileRead', 'Grep'],
      hasBash: false,
    });
  });

  it('respects plugin tool allowlists and enforces the 20-call nested budget', async () => {
    const registry = new ToolRegistry();
    registry.register(jsRepl);
    registry.register({
      name: 'FileRead',
      description: 'Read file',
      parameters: { type: 'object', properties: { file_path: { type: 'string' } } },
      isReadOnly: () => true,
      isConcurrencySafe: () => true,
      execute: async (input) => `ok:${input.file_path}`,
    });
    registry.register({
      name: 'Grep',
      description: 'Search',
      parameters: { type: 'object', properties: { pattern: { type: 'string' } } },
      isReadOnly: () => true,
      isConcurrencySafe: () => true,
      execute: async () => 'should-not-be-allowed',
    });

    const outputs = [];
    let step = 0;
    const engine = new Engine({
      adapter: {
        async *stream() {
          step += 1;
          if (step === 1) {
            yield {
              type: 'tool_call',
              id: 'repl-allow',
              name: 'JsRepl',
              input: {
                code: `return { keys: Object.keys(tools), hasGrep: 'Grep' in tools };`,
              },
            };
            yield { type: 'stop', stopReason: 'tool_use' };
            return;
          }
          if (step === 2) {
            yield {
              type: 'tool_call',
              id: 'repl-limit',
              name: 'JsRepl',
              input: {
                code: `
                  for (let i = 0; i < 21; i += 1) {
                    await tools.FileRead({ file_path: 'f' + i });
                  }
                `,
              },
            };
            yield { type: 'stop', stopReason: 'tool_use' };
            return;
          }
          yield { type: 'text_delta', text: 'done' };
          yield { type: 'stop', stopReason: 'end_turn' };
        },
      },
      trace: new NullTrace(),
      toolRegistry: registry,
      config: {
        model: 'gpt-5',
        maxOutputTokens: 1024,
        projectDocMaxBytes: 0,
        plugins: { tools: ['JsRepl', 'FileRead'] },
      },
    });

    const events = await collect(engine.query({
      prompt: 'Check limits',
      messages: [],
      sessionId: 'sess-limit-1',
    }));
    for (const ev of events) {
      if (ev.type === 'tool_end' && ev.name === 'JsRepl') outputs.push(ev.output);
    }

    expect(outputs).toHaveLength(2);
    expect(JSON.parse(outputs[0].replace(/^→\s*/, ''))).toEqual({
      keys: ['FileRead'],
      hasGrep: false,
    });
    expect(outputs[1]).toContain('maximum of 20 nested read-only tool calls');
  });

  it('isolates persistent REPL state per session and preserves sync + reset compatibility', async () => {
    const r1 = await jsRepl.execute({ code: 'var x = 41; x + 1' }, { sessionId: 'sess-a' });
    expect(r1).toContain('42');

    const r2 = await jsRepl.execute({ code: 'typeof x' }, { sessionId: 'sess-b' });
    expect(r2).toContain('undefined');

    const r3 = await jsRepl.execute({ code: 'x + 8' }, { sessionId: 'sess-a' });
    expect(r3).toContain('49');

    const r4 = await jsRepl.execute({ reset: true, code: 'typeof x' }, { sessionId: 'sess-a' });
    expect(r4).toContain('(REPL context reset)');
    expect(r4).toContain('undefined');
  });
});
