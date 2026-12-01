/**
 * agent/peer/service.js — Agent-to-Agent E2E encrypted collaboration service.
 *
 * Manages:
 *   - Ephemeral Curve25519 keypair per connection (forward secrecy)
 *   - Peer discovery & target resolution (by agentId, instanceId, or name)
 *   - End-to-end encrypted `peer_ask` (dedicated Peer Session multi-turn dialogue)
 *   - End-to-end encrypted `peer_exec` (remote shell command execution, SSH-like
 *     without needing SSH ports or key setup)
 *   - Bidirectional `peer_message` (responder -> initiator mid-turn messages)
 *   - Loop prevention (`hopChain`), replay protection, and disconnect cleanup
 */

import { randomUUID } from 'crypto';
import { existsSync } from 'fs';
import { join, resolve } from 'path';
import {
  generatePeerKeyPair,
  isValidPeerPublicKey,
  sealPeerPayload,
  openPeerPayload,
  PeerReplayGuard,
} from './crypto.js';
import {
  normalizePeerSessionId,
  appendPeerSessionEntry,
  runPeerAgentTurn,
} from './peer-session.js';
import { runShellCommand } from '../yeaft/tools/bash.js';
import { getRuntimePlatformInfo } from '../yeaft/runtime-platform.js';

export const MAX_PEER_HOPS = 4;
const DEFAULT_LIST_TIMEOUT_MS = 15_000;
const DEFAULT_ASK_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_EXEC_TIMEOUT_MS = 120_000;
const MAX_EXEC_TIMEOUT_MS = 600_000;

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

    this.keyPair = generatePeerKeyPair();
    this.replayGuard = new PeerReplayGuard();

    /** @type {Map<string, object>} Cached peer summaries by agentId */
    this.peerCache = new Map();
    /** @type {Map<string, { resolve: Function, reject: Function, timer: any }>} */
    this.pendingListRequests = new Map();
    /** @type {Map<string, { toAgentId: string, kind: string, peerSessionId?: string, messagesFromPeer: object[], resolve: Function, reject: Function, timer: any }>} */
    this.pendingPeerRequests = new Map();
  }

  getPublicKeyBase64() {
    return this.keyPair.publicKeyBase64;
  }

  /**
   * Rotate the ephemeral Curve25519 keypair (called on each new WS connection).
   * @returns {string} New base64 public key
   */
  rotateKeyPair() {
    this.keyPair = generatePeerKeyPair();
    this.replayGuard.clear();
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
   * Fail fast all pending peer RPCs when the Server WebSocket disconnects.
   */
  handleTransportDisconnect(reason = 'Agent disconnected from server') {
    for (const [reqId, pending] of this.pendingListRequests) {
      clearTimeout(pending.timer);
      this.pendingListRequests.delete(reqId);
      pending.reject(new Error(reason));
    }
    for (const [reqId, pending] of this.pendingPeerRequests) {
      clearTimeout(pending.timer);
      this.pendingPeerRequests.delete(reqId);
      pending.reject(new Error(reason));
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
   * Resolve a target identifier (agentId, instanceId, or name) to a live peer.
   * Refreshes the peer list from Server when needed.
   *
   * @param {string} target
   * @returns {Promise<object>}
   */
  async resolvePeer(target) {
    const query = String(target || '').trim();
    if (!query) throw new Error('target Agent identifier (agentId, instanceId, or name) is required.');

    const matchFromList = (list) => {
      const lower = query.toLowerCase();
      return list.find(p => p.agentId === query)
        || list.find(p => p.instanceId === query)
        || list.find(p => String(p.name || '').toLowerCase() === lower)
        || list.find(p => String(p.instanceId || '').toLowerCase() === lower)
        || null;
    };

    const peers = await this.listPeers();
    const found = matchFromList(peers);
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
   * Supports multi-turn context and collects bidirectional mid-turn messages.
   */
  async askPeer({
    target,
    message,
    peerSessionId = null,
    cwd = '',
    timeoutMs = DEFAULT_ASK_TIMEOUT_MS,
    hopChain = [],
  }) {
    if (!message || !String(message).trim()) {
      throw new Error('message is required for PeerAgentAsk.');
    }
    const selfId = this.getSelfAgentId();
    const nextHopChain = this.#buildNextHopChain(hopChain, selfId);
    const peer = await this.resolvePeer(target);
    if (nextHopChain.includes(peer.agentId)) {
      throw new Error(`Peer call loop detected: "${peer.name || peer.agentId}" is already in the active call chain (${nextHopChain.join(' -> ')}).`);
    }

    const normalizedSessionId = normalizePeerSessionId(peerSessionId, peer);
    const requestId = `peer-ask-${randomUUID()}`;
    const startedAt = Date.now();

    const yeaftDir = this.getYeaftDir();
    if (yeaftDir) {
      appendPeerSessionEntry(
        join(yeaftDir, 'sessions'),
        normalizedSessionId,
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
        this.getWorkDir(),
      );
    }

    const payload = {
      kind: 'peer_ask',
      requestId,
      peerSessionId: normalizedSessionId,
      message: String(message),
      cwd: typeof cwd === 'string' ? cwd.trim() : '',
      hopChain: nextHopChain,
    };

    const response = await this.#sendEncryptedRequest({
      peer,
      requestId,
      kind: 'peer_ask',
      payload,
      timeoutMs,
      peerSessionId: normalizedSessionId,
    });

    if (yeaftDir && response?.reply) {
      appendPeerSessionEntry(
        join(yeaftDir, 'sessions'),
        normalizedSessionId,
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
        this.getWorkDir(),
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
      peerSessionId: response?.peerSessionId || normalizedSessionId,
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
    peerSessionId = null,
  }) {
    if (!command || !String(command).trim()) {
      throw new Error('command is required for PeerAgentExec.');
    }
    const selfId = this.getSelfAgentId();
    const nextHopChain = this.#buildNextHopChain(hopChain, selfId);
    const peer = await this.resolvePeer(target);
    if (nextHopChain.includes(peer.agentId)) {
      throw new Error(`Peer exec loop detected: "${peer.name || peer.agentId}" is already in the active call chain.`);
    }

    const clampedTimeout = Math.min(Math.max(Number(timeoutMs) || DEFAULT_EXEC_TIMEOUT_MS, 1000), MAX_EXEC_TIMEOUT_MS);
    const requestId = `peer-exec-${randomUUID()}`;
    const normalizedSessionId = normalizePeerSessionId(peerSessionId, peer);
    const startedAt = Date.now();

    const payload = {
      kind: 'peer_exec',
      requestId,
      peerSessionId: normalizedSessionId,
      command: String(command),
      cwd: typeof cwd === 'string' ? cwd.trim() : '',
      timeoutMs: clampedTimeout,
      hopChain: nextHopChain,
    };

    // Give transport slightly more headroom than the remote command timeout.
    const response = await this.#sendEncryptedRequest({
      peer,
      requestId,
      kind: 'peer_exec',
      payload,
      timeoutMs: clampedTimeout + 15_000,
      peerSessionId: normalizedSessionId,
    });

    const yeaftDir = this.getYeaftDir();
    if (yeaftDir) {
      appendPeerSessionEntry(
        join(yeaftDir, 'sessions'),
        normalizedSessionId,
        peer,
        {
          from: 'local-agent',
          role: 'assistant',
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
        this.getWorkDir(),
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
      peerSessionId: normalizedSessionId,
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
      peer = { agentId: target, name: target, peerPublicKey };
    }
    if (!peer) {
      peer = await this.resolvePeer(target);
    }

    const normalizedSessionId = normalizePeerSessionId(peerSessionId, peer);
    const sealed = await sealPeerPayload(
      {
        kind: 'peer_message',
        requestId: requestId || null,
        peerSessionId: normalizedSessionId,
        messageKind: kind || 'info',
        text: String(text),
        ts: Date.now(),
      },
      peer.peerPublicKey,
      this.keyPair.secretKey,
    );

    this.sendToServer({
      type: 'peer_envelope',
      kind: 'peer_message',
      requestId: requestId || `peer-msg-${randomUUID()}`,
      toAgentId: peer.agentId,
      ts: Date.now(),
      ...sealed,
    });

    const yeaftDir = this.getYeaftDir();
    if (yeaftDir) {
      appendPeerSessionEntry(
        join(yeaftDir, 'sessions'),
        normalizedSessionId,
        peer,
        {
          from: 'local-agent',
          role: 'assistant',
          text: String(text),
          meta: {
            peerDirection: 'outbound',
            peerAgentId: peer.agentId,
            peerAgentName: peer.name,
            requestId: requestId || null,
            kind: 'peer_message',
            messageKind: kind || 'info',
          },
        },
        this.getWorkDir(),
      );
    }

    return {
      ok: true,
      toAgentId: peer.agentId,
      peerSessionId: normalizedSessionId,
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
          this.peerCache.delete(offlineId);
          for (const [reqId, pending] of this.pendingPeerRequests) {
            if (pending.toAgentId === offlineId) {
              clearTimeout(pending.timer);
              this.pendingPeerRequests.delete(reqId);
              pending.reject(new Error(`Peer Agent "${msg.name || offlineId}" disconnected before completing the request.`));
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

  async #sendEncryptedRequest({ peer, requestId, kind, payload, timeoutMs, peerSessionId }) {
    if (typeof this.sendToServer !== 'function') {
      throw new Error('Peer service is not connected to server.');
    }
    const sealed = await sealPeerPayload(payload, peer.peerPublicKey, this.keyPair.secretKey);

    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pendingPeerRequests.delete(requestId);
        rejectPromise(new Error(`Peer ${kind} to "${peer.name || peer.agentId}" timed out after ${timeoutMs}ms.`));
      }, timeoutMs);

      this.pendingPeerRequests.set(requestId, {
        toAgentId: peer.agentId,
        kind,
        peerSessionId,
        messagesFromPeer: [],
        resolve: resolvePromise,
        reject: rejectPromise,
        timer,
      });

      this.sendToServer({
        type: 'peer_envelope',
        kind,
        requestId,
        toAgentId: peer.agentId,
        ts: Date.now(),
        ...sealed,
      });
    });
  }

  async #handlePeerEnvelope(envelope) {
    const replayVerdict = this.replayGuard.checkAndRecord(
      envelope.fromAgentId,
      envelope.nonce,
      envelope.ts,
    );
    if (!replayVerdict.ok) {
      console.warn(`[Peer] Rejected envelope from ${envelope.fromAgentId}: ${replayVerdict.reason}`);
      return;
    }

    const decrypted = await openPeerPayload(
      { nonce: envelope.nonce, box: envelope.box, z: envelope.z },
      envelope.fromPublicKey,
      this.keyPair.secretKey,
    );
    if (!decrypted || typeof decrypted !== 'object') {
      console.warn(`[Peer] Failed to authenticate/decrypt envelope from ${envelope.fromAgentId}`);
      return;
    }

    const peerInfo = {
      agentId: envelope.fromAgentId,
      name: envelope.fromAgentName || envelope.fromAgentId,
      instanceId: envelope.fromInstanceId || envelope.fromAgentId,
      platform: envelope.fromPlatform || null,
      workDir: envelope.fromWorkDir || '',
      peerPublicKey: envelope.fromPublicKey,
    };
    if (peerInfo.agentId && peerInfo.peerPublicKey) {
      this.peerCache.set(peerInfo.agentId, peerInfo);
    }

    const kind = decrypted.kind || envelope.kind;
    switch (kind) {
      case 'peer_response': {
        const reqId = decrypted.requestId || envelope.requestId;
        const pending = this.pendingPeerRequests.get(reqId);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pendingPeerRequests.delete(reqId);
        pending.resolve({
          ...decrypted,
          messagesFromPeer: pending.messagesFromPeer,
        });
        return;
      }

      case 'peer_message': {
        const reqId = decrypted.requestId || envelope.requestId;
        const entry = {
          fromAgentId: peerInfo.agentId,
          fromAgentName: peerInfo.name,
          kind: decrypted.messageKind || 'info',
          text: String(decrypted.text ?? ''),
          ts: decrypted.ts || Date.now(),
        };
        const pending = reqId ? this.pendingPeerRequests.get(reqId) : null;
        if (pending) {
          pending.messagesFromPeer.push(entry);
        }
        const yeaftDir = this.getYeaftDir();
        if (yeaftDir) {
          const sessionId = normalizePeerSessionId(
            decrypted.peerSessionId || pending?.peerSessionId,
            peerInfo,
          );
          appendPeerSessionEntry(
            join(yeaftDir, 'sessions'),
            sessionId,
            peerInfo,
            {
              from: `peer:${peerInfo.agentId}`,
              role: 'assistant',
              text: entry.text,
              meta: {
                peerDirection: 'inbound',
                peerAgentId: peerInfo.agentId,
                peerAgentName: peerInfo.name,
                requestId: reqId || null,
                kind: 'peer_message',
                messageKind: entry.kind,
              },
            },
            this.getWorkDir(),
          );
        }
        return;
      }

      case 'peer_exec': {
        await this.#executeInboundExec(peerInfo, decrypted, envelope.requestId);
        return;
      }

      case 'peer_ask': {
        await this.#executeInboundAsk(peerInfo, decrypted, envelope.requestId);
        return;
      }

      default:
        console.warn(`[Peer] Unknown decrypted peer envelope kind: ${kind}`);
    }
  }

  async #sendEncryptedResponse(peerInfo, requestId, responsePayload) {
    const sealed = await sealPeerPayload(
      {
        kind: 'peer_response',
        requestId,
        ...responsePayload,
      },
      peerInfo.peerPublicKey,
      this.keyPair.secretKey,
    );
    this.sendToServer({
      type: 'peer_envelope',
      kind: 'peer_response',
      requestId,
      toAgentId: peerInfo.agentId,
      ts: Date.now(),
      ...sealed,
    });
  }

  async #executeInboundExec(peerInfo, payload, envelopeRequestId) {
    const requestId = payload.requestId || envelopeRequestId;
    const baseWorkDir = this.getWorkDir() || process.cwd();
    const effectiveCwd = payload.cwd
      ? resolve(baseWorkDir, payload.cwd)
      : resolve(baseWorkDir);
    const platformInfo = getRuntimePlatformInfo();
    const timeout = Math.min(Math.max(Number(payload.timeoutMs) || DEFAULT_EXEC_TIMEOUT_MS, 1000), MAX_EXEC_TIMEOUT_MS);

    try {
      if (!existsSync(effectiveCwd)) {
        throw new Error(`Working directory does not exist: ${effectiveCwd}`);
      }
      const result = await this.runShellCommandImpl(payload.command, {
        cwd: effectiveCwd,
        timeout,
        runtimePlatform: platformInfo,
      });
      const terminationConfirmed = !result.terminationError && Number.isInteger(result.exitCode);

      const yeaftDir = this.getYeaftDir();
      if (yeaftDir) {
        const sessionId = normalizePeerSessionId(payload.peerSessionId, peerInfo);
        appendPeerSessionEntry(
          join(yeaftDir, 'sessions'),
          sessionId,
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
          effectiveCwd,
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
        terminationConfirmed: true,
        cwd: effectiveCwd,
        platform: platformInfo.platform,
        error: err?.message || String(err),
      });
    }
  }

  async #executeInboundAsk(peerInfo, payload, envelopeRequestId) {
    const requestId = payload.requestId || envelopeRequestId;
    const selfId = this.getSelfAgentId();
    const hopChain = Array.isArray(payload.hopChain) ? payload.hopChain.slice() : [];
    if (selfId && !hopChain.includes(selfId)) hopChain.push(selfId);

    const peerSessionId = normalizePeerSessionId(payload.peerSessionId, peerInfo);
    const baseWorkDir = this.getWorkDir() || process.cwd();
    const effectiveWorkDir = payload.cwd ? resolve(baseWorkDir, payload.cwd) : resolve(baseWorkDir);

    const sendBackMessage = (text, messageKind = 'info') => this.sendPeerMessage({
      target: peerInfo.agentId,
      peerPublicKey: peerInfo.peerPublicKey,
      peerSessionId,
      requestId,
      text,
      kind: messageKind,
    });

    try {
      const result = await this.runPeerTurnImpl({
        yeaftDir: this.getYeaftDir(),
        workDir: effectiveWorkDir,
        peerSessionId,
        peerInfo,
        message: payload.message,
        requestId,
        hopChain,
        sendPeerMessage: sendBackMessage,
      });

      await this.#sendEncryptedResponse(peerInfo, requestId, {
        ok: true,
        peerSessionId: result?.peerSessionId || peerSessionId,
        reply: result?.reply ?? '',
      });
    } catch (err) {
      await this.#sendEncryptedResponse(peerInfo, requestId, {
        ok: false,
        peerSessionId,
        reply: '',
        error: err?.message || String(err),
      });
    }
  }
}
