const CACHE_LIMIT = 16;
const TIMEOUT_MS = 10_000;

function settle(store, agentId, payload) {
  const entry = store.yeaftToolStatsByAgent.get(agentId);
  clearTimeout(entry?.pending?.timer);
  store.yeaftToolStatsByAgent.set(agentId, { data: payload, pending: null });
}

export function fetchYeaftToolStats(store, agentId) {
  if (typeof agentId !== 'string' || !agentId || !store.authenticated) return;
  const entries = store.yeaftToolStatsByAgent;
  const previous = entries.get(agentId);
  if (previous?.pending) return;
  if (entries.size >= CACHE_LIMIT && !previous) {
    const idle = [...entries].find(([, entry]) => !entry.pending);
    if (!idle) return;
    entries.delete(idle[0]);
  }
  const requestId = `toolstats_${crypto.randomUUID()}`;
  const timedOut = () => {
    if (entries.get(agentId)?.pending?.requestId !== requestId) return;
    settle(store, agentId, {
      ...(previous?.data || { snapshot: {}, registered: [], unused: [] }),
      error: null,
      notice: 'Tool stats are unavailable right now. Try again after the agent reconnects.',
    });
  };
  entries.delete(agentId);
  entries.set(agentId, { data: previous?.data || null, pending: { requestId, timer: setTimeout(timedOut, TIMEOUT_MS) } });
  if (!store.sendWsMessage({ type: 'yeaft_fetch_tool_stats', agentId, requestId })) timedOut();
}

export function acceptYeaftToolStats(store, msg) {
  if (!store.authenticated) return;
  let { agentId, requestId } = msg;
  if (agentId == null) {
    // Legacy Servers broadcast an anonymous projection. Even a singleton
    // roster is not proof by itself: another Agent's registration broadcast
    // can arrive late. Only accept an intact echo from the requested Agent.
    if (store._yeaftToolStatsTaggedServer || requestId != null || !store._hasHandledAgentList
        || store.agents.length !== 1 || !store.agents[0]?.online) return;
    const echo = Array.isArray(msg.registered) ? msg.registered.at(-1)?.toolStatsCorrelation : null;
    if (!echo?.agentId || echo.agentId !== store._yeaftToolStatsOnlySeenAgent || echo.agentId !== store.agents[0].id) return;
    ({ agentId, requestId } = echo);
  }

  if (typeof agentId !== 'string' || typeof requestId !== 'string') return;
  const pending = store.yeaftToolStatsByAgent.get(agentId)?.pending;
  if (!pending || requestId !== pending.requestId) return;
  if (msg.agentId != null) store._yeaftToolStatsTaggedServer = true;
  settle(store, agentId, {
    snapshot: msg.snapshot && typeof msg.snapshot === 'object' && !Array.isArray(msg.snapshot) ? msg.snapshot : {},
    registered: Array.isArray(msg.registered) ? msg.registered.filter(name => typeof name === 'string') : [],
    unused: Array.isArray(msg.unused) ? msg.unused : [],
    error: typeof msg.error === 'string' ? msg.error : null,
    notice: typeof msg.notice === 'string' ? msg.notice : null,
    fetchedAt: Date.now(),
  });
}

export function updateYeaftToolStatsAgents(store, agents) {
  // This is deliberately sticky across reconnects: seeing A, then only B,
  // never makes a late, untagged A broadcast safe to attribute to B.
  for (const { id } of agents.filter(agent => agent?.id)) {
    const seen = store._yeaftToolStatsOnlySeenAgent;
    if (seen === null) store._yeaftToolStatsOnlySeenAgent = id;
    else if (seen !== id) store._yeaftToolStatsOnlySeenAgent = false;
  }
  const online = new Set(agents.filter(agent => agent?.online).map(agent => agent.id));
  for (const [id, entry] of store.yeaftToolStatsByAgent || []) {
    if (online.has(id)) continue;
    clearTimeout(entry.pending?.timer);
    store.yeaftToolStatsByAgent.delete(id);
  }
}

export function resetYeaftToolStats(store) {
  for (const entry of store.yeaftToolStatsByAgent?.values() || []) clearTimeout(entry.pending?.timer);
  store.yeaftToolStatsByAgent?.clear();
  store._yeaftToolStatsTaggedServer = false;
}
