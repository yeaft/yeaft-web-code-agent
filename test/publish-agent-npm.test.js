import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const script = fileURLToPath(new URL('../scripts/publish-agent-npm.sh', import.meta.url));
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

  it('fails before calling npm if the registry credential is not configured', () => {
    const result = publish({ NODE_AUTH_TOKEN: '' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`Missing npm publishing token for ${registry}`);
    expect(result.calls).toEqual([]);
  });
});
