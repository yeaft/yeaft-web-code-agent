import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import gitRead, { formatGitReadResult, MAX_RESULT_BYTES } from '../../../../agent/yeaft/tools/git-read.js';

const directories = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

function makeDirectory() {
  const cwd = mkdtempSync(join(tmpdir(), 'yeaft-git-read-'));
  directories.push(cwd);
  return cwd;
}

function makeRepo(cwd = makeDirectory()) {
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.test');
  return { cwd, git };
}

describe('GitRead provider argument compatibility', () => {
  it('reads real repository evidence without mutating files and preserves bounded structured failures', async () => {
    const { cwd, git } = makeRepo();
    writeFileSync(join(cwd, 'file.txt'), 'before\n'); git('add', '.'); git('commit', '-qm', 'initial');
    writeFileSync(join(cwd, 'file.txt'), 'after\n');
    expect(await gitRead.execute({ operation: 'status', limit: 10, diff_format: '' }, { cwd })).toContain(' M file.txt');
    expect(await gitRead.execute({ operation: 'diff', limit: 50 }, { cwd })).toContain('+after');
    expect(await gitRead.execute({ operation: 'show', limit: 1, diff_format: 'patch' }, { cwd })).toContain('initial');
    expect(await gitRead.execute({ operation: 'log', limit: 1, diff_format: null }, { cwd })).toContain('initial');
    expect(JSON.parse(await gitRead.execute({ operation: 'status', diff_format: 'summary' }, { cwd })))
      .toMatchObject({ code: 'invalid_arguments' });
    expect(readFileSync(join(cwd, 'file.txt'), 'utf8')).toBe('after\n');
    for (const revision of ['missing-ref', 'HEAD^{tree}', 'HEAD..HEAD']) {
      expect(JSON.parse(await gitRead.execute({ operation: 'show', revision }, { cwd }))).toMatchObject({ error: expect.any(String), errorEffect: 'none' });
    }
    for (const result of [
      { code: 128, stderr: 'bad revision' }, { code: null, timedOut: true },
      { code: 0, truncated: true }, { code: null, terminationError: 'exit unconfirmed' },
    ]) {
      const output = formatGitReadResult('diff', { stdout: '\u0000你'.repeat(20000), stderr: '', ...result }, { resolvedCwd: cwd });
      expect(Buffer.byteLength(output)).toBeLessThanOrEqual(MAX_RESULT_BYTES);
      expect(JSON.parse(output)).toMatchObject({ error: expect.any(String), errorEffect: 'none' });
    }
  });

  it('summarizes a large diff and provides real path evidence after patch capture stops', async () => {
    const { cwd, git } = makeRepo();
    const subdir = join(cwd, 'src');
    mkdirSync(subdir);
    writeFileSync(join(cwd, 'big.txt'), 'before\n');
    writeFileSync(join(subdir, 'small file.txt'), 'before\n');
    git('add', '.'); git('commit', '-qm', 'initial');
    writeFileSync(join(cwd, 'big.txt'), 'large changed line\n'.repeat(10_000));
    writeFileSync(join(subdir, 'small file.txt'), 'narrowed evidence\n');

    const read = input => gitRead.execute({ operation: 'diff', ...input }, { cwd });
    const summary = await read({ diff_format: 'summary', cwd: 'src' });
    expect(summary).toContain('truncated: false');
    expect(summary).toContain('M\t"big.txt"\nM\t"src/small file.txt"');
    expect(summary).not.toContain('large changed line');
    const stopped = await read({});
    expect(Buffer.byteLength(stopped)).toBeLessThanOrEqual(MAX_RESULT_BYTES);
    expect(JSON.parse(stopped)).toMatchObject({
      code: 'git_output_limit', truncated: true, hint: expect.stringContaining('diff_format:"summary"'),
      output: expect.stringContaining('CHANGED PATHS (sample, relative to repository root):\nM\t"big.txt"\nM\t"src/small file.txt"'),
    });
    expect(await read({ diff_format: 'patch', paths: ['src/small file.txt'] })).toContain('+narrowed evidence');

    git('add', '.'); git('commit', '-qm', 'changes');
    expect(await read({ base: 'HEAD~1', diff_format: 'summary', paths: ['src/small file.txt'] }))
      .toContain('STDOUT:\nM\t"src/small file.txt"');
  }, 15_000);

  it('never presents an incomplete inventory record as a changed path', () => {
    const partial = formatGitReadResult('diff', { code: 1, truncated: true, stdout: 'M\0complete.txt\0A\0partia' }, { diffSummary: true });
    expect(JSON.parse(partial)).toMatchObject({ code: 'git_output_limit', output: 'STDOUT:\nM\t"complete.txt"' });
    const stdout = Array.from({ length: 500 }, (_, index) => `M\0${index}-${'世界'.repeat(40)}.txt\0`).join('');
    const complete = formatGitReadResult('diff', { code: 0, stdout }, { diffSummary: true });
    expect(complete).toContain('truncated: true');
    expect(complete.split('\n\n[Output truncated')[0]).toMatch(/\.txt"$/);
    expect(Buffer.byteLength(complete)).toBeLessThanOrEqual(MAX_RESULT_BYTES);
  });

  it('gives actionable failures for invalid cwd and refuses to switch repository identity', async () => {
    const { cwd, git } = makeRepo();
    writeFileSync(join(cwd, 'file.txt'), 'tracked\n');
    git('add', '.'); git('commit', '-qm', 'initial');
    const empty = makeDirectory();
    const unrelated = makeRepo().cwd;
    for (const [inputCwd, code] of [
      ['absent', 'git_invalid_cwd'], ['file.txt', 'git_invalid_cwd'],
      [empty, 'git_cwd_outside_repository'], [unrelated, 'git_cwd_outside_repository'],
    ]) {
      const result = JSON.parse(await gitRead.execute({ operation: 'diff', cwd: inputCwd, diff_format: 'summary' }, { cwd }));
      expect(result).toMatchObject({ code, stage: 'resolve_cwd', hint: expect.stringContaining('linked worktree') });
    }
    for (const operation of ['diff', 'status']) {
      expect(JSON.parse(await gitRead.execute({ operation }, { cwd: empty })))
        .toMatchObject({ code: 'git_cwd_outside_repository', stage: 'resolve_cwd' });
    }

    const linked = join(empty, 'linked');
    git('worktree', 'add', '-qb', 'linked', linked);
    writeFileSync(join(linked, 'file.txt'), 'linked dirty\n');
    expect(await gitRead.execute({ operation: 'diff', cwd: linked, diff_format: 'summary' }, { cwd })).toContain('M\t"file.txt"');
  }, 15_000);
});
