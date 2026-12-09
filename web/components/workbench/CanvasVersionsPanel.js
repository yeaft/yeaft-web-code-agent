import { useCreationDocVersionsStore, supportsCreationDocVersions, isRetryableDocVersion } from '../../stores/creation-doc-versions.js';
import { useChatStore } from '../../stores/chat.js';
import { composerModelCatalog, buildModelSelectionRows } from '../../utils/modelRefs.js';
import { computeInlineDiff } from '../../utils/creation-categories.js';
import {
  SOFT_REFERENCE_CHAR_WARNING,
  computeReferenceChars,
  formatElapsedDuration,
  groupVersionsIntoBatches,
  renderSafeVersionMarkdown,
  splitVersionParagraphs,
  versionLineRange,
} from '../../utils/creation-doc-versions.js';
import { getLocale } from '../../utils/i18n.js';

const MAX_BATCH_MODELS = 4;
const MAX_REF_FILES = 12;
const MAX_REF_ATTACHMENTS = 8;
const MAX_ATTACHMENT_BYTES = 512 * 1024;
const DIFF_DEBOUNCE_MS = 220;
const LETTERS = ['A', 'B', 'C', 'D'];
const ALLOWED_REF_EXTS = new Set(['.md', '.markdown', '.mdx', '.txt']);

function useSafeVersionsStore() {
  try { return useCreationDocVersionsStore(); } catch { return null; }
}

function useSafeChatStore() {
  try { return useChatStore(); } catch { return null; }
}

function formatShortTime(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const pad = n => String(n).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function extOfName(name) {
  const s = String(name || '').trim();
  const dot = s.lastIndexOf('.');
  return dot > 0 ? s.slice(dot).toLowerCase() : '';
}

function hasDisallowedBinaryChars(text) {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 32 && code !== 9 && code !== 10 && code !== 12 && code !== 13) return true;
  }
  return false;
}

export default {
  name: 'CanvasVersionsPanel',
  props: {
    visible: { type: Boolean, default: false },
    agentId: { type: String, default: '' },
    creationId: { type: String, default: '' },
    bindingRevision: { type: String, default: '' },
    filePath: { type: String, default: '' },
    fileName: { type: String, default: '' },
    content: { type: String, default: '' },
    currentContentHash: { type: String, default: '' },
    category: { type: String, default: 'book' },
    routeKey: { type: String, default: '' },
    isDirty: { type: Boolean, default: false },
    hasDiskConflict: { type: Boolean, default: false },
    editorBusy: { type: Boolean, default: false },
    editorCursorValid: { type: Boolean, default: false },
    editorSelectionValid: { type: Boolean, default: false },
    editorSelectionInfo: { type: Object, default: null },
    readingSelectionInfo: { type: Object, default: null },
    workspaceFiles: { type: Array, default: () => [] },
    readWorkspaceFile: { type: Function, default: null },
    externalFocusBatch: { type: Object, default: null },
    applyInFlight: { type: Boolean, default: false },
    canQuoteToSession: { type: Boolean, default: false },
  },
  emits: [
    'close',
    'pick-excerpt',
    'copy-excerpt',
    'quote-excerpt',
    'apply-version',
    'snapshot-disk-copy',
    'open-compare-stage',
    'continue-version',
  ],
  template: `
    <aside
      v-if="visible"
      class="canvas-versions-panel"
      role="complementary"
      :aria-label="tr('creation.versions.panelTitle', 'Versions')"
      @keydown.escape.stop="$emit('close')"
    >
      <!-- Header -->
      <header class="canvas-versions-header">
        <div class="canvas-versions-header-title">
          <span>{{ tr('creation.versions.panelTitle', 'Versions') }}</span>
          <span v-if="versions.length > 0" class="canvas-badge">{{ versions.length }}</span>
        </div>
        <div class="canvas-versions-header-actions">
          <button
            type="button"
            class="canvas-tool-btn"
            :class="{ active: subPanel === 'snapshot' }"
            :disabled="!canOperate || savingSnapshot"
            @click="toggleSubPanel('snapshot')"
          >{{ tr('creation.versions.saveSnapshot', 'Save version') }}</button>
          <button
            type="button"
            class="canvas-tool-btn"
            :class="{ active: subPanel === 'generate' }"
            :disabled="!canOperate"
            @click="toggleSubPanel('generate')"
          >{{ tr('creation.versions.multiModel', 'Multi-model') }}</button>
          <button
            type="button"
            class="canvas-tool-btn canvas-tool-icon"
            :title="tr('common.close', 'Close')"
            :aria-label="tr('common.close', 'Close')"
            @click="$emit('close')"
          >×</button>
        </div>
      </header>

      <!-- Unsupported / Offline state -->
      <div v-if="!versionsSupported" class="canvas-versions-empty">
        <p>{{ tr('creation.versions.unsupported', 'Document versions require an updated Server and a supported online Agent.') }}</p>
      </div>

      <template v-else>
        <!-- Status / error feedback -->
        <div v-if="panelNotice" class="canvas-versions-notice" :class="{ 'is-error': panelNoticeError }" role="status">
          <span>{{ panelNotice }}</span>
          <button type="button" class="canvas-tool-btn canvas-tool-icon" :aria-label="tr('common.close', 'Close')" @click="panelNotice = ''">×</button>
        </div>

        <!-- Manual Snapshot Form -->
        <section v-if="subPanel === 'snapshot'" class="canvas-versions-form" :aria-label="tr('creation.versions.saveSnapshot', 'Save version')">
          <div class="canvas-versions-form-row">
            <input
              v-model.trim="snapshotLabel"
              type="text"
              class="canvas-versions-input"
              :placeholder="tr('creation.versions.labelPlaceholder', 'Version name (e.g. Draft v1, Model A)')"
              maxlength="120"
              @keydown.enter.prevent="submitManualSnapshot"
            />
          </div>
          <div class="canvas-versions-form-row">
            <input
              v-model.trim="snapshotNote"
              type="text"
              class="canvas-versions-input"
              :placeholder="tr('creation.versions.notePlaceholder', 'Optional note…')"
              maxlength="400"
            />
          </div>
          <div class="canvas-versions-form-actions">
            <button
              type="button"
              class="btn-primary canvas-versions-btn"
              :disabled="savingSnapshot || !canOperate"
              @click="submitManualSnapshot"
            >{{ savingSnapshot ? tr('common.saving', 'Saving…') : tr('creation.versions.saveBufferBtn', 'Save current draft') }}</button>
            <button
              type="button"
              class="btn-secondary canvas-versions-btn"
              :disabled="savingSnapshot || !canOperate"
              :title="tr('creation.versions.snapshotDiskHint', 'Read the latest file on disk and save it as a version without overwriting your current editor draft.')"
              @click="requestDiskSnapshot"
            >{{ tr('creation.versions.snapshotDiskBtn', 'Snapshot disk copy') }}</button>
          </div>
        </section>

        <!-- Multi-Model Generate Form -->
        <section v-if="subPanel === 'generate'" class="canvas-versions-form canvas-versions-gen-form" :aria-label="tr('creation.versions.multiModel', 'Multi-model')">
          <!-- Saved Presets Bar -->
          <div v-if="enhancedVersionsSupported" class="canvas-versions-presets-bar">
            <div class="canvas-versions-presets-head">
              <span class="canvas-versions-section-label">{{ tr('creation.versions.presetsTitle', 'Model presets') }}</span>
              <button
                type="button"
                class="canvas-tool-btn canvas-tool-compact"
                :disabled="selectedModels.length === 0"
                @click="showSavePresetForm = !showSavePresetForm"
              >{{ tr('creation.versions.savePresetBtn', '+ Save combo') }}</button>
            </div>
            <div v-if="savedPresets.length > 0" class="canvas-versions-preset-chips">
              <div v-for="preset in savedPresets" :key="preset.id" class="canvas-versions-preset-pill-wrap">
                <button
                  type="button"
                  class="canvas-versions-preset-pill"
                  :class="{ active: activePresetId === preset.id }"
                  :title="presetTooltip(preset)"
                  @click="applyPreset(preset)"
                >
                  <span v-if="preset.isDefault" class="canvas-versions-preset-star" aria-hidden="true">★</span>
                  <span>{{ preset.name }}</span>
                  <span class="canvas-versions-muted">({{ preset.models.length }})</span>
                </button>
                <button
                  type="button"
                  class="canvas-versions-preset-del"
                  :title="tr('common.delete', 'Delete')"
                  :aria-label="tr('common.delete', 'Delete')"
                  @click.stop="removePreset(preset)"
                >×</button>
              </div>
            </div>
            <div v-if="showSavePresetForm" class="canvas-versions-preset-save-row">
              <input
                v-model.trim="newPresetName"
                type="text"
                class="canvas-versions-input"
                :placeholder="tr('creation.versions.presetNamePlaceholder', 'Preset name (e.g. Novel 3-Model Trio)')"
                maxlength="64"
                @keydown.enter.prevent="submitSavePreset"
              />
              <label class="canvas-versions-extra-toggle">
                <input type="checkbox" v-model="newPresetIsDefault" />
                <span>{{ tr('creation.versions.presetDefaultCheck', 'Default') }}</span>
              </label>
              <button
                type="button"
                class="btn-primary canvas-versions-btn"
                :disabled="!newPresetName || selectedModels.length === 0 || savingPreset"
                @click="submitSavePreset"
              >{{ tr('common.save', 'Save') }}</button>
            </div>
            <div v-if="presetCompatibilityWarning" class="canvas-versions-soft-warn" role="status">
              {{ presetCompatibilityWarning }}
            </div>
          </div>

          <!-- Model Picker -->
          <div class="canvas-versions-section-label">
            {{ tr('creation.versions.selectModels', 'Choose 1–4 models') }}
            <span class="canvas-versions-muted">({{ selectedModels.length }}/{{ maxBatchModels }})</span>
          </div>
          <div v-if="modelRows.length === 0" class="canvas-versions-empty-inline">
            {{ tr('creation.versions.noModels', 'No models configured on this Agent.') }}
          </div>
          <div v-else class="canvas-versions-model-list">
            <div v-for="row in modelRows" :key="row.modelRef" class="canvas-versions-model-item">
              <label class="canvas-versions-model-check">
                <input
                  type="checkbox"
                  :checked="isModelSelected(row.modelRef)"
                  :disabled="!isModelSelected(row.modelRef) && selectedModels.length >= maxBatchModels"
                  @change="toggleModelSelection(row)"
                />
                <span class="canvas-versions-model-name" :title="row.modelRef">{{ row.label }}</span>
              </label>
              <select
                v-if="isModelSelected(row.modelRef) && row.efforts.length > 0"
                class="canvas-versions-effort-select"
                :aria-label="tr('creation.versions.effortLabel', 'Effort for {model}', { model: row.label })"
                :value="selectedEffortFor(row.modelRef)"
                @change="setSelectedEffort(row.modelRef, $event.target.value)"
              >
                <option value="">{{ tr('creation.versions.defaultEffort', 'Default') }}</option>
                <option v-for="eff in row.efforts" :key="eff" :value="eff">{{ eff }}</option>
              </select>
            </div>
          </div>

          <!-- Scope / Generation Mode Selector -->
          <div class="canvas-versions-mode-row" role="radiogroup" :aria-label="tr('creation.versions.modeLabel', 'Generation mode')">
            <button
              type="button"
              role="radio"
              class="canvas-tool-btn"
              :class="{ active: genMode === 'rewrite_selection' }"
              :aria-checked="genMode === 'rewrite_selection'"
              :disabled="!hasValidGenSelection"
              :title="!hasValidGenSelection ? tr('creation.versions.selectTextFirst', 'Select text in the document first') : undefined"
              @click="genMode = 'rewrite_selection'"
            >{{ tr('creation.versions.modeSelection', 'Rewrite selection') }}</button>
            <button
              type="button"
              role="radio"
              class="canvas-tool-btn"
              :class="{ active: genMode === 'rewrite_doc' }"
              :aria-checked="genMode === 'rewrite_doc'"
              @click="genMode = 'rewrite_doc'"
            >{{ tr('creation.versions.modeDoc', 'Rewrite doc') }}</button>
            <button
              type="button"
              role="radio"
              class="canvas-tool-btn"
              :class="{ active: genMode === 'draft_from_outline' }"
              :aria-checked="genMode === 'draft_from_outline'"
              @click="genMode = 'draft_from_outline'"
            >{{ tr('creation.versions.modeOutline', 'From outline') }}</button>
          </div>

          <!-- Selected Passage Preview when rewriting selection -->
          <div v-if="genMode === 'rewrite_selection' && effectiveGenSelection" class="canvas-versions-selection-preview">
            <div class="canvas-versions-selection-meta">
              <span>{{ tr('creation.versions.selectionTargetLabel', 'Target passage') }}</span>
              <span class="canvas-versions-muted">{{ effectiveGenSelectionChars }} {{ tr('creation.versions.charsUnit', 'chars') }}</span>
            </div>
            <div class="canvas-versions-selection-snippet">{{ effectiveGenSelectionSnippet }}</div>
          </div>

          <textarea
            v-if="genMode === 'draft_from_outline'"
            v-model="genOutline"
            class="canvas-versions-textarea"
            rows="3"
            :placeholder="tr('creation.versions.outlinePlaceholder', 'Paste or write the chapter outline to draft from…')"
          ></textarea>

          <textarea
            v-model="genPrompt"
            class="canvas-versions-textarea"
            rows="2"
            :placeholder="tr('creation.versions.promptPlaceholder', 'Direction, tone, pacing, or constraints for all selected models…')"
          ></textarea>

          <!-- Reference Context (Project Files + Local Temporary Attachments + Notes) -->
          <div class="canvas-versions-refs-box">
            <button
              type="button"
              class="canvas-versions-refs-toggle"
              :aria-expanded="refsExpanded"
              @click="refsExpanded = !refsExpanded"
            >
              <span>{{ tr('creation.versions.refsHeader', 'Reference context') }}</span>
              <span class="canvas-versions-refs-summary">
                <template v-if="totalRefCount > 0 || totalRefChars > 0">
                  {{ tr('creation.versions.refsStats', '{count} items · {chars} chars', { count: totalRefCount, chars: totalRefChars }) }}
                </template>
                <template v-else>{{ tr('creation.versions.refsNone', 'None') }}</template>
              </span>
              <span class="canvas-versions-refs-caret" aria-hidden="true">{{ refsExpanded ? '▾' : '▸' }}</span>
            </button>

            <div v-if="totalRefChars > softRefCharWarning" class="canvas-versions-soft-warn" role="status">
              {{ tr('creation.versions.refsSoftWarn', 'Reference materials total {chars} chars (recommended under {limit} for focus; nothing will be truncated and all models receive the full context).', { chars: totalRefChars, limit: softRefCharWarning }) }}
            </div>

            <div v-if="refsExpanded" class="canvas-versions-refs-body">
              <div class="canvas-versions-muted">
                {{ tr('creation.versions.refsBoundaryHint', 'Injected identically into all models as read-only background reference (voice, characters, continuity — never copied or continued).') }}
              </div>

              <p v-if="!enhancedVersionsSupported" class="canvas-versions-muted" role="status">
                {{ tr('creation.versions.enhancedUpgrade', 'Upgrade the Agent to use reference files, presets, or retry and continue candidates.') }}
              </p>

              <!-- Project Workspace Files Picker -->
              <div v-if="enhancedVersionsSupported || selectedRefFiles.length" class="canvas-versions-refs-sub">
                <div class="canvas-versions-refs-subhead">
                  <span class="canvas-versions-section-label">{{ tr('creation.versions.refProjectFiles', 'Project files') }} ({{ selectedRefFiles.length }}/{{ maxRefFiles }})</span>
                  <button
                    v-if="selectedRefFiles.length > 0"
                    type="button"
                    class="canvas-tool-btn canvas-tool-compact"
                    @click="selectedRefFiles = []"
                  >{{ tr('common.clear', 'Clear') }}</button>
                </div>
                <input
                  v-if="availableProjectRefFiles.length > 5"
                  v-model.trim="refFileSearch"
                  type="text"
                  class="canvas-versions-input"
                  :placeholder="tr('creation.versions.refFileSearchPlaceholder', 'Filter project files…')"
                />
                <div v-if="filteredProjectRefFiles.length === 0" class="canvas-versions-empty-inline">
                  {{ tr('creation.versions.noProjectRefFiles', 'No other text files in this workspace.') }}
                </div>
                <div v-else class="canvas-versions-ref-file-list">
                  <label
                    v-for="f in filteredProjectRefFiles"
                    :key="f.relPath"
                    class="canvas-versions-ref-file-item"
                    :class="{ checked: isRefFileSelected(f.relPath) }"
                  >
                    <input
                      type="checkbox"
                      :checked="isRefFileSelected(f.relPath)"
                      :disabled="!isRefFileSelected(f.relPath) && selectedRefFiles.length >= maxRefFiles"
                      @change="toggleRefFile(f.relPath)"
                    />
                    <span class="canvas-versions-ref-file-path" :title="f.relPath">{{ f.relPath }}</span>
                    <span class="canvas-versions-muted">{{ formatRefFileChars(f) }}</span>
                  </label>
                </div>
              </div>

              <!-- Local Temporary Attachments Upload / Dropzone -->
              <div v-if="enhancedVersionsSupported || refAttachments.length" class="canvas-versions-refs-sub">
                <div class="canvas-versions-refs-subhead">
                  <span class="canvas-versions-section-label">{{ tr('creation.versions.refAttachments', 'Temporary attachments') }} ({{ refAttachments.length }}/{{ maxRefAttachments }})</span>
                  <button
                    type="button"
                    class="canvas-tool-btn canvas-tool-compact"
                    :disabled="refAttachments.length >= maxRefAttachments"
                    @click="triggerAttachmentPicker"
                  >{{ tr('creation.versions.uploadRefBtn', '+ Upload .md / .txt') }}</button>
                  <input
                    ref="refFileInputRef"
                    type="file"
                    multiple
                    accept=".md,.markdown,.mdx,.txt,text/plain,text/markdown"
                    class="sr-only"
                    @change="onRefAttachmentInput"
                  />
                </div>
                <div
                  class="canvas-versions-dropzone"
                  :class="{ 'is-dragging': draggingRefFiles }"
                  @dragover.prevent="draggingRefFiles = true"
                  @dragleave.prevent="draggingRefFiles = false"
                  @drop.prevent="onRefAttachmentDrop"
                >
                  <div v-if="refAttachments.length === 0" class="canvas-versions-muted">
                    {{ tr('creation.versions.refDropHint', 'Drop local .md / .txt reference files here (used for this batch only)') }}
                  </div>
                  <div v-else class="canvas-versions-ref-chips">
                    <span v-for="(att, idx) in refAttachments" :key="att.id" class="canvas-versions-ref-chip">
                      <span class="canvas-versions-ref-chip-name" :title="att.name">{{ att.name }}</span>
                      <span class="canvas-versions-muted">({{ att.content.length }})</span>
                      <button type="button" class="canvas-versions-preset-del" :aria-label="tr('common.delete', 'Remove')" @click="removeRefAttachment(idx)">×</button>
                    </span>
                  </div>
                </div>
              </div>

              <!-- Optional Pasted Extra Notes -->
              <label class="canvas-versions-extra-toggle">
                <input type="checkbox" v-model="genIncludeExtraContext" />
                <span>{{ tr('creation.versions.addExtraContext', 'Include extra notes') }}</span>
              </label>
              <textarea
                v-if="genIncludeExtraContext"
                v-model="genExtraContext"
                class="canvas-versions-textarea"
                rows="2"
                :placeholder="tr('creation.versions.extraContextPlaceholder', 'Paste character notes, style guide, or reference snippet…')"
              ></textarea>
            </div>
          </div>

          <div class="canvas-versions-form-actions">
            <button
              type="button"
              class="btn-primary canvas-versions-btn"
              :disabled="startingBatch || selectedModels.length === 0 || hasRunningVersions || (genMode === 'draft_from_outline' && !genOutline.trim())"
              @click="submitGenerateBatch"
            >{{ startingBatch ? tr('creation.versions.starting', 'Starting…') : tr('creation.versions.startGenerate', 'Generate {count} versions', { count: selectedModels.length || 1 }) }}</button>
            <button
              v-if="hasRunningVersions"
              type="button"
              class="btn-secondary canvas-versions-btn"
              @click="cancelRunningBatch"
            >{{ tr('creation.versions.cancelRunning', 'Stop running') }}</button>
          </div>
        </section>

        <!-- Batch / History Selector Bar -->
        <div class="canvas-versions-selector-bar">
          <select
            class="canvas-versions-select"
            :aria-label="tr('creation.versions.selectVersion', 'Select version or batch')"
            :value="selectedGroupOrVersionKey"
            @change="onSelectGroupOrVersion($event.target.value)"
          >
            <option value="" disabled>{{ versionGroups.length ? tr('creation.versions.pickVersion', 'Choose a version…') : tr('creation.versions.noneYet', 'No versions yet') }}</option>
            <option v-for="grp in versionGroups" :key="grp.key" :value="grp.key">
              {{ groupOptionLabel(grp) }}
            </option>
          </select>

          <button
            v-if="activeBatchGroup && activeBatchGroup.versions.length > 0"
            type="button"
            class="btn-secondary canvas-versions-btn canvas-versions-compare-trigger"
            @click="openCompareStageForActiveBatch"
          >{{ tr('creation.versions.openCompareBtn', 'Compare ({count})', { count: activeBatchGroup.versions.length }) }}</button>

          <button
            v-if="archivedCount > 0 || showArchived"
            type="button"
            class="canvas-tool-btn"
            :class="{ active: showArchived }"
            @click="toggleArchivedView"
          >{{ tr('creation.versions.archivedToggle', 'Previous ({count})', { count: archivedCount }) }}</button>
        </div>

        <!-- Batch Candidate Tabs (A / B / C) when reviewing a multi-model batch -->
        <div v-if="activeBatchGroup && activeBatchGroup.versions.length > 1 && !selectedIsArchived" class="canvas-versions-batch-strip" role="tablist">
          <button
            v-for="(ver, idx) in activeBatchGroup.versions"
            :key="ver.id"
            type="button"
            role="tab"
            class="canvas-versions-batch-tab"
            :class="{
              active: selectedVersion?.id === ver.id,
              'is-running': ver.status === 'running',
              'is-failed': ver.status === 'failed',
            }"
            :aria-selected="selectedVersion?.id === ver.id"
            @click="switchBatchCandidate(ver)"
          >
            <span class="canvas-compare-letter">{{ letterFor(ver.ordinal ?? idx) }}</span>
            <span class="canvas-versions-batch-tab-name" :title="ver.modelRef || ver.label">{{ ver.label }}</span>
            <span v-if="ver.effort" class="canvas-compare-effort">{{ ver.effort }}</span>
            <span v-if="ver.status === 'running'" class="spinner-mini" aria-hidden="true"></span>
            <span v-else-if="ver.incomplete" class="canvas-versions-incomplete-dot" :title="tr('creation.versions.incompleteBadge', 'Incomplete')">!</span>
            <span v-else-if="ver.status === 'failed'" class="canvas-versions-failed-dot" :title="tr('creation.versions.statusFailed', 'Failed')">×</span>
          </button>
        </div>

        <!-- Archived Workspace Versions (Read-only list) -->
        <section v-if="showArchived" class="canvas-versions-archived-box">
          <div class="canvas-versions-section-label">{{ tr('creation.versions.archivedHeading', 'Previous workspace versions (read-only)') }}</div>
          <div v-if="archivedLoading" class="canvas-versions-empty-inline">{{ tr('common.loading', 'Loading…') }}</div>
          <div v-else-if="archivedVersions.length === 0" class="canvas-versions-empty-inline">{{ tr('creation.versions.noArchived', 'No archived versions.') }}</div>
          <div v-else class="canvas-versions-archived-list">
            <button
              v-for="ver in archivedVersions"
              :key="ver.bindingRevision + ':' + ver.filePath + ':' + ver.id"
              type="button"
              class="canvas-versions-archived-item"
              :class="{ active: isSelectedArchived(ver) }"
              @click="selectArchivedVersion(ver)"
            >
              <span class="canvas-versions-archived-name">{{ ver.label }}</span>
              <span class="canvas-versions-muted">{{ ver.filePath }} · {{ formatShortTime(ver.createdAt) }}</span>
            </button>
            <button
              v-if="archivedNextCursor"
              type="button"
              class="btn-ghost canvas-versions-btn"
              :disabled="archivedLoading"
              @click="loadMoreArchived"
            >{{ tr('creation.versions.loadMore', 'Load more') }}</button>
          </div>
        </section>

        <!-- Active Batch Progress Chips (when running versions aren't shown in batch strip) -->
        <div v-if="runningVersions.length > 0 && (!activeBatchGroup || activeBatchGroup.versions.length <= 1)" class="canvas-versions-running-strip">
          <div v-for="ver in runningVersions" :key="ver.id" class="canvas-versions-running-chip">
            <span class="spinner-mini" aria-hidden="true"></span>
            <span class="canvas-versions-running-label">{{ ver.label }} · {{ runningChipStatus(ver) }}</span>
            <button
              type="button"
              class="canvas-tool-btn canvas-tool-compact"
              @click="cancelSingleVersion(ver.id)"
            >{{ tr('common.cancel', 'Cancel') }}</button>
          </div>
        </div>

        <!-- Reference Version Body -->
        <div v-if="selectedVersion" class="canvas-versions-viewer">
          <div class="canvas-versions-meta-bar">
            <div class="canvas-versions-meta-info">
              <strong class="canvas-versions-meta-title">
                {{ selectedVersion.label }}
                <span v-if="selectedVersion.incomplete" class="canvas-versions-incomplete-pill">
                  {{ tr('creation.versions.incompleteBadge', 'Incomplete') }}
                </span>
              </strong>
              <span class="canvas-versions-meta-sub">
                {{ sourceBadge(selectedVersion.source) }}
                <template v-if="selectedVersion.modelRef"> · {{ selectedVersion.modelRef }}</template>
                <template v-if="selectedVersion.effort"> ({{ selectedVersion.effort }})</template>
                <template v-if="selectedVersion.status === 'ready'"> · {{ tr('creation.canvas.wordCount', '{count} words', { count: selectedVersion.wordCount }) }}</template>
                <template v-if="selectedVersion.referenceMeta?.length"> · {{ tr('creation.versions.refShortCount', '{count} refs', { count: selectedVersion.referenceMeta.length }) }}</template>
                · {{ formatShortTime(selectedVersion.createdAt) }}
              </span>
              <span v-if="selectedVersion.note" class="canvas-versions-meta-note">{{ selectedVersion.note }}</span>
              <span v-if="selectedIsArchived" class="canvas-versions-archived-pill">{{ tr('creation.versions.archivedReadOnly', 'Previous workspace · excerpt/delete only') }}</span>
            </div>

            <div class="canvas-versions-meta-actions">
              <button
                v-if="selectedVersion.status === 'ready' && selectedVersion.incomplete && !selectedIsArchived"
                type="button"
                class="btn-secondary canvas-versions-btn"
                @click="requestContinueSelected"
              >{{ tr('creation.versions.continueBtn', 'Continue') }}</button>
              <button
                v-if="!selectedIsArchived && isRetryableDocVersion(selectedVersion)"
                type="button"
                class="btn-secondary canvas-versions-btn"
                @click="requestContinueSelected"
              >{{ tr('common.retry', 'Retry') }}</button>
              <button
                v-if="selectedVersion.status === 'ready' && !selectedIsArchived"
                type="button"
                class="btn-secondary canvas-versions-btn"
                :disabled="applyInFlight || editorBusy || hasDiskConflict"
                :title="hasDiskConflict ? tr('creation.versions.resolveConflictFirst', 'Resolve the disk conflict before applying a full version.') : undefined"
                @click="requestApplySelected"
              >{{ applyInFlight ? tr('creation.versions.applying', 'Applying…') : tr('creation.versions.applyWhole', 'Use whole version') }}</button>
              <button
                v-if="selectedVersion.status === 'ready'"
                type="button"
                class="canvas-tool-btn"
                :disabled="!selectedContentLoaded"
                @click="downloadSelectedVersion"
              >{{ tr('files.download', 'Download') }}</button>
              <button
                v-if="selectedVersion.status !== 'running'"
                type="button"
                class="canvas-tool-btn"
                :disabled="deletingId === selectedVersion.id"
                @click="deleteSelectedVersion"
              >{{ tr('common.delete', 'Delete') }}</button>
            </div>
          </div>

          <!-- Stale-Base Notice -->
          <div v-if="selectedIsStaleBase && !selectedIsArchived" class="canvas-versions-soft-warn" role="status">
            {{ tr('creation.versions.staleBaseWarning', 'The document changed after this version was generated. Review differences before applying.') }}
          </div>

          <!-- View mode tabs (Read / Diff / Paragraphs / Source) -->
          <div v-if="selectedVersion.status === 'ready'" class="canvas-versions-view-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              class="canvas-seg-btn"
              :class="{ active: viewMode === 'read' }"
              :aria-selected="viewMode === 'read'"
              @click="viewMode = 'read'"
            >{{ tr('creation.versions.viewRead', 'Read') }}</button>
            <button
              type="button"
              role="tab"
              class="canvas-seg-btn"
              :class="{ active: viewMode === 'diff' }"
              :aria-selected="viewMode === 'diff'"
              @click="viewMode = 'diff'"
            >{{ tr('creation.versions.viewDiff', 'Diff') }}</button>
            <button
              type="button"
              role="tab"
              class="canvas-seg-btn"
              :class="{ active: viewMode === 'paragraphs' }"
              :aria-selected="viewMode === 'paragraphs'"
              @click="viewMode = 'paragraphs'"
            >{{ tr('creation.versions.viewParagraphs', 'Paragraphs') }}</button>
            <button
              type="button"
              role="tab"
              class="canvas-seg-btn"
              :class="{ active: viewMode === 'raw' }"
              :aria-selected="viewMode === 'raw'"
              @click="viewMode = 'raw'"
            >{{ tr('creation.versions.viewRaw', 'Source') }}</button>

            <button
              v-if="selectedHasFragment"
              type="button"
              class="canvas-tool-btn canvas-tool-compact canvas-versions-frag-toggle"
              :class="{ active: showFragmentOnly }"
              @click="showFragmentOnly = !showFragmentOnly"
            >{{ showFragmentOnly ? tr('creation.versions.showingSelectionOnly', 'Selection only') : tr('creation.versions.showingFullChapter', 'Full chapter') }}</button>
          </div>

          <!-- Selection Action Bar for Raw View -->
          <div v-if="selectedVersion.status === 'ready' && viewMode === 'raw' && refSelection.text" class="canvas-versions-excerpt-bar" role="toolbar">
            <span class="canvas-versions-excerpt-preview">{{ excerptPreview }}</span>
            <div class="canvas-versions-excerpt-actions">
              <button
                type="button"
                class="btn-primary canvas-versions-btn"
                :disabled="editorBusy || hasDiskConflict || !editorCursorValid"
                :title="!editorCursorValid ? tr('creation.versions.placeCursorFirst', 'Click in the editor to set a cursor position first') : undefined"
                @click="pickCurrentSelection('insert')"
              >{{ tr('creation.versions.insertAtCursor', 'Insert at cursor') }}</button>
              <button
                type="button"
                class="btn-secondary canvas-versions-btn"
                :disabled="editorBusy || hasDiskConflict"
                @click="pickCurrentSelection('append')"
              >{{ tr('creation.versions.appendEnd', 'Append') }}</button>
              <button
                type="button"
                class="btn-secondary canvas-versions-btn"
                :disabled="editorBusy || hasDiskConflict || !editorSelectionValid"
                :title="!editorSelectionValid ? tr('creation.versions.selectTargetFirst', 'Select text in the main draft to replace') : undefined"
                @click="pickCurrentSelection('replace')"
              >{{ tr('creation.versions.replaceSelection', 'Replace draft selection') }}</button>
              <button
                type="button"
                class="canvas-tool-btn"
                @click="copyCurrentSelection"
              >{{ tr('common.copy', 'Copy') }}</button>
              <button
                type="button"
                class="canvas-tool-btn"
                :disabled="!canQuoteToSession"
                @click="quoteCurrentSelection"
              >{{ tr('creation.canvas.quoteToSession', 'Quote to session') }}</button>
            </div>
          </div>

          <!-- Content Stage -->
          <div class="canvas-versions-stage">
            <!-- Running stream preview -->
            <div v-if="selectedVersion.status === 'running'" class="canvas-versions-stream-wrap">
              <div class="canvas-versions-stream-status">
                <span class="spinner-mini" aria-hidden="true"></span>
                <span>{{ runningChipStatus(selectedVersion) }}</span>
                <button type="button" class="btn-secondary canvas-versions-btn" @click="cancelSingleVersion(selectedVersion.id)">
                  {{ tr('common.cancel', 'Cancel') }}
                </button>
              </div>
              <div v-if="selectedStreamText" class="markdown-body canvas-versions-md-body" v-html="selectedStreamHtml"></div>
              <div v-else class="canvas-versions-empty-inline">{{ tr('creation.versions.waitingOutput', 'Reasoning / waiting for output…') }}</div>
            </div>

            <!-- Failed / cancelled / interrupted -->
            <div v-else-if="selectedVersion.status !== 'ready'" class="canvas-versions-error-box" role="status">
              <strong>{{ statusLabel(selectedVersion.status) }}</strong>
              <span v-if="selectedVersion.errorCode" class="canvas-versions-muted">({{ selectedVersion.errorCode }})</span>
            </div>

            <!-- Loading persisted body -->
            <div v-else-if="selectedContentLoading" class="canvas-versions-empty-inline">
              <span class="spinner-mini" aria-hidden="true"></span>
              <span>{{ tr('common.loading', 'Loading…') }}</span>
            </div>
            <div v-else-if="selectedContentError" class="canvas-versions-error-box">
              <span>{{ selectedContentError }}</span>
              <button type="button" class="btn-secondary canvas-versions-btn" @click="reloadSelectedContent">{{ tr('common.retry', 'Retry') }}</button>
            </div>

            <!-- Rendered Markdown Reading View -->
            <div
              v-else-if="viewMode === 'read'"
              ref="readStageRef"
              class="canvas-versions-read-wrap"
              @scroll="captureStageScrollRatio"
            >
              <div v-if="selectedVersion.incomplete" class="canvas-versions-incomplete-banner">
                <span>{{ tr('creation.versions.incompleteNotice', 'Output reached the provider token limit and may be unfinished.') }}</span>
                <button type="button" class="btn-secondary canvas-tool-compact" @click="requestContinueSelected">
                  {{ tr('creation.versions.continueBtn', 'Continue') }}
                </button>
              </div>
              <div v-if="selectedDisplayText" class="markdown-body canvas-versions-md-body" v-html="selectedRenderedHtml"></div>
              <div v-else class="canvas-versions-empty-inline">{{ tr('creation.versions.emptyDocument', 'This version is empty.') }}</div>
            </div>

            <!-- Raw text view (selectable for arbitrary excerpt picking) -->
            <textarea
              v-else-if="viewMode === 'raw'"
              ref="rawViewerRef"
              class="canvas-versions-raw-textarea"
              readonly
              :value="selectedDisplayText"
              :aria-label="tr('creation.versions.rawContentLabel', 'Reference version text')"
              @select="onRawViewerSelect"
              @mouseup="onRawViewerSelect"
              @keyup="onRawViewerSelect"
              @scroll="captureStageScrollRatio"
            ></textarea>

            <!-- Diff view (read-only; left = current draft, right = selected version) -->
            <div v-else-if="viewMode === 'diff'" ref="diffStageRef" class="canvas-versions-diff-wrap" @scroll="captureStageScrollRatio">
              <div class="canvas-versions-diff-legend">
                <span>{{ tr('creation.versions.diffLegend', 'Comparing current draft → selected version (read-only). Switch to Source or Paragraphs to pick text.') }}</span>
              </div>
              <pre class="canvas-versions-diff-body"><template v-for="(hunk, idx) in diffHunks" :key="idx"><span v-if="hunk.type === 'equal'">{{ hunk.text }}</span><del v-else-if="hunk.type === 'del'" class="canvas-versions-diff-del">{{ hunk.text }}</del><ins v-else class="canvas-versions-diff-add">{{ hunk.text }}</ins></template></pre>
            </div>

            <!-- Paragraph blocks view -->
            <div v-else ref="paraStageRef" class="canvas-versions-paragraphs" @scroll="captureStageScrollRatio">
              <div v-if="paragraphBlocks.length === 0" class="canvas-versions-empty-inline">
                {{ tr('creation.versions.emptyDocument', 'This version is empty.') }}
              </div>
              <article v-for="block in paragraphBlocks" :key="block.index" class="canvas-versions-para-card">
                <div class="canvas-versions-para-head">
                  <span class="canvas-versions-muted">L{{ block.lineStart }}<template v-if="block.lineEnd !== block.lineStart">–L{{ block.lineEnd }}</template></span>
                  <div class="canvas-versions-para-actions">
                    <button
                      type="button"
                      class="btn-secondary canvas-versions-btn"
                      :disabled="editorBusy || hasDiskConflict"
                      @click="pickParagraph(block)"
                    >{{ editorCursorValid ? tr('creation.versions.pickInsert', 'Insert') : tr('creation.versions.pickAppend', 'Append') }}</button>
                    <button
                      type="button"
                      class="canvas-tool-btn"
                      @click="copyParagraph(block)"
                    >{{ tr('common.copy', 'Copy') }}</button>
                    <button
                      type="button"
                      class="canvas-tool-btn"
                      :disabled="!canQuoteToSession"
                      @click="quoteParagraph(block)"
                    >{{ tr('creation.versions.quoteShort', 'Quote') }}</button>
                  </div>
                </div>
                <pre class="canvas-versions-para-text">{{ block.text }}</pre>
              </article>
            </div>
          </div>
        </div>

        <div v-else class="canvas-versions-empty">
          <p v-if="bucketLoading">{{ tr('common.loading', 'Loading…') }}</p>
          <p v-else>{{ tr('creation.versions.emptyHint', 'Save a snapshot of your draft or run multiple models to compare and assemble the best parts.') }}</p>
          <div v-if="!bucketLoading" class="canvas-versions-empty-actions">
            <button type="button" class="btn-secondary canvas-versions-btn" @click="subPanel = 'snapshot'">
              {{ tr('creation.versions.saveSnapshot', 'Save version') }}
            </button>
            <button type="button" class="btn-primary canvas-versions-btn" @click="openGenerateSubPanel">
              {{ tr('creation.versions.multiModel', 'Multi-model') }}
            </button>
          </div>
        </div>

        <div v-if="nextCursor" class="canvas-versions-footer">
          <button type="button" class="btn-ghost canvas-versions-btn" :disabled="bucketLoading" @click="loadMoreVersions">
            {{ tr('creation.versions.loadMore', 'Load more') }}
          </button>
        </div>
      </template>
    </aside>
  `,
  setup(props, { emit }) {
    const t = Vue.inject('t', key => key);
    const tr = (key, fallback, params) => {
      const translated = typeof t === 'function' ? t(key, params) : key;
      let text = (translated && translated !== key) ? translated : (fallback ?? key);
      if (params && typeof text === 'string') {
        for (const [k, v] of Object.entries(params)) {
          text = text.replace(new RegExp(`\\{${k}\\}`, 'g'), String(v));
        }
      }
      return text;
    };

    const versionsStore = useSafeVersionsStore();
    const chatStore = useSafeChatStore();

    const subPanel = Vue.ref(''); // '' | 'snapshot' | 'generate'
    const viewMode = Vue.ref('read'); // 'read' | 'diff' | 'paragraphs' | 'raw'
    const showFragmentOnly = Vue.ref(true);
    const showArchived = Vue.ref(false);
    const selectedTarget = Vue.ref(null); // { archived: boolean, id, bindingRevision, filePath }
    const snapshotLabel = Vue.ref('');
    const snapshotNote = Vue.ref('');
    const savingSnapshot = Vue.ref(false);
    const deletingId = Vue.ref('');
    const panelNotice = Vue.ref('');
    const panelNoticeError = Vue.ref(false);

    // Multi-model form state
    const selectedModels = Vue.ref([]); // [{ modelRef, effort, label }]
    const activePresetId = Vue.ref('');
    const showSavePresetForm = Vue.ref(false);
    const newPresetName = Vue.ref('');
    const newPresetIsDefault = Vue.ref(false);
    const savingPreset = Vue.ref(false);
    const presetCompatibilityWarning = Vue.ref('');
    const modelsHydrated = Vue.ref(false);

    const genMode = Vue.ref('rewrite_doc');
    const genPrompt = Vue.ref('');
    const genOutline = Vue.ref('');
    const genIncludeExtraContext = Vue.ref(false);
    const genExtraContext = Vue.ref('');
    const startingBatch = Vue.ref(false);

    // Reference context state (project files + temporary local attachments)
    const refsExpanded = Vue.ref(false);
    const refFileSearch = Vue.ref('');
    const selectedRefFiles = Vue.ref([]); // string[] relPaths
    const refFileCharsMap = Vue.reactive({}); // { [relPath]: number }
    const refAttachments = Vue.ref([]); // [{ id, name, content }]
    const refFileInputRef = Vue.ref(null);
    const draggingRefFiles = Vue.ref(false);
    const refsHydratedKey = Vue.ref('');

    // Scroll position preservation across A/B/C switching
    const readStageRef = Vue.ref(null);
    const rawViewerRef = Vue.ref(null);
    const diffStageRef = Vue.ref(null);
    const paraStageRef = Vue.ref(null);
    let savedScrollRatio = 0;

    // Live elapsed timer tick while any candidate is running
    const nowTick = Vue.ref(Date.now());
    let tickTimer = null;

    // Raw text selection state
    const refSelection = Vue.reactive({ text: '', start: 0, end: 0, lineStart: undefined, lineEnd: undefined });

    const setNotice = (message, isError = false) => {
      panelNotice.value = String(message || '');
      panelNoticeError.value = Boolean(isError);
    };

    const versionsSupported = Vue.computed(() => supportsCreationDocVersions(chatStore, props.agentId));
    const enhancedVersionsSupported = Vue.computed(() => supportsCreationDocVersions(chatStore, props.agentId, { enhanced: true }));
    const canOperate = Vue.computed(() => Boolean(
      versionsSupported.value && props.agentId && props.creationId && props.bindingRevision && props.filePath,
    ));

    const bucket = Vue.computed(() => (
      canOperate.value
        ? versionsStore?.getBucket?.(props.agentId, props.creationId, props.bindingRevision, props.filePath)
        : null
    ));
    const versions = Vue.computed(() => bucket.value?.versions || []);
    const versionGroups = Vue.computed(() => groupVersionsIntoBatches(versions.value));
    const bucketLoading = Vue.computed(() => Boolean(bucket.value?.loading));
    const nextCursor = Vue.computed(() => bucket.value?.nextCursor || null);
    const archivedCount = Vue.computed(() => Number(bucket.value?.archivedCount || 0));

    const archivedBucket = Vue.computed(() => (
      canOperate.value
        ? versionsStore?.getArchivedBucket?.(props.agentId, props.creationId, props.bindingRevision)
        : null
    ));
    const archivedVersions = Vue.computed(() => archivedBucket.value?.versions || []);
    const archivedLoading = Vue.computed(() => Boolean(archivedBucket.value?.loading));
    const archivedNextCursor = Vue.computed(() => archivedBucket.value?.nextCursor || null);

    const runningVersions = Vue.computed(() => versions.value.filter(v => v?.status === 'running'));
    const hasRunningVersions = Vue.computed(() => runningVersions.value.length > 0);

    const modelRows = Vue.computed(() => {
      if (!chatStore || !props.agentId) return [];
      const catalog = composerModelCatalog(chatStore, props.agentId);
      return buildModelSelectionRows(catalog?.availableModels || []);
    });

    const presetsState = Vue.computed(() => (
      props.agentId ? versionsStore?.getPresetsState?.(props.agentId) : { presets: [], lastUsedModels: [] }
    ));
    const savedPresets = Vue.computed(() => presetsState.value?.presets || []);

    const effectiveGenSelection = Vue.computed(() => {
      const ed = props.editorSelectionInfo;
      if (ed && Number.isInteger(ed.rawStart) && Number.isInteger(ed.rawEnd) && ed.rawEnd > ed.rawStart) {
        return ed;
      }
      const rd = props.readingSelectionInfo;
      if (rd && Number.isInteger(rd.rawStart) && Number.isInteger(rd.rawEnd) && rd.rawEnd > rd.rawStart) {
        return rd;
      }
      return null;
    });
    const hasValidGenSelection = Vue.computed(() => Boolean(effectiveGenSelection.value));
    const effectiveGenSelectionText = Vue.computed(() => {
      const sel = effectiveGenSelection.value;
      if (!sel) return '';
      if (typeof sel.text === 'string' && sel.text) return sel.text;
      return String(props.content || '').slice(sel.rawStart, sel.rawEnd);
    });
    const effectiveGenSelectionChars = Vue.computed(() => effectiveGenSelectionText.value.length);
    const effectiveGenSelectionSnippet = Vue.computed(() => {
      const txt = effectiveGenSelectionText.value.replace(/\s+/g, ' ').trim();
      return txt.length > 100 ? `${txt.slice(0, 100)}…` : txt;
    });

    // Reference context workspace file filtering & char counting
    const availableProjectRefFiles = Vue.computed(() => {
      const list = Array.isArray(props.workspaceFiles) ? props.workspaceFiles : [];
      const seen = new Set();
      const out = [];
      for (const f of list) {
        const rel = String(f?.relPath || '').trim();
        if (!rel || rel === props.filePath || seen.has(rel)) continue;
        if (!ALLOWED_REF_EXTS.has(extOfName(rel))) continue;
        seen.add(rel);
        out.push({ relPath: rel, name: f.name || rel.split('/').at(-1), size: Number(f.size) || 0 });
      }
      return out.sort((a, b) => a.relPath.localeCompare(b.relPath));
    });

    const filteredProjectRefFiles = Vue.computed(() => {
      const q = refFileSearch.value.toLowerCase();
      if (!q) return availableProjectRefFiles.value;
      return availableProjectRefFiles.value.filter(f => f.relPath.toLowerCase().includes(q));
    });

    const measureRefFile = async (relPath) => {
      if (!relPath || typeof props.readWorkspaceFile !== 'function') return;
      if (Number.isFinite(refFileCharsMap[relPath])) return;
      try {
        const res = await props.readWorkspaceFile(relPath);
        if (typeof res?.content === 'string') {
          refFileCharsMap[relPath] = res.content.length;
        } else if (Number.isFinite(res?.chars)) {
          refFileCharsMap[relPath] = res.chars;
        }
      } catch { /* fallback to size estimate */ }
    };

    const formatRefFileChars = (file) => {
      if (Number.isFinite(refFileCharsMap[file.relPath])) {
        return `${refFileCharsMap[file.relPath]} ${tr('creation.versions.charsUnit', 'chars')}`;
      }
      if (file.size > 0) return `~${Math.max(1, Math.round(file.size / 2))} ${tr('creation.versions.charsUnit', 'chars')}`;
      return '';
    };

    const effectiveRefCharsMap = Vue.computed(() => {
      const out = { ...refFileCharsMap };
      for (const f of availableProjectRefFiles.value) {
        if (!Number.isFinite(out[f.relPath]) && f.size > 0) {
          out[f.relPath] = Math.max(1, Math.round(f.size / 2));
        }
      }
      return out;
    });

    const totalRefCount = Vue.computed(() => (
      selectedRefFiles.value.length + refAttachments.value.length + (genIncludeExtraContext.value && genExtraContext.value.trim() ? 1 : 0)
    ));
    const totalRefChars = Vue.computed(() => computeReferenceChars({
      refFileCharsMap: effectiveRefCharsMap.value,
      selectedRefFiles: selectedRefFiles.value,
      attachments: refAttachments.value,
      extraContext: genIncludeExtraContext.value ? genExtraContext.value : '',
    }));

    const selectedVersion = Vue.computed(() => {
      const target = selectedTarget.value;
      if (target?.archived) {
        return archivedVersions.value.find(
          v => v?.id === target.id && v?.bindingRevision === target.bindingRevision && v?.filePath === target.filePath,
        ) || null;
      }
      if (target?.id) {
        const hit = versions.value.find(v => v?.id === target.id);
        if (hit) return hit;
      }
      return runningVersions.value[0] || versions.value[0] || null;
    });

    const selectedIsArchived = Vue.computed(() => Boolean(
      selectedTarget.value?.archived && selectedVersion.value,
    ));

    const activeBatchGroup = Vue.computed(() => {
      const ver = selectedVersion.value;
      if (!ver || selectedIsArchived.value) return null;
      if (ver.batchId && ver.source === 'model') {
        return versionGroups.value.find(g => g.kind === 'batch' && g.batchId === (ver.reviewBatchId || ver.batchId)) || null;
      }
      return null;
    });

    const selectedGroupOrVersionKey = Vue.computed(() => {
      if (!selectedVersion.value || selectedIsArchived.value) return '';
      if (activeBatchGroup.value) return activeBatchGroup.value.key;
      return `single:${selectedVersion.value.id}`;
    });

    const selectedContentEntry = Vue.computed(() => {
      const ver = selectedVersion.value;
      if (!ver || !canOperate.value) return null;
      return versionsStore?.getVersionContent?.(
        props.agentId, props.creationId, ver.bindingRevision, ver.filePath, ver.id,
      ) || null;
    });
    const selectedContentLoading = Vue.computed(() => Boolean(selectedContentEntry.value?.loading));
    const selectedContentError = Vue.computed(() => selectedContentEntry.value?.error || '');
    const selectedContentLoaded = Vue.computed(() => Boolean(
      selectedContentEntry.value?.loaded && typeof selectedContentEntry.value?.content === 'string',
    ));
    const selectedContentText = Vue.computed(() => (
      typeof selectedContentEntry.value?.content === 'string' ? selectedContentEntry.value.content : ''
    ));
    const selectedCandidateFragment = Vue.computed(() => {
      const frag = selectedContentEntry.value?.version?.candidateFragment ?? selectedVersion.value?.candidateFragment;
      return typeof frag === 'string' ? frag : null;
    });
    const selectedHasFragment = Vue.computed(() => Boolean(
      selectedVersion.value?.mode === 'rewrite_selection' && selectedCandidateFragment.value !== null,
    ));
    const selectedDisplayText = Vue.computed(() => (
      selectedHasFragment.value && showFragmentOnly.value ? selectedCandidateFragment.value : selectedContentText.value
    ));
    const selectedRenderedHtml = Vue.computed(() => (
      viewMode.value === 'read' && selectedDisplayText.value ? renderSafeVersionMarkdown(selectedDisplayText.value) : ''
    ));
    const selectedIsStaleBase = Vue.computed(() => Boolean(
      selectedVersion.value?.baseContentHash && props.currentContentHash
      && selectedVersion.value.baseContentHash !== props.currentContentHash,
    ));

    const selectedStream = Vue.computed(() => {
      const ver = selectedVersion.value;
      if (!ver || ver.status !== 'running' || !canOperate.value) return null;
      return versionsStore?.getStream?.(
        props.agentId, props.creationId, ver.bindingRevision, ver.filePath, ver.id,
      ) || null;
    });
    const selectedStreamText = Vue.computed(() => selectedStream.value?.text || selectedStream.value?.fallbackText || '');
    const selectedStreamHtml = Vue.computed(() => (
      selectedStreamText.value ? renderSafeVersionMarkdown(selectedStreamText.value) : ''
    ));

    const paragraphBlocks = Vue.computed(() => (
      viewMode.value === 'paragraphs' && selectedVersion.value?.status === 'ready'
        ? splitVersionParagraphs(selectedDisplayText.value)
        : []
    ));

    // Debounced diff computation so typing in the main editor stays smooth.
    const diffHunks = Vue.ref([]);
    let diffTimer = null;
    const scheduleDiff = () => {
      clearTimeout(diffTimer);
      if (viewMode.value !== 'diff' || selectedVersion.value?.status !== 'ready') {
        diffHunks.value = [];
        return;
      }
      diffTimer = setTimeout(() => {
        const base = selectedHasFragment.value && showFragmentOnly.value && selectedContentEntry.value?.version?.selectionOriginal
          ? selectedContentEntry.value.version.selectionOriginal
          : (props.content || '');
        diffHunks.value = computeInlineDiff(base, selectedDisplayText.value || '');
      }, DIFF_DEBOUNCE_MS);
    };
    Vue.watch([viewMode, showFragmentOnly, () => props.content, selectedDisplayText, () => selectedVersion.value?.id], scheduleDiff, { immediate: true });

    const excerptPreview = Vue.computed(() => {
      const txt = refSelection.text.replace(/\s+/g, ' ').trim();
      return txt.length > 48 ? `${txt.slice(0, 48)}…` : txt;
    });

    const ensureSelectedContentLoaded = (force = false) => {
      const ver = selectedVersion.value;
      if (!props.visible || !canOperate.value || !ver || ver.status !== 'ready') return;
      void versionsStore?.loadVersionContent?.(
        props.agentId,
        props.creationId,
        props.bindingRevision,
        ver.filePath,
        ver.id,
        { bindingRevision: ver.bindingRevision, force },
      ).catch(() => {});
    };

    const reloadSelectedContent = () => ensureSelectedContentLoaded(true);

    // Apply a model+effort array while validating against live Agent catalog (NEVER silently downgrade effort!)
    const hydrateModelsFromList = (models, presetId = '') => {
      if (!Array.isArray(models) || models.length === 0) return;
      const rows = modelRows.value;
      const warnings = [];
      const next = [];
      for (const m of models.slice(0, MAX_BATCH_MODELS)) {
        const ref = String(m?.modelRef || '').trim();
        if (!ref) continue;
        const row = rows.find(r => r.modelRef === ref);
        if (!row) {
          warnings.push(tr('creation.versions.presetModelMissing', 'Model "{model}" is not configured on this Agent.', { model: ref }));
          continue;
        }
        const reqEffort = m?.effort || '';
        if (reqEffort && (!row.efforts.length || !row.efforts.includes(reqEffort))) {
          warnings.push(tr('creation.versions.presetEffortUnsupported', '"{model}" no longer supports effort "{effort}"; please choose a supported effort.', { model: row.label, effort: reqEffort }));
        }
        next.push({
          modelRef: row.modelRef,
          effort: reqEffort && row.efforts.includes(reqEffort) ? reqEffort : '',
          label: row.label,
        });
      }
      if (next.length > 0) {
        selectedModels.value = next;
        activePresetId.value = presetId;
      }
      presetCompatibilityWarning.value = warnings.join(' ');
    };

    const hydratePresetsAndRefs = async () => {
      if (!canOperate.value || !enhancedVersionsSupported.value) return;
      try {
        const res = await versionsStore?.loadPresets?.(props.agentId, props.creationId, props.bindingRevision);
        if (!modelsHydrated.value && modelRows.value.length > 0) {
          const defPreset = (res?.presets || []).find(p => p.isDefault);
          if (defPreset?.models?.length) {
            hydrateModelsFromList(defPreset.models, defPreset.id);
            modelsHydrated.value = true;
          } else if (Array.isArray(res?.lastUsedModels) && res.lastUsedModels.length > 0) {
            hydrateModelsFromList(res.lastUsedModels, '');
            modelsHydrated.value = true;
          }
        }
        const prefKey = `${props.agentId}:${props.creationId}:${props.bindingRevision}`;
        if (refsHydratedKey.value !== prefKey && Array.isArray(res?.rememberedRefFiles)) {
          refsHydratedKey.value = prefKey;
          const validSet = new Set(availableProjectRefFiles.value.map(f => f.relPath));
          const restored = res.rememberedRefFiles.filter(p => p !== props.filePath && (validSet.size === 0 || validSet.has(p)));
          selectedRefFiles.value = restored.slice(0, MAX_REF_FILES);
          for (const p of selectedRefFiles.value) void measureRefFile(p);
        }
      } catch { /* non-blocking */ }
    };

    let openScopeKey = '';
    const syncOpenScope = () => {
      if (openScopeKey) {
        versionsStore?.unregisterOpenScope?.(openScopeKey);
        openScopeKey = '';
      }
      if (props.visible && canOperate.value) {
        openScopeKey = versionsStore?.registerOpenScope?.(
          props.agentId, props.creationId, props.bindingRevision, props.filePath,
        ) || '';
        void versionsStore?.loadVersions?.(
          props.agentId, props.creationId, props.bindingRevision, props.filePath,
        ).catch(err => {
          setNotice(err?.message || tr('creation.versions.loadFailed', 'Failed to load versions'), true);
          if (runningVersions.value.length > 0) {
            versionsStore?._scheduleScopeReconcile?.({
              agentId: props.agentId,
              creationId: props.creationId,
              bindingRevision: props.bindingRevision,
              filePath: props.filePath,
            }, { resetAttempts: true });
          }
        });
        void hydratePresetsAndRefs();
      }
    };

    Vue.watch(
      () => [props.visible, props.agentId, props.creationId, props.bindingRevision, props.filePath],
      () => {
        selectedTarget.value = null;
        refSelection.text = '';
        panelNotice.value = '';
        showArchived.value = false;
        syncOpenScope();
      },
      { immediate: true },
    );

    // Capability renegotiation on the same document must not reset the
    // selected candidate. Refresh the authenticated listener only.
    Vue.watch(versionsSupported, syncOpenScope);
    Vue.watch(enhancedVersionsSupported, supported => { if (supported) void hydratePresetsAndRefs(); });

    // On a fresh open, focus the running batch once. Do not follow another
    // candidate automatically as the initially selected candidate settles.
    Vue.watch(() => [props.visible, runningVersions.value[0]?.id], () => {
      const ver = runningVersions.value[0];
      if (props.visible && ver && !selectedTarget.value) {
        selectedTarget.value = { archived: false, id: ver.id, bindingRevision: ver.bindingRevision, filePath: ver.filePath };
      }
    }, { immediate: true });

    // Re-hydrate models if catalog finishes arriving after initial loadPresets
    Vue.watch(
      () => modelRows.value.length,
      (len) => {
        if (len > 0 && !modelsHydrated.value && selectedModels.value.length === 0) {
          const defPreset = savedPresets.value.find(p => p.isDefault);
          if (defPreset?.models?.length) {
            hydrateModelsFromList(defPreset.models, defPreset.id);
            modelsHydrated.value = true;
          } else if (presetsState.value?.lastUsedModels?.length) {
            hydrateModelsFromList(presetsState.value.lastUsedModels, '');
            modelsHydrated.value = true;
          }
        }
      },
    );

    // Auto-select newly arrived session batch once versions load
    Vue.watch(
      () => versions.value.map(v => `${v.id}:${v.batchId || ''}`).join(','),
      () => {
        const trigger = props.externalFocusBatch;
        if (!trigger?.batchId || !props.visible) return;
        if ((selectedVersion.value?.reviewBatchId || selectedVersion.value?.batchId) === trigger.batchId) return;
        const grp = versionGroups.value.find(g => g.kind === 'batch' && g.batchId === trigger.batchId);
        if (grp?.versions?.[0]) {
          selectedTarget.value = {
            archived: false,
            id: grp.versions[0].id,
            bindingRevision: props.bindingRevision,
            filePath: props.filePath,
          };
          if (trigger.openCompare) {
            emit('open-compare-stage', { batch: grp });
          }
        }
      },
    );

    const activeStageEl = () => {
      if (viewMode.value === 'read') return readStageRef.value;
      if (viewMode.value === 'raw') return rawViewerRef.value;
      if (viewMode.value === 'diff') return diffStageRef.value;
      return paraStageRef.value;
    };

    const captureStageScrollRatio = () => {
      const el = activeStageEl();
      if (!el) return;
      const max = el.scrollHeight - el.clientHeight;
      savedScrollRatio = max > 0 ? el.scrollTop / max : 0;
    };

    const restoreStageScrollRatio = () => {
      const el = activeStageEl();
      if (!el || savedScrollRatio <= 0) return;
      const max = el.scrollHeight - el.clientHeight;
      if (max > 0) el.scrollTop = Math.round(savedScrollRatio * max);
    };

    const openGenerateSubPanel = () => {
      subPanel.value = 'generate';
      panelNotice.value = '';
      // Smart default scope: selection if valid selection exists, outline if empty doc, otherwise whole doc
      if (hasValidGenSelection.value) {
        genMode.value = 'rewrite_selection';
      } else if (!String(props.content || '').trim()) {
        genMode.value = 'draft_from_outline';
      } else {
        genMode.value = 'rewrite_doc';
      }
      void hydratePresetsAndRefs();
    };

    // Handle external triggers (Session-started batch OR Reading-mode "Multi-model rewrite")
    Vue.watch(
      () => props.externalFocusBatch?.seq,
      () => {
        const trigger = props.externalFocusBatch;
        if (!trigger || !props.visible) return;
        if (trigger.openSubPanel === 'generate') {
          openGenerateSubPanel();
          return;
        }
        if (trigger.batchId) {
          subPanel.value = '';
          const grp = versionGroups.value.find(g => g.kind === 'batch' && g.batchId === trigger.batchId);
          if (grp?.versions?.[0]) {
            selectedTarget.value = {
              archived: false,
              id: grp.versions[0].id,
              bindingRevision: props.bindingRevision,
              filePath: props.filePath,
            };
            if (trigger.openCompare) {
              emit('open-compare-stage', { batch: grp });
            }
          }
        }
      },
      { immediate: true },
    );

    Vue.watch(
      () => [selectedVersion.value?.id, selectedVersion.value?.status, selectedVersion.value?.bindingRevision, selectedVersion.value?.contentHash, props.visible, versionsSupported.value],
      () => {
        refSelection.text = '';
        ensureSelectedContentLoaded(false);
        Vue.nextTick(restoreStageScrollRatio);
      },
      { immediate: true },
    );

    // 1s live timer while running
    Vue.watch(
      [() => props.visible, hasRunningVersions],
      ([vis, running]) => {
        if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
        if (vis && running) {
          nowTick.value = Date.now();
          tickTimer = setInterval(() => { nowTick.value = Date.now(); }, 1000);
        }
      },
      { immediate: true },
    );

    Vue.onBeforeUnmount(() => {
      clearTimeout(diffTimer);
      if (tickTimer) clearInterval(tickTimer);
      if (openScopeKey) versionsStore?.unregisterOpenScope?.(openScopeKey);
    });

    const toggleSubPanel = (name) => {
      if (subPanel.value === name) {
        subPanel.value = '';
        panelNotice.value = '';
        return;
      }
      if (name === 'generate') openGenerateSubPanel();
      else {
        subPanel.value = name;
        panelNotice.value = '';
      }
    };

    const isModelSelected = (modelRef) => selectedModels.value.some(m => m.modelRef === modelRef);
    const selectedEffortFor = (modelRef) => selectedModels.value.find(m => m.modelRef === modelRef)?.effort || '';
    const toggleModelSelection = (row) => {
      activePresetId.value = '';
      presetCompatibilityWarning.value = '';
      const idx = selectedModels.value.findIndex(m => m.modelRef === row.modelRef);
      if (idx >= 0) {
        selectedModels.value = selectedModels.value.filter(m => m.modelRef !== row.modelRef);
      } else if (selectedModels.value.length < MAX_BATCH_MODELS) {
        selectedModels.value = [...selectedModels.value, { modelRef: row.modelRef, effort: '', label: row.label }];
      }
    };
    const setSelectedEffort = (modelRef, effort) => {
      activePresetId.value = '';
      presetCompatibilityWarning.value = '';
      selectedModels.value = selectedModels.value.map(m => (
        m.modelRef === modelRef ? { ...m, effort: effort || '' } : m
      ));
    };

    const applyPreset = (preset) => {
      if (!preset?.models) return;
      hydrateModelsFromList(preset.models, preset.id);
    };

    const presetTooltip = (preset) => (preset?.models || [])
      .map(m => (m.effort ? `${m.modelRef} (${m.effort})` : m.modelRef))
      .join(' + ');

    const submitSavePreset = async () => {
      if (!newPresetName.value || selectedModels.value.length === 0 || savingPreset.value) return;
      savingPreset.value = true;
      try {
        const res = await versionsStore.savePreset(props.agentId, {
          name: newPresetName.value,
          models: selectedModels.value.map(m => ({
            modelRef: m.modelRef,
            ...(m.effort ? { effort: m.effort } : {}),
            label: m.label,
          })),
          isDefault: newPresetIsDefault.value,
        });
        if (res?.preset?.id) activePresetId.value = res.preset.id;
        newPresetName.value = '';
        newPresetIsDefault.value = false;
        showSavePresetForm.value = false;
        setNotice(tr('creation.versions.presetSavedNotice', 'Model preset saved.'));
      } catch (err) {
        setNotice(err?.message || tr('creation.versions.presetSaveFailed', 'Failed to save preset'), true);
      } finally {
        savingPreset.value = false;
      }
    };

    const removePreset = async (preset) => {
      if (!preset?.id) return;
      try {
        await versionsStore.deletePreset(props.agentId, preset.id);
        if (activePresetId.value === preset.id) activePresetId.value = '';
      } catch (err) {
        setNotice(err?.message || tr('creation.versions.deleteFailed', 'Failed to delete'), true);
      }
    };

    // Reference files & local temporary attachments handlers
    const isRefFileSelected = (relPath) => selectedRefFiles.value.includes(relPath);
    const toggleRefFile = (relPath) => {
      if (isRefFileSelected(relPath)) {
        selectedRefFiles.value = selectedRefFiles.value.filter(p => p !== relPath);
      } else if (selectedRefFiles.value.length < MAX_REF_FILES) {
        selectedRefFiles.value = [...selectedRefFiles.value, relPath];
        void measureRefFile(relPath);
      }
    };

    const triggerAttachmentPicker = () => {
      refFileInputRef.value?.click?.();
    };

    const ingestAttachmentFiles = async (fileList) => {
      const files = Array.from(fileList || []);
      for (const file of files) {
        if (refAttachments.value.length >= MAX_REF_ATTACHMENTS) {
          setNotice(tr('creation.versions.refMaxAttachments', 'At most {count} temporary attachments are allowed.', { count: MAX_REF_ATTACHMENTS }), true);
          break;
        }
        const ext = extOfName(file.name);
        if (ext && !ALLOWED_REF_EXTS.has(ext)) {
          setNotice(tr('creation.versions.refInvalidExt', 'Only .md / .txt text files can be attached as reference: {name}', { name: file.name }), true);
          continue;
        }
        if (file.size > MAX_ATTACHMENT_BYTES) {
          setNotice(tr('creation.versions.refTooLarge', 'Reference file "{name}" exceeds the 512 KiB limit.', { name: file.name }), true);
          continue;
        }
        try {
          const text = await file.text();
          if (hasDisallowedBinaryChars(text)) {
            setNotice(tr('creation.versions.refBinaryRejected', '"{name}" appears to be binary and cannot be used as text reference.', { name: file.name }), true);
            continue;
          }
          refAttachments.value = [
            ...refAttachments.value,
            { id: `att-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, name: file.name, content: text },
          ];
        } catch {
          setNotice(tr('creation.versions.refReadFailed', 'Failed to read "{name}".', { name: file.name }), true);
        }
      }
    };

    const onRefAttachmentInput = async (ev) => {
      await ingestAttachmentFiles(ev.target?.files);
      if (ev.target) ev.target.value = '';
    };

    const onRefAttachmentDrop = async (ev) => {
      draggingRefFiles.value = false;
      await ingestAttachmentFiles(ev.dataTransfer?.files);
    };

    const removeRefAttachment = (idx) => {
      refAttachments.value = refAttachments.value.filter((_, i) => i !== idx);
    };

    const submitManualSnapshot = async () => {
      if (!canOperate.value || savingSnapshot.value) return;
      savingSnapshot.value = true;
      panelNotice.value = '';
      try {
        const label = snapshotLabel.value || `${tr('creation.versions.defaultLabel', 'Snapshot')} ${formatShortTime(new Date().toISOString())}`;
        const res = await versionsStore.createManualVersion(
          props.agentId, props.creationId, props.bindingRevision, props.filePath,
          { label, note: snapshotNote.value, content: props.content || '' },
        );
        snapshotLabel.value = '';
        snapshotNote.value = '';
        subPanel.value = '';
        if (res?.version?.id) {
          selectedTarget.value = { archived: false, id: res.version.id, bindingRevision: props.bindingRevision, filePath: props.filePath };
        }
        setNotice(tr('creation.versions.savedNotice', 'Version saved.'));
      } catch (err) {
        setNotice(err?.message || tr('creation.versions.saveFailed', 'Failed to save version'), true);
      } finally {
        savingSnapshot.value = false;
      }
    };

    const requestDiskSnapshot = () => {
      if (!canOperate.value || savingSnapshot.value) return;
      emit('snapshot-disk-copy', {
        label: snapshotLabel.value || '',
        note: snapshotNote.value || '',
        onDone: (ok, message, version) => {
          if (ok && version?.id) {
            selectedTarget.value = { archived: false, id: version.id, bindingRevision: props.bindingRevision, filePath: props.filePath };
            snapshotLabel.value = '';
            snapshotNote.value = '';
            subPanel.value = '';
          }
          if (message) setNotice(message, !ok);
        },
      });
    };

    const submitGenerateBatch = async () => {
      if (!canOperate.value || startingBatch.value || selectedModels.value.length === 0) return;
      const sel = effectiveGenSelection.value;
      if (genMode.value === 'rewrite_selection' && !sel) {
        setNotice(tr('creation.versions.selectTextFirst', 'Select text in the document first'), true);
        return;
      }
      if (genMode.value === 'draft_from_outline' && !genOutline.value.trim()) {
        setNotice(tr('creation.versions.outlineRequired', 'Provide an outline to draft from.'), true);
        return;
      }
      startingBatch.value = true;
      panelNotice.value = '';
      try {
        const res = await versionsStore.generateVersions(
          props.agentId, props.creationId, props.bindingRevision, props.filePath,
          {
            mode: genMode.value,
            prompt: genPrompt.value,
            ...(genMode.value !== 'draft_from_outline' ? { baseContent: props.content || '' } : {}),
            ...(genMode.value === 'rewrite_selection' ? {
              selectionStart: sel.rawStart,
              selectionEnd: sel.rawEnd,
            } : {}),
            ...(genMode.value === 'draft_from_outline' ? { outline: genOutline.value } : {}),
            ...(genIncludeExtraContext.value && genExtraContext.value.trim() ? { extraContext: genExtraContext.value } : {}),
            referenceFiles: selectedRefFiles.value.slice(),
            ...(refAttachments.value.length > 0 ? {
              referenceAttachments: refAttachments.value.map(a => ({ name: a.name, content: a.content })),
            } : {}),
            models: selectedModels.value.map(m => ({
              modelRef: m.modelRef,
              ...(m.effort ? { effort: m.effort } : {}),
              label: m.label,
            })),
            locale: getLocale(),
            category: props.category,
          },
        );
        subPanel.value = '';
        viewMode.value = 'read';
        if (res?.versions?.[0]?.id) {
          selectedTarget.value = { archived: false, id: res.versions[0].id, bindingRevision: props.bindingRevision, filePath: props.filePath };
        }
        // Automatically open 3-column side-by-side stage for multi-model batches (2+ models)
        if (Array.isArray(res?.versions) && res.versions.length >= 2) {
          Vue.nextTick(() => {
            const grp = versionGroups.value.find(g => g.kind === 'batch' && g.batchId === res.batchId);
            if (grp) emit('open-compare-stage', { batch: grp });
          });
        }
      } catch (err) {
        setNotice(err?.errorCode === 'unsupported_capability'
          ? tr('creation.versions.enhancedUpgrade', 'Upgrade the Agent to use reference files, presets, or retry and continue candidates.')
          : err?.message || tr('creation.versions.generateFailed', 'Failed to start version generation'), true);
      } finally {
        startingBatch.value = false;
      }
    };

    const requestContinueSelected = () => {
      const ver = selectedVersion.value;
      if (!ver || (!isRetryableDocVersion(ver) && !(ver.status === 'ready' && ver.incomplete))) return;
      emit('continue-version', ver);
    };

    const openCompareStageForActiveBatch = () => {
      if (activeBatchGroup.value) {
        emit('open-compare-stage', { batch: activeBatchGroup.value });
      }
    };

    const switchBatchCandidate = (ver) => {
      captureStageScrollRatio();
      selectedTarget.value = { archived: false, id: ver.id, bindingRevision: props.bindingRevision, filePath: props.filePath };
    };

    const cancelSingleVersion = async (versionId) => {
      try {
        await versionsStore?.cancelVersion?.(props.agentId, props.creationId, props.bindingRevision, props.filePath, versionId);
      } catch (err) {
        setNotice(err?.message || tr('creation.versions.cancelFailed', 'Failed to cancel generation'), true);
      }
    };

    const cancelRunningBatch = async () => {
      const ids = runningVersions.value.map(v => v.id);
      if (ids.length) await versionsStore?.cancelBatch?.(props.agentId, props.creationId, props.bindingRevision, props.filePath, ids);
    };

    const onSelectGroupOrVersion = (key) => {
      if (!key) return;
      const grp = versionGroups.value.find(g => g.key === key);
      if (grp?.versions?.[0]) {
        selectedTarget.value = {
          archived: false,
          id: grp.versions[0].id,
          bindingRevision: props.bindingRevision,
          filePath: props.filePath,
        };
      }
    };

    const toggleArchivedView = () => {
      showArchived.value = !showArchived.value;
      if (showArchived.value && canOperate.value) {
        void versionsStore?.loadArchivedVersions?.(props.agentId, props.creationId, props.bindingRevision).catch(() => {});
      }
    };

    const selectArchivedVersion = (ver) => {
      if (!ver) return;
      selectedTarget.value = { archived: true, id: ver.id, bindingRevision: ver.bindingRevision, filePath: ver.filePath };
    };

    const isSelectedArchived = (ver) => Boolean(
      selectedTarget.value?.archived
      && selectedTarget.value.id === ver.id
      && selectedTarget.value.bindingRevision === ver.bindingRevision
      && selectedTarget.value.filePath === ver.filePath,
    );

    const loadMoreVersions = () => {
      if (!canOperate.value || !nextCursor.value) return;
      void versionsStore?.loadVersions?.(
        props.agentId, props.creationId, props.bindingRevision, props.filePath,
        { cursor: nextCursor.value, append: true },
      ).catch(() => {});
    };

    const loadMoreArchived = () => {
      if (!canOperate.value || !archivedNextCursor.value) return;
      void versionsStore?.loadArchivedVersions?.(
        props.agentId, props.creationId, props.bindingRevision,
        { cursor: archivedNextCursor.value, append: true },
      ).catch(() => {});
    };

    const onRawViewerSelect = () => {
      const el = rawViewerRef.value;
      if (!el) return;
      const start = el.selectionStart ?? 0;
      const end = el.selectionEnd ?? 0;
      if (end <= start) {
        refSelection.text = '';
        return;
      }
      const text = el.value.slice(start, end);
      if (!text.trim()) {
        refSelection.text = '';
        return;
      }
      const { lineStart, lineEnd } = versionLineRange(el.value, start, end);
      refSelection.text = text;
      refSelection.start = start;
      refSelection.end = end;
      refSelection.lineStart = lineStart;
      refSelection.lineEnd = lineEnd;
    };

    const pickCurrentSelection = (mode) => {
      if (!refSelection.text) return;
      emit('pick-excerpt', {
        mode,
        text: refSelection.text,
        version: selectedVersion.value,
        lineStart: refSelection.lineStart,
        lineEnd: refSelection.lineEnd,
      });
    };

    const copyCurrentSelection = () => {
      if (!refSelection.text) return;
      emit('copy-excerpt', { text: refSelection.text });
    };

    const quoteCurrentSelection = () => {
      if (!refSelection.text || !selectedVersion.value) return;
      emit('quote-excerpt', {
        text: refSelection.text,
        version: selectedVersion.value,
        lineStart: refSelection.lineStart,
        lineEnd: refSelection.lineEnd,
      });
    };

    const pickParagraph = (block) => {
      if (!block?.text) return;
      emit('pick-excerpt', {
        mode: props.editorCursorValid ? 'insert' : 'append',
        text: block.text,
        version: selectedVersion.value,
        lineStart: block.lineStart,
        lineEnd: block.lineEnd,
      });
    };

    const copyParagraph = (block) => {
      if (!block?.text) return;
      emit('copy-excerpt', { text: block.text });
    };

    const quoteParagraph = (block) => {
      if (!block?.text || !selectedVersion.value) return;
      emit('quote-excerpt', {
        text: block.text,
        version: selectedVersion.value,
        lineStart: block.lineStart,
        lineEnd: block.lineEnd,
      });
    };

    const requestApplySelected = () => {
      const ver = selectedVersion.value;
      if (!ver || ver.status !== 'ready' || selectedIsArchived.value) return;
      const warnParts = [];
      if (ver.incomplete) {
        warnParts.push(tr('creation.versions.confirmApplyIncompleteWarn', 'Warning: this version hit the output limit and is marked incomplete.'));
      }
      if (selectedIsStaleBase.value) {
        warnParts.push(tr('creation.versions.confirmApplyStaleWarn', 'Warning: the document changed after this version was generated.'));
      }
      warnParts.push(tr(
        'creation.versions.confirmApply',
        'Replace the current file with “{label}”? The current disk file and any different unsaved draft will be backed up as versions first.',
        { label: ver.label },
      ));
      const confirmed = typeof window !== 'undefined' && typeof window.confirm === 'function'
        ? window.confirm(warnParts.join('\n\n'))
        : true;
      if (!confirmed) return;
      emit('apply-version', {
        version: ver,
        onDone: (ok, message) => {
          if (message) setNotice(message, !ok);
        },
      });
    };

    const deleteSelectedVersion = async () => {
      const ver = selectedVersion.value;
      if (!ver || ver.status === 'running' || deletingId.value) return;
      const confirmed = typeof window !== 'undefined' && typeof window.confirm === 'function'
        ? window.confirm(tr('creation.versions.confirmDelete', 'Delete version “{label}”? This cannot be undone.', { label: ver.label }))
        : true;
      if (!confirmed) return;
      deletingId.value = ver.id;
      try {
        await versionsStore.deleteVersion(
          props.agentId, props.creationId, props.bindingRevision, ver.filePath, ver.id,
          { bindingRevision: ver.bindingRevision },
        );
        selectedTarget.value = null;
        setNotice(tr('creation.versions.deletedNotice', 'Version deleted.'));
      } catch (err) {
        setNotice(err?.message || tr('creation.versions.deleteFailed', 'Failed to delete version'), true);
      } finally {
        deletingId.value = '';
      }
    };

    const downloadSelectedVersion = () => {
      const ver = selectedVersion.value;
      if (!ver || ver.status !== 'ready' || !selectedContentLoaded.value) return;
      const text = selectedContentText.value;
      const safeLabel = String(ver.label || ver.id).replace(/[^a-zA-Z0-9._\-\u4e00-\u9fff]+/g, '_').slice(0, 48);
      const base = String(props.fileName || 'document.md');
      const dot = base.lastIndexOf('.');
      const name = dot > 0 ? `${base.slice(0, dot)}-${safeLabel}${base.slice(dot)}` : `${base}-${safeLabel}.md`;
      const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      try {
        const a = document.createElement('a');
        a.href = url;
        a.download = name;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
      } finally {
        URL.revokeObjectURL(url);
      }
    };

    const letterFor = idx => LETTERS[idx] || String(idx + 1);

    const runningChipStatus = (ver) => {
      const stream = versionsStore?.getStream?.(props.agentId, props.creationId, ver.bindingRevision, ver.filePath, ver.id);
      const started = stream?.startedAt || Date.parse(ver.createdAt) || nowTick.value;
      const elapsed = formatElapsedDuration(nowTick.value - started);
      const chars = stream?.text?.length || 0;
      if (stream?.phase === 'continuing') {
        return tr('creation.versions.phaseContinuing', 'Continuing (part {round}) · {elapsed}', { round: (stream.continuationRound || 1) + 1, elapsed });
      }
      if (chars > 0 || stream?.phase === 'streaming') {
        return tr('creation.versions.phaseStreaming', 'Writing · {chars} chars · {elapsed}', { chars, elapsed });
      }
      return tr('creation.versions.phaseThinking', 'Reasoning… {elapsed}', { elapsed });
    };

    const sourceBadge = (source) => {
      if (source === 'model') return tr('creation.versions.sourceModel', 'AI');
      if (source === 'auto-backup') return tr('creation.versions.sourceBackup', 'Backup');
      return tr('creation.versions.sourceManual', 'Manual');
    };

    const statusLabel = (status) => {
      if (status === 'failed') return tr('creation.versions.statusFailed', 'Generation failed');
      if (status === 'cancelled') return tr('creation.versions.statusCancelled', 'Cancelled');
      if (status === 'interrupted') return tr('creation.versions.statusInterrupted', 'Interrupted by restart');
      return status;
    };

    const groupOptionLabel = (grp) => {
      if (grp.kind === 'batch' && grp.versions.length > 1) {
        const runningCnt = grp.versions.filter(v => v.status === 'running').length;
        const modeTag = grp.mode === 'rewrite_selection'
          ? tr('creation.versions.modeSelection', 'Selection')
          : (grp.mode === 'draft_from_outline' ? tr('creation.versions.modeOutline', 'Outline') : tr('creation.versions.modeDoc', 'Doc'));
        const names = grp.versions.map(v => v.label).join(' / ');
        const runTag = runningCnt > 0 ? ` [${runningCnt} ${tr('creation.status.running', 'Running')}]` : '';
        return `${grp.versions.length}× ${modeTag} (${names})${runTag} · ${formatShortTime(grp.createdAt)}`;
      }
      const ver = grp.versions[0];
      const statusSuffix = ver.status === 'running'
        ? ` [${tr('creation.status.running', 'Running')}]`
        : (ver.incomplete ? ` [${tr('creation.versions.incompleteBadge', 'Incomplete')}]` : (ver.status !== 'ready' ? ` [${statusLabel(ver.status)}]` : ''));
      const modelPart = ver.modelRef ? ` · ${ver.modelRef}` : '';
      return `${ver.label}${modelPart}${statusSuffix} · ${formatShortTime(ver.createdAt)}`;
    };

    return {
      tr,
      maxBatchModels: MAX_BATCH_MODELS,
      enhancedVersionsSupported,
      isRetryableDocVersion,
      maxRefFiles: MAX_REF_FILES,
      maxRefAttachments: MAX_REF_ATTACHMENTS,
      softRefCharWarning: SOFT_REFERENCE_CHAR_WARNING,
      subPanel,
      viewMode,
      showFragmentOnly,
      showArchived,
      snapshotLabel,
      snapshotNote,
      savingSnapshot,
      deletingId,
      panelNotice,
      panelNoticeError,
      selectedModels,
      savedPresets,
      activePresetId,
      showSavePresetForm,
      newPresetName,
      newPresetIsDefault,
      savingPreset,
      presetCompatibilityWarning,
      genMode,
      genPrompt,
      genOutline,
      genIncludeExtraContext,
      genExtraContext,
      startingBatch,
      refsExpanded,
      refFileSearch,
      selectedRefFiles,
      refAttachments,
      refFileInputRef,
      draggingRefFiles,
      availableProjectRefFiles,
      filteredProjectRefFiles,
      totalRefCount,
      totalRefChars,
      effectiveGenSelection,
      effectiveGenSelectionChars,
      effectiveGenSelectionSnippet,
      readStageRef,
      rawViewerRef,
      diffStageRef,
      paraStageRef,
      refSelection,
      excerptPreview,
      versionsSupported,
      canOperate,
      versions,
      versionGroups,
      activeBatchGroup,
      selectedGroupOrVersionKey,
      bucketLoading,
      nextCursor,
      archivedCount,
      archivedVersions,
      archivedLoading,
      archivedNextCursor,
      runningVersions,
      hasRunningVersions,
      modelRows,
      hasValidGenSelection,
      selectedVersion,
      selectedIsArchived,
      selectedContentLoading,
      selectedContentError,
      selectedContentLoaded,
      selectedContentText,
      selectedHasFragment,
      selectedDisplayText,
      selectedRenderedHtml,
      selectedIsStaleBase,
      selectedStreamText,
      selectedStreamHtml,
      paragraphBlocks,
      diffHunks,
      openGenerateSubPanel,
      toggleSubPanel,
      isModelSelected,
      selectedEffortFor,
      toggleModelSelection,
      setSelectedEffort,
      applyPreset,
      presetTooltip,
      submitSavePreset,
      removePreset,
      isRefFileSelected,
      toggleRefFile,
      formatRefFileChars,
      triggerAttachmentPicker,
      onRefAttachmentInput,
      onRefAttachmentDrop,
      removeRefAttachment,
      submitManualSnapshot,
      requestDiskSnapshot,
      submitGenerateBatch,
      requestContinueSelected,
      openCompareStageForActiveBatch,
      switchBatchCandidate,
      cancelSingleVersion,
      cancelRunningBatch,
      onSelectGroupOrVersion,
      toggleArchivedView,
      selectArchivedVersion,
      isSelectedArchived,
      loadMoreVersions,
      loadMoreArchived,
      onRawViewerSelect,
      captureStageScrollRatio,
      pickCurrentSelection,
      copyCurrentSelection,
      quoteCurrentSelection,
      pickParagraph,
      copyParagraph,
      quoteParagraph,
      requestApplySelected,
      deleteSelectedVersion,
      downloadSelectedVersion,
      reloadSelectedContent,
      letterFor,
      runningChipStatus,
      sourceBadge,
      statusLabel,
      groupOptionLabel,
      formatShortTime,
    };
  },
};
