import CosmosUpgradeIcon from './CosmosUpgradeIcon.js';

export default {
  name: 'CosmosAgentUpgradeButton',
  components: { CosmosUpgradeIcon },
  props: {
    reason: { type: String, default: 'disconnected' },
  },
  emits: ['upgrade'],
  setup() {
    return { statusId: `cosmos-upgrade-status-${Vue.useId()}` };
  },
  template: `
    <template v-if="reason !== 'current' && reason !== 'versionUnknown'">
      <!-- Keep the dialog opener focusable when confirmation changes eligibility. -->
      <button
        type="button"
        class="cosmos-upgrade-button cosmos-upgrade-inline-btn"
        :aria-disabled="Boolean(reason)"
        :aria-describedby="reason ? statusId : null"
        @click="!reason && $emit('upgrade')"
      >
        <CosmosUpgradeIcon />
        <span>{{ $t('cosmos.upgrade.single') }}</span>
      </button>
      <span v-if="reason" :id="statusId" class="cosmos-upgrade-status cosmos-hover-upgrade-status" role="status">{{ $t('cosmos.upgrade.' + reason) }}</span>
    </template>
  `,
};
