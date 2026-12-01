/**
 * agent/peer/peer-session.js — Dedicated Agent-to-Agent Peer Session store & turn runner.
 *
 * Security & isolation invariants:
 *   1. Each local Peer Session storage key is ALWAYS derived from the verified
 *      remote peer identity + logical conversation topic:
 *        `peer-<slug(remotePeerId)>` or `peer-<slug(remotePeerId)>--<slug(topic)>`
 *      Two different initiators calling the same destination therefore ALWAYS
 *      land in distinct local directories and can never share or overwrite each
 *      other's transcript or `peerMeta`.
 *   2. `ensurePeerSession` verifies that any existing session at that path has
 *      `kind === 'peer'` and matching remote peer identity before reading or
 *      appending.
 *   3. Turns within a local Peer Session are serialized via a per-session queue.
 *   4. `runPeerAgentTurn` uses `loadSession({ dir, workDir })`'s fully initialized
 *      `session.engine` (with trace, stores, tools) and ALWAYS calls
 *      `await session.shutdown()` in `finally` to prevent MCP/trace leaks.
 */

import { existsSync } from 'fs';
import { join, resolve } from 'path';
import { openSession, createSession } from '../yeaft/sessions/session-store.js';

const PEER_SESSION_PREFIX = 'peer-';
const MAX_PEER_SLUG_LEN = 36;
const MAX_TOPIC_SLUG_LEN = 24;
const DEFAULT_TOPIC = 'default';
const DEFAULT_HISTORY_LIMIT = 24;

/** Per-session serialization queues keyed by `${sessionsRoot}::${localSessionId}` */
const sessionTurnQueues = new Map();

function sanitizeSlug(raw, maxLen) {
  const cleaned = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen);
  return cleaned;
}

/**
 * Normalize an optional logical conversation topic shared between a peer pair.
 * @param {string|null|undefined} rawTopic
 * @returns {string}
 */
export function normalizeConversationTopic(rawTopic) {
  if (typeof rawTopic !== 'string' || !rawTopic.trim()) return DEFAULT_TOPIC;
  let cleaned = rawTopic.trim();
  if (cleaned.startsWith(PEER_SESSION_PREFIX)) {
    cleaned = cleaned.slice(PEER_SESSION_PREFIX.length);
  }
  return sanitizeSlug(cleaned, MAX_TOPIC_SLUG_LEN) || DEFAULT_TOPIC;
}

/**
 * Derive the local filesystem-safe Peer Session ID from the verified remote
 * peer identity and logical conversation topic.
 *
 * @param {{ instanceId?: string, agentId?: string, name?: string }} peerInfo
 * @param {string|null|undefined} [topic]
 * @returns {string}
 */
export function buildLocalPeerSessionId(peerInfo = {}, topic = DEFAULT_TOPIC) {
  const remoteIdentity = peerInfo.instanceId || peerInfo.agentId || peerInfo.name || 'remote';
  const peerSlug = sanitizeSlug(remoteIdentity, MAX_PEER_SLUG_LEN) || 'remote';
  const normalizedTopic = normalizeConversationTopic(topic);
  if (normalizedTopic === DEFAULT_TOPIC) {
    return `${PEER_SESSION_PREFIX}${peerSlug}`;
  }
  return `${PEER_SESSION_PREFIX}${peerSlug}--${normalizedTopic}`;
}

/**
 * Ensure a dedicated Peer Session exists on disk for the verified `peerInfo`
 * and verify ownership/kind invariants before returning the handle.
 *
 * @param {string} sessionsRoot
 * @param {object} peerInfo
 * @param {string} [topic]
 * @param {string} [workDir]
 * @returns {{ handle: import('../yeaft/sessions/session-store.js').SessionHandle, localSessionId: string }}
 */
export function ensurePeerSession(sessionsRoot, peerInfo = {}, topic = DEFAULT_TOPIC, workDir = '') {
  const localSessionId = buildLocalPeerSessionId(peerInfo, topic);
  const now = new Date().toISOString();
  const expectedPeerKey = String(peerInfo.instanceId || peerInfo.agentId || '');
  const nextPeerMeta = {
    peerAgentId: peerInfo.agentId || null,
    peerAgentName: peerInfo.name || peerInfo.agentId || 'peer',
    peerInstanceId: peerInfo.instanceId || peerInfo.agentId || null,
    peerPlatform: peerInfo.platform || null,
    peerWorkDir: peerInfo.workDir || '',
    conversationTopic: normalizeConversationTopic(topic),
    lastActiveAt: now,
  };

  let handle = openSession(sessionsRoot, localSessionId);
  const existing = handle.getMeta();
  if (!existing) {
    handle.close();
    handle = createSession(sessionsRoot, {
      id: localSessionId,
      kind: 'peer',
      name: `Peer: ${nextPeerMeta.peerAgentName}`,
      roster: [],
      defaultVpId: null,
      workDir: typeof workDir === 'string' ? workDir : '',
      peerMeta: nextPeerMeta,
    });
    return { handle, localSessionId };
  }

  // Ownership & kind fence: never overwrite a non-peer session or another peer's transcript.
  if (existing.kind !== 'peer') {
    handle.close();
    throw new Error(`Session "${localSessionId}" is not a peer session (kind=${existing.kind || 'standard'}).`);
  }
  const storedPeerKey = String(existing.peerMeta?.peerInstanceId || existing.peerMeta?.peerAgentId || '');
  if (storedPeerKey && expectedPeerKey && storedPeerKey !== expectedPeerKey) {
    handle.close();
    throw new Error(`Peer session "${localSessionId}" belongs to "${storedPeerKey}", not "${expectedPeerKey}".`);
  }

  handle.saveMeta({
    ...existing,
    kind: 'peer',
    peerMeta: {
      ...(existing.peerMeta || {}),
      ...nextPeerMeta,
    },
    metadataUpdatedAt: now,
  });
  return { handle, localSessionId };
}

/**
 * Append a message record to the peer pair's dedicated local Peer Session.
 */
export function appendPeerSessionEntry(sessionsRoot, peerInfo, record, { topic = DEFAULT_TOPIC, workDir = '' } = {}) {
  const { handle, localSessionId } = ensurePeerSession(sessionsRoot, peerInfo, topic, workDir);
  try {
    const stored = handle.appendMessage({
      from: record.from || 'peer',
      role: record.role || 'user',
      text: String(record.text ?? ''),
      meta: record.meta && typeof record.meta === 'object' ? record.meta : {},
    });
    return { stored, localSessionId };
  } finally {
    handle.close();
  }
}

/**
 * Load recent conversation turns from the peer pair's local Peer Session.
 */
export function loadPeerSessionHistory(sessionsRoot, peerInfo, { topic = DEFAULT_TOPIC, maxMessages = DEFAULT_HISTORY_LIMIT } = {}) {
  const localSessionId = buildLocalPeerSessionId(peerInfo, topic);
  const handle = openSession(sessionsRoot, localSessionId);
  try {
    const meta = handle.getMeta();
    if (!meta || meta.kind !== 'peer') return [];
    const expectedPeerKey = String(peerInfo.instanceId || peerInfo.agentId || '');
    const storedPeerKey = String(meta.peerMeta?.peerInstanceId || meta.peerMeta?.peerAgentId || '');
    if (storedPeerKey && expectedPeerKey && storedPeerKey !== expectedPeerKey) {
      return [];
    }
    const all = [];
    for (const msg of handle.streamMessages()) {
      if (!msg || typeof msg.text !== 'string' || !msg.text.trim()) continue;
      const role = msg.role === 'assistant' ? 'assistant' : 'user';
      all.push({ role, content: msg.text });
    }
    return all.slice(-maxMessages);
  } finally {
    handle.close();
  }
}

function enqueueSessionTurn(queueKey, fn) {
  const prev = sessionTurnQueues.get(queueKey) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  const tracked = next.finally(() => {
    if (sessionTurnQueues.get(queueKey) === tracked) {
      sessionTurnQueues.delete(queueKey);
    }
  });
  sessionTurnQueues.set(queueKey, tracked);
  return next;
}

function buildPeerTurnPrompt(message, peerInfo, localSessionId) {
  const peerLabel = peerInfo.name || peerInfo.agentId || 'peer-agent';
  const peerMetaParts = [
    `fromAgent=${peerLabel}`,
    peerInfo.instanceId ? `instanceId=${peerInfo.instanceId}` : null,
    peerInfo.platform ? `platform=${peerInfo.platform}` : null,
    `peerSessionId=${localSessionId}`,
  ].filter(Boolean);
  return [
    `[Agent-to-Agent Peer Session Request | ${peerMetaParts.join(', ')}]`,
    'You are handling a direct encrypted collaboration request from another Yeaft Agent owned by the same user.',
    'Use your local tools to inspect files/config or execute requested steps, and reply clearly with the requested facts or results.',
    'If you need to send an intermediate update or message back to the calling Agent before finishing, use PeerSendMessage.',
    '',
    String(message || ''),
  ].join('\n');
}

/**
 * Execute one responder turn inside the dedicated local Peer Session using
 * `loadSession({ dir, workDir })`'s fully initialized `Engine`, serialized per
 * peer session and guaranteed to `shutdown()` on all exit paths.
 *
 * @param {{
 *   yeaftDir: string,
 *   workDir?: string,
 *   conversationTopic?: string,
 *   peerInfo: object,
 *   message: string,
 *   requestId: string,
 *   hopChain: string[],
 *   sendPeerMessage: (text: string, kind?: string) => Promise<any>,
 *   signal?: AbortSignal,
 *   loadSessionImpl?: Function,
 * }} opts
 */
export async function runPeerAgentTurn({
  yeaftDir,
  workDir = '',
  conversationTopic = DEFAULT_TOPIC,
  peerInfo = {},
  message,
  requestId,
  hopChain = [],
  sendPeerMessage,
  signal,
  loadSessionImpl = null,
}) {
  const sessionsRoot = join(yeaftDir, 'sessions');
  const topic = normalizeConversationTopic(conversationTopic);
  const localSessionId = buildLocalPeerSessionId(peerInfo, topic);
  const queueKey = `${sessionsRoot}::${localSessionId}`;

  return enqueueSessionTurn(queueKey, async () => {
    if (signal?.aborted) {
      throw new Error('Peer turn aborted before starting.');
    }

    const resolvedWorkDir = workDir && existsSync(resolve(workDir))
      ? resolve(workDir)
      : process.cwd();

    const priorMessages = loadPeerSessionHistory(sessionsRoot, peerInfo, { topic });

    appendPeerSessionEntry(
      sessionsRoot,
      peerInfo,
      {
        from: `peer:${peerInfo.agentId || peerInfo.name || 'remote'}`,
        role: 'user',
        text: String(message || ''),
        meta: {
          peerDirection: 'inbound',
          peerAgentId: peerInfo.agentId || null,
          peerAgentName: peerInfo.name || null,
          requestId,
          kind: 'peer_ask',
        },
      },
      { topic, workDir: resolvedWorkDir },
    );

    const loader = loadSessionImpl || (await import('../yeaft/session.js')).loadSession;
    const session = await loader({
      dir: yeaftDir,
      workDir: resolvedWorkDir,
      skipMCP: false,
    });

    try {
      const prompt = buildPeerTurnPrompt(message, peerInfo, localSessionId);
      const peerTurnContext = {
        peerAgentId: peerInfo.agentId || null,
        peerAgentName: peerInfo.name || peerInfo.agentId || 'peer',
        peerInstanceId: peerInfo.instanceId || null,
        peerSessionId: localSessionId,
        conversationTopic: topic,
        requestId,
        hopChain: Array.isArray(hopChain) ? hopChain.slice() : [],
        sendMessage: sendPeerMessage,
      };

      let reply = '';
      for await (const event of session.engine.query({
        prompt,
        messages: priorMessages,
        sessionId: localSessionId,
        workDir: resolvedWorkDir,
        peerTurnContext,
        signal,
      })) {
        if (event?.type === 'text_delta' && typeof event.text === 'string') {
          reply += event.text;
        } else if (event?.type === 'error' && !reply) {
          throw new Error(event.error?.message || String(event.error || 'Peer engine query failed'));
        }
      }

      const finalReply = reply.trim();
      appendPeerSessionEntry(
        sessionsRoot,
        peerInfo,
        {
          from: 'local-agent',
          role: 'assistant',
          text: finalReply || '(empty reply)',
          meta: {
            peerDirection: 'outbound',
            peerAgentId: peerInfo.agentId || null,
            peerAgentName: peerInfo.name || null,
            requestId,
            kind: 'peer_reply',
          },
        },
        { topic, workDir: resolvedWorkDir },
      );

      return {
        reply: finalReply,
        peerSessionId: localSessionId,
        conversationTopic: topic,
      };
    } finally {
      try {
        await session?.shutdown?.();
      } catch {
        // Best-effort cleanup
      }
    }
  });
}
