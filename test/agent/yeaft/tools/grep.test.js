import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import grep from '../../../../agent/yeaft/tools/grep.js';
import { DEFAULT_TOOL_TIMEOUT_MS } from '../../../../agent/yeaft/tools/registry.js';
import { managedCliToolReady, resolveManagedCliCommand } from '../../../../agent/yeaft/managed-cli.js';
import { runProcess } from '../../../../agent/yeaft/tools/process-runner.js';

vi.mock('../../../../agent/yeaft/managed-cli.js', () => ({
  resolveManagedCliCommand: vi.fn(),
  managedCliToolReady: vi.fn(),
}));
vi.mock('../../../../agent/yeaft/tools/process-runner.js', () => ({ runProcess: vi.fn() }));

describe('Grep scan reliability', () => {
  let cwd;
  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'yeaft-grep-'));
    vi.resetAllMocks();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    rmSync(cwd, { recursive: true, force: true });
  });

  it('reports a candidate-scan timeout before the registry budget, even with partial matches', async () => {
    writeFileSync(join(cwd, 'match.txt'), 'needle\n');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    resolveManagedCliCommand.mockReturnValue('rg');
    let budget;
    const spawned = new Promise(resolve => {
      runProcess.mockImplementation((_command, _args, { timeoutMs }) => {
        budget = timeoutMs;
        resolve();
        return new Promise(finish => setTimeout(() => finish({
          code: 124, stdout: 'match.txt\0', timedOut: true,
        }), timeoutMs));
      });
    });
    const pending = grep.execute({ pattern: 'needle', head_limit: 1 }, { cwd });
    await spawned;
    expect(budget).toBeLessThan(DEFAULT_TOOL_TIMEOUT_MS - 5_000);
    await vi.advanceTimersByTimeAsync(budget);
    const { error } = JSON.parse(await pending);
    expect(error).toMatch(/ripgrep candidate scan timed out/);
    expect(error).toMatch(/smaller directory.*head_limit only limits displayed results/);
    expect(runProcess).toHaveBeenCalledTimes(1);
  });

  it('verifies and orders accelerated and fallback results consistently before applying head_limit', async () => {
    mkdirSync(join(cwd, 'a'));
    writeFileSync(join(cwd, 'a', 'z.txt'), 'needle\n');
    writeFileSync(join(cwd, 'a-file.txt'), 'needle\nneedle needle\n');
    writeFileSync(join(cwd, '0.txt'), Buffer.from([255, ...Buffer.from('needle')]));
    resolveManagedCliCommand.mockReturnValueOnce('rg');
    runProcess.mockResolvedValue({ code: 0, stdout: 'a/z.txt\0a-file.txt\x000.txt\0' });
    const input = { pattern: 'needle', glob: '*.txt', output_mode: 'count', head_limit: 1 };
    const accelerated = await grep.execute(input, { cwd });
    const fallback = await grep.execute(input, { cwd });
    expect(accelerated).toBe('a-file.txt:3\n\n... (more results omitted)');
    expect(fallback).toBe(accelerated);
  });

  it('handles a bounded literal single-file read without a ripgrep PATH probe', async () => {
    writeFileSync(join(cwd, '--notes.txt'), 'needle one\nneedle needle two\n');
    expect(await grep.execute({ pattern: 'needle', path: '--notes.txt', output_mode: 'count' }, { cwd })).toBe('--notes.txt:3');
    expect(resolveManagedCliCommand).not.toHaveBeenCalled();
    expect(runProcess).not.toHaveBeenCalled();
  });

  it('stops a synchronous JavaScript regex when the search budget expires', async () => {
    writeFileSync(join(cwd, 'slow.txt'), `${'a'.repeat(28)}!\n`);
    // Real worker and regex; compress only the outer search deadline.
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const budgets = [];
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
      budgets.push(ms);
      return timeout(500);
    });
    const output = await grep.execute({ pattern: '^(a+)+$', path: 'slow.txt' }, { cwd });
    expect(JSON.parse(output).error).toMatch(/timed out during JavaScript match verification/);
    expect(budgets).toHaveLength(1);
    expect(budgets[0]).toBeLessThan(DEFAULT_TOOL_TIMEOUT_MS - 5_000);
    expect(runProcess).not.toHaveBeenCalled();
  });

  it('does not wait for an unfinished accelerator installation before falling back', async () => {
    writeFileSync(join(cwd, 'match.txt'), 'needle\n');
    managedCliToolReady.mockReturnValue(new Promise(() => {}));
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => timeout(ms < 10_000 ? 10 : ms));
    expect(await grep.execute({ pattern: 'needle' }, { cwd })).toBe('match.txt');
    expect(runProcess).not.toHaveBeenCalled();
  });

  it('preserves caller cancellation and diagnoses a missing path before backend discovery', async () => {
    const input = { pattern: 'needle', path: 'absent.txt' };
    expect(JSON.parse(await grep.execute(input, { cwd })).error).toContain('Check the path with ListDir');
    expect(resolveManagedCliCommand).not.toHaveBeenCalled();

    resolveManagedCliCommand.mockReturnValue('rg');
    const controller = new AbortController();
    const reason = new DOMException('stop search', 'AbortError');
    runProcess.mockImplementation((_command, _args, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      controller.abort(reason);
    }));
    await expect(grep.execute({ pattern: 'needle' }, { cwd, signal: controller.signal })).rejects.toBe(reason);
  });
});
