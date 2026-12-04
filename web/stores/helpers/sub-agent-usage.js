import { isRetiredYeaftConversation } from './yeaft-conversation-generation.js';

const fields = ['subAgentInputTokens', 'subAgentOutputTokens'];
const known = value => Number.isSafeInteger(value) && value >= 0;

/** Wire updates are cumulative. A replay or an older history snapshot must not
 * add tokens again, overwrite a known value with absence, or roll it back. */
export function mergeSubAgentUsage(...sources) {
  const usage = {};
  for (const key of fields) {
    for (const row of sources) {
      if (known(row?.[key])) usage[key] = Math.max(usage[key] ?? 0, row[key]);
    }
  }
  return usage;
}

export function addReportedTokens(...values) {
  const reported = values.filter(known);
  const total = reported.reduce((sum, value) => sum + value, 0);
  return reported.length && known(total) ? total : undefined;
}

export function applySubAgentUsage(store, msg) {
  const { agentId, conversationId, event } = msg;
  const scope = ['sessionId', 'vpId', 'turnId', 'threadId'];
  if (!agentId || !conversationId || store.yeaftConversationIdsByAgent?.[agentId] !== conversationId
      || isRetiredYeaftConversation(store, agentId, conversationId)
      || !scope.every(key => typeof event[key] === 'string' && event[key] && msg[key] === event[key])) return;
  const usage = mergeSubAgentUsage(event);
  if (!Object.keys(usage).length) return;
  const matches = row => row?.agentId === agentId && row.sessionId === event.sessionId
    && row.turnId === event.turnId && (row.speakerVpId || row.vpId) === event.vpId
    && (row.threadId || 'main') === event.threadId;
  const update = row => {
    const next = mergeSubAgentUsage(row, usage);
    return fields.some(key => row[key] !== next[key]) ? { ...row, ...next } : row;
  };
  const debug = store.yeaftDebugTurnsById?.[event.turnId];
  if (matches(debug)) {
    const next = update(debug);
    if (next !== debug) store.yeaftDebugTurnsById = { ...store.yeaftDebugTurnsById, [event.turnId]: next };
  }
  const rows = store.messagesMap?.[conversationId];
  if (!rows?.length) return;
  let changed = false;
  const nextRows = rows.map(row => {
    if (row?.type !== 'assistant' || !matches(row)) return row;
    const next = update(row);
    changed ||= next !== row;
    return next;
  });
  if (changed) store.messagesMap[conversationId] = nextRows;
}
