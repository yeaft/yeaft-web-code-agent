export const AGENT_RENAME_TIMEOUT_MS = 15000;

const pendingByStore = new WeakMap();

export function validateAgentName(value) {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  return name.length >= 1 && name.length <= 64 && /^[\p{L}\p{N}][\p{L}\p{N}\p{M} ._-]*$/u.test(name)
    ? name : null;
}

export function supportsAgentRename(agent) {
  return Array.isArray(agent?.capabilities) && agent.capabilities.includes('agent_rename');
}

export function renameAgent(store, agentId, value) {
  const fail = error => Promise.resolve({ success: false, error });
  const name = validateAgentName(value);
  if (name === null) return fail('INVALID_NAME');
  const agent = store.agents.find(agent => agent.id === agentId);
  if (!agent?.online) return fail('OFFLINE');
  if (!supportsAgentRename(agent)) return fail('UNSUPPORTED');
  if (!store.authenticated || store.wsVerifying) return fail('DISCONNECTED');

  let pending = pendingByStore.get(store);
  if (!pending) pendingByStore.set(store, pending = new Map());
  if (pending.has(agentId)) return fail('PENDING');
  const requestId = `rename-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const socket = store.ws;
  return new Promise(resolve => {
    const settle = result => {
      clearTimeout(timer);
      pending.delete(agentId);
      resolve(result);
    };
    const timer = setTimeout(() => settle({ success: false, error: 'TIMEOUT' }), AGENT_RENAME_TIMEOUT_MS);
    pending.set(agentId, { requestId, socket, settle });
    if (!store.sendWsMessage({ type: 'rename_agent', agentId, name, requestId })) {
      settle({ success: false, error: 'DISCONNECTED' });
    }
  });
}

export function handleAgentRenameResult(store, msg) {
  const pending = pendingByStore.get(store)?.get(msg.agentId);
  if (!pending || pending.requestId !== msg.requestId || pending.socket !== store.ws || !store.authenticated) return;
  // The ordered agent_list stream owns display names. An ACK (including a late
  // success from a timed-out request) must not overwrite a newer inventory.
  pending.settle(msg.success === true
    ? { success: true }
    : { success: false, error: typeof msg.error === 'string' ? msg.error : msg.error?.code });
}

export function interruptAgentRenames(store, nextOnlineAgentIds) {
  for (const [agentId, pending] of pendingByStore.get(store) || []) {
    if (!nextOnlineAgentIds?.has(agentId)) {
      pending.settle({ success: false, error: nextOnlineAgentIds ? 'OFFLINE' : 'DISCONNECTED' });
    }
  }
}
