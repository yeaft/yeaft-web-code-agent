/**
 * tool-folding/index.js — V7 reflection subsystem entry (PR-L).
 *
 * Exposes:
 *   - Constants TOOL_LOOP_REFLECTION_INTERVAL, TURN_SUMMARY_THRESHOLD,
 *     DUP_TOOL_THRESHOLD
 *   - Reflector helpers (T1 sync, T2 async, fallback stub)
 *   - Helpers for collapsing message ranges into a single synthetic user
 *     reflection message
 *   - Duplicate-reminder text formatter
 *
 * The constants are NOT config-driven — V7 design freezes them in code.
 *
 * T1 runs inside the turn and collapses history in place. Its cadence is
 * measured in provider tool loops (assistant tool_use batch → execution →
 * next provider boundary), not in the number of calls inside a batch. A model
 * returning 30 parallel tools has completed one loop, not thirty.
 *
 * TURN_SUMMARY_THRESHOLD history: was 5 originally; raised to 8
 * (2026-05-18). 5 was too aggressive — small "read a few files, edit one,
 * run tests" turns crossed it and produced a T2 reflection card the user
 * didn't want. 8 lets short-to-medium turns finish without a reflection
 * while still folding the long ones that genuinely benefit from a summary
 * before the next turn's history grows.
 */

export const TOOL_LOOP_REFLECTION_INTERVAL = 30;
// Compatibility for external imports; the engine uses the loop-specific name.
export const TOOL_BATCH_SIZE = TOOL_LOOP_REFLECTION_INTERVAL;
export const TURN_SUMMARY_THRESHOLD = 8;
export const DUP_TOOL_THRESHOLD = 3;

import { argsHashOf } from './exec-log.js';
export { ExecLog, buildEntry, argsHashOf } from './exec-log.js';

/** Advisory only: never store command text, replay it or change retry policy.
 * Compare fixed-size samples across successful calls, not within a single call.
 * The state belongs to one query, including its in-process resume. */
export function scriptReuseHint(state, command, language, codeMode = false) {
  if (state.sent || typeof command !== 'string' || command.length < 768) return null;
  const samples = [0, 256, 512].map(start => argsHashOf(command.slice(start, start + 256)));
  if (!state.recent.some(previous => samples.filter((hash, i) => previous[i] === hash).length >= 2)) {
    if (state.recent.length === 8) state.recent.shift();
    state.recent.push(samples);
    return null;
  }
  state.sent = true;
  state.recent.length = 0;
  if (codeMode) return language?.startsWith('zh')
    ? '[系统提示] 长命令有重复片段。若还要迭代且允许，CodeMode 的 Bash 步可用 save_as 保存非敏感脚本，之后用 use_script 和局部替换。勿重放副作用。'
    : '[system note] Long commands share code. If allowed and iterating, use CodeMode Bash save_as for non-sensitive scripts, then use_script with literal changes. Never replay side effects.';
  return language?.startsWith('zh')
    ? '[系统提示] 多次长命令有重复片段。若还要迭代且允许，复用项目脚本或在交付范围外的私有临时目录写一次参数化脚本。只传变化的参数，保留失败状态；不要重放副作用。'
    : '[system note] Long commands share code. If iterating further and permitted, reuse a project script or write a parameterized helper once in a private temp directory outside the deliverable. Pass only changes, preserve exit status and never replay side effects.';
}

export {
  buildReflectionPrompt,
  REFLECTION_TEMPLATE_EN,
  REFLECTION_TEMPLATE_ZH,
} from './reflection-prompt.js';
export { runT1Reflection } from './t1-reflector.js';
export { runT2Reflection } from './t2-reflector.js';
export { buildFallbackStub } from './fallback-stub.js';

/**
 * Collapse messages[startIdx..endIdx] (inclusive) into a single
 * `{ role: 'user', content }` reflection message. Returns an explicit
 * replacement record; does not mutate the input.
 *
 * The original assistant+tool sequence (the action arc) is replaced by ONE
 * synthetic user message carrying the reflection summary. User messages
 * inside the range are preserved before the summary, including appended
 * prompts, async completion notifications and duplicate-call reminders.
 *
 * Why role='user' (not 'assistant'):
 *   The Anthropic Messages API requires the messages array to end with a
 *   user message before the next assistant turn. If we collapsed into an
 *   assistant message and the reflection happened to land at the tail
 *   (e.g. immediately before #applyPendingT2Reflections fires its next
 *   query), the API rejects the request with "model does not support
 *   assistant message prefill".
 *
 *   Following Claude Code's compact pattern, we wrap the reflection as a
 *   synthetic user message — the model treats it as a context-recovery
 *   directive and continues from there. The opening line ("The previous N
 *   tool calls have been folded ...") plus the closing "Continue from
 *   here." make it unambiguous that this is not a fresh user prompt.
 *
 * @param {Array} messages
 * @param {number} startIdx
 * @param {number} endIdx
 * @param {string} reflectionContent
 * @returns {{messages: Array, reflection: object|null, foldedMessages: Array}}
 */
export function collapseRangeToReflection(messages, startIdx, endIdx, reflectionContent) {
  if (!Array.isArray(messages) || !Number.isInteger(startIdx) || !Number.isInteger(endIdx)
      || startIdx < 0 || endIdx < startIdx || endIdx >= messages.length) {
    return { messages, reflection: null, foldedMessages: [] };
  }
  const before = messages.slice(0, startIdx);
  const collapsed = messages.slice(startIdx, endIdx + 1);
  const after = messages.slice(endIdx + 1);

  // Count tool_use occurrences inside the collapsed range so the wrapper
  // text can name how many calls were folded. Falls back to "previous"
  // wording when no tool calls are detected.
  let toolCount = 0;
  for (const m of collapsed) {
    if (m && m.role === 'assistant' && Array.isArray(m.toolCalls)) {
      toolCount += m.toolCalls.length;
    }
  }

  // Preserve any user messages that happened to appear inside the range
  // (not expected per V7 spec, but defensive). Everything else (assistant +
  // tool) is replaced by ONE synthetic user reflection message.
  const preservedUsers = collapsed.filter(m => m && m.role === 'user');
  const header = toolCount > 0
    ? `The previous ${toolCount} tool call${toolCount === 1 ? '' : 's'} have been folded for context efficiency.`
    : 'The previous tool calls have been folded for context efficiency.';
  const wrappedContent =
    `${header}\n\nSummary:\n${reflectionContent}\n\nContinue from here.`;
  const reflectionMsg = {
    role: 'user',
    content: wrappedContent,
    _reflection: true,
  };
  return {
    messages: [...before, ...preservedUsers, reflectionMsg, ...after],
    reflection: reflectionMsg,
    // Only replaced rows may be tombstoned. Preserved users include real
    // appended prompts and internal completion/reminder messages.
    foldedMessages: collapsed.filter(m => m && m.role !== 'user'),
  };
}

/**
 * Build the (toolName, argsHash) → 3rd-time reminder text used by the
 * duplicate-call detector.
 *
 * @param {{ toolName: string, count: number, lastResultBrief: string }} p
 * @returns {string}
 */
export function buildDuplicateReminder({ toolName, count, lastResultBrief }) {
  return `[system note] You have called ${toolName} with the same arguments ${count} times. `
    + `Previous result: ${(lastResultBrief || '').trim()}. `
    + `Consider whether re-running this tool is necessary or if you should try a different approach.`;
}

function toolOutputForReflection(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content) && content.every(part => part && ['text', 'image', 'document'].includes(part.type))) {
    // Reflection consumes text, not a base64 dump of visual context. The image
    // has already been delivered to the primary model in the paired result.
    return content.map(part => part.type === 'text' ? part.text : `[${part.type} content omitted from reflection]`).join('\n');
  }
  return JSON.stringify(content);
}

/**
 * Convert assistant.toolCalls + matching tool results into the
 * { name, input, output, isError } pairs the reflector prompt expects.
 *
 * Walks `messages[startIdx..endIdx]` and pairs each tool_use with its
 * tool_result by toolCallId. Unpaired tool_use entries are dropped.
 *
 * @param {Array} messages
 * @param {number} startIdx
 * @param {number} endIdx
 * @returns {{ pairs: Array, assistantText: string }}
 */
export function extractToolPairsFromRange(messages, startIdx, endIdx) {
  const pairs = [];
  const byId = new Map();
  let assistantText = '';
  const lo = Math.max(0, startIdx);
  const hi = Math.min(messages.length - 1, endIdx);
  for (let i = lo; i <= hi; i += 1) {
    const m = messages[i];
    if (!m) continue;
    if (m.role === 'assistant') {
      if (typeof m.content === 'string' && m.content) {
        assistantText += (assistantText ? '\n' : '') + m.content;
      }
      const calls = Array.isArray(m.toolCalls) ? m.toolCalls : [];
      for (const tc of calls) {
        const ent = { name: tc.name, input: tc.input, output: '', isError: false, _id: tc.id };
        pairs.push(ent);
        if (tc.id) byId.set(tc.id, ent);
      }
    } else if (m.role === 'tool') {
      const ent = m.toolCallId ? byId.get(m.toolCallId) : null;
      if (ent) {
        ent.output = toolOutputForReflection(m.content);
        ent.isError = !!m.isError;
      } else {
        // Orphan tool result — still include for completeness.
        pairs.push({
          name: '(orphan)',
          input: {},
          output: toolOutputForReflection(m.content),
          isError: !!m.isError,
        });
      }
    }
  }
  // Strip internal _id field before returning.
  return {
    pairs: pairs.map(({ name, input, output, isError }) => ({ name, input, output, isError })),
    assistantText,
  };
}
