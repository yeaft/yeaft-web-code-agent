import { createHash } from 'node:crypto';
import WebSocket from 'ws';
import {
  DEFAULT_SSE_MAX_LINE_BYTES, LLMAbortError, LLMHeadersTimeoutError, LLMServerError,
  classifyAuthError, serializeModelRequestBody, getModelFetchAdmission,
} from './adapter.js';
import { requestOwner } from './provider-state.js';
import { acquireSocket, muxHeader, parkSocket, upgraded } from './responses-mux.js';
import { responsesSocketUrl } from './responses-endpoint.js';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
// Negotiated v1 proxy limit, including the routing envelope.
const muxFrameBytes = 16 * 1024 * 1024;
const terminal = new Set(['response.completed', 'response.incomplete', 'response.failed', 'response.error']);

/** Resolve only after Upgrade. Never follow redirects with credentials or echo server bodies. */
function connect(url, apiKey, signal, handshakeTimeout, offerMux = false) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new LLMAbortError());
    const socket = new WebSocket(url, {
      headers: { Authorization: `Bearer ${apiKey}`, ...(offerMux ? { [muxHeader]: '1' } : {}) }, handshakeTimeout,
      maxPayload: DEFAULT_SSE_MAX_LINE_BYTES, perMessageDeflate: false, agent: false,
      // Do not allow hosts-file overrides to send a cleartext bearer token elsewhere.
      ...(new URL(url).hostname === 'localhost' && url.startsWith('ws:')
        ? { lookup: (_name, _opts, done) => done(null, '127.0.0.1', 4), family: 4 } : {}),
    });
    const abort = () => { reject(new LLMAbortError()); socket.terminate(); };
    signal?.addEventListener('abort', abort, { once: true });
    const detach = () => signal?.removeEventListener('abort', abort);
    socket.once('upgrade', res => upgraded(socket, res, offerMux));
    socket.once('open', () => { detach(); resolve(socket); });
    socket.once('close', detach);
    socket.once('unexpected-response', (req, res) => {
      const status = res.statusCode;
      reject([401, 403].includes(status) ? classifyAuthError(status, '')
        : new Error(`Responses WebSocket upgrade rejected (HTTP ${status})`));
      res.destroy();
      socket.terminate();
    });
    // Also covers the idle period and termination during handshake.
    socket.on('error', err => {
      detach();
      reject(new Error(`Responses WebSocket connection failed (${err.code || 'upgrade/TLS'}). Check URL and certificate.`));
    });
  });
}

export async function checkResponsesSocket({ baseUrl, apiKey }) {
  const url = responsesSocketUrl(baseUrl);
  if (!url || typeof apiKey !== 'string' || !apiKey.trim()) throw new Error('WebSocket URL and API key required');
  const socket = await connect(url, apiKey, null, 7000);
  socket.terminate();
  return { source: 'websocket-upgrade' };
}

// One response per lease. Re-encode one complete JSON object per SSE line so
// the existing parser owns tool validation, usage, filtering and stop semantics.
function receive(socket, signal, timeout, onResponseHeaders) {
  let controller;
  let ended = false;
  const firstFrame = Promise.withResolvers();
  let first = true;
  const timer = setTimeout(() => fail(new LLMHeadersTimeoutError()), timeout);
  const abort = () => fail(new LLMAbortError());
  const closed = () => fail(new LLMServerError('Responses WebSocket closed before completion', 0));
  function detach() {
    ended = true;
    firstFrame.resolve(false);
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    socket.off('message', message).off('close', closed).off('error', closed);
  }
  function fail(error) {
    if (ended) return;
    detach();
    controller.error(error);
    socket.terminate();
  }
  function message(data, binary) {
    try {
      const event = socket.streamId ? data : binary ? null : JSON.parse(data.toString());
      if (typeof event?.type !== 'string') throw new Error();
      if (first) {
        first = false;
        // Only a definitive rejection before any accepted event is safe to resend.
        firstFrame.resolve(event.type === 'error' && !event.response
          && ['previous_response_not_found', 'previous_response_id_not_found'].includes(event.error?.code || event.code));
        clearTimeout(timer);
        onResponseHeaders?.();
      }
      if (event.type === 'error' || event.type === 'response.cancelled') {
        event.error ??= { code: event.code || event.type, message: event.message || event.type };
        event.type = 'response.error';
      }
      if (event.type === 'response.completed' && (!event.response || (event.response.status && event.response.status !== 'completed'))) {
        throw new Error();
      }
      controller.enqueue(Buffer.from(`data: ${JSON.stringify(event)}\n\n`));
      if (terminal.has(event.type)) {
        detach();
        controller.close();
      } else if (controller.desiredSize <= 0) {
        // Never pause other lanes behind a slow consumer. Limit this lane's
        // outstanding data instead, allowing a full-size event in one read.
        if (!socket.streamId) socket.pause();
        else if (controller.desiredSize < -muxFrameBytes) fail(new LLMServerError('Responses stream consumer too slow', 0));
      }
    } catch { fail(new Error('Invalid Responses WebSocket event')); }
  }
  const stream = new ReadableStream({
    start(value) { controller = value; },
    pull() { if (!socket.streamId) socket.resume(); },
    cancel() { detach(); socket.terminate(); },
  }, new ByteLengthQueuingStrategy({ highWaterMark: 256 * 1024 }));
  signal?.addEventListener('abort', abort, { once: true });
  socket.on('message', message).once('close', closed).once('error', closed);
  return { stale: firstFrame.promise, response: new Response(stream, { headers: { 'content-type': 'text/event-stream' } }), detach };
}

// Completed history re-encodes plain assistant text without response-only
// envelope metadata. Never normalize away reasoning, tools or annotations.
function finalPrefix(output) {
  if (output.length !== 1) return output;
  const { id, status, type, role, content, ...extra } = output[0];
  if (type !== 'message' || role !== 'assistant' || !Array.isArray(content)
      || (status && status !== 'completed')) return output;
  // Copilot Astra marks even a plain completed answer with this phase.
  // Commentary and other non-final phases must still force a full resync.
  if (extra.phase === 'final_answer') delete extra.phase;
  return [{ type, role, ...extra, content: content.map(part => {
    if (part?.type !== 'output_text') return part;
    const { type, text, ...copy } = part;
    for (const field of ['annotations', 'logprobs']) {
      if (Array.isArray(copy[field]) && !copy[field].length) delete copy[field];
    }
    return { type, text, ...copy };
  }) }];
}

// Keep only hashes and connection metadata, not request payloads, callback
// closures or the previous query's abort tree, while waiting for a follow-up.
function idleConnection(entry, signal, unmanaged, key) {
  const { socket } = entry;
  let onDiscard;
  const detachAbort = () => {
    signal?.removeEventListener('abort', close);
    signal = null;
  };
  const discard = () => {
    clearTimeout(timer);
    detachAbort();
    socket.off('close', discard).off('message', close);
    if (unmanaged?.get(key) === entry) unmanaged.delete(key);
    onDiscard?.();
    onDiscard = null;
  };
  const close = () => { discard(); socket.terminate(); };
  let timer = setTimeout(close, 60_000).unref();
  signal?.addEventListener('abort', close, { once: true });
  socket.once('close', discard).once('message', close);
  return Object.assign(entry, {
    discard, close,
    open: () => socket.readyState === WebSocket.OPEN,
    park(callback) {
      onDiscard = callback;
      detachAbort();
      clearTimeout(timer);
      timer = setTimeout(close, 300_000).unref();
      parkSocket(socket, true);
    },
  });
}

/** Without an Engine checkout, only the original identity object can
 * continue tool calls. No response ID is ever taken from disk or extraBody. */
export class ResponsesWebSocket {
  #idle = new WeakMap();

  async dispatch(options, fresh = false) {
    const { url, apiKey, body, context, identity, signal, beforeRequestDispatch, onRequestStart,
      getHeadersTimeoutMs, onResponseHeaders, maxRequestBodyBytes, exposure } = options;
    const owner = requestOwner(identity);
    const key = !exposure.single && owner && context.capabilities.nativeReasoningState && !body.conversation && !body.background ? identity : null;
    const { input, stream, ...params } = body;
    delete params.stream_id; // routing is transport-owned, never from extraBody
    const turn = key && exposure.turn;
    const route = key && digest([owner, context.origin, url]);
    const scope = key && digest(params);
    const prior = !fresh && key && (turn ? turn.take() : this.#idle.get(key));
    let socket;
    let receiveLease;
    let saved = false;
    const frame = { ...params, type: 'response.create', input };
    exposure.release = () => {
      receiveLease?.detach();
      if (!saved) socket?.terminate();
    };
    if (prior) {
      prior.discard();
      socket = prior.socket;
      if (prior.transport === this && prior.route === route && socket.readyState === WebSocket.OPEN) {
        parkSocket(socket, false);
        if (scope === prior.scope && input.length > prior.length && digest(input.slice(0, prior.length)) === prior.prefix) {
          frame.previous_response_id = prior.id;
          frame.input = input.slice(prior.length);
        } else if (!turn) {
          socket.terminate();
          socket = null;
        }
      } else {
        socket.terminate();
        socket = null;
      }
    }
    // Preserve preflight validation before a new handshake. On reused lanes
    // serialize just once, after adding the actual stream ID.
    const preflight = !socket && maxRequestBodyBytes != null
      ? serializeModelRequestBody(frame, maxRequestBodyBytes) : null;
    const limit = getHeadersTimeoutMs?.() ?? 120000;
    if (limit <= 0) throw new LLMHeadersTimeoutError();
    if (!socket) {
      const origin = context.origin;
      const poolKey = owner && origin?.providerId && digest([owner.instanceScope, owner.ownerScope,
        origin.providerId, origin.credentialScopeId, url, apiKey]);
      socket = await acquireSocket(poolKey, (offer, ms) => connect(url, apiKey, signal, ms, offer), signal, Math.min(15000, limit));
    }
    if (socket.streamId) frame.stream_id = socket.streamId;
    const { body: serialized } = socket.streamId
      ? serializeModelRequestBody(frame, Math.min(maxRequestBodyBytes ?? Infinity, muxFrameBytes))
      : preflight ?? serializeModelRequestBody(frame, maxRequestBodyBytes);
    await beforeRequestDispatch?.();
    await getModelFetchAdmission()?.();
    if (signal?.aborted) throw new LLMAbortError();
    // A parked socket may have expired during admission. No bytes have
    // been sent; rebuild the request without its connection-local ID.
    if (prior && !fresh && socket.readyState !== WebSocket.OPEN) {
      exposure.release();
      return this.dispatch(options, true);
    }
    if (socket.readyState !== WebSocket.OPEN) throw new LLMServerError('Responses WebSocket disconnected before dispatch', 0);
    const timeout = getHeadersTimeoutMs?.() ?? limit;
    if (timeout <= 0) throw new LLMHeadersTimeoutError();
    onRequestStart?.(timeout);
    if (signal?.aborted) throw new LLMAbortError();
    receiveLease = receive(socket, signal, timeout, onResponseHeaders);
    exposure.replayUnsafe = true;
    socket.send(serialized, error => { if (error) socket.terminate(); });
    if (frame.previous_response_id && await receiveLease.stale) {
      exposure.release();
      exposure.replayUnsafe = false;
      return this.dispatch(options, true);
    }
    exposure.commit = (id, output, final) => {
      if (!key || !stream || typeof id !== 'string' || !id || signal?.aborted || socket.readyState !== WebSocket.OPEN) return;
      const prefix = digest([...input, ...(final ? finalPrefix(output) : output)]);
      const candidate = idleConnection({ transport: this, route, scope, prefix,
        length: input.length + output.length, id, socket, final }, signal, turn ? null : this.#idle, key);
      if (turn) turn.save(candidate);
      else {
        this.#idle.get(key)?.close();
        this.#idle.set(key, candidate);
      }
      saved = true;
    };
    return { response: receiveLease.response, body: frame, effectiveContext: context };
  }
}
