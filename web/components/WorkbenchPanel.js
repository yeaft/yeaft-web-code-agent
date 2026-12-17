import WorkbenchCapabilityHost from './WorkbenchCapabilityHost.js';
import BrowserPanel from './BrowserPanel.js';
import { normalizeBrowserAddress } from '../utils/browser-address.js';
import NavigationIcon from './NavigationIcon.js';
import { useCreationsStore } from '../stores/creations.js';
import { useCreationDocVersionsStore } from '../stores/creation-doc-versions.js';
import {
  workbenchConversationId,
  workbenchRouteKey,
  workbenchWorkspaceGeneration,
} from '../utils/workbench-route.js';
import { clampFixedMenuCoordinates } from '../utils/fixed-menu-position.js';

export default {
  name: 'WorkbenchPanel',
  components: { NavigationIcon, WorkbenchCapabilityHost, BrowserPanel },
  emits: ['expanded-change'],
  props: {
    ownerRoute: { type: Object, default: null },
    ownerWorkDir: { type: String, default: '' },
  },
  template: `
    <div ref="panelRoot" class="workbench-panel" :class="{ expanded: store.workbenchExpanded, maximized: store.workbenchMaximized }" :style="panelStyle">
      <div class="workbench-content" v-show="store.workbenchExpanded">
        <header class="workbench-header">
          <div class="workbench-tab-rail" ref="tabRail">
            <div class="workbench-tabs" role="tablist" ref="tabList" :aria-label="$t('workbench.openItems')">
            <div
              v-for="item in visibleWorkbenchItems"
              :key="item.id"
              class="workbench-item-tab"
              :class="{ active: item.id === activeWorkbenchItemId }"
              :data-workbench-item-id="item.id"
              @contextmenu.prevent="showTabContextMenu($event, item)"
            >
              <button
                type="button"
                class="workbench-item-select"
                role="tab"
                :aria-selected="item.id === activeWorkbenchItemId"
                :aria-controls="'workbench-item-panel'"
                :tabindex="item.id === activeWorkbenchItemId ? 0 : -1"
                :title="item.title || item.label"
                @click="selectWorkbenchItem(item)"
                @keydown="handleWorkbenchTabKeydown($event, item)"
              >
                <span v-if="item.dirty" class="workbench-item-dirty" aria-hidden="true">●</span>
                <span class="workbench-item-label">{{ item.label }}</span>
              </button>
              <button
                type="button"
                class="workbench-item-close"
                :aria-label="$t('workbench.closeItem', { name: item.label })"
                @click="closeWorkbenchItem(item)"
              >×</button>
            </div>
            <div ref="launcherRoot" class="workbench-add-wrap">
              <button
                type="button"
                class="workbench-header-action workbench-add-btn"
                :aria-label="$t('workbench.addItem')"
                :title="$t('workbench.addItem')"
                ref="launcherTrigger"
                :aria-expanded="launcherOpen"
                aria-haspopup="menu"
                @click.stop="toggleLauncher"
                @keydown="handleLauncherButtonKeydown"
              >
                <NavigationIcon name="add" :size="18" />
              </button>
              <div v-if="launcherOpen" ref="launcherMenu" class="ctx-menu workbench-add-menu" role="menu">
                <button
                  v-for="capability in capabilityCards"
                  :key="capability.id"
                  type="button"
                  role="menuitem"
                  class="ctx-menu-item workbench-add-menu-item"
                  :data-workbench-capability="capability.id"
                  @click="openCapability(capability.id)"
                  @keydown="handleLauncherMenuKeydown"
                >
                  <span>{{ $t(capability.titleKey) }}</span>
                  <small>{{ $t(capability.statusKey) }}</small>
                </button>
              </div>
            </div>
          </div>
          </div>
          <button
            v-if="hiddenWorkbenchItems.length"
            ref="openItemsTrigger"
            type="button"
            class="workbench-header-action workbench-open-items-btn"
            :title="$t('files.showOpenTabs')"
            :aria-label="$t('files.showOpenTabs')"
            :aria-expanded="openItemsMenu.visible"
            aria-haspopup="menu"
            @click.stop="toggleOpenItemsMenu"
            @keydown="handleOpenItemsButtonKeydown"
          >
            <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M4 6l4 4 4-4z"/></svg>
          </button>
          <button
            type="button"
            class="workbench-header-action workbench-maximize-btn"
            @click="store.toggleWorkbenchMaximized()"
            :title="store.workbenchMaximized ? $t('workbench.restore') : $t('workbench.maximize')"
            :aria-label="store.workbenchMaximized ? $t('workbench.restore') : $t('workbench.maximize')"
          >
            <svg v-if="!store.workbenchMaximized" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M7 14H5v5h5v-2H7v-3zM5 10h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z"/></svg>
            <svg v-else viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M5 16h3v3h2v-5H5v2zm3-8H5v2h5V5H8v3zm6 11h2v-3h3v-2h-5v5zm2-11V5h-2v5h5V8h-3z"/></svg>
          </button>
          <button
            type="button"
            class="workbench-header-action workbench-panel-close"
            @click="store.toggleWorkbench()"
            :title="$t('workbench.collapse')"
            :aria-label="$t('workbench.collapse')"
          >
            <NavigationIcon name="close" :size="18" />
          </button>
        </header>

        <div id="workbench-item-panel" class="workbench-view-content workbench-tab-content" role="tabpanel">
          <section
            v-if="!activeCapability"
            class="workbench-launcher"
            aria-labelledby="workbench-launcher-title"
          >
            <div class="workbench-launcher-intro">
              <h2 id="workbench-launcher-title">{{ $t('workbench.chooseCapability') }}</h2>
            </div>
            <div class="workbench-capability-grid">
              <button
                v-for="capability in capabilityCards"
                :key="capability.id"
                type="button"
                class="workbench-capability-card"
                :class="{ unavailable: !capability.available }"
                :data-workbench-capability="capability.id"
                @click="openCapability(capability.id)"
              >
                <span class="workbench-capability-icon" aria-hidden="true">
                  <svg v-if="capability.id === 'terminal'" viewBox="0 0 24 24"><path fill="currentColor" d="M20 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2zm0 14H4V8h16v10zM7 16l4-4-4-4 1.4-1.4L13.8 12l-5.4 5.4L7 16zm6 0h5v-2h-5v2z"/></svg>
                  <svg v-else-if="capability.id === 'git'" viewBox="0 0 24 24"><path fill="currentColor" d="M21.62 11.11l-8.73-8.73a1.32 1.32 0 00-1.87 0L8.89 4.51l2.35 2.35a1.57 1.57 0 012 2l2.27 2.27a1.57 1.57 0 11-.94.88l-2.12-2.12v5.57a1.57 1.57 0 11-1.29 0V9.72a1.57 1.57 0 01-.85-2.06L8 5.34 2.38 11a1.32 1.32 0 000 1.87l8.73 8.73a1.32 1.32 0 001.87 0l8.64-8.64a1.32 1.32 0 000-1.85z"/></svg>
                  <svg v-else-if="capability.id === 'files'" viewBox="0 0 24 24"><path fill="currentColor" d="M10 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8l-2-2z"/></svg>
                  <svg v-else-if="capability.id === 'creation'" viewBox="0 0 24 24"><path fill="currentColor" d="M12 2l2.4 6.6L21 11l-6.6 2.4L12 20l-2.4-6.6L3 11l6.6-2.4L12 2zm7 14l1.1 3L23 20l-2.9 1L19 24l-1.1-3L15 20l2.9-1L19 16z"/></svg>
                  <svg v-else viewBox="0 0 24 24"><path fill="currentColor" d="M20 4H4a2 2 0 00-2 2v12a2 2 0 002 2h16a2 2 0 002-2V6a2 2 0 00-2-2zm0 14H4V9h16v9zM4 7V6h16v1H4zm2-1h2v1H6V6z"/></svg>
                </span>
                <span class="workbench-capability-copy">
                  <span class="workbench-capability-name">{{ $t(capability.titleKey) }}</span>
                </span>
                <span class="workbench-capability-status" :class="{ available: capability.ready }">{{ $t(capability.statusKey) }}</span>
              </button>
            </div>
          </section>

          <KeepAlive :max="8">
            <WorkbenchCapabilityHost
              v-if="activeRouteKey"
              v-show="activeToolCapability"
              :key="workbenchContextKey"
              :active-capability="activeToolCapability"
              :panel-visible="store.workbenchExpanded"
              :retained-capabilities="routeHostState.openCapabilities"
              :route-props="routeHostState.routeProps"
            />
          </KeepAlive>

          <section
            v-if="activeCapability && activeCapability !== 'browser' && activeCapabilityUnavailable"
            class="workbench-capability-empty"
          >
            <h2>{{ $t(activeCapabilityTitleKey) }}</h2>
            <p>{{ $t('workbench.capabilityUnavailable') }}</p>
            <button type="button" class="btn-secondary" @click="closeCapability">{{ $t('workbench.backToCapabilities') }}</button>
          </section>

          <BrowserPanel
            v-if="activeCapability === 'browser'"
            :key="'browser:' + workbenchContextKey"
            v-bind="routeProps"
            :navigation="browserNavigation"
            @navigate="rememberBrowserNavigation"
          />
        </div>

        <div
          v-if="openItemsMenu.visible"
          ref="openItemsMenuElement"
          class="ctx-menu workbench-open-items-menu"
          :style="{
            left: openItemsMenu.x + 'px',
            top: openItemsMenu.y + 'px',
            maxHeight: openItemsMenu.maxHeight ? openItemsMenu.maxHeight + 'px' : undefined,
          }"
          role="menu"
          @click.stop
        >
          <button
            v-for="item in hiddenWorkbenchItems"
            :key="item.id"
            type="button"
            class="ctx-menu-item workbench-menu-item"
            role="menuitem"
            @click="selectItemFromMenu(item)"
            @keydown="handleOpenItemsMenuKeydown"
          >
            <span class="workbench-menu-item-label"><span v-if="item.dirty" aria-hidden="true">● </span>{{ item.label }}</span>
            <span class="workbench-menu-item-path">{{ item.title || '' }}</span>
          </button>
        </div>

        <div
          v-if="tabContextMenu.visible"
          ref="tabContextMenuElement"
          class="ctx-menu workbench-tab-context-menu"
          :style="{
            left: tabContextMenu.x + 'px',
            top: tabContextMenu.y + 'px',
            maxHeight: tabContextMenu.maxHeight ? tabContextMenu.maxHeight + 'px' : undefined,
          }"
          role="menu"
          @click.stop
        >
          <button type="button" class="ctx-menu-item" role="menuitem" @click="runTabContextAction('current')">{{ $t('files.closeTabAction') }}</button>
          <button type="button" class="ctx-menu-item" role="menuitem" :disabled="workbenchItems.length < 2" @click="runTabContextAction('others')">{{ $t('files.closeOtherTabs') }}</button>
          <div class="ctx-menu-separator"></div>
          <button type="button" class="ctx-menu-item" role="menuitem" :disabled="tabContextMenu.index <= 0" @click="runTabContextAction('left')">{{ $t('files.closeTabsToLeft') }}</button>
          <button type="button" class="ctx-menu-item" role="menuitem" :disabled="tabContextMenu.index >= workbenchItems.length - 1" @click="runTabContextAction('right')">{{ $t('files.closeTabsToRight') }}</button>
          <div class="ctx-menu-separator"></div>
          <button type="button" class="ctx-menu-item" role="menuitem" @click="runTabContextAction('all')">{{ $t('files.closeAllTabs') }}</button>
        </div>
      </div>

      <div class="resize-handle" @mousedown="startResize" @touchstart.prevent="startResize" v-if="store.workbenchExpanded"></div>
    </div>
  `,
  setup(props, { emit, expose }) {
    const chatStore = Pinia.useChatStore();
    const creationsStore = useCreationsStore();
    const docVersionsStore = (() => { try { return useCreationDocVersionsStore(); } catch { return null; } })();
    const ownedState = Vue.reactive({ workbenchExpanded: false, workbenchMaximized: false });
    const ownedPanels = new Map();
    const ownedActions = {
      openWorkbench() { ownedState.workbenchExpanded = true; },
      toggleWorkbench() {
        ownedState.workbenchExpanded = !ownedState.workbenchExpanded;
        if (!ownedState.workbenchExpanded) ownedState.workbenchMaximized = false;
      },
      toggleWorkbenchMaximized() { ownedState.workbenchMaximized = !ownedState.workbenchMaximized; },
      rememberWorkbenchPanelState(route, width) {
        const key = typeof route === 'string' ? route : workbenchRouteKey(route);
        ownedPanels.set(key, { ...ownedState, width: width || ownedPanels.get(key)?.width });
      },
      restoreWorkbenchPanelState(route) {
        Object.assign(ownedState, { workbenchExpanded: false, workbenchMaximized: false }, ownedPanels.get(workbenchRouteKey(route)));
      },
      workbenchPanelWidthForRoute(route) { return ownedPanels.get(workbenchRouteKey(route))?.width || null; },
    };
    const store = new Proxy(chatStore, {
      get(target, key) {
        if (props.ownerRoute) {
          if (key === 'activeSessionRoute') return props.ownerRoute;
          if (key === 'effectiveWorkDir') return props.ownerWorkDir;
          if (Object.hasOwn(ownedState, key)) return ownedState[key];
          if (Object.hasOwn(ownedActions, key)) return ownedActions[key];
        }
        return Reflect.get(target, key);
      },
      set(target, key, value) {
        if (props.ownerRoute && Object.hasOwn(ownedState, key)) {
          ownedState[key] = value;
          return true;
        }
        return Reflect.set(target, key, value);
      },
    });
    Vue.provide('workbench-store', store);
    expose({ toggle: () => store.toggleWorkbench() });
    Vue.watch(() => ownedState.workbenchExpanded, value => emit('expanded-change', value));
    const panelRoot = Vue.ref(null);
    const tabRail = Vue.ref(null);
    const tabList = Vue.ref(null);
    const launcherRoot = Vue.ref(null);
    const launcherOpen = Vue.ref(false);
    const launcherTrigger = Vue.ref(null);
    const launcherMenu = Vue.ref(null);
    const openItemsTrigger = Vue.ref(null);
    const openItemsMenuElement = Vue.ref(null);
    const tabContextMenuElement = Vue.ref(null);
    const openItemsMenu = Vue.reactive({ visible: false, x: 0, y: 0, maxHeight: 0 });
    const tabContextMenu = Vue.reactive({ visible: false, x: 0, y: 0, maxHeight: 0, itemId: '', index: -1 });
    const hiddenWorkbenchItemIds = Vue.ref([]);
    const measuredTabWidths = new Map();
    let tabOverflowUpdatePending = false;
    const instance = Vue.getCurrentInstance();
    const t = (key, params) => instance?.proxy?.$t?.(key, params) || key;

    const activeRoute = Vue.computed(() => props.ownerRoute || store.activeSessionRoute || null);
    const activeRouteKey = Vue.computed(() => workbenchRouteKey(activeRoute.value));
    const isWorkCenterRoute = Vue.computed(() => activeRoute.value?.runtimeProvider === 'work-center');
    const activeWorkDir = Vue.computed(() => (
      isWorkCenterRoute.value ? props.ownerWorkDir : (store.effectiveWorkDir || '')
    ));
    const activeWorkspaceGeneration = Vue.computed(() => (
      workbenchWorkspaceGeneration(activeRouteKey.value, activeWorkDir.value)
    ));
    const workbenchContextKey = Vue.computed(() => `${activeRouteKey.value}\u0000${activeWorkspaceGeneration.value}`);
    const routeProps = Vue.computed(() => ({
      routeKey: activeRouteKey.value,
      runtimeProvider: activeRoute.value?.runtimeProvider || '',
      agentId: activeRoute.value?.agentId || '',
      sessionId: activeRoute.value?.sessionId || '',
      workItemId: activeRoute.value?.workItemId || '',
      conversationId: workbenchConversationId(activeRouteKey.value),
      workDir: activeWorkDir.value,
      workspaceGeneration: activeWorkspaceGeneration.value,
      workspaceLocked: isWorkCenterRoute.value,
    }));

    const hasSessionRoutes = Vue.computed(() => (
      store.workbenchRouteProtocolSupported === true
      && store.hasAgentCapability(activeRoute.value?.agentId, 'workbench_session_routes')
      && (!isWorkCenterRoute.value || (
        store.workCenterWorkbenchProtocolSupported === true
        && store.hasAgentCapability(activeRoute.value?.agentId, 'work_center_workbench')
        && store.hasAgentCapability(activeRoute.value?.agentId, 'workbench_request_correlation')
        && store.hasAgentCapability(activeRoute.value?.agentId, 'workbench_terminal_cleanup_fence')
      ))
    ));
    const hasTerminal = Vue.computed(() => hasSessionRoutes.value
      && store.hasAgentCapability(activeRoute.value?.agentId, 'terminal'));
    const hasExplorer = Vue.computed(() => hasSessionRoutes.value
      && store.hasAgentCapability(activeRoute.value?.agentId, 'file_editor'));
    const hasCreations = Vue.computed(() => {
      if (!hasExplorer.value) return false;
      const agentId = activeRoute.value?.agentId;
      if (!agentId) return false;
      const agent = Array.isArray(store.agents)
        ? store.agents.find(candidate => candidate?.id === agentId)
        : null;
      const selectedAgent = store.currentAgentInfo?.id === agentId ? store.currentAgentInfo : null;
      const caps = agent?.capabilities || selectedAgent?.capabilities || [];
      if (Array.isArray(caps) && caps.length > 0) {
        return caps.includes('creation_workbench_files');
      }
      return true;
    });
    // Browser is client-only; Agent capabilities and transport do not gate it.
    const canOpenBrowser = Vue.computed(() => Boolean(activeRouteKey.value));
    const hasBrowser = canOpenBrowser;

    const capabilityCard = (id, titleKey, available, ready = available, unavailableKey = 'workbench.unavailable') => ({
      id,
      titleKey,
      available,
      ready,
      statusKey: !available ? unavailableKey
        : ready ? 'workbench.available'
          : 'workbench.enableRequired',
    });
    const capabilityCards = Vue.computed(() => [
      capabilityCard('terminal', 'workbench.terminal', hasTerminal.value),
      capabilityCard('git', 'workbench.git', hasExplorer.value),
      capabilityCard('files', 'workbench.files', hasExplorer.value),
      // The Agent is reachable but its version or OS lacks safe Creation file access.
      capabilityCard('creation', 'workbench.creation', hasCreations.value, hasCreations.value,
        hasExplorer.value ? 'workbench.creationUnsupported' : 'workbench.unavailable'),
      capabilityCard(
        'browser',
        'workbench.browser',
        canOpenBrowser.value,
        hasBrowser.value,
      ),
    ]);

    const browserNavigationByContext = Vue.reactive(new Map());
    let browserNavigationRevision = 0;
    const browserNavigation = Vue.computed(() => browserNavigationByContext.get(workbenchContextKey.value) || null);
    const retainBrowserNavigation = navigation => {
      const key = workbenchContextKey.value;
      browserNavigationByContext.delete(key);
      browserNavigationByContext.set(key, navigation);
      // URLs may include private query parameters. Retain at most 100 contexts
      // in this mounted Workbench; never persist them or share across users.
      if (browserNavigationByContext.size > 100) {
        browserNavigationByContext.delete(browserNavigationByContext.keys().next().value);
      }
    };
    const rememberBrowserNavigation = ({ routeKey, url }) => {
      if (routeKey !== activeRouteKey.value) return;
      const normalized = normalizeBrowserAddress(url);
      if (!normalized || browserNavigation.value?.url === normalized) return;
      retainBrowserNavigation({
        url: normalized, revision: browserNavigation.value?.revision ?? 0,
      });
    };
    const activeCapability = Vue.ref(null);
    const activatedCapabilities = Vue.reactive(new Set());
    const openCapabilities = Vue.reactive([]);
    const openFileItems = Vue.ref([]);
    const activeFilePath = Vue.ref('');
    // Classic swaps pages across providers. Retain tab IDs, never editor contents.
    const capabilityState = props.ownerRoute ? new Map() : chatStore.workbenchCapabilitiesByContext ?? new Map();
    const activeCapabilityDefinition = Vue.computed(() => (
      capabilityCards.value.find(capability => capability.id === activeCapability.value) || null
    ));
    const activeCapabilityTitleKey = Vue.computed(() => (
      activeCapabilityDefinition.value?.titleKey || 'workbench.title'
    ));
    const activeCapabilityUnavailable = Vue.computed(() => (
      activeCapabilityDefinition.value?.available === false
    ));
    const activeToolCapability = Vue.computed(() => {
      if (!activeCapabilityDefinition.value?.available) return null;
      return ['terminal', 'git', 'files', 'creation'].includes(activeCapability.value)
        && isCapabilityActivated(activeCapability.value)
        ? activeCapability.value
        : null;
    });
    const routeHostState = Vue.computed(() => ({
      openCapabilities: openCapabilities.filter(capabilityId => {
        const definition = capabilityCards.value.find(capability => capability.id === capabilityId);
        return definition?.available && ['terminal', 'git', 'files', 'creation'].includes(capabilityId);
      }),
      routeProps: { ...routeProps.value },
    }));

    const capabilityActivationKey = capabilityId => `${workbenchContextKey.value}\u0000${capabilityId}`;
    const isCapabilityActivated = capabilityId => activatedCapabilities.has(capabilityActivationKey(capabilityId));
    const ensureOpenCapability = capabilityId => {
      if (!openCapabilities.includes(capabilityId)) openCapabilities.push(capabilityId);
    };
    const capabilityLabel = capabilityId => {
      const definition = capabilityCards.value.find(capability => capability.id === capabilityId);
      return definition ? t(definition.titleKey) : capabilityId;
    };
    const fileItemId = path => `file:${path}`;
    const workbenchItems = Vue.computed(() => {
      const items = [];
      for (const capabilityId of openCapabilities) {
        if (capabilityId === 'files') {
          for (const file of openFileItems.value) {
            items.push({
              id: fileItemId(file.path),
              capabilityId: 'files',
              path: file.path,
              label: file.name,
              title: file.path,
              dirty: file.isDirty,
            });
          }
          if (openFileItems.value.length === 0) {
            items.push({ id: 'files', capabilityId: 'files', label: capabilityLabel('files') });
          }
          continue;
        }
        items.push({ id: capabilityId, capabilityId, label: capabilityLabel(capabilityId) });
      }
      return items;
    });
    const activeWorkbenchItemId = Vue.computed(() => (
      activeCapability.value === 'files' && activeFilePath.value
        ? fileItemId(activeFilePath.value)
        : activeCapability.value
    ));
    const hiddenWorkbenchItemIdSet = Vue.computed(() => new Set(hiddenWorkbenchItemIds.value));
    const visibleWorkbenchItems = Vue.computed(() => (
      workbenchItems.value.filter(item => (
        item.id === activeWorkbenchItemId.value || !hiddenWorkbenchItemIdSet.value.has(item.id)
      ))
    ));
    const hiddenWorkbenchItems = Vue.computed(() => (
      workbenchItems.value.filter(item => (
        item.id !== activeWorkbenchItemId.value && hiddenWorkbenchItemIdSet.value.has(item.id)
      ))
    ));
    const rememberCapability = () => {
      if (!workbenchContextKey.value) return;
      capabilityState.set(workbenchContextKey.value, {
        activeCapability: activeCapability.value,
        openCapabilities: [...openCapabilities],
      });
    };
    const restoreCapability = () => {
      const saved = capabilityState.get(workbenchContextKey.value);
      openCapabilities.splice(0, openCapabilities.length, ...(saved?.openCapabilities || []));
      const next = saved?.activeCapability || openCapabilities[0] || null;
      if (!next || !capabilityCards.value.some(capability => capability.id === next)) {
        activeCapability.value = null;
        return;
      }
      activatedCapabilities.add(capabilityActivationKey(next));
      activeCapability.value = next;
    };

    const launcherItems = () => (
      [...(launcherMenu.value?.querySelectorAll('.workbench-add-menu-item') || [])]
    );
    const focusLauncherItem = (index = 0) => Vue.nextTick(() => {
      const items = launcherItems();
      items[Math.max(0, Math.min(index, items.length - 1))]?.focus();
    });
    const updateLauncherMenuPosition = async () => {
      await Vue.nextTick();
      const triggerRect = launcherTrigger.value?.getBoundingClientRect();
      const menu = launcherMenu.value;
      if (!triggerRect || !menu) return;
      const pre = clampFixedMenuCoordinates(menu, {
        viewportX: triggerRect.left,
        viewportY: triggerRect.bottom + 4,
        maxHeightCap: 420,
      });
      if (pre.maxHeight > 0) {
        menu.style.maxHeight = `${pre.maxHeight}px`;
        menu.style.overflowY = 'auto';
      }
      const menuRect = menu.getBoundingClientRect();
      const pos = clampFixedMenuCoordinates(menu, {
        viewportX: triggerRect.left,
        viewportY: triggerRect.bottom + 4,
        width: menuRect.width || menu.offsetWidth || 190,
        height: menuRect.height || menu.offsetHeight || 180,
        maxHeightCap: 420,
      });
      menu.style.left = `${pos.x}px`;
      menu.style.top = `${pos.y}px`;
    };
    const openLauncher = (focusIndex = 0) => {
      closeWorkbenchMenus();
      launcherOpen.value = true;
      updateLauncherMenuPosition();
      focusLauncherItem(focusIndex);
    };
    const closeLauncher = (restoreFocus = false) => {
      launcherOpen.value = false;
      if (restoreFocus) Vue.nextTick(() => launcherTrigger.value?.focus());
    };
    const toggleLauncher = () => {
      if (launcherOpen.value) closeLauncher();
      else openLauncher();
    };
    const handleLauncherButtonKeydown = event => {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        openLauncher(0);
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        openLauncher(capabilityCards.value.length - 1);
      } else if (event.key === 'Escape' && launcherOpen.value) {
        event.preventDefault();
        closeLauncher(true);
      }
    };
    const handleLauncherMenuKeydown = event => {
      const items = launcherItems();
      const currentIndex = items.indexOf(document.activeElement);
      let nextIndex = currentIndex;
      if (event.key === 'ArrowDown') nextIndex = (currentIndex + 1) % items.length;
      else if (event.key === 'ArrowUp') nextIndex = (currentIndex - 1 + items.length) % items.length;
      else if (event.key === 'Home') nextIndex = 0;
      else if (event.key === 'End') nextIndex = items.length - 1;
      else if (event.key === 'Escape') {
        event.preventDefault();
        closeLauncher(true);
        return;
      } else if (event.key === 'Tab') {
        closeLauncher();
        return;
      } else return;
      event.preventDefault();
      items[nextIndex]?.focus();
    };

    const openCapability = capabilityId => {
      if (!capabilityCards.value.some(capability => capability.id === capabilityId)) return false;
      if (['terminal', 'git', 'files', 'creation'].includes(capabilityId) && !activeRouteKey.value) return false;
      ensureOpenCapability(capabilityId);
      activatedCapabilities.add(capabilityActivationKey(capabilityId));
      activeCapability.value = capabilityId;
      closeLauncher();
      rememberCapability();
      return true;
    };

    const handleOpenBrowser = event => {
      const detail = event.detail;
      if (!canOpenBrowser.value || !detail || detail.routeKey !== activeRouteKey.value
        || detail.workspaceGeneration !== activeWorkspaceGeneration.value) return;
      const url = normalizeBrowserAddress(detail.url);
      if (!url || !openCapability('browser')) return;
      retainBrowserNavigation({
        url, revision: ++browserNavigationRevision,
      });
      store.openWorkbench();
      detail.accepted = true;
    };

    const handleOpenCapability = event => {
      const detail = event.detail;
      if (!detail || detail.routeKey !== activeRouteKey.value
        || !['terminal', 'files', 'git', 'creation', 'browser'].includes(detail.capabilityId)
        || !capabilityCards.value.some(item => item.id === detail.capabilityId && item.available)) return;
      if (!openCapability(detail.capabilityId)) return;
      store.openWorkbench();
      detail.accepted = true;
    };

    const providedCreationTarget = Vue.reactive({ routeKey: '', agentId: '', creationId: '', rootDir: '', workspaceGeneration: null, openSeq: null, seq: 0 });
    Vue.provide('workbench-creation-target', providedCreationTarget);
    Vue.provide('workbench-has-creations', hasCreations);

    const openCreationWorkspaceTarget = ({ creationId = '', rootDir = '', maximize, openSeq = null, supersedePending = false } = {}) => {
      if (!activeRouteKey.value || !hasCreations.value) return false;
      if (!openCapability('creation')) return false;
      if (supersedePending) creationsStore.cancelPendingWorkspaceOpen?.();
      store.openWorkbench();
      if (maximize === true) store.workbenchMaximized = true;
      else if (maximize === false) store.workbenchMaximized = false;
      const targetRouteKey = activeRouteKey.value;
      const targetAgentId = activeRoute.value?.agentId || '';
      const workspaceGeneration = routeHostState.value?.routeProps?.workspaceGeneration ?? null;
      providedCreationTarget.routeKey = targetRouteKey;
      providedCreationTarget.agentId = targetAgentId;
      providedCreationTarget.creationId = creationId || '';
      providedCreationTarget.rootDir = rootDir || '';
      providedCreationTarget.workspaceGeneration = workspaceGeneration;
      providedCreationTarget.openSeq = openSeq;
      providedCreationTarget.seq += 1;
      const dispatchedSeq = providedCreationTarget.seq;
      Vue.nextTick(() => {
        window.dispatchEvent(new CustomEvent('workbench-creation-target', {
          detail: {
            routeKey: targetRouteKey,
            agentId: targetAgentId,
            creationId: creationId || '',
            rootDir: rootDir || '',
            workspaceGeneration,
            seq: dispatchedSeq,
            openSeq,
          },
        }));
      });
      window.dispatchEvent(new CustomEvent('workbench-creation-opened', {
        detail: {
          routeKey: targetRouteKey,
          agentId: targetAgentId,
          creationId: creationId || '',
          rootDir: rootDir || '',
          expanded: Boolean(store.workbenchExpanded),
          maximized: Boolean(store.workbenchMaximized),
        },
      }));
      return true;
    };

    const handleOpenCreation = event => {
      const detail = event.detail;
      if (!detail || !activeRouteKey.value || !hasCreations.value) return;
      const routeMatches = detail.routeKey
        ? detail.routeKey === activeRouteKey.value
        : (!detail.agentId || activeRoute.value?.agentId === detail.agentId);
      if (!routeMatches) return;
      if (openCreationWorkspaceTarget({
        creationId: detail.creationId,
        rootDir: detail.rootDir,
        maximize: detail.maximize,
        openSeq: detail.openSeq ?? null,
        supersedePending: detail.openSeq == null,
      })) {
        detail.accepted = true;
      }
    };

    if (docVersionsStore) {
      Vue.watch(
        () => docVersionsStore.sessionBatchNoticeSeq,
        () => {
          const notice = docVersionsStore.sessionBatchNotice;
          if (!notice || !activeRouteKey.value || !hasCreations.value) return;
          if (notice.agentId && activeRoute.value?.agentId !== notice.agentId) return;
          if (store.workbenchExpanded && activeCapability.value === 'creation') return;
          openCreationWorkspaceTarget({
            creationId: notice.creationId || '',
            supersedePending: false,
          });
        },
      );
    }

    const consumePendingCreationTarget = () => {
      const target = creationsStore.pendingWorkbenchTarget;
      if (!target || !activeRouteKey.value || !hasCreations.value) return;
      if (target.agentId && activeRoute.value?.agentId !== target.agentId) return;
      if (target.sessionId && activeRoute.value?.sessionId !== target.sessionId) return;
      if (target.workspaceGeneration != null && target.workspaceGeneration !== activeWorkspaceGeneration.value) {
        if (target.openSeq != null && target.openSeq === creationsStore.openWorkspaceSeq) {
          creationsStore.cancelPendingWorkspaceOpen?.();
        } else creationsStore.clearPendingWorkbenchTarget?.(target.seq);
        return;
      }
      if (!openCreationWorkspaceTarget({
        creationId: target.creationId,
        rootDir: target.rootDir,
        maximize: target.maximize,
        openSeq: target.openSeq ?? null,
      })) return;
      creationsStore.clearPendingWorkbenchTarget?.(target.seq);
    };

    const confirmFilesCapabilityClose = ({ routeKey, workspaceGeneration }) => new Promise(resolve => {
      window.dispatchEvent(new CustomEvent('workbench-close-files-capability', {
        detail: { routeKey, workspaceGeneration, resolve },
      }));
    });
    const removeCapability = capabilityId => {
      const index = openCapabilities.indexOf(capabilityId);
      if (index < 0) return false;
      if (activeCapability.value === capabilityId) {
        activeCapability.value = openCapabilities[index + 1] || openCapabilities[index - 1] || null;
      }
      openCapabilities.splice(index, 1);
      activatedCapabilities.delete(capabilityActivationKey(capabilityId));
      if (capabilityId === 'browser') browserNavigationByContext.delete(workbenchContextKey.value);
      if (capabilityId === 'files') {
        openFileItems.value = [];
        activeFilePath.value = '';
      }
      rememberCapability();
      return true;
    };
    const closeCapability = async capabilityId => {
      const target = capabilityId || activeCapability.value;
      const initiatingContextKey = workbenchContextKey.value;
      if (!openCapabilities.includes(target)) return false;
      if (target === 'files' && hasExplorer.value && isCapabilityActivated(target)) {
        const confirmed = await confirmFilesCapabilityClose({
          routeKey: activeRouteKey.value,
          workspaceGeneration: activeWorkspaceGeneration.value,
        });
        if (!confirmed || workbenchContextKey.value !== initiatingContextKey) return false;
      }
      if (target === 'creation' && hasCreations.value && isCapabilityActivated(target)) {
        const detail = {
          routeKey: activeRouteKey.value,
          workspaceGeneration: activeWorkspaceGeneration.value,
          dirtyCount: 0,
          dirtyFiles: [],
        };
        window.dispatchEvent(new CustomEvent('creation-check-dirty', { detail }));
        if (detail.dirtyCount > 0) {
          const firstDirty = detail.dirtyFiles[0];
          const firstDirtyName = typeof firstDirty === 'string'
            ? firstDirty
            : (firstDirty?.name || firstDirty?.relPath || firstDirty?.path || '');
          const message = detail.dirtyCount === 1
            ? t('files.unsavedConfirm', { name: firstDirtyName })
            : t('files.unsavedBatchConfirm', { count: detail.dirtyCount });
          const confirmed = typeof window.confirm === 'function' ? window.confirm(message) : true;
          if (!confirmed || workbenchContextKey.value !== initiatingContextKey) return false;
        }
      }
      return removeCapability(target);
    };

    const selectWorkbenchItem = item => {
      openCapability(item.capabilityId);
      if (item.path) {
        window.dispatchEvent(new CustomEvent('workbench-select-file-item', {
          detail: {
            routeKey: activeRouteKey.value,
            workspaceGeneration: activeWorkspaceGeneration.value,
            path: item.path,
          },
        }));
      }
    };

    const closeWorkbenchItem = item => {
      if (item.path) {
        window.dispatchEvent(new CustomEvent('workbench-close-file-item', {
          detail: {
            routeKey: activeRouteKey.value,
            workspaceGeneration: activeWorkspaceGeneration.value,
            path: item.path,
          },
        }));
        return;
      }
      closeCapability(item.capabilityId);
    };
    const positionFixedMenu = (target, triggerRect) => {
      const pre = clampFixedMenuCoordinates(target, {
        viewportX: triggerRect.left,
        viewportY: triggerRect.bottom + 4,
        maxHeightCap: 420,
      });
      if (target && pre.maxHeight > 0) {
        target.style.maxHeight = `${pre.maxHeight}px`;
      }
      const width = target?.offsetWidth || 220;
      const height = target?.offsetHeight || 200;
      const pos = clampFixedMenuCoordinates(target, {
        viewportX: triggerRect.left,
        viewportY: triggerRect.bottom + 4,
        width,
        height,
        maxHeightCap: 420,
      });
      return { x: pos.x, y: pos.y, maxHeight: pos.maxHeight };
    };
    const closeWorkbenchMenus = () => {
      openItemsMenu.visible = false;
      tabContextMenu.visible = false;
    };
    const openItemsMenuItems = () => (
      [...(openItemsMenuElement.value?.querySelectorAll('.ctx-menu-item:not(:disabled)') || [])]
    );
    const focusOpenItemsMenuItem = (index = 0) => Vue.nextTick(() => {
      const items = openItemsMenuItems();
      if (!items.length) return;
      const boundedIndex = Math.max(0, Math.min(index, items.length - 1));
      items[boundedIndex]?.focus();
    });
    const openOpenItemsMenu = async (focusIndex = 0) => {
      closeLauncher();
      tabContextMenu.visible = false;
      openItemsMenu.visible = true;
      await Vue.nextTick();
      const rect = openItemsTrigger.value?.getBoundingClientRect();
      if (rect) Object.assign(openItemsMenu, positionFixedMenu(openItemsMenuElement.value, rect));
      focusOpenItemsMenuItem(focusIndex);
    };
    const closeOpenItemsMenu = (restoreFocus = false) => {
      openItemsMenu.visible = false;
      if (restoreFocus) Vue.nextTick(() => openItemsTrigger.value?.focus());
    };
    const toggleOpenItemsMenu = () => {
      if (openItemsMenu.visible) closeOpenItemsMenu();
      else openOpenItemsMenu();
    };
    const handleOpenItemsButtonKeydown = event => {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        openOpenItemsMenu(0);
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        openOpenItemsMenu(hiddenWorkbenchItems.value.length - 1);
      } else if (event.key === 'Escape' && openItemsMenu.visible) {
        event.preventDefault();
        closeOpenItemsMenu(true);
      }
    };
    const handleOpenItemsMenuKeydown = event => {
      const items = openItemsMenuItems();
      const currentIndex = items.indexOf(document.activeElement);
      let nextIndex = currentIndex;
      if (event.key === 'ArrowDown') nextIndex = (currentIndex + 1) % items.length;
      else if (event.key === 'ArrowUp') nextIndex = (currentIndex - 1 + items.length) % items.length;
      else if (event.key === 'Home') nextIndex = 0;
      else if (event.key === 'End') nextIndex = items.length - 1;
      else if (event.key === 'Escape') {
        event.preventDefault();
        closeOpenItemsMenu(true);
        return;
      } else if (event.key === 'Tab') {
        event.preventDefault();
        const nextTarget = event.shiftKey
          ? openItemsTrigger.value
          : panelRoot.value?.querySelector('.workbench-maximize-btn:not(:disabled)');
        closeOpenItemsMenu();
        Vue.nextTick(() => nextTarget?.focus());
        return;
      } else return;
      event.preventDefault();
      items[nextIndex]?.focus();
    };
    const selectItemFromMenu = item => {
      selectWorkbenchItem(item);
      closeWorkbenchMenus();
    };
    const showTabContextMenu = async (event, item) => {
      closeLauncher();
      openItemsMenu.visible = false;
      const index = workbenchItems.value.findIndex(candidate => candidate.id === item.id);
      const initial = clampFixedMenuCoordinates(panelRoot.value, {
        viewportX: event.clientX,
        viewportY: event.clientY,
        width: 180,
        height: 220,
        maxHeightCap: 420,
      });
      Object.assign(tabContextMenu, {
        visible: true,
        x: initial.x,
        y: initial.y,
        maxHeight: initial.maxHeight,
        itemId: item.id,
        index,
      });
      await Vue.nextTick();
      const targetEl = tabContextMenuElement.value || panelRoot.value;
      const pre = clampFixedMenuCoordinates(targetEl, {
        viewportX: event.clientX,
        viewportY: event.clientY,
        maxHeightCap: 420,
      });
      if (tabContextMenuElement.value && pre.maxHeight > 0) {
        tabContextMenuElement.value.style.maxHeight = `${pre.maxHeight}px`;
      }
      const width = tabContextMenuElement.value?.offsetWidth || 180;
      const height = tabContextMenuElement.value?.offsetHeight || 220;
      const settled = clampFixedMenuCoordinates(targetEl, {
        viewportX: event.clientX,
        viewportY: event.clientY,
        width,
        height,
        maxHeightCap: 420,
      });
      tabContextMenu.x = settled.x;
      tabContextMenu.y = settled.y;
      tabContextMenu.maxHeight = settled.maxHeight;
    };
    const closeFileItems = paths => new Promise(resolve => {
      window.dispatchEvent(new CustomEvent('workbench-close-file-items', {
        detail: {
          routeKey: activeRouteKey.value,
          workspaceGeneration: activeWorkspaceGeneration.value,
          paths,
          resolve,
        },
      }));
    });
    const runTabContextAction = async action => {
      const snapshot = [...workbenchItems.value];
      const targetIndex = snapshot.findIndex(item => item.id === tabContextMenu.itemId);
      if (targetIndex < 0) {
        closeWorkbenchMenus();
        return;
      }
      let targets = [];
      if (action === 'current') targets = [snapshot[targetIndex]];
      else if (action === 'others') targets = snapshot.filter((_, index) => index !== targetIndex);
      else if (action === 'left') targets = snapshot.slice(0, targetIndex);
      else if (action === 'right') targets = snapshot.slice(targetIndex + 1);
      else if (action === 'all') targets = snapshot;
      closeWorkbenchMenus();
      const filePaths = targets.filter(item => item.path).map(item => item.path);
      const closesAllFiles = filePaths.length > 0
        && filePaths.length === openFileItems.value.length
        && openFileItems.value.every(file => filePaths.includes(file.path));
      if (filePaths.length && !await closeFileItems(filePaths)) return;
      if (closesAllFiles) removeCapability('files');
      for (const item of targets.filter(item => !item.path)) {
        if (!await closeCapability(item.capabilityId)) break;
      }
    };
    const focusWorkbenchItem = itemId => Vue.nextTick(() => {
      const tab = [...(tabList.value?.querySelectorAll('.workbench-item-tab') || [])]
        .find(candidate => candidate.dataset.workbenchItemId === itemId);
      tab?.querySelector('.workbench-item-select')?.focus();
    });
    const handleWorkbenchTabKeydown = (event, item) => {
      const items = workbenchItems.value;
      const currentIndex = items.findIndex(candidate => candidate.id === item.id);
      let nextIndex = currentIndex;
      if (event.key === 'ArrowLeft') nextIndex = Math.max(0, currentIndex - 1);
      else if (event.key === 'ArrowRight') nextIndex = Math.min(items.length - 1, currentIndex + 1);
      else if (event.key === 'Home') nextIndex = 0;
      else if (event.key === 'End') nextIndex = items.length - 1;
      else return;
      event.preventDefault();
      const nextItem = items[nextIndex];
      if (!nextItem) return;
      selectWorkbenchItem(nextItem);
      focusWorkbenchItem(nextItem.id);
    };

    const panelWidth = Vue.ref(0);
    const isResizing = Vue.ref(false);
    const hasCustomWidth = Vue.ref(false);
    let panelResizeObserver = null;
    let activeResize = null;

    const cancelActiveResize = () => {
      activeResize?.cleanup();
    };

    Vue.watch(
      workbenchContextKey,
      (contextKey, previousContextKey) => {
        if (contextKey === previousContextKey) return;
        if (previousContextKey?.split('\u0000', 1)[0] === activeRouteKey.value) {
          const routeKey = activeRouteKey.value;
          const nextWorkspaceGeneration = activeWorkspaceGeneration.value;
          const canceled = creationsStore.cancelStaleGenerationActivations?.(routeKey, nextWorkspaceGeneration);
          const pending = creationsStore.pendingWorkbenchTarget;
          const targetsOldGeneration = pending?.openSeq != null
            && pending.agentId === activeRoute.value?.agentId && pending.sessionId === activeRoute.value?.sessionId
            && pending.workspaceGeneration != null && pending.workspaceGeneration !== nextWorkspaceGeneration;
          if (canceled || targetsOldGeneration) creationsStore.cancelPendingWorkspaceOpen?.();
        }
        const retainedNavigation = browserNavigationByContext.get(contextKey);
        if (retainedNavigation) retainBrowserNavigation(retainedNavigation);
        cancelActiveResize();
        if (previousContextKey) {
          capabilityState.set(previousContextKey, {
            activeCapability: activeCapability.value,
            openCapabilities: [...openCapabilities],
          });
          store.rememberWorkbenchPanelState(
            previousContextKey.split('\u0000', 1)[0],
            hasCustomWidth.value ? panelWidth.value : undefined,
          );
        }
        store.restoreWorkbenchPanelState(activeRoute.value);
        const savedWidth = store.workbenchPanelWidthForRoute(activeRoute.value);
        hasCustomWidth.value = savedWidth !== null;
        panelWidth.value = savedWidth || 0;
        openFileItems.value = [];
        activeFilePath.value = '';
        restoreCapability();
      },
      { flush: 'sync', immediate: true },
    );

    // The rendered width can be an animation frame or constrained by flex/mobile
    // layout. Never feed it back into the user's route-scoped width preference.
    const renderedPanelWidth = () => Math.round(
      panelRoot.value?.getBoundingClientRect?.().width || 0,
    );

    const updateTabOverflow = () => {
      const rawRailWidth = tabRail.value?.getBoundingClientRect?.().width || tabRail.value?.clientWidth || 0;
      const railWidth = Math.floor(rawRailWidth);
      if (railWidth <= 0) return;

      const tabMinOuterWidth = (tab) => {
        const measured = Math.ceil(tab.getBoundingClientRect?.().width || tab.offsetWidth || 0);
        if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') return measured;
        const style = window.getComputedStyle(tab);
        const parsedMin = parseFloat(style?.minWidth || '');
        if (!Number.isFinite(parsedMin) || parsedMin <= 0) return measured;
        const isBorderBox = style?.boxSizing === 'border-box';
        const extra = isBorderBox
          ? 0
          : (parseFloat(style?.paddingLeft) || 0) + (parseFloat(style?.paddingRight) || 0)
            + (parseFloat(style?.borderLeftWidth) || 0) + (parseFloat(style?.borderRightWidth) || 0);
        const minOuter = Math.ceil(parsedMin + extra);
        return measured > 0 ? Math.min(measured, minOuter) : minOuter;
      };

      const currentIds = new Set(workbenchItems.value.map(item => item.id));
      for (const itemId of measuredTabWidths.keys()) {
        if (!currentIds.has(itemId)) measuredTabWidths.delete(itemId);
      }
      let fallbackMinWidth = 0;
      for (const tab of tabList.value?.querySelectorAll('.workbench-item-tab') || []) {
        const width = tabMinOuterWidth(tab);
        if (width > 0) {
          fallbackMinWidth = fallbackMinWidth > 0 ? Math.min(fallbackMinWidth, width) : width;
          if (tab.dataset.workbenchItemId) {
            measuredTabWidths.set(tab.dataset.workbenchItemId, width);
          }
        }
      }

      const readFlexGap = (el, fallback = 0) => {
        if (!el || typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') {
          return fallback;
        }
        const style = window.getComputedStyle(el);
        const parsed = parseFloat(style?.columnGap || style?.gap || '');
        return Number.isFinite(parsed) ? Math.max(0, parsed) : fallback;
      };

      const launcherWidth = Math.ceil(
        launcherRoot.value?.getBoundingClientRect?.().width || launcherRoot.value?.offsetWidth || 32,
      );
      const tabGap = Math.ceil(readFlexGap(tabList.value, 0));
      const rawHeaderGap = readFlexGap(tabRail.value?.parentElement, 6);
      const itemWidth = item => measuredTabWidths.get(item.id) || fallbackMinWidth || 96;
      const rawTriggerWidth = openItemsTrigger.value?.getBoundingClientRect?.().width
        || openItemsTrigger.value?.offsetWidth
        || launcherWidth;
      const expandedRailWidth = openItemsTrigger.value
        ? Math.floor(rawRailWidth + rawTriggerWidth + rawHeaderGap)
        : railWidth;
      const allTabsWidth = workbenchItems.value.reduce((total, item) => total + itemWidth(item), 0);
      const allGapsWidth = workbenchItems.value.length * tabGap;
      if (allTabsWidth + allGapsWidth + launcherWidth <= expandedRailWidth) {
        hiddenWorkbenchItemIds.value = [];
        openItemsMenu.visible = false;
        return;
      }

      const availableWidth = Math.max(
        0,
        (openItemsTrigger.value
          ? railWidth
          : Math.floor(rawRailWidth - rawTriggerWidth - rawHeaderGap)) - launcherWidth,
      );
      const activeId = activeWorkbenchItemId.value;
      const visibleIds = new Set();
      let remainingWidth = availableWidth;
      const activeItem = workbenchItems.value.find(item => item.id === activeId);
      if (activeItem) {
        visibleIds.add(activeItem.id);
        remainingWidth -= (itemWidth(activeItem) + tabGap);
      }
      for (const item of workbenchItems.value) {
        if (visibleIds.has(item.id)) continue;
        const needed = itemWidth(item) + tabGap;
        if (needed <= remainingWidth) {
          visibleIds.add(item.id);
          remainingWidth -= needed;
        }
      }

      const nextHiddenIds = workbenchItems.value
        .filter(item => !visibleIds.has(item.id))
        .map(item => item.id);
      if (nextHiddenIds.length === hiddenWorkbenchItemIds.value.length
        && nextHiddenIds.every((itemId, index) => itemId === hiddenWorkbenchItemIds.value[index])) return;
      hiddenWorkbenchItemIds.value = nextHiddenIds;
      if (nextHiddenIds.length === 0) openItemsMenu.visible = false;
      Vue.nextTick(scheduleTabOverflowUpdate);
    };

    const repositionOpenItemsMenu = () => {
      if (!openItemsMenu.visible) return;
      const rect = openItemsTrigger.value?.getBoundingClientRect();
      if (rect && (rect.width > 0 || rect.height > 0)) {
        Object.assign(openItemsMenu, positionFixedMenu(openItemsMenuElement.value, rect));
      } else {
        openItemsMenu.visible = false;
      }
    };
    const repositionOpenMenus = () => {
      if (launcherOpen.value) void updateLauncherMenuPosition();
      repositionOpenItemsMenu();
      if (tabContextMenu.visible) {
        tabContextMenu.visible = false;
      }
    };

    const scheduleTabOverflowUpdate = () => {
      if (tabOverflowUpdatePending) return;
      tabOverflowUpdatePending = true;
      Vue.nextTick(() => {
        tabOverflowUpdatePending = false;
        updateTabOverflow();
        Vue.nextTick(repositionOpenMenus);
      });
    };

    const notifyWorkbenchResize = () => {
      window.dispatchEvent(new CustomEvent('workbench-panel-resize', {
        detail: { width: renderedPanelWidth() },
      }));
    };

    const keepActiveItemVisible = () => {
      hiddenWorkbenchItemIds.value = hiddenWorkbenchItemIds.value
        .filter(itemId => itemId !== activeWorkbenchItemId.value);
      scheduleTabOverflowUpdate();
    };

    const panelStyle = Vue.computed(() => {
      if (!store.workbenchExpanded) return {};
      if (store.workbenchMaximized) return {};
      if (window.innerWidth <= 768) return {};
      if (!hasCustomWidth.value) {
        if (isResizing.value) return { transition: 'none' };
        return {};
      }
      const style = { width: panelWidth.value + 'px' };
      if (isResizing.value) style.transition = 'none';
      return style;
    });

    const startResize = (e) => {
      e.preventDefault();
      cancelActiveResize();
      const isTouch = e.type === 'touchstart';
      const startX = isTouch ? e.touches[0].clientX : e.clientX;
      const resizeContextKey = workbenchContextKey.value;
      const resizeRoute = { ...activeRoute.value };
      isResizing.value = true;
      const startWidth = renderedPanelWidth() || panelWidth.value;
      panelWidth.value = startWidth;
      hasCustomWidth.value = true;
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';
      let resize = null;

      const cleanup = () => {
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('mouseup', onEnd);
        document.removeEventListener('touchmove', onMove);
        document.removeEventListener('touchend', onEnd);
        document.removeEventListener('touchcancel', onEnd);
        if (activeResize !== resize) return;
        activeResize = null;
        isResizing.value = false;
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
      };
      const isCurrentResize = () => activeResize === resize
        && workbenchContextKey.value === resizeContextKey;

      const onMove = (moveEvent) => {
        if (!isCurrentResize()) return;
        const clientX = isTouch ? moveEvent.touches[0]?.clientX : moveEvent.clientX;
        if (!Number.isFinite(clientX)) return;
        const delta = startX - clientX;
        const maxWidth = Math.max(900, window.innerWidth - 100);
        panelWidth.value = Math.max(280, Math.min(maxWidth, startWidth + delta));
        notifyWorkbenchResize();
      };

      const onEnd = () => {
        if (!isCurrentResize()) {
          cleanup();
          return;
        }
        store.rememberWorkbenchPanelState(resizeRoute, panelWidth.value);
        notifyWorkbenchResize();
        cleanup();
      };

      resize = { cleanup };
      activeResize = resize;
      document.addEventListener(isTouch ? 'touchmove' : 'mousemove', onMove);
      document.addEventListener(isTouch ? 'touchend' : 'mouseup', onEnd);
      if (isTouch) document.addEventListener('touchcancel', onEnd);
    };

    const handleOpenFile = (event) => {
      if (!hasExplorer.value || !activeRouteKey.value) return;
      const eventDetail = { ...(event.detail || {}) };
      const eventRouteKey = eventDetail.workbenchRouteKey
        || (eventDetail.workbenchRoute ? workbenchRouteKey(eventDetail.workbenchRoute) : '');
      const eventWorkspaceGeneration = eventDetail.workspaceGeneration || '';
      if (!eventRouteKey || !eventWorkspaceGeneration
        || eventRouteKey !== activeRouteKey.value
        || eventWorkspaceGeneration !== activeWorkspaceGeneration.value) return;
      const initiatingContextKey = workbenchContextKey.value;
      const targetRouteProps = { ...routeProps.value };
      if (!openCapability('files')) return;
      if (props.ownerRoute) store.openWorkbench();
      Vue.nextTick(() => {
        if (workbenchContextKey.value !== initiatingContextKey) return;
        window.dispatchEvent(new CustomEvent('workbench-open-file-in-active-view', {
          detail: {
            ...eventDetail,
            agentId: targetRouteProps.agentId,
            conversationId: targetRouteProps.conversationId,
            workDir: targetRouteProps.workDir,
            workbenchRouteKey: targetRouteProps.routeKey,
            workspaceGeneration: targetRouteProps.workspaceGeneration,
          },
        }));
      });
    };

    const handleFileItemsChanged = event => {
      if (event.detail?.routeKey !== activeRouteKey.value
        || event.detail?.workspaceGeneration !== activeWorkspaceGeneration.value) return;
      openFileItems.value = Array.isArray(event.detail.files) ? event.detail.files : [];
      activeFilePath.value = event.detail.activePath || '';
      if (openFileItems.value.length > 0) ensureOpenCapability('files');
    };
    const handleDocumentClick = event => {
      if (launcherOpen.value
        && !launcherRoot.value?.contains(event.target)
        && !launcherMenu.value?.contains(event.target)) closeLauncher();
      if (openItemsMenu.visible
        && !openItemsTrigger.value?.contains(event.target)
        && !openItemsMenuElement.value?.contains(event.target)) openItemsMenu.visible = false;
      if (tabContextMenu.visible && !tabContextMenuElement.value?.contains(event.target)) {
        tabContextMenu.visible = false;
      }
    };

    const handleViewportResize = () => {
      scheduleTabOverflowUpdate();
      repositionOpenMenus();
    };
    const isElementRendered = el => {
      if (!el || !el.isConnected) return false;
      if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') return true;
      for (let node = el; node && node !== document.documentElement; node = node.parentElement) {
        const cs = window.getComputedStyle(node);
        if (cs.display === 'none' || cs.visibility === 'hidden') return false;
      }
      return true;
    };
    const handleDocumentKeydown = event => {
      if (event.defaultPrevented || event.key !== 'Escape' || !store.workbenchExpanded) return;
      if (tabContextMenu.visible && isElementRendered(tabContextMenuElement.value)) {
        event.preventDefault();
        const originatingItemId = tabContextMenu.itemId;
        tabContextMenu.visible = false;
        if (originatingItemId) focusWorkbenchItem(originatingItemId);
        return;
      }
      if (openItemsMenu.visible && isElementRendered(openItemsMenuElement.value)) {
        event.preventDefault();
        closeOpenItemsMenu(true);
        return;
      }
      if (launcherOpen.value && isElementRendered(launcherMenu.value)) {
        event.preventDefault();
        closeLauncher(true);
      }
    };

    Vue.onMounted(() => {
      window.addEventListener('open-file-in-explorer', handleOpenFile);
      window.addEventListener('workbench-open-browser', handleOpenBrowser);
      window.addEventListener('workbench-open-capability', handleOpenCapability);
      window.addEventListener('workbench-open-creation', handleOpenCreation);
      window.addEventListener('workbench-file-items-changed', handleFileItemsChanged);
      document.addEventListener('click', handleDocumentClick);
      document.addEventListener('keydown', handleDocumentKeydown);
      if (typeof ResizeObserver !== 'undefined' && panelRoot.value) {
        panelResizeObserver = new ResizeObserver(() => {
          scheduleTabOverflowUpdate();
          repositionOpenMenus();
          notifyWorkbenchResize();
        });
        panelResizeObserver.observe(panelRoot.value);
      }
      window.addEventListener('resize', handleViewportResize);
      scheduleTabOverflowUpdate();
      consumePendingCreationTarget();
    });

    Vue.watch(
      () => [creationsStore.pendingWorkbenchTarget, activeRouteKey.value, hasCreations.value],
      () => consumePendingCreationTarget(),
      { flush: 'post' },
    );

    Vue.watch(
      () => store.workbenchExpanded,
      expanded => {
        if (!expanded) {
          closeLauncher(false);
          closeWorkbenchMenus();
        }
      },
    );

    Vue.watch(
      [activeWorkbenchItemId, workbenchItems],
      () => Vue.nextTick(keepActiveItemVisible),
      { flush: 'post' },
    );

    Vue.watch(
      () => [openItemsMenu.visible, hiddenWorkbenchItemIds.value.length],
      ([visible]) => {
        if (visible) repositionOpenItemsMenu();
      },
      { flush: 'post' },
    );

    Vue.onUnmounted(() => {
      cancelActiveResize();
      window.removeEventListener('open-file-in-explorer', handleOpenFile);
      window.removeEventListener('workbench-open-browser', handleOpenBrowser);
      window.removeEventListener('workbench-open-capability', handleOpenCapability);
      window.removeEventListener('workbench-open-creation', handleOpenCreation);
      window.removeEventListener('workbench-file-items-changed', handleFileItemsChanged);
      document.removeEventListener('click', handleDocumentClick);
      document.removeEventListener('keydown', handleDocumentKeydown);
      window.removeEventListener('resize', handleViewportResize);
      panelResizeObserver?.disconnect();
      panelResizeObserver = null;
    });

    return {
      store,
      browserNavigation,
      rememberBrowserNavigation,
      panelRoot,
      tabRail,
      tabList,
      launcherRoot,
      launcherTrigger,
      launcherMenu,
      launcherOpen,
      openItemsTrigger,
      openItemsMenuElement,
      openItemsMenu,
      tabContextMenuElement,
      tabContextMenu,
      activeCapability,
      activeCapabilityTitleKey,
      activeCapabilityUnavailable,
      activeToolCapability,
      routeHostState,
      openCapabilities,
      activeWorkbenchItemId,
      workbenchItems,
      visibleWorkbenchItems,
      hiddenWorkbenchItems,
      capabilityCards,
      routeProps,
      activeRouteKey,
      workbenchContextKey,
      openCapability,
      closeCapability,
      toggleLauncher,
      handleLauncherButtonKeydown,
      handleLauncherMenuKeydown,
      closeWorkbenchItem,
      selectWorkbenchItem,
      selectItemFromMenu,
      toggleOpenItemsMenu,
      handleOpenItemsButtonKeydown,
      handleOpenItemsMenuKeydown,
      showTabContextMenu,
      runTabContextAction,
      handleWorkbenchTabKeydown,
      isCapabilityActivated,
      hasTerminal,
      hasExplorer,
      hasCreations,
      canOpenBrowser,
      hasBrowser,
      panelStyle,
      startResize,
    };
  }
};
