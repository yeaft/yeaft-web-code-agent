import { useUserPreferences } from './user-preferences.js';
import { useAuthStore } from '../stores/auth.js';
import { normalizeBossKeyTargets } from './boss-key.js';

export const SHORTCUT_ACTIONS = Object.freeze([
  'terminal', 'files', 'git', 'newSession', 'closeWorkbench', 'previousSession', 'nextSession', 'latestUnread',
  'quickSend1', 'quickSend2', 'quickSend3', 'quickSend4', 'quickSend5', 'bossKey',
]);
const STORAGE_PREFIX = 'yeaft:user-shortcuts:v3:';
const PRE_HISTORY_STORAGE_PREFIX = 'yeaft:user-shortcuts:v2:';
const LEGACY_STORAGE_PREFIX = 'yeaft:user-shortcuts:v1:';
const MODIFIERS = ['Ctrl', 'Meta', 'Alt', 'Shift'];
const instances = new WeakMap();
export const DEFAULT_BINDINGS = Object.freeze({
  terminal: 'Alt+T', files: 'Alt+O', git: 'Alt+G', newSession: 'Alt+N', closeWorkbench: 'Alt+Shift+W',
  previousSession: 'Alt+W', nextSession: 'Alt+E', latestUnread: 'Alt+R',
  quickSend1: 'Alt+1', quickSend2: 'Alt+2', quickSend3: 'Alt+3', quickSend4: 'Alt+4', quickSend5: 'Alt+5', bossKey: 'Alt+Q',
});
const LEGACY_RECOMMENDED_BINDINGS = Object.freeze({
  terminal: ['Ctrl+Shift+Y', 'Meta+Shift+Y'],
  files: ['Ctrl+Shift+O', 'Meta+Shift+O'],
  git: ['Ctrl+Shift+G', 'Meta+Shift+G'],
  newSession: ['Ctrl+Shift+U', 'Meta+Shift+U'],
  quickSend1: ['Alt+Shift+1'], quickSend2: ['Alt+Shift+2'], quickSend3: ['Alt+Shift+3'],
  quickSend4: ['Alt+Shift+4'], quickSend5: ['Alt+Shift+5'],
});

export function defaultUserShortcuts() {
  return { bindings: { ...DEFAULT_BINDINGS }, bossKeyTargets: [] };
}

/** Bindings are explicit modifiers plus a physical letter/digit key, e.g. Ctrl+Shift+Y. */
export function normalizeShortcut(binding) {
  if (typeof binding !== 'string' || !binding.trim()) return '';
  const parts = binding.split('+').map(part => part.trim());
  const key = parts.pop()?.toUpperCase();
  const modifiers = parts.map(part => MODIFIERS.find(mod => mod.toLowerCase() === part.toLowerCase()));
  if (!/^[A-Z0-9]$/.test(key) || modifiers.some(mod => !mod)
    || new Set(modifiers).size !== modifiers.length
    || !modifiers.some(mod => ['Ctrl', 'Meta', 'Alt'].includes(mod))) return null;
  return [...MODIFIERS.filter(mod => modifiers.includes(mod)), key].join('+');
}

/** Conservative browser/project collision list. Platform-level reservations cannot all be detected. */
export function validateShortcut(binding, bindings = {}, action = '') {
  const normalized = normalizeShortcut(binding);
  if (normalized === null) return { valid: false, error: 'invalid' };
  if (!normalized) return { valid: true, binding: '' };
  const parts = normalized.split('+');
  const key = parts.pop();
  const command = parts.includes('Ctrl') || parts.includes('Meta');
  const shifted = parts.includes('Shift');
  // Ctrl/Meta+F is captured by the Session page even when Shift/Alt is held.
  const reserved = command && (
    'TWNLRPFHJDEBKQS'.includes(key) || /^[0-9]$/.test(key)
    || (!shifted && 'GOACVXYZ'.includes(key))
  );
  if (reserved) return { valid: false, error: 'reserved' };
  const conflict = SHORTCUT_ACTIONS.find(other => other !== action
    && normalizeShortcut(bindings[other]) === normalized);
  if (conflict) return { valid: false, error: 'conflict', conflict };
  return { valid: true, binding: normalized };
}

export function isShortcutEvent(event) {
  return !!event && !event.repeat && !event.isComposing && event.keyCode !== 229
    && !['Dead', 'Process', 'Unidentified'].includes(event.key)
    && !event.getModifierState?.('AltGraph');
}

export function shortcutFromEvent(event) {
  if (!isShortcutEvent(event)) return '';
  // code survives Shift+digit punctuation and Option-generated characters on macOS.
  const codeKey = /^(?:Key([A-Z])|Digit([0-9]))$/.exec(event.code || '');
  const key = codeKey ? codeKey[1] || codeKey[2] : String(event.key || '').toUpperCase();
  if (!/^[A-Z0-9]$/.test(key)) return '';
  const parts = [];
  if (event.ctrlKey) parts.push('Ctrl');
  if (event.metaKey) parts.push('Meta');
  if (event.altKey) parts.push('Alt');
  if (event.shiftKey) parts.push('Shift');
  return [...parts, key].join('+');
}

/** Focus rules belong to each caller: quick sends may match inside the Composer. */
export function matchShortcut(event, binding) {
  if (!isShortcutEvent(event) || event.defaultPrevented) return false;
  const result = validateShortcut(binding);
  return result.valid && !!result.binding && shortcutFromEvent(event) === result.binding;
}

function sanitizePreferences(value, { migrateLegacy = false, migratePreHistory = false } = {}) {
  const result = defaultUserShortcuts();
  if (!value || typeof value !== 'object') return result;
  result.bossKeyTargets = normalizeBossKeyTargets(value.bossKeyTargets);
  const inputBindings = value.bindings && typeof value.bindings === 'object' ? value.bindings : {};
  const explicitActions = SHORTCUT_ACTIONS.filter(action => Object.hasOwn(inputBindings, action));
  const claimed = new Set();
  // Saved bindings take precedence over defaults (including swapped bindings).
  for (const action of explicitActions) {
    const validation = validateShortcut(inputBindings[action]);
    let binding = validation.valid ? validation.binding : '';
    if (migratePreHistory && action === 'closeWorkbench' && binding === 'Alt+W') continue;
    if (migrateLegacy && LEGACY_RECOMMENDED_BINDINGS[action]?.includes(binding)) binding = DEFAULT_BINDINGS[action];
    result.bindings[action] = claimed.has(binding) ? '' : binding;
    if (binding) claimed.add(binding);
  }
  for (const action of SHORTCUT_ACTIONS) {
    const oldCloseWorkbench = migratePreHistory && action === 'closeWorkbench'
      && normalizeShortcut(inputBindings[action]) === 'Alt+W';
    if (!oldCloseWorkbench && explicitActions.includes(action)) continue;
    if (claimed.has(DEFAULT_BINDINGS[action])) result.bindings[action] = '';
  }
  return result;
}

/**
 * Use the account snapshot once available. Legacy browser data can only initialize an empty account.
 * Exported separately for focused tests; production consumers use useUserShortcuts().
 */
export function createUserShortcutsState(auth, { storage = () => globalThis.localStorage, account = null } = {}) {
  const local = Vue.ref(null);
  const syncError = Vue.ref(false);
  const preferences = Vue.computed(() => sanitizePreferences(account?.preferences.value.shortcuts ?? local.value));
  let generation = 0;
  let latestWrite = 0;
  let importedGeneration = -1;
  const ownerId = Vue.ref(null);
  const scope = Vue.effectScope(true);
  scope.run(() => Vue.watch(
    [() => auth.isAuthenticated && auth.userId ? String(auth.userId) : null, () => auth.authGeneration],
    ([owner]) => {
      generation++;
      syncError.value = false;
      local.value = null;
      ownerId.value = owner;
      let value = null;
      try {
        if (owner) {
          const target = storage();
          const suffix = encodeURIComponent(owner);
          const current = target?.getItem(STORAGE_PREFIX + suffix);
          const previous = !current && target?.getItem(PRE_HISTORY_STORAGE_PREFIX + suffix);
          const legacy = !current && !previous && target?.getItem(LEGACY_STORAGE_PREFIX + suffix);
          value = JSON.parse(current || previous || legacy || 'null');
          if (value) local.value = sanitizePreferences(value, { migrateLegacy: !!legacy, migratePreHistory: !current });
          return;
        }
      } catch (_) {}
    },
    { immediate: true, flush: 'sync' },
  ));
  async function publish(next, importing = false) {
    const epoch = generation;
    const write = ++latestWrite;
    const revision = (account.preferences.value.shortcuts?.revision ?? 0) + 1;
    syncError.value = false;
    if (await account.saveShortcuts({ ...next, revision })) return;
    if (epoch !== generation || write !== latestWrite) return;
    // Another device may already have published its first snapshot. Never retry a stale write.
    await account.refresh();
    if (epoch === generation && write === latestWrite) {
      syncError.value = !importing || !account.preferences.value.shortcuts;
    }
  }
  if (account) scope.run(() => Vue.watch(
    [ownerId, local, account.ready, () => account.preferences.value.shortcuts],
    ([owner, legacy, ready, remote]) => {
      if (!owner || !ready || !legacy || remote || importedGeneration === generation) return;
      importedGeneration = generation;
      void publish(legacy, true);
    }, { immediate: true },
  ));
  const save = update => {
    if (!ownerId.value) return { ok: false, error: 'unauthenticated' };
    const next = {
      bindings: { ...preferences.value.bindings, ...update?.bindings },
      bossKeyTargets: update?.bossKeyTargets ?? preferences.value.bossKeyTargets,
    };
    for (const action of SHORTCUT_ACTIONS) {
      const validation = validateShortcut(next.bindings[action], next.bindings, action);
      if (!validation.valid) return { ok: false, action, ...validation };
      next.bindings[action] = validation.binding;
    }
    const sanitized = sanitizePreferences(next);
    if (account) {
      if (!account.ready.value) {
        void account.refresh();
        return { ok: false, error: 'sync' };
      }
      void publish(sanitized);
      return { ok: true };
    }
    try {
      const target = storage();
      if (!target) return { ok: false, error: 'storage' };
      target.setItem(STORAGE_PREFIX + encodeURIComponent(ownerId.value), JSON.stringify(sanitized));
    } catch (_) { return { ok: false, error: 'storage' }; }
    local.value = sanitized;
    return { ok: true };
  };
  return {
    syncError: Vue.readonly(syncError), preferences: Vue.readonly(preferences), ownerId: Vue.readonly(ownerId), save,
    reset: () => save({ bindings: DEFAULT_BINDINGS }),
    dispose: () => scope.stop(),
  };
}

/** Shared reactive { preferences: Ref, ownerId: Ref, save(patch), reset() }; save returns { ok, error? }. */
export function useUserShortcuts() {
  const auth = useAuthStore();
  if (!instances.has(auth)) instances.set(auth, createUserShortcutsState(auth, { account: useUserPreferences() }));
  return instances.get(auth);
}
