import { describe, it, expect, afterEach } from 'vitest';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

    expect(await canUseLinuxProcessNamespace()).toBe(false);

    const out1 = await bashTool.execute({ command: 'printf "hello-fallback"' }, { cwd: dir });
    expect(out1).toBe('hello-fallback');

    const out2 = await bashTool.execute({ command: 'printf "second-call"' }, { cwd: dir });
    expect(out2).toBe('second-call');

    // Probe must be cached per binary identity so repeated Bash calls do not re-spawn the probe.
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

    expect(await canUseLinuxProcessNamespace()).toBe(false);

    const out = await bashTool.execute({ command: 'printf "no-unshare-ok"' }, { cwd: dir });
    expect(out).toBe('no-unshare-ok');
  });

  itLinux('reports timeout_unconfirmed in direct fallback mode because detached descendants cannot be contained', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'yeaft-bash-unshare-timeout-'));
    tempDirs.push(dir);
    const pidFile = join(dir, 'child.pid');

    setEnv('YEAFT_DISABLE_SYSTEMD_SCOPE', '1');
    setEnv('XDG_RUNTIME_DIR', undefined);
    setEnv('INVOCATION_ID', undefined);
    setEnv('YEAFT_DISABLE_UNSHARE', '1');

    expect(await canUseLinuxProcessNamespace()).toBe(false);

    // Same-group child is terminated on timeout, but without systemd/PID namespace
    // containment the envelope must honestly report timeout_unconfirmed.
    const raw = await bashTool.execute(
      { command: `sleep 5 & echo $! > ${JSON.stringify(pidFile)}; wait`, timeout_ms: 1000 },
      { cwd: dir },
    );
    const envelope = JSON.parse(raw);
    expect(envelope.code).toBe('bash_timeout_unconfirmed');
    expect(envelope.timedOut).toBe(true);
    expect(envelope.exitCode).toBe(124);
    expect(envelope.terminationConfirmed).toBe(false);
    expect(envelope.terminationError).toMatch(/without Linux systemd or PID-namespace containment/i);

    const childPid = Number.parseInt(readFileSync(pidFile, 'utf8').trim(), 10);
    expect(() => process.kill(childPid, 0)).toThrow();
  });

  itLinux('honors AbortSignal during a hanging unshare probe without blocking or launching the command', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'yeaft-bash-unshare-abort-'));
    tempDirs.push(dir);
    const fakeUnshare = join(dir, 'unshare-hang');
    writeFileSync(fakeUnshare, '#!/bin/sh\nsleep 10\n');
    chmodSync(fakeUnshare, 0o755);

    setEnv('YEAFT_DISABLE_SYSTEMD_SCOPE', '1');
    setEnv('XDG_RUNTIME_DIR', undefined);
    setEnv('INVOCATION_ID', undefined);
    setEnv('YEAFT_UNSHARE_PATH', fakeUnshare);
    setEnv('YEAFT_DISABLE_UNSHARE', undefined);

    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error('cancelled-by-test')), 150);

    const startedAt = Date.now();
    let probeAbortErr = null;
    try {
      await bashTool.execute({ command: 'printf "should-not-run"' }, { cwd: dir, signal: controller.signal });
    } catch (err) {
      probeAbortErr = err;
    }
    expect(probeAbortErr?.name).toBe('AbortError');
    expect(probeAbortErr?.terminationConfirmed).not.toBe(false);
    expect(Date.now() - startedAt).toBeLessThan(2000);
  });

  itLinux('marks post-launch cancellation of an uncontained Linux fallback command as terminationConfirmed=false', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'yeaft-bash-unshare-post-abort-'));
    tempDirs.push(dir);
    const startedFile = join(dir, 'started');

    setEnv('YEAFT_DISABLE_SYSTEMD_SCOPE', '1');
    setEnv('XDG_RUNTIME_DIR', undefined);
    setEnv('INVOCATION_ID', undefined);
    setEnv('YEAFT_DISABLE_UNSHARE', '1');

    const controller = new AbortController();
    const runPromise = bashTool.execute(
      { command: `printf ok > ${JSON.stringify(startedFile)}; sleep 10`, timeout_ms: 10000 },
      { cwd: dir, signal: controller.signal },
    );

    // Wait until the command has actually launched, then issue bare controller.abort()
    // (which produces a DOMException with a read-only message getter in Node).
    const deadline = Date.now() + 3000;
    while (!existsSync(startedFile) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    expect(existsSync(startedFile)).toBe(true);
    controller.abort();

    let abortErr = null;
    try {
      await runPromise;
    } catch (err) {
      abortErr = err;
    }
    expect(abortErr?.name).toBe('AbortError');
    expect(abortErr?.terminationConfirmed).toBe(false);
    expect(abortErr?.terminationError).toMatch(/without Linux systemd or PID-namespace containment/i);
    expect(abortErr?.message).toMatch(/without Linux systemd or PID-namespace containment/i);
  });
});
