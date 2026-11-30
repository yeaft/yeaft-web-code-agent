import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createYeaftAssetStore } from '../../server/yeaft-asset-store.js';
import { createAssetUploadReceiver } from '../../server/asset-upload.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

const dirs = [];

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop(), { recursive: true, force: true });
});

function store() {
  const root = mkdtempSync(join(tmpdir(), 'yeaft-assets-'));
  dirs.push(root);
  return createYeaftAssetStore({ root, secret: 'test-secret' });
}

describe('Yeaft asset store', () => {
  it('denies invalid tokens, MIME mismatch, SVG, and cross-Session lookup', () => {
    const assets = store();
    const image = assets.put({ ownerId: 'user-1', agentId: 'agent-1', sessionId: 'session-1', data: PNG, mimeType: 'image/png' });
    const url = new URL(image.src, 'http://localhost');
    const [, , , , scopeId, assetId] = url.pathname.split('/');
    expect(assets.read(scopeId, assetId, 'wrong')).toBeNull();
    expect(assets.describe({ ownerId: 'user-1', agentId: 'agent-1', sessionId: 'session-2', assetId })).toBeNull();
    expect(() => assets.put({ ownerId: 'u', agentId: 'a', sessionId: 's', data: PNG, mimeType: 'image/jpeg' })).toThrow(/MIME/);
    expect(() => assets.put({ ownerId: 'u', agentId: 'a', sessionId: 's', data: Buffer.from('<svg/>'), mimeType: 'image/svg+xml' })).toThrow(/Unsupported/);
  });

});

describe('chunked Yeaft asset reception', () => {
  const CHUNK_CHARS = 256 * 1024;
  const bytes = Buffer.concat([PNG, Buffer.alloc(250_000, 0x34)]);
  const data = bytes.toString('base64');
  const deliveryId = 'chunk-upload-test-id';
  const frame = (index, extra) => ({ deliveryId, index, totalChars: data.length,
    data: data.slice(index * CHUNK_CHARS, (index + 1) * CHUNK_CHARS),
    ...(index === 0 ? { asset: { sessionId: 's', metadata: { mimeType: 'image/png' } } } : {}), ...extra });

  it('keeps partial bytes socket-scoped and preserves the exact image bytes', () => {
    const receiver = createAssetUploadReceiver();
    const old = {}, fresh = {};
    try {
      expect(receiver.append(old, frame(0)).status).toBe('pending');
      expect(receiver.append(fresh, frame(1)).status).toBe('retry');
      receiver.clear(old);
      expect(receiver.append(old, frame(1)).status).toBe('retry');
      expect(receiver.append(fresh, frame(0)).status).toBe('pending');
      // Retrying chunk zero replaces the prior attempt, not its metadata.
      expect(receiver.append(fresh, frame(0)).status).toBe('pending');
      expect(receiver.append(fresh, frame(1))).toMatchObject({ status: 'complete', data: bytes,
        asset: { sessionId: 's', metadata: { mimeType: 'image/png' } } });
    } finally { receiver.clear(old); receiver.clear(fresh); }
  });

  it('discards an upload only when its Session is deleted', () => {
    const receiver = createAssetUploadReceiver();
    const socket = {};
    try {
      expect(receiver.append(socket, frame(0)).status).toBe('pending');
      receiver.clearSession(socket, 'another-session');
      expect(receiver.append(socket, frame(1)).status).toBe('complete');
      expect(receiver.append(socket, frame(0)).status).toBe('pending');
      receiver.clearSession(socket, 's');
      expect(receiver.append(socket, frame(1)).status).toBe('retry');
    } finally { receiver.clear(socket); }
  });

  it('bounds allocations across Agents and releases them on timeout or invalid bytes', () => {
    vi.useFakeTimers();
    const receiver = createAssetUploadReceiver({ maxPendingBytes: bytes.length + 2, idleMs: 200 });
    const a = {}, b = {};
    try {
      expect(receiver.append(a, frame(0)).status).toBe('pending');
      expect(receiver.append(b, frame(0)).status).toBe('busy');
      vi.advanceTimersByTime(201);
      expect(receiver.append(a, frame(1)).status).toBe('retry');
      expect(receiver.append(b, frame(0)).status).toBe('pending');
      expect(receiver.append(b, frame(1, { data: frame(1).data.replace(/^./, '!') })).status).toBe('invalid');
      expect(receiver.append(a, frame(0)).status).toBe('pending');
    } finally { receiver.clear(a); receiver.clear(b); vi.useRealTimers(); }
  });
});
