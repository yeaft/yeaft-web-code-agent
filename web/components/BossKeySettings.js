import ModernSelect from './ModernSelect.js';
import { useChatStore } from '../stores/chat.js';
import { recentBossKeyAgents, sameBossKeyRoute } from '../utils/boss-key.js';
import { useUserShortcuts } from '../utils/user-shortcuts.js';

export default {
  name: 'BossKeySettings',
  components: { ModernSelect },
  setup() {
    const store = useChatStore();
    const { preferences, ownerId, save } = useUserShortcuts();
    const error = Vue.ref('');
    Vue.watch(ownerId, () => { error.value = ''; }, { flush: 'sync' });
    const targets = Vue.computed(() => preferences.value.bossKeyTargets);
    const now = Vue.ref(Date.now());
    let activityTimer;
    Vue.onMounted(() => { activityTimer = setInterval(() => { now.value = Date.now(); }, 60_000); });
    Vue.onUnmounted(() => clearInterval(activityTimer));
    const rows = Vue.computed(() => {
      if (store.sidebarSessionCatalogLoading) return [];
      const catalog = store.sidebarSessionCatalog;
      const active = recentBossKeyAgents(catalog, now.value);
      const agents = new Map(store.agents.filter(agent => active.has(agent.id))
        .map(agent => [agent.id, { id: agent.id, name: agent.name, sessions: [] }]));
      for (const session of catalog) {
        const agentId = session.routeRef?.agentId;
        if (!active.has(agentId) || !session.catalogKey || session.hidden) continue;
        if (!agents.has(agentId)) agents.set(agentId, { id: agentId, name: session.agentName, sessions: [] });
        agents.get(agentId).sessions.push(session);
      }
      const configured = targets.value.flatMap((route, rank) => {
        const agent = agents.get(route.agentId);
        if (!agent) return [];
        agents.delete(route.agentId);
        return [{ ...agent, rank, route, selected: agent.sessions.find(row => sameBossKeyRoute(row.routeRef, route))?.catalogKey ?? null }];
      });
      configured.forEach((row, i) => {
        row.upRank = configured[i - 1]?.rank;
        row.downRank = configured[i + 1]?.rank;
      });
      return [...configured, ...[...agents.values()].sort((a, b) => (a.name || a.id).localeCompare(b.name || b.id))]
        .map(agent => ({
          ...agent, name: agent.name || agent.id,
          options: agent.sessions.map(row => ({ value: row.catalogKey, label: row.title || row.routeRef.sessionId, sublabel: row.workDir })),
        }));
    });
    function persist(next) {
      const result = save({ bossKeyTargets: next });
      error.value = result.ok ? '' : result.error;
    }
    function choose(row, key) {
      if (store.sidebarSessionCatalogLoading) return;
      const route = store.sidebarSessionCatalog.find(session => session.catalogKey === key
        && !session.hidden && session.routeRef?.agentId === row.id)?.routeRef;
      if (!route) return;
      const next = [...targets.value];
      if (row.rank == null) next.push(route);
      else next[row.rank] = route;
      persist(next);
    }
    function move(index, neighbor) {
      if (neighbor == null) return;
      const next = [...targets.value];
      // Swap visible neighbors without re-ranking any hidden target.
      [next[index], next[neighbor]] = [next[neighbor], next[index]];
      persist(next);
    }
    function clear(id) { persist(targets.value.filter(route => route.agentId !== id)); }
    return { store, ownerId, rows, error, choose, move, clear };
  },
  template: `
    <div class="boss-key-settings">
      <p class="sp-desc">{{ $t('userShortcuts.bossKey.description') }}</p>
      <div v-if="!rows.length" class="sp-desc" role="status">{{ $t(store.sidebarSessionCatalogLoading ? 'common.loading' : 'userShortcuts.bossKey.empty') }}</div>
      <ul v-else class="boss-key-targets">
        <li v-for="row in rows" :key="row.id" class="boss-key-target">
          <span class="boss-key-agent" :title="row.name">
            <span v-if="row.route" class="boss-key-rank" :title="$t('userShortcuts.bossKey.priority')">{{ row.rank + 1 }}.</span>
            {{ row.name }}
          </span>
          <ModernSelect :model-value="row.selected" :options="row.options" searchable
            :aria-label="$t('userShortcuts.bossKey.target', { agent: row.name })"
            :placeholder="$t(row.route ? 'userShortcuts.bossKey.unavailable' : 'userShortcuts.bossKey.none')"
            :disabled="!ownerId || store.sidebarSessionCatalogLoading || !row.options.length" @change="choose(row, $event)" />
          <span v-if="row.route" class="boss-key-order">
            <button type="button" class="btn-ghost" :disabled="!ownerId || row.upRank == null"
              :title="$t('userShortcuts.bossKey.up', { agent: row.name })" :aria-label="$t('userShortcuts.bossKey.up', { agent: row.name })"
              @click="move(row.rank, row.upRank)">↑</button>
            <button type="button" class="btn-ghost" :disabled="!ownerId || row.downRank == null"
              :title="$t('userShortcuts.bossKey.down', { agent: row.name })" :aria-label="$t('userShortcuts.bossKey.down', { agent: row.name })"
              @click="move(row.rank, row.downRank)">↓</button>
            <button type="button" class="btn-ghost" :disabled="!ownerId"
              :aria-label="$t('userShortcuts.bossKey.clear', { agent: row.name })" @click="clear(row.id)">{{ $t('userShortcuts.clear') }}</button>
          </span>
        </li>
      </ul>
      <p v-if="error" class="user-shortcuts-error" role="alert">{{ $t('userShortcuts.error.' + error) }}</p>
    </div>
  `,
};
