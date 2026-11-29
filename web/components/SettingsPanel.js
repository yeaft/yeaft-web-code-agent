import { useAuthStore } from '../stores/auth.js';
import { isMobile, isInAlipay, isInWeChat } from '../utils/device.js';
import {
  getAgentContainerCommand,
  getAgentName,
  getServerWsUrl,
} from '../utils/agentSetup.js';
import {
  clearOverlayPointerGesture,
  shouldDismissFromOverlayClick,
  trackOverlayPointerDown,
  trackOverlayPointerUp,
} from '../utils/overlay-dismiss.js';
import DashboardTab from './DashboardTab.js';
import AgentInstaller from './AgentInstaller.js';
import VpCrudPanel from './VpCrudPanel.js';
import SearchSettingsTab from './SearchSettingsTab.js';
import McpTab from './McpTab.js';
import UserShortcutsSettings from './UserShortcutsSettings.js';
import SavedShareSettings from './SavedShareSettings.js';
import { loadSandboxState } from '../utils/sandbox-api.js';
import { confirmDialog } from '../utils/dialog.js';
import NavigationIcon from './NavigationIcon.js';
import { WAITING_ANIMATION_CHOICES } from './waiting/index.js';

// Keep in sync with the compact Settings layout in settings.css.
const SETTINGS_COMPACT_QUERY = '(max-width: 768px)';
const SETTINGS_FOCUSABLE = 'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, a[href], [tabindex]:not([tabindex="-1"])';

export default {
  name: 'SettingsPanel',
  components: { NavigationIcon, DashboardTab, AgentInstaller, VpCrudPanel, SearchSettingsTab, McpTab, UserShortcutsSettings, SavedShareSettings },
  props: {
    visible: Boolean,
    defaultTab: { type: String, default: 'general' },
    initialTab: { type: String, default: '' },
    initialSubTab: { type: String, default: '' },
    planetTheme: { type: String, default: null },
  },
  emits: ['close'],
  provide() { return { cosmosSettingsPlanet: this.planetTheme }; },
  template: `
    <div
      class="settings-overlay"
      :class="{ 'cosmos-settings-surface': planetTheme }" :data-planet-theme="planetTheme"
      v-if="visible"
      @pointerdown="trackOverlayPointerDown"
      @pointerup="trackOverlayPointerUp"
      @pointercancel="clearOverlayPointerGesture"
      @click="onSettingsOverlayClick"
    >
      <div ref="dialog" class="settings-dialog" role="dialog" aria-modal="true"
        :aria-label="$t('chat.sidebar.settings')" :inert="bindQrOpen" @keydown="onDialogKeydown">
        <nav v-show="!isCompact || showCategoryIndex" ref="categories" class="settings-nav" :aria-label="$t('chat.sidebar.settings')">
          <div class="settings-nav-title">{{ $t('chat.sidebar.settings') }}</div>
          <button
            v-for="tab in visibleTabs"
            :key="tab.key"
            class="settings-nav-item" type="button"
            :data-settings-tab="tab.key"
            :class="{ active: visibleTab === tab.key }"
            :aria-current="visibleTab === tab.key ? 'page' : undefined"
            @click="selectTab(tab.key)"
          >
            <NavigationIcon v-if="tab.key === 'general'" class="settings-nav-icon" name="settings" :size="18" />
            <svg v-else-if="tab.key === 'account'" class="settings-nav-icon" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="4"/><path d="M4 20a8 8 0 0 1 16 0"/></svg>
            <svg v-else-if="tab.key === 'security'" class="settings-nav-icon" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="10" width="14" height="10" rx="2.5"/><path d="M8 10V7a4 4 0 0 1 8 0v3M12 14.5v2"/></svg>
            <svg v-else-if="tab.key === 'sandbox'" class="settings-nav-icon" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="8" width="16" height="12" rx="3"/><path d="M9 8V4h6v4M9 13h.01M15 13h.01M9 16.5h6"/></svg>
            <svg v-else-if="tab.key === 'invitations'" class="settings-nav-icon" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="10" cy="8" r="4"/><path d="M3 20a7 7 0 0 1 12.5-4.3M19 14v6M16 17h6"/></svg>
            <svg v-else-if="tab.key === 'dashboard'" class="settings-nav-icon" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="3.5" width="7" height="9" rx="1.5"/><rect x="13.5" y="3.5" width="7" height="5" rx="1.5"/><rect x="13.5" y="11.5" width="7" height="9" rx="1.5"/><rect x="3.5" y="15.5" width="7" height="5" rx="1.5"/></svg>
            <svg v-else-if="tab.key === 'yeaft'" class="settings-nav-icon" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m12 3 9 5-9 5-9-5z"/><path d="m3 13 9 5 9-5"/></svg>
            <span>{{ tab.label }}</span>
            <NavigationIcon class="settings-nav-chevron" name="chevron" :size="16" />
          </button>
        </nav>

        <header class="settings-content-header">
          <button v-if="isCompact && !showCategoryIndex" ref="backToCategories"
            class="settings-back" type="button" :aria-label="$t('settings.backToCategories')"
            @click="backToCategories">
            <NavigationIcon name="back" :size="18" />
            {{ $t('chat.sidebar.settings') }}
          </button>
          <h2 class="settings-content-title">{{ showCategoryIndex ? $t('chat.sidebar.settings') : currentTab.label }}</h2>
          <button ref="close" class="settings-close" type="button" @click="$emit('close')"
            :aria-label="$t('settings.close')" :title="$t('settings.close')">
            <NavigationIcon name="close" :size="18" />
          </button>
        </header>
        <div v-show="!showCategoryIndex" class="settings-content">
          <div ref="scroll" class="settings-scroll" :class="{ 'settings-scroll-yeaft': visibleTab === 'yeaft' }">
            <!-- Account -->
            <div v-show="visibleTab === 'account'" class="settings-pane">
              <div class="sp-group">
                <div class="sp-row">
                  <div class="sp-row-left">
                    <span class="sp-label">{{ $t('settings.account.username') }}</span>
                  </div>
                  <span class="sp-value">{{ accountDisplayName }}</span>
                </div>
                <div class="sp-row">
                  <div class="sp-row-left">
                    <span class="sp-label">{{ $t('settings.account.role') }}</span>
                  </div>
                  <span class="sp-badge" :class="'sp-role-' + (profile?.role || 'pro')">{{ roleLabel }}</span>
                </div>
                <div class="sp-row">
                  <div class="sp-row-left">
                    <span class="sp-label">{{ $t('settings.account.email') }}</span>
                  </div>
                  <span class="sp-value">{{ profile?.email || $t('settings.account.emailNotSet') }}</span>
                </div>
              </div>

              <div class="sp-group">
                <div class="sp-group-title">{{ $t('settings.account.linkedAccounts') }}</div>
                <div v-if="ssoBoundMessage" class="sp-info">{{ ssoBoundMessage }}</div>
                <div v-if="ssoConflictMessage" class="sp-error">{{ ssoConflictMessage }}</div>
                <div v-if="authStore.identitiesLoading" class="sp-desc">{{ $t('common.loading') }}</div>
                <div v-else-if="ssoProviderRows.length === 0" class="sp-desc">{{ $t('login.noProviders') }}</div>
                <div v-else>
                  <div v-for="p in ssoProviderRows" :key="p.key" class="sp-row">
                    <div class="sp-row-left">
                      <span class="sp-label">{{ p.label }}</span>
                      <span class="sp-desc-small" v-if="p.linked && p.identity">
                        {{ p.identity.email || p.identity.displayName || $t('settings.account.linked') }}
                      </span>
                    </div>
                    <button
                      v-if="!p.linked"
                      class="sp-btn sp-btn-muted"
                      :disabled="!p.enabled"
                      :title="!p.enabled ? $t('settings.account.providerDisabled') : ''"
                      @click="bindSso(p.key)"
                    >
                      {{ $t('settings.account.bind') }}
                    </button>
                    <button
                      v-else
                      class="sp-btn sp-btn-danger"
                      :disabled="!canUnbind(p.key)"
                      :title="!canUnbind(p.key) ? $t('settings.account.cantUnbindLast') : ''"
                      @click="unbindSso(p.key)"
                    >
                      {{ $t('settings.account.unbind') }}
                    </button>
                  </div>
                </div>
              </div>

              <div class="sp-group">
                <button class="sp-btn sp-btn-danger" @click="doLogout">{{ $t('settings.account.logout') }}</button>
              </div>
            </div>

            <!-- Security -->
            <div v-show="visibleTab === 'security'" class="settings-pane">
              <div class="sp-group">
                <div class="sp-group-title">{{ $t('settings.security.agentKey') }}</div>
                <p class="sp-desc">{{ $t('settings.security.agentKeyDesc') }}</p>
                <div class="sp-secret-row">
                  <code class="sp-secret">{{ showSecret ? (agentSecret || $t('settings.security.none')) : (agentSecret ? '••••••••••••' : $t('settings.security.none')) }}</code>
                  <button class="sp-icon-btn" @click="showSecret = !showSecret" :title="showSecret ? $t('settings.security.hide') : $t('settings.security.show')">
                    <svg v-if="showSecret" viewBox="0 0 24 24" width="15" height="15"><path fill="currentColor" d="M12 4.5C7 4.5 2.73 7.61 1 12c1.73 4.39 6 7.5 11 7.5s9.27-3.11 11-7.5c-1.73-4.39-6-7.5-11-7.5zM12 17c-2.76 0-5-2.24-5-5s2.24-5 5-5 5 2.24 5 5-2.24 5-5 5zm0-8c-1.66 0-3 1.34-3 3s1.34 3 3 3 3-1.34 3-3-1.34-3-3-3z"/></svg>
                    <svg v-else viewBox="0 0 24 24" width="15" height="15"><path fill="currentColor" d="M12 7c2.76 0 5 2.24 5 5 0 .65-.13 1.26-.36 1.83l2.92 2.92c1.51-1.26 2.7-2.89 3.43-4.75-1.73-4.39-6-7.5-11-7.5-1.4 0-2.74.25-3.98.7l2.16 2.16C10.74 7.13 11.35 7 12 7zM2 4.27l2.28 2.28.46.46C3.08 8.3 1.78 10.02 1 12c1.73 4.39 6 7.5 11 7.5 1.55 0 3.03-.3 4.38-.84l.42.42L19.73 22 21 20.73 3.27 3 2 4.27zM7.53 9.8l1.55 1.55c-.05.21-.08.43-.08.65 0 1.66 1.34 3 3 3 .22 0 .44-.03.65-.08l1.55 1.55c-.67.33-1.41.53-2.2.53-2.76 0-5-2.24-5-5 0-.79.2-1.53.53-2.2zm4.31-.78l3.15 3.15.02-.16c0-1.66-1.34-3-3-3l-.17.01z"/></svg>
                  </button>
                  <button class="sp-icon-btn" @click="copySecret" v-if="agentSecret" :title="$t('common.copy')">
                    <svg viewBox="0 0 24 24" width="15" height="15"><path fill="currentColor" d="M16 1H4c-1.1 0-2 .9-2 2v14h2V3h12V1zm3 4H8c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm0 16H8V7h11v14z"/></svg>
                  </button>
                </div>
                <div class="sp-actions-row">
                  <button class="sp-btn sp-btn-danger" @click="resetSecret" :disabled="resettingSecret">
                    {{ resettingSecret ? $t('settings.security.resetting') : agentSecretActionLabel }}
                  </button>
                  <span class="sp-warning" v-if="resetConfirm">{{ $t('settings.security.resetWarning') }}</span>
                </div>
                <div class="sp-cmd-group" :aria-label="$t('settings.security.agentSetupCommands')">
                  <span class="sp-cmd-label">{{ $t('settings.security.agentCmdInstall') }}</span>
                  <AgentInstaller :agent-secret="agentSecret || ''" :show-settings-link="false" />
                  <div class="sp-cmd-row">
                    <span class="sp-cmd-label">{{ $t('settings.security.agentCmdContainer') }}</span>
                    <template v-if="agentSecret">
                      <code class="sp-cmd">{{ agentContainerCommand }}</code>
                      <button class="sp-icon-btn" @click="copyText(agentContainerCommand)" :title="$t('common.copy')">
                        <svg viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M16 1H4c-1.1 0-2 .9-2 2v14h2V3h12V1zm3 4H8c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm0 16H8V7h11v14z"/></svg>
                      </button>
                    </template>
                    <span v-else class="sp-cmd sp-cmd-placeholder">{{ $t('settings.security.agentCmdNeedsSecret') }}</span>
                  </div>
                  <p class="sp-desc">{{ $t('settings.security.agentCmdContainerDesc') }}</p>
                </div>
              </div>

              <div class="sp-group">
                <div class="sp-group-title">{{ profile && profile.hasPassword === false ? $t('settings.security.setPassword') : $t('settings.security.changePassword') }}</div>
                <p class="sp-desc" v-if="profile && profile.hasPassword === false">{{ $t('settings.security.setPasswordDesc') }}</p>
                <input v-if="profile && profile.hasPassword !== false" type="password" v-model="currentPassword" :placeholder="$t('settings.security.currentPassword')" autocomplete="current-password" class="sp-input">
                <input type="password" v-model="newPassword" :placeholder="$t('settings.security.newPassword')" autocomplete="new-password" class="sp-input">
                <input type="password" v-model="confirmPassword" :placeholder="$t('settings.security.confirmPassword')" autocomplete="new-password" class="sp-input">
                <button class="sp-btn" @click="changePassword" :disabled="changingPassword">
                  {{ changingPassword ? $t('settings.security.changing') : (profile && profile.hasPassword === false ? $t('settings.security.setBtn') : $t('settings.security.changeBtn')) }}
                </button>
              </div>

              <div class="sp-group sp-danger-zone">
                <div class="sp-group-title">{{ $t('settings.security.deleteAccount') }}</div>
                <p class="sp-desc">{{ $t('settings.security.deleteAccountDesc') }}</p>
                <input
                  v-if="profile && profile.hasPassword !== false"
                  type="password"
                  v-model="deletePassword"
                  :placeholder="$t('settings.security.currentPassword')"
                  autocomplete="current-password"
                  class="sp-input"
                  v-show="deleteConfirm">
                <input
                  v-else
                  type="text"
                  v-model="deleteConfirmText"
                  :placeholder="$t('settings.security.deleteConfirmPlaceholder')"
                  class="sp-input"
                  v-show="deleteConfirm">
                <div class="sp-actions-row">
                  <button class="sp-btn sp-btn-danger" @click="deleteAccount" :disabled="deletingAccount">
                    {{ deletingAccount ? $t('settings.security.deleting') : (deleteConfirm ? $t('settings.security.deleteConfirmBtn') : $t('settings.security.deleteBtn')) }}
                  </button>
                  <button v-if="deleteConfirm" class="sp-btn sp-btn-muted" @click="cancelDeleteAccount">{{ $t('common.cancel') }}</button>
                </div>
              </div>
            </div>

            <!-- General -->
            <div v-show="visibleTab === 'general'" class="settings-pane">
              <div class="sp-group">
                <div class="sp-row sp-general-select-row">
                  <span class="sp-label">{{ $t('settings.general.theme') }}</span>
                  <div class="sp-custom-select" :class="{ open: openDropdown === 'theme' }" v-click-outside="() => closeDropdown('theme')">
                    <button class="sp-custom-select-trigger" type="button"
                            :aria-expanded="openDropdown === 'theme'" :aria-label="$t('settings.general.theme')"
                            @click="toggleDropdown('theme')">
                      <span>{{ $t('settings.general.currentValue', { value: themeOptions.find(o => o.value === chatStore.theme)?.label }) }}</span>
                      <svg class="sp-custom-select-chevron" viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M7 10l5 5 5-5z"/></svg>
                    </button>
                    <div class="sp-custom-select-menu" v-show="openDropdown === 'theme'">
                      <div
                        class="sp-custom-select-option"
                        :class="{ active: chatStore.theme === opt.value }"
                        v-for="opt in themeOptions"
                        :key="opt.value"
                        @click="setTheme(opt.value); closeDropdown('theme')"
                      >
                        {{ opt.label }}
                        <svg v-if="chatStore.theme === opt.value" class="sp-custom-select-check" viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>
                      </div>
                    </div>
                  </div>
                </div>
                <div class="sp-row sp-general-select-row">
                  <span class="sp-label">{{ $t('settings.general.language') }}</span>
                  <div class="sp-custom-select" :class="{ open: openDropdown === 'language' }" v-click-outside="() => closeDropdown('language')">
                    <button class="sp-custom-select-trigger" type="button"
                            :aria-expanded="openDropdown === 'language'" :aria-label="$t('settings.general.language')"
                            @click="toggleDropdown('language')">
                      <span>{{ $t('settings.general.currentValue', { value: languageOptions.find(o => o.value === selectedLocale)?.label }) }}</span>
                      <svg class="sp-custom-select-chevron" viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M7 10l5 5 5-5z"/></svg>
                    </button>
                    <div class="sp-custom-select-menu" v-show="openDropdown === 'language'">
                      <div
                        class="sp-custom-select-option"
                        :class="{ active: selectedLocale === opt.value }"
                        v-for="opt in languageOptions"
                        :key="opt.value"
                        @click="selectLanguage(opt.value); closeDropdown('language')"
                      >
                        {{ opt.label }}
                        <svg v-if="selectedLocale === opt.value" class="sp-custom-select-check" viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>
                      </div>
                    </div>
                  </div>
                </div>
                <div class="sp-row sp-general-select-row">
                  <span class="sp-label">{{ $t('settings.general.waitingAnimation') }}</span>
                  <div class="sp-custom-select" :class="{ open: openDropdown === 'waitingAnimation' }" v-click-outside="() => closeDropdown('waitingAnimation')">
                    <button class="sp-custom-select-trigger" type="button"
                            :aria-expanded="openDropdown === 'waitingAnimation'" :aria-label="$t('settings.general.waitingAnimation')"
                            @click="toggleDropdown('waitingAnimation')">
                      <span>{{ $t('settings.general.currentValue', { value: waitingAnimationOptions.find(o => o.value === chatStore.waitingAnimation)?.label }) }}</span>
                      <svg class="sp-custom-select-chevron" viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M7 10l5 5 5-5z"/></svg>
                    </button>
                    <div class="sp-custom-select-menu" v-show="openDropdown === 'waitingAnimation'">
                      <div
                        class="sp-custom-select-option"
                        :class="{ active: chatStore.waitingAnimation === opt.value }"
                        v-for="opt in waitingAnimationOptions"
                        :key="opt.value"
                        @click="chatStore.setWaitingAnimation(opt.value); closeDropdown('waitingAnimation')"
                      >
                        {{ opt.label }}
                        <svg v-if="chatStore.waitingAnimation === opt.value" class="sp-custom-select-check" viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>
                      </div>
                    </div>
                  </div>
                </div>
                <div class="sp-row sp-setting-row">
                  <div class="sp-row-left sp-setting-copy">
                    <span id="general-telemetry-label" class="sp-label">{{ $t('settings.general.telemetry') }}</span>
                    <span id="general-telemetry-desc" class="sp-desc">{{ $t('settings.general.telemetryDesc') }}</span>
                  </div>
                  <div class="sp-setting-switch-control">
                    <span class="sp-setting-status" aria-live="polite">
                      {{ telemetryLoading ? $t('settings.general.telemetryLoading') : (telemetrySaving ? $t('settings.general.telemetrySaving') : (telemetryLoaded ? (telemetryEnabled ? $t('settings.general.telemetryOn') : $t('settings.general.telemetryOff')) : $t('settings.general.telemetryUnavailable'))) }}
                    </span>
                    <button class="sp-setting-switch" :class="{ active: telemetryLoaded && telemetryEnabled }"
                            type="button" role="switch" :aria-checked="telemetryLoaded && telemetryEnabled"
                            aria-labelledby="general-telemetry-label" aria-describedby="general-telemetry-desc"
                            :disabled="telemetryLoading || telemetrySaving || !telemetryLoaded"
                            @click="toggleTelemetry">
                      <span class="sp-setting-switch-knob" aria-hidden="true"></span>
                    </button>
                  </div>
                  <span v-if="telemetryErrorMessage" class="sp-setting-error" role="alert">{{ telemetryErrorMessage }}</span>
                </div>
                <div class="sp-row sp-setting-row">
                  <div class="sp-row-left sp-setting-copy">
                    <span id="general-cosmos-ui-label" class="sp-label">{{ $t('cosmos.mode.settingLabel') }}</span>
                    <span id="general-cosmos-ui-desc" class="sp-desc-small">{{ $t('cosmos.mode.settingDesc') }}</span>
                  </div>
                  <div class="sp-setting-switch-control">
                    <span class="sp-setting-status">
                      {{ chatStore.uiMode === 'cosmos' ? $t('cosmos.mode.settingOn') : $t('cosmos.mode.settingOff') }}
                    </span>
                    <button class="sp-setting-switch" :class="{ active: chatStore.uiMode === 'cosmos' }"
                            type="button" role="switch" :aria-checked="chatStore.uiMode === 'cosmos'"
                            aria-labelledby="general-cosmos-ui-label" aria-describedby="general-cosmos-ui-desc"
                            @click="toggleCosmosUi">
                      <span class="sp-setting-switch-knob" aria-hidden="true"></span>
                    </button>
                  </div>
                </div>
                <div v-if="chatStore.legacyProductSurfacesEnabled" class="sp-row sp-setting-row">
                  <div class="sp-row-left sp-setting-copy">
                    <span id="general-work-center-label" class="sp-label">{{ $t('settings.general.workCenter') }}</span>
                  </div>
                  <div class="sp-setting-switch-control">
                    <span class="sp-setting-status">
                      {{ chatStore.workCenterUiEnabled ? $t('settings.general.workCenterOn') : $t('settings.general.workCenterOff') }}
                    </span>
                    <button class="sp-setting-switch" :class="{ active: chatStore.workCenterUiEnabled }"
                            type="button" role="switch" :aria-checked="chatStore.workCenterUiEnabled"
                            aria-labelledby="general-work-center-label"
                            @click="toggleWorkCenter">
                      <span class="sp-setting-switch-knob" aria-hidden="true"></span>
                    </button>
                  </div>
                </div>
                <div class="sp-row">
                  <span class="sp-label">{{ $t('files.officePreviewMode') }}</span>
                  <span class="sp-desc">{{ $t('files.officeLocalOnly') }}</span>
                </div>
              </div>
              <UserShortcutsSettings />
              <SavedShareSettings v-if="visibleTab === 'general' && chatStore.sessionDiscoverySupported" :store="chatStore" />
            </div>

            <!-- Managed Sandbox -->
            <div v-show="visibleTab === 'sandbox'" class="settings-pane">
              <div class="sp-group">
                <div v-if="sandboxLoading" class="sp-desc" role="status">{{ $t('common.loading') }}</div>
                <div v-else-if="sandboxLoadError" role="alert">
                  <p class="sp-error">{{ $t('settings.sandbox.error.SANDBOX_LOAD_FAILED') }}</p>
                  <button class="btn-secondary" @click="loadSandbox">{{ $t('settings.sandbox.retryLoad') }}</button>
                </div>
                <template v-else-if="sandboxSnapshot">
                  <div class="sp-row">
                    <div class="sp-row-left">
                      <span class="sp-label sp-text-wrap">{{ sandboxSnapshot.agentName }}</span>
                      <span class="sp-desc-small">{{ $t('settings.sandbox.containerAgent') }}</span>
                    </div>
                    <span class="sp-badge">{{ $t('settings.sandbox.state.' + sandboxSnapshot.observedState) }}</span>
                  </div>
                  <p class="sp-desc" v-if="sandboxSnapshot.operation">
                    {{ $t('settings.sandbox.stage.' + sandboxSnapshot.operation.stage) }}
                  </p>
                  <p class="sp-error" v-if="sandboxSnapshot.lastErrorCode">
                    {{ $t('settings.sandbox.error.' + sandboxSnapshot.lastErrorCode) }}
                  </p>
                  <div class="sp-actions-row">
                    <button v-if="sandboxSnapshot.observedState === 'running'" class="btn-secondary" @click="requestSandboxAction('stop')" :disabled="sandboxSubmitting">
                      {{ $t('settings.sandbox.stop') }}
                    </button>
                    <button v-if="sandboxSnapshot.observedState === 'stopped'" class="btn-primary" @click="requestSandboxAction('start')" :disabled="sandboxSubmitting">
                      {{ $t('settings.sandbox.start') }}
                    </button>
                    <button v-if="['failed', 'remove_failed'].includes(sandboxSnapshot.observedState)" class="btn-secondary" @click="requestSandboxAction('retry')" :disabled="sandboxSubmitting">
                      {{ $t('settings.sandbox.retry') }}
                    </button>
                    <button class="btn-secondary" @click="confirmRemoveSandbox" :disabled="sandboxSubmitting">
                      {{ $t('settings.sandbox.remove') }}
                    </button>
                  </div>
                </template>
                <template v-else>
                  <p class="sp-desc">{{ $t('settings.sandbox.description') }}</p>
                  <div v-if="!sandboxCapability.available" class="sp-info">
                    {{ sandboxUnavailableText }}
                  </div>
                  <template v-else>
                    <p class="sp-desc">{{ $t('settings.sandbox.serverManaged') }}</p>
                    <div class="sp-actions-row">
                      <button class="btn-primary" @click="createSandbox" :disabled="sandboxSubmitting">
                        {{ sandboxSubmitting ? $t('settings.sandbox.creating') : $t('settings.sandbox.enable') }}
                      </button>
                    </div>
                  </template>
                </template>
              </div>
            </div>

            <div v-show="visibleTab === 'invitations'" class="settings-pane" v-if="authStore.role === 'admin'">
              <div class="sp-group">
                <div class="sp-row">
                  <span class="sp-label">{{ $t('settings.invite.create') }}</span>
                  <div class="sp-invite-create-row">
                    <div class="sp-custom-select" :class="{ open: openDropdown === 'inviteRole' }" v-click-outside="() => closeDropdown('inviteRole')">
                      <button class="sp-custom-select-trigger" @click="toggleDropdown('inviteRole')">
                        <span>{{ roleOptions.find(o => o.value === inviteRole)?.label }}</span>
                        <svg class="sp-custom-select-chevron" viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M7 10l5 5 5-5z"/></svg>
                      </button>
                      <div class="sp-custom-select-menu" v-show="openDropdown === 'inviteRole'">
                        <div
                          class="sp-custom-select-option"
                          :class="{ active: inviteRole === opt.value }"
                          v-for="opt in roleOptions"
                          :key="opt.value"
                          @click="inviteRole = opt.value; closeDropdown('inviteRole')"
                        >
                          {{ opt.label }}
                          <svg v-if="inviteRole === opt.value" class="sp-custom-select-check" viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>
                        </div>
                      </div>
                    </div>
                    <button class="sp-btn-create" @click="createInvitation" :disabled="creatingInvite">
                      {{ creatingInvite ? $t('settings.invite.creating') : $t('settings.invite.createBtn') }}
                    </button>
                  </div>
                </div>
              </div>

              <div class="sp-group" v-if="invitations.length > 0">
                <div class="sp-group-title">{{ $t('settings.invite.list') }}</div>
                <div class="sp-invite-item" v-for="inv in invitations" :key="inv.code">
                  <div class="sp-invite-main">
                    <div class="sp-invite-info">
                      <div class="sp-invite-top">
                        <code class="sp-invite-code">{{ inv.code }}</code>
                        <span class="sp-badge sp-role-pro">{{ inv.role }}</span>
                        <span class="sp-invite-status" :class="inviteStatusClass(inv)">
                          {{ inviteStatusText(inv) }}
                        </span>
                      </div>
                      <div class="sp-invite-meta">
                        <span v-if="inv.used_by">{{ $t('settings.invite.usedBy', { user: inv.usedByUsername }) }}</span>
                        <span v-else-if="inv.expiresAt < Date.now()">{{ $t('settings.invite.expiredAt', { time: formatTime(inv.expiresAt) }) }}</span>
                        <span v-else>{{ $t('settings.invite.expiresAt', { time: formatTime(inv.expiresAt) }) }}</span>
                      </div>
                    </div>
                  </div>
                  <button class="sp-icon-btn" @click="copyInviteCode(inv.code)" v-if="!inv.used_by && inv.expiresAt >= Date.now()" :title="$t('common.copy')">
                    <svg viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M16 1H4c-1.1 0-2 .9-2 2v14h2V3h12V1zm3 4H8c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm0 16H8V7h11v14z"/></svg>
                  </button>
                  <button class="sp-icon-btn" @click="deleteInvitation(inv.code)" v-if="!inv.used_by" :title="$t('common.delete')">
                    <svg viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/></svg>
                  </button>
                </div>
              </div>
              <div class="sp-group" v-else>
                <p class="sp-desc">{{ $t('settings.invite.noInvites') }}</p>
              </div>
            </div>

            <!-- Yeaft sub-section (LLM / VPs / Search). Replaces the old
                 standalone YeaftSettings modal — everything Yeaft-scoped
                 lives behind this single nav entry. -->
            <div v-show="visibleTab === 'yeaft'" class="settings-pane settings-pane-yeaft">
              <div class="sp-subtab-bar" role="tablist" :aria-label="$t('settings.tabs.yeaft')">
                <button v-for="st in yeaftSubTabs" :key="st.key"
                  class="sp-subtab"
                  type="button"
                  role="tab"
                  :id="'yeaft-settings-tab-' + st.key"
                  :aria-controls="'yeaft-settings-panel-' + st.key"
                  :aria-selected="yeaftSubTab === st.key"
                  :class="{ active: yeaftSubTab === st.key }"
                  @click="yeaftSubTab = st.key">
                  {{ st.label }}
                </button>
              </div>
              <div v-show="yeaftSubTab === 'vp'" id="yeaft-settings-panel-vp" class="sp-subpane"
                role="tabpanel" aria-labelledby="yeaft-settings-tab-vp">
                <VpCrudPanel />
              </div>
              <div v-show="yeaftSubTab === 'search'" id="yeaft-settings-panel-search" class="sp-subpane"
                role="tabpanel" aria-labelledby="yeaft-settings-tab-search">
                <SearchSettingsTab @message="onLlmMessage" />
              </div>
              <div v-show="yeaftSubTab === 'mcp'" id="yeaft-settings-panel-mcp" class="sp-subpane"
                role="tabpanel" aria-labelledby="yeaft-settings-tab-mcp">
                <McpTab @message="onLlmMessage" />
              </div>
            </div>

            <!-- Dashboard (admin only) -->
            <div v-show="visibleTab === 'dashboard'" class="settings-pane" v-if="authStore.role === 'admin'">
              <DashboardTab />
            </div>
          </div>
        </div>
      </div>

      <!-- Toast -->
      <transition name="sp-toast">
        <div v-if="message" class="sp-toast" :class="{ error: isError }">{{ message }}</div>
      </transition>

      <!-- SSO bind QR modal: reuses LoginPage's QR-scan UX so binding feels
           identical to logging in. Only shown for QR providers (alipay/
           wechat); other providers still use the redirect flow. -->
      <div
        v-if="bindQrOpen"
        class="settings-overlay sp-qr-overlay"
        @pointerdown="trackOverlayPointerDown"
        @pointerup="trackOverlayPointerUp"
        @pointercancel="clearOverlayPointerGesture"
        @click="onQrOverlayClick"
      >
        <div ref="qrDialog" class="sp-qr-card" role="dialog" aria-modal="true"
          :aria-label="qrModalTitle" @keydown="onDialogKeydown">
          <p class="totp-title">{{ qrModalTitle }}</p>
          <template v-if="authStore.qrPanel.mobileDeepLink">
            <p class="totp-hint">{{ $t('login.alipay.mobileWaiting') }}</p>
            <p v-if="authStore.qrPanel.status === 'error'" class="error">
              {{ authStore.qrPanel.error }}
            </p>
            <button class="sp-btn" @click="relaunchAlipayMobile">
              {{ $t('login.alipay.relaunch') }}
            </button>
          </template>
          <template v-else>
            <p class="totp-hint">{{ $t('login.qr.hint') }}</p>
            <div class="qr-container">
              <img v-if="qrDataUrl" :src="qrDataUrl" alt="QR" class="qr-code">
              <div v-else class="qr-code qr-placeholder"></div>
            </div>
            <p v-if="authStore.qrPanel.status === 'error'" class="error">
              {{ authStore.qrPanel.error }}
            </p>
          </template>
          <button ref="cancelQr" class="sp-btn sp-btn-muted" @click="cancelQrBind">
            {{ $t('common.back') }}
          </button>
        </div>
      </div>
    </div>
  `,
  directives: {
    'click-outside': {
      mounted(el, binding) {
        el._clickOutside = (e) => {
          if (!el.contains(e.target)) binding.value();
        };
        document.addEventListener('click', el._clickOutside);
      },
      unmounted(el) {
        document.removeEventListener('click', el._clickOutside);
      }
    }
  },
  data() {
    const chatStore = Pinia.useChatStore();
    return {
      activeTab: '',
      isCompact: false,
      showCategoriesOnMobile: true,
      yeaftSubTab: 'search',
      profile: null,
      agentSecret: null,
      showSecret: false,
      resettingSecret: false,
      resetConfirm: false,
      currentPassword: '',
      newPassword: '',
      confirmPassword: '',
      changingPassword: false,
      deletePassword: '',
      deleteConfirm: false,
      deleteConfirmText: '',
      deletingAccount: false,
      invitations: [],
      inviteRole: 'pro',
      creatingInvite: false,
      message: '',
      isError: false,
      selectedLocale: chatStore.locale,
      openDropdown: null,
      telemetryDraft: {
        enabled: true,
        retentionDays: 3,
        flushIntervalMs: 1000,
        maxQueueSize: 5000,
        rawExchangeMaxBytes: 524288,
        traceTextMaxBytes: 262144,
      },
      telemetryGeneration: 0,
      telemetryAgentId: null,
      telemetryLoading: false,
      telemetryLoaded: false,
      telemetrySaving: false,
      telemetryErrorMessage: '',
      ssoBoundMessage: '',
      ssoConflictMessage: '',
      qrDataUrl: '',
      sandboxLoading: false,
      sandboxSubmitting: false,
      sandboxLoadError: false,
      sandboxCapability: { available: false, reasonCode: 'SANDBOX_DISABLED', catalog: [] },
      sandboxSnapshot: null,
      sandboxAgentName: '',
      sandboxSizeId: 'normal',
      sandboxIdempotencyKeys: {}
    };
  },
  computed: {
    authStore() {
      return useAuthStore();
    },
    chatStore() {
      return Pinia.useChatStore();
    },
    roleLabel() {
      const roles = { admin: this.$t('settings.account.roleAdmin'), pro: this.$t('settings.account.rolePro') };
      return roles[this.profile?.role] || this.$t('settings.account.rolePro');
    },
    /**
     * What to show in the "用户名 / Username" row. Prefer displayName (e.g. the
     * Alipay/Microsoft nickname) when it differs from the auto-generated
     * internal username, since SSO-created usernames are often opaque
     * (alipay_user, alipay_user_3). Falls back to username.
     */
    accountDisplayName() {
      const p = this.profile;
      if (!p) return '-';
      if (p.displayName && p.displayName !== p.username) return p.displayName;
      return p.username || '-';
    },
    visibleTabs() {
      const tabs = [
        { key: 'general', label: this.$t('settings.tabs.general') },
        { key: 'account', label: this.$t('settings.tabs.account') },
        { key: 'security', label: this.$t('settings.tabs.security') },
        { key: 'sandbox', label: this.$t('settings.tabs.sandbox') }
      ];
      if (this.authStore.role === 'admin' || this.authStore.role === 'pro') {
        tabs.push({ key: 'yeaft', label: this.$t('settings.tabs.yeaft') });
      }
      if (this.authStore.role === 'admin') {
        tabs.push({ key: 'invitations', label: this.$t('settings.tabs.invitations') });
        tabs.push({ key: 'dashboard', label: this.$t('settings.tabs.dashboard') });
      }
      return tabs;
    },
    bindQrOpen() {
      return this.authStore.qrPanel?.intent === 'bind';
    },
    currentTab() {
      return this.visibleTabs.find(tab => tab.key === this.activeTab)
        || this.visibleTabs.find(tab => tab.key === this.defaultTab)
        || this.visibleTabs[0];
    },
    showCategoryIndex() {
      return this.isCompact && this.showCategoriesOnMobile;
    },
    visibleTab() {
      return this.visible && !this.showCategoryIndex ? this.currentTab.key : '';
    },
    telemetrySettings() {
      return this.chatStore.telemetrySettings;
    },
    telemetryEnabled() {
      return this.telemetryDraft.enabled !== false;
    },
    themeOptions() {
      return [
        { value: 'light', label: this.$t('settings.general.lightTheme') },
        { value: 'dark', label: this.$t('settings.general.darkTheme') }
      ];
    },
    // One entry per animation offered by components/waiting, plus random and off.
    waitingAnimationOptions() {
      return WAITING_ANIMATION_CHOICES.map(value => ({ value, label: this.$t('settings.general.waitingAnimationChoice.' + value) }));
    },
    yeaftSubTabs() {
      return [
        { key: 'search', label: this.$t('settings.yeaft.tabs.search') },
        { key: 'mcp', label: this.$t('settings.yeaft.tabs.mcp') },
        { key: 'vp', label: this.$t('yeaft.session.settings.nav.compatibility') },
      ];
    },
    languageOptions() {
      return [
        { value: 'zh-CN', label: '中文' },
        { value: 'en', label: 'English' }
      ];
    },
    roleOptions() {
      return [
        { value: 'pro', label: this.$t('settings.invite.proUser') }
      ];
    },
    agentSecretActionLabel() {
      return this.agentSecret ? this.$t('settings.security.resetKey') : this.$t('settings.security.generateKey');
    },
    agentName() {
      return getAgentName(this.profile);
    },
    agentInstanceId() {
      return this.agentName;
    },
    serverWsUrl() {
      return getServerWsUrl(location);
    },
    agentContainerCommand() {
      return getAgentContainerCommand({
        profile: this.profile,
        agentSecret: this.agentSecret,
        serverWsUrl: this.serverWsUrl,
      });
    },
    ssoProviderRows() {
      const auth = this.authStore;
      const linked = new Map((auth.linkedIdentities || []).map(i => [i.provider, i]));
      // Only render providers the server has enabled. We still keep the
      // `enabled` flag for backwards compat with the template, but the
      // filter step ensures disabled providers don't appear at all.
      const all = [
        { key: 'alipay',    label: this.$t('login.alipay'),    enabled: !!auth.ssoProviders.alipay },
        { key: 'microsoft', label: this.$t('login.microsoft'), enabled: !!auth.aadEnabled },
        { key: 'github',    label: this.$t('login.github'),    enabled: !!auth.ssoProviders.github },
        { key: 'google',    label: this.$t('login.google'),    enabled: !!auth.ssoProviders.google },
        { key: 'wechat',    label: this.$t('login.wechat'),    enabled: !!auth.ssoProviders.wechat }
      ];
      // Show a row if either (a) the provider is enabled now, or (b) the
      // user has a stale link to it (so they can still unbind even after
      // an admin disables the provider).
      return all
        .filter(r => r.enabled || linked.has(r.key))
        .map(r => ({
          ...r,
          linked: linked.has(r.key),
          identity: linked.get(r.key) || null
        }));
    },
    sandboxUnavailableText() {
      const code = this.sandboxCapability.reasonCode || 'SANDBOX_CAPACITY_UNAVAILABLE';
      const keys = {
        SANDBOX_DISABLED: 'disabled',
        SANDBOX_DOCKER_UNAVAILABLE: 'dockerUnavailable',
        SANDBOX_NOT_ENTITLED: 'notEntitled',
        SANDBOX_CAPACITY_UNAVAILABLE: 'capacityUnavailable'
      };
      return this.$t('settings.sandbox.unavailable.' + (keys[code] || 'capacityUnavailable'));
    },
    qrModalTitle() {
      const p = this.authStore.qrPanel?.provider;
      if (p === 'alipay') return this.$t('login.qr.titleAlipay');
      if (p === 'wechat') return this.$t('login.qr.titleWechat');
      return this.$t('login.qr.title');
    }
  },
  mounted() {
    this._compactMedia = window.matchMedia?.(SETTINGS_COMPACT_QUERY);
    this.isCompact = this._compactMedia?.matches === true;
    this._compactMedia?.addEventListener('change', this.onCompactChange);
    if (this.visible) this.onOpen();
  },
  beforeUnmount() {
    this._compactMedia?.removeEventListener('change', this.onCompactChange);
    this.restoreOpenerFocus();
    this.invalidateTelemetry();
    this.invalidateSandboxLoads();
    this.stopSandboxPolling();
    if (this.bindQrOpen) this.cancelQrBind();
  },
  watch: {
    visible(val) {
      if (val) {
        this.onOpen();
      } else {
        this.restoreOpenerFocus();
        this.invalidateTelemetry();
        // Closing settings while a bind QR is up should tear it down too.
        if (this.bindQrOpen) this.cancelQrBind();
      }
    },
    'chatStore.currentAgent'() {
      this.invalidateTelemetry();
      if (this.visible) this.loadTelemetry();
    },
    visibleTab(tab) {
      if (this.$refs.scroll) this.$refs.scroll.scrollTop = 0;
      if (tab === 'invitations' && this.authStore.role === 'admin') {
        this.loadInvitations();
      }
      if (tab === 'sandbox') this.loadSandbox();
      else {
        this.invalidateSandboxLoads();
        this.stopSandboxPolling();
      }
    },
    bindQrOpen(open) {
      if (open) this._qrOpener = document.activeElement;
      const opener = this._qrOpener;
      if (!open) this._qrOpener = null;
      this.$nextTick(() => {
        if (open) this.$refs.cancelQr?.focus({ preventScroll: true });
        else if (opener?.isConnected && opener.getClientRects().length) opener.focus({ preventScroll: true });
        else this.focusHeader();
      });
    },
    // When the bind QR completes (server reports status='bound'), close the
    // modal, refresh the linked-identities list, and surface a success toast.
    'authStore.qrPanel.status'(status) {
      if (status === 'bound') {
        const provider = this.authStore.qrPanel?.provider;
        this.authStore.cancelSsoQr();
        this.qrDataUrl = '';
        this.authStore.loadIdentities();
        this.ssoBoundMessage = this.$t('settings.account.ssoBoundMsg', {
          provider: provider ? this.$t('login.' + provider) : ''
        });
      }
    },
    // Re-render the QR if the authorize URL changes mid-flow (e.g. retry).
    'authStore.qrPanel.authorizeUrl'(url) {
      if (url && this.authStore.qrPanel?.intent === 'bind') {
        this.renderQrCode();
      }
    }
  },
  methods: {
    onOpen() {
      this._opener = document.activeElement;
      this.applyInitialEntryPoint();
      this.loadTelemetry();
      this.loadData();
      this.$nextTick(() => this.focusHeader());
    },
    onCompactChange({ matches }) {
      const focusWasInDialog = this.$refs.dialog?.contains(document.activeElement);
      this.isCompact = matches;
      if (!focusWasInDialog) return;
      this.$nextTick(() => {
        if (!this.$refs.dialog?.contains(document.activeElement) || !document.activeElement.getClientRects().length) {
          this.focusHeader();
        }
      });
    },
    focusHeader() {
      (this.$refs.backToCategories || this.$refs.close)?.focus({ preventScroll: true });
    },
    restoreOpenerFocus() {
      const opener = this._opener;
      this._opener = null;
      if (opener?.isConnected) this.$nextTick(() => opener.focus({ preventScroll: true }));
    },
    selectTab(tab) {
      this.activeTab = tab;
      this.showCategoriesOnMobile = false;
      if (this.isCompact) this.$nextTick(() => this.focusHeader());
    },
    backToCategories() {
      this.showCategoriesOnMobile = true;
      const lastTab = this.currentTab.key;
      this.$nextTick(() => {
        const button = this.$refs.categories?.querySelector(`[data-settings-tab="${lastTab}"]`);
        (button || this.$refs.close)?.focus();
      });
    },
    onDialogKeydown(event) {
      if (event.defaultPrevented) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        if (this.bindQrOpen) this.cancelQrBind();
        else if (this.openDropdown) this.openDropdown = null;
        else this.$emit('close');
      } else if (event.key === 'Tab') {
        const dialog = this.bindQrOpen ? this.$refs.qrDialog : this.$refs.dialog;
        const controls = [...dialog.querySelectorAll(SETTINGS_FOCUSABLE)]
          .filter(control => control.getClientRects().length && control.tabIndex >= 0);
        const first = controls[0];
        const last = controls.at(-1);
        if (event.shiftKey ? event.target === first : event.target === last) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus();
        }
      }
    },
    sandboxNeedsPolling(snapshot = this.sandboxSnapshot) {
      return snapshot?.operation?.status === 'pending' || snapshot?.operation?.status === 'running';
    },

    syncSandboxPolling() {
      if (!this.visible || this.visibleTab !== 'sandbox' || !this.sandboxNeedsPolling()) {
        this.stopSandboxPolling();
        return;
      }
      if (!this._sandboxPollTimer) {
        this._sandboxPollTimer = setTimeout(async () => {
          this._sandboxPollTimer = null;
          await this.loadSandbox({ background: true });
        }, 2000);
      }
    },

    stopSandboxPolling() {
      if (this._sandboxPollTimer) {
        clearTimeout(this._sandboxPollTimer);
        this._sandboxPollTimer = null;
      }
    },

    invalidateSandboxLoads() {
      this._sandboxLoadGeneration = (this._sandboxLoadGeneration || 0) + 1;
      this.sandboxLoading = false;
    },

    async loadSandbox({ background = false } = {}) {
      const generation = (this._sandboxLoadGeneration || 0) + 1;
      this._sandboxLoadGeneration = generation;
      if (!background) this.sandboxLoading = true;
      if (!background) this.sandboxLoadError = false;
      try {
        const state = await loadSandboxState({ headers: this.getHeaders() });
        if (generation !== this._sandboxLoadGeneration) return;
        this.sandboxCapability = state.capability;
        this.sandboxSnapshot = state.sandbox;
      } catch {
        if (generation !== this._sandboxLoadGeneration) return;
        this.sandboxLoadError = true;
        this.sandboxCapability = { available: false, reasonCode: 'SANDBOX_CAPACITY_UNAVAILABLE', catalog: [] };
        if (background) this.stopSandboxPolling();
      } finally {
        if (generation !== this._sandboxLoadGeneration) return;
        if (!background) this.sandboxLoading = false;
        this.syncSandboxPolling();
      }
    },

    sandboxIdempotencyKey(action) {
      if (!this.sandboxIdempotencyKeys[action]) {
        this.sandboxIdempotencyKeys[action] = crypto.randomUUID();
      }
      return this.sandboxIdempotencyKeys[action];
    },

    clearSandboxIdempotencyKey(action) {
      delete this.sandboxIdempotencyKeys[action];
    },

    async createSandbox() {
      if (!this.sandboxCapability.available || this.sandboxSubmitting) return;
      this.sandboxSubmitting = true;
      try {
        const response = await fetch('/api/sandbox', {
          method: 'POST',
          headers: {
            ...this.getHeaders(),
            'Content-Type': 'application/json',
            'Idempotency-Key': this.sandboxIdempotencyKey('create')
          },
          body: JSON.stringify({})
        });
        const body = await response.json();
        if (!response.ok) {
          this.clearSandboxIdempotencyKey('create');
          const code = body.code === 'SANDBOX_OWNER_INACTIVE'
            ? 'SANDBOX_ACTION_FAILED'
            : (body.code || 'SANDBOX_CREATE_FAILED');
          throw new Error(code);
        }
        this.clearSandboxIdempotencyKey('create');
        this.sandboxSnapshot = body.snapshot;
        this.syncSandboxPolling();
      } catch (err) {
        this.message = this.$t('settings.sandbox.error.' + (err.message || 'SANDBOX_CREATE_FAILED'));
        this.isError = true;
      } finally {
        this.sandboxSubmitting = false;
      }
    },

    async confirmRemoveSandbox() {
      if (await confirmDialog(this.$t('settings.sandbox.removeConfirm'), { destructive: true })) {
        this.requestSandboxAction('remove');
      }
    },

    async requestSandboxAction(action) {
      if (this.sandboxSubmitting) return;
      this.sandboxSubmitting = true;
      try {
        const response = await fetch('/api/sandbox/' + action, {
          method: 'POST',
          headers: {
            ...this.getHeaders(),
            'Idempotency-Key': this.sandboxIdempotencyKey(action)
          }
        });
        const body = await response.json();
        if (!response.ok) {
          this.clearSandboxIdempotencyKey(action);
          const code = body.code === 'SANDBOX_OWNER_INACTIVE'
            ? 'SANDBOX_ACTION_FAILED'
            : (body.code || 'SANDBOX_ACTION_FAILED');
          throw new Error(code);
        }
        this.clearSandboxIdempotencyKey(action);
        this.sandboxSnapshot = body.snapshot;
        this.syncSandboxPolling();
      } catch (err) {
        this.message = this.$t('settings.sandbox.error.' + (err.message || 'SANDBOX_ACTION_FAILED'));
        this.isError = true;
      } finally {
        this.sandboxSubmitting = false;
      }
    },

    trackOverlayPointerDown,
    trackOverlayPointerUp,
    clearOverlayPointerGesture,

    invalidateTelemetry() {
      this.telemetryGeneration += 1;
      this.telemetryLoaded = false;
      this.telemetryLoading = false;
      this.telemetrySaving = false;
      this.telemetryErrorMessage = '';
    },

    async loadTelemetry() {
      this.invalidateTelemetry();
      const generation = this.telemetryGeneration;
      const agentId = this.chatStore.currentAgent;
      this.telemetryAgentId = agentId;
      const isCurrent = () => generation === this.telemetryGeneration
        && agentId === this.chatStore.currentAgent;
      this.telemetryLoading = true;
      try {
        const settings = await this.chatStore.loadTelemetrySettings(agentId);
        if (!isCurrent()) return;
        if (!settings || settings.error) throw new Error(settings?.error || 'load failed');
        this.telemetryDraft = { ...this.telemetryDraft, ...settings };
        this.telemetryLoaded = true;
      } catch {
        if (!isCurrent()) return;
        this.telemetryLoaded = false;
        this.telemetryErrorMessage = this.$t('settings.general.telemetryLoadFailed');
      } finally {
        if (isCurrent()) this.telemetryLoading = false;
      }
    },

    async toggleTelemetry() {
      if (this.telemetryLoading || this.telemetrySaving || !this.telemetryLoaded
        || this.telemetryAgentId !== this.chatStore.currentAgent) return;
      const generation = ++this.telemetryGeneration;
      const agentId = this.telemetryAgentId;
      const isCurrent = () => generation === this.telemetryGeneration
        && agentId === this.chatStore.currentAgent;
      const previous = { ...this.telemetryDraft };
      const requested = { ...previous, enabled: !this.telemetryEnabled };
      this.telemetrySaving = true;
      this.telemetryErrorMessage = '';
      try {
        const settings = await this.chatStore.updateTelemetrySettings(requested, agentId);
        if (!isCurrent()) return;
        if (!settings || settings.error) throw new Error(settings?.error || 'save failed');
        this.telemetryDraft = { ...previous, ...settings };
      } catch {
        if (!isCurrent()) return;
        this.telemetryDraft = previous;
        this.telemetryErrorMessage = this.$t('settings.general.telemetrySaveFailed');
      } finally {
        if (isCurrent()) this.telemetrySaving = false;
      }
    },


    toggleWorkCenter() {
      this.chatStore.setWorkCenterUiEnabled(!this.chatStore.workCenterUiEnabled);
    },

    toggleCosmosUi() {
      this.chatStore.setUiMode(this.chatStore.uiMode === 'cosmos' ? 'classic' : 'cosmos');
    },

    formatBytes(value) {
      const bytes = Number(value);
      if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, bytes || 0)} B`;
      if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
      return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    },

    onSettingsOverlayClick(event) {
      if (shouldDismissFromOverlayClick(event)) this.$emit('close');
    },

    onQrOverlayClick(event) {
      if (shouldDismissFromOverlayClick(event)) this.cancelQrBind();
    },

    changeLanguage() {
      this.chatStore.changeLocale(this.selectedLocale);
    },

    selectLanguage(value) {
      this.selectedLocale = value;
      this.chatStore.changeLocale(value);
    },

    toggleDropdown(name) {
      this.openDropdown = this.openDropdown === name ? null : name;
    },

    closeDropdown(name) {
      if (this.openDropdown === name) this.openDropdown = null;
    },

    setTheme(theme) {
      if (this.chatStore.theme !== theme) {
        this.chatStore.toggleTheme();
      }
    },

    applyInitialEntryPoint() {
      // Honour caller-requested entry point each time the panel opens,
      // including first mount with v-if + visible=true. Vue does not fire
      // the visible watcher for that initial prop value.
      const requestedTab = this.visibleTabs.find(tab => tab.key === this.initialTab);
      this.showCategoriesOnMobile = !requestedTab;
      this.activeTab = requestedTab?.key || '';
      if (this.initialSubTab && this.currentTab.key === 'yeaft') {
        this.yeaftSubTab = this.yeaftSubTabs.some(st => st.key === this.initialSubTab)
          ? this.initialSubTab
          : 'search';
      }
    },

    async loadData() {
      this.message = '';
      this._consumeSsoQueryFlags();
      try {
        const headers = this.getHeaders();
        const [profileRes, secretRes] = await Promise.all([
          fetch('/api/user/profile', { headers }),
          fetch('/api/user/agent-secret', { headers })
        ]);
        if (profileRes.ok) {
          this.profile = await profileRes.json();
        } else {
          const data = await profileRes.json().catch(() => ({}));
          this.showMessage(data.error || this.$t('settings.account.profileLoadFailed'), true);
        }
        if (secretRes.ok) {
          const data = await secretRes.json();
          this.applyAgentSecretResponse(data);
        }
        // Load linked SSO identities (best-effort).
        try { await this.authStore.loadIdentities(); } catch {}
      } catch (e) {
        console.error('Failed to load settings data:', e);
      }
    },

    _consumeSsoQueryFlags() {
      // Hash format from server callback: #/settings?ssoBound=github
      // or #/settings?ssoError=conflict&provider=github
      const hash = window.location.hash || '';
      const idx = hash.indexOf('?');
      if (idx < 0) return;
      const params = new URLSearchParams(hash.slice(idx + 1));
      const bound = params.get('ssoBound');
      const err = params.get('ssoError');
      const provider = params.get('provider');
      if (bound) {
        this.ssoBoundMessage = this.$t('settings.account.ssoBoundMsg', { provider: bound });
        this.activeTab = 'account';
        this.showCategoriesOnMobile = false;
      }
      if (err === 'conflict') {
        this.ssoConflictMessage = this.$t('settings.account.ssoConflictMsg', { provider: provider || '' });
        this.activeTab = 'account';
        this.showCategoriesOnMobile = false;
      }
      if (bound || err) {
        try { history.replaceState(null, '', window.location.pathname + window.location.search); } catch {}
      }
    },

    bindSso(provider) {
      this.ssoBoundMessage = '';
      this.ssoConflictMessage = '';
      // Alipay on mobile: needs the alipays:// deep-link to actually pull
      // up the Alipay app. In-Alipay-browser: plain redirect works.
      if (provider === 'alipay' && isInAlipay()) {
        this.authStore.bindSso(provider);
        return;
      }
      if (provider === 'alipay' && isMobile()) {
        this.authStore.loginWithAlipayMobile({ intent: 'bind' });
        return;
      }
      if (provider === 'wechat' && (isMobile() || isInWeChat())) {
        this.ssoConflictMessage = this.$t('login.wechat.mobileUnsupported');
        return;
      }
      // QR providers (alipay, wechat) get the same in-page scan flow that
      // login uses. Everything else goes through the OAuth redirect.
      if (provider === 'alipay' || provider === 'wechat') {
        this.startQrBind(provider);
      } else {
        this.authStore.bindSso(provider);
      }
    },

    async startQrBind(provider) {
      this.qrDataUrl = '';
      const ok = await this.authStore.startSsoQr(provider, { intent: 'bind' });
      if (!ok) {
        this.ssoConflictMessage = this.authStore.error || this.$t('settings.account.bindFailed');
        return;
      }
      this.renderQrCode();
    },

    cancelQrBind() {
      this.authStore.cancelSsoQr();
      this.qrDataUrl = '';
    },

    relaunchAlipayMobile() {
      const panel = this.authStore.qrPanel;
      if (!panel || !panel.authorizeUrl) return;
      const deepLink = `alipays://platformapi/startapp?appId=20000067&url=${encodeURIComponent(panel.authorizeUrl)}`;
      window.location.href = deepLink;
    },

    renderQrCode() {
      const panel = this.authStore.qrPanel;
      if (!panel || !panel.authorizeUrl) return;
      if (typeof qrcode !== 'function') {
        console.error('[SettingsPanel] qrcode library not loaded');
        return;
      }
      try {
        const qr = qrcode(0, 'M');
        qr.addData(panel.authorizeUrl, 'Byte');
        qr.make();
        this.qrDataUrl = qr.createDataURL(6, 4);
      } catch (err) {
        console.error('[SettingsPanel] QR render failed:', err);
      }
    },

    async unbindSso(provider) {
      this.ssoBoundMessage = '';
      this.ssoConflictMessage = '';
      const ok = await this.authStore.unbindIdentity(provider);
      if (!ok) {
        this.ssoConflictMessage = this.authStore.identitiesError || this.$t('settings.account.unbindFailed');
      }
    },

    canUnbind(provider) {
      const linked = this.authStore.linkedIdentities || [];
      const isLinked = linked.some(i => i.provider === provider);
      if (!isLinked) return false;
      // Can unbind unless it's the only login method.
      if (this.authStore.hasPassword) return true;
      return linked.length > 1;
    },

    async loadInvitations() {
      try {
        const res = await fetch('/api/invitations', { headers: this.getHeaders() });
        if (res.ok) {
          const data = await res.json();
          this.invitations = data.invitations.map(inv => ({
            ...inv,
            code: inv.id,
            expiresAt: inv.expires_at,
            usedByUsername: inv.used_by_username || null
          }));
        }
      } catch (e) {
        console.error('Failed to load invitations:', e);
      }
    },

    getHeaders() {
      const h = { 'Content-Type': 'application/json' };
      const token = this.authStore.getActiveToken?.() || this.authStore.token;
      if (token) {
        h['Authorization'] = `Bearer ${token}`;
      }
      return h;
    },

    applyAgentSecretResponse(data) {
      const secret = data?.agentSecret || data?.agent_secret || null;
      this.agentSecret = secret && String(secret).trim() ? String(secret) : null;
    },

    async copySecret() {
      if (this.agentSecret) {
        await this.copyText(this.agentSecret);
      }
    },

    async copyText(text) {
      try {
        await navigator.clipboard.writeText(text);
        this.showMessage(this.$t('settings.msg.copiedClipboard'));
      } catch {
        this.showMessage(this.$t('settings.msg.copyFailed'), true);
      }
    },

    async resetSecret() {
      if (this.agentSecret && !this.resetConfirm) {
        this.resetConfirm = true;
        return;
      }
      this.resettingSecret = true;
      try {
        const res = await fetch('/api/user/agent-secret/reset', {
          method: 'POST',
          headers: this.getHeaders()
        });
        if (res.ok) {
          const data = await res.json();
          this.applyAgentSecretResponse(data);
          this.showSecret = true;
          this.showMessage(this.$t('settings.msg.keyReset'));
        } else {
          const data = await res.json();
          this.showMessage(data.error || this.$t('settings.msg.resetFailed'), true);
        }
      } catch (e) {
        this.showMessage(this.$t('settings.msg.resetFailed') + ': ' + e.message, true);
      } finally {
        this.resettingSecret = false;
        this.resetConfirm = false;
      }
    },

    async changePassword() {
      const isFirstSet = this.profile && this.profile.hasPassword === false;
      if (!isFirstSet && !this.currentPassword) {
        this.showMessage(this.$t('settings.security.enterCurrentPwd'), true);
        return;
      }
      if (!this.newPassword || this.newPassword.length < 6) {
        this.showMessage(this.$t('settings.security.newPwdMin'), true);
        return;
      }
      if (this.newPassword !== this.confirmPassword) {
        this.showMessage(this.$t('settings.security.pwdMismatch'), true);
        return;
      }
      this.changingPassword = true;
      try {
        const body = { newPassword: this.newPassword };
        if (!isFirstSet) body.currentPassword = this.currentPassword;
        const res = await fetch('/api/user/profile', {
          method: 'PUT',
          headers: this.getHeaders(),
          body: JSON.stringify(body)
        });
        const data = await res.json();
        if (res.ok && data.success) {
          this.showMessage(isFirstSet ? this.$t('settings.security.pwdSet') : this.$t('settings.security.pwdChanged'));
          this.currentPassword = '';
          this.newPassword = '';
          this.confirmPassword = '';
          // Refresh profile so the form mode flips from "set" to "change".
          try {
            const p = await fetch('/api/user/profile', { headers: this.getHeaders() });
            if (p.ok) this.profile = await p.json();
          } catch {}
        } else {
          this.showMessage(data.error || this.$t('settings.msg.changeFailed'), true);
        }
      } catch (e) {
        this.showMessage(this.$t('settings.msg.changeFailed') + ': ' + e.message, true);
      } finally {
        this.changingPassword = false;
      }
    },

    cancelDeleteAccount() {
      this.deleteConfirm = false;
      this.deletePassword = '';
      this.deleteConfirmText = '';
    },

    async deleteAccount() {
      // First click arms the form; second click submits.
      if (!this.deleteConfirm) {
        this.deleteConfirm = true;
        return;
      }
      const hasPwd = this.profile && this.profile.hasPassword !== false;
      if (hasPwd && !this.deletePassword) {
        this.showMessage(this.$t('settings.security.enterCurrentPwd'), true);
        return;
      }
      if (!hasPwd && this.deleteConfirmText !== 'DELETE') {
        this.showMessage(this.$t('settings.security.deleteConfirmRequired'), true);
        return;
      }
      this.deletingAccount = true;
      try {
        const r = await this.authStore.deleteAccount(
          hasPwd ? { currentPassword: this.deletePassword } : { confirm: 'DELETE' }
        );
        if (!r.success) {
          this.showMessage(r.error || this.$t('settings.security.deleteFailed'), true);
          return;
        }
        // Account is gone — bounce to a clean login page.
        window.location.reload();
      } finally {
        this.deletingAccount = false;
      }
    },

    async createInvitation() {
      this.creatingInvite = true;
      try {
        const res = await fetch('/api/invitations', {
          method: 'POST',
          headers: this.getHeaders(),
          body: JSON.stringify({ role: this.inviteRole })
        });
        if (res.ok) {
          await this.loadInvitations();
          this.showMessage(this.$t('settings.msg.inviteCreated'));
        } else {
          const data = await res.json();
          this.showMessage(data.error || this.$t('settings.msg.createFailed'), true);
        }
      } catch (e) {
        this.showMessage(this.$t('settings.msg.createFailed') + ': ' + e.message, true);
      } finally {
        this.creatingInvite = false;
      }
    },

    async copyInviteCode(code) {
      try {
        await navigator.clipboard.writeText(code);
        this.showMessage(this.$t('settings.msg.inviteCopied'));
      } catch {
        this.showMessage(this.$t('settings.msg.copyFailed'), true);
      }
    },

    async deleteInvitation(code) {
      try {
        const res = await fetch(`/api/invitations/${code}`, {
          method: 'DELETE',
          headers: this.getHeaders()
        });
        if (res.ok) {
          await this.loadInvitations();
          this.showMessage(this.$t('settings.msg.inviteDeleted'));
        } else {
          const data = await res.json();
          this.showMessage(data.error || this.$t('settings.msg.deleteFailed'), true);
        }
      } catch (e) {
        this.showMessage(this.$t('settings.msg.deleteFailed') + ': ' + e.message, true);
      }
    },

    inviteStatusClass(inv) {
      if (inv.used_by) return 'used';
      if (inv.expiresAt < Date.now()) return 'expired';
      return '';
    },

    inviteStatusText(inv) {
      if (inv.used_by) return this.$t('settings.invite.used');
      if (inv.expiresAt < Date.now()) return this.$t('settings.invite.expired');
      return this.$t('settings.invite.available');
    },

    formatTime(ts) {
      return new Date(ts).toLocaleString();
    },

    async doLogout() {
      await this.authStore.logout();
      window.location.reload();
    },

    showMessage(msg, error = false) {
      this.message = msg;
      this.isError = error;
      setTimeout(() => { this.message = ''; }, 3000);
    },


    onLlmMessage(msg, isError) {
      this.showMessage(msg, isError);
    }
  }
};
