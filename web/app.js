import { useChatStore } from './stores/chat.js';
import { useAuthStore } from './stores/auth.js';
import { useVpStore } from './stores/vp.js';
import { useSessionsStore } from './stores/sessions.js';
import { useBrowserStore } from './stores/browser.js';
import { useCreationsStore } from './stores/creations.js';
import { useCreationDocVersionsStore } from './stores/creation-doc-versions.js';
import { useCosmicWebStore } from './stores/cosmicWeb.js';
import { createIntelligenceSignals } from './cosmos/intelligence-signals.js';
import { createI18n, t } from './utils/i18n.js';
import { installAuthFetch } from './utils/auth-fetch.js';
import { availableBossKeySessions, bossKeyCoverStorage } from './utils/boss-key.js';
import { availableSessionHistoryRows, sameSessionRoute, sessionNavigationHistory } from './utils/session-navigation-history.js';
import { dismissDialogs } from './utils/dialog.js';
import { invalidateCliConversationStartNavigation } from './stores/helpers/session.js';
import { dismissImagePreviews } from './utils/imagePreview.js';
import { useUserPreferences } from './utils/user-preferences.js';
import {
  clearLocalCosmosPreferences,
  readLocalCosmosPreferencesOwner,
  writeLocalCosmosPreferencesOwner,
} from './cosmos/constants.js';
import zhCN from './i18n/zh-CN.js';
import en from './i18n/en.js';
import LoginPage from './components/LoginPage.js';
import ChatPage from './components/ChatPage.js';
import YeaftPage from './components/YeaftPage.js';
import CosmosPage from './components/cosmos/CosmosPage.js';
import SplitPane from './components/SplitPane.js';
import ToolLine from './components/ToolLine.js';
import AppDialog from './components/AppDialog.js';
import PluginSaveNotices from './components/PluginSaveNotices.js';
import SessionMergeModal from './components/SessionMergeModal.js';
import BossKeyCover from './components/BossKeyCover.js';
import UserShortcutsRuntime from './components/UserShortcutsRuntime.js';
import { removeLegacyYeaftHistoryDatabase } from './stores/helpers/legacy-yeaft-history-cache-cleanup.js';

removeLegacyYeaftHistoryDatabase();

// Make stores globally available for components
window.Pinia = {
  ...Pinia,
  useChatStore: null,
  useAuthStore: null,
  useBrowserStore: null
};

const App = {
  components: { LoginPage, ChatPage, YeaftPage, CosmosPage, AppDialog, SessionMergeModal, UserShortcutsRuntime, PluginSaveNotices, BossKeyCover },
  template: `
    <AppDialog />
    <div v-if="!authStore.initialized" class="auth-bootstrap" aria-busy="true"><span class="session-loading-spinner"></span></div>
    <LoginPage v-else-if="!authStore.isAuthenticated" />
    <template v-else>
      <UserShortcutsRuntime @boss-key="onBossKey" :move-session="moveSessionHistory" />
      <BossKeyCover v-if="bossKeyCovered" :store="chatStore" @select="leaveBossKeyCover" />
      <template v-else>
        <PluginSaveNotices />
        <aside v-if="intelligenceAlert" class="cosmos-intelligence-alert" :aria-label="$t('cosmos.signals.intelligenceTitle')">
          <span role="status">{{ $t('cosmos.signals.intelligenceAlert') }}</span>
          <button type="button" class="btn-secondary" @click="openIntelligenceIssue(intelligenceAlert.id)">{{ $t('cosmos.signals.intelligenceOpen') }}</button>
          <button type="button" class="btn-ghost" :aria-label="$t('cosmos.signals.dismissBanner')" @click="intelligenceAlert = null">×</button>
        </aside>
        <SessionMergeModal v-if="chatStore.sessionMergeSource" :source="chatStore.sessionMergeSource" @close="chatStore.sessionMergeSource = null" />
        <CosmosPage v-if="chatStore.uiMode === 'cosmos'" ref="cosmosPage" :initial-session="initialCosmosSession"
          :mark-intelligence-read="intelligenceSignals.markRead" :offer-intelligence-desktop="offerIntelligenceDesktop"
          @enable-intelligence-desktop="enableIntelligenceDesktop" @initial-session-opened="initialCosmosSession = null" />
        <YeaftPage v-else-if="chatStore.currentView === 'yeaft'" :key="'yeaft:' + classicSurfaceEpoch" />
        <ChatPage v-else :key="'chat:' + classicSurfaceEpoch" />
      </template>
    </template>
  `,
  setup() {
    const chatStore = useChatStore();
    const sessionsStore = useSessionsStore();
    const authStore = useAuthStore();
    const userPreferences = useUserPreferences();
    Vue.onMounted(() => {
      window.addEventListener('focus', userPreferences.refresh);
      document.addEventListener('visibilitychange', refreshWhenVisible);
    });
    Vue.onBeforeUnmount(() => {
      window.removeEventListener('focus', userPreferences.refresh);
      document.removeEventListener('visibilitychange', refreshWhenVisible);
    });
    function refreshWhenVisible() {
      if (document.visibilityState === 'visible') void userPreferences.refresh();
    }

    const creationsStore = useCreationsStore();
    const cosmicWebStore = useCosmicWebStore();
    const cosmosPage = Vue.ref(null);
    const initialCosmosSession = Vue.shallowRef(null);
    const classicSurfaceEpoch = Vue.ref(0);
    const bossKeyOwner = Vue.computed(() => authStore.isAuthenticated ? authStore.userId : null);
    const bossKeyCovered = Vue.ref(false);
    Vue.watch(() => chatStore.uiMode, () => { initialCosmosSession.value = null; }, { flush: 'sync' });
    Vue.watch(bossKeyOwner, owner => {
      sessionsStore.keepEmptySelection = false;
      initialCosmosSession.value = null;
      bossKeyCovered.value = bossKeyCoverStorage(owner);
    }, { immediate: true, flush: 'sync' });

    const intelligenceAlert = Vue.shallowRef(null);
    const notificationPermission = Vue.ref(window.Notification?.permission);
    const intelligenceIdentity = Vue.computed(() => {
      const owner = authStore.initialized && authStore.isAuthenticated && authStore.userId;
      return owner ? { owner, key: JSON.stringify([owner, authStore.authGeneration]) } : null;
    });
    async function openIntelligenceIssue(id) {
      const key = intelligenceIdentity.value?.key;
      if (!key || bossKeyCovered.value) return;
      intelligenceAlert.value = null;
      if (chatStore.uiMode !== 'cosmos') {
        chatStore.setUiMode('cosmos');
        await Vue.nextTick();
      }
      if (key === intelligenceIdentity.value?.key && !bossKeyCovered.value) cosmosPage.value?.openIntelligenceIssue(id);
    }
    const intelligenceSignals = createIntelligenceSignals({
      identity: () => intelligenceIdentity.value,
      publish: items => {
        cosmicWebStore.intelligenceSignals = items;
        notificationPermission.value = window.Notification?.permission;
        if (!items.some(item => item.id === intelligenceAlert.value?.id && item.alert)) intelligenceAlert.value = null;
      },
      announce: item => { intelligenceAlert.value = item; },
      canAnnounce: () => !bossKeyCovered.value,
      openIssue: openIntelligenceIssue,
      t,
    });
    const offerIntelligenceDesktop = Vue.computed(() => notificationPermission.value === 'default'
      && cosmicWebStore.intelligenceSignals?.some(item => item.desktop));
    async function enableIntelligenceDesktop() {
      await intelligenceSignals.requestPermission();
      notificationPermission.value = window.Notification?.permission;
    }
    Vue.watch(intelligenceIdentity, intelligenceSignals.bindIdentity, { immediate: true, flush: 'sync' });
    Vue.watch(bossKeyCovered, covered => {
      if (covered) intelligenceAlert.value = null;
      else void intelligenceSignals.refresh();
    });
    Vue.onBeforeUnmount(intelligenceSignals.dispose);

    function closeOldSurfaces() {
      // An explicit jump (including to the current route or to Loading)
      // supersedes any deferred create/restore/fork navigation.
      chatStore.sessionBranchNavigationGeneration++;
      invalidateCliConversationStartNavigation(chatStore);
      dismissDialogs();
      dismissImagePreviews();
      creationsStore.cancelPendingWorkspaceOpen();
      chatStore.leaveWorkCenter();
      chatStore.leaveDigitalPerson();
      chatStore.closePluginCenter();
      chatStore.closeYeaftDebugPanel();
      chatStore.sessionMergeSource = null;
      chatStore.pendingUnifiedSessionSettings = null;
      chatStore.closeBtw();
      chatStore.activeRightPanel = null;
      // Closing here would save the outgoing Workbench as manually closed.
    }

    function canOpenSessionJump(row) {
      return row.routeRef.runtimeProvider === 'yeaft' || !!chatStore.resolveCatalogCliConversation(row);
    }

    function openSessionJump(row, { history = false } = {}) {
      const { routeRef } = row;
      if (!canOpenSessionJump(row)) return false;
      // The destination must be the only visible conversation, not just one split pane.
      if (chatStore.isSplitMode) {
        try { localStorage.setItem('splitPanesSaved', JSON.stringify(chatStore.panels)); } catch {}
        chatStore.panels = [];
        chatStore.activePanelId = null;
      }
      if (chatStore.uiMode === 'cosmos' && cosmosPage.value) {
        if (!cosmosPage.value.openSessionJump(row, { history })) return false;
      } else {
        const navigationFrom = bossKeyCovered.value ? null : chatStore.visibleSessionNavigationOrigin();
        if (!chatStore.openCatalogSession(row, { navigationFrom })) return false;
        if (chatStore.uiMode === 'cosmos') initialCosmosSession.value = row;
        else if (!history) classicSurfaceEpoch.value++;
      }
      if (!sameSessionRoute(chatStore.activeSessionRoute, routeRef)) return false;
      if (chatStore.pendingAgentSelection && chatStore.pendingAgentSelection.agentId !== routeRef.agentId) {
        chatStore.selectAgent(routeRef.agentId);
      }
      // History keeps the mounted Workbench and its per-workspace KeepAlive cache.
      if (history) return true;
      // The destination Workbench restores its own layout on mount or route change.
      // Collapse it for this jump so a saved maximized editor cannot cover the target.
      const owner = bossKeyOwner.value;
      Vue.nextTick(() => {
        if (owner === bossKeyOwner.value && !bossKeyCovered.value
          && sameSessionRoute(chatStore.activeSessionRoute, routeRef) && chatStore.workbenchExpanded) chatStore.toggleWorkbench();
      });
      return true;
    }

    function moveSessionHistory(step) {
      const owner = bossKeyOwner.value;
      if (!owner || bossKeyCovered.value) return false;
      const rows = availableSessionHistoryRows(chatStore);
      if (!rows.length) return false;
      if (step === 'unread') {
        const available = new Map(rows.filter(row => row.runtimeProvider === 'yeaft')
          .map(row => [row.catalogKey, row]));
        for (const key of Object.keys(chatStore.yeaftUnreadSessionKeys).reverse()) {
          const row = available.get(key);
          if (!row) continue;
          initialCosmosSession.value = null;
          closeOldSurfaces();
          // A normal selection clears just this unread flag and records a Back entry.
          if (openSessionJump(row)) return true;
        }
        return false;
      }
      return sessionNavigationHistory(chatStore, String(owner)).move(step, route => {
        const row = rows.find(candidate => sameSessionRoute(candidate.routeRef, route));
        if (!row || !canOpenSessionJump(row)) return false;
        initialCosmosSession.value = null;
        closeOldSurfaces();
        return openSessionJump(row, { history: true });
      });
    }

    function onBossKey(targets) {
      if (bossKeyCovered.value) return;
      initialCosmosSession.value = null;
      closeOldSurfaces();
      for (const row of availableBossKeySessions(targets, chatStore)) {
        if (openSessionJump(row)) return;
      }
      bossKeyCoverStorage(bossKeyOwner.value, true);
      bossKeyCovered.value = true;
    }

    function leaveBossKeyCover(row) {
      if (!bossKeyCovered.value || !availableBossKeySessions([row?.routeRef], chatStore)
        .some(current => current.catalogKey === row.catalogKey)) return;
      closeOldSurfaces();
      if (!openSessionJump(row)) return;
      bossKeyCoverStorage(bossKeyOwner.value, false);
      bossKeyCovered.value = false;
    }

    Vue.watch(
      [
        () => authStore.userId,
        () => userPreferences.ready.value,
        () => userPreferences.preferences.value?.cosmosConfig?.uiMode,
      ],
      ([userId, isReady, cloudMode]) => {
        if (userId) {
          const prevOwner = readLocalCosmosPreferencesOwner();
          if (prevOwner && prevOwner !== String(userId)) {
            clearLocalCosmosPreferences(undefined, { includeUiMode: true });
            chatStore.setUiMode('cosmos', { persistCloud: false, writeLocal: false });
          }
        }
        if (!isReady) return;
        if (cloudMode === 'cosmos' || cloudMode === 'classic') {
          if (chatStore.uiMode !== cloudMode) {
            chatStore.setUiMode(cloudMode, { persistCloud: false });
          }
          if (userId) writeLocalCosmosPreferencesOwner(userId);
        }
      },
      { immediate: true },
    );

    Vue.watch([
      () => JSON.stringify(chatStore.activeSessionRoute),
      () => chatStore.currentView,
      () => chatStore.digitalPersonOpen,
      () => chatStore.workCenterOpen,
    ], () => {
      chatStore.sessionBranchNavigationGeneration++;
    }, { flush: 'sync' });

    // Initialize theme and the saved sidebar width before first paint.
    chatStore.initTheme();
    chatStore.initSessionSidebarWidth();

    // Setup visibility handler for mobile app switching
    chatStore.setupVisibilityHandler();

    Vue.onMounted(() => {
      authStore.initialize();
    });

    Vue.watch(
      () => authStore.initialized && authStore.isAuthenticated,
      (isReady) => {
        if (!isReady) return;
        console.log('[App] Authenticated, connecting WebSocket...');
        chatStore.connect();
      },
      { immediate: true }
    );

    return {
      authStore,
      chatStore, cosmosPage, initialCosmosSession, classicSurfaceEpoch, bossKeyCovered, onBossKey, leaveBossKeyCover, moveSessionHistory,
      intelligenceAlert, intelligenceSignals, offerIntelligenceDesktop, enableIntelligenceDesktop, openIntelligenceIssue,
    };
  }
};

// Create and mount Vue app
const app = Vue.createApp(App);
const pinia = Pinia.createPinia();
app.use(pinia);

// Install i18n
createI18n(app, { 'zh-CN': zhCN, en });

// Install fetch interceptor that swaps in renewed JWTs from X-New-Token.
installAuthFetch();

// Set up the store references after pinia is installed
window.Pinia.useChatStore = useChatStore;
window.Pinia.useAuthStore = useAuthStore;
window.Pinia.useVpStore = useVpStore;
window.Pinia.useSessionsStore = useSessionsStore;
window.Pinia.useBrowserStore = useBrowserStore;
window.Pinia.useCreationsStore = useCreationsStore;
window.Pinia.useCreationDocVersionsStore = useCreationDocVersionsStore;

// Register global components
app.component('ToolLine', ToolLine);

app.mount('#app');
