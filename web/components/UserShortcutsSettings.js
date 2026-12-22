import BossKeySettings from './BossKeySettings.js';
import { DEFAULT_BINDINGS, SHORTCUT_ACTIONS, useUserShortcuts, shortcutFromEvent, isShortcutEvent, validateShortcut } from '../utils/user-shortcuts.js';

export default {
  name: 'UserShortcutsSettings',
  components: { BossKeySettings },
  setup() {
    const { preferences, ownerId, syncError, save, reset } = useUserShortcuts();
    const recording = Vue.ref('');
    const error = Vue.ref(null);
    const suggestions = DEFAULT_BINDINGS;
    Vue.watch(ownerId, () => { recording.value = ''; error.value = null; }, { flush: 'sync' });
    function persist(patch, action = '') {
      const result = save(patch);
      error.value = result.ok ? null : { ...result, action };
      return result.ok;
    }
    function record(event, action) {
      if (recording.value !== action) return;
      if (event.key === 'Tab') { recording.value = ''; return; }
      event.preventDefault();
      event.stopPropagation();
      if (event.key === 'Escape') { recording.value = ''; return; }
      if (!isShortcutEvent(event) || ['Control', 'Meta', 'Alt', 'Shift'].includes(event.key)) return;
      const binding = shortcutFromEvent(event);
      const validation = binding ? validateShortcut(binding, preferences.value.bindings, action) : { valid: false, error: 'invalid' };
      if (!validation.valid) { error.value = { ...validation, action }; return; }
      if (persist({ bindings: { [action]: binding } }, action)) recording.value = '';
    }
    function resetAll() {
      recording.value = '';
      const result = reset();
      error.value = result.ok ? null : result;
    }
    return { preferences, ownerId, syncError, recording, error, actions: SHORTCUT_ACTIONS, suggestions, persist, record, resetAll };
  },
  template: `
    <section class="user-shortcuts-settings" aria-labelledby="user-shortcuts-title">
      <h3 id="user-shortcuts-title">{{ $t('userShortcuts.title') }}</h3>
      <p v-if="syncError" class="user-shortcuts-error" role="alert">{{ $t('userShortcuts.error.sync') }}</p>
      <div v-for="action in actions" :key="action" class="user-shortcuts-row">
        <div class="user-shortcuts-label">
          <span :id="'shortcut-label-' + action">{{ $t('userShortcuts.action.' + action) }}</span>
          <small>{{ $t('userShortcuts.suggestion', { binding: suggestions[action] }) }}</small>
        </div>
        <div class="user-shortcuts-controls">
          <button type="button" class="btn-secondary user-shortcuts-record" :class="{ recording: recording === action }"
            :disabled="!ownerId" :aria-labelledby="'shortcut-label-' + action + ' shortcut-value-' + action"
            :aria-pressed="recording === action"
            @click="recording = action; error = null" @keydown="record($event, action)"
            @blur="recording = ''">
            <span :id="'shortcut-value-' + action">{{ recording === action ? $t('userShortcuts.recording') : (preferences.bindings[action] || $t('userShortcuts.unbound')) }}</span>
          </button>
          <button type="button" class="btn-ghost" :disabled="!preferences.bindings[action] || !ownerId"
            :aria-label="$t('userShortcuts.clearAction', { action: $t('userShortcuts.action.' + action) })"
            @click="persist({ bindings: { [action]: '' } }, action)">{{ $t('userShortcuts.clear') }}</button>
        </div>
        <p v-if="error && error.action === action" class="user-shortcuts-error" role="alert">
          {{ $t('userShortcuts.error.' + error.error, { action: $t('userShortcuts.action.' + error.conflict) }) }}
        </p>
        <BossKeySettings v-if="action === 'bossKey'" />
      </div>
      <p v-if="error && !error.action" class="user-shortcuts-error" role="alert">{{ $t('userShortcuts.error.' + error.error) }}</p>
      <button type="button" class="btn-secondary" :disabled="!ownerId" @click="resetAll">{{ $t('userShortcuts.reset') }}</button>
    </section>
  `,
};
