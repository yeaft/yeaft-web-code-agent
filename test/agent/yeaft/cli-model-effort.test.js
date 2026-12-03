import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../../../agent/yeaft/config.js';

const execFileAsync = promisify(execFile);
const CLI_PATH = resolve(import.meta.dirname, '../../../agent/yeaft/cli.js');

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

  it('preserves modelEffort from config.json and overrides in loadConfig()', () => {
    const dir = makeTempDir('yeaft-cfg-effort-');
    writeTestConfig(dir, 'http://127.0.0.1:1/v1', { modelEffort: 'xhigh' });

    expect(loadConfig({ dir }).modelEffort).toBe('xhigh');
    expect(loadConfig({ dir, modelEffort: 'max' }).modelEffort).toBe('max');
    expect(loadConfig({ dir, modelEffort: 'high' }).modelEffort).toBe('high');
    expect(loadConfig({ dir, modelEffort: null }).modelEffort).toBeNull();
    expect(loadConfig({ dir, modelEffort: 'bogus' }).modelEffort).toBeNull();
  });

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

  it('honors modelEffort from config.json in stream-json mode without --effort flag', async () => {
    const yeaftDir = makeTempDir('yeaft-cli-cfg-stream-');
    const workDir = makeTempDir('yeaft-cli-cfg-work-');
    const { baseUrl, requests } = await startMockResponsesServer();
    writeTestConfig(yeaftDir, baseUrl, { modelEffort: 'xhigh' });

    const { stdout } = await execFileAsync(
      process.execPath,
      [
        CLI_PATH,
        '--output-format', 'stream-json',
        '--skip-mcp',
        '--skip-skills',
        '--cwd', workDir,
        'Reply with OK',
      ],
      {
        env: cliEnv(yeaftDir),
        timeout: 30_000,
      },
    );

    const frames = stdout.trim().split('\n').map(line => JSON.parse(line));
    const initFrame = frames.find(f => f.type === 'system' && f.subtype === 'init');
    expect(initFrame?.model_effort).toBe('xhigh');
    expect(requests).toHaveLength(1);
    expect(requests[0].body.reasoning).toEqual({ effort: 'xhigh' });
  });

  it('propagates --effort xhigh in one-shot text mode', async () => {
    const yeaftDir = makeTempDir('yeaft-cli-once-');
    const workDir = makeTempDir('yeaft-cli-once-work-');
    const { baseUrl, requests } = await startMockResponsesServer();
    writeTestConfig(yeaftDir, baseUrl);

    const { stdout } = await execFileAsync(
      process.execPath,
      [
        CLI_PATH,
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

    expect(stdout).toContain('OK');
    expect(requests).toHaveLength(1);
    expect(requests[0].body.reasoning).toEqual({ effort: 'xhigh' });
  });

  it('preserves modelEffort in legacy fallback (no config.json) and --dry-run', async () => {
    const yeaftDir = makeTempDir('yeaft-cfg-legacy-');
    writeFreshModelsDevCache(yeaftDir);

    expect(loadConfig({ dir: yeaftDir, modelEffort: 'xhigh' }).modelEffort).toBe('xhigh');
    expect(loadConfig({ dir: yeaftDir, modelEffort: null }).modelEffort).toBeNull();

    const { stdout } = await execFileAsync(
      process.execPath,
      [CLI_PATH, '--dry-run', '--effort', 'xhigh', 'hi'],
      {
        env: cliEnv(yeaftDir),
        timeout: 15_000,
      },
    );

    expect(stdout).toContain('Effort:   xhigh');
  });

  it('allows per-turn /max prompt prefix to override config.json default modelEffort', async () => {
    const yeaftDir = makeTempDir('yeaft-cli-prefix-');
    const workDir = makeTempDir('yeaft-cli-prefix-work-');
    const { baseUrl, requests } = await startMockResponsesServer();
    writeTestConfig(yeaftDir, baseUrl, { modelEffort: 'xhigh' });

    await execFileAsync(
      process.execPath,
      [
        CLI_PATH,
        '--skip-mcp',
        '--skip-skills',
        '--cwd', workDir,
        '/max Reply with OK',
      ],
      {
        env: cliEnv(yeaftDir),
        timeout: 30_000,
      },
    );

    await execFileAsync(
      process.execPath,
      [
        CLI_PATH,
        '--output-format', 'stream-json',
        '--skip-mcp',
        '--skip-skills',
        '--cwd', workDir,
        '/max Reply with OK',
      ],
      {
        env: cliEnv(yeaftDir),
        timeout: 30_000,
      },
    );

    expect(requests).toHaveLength(2);
    expect(requests[0].body.reasoning).toEqual({ effort: 'max' });
    expect(requests[1].body.reasoning).toEqual({ effort: 'max' });
  });

  it('keeps explicit --effort flag ahead of per-turn /max prompt prefix', async () => {
    const yeaftDir = makeTempDir('yeaft-cli-flag-prefix-');
    const workDir = makeTempDir('yeaft-cli-flag-prefix-work-');
    const { baseUrl, requests } = await startMockResponsesServer();
    writeTestConfig(yeaftDir, baseUrl);

    await execFileAsync(
      process.execPath,
      [
        CLI_PATH,
        '--output-format', 'stream-json',
        '--skip-mcp',
        '--skip-skills',
        '--effort', 'xhigh',
        '--cwd', workDir,
        '/max Reply with OK',
      ],
      {
        env: cliEnv(yeaftDir),
        timeout: 30_000,
      },
    );

    expect(requests).toHaveLength(1);
    expect(requests[0].body.reasoning).toEqual({ effort: 'xhigh' });
  });

  it('rejects an invalid --effort value with a clear error', async () => {
    const yeaftDir = makeTempDir('yeaft-cli-invalid-');
    writeTestConfig(yeaftDir, 'http://127.0.0.1:1/v1');

    let err = null;
    try {
      await execFileAsync(
        process.execPath,
        [CLI_PATH, '--effort', 'bogus', '--dry-run', 'hi'],
        {
          env: cliEnv(yeaftDir),
          timeout: 15_000,
        },
      );
    } catch (caught) {
      err = caught;
    }

    expect(err).not.toBeNull();
    expect(err.code).toBe(1);
    expect(err.stderr).toContain('Invalid --effort value "bogus"');
  });
});
