import CosmosWebIntelligenceIssue from './CosmosWebIntelligenceIssue.js';
import CosmosWebIntelligenceSettings from './CosmosWebIntelligenceSettings.js';

export default {
  name: 'CosmosWebIntelligenceArchive',
  components: { CosmosWebIntelligenceIssue, CosmosWebIntelligenceSettings },
  props: { store: { type: Object, required: true } },
  emits: ['legacy'],
  data() {
    return { panel: 'archive', periods: ['day', 'week', 'month'], alertsOnly: false, saved: false, refreshTimer: null };
  },
  computed: {
    archive() { return this.store.intelligenceArchive; },
    issue() { return this.store.intelligenceIssue; },
    period() { return this.store.intelligencePeriod; },
    busy() { return Boolean(this.store.intelligenceAction); },
    liveIds() { return new Set([...(this.store.graph?.nodes || []).map(n => n.clusterId), ...(this.store.feedItems || []).map(i => i.id)]); },
    history() {
      return (this.archive?.issues || []).filter((entry) => entry.period === this.period && (!this.alertsOnly || entry.alert));
    },
    hasCurrentIssue() {
      return this.archive?.issues.some((entry) => entry.period === this.period && entry.date === this.archive.today);
    },
    phase() { return this.archive?.states?.[this.period] || this.archive?.state || 'idle'; },
    canGenerate() {
      return this.archive?.settings.agentId && !this.hasCurrentIssue && !['offline', 'running', 'empty'].includes(this.phase);
    },
  },
  watch: {
    phase: {
      immediate: true,
      handler(phase) {
        clearInterval(this.refreshTimer);
        this.refreshTimer = phase === 'running' ? setInterval(() => {
          if (!this.store.intelligenceLoading && !this.busy) void this.refresh();
        }, 8000) : null;
      },
    },
  },
  beforeUnmount() { clearInterval(this.refreshTimer); },
  methods: {
    openNews(id) {
      this.store.closeDailyBriefing();
      this.store.openClusterReader(id, { tab: 'article', expanded: true });
    },
    show(panel) {
      this.panel = panel;
      this.saved = false;
      this.$nextTick(() => this.$refs.panelHeading?.focus());
    },
    async selectIssue(id) {
      this.panel = 'archive';
      await this.store.selectIntelligenceIssue(id);
      if (this.store.intelligenceIssueId !== id || this.panel !== 'archive') return;
      this.$nextTick(() => (this.$refs.article?.$refs.headline || this.$refs.issueError)?.focus());
    },
    async save(settings) {
      this.saved = false;
      this.saved = await this.store.saveIntelligenceSettings(settings);
    },
    refresh() { return this.store.fetchIntelligenceArchive({ selectLatest: true }); },
    hasIssue(id) { return this.archive?.issues.some((entry) => entry.id === id); },
    async generate() {
      if (await this.store.generateIntelligence(this.period, { retry: this.phase === 'failed' }) && this.panel === 'archive') {
        this.$nextTick(() => this.$refs.article?.$refs.headline?.focus());
      }
    },
    async removeWatch(id) {
      if (await this.store.removeIntelligenceWatch(id) && this.panel === 'watchlist') this.$refs.panelHeading?.focus();
    },
  },
  template: `
    <div class="cw-intel">
      <nav class="cw-intel-nav" :aria-label="$t('cosmos.web.intelligence.title')">
        <button v-for="view in ['archive', 'watchlist', 'settings']" :key="view" type="button" class="cw-text-btn"
          :aria-current="panel === view ? 'page' : undefined" :disabled="view !== 'archive' && !archive" @click="show(view)">
          {{ $t('cosmos.web.intelligence.' + view) }}
        </button>
      </nav>

      <div v-if="store.intelligenceActionError" class="cw-intel-message cw-intel-error" role="alert">
        <strong>{{ $t('cosmos.web.intelligence.actionError') }}</strong> {{ store.intelligenceActionError === 'settingsConflict' ? $t('cosmos.web.intelligence.settingsConflict') : store.intelligenceActionError }}
      </div>
      <div v-if="store.intelligenceArchiveError" class="cw-intel-message cw-intel-error" role="alert">
        <p>{{ $t('cosmos.web.intelligence.archiveError') }}</p>
        <button type="button" class="cw-btn cw-btn-subtle" :disabled="busy || store.intelligenceLoading" @click="refresh">{{ $t('cosmos.web.action.retry') }}</button>
      </div>
      <p v-if="store.intelligenceLoading && !archive" role="status" class="cw-intel-message">{{ $t('common.loading') }}</p>

      <section v-if="panel === 'archive'" class="cw-intel-archive">
        <h3 ref="panelHeading" class="cw-intel-sr-only" tabindex="-1">{{ $t('cosmos.web.intelligence.archive') }}</h3>
        <div v-if="archive" class="cw-intel-edition">
          <div class="cw-intel-periods" role="group" :aria-label="$t('cosmos.web.intelligence.editions')">
            <button v-for="value in periods" :key="value" type="button" class="cw-text-btn" :aria-pressed="value === period"
              @click="store.selectIntelligencePeriod(value)">{{ $t('cosmos.web.intelligence.period.' + value) }}</button>
          </div>
          <button type="button" class="cw-text-btn cw-intel-history-jump" @click="$refs.historyHeading.focus()">
            {{ $t('cosmos.web.intelligence.history') }} <span aria-hidden="true">↓</span>
          </button>
          <div class="cw-intel-generation">
            <span v-if="store.intelligenceAction === 'generate' || phase === 'running'" role="status">{{ $t('cosmos.web.intelligence.phase.running') }}</span>
            <span v-else-if="!hasCurrentIssue && ['offline', 'empty', 'failed'].includes(phase)" role="status">
              {{ $t('cosmos.web.intelligence.phase.' + phase) }}
            </span>
            <button v-if="canGenerate" type="button" class="cw-btn cw-btn-primary" :disabled="busy || store.intelligenceLoading"
              @click="generate">{{ $t(phase === 'failed' ? 'cosmos.web.intelligence.retryGeneration' : 'cosmos.web.intelligence.generate') }}</button>
            <button v-else-if="!archive.settings.agentId" type="button" class="cw-btn cw-btn-subtle" @click="show('settings')">
              {{ $t('cosmos.web.intelligence.configure') }}</button>
            <button type="button" class="cw-text-btn" @click="refresh" :disabled="store.intelligenceLoading || busy">{{ $t('cosmos.web.intelligence.refresh') }}</button>
          </div>
        </div>
        <div class="cw-intel-layout" :class="{ 'has-history': archive }">
          <div class="cw-intel-reading">
            <p v-if="store.intelligenceIssueLoading" role="status" class="cw-intel-message">{{ $t('cosmos.web.intelligence.loadingIssue') }}</p>
            <div v-else-if="store.intelligenceIssueError" ref="issueError" class="cw-intel-message cw-intel-error" tabindex="-1" role="alert">
              <p>{{ $t('cosmos.web.intelligence.issueError') }}</p>
              <button type="button" class="cw-btn cw-btn-subtle" @click="selectIssue(store.intelligenceIssueId)">{{ $t('cosmos.web.action.retry') }}</button>
            </div>
            <template v-else-if="issue">
              <div v-if="store.intelligenceReadError" class="cw-intel-message cw-intel-error" role="alert">
                {{ $t('cosmos.web.intelligence.readError') }}
                <button type="button" class="cw-btn cw-btn-subtle" @click="store.markIntelligenceRead(issue.id)">{{ $t('cosmos.web.action.retry') }}</button>
              </div>
              <CosmosWebIntelligenceIssue :key="issue.id" ref="article" :issue="issue" :watches="archive?.watches" :busy="busy || !archive"
                :live-ids="liveIds" @open="openNews" @watch="store.addIntelligenceWatch" @stars="store.viewIntelligenceInStars" />
            </template>
            <p v-else-if="archive && !store.intelligenceLoading" class="cw-intel-message">{{ $t('cosmos.web.intelligence.noEditions') }}</p>
          </div>
          <aside v-if="archive" class="cw-intel-history" aria-labelledby="cw-intel-history">
            <h4 id="cw-intel-history" ref="historyHeading" tabindex="-1">{{ $t('cosmos.web.intelligence.history') }}</h4>
            <label class="cw-intel-check"><input type="checkbox" v-model="alertsOnly"> {{ $t('cosmos.web.intelligence.alertsOnly') }}</label>
            <ul v-if="history.length">
              <li v-for="entry in history" :key="entry.id">
                <button type="button" :aria-current="entry.id === store.intelligenceIssueId ? 'true' : undefined" @click="selectIssue(entry.id)">
                  <span class="cw-intel-meta">
                    <time :datetime="entry.date">{{ entry.date }}</time>
                    <span v-if="!entry.read" class="cw-intel-unread">{{ $t('cosmos.web.intelligence.unread') }}</span>
                    <span v-if="entry.alert" class="cw-intel-alert">{{ $t('cosmos.web.intelligence.alert') }}</span>
                  </span>
                  <span>{{ entry.headline }}</span>
                </button>
              </li>
            </ul>
            <p v-else class="cw-intel-note">{{ $t(alertsOnly ? 'cosmos.web.intelligence.noAlerts' : 'cosmos.web.intelligence.noHistory') }}</p>
          </aside>
        </div>
        <button type="button" class="cw-text-btn cw-intel-legacy" @click="$emit('legacy')">{{ $t('cosmos.web.intelligence.legacy') }}</button>
      </section>

      <section v-else-if="panel === 'watchlist' && archive" class="cw-intel-panel">
        <h3 ref="panelHeading" tabindex="-1">{{ $t('cosmos.web.intelligence.watchlist') }}</h3>
        <p class="cw-intel-note">{{ $t('cosmos.web.intelligence.watchlistIntro') }}</p>
        <p v-if="!archive.watches?.length" class="cw-intel-message">{{ $t('cosmos.web.intelligence.noWatches') }}</p>
        <ul v-else class="cw-intel-watches">
          <li v-for="watch in archive.watches" :key="watch.id" class="cw-intel-entry">
            <div class="cw-intel-meta">
              <time :datetime="watch.date">{{ watch.date }}</time>
              <span>{{ $t('cosmos.web.intelligence.watchStatus.' + watch.status) }}</span>
              <span>{{ $t('cosmos.web.intelligence.horizon', { days: watch.horizonDays }) }}</span>
            </div>
            <h4>{{ watch.claim }}</h4>
            <p>{{ watch.reason }}</p>
            <dl class="cw-intel-context">
              <div><dt>{{ $t('cosmos.web.intelligence.support') }}</dt><dd>{{ watch.support }}</dd></div>
              <div><dt>{{ $t('cosmos.web.intelligence.counter') }}</dt><dd>{{ watch.counter }}</dd></div>
            </dl>
            <details v-if="watch.updates?.length" class="cw-intel-watch-updates">
              <summary>{{ $t('cosmos.web.intelligence.updates') }}</summary>
              <ol>
                <li v-for="(entry, index) in watch.updates" :key="index">
                  <div class="cw-intel-meta">
                    <time :datetime="entry.date">{{ entry.date }}</time>
                    <span>{{ $t('cosmos.web.intelligence.watchStatus.' + entry.status) }}</span>
                  </div>
                  <p>{{ entry.reason }}</p>
                  <button v-if="hasIssue(entry.issueId)" type="button" class="cw-text-btn" @click="selectIssue(entry.issueId)">
                    {{ $t('cosmos.web.intelligence.openIssue') }}
                  </button>
                </li>
              </ol>
            </details>
            <div class="cw-intel-watch-actions">
              <button v-if="hasIssue(watch.issueId)" type="button" class="cw-text-btn" @click="selectIssue(watch.issueId)">
                {{ $t('cosmos.web.intelligence.originIssue') }}</button>
              <button type="button" class="cw-text-btn cw-intel-error" :disabled="busy" @click="removeWatch(watch.id)">
                {{ $t('cosmos.web.intelligence.removeWatch') }}</button>
            </div>
          </li>
        </ul>
      </section>

      <section v-else-if="panel === 'settings' && archive" class="cw-intel-panel">
        <h3 ref="panelHeading" tabindex="-1">{{ $t('cosmos.web.intelligence.settings') }}</h3>
        <CosmosWebIntelligenceSettings :settings="archive.settings" :agents="archive.agents" :projects="archive.projects" :busy="busy" @save="save" />
        <p v-if="saved" role="status" class="cw-intel-note">{{ $t('cosmos.web.intelligence.saved') }}</p>
      </section>
    </div>`,
};
