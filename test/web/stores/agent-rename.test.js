import { afterEach, describe, expect, it, vi } from 'vitest';
import { AGENT_RENAME_TIMEOUT_MS, handleAgentRenameResult, renameAgent } from '../../../web/stores/helpers/agent-rename.js';
const onlineAgent = { id: 'alpha', name: 'Old name', online: true, capabilities: ['agent_rename'] };
function makeStore() {
  return { agents: [onlineAgent], authenticated: true, ws: {}, sendWsMessage: vi.fn(() => true) };
}

afterEach(() => vi.useRealTimers());

describe('Agent rename', () => {
  it('times out, correlates by both identities, and never lets an ACK overwrite inventory', async () => {
    vi.useFakeTimers();
    const store = makeStore();
    const first = renameAgent(store, 'alpha', 'First');
    const stale = store.sendWsMessage.mock.lastCall[0];
    await expect(renameAgent(store, 'alpha', 'Blocked')).resolves.toMatchObject({ error: 'PENDING' });
    await vi.advanceTimersByTimeAsync(AGENT_RENAME_TIMEOUT_MS);
    await expect(first).resolves.toMatchObject({ error: 'TIMEOUT' });

    const second = renameAgent(store, 'alpha', '  第二个  ');
    const current = store.sendWsMessage.mock.lastCall[0];
    expect(current).toEqual({ type: 'rename_agent', agentId: 'alpha', name: '第二个', requestId: expect.any(String) });
    expect(current.requestId).not.toBe(stale.requestId);
    const settled = vi.fn();
    void second.then(settled);
    handleAgentRenameResult(store, { ...stale, success: true });
    handleAgentRenameResult(store, { ...current, agentId: 'other', success: true });
    const socket = store.ws;
    store.ws = {};
    handleAgentRenameResult(store, { ...current, success: true });
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();
    store.ws = socket;
    store.agents = [{ ...onlineAgent, name: 'Newest broadcast' }];
    handleAgentRenameResult(store, { ...current, success: true });
    await expect(second).resolves.toEqual({ success: true });
    expect(store.agents[0].name).toBe('Newest broadcast');
    expect(vi.getTimerCount()).toBe(0);
  });

});
