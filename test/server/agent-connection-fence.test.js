import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MockWebSocket, WS_CLOSED, WS_OPEN } from '../helpers/mockWs.js';

const broadcastAgentList = vi.fn(async () => {});
const sendToWebClient = vi.fn(async () => {});
const clearAgentDirCache = vi.fn();
const getOrCreateUser = vi.fn(() => ({ id: 'local-user-id', username: 'dev-user' }));
const upsertAgentInventory = vi.fn();
const touchAgentInventory = vi.fn(() => true);

vi.mock('../../server/config.js', () => ({
  CONFIG: {
    skipAuth: true,
    debug: false,
  },
}));

const verifyAgent = vi.fn(() => ({
  valid: true,
  sessionKey: null,
  userId: 'owner-1',
  username: 'owner',
}));
vi.mock('../../server/auth.js', () => ({ verifyAgent }));

vi.mock('../../server/ws-utils.js', () => ({
  parseMessage: vi.fn(async (data) => JSON.parse(data.toString())),
  broadcastAgentList,
  sendToWebClient,
  clearAgentDirCache,
}));

vi.mock('../../server/handlers/client-person.js', () => ({
  handleAgentPerson: vi.fn(async () => false),
}));
vi.mock('../../server/handlers/agent-conversation.js', () => ({
  handleAgentConversation: vi.fn(async () => false),
}));
vi.mock('../../server/handlers/agent-work-center.js', () => ({
  handleAgentWorkCenter: vi.fn(async () => false),
}));
vi.mock('../../server/handlers/agent-file-terminal.js', () => ({
  handleAgentFileTerminal: vi.fn(async () => false),
}));
vi.mock('../../server/handlers/agent-sync.js', () => ({
  handleAgentSync: vi.fn(async () => false),
}));
vi.mock('../../server/perf-trace.js', () => ({ recordPerfTraceEvent: vi.fn() }));
vi.mock('../../server/database.js', () => ({
  agentInventoryDb: { upsert: upsertAgentInventory, touch: touchAgentInventory },
  userDb: { getOrCreate: getOrCreateUser, isActive: vi.fn(() => true) }
}));

const handleAgentOutput = vi.fn(async () => true);
vi.mock('../../server/handlers/agent-output.js', () => ({ handleAgentOutput }));

const { CONFIG } = await import('../../server/config.js');
const { agents, pendingAgentConnections, pendingAgentSettingsRequests, registerAgentSettingsRequest, webClients } = await import('../../server/context.js');
const { handleAgentConnection } = await import('../../server/ws-agent.js');

function agentUrl(id = 'agent-1') {
  return new URL(`ws://localhost/?type=agent&id=${id}&name=Agent&instanceId=${id}&capabilities=plaintext-ok`);
}

function authenticate(socket, {
  displayAlias,
  secret = 'owner-secret',
  version = '1.0.0',
  capabilities = ['plaintext-ok'],
} = {}) {
  const challenge = socket.getLastMessage();
  socket.simulateMessage({
    type: 'auth',
    tempId: challenge.tempId,
    secret,
    displayAlias,
    capabilities,
    version,
  });
}

async function settleMessages() {
  await new Promise(resolve => setTimeout(resolve, 0));
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  CONFIG.skipAuth = true;
  agents.clear();
  pendingAgentConnections.clear();
  broadcastAgentList.mockClear();
  clearAgentDirCache.mockClear();
  handleAgentOutput.mockClear();
  sendToWebClient.mockClear();
  verifyAgent.mockReset();
  verifyAgent.mockReturnValue({
    valid: true,
    sessionKey: null,
    userId: 'owner-1',
    username: 'owner',
  });
  getOrCreateUser.mockClear();
  upsertAgentInventory.mockClear();
  touchAgentInventory.mockClear();
  touchAgentInventory.mockReturnValue(true);
  delete process.env.YEAFT_LOCAL_RUN;
});

afterEach(() => {
  for (const agent of agents.values()) {
    if (agent._syncTimeout) clearTimeout(agent._syncTimeout);
  }
  agents.clear();
  pendingAgentConnections.clear();
  webClients.clear();
  pendingAgentSettingsRequests.clear();
  vi.useRealTimers();
});

describe('Agent connection replacement fence', () => {
  it('registers the alias separately from the original proxy route', async () => {
    const socket = new MockWebSocket(WS_OPEN);
    handleAgentConnection(socket, agentUrl());
    authenticate(socket, { displayAlias: '办公室 PC' });
    await settleMessages();
    expect(agents.get('agent-1')).toMatchObject({ name: '办公室 PC', proxyName: 'Agent', instanceId: 'agent-1' });
  });

  it('retires the old socket and ignores its messages after a replacement registers', async () => {
    const oldSocket = new MockWebSocket(WS_OPEN);
    const newSocket = new MockWebSocket(WS_OPEN);

    handleAgentConnection(oldSocket, agentUrl());
    authenticate(oldSocket);
    await settleMessages();
    handleAgentConnection(newSocket, agentUrl());
    authenticate(newSocket);
    await settleMessages();

    expect(agents.get('agent-1')?.ws).toBe(newSocket);
    expect(newSocket.getLastMessage().serverCapabilities).toContain('session_collaboration');
    expect(newSocket.getLastMessage().serverCapabilities).toContain('session_collaboration_natural');
    expect(oldSocket.readyState).toBe(WS_CLOSED);
    expect(oldSocket.closeCode).toBe(1008);

    oldSocket.simulateMessage({
      type: 'yeaft_output',
      event: { type: 'yeaft_status', catalogEpoch: 'epoch-old' },
    });
    await settleMessages();

    expect(handleAgentOutput).not.toHaveBeenCalled();

    newSocket.simulateMessage({
      type: 'yeaft_output',
      event: { type: 'yeaft_status', catalogEpoch: 'epoch-new' },
    });
    await settleMessages();

    expect(handleAgentOutput).toHaveBeenCalledTimes(1);
    expect(handleAgentOutput.mock.calls[0][1].ws).toBe(newSocket);
  });

  it('dispatches only the dedicated CLI start rejection for an unregistered conversation', async () => {
    const { handleAgentConversation } = await import('../../server/handlers/agent-conversation.js');
    const socket = new MockWebSocket(WS_OPEN);
    handleAgentConnection(socket, agentUrl());
    authenticate(socket);
    await settleMessages();
    handleAgentConversation.mockClear();
    const rejection = {
      type: 'conversation_start_rejected', operation: 'create_conversation',
      conversationId: 'unregistered', requestId: 'relay', code: 'agent_busy',
    };
    socket.simulateMessage({ ...rejection, type: 'error' });
    socket.simulateMessage(rejection);
    await settleMessages();
    expect(handleAgentConversation).toHaveBeenCalledExactlyOnceWith('agent-1', agents.get('agent-1'), rejection);
  });

  it('fails only correlated CLI starts and unfinished upgrades on the replaced connection', async () => {
    const initial = new MockWebSocket(WS_OPEN);
    handleAgentConnection(initial, agentUrl());
    authenticate(initial);
    await settleMessages();
    const agent = agents.get('agent-1');
    const owner = { authenticated: true, userId: 'owner' };
    webClients.set('owner-tab', owner);
    webClients.set('other-tab', { ...owner });
    for (const operation of ['create_conversation', 'resume_conversation']) {
      expect(registerAgentSettingsRequest({ agentId: 'agent-1', clientId: 'owner-tab', operation,
        requestId: operation, details: { agent, userId: owner.userId, conversationId: 'fixture', browserRequestId: 'browser-' + operation } })).toBe(true);
    }
    expect(registerAgentSettingsRequest({ agentId: 'agent-1', clientId: 'owner-tab', operation: 'upgrade',
      requestId: 'upgrade', details: { upgradeSocket: initial } })).toBe(true);
    const next = new MockWebSocket(WS_OPEN);
    handleAgentConnection(next, agentUrl());
    authenticate(next);
    await settleMessages();
    expect(sendToWebClient).toHaveBeenCalledTimes(3);
    for (const operation of ['create_conversation', 'resume_conversation']) {
      expect(sendToWebClient).toHaveBeenCalledWith(owner, {
        type: 'conversation_start_rejected', agentId: 'agent-1', operation, conversationId: 'fixture',
        requestId: 'browser-' + operation, code: 'agent_unavailable',
      });
    }
    expect(sendToWebClient).toHaveBeenCalledWith(owner, expect.objectContaining({ type: 'upgrade_agent_ack', requestId: 'upgrade', success: false }));
    expect(pendingAgentSettingsRequests.size).toBe(0);
  });

  it('does not let another owner claim an authenticated connection generation', async () => {
    CONFIG.skipAuth = false;
    const ownerOneSocket = new MockWebSocket(WS_OPEN);
    const ownerTwoSocket = new MockWebSocket(WS_OPEN);
    verifyAgent.mockImplementation(secret => ({
      valid: true,
      sessionKey: null,
      userId: secret === 'owner-two-secret' ? 'owner-2' : 'owner-1',
      username: secret === 'owner-two-secret' ? 'owner-two' : 'owner-one',
    }));

    handleAgentConnection(ownerOneSocket, agentUrl());
    handleAgentConnection(ownerTwoSocket, agentUrl());
    authenticate(ownerTwoSocket, { secret: 'owner-two-secret', version: '1.0.350' });
    authenticate(ownerOneSocket, { secret: 'owner-one-secret', version: '1.0.337' });
    await settleMessages();

    expect(agents.get('owner-1:agent-1')).toMatchObject({
      ws: ownerOneSocket,
      version: '1.0.337',
    });
    expect(agents.get('owner-2:agent-1')).toMatchObject({
      ws: ownerTwoSocket,
      version: '1.0.350',
    });
    expect(ownerOneSocket.readyState).toBe(WS_OPEN);
    expect(ownerTwoSocket.readyState).toBe(WS_OPEN);
  });
});
