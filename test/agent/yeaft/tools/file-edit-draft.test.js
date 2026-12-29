import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodeResponsesInput, encodeResponsesInput, projectResponsesTools } from '../../../../agent/yeaft/llm/responses-tool-schema.js';
import { createHash } from 'node:crypto';
import fileEdit, { fileEditMutationInput } from '../../../../agent/yeaft/tools/file-edit.js';
import { ToolRegistry } from '../../../../agent/yeaft/tools/registry.js';

// The schema codec only uses the transport adapter's error class.
vi.mock('../../../../agent/yeaft/llm/adapter.js', () => ({ LLMToolInputError: class extends Error {} }));
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal();
  return { ...fs, open: vi.fn(fs.open), statfs: vi.fn(async () => ({ type: 0 })) };
});

describe('FileEdit turn-scoped draft corrections', () => {
  const source = 'A B B C\r\n';
  const fileName = 'source.txt';
  const edit = (old_string, new_string, extra) => ({ old_string, new_string, ...extra });
  const initial = [edit('A', 'X'), edit('B', 'Y')];
  const correct = index => edit('B', 'Y', { index, replace_all: true });
  let cwd, path, turnTools, registry;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'yeaft-edit-draft-'));
    path = join(cwd, fileName);
    writeFileSync(path, source);
    turnTools = {};
    registry = new ToolRegistry().register(fileEdit);
  });
  afterEach(() => {
    vi.resetAllMocks();
    chmodSync(path, 0o600);
    rmSync(cwd, { recursive: true, force: true });
  });

  const run = async (input, ctx = {}) => JSON.parse(await registry.execute('FileEdit', {
    file_path: fileName, ...input,
  }, { cwd, turnTools, ...ctx }));
  const start = (edits = initial, overrides) => run({ edits, ...overrides });
  const retry = (failure, edits = [correct(1)], input, ctx) => run({ draft_id: failure.draft_id, edits, ...input }, ctx);
  const read = () => readFileSync(path, 'utf8');

  it('corrects consecutive failures without resending or writing retained entries; every draft is one-shot', async () => {
    const first = await start([...initial, edit('missing', 'Z')]);
    expect(first).toMatchObject({ errorEffect: 'none', error: expect.stringContaining('not unique'),
      draft_id: expect.any(String), edit_indices: [1], hint: expect.stringContaining('only the corrected edits') });
    expect(JSON.stringify(first)).not.toContain('new_string');
    expect(read()).toBe(source);
    const second = await retry(first);
    expect(second).toMatchObject({ errorEffect: 'none', error: expect.stringContaining('not found'), draft_id: expect.any(String), edit_indices: [2] });
    expect(second.draft_id).not.toBe(first.draft_id);
    expect(read()).toBe(source);
    expect(await retry(first)).toMatchObject({ errorEffect: 'none', error: expect.stringContaining('unavailable') });
    expect(await retry(second, [edit('C\n', 'Z\n', { index: 2 })])).toMatchObject({ success: true, replacements: 4, path });
    expect(read()).toBe('X Y Y Z\r\n');
    expect(await retry(second)).toMatchObject({ errorEffect: 'none', error: expect.stringContaining('unavailable') });
  });

  it('revalidates overlap and requires explicit valid corrections for a draft', async () => {
    const failure = await start([edit('A B', 'X'), edit('B B', 'Y')]);
    expect(failure).toMatchObject({ error: expect.stringContaining('overlap'), edit_indices: [0, 1], draft_id: expect.any(String) });
    const openCount = open.mock.calls.length;
    expect(await retry(failure, [edit('B B', 'Y')])).toMatchObject({ error: expect.stringContaining('distinct index') });
    expect(await retry(failure, [correct(0), correct(0)])).toMatchObject({ error: expect.stringContaining('distinct index') });
    expect(await retry(failure, [correct(2)])).toMatchObject({ error: expect.stringContaining('distinct index') });
    expect(await start([correct(0)])).toMatchObject({ error: expect.stringContaining('requires draft_id') });
    expect(open).toHaveBeenCalledTimes(openCount);
    expect(read()).toBe(source);
    expect(await retry(failure, [edit('A', 'X', { index: 0 })])).toMatchObject({ success: true, replacements: 2 });
    expect(read()).toBe('X Y C\r\n');
  });

  it('cannot resolve tokens without the same query state or target path, and supports standalone edits', async () => {
    const failure = await start();
    const openCount = open.mock.calls.length;
    for (const scope of [undefined, {}]) {
      expect(await retry(failure, undefined, undefined, { turnTools: scope })).toMatchObject({ error: expect.stringContaining('unavailable') });
    }
    expect(await retry(failure, undefined, { file_path: 'other.txt' })).toMatchObject({ error: expect.stringContaining('another file') });
    expect(open).toHaveBeenCalledTimes(openCount);
    expect(await run({ edits: initial }, { turnTools: undefined })).not.toHaveProperty('draft_id');
    expect(await run({ ...edit('A', 'Z') }, { turnTools: undefined })).toMatchObject({ success: true });
    expect(read()).toBe('Z B B C\r\n');
  });

  it.each([
    ['changed bytes', (path, _cwd) => writeFileSync(path, source.replace(' C', ' D')), /source.*changed/],
    ['replacement inode with identical bytes', (path, cwd) => {
      renameSync(path, join(cwd, 'previous.txt'));
      writeFileSync(path, source);
    }, /source.*changed/],
    ['read-only destination', path => chmodSync(path, 0o444), /read-only/],
  ])('rejects a correction against %s', async (_case, change, error) => {
    const failure = await start();
    expect(failure).toHaveProperty('draft_id');
    change(path, cwd);
    const now = read();
    expect(await retry(failure)).toMatchObject({ errorEffect: 'none', error: expect.stringMatching(error) });
    expect(await retry(failure)).toMatchObject({ error: expect.stringContaining('unavailable') });
    expect(read()).toBe(now);
  });

  it('does not trust an unchanged requested path whose parent alias now resolves elsewhere', async () => {
    const a = join(cwd, 'a');
    const b = join(cwd, 'b');
    const alias = join(cwd, 'alias');
    mkdirSync(a);
    mkdirSync(b);
    writeFileSync(join(a, fileName), source);
    writeFileSync(join(b, fileName), source);
    symlinkSync(a, alias, 'junction');
    const file_path = join(alias, fileName);
    const failure = await start(initial, { file_path });
    expect(failure).toHaveProperty('draft_id');
    rmSync(alias);
    symlinkSync(b, alias, 'junction');
    expect(await retry(failure, undefined, { file_path })).toMatchObject({ errorEffect: 'none', error: expect.stringMatching(/source.*changed/) });
    expect(readFileSync(join(a, fileName), 'utf8')).toBe(source);
    expect(readFileSync(join(b, fileName), 'utf8')).toBe(source);
  });

  it('issues no draft for single edits, empty effects, version conflicts or oversized payloads', async () => {
    expect(await run(edit('B', 'Y'))).not.toHaveProperty('draft_id');
    expect(await start([edit('B', 'B')])).not.toHaveProperty('draft_id');
    expect(await start([edit('B B C\n', 'B B C\r\n')])).not.toHaveProperty('draft_id');
    expect(await start(initial, { expected_version: '0000000000000000' })).not.toHaveProperty('draft_id');
    expect(await start([edit('missing', 'x'.repeat(256 * 1024))])).not.toHaveProperty('draft_id');
    expect(await start([edit('missing', '\x01'.repeat(50 * 1024))])).not.toHaveProperty('draft_id');
    expect(turnTools).toEqual({});
    expect(read()).toBe(source);
  });

  it('evicts the oldest draft and admits only one concurrent use of a live token', async () => {
    const ids = [];
    for (let i = 0; i < 5; i++) ids.push(await start());
    expect(new Set(ids.map(e => e.draft_id)).size).toBe(5);
    expect(await retry(ids[0])).toMatchObject({ errorEffect: 'none', error: expect.stringContaining('unavailable') });
    const outcomes = await Promise.all([retry(ids[4]), retry(ids[4])]);
    expect(outcomes).toEqual([
      expect.objectContaining({ success: true, replacements: 3 }),
      expect.objectContaining({ errorEffect: 'none', error: expect.stringContaining('unavailable') }),
    ]);
    expect(await retry(ids[3])).toMatchObject({ errorEffect: 'none', error: expect.stringMatching(/source.*changed/) });
    expect(read()).toBe('X Y Y C\r\n');
  });

  it('does not publish a draft if cancelled before closing the matching snapshot', async () => {
    const abort = new AbortController();
    const originalOpen = open.getMockImplementation();
    open.mockImplementationOnce(async (...args) => {
      const file = await originalOpen(...args);
      const close = file.close.bind(file);
      vi.spyOn(file, 'close').mockImplementationOnce(async () => {
        abort.abort();
        await close();
      });
      return file;
    });
    expect(await run({ edits: initial }, { signal: abort.signal })).toMatchObject({ errorEffect: 'none', error: expect.any(String) });
    expect(turnTools).toEqual({});
    expect(read()).toBe(source);
  });

  it('consumes a retried draft even when the admitted write has unknown effects', async () => {
    const failure = await start();
    const originalOpen = open.getMockImplementation();
    open.mockImplementationOnce(async (...args) => {
      const file = await originalOpen(...args);
      vi.spyOn(file, 'write').mockRejectedValueOnce(new Error('write denied'));
      return file;
    });
    const result = await retry(failure);
    expect(result).toMatchObject({ errorEffect: 'unknown', error: expect.stringContaining('write denied') });
    expect(result).not.toHaveProperty('draft_id');
    expect(await retry(failure)).toMatchObject({ errorEffect: 'none', error: expect.stringContaining('unavailable') });
    expect(read()).toBe(source);
  });

  it('fences an uncertain real commit across changes to version, order, path, batch shape and recovery', async () => {
    const a = edit('A', 'AA', { replace_all: true });
    const b = edit('B', 'BB', { replace_all: true });
    const failure = await start([a, edit('B', 'BB')]);
    const originalOpen = open.getMockImplementation();
    open.mockImplementationOnce(async (...args) => {
      const file = await originalOpen(...args);
      const close = file.close.bind(file);
      vi.spyOn(file, 'close').mockImplementationOnce(async () => {
        await close();
        throw new Error('injected close error after successful sync');
      });
      return file;
    });
    const expected_version = createHash('sha256').update(source).digest('hex').slice(0, 16);
    expect(await retry(failure, [{ ...b, index: 1 }], { expected_version })).toMatchObject({ errorEffect: 'unknown' });
    expect(read()).toBe('AA BB BB C\r\n');
    for (const input of [{ edits: [a, b] }, { edits: [b, a] }, { ...a, file_path: './source.txt' }, { edits: [a] }]) {
      expect(await run(input)).toMatchObject({ errorEffect: 'none', error: expect.stringMatching(/uncertain/) });
    }
    expect(await run(a, { turnTools: { uncertainFiles: turnTools.uncertainFiles } })).toHaveProperty('error');
    expect(read()).toBe('AA BB BB C\r\n');
    expect(await run({ ...edit('C', 'D') }, { turnTools: {} })).toHaveProperty('success', true);
  });

  it('does not equate inaccessible draft corrections with a valid complete batch', () => {
    const input = { file_path: fileName, edits: initial };
    const invalid = { ...input, draft_id: 'missing' };
    expect(fileEditMutationInput(invalid, turnTools)).not.toEqual(fileEditMutationInput(input, turnTools));
  });

  it('projects as native Strict fields; omission round-trips for old calls and index zero for retries', async () => {
    const [schema] = registry.getToolDefs();
    const { tools: [wire], codecs } = projectResponsesTools([{ type: 'function', ...schema }]);
    const codec = codecs.get('FileEdit');
    expect(wire.strict).toBe(true);
    expect(wire.parameters.properties.draft_id.type).toEqual(['string', 'null']);
    expect(wire.parameters.properties.edits.items.properties.index.type).toEqual(['integer', 'null']);
    const call = input => {
      const decoded = decodeResponsesInput(encodeResponsesInput({ file_path: fileName, ...input }, codec), codec);
      return run(decoded);
    };
    const failure = await call({ edits: [edit('B', 'Y'), edit('A', 'X')] });
    expect(failure).toMatchObject({ draft_id: expect.any(String), edit_indices: [0] });
    expect(await call({ draft_id: failure.draft_id, edits: [correct(0)] })).toMatchObject({ success: true });
    expect(await call(edit('X', 'Z'))).toMatchObject({ success: true });
    expect(read()).toBe('Z Y Y C\r\n');
  });
});
