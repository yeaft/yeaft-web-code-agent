import SessionTurnRetryButton from './SessionTurnRetryButton.js';

export default {
  name: 'SessionResponseStatus',
  components: { SessionTurnRetryButton },
  emits: ['retry'],
  props: { items: { type: Array, default: () => [] } },
  template: `
    <div class="session-response-status" role="status" aria-atomic="false">
      <div v-for="item in items" :key="item.key" class="session-response-status-line" :class="{ 'is-failure': item.failed }">
        <span><template v-if="item.prompt"><q>{{ item.prompt }}</q> · </template><template v-if="item.resumeUnavailable">{{ $t('yeaft.turnRetry.' + item.resumeUnavailable) }}</template><template v-else-if="item.kind">{{ $t('yeaft.queryProgress.waiting.' + item.kind, { name: item.label }) }}</template></span>
        <SessionTurnRetryButton v-if="item.retry" :retry="item.retry" @retry="$emit('retry', $event)" />
      </div>
    </div>
  `,
};
