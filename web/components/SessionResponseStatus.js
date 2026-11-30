export default {
  name: 'SessionResponseStatus',
  props: { items: { type: Array, default: () => [] } },
  template: `
    <div class="session-response-status" role="status" aria-atomic="false">
      <div v-for="item in items" :key="item.key" class="session-response-status-line" :class="{ 'is-failure': item.failed }">
        <span><template v-if="item.prompt"><q>{{ item.prompt }}</q> · </template>{{ $t('yeaft.queryProgress.waiting.' + item.kind, { name: item.label }) }}</span>
      </div>
    </div>
  `,
};
