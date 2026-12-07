import { yeaftHistoryIdentityKey } from '../stores/helpers/yeaft-history-identity.js';
import { provideCanvasComposerDraft } from '../utils/canvas-context.js';
import DigitalPersonPage from './DigitalPersonPage.js';
import ScheduledTaskBar from './ScheduledTaskBar.js';
import ScheduledTaskNotifications from './ScheduledTaskNotifications.js';
import NavigationIcon from './NavigationIcon.js';
import ChatInput from './ChatInput.js';
import { createSessionPeerNavigation, SESSION_PEER_NAVIGATION } from '../utils/session-collaboration.js';
import { alertDialog, confirmDialog } from '../utils/dialog.js';
import AgentInstaller from './AgentInstaller.js';
import MessageList from './MessageList.js';
import SettingsPanel from './SettingsPanel.js';
import AgentSettingsPanel from './AgentSettingsPanel.js';
import YeaftSidebar from './YeaftSidebar.js';
import SessionSidebarResizeHandle from './SessionSidebarResizeHandle.js';
import SessionInviteModal from './SessionInviteModal.js';
import SessionCreateModal from './SessionCreateModal.js';
import SessionSceneSelect from './SessionSceneSelect.js';
import SessionSettingsModal from './SessionSettingsModal.js';
import PluginCenterPage from './PluginCenterPage.js';
import WorkbenchPanel from './WorkbenchPanel.js';
import YeaftDebugPanel from './YeaftDebugPanel.js';
import VpTimelinePane from './VpTimelinePane.js';
import YeaftSessionActions from './YeaftSessionActions.js';
import YeaftConversationOutline from './YeaftConversationOutline.js';
import WorkCenterPage from './WorkCenterPage.js';
import { parseMentions } from '../utils/parseMentions.js';
import { sessionActivityRows } from '../stores/helpers/session-activity.js';
import { liveSessionToolsByExecution } from '../stores/helpers/session-tool-details.js';
import { buildModelSelectionRows, composerModelCatalog, getSessionEffortDisplay, getSelectableModelEfforts, modelOptionMatchesRef, resolveSessionModelRef } from '../utils/modelRefs.js';
import {
  clearOverlayPointerGesture,
  shouldDismissFromOverlayClick,
  trackOverlayPointerDown,
  trackOverlayPointerUp,
} from '../utils/overlay-dismiss.js';
import { shouldShowYeaftOnboardingGuide } from '../utils/yeaftOnboarding.js';
import { hasUsableYeaftAgent, resolveActiveSessionIdForSettings } from '../utils/yeaftSessionSettings.js';
import { revealOutlineResult, shouldDismissHistorySearch } from '../utils/message-search-navigation.js';

const HISTORY_SENDER_PREFERENCES_KEY = 'yeaft-history-sender-preferences';
const HISTORY_SENDER_ALL = '__all__';
const DEFAULT_HISTORY_SENDER = 'user';

function historySenderPreferenceId(agentId, sessionId) {
  return agentId && sessionId ? `${agentId}:${sessionId}` : '';
}

function resolveHistorySenderStorage(storage) {
  if (storage !== undefined) return storage;
  try {
    return globalThis.localStorage;
  } catch {
    return null;
  }
}

function readHistorySenderPreferences(storage) {
  try {
    const value = JSON.parse(storage?.getItem(HISTORY_SENDER_PREFERENCES_KEY) || '{}');
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

export function loadHistorySenderPreference({ agentId, sessionId, validKeys = [], storage } = {}) {
  const defaultSender = validKeys.length === 0 || validKeys.includes(DEFAULT_HISTORY_SENDER)
    ? DEFAULT_HISTORY_SENDER
    : '';
  const id = historySenderPreferenceId(agentId, sessionId);
  if (!id) return defaultSender;
  const resolvedStorage = resolveHistorySenderStorage(storage);
  const preferences = readHistorySenderPreferences(resolvedStorage);
  if (!Object.prototype.hasOwnProperty.call(preferences, id)) return defaultSender;
  const senderKey = typeof preferences[id] === 'string' ? preferences[id] : '';
  if (senderKey === HISTORY_SENDER_ALL) return '';
  if (senderKey && validKeys.includes(senderKey)) return senderKey;
  delete preferences[id];
  try { resolvedStorage?.setItem(HISTORY_SENDER_PREFERENCES_KEY, JSON.stringify(preferences)); } catch { /* best effort */ }
  return defaultSender;
}

export function saveHistorySenderPreference({ agentId, sessionId, senderKey, storage } = {}) {
  const id = historySenderPreferenceId(agentId, sessionId);
  if (!id) return false;
  const resolvedStorage = resolveHistorySenderStorage(storage);
  if (!resolvedStorage) return false;
  const preferences = readHistorySenderPreferences(resolvedStorage);
  preferences[id] = senderKey || HISTORY_SENDER_ALL;
  try {
    resolvedStorage.setItem(HISTORY_SENDER_PREFERENCES_KEY, JSON.stringify(preferences));
    return true;
  } catch {
    return false;
  }
}

function sessionTaskSortTime(task) {
  const raw = task?.updatedAt || task?.endedAt || task?.createdAt;
  const ms = raw ? Date.parse(raw) : NaN;
  return Number.isFinite(ms) ? ms : 0;
}

export function visibleSessionStatusTasks(taskMap) {
  return Object.values(taskMap || {})
    .filter(task => task?.status === 'running')
    .sort((a, b) => sessionTaskSortTime(b) - sessionTaskSortTime(a));
}

export default {
  name: 'YeaftPage',
  components: { DigitalPersonPage, ScheduledTaskBar, ScheduledTaskNotifications, NavigationIcon, ChatInput, AgentInstaller, MessageList, SettingsPanel, AgentSettingsPanel, YeaftSidebar, SessionSidebarResizeHandle, SessionInviteModal, SessionCreateModal, SessionSceneSelect, SessionSettingsModal, PluginCenterPage, WorkbenchPanel, WorkCenterPage, YeaftDebugPanel, VpTimelinePane, YeaftSessionActions, YeaftConversationOutline },
  template: `
    <div class="yeaft-page" ref="pageRef">
      <!-- Mobile sidebar overlay -->
      <div :inert="store.digitalPersonOpen && digitalPersonModalOpen ? true : undefined" class="yeaft-sidebar-overlay" v-if="store.sessionSidebarOpen && isMobile && !store.workCenterOpen" @click="store.closeSessionSidebar()"></div>

      <!-- Left Sidebar — V2 (task-341: V2 is the only sidebar now). -->
      <!-- Legacy sidebar event alias; canonical settings dialog uses session terminology. -->
      <YeaftSidebar
        id="session-sidebar"
        :inert="store.digitalPersonOpen && digitalPersonModalOpen ? true : undefined"
        v-show="!store.workCenterOpen"
        :collapsed="effectiveSidebarCollapsed"
        @select-group="onSelectGroupV2"
        @select-chat="onSelectChat"
        @toggle-sidebar="toggleSidebar"
        @back="goBack"
        @open-settings="openSettings()"
        @open-agent-settings="openAgentSettings"
        @open-group-settings="openSessionSettings"
      />
      <SessionSidebarResizeHandle v-if="!store.workCenterOpen && !effectiveSidebarCollapsed && !isMobile"
        :inert="store.digitalPersonOpen && digitalPersonModalOpen ? true : undefined" controls="session-sidebar" />

      <ScheduledTaskNotifications :store="store" />
      <DigitalPersonPage v-if="store.legacyProductSurfacesEnabled && store.digitalPersonOpen" @toggle-sidebar="store.toggleSessionSidebar()" @interaction-blocked="digitalPersonModalOpen = $event" />
      <WorkCenterPage v-else-if="store.legacyProductSurfacesEnabled && store.workCenterOpen" />
      <PluginCenterPage v-else-if="store.pluginCenterOpen" @close="store.closePluginCenter()" @toggle-sidebar="toggleSidebar" />

      <!-- Center Conversation. The Session status pane is rendered as a
           sibling to the RIGHT of this main column; turn debug opens as the
           far-right detail pane only from a finished AI message. -->
      <div v-else class="yeaft-main" :class="{ 'workbench-active': canUseWorkbench && store.workbenchExpanded, 'workbench-maximized': canUseWorkbench && store.workbenchMaximized && store.workbenchExpanded }">
        <!-- Center column: topbar + (settings | empty-hero | MessageList) + ChatInput. -->
        <div class="yeaft-main-center">
        <!-- Conversation actions only; Task controls live in Session status. -->
        <div class="yeaft-conversation-header">
        <div class="yeaft-topbar">
        <!-- task-341: sidebar-toggle moved from topbar into V2 sidebar header. -->
        <!-- task-fix-mobile-group-settings: re-add a mobile-only ☰ here so
             that after the sidebar collapses on group select the user
             still has a way back. CSS hides it on desktop (≥768px). -->
          <button
            class="yeaft-topbar-sidebar-toggle"
            @click="toggleSidebar"
            :title="$t('chat.sidebar.expand')"
            :aria-label="$t('chat.sidebar.expand')"
          >
            <NavigationIcon name="menu" :size="18" />
          </button>

        <!-- task-339-F1: SessionSelector removed from topbar — groups now surface via sidebar section. -->

          <div class="yeaft-topbar-context">
            <div v-if="topbarFolderPath" class="yeaft-topbar-folder" :title="topbarFolderPath">
              <span class="yeaft-topbar-folder-path">{{ topbarFolderPath }}</span>
            </div>
            <div class="yeaft-topbar-title-group" :title="showOnboardingGuide ? $t('yeaft.onboarding.topbarTitle') : (topbarSessionTitle || topbarGroup?.id || '')">
              <div class="yeaft-topbar-session-title">{{ showOnboardingGuide ? $t('yeaft.onboarding.topbarTitle') : (topbarSessionTitle || $t('yeaft.session.create.untitled')) }}</div>
            </div>
          </div>

          <YeaftSessionActions
            ref="sessionActions"
            v-if="!showOnboardingGuide"
            class="yeaft-topbar-right"
            :show-fork="!!forkSessionRow"
            :fork-disabled="!!forkUnavailableReason"
            :fork-state="activeSessionForkState"
            :fork-title="activeSessionForkState === 'copying' ? $t('yeaft.session.copying') : (activeSessionForkState === 'success' ? $t('yeaft.session.copyComplete') : (forkUnavailableReason ? $t('yeaft.session.error.' + forkUnavailableReason) : $t('yeaft.session.copy')))"
            @fork-session="forkCurrentSession"
            :search-open="historySearchOpen"
            :session-status-visible="sessionStatusVisible"
            :workbench-visible="store.workbenchExpanded"
            :can-use-workbench="canUseWorkbench"
            :show-page-reload="isMobile"
            @toggle-search="toggleHistorySearch"
            @toggle-session-status="toggleSessionStatus"
            @toggle-workbench="toggleWorkbench"
            @reload-page="reloadPage"
          />
        </div>

        </div>

        <YeaftConversationOutline
          v-if="historySearchOpen && !showOnboardingGuide"
          ref="historySearchRef"
          :outline-state="historyOutlineState"
          :search-state="store.yeaftHistorySearchState"
          :active-message-id="historySearchActiveMessageId"
          :hide-speaker-identity="ordinarySession"
          @query="onHistorySearchQuery"
          @move="historySearchActiveMessageId = $event"
          @preview="previewHistorySearchResult"
          @select="selectHistorySearchResult"
          @load-older="loadOlderHistoryOutline"
          @load-more-search="loadMoreHistorySearchResults"
          @close="closeHistorySearch"
        />

        <div class="yeaft-conversation-body">
          <div
            v-if="!showSettings && !showOnboardingGuide && (store.yeaftSessionHydrateError || store.yeaftHistoryLoadError)"
            class="yeaft-history-load-error"
            :class="{ 'has-messages': store.yeaftVisibleMessages.length > 0 }"
            role="alert"
          >
            <span>{{ $t(store.yeaftSessionHydrateError ? 'yeaft.sessionInventory.error' : (store.yeaftHistoryLoadError === 'history_payload_too_large' ? 'yeaft.historyLoad.tooLarge' : 'yeaft.historyLoad.error')) }}</span>
            <button type="button" class="btn-secondary" @click="store.yeaftSessionHydrateError ? retryConversationInventory() : reloadMessages()">{{ $t(store.yeaftSessionHydrateError ? 'yeaft.sessionInventory.retry' : 'yeaft.historyLoad.retry') }}</button>
          </div>
        <p v-if="deleteTurnStatus" class="yeaft-delete-turn-status" role="status">{{ $t('yeaft.deleteTurn.' + deleteTurnStatus) }}</p>
        <!-- H2.f.6: YeaftFeatureDetailView removed — cross-thread aggregation
             retired with the multi-thread engine; the task-detail view had
             no message data source after H2.f.1, so it's been deleted.
             Clicking a sidebar task still highlights it but the main pane
             stays on the conversation stream. -->

        <!-- No-session onboarding — when there is no Session, the bottom input
             cannot send anywhere. Replace the chat chrome with setup guidance
             instead of inviting the user to type into a dead input. -->
        <section
          v-if="!showSettings && showOnboardingGuide"
          class="yeaft-onboarding"
          :aria-label="$t('yeaft.onboarding.ariaLabel')"
        >
          <div class="yeaft-onboarding-shell">
            <div class="yeaft-onboarding-copy-block">
              <div class="yeaft-onboarding-eyebrow">{{ $t('yeaft.onboarding.eyebrow') }}</div>
              <h1 class="yeaft-onboarding-title">{{ $t('yeaft.onboarding.title') }}</h1>
              <p class="yeaft-onboarding-subtitle">{{ $t('yeaft.onboarding.subtitle') }}</p>
              <p v-if="agentSecretLoading" class="yeaft-onboarding-note">{{ $t('yeaft.onboarding.secretLoading') }}</p>
              <p v-else-if="agentSecretError" class="yeaft-onboarding-note is-error">{{ agentSecretError }}</p>
              <div class="yeaft-onboarding-actions">
                <button type="button" class="btn-primary yeaft-onboarding-primary" @click="openSessionCreate">
                  {{ $t('yeaft.onboarding.createSession') }}
                </button>
              </div>
            </div>

            <div class="yeaft-onboarding-terminal" role="list">
              <article class="yeaft-onboarding-step" role="listitem">
                <div class="yeaft-onboarding-step-head">
                  <span class="yeaft-onboarding-step-index">1</span>
                  <div>
                    <h2>{{ $t('yeaft.onboarding.installTitle') }}</h2>
                    <p>{{ $t('yeaft.onboarding.installDesc') }}</p>
                  </div>
                </div>
                <AgentInstaller
                  :agent-secret="agentSecret"
                  :loading="agentSecretLoading"
                  :error="agentSecretError"
                  @open-settings="openSettings({ tab: 'security' })"
                />
              </article>
            </div>
          </div>
        </section>

        <div
          v-if="!showSettings && !showOnboardingGuide && !conversationInventoryReady && !store.yeaftSessionHydrateError && store.yeaftVisibleMessages.length === 0"
          class="initial-message-loading yeaft-conversation-bootstrap-loading"
          role="status"
          aria-live="polite"
        >
          <div class="initial-message-loading-spinner" aria-hidden="true"></div>
          <div class="initial-message-loading-text">{{ $t('chat.session.loadingHistory') }}</div>
        </div>

        <div
          v-if="!showSettings && conversationInventoryReady && waitingForLastViewedSession"
          class="yeaft-history-load-error"
          role="status"
        >
          <span>{{ $t('yeaft.sessionInventory.lastViewedUnavailable') }}</span>
          <button type="button" class="btn-secondary" @click="retryConversationInventory">{{ $t('yeaft.sessionInventory.retry') }}</button>
        </div>

        <p v-if="!showSettings && !showOnboardingGuide && showSessionChoice" class="yeaft-history-load-error" role="status">
          {{ $t('yeaft.sessionInventory.chooseSession') }}
        </p>

        <!-- Messages Area — reuse standard MessageList for identical rendering -->
        <!-- task-fix-empty-group: hero state replaces MessageList when the
             active group has no roster — gives the user a single, clear
             next step instead of a blank canvas. The modal still pops on
             top for groups the user hasn't dismissed yet. -->
        <div
          v-if="!showSettings && !showOnboardingGuide && conversationInventoryReady && isActiveGroupEmpty && store.yeaftVisibleMessages.length === 0 && !store.yeaftInitialHistoryLoading && !store.yeaftHistoryLoadError"
          class="yeaft-empty-group-hero"
        >
          <div class="yeaft-empty-group-hero__icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="28" height="28"><path fill="currentColor" d="M16 11c1.66 0 3-1.34 3-3s-1.34-3-3-3-3 1.34-3 3 1.34 3 3 3zm-8 0c1.66 0 3-1.34 3-3S9.66 5 8 5 5 6.34 5 8s1.34 3 3 3zm0 2c-2.33 0-7 1.17-7 3.5V19h14v-2.5C15 14.17 10.33 13 8 13zm8 0c-.29 0-.62.02-.97.05 1.16.84 1.97 1.97 1.97 3.45V19h6v-2.5c0-2.33-4.67-3.5-7-3.5z"/></svg>
          </div>
          <h2 class="yeaft-empty-group-hero__title">{{ $t('yeaft.session.empty.title') }}</h2>
          <p class="yeaft-empty-group-hero__hint">
            {{ $t('yeaft.session.empty.hint', { name: inviteGroupName || '' }) }}
          </p>
          <button type="button" class="yeaft-empty-group-hero__cta" @click="onInviteOpenLibrary">
            {{ $t('yeaft.session.empty.cta') }}
          </button>
        </div>
        <MessageList
          ref="messageListRef"
          v-if="!showSettings && !showOnboardingGuide && !waitingForLastViewedSession && !showSessionChoice && (conversationInventoryReady || store.yeaftVisibleMessages.length > 0) && (!isActiveGroupEmpty || store.yeaftVisibleMessages.length > 0 || store.yeaftInitialHistoryLoading)"
          :hide-speaker-identity="ordinarySession"
          :tools-in-status="ordinarySession && !!topbarGroup"
          :compact-waiting-phase="!showSessionStatus"
          lane-waiting-phase
          :live-execution-keys="sessionLiveExecutionKeys"
          :session-activity="sessionActivity"
          :fork-from-turn-enabled="forkFromTurnEnabled"
          :fork-from-turn-disabled="!!forkUnavailableReason"
          :fork-from-turn-title="forkUnavailableReason ? $t('yeaft.session.error.' + forkUnavailableReason) : $t('yeaft.session.forkFromTurnHint')"
          :delete-turn-action-for="deleteTurnActionFor"
          @delete-turn="deleteTurn"
          @fork-from-turn="forkFromTurn"
          @quote-message="setMessageQuote"
          @edit-message-as-new="editMessageAsNew"
        />
        </div>

        <!-- Input Area -->
        <ChatInput
          v-if="!showSettings && !showOnboardingGuide && !waitingForLastViewedSession && !showSessionChoice"
          ref="chatInputRef"
          class="yeaft-session-input"
          :conversation-id="store.yeaftConversationId"
          :draft-key="yeaftInputDraftKey"
          :send-fn="sendMessage"
          :collaboration-source="topbarGroup"
          :hide-vp-mentions="sceneSession"
          quick-send-enabled
          :quote="messageQuote"
          :cancel-fn="cancelYeaft"
          :show-stop="isProcessing"
          :collapse-start-actions="isMobile && ordinarySession && !!topbarGroup"
          @close-start-actions="closeComposerMenu('scene')"
          :disabled="isActiveSessionCopying"
          disabled-placeholder-key="yeaft.session.copying"
          placeholder-key="yeaft.placeholder"
          @remove-quote="messageQuote = null"
          @quote-consumed="messageQuote = null"
        >
          <template #actions-start="{ inActionMenu }">
            <SessionSceneSelect
              v-if="ordinarySession && topbarGroup"
              :key="JSON.stringify([sceneAgentId, topbarGroup.id])"
              :session="topbarGroup"
              :agent-id="sceneAgentId"
              :open="composerMenuOpen === 'scene'"
              :in-action-menu="inActionMenu"
              :disabled="isActiveSessionCopying || store.connectionState !== 'connected' || store.hasAgentCapability?.(sceneAgentId, 'session_scenes') === false"
              @update:open="$event ? (composerMenuOpen = 'scene') : closeComposerMenu('scene')"
            />
          </template>
          <template #actions-end-before>
            <div class="yeaft-composer-model-controls" :aria-busy="store.sessionModelSelectionFor(topbarGroup?.id, store.currentAgent) ? 'true' : 'false'">
              <div
                class="yeaft-composer-choice yeaft-composer-model-choice"
                :class="{ 'is-open': composerMenuOpen === 'model' }"
                @focusout="onComposerMenuFocusout($event, 'model')"
              >
                <button
                  type="button"
                  class="yeaft-composer-model"
                  @click.stop="toggleComposerMenu('model')"
                  :title="$t('yeaft.modelMenu.label')"
                  aria-haspopup="menu"
                  :aria-expanded="composerMenuOpen === 'model' ? 'true' : 'false'"
                >
                  <span class="yeaft-composer-model-name">{{ topbarModelLabel || $t('settings.llm.selectModel') }}</span>
                  <span v-if="store.yeaftModelsRefreshing" class="yeaft-model-refreshing">{{ $t('common.loading') || 'Loading' }}</span>
                  <svg class="yeaft-model-chevron" :class="{ open: composerMenuOpen === 'model' }" viewBox="0 0 24 24" width="12" height="12" aria-hidden="true"><path fill="currentColor" d="M7 10l5 5 5-5z"/></svg>
                </button>
                <div v-if="composerMenuOpen === 'model'" class="yeaft-model-dropdown yeaft-composer-model-dropdown" role="menu" :aria-label="$t('settings.llm.selectModel')">
                  <div class="yeaft-model-list">
                    <button
                      v-for="row in topbarModelRows"
                      :key="row.modelRef"
                      type="button"
                      class="yeaft-model-option"
                      :class="{ active: modelOptionMatchesRef(row.model, topbarModel) }"
                      role="menuitemradio"
                      :aria-checked="modelOptionMatchesRef(row.model, topbarModel) ? 'true' : 'false'"
                      @click="selectModel(row.modelRef, row.defaultEffort)"
                    >
                      <span class="yeaft-model-check" aria-hidden="true">{{ modelOptionMatchesRef(row.model, topbarModel) ? '✓' : '' }}</span>
                      <span class="yeaft-model-option-main">
                        <span class="yeaft-model-option-label">{{ row.label }}</span>
                        <span class="yeaft-model-option-meta" v-if="row.model.provider || row.model.contextWindow">
                          <span class="yeaft-model-option-provider" v-if="row.model.provider">{{ row.model.provider }}</span>
                          <span class="yeaft-model-option-ctx" v-if="row.model.contextWindow">{{ formatModelCtx(row.model) }}</span>
                        </span>
                      </span>
                    </button>
                  </div>
                  <button type="button" class="yeaft-model-config-option" @click="openLlmConfig">
                    <span class="yeaft-model-config-label">{{ $t('settings.llm.configureMenu') }}</span>
                    <span class="yeaft-model-config-hint">{{ $t('yeaft.modelMenu.configureHint') }}</span>
                  </button>
                </div>
              </div>

              <div
                v-if="topbarEffortOptions.length"
                class="yeaft-composer-choice yeaft-composer-effort-choice"
                :class="{ 'is-open': composerMenuOpen === 'effort' }"
                @focusout="onComposerMenuFocusout($event, 'effort')"
              >
                <button
                  type="button"
                  class="yeaft-composer-effort"
                  @click.stop="toggleComposerMenu('effort')"
                  :title="$t(topbarEffort === 'unavailable' ? 'yeaft.modelMenu.savedEffortUnavailable' : 'yeaft.modelMenu.effort')"
                  aria-haspopup="menu"
                  :aria-expanded="composerMenuOpen === 'effort' ? 'true' : 'false'"
                >
                  <span>{{ $t('yeaft.modelMenu.effort.' + topbarEffort) }}</span>
                  <svg class="yeaft-model-chevron" :class="{ open: composerMenuOpen === 'effort' }" viewBox="0 0 24 24" width="12" height="12" aria-hidden="true"><path fill="currentColor" d="M7 10l5 5 5-5z"/></svg>
                </button>
                <div v-if="composerMenuOpen === 'effort'" class="yeaft-model-dropdown yeaft-composer-effort-dropdown" role="menu" :aria-label="$t('yeaft.modelMenu.effort')">
                  <button
                    v-for="effort in topbarEffortOptions"
                    :key="effort"
                    type="button"
                    class="yeaft-model-option yeaft-composer-effort-option"
                    :class="{ active: effort === topbarEffort }"
                    role="menuitemradio"
                    :aria-checked="effort === topbarEffort ? 'true' : 'false'"
                    @click="selectEffort(effort)"
                  >
                    <span class="yeaft-model-check" aria-hidden="true">{{ effort === topbarEffort ? '✓' : '' }}</span>
                    <span class="yeaft-model-option-label">{{ $t('yeaft.modelMenu.effort.' + effort) }}</span>
                  </button>
                </div>
              </div>
            </div>
          </template>
        </ChatInput>
        </div><!-- /.yeaft-main-center -->
      </div>

      <WorkbenchPanel v-if="canUseWorkbench && !store.digitalPersonOpen" v-show="!store.workCenterOpen" />

      <!-- Session status pane: announcement + execution activity + background tasks.
           It sits to the right of the conversation and to the left of debug. -->
      <VpTimelinePane
        ref="sessionStatusPane"
        v-if="!store.workCenterOpen && !store.pluginCenterOpen && !store.digitalPersonOpen && !showOnboardingGuide"
        v-show="showSessionStatus"
        :rows="sessionActivity"
        :tools-by-execution="sessionToolsByExecution"
        :key="sessionStatusIdentity"
        :visible="showSessionStatus"
        :tasks="sessionStatusTasksForActiveSession"
        :announcement-text="sessionStatusAnnouncementText"
        :stopping-tasks-by-id="store.yeaftStoppingTasksById"
        :class="{ 'mobile-session-status': isNarrowDetail }"
        :style="timelineWidthStyle"
        @start-resize="startTimelineResize"
        @stop-turn="stopActivityTurn"
        @toggle-pause-turn="store.setYeaftTurnPaused($event)"
        @edit-announcement="openAnnouncementSettings"
        @cancel-task="onCancelTaskFromTimeline"
        @close="dismissSessionStatus"
      >
        <template #scheduled-task>
          <ScheduledTaskBar v-if="topbarGroup?.task" :key="(topbarGroup.agentId || store.currentAgent) + ':' + topbarGroup.id" :session="topbarGroup" :agent-id="topbarGroup.agentId || store.currentAgent" @configure="openSessionSettings({ sessionId: topbarGroup.id, agentId: topbarGroup.agentId || store.currentAgent, section: 'task' })" />
        </template>
      </VpTimelinePane>

      <!-- Right Detail Panel — only rendered when debug mode is on. The
           legacy "tasks memory" placeholder + collapse-toggle were retired
           in task-yeaft-group-ui-cleanup; the debug panel is the only
           right-pane content today, and it should not occupy layout space
           unless explicitly opened. -->
      <aside
        v-if="!store.workCenterOpen && !store.pluginCenterOpen && !store.digitalPersonOpen && debugMode"
        class="yeaft-detail"
        :class="{ resizing: isResizingDetail, 'mobile-debug': isNarrowDetail }"
        :style="detailWidthStyle"
        ref="detailPanel"
      >
        <div class="yeaft-detail-drag-handle" :class="{ active: isResizingDetail }" @mousedown.prevent="startDetailResize"></div>
        <YeaftDebugPanel @close="closeDebug" />
      </aside>

      <!-- Keep global Settings outside the conversation/Work Center branch so
           the shared sidebar entry works from either content surface. -->
      <AgentSettingsPanel v-if="showAgentSettings" :initial-agent-id="agentSettingsAgentId" :initial-category="agentSettingsInitialCategory" @close="showAgentSettings = false" />
      <SettingsPanel
        v-if="showSettings"
        :visible="showSettings"
        default-tab="yeaft"
        :initial-tab="settingsEntry.tab"
        :initial-sub-tab="settingsEntry.subTab"
        @close="showSettings = false"
      />

      <!-- task-fix-group-member-editor: invite modal CTA now opens the
           group's member editor directly (the previous flow dumped the
           user into VP-Settings, where there was no add-to-group UI). -->
      <SessionInviteModal
        v-if="!store.workCenterOpen && !store.pluginCenterOpen && !store.digitalPersonOpen && shouldShowInviteModal"
        :group-name="inviteGroupName"
        @open-library="onInviteOpenLibrary"
        @dismiss="onInviteDismiss"
      />

      <SessionCreateModal
        v-if="sessionCreateOpen"
        @close="sessionCreateOpen = false"
        @created="onSessionCreated"
      />

      <!-- task-fix-group-member-editor → unified SessionSettingsModal: a
           single dialog (session / members / memory) owned at this level
           so the empty-group hero CTA, the sidebar settings action, the
           invite-modal CTA, and the legacy openMemberEditor shim all
           converge here. -->
      <SessionSettingsModal
        v-if="groupSettingsOpen && groupSettingsId"
        :group-id="groupSettingsId"
        :agent-id="groupSettingsAgentId"
        :initial-section="groupSettingsSection"
        :initial-edit-vp-id="groupSettingsEditVpId"
        @close="closeGroupSettings"
        @open-vp-library="openVpLibraryFromGroupSettings"
      />
    </div>
  `,
  setup() {
    const store = Pinia.useChatStore();
    const digitalPersonModalOpen = Vue.ref(false);
    const authStore = Pinia.useAuthStore();
    // PR-3: VP roster is the source of truth for timeline ordering and
    // locale-aware naming. Read from the dedicated vp store rather than
    // reaching into the chat store so the helper signature stays clean.
    const vpStore = Pinia.useVpStore();

    const inst = Vue.getCurrentInstance();
    const $t = (inst && inst.appContext.config.globalProperties.$t) || ((key) => key);

    // task-yeaft-group-ui-cleanup: debug mode now starts OFF (was always
    // visible as a "tasks memory / coming soon" placeholder). The right
    // detail panel is only rendered when debugMode is on, so the
    // conversation column gets the full width by default.
    // Turn-level debug: the detail panel visibility follows the store's
    // `yeaftDebugPanel.open`; finished AI turns are the sole entry point.
    const debugMode = Vue.computed(() => !!(
      store.yeaftDebugPanel && store.yeaftDebugPanel.open
    ));
    const composerMenuOpen = Vue.ref(null);
    const showSettings = Vue.ref(false);
    const showAgentSettings = Vue.ref(false);
    const agentSettingsAgentId = Vue.ref(null);
    const agentSettingsInitialCategory = Vue.ref('operations');
    const sessionCreateOpen = Vue.ref(false);
    const agentSecret = Vue.ref('');
    const agentSecretLoading = Vue.ref(false);
    const agentSecretError = Vue.ref('');
    const settingsEntry = Vue.ref({ tab: '', subTab: '' });
    const chatInputRef = Vue.ref(null);
    const messageQuote = Vue.ref(null);
    const pageRef = Vue.ref(null);
    const messageListRef = Vue.ref(null);
    Vue.provide(SESSION_PEER_NAVIGATION, createSessionPeerNavigation(store,
      () => store.activeSessionRoute?.agentId,
      target => messageListRef.value?.revealMessage?.(target), Vue.nextTick));
    const historySearchRef = Vue.ref(null);
    const historySearchOpen = Vue.ref(false);
    const historySearchActiveMessageId = Vue.ref(null);
    const historyOutlineState = Vue.computed(() => store.getYeaftHistoryOutlineState());
    const historySearchQuery = Vue.ref(store.yeaftHistorySearchState?.query || '');
    let historySearchTimer = null;
    const sessionsStore = () => {
      try {
        return window.Pinia?.useSessionsStore?.() || null;
      } catch { return null; }
    };
    const historySearchIdentity = () => {
      const gs = sessionsStore();
      return {
        agentId: store.currentAgent || null,
        sessionId: store.yeaftActiveSessionFilter || gs?.activeSessionId || null,
      };
    };
    const rememberedHistorySender = () => DEFAULT_HISTORY_SENDER;
    const resetHistorySearchState = (senderKey = '') => {
      const { agentId, sessionId } = historySearchIdentity();
      store.yeaftHistorySearchState = {
        requestId: null,
        agentId,
        sessionId,
        query: '',
        senderKey,
        loading: false,
        results: [],
        hasMore: false,
        nextBeforeSeq: null,
        error: null,
      };
    };
    const yeaftInputDraftKey = Vue.computed(() => {
      const agentId = store.currentAgent || 'agent';
      const gs = sessionsStore();
      const sessionId = store.yeaftActiveSessionFilter || gs?.activeSessionId || 'session';
      return `yeaft:${agentId}:${sessionId}`;
    });
    provideCanvasComposerDraft(store, yeaftInputDraftKey);
    Vue.watch(yeaftInputDraftKey, () => {
      messageQuote.value = null;
      if (composerMenuOpen.value === 'scene') composerMenuOpen.value = null;
    });
    let mobileViewportRaf = null;
    let mobileViewportRecoverTimer = null;

    const isTextEditingElement = (el) => {
      if (!el) return false;
      const tag = String(el.tagName || '').toLowerCase();
      return tag === 'textarea' || tag === 'input' || el.isContentEditable === true;
    };

    const syncMobileViewportHeight = ({ recoverScroll = false } = {}) => {
      const page = pageRef.value;
      if (!page) return;
      if (!isMobile.value) {
        page.style.removeProperty('--yeaft-visual-viewport-height');
        return;
      }

      const vv = window.visualViewport;
      const height = Math.max(1, Math.round(vv?.height || window.innerHeight || 1));
      page.style.setProperty('--yeaft-visual-viewport-height', `${height}px`);

      if (!recoverScroll) return;
      const keyboardLikelyOpen = vv && window.innerHeight
        ? vv.height < window.innerHeight * 0.85
        : false;
      if (keyboardLikelyOpen || isTextEditingElement(document.activeElement)) return;
      window.scrollTo(0, 0);
    };

    const scheduleMobileViewportSync = (opts = {}) => {
      if (mobileViewportRaf != null) cancelAnimationFrame(mobileViewportRaf);
      mobileViewportRaf = requestAnimationFrame(() => {
        mobileViewportRaf = null;
        syncMobileViewportHeight(opts);
      });
    };

    const scheduleMobileViewportRecovery = () => {
      scheduleMobileViewportSync({ recoverScroll: true });
      if (mobileViewportRecoverTimer) clearTimeout(mobileViewportRecoverTimer);
      mobileViewportRecoverTimer = setTimeout(() => {
        mobileViewportRecoverTimer = null;
        scheduleMobileViewportSync({ recoverScroll: true });
      }, 260);
    };

    // Client Browser needs only an owning Session route. Agent-local tools
    // retain their capability checks inside WorkbenchPanel.
    const canUseWorkbench = Vue.computed(() => Boolean(store.activeSessionRoute));

    // task-341: V2 sidebar is the only sidebar; flag kept as constant
    // for callers that still read it.
    const sidebarV2Enabled = Vue.computed(() => true);

    // task-fix (group-switch): clicking a group row in the sidebar narrows
    // the main pane to that group's messages. The store handles filter
    // mutex (task filter is cleared).
    const onSelectGroupV2 = (g) => {
      const id = g && g.id ? g.id : null;
      if (!id) return;
      if (isMobile.value) closeSessionStatus();
      store.setActiveSessionFilter(id, { agentId: g.agentId || null });
      if (isMobile.value) store.closeSessionSidebar();
    };

    // Yeaft Chat Mode (1:1): clicking a chat row narrows the main pane to
    // that chat. Setting an active chat also clears any group filter via
    // the store, so the two modes are mutually exclusive in the main pane.
    const onSelectChat = (_c) => {
      // Phase 4: chat container removed. Sidebar no longer emits select-chat;
      // handler retained as a defensive no-op for any straggler emit.
    };


    // task-yeaft-remove-sidebar-search (2026-05-08): the sidebar search
    // box was retired, so the Esc-to-refocus handler that paired with
    // it is gone too.

    // Detail panel resizable width
    const detailPanel = Vue.ref(null);
    const isResizingDetail = Vue.ref(false);
    // task-345: Align to Chat right-panel tokens.
    // - ExpertPanel.open fixed width: 320px (web/styles/expert-panel.css)
    // - SubAgentPanel.open.expanded: width 40%, min 360, max 600 (web/styles/subagent-panel.css)
    // Yeaft detail is resizable; MIN matches ExpertPanel base, DEFAULT clamped like SubAgentPanel expanded.
    const DETAIL_MIN_WIDTH = 320;
    const DETAIL_DEFAULT_WIDTH = Math.max(DETAIL_MIN_WIDTH, Math.round(window.innerWidth * 0.25));
    const savedDetailWidth = localStorage.getItem('yeaft-debug-width');
    const detailWidth = Vue.ref(savedDetailWidth ? parseInt(savedDetailWidth, 10) : DETAIL_DEFAULT_WIDTH);

    const detailWidthStyle = Vue.computed(() => {
      return { '--yeaft-detail-width': detailWidth.value + 'px' };
    });

    const startDetailResize = (e) => {
      isResizingDetail.value = true;
      const startX = e.clientX;
      const startWidth = detailWidth.value;
      const maxWidth = window.innerWidth * 0.6;

      const onMouseMove = (ev) => {
        // Panel is on the right, so dragging left = wider
        const delta = startX - ev.clientX;
        const newWidth = Math.min(maxWidth, Math.max(DETAIL_MIN_WIDTH, startWidth + delta));
        detailWidth.value = newWidth;
      };

      const onMouseUp = () => {
        isResizingDetail.value = false;
        document.removeEventListener('mousemove', onMouseMove);
        document.removeEventListener('mouseup', onMouseUp);
        localStorage.setItem('yeaft-debug-width', String(detailWidth.value));
      };

      document.addEventListener('mousemove', onMouseMove);
      document.addEventListener('mouseup', onMouseUp);
    };

    // ── Session status pane state (visibility + resizable width).
    // Historical vpTimeline identifiers are kept only where renaming would
    // cause a noisy component/storage churn. New user-facing behavior is
    // Session-status oriented.

    // User-controlled show/hide. Desktop keeps the persisted preference, but
    // mobile starts every page on the conversation because the status pane is
    // a full-screen overlay there. The status button can still open it for the
    // current Session.
    const SESSION_STATUS_VISIBLE_KEY = 'yeaft-session-status-visible';
    const MOBILE_QUERY = '(max-width: 768px)';
    const NARROW_DETAIL_QUERY = '(max-width: 1024px)';
    const isMobileViewport = () => {
      if (typeof window === 'undefined') return false;
      try {
        if (typeof window.matchMedia === 'function') {
          return window.matchMedia(MOBILE_QUERY).matches;
        }
        return Number(window.innerWidth) <= 768;
      } catch (_) {
        return false;
      }
    };
    const readSessionStatusVisible = () => {
      if (isMobileViewport()) return false;
      try {
        const v = localStorage.getItem(SESSION_STATUS_VISIBLE_KEY);
        if (v === '0' || v === 'false') return false;
        return true;
      } catch (_) { return true; }
    };
    const sessionStatusVisible = Vue.ref(readSessionStatusVisible());
    const setSessionStatusVisible = (visible) => {
      sessionStatusVisible.value = !!visible;
      // Mobile visibility is intentionally transient. Do not overwrite the
      // desktop preference when the same browser is resized or reused.
      if (isMobileViewport()) return;
      try {
        localStorage.setItem(SESSION_STATUS_VISIBLE_KEY, sessionStatusVisible.value ? '1' : '0');
      } catch (_) {}
    };
    const sessionStatusPane = Vue.ref(null);
    const toggleSessionStatus = () => {
      const nextVisible = !sessionStatusVisible.value;
      if (nextVisible) {
        if (store.workbenchExpanded) store.toggleWorkbench();
        store.closeYeaftDebugPanel();
      }
      setSessionStatusVisible(nextVisible);
      if (nextVisible && isNarrowDetail.value) {
        Vue.nextTick(() => sessionStatusPane.value?.$el?.querySelector('.yeaft-session-status-close')?.focus());
      }
    };
    const sessionActions = Vue.ref(null);
    const closeSessionStatus = () => setSessionStatusVisible(false);
    const dismissSessionStatus = () => {
      closeSessionStatus();
      Vue.nextTick(() => sessionActions.value?.$el?.querySelector('.yeaft-session-status-toggle')?.focus());
    };
    const toggleWorkbench = () => {
      if (!store.workbenchExpanded) closeSessionStatus();
      store.toggleWorkbench();
    };
    Vue.watch(debugMode, (open) => {
      if (open) closeSessionStatus();
    }, { flush: 'sync' });
    Vue.watch(() => store.workbenchExpanded, (open) => {
      if (open) closeSessionStatus();
    }, { flush: 'sync' });
    const TIMELINE_MIN_WIDTH = 220;
    const TIMELINE_DEFAULT_WIDTH = 280;
    const savedTimelineWidth = (() => {
      try { return localStorage.getItem('yeaft-vp-timeline-width'); } catch (_) { return null; }
    })();
    // Guard parseInt against garbled / partial storage values — a
    // bare parseInt would let 'NaNpx' leak into the CSS variable.
    const parsedTimelineWidth = savedTimelineWidth ? parseInt(savedTimelineWidth, 10) : NaN;
    const timelineWidth = Vue.ref(
      Number.isFinite(parsedTimelineWidth) && parsedTimelineWidth >= TIMELINE_MIN_WIDTH
        ? parsedTimelineWidth
        : TIMELINE_DEFAULT_WIDTH
    );
    const timelineWidthStyle = Vue.computed(() => ({
      '--yeaft-vp-timeline-width': timelineWidth.value + 'px',
    }));

    const startTimelineResize = (e) => {
      const startX = e.clientX;
      const startWidth = timelineWidth.value;
      // Cap at 40% of viewport — Session status is supplementary; never
      // let it crowd the conversation pane.
      const maxWidth = Math.max(TIMELINE_MIN_WIDTH, Math.floor(window.innerWidth * 0.4));

      const onMouseMove = (ev) => {
        const delta = startX - ev.clientX; // right-side pane: drag left = wider
        const newWidth = Math.min(maxWidth, Math.max(TIMELINE_MIN_WIDTH, startWidth + delta));
        timelineWidth.value = newWidth;
      };

      const onMouseUp = () => {
        document.removeEventListener('mousemove', onMouseMove);
        document.removeEventListener('mouseup', onMouseUp);
        try { localStorage.setItem('yeaft-vp-timeline-width', String(timelineWidth.value)); } catch (_) {}
      };

      document.addEventListener('mousemove', onMouseMove);
      document.addEventListener('mouseup', onMouseUp);
    };

    // Detect mobile/narrow layouts from the same media queries CSS uses.
    // Reading window.innerWidth directly can drift from @media evaluation on
    // real phones (browser chrome / visual viewport / device emulation), which
    // leaves .yeaft-detail hidden while the Debug button toggles state.
    const mobileMedia = typeof window.matchMedia === 'function' ? window.matchMedia(MOBILE_QUERY) : null;
    const narrowDetailMedia = typeof window.matchMedia === 'function' ? window.matchMedia(NARROW_DETAIL_QUERY) : null;
    const matchesMedia = (media, fallbackWidth) => media ? media.matches : window.innerWidth <= fallbackWidth;
    const isMobile = Vue.ref(matchesMedia(mobileMedia, 768));
    // Keep focus on the active selector when closing its popup on rotation.
    Vue.watch(isMobile, (mobile) => {
      const composer = chatInputRef.value?.$el;
      const active = document.activeElement;
      const restore = composer?.contains(active)
        ? active.closest('.yeaft-composer-choice')?.querySelector(':scope > button') || active.closest('.attach-btn')
        : null;
      composerMenuOpen.value = null;
      if (!restore) return;
      Vue.nextTick(() => {
        if (isMobile.value !== mobile || !restore.isConnected || restore.disabled) return;
        // Do not steal focus if the user or another control already moved it.
        if (document.activeElement === document.body || document.activeElement === active) {
          const hidden = window.getComputedStyle(restore).visibility !== 'visible';
          const target = hidden ? composer.querySelector('.chat-composer-more') : restore;
          target?.focus({ preventScroll: true });
        }
      });
    });
    const isNarrowDetail = Vue.ref(matchesMedia(narrowDetailMedia, 1024));
    const effectiveSidebarCollapsed = Vue.computed(() =>
      isMobile.value ? !store.sessionSidebarOpen : store.sidebarCollapsed
    );
    const syncResponsiveFlags = () => {
      const wasMobile = isMobile.value;
      isMobile.value = matchesMedia(mobileMedia, 768);
      isNarrowDetail.value = matchesMedia(narrowDetailMedia, 1024);
      if (isMobile.value && !wasMobile) closeSessionStatus();
    };
    const onResize = () => {
      syncResponsiveFlags();
      scheduleMobileViewportRecovery();
    };
    const addMediaChangeListener = (media) => {
      if (!media) return;
      if (typeof media.addEventListener === 'function') media.addEventListener('change', onResize);
      else if (typeof media.addListener === 'function') media.addListener(onResize);
    };
    const removeMediaChangeListener = (media) => {
      if (!media) return;
      if (typeof media.removeEventListener === 'function') media.removeEventListener('change', onResize);
      else if (typeof media.removeListener === 'function') media.removeListener(onResize);
    };

    const closeHistorySearch = () => {
      if (historySearchTimer) {
        clearTimeout(historySearchTimer);
        historySearchTimer = null;
      }
      historySearchQuery.value = '';
      resetHistorySearchState(rememberedHistorySender());
      historySearchOpen.value = false;
      historySearchActiveMessageId.value = null;
    };
    const openHistorySearch = () => {
      const senderKey = rememberedHistorySender();
      historySearchQuery.value = '';
      resetHistorySearchState(senderKey);
      historySearchOpen.value = true;
      store.searchYeaftHistory('', { senderKey });
      Vue.nextTick(() => historySearchRef.value?.focus?.());
    };
    const toggleHistorySearch = () => {
      if (historySearchOpen.value) closeHistorySearch();
      else openHistorySearch();
    };
    const closeHistorySearchOutside = (event) => {
      const eventPath = typeof event.composedPath === 'function' ? event.composedPath() : [];
      if (historySearchOpen.value && shouldDismissHistorySearch(event.target, eventPath)) closeHistorySearch();
    };
    const onHistorySearchQuery = (query) => {
      historySearchQuery.value = query;
      if (historySearchTimer) clearTimeout(historySearchTimer);
      historySearchActiveMessageId.value = null;
      historySearchTimer = setTimeout(() => {
        historySearchTimer = null;
        store.searchYeaftHistory(historySearchQuery.value, { senderKey: store.yeaftHistorySearchState.senderKey });
      }, 220);
    };
    const loadOlderHistoryOutline = (scrollSnapshot) => {
      if (!store.searchYeaftHistory('', { append: true, senderKey: DEFAULT_HISTORY_SENDER })) return;
      const stop = Vue.watch(
        () => historyOutlineState.value.loading,
        loading => {
          if (loading) return;
          stop();
          historySearchRef.value?.restoreOlderScroll?.(scrollSnapshot);
        },
      );
    };
    const loadMoreHistorySearchResults = () => store.searchYeaftHistory(store.yeaftHistorySearchState.query, { append: true, senderKey: store.yeaftHistorySearchState.senderKey });
    const previewHistorySearchResult = result => {
      // Warm a bounded anchor window while the user points at a result. Preview
      // stays cache-only; click revalidates the indexed generation before it
      // expands or scrolls, so a source mutation cannot reveal a stale locator.
      if (store.hasCapability('session_history_window_prefetch')) {
        store.loadYeaftHistoryWindow(result);
      }
    };
    const selectHistorySearchResult = (result) => {
      const revealLease = store.beginYeaftHistoryReveal?.(result) || null;
      return revealOutlineResult({
        result,
        revealWindow: candidate => store.revealYeaftHistoryResult(candidate, revealLease),
        nextTick: () => Vue.nextTick(),
        revealMessage: target => messageListRef.value?.revealMessage?.(target),
        isMobile: isMobile.value,
        closeOutline: closeHistorySearch,
      }).finally(() => store.finishYeaftHistoryReveal?.(revealLease));
    };

    // Esc handling — close transient controls. Detail drill-down layers were
    // removed; the center pane always stays on the Session stream.
    const onKeyDown = (e) => {
      if (e.defaultPrevented || showSettings.value) return;
      if ((e.metaKey || e.ctrlKey) && String(e.key).toLowerCase() === 'f') {
        e.preventDefault();
        openHistorySearch();
        return;
      }
      if (e.key !== 'Escape') return;
      if (historySearchOpen.value) {
        closeHistorySearch();
        return;
      }
      if (composerMenuOpen.value) {
        closeComposerMenu();
        return;
      }
    };

    Vue.onMounted(() => {
      syncResponsiveFlags();
      window.addEventListener('resize', onResize);
      addMediaChangeListener(mobileMedia);
      addMediaChangeListener(narrowDetailMedia);
      window.visualViewport?.addEventListener('resize', scheduleMobileViewportRecovery);
      window.visualViewport?.addEventListener('scroll', scheduleMobileViewportRecovery);
      document.addEventListener('click', closeComposerMenuOutside);
      document.addEventListener('click', closeHistorySearchOutside);
      document.addEventListener('keydown', onKeyDown);
      scheduleMobileViewportSync();
    });
    Vue.onUnmounted(() => {
      store.yeaftConversationCovered = false;
      window.removeEventListener('resize', onResize);
      removeMediaChangeListener(mobileMedia);
      removeMediaChangeListener(narrowDetailMedia);
      window.visualViewport?.removeEventListener('resize', scheduleMobileViewportRecovery);
      window.visualViewport?.removeEventListener('scroll', scheduleMobileViewportRecovery);
      document.removeEventListener('click', closeComposerMenuOutside);
      document.removeEventListener('click', closeHistorySearchOutside);
      document.removeEventListener('keydown', onKeyDown);
      if (mobileViewportRaf != null) cancelAnimationFrame(mobileViewportRaf);
      if (mobileViewportRecoverTimer) clearTimeout(mobileViewportRecoverTimer);
      if (historySearchTimer) clearTimeout(historySearchTimer);
    });

    // Watch for conversationId changes (session_ready migrates local -> agent ID)
    Vue.watch(() => store.yeaftConversationId, (newId) => {
      if (newId && store.activeConversations[0] !== newId) {
        store.activeConversations = [newId];
      }
    });
    Vue.watch(() => [store.currentAgent, store.yeaftActiveSessionFilter], () => {
      if (isMobile.value) closeSessionStatus();
      closeHistorySearch();
      resetHistorySearchState(rememberedHistorySender());
    });

    const goBack = () => {
      store.leaveYeaft();
    };

    const sendMessage = (text, attachmentInfos, quote, quickSend = null, collaboration = null) => {
      if (isActiveSessionCopying.value) return false;
      // task-334m: Pre-check `no_default_vp` before the WS round-trip.
      // If the active group has no roster + no defaultVpId, surface the
      // invite modal instead of sending a message that would round-trip
      // a `no_default_vp` error back as a silent toast.
      const gs = sessionsStore();
      if (isActiveGroupEmpty.value) {
        const g = gs?.activeSession;
        if (g) inviteDismissedFor.delete(g.id); // force show
        return false;
      }
      // Yeaft is conceptually a single conversation backed by a group.
      // The main pane filter is the authoritative group currently on screen;
      // sessionsStore.activeSessionId is only the fallback. Keeping send-path
      // resolution aligned with the visible filter prevents quick group
      // switches from stamping a message with a different group's id.
      const groupId = store.yeaftActiveSessionFilter || gs?.activeSessionId;
      if (!groupId || gs?.waitingForLastViewedSession) return false;
      const mentions = sceneSession.value ? [] : parseMentions(text).mentions;
      // Attachments: ChatInput's custom-send path passes the resolved
      // info list as the second arg. We forward it untouched — the
      // store helper strips `fileId` shape for the wire and keeps the
      // preview/name/mimeType on the local message render.
      const attachments = Array.isArray(attachmentInfos) ? attachmentInfos : undefined;
      return store.sendYeaftSessionMessage({ groupId, text, mentions, attachments, quote, ...(quickSend ? { quickSend } : {}), ...(collaboration ? { collaboration } : {}) });
    };

    const setMessageQuote = (quote) => {
      if (!quote) return;
      messageQuote.value = quote;
      chatInputRef.value?.focusInput?.();
    };

    const editMessageAsNew = (text) => {
      messageQuote.value = null;
      chatInputRef.value?.replaceDraft?.(text || '');
    };

    // Yeaft stop is session-scoped. The virtual Yeaft conversation can have
    // multiple Sessions running at once; stopping the current input must not
    // abort turns in a different selected Session.
    const cancelYeaft = () => {
      const gs = sessionsStore();
      const sessionId = store.yeaftActiveSessionFilter || gs?.activeSessionId || null;
      if (sessionId) store.cancelYeaftSession(sessionId);
    };

    const toggleSidebar = () => {
      if (isMobile.value) {
        store.toggleSessionSidebar();
        return;
      }
      store.toggleSidebar();
    };

    // task-yeaft-group-ui-cleanup: toggleDetail() was wired to a topbar
    // button that opened/collapsed the placeholder detail panel; the
    // button + placeholder are gone, so the helper is removed too.

    const closeDebug = () => {
      store.closeYeaftDebugPanel();
    };

    const reloadMessages = () => {
      store.reloadYeaftMessages();
    };

    const retryConversationInventory = () => {
      if (typeof store.requestYeaftSessionInventory === 'function') {
        store.requestYeaftSessionInventory();
        return;
      }
      store._hasHandledAgentList = false;
      store._hasHandledYeaftSessionHydrate = false;
      store.yeaftSessionHydrateError = null;
      store.sendWsMessage({ type: 'get_agents' });
    };

    const reloadPage = () => {
      window.location.reload();
    };

    const isProcessing = Vue.computed(() => {
      const gs = sessionsStore();
      const sessionId = store.yeaftActiveSessionFilter || gs?.activeSessionId || null;
      return sessionId ? store.isYeaftSessionProcessing(sessionId, store.currentAgent || null) : false;
    });
    // task-fix-mobile-group-settings: surface a group ⚙ in the topbar
    // so the conversation always has a settings entry-point — sidebar
    // collapses to a slide-over on mobile, hover-reveal affordances
    // don't exist on touch. Resolve the group from the
    // groups store the same way `sendMessage` does (filter > activeSessionId
    // > active inventory row) so the gear targets whatever is on screen.
    const topbarGroup = Vue.computed(() => {
      const gs = sessionsStore();
      if (!gs || !gs.sessions || gs.waitingForLastViewedSession) return null;
      const filterId = store.yeaftActiveSessionFilter || null;
      if (filterId && typeof gs.sessionById === 'function') {
        const row = gs.sessionById(filterId, store.currentAgent || null);
        if (row) return row;
      }
      if (gs.activeSessionId && typeof gs.sessionById === 'function') {
        const row = gs.sessionById(gs.activeSessionId, store.currentAgent || null);
        if (row) return row;
      }
      return null;
    });

    const deleteTurnHistory = Vue.computed(() => {
      const { agentId, sessionId } = store.activeSessionRoute || {};
      return agentId && sessionId ? store.yeaftTurnDeleteHistoryBySession?.[yeaftHistoryIdentityKey(agentId, sessionId)] : null;
    });
    const deleteTurnStatus = Vue.computed(() => {
      const { agentId, sessionId } = store.activeSessionRoute || {};
      const key = yeaftHistoryIdentityKey(agentId, sessionId);
      if (store._yeaftTurnDeletePending?.[key]) return 'pending';
      if (deleteTurnHistory.value?.needsReplay && store.activeYeaftHistoryState?.loading) return 'refreshing';
      return null;
    });
    Vue.watch(() => deleteTurnHistory.value?.epoch, (epoch) => {
      if (!epoch) return;
      if (historySearchOpen.value) closeHistorySearch();
      messageQuote.value = null;
    });
    let deleteTurnDialogOpen = false;
    let deleteTurnNavigation = 0;
    Vue.watch(() => [yeaftInputDraftKey.value, store.currentView, store.digitalPersonOpen,
      store.workCenterOpen, store.pluginCenterOpen, showSettings.value], () => { deleteTurnNavigation += 1; }, { flush: 'sync' });
    Vue.onUnmounted(() => { deleteTurnNavigation += 1; });
    const deleteTurnActionFor = message => {
      const target = store.yeaftTurnDeleteTarget?.(message);
      if (!target) return null;
      const reason = store.yeaftTurnDeleteUnavailable(target);
      return reason === 'unsupported' ? null : { target, reason };
    };
    const deleteTurn = async target => {
      if (deleteTurnDialogOpen || store.yeaftTurnDeleteUnavailable(target)) return;
      const navigation = deleteTurnNavigation;
      deleteTurnDialogOpen = true;
      const confirmed = await confirmDialog($t('yeaft.deleteTurn.confirm'), {
        title: $t('yeaft.deleteTurn.action'), confirmLabel: $t('yeaft.deleteTurn.action'), destructive: true,
      });
      deleteTurnDialogOpen = false;
      if (!confirmed || navigation !== deleteTurnNavigation) return;
      const result = await store.deleteYeaftSessionTurn(target);
      if (navigation !== deleteTurnNavigation) return;
      if (result.ok) {
        if (result.cleanupPending) await alertDialog($t('yeaft.deleteTurn.cleanupPending'), { title: $t('yeaft.deleteTurn.action') });
        return;
      }
      const code = ({ session_running: 'running', turn_not_found: 'not_found', message_not_found: 'not_found',
        agent_access_denied: 'denied', session_delete_turn_unsupported: 'unsupported', turn_deletion_cutover_required: 'unsupported', ambiguous_turn: 'ambiguous' })[result.errorCode] || result.errorCode;
      const known = ['unconfirmed', 'stale', 'offline', 'running', 'not_found', 'denied', 'unsupported', 'ambiguous'];
      const reason = known.includes(code) ? code : 'failed';
      await alertDialog($t('yeaft.deleteTurn.' + reason), { title: $t('yeaft.deleteTurn.action') });
    };

    const ordinarySession = Vue.computed(() => !topbarGroup.value?.task);
    const sceneSession = Vue.computed(() => ordinarySession.value && !!topbarGroup.value?.sceneId);
    const sceneAgentId = Vue.computed(() => topbarGroup.value?.agentId || store.currentAgent || null);

    const forkSessionRow = Vue.computed(() => {
      const sessionId = store.yeaftActiveSessionFilter || topbarGroup.value?.id;
      const agentId = store.currentAgent;
      return sessionId && agentId
        ? { routeRef: { runtimeProvider: 'yeaft', agentId, sessionId } }
        : null;
    });
    const forkSessionKey = Vue.computed(() => {
      const route = forkSessionRow.value?.routeRef;
      return route?.agentId && route?.sessionId ? `yeaft:${route.agentId}:${route.sessionId}` : null;
    });
    const activeSessionForkState = Vue.computed(() => (
      !!forkSessionKey.value && store.sessionForkPendingKey === forkSessionKey.value
        ? store.sessionForkState
        : 'idle'
    ));
    const isActiveSessionCopying = Vue.computed(() => activeSessionForkState.value === 'copying');
    const forkUnavailableReason = Vue.computed(() => store.sessionForkUnavailableReason(forkSessionRow.value));
    const forkFromTurnEnabled = Vue.computed(() => (
      !!forkSessionRow.value && store.agents.some(agent => agent.id === store.currentAgent
        && agent.capabilities?.includes('session_fork_from_turn'))
    ));
    const showForkError = async (result) => {
      if (!result?.ok) {
        const code = result?.error?.code || 'unknown';
        const key = `yeaft.session.error.${code}`;
        const translated = $t(key);
        const message = translated === key ? (result?.error?.message || code) : translated;
        await alertDialog($t('yeaft.session.copyFailed', { message }));
      }
    };

    const forkCurrentSession = async () => {
      if (!forkSessionRow.value || forkUnavailableReason.value) return;
      await showForkError(await store.copyCatalogSession(forkSessionRow.value));
    };
    const forkFromTurn = async (turn) => {
      if (!forkFromTurnEnabled.value || forkUnavailableReason.value
          || !turn?.forkBoundaryTurnId || turn.isStreaming || turn.isActive) return;
      await showForkError(await store.copyCatalogSession(forkSessionRow.value, {
        throughTurnId: turn.forkBoundaryTurnId,
      }));
    };

    const activeSessionIdForSettings = () => resolveActiveSessionIdForSettings({
      activeSessionFilter: store.yeaftActiveSessionFilter,
      sessionsStore: sessionsStore(),
      topbarGroup: topbarGroup.value,
    });

    const topbarSessionTitle = Vue.computed(() => {
      const g = topbarGroup.value || {};
      const id = typeof g.id === 'string' ? g.id.trim() : '';
      const candidates = [g.title, g.name, g.config?.title, g.config?.name];
      for (const raw of candidates) {
        const value = typeof raw === 'string' ? raw.trim() : '';
        if (!value) continue;
        if (id && value === id) continue;
        if (/^(sessions?|groups?)\//i.test(value)) continue;
        if (/^session_[A-Za-z0-9_-]+$/.test(value)) continue;
        if (g.workDir && value === g.workDir) continue;
        return value;
      }
      return '';
    });

    const topbarFolderPath = Vue.computed(() => {
      const workDir = topbarGroup.value?.workDir;
      return typeof workDir === 'string' ? workDir.trim() : '';
    });

    const sessionStatusAnnouncementText = Vue.computed(() => {
      const text = topbarGroup.value && typeof topbarGroup.value.announcement === 'string'
        ? topbarGroup.value.announcement
        : '';
      return text;
    });

    const topbarModelSession = Vue.computed(() => {
      const group = topbarGroup.value;
      const preview = store.sessionModelSelectionFor(group?.id, store.currentAgent);
      return preview ? { ...group, config: { ...group?.config, ...preview } } : group;
    });
    const topbarModel = Vue.computed(() => resolveSessionModelRef(topbarModelSession.value, store.yeaftModel || ''));

    const topbarModelMeta = Vue.computed(() => {
      const id = topbarModel.value;
      if (!id) return null;
      return composerModelCatalog(store).availableModels.find(m => modelOptionMatchesRef(m, id)) || null;
    });

    const topbarModelLabel = Vue.computed(() => (
      topbarModelMeta.value?.label || topbarModelMeta.value?.id || topbarModel.value
    ));

    const selectableEffortsForModel = (model) => getSelectableModelEfforts(model?.effortOptions, model);

    const topbarEffort = Vue.computed(() => getSessionEffortDisplay(
      topbarModelSession.value, store.yeaftModelEffort || '', topbarModelMeta.value,
    ));

    const topbarModelRows = Vue.computed(() => buildModelSelectionRows(composerModelCatalog(store).availableModels));

    const topbarEffortOptions = Vue.computed(() => (
      selectableEffortsForModel(topbarModelMeta.value)
    ));

    // feat-6af5f9f1 PR C: the legacy debug helpers (toggleTurnExpand,
    // formatMessages, formatMsgContent, prettyJson, formatToolOutput,
    // getFunctionCallPairs, formatToolCalls, formatRawResponse) lived
    // here for the old inline debug panel. PR B replaced that panel
    // with <YeaftDebugPanel>; PR C removes the now-orphaned helpers.

    const toggleComposerMenu = (menu) => {
      if (menu === 'model' && !topbarModelRows.value.length) return;
      if (menu === 'effort' && !topbarEffortOptions.value.length) return;
      composerMenuOpen.value = composerMenuOpen.value === menu ? null : menu;
    };

    const closeComposerMenu = (menu = null) => {
      if (!menu || composerMenuOpen.value === menu) composerMenuOpen.value = null;
    };

    const onComposerMenuFocusout = (event, menu) => {
      const control = event.currentTarget;
      if (event.relatedTarget) {
        if (!control?.contains(event.relatedTarget)) closeComposerMenu(menu);
        return;
      }
      // Some browsers omit relatedTarget while moving focus. Wait until the
      // click/focus sequence completes before deciding that focus left.
      setTimeout(() => {
        if (!control?.contains(document.activeElement)) closeComposerMenu(menu);
      }, 0);
    };

    const applyModelSelection = async (modelId, sessionId, effort) => {
      try {
        const result = await store.switchYeaftModel(modelId, sessionId, effort);
        if (result?.ok === false && !result.superseded) {
          await alertDialog($t('yeaft.modelMenu.saveFailed'));
        }
      } catch (_) {
        await alertDialog($t('yeaft.modelMenu.saveFailed'));
      }
    };
    const selectModel = (modelId, effort = null) => {
      if (!modelId) return;
      const sessionId = topbarGroup.value?.id || null;
      void applyModelSelection(modelId, sessionId, effort);
      closeComposerMenu();
    };

    const selectEffort = (effort) => {
      if (!topbarEffortOptions.value.includes(effort) || !topbarModel.value) return;
      const sessionId = topbarGroup.value?.id || null;
      void applyModelSelection(topbarModel.value, sessionId, effort);
      closeComposerMenu();
    };

    // Format a token count compactly: 400000 → "400k", 1048576 → "1m", <1000 → raw.
    const formatTokens = (n) => {
      if (!n || !Number.isFinite(n) || n <= 0) return '';
      if (n >= 1_000_000) return `${Math.round(n / 100_000) / 10}m`;
      if (n >= 1000) return `${Math.round(n / 1000)}k`;
      return String(n);
    };

    // Context line for a model-dropdown row:
    //   both ctx + max → "400k · 128k out"
    //   only ctx       → "400k"
    //   neither        → "" (template uses v-if to hide the span entirely)
    const formatModelCtx = (m) => {
      const ctx = formatTokens(m?.contextWindow);
      const max = formatTokens(m?.maxOutput);
      if (ctx && max) return `${ctx} · ${max} out`;
      return ctx;
    };

    const closeComposerMenuOutside = (e) => {
      if (!composerMenuOpen.value) return;
      const control = e.target.closest('.yeaft-composer-choice');
      if (!control) closeComposerMenu();
    };

    const openAgentSettings = (agentId, category = 'operations') => {
      agentSettingsAgentId.value = agentId || null;
      agentSettingsInitialCategory.value = ['operations', 'trace', 'llm'].includes(category) ? category : 'operations';
      showAgentSettings.value = true;
    };

    const openSettings = ({ tab = '', subTab = '' } = {}) => {
      settingsEntry.value = { tab, subTab };
      showSettings.value = true;
    };

    const openLlmConfig = () => {
      closeComposerMenu();
      openAgentSettings(store.currentAgent || null, 'llm');
    };

    const loadAgentSecret = async () => {
      if (agentSecret.value || agentSecretLoading.value) return;
      agentSecretLoading.value = true;
      agentSecretError.value = '';
      try {
        const headers = { 'Content-Type': 'application/json' };
        if (authStore.token) headers.Authorization = `Bearer ${authStore.token}`;
        const res = await fetch('/api/user/agent-secret', { headers });
        if (!res.ok) {
          let message = $t('yeaft.onboarding.secretError');
          try {
            const data = await res.json();
            if (data?.error) message = data.error;
          } catch (_) {}
          throw new Error(message);
        }
        const data = await res.json();
        const secret = data?.agentSecret || data?.agent_secret || '';
        agentSecret.value = String(secret || '').trim();
        if (!agentSecret.value) throw new Error($t('yeaft.onboarding.secretError'));
      } catch (err) {
        agentSecretError.value = err?.message || $t('yeaft.onboarding.secretError');
      } finally {
        agentSecretLoading.value = false;
      }
    };

    const openSessionCreate = () => {
      sessionCreateOpen.value = true;
    };

    const onSessionCreated = (_session) => {
      sessionCreateOpen.value = false;
    };

    // task-334m: Group invite modal wiring. The modal is shown whenever
    // the active group has no roster + no defaultVpId. A per-group
    // `dismissed` set silences it mid-session until the roster changes
    // (dismiss is sticky to the current `(groupId, rosterVersion)` — any
    // roster mutation re-arms the prompt so adding then removing a VP
    // correctly re-surfaces the invite on the next empty state).
    const inviteDismissedFor = Vue.reactive(new Set());
    const activeGroupForInvite = Vue.computed(() => {
      const gs = sessionsStore();
      return gs ? gs.activeSession : null;
    });
    // D1 seed sentinel: translate raw 'Default' on grp_default via global
    // i18n. Used by `inviteGroupName` and the topbar ⚙ label so the two
    // can't drift if one site is later relocalised.
    const resolveGroupDisplayName = (g) => {
      if (!g) return '';
      if (g.id === 'grp_default' && (g.name === 'Default' || !g.name)) {
        try {
          const globalI18n = (typeof window !== 'undefined') ? window.i18n : null;
          if (globalI18n && globalI18n.global && typeof globalI18n.global.t === 'function') {
            return globalI18n.global.t('yeaft.session.defaultName');
          }
        } catch (_) {}
      }
      return g.name || g.id || '';
    };
    const inviteGroupName = Vue.computed(
      () => resolveGroupDisplayName(activeGroupForInvite.value),
    );
    const shouldShowInviteModal = Vue.computed(() => {
      const gs = sessionsStore();
      if (!isActiveGroupEmpty.value) return false;
      // A scene-capable empty Session can recover directly in the composer.
      if (ordinarySession.value && store.hasAgentCapability?.(sceneAgentId.value, 'session_scenes')) return false;
      const g = gs?.activeSession;
      if (!g) return false;
      // Skip if the user already dismissed THIS empty-roster state.
      return !inviteDismissedFor.has(g.id);
    });
    // task-fix-empty-group: separate from `shouldShowInviteModal` because the
    // hero state stays visible even after the user dismisses the modal —
    // the empty group still needs a clear next step in the main pane.
    const isActiveGroupEmpty = Vue.computed(() => {
      const row = topbarGroup.value;
      return !!row && !sceneSession.value && !row.defaultVpId && !row.roster?.length;
    });
    const conversationInventoryReady = Vue.computed(() => {
      const gs = sessionsStore();
      return store._hasHandledAgentList === true
        && store._hasHandledYeaftSessionHydrate === true
        && !!(gs && gs.hasLoadedSnapshot);
    });
    const waitingForLastViewedSession = Vue.computed(() => !!sessionsStore()?.waitingForLastViewedSession);
    const showSessionChoice = Vue.computed(() => Boolean(sessionsStore()?.keepEmptySelection && !store.activeSessionRoute));
    const showOnboardingGuide = Vue.computed(() => {
      if (waitingForLastViewedSession.value || store.yeaftActiveSessionFilter) return false;
      const gs = sessionsStore();
      return shouldShowYeaftOnboardingGuide({
        agentInventoryReady: store._hasHandledAgentList === true,
        hasYeaftAgent: hasUsableYeaftAgent(store),
        sessionsReady: store._hasHandledYeaftSessionHydrate === true
          && !!(gs && gs.hasLoadedSnapshot),
        sessionsEmpty: !!(gs && gs.isEmpty),
      });
    });
    Vue.watch(showOnboardingGuide, (visible) => {
      if (visible) loadAgentSecret();
    }, { immediate: true });
    const onInviteOpenLibrary = () => {
      const g = activeGroupForInvite.value;
      if (g) inviteDismissedFor.add(g.id);
      // task-fix-group-member-editor: open the in-place member editor
      // for the current group instead of routing through VP Settings.
      // The "open-library" event name is preserved for backwards-compat
      // with SessionInviteModal's emits but the destination has changed.
      openMemberEditor(g ? g.id : null);
    };
    const onInviteDismiss = () => {
      const g = activeGroupForInvite.value;
      if (g) inviteDismissedFor.add(g.id);
    };
    // Holds the session id + initial section so callers (sidebar settings,
    // hero CTA, invite-modal CTA, and Session status pane actions) can
    // target any Session and any pane.
    const groupSettingsOpen = Vue.ref(false);
    const groupSettingsId = Vue.ref(null);
    const groupSettingsAgentId = Vue.ref(null);
    const groupSettingsSection = Vue.ref('session');
    const groupSettingsEditVpId = Vue.ref('');
    // These surfaces are local to the page, but notification intake also needs
    // to know when the selected conversation is not actually being read.
    Vue.watch(() => !!(showSettings.value || showAgentSettings.value || sessionCreateOpen.value
      || groupSettingsOpen.value || showOnboardingGuide.value), covered => {
      store.yeaftConversationCovered = covered;
    }, { immediate: true, flush: 'sync' });
    const openSessionSettings = (payload = {}) => {
      // Accept both { sessionId } (new) and { groupId } (legacy) — child
      // components were renamed in the msg.groupId→msg.sessionId sweep but
      // a few legacy callers may still pass either shape during the
      // deploy window.
      const sessionId = (payload && (payload.sessionId || payload.groupId)) || null;
      const editVpId = (payload && payload.editVpId) || '';
      const section = editVpId ? 'members' : ((payload && payload.section) || 'session');
      if (!sessionId) return;
      groupSettingsId.value = sessionId;
      groupSettingsAgentId.value = (payload && payload.agentId) || store.currentAgent || null;
      groupSettingsSection.value = section;
      groupSettingsEditVpId.value = editVpId;
      groupSettingsOpen.value = true;
    };
    const openAnnouncementSettings = () => {
      const sessionId = activeSessionIdForSettings();
      if (!sessionId) return;
      openSessionSettings({ sessionId, section: 'session' });
    };
    const closeGroupSettings = () => {
      groupSettingsOpen.value = false;
      groupSettingsId.value = null;
      groupSettingsAgentId.value = null;
      groupSettingsEditVpId.value = '';
    };
    // task-vp-customize: GroupSettings → "Open VP Library" shortcut. We
    // close the group settings modal first so the two dialogs never stack
    // visually, then jump into YeaftSettings with the 'vp' tab focused.
    const openVpLibraryFromGroupSettings = () => {
      closeGroupSettings();
      openSettings({ tab: 'yeaft', subTab: 'vp' });
    };
    // Backwards-compat shim — the empty-group hero, the sidebar kebab,
    // and the invite-modal "open library" CTA still call this. Maps to
    // the Members section of the unified settings modal.
    const openMemberEditor = (sessionId) => {
      if (!sessionId) return;
      openSessionSettings({ sessionId, section: 'members' });
    };
    // I6: closeMemberEditor shim was unused — dropped. openMemberEditor
    // remains because SessionInviteModal's "open library" CTA still calls
    // it (see line 622, onInviteOpenLibrary).
    // Re-arm the prompt whenever the active roster transitions back to
    // empty (i.e. after the user removed the last member), so the modal
    // fires again next time `activeNeedsInvite` flips true.
    Vue.watch(
      () => {
        const g = activeGroupForInvite.value;
        if (!g) return '';
        return g.id + ':' + (Array.isArray(g.roster) ? g.roster.length : 0) + ':' + (g.defaultVpId || '');
      },
      (next, prev) => {
        // When the roster changes non-trivially, clear the dismissed flag
        // for whatever group id appears in `next` so a later empty state
        // re-shows the modal.
        const g = activeGroupForInvite.value;
        if (g && next !== prev && Array.isArray(g.roster) && g.roster.length > 0) {
          inviteDismissedFor.delete(g.id);
        }
      },
    );

    const onSettingsSaved = () => {
      showSettings.value = false;
    };

    // ── Session status pane computeds + handlers ───────────────────────
    // The same Session status surface is an overlay on narrow screens.
    const showSessionStatus = Vue.computed(
      () => !showSettings.value && !showOnboardingGuide.value && sessionStatusVisible.value
    );

    const sessionStatusTasksForActiveSession = Vue.computed(() => {
      const gs = sessionsStore();
      const sessionId = store.yeaftActiveSessionFilter || gs?.activeSessionId || null;
      if (!sessionId) return [];
      const activeSession = typeof gs?.sessionById === 'function'
        ? gs.sessionById(sessionId, store.currentAgent || null)
        : null;
      const agentId = activeSession?.agentId || store.currentAgent || null;
      const taskKey = agentId ? `${agentId}\u001f${sessionId}` : sessionId;
      const map = store.yeaftActiveTasksBySession?.[taskKey] || {};
      return visibleSessionStatusTasks(map);
    });

    const sessionActivity = Vue.computed(() => {
      const group = topbarGroup.value;
      if (!group || store.digitalPersonOpen || store.workCenterOpen || store.pluginCenterOpen) return [];
      return sessionActivityRows(store, {
        agentId: sceneAgentId.value, sessionId: group.id,
        legacyRoster: group.sceneId ? [] : group.roster || [],
        sessions: sessionsStore()?.sessionList,
      });
    });

    const sessionStatusIdentity = Vue.computed(() => JSON.stringify([sceneAgentId.value, topbarGroup.value?.id]));
    const sessionLiveExecutionKeys = Vue.computed(() => new Set(sessionActivity.value.flatMap(row => row.liveExecutionKeys)));
    const sessionToolsByExecution = Vue.computed(() => {
      const keys = sessionLiveExecutionKeys.value;
      const agentId = sceneAgentId.value;
      const sessionId = topbarGroup.value?.id;
      const conversationId = store.yeaftConversationIdsByAgent?.[agentId];
      if (!showSessionStatus.value || !ordinarySession.value || !sessionId || !conversationId || !keys.size) return new Map();
      return liveSessionToolsByExecution(store, { agentId, conversationId, sessionId }, keys);
    });

    const stopActivityTurn = (target) => {
      const row = sessionActivity.value.find(candidate => candidate.key === target.key
        && candidate.sessionId === target.sessionId && candidate.agentId === target.agentId);
      if (!row?.canStop || row.isStopping) return;
      if (row.userTurnId) store.stopYeaftTurn(row);
      else if (row.turnId) store.cancelVpTurn(row.turnId, row);
      else if (row.legacyStop) {
        // Pre-turn-ID brokers only support role-scoped abort inside this Session.
        const { agentId, sessionId, vpId } = row;
        store.sendWsMessage({ type: 'yeaft_abort_turn', agentId, sessionId, vpId });
      }
    };

    const onCancelTaskFromTimeline = (task) => {
      if (!task?.id || !task.sessionId || typeof store.cancelYeaftTask !== 'function') return false;
      return store.cancelYeaftTask({ agentId: task.agentId, sessionId: task.sessionId, taskId: task.id });
    };

    return {
      digitalPersonModalOpen,
      store,
      pageRef,
      effectiveSidebarCollapsed,
      debugMode,
      composerMenuOpen,
      topbarGroup,
      ordinarySession,
      sceneSession,
      sceneAgentId,
      forkSessionRow,
      forkSessionKey,
      activeSessionForkState,
      isActiveSessionCopying,
      forkUnavailableReason,
      forkCurrentSession,
      forkFromTurnEnabled,
      deleteTurnActionFor,
      deleteTurnStatus,
      deleteTurn,
      forkFromTurn,
      topbarSessionTitle,
      topbarFolderPath,
      topbarModel,
      topbarModelLabel,
      topbarEffort,
      topbarModelRows,
      topbarEffortOptions,
      selectableEffortsForModel,
      modelOptionMatchesRef,
      showSettings,
      showAgentSettings,
      agentSettingsAgentId,
      agentSettingsInitialCategory,
      sessionCreateOpen,
      settingsEntry,
      chatInputRef,
      messageQuote,
      messageListRef,
      historySearchRef,
      historySearchOpen,
      historySearchActiveMessageId,
      historyOutlineState,
      toggleHistorySearch,
      closeHistorySearch,
      onHistorySearchQuery,
      loadOlderHistoryOutline,
      loadMoreHistorySearchResults,
      previewHistorySearchResult,
      selectHistorySearchResult,
      yeaftInputDraftKey,
      openSettings,
      isMobile,
      isNarrowDetail,
      detailPanel,
      isResizingDetail,
      detailWidthStyle,
      startDetailResize,
      isProcessing,
      goBack,
      sendMessage,
      setMessageQuote,
      editMessageAsNew,
      cancelYeaft,
      toggleSidebar,
      closeDebug,
      reloadMessages,
      retryConversationInventory,
      reloadPage,
      toggleComposerMenu,
      closeComposerMenu,
      onComposerMenuFocusout,
      selectModel,
      selectEffort,
      openLlmConfig,
      trackOverlayPointerDown,
      trackOverlayPointerUp,
      clearOverlayPointerGesture,
      openSessionCreate,
      onSessionCreated,
      formatTokens,
      formatModelCtx,
      openAgentSettings,
      onSettingsSaved,
      sidebarV2Enabled,
      onSelectGroupV2,
      onSelectChat,
      // task-340: workbench capability gate
      canUseWorkbench,
      // task-334m: invite modal bindings.
      shouldShowInviteModal,
      inviteGroupName,
      onInviteOpenLibrary,
      onInviteDismiss,
      isActiveGroupEmpty,
      conversationInventoryReady,
      waitingForLastViewedSession,
      showSessionChoice,
      showOnboardingGuide,
      agentSecret,
      agentSecretLoading,
      agentSecretError,
      // task-fix-group-member-editor → unified group settings modal.
      groupSettingsOpen,
      groupSettingsId,
      groupSettingsAgentId,
      groupSettingsSection,
      groupSettingsEditVpId,
      openSessionSettings,
      openAnnouncementSettings,
      closeGroupSettings,
      // task-vp-customize: members → "Open VP Library" handler.
      openVpLibraryFromGroupSettings,
      // Backwards-compat shim — onInviteOpenLibrary still calls this.
      openMemberEditor,
      // Session activity pane bindings.
      showSessionStatus,
      sessionActivity,
      sessionStatusIdentity,
      sessionLiveExecutionKeys,
      sessionToolsByExecution,
      sessionStatusTasksForActiveSession,
      sessionStatusAnnouncementText,
      sessionStatusVisible,
      sessionActions,
      sessionStatusPane,
      dismissSessionStatus,
      toggleSessionStatus,
      closeSessionStatus,
      toggleWorkbench,
      timelineWidthStyle,
      startTimelineResize,
      stopActivityTurn,
      onCancelTaskFromTimeline,
    };
  }
};
