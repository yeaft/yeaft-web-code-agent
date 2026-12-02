/**
 * agent/peer/service.js — Agent-to-Agent E2E encrypted collaboration service.
 *
 * Security & reliability invariants:
 *   - Ephemeral Curve25519 keypair per connection (forward secrecy) with
 *     low-order key rejection (in crypto.js).
 *   - Authenticated metadata binding inside ciphertext: `protocolVersion`,
 *     `fromAgentId`, `toAgentId`, `kind`, `requestId`, `ts`.
 *   - Cryptographic verification happens BEFORE replay-state mutation; replay
 *     freshness uses the authenticated inner `ts` and per-peer non-evicting
 *     buckets.
 *   - Atomic request-ID deduplication prevents duplicate execution of inbound
 *     `peer_ask` / `peer_exec` requests.
 *   - Pending outbound RPCs bind `peer_response` and `peer_message` to the
 *     exact target `agentId` AND `peerPublicKey`.
 *   - Ambiguous target names are rejected instead of picking the first match.
 *   - Caller abort/timeout sends an authenticated `peer_cancel` to abort the
 *     remote Engine or shell process; disconnect aborts all active inbound and
 *     outbound work.
 *   - Bounded inbound concurrency (global + per-peer).
 */

import { randomUUID } from 'crypto';
import { existsSync } from 'fs';
import { resolve } from 'path';
import {
  generatePeerKeyPair,
  isValidPeerPublicKey,
  sealPeerPayload,
  openPeerPayload,
  PeerReplayGuard,
  PeerRequestDeduplicator,
} from './crypto.js';
import {
  normalizeConversationTopic,
  resolveConversationTopic,
  buildLocalPeerSessionId,
  appendPeerSessionEntry,
  runPeerAgentTurn,
} from './peer-session.js';
import { runShellCommand } from '../yeaft/tools/bash.js';
import { getRuntimePlatformInfo } from '../yeaft/runtime-platform.js';

export const PEER_PROTOCOL_VERSION = 1;
export const MAX_PEER_HOPS = 4;
export const MAX_CONCURRENT_INBOUND = 8;
export const MAX_CONCURRENT_PER_PEER = 4;

const DEFAULT_LIST_TIMEOUT_MS = 15_000;
const DEFAULT_ASK_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_ASK_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_EXEC_TIMEOUT_MS = 120_000;
const MAX_EXEC_TIMEOUT_MS = 600_000;
const CANCELLED_RECORD_TTL_MS = 10 * 60 * 1000;
const MAX_CANCELLED_RECORDS = 4096;

export class PeerService {
  /**
   * @param {{
   *   sendToServer: (msg: object) => any,
   *   getSelfAgentId: () => string|null,
   *   getSelfAgentName?: () => string,
   *   getYeaftDir: () => string,
   *   getWorkDir?: () => string,
   *   runPeerTurnImpl?: typeof runPeerAgentTurn,
   *   runShellCommandImpl?: typeof runShellCommand,
   *   openPeerPayloadImpl?: typeof openPeerPayload,
   *   maxConcurrentInbound?: number,
   *   maxConcurrentPerPeer?: number,
   * }} deps
   */
  constructor(deps = {}) {
    this.sendToServer = deps.sendToServer;
    this.getSelfAgentId = deps.getSelfAgentId || (() => null);
    this.getSelfAgentName = deps.getSelfAgentName || (() => 'local-agent');
    this.getYeaftDir = deps.getYeaftDir || (() => '');
    this.getWorkDir = deps.getWorkDir || (() => process.cwd());
    this.runPeerTurnImpl = deps.runPeerTurnImpl || runPeerAgentTurn;
    this.runShellCommandImpl = deps.runShellCommandImpl || runShellCommand;
    this.openPeerPayloadImpl = deps.openPeerPayloadImpl || openPeerPayload;
    this.maxConcurrentInbound = deps.maxConcurrentInbound || MAX_CONCURRENT_INBOUND;
    this.maxConcurrentPerPeer = deps.maxConcurrentPerPeer || MAX_CONCURRENT_PER_PEER;

    this.keyPair = generatePeerKeyPair();
    this.replayGuard = new PeerReplayGuard();
    this.requestDeduplicator = new PeerRequestDeduplicator();

    /** Monotonic transport generation incremented on disconnect / key rotation */
    this.transportGeneration = 0;
    /** @type {Map<string, number>} Per-peer connection generation incremented on peer_offline */
    this.peerGenerations = new Map();
    /** @type {Set<string>} Bounded invalidated `${agentId}::${connectionId}` entries from superseded sockets */
    this.invalidatedConnections = new Set();
    /** @type {Map<string, number>} Bounded authenticated cancellation records: `${fromAgentId}::${targetRequestId}` -> ts */
    this.cancelledRequests = new Map();

    /** @type {Map<string, object>} Cached peer summaries by agentId */
    this.peerCache = new Map();
    /** @type {Map<string, { resolve: Function, reject: Function, timer: any }>} */
    this.pendingListRequests = new Map();
    /** @type {Map<string, { toAgentId: string, toPublicKey: string, kind: string, conversationTopic: string, localPeerSessionId: string, messagesFromPeer: object[], resolve: Function, reject: Function, timer: any, cleanupAbort?: Function }>} */
    this.pendingPeerRequests = new Map();
    /** @type {Map<string, { fromAgentId: string, controller: AbortController }>} Keyed by `${fromAgentId}::${requestId}` */
    this.activeInboundRequests = new Map();
  }

  getPublicKeyBase64() {
    return this.keyPair.publicKeyBase64;
  }

  /**
   * Rotate the ephemeral Curve25519 keypair (called on each new WS connection).
   * @returns {string} New base64 public key
   */
  rotateKeyPair() {
    this.transportGeneration += 1;
    this.keyPair = generatePeerKeyPair();
    this.replayGuard.clear();
    this.requestDeduplicator.clear();
    this.cancelledRequests.clear();
    this.invalidatedConnections.clear();
    return this.keyPair.publicKeyBase64;
  }

  /**
   * Announce the current public key to the Server after registration.
   */
  announcePublicKey() {
    if (typeof this.sendToServer !== 'function') return;
    this.sendToServer({
      type: 'peer_key_announce',
      peerPublicKey: this.keyPair.publicKeyBase64,
    });
  }

  /**
   * Fail fast all pending outbound RPCs and abort all active inbound peer tasks
   * when the Server WebSocket disconnects. Inbound slots remain held until
   * their respective workers settle in `finally`.
   */
  handleTransportDisconnect(reason = 'Agent disconnected from server') {
    this.transportGeneration += 1;
    this.cancelledRequests.clear();
    this.invalidatedConnections.clear();
    for (const [reqId, pending] of this.pendingListRequests) {
      clearTimeout(pending.timer);
      this.pendingListRequests.delete(reqId);
      pending.reject(new Error(reason));
    }
    for (const [reqId, pending] of this.pendingPeerRequests) {
      clearTimeout(pending.timer);
      pending.cleanupAbort?.();
      this.pendingPeerRequests.delete(reqId);
      pending.reject(new Error(reason));
    }
    for (const active of this.activeInboundRequests.values()) {
      try { active.controller.abort(new Error(reason)); } catch { /* ignore */ }
    }
    this.peerCache.clear();
  }

  /**
   * Request the list of online same-owner peer Agents from the Server.
   * @param {{ timeoutMs?: number }} [opts]
   * @returns {Promise<object[]>}
   */
  listPeers({ timeoutMs = DEFAULT_LIST_TIMEOUT_MS } = {}) {
    if (typeof this.sendToServer !== 'function') {
      return Promise.reject(new Error('Peer service is not connected to server.'));
    }
    const requestId = `peer-list-${randomUUID()}`;
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pendingListRequests.delete(requestId);
        rejectPromise(new Error(`Timed out waiting for peer list (${timeoutMs}ms).`));
      }, timeoutMs);

      this.pendingListRequests.set(requestId, {
        resolve: resolvePromise,
        reject: rejectPromise,
        timer,
      });

      this.sendToServer({
        type: 'peer_list_request',
        requestId,
      });
    });
  }

  /**
   * Resolve a target identifier (agentId, instanceId, or name) to a unique live peer.
   * Exact agentId/instanceId match wins; ambiguous aliases are rejected with
   * the list of matching IDs so commands can never hit the wrong host.
   *
   * @param {string} target
   * @returns {Promise<object>}
   */
  async resolvePeer(target) {
    const query = String(target || '').trim();
    if (!query) throw new Error('target Agent identifier (agentId, instanceId, or name) is required.');

    const peers = await this.listPeers();

    const pickUnique = (matches, label) => {
      if (matches.length === 1) return matches[0];
      if (matches.length > 1) {
        const candidates = matches
          .map(p => `${p.name} (instanceId=${p.instanceId || p.agentId}, agentId=${p.agentId})`)
          .join('; ');
        throw new Error(
          `Ambiguous peer target "${query}" matched ${matches.length} online Agents by ${label}: ${candidates}. Specify the exact agentId or instanceId.`,
        );
      }
      return null;
    };

    const lower = query.toLowerCase();
    const found = pickUnique(peers.filter(p => p.agentId === query), 'agentId')
      || pickUnique(peers.filter(p => p.instanceId === query), 'instanceId')
      || pickUnique(peers.filter(p => String(p.name || '').toLowerCase() === lower), 'name')
      || pickUnique(peers.filter(p => String(p.instanceId || '').toLowerCase() === lower), 'instanceId');

    if (!found) {
      const available = peers.map(p => `${p.name} (${p.instanceId || p.agentId})`).join(', ');
      throw new Error(
        available
          ? `Peer Agent "${query}" not found online. Online peers: ${available}`
          : `Peer Agent "${query}" not found. No other same-owner Agents are currently online.`,
      );
    }
    if (!isValidPeerPublicKey(found.peerPublicKey)) {
      throw new Error(`Peer Agent "${found.name || found.agentId}" does not advertise a valid E2E encryption key (please upgrade that Agent).`);
    }
    return found;
  }

  /**
   * Ask a peer Agent to collaborate inside a dedicated Peer Session.
   */
  async askPeer({
    target,
    message,
    conversationTopic = null,
    peerSessionId = null,
    cwd = '',
    timeoutMs = DEFAULT_ASK_TIMEOUT_MS,
    hopChain = [],
    signal = null,
  }) {
    if (!message || !String(message).trim()) {
      throw new Error('message is required for PeerAgentAsk.');
    }
    if (signal?.aborted) {
      throw new Error('PeerAgentAsk aborted before dispatch.');
    }
    const selfId = this.getSelfAgentId();
    const nextHopChain = this.#buildNextHopChain(hopChain, selfId);
    const peer = await this.resolvePeer(target);
    if (nextHopChain.includes(peer.agentId)) {
      throw new Error(`Peer call loop detected: "${peer.name || peer.agentId}" is already in the active call chain (${nextHopChain.join(' -> ')}).`);
    }

    const yeaftDir = this.getYeaftDir();
    const topic = resolveConversationTopic(yeaftDir, peer, { conversationTopic, peerSessionId });
    const localPeerSessionId = buildLocalPeerSessionId(peer, topic);
    const clampedTimeout = Math.min(Math.max(Number(timeoutMs) || DEFAULT_ASK_TIMEOUT_MS, 1000), MAX_ASK_TIMEOUT_MS);
    const requestId = `peer-ask-${randomUUID()}`;
    const startedAt = Date.now();

    if (yeaftDir) {
      appendPeerSessionEntry(
        yeaftDir,
        peer,
        {
          from: 'local-agent',
          role: 'user',
          text: String(message),
          meta: {
            peerDirection: 'outbound',
            peerAgentId: peer.agentId,
            peerAgentName: peer.name,
            requestId,
            kind: 'peer_ask',
          },
        },
        { topic, workDir: this.getWorkDir() },
      );
    }

    const payload = {
      protocolVersion: PEER_PROTOCOL_VERSION,
      fromAgentId: selfId,
      toAgentId: peer.agentId,
      kind: 'peer_ask',
      requestId,
      ts: Date.now(),
      conversationTopic: topic,
      message: String(message),
      cwd: typeof cwd === 'string' ? cwd.trim() : '',
      timeoutMs: clampedTimeout,
      hopChain: nextHopChain,
    };

    const response = await this.#sendEncryptedRequest({
      peer,
      requestId,
      kind: 'peer_ask',
      payload,
      timeoutMs: clampedTimeout,
      conversationTopic: topic,
      localPeerSessionId,
      signal,
    });

    if (yeaftDir && response?.reply) {
      appendPeerSessionEntry(
        yeaftDir,
        peer,
        {
          from: `peer:${peer.agentId}`,
          role: 'assistant',
          text: String(response.reply),
          meta: {
            peerDirection: 'inbound',
            peerAgentId: peer.agentId,
            peerAgentName: peer.name,
            requestId,
            kind: 'peer_reply',
          },
        },
        { topic, workDir: this.getWorkDir() },
      );
    }

    return {
      ok: response?.ok !== false,
      peer: {
        agentId: peer.agentId,
        name: peer.name,
        instanceId: peer.instanceId,
        platform: peer.platform,
        workDir: peer.workDir,
      },
      peerSessionId: localPeerSessionId,
      conversationTopic: topic,
      reply: response?.reply ?? '',
      messagesFromPeer: response?.messagesFromPeer || [],
      error: response?.error || null,
      durationMs: Date.now() - startedAt,
    };
  }

  /**
   * Execute a shell command directly on a peer Agent (like remote SSH exec,
   * using the existing E2E encrypted Agent <-> Server <-> Agent channel).
   */
  async execOnPeer({
    target,
    command,
    cwd = '',
    timeoutMs = DEFAULT_EXEC_TIMEOUT_MS,
    hopChain = [],
    conversationTopic = null,
    peerSessionId = null,
    signal = null,
  }) {
    if (!command || !String(command).trim()) {
      throw new Error('command is required for PeerAgentExec.');
    }
    if (signal?.aborted) {
      throw new Error('PeerAgentExec aborted before dispatch.');
    }
    const selfId = this.getSelfAgentId();
    const nextHopChain = this.#buildNextHopChain(hopChain, selfId);
    const peer = await this.resolvePeer(target);
    if (nextHopChain.includes(peer.agentId)) {
      throw new Error(`Peer exec loop detected: "${peer.name || peer.agentId}" is already in the active call chain.`);
    }

    const clampedTimeout = Math.min(Math.max(Number(timeoutMs) || DEFAULT_EXEC_TIMEOUT_MS, 1000), MAX_EXEC_TIMEOUT_MS);
    const requestId = `peer-exec-${randomUUID()}`;
    const topic = resolveConversationTopic(this.getYeaftDir(), peer, { conversationTopic, peerSessionId });
    const localPeerSessionId = buildLocalPeerSessionId(peer, topic);
    const startedAt = Date.now();

    const payload = {
      protocolVersion: PEER_PROTOCOL_VERSION,
      fromAgentId: selfId,
      toAgentId: peer.agentId,
      kind: 'peer_exec',
      requestId,
      ts: Date.now(),
      conversationTopic: topic,
      command: String(command),
      cwd: typeof cwd === 'string' ? cwd.trim() : '',
      timeoutMs: clampedTimeout,
      hopChain: nextHopChain,
    };

    const response = await this.#sendEncryptedRequest({
      peer,
      requestId,
      kind: 'peer_exec',
      payload,
      timeoutMs: clampedTimeout + 15_000,
      conversationTopic: topic,
      localPeerSessionId,
      signal,
    });

    const yeaftDir = this.getYeaftDir();
    if (yeaftDir) {
      appendPeerSessionEntry(
        yeaftDir,
        peer,
        {
          from: 'local-agent',
          role: 'user',
          text: `[peer_exec] $ ${command}\nexitCode=${response?.exitCode ?? 'unknown'}${response?.timedOut ? ' (timedOut)' : ''}`,
          meta: {
            peerDirection: 'outbound',
            peerAgentId: peer.agentId,
            peerAgentName: peer.name,
            requestId,
            kind: 'peer_exec',
            exitCode: response?.exitCode ?? null,
          },
        },
        { topic, workDir: this.getWorkDir() },
      );
    }

    return {
      ok: response?.ok !== false && response?.exitCode === 0 && !response?.timedOut,
      peer: {
        agentId: peer.agentId,
        name: peer.name,
        instanceId: peer.instanceId,
        platform: response?.platform || peer.platform,
      },
      peerSessionId: localPeerSessionId,
      command: String(command),
      cwd: response?.cwd || cwd || peer.workDir || '',
      stdout: response?.stdout ?? '',
      stderr: response?.stderr ?? '',
      exitCode: response?.exitCode ?? null,
      timedOut: response?.timedOut === true,
      terminationConfirmed: response?.terminationConfirmed !== false,
      error: response?.error || null,
      durationMs: Date.now() - startedAt,
    };
  }

  /**
   * Send a bidirectional message from responder back to initiator (or between peers)
   * inside a Peer Session.
   */
  async sendPeerMessage({
    target,
    peerPublicKey = null,
    conversationTopic = null,
    peerSessionId = null,
    requestId = null,
    text,
    kind = 'info',
  }) {
    if (!text || !String(text).trim()) {
      throw new Error('text is required for PeerSendMessage.');
    }
    let peer = this.peerCache.get(target) || null;
    if (!peer && peerPublicKey && isValidPeerPublicKey(peerPublicKey)) {
      peer = { agentId: target, name: target, instanceId: target, peerPublicKey };
    }
    if (!peer) {
      peer = await this.resolvePeer(target);
    }

    const yeaftDir = this.getYeaftDir();
    const topic = resolveConversationTopic(yeaftDir, peer, { conversationTopic, peerSessionId });
    const localPeerSessionId = buildLocalPeerSessionId(peer, topic);
    const envelopeRequestId = requestId || `peer-msg-${randomUUID()}`;
    const now = Date.now();
    const sealed = await sealPeerPayload(
      {
        protocolVersion: PEER_PROTOCOL_VERSION,
        fromAgentId: this.getSelfAgentId(),
        toAgentId: peer.agentId,
        kind: 'peer_message',
        requestId: envelopeRequestId,
        correlationRequestId: requestId || null,
        conversationTopic: topic,
        messageKind: kind || 'info',
        text: String(text),
        ts: now,
      },
      peer.peerPublicKey,
      this.keyPair.secretKey,
    );

    const transportResult = await Promise.resolve(this.sendToServer({
      type: 'peer_envelope',
      kind: 'peer_message',
      requestId: envelopeRequestId,
      toAgentId: peer.agentId,
      ts: now,
      ...sealed,
    }));
    const accepted = transportResult !== false && transportResult?.dropped !== true;

    if (yeaftDir && accepted) {
      // A standalone PeerSendMessage (without an active turn's requestId) may
      // be the very first entry in the Peer Session; persist it as an attributed
      // turn-opening `user` row so ConversationStore.loadProviderHistoryBySession
      // never discards it as an orphan `assistant` row. Reserve `assistant` for
      // mid-turn replies attached to an existing inbound turn.
      const isTurnReply = Boolean(requestId);
      appendPeerSessionEntry(
        yeaftDir,
        peer,
        {
          from: 'local-agent',
          role: isTurnReply ? 'assistant' : 'user',
          text: isTurnReply
            ? String(text)
            : `[Peer message sent to ${peer.name || peer.agentId}] ${String(text)}`,
          meta: {
            peerDirection: 'outbound',
            peerAgentId: peer.agentId,
            peerAgentName: peer.name,
            requestId: requestId || null,
            kind: 'peer_message',
            messageKind: kind || 'info',
          },
        },
        { topic, workDir: this.getWorkDir() },
      );
    }

    return {
      ok: accepted,
      queued: accepted,
      toAgentId: peer.agentId,
      peerSessionId: localPeerSessionId,
    };
  }

  /**
   * Handle incoming Server messages for the peer subsystem.
   * @param {object} msg
   * @returns {Promise<boolean>} True if message was handled.
   */
  async handleIncomingMessage(msg) {
    if (!msg || typeof msg.type !== 'string') return false;

    switch (msg.type) {
      case 'peer_list_result': {
        const peers = Array.isArray(msg.peers) ? msg.peers : [];
        this.peerCache.clear();
        for (const peer of peers) {
          if (peer?.agentId) this.peerCache.set(peer.agentId, peer);
        }
        const pending = this.pendingListRequests.get(msg.requestId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingListRequests.delete(msg.requestId);
          pending.resolve(peers);
        }
        return true;
      }

      case 'peer_error': {
        if (msg.requestId && this.pendingPeerRequests.has(msg.requestId)) {
          const pending = this.pendingPeerRequests.get(msg.requestId);
          clearTimeout(pending.timer);
          pending.cleanupAbort?.();
          this.pendingPeerRequests.delete(msg.requestId);
          pending.reject(new Error(msg.error || `Peer request failed (${msg.code || 'unknown'}).`));
        }
        if (msg.requestId && this.pendingListRequests.has(msg.requestId)) {
          const pending = this.pendingListRequests.get(msg.requestId);
          clearTimeout(pending.timer);
          this.pendingListRequests.delete(msg.requestId);
          pending.reject(new Error(msg.error || `Peer list failed (${msg.code || 'unknown'}).`));
        }
        return true;
      }

      case 'peer_offline': {
        const offlineId = msg.agentId;
        if (offlineId) {
          const supersededConnId = typeof msg.supersededConnectionId === 'string' && msg.supersededConnectionId
            ? msg.supersededConnectionId
            : null;
          if (supersededConnId) {
            // Invalidate the retired socket, evict any cached public key bound
            // to it so subsequent standalone sends re-discover the rotated key,
            // and abort only workers bound to the retired socket.
            this.#recordInvalidatedConnection(offlineId, supersededConnId);
            const cached = this.peerCache.get(offlineId);
            if (cached && (!cached.connectionId || cached.connectionId === supersededConnId)) {
              this.peerCache.delete(offlineId);
            }
            for (const active of this.activeInboundRequests.values()) {
              if (active.fromAgentId === offlineId && active.fromConnectionId === supersededConnId) {
                try { active.controller.abort(new Error(`Calling peer "${offlineId}" connection was superseded.`)); } catch { /* ignore */ }
              }
            }
            return true;
          }

          if (typeof msg.connectionId === 'string' && msg.connectionId) {
            this.#recordInvalidatedConnection(offlineId, msg.connectionId);
          }
          this.peerGenerations.set(offlineId, (this.peerGenerations.get(offlineId) || 0) + 1);
          this.peerCache.delete(offlineId);
          for (const [reqId, pending] of this.pendingPeerRequests) {
            if (pending.toAgentId === offlineId) {
              clearTimeout(pending.timer);
              pending.cleanupAbort?.();
              this.pendingPeerRequests.delete(reqId);
              pending.reject(new Error(`Peer Agent "${msg.name || offlineId}" disconnected before completing the request.`));
            }
          }
          // Abort any inbound work started by the now-offline caller.
          // Slots remain occupied until each worker settles in `finally`.
          for (const active of this.activeInboundRequests.values()) {
            if (active.fromAgentId === offlineId) {
              try { active.controller.abort(new Error(`Calling peer "${offlineId}" went offline.`)); } catch { /* ignore */ }
            }
          }
        }
        return true;
      }

      case 'peer_envelope': {
        await this.#handlePeerEnvelope(msg);
        return true;
      }

      default:
        return false;
    }
  }

  #buildNextHopChain(hopChain, selfId) {
    const chain = Array.isArray(hopChain) ? hopChain.filter(Boolean).map(String) : [];
    if (chain.length >= MAX_PEER_HOPS) {
      throw new Error(`Maximum peer call depth (${MAX_PEER_HOPS}) exceeded.`);
    }
    if (selfId && !chain.includes(selfId)) {
      chain.push(selfId);
    }
    return chain;
  }

  async #sendCancelEnvelope(peer, targetRequestId) {
    if (typeof this.sendToServer !== 'function') return;
    try {
      const cancelRequestId = `peer-cancel-${randomUUID()}`;
      const now = Date.now();
      const sealed = await sealPeerPayload(
        {
          protocolVersion: PEER_PROTOCOL_VERSION,
          fromAgentId: this.getSelfAgentId(),
          toAgentId: peer.agentId,
          kind: 'peer_cancel',
          requestId: cancelRequestId,
          targetRequestId,
          ts: now,
        },
        peer.peerPublicKey,
        this.keyPair.secretKey,
      );
      this.sendToServer({
        type: 'peer_envelope',
        kind: 'peer_cancel',
        requestId: cancelRequestId,
        toAgentId: peer.agentId,
        ts: now,
        ...sealed,
      });
    } catch {
      // Best-effort cancellation notice
    }
  }

  async #sendEncryptedRequest({ peer, requestId, kind, payload, timeoutMs, conversationTopic, localPeerSessionId, signal }) {
    if (typeof this.sendToServer !== 'function') {
      throw new Error('Peer service is not connected to server.');
    }
    const sealed = await sealPeerPayload(payload, peer.peerPublicKey, this.keyPair.secretKey);

    return new Promise((resolvePromise, rejectPromise) => {
      const failAndCancel = (err) => {
        const current = this.pendingPeerRequests.get(requestId);
        if (!current) return;
        clearTimeout(current.timer);
        current.cleanupAbort?.();
        this.pendingPeerRequests.delete(requestId);
        void this.#sendCancelEnvelope(peer, requestId);
        rejectPromise(err);
      };

      const timer = setTimeout(() => {
        failAndCancel(new Error(`Peer ${kind} to "${peer.name || peer.agentId}" timed out after ${timeoutMs}ms (cancellation sent; remote outcome unconfirmed).`));
      }, timeoutMs);

      let cleanupAbort = null;
      if (signal) {
        const onAbort = () => {
          failAndCancel(new Error(`Peer ${kind} to "${peer.name || peer.agentId}" was aborted (cancellation sent).`));
        };
        if (signal.aborted) {
          clearTimeout(timer);
          rejectPromise(new Error(`Peer ${kind} aborted before send.`));
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
        cleanupAbort = () => signal.removeEventListener('abort', onAbort);
      }

      this.pendingPeerRequests.set(requestId, {
        toAgentId: peer.agentId,
        toPublicKey: peer.peerPublicKey,
        kind,
        conversationTopic,
        localPeerSessionId,
        messagesFromPeer: [],
        resolve: resolvePromise,
        reject: rejectPromise,
        timer,
        cleanupAbort,
      });

      this.sendToServer({
        type: 'peer_envelope',
        kind,
        requestId,
        toAgentId: peer.agentId,
        ts: payload.ts,
        ...sealed,
      });
    });
  }

  async #handlePeerEnvelope(envelope) {
    // Capture transport and sender connection generations BEFORE awaiting
    // decryption/decompression so requests decoded across a disconnect,
    // peer_offline, or socket-supersession boundary are never admitted.
    const transportGenAtArrival = this.transportGeneration;
    const keyPairAtArrival = this.keyPair;
    const senderIdAtArrival = envelope.fromAgentId;
    const senderConnectionId = typeof envelope.fromConnectionId === 'string' && envelope.fromConnectionId
      ? envelope.fromConnectionId
      : null;
    const senderGenAtArrival = senderIdAtArrival
      ? (this.peerGenerations.get(senderIdAtArrival) || 0)
      : 0;

    if (senderIdAtArrival && senderConnectionId && this.#isConnectionInvalidated(senderIdAtArrival, senderConnectionId)) {
      return;
    }

    // 1. Cryptographically authenticate & decrypt FIRST before touching replay state.
    const decrypted = await this.openPeerPayloadImpl(
      { nonce: envelope.nonce, box: envelope.box, z: envelope.z },
      envelope.fromPublicKey,
      keyPairAtArrival.secretKey,
    );
    if (!decrypted || typeof decrypted !== 'object') {
      console.warn(`[Peer] Failed to authenticate/decrypt envelope from ${envelope.fromAgentId}`);
      return;
    }

    // 1b. Recheck transport, sender generation, and socket-supersession fences after async decode/gunzip.
    if (this.transportGeneration !== transportGenAtArrival || this.keyPair !== keyPairAtArrival) {
      return;
    }
    if (senderIdAtArrival && (this.peerGenerations.get(senderIdAtArrival) || 0) !== senderGenAtArrival) {
      return;
    }
    if (senderIdAtArrival && senderConnectionId && this.#isConnectionInvalidated(senderIdAtArrival, senderConnectionId)) {
      return;
    }

    // 2. Verify authenticated metadata bindings inside the ciphertext.
    if (decrypted.protocolVersion !== PEER_PROTOCOL_VERSION) {
      console.warn(`[Peer] Unsupported peer protocol version from ${envelope.fromAgentId}`);
      return;
    }
    if (decrypted.fromAgentId && envelope.fromAgentId && decrypted.fromAgentId !== envelope.fromAgentId) {
      console.warn(`[Peer] Sender mismatch between envelope (${envelope.fromAgentId}) and ciphertext (${decrypted.fromAgentId})`);
      return;
    }
    const selfId = this.getSelfAgentId();
    if (selfId && decrypted.toAgentId && decrypted.toAgentId !== selfId) {
      console.warn(`[Peer] Recipient mismatch: expected ${selfId}, got ${decrypted.toAgentId}`);
      return;
    }
    if (envelope.kind && decrypted.kind && decrypted.kind !== envelope.kind) {
      console.warn(`[Peer] Kind mismatch between envelope (${envelope.kind}) and ciphertext (${decrypted.kind})`);
      return;
    }
    if (envelope.requestId && decrypted.requestId && decrypted.requestId !== envelope.requestId) {
      console.warn(`[Peer] RequestId mismatch between envelope and ciphertext`);
      return;
    }

    // 3. Replay check using the AUTHENTICATED inner timestamp after decryption succeeds.
    const replayVerdict = this.replayGuard.checkAndRecord(
      envelope.fromAgentId,
      envelope.nonce,
      decrypted.ts,
    );
    if (!replayVerdict.ok) {
      console.warn(`[Peer] Rejected authenticated envelope from ${envelope.fromAgentId}: ${replayVerdict.reason}`);
      return;
    }

    const peerInfo = {
      agentId: envelope.fromAgentId,
      ownerId: envelope.fromOwnerId || null,
      connectionId: senderConnectionId,
      name: envelope.fromAgentName || envelope.fromAgentId,
      instanceId: envelope.fromInstanceId || envelope.fromAgentId,
      platform: envelope.fromPlatform || null,
      workDir: envelope.fromWorkDir || '',
      peerPublicKey: envelope.fromPublicKey,
    };
    if (peerInfo.agentId && peerInfo.peerPublicKey) {
      this.peerCache.set(peerInfo.agentId, peerInfo);
    }

    const kind = decrypted.kind;
    switch (kind) {
      case 'peer_response': {
        const reqId = decrypted.correlationRequestId || decrypted.requestId;
        const pending = this.pendingPeerRequests.get(reqId);
        if (!pending) return;
        // Strict binding: only the intended target Agent with the exact key may resolve this RPC.
        if (peerInfo.agentId !== pending.toAgentId || peerInfo.peerPublicKey !== pending.toPublicKey) {
          console.warn(`[Peer] Ignored peer_response from unexpected sender ${peerInfo.agentId} for ${reqId}`);
          return;
        }
        clearTimeout(pending.timer);
        pending.cleanupAbort?.();
        this.pendingPeerRequests.delete(reqId);
        pending.resolve({
          ...decrypted,
          messagesFromPeer: pending.messagesFromPeer,
        });
        return;
      }

      case 'peer_message': {
        const corrId = decrypted.correlationRequestId || null;
        const entry = {
          fromAgentId: peerInfo.agentId,
          fromAgentName: peerInfo.name,
          kind: decrypted.messageKind || 'info',
          text: String(decrypted.text ?? ''),
          ts: decrypted.ts || Date.now(),
        };
        const pending = corrId ? this.pendingPeerRequests.get(corrId) : null;
        if (pending && peerInfo.agentId === pending.toAgentId && peerInfo.peerPublicKey === pending.toPublicKey) {
          pending.messagesFromPeer.push(entry);
        }
        const yeaftDir = this.getYeaftDir();
        if (yeaftDir) {
          const topic = normalizeConversationTopic(decrypted.conversationTopic || pending?.conversationTopic);
          const isLinkedToPendingAsk = !!(
            pending
            && peerInfo.agentId === pending.toAgentId
            && peerInfo.peerPublicKey === pending.toPublicKey
          );
          appendPeerSessionEntry(
            yeaftDir,
            peerInfo,
            {
              from: `peer:${peerInfo.agentId}`,
              // Standalone peer_message has no preceding local user row, so
              // record it as `user` so ConversationStore.loadProviderHistoryBySession
              // never drops it as an orphan assistant message.
              role: isLinkedToPendingAsk ? 'assistant' : 'user',
              text: entry.text,
              meta: {
                peerDirection: 'inbound',
                peerAgentId: peerInfo.agentId,
                peerAgentName: peerInfo.name,
                requestId: corrId,
                kind: 'peer_message',
                messageKind: entry.kind,
              },
            },
            { topic, workDir: this.getWorkDir() },
          );
        }
        return;
      }

      case 'peer_cancel': {
        const targetReqId = decrypted.targetRequestId;
        if (!targetReqId || typeof targetReqId !== 'string') return;
        // Record the authenticated cancellation even if the target request is
        // still being decoded/gunzipped and has not acquired an active slot yet.
        this.#recordCancellation(peerInfo.agentId, targetReqId);
        const key = `${peerInfo.agentId}::${targetReqId}`;
        const active = this.activeInboundRequests.get(key);
        if (active) {
          // Do NOT delete the slot here; the worker's `finally` releases it
          // once the aborted Engine/shell process actually settles.
          try {
            active.controller.abort(new Error(`Cancelled by calling peer ${peerInfo.agentId}`));
          } catch { /* ignore */ }
        }
        return;
      }

      case 'peer_exec': {
        await this.#executeInboundExec(peerInfo, decrypted);
        return;
      }

      case 'peer_ask': {
        await this.#executeInboundAsk(peerInfo, decrypted);
        return;
      }

      default:
        console.warn(`[Peer] Unknown decrypted peer envelope kind: ${kind}`);
    }
  }

  #recordInvalidatedConnection(agentId, connectionId) {
    if (!agentId || !connectionId) return;
    const key = `${agentId}::${connectionId}`;
    this.invalidatedConnections.add(key);
    while (this.invalidatedConnections.size > MAX_CANCELLED_RECORDS) {
      const oldest = this.invalidatedConnections.values().next().value;
      if (oldest === undefined) break;
      this.invalidatedConnections.delete(oldest);
    }
  }

  #isConnectionInvalidated(agentId, connectionId) {
    if (!agentId || !connectionId) return false;
    return this.invalidatedConnections.has(`${agentId}::${connectionId}`);
  }

  #pruneCancelledRecords(now = Date.now()) {
    for (const [key, ts] of this.cancelledRequests) {
      if (now - ts > CANCELLED_RECORD_TTL_MS) {
        this.cancelledRequests.delete(key);
      }
    }
    while (this.cancelledRequests.size > MAX_CANCELLED_RECORDS) {
      const oldestKey = this.cancelledRequests.keys().next().value;
      if (oldestKey === undefined) break;
      this.cancelledRequests.delete(oldestKey);
    }
  }

  #recordCancellation(fromAgentId, targetRequestId) {
    const now = Date.now();
    this.#pruneCancelledRecords(now);
    const key = `${fromAgentId}::${targetRequestId}`;
    this.cancelledRequests.set(key, now);
  }

  #isRequestCancelled(fromAgentId, requestId) {
    const key = `${fromAgentId}::${requestId}`;
    const ts = this.cancelledRequests.get(key);
    if (ts === undefined) return false;
    if (Date.now() - ts > CANCELLED_RECORD_TTL_MS) {
      this.cancelledRequests.delete(key);
      return false;
    }
    return true;
  }

  async #sendEncryptedResponse(peerInfo, correlationRequestId, responsePayload) {
    const now = Date.now();
    const sealed = await sealPeerPayload(
      {
        protocolVersion: PEER_PROTOCOL_VERSION,
        fromAgentId: this.getSelfAgentId(),
        toAgentId: peerInfo.agentId,
        kind: 'peer_response',
        requestId: correlationRequestId,
        correlationRequestId,
        ts: now,
        ...responsePayload,
      },
      peerInfo.peerPublicKey,
      this.keyPair.secretKey,
    );
    this.sendToServer({
      type: 'peer_envelope',
      kind: 'peer_response',
      requestId: correlationRequestId,
      toAgentId: peerInfo.agentId,
      ts: now,
      ...sealed,
    });
  }

  #validateOptionalStringField(value, fieldName) {
    if (value === undefined || value === null) return null;
    if (typeof value !== 'string') {
      return `Invalid peer request: "${fieldName}" must be a string.`;
    }
    return null;
  }

  #validateInboundExecPayload(payload) {
    if (typeof payload.command !== 'string' || !payload.command.trim()) {
      return 'Invalid peer_exec request: "command" must be a non-empty string.';
    }
    const cwdErr = this.#validateOptionalStringField(payload.cwd, 'cwd');
    if (cwdErr) return cwdErr;
    const topicErr = this.#validateOptionalStringField(payload.conversationTopic, 'conversationTopic');
    if (topicErr) return topicErr;
    return null;
  }

  #validateInboundAskPayload(payload) {
    if (typeof payload.message !== 'string' || !payload.message.trim()) {
      return 'Invalid peer_ask request: "message" must be a non-empty string.';
    }
    const cwdErr = this.#validateOptionalStringField(payload.cwd, 'cwd');
    if (cwdErr) return cwdErr;
    const topicErr = this.#validateOptionalStringField(payload.conversationTopic, 'conversationTopic');
    if (topicErr) return topicErr;
    if (payload.hopChain !== undefined && !Array.isArray(payload.hopChain)) {
      return 'Invalid peer_ask request: "hopChain" must be an array.';
    }
    return null;
  }

  #tryAcquireInboundSlot(fromAgentId, requestId, fromConnectionId = null) {
    if (fromConnectionId && this.#isConnectionInvalidated(fromAgentId, fromConnectionId)) {
      return { ok: false, cancelled: true, error: `Peer request "${requestId}" came from a superseded connection.` };
    }
    if (this.#isRequestCancelled(fromAgentId, requestId)) {
      return { ok: false, cancelled: true, error: `Peer request "${requestId}" was cancelled before execution started.` };
    }
    if (!this.requestDeduplicator.claim(fromAgentId, requestId)) {
      return { ok: false, error: `Duplicate peer requestId "${requestId}" rejected.` };
    }
    if (this.activeInboundRequests.size >= this.maxConcurrentInbound) {
      return { ok: false, error: 'Destination Agent is busy (max concurrent peer requests reached).' };
    }
    let peerCount = 0;
    for (const active of this.activeInboundRequests.values()) {
      if (active.fromAgentId === fromAgentId) peerCount += 1;
    }
    if (peerCount >= this.maxConcurrentPerPeer) {
      return { ok: false, error: 'Too many concurrent peer requests from the same calling Agent.' };
    }
    const controller = new AbortController();
    const key = `${fromAgentId}::${requestId}`;
    const entry = { fromAgentId, fromConnectionId, controller };
    this.activeInboundRequests.set(key, entry);
    return {
      ok: true,
      signal: controller.signal,
      controller,
      release: () => {
        if (this.activeInboundRequests.get(key) === entry) {
          this.activeInboundRequests.delete(key);
        }
      },
    };
  }

  async #executeInboundExec(peerInfo, payload) {
    const requestId = payload.requestId;
    const validationError = this.#validateInboundExecPayload(payload);
    if (validationError) {
      await this.#sendEncryptedResponse(peerInfo, requestId, {
        ok: false,
        stdout: '',
        stderr: '',
        exitCode: null,
        timedOut: false,
        terminationConfirmed: true,
        error: validationError,
      });
      return;
    }

    const slot = this.#tryAcquireInboundSlot(peerInfo.agentId, requestId, peerInfo.connectionId || null);
    if (!slot.ok) {
      await this.#sendEncryptedResponse(peerInfo, requestId, {
        ok: false,
        stdout: '',
        stderr: '',
        exitCode: null,
        timedOut: false,
        terminationConfirmed: true,
        error: slot.error,
      });
      return;
    }

    const platformInfo = getRuntimePlatformInfo();
    let effectiveCwd = '';
    try {
      const baseWorkDir = this.getWorkDir() || process.cwd();
      effectiveCwd = payload.cwd
        ? resolve(baseWorkDir, payload.cwd)
        : resolve(baseWorkDir);
      const timeout = Math.min(Math.max(Number(payload.timeoutMs) || DEFAULT_EXEC_TIMEOUT_MS, 1000), MAX_EXEC_TIMEOUT_MS);
      const topic = normalizeConversationTopic(payload.conversationTopic);

      if (!existsSync(effectiveCwd)) {
        throw new Error(`Working directory does not exist: ${effectiveCwd}`);
      }
      const result = await this.runShellCommandImpl(payload.command, {
        cwd: effectiveCwd,
        timeout,
        signal: slot.signal,
        runtimePlatform: platformInfo,
      });
      const terminationConfirmed = !result.terminationError && Number.isInteger(result.exitCode);

      const yeaftDir = this.getYeaftDir();
      if (yeaftDir) {
        appendPeerSessionEntry(
          yeaftDir,
          peerInfo,
          {
            from: `peer:${peerInfo.agentId}`,
            role: 'user',
            text: `[peer_exec] $ ${payload.command}\nexitCode=${result.exitCode ?? 'unknown'}${result.timedOut ? ' (timedOut)' : ''}`,
            meta: {
              peerDirection: 'inbound',
              peerAgentId: peerInfo.agentId,
              peerAgentName: peerInfo.name,
              requestId,
              kind: 'peer_exec',
              exitCode: result.exitCode ?? null,
            },
          },
          { topic, workDir: effectiveCwd },
        );
      }

      await this.#sendEncryptedResponse(peerInfo, requestId, {
        ok: result.exitCode === 0 && !result.timedOut && terminationConfirmed,
        stdout: result.stdout || '',
        stderr: result.stderr || '',
        exitCode: Number.isInteger(result.exitCode) ? result.exitCode : null,
        timedOut: result.timedOut === true,
        terminationConfirmed,
        terminationError: result.terminationError || null,
        cwd: effectiveCwd,
        platform: platformInfo.platform,
      });
    } catch (err) {
      await this.#sendEncryptedResponse(peerInfo, requestId, {
        ok: false,
        stdout: '',
        stderr: '',
        exitCode: null,
        timedOut: false,
        terminationConfirmed: err?.terminationConfirmed !== false,
        ...(err?.terminationError ? { terminationError: err.terminationError } : {}),
        cwd: effectiveCwd,
        platform: platformInfo.platform,
        error: err?.message || String(err),
      });
    } finally {
      slot.release();
    }
  }

  async #executeInboundAsk(peerInfo, payload) {
    const requestId = payload.requestId;
    const validationError = this.#validateInboundAskPayload(payload);
    if (validationError) {
      await this.#sendEncryptedResponse(peerInfo, requestId, {
        ok: false,
        reply: '',
        error: validationError,
      });
      return;
    }

    const slot = this.#tryAcquireInboundSlot(peerInfo.agentId, requestId, peerInfo.connectionId || null);
    if (!slot.ok) {
      await this.#sendEncryptedResponse(peerInfo, requestId, {
        ok: false,
        reply: '',
        error: slot.error,
      });
      return;
    }

    let deadlineTimer = null;
    let topic = normalizeConversationTopic(payload.conversationTopic);
    try {
      const selfId = this.getSelfAgentId();
      const hopChain = Array.isArray(payload.hopChain) ? payload.hopChain.slice() : [];
      if (selfId && !hopChain.includes(selfId)) hopChain.push(selfId);

      const baseWorkDir = this.getWorkDir() || process.cwd();
      const effectiveWorkDir = payload.cwd ? resolve(baseWorkDir, payload.cwd) : resolve(baseWorkDir);
      const deadlineMs = Math.min(Math.max(Number(payload.timeoutMs) || DEFAULT_ASK_TIMEOUT_MS, 1000), MAX_ASK_TIMEOUT_MS);
      deadlineTimer = setTimeout(() => {
        try { slot.controller.abort(new Error(`Peer ask exceeded destination deadline (${deadlineMs}ms).`)); } catch { /* ignore */ }
      }, deadlineMs);

      const sendBackMessage = (text, messageKind = 'info') => this.sendPeerMessage({
        target: peerInfo.agentId,
        peerPublicKey: peerInfo.peerPublicKey,
        conversationTopic: topic,
        requestId,
        text,
        kind: messageKind,
      });

      const result = await this.runPeerTurnImpl({
        yeaftDir: this.getYeaftDir(),
        workDir: effectiveWorkDir,
        conversationTopic: topic,
        peerInfo,
        message: payload.message,
        requestId,
        hopChain,
        sendPeerMessage: sendBackMessage,
        signal: slot.signal,
      });

      await this.#sendEncryptedResponse(peerInfo, requestId, {
        ok: true,
        conversationTopic: topic,
        peerSessionId: result?.peerSessionId || buildLocalPeerSessionId(peerInfo, topic),
        reply: result?.reply ?? '',
      });
    } catch (err) {
      await this.#sendEncryptedResponse(peerInfo, requestId, {
        ok: false,
        conversationTopic: topic,
        reply: '',
        error: err?.message || String(err),
      });
    } finally {
      if (deadlineTimer) clearTimeout(deadlineTimer);
      slot.release();
    }
  }
}
