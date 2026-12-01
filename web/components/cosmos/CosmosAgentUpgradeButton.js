import CosmosUpgradeIcon from './CosmosUpgradeIcon.js';

export default {
  name: 'CosmosAgentUpgradeButton',
  components: { CosmosUpgradeIcon },
  props: {
    reason: { type: String, default: 'disconnected' },
  },
  emits: ['upgrade'],
  setup(props) {
    const btnRef = Vue.ref(null);
    const visible = Vue.computed(() => props.reason !== 'current' && props.reason !== 'versionUnknown');
    Vue.watch(visible, (nextVisible) => {
      if (!nextVisible && btnRef.value && document.activeElement === btnRef.value) {
        const card = btnRef.value.closest?.('.cosmos-hover-card');
        Vue.nextTick(() => {
          if (document.activeElement === document.body && card?.isConnected && !card.closest?.('[inert]') && !document.querySelector('.app-dialog-overlay')) {
            card.focus?.({ preventScroll: true });
          }
        });
      }
    }, { flush: 'pre' });
    return { btnRef, visible, statusId: `cosmos-upgrade-status-${Vue.useId()}` };
  },
  template: `
    <template v-if="visible">
      <!-- Keep the dialog opener focusable when confirmation changes eligibility. -->
      <button
        ref="btnRef"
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
