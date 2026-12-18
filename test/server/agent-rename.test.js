import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { agents, webClients, pendingAgentSettingsRequests } from '../../server/context.js';
import { handleClientMisc } from '../../server/handlers/client-misc.js';
import { handleAgentSync } from '../../server/handlers/agent-sync.js';
import { sendToAgent, sendToWebClient, broadcastAgentList } from '../../server/ws-utils.js';
import { agentInventoryDb } from '../../server/database.js';

vi.mock('../../server/workbench-route.js', () => ({ resolveWorkbenchRequest: vi.fn() }));
vi.mock('../../server/auth/client-session.js', () => ({ isClientSessionValid: vi.fn() }));
vi.mock('../../server/config.js', () => ({ CONFIG: { skipAuth: false } }));
vi.mock('../../server/database.js', () => ({ agentInventoryDb: { upsert: vi.fn() }, sessionDb: {}, userStatsDb: {} }));
vi.mock('../../server/ws-utils.js', () => ({
  sendToAgent: vi.fn(async () => true), sendToWebClient: vi.fn(), broadcastAgentList: vi.fn(), forwardToAgent: vi.fn(),
}));

const client = { authenticated: true, userId: 'owner' };
const agentId = 'owner:box';
const request = { type: 'rename_agent', agentId, requestId: 'r', name: '  办公室 PC  ' };
const response = { type: 'rename_agent_result', requestId: 'r', name: '办公室 PC', success: true };
const send = (args = {}, access = () => true) => handleClientMisc('tab', client, { ...request, ...args }, access);
let agent;
beforeEach(() => {
  agent = { ws: {}, instanceId: 'box', name: 'old', ownerId: 'owner', capabilities: ['agent_rename'] };
  agents.set(agentId, agent);
  webClients.set('tab', client);
});
afterEach(() => {
  agents.clear(); webClients.clear(); pendingAgentSettingsRequests.clear(); vi.clearAllMocks();
});

it('pins the mutation to the authorized Agent, and broadcasts only a correlated, committed name', async () => {
  await send();
  expect(sendToAgent).toHaveBeenCalledWith(agent, { type: 'rename_agent', requestId: 'r', name: response.name }, expect.any(Object));
  await handleAgentSync(agentId, agent, { ...response, requestId: 'wrong' });
  expect(agent.name).toBe('old');
  expect(broadcastAgentList).not.toHaveBeenCalled();
  await handleAgentSync(agentId, agent, { ...response, clientId: 'untrusted' });
  expect(agents.get(agentId)).toMatchObject({ instanceId: 'box', name: response.name });
  expect(agentInventoryDb.upsert).toHaveBeenCalledWith(expect.objectContaining({ id: agentId, name: response.name }));
  expect(sendToWebClient).toHaveBeenCalledWith(client, { ...response, agentId });
  await handleAgentSync(agentId, agent, response);
  expect(broadcastAgentList).toHaveBeenCalledTimes(1);
});

it('rejects unauthorized, malformed, old Agent and replacement cases before forwarding', async () => {
  await send({}, () => false);
  for (const name of ['', 'a/b', 'x'.repeat(65), 'a\nb', {}, '-x']) {
    await send({ name });
    expect(sendToWebClient).toHaveBeenLastCalledWith(client, expect.objectContaining({ error: 'INVALID_NAME' }));
  }
  agent.capabilities = [];
  await send();
  expect(sendToWebClient).toHaveBeenLastCalledWith(client, expect.objectContaining({ error: 'UNSUPPORTED' }));
  await send({}, () => { agents.set(agentId, { ...agent, capabilities: ['agent_rename'] }); return true; });
  expect(sendToAgent).not.toHaveBeenCalled();
});

it('never routes proxy traffic by a mutable display name or an ambiguous legacy link', async () => {
  const { findAgentByName } = await vi.importActual('../../server/ws-utils.js');
  agent.proxyName = 'old';
  agent.name = 'other';
  agents.set('second', { proxyName: 'other', name: 'new' });
  expect(findAgentByName('other').id).toBe('second');
  expect(findAgentByName('old').id).toBe(agentId);
  expect(findAgentByName('new')).toBeNull();
  agents.set('third', { proxyName: 'old', name: 'third' });
  expect(findAgentByName('old')).toBeNull();
});
