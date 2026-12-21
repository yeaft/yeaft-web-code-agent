import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { publishTool } from '../scripts/publish-agent-tools.mjs';
import { binaryHashes, toolsVersion } from '../agent/yeaft/cli-platforms.js';
import { managedCliToolSpecs } from '../agent/yeaft/managed-cli.js';

const script = fileURLToPath(new URL('../scripts/publish-agent-npm.sh', import.meta.url));
const resolveScript = fileURLToPath(new URL('../scripts/resolve-agent-npm-artifact.sh', import.meta.url));
const version = '1.0.825';
const registry = 'https://pkg.yeaft.com/';
const contents = 'immutable Agent tarball fixture';
const integrity = `sha512-${createHash('sha512').update(contents).digest('base64')}`;

let dir;
let tarball;
let logPath;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'yeaft-agent-publish-'));
  tarball = join(dir, 'agent archive.tgz');
  logPath = join(dir, 'calls');
  writeFileSync(tarball, contents);
  writeFileSync(logPath, '');
  writeFileSync(join(dir, 'npm'), `#!/bin/sh
printf '%s\n' "$*" >> "$NPM_CALL_LOG"
case "$1:$3" in
  publish:*) exit "$PUBLISH_STATUS" ;;
  view:dist.integrity) printf '%s\n' "$REMOTE_INTEGRITY" ;;
  view:dist-tags.latest) printf '%s\n' "$REMOTE_LATEST" ;;
  *) exit 99 ;;
esac
`, { mode: 0o755 });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

it('pins all supported binaries and never replaces an existing platform version', () => {
  const name = '@yeaft/tools-linux-x64';
  for (const [command, spec] of Object.entries(managedCliToolSpecs)) {
    for (const target of Object.keys(spec.assets)) expect(binaryHashes[target][command]).toMatch(/^[a-f0-9]{64}$/);
  }
  const present = { status: 0, stdout: integrity };
  const run = vi.fn().mockReturnValue(present);
  publishTool(name, tarball, registry, run);
  expect(run).toHaveBeenCalledTimes(1);
  expect(run.mock.calls[0][1].slice(0, 3)).toEqual(['view', `${name}@${toolsVersion}`, 'dist.integrity']);
  run.mockReturnValueOnce({ status: 0, stdout: 'sha512-other' });
  expect(() => publishTool(name, tarball, registry, run)).toThrow('Integrity conflict');
  run.mockReturnValueOnce({ status: 1, stderr: 'E403' });
  expect(() => publishTool(name, tarball, registry, run)).toThrow('Cannot verify');
  expect(run.mock.calls.every(([, args]) => args[0] === 'view')).toBe(true);
  run.mockClear().mockReturnValueOnce({ status: 1, stderr: 'E404' }).mockReturnValueOnce({ status: 1 });
  publishTool(name, tarball, registry, run);
  expect(run.mock.calls.map(([, args]) => args[0])).toEqual(['view', 'publish', 'view']);
  expect(run.mock.calls[1][1]).toContain('--ignore-scripts');
});

function publish(overrides = {}) {
  const result = spawnSync('sh', [script, tarball, registry, version], {
    cwd: dir,
    env: {
      ...process.env,
      PATH: `${dir}:${process.env.PATH}`,
      NODE_AUTH_TOKEN: 'fixture-token',
      NPM_CALL_LOG: logPath,
      PUBLISH_STATUS: '0',
      REMOTE_INTEGRITY: integrity,
      REMOTE_LATEST: version,
      ...overrides,
    },
    encoding: 'utf8',
    timeout: 5000,
  });
  return { ...result, calls: readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean) };
}

describe.skipIf(process.platform === 'win32')('Agent npm artifact publish', () => {
  it('publishes the shared tarball to only the given registry without scripts', () => {
    const result = publish();
    expect(result.status).toBe(0);
    expect(result.calls).toEqual([
      `publish ${tarball} --registry=${registry} --access public --tag latest --ignore-scripts --fetch-retries=0 --fetch-timeout=120000`,
    ]);
  });

  it('accepts a failed PUT or replay when the identical artifact is already latest there', () => {
    const result = publish({ PUBLISH_STATUS: '13' });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('already latest');
    expect(result.calls[1]).toContain(`view @yeaft/webchat-agent@${version} dist.integrity --registry=${registry}`);
    expect(result.calls[2]).toContain(`view @yeaft/webchat-agent dist-tags.latest --registry=${registry}`);
  });

  it.each([
    { REMOTE_INTEGRITY: '' },
    { REMOTE_INTEGRITY: 'sha512-different' },
    { REMOTE_LATEST: '1.0.826' },
  ])('does not mask failure or rewrite a dist-tag when registry state differs (%j)', (env) => {
    const result = publish({ PUBLISH_STATUS: '13', ...env });
    expect(result.status).toBe(13);
    expect(result.calls.every(call => /^(view |publish )/.test(call))).toBe(true);
    expect(result.calls.filter(call => call.startsWith('publish '))).toHaveLength(1);
  });

});

describe.skipIf(process.platform === 'win32')('Agent npm artifact reuse', () => {
  const commit = 'a'.repeat(40);
  const repo = 'yeaft/example';

  function resolveArtifact(overrides = {}) {
    const output = join(dir, 'github-output');
    writeFileSync(output, '');
    writeFileSync(join(dir, 'gh'), `#!/bin/sh
printf '%s\n' "$*" >> "$NPM_CALL_LOG"
case "$*" in
  *'/actions/workflows/dev-release.yml/runs '*) printf '%s\n' "$ORIGINAL_RUN_IDS" ;;
  *'/actions/runs/'*'/artifacts '*) printf '%s\n' "$MATCHING_ARTIFACT_IDS" ;;
  *) exit 99 ;;
esac
`, { mode: 0o755 });
    const result = spawnSync('sh', [resolveScript, `v${version}`, commit], {
      cwd: dir,
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        GITHUB_REPOSITORY: repo,
        GITHUB_OUTPUT: output,
        GITHUB_EVENT_NAME: 'push',
        GITHUB_RUN_ID: '500',
        NPM_CALL_LOG: logPath,
        ORIGINAL_RUN_IDS: '500',
        MATCHING_ARTIFACT_IDS: '1000',
        ...overrides,
      },
      encoding: 'utf8',
      timeout: 5000,
    });
    return { ...result, output: readFileSync(output, 'utf8'), calls: readFileSync(logPath, 'utf8') };
  }

  it('ties a manual run to the same tag push and commit, not the current run', () => {
    const result = resolveArtifact({ GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_RUN_ID: '600' });
    expect(result.status).toBe(0);
    expect(result.output).toBe('run-id=500\nartifact-id=1000\n');
    expect(result.calls).toContain(`event=push -f branch=v${version} -f head_sha=${commit}`);
    expect(result.calls).not.toContain('/runs/600/artifacts');
  });

  it.each(['', '1000\n1001'])('fails closed without exactly one usable artifact (%j)', (ids) => {
    const result = resolveArtifact({ MATCHING_ARTIFACT_IDS: ids });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Refusing to rebuild this version');
    expect(result.output).toBe('');
  });

});
