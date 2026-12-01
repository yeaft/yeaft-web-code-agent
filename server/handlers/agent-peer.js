/**
 * server/handlers/agent-peer.js — Owner-scoped Agent-to-Agent blind relay.
 *
 * Security invariants:
 *   1. In authenticated mode, Agents may only discover and message other live
 *      Agents belonging to the exact same `ownerId` (never cross-user, never
 *      ownerless global-secret agents).
 *   2. The Server overwrites all `from*` identity fields (`fromAgentId`,
 *      `fromAgentName`, `fromInstanceId`, `fromPublicKey`) from the verified
 *      sender socket record so a caller cannot spoof another Agent.
 *   3. Payloads inside `peer_envelope` are end-to-end encrypted between Agents
 *      via Curve25519 + XSalsa20-Poly1305; the Server only routes ciphertext.
 */

import { WebSocket } from 'ws';
import { CONFIG } from '../config.js';
import { agents } from '../context.js';
import { sendToAgent } from '../ws-utils.js';

const PEER_PUBLIC_KEY_BYTES = 32;
export const MAX_PEER_ENVELOPE_BOX_CHARS = 2 * 1024 * 1024; // 2 MiB base64 ciphertext cap
const MAX_PEER_NONCE_CHARS = 64;

/**
 * Validate a base64-encoded 32-byte Curve25519 public key.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidPeerPublicKey(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 64) return false;
  try {
    const buf = Buffer.from(trimmed, 'base64');
    return buf.length === PEER_PUBLIC_KEY_BYTES && buf.toString('base64') === trimmed;
  } catch {
    return false;
  }
}

/**
 * Check whether two live Agent records are allowed to communicate as peers.
 * @param {object} sourceAgent
 * @param {object} targetAgent
 * @returns {boolean}
 */
export function canAgentsCommunicate(sourceAgent, targetAgent) {
  if (!sourceAgent || !targetAgent) return false;
  if (sourceAgent.ws?.readyState !== WebSocket.OPEN) return false;
  if (targetAgent.ws?.readyState !== WebSocket.OPEN) return false;
  if (CONFIG.skipAuth) return true;
  return Boolean(sourceAgent.ownerId) && sourceAgent.ownerId === targetAgent.ownerId;
}

function serializePeerSummary(peerId, peer) {
  return {
    agentId: peerId,
    ownerId: peer.ownerId || null,
    connectionId: peer.peerConnectionId || null,
    name: peer.name || peerId,
    instanceId: peer.instanceId || peerId,
    workDir: peer.workDir || '',
    platform: peer.platform || null,
    version: peer.version || null,
    status: peer.status || 'ready',
    capabilities: Array.isArray(peer.capabilities) ? peer.capabilities : [],
    peerPublicKey: peer.peerPublicKey || null,
    online: peer.ws?.readyState === WebSocket.OPEN,
  };
}

/**
 * Notify same-owner live peers when an Agent disconnects or its socket is
 * superseded by a replacement connection so in-flight peer requests and
 * paused decodes bound to the retired connection are invalidated.
 *
 * @param {string} disconnectedAgentId
 * @param {object} disconnectedAgent
 * @param {{ supersededConnectionId?: string|null }} [opts]
 */
export function notifyPeersOfDisconnect(disconnectedAgentId, disconnectedAgent, { supersededConnectionId = null } = {}) {
  if (!disconnectedAgentId || !disconnectedAgent) return;
  for (const [peerId, peer] of agents.entries()) {
    if (peerId === disconnectedAgentId) continue;
    if (peer.ws?.readyState !== WebSocket.OPEN) continue;
    const sameOwner = CONFIG.skipAuth
      || (Boolean(disconnectedAgent.ownerId) && peer.ownerId === disconnectedAgent.ownerId);
    if (!sameOwner) continue;
    if (!peer.peerPublicKey) continue;
    void sendToAgent(peer, {
      type: 'peer_offline',
      agentId: disconnectedAgentId,
      name: disconnectedAgent.name || disconnectedAgentId,
      ...(supersededConnectionId
        ? { supersededConnectionId }
        : (disconnectedAgent.peerConnectionId ? { connectionId: disconnectedAgent.peerConnectionId } : {})),
    });
  }
}

/**
 * Handle Agent-to-Agent peer relay messages from an authenticated Agent socket.
 *
 * @param {string} agentId
 * @param {object} agent
 * @param {object} msg
 * @returns {Promise<boolean>} True if handled.
 */
export async function handleAgentPeer(agentId, agent, msg) {
  if (!msg || typeof msg.type !== 'string') return false;

  switch (msg.type) {
    case 'peer_key_announce': {
      if (!isValidPeerPublicKey(msg.peerPublicKey)) {
        await sendToAgent(agent, {
          type: 'peer_error',
          requestId: msg.requestId || null,
          code: 'invalid_public_key',
          error: 'Invalid peerPublicKey (expected base64-encoded 32-byte Curve25519 key).',
        });
        return true;
      }
      agent.peerPublicKey = msg.peerPublicKey.trim();
      return true;
    }

    case 'peer_list_request': {
      const peers = [];
      for (const [peerId, peer] of agents.entries()) {
        if (peerId === agentId) continue;
        if (!canAgentsCommunicate(agent, peer)) continue;
        peers.push(serializePeerSummary(peerId, peer));
      }
      await sendToAgent(agent, {
        type: 'peer_list_result',
        requestId: msg.requestId || null,
        selfAgentId: agentId,
        peers,
      });
      return true;
    }

    case 'peer_envelope': {
      const toAgentId = typeof msg.toAgentId === 'string' ? msg.toAgentId.trim() : '';
      const requestId = typeof msg.requestId === 'string' ? msg.requestId : null;
      if (!toAgentId || typeof msg.nonce !== 'string' || typeof msg.box !== 'string') {
        await sendToAgent(agent, {
          type: 'peer_error',
          requestId,
          toAgentId: toAgentId || null,
          code: 'malformed_envelope',
          error: 'peer_envelope requires toAgentId, nonce, and box.',
        });
        return true;
      }
      if (msg.nonce.length > MAX_PEER_NONCE_CHARS || msg.box.length > MAX_PEER_ENVELOPE_BOX_CHARS) {
        await sendToAgent(agent, {
          type: 'peer_error',
          requestId,
          toAgentId,
          code: 'payload_too_large',
          error: `peer_envelope exceeds maximum allowed size (${MAX_PEER_ENVELOPE_BOX_CHARS} chars).`,
        });
        return true;
      }
      if (toAgentId === agentId) {
        await sendToAgent(agent, {
          type: 'peer_error',
          requestId,
          toAgentId,
          code: 'self_target',
          error: 'An Agent cannot send a peer_envelope to itself.',
        });
        return true;
      }
      if (!isValidPeerPublicKey(agent.peerPublicKey)) {
        await sendToAgent(agent, {
          type: 'peer_error',
          requestId,
          toAgentId,
          code: 'sender_key_missing',
          error: 'Sender Agent has not announced a valid peerPublicKey.',
        });
        return true;
      }

      const target = agents.get(toAgentId);
      if (!target || target.ws?.readyState !== WebSocket.OPEN) {
        await sendToAgent(agent, {
          type: 'peer_error',
          requestId,
          toAgentId,
          code: 'peer_offline',
          error: `Target Agent "${toAgentId}" is not online.`,
        });
        return true;
      }
      if (!canAgentsCommunicate(agent, target)) {
        await sendToAgent(agent, {
          type: 'peer_error',
          requestId,
          toAgentId,
          code: 'peer_forbidden',
          error: 'Target Agent does not belong to the same owner.',
        });
        return true;
      }
      if (!isValidPeerPublicKey(target.peerPublicKey)) {
        await sendToAgent(agent, {
          type: 'peer_error',
          requestId,
          toAgentId,
          code: 'peer_encryption_unavailable',
          error: `Target Agent "${target.name || toAgentId}" does not support peer E2E encryption.`,
        });
        return true;
      }

      // Server-authoritative sender identity + blind ciphertext forwarding.
      const relayed = {
        type: 'peer_envelope',
        requestId,
        kind: typeof msg.kind === 'string' ? msg.kind : 'peer_message',
        fromAgentId: agentId,
        fromOwnerId: agent.ownerId || null,
        fromConnectionId: agent.peerConnectionId || null,
        fromAgentName: agent.name || agentId,
        fromInstanceId: agent.instanceId || agentId,
        fromPlatform: agent.platform || null,
        fromWorkDir: agent.workDir || '',
        fromPublicKey: agent.peerPublicKey,
        toAgentId,
        ts: typeof msg.ts === 'number' && Number.isFinite(msg.ts) ? msg.ts : Date.now(),
        nonce: msg.nonce,
        box: msg.box,
        ...(msg.z === true ? { z: true } : {}),
      };

      const sent = await sendToAgent(target, relayed);
      if (!sent) {
        await sendToAgent(agent, {
          type: 'peer_error',
          requestId,
          toAgentId,
          code: 'peer_send_failed',
          error: `Failed to deliver peer envelope to "${target.name || toAgentId}".`,
        });
      }
      return true;
    }

    default:
      return false;
  }
}
