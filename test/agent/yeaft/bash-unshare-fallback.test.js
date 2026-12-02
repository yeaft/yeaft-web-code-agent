import { describe, it, expect, afterEach } from 'vitest';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import bashTool, { canUseLinuxProcessNamespace } from '../../../agent/yeaft/tools/bash.js';

describe('Foreground Bash Linux unshare fallback', () => {
  const tempDirs = [];
  const savedEnv = {};

  function setEnv(key, value) {
    if (!(key in savedEnv)) savedEnv[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  afterEach(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
      delete savedEnv[key];
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop(), { recursive: true, force: true });
    }
  });

  const itLinux = process.platform === 'linux' ? it : it.skip;

  itLinux('falls back to direct shell execution and caches result when unshare returns Operation not permitted', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'yeaft-bash-unshare-eperm-'));
    tempDirs.push(dir);
    const probeLog = join(dir, 'probes.log');
    const fakeUnshare = join(dir, 'unshare');
    writeFileSync(
      fakeUnshare,
      `#!/bin/sh\necho probe >> ${JSON.stringify(probeLog)}\necho "unshare: unshare failed: Operation not permitted" >&2\nexit 1\n`,
    );
    chmodSync(fakeUnshare, 0o755);

    setEnv('YEAFT_DISABLE_SYSTEMD_SCOPE', '1');
    setEnv('XDG_RUNTIME_DIR', undefined);
    setEnv('INVOCATION_ID', undefined);
    setEnv('YEAFT_UNSHARE_PATH', fakeUnshare);
    setEnv('YEAFT_DISABLE_UNSHARE', undefined);

    expect(canUseLinuxProcessNamespace()).toBe(false);

    const out1 = await bashTool.execute({ command: 'printf "hello-fallback"' }, { cwd: dir });
    expect(out1).toBe('hello-fallback');

    const out2 = await bashTool.execute({ command: 'printf "second-call"' }, { cwd: dir });
    expect(out2).toBe('second-call');

    // Probe must be cached per unsharePath so repeated Bash calls do not re-spawn the probe.
    const lines = readFileSync(probeLog, 'utf8').trim().split('\n').filter(Boolean);
    expect(lines).toHaveLength(1);
  });

  itLinux('falls back to direct shell execution when unshare binary does not exist', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'yeaft-bash-unshare-missing-'));
    tempDirs.push(dir);

    setEnv('YEAFT_DISABLE_SYSTEMD_SCOPE', '1');
    setEnv('XDG_RUNTIME_DIR', undefined);
    setEnv('INVOCATION_ID', undefined);
    setEnv('YEAFT_UNSHARE_PATH', join(dir, 'nonexistent-unshare'));
    setEnv('YEAFT_DISABLE_UNSHARE', undefined);

    expect(canUseLinuxProcessNamespace()).toBe(false);

    const out = await bashTool.execute({ command: 'printf "no-unshare-ok"' }, { cwd: dir });
    expect(out).toBe('no-unshare-ok');
  });

  itLinux('enforces foreground timeout cleanup in direct fallback mode', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'yeaft-bash-unshare-timeout-'));
    tempDirs.push(dir);

    setEnv('YEAFT_DISABLE_SYSTEMD_SCOPE', '1');
    setEnv('XDG_RUNTIME_DIR', undefined);
    setEnv('INVOCATION_ID', undefined);
    setEnv('YEAFT_DISABLE_UNSHARE', '1');

    expect(canUseLinuxProcessNamespace()).toBe(false);

    const raw = await bashTool.execute({ command: 'sleep 5', timeout_ms: 1000 }, { cwd: dir });
    const envelope = JSON.parse(raw);
    expect(envelope.code).toBe('bash_timeout_confirmed');
    expect(envelope.timedOut).toBe(true);
    expect(envelope.exitCode).toBe(124);
    expect(envelope.terminationConfirmed).toBe(true);
  });
});
