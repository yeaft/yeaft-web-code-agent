import WebSocket from 'ws';
import ctx from '../context.js';
import { sendToServer } from './buffer.js';

// Keep in sync with the Server asset upload frame contract. Only base64 is
// split; the stored bytes, content hash and transcript anchor do not change.
const CHUNK_CHARS = 256 * 1024;
const MAX_FRAME_BYTES = CHUNK_CHARS + 16 * 1024;
const DEFAULT_LEGACY_FRAME_BYTES = 256 * 1024;

function legacyFrameLimit() {
  // Old Servers do not report their WebSocket limit. Operators of a Server
  // with a custom cap can set the same (or a smaller) cap on the Agent.
  const configured = Number(process.env.YEAFT_LEGACY_ASSET_FRAME_BYTES);
  return Number.isSafeInteger(configured) && configured > 0 ? configured : DEFAULT_LEGACY_FRAME_BYTES;
}

export async function sendAssetToServer(message, { isPending = () => true } = {}) {
  const socket = ctx.ws;
  if (socket?.readyState !== WebSocket.OPEN) return 'dropped';
  const isCurrent = () => isPending() && ctx.ws === socket && socket.readyState === WebSocket.OPEN;
  const limit = Math.min(ctx.outboundSendQueueMaxBytes, ctx.assetUploadMaxFrameBytes ?? legacyFrameLimit());
  const data = message.image?.previewData?.data;
  const canChunk = ctx.serverCapabilities.has('yeaft_asset_chunks') && ctx.serverEncryptionRequired === false;
  const wholeFrameLimit = canChunk ? Math.min(MAX_FRAME_BYTES, limit) : limit;
  // Avoid copying multi-megabyte base64 into a temporary JSON string.
  if ((data?.length ?? 0) <= wholeFrameLimit && Buffer.byteLength(JSON.stringify(message)) <= wholeFrameLimit) {
    return sendToServer(message, { isCurrent });
  }
  // Older Servers can still receive small images. Leave this image on disk for
  // a compatible connection, but do not prevent small images from being sent.
  if (!canChunk || typeof data !== 'string' || !data.length) return 'deferred';

  const { conversationId, sessionId, turnId, vpId, threadId, sourceToolCallId, sourceImageIndex, deliveryId, metadata } = message;
  const asset = { conversationId, sessionId, turnId, vpId, threadId, sourceToolCallId, sourceImageIndex,
    metadata: metadata || { assetId: message.image.assetId, mimeType: message.image.mimeType,
      filename: message.image.filename, width: message.image.width, height: message.image.height } };
  const descriptor = { type: 'yeaft_asset_chunk', deliveryId, totalChars: data.length };
  if (Buffer.byteLength(JSON.stringify({ ...descriptor, index: 0, asset, data: '' })) > MAX_FRAME_BYTES - CHUNK_CHARS
      || limit < MAX_FRAME_BYTES) return 'deferred';
  for (let offset = 0, index = 0; offset < data.length; offset += CHUNK_CHARS, index++) {
    const outcome = await sendToServer({ ...descriptor, index, ...(index === 0 ? { asset } : {}),
      data: data.slice(offset, offset + CHUNK_CHARS) }, { isCurrent });
    if (outcome !== 'sent') return outcome;
  }
  return 'sent';
}
