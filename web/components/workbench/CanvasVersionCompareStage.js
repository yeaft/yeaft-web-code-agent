import { useCreationDocVersionsStore, isRetryableDocVersion } from '../../stores/creation-doc-versions.js';
import { computeInlineDiff } from '../../utils/creation-categories.js';
import {
  alignBatchParagraphs,
  detectLineEnding,
  formatElapsedDuration,
  renderSafeVersionMarkdown,
} from '../../utils/creation-doc-versions.js';
import { getLocale } from '../../utils/i18n.js';

const LETTERS = ['A', 'B', 'C', 'D'];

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

export default {
  name: 'CanvasVersionCompareStage',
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
  ],
  template: `
    <section
      v-if="visible && batch && batchVersions.length > 0"
      class="canvas-compare-stage"
      role="dialog"
      aria-modal="false"
      :aria-label="tr('creation.versions.compareStageTitle', 'Multi-model side-by-side review')"
      @keydown.escape.stop="$emit('close')"
    >
      <!-- Top Toolbar -->
      <header class="canvas-compare-header">
        <div class="canvas-compare-header-left">
          <strong class="canvas-compare-title">{{ tr('creation.versions.compareStageTitle', 'Multi-model review') }}</strong>
          <span class="canvas-compare-mode-pill">{{ modeLabel(batch.mode) }}</span>
          <button
            v-if="batchRefMeta.length > 0"
            type="button"
            class="canvas-compare-ref-pill"
            :aria-expanded="showRefDetails"
            @click="showRefDetails = !showRefDetails"
          >
            {{ tr('creation.versions.refBadge', 'Refs: {count} ({chars} chars)', { count: batchRefMeta.length, chars: batchRefTotalChars }) }}
          </button>
          <span v-if="batch.prompt" class="canvas-compare-prompt-chip" :title="batch.prompt">{{ batch.prompt }}</span>
        </div>

        <div class="canvas-compare-header-right">
          <div class="canvas-compare-seg" role="tablist">
            <button
              type="button"
              role="tab"
              class="canvas-seg-btn"
              :class="{ active: stageMode === 'side' }"
              :aria-selected="stageMode === 'side'"
              @click="stageMode = 'side'"
            >{{ tr('creation.versions.stageSideBySide', 'Side by side') }}</button>
            <button
              type="button"
              role="tab"
              class="canvas-seg-btn"
              :class="{ active: stageMode === 'paragraphs' }"
              :aria-selected="stageMode === 'paragraphs'"
              @click="stageMode = 'paragraphs'"
            >{{ tr('creation.versions.stageParagraphs', 'Paragraph fuse') }}</button>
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
            v-if="isSelectionBatch"
            type="button"
            class="canvas-tool-btn"
            :class="{ active: fragmentOnly }"
            @click="fragmentOnly = !fragmentOnly"
          >{{ fragmentOnly ? tr('creation.versions.showingSelectionOnly', 'Selection only') : tr('creation.versions.showingFullChapter', 'Full chapter') }}</button>

          <label v-if="stageMode === 'side' && batchVersions.length > 1" class="canvas-compare-sync-toggle">
            <input type="checkbox" v-model="syncScroll" />
            <span>{{ tr('creation.versions.syncScroll', 'Sync scroll') }}</span>
          </label>

          <button
            type="button"
            class="canvas-tool-btn"
            :class="{ active: fusionOpen }"
            @click="fusionOpen = !fusionOpen"
          >{{ tr('creation.versions.fusionToggle', 'Merge draft ({count})', { count: fusionItems.length }) }}</button>

          <button
            type="button"
            class="canvas-tool-btn canvas-tool-icon"
            :title="tr('common.close', 'Close')"
            :aria-label="tr('common.close', 'Close')"
            @click="$emit('close')"
          >×</button>
        </div>
      </header>

      <!-- Expandable Reference Context Metadata Popover Strip -->
      <div v-if="showRefDetails && batchRefMeta.length > 0" class="canvas-compare-ref-strip">
        <span v-for="(item, idx) in batchRefMeta" :key="idx" class="canvas-compare-ref-chip">
          {{ item.kind === 'workspace' ? item.path : item.name }}
          <span class="canvas-versions-muted">({{ item.chars }} {{ tr('creation.versions.charsUnit', 'chars') }})</span>
        </span>
      </div>

      <!-- Stale-Base Warning Banner -->
      <div v-if="isStaleBase" class="canvas-compare-stale-banner" role="status">
        <span>{{ tr('creation.versions.staleBaseWarning', 'The document has been modified since this batch started. Review differences before applying; current content will be backed up automatically.') }}</span>
      </div>

      <!-- Original Selection Reference (when reviewing a selection rewrite batch) -->
      <details v-if="isSelectionBatch && fragmentOnly && originalSelectionText" class="canvas-compare-orig-selection">
        <summary>{{ tr('creation.versions.originalSelectionLabel', 'Original selected passage ({chars} chars)', { chars: originalSelectionText.length }) }}</summary>
        <div class="canvas-compare-orig-body">{{ originalSelectionText }}</div>
      </details>

      <!-- Candidate Cards Bar (A / B / C / D) -->
      <div class="canvas-compare-cards" role="tablist">
        <div
          v-for="(item, idx) in enrichedCandidates"
          :key="item.version.id"
          class="canvas-compare-card"
          :class="{ active: focusedIndex === idx, 'is-running': item.version.status === 'running', 'is-failed': item.version.status === 'failed' }"
          @click="selectCandidateTab(idx)"
        >
          <div class="canvas-compare-card-top">
            <span class="canvas-compare-letter">{{ item.letter }}</span>
            <span class="canvas-compare-model" :title="item.version.modelRef || item.version.label">{{ item.version.label }}</span>
            <span v-if="item.version.effort" class="canvas-compare-effort">{{ item.version.effort }}</span>
          </div>
          <div class="canvas-compare-card-meta">
            <template v-if="item.version.status === 'running'">
              <span class="spinner-mini" aria-hidden="true"></span>
              <span class="canvas-compare-live-status">{{ runningStatusText(item) }}</span>
            </template>
            <template v-else-if="item.version.status === 'ready'">
              <span>{{ tr('creation.canvas.wordCount', '{count} words', { count: item.displayWordCount }) }}</span>
              <span v-if="item.version.incomplete" class="canvas-versions-incomplete-pill">
                {{ tr('creation.versions.incompleteBadge', 'Incomplete') }}
              </span>
            </template>
            <template v-else>
              <span class="canvas-compare-error-text">{{ statusText(item.version.status, item.version.errorCode) }}</span>
            </template>
          </div>
          <div class="canvas-compare-card-actions" @click.stop>
            <button
              v-if="item.version.status === 'running'"
              type="button"
              class="canvas-tool-btn canvas-tool-compact"
              @click="$emit('cancel-version', item.version.id)"
            >{{ tr('common.cancel', 'Cancel') }}</button>
            <button
              v-if="item.version.status === 'ready' && item.version.incomplete"
              type="button"
              class="canvas-tool-btn canvas-tool-compact"
              @click="$emit('continue-version', item.version)"
            >{{ tr('creation.versions.continueBtn', 'Continue') }}</button>
            <button
              v-if="item.version.status === 'ready'"
              type="button"
              class="btn-secondary canvas-tool-compact"
              :disabled="applyInFlight || editorBusy || hasDiskConflict"
              @click="requestApplyWhole(item.version)"
            >{{ tr('creation.versions.applyWhole', 'Use whole') }}</button>
            <button
              v-if="isRetryableDocVersion(item.version)"
              type="button"
              class="canvas-tool-btn canvas-tool-compact"
              @click="$emit('retry-candidate', item.version)"
            >{{ tr('common.retry', 'Retry') }}</button>
          </div>
        </div>
      </div>

      <!-- Main Compare Viewport -->
      <div class="canvas-compare-body">
        <!-- Mode 1: Side-by-side Markdown Columns (desktop grid, narrow active column) -->
        <div
          v-if="stageMode === 'side'"
          class="canvas-compare-columns"
          :style="{ '--compare-cols': enrichedCandidates.length }"
        >
          <article
            v-for="(item, idx) in enrichedCandidates"
            :key="item.version.id"
            class="canvas-compare-col"
            :class="{ 'is-focused': focusedIndex === idx }"
            @click="focusedIndex = idx"
          >
            <div class="canvas-compare-col-head">
              <div class="canvas-compare-col-title">
                <span class="canvas-compare-letter">{{ item.letter }}</span>
                <span>{{ item.version.label }}</span>
                <span v-if="item.version.effort" class="canvas-compare-effort">{{ item.version.effort }}</span>
              </div>
              <div class="canvas-compare-col-tools">
                <button
                  v-if="fusionTextForCandidate(item)"
                  type="button"
                  class="canvas-tool-btn canvas-tool-compact"
                  @click.stop="addWholeToFusion(item)"
                >{{ tr('creation.versions.addToFusion', '+ Merge') }}</button>
                <button
                  v-if="item.displayText"
                  type="button"
                  class="canvas-tool-btn canvas-tool-compact"
                  @click.stop="$emit('copy-excerpt', { text: item.displayText })"
                >{{ tr('common.copy', 'Copy') }}</button>
              </div>
            </div>

            <div
              class="canvas-compare-col-scroll"
              :ref="el => setColumnScrollRef(idx, el)"
              @scroll="onColumnScroll(idx, $event)"
            >
              <div v-if="item.version.status === 'running'" class="canvas-compare-col-stream">
                <div v-if="!item.streamText" class="canvas-versions-empty-inline">
                  <span class="spinner-mini" aria-hidden="true"></span>
                  <span>{{ runningStatusText(item) }}</span>
                </div>
                <div v-else class="markdown-body canvas-compare-md" v-html="item.renderedHtml"></div>
              </div>
              <div v-else-if="item.version.status !== 'ready'" class="canvas-versions-error-box">
                <strong>{{ statusText(item.version.status, item.version.errorCode) }}</strong>
              </div>
              <div v-else-if="item.loading" class="canvas-versions-empty-inline">
                <span class="spinner-mini" aria-hidden="true"></span>
                <span>{{ tr('common.loading', 'Loading…') }}</span>
              </div>
              <template v-else>
                <div v-if="item.version.incomplete" class="canvas-versions-incomplete-banner">
                  <span>{{ tr('creation.versions.incompleteNotice', 'Output reached the provider token limit and may be unfinished.') }}</span>
                  <button type="button" class="btn-secondary canvas-tool-compact" @click.stop="$emit('continue-version', item.version)">
                    {{ tr('creation.versions.continueBtn', 'Continue') }}
                  </button>
                </div>
                <div class="markdown-body canvas-compare-md" v-html="item.renderedHtml"></div>
              </template>
            </div>
          </article>
        </div>

        <!-- Mode 2: Aligned Paragraph-by-Paragraph Comparison & Cherry-Pick Fusion -->
        <div v-else-if="stageMode === 'paragraphs'" class="canvas-compare-para-grid-wrap" ref="paraScrollRef">
          <div v-if="alignedRows.length === 0" class="canvas-versions-empty">
            <p>{{ tr('creation.versions.waitingForParagraphs', 'Paragraphs will appear here as candidates finish generating.') }}</p>
          </div>
          <div v-else class="canvas-compare-para-rows">
            <div
              v-for="row in alignedRows"
              :key="row.rowIndex"
              class="canvas-compare-para-row"
              :class="{ 'is-active-row': lockedParaIndex === row.rowIndex }"
              @click="lockedParaIndex = row.rowIndex"
            >
              <div class="canvas-compare-para-row-idx">¶{{ row.rowIndex + 1 }}</div>
              <div class="canvas-compare-para-cells" :style="{ '--compare-cols': enrichedCandidates.length }">
                <div
                  v-for="(cell, cIdx) in row.cells"
                  :key="cell.versionId"
                  class="canvas-compare-para-cell"
                  :class="{
                    'is-focused': focusedIndex === cIdx,
                    'is-picked': isCellPicked(row.rowIndex, cell.versionId),
                    'is-empty': !cell.block,
                  }"
                >
                  <div class="canvas-compare-para-cell-head">
                    <span class="canvas-compare-letter">{{ cell.letter }}</span>
                    <span class="canvas-versions-muted">{{ cell.label }}</span>
                    <button
                      v-if="cell.block && (!isSelectionBatch || fragmentOnly) && fusionTextForCandidate(enrichedCandidates[cIdx])"
                      type="button"
                      class="canvas-tool-btn canvas-tool-compact"
                      :class="{ active: isCellPicked(row.rowIndex, cell.versionId) }"
                      @click.stop="togglePickParagraphCell(row.rowIndex, cell)"
                    >{{ isCellPicked(row.rowIndex, cell.versionId) ? tr('creation.versions.pickedBtn', '✓ Picked') : tr('creation.versions.pickParaBtn', '+ Pick') }}</button>
                  </div>
                  <div v-if="cell.block" class="canvas-compare-para-text">{{ cell.block.text }}</div>
                  <div v-else class="canvas-versions-muted">—</div>
                </div>
              </div>
            </div>
          </div>
        </div>

        <!-- Mode 3: Diff vs Current Document -->
        <div v-else class="canvas-compare-diff-stage">
          <div class="canvas-versions-diff-legend">
            <span>{{ tr('creation.versions.diffFocusedLegend', 'Diffing current draft → {letter} · {label}', { letter: focusedCandidate?.letter || 'A', label: focusedCandidate?.version?.label || '' }) }}</span>
          </div>
          <pre v-if="focusedDiffHunks.length > 0" class="canvas-versions-diff-body"><template v-for="(hunk, idx) in focusedDiffHunks" :key="idx"><span v-if="hunk.type === 'equal'">{{ hunk.text }}</span><del v-else-if="hunk.type === 'del'" class="canvas-versions-diff-del">{{ hunk.text }}</del><ins v-else class="canvas-versions-diff-add">{{ hunk.text }}</ins></template></pre>
          <div v-else class="canvas-versions-empty-inline">{{ tr('creation.versions.waitingOutput', 'Waiting for model output…') }}</div>
        </div>
      </div>

      <!-- Bottom Fusion / Merge Draft Drawer -->
      <section v-if="fusionOpen" class="canvas-compare-fusion-drawer" :aria-label="tr('creation.versions.fusionTitle', 'Merged draft')">
        <div class="canvas-compare-fusion-head">
          <div class="canvas-compare-fusion-title">
            <strong>{{ tr('creation.versions.fusionTitle', 'Merged draft') }}</strong>
            <span class="canvas-versions-muted">{{ tr('creation.canvas.wordCount', '{count} words', { count: fusionWordCount }) }}</span>
            <span v-if="isSelectionBatch" class="canvas-compare-mode-pill">{{ tr('creation.versions.fusionReplacesSelection', 'Replaces selected passage') }}</span>
          </div>
          <div class="canvas-compare-fusion-actions">
            <button
              v-if="fusionItems.length > 0 || fusionText.trim()"
              type="button"
              class="canvas-tool-btn"
              @click="clearFusion"
            >{{ tr('common.clear', 'Clear') }}</button>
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
        </div>

        <div v-if="fusionItems.length > 0" class="canvas-compare-fusion-chips">
          <div v-for="(seg, sIdx) in fusionItems" :key="seg.key" class="canvas-compare-fusion-chip">
            <span class="canvas-compare-letter">{{ seg.letter }}</span>
            <span class="canvas-compare-fusion-chip-text" :title="seg.text">{{ seg.preview }}</span>
            <button type="button" class="canvas-tool-btn canvas-tool-compact" :disabled="sIdx === 0" @click="moveFusionItem(sIdx, -1)" aria-label="Move up">↑</button>
            <button type="button" class="canvas-tool-btn canvas-tool-compact" :disabled="sIdx === fusionItems.length - 1" @click="moveFusionItem(sIdx, 1)" aria-label="Move down">↓</button>
            <button type="button" class="canvas-tool-btn canvas-tool-compact" @click="removeFusionItem(sIdx)" aria-label="Remove">×</button>
          </div>
        </div>

        <textarea
          v-model="fusionText"
          class="canvas-compare-fusion-textarea"
          rows="4"
          :placeholder="tr('creation.versions.fusionPlaceholder', 'Pick paragraphs from A / B / C above or edit your merged prose directly here…')"
        ></textarea>
      </section>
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
    const stageMode = Vue.ref('side'); // 'side' | 'paragraphs' | 'diff'
    const fragmentOnly = Vue.ref(true);
    const syncScroll = Vue.ref(true);
    const focusedIndex = Vue.ref(0);
    const lockedParaIndex = Vue.ref(0);
    const showRefDetails = Vue.ref(false);
    const fusionOpen = Vue.ref(false);
    const fusionItems = Vue.ref([]); // [{ key, rowIndex?, versionId, letter, text, preview }]
    const fusionText = Vue.ref('');
    const nowTick = Vue.ref(Date.now());
    let tickTimer = null;

    const colScrollRefs = new Map();
    let syncingScroll = false;
    const setColumnScrollRef = (idx, el) => {
      if (el) colScrollRefs.set(idx, el);
      else colScrollRefs.delete(idx);
    };
    const onColumnScroll = (sourceIdx, ev) => {
      if (!syncScroll.value || syncingScroll) return;
      const src = ev?.target;
      if (!src) return;
      const maxScroll = src.scrollHeight - src.clientHeight;
      if (maxScroll <= 0) return;
      const ratio = src.scrollTop / maxScroll;
      syncingScroll = true;
      try {
        for (const [idx, el] of colScrollRefs.entries()) {
          if (idx === sourceIdx || !el) continue;
          const targetMax = el.scrollHeight - el.clientHeight;
          if (targetMax > 0) el.scrollTop = Math.round(ratio * targetMax);
        }
      } finally {
        requestAnimationFrame(() => { syncingScroll = false; });
      }
    };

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
      const displayText = ver.status === 'running'
        ? streamText
        : (isSelectionBatch.value && fragmentOnly.value && candidateFragment != null ? candidateFragment : fullContent);
      const renderedHtml = displayText ? renderSafeVersionMarkdown(displayText) : '';
      return {
        letter,
        version: ver,
        entry,
        stream,
        streamText,
        fullContent,
        candidateFragment,
        selectionOriginal: entry?.version?.selectionOriginal ?? ver.selectionOriginal ?? null,
        displayText,
        displayWordCount: ver.status === 'ready'
          ? (isSelectionBatch.value && fragmentOnly.value && candidateFragment != null ? countWordsSimple(candidateFragment) : (ver.wordCount || countWordsSimple(fullContent)))
          : countWordsSimple(streamText),
        renderedHtml,
        loading: Boolean(entry?.loading),
      };
    }));

    const originalSelectionText = Vue.computed(() => {
      for (const c of enrichedCandidates.value) {
        if (typeof c.selectionOriginal === 'string' && c.selectionOriginal) return c.selectionOriginal;
      }
      return '';
    });

    const focusedCandidate = Vue.computed(() => enrichedCandidates.value[focusedIndex.value] || enrichedCandidates.value[0] || null);

    const alignedRows = Vue.computed(() => {
      if (stageMode.value !== 'paragraphs') return [];
      return alignBatchParagraphs(enrichedCandidates.value.map(c => ({
        id: c.version.id,
        letter: c.letter,
        label: c.version.label,
        text: c.displayText || '',
      })));
    });

    const focusedDiffHunks = Vue.computed(() => {
      if (stageMode.value !== 'diff') return [];
      const target = focusedCandidate.value;
      if (!target?.displayText) return [];
      const base = isSelectionBatch.value && fragmentOnly.value && originalSelectionText.value
        ? originalSelectionText.value
        : (props.content || '');
      return computeInlineDiff(base, target.displayText);
    });

    const fusionWordCount = Vue.computed(() => countWordsSimple(fusionText.value));

    const rebuildFusionTextFromItems = () => {
      const eol = detectLineEnding(props.content || '');
      fusionText.value = fusionItems.value.map(item => item.text).join(`${eol}${eol}`);
    };

    const isCellPicked = (rowIndex, versionId) => fusionItems.value.some(
      item => item.rowIndex === rowIndex && item.versionId === versionId,
    );

    const togglePickParagraphCell = (rowIndex, cell) => {
      if (!cell?.block?.text || (isSelectionBatch.value && !fragmentOnly.value)) return;
      const candidate = enrichedCandidates.value.find(item => item.version.id === cell.versionId);
      if (!fusionTextForCandidate(candidate)) return;
      const existingIdx = fusionItems.value.findIndex(
        item => item.rowIndex === rowIndex && item.versionId === cell.versionId,
      );
      if (existingIdx >= 0) {
        fusionItems.value = fusionItems.value.filter((_, i) => i !== existingIdx);
        rebuildFusionTextFromItems();
        return;
      }
      const text = cell.block.text;
      const next = fusionItems.value.slice();
      // Replace any previously picked candidate for the same paragraph slot so picking A then B swaps cleanly
      const sameSlotIdx = next.findIndex(item => item.rowIndex === rowIndex);
      const entry = {
        key: `${rowIndex}:${cell.versionId}:${Date.now()}`,
        rowIndex,
        versionId: cell.versionId,
        letter: cell.letter,
        text,
        preview: text.replace(/\s+/g, ' ').slice(0, 36),
      };
      if (sameSlotIdx >= 0) next[sameSlotIdx] = entry;
      else {
        next.push(entry);
        next.sort((a, b) => (a.rowIndex ?? 9999) - (b.rowIndex ?? 9999));
      }
      fusionItems.value = next;
      fusionOpen.value = true;
      rebuildFusionTextFromItems();
    };

    const fusionTextForCandidate = (item) => {
      if (item?.version?.status !== 'ready') return '';
      return isSelectionBatch.value ? (item.candidateFragment || '') : item.fullContent;
    };

    const addWholeToFusion = (item) => {
      const text = fusionTextForCandidate(item);
      if (!text) return;
      fusionItems.value = [
        ...fusionItems.value,
        {
          key: `whole:${item.version.id}:${Date.now()}`,
          rowIndex: null,
          versionId: item.version.id,
          letter: item.letter,
          text,
          preview: text.replace(/\s+/g, ' ').slice(0, 36),
        },
      ];
      fusionOpen.value = true;
      rebuildFusionTextFromItems();
    };

    const moveFusionItem = (idx, dir) => {
      const target = idx + dir;
      if (target < 0 || target >= fusionItems.value.length) return;
      const next = fusionItems.value.slice();
      const [moved] = next.splice(idx, 1);
      next.splice(target, 0, moved);
      fusionItems.value = next;
      rebuildFusionTextFromItems();
    };

    const removeFusionItem = (idx) => {
      fusionItems.value = fusionItems.value.filter((_, i) => i !== idx);
      rebuildFusionTextFromItems();
    };

    const clearFusion = () => {
      fusionItems.value = [];
      fusionText.value = '';
    };

    const buildFinalFusedDocument = () => {
      const fused = fusionText.value;
      if (!isSelectionBatch.value) return { ok: true, content: fused, isSelectionSplice: false };
      // For selection rewrites, splice into the original document range (verifying original match)
      const firstReady = enrichedCandidates.value.find(c => Number.isInteger(c.version.selectionStart) && Number.isInteger(c.version.selectionEnd));
      const start = firstReady?.version?.selectionStart;
      const end = firstReady?.version?.selectionEnd;
      const orig = originalSelectionText.value;
      const doc = props.content || '';
      if (!isStaleBase.value && Number.isInteger(start) && Number.isInteger(end) && orig && doc.slice(start, end) === orig) {
        return { ok: true, content: doc.slice(0, start) + fused + doc.slice(end), isSelectionSplice: true };
      }
      if (orig) {
        const at = doc.indexOf(orig);
        if (at >= 0 && doc.indexOf(orig, at + 1) < 0) {
          return { ok: true, content: doc.slice(0, at) + fused + doc.slice(at + orig.length), isSelectionSplice: true };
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
        'The original passage can no longer be located safely. Copy the merged passage or generate new candidates from the current document.',
      );
      if (typeof window !== 'undefined' && typeof window.alert === 'function') window.alert(msg);
      return null;
    };

    const emitSaveFusedVersion = () => {
      const content = validatedFusionDocument();
      if (content === null) return;
      const label = `${tr('creation.versions.fusedLabelPrefix', 'Merged')} ${new Date().toTimeString().slice(0, 5)}`;
      emit('save-fused-version', { label, content });
    };

    const emitApplyFusedDraft = () => {
      const content = validatedFusionDocument();
      if (content === null) return;
      const confirmMsg = isStaleBase.value
        ? tr('creation.versions.confirmApplyStale', 'The document changed after generation started. Apply this merged draft anyway? Your current file and draft will be backed up first.')
        : tr('creation.versions.confirmApplyFused', 'Apply the merged draft to this document? Your current file and any unsaved edits will be backed up as versions first.');
      const confirmed = typeof window !== 'undefined' && typeof window.confirm === 'function' ? window.confirm(confirmMsg) : true;
      if (!confirmed) return;
      const label = `${tr('creation.versions.fusedLabelPrefix', 'Merged')} ${new Date().toTimeString().slice(0, 5)}`;
      emit('apply-fused-draft', { label, content });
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

    const selectCandidateTab = (idx) => {
      focusedIndex.value = idx;
    };

    // Load content for every ready candidate in the visible batch automatically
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

    // Reset fusion draft only when switching to a different batch
    Vue.watch(
      () => props.batch?.key,
      () => {
        focusedIndex.value = 0;
        lockedParaIndex.value = 0;
        fusionItems.value = [];
        fusionText.value = '';
        fusionOpen.value = false;
        showRefDetails.value = false;
        fragmentOnly.value = true;
      },
    );

    // 1s live elapsed timer while any candidate is running
    const hasRunning = Vue.computed(() => batchVersions.value.some(v => v?.status === 'running'));
    Vue.watch(
      [() => props.visible, hasRunning],
      ([vis, running]) => {
        if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
        if (vis && running) {
          nowTick.value = Date.now();
          tickTimer = setInterval(() => { nowTick.value = Date.now(); }, 1000);
        }
      },
      { immediate: true },
    );

    const onKeydown = (ev) => {
      if (!props.visible) return;
      const tag = ev.target?.tagName?.toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || ev.target?.isContentEditable) return;
      if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
      const digit = Number(ev.key);
      if (digit >= 1 && digit <= batchVersions.value.length) {
        focusedIndex.value = digit - 1;
      }
    };
    Vue.onMounted(() => {
      if (typeof window !== 'undefined') window.addEventListener('keydown', onKeydown);
    });
    Vue.onBeforeUnmount(() => {
      if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
      if (typeof window !== 'undefined') window.removeEventListener('keydown', onKeydown);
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
      syncScroll,
      focusedIndex,
      lockedParaIndex,
      showRefDetails,
      fusionOpen,
      fusionItems,
      fusionText,
      fusionWordCount,
      batchVersions,
      isSelectionBatch,
      batchRefMeta,
      batchRefTotalChars,
      isStaleBase,
      enrichedCandidates,
      originalSelectionText,
      focusedCandidate,
      alignedRows,
      focusedDiffHunks,
      setColumnScrollRef,
      onColumnScroll,
      selectCandidateTab,
      isCellPicked,
      togglePickParagraphCell,
      fusionTextForCandidate,
      addWholeToFusion,
      moveFusionItem,
      removeFusionItem,
      clearFusion,
      emitSaveFusedVersion,
      emitApplyFusedDraft,
      requestApplyWhole,
      isRetryableDocVersion,
      runningStatusText,
      modeLabel,
      statusText,
      getLocale,
    };
  },
};
