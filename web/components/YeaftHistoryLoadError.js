export default {
  name: 'YeaftHistoryLoadError',
  props: {
    error: { type: String, required: true },
    hasMessages: { type: Boolean, default: false },
  },
  emits: ['retry'],
  computed: {
    messageKey() {
      if (this.error === 'history_payload_too_large') return 'yeaft.historyLoad.tooLarge';
      if (this.error === 'history_load_timeout') return this.hasMessages
        ? 'yeaft.historyLoad.refreshTimeout' : 'yeaft.historyLoad.timeout';
      return 'yeaft.historyLoad.error';
    },
  },
  template: `
    <div class="yeaft-history-load-error" :class="{ 'has-messages': hasMessages }" role="alert">
      <span>{{ $t(messageKey) }}</span>
      <button type="button" class="btn-secondary" @click="$emit('retry')">{{ $t('yeaft.historyLoad.retry') }}</button>
    </div>
  `,
};
