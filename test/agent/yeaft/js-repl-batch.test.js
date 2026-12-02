import { describe, it, expect, afterAll } from 'vitest';
import { Engine } from '../../../agent/yeaft/engine.js';
import { NullTrace } from '../../../agent/yeaft/debug-trace.js';
import { ToolRegistry } from '../../../agent/yeaft/tools/registry.js';
import { ALWAYS_VISIBLE_TOOL_NAMES, resolveActiveToolNames } from '../../../agent/yeaft/tools/activation.js';
import { jsRepl, disposeJsReplWorkers } from '../../../agent/yeaft/tools/js-repl.js';

async function collect(gen) {
  const events = [];
  for await (const ev of gen) events.push(ev);
  return events;
}

afterAll(() => {
  disposeJsReplWorkers();
});

describe('Always-visible ApplyPatch & isolated JsRepl read-only batch orchestration', () => {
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
    const budgetErr = JSON.parse(outputs[1]);
    expect(budgetErr.error).toContain('maximum of 20 nested read-only tool calls');
  });

  it('blocks host filesystem, child_process, and env secret escape even if VM realm is bypassed', async () => {
    process.env.YEAFT_JSREPL_SECRET_CANARY = 'top-secret-value';
    try {
      const out = await jsRepl.execute({
        code: `
          const proc = this.constructor.constructor('return process')();
          const hasSecret = Boolean(proc.env && proc.env.YEAFT_JSREPL_SECRET_CANARY);
          const load = proc.getBuiltinModule ? proc.getBuiltinModule.bind(proc) : null;
          let fsErr = 'no-loader';
          let cpErr = 'no-loader';
          if (load) {
            try { load('node:fs').readFileSync('/etc/passwd', 'utf8'); fsErr = 'LEAKED'; } catch (e) { fsErr = e.code || e.message; }
            try { load('node:child_process').execSync('id'); cpErr = 'LEAKED'; } catch (e) { cpErr = e.code || e.message; }
          }
          return { hasSecret, fsErr, cpErr, hasFetch: typeof fetch };
        `,
      }, { sessionId: 'sess-escape-test' });
      const parsed = JSON.parse(out.replace(/^→\s*/, ''));
      expect(parsed.hasSecret).toBe(false);
      expect(parsed.fsErr).not.toBe('LEAKED');
      expect(parsed.cpErr).not.toBe('LEAKED');
      expect(parsed.hasFetch).toBe('undefined');
    } finally {
      delete process.env.YEAFT_JSREPL_SECRET_CANARY;
    }
  });

  it('terminates an infinite loop after an async continuation via SIGKILL and recovers on the next call', async () => {
    const start = Date.now();
    const out = await jsRepl.execute({
      code: `
        await tools.FileRead({ file_path: 'a.js' });
        while (true) {}
      `,
    }, {
      sessionId: 'sess-hang-test',
      jsReplTimeoutMs: 400,
      availableReadOnlyTools: ['FileRead'],
      invokeReadOnlyTool: async () => 'ok',
    });
    const elapsed = Date.now() - start;
    expect(elapsed).toBeLessThan(5000);
    const parsed = JSON.parse(out);
    expect(parsed.error).toContain('timed out');

    // Subsequent call spawns a fresh worker and succeeds.
    const recovered = await jsRepl.execute({ code: '2 + 3' }, { sessionId: 'sess-hang-test' });
    expect(recovered).toContain('5');
  });

  it('aborts in-flight nested read-only calls when JsRepl exits early or times out', async () => {
    let slowAborted = false;
    const out = await jsRepl.execute({
      code: `
        await Promise.all([
          tools.Grep({ pattern: 'slow' }),
          tools.FileRead({ file_path: 'boom' }),
        ]);
      `,
    }, {
      sessionId: 'sess-cancel-reads',
      availableReadOnlyTools: ['FileRead', 'Grep'],
      invokeReadOnlyTool: async (name, _input, opts) => {
        if (name === 'FileRead') {
          throw new Error('fast failure');
        }
        return new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener('abort', () => {
            slowAborted = true;
            reject(new Error('aborted'));
          }, { once: true });
        });
      },
    });
    const parsed = JSON.parse(out);
    expect(parsed.error).toContain('fast failure');
    expect(slowAborted).toBe(true);
  });

  it('isolates REPL state and concurrent tool grants between parent and child threads sharing a sessionId', async () => {
    const parentCtx = {
      sessionId: 'shared-sess',
      threadId: 'main',
      workDir: '/tmp/parent',
      availableReadOnlyTools: ['FileRead', 'Grep'],
      invokeReadOnlyTool: async (name) => `parent:${name}`,
    };
    const childCtx = {
      sessionId: 'shared-sess',
      threadId: 'sub-1',
      workDir: '/tmp/child',
      availableReadOnlyTools: ['FileRead'],
      invokeReadOnlyTool: async (name) => `child:${name}`,
    };

    await jsRepl.execute({ code: 'var parentSecret = "only-in-parent"; parentSecret' }, parentCtx);

    const [parentRes, childRes] = await Promise.all([
      jsRepl.execute({
        code: `
          const a = await tools.FileRead({ file_path: 'x' });
          const g = await tools.Grep({ pattern: 'y' });
          return { secret: typeof parentSecret, a, g, keys: Object.keys(tools).sort() };
        `,
      }, parentCtx),
      jsRepl.execute({
        code: `
          const a = await tools.FileRead({ file_path: 'x' });
          return { secret: typeof parentSecret, a, hasGrep: 'Grep' in tools, keys: Object.keys(tools).sort() };
        `,
      }, childCtx),
    ]);

    expect(JSON.parse(parentRes.replace(/^→\s*/, ''))).toEqual({
      secret: 'string',
      a: 'parent:FileRead',
      g: 'parent:Grep',
      keys: ['FileRead', 'Grep'],
    });
    expect(JSON.parse(childRes.replace(/^→\s*/, ''))).toEqual({
      secret: 'undefined',
      a: 'child:FileRead',
      hasGrep: false,
      keys: ['FileRead'],
    });
  });

  it('preserves synchronous final expression values even when comments or strings mention await, and supports reset', async () => {
    const r1 = await jsRepl.execute({ code: '// await in comment\nvar x = "await"; 40 + 2' }, { sessionId: 'sess-sync-1' });
    expect(r1).toContain('42');

    const r2 = await jsRepl.execute({ code: 'x' }, { sessionId: 'sess-sync-1' });
    expect(r2).toContain('await');

    const r3 = await jsRepl.execute({ reset: true, code: 'typeof x' }, { sessionId: 'sess-sync-1' });
    expect(r3).toContain('(REPL context reset)');
    expect(r3).toContain('undefined');
  });
});
