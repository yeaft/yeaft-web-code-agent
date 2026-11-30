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

function isAgentAiCapable(chatStore, agentId) {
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

function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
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
  return sanitizeCreationHtml(html);
}

export default {
  name: 'CanvasReadingQaPopover',
  props: {
    visible: { type: Boolean, default: false },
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
  },
  emits: ['close', 'quote-to-session', 'send-to-session', 'busy-change'],
  template: `
    <div
      v-if="visible"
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
    const pendingStart = Vue.ref(false);
    const question = Vue.ref('');
    const localError = Vue.ref('');
    const lastRequest = Vue.ref(null);
    const turns = Vue.ref([]);
    const pendingQuestionLabel = Vue.ref('');
    const copied = Vue.ref(false);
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

    const liveAnswer = Vue.computed(() => job.value?.answer || '');

    const latestAnswer = Vue.computed(() => {
      if (liveAnswer.value) return liveAnswer.value;
      for (let i = turns.value.length - 1; i >= 0; i--) {
        if (turns.value[i]?.answer) return turns.value[i].answer;
      }
      return '';
    });

    const hasConversation = Vue.computed(() => (
      isRunning.value || turns.value.length > 0 || Boolean(liveAnswer.value)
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
      if (cancelRunning && activeJobId.value && job.value?.status === 'running') {
        creationsStore?.cancelAiJob?.(props.agentId, activeJobId.value)?.catch?.(() => {});
      }
      if (activeJobId.value) {
        creationsStore?.clearAiJob?.(activeJobId.value);
      }
      activeJobId.value = '';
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
        if (turn.questionLabel) out.push({ role: 'user', content: turn.questionLabel });
        if (turn.answer) out.push({ role: 'assistant', content: turn.answer });
      }
      return out;
    };

    const ask = async ({ preset = null, questionText = '', label = '' } = {}) => {
      if (!aiAvailable.value) return;
      const trimmedQ = String(questionText || '').trim();
      if (!preset && !trimmedQ) return;
      if (props.scope === 'selection' && !String(props.selectedText || '').trim()) return;

      if (activeJobId.value && job.value?.status === 'running') {
        creationsStore?.cancelAiJob?.(props.agentId, activeJobId.value)?.catch?.(() => {});
      }
      if (activeJobId.value) {
        creationsStore?.clearAiJob?.(activeJobId.value);
        activeJobId.value = '';
      }

      const seq = ++requestSeq;
      localError.value = '';
      pendingQuestionLabel.value = label || trimmedQ;
      const req = { preset, questionText: trimmedQ, label: pendingQuestionLabel.value };
      lastRequest.value = req;
      pendingStart.value = true;

      try {
        const history = buildHistoryPayload();
        const payload = {
          ...(props.creationId ? { creationId: props.creationId } : {}),
          scope: props.scope === 'document' ? 'document' : 'selection',
          category: props.category || 'book',
          filePath: props.filePath || undefined,
          fileName: props.fileName || undefined,
          selectedText: props.scope === 'selection' ? props.selectedText : undefined,
          fullContent: props.fullContent || undefined,
          lineStart: props.lineStart,
          lineEnd: props.lineEnd,
          locale: typeof getLocale === 'function' ? getLocale() : 'zh-CN',
          ...(preset ? { preset } : {}),
          ...(trimmedQ ? { question: trimmedQ } : {}),
          ...(history.length ? { history } : {}),
        };
        const res = await creationsStore.startReadingQa(props.agentId, payload);
        if (seq !== requestSeq) {
          if (res?.jobId) creationsStore?.cancelAiJob?.(props.agentId, res.jobId)?.catch?.(() => {});
          return;
        }
        if (res?.jobId) {
          activeJobId.value = res.jobId;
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
      }
    };

    const cancelQa = () => {
      requestSeq += 1;
      pendingStart.value = false;
      if (activeJobId.value) {
        creationsStore?.cancelAiJob?.(props.agentId, activeJobId.value)?.catch?.(() => {});
        creationsStore?.clearAiJob?.(activeJobId.value);
        activeJobId.value = '';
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
      emit('send-to-session', {
        scope: props.scope,
        selectedText: props.selectedText,
        answer: latestAnswer.value,
        preset: props.initialPreset || lastRequest.value?.preset || '',
        question: turns.value.at(-1)?.questionLabel || lastRequest.value?.label || '',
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
    }, { immediate: true });

    Vue.watch(() => props.selectedText, (next, prev) => {
      if (props.scope === 'selection' && next !== prev && !isRunning.value) {
        resetState({ cancelRunning: false });
      }
    });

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
