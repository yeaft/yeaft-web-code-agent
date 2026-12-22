import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import { LLMAbortError, LLMHeadersTimeoutError } from './adapter.js';

// v1: explicit upgrade agreement, one response per lane, stream.close retires
// just that lane. This is not implied by generic Responses WS support.
export const muxHeader = 'x-yeaft-responses-mux';
const limit = 16;
const pools = new Map();
const opening = new Map();
const network = new WeakMap();
const negotiated = new WeakSet();

export function upgraded(socket, response, offered) {
  network.set(socket, response.socket);
  if (offered && response.headers[muxHeader] === '1') negotiated.add(socket);
}

// Only unref the underlying Node socket when *all* lanes are parked.
export function parkSocket(socket, parked) {
  if (socket instanceof Lane) {
    socket.parked = parked;
    if (parked && socket.hub.busy()) return;
    socket = socket.hub.socket;
  }
  if (parked) network.get(socket)?.unref();
  else network.get(socket)?.ref();
}

class Lane extends EventEmitter {
  streamId = randomUUID();
  parked = false;
  closed = false;
  constructor(hub) {
    super();
    this.hub = hub;
    parkSocket(this, false);
  }
  get readyState() { return this.closed ? WebSocket.CLOSED : this.hub.socket.readyState; }
  send(data, callback) { this.hub.socket.send(data, callback); }
  terminate() {
    if (this.closed) return;
    this.closed = true;
    this.hub.release(this.streamId);
    this.emit('close');
  }
}

class Hub {
  lanes = new Map();
  constructor(key, socket) {
    this.socket = socket;
    const group = pools.get(key) ?? new Set();
    pools.set(key, group);
    group.add(this);
    const remove = () => {
      group.delete(this);
      if (!group.size && pools.get(key) === group) pools.delete(key);
    };
    socket.once('close', () => {
      remove();
      for (const lane of this.lanes.values()) lane.terminate();
    });
    socket.on('message', (data, binary) => {
      let event;
      try { if (!binary) event = JSON.parse(data.toString()); } catch { /* fail closed below */ }
      if (typeof event?.stream_id !== 'string' || !event.stream_id) return socket.terminate();
      // A late frame after local cancellation cannot belong to another lane.
      // IDs are random, never indices that could be recycled.
      this.lanes.get(event.stream_id)?.emit('message', event, false);
    });
  }
  busy() { return [...this.lanes.values()].some(lane => !lane.parked); }
  acquire() {
    if (this.socket.readyState !== WebSocket.OPEN || this.lanes.size >= limit) return;
    const lane = new Lane(this);
    this.lanes.set(lane.streamId, lane);
    return lane;
  }
  release(id) {
    this.lanes.delete(id);
    if (this.socket.readyState !== WebSocket.OPEN) return;
    if (!this.lanes.size) return this.socket.terminate();
    this.socket.send(JSON.stringify({ type: 'stream.close', stream_id: id }), err => {
      if (err) this.socket.terminate();
    });
    if (!this.busy()) parkSocket(this.socket, true);
  }
}

// Wait only for capability discovery. Abort and deadlines belong to the
// individual waiter, not to the other request performing the Upgrade.
async function waitForUpgrade(pending, signal, ms) {
  const stop = Promise.withResolvers();
  const abort = () => stop.reject(new LLMAbortError());
  const timer = setTimeout(() => stop.reject(new LLMHeadersTimeoutError()), ms);
  signal?.addEventListener('abort', abort, { once: true });
  try { return await Promise.race([pending, stop.promise]); }
  finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

/** Share only negotiated physical connections, never conversation state.
 * key is an opaque instance/owner/provider/credential/endpoint digest. */
export async function acquireSocket(key, dial, signal, timeout) {
  if (!key) return dial(false, timeout);
  const deadline = Date.now() + timeout;
  for (;;) {
    if (signal?.aborted) throw new LLMAbortError();
    const left = deadline - Date.now();
    if (left <= 0) throw new LLMHeadersTimeoutError();
    for (const hub of pools.get(key) || []) {
      const lane = hub.acquire();
      if (lane) return lane;
    }
    const pending = opening.get(key);
    if (pending) {
      if (await waitForUpgrade(pending, signal, left)) continue;
      // No agreement or the first caller disconnected. Other callers must
      // still get their own authenticated socket, never the first caller's.
      return dial(false, Math.max(1, deadline - Date.now()));
    }
    const ready = Promise.withResolvers();
    opening.set(key, ready.promise);
    try {
      const socket = await dial(true, left);
      if (!negotiated.has(socket) || socket.readyState !== WebSocket.OPEN) return socket;
      const hub = new Hub(key, socket);
      ready.resolve(true);
      return hub.acquire();
    } finally {
      opening.delete(key);
      ready.resolve(false);
    }
  }
}
