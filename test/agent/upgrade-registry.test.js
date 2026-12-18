import { afterEach, expect, it } from 'vitest';
import { execSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildUpgradeInstallArgs, buildUpgradeMetadataArgs } from '../../agent/upgrade-command.js';
const registry = 'https://pkg.yeaft.com/';
const packageName = '@yeaft/webchat-agent';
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
