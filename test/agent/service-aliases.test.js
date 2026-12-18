import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFile, spawnSync } from 'node:child_process';
import { existsSync, symlinkSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { parseLocalServiceArgs } from '../../agent/local-service.js';
import { winRestart } from '../../agent/service/windows.js';
import { execFileSync, execSync } from 'child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { readAgentAlias, renameAgent, resolveRestartInstanceId } from '../../agent/service/aliases.js';
import { getConfigDir, getConfigPath, resolveServiceInstanceId } from '../../agent/service/config.js';

vi.mock('child_process', async original => ({ ...await original(), execFileSync: vi.fn(), execSync: vi.fn() }));

const execFileAsync = promisify(execFile);
const aliasesUrl = new URL('../../agent/service/aliases.js', import.meta.url).href;
const cliPath = fileURLToPath(new URL('../../agent/cli.js', import.meta.url));
const moduleUrl = source => `data:text/javascript,${encodeURIComponent(source)}`;
// The real CLI and alias storage run in a child; never import or run the native service dispatcher.
const mockService = moduleUrl(`
  console.log('service loaded');
  export function restart(_, id) { console.log(JSON.stringify({ id })); }
  export function install(args) { console.log(JSON.stringify({ args })); }
`);
// This CLI path does not use LLM HTTP clients; their package is not installed by root test setup.
const unusedHttp = moduleUrl(`
  export class Agent { constructor() { throw Error('unexpected HTTP client'); } }
  export const EnvHttpProxyAgent = Agent;
`);
const loader = moduleUrl(`
  export async function resolve(specifier, context, next) {
    if (specifier === './service.js') return { url: ${JSON.stringify(mockService)}, shortCircuit: true };
    if (specifier === 'undici') return { url: ${JSON.stringify(unusedHttp)}, shortCircuit: true };
    return next(specifier, context);
  }
`);
const preload = moduleUrl(`import { register } from 'node:module'; register(${JSON.stringify(loader)});`);

let root;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'yeaft-agent-aliases-'));
  // homedir() on POSIX uses HOME; on Windows it uses USERPROFILE.
  vi.stubEnv('HOME', root);
  vi.stubEnv('USERPROFILE', root);
  vi.stubEnv('APPDATA', root);
  vi.stubEnv('AGENT_NAME', undefined);
  vi.stubEnv('YEAFT_AGENT_INSTANCE', undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function configured(id, name) {
  const path = getConfigPath(id);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ instanceId: id, agentName: name, workDir: '/keep/workdir', yeaftDir: '/keep/data' }));
  return path;
}

function runCli(...args) {
  return spawnSync(process.execPath, ['--import', preload, cliPath, ...args], { encoding: 'utf8', timeout: 8000 });
}

describe('local Agent aliases', () => {
  it('preserves instance configuration, old names, and the same stable instance target on repeat renames', () => {
    const config = configured('local-id', '原来的名字');
    const before = readFileSync(config, 'utf8');
    expect(readAgentAlias('local-id')).toBe('');
    expect(renameAgent('local-id', '原来的名字', '  中文 Agent 1  ')).toBe('中文 Agent 1');
    expect(readAgentAlias('local-id')).toBe('中文 Agent 1');
    expect(renameAgent('local-id', '原来的名字', 'Cafe\u0301._-2')).toBe('Cafe\u0301._-2');
    expect(renameAgent('local-id', '原来的名字', 'Cafe\u0301._-2')).toBe('Cafe\u0301._-2');
    expect(readAgentAlias('local-id')).toBe('Cafe\u0301._-2');
    for (const name of ['原来的名字', '中文 Agent 1', 'Cafe\u0301._-2', 'local-id']) {
      expect(resolveRestartInstanceId(['--name', name])).toBe('local-id');
    }
    expect(readFileSync(config, 'utf8')).toBe(before);
    expect(existsSync(join(getConfigDir('default'), 'instances', '中文 Agent 1'))).toBe(false);
  });

  it('atomically claims a name across independent processes without leaving a losing claim', async () => {
    const worker = `
      import { renameAgent } from ${JSON.stringify(aliasesUrl)};
      const [id] = process.argv.slice(1);
      try { console.log(renameAgent(id, id + '-old', '并发别名')); }
      catch (error) { console.log(error.code); }
    `;
    const results = await Promise.all(['one', 'two'].map(id => execFileAsync(process.execPath, [
      '--input-type=module', '-e', worker, id,
    ], { timeout: 8000 })));
    expect(results.map(({ stdout }) => stdout.trim()).sort()).toEqual(['NAME_CONFLICT', '并发别名']);
    const winner = resolveRestartInstanceId(['--name', '并发别名']);
    expect(['one', 'two']).toContain(winner);
    const loser = winner === 'one' ? 'two' : 'one';
    expect(readAgentAlias(loser)).toBe('');
    expect(readAgentAlias(winner)).toBe('并发别名');
    expect(renameAgent(winner, `${winner}-old`, `${loser}-old`)).toBe(`${loser}-old`);
  });

  it('only resolves restart --name, with existing explicit-ID, fallback, and --instance precedence', () => {
    renameAgent('named', '原名', 'friendly');
    expect(resolveRestartInstanceId(['--instance', 'fallback', '--name', 'friendly'])).toBe('named');
    expect(resolveRestartInstanceId(['--instance', 'friendly'])).toBe('friendly');
    expect(resolveRestartInstanceId([], { YEAFT_AGENT_INSTANCE: 'fallback' })).toBe('fallback');
    expect(resolveRestartInstanceId([], { AGENT_NAME: 'not-the-management-default' })).toBe('default');
    expect(resolveServiceInstanceId(['--name', 'friendly'])).toBe('friendly');
    expect(() => resolveServiceInstanceId(['--name', '原名'])).toThrow('Instance id');
  });

  it('a global Windows CLI restarts a one-click install inside its own PM2 home', () => {
    const id = 'desk-0123';
    const prefix = join(root, '.yeaft', 'installations', id);
    mkdirSync(prefix, { recursive: true });
    writeFileSync(join(prefix, '.complete'), '');
    writeFileSync(configured(id, id), JSON.stringify({ instanceId: id, yeaftDir: join(prefix, 'data') }));
    vi.stubEnv('PM2_HOME', join(root, 'unrelated'));
    renameAgent(id, id, 'office');
    winRestart(resolveRestartInstanceId(['--name', 'office']));
    expect(execFileSync).toHaveBeenCalledWith(process.execPath,
      [join(prefix, 'node_modules', 'pm2', 'bin', 'pm2'), 'restart', 'yeaft-agent-desk-0123'],
      expect.objectContaining({ env: expect.objectContaining({ PM2_HOME: join(prefix, 'pm2') }) }));
    expect(execSync).not.toHaveBeenCalled();
  });

  it('rejects a later installation colliding with a historical alias and permits exact --instance selection', () => {
    renameAgent('one', '原名', 'later-id');
    renameAgent('one', '原名', 'new display');
    configured('later-id', 'installed later');
    const data = join(root, '.yeaft', 'installations', 'later-id', 'data');
    writeFileSync(getConfigPath('later-id'), JSON.stringify({ instanceId: 'later-id', yeaftDir: data }));
    const suffix = ['--name', 'later-id', '--yeaft-dir', data];
    expect(resolveRestartInstanceId(suffix)).toBe('later-id');
    expect(() => resolveRestartInstanceId(['--name', 'one', ...suffix])).toThrow(/different instances/);
    expect(() => parseLocalServiceArgs(['--name', 'new display'], {}, { restart: true })).toThrow();
    const ambiguous = runCli('restart', '--name', 'later-id', '--name', 'one');
    expect(ambiguous.status).toBe(1);
    expect(ambiguous.stdout).toBe('');
    expect(ambiguous.stderr).toMatch(/ambiguous.*--instance/i);
    for (const id of ['one', 'later-id']) {
      const exact = runCli('restart', '--instance', id);
      expect(exact.status, exact.stderr).toBe(0);
      expect(exact.stdout.trim().split(/\r?\n/)).toEqual(['service loaded', JSON.stringify({ id })]);
    }
  });
});

it.runIf(process.platform === 'linux')('resolves parent segments from the physical service cwd after a symlink switch', () => {
  const old = join(root, 'old', 'work');
  const next = join(root, 'new', 'work');
  mkdirSync(old, { recursive: true });
  mkdirSync(next, { recursive: true });
  const path = configured('desk', 'desk');
  const install = workDir => writeFileSync(path, JSON.stringify({ instanceId: 'desk', workDir, yeaftDir: '../data' }));
  install(old);
  const result = spawnSync(process.execPath, ['--input-type=module', '-e',
    'import { renameAgent } from ' + JSON.stringify(aliasesUrl) + '; renameAgent("desk", "desk", "Office PC", { yeaftDir: "../data" })'],
    { cwd: old, encoding: 'utf8', timeout: 8000 });
  expect(result.status, result.stderr).toBe(0);
  expect(resolveRestartInstanceId(['--name', 'Office PC'])).toBe('desk');
  const linked = join(root, 'old', 'current');
  symlinkSync(next, linked);
  install(linked);
  expect(() => resolveRestartInstanceId(['--name', 'Office PC'])).toThrow(/data root/);
});
