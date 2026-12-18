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
