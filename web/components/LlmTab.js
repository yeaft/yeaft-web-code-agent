import { SESSION_SCENE_IDS } from './SessionSceneSelect.js';
import { PROTOCOL_PRESET_MODELS } from '../utils/protocolPresets.js';
import { GEMINI_BASE_URL } from '../utils/geminiEndpoint.js';
import ProviderPresetPicker from './ProviderPresetPicker.js';

// Preserve non-secret request policies that have no controls in this form.
// Managed providers must still use an explicit whitelist rather than copying
// the whole runtime provider (which may contain resolved credentials).
function cloneRequestPolicy(provider) {
  const policy = {};
  if (Number.isFinite(provider.streamIdleTimeoutMs) && provider.streamIdleTimeoutMs >= 0) {
    policy.streamIdleTimeoutMs = provider.streamIdleTimeoutMs;
  }
  if (provider.capabilities && typeof provider.capabilities === 'object' && !Array.isArray(provider.capabilities)) {
    policy.capabilities = { ...provider.capabilities };
  }
  if (typeof provider.supportsEffort === 'boolean') policy.supportsEffort = provider.supportsEffort;
  if (['anthropic', 'anthropic-adaptive', 'openai-reasoning', 'gemini', 'none'].includes(provider.thinkingProtocol)) {
    policy.thinkingProtocol = provider.thinkingProtocol;
  }
  if (Array.isArray(provider.effortOptions)) policy.effortOptions = [...provider.effortOptions];
  if (Number.isFinite(provider.maxBudgetTokens) && provider.maxBudgetTokens > 0) policy.maxBudgetTokens = provider.maxBudgetTokens;
  return policy;
}

export default {
  name: 'LlmTab',
  components: { ProviderPresetPicker },
  props: {
    // Agent management can target an Agent other than the current conversation.
    // Existing callers may omit this and retain the current-Agent behavior.
    agentId: { type: String, default: null },
    context: { type: String, default: 'chat' },
  },
  emits: ['message', 'saved'],
  template: `
    <div class="llm-tab" @keydown.esc="onEscape">
      <!-- No agent selected -->
      <div v-if="!effectiveAgentId" class="sp-desc">
        {{ $t('settings.llm.noAgent') }}
      </div>

      <!-- Agent offline -->
      <div v-else-if="!agentOnline" class="sp-desc">
        {{ $t('settings.llm.agentOffline') }}
      </div>

      <!-- Loading -->
      <div v-else-if="loading" class="sp-desc">
        {{ $t('settings.llm.loading') }}
      </div>

      <!-- Error -->
      <div v-else-if="loadError" class="sp-desc sp-error-text">
        {{ $t('settings.llm.loadError') }}: {{ loadError }}
      </div>

      <!-- Config loaded -->
      <div v-else class="llm-config-surface">
        <div class="llm-form-scroll">
        <section class="llm-hero">
          <div class="llm-hero-copy">
            <p class="llm-kicker">{{ $t('settings.llm.configureMenu') }}</p>
            <h2>{{ currentConfig?.needsSetup ? $t('settings.llm.setupTitle') : $t('settings.llm.configureAgent') }}</h2>
          </div>
          <button v-if="context === 'yeaft'" class="sp-btn sp-btn-primary llm-hero-action" @click="useGitHubCopilotPreset" :disabled="discoveringModels">
            {{ discoveringModels ? $t('settings.llm.refreshingModels') : $t('settings.llm.useGitHubCopilot') }}
          </button>
        </section>

        <div v-if="modelDiscoveryWarning || modelDiscoveryError || saveRefreshWarning" class="llm-inline-status" :class="modelDiscoveryError ? 'is-error' : 'is-warning'">
          {{ modelDiscoveryError || modelDiscoveryWarning || saveRefreshWarning }}
        </div>

        <!-- Providers Section -->
        <div class="sp-group llm-section">
          <div class="llm-section-header">
            <div>
              <div class="sp-group-title">{{ $t('settings.llm.providersTitle') }}</div>
            </div>
          </div>
          <!-- Provider cards -->
          <div class="llm-provider-card" v-for="(provider, idx) in editableProviders" :key="idx">
            <div class="llm-provider-header">
              <span class="llm-provider-index">{{ $t('settings.llm.agentBadge') }} #{{ idx + 1 }}</span>
              <button class="sp-icon-btn llm-remove-btn" @click="removeProvider(idx)" :title="$t('settings.llm.removeProvider')">
                <svg viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/></svg>
              </button>
            </div>

            <div class="llm-field-row">
              <div class="llm-field">
                <label class="llm-field-label">{{ $t('settings.llm.providerName') }}</label>
                <input type="text" class="sp-input" v-model="provider.name"
                  :placeholder="$t('settings.llm.providerNamePlaceholder')" @input="markDirty" />
              </div>
              <div v-if="!isManagedProvider(provider)" class="llm-field">
                <label class="llm-field-label">{{ $t('settings.llm.protocol') }}</label>
                <div class="sp-custom-select" :class="{ open: openDropdown === 'protocol-' + idx }" v-click-outside="() => closeDropdown('protocol-' + idx)">
                  <button class="sp-custom-select-trigger" @click="toggleDropdown('protocol-' + idx)">
                    <span>{{ protocolLabel(provider.protocol) }}</span>
                    <svg class="sp-custom-select-chevron" viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M7 10l5 5 5-5z"/></svg>
                  </button>
                  <div class="sp-custom-select-menu" v-show="openDropdown === 'protocol-' + idx">
                    <div class="sp-custom-select-option" :class="{ active: provider.protocol === 'openai-chat-completions' }"
                      @click="setProtocol(idx, 'openai-chat-completions'); closeDropdown('protocol-' + idx)">
                      {{ $t('settings.llm.protocolChatCompletions') }}
                      <svg v-if="provider.protocol === 'openai-chat-completions'" class="sp-custom-select-check" viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>
                    </div>
                    <div class="sp-custom-select-option" :class="{ active: provider.protocol === 'openai-responses' }"
                      @click="setProtocol(idx, 'openai-responses'); closeDropdown('protocol-' + idx)">
                      {{ $t('settings.llm.protocolOpenAIResponses') }}
                      <svg v-if="provider.protocol === 'openai-responses'" class="sp-custom-select-check" viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>
                    </div>
                    <div class="sp-custom-select-option" :class="{ active: provider.protocol === 'gemini' }"
                      @click="setProtocol(idx, 'gemini'); closeDropdown('protocol-' + idx)">
                      {{ $t('settings.llm.protocolGemini') }}
                      <svg v-if="provider.protocol === 'gemini'" class="sp-custom-select-check" viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>
                    </div>
                    <div class="sp-custom-select-option" :class="{ active: provider.protocol === 'anthropic' }"
                      @click="setProtocol(idx, 'anthropic'); closeDropdown('protocol-' + idx)">
                      {{ $t('settings.llm.protocolAnthropic') }}
                      <svg v-if="provider.protocol === 'anthropic'" class="sp-custom-select-check" viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>
                    </div>
                    <div class="sp-custom-select-option" :class="{ active: !provider.protocol }"
                      @click="setProtocol(idx, ''); closeDropdown('protocol-' + idx)">
                      {{ $t('settings.llm.protocolAuto') }}
                      <svg v-if="!provider.protocol" class="sp-custom-select-check" viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>
                    </div>
                  </div>
                </div>
              </div>
            </div>

            <div v-if="isManagedProvider(provider)" class="llm-managed-provider-note">
              <strong>{{ $t('settings.llm.managedCopilotTitle') }}</strong>
            </div>

            <div v-if="!isManagedProvider(provider)" class="llm-field">
              <label class="llm-field-label">{{ $t('settings.llm.baseUrl') }}</label>
              <input type="text" class="sp-input" v-model="provider.baseUrl"
                :aria-label="$t('settings.llm.baseUrl')" :placeholder="$t('settings.llm.baseUrlPlaceholder')" @input="markDirty" />
              <template v-if="provider.protocol === 'openai-responses' || (!provider.protocol && isSocketUrl(provider.baseUrl))">
                <small class="llm-field-hint">{{ $t('settings.llm.wsHint') }}</small>
                <template v-if="isSocketUrl(provider.baseUrl)">
                  <button type="button" class="sp-btn" :disabled="discoveringModels || !provider.apiKey || !agentOnline" @click="checkSocket(idx)">
                    {{ $t(socketCheck?.provider === provider && socketCheck.pending ? 'settings.llm.wsChecking' : 'settings.llm.wsCheck') }}
                  </button>
                  <small role="status" class="llm-field-hint" :class="{ 'sp-error-text': socketCheck?.error }">{{ socketCheck?.provider === provider ? socketCheck.message : '' }}</small>
                </template>
              </template>
            </div>

            <div v-if="!isManagedProvider(provider)" class="llm-field">
              <label class="llm-field-label">{{ $t('settings.llm.apiKey') }}</label>
              <div class="llm-secret-input">
                <input :type="showApiKey[idx] ? 'text' : 'password'" class="sp-input" v-model="provider.apiKey"
                  :placeholder="$t('settings.llm.apiKeyPlaceholder')" @input="markDirty" />
                <button class="sp-icon-btn llm-eye-btn" @click="toggleApiKeyVisibility(idx)">
                  <svg v-if="showApiKey[idx]" viewBox="0 0 24 24" width="15" height="15"><path fill="currentColor" d="M12 4.5C7 4.5 2.73 7.61 1 12c1.73 4.39 6 7.5 11 7.5s9.27-3.11 11-7.5c-1.73-4.39-6-7.5-11-7.5zM12 17c-2.76 0-5-2.24-5-5s2.24-5 5-5 5 2.24 5 5-2.24 5-5 5zm0-8c-1.66 0-3 1.34-3 3s1.34 3 3 3 3-1.34 3-3-1.34-3-3-3z"/></svg>
                  <svg v-else viewBox="0 0 24 24" width="15" height="15"><path fill="currentColor" d="M12 7c2.76 0 5 2.24 5 5 0 .65-.13 1.26-.36 1.83l2.92 2.92c1.51-1.26 2.7-2.89 3.43-4.75-1.73-4.39-6-7.5-11-7.5-1.4 0-2.74.25-3.98.7l2.16 2.16C10.74 7.13 11.35 7 12 7zM2 4.27l2.28 2.28.46.46C3.08 8.3 1.78 10.02 1 12c1.73 4.39 6 7.5 11 7.5 1.55 0 3.03-.3 4.38-.84l.42.42L19.73 22 21 20.73 3.27 3 2 4.27zM7.53 9.8l1.55 1.55c-.05.21-.08.43-.08.65 0 1.66 1.34 3 3 3 .22 0 .44-.03.65-.08l1.55 1.55c-.67.33-1.41.53-2.2.53-2.76 0-5-2.24-5-5 0-.79.2-1.53.53-2.2zm4.31-.78l3.15 3.15.02-.16c0-1.66-1.34-3-3-3l-.17.01z"/></svg>
                </button>
              </div>
            </div>

            <div v-if="provider.protocol === 'gemini'" class="llm-field">
              <p class="llm-models-hint">{{ $t('settings.llm.geminiVersionHint') }}</p>
              <button class="sp-btn" :disabled="discoveringModels || !provider.apiKey || !agentOnline" @click="refreshGeminiModels(idx)">
                {{ discoveringModels ? $t('settings.llm.refreshingModels') : $t('settings.llm.testAndDiscover') }}
              </button>
            </div>
            <div v-if="!isManagedProvider(provider)" class="llm-field">
              <label class="llm-field-label">{{ $t('settings.llm.models') }}</label>
              <p class="llm-models-hint">{{ $t('settings.llm.modelsHint') }}</p>
              <textarea class="sp-input llm-models-textarea" v-model="providerModelsText[idx]"
                :placeholder="$t('settings.llm.modelsPlaceholder')"
                @input="onModelsTextChange(idx, $event)" rows="3"></textarea>
            </div>
          </div>

          <!-- Add provider button -->
          <div class="llm-add-row">
            <button class="sp-btn llm-add-btn" @click="addProvider">
              {{ $t('settings.llm.addProvider') }}
            </button>
            <button v-if="context === 'yeaft'" ref="presetLauncher" class="sp-btn llm-add-btn" @click="showPresetPicker = true">
              {{ $t('settings.llm.addFromPreset') }}
            </button>
          </div>
        </div>

        <!-- Model Selection Section -->
        <div class="sp-group llm-section llm-model-section">
          <div class="sp-group-title">{{ $t('settings.llm.modelSelectionTitle') }}</div>

          <div v-if="allModelRefs.length === 0" class="sp-desc">
            {{ $t('settings.llm.noModels') }}
          </div>

          <div v-else>
            <div class="llm-model-select-row">
              <div class="llm-model-select-field">
                <label class="llm-field-label">{{ $t('settings.llm.primaryModel') }}</label>
                <div class="sp-custom-select" :class="{ open: openDropdown === 'primaryModel' }" v-click-outside="() => closeDropdown('primaryModel')">
                  <button class="sp-custom-select-trigger" @click="toggleDropdown('primaryModel')">
                    <span>{{ localPrimaryModel || $t('settings.llm.selectModel') }}</span>
                    <svg class="sp-custom-select-chevron" viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M7 10l5 5 5-5z"/></svg>
                  </button>
                  <div class="sp-custom-select-menu llm-model-menu" v-show="openDropdown === 'primaryModel'">
                    <div class="sp-custom-select-option"
                      v-for="ref in allModelRefs" :key="'primary-' + ref"
                      :class="{ active: localPrimaryModel === ref }"
                      @click="localPrimaryModel = ref; closeDropdown('primaryModel'); markDirty()">
                      {{ ref }}
                      <svg v-if="localPrimaryModel === ref" class="sp-custom-select-check" viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>
                    </div>
                  </div>
                </div>
              </div>

              <div class="llm-model-select-field">
                <label class="llm-field-label">{{ $t('settings.llm.decisionModel') }}</label>
                <div class="sp-custom-select" :class="{ open: openDropdown === 'decisionModel' }" v-click-outside="() => closeDropdown('decisionModel')">
                  <button class="sp-custom-select-trigger" @click="toggleDropdown('decisionModel')">
                    <span>{{ localDecisionModel || $t('settings.llm.decisionModelAuto') }}</span>
                    <svg class="sp-custom-select-chevron" viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M7 10l5 5 5-5z"/></svg>
                  </button>
                  <div class="sp-custom-select-menu llm-model-menu" v-show="openDropdown === 'decisionModel'">
                    <div class="sp-custom-select-option"
                      :class="{ active: !localDecisionModel }"
                      @click="localDecisionModel = null; closeDropdown('decisionModel'); markDirty()">
                      {{ $t('settings.llm.decisionModelAuto') }}
                      <svg v-if="!localDecisionModel" class="sp-custom-select-check" viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>
                    </div>
                    <div class="sp-custom-select-option"
                      v-for="ref in allModelRefs" :key="'decision-' + ref"
                      :class="{ active: localDecisionModel === ref }"
                      @click="localDecisionModel = ref; closeDropdown('decisionModel'); markDirty()">
                      {{ ref }}
                      <svg v-if="localDecisionModel === ref" class="sp-custom-select-check" viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>
                    </div>
                  </div>
                </div>
                <p class="llm-models-hint">{{ $t('settings.llm.decisionModelHint') }}</p>
              </div>

              <label class="llm-model-select-field">
                <span class="llm-field-label" :id="fastModelHintId + '-label'">{{ $t('settings.llm.fastModel') }}</span>
                <select class="sp-input llm-route-select" v-model="selectedFastModel" @change="markDirty"
                  :aria-labelledby="fastModelHintId + '-label'" :aria-describedby="fastModelHintId">
                  <option value="">{{ $t('settings.llm.fastModelAuto') }}</option>
                  <option v-if="selectedFastModel && !allModelRefs.includes(selectedFastModel)" :value="selectedFastModel" disabled>
                    {{ $t('settings.llm.modelUnavailable', { model: selectedFastModel }) }}
                  </option>
                  <option v-for="ref in uniqueModelRefs" :key="ref" :value="ref">{{ ref }}</option>
                </select>
                <span class="llm-models-hint" :id="fastModelHintId">{{ $t('settings.llm.fastModelHint') }}</span>
              </label>
            </div>
          </div>
        </div>

        <div v-if="context === 'yeaft' && sceneModelConfigSupported && (allModelRefs.length || Object.keys(localSubAgentSceneModels).length)" class="sp-group llm-section">
          <div class="sp-group-title">{{ $t('settings.llm.subAgentSceneModels') }}</div>
          <p class="sp-desc">{{ $t('settings.llm.subAgentSceneModelsHint') }}</p>
          <div class="llm-model-select-row">
            <label v-for="scene in sceneIds" :key="scene" class="llm-model-select-field">
              <span class="llm-field-label">{{ $t('yeaft.session.scene.' + scene) }}</span>
              <select class="sp-input llm-route-select" :value="localSubAgentSceneModels[scene] || ''"
                @change="setSubAgentSceneModel(scene, $event.target.value)">
                <option value="">{{ $t('settings.llm.subAgentSceneModelAuto') }}</option>
                <option v-if="localSubAgentSceneModels[scene] && !sceneModelRefs.includes(localSubAgentSceneModels[scene])"
                  :value="localSubAgentSceneModels[scene]" disabled>
                  {{ $t('settings.llm.modelUnavailable', { model: localSubAgentSceneModels[scene] }) }}
                </option>
                <option v-for="ref in sceneModelRefs" :key="ref" :value="ref">{{ ref }}</option>
              </select>
            </label>
          </div>
        </div>

        <div v-if="context === 'yeaft' && subAgentEffortSettings?.personas.length" class="sp-group llm-section">
          <div class="sp-group-title">{{ $t('settings.llm.subAgentPersonaEfforts') }}</div>
          <p class="sp-desc">{{ $t('settings.llm.subAgentPersonaEffortsHint') }}</p>
          <div class="llm-model-select-row">
            <label v-for="persona in subAgentEffortSettings.personas" :key="persona.id" class="llm-model-select-field">
              <span class="llm-field-label">{{ $t('settings.llm.subAgentPersona.' + persona.id) }}</span>
              <select class="sp-input llm-route-select" :value="localSubAgentPersonaEfforts[persona.id] || ''"
                @change="setSubAgentPersonaEffort(persona.id, $event.target.value)">
                <option value="">{{ persona.defaultEffort
                  ? $t('settings.llm.subAgentEffortAutoTarget', { effort: $t('yeaft.modelMenu.effort.' + persona.defaultEffort) })
                  : $t('settings.llm.subAgentEffortAuto') }}</option>
                <option v-for="effort in subAgentEffortSettings.levels" :key="effort" :value="effort">
                  {{ $t('yeaft.modelMenu.effort.' + effort) }}
                </option>
              </select>
            </label>
          </div>
        </div>

        <!-- Debug traces: per-agent opt-in. Off by default; when enabled the
             agent collects per-turn debug traces so the turn debug action can
             show the full request/loop/tool timeline. -->
        <div class="sp-group llm-section">
          <div class="llm-section-header">
            <div>
              <div class="sp-group-title">{{ $t('settings.llm.debugTitle') }}</div>
              <p class="sp-desc">{{ $t('settings.llm.debugDesc') }}</p>
            </div>
          </div>
          <label class="llm-toggle-row">
            <input type="checkbox" v-model="localDebug" @change="markDirty" />
            <span class="llm-toggle-label">{{ $t('settings.llm.enableDebug') }}</span>
          </label>
        </div>

        </div>

        <provider-preset-picker v-if="showPresetPicker" @close="closePresetPicker" @pick="onPresetPick" />

        <!-- Save button -->
        <div class="llm-save-row">
          <span v-if="isDirty" class="llm-dirty-hint">{{ $t('settings.llm.unsavedChanges') }}</span>
          <button class="sp-btn" :class="{ 'sp-btn-primary': isDirty }" @click="saveConfig" :disabled="saving || !isDirty">
            {{ saving ? $t('settings.llm.saving') : $t('settings.llm.save') }}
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
  setup() {
    return { sceneIds: SESSION_SCENE_IDS, fastModelHintId: `llm-fast-model-hint-${Vue.useId()}` };
  },
  data() {
    return {
      loading: false,
      loadError: null,
      localProviders: [],
      providerModelsText: [],
      localPrimaryModel: null,
      localFastModel: null,
      fastModelTarget: null,
      fastModelFallbackOwner: null,
      localSubAgentSceneModels: {},
      sceneModelConfigSupported: false,
      localSubAgentPersonaEfforts: {},
      subAgentEffortSettings: null,
      localDecisionModel: null,
      localDebug: false,
      isDirty: false,
      draftRevision: 0,
      saving: false,
      openDropdown: null,
      showApiKey: {},
      showPresetPicker: false,
      discoveringModels: false,
      socketCheck: null,
      modelDiscoveryWarning: null,
      modelDiscoveryError: null,
      saveRefreshWarning: null,
    };
  },
  computed: {
    chatStore() {
      return Pinia.useChatStore();
    },
    effectiveAgentId() {
      return this.agentId || this.chatStore.currentAgent;
    },
    agentOnline() {
      const agentId = this.effectiveAgentId;
      if (!agentId) return false;
      // Yeaft context: the "agent" is the embedded yeaft runtime, which is
      // always online when an agentId exists (no separate agent record).
      if (this.context === 'yeaft') return true;
      const agent = this.chatStore.agents.find(a => a.id === agentId);
      return agent ? agent.online : false;
    },
    currentConfig() {
      const agentId = this.effectiveAgentId;
      if (!agentId) return null;
      return this.chatStore.llmConfig[agentId] || null;
    },
    editableProviders() {
      return this.localProviders;
    },
    allModelRefs() {
      return this.modelRefsFor(this.localProviders);
    },
    selectedFastModel: {
      get() {
        if (!this.fastModelTarget) return this.fastModelForSave(this.localProviders) || '';
        return this.allModelRefs.includes(this.fastModelTarget) ? this.fastModelTarget : '';
      },
      set(ref) {
        this.localFastModel = ref || null;
        this.fastModelTarget = ref || null;
        this.fastModelFallbackOwner = null;
      },
    },
    uniqueModelRefs() {
      return [...new Set(this.allModelRefs)];
    },
    sceneModelRefs() {
      const counts = new Map();
      for (const ref of this.allModelRefs) counts.set(ref, (counts.get(ref) || 0) + 1);
      return [...counts.keys()].filter(ref => counts.get(ref) === 1);
    },
  },
  watch: {
    effectiveAgentId: {
      handler(agentId, previousAgentId) {
        if (agentId !== previousAgentId) {
          this.cancelPendingDiscovery();
          this.cancelPendingSave();
          if (this._loadTimeout) {
            clearTimeout(this._loadTimeout);
            this._loadTimeout = null;
          }
          this.loading = false;
          this.loadError = null;
          this.localProviders = [];
          this.providerModelsText = [];
          this.localPrimaryModel = null;
          this.localFastModel = null;
          this.fastModelTarget = null;
          this.fastModelFallbackOwner = null;
          this.localSubAgentSceneModels = {};
          this.sceneModelConfigSupported = false;
          this.localSubAgentPersonaEfforts = {};
          this.subAgentEffortSettings = null;
          this.localDecisionModel = null;
          this.localDebug = false;
          this.isDirty = false;
          this.draftRevision = 0;
          this.modelDiscoveryWarning = null;
          this.modelDiscoveryError = null;
          this.saveRefreshWarning = null;
        }
        if (agentId) this.requestConfig();
      },
      immediate: true
    },
    agentOnline(online) {
      if (!online) this.cancelPendingDiscovery();
      // Auto-retry when agent comes online (and we haven't loaded yet)
      if (online && !this.currentConfig && this.effectiveAgentId) {
        this.requestConfig();
      }
    },
    currentConfig: {
      handler(config) {
        if (config && config.loaded) {
          this.receiveConfig(config);
        }
      },
      deep: true
    },
  },
  methods: {
    async copyText(text) {
      try {
        await navigator.clipboard.writeText(text);
        this.$emit('message', this.$t('settings.msg.copiedClipboard'), false);
      } catch {
        this.$emit('message', this.$t('settings.msg.copyFailed'), true);
      }
    },

    isSocketUrl(url) {
      return /^wss?:/i.test((url || '').trim());
    },

    async checkSocket(idx) {
      const agentId = this.effectiveAgentId;
      const provider = this.editableProviders[idx];
      if (!agentId || !this.agentOnline || !provider?.apiKey || !this.isSocketUrl(provider.baseUrl)) return;
      this.cancelPendingDiscovery();
      this.discoveringModels = true;
      const requestId = `llm-discovery-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      this._pendingDiscovery = { agentId, requestId };
      this.socketCheck = { provider, pending: true };
      this.chatStore.sendWsMessage({ type: 'discover_llm_models', agentId, requestId,
        providerType: 'responses-websocket', baseUrl: provider.baseUrl.trim(), apiKey: provider.apiKey });
      const result = await this.waitForModelDiscovery(agentId, requestId);
      if (this._pendingDiscovery?.requestId !== requestId) return;
      this._pendingDiscovery = null;
      this.discoveringModels = false;
      if (this.socketCheck?.provider !== provider || this.editableProviders[idx] !== provider) return;
      const ok = result.source === 'websocket-upgrade' && !result.error;
      this.socketCheck = { provider, error: !ok, message: ok ? this.$t('settings.llm.wsSuccess')
        : this.$t('settings.llm.wsFailure') + (result.error ? ' ' + result.error : '') };
    },

    async refreshGeminiModels(idx) {
      const agentId = this.effectiveAgentId;
      const provider = this.editableProviders[idx];
      if (!agentId || !this.agentOnline || !provider?.apiKey) return;
      this.cancelPendingDiscovery();
      this.discoveringModels = true;
      this.modelDiscoveryError = null;
      this.modelDiscoveryWarning = null;
      const baseUrl = provider.baseUrl;
      const apiKey = provider.apiKey;
      const requestId = `llm-discovery-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      this._pendingDiscovery = { agentId, requestId };
      this.chatStore.sendWsMessage({ type: 'discover_llm_models', agentId, requestId,
        providerType: 'gemini', baseUrl: provider.baseUrl, apiKey: provider.apiKey });
      const result = await this.waitForModelDiscovery(agentId, requestId);
      if (this._pendingDiscovery?.requestId !== requestId || this.effectiveAgentId !== agentId) return;
      this._pendingDiscovery = null;
      this.discoveringModels = false;
      if (result.error) { this.modelDiscoveryError = result.error; return; }
      // Do not overwrite another provider/draft that replaced this row while awaiting I/O.
      if (this.editableProviders[idx] !== provider || provider.protocol !== 'gemini'
        || provider.baseUrl !== baseUrl || provider.apiKey !== apiKey) return;
      const previous = new Map((provider.models || []).map(model => [this._modelId(model), model]));
      provider.models = (result.providerModels || []).map(model => {
        const saved = previous.get(model.id);
        if (!saved || typeof saved !== 'object') return model;
        // Catalog limits can refresh; existing request policy has no provenance
        // marker, so keep it rather than risk erasing a manual override.
        return {
          ...model,
          ...saved,
          ...(model.contextWindow !== undefined ? { contextWindow: model.contextWindow } : {}),
          ...(model.maxOutput !== undefined ? { maxOutput: model.maxOutput } : {}),
        };
      });
      this.refreshProviderModelsText();
      this.modelDiscoveryWarning = this.$t('settings.llm.testSuccess');
      this.markDirty();
    },

    async useGitHubCopilotPreset() {
      const agentId = this.effectiveAgentId;
      if (!agentId || !this.agentOnline) return;
      this.cancelPendingDiscovery();
      this.discoveringModels = true;
      this.modelDiscoveryWarning = null;
      this.modelDiscoveryError = null;
      const requestId = `llm-discovery-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      this._pendingDiscovery = { agentId, requestId };
      this.chatStore.sendWsMessage({
        type: 'discover_llm_models',
        agentId,
        requestId,
        providerType: 'github-copilot'
      });
      const result = await this.waitForModelDiscovery(agentId, requestId);
      if (this._pendingDiscovery?.agentId !== agentId
        || this._pendingDiscovery?.requestId !== requestId
        || this.effectiveAgentId !== agentId) return;
      this._pendingDiscovery = null;
      this.discoveringModels = false;
      if (result.error) {
        this.modelDiscoveryError = result.error;
        return;
      }
      this.applyDiscoveredProvider(result);
      this.modelDiscoveryWarning = result.warning || null;
    },

    waitForModelDiscovery(agentId, requestId) {
      return new Promise(resolve => {
        const started = Date.now();
        const settle = (result) => {
          if (this._discoveryTimer) clearInterval(this._discoveryTimer);
          this._discoveryTimer = null;
          this._resolvePendingDiscovery = null;
          resolve(result);
        };
        this._resolvePendingDiscovery = settle;
        this._discoveryTimer = setInterval(() => {
          const result = this.chatStore.llmModelDiscovery?.[agentId];
          if (result?.requestId === requestId) {
            settle(result);
            return;
          }
          if (Date.now() - started > 10000) {
            settle({ error: 'Timed out while refreshing provider models.' });
          }
        }, 100);
      });
    },

    cancelPendingDiscovery() {
      this.socketCheck = null;
      const resolvePending = this._resolvePendingDiscovery;
      if (this._discoveryTimer) clearInterval(this._discoveryTimer);
      this._discoveryTimer = null;
      this._resolvePendingDiscovery = null;
      this._pendingDiscovery = null;
      this.discoveringModels = false;
      if (resolvePending) resolvePending({ cancelled: true });
    },

    cancelPendingSave() {
      if (this._saveTimeout) {
        clearTimeout(this._saveTimeout);
        this._saveTimeout = null;
      }
      this._pendingSave = null;
      this.saving = false;
    },

    applyDiscoveredProvider(result) {
      const provider = {
        name: result.provider?.name || 'github-copilot',
        credentialProvider: result.provider?.credentialProvider || 'github-copilot',
        managed: result.provider?.managed || 'github-copilot',
        models: Array.isArray(result.providerModels) && result.providerModels.length
          ? result.providerModels
          : (result.models || []),
      };
      const providers = [...this.localProviders];
      const index = providers.findIndex(p => p?.name === provider.name);
      if (index >= 0) {
        const previous = providers[index];
        Object.assign(provider, cloneRequestPolicy(previous));
        const previousModels = new Map((previous.models || []).map(model => [this._modelId(model), model]));
        provider.models = provider.models.map(model => {
          const policy = cloneRequestPolicy(previousModels.get(this._modelId(model)) || {});
          return Object.keys(policy).length ? { ...(typeof model === 'string' ? { id: model } : model), ...policy } : model;
        });
        providers[index] = provider;
      } else providers.push(provider);
      this.localProviders = providers;
      this.refreshProviderModelsText();
      const modelRefs = new Set(this.parseModelsFromProvider(provider)
        .map(modelId => `${provider.name}/${modelId}`));
      const firstModelRef = modelRefs.values().next().value || null;
      if (firstModelRef && !modelRefs.has(this.localPrimaryModel)) {
        this.localPrimaryModel = firstModelRef;
      }
      if (this.localDecisionModel?.startsWith(`${provider.name}/`)
        && !modelRefs.has(this.localDecisionModel)) {
        this.localDecisionModel = null;
      }
      this.markDirty();
    },

    requestConfig() {
      const agentId = this.effectiveAgentId;
      if (!agentId) return;

      // Check if agent is online before sending request
      if (!this.agentOnline) {
        this.loading = false;
        this.loadError = null;
        return;
      }

      this.loading = true;
      this.loadError = null;
      this.chatStore.sendWsMessage({
        type: 'get_llm_config',
        agentId
      });
      // Timeout: if no response in 5s, show error
      this._loadTimeout = setTimeout(() => {
        if (this.loading) {
          this.loading = false;
          this.loadError = 'Timeout';
        }
      }, 5000);
    },

    receiveConfig(config) {
      const pending = this._pendingSave;
      if (pending && pending.agentId === this.effectiveAgentId && config.requestId === pending.requestId) {
        this.cancelPendingSave();
        if (config.error) {
          this.$emit('message', config.error, true);
          return;
        }
        // A save acknowledges its submitted snapshot, not edits made afterwards.
        // Only that exact, unchanged draft may adopt the normalized response.
        if (this.draftRevision === pending.draftRevision) {
          this.isDirty = false;
          this.loadFromConfig(config);
        }
        this.saveRefreshWarning = config.statusRefreshError
          ? this.$t('settings.llm.savedRefreshWarning', { error: config.statusRefreshError })
          : null;
        this.$emit('message', this.saveRefreshWarning || this.$t('settings.llm.saved'), !!config.statusRefreshError);
        // Hosts may close the editor on 'saved'; keep any newer unsaved draft open.
        if (!this.isDirty) this.$emit('saved', { warning: this.saveRefreshWarning });
        return;
      }
      this.loadFromConfig(config);
    },

    loadFromConfig(config) {
      // Shared config also receives reconnects, quick-send reads and other
      // clients' updates. None of those responses owns this editing draft.
      if (this.isDirty || this.saving) return;
      if (this._loadTimeout) {
        clearTimeout(this._loadTimeout);
        this._loadTimeout = null;
      }
      this.loading = false;
      if (config.error) {
        this.loadError = config.error;
        return;
      }
      this.loadError = null;

      // Deep clone providers to avoid mutating store. Model entries may be
      // bare string ids OR { id, protocol? } objects — preserve whichever
      // shape the agent persisted so per-model protocol metadata from the
      // preset picker survives load → edit → save round trips.
      this.localProviders = (config.agentConfig?.providers || config.providers || []).map(p => this.cloneProvider(p));
      this.refreshProviderModelsText();

      this.localPrimaryModel = config.agentConfig?.primaryModel || config.primaryModel || null;
      this.localFastModel = config.agentConfig?.fastModel || config.fastModel || null;
      this.fastModelTarget = this.resolveFastModelRef(this.localFastModel, this.allModelRefs);
      const normalizedFast = this.normalizeFastModelRef(this.localFastModel);
      const owner = normalizedFast?.includes('/') ? normalizedFast.slice(0, normalizedFast.indexOf('/')) : null;
      // Qualified fallbacks need not be listed (for example, a Chat Completions
      // alias). Remember their owner without guessing whether the model exists.
      this.fastModelFallbackOwner = !this.fastModelTarget && owner && this.localProviders.some(p => p.name === owner)
        ? owner : null;
      const sceneModels = config.agentConfig?.subAgentSceneModels;
      this.sceneModelConfigSupported = !!sceneModels;
      this.localSubAgentSceneModels = { ...sceneModels };
      const effortSettings = config.agentConfig?.subAgentEffortSettings;
      this.subAgentEffortSettings = Array.isArray(effortSettings?.personas) && Array.isArray(effortSettings?.levels)
        ? effortSettings : null;
      this.localSubAgentPersonaEfforts = { ...config.agentConfig?.subAgentPersonaEfforts };
      this.localDecisionModel = config.agentConfig?.decisionModel || config.decisionModel || null;
      this.localDebug = config.agentConfig?.debug === true;
      this.isDirty = false;
      this.showApiKey = {};
    },

    cloneProvider(p) {
      const normalizedProtocol = p.protocol === 'openai' || p.protocol === 'chat-completions'
        ? 'openai-chat-completions'
        : (p.protocol || '');
      return {
        type: p.type || 'api-key',
        scope: 'agent',
        name: p.originalName || p.name || '',
        baseUrl: p.baseUrl || (normalizedProtocol === 'gemini' ? GEMINI_BASE_URL : ''),
        apiKey: p.apiKey || '',
        githubToken: p.githubToken || '',
        protocol: normalizedProtocol,
        credentialProvider: p.credentialProvider || null,
        ...cloneRequestPolicy(p),
        models: Array.isArray(p.models)
          ? p.models.map(m => (m && typeof m === 'object') ? {
            ...m,
            // JSON-only model options stay in the draft even without form controls.
            ...(m.geminiOptions && typeof m.geminiOptions === 'object'
              ? { geminiOptions: JSON.parse(JSON.stringify(m.geminiOptions)) } : {}),
          } : m)
          : []
      };
    },

    refreshProviderModelsText() {
      this.providerModelsText = this.editableProviders.map(p =>
        (p.models || []).map(m => this._modelId(m)).join(', ')
      );
    },

    modelRefsFor(providers) {
      return providers.flatMap(provider => provider.name
        ? this.parseModelsFromProvider(provider).map(id => `${provider.name}/${id}`) : []);
    },

    normalizeFastModelRef(ref) {
      // Older runtime configs strip the removed global namespace before lookup.
      return ref?.startsWith('global:') && ref.includes('/') ? ref.slice(ref.indexOf('/') + 1) : ref;
    },

    resolveFastModelRef(ref, refs) {
      const normalized = this.normalizeFastModelRef(ref);
      if (!normalized) return null;
      return refs.find(candidate => candidate === normalized)
        || refs.find(candidate => candidate.slice(candidate.indexOf('/') + 1) === normalized) || null;
    },

    fastModelForSave(providers) {
      const stored = this.localFastModel;
      if (!stored) return null;
      const refs = this.modelRefsFor(providers);
      const resolved = this.resolveFastModelRef(stored, refs);
      const target = this.fastModelTarget;
      if (target) {
        if (!refs.includes(target)) return null;
        // A catalog edit may shadow a legacy alias. Preserve its original
        // provider without rewriting the alias on ordinary saves.
        return resolved === target ? stored : target;
      }
      const fallbackOwner = this.fastModelFallbackOwner;
      if (fallbackOwner && (!providers.some(p => p.name === fallbackOwner)
        || (resolved && resolved !== this.normalizeFastModelRef(stored)))) return null;
      return stored;
    },

    parseModelsFromProvider(provider) {
      if (this.isManagedProvider(provider) && (!Array.isArray(provider.models) || provider.models.length === 0)) {
        return this.fallbackCopilotModels();
      }
      if (!Array.isArray(provider.models)) return [];
      return provider.models.map(m => this._modelId(m)).filter(m => m);
    },

    // Extract the id string from either a bare string entry or { id, ... }.
    _modelId(entry) {
      if (typeof entry === 'string') return entry;
      if (entry && typeof entry === 'object' && typeof entry.id === 'string') return entry.id;
      return '';
    },

    isManagedProvider(provider) {
      return provider?.managed === 'github-copilot'
        || provider?.credentialProvider === 'github-copilot'
        || provider?.name === 'github-copilot';
    },

    fallbackCopilotModels() {
      return [
        'gpt-5.5', 'gpt-5.4', 'gpt-5.4-mini', 'gpt-5-mini', 'gpt-5.3-codex', 'gpt-5.2-codex',
        'gpt-4.1', 'gpt-4o', 'gpt-4o-mini',
        'claude-opus-4.8', 'claude-opus-4.7', 'claude-opus-4.6',
        'claude-sonnet-4.6', 'claude-sonnet-4.5', 'claude-haiku-4.5',
        'gemini-2.5-pro',
      ];
    },

    addProvider() {
      this.editableProviders.push({
        name: '',
        baseUrl: '',
        apiKey: '',
        protocol: 'openai-chat-completions',
        credentialProvider: null,
        models: []
      });
      this.providerModelsText.push('');
      this.markDirty();
    },

    // Append a provider pre-filled from the models.dev preset picker.
    // API key is intentionally left blank — picker has no way to know it.
    onPresetPick(payload) {
      this.closePresetPicker();
      if (!payload || !payload.name) return;
      // Avoid duplicate provider names — append numeric suffix if needed.
      const existing = new Set(this.editableProviders.map(p => (p.name || '').trim()));
      let name = payload.name;
      let n = 2;
      while (existing.has(name)) {
        name = `${payload.name}-${n++}`;
      }
      const models = Array.isArray(payload.models) ? payload.models.filter(Boolean) : [];
      this.editableProviders.push({
        name,
        baseUrl: payload.baseUrl || (payload.protocol === 'gemini' ? GEMINI_BASE_URL : ''),
        apiKey: '',
        protocol: payload.protocol || '',
        credentialProvider: null,
        models,
      });
      this.providerModelsText.push(models.map(model => this._modelId(model)).join(', '));
      this.markDirty();
    },

    removeProvider(idx) {
      this.editableProviders.splice(idx, 1);
      this.providerModelsText.splice(idx, 1);
      // Reindex showApiKey
      const newShow = {};
      for (let i = 0; i < this.editableProviders.length; i++) {
        if (i < idx) newShow[i] = this.showApiKey[i];
        else newShow[i] = this.showApiKey[i + 1];
      }
      this.showApiKey = newShow;
      const remainingRefs = new Set(this.allModelRefs);
      if (this.localPrimaryModel && !remainingRefs.has(this.localPrimaryModel)) {
        this.localPrimaryModel = this.allModelRefs[0] || null;
      }
      if (this.localDecisionModel && !remainingRefs.has(this.localDecisionModel)) {
        this.localDecisionModel = null;
      }
      this.markDirty();
    },

    onModelsTextChange(idx, event) {
      const text = event.target.value;
      this.providerModelsText[idx] = text;
      // Parse text → model ids (support both newline and comma separators).
      // For each id, look up the prior entry by id so per-model `protocol`
      // metadata (e.g. attached by ProviderPresetPicker) survives the edit.
      const prev = Array.isArray(this.editableProviders[idx].models)
        ? this.editableProviders[idx].models
        : [];
      const prevById = new Map();
      for (const m of prev) {
        const id = this._modelId(m);
        if (id) prevById.set(id, m);
      }
      this.editableProviders[idx].models = text
        .split(/[\n,]+/)
        .map(l => l.trim())
        .filter(l => l)
        .map(id => prevById.has(id) ? prevById.get(id) : id);
      this.markDirty();
    },

    setProtocol(idx, protocol) {
      const prev = this.editableProviders[idx].protocol;
      this.editableProviders[idx].protocol = protocol;
      if (protocol === 'gemini' && !this.editableProviders[idx].baseUrl) {
        this.editableProviders[idx].baseUrl = GEMINI_BASE_URL;
      }
      this.markDirty();

      // Auto-fill model presets if the models field is empty
      const currentModels = (this.editableProviders[idx].models || []).filter(m => m);
      if (currentModels.length === 0 && protocol !== prev) {
        const presets = this._getModelPresets(protocol);
        if (presets.length > 0) {
          this.editableProviders[idx].models = [...presets];
          this.providerModelsText[idx] = presets.join(', ');
        }
      }
    },

    protocolLabel(protocol) {
      if (protocol === 'gemini') return this.$t('settings.llm.protocolGemini');
      if (protocol === 'anthropic') return this.$t('settings.llm.protocolAnthropic');
      if (protocol === 'openai-responses') return this.$t('settings.llm.protocolOpenAIResponses');
      if (protocol === 'openai-chat-completions') return this.$t('settings.llm.protocolChatCompletions');
      return this.$t('settings.llm.protocolAuto');
    },

    _getModelPresets(protocol) {
      return PROTOCOL_PRESET_MODELS[protocol] || PROTOCOL_PRESET_MODELS['openai-chat-completions'];
    },

    toggleApiKeyVisibility(idx) {
      this.showApiKey = { ...this.showApiKey, [idx]: !this.showApiKey[idx] };
    },

    toggleDropdown(name) {
      this.openDropdown = this.openDropdown === name ? null : name;
    },

    onEscape(event) {
      if (event.defaultPrevented) return;
      if (this.showPresetPicker) this.closePresetPicker();
      else if (this.openDropdown) this.openDropdown = null;
      else return;
      event.preventDefault();
      event.stopPropagation();
    },
    closePresetPicker() {
      this.showPresetPicker = false;
      this.$nextTick(() => this.$refs.presetLauncher?.focus());
    },
    closeDropdown(name) {
      if (this.openDropdown === name) this.openDropdown = null;
    },

    setSubAgentSceneModel(scene, ref) {
      if (ref) this.localSubAgentSceneModels[scene] = ref;
      else delete this.localSubAgentSceneModels[scene];
      this.markDirty();
    },

    setSubAgentPersonaEffort(persona, effort) {
      if (effort) this.localSubAgentPersonaEfforts[persona] = effort;
      else delete this.localSubAgentPersonaEfforts[persona];
      this.markDirty();
    },

    markDirty() {
      if (this.socketCheck) this.cancelPendingDiscovery();
      this.draftRevision += 1;
      this.isDirty = true;
    },

    saveConfig() {
      const agentId = this.effectiveAgentId;
      if (!agentId || this.saving) return;

      this.saving = true;
      this.saveRefreshWarning = null;

      // Build providers for saving (clean up empty entries)
      const providers = this.editableProviders
        .filter(p => p.name && (this.isManagedProvider(p) || p.protocol === 'gemini' || p.baseUrl))
        .map(p => {
          if (this.isManagedProvider(p)) {
            return {
              name: p.name.trim() || 'github-copilot',
              credentialProvider: 'github-copilot',
              managed: p.managed || 'github-copilot',
              ...cloneRequestPolicy(p),
              // Keep the catalog returned by GitHub Copilot. The Session model
              // menu is rebuilt from persisted providers after this save.
              models: (p.models || []).filter(m => this._modelId(m)),
            };
          }
          const clean = {
            type: p.type || 'api-key',
            name: p.name.trim(),
            baseUrl: p.baseUrl.trim() || (p.protocol === 'gemini' ? GEMINI_BASE_URL : ''),
            apiKey: p.apiKey || '',
            githubToken: p.githubToken || '',
            ...cloneRequestPolicy(p),
            // Preserve mixed string/object entries — agent-side normalize
            // collapses to plain string when no metadata is attached.
            models: (p.models || []).filter(m => this._modelId(m))
          };
          if (p.protocol) {
            clean.protocol = p.protocol;
          }
          // Only emit credentialProvider when explicitly opted-in. Omitting
          // the field on disk keeps existing configs byte-identical and
          // makes the agent's static-apiKey path the default.
          if (p.credentialProvider) {
            clean.credentialProvider = p.credentialProvider;
            // When auto-auth is on, force apiKey empty — the live token is
            // resolved per-request by the credential provider.
            clean.apiKey = '';
          }
          return clean;
        });

      const llmConfig = {
        providers,
        primaryModel: this.localPrimaryModel || null,
        fastModel: this.fastModelForSave(providers),
        decisionModel: this.localDecisionModel || null,
        debug: this.localDebug === true,
      };
      if (this.context === 'yeaft' && this.sceneModelConfigSupported) {
        llmConfig.subAgentSceneModels = { ...this.localSubAgentSceneModels };
      }
      if (this.context === 'yeaft' && this.subAgentEffortSettings) {
        llmConfig.subAgentPersonaEfforts = { ...this.localSubAgentPersonaEfforts };
      }

      const requestId = `llm-save-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      this.cancelPendingSave();
      this.saving = true;
      this._pendingSave = { agentId, requestId, draftRevision: this.draftRevision };
      this.chatStore.sendWsMessage({
        type: 'update_llm_config',
        agentId,
        requestId,
        config: llmConfig
      });

      // Wait for the acknowledgement that belongs to this exact Agent/request.
      this._saveTimeout = setTimeout(() => {
        if (this._pendingSave?.agentId !== agentId || this._pendingSave?.requestId !== requestId) return;
        this.cancelPendingSave();
        this.$emit('message', this.$t('settings.llm.saveFailed'), true);
      }, 10000);
    }
  },

  beforeUnmount() {
    if (this._loadTimeout) clearTimeout(this._loadTimeout);
    this.cancelPendingDiscovery();
    this.cancelPendingSave();
  }
};
