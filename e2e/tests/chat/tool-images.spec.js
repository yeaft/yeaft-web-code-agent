import { createHash, randomFillSync, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { expect } from '@playwright/test';
import ctx from '../../../agent/context.js';
import { sendAssetToServer } from '../../../agent/connection/asset-upload.js';
import { createAssetOutbox } from '../../../agent/yeaft/asset-outbox.js';
import { extractDisplayImages, imageMetadataForPersistence } from '../../../agent/yeaft/image-assets.js';
import viewImage from '../../../agent/yeaft/tools/view-image.js';
import { test } from '../../fixtures/test-server.js';
import { SESSION, sessionTurnsFixture } from '../../helpers/session-turns.js';

// A decodable PNG > 8 MiB *on the wire*, without depending on optional Sharp.
function png(width, height) {
  const stride = 3 * width + 1;
  const rows = randomFillSync(Buffer.alloc(stride * height));
  for (let offset = 0; offset < rows.length; offset += stride) rows[offset] = 0; // No per-row filter.
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; header[9] = 2;
  const chunk = (type, payload) => {
    const result = Buffer.alloc(payload.length + 12);
    result.writeUInt32BE(payload.length);
    result.write(type, 4);
    payload.copy(result, 8);
    result.writeUInt32BE(crc32(result.subarray(4, result.length - 4)), result.length - 4);
    return result;
  };
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows, { level: 0 })), chunk('IEND', Buffer.alloc(0))]);
}

test.use({ serverEnv: { YEAFT_LOCAL_RUN: 'true', SERVE_DIST: process.env.SERVE_DIST || 'false',
  WS_MAX_PAYLOAD_BYTES: String(512 * 1024) } });

test('large and small ViewImage results are visible during a tool-only turn and after reload', async ({ chatPage: page, mockAgent }) => {
  const wire = await sessionTurnsFixture(page, mockAgent);
  const previous = { ...ctx };
  const root = mkdtempSync(join(tmpdir(), 'yeaft-browser-tool-images-'));
  const registration = await mockAgent.waitForMessage('registered');
  const outbox = createAssetOutbox({ root: join(root, 'outbox'), send: sendAssetToServer });
  try {
    Object.assign(ctx, {
      ws: mockAgent.ws, serverEncryptionRequired: false,
      serverCapabilities: new Set(registration.serverCapabilities), assetUploadMaxFrameBytes: registration.assetUploadMaxFrameBytes,
      outboundSendQueue: [], outboundSendQueueBytes: 0, outboundSendQueueActive: false,
    });
    // These are actual ViewImage reads. The fixture only scripts the provider's
    // calls and Session wire, leaving transport, Server and browser real.
    const turn = await wire.send('Inspect these two images');
    const execution = turn.executions[0];
    // Recovered outbox entries can still name the prior Agent conversation.
    const conversationId = 'retired-agent-conversation';
    for (const [filename, buffer, toolId] of [
      ['large.png', png(1600, 1500), `view-${randomUUID()}`],
      ['small.png', png(2, 2), `view-${randomUUID()}`],
    ]) {
      writeFileSync(join(root, filename), buffer);
      wire.tool(turn, toolId, 'ViewImage', { file_path: filename });
      const output = await viewImage.execute({ file_path: filename }, { cwd: root });
      const [image] = extractDisplayImages('ViewImage', output);
      if (filename === 'large.png') expect(image.previewData.data.length).toBeGreaterThan(ctx.outboundSendQueueMaxBytes);
      outbox.enqueue({ conversationId, sessionId: SESSION, vpId: execution.vpId, turnId: execution.turnId,
        threadId: execution.threadId, sourceToolCallId: toolId, sourceImageIndex: 0,
        metadata: imageMetadataForPersistence(image), image });
    }
    await outbox.drain();
    for (let count = 0; count < 2; count++) {
      const ack = await mockAgent.waitForMessage('yeaft_asset_ack');
      expect(ack).toMatchObject({ ok: true });
      expect(outbox.acknowledge(ack.deliveryId)).toBe(true);
    }
    expect(outbox.list()).toEqual([]);
    const assertImage = async (filename, width) => {
      const locator = page.locator('.yeaft-page').getByRole('img', { name: filename, exact: true });
      await expect(locator).toHaveCount(1);
      await locator.scrollIntoViewIfNeeded();
      await expect.poll(() => locator.evaluate(img => img.naturalWidth)).toBe(width);
      return locator.getAttribute('src');
    };
    const src = await assertImage('large.png', 1600);
    await assertImage('small.png', 2);
    const response = await page.request.get(new URL(src, page.url()).href);
    expect(response.ok()).toBe(true);
    expect(createHash('sha256').update(await response.body()).digest('hex')).toBe(src.split('/').at(-1).split('?')[0]);
    await expect(page.locator('.turn-response-result')).toHaveCount(0);
    wire.delta(turn, 'Fixture final answer.');
    wire.finish(turn);
    await expect(page.getByText('Fixture final answer.')).toBeVisible();

    await page.reload();
    await wire.open();
    await assertImage('large.png', 1600);
    await assertImage('small.png', 2);
    await expect(page.getByText('Fixture final answer.')).toBeVisible();
  } finally {
    outbox.close();
    Object.assign(ctx, previous);
    rmSync(root, { force: true, recursive: true });
  }
});
