import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { conversationIndexManifestPath } from '../../../agent/yeaft/conversation/history-index-state.js';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
const execFileAsync = promisify(execFile);
const CLI_PATH = resolve(import.meta.dirname, '../../../agent/yeaft/cli.js');

const tempDirs = [];
const servers = [];

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startMockResponsesServer(buildEvents = null, { holdOpen = false } = {}) {
  const requests = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      let body = null;
      try { body = JSON.parse(raw); } catch { body = raw; }
      requests.push({ method: req.method, url: req.url, body });

      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      const events = buildEvents?.(requests.length) || [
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
      // A completed response is terminal even if the proxy delays EOF.
      if (!holdOpen) res.end();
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
  it('delivers one anonymous turn without installing helpers or warming recall, even with delayed SSE EOF', async () => {
    const root = makeTempDir('yeaft-cli-cold-');
    const work = makeTempDir('yeaft-cli-cold-work-');
    const item = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'Glob',
      arguments: JSON.stringify({ pattern: '*.cjs' }), status: 'completed' };
    const { baseUrl } = await startMockResponsesServer(count => count === 1 ? [
      { type: 'response.completed', response: { id: 'resp_glob', status: 'completed', output: [item] } },
    ] : null, { holdOpen: true });
    writeTestConfig(root, baseUrl);
    const probe = join(work, 'probe.cjs');
    writeFileSync(probe, `
      const fetch = global.fetch;
      global.fetch = (url, opts) => {
        if (String(url).startsWith('http://127.0.0.1:')) return fetch(url, opts);
        console.error('unexpected network fetch');
        throw new Error('offline');
      };`);
    const env = { ...cliEnv(root), PATH: work, YEAFT_CLI_TIMING: '1' };
    delete env.YEAFT_SKIP_MANAGED_CLI_INSTALLS;
    const { stdout, stderr } = await execFileAsync(process.execPath, ['--require', probe, CLI_PATH,
      '--output-format', 'stream-json', '--skip-mcp', '--skip-skills', '--cwd', work, 'Explain zebrafish habitat sentinel'], {
      env, timeout: 20_000,
    });
    const frames = stdout.trim().split('\n').map(line => JSON.parse(line));
    const results = frames.filter(f => f.type === 'result');
    expect(results).toEqual([expect.objectContaining({ result: 'OK', is_error: false })]);
    expect(frames.at(-1)).toEqual(results[0]);
    expect(existsSync(conversationIndexManifestPath(root, results[0].session_id))).toBe(false);
    expect(stderr).not.toContain('unexpected network fetch');
    expect(frames.find(f => f.type === 'tool' && f.subtype === 'result')).toMatchObject({
      is_error: false, content: expect.stringContaining('probe.cjs'),
    });
    const folder = join(root, 'perf-traces');
    const traces = readdirSync(folder).flatMap(name => readFileSync(join(folder, name), 'utf8').trim().split('\n').map(JSON.parse));
    expect(traces.map(row => row.phase)).toEqual(expect.arrayContaining([
      'cli.ready', 'tool.complete', 'llm.dispatch', 'llm.first_text', 'llm.request_complete', 'cli.result', 'cli.shutdown', 'cli.exit',
    ]));
    expect(JSON.stringify(traces)).not.toMatch(/sentinel|test-key/);
  }, 25_000);

  it.each([false, true])('delivers a finite Bash exit in stream-json, but not a persistent exit (persistent=%s)', async (persistent) => {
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
    const item = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'Bash', arguments: JSON.stringify(input), status: 'completed' };
    const { baseUrl, requests } = await startMockResponsesServer(count => count === 1 ? [
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id: 'resp_1', status: 'completed', output: [item] } },
    ] : [
      { type: 'response.output_text.delta', delta: count === 2 ? 'Started the command.' : 'The command succeeded.' },
      { type: 'response.completed', response: { id: `resp_${count}`, status: 'completed' } },
    ]);
    writeTestConfig(yeaftDir, baseUrl);
    const run = execFileAsync(process.execPath, [CLI_PATH, '--output-format', 'stream-json', '--skip-mcp',
      '--skip-skills', '--cwd', workDir, 'Run the background fixture.'], { env: cliEnv(yeaftDir), timeout: 20_000 });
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
    }
    expect(JSON.stringify(requests[1].body.input)).not.toContain('FINISHED SHELL FIXTURE');
  }, 25_000);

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
        'Reply with OK',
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
    expect(turnStartFrame?.model_effort).toBe('xhigh');
    expect(resultFrame?.model_effort).toBe('xhigh');
    expect(resultFrame?.is_error).toBe(false);

    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe('/v1/responses');
    expect(requests[0].body.model).toBe('gpt-6.2-sol');
    expect(requests[0].body.reasoning).toEqual({ effort: 'xhigh' });
  });

});
