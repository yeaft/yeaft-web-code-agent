import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createFullRegistry } from '../../../../agent/yeaft/tools/index.js';
import { Engine } from '../../../../agent/yeaft/engine.js';
import { NullTrace } from '../../../../agent/yeaft/debug-trace.js';
import { projectResponsesTools, decodeResponsesInput } from '../../../../agent/yeaft/llm/responses-tool-schema.js';

const edit = { op: 'FileEdit', file_path: 'a.txt', old_string: 'one', new_string: 'two' };
const check = { op: 'Bash', command: `node -p "require('fs').readFileSync('a.txt','utf8')"` };
const read = { op: 'FileRead', file_path: 'a.txt' };
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
let root;
let registry;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'yeaft-program-'));
  writeFileSync(join(root, 'a.txt'), 'one\nsecret-line');
  vi.stubEnv('YEAFT_EXPERIMENTAL_CODE_MODE', '1');
  registry = createFullRegistry();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { force: true, recursive: true });
});

async function run(steps, { plugins, signal, ...params } = {}) {
  const requests = [];
  const adapter = { async *stream(request) {
    requests.push(request);
    if (requests.length === 1) {
      yield { type: 'tool_call', id: 'program', name: 'CodeMode', input: { steps } };
      yield { type: 'stop', stopReason: 'tool_use' };
    } else {
      yield { type: 'text_delta', text: 'Done' };
      yield { type: 'stop', stopReason: 'end_turn' };
    }
  } };
  const engine = new Engine({ adapter, toolRegistry: registry, trace: new NullTrace(),
    config: { model: 'gpt-4.1', plugins }, yeaftDir: root });
  const events = [];
  for await (const event of engine.query({ prompt: 'Run the plan', workDir: root, signal, ...params })) events.push(event);
  expect(events.filter(e => e.type === 'error')).toEqual([]);
  return { requests, end: events.find(e => e.type === 'tool_end'), events };
}

describe('opt-in bounded Code Mode', () => {
  it('is absent by default and cannot run in children or through a bare registry', async () => {
    vi.stubEnv('YEAFT_EXPERIMENTAL_CODE_MODE', undefined);
    expect(createFullRegistry().has('CodeMode')).toBe(false);
    await expect(registry.execute('CodeMode', { steps: [edit, check] })).rejects.toThrow('unavailable');
    const { end, requests } = await run([edit, check], { isSubAgent: true });
    expect(requests[0].tools.map(t => t.name)).not.toContain('CodeMode');
    expect(end.isError).toBe(true);
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toMatch(/^one/);
  });

  it('excludes automatic and scheduled triggers from both exposure and execution', async () => {
    const spy = vi.spyOn(registry, 'execute');
    for (const options of [{ taskId: 'task_opaque' }, { cliTaskRecovery: true },
      { inboundEnvelope: { msg: { meta: { injectedBy: 'task_result' } } } },
      { inboundEnvelope: { msg: { meta: { scheduledTask: true } } } }]) {
      const { end, requests } = await run([edit, check], options);
      expect(requests[0].tools.map(t => t.name)).not.toContain('CodeMode');
      expect(end.isError).toBe(true);
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it('does not classify a rejected edit as an uncertain side effect', async () => {
    const { end } = await run([{ ...edit, old_string: 'not present' }, check]);
    expect(JSON.parse(end.output)).toMatchObject({ errorEffect: 'none', results: [{ op: 'FileEdit', ok: false }] });
  });

  it('runs dependent operations in one model round, paired once on replay', async () => {
    const { end, requests } = await run([edit, check]);
    expect(end.isError, end.output).toBe(false);
    expect(JSON.parse(end.output).results[1].output).toContain('two');
    expect(requests).toHaveLength(2);
    expect(requests[1].messages.filter(m => m.role === 'tool')).toMatchObject([{ toolCallId: 'program' }]);
    expect(requests[1].messages.find(m => m.toolCalls)?.toolCalls).toMatchObject([{ name: 'CodeMode', id: 'program' }]);
  });

  it('returns native images, not base64 text, and never invokes ViewImage after a failed command', async () => {
    const view = { op: 'ViewImage', file_path: 'out.png' };
    const spy = vi.spyOn(registry, 'execute');
    const failure = await run([{ ...check, command: 'node -e "process.exit(3)"' }, view]);
    expect(failure.end.isError).toBe(true);
    expect(spy.mock.calls.map(([name]) => name)).toEqual(['CodeMode', 'Bash']);
    const { end, requests } = await run([{ op: 'Bash', command: `node -e "require('fs').writeFileSync('out.png',Buffer.from('${png}','base64'))"` }, view]);
    expect(end.isError, end.output).toBe(false);
    expect(end.output).not.toContain(png);
    expect(requests[1].messages.find(m => m.role === 'tool').content).toContainEqual(expect.objectContaining({ type: 'image' }));
  }, 15000);

  it('validates every capability and instruction before committing any changes', async () => {
    const spy = vi.spyOn(registry, 'execute');
    for (const [steps, opts] of [
      [[edit, check], { plugins: { tools: ['CodeMode', 'FileEdit'] } }],
      [[edit, { ...check, background: true }]], [[edit, { op: 'JsRepl' }]],
      [[edit, { ...check, command: 'a'.repeat(65537) }]], [Array(7).fill(read)],
    ]) {
      expect((await run(steps, opts)).end.isError).toBe(true);
    }
    expect(spy.mock.calls.every(([name]) => name === 'CodeMode')).toBe(true);
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toMatch(/^one/);
  });

  it('keeps strict union branches, filters literal text, and bounds output', async () => {
    const schema = registry.getToolDefs().find(t => t.name === 'CodeMode');
    const { codecs, tools } = projectResponsesTools([{ type: 'function', ...schema }]);
    expect(tools[0].parameters.properties.steps.items.anyOf).toHaveLength(5);
    const { steps } = decodeResponsesInput({ steps: [{ ...read, contains: 'one' }, { ...read, contains: null }] }, codecs.get('CodeMode'));
    writeFileSync(join(root, 'a.txt'), `one\nsecret-line${'x'.repeat(6000)}`);
    const { end } = await run(steps);
    const { results } = JSON.parse(end.output);
    expect(results[0].output).toContain('one');
    expect(results[0].output).not.toContain('secret-line');
    expect(results[1].output).toContain('[...truncated...]');
  });

  it('honors cancellation between steps and leaves the completed edit visible', async () => {
    const controller = new AbortController();
    const execute = registry.execute.bind(registry);
    const spy = vi.spyOn(registry, 'execute').mockImplementation(async (...args) => {
      const output = await execute(...args);
      if (args[0] === 'FileEdit') controller.abort();
      return output;
    });
    const { end } = await run([edit, check], { signal: controller.signal });
    expect(end.isError).toBe(true);
    expect(JSON.parse(end.output).results).toMatchObject([{ op: 'FileEdit', ok: true }]);
    expect(spy.mock.calls.map(([name]) => name)).not.toContain('Bash');
  });
});
