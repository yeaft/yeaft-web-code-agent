import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import ctx from '../../../agent/context.js';
import { sendAssetToServer } from '../../../agent/connection/asset-upload.js';
import { sendToServer } from '../../../agent/connection/buffer.js';
import { createAssetOutbox } from '../../../agent/yeaft/asset-outbox.js';

const previous = { ...ctx };
let root, outbox;
afterEach(() => {
  vi.unstubAllEnvs();
  outbox?.close();
  if (root) rmSync(root, { force: true, recursive: true });
  Object.assign(ctx, previous);
});

function setup({ chunks = true, send = sendAssetToServer } = {}) {
  root = mkdtempSync(join(tmpdir(), 'yeaft-upload-'));
  const frames = [];
  ctx.ws = { readyState: 1, send(data) { frames.push(JSON.parse(data)); } };
  Object.assign(ctx, {
    outboundSendQueue: [], outboundSendQueueActive: false, outboundSendQueueBytes: 0,
    outboundSendQueueMaxBytes: 8 * 1024 * 1024, assetUploadMaxFrameBytes: chunks ? 512 * 1024 : null,
    serverCapabilities: new Set(chunks ? ['yeaft_asset_chunks'] : []), serverEncryptionRequired: false,
  });
  outbox = createAssetOutbox({ root, send });
  return frames;
}
const candidate = data => ({ sessionId: 'session', turnId: 'turn', sourceToolCallId: 'view', sourceImageIndex: 0,
  metadata: { mimeType: 'image/png' }, image: { previewData: { data } } });

it('older Servers get small images without discarding the oversized FIFO head', async () => {
  vi.stubEnv('YEAFT_LEGACY_ASSET_FRAME_BYTES', '');
  const frames = setup({ chunks: false });
  const original = 'a'.repeat(9 * 1024 * 1024);
  const pendingId = outbox.enqueue(candidate(original));
  // This 198 KiB image would otherwise disconnect a legacy Server capped at
  // 256 KiB once its 264 KiB base64 is placed in the outbound frame.
  const mediumId = outbox.enqueue(candidate('a'.repeat(264 * 1024)));
  const smallId = outbox.enqueue(candidate('YWJj'));
  await outbox.drain();
  expect(frames).toMatchObject([{ type: 'yeaft_asset_put', deliveryId: smallId }]);
  expect(outbox.acknowledge(smallId)).toBe(true);
  expect(outbox.list()).toHaveLength(2);

  // Existing on-disk files need no migration or rewrite on upgrade.
  ctx.serverCapabilities.add('yeaft_asset_chunks');
  ctx.assetUploadMaxFrameBytes = 512 * 1024;
  await outbox.drain();
  const chunks = frames.filter(frame => frame.deliveryId === pendingId);
  expect(frames.filter(frame => frame.deliveryId === mediumId)).toMatchObject([{ type: 'yeaft_asset_put' }]);
  expect(chunks[0]).toMatchObject({ type: 'yeaft_asset_chunk', deliveryId: pendingId, index: 0,
    asset: { sourceToolCallId: 'view', sourceImageIndex: 0, turnId: 'turn' } });
  expect(chunks.every((frame, index) => frame.index === index && Buffer.byteLength(JSON.stringify(frame)) <= 272 * 1024)).toBe(true);
  expect(chunks.map(chunk => chunk.data).join('')).toBe(original);
  expect(outbox.acknowledge(pendingId)).toBe(true);
  expect(outbox.acknowledge(mediumId)).toBe(true);
  expect(outbox.list()).toEqual([]);
});

it('restarts an interrupted upload at offset zero on a new socket, without changing ordinary queue limits', async () => {
  const current = setup();
  const abandoned = [];
  const replacement = ctx.ws;
  ctx.ws = { readyState: 1, send(data) {
    abandoned.push(JSON.parse(data));
    ctx.ws = replacement;
  } };
  outbox.enqueue(candidate('a'.repeat(600 * 1024)));
  await outbox.drain();
  expect(abandoned.map(frame => frame.index)).toEqual([0]);
  expect(current).toEqual([]);
  expect(outbox.list()).toHaveLength(1);
  await outbox.drain();
  expect(current.map(frame => frame.index)).toEqual([0, 1, 2]);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    expect(await sendToServer({ type: 'yeaft_output', content: 'a'.repeat(ctx.outboundSendQueueMaxBytes) })).toBe('dropped');
  } finally { warn.mockRestore(); }
});

it('does not wait a full retry period for images added during an active drain', async () => {
  let unblock;
  const waiting = new Promise(resolve => { unblock = resolve; });
  const send = vi.fn().mockImplementationOnce(() => waiting).mockResolvedValue('sent');
  setup({ send });
  outbox.enqueue(candidate('YWJj'));
  const drained = outbox.drain();
  outbox.enqueue(candidate('MTIz'));
  // The actual caller asks for a drain at enqueue time, even while busy.
  outbox.drain();
  unblock('sent');
  await drained;
  await vi.waitFor(() => expect(send.mock.calls.map(([frame]) => frame.image.previewData.data)).toContain('MTIz'));
});

it('stops a deleted Session’s in-flight image without delaying other Sessions', async () => {
  const frames = setup();
  ctx.ws.send = data => {
    const frame = JSON.parse(data);
    if (frame.type === 'yeaft_asset_chunk') outbox.removeSession('session');
    frames.push(frame);
  };
  // Equal file timestamps are ordered by delivery ID. Start the chunked upload
  // first so the other Session must make progress *after* cancellation.
  const cancelledId = '01-cancelled-image';
  const otherId = '02-surviving-image';
  outbox.enqueue({ ...candidate('a'.repeat(600 * 1024)), deliveryId: cancelledId });
  outbox.enqueue({ ...candidate('YWJj'), sessionId: 'other-session', deliveryId: otherId });
  await outbox.drain();
  expect(frames).toMatchObject([
    { type: 'yeaft_asset_chunk', index: 0, deliveryId: cancelledId, asset: { sessionId: 'session' } },
    { type: 'yeaft_asset_put', deliveryId: otherId, sessionId: 'other-session' },
  ]);
  expect(outbox.list()).toHaveLength(1);
  expect(outbox.acknowledge(otherId)).toBe(true);
  expect(outbox.list()).toEqual([]);
});


it('honors a legacy Server’s configured lower frame limit without affecting negotiated uploads', async () => {
  vi.stubEnv('YEAFT_LEGACY_ASSET_FRAME_BYTES', String(64 * 1024));
  const frames = setup({ chunks: false });
  const mediumId = outbox.enqueue(candidate('a'.repeat(80 * 1024)));
  const smallId = outbox.enqueue(candidate('YWJj'));
  await outbox.drain();
  expect(frames).toMatchObject([{ type: 'yeaft_asset_put', deliveryId: smallId }]);
  outbox.acknowledge(smallId);
  ctx.serverCapabilities.add('yeaft_asset_chunks');
  ctx.assetUploadMaxFrameBytes = 512 * 1024;
  await outbox.drain();
  expect(frames.at(-1)).toMatchObject({ type: 'yeaft_asset_put', deliveryId: mediumId });
});
