import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as Vue from 'vue';

import { availableBossKeySessions, bossKeyCoverStorage, normalizeBossKeyTargets, recentBossKeyAgents } from '../../web/utils/boss-key.js';
import { createUserShortcutsState } from '../../web/utils/user-shortcuts.js';

vi.hoisted(() => { globalThis.Pinia = { defineStore: () => () => ({}) }; });

const alpha = { runtimeProvider: 'yeaft', agentId: 'alpha', sessionId: 'same' };
const beta = { ...alpha, agentId: 'beta' };
const other = { ...alpha, agentId: 'other' };
const row = (routeRef, overrides) => ({
  routeRef, catalogKey: JSON.stringify(routeRef), availability: 'online', ...overrides,
});
const memoryStorage = () => {
  const data = new Map();
  return { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value), removeItem: key => data.delete(key) };
};

beforeEach(() => { vi.stubGlobal('Vue', Vue); });

describe('Boss key', () => {
  it('only lists Agents with messages in the last five days, not recently edited or hidden Sessions', () => {
    const now = 1_800_000_000_000;
    const fiveDays = 5 * 24 * 60 * 60_000;
    const rows = [
      row(alpha, { lastMessageAt: now - fiveDays }),
      row(beta, { lastMessageAt: now - fiveDays - 1, metadataUpdatedAt: now }),
      row(other, { hidden: true, lastMessageAt: now }),
      row({ ...other, agentId: 'metadata-only' }, { metadataUpdatedAt: now, createdAt: now }),
      row({ ...other, agentId: 'future' }, { lastMessageAt: now + fiveDays }),
      row({ ...other, agentId: 'offline' }, { lastMessageAt: now, availability: 'offline' }),
    ];
    expect([...recentBossKeyAgents(rows, now)]).toEqual(['alpha', 'offline']);
    expect([...recentBossKeyAgents(rows, now + 1)]).toEqual(['offline']);
  });

  it('uses the exact provider + Agent + Session, in priority order, without stale or hidden rows', () => {
    const store = {
      authenticated: true, connectionState: 'connected', _hasHandledAgentList: true, sidebarSessionCatalogLoading: false,
      agents: [{ id: 'alpha', online: true }, { id: 'beta', online: true }, { id: 'other', online: true }],
      sidebarSessionCatalog: [row(other), row(beta), row(alpha)],
    };
    expect(availableBossKeySessions([alpha, beta], store).map(item => item.routeRef)).toEqual([alpha, beta]);
    store.sidebarSessionCatalog = [row(other), row(beta), row(alpha, { hidden: true }), row({ ...alpha, runtimeProvider: 'copilot' })];
    expect(availableBossKeySessions([alpha, beta], store).map(item => item.routeRef)).toEqual([beta]);
    store.agents[1].online = false;
    expect(availableBossKeySessions([alpha, beta], store)).toEqual([]);
    store.agents[1].online = true;
    for (const override of [{ _hasHandledAgentList: false }, { sidebarSessionCatalogLoading: true }, { authenticated: false }, { connectionState: 'reconnecting' }]) {
      expect(availableBossKeySessions([alpha, beta], { ...store, ...override })).toEqual([]);
    }
  });

  it('keeps only one valid route per Agent and excludes extra stored fields', () => {
    expect(normalizeBossKeyTargets([null, { ...alpha, runtimeProvider: 'other' }, { ...beta, title: 'Private' }, alpha,
      { ...alpha, sessionId: 'another' }, { ...other, sessionId: '' }])).toEqual([beta, alpha]);
  });

  it('defaults to Alt+Q without stealing an existing saved binding; target edits are per-account', () => {
    const storage = memoryStorage();
    const auth = Vue.reactive({ isAuthenticated: true, userId: 'first' });
    storage.setItem('yeaft:user-shortcuts:v2:first', JSON.stringify({ bindings: { files: 'Alt+Q' } }));
    const state = createUserShortcutsState(auth, { storage: () => storage });
    expect(state.preferences.value.bindings).toMatchObject({ files: 'Alt+Q', bossKey: '' });
    expect(state.save({ bossKeyTargets: [alpha, beta] }).ok).toBe(true);
    auth.userId = 'second';
    expect(state.preferences.value.bindings.bossKey).toBe('Alt+Q');
    expect(state.preferences.value.bossKeyTargets).toEqual([]);
    auth.userId = 'first';
    expect(state.preferences.value.bossKeyTargets).toEqual([alpha, beta]);
    expect(state.reset().ok).toBe(true);
    expect(state.preferences.value.bindings.bossKey).toBe('Alt+Q');
    expect(state.preferences.value.bossKeyTargets).toEqual([alpha, beta]);
    state.dispose();
  });

  it('keeps the Loading state tab-local and user-scoped, even when storage is blocked', () => {
    const storage = () => shared;
    const shared = memoryStorage();
    expect(bossKeyCoverStorage('one', true, storage)).toBe(true);
    expect(bossKeyCoverStorage('one', undefined, storage)).toBe(true);
    expect(bossKeyCoverStorage('two', undefined, storage)).toBe(false);
    bossKeyCoverStorage('one', false, storage);
    expect(bossKeyCoverStorage('one', undefined, storage)).toBe(false);
    expect(bossKeyCoverStorage('one', true, () => { throw Error('blocked'); })).toBe(true);
  });

});
