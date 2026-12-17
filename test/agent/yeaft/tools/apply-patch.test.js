import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  mkdtempSync,
  symlinkSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import * as fsp from 'fs/promises';
const { mkdir: actualMkdir } = await vi.importActual('fs/promises');

vi.mock('fs/promises', async importOriginal => {
  const actual = await importOriginal();
  return { ...actual, mkdir: vi.fn(actual.mkdir) };
});
import { tmpdir } from 'node:os';
import applyPatch from '../../../../agent/yeaft/tools/apply-patch.js';
import { projectDocPathHintsFromToolCall } from '../../../../agent/yeaft/sessions/project-doc.js';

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

  it('identifies invalid unified ranges without echoing hunk text', async () => {
    const file = join(cwd, 'source.txt');
    writeFileSync(file, 'original\n');
    const patch = ['--- a/source.txt', '+++ b/source.txt', '@@ -1,2 +1 @@', '-SECRET', '+changed'].join('\n');
    const result = parseResult(await applyPatch.execute({ patch }, { cwd }));
    expect(result).toMatchObject({ errorEffect: 'none', error: expect.stringMatching(/source\.txt.*hunk at patch line 3.*line counts.*bare @@/) });
    expect(result.error).not.toContain('SECRET');
    expect(readFileSync(file, 'utf8')).toBe('original\n');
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

  it.skipIf(process.platform === 'win32')('keeps POSIX filenames containing colons valid in unified diffs', async () => {
    await fsp.mkdir(join(cwd, 'src'));
    const path = join(cwd, 'src', 'a:b.txt');
    writeFileSync(path, 'old\n');
    const result = parseResult(await applyPatch.execute({
      patch: '--- a/src/a:b.txt\n+++ b/src/a:b.txt\n@@ -1 +1 @@\n-old\n+new\n',
    }, { cwd }));
    expect(result.success).toBe(true);
    expect(readFileSync(path, 'utf8')).toBe('new\n');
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

    it('preserves CRLF line endings and supports bare blank context lines and End of File', async () => {
      const file = join(cwd, 'win.txt');
      writeFileSync(file, 'alpha\r\n\r\nbeta\r\ngamma\r\n');

      const result = parseResult(await applyPatch.execute({
        patch: [
          '*** Begin Patch',
          '*** Update File: win.txt',
          '@@',
          ' alpha',
          '',
          '-beta',
          '+BETA',
          '@@',
          ' gamma',
          '+delta',
          '*** End of File',
          '*** End Patch',
        ].join('\n'),
      }, { cwd }));

      expect(result.success).toBe(true);
      expect(readFileSync(file, 'utf8')).toBe('alpha\r\n\r\nBETA\r\ngamma\r\ndelta\r\n');
    });

    it('preserves an unterminated context line when inserting after it', async () => {
      const file = join(cwd, 'eof.txt');
      writeFileSync(file, 'head\r\nlast');
      const result = parseResult(await applyPatch.execute({
        patch: '*** Begin Patch\n*** Update File: eof.txt\n@@\n last\n+added\n*** End Patch\n',
      }, { cwd }));
      expect(result.success).toBe(true);
      expect(readFileSync(file, 'utf8')).toBe('head\r\nlast\r\nadded');
    });

    it.each([
      ['*** Update File: file.txt\n-old\n+new', /Begin Patch/],
      ['*** Begin Patch\n*** Update File: file.txt\n@@\n-old\n+new\n*** End of File\n*** End Patch', /end of file/i],
      ['*** Begin Patch\n*** Update File: file.txt\n@@\n- old\n+new\n*** End Patch', /context not found/i],
      ['*** Begin Patch\n*** Update File: file.txt\n@@ old\n-old\n+new\n*** End Patch', /context not found/i],
    ])('rejects malformed or stale context without guessing the edit location (%s)', async (patch, error) => {
      const file = join(cwd, 'file.txt');
      writeFileSync(file, 'old\nnext\n');
      const result = parseResult(await applyPatch.execute({ patch }, { cwd }));
      expect(result.errorEffect).toBe('none');
      expect(result.error).toMatch(error);
      expect(readFileSync(file, 'utf8')).toBe('old\nnext\n');
    });

    it('extracts actual patch targets for scoped project rules, not lines in the patch body', () => {
      const patch = [
        '*** Begin Patch',
        '*** Update File: web/components/Panel.js',
        '--- agent/not-a-target.js',
        '+++ test/not-a-target.js',
        '*** Add File: a/real-file.js',
        '+content',
        '*** End Patch',
      ].join('\n');
      expect(projectDocPathHintsFromToolCall('ApplyPatch', { patch })).toEqual([
        'web/components/Panel.js', 'a/real-file.js',
      ]);
    });

    it('checks separate context blocks in order and counts only edits, preserving line endings', async () => {
      const file = join(cwd, 'guard.txt');
      writeFileSync(file, 'old\r\nsection\r\ngap\nold\r\ntail');
      const patch = ['*** Begin Patch', '*** Update File: guard.txt', '@@', ' section', '@@', '-old', '+new', '@@', ' tail', '*** End Patch'].join('\n');
      const result = parseResult(await applyPatch.execute({ patch }, { cwd }));
      expect(result.results).toEqual([{ file: 'guard.txt', success: true, hunks: 1 }]);
      expect(readFileSync(file, 'utf8')).toBe('old\r\nsection\r\ngap\nnew\r\ntail');
      writeFileSync(file, 'section\nsection\nold\ntail');
      const ambiguous = parseResult(await applyPatch.execute({ patch }, { cwd }));
      expect(ambiguous.error).toMatch(/Ambiguous patch hunk/);
      expect(readFileSync(file, 'utf8')).toBe('section\nsection\nold\ntail');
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

    it.each([
      ['an empty hunk', ['@@', '-two', '+TWO', '@@'], /no additions or deletions.*second\.txt.*patch line 8.*omit this hunk/],
      ['only context', ['@@', ' two'], /no additions or deletions/],
      ['stale context', ['@@', ' stale', '@@', '-two', '+TWO'], /context not found/],
      ['overlapping context', ['@@', ' two', '@@', '-two', '+TWO'], /context not found/],
      ['a byte-identical replacement', ['@@', '-two', '+two'], /second\.txt.*would not change the file.*patch line 5/],
    ])('does not create an earlier file when a later block has %s', async (_, second, error) => {
      writeFileSync(join(cwd, 'second.txt'), 'two\r\n');
      const patch = [
        '*** Begin Patch', '*** Add File: nested/first.txt', '+content',
        '*** Update File: second.txt', ...second, '*** End Patch',
      ].join('\n');
      const result = parseResult(await applyPatch.execute({ patch }, { cwd }));
      expect(result.errorEffect).toBe('none');
      expect(result.error).toMatch(error);
      expect(fsp.mkdir).not.toHaveBeenCalled();
      expect(readdirSync(cwd)).toEqual(['second.txt']);
      expect(readFileSync(join(cwd, 'second.txt'), 'utf8')).toBe('two\r\n');
    });

    it.each([
      ['nested', './nested/child.txt'],
      ['./nested/child.txt', 'nested'],
      ['Nested', './nested/child.txt'],
      ['Résumé', 're\u0301sume\u0301/child.txt'],
      ['Notes.txt', 'notes.txt'],
      ['Straße', 'STRAẞE/child.txt'],
      ['Straße', 'STRASSE/child.txt'],
    ])(
      'rejects portable target conflicts before any write (%s, %s)', async (first, second) => {
        const marker = join(cwd, 'marker.txt');
        writeFileSync(marker, 'old\n');
        const patch = [
          '*** Begin Patch', '*** Update File: marker.txt', '-old', '+new',
          `*** Add File: ${first}`, '+first',
          `*** Add File: ${second}`, '+second', '*** End Patch',
        ].join('\n');
        const result = parseResult(await applyPatch.execute({ patch }, { cwd }));
        expect(result.errorEffect).toBe('none');
        expect(result.error).toMatch(/conflicting patch targets/i);
        expect(readFileSync(marker, 'utf8')).toBe('old\n');
        expect(readdirSync(cwd)).toEqual(['marker.txt']);
      },
    );

    it('rejects whitespace at the edge of a context header path instead of writing to a different file', async () => {
      const marker = join(cwd, 'marker.txt');
      writeFileSync(marker, 'old\n');
      const patch = ['*** Begin Patch', '*** Update File: marker.txt ', '-old', '+new', '*** End Patch'].join('\n');
      const result = parseResult(await applyPatch.execute({ patch }, { cwd }));
      expect(result.errorEffect).toBe('none');
      expect(result.error).toMatch(/whitespace/i);
      expect(readFileSync(marker, 'utf8')).toBe('old\n');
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
