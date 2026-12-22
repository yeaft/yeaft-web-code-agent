export default {
  name: 'SessionTurnRetryButton',
  props: { retry: { type: Object, required: true } },
  emits: ['retry'],
  computed: {
    label() {
      return this.$t('yeaft.turnRetry.' + (this.retry.pending ? 'retrying'
        : this.retry.interruption ? 'continueExecution' : 'retryExecution'));
    },
  },
  template: `
    <button type="button" class="btn-ghost yeaft-execution-retry"
      :data-retry-turn-id="retry.turnId" :disabled="retry.pending" :aria-busy="retry.pending ? 'true' : undefined"
      :class="{ 'is-continue': retry.interruption }" :aria-label="label"
      :title="label" @click="$emit('retry', retry)">
      <template v-if="retry.interruption">{{ label }}</template>
      <svg v-else viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M17.65 6.35A7.958 7.958 0 0 0 12 4a8 8 0 1 0 7.74 10h-2.08A6 6 0 1 1 12 6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z"/></svg>
    </button>
    <span v-if="retry.retryError" role="status">{{ $t('yeaft.turnRetry.' + (['offline', 'timeout'].includes(retry.retryError) ? retry.retryError : 'rejected')) }}</span>
  `,
};
