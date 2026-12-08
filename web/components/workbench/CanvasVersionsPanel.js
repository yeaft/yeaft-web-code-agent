import { useCreationDocVersionsStore, supportsCreationDocVersions } from '../../stores/creation-doc-versions.js';
import { useChatStore } from '../../stores/chat.js';
import { composerModelCatalog, buildModelSelectionRows } from '../../utils/modelRefs.js';
import { computeInlineDiff } from '../../utils/creation-categories.js';
import { splitVersionParagraphs, versionLineRange } from '../../utils/creation-doc-versions.js';
import { getLocale } from '../../utils/i18n.js';

const MAX_BATCH_MODELS = 4;
const DIFF_DEBOUNCE_MS = 220;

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
    category: { type: String, default: 'book' },
    routeKey: { type: String, default: '' },
    isDirty: { type: Boolean, default: false },
    hasDiskConflict: { type: Boolean, default: false },
    editorBusy: { type: Boolean, default: false },
    editorCursorValid: { type: Boolean, default: false },
    editorSelectionValid: { type: Boolean, default: false },
    editorSelectionInfo: { type: Object, default: null },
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
        <section v-if="subPanel === 'generate'" class="canvas-versions-form" :aria-label="tr('creation.versions.multiModel', 'Multi-model')">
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

          <div class="canvas-versions-mode-row" role="radiogroup" :aria-label="tr('creation.versions.modeLabel', 'Generation mode')">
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
              :class="{ active: genMode === 'rewrite_selection' }"
              :aria-checked="genMode === 'rewrite_selection'"
              :disabled="!hasValidGenSelection"
              :title="!hasValidGenSelection ? tr('creation.versions.selectTextFirst', 'Select text in the editor first') : undefined"
              @click="genMode = 'rewrite_selection'"
            >{{ tr('creation.versions.modeSelection', 'Rewrite selection') }}</button>
            <button
              type="button"
              role="radio"
              class="canvas-tool-btn"
              :class="{ active: genMode === 'draft_from_outline' }"
              :aria-checked="genMode === 'draft_from_outline'"
              @click="genMode = 'draft_from_outline'"
            >{{ tr('creation.versions.modeOutline', 'From outline') }}</button>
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

          <label class="canvas-versions-extra-toggle">
            <input type="checkbox" v-model="genIncludeExtraContext" />
            <span>{{ tr('creation.versions.addExtraContext', 'Include extra context (explicit)') }}</span>
          </label>
          <textarea
            v-if="genIncludeExtraContext"
            v-model="genExtraContext"
            class="canvas-versions-textarea"
            rows="2"
            :placeholder="tr('creation.versions.extraContextPlaceholder', 'Paste character notes, style guide, or reference snippet…')"
          ></textarea>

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

        <!-- Version Selector Bar -->
        <div class="canvas-versions-selector-bar">
          <select
            class="canvas-versions-select"
            :aria-label="tr('creation.versions.selectVersion', 'Select reference version')"
            :value="selectedKey"
            @change="onSelectVersionKey($event.target.value)"
          >
            <option value="" disabled>{{ versions.length ? tr('creation.versions.pickVersion', 'Choose a version…') : tr('creation.versions.noneYet', 'No versions yet') }}</option>
            <option v-for="ver in versions" :key="ver.id" :value="'current:' + ver.id">
              {{ versionOptionLabel(ver) }}
            </option>
          </select>

          <button
            v-if="archivedCount > 0 || showArchived"
            type="button"
            class="canvas-tool-btn"
            :class="{ active: showArchived }"
            @click="toggleArchivedView"
          >{{ tr('creation.versions.archivedToggle', 'Previous ({count})', { count: archivedCount }) }}</button>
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

        <!-- Active Batch Progress Chips -->
        <div v-if="runningVersions.length > 0" class="canvas-versions-running-strip">
          <div v-for="ver in runningVersions" :key="ver.id" class="canvas-versions-running-chip">
            <span class="spinner-mini" aria-hidden="true"></span>
            <span class="canvas-versions-running-label">{{ ver.label }}</span>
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
              <strong class="canvas-versions-meta-title">{{ selectedVersion.label }}</strong>
              <span class="canvas-versions-meta-sub">
                {{ sourceBadge(selectedVersion.source) }}
                <template v-if="selectedVersion.modelRef"> · {{ selectedVersion.modelRef }}</template>
                <template v-if="selectedVersion.effort"> ({{ selectedVersion.effort }})</template>
                <template v-if="selectedVersion.status === 'ready'"> · {{ tr('creation.canvas.wordCount', '{count} words', { count: selectedVersion.wordCount }) }}</template>
                · {{ formatShortTime(selectedVersion.createdAt) }}
              </span>
              <span v-if="selectedVersion.note" class="canvas-versions-meta-note">{{ selectedVersion.note }}</span>
              <span v-if="selectedIsArchived" class="canvas-versions-archived-pill">{{ tr('creation.versions.archivedReadOnly', 'Previous workspace · excerpt/delete only') }}</span>
            </div>

            <div class="canvas-versions-meta-actions">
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

          <!-- View mode tabs (Raw / Diff / Paragraphs) -->
          <div v-if="selectedVersion.status === 'ready'" class="canvas-versions-view-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              class="canvas-seg-btn"
              :class="{ active: viewMode === 'raw' }"
              :aria-selected="viewMode === 'raw'"
              @click="viewMode = 'raw'"
            >{{ tr('creation.versions.viewRaw', 'Source') }}</button>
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
                <span>{{ tr('creation.versions.generating', 'Generating candidate…') }}</span>
                <button type="button" class="btn-secondary canvas-versions-btn" @click="cancelSingleVersion(selectedVersion.id)">
                  {{ tr('common.cancel', 'Cancel') }}
                </button>
              </div>
              <pre v-if="selectedStreamText" class="canvas-versions-raw-text">{{ selectedStreamText }}</pre>
              <div v-else class="canvas-versions-empty-inline">{{ tr('creation.versions.waitingOutput', 'Waiting for model output…') }}</div>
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

            <!-- Raw text view (selectable for arbitrary excerpt picking) -->
            <textarea
              v-else-if="viewMode === 'raw'"
              ref="rawViewerRef"
              class="canvas-versions-raw-textarea"
              readonly
              :value="selectedContentText"
              :aria-label="tr('creation.versions.rawContentLabel', 'Reference version text')"
              @select="onRawViewerSelect"
              @mouseup="onRawViewerSelect"
              @keyup="onRawViewerSelect"
            ></textarea>

            <!-- Diff view (read-only; left = current draft, right = selected version) -->
            <div v-else-if="viewMode === 'diff'" class="canvas-versions-diff-wrap">
              <div class="canvas-versions-diff-legend">
                <span>{{ tr('creation.versions.diffLegend', 'Comparing current draft → selected version (read-only). Switch to Source or Paragraphs to pick text.') }}</span>
              </div>
              <pre class="canvas-versions-diff-body"><template v-for="(hunk, idx) in diffHunks" :key="idx"><span v-if="hunk.type === 'equal'">{{ hunk.text }}</span><del v-else-if="hunk.type === 'del'" class="canvas-versions-diff-del">{{ hunk.text }}</del><ins v-else class="canvas-versions-diff-add">{{ hunk.text }}</ins></template></pre>
            </div>

            <!-- Paragraph blocks view -->
            <div v-else class="canvas-versions-paragraphs">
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
            <button type="button" class="btn-primary canvas-versions-btn" @click="subPanel = 'generate'">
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
      if (translated && translated !== key) return translated;
      let text = fallback ?? key;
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
    const viewMode = Vue.ref('raw'); // 'raw' | 'diff' | 'paragraphs'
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
    const genMode = Vue.ref('rewrite_doc');
    const genPrompt = Vue.ref('');
    const genOutline = Vue.ref('');
    const genIncludeExtraContext = Vue.ref(false);
    const genExtraContext = Vue.ref('');
    const startingBatch = Vue.ref(false);

    // Raw text selection state
    const rawViewerRef = Vue.ref(null);
    const refSelection = Vue.reactive({ text: '', start: 0, end: 0, lineStart: undefined, lineEnd: undefined });

    const setNotice = (message, isError = false) => {
      panelNotice.value = String(message || '');
      panelNoticeError.value = Boolean(isError);
    };

    const versionsSupported = Vue.computed(() => supportsCreationDocVersions(chatStore, props.agentId));
    const canOperate = Vue.computed(() => Boolean(
      versionsSupported.value && props.agentId && props.creationId && props.bindingRevision && props.filePath,
    ));

    const bucket = Vue.computed(() => (
      canOperate.value
        ? versionsStore?.getBucket?.(props.agentId, props.creationId, props.bindingRevision, props.filePath)
        : null
    ));
    const versions = Vue.computed(() => bucket.value?.versions || []);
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

    const hasValidGenSelection = Vue.computed(() => Boolean(
      props.editorSelectionInfo
      && Number.isInteger(props.editorSelectionInfo.rawStart)
      && Number.isInteger(props.editorSelectionInfo.rawEnd)
      && props.editorSelectionInfo.rawEnd > props.editorSelectionInfo.rawStart,
    ));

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
      return versions.value[0] || null;
    });

    const selectedIsArchived = Vue.computed(() => Boolean(
      selectedTarget.value?.archived && selectedVersion.value,
    ));

    const selectedKey = Vue.computed(() => {
      if (!selectedVersion.value || selectedIsArchived.value) return '';
      return `current:${selectedVersion.value.id}`;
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

    const selectedStream = Vue.computed(() => {
      const ver = selectedVersion.value;
      if (!ver || ver.status !== 'running' || !canOperate.value) return null;
      return versionsStore?.getStream?.(
        props.agentId, props.creationId, ver.bindingRevision, ver.filePath, ver.id,
      ) || null;
    });
    const selectedStreamText = Vue.computed(() => selectedStream.value?.text || '');

    const paragraphBlocks = Vue.computed(() => (
      viewMode.value === 'paragraphs' && selectedVersion.value?.status === 'ready'
        ? splitVersionParagraphs(selectedContentText.value)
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
        diffHunks.value = computeInlineDiff(props.content || '', selectedContentText.value || '');
      }, DIFF_DEBOUNCE_MS);
    };
    Vue.watch([viewMode, () => props.content, selectedContentText, () => selectedVersion.value?.id], scheduleDiff, { immediate: true });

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
      }
    };

    Vue.watch(
      () => [props.visible, props.agentId, props.creationId, props.bindingRevision, props.filePath, versionsSupported.value],
      () => {
        selectedTarget.value = null;
        refSelection.text = '';
        panelNotice.value = '';
        showArchived.value = false;
        syncOpenScope();
      },
      { immediate: true },
    );

    Vue.watch(
      () => [selectedVersion.value?.id, selectedVersion.value?.status, selectedVersion.value?.bindingRevision, props.visible],
      () => {
        refSelection.text = '';
        ensureSelectedContentLoaded(false);
      },
      { immediate: true },
    );

    Vue.onBeforeUnmount(() => {
      clearTimeout(diffTimer);
      if (openScopeKey) versionsStore?.unregisterOpenScope?.(openScopeKey);
    });

    const toggleSubPanel = (name) => {
      subPanel.value = subPanel.value === name ? '' : name;
      panelNotice.value = '';
    };

    const isModelSelected = (modelRef) => selectedModels.value.some(m => m.modelRef === modelRef);
    const selectedEffortFor = (modelRef) => selectedModels.value.find(m => m.modelRef === modelRef)?.effort || '';
    const toggleModelSelection = (row) => {
      const idx = selectedModels.value.findIndex(m => m.modelRef === row.modelRef);
      if (idx >= 0) {
        selectedModels.value = selectedModels.value.filter(m => m.modelRef !== row.modelRef);
      } else if (selectedModels.value.length < MAX_BATCH_MODELS) {
        selectedModels.value = [...selectedModels.value, { modelRef: row.modelRef, effort: '', label: row.label }];
      }
    };
    const setSelectedEffort = (modelRef, effort) => {
      selectedModels.value = selectedModels.value.map(m => (
        m.modelRef === modelRef ? { ...m, effort: effort || '' } : m
      ));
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
      if (genMode.value === 'rewrite_selection' && !hasValidGenSelection.value) {
        setNotice(tr('creation.versions.selectTextFirst', 'Select text in the editor first'), true);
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
              selectionStart: props.editorSelectionInfo.rawStart,
              selectionEnd: props.editorSelectionInfo.rawEnd,
            } : {}),
            ...(genMode.value === 'draft_from_outline' ? { outline: genOutline.value } : {}),
            ...(genIncludeExtraContext.value && genExtraContext.value.trim() ? { extraContext: genExtraContext.value } : {}),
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
        viewMode.value = 'raw';
        if (res?.versions?.[0]?.id) {
          selectedTarget.value = { archived: false, id: res.versions[0].id, bindingRevision: props.bindingRevision, filePath: props.filePath };
        }
      } catch (err) {
        setNotice(err?.message || tr('creation.versions.generateFailed', 'Failed to start version generation'), true);
      } finally {
        startingBatch.value = false;
      }
    };

    const cancelSingleVersion = async (versionId) => {
      try {
        await versionsStore?.cancelVersion?.(props.agentId, versionId);
      } catch (err) {
        setNotice(err?.message || tr('creation.versions.cancelFailed', 'Failed to cancel generation'), true);
      }
    };

    const cancelRunningBatch = async () => {
      const ids = runningVersions.value.map(v => v.id);
      if (ids.length) await versionsStore?.cancelBatch?.(props.agentId, ids);
    };

    const onSelectVersionKey = (value) => {
      if (!value || !value.startsWith('current:')) return;
      const id = value.slice('current:'.length);
      selectedTarget.value = { archived: false, id, bindingRevision: props.bindingRevision, filePath: props.filePath };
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
      const raw = selectedContentText.value;
      // Map LF-normalized textarea offsets cleanly (browsers normalize \r\n to \n in textarea.value).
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
      void raw;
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
      const confirmed = typeof window !== 'undefined' && typeof window.confirm === 'function'
        ? window.confirm(tr(
          'creation.versions.confirmApply',
          'Replace the current file with “{label}”? The current disk file and any different unsaved draft will be backed up as versions first.',
          { label: ver.label },
        ))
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

    const versionOptionLabel = (ver) => {
      const statusSuffix = ver.status === 'running'
        ? ` [${tr('creation.status.running', 'Running')}]`
        : (ver.status !== 'ready' ? ` [${statusLabel(ver.status)}]` : '');
      const modelPart = ver.modelRef ? ` · ${ver.modelRef}` : '';
      return `${ver.label}${modelPart}${statusSuffix} · ${formatShortTime(ver.createdAt)}`;
    };

    return {
      tr,
      maxBatchModels: MAX_BATCH_MODELS,
      subPanel,
      viewMode,
      showArchived,
      snapshotLabel,
      snapshotNote,
      savingSnapshot,
      deletingId,
      panelNotice,
      panelNoticeError,
      selectedModels,
      genMode,
      genPrompt,
      genOutline,
      genIncludeExtraContext,
      genExtraContext,
      startingBatch,
      rawViewerRef,
      refSelection,
      excerptPreview,
      versionsSupported,
      canOperate,
      versions,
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
      selectedKey,
      selectedContentLoading,
      selectedContentError,
      selectedContentLoaded,
      selectedContentText,
      selectedStreamText,
      paragraphBlocks,
      diffHunks,
      toggleSubPanel,
      isModelSelected,
      selectedEffortFor,
      toggleModelSelection,
      setSelectedEffort,
      submitManualSnapshot,
      requestDiskSnapshot,
      submitGenerateBatch,
      cancelSingleVersion,
      cancelRunningBatch,
      onSelectVersionKey,
      toggleArchivedView,
      selectArchivedVersion,
      isSelectedArchived,
      loadMoreVersions,
      loadMoreArchived,
      onRawViewerSelect,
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
      sourceBadge,
      statusLabel,
      versionOptionLabel,
      formatShortTime,
    };
  },
};
