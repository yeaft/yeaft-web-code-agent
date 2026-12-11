/**
 * CreationCreateModal — Shared modal for creating a folder-level Creation Workspace.
 *
 * Uses Yeaft's native `.modal-overlay` + `.modal` shell with fixed header/footer
 * and scrollable body. Allows choosing Agent, Project (existing or inline new),
 * Session mode (new recommended or link existing), Title, Kind, optional Folder
 * Path, optional Initial Prompt, and optional Source Files.
 */
import { useChatStore } from '../../stores/chat.js';
import { useSessionsStore } from '../../stores/sessions.js';
import {
  creationSessionsForAgent,
  newCreationAttemptKey,
  useCreationsStore,
} from '../../stores/creations.js';
import {
  CREATION_CATEGORIES,
  DEFAULT_STUDY_OPTIONS,
  appendImportedSourcesToPrompt,
  buildStudyCreationPrompt,
  defaultKindForCategory,
  inferCategoryFromKind,
} from '../../utils/creation-categories.js';
import { getLocale } from '../../utils/i18n.js';
import NavigationIcon from '../NavigationIcon.js';
import ModernSelect from '../ModernSelect.js';
import FolderPickerDialog from '../FolderPickerDialog.js';

export const CREATION_KINDS = Object.freeze([
  { id: 'book', labelKey: 'creation.kind.book', fallback: 'Book', swatchClass: 'is-book' },
  { id: 'deck', labelKey: 'creation.kind.deck', fallback: 'Deck', swatchClass: 'is-deck' },
  { id: 'gallery', labelKey: 'creation.kind.gallery', fallback: 'Gallery', swatchClass: 'is-gallery' },
  { id: 'video', labelKey: 'creation.kind.video', fallback: 'Video', swatchClass: 'is-video' },
]);

/**
 * Strip `user_<digits>_<rand>:` prefixes when falling back to raw Agent IDs.
 * @param {string} id
 * @returns {string}
 */
export function shortAgentLabel(id) {
  const raw = String(id || '').trim();
  if (!raw) return '';
  return raw.replace(/^user_[^:]+:/, '') || raw;
}

function formatFileSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function folderBaseName(dirPath) {
  const parts = String(dirPath || '').trim().replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || 'folder';
}

function formatSourcesSubdir(dirPath) {
  const trimmed = String(dirPath || '').trim().replace(/[\\/]+$/, '');
  if (!trimmed) return 'sources/';
  const sep = trimmed.includes('\\') && !trimmed.includes('/') ? '\\' : '/';
  return `${trimmed}${sep}sources${sep}`;
}

export default {
  name: 'CreationCreateModal',
  components: { NavigationIcon, ModernSelect, FolderPickerDialog },
  props: {
    visible: { type: Boolean, default: true },
    initialAgentId: { type: String, default: '' },
    initialProjectId: { type: String, default: '' },
    initialSessionId: { type: String, default: '' },
    initialSessionMode: { type: String, default: 'new' },
    initialKind: { type: String, default: 'book' },
    initialCategory: { type: String, default: '' },
    initialTitle: { type: String, default: '' },
    initialRootDir: { type: String, default: '' },
    initialPrompt: { type: String, default: '' },
    initialFiles: { type: Array, default: () => [] },
    celestial: { type: Object, default: null },
  },
  emits: ['close', 'created'],
  template: `
    <Teleport to="body">
      <div
        v-if="visible"
        class="modal-overlay creation-create-overlay"
        :class="{ 'cosmos-settings-surface': Boolean(planetTheme) }"
        :data-planet-theme="planetTheme || undefined"
        role="dialog"
        aria-modal="true"
        :aria-label="tr('creation.create.modalTitle', 'New Creation')"
        @click.self="onBackdropClick"
        @keydown.esc.stop="requestClose"
      >
        <div class="modal creation-create-modal" ref="modalEl">
          <header class="creation-create-header">
            <div class="creation-create-heading">
              <h2>{{ tr('creation.create.modalTitle', 'New Creation') }}</h2>
              <p class="creation-create-subtitle">{{ tr('creation.create.modalDesc', 'Create a folder-backed workspace for documents, images, and videos.') }}</p>
            </div>
            <button
              type="button"
              class="btn-ghost creation-create-close"
              :disabled="submitting"
              :aria-label="tr('common.close', 'Close')"
              @click="requestClose"
            >
              <NavigationIcon name="close" :size="18" />
            </button>
          </header>

          <form class="creation-create-form" @submit.prevent="handleSubmit">
            <div class="creation-create-body">
              <div v-if="errorMessage || projectNameError" class="creation-create-error" role="alert">
                {{ errorMessage || projectNameError }}
              </div>

              <!-- Title -->
              <div class="creation-create-field">
                <label class="creation-create-label" for="creation-create-title">
                  {{ tr('creation.create.titleLabel', 'Title') }}
                  <span class="creation-create-required" aria-hidden="true">*</span>
                </label>
                <input
                  id="creation-create-title"
                  ref="titleInputRef"
                  v-model.trim="form.title"
                  type="text"
                  class="creation-create-input"
                  maxlength="120"
                  autocomplete="off"
                  :disabled="submitting"
                  :placeholder="form.category === 'study'
                    ? tr('creation.study.titlePlaceholder', 'e.g. Distributed Consensus Deep-Dive')
                    : tr('creation.create.titlePlaceholder', 'e.g. Q4 Product Launch Deck')"
                />
              </div>

              <!-- Category (8-category registry) -->
              <div class="creation-create-field">
                <span class="creation-create-label">{{ tr('creation.create.categoryLabel', 'Category') }}</span>
                <div class="creation-create-category-grid" role="radiogroup" :aria-label="tr('creation.create.categoryLabel', 'Category')">
                  <button
                    v-for="cat in categories"
                    :key="cat.id"
                    type="button"
                    role="radio"
                    class="creation-create-category-card"
                    :class="{ active: form.category === cat.id }"
                    :aria-checked="form.category === cat.id"
                    :disabled="submitting"
                    @click="selectCategory(cat.id)"
                  >
                    <span class="creation-create-category-head">
                      <span class="creation-kind-swatch" :class="cat.swatchClass" aria-hidden="true"></span>
                      <span class="creation-create-category-title">{{ tr(cat.labelKey, cat.id) }}</span>
                    </span>
                    <span class="creation-create-category-desc">{{ tr(cat.descKey, '') }}</span>
                  </button>
                </div>
              </div>

              <!-- Study Mode Capabilities -->
              <div v-if="form.category === 'study'" class="creation-create-field creation-study-options-box">
                <span class="creation-create-label">{{ tr('creation.study.optionsLabel', 'AI Study Material Capabilities') }}</span>
                <div class="creation-study-chips" role="group" :aria-label="tr('creation.study.optionsLabel', 'AI Study Material Capabilities')">
                  <button
                    v-for="opt in studyOptionDefs"
                    :key="opt.key"
                    type="button"
                    class="creation-study-chip"
                    :class="{ active: form.studyOptions[opt.key] }"
                    :aria-pressed="form.studyOptions[opt.key] ? 'true' : 'false'"
                    :disabled="submitting"
                    @click="form.studyOptions[opt.key] = !form.studyOptions[opt.key]"
                  >
                    <span class="creation-study-chip-check" aria-hidden="true">{{ form.studyOptions[opt.key] ? '✓' : '+' }}</span>
                    <span>{{ tr(opt.labelKey, opt.fallback) }}</span>
                  </button>
                </div>
              </div>

              <!-- Working Directory (Session Path — Single Source of Truth) -->
              <div class="creation-create-field">
                <div class="creation-create-label-row">
                  <label class="creation-create-label" for="creation-create-folder">
                    {{ tr('creation.create.folderLabel', 'Working Directory (Session Path)') }}
                  </label>
                  <span v-if="inheritedSessionWorkDir" class="creation-folder-inherited-badge">
                    {{ tr('creation.create.folderInheritedBadge', 'Inherited from Session') }}
                  </span>
                </div>
                <div class="workdir-input-group creation-folder-input-group">
                  <input
                    v-if="inheritedSessionWorkDir"
                    id="creation-create-folder"
                    :value="inheritedSessionWorkDir"
                    type="text"
                    class="creation-create-input creation-create-mono is-inherited"
                    readonly
                    disabled
                  />
                  <input
                    v-else
                    id="creation-create-folder"
                    v-model.trim="form.rootDir"
                    type="text"
                    class="creation-create-input creation-create-mono"
                    autocomplete="off"
                    :disabled="submitting || workspaceLockedForRetry"
                    :placeholder="tr('creation.create.folderPlaceholder', 'Leave blank to auto-create inside Agent workspace')"
                  />
                  <button
                    type="button"
                    class="workdir-browse-btn creation-folder-browse-btn"
                    :disabled="submitting || workspaceLockedForRetry || !canBrowseFolder || Boolean(inheritedSessionWorkDir)"
                    :title="tr('modal.newConv.browse', 'Browse folder')"
                    :aria-label="tr('modal.newConv.browse', 'Browse folder')"
                    @click="openFolderPicker('rootDir')"
                  >
                    <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
                      <path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
                    </svg>
                  </button>
                </div>
                <p v-if="inheritedSessionWorkDir" class="creation-create-hint">
                  {{ tr('creation.create.folderInheritedHint', 'Linked to an existing Session; uploaded and imported sources will go into its sources/ folder.') }}
                </p>
                <p v-else-if="form.rootDir" class="creation-create-hint">
                  {{ tr('creation.create.folderCustomHint', 'Session and outputs will live here; uploaded and imported references will be placed in {path}.', { path: formatSourcesSubdir(form.rootDir) }) }}
                </p>
                <p v-else class="creation-create-hint">
                  {{ tr('creation.create.folderAutoHint', 'Session, generated documents, and reference sources (sources/) are all stored in this workspace.') }}
                </p>
              </div>

              <!-- Optional Initial Prompt & Reference Sources (all stored under sources/) -->
              <div class="creation-create-field">
                <label class="creation-create-label" for="creation-create-prompt">
                  {{ tr('creation.create.promptLabel', 'Initial Prompt (optional)') }}
                </label>
                <textarea
                  id="creation-create-prompt"
                  v-model="form.prompt"
                  class="creation-create-textarea creation-create-textarea-compact"
                  rows="2"
                  :disabled="submitting"
                  :placeholder="form.category === 'study'
                    ? tr('creation.study.promptPlaceholder', 'Describe the topic, your background, or goals...')
                    : tr('creation.create.promptPlaceholder', 'Describe what to draft, illustrate, or assemble...')"
                ></textarea>

                <div class="creation-sources-actions">
                  <div
                    class="creation-dropzone creation-dropzone-compact"
                    role="button"
                    :tabindex="(submitting || workspaceLockedForRetry) ? -1 : 0"
                    :aria-disabled="submitting || workspaceLockedForRetry"
                    :class="{ 'is-dragover': dragOver && !workspaceLockedForRetry, 'is-disabled': submitting || workspaceLockedForRetry }"
                    @dragover.prevent="onDropzoneDragOver"
                    @dragleave="dragOver = false"
                    @drop.prevent="onFileDrop"
                    @click="triggerFilePicker"
                    @keydown.enter.prevent="triggerFilePicker"
                    @keydown.space.prevent="triggerFilePicker"
                  >
                    <input
                      ref="fileInputRef"
                      type="file"
                      multiple
                      class="creation-hidden-file-input"
                      :disabled="submitting || workspaceLockedForRetry"
                      @change="onFileInputChange"
                    />
                    <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
                      <path fill="currentColor" d="M19.35 10.04A7.49 7.49 0 0012 4C9.11 4 6.6 5.64 5.35 8.04A5.994 5.994 0 000 14c0 3.31 2.69 6 6 6h13c2.76 0 5-2.24 5-5 0-2.64-2.05-4.78-4.65-4.96zM14 13v4h-4v-4H7l5-5 5 5h-3z" />
                    </svg>
                    <span>{{ tr('creation.create.dropFilesHint', 'Drop files here or click to browse') }}</span>
                  </div>

                  <button
                    type="button"
                    class="creation-import-folder-btn"
                    :disabled="submitting || !canImportSourceFolder"
                    @click="openFolderPicker('sourceDir')"
                  >
                    <svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true">
                      <path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
                      <path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" d="M12 11v5M9.5 13.5h5" />
                    </svg>
                    <span>{{ tr('creation.create.importFolderBtn', 'Import local folder') }}</span>
                  </button>
                </div>

                <p class="creation-create-hint">
                  {{ tr('creation.create.importFolderHint', 'Uploaded files and imported local folders are copied safely into <workspace>/sources/ without modifying the originals.') }}
                </p>

                <p v-if="workspaceCommitted" class="creation-create-hint" role="status">
                  {{ tr('creation.create.workspaceCommittedHint', 'Workspace folder and initial files are already saved; retry will finish linking Session and Project.') }}
                </p>
                <p v-else-if="workspaceOutcomePending" class="creation-create-hint" role="status">
                  {{ tr('creation.create.workspacePendingHint', 'Workspace creation outcome is pending confirmation; retry will reconcile the original folder and files.') }}
                </p>

                <ul v-if="form.sourceDirs.length > 0 || form.files.length > 0" class="creation-file-list">
                  <li v-for="(dir, idx) in form.sourceDirs" :key="'dir-' + dir" class="creation-file-item is-source-dir">
                    <svg class="creation-file-dir-icon" viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
                      <path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
                    </svg>
                    <span class="creation-file-name creation-create-mono" :title="dir">{{ dir }}</span>
                    <span class="creation-file-target-badge">{{ tr('creation.create.importFolderTarget', 'Copy to sources/{name}/', { name: folderBaseName(dir) }) }}</span>
                    <button
                      type="button"
                      class="creation-file-remove"
                      :disabled="submitting || isSourceDirLocked(dir)"
                      :aria-label="tr('common.remove', 'Remove') + ' ' + dir"
                      @click="removeSourceDir(idx)"
                    >
                      <NavigationIcon name="close" :size="14" />
                    </button>
                  </li>
                  <li v-for="(file, idx) in form.files" :key="file.name + '-' + idx" class="creation-file-item">
                    <span class="creation-file-name" :title="file.name">{{ file.name }}</span>
                    <span class="creation-file-size">{{ formatFileSize(file.size) }}</span>
                    <button
                      type="button"
                      class="creation-file-remove"
                      :disabled="submitting || workspaceLockedForRetry"
                      :aria-label="tr('common.remove', 'Remove') + ' ' + file.name"
                      @click="removeFile(idx)"
                    >
                      <NavigationIcon name="close" :size="14" />
                    </button>
                  </li>
                </ul>
              </div>

              <!-- Compact Collapsible Settings Bar -->
              <div class="creation-create-settings-bar" :class="{ 'is-expanded': settingsExpanded }">
                <div class="creation-create-settings-summary">
                  <span class="creation-create-settings-text" :title="settingsSummaryText">
                    {{ settingsSummaryText }}
                  </span>
                  <button
                    type="button"
                    class="creation-create-settings-toggle"
                    :aria-expanded="settingsExpanded"
                    @click="settingsExpanded = !settingsExpanded"
                  >
                    <span>{{ settingsExpanded ? tr('creation.create.hideSettings', 'Hide settings') : tr('creation.create.adjustSettings', 'Adjust') }}</span>
                    <svg class="creation-collapse-caret" :class="{ open: settingsExpanded }" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
                      <path fill="currentColor" d="M5.5 3.5L10 8l-4.5 4.5z" />
                    </svg>
                  </button>
                </div>

                <div v-show="settingsExpanded" class="creation-create-settings-panel">
                  <!-- Agent & Project Row -->
                  <div class="creation-create-row-2">
                    <div class="creation-create-field">
                      <label class="creation-create-label">
                        {{ tr('creation.create.agent', 'Agent') }}
                      </label>
                      <ModernSelect
                        id="creation-create-agent"
                        v-model="form.agentId"
                        :options="agentSelectOptions"
                        :disabled="submitting || agentOptions.length === 0"
                        :placeholder="tr('creation.create.noAgents', 'No agents available')"
                        :empty-text="tr('creation.create.noAgents', 'No agents available')"
                        :aria-label="tr('creation.create.agent', 'Agent')"
                        menu-class="creation-create-select-menu"
                      />
                      <p v-if="!hasEligibleAgent" class="creation-create-hint is-warning" role="status">
                        {{ tr('creation.create.noEligibleAgent', 'No online Agent with Creations support is available.') }}
                      </p>
                    </div>

                    <div class="creation-create-field">
                      <div class="creation-create-label-row">
                        <label class="creation-create-label" :for="form.creatingProject ? 'creation-create-project' : undefined">
                          {{ tr('creation.create.project', 'Project') }}
                        </label>
                        <button
                          type="button"
                          class="creation-create-inline-toggle"
                          :disabled="submitting"
                          @click="toggleNewProject"
                        >
                          {{ form.creatingProject ? tr('creation.create.selectExistingProject', 'Choose existing') : '+ ' + tr('creation.create.newProject', 'New Project') }}
                        </button>
                      </div>
                      <input
                        v-if="form.creatingProject"
                        id="creation-create-project"
                        ref="newProjectInputRef"
                        v-model.trim="form.newProjectName"
                        type="text"
                        class="creation-create-input"
                        maxlength="80"
                        autocomplete="off"
                        :disabled="submitting"
                        :placeholder="tr('creation.create.newProjectPlaceholder', 'New project name')"
                      />
                      <ModernSelect
                        v-else
                        id="creation-create-project"
                        v-model="form.projectId"
                        :options="projectSelectOptions"
                        :searchable="projectSelectOptions.length > 6"
                        :disabled="submitting"
                        :placeholder="tr('creation.create.noProject', 'No Project')"
                        :empty-text="tr('creation.create.noProject', 'No Project')"
                        :aria-label="tr('creation.create.project', 'Project')"
                        menu-class="creation-create-select-menu"
                      />
                    </div>
                  </div>

                  <!-- Session Mode -->
                  <div class="creation-create-field">
                    <span class="creation-create-label">{{ tr('creation.create.session', 'Session') }}</span>
                    <div class="creation-session-mode-toggle" role="radiogroup" :aria-label="tr('creation.create.session', 'Session')">
                      <button
                        type="button"
                        role="radio"
                        class="creation-mode-btn"
                        :class="{ active: form.sessionMode === 'new' }"
                        :aria-checked="form.sessionMode === 'new'"
                        :disabled="submitting"
                        @click="form.sessionMode = 'new'"
                      >
                        {{ tr('creation.create.newSessionRecommended', 'Create new Session (recommended)') }}
                      </button>
                      <button
                        type="button"
                        role="radio"
                        class="creation-mode-btn"
                        :class="{ active: form.sessionMode === 'existing' }"
                        :aria-checked="form.sessionMode === 'existing'"
                        :disabled="submitting"
                        @click="form.sessionMode = 'existing'"
                      >
                        {{ tr('creation.create.linkExistingSession', 'Link existing Session') }}
                      </button>
                    </div>

                    <p v-if="form.sessionMode === 'new'" class="creation-create-hint">
                      {{ tr('creation.create.newSessionOnlineHint', 'Creating a new Yeaft Session requires an online Agent connection.') }}
                    </p>

                    <div v-if="form.sessionMode === 'existing'" class="creation-existing-session-wrap">
                      <ModernSelect
                        id="creation-create-session"
                        v-model="form.existingSessionId"
                        :options="existingSessionSelectOptions"
                        :searchable="existingSessionSelectOptions.length > 6"
                        :disabled="submitting || existingSessionOptions.length === 0"
                        :placeholder="tr('creation.create.selectSession', 'Select existing Session')"
                        :empty-text="tr('creation.create.noExistingSessions', 'No sessions on this Agent')"
                        :aria-label="tr('creation.create.selectSession', 'Select existing Session')"
                        menu-class="creation-create-select-menu"
                      />
                    </div>
                  </div>
                </div>
              </div>
            </div>

            <footer class="creation-create-footer">
              <button
                type="button"
                class="btn-secondary"
                :disabled="submitting"
                @click="requestClose"
              >
                {{ tr('common.cancel', 'Cancel') }}
              </button>
              <button
                v-if="unassignedResult"
                type="button"
                class="btn-secondary"
                :disabled="submitting"
                @click="continueWithoutProject"
              >
                {{ tr('common.open', 'Open') }} — {{ tr('creation.create.noProject', 'No Project') }}
              </button>
              <button
                type="submit"
                class="btn-primary"
                :disabled="!canSubmit"
              >
                <span v-if="submitting">{{ tr('creation.create.creating', 'Creating…') }}</span>
                <span v-else>{{ tr('creation.create.submit', 'Create Creation') }}</span>
              </button>
            </footer>
          </form>
        </div>

        <FolderPickerDialog
          v-if="folderPickerOpen"
          :state="folderPickerState"
          @navigate="loadFolderPickerDir"
          @edit-path="folderPickerEditPath"
          @confirm="confirmFolderPicker"
          @close="closeFolderPicker"
        />
      </div>
    </Teleport>
  `,
  setup(props, { emit }) {
    const chatStore = useChatStore();
    const sessionsStore = useSessionsStore();
    const creationsStore = useCreationsStore();
    const instance = Vue.getCurrentInstance();
    const planetTheme = typeof Vue.inject === 'function'
      ? Vue.inject('cosmosSettingsPlanet', null)
      : null;

    const tr = (key, fallback, params) => {
      const translated = instance?.proxy?.$t?.(key, params);
      let text = (translated && translated !== key) ? translated : (fallback || key);
      if (params && typeof params === 'object') {
        for (const [k, v] of Object.entries(params)) {
          text = text.replaceAll(`{${k}}`, String(v ?? ''));
        }
      }
      return text;
    };

    const modalEl = Vue.ref(null);
    const titleInputRef = Vue.ref(null);
    const newProjectInputRef = Vue.ref(null);
    const fileInputRef = Vue.ref(null);

    const submitting = Vue.ref(false);
    const errorMessage = Vue.ref('');
    const dragOver = Vue.ref(false);
    const folderExpanded = Vue.ref(Boolean(props.initialRootDir));
    const settingsExpanded = Vue.ref(false);
    const resumeState = Vue.ref(null);
    const unassignedResult = Vue.ref(null);
    const resetResumeState = () => {
      resumeState.value = null;
      unassignedResult.value = null;
    };

    const resolveInitialCategory = () => {
      const cat = String(props.initialCategory || '').trim();
      if (cat && CREATION_CATEGORIES.some((c) => c.id === cat)) return cat;
      return inferCategoryFromKind(props.initialKind);
    };

    const initialCat = resolveInitialCategory();

    const studyOptionDefs = [
      { key: 'deepResearch', labelKey: 'creation.study.option.deepResearch', fallback: 'Deep research' },
      { key: 'framework', labelKey: 'creation.study.option.framework', fallback: 'Framework & chapters' },
      { key: 'examples', labelKey: 'creation.study.option.examples', fallback: 'Worked examples' },
      { key: 'qa', labelKey: 'creation.study.option.qa', fallback: 'Practice Q&A' },
    ];

    const form = Vue.reactive({
      agentId: props.initialAgentId || '',
      projectId: props.initialProjectId || '',
      creatingProject: false,
      newProjectName: '',
      sessionMode: props.initialSessionMode === 'existing' ? 'existing' : 'new',
      existingSessionId: props.initialSessionId || '',
      title: props.initialTitle || '',
      category: initialCat,
      kind: CREATION_KINDS.some(k => k.id === props.initialKind) ? props.initialKind : defaultKindForCategory(initialCat),
      rootDir: props.initialRootDir || '',
      prompt: props.initialPrompt || '',
      files: Array.isArray(props.initialFiles) ? [...props.initialFiles] : [],
      sourceDirs: [],
      studyOptions: { ...DEFAULT_STUDY_OPTIONS },
    });

    const selectCategory = (categoryId) => {
      form.category = categoryId;
      form.kind = defaultKindForCategory(categoryId);
    };

    const agentOptions = Vue.computed(() => {
      const rawAgents = Array.isArray(chatStore.agents) ? chatStore.agents : [];
      const mapped = rawAgents.map(ag => {
        const caps = Array.isArray(ag.capabilities) ? ag.capabilities : [];
        // A Creation is only usable where the Agent can open its workspace files.
        const hasCreationCap = caps.includes('creations') && caps.includes('creation_workbench_files');
        const hasImportFolderCap = caps.includes('creation_import_source_folder');
        const online = Boolean(ag.online);
        return {
          id: ag.id,
          label: (ag.name && String(ag.name).trim()) || shortAgentLabel(ag.id),
          online,
          hasCreationCap,
          hasImportFolderCap,
          eligible: online && hasCreationCap,
        };
      });
      // Online Creation-capable first, then other online, then offline
      mapped.sort((a, b) => {
        if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
        if (a.online !== b.online) return a.online ? -1 : 1;
        if (a.hasCreationCap !== b.hasCreationCap) return a.hasCreationCap ? -1 : 1;
        return a.label.localeCompare(b.label);
      });
      return mapped;
    });

    const hasEligibleAgent = Vue.computed(() => (
      agentOptions.value.some(a => a.eligible)
    ));

    const pickDefaultAgentId = () => {
      const list = agentOptions.value;
      if (list.length === 0) return '';
      if (props.initialAgentId && list.some(a => a.id === props.initialAgentId && a.eligible)) {
        return props.initialAgentId;
      }
      if (chatStore.currentAgent && list.some(a => a.id === chatStore.currentAgent && a.eligible)) {
        return chatStore.currentAgent;
      }
      const firstEligible = list.find(a => a.eligible);
      return firstEligible ? firstEligible.id : '';
    };

    const projectOptions = Vue.computed(() => {
      const list = Array.isArray(chatStore.sessionProjects) ? chatStore.sessionProjects : [];
      return list
        .filter(p => p && p.id)
        .map(p => ({ id: p.id, name: p.name || p.title || p.id }));
    });

    const existingSessionOptions = Vue.computed(() => (
      creationSessionsForAgent(sessionsStore, form.agentId)
        .map(s => ({ id: s.id, label: s.name || s.title || s.id, workDir: s.workDir || '' }))
    ));

    const selectedExistingSession = Vue.computed(() => (
      form.sessionMode === 'existing'
        ? (existingSessionOptions.value.find(s => s.id === form.existingSessionId) || null)
        : null
    ));

    const inheritedSessionWorkDir = Vue.computed(() => (
      String(selectedExistingSession.value?.workDir || '').trim()
    ));

    const effectiveRootDir = Vue.computed(() => (
      inheritedSessionWorkDir.value || form.rootDir.trim()
    ));

    const agentSelectOptions = Vue.computed(() => agentOptions.value.map((ag) => ({
      value: ag.id,
      label: ag.label,
      disabled: !ag.eligible,
      badge: !ag.online
        ? tr('common.offline', 'offline')
        : (!ag.hasCreationCap ? tr('creation.create.noCreationsCap', 'unsupported') : ''),
    })));

    const projectSelectOptions = Vue.computed(() => [
      { value: '', label: tr('creation.create.noProject', 'No Project') },
      ...projectOptions.value.map((proj) => ({ value: proj.id, label: proj.name })),
    ]);

    const existingSessionSelectOptions = Vue.computed(() => (
      existingSessionOptions.value.map((sess) => ({ value: sess.id, label: sess.label }))
    ));

    // Shared Agent work-directory picker (same list_directory protocol as SessionCreateModal)
    const folderPickerOpen = Vue.ref(false);
    const folderPickerPurpose = Vue.ref('rootDir'); // 'rootDir' | 'sourceDir'
    const folderPickerPath = Vue.ref('');
    const folderPickerDraft = Vue.ref('');
    const folderPickerEntries = Vue.ref([]);
    const folderPickerLoading = Vue.ref(false);
    const folderPickerLoaded = Vue.ref(false);
    const folderPickerLoadedAgentId = Vue.ref(null);
    const folderPickerError = Vue.ref('');
    const folderPickerErrorDetail = Vue.ref('');
    let folderPickerTimer = null;
    let folderPickerRequestId = null;
    let folderPickerRequestAgentId = null;
    let folderPickerRequestSeq = 0;

    const canBrowseFolder = Vue.computed(() => (
      Boolean(form.agentId && selectedAgentOption.value?.online && typeof chatStore?.sendWsMessage === 'function')
    ));

    const canImportSourceFolder = Vue.computed(() => (
      Boolean(canBrowseFolder.value && selectedAgentOption.value?.hasImportFolderCap)
    ));

    const isSourceDirLocked = (dir) => Boolean(
      resumeState.value?.importedSourceDirs?.includes(dir)
    );

    const canConfirmFolderPicker = () => Boolean(
      folderPickerOpen.value
      && folderPickerPath.value
      && folderPickerLoaded.value
      && !folderPickerLoading.value
      && !folderPickerError.value
      && folderPickerDraft.value === folderPickerPath.value
      && folderPickerLoadedAgentId.value === form.agentId
    );

    const folderPickerState = Vue.computed(() => ({
      path: folderPickerPath.value,
      draft: folderPickerDraft.value,
      entries: folderPickerEntries.value,
      loading: folderPickerLoading.value,
      error: folderPickerError.value,
      errorDetail: folderPickerErrorDetail.value,
      canConfirm: canConfirmFolderPicker(),
    }));

    const invalidateFolderPickerRequest = () => {
      folderPickerRequestId = null;
      folderPickerRequestAgentId = null;
      if (folderPickerTimer) clearTimeout(folderPickerTimer);
      folderPickerTimer = null;
    };

    const closeFolderPicker = () => {
      folderPickerOpen.value = false;
      invalidateFolderPickerRequest();
    };

    const failFolderPicker = (error, detail = '') => {
      invalidateFolderPickerRequest();
      folderPickerLoading.value = false;
      folderPickerLoaded.value = false;
      folderPickerError.value = error;
      folderPickerErrorDetail.value = detail;
    };

    const requestFolderPickerDir = (dirPath, retry = false) => {
      const agentId = form.agentId;
      invalidateFolderPickerRequest();
      if (!agentId || typeof chatStore?.sendWsMessage !== 'function') {
        failFolderPicker('unavailable');
        return;
      }
      const reqId = `creation-folder-picker-${Date.now()}-${++folderPickerRequestSeq}`;
      folderPickerRequestId = reqId;
      folderPickerRequestAgentId = agentId;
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
          failFolderPicker('unavailable');
          return;
        }
      } catch {
        failFolderPicker('unavailable');
        return;
      }
      folderPickerTimer = setTimeout(() => {
        if (!folderPickerOpen.value || folderPickerRequestId !== reqId) return;
        if (form.agentId !== agentId) {
          failFolderPicker('unavailable');
        } else if (retry) {
          failFolderPicker('timeout');
        } else {
          requestFolderPickerDir(dirPath, true);
        }
      }, 5000);
    };

    const loadFolderPickerDir = (dirPath) => {
      const normalized = /^[a-z]:$/i.test(String(dirPath || '')) ? `${dirPath}\\` : String(dirPath || '');
      folderPickerPath.value = normalized;
      folderPickerDraft.value = normalized;
      folderPickerLoading.value = true;
      folderPickerLoaded.value = false;
      folderPickerLoadedAgentId.value = null;
      folderPickerError.value = '';
      folderPickerErrorDetail.value = '';
      folderPickerEntries.value = [];
      requestFolderPickerDir(normalized);
    };

    const openFolderPicker = (purpose = 'rootDir') => {
      if (!canBrowseFolder.value || submitting.value) return;
      if (purpose === 'rootDir' && (workspaceLockedForRetry.value || inheritedSessionWorkDir.value)) return;
      if (purpose === 'sourceDir' && !canImportSourceFolder.value) return;
      folderPickerPurpose.value = purpose === 'sourceDir' ? 'sourceDir' : 'rootDir';
      folderPickerOpen.value = true;
      const agentRecord = (Array.isArray(chatStore.agents) ? chatStore.agents : []).find((a) => a.id === form.agentId);
      const initialDir = folderPickerPurpose.value === 'rootDir'
        ? (form.rootDir.trim() || agentRecord?.workDir || '')
        : (agentRecord?.workDir || form.rootDir.trim() || '');
      loadFolderPickerDir(initialDir);
    };

    const folderPickerEditPath = (path) => {
      folderPickerDraft.value = path;
    };

    const confirmFolderPicker = () => {
      if (!canConfirmFolderPicker()) return;
      const picked = folderPickerPath.value;
      if (folderPickerPurpose.value === 'sourceDir') {
        if (picked && !form.sourceDirs.includes(picked)) {
          form.sourceDirs.push(picked);
        }
      } else {
        form.rootDir = picked;
      }
      closeFolderPicker();
    };

    const removeSourceDir = (index) => {
      const dir = form.sourceDirs[index];
      if (submitting.value || isSourceDirLocked(dir)) return;
      form.sourceDirs.splice(index, 1);
    };

    const handleFolderPickerMessage = (event) => {
      const msg = event?.detail;
      if (!msg || msg.type !== 'directory_listing' || msg.conversationId !== '_workdir_picker') return;
      if (
        !folderPickerOpen.value
        || !folderPickerRequestId
        || msg.requestId !== folderPickerRequestId
        || form.agentId !== folderPickerRequestAgentId
        || (msg.agentId != null && msg.agentId !== folderPickerRequestAgentId)
      ) return;
      if (msg.error || !Array.isArray(msg.entries) || typeof msg.dirPath !== 'string') {
        failFolderPicker('loadFailed', typeof msg.error === 'string' ? msg.error : '');
        return;
      }
      invalidateFolderPickerRequest();
      folderPickerLoading.value = false;
      folderPickerLoaded.value = true;
      folderPickerLoadedAgentId.value = form.agentId;
      folderPickerEntries.value = msg.entries
        .filter((e) => e?.type === 'directory' && typeof e.name === 'string')
        .sort((a, b) => a.name.localeCompare(b.name));
      if (folderPickerDraft.value === folderPickerPath.value) {
        folderPickerDraft.value = msg.dirPath;
      }
      folderPickerPath.value = msg.dirPath;
    };

    const projectSelection = Vue.computed(() => form.creatingProject ? '__new__' : form.projectId);
    const newProjectName = Vue.computed(() => form.creatingProject ? form.newProjectName.trim() : '');
    const projectNameError = Vue.computed(() => (
      form.creatingProject && !newProjectName.value
        ? tr('creation.create.newProjectPlaceholder', 'Enter a name for the new Project.')
        : ''
    ));

    const selectedAgentOption = Vue.computed(() => (
      agentOptions.value.find(a => a.id === form.agentId) || null
    ));

    const selectedAgentEligible = Vue.computed(() => (
      Boolean(selectedAgentOption.value?.eligible)
    ));

    const workspaceCommitted = Vue.computed(() => Boolean(resumeState.value?.creationId));
    const workspaceOutcomePending = Vue.computed(() => (
      !workspaceCommitted.value && resumeState.value?.workspaceCreateOutcome === 'ambiguous'
    ));
    const workspaceLockedForRetry = Vue.computed(() => (
      workspaceCommitted.value || workspaceOutcomePending.value
    ));

    const settingsSummaryText = Vue.computed(() => {
      const ag = selectedAgentOption.value;
      const agentLabel = ag ? ag.label : tr('creation.create.noAgents', 'No agents available');
      const projectLabel = form.creatingProject
        ? (form.newProjectName.trim() || tr('creation.create.newProject', 'New Project'))
        : (projectOptions.value.find((p) => p.id === form.projectId)?.name || tr('creation.create.noProject', 'No Project'));
      const sessionLabel = form.sessionMode === 'existing'
        ? tr('creation.create.existingSessionShort', 'Existing Session')
        : tr('creation.create.newSessionShort', 'New Session');
      return `${agentLabel} · ${projectLabel} · ${sessionLabel}`;
    });

    const shouldAutoExpandSettings = () => (
      !hasEligibleAgent.value
      || !selectedAgentOption.value?.eligible
      || Boolean(props.initialRootDir || props.initialProjectId || props.initialSessionMode === 'existing')
      || Boolean(workspaceLockedForRetry.value || unassignedResult.value || projectNameError.value)
    );

    const canSubmit = Vue.computed(() => {
      if (submitting.value) return false;
      if (!form.title.trim()) return false;
      if (!form.agentId || !selectedAgentEligible.value) return false;
      if (projectNameError.value) return false;
      if (form.sessionMode === 'existing' && !existingSessionOptions.value.some(s => s.id === form.existingSessionId)) return false;
      return true;
    });

    const syncInitialState = () => {
      const nextCat = resolveInitialCategory();
      form.agentId = pickDefaultAgentId();
      form.projectId = props.initialProjectId || '';
      form.creatingProject = false;
      form.newProjectName = '';
      form.sessionMode = props.initialSessionMode === 'existing' ? 'existing' : 'new';
      form.existingSessionId = props.initialSessionId || '';
      form.title = props.initialTitle || '';
      form.category = nextCat;
      form.kind = props.initialCategory
        ? defaultKindForCategory(nextCat)
        : (CREATION_KINDS.some(k => k.id === props.initialKind) ? props.initialKind : defaultKindForCategory(nextCat));
      form.rootDir = props.initialRootDir || '';
      form.prompt = props.initialPrompt || '';
      form.files = Array.isArray(props.initialFiles) ? [...props.initialFiles] : [];
      form.sourceDirs = [];
      form.studyOptions = { ...DEFAULT_STUDY_OPTIONS };
      closeFolderPicker();
      folderExpanded.value = Boolean(props.initialRootDir);
      settingsExpanded.value = shouldAutoExpandSettings();
      errorMessage.value = '';
      submitting.value = false;
      resetResumeState();
    };

    let previouslyFocusedEl = null;

    const captureFocus = () => {
      if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) {
        previouslyFocusedEl = document.activeElement;
      } else {
        previouslyFocusedEl = null;
      }
    };

    const restoreFocus = () => {
      const el = previouslyFocusedEl;
      previouslyFocusedEl = null;
      if (el && typeof el.focus === 'function' && el.isConnected !== false) {
        Vue.nextTick(() => {
          if (el.isConnected !== false) el.focus();
        });
      }
    };

    Vue.watch(() => props.visible, (isVisible, wasVisible) => {
      if (isVisible) {
        if (!wasVisible) captureFocus();
        syncInitialState();
        Vue.nextTick(() => titleInputRef.value?.focus());
      } else {
        resetResumeState();
        if (wasVisible) restoreFocus();
      }
    }, { immediate: true });

    Vue.watch(
      [hasEligibleAgent, selectedAgentEligible, workspaceLockedForRetry, unassignedResult, projectNameError],
      () => {
        if (!props.visible) return;
        if (
          !hasEligibleAgent.value
          || !selectedAgentEligible.value
          || workspaceLockedForRetry.value
          || Boolean(unassignedResult.value)
          || Boolean(projectNameError.value)
        ) {
          settingsExpanded.value = true;
        }
      },
    );

    Vue.watch([projectSelection, newProjectName], ([selection, name]) => {
      const state = resumeState.value;
      if (!state || (state.projectSelectionSnapshot === selection && state.newProjectNameSnapshot === name)) return;
      Object.assign(state, { projectId: '', projectAttempted: false, baselineProjectIds: [],
        projectSelectionSnapshot: selection, newProjectNameSnapshot: name });
    }, { flush: 'sync' });

    Vue.watch([() => form.sessionMode, () => form.existingSessionId], () => {
      if (resumeState.value) {
        Object.assign(resumeState.value, { sessionId: '', sessionAttempted: false, baselineSessionIds: [] });
      }
      unassignedResult.value = null;
    }, { flush: 'sync' });

    Vue.watch(() => form.agentId, (nextId, prevId) => {
      closeFolderPicker();
      if (prevId && nextId !== prevId) {
        form.rootDir = '';
      }
      form.sourceDirs = [];
      submitting.value = false;
      resetResumeState();
      errorMessage.value = '';
      if (form.sessionMode === 'existing') {
        const opts = existingSessionOptions.value;
        if (!opts.some(s => s.id === form.existingSessionId)) {
          form.existingSessionId = opts[0]?.id || '';
        }
      }
    }, { flush: 'sync' });

    Vue.watch(() => form.sessionMode, (mode) => {
      if (mode === 'existing' && !form.existingSessionId) {
        form.existingSessionId = existingSessionOptions.value[0]?.id || '';
      }
    });

    const toggleNewProject = () => {
      form.creatingProject = !form.creatingProject;
      if (form.creatingProject) {
        form.projectId = '';
        Vue.nextTick(() => newProjectInputRef.value?.focus());
      } else {
        form.newProjectName = '';
      }
    };

    const triggerFilePicker = () => {
      if (submitting.value || workspaceLockedForRetry.value) return;
      fileInputRef.value?.click();
    };

    const onDropzoneDragOver = () => {
      if (submitting.value || workspaceLockedForRetry.value) return;
      dragOver.value = true;
    };

    const addFiles = (fileList) => {
      if (workspaceLockedForRetry.value || !fileList || !fileList.length) return;
      for (const file of fileList) {
        if (!file) continue;
        const duplicate = form.files.some(
          existing => existing.name === file.name && existing.size === file.size,
        );
        if (!duplicate) form.files.push(file);
      }
    };

    const onFileInputChange = (event) => {
      if (!workspaceLockedForRetry.value) addFiles(event.target?.files);
      if (event.target) event.target.value = '';
    };

    const onFileDrop = (event) => {
      dragOver.value = false;
      if (submitting.value || workspaceLockedForRetry.value) return;
      addFiles(event.dataTransfer?.files);
    };

    const removeFile = (index) => {
      if (submitting.value || workspaceLockedForRetry.value) return;
      form.files.splice(index, 1);
    };

    const requestClose = () => {
      if (submitting.value) return;
      if (folderPickerOpen.value) {
        closeFolderPicker();
        return;
      }
      resetResumeState();
      emit('close');
    };

    const onBackdropClick = () => {
      requestClose();
    };

    const handleKeydown = (event) => {
      if (!props.visible || event.defaultPrevented) return;
      if (folderPickerOpen.value) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        requestClose();
      }
    };

    Vue.onMounted(() => {
      document.addEventListener('keydown', handleKeydown);
      window.addEventListener('workbench-message', handleFolderPickerMessage);
    });

    Vue.onUnmounted(() => {
      closeFolderPicker();
      resetResumeState();
      restoreFocus();
      document.removeEventListener('keydown', handleKeydown);
      window.removeEventListener('workbench-message', handleFolderPickerMessage);
    });

    const buildEffectivePrompt = (confirmedFolders = []) => {
      const trimmed = form.prompt.trim();
      const sourceFolders = Array.isArray(confirmedFolders)
        ? confirmedFolders.map((f) => f?.destRelPath || f?.folderName).filter(Boolean)
        : [];
      if (form.category !== 'study') {
        return appendImportedSourcesToPrompt(trimmed, { sourceFolders, locale: getLocale() });
      }
      return buildStudyCreationPrompt({
        title: form.title.trim(),
        userPrompt: trimmed,
        fileNames: form.files.map((f) => f?.name).filter(Boolean),
        sourceFolders,
        options: form.studyOptions,
        locale: getLocale(),
      });
    };

    const completeCreation = result => {
      submitting.value = false;
      resetResumeState();
      const creation = result?.creation || result || null;
      const finalPrompt = typeof result?.prompt === 'string' ? result.prompt : buildEffectivePrompt();
      emit('created', {
        agentId: result?.agentId || form.agentId,
        creation,
        category: creation?.category || form.category,
        sessionId: result?.sessionId || creation?.sessionId || (form.sessionMode === 'existing' ? form.existingSessionId : ''),
        projectId: result?.projectId ?? creation?.projectId ?? null,
        rootDir: result?.rootDir || creation?.rootDir || effectiveRootDir.value,
        prompt: finalPrompt,
      });
      emit('close');
    };

    const continueWithoutProject = () => {
      if (!submitting.value && unassignedResult.value) completeCreation(unassignedResult.value);
    };

    const shouldExpandSettingsOnSubmitError = (state, err) => (
      !form.agentId
      || !selectedAgentOption.value?.eligible
      || (form.sessionMode === 'existing' && !form.existingSessionId)
      || Boolean(
        state?.creationId
        || state?.workspaceCreateOutcome === 'ambiguous'
        || state?.projectId
        || state?.sessionId
        || state?.projectAttempted
        || state?.sessionAttempted
        || err?.workspaceCreateOutcome === 'ambiguous'
        || err?.partialCreation
        || err?.partialCreationId
        || err?.partialProjectId
        || err?.partialSessionId
      )
    );

    const handleSubmit = async () => {
      if (!canSubmit.value) return;
      if (!resumeState.value) {
        resumeState.value = {
          agentId: form.agentId,
          attemptKey: newCreationAttemptKey(),
          projectId: '',
          projectSelectionSnapshot: projectSelection.value,
          newProjectNameSnapshot: newProjectName.value,
          creationId: '',
          sessionId: '',
          workspaceCreateOutcome: 'not_sent',
          createAttempted: false,
          projectAttempted: false,
          sessionAttempted: false,
          baselineProjectIds: [],
          baselineSessionIds: [],
          importedSourceDirs: [],
          importedFolders: [],
          rejectedSessionIds: [],
        };
      }
      const state = resumeState.value;
      submitting.value = true;
      errorMessage.value = '';
      try {
        const initialPrompt = buildEffectivePrompt([]);
        const result = await creationsStore.createWorkspaceCreation({
          agentId: state.agentId,
          title: form.title.trim(),
          kind: form.kind,
          category: form.category,
          projectId: form.creatingProject ? '' : form.projectId,
          newProjectName: newProjectName.value,
          sessionMode: form.sessionMode,
          existingSessionId: form.sessionMode === 'existing' ? form.existingSessionId : '',
          rootDir: effectiveRootDir.value,
          prompt: initialPrompt,
          promptBuilder: (confirmedFolders) => buildEffectivePrompt(confirmedFolders),
          rawFiles: form.files.slice(),
          sourceDirs: form.sourceDirs.slice(),
          importedSourceDirs: state.importedSourceDirs,
          importedFolders: state.importedFolders,
          celestial: props.celestial || null,
          attemptKey: state.attemptKey,
          resumeProjectId: state.projectId || undefined,
          resumeCreationId: state.creationId || undefined,
          resumeSessionId: state.sessionId || undefined,
          createAttempted: state.createAttempted,
          projectAttempted: state.projectAttempted,
          sessionAttempted: state.sessionAttempted,
          baselineProjectIds: state.baselineProjectIds,
          baselineSessionIds: state.baselineSessionIds,
          rejectedSessionIds: state.rejectedSessionIds,
        });
        if (resumeState.value !== state) return;
        if (Array.isArray(result?.importedSourceDirs)) state.importedSourceDirs = result.importedSourceDirs;
        if (Array.isArray(result?.importedFolders)) state.importedFolders = result.importedFolders;
        const warning = result?.projectAssignError || result?.projectWarning;
        if (warning) {
          state.projectId = result.requestedProjectId || result.partialProjectId || result.projectId || state.projectId || form.projectId;
          state.creationId = result.creation?.id || state.creationId;
          state.sessionId = result.sessionId || result.creation?.sessionId || state.sessionId;
          if (state.creationId) {
            state.workspaceCreateOutcome = 'committed';
            state.createAttempted = true;
          }
          unassignedResult.value = result;
          errorMessage.value = warning.message || warning;
          settingsExpanded.value = true;
          return;
        }
        completeCreation(result);
      } catch (err) {
        if (resumeState.value !== state) return;
        state.projectId = err?.partialProjectId || state.projectId;
        state.creationId = err?.partialCreation?.id || err?.partialCreationId || state.creationId;
        state.sessionId = err?.clearSessionCheckpoint ? '' : (err?.partialSessionId || state.sessionId);
        if (state.creationId) {
          state.workspaceCreateOutcome = 'committed';
        } else if (state.workspaceCreateOutcome === 'ambiguous') {
          // Retain prior unresolved ambiguity until reconciled with a committed creationId.
          state.workspaceCreateOutcome = 'ambiguous';
        } else if (err?.workspaceCreateOutcome) {
          state.workspaceCreateOutcome = err.workspaceCreateOutcome;
        } else if (err?.createAttempted === true) {
          state.workspaceCreateOutcome = 'ambiguous';
        } else {
          state.workspaceCreateOutcome = 'not_sent';
        }
        state.createAttempted = state.workspaceCreateOutcome === 'ambiguous' || state.workspaceCreateOutcome === 'committed';
        state.projectAttempted = err?.projectAttempted ?? state.projectAttempted;
        state.sessionAttempted = err?.sessionAttempted ?? state.sessionAttempted;
        state.baselineProjectIds = err?.baselineProjectIds ?? state.baselineProjectIds;
        state.baselineSessionIds = err?.baselineSessionIds ?? state.baselineSessionIds;
        state.importedSourceDirs = err?.partialImportedSourceDirs ?? state.importedSourceDirs;
        state.importedFolders = err?.partialImportedFolders ?? state.importedFolders;
        state.rejectedSessionIds = err?.rejectedSessionIds ?? state.rejectedSessionIds;
        errorMessage.value = err?.message || tr('creation.create.failed', 'Failed to create Creation');
        if (shouldExpandSettingsOnSubmitError(state, err)) {
          settingsExpanded.value = true;
        }
      } finally {
        if (resumeState.value === state) submitting.value = false;
      }
    };

    return {
      planetTheme,
      kinds: CREATION_KINDS,
      categories: CREATION_CATEGORIES,
      modalEl,
      titleInputRef,
      newProjectInputRef,
      fileInputRef,
      form,
      submitting,
      errorMessage,
      projectNameError,
      unassignedResult,
      continueWithoutProject,
      dragOver,
      folderExpanded,
      settingsExpanded,
      settingsSummaryText,
      workspaceLockedForRetry,
      workspaceCommitted,
      workspaceOutcomePending,
      agentOptions,
      hasEligibleAgent,
      projectOptions,
      existingSessionOptions,
      inheritedSessionWorkDir,
      effectiveRootDir,
      agentSelectOptions,
      projectSelectOptions,
      existingSessionSelectOptions,
      studyOptionDefs,
      canBrowseFolder,
      canImportSourceFolder,
      isSourceDirLocked,
      folderPickerOpen,
      folderPickerState,
      openFolderPicker,
      closeFolderPicker,
      loadFolderPickerDir,
      folderPickerEditPath,
      confirmFolderPicker,
      removeSourceDir,
      folderBaseName,
      formatSourcesSubdir,
      canSubmit,
      tr,
      formatFileSize,
      selectCategory,
      toggleNewProject,
      triggerFilePicker,
      onDropzoneDragOver,
      onFileInputChange,
      onFileDrop,
      removeFile,
      requestClose,
      onBackdropClick,
      handleSubmit,
    };
  },
};
