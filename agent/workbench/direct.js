import { open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import ctx from '../context.js';
import { canonicalWorkspaceReadPath, serializeCreationFileAccess } from './file-ops.js';
import { receiveUpload } from './upload.js';
import { UPLOAD_SLICE_BYTES as SLICE } from '../upload-frame.js';
import { sendWorkbenchResult } from './request-routing.js';

// One staging slot per authenticated client. The data channel cannot execute
// commands: only a separately authorized WS request can consume a slot.
const peers = new Map();
const negotiating = new Map();
const token = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
function check(ok) { if (!ok) throw new Error('Direct transfer unavailable'); }

export function closeDirect(socket, clientId) {
  if (negotiating.get(clientId)?.socket === socket) negotiating.delete(clientId);
  const peer = peers.get(clientId);
  if (peer?.socket === socket && peer) peer.close();
}

function stage(peer, data) {
  if (typeof data === 'string') {
    const [ticket, length] = data.split(':');
    const size = Number(length);
    check(data.length < 48 && token(ticket) && Number.isSafeInteger(size) && size >= 0 && size <= SLICE);
    peer.slot = { ticket, data: Buffer.alloc(size), used: 0 };
  } else {
    const slot = peer.slot;
    check(slot && data instanceof ArrayBuffer && data.byteLength && data.byteLength <= 16384
      && slot.used + data.byteLength <= slot.data.length);
    slot.data.set(new Uint8Array(data), slot.used);
    slot.used += data.byteLength;
  }
  if (peer.slot.used === peer.slot.data.length) peer.channel.send(peer.slot.ticket);
}

async function negotiate(msg, socket) {
  const { _requestClientId: client, _requestUserId: owner, peerId, offer } = msg;
  check(typeof offer === 'string' && offer.length <= 32768 && !/^m=(?!application )/m.test(offer));
  closeDirect(socket, client);
  const attempt = { socket };
  negotiating.set(client, attempt);
  let rtc;
  try {
    rtc = (await import('@roamhq/wrtc')).default;
    check(negotiating.get(client) === attempt && socket === ctx.ws && socket.readyState === 1);
  } finally {
    if (negotiating.get(client) === attempt) negotiating.delete(client);
  }
  check(peers.size < 12);
  const stun = process.env.YEAFT_DIRECT_STUN;
  const pc = new rtc.RTCPeerConnection({ iceServers: stun?.startsWith('stun:') ? [{ urls: stun }] : [] });
  let expiry;
  const peer = { client, owner, peerId, socket, close, touch };
  peers.set(client, peer);
  function close() {
    if (peers.get(client) !== peer) return;
    peers.delete(client);
    socket.off('close', close);
    clearTimeout(expiry);
    peer.slot = null;
    pc.close();
  }
  function touch(ms = 300000) {
    clearTimeout(expiry);
    expiry = setTimeout(close, ms).unref();
  }
  socket.once('close', close);
  touch(15000);
  pc.ondatachannel = ({ channel }) => {
    if (peer.channel || channel.label !== peerId || !channel.ordered || peers.get(client) !== peer) return close();
    peer.channel = channel;
    channel.binaryType = 'arraybuffer';
    channel.onclose = channel.onerror = close;
    channel.onmessage = ({ data }) => {
      try { stage(peer, data); } catch { close(); }
    };
    touch();
  };
  try {
    await pc.setRemoteDescription({ type: 'offer', sdp: offer });
    await pc.setLocalDescription(await pc.createAnswer());
    const deadline = Date.now() + 1700;
    while (pc.iceGatheringState !== 'complete' && Date.now() < deadline) await delay(20);
    check(peers.get(client) === peer);
    return { answer: pc.localDescription.sdp };
  } catch (error) { close(); throw error; }
}

async function download(msg, channel, valid) {
  const { offset, ticket } = msg;
  check(Number.isSafeInteger(offset) && offset >= 0 && offset % SLICE === 0);
  const path = await canonicalWorkspaceReadPath(msg.filePath, msg.workDir);
  const file = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await file.stat();
    const version = s => [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs].join(':');
    check(stat.isFile() && offset <= stat.size && stat.size <= 256 * 1024 * 1024
      && (!offset || version(stat) === msg.version));
    const data = Buffer.alloc(Math.min(SLICE, stat.size - offset));
    let used = 0;
    while (used < data.length) {
      const { bytesRead } = await file.read(data, used, data.length - used, offset + used);
      check(bytesRead > 0);
      used += bytesRead;
    }
    check(version(await file.stat()) === version(stat) && valid());
    channel.send(`${ticket}:${used}`);
    const deadline = Date.now() + 20000;
    for (let i = 0; i < used; i += 16384) {
      while (channel.bufferedAmount > 524288) {
        check(Date.now() < deadline && valid());
        await delay(5);
      }
      check(valid());
      channel.send(data.subarray(i, i + 16384));
    }
    return { size: stat.size, version: version(stat) };
  } finally { await file.close(); }
}

async function execute(msg, socket) {
  const { _requestClientId: client, _requestUserId: owner, ticket, peerId } = msg;
  check(process.env.YEAFT_DIRECT_FILES !== '0' && client && owner && msg._workbenchRequestId
    && msg.workbenchRouteKey && msg.workbenchWorkspaceGeneration && msg.workDir && token(peerId));
  if (msg.action === 'offer') return negotiate(msg, socket);
  const peer = peers.get(client);
  const valid = () => peers.get(client) === peer && ctx.ws === socket && socket.readyState === 1 && peer.channel?.readyState === 'open';
  check(peer && peer.socket === socket && peer.owner === owner && peer.peerId === peerId && token(ticket) && valid() && !peer.busy);
  peer.busy = true;
  peer.touch();
  try {
    if (msg.action === 'get') return await download(msg, peer.channel, valid);
    const slot = peer.slot;
    check(msg.action === 'put' && slot?.ticket === ticket && slot.used === slot.data.length);
    peer.slot = null;
    const { id, name, size, offset } = msg;
    const dirPath = await canonicalWorkspaceReadPath(msg.dirPath || '.', msg.workDir);
    check(valid());
    return await receiveUpload({ ...msg, uploadChunk: { id, name, size, offset, data: slot.data } },
      msg.workDir, serializeCreationFileAccess, ctx.CONFIG.yeaftDir, valid, dirPath);
  } finally { peer.busy = false; }
}

export async function directRequest(msg, socket) {
  let result;
  try { result = { success: true, complete: false, ...await execute(msg, socket) }; }
  catch { result = { success: false, error: 'Direct transfer unavailable', complete: false }; }
  if (socket === ctx.ws) return sendWorkbenchResult(ctx, msg, {
    type: 'file_op_result', operation: 'direct', conversationId: msg.conversationId, ...result,
  });
}
