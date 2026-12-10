import { randomUUID } from 'node:crypto';
import { isClientSessionValid } from '../auth/client-session.js';
import { agents, webClients } from '../context.js';
import { resolveAgentAccessError, sendToAgent, sendToWebClient } from '../ws-utils.js';

const REQUEST = 'yeaft_fetch_tool_stats';
const RESULT = 'yeaft_tool_stats';
const REQUEST_TTL_MS = 10_000;
const MAX_PENDING_PER_AGENT = 32;
const byConnection = new WeakMap();

export async function requestToolStats(clientId, client, msg) {
  if (!isClientSessionValid(client)) return;
  // Only older browsers omit the request id; they still get the same result shape.
  const requestId = msg.requestId ?? null;
  if (requestId !== null && (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(requestId))) return;
  const target = msg.agentId ?? client.currentAgent;
  const agentId = typeof target === 'string' && target ? target : null;
  const reply = { type: RESULT, agentId, requestId };
  const unavailable = notice => sendToWebClient(client, { ...reply, snapshot: {}, registered: [], unused: [], notice });
  if (!agentId || resolveAgentAccessError(agentId, client.userId, client.role)) {
    await unavailable(agentId ? 'Agent is not available.' : 'No agent selected.');
    return;
  }

  const agent = agents.get(agentId);
  const ws = agent.ws;
  let state = byConnection.get(ws);
  if (!state) {
    state = { legacy: null, requests: new Map() };
    byConnection.set(ws, state);
  }
  const now = Date.now();
  const modern = agent.capabilities?.includes('tool_stats_request_correlation');
  for (const [id, req] of state.requests) {
    if (req.expiresAt <= now || !webClients.has(id)) state.requests.delete(id);
  }
  // An old Agent returns no correlation at all. Never reuse its single slot
  // after a timeout until that reply drains (or its socket is replaced).
  if (state.legacy || (!modern && state.requests.size) || (modern && !state.requests.has(clientId) && state.requests.size >= MAX_PENDING_PER_AGENT)) {
    await unavailable('The Agent is still processing a tool stats request. Try again shortly.');
    return;
  }
  const pending = { clientId, userId: client.userId, requestId, relayId: randomUUID(), expiresAt: now + REQUEST_TTL_MS };
  if (modern) state.requests.set(clientId, pending);
  else state.legacy = pending;
  const isPending = () => modern ? state.requests.get(clientId) === pending : state.legacy === pending;
  try {
    if (await sendToAgent(agent, { type: REQUEST, requestId: pending.relayId, _requestClientId: clientId }, {
      shouldSend: () => isPending() && pending.expiresAt > Date.now() && agents.get(agentId) === agent
        && webClients.get(clientId) === client && client.userId === pending.userId && isClientSessionValid(client)
        && !resolveAgentAccessError(agentId, client.userId, client.role),
    })) return;
  } catch (error) {
    console.warn('[Server] Tool stats request could not be sent:', error.code || error.name);
  }
  if (!isPending()) return;
  if (modern) state.requests.delete(clientId);
  else state.legacy = null;
  await unavailable('Agent is not available.');
}

export async function relayToolStats(agentId, agent, msg) {
  if (agents.get(agentId) !== agent) return;
  const ws = agent.ws;
  const state = byConnection.get(ws);
  if (!state) return;
  const hasClientId = msg._requestClientId != null;
  const hasRequestId = msg.requestId != null;
  const pending = (hasClientId && state.requests.get(msg._requestClientId)) || state.legacy;
  if (!pending || (hasClientId && msg._requestClientId !== pending.clientId)
      || (hasRequestId && msg.requestId !== pending.relayId)
      || (pending !== state.legacy && !(hasClientId && hasRequestId))) return;
  if (pending === state.legacy) state.legacy = null;
  else state.requests.delete(pending.clientId);
  if (pending.expiresAt <= Date.now()) return;

  const client = webClients.get(pending.clientId);
  const shouldSend = c => webClients.get(pending.clientId) === c && c.userId === pending.userId
    && agents.get(agentId) === agent && agent.ws === ws && isClientSessionValid(c)
    && !resolveAgentAccessError(agentId, c.userId, c.role);
  if (!client || !shouldSend(client)) return;
  await sendToWebClient(client, {
    type: RESULT, agentId, requestId: pending.requestId,
    snapshot: msg.snapshot && typeof msg.snapshot === 'object' && !Array.isArray(msg.snapshot) ? msg.snapshot : {},
    registered: Array.isArray(msg.registered) ? msg.registered.filter(name => typeof name === 'string') : [],
    unused: Array.isArray(msg.unused) ? msg.unused : [],
    ...(typeof msg.error === 'string' ? { error: msg.error } : {}),
  }, { shouldSend });
}
