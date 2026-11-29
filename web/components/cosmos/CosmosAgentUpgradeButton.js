export default {
  name: 'CosmosAgentUpgradeButton',
  props: {
    reason: { type: String, required: true },
  },
  emits: ['upgrade'],
  template: `
    <div class="cosmos-upgrade-row">
      <button type="button" class="cosmos-upgrade-button" :disabled="Boolean(reason)" @click="$emit('upgrade')">
        {{ $t('cosmos.upgrade.single') }}
      </button>
      <span v-if="reason" class="cosmos-upgrade-status" role="status">{{ $t('cosmos.upgrade.' + reason) }}</span>
    </div>
  `,
};
