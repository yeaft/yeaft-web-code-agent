import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { receiveUpload } from '../../agent/workbench/upload.js';

let root;
const chunk = 1024 * 1024;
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
  for (const fields of [{ name: '../target' }, { name: 'a:b' }, { size: 256 * chunk + 1 }, { size: -1 }, { offset: 1 }]) {
    await expect(send(fields)).rejects.toThrow();
  }
  await expect(send({}, { creationId: 'creation' })).rejects.toThrow();
  await expect(send({}, { workbenchRoute: { runtimeProvider: 'work-center' }, dirPath: '..' })).rejects.toThrow();
  expect(await readdir(root)).toEqual([]);
});

it('cleans abandoned uploads on cancellation and idle expiry', async () => {
  vi.useFakeTimers();
  await send({ size: 256 * chunk });
  await send({ size: 256 * chunk, cancel: true });
  expect(await readdir(root)).toEqual([]);
  await send();
  await vi.advanceTimersByTimeAsync(180001);
  vi.useRealTimers();
  await vi.waitFor(async () => expect(await readdir(root)).toEqual([]));
});
