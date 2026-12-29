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

async function run(steps, { plugins, signal, more = [], taskManager, coordinator, onEvent, ...params } = {}) {
  const requests = [];
  const adapter = { async *stream(request) {
    requests.push(request);
    const program = [steps, ...more][requests.length - 1];
    if (program) {
      const call = Array.isArray(program) ? { name: 'CodeMode', input: { steps: program } } : program;
      yield { type: 'tool_call', id: requests.length === 1 ? 'program' : 'program' + requests.length, ...call };
      yield { type: 'stop', stopReason: 'tool_use' };
    } else {
      yield { type: 'text_delta', text: 'Done' };
      yield { type: 'stop', stopReason: 'end_turn' };
    }
  } };
  const engine = new Engine({ adapter, toolRegistry: registry, trace: new NullTrace(),
    config: { model: 'gpt-4.1', plugins }, yeaftDir: root, taskManager });
  if (coordinator) engine.setAsyncTaskCoordinator(coordinator);
  const events = [];
  for await (const event of engine.query({ prompt: 'Run the plan', workDir: root, signal, ...params })) {
    events.push(event);
    onEvent?.(event, engine);
  }
  expect(events.filter(e => e.type === 'error')).toEqual([]);
  return { requests, end: events.find(e => e.type === 'tool_end'), events };
}

it('passes a failed ten-edit draft only within its Engine query; a later automatic query cannot replay it', async () => {
  const path = join(root, 'a.txt');
  const original = '01234567899';
  writeFileSync(path, original);
  const edits = Array.from({ length: 10 }, (_, n) => ({ old_string: String(n), new_string: String.fromCharCode(65 + n) }));
  let draft, batch = 0;
  const adapter = { async *stream(request) {
    batch++;
    if (batch === 2) draft = JSON.parse(request.messages.find(m => m.role === 'tool').content).draft_id;
    if ([1, 2, 4].includes(batch)) {
      const args = batch === 1 ? { edits } : { draft_id: draft, edits: [{ index: 9, old_string: '99', new_string: 'J' }] };
      yield { type: 'tool_call', id: `edit-${batch}`, name: 'FileEdit', input: { file_path: 'a.txt', ...args } };
      yield { type: 'stop', stopReason: 'tool_use' };
    } else {
      yield { type: 'text_delta', text: 'Done' };
      yield { type: 'stop', stopReason: 'end_turn' };
    }
  } };
  const engine = new Engine({ adapter, toolRegistry: registry, trace: new NullTrace(),
    config: { model: 'gpt-4.1' }, yeaftDir: root });
  const results = [];
  for (const cliTaskRecovery of [false, true]) {
    for await (const event of engine.query({ prompt: 'Edit', workDir: root, cliTaskRecovery })) {
      if (event.type === 'tool_end') results.push(JSON.parse(event.output));
    }
    expect(readFileSync(path, 'utf8')).toBe(cliTaskRecovery ? original : 'ABCDEFGHIJ');
    writeFileSync(path, original);
  }
  expect(results[0].draft_id).toBeTruthy();
  expect(results[1].success).toBe(true);
  expect(results[2].error).toMatch(/unavailable/);
});

describe('opt-in bounded Code Mode', () => {
  it('reuses an explicitly saved failing check with a literal change and journals only expanded Bash calls', async () => {
    const spy = vi.spyOn(registry, 'execute');
    const command = 'node -e "process.exit(3)"';
    const save = { op: 'Bash', command, save_as: 'build' };
    const fix = { op: 'Bash', use_script: 'build', old_string: 'exit(3)', new_string: 'exit(0)' };
    const { events } = await run([save], { more: [[fix], [save], [{ ...fix, old_string: 'e' }]] });
    const ends = events.filter(e => e.type === 'tool_end');
    expect(ends.map(e => e.isError)).toEqual([true, false, true, true]);
    expect(JSON.parse(ends[0].output).results[0].saved).toBe('build');
    expect(spy.mock.calls.filter(([name]) => name === 'Bash').map(([, args]) => args)).toEqual([
      { command }, { command: command.replace('3', '0') },
    ]);
    expect((await run([edit, fix])).end.output).toContain('Unknown script');
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toMatch(/^one/);
  }, 15000);

  it('starts expanded scripts without blocking, binds completion to the parent, and consumes it once', async () => {
    const taskManager = { startShellTask: vi.fn(() => ({ id: 'task_check', status: 'running' })) };
    const coordinator = { onRegister: vi.fn(), onConsumed: vi.fn() };
    const background = { op: 'Bash', use_script: 'check', background: true, old_string: 'small', new_string: 'large' };
    const list = { name: 'ListDir', input: { path: '.' } };
    const { events, requests } = await run([{ op: 'Bash', command: 'echo small', save_as: 'check' }], {
      taskManager, coordinator, sessionId: 'session-a', more: [[edit, background], list, list],
      onEvent(event, engine) {
        if (event.type === 'tool_end' && event.id === 'program3') writeFileSync(join(root, 'changed.txt'), 'changed');
        if (event.type !== 'async_task_wait_start') return;
        expect(engine.notifyAsyncTaskCompleted('task_check', 'CHECK_FAILED exitCode: 7')).toBe(true);
        expect(engine.notifyAsyncTaskCompleted('task_check', 'DUPLICATE')).toBe(false);
      },
    });
    expect(taskManager.startShellTask).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      sessionId: 'session-a', cwd: root, command: 'echo large', resultDelivery: 'model_reentry',
    }));
    const ends = events.filter(e => e.type === 'tool_end');
    expect(JSON.parse(ends[1].output).results[1]).toMatchObject({ taskId: 'task_check', status: 'started' });
    expect(ends[2].output).toContain('a.txt');
    expect(ends[2].output).not.toContain('changed.txt');
    expect(ends[3].output).toContain('changed.txt');
    expect(events.filter(e => e.type === 'tool_result_update')).toEqual([
      expect.objectContaining({ toolCallId: 'program2', taskId: 'task_check' }),
    ]);
    expect(coordinator.onConsumed).toHaveBeenCalledTimes(1);
    const messages = requests.at(-1).messages.filter(m => String(m.content).includes('CHECK_FAILED'));
    expect(messages).toHaveLength(1);
    expect(messages[0].content).toContain('Async task completion for CodeMode:'); // No durable row in this fixture.
  }, 15000);

  it('fails closed for unverifiable shell rescue without blocking a later human query', async () => {
    const taskManager = { getTask: vi.fn(() => { throw new Error('unreadable store'); }) };
    const inboundEnvelope = { taskId: 'task_check', _taskResultSource: { turnId: 'prior', workDir: root },
      msg: { meta: { injectedBy: 'task_result', taskKind: 'shell', taskId: 'task_check' } } };
    const call = { name: 'Bash', input: { command: 'echo ok' } };
    const opts = { taskManager, sessionId: 'session-a', senderVpId: 'owner' };
    const { end } = await run(call, { ...opts, inboundEnvelope });
    expect(taskManager.getTask).toHaveBeenCalledWith('session-a', 'task_check', 'owner');
    expect(end.output).toContain('Cannot verify the original shell task');
    expect((await run(call, opts)).end.isError).toBe(false);
  }, 15000);

  it('only nudges once at the slow foreground threshold and never silently detaches', async () => {
    const taskManager = { startShellTask: vi.fn() };
    const coordinator = { onRegister: vi.fn() };
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const durations = [14999, 15000, 16000];
    const original = registry.execute.bind(registry);
    vi.spyOn(registry, 'execute').mockImplementation(async (name, input, context) => {
      if (name !== 'Bash') return original(name, input, context);
      now += durations.shift();
      return 'ok';
    });
    const step = { op: 'Bash', command: 'echo ok', save_as: 'job', background: false };
    const repeat = [{ op: 'Bash', use_script: 'job' }];
    const { events } = await run([step], { taskManager, coordinator, more: [repeat, repeat] });
    const hints = events.filter(e => e.type === 'tool_end').map(e => JSON.parse(e.output).results[0].hint);
    expect(hints).toEqual([undefined, expect.stringContaining('background:true'), undefined]);
    expect(taskManager.startShellTask).not.toHaveBeenCalled();
  });

  it('preflights background support, final position and strict flags before any edits', async () => {
    const taskManager = { startShellTask: vi.fn() };
    const coordinator = { onRegister: vi.fn() };
    const bg = { ...check, background: true };
    for (const [steps, opts] of [
      [[edit, bg], { taskManager }], [[edit, bg], { coordinator }],
      [[edit, bg, { op: 'ViewImage', file_path: 'out.png' }], { taskManager, coordinator }],
      [[edit, { ...bg, persistent: true }], { taskManager, coordinator }],
      [[edit, { ...bg, background: 'true' }], { taskManager, coordinator }],
      [[edit, bg], { taskManager, coordinator, plugins: { tools: ['CodeMode', 'FileEdit'] } }],
    ]) expect((await run(steps, opts)).end.isError).toBe(true);
    expect(taskManager.startShellTask).not.toHaveBeenCalled();
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toMatch(/^one/);
  });

  it('rejects unauthorized, ambiguous and malformed script requests before editing', async () => {
    const save = { op: 'Bash', command: 'echo test', save_as: 'example' };
    for (const step of [{ ...save, use_script: 'example' }, { ...save, old_string: 'x' }, { ...save, save_as: '../tmp' }]) {
      expect((await run([edit, step])).end.isError).toBe(true);
    }
    expect((await run([save], { plugins: { tools: ['CodeMode'] } })).end.output).toContain('Bash is unavailable');
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toMatch(/^one/);
  });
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
    const script = { op: 'Bash', use_script: 'build', command: null, save_as: null, old_string: null, new_string: null };
    for (const background of [true, false, null]) {
      expect(decodeResponsesInput({ steps: [{ ...script, background }] }, codecs.get('CodeMode')).steps[0])
        .toEqual({ op: 'Bash', use_script: 'build', ...(background !== null && { background }) });
    }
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
