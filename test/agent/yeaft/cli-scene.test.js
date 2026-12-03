import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

async function startMockResponsesServer() {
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
      const events = [
        { type: 'response.created', response: { id: 'resp_scene_1', status: 'in_progress' } },
        { type: 'response.output_text.delta', delta: 'OK' },
        {
          type: 'response.completed',
          response: {
            id: 'resp_scene_1',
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

function writeTestConfig(yeaftDir, baseUrl) {
  writeFileSync(join(yeaftDir, 'models_dev_cache.json'), '{}', 'utf8');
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

describe('CLI --scene flag', () => {
  it('propagates --scene software through stream-json init frame and developer system prompt', async () => {
    const yeaftDir = makeTempDir('yeaft-cli-scene-stream-');
    const workDir = makeTempDir('yeaft-cli-scene-work-');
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
        '--scene', 'software',
        '--cwd', workDir,
        'Reply with OK',
      ],
      { env: cliEnv(yeaftDir), timeout: 30_000 },
    );

    const frames = stdout.trim().split('\n').map(line => JSON.parse(line));
    const init = frames.find(frame => frame.type === 'system' && frame.subtype === 'init');
    expect(init?.scene).toBe('software');

    expect(requests.length).toBeGreaterThanOrEqual(1);
    const firstInput = requests[0].body?.input?.[0];
    expect(firstInput?.role).toBe('developer');
    const developerText = firstInput?.content?.[0]?.text || '';
    expect(developerText).toContain('## Session scene');
    expect(developerText).toContain('strongest engineering organizations');
  });

  it('keeps scene null and omits Session Scene block when --scene is not passed', async () => {
    const yeaftDir = makeTempDir('yeaft-cli-noscene-stream-');
    const workDir = makeTempDir('yeaft-cli-noscene-work-');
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
        '--cwd', workDir,
        'Reply with OK',
      ],
      { env: cliEnv(yeaftDir), timeout: 30_000 },
    );

    const frames = stdout.trim().split('\n').map(line => JSON.parse(line));
    const init = frames.find(frame => frame.type === 'system' && frame.subtype === 'init');
    expect(init?.scene).toBeNull();

    const developerText = requests[0]?.body?.input?.[0]?.content?.[0]?.text || '';
    expect(developerText).not.toContain('## Session scene');
  });

  it('includes Session Scene in --dry-run output when --scene is provided', async () => {
    const yeaftDir = makeTempDir('yeaft-cli-scene-dry-');
    writeTestConfig(yeaftDir, 'http://127.0.0.1:1/v1');

    const { stdout } = await execFileAsync(
      process.execPath,
      [CLI_PATH, '--dry-run', '--scene', 'software', 'hello'],
      { env: cliEnv(yeaftDir), timeout: 15_000 },
    );

    expect(stdout).toContain('Scene:    software');
    expect(stdout).toContain('## Session scene');
    expect(stdout).toContain('strongest engineering organizations');
  });

  it('rejects unknown --scene values with a clear error', async () => {
    const yeaftDir = makeTempDir('yeaft-cli-scene-bad-');
    writeTestConfig(yeaftDir, 'http://127.0.0.1:1/v1');

    await expect(
      execFileAsync(
        process.execPath,
        [CLI_PATH, '--dry-run', '--scene', 'bogus', 'hello'],
        { env: cliEnv(yeaftDir), timeout: 15_000 },
      ),
    ).rejects.toThrow(/Invalid --scene value "bogus"/);
  });
});
