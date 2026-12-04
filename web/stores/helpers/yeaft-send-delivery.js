// A successful WebSocket.send only hands bytes to the browser. Until the Agent
// accepts the input (or history contains it), keep the optimistic message
// visible and track its delivery state without auto-replaying on reconnect.
// Explicit user retries reuse the exact original clientMessageId and payload.
const DELIVERY_CONFIRM_TIMEOUT_MS = 30_000;
const RETRY_PAYLOAD_LIMIT = 256;
const pendingByStore = new WeakMap();
const retryPayloadByStore = new WeakMap();
const keyOf = ({ agentId, sessionId, clientMessageId }) => JSON.stringify([agentId, sessionId, clientMessageId]);

function candidateInputs(store, agentId, sessionId, { includeRejected = false } = {}) {
  const conversationId = store.yeaftConversationIdsByAgent?.[agentId] || store.yeaftConversationId;
  return (store.messagesMap?.[conversationId] || []).filter(row => row?.type === 'user'
    && row.agentId === agentId && row.sessionId === sessionId && row.clientMessageId
    && (row.messageId || row.id) === row.clientMessageId
    && (row.deliveryState === 'pending'
      || row.deliveryState === 'unconfirmed'
      || (includeRejected && row.deliveryState === 'rejected')));
}

function findInput(store, { agentId, sessionId, clientMessageId }, opts = {}) {
  if (!agentId || !sessionId || !clientMessageId) return null;
  return candidateInputs(store, agentId, sessionId, opts).findLast(row => row.clientMessageId === clientMessageId);
}

function payloadsFor(store) {
  let map = retryPayloadByStore.get(store);
  if (!map) retryPayloadByStore.set(store, map = new Map());
  return map;
}

export function confirmSessionSendsFromTurns(store, agentId, sessionId, turns) {
  // Classification alone creates a root with no executions. Require actual
  // intake; do not infer acceptance from the Session's overall running state.
  const accepted = new Set(turns.filter(turn => turn.executions.some(execution => execution.turnId))
    .map(turn => turn.userMessageId));
  if (!accepted.size) return;
  for (const row of candidateInputs(store, agentId, sessionId, { includeRejected: true })) {
    if (accepted.has(row.clientMessageId)) settleSessionSend(store, row, 'accepted', row);
  }
}

export function trackSessionSend(store, identity, payload = null) {
  let pending = pendingByStore.get(store);
  if (!pending) pendingByStore.set(store, pending = new Map());
  const key = keyOf(identity);
  clearTimeout(pending.get(key)?.timer);
  const timer = setTimeout(() => settleSessionSend(store, identity, 'unconfirmed'), DELIVERY_CONFIRM_TIMEOUT_MS);
  pending.set(key, { identity, timer });
  if (payload && typeof payload === 'object') {
    const payloads = payloadsFor(store);
    payloads.delete(key);
    payloads.set(key, payload);
    if (payloads.size > RETRY_PAYLOAD_LIMIT) payloads.delete(payloads.keys().next().value);
  }
}

export function getRetryableSessionSendPayload(store, identity) {
  if (!store || !identity?.agentId || !identity?.sessionId || !identity?.clientMessageId) return null;
  return retryPayloadByStore.get(store)?.get(keyOf(identity)) || null;
}

export function canRetrySessionSend(store, message) {
  if (!store || !message || message.type !== 'user') return false;
  if (message.deliveryState !== 'unconfirmed' && message.deliveryState !== 'rejected') return false;
  if (!message.agentId || !message.sessionId || !message.clientMessageId) return false;
  if ((message.messageId || message.id) !== message.clientMessageId) return false;
  return !!getRetryableSessionSendPayload(store, message);
}

export function settleSessionSend(store, identity, state, row = findInput(store, identity, { includeRejected: state === 'accepted' })) {
  const pending = pendingByStore.get(store);
  const key = keyOf(identity);
  clearTimeout(pending?.get(key)?.timer);
  pending?.delete(key);
  if (state === 'accepted') retryPayloadByStore.get(store)?.delete(key);
  if (!row || (row.deliveryState !== 'pending' && row.deliveryState !== 'unconfirmed'
      && !(state === 'accepted' && row.deliveryState === 'rejected'))) return;
  if (state === 'accepted') {
    delete row.deliveryState;
    if (row.status === 'rejected') delete row.status;
    delete row.error;
  }
  else row.deliveryState = state;
  if (state === 'unconfirmed' || state === 'accepted') {
    const { sessionId, agentId, clientMessageId } = identity;
    store.recordYeaftSessionPreview?.(sessionId, agentId, { releasePending: true, rootId: clientMessageId });
    store.clearYeaftSessionProcessingIfIdle?.(sessionId, { agentId });
  }
}

export function interruptSessionSends(store, { clearPayloads = false } = {}) {
  for (const { identity } of pendingByStore.get(store)?.values() || []) {
    settleSessionSend(store, identity, 'unconfirmed');
  }
  if (clearPayloads) {
    retryPayloadByStore.get(store)?.clear();
  }
}

export function findRetryableSessionSendRow(store, identity) {
  return findInput(store, identity, { includeRejected: true });
}
