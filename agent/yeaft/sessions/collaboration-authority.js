import { randomUUID } from 'node:crypto';
import ctx from '../../context.js';
import { sendToServer } from '../../connection/buffer.js';
import { SESSION_COLLABORATION_LIST_LIMIT, SESSION_COLLABORATION_LIST_MAX_BYTES, isValidCollaborationSessionId } from './session-collaboration.js';

const pending = new Map();

function sanitizePeerSessionEntry(row) {
  if (!row || typeof row !== 'object' || !isValidCollaborationSessionId(row.sessionId)) return null;
  const name = typeof row.name === 'string' && row.name.trim() ? row.name.trim().slice(0, 160) : row.sessionId;
  return {
    sessionId: row.sessionId,
    name,
    ...(typeof row.projectName === 'string' && row.projectName.trim() ? { projectName: row.projectName.trim().slice(0, 120) } : {}),
    ...(typeof row.workDir === 'string' && row.workDir.trim() ? { workDir: row.workDir.trim().slice(0, 512) } : {}),
    ...(Number.isFinite(row.lastMessageAt) ? { lastMessageAt: row.lastMessageAt } : {}),
    ...(Number.isFinite(row.updatedAt) ? { updatedAt: row.updatedAt } : {}),
  };
}

/** Only identifiers cross the wire. Re-read current ownership, names, and target Project before dispatch. */
export function checkSessionPeerAuthority({ ownerId, sourceSessionId, sessionId, signal }) {
  if (signal.aborted || ctx.ws?.readyState !== 1) return Promise.resolve(null);
  const socket = ctx.ws;
  const requestId = randomUUID();
  return new Promise(resolve => {
    const abort = () => finish(null);
    const finish = value => {
      if (!pending.delete(requestId)) return;
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      resolve(value);
    };
    const timer = setTimeout(abort, 3_000);
    pending.set(requestId, { kind: 'check', socket, sourceSessionId, sessionId, finish });
    signal.addEventListener('abort', abort, { once: true });
    // The buffer classifies this frame as connection-scoped; never replay it on reconnect.
    void sendToServer({ type: 'session_collaboration_check', requestId, ownerId, sourceSessionId, sessionId }, {
      isCurrent: () => pending.has(requestId) && socket === ctx.ws,
    }).then(outcome => { if (outcome !== 'sent') finish(null); }, abort);
  });
}

/** Ask Server for the current owner's active, non-scheduled peer Sessions on this Agent. */
export function listSessionPeerTargets({ ownerId, sourceSessionId, query = '', cursor = 0, signal }) {
  if (signal?.aborted || ctx.ws?.readyState !== 1) return Promise.resolve(null);
  const socket = ctx.ws;
  const requestId = randomUUID();
  const normalizedQuery = typeof query === 'string' ? query.trim().slice(0, 160) : '';
  const normalizedCursor = Number.isInteger(cursor) && cursor > 0 ? cursor : 0;
  return new Promise(resolve => {
    const abort = () => finish(null);
    const finish = value => {
      if (!pending.delete(requestId)) return;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      resolve(value);
    };
    const timer = setTimeout(abort, 3_000);
    pending.set(requestId, { kind: 'list', socket, sourceSessionId, finish });
    signal?.addEventListener('abort', abort, { once: true });
    void sendToServer({
      type: 'session_collaboration_list',
      requestId,
      ownerId,
      sourceSessionId,
      ...(normalizedQuery ? { query: normalizedQuery } : {}),
      ...(normalizedCursor > 0 ? { cursor: normalizedCursor } : {}),
    }, {
      isCurrent: () => pending.has(requestId) && socket === ctx.ws,
    }).then(outcome => { if (outcome !== 'sent') finish(null); }, abort);
  });
}

export function handleSessionPeerAuthority(msg) {
  const entry = pending.get(msg.requestId);
  if (!entry || entry.socket !== ctx.ws || entry.kind !== 'check'
      || entry.sourceSessionId !== msg.sourceSessionId || entry.sessionId !== msg.sessionId) return;
  if (msg.ok !== true || !msg.projectContext) {
    entry.finish(null);
    return;
  }
  const cleanName = (value, fallback) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, 160) : fallback);
  entry.finish({
    projectContext: msg.projectContext,
    sessionName: cleanName(msg.sessionName, msg.sessionId),
    sourceSessionName: cleanName(msg.sourceSessionName, msg.sourceSessionId),
  });
}

export function handleSessionPeerList(msg) {
  const entry = pending.get(msg.requestId);
  if (!entry || entry.socket !== ctx.ws || entry.kind !== 'list'
      || entry.sourceSessionId !== msg.sourceSessionId) return;
  if (msg.ok !== true || !Array.isArray(msg.sessions)) {
    entry.finish(null);
    return;
  }
  const sessions = [];
  let bytes = 256;
  let truncated = msg.truncated === true;
  for (const row of msg.sessions) {
    if (sessions.length >= SESSION_COLLABORATION_LIST_LIMIT) {
      truncated = true;
      break;
    }
    const item = sanitizePeerSessionEntry(row);
    if (!item || item.sessionId === entry.sourceSessionId) continue;
    const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8') + 2;
    if (sessions.length > 0 && bytes + itemBytes > SESSION_COLLABORATION_LIST_MAX_BYTES) {
      truncated = true;
      break;
    }
    bytes += itemBytes;
    sessions.push(item);
  }
  const nextCursor = Number.isInteger(msg.nextCursor) && msg.nextCursor > 0 ? msg.nextCursor : null;
  entry.finish({
    sessions,
    truncated,
    ...(nextCursor ? { nextCursor } : {}),
  });
}
