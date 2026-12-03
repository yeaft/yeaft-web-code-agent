import { expect, it, vi } from 'vitest';
import * as Vue from 'vue';
import { availableSessionHistoryRows, createSessionNavigationHistory, sessionNavigationHistory } from '../../web/utils/session-navigation-history.js';
import { createUserShortcutsState } from '../../web/utils/user-shortcuts.js';

vi.hoisted(() => { globalThis.Pinia = { defineStore: () => () => ({}) }; });

const route = (sessionId, agentId = 'a', runtimeProvider = 'yeaft') => ({ runtimeProvider, agentId, sessionId });
const storage = () => {
  const data = new Map();
  return { getItem: key => data.get(key), setItem: (key, value) => data.set(key, value) };
};

it('bounds the combined stack to five, skips missing entries without deleting them, and branches only on a new selection', () => {
  const history = createSessionNavigationHistory('owner', () => { throw Error('blocked'); });
  for (const id of ['a', 'b', 'c', 'd', 'e', 'f']) history.record(route(id));
  const opened = [];
  const move = (step, skip) => history.move(step, item => {
    if (item.sessionId === skip) return false;
    history.record(item); // Shared route entry also reports its ordinary selection.
    opened.push(item.sessionId);
    return true;
  });
  expect(move(-1, 'e')).toBe(true);
  expect(move(1)).toBe(true); // e is now available again
  expect(move(-1)).toBe(true);
  expect(move(-1)).toBe(true);
  expect(move(-1)).toBe(true);
  expect(move(-1)).toBe(false); // a was evicted
  expect(opened).toEqual(['d', 'e', 'd', 'c', 'b']);
  history.record(route('b'));
  expect(move(1)).toBe(true);
  history.record(route('g'));
  expect(move(1)).toBe(false);
  expect(move(-1)).toBe(true);
  expect(opened.at(-1)).toBe('c');
});

it('persists exact route and cursor for the same owner/tab without sharing with another owner or tab', () => {
  const tab = storage();
  const history = createSessionNavigationHistory('alice', () => tab);
  const alpha = route('same');
  const beta = route('same', 'b');
  const cli = route('same', 'b', 'copilot');
  for (const item of [alpha, beta, cli]) history.record({ ...item, title: 'not persisted' });
  const open = vi.fn(() => true);
  expect(history.move(-1, open)).toBe(true);
  expect(open).toHaveBeenLastCalledWith(beta);
  expect(createSessionNavigationHistory('alice', () => tab).move(1, open)).toBe(true);
  expect(open).toHaveBeenLastCalledWith(cli);
  expect(createSessionNavigationHistory('bob', () => tab).move(-1, open)).toBe(false);
  expect(createSessionNavigationHistory('alice', storage).move(-1, open)).toBe(false);
  const store = {};
  expect(sessionNavigationHistory(store, null)).toBeNull();
  expect(sessionNavigationHistory(store, 'alice')).toBe(sessionNavigationHistory(store, 'alice'));
  expect(sessionNavigationHistory(store, 'bob')).not.toBe(sessionNavigationHistory(store, 'alice'));
});

it('uses only fresh connected inventory, not hidden, missing, or offline routes', () => {
  const available = { catalogKey: 'key', routeRef: route('visible'), availability: 'online' };
  const store = { authenticated: true, connectionState: 'connected', _hasHandledAgentList: true, sidebarSessionCatalogLoading: false,
    agents: [{ id: 'a', online: true }, { id: 'b', online: false }], sidebarSessionCatalog: [available,
      { ...available, routeRef: route('hidden'), hidden: true }, { ...available, routeRef: route('offline', 'b') },
      { ...available, routeRef: route('missing'), availability: 'missing' }] };
  expect(availableSessionHistoryRows(store)).toEqual([available]);
  expect(availableSessionHistoryRows({ ...store, connectionState: 'reconnecting' })).toEqual([]);
  expect(availableSessionHistoryRows({ ...store, sidebarSessionCatalogLoading: true })).toEqual([]);
  expect(availableSessionHistoryRows({ ...store, _hasHandledAgentList: false })).toEqual([]);
});

it('moves the old close default, preserves intentional conflicts, and reloads remaps through the same settings', () => {
  vi.stubGlobal('Vue', Vue);
  const local = storage();
  const auth = Vue.reactive({ isAuthenticated: true, userId: 'owner' });
  local.setItem('yeaft:user-shortcuts:v2:owner', JSON.stringify({ bindings: { closeWorkbench: 'Alt+W', files: 'Alt+E' } }));
  const options = { storage: () => local };
  const state = createUserShortcutsState(auth, options);
  expect(state.preferences.value.bindings).toMatchObject({ closeWorkbench: 'Alt+Shift+W', previousSession: 'Alt+W', nextSession: '', files: 'Alt+E' });
  expect(state.save({ bindings: { nextSession: 'Alt+E' } }).error).toBe('conflict');
  expect(state.save({ bindings: { previousSession: 'Alt+E', nextSession: 'Alt+W', files: 'Alt+O' } }).ok).toBe(true);
  state.dispose();
  const reopened = createUserShortcutsState(auth, options);
  expect(reopened.preferences.value.bindings).toMatchObject({ previousSession: 'Alt+E', nextSession: 'Alt+W', files: 'Alt+O' });
  reopened.dispose();
  vi.unstubAllGlobals();
});
