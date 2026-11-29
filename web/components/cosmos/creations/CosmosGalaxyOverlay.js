/**
 * CosmosGalaxyOverlay — L1 Galaxy HUD, Star Catalog, L2 Orbital Inspector & Omni-Ignite Dock.
 *
 * Strictly uses Pinia `useCreationsStore`, `$t()` i18n keys, and CSS tokens from `creations.css`.
 */
import * as creationsStoreModule from '../../../stores/creations.js';
import { useChatStore } from '../../../stores/chat.js';
import { useSessionsStore } from '../../../stores/sessions.js';
import { getLocale, t } from '../../../utils/i18n.js';
import { COSMOS_BOOKS_KEY } from '../../../cosmos/constants.js';
import {
  DEFAULT_STUDY_OPTIONS,
  appendImportedSourcesToPrompt,
  buildStudyCreationPrompt,
  defaultKindForCategory,
} from '../../../utils/creation-categories.js';
import ModernSelect from '../../ModernSelect.js';
import FolderPickerDialog from '../../FolderPickerDialog.js';

const { creationSessionsForAgent, newCreationAttemptKey, useCreationsStore } = creationsStoreModule;

function formatAgentDisplayName(ag) {
  if (typeof creationsStoreModule.formatAgentDisplayName === 'function') {
    return creationsStoreModule.formatAgentDisplayName(ag);
  }
  if (!ag) return '';
  if (typeof ag === 'string') {
    return ag.replace(/^user_\d+_[a-z0-9]+:/i, '') || ag;
  }
  const rawName = String(ag.name || '').trim();
  if (rawName && !/^user_\d+_[a-z0-9]+:/i.test(rawName)) return rawName;
  const rawId = String(ag.id || rawName || '').trim();
  return rawId.replace(/^user_\d+_[a-z0-9]+:/i, '') || rawId;
}

function tOr(key, fallback, params) {
  const translated = t(key, params);
  return translated && translated !== key ? translated : fallback;
}

function formatShortDirPath(dirPath) {
  const raw = String(dirPath || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!raw) return '';
  const parts = raw.split('/').filter(Boolean);
  if (parts.length <= 2) return raw;
  return `…/${parts.slice(-2).join('/')}`;
}

const LEGACY_BOOKS_DISMISSED_KEY = 'yeaft-cosmos-legacy-books-dismissed-v1';
const LEGACY_BOOKS_IMPORTED_KEY = 'yeaft-cosmos-legacy-books-imported-v1';

function legacyBookmarkImportKey(b) {
  return `legacy-book:${String(b?.id || b?.title || '').slice(0, 96)}`;
}

function readImportedLegacyKeys() {
  try {
    if (typeof localStorage === 'undefined') return new Set();
    const raw = localStorage.getItem(LEGACY_BOOKS_IMPORTED_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return new Set(Array.isArray(parsed) ? parsed.filter((x) => typeof x === 'string') : []);
  } catch {
    return new Set();
  }
}

function persistImportedLegacyKey(importKey) {
  try {
    if (typeof localStorage === 'undefined' || !importKey) return;
    const set = readImportedLegacyKeys();
    set.add(importKey);
    localStorage.setItem(LEGACY_BOOKS_IMPORTED_KEY, JSON.stringify([...set]));
  } catch {
    // ignore storage errors
  }
}

function readLegacyGalaxyBookmarks() {
  try {
    if (typeof localStorage === 'undefined') return [];
    if (localStorage.getItem(LEGACY_BOOKS_DISMISSED_KEY) === '1') return [];
    const raw = localStorage.getItem(COSMOS_BOOKS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const imported = readImportedLegacyKeys();
    return parsed.filter((b) => (
      b && typeof b.title === 'string' && b.title.trim() && !imported.has(legacyBookmarkImportKey(b))
    ));
  } catch {
    return [];
  }
}

const KIND_FILTERS = [
  { id: 'all', labelKey: 'creation.kind.all', swatch: null },
  { id: 'book', labelKey: 'creation.celestial.book', swatch: 'is-book' },
  { id: 'deck', labelKey: 'creation.celestial.deck', swatch: 'is-deck' },
  { id: 'gallery', labelKey: 'creation.celestial.gallery', swatch: 'is-gallery' },
  { id: 'video', labelKey: 'creation.celestial.video', swatch: 'is-video' },
];

const IGNITE_KINDS = [
  { id: 'book', kind: 'book', category: 'book', labelKey: 'creation.kind.book', swatch: 'is-book' },
  { id: 'deck', kind: 'deck', category: 'deck', labelKey: 'creation.kind.deck', swatch: 'is-deck' },
  { id: 'gallery', kind: 'gallery', category: 'media', labelKey: 'creation.kind.gallery', swatch: 'is-gallery' },
  { id: 'video', kind: 'video', category: 'media', labelKey: 'creation.kind.video', swatch: 'is-video' },
  { id: 'design', kind: 'book', category: 'design', labelKey: 'creation.category.design', swatch: 'is-design' },
  { id: 'study', kind: 'book', category: 'study', labelKey: 'creation.category.study', swatch: 'is-study' },
];

const STARTER_EXAMPLES = [
  { id: 'book', kind: 'book', category: 'book', labelKey: 'creation.galaxy.exampleBook', swatch: 'is-book' },
  { id: 'deck', kind: 'deck', category: 'deck', labelKey: 'creation.galaxy.exampleDeck', swatch: 'is-deck' },
  { id: 'video', kind: 'video', category: 'media', labelKey: 'creation.galaxy.exampleVideo', swatch: 'is-video' },
  { id: 'study', kind: 'book', category: 'study', labelKey: 'creation.category.study', swatch: 'is-study' },
];

export default {
  name: 'CosmosGalaxyOverlay',
  components: { ModernSelect, FolderPickerDialog },
  props: {
    agents: {
      type: Array,
      default: () => [],
    },
    visible: {
      type: Boolean,
      default: false,
    },
  },
  emits: ['open-creation', 'toast'],
  template: `
    <div
      v-if="visible"
      class="creation-galaxy-overlay"
      role="region"
      :aria-label="$t('cosmos.scale.galaxy')"
    >
      <!-- Full-Galaxy Drag & Drop Gravity Ring -->
      <div v-if="isDraggingFiles" class="creation-drop-overlay" aria-live="polite">
        <div class="creation-drop-ring" aria-hidden="true">✦</div>
        <div class="creation-drop-label">{{ $t('creation.galaxy.igniteDropHint') }}</div>
      </div>

      <!-- Top Galaxy HUD Bar -->
      <div>
        <div class="creation-galaxy-hud">
          <!-- Agent Selector -->
          <div class="creation-hud-group" :aria-label="$t('creation.galaxy.agentLabel')">
            <div v-if="agents.length" class="creation-hud-agents" role="tablist">
              <button
                v-for="ag in agents"
                :key="ag.id"
                type="button"
                role="tab"
                class="creation-agent-pill"
                :class="{ 'is-active': creationsStore.selectedAgentId === ag.id }"
                :aria-selected="creationsStore.selectedAgentId === ag.id"
                @click="selectAgent(ag.id)"
              >
                <span class="creation-agent-dot" :class="{ 'is-online': ag.online }"></span>
                <span>{{ formatAgentDisplayName(ag) }}</span>
                <span class="creation-agent-count">{{ creationsStore.creationsForAgent(ag.id).length }}</span>
              </button>
            </div>
            <span v-else class="creation-agent-count">{{ $t('creation.galaxy.noAgents') }}</span>
          </div>

          <span class="creation-hud-divider" aria-hidden="true"></span>

          <!-- Kind Filter Pills -->
          <div class="creation-hud-group">
            <div class="creation-kind-pills" role="group">
              <button
                v-for="k in kindFilters"
                :key="k.id"
                type="button"
                class="creation-kind-pill"
                :class="{ 'is-active': creationsStore.kindFilter === k.id }"
                @click="creationsStore.kindFilter = k.id"
              >
                <span v-if="k.swatch" class="creation-kind-swatch" :class="k.swatch"></span>
                <span>{{ $t(k.labelKey) }}</span>
              </button>
            </div>
          </div>

          <!-- Search + View Mode -->
          <div class="creation-hud-group">
            <label class="creation-hud-search">
              <svg class="creation-hud-search-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">
                <circle cx="7" cy="7" r="4.8" />
                <path d="M10.8 10.8L14 14" stroke-linecap="round" />
              </svg>
              <input
                ref="searchInputRef"
                v-model="creationsStore.searchQuery"
                type="search"
                class="creation-hud-search-input"
                :placeholder="$t('creation.galaxy.searchPlaceholder')"
                :aria-label="$t('creation.galaxy.searchPlaceholder')"
              />
            </label>

            <div class="creation-view-toggle" role="group">
              <button
                type="button"
                class="creation-view-btn"
                :class="{ 'is-active': creationsStore.viewMode === 'galaxy' }"
                @click="creationsStore.viewMode = 'galaxy'"
              >
                {{ $t('creation.galaxy.viewMap') }}
              </button>
              <button
                type="button"
                class="creation-view-btn"
                :class="{ 'is-active': creationsStore.viewMode === 'catalog' }"
                @click="creationsStore.viewMode = 'catalog'"
              >
                {{ $t('creation.galaxy.viewCatalog') }}
              </button>
            </div>
          </div>
        </div>

        <!-- Status Banners (Offline / Unsupported / Error / Legacy Import) -->
        <div v-if="selectedAgent && !selectedAgent.online" class="creation-galaxy-banner" role="status">
          <span>{{ $t('creation.galaxy.offlineReadonly') }}</span>
        </div>
        <div v-else-if="isUnsupportedAgent" class="creation-galaxy-banner is-error" role="status">
          <span>{{ $t('creation.galaxy.unsupportedAgent') }}</span>
        </div>
        <div v-else-if="agentState.error" class="creation-galaxy-banner is-error" role="alert">
          <span>{{ agentState.error }}</span>
        </div>
        <div
          v-if="legacyBookmarks.length > 0"
          class="creation-galaxy-banner creation-legacy-banner"
          role="status"
        >
          <span>{{ $t('creation.galaxy.legacyFound', { count: legacyBookmarks.length }) }}</span>
          <div class="creation-legacy-banner-actions">
            <button
              type="button"
              class="creation-glass-btn is-primary"
              :disabled="!canMutateSelectedAgent || importingLegacy"
              @click="importLegacyBookmarks"
            >
              {{ $t('creation.galaxy.legacyImport') }}
            </button>
            <button
              type="button"
              class="creation-glass-btn"
              :disabled="importingLegacy"
              @click="dismissLegacyBookmarks"
            >
              {{ $t('creation.galaxy.legacyDismiss') }}
            </button>
          </div>
        </div>
      </div>

      <!-- Middle Area: Catalog Grid OR Empty Onboarding -->
      <div class="creation-galaxy-middle">
        <!-- Star Catalog Grid -->
        <div v-if="creationsStore.viewMode === 'catalog'" class="creation-catalog-panel">
          <div v-if="filteredCreations.length" class="creation-catalog-grid">
            <article
              v-for="item in filteredCreations"
              :key="item.id"
              class="creation-catalog-card"
              tabindex="0"
              @click="openCreationItem(item)"
              @keydown.enter="openCreationItem(item)"
            >
              <div class="creation-card-head">
                <span class="creation-kind-badge">
                  <span class="creation-kind-swatch" :class="'is-' + (item.kind || 'book')"></span>
                  <span>{{ $t('creation.celestial.' + (item.kind || 'book')) }}</span>
                </span>
                <span class="creation-status-pill" :class="'is-' + displayStatusFor(item)">
                  {{ $t('creation.status.' + displayStatusFor(item)) }}
                </span>
              </div>

              <div class="creation-card-title">{{ item.title || $t('creation.kind.' + (item.kind || 'book')) }}</div>
              <div class="creation-card-summary">{{ item.summary || '' }}</div>

              <div v-if="projectNameFor(item.projectId)" class="creation-inspector-meta">
                <span class="creation-meta-badge">{{ projectNameFor(item.projectId) }}</span>
              </div>

              <div class="creation-card-stats">
                <span>{{ $t('creation.inspector.units', { count: item.unitCount || 0 }) }}</span>
                <span>·</span>
                <span>{{ $t('creation.inspector.words', { count: formatCount(item.wordCount || 0) }) }}</span>
                <span>·</span>
                <span>{{ $t('creation.inspector.sources', { count: item.sourceCount || 0 }) }}</span>
              </div>

              <div class="creation-card-actions" @click.stop>
                <div class="creation-card-btn-row">
                  <button
                    type="button"
                    class="creation-glass-btn is-primary"
                    @click="openCreationItem(item, 'read')"
                  >
                    {{ $t('creation.inspector.landRead') }}
                  </button>
                  <button
                    type="button"
                    class="creation-glass-btn"
                    @click="openCreationItem(item, 'studio')"
                  >
                    {{ tOr('creation.galaxy.openSession', 'Open Session') }}
                  </button>
                </div>
                <button
                  type="button"
                  class="creation-glass-btn is-danger"
                  :disabled="!canMutateSelectedAgent"
                  @click="confirmAndDelete(item)"
                >
                  {{ $t('creation.inspector.delete') }}
                </button>
              </div>
            </article>
          </div>

          <div v-else-if="!agentState.loading" class="creation-galaxy-empty" style="margin: 0 auto;">
            <div class="creation-galaxy-empty-title">{{ $t('creation.galaxy.emptyTitle') }}</div>
            <div class="creation-galaxy-empty-sub">{{ $t('creation.galaxy.emptySubtitle') }}</div>
            <div class="creation-example-chips">
              <button
                v-for="ex in starterExamples"
                :key="ex.id"
                type="button"
                class="creation-example-chip"
                @click="applyStarterExample(ex)"
              >
                <span class="creation-kind-swatch" :class="ex.swatch"></span>
                <span>{{ $t(ex.labelKey) }}</span>
              </button>
            </div>
          </div>
        </div>

        <!-- Galaxy Map Empty State (only when loaded & 0 creations & no search filter) -->
        <div
          v-else-if="showGalaxyEmptyState"
          class="creation-galaxy-empty"
        >
          <div class="creation-galaxy-empty-title">{{ $t('creation.galaxy.emptyTitle') }}</div>
          <div class="creation-galaxy-empty-sub">{{ $t('creation.galaxy.emptySubtitle') }}</div>
          <div class="creation-example-chips">
            <button
              v-for="ex in starterExamples"
              :key="ex.id"
              type="button"
              class="creation-example-chip"
              @click="applyStarterExample(ex)"
            >
              <span class="creation-kind-swatch" :class="ex.swatch"></span>
              <span>{{ $t(ex.labelKey) }}</span>
            </button>
          </div>
        </div>
      </div>

      <!-- L2 Orbital Inspector Glass Card -->
      <aside
        v-if="inspectedCreation"
        class="creation-inspector-card"
        role="dialog"
        :aria-label="inspectedCreation.title || $t('creation.kind.' + (inspectedCreation.kind || 'book'))"
      >
        <div class="creation-inspector-head">
          <div class="creation-hud-group">
            <span class="creation-kind-badge">
              <span class="creation-kind-swatch" :class="'is-' + (inspectedCreation.kind || 'book')"></span>
              <span>{{ $t('creation.celestial.' + (inspectedCreation.kind || 'book')) }}</span>
            </span>
            <span class="creation-status-pill" :class="'is-' + displayStatusFor(inspectedCreation)">
              {{ $t('creation.status.' + displayStatusFor(inspectedCreation)) }}
            </span>
          </div>
          <button
            type="button"
            class="creation-inspector-close"
            :aria-label="$t('creation.inspector.close')"
            @click="closeInspector"
          >
            ✕
          </button>
        </div>

        <div class="creation-inspector-title">
          {{ inspectedCreation.title || $t('creation.kind.' + (inspectedCreation.kind || 'book')) }}
        </div>
        <div v-if="inspectedCreation.summary" class="creation-inspector-summary">
          {{ inspectedCreation.summary }}
        </div>

        <div class="creation-inspector-meta">
          <span v-if="inspectorAgentDisplayName" class="creation-meta-badge">
            <span class="creation-agent-dot" :class="{ 'is-online': selectedAgent?.online }"></span>
            <span>{{ inspectorAgentDisplayName }}</span>
          </span>
          <span v-if="inspectorProjectName" class="creation-meta-badge is-project">
            <span>{{ inspectorProjectName }}</span>
          </span>
          <span v-if="inspectorSessionLabel" class="creation-meta-badge is-session" :title="inspectorSessionLabel">
            <span>{{ inspectorSessionLabel }}</span>
          </span>
          <span
            v-if="inspectedCreation.rootDir"
            class="creation-meta-badge creation-meta-path"
            :title="inspectedCreation.rootDir"
          >
            <span>{{ formatShortDirPath(inspectedCreation.rootDir) }}</span>
          </span>
        </div>

        <div class="creation-inspector-metrics">
          <div class="creation-inspector-metric">
            {{ $t('creation.inspector.units', { count: inspectedCreation.unitCount || 0 }) }}
          </div>
          <div class="creation-inspector-metric">
            {{ $t('creation.inspector.words', { count: formatCount(inspectedCreation.wordCount || 0) }) }}
          </div>
          <div class="creation-inspector-metric">
            {{ $t('creation.inspector.sources', { count: inspectedCreation.sourceCount || 0 }) }}
          </div>
          <div class="creation-inspector-metric">
            {{ $t('creation.inspector.proposals', { count: inspectedCreation.pendingProposalCount || 0 }) }}
          </div>
        </div>

        <div
          v-if="inspectedCreation.activeRunStatus === 'running' || inspectedCreation.status === 'generating' || inspectedCreation.activeRunProgress != null"
          class="creation-inspector-progress"
        >
          <div class="creation-card-stats">
            <span>{{ $t('creation.interior.runningBatch') }}</span>
            <span>{{ Math.round((inspectedCreation.activeRunProgress || 0) * 100) }}%</span>
          </div>
          <div class="creation-progress-track">
            <div
              class="creation-progress-fill"
              :style="{ width: Math.max(6, Math.min(100, Math.round((inspectedCreation.activeRunProgress || 0) * 100))) + '%' }"
            ></div>
          </div>
        </div>

        <div class="creation-inspector-actions">
          <button
            type="button"
            class="creation-glass-btn is-primary"
            @click="openCreationItem(inspectedCreation, 'read')"
          >
            {{ $t('creation.inspector.landRead') }}
          </button>
          <button
            type="button"
            class="creation-glass-btn"
            @click="openCreationItem(inspectedCreation, 'studio')"
          >
            {{ tOr('creation.galaxy.openSession', 'Open Session') }}
          </button>
          <button
            type="button"
            class="creation-glass-btn is-danger"
            :disabled="!canMutateSelectedAgent"
            @click="confirmAndDelete(inspectedCreation)"
          >
            {{ $t('creation.inspector.delete') }}
          </button>
        </div>
      </aside>

      <!-- Bottom Floating Omni-Ignite Dock -->
      <form
        class="creation-ignite-dock"
        :class="{ 'is-expanded': isIgniteExpanded }"
        @submit.prevent="submitIgnite"
      >
        <div class="creation-ignite-row">
          <input
            ref="igniteInputRef"
            v-model="creationsStore.igniteDraft.prompt"
            type="text"
            class="creation-ignite-input"
            :placeholder="$t('creation.galaxy.ignitePlaceholder')"
            :disabled="!canMutateSelectedAgent || creationsStore.igniteDraft.submitting"
            @focus="creationsStore.igniteDraft.open = true"
          />

          <input
            ref="fileInputRef"
            type="file"
            multiple
            style="display: none"
            @change="onFilePicked"
          />
          <button
            type="button"
            class="creation-glass-btn"
            :disabled="!canMutateSelectedAgent || creationsStore.igniteDraft.submitting"
            :title="$t('creation.galaxy.igniteAttach')"
            :aria-label="$t('creation.galaxy.igniteAttach')"
            @click="triggerFilePicker"
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">
              <path d="M13.2 7.4L7.4 13.2a3.3 3.3 0 01-4.7-4.7l6.2-6.2a2.2 2.2 0 013.1 3.1L6 11.4a1.1 1.1 0 01-1.6-1.6l5.4-5.4" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
          </button>

          <button
            type="button"
            class="creation-glass-btn"
            :disabled="!canMutateSelectedAgent || creationsStore.igniteDraft.submitting || !canImportIgniteSourceFolder"
            :title="$t('creation.create.importFolderBtn')"
            :aria-label="$t('creation.create.importFolderBtn')"
            @click="openIgniteFolderPicker('sourceDir')"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
              <path stroke-linecap="round" stroke-linejoin="round" d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
              <path stroke-linecap="round" stroke-linejoin="round" d="M12 11v5M9.5 13.5h5" />
            </svg>
          </button>

          <button
            type="submit"
            class="creation-glass-btn is-primary"
            :disabled="!canSubmitIgnite"
          >
            {{ creationsStore.igniteDraft.submitting ? $t('common.loading') : $t('creation.galaxy.igniteSubmit') }}
          </button>
        </div>

        <!-- Pending Attached File & Imported Folder Chips -->
        <div v-if="creationsStore.igniteDraft.pendingFiles.length || (creationsStore.igniteDraft.pendingSourceDirs && creationsStore.igniteDraft.pendingSourceDirs.length)" class="creation-ignite-files">
          <span
            v-for="(dir, idx) in (creationsStore.igniteDraft.pendingSourceDirs || [])"
            :key="'dir-' + dir"
            class="creation-file-chip is-source-dir"
            :title="dir"
          >
            <span class="creation-file-chip-name">📁 {{ igniteFolderBaseName(dir) }} → sources/</span>
            <button
              type="button"
              class="creation-file-chip-remove"
              :aria-label="$t('common.delete')"
              @click="removePendingSourceDir(idx)"
            >
              ✕
            </button>
          </span>
          <span
            v-for="(file, idx) in creationsStore.igniteDraft.pendingFiles"
            :key="(file.name || 'file') + '-' + idx"
            class="creation-file-chip"
          >
            <span class="creation-file-chip-name">{{ file.name }}</span>
            <button
              type="button"
              class="creation-file-chip-remove"
              :aria-label="$t('common.delete')"
              @click="removePendingFile(idx)"
            >
              ✕
            </button>
          </span>
        </div>

        <!-- Expanded Title & Inline Agent / Project / Session Selectors -->
        <div v-if="isIgniteExpanded" class="creation-ignite-extra">
          <input
            v-model="creationsStore.igniteDraft.title"
            type="text"
            class="creation-ignite-title-input"
            :placeholder="$t('creation.galaxy.igniteTitle')"
            :disabled="!canMutateSelectedAgent || creationsStore.igniteDraft.submitting"
          />

          <div class="creation-ignite-selectors">
            <!-- Agent Selector -->
            <div v-if="agents.length" class="creation-ignite-selector-field">
              <span class="creation-ignite-selector-label">{{ $t('creation.galaxy.agentLabel') }}</span>
              <ModernSelect
                class="creation-glass-modern-select"
                :model-value="creationsStore.selectedAgentId"
                :options="igniteAgentOptions"
                :disabled="creationsStore.igniteDraft.submitting"
                :aria-label="$t('creation.galaxy.agentLabel')"
                :menu-min-width="170"
                menu-class="creation-glass-select-menu"
                @update:model-value="selectAgent"
              />
            </div>

            <!-- Project Selector -->
            <div class="creation-ignite-selector-field">
              <span class="creation-ignite-selector-label">{{ $t('creation.create.project') }}</span>
              <ModernSelect
                class="creation-glass-modern-select"
                v-model="igniteProjectSelection"
                :options="igniteProjectOptions"
                :searchable="igniteProjectOptions.length > 6"
                :disabled="!canMutateSelectedAgent || creationsStore.igniteDraft.submitting"
                :aria-label="$t('creation.create.project')"
                :menu-min-width="180"
                menu-class="creation-glass-select-menu"
              />
            </div>

            <input
              v-if="igniteProjectSelection === '__new__'"
              v-model="igniteNewProjectName"
              type="text"
              class="creation-ignite-inline-input"
              :placeholder="$t('creation.create.newProjectPlaceholder')"
              :disabled="!canMutateSelectedAgent || creationsStore.igniteDraft.submitting"
            />

            <!-- Session Mode Selector -->
            <div class="creation-ignite-selector-field">
              <span class="creation-ignite-selector-label">{{ $t('creation.create.session') }}</span>
              <ModernSelect
                class="creation-glass-modern-select"
                v-model="igniteSessionMode"
                :options="igniteSessionModeOptions"
                :disabled="!canMutateSelectedAgent || creationsStore.igniteDraft.submitting"
                :aria-label="$t('creation.create.session')"
                :menu-min-width="150"
                menu-class="creation-glass-select-menu"
              />
            </div>

            <ModernSelect
              v-if="igniteSessionMode === 'existing'"
              class="creation-glass-modern-select is-session-picker"
              v-model="igniteExistingSessionId"
              :options="igniteExistingSessionOptions"
              :searchable="igniteExistingSessionOptions.length > 6"
              :disabled="!canMutateSelectedAgent || creationsStore.igniteDraft.submitting || agentSessions.length === 0"
              :aria-label="$t('creation.create.selectSession')"
              :menu-min-width="200"
              menu-class="creation-glass-select-menu"
            />

            <!-- Working Directory (Session Path) -->
            <div class="creation-ignite-selector-field creation-ignite-workdir-field">
              <label class="creation-ignite-selector-label" for="creation-ignite-workdir">{{ $t('creation.galaxy.folder') }}</label>
              <div class="creation-ignite-workdir-group">
                <input
                  v-if="igniteInheritedWorkDir"
                  id="creation-ignite-workdir"
                  :value="igniteInheritedWorkDir"
                  type="text"
                  class="creation-ignite-inline-input creation-ignite-workdir-input is-inherited"
                  :title="igniteInheritedWorkDir"
                  readonly
                  disabled
                />
                <input
                  v-else
                  id="creation-ignite-workdir"
                  v-model.trim="creationsStore.igniteDraft.rootDir"
                  type="text"
                  class="creation-ignite-inline-input creation-ignite-workdir-input"
                  :placeholder="$t('creation.create.folderPlaceholder')"
                  :disabled="!canMutateSelectedAgent || creationsStore.igniteDraft.submitting"
                />
                <button
                  type="button"
                  class="creation-glass-btn creation-ignite-browse-btn"
                  :disabled="!canMutateSelectedAgent || creationsStore.igniteDraft.submitting || !canBrowseIgniteFolder || Boolean(igniteInheritedWorkDir)"
                  :title="$t('modal.newConv.browse')"
                  :aria-label="$t('modal.newConv.browse')"
                  @click="openIgniteFolderPicker('rootDir')"
                >
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
                    <path stroke-linecap="round" stroke-linejoin="round" d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
                  </svg>
                </button>
              </div>
            </div>
          </div>
        </div>

        <div class="creation-ignite-footer">
          <div class="creation-ignite-kinds" role="group">
            <button
              v-for="k in igniteKinds"
              :key="k.id"
              type="button"
              class="creation-ignite-kind-btn"
              :class="{ 'is-active': activeIgniteKindId === k.id }"
              @click="selectIgniteKind(k)"
            >
              <span class="creation-kind-swatch" :class="k.swatch"></span>
              <span>{{ $t(k.labelKey) }}</span>
            </button>
          </div>

          <span v-if="creationsStore.igniteDraft.error" class="creation-ignite-error" role="alert">
            {{ creationsStore.igniteDraft.error }}
          </span>
          <span v-else-if="selectedAgent" class="creation-agent-count">
            {{ $t('creation.galaxy.totalCount', { count: agentState.list.length }) }}
          </span>
        </div>
      </form>

      <FolderPickerDialog
        v-if="igniteFolderPickerOpen"
        :state="igniteFolderPickerState"
        @navigate="loadIgniteFolderPickerDir"
        @edit-path="igniteFolderPickerEditPath"
        @confirm="confirmIgniteFolderPicker"
        @close="closeIgniteFolderPicker"
      />
    </div>
  `,
  setup(props, { emit }) {
    const creationsStore = useCreationsStore();
    const chatStore = useChatStore();
    const sessionsStore = useSessionsStore();
    const searchInputRef = Vue.ref(null);
    const igniteInputRef = Vue.ref(null);
    const fileInputRef = Vue.ref(null);
    const isDraggingFiles = Vue.ref(false);
    const legacyBookmarks = Vue.ref(readLegacyGalaxyBookmarks());
    const importingLegacy = Vue.ref(false);
    const resumeField = (key, invalidate) => Vue.computed({
      get: () => creationsStore.igniteDraft?.resume?.[key],
      set: value => {
        const state = creationsStore.igniteDraft.resume;
        if (state[key] === value) return;
        state[key] = value;
        Object.assign(state, invalidate());
      },
    });
    const resetProject = () => ({ projectId: '', projectAttempted: false, baselineProjectIds: [] });
    const resetSession = () => ({ sessionId: '', sessionAttempted: false, baselineSessionIds: [] });
    const igniteProjectSelection = resumeField('projectSelection', resetProject);
    const igniteNewProjectName = resumeField('newProjectName', resetProject);
    const igniteSessionMode = resumeField('sessionMode', resetSession);
    const igniteExistingSessionId = resumeField('existingSessionId', resetSession);
    let dragDepth = 0;
    let activeIgniteAttemptId = null;
    let canOpenAfterIgnite = false;

    const selectedAgent = Vue.computed(() => {
      const id = creationsStore.selectedAgentId;
      if (!id) return null;
      return (props.agents || []).find((a) => a && a.id === id) || null;
    });

    const availableProjects = Vue.computed(() => (
      Array.isArray(chatStore.sessionProjects) ? chatStore.sessionProjects.filter((p) => p && p.id) : []
    ));

    function projectNameFor(projectId) {
      if (!projectId) return '';
      const found = availableProjects.value.find((p) => p.id === projectId);
      return found?.name || '';
    }

    const agentSessions = Vue.computed(() => (
      creationSessionsForAgent(sessionsStore, creationsStore.selectedAgentId)
    ));

    Vue.watch(
      () => [creationsStore.selectedAgentId, agentSessions.value.map((s) => s.id).join(',')],
      () => {
        const list = agentSessions.value;
        if (!creationsStore.igniteDraft?.resume || creationsStore.igniteDraft.submitting) return;
        if (!list.length) {
          igniteExistingSessionId.value = '';
          if (igniteSessionMode.value === 'existing') igniteSessionMode.value = 'new';
          return;
        }
        if (!list.some((s) => s.id === igniteExistingSessionId.value)) {
          igniteExistingSessionId.value = list[0].id;
        }
      },
      { immediate: true },
    );

    const agentState = Vue.computed(() => creationsStore.currentAgentState);
    const filteredCreations = Vue.computed(() => creationsStore.currentAgentCreations);

    const isUnsupportedAgent = Vue.computed(() => {
      const ag = selectedAgent.value;
      if (!ag) return false;
      if (ag.online && Array.isArray(ag.capabilities)) {
        return !ag.capabilities.includes('creations');
      }
      if (ag.capabilities && !Array.isArray(ag.capabilities) && ag.capabilities.creations === false) {
        return true;
      }
      const err = String(agentState.value.error || '').toLowerCase();
      return err.includes('unsupported') && err.includes('creation');
    });

    const canMutateSelectedAgent = Vue.computed(() => (
      Boolean(selectedAgent.value && selectedAgent.value.online && !isUnsupportedAgent.value)
    ));

    const inspectedCreation = Vue.computed(() => {
      const target = creationsStore.inspectorTarget;
      if (!target || !target.creationId) return null;
      const list = creationsStore.creationsForAgent(target.agentId);
      return list.find((c) => c && c.id === target.creationId) || null;
    });

    const inspectorAgentDisplayName = Vue.computed(() => {
      const target = creationsStore.inspectorTarget;
      const aid = target?.agentId || inspectedCreation.value?.agentId || creationsStore.selectedAgentId;
      if (!aid) return '';
      const ag = (props.agents || []).find((a) => a && a.id === aid) || aid;
      return formatAgentDisplayName(ag);
    });

    const inspectorProjectName = Vue.computed(() => (
      projectNameFor(inspectedCreation.value?.projectId)
    ));

    const inspectorSessionLabel = Vue.computed(() => {
      const item = inspectedCreation.value;
      if (!item || !item.sessionId) return '';
      const aid = creationsStore.inspectorTarget?.agentId || item.agentId || creationsStore.selectedAgentId;
      const sess = sessionsStore?.sessionById?.(item.sessionId, aid)
        || agentSessions.value.find((s) => s.id === item.sessionId)
        || null;
      return sess?.title || sess?.name || tOr('creation.galaxy.linkedSession', 'Session');
    });

    const isIgniteExpanded = Vue.computed(() => {
      const d = creationsStore.igniteDraft;
      return Boolean(d.open || d.title.trim() || d.prompt.trim() || d.pendingFiles.length || (d.pendingSourceDirs && d.pendingSourceDirs.length) || String(d.rootDir || '').trim());
    });

    const canSubmitIgnite = Vue.computed(() => {
      const d = creationsStore.igniteDraft;
      if (!canMutateSelectedAgent.value || d.submitting) return false;
      if (igniteProjectSelection.value === '__new__' && !igniteNewProjectName.value.trim()) return false;
      if (igniteSessionMode.value === 'existing' && !agentSessions.value.some(s => s.id === igniteExistingSessionId.value)) return false;
      return Boolean(d.title.trim() || d.prompt.trim() || d.pendingFiles.length || (d.pendingSourceDirs && d.pendingSourceDirs.length));
    });

    const showGalaxyEmptyState = Vue.computed(() => {
      if (creationsStore.viewMode !== 'galaxy') return false;
      if (!selectedAgent.value || agentState.value.loading) return false;
      if (creationsStore.searchQuery.trim()) return false;
      return agentState.value.loaded && agentState.value.list.length === 0;
    });

    function ensureSelectedAgent() {
      const list = props.agents || [];
      if (!list.length) return;
      const currentExists = list.some((a) => a && a.id === creationsStore.selectedAgentId);
      if (currentExists) {
        if (props.visible && !creationsStore.byAgent[creationsStore.selectedAgentId]?.loaded) {
          creationsStore.selectGalaxyAgent(creationsStore.selectedAgentId).catch(() => {});
        }
        return;
      }
      const preferred = list.find((a) => a && a.online) || list[0];
      if (preferred?.id) {
        creationsStore.selectGalaxyAgent(preferred.id).catch(() => {});
      }
    }

    Vue.watch(
      () => [props.visible, (props.agents || []).map((a) => `${a.id}:${a.online}`).join(',')],
      ([vis]) => {
        if (vis) ensureSelectedAgent();
      },
      { immediate: true },
    );

    function displayStatusFor(item) {
      if (!item) return 'active';
      if (item.activeRunStatus === 'running') return 'generating';
      return item.status || 'active';
    }

    function dismissLegacyBookmarks() {
      try {
        localStorage.setItem(LEGACY_BOOKS_DISMISSED_KEY, '1');
      } catch {
        // ignore storage errors
      }
      legacyBookmarks.value = [];
    }

    async function importLegacyBookmarks() {
      if (!canMutateSelectedAgent.value || importingLegacy.value || legacyBookmarks.value.length === 0) return;
      const agentId = creationsStore.selectedAgentId;
      importingLegacy.value = true;
      let imported = 0;
      try {
        const importedKeys = readImportedLegacyKeys();
        const toImport = legacyBookmarks.value.slice();
        for (const bm of toImport) {
          const title = String(bm.title || '').trim();
          if (!title) continue;
          const importKey = legacyBookmarkImportKey(bm);
          if (importedKeys.has(importKey)) {
            legacyBookmarks.value = legacyBookmarks.value.filter((item) => legacyBookmarkImportKey(item) !== importKey);
            continue;
          }
          const celestial = (Number.isFinite(bm.arm) || Number.isFinite(bm.r) || Number.isFinite(bm.theta))
            ? {
                ...(Number.isFinite(bm.arm) ? { arm: bm.arm } : {}),
                ...(Number.isFinite(bm.r) ? { r: bm.r } : {}),
                ...(Number.isFinite(bm.theta) ? { theta: bm.theta } : {}),
              }
            : undefined;
          await creationsStore.createCreation(agentId, {
            title,
            kind: 'book',
            autoPlan: false,
            importKey,
            ...(celestial ? { celestial } : {}),
          });
          importedKeys.add(importKey);
          persistImportedLegacyKey(importKey);
          legacyBookmarks.value = legacyBookmarks.value.filter((item) => legacyBookmarkImportKey(item) !== importKey);
          imported += 1;
        }
        if (legacyBookmarks.value.length === 0) {
          dismissLegacyBookmarks();
        }
        emit('toast', t('creation.galaxy.legacyImported', { count: imported }));
      } catch (err) {
        emit('toast', err?.message || 'Import failed');
      } finally {
        importingLegacy.value = false;
      }
    }

    function selectAgent(agentId) {
      if (agentId !== creationsStore.selectedAgentId) {
        closeIgniteFolderPicker();
        if (creationsStore.igniteDraft) {
          creationsStore.igniteDraft.rootDir = '';
          creationsStore.igniteDraft.pendingSourceDirs = [];
        }
      }
      creationsStore.selectGalaxyAgent(agentId).catch(() => {});
    }

    function defaultModeFor(item) {
      if (!item) return 'studio';
      return (item.hasReadableContent || (item.readableUnitCount || 0) > 0) ? 'read' : 'studio';
    }

    function openCreationItem(item, mode) {
      if (!item || !item.id) return;
      const agentId = item.agentId || creationsStore.selectedAgentId;
      emit('open-creation', {
        agentId,
        creationId: item.id,
        mode: mode || defaultModeFor(item),
      });
    }

    function closeInspector() {
      creationsStore.inspectorTarget = null;
    }

    function formatCount(n) {
      const num = Number(n || 0);
      if (num >= 10000) return `${(num / 10000).toFixed(1)}w`;
      if (num >= 1000) return `${(num / 1000).toFixed(1)}k`;
      return String(num);
    }

    const igniteAgentOptions = Vue.computed(() => (props.agents || []).map((ag) => ({
      value: ag.id,
      label: formatAgentDisplayName(ag),
      badge: ag.online ? '' : tOr('common.offline', 'Offline'),
    })));

    const igniteProjectOptions = Vue.computed(() => [
      { value: '', label: tOr('creation.create.noProject', 'No Project') },
      ...availableProjects.value.map((proj) => ({ value: proj.id, label: proj.name || proj.id })),
      { value: '__new__', label: `+ ${tOr('creation.create.newProject', 'New Project')}` },
    ]);

    const igniteSessionModeOptions = Vue.computed(() => [
      { value: 'new', label: tOr('creation.create.sessionNew', 'New Session') },
      {
        value: 'existing',
        label: tOr('creation.create.sessionExisting', 'Existing Session'),
        disabled: agentSessions.value.length === 0,
      },
    ]);

    const igniteExistingSessionOptions = Vue.computed(() => (
      agentSessions.value.map((sess) => ({ value: sess.id, label: sess.title || sess.name || sess.id }))
    ));

    const igniteInheritedWorkDir = Vue.computed(() => {
      if (igniteSessionMode.value !== 'existing' || !igniteExistingSessionId.value) return '';
      const sess = agentSessions.value.find((s) => s.id === igniteExistingSessionId.value);
      return String(sess?.workDir || '').trim();
    });

    function igniteFolderBaseName(dirPath) {
      const parts = String(dirPath || '').trim().replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean);
      return parts[parts.length - 1] || 'folder';
    }

    // Folder picker for Ignite Dock (rootDir or sourceDir)
    const igniteFolderPickerOpen = Vue.ref(false);
    const igniteFolderPickerPurpose = Vue.ref('rootDir');
    const igniteFolderPickerPath = Vue.ref('');
    const igniteFolderPickerDraft = Vue.ref('');
    const igniteFolderPickerEntries = Vue.ref([]);
    const igniteFolderPickerLoading = Vue.ref(false);
    const igniteFolderPickerLoaded = Vue.ref(false);
    const igniteFolderPickerLoadedAgentId = Vue.ref(null);
    const igniteFolderPickerError = Vue.ref('');
    const igniteFolderPickerErrorDetail = Vue.ref('');
    let igniteFolderPickerTimer = null;
    let igniteFolderPickerRequestId = null;
    let igniteFolderPickerRequestAgentId = null;
    let igniteFolderPickerRequestSeq = 0;

    const canBrowseIgniteFolder = Vue.computed(() => (
      Boolean(creationsStore.selectedAgentId && selectedAgent.value?.online && typeof chatStore?.sendWsMessage === 'function')
    ));

    const canImportIgniteSourceFolder = Vue.computed(() => (
      Boolean(canBrowseIgniteFolder.value && Array.isArray(selectedAgent.value?.capabilities)
        && selectedAgent.value.capabilities.includes('creation_import_source_folder'))
    ));

    Vue.watch(() => creationsStore.selectedAgentId, (nextId, prevId) => {
      if (prevId && nextId !== prevId) {
        closeIgniteFolderPicker();
        if (creationsStore.igniteDraft) {
          creationsStore.igniteDraft.rootDir = '';
          creationsStore.igniteDraft.pendingSourceDirs = [];
        }
      }
    });

    const canConfirmIgniteFolderPicker = () => Boolean(
      igniteFolderPickerOpen.value
      && igniteFolderPickerPath.value
      && igniteFolderPickerLoaded.value
      && !igniteFolderPickerLoading.value
      && !igniteFolderPickerError.value
      && igniteFolderPickerDraft.value === igniteFolderPickerPath.value
      && igniteFolderPickerLoadedAgentId.value === creationsStore.selectedAgentId
    );

    const igniteFolderPickerState = Vue.computed(() => ({
      path: igniteFolderPickerPath.value,
      draft: igniteFolderPickerDraft.value,
      entries: igniteFolderPickerEntries.value,
      loading: igniteFolderPickerLoading.value,
      error: igniteFolderPickerError.value,
      errorDetail: igniteFolderPickerErrorDetail.value,
      canConfirm: canConfirmIgniteFolderPicker(),
    }));

    function invalidateIgniteFolderPickerRequest() {
      igniteFolderPickerRequestId = null;
      igniteFolderPickerRequestAgentId = null;
      if (igniteFolderPickerTimer) clearTimeout(igniteFolderPickerTimer);
      igniteFolderPickerTimer = null;
    }

    function closeIgniteFolderPicker() {
      igniteFolderPickerOpen.value = false;
      invalidateIgniteFolderPickerRequest();
    }

    function failIgniteFolderPicker(error, detail = '') {
      invalidateIgniteFolderPickerRequest();
      igniteFolderPickerLoading.value = false;
      igniteFolderPickerLoaded.value = false;
      igniteFolderPickerError.value = error;
      igniteFolderPickerErrorDetail.value = detail;
    }

    function requestIgniteFolderPickerDir(dirPath, retry = false) {
      const agentId = creationsStore.selectedAgentId;
      invalidateIgniteFolderPickerRequest();
      if (!agentId || typeof chatStore?.sendWsMessage !== 'function') {
        failIgniteFolderPicker('unavailable');
        return;
      }
      const reqId = `ignite-folder-picker-${Date.now()}-${++igniteFolderPickerRequestSeq}`;
      igniteFolderPickerRequestId = reqId;
      igniteFolderPickerRequestAgentId = agentId;
      try {
        const sent = chatStore.sendWsMessage({
          type: 'list_directory',
          conversationId: '_workdir_picker',
          directoryPickerScope: 'agent',
          requestId: reqId,
          agentId,
          dirPath,
        });
        if (sent === false) {
          failIgniteFolderPicker('unavailable');
          return;
        }
      } catch {
        failIgniteFolderPicker('unavailable');
        return;
      }
      igniteFolderPickerTimer = setTimeout(() => {
        if (!igniteFolderPickerOpen.value || igniteFolderPickerRequestId !== reqId) return;
        if (creationsStore.selectedAgentId !== agentId) {
          failIgniteFolderPicker('unavailable');
        } else if (retry) {
          failIgniteFolderPicker('timeout');
        } else {
          requestIgniteFolderPickerDir(dirPath, true);
        }
      }, 5000);
    }

    function loadIgniteFolderPickerDir(dirPath) {
      const normalized = /^[a-z]:$/i.test(String(dirPath || '')) ? `${dirPath}\\` : String(dirPath || '');
      igniteFolderPickerPath.value = normalized;
      igniteFolderPickerDraft.value = normalized;
      igniteFolderPickerLoading.value = true;
      igniteFolderPickerLoaded.value = false;
      igniteFolderPickerLoadedAgentId.value = null;
      igniteFolderPickerError.value = '';
      igniteFolderPickerErrorDetail.value = '';
      igniteFolderPickerEntries.value = [];
      requestIgniteFolderPickerDir(normalized);
    }

    function openIgniteFolderPicker(purpose = 'rootDir') {
      if (!canBrowseIgniteFolder.value || creationsStore.igniteDraft.submitting) return;
      if (purpose === 'rootDir' && igniteInheritedWorkDir.value) return;
      if (purpose === 'sourceDir' && !canImportIgniteSourceFolder.value) return;
      igniteFolderPickerPurpose.value = purpose === 'sourceDir' ? 'sourceDir' : 'rootDir';
      igniteFolderPickerOpen.value = true;
      const initialDir = igniteFolderPickerPurpose.value === 'rootDir'
        ? (String(creationsStore.igniteDraft.rootDir || '').trim() || selectedAgent.value?.workDir || '')
        : (selectedAgent.value?.workDir || String(creationsStore.igniteDraft.rootDir || '').trim() || '');
      loadIgniteFolderPickerDir(initialDir);
    }

    function igniteFolderPickerEditPath(path) {
      igniteFolderPickerDraft.value = path;
    }

    function confirmIgniteFolderPicker() {
      if (!canConfirmIgniteFolderPicker()) return;
      const picked = igniteFolderPickerPath.value;
      if (igniteFolderPickerPurpose.value === 'sourceDir') {
        const list = Array.isArray(creationsStore.igniteDraft.pendingSourceDirs)
          ? creationsStore.igniteDraft.pendingSourceDirs.slice()
          : [];
        if (picked && !list.includes(picked)) {
          list.push(picked);
          creationsStore.igniteDraft.pendingSourceDirs = list;
          creationsStore.igniteDraft.open = true;
        }
      } else {
        creationsStore.igniteDraft.rootDir = picked;
        creationsStore.igniteDraft.open = true;
      }
      closeIgniteFolderPicker();
    }

    function removePendingSourceDir(idx) {
      const list = Array.isArray(creationsStore.igniteDraft.pendingSourceDirs)
        ? creationsStore.igniteDraft.pendingSourceDirs.slice()
        : [];
      list.splice(idx, 1);
      creationsStore.igniteDraft.pendingSourceDirs = list;
    }

    function handleIgniteFolderPickerMessage(event) {
      const msg = event?.detail;
      if (!msg || msg.type !== 'directory_listing' || msg.conversationId !== '_workdir_picker') return;
      if (
        !igniteFolderPickerOpen.value
        || !igniteFolderPickerRequestId
        || msg.requestId !== igniteFolderPickerRequestId
        || creationsStore.selectedAgentId !== igniteFolderPickerRequestAgentId
        || (msg.agentId != null && msg.agentId !== igniteFolderPickerRequestAgentId)
      ) return;
      if (msg.error || !Array.isArray(msg.entries) || typeof msg.dirPath !== 'string') {
        failIgniteFolderPicker('loadFailed', typeof msg.error === 'string' ? msg.error : '');
        return;
      }
      invalidateIgniteFolderPickerRequest();
      igniteFolderPickerLoading.value = false;
      igniteFolderPickerLoaded.value = true;
      igniteFolderPickerLoadedAgentId.value = creationsStore.selectedAgentId;
      igniteFolderPickerEntries.value = msg.entries
        .filter((e) => e?.type === 'directory' && typeof e.name === 'string')
        .sort((a, b) => a.name.localeCompare(b.name));
      if (igniteFolderPickerDraft.value === igniteFolderPickerPath.value) {
        igniteFolderPickerDraft.value = msg.dirPath;
      }
      igniteFolderPickerPath.value = msg.dirPath;
    }

    const activeIgniteKindId = Vue.computed(() => {
      const cat = String(creationsStore.igniteDraft.category || '').trim();
      if (cat === 'design' || cat === 'study') return cat;
      return creationsStore.igniteDraft.kind || 'book';
    });

    function selectIgniteKind(entry) {
      if (!entry) return;
      creationsStore.igniteDraft.kind = entry.kind || defaultKindForCategory(entry.category);
      creationsStore.igniteDraft.category = entry.category || '';
    }

    function applyStarterExample(ex) {
      creationsStore.igniteDraft.kind = ex.kind;
      creationsStore.igniteDraft.category = ex.category || '';
      creationsStore.igniteDraft.open = true;
      Vue.nextTick(() => {
        igniteInputRef.value?.focus?.();
      });
    }

    function triggerFilePicker() {
      fileInputRef.value?.click?.();
    }

    function appendPendingFiles(fileList) {
      const files = Array.from(fileList || []).filter(Boolean);
      if (!files.length) return;
      creationsStore.igniteDraft.pendingFiles = [
        ...creationsStore.igniteDraft.pendingFiles,
        ...files,
      ];
      creationsStore.igniteDraft.open = true;
    }

    function onFilePicked(e) {
      appendPendingFiles(e?.target?.files);
      if (e?.target) e.target.value = '';
    }

    function removePendingFile(idx) {
      const next = creationsStore.igniteDraft.pendingFiles.slice();
      next.splice(idx, 1);
      creationsStore.igniteDraft.pendingFiles = next;
    }

    function releaseIgniteAttempt() {
      if (activeIgniteAttemptId === null) return;
      creationsStore.finishIgniteAttempt(activeIgniteAttemptId);
      activeIgniteAttemptId = null;
    }

    Vue.watch(() => creationsStore.selectedAgentId, (agentId) => {
      if (creationsStore.igniteDraft?.resume?.agentId === agentId) return;
      releaseIgniteAttempt();
      creationsStore.resetIgniteResume?.();
      if (creationsStore.igniteDraft) creationsStore.igniteDraft.error = null;
    }, { flush: 'sync' });

    Vue.watch(() => props.visible, visible => {
      if (!visible) canOpenAfterIgnite = false;
    }, { flush: 'sync' });

    async function submitIgnite() {
      if (!canSubmitIgnite.value) return;
      const submitAgentId = creationsStore.selectedAgentId;
      const startSeq = creationsStore.openActivationSeq;
      const myAttemptId = creationsStore.beginIgniteAttempt();
      activeIgniteAttemptId = myAttemptId;
      canOpenAfterIgnite = props.visible;
      const isStillCurrent = () => (
        activeIgniteAttemptId === myAttemptId
        && creationsStore.igniteDraft.attemptId === myAttemptId
        && creationsStore.selectedAgentId === submitAgentId
      );
      const liveDraft = creationsStore.igniteDraft;
      const submittedTitle = liveDraft.title;
      const submittedPrompt = liveDraft.prompt;
      const filesToSend = liveDraft.pendingFiles.slice();
      const submittedCelestial = liveDraft.celestial;
      const titleText = submittedTitle.trim();
      const promptText = submittedPrompt.trim();
      const categoryVal = String(liveDraft.category || '').trim() || undefined;
      const kindVal = liveDraft.kind || (categoryVal ? defaultKindForCategory(categoryVal) : 'book');
      const celestialVal = submittedCelestial || undefined;
      const sourceDirsToSend = Array.isArray(liveDraft.pendingSourceDirs) ? liveDraft.pendingSourceDirs.slice() : [];
      const manualRootDirVal = String(liveDraft.rootDir || '').trim();
      const rootDirVal = igniteInheritedWorkDir.value || manualRootDirVal || '';
      const buildIgniteEffectivePrompt = (confirmedFolders = []) => {
        const sourceFolders = Array.isArray(confirmedFolders)
          ? confirmedFolders.map((f) => f?.destRelPath || f?.folderName).filter(Boolean)
          : [];
        if (categoryVal === 'study') {
          return buildStudyCreationPrompt({
            title: titleText,
            userPrompt: promptText,
            fileNames: filesToSend.map((f) => f?.name).filter(Boolean),
            sourceFolders,
            options: DEFAULT_STUDY_OPTIONS,
            locale: getLocale(),
          });
        }
        return appendImportedSourcesToPrompt(promptText, { sourceFolders, locale: getLocale() });
      };
      const effectivePrompt = buildIgniteEffectivePrompt([]);
      const projectIdVal = (igniteProjectSelection.value && igniteProjectSelection.value !== '__new__')
        ? igniteProjectSelection.value
        : undefined;
      const newProjectNameVal = igniteProjectSelection.value === '__new__'
        ? igniteNewProjectName.value.trim() || undefined
        : undefined;
      const sessionModeVal = igniteSessionMode.value || 'new';
      const existingSessionIdVal = sessionModeVal === 'existing'
        ? (igniteExistingSessionId.value || undefined)
        : undefined;
      // The selected Agent may have changed while the overlay was unmounted.
      if (liveDraft.resume.agentId && liveDraft.resume.agentId !== submitAgentId) {
        creationsStore.resetIgniteResume();
      }
      const resumeState = liveDraft.resume;
      if (!resumeState.attemptKey) {
        Object.assign(resumeState, { agentId: submitAgentId, attemptKey: newCreationAttemptKey() });
      }

      try {
        const fallbackTitle = promptText
          ? promptText.split(/\r?\n/)[0].trim().slice(0, 48)
          : (filesToSend[0]?.name ? filesToSend[0].name.replace(/\.[^.]+$/, '').slice(0, 48) : '');
        const resolvedTitle = titleText || fallbackTitle || undefined;
        const res = typeof creationsStore.createWorkspaceCreation === 'function'
          ? await creationsStore.createWorkspaceCreation({
              agentId: submitAgentId,
              title: resolvedTitle,
              kind: kindVal,
              ...(categoryVal ? { category: categoryVal } : {}),
              projectId: projectIdVal,
              newProjectName: newProjectNameVal,
              sessionMode: sessionModeVal,
              existingSessionId: existingSessionIdVal,
              ...(rootDirVal ? { rootDir: rootDirVal } : {}),
              prompt: effectivePrompt || undefined,
              promptBuilder: (confirmedFolders) => buildIgniteEffectivePrompt(confirmedFolders),
              rawFiles: filesToSend,
              ...(sourceDirsToSend.length ? { sourceDirs: sourceDirsToSend } : {}),
              ...(Array.isArray(resumeState.importedSourceDirs) && resumeState.importedSourceDirs.length
                ? { importedSourceDirs: resumeState.importedSourceDirs }
                : {}),
              ...(Array.isArray(resumeState.importedFolders) && resumeState.importedFolders.length
                ? { importedFolders: resumeState.importedFolders }
                : {}),
              celestial: celestialVal,
              attemptKey: resumeState.attemptKey,
              projectAttempted: resumeState.projectAttempted,
              sessionAttempted: resumeState.sessionAttempted,
              baselineProjectIds: resumeState.baselineProjectIds,
              baselineSessionIds: resumeState.baselineSessionIds,
              ...(Array.isArray(resumeState.rejectedSessionIds) && resumeState.rejectedSessionIds.length
                ? { rejectedSessionIds: resumeState.rejectedSessionIds }
                : {}),
              ...(resumeState.projectId ? { resumeProjectId: resumeState.projectId } : {}),
              ...(resumeState.creationId ? { resumeCreationId: resumeState.creationId } : {}),
              ...(resumeState.sessionId ? { resumeSessionId: resumeState.sessionId } : {}),
            })
          : await creationsStore.createCreation(submitAgentId, {
              title: resolvedTitle,
              kind: kindVal,
              ...(categoryVal ? { category: categoryVal } : {}),
              prompt: effectivePrompt || undefined,
              rawFiles: filesToSend,
              celestial: celestialVal,
              importKey: resumeState.attemptKey,
            });
        if (!isStillCurrent()) return;
        const created = res?.creation || res;
        // Store completed IDs even if the launcher is no longer mounted. Do
        // not clear a hidden draft or auto-navigate when the user returns.
        if (!canOpenAfterIgnite || creationsStore.openActivationSeq !== startSeq) {
          Object.assign(resumeState, {
            projectId: res?.requestedProjectId || res?.projectId || resumeState.projectId,
            creationId: created?.id || resumeState.creationId,
            sessionId: res?.sessionId || created?.sessionId || resumeState.sessionId,
          });
          return;
        }
        const currentDraft = creationsStore.igniteDraft;
        const snapshot = res?._submittedSnapshot;
        const actuallySubmittedFiles = new Set(Array.isArray(snapshot?.files) ? snapshot.files.map(Vue.toRaw) : []);
        // Legacy create responses have no snapshot. A deduplicated ACK does
        // not confirm ingestion of any files sent by the retry.
        if (res && !Object.hasOwn(res, '_submittedSnapshot') && !res.deduplicated && !created?.deduplicated) {
          for (const file of filesToSend) actuallySubmittedFiles.add(Vue.toRaw(file));
        }
        currentDraft.pendingFiles = currentDraft.pendingFiles.filter(f => !actuallySubmittedFiles.has(Vue.toRaw(f)));
        if (sourceDirsToSend.length) {
          currentDraft.pendingSourceDirs = (currentDraft.pendingSourceDirs || []).filter(d => !sourceDirsToSend.includes(d));
        }
        if (String(currentDraft.rootDir || '').trim() === manualRootDirVal && manualRootDirVal) {
          currentDraft.rootDir = '';
        }
        creationsStore.resetIgniteResume();

        if (res?.initialTurnError) {
          emit('toast', res.initialTurnError);
        }
        if (res?.projectWarning) {
          emit('toast', res.projectWarning);
        }
        const persistedTitle = snapshot ? currentDraft.title.trim() : currentDraft.title;
        if (persistedTitle === (snapshot?.title ?? submittedTitle)
          || (snapshot && persistedTitle === created?.title)) {
          currentDraft.title = '';
        }
        const currentPromptVal = snapshot ? currentDraft.prompt.trim() : currentDraft.prompt;
        if (currentPromptVal === (snapshot?.prompt ?? submittedPrompt)
          || (snapshot && currentPromptVal === promptText && snapshot.rawPrompt === effectivePrompt)) {
          currentDraft.prompt = '';
        }
        if (currentDraft.celestial === (snapshot ? snapshot.celestial : submittedCelestial)) {
          currentDraft.celestial = null;
        }
        const hasRemainingAttachments = currentDraft.pendingFiles.length > 0;
        if (hasRemainingAttachments) {
          currentDraft.open = true;
          // Locale dictionaries are outside the scope of this fix.
          emit('toast', getLocale() === 'zh-CN'
            ? '未上传的附件已保留在创作栏中。'
            : 'Unuploaded attachments were kept in the Ignite dock.');
        } else if (!currentDraft.title.trim() && !currentDraft.prompt.trim()) {
          currentDraft.open = false;
        }
        currentDraft.error = null;

        if (
          created
          && created.id
          && props.visible
          && isStillCurrent()
          && creationsStore.openActivationSeq === startSeq
        ) {
          emit('open-creation', {
            agentId: submitAgentId,
            creationId: created.id,
            sessionId: res?.sessionId || created.sessionId || undefined,
            rootDir: res?.rootDir || created.rootDir || undefined,
            mode: 'studio',
            promptToSend: snapshot?.prompt ?? promptText,
            ...(hasRemainingAttachments ? { keepIgniteDockOpen: true } : {}),
          });
        }
      } catch (err) {
        if (!isStillCurrent()) return;
        resumeState.projectId = err?.partialProjectId || resumeState.projectId;
        resumeState.creationId = err?.partialCreation?.id || err?.partialCreationId || resumeState.creationId;
        resumeState.sessionId = err?.clearSessionCheckpoint ? '' : (err?.partialSessionId || resumeState.sessionId);
        resumeState.projectAttempted = err?.projectAttempted ?? resumeState.projectAttempted;
        resumeState.sessionAttempted = err?.sessionAttempted ?? resumeState.sessionAttempted;
        resumeState.baselineProjectIds = err?.baselineProjectIds ?? resumeState.baselineProjectIds;
        resumeState.baselineSessionIds = err?.baselineSessionIds ?? resumeState.baselineSessionIds;
        resumeState.importedSourceDirs = err?.partialImportedSourceDirs ?? resumeState.importedSourceDirs;
        resumeState.importedFolders = err?.partialImportedFolders ?? resumeState.importedFolders;
        resumeState.rejectedSessionIds = err?.rejectedSessionIds ?? resumeState.rejectedSessionIds;
        creationsStore.igniteDraft.error = err?.message || 'Failed to ignite creation';
      } finally {
        creationsStore.finishIgniteAttempt(myAttemptId);
        if (activeIgniteAttemptId === myAttemptId) activeIgniteAttemptId = null;
      }
    }

    async function confirmAndDelete(item) {
      if (!item || !item.id || !canMutateSelectedAgent.value) return;
      const agentId = item.agentId || creationsStore.selectedAgentId;
      const title = item.title || item.id;
      const confirmed = typeof window !== 'undefined'
        ? window.confirm(t('creation.inspector.confirmDelete', { title }))
        : true;
      if (!confirmed) return;

      try {
        await creationsStore.deleteCreation(agentId, item.id);
      } catch (err) {
        emit('toast', err?.message || 'Delete failed');
      }
    }

    // Window keyboard shortcuts (⌘K search, Escape close inspector) & full-galaxy drag/drop
    function hasFiles(e) {
      const types = e?.dataTransfer?.types;
      if (!types) return false;
      return Array.from(types).includes('Files');
    }

    function onWindowDragEnter(e) {
      if (!props.visible || creationsStore.activeCreation || !hasFiles(e)) return;
      e.preventDefault();
      dragDepth += 1;
      isDraggingFiles.value = true;
    }

    function onWindowDragOver(e) {
      if (!props.visible || creationsStore.activeCreation || !hasFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    }

    function onWindowDragLeave(e) {
      if (!props.visible || creationsStore.activeCreation) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) isDraggingFiles.value = false;
    }

    function onWindowDrop(e) {
      if (!props.visible || creationsStore.activeCreation || !hasFiles(e)) return;
      e.preventDefault();
      dragDepth = 0;
      isDraggingFiles.value = false;
      if (canMutateSelectedAgent.value) {
        appendPendingFiles(e.dataTransfer?.files);
        Vue.nextTick(() => igniteInputRef.value?.focus?.());
      }
    }

    function focusSearch() {
      searchInputRef.value?.focus?.();
    }

    Vue.onMounted(() => {
      window.addEventListener('dragenter', onWindowDragEnter);
      window.addEventListener('dragover', onWindowDragOver);
      window.addEventListener('dragleave', onWindowDragLeave);
      window.addEventListener('drop', onWindowDrop);
      window.addEventListener('workbench-message', handleIgniteFolderPickerMessage);
    });

    Vue.onBeforeUnmount(() => {
      // Release this component's submission lock on unmount while preserving
      // the attempt key and checkpoints in Pinia. A remount can join the same
      // in-flight workspace creation without letting this instance navigate.
      canOpenAfterIgnite = false;
      closeIgniteFolderPicker();
      releaseIgniteAttempt();
      window.removeEventListener('dragenter', onWindowDragEnter);
      window.removeEventListener('dragover', onWindowDragOver);
      window.removeEventListener('dragleave', onWindowDragLeave);
      window.removeEventListener('drop', onWindowDrop);
      window.removeEventListener('workbench-message', handleIgniteFolderPickerMessage);
    });

    return {
      creationsStore,
      kindFilters: KIND_FILTERS,
      igniteKinds: IGNITE_KINDS,
      starterExamples: STARTER_EXAMPLES,
      searchInputRef,
      igniteInputRef,
      fileInputRef,
      isDraggingFiles,
      legacyBookmarks,
      importingLegacy,
      igniteProjectSelection,
      igniteNewProjectName,
      igniteSessionMode,
      igniteExistingSessionId,
      igniteAgentOptions,
      igniteProjectOptions,
      igniteSessionModeOptions,
      igniteExistingSessionOptions,
      igniteInheritedWorkDir,
      igniteFolderBaseName,
      canBrowseIgniteFolder,
      canImportIgniteSourceFolder,
      igniteFolderPickerOpen,
      igniteFolderPickerState,
      openIgniteFolderPicker,
      closeIgniteFolderPicker,
      loadIgniteFolderPickerDir,
      igniteFolderPickerEditPath,
      confirmIgniteFolderPicker,
      removePendingSourceDir,
      activeIgniteKindId,
      selectIgniteKind,
      selectedAgent,
      availableProjects,
      agentSessions,
      agentState,
      filteredCreations,
      isUnsupportedAgent,
      canMutateSelectedAgent,
      inspectedCreation,
      inspectorAgentDisplayName,
      inspectorProjectName,
      inspectorSessionLabel,
      isIgniteExpanded,
      canSubmitIgnite,
      showGalaxyEmptyState,
      formatAgentDisplayName,
      tOr,
      formatShortDirPath,
      projectNameFor,
      displayStatusFor,
      dismissLegacyBookmarks,
      importLegacyBookmarks,
      selectAgent,
      defaultModeFor,
      openCreationItem,
      closeInspector,
      formatCount,
      applyStarterExample,
      triggerFilePicker,
      onFilePicked,
      removePendingFile,
      submitIgnite,
      confirmAndDelete,
      focusSearch,
    };
  },
};
