import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { Engine } from '../../../agent/yeaft/engine.js';
import { NullTrace } from '../../../agent/yeaft/debug-trace.js';
import { ToolUsageStats } from '../../../agent/yeaft/stats/tool-usage.js';
import { ToolRegistry } from '../../../agent/yeaft/tools/registry.js';
import { defineTool } from '../../../agent/yeaft/tools/types.js';
import { buildChildToolRegistry } from '../../../agent/yeaft/sub-agent/runner.js';
import { SubAgentToolRegistry, resolveSubAgentBudget } from '../../../agent/yeaft/sub-agent/execution-control.js';

function record(budget = {}) {
  return { id: 'execution-test', name: 'test', mission: 'Find evidence', status: 'created',
    messages: [], diagnostics: [], usage: { tokens: 0, turns: 0, startedAt: Date.now() },
    budget: resolveSubAgentBudget(budget), abortController: new AbortController() };
}
function readTool(execute = async () => 'unchanged') {
  return defineTool({ name: 'FileRead', aliases: ['Read'], description: 'read',
    parameters: { type: 'object', properties: {} }, isReadOnly: () => true, execute });
}

describe('sub-agent execution control', () => {
  it('fences aliases, discovery and hot-registered tools without mutating the parent', async () => {
    const parent = new ToolRegistry().register(readTool());
    const write = defineTool({ name: 'FileWrite', description: 'write', parameters: {}, execute: async () => 'written' });
    parent.register(write);
    const child = buildChildToolRegistry(parent, { agent: { ...record(), persona: 'explorer' } });
    expect(child.getToolNames()).toEqual(['FileRead']);
    expect(await child.execute('Read', {})).toBe('unchanged');
    child.register(write);
    child.replaceMcpTools({}, () => [defineTool({ ...write, name: 'mcp__write' })]);
    expect(child.has('FileWrite')).toBe(false);
    expect(child.has('mcp__write')).toBe(false);
    await expect(child.execute('FileWrite', {})).rejects.toThrow();
    expect(parent.has('FileWrite')).toBe(true);
  });

  it('does not dispatch any new tool after cancellation', async () => {
    const agent = record();
    agent.abortController.abort('closed');
    let calls = 0;
    const child = new SubAgentToolRegistry({ agent }).register(readTool(async () => { calls++; return 'bad'; }));
    await expect(child.execute('Read', {})).rejects.toThrow('closed');
    expect(calls).toBe(0);
  });
});

describe('child tool reliability in Engine', () => {
  const call = (id, name, input = {}) => ({ type: 'tool_call', id, name, input });
  const counts = (callCount, errorCount, skippedCount) => ({ callCount, errorCount, skippedCount });

  async function run(child, calls, onEvent = () => {}) {
    const workDir = mkdtempSync(join(tmpdir(), 'child-dispatch-gates-'));
    const stats = new ToolUsageStats({ path: join(workDir, 'stats.json') });
    const requests = [];
    const adapter = { async *stream({ messages }) {
      requests.push(structuredClone(messages));
      if (requests.length === 1) {
        yield* calls;
        yield { type: 'stop', stopReason: 'tool_use' };
      } else {
        yield { type: 'text_delta', text: 'Finished.' };
        yield { type: 'stop', stopReason: 'end_turn' };
      }
    } };
    const engine = new Engine({ adapter, trace: new NullTrace(), toolRegistry: child, toolStats: stats,
      config: { model: 'test-model', maxOutputTokens: 1024, projectDocMaxBytes: 0 } });
    const events = [];
    try {
      for await (const event of engine.query({ prompt: 'Inspect the evidence.', workDir, isSubAgent: true,
        vpPersona: { vpId: 'child', subAgent: true } })) {
        events.push(event);
        onEvent(event);
      }
      const outcomes = events.filter(event => event.type === 'tool_exec')
        .map(event => [event.callId, event.toolOutcome, event.isError]);
      expect(requests).toHaveLength(2);
      expect(requests[1].filter(message => message.role === 'tool')
        .map(message => [message.toolCallId, message.isError])).toEqual(outcomes.map(([id, , isError]) => [id, isError]));
      return { outcomes, events, stats: stats.snapshot() };
    } finally {
      await stats.flush();
      rmSync(workDir, { recursive: true, force: true });
    }
  }

  it('skips declared but ungranted tools (including aliases), not unknown or merely inactive tools', async () => {
    const execute = vi.fn();
    const bash = defineTool({ name: 'Bash', aliases: ['ShellAlias'], description: 'shell', parameters: {}, execute });
    const inactive = defineTool({ name: 'mcp__fixture__read', description: 'inactive', parameters: {}, mcpServer: 'fixture', execute });
    const parent = new ToolRegistry().register(bash).register(inactive);
    const child = buildChildToolRegistry(parent, { agent: { ...record(), persona: 'explorer', allowTools: [inactive.name] } });
    const { outcomes, events, stats } = await run(child, [call('blocked', 'Bash', { command: 'echo never' }),
      call('alias', 'ShellAlias'), call('unknown', 'MadeUpTool'), call('inactive', inactive.name)]);
    expect(child.names).toEqual([inactive.name]);
    expect(execute).not.toHaveBeenCalled();
    expect(outcomes).toEqual([['blocked', 'skipped', true], ['alias', 'skipped', true],
      ['unknown', 'failed', true], ['inactive', 'failed', true]]);
    expect(events.filter(event => event.type === 'tool_end' && event.skipped).map(event => event.id)).toEqual(['blocked', 'alias']);
    expect(stats.Bash).toMatchObject(counts(0, 0, 1));
    expect(stats.MadeUpTool).toMatchObject(counts(1, 1, 0));
    expect(stats[inactive.name]).toMatchObject(counts(1, 1, 0));
  });

  it.each([false, true])('counts actual dispatches with a one-tool budget (parallel=%s)', async parallel => {
    const execute = vi.fn(async () => 'read evidence');
    const read = defineTool({ ...readTool(execute), isConcurrencySafe: () => parallel, cacheWithinQuery: true });
    const agent = record({ max_tool_calls: 1 });
    const child = buildChildToolRegistry(new ToolRegistry().register(read), { agent });
    const { outcomes, events, stats } = await run(child, [call('read', 'FileRead', { file_path: 'a.txt' }),
      call('reuse', 'FileRead', { file_path: 'a.txt' }), call('denied', 'FileRead', { file_path: 'b.txt' }),
      call('denied-copy', 'FileRead', { file_path: 'b.txt' })]);
    expect(execute).toHaveBeenCalledExactlyOnceWith({ file_path: 'a.txt' }, expect.any(Object));
    expect(agent.execution).toMatchObject({ toolCalls: 1, completedCalls: 1, failedCalls: 0 });
    expect(outcomes).toEqual([['read', 'succeeded', false], ['reuse', 'reused', false],
      ['denied', 'skipped', true], ['denied-copy', 'skipped', true]]);
    const denyStart = events.findIndex(event => event.type === 'tool_start' && event.id === 'denied');
    const readEnd = events.findIndex(event => event.type === 'tool_end' && event.id === 'read');
    expect(denyStart < readEnd).toBe(parallel);
    expect(events.findLast(event => event.type === 'query_progress')).toMatchObject({ toolExecutions: 1, failedCalls: 0, reusedCalls: 1 });
    expect(stats.FileRead).toMatchObject(counts(1, 0, 2));
  });

  it('does not dispatch after finalization is requested at tool_start', async () => {
    const execute = vi.fn();
    const agent = record();
    const child = buildChildToolRegistry(new ToolRegistry().register(readTool(execute)), { agent });
    const { outcomes, events, stats } = await run(child, [call('wrap', 'FileRead')], event => {
      if (event.type === 'tool_start') agent.finalizationRequested = true;
    });
    expect(execute).not.toHaveBeenCalled();
    expect(outcomes).toEqual([['wrap', 'skipped', true]]);
    expect(events.findLast(event => event.type === 'query_progress')).toMatchObject({ toolExecutions: 0, failedCalls: 0, stagnantBatches: 1 });
    expect(stats.FileRead).toMatchObject(counts(0, 0, 1));
  });

  it('classifies a grant revoked at tool_start as a denial without executing the tool', async () => {
    const execute = vi.fn();
    const bash = defineTool({ name: 'Bash', description: 'shell', parameters: {}, execute });
    const agent = { ...record(), persona: 'explorer', allowTools: [bash.name] };
    const child = buildChildToolRegistry(new ToolRegistry().register(bash), { agent });
    const { outcomes, events, stats } = await run(child, [call('revoked', 'Bash', { command: 'echo never' })], event => {
      if (event.type !== 'tool_start') return;
      agent.allowTools = [];
      agent.refreshToolPolicy();
    });
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool_start', id: 'revoked' }));
    expect(execute).not.toHaveBeenCalled();
    expect(outcomes).toEqual([['revoked', 'skipped', true]]);
    expect(stats.Bash).toMatchObject(counts(0, 0, 1));
  });

  it('keeps malformed input, upstream errors with denial-like prose, and timeouts as failures', async () => {
    const execute = vi.fn(async ({ file_path }) => {
      if (!file_path) return { error: 'file_path required', code: 'invalid_arguments', errorEffect: 'none' };
      if (file_path === 'upstream') throw new Error('Parent requested finalization; no further child tools may execute');
      return new Promise(() => {});
    });
    const read = defineTool({ ...readTool(execute), errorOutput: 'json-error-envelope', timeoutMs: 5 });
    const agent = record();
    const child = buildChildToolRegistry(new ToolRegistry().register(read), { agent });
    const { outcomes, stats } = await run(child, [call('invalid', 'FileRead'),
      call('upstream', 'FileRead', { file_path: 'upstream' }), call('timeout', 'FileRead', { file_path: 'timeout' })]);
    expect(execute).toHaveBeenCalledTimes(3);
    expect(agent.execution).toMatchObject({ toolCalls: 3, completedCalls: 3, failedCalls: 3 });
    expect(outcomes).toEqual([['invalid', 'failed', true], ['upstream', 'failed', true], ['timeout', 'failed', true]]);
    expect(stats.FileRead).toMatchObject({ ...counts(3, 3, 0), recent: { errorReasons: { timeout: 1 } } });
  });
});
