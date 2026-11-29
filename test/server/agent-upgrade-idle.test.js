import { afterEach, expect, it, vi } from 'vitest';
import { agents, registerAgentSettingsRequest } from '../../server/context.js';
import { handleClientMisc } from '../../server/handlers/client-misc.js';
import { forwardToAgent, sendToWebClient } from '../../server/ws-utils.js';

vi.mock('../../server/context.js', () => ({
  agents: new Map(),
  userFileTabs: new Map(),
  registerAgentSettingsRequest: vi.fn(() => true),
  deleteAgentSettingsRequest: vi.fn(),
}));
vi.mock('../../server/ws-utils.js', () => ({
  forwardToAgent: vi.fn(async () => true),
  sendToWebClient: vi.fn(),
}));

const client = { userId: 'owner' };
const request = { type: 'upgrade_agent', agentId: 'agent', requestId: 'request', requireIdle: true };
const access = () => true;
const capabilities = ['remote_upgrade_safe', 'remote_upgrade_idle', 'settings_request_correlation'];
const storeAgent = (state) => agents.set('agent', { platform: 'linux', capabilities, ...state });
const requestUpgrade = (message = request, checkAccess = access) => handleClientMisc('client', client, message, checkAccess);

afterEach(() => {
  agents.clear();
  vi.clearAllMocks();
});

it.each([
  { status: 'syncing' },
  { conversations: new Map([['unlisted-cli', { processing: true, userId: 'other' }]]) },
])('rejects a guarded upgrade when the Agent is syncing or has known CLI work: %j', async (state) => {
  storeAgent(state);
  await requestUpgrade();
  expect(sendToWebClient).toHaveBeenCalledExactlyOnceWith(client, expect.objectContaining({
    type: 'upgrade_agent_ack', agentId: 'agent', requestId: 'request', success: false, reason: 'agent_busy',
  }));
  expect(forwardToAgent).not.toHaveBeenCalled();
  expect(registerAgentSettingsRequest).not.toHaveBeenCalled();
});

it('checks access before reporting busy state', async () => {
  storeAgent({ status: 'syncing' });
  await requestUpgrade(request, () => false);
  expect(sendToWebClient).not.toHaveBeenCalled();
  expect(forwardToAgent).not.toHaveBeenCalled();
});

it.each([
  { capabilities: undefined },
  { capabilities: ['remote_upgrade_safe'] },
  { capabilities: ['remote_upgrade_idle'] },
  { platform: 'darwin' },
  { platform: 'win32' },
  { platform: undefined },
])('fails closed for unsupported guarded requests: %j', async (state) => {
  storeAgent(state);
  await requestUpgrade();
  expect(sendToWebClient).toHaveBeenCalledExactlyOnceWith(client, expect.objectContaining({
    type: 'upgrade_agent_ack', agentId: 'agent', requestId: 'request', success: false,
    reason: 'idle_upgrade_unsupported', requiredCapability: 'remote_upgrade_idle',
  }));
  expect(forwardToAgent).not.toHaveBeenCalled();
  expect(registerAgentSettingsRequest).not.toHaveBeenCalled();
});

it('forwards guarded requests only with both Linux capabilities and leaves legacy Classic unchanged', async () => {
  storeAgent({ status: 'online' });
  await requestUpgrade();
  expect(forwardToAgent).toHaveBeenLastCalledWith('agent', {
    type: 'upgrade_agent', requestId: 'request', clientId: 'client', requireIdle: true,
  });
  expect(registerAgentSettingsRequest).toHaveBeenCalledWith(expect.objectContaining({ allowLegacyReply: false }));
  storeAgent({ status: 'syncing', capabilities: undefined });
  await requestUpgrade({ type: 'upgrade_agent', agentId: 'agent', requestId: 'classic' });
  expect(forwardToAgent).toHaveBeenLastCalledWith('agent', {
    type: 'upgrade_agent', requestId: 'classic', clientId: 'client',
  });
  expect(registerAgentSettingsRequest).toHaveBeenLastCalledWith(expect.objectContaining({ allowLegacyReply: true }));
});
