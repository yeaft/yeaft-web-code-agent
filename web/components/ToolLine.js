/**
 * ToolLine — Shared tool call display component
 * Used by MessageItem
 *
 * Props:
 *   toolName   — String, tool name (Read, Edit, Bash, etc.)
 *   toolInput  — Object, tool input parameters
 *   toolResult — Any, tool result content (optional)
 *   hasResult  — Boolean, whether result has arrived
 *   startTime  — Number, timestamp when tool execution started (optional)
 */
import { formatRouteForwardToolLine } from '../utils/route-forward-display.js';
import { normalizeTerminalOutput } from '../utils/terminal-output.js';
import { t } from '../utils/i18n.js';
import TerminalOutput from './TerminalOutput.js';
import ToolGlyph from './ToolGlyph.js';

export default {
  name: 'ToolLine',
  components: { TerminalOutput, ToolGlyph },
  props: {
    toolName: { type: String, required: true },
    toolInput: { type: Object, default: null },
    toolResult: { default: null },
    hasResult: { type: Boolean, default: false },
    isError: { type: Boolean, default: false },
    compact: { type: Boolean, default: false },
    startTime: { type: Number, default: 0 },
    expanded: { type: Boolean, default: null }
  },
  emits: ['update:expanded'],
  template: `
    <div>
      <div class="tool-line" :class="{ expandable: hasExpandableContent, expanded: isExpanded, completed: hasResult && !isError, error: isError, running: !hasResult && !isError }"
        :role="hasExpandableContent ? 'button' : null" :tabindex="hasExpandableContent ? 0 : null"
        :aria-expanded="hasExpandableContent ? isExpanded : null"
        @click="toggle" @keydown.enter.prevent="toggle" @keydown.space.prevent="toggle">
        <span class="tool-line-icon"><ToolGlyph :name="toolName" /></span>
        <span class="tool-line-text">{{ getToolOneLine(toolName, toolInput) }}</span>
        <button
          v-if="creationVersionAction"
          type="button"
          class="tool-line-action-btn"
          @click.stop="openCreationVersionAction"
        >{{ t('creation.versions.sessionBatchOpenBtn') || 'View comparison' }}</button>
        <span class="tool-line-status error" v-if="isError">\u2715</span>
        <span class="tool-line-status completed" v-else-if="hasResult">\u2713</span>
        <span class="tool-line-status running" v-else><span class="tool-dots"><span></span><span></span><span></span></span></span>
        <span class="tool-line-time" v-if="formattedTime">{{ formattedTime }}</span>
        <span class="tool-line-toggle" v-if="hasExpandableContent" @click.stop="toggle">
          <svg viewBox="0 0 24 24" width="12" height="12"><path fill="currentColor" d="M7.41 8.59L12 13.17l4.59-4.58L18 10l-6 6-6-6 1.41-1.41z"/></svg>
        </span>
      </div>
      <div class="tool-expand" v-if="isExpanded && hasExpandableContent" @click.stop>
        <div v-if="isEditTool && hasDiff" v-html="renderDiff(toolInput)"></div>
        <div v-else-if="toolName === 'Write' && toolInput?.content" class="tool-expand-code">
          <pre><code>{{ toolInput.content }}</code></pre>
        </div>
        <div v-else-if="toolName === 'Bash' && toolInput?.command" class="tool-expand-code">
          <pre><code>{{ toolInput.command }}</code></pre>
          <div v-if="hasResult && bashOutput" class="bash-output">
            <div class="bash-output-header">Output</div>
            <TerminalOutput class="bash-output-content" :content="bashOutput" />
          </div>
        </div>
        <div v-else-if="toolName === '__SubagentResult'" class="tool-expand-code">
          <pre><code>{{ syntheticResultOutput }}</code></pre>
        </div>
        <div v-else-if="toolName === '__CompactSummary'" class="tool-expand-code">
          <pre><code>{{ compactSummaryOutput }}</code></pre>
        </div>
        <div v-else-if="toolName === 'SessionCollaborate'" class="tool-expand-code">
          <pre v-if="toolInput?.message"><code>{{ toolInput.message }}</code></pre>
          <pre v-if="hasResult && collaborationOutput"><code>{{ collaborationOutput }}</code></pre>
        </div>
        <div v-else class="tool-expand-code">
          <pre><code>{{ formatInput(toolInput) }}</code></pre>
        </div>
      </div>
    </div>
  `,
  setup(props, { emit }) {
    const internalExpanded = Vue.ref(props.toolName === 'Edit');
    const isExpanded = Vue.computed(() => props.expanded === null ? internalExpanded.value : !!props.expanded);
    const setExpanded = (value) => {
      internalExpanded.value = !!value;
      emit('update:expanded', !!value);
    };

    const formattedTime = Vue.computed(() => {
      if (!props.startTime) return '';
      const d = new Date(props.startTime);
      const h = d.getHours().toString().padStart(2, '0');
      const m = d.getMinutes().toString().padStart(2, '0');
      const s = d.getSeconds().toString().padStart(2, '0');
      return `${h}:${m}:${s}`;
    });

    const isEditTool = Vue.computed(() => props.toolName === 'Edit');
    const hasDiff = Vue.computed(() => {
      const input = props.toolInput;
      return input && input.old_string !== undefined && input.new_string !== undefined;
    });

    const hasExpandableContent = Vue.computed(() => {
      const input = props.toolInput;
      if (props.toolName === 'SessionCollaborate') return !!(input?.message || props.hasResult);
      if (!input) return false;
      if (props.toolName === 'Edit') return hasDiff.value;
      if (props.toolName === 'Bash') return !!(input.command?.length > 60 || props.hasResult);
      if (props.toolName === 'Read') return !!input.file_path;
      if (props.toolName === 'Write') return !!input.content;
      return Object.keys(input).length > 0;
    });

    const extractTextResult = (result) => {
      if (!result) return '';
      if (typeof result === 'string') return result;
      if (Array.isArray(result)) {
        return result.map(r => typeof r === 'string' ? r : r?.type === 'text' ? r.text : '').filter(Boolean).join('\n');
      }
      if (result?.type === 'text' && result?.text) return result.text;
      if (result?.content) {
        if (typeof result.content === 'string') return result.content;
        if (Array.isArray(result.content)) {
          return result.content.map(r => typeof r === 'string' ? r : r?.type === 'text' ? r.text : '').filter(Boolean).join('\n');
        }
      }
      return '';
    };

    const bashOutput = Vue.computed(() => {
      if (props.toolName !== 'Bash') return '';
      return extractTextResult(props.toolResult);
    });

    const collaborationResult = Vue.computed(() => {
      if (props.toolName !== 'SessionCollaborate' || !props.hasResult) return null;
      const result = props.toolResult;
      if (result && typeof result === 'object' && typeof result.status === 'string') return result;
      try { return JSON.parse(extractTextResult(result)); } catch { return null; }
    });
    const collaborationOutput = Vue.computed(() => collaborationResult.value
      ? (collaborationResult.value.reply || '') : extractTextResult(props.toolResult));

    const syntheticResultOutput = Vue.computed(() => {
      if (props.toolName !== '__SubagentResult') return '';
      return normalizeTerminalOutput(props.toolInput?.result || props.toolInput?.summary || formatInput(props.toolInput));
    });

    const compactSummaryOutput = Vue.computed(() => {
      if (props.toolName !== '__CompactSummary') return '';
      return normalizeTerminalOutput(props.toolInput?.summary || formatInput(props.toolInput));
    });

    const toggle = () => {
      if (hasExpandableContent.value) setExpanded(!isExpanded.value);
    };

    const middleTruncate = (text, maxLen = 80) => {
      if (!text || text.length <= maxLen) return text || '';
      const headLen = Math.ceil(maxLen * 0.6);
      const tailLen = maxLen - headLen - 3;
      return text.slice(0, headLen) + '...' + text.slice(-tailLen);
    };


    const cleanOneLine = (text) => normalizeTerminalOutput(text).replace(/\s+/g, ' ').trim();

    const getToolOneLine = (toolName, input) => {
      if (toolName === 'SessionCollaborate') {
        const result = collaborationResult.value;
        const target = result || input?.collaborationTarget;
        const rawMode = target?.mode || input?.mode || 'ask';
        const mode = ['ask', 'delegate'].includes(rawMode) ? rawMode : null;
        const name = target?.sessionName || target?.sessionId || input?.sessionId;
        const label = mode && name
          ? t('yeaft.collaboration.auditTarget', { name, mode: t('yeaft.collaboration.' + mode) })
          : t('yeaft.collaboration.audit');
        const detail = result?.status || input?.message;
        return detail ? `${label} · ${middleTruncate(cleanOneLine(detail), 64)}` : label;
      }
      if (!input) return toolName;
      if (input.displayResource) return `${toolName} ${input.displayResource}`;
      if (toolName === 'Read' && input.file_path) {
        let line = `Read ${input.file_path}`;
        if (input.offset || input.limit) {
          const start = (input.offset || 0) + 1;
          const end = input.limit ? start + input.limit - 1 : '\u221E';
          line += `:${start}-${end}`;
        }
        return line;
      }
      if (toolName === 'Edit' && input.file_path) return `Edit ${input.file_path}`;
      if (toolName === 'Write' && input.file_path) return `Write ${input.file_path}`;
      if (toolName === 'Bash' && input.command) {
        const cmd = input.command;
        return middleTruncate(cmd, 80);
      }
      if (toolName === 'Glob' && input.pattern) return `Glob ${input.pattern}` + (input.path ? ` in ${input.path}` : '');
      if (toolName === 'Grep' && input.pattern) {
        let line = `Grep "${input.pattern}"`;
        if (input.path) line += ` in ${input.path}`;
        if (input.glob) line += ` (${input.glob})`;
        return line;
      }
      if (toolName === 'Task') {
        const agent = input.subagent_type || 'agent';
        const desc = input.description || middleTruncate(input.prompt || '', 40);
        return `Task [${agent}]: ${desc}`;
      }
      if (toolName === 'WebFetch' && input.url) {
        try {
          const url = new URL(input.url);
          return `Fetch ${url.hostname}${url.pathname.length > 20 ? middleTruncate(url.pathname, 20) : url.pathname}`;
        } catch { return `Fetch ${input.url.slice(0, 50)}`; }
      }
      if (toolName === 'WebSearch' && input.query) return `Search "${input.query}"`;
      if (toolName === 'TodoWrite' && input.todos) {
        const completed = input.todos.filter(t => t.status === 'completed').length;
        return `Todo: ${completed}/${input.todos.length} done`;
      }
      if (toolName === 'RouteForward') {
        return formatRouteForwardToolLine(input, middleTruncate);
      }
      if (toolName === 'CreationDocVersions') {
        const action = input.action || 'versions';
        const target = input.filePath || input.presetName || '';
        return target ? `CreationDocVersions: ${action} · ${middleTruncate(target, 42)}` : `CreationDocVersions: ${action}`;
      }
      // Synthetic tools — agent rewrites Claude Code's fake-user messages
      // into these blocks (see agent/claude.js).
      if (toolName === '__SubagentResult') {
        const label = cleanOneLine(input.summary || input.status || 'completed');
        return `Sub-agent: ${middleTruncate(label, 80)}`;
      }
      if (toolName === '__CompactSummary') {
        const summary = normalizeTerminalOutput(input.summary || '');
        return `Context summarized (${summary.length} chars)`;
      }
      return toolName;
    };

    const escapeHtml = (str) => {
      const div = document.createElement('div');
      div.textContent = str;
      return div.innerHTML;
    };

    const renderDiff = (input) => {
      if (!input || input.old_string === undefined || input.new_string === undefined) return '';
      let html = '<div class="diff-compact">';
      input.old_string.split('\n').forEach(line => { html += `<div class="diff-line del">- ${escapeHtml(line)}</div>`; });
      input.new_string.split('\n').forEach(line => { html += `<div class="diff-line add">+ ${escapeHtml(line)}</div>`; });
      html += '</div>';
      return html;
    };

    const formatInput = (input) => {
      try { return JSON.stringify(input, null, 2); } catch { return String(input); }
    };

    const creationVersionAction = Vue.computed(() => {
      if (props.toolName !== 'CreationDocVersions' || !props.hasResult || props.isError || !props.toolResult) return null;
      try {
        const parsed = typeof props.toolResult === 'string' ? JSON.parse(props.toolResult) : props.toolResult;
        if (parsed?.ok && parsed?.uiAction?.type === 'open_doc_versions' && parsed.uiAction.creationId && parsed.uiAction.filePath) {
          return {
            creationId: parsed.uiAction.creationId,
            filePath: parsed.uiAction.filePath,
            batchId: parsed.uiAction.batchId || parsed.batchId || '',
            bindingRevision: parsed.bindingRevision || '',
            mode: parsed.uiAction.mode || parsed.mode || 'rewrite_doc',
            versionCount: Array.isArray(parsed.versions) ? parsed.versions.length : 2,
          };
        }
      } catch { /* ignore unparseable tool results */ }
      return null;
    });

    const openCreationVersionAction = async () => {
      const act = creationVersionAction.value;
      if (!act) return;
      if (act.batchId && typeof globalThis.Pinia !== 'undefined') {
        try {
          const { useCreationDocVersionsStore } = await import('../stores/creation-doc-versions.js');
          useCreationDocVersionsStore().requestFocusBatch(act);
        } catch { /* ignore if Pinia unavailable */ }
      }
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('workbench-open-creation', {
          detail: { creationId: act.creationId, filePath: act.filePath, batchId: act.batchId },
        }));
      }
    };

    return {
      isExpanded, isEditTool, hasDiff, hasExpandableContent, bashOutput,
      syntheticResultOutput, compactSummaryOutput, formattedTime,
      collaborationOutput, creationVersionAction, openCreationVersionAction, t,
      toggle, getToolOneLine, renderDiff, formatInput
    };
  }
};
