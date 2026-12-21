// VirtualTranscript already bounds DOM work. Keep every resident message turn
// visible so Session switches do not hide history that the user already loaded;
// memory retention remains bounded independently by yeaft-history-cache.js.
const DEFAULT_VISIBLE_TURNS = Number.POSITIVE_INFINITY;
const LOAD_STEP_TURNS = 20;

function isNonEmptyUserMessage(msg) {
  return msg?.type === 'user' && typeof msg.content === 'string' && msg.content.trim();
}

function isAssistantMessage(msg) {
  return msg?.type === 'assistant'
    || msg?.type === 'thinking'
    || msg?.type === 'tool_use'
    || msg?.type === 'tool-use'
    || msg?.type === 'tool_result'
    || msg?.type === 'tool-result';
}

function shouldSplitAssistantTurn(current, msg) {
  if (!current || current.kind !== 'assistant') return true;
  const currentTurnId = current.turnId || current.lastTurnId || '';
  const nextTurnId = msg?.turnId || '';
  if (currentTurnId && nextTurnId && currentTurnId !== nextTurnId) return true;

  const currentSpeaker = current.speakerVpId || '';
  const nextSpeaker = msg?.speakerVpId || msg?.vpId || '';
  if (currentSpeaker && nextSpeaker && currentSpeaker !== nextSpeaker) return true;

  return false;
}

export function buildYeaftMessageTurnSpans(messages = []) {
  const spans = [];
  let current = null;

  const finish = (end) => {
    if (!current) return;
    spans.push({ start: current.start, end, kind: current.kind });
    current = null;
  };

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg) continue;

    if (isNonEmptyUserMessage(msg) || msg.type === 'system' || msg.type === 'error') {
      finish(i);
      current = { start: i, kind: msg.type };
      continue;
    }

    if (!isAssistantMessage(msg)) {
      if (!current) current = { start: i, kind: 'other' };
      continue;
    }

    if (!current || (current.kind === 'assistant' && shouldSplitAssistantTurn(current, msg))) {
      finish(i);
      current = {
        start: i,
        kind: 'assistant',
        turnId: msg.turnId || '',
        speakerVpId: msg.speakerVpId || msg.vpId || '',
      };
    }
    current.lastTurnId = msg.turnId || current.lastTurnId || '';
    current.speakerVpId = current.speakerVpId || msg.speakerVpId || msg.vpId || '';
  }

  finish(messages.length);
  return spans;
}

export function sliceYeaftMessagesByRecentTurns(messages = [], visibleTurns = DEFAULT_VISIBLE_TURNS) {
  const safeTurns = Math.max(1, Number.isFinite(visibleTurns) ? Math.floor(visibleTurns) : DEFAULT_VISIBLE_TURNS);
  const spans = buildYeaftMessageTurnSpans(messages);
  if (spans.length <= safeTurns) return messages;
  const firstVisible = spans[spans.length - safeTurns];
  return messages.slice(firstVisible.start);
}

function messageMatchesSession(msg, sessionId) {
  // Hover prefetch remains cache-only. A click-promoted random-access window is
  // part of the same ordered resident transcript as the recent tail; replacing
  // the whole projection with that detached slice makes its bottom look like the
  // latest message and breaks virtual offsets when returning from search.
  if (!msg || msg._historyWindowPrefetched === true) return false;
  if (!sessionId) return true;
  return (msg.sessionId ?? msg.groupId) === sessionId;
}

export function sliceScopedYeaftMessagesByRecentTurns(
  messages = [],
  sessionId = null,
  visibleTurns = DEFAULT_VISIBLE_TURNS,
  _focusWindowKey = null,
) {
  const safeTurns = Math.max(1, Number.isFinite(visibleTurns) ? Math.floor(visibleTurns) : DEFAULT_VISIBLE_TURNS);
  // Resident history is normally unbounded at the projection layer. Keep
  // ownership/prefetch filtering, but don't regroup every row on each switch.
  if (safeTurns === Infinity) return messages.filter(msg => messageMatchesSession(msg, sessionId));
  const scoped = [];
  const spans = [];
  let current = null;

  const finish = (end) => {
    if (!current) return;
    spans.push({ start: current.start, end, kind: current.kind });
    current = null;
  };

  for (const msg of messages) {
    if (!messageMatchesSession(msg, sessionId)) continue;
    const i = scoped.length;
    scoped.push(msg);

    if (isNonEmptyUserMessage(msg) || msg.type === 'system' || msg.type === 'error') {
      finish(i);
      current = { start: i, kind: msg.type };
      continue;
    }

    if (!isAssistantMessage(msg)) {
      if (!current) current = { start: i, kind: 'other' };
      continue;
    }

    if (!current || (current.kind === 'assistant' && shouldSplitAssistantTurn(current, msg))) {
      finish(i);
      current = {
        start: i,
        kind: 'assistant',
        turnId: msg.turnId || '',
        speakerVpId: msg.speakerVpId || msg.vpId || '',
      };
    }
    current.lastTurnId = msg.turnId || current.lastTurnId || '';
    current.speakerVpId = current.speakerVpId || msg.speakerVpId || msg.vpId || '';
  }

  finish(scoped.length);
  if (spans.length <= safeTurns) return scoped;
  const firstVisible = spans[spans.length - safeTurns];
  return scoped.slice(firstVisible.start);
}

export function countYeaftMessageTurns(messages = []) {
  return buildYeaftMessageTurnSpans(messages).length;
}

export function hasHiddenYeaftMessageTurns(messages = [], visibleTurns = DEFAULT_VISIBLE_TURNS) {
  return countYeaftMessageTurns(messages) > Math.max(1, visibleTurns || DEFAULT_VISIBLE_TURNS);
}

export function hasHiddenScopedYeaftMessageTurns(messages = [], sessionId = null, visibleTurns = DEFAULT_VISIBLE_TURNS) {
  const safeTurns = Math.max(1, visibleTurns || DEFAULT_VISIBLE_TURNS);
  if (safeTurns === Infinity) return false;
  let count = 0;
  let current = null;
  const finish = () => {
    if (!current) return false;
    current = null;
    count += 1;
    return count > safeTurns;
  };

  for (const msg of messages) {
    if (!messageMatchesSession(msg, sessionId)) continue;

    if (isNonEmptyUserMessage(msg) || msg.type === 'system' || msg.type === 'error') {
      if (finish()) return true;
      current = { kind: msg.type };
      continue;
    }

    if (!isAssistantMessage(msg)) {
      if (!current) current = { kind: 'other' };
      continue;
    }

    if (!current || (current.kind === 'assistant' && shouldSplitAssistantTurn(current, msg))) {
      if (finish()) return true;
      current = {
        kind: 'assistant',
        turnId: msg.turnId || '',
        speakerVpId: msg.speakerVpId || msg.vpId || '',
      };
    }
    current.lastTurnId = msg.turnId || current.lastTurnId || '';
    current.speakerVpId = current.speakerVpId || msg.speakerVpId || msg.vpId || '';
  }

  finish();
  return count > safeTurns;
}

export function getDefaultYeaftVisibleTurns() {
  return DEFAULT_VISIBLE_TURNS;
}

export function getYeaftWindowLoadStepTurns() {
  return LOAD_STEP_TURNS;
}
