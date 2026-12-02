import NavigationIcon from './NavigationIcon.js';
import SessionCreateModal from './SessionCreateModal.js';
import SettingsPanel from './SettingsPanel.js';
import UnifiedSessionList from './UnifiedSessionList.js';

export default {
  name: 'BossKeyCover',
  components: { NavigationIcon, SessionCreateModal, SettingsPanel, UnifiedSessionList },
  props: { store: { type: Object, required: true } },
  emits: ['select'],
  setup() {
    const settingsOpen = Vue.ref(false);
    const createOpen = Vue.ref(false);
    const loading = Vue.ref(null);
    Vue.onMounted(() => loading.value?.focus());
    return { settingsOpen, createOpen, loading };
  },
  template: `
    <div class="boss-key-cover" :class="{ 'cosmos-settings-surface': store.uiMode === 'cosmos' }"
      :data-planet-theme="store.uiMode === 'cosmos' ? 'system' : undefined">
      <aside class="boss-key-cover-sidebar">
        <header class="boss-key-cover-header">
          <span>{{ $t('sidebar.surface.sessions') }}</span>
          <button type="button" class="btn-ghost" :disabled="store.sidebarSessionCatalogLoading || !store.agents.some(agent => agent.online)"
            :aria-label="$t('sidebar.sessions.newChat')" :title="$t('sidebar.sessions.newChat')" @click="createOpen = true"><NavigationIcon name="add" /></button>
          <button type="button" class="btn-ghost" :aria-label="$t('chat.sidebar.settings')"
            :title="$t('chat.sidebar.settings')" @click="settingsOpen = true"><NavigationIcon name="settings" /></button>
        </header>
        <UnifiedSessionList select-only :sessions="store.sidebarSessionCatalog" :agents="store.agents"
          :project-store="store" :loading="store.sidebarSessionCatalogLoading" @select="$emit('select', $event)" />
      </aside>
      <main class="boss-key-cover-main" ref="loading" tabindex="-1">
        <div class="session-loading-content" role="status">
          <span class="session-loading-spinner" aria-hidden="true"></span>
          <span>{{ $t('common.loading') }}</span>
        </div>
      </main>
      <SettingsPanel v-if="settingsOpen" visible :planet-theme="store.uiMode === 'cosmos' ? 'system' : null"
        @close="settingsOpen = false" />
      <SessionCreateModal v-if="createOpen" @close="createOpen = false" @created="createOpen = false" />
    </div>
  `,
};
