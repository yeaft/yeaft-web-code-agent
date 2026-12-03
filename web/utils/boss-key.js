const PROVIDERS = new Set(['yeaft', 'claude-code', 'copilot']);
const MAX_TARGETS = 256;
const BOSS_KEY_ACTIVITY_MS = 5 * 24 * 60 * 60_000;

/** An Agent needs recent message evidence; reconnects, creations and metadata edits aren't messages. */
export function recentBossKeyAgents(sessions, now = Date.now()) {
  const active = new Set();
  for (const session of sessions) {
    const at = session?.lastMessageAt;
    if (!session?.hidden && session?.catalogKey && session.routeRef?.agentId
        && Number.isSafeInteger(at) && at >= now - BOSS_KEY_ACTIVITY_MS && at <= now + 5 * 60_000) {
      active.add(session.routeRef.agentId);
    }
  }
  return active;
}
const validId = value => typeof value === 'string' && value.trim() !== '' && value.length <= 512;

/** A browser-local priority list. The first valid target per Agent wins. */
export function normalizeBossKeyTargets(value) {
  const targets = [];
  const seen = new Set();
  for (const route of Array.isArray(value) ? value.slice(0, MAX_TARGETS) : []) {
    const { agentId, sessionId, runtimeProvider } = route || {};
    if (!validId(agentId) || !validId(sessionId) || !PROVIDERS.has(runtimeProvider) || seen.has(agentId)) continue;
    seen.add(agentId);
    targets.push({ runtimeProvider, agentId, sessionId });
  }
  return targets;
}

export function sameBossKeyRoute(left, right) {
  return !!left && !!right && left.agentId === right.agentId && left.sessionId === right.sessionId
    && left.runtimeProvider === right.runtimeProvider;
}

/** Use only the current authenticated sidebar inventory, never raw history or bare IDs. */
export function availableBossKeySessions(targets, store) {
  if (!targets?.length || store.sidebarSessionCatalogLoading !== false || !store.authenticated
    || !store._hasHandledAgentList || store.connectionState !== 'connected') return [];
  const onlineAgents = new Set(store.agents.filter(agent => agent.online === true).map(agent => agent.id));
  const rowsByAgent = new Map(targets.map(route => [route.agentId, route]));
  const matches = new Map();
  for (const row of store.sidebarSessionCatalog) {
    const route = row?.routeRef;
    if (route && row.catalogKey && !row.hidden && row.availability === 'online' && onlineAgents.has(route?.agentId)
      && sameBossKeyRoute(route, rowsByAgent.get(route.agentId))) matches.set(route.agentId, row);
  }
  return targets.map(route => matches.get(route.agentId)).filter(Boolean);
}

/** Per-tab miss stays covered across reloads, isolated by signed-in user. */
export function bossKeyCoverStorage(ownerId, covered, getStorage = () => globalThis.sessionStorage) {
  if (!ownerId) return false;
  try {
    const storage = getStorage();
    const key = 'yeaft:boss-key-cover:' + encodeURIComponent(ownerId);
    if (covered === undefined) return storage.getItem(key) === '1';
    if (covered) storage.setItem(key, '1');
    else storage.removeItem(key);
  } catch { /* blocked storage; the mounted tab still stays covered */ }
  return covered === true;
}
