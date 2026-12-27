/** YUF1 | uint32 BE JSON byte length | UTF-8 routing envelope | raw slice.
 * Shared by Server and Agent. Binary input is never a generic command channel.
 */
const MAGIC = 0x59554631;
const HEADER_LIMIT = 64 * 1024;
export const UPLOAD_SLICE_BYTES = 4 * 1024 * 1024;

export function parseUploadFrame(frame) {
  if (!Buffer.isBuffer(frame) || frame.length < 8 || frame.readUInt32BE() !== MAGIC) return null;
  const length = frame.readUInt32BE(4);
  const start = 8 + length;
  if (length > HEADER_LIMIT || start > frame.length || frame.length - start > UPLOAD_SLICE_BYTES) return null;
  try {
    const msg = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(frame.subarray(8, start)));
    const chunk = msg?.uploadChunk;
    if (msg?.type !== 'upload_to_dir' || !chunk || typeof chunk !== 'object' || Array.isArray(chunk)
      || 'data' in chunk || 'cancel' in chunk || 'files' in msg) return null;
    chunk.data = frame.subarray(start);
    return msg;
  } catch { return null; }
}

/** Re-encode only the Server-authorized envelope. No JSON serialization of file bytes. */
export function encodeUploadFrame(msg) {
  const { data, ...uploadChunk } = msg.uploadChunk;
  const header = Buffer.from(JSON.stringify({ ...msg, uploadChunk }));
  if (header.length > HEADER_LIMIT || !Buffer.isBuffer(data) || data.length > UPLOAD_SLICE_BYTES) return null;
  const prefix = Buffer.allocUnsafe(8);
  prefix.writeUInt32BE(MAGIC);
  prefix.writeUInt32BE(header.length, 4);
  return Buffer.concat([prefix, header, data]);
}
