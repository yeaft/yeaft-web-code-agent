const LIMIT = 5;
const STORAGE_PREFIX = 'yeaft:session-navigation:v1:';
const PROVIDERS = new Set(['yeaft', 'claude-code', 'copilot']);
const validId = value => typeof value === 'string' && value.trim() !== '' && value.length <= 512;
const histories = new WeakMap();

export function sameSessionRoute(left, right) {
  return !!left && !!right && left.runtimeProvider === right.runtimeProvider
    && left.agentId === right.agentId && left.sessionId === right.sessionId;
}

function cleanRoute(route) {
  const { runtimeProvider, agentId, sessionId } = route || {};
  return PROVIDERS.has(runtimeProvider) && validId(agentId) && validId(sessionId)
    ? { runtimeProvider, agentId, sessionId } : null;
}

/** Resolve against fresh, visible inventory, not storage or a bare Session ID. */
export function availableSessionHistoryRows(store) {
  if (!store.authenticated || !store._hasHandledAgentList || store.connectionState !== 'connected'
    || store.sidebarSessionCatalogLoading !== false) return [];
  const agentIds = new Set(store.agents.filter(agent => agent.online === true).map(agent => agent.id));
  return store.sidebarSessionCatalog.filter(row => row?.catalogKey && !row.hidden
    && row.availability === 'online' && agentIds.has(row.routeRef?.agentId));
}

/** One owner per instance. Persistence is optional; the live tab works with storage blocked. */
export function createSessionNavigationHistory(owner, getStorage = () => globalThis.sessionStorage) {
  const key = STORAGE_PREFIX + encodeURIComponent(owner);
  let entries = [];
  let cursor = -1;
  let following = false;
  try {
    const saved = JSON.parse(getStorage()?.getItem(key) || 'null');
    if (Array.isArray(saved?.entries) && saved.entries.length <= LIMIT && Number.isInteger(saved.cursor)
      && saved.cursor >= 0 && saved.cursor < saved.entries.length) {
      const restored = saved.entries.map(cleanRoute);
      if (restored.every(Boolean)) {
        entries = restored;
        cursor = saved.cursor;
      }
    }
  } catch { /* malformed or blocked storage */ }

  function persist() {
    try { getStorage()?.setItem(key, JSON.stringify({ entries, cursor })); } catch { /* in-memory fallback */ }
  }

  return {
    record(route) {
      if (following || !(route = cleanRoute(route)) || sameSessionRoute(entries[cursor], route)) return;
      entries = [...entries.slice(0, cursor + 1), route].slice(-LIMIT);
      cursor = entries.length - 1;
      persist();
    },
    move(step, open) {
      if (following || (step !== -1 && step !== 1)) return false;
      following = true;
      try {
        for (let i = cursor + step; i >= 0 && i < entries.length; i += step) {
          if (!open(entries[i])) continue;
          cursor = i;
          persist();
          return true;
        }
        return false;
      } finally {
        following = false;
      }
    },
  };
}

export function sessionNavigationHistory(store, owner) {
  if (!owner) return null;
  let byOwner = histories.get(store);
  if (!byOwner) histories.set(store, byOwner = new Map());
  if (!byOwner.has(owner)) byOwner.set(owner, createSessionNavigationHistory(owner));
  return byOwner.get(owner);
}
