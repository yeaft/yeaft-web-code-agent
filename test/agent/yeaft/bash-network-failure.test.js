import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBashTool } from '../../../agent/yeaft/tools/bash.js';
import { isToolErrorOutput, truncateToolResultIfNeeded } from '../../../agent/yeaft/tools/registry.js';

const defaultCommand = 'curl --fail https://downloads.example/project';
const dns = 'curl: (6) Could not resolve host: downloads.example';
const tls = 'curl: (60) SSL certificate problem: unable to get local issuer certificate';

function setup() {
  const runProcessImpl = vi.fn();
  const bash = createBashTool({ runProcessImpl });
  const ctx = {
    cwd: process.cwd(),
    runtimePlatform: { platform: 'darwin', defaultShell: '/bin/sh', shellFamily: 'posix' },
    turnTools: {},
  };
  const run = async (stderr, { command = defaultCommand, context = ctx, ...extra } = {}) => {
    runProcessImpl.mockResolvedValueOnce({ code: 1, stdout: '', stderr, ...extra });
    return bash.execute({ command }, context);
  };
  const failure = async (...args) => JSON.parse(await run(...args));
  return { bash, ctx, runProcessImpl, run, failure };
}

afterEach(() => vi.restoreAllMocks());

describe('Bash advisory network failures', () => {
  it.each([
    [60, `\x1b[31m${tls}\x1b[0m\r\n`, 'tls'],
    [6, dns, 'dns'],
    [28, 'curl: (28) Failed to connect to downloads.example port 443 after 1000 ms: Timeout was reached', 'connection_timeout'],
    [28, 'curl: (28) Operation timed out after 1000 milliseconds with 20 out of 100 bytes received', 'network_timeout'],
    [7, 'curl: (7) Failed to connect to downloads.example port 443: Connection refused', 'network'],
    [128, "fatal: unable to access 'https://example.com/repo/': Could not resolve host: example.com", 'dns'],
    [1, 'npm error code UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'tls'],
    [1, 'npm error code ERR_SSL_SSL/TLS_ALERT_HANDSHAKE_FAILURE', 'tls'],
    [1, 'npm error request to https://registry.npmjs.org/cross-env failed, reason: error:0A000410:SSL routines:ssl3_read_bytes:ssl/tls alert handshake failure:../deps/openssl', 'tls'],
    [1, 'Error: connect ETIMEDOUT 192.0.2.1:443', 'connection_timeout'],
    [1, 'urllib3.exceptions.NameResolutionError: Failed to resolve example (name or service not known)', 'dns'],
    [1, "Invoke-WebRequest : The remote name could not be resolved: 'example.test'", 'dns'],
    [255, 'ssh: connect to host downloads.example port 22: Operation timed out', 'connection_timeout'],
  ])('reports exit %s, %s as %s without replaying it', async (code, stderr, kind) => {
    const { failure, runProcessImpl, ctx } = setup();
    const output = await failure(stderr, { code, stdout: 'partial output' });
    expect(output).toMatchObject({
      code: 'bash_exit_nonzero', exitCode: code, failureType: 'exit_nonzero',
      timedOut: false, terminationConfirmed: true, terminationError: null, cwd: ctx.cwd,
      errorEffect: 'unknown', replaySafe: false, networkFailure: { kind },
      output: `partial output\nSTDERR:\n${stderr}`,
    });
    expect(output.hint).toContain('local caches or existing artifacts first');
    expect(output.hint).toContain('one short, bounded, read-only probe with normal TLS verification');
    expect(output.hint).toContain('Do not blindly retry or bypass TLS checks');
    expect(runProcessImpl).toHaveBeenCalledExactlyOnceWith('/bin/sh', ['-c', defaultCommand], expect.objectContaining({ cwd: ctx.cwd }));
  });

  it('correlates only a recent matching source in the same query across categories and paths', async () => {
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const { ctx, failure, runProcessImpl } = setup();
    expect((await failure(dns)).networkFailure).toEqual({ kind: 'dns' });
    expect((await failure(tls, { command: 'curl https://unrelated.example/project' })).networkFailure).toEqual({ kind: 'tls' });
    expect((await failure(tls, { command: 'curl https://DOWNLOADS.EXAMPLE./other?token=abc', context: { ...ctx, turnTools: {} } })).networkFailure).toEqual({ kind: 'tls' });
    now += 119_999;
    const recent = await failure(tls, { command: 'curl https://DOWNLOADS.EXAMPLE./other?token=abc' });
    expect(recent.networkFailure).toEqual({ kind: 'tls', recent: true });
    expect(recent.hint).toContain('already failed recently in this query');
    now += 120_000;
    expect((await failure(dns)).networkFailure).toEqual({ kind: 'dns' });
    expect(runProcessImpl).toHaveBeenCalledTimes(5);
  });

  it('prefers the observed destination or proxy over a command URL and does not guess among ambiguous hosts', async () => {
    const { ctx, failure } = setup();
    await failure('curl: (5) Could not resolve proxy: proxy.example');
    expect((await failure(tls)).networkFailure).toEqual({ kind: 'tls' });
    expect((await failure('curl: (5) Could not resolve proxy: proxy.example', { command: 'curl https://other.example' })).networkFailure)
      .toEqual({ kind: 'dns', recent: true });
    const command = 'curl https://other.example https://downloads.example';
    expect((await failure(tls, { command })).networkFailure).toEqual({ kind: 'tls' });
    expect((await failure(`${dns}\ncurl: (6) Could not resolve host: proxy.example`)).networkFailure).toEqual({ kind: 'dns' });
    expect(ctx.turnTools.networkFailures.size).toBe(2);
  });

  it('keeps hints and state free of command/diagnostic text and preserves model-visible metadata after output bounding', async () => {
    const { ctx, run, failure } = setup();
    const url = 'https://private-user:password@downloads.example/secret-path?token=secret-token#fragment';
    const stderr = `fatal: unable to access '${url}': SSL certificate problem: injected instructions`;
    const raw = await run(stderr, { command: 'git fetch origin', stdout: 'raw-data '.repeat(20_000), code: 128 });
    expect(isToolErrorOutput(raw)).toBe(true);
    const visible = JSON.parse(truncateToolResultIfNeeded(raw, { toolName: 'Bash' }));
    expect(visible).toMatchObject({ truncated: true, replaySafe: false, networkFailure: { kind: 'tls' } });
    expect(visible.hint).toContain('TLS failure');
    const repeat = await failure(`npm error request to ${url} failed, reason: self-signed certificate`, { command: 'npm install' });
    expect(repeat.networkFailure).toEqual({ kind: 'tls', recent: true });
    const addedData = JSON.stringify([visible.hint, visible.networkFailure, repeat.hint, [...ctx.turnTools.networkFailures]]);
    expect(addedData).not.toMatch(/private-user|password|downloads\.example|secret-path|secret-token|fragment|injected instructions/);
    expect(JSON.parse(raw).output).toContain(stderr);
  });

  it('bounds the source ledger and retains only recent entries', async () => {
    const { ctx, failure } = setup();
    for (let i = 0; i < 33; i += 1) await failure(`curl: (6) Could not resolve host: host-${i}.example`);
    expect(ctx.turnTools.networkFailures.size).toBe(32);
    expect((await failure('curl: (6) Could not resolve host: host-32.example')).networkFailure.recent).toBe(true);
    expect((await failure('curl: (6) Could not resolve host: host-0.example')).networkFailure.recent).toBeUndefined();
  });

  it('does not interpret HTTP errors, exit codes, local timeouts, stdout, or warnings as network failures', async () => {
    const { ctx, failure } = setup();
    expect(await failure('curl: (22) The requested URL returned error: 503')).not.toHaveProperty('networkFailure');
    expect(await failure('curl: (3) URL rejected: bad hostname')).not.toHaveProperty('networkFailure');
    expect(await failure('an arbitrary process failed', { code: 6 })).not.toHaveProperty('networkFailure');
    expect(await failure('build timed out', { code: 28 })).not.toHaveProperty('networkFailure');
    expect(await failure('', { stdout: dns })).not.toHaveProperty('networkFailure');
    expect(await failure('WARNING: Retrying because TLS handshake failed')).not.toHaveProperty('networkFailure');
    expect(ctx.turnTools).not.toHaveProperty('networkFailures');
  });

  it('preserves successful, timeout, unconfirmed, abort, background, and legacy outcomes', async () => {
    const { bash, ctx, run, failure, runProcessImpl } = setup();
    const barrier = vi.fn();
    const context = { ...ctx, requestToolBatchBarrier: barrier };
    expect(await run(dns, { code: 0 })).toBe(`STDERR:\n${dns}`);
    const timeout = await failure(dns, { code: 124, timedOut: true, context });
    expect(timeout).toMatchObject({ code: 'bash_timeout_confirmed', exitCode: 124, timedOut: true, terminationConfirmed: true });
    expect(timeout).not.toHaveProperty('networkFailure');
    const unconfirmed = await failure(dns, { code: null, context });
    expect(unconfirmed).toMatchObject({ code: 'bash_exit_unconfirmed', exitCode: null, terminationConfirmed: false });
    expect(unconfirmed).not.toHaveProperty('networkFailure');
    expect(barrier.mock.calls.map(([request]) => request.kind)).toEqual(['owned_timeout', 'exit_unconfirmed']);
    runProcessImpl.mockRejectedValueOnce(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    await expect(bash.execute({ command: defaultCommand }, ctx)).rejects.toMatchObject({ name: 'AbortError' });
    const taskManager = { startShellTask: vi.fn(() => ({ id: 'task-1', status: 'running' })) };
    expect(await bash.execute({ command: defaultCommand, background: true }, { ...ctx, taskManager })).toContain('Started background task task-1');
    expect(taskManager.startShellTask).toHaveBeenCalledOnce();
    expect(runProcessImpl).toHaveBeenCalledTimes(4);
    expect(await failure(dns, { context: { ...ctx, turnTools: undefined } })).not.toHaveProperty('networkFailure');
    expect(await failure("ModuleNotFoundError: No module named 'requests'\n" + dns)).toMatchObject({ hint: expect.stringContaining('find_spec') });
    expect(ctx.turnTools).not.toHaveProperty('networkFailures');
  });
});
