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
    const manageSaved = Vue.ref(false);
    Vue.watch(ownerId, () => { manageSaved.value = false; }, { flush: 'sync' });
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
    const hasInactiveSavedTargets = Vue.computed(() => !store.sidebarSessionCatalogLoading
      && targets.value.length > rows.value.filter(row => row.route).length);
    const savedRows = Vue.computed(() => {
      if (!manageSaved.value || store.sidebarSessionCatalogLoading) return [];
      const agents = new Map(store.sidebarSessionCatalog.map(row => [row.routeRef?.agentId, row.agentName]));
      for (const agent of store.agents) if (agent.name) agents.set(agent.id, agent.name);
      return targets.value.map((route, rank) => ({ route, rank, name: agents.get(route.agentId) || route.agentId }));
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
      if (neighbor == null || neighbor < 0 || neighbor >= targets.value.length) return;
      const next = [...targets.value];
      // Swapping visible neighbors keeps any hidden target at its saved rank.
      [next[index], next[neighbor]] = [next[neighbor], next[index]];
      persist(next);
    }
    function clear(id) { persist(targets.value.filter(route => route.agentId !== id)); }
    return { store, ownerId, rows, error, hasInactiveSavedTargets, manageSaved, savedRows, choose, move, clear };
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
      <details v-if="hasInactiveSavedTargets" class="boss-key-saved" @toggle="manageSaved = $event.target.open">
        <summary>{{ $t('userShortcuts.bossKey.manageSaved') }}</summary>
        <ul class="boss-key-targets">
          <li v-for="entry in savedRows" :key="entry.route.agentId" class="boss-key-saved-target">
            <span class="boss-key-agent">{{ entry.rank + 1 }}. {{ entry.name }}</span>
            <span class="boss-key-order">
              <button type="button" class="btn-ghost" :disabled="!ownerId || entry.rank === 0"
                :aria-label="$t('userShortcuts.bossKey.up', { agent: entry.name })" @click="move(entry.rank, entry.rank - 1)">↑</button>
              <button type="button" class="btn-ghost" :disabled="!ownerId || entry.rank === savedRows.length - 1"
                :aria-label="$t('userShortcuts.bossKey.down', { agent: entry.name })" @click="move(entry.rank, entry.rank + 1)">↓</button>
              <button type="button" class="btn-ghost" :disabled="!ownerId"
                :aria-label="$t('userShortcuts.bossKey.clear', { agent: entry.name })" @click="clear(entry.route.agentId)">{{ $t('userShortcuts.clear') }}</button>
            </span>
          </li>
        </ul>
      </details>
      <p v-if="error" class="user-shortcuts-error" role="alert">{{ $t('userShortcuts.error.' + error) }}</p>
    </div>
  `,
};
