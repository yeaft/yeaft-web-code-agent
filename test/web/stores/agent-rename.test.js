import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AGENT_RENAME_TIMEOUT_MS, handleAgentRenameResult, interruptAgentRenames, renameAgent, validateAgentName,
} from '../../../web/stores/helpers/agent-rename.js';
import { sidebarSessionCatalogRows } from '../../../web/stores/helpers/sidebar-session-catalog.js';
import { applyLeaveYeaftTransition, beginYeaftTransition } from '../../../web/stores/helpers/yeaft-view.js';

const onlineAgent = { id: 'alpha', name: 'Old name', online: true, capabilities: ['agent_rename'] };
function makeStore() {
  return { agents: [onlineAgent], authenticated: true, ws: {}, sendWsMessage: vi.fn(() => true) };
}

afterEach(() => vi.useRealTimers());

describe('Agent rename', () => {
  it('trims Unicode names and applies the 64 JavaScript code unit boundary', () => {
    expect(validateAgentName('  主机 2.A_e\u0301-9\n')).toBe('主机 2.A_e\u0301-9');
    expect(validateAgentName('𠮷'.repeat(32))).toBe('𠮷'.repeat(32));
    for (const invalid of ['', '  ', '𠮷'.repeat(33), '.abc', '\u0301ab', 'a\tb', 'a\u00a0b', 'a😀', 'a/b', 9]) {
      expect(validateAgentName(invalid)).toBeNull();
    }
  });

  it('does not send for invalid names, offline Agents, legacy Agents or unavailable sockets', async () => {
    const store = makeStore();
    await expect(renameAgent(store, 'alpha', '-bad')).resolves.toMatchObject({ error: 'INVALID_NAME' });
    await expect(renameAgent(store, 'absent', 'new')).resolves.toMatchObject({ error: 'OFFLINE' });
    store.agents = [{ ...onlineAgent, capabilities: ['agent_rename_v2'] }];
    await expect(renameAgent(store, 'alpha', 'new')).resolves.toMatchObject({ error: 'UNSUPPORTED' });
    store.agents = [onlineAgent];
    store.wsVerifying = true;
    await expect(renameAgent(store, 'alpha', 'new')).resolves.toMatchObject({ error: 'DISCONNECTED' });
    expect(store.sendWsMessage).not.toHaveBeenCalled();
    store.wsVerifying = false;
    store.sendWsMessage.mockReturnValueOnce(false);
    await expect(renameAgent(store, 'alpha', 'new')).resolves.toMatchObject({ error: 'DISCONNECTED' });
    const result = renameAgent(store, 'alpha', 'new');
    handleAgentRenameResult(store, { ...store.sendWsMessage.mock.lastCall[0], success: false, error: { code: 'SAVE_FAILED' } });
    await expect(result).resolves.toEqual({ success: false, error: 'SAVE_FAILED' });
  });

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

  it('settles only the requests owned by a dropped Agent until the whole socket is interrupted', async () => {
    vi.useFakeTimers();
    const store = makeStore();
    store.agents.push({ ...onlineAgent, id: 'beta' });
    const alpha = renameAgent(store, 'alpha', 'New Alpha');
    const beta = renameAgent(store, 'beta', 'New Beta');
    interruptAgentRenames(store, new Set(['beta']));
    await expect(alpha).resolves.toMatchObject({ error: 'OFFLINE' });
    expect(vi.getTimerCount()).toBe(1);
    interruptAgentRenames(store);
    await expect(beta).resolves.toMatchObject({ error: 'DISCONNECTED' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('uses the latest live name over stale catalog labels without dropping the offline fallback', () => {
    const alpha = { agentName: 'Cached Alpha', routeRef: { agentId: 'alpha' } };
    const beta = { agentName: 'Cached Beta', routeRef: { agentId: 'beta' } };
    const store = { ...makeStore(), sessionCatalog: [alpha, beta], sidebarLegacySessionCatalog: [alpha, beta] };
    expect(sidebarSessionCatalogRows(store)).toEqual([{ ...alpha, agentName: onlineAgent.name }, beta]);
    store.sessionCatalog = [];
    expect(sidebarSessionCatalogRows(store)).toEqual([{ ...alpha, agentName: onlineAgent.name }, beta]);
    expect(alpha.agentName).toBe('Cached Alpha');
  });

  it('does not restore a pre-rename Chat label when leaving Yeaft', () => {
    const store = { ...makeStore(), currentAgent: 'alpha', currentAgentInfo: onlineAgent,
      currentWorkDir: '/chat', activeConversations: ['chat-a'] };
    beginYeaftTransition(store);
    store.agents = [{ ...onlineAgent, name: 'New name' }];
    store.currentAgent = 'beta';
    store.currentWorkDir = '/yeaft';
    applyLeaveYeaftTransition(store);
    expect(store.currentAgent).toBe('alpha');
    expect(store.currentAgentInfo.name).toBe('New name');
    expect(store.currentWorkDir).toBe('/chat');
  });
});
