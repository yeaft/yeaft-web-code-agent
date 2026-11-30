export default {
  name: 'CosmosAgentUpgradeButton',
  props: {
    reason: { type: String, default: 'disconnected' },
  },
  emits: ['upgrade'],
  setup() {
    return { statusId: `cosmos-upgrade-status-${Vue.useId()}` };
  },
  template: `
    <div class="cosmos-upgrade-row">
      <!-- Keep the dialog opener focusable when confirmation changes eligibility. -->
      <button type="button" class="cosmos-upgrade-button" :aria-disabled="Boolean(reason)" :aria-describedby="reason ? statusId : null" @click="!reason && $emit('upgrade')">
        {{ $t('cosmos.upgrade.single') }}
      </button>
      <span v-if="reason" :id="statusId" class="cosmos-upgrade-status" role="status">{{ $t('cosmos.upgrade.' + reason) }}</span>
    </div>
  `,
};
