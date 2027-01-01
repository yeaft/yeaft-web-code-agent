import NavigationIcon from '../NavigationIcon.js';
import { readerAnchor, readerBlockIndex, readerFingerprint, readerHtml, resolveReaderAnchor } from './creation-pair-reader-document.js';

const comparisonKinds = ['missing', 'drift', 'bridge', 'remaining', 'reverse'];
const fontSizes = [14, 16, 18, 20, 23];
const lineHeights = [1.45, 1.65, 1.85, 2.05];
const widths = { narrow: '32em', normal: '42em', wide: '100%' };
const searchLimit = 1000;
const highlightName = 'creation-pair-reader-match';

function storageRead(key) {
  if (!key) return {};
  try { return JSON.parse(localStorage.getItem(key)) || {}; } catch { return {}; }
}

function storageWrite(key, value) {
  if (!key) return;
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* optional browser persistence */ }
}

export default {
  name: 'CreationPairReader',
  components: { NavigationIcon },
  props: {
    text: { type: String, required: true },
    name: { type: String, default: '' },
    resumeKey: { type: String, required: true },
    settingsKey: { type: String, required: true },
    canQuote: Boolean,
    canUse: Boolean,
    canCompare: Boolean, compareFiles: Function, writerText: String,
  },
  emits: ['quote', 'use', 'edit'],
  setup(props, { emit }) {
    const { ref, computed, watch, nextTick, onMounted, onBeforeUnmount } = Vue;
    const scroll = ref(null), article = ref(null), findInput = ref(null), findButton = ref(null);
    const activePanel = ref(''), findOpen = ref(false), query = ref('');
    const toc = ref([]), selection = ref(''), feedback = ref('');
    const hasBlocks = ref(false), markIndex = ref(-1), hasStoredMark = ref(false);
    const matchCount = ref(0), matchIndex = ref(-1), matchLimited = ref(false);
    const fontSize = ref(16), lineHeight = ref(1.65), width = ref('normal');
    const readingStyle = computed(() => ({ '--pair-reader-size': `${fontSize.value}px`,
      '--pair-reader-leading': lineHeight.value, '--pair-reader-width': widths[width.value] }));
    const resumeStorage = props.resumeKey && `yeaft:pair-reader:resume:${props.resumeKey}`;
    const settingsStorage = () => props.settingsKey && `yeaft:pair-reader:prefs:${props.settingsKey}`;
    const record = storageRead(resumeStorage);
    let position = record.position, mark = record.mark;
    let documentKey = '', blockIndex = readerBlockIndex([]), blocks = [];
    let byElement = new Map(), blockTexts, picked = null, selectedEnd = null, markedElement = null;
    let saveTimer, searchTimer, selectionFrame, highlight, highlightedBlock, matches = [];

    function readSettings() {
      const value = storageRead(settingsStorage());
      fontSize.value = fontSizes.includes(value.fontSize) ? value.fontSize : 16;
      lineHeight.value = lineHeights.includes(value.lineHeight) ? value.lineHeight : 1.65;
      width.value = Object.hasOwn(widths, value.width) ? value.width : 'normal';
    }
    readSettings();
    watch(() => props.settingsKey, readSettings);
    function setPreference(pref, event) {
      const anchor = readPosition(), value = event.target.value;
      if (pref === 'size') fontSize.value = Number(value);
      if (pref === 'leading') lineHeight.value = Number(value);
      if (pref === 'width') width.value = value;
      storageWrite(settingsStorage(), { fontSize: fontSize.value, lineHeight: lineHeight.value, width: width.value });
      nextTick(() => restorePosition(anchor));
    }

    function blockOf(node) {
      let element = node?.nodeType === 1 ? node : node?.parentElement;
      if (element && article.value?.contains(element)) {
        while (element && element.parentElement !== article.value) element = element.parentElement;
      }
      return byElement.get(element) ?? -1;
    }

    function firstVisible() {
      if (!blocks.length) return -1;
      const top = scroll.value.getBoundingClientRect().top + 1;
      let low = 0, high = blocks.length - 1;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (blocks[mid].getBoundingClientRect().bottom <= top) low = mid + 1;
        else high = mid;
      }
      return low;
    }

    function readPosition() {
      const index = firstVisible();
      if (index < 0) return null;
      const rect = blocks[index].getBoundingClientRect();
      const offset = Math.max(0, (scroll.value.getBoundingClientRect().top - rect.top) / Math.max(1, rect.height));
      return readerAnchor(documentKey, blockIndex, index, Math.min(1, offset));
    }

    function scrollToRect(rect, inset = 12) {
      const view = scroll.value.getBoundingClientRect();
      scroll.value.scrollTop += rect.top - view.top - inset;
    }

    function restorePosition(anchor) {
      if (!scroll.value) return;
      const index = resolveReaderAnchor(anchor, documentKey, blockIndex);
      if (index < 0) { scroll.value.scrollTop = 0; return; }
      const rect = blocks[index].getBoundingClientRect();
      scrollToRect(rect, anchor.offset > 0 ? -rect.height * Math.min(1, anchor.offset) : 12);
    }

    function save() {
      clearTimeout(saveTimer);
      if (!scroll.value) return;
      if (scroll.value.clientHeight) position = readPosition();
      storageWrite(resumeStorage, { position, mark });
    }

    function scheduleSave() {
      clearTimeout(saveTimer);
      saveTimer = setTimeout(save, 220);
    }

    function showMark() {
      markedElement?.removeAttribute('data-pair-reader-marked');
      hasStoredMark.value = !!mark;
      markIndex.value = resolveReaderAnchor(mark, documentKey, blockIndex);
      markedElement = blocks[markIndex.value];
      markedElement?.setAttribute('data-pair-reader-marked', '');
    }

    function rememberParagraph(event) {
      const index = blockOf(event.target);
      const block = blocks[index];
      if (!block) { picked = null; return; }
      const paragraph = event.target.closest('p,li,h1,h2,h3,h4,h5,h6,pre,tr') || block;
      const prefix = document.createRange();
      prefix.selectNodeContents(block);
      prefix.setEnd(paragraph, paragraph.childNodes.length);
      picked = { index, offset: prefix.toString().length, element: paragraph };
    }

    function markHere() {
      readSelection();
      const view = scroll.value.getBoundingClientRect();
      const pickedRect = picked?.element.getBoundingClientRect();
      const visiblePick = pickedRect && pickedRect.bottom > view.top && pickedRect.top < view.bottom;
      const target = selectedEnd ?? (visiblePick ? picked : null);
      const index = target?.index ?? firstVisible();
      if (index < 0) return;
      mark = readerAnchor(documentKey, blockIndex, index, target?.offset ?? null);
      showMark();
      save();
      feedback.value = 'marked';
    }

    function clearMark() {
      mark = null;
      showMark();
      save();
      feedback.value = '';
    }

    function textPoint(block, offset) {
      const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
      let remaining = offset, node;
      while ((node = walker.nextNode())) {
        if (remaining <= node.length) return [node, remaining];
        remaining -= node.length;
      }
      return null;
    }

    function jumpToMark() {
      const block = blocks[markIndex.value];
      if (!block) return;
      const point = Number.isInteger(mark.offset) && mark.offset >= 0 && textPoint(block, mark.offset);
      const range = point ? document.createRange() : null;
      if (range) { range.setStart(...point); range.collapse(true); }
      const rect = range?.getClientRects()[0] ?? block.getBoundingClientRect();
      scrollToRect(rect);
    }

    function clearHighlight() {
      highlightedBlock?.removeAttribute('data-pair-reader-match');
      highlightedBlock = null;
      if (highlight && globalThis.CSS?.highlights?.get(highlightName) === highlight) CSS.highlights.delete(highlightName);
      highlight = null;
    }

    function navigateMatch(index) {
      if (!matches.length) return;
      clearHighlight();
      matchIndex.value = (index + matches.length) % matches.length;
      const match = matches[matchIndex.value], block = blocks[match.block];
      const start = textPoint(block, match.start), end = textPoint(block, match.end);
      let rect = block.getBoundingClientRect();
      if (start && end) {
        const range = document.createRange();
        range.setStart(...start);
        range.setEnd(...end);
        rect = range.getClientRects()[0] ?? rect;
        if (globalThis.CSS?.highlights && typeof Highlight === 'function') {
          highlight = new Highlight(range);
          CSS.highlights.set(highlightName, highlight);
        }
      }
      if (!highlight) {
        highlightedBlock = block;
        highlightedBlock.setAttribute('data-pair-reader-match', '');
      }
      scrollToRect(rect, Math.min(48, scroll.value.clientHeight / 4));
    }

    function runSearch(backward = false) {
      clearTimeout(searchTimer);
      searchTimer = null;
      clearHighlight();
      matches = [];
      matchCount.value = 0;
      matchIndex.value = -1;
      matchLimited.value = false;
      const term = query.value.trim();
      if (!findOpen.value || !term) return;
      blockTexts ??= blocks.map((block) => block.textContent);
      const pattern = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
      search: for (let block = 0; block < blockTexts.length; block++) {
        let found;
        while ((found = pattern.exec(blockTexts[block]))) {
          if (matches.length === searchLimit) { matchLimited.value = true; break search; }
          matches.push({ block, start: found.index, end: found.index + found[0].length });
        }
      }
      matchCount.value = matches.length;
      const visible = firstVisible();
      const nearest = matches.findIndex((match) => match.block >= visible);
      navigateMatch(backward ? (nearest > 0 ? nearest - 1 : matches.length - 1) : Math.max(0, nearest));
    }

    watch(query, () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => { searchTimer = null; runSearch(); }, 120);
    });

    function moveMatch(direction) {
      if (searchTimer) runSearch(direction < 0);
      else navigateMatch(matchIndex.value + direction);
    }

    function onFindKeydown(event) {
      if (event.key !== 'Enter' || event.isComposing) return;
      event.preventDefault();
      moveMatch(event.shiftKey ? -1 : 1);
    }

    function openFind() {
      activePanel.value = '';
      findOpen.value = true;
      nextTick(() => { findInput.value?.focus(); findInput.value?.select(); });
    }

    function closeFind() {
      findOpen.value = false;
      query.value = '';
      clearHighlight();
      matchCount.value = 0;
      findButton.value?.focus();
    }

    function onKeydown(event) {
      if (event.isComposing) return;
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
        event.preventDefault(); event.stopPropagation(); openFind();
      } else if (event.key === 'Escape' && (findOpen.value || activePanel.value)) {
        event.stopPropagation();
        if (findOpen.value) closeFind();
        else {
          const trigger = scroll.value?.parentElement?.querySelector(`[data-panel="${activePanel.value}"]`);
          activePanel.value = '';
          trigger?.focus();
        }
      }
    }

    function selectHeading(heading) {
      activePanel.value = '';
      scroll.value.focus({ preventScroll: true });
      nextTick(() => scrollToRect(heading.element.getBoundingClientRect()));
    }

    function readSelection() {
      const current = window.getSelection();
      if (current && !current.isCollapsed && current.rangeCount && article.value?.contains(current.anchorNode)
          && article.value.contains(current.focusNode)) {
        const range = current.getRangeAt(0);
        const text = current.toString().trim();
        const index = range.endContainer === article.value
          ? byElement.get(article.value.childNodes[range.endOffset - 1]) ?? blockOf(range.startContainer)
          : blockOf(range.endContainer);
        if (text && index >= 0) {
          const prefix = document.createRange();
          prefix.selectNodeContents(blocks[index]);
          if (range.endContainer !== article.value) prefix.setEnd(range.endContainer, range.endOffset);
          selectedEnd = { index, offset: prefix.toString().length };
          selection.value = text;
          return;
        }
      }
      if (scroll.value?.parentElement?.contains(document.activeElement)
          && document.activeElement.closest('.pair-reader-selection, .pair-reader-mark')) return;
      selection.value = '';
      selectedEnd = null;
    }

    function scheduleSelection() {
      if (selectionFrame) return;
      selectionFrame = requestAnimationFrame(() => { selectionFrame = null; readSelection(); });
    }

    function keepSelection(event) {
      if (selection.value) event.preventDefault();
    }

    async function copySelection() {
      if (!selection.value) return;
      try { await navigator.clipboard.writeText(selection.value); feedback.value = 'copied'; }
      catch { feedback.value = 'copyFailed'; }
    }

    function sendSelection(action) {
      if (selection.value && ((action === 'quote' && props.canQuote) || (action === 'use' && props.canUse))) {
        emit(action, selection.value);
      }
    }

    function togglePanel(panel) { activePanel.value = activePanel.value === panel ? '' : panel; }
    const analysis = ref(null);
    let controller;
    function resetAnalysis() {
      controller?.abort();
      controller = null;
      analysis.value = null;
    }
    watch([() => props.text, () => props.writerText], resetAnalysis, { flush: 'sync' });
    async function compare(kind) {
      if (!props.canCompare || controller) return;
      const job = new AbortController();
      controller = job;
      analysis.value = { kind, busy: true };
      try {
        const result = await props.compareFiles(kind, job.signal);
        if (!job.signal.aborted) analysis.value = { kind, text: result?.text, error: result?.error || 'unavailable' };
      } catch {
        if (!job.signal.aborted) analysis.value = { kind, error: 'failed' };
      } finally { if (controller === job) controller = null; }
    }

    function renderDocument() {
      clearHighlight();
      selection.value = '';
      feedback.value = '';
      selectedEnd = null;
      picked = null;
      blockTexts = null;
      article.value.innerHTML = readerHtml(props.text, props.name);
      blocks = Array.from(article.value.children);
      byElement = new Map(blocks.map((element, index) => [element, index]));
      blockIndex = readerBlockIndex(blocks.map((element) => readerFingerprint(`${element.tagName}\n${element.innerHTML}`)));
      documentKey = readerFingerprint(props.text);
      hasBlocks.value = blocks.length > 0;
      toc.value = Array.from(article.value.querySelectorAll('h1,h2,h3,h4,h5,h6'), (element) => ({
        level: Number(element.tagName[1]), label: element.textContent.trim(), element,
      })).filter((heading) => heading.label);
      showMark();
      restorePosition(position);
      if (findOpen.value) runSearch();
    }

    onMounted(() => {
      renderDocument();
      document.addEventListener('selectionchange', scheduleSelection);
      window.addEventListener('pagehide', save);
    });
    watch(() => [props.text, props.name], () => { position = readPosition(); renderDocument(); });
    onBeforeUnmount(() => {
      resetAnalysis();
      save();
      clearTimeout(searchTimer);
      cancelAnimationFrame(selectionFrame);
      clearHighlight();
      document.removeEventListener('selectionchange', scheduleSelection);
      window.removeEventListener('pagehide', save);
    });

    return { scroll, article, findInput, findButton, activePanel, findOpen, query, toc, selection, feedback,
      hasBlocks, hasStoredMark, markIndex, matchCount, matchIndex, matchLimited, readingStyle,
      fontSize, lineHeight, width, fontSizes, lineHeights, widths, comparisonKinds, setPreference, scheduleSave,
      rememberParagraph, markHere, clearMark, jumpToMark, moveMatch, openFind, closeFind, onKeydown, onFindKeydown, selectHeading,
      keepSelection, copySelection, sendSelection, togglePanel, compare, analysis, resetAnalysis };
  },
  template: `
    <section class="creation-pair-reader" :aria-label="$t('pairReader.reader') + (name ? ': ' + name : '')" @keydown="onKeydown">
      <div class="pair-reader-toolbar">
        <button type="button" class="btn-ghost pair-reader-icon" data-panel="toc" :aria-expanded="activePanel === 'toc'"
          :title="$t('pairReader.contents')" :aria-label="$t('pairReader.contents')" @click="togglePanel('toc')"><NavigationIcon name="menu" /></button>
        <button ref="findButton" type="button" class="btn-ghost pair-reader-icon pair-reader-find" :aria-expanded="findOpen"
          :title="$t('pairReader.find')" :aria-label="$t('pairReader.find')" @click="findOpen ? closeFind() : openFind()"><NavigationIcon name="search" /></button>
        <button type="button" class="btn-ghost pair-reader-icon" data-panel="appearance" :aria-expanded="activePanel === 'appearance'"
          :title="$t('pairReader.appearance')" :aria-label="$t('pairReader.appearance')" @click="togglePanel('appearance')">Aa</button>
        <span class="pair-reader-toolbar-gap"></span>
        <button type="button" class="btn-ghost pair-reader-mark" :disabled="!hasBlocks" @pointerdown="keepSelection" @click="markHere">{{ $t('pairReader.mark') }}</button>
        <button type="button" class="btn-ghost pair-reader-icon" data-panel="compare" :disabled="!canCompare" :aria-expanded="activePanel === 'compare'"
          :title="$t('pairReader.compare')" :aria-label="$t('pairReader.compare')" @click="togglePanel('compare')"><NavigationIcon name="review" /></button>
        <button type="button" class="btn-ghost pair-reader-icon" :title="$t('pairReader.edit')" :aria-label="$t('pairReader.edit')"
          @click="$emit('edit')"><NavigationIcon name="external" /></button>
      </div>
      <div v-if="findOpen" class="pair-reader-findbar" role="search" :aria-label="$t('pairReader.find')">
        <input ref="findInput" v-model="query" type="search" maxlength="250" :placeholder="$t('pairReader.find')"
          :aria-label="$t('pairReader.find')" @keydown="onFindKeydown" />
        <span class="pair-reader-results" role="status">{{ query.trim() ? (matchCount ? (matchIndex + 1) + '/' + matchCount + (matchLimited ? '+' : '') : $t('pairReader.noMatches')) : '' }}</span>
        <button type="button" class="btn-ghost pair-reader-icon pair-reader-prev" :disabled="!matchCount" :title="$t('pairReader.previous')"
          :aria-label="$t('pairReader.previous')" @click="moveMatch(-1)"><NavigationIcon name="chevron" /></button>
        <button type="button" class="btn-ghost pair-reader-icon pair-reader-next" :disabled="!matchCount" :title="$t('pairReader.next')"
          :aria-label="$t('pairReader.next')" @click="moveMatch(1)"><NavigationIcon name="chevron" /></button>
        <button type="button" class="btn-ghost pair-reader-icon" :title="$t('pairReader.close')" :aria-label="$t('pairReader.close')"
          @click="closeFind"><NavigationIcon name="close" /></button>
      </div>
      <nav v-if="activePanel === 'toc'" class="pair-reader-panel pair-reader-toc" :aria-label="$t('pairReader.contents')">
        <button v-for="(heading, index) in toc" :key="index" type="button" class="btn-ghost"
          :style="{ paddingInlineStart: (heading.level - 1) * .65 + .45 + 'em' }" @click="selectHeading(heading)">{{ heading.label }}</button>
        <span v-if="!toc.length" class="pair-reader-muted">{{ $t('pairReader.noHeadings') }}</span>
      </nav>
      <div v-else-if="activePanel === 'appearance'" class="pair-reader-panel pair-reader-appearance">
        <label>{{ $t('pairReader.fontSize') }}
          <select :value="fontSize" @change="setPreference('size', $event)"><option v-for="value in fontSizes" :key="value" :value="value">{{ value }} px</option></select>
        </label>
        <label>{{ $t('pairReader.lineHeight') }}
          <select :value="lineHeight" @change="setPreference('leading', $event)"><option v-for="value in lineHeights" :key="value" :value="value">{{ value }}</option></select>
        </label>
        <label>{{ $t('pairReader.width') }}
          <select :value="width" @change="setPreference('width', $event)"><option v-for="(size, key) in widths" :key="key" :value="key">{{ $t('pairReader.' + key) }}</option></select>
        </label>
      </div>
      <div v-else-if="activePanel === 'compare'" class="pair-reader-panel pair-reader-comparison" role="group" :aria-label="$t('pairReader.compare')">
        <template v-if="!analysis">
          <p class="pair-reader-muted">{{ $t('pairAI.disclosure') }}</p>
          <button v-for="kind in comparisonKinds" :key="kind" type="button" class="btn-ghost" :disabled="!canCompare" @click="compare(kind)">{{ $t('pairReader.' + kind) }}</button>
        </template>
        <template v-else>
          <div class="pair-analysis-head"><strong>{{ $t('pairReader.' + analysis.kind) }}</strong>
            <button type="button" class="btn-ghost" @click="resetAnalysis">{{ $t(analysis.busy ? 'common.cancel' : 'pairAI.back') }}</button></div>
          <div class="pair-analysis-result" role="status">{{ analysis.busy ? $t('pairAI.running') : analysis.text || $t('pairAI.' + analysis.error) }}</div>
        </template>
      </div>
      <div v-if="hasStoredMark" class="pair-reader-progress">
        <button v-if="markIndex >= 0" type="button" class="btn-ghost pair-reader-return" @click="jumpToMark">{{ $t('pairReader.returnToMark') }}</button>
        <span v-else class="pair-reader-muted" role="status">{{ $t('pairReader.staleMark') }}</span>
        <button type="button" class="btn-ghost pair-reader-icon" :title="$t('pairReader.clearMark')" :aria-label="$t('pairReader.clearMark')"
          @click="clearMark"><NavigationIcon name="close" /></button>
      </div>
      <div ref="scroll" class="pair-reader-scroll" tabindex="0" role="region" :aria-label="$t('pairReader.document')" @scroll.passive="scheduleSave">
        <article ref="article" class="pair-reader-document" :style="readingStyle" @click="rememberParagraph"></article>
        <p v-if="!hasBlocks" class="pair-reader-empty pair-reader-muted">{{ $t('pairReader.empty') }}</p>
      </div>
      <div v-if="selection" class="pair-reader-selection" role="group" :aria-label="$t('pairReader.selection')" @pointerdown="keepSelection">
        <button type="button" class="btn-ghost" @click="copySelection">{{ $t('pairReader.copy') }}</button>
        <button type="button" class="btn-ghost pair-reader-quote" :disabled="!canQuote" @click="sendSelection('quote')">{{ $t('pairReader.quote') }}</button>
        <button type="button" class="btn-ghost pair-reader-use" :disabled="!canUse" @click="sendSelection('use')">{{ $t('pairReader.use') }}</button>
      </div>
      <span v-if="feedback" class="pair-reader-feedback" role="status">{{ $t('pairReader.' + feedback) }}</span>
    </section>
  `,
};
