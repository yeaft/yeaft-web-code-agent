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
import { getConfigDir, getConfigPath, getDefaultYeaftDir, resolveServiceInstanceId } from '../../agent/service/config.js';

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

  it('validates the trimmed name in JS code units and creates nothing on invalid input', () => {
    const letter = '𐐀';
    for (const name of [null, false, 10, '', ' \t ', '.hidden', '_name', '-name', '\u0301name', 'hello\tworld',
      'hello\nworld', 'a/b', 'a&b', 'a🙂', 'a\u00a0b', 'A'.repeat(65), `${letter.repeat(32)}a`]) {
      expect(() => renameAgent('one', 'old', name)).toThrow(expect.objectContaining({ code: 'INVALID_NAME' }));
    }
    expect(existsSync(getConfigDir('default'))).toBe(false);
    expect(renameAgent('one', 'old', `\t${letter.repeat(32)}\n`)).toBe(letter.repeat(32));
    expect(renameAgent('one', 'old', '  9  ')).toBe('9');
  });

  it('rejects configured labels, instance IDs, data roots, and historical names of other instances', () => {
    configured('installed', '另一台机器');
    configured('default', '默认机器');
    const dataRoot = getDefaultYeaftDir('standalone');
    mkdirSync(dataRoot, { recursive: true });
    writeFileSync(join(dataRoot, 'config.json'), '{}');
    renameAgent('renamed', 'original', 'historical');
    renameAgent('renamed', 'original', 'current');
    for (const name of ['default', '默认机器', 'installed', '另一台机器', 'standalone', 'renamed', 'original', 'historical', 'current']) {
      expect(() => renameAgent('other', 'other-old', name)).toThrow(expect.objectContaining({ code: 'NAME_CONFLICT' }));
    }
    expect(readAgentAlias('other')).toBe('');
    expect(renameAgent('renamed', 'original', 'other-old')).toBe('other-old');
  });

  it('allows both instances with a shared original display name to choose unique aliases', () => {
    configured('one', 'shared');
    configured('two', 'shared');
    expect(() => renameAgent('one', 'shared', 'shared')).toThrow(expect.objectContaining({ code: 'NAME_CONFLICT' }));
    expect(renameAgent('one', 'shared', 'first')).toBe('first');
    expect(renameAgent('two', 'shared', 'second')).toBe('second');
    expect(readAgentAlias('one')).toBe('first');
    expect(readAgentAlias('two')).toBe('second');
    expect(() => resolveRestartInstanceId(['--name', 'shared'])).toThrow(/ambiguous/);
  });

  it('allows renaming a later installation even if its ID is already another instance’s alias', () => {
    renameAgent('one', 'original', 'two');
    configured('two', 'two');
    expect(renameAgent('two', 'two', 'second')).toBe('second');
    expect(resolveRestartInstanceId(['--name', 'second'])).toBe('two');
    expect(() => resolveRestartInstanceId(['--name', 'two'])).toThrow(/ambiguous.*--instance/i);
  });

  it('fails reads safely but propagates storage errors on rename', () => {
    mkdirSync(getConfigDir('default'), { recursive: true });
    writeFileSync(join(getConfigDir('default'), 'aliases.db'), 'not a SQLite database');
    expect(readAgentAlias('one')).toBe('');
    expect(readAgentAlias('../one')).toBe('');
    expect(() => renameAgent('one', 'original', 'new')).toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }));
    expect(readFileSync(join(getConfigDir('default'), 'aliases.db'), 'utf8')).toBe('not a SQLite database');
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

  it.runIf(process.platform === 'win32')('keeps the case-sensitive PM2 ID for a case-only alias', () => {
    configured('local-id', 'original');
    expect(renameAgent('local-id', 'original', 'LOCAL-ID')).toBe('LOCAL-ID');
    expect(resolveRestartInstanceId(['--name', 'LOCAL-ID'])).toBe('local-id');
    expect(renameAgent('DEFAULT', 'named uppercase', 'uppercase default')).toBe('uppercase default');
    expect(readAgentAlias('default')).toBe('');
  });

  it('validates restart before service import and dispatches only the verified ID for CLI aliases', () => {
    renameAgent('local-id', '原名', '中文 名字');
    for (const name of ['中文 名字', '原名']) {
      const result = runCli('restart', '--name', name);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trim().split(/\r?\n/)).toEqual(['service loaded', '{"id":"local-id"}']);
    }
    for (const args of [[], ['unknown; whoami'], ['--instance']]) {
      const result = runCli('restart', '--name', ...args);
      expect(result.status).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr).toMatch(/Error: (--name requires a value|Instance id may only contain)/);
    }
    const install = runCli('install', '--name', '中文 名字');
    expect(install.status, install.stderr).toBe(0);
    expect(install.stdout.trim().split(/\r?\n/)).toEqual(['service loaded', '{"args":["--name","中文 名字"]}']);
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

  it('checks every --name, including the fixed ID appended by installed wrappers', () => {
    configured('one', '原名');
    configured('two', 'another machine');
    renameAgent('one', '原名', '中文 名字');
    for (const fixedId of ['one', 'two']) {
      const result = runCli('restart', '--name', '中文 名字', '--name', fixedId,
        '--yeaft-dir', '/wrapper/data', '--work-dir', '/wrapper/work');
      if (fixedId === 'one') {
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout.trim().split(/\r?\n/)).toEqual(['service loaded', '{"id":"one"}']);
      } else {
        expect(result.status).toBe(1);
        expect(result.stdout).toBe('');
        expect(result.stderr).toMatch(/--name.*different instances/i);
      }
    }
    expect(() => resolveRestartInstanceId(['--name', 'one', '--name', 'two', '--name', 'one']))
      .toThrow(/--name.*different instances/i);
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

it('rejects a later original display name colliding with an existing alias', () => {
  renameAgent('one', 'one', 'labhost');
  configured('default', 'labhost');
  renameAgent('default', 'labhost', 'new name');
  expect(() => resolveRestartInstanceId(['--name', 'labhost'])).toThrow(/ambiguous/);
  expect(resolveRestartInstanceId(['--instance', 'default'])).toBe('default');
});

it('separates local and remote services sharing an ID and fences replaced data roots', () => {
  const id = 'desk';
  const config = configured(id, id);
  const local = { local: true, yeaftDir: join(root, 'local') };
  writeFileSync(join(getConfigDir(id), 'local.json'), JSON.stringify({ name: id, yeaftDir: local.yeaftDir }));
  renameAgent(id, id, 'remote office');
  renameAgent(id, id, 'local office', local);
  expect(readAgentAlias(id, local)).toBe('local office');
  expect(readAgentAlias(id)).toBe('remote office');
  expect(parseLocalServiceArgs(['--name', 'local office'], {}, { restart: true }).name).toBe(id);
  expect(() => parseLocalServiceArgs(['--name', 'remote office'], {}, { restart: true })).toThrow();
  expect(() => resolveRestartInstanceId(['--name', 'local office'])).toThrow();
  writeFileSync(config, JSON.stringify({ instanceId: id, yeaftDir: join(root, 'replaced') }));
  expect(readAgentAlias(id)).toBe('');
  expect(() => resolveRestartInstanceId(['--name', 'remote office'])).toThrow(/data root/);
  expect(resolveRestartInstanceId(['--name', id])).toBe(id);
});

it.runIf(process.platform !== 'win32')('resolves a relative data root against the service working directory, never the restart caller', () => {
  const path = configured('desk', 'desk');
  const install = workDir => writeFileSync(path, JSON.stringify({ instanceId: 'desk', workDir, yeaftDir: 'data' }));
  mkdirSync(join(root, 'old'));
  mkdirSync(join(root, 'new'));
  install(join(root, 'old'));
  renameAgent('desk', 'desk', 'Office PC', { yeaftDir: join(root, 'old', 'data') });
  expect(resolveRestartInstanceId(['--name', 'Office PC'])).toBe('desk');
  install(join(root, 'new'));
  expect(() => resolveRestartInstanceId(['--name', 'Office PC'])).toThrow(/data root/);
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
