import PaneResizeHandle from '../PaneResizeHandle.js';
import { useCreationDocVersionsStore, isRetryableDocVersion } from '../../stores/creation-doc-versions.js';
import { computeInlineDiff } from '../../utils/creation-categories.js';
import {
  detectLineEnding,
  formatElapsedDuration,
} from '../../utils/creation-doc-versions.js';
import { alignBatchParagraphs } from '../../utils/creation-paragraph-align.js';
import {
  clearFusionDraft,
  composeFusionText,
  emptyFusionState,
  fusionAlignmentSignature,
  fusionStateIsEmpty,
  loadFusionDraft,
  normalizeFusionState,
  remapFusionState,
  resolveFusionRows,
  saveFusionDraft,
  textFingerprint,
} from '../../utils/creation-fusion.js';

const LETTERS = ['A', 'B', 'C', 'D'];
const STREAM_ALIGN_INTERVAL_MS = 700;
const SAVE_DEBOUNCE_MS = 350;
const MAX_UNDO = 60;

function useSafeVersionsStore() {
  try { return useCreationDocVersionsStore(); } catch { return null; }
}

function countWordsSimple(text) {
  const src = String(text || '').trim();
  if (!src) return 0;
  const cjk = (src.match(/[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/g) || []).length;
  const rest = src.replace(/[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/g, ' ').trim();
  const latin = rest ? rest.split(/\s+/).filter(Boolean).length : 0;
  return cjk + latin;
}

const cloneState = state => normalizeFusionState(JSON.parse(JSON.stringify(state || emptyFusionState())));

// Only the sticky header owns handles. Each one transfers space between
// neighbors; the shared grid template keeps all story beats aligned.
function useFusionColumns(candidates) {
  const gridRef = Vue.ref(null);
  const gridWidth = Vue.ref(0);
  const columnId = `fusion-${Vue.useId()}`;
  const gutter = 36;
  const minimum = 152;
  const shares = Vue.ref(null);
  const resetColumns = () => { shares.value = null; };
  Vue.watch(() => candidates.value.map(item => item.version.id).join(','), resetColumns);
  Vue.watch(gridRef, (grid, _, cleanup) => {
    if (!grid || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => { gridWidth.value = grid.clientWidth; });
    observer.observe(grid);
    cleanup(() => observer.disconnect());
  });
  const spare = Vue.computed(() => gridWidth.value - gutter - minimum * (candidates.value.length + 1));
  const sizes = Vue.computed(() => {
    const unit = (gridWidth.value - gutter) / (candidates.value.length + 1.2);
    if (unit < minimum) return [];
    if (shares.value) return shares.value.map(share => minimum + share * spare.value);
    return [...candidates.value.map(() => unit), unit * 1.2];
  });
  const columnStyle = Vue.computed(() => ({
    '--fuse-gutter': `${gutter}px`,
    '--fuse-widths': sizes.value.length ? sizes.value.map(size => `${size}px`).join(' ')
      : [...candidates.value.map(() => 'minmax(0, 1fr)'), 'minmax(0, 1.2fr)'].join(' '),
  }));
  function resizeColumn(index, size) {
    const widths = sizes.value.slice();
    widths[index + 1] += widths[index] - size;
    widths[index] = size;
    // Keep proportions of free space as the surrounding canvas resizes.
    shares.value = widths.map(width => (width - minimum) / spare.value);
  }
  return { gridRef, columnId, columnStyle, sizes, minimum, resizeColumn, resetColumns };
}

/**
 * Full-width review of one multi-model batch.
 *
 * "Compare & merge" aligns every candidate paragraph by content into story
 * beats, so picking a paragraph from one model keeps the other models on the
 * same beat. The right-hand column is the merged draft: a base version fills
 * unpicked rows, explicit picks override it and any row can be rewritten by
 * hand. The draft persists per batch (see `draftKey`) and survives leaving.
 */
export default {
  name: 'CanvasVersionCompareStage',
  components: { PaneResizeHandle },
  props: {
    visible: { type: Boolean, default: false },
    agentId: { type: String, default: '' },
    creationId: { type: String, default: '' },
    bindingRevision: { type: String, default: '' },
    filePath: { type: String, default: '' },
    fileName: { type: String, default: '' },
    content: { type: String, default: '' },
    currentContentHash: { type: String, default: '' },
    batch: { type: Object, default: null },
    hasDiskConflict: { type: Boolean, default: false },
    editorBusy: { type: Boolean, default: false },
    applyInFlight: { type: Boolean, default: false },
    /** Browser-storage key for this batch's merge draft; empty disables resume. */
    draftKey: { type: String, default: '' },
  },
  emits: [
    'close',
    'apply-version',
    'apply-fused-draft',
    'save-fused-version',
    'continue-version',
    'retry-candidate',
    'cancel-version',
    'copy-excerpt',
    'draft-change',
  ],
  template: `
    <section
      v-if="visible && batch && batchVersions.length > 0"
      class="canvas-compare-stage"
      role="dialog"
      aria-modal="false"
      :aria-label="tr('creation.versions.compareStageTitle', 'Multi-model compare & merge')"
      @keydown="onStageKeydown"
    >
      <header class="canvas-compare-header">
        <div class="canvas-compare-header-left">
          <strong class="canvas-compare-title">{{ tr('creation.versions.compareStageTitle', 'Multi-model compare & merge') }}</strong>
          <span class="canvas-compare-mode-pill">{{ modeLabel(batch.mode) }}</span>
          <button
            v-if="batchRefMeta.length > 0"
            type="button"
            class="canvas-tool-btn canvas-compare-ref-pill"
            :class="{ active: showRefDetails }"
            :aria-expanded="showRefDetails"
            @click="showRefDetails = !showRefDetails"
          >{{ tr('creation.versions.refBadge', 'Refs: {count} ({chars} chars)', { count: batchRefMeta.length, chars: batchRefTotalChars }) }}</button>
          <span v-if="batch.prompt" class="canvas-compare-prompt-chip" :title="batch.prompt">{{ batch.prompt }}</span>
          <!-- Candidates that produced no text stay visible with their recovery action. -->
          <span v-if="problemCandidates.length" class="canvas-fuse-problems" role="status">
            <span
              v-for="item in problemCandidates"
              :key="item.version.id"
              class="canvas-fuse-problem"
              :title="item.version.label + ' · ' + statusText(item.version.status, item.version.errorCode)"
            >
              <span class="canvas-compare-letter">{{ item.letter }}</span>
              <span class="canvas-fuse-problem-label">{{ item.version.label }}</span>
              <span class="canvas-compare-error-text">{{ statusText(item.version.status) }}</span>
              <span v-if="item.version.errorCode" class="canvas-sr-only">({{ item.version.errorCode }})</span>
              <button
                v-if="isRetryableDocVersion(item.version)"
                type="button"
                class="canvas-tool-btn canvas-tool-compact"
                @click="$emit('retry-candidate', item.version)"
              >{{ tr('common.retry', 'Retry') }}</button>
            </span>
          </span>
        </div>
        <div class="canvas-compare-header-right">
          <div class="canvas-compare-seg" role="tablist">
            <button
              type="button"
              role="tab"
              class="canvas-seg-btn"
              :class="{ active: stageMode === 'fuse' }"
              :aria-selected="stageMode === 'fuse'"
              @click="stageMode = 'fuse'"
            >{{ tr('creation.versions.stageFuse', 'Compare & merge') }}</button>
            <button
              type="button"
              role="tab"
              class="canvas-seg-btn"
              :class="{ active: stageMode === 'diff' }"
              :aria-selected="stageMode === 'diff'"
              @click="stageMode = 'diff'"
            >{{ tr('creation.versions.viewDiff', 'Diff') }}</button>
          </div>
          <button
            v-if="isSelectionBatch && stageMode === 'diff'"
            type="button"
            class="canvas-tool-btn"
            :class="{ active: fragmentOnly }"
            @click="fragmentOnly = !fragmentOnly"
          >{{ fragmentOnly ? tr('creation.versions.showingSelectionOnly', 'Selection only') : tr('creation.versions.showingFullChapter', 'Full chapter') }}</button>
          <button
            type="button"
            class="canvas-tool-btn canvas-tool-icon"
            :title="tr('common.close', 'Close')"
            :aria-label="tr('common.close', 'Close')"
            @click="$emit('close')"
          >×</button>
        </div>
      </header>

      <div v-if="showRefDetails && batchRefMeta.length > 0" class="canvas-compare-ref-strip">
        <span v-for="(item, idx) in batchRefMeta" :key="idx" class="canvas-compare-ref-chip">
          {{ item.kind === 'workspace' ? item.path : item.name }}
          <span class="canvas-versions-muted">({{ item.chars }} {{ tr('creation.versions.charsUnit', 'chars') }})</span>
        </span>
      </div>

      <div v-if="isStaleBase" class="canvas-compare-stale-banner" role="status">
        {{ tr('creation.versions.staleBaseWarning', 'The document has been modified since this batch started. Review differences before applying; current content will be backed up automatically.') }}
      </div>

      <details v-if="isSelectionBatch && originalSelectionText" class="canvas-compare-orig-selection">
        <summary>{{ tr('creation.versions.originalSelectionLabel', 'Original selected passage ({chars} chars)', { chars: originalSelectionText.length }) }}</summary>
        <div class="canvas-compare-orig-body">{{ originalSelectionText }}</div>
      </details>

      <!-- Candidate switcher: always in Diff, narrow screens only in Compare & merge. -->
      <div
        v-if="columnCandidates.length"
        class="canvas-fuse-tabs"
        :class="{ 'is-diff': stageMode === 'diff' }"
        role="tablist"
        :aria-label="tr('creation.versions.candidatesLabel', 'Candidates')"
      >
        <button
          v-for="item in columnCandidates"
          :key="item.version.id"
          type="button"
          role="tab"
          class="canvas-fuse-tab"
          :class="{ active: focusedId === item.version.id }"
          :aria-selected="focusedId === item.version.id"
          @click="focusedId = item.version.id"
        >
          <span class="canvas-compare-letter">{{ item.letter }}</span>
          <span class="canvas-fuse-tab-label">{{ item.version.label }}</span>
          <span v-if="item.version.status === 'running'" class="spinner-mini" aria-hidden="true"></span>
        </button>
      </div>

      <div class="canvas-compare-body">
        <!-- Compare & merge -->
        <div v-if="stageMode === 'fuse'" ref="scrollRef" class="canvas-fuse-scroll">
          <div
            class="canvas-fuse-grid"
            ref="gridRef"
            :style="columnStyle"
            role="group"
            :aria-label="tr('creation.versions.stageFuse', 'Compare & merge')"
          >
            <div class="canvas-fuse-head">
              <div class="canvas-fuse-gutter" aria-hidden="true">¶</div>
              <template v-for="(item, index) in columnCandidates" :key="item.version.id">
              <div
                :id="columnId + '-' + index"
                class="canvas-fuse-col-head"
                :class="{ 'is-focused': focusedId === item.version.id, 'is-base': fusion.base === item.version.id }"
              >
                <div class="canvas-fuse-col-title">
                  <span class="canvas-compare-letter">{{ item.letter }}</span>
                  <span class="canvas-fuse-col-name" :title="item.version.modelRef || item.version.label">{{ item.version.label }}</span>
                  <span v-if="item.version.effort" class="canvas-compare-effort">{{ item.version.effort }}</span>
                </div>
                <div class="canvas-fuse-col-meta">
                  <template v-if="item.version.status === 'running'">
                    <span class="spinner-mini" aria-hidden="true"></span>
                    <span class="canvas-compare-live-status">{{ runningStatusText(item) }}</span>
                  </template>
                  <template v-else>
                    <span>{{ tr('creation.canvas.wordCount', '{count} words', { count: item.displayWordCount }) }}</span>
                    <span v-if="item.version.incomplete" class="canvas-versions-incomplete-pill">{{ tr('creation.versions.incompleteBadge', 'Incomplete') }}</span>
                  </template>
                </div>
                <div class="canvas-fuse-col-actions">
                  <button
                    v-if="item.version.status === 'running'"
                    type="button"
                    class="canvas-tool-btn canvas-tool-compact"
                    @click="$emit('cancel-version', item.version.id)"
                  >{{ tr('common.cancel', 'Cancel') }}</button>
                  <template v-else>
                    <button
                      type="button"
                      class="canvas-tool-btn canvas-tool-compact canvas-fuse-base-btn"
                      :class="{ active: fusion.base === item.version.id }"
                      :aria-pressed="fusion.base === item.version.id"
                      :disabled="!pickReady || !fusionTextFor(item)"
                      :title="tr('creation.versions.setBaseHint', 'Fill every unpicked paragraph from {letter}', { letter: item.letter })"
                      @click="toggleBase(item.version.id)"
                    >{{ fusion.base === item.version.id ? tr('creation.versions.isBase', '✓ Base') : tr('creation.versions.setBase', 'Use as base') }}</button>
                    <button
                      type="button"
                      class="canvas-tool-btn canvas-tool-compact"
                      :disabled="applyInFlight || editorBusy || hasDiskConflict"
                      @click="requestApplyWhole(item.version)"
                    >{{ tr('creation.versions.applyWhole', 'Use whole') }}</button>
                    <button
                      v-if="item.version.incomplete"
                      type="button"
                      class="canvas-tool-btn canvas-tool-compact"
                      @click="$emit('continue-version', item.version)"
                    >{{ tr('creation.versions.continueBtn', 'Continue') }}</button>
                  </template>
                </div>
              </div>
              <PaneResizeHandle
                v-if="sizes.length"
                pane="previous"
                :style="{ gridColumnEnd: index + 3 }"
                :label="item.letter + ' · ' + item.version.label + ' — ' + tr('yeaft.vpTimeline.resizeTitle', 'Drag to resize')"
                :controls="columnId + '-' + index"
                :model-value="sizes[index]"
                :min-size="minimum"
                :max-limit="Math.floor(sizes[index] + sizes[index + 1] - minimum)"
                :min-remaining="minimum"
                @update:model-value="resizeColumn(index, $event)"
                @dblclick="resetColumns"
                @keydown.home="resetColumns"
              />
              </template>
              <div class="canvas-fuse-result-head">
                <strong>{{ tr('creation.versions.fuseResultHead', 'Merged draft') }}</strong>
                <span class="canvas-fuse-count">{{ progress.done }}/{{ progress.total }}</span>
              </div>
            </div>

            <div v-if="!pickReady" class="canvas-fuse-empty" role="status">
              <span class="spinner-mini" aria-hidden="true"></span>
              <span>{{ tr('creation.versions.fuseLoading', 'Loading candidates…') }}</span>
            </div>
            <div v-else-if="rows.length === 0" class="canvas-fuse-empty" role="status">
              {{ tr('creation.versions.waitingForParagraphs', 'Paragraphs will appear here as candidates finish generating.') }}
            </div>
            <template v-else>
            <div
              v-for="row in rows"
              :key="row.rowIndex"
              class="canvas-fuse-row"
              :class="{ 'is-active': activeRow === row.rowIndex }"
              :data-row="row.rowIndex"
            >
              <div class="canvas-fuse-gutter">{{ row.rowIndex + 1 }}</div>
              <div
                v-for="(cell, col) in row.cells"
                :key="cell.versionId"
                class="canvas-fuse-cell"
                :class="{
                  'is-focused': focusedId === cell.versionId,
                  'is-picked': row.result.kind === 'pick' && row.result.versionId === cell.versionId,
                  'is-from-base': row.result.kind === 'base' && row.result.versionId === cell.versionId,
                  'is-empty': !cell.block,
                  'is-live': !cell.usable,
                }"
                :data-row="row.rowIndex"
                :data-col="col"
                :role="cell.usable && cell.block ? 'button' : undefined"
                :tabindex="cell.usable && cell.block ? (activeRow === row.rowIndex ? 0 : -1) : undefined"
                :aria-pressed="cell.usable && cell.block ? (row.result.kind === 'pick' && row.result.versionId === cell.versionId) : undefined"
                @focus="activeRow = row.rowIndex"
                @click="onCellClick(row.rowIndex, cell, $event)"
                @keydown.enter.prevent="onCellClick(row.rowIndex, cell)"
                @keydown.space.prevent="onCellClick(row.rowIndex, cell)"
              >
                <span v-if="row.result.kind === 'pick' && row.result.versionId === cell.versionId" class="canvas-fuse-check" aria-hidden="true">✓</span>
                <span v-if="cell.usable && cell.block" class="canvas-sr-only">{{ tr('creation.versions.fusePickPrefix', 'Pick {letter}:', { letter: cell.letter }) }}</span>
                <div v-if="cell.block" class="canvas-fuse-text" :class="{ 'is-heading': cell.isHeading }">{{ cell.block.text }}</div>
                <div v-else class="canvas-fuse-dash" aria-hidden="true">—</div>
              </div>
              <div class="canvas-fuse-result" :class="'is-' + row.result.kind">
                <textarea
                  v-if="editingRow === row.rowIndex"
                  :ref="setEditorRef"
                  v-model="editingText"
                  class="canvas-fuse-editor"
                  :aria-label="tr('creation.versions.fuseEditLabel', 'Edit merged paragraph {n}', { n: row.rowIndex + 1 })"
                  @input="autoGrow($event.target)"
                  @blur="commitEdit"
                  @keydown.escape.stop.prevent="cancelEdit"
                  @keydown.enter.ctrl.prevent="commitEdit"
                  @keydown.enter.meta.prevent="commitEdit"
                ></textarea>
                <template v-else>
                  <div class="canvas-fuse-result-meta">
                    <span v-if="row.result.kind === 'pick'" class="canvas-fuse-source">{{ tr('creation.versions.fusePicked', '{letter} · picked', { letter: letterOf(row.result.versionId) }) }}</span>
                    <span v-else-if="row.result.kind === 'base'" class="canvas-fuse-source is-base">{{ tr('creation.versions.fuseFromBase', '{letter} · base', { letter: letterOf(row.result.versionId) }) }}</span>
                    <span v-else-if="row.result.kind === 'edit'" class="canvas-fuse-source is-edit">{{ tr('creation.versions.fuseEdited', 'Edited') }}</span>
                    <span class="canvas-fuse-result-tools">
                      <button
                        v-if="row.result.kind === 'edit'"
                        type="button"
                        class="canvas-tool-btn canvas-tool-compact"
                        @click="revertEdit(row.rowIndex)"
                      >{{ tr('creation.versions.fuseRevert', 'Revert') }}</button>
                      <button
                        type="button"
                        class="canvas-tool-btn canvas-tool-compact"
                        :disabled="!pickReady"
                        :aria-label="tr('creation.versions.fuseEditLabel', 'Edit merged paragraph {n}', { n: row.rowIndex + 1 })"
                        @click="startEdit(row.rowIndex)"
                      >{{ tr('creation.versions.fuseEdit', 'Edit') }}</button>
                    </span>
                  </div>
                  <div
                    v-if="row.result.text"
                    class="canvas-fuse-text"
                    @click="startEdit(row.rowIndex, $event)"
                  >{{ row.result.text }}</div>
                  <div v-else class="canvas-fuse-placeholder" @click="startEdit(row.rowIndex)">
                    {{ row.result.kind === 'edit' ? tr('creation.versions.fuseRemoved', 'Removed from the merge') : tr('creation.versions.fuseEmptyCell', 'Not picked yet: click this paragraph in any version') }}
                  </div>
                </template>
              </div>
            </div>
            </template>
          </div>
        </div>

        <!-- Diff vs current document -->
        <div v-else class="canvas-compare-diff-stage">
          <div class="canvas-versions-diff-legend">
            <span>{{ tr('creation.versions.diffFocusedLegend', 'Diffing current draft → {letter} · {label}', { letter: focusedCandidate?.letter || 'A', label: focusedCandidate?.version?.label || '' }) }}</span>
            <span v-if="focusedCandidate" class="canvas-fuse-diff-actions">
              <button
                v-if="focusedCandidate.version.status === 'running'"
                type="button"
                class="canvas-tool-btn canvas-tool-compact"
                @click="$emit('cancel-version', focusedCandidate.version.id)"
              >{{ tr('common.cancel', 'Cancel') }}</button>
              <button
                v-if="focusedCandidate.version.status === 'ready' && focusedCandidate.version.incomplete"
                type="button"
                class="canvas-tool-btn canvas-tool-compact"
                @click="$emit('continue-version', focusedCandidate.version)"
              >{{ tr('creation.versions.continueBtn', 'Continue') }}</button>
              <button
                v-if="focusedCandidate.version.status === 'ready'"
                type="button"
                class="btn-secondary canvas-tool-compact"
                :disabled="applyInFlight || editorBusy || hasDiskConflict"
                @click="requestApplyWhole(focusedCandidate.version)"
              >{{ tr('creation.versions.applyWhole', 'Use whole') }}</button>
            </span>
          </div>
          <pre v-if="focusedDiffHunks.length > 0" class="canvas-versions-diff-body"><template v-for="(hunk, idx) in focusedDiffHunks" :key="idx"><span v-if="hunk.type === 'equal'">{{ hunk.text }}</span><del v-else-if="hunk.type === 'del'" class="canvas-versions-diff-del">{{ hunk.text }}</del><ins v-else class="canvas-versions-diff-add">{{ hunk.text }}</ins></template></pre>
          <div v-else class="canvas-versions-empty-inline">{{ tr('creation.versions.waitingOutput', 'Waiting for model output…') }}</div>
        </div>
      </div>

      <footer v-if="stageMode === 'fuse'" class="canvas-fuse-footer">
        <div class="canvas-fuse-progress" role="status" aria-live="polite">
          <span>{{ tr('creation.versions.fuseProgress', '{done}/{total} paragraphs merged', progress) }}</span>
          <span class="canvas-versions-muted">· {{ tr('creation.canvas.wordCount', '{count} words', { count: fusionWordCount }) }}</span>
          <span v-if="isSelectionBatch" class="canvas-compare-mode-pill">{{ tr('creation.versions.fusionReplacesSelection', 'Replaces selected passage') }}</span>
        </div>
        <span v-if="stageNotice" class="canvas-fuse-notice" role="status">
          <span>{{ stageNotice }}</span>
          <button type="button" class="canvas-tool-btn canvas-tool-compact" @click="undo">{{ tr('creation.versions.fuseUndo', 'Undo') }}</button>
        </span>
        <span v-else class="canvas-fuse-hint">{{ tr('creation.versions.fuseKeyHint', '↑↓ move · 1–{count} pick', { count: usableCount || 1 }) }}</span>
        <div class="canvas-fuse-footer-actions">
          <button
            type="button"
            class="canvas-tool-btn"
            :disabled="nextEmptyRow < 0"
            @click="jumpToRow(nextEmptyRow, true)"
          >{{ tr('creation.versions.fuseNextEmpty', 'Next unpicked') }}</button>
          <button type="button" class="canvas-tool-btn" :disabled="history.length === 0" @click="undo">{{ tr('creation.versions.fuseUndo', 'Undo') }}</button>
          <button type="button" class="canvas-tool-btn" :disabled="draftEmpty" @click="clearFusion">{{ tr('creation.versions.fuseClear', 'Clear') }}</button>
          <button
            type="button"
            class="btn-secondary canvas-versions-btn"
            :disabled="!fusionText.trim() || applyInFlight"
            @click="emitSaveFusedVersion"
          >{{ tr('creation.versions.saveFusedAsVersion', 'Save as version') }}</button>
          <button
            type="button"
            class="btn-primary canvas-versions-btn"
            :disabled="!fusionText.trim() || applyInFlight || editorBusy || hasDiskConflict"
            @click="emitApplyFusedDraft"
          >{{ applyInFlight ? tr('creation.versions.applying', 'Applying…') : tr('creation.versions.applyFusedBtn', 'Apply merged draft') }}</button>
        </div>
      </footer>
    </section>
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
    const stageMode = Vue.ref('fuse'); // 'fuse' | 'diff'
    const fragmentOnly = Vue.ref(true);
    const focusedId = Vue.ref('');
    const activeRow = Vue.ref(0);
    const showRefDetails = Vue.ref(false);
    const fusion = Vue.ref(emptyFusionState());
    const history = Vue.ref([]);
    const stageNotice = Vue.ref('');
    const editingRow = Vue.ref(-1);
    const editingText = Vue.ref('');
    const scrollRef = Vue.ref(null);
    const nowTick = Vue.ref(Date.now());
    let editorEl = null;
    let editingBase = null;
    let tickTimer = null;
    let noticeTimer = null;

    const batchVersions = Vue.computed(() => (Array.isArray(props.batch?.versions) ? props.batch.versions : []));
    const isSelectionBatch = Vue.computed(() => props.batch?.mode === 'rewrite_selection');
    const batchRefMeta = Vue.computed(() => (Array.isArray(props.batch?.referenceMeta) ? props.batch.referenceMeta : []));
    const batchRefTotalChars = Vue.computed(() => batchRefMeta.value.reduce((s, r) => s + (Number(r?.chars) || 0), 0));
    const isStaleBase = Vue.computed(() => Boolean(
      props.batch?.baseContentHash && props.currentContentHash && props.batch.baseContentHash !== props.currentContentHash,
    ));

    const enrichedCandidates = Vue.computed(() => batchVersions.value.map((ver, idx) => {
      const ordinal = ver.ordinal ?? idx;
      const letter = LETTERS[ordinal] || String(ordinal + 1);
      const entry = versionsStore?.getVersionContent?.(props.agentId, props.creationId, ver.bindingRevision, ver.filePath, ver.id) || null;
      const stream = ver.status === 'running'
        ? versionsStore?.getStream?.(props.agentId, props.creationId, ver.bindingRevision, ver.filePath, ver.id) || null
        : null;
      const fullContent = typeof entry?.content === 'string' ? entry.content : '';
      const candidateFragment = typeof entry?.version?.candidateFragment === 'string'
        ? entry.version.candidateFragment
        : (typeof ver.candidateFragment === 'string' ? ver.candidateFragment : null);
      const streamText = stream?.text || '';
      // Merging a selection batch always works on the rewritten passage only.
      const mergeText = isSelectionBatch.value ? (candidateFragment || '') : fullContent;
      const diffText = ver.status === 'running'
        ? streamText
        : (isSelectionBatch.value && fragmentOnly.value && candidateFragment != null ? candidateFragment : fullContent);
      return {
        letter,
        version: ver,
        entry,
        stream,
        streamText,
        fullContent,
        candidateFragment,
        selectionOriginal: entry?.version?.selectionOriginal ?? ver.selectionOriginal ?? null,
        mergeText,
        diffText,
        contentLoaded: ver.status !== 'ready' || (Boolean(entry?.loaded) && typeof entry?.content === 'string'),
        displayWordCount: ver.status === 'ready'
          ? (isSelectionBatch.value ? countWordsSimple(candidateFragment || '') : (ver.wordCount || countWordsSimple(fullContent)))
          : countWordsSimple(streamText),
      };
    }));

    const columnCandidates = Vue.computed(() => enrichedCandidates.value.filter(
      item => item.version.status === 'running' || item.version.status === 'ready',
    ));
    const problemCandidates = Vue.computed(() => enrichedCandidates.value.filter(
      item => item.version.status !== 'running' && item.version.status !== 'ready',
    ));
    const pickReady = Vue.computed(() => columnCandidates.value.every(item => item.contentLoaded));
    const fusionTextFor = item => (item?.version?.status === 'ready' ? item.mergeText : '');
    const letterOf = id => enrichedCandidates.value.find(item => item.version.id === id)?.letter || '?';

    const originalSelectionText = Vue.computed(() => {
      for (const c of enrichedCandidates.value) {
        if (typeof c.selectionOriginal === 'string' && c.selectionOriginal) return c.selectionOriginal;
      }
      return '';
    });

    const focusedCandidate = Vue.computed(() => (
      columnCandidates.value.find(item => item.version.id === focusedId.value)
      || columnCandidates.value[0]
      || enrichedCandidates.value[0]
      || null
    ));
    Vue.watch(() => columnCandidates.value.map(item => item.version.id).join(','), () => {
      // A closed stage has no candidates; keep the choice for when it reopens.
      if (columnCandidates.value.length && !columnCandidates.value.some(item => item.version.id === focusedId.value)) {
        focusedId.value = columnCandidates.value[0]?.version.id || '';
      }
    }, { immediate: true });

    // --- Alignment (finished text is reactive; streaming text is sampled) ---
    const streamSample = Vue.shallowRef(new Map());
    const sampleStreams = () => {
      const next = new Map();
      for (const item of columnCandidates.value) {
        if (item.version.status === 'running') next.set(item.version.id, item.streamText);
      }
      streamSample.value = next;
    };
    const alignSource = Vue.shallowRef([]);
    const alignKey = Vue.computed(() => columnCandidates.value.map((item) => {
      const text = item.version.status === 'ready' ? item.mergeText : (streamSample.value.get(item.version.id) || '');
      return `${item.version.id}:${item.letter}:${item.version.status}:${textFingerprint(text)}`;
    }).join('|'));
    Vue.watch(alignKey, () => {
      alignSource.value = columnCandidates.value.map(item => ({
        id: item.version.id,
        letter: item.letter,
        label: item.version.label,
        stable: item.version.status === 'ready',
        text: item.version.status === 'ready' ? item.mergeText : (streamSample.value.get(item.version.id) || ''),
      }));
    }, { immediate: true });
    const alignInput = Vue.computed(() => alignSource.value);
    // Pickable candidates come from the same snapshot as the rows, so rows and
    // picks never disagree (e.g. while the stage closes or a stream ticks).
    const usableIds = Vue.computed(() => new Set(alignSource.value.filter(item => item.stable && item.text).map(item => item.id)));
    const usableCount = Vue.computed(() => usableIds.value.size);
    const alignedRows = Vue.computed(() => (pickReady.value ? alignBatchParagraphs(alignInput.value) : []));
    const alignmentSig = Vue.computed(() => fusionAlignmentSignature(
      alignInput.value.filter(item => item.stable),
      isSelectionBatch.value ? 'selection' : 'doc',
    ));
    const sourceTexts = Vue.computed(() => new Map(alignInput.value.map(item => [item.id, item.text])));

    const resolved = Vue.computed(() => resolveFusionRows(alignedRows.value, fusion.value, usableIds.value));
    const rows = Vue.computed(() => alignedRows.value.map((row, idx) => ({
      rowIndex: row.rowIndex,
      result: resolved.value[idx],
      cells: row.cells.map(cell => ({
        ...cell,
        usable: usableIds.value.has(cell.versionId),
        isHeading: Boolean(cell.block && /^#{1,6}\s/.test(cell.block.text)),
      })),
    })));
    const fusionText = Vue.computed(() => composeFusionText(resolved.value, sourceTexts.value, detectLineEnding(props.content || '')));
    const fusionWordCount = Vue.computed(() => countWordsSimple(fusionText.value));
    const progress = Vue.computed(() => ({
      done: resolved.value.filter(item => item.kind !== 'empty').length,
      total: resolved.value.length,
    }));
    const draftEmpty = Vue.computed(() => fusionStateIsEmpty(fusion.value));
    const nextEmptyRow = Vue.computed(() => {
      const list = resolved.value;
      if (!list.length) return -1;
      for (let step = 1; step <= list.length; step += 1) {
        const item = list[(activeRow.value + step) % list.length];
        if (item.kind === 'empty') return item.rowIndex;
      }
      return -1;
    });

    const focusedDiffHunks = Vue.computed(() => {
      if (stageMode.value !== 'diff') return [];
      const target = focusedCandidate.value;
      if (!target?.diffText) return [];
      const base = isSelectionBatch.value && fragmentOnly.value && originalSelectionText.value
        ? originalSelectionText.value
        : (props.content || '');
      return computeInlineDiff(base, target.diffText);
    });

    // --- Draft mutations (every change is undoable) ---
    const flashNotice = (text) => {
      stageNotice.value = text;
      clearTimeout(noticeTimer);
      noticeTimer = setTimeout(() => { stageNotice.value = ''; }, 6000);
    };
    const commit = (mutate) => {
      const next = cloneState(fusion.value);
      mutate(next);
      history.value = [...history.value, cloneState(fusion.value)].slice(-MAX_UNDO);
      fusion.value = next;
      // Keep the saved view current even if the batch switches before the next render.
      if (targetLive()) snapshotForSave();
    };
    const undo = () => {
      if (!history.value.length) return;
      const list = history.value.slice();
      fusion.value = list.pop();
      history.value = list;
      stageNotice.value = '';
      if (targetLive()) snapshotForSave();
    };

    const cellAt = (rowIndex, versionId) => alignedRows.value[rowIndex]?.cells.find(cell => cell.versionId === versionId) || null;

    const togglePick = (rowIndex, versionId) => {
      if (!pickReady.value || !usableIds.value.has(versionId)) return false;
      const cell = cellAt(rowIndex, versionId);
      if (!cell?.block) return false;
      const replacedEdit = Boolean(fusion.value.edits[rowIndex]);
      const current = fusion.value.picks[rowIndex];
      commit((state) => {
        delete state.edits[rowIndex];
        if (!replacedEdit && current?.versionId === versionId) delete state.picks[rowIndex];
        else state.picks[rowIndex] = { versionId, text: cell.block.text };
      });
      activeRow.value = rowIndex;
      if (replacedEdit) {
        flashNotice(tr('creation.versions.fuseReplacedEdit', 'Replaced your edited paragraph with {letter}', { letter: cell.letter || letterOf(versionId) }));
      }
      return true;
    };

    // Dragging to select words (to copy them) must not count as a pick.
    const selectingInside = (event) => {
      if (!event?.currentTarget || typeof window === 'undefined') return false;
      const selection = window.getSelection?.();
      return Boolean(selection && !selection.isCollapsed && selection.toString().trim()
        && event.currentTarget.contains(selection.anchorNode));
    };

    const onCellClick = (rowIndex, cell, event) => {
      if (selectingInside(event)) return;
      if (!cell?.usable || !cell.block) {
        activeRow.value = rowIndex;
        return;
      }
      togglePick(rowIndex, cell.versionId);
    };

    const toggleBase = (versionId) => {
      if (!pickReady.value || !usableIds.value.has(versionId)) return;
      commit((state) => { state.base = state.base === versionId ? '' : versionId; });
    };

    const clearFusion = () => {
      if (draftEmpty.value) return;
      commit((state) => { state.base = ''; state.picks = {}; state.edits = {}; });
      flashNotice(tr('creation.versions.fuseCleared', 'Merged draft cleared'));
    };

    const anchorTextOf = rowIndex => alignedRows.value[rowIndex]?.cells
      .find(cell => cell.versionId === alignedRows.value[rowIndex]?.anchorId)?.block?.text || '';

    const setEditorRef = (el) => {
      editorEl = el || null;
      if (el) {
        autoGrow(el);
        el.focus({ preventScroll: true });
      }
    };
    const autoGrow = (el) => {
      if (!el?.style) return;
      el.style.height = 'auto';
      el.style.height = `${Math.max(72, el.scrollHeight + 2)}px`;
    };
    const startEdit = (rowIndex, event) => {
      if (!pickReady.value || selectingInside(event)) return;
      if (editingRow.value >= 0 && editingRow.value !== rowIndex) commitEdit();
      activeRow.value = rowIndex;
      editingRow.value = rowIndex;
      const current = resolved.value[rowIndex];
      editingText.value = current?.text || '';
      // Captured now so the edit can still be saved after the rows are gone (close, reload).
      editingBase = { text: current?.text || '', wasEdit: current?.kind === 'edit', anchor: anchorTextOf(rowIndex) };
    };
    const commitEdit = () => {
      const rowIndex = editingRow.value;
      if (rowIndex < 0) return;
      editingRow.value = -1;
      editorEl = null;
      const base = editingBase;
      editingBase = null;
      const text = editingText.value;
      if (!base || text === base.text) return;
      if (!base.wasEdit && !text.trim() && !base.text) return;
      commit((state) => {
        delete state.picks[rowIndex];
        state.edits[rowIndex] = { text, anchor: base.anchor };
      });
    };
    const cancelEdit = () => {
      editingRow.value = -1;
      editingBase = null;
      editorEl = null;
    };
    const revertEdit = (rowIndex) => {
      if (!fusion.value.edits[rowIndex]) return;
      commit((state) => { delete state.edits[rowIndex]; });
    };

    const jumpToRow = (rowIndex, focusCell = false) => {
      if (!Number.isInteger(rowIndex) || rowIndex < 0 || rowIndex >= rows.value.length) return;
      activeRow.value = rowIndex;
      Vue.nextTick(() => {
        const root = scrollRef.value;
        const rowEl = root?.querySelector?.(`.canvas-fuse-row[data-row="${rowIndex}"]`);
        rowEl?.scrollIntoView?.({ block: 'nearest' });
        if (focusCell) {
          const target = rowEl?.querySelector?.('.canvas-fuse-cell.is-focused[tabindex]')
            || rowEl?.querySelector?.('.canvas-fuse-cell[tabindex]');
          target?.focus?.({ preventScroll: true });
        }
      });
    };

    const onStageKeydown = (ev) => {
      if (ev.key === 'Escape') {
        if (editingRow.value >= 0) return;
        ev.stopPropagation();
        emit('close');
        return;
      }
      const target = ev.target;
      const tag = target?.tagName?.toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || target?.isContentEditable) return;
      if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && ev.key.toLowerCase() === 'z' && stageMode.value === 'fuse') {
        if (history.value.length) {
          ev.preventDefault();
          undo();
        }
        return;
      }
      if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
      const digit = Number(ev.key);
      if (stageMode.value === 'diff') {
        if (digit >= 1 && digit <= columnCandidates.value.length) focusedId.value = columnCandidates.value[digit - 1].version.id;
        return;
      }
      const onCell = target?.classList?.contains?.('canvas-fuse-cell');
      if (ev.key === 'ArrowDown' || ev.key === 'j' || ev.key === 'ArrowUp' || ev.key === 'k') {
        const delta = (ev.key === 'ArrowDown' || ev.key === 'j') ? 1 : -1;
        if (!rows.value.length) return;
        ev.preventDefault();
        const nextRow = Math.max(0, Math.min(rows.value.length - 1, activeRow.value + delta));
        const col = onCell ? Number(target.dataset.col) : -1;
        activeRow.value = nextRow;
        Vue.nextTick(() => {
          const rowEl = scrollRef.value?.querySelector?.(`.canvas-fuse-row[data-row="${nextRow}"]`);
          rowEl?.scrollIntoView?.({ block: 'nearest' });
          if (onCell) {
            (rowEl?.querySelector?.(`.canvas-fuse-cell[data-col="${col}"][tabindex]`)
              || rowEl?.querySelector?.('.canvas-fuse-cell[tabindex]'))?.focus?.({ preventScroll: true });
          }
        });
        return;
      }
      if (onCell && (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight')) {
        const cells = [...(target.closest('.canvas-fuse-row')?.querySelectorAll('.canvas-fuse-cell[tabindex]') || [])];
        const idx = cells.indexOf(target);
        const next = cells[idx + (ev.key === 'ArrowRight' ? 1 : -1)];
        if (next) {
          ev.preventDefault();
          next.focus();
        }
        return;
      }
      if (digit >= 1 && digit <= columnCandidates.value.length) {
        const candidate = columnCandidates.value[digit - 1];
        if (togglePick(activeRow.value, candidate.version.id)
          && resolved.value[activeRow.value]?.kind === 'pick'
          && activeRow.value < rows.value.length - 1) {
          jumpToRow(activeRow.value + 1, onCell);
        }
        ev.preventDefault();
      }
    };

    // --- Apply / save ---
    const buildFinalFusedDocument = () => {
      const fused = fusionText.value;
      if (!isSelectionBatch.value) return { ok: true, content: fused, isSelectionSplice: false };
      // Compare against a copy of the exact base reconstructed from the
      // candidate, not an asynchronous hash or a repeated phrase elsewhere.
      const doc = props.content || '';
      for (const item of enrichedCandidates.value) {
        const { selectionStart: start, selectionEnd: end } = item.version;
        const { candidateFragment: fragment, selectionOriginal: original, fullContent } = item;
        if (item.version.status !== 'ready' || !Number.isInteger(start) || !Number.isInteger(end)
          || typeof fragment !== 'string' || !original || doc.slice(start, end) !== original) continue;
        const prefix = doc.slice(0, start);
        const suffix = doc.slice(end);
        if (prefix + fragment + suffix === fullContent) {
          return { ok: true, content: prefix + fused + suffix, isSelectionSplice: true };
        }
      }
      return { ok: false, reason: 'selection_changed', content: fused, isSelectionSplice: true };
    };

    const validatedFusionDocument = () => {
      if (!fusionText.value.trim()) return null;
      const built = buildFinalFusedDocument();
      if (built.ok) return built.content;
      const msg = tr(
        'creation.versions.selectionChangedBeforeFuseApply',
        'The original document changed or cannot be verified. Copy the merged passage, or select the passage again and generate from the current document.',
      );
      if (typeof window !== 'undefined' && typeof window.alert === 'function') window.alert(msg);
      return null;
    };

    const fusedLabel = () => `${tr('creation.versions.fusedLabelPrefix', 'Merged')} ${new Date().toTimeString().slice(0, 5)}`;

    const emitSaveFusedVersion = () => {
      const content = validatedFusionDocument();
      if (content === null) return;
      emit('save-fused-version', { label: fusedLabel(), content });
    };

    const emitApplyFusedDraft = () => {
      const content = validatedFusionDocument();
      if (content === null) return;
      const confirmMsg = isStaleBase.value
        ? tr('creation.versions.confirmApplyStale', 'The document changed after generation started. Apply this merged draft anyway? Your current file and draft will be backed up first.')
        : tr('creation.versions.confirmApplyFused', 'Apply the merged draft to this document? Your current file and any unsaved edits will be backed up as versions first.');
      const confirmed = typeof window !== 'undefined' && typeof window.confirm === 'function' ? window.confirm(confirmMsg) : true;
      if (!confirmed) return;
      const appliedKey = hydratedTarget;
      emit('apply-fused-draft', {
        label: fusedLabel(),
        content,
        // The merge is finished once it lands in the document.
        onApplied: () => {
          if (appliedKey !== hydratedTarget) return;
          if (persistKey) clearFusionDraft(persistKey);
          fusion.value = emptyFusionState();
          history.value = [];
          const snapshot = snapshotForSave();
          lastSaved = snapshot ? JSON.stringify(snapshot) : '';
          emitDraftChange(snapshot);
        },
      });
    };

    const requestApplyWhole = (ver) => {
      if (!ver || ver.status !== 'ready') return;
      const warnParts = [];
      if (ver.incomplete) {
        warnParts.push(tr('creation.versions.confirmApplyIncompleteWarn', 'Warning: this version hit the output limit and is marked incomplete.'));
      }
      if (isStaleBase.value) {
        warnParts.push(tr('creation.versions.confirmApplyStaleWarn', 'Warning: the current document was modified after this version was generated.'));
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
      emit('apply-version', { version: ver });
    };

    // --- Persistence & resume ---
    let hydratedTarget = '';
    let persistKey = '';
    let pendingDraft = null;
    let hydrated = false;
    let stateSig = '';
    let saveTimer = null;
    let lastSaved = '';
    let lastSnapshot = null;

    // The draft in memory belongs to `hydratedTarget`. While the stage closes or
    // switches batch, rows and candidates already describe something else, so
    // nothing may be re-mapped, measured or saved from them for this draft.
    const currentTarget = () => (props.batch?.key ? `${props.draftKey || ''}\u0000${props.batch.key}` : '');
    const targetLive = () => Boolean(hydratedTarget) && currentTarget() === hydratedTarget;

    const snapshotForSave = () => {
      if (!targetLive()) return lastSnapshot;
      lastSnapshot = {
        sig: stateSig,
        state: fusion.value,
        mode: stageMode.value,
        activeRow: activeRow.value,
        focusedId: focusedId.value,
        progress: progress.value.total ? progress.value : (lastSnapshot?.progress || progress.value),
      };
      return lastSnapshot;
    };

    const emitDraftChange = (snapshot = lastSnapshot) => {
      const shown = snapshot?.progress || progress.value;
      emit('draft-change', {
        key: persistKey,
        hasDraft: !fusionStateIsEmpty(snapshot?.state || fusion.value),
        done: shown.done,
        total: shown.total,
      });
    };

    // Commit a row editor that is still open (reload, unmount, batch switch).
    const flushOpenEdit = () => {
      if (editingRow.value < 0) return;
      const live = targetLive();
      commitEdit();
      if (!live && lastSnapshot) lastSnapshot = { ...lastSnapshot, state: fusion.value };
    };

    const persistNow = () => {
      clearTimeout(saveTimer);
      saveTimer = null;
      if (!hydrated || !persistKey) return;
      const snapshot = snapshotForSave();
      if (!snapshot) return;
      const serialized = JSON.stringify(snapshot);
      if (serialized === lastSaved) return;
      lastSaved = serialized;
      // Nothing chosen yet (or the merge was applied/cleared): keep no draft.
      if (fusionStateIsEmpty(snapshot.state)) clearFusionDraft(persistKey);
      else saveFusionDraft(persistKey, snapshot);
      emitDraftChange(snapshot);
    };
    const schedulePersist = () => {
      if (!hydrated || !persistKey || !targetLive()) return;
      snapshotForSave();
      clearTimeout(saveTimer);
      saveTimer = setTimeout(persistNow, SAVE_DEBOUNCE_MS);
    };

    // Candidates finished, were retried or continued: keep the draft on the
    // same words. Descendant versions inherit picks of the version they replace.
    const aliasVersionIds = (state) => {
      const aliases = new Map();
      for (const item of columnCandidates.value) {
        if (item.version.sourceVersionId) aliases.set(item.version.sourceVersionId, item.version.id);
      }
      if (!aliases.size) return state;
      const next = cloneState(state);
      if (aliases.has(next.base)) next.base = aliases.get(next.base);
      for (const pick of Object.values(next.picks)) {
        if (aliases.has(pick.versionId)) pick.versionId = aliases.get(pick.versionId);
      }
      return next;
    };

    const hydrateIfReady = () => {
      if (hydrated || !targetLive() || !pickReady.value || !alignedRows.value.length) return;
      // Rows must belong to this batch's candidates before a stored draft is mapped onto them.
      const rowIds = alignInput.value.map(item => item.id).join('\u0000');
      if (rowIds !== columnCandidates.value.map(item => item.version.id).join('\u0000')) return;
      const draft = pendingDraft;
      pendingDraft = null;
      if (draft && !fusionStateIsEmpty(draft.state)) {
        fusion.value = draft.sig === alignmentSig.value
          ? draft.state
          : remapFusionState(aliasVersionIds(draft.state), alignedRows.value);
      }
      stateSig = alignmentSig.value;
      hydrated = true;
      const snapshot = snapshotForSave();
      lastSaved = draft ? JSON.stringify(snapshot) : '';
      const restoreRow = Math.min(activeRow.value, alignedRows.value.length - 1);
      if (restoreRow > 0) {
        Vue.nextTick(() => {
          scrollRef.value?.querySelector?.(`.canvas-fuse-row[data-row="${restoreRow}"]`)?.scrollIntoView?.({ block: 'center' });
        });
      }
      emitDraftChange(snapshot);
    };

    const resetForTarget = () => {
      clearTimeout(noticeTimer);
      fusion.value = emptyFusionState();
      history.value = [];
      stageNotice.value = '';
      editingRow.value = -1;
      editingBase = null;
      showRefDetails.value = false;
      fragmentOnly.value = true;
      hydrated = false;
      stateSig = '';
      lastSaved = '';
      lastSnapshot = null;
      persistKey = props.draftKey || '';
      pendingDraft = loadFusionDraft(persistKey);
      stageMode.value = pendingDraft?.mode || 'fuse';
      activeRow.value = pendingDraft?.activeRow || 0;
      focusedId.value = '';
      if (pendingDraft?.focusedId && columnCandidates.value.some(item => item.version.id === pendingDraft.focusedId)) {
        focusedId.value = pendingDraft.focusedId;
      } else {
        focusedId.value = columnCandidates.value[0]?.version.id || '';
      }
      sampleStreams();
      hydrateIfReady();
    };

    Vue.watch(
      () => [props.batch?.key || '', props.draftKey || ''],
      ([batchKey, draftKey]) => {
        // Closing the stage clears the batch; keep the draft in memory and on disk.
        if (!batchKey) {
          flushOpenEdit();
          persistNow();
          return;
        }
        const target = `${draftKey}\u0000${batchKey}`;
        if (target === hydratedTarget) return;
        // Save the previous batch's draft first: its key and last snapshot still
        // apply, while rows already show the new batch.
        flushOpenEdit();
        persistNow();
        hydratedTarget = target;
        resetForTarget();
      },
      { immediate: true },
    );

    Vue.watch([pickReady, alignmentSig, () => alignedRows.value.length], () => {
      // Rows of another batch (switching, closing) must never touch this draft.
      if (!targetLive()) return;
      if (!hydrated) {
        hydrateIfReady();
        return;
      }
      if (pickReady.value && alignedRows.value.length && stateSig && stateSig !== alignmentSig.value) {
        fusion.value = remapFusionState(aliasVersionIds(fusion.value), alignedRows.value);
        stateSig = alignmentSig.value;
      }
    });

    Vue.watch([fusion, stageMode, activeRow, focusedId, progress], schedulePersist, { deep: true });

    const onPageHide = () => {
      flushOpenEdit();
      persistNow();
    };
    const onVisibility = () => { if (typeof document !== 'undefined' && document.visibilityState === 'hidden') persistNow(); };

    // --- Timers: live elapsed + throttled stream alignment ---
    const hasRunning = Vue.computed(() => batchVersions.value.some(v => v?.status === 'running'));
    Vue.watch(
      [() => props.visible, hasRunning],
      ([vis, running]) => {
        if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
        sampleStreams();
        if (vis && running) {
          nowTick.value = Date.now();
          tickTimer = setInterval(() => {
            nowTick.value = Date.now();
            sampleStreams();
          }, STREAM_ALIGN_INTERVAL_MS);
        }
      },
      { immediate: true },
    );
    Vue.watch(() => columnCandidates.value.map(item => `${item.version.id}:${item.version.status}`).join(','), sampleStreams);

    // Load content for every finished candidate in the visible batch.
    Vue.watch(
      () => [props.visible, props.agentId, props.creationId, props.bindingRevision, batchVersions.value.map(v => `${v.id}:${v.status}:${v.contentHash || ''}`).join(',')],
      () => {
        if (!props.visible || !props.agentId || !props.creationId || !props.bindingRevision) return;
        for (const ver of batchVersions.value) {
          if (ver?.status === 'ready') {
            void versionsStore?.loadVersionContent?.(
              props.agentId, props.creationId, props.bindingRevision, ver.filePath, ver.id,
              { bindingRevision: ver.bindingRevision },
            ).catch(() => {});
          }
        }
      },
      { immediate: true },
    );

    Vue.onMounted(() => {
      if (typeof window !== 'undefined') window.addEventListener('pagehide', onPageHide);
      if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility);
    });
    Vue.onBeforeUnmount(() => {
      flushOpenEdit();
      persistNow();
      if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
      clearTimeout(noticeTimer);
      if (typeof window !== 'undefined') window.removeEventListener('pagehide', onPageHide);
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility);
    });

    const runningStatusText = (item) => {
      const started = item.stream?.startedAt || Date.parse(item.version.createdAt) || nowTick.value;
      const elapsed = formatElapsedDuration(nowTick.value - started);
      const phase = item.stream?.phase || 'thinking';
      const chars = item.streamText?.length || 0;
      if (phase === 'continuing') {
        const round = item.stream?.continuationRound || 1;
        return tr('creation.versions.phaseContinuing', 'Continuing (part {round}) · {elapsed}', { round: round + 1, elapsed });
      }
      if (chars > 0 || phase === 'streaming') {
        return tr('creation.versions.phaseStreaming', 'Writing · {chars} chars · {elapsed}', { chars, elapsed });
      }
      return tr('creation.versions.phaseThinking', 'Reasoning… {elapsed}', { elapsed });
    };

    const modeLabel = (mode) => {
      if (mode === 'rewrite_selection') return tr('creation.versions.modeSelection', 'Rewrite selection');
      if (mode === 'draft_from_outline') return tr('creation.versions.modeOutline', 'From outline');
      return tr('creation.versions.modeDoc', 'Rewrite doc');
    };

    const statusText = (status, errorCode) => {
      if (status === 'failed') return errorCode ? `${tr('creation.versions.statusFailed', 'Failed')} (${errorCode})` : tr('creation.versions.statusFailed', 'Failed');
      if (status === 'cancelled') return tr('creation.versions.statusCancelled', 'Cancelled');
      if (status === 'interrupted') return tr('creation.versions.statusInterrupted', 'Interrupted');
      return status;
    };

    return {
      tr,
      stageMode,
      fragmentOnly,
      focusedId,
      activeRow,
      showRefDetails,
      fusion,
      history,
      stageNotice,
      editingRow,
      editingText,
      scrollRef,
      batchVersions,
      isSelectionBatch,
      batchRefMeta,
      batchRefTotalChars,
      isStaleBase,
      enrichedCandidates,
      columnCandidates,
      ...useFusionColumns(columnCandidates),
      problemCandidates,
      usableCount,
      pickReady,
      originalSelectionText,
      focusedCandidate,
      alignedRows,
      rows,
      fusionText,
      fusionWordCount,
      progress,
      draftEmpty,
      nextEmptyRow,
      focusedDiffHunks,
      fusionTextFor,
      letterOf,
      togglePick,
      onCellClick,
      toggleBase,
      clearFusion,
      undo,
      setEditorRef,
      autoGrow,
      startEdit,
      commitEdit,
      cancelEdit,
      revertEdit,
      jumpToRow,
      onStageKeydown,
      emitSaveFusedVersion,
      emitApplyFusedDraft,
      requestApplyWhole,
      isRetryableDocVersion,
      runningStatusText,
      modeLabel,
      statusText,
    };
  },
};
