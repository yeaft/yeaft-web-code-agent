import { READING_QA_ACTIONS } from '../../utils/creation-categories.js';
import { sanitizeCreationHtml } from '../cosmos/creations/sanitize.js';
import { useCreationsStore } from '../../stores/creations.js';
import { useChatStore } from '../../stores/chat.js';
import { getLocale } from '../../utils/i18n.js';

function useSafeCreationsStore() {
  try {
    return useCreationsStore();
  } catch {
    return null;
  }
}

function useSafeChatStore() {
  try {
    return useChatStore();
  } catch {
    return null;
  }
}

export function isAgentAiCapable(chatStore, agentId) {
  if (!agentId) return false;
  if (!chatStore) return true;
  const agents = Array.isArray(chatStore.agents) ? chatStore.agents : [];
  const agent = agents.find(candidate => candidate?.id === agentId)
    || (chatStore.currentAgentInfo?.id === agentId ? chatStore.currentAgentInfo : null);
  if (!agent) return true;
  if (agent.online === false || agent.status === 'offline') return false;
  const caps = agent.capabilities;
  if (Array.isArray(caps) && caps.length > 0) {
    return caps.includes('creation_workbench_files')
      || caps.includes('creations')
      || caps.includes('creation_ai');
  }
  return true;
}

const MAX_HISTORY_ITEM_BYTES = 7 * 1024;
const MAX_QA_CONTENT_BYTES = 64 * 1024;
const utf8Encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

function utf8ByteLength(str) {
  const s = String(str || '');
  if (utf8Encoder) return utf8Encoder.encode(s).length;
  return s.length * 3;
}

function sliceUtf8Bytes(text, maxBytes, suffix = '…') {
  const raw = String(text || '');
  if (!raw || utf8ByteLength(raw) <= maxBytes) return raw;
  const budget = Math.max(32, maxBytes - utf8ByteLength(suffix));
  let lo = 0;
  let hi = raw.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (utf8ByteLength(raw.slice(0, mid)) <= budget) lo = mid;
    else hi = mid - 1;
  }
  const sliced = raw.slice(0, lo).replace(/[\uD800-\uDBFF]$/, '');
  return `${sliced}${suffix}`;
}

function buildBoundedContentPayload(fullContent, scope, lineStart) {
  const raw = String(fullContent || '');
  if (!raw) return { fullContent: undefined, contentLineOffset: undefined };
  if (utf8ByteLength(raw) <= MAX_QA_CONTENT_BYTES) {
    return { fullContent: raw, contentLineOffset: 1 };
  }
  if (scope === 'selection' && Number.isInteger(lineStart) && lineStart > 0) {
    const lines = raw.split(/\r\n|\n|\r/);
    const startIdx = Math.max(0, lineStart - 40);
    const endIdx = Math.min(lines.length, lineStart + 60);
    return {
      fullContent: sliceUtf8Bytes(lines.slice(startIdx, endIdx).join('\n'), MAX_QA_CONTENT_BYTES, '\n…'),
      contentLineOffset: startIdx + 1,
    };
  }
  return {
    fullContent: sliceUtf8Bytes(raw, MAX_QA_CONTENT_BYTES, '\n…'),
    contentLineOffset: 1,
  };
}

function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function stripImagesFromHtml(html) {
  return String(html || '').replace(/<img\b[^>]*>/gi, (tag) => {
    const altMatch = /\balt\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
    const alt = (altMatch?.[1] || altMatch?.[2] || '').trim();
    return alt ? `[${escapeHtml(alt)}]` : '';
  });
}

function renderSafeMarkdown(text) {
  const raw = String(text || '');
  if (!raw.trim()) return '';
  let html = '';
  try {
    if (typeof marked !== 'undefined' && typeof marked.parse === 'function') {
      html = marked.parse(raw);
    } else {
      html = `<p>${escapeHtml(raw).replace(/\n{2,}/g, '</p><p>').replace(/\n/g, '<br>')}</p>`;
    }
  } catch {
    html = `<p>${escapeHtml(raw).replace(/\n/g, '<br>')}</p>`;
  }
  return stripImagesFromHtml(sanitizeCreationHtml(html));
}

export default {
  name: 'CanvasReadingQaPopover',
  props: {
    visible: { type: Boolean, default: false },
    canCopySelection: { type: Boolean, default: false },
    scope: { type: String, default: 'selection' }, // 'selection' | 'document'
    top: { type: Number, default: 0 },
    left: { type: Number, default: 0 },
    selectedText: { type: String, default: '' },
    fullContent: { type: String, default: '' },
    lineStart: { type: Number, default: undefined },
    lineEnd: { type: Number, default: undefined },
    filePath: { type: String, default: '' },
    fileName: { type: String, default: '' },
    agentId: { type: String, default: '' },
    creationId: { type: String, default: '' },
    category: { type: String, default: 'book' },
    initialPreset: { type: String, default: '' },
    initialTitle: { type: String, default: '' },
    runTrigger: { type: Number, default: 0 },
    canMultiModelRewrite: { type: Boolean, default: false },
  },
  emits: ['close', 'quote-to-session', 'copy-selection', 'send-to-session', 'busy-change', 'multi-model-rewrite'],
  template: `
    <div
      v-if="visible"
      ref="popoverRef"
      class="canvas-inline-popover canvas-reading-qa-popover"
      :class="{ 'is-expanded': hasConversation, 'is-doc-panel': scope === 'document' }"
      :style="scope === 'selection' ? { top: top + 'px', left: left + 'px' } : undefined"
      role="dialog"
      tabindex="-1"
      :aria-label="tr('creation.readingQa.answerTitle', 'AI Answer')"
      @mousedown.stop
      @click.stop
      @keydown.esc.stop="handleEscape"
    >
      <!-- Header for document-level Study AI or expanded Q&A -->
      <div v-if="scope === 'document' || hasConversation" class="canvas-qa-header">
        <div class="canvas-qa-title">
          <span aria-hidden="true">◈</span>
          <span>{{ headerTitle }}</span>
        </div>
        <div class="canvas-qa-header-badges">
          <span v-if="usedWeb" class="canvas-qa-badge">{{ tr('creation.readingQa.usedWeb', 'Web searched') }}</span>
          <span v-if="usedLocal" class="canvas-qa-badge">{{ tr('creation.readingQa.usedLocal', 'Checked workspace') }}</span>
          <button
            type="button"
            class="canvas-tool-btn canvas-tool-icon"
            :title="$t('common.close')"
            :aria-label="$t('common.close')"
            @click="closePopover"
          >×</button>
        </div>
      </div>

      <!-- Quick Q&A preset buttons (selection mode, idle or before first turn) -->
      <div v-if="scope === 'selection' && !hasConversation" class="canvas-inline-presets">
        <button
          v-if="canCopySelection"
          type="button"
          class="canvas-inline-preset-btn"
          @mousedown.prevent
          @click="$emit('copy-selection')"
        >{{ $t('common.copy') }}</button>
        <slot name="comment" />
        <button
          v-for="act in quickActions"
          :key="act.id"
          type="button"
          class="canvas-inline-preset-btn"
          :disabled="!aiAvailable || isRunning"
          :title="aiAvailable ? tr(act.labelKey, act.id) : tr('creation.inlineEdit.unavailable', 'AI unavailable')"
          @mousedown.prevent
          @click="ask({ preset: act.id, label: tr(act.labelKey, act.id) })"
        >{{ tr(act.labelKey, act.id) }}</button>

        <span class="canvas-inline-divider" aria-hidden="true"></span>

        <button
          v-if="canMultiModelRewrite"
          type="button"
          class="canvas-inline-preset-btn"
          @mousedown.prevent
          @click="$emit('multi-model-rewrite')"
        >{{ tr('creation.versions.multiModelRewriteBtn', 'Multi-model rewrite') }}</button>

        <button
          type="button"
          class="canvas-inline-preset-btn canvas-selection-btn canvas-ref-btn"
          @mousedown.prevent
          @click="$emit('quote-to-session')"
        >✦ {{ tr('creation.canvas.quoteToSession', 'Quote to session') }}</button>
      </div>

      <!-- Running status bar -->
      <div v-if="isRunning" class="canvas-inline-status canvas-qa-status" role="status" aria-live="polite">
        <span class="spinner-mini" aria-hidden="true"></span>
        <span>{{ activeStatusLabel }}</span>
        <span v-if="activeToolSummary" class="canvas-qa-tool-summary" :title="activeToolSummary">{{ activeToolSummary }}</span>
        <button
          type="button"
          class="btn-ghost"
          @click="cancelQa"
        >{{ tr('creation.inlineEdit.cancel', 'Cancel') }}</button>
      </div>

      <!-- Streaming / completed answer thread -->
      <div v-if="hasConversation" ref="answerScrollRef" class="canvas-qa-thread">
        <template v-for="(turn, idx) in turns" :key="idx">
          <div v-if="turn.questionLabel" class="canvas-qa-question">
            {{ turn.questionLabel }}
          </div>
          <div
            v-if="turn.answer"
            class="canvas-qa-answer markdown-body"
            v-html="renderMarkdown(turn.answer)"
          ></div>
        </template>
        <div
          v-if="isRunning && liveAnswer"
          class="canvas-qa-answer markdown-body"
          v-html="renderMarkdown(liveAnswer)"
        ></div>
      </div>

      <!-- Error notice -->
      <div v-if="errorMessage" class="canvas-inline-status" role="alert">
        <span>{{ errorMessage }}</span>
        <button
          v-if="lastRequest"
          type="button"
          class="btn-ghost"
          @click="retryLast"
        >{{ tr('creation.inlineEdit.retry', 'Retry') }}</button>
        <button
          type="button"
          class="btn-ghost"
          @click="clearError"
        >{{ tr('creation.inlineEdit.discard', 'Dismiss') }}</button>
      </div>

      <!-- Question / follow-up input row -->
      <div v-if="!isRunning" class="canvas-inline-input-row">
        <input
          ref="inputRef"
          v-model="question"
          type="text"
          class="canvas-inline-input"
          :disabled="!aiAvailable"
          :placeholder="!aiAvailable
            ? tr('creation.inlineEdit.unavailable', 'AI unavailable')
            : (hasConversation
              ? tr('creation.readingQa.followUpPlaceholder', 'Ask a follow-up…')
              : tr('creation.readingQa.placeholder', 'Ask AI about this passage…'))"
          @keydown.enter.prevent="submitQuestion"
        />
        <button
          type="button"
          class="canvas-inline-preset-btn"
          :disabled="!aiAvailable || !question.trim()"
          :title="tr('creation.inlineEdit.submit', 'Submit')"
          :aria-label="tr('creation.inlineEdit.submit', 'Submit')"
          @click="submitQuestion"
        >↵</button>
      </div>

      <!-- Bottom action bar when answer is ready -->
      <div v-if="hasConversation && !isRunning && latestAnswer" class="canvas-qa-actions">
        <button
          type="button"
          class="btn-secondary"
          @click="copyLatestAnswer"
        >{{ copied ? tr('creation.readingQa.copied', 'Copied') : tr('creation.readingQa.copy', 'Copy') }}</button>
        <button
          type="button"
          class="btn-secondary"
          @click="sendToSession"
        >✦ {{ scope === 'document'
          ? tr('creation.study.sendToSessionToWrite', 'Send to session to write doc')
          : tr('creation.readingQa.continueInSession', 'Continue in session') }}</button>
        <button
          type="button"
          class="btn-ghost"
          @click="closePopover"
        >{{ $t('common.close') }}</button>
      </div>
    </div>
  `,
  setup(props, { emit }) {
    const t = Vue.inject('t', key => key);
    const tr = (key, fallback) => {
      const translated = typeof t === 'function' ? t(key) : key;
      return translated && translated !== key ? translated : (fallback ?? key);
    };

    const creationsStore = useSafeCreationsStore();
    const chatStore = useSafeChatStore();

    let requestSeq = 0;
    const activeJobId = Vue.ref('');
    const activeJobAgentId = Vue.ref('');
    const pendingStart = Vue.ref(false);
    const question = Vue.ref('');
    const localError = Vue.ref('');
    const lastRequest = Vue.ref(null);
    const turns = Vue.ref([]);
    const pendingQuestionLabel = Vue.ref('');
    const copied = Vue.ref(false);
    const popoverRef = Vue.ref(null);
    const inputRef = Vue.ref(null);
    const answerScrollRef = Vue.ref(null);
    let copyTimer = null;

    const quickActions = READING_QA_ACTIONS;

    const aiAvailable = Vue.computed(() => (
      Boolean(props.agentId)
      && typeof creationsStore?.startReadingQa === 'function'
      && isAgentAiCapable(chatStore, props.agentId)
    ));

    const job = Vue.computed(() => (
      activeJobId.value && creationsStore?.readingQaJobs
        ? (creationsStore.readingQaJobs[activeJobId.value] || null)
        : null
    ));

    const isRunning = Vue.computed(() => (
      pendingStart.value || job.value?.status === 'running'
    ));

    const liveAnswer = Vue.computed(() => (
      job.value?.status === 'running' ? (job.value.answer || '') : ''
    ));

    // Only expose completed turns to Copy / Continue-in-session (never failed partial output).
    const latestAnswer = Vue.computed(() => {
      for (let i = turns.value.length - 1; i >= 0; i--) {
        if (turns.value[i]?.answer) return turns.value[i].answer;
      }
      return '';
    });

    const hasConversation = Vue.computed(() => (
      isRunning.value || turns.value.length > 0
    ));

    const headerTitle = Vue.computed(() => {
      if (props.initialTitle) return props.initialTitle;
      return tr('creation.readingQa.answerTitle', 'AI Answer');
    });

    const allToolsUsed = Vue.computed(() => {
      const list = [];
      for (const turn of turns.value) {
        if (Array.isArray(turn.toolsUsed)) list.push(...turn.toolsUsed);
      }
      if (Array.isArray(job.value?.toolsUsed)) list.push(...job.value.toolsUsed);
      return list;
    });

    const usedWeb = Vue.computed(() => allToolsUsed.value.some(
      tool => tool?.name === 'WebSearch' || tool?.name === 'WebFetch',
    ));

    const usedLocal = Vue.computed(() => allToolsUsed.value.some(
      tool => tool?.name === 'ListDir' || tool?.name === 'Grep' || tool?.name === 'FileRead',
    ));

    const activeStatusLabel = Vue.computed(() => {
      const toolName = job.value?.activeTool?.name;
      if (toolName === 'WebSearch' || toolName === 'WebFetch') {
        return tr('creation.readingQa.searchingWeb', 'Searching the web…');
      }
      if (toolName === 'ListDir' || toolName === 'Grep' || toolName === 'FileRead') {
        return tr('creation.readingQa.searchingLocal', 'Checking workspace files…');
      }
      return tr('creation.readingQa.thinking', 'Answering…');
    });

    const activeToolSummary = Vue.computed(() => job.value?.activeTool?.summary || '');

    const errorMessage = Vue.computed(() => {
      if (localError.value) return localError.value;
      if (job.value?.status === 'failed') {
        if (job.value.errorCode === 'connection_interrupted' || job.value.error === 'connection_interrupted') {
          return tr('creation.inlineEdit.connectionLost', 'Connection lost before AI finished. Please retry.');
        }
        if (job.value.errorCode === 'client_timeout' || job.value.error === 'client_timeout') {
          return tr('creation.inlineEdit.timeout', 'AI request timed out. Please retry.');
        }
        return job.value.error || tr('creation.inlineEdit.failed', 'AI request failed. Please retry.');
      }
      return '';
    });

    Vue.watch(isRunning, (busy) => {
      emit('busy-change', Boolean(busy || hasConversation.value));
    }, { immediate: true });

    Vue.watch(hasConversation, (open) => {
      emit('busy-change', Boolean(isRunning.value || open));
    });

    // Commit finished job answer into turns list (handles both streamed and immediate completions)
    Vue.watch(() => [activeJobId.value, job.value?.status], ([jobId, status]) => {
      if (!jobId || status !== 'completed') return;
      const ans = String(job.value?.answer || '').trim();
      if (ans) {
        turns.value = [
          ...turns.value,
          {
            questionLabel: pendingQuestionLabel.value,
            answer: ans,
            toolsUsed: Array.isArray(job.value?.toolsUsed) ? [...job.value.toolsUsed] : [],
          },
        ];
        pendingQuestionLabel.value = '';
      } else {
        localError.value = tr('creation.readingQa.emptyAnswer', 'No answer returned. Please retry.');
      }
      creationsStore?.clearAiJob?.(jobId);
      activeJobId.value = '';
    });

    // Auto-scroll answer thread while streaming
    Vue.watch(liveAnswer, () => {
      Vue.nextTick(() => {
        const el = answerScrollRef.value;
        if (el) el.scrollTop = el.scrollHeight;
      });
    });

    const resetState = ({ cancelRunning = true } = {}) => {
      requestSeq += 1;
      const cancelAgent = activeJobAgentId.value || props.agentId;
      if (cancelRunning && activeJobId.value && job.value?.status === 'running') {
        creationsStore?.cancelAiJob?.(cancelAgent, activeJobId.value)?.catch?.(() => {});
      }
      if (activeJobId.value) {
        creationsStore?.clearAiJob?.(activeJobId.value);
      }
      activeJobId.value = '';
      activeJobAgentId.value = '';
      pendingStart.value = false;
      question.value = '';
      localError.value = '';
      lastRequest.value = null;
      turns.value = [];
      pendingQuestionLabel.value = '';
      copied.value = false;
      emit('busy-change', false);
    };

    const buildHistoryPayload = () => {
      const out = [];
      for (const turn of turns.value.slice(-3)) {
        if (turn.questionLabel) {
          out.push({ role: 'user', content: sliceUtf8Bytes(turn.questionLabel, MAX_HISTORY_ITEM_BYTES) });
        }
        if (turn.answer) {
          out.push({ role: 'assistant', content: sliceUtf8Bytes(turn.answer, MAX_HISTORY_ITEM_BYTES) });
        }
      }
      return out;
    };

    const ask = async ({ preset = null, questionText = '', label = '' } = {}) => {
      if (!aiAvailable.value) return;
      const trimmedQ = String(questionText || '').trim();
      if (!preset && !trimmedQ) return;
      if (props.scope === 'selection' && !String(props.selectedText || '').trim()) return;

      const prevAgent = activeJobAgentId.value || props.agentId;
      if (activeJobId.value && job.value?.status === 'running') {
        creationsStore?.cancelAiJob?.(prevAgent, activeJobId.value)?.catch?.(() => {});
      }
      if (activeJobId.value) {
        creationsStore?.clearAiJob?.(activeJobId.value);
        activeJobId.value = '';
        activeJobAgentId.value = '';
      }

      // Snapshot request identity so late ACKs or prop changes never cross-contaminate.
      const reqAgentId = props.agentId;
      const reqScope = props.scope === 'document' ? 'document' : 'selection';
      const reqSelectedText = reqScope === 'selection' ? props.selectedText : undefined;
      const reqLineStart = props.lineStart;
      const reqLineEnd = props.lineEnd;
      const reqFilePath = props.filePath || undefined;
      const reqFileName = props.fileName || undefined;
      const reqCreationId = props.creationId || '';
      const reqCategory = props.category || 'book';

      const seq = ++requestSeq;
      localError.value = '';
      pendingQuestionLabel.value = label || trimmedQ;
      const req = { preset, questionText: trimmedQ, label: pendingQuestionLabel.value };
      lastRequest.value = req;
      pendingStart.value = true;

      try {
        const history = buildHistoryPayload();
        const boundedDoc = buildBoundedContentPayload(props.fullContent, reqScope, reqLineStart);
        const payload = {
          ...(reqCreationId ? { creationId: reqCreationId } : {}),
          scope: reqScope,
          category: reqCategory,
          filePath: reqFilePath,
          fileName: reqFileName,
          selectedText: reqSelectedText,
          fullContent: boundedDoc.fullContent,
          ...(boundedDoc.contentLineOffset ? { contentLineOffset: boundedDoc.contentLineOffset } : {}),
          lineStart: reqLineStart,
          lineEnd: reqLineEnd,
          locale: typeof getLocale === 'function' ? getLocale() : 'zh-CN',
          ...(preset ? { preset } : {}),
          ...(trimmedQ ? { question: trimmedQ } : {}),
          ...(history.length ? { history } : {}),
        };
        const res = await creationsStore.startReadingQa(reqAgentId, payload);
        if (seq !== requestSeq) {
          if (res?.jobId) {
            creationsStore?.cancelAiJob?.(reqAgentId, res.jobId)?.catch?.(() => {});
            creationsStore?.clearAiJob?.(res.jobId);
          }
          return;
        }
        if (res?.jobId) {
          activeJobId.value = res.jobId;
          activeJobAgentId.value = reqAgentId;
          question.value = '';
        } else {
          localError.value = tr('creation.inlineEdit.failed', 'AI request failed. Please retry.');
        }
      } catch (err) {
        if (seq !== requestSeq) return;
        localError.value = err?.message || tr('creation.inlineEdit.failed', 'AI request failed. Please retry.');
      } finally {
        if (seq === requestSeq) {
          pendingStart.value = false;
        }
      }
    };

    const submitQuestion = () => {
      const text = question.value.trim();
      if (!text) return;
      ask({ questionText: text, label: text });
    };

    const retryLast = () => {
      if (!lastRequest.value) return;
      ask(lastRequest.value);
    };

    const clearError = () => {
      localError.value = '';
      if (activeJobId.value && job.value?.status === 'failed') {
        creationsStore?.clearAiJob?.(activeJobId.value);
        activeJobId.value = '';
        activeJobAgentId.value = '';
      }
    };

    const cancelQa = () => {
      requestSeq += 1;
      pendingStart.value = false;
      const cancelAgent = activeJobAgentId.value || props.agentId;
      if (activeJobId.value) {
        creationsStore?.cancelAiJob?.(cancelAgent, activeJobId.value)?.catch?.(() => {});
        creationsStore?.clearAiJob?.(activeJobId.value);
        activeJobId.value = '';
        activeJobAgentId.value = '';
      }
    };

    const copyLatestAnswer = async () => {
      const text = latestAnswer.value;
      if (!text) return;
      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(text);
        }
        copied.value = true;
        clearTimeout(copyTimer);
        copyTimer = setTimeout(() => { copied.value = false; }, 1800);
      } catch { /* ignore clipboard errors */ }
    };

    const sendToSession = () => {
      const lastCompletedTurn = turns.value.at(-1);
      emit('send-to-session', {
        scope: props.scope,
        selectedText: props.selectedText,
        answer: latestAnswer.value,
        preset: props.initialPreset || lastRequest.value?.preset || '',
        question: lastCompletedTurn?.questionLabel || '',
      });
    };

    const closePopover = () => {
      resetState({ cancelRunning: true });
      emit('close');
    };

    const handleEscape = () => {
      if (isRunning.value) {
        cancelQa();
        return;
      }
      closePopover();
    };

    // Trigger whole-document Study AI action when opened with initialPreset + runTrigger
    Vue.watch(() => [props.visible, props.runTrigger], ([visible, trigger], prev) => {
      const [prevVisible, prevTrigger] = Array.isArray(prev) ? prev : [false, 0];
      if (!visible) {
        resetState({ cancelRunning: true });
        return;
      }
      if (props.scope === 'document' && props.initialPreset && (trigger !== prevTrigger || !prevVisible)) {
        resetState({ cancelRunning: true });
        ask({ preset: props.initialPreset, label: props.initialTitle || props.initialPreset });
      }
      // Opening the question field would collapse the browser's document selection.
      if (!prevVisible && !props.canCopySelection) {
        Vue.nextTick(() => {
          (inputRef.value || popoverRef.value)?.focus?.();
        });
      }
    }, { immediate: true });

    // Always cancel & reset when selection or document/agent identity changes so
    // an in-flight answer can never attach to a different passage or file.
    Vue.watch(
      () => [props.agentId, props.creationId, props.filePath, props.selectedText, props.lineStart, props.lineEnd],
      (next, prev) => {
        if (!Array.isArray(prev)) return;
        const identityChanged = next[0] !== prev[0] || next[1] !== prev[1] || next[2] !== prev[2];
        const selectionChanged = props.scope === 'selection'
          && (next[3] !== prev[3] || next[4] !== prev[4] || next[5] !== prev[5]);
        if (identityChanged || selectionChanged) {
          resetState({ cancelRunning: true });
        }
      },
    );

    Vue.onBeforeUnmount(() => {
      clearTimeout(copyTimer);
      resetState({ cancelRunning: true });
    });

    return {
      tr,
      quickActions,
      aiAvailable,
      isRunning,
      liveAnswer,
      latestAnswer,
      hasConversation,
      headerTitle,
      usedWeb,
      usedLocal,
      activeStatusLabel,
      activeToolSummary,
      errorMessage,
      lastRequest,
      turns,
      question,
      copied,
      popoverRef,
      inputRef,
      answerScrollRef,
      renderMarkdown: renderSafeMarkdown,
      ask,
      submitQuestion,
      retryLast,
      clearError,
      cancelQa,
      copyLatestAnswer,
      sendToSession,
      closePopover,
      handleEscape,
    };
  },
};
