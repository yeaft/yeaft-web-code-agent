import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { open, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recoverPartials, registerPartial } from '../../agent/workbench/upload-recovery.js';
import { encodeUploadFrame, parseUploadFrame } from '../../agent/upload-frame.js';
import { hasActiveUploads, receiveUpload } from '../../agent/workbench/upload.js';

let root;
const chunk = 4 * 1024 * 1024;
const first = Buffer.alloc(chunk, 42);
const last = { offset: chunk, data: Buffer.from('a') };
const send = (fields = {}, scope = {}) => receiveUpload({
  _workbenchRequestId: 'server', workbenchRouteKey: 'session', _requestUserId: 'owner', dirPath: root,
  uploadChunk: { id: '1234567890123456', name: 'data', offset: 0, size: chunk + 1, data: first, ...fields }, ...scope,
}, root, (_, run) => run());

beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'wb-upload-')); });
afterEach(async () => { vi.useRealTimers(); await rm(root, { recursive: true, force: true }); });

it('keeps the previous file until ordered completion and rejects another owner or generation', async () => {
  const path = join(root, 'data');
  await writeFile(path, 'previous');
  expect(await send()).toEqual({ complete: false, written: chunk });
  await expect(send()).rejects.toThrow('offset');
  await expect(send(last, { _requestUserId: 'other' })).rejects.toThrow('offset');
  await expect(send(last, { workbenchWorkspaceGeneration: 'next' })).rejects.toThrow('offset');
  await expect(send({ ...last, data: '!!!!' })).rejects.toThrow('data');
  expect(await readFile(path, 'utf8')).toBe('previous');
  expect(await send(last)).toEqual({ complete: true, written: chunk + 1 });
  expect((await readFile(path)).equals(Buffer.concat([Buffer.alloc(chunk, 42), Buffer.from('a')]))).toBe(true);
  expect(await readdir(root)).toEqual(['data']);
});

it('rejects invalid names, sizes and scopes before staging anything', async () => {
  for (const fields of [{ name: '../target' }, { name: 'a:b' }, { size: 256 * 1048576 + 1 }, { size: -1 }, { offset: 1 }]) {
    await expect(send(fields)).rejects.toThrow();
  }
  await expect(send({}, { creationId: 'creation' })).rejects.toThrow();
  await expect(send({}, { workbenchRoute: { runtimeProvider: 'work-center' }, dirPath: '..' })).rejects.toThrow();
  expect(await readdir(root)).toEqual([]);
});

it('cleans abandoned uploads on cancellation and idle expiry', async () => {
  vi.useFakeTimers();
  await send({ size: 256 * 1048576 });
  expect(hasActiveUploads()).toBe(true);
  await send({ size: 256 * 1048576, cancel: true });
  expect(hasActiveUploads()).toBe(false);
  expect(await readdir(root)).toEqual([]);
  await send();
  await vi.advanceTimersByTimeAsync(180001);
  vi.useRealTimers();
  await vi.waitFor(async () => expect(await readdir(root)).toEqual([]));
});

it('only recovers registered partials from a dead process with matching file identity', async () => {
  const id = 'a'.repeat(36);
  const path = join(root, `.yeaft-${id}.part`);
  const handle = await open(path, 'wx');
  const marker = await registerPartial(root, id, path, handle);
  await handle.close();
  await recoverPartials(root);
  const record = JSON.parse(await readFile(marker, 'utf8'));
  expect(await readdir(root)).toContain(`.yeaft-${id}.part`);
  const kill = vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error(), { code: 'ESRCH' }); });
  try {
    await writeFile(marker, JSON.stringify({ ...record, ino: 'other' }));
    await recoverPartials(root);
    expect(await readdir(root)).toContain(`.yeaft-${id}.part`);
    await writeFile(marker, JSON.stringify(record));
    await recoverPartials(root);
    expect(await readdir(root)).toEqual(['pending-uploads']);
  } finally { kill.mockRestore(); }
});

it('never accepts arbitrary binary commands or malformed envelopes', () => {
  const uploadChunk = { data: Buffer.from([255, 0, 3]) };
  const frame = encodeUploadFrame({ type: 'upload_to_dir', uploadChunk });
  expect(parseUploadFrame(frame).uploadChunk.data).toEqual(uploadChunk.data);
  expect(parseUploadFrame(encodeUploadFrame({ type: 'create_file', uploadChunk }))).toBeNull();
  expect(parseUploadFrame(frame.subarray(0, 5))).toBeNull();
  frame.writeUInt32BE(0xffffffff, 4);
  expect(parseUploadFrame(frame)).toBeNull();
});
