import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { createCliTaskRecovery, renderCliTaskRecovery } from '../../../agent/yeaft/cli-task-recovery.js';
const execFileAsync = promisify(execFile);
const CLI_PATH = process.env.YEAFT_TEST_PACKAGED_CLI || resolve(import.meta.dirname, '../../../agent/yeaft/cli.js');

const tempDirs = [];
const servers = [];

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startMockResponsesServer(buildEvents = null) {
  const requests = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', chunk => { raw += chunk; });
    req.on('end', async () => {
      let body = null;
      try { body = JSON.parse(raw); } catch { body = raw; }
      requests.push({ method: req.method, url: req.url, body });

      const scripted = await buildEvents?.(requests.length);
      if (scripted?.error) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: scripted.error } }));
        return;
      }
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      const events = scripted || [
        { type: 'response.created', response: { id: 'resp_test_1', status: 'in_progress' } },
        { type: 'response.output_text.delta', delta: 'OK' },
        {
          type: 'response.completed',
          response: {
            id: 'resp_test_1',
            status: 'completed',
            usage: { input_tokens: 12, output_tokens: 2, total_tokens: 14 },
          },
        },
      ];
      for (const evt of events) {
        res.write(`event: ${evt.type}\ndata: ${JSON.stringify(evt)}\n\n`);
      }
      res.end();
    });
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', resolveListen);
  });
  servers.push(server);
  const { port } = server.address();
  return { baseUrl: `http://127.0.0.1:${port}/v1`, requests };
}

function writeFreshModelsDevCache(yeaftDir) {
  writeFileSync(join(yeaftDir, 'models_dev_cache.json'), '{}', 'utf8');
}

function writeTestConfig(yeaftDir, baseUrl, extra = {}) {
  writeFreshModelsDevCache(yeaftDir);
  writeFileSync(
    join(yeaftDir, 'config.json'),
    JSON.stringify({
      providers: [
        {
          name: 'copilot',
          protocol: 'openai-responses',
          baseUrl,
          apiKey: 'test-key',
          models: ['gpt-6.2-sol'],
        },
      ],
      primaryModel: 'copilot/gpt-6.2-sol',
      fastModel: 'copilot/gpt-6.2-sol',
      language: 'en',
      ...extra,
    }, null, 2),
    'utf8',
  );
}

function cliEnv(yeaftDir) {
  return {
    ...process.env,
    YEAFT_DIR: yeaftDir,
    YEAFT_SKIP_MANAGED_CLI_INSTALLS: 'true',
  };
}

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise(done => server.close(() => done()));
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  }
});

describe('CLI and loadConfig modelEffort propagation', () => {
  it('keeps bounded write receipts across verification reads and fences recovery by source turn', async () => {
    const recovery = createCliTaskRecovery({ loadTaskResult: (_snapshot, id) => ({
      id, status: 'succeeded', source: { turnId: 'owner' }, result: { exitCode: 0 },
      log: { preview: 'EARLIER_TASK_UPDATE Bearer test-update-secret' },
    }) });
    const engine = { async *query() {
      yield { type: 'turn_start', turnId: 'owner' };
      yield { type: 'tool_end', name: 'FileEdit', output: JSON.stringify({ success: true, path: 'changed.js', message: 'private text' }) };
      yield { type: 'tool_end', name: 'ApplyPatch', isError: true, output: JSON.stringify({ results: [
        { file: 'committed.js', success: true }, { file: 'rejected.js', success: false },
      ] }) };
      yield { type: 'tool_end', name: 'CodeMode', isError: true, output: JSON.stringify({ results: [
        { op: 'FileEdit', ok: true, output: JSON.stringify({ success: true, path: 'folded.js', message: 'private text' }) },
        { op: 'FileRead', ok: true, output: 'private contents' },
      ] }) };
      yield { type: 'tool_result_update', taskId: 'earlier', content: 'private raw tool-update payload' };
      for (let i = 0; i < 10; i++) yield { type: 'tool_end', name: 'FileRead', output: 'private contents' };
      yield { type: 'error', error: new Error('injected') };
    } };
    let pending;
    for await (const event of recovery.query(engine, { prompt: 'source' })) {
      if (event.type !== 'turn_start') continue;
      const snapshot = recovery.forEngine(engine);
      expect(await renderCliTaskRecovery(snapshot, { source: { turnId: 'other' } })).toBeNull();
      pending = renderCliTaskRecovery(snapshot, { source: { turnId: 'owner' } });
    }
    const prompt = await pending;
    expect(prompt).toContain('changed.js');
    expect(prompt).toContain('committed.js');
    expect(prompt).toContain('folded.js');
    expect(prompt).toContain('EARLIER_TASK_UPDATE');
    expect(prompt).not.toMatch(/private|rejected|test-update-secret/);
    expect(recovery.forEngine(engine)).toBeUndefined();
  });

  it.each(['Bash', 'persistent', 'CodeMode'])('delivers a finite shell exit in stream-json, but not a persistent exit (%s)', async mode => {
    const persistent = mode === 'persistent';
    const codeMode = mode === 'CodeMode';
    const yeaftDir = makeTempDir('yeaft-cli-shell-');
    const workDir = makeTempDir('yeaft-cli-shell-work-');
    writeFileSync(join(workDir, 'shell-fixture.cjs'), `const fs = require('node:fs');
const timer = setInterval(() => {
  if (!fs.existsSync('release')) return;
  clearInterval(timer);
  console.log('FINISHED SHELL FIXTURE');
}, 20);
setTimeout(() => { clearInterval(timer); }, 8000).unref();`);
    const input = { command: `${process.platform === 'win32' ? '& ' : ''}"${process.execPath}" shell-fixture.cjs`,
      background: true, ...(persistent ? { persistent: true } : {}) };
    const item = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: codeMode ? 'CodeMode' : 'Bash',
      arguments: JSON.stringify(codeMode ? { steps: [{ op: 'Bash', ...input, save_as: 'fixture' }] } : input), status: 'completed' };
    const { baseUrl, requests } = await startMockResponsesServer(count => count === 1 ? [
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id: 'resp_1', status: 'completed', output: [item] } },
    ] : [
      { type: 'response.output_text.delta', delta: count === 2 ? 'Started the command.' : 'The command succeeded.' },
      { type: 'response.completed', response: { id: `resp_${count}`, status: 'completed' } },
    ]);
    writeTestConfig(yeaftDir, baseUrl);
    const run = execFileAsync(process.execPath, [CLI_PATH, '--output-format', 'stream-json', '--skip-mcp',
      '--skip-skills', '--cwd', workDir, 'Run the background fixture.'], {
      env: { ...cliEnv(yeaftDir), YEAFT_EXPERIMENTAL_CODE_MODE: codeMode ? '1' : '0' }, timeout: 20_000,
    });
    let pending = '';
    run.child.stdout.setEncoding('utf8');
    run.child.stdout.on('data', chunk => {
      const lines = (pending + chunk).split('\n');
      pending = lines.pop();
      for (const line of lines) {
        let frame;
        try { frame = JSON.parse(line); } catch { continue; }
        // Release only when parked, or after a detached/old implementation
        // already finished its model turn. No timing assumption about spawn.
        if ((frame.type === 'async_task' && frame.subtype === 'wait_start') || frame.type === 'result') {
          writeFileSync(join(workDir, 'release'), 'yes');
        }
      }
    });
    const { stdout } = await run;
    const frames = stdout.trim().split('\n').map(line => JSON.parse(line));
    expect(frames.filter(f => f.type === 'result')).toEqual([expect.objectContaining({ is_error: false })]);
    expect(frames.find(f => f.type === 'task' && f.subtype === 'started')?.task?.resultDelivery)
      .toBe(persistent ? 'status_only' : 'model_reentry');
    expect(frames.some(f => f.type === 'async_task' && f.subtype === 'wait_start')).toBe(!persistent);
    expect(requests).toHaveLength(persistent ? 2 : 3);
    if (!persistent) {
      expect(frames.filter(f => f.type === 'task' && f.subtype === 'completed')).toHaveLength(1);
      const resultInput = JSON.stringify(requests[2].body.input);
      expect(resultInput).toContain('exitCode: 0');
      expect(resultInput).toContain('FINISHED SHELL FIXTURE');
      if (codeMode) expect(resultInput).toContain('CodeMode (call_1)');
    }
    expect(JSON.stringify(requests[1].body.input)).not.toContain('FINISHED SHELL FIXTURE');
  }, 25_000);

  it.each([false, true])('rescues a Bash result after a provider error without replaying work (formal=%s)', async (formal) => {
    const yeaftDir = makeTempDir('yeaft-cli-rescue-');
    const workDir = makeTempDir('yeaft-cli-rescue-work-');
    writeFileSync(join(workDir, 'shell-fixture.cjs'), `const fs = require('node:fs');
if (process.argv[2] === 'write') {
  fs.appendFileSync('effect', 'written once\\n');
  console.log('COMPLETED_WRITE_PROOF');
  console.log('Bearer test-tool-secret');
} else {
  const timer = setInterval(() => {
    if (!fs.existsSync('release')) return;
    clearInterval(timer);
    console.error('OUTSIDE_TAIL_PROOF ' + 'x'.repeat(5000));
    console.error('BACKGROUND_FAILURE_PROOF Bearer test-log-secret');
    process.exitCode = 1;
  }, 20);
  setTimeout(() => { clearInterval(timer); }, 8000).unref();
}`);
    const call = (mode, background) => ({
      type: 'function_call', id: `fc_${mode}`, call_id: `call_${mode}`, name: 'Bash', status: 'completed',
      arguments: JSON.stringify({ command: `${process.platform === 'win32' ? '& ' : ''}"${process.execPath}" shell-fixture.cjs ${mode}`, background }),
    });
    const { baseUrl, requests } = await startMockResponsesServer(count => {
      if (count === 3) return { error: 'INJECTED_PROVIDER_FAILURE Bearer test-provider-secret' };
      if (count > 3) return null;
      const item = count === 1 ? call('write', false) : call('deferred', true);
      return [
        { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response: { id: `resp_${count}`, status: 'completed', output: [item] } },
      ];
    });
    writeTestConfig(yeaftDir, baseUrl);
    const prompt = 'ORIGINAL_TASK_PROOF: write the marker once, then report on the background operation.';
    const nextPrompt = 'UNRELATED_TURN_PROOF: say OK.';
    const run = execFileAsync(process.execPath, [CLI_PATH, '--output-format', 'stream-json', '--input-format', 'stream-json',
      '--skip-mcp', '--skip-skills', '--cwd', workDir], { env: cliEnv(yeaftDir), timeout: 20_000 });
    const send = message => run.child.stdin.write(`${JSON.stringify({ type: 'user', ...message })}\n`);
    send({ prompt, ...(formal ? { roster: ['operator', 'reviewer'], defaultVpId: 'operator', targetVpId: 'operator' } : {}) });
    let pending = '';
    let resultsSeen = 0;
    run.child.stdout.setEncoding('utf8');
    run.child.stdout.on('data', chunk => {
      const lines = (pending + chunk).split('\n');
      pending = lines.pop();
      for (const line of lines) {
        let frame;
        try { frame = JSON.parse(line); } catch { continue; }
        if (frame.type !== 'result') continue;
        resultsSeen += 1;
        if (resultsSeen === 1) send({ prompt: nextPrompt, ...(formal ? { targetVpId: 'reviewer' } : {}) });
        if (resultsSeen === 2) {
          writeFileSync(join(workDir, 'release'), 'yes');
          run.child.stdin.end();
        }
      }
    });
    const failure = await run.catch(error => error);
    expect(failure.code).toBe(1);
    expect(failure.stdout, failure.stderr).not.toBe('');
    const frames = failure.stdout.trim().split('\n').map(line => JSON.parse(line));
    expect(frames.filter(f => f.type === 'result')).toEqual([
      expect.objectContaining({ is_error: true, error: expect.stringContaining('INJECTED_PROVIDER_FAILURE') }),
      expect.objectContaining({ is_error: false, ...(formal ? { dispatched_vp_ids: ['reviewer'] } : {}) }),
      expect.objectContaining({ is_error: false, ...(formal ? { dispatched_vp_ids: ['operator'] } : {}) }),
    ]);
    expect(requests).toHaveLength(5);
    const normalInput = JSON.stringify(requests[3].body.input);
    expect(normalInput).toContain(nextPrompt);
    expect(normalInput).toContain(prompt);
    expect(normalInput).not.toContain('Source query failure:');
    const recoveryRequest = requests[4].body;
    const rescueInput = JSON.stringify(recoveryRequest.input);
    expect(rescueInput).toContain(prompt);
    expect(rescueInput).toContain('COMPLETED_WRITE_PROOF');
    expect(rescueInput).toContain('exitCode: 1');
    expect(rescueInput).toContain('BACKGROUND_FAILURE_PROOF');
    expect(rescueInput).toContain('INJECTED_PROVIDER_FAILURE');
    expect(rescueInput).not.toMatch(/test-(?:tool|log|provider)-secret|OUTSIDE_TAIL_PROOF|UNRELATED_TURN_PROOF/);
    expect(recoveryRequest).not.toHaveProperty('previous_response_id');
    expect(recoveryRequest.input.some(item => item.type?.startsWith('function_call'))).toBe(false);
    expect(frames.filter(f => f.type === 'task' && f.subtype === 'completed')).toHaveLength(1);
    expect(frames.filter(f => f.type === 'tool' && f.subtype === 'start')).toHaveLength(2);
    const tools = frames.filter(f => f.type === 'tool' && f.subtype === 'result');
    expect(tools).toHaveLength(2);
    for (const tool of tools) expect(tool.duration_ms).toBeGreaterThanOrEqual(0);
    expect(readFileSync(join(workDir, 'effect'), 'utf8')).toBe('written once\n');
  }, 25_000);

  it.each([false, true])('serializes sibling rescues and prevents direct and folded mutation replay (formal=%s)', async (formal) => {
    const yeaftDir = makeTempDir('yeaft-cli-sibling-rescue-');
    const workDir = makeTempDir('yeaft-cli-sibling-work-');
    writeFileSync(join(workDir, 'stage.txt'), 'before\n');
    writeFileSync(join(workDir, 'shell-fixture.cjs'), `const fs = require('node:fs');
const mode = process.argv[2];
if (mode === 'source' || mode === 'recovery') {
  fs.appendFileSync('effect', mode + '\\n');
  console.log(mode === 'source' ? 'SOURCE_EFFECT_PROOF' : 'RECOVERY_EFFECT_PROOF');
  if (mode === 'recovery') process.exitCode = 7;
} else {
  const timer = setInterval(() => {
    if (!fs.existsSync('release-' + mode)) return;
    clearInterval(timer);
    console.log('TASK_RESULT_' + mode);
  }, 20);
  setTimeout(() => { clearInterval(timer); }, 8000).unref();
}`);
    const command = mode => `${process.platform === 'win32' ? '& ' : ''}"${process.execPath}" shell-fixture.cjs ${mode}`;
    const call = (name, id, args) => ({
      type: 'function_call', id: `fc_${id}`, call_id: `call_${id}`, name, status: 'completed', arguments: JSON.stringify(args),
    });
    const bash = (id, mode, background) => call('Bash', id, { command: command(mode), background });
    const code = (id, old_string, new_string, mode) => call('CodeMode', id, { steps: [
      { op: 'FileEdit', file_path: 'stage.txt', old_string, new_string },
      { op: 'Bash', command: command(mode) },
    ] });
    const output = (count, items) => [
      ...items.map((item, output_index) => ({ type: 'response.output_item.done', output_index, item })),
      { type: 'response.completed', response: { id: `resp_${count}`, status: 'completed', output: items } },
    ];
    const { promise: secondCompleted, resolve: markSecondCompleted } = Promise.withResolvers();
    const { baseUrl, requests } = await startMockResponsesServer(async count => {
      if (count === 1) return output(count, [code('source', 'before', 'after', 'source'),
        call('CodeMode', 'a', { steps: [{ op: 'Bash', command: command('A'), save_as: 'first', background: true }] }),
        bash('b', 'B', true),
        call('Bash', 'not_started', { command: command('recovery'), background: false, persistent: true })]);
      if (count === 2) return { error: 'SOURCE_FAILED' };
      if (count === 3) {
        // B becomes eligible for rescue while A's first model request is still in flight.
        writeFileSync(join(workDir, 'release-B'), 'yes');
        await secondCompleted;
        return output(count, [bash('source_replay', 'source', false), bash('task_replay', 'A', false), bash('first', 'recovery', false)]);
      }
      if (count === 5) return output(count, [bash('recovery_replay', 'recovery', false), code('second', 'after', 'wrong', 'source')]);
      return null;
    });
    writeTestConfig(yeaftDir, baseUrl);
    const run = execFileAsync(process.execPath, [CLI_PATH, '--output-format', 'stream-json', '--input-format', 'stream-json',
      '--skip-mcp', '--skip-skills', '--cwd', workDir], {
      env: { ...cliEnv(yeaftDir), YEAFT_EXPERIMENTAL_CODE_MODE: '1' }, timeout: 20_000,
    });
    run.child.stdin.end(`${JSON.stringify({ type: 'user', prompt: 'Make each authorized change once and report both results.',
      ...(formal ? { roster: ['operator', 'reviewer'], defaultVpId: 'operator', targetVpId: 'operator' } : {}),
    })}\n`);
    let pending = '';
    let completions = 0;
    run.child.once('exit', markSecondCompleted);
    run.child.stdout.setEncoding('utf8');
    run.child.stdout.on('data', chunk => {
      const lines = (pending + chunk).split('\n');
      pending = lines.pop();
      for (const line of lines) {
        let frame;
        try { frame = JSON.parse(line); } catch { continue; }
        if (frame.type === 'result' && frame.is_error) writeFileSync(join(workDir, 'release-A'), 'yes');
        if (frame.type === 'task' && frame.subtype === 'completed' && ++completions === 2) markSecondCompleted();
      }
    });
    const failure = await run.catch(error => error);
    expect(failure.code, failure.stderr).toBe(1);
    const frames = failure.stdout.trim().split('\n').map(line => JSON.parse(line));
    expect(frames.filter(f => f.type === 'result').map(f => f.is_error)).toEqual([true, false, false]);
    expect(completions).toBe(2);
    expect(requests).toHaveLength(6);
    const first = JSON.stringify(requests[2].body.input);
    expect(first).toContain('TASK_RESULT_A');
    expect(first).not.toContain('TASK_RESULT_B');
    const second = JSON.stringify(requests[4].body.input);
    for (const expected of ['TASK_RESULT_A', 'TASK_RESULT_B', 'RECOVERY_EFFECT_PROOF', 'stage.txt']) {
      expect(second).toContain(expected);
    }
    const final = JSON.stringify(requests[5].body.input);
    expect(final).toContain('was not dispatched again');
    expect(requests[0].body.tools.some(tool => tool.name === 'CodeMode')).toBe(true);
    expect(requests.slice(2).every(r => !r.body.tools.some(tool => tool.name === 'CodeMode'))).toBe(true);
    expect(final).toContain('not active for this request');
    expect(JSON.stringify(requests[3].body.input).match(/was not dispatched again/g)).toHaveLength(2);
    expect(readFileSync(join(workDir, 'effect'), 'utf8')).toBe('source\nrecovery\n');
    expect(readFileSync(join(workDir, 'stage.txt'), 'utf8')).toBe('after\n');
  }, 25_000);

  it.each(['en', 'zh-CN'])('sends dependency constraints in the software scene (%s)', async language => {
    const yeaftDir = makeTempDir('yeaft-cli-imports-');
    const workDir = makeTempDir('yeaft-cli-work-');
    const { baseUrl, requests } = await startMockResponsesServer();
    writeTestConfig(yeaftDir, baseUrl, { language });
    await execFileAsync(process.execPath, [CLI_PATH, '--output-format', 'stream-json', '--scene', 'software',
      '--skip-mcp', '--skip-skills', '--cwd', workDir, 'Review this code.'], {
      env: cliEnv(yeaftDir), timeout: 15_000,
    });
    expect(requests).toHaveLength(1);
    const instructions = requests[0].body.input.find(item => item.role === 'developer').content[0].text;
    expect(instructions).toContain(language === 'en' ? 'standard library' : '标准库');
    expect(instructions).toContain(language === 'en' ? 'original imports' : '原有导入');
  }, 20_000);

  it('propagates --effort xhigh through stream-json init frame and Responses wire payload', async () => {
    const yeaftDir = makeTempDir('yeaft-cli-stream-');
    const workDir = makeTempDir('yeaft-cli-work-');
    const { baseUrl, requests } = await startMockResponsesServer();
    writeTestConfig(yeaftDir, baseUrl);

    const { stdout } = await execFileAsync(
      process.execPath,
      [
        CLI_PATH,
        '--output-format', 'stream-json',
        '--skip-mcp',
        '--skip-skills',
        '--model', 'copilot/gpt-6.2-sol',
        '--effort', 'xhigh',
        '--cwd', workDir,
        'Reply with OK about src/retention-policy.js',
      ],
      {
        env: cliEnv(yeaftDir),
        timeout: 30_000,
      },
    );

    const frames = stdout
      .trim()
      .split('\n')
      .map(line => JSON.parse(line));
    const initFrame = frames.find(f => f.type === 'system' && f.subtype === 'init');
    const turnStartFrame = frames.find(f => f.type === 'turn' && f.subtype === 'start');
    const resultFrame = frames.find(f => f.type === 'result');

    expect(initFrame?.model_effort).toBe('xhigh');
    for (const phase of ['bootstrap', 'args', 'catalog', 'config', 'tools', 'session']) {
      expect(initFrame.startup_ms[phase]).toBeGreaterThanOrEqual(0);
    }
    expect(turnStartFrame?.model_effort).toBe('xhigh');
    expect(resultFrame?.model_effort).toBe('xhigh');
    expect(existsSync(join(yeaftDir, 'conversation-index', 'databases'))).toBe(false);
    expect(resultFrame?.is_error).toBe(false);

    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe('/v1/responses');
    expect(requests[0].body.model).toBe('gpt-6.2-sol');
    expect(requests[0].body.reasoning).toEqual({ effort: 'xhigh' });
  });

});
