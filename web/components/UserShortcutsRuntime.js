import SessionCreateModal from './SessionCreateModal.js';
import { matchShortcut, useUserShortcuts } from '../utils/user-shortcuts.js';
import { handleGlobalShortcut, isGlobalShortcutFocusBlocked } from '../utils/global-shortcuts.js';
import { workbenchRouteKey } from '../utils/workbench-route.js';

/** App-owned keyboard listener; session creation reuses the standard provider/Agent picker. */
export default {
  name: 'UserShortcutsRuntime',
  components: { SessionCreateModal },
  emits: ['boss-key'],
  props: { moveSession: Function },
  template: `
    <SessionCreateModal v-if="sessionCreateOpen" :initial-agent-id="sessionCreateAgentId"
      @close="sessionCreateOpen = false" @created="sessionCreateOpen = false" />
  `,
  setup(props, { emit }) {
    const store = window.Pinia.useChatStore();
    const auth = window.Pinia.useAuthStore();
    const { preferences, ownerId } = useUserShortcuts();
    const sessionCreateOpen = Vue.ref(false);
    const sessionCreateAgentId = Vue.ref(null);
    Vue.watch([ownerId, () => store.currentAgent, () => store.currentView, () => store.digitalPersonOpen], () => {
      sessionCreateOpen.value = false;
    }, { flush: 'sync' });
    const execute = action => {
      if (action === 'newSession') {
        sessionCreateAgentId.value = store.currentAgent;
        sessionCreateOpen.value = true;
        return true;
      }
      if (action === 'closeWorkbench') {
        if (!store.workbenchExpanded) return false;
        store.toggleWorkbench();
        return true;
      }
      // The mounted WorkbenchPanel acknowledges the exact route synchronously.
      const detail = { capabilityId: action, routeKey: workbenchRouteKey(store.activeSessionRoute), accepted: false };
      window.dispatchEvent(new CustomEvent('workbench-open-capability', { detail }));
      return detail.accepted;
    };
    const onKeydown = event => handleGlobalShortcut(event, {
      preferences: preferences.value, store, auth, execute,
    });
    const onNavigationKey = event => {
      if (!ownerId.value || event.target?.closest?.('.user-shortcuts-record.recording')) return;
      const { bindings, bossKeyTargets } = preferences.value;
      if (matchShortcut(event, bindings.bossKey)) {
        // Unlike ordinary shortcuts, the Boss key also works from editors and dialogs.
        event.preventDefault();
        event.stopImmediatePropagation();
        sessionCreateOpen.value = false;
        emit('boss-key', bossKeyTargets);
        return;
      }
      const step = matchShortcut(event, bindings.previousSession) ? -1 : matchShortcut(event, bindings.nextSession) ? 1 : 0;
      if (!step || isGlobalShortcutFocusBlocked(event) || !props.moveSession?.(step)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    Vue.onMounted(() => {
      window.addEventListener('keydown', onNavigationKey, true);
      document.addEventListener('keydown', onKeydown);
    });
    Vue.onUnmounted(() => {
      window.removeEventListener('keydown', onNavigationKey, true);
      document.removeEventListener('keydown', onKeydown);
    });
    return { sessionCreateOpen, sessionCreateAgentId };
  },
};
