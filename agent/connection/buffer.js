import WebSocket from 'ws';
import ctx from '../context.js';
import { perfNowMs, recordAgentPerfTrace } from '../yeaft/perf-trace.js';
import { encrypt, decrypt, isEncrypted } from '../encryption.js';

export const BUFFERABLE_TYPES = new Set([
  'claude_output', 'yeaft_output', 'yeaft_session_output', 'session_output',
  'yeaft_history_chunk', 'yeaft_session_turn_deleted',
  'turn_completed', 'conversation_closed',
  'session_id_update', 'compact_status', 'slash_commands_update',
  'background_task_started', 'background_task_output',
  'subagent_started', 'subagent_message', 'subagent_completed',
  'work_center_event',
]);

function messageBytes(msg) {
  try { return Buffer.byteLength(JSON.stringify(msg), 'utf8'); }
  catch { return 0; }
}

const TERMINAL_TYPES = new Set(['turn_completed', 'conversation_closed']);

function removeBufferedAt(index) {
  const [removed] = ctx.messageBuffer.splice(index, 1);
  ctx.messageBufferBytes = Math.max(0, Number(ctx.messageBufferBytes || 0) - messageBytes(removed));
}

function removeOutboundAt(index, outcome = 'dropped') {
  const [removed] = ctx.outboundSendQueue.splice(index, 1);
  ctx.outboundSendQueueBytes = Math.max(0, Number(ctx.outboundSendQueueBytes || 0) - Number(removed?.bytes || 0));
  removed?.resolve?.(outcome);
}

const isHistoryChunkError = msg => msg.type === 'yeaft_history_chunk' && !!msg.error;
const isYeaftStatus = msg => msg.type === 'yeaft_output' && msg.event?.type === 'yeaft_status';
const canSendHistoryChunk = msg => !isHistoryChunkError(msg)
  || ctx.serverCapabilities?.has('session_history_chunk_errors');

function bufferMessage(msg, reason) {
  // History errors depend on negotiation; capability snapshots are replayed
  // from the latest state at registration. Never buffer either for later.
  if (isHistoryChunkError(msg) || isYeaftStatus(msg)) return 'dropped';
  if (!BUFFERABLE_TYPES.has(msg.type)) {
    console.warn(`[WS] Cannot send message, WebSocket not open: ${msg.type}`);
    return 'dropped';
  }
  const bytes = messageBytes(msg);
  const maxBytes = Math.max(1, Number(ctx.messageBufferMaxBytes) || 8 * 1024 * 1024);
  if (bytes > maxBytes) {
    console.warn(`[WS] Message exceeds disconnected buffer byte budget, dropping: ${msg.type}`);
    return 'dropped';
  }
  while (ctx.messageBuffer.length > 0 && (
    ctx.messageBuffer.length >= ctx.messageBufferMaxSize
    || Number(ctx.messageBufferBytes || 0) + bytes > maxBytes
  )) {
    const nonTerminal = ctx.messageBuffer.findIndex(m => !TERMINAL_TYPES.has(m.type));
    if (nonTerminal < 0) break;
    removeBufferedAt(nonTerminal);
  }
  if (ctx.messageBuffer.length >= ctx.messageBufferMaxSize
      || Number(ctx.messageBufferBytes || 0) + bytes > maxBytes) return 'dropped';
  ctx.messageBuffer.push(msg);
  ctx.messageBufferBytes = Number(ctx.messageBufferBytes || 0) + bytes;
  console.log(`[WS] ${reason}, buffered: ${msg.type} (queue: ${ctx.messageBuffer.length})`);
  return 'buffered';
}

const CONNECTION_SCOPED_TYPES = new Set([
  'file_content_chunk', 'video_chunk', 'yeaft_session_attachment_chunk', 'yeaft_asset_put', 'yeaft_asset_chunk', 'upgrade_agent_ack',
]);

// Creation relays carry identity-scoped state, not replayable Session output.
const isSocketScoped = msg => CONNECTION_SCOPED_TYPES.has(msg.type) || isHistoryChunkError(msg) || isYeaftStatus(msg)
  || msg.type === 'yeaft_session_send_accepted' || msg.type === 'session_collaboration_check' || msg.type === 'session_collaboration_list'
  || ['creation_event', 'creation_response', 'creation_media_chunk'].includes(msg.type);

const FILE_CHUNK_SEND_TIMEOUT_MS = 10_000;

function sendTransferChunk(socket, data) {
  // Production uses Node ws; retain compatibility with synchronous, one-argument
  // transport stubs without treating a real ws.send() return as a flushed write.
  if (!(socket instanceof WebSocket) && socket.send.length < 2) {
    socket.send(data);
    return 'sent';
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      clearInterval(connectionCheck);
      socket.removeListener?.('close', onClose);
      socket.removeListener?.('error', onError);
      if (error) reject(error);
      else resolve('sent');
    };
    const onClose = () => finish(new Error('WebSocket closed during transfer send'));
    const onError = error => finish(error);
    const connectionChanged = () => socket !== ctx.ws || socket.readyState !== WebSocket.OPEN;
    const timeout = setTimeout(() => finish(new Error('Transfer send timed out')), FILE_CHUNK_SEND_TIMEOUT_MS);
    // Replacing ctx.ws need not emit close on the old socket.
    const connectionCheck = setInterval(() => {
      if (connectionChanged()) onClose();
    }, 100);
    socket.once?.('close', onClose);
    socket.once?.('error', onError);
    try {
      socket.send(data, error => {
        if (error) finish(error);
        else if (connectionChanged()) onClose();
        else finish();
      });
    } catch (error) {
      finish(error);
    }
  });
}

const isHistoryFrame = msg => msg.type === 'yeaft_history_chunk' || msg.type === 'yeaft_history_window';

// ws.send returning means accepted by ws, not flushed or acknowledged. Observe
// the write callback without blocking subsequent frames or retaining the body.
function historyWriteTrace(socket, { perfTraceId, type, sessionId, mode }, bytes) {
  const config = ctx.CONFIG;
  const started = perfNowMs();
  const bufferedBytes = socket.bufferedAmount || 0;
  return error => recordAgentPerfTrace(config, {
    traceId: perfTraceId, phase: 'history.socket_write', sessionId, messageType: type,
    durationMs: perfNowMs() - started, ok: !error, bytes,
    detail: { mode, bufferedBytes, current: socket === ctx.ws },
  });
}

async function sendNow(msg, queuedSocket, isCurrent) {
  if (isCurrent && !isCurrent()) return 'dropped';
  const socket = ctx.ws;
  if (!socket || socket.readyState !== WebSocket.OPEN) return bufferMessage(msg, 'Disconnected');
  // File transfers are request/connection scoped, unlike replayable chat output.
  if (isSocketScoped(msg) && queuedSocket !== socket) return 'dropped';
  if (!canSendHistoryChunk(msg)) return 'dropped';
  const payload = ctx.serverEncryptionRequired && ctx.sessionKey
    ? await encrypt(msg, ctx.sessionKey) : msg;
  if (socket !== ctx.ws || socket.readyState !== WebSocket.OPEN) {
    return bufferMessage(msg, 'Connection changed');
  }
  if (isCurrent && !isCurrent()) return 'dropped';
  const data = JSON.stringify(payload);
  if (CONNECTION_SCOPED_TYPES.has(msg.type)) return sendTransferChunk(socket, data);
  if (isHistoryFrame(msg) && msg.perfTraceId) {
    socket.send(data, historyWriteTrace(socket, msg, Buffer.byteLength(data)));
  } else socket.send(data);
  return 'sent';
}

// Yield for timers and I/O during sustained output, not once per tiny frame.
// A Session snapshot and its history must stay FIFO, including under encryption.
const DRAIN_BATCH_FRAMES = 16;
const DRAIN_BATCH_BYTES = 256 * 1024;

// A history reply often follows an already queued turn snapshot. Bring only
// the initial wake-up forward, never reorder the FIFO or bypass a batch yield.
let pendingDrain = null;
function scheduleOutboundDrain(history = false) {
  if (!ctx.outboundSendQueueActive) {
    ctx.outboundSendQueueActive = true;
    pendingDrain = setImmediate(drainOutbound);
  }
  if (history && pendingDrain) {
    clearImmediate(pendingDrain);
    pendingDrain = null;
    queueMicrotask(drainOutbound);
  }
}

async function drainOutbound() {
  pendingDrain = null;
  let frames = 0, bytes = 0;
  try {
    while (ctx.outboundSendQueue.length > 0) {
      const item = ctx.outboundSendQueue.shift();
      ctx.outboundSendQueueBytes = Math.max(0, Number(ctx.outboundSendQueueBytes || 0) - Number(item?.bytes || 0));
      const msg = item?.msg ?? item;
      try {
        const outcome = await sendNow(msg, item?.socket, item?.isCurrent);
        item?.resolve?.(outcome);
      } catch (e) {
        console.error(`[WS] Error sending message ${msg?.type}:`, e.message);
        const outcome = msg ? bufferMessage(msg, 'Send failed') : 'dropped';
        item?.resolve?.(outcome);
      }
      bytes += item?.bytes || 0;
      if (++frames >= DRAIN_BATCH_FRAMES || bytes >= DRAIN_BATCH_BYTES) {
        if (ctx.outboundSendQueue.length) await new Promise(resolve => setImmediate(resolve));
        frames = bytes = 0;
      }
    }
  } finally {
    ctx.outboundSendQueueActive = false;
    if (ctx.outboundSendQueue.length > 0) scheduleOutboundDrain();
  }
}

export async function sendToServer(msg, { isCurrent } = {}) {
  if (!canSendHistoryChunk(msg)) return 'dropped';
  if (!ctx.ws || ctx.ws.readyState !== WebSocket.OPEN) return bufferMessage(msg, 'Disconnected');
  const bytes = messageBytes(msg);
  const maxBytes = Math.max(1, Number(ctx.outboundSendQueueMaxBytes) || 8 * 1024 * 1024);
  if (bytes > maxBytes) {
    console.warn(`[WS] Outbound message exceeds byte budget, dropping: ${msg.type}`);
    return 'dropped';
  }
  while (TERMINAL_TYPES.has(msg.type)
      && Number(ctx.outboundSendQueueBytes || 0) + bytes > maxBytes) {
    const nonTerminal = ctx.outboundSendQueue.findIndex(item => !TERMINAL_TYPES.has(item?.msg?.type));
    if (nonTerminal < 0) break;
    removeOutboundAt(nonTerminal);
  }
  if (Number(ctx.outboundSendQueueBytes || 0) + bytes > maxBytes) {
    console.warn(`[WS] Outbound queue byte budget exceeded, dropping: ${msg.type}`);
    return 'dropped';
  }
  const promise = new Promise((resolve, reject) => {
    const connectionScoped = isSocketScoped(msg);
    ctx.outboundSendQueue.push({ msg, bytes, resolve, reject, isCurrent, socket: connectionScoped ? ctx.ws : null });
    ctx.outboundSendQueueBytes = Number(ctx.outboundSendQueueBytes || 0) + bytes;
  });
  scheduleOutboundDrain(isHistoryFrame(msg));
  return promise;
}

export async function flushMessageBuffer() {
  if (ctx.messageBuffer.length === 0) return;
  const buffered = ctx.messageBuffer.splice(0);
  ctx.messageBufferBytes = 0;
  console.log(`[WS] Flushing ${buffered.length} buffered messages...`);
  for (const msg of buffered) await sendToServer(msg);
  console.log('[WS] Flush queued');
}

export async function parseMessage(data) {
  try {
    const parsed = JSON.parse(data.toString());
    if (ctx.sessionKey && isEncrypted(parsed)) return await decrypt(parsed, ctx.sessionKey);
    return parsed;
  } catch (e) {
    console.error('Failed to parse message:', e);
    return null;
  }
}
