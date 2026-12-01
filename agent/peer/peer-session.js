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

import { createHash } from 'crypto';
import { existsSync, lstatSync, realpathSync } from 'fs';
import { join, resolve, sep } from 'path';
import { openSession, createSession, loadSessionMeta } from '../yeaft/sessions/session-store.js';
import { ConversationStore } from '../yeaft/conversation/persist.js';

const PEER_SESSION_PREFIX = 'peer-';
const MAX_PEER_SLUG_LEN = 24;
const MAX_TOPIC_SLUG_LEN = 16;
const PEER_HASH_LEN = 12;
const TOPIC_HASH_LEN = 8;
const DEFAULT_TOPIC = 'default';
const DEFAULT_HISTORY_LIMIT = 24;
const GENERATED_PEER_SESSION_ID_RE = /^peer-[a-z0-9_][a-z0-9_-]*-[0-9a-f]{12}(?:--[a-z0-9_][a-z0-9_-]*-[0-9a-f]{8})?$/;

/** Per-session serialization queues keyed by `${yeaftDir}::${localSessionId}` */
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

function shortDigest(value, len) {
  return createHash('sha256').update(String(value)).digest('hex').slice(0, len);
}

/**
 * Canonical peer identity used for collision-free storage derivation and
 * ownership verification. Always prefers the server-authoritative,
 * owner-scoped `agentId` (with `ownerId` prefixed when present) over bare
 * `instanceId` so reusing a data directory across accounts can never attach
 * one account's peer to another account's transcript.
 *
 * @param {{ ownerId?: string, agentId?: string, instanceId?: string, name?: string }} peerInfo
 * @returns {string}
 */
export function getCanonicalPeerKey(peerInfo = {}) {
  const peerId = String(peerInfo.agentId || peerInfo.instanceId || peerInfo.name || 'remote').trim() || 'remote';
  const ownerId = typeof peerInfo.ownerId === 'string' && peerInfo.ownerId.trim()
    ? peerInfo.ownerId.trim()
    : '';
  return ownerId ? `${ownerId}::${peerId}` : peerId;
}

/**
 * Normalize an optional logical conversation topic shared between a peer pair.
 * Preserves full canonical topic semantics (does not lossily collapse
 * distinct characters like `.` vs `-`).
 * @param {string|null|undefined} rawTopic
 * @returns {string}
 */
export function normalizeConversationTopic(rawTopic) {
  if (typeof rawTopic !== 'string' || !rawTopic.trim()) return DEFAULT_TOPIC;
  return rawTopic.trim() || DEFAULT_TOPIC;
}

/**
 * Derive a collision-free, filesystem-safe local Peer Session ID from the
 * verified remote peer identity and canonical conversation topic.
 *
 * Distinct valid instance IDs such as `qa.box` and `qa-box` always map to
 * distinct directories via the cryptographic digest suffix.
 *
 * @param {{ ownerId?: string, instanceId?: string, agentId?: string, name?: string }} peerInfo
 * @param {string|null|undefined} [topic]
 * @returns {string}
 */
export function buildLocalPeerSessionId(peerInfo = {}, topic = DEFAULT_TOPIC) {
  const canonicalPeerKey = getCanonicalPeerKey(peerInfo);
  const displayId = peerInfo.instanceId || peerInfo.agentId || peerInfo.name || 'remote';
  const peerSlug = sanitizeSlug(displayId, MAX_PEER_SLUG_LEN) || 'remote';
  const peerHash = shortDigest(canonicalPeerKey, PEER_HASH_LEN);
  const canonicalTopic = normalizeConversationTopic(topic);
  if (canonicalTopic === DEFAULT_TOPIC) {
    return `${PEER_SESSION_PREFIX}${peerSlug}-${peerHash}`;
  }
  const topicSlug = sanitizeSlug(canonicalTopic, MAX_TOPIC_SLUG_LEN) || 'topic';
  const topicHash = shortDigest(canonicalTopic, TOPIC_HASH_LEN);
  return `${PEER_SESSION_PREFIX}${peerSlug}-${peerHash}--${topicSlug}-${topicHash}`;
}

/**
 * Resolve the canonical wire `conversationTopic` from an explicit
 * `conversationTopic` or a previously returned local opaque `peerSessionId`.
 *
 * Keeps opaque local session IDs strictly separate from wire topics:
 *   - If `peerSessionId` matches the pair's default session ID, returns `'default'`.
 *   - If `peerSessionId` exists on disk, verifies `kind === 'peer'` and exact
 *     owner-scoped `peerCanonicalKey` match, then reuses its stored topic.
 *   - Rejects a `peerSessionId` belonging to another peer or a non-existent
 *     `peer-*` opaque ID rather than silently deriving a nested new directory.
 *   - Plain logical topic names (not starting with `peer-`) are normalized directly.
 *
 * @param {string} yeaftDir
 * @param {object} peerInfo
 * @param {{ conversationTopic?: string|null, peerSessionId?: string|null }} [opts]
 * @returns {string}
 */
export function resolveConversationTopic(yeaftDir, peerInfo = {}, { conversationTopic = null, peerSessionId = null } = {}) {
  if (typeof conversationTopic === 'string' && conversationTopic.trim()) {
    return normalizeConversationTopic(conversationTopic);
  }
  if (typeof peerSessionId !== 'string' || !peerSessionId.trim()) {
    return DEFAULT_TOPIC;
  }

  const candidate = peerSessionId.trim();

  // Plain logical topics (not starting with `peer-`) are handled purely as
  // strings and never touch the filesystem.
  if (!candidate.startsWith(PEER_SESSION_PREFIX)) {
    return normalizeConversationTopic(candidate);
  }

  // Validate opaque local Peer Session ID strictly against the generated ID
  // format to block path traversal (`..`, `/`, `\`) before any filesystem read.
  if (!GENERATED_PEER_SESSION_ID_RE.test(candidate)) {
    throw new Error(`Invalid peerSessionId format "${candidate}".`);
  }

  const canonicalPeerKey = getCanonicalPeerKey(peerInfo);
  const defaultLocalId = buildLocalPeerSessionId(peerInfo, DEFAULT_TOPIC);
  if (candidate === defaultLocalId) {
    return DEFAULT_TOPIC;
  }

  if (yeaftDir) {
    const sessionsRoot = join(yeaftDir, 'sessions');
    if (existsSync(sessionsRoot)) {
      const rootReal = realpathSync(sessionsRoot);
      const sessionDir = resolve(rootReal, candidate);
      if (!sessionDir.startsWith(`${rootReal}${sep}`)) {
        throw new Error(`Invalid peerSessionId "${candidate}" outside session root.`);
      }
      if (existsSync(sessionDir)) {
        const stat = lstatSync(sessionDir);
        if (stat.isSymbolicLink() || !stat.isDirectory()) {
          throw new Error(`Peer session "${candidate}" is not a valid session directory.`);
        }
        const dirReal = realpathSync(sessionDir);
        if (!dirReal.startsWith(`${rootReal}${sep}`)) {
          throw new Error(`Peer session "${candidate}" escapes session root.`);
        }
        // Read-only metadata lookup — never creates directories or logs on disk.
        const meta = loadSessionMeta(dirReal);
        if (meta) {
          if (meta.kind !== 'peer') {
            throw new Error(`Session "${candidate}" is not a peer session.`);
          }
          const storedKey = String(meta.peerMeta?.peerCanonicalKey || meta.peerMeta?.peerAgentId || '');
          if (!storedKey || storedKey !== canonicalPeerKey) {
            throw new Error(`Peer session "${candidate}" does not belong to peer "${canonicalPeerKey}".`);
          }
          const storedTopic = normalizeConversationTopic(meta.peerMeta?.conversationTopic);
          if (buildLocalPeerSessionId(peerInfo, storedTopic) !== candidate) {
            throw new Error(`Peer session "${candidate}" metadata topic does not match its derived session ID.`);
          }
          return storedTopic;
        }
      }
    }
  }

  throw new Error(`Peer session "${candidate}" not found for peer "${peerInfo.name || peerInfo.agentId || 'remote'}".`);
}

/**
 * Ensure a dedicated Peer Session exists on disk for the verified `peerInfo`
 * and verify exact `(peerCanonicalKey, conversationTopic)` ownership and
 * `kind === 'peer'` invariants before returning the handle.
 *
 * @param {string} sessionsRoot
 * @param {object} peerInfo
 * @param {string} [topic]
 * @param {string} [workDir]
 * @returns {{ handle: import('../yeaft/sessions/session-store.js').SessionHandle, localSessionId: string }}
 */
export function ensurePeerSession(sessionsRoot, peerInfo = {}, topic = DEFAULT_TOPIC, workDir = '') {
  const canonicalTopic = normalizeConversationTopic(topic);
  const canonicalPeerKey = getCanonicalPeerKey(peerInfo);
  const localSessionId = buildLocalPeerSessionId(peerInfo, canonicalTopic);
  const now = new Date().toISOString();
  const nextPeerMeta = {
    peerCanonicalKey: canonicalPeerKey,
    peerOwnerId: peerInfo.ownerId || null,
    peerAgentId: peerInfo.agentId || null,
    peerAgentName: peerInfo.name || peerInfo.agentId || 'peer',
    peerInstanceId: peerInfo.instanceId || peerInfo.agentId || null,
    peerPlatform: peerInfo.platform || null,
    peerWorkDir: peerInfo.workDir || '',
    conversationTopic: canonicalTopic,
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

  // Ownership & kind fence: never overwrite a non-peer session or another peer/topic's transcript.
  if (existing.kind !== 'peer') {
    handle.close();
    throw new Error(`Session "${localSessionId}" is not a peer session (kind=${existing.kind || 'standard'}).`);
  }
  const storedCanonicalKey = String(
    existing.peerMeta?.peerCanonicalKey
      || existing.peerMeta?.peerAgentId
      || '',
  );
  if (!storedCanonicalKey || storedCanonicalKey !== canonicalPeerKey) {
    handle.close();
    throw new Error(`Peer session "${localSessionId}" belongs to "${storedCanonicalKey || 'unknown'}", not "${canonicalPeerKey}".`);
  }
  const storedTopic = existing.peerMeta?.conversationTopic;
  if (typeof storedTopic === 'string' && storedTopic && storedTopic !== canonicalTopic) {
    handle.close();
    throw new Error(`Peer session "${localSessionId}" belongs to topic "${storedTopic}", not "${canonicalTopic}".`);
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
 * Append a message record to the peer pair's authoritative ConversationStore
 * transcript (the exact transcript read by the production Yeaft Engine).
 *
 * @param {string} yeaftDir
 * @param {object} peerInfo
 * @param {{ role?: 'user'|'assistant', text: string, from?: string, meta?: object }} record
 * @param {{ topic?: string, workDir?: string }} [opts]
 */
export function appendPeerSessionEntry(yeaftDir, peerInfo, record, { topic = DEFAULT_TOPIC, workDir = '' } = {}) {
  const sessionsRoot = join(yeaftDir, 'sessions');
  const { handle, localSessionId } = ensurePeerSession(sessionsRoot, peerInfo, topic, workDir);
  handle.close();

  const store = new ConversationStore(yeaftDir);
  const role = record.role === 'assistant' ? 'assistant' : 'user';
  const stored = store.append({
    sessionId: localSessionId,
    role,
    content: String(record.text ?? ''),
    ...(role === 'user' ? { userAuthored: true } : {}),
    ...(record.from ? { peerFrom: record.from } : {}),
    ...(record.meta && typeof record.meta === 'object' ? { peerMeta: record.meta } : {}),
  });
  return { stored, localSessionId };
}

/**
 * Load recent conversation turns from the peer pair's authoritative
 * ConversationStore transcript.
 *
 * @param {string} yeaftDir
 * @param {object} peerInfo
 * @param {{ topic?: string, maxMessages?: number }} [opts]
 */
export function loadPeerSessionHistory(yeaftDir, peerInfo, { topic = DEFAULT_TOPIC, maxMessages = DEFAULT_HISTORY_LIMIT } = {}) {
  const sessionsRoot = join(yeaftDir, 'sessions');
  const canonicalTopic = normalizeConversationTopic(topic);
  const canonicalPeerKey = getCanonicalPeerKey(peerInfo);
  const localSessionId = buildLocalPeerSessionId(peerInfo, canonicalTopic);
  const handle = openSession(sessionsRoot, localSessionId);
  try {
    const meta = handle.getMeta();
    if (!meta || meta.kind !== 'peer') return [];
    const storedCanonicalKey = String(
      meta.peerMeta?.peerCanonicalKey
        || meta.peerMeta?.peerAgentId
        || '',
    );
    if (!storedCanonicalKey || storedCanonicalKey !== canonicalPeerKey) {
      return [];
    }
    if (typeof meta.peerMeta?.conversationTopic === 'string' && meta.peerMeta.conversationTopic !== canonicalTopic) {
      return [];
    }
  } finally {
    handle.close();
  }

  const store = new ConversationStore(yeaftDir);
  const rows = store.loadRecentBySession(localSessionId, maxMessages);
  const all = [];
  for (const msg of rows) {
    const text = typeof msg?.content === 'string' ? msg.content : '';
    if (!text.trim()) continue;
    const role = msg.role === 'assistant' ? 'assistant' : 'user';
    all.push({ role, content: text });
  }
  return all.slice(-maxMessages);
}

/**
 * Serialize per-session turns without creating an unobserved rejecting
 * cleanup promise (which would trigger `unhandledRejection` on a single
 * failed turn with no subsequent waiter).
 */
function enqueueSessionTurn(queueKey, fn) {
  const prev = sessionTurnQueues.get(queueKey) || Promise.resolve();
  const result = prev.then(fn);
  const tail = result
    .catch(() => {})
    .finally(() => {
      if (sessionTurnQueues.get(queueKey) === tail) {
        sessionTurnQueues.delete(queueKey);
      }
    });
  sessionTurnQueues.set(queueKey, tail);
  return result;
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
  const queueKey = `${yeaftDir}::${localSessionId}`;

  return enqueueSessionTurn(queueKey, async () => {
    if (signal?.aborted) {
      throw new Error('Peer turn aborted before starting.');
    }

    const resolvedWorkDir = workDir && existsSync(resolve(workDir))
      ? resolve(workDir)
      : process.cwd();

    // Ensure session.json exists with `kind: 'peer'` and verify exact peer/topic ownership.
    const { handle } = ensurePeerSession(sessionsRoot, peerInfo, topic, resolvedWorkDir);
    handle.close();

    // Read the single authoritative ConversationStore transcript (which the
    // production Engine also reads and appends to for this `localSessionId`).
    const priorMessages = loadPeerSessionHistory(yeaftDir, peerInfo, { topic });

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
