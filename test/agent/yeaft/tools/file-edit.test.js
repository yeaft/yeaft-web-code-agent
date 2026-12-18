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
});
