/**
 * sessions.js — Session store (renamed from groups; web rename W2).
 *
 * Mirrors vp.js shape. Receives:
 *   group_list_updated      — full snapshot (create/rename/archive + session_ready replay)
 *   group_roster_changed    — roster/defaultVpId/name delta (addMember/removeMember/setDefault)
 *   group_crud_result       — op reply with `requestId` + ok/error
 *
 * Wire-type back-compat: the agent still emits `group_*` envelope types
 * (it dual-emits internally). Inside the web layer we call them sessions.
 * Inbound payloads may carry either `sessionId` (new) or `groupId` (legacy);
 * both are accepted, prefer sessionId.
 *
 * `activeSessionId` is a pure UI pointer (which session the main pane shows).
 */

import { compareSessionsByActivity } from './helpers/session-order.js';
import { LAST_VIEWED_YEAFT_SESSION_KEY, parseYeaftSessionIdentity, readLastViewedYeaftSession } from './helpers/yeaft-session-identity.js';

const MANUAL_SESSION_ORDER_KEY = 'yeaft-session-order-by-agent';
const MANUAL_SESSION_ORDER_ALL_KEY = 'yeaft-session-order-global';

function readManualSessionOrder() {
  try {
    if (typeof localStorage === 'undefined') return {};
    const parsed = JSON.parse(localStorage.getItem(MANUAL_SESSION_ORDER_KEY) || '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (_) { return {}; }
}

function writeManualSessionOrder(value) {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(MANUAL_SESSION_ORDER_KEY, JSON.stringify(value && typeof value === 'object' ? value : {}));
    }
  } catch (_) {}
}

function readManualGlobalSessionOrder() {
  try {
    if (typeof localStorage === 'undefined') return [];
    return normalizeOrderList(JSON.parse(localStorage.getItem(MANUAL_SESSION_ORDER_ALL_KEY) || '[]'));
  } catch (_) { return []; }
}

function writeManualGlobalSessionOrder(value) {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(MANUAL_SESSION_ORDER_ALL_KEY, JSON.stringify(normalizeOrderList(value)));
    }
  } catch (_) {}
}

function sessionOrderKey(agentId, sessionId) {
  return `${agentId || ''}\u001f${sessionId || ''}`;
}

function sessionKeyFromRow(row) {
  return row && row.agentId && row.id ? sessionOrderKey(row.agentId, row.id) : '';
}

function storeKeyFor(agentId, sessionId) {
  if (!sessionId) return '';
  return agentId ? sessionOrderKey(agentId, sessionId) : String(sessionId);
}

function normalizeSessionId(value) {
  return typeof value === 'string' ? value : String(value || '');
}

function findSessionKey(state, sessionId, agentId = null) {
  const id = normalizeSessionId(sessionId);
  if (!id) return '';
  const directKey = storeKeyFor(agentId, id);
  const directRow = directKey ? state.sessions[directKey] : null;
  if (directRow && (agentId || directRow.agentId || state.inventoryIdentityMode === 'legacy-bare')) {
    return directKey;
  }
  // An explicit Agent is authoritative for agent-scoped inventory. The one
  // exception is an accepted legacy whole-store snapshot: older producers
  // cannot stamp an owner, so the bare row is the only available identity.
  if (agentId) {
    const bareRow = state.sessions[id];
    return state.inventoryIdentityMode === 'legacy-bare' && bareRow && !bareRow.agentId
      ? id
      : '';
  }
  const bareRow = state.sessions[id];
  if (bareRow) {
    if (bareRow.agentId || state.inventoryIdentityMode === 'legacy-bare') return id;
    // A retired bare row may remain in the internal cache after the source
    // switches to Agent-scoped identity. It may only resolve to the already
    // active exact row; it must never choose a new owner.
    const activeRow = state.activeSessionKey ? state.sessions[state.activeSessionKey] : null;
    return activeRow?.agentId && activeRow.id === id ? state.activeSessionKey : '';
  }
  if (state.activeSessionKey && state.sessions[state.activeSessionKey]?.id === id) return state.activeSessionKey;
  const keys = state.sessionOrder.filter(key => state.sessions[key]?.id === id);
  const chat = _getChatStoreSafe();
  if (chat?.currentAgent) {
    const current = keys.find(key => state.sessions[key]?.agentId === chat.currentAgent);
    if (current) return current;
  }
  return keys[0] || '';
}

function enterAgentScopedInventory(state, suppressAutoSelect = false) {
  if (state.inventoryIdentityMode === 'legacy-bare') {
    const activeRow = state.activeSessionKey ? state.sessions[state.activeSessionKey] : null;
    const bareActiveRow = activeRow && !activeRow.agentId
      ? activeRow
      : (state.activeSessionId ? state.sessions[state.activeSessionId] : null);
    state._retiredBareActiveSessionId = bareActiveRow && !bareActiveRow.agentId
      ? bareActiveRow.id || null
      : null;
    state.sessionOrder = state.sessionOrder.filter(key => state.sessions[key]?.agentId);
    if (state._retiredBareActiveSessionId && !suppressAutoSelect) {
      state.activeSessionId = null;
      state.activeSessionKey = null;
    }
  }
  state.inventoryIdentityMode = 'agent-scoped';
}

function activateInventorySession(state, key) {
  const chat = _getChatStoreSafe();
  const row = key ? state.sessions[key] : null;
  const sessionId = row?.id || null;
  const changed = state.activeSessionKey !== key || chat?.yeaftActiveSessionFilter !== sessionId;
  state.activeSessionId = sessionId;
  state.activeSessionKey = row ? key : null;
  if (!chat || !changed) return;
  if (row && chat.currentView === 'yeaft' && typeof chat.setActiveSessionFilter === 'function') {
    chat.setActiveSessionFilter(row.id, { agentId: row.agentId, force: true, remember: false });
  } else {
    chat.yeaftActiveSessionFilter = sessionId;
    if (row?.agentId) {
      chat.yeaftSessionAgentById = { ...chat.yeaftSessionAgentById, [row.id]: row.agentId };
    }
    if (!row) chat.syncActiveYeaftHistoryLoad?.();
  }
}

function readSavedSessionKey() {
  const { agentId, sessionId } = readLastViewedYeaftSession();
  return storeKeyFor(agentId, sessionId);
}

function forgetSavedSessionKey(key) {
  if (readSavedSessionKey() !== key) return;
  try { localStorage.removeItem(LAST_VIEWED_YEAFT_SESSION_KEY); } catch {}
}

function reconcileRetiredBareActiveSession(state) {
  const sessionId = state._retiredBareActiveSessionId;
  if (!sessionId) return false;
  if (state.suppressAutoSelectDepth > 0 || state.keepEmptySelection) {
    state._deferredFallbackReconcile = true;
    return true;
  }
  if (state.inventoryIdentityMode === 'legacy-bare') {
    const row = state.sessions[sessionId];
    if (!row || row.agentId) {
      // An anonymous empty bootstrap can mean that every Agent is offline;
      // it isn't proof that an old bare identity was deleted.
      if (state.sessionOrder.length === 0) {
        activateInventorySession(state, null);
        return true;
      }
      state._retiredBareActiveSessionId = null;
      forgetSavedSessionKey(sessionId);
      return false;
    }
    activateInventorySession(state, sessionId);
  } else {
    const candidates = state.sessionOrder.filter(key => {
      const row = state.sessions[key];
      return row?.agentId && row.id === sessionId;
    });
    activateInventorySession(state, candidates.length === 1 ? candidates[0] : null);
  }
  // Until the user chooses an exact row, a later Agent slice can still make
  // the old bare identity ambiguous. Do not write a guessed owner to storage.
  return true;
}

function reconcileInventorySelection(state, { suppressFallback = false } = {}) {
  const suppress = Boolean(suppressFallback || state.suppressAutoSelectDepth > 0);
  const openingKey = state._explicitPendingSessionKey;
  if (openingKey) {
    // The operator explicitly opened a catalog route before the Agent's live
    // row arrived. A delayed or incomplete inventory must not close it.
    if (state.sessions[openingKey]) {
      state._explicitPendingSessionKey = null;
      state._deferredFallbackReconcile = false;
      activateInventorySession(state, openingKey);
    }
    return;
  }
  // The dialog owns first-session navigation once it starts a native
  // create or restore. Inventory remains current, including after dismissal.
  if (state.keepEmptySelection && !state.activeSession) return;
  if (!suppress && !state._preferredExactSessionIdentity && !state._retiredBareActiveSessionId && !state.activeSession) {
    const saved = readLastViewedYeaftSession();
    if (saved.agentId && saved.sessionId) {
      state._preferredExactSessionIdentity = storeKeyFor(saved.agentId, saved.sessionId);
      state._preferredIdentityIsSavedFallback = true;
    } else if (saved.sessionId) {
      state._retiredBareActiveSessionId = saved.sessionId;
    }
  }
  const preferredKey = state._preferredExactSessionIdentity;
  if (preferredKey) {
    if (suppress && state._preferredIdentityIsSavedFallback) {
      state._deferredFallbackReconcile = true;
      return;
    }
    const row = state.sessions[preferredKey];
    // An absent row may belong to a temporarily offline Agent. Don't select
    // a different Session (including one with the same id) while waiting.
    if (row) {
      state._preferredExactSessionIdentity = null;
      state._preferredIdentityIsSavedFallback = false;
      state._deferredFallbackReconcile = false;
      activateInventorySession(state, preferredKey);
    } else if (!suppress) {
      activateInventorySession(state, null);
    }
  } else if (suppress) {
    if (!state.activeSession) state._deferredFallbackReconcile = true;
  } else if (!reconcileRetiredBareActiveSession(state)) {
    const first = state.sessionList[0];
    state._deferredFallbackReconcile = false;
    activateInventorySession(state, state.activeSession ? state.activeSessionKey
      : (first ? findSessionKey(state, first.id, first.agentId) || null : null));
  }
}

function normalizeOrderList(ids) {
  const out = [];
  const seen = new Set();
  for (const rawId of Array.isArray(ids) ? ids : []) {
    const id = typeof rawId === 'string' ? rawId : String(rawId || '');
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function applyManualOrder(ids, orderedIds) {
  const current = normalizeOrderList(ids);
  const currentSet = new Set(current);
  const ordered = normalizeOrderList(orderedIds).filter(id => currentSet.has(id));
  const orderedSet = new Set(ordered);
  return [...ordered, ...current.filter(id => !orderedSet.has(id))];
}

export const __test__ = {
  MANUAL_SESSION_ORDER_KEY,
  MANUAL_SESSION_ORDER_ALL_KEY,
  normalizeOrderList,
  applyManualOrder,
  sessionOrderKey,
};

const { defineStore } = Pinia;

/**
 * Yeaft session pin state may arrive from two server paths:
 * - live agent snapshot decoration: `pinned`
 * - server DB hydration rows: `isPinned` (legacy mapped DB field)
 * Accept both so a reload cannot silently drop persisted pins.
 */
function isPinnedRow(s, fallback = false) {
  if (!s || typeof s !== 'object') return !!fallback;
  if (Object.prototype.hasOwnProperty.call(s, 'pinned')) return s.pinned === true;
  if (Object.prototype.hasOwnProperty.call(s, 'isPinned')) return s.isPinned === true;
  return !!fallback;
}

function isRunningRow(s) {
  if (!s || typeof s !== 'object') return false;
  return s.running === true || s.active === true || s.isActive === true || s.isRunning === true;
}

/**
 * Resolve the shared chat store iff Pinia is wired up. Returns null in
 * test/SSR environments that don't bootstrap window.Pinia, so every
 * call site can degrade to a no-op without a try/catch of its own.
 *
 * The chat store owns `pinnedSessions` + the `pinned-sessions`
 * localStorage cache; this store treats it as read/write through the
 * `applyServerPinSnapshot` action it exposes.
 */
function _getChatStoreSafe() {
  try {
    if (typeof window !== 'undefined'
        && window.Pinia
        && typeof window.Pinia.useChatStore === 'function') {
      return window.Pinia.useChatStore();
    }
  } catch (_) { /* no-pinia env (tests / SSR) */ }
  return null;
}

export const useSessionsStore = defineStore('sessions', {
  state: () => ({
    /** @type {Record<string, object>} */
    sessions: {},       // keyed by agentId + session id when agentId is known
    /** @type {string[]} */
    sessionOrder: [],   // render order (matches snapshot order)
    /** @type {string|null} */
    activeSessionId: null,
    /** @type {string|null} */
    activeSessionKey: null,
    /** @type {'empty'|'legacy-bare'|'agent-scoped'} */
    inventoryIdentityMode: 'empty',
    _retiredBareActiveSessionId: null,
    _preferredExactSessionIdentity: null,
    _preferredIdentityIsSavedFallback: false,
    _explicitPendingSessionKey: null,
    lastSnapshotAt: 0,
    authoritativeSnapshotAgents: {},
    confirmedDeletedSessionKeys: {},
    suppressAutoSelectDepth: 0,
    keepEmptySelection: false,
    _deferredFallbackReconcile: false,
    /**
     * Most recent CRUD result for the UI to surface as toast/modal error.
     * Shape: { op, ok, error?:{code,sessionId,message}, at }
     */
    lastCrudResult: null,
    /** Pending request ids keyed by client-side requestId → op name. */
    pending: {},
  }),

  getters: {
    sessionList(state) {
      const all = state.sessionOrder.map(id => state.sessions[id]).filter(Boolean);
      // Selection is a pure UI pointer. It must not change list order.
      // Global pinned sessions are grouped first; manual sortOrder wins inside
      // each group, then activity time is used for rows without manual order.
      const chat = _getChatStoreSafe();
      const pinnedIds = (chat && Array.isArray(chat.pinnedSessions))
        ? new Set(chat.pinnedSessions)
        : new Set();
      for (const s of all) {
        if (s && s.id && s.pinned) pinnedIds.add(s.id);
      }
      const pinned = [];
      const unpinned = [];
      for (const s of all) {
        // Consult the row metadata too. This keeps pinned-first sorting
        // correct immediately after server hydration, before chatStore's
        // shared `pinnedSessions` cache has been reconciled.
        if (s.pinned || (!s.agentId && pinnedIds.has(s.id))) pinned.push(s);
        else unpinned.push(s);
      }
      const sortRows = (rows) => [...rows].sort((a, b) => {
        const aManual = Number.isFinite(a?.sortOrder) ? a.sortOrder : Number.MAX_SAFE_INTEGER;
        const bManual = Number.isFinite(b?.sortOrder) ? b.sortOrder : Number.MAX_SAFE_INTEGER;
        if (aManual !== bManual) return aManual - bManual;
        return compareSessionsByActivity(a, b);
      });
      const orderedRows = [...sortRows(pinned), ...sortRows(unpinned)];
      const globalOrder = readManualGlobalSessionOrder();
      if (globalOrder.length === 0) return orderedRows;
      const globalIndex = new Map(globalOrder.map((key, index) => [key, index]));
      return orderedRows.sort((a, b) => {
        const aIndex = globalIndex.has(sessionKeyFromRow(a)) ? globalIndex.get(sessionKeyFromRow(a)) : Number.MAX_SAFE_INTEGER;
        const bIndex = globalIndex.has(sessionKeyFromRow(b)) ? globalIndex.get(sessionKeyFromRow(b)) : Number.MAX_SAFE_INTEGER;
        if (aIndex !== bIndex) return aIndex - bIndex;
        return 0;
      });
    },
    sessionCount(state) {
      return state.sessionOrder.length;
    },
    sessionById: (state) => (id, agentId = null) => {
      const key = findSessionKey(state, id, agentId);
      return key ? (state.sessions[key] || null) : null;
    },
    isConfirmedDeletedSession: (state) => (agentId, sessionId) => (
      !!agentId && !!sessionId && state.confirmedDeletedSessionKeys[storeKeyFor(agentId, sessionId)] === true
    ),
    activeSession(state) {
      return state.activeSessionKey ? (state.sessions[state.activeSessionKey] || null) : null;
    },
    waitingForLastViewedSession(state) {
      return !state.activeSession && !!(state._preferredExactSessionIdentity || state._retiredBareActiveSessionId);
    },
    hasLoadedSnapshot(state) {
      return state.lastSnapshotAt > 0;
    },
    isEmpty(state) {
      return state.sessionOrder.length === 0;
    },
    /**
     * True iff the active session has no roster members — the UI uses this to
     * drive the "invite VP" modal on the `no_default_vp` path.
     */
    activeNeedsInvite(state) {
      const s = state.activeSessionKey ? state.sessions[state.activeSessionKey] : null;
      if (!s) return false;
      return !s.defaultVpId && (!Array.isArray(s.roster) || s.roster.length === 0);
    },
  },

  actions: {
    /**
     * Replace the slice of sessions owned by `agentId` from a
     * `group_list_updated` / `session_list_updated` snapshot. Sessions
     * from other agents are kept untouched, so the unified sidebar can
     * aggregate sessions across all online agents.
     *
     * When `agentId` is missing (older agent that hasn't been upgraded
     * to stamp it), falls back to the legacy whole-store replacement
     * for back-compat.
     */
    applySnapshot(sessions, agentId = null, options = {}) {
      const { authoritative, deferActivation } = options;
      const suppressAutoSelect = Boolean(options?.suppressAutoSelect || this.suppressAutoSelectDepth > 0);
      const arr = Array.isArray(sessions) ? sessions : [];
      if (!agentId) {
        // Legacy path — single-agent stores only. Once this inventory has
        // observed an Agent-scoped source, never downgrade it merely because
        // the current scoped snapshot is empty or all stamped rows were deleted.
        if (this.inventoryIdentityMode === 'agent-scoped') return;
        const hasStampedRow = Object.values(this.sessions).some(s => s && s.agentId);
        if (hasStampedRow) {
          this.inventoryIdentityMode = 'agent-scoped';
          return;
        }
        const nextMap = {};
        const nextOrder = [];
        for (const s of arr) {
          if (!s || !s.id) continue;
          const key = storeKeyFor(null, s.id);
          nextMap[key] = this._normalize(s, null, isPinnedRow(this.sessions[key]));
          nextOrder.push(key);
        }
        this.sessions = nextMap;
        this.sessionOrder = nextOrder;
        this.inventoryIdentityMode = 'legacy-bare';
      } else {
        // Per-agent replacement: drop only rows owned by this agent,
        // then merge in the new ones, preserving snapshot order.
        enterAgentScopedInventory(this, suppressAutoSelect);
        const nextMap = { ...this.sessions };
        const incomingKeys = new Set();
        for (const s of arr) {
          if (!s || !s.id) continue;
          const key = storeKeyFor(agentId, s.id);
          incomingKeys.add(key);
          nextMap[key] = this._normalize(s, agentId, isPinnedRow(this.sessions[key]));
        }
        // Remove this agent's previously-known sessions that aren't in
        // the new snapshot (handles delete / archive).
        for (const id of this.sessionOrder) {
          const prev = this.sessions[id];
          if (prev && prev.agentId === agentId && !incomingKeys.has(id)) {
            delete nextMap[id];
          }
        }
        // fix-yeaft-session-list-and-menu: stable order across cross-agent
        // snapshots. Previously this branch was:
        //   const otherAgents = <ids belonging to other agents>;
        //   const thisAgent   = <every id this snapshot carries>;
        //   sessionOrder = [...otherAgents, ...thisAgent];
        // which physically moved the current agent's entire row block to
        // the end of the list whenever any agent pushed a snapshot. The
        // user-visible bug: switching agents (or just receiving a roster
        // delta echo) would shuffle the sidebar so the user's mental map
        // of "where is session X" no longer matched what they saw.
        //
        // New rule: positional identity is per-id, not per-agent. Any
        // id that was already in sessionOrder keeps its slot. Only ids
        // that are genuinely new (never seen before, in this snapshot
        // for the first time) get appended at the end, in the order
        // they arrive in the snapshot.
        const preserved = this.sessionOrder.filter(id => nextMap[id]);
        const preservedSet = new Set(preserved);
        const appended = [];
        for (const s of arr) {
          if (!s || !s.id) continue;
          const key = storeKeyFor(agentId, s.id);
          if (nextMap[key] && !preservedSet.has(key)) {
            appended.push(key);
          }
        }
        this.sessions = nextMap;
        let nextOrder = [...preserved, ...appended];
        const globalManualOrder = readManualGlobalSessionOrder();
        if (globalManualOrder.length > 0) {
          const nextIdsByKey = new Map(nextOrder
            .map(id => [sessionKeyFromRow(nextMap[id]), id])
            .filter(([key]) => key));
          const orderedIds = globalManualOrder.map(key => nextIdsByKey.get(key)).filter(Boolean);
          const orderedSet = new Set(orderedIds);
          nextOrder = [...orderedIds, ...nextOrder.filter(id => !orderedSet.has(id))];
          const globalIndex = new Map(globalManualOrder.map((key, index) => [key, index]));
          for (const id of nextOrder) {
            const key = sessionKeyFromRow(nextMap[id]);
            if (key && globalIndex.has(key)) {
              nextMap[id] = { ...nextMap[id], sortOrder: globalIndex.get(key) };
            }
          }
        }
        // Cross-agent drag order is authoritative when present. The old
        // per-agent cache is kept only for single-agent back-compat; applying
        // it after global order would rewrite row sortOrder during routine
        // snapshots and make YeaftSidebar snap back to the old per-agent order.
        if (agentId && globalManualOrder.length === 0) {
          const manualByAgent = readManualSessionOrder();
          const manualOrder = normalizeOrderList(manualByAgent[agentId]);
          if (manualOrder.length > 0) {
            const manualKeys = manualOrder.map(id => storeKeyFor(agentId, id));
            const manualSet = new Set(manualKeys);
            const nextForAgent = applyManualOrder(
              nextOrder.filter(id => nextMap[id]?.agentId === agentId),
              manualKeys,
            );
            const oldHasAgentSlots = this.sessionOrder.some(id => nextMap[id]?.agentId === agentId);
            let manualCursor = 0;
            if (oldHasAgentSlots) {
              nextOrder = this.sessionOrder
                .filter(id => nextMap[id])
                .map((id) => (nextMap[id]?.agentId === agentId ? nextForAgent[manualCursor++] : id))
                .concat(nextForAgent.slice(manualCursor));
            } else {
              nextOrder = nextOrder.map((id) => (nextMap[id]?.agentId === agentId ? nextForAgent[manualCursor++] : id));
            }
            const manualIndex = new Map(manualKeys.map((id, index) => [id, index]));
            for (const id of nextForAgent) {
              if (nextMap[id] && manualSet.has(id)) {
                nextMap[id] = { ...nextMap[id], sortOrder: manualIndex.get(id) };
              }
            }
          }
        }
        this.sessionOrder = nextOrder;
        if (authoritative === true && Array.isArray(sessions)) {
          this.authoritativeSnapshotAgents[agentId] = true;
          for (const key of incomingKeys) delete this.confirmedDeletedSessionKeys[key];
        } else {
          delete this.authoritativeSnapshotAgents[agentId];
        }
      }
      this.lastSnapshotAt = Date.now();
      const chat = _getChatStoreSafe();
      if (chat && agentId) {
        const nextSessionAgents = { ...(chat.yeaftSessionAgentById || {}) };
        for (const s of arr) {
          if (s && s.id && !nextSessionAgents[s.id]) nextSessionAgents[s.id] = agentId;
        }
        chat.yeaftSessionAgentById = nextSessionAgents;
      }
      // fix-yeaft-session-list-and-menu: mirror server-decorated pin
      // state from this snapshot into chatStore.pinnedSessions so the
      // shared pinnedSessions array is the single source of truth for
      // both chat and yeaft sort logic. Scoped per-agent: ids belonging
      // to a *different* agent are left alone (their owning agent's
      // snapshot will reconcile them on its own pass), so concurrent
      // pin state across agents stays correct.
      //
      // `pinnedSessions` + its localStorage cache are *chat-store-owned* —
      // we delegate to `chat.applyServerPinSnapshot` so this store does
      // NOT become a second writer of that state.
      //
      // NOTE: This relies on `this.sessions` already being the
      // post-snapshot map (committed above by the per-agent / legacy
      // branch). The ownership predicate consults `this.sessions[id]`
      // to ask "is this pinned id one of *this agent's* rows?".
      if (chat && typeof chat.applyServerPinSnapshot === 'function') {
        const pinnedInSnapshot = new Set();
        for (const s of arr) {
          if (!s || !s.id) continue;
          const key = storeKeyFor(agentId, s.id);
          const row = this.sessions[key];
          if (row && row.pinned) pinnedInSnapshot.add(s.id);
        }
        const isOwnedByAgent = (id) => {
          const key = findSessionKey(this, id, agentId);
          const row = key ? this.sessions[key] : null;
          // Unknown id (chat session or not in this store) → foreign.
          if (!row) return false;
          // Different agent's row → foreign, leave alone.
          return row.agentId === agentId;
        };
        chat.applyServerPinSnapshot(agentId, pinnedInSnapshot, isOwnedByAgent);
      }
      if (!deferActivation) reconcileInventorySelection(this, { suppressFallback: suppressAutoSelect });
    },

    /** Apply a `group_roster_changed` delta (in-place merge). */
    applyRosterChange(payload, envelopeAgentId = null) {
      if (!payload) return;
      const sessionId = payload.sessionId || payload.groupId;
      if (!sessionId) return;
      const agentId = envelopeAgentId || payload.agentId || null;
      if (agentId) enterAgentScopedInventory(this);
      else if (this.inventoryIdentityMode !== 'legacy-bare') return;
      const key = findSessionKey(this, sessionId, agentId) || storeKeyFor(agentId, sessionId);
      const prev = this.sessions[key];
      if (!prev) {
        const stub = this._normalize({
          id: sessionId,
          name: payload.name || sessionId,
          roster: Array.isArray(payload.roster) ? payload.roster : [],
          defaultVpId: payload.defaultVpId || null,
        }, agentId);
        this.sessions[key] = stub;
        this.sessionOrder.push(key);
        reconcileRetiredBareActiveSession(this);
        return;
      }
      this.sessions[key] = {
        ...prev,
        name: payload.name || prev.name,
        roster: Array.isArray(payload.roster) ? payload.roster.slice() : prev.roster,
        defaultVpId: Object.hasOwn(payload, 'defaultVpId') ? payload.defaultVpId : prev.defaultVpId,
        announcement: typeof payload.announcement === 'string' ? payload.announcement : prev.announcement,
      };
      reconcileRetiredBareActiveSession(this);
    },

    /** Record a `group_crud_result` for UI feedback. */
    applyCrudResult(result, agentId = null, snapshotOptions = {}) {
      if (!result) return;
      this.lastCrudResult = { ...result, at: Date.now() };
      if (result.requestId && this.pending[result.requestId]) {
        delete this.pending[result.requestId];
      }
      const session = result.session || result.group || null;
      const mutationAgentId = agentId || result.agentId || session?.agentId || null;
      if (result.ok && result.op === 'list' && Array.isArray(result.sessions)) {
        this.applySnapshot(result.sessions, mutationAgentId, snapshotOptions);
      }
      if (result.ok && (result.op === 'create' || result.op === 'copy' || result.op === 'merge' || result.op === 'restore') && session && session.id) {
        this.applySnapshotUpsert(session, mutationAgentId);
      }
      if (result.ok && ['rename', 'update', 'update_task', 'run_task'].includes(result.op) && session && session.id) {
        // Task ACKs may come from an older Agent which omitted config.json.
        // Preserve the exact Agent-scoped Session's model/effort in that case.
        const taskAck = result.op === 'update_task' || result.op === 'run_task';
        const key = taskAck ? findSessionKey(this, session.id, mutationAgentId) : '';
        const row = taskAck && !Object.hasOwn(session, 'config')
          ? { ...session, config: this.sessions[key]?.config || {} } : session;
        this.applySnapshotUpsert(row, mutationAgentId);
      }
      const opSessionId = result.sessionId || result.groupId;
      const allowOwnerlessMutation = this.inventoryIdentityMode === 'legacy-bare';
      const opKey = opSessionId && (mutationAgentId || allowOwnerlessMutation)
        ? findSessionKey(this, opSessionId, mutationAgentId)
        : '';
      if (result.ok && (result.op === 'archive' || result.op === 'delete') && opSessionId
          && (mutationAgentId || allowOwnerlessMutation)) {
        const key = opKey || storeKeyFor(mutationAgentId, opSessionId);
        if (mutationAgentId) this.confirmedDeletedSessionKeys[storeKeyFor(mutationAgentId, opSessionId)] = true;
        const wasActive = this.activeSessionKey === key || this._explicitPendingSessionKey === key;
        if (this._explicitPendingSessionKey === key) this._explicitPendingSessionKey = null;
        const wasPreferred = this._preferredExactSessionIdentity === key;
        if (wasPreferred) this._preferredExactSessionIdentity = null;
        const bareMatch = this._retiredBareActiveSessionId === opSessionId;
        if (bareMatch && (wasActive || (allowOwnerlessMutation && !mutationAgentId))) {
          this._retiredBareActiveSessionId = null;
          forgetSavedSessionKey(opSessionId);
        }
        forgetSavedSessionKey(key);
        delete this.sessions[key];
        this.sessionOrder = this.sessionOrder.filter(id => id !== key);
        if (wasActive || wasPreferred || bareMatch) {
          reconcileInventorySelection(this);
        }
      }
      if (result.ok && result.op === 'update_config' && opSessionId) {
        const prev = opKey ? this.sessions[opKey] : null;
        if (prev) {
          this.sessions[opKey] = {
            ...prev,
            sceneId: result.config?.sceneId || null,
            config: result.config && typeof result.config === 'object' ? { ...result.config } : {},
          };
        }
      }
    },

    /** Insert or merge a single session record. */
    applySnapshotUpsert(session, agentId = null) {
      if (!session || !session.id) return '';
      const effectiveAgentId = agentId || session.agentId || null;
      const suppressAutoSelect = this.suppressAutoSelectDepth > 0;
      if (effectiveAgentId) enterAgentScopedInventory(this, suppressAutoSelect);
      else if (this.inventoryIdentityMode !== 'legacy-bare') return '';
      const key = findSessionKey(this, session.id, effectiveAgentId) || storeKeyFor(effectiveAgentId, session.id);
      delete this.confirmedDeletedSessionKeys[key];
      const existed = !!this.sessions[key];
      const prev = this.sessions[key] || {};
      this.sessions[key] = {
        ...prev,
        ...this._normalize(session, effectiveAgentId, isPinnedRow(prev)),
      };
      if (!existed) this.sessionOrder.push(key);
      if (key === this._explicitPendingSessionKey || key === this._preferredExactSessionIdentity) {
        reconcileInventorySelection(this, { suppressFallback: suppressAutoSelect });
      } else if (!suppressAutoSelect) {
        reconcileRetiredBareActiveSession(this);
      }
      return key;
    },

    beginSuppressAutoSelect() {
      this.suppressAutoSelectDepth += 1;
    },

    endSuppressAutoSelect() {
      this.suppressAutoSelectDepth = Math.max(0, this.suppressAutoSelectDepth - 1);
      if (this.suppressAutoSelectDepth > 0) return;
      const hadDeferred = this._deferredFallbackReconcile;
      this._deferredFallbackReconcile = false;
      if (hadDeferred || !this.activeSession || this._explicitPendingSessionKey
          || this._preferredExactSessionIdentity || this._retiredBareActiveSessionId) {
        reconcileInventorySelection(this);
      }
    },

    setActive(sessionId, agentId = null) {
      const key = findSessionKey(this, sessionId, agentId);
      if (sessionId && key && this.sessions[key]) {
        this.activeSessionId = sessionId;
        this.activeSessionKey = key;
        this._deferredFallbackReconcile = false;
      } else {
        this.activeSessionId = null;
        this.activeSessionKey = null;
      }
    },

    reorderSessionsForAgent(agentId, orderedIds) {
      if (!agentId) return [];
      const idsForAgent = this.sessionOrder.filter(id => this.sessions[id]?.agentId === agentId);
      const nextForAgent = applyManualOrder(idsForAgent, orderedIds.map(id => storeKeyFor(agentId, id)));
      if (nextForAgent.length === 0) return [];
      const nextByAgent = new Map(nextForAgent.map((id, index) => [id, index]));
      let cursor = 0;
      this.sessionOrder = this.sessionOrder.map((id) => (
        this.sessions[id]?.agentId === agentId ? nextForAgent[cursor++] : id
      ));
      for (const id of nextForAgent) {
        this.sessions[id] = { ...this.sessions[id], sortOrder: nextByAgent.get(id) };
      }
      const manualByAgent = readManualSessionOrder();
      const nextSessionIds = nextForAgent.map(id => this.sessions[id]?.id).filter(Boolean);
      manualByAgent[agentId] = nextSessionIds;
      writeManualSessionOrder(manualByAgent);
      return nextSessionIds;
    },

    reorderSessionsGlobally(orderedKeys) {
      const currentKeys = this.sessionOrder
        .map(id => sessionKeyFromRow(this.sessions[id]))
        .filter(Boolean);
      const nextKeys = applyManualOrder(currentKeys, orderedKeys);
      if (nextKeys.length === 0) return [];
      const idByKey = new Map(this.sessionOrder
        .map(id => [sessionKeyFromRow(this.sessions[id]), id])
        .filter(([key]) => key));
      const nextIds = nextKeys.map(key => idByKey.get(key)).filter(Boolean);
      const nextIdSet = new Set(nextIds);
      this.sessionOrder = [...nextIds, ...this.sessionOrder.filter(id => !nextIdSet.has(id))];
      const keyIndex = new Map(nextKeys.map((key, index) => [key, index]));
      for (const id of this.sessionOrder) {
        const key = sessionKeyFromRow(this.sessions[id]);
        if (key && keyIndex.has(key)) {
          this.sessions[id] = { ...this.sessions[id], sortOrder: keyIndex.get(key) };
        }
      }
      writeManualGlobalSessionOrder(nextKeys);
      return nextKeys.map((key) => {
        const id = idByKey.get(key);
        const row = id ? this.sessions[id] : null;
        return row ? { agentId: row.agentId, sessionId: row.id } : null;
      }).filter(Boolean);
    },

    /**
     * Apply the server-confirmed pin state for one Yeaft session row.
     * The chat store still owns the cross-provider `pinnedSessions` cache;
     * this metadata is the session-list source needed for DB hydration,
     * snapshot reconciliation, and stable pinned-first movement.
     */
    applyPinState(sessionId, pinned, agentId = null) {
      if (!agentId && this.inventoryIdentityMode !== 'legacy-bare') return;
      const key = findSessionKey(this, sessionId, agentId);
      if (!sessionId || !key || !this.sessions[key]) return;
      this.sessions[key] = {
        ...this.sessions[key],
        pinned: !!pinned,
      };
    },

    /** Register a request-id so components can await ok/error. */
    markPending(requestId, op) {
      if (!requestId) return;
      this.pending[requestId] = op;
    },

    clearLastResult() {
      this.lastCrudResult = null;
    },

    resetInventory({ preserveDeletionReceipts = false } = {}) {
      this.sessions = {};
      this.sessionOrder = [];
      this.activeSessionId = null;
      this.activeSessionKey = null;
      this.inventoryIdentityMode = 'empty';
      this._retiredBareActiveSessionId = null;
      this._preferredExactSessionIdentity = null;
      this._preferredIdentityIsSavedFallback = false;
      this._explicitPendingSessionKey = null;
      this.lastSnapshotAt = 0;
      this.authoritativeSnapshotAgents = {};
      if (!preserveDeletionReceipts) this.confirmedDeletedSessionKeys = {};
    },

    rememberSessionSelection(sessionId, agentId, activeKey) {
      const key = activeKey || (agentId && storeKeyFor(agentId, sessionId));
      if (!key) return;
      this.keepEmptySelection = false;
      this._preferredExactSessionIdentity = null;
      this._preferredIdentityIsSavedFallback = false;
      this._retiredBareActiveSessionId = null;
      this._explicitPendingSessionKey = activeKey ? null : key;
      try { localStorage.setItem(LAST_VIEWED_YEAFT_SESSION_KEY, key); } catch {}
    },

    preferredInventoryIdentity() {
      if (this._explicitPendingSessionKey) {
        return { ...parseYeaftSessionIdentity(this._explicitPendingSessionKey), fromSavedFallback: false };
      }
      if (this._preferredExactSessionIdentity) {
        return {
          ...parseYeaftSessionIdentity(this._preferredExactSessionIdentity),
          fromSavedFallback: Boolean(this._preferredIdentityIsSavedFallback),
        };
      }
      if (this._retiredBareActiveSessionId) {
        return { agentId: null, sessionId: this._retiredBareActiveSessionId, fromSavedFallback: false };
      }
      const active = this.activeSession;
      if (active) return { agentId: active.agentId, sessionId: active.id, fromSavedFallback: false };
      return { ...readLastViewedYeaftSession(), fromSavedFallback: true };
    },

    beginInventoryCommit(preferredSessionId = null, preferredAgentId = null, { fromSavedFallback = false } = {}) {
      const openingKey = this._explicitPendingSessionKey;
      // Replaying the Server's shadow inventory cannot invalidate an Agent deletion receipt.
      this.resetInventory({ preserveDeletionReceipts: true });
      this._explicitPendingSessionKey = openingKey;
      if (!openingKey && preferredSessionId) {
        if (preferredAgentId) {
          this._preferredExactSessionIdentity = storeKeyFor(preferredAgentId, preferredSessionId);
          this._preferredIdentityIsSavedFallback = Boolean(fromSavedFallback);
        } else {
          this._retiredBareActiveSessionId = preferredSessionId;
        }
      }
    },

    _normalize(s, agentId = null, fallbackPinned = false) {
      return {
        id: s.id,
        name: s.name || s.id,
        roster: Array.isArray(s.roster) ? s.roster.slice() : [],
        defaultVpId: s.defaultVpId || null,
        announcement: typeof s.announcement === 'string' ? s.announcement : '',
        sceneId: s.config?.sceneId || null,
        config: s.config && typeof s.config === 'object' ? { ...s.config } : {},
        task: s.task && typeof s.task === 'object' ? JSON.parse(JSON.stringify(s.task)) : null,
        workDir: typeof s.workDir === 'string' ? s.workDir : '',
        createdAt: s.createdAt || null,
        updatedAt: s.updatedAt || null,
        lastMessageAt: s.lastMessageAt || null,
        running: isRunningRow(s),
        active: isRunningRow(s),
        runningVpCount: Number.isFinite(Number(s.runningVpCount)) ? Number(s.runningVpCount) : 0,
        latestActivityAt: s.latestActivityAt || s.lastActivityAt || s.lastMessageAt || null,
        // Cross-agent unified sidebar: each row stamped with the
        // owning agent so the UI can render the agent badge + route
        // CRUD ops to the right agent. May be null on the legacy
        // single-agent path.
        agentId: agentId || s.agentId || null,
        // fix-yeaft-session-list-and-menu: pin state arrives via the
        // server-decorated snapshot (server/handlers/agent-output.js
        // stamps `pinned:true` from the yeaft_sessions DB row). Mirror
        // it onto the normalized row so applySnapshot can sync into
        // chatStore.pinnedSessions in one pass.
        pinned: isPinnedRow(s, fallbackPinned),
        sortOrder: Number.isFinite(s.sortOrder) ? s.sortOrder : null,
      };
    },
  },
});
