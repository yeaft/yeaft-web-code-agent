import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fileEdit from '../../../../agent/yeaft/tools/file-edit.js';

describe('FileEdit line endings', () => {
  let cwd;
  let path;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'yeaft-file-edit-'));
    path = join(cwd, 'source.txt');
  });

  afterEach(() => rmSync(cwd, { recursive: true, force: true }));

  async function edit(content, old_string, new_string, replace_all = false) {
    writeFileSync(path, content);
    const result = JSON.parse(await fileEdit.execute({
      file_path: 'source.txt', old_string, new_string, replace_all,
    }, { cwd }));
    return { result, content: readFileSync(path, 'utf8') };
  }

  it.each([['CRLF', '\r\n', '\n'], ['LF', '\n', '\r\n']])(
    'matches the other newline style and writes the original %s',
    async (_, original, supplied) => {
      const { result, content } = await edit(
        ['before', '  old', '  last', 'after'].join(original),
        ['  old', '  last'].join(supplied),
        ['  new', '  extra', '  end'].join(supplied),
      );
      expect(result).toMatchObject({ success: true, replacements: 1 });
      expect(content).toBe(['before', '  new', '  extra', '  end', 'after'].join(original));
    },
  );

  it.each([
    ['LF on the last line', 'before\nold', 'new\r\nextra', 'before\nnew\nextra'],
    ['CRLF on a single-line match', 'old\r\nafter', 'new\nextra', 'new\r\nextra\r\nafter'],
    ['LF for files without any newline', 'old', 'new\r\nextra', 'new\nextra'],
  ])('preserves %s even when the search string has no newline', async (_, input, replacement, expected) => {
    const { result, content } = await edit(input, 'old', replacement);
    expect(result.success).toBe(true);
    expect(content).toBe(expected);
  });

  it('preserves mixed line endings both inside and outside the replaced span', async () => {
    const { result, content } = await edit(
      'head\nold\r\nmiddle\nlast\r\ntail\n',
      'old\nmiddle\nlast',
      'new\nextra\nend\nadded',
    );
    expect(result.success).toBe(true);
    expect(content).toBe('head\nnew\r\nextra\nend\nadded\r\ntail\n');
  });

  it('never matches only half of a CRLF, even if the LF half matches literally', async () => {
    const { result, content } = await edit('head\r\nold\r\ntail', '\nold', ' new');
    expect(result.success).toBe(true);
    expect(content).toBe('head new\r\ntail');

    const unchanged = await edit('old\r\ntail', 'old\r', 'new');
    expect(unchanged.result).toMatchObject({ errorEffect: 'none', error: expect.stringMatching(/not found/) });
    expect(unchanged.content).toBe('old\r\ntail');
  });

  it('prefers exact matches in a mixed file', async () => {
    const { result, content } = await edit('old\r\nend\nold\nend\n', 'old\nend', 'new\r\nend');
    expect(result).toMatchObject({ success: true, replacements: 1 });
    expect(content).toBe('old\r\nend\nnew\nend\n');
  });

  it('reports both normalized match positions unless replace_all is explicit', async () => {
    const input = '  old\r\nend\r\nseparator\n\told\r\nend\r\n';
    const single = await edit(input, 'old\nend', 'new\nend');
    expect(single.result).toMatchObject({
      errorEffect: 'none',
      error: expect.stringMatching(/not unique in "source\.txt".*line 1, column 3 and line 4, column 2/),
      hint: expect.stringMatching(/FileRead.*only if every/),
    });
    expect(single.content).toBe(input);

    const all = await edit(input, 'old\nend', 'new\nend', true);
    expect(all.result).toMatchObject({ success: true, replacements: 2 });
    expect(all.content).toBe('  new\r\nend\r\nseparator\n\tnew\r\nend\r\n');
  });

  it.each([
    ['newline-equivalent', 'a\r\na\r\na', 'a\na', 'x\r\na'],
    ['exact', 'a\na\na', 'a\na', 'x\na'],
  ])('rejects overlapping %s matches but keeps replace_all left to right', async (_, input, search, expected) => {
    const single = await edit(input, search, 'x');
    expect(single.result).toMatchObject({ errorEffect: 'none', error: expect.stringMatching(/not unique/) });
    expect(single.content).toBe(input);

    const all = await edit(input, search, 'x', true);
    expect(all.result).toMatchObject({ success: true, replacements: 1 });
    expect(all.content).toBe(expected);
  });

  it.each([
    ['indentation', 'old\r\n  end', 'old\n end'],
    ['a bare carriage return', 'old\rend', 'old\nend'],
  ])('does not relax differences in %s', async (_, input, search) => {
    const { result, content } = await edit(input, search, 'new');
    expect(result).toMatchObject({ errorEffect: 'none', error: expect.stringMatching(/not found/) });
    expect(content).toBe(input);
  });

  it('does not silently convert existing newlines in an EOL-only edit', async () => {
    const { result, content } = await edit('old\r\nend', 'old\r\nend', 'old\nend');
    expect(result).toMatchObject({ errorEffect: 'none', error: expect.stringMatching(/not change "source\.txt".*line endings.*omit the edit/) });
    expect(content).toBe('old\r\nend');
  });

  it('suggests rereading when a multiline edit is stale without echoing either text', async () => {
    const original = 'before\r\n  CURRENT_SECRET\r\n  end\r\n';
    const { result, content } = await edit(original, '  STALE_SECRET\n  end', '  REPLACEMENT_SECRET\n  end');
    expect(result).toMatchObject({
      errorEffect: 'none',
      error: expect.stringMatching(/not found in "source\.txt"/),
      hint: expect.stringMatching(/FileRead.*indentation.*display prefixes/),
    });
    expect(JSON.stringify(result)).not.toContain('SECRET');
    expect(content).toBe(original);
  });

  it('rejects identical input before looking up the file and bounds the path in the error', async () => {
    const file_path = `missing/${'x'.repeat(200)}.txt`;
    const result = JSON.parse(await fileEdit.execute({ file_path, old_string: 'old', new_string: 'old' }, { cwd }));
    expect(result).toMatchObject({ errorEffect: 'none', error: expect.stringMatching(/identical for "missing\/x+…".*omit the edit/) });
    expect(result.error).not.toContain(file_path);
  });
});
