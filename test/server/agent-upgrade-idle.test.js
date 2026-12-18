import { afterEach, expect, it, vi } from 'vitest';
import { agents, registerAgentSettingsRequest } from '../../server/context.js';
import { handleClientMisc } from '../../server/handlers/client-misc.js';
import { forwardToAgent, sendToAgent, sendToWebClient } from '../../server/ws-utils.js';

vi.mock('../../server/context.js', () => ({
  agents: new Map(),
  userFileTabs: new Map(),
  registerAgentSettingsRequest: vi.fn(() => true),
  deleteAgentSettingsRequest: vi.fn(),
}));
vi.mock('../../server/ws-utils.js', () => ({
  forwardToAgent: vi.fn(async () => true),
  sendToAgent: vi.fn(async () => true),
  sendToWebClient: vi.fn(),
}));

const client = { userId: 'owner' };
const request = { type: 'upgrade_agent_idle', agentId: 'agent', requestId: 'request' };
const access = () => true;
const capabilities = ['remote_upgrade_safe', 'remote_upgrade_idle', 'settings_request_correlation'];
const storeAgent = (state) => agents.set('agent', { platform: 'linux', capabilities, ws: {}, ...state });
const requestUpgrade = (message = request, checkAccess = access) => handleClientMisc('client', client, message, checkAccess);

afterEach(() => {
  agents.clear();
  vi.clearAllMocks();
});

it('checks access before reporting busy state', async () => {
  storeAgent({ status: 'syncing' });
  await requestUpgrade(request, () => false);
  expect(sendToWebClient).toHaveBeenCalledExactlyOnceWith(client, expect.objectContaining({ requestId: 'request', success: false }));
  expect(forwardToAgent).not.toHaveBeenCalled();
  expect(sendToAgent).not.toHaveBeenCalled();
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
  expect(sendToAgent).not.toHaveBeenCalled();
  expect(registerAgentSettingsRequest).not.toHaveBeenCalled();
});


it('pins guarded forwarding to the checked Agent socket', async () => {
  storeAgent({ status: 'ready' });
  await requestUpgrade();
  const [{ ws }, , { shouldSend }] = sendToAgent.mock.lastCall;
  expect(shouldSend()).toBe(true);
  expect(registerAgentSettingsRequest).toHaveBeenCalledWith(expect.objectContaining({ details: { upgradeSocket: ws } }));
  storeAgent({ status: 'ready' });
  expect(shouldSend()).toBe(false);
});
