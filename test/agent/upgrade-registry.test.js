import { afterEach, expect, it, vi } from 'vitest';
import { execSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { buildUpgradeInstallArgs, buildUpgradeMetadataArgs } from '../../agent/upgrade-command.js';
import { installWindowsUpgrade } from '../../agent/windows-upgrade-runner.js';

const registry = 'https://pkg.yeaft.com/';
const packageName = '@yeaft/webchat-agent';
const registryArgs = [`--registry=${registry}`, `--@yeaft:registry=${registry}`];
const onlineArgs = ['--prefer-online', '--prefer-offline=false', '--offline=false'];
const dirs = [];
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'yeaft-upgrade-registry-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it('pins the effective npm registry and refresh policy even with a conflicting .npmrc', () => {
  const dir = fixture();
  const settings = '@yeaft:registry=https://registry.npmjs.org/\noffline=true\nprefer-offline=true\n';
  writeFileSync(join(dir, '.npmrc'), settings);
  for (const args of [buildUpgradeMetadataArgs(`${packageName}@latest`, 'version'), buildUpgradeInstallArgs(`${packageName}@1.0.900`)]) {
    // Real npm config parsing, but no network or installation. Check the
    // settings passed to npm, not merely the presence of --registry.
    const flags = args.filter(arg => arg.startsWith('--'));
    const output = execSync(`npm config get registry @yeaft:registry offline prefer-offline prefer-online ${flags.join(' ')}`, {
      cwd: dir, timeout: 5000, encoding: 'utf8',
      env: { ...process.env, npm_config_userconfig: join(dir, '.npmrc') },
    });
    expect(output.trim().split(/\r?\n/)).toEqual([
      `registry=${registry}`, `@yeaft:registry=${registry}`, 'offline=false', 'prefer-offline=false', 'prefer-online=true',
    ]);
  }
  expect(readFileSync(join(dir, '.npmrc'), 'utf8')).toBe(settings);
});

it.skipIf(process.platform === 'win32')('CLI upgrade checks and installs only from the Yeaft registry, and does not fall back on lookup failure', () => {
  const dir = fixture();
  const cli = resolve(import.meta.dirname, '../../agent/cli.js');
  const log = join(dir, 'npm.log');
  const version = '1.0.900';
  const npm = join(dir, 'npm');
  writeFileSync(npm, `#!/bin/sh
printf '%s\\n' "$*" >> "$FIXTURE_LOG"
if [ "$1" = view ]; then
  if [ "$FIXTURE_FAIL" = 1 ]; then exit 1; fi
  echo ${version}
fi
`);
  chmodSync(npm, 0o700);
  const pm2 = join(dir, 'pm2');
  writeFileSync(pm2, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  const run = fail => spawnSync(process.execPath, [cli, 'upgrade'], {
    cwd: dir, timeout: 5000, encoding: 'utf8', env: { ...process.env, HOME: dir, PATH: `${dir}${delimiter}${process.env.PATH}`,
      FIXTURE_LOG: log, FIXTURE_FAIL: fail ? '1' : '0', YEAFT_AGENT_RUNTIME: '' },
  });
  const ok = run(false);
  expect(ok.status, ok.stderr).toBe(0);
  const view = ['view', `${packageName}@latest`, 'version', ...registryArgs, ...onlineArgs].join(' ');
  expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual([
    view, ['install', '-g', `${packageName}@${version}`, ...registryArgs, ...onlineArgs].join(' '),
  ]);
  writeFileSync(log, '');
  const fail = run(true);
  expect(fail.status).toBe(1);
  expect(readFileSync(log, 'utf8').trim()).toBe(view);
});

it('uses the pinned registry for the detached Windows npm invocation', async () => {
  const npmCliPath = 'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js';
  const nodePath = 'C:\\Program Files\\nodejs\\node.exe';
  const installDir = 'C:\\Yeaft Agent';
  const packageSpec = `${packageName}@1.0.900`;
  const run = vi.fn(async () => 0);
  const result = await installWindowsUpgrade({ nodePath, npmCliPath, packageSpec, globalInstall: false, installDir, run });
  expect(result.exitCode).toBe(0);
  expect(run).toHaveBeenCalledExactlyOnceWith(nodePath, [
    npmCliPath, 'install', packageSpec, ...registryArgs, ...onlineArgs, '--no-audit', '--no-fund', '--loglevel=error',
  ], expect.objectContaining({ cwd: installDir }));
});
