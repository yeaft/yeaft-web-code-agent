import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { matchesSnapshot } from '../../../../agent/yeaft/tools/file-snapshot.js';
import fileEdit from '../../../../agent/yeaft/tools/file-edit.js';
import fileRead from '../../../../agent/yeaft/tools/file-read.js';

vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal();
  return { ...fs, open: vi.fn(fs.open) };
});
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal();
  return { ...fs, renameSync: vi.fn(fs.renameSync) };
});

describe('FileEdit', () => {
  let cwd;
  let path;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'yeaft-file-edit-'));
    path = join(cwd, 'source.txt');
  });

  afterEach(() => {
    vi.resetAllMocks();
    rmSync(cwd, { recursive: true, force: true });
  });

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

  const replacement = (old_string, new_string, replace_all) => ({ old_string, new_string, replace_all });
  const run = async (input, ctx = {}) => JSON.parse(await fileEdit.execute({ file_path: path, ...input }, { cwd, ...ctx }));
  const version = async () => /observed version: ([a-f0-9]{16})\./.exec(await fileRead.execute({ file_path: path, limit: 1 }, { cwd }))[1];

  it('applies unsorted edits and replace_all against the same original snapshot', async () => {
    writeFileSync(path, 'A|B|B|C');
    const result = await run({ edits: [replacement('C', ''), replacement('A', 'B'), replacement('B', 'A', true)] });
    expect(result).toMatchObject({ success: true, replacements: 4 });
    expect(readFileSync(path, 'utf8')).toBe('B|A|A|');
    expect(renameSync).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('.yeaft-edit-'), path);
    expect(readdirSync(cwd)).toEqual(['source.txt']);
  });

  it.each([
    ['overlap', [replacement('A', 'D'), replacement('B\nC', 'X'), replacement('C', 'Y')], /edits\[1\].*edits\[2\].*overlap/],
    ['missing', [replacement('A', 'Z'), replacement('Z', 'X')], /edits\[1\].*not found/],
    ['ambiguous', [replacement('A', 'Z'), replacement('B', 'X')], /edits\[1\].*not unique/],
    ['duplicate', [replacement('A', 'Z'), replacement('A', 'Z')], /edits\[0\].*edits\[1\].*overlap/],
    ['normalized no-op', [replacement('A', 'Z'), replacement('B\r\nC', 'B\nC')], /edits\[1\].*would not change/],
  ])('leaves the original unchanged on %s', async (_, edits, error) => {
    const source = 'A B\r\nC B';
    writeFileSync(path, source);
    expect(await run({ edits })).toMatchObject({ errorEffect: 'none', error: expect.stringMatching(error) });
    expect(readFileSync(path, 'utf8')).toBe(source);
    expect(readdirSync(cwd)).toEqual(['source.txt']);
  });

  it('preserves each match’s local CRLF/LF independently and retains the BOM', async () => {
    writeFileSync(path, '\uFEFFa\r\nend\r\nb\nend\n');
    expect(await run({ edits: [replacement('b\r\nend', 'x\r\nextra\r\nend'), replacement('a\nend', 'y\nextra\nend')] }))
      .toMatchObject({ success: true, replacements: 2 });
    expect(readFileSync(path, 'utf8')).toBe('\uFEFFy\r\nextra\r\nend\r\nx\nextra\nend\n');
  });

  it('checks the observed whole-file version from a partial FileRead', async () => {
    writeFileSync(path, 'A\r\n未\r\n');
    const expected_version = await version();
    writeFileSync(path, 'A\r\n来\r\n');
    const edits = [replacement('A', 'B')];
    expect(await run({ edits, expected_version })).toMatchObject({ errorEffect: 'none', error: expect.stringMatching(/version.*changed/i) });
    expect(readFileSync(path, 'utf8')).toBe('A\r\n来\r\n');
    expect(await run({ edits, expected_version: await version() })).toMatchObject({ success: true });
  });

  it.each([
    [{ edits: [], old_string: 'A', new_string: 'B' }, /either/],
    [{ edits: [] }, /non-empty/],
    [{ edits: [{ old_string: '', new_string: 'B' }] }, /edits\[0\].*old_string/],
    [{ edits: [{ old_string: 'A', new_string: 'B', replace_all: 'false' }] }, /edits\[0\].*replace_all/],
    [{ old_string: 'A', new_string: 'B', expected_version: 'bad' }, /expected_version/],
  ])('rejects malformed input before accessing the file (%j)', async (input, error) => {
    expect(await run(input)).toMatchObject({ errorEffect: 'none', error: expect.stringMatching(error) });
    expect(readdirSync(cwd)).toEqual([]);
  });

  it('rechecks the same descriptor across chunk boundaries on metadata drift', async () => {
    const bytes = Buffer.alloc(65537, 65);
    writeFileSync(path, bytes);
    const handle = await open(path, 'r');
    try {
      expect(await matchesSnapshot(handle, bytes)).toBe(true);
      bytes[65536] = 66;
      expect(await matchesSnapshot(handle, bytes)).toBe(false);
      expect(await matchesSnapshot(handle, bytes.subarray(0, 65536))).toBe(false);
    } finally { await handle.close(); }
  });

  it('bounds plans before repeated replacements amplify the input', async () => {
    writeFileSync(path, 'A'.repeat(1000));
    expect(await run({ edits: Array(129).fill(replacement('A', 'B')) })).toHaveProperty('error');
    expect(await run({ edits: [replacement('A', 'X'.repeat(40000), true)] })).toHaveProperty('error');
    expect(readFileSync(path, 'utf8')).toBe('A'.repeat(1000));
    expect(renameSync).not.toHaveBeenCalled();
  });

  it('does not let concurrent FileEdit calls overwrite an already committed snapshot', async () => {
    writeFileSync(path, 'A B');
    const originalOpen = open.getMockImplementation();
    const { promise, resolve } = Promise.withResolvers();
    let stages = 0;
    open.mockImplementation(async (name, ...args) => {
      const handle = await originalOpen(name, ...args);
      if (name.includes('.yeaft-edit-')) {
        if (++stages === 2) resolve();
        await promise;
      }
      return handle;
    });
    const outcomes = await Promise.all([run({ edits: [replacement('A', 'X')] }), run({ edits: [replacement('B', 'Y')] })]);
    expect(outcomes.filter(o => o.success)).toHaveLength(1);
    expect(outcomes.filter(o => !o.success)).toEqual([expect.objectContaining({ errorEffect: 'none', error: expect.stringMatching(/changed during/) })]);
    expect(['X B', 'A Y']).toContain(readFileSync(path, 'utf8'));
    expect(renameSync).toHaveBeenCalledTimes(1);
    expect(readdirSync(cwd)).toEqual(['source.txt']);
  });

  it('detects an external write after staging and cleans up without overwriting it', async () => {
    writeFileSync(path, 'A B');
    const originalOpen = open.getMockImplementation();
    open.mockImplementation(async (name, ...args) => {
      const handle = await originalOpen(name, ...args);
      if (name.includes('.yeaft-edit-')) writeFileSync(path, 'A C');
      return handle;
    });
    expect(await run({ edits: [replacement('A', 'X')] })).toMatchObject({ errorEffect: 'none', error: expect.stringMatching(/changed during/) });
    expect(readFileSync(path, 'utf8')).toBe('A C');
    expect(readdirSync(cwd)).toEqual(['source.txt']);
  });

  it('keeps the original and removes the staging file when atomic rename fails', async () => {
    writeFileSync(path, 'A');
    renameSync.mockImplementationOnce(() => { throw Object.assign(new Error('write denied'), { code: 'EACCES' }); });
    expect(await run({ edits: [replacement('A', 'B')] })).toMatchObject({ errorEffect: 'none', error: expect.stringMatching(/write denied/) });
    expect(readFileSync(path, 'utf8')).toBe('A');
    expect(readdirSync(cwd)).toEqual(['source.txt']);
  });

  it('does not publish staged content after cancellation', async () => {
    writeFileSync(path, 'A');
    const abort = new AbortController();
    const originalOpen = open.getMockImplementation();
    open.mockImplementation(async (name, ...args) => {
      const handle = await originalOpen(name, ...args);
      if (name.includes('.yeaft-edit-')) abort.abort();
      return handle;
    });
    expect(await run({ edits: [replacement('A', 'B')] }, { signal: abort.signal })).toMatchObject({ errorEffect: 'none' });
    expect(renameSync).not.toHaveBeenCalled();
    expect(readFileSync(path, 'utf8')).toBe('A');
    expect(readdirSync(cwd)).toEqual(['source.txt']);
  });

  it('does not split hard links or rewrite malformed UTF-8 outside a match', async () => {
    const bytes = Buffer.from([0x41, 0xff]);
    writeFileSync(path, bytes);
    const alias = join(cwd, 'alias.txt');
    linkSync(path, alias);
    expect(await run(replacement('A', 'B'))).toMatchObject({ errorEffect: 'none', error: expect.stringMatching(/hard links/) });
    expect(readFileSync(alias)).toEqual(bytes);
    rmSync(alias);
    expect(await run(replacement('A', 'B'))).toMatchObject({ errorEffect: 'none', error: expect.stringMatching(/valid UTF-8/) });
    expect(readFileSync(path)).toEqual(bytes);
  });

  it('preserves write permissions and does not bypass a read-only target by renaming over it', async () => {
    writeFileSync(path, 'A');
    chmodSync(path, 0o751);
    const mode = lstatSync(path).mode;
    expect(await run({ edits: [replacement('A', 'B')] })).toMatchObject({ success: true });
    expect(lstatSync(path).mode).toBe(mode);
    chmodSync(path, 0o444);
    try {
      expect(await run({ edits: [replacement('B', 'X')] })).toMatchObject({ errorEffect: 'none' });
      expect(readFileSync(path, 'utf8')).toBe('B');
    } finally {
      chmodSync(path, 0o600);
    }
  });

  it('refuses a final symlink without replacing it or changing its referent', async ({ skip }) => {
    const referent = join(cwd, 'referent.txt');
    writeFileSync(referent, 'A');
    try {
      symlinkSync(referent, path, 'file');
    } catch (error) {
      if (process.platform === 'win32' && error.code === 'EPERM') return skip();
      throw error;
    }
    expect(await run({ edits: [replacement('A', 'B')] })).toMatchObject({ errorEffect: 'none', error: expect.stringMatching(/symbolic link/) });
    expect(lstatSync(path).isSymbolicLink()).toBe(true);
    expect(readFileSync(referent, 'utf8')).toBe('A');
  });

  it('supports a directory alias (including Windows workspace junctions)', async () => {
    mkdirSync(join(cwd, 'real'));
    symlinkSync(join(cwd, 'real'), join(cwd, 'alias'), 'junction');
    const file_path = join(cwd, 'alias', 'file.txt');
    writeFileSync(file_path, 'A');
    expect(await run({ file_path, ...replacement('A', 'B') })).toMatchObject({ success: true, path: file_path, replacements: 1 });
    expect(readFileSync(join(cwd, 'real', 'file.txt'), 'utf8')).toBe('B');
  });
});
