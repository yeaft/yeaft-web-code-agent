/**
 * agent/peer/peer-session.js — Dedicated Agent-to-Agent Peer Session store & turn runner.
 *
 * Each Agent-to-Agent collaboration pair owns a dedicated Yeaft Session stored
 * under `<yeaftDir>/sessions/<peerSessionId>/` with `kind: 'peer'` and `peerMeta`.
 *
 * Why a dedicated Peer Session?
 *   - Multi-turn context between Agent A and Agent B persists across calls.
 *   - Both initiator and responder keep an auditable bidirectional transcript
 *     (requests, mid-turn peer messages, final replies, remote exec summaries).
 *   - Peer traffic stays cleanly separated from normal user chat sessions.
 */

import { existsSync } from 'fs';
import { join, resolve } from 'path';
import { openSession, createSession } from '../yeaft/sessions/session-store.js';

const PEER_SESSION_PREFIX = 'peer-';
const MAX_SLUG_LENGTH = 56;
const DEFAULT_HISTORY_LIMIT = 24;

/**
 * Sanitize an arbitrary identifier into a filesystem-safe slug.
 * @param {string} raw
 * @returns {string}
 */
function sanitizePeerSlug(raw) {
  const cleaned = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_SLUG_LENGTH);
  return cleaned || 'remote';
}

/**
 * Build the default deterministic peer session ID for a remote Agent.
 * @param {{ instanceId?: string, agentId?: string, name?: string }} peerInfo
 * @returns {string}
 */
export function buildDefaultPeerSessionId(peerInfo = {}) {
  const identity = peerInfo.instanceId || peerInfo.agentId || peerInfo.name || 'remote';
  return `${PEER_SESSION_PREFIX}${sanitizePeerSlug(identity)}`;
}

/**
 * Normalize a caller-provided or default peer session ID.
 * Guarantees a safe single path segment with `peer-` prefix.
 *
 * @param {string|null|undefined} rawSessionId
 * @param {{ instanceId?: string, agentId?: string, name?: string }} peerInfo
 * @returns {string}
 */
export function normalizePeerSessionId(rawSessionId, peerInfo = {}) {
  if (typeof rawSessionId === 'string' && rawSessionId.trim()) {
    const trimmed = rawSessionId.trim();
    const withoutPrefix = trimmed.startsWith(PEER_SESSION_PREFIX)
      ? trimmed.slice(PEER_SESSION_PREFIX.length)
      : trimmed;
    return `${PEER_SESSION_PREFIX}${sanitizePeerSlug(withoutPrefix)}`;
  }
  return buildDefaultPeerSessionId(peerInfo);
}

/**
 * Ensure a dedicated Peer Session exists on disk and update its peer metadata.
 *
 * @param {string} sessionsRoot
 * @param {string} peerSessionId
 * @param {object} peerInfo
 * @param {string} [workDir]
 * @returns {import('../yeaft/sessions/session-store.js').SessionHandle}
 */
export function ensurePeerSession(sessionsRoot, peerSessionId, peerInfo = {}, workDir = '') {
  const sessionId = normalizePeerSessionId(peerSessionId, peerInfo);
  const now = new Date().toISOString();
  const nextPeerMeta = {
    peerAgentId: peerInfo.agentId || null,
    peerAgentName: peerInfo.name || peerInfo.agentId || 'peer',
    peerInstanceId: peerInfo.instanceId || peerInfo.agentId || null,
    peerPlatform: peerInfo.platform || null,
    peerWorkDir: peerInfo.workDir || '',
    lastActiveAt: now,
  };

  let handle = openSession(sessionsRoot, sessionId);
  const existing = handle.getMeta();
  if (!existing) {
    handle.close();
    handle = createSession(sessionsRoot, {
      id: sessionId,
      kind: 'peer',
      name: `Peer: ${nextPeerMeta.peerAgentName}`,
      roster: [],
      defaultVpId: null,
      workDir: typeof workDir === 'string' ? workDir : '',
      peerMeta: nextPeerMeta,
    });
    return handle;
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
  return handle;
}

/**
 * Append a message record to a Peer Session and close the log handle.
 *
 * @param {string} sessionsRoot
 * @param {string} peerSessionId
 * @param {object} peerInfo
 * @param {{ from: string, role?: 'user'|'assistant', text: string, meta?: object }} record
 * @param {string} [workDir]
 */
export function appendPeerSessionEntry(sessionsRoot, peerSessionId, peerInfo, record, workDir = '') {
  const handle = ensurePeerSession(sessionsRoot, peerSessionId, peerInfo, workDir);
  try {
    return handle.appendMessage({
      from: record.from || 'peer',
      role: record.role || 'user',
      text: String(record.text ?? ''),
      meta: record.meta && typeof record.meta === 'object' ? record.meta : {},
    });
  } finally {
    handle.close();
  }
}

/**
 * Load recent conversation turns from a Peer Session as model history messages.
 *
 * @param {string} sessionsRoot
 * @param {string} peerSessionId
 * @param {number} [maxMessages]
 * @returns {Array<{ role: 'user'|'assistant', content: string }>}
 */
export function loadPeerSessionHistory(sessionsRoot, peerSessionId, maxMessages = DEFAULT_HISTORY_LIMIT) {
  const handle = openSession(sessionsRoot, peerSessionId);
  try {
    if (!handle.getMeta()) return [];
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

/**
 * Build a concise system-context preamble explaining the Peer Session turn to
 * the responder Agent's LLM.
 */
function buildPeerTurnPrompt(message, peerInfo, peerSessionId) {
  const peerLabel = peerInfo.name || peerInfo.agentId || 'peer-agent';
  const peerMetaParts = [
    `fromAgent=${peerLabel}`,
    peerInfo.instanceId ? `instanceId=${peerInfo.instanceId}` : null,
    peerInfo.platform ? `platform=${peerInfo.platform}` : null,
    `peerSessionId=${peerSessionId}`,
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
 * Execute one responder turn inside the dedicated Peer Session using the local
 * Yeaft Engine.
 *
 * @param {{
 *   yeaftDir: string,
 *   workDir?: string,
 *   peerSessionId: string,
 *   peerInfo: object,
 *   message: string,
 *   requestId: string,
 *   hopChain: string[],
 *   sendPeerMessage: (text: string, kind?: string) => Promise<any>,
 *   signal?: AbortSignal,
 * }} opts
 * @returns {Promise<{ reply: string, peerSessionId: string }>}
 */
export async function runPeerAgentTurn({
  yeaftDir,
  workDir = '',
  peerSessionId,
  peerInfo = {},
  message,
  requestId,
  hopChain = [],
  sendPeerMessage,
  signal,
}) {
  const sessionsRoot = join(yeaftDir, 'sessions');
  const normalizedSessionId = normalizePeerSessionId(peerSessionId, peerInfo);
  const resolvedWorkDir = workDir && existsSync(resolve(workDir))
    ? resolve(workDir)
    : process.cwd();

  const priorMessages = loadPeerSessionHistory(sessionsRoot, normalizedSessionId);

  // Record incoming peer request in the dedicated Peer Session.
  appendPeerSessionEntry(
    sessionsRoot,
    normalizedSessionId,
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
    resolvedWorkDir,
  );

  const [{ loadSession }, { Engine }] = await Promise.all([
    import('../yeaft/session.js'),
    import('../yeaft/engine.js'),
  ]);
  const session = await loadSession({
    dir: yeaftDir,
    cwd: resolvedWorkDir,
  });

  const engine = new Engine({
    adapter: session.adapter,
    toolRegistry: session.toolRegistry,
    config: session.config,
    yeaftDir,
    sessionId: normalizedSessionId,
    mcpManager: session.mcpManager,
    skillManager: session.skillManager,
  });

  const prompt = buildPeerTurnPrompt(message, peerInfo, normalizedSessionId);
  const peerTurnContext = {
    peerAgentId: peerInfo.agentId || null,
    peerAgentName: peerInfo.name || peerInfo.agentId || 'peer',
    peerInstanceId: peerInfo.instanceId || null,
    peerSessionId: normalizedSessionId,
    requestId,
    hopChain: Array.isArray(hopChain) ? hopChain.slice() : [],
    sendMessage: sendPeerMessage,
  };

  let reply = '';
  for await (const event of engine.query({
    prompt,
    messages: priorMessages,
    sessionId: normalizedSessionId,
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
    normalizedSessionId,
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
    resolvedWorkDir,
  );

  return {
    reply: finalReply,
    peerSessionId: normalizedSessionId,
  };
}
