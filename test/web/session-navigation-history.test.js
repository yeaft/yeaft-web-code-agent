import { expect, it, vi } from 'vitest';
import * as Vue from 'vue';
import { availableSessionHistoryRows, createSessionNavigationHistory, sessionNavigationHistory } from '../../web/utils/session-navigation-history.js';
import { sessionNavigationShortcutStep } from '../../web/utils/global-shortcuts.js';
import { createUserPreferencesState } from '../../web/utils/user-preferences.js';
import { createUserShortcutsState } from '../../web/utils/user-shortcuts.js';

vi.hoisted(() => { globalThis.Pinia = { defineStore: () => () => ({}) }; });

const route = (sessionId, agentId = 'a', runtimeProvider = 'yeaft') => ({ runtimeProvider, agentId, sessionId });
const storage = () => {
  const data = new Map();
  return { getItem: key => data.get(key), setItem: (key, value) => data.set(key, value) };
};

it('bounds the combined stack to five, skips missing entries without deleting them, and branches only on a new selection', () => {
  const history = createSessionNavigationHistory();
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

it('seeds an exact visible origin on first navigation only and scopes history to the page and owner', () => {
  const store = {};
  const history = sessionNavigationHistory(store, 'alice');
  const alpha = route('same');
  const beta = route('same', 'b');
  const cli = route('same', 'b', 'copilot');
  const open = vi.fn(() => true);
  expect(history.move(-1, open)).toBe(false);
  history.record(beta, () => alpha);
  const ignoredOrigin = vi.fn(() => route('stale'));
  history.record(cli, ignoredOrigin);
  expect(ignoredOrigin).not.toHaveBeenCalled();
  expect(history.move(-1, open)).toBe(true);
  expect(open).toHaveBeenLastCalledWith(beta);
  expect(history.move(-1, open)).toBe(true);
  expect(open).toHaveBeenLastCalledWith(alpha);
  expect(history.move(1, open)).toBe(true);
  expect(history.move(1, open)).toBe(true);
  expect(open).toHaveBeenLastCalledWith(cli);
  expect(sessionNavigationHistory({}, 'alice').move(-1, open)).toBe(false);
  expect(sessionNavigationHistory(store, 'bob').move(-1, open)).toBe(false);
  expect(sessionNavigationHistory(store, null)).toBeNull();
  expect(sessionNavigationHistory(store, 'alice')).toBe(history);
});

it('matches physical dead Alt+E only outside text, editors and modals, without intercepting IME or AltGraph', () => {
  const event = { key: 'Dead', code: 'KeyE', altKey: true };
  const bindings = { previousSession: 'Alt+W', nextSession: 'Alt+E' };
  const step = (overrides = {}, doc = {}) => sessionNavigationShortcutStep({ ...event, ...overrides }, bindings, { querySelectorAll: () => [], ...doc });
  expect(step()).toBe(1);
  expect(step({ key: 'e' })).toBe(1); // ordinary Windows/Linux key
  for (const overrides of [{ code: 'KeyW' }, { isComposing: true }, { keyCode: 229 }, { repeat: true },
    { getModifierState: key => key === 'AltGraph' }, { defaultPrevented: true }, { shiftKey: true }]) {
    expect(step(overrides)).toBe(0);
  }
  const composer = { closest: selector => selector.includes('textarea') || selector.includes('data-message-composer') };
  const editor = { closest: selector => selector.includes('.monaco-editor') };
  expect(step({ target: composer })).toBe(0);
  expect(step({}, { activeElement: editor })).toBe(0);
  expect(step({}, { querySelectorAll: () => [{ nodeType: 1, getAttribute: () => null }] })).toBe(0);
  expect(sessionNavigationShortcutStep(event, { previousSession: 'Alt+E', nextSession: 'Alt+W' }, { querySelectorAll: () => [] })).toBe(-1);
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

it('rejects queued shortcuts based on a lost update and fences account switches', async () => {
  vi.stubGlobal('Vue', Vue);
  const auth = Vue.reactive({ isAuthenticated: true, userId: 'owner' });
  const remote = { revision: 1, bossKeyTargets: [route('other-device')] };
  const writes = [];
  const request = async (_, options) => {
    if (options.method === 'PATCH') {
      const patch = JSON.parse(options.body);
      if (patch.sidebarActionsCompact) return { ok: true, json: async () => ({ ...patch, shortcuts: { ...remote } }) };
      writes.push(patch);
      return { ok: false, status: 409 };
    }
    return { ok: true, json: async () => ({ shortcuts: auth.userId === 'owner' ? { ...remote } : null }) };
  };
  const account = createUserPreferencesState(auth, { request });
  const state = createUserShortcutsState(auth, { account, storage });
  try {
    await account.refresh();
    remote.revision = 2;
    state.save({ bossKeyTargets: [route('first')] });
    const sidebar = account.saveSidebarActionsCompact(true);
    state.save({ bossKeyTargets: [route('second')] });
    expect(await sidebar).toBe(true);
    await vi.waitFor(() => expect(state.syncError.value).toBe(true));
    expect(writes).toHaveLength(1);
    expect(state.preferences.value.bossKeyTargets).toEqual([route('other-device')]);
    auth.userId = 'other';
    expect(state.preferences.value.bossKeyTargets).toEqual([]);
    expect(state.syncError.value).toBe(false);
  } finally {
    state.dispose();
    account.dispose();
    vi.unstubAllGlobals();
  }
});
