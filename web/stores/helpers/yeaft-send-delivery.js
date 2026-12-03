// A successful WebSocket.send only hands bytes to the browser. Until the Agent
// accepts the input (or history contains it), keep the optimistic message
// visible but distinguish it from a delivered message. Never replay a send:
// absence from a bounded history page is not proof of non-delivery.
const DELIVERY_CONFIRM_TIMEOUT_MS = 30_000;
const pendingByStore = new WeakMap();
const keyOf = ({ agentId, sessionId, clientMessageId }) => JSON.stringify([agentId, sessionId, clientMessageId]);

function candidateInputs(store, agentId, sessionId) {
  const conversationId = store.yeaftConversationIdsByAgent?.[agentId] || store.yeaftConversationId;
  return (store.messagesMap?.[conversationId] || []).filter(row => row?.type === 'user'
    && row.agentId === agentId && row.sessionId === sessionId && row.clientMessageId
    && (row.messageId || row.id) === row.clientMessageId
    && (row.deliveryState === 'pending' || row.deliveryState === 'unconfirmed'));
}

function findInput(store, { agentId, sessionId, clientMessageId }) {
  if (!agentId || !sessionId || !clientMessageId) return null;
  return candidateInputs(store, agentId, sessionId).findLast(row => row.clientMessageId === clientMessageId);
}

export function confirmSessionSendsFromTurns(store, agentId, sessionId, turns) {
  // Classification alone creates a root with no executions. Require actual
  // intake; do not infer acceptance from the Session's overall running state.
  const accepted = new Set(turns.filter(turn => turn.executions.some(execution => execution.turnId))
    .map(turn => turn.userMessageId));
  if (!accepted.size) return;
  for (const row of candidateInputs(store, agentId, sessionId)) {
    if (accepted.has(row.clientMessageId)) settleSessionSend(store, row, 'accepted', row);
  }
}

export function trackSessionSend(store, identity) {
  let pending = pendingByStore.get(store);
  if (!pending) pendingByStore.set(store, pending = new Map());
  const key = keyOf(identity);
  const timer = setTimeout(() => settleSessionSend(store, identity, 'unconfirmed'), DELIVERY_CONFIRM_TIMEOUT_MS);
  pending.set(key, { identity, timer });
}

export function settleSessionSend(store, identity, state, row = findInput(store, identity)) {
  const pending = pendingByStore.get(store);
  const key = keyOf(identity);
  clearTimeout(pending?.get(key)?.timer);
  pending?.delete(key);
  if (!row || (row.deliveryState !== 'pending' && row.deliveryState !== 'unconfirmed')) return;
  if (state === 'accepted') delete row.deliveryState;
  else row.deliveryState = state;
  if (state === 'unconfirmed' || state === 'accepted') {
    const { sessionId, agentId, clientMessageId } = identity;
    store.recordYeaftSessionPreview?.(sessionId, agentId, { releasePending: true, rootId: clientMessageId });
    store.clearYeaftSessionProcessingIfIdle?.(sessionId, { agentId });
  }
}

export function interruptSessionSends(store) {
  for (const { identity } of pendingByStore.get(store)?.values() || []) {
    settleSessionSend(store, identity, 'unconfirmed');
  }
}
