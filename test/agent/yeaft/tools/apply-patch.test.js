import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, symlinkSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as fsp from 'fs/promises';
const { mkdir: actualMkdir } = await vi.importActual('fs/promises');

vi.mock('fs/promises', async importOriginal => {
  const actual = await importOriginal();
  return { ...actual, mkdir: vi.fn(actual.mkdir) };
});
import { tmpdir } from 'node:os';
import applyPatch from '../../../../agent/yeaft/tools/apply-patch.js';
function parseResult(output) {
  return JSON.parse(output);
}

describe('ApplyPatch', () => {
  let cwd;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'yeaft-apply-patch-'));
  });

  afterEach(() => {
    vi.resetAllMocks();
    fsp.mkdir.mockImplementation(actualMkdir);
    rmSync(cwd, { recursive: true, force: true });
  });

  it('prevalidates every file before writing any file', async () => {
    const first = join(cwd, 'first.txt');
    const second = join(cwd, 'second.txt');
    writeFileSync(first, 'one\n');
    writeFileSync(second, 'actual\n');

    const result = parseResult(await applyPatch.execute({
      patch: [
        '--- a/first.txt',
        '+++ b/first.txt',
        '@@ -1 +1 @@',
        '-one',
        '+ONE',
        '--- a/second.txt',
        '+++ b/second.txt',
        '@@ -1 +1 @@',
        '-stale',
        '+SECOND',
        '',
      ].join('\n'),
    }, { cwd }));

    expect(result.errorEffect).toBe('none');
    expect(result.error).toMatch(/file line 1.*second\.txt.*hunk at patch line 8.*FileRead/);
    expect(result.error).not.toMatch(/stale|actual/);
    expect(fsp.mkdir).not.toHaveBeenCalled();
    expect(readFileSync(first, 'utf8')).toBe('one\n');
    expect(readFileSync(second, 'utf8')).toBe('actual\n');
  });

  it.skipIf(process.platform === 'win32')('rejects target and ancestor symlinks without changing any source', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'yeaft-patch-outside-'));
    try {
      writeFileSync(join(outside, 'victim'), 'old\n');
      symlinkSync(outside, join(cwd, 'link'));
      symlinkSync(join(outside, 'victim'), join(cwd, 'file-link'));
      for (const file of ['link/victim', 'file-link']) {
        const result = parseResult(await applyPatch.execute({
          patch: `--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-old\n+new\n`,
        }, { cwd }));
        expect(result.errorEffect).toBe('none');
        expect(result.error).toMatch(/Symbolic link/);
        expect(readFileSync(join(outside, 'victim'), 'utf8')).toBe('old\n');
      }
    } finally { rmSync(outside, { recursive: true, force: true }); }
  });

  describe('Codex context-anchored patch format', () => {
    it('applies multi-file updates and new files without line numbers', async () => {
      const target = join(cwd, 'src', 'math.js');
      await fsp.mkdir(join(cwd, 'src'), { recursive: true });
      writeFileSync(target, [
        'export function add(a, b) {',
        '  return a + b;',
        '}',
        '',
        'export function mul(a, b) {',
        '  return a * b;',
        '}',
        '',
      ].join('\n'));

      const result = parseResult(await applyPatch.execute({
        patch: [
          '*** Begin Patch',
          '*** Update File: src/math.js',
          '@@ export function add(a, b) {',
          '-  return a + b;',
          '+  return Number(a) + Number(b);',
          ' }',
          '@@ export function mul(a, b) {',
          '-  return a * b;',
          '+  return Number(a) * Number(b);',
          ' }',
          '*** Add File: src/sub.js',
          '+export function sub(a, b) {',
          '+  return a - b;',
          '+}',
          '*** End Patch',
        ].join('\n'),
      }, { cwd }));

      expect(result.success).toBe(true);
      expect(result.results).toEqual([
        { file: 'src/math.js', success: true, hunks: 2 },
        { file: 'src/sub.js', success: true, hunks: 1 },
      ]);
      expect(readFileSync(target, 'utf8')).toBe([
        'export function add(a, b) {',
        '  return Number(a) + Number(b);',
        '}',
        '',
        'export function mul(a, b) {',
        '  return Number(a) * Number(b);',
        '}',
        '',
      ].join('\n'));
      expect(readFileSync(join(cwd, 'src', 'sub.js'), 'utf8')).toBe(
        'export function sub(a, b) {\n  return a - b;\n}\n',
      );
    });

    it('rejects ambiguous context matches without modifying the file', async () => {
      const file = join(cwd, 'dup.js');
      writeFileSync(file, 'return 1;\nfoo();\nreturn 1;\n');

      const result = parseResult(await applyPatch.execute({
        patch: [
          '*** Begin Patch',
          '*** Update File: dup.js',
          '@@',
          '-return 1;',
          '+return 2;',
          '*** End Patch',
        ].join('\n'),
      }, { cwd }));

      expect(result.errorEffect).toBe('none');
      expect(result.error).toMatch(/Ambiguous patch hunk.*file lines 1 and 3.*dup\.js.*hunk at patch line 3.*exact context/);
      expect(readFileSync(file, 'utf8')).toBe('return 1;\nfoo();\nreturn 1;\n');
    });

    it('prevalidates all Codex files before writing and rejects unsupported delete/rename/escape/truncated patches', async () => {
      const first = join(cwd, 'first.txt');
      const second = join(cwd, 'second.txt');
      writeFileSync(first, 'one\n');
      writeFileSync(second, 'two\n');

      const stale = parseResult(await applyPatch.execute({
        patch: [
          '*** Begin Patch',
          '*** Update File: first.txt',
          '@@',
          '-one',
          '+ONE',
          '*** Update File: second.txt',
          '@@',
          '-missing',
          '+TWO',
          '*** End Patch',
        ].join('\n'),
      }, { cwd }));
      expect(stale.errorEffect).toBe('none');
      expect(stale.error).toMatch(/context not found.*second\.txt.*hunk at patch line 7.*FileRead/);
      expect(stale.error).not.toContain('missing');
      expect(readFileSync(first, 'utf8')).toBe('one\n');

      const del = parseResult(await applyPatch.execute({
        patch: '*** Begin Patch\n*** Delete File: first.txt\n*** End Patch\n',
      }, { cwd }));
      expect(del.errorEffect).toBe('none');
      expect(del.error).toMatch(/deletion patches are not supported/i);

      const move = parseResult(await applyPatch.execute({
        patch: '*** Begin Patch\n*** Update File: first.txt\n*** Move to: moved.txt\n@@\n-one\n+ONE\n*** End Patch\n',
      }, { cwd }));
      expect(move.errorEffect).toBe('none');
      expect(move.error).toMatch(/rename patches are not supported/i);

      const escape = parseResult(await applyPatch.execute({
        patch: '*** Begin Patch\n*** Update File: ../escape.txt\n@@\n-a\n+b\n*** End Patch\n',
      }, { cwd }));
      expect(escape.errorEffect).toBe('none');
      expect(escape.error).toMatch(/escapes the working directory/i);
      expect(escape.hint).toContain(cwd);
      expect(escape.hint).toContain('FileEdit');

      const truncated = parseResult(await applyPatch.execute({
        patch: '*** Begin Patch\n*** Update File: first.txt\n@@\n-one\n+ONE\n',
      }, { cwd }));
      expect(truncated.errorEffect).toBe('none');
      expect(truncated.error).toMatch(/Missing \*\*\* End Patch/);
      expect(readFileSync(first, 'utf8')).toBe('one\n');
    });
  });

});
