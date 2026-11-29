import { afterEach, expect, it, vi } from 'vitest';
import { agents, pendingAgentSettingsRequests, registerAgentSettingsRequest, webClients } from '../../server/context.js';
import { handleAgentConversation } from '../../server/handlers/agent-conversation.js';
import { forwardCliConversationStart } from '../../server/handlers/cli-conversation-start.js';
import { forwardToAgent, sendToAgent, notifyConversationUpdate, sendToWebClient, verifyAgentOwnership } from '../../server/ws-utils.js';

vi.mock('../../server/database.js', () => ({
  sessionDb: { get: vi.fn(), exists: vi.fn(() => false), create: vi.fn(), setActive: vi.fn() },
  messageDb: { getCount: vi.fn(() => 0) },
  sessionUiMetadataDb: {}, userStatsDb: {},
}));
vi.mock('../../server/ws-utils.js', () => ({
  forwardToAgent: vi.fn(async () => true),
  sendToAgent: vi.fn(async () => true),
  verifyAgentOwnership: vi.fn(() => true),
  sendToWebClient: vi.fn(),
  notifyConversationUpdate: vi.fn(),
  broadcastAgentList: vi.fn(),
  forwardToClients: vi.fn(),
}));

const client = { authenticated: true, userId: 'owner' };
const setup = (capabilities = ['conversation_start_correlation']) => {
  const agent = { ownerId: client.userId, conversations: new Map(), capabilities };
  agents.set('agent', agent);
  webClients.set('origin', client);
  webClients.set('sibling', { ...client });
  webClients.set('other', { ...client, userId: 'other' });
  return agent;
};

afterEach(() => {
  agents.clear();
  webClients.clear();
  pendingAgentSettingsRequests.clear();
  vi.clearAllMocks();
});

it.each(['create_conversation', 'resume_conversation'])('routes %s rejection before the conversation exists, once, only to the requesting tab', async operation => {
  const agent = setup();
  await forwardCliConversationStart('origin', client, 'agent', 'browser-id', { type: operation, conversationId: 'fresh' });
  const [, command, { shouldSend }] = sendToAgent.mock.lastCall;
  expect(shouldSend()).toBe(true);
  expect(command.requestId).not.toBe('browser-id');
  expect(agent.conversations.size).toBe(0);
  const rejection = { type: 'conversation_start_rejected', operation, requestId: command.requestId, conversationId: 'fresh', code: 'agent_busy' };
  await handleAgentConversation('other-agent', agent, rejection);
  await handleAgentConversation('agent', { ...agent }, rejection);
  await handleAgentConversation('agent', agent, { ...rejection, conversationId: 'wrong' });
  await handleAgentConversation('agent', agent, { ...rejection, operation: 'upgrade' });
  expect(sendToWebClient).not.toHaveBeenCalled();
  expect(await handleAgentConversation('agent', agent, rejection)).toBe(true);
  await handleAgentConversation('agent', agent, rejection);
  expect(sendToWebClient).toHaveBeenCalledExactlyOnceWith(client, {
    type: 'conversation_start_rejected', agentId: 'agent', operation, requestId: 'browser-id', conversationId: 'fresh', code: 'agent_busy',
  });
  expect(agent.conversations.size).toBe(0);
});

it('does not deliver after Agent access is lost', async () => {
  const agent = setup();
  await forwardCliConversationStart('origin', client, 'agent', 'browser-id', { type: 'create_conversation', conversationId: 'fresh' });
  verifyAgentOwnership.mockReturnValueOnce(false);
  await handleAgentConversation('agent', agent, { type: 'conversation_start_rejected', operation: 'create_conversation',
    requestId: sendToAgent.mock.lastCall[1].requestId, conversationId: 'fresh', code: 'agent_busy' });
  expect(sendToWebClient).not.toHaveBeenCalled();
});

it.each([
  ['create_conversation', 'conversation_created', true],
  ['resume_conversation', 'conversation_resumed', true],
  ['create_conversation', 'conversation_created', false],
  ['resume_conversation', 'conversation_resumed', false],
])('preserves %s success via %s (correlation: %s)', async (operation, type, correlated) => {
  const agent = setup(correlated ? undefined : []);
  const command = { type: operation, conversationId: 'fresh', workDir: '/work' };
  await forwardCliConversationStart('origin', client, 'agent', 'browser-id', command);
  const [, forwarded] = (correlated ? sendToAgent : forwardToAgent).mock.lastCall;
  if (!correlated) expect(forwarded).toEqual(command);
  await handleAgentConversation('agent', agent, { ...forwarded, type });
  expect(notifyConversationUpdate).toHaveBeenCalledExactlyOnceWith('agent', expect.objectContaining({ type, conversationId: 'fresh', userId: 'owner' }),
    correlated ? expect.objectContaining({ clientId: 'origin', details: expect.objectContaining({ browserRequestId: 'browser-id' }) }) : null);
  expect(notifyConversationUpdate.mock.lastCall[1]).not.toHaveProperty('requestId');
  expect(agent.conversations.get('fresh')).toMatchObject({ userId: 'owner', workDir: '/work' });
  expect(pendingAgentSettingsRequests.size).toBe(0);
  expect(sendToWebClient).not.toHaveBeenCalled();
});


it('relays one terminal failure after a guarded upgrade reports handoff progress', async () => {
  const agent = setup();
  agent.ws = {};
  const requestId = 'guarded';
  const { handleAgentSync } = await import('../../server/handlers/agent-sync.js');
  expect(registerAgentSettingsRequest({ agentId: 'agent', clientId: 'origin', operation: 'upgrade',
    requestId, details: { upgradeSocket: agent.ws } })).toBe(true);
  const progress = { type: 'upgrade_agent_ack', requestId, success: true, pendingRestart: true, version: '2.0.0' };
  await handleAgentSync('agent', agent, progress);
  await handleAgentSync('agent', agent, progress);
  expect(sendToWebClient).toHaveBeenCalledOnce();
  expect(pendingAgentSettingsRequests.size).toBe(1);
  const failure = { type: 'upgrade_agent_ack', requestId, success: false, error: 'Runner stopped' };
  await handleAgentSync('agent', { ...agent, ws: {} }, failure);
  expect(sendToWebClient).toHaveBeenCalledOnce();
  await handleAgentSync('agent', agent, failure);
  await handleAgentSync('agent', agent, failure);
  expect(sendToWebClient).toHaveBeenCalledTimes(2);
  expect(sendToWebClient).toHaveBeenLastCalledWith(client, expect.objectContaining({ agentId: 'agent', requestId, success: false }));
  expect(pendingAgentSettingsRequests.size).toBe(0);
});
