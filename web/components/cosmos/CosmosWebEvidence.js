export default {
  name: 'CosmosWebEvidence',
  props: {
    title: String,
    analysis: String,
    entries: { type: Array, required: true },
    selectedId: String,
    loading: Boolean,
    compact: Boolean,
  },
  emits: ['select', 'leave', 'reset', 'return-to-issue'],
  methods: {
    focusHeading() {
      this.$refs.heading?.focus();
    },
    focusEntry(id) {
      this.$refs.entries?.find((button) => button.dataset.evidenceId === id)?.focus();
    },
  },
  template: `
    <section class="cosmos-web-evidence" :class="{ 'is-compact': compact }"
      aria-labelledby="cosmos-web-evidence-title" @pointerdown.stop @wheel.stop>
      <div class="cosmos-web-evidence-content">
        <h2 id="cosmos-web-evidence-title" ref="heading" tabindex="-1" aria-describedby="cosmos-web-evidence-status">{{ title || $t('cosmos.evidence.title') }}</h2>
        <p id="cosmos-web-evidence-status" class="cosmos-web-evidence-status">{{ $t('cosmos.evidence.hypothesis') }}</p>
        <p>{{ analysis }}</p>
        <p class="cosmos-web-evidence-note">{{ $t('cosmos.evidence.legend') }}</p>
        <p v-if="!entries.length" role="status">{{ $t('cosmos.evidence.empty') }}</p>
        <ul v-else class="cosmos-web-evidence-list" :aria-label="$t('cosmos.evidence.citations')">
          <li v-for="entry in entries" :key="entry.id">
            <button ref="entries" type="button" class="btn-ghost cosmos-web-evidence-entry"
              :data-evidence-id="entry.id" :aria-expanded="selectedId === entry.id" @click="$emit('select', entry.id)">
              <span>{{ entry.title || $t('cosmos.evidence.untitled') }}</span>
              <small>{{ $t(entry.onMap ? 'cosmos.evidence.onMap' : loading ? 'cosmos.evidence.loadingMap' : 'cosmos.evidence.offMap') }}</small>
            </button>
            <div v-if="selectedId === entry.id" class="cosmos-web-evidence-detail">
              <p v-if="entry.source" class="cosmos-web-evidence-note">{{ entry.source }}</p>
              <p>{{ entry.summary || $t('cosmos.evidence.noSummary') }}</p>
            </div>
          </li>
        </ul>
      </div>
      <div class="cosmos-web-evidence-actions">
        <button type="button" class="btn-ghost" @click="$emit('return-to-issue')">{{ $t('cosmos.evidence.returnToIssue') }}</button>
        <button type="button" class="btn-ghost" @click="$emit('reset')">{{ $t('cosmos.evidence.reset') }}</button>
        <button type="button" class="btn-ghost" @click="$emit('leave')">{{ $t('cosmos.evidence.leave') }}</button>
      </div>
    </section>
  `,
};
