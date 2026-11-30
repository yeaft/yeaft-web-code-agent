import { MAX_ASSET_BYTES } from './yeaft-asset-store.js';

// Chunk uploads are scoped to one registered socket. Work in decoded bytes
// and reserve the full possible allocation up front so partial uploads across
// Agents cannot bypass the collective limit. No partial asset is published.
const CHUNK_CHARS = 256 * 1024;
export const ASSET_CHUNK_FRAME_BYTES = CHUNK_CHARS + 16 * 1024;
const MAX_ASSET_CHARS = Math.ceil(MAX_ASSET_BYTES / 3) * 4;
const MAX_PENDING_BYTES = 64 * 1024 * 1024;
const UPLOAD_IDLE_MS = 60_000;

export function createAssetUploadReceiver({ maxPendingBytes = MAX_PENDING_BYTES, idleMs = UPLOAD_IDLE_MS } = {}) {
  const uploads = new WeakMap();
  let pendingBytes = 0;

  function clear(socket) {
    const upload = uploads.get(socket);
    if (!upload) return;
    clearTimeout(upload.timer);
    pendingBytes -= upload.buffer.length;
    uploads.delete(socket);
  }

  function append(socket, { deliveryId, index, totalChars, data, asset }) {
    if (typeof deliveryId !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(deliveryId)) return { status: 'ignored' };
    let upload = uploads.get(socket);
    const fail = status => {
      if (upload?.deliveryId === deliveryId) clear(socket);
      return { status };
    };
    if (!Number.isSafeInteger(index) || index < 0 || !Number.isSafeInteger(totalChars) || totalChars % 4 !== 0
        || totalChars <= 0 || totalChars > MAX_ASSET_CHARS || index >= Math.ceil(totalChars / CHUNK_CHARS)) return fail('invalid');
    const offset = index * CHUNK_CHARS;
    const expected = Math.min(CHUNK_CHARS, totalChars - offset);
    const isLast = offset + expected === totalChars;
    if (typeof data !== 'string' || data.length !== expected || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)
        || (!isLast && data.endsWith('='))) return fail('invalid');
    if (index === 0) {
      // Offset zero is the retry boundary. Never append to an old attempt.
      if (!asset || typeof asset !== 'object' || Array.isArray(asset)
          || typeof asset.sessionId !== 'string' || !asset.sessionId
          || !asset.metadata || typeof asset.metadata !== 'object' || Array.isArray(asset.metadata)
          || Buffer.byteLength(JSON.stringify(asset)) > 15 * 1024) return fail('invalid');
      clear(socket);
      const bytes = Math.min(MAX_ASSET_BYTES, totalChars / 4 * 3);
      if (pendingBytes + bytes > maxPendingBytes) return { status: 'busy' };
      upload = { deliveryId, asset, totalChars, buffer: Buffer.alloc(bytes), nextIndex: 0, received: 0, timer: null };
      pendingBytes += bytes;
      uploads.set(socket, upload);
    } else if (upload?.deliveryId !== deliveryId) return { status: 'retry' };
    if (upload.nextIndex !== index || upload.totalChars !== totalChars) return fail('retry');
    const expectedBytes = expected / 4 * 3 - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0);
    if (expectedBytes > upload.buffer.length - upload.received) return fail('invalid');
    const written = upload.buffer.write(data, upload.received, expectedBytes, 'base64');
    if (written !== expectedBytes) return fail('invalid');
    upload.received += written;
    upload.nextIndex++;
    if (isLast) {
      clear(socket);
      return { status: 'complete', asset: upload.asset, data: upload.buffer.subarray(0, upload.received) };
    }
    clearTimeout(upload.timer);
    upload.timer = setTimeout(() => clear(socket), idleMs);
    upload.timer.unref?.();
    return { status: 'pending' };
  }

  function clearSession(socket, sessionId) {
    if (uploads.get(socket)?.asset.sessionId === sessionId) clear(socket);
  }

  return { append, clear, clearSession };
}

export const assetUploads = createAssetUploadReceiver();
