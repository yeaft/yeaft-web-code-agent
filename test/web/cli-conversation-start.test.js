import { afterEach, expect, it, vi } from 'vitest';
import { createConversation, resumeConversation } from '../../web/stores/helpers/conversation.js';
import { autoRestoreConversation, clearSessionLoading, finishCliConversationStartSuccess, handleCliConversationStartRejection, invalidateCliConversationStartNavigation, setSessionLoading } from '../../web/stores/helpers/session.js';
import { alertDialog } from '../../web/utils/dialog.js';

vi.mock('../../web/utils/dialog.js', () => ({ alertDialog: vi.fn() }));
vi.mock('../../web/stores/auth.js', () => ({ useAuthStore: vi.fn() }));

const store = () => ({
  currentAgent: 'agent', currentConversation: 'unrelated',
  conversations: [{ id: 'existing', agentId: 'agent', claudeSessionId: 'cli' }], messagesMap: {},
  sendWsMessage: vi.fn(() => true), _pendingPaneId: 'pane', _pendingSessionTitle: 'Title',
});
const rejection = ({ type, ...command }) => ({ ...command, operation: type, code: 'agent_busy' });

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.clearAllMocks();
});

it.each([
  ['create', s => createConversation(s)],
  ['history resume', s => resumeConversation(s, 'new-cli')],
  ['existing resume', s => resumeConversation(s, 'cli'), 'existing'],
  ['auto restore', s => autoRestoreConversation(s, 'existing'), 'existing'],
])('handles a matching %s refusal only once', (_label, start, existingId) => {
  vi.useFakeTimers();
  const s = store();
  start(s);
  const [command] = s.sendWsMessage.mock.calls[0];
  expect(s.sessionLoading).toBe(true);
  expect(command.conversationId).toEqual(existingId ?? expect.any(String));
  expect(command.requestId).toEqual(expect.any(String));
  for (const mismatch of [{ requestId: 'stale' }, { agentId: 'other' }, { operation: 'other' }, { conversationId: 'other' }]) {
    handleCliConversationStartRejection(s, { ...rejection(command), ...mismatch });
    expect(s.sessionLoading).toBe(true);
  }
  expect(alertDialog).not.toHaveBeenCalled();
  handleCliConversationStartRejection(s, rejection(command));
  handleCliConversationStartRejection(s, rejection(command));
  expect(alertDialog).toHaveBeenCalledExactlyOnceWith('chat.session.upgradeBusy');
  expect(s.sessionLoading).toBe(false);
  expect(s.currentConversation).toBe('unrelated');
  expect(s._pendingPaneId).toBe(null);
});

it('does not clear another request or a subsequent history load', () => {
  vi.useFakeTimers();
  const s = store();
  resumeConversation(s, 'cli');
  resumeConversation(s, 'cli');
  const [[old], [latest]] = s.sendWsMessage.mock.calls;
  handleCliConversationStartRejection(s, rejection(old));
  finishCliConversationStartSuccess(s, { ...latest, requestId: undefined, requestCorrelated: true }, latest.type);
  expect(s.sessionLoading).toBe(true);
  expect(alertDialog).not.toHaveBeenCalled();
  setSessionLoading(s, true, 'Other history');
  handleCliConversationStartRejection(s, rejection(latest));
  expect(s.sessionLoadingText).toBe('Other history');
  expect(alertDialog).toHaveBeenCalledOnce();
  clearSessionLoading(s);
});

it('clears loading for the successful Classic response without request correlation', () => {
  vi.useFakeTimers();
  const s = store();
  createConversation(s);
  const [{ agentId, conversationId, type }] = s.sendWsMessage.mock.lastCall;
  finishCliConversationStartSuccess(s, { agentId, conversationId }, type);
  expect(s.sessionLoading).toBe(false);
  expect(alertDialog).not.toHaveBeenCalled();
});


it('takes late and cross-tab CLI start receipts as inventory only after explicit navigation', () => {
  vi.useFakeTimers();
  const s = store();
  createConversation(s);
  const [command] = s.sendWsMessage.mock.lastCall;
  invalidateCliConversationStartNavigation(s);
  expect(s.sessionLoading).toBe(false);
  expect(finishCliConversationStartSuccess(s, { ...command, requestCorrelated: true }, command.type)).toBe(false);
  resumeConversation(s, 'cli');
  const [resumed] = s.sendWsMessage.mock.lastCall;
  expect(finishCliConversationStartSuccess(s, { ...resumed, requestId: undefined, requestCorrelated: true }, resumed.type)).toBe(false);
  expect(s.sessionLoading).toBe(true);
  expect(finishCliConversationStartSuccess(s, { ...resumed, requestCorrelated: true }, resumed.type)).toBe(true);
  expect(s.sessionLoading).toBe(false);
});
