/**
 * yeaft-session-db.js — server-side persistence for yeaft sessions.
 *
 * Mirrors session-db.js but for the yeaft engine's per-user multi-VP
 * sessions. The agent owns the canonical session state on disk (under
 * `~/.yeaft/sessions/<id>/`); this table is a shadow registry the
 * server uses to:
 *
 *   1. Show the user's yeaft sessions in the sidebar BEFORE any agent
 *      comes online (so a reload doesn't blank the list).
 *   2. List sessions across ALL of the user's agents in one place
 *      (cross-agent unified sidebar) — same way chat conversations
 *      pull from the `sessions` table regardless of which agent is
 *      currently selected.
 *
 * Rows are upserted whenever the agent emits a `group_list_updated`
 * snapshot (full state) or a `group_roster_changed` delta. They are
 * deleted when the agent emits a `session_crud_result` with op=delete
 * or op=archive.
 */

import { stmts, transaction } from './connection.js';
import { scheduledTaskReceiptDb } from './scheduled-task-receipt-db.js';

function safeJsonParse(s, fallback) {
  if (s == null || s === '') return fallback;
  try { return JSON.parse(s); }
  catch (_) { return fallback; }
}

function safeJsonStringify(v) {
  if (v == null) return null;
  try { return JSON.stringify(v); }
  catch (_) { return null; }
}

function sessionOrderKey(agentId, sessionId) {
  return `${agentId || ''}\u001f${sessionId || ''}`;
}

function mapRow(row) {
  if (!row) return row;
  const task = safeJsonParse(row.task_json, null);
  return {
    ...(task && typeof task === 'object' && !Array.isArray(task) ? { task } : {}),
    id: row.id,
    userId: row.user_id || null,
    agentId: row.agent_id,
    name: row.name || row.id,
    roster: safeJsonParse(row.roster_json, []),
    defaultVpId: row.default_vp_id || null,
    workDir: row.work_dir || '',
    config: safeJsonParse(row.config_json, {}),
    announcement: row.announcement || '',
    createdAt: row.created_at || null,
    updatedAt: row.updated_at,
    metadataUpdatedAt: row.metadata_updated_at || null,
    lastMessageAt: row.last_message_at || null,
    isArchived: row.is_archived === 1,
    // fix-yeaft-session-list-and-menu: persisted pin state. Decorated
    // onto outgoing snapshots in server/handlers/agent-output.js so the
    // web sees `pinned: true/false` on each session row.
    // Keep `isPinned` for existing server-side callers, and expose `pinned`
    // because the web session store consumes neutral session metadata using
    // that field name during DB hydration.
    isPinned: row.is_pinned === 1,
    pinned: row.is_pinned === 1,
    sortOrder: Number.isFinite(row.sort_order) ? row.sort_order : null,
  };
}

function isMessageTime(value) {
  // Allow modest clock skew, but not a far-future value that can never expire.
  return Number.isSafeInteger(value) && value > 0 && value <= Date.now() + 5 * 60_000;
}

export const yeaftSessionDb = {
  recordMessageActivity(userId, agentId, sessionId, at) {
    if (!userId || !agentId || typeof sessionId !== 'string' || !sessionId || !isMessageTime(at)) return false;
    return stmts.touchYeaftSessionMessage.run(at, sessionId, userId, agentId, at).changes > 0;
  },

  /**
   * Upsert one session from a snapshot row. Returns nothing.
   *
   * @param {string} userId
   * @param {string} agentId
   * @param {object} session  Shape from `web-bridge.snapshotSessions()`:
   *   { id, name, roster[], defaultVpId, workDir, config, announcement, createdAt, task? }
   */
  upsertFromSnapshot(userId, agentId, session) {
    if (!session || !session.id || !agentId) return;
    const now = Date.now();
    // Snapshot-only results generate hydration notices too. Journal both the
    // previous durable terminal result and the incoming one before replacement.
    const previous = stmts.getYeaftSessionForAgent.get(session.id, userId || null, agentId);
    for (const task of [safeJsonParse(previous?.task_json, null), session.task]) {
      scheduledTaskReceiptDb.recordNotificationRun(userId, agentId, {
        type: 'scheduled_task_notification', sessionId: session.id,
        runId: task?.lastRun?.id, status: task?.lastRun?.status,
      });
    }
    stmts.upsertYeaftSession.run(
      session.id,
      userId || null,
      agentId,
      session.name || session.id,
      safeJsonStringify(Array.isArray(session.roster) ? session.roster : []),
      session.defaultVpId || null,
      session.workDir || '',
      safeJsonStringify(session.config && typeof session.config === 'object' ? session.config : {}),
      typeof session.announcement === 'string' ? session.announcement : '',
      session.createdAt || now,
      now,
      0,
      safeJsonStringify(session.task && typeof session.task === 'object' && !Array.isArray(session.task) ? session.task : null),
      isMessageTime(session.lastMessageAt) ? session.lastMessageAt : null,
    );
    if (session.metadataUpdatedAt) {
      stmts.touchYeaftSessionMetadata.run(
        session.metadataUpdatedAt,
        session.id,
        userId || null,
        agentId,
      );
    }
  },

  /**
   * Bulk reconciliation from a full snapshot. Sessions not present in
   * the incoming array (but currently in the DB for this user+agent)
   * are deleted — the agent has authoritatively said "these are my
   * sessions right now". Behaviour matches the web `applySnapshot`
   * per-agent replacement so server + client stay in sync.
   *
   * @param {string} userId
   * @param {string} agentId
   * @param {object[]} sessions
   */
  reconcileFromSnapshot(userId, agentId, sessions) {
    const arr = Array.isArray(sessions) ? sessions : [];
    const incomingIds = new Set();
    for (const s of arr) {
      if (s && s.id) {
        incomingIds.add(s.id);
        this.upsertFromSnapshot(userId, agentId, s);
      }
    }
    // Drop rows for this (user, agent) not in the snapshot.
    const existing = stmts.getYeaftSessionsByAgent.all(agentId);
    for (const row of existing) {
      // Only touch rows belonging to this user — guards against
      // accidentally wiping another user's rows if agent ownership is
      // ever shared (currently it isn't, but be defensive).
      // Treat NULL user_id as foreign too — never cross-delete.
      if (userId && row.user_id !== userId) continue;
      if (!incomingIds.has(row.id)) {
        stmts.deleteYeaftSessionForAgent.run(row.id, userId, agentId);
      }
    }
  },

  /** All non-archived rows for this user (across all agents). */
  getByUser(userId) {
    if (!userId) return [];
    return stmts.getYeaftSessionsByUser.all(userId).map(mapRow);
  },

  getByAgent(agentId) {
    return stmts.getYeaftSessionsByAgent.all(agentId).map(mapRow);
  },

  get(id) {
    return mapRow(stmts.getYeaftSession.get(id));
  },

  getAllById(id) {
    if (!id) return [];
    return stmts.getYeaftSessionsById.all(id).map(mapRow);
  },

  getForAgent(userId, agentId, id) {
    if (!userId || !agentId || !id) return null;
    return mapRow(stmts.getYeaftSessionForAgent.get(id, userId, agentId));
  },

  delete(id) {
    stmts.deleteYeaftSession.run(id);
  },

  deleteForAgent(userId, agentId, id) {
    if (!userId || !agentId || !id) return;
    stmts.deleteYeaftSessionForAgent.run(id, userId, agentId);
  },

  setArchived(id, archived) {
    stmts.setYeaftSessionArchived.run(archived ? 1 : 0, Date.now(), id);
  },

  setArchivedForAgent(userId, agentId, id, archived) {
    if (!userId || !agentId || !id) return;
    stmts.setYeaftSessionArchivedForAgent.run(archived ? 1 : 0, Date.now(), id, userId, agentId);
  },

  /**
   * Persist the per-session pin state. fix-yeaft-session-list-and-menu:
   * yeaft sidebar's "置顶" menu item flips this — the existing
   * `pin_session` / `unpin_session` WebSocket handler in
   * server/handlers/client-conversation.js detects yeaft-owned ids and
   * routes here (chat-owned ids fall back to sessionDb.setPinned).
   *
   * upsertFromSnapshot does NOT touch is_pinned (the snapshot is
   * agent-authored and the agent has no notion of pin); the column is
   * preserved across snapshot upserts naturally because is_pinned is
   * absent from the ON CONFLICT update set in connection.js.
   */
  setPinned(id, pinned) {
    stmts.setYeaftSessionPinned.run(pinned ? 1 : 0, Date.now(), id);
  },

  setPinnedForAgentRow(userId, agentId, id, pinned) {
    if (!userId || !agentId || !id) return;
    stmts.setYeaftSessionPinnedForAgent.run(pinned ? 1 : 0, Date.now(), id, userId, agentId);
  },

  setOrderForAgent(userId, agentId, sessionIds) {
    if (!userId || !agentId || !Array.isArray(sessionIds)) return false;
    const owned = new Set(
      stmts.getYeaftSessionsByAgent.all(agentId)
        .filter(row => row && row.user_id === userId)
        .map(row => row.id),
    );
    const seen = new Set();
    const ordered = [];
    for (const rawId of sessionIds) {
      const id = typeof rawId === 'string' ? rawId : String(rawId || '');
      if (!id || seen.has(id) || !owned.has(id)) continue;
      seen.add(id);
      ordered.push(id);
    }
    if (ordered.length === 0) return false;
    return transaction(() => {
      const now = Date.now();
      ordered.forEach((id, index) => {
        const result = stmts.setYeaftSessionSortOrder.run(index, now, id, userId, agentId);
        if (result.changes !== 1) throw new Error('Yeaft Session identity changed during reorder');
      });
      return true;
    })();
  },

  setOrderForUser(userId, sessions) {
    if (!userId || !Array.isArray(sessions)) return false;
    const owned = new Set(
      stmts.getYeaftSessionsByUser.all(userId)
        .filter(row => row && row.user_id === userId && row.agent_id && row.id)
        .map(row => sessionOrderKey(row.agent_id, row.id)),
    );
    const seen = new Set();
    const ordered = [];
    for (const item of sessions) {
      const agentId = typeof item?.agentId === 'string' ? item.agentId : '';
      const sessionId = typeof item?.sessionId === 'string'
        ? item.sessionId
        : (typeof item?.id === 'string' ? item.id : '');
      const key = sessionOrderKey(agentId, sessionId);
      if (!agentId || !sessionId || seen.has(key) || !owned.has(key)) continue;
      seen.add(key);
      ordered.push({ agentId, sessionId });
    }
    if (ordered.length === 0) return false;
    return transaction(() => {
      const now = Date.now();
      ordered.forEach(({ agentId, sessionId }, index) => {
        const result = stmts.setYeaftSessionSortOrder.run(index, now, sessionId, userId, agentId);
        if (result.changes !== 1) throw new Error('Yeaft Session identity changed during reorder');
      });
      return true;
    })();
  },

  /**
   * Persist pin state for a Yeaft Session even if the agent snapshot has not
   * reached the server-side shadow table yet. This keeps the UI pin action
   * durable across reloads in the bootstrap race where the user pins a row
   * that exists in the web/agent session list but not in `yeaft_sessions`.
   */
  setPinnedForAgent(userId, agentId, session, pinned) {
    const id = typeof session === 'string' ? session : session?.id;
    if (!id || !agentId) return false;
    const existing = this.getForAgent(userId, agentId, id);
    if (existing && existing.userId && userId && existing.userId !== userId) return false;
    if (!existing) {
      this.upsertFromSnapshot(userId, agentId, {
        ...(session && typeof session === 'object' ? session : {}),
        id,
        name: (session && typeof session === 'object' && session.name) ? session.name : id,
      });
    }
    this.setPinnedForAgentRow(userId, agentId, id, pinned);
    return true;
  },
};
