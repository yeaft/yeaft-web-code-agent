const LIMIT = 5;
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

/** One owner per page lifetime; route restore and binding persistence are independent. */
export function createSessionNavigationHistory() {
  let entries = [];
  let cursor = -1;
  let following = false;

  return {
    record(route, getOrigin) {
      if (following || !(route = cleanRoute(route)) || sameSessionRoute(entries[cursor], route)) return;
      // Seed only at the first successful user selection, never during bootstrap.
      if (cursor === -1) {
        const from = cleanRoute(getOrigin?.());
        if (from && !sameSessionRoute(from, route)) {
          entries = [from];
          cursor = 0;
        }
      }
      entries = [...entries.slice(0, cursor + 1), route].slice(-LIMIT);
      cursor = entries.length - 1;
    },
    move(step, open) {
      if (following || (step !== -1 && step !== 1)) return false;
      following = true;
      try {
        for (let i = cursor + step; i >= 0 && i < entries.length; i += step) {
          if (!open(entries[i])) continue;
          cursor = i;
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
  if (!byOwner.has(owner)) byOwner.set(owner, createSessionNavigationHistory());
  return byOwner.get(owner);
}
