import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { open, statfs } from 'node:fs/promises';
import { constants } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { matchesSnapshot } from '../../../../agent/yeaft/tools/file-snapshot.js';
import fileEdit from '../../../../agent/yeaft/tools/file-edit.js';
import fileRead from '../../../../agent/yeaft/tools/file-read.js';
import { ToolRegistry } from '../../../../agent/yeaft/tools/registry.js';

vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal();
  // Keep descriptor-phase tests on the ordinary path even if /tmp is OverlayFS.
  return { ...fs, open: vi.fn(fs.open), statfs: vi.fn(async () => ({ type: 0 })) };
});
describe('FileEdit', () => {
  let cwd;
  let path;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'yeaft-file-edit-'));
    path = join(cwd, 'source.txt');
  });

  afterEach(() => {
    vi.useRealTimers();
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
  const runRegistered = async input => JSON.parse(await new ToolRegistry().register(fileEdit)
    .execute('FileEdit', { file_path: path, ...input }, { cwd }));
  const version = async () => /observed version: ([a-f0-9]{16})\./.exec(await fileRead.execute({ file_path: path, limit: 1 }, { cwd }))[1];
  function onOpen(hook) {
    const originalOpen = open.getMockImplementation();
    open.mockImplementation(async (name, ...args) => {
      const handle = await originalOpen(name, ...args);
      hook(handle);
      return handle;
    });
  }

  it.runIf(process.platform === 'linux')('permits only ctime drift on OverlayFS copy-up, never a changed writable snapshot', async () => {
    statfs.mockResolvedValue({ type: 0x794c7630 });
    const originalOpen = open.getMockImplementation();
    let mismatch = false;
    open.mockImplementation(async (name, flags) => {
      const handle = await originalOpen(name, flags);
      if (flags & constants.O_RDWR) {
        // Force a real metadata-only ctime tick on writable open, even on tmpfs.
        const before = lstatSync(name, { bigint: true });
        await new Promise(resolve => setTimeout(resolve, 10));
        chmodSync(name, Number(before.mode & 0o777n));
        expect(lstatSync(name, { bigint: true }).ctimeNs).not.toEqual(before.ctimeNs);
        if (mismatch) {
          const read = handle.read.bind(handle);
          vi.spyOn(handle, 'read').mockImplementation(async (...args) => {
            const result = await read(...args);
            if (result.bytesRead) result.buffer[0] ^= 1;
            return result;
          });
        }
      }
      return handle;
    });
    writeFileSync(path, 'A');
    expect(await run({ edits: [replacement('A', 'B')], expected_version: await version() })).toMatchObject({ success: true });
    mismatch = true;
    expect(await run(replacement('B', 'C'))).toMatchObject({ errorEffect: 'none', error: expect.stringMatching(/changed during/) });
    expect(readFileSync(path, 'utf8')).toBe('B');
  });

  it('applies unsorted edits and replace_all against the same original snapshot', async () => {
    writeFileSync(path, 'A|B|B|C');
    const identity = lstatSync(path, { bigint: true });
    let write;
    let truncate;
    onOpen(handle => {
      write = vi.spyOn(handle, 'write');
      truncate = vi.spyOn(handle, 'truncate');
    });
    const result = await run({ edits: [replacement('C', ''), replacement('A', 'B'), replacement('B', 'A', true)] });
    expect(result).toMatchObject({ success: true, replacements: 4 });
    expect(readFileSync(path, 'utf8')).toBe('B|A|A|');
    expect(open).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledExactlyOnceWith(Buffer.from('B|A|A|'), 0, 6, 0);
    expect(truncate).toHaveBeenCalledExactlyOnceWith(6);
    expect(lstatSync(path, { bigint: true })).toMatchObject({ dev: identity.dev, ino: identity.ino });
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

  it('ignores a registered batch’s top-level false without overriding per-edit replace_all', async () => {
    writeFileSync(path, 'A B B');
    expect(await runRegistered({ edits: [replacement('A', 'X'), replacement('B', 'Y', true)], replace_all: false }))
      .toMatchObject({ success: true, replacements: 3 });
    expect(readFileSync(path, 'utf8')).toBe('X Y Y');
  });

  it.each([
    [{ edits: [replacement('A', 'B')], old_string: 'A', replace_all: false }, /either/],
    [{ edits: [replacement('A', 'B')], new_string: 'B', replace_all: false }, /either/],
    [{ edits: [replacement('A', 'B')], replace_all: true }, /top-level replace_all/],
    [{ edits: [replacement('A', 'B')], replace_all: 'false' }, /top-level replace_all/],
    [{ edits: [] }, /non-empty/],
    [{ edits: [{ old_string: '', new_string: 'B' }] }, /edits\[0\].*old_string/],
    [{ edits: [{ old_string: 'A', new_string: 'B', replace_all: 'false' }] }, /edits\[0\].*replace_all/],
    [{ old_string: 'A', new_string: 'B', expected_version: 'bad' }, /expected_version/],
  ])('rejects malformed input before accessing the file (%j)', async (input, error) => {
    expect(await run(input)).toMatchObject({ errorEffect: 'none', error: expect.stringMatching(error) });
    expect(open).not.toHaveBeenCalled();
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
    let write;
    onOpen(handle => { write = vi.spyOn(handle, 'write'); });
    expect(await run({ edits: Array(129).fill(replacement('A', 'B')) })).toHaveProperty('error');
    expect(await run({ edits: [replacement('A', 'X'.repeat(40000), true)] })).toHaveProperty('error');
    expect(readFileSync(path, 'utf8')).toBe('A'.repeat(1000));
    expect(write).not.toHaveBeenCalled();
  });

  it('bounds aggregate searches even when every edit has only one small match', async () => {
    const source = `${'x'.repeat(2 * 1024 * 1024)}${Array.from({ length: 40 }, (_, i) => `|${i}|`).join('')}`;
    writeFileSync(path, source);
    const edits = Array.from({ length: 40 }, (_, i) => replacement(`|${i}|`, 'Y'));
    expect(await run({ edits })).toMatchObject({ errorEffect: 'none', error: expect.stringMatching(/search budget/) });
    expect(readFileSync(path, 'utf8')).toBe(source);
  });

  it('does not let concurrent FileEdit calls overwrite an already committed snapshot', async () => {
    writeFileSync(path, 'A B');
    const { promise, resolve } = Promise.withResolvers();
    let snapshots = 0;
    const writes = [];
    onOpen(handle => {
      writes.push(vi.spyOn(handle, 'write'));
      const stat = handle.stat.bind(handle);
      const statSpy = vi.spyOn(handle, 'stat').mockImplementation(async (...args) => {
        const current = await stat(...args);
        // Each caller has read its original bytes before either may commit.
        if (statSpy.mock.calls.length === 2) {
          if (++snapshots === 2) resolve();
          await promise;
        }
        return current;
      });
    });
    const outcomes = await Promise.all([run({ edits: [replacement('A', 'X')] }), run({ edits: [replacement('B', 'Y')] })]);
    expect(outcomes.filter(o => o.success)).toHaveLength(1);
    expect(outcomes.filter(o => !o.success)).toEqual([expect.objectContaining({ errorEffect: 'none', error: expect.stringMatching(/changed during/) })]);
    expect(['X B', 'A Y']).toContain(readFileSync(path, 'utf8'));
    expect(writes.flatMap(write => write.mock.calls)).toHaveLength(1);
    expect(readdirSync(cwd)).toEqual(['source.txt']);
  });

  function afterSnapshot(action) {
    let write;
    onOpen(handle => {
      write = vi.spyOn(handle, 'write');
      const stat = handle.stat.bind(handle);
      const statSpy = vi.spyOn(handle, 'stat').mockImplementation(async (...args) => {
        const current = await stat(...args);
        if (statSpy.mock.calls.length === 2) await action();
        return current;
      });
    });
    return () => write;
  }

  it('does not overwrite an external write after reading the snapshot', async () => {
    writeFileSync(path, 'A B');
    const write = afterSnapshot(() => writeFileSync(path, 'A C'));
    expect(await run({ edits: [replacement('A', 'X')] })).toMatchObject({ errorEffect: 'none', error: expect.stringMatching(/changed during/) });
    expect(write()).not.toHaveBeenCalled();
    expect(readFileSync(path, 'utf8')).toBe('A C');
  });

  it('refuses a replaced path after opening the original', async () => {
    const moved = join(cwd, 'moved.txt');
    writeFileSync(path, 'A B');
    const write = afterSnapshot(() => {
      renameSync(path, moved);
      writeFileSync(path, 'A C');
    });
    expect(await run(replacement('A', 'X'))).toMatchObject({ errorEffect: 'none', error: expect.stringMatching(/changed during/) });
    expect(write()).not.toHaveBeenCalled();
    expect(readFileSync(path, 'utf8')).toBe('A C');
    expect(readFileSync(moved, 'utf8')).toBe('A B');
  });

  it('restores the old content and size after a partial write, but reports unknown effects', async () => {
    writeFileSync(path, 'A');
    onOpen(handle => {
      const write = handle.write.bind(handle);
      vi.spyOn(handle, 'write')
        .mockImplementationOnce((bytes, offset, _length, position) => write(bytes, offset, 2, position))
        .mockRejectedValueOnce(new Error('write denied'));
    });
    expect(await run({ edits: [replacement('A', 'B C')] })).toMatchObject({
      errorEffect: 'unknown', error: expect.stringMatching(/write denied.*Restored original bytes/),
    });
    expect(readFileSync(path, 'utf8')).toBe('A');
    expect(readdirSync(cwd)).toEqual(['source.txt']);
  });

  it('reports failed restoration after an I/O error', async () => {
    writeFileSync(path, 'AB');
    onOpen(handle => {
      const write = handle.write.bind(handle);
      vi.spyOn(handle, 'truncate').mockRejectedValue(new Error('size update denied'));
      vi.spyOn(handle, 'write').mockImplementationOnce(write)
        .mockRejectedValueOnce(new Error('restore write denied'));
    });
    expect(await run(replacement('AB', 'C'))).toMatchObject({
      errorEffect: 'unknown', error: expect.stringMatching(/size update denied.*Restoring.*failed.*restore write denied/),
    });
    expect(readFileSync(path, 'utf8')).toBe('CB');
  });

  it('does not write after cancellation during preflight', async () => {
    writeFileSync(path, 'A');
    const abort = new AbortController();
    const write = afterSnapshot(() => abort.abort());
    expect(await run({ edits: [replacement('A', 'B')] }, { signal: abort.signal })).toMatchObject({ errorEffect: 'none' });
    expect(write()).not.toHaveBeenCalled();
    expect(readFileSync(path, 'utf8')).toBe('A');
  });

  it('does not commit after reporting a timeout during preflight', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    writeFileSync(path, 'A');
    const pending = Promise.withResolvers();
    const entered = Promise.withResolvers();
    const closed = Promise.withResolvers();
    let write;
    onOpen(handle => {
      const read = handle.read.bind(handle);
      const close = handle.close.bind(handle);
      write = vi.spyOn(handle, 'write');
      vi.spyOn(handle, 'read').mockImplementationOnce(async (...args) => {
        entered.resolve();
        await pending.promise;
        return read(...args);
      });
      vi.spyOn(handle, 'close').mockImplementation(async () => {
        await close();
        closed.resolve();
      });
    });
    const running = runRegistered(replacement('A', 'B'));
    await entered.promise;
    await vi.advanceTimersByTimeAsync(90_000);
    expect(await running).toMatchObject({ errorEffect: 'none', error: expect.stringMatching(/timed out/) });
    pending.resolve();
    await closed.promise;
    expect(write).not.toHaveBeenCalled();
    expect(readFileSync(path, 'utf8')).toBe('A');
  });

  it('reports the actual outcome instead of timing out once a write has been admitted', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    writeFileSync(path, 'A');
    const { promise, resolve } = Promise.withResolvers();
    const entered = Promise.withResolvers();
    onOpen(handle => {
      const write = handle.write.bind(handle);
      vi.spyOn(handle, 'write').mockImplementationOnce(async (...args) => {
        entered.resolve();
        await promise;
        return write(...args);
      });
    });
    const running = runRegistered(replacement('A', 'B'));
    await entered.promise;
    await vi.advanceTimersByTimeAsync(90_000);
    resolve();
    expect(await running).toMatchObject({ success: true });
    expect(readFileSync(path, 'utf8')).toBe('B');
  });

  it.skipIf(process.platform !== 'win32')('retains NTFS alternate streams when truncating the default stream', async ({ skip }) => {
    writeFileSync(path, 'A B');
    const stream = `${path}:yeaft-edit-test`;
    try {
      writeFileSync(stream, 'retained metadata');
    } catch (error) {
      if (['EINVAL', 'ENOTSUP', 'ENOENT'].includes(error.code)) return skip();
      throw error;
    }
    expect(await run(replacement('A B', 'X'))).toMatchObject({ success: true });
    expect(readFileSync(path, 'utf8')).toBe('X');
    expect(readFileSync(stream, 'utf8')).toBe('retained metadata');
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
