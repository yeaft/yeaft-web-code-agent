/**
 * engine.js — Yeaft query loop
 *
 * The engine is the core orchestrator:
 *   1. Before first turn: recall memories → inject into system prompt
 *   2. Build messages array from persisted history and the current prompt
 *   3. Call adapter.stream()
 *   4. Collect text + tool_calls from stream events
 *   5. If tool_calls → execute tools → append results → goto 3
 *   6. Persist each completed message at its durability boundary
 *   7. If max_tokens → auto-continue (up to maxContinueTurns)
 *   8. On LLMContextError → shrink the request copy and retry without replaying tools
 *   9. On retryable error with fallbackModel → switch model → retry
 *
 * Pattern derived from Claude Code's query loop (src/query.ts).
 *
 * Reference: yeaft-yeaft-implementation-plan.md §3.1, §4 (Phase 2)
 */

import { randomUUID } from 'crypto';
import { QueryProgress, progressReminder } from './query-progress.js';
import { TurnSubAgentUsage } from './llm/turn-sub-agent-usage.js';
import { createWebResearchState } from './web-research.js';
import { promises as fsp } from 'fs';
import { join, resolve as resolvePath } from 'path';
import { buildSystemPrompt, buildWorkerPrompt, chatReplyGuidance } from './prompts.js';
import { getRuntimePlatformInfo } from './runtime-platform.js';
import { LLMAbortError, LLMAuthError, LLMContextError, LLMHeadersTimeoutError, LLMInvalidRequestError, LLMPolicyError, LLMRateLimitError, LLMRequestTooLargeError, LLMServerError, LLMStreamIdleTimeoutError, LLMToolInputError, isContentFilterStopDetails } from './llm/adapter.js';
import { runMemoryPreflow, buildRelevantScopes, memoryScopeLabel } from './sessions/pre-flow.js';
import {
  readProjectDoc,
  pickProjectDocFile,
  selectProjectDocContext,
  shellProjectDocPreload,
  projectDocPathHintsFromToolCall,
  projectDocToolCallNeedsWriteReview,
  projectDocWriteScopesNeedingReload,
  DEFAULT_PROJECT_DOC_MAX_BYTES,
} from './sessions/project-doc.js';
import { archiveToolResults } from './archive/tool-results.js';
import {
  trimSnapshotForBudget,
  estimateMessageTokens,
  estimateMessagesTokens as estimateHistoryMessagesTokens,
  buildHistoryBuckets,
  fitProviderRequestToContext,
  compactPendingToolResults,
} from './history-window.js';
import { recallConversationTurns } from './conversation/history-index.js';
import { parseSeqFromId } from './conversation/persist.js';
import { readSessionTurnDeletions, sessionDeletionGeneration, sessionDeletionProjection } from './conversation/turn-deletion-journal.js';
import { findExistingSessionYeaftDir } from './sessions/session-crud.js';
import { referencePersistedAttachmentHistory } from './attachments.js';
import { capRequestImages, inlineMediaBytes, omitHistoricalImages, trimWireMedia, wireToolImageEvidence } from './wire-media.js';
import { fitAnthropicImages, LLMImageLimitError } from './llm/anthropic-images.js';
import { makeImagePreview } from './image-preview.js';
import { activeToolImageBudget, createActiveToolImageProjector, MAX_REQUEST_IMAGES, ToolImagePrefixBudgetError } from './active-tool-images.js';
import { isVpForeign, readContent as readScopeContent } from './memory/store.js';
import { ActiveMemorySet } from './memory/ams.js';
import { cleanMemoryPromptText } from './memory/prompt-cleanup.js';
import { isVpSeedBackfillStub } from './memory/seed-backfill.js';
import { perfNowMs, recordAgentPerfTrace } from './perf-trace.js';
// Default thread marker for legacy / non-group flows. Group VP runtime may
// pass a real threadId per (sessionId, vpId, threadId) engine instance.
const MAIN_THREAD_ID = 'main';

import { pickEffort, parseEffortPrefix, snapshotEffortDecision, stepDownRetryEffort, highestEffortAtOrBelow } from './effort.js';
import { normalizeProtocolName } from './llm/router.js';
import { ResponsesSession } from './llm/responses-session.js';
import { bindProviderState, ProviderStateError, ProviderContextBudgetError } from './llm/provider-state.js';
import {
  POST_COMPACT_CONTEXT_RATIO,
  generatePostCompact,
  loadPostCompact,
  postCompactPath,
  removePostCompactIfSource,
  savePostCompact,
} from './post-compact.js';
import { streamContextRollover, contextRolloverLocalHandoff, contextRolloverReport, contextRolloverSeed } from './context-rollover.js';
import { getModelEffortOptions, getModelInfo, normalizeEffort, parseModelRef, resolveContextWindow, resolveMaxOutputTokens } from './models.js';
import { attachRouterPlan, extractPriorPlan, stripMetaForWire } from './router/continuity.js';
import { resolveThinking } from './router/thinking.js';
import { findEffortModelEntry, normalizeRoutedEffort } from './sessions/session-config.js';
import { approxTokens, computeBudget } from './memory/budget.js';
import { sessionPeerHistoryText, SESSION_PEER_TRIGGER } from './sessions/session-collaboration.js';
import { COLLAB_TOOL_POLICY, ToolExecutionTimeoutError, isToolErrorOutput, toolErrorEffect, toolValidationError, localizeVisibleText, normalizeToolOutput, truncateToolResultIfNeeded } from './tools/registry.js';
import { isChildToolDispatchDenied } from './sub-agent/execution-control.js';
import { isTerminalTaskStatus, TASK_RESULT_DELIVERY } from './tasks/store.js';
import {
  BACKGROUND_TASK_TOOL_NAMES,
  CONDITIONAL_BUILTIN_TOOL_NAMES,
  CONVERSATION_STICKY_TOOL_NAMES,
  SUB_AGENT_MANAGEMENT_TOOL_NAMES,
  resolveActiveToolNames,
} from './tools/activation.js';
import { fileEditMutationInput } from './tools/file-edit.js';
import { discoverToolCapabilities, discoveryHint } from './tools/discover-tools.js';
import { agentBelongsToScope, getAgentRegistry } from './tools/agent.js';
import { formatSubAgentModelCatalogNotice } from './sub-agent/selection.js';
import { createPluginSkillManager } from './plugins.js';
import { extractDisplayImages, stripDisplayImageData, viewImageBatchLabel } from './image-assets.js';
import { acknowledgePendingNotifications, formatNotificationsForPrompt, peekPendingNotifications } from './sub-agent/notifications.js';
import {
  DUP_TOOL_THRESHOLD,
  ExecLog,
  buildEntry as buildExecLogEntry,
  argsHashOf,
  buildDuplicateReminder,
  scriptReuseHint,
} from './tool-folding/index.js';

/**
 * task-324 — Turn cap removed.
 *
 * Previously MAX_TURNS=25 broke the query loop out of long tool-driven
 * conversations (user report: Yeaft loop errored at the cap). The engine
 * now runs until the LLM itself returns stopReason='end_turn' or a
 * non-retryable error surfaces. Real runaway loops are still bounded by:
 *   • provider rate limits / context recovery exhaustion
 *   • user-initiated abort (AbortController / cancel)
 *   • MAX_CONTINUE_TURNS for the max_tokens auto-continue path
 */

/** Maximum auto-continue turns when stopReason is 'max_tokens'. */
const MAX_CONTINUE_TURNS = 3;
/** Maximum consecutive auto-continue turns when max_tokens produced no visible output or tool calls. */
const MAX_EMPTY_MAX_TOKENS_CONTINUES = 2;
/** Provider-side work may pause without yielding a completed assistant turn. */
const MAX_PAUSE_CONTINUE_TURNS = 3;
const PROVIDER_STOP_REASONS = new Set([
  'end_turn', 'tool_use', 'max_tokens', 'stop_sequence', 'refusal',
  'pause_turn', 'model_context_window_exceeded', 'unknown',
]);
const COMPLETED_STOP_REASONS = new Set(['end_turn', 'stop_sequence']);
// Hold a split provider image delimiter until real text arrives. Prose that
// quotes the delimiter is not rewritten.
const IMAGE_DELIMITER = '<end_of_image>';
function hasPotentiallyVisibleText(text, streaming = false) {
  const remainder = text.replaceAll(IMAGE_DELIMITER, '').trim();
  return Boolean(remainder && (!streaming || !IMAGE_DELIMITER.startsWith(remainder)));
}
const FAILED_PROVIDER_STOPS = new Set(['refusal', 'model_context_window_exceeded', 'unknown']);
// Sent once with the retry of an unusable response (empty, filtered, refused or
// a malformed tool batch), as gemini-cli does for empty Gemini output. It is
// model-only control text, not a user request, and it is appended after the
// history so prompt caches and signed prefixes stay intact.
const UNUSABLE_RESPONSE_RETRY_PROMPT = 'Your previous response ended without usable output and was discarded. '
  + 'Continue the task from the current state: give the answer, or call the next tool with complete, valid arguments. '
  + 'Do not repeat tool calls whose results are already present.';
// Sent when stopReason === 'max_tokens' with zero visible text and zero tool
// calls (e.g. a reasoning model spent its entire output budget in thinking).
// Appended after the assistant row so prompt caches and signed prefixes stay intact.
const MAX_TOKENS_EMPTY_OUTPUT_CONTINUE_PROMPT = '[system note] Your previous response reached the max_output_tokens limit during internal reasoning before producing any visible answer or tool call. '
  + 'Keep your reasoning brief and act now: either invoke the next concrete tool call or provide your final answer directly. '
  + 'Do not repeat prior analysis or re-read files already present in the conversation.';

const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`;

/** A provider-native stop label (e.g. Gemini OTHER) that is safe to show; never free text. */
function providerReasonLabel(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(value) ? value : null;
}

/**
 * Explain a failed provider stop from runtime evidence. Only the failed response
 * is withheld; tool results from earlier loops of the query stay in history.
 * @param {{ stopReason: string, stopDetails?: object|null, providerReason?: string|null, retries?: number, withheldToolCalls: number, earlierToolRuns: number }} input
 */
function failedProviderStopMessage({ stopReason, stopDetails, providerReason = null, retries = 0, withheldToolCalls, earlierToolRuns }) {
  const filter = isContentFilterStopDetails(stopDetails) ? stopDetails : null;
  const withheldCount = filter ? filter.withheldToolCalls : withheldToolCalls;
  const names = filter?.withheldTools?.length ? ` (${filter.withheldTools.join(', ')})` : '';
  // Retries in one streak may fail for different reasons; count, don't attribute.
  const retried = retries > 0 ? ` The request was retried ${plural(retries, 'time', 'times')} without success.` : '';
  const withheld = withheldCount > 0
    ? ` ${plural(withheldCount, 'tool call', 'tool calls')} in this response${names} ${withheldCount === 1 ? 'was' : 'were'} not run.`
    : '';
  const earlier = earlierToolRuns > 0
    ? ` ${plural(earlierToolRuns, 'earlier tool call', 'earlier tool calls')} in this turn already ran; ${earlierToolRuns === 1 ? 'its result is' : 'their results are'} kept.`
    : '';
  if (filter?.blocked === 'prompt') {
    return `The provider's content filter blocked this request (${filter.reason}).${retried}${withheld}${earlier} Adjust the request before retrying.`;
  }
  if (filter) {
    return `The provider's content filter stopped this response (${filter.reason}).${retried}${withheld}${earlier} Send a follow-up to continue, or adjust the request.`;
  }
  if (stopReason === 'refusal') return `The model refused this request.${retried}${withheld}${earlier} Revise the request before retrying.`;
  if (stopReason === 'model_context_window_exceeded') {
    return `The model reached its context window.${retried}${withheld}${earlier} Start a new turn with a smaller context.`;
  }
  const label = providerReason && providerReason !== 'unknown' ? ` (${providerReason})` : '';
  return `The provider ended the response without usable output${label}; completion was not confirmed.${retried}${withheld}${earlier} Send a follow-up to continue.`;
}

/**
 * The provider answered, but the response cannot be used: a failed stop such as
 * a refusal, a content filter or an unknown/missing reason. Nothing from it ran
 * or was kept, so the query retries it like a transient failure.
 */
class LLMFailedResponseError extends LLMServerError {
  /** @param {Parameters<typeof failedProviderStopMessage>[0] & { replayUnsafe?: boolean }} stop */
  constructor({ replayUnsafe = false, ...input }) {
    // Keep only the adapter-built filter shape: a proxy can forward arbitrary
    // native stop details, and this error travels to UI and Work Center.
    const stop = { ...input, stopDetails: isContentFilterStopDetails(input.stopDetails) ? input.stopDetails : null };
    super(failedProviderStopMessage(stop), 0);
    this.name = 'LLMFailedResponseError';
    this.code = stop.stopReason;
    this.stop = stop;
    if (replayUnsafe) this.replayUnsafe = true;
  }

  /** Short notice for the retry banner; the full message is for the final error. */
  get retryNotice() {
    const reason = this.stop.stopDetails?.reason || this.stop.providerReason || this.stop.stopReason;
    return `The model response ended abnormally (${reason}) and was discarded; retrying.`;
  }

  /** Restate the final error with the number of retries actually made. */
  withRetries(retries) {
    this.message = failedProviderStopMessage({ ...this.stop, retries });
    return this;
  }
}

/**
 * Every failure of the provider exchange may be retried, known or unknown, as
 * long as replay cannot repeat work: adapters flag responses in which the
 * provider itself ran tools, and the caller excludes published tool calls.
 * Request-shape rejections would repeat identically and keep their dedicated
 * recovery; a temporary 403 keeps its slower schedule; local failures (budgets,
 * state invariants, compaction) are not provider failures.
 */
function isReplayableProviderFailure(err) {
  if (!err || typeof err !== 'object' || err.replayUnsafe === true) return false;
  if (err instanceof LLMContextError || err instanceof LLMRequestTooLargeError || err instanceof LLMImageLimitError
    || err instanceof LLMInvalidRequestError
    || err instanceof ProviderStateError || (err instanceof LLMAuthError && err.temporary === true)) return false;
  return err instanceof LLMRateLimitError || err instanceof LLMServerError || err.providerFailure === true;
}

/**
 * Tag errors raised while iterating a provider stream (HTTP, transport,
 * protocol) so the retry policy can tell them from local engine failures.
 * Engine callbacks invoked by the adapter mark their own errors first.
 */
async function* markProviderFailures(stream) {
  try {
    yield* stream;
  } catch (error) {
    if (error && typeof error === 'object' && error.providerFailure === undefined) error.providerFailure = true;
    throw error;
  }
}

/**
 * Provider metadata is public protocol bookkeeping, never a second channel for
 * private reasoning/state. Keep only the documented metadata envelope and strip
 * reasoning-bearing fields even when nested in provider extensions.
 */
function safeProviderMetadata(metadata) {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  const privateKey = /^(?:thinking|reasoning|redacted_thinking|signature|encrypted_content|providerState|apiKey|authorization|accessToken)$/i;
  const seen = new WeakSet();
  const clean = value => {
    if (value == null || typeof value === 'string' || typeof value === 'boolean') return value;
    if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
    if (typeof value !== 'object' || seen.has(value)) return undefined;
    if (['thinking', 'redacted_thinking', 'reasoning'].includes(value.type)) return undefined;
    seen.add(value);
    const result = Array.isArray(value)
      ? value.map(clean).filter(item => item !== undefined)
      : Object.fromEntries(Object.entries(value)
        .filter(([key]) => !privateKey.test(key))
        .map(([key, item]) => [key, clean(item)])
        .filter(([, item]) => item !== undefined));
    seen.delete(value);
    return result;
  };
  const result = {};
  for (const key of ['protocol', 'responseId', 'model', 'stopReason', 'providerStopReason', 'stopDetails', 'stopSequence', 'inputTransformations', 'container', 'contentBlocks']) {
    if (!Object.prototype.hasOwnProperty.call(metadata, key)) continue;
    const value = clean(metadata[key]);
    if (['protocol', 'responseId', 'model', 'stopReason', 'providerStopReason', 'stopSequence'].includes(key)
      && value !== null && typeof value !== 'string') continue;
    if (value !== undefined) result[key] = value;
  }
  return Object.keys(result).length > 0 ? result : null;
}

function mergeProviderMetadata(previous, incoming) {
  const safe = safeProviderMetadata(incoming);
  if (!safe) return previous;
  if (Array.isArray(previous?.inputTransformations) && Array.isArray(safe.inputTransformations)) {
    const transformations = new Map([...previous.inputTransformations, ...safe.inputTransformations]
      .map(value => [JSON.stringify(value), value]));
    safe.inputTransformations = [...transformations.values()];
  } else if (previous?.inputTransformations && safe.inputTransformations
    && !Array.isArray(previous.inputTransformations) && !Array.isArray(safe.inputTransformations)
    && typeof previous.inputTransformations === 'object' && typeof safe.inputTransformations === 'object') {
    safe.inputTransformations = { ...previous.inputTransformations, ...safe.inputTransformations };
  }
  return { ...previous, ...safe };
}

/**
 * Keep one provider tool batch from opening an unbounded number of filesystem,
 * network, or subprocess reads. Only tools whose metadata explicitly declares
 * both read-only and concurrency-safe execution enter this lane.
 */
// Safe shared tools run together within the finite provider batch. Unsafe tools
// form exclusive barriers; resource-specific limits belong to the owning tool.

/** Maximum silence while a visible turn waits for a result-producing task. */
const DEFAULT_ASYNC_TASK_WAIT_TIMEOUT_MS = 120_000;

const DEFAULT_MEMORY_RECALL_LIMIT = 8;
const MAX_PROMPT_MEMORY_ITEMS = 8;
const MAX_RELATED_SESSION_MEMORY_ITEMS = 2;
const MAX_MEMORY_ITEM_TOKENS = 1600;

function toolDefinitionFor(engine, name) {
  return engine.getToolDefinition(name);
}

function isReadOnlyTool(engine, name, input) {
  try {
    return toolDefinitionFor(engine, name)?.isReadOnly?.(input) === true;
  } catch {
    return false;
  }
}

function retryMutationKey(engine, name, input, cwd, hash) {
  name = toolDefinitionFor(engine, name)?.name || name;
  if (name === 'Bash' && input && typeof input === 'object') {
    // Switching between direct/expanded Bash or changing delivery options
    // must not re-run the same command during recovery. Keep normal calls distinct.
    const dir = typeof input.cwd === 'string' ? input.cwd : '.';
    hash = argsHashOf({ command: input.command, cwd: resolvePath(cwd, dir) });
  }
  return `${name}:${hash ?? argsHashOf(input)}`;
}

// A Web rescue is a fresh query, not a retry checkpoint. Only carry a
// negative guard for its own completed shell, never command text or authority.
function rescuedShellGuard(engine, manager, envelope, sessionId, vpId, workDir) {
  const meta = envelope?.msg?.meta;
  if (meta?.injectedBy !== 'task_result' || meta.taskKind !== 'shell') return null;
  const source = envelope._taskResultSource;
  const cwd = resolvePath((typeof workDir === 'string' && workDir.trim()) || process.cwd());
  if (sessionId && vpId && source?.turnId && source.workDir === cwd && meta.taskId && meta.taskId === envelope.taskId) {
    let task;
    try { task = manager?.getTask(sessionId, meta.taskId, vpId); } catch { return { unavailable: true }; }
    if (task?.kind === 'shell' && task.id === meta.taskId && task.sessionId === sessionId && task.ownerVpId === vpId
        && task.source?.turnId === source.turnId && task.source.workDir === cwd && isTerminalTaskStatus(task.status)
        && task.resultDelivery === TASK_RESULT_DELIVERY.MODEL_REENTRY && typeof task.runtime?.command === 'string'
        && typeof task.runtime.cwd === 'string') {
      return { key: retryMutationKey(engine, 'Bash', task.runtime, cwd) };
    }
  }
  return { unavailable: true };
}

async function executeWithCliTaskJournal(journal, key, execute) {
  try {
    const output = await execute();
    // A failure is replayable only if the tool explicitly guarantees that
    // nothing happened. A partial patch or nonzero shell exit can have written.
    if (toolErrorEffect(output) !== 'none') journal.keys.add(key);
    return output;
  } catch (error) {
    if (!isChildToolDispatchDenied(error)) journal.keys.add(key);
    throw error;
  }
}

function isConcurrencySafeTool(engine, name, input) {
  try {
    const tool = toolDefinitionFor(engine, name);
    return tool?.isReadOnly?.(input) === true
      && tool?.isConcurrencySafe?.(input) === true;
  } catch {
    return false;
  }
}

function isCacheableTool(engine, name, input) {
  try {
    const tool = toolDefinitionFor(engine, name);
    if (!tool || !isReadOnlyTool(engine, name, input)) return false;
    return typeof tool.cacheWithinQuery === 'function'
      ? tool.cacheWithinQuery(input) === true
      : tool.cacheWithinQuery === true;
  } catch {
    return false;
  }
}

function mayMutateWorkspaceAfterReturn(engine, name, input) {
  try {
    const value = toolDefinitionFor(engine, name)?.mayMutateWorkspaceAfterReturn;
    return typeof value === 'function' ? value(input) === true : value === true;
  } catch {
    return true;
  }
}

// ─── LLM retry policy defaults ──────────────────────────────────
// Hard-coded floor / ceiling for retry behaviour. The engine reads the
// effective policy from `config.llmRetry` so users can dial these via
// ~/.yeaft/config.json without touching code; the constants here are the
// fallback when the config is missing or partial.
//   • maxRetries:     how many times we re-issue the same turn on a
//                     retryable failure before giving up / falling back
//   • baseDelayMs:    starting backoff for transient (5xx / network) errors
//   • maxDelayMs:     ceiling we never exceed regardless of backoff growth
//   • jitterRatio:    ± random fraction of the delay (0.25 = ±25 %)
// Retryable provider failures with a Retry-After hint prefer it over backoff.
const RETRY_DEFAULTS = Object.freeze({
  maxRetries: 3,
  baseDelayMs: 1_000,
  maxDelayMs: 30_000,
  jitterRatio: 0.25,
  maxRequestRetryTimeMs: 180_000,
  forbiddenRetryDelaysMs: [30_000, 120_000],
});

const RETRY_CONTINUATION_PROMPT =
  'Continue from the exact point where the previous response stopped. Do not repeat text already produced.';
// Share of the model window an active signed/rolled context may fill before
// the next request rolls over into a fresh segment.
const LEGACY_CONTEXT_ROLLOVER_INPUT_RATIO = 0.85;
const SESSION_COMPACTION_INPUT_RATIO = 0.8;
const MAX_REQUEST_BODY_RECOVERY_ATTEMPTS = 3;
// A mechanical handoff is uncompressed, so it gets more room than a summary,
// but stays far below the half-window a rollover seed may occupy.
const LOCAL_HANDOFF_MIN_BYTES = 4 * 1024;
const LOCAL_HANDOFF_MAX_BYTES = 64 * 1024;
const POLICY_RECOVERY_PROMPT =
  'Continue this authorized code review, but describe security findings abstractly. Do not repeat credential-like or exploit payloads, secrets, tokens, or step-by-step misuse instructions. Preserve the technical conclusion, evidence location, severity, and remediation.';

// Accept legacy namespaced commands and Claude Code-style bare skill commands.
// Project-tier skills are shown as /<skill-name>; /yeaft-skills:<name> and
// /skill:<name> stay supported for globals, older clients, and typed history.
const PREFIXED_SKILL_COMMAND_RE = /^\/(?:skill|yeaft-skills):([^\s]+)(\s+|$)/;
const BARE_SKILL_COMMAND_RE = /^\/([A-Za-z0-9][A-Za-z0-9_.-]*)(\s+|$)/;

function skillManagerHasSkill(skillManager, name) {
  if (!skillManager || !name) return false;
  if (typeof skillManager.has === 'function') return !!skillManager.has(name);
  return false;
}

function parseExplicitSkillCommand(prompt, skillManager) {
  if (typeof prompt !== 'string') {
    return { skillName: null, cleanedPrompt: prompt };
  }
  const prefixed = prompt.match(PREFIXED_SKILL_COMMAND_RE);
  if (prefixed) {
    return {
      skillName: prefixed[1],
      cleanedPrompt: prompt.slice(prefixed[0].length),
    };
  }

  const bare = prompt.match(BARE_SKILL_COMMAND_RE);
  if (bare && skillManagerHasSkill(skillManager, bare[1])) {
    return {
      skillName: bare[1],
      cleanedPrompt: prompt.slice(bare[0].length),
    };
  }
  return { skillName: null, cleanedPrompt: prompt };
}

function stripLeadingSkillCommandFromPromptParts(promptParts, skillManager) {
  if (!Array.isArray(promptParts) || promptParts.length === 0) return promptParts;
  let stripped = false;
  return promptParts.map(part => {
    if (stripped || !part || part.type !== 'text' || typeof part.text !== 'string') {
      return part;
    }
    const parsed = parseExplicitSkillCommand(part.text, skillManager);
    if (!parsed.skillName) return part;
    stripped = true;
    return { ...part, text: parsed.cleanedPrompt };
  });
}

function resolveSkillPromptState({ skillManager, prompt, explicitSkillName }) {
  let resolvedSkillContent = '';
  let resolvedSkills = [];
  let skillResolutionError = null;
  if (!skillManager) {
    return { resolvedSkillContent, resolvedSkills, skillResolutionError };
  }

  if (explicitSkillName) {
    resolvedSkillContent = skillManager.getPromptContent(explicitSkillName);
    const skill = skillManager.list?.().find(item => item.name === explicitSkillName)
      || (resolvedSkillContent ? { name: explicitSkillName } : null);
    if (resolvedSkillContent && skill) {
      resolvedSkills = [{ ...skill, explicit: true }];
    } else {
      skillResolutionError = `Requested skill "${explicitSkillName}" was not found.`;
      resolvedSkillContent = `## Skill command error\n\n${skillResolutionError} Continue without that skill and tell the user it is unavailable.`;
    }
  } else if (prompt && typeof skillManager.findRelevant === 'function') {
    resolvedSkills = skillManager.findRelevant(prompt).map(skill => ({
      name: skill.name,
      description: skill.description || '',
      trigger: skill.trigger || '',
      category: skill.category,
      tier: skill._tier,
      explicit: false,
    }));
    resolvedSkillContent = resolvedSkills.map(skill => skillManager.getPromptContent(skill.name)).join('\n\n');
  }

  return { resolvedSkillContent, resolvedSkills, skillResolutionError };
}

function resolveRetryPolicy(config) {
  const raw = config?.llmRetry || {};
  const num = (v, d) => (Number.isFinite(v) && v >= 0 ? v : d);
  const forbiddenRetryDelaysMs = Array.isArray(raw.forbiddenRetryDelaysMs)
    ? raw.forbiddenRetryDelaysMs
      .filter(v => Number.isFinite(v) && v >= 0)
      .slice(0, 3)
      .map(v => Math.min(600_000, Math.floor(v)))
    : RETRY_DEFAULTS.forbiddenRetryDelaysMs;
  return {
    maxRetries: Math.max(0, Math.floor(num(raw.maxRetries, RETRY_DEFAULTS.maxRetries))),
    baseDelayMs: Math.max(0, Math.floor(num(raw.baseDelayMs, RETRY_DEFAULTS.baseDelayMs))),
    maxDelayMs: Math.max(0, Math.floor(num(raw.maxDelayMs, RETRY_DEFAULTS.maxDelayMs))),
    jitterRatio: Math.min(1, Math.max(0, num(raw.jitterRatio, RETRY_DEFAULTS.jitterRatio))),
    maxRequestRetryTimeMs: Math.min(600_000, Math.floor(num(raw.maxRequestRetryTimeMs, RETRY_DEFAULTS.maxRequestRetryTimeMs))),
    forbiddenRetryDelaysMs,
  };
}

/**
 * Compute the next backoff delay (ms) for a transient error.
 * Exponential growth (base * 2^attempt) capped at maxDelayMs, with optional
 * +/- jitter to avoid synchronized retry stampedes.
 *
 * @param {{ baseDelayMs: number, maxDelayMs: number, jitterRatio: number }} policy
 * @param {number} attempt - 0-indexed retry attempt (0 = first retry)
 * @returns {number} milliseconds to sleep
 */
export function computeBackoffDelay(policy, attempt) {
  const safeAttempt = Math.max(0, Math.floor(attempt));
  const grown = policy.baseDelayMs * Math.pow(2, safeAttempt);
  const capped = Math.min(policy.maxDelayMs, grown);
  if (policy.jitterRatio <= 0) return capped;
  const jitter = capped * policy.jitterRatio;
  const offset = (Math.random() * 2 - 1) * jitter; // [-jitter, +jitter]
  return Math.max(0, Math.round(capped + offset));
}

/**
 * Wait before re-issuing a provider request after a retryable failure. Prefer
 * a provider's Retry-After within the configured cap, otherwise back off. Shared
 * by the main request loop and context-rollover summary steps.
 *
 * @param {ReturnType<typeof resolveRetryPolicy>} policy
 * @param {Error} err - LLMRateLimitError or LLMServerError
 * @param {number} attempt - 1-based retry number
 * @returns {{ delayMs: number, reason: 'rate_limit_retry_after'|'rate_limit_backoff'|'transient_retry_after'|'transient_backoff'|'stream_idle_timeout' }}
 */
function retryDelay(policy, err, attempt) {
  const limited = err instanceof LLMRateLimitError;
  if (Number.isFinite(err.retryAfterMs) && err.retryAfterMs > 0) {
    return { delayMs: Math.min(policy.maxDelayMs, err.retryAfterMs), reason: limited ? 'rate_limit_retry_after' : 'transient_retry_after' };
  }
  if (limited) return { delayMs: computeBackoffDelay(policy, attempt), reason: 'rate_limit_backoff' };
  return {
    delayMs: computeBackoffDelay(policy, attempt - 1),
    reason: err instanceof LLMHeadersTimeoutError ? err.reasonCode
      : err instanceof LLMStreamIdleTimeoutError ? 'stream_idle_timeout' : 'transient_backoff',
  };
}

/**
 * Promise-based sleep that resolves early if the caller's AbortSignal fires.
 * Returns true when the sleep completed normally, false when aborted.
 *
 * @param {number} ms
 * @param {AbortSignal | undefined} signal
 * @returns {Promise<boolean>}
 */
function sleepWithAbort(ms, signal) {
  if (ms <= 0) return Promise.resolve(true);
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve(false);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * task-331 — Map a conversationMessages entry into the snapshot shape used
 * by `debug_turn.messages`. Preserves the function-calling metadata that
 * the Debug panel needs to render:
 *   - `toolCalls` on assistant turns (the LLM's function_call requests)
 *   - `toolCallId` + `isError` on tool turns (the paired tool_result)
 *
 * Content is kept intact for the live protocol. Raw provider exchanges belong
 * to the loop-level file-backed trace, never to its message snapshots: copying
 * historical rawRequest values here multiplies retained request bodies on every
 * tool loop. Do not even traverse diagnostic fields on incoming messages.
 *
 * Pure function — no side effects on the input message.
 *
 * @param {{ role: string, content?: any, toolCalls?: Array, toolCallId?: string, isError?: boolean }} m
 * @returns {{ role: string, content: any, toolCalls?: Array, toolCallId?: string, isError?: boolean }}
 */
export function mapDebugMessage(m) {
  const out = { role: m.role };
  out.content = m.content;
  if (Array.isArray(m.toolCalls) && m.toolCalls.length > 0) {
    out.toolCalls = m.toolCalls.map(tc => ({
      id: tc.id,
      name: tc.name,
      input: tc.input,
    }));
  }
  if (m.toolCallId) out.toolCallId = m.toolCallId;
  if (m.isError != null) out.isError = m.isError;
  const metadata = safeProviderMetadata(m.providerMetadata);
  if (metadata) out.providerMetadata = metadata;
  return out;
}

/**
 * task-704b — estimate the total token cost of a system prompt + a
 * messages array. Used by the pre-flight guard before adapter.stream()
 * to decide whether to run an emergency archive sweep.
 *
 * Why estimate, not exact: a real tokenizer (tiktoken, claude-tokenizer)
 * adds a heavy dep + per-turn cost for what is fundamentally a guard
 * rail. `approxTokens` (char/4 with CJK weighting) is the same
 * estimator the AMS budget code uses; it is monotonic in payload size
 * and that is the only property the guard rail needs. False positives
 * cost an unnecessary archive sweep (cheap); false negatives let a
 * runaway request through (expensive — that is exactly the bug we are
 * fixing).
 *
 * Multi-modal messages: `content` may be an array of content parts
 * (Anthropic / OpenAI Responses shape). Text parts use approxTokens;
 * image parts get a fixed 1024-token estimate — a rough average across
 * vision pricing models. Exact pricing isn't the goal; "this is roughly
 * how much of the window the message will consume" is.
 *
 * @param {string} system
 * @param {Array<{role:string, content?:any, toolCalls?:Array}>} messages
 * @returns {number}
 */
export function estimateMessagesTokens(system, messages) {
  let total = approxTokens(typeof system === 'string' ? system : '');
  if (!Array.isArray(messages)) return total;
  for (const m of messages) {
    if (!m) continue;
    const c = m.content;
    if (typeof c === 'string') {
      total += approxTokens(c);
    } else if (Array.isArray(c)) {
      for (const part of c) {
        if (!part) continue;
        if (part.type === 'text') {
          // Coerce defensively — a non-string `text` (number, Buffer,
          // object) would otherwise throw inside approxTokens and abort
          // the pre-flight estimate, defeating the guard rail.
          total += approxTokens(typeof part.text === 'string' ? part.text : '');
        } else if (part.type === 'image') {
          total += 1024;
        }
        // Other multi-modal parts (audio etc.) — skip; not produced today.
      }
    }
    if (Array.isArray(m.toolCalls)) {
      for (const tc of m.toolCalls) {
        try {
          total += approxTokens(JSON.stringify(tc.input || {}));
        } catch { /* circular — ignore */ }
        total += approxTokens(typeof tc.name === 'string' ? tc.name : '');
      }
    }
  }
  return total;
}

/**
 * Estimate the input composition of the exact provider request copy. These are
 * diagnostic estimates only; provider usage remains authoritative for billing.
 * `historyMessageCount` is the final post-fit boundary between historical rows
 * and current-turn rows.
 *
 * @param {{ systemPrompt?:string, messages?:Array<object>, historyMessageCount?:number, toolDefs?:Array<object> }} input
 * @returns {{systemPromptTokens:number, historyMessageTokens:number, toolDefinitionTokens:number, currentTurnTokens:number, totalEstimatedTokens:number}}
 */
export function estimateProviderInputBreakdown({
  systemPrompt = '',
  messages = [],
  historyMessageCount = 0,
  toolDefs = [],
} = {}) {
  const source = Array.isArray(messages) ? messages : [];
  const split = Math.max(0, Math.min(
    source.length,
    Number.isInteger(historyMessageCount) ? historyMessageCount : 0,
  ));
  const systemPromptTokens = approxTokens(typeof systemPrompt === 'string' ? systemPrompt : '');
  const historyMessageTokens = estimateHistoryMessagesTokens(source.slice(0, split));
  const currentTurnTokens = estimateHistoryMessagesTokens(source.slice(split));
  const toolDefinitionTokens = Array.isArray(toolDefs) && toolDefs.length > 0
    ? approxTokens(JSON.stringify(toolDefs))
    : 0;
  return {
    systemPromptTokens,
    historyMessageTokens,
    toolDefinitionTokens,
    currentTurnTokens,
    totalEstimatedTokens: systemPromptTokens + historyMessageTokens + toolDefinitionTokens + currentTurnTokens,
  };
}

// ─── Engine Events (superset of adapter events) ──────────────────

/**
 * @typedef {{ type: 'turn_start', turnNumber: number }} TurnStartEvent
 * @typedef {{ type: 'turn_end', turnNumber: number, stopReason: string, terminal?: boolean }} TurnEndEvent
 * @typedef {{ type: 'tool_start', id: string, name: string, input: object }} ToolStartEvent
 * @typedef {{ type: 'tool_end', id: string, name: string, output: string, isError: boolean, skipped?: boolean }} ToolEndEvent
 * @typedef {{ type: 'recall', entryCount: number, cached: boolean }} RecallEvent
 * @typedef {{ type: 'fallback', from: string, to: string, reason: string }} FallbackEvent
 * @typedef {{ type: 'llm_retry', attempt: number, maxRetries: number, delayMs: number, reason: 'rate_limit_retry_after'|'rate_limit_backoff'|'transient_retry_after'|'transient_backoff'|'stream_idle_timeout'|'unusable_response', recoveryMode: 'restart'|'continue', errorName: string, statusCode: number|null, message: string }} LlmRetryEvent
 * @typedef {{ type: 'error', error: Error, retryable: boolean, code?: string, reason?: 'stream_idle_timeout', retryExhausted?: boolean, retryAttempts?: number, maxRetries?: number }} ErrorEvent
 *
 * @typedef {import('./llm/adapter.js').StreamEvent | TurnStartEvent | TurnEndEvent | ToolStartEvent | ToolEndEvent | RecallEvent | FallbackEvent | LlmRetryEvent | ErrorEvent} EngineEvent
 */

// ─── Engine ──────────────────────────────────────────────────────

/**
 * buildResidentEntries — pure helper that builds the AMS Resident entry
 * list from per-turn query-selected canonical content.
 *
 * Encodes one non-trivial rule on top of "push if non-empty":
 *
 *   The `vp/<ownVpId>` summary is skipped when it carries the
 *   seed-backfill stub marker. The persona body is already rendered as
 *   Section 1 of the system prompt by `renderVpPersona`; surfacing the
 *   stub's `# Name / Role` line as a Resident entry would re-label the
 *   same identity in Section 6 ("Active Memory Set") with no added
 *   information — the visible follow-up to the persona-dup bug fixed in
 *   PR #722. Once Dream-v2 writes a real summary for this scope it
 *   lacks the marker and is surfaced normally.
 *
 * Other-VP entries (Session collaborators) are NOT considered here — only
 * the local VP's summary is loaded into `summaries.vp` upstream. FTS evidence
 * selects canonical topic content but is never itself rendered into the prompt.
 *
 * @param {{
 *   sessionId?: string|null,
 *   ownVpId?: string|null,
 *   summaries: { user?: string, session?: string, sessionScope?: string, vp?: string, vpScope?: string, topics?: Array<{scope:string, summary:string}>, relatedSessions?: Array<{sessionId:string, summary:string}> }
 * }} args
 * @returns {Array<{scope: string, summary: string}>}
 */
export function selectResidentTopicScopes(topicScopes, recallEntries) {
  const available = new Set(Array.isArray(topicScopes) ? topicScopes : []);
  const selected = [];
  for (const entry of recallEntries || []) {
    const scope = typeof entry?.scope === 'string' ? entry.scope : '';
    if (!/^(?:sessions|session|group)\/[^/]+\/topic\//.test(scope)) continue;
    if (!available.has(scope) || selected.includes(scope)) continue;
    selected.push(scope);
  }
  return selected;
}

export function selectCanonicalMemoryScopes(recallEntries) {
  const selected = new Set();
  for (const entry of recallEntries || []) {
    const scope = typeof entry?.scope === 'string' ? entry.scope.trim() : '';
    if (scope) selected.add(scope);
  }
  return selected;
}

export function selectRelatedSessionIds(projectSessionIds, recallEntries) {
  const candidates = new Set((Array.isArray(projectSessionIds) ? projectSessionIds : [])
    .filter(id => typeof id === 'string' && id.trim())
    .map(id => id.trim()));
  const selected = [];
  for (const entry of recallEntries || []) {
    const id = sessionIdFromMemoryScope(entry?.scope);
    if (!id || !candidates.has(id) || selected.includes(id)) continue;
    selected.push(id);
    if (selected.length >= MAX_RELATED_SESSION_MEMORY_ITEMS) break;
  }
  return selected;
}

export function buildResidentEntries(args) {
  const summaries = (args && args.summaries) || {};
  const out = [];
  const userSummary = cleanMemoryPromptText(summaries.user);
  const sessionSummary = cleanMemoryPromptText(summaries.session);
  const vpSummary = cleanMemoryPromptText(summaries.vp);
  if (userSummary) out.push({ scope: 'user', summary: userSummary });
  if (args.sessionId && sessionSummary) {
    out.push({
      scope: summaries.sessionScope || `sessions/${args.sessionId}`,
      summary: sessionSummary,
    });
  }
  if (args.sessionId && Array.isArray(summaries.topics)) {
    for (const topic of summaries.topics) {
      const summary = cleanMemoryPromptText(topic?.summary);
      if (topic?.scope && summary) out.push({ scope: topic.scope, summary });
    }
  }
  // VP per-session isolation (2026-06-09): the VP summary scope MUST be
  // session-qualified. The legacy bare `vp/<id>` scope was a structural
  // mismatch, so labelling it `vp/<id>`
  // in the Resident layer (a) collides with the ACL regex in store
  // (which only recognises `<root>/<sid>/vp/...`) and (b) makes the same
  // VP persona leak across DIFFERENT sessions whenever the AMS rehydrates
  // by id rather than by full scope path. The session-qualified form
  // makes the per-session boundary explicit and matches the on-disk
  // layout 1:1.
  if (args.sessionId && args.ownVpId && vpSummary && !isVpSeedBackfillStub(vpSummary)) {
    out.push({
      scope: summaries.vpScope || `sessions/${args.sessionId}/vp/${args.ownVpId}`,
      summary: vpSummary,
    });
  }
  // Related Session experience is useful but lower-priority than every memory
  // source owned by the active Session/VP. Append it last so the resident
  // budget can never evict current context in favour of historical prose.
  if (Array.isArray(summaries.relatedSessions)) {
    for (const related of summaries.relatedSessions) {
      const relatedSessionId = typeof related?.sessionId === 'string' ? related.sessionId.trim() : '';
      const summary = cleanMemoryPromptText(related?.summary);
      if (relatedSessionId && relatedSessionId !== args.sessionId && summary) {
        out.push({ scope: `sessions/${relatedSessionId}`, summary });
      }
    }
  }
  return out;
}

function isZhRuntimeLanguage(language) {
  return String(language || '').toLowerCase().startsWith('zh');
}

function sessionIdFromMemoryScope(scope) {
  const match = /^(?:sessions|session|group)\/([^/]+)(?:\/|$)/.exec(String(scope || ''));
  return match ? match[1] : null;
}

function resolveMemoryRecallLimit(config) {
  const raw = config?.memoryRecallLimit ?? config?.dreamMemoryRecallLimit;
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_MEMORY_RECALL_LIMIT;
  return Math.max(1, Math.floor(raw));
}

function loadedMemoryDebugEntries(snapshot) {
  const snap = snapshot || {};
  return [
    ...loadedResidentDebugEntries(snap.resident || []),
    ...loadedSegmentDebugEntries(snap.recent || [], 'recent'),
    ...loadedSegmentDebugEntries(snap.onDemand || [], 'onDemand'),
  ];
}

function loadedResidentDebugEntries(entries) {
  return (entries || []).map((entry, index) => ({
    id: `resident:${entry.scope || index}`,
    layer: 'resident',
    scope: entry.scope || null,
    label: memoryScopeLabel(entry.scope || ''),
    kind: 'summary',
    score: null,
    tags: [],
    category: entry.category || null,
    body: entry.summary || '',
  })).filter(entry => entry.body);
}

function loadedSegmentDebugEntries(segments, layer) {
  return (segments || []).map((seg, index) => ({
    id: seg.id || `${layer}:${index}`,
    layer,
    scope: seg.scope || null,
    label: memoryScopeLabel(seg.scope || ''),
    kind: seg.kind || null,
    score: typeof seg.score === 'number' ? seg.score : null,
    tags: Array.isArray(seg.tags) ? seg.tags : [],
    body: seg.body || '',
  })).filter(entry => entry.body);
}

export class Engine {
  /** @type {import('./llm/adapter.js').LLMAdapter} */
  #adapter;

  /** @type {import('./debug-trace.js').DebugTrace | import('./debug-trace.js').NullTrace} */
  #trace;

  /** @type {object} */
  #config;

  /** @type {Map<string, { name: string, description: string, parameters: object, execute: function }>} */
  #tools;

  /** @type {string} */
  #traceId;

  /** @type {import('./conversation/persist.js').ConversationStore|null} */
  #conversationStore;

  /** @type {import('./memory/index-db.js').SegmentIndex|null} — GC.1: SQLite FTS5 segment index */
  #memoryIndex;

  /** @type {import('./memory/ams-registry.js').AmsRegistry|null} — Session-keyed AMS cache */
  #amsRegistry;

  /** @type {import('./tools/registry.js').ToolRegistry|null} */
  #toolRegistry;

  /** @type {import('./tasks/manager.js').TaskManager|null} */
  #taskManager;

  /** @type {import('./skills.js').SkillManager|null} */
  #skillManager;

  /** @type {import('./skills.js').SkillManager|null} */
  #baseSkillManager;

  /** @type {import('./mcp.js').MCPManager|null} */
  #mcpManager;

  /** @type {string|null} */
  #yeaftDir;

  /** @type {Promise<Array>|null} */
  #managedCliReady;
  /** @type {string|null} — set when this engine is bound to a specific group (per-VP fan-out path). */
  #sessionId = null;
  /** @type {string|null} — set when this engine is bound to a specific VP (per-VP fan-out path). */
  #vpId = null;
  /** @type {string|null} — set when this engine is bound to a chat session (Chat Mode). */
  #chatId = null;

  /** @type {import('./stats/tool-usage.js').ToolUsageStats|null} — per-tool call/latency counters */
  #toolStats = null;

  /** @type {((agentId: string, evt: object) => void) | null} */
  #subAgentEventSink = null;

  // (removed 2026-05-13) `#currentFeatureIdAccessor` — sub-agent
  // feature-inheritance plumbing that went with the Feature system.

  /**
   * task-325a — abort state.
   *
   * The engine exposes a first-class abort surface: `engine.abort(reason)`
   * aborts the currently running `query()` loop. Internally we keep:
   *
   *   • `#currentAbortCtrl` — the per-query AbortController created (or
   *     reused from the caller's signal) when query() starts. Used to
   *     propagate abort to the LLM adapter stream and to tool execution.
   *   • `#abortReason`       — the reason string passed to abort(), surfaced
   *     on the emitted `aborted` event so the UI can render a meaningful
   *     stop banner (`user`, `timeout`, `thread_reset`, etc.).
   *
   * State machine convergence: when the signal fires, the loop catches the
   * LLMAbortError (or a synthetic abort check) and yields exactly one pair
   * of events — `{type:'aborted', reason}` followed by
   * `{type:'turn_end', stopReason:'aborted'}` — then returns without
   * running consolidation or other terminal maintenance. Any assistant text
   * already streamed is durably recorded as an incomplete response.
   *
   * @type {AbortController|null}
   */
  #currentAbortCtrl = null;

  /** Append-only tool execution diagnostics and query-local duplicate lookup. */
  #execLog = null;
  #__queryCounter = 0;

  /** @type {{ scope: string, names: Set<string> }|null} — volatile conditional schemas for the live conversation. */
  #conversationToolActivation = null;
  #responsesSession = new ResponsesSession();

  closeResponsesSession() { this.#responsesSession.close(); }

  /** Derived post-response summaries, keyed by Session/VP/thread scope. */
  #postCompactSummaries = new Map();
  #postCompactLoaded = new Map();
  #postCompactRevisions = new Map();

  /** @type {string} */
  #currentThreadId = MAIN_THREAD_ID;

  /** Wire turn id of the active query, used by late async completion rows. */
  #currentQueryTurnId = null;

  /** Durable formal-CLI root identity inherited by every row in this query. */
  #currentCausalRootId = null;
  #currentUserTurnId = null;

  /**
   * Identity-bound hook into the active query's local read-only result cache.
   * Async task terminal events can arrive while an adapter stream is already
   * producing tool calls, so they must invalidate reuse immediately rather
   * than waiting for the next queue-drain boundary.
   * @type {{ owner: AbortController, invalidate: () => void }|null}
   */
  #activeReadOnlyToolReuse = null;

  /** @type {Array<{content:string|Array, preview:string}>} */
  #pendingUserMessages = [];

  /** True after the bridge queued input in its external per-thread buffer. */
  #externalUserWakePending = false;

  /**
   * Result-producing async tasks (currently sub-agent spawns) launched DURING
   * the running query() and not yet terminated. Persistent shell tasks are
   * deliberately status-only and never enter this set. The query loop refuses
   * to finalize end_turn while this set is non-empty — instead it parks on
   * `#asyncTaskWaiters` until a terminal event or a new user append wakes it.
   * Cleared at the top of each query() and again in
   * the finally block so a stale set never leaks across turns.
   * @type {Set<string>}
   */
  #pendingAsyncTaskIds = new Set();

  /**
   * Terminal task events that arrived after their producing tool already
   * returned. Each entry becomes a synthetic user message at the next
   * adapter boundary. Format mirrors `#pendingUserMessages` so the same
   * drain path can splice both into `conversationMessages`.
   * @type {Array<{content:string|Array, preview:string, internal:boolean, taskId?:string}>}
   */
  #pendingTaskResultMessages = [];

  /**
   * Terminal async task results that should be appended to the original
   * tool_result message instead of injected as a synthetic user prompt.
   * @type {Array<{taskId:string, toolCallId:string, toolName?:string, content:string|Array, preview:string}>}
   */
  #pendingTaskResultUpdates = [];

  /**
   * Terminal task results accepted by this Engine but not yet consumed by a
   * successful adapter loop. Ownership stays with the Engine until delivery
   * is acknowledged; abort/retirement hands these payloads back to the bridge
   * for a new-turn rescue.
   * @type {Map<string, {content:string|Array, preview:string, sessionId?:string, vpId?:string, threadId?:string, taskKind?:string, taskStatus?:string}>}
   */
  #acceptedAsyncTaskResults = new Map();

  /** Task results already spliced into conversationMessages for the next request. */
  #pendingAsyncTaskConfirmIds = new Set();

  /** Persisted tool rows that may receive a same-turn background-task update. */
  #persistedToolMessages = new Map();

  /** Reject new same-turn deliveries once the current query starts closing. */
  #asyncTaskDeliveryClosed = true;

  /**
   * Async task ownership metadata captured when a tool registers a
   * background task. Keyed by taskId so terminal events can update the
   * original tool_result instead of fabricating a separate turn.
   * @type {Map<string, { toolCallId?: string, toolName?: string, threadId?: string, sessionId?: string, vpId?: string, turnId?: string }>}
   */
  #asyncTaskToolMeta = new Map();

  /**
   * Resolvers parked by the main loop while it waits for an async task to
   * terminate (or a fresh user append to arrive). Wake order is FIFO; every
   * resolver is invoked exactly once and the queue cleared, so a single
   * task completion releases every waiter in the same engine and the loop
   * decides on the next iteration whether to keep waiting.
   * @type {Array<() => void>}
   */
  #asyncTaskWaiters = [];

  /**
   * External coordinator hooks. `getOrCreateVpEngine` (web-bridge.js)
   * installs these so the bridge can route a `taskManager` `completed`
   * event back to THIS engine while it's still running its query() — same
   * turn, next adapter loop. Unset (null) in non-bridge contexts (tests,
   * sub-agents without a bridge) — the engine then degrades to "no
   * coordinator", which still works because tools call back through
   * `toolCtx.registerAsyncTask` and the engine waits locally; web-bridge
   * fallback (legacy `scheduleTaskResultReentry` → new turn) handles the
   * post-run case.
   * @type {{
   *   onRegister?: (taskId:string, engine:Engine) => void,
   *   onUnregister?: (taskId:string, engine:Engine) => void,
   *   onConsumed?: (taskId:string, engine:Engine) => void,
   *   onUndelivered?: (taskId:string, delivery:object, engine:Engine) => void,
   *   onDeferred?: (taskId:string, engine:Engine) => void,
   * } | null}
   */
  #asyncTaskCoordinator = null;

  /** @type {string|null} */
  #abortReason = null;

  /**
   * Per-engine cache of the resolved CLAUDE.md / AGENTS.md project doc.
   * Shape: `{ workDir, path, mtimeMs, text } | null`. A non-null record
   * means "for THIS workDir, the file at `path` with this `mtimeMs`
   * resolved to `text`" — when the next turn's stat returns the same
   * `(path, mtimeMs)` tuple, we skip the read entirely. mtime changes
   * (or a different picked file, e.g. user added AGENTS.md) invalidate
   * automatically because the `path`/`mtimeMs` comparison fails.
   * @type {{ workDir: string, path: string, mtimeMs: number, text: string }|null}
   */
  #projectDocCache = null;

  /**
   * @param {{
   *   adapter: import('./llm/adapter.js').LLMAdapter,
   *   trace: object,
   *   config: object,
   *   conversationStore?: import('./conversation/persist.js').ConversationStore,
   *   memoryIndex?: import('./memory/index-db.js').SegmentIndex,
   *   amsRegistry?: object,
   *   toolRegistry?: import('./tools/registry.js').ToolRegistry,
   *   skillManager?: import('./skills.js').SkillManager,
   *   mcpManager?: import('./mcp.js').MCPManager,
   *   yeaftDir?: string,
   *   toolStats?: import('./stats/tool-usage.js').ToolUsageStats,
   *   managedCliReady?: Promise<Array>,
   * }} params
   */
  constructor({ adapter, trace, config, conversationStore, memoryIndex, amsRegistry, toolRegistry, skillManager, mcpManager, yeaftDir, toolStats = null, taskManager = null, sessionId = null, vpId = null, chatId = null, managedCliReady = null }) {
    this.#adapter = adapter;
    this.#trace = trace;
    this.#config = config;
    this.#tools = new Map();
    this.#traceId = randomUUID();
    this.#conversationStore = conversationStore || null;
    this.#memoryIndex = memoryIndex || null;
    this.#amsRegistry = amsRegistry || null;
    this.#toolRegistry = toolRegistry || null;
    this.#taskManager = taskManager || null;
    this.#baseSkillManager = skillManager || null;
    this.#skillManager = this.#baseSkillManager && Array.isArray(config?.plugins?.skills)
      ? createPluginSkillManager(this.#baseSkillManager, config.plugins)
      : this.#baseSkillManager;
    this.#mcpManager = mcpManager || null;
    this.#yeaftDir = yeaftDir || null;
    this.#managedCliReady = managedCliReady || null;
    this.#toolStats = toolStats || null;
    // Per-VP fan-out (2026-06-01): engine instances in the group path are
    // keyed by ${sessionId}::${vpId}::${threadId}, so bind the engine to its
    // session/VP identity for history and memory ownership.
    this.#sessionId = (typeof sessionId === 'string' && sessionId) ? sessionId : null;
    this.#vpId = (typeof vpId === 'string' && vpId) ? vpId : null;
    this.#chatId = (typeof chatId === 'string' && chatId) ? chatId : null;

    // PR-L: tool history reflection log. Keyed by traceId so distinct
    // engine instances don't stomp on each other's jsonl files. When
    // yeaftDir is null the ExecLog still works — purely in-memory.
    this.#execLog = new ExecLog({
      yeaftDir: this.#yeaftDir,
      conversationId: this.#traceId,
    });

    this.refreshConfig(config);
  }

  /**
   * Register a tool that the LLM can call.
   *
   * @param {{ name: string, description: string, parameters: object, execute: (input: object, ctx?: { signal?: AbortSignal }) => Promise<string> }} tool
   */
  registerTool(tool) {
    this.#tools.set(tool.name, tool);
  }

  /**
   * task-325a — abort the currently running query().
   *
   * Idempotent and safe to call when no query is in flight (no-op).
   * The abort is cooperative: the in-flight adapter stream receives the
   * signal immediately (fetch aborts), the tool loop checks the signal
   * between invocations, and the loop emits a typed `aborted` event
   * before returning so the caller can distinguish "user stopped" from
   * "LLM returned end_turn".
   *
   * @param {string} [reason='user'] — Human-tagged reason surfaced on the
   *   emitted `aborted` event. Common values: `'user'`, `'timeout'`,
   *   `'thread_reset'`, `'session_reset'`.
   * @returns {boolean} true if an in-flight query was aborted, false if
   *   nothing was running (no-op).
   */
  abort(reason = 'user') {
    if (!this.#currentAbortCtrl) return false;
    if (this.#currentAbortCtrl.signal.aborted) return false;
    this.#abortReason = reason || 'user';
    this.retireAsyncTasks(`query_${this.#abortReason}`);
    try {
      this.#currentAbortCtrl.abort();
    } catch {
      // AbortController.abort never throws in practice, but swallow
      // defensively so abort() never takes down the caller.
    }
    return true;
  }

  /**
   * task-325a — whether there is an in-flight query that has NOT been
   * aborted. Useful for callers that want to know "is this engine busy?"
   * without racing on the signal.
   * @returns {boolean}
   */
  get isRunning() {
    return !!this.#currentAbortCtrl && !this.#currentAbortCtrl.signal.aborted;
  }

  /**
   * Mutate the engine's effective language at runtime. The next call to
   * #buildSystemPrompt reads this.#config.language live, so the very next
   * turn renders in the new language without reconstructing the engine.
   *
   * Used by the live-locale broadcast path: when the user flips the UI
   * language dropdown, web → server → message-router calls
   * broadcastLanguageChange(lang) (web-bridge.js) which fans out to every
   * Engine in the per-VP pool plus the 1:1-chat session engine.
   *
   * @param {string} lang — 'en' | 'zh'
   */
  setLanguage(lang) {
    if (typeof lang !== 'string' || !lang) return;
    this.#config.language = lang;
  }

  /**
   * Replace the effective runtime config for subsequent queries without
   * interrupting a turn that already captured its model.
   *
   * @param {object} config
   */
  refreshConfig(config) {
    if (!config || typeof config !== 'object') return;
    this.#config = config;
    this.#skillManager = this.#baseSkillManager && Array.isArray(config.plugins?.skills)
      ? createPluginSkillManager(this.#baseSkillManager, config.plugins)
      : this.#baseSkillManager;
  }

  /**
   * Hot-swap runtime managers for a project-bound Session. The ToolRegistry is
   * shared at the bridge/session layer; these references only decide which
   * skills are injected and which MCP manager flattened tools call through.
   *
   * @param {{ skillManager?: import('./skills.js').SkillManager, mcpManager?: import('./mcp.js').MCPManager }} managers
   */
  setRuntimeManagers(managers = {}) {
    if (Object.prototype.hasOwnProperty.call(managers, 'skillManager')) {
      this.#baseSkillManager = managers.skillManager || null;
      this.#skillManager = this.#baseSkillManager && Array.isArray(this.#config?.plugins?.skills)
        ? createPluginSkillManager(this.#baseSkillManager, this.#config.plugins)
        : this.#baseSkillManager;
    }
    if (Object.prototype.hasOwnProperty.call(managers, 'mcpManager')) {
      this.#mcpManager = managers.mcpManager || null;
    }
  }

  /**
   * Unregister a tool.
   *
   * @param {string} name
   */
  unregisterTool(name) {
    this.#tools.delete(name);
  }

  /**
   * Get the active tool definitions for one provider request. The registry keeps
   * every implementation and compatibility alias loaded; only the active set is
   * serialized into the request. Legacy standalone engines keep exposing their
   * explicitly registered tools because they do not use the built-in registry.
   *
   * @param {string|null} collabToolPolicy
   * @param {Set<string>|null} activeToolNames
   * @param {string} [protocol] Effective protocol of the captured provider route
   * @returns {import('./llm/adapter.js').UnifiedToolDef[]}
   */
  #getToolDefs(collabToolPolicy = null, activeToolNames = null, protocol) {
    if (this.#toolRegistry) {
      return this.#toolRegistry.getToolDefs(this.#config?.language || 'en', {
        collabToolPolicy,
        plugins: this.#config?.plugins,
        activeToolNames,
        protocol,
      });
    }
    const defs = [];
    for (const [, tool] of this.#tools) {
      if (activeToolNames && !activeToolNames.has(tool.name)) continue;
      defs.push({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      });
    }
    return defs;
  }

  #hasScopedSubAgents({ sessionId, parentVpId, parentThreadId } = {}) {
    const scope = { sessionId, parentVpId, parentThreadId };
    for (const agent of getAgentRegistry().values()) {
      if (agentBelongsToScope(agent, scope)) return true;
    }
    return false;
  }

  /**
   * Load prompt-facing canonical scope content. Every durable memory scope is
   * query-gated; summary.md remains catalog metadata for Dream triage only.
   *
   * Each fetch is best-effort — missing files / read errors return ''.
   *
   * @param {{sessionId?: string, vpId?: string, language?: string, selectedScopes?: Set<string>, topicScopes?: string[], relatedSessionIds?: string[]}} ctx
   * @returns {Promise<{user:string, session:string, vp:string, topics:Array<{scope:string, summary:string}>, relatedSessions:Array<{sessionId:string, summary:string}>}>}
   */
  async #loadLayerASummaries({ sessionId, vpId, language, selectedScopes, topicScopes, relatedSessionIds } = {}) {
    if (!this.#yeaftDir) return { user: '', session: '', vp: '', topics: [], relatedSessions: [] };
    const memoryRoot = `${this.#yeaftDir}/memory`;
    const topicScopeList = Array.isArray(topicScopes) ? topicScopes.slice(0, MAX_PROMPT_MEMORY_ITEMS) : [];
    const relatedIds = Array.from(new Set((Array.isArray(relatedSessionIds) ? relatedSessionIds : [])
      .filter(id => typeof id === 'string' && id.trim() && id.trim() !== sessionId)
      .map(id => id.trim())))
      .slice(0, MAX_RELATED_SESSION_MEMORY_ITEMS);
    const selected = selectedScopes instanceof Set ? selectedScopes : new Set();
    const exactSessionScope = selectExactSessionScope(selected, sessionId);
    const exactVpScope = selectExactVpScope(selected, sessionId, vpId);
    const tasks = [
      selected.has('user')
        ? readCanonicalScope('user', { root: memoryRoot, currentVpId: vpId }).catch(() => '')
        : Promise.resolve(''),
      exactSessionScope
        ? readCanonicalScope(exactSessionScope, { root: memoryRoot, currentVpId: vpId }).catch(() => '')
        : Promise.resolve(''),
      exactVpScope
        ? readCanonicalScope(exactVpScope, { root: memoryRoot, currentVpId: vpId }).catch(() => '')
        : Promise.resolve(''),
      Promise.all(topicScopeList.map(scope => readTopicSummary(scope, {
        root: memoryRoot,
        language,
        currentVpId: vpId,
      }))),
      Promise.all(relatedIds.map(async relatedSessionId => {
        const scope = selectExactSessionScope(selected, relatedSessionId);
        return {
          sessionId: relatedSessionId,
          summary: scope
            ? await readCanonicalScope(scope, { root: memoryRoot, currentVpId: vpId }).catch(() => '')
            : '',
        };
      })),
    ];
    const [user, session, vp, topicsRaw, relatedSessionsRaw] = await Promise.all(tasks);
    const topics = (topicsRaw || []).filter(t => t && t.summary);
    const relatedSessions = (relatedSessionsRaw || []).filter(entry => entry && entry.summary);
    return {
      user: user || '',
      session: session || '',
      sessionScope: exactSessionScope || '',
      vp: vp || '',
      vpScope: exactVpScope || '',
      topics,
      relatedSessions,
    };
  }

  async #loadSessionTopicScopes(sessionId) {
    if (!this.#yeaftDir || !sessionId) return [];
    const memoryRoot = join(this.#yeaftDir, 'memory');
    const scopes = [];
    for (const prefix of ['sessions', 'session', 'group']) {
      const labels = [];
      const topicRoot = join(memoryRoot, prefix, sessionId, 'topic');
      await collectTopicLabels(topicRoot, '', labels).catch(() => {});
      scopes.push(...labels.map(label => `${prefix}/${sessionId}/topic/${label}`));
    }
    return scopes;
  }

  /**
   * Prepare the per-turn AMS for the active group. Idempotent and safe
   * to call when the AMS registry isn't wired (returns null).
   *
   * @param {{
   *   sessionId?: string,
   *   ownVpId?: string|null,
   *   summaries: { user?: string, session?: string, vp?: string },
   *   recallEntries: object[],
   *   userMsg?: string,
   * }} args
   * @returns {{
   *   ams: import('./memory/ams.js').ActiveMemorySet,
   *   sessionKey: string,
   *   ownVpId: string|null,
   *   scopes: string[],
   *   snapshotBlock: string,
 *   snapshot: import('./memory/ams.js').AmsSnapshot,
 *   residentEntries: Array<{scope:string, summary:string}>,
   * } | null}
   */
  #prepareAms(args) {
    const sessionKey = args.sessionId || 'default';
    const ownVpId = args.ownVpId || null;
    // Some read-only Engine entry points (notably sub-agents) intentionally do
    // not own the parent's persistent registry. They still need the single AMS
    // render outlet, otherwise FTS recall succeeds and then vanishes before the
    // prompt. Use an isolated per-query AMS in that case: it preserves budgets,
    // cleanup, and dedupe without sharing mutable parent state or writing disk.
    const ams = this.#amsRegistry
      ? this.#amsRegistry.getOrCreate(sessionKey, { ownVpId })
      : new ActiveMemorySet({
          ownVpId,
          budget: computeBudget(this.#config?.maxContextTokens),
        });

    // Resident: rebuild from the canonical content selected for this query.
    const relatedSessionIds = new Set((args.summaries?.relatedSessions || [])
      .map(entry => entry?.sessionId)
      .filter(Boolean));
    const residentEntries = buildResidentEntries({
      sessionId: args.sessionId,
      ownVpId,
      summaries: args.summaries || {},
    }).map(entry => relatedSessionIds.has(entry.scope.replace(/^sessions\//, ''))
      ? { ...entry, category: 'experience' }
      : { ...entry, category: 'memory' });
    ams.setResident(residentEntries);

    // Segment hits identify relevant scopes, but raw evidence bodies do not
    // enter the normal prompt. Clear both persisted Recent ids and this turn's
    // OnDemand bodies; prompt-facing text comes only from canonical content.
    ams.clearSegmentLayers();

    // (c) Snapshot — render the AMS layers as a single prompt block.
    const snapshot = ams.snapshot({ userMsg: args.userMsg || '' });
    const snapshotBlock = this.#renderAmsSnapshot(
      snapshot,
      this.#config.language || 'en',
      args.sessionId || null,
    );

    const scopes = buildRelevantScopes({
      sessionId: args.sessionId,
      vpId: ownVpId,
    });

    return { ams, sessionKey, ownVpId, scopes, snapshotBlock, snapshot, residentEntries };
  }

  /**
   * Render an AMS snapshot as a markdown block suitable for prompt
   * injection. Mirrors the heading style of the existing memory blocks
   * so the LLM sees a consistent layout.
   *
   * @param {import('./memory/ams.js').AmsSnapshot} snap
   * @param {string} [language]
   * @returns {string}
   */
  #renderAmsSnapshot(snap, language = 'en', activeSessionId = null) {
    if (!snap) return '';
    const parts = [];
    if (snap.resident.length === 0 && snap.recent.length === 0 && snap.onDemand.length === 0) {
      return '';
    }
    const zh = isZhRuntimeLanguage(language);
    const experiences = snap.resident.filter(entry => entry.category === 'experience');
    const residentMemory = snap.resident.filter(entry => entry.category !== 'experience');
    parts.push(zh ? '## 相关上下文' : '## Relevant Context');
    parts.push(zh
      ? '以下内容来自与当前 query 相关的持久记忆；只把它当作事实背景，不要把过期执行状态当成当前任务。'
      : 'The following text comes from persistent memory selected for the current query. Treat it as factual context, not as current execution state.');
    if (experiences.length > 0) {
      parts.push(zh ? '### 过去 Session 的经验总结' : '### Experience From Past Sessions');
      for (const entry of experiences) {
        const sourceSessionId = sessionIdFromMemoryScope(entry.scope);
        const label = sourceSessionId && sourceSessionId !== activeSessionId
          ? sourceSessionId
          : memoryScopeLabel(entry.scope);
        parts.push(`- **${label}**: ${entry.summary}`);
      }
    }
    if (residentMemory.length > 0 || snap.recent.length > 0 || snap.onDemand.length > 0) {
      parts.push(zh ? '### 相关记忆' : '### Relevant Memory');
      for (const entry of residentMemory) {
        parts.push(`- **${memoryScopeLabel(entry.scope)}**: ${entry.summary}`);
      }
      for (const segment of [...snap.recent, ...snap.onDemand]) {
        parts.push(`- (${memoryScopeLabel(segment.scope)}) ${(segment.body || '').trim()}`);
      }
    }
    return parts.join('\n');
  }

  /**
   * Build the system prompt with the AMS-rendered Memory block, routing
   * metadata, and skill content. The legacy multi-path
   * Memory injection (FTS-formatted + AMS snapshot + Layer-A summaries +
   * userProfile + coreMemory) was retired in DESIGN-PROMPT v1; callers
   * now thread a single `memoryInjection` string composed upstream from
   * the AMS snapshot.
   *
   * Routes through `buildWorkerPrompt`, which:
   *   - Lays in the persona-as-identity block (or Yeaft identity fallback)
   *   - Adds the Memory section (passed in as `memoryInjection`)
   *   - Adds multi-VP routing metadata from `activeScope` when applicable
   *
   * @param {object} args
   * @param {string} args.prompt — user prompt (for skill relevance matching)
   * @param {string} args.memoryInjection — prebuilt Memory block from AMS
   * @param {object} [args.vpPersona]
   * @param {object} [args.activeScope] — DESIGN-PROMPT §3 ④ structured scope summary
   * @param {string} [args.sessionAnnouncement]
   * @param {string} [args.projectInstruction] — server-managed instruction shared by Project Sessions
   * @param {string} [args.projectLabel] — current Project name and id for prompt attribution
   * @param {string} [args.workCenterInstructions] — frozen Agent-level Work Center policy
   * @param {string} [args.projectDoc] — resolved CLAUDE.md / AGENTS.md text (already truncated)
   * @param {string} [args.explicitSkillName] — leading /skill:<name> command, if present
   * @returns {string}
   */
  #buildSystemPrompt({ prompt, memoryInjection, vpPersona, activeScope, sessionAnnouncement, projectInstruction, projectLabel, workCenterInstructions, projectDoc, promptNotices = [], explicitSkillName, resolvedSkillContent = null } = {}) {
    // #runQuery resolves Skill selection at each provider-request boundary so
    // a live Plugin policy change cannot leave stale content in the next prompt.
    // Keep the local fallback for internal callers that do not need selection
    // events.
    let skillContent = typeof resolvedSkillContent === 'string' ? resolvedSkillContent : '';
    if (resolvedSkillContent === null && this.#skillManager) {
      if (explicitSkillName) {
        skillContent = this.#skillManager.getPromptContent(explicitSkillName)
          || `## Skill command error\n\nRequested skill "${explicitSkillName}" was not found. Continue without that skill and tell the user it is unavailable.`;
      } else if (prompt) {
        skillContent = this.#skillManager.getRelevantPromptContent(prompt);
      }
    }

    return buildWorkerPrompt({
      language: this.#config.language || 'en',
      memoryInjection,
      skillContent,
      vpPersona,
      activeScope,
      sessionAnnouncement,
      projectInstruction,
      projectLabel,
      workCenterInstructions,
      projectDoc,
      runtimePlatform: getRuntimePlatformInfo(),
      promptNotices,
      // Worker-shape harness is descriptive metadata for human inspection;
      // production prompts skip it to save tokens. Re-enable via env when
      // diagnosing prompt structure issues.
      includeShape: process.env.YEAFT_PROMPT_INCLUDE_SHAPE === '1',
    });
  }

  /**
   * Resolve the CLAUDE.md / AGENTS.md project doc text for the current
   * group's working directory. mtime-cached on the engine so we only
   * re-read the file when the user actually edited it.
   *
   * Cache strategy:
   *   1. Cheap path: `pickProjectDocFile` (two stats, no read).
   *   2. If the picked `(path, mtimeMs)` matches the cache → return
   *      cached text. No disk read, no UTF-8 decode, no truncation work.
   *   3. Cache miss → call `readProjectDoc` (bounded `readSync` into a
   *      pre-sized buffer), refresh the cache, return the fresh text.
   *
   * Returns '' when:
   *   - workDir is empty / not a string
   *   - config.projectDocMaxBytes === 0 (feature disabled)
   *   - neither CLAUDE.md nor AGENTS.md exists in workDir
   *   - the picked file is empty after trim
   *
   * @param {string|undefined} workDir
   * @returns {string}
   */
  #getProjectDocBlock(workDir) {
    if (typeof workDir !== 'string' || !workDir.trim()) {
      this.#projectDocCache = null;
      return '';
    }
    const maxBytes = Number.isFinite(this.#config?.projectDocMaxBytes)
      ? this.#config.projectDocMaxBytes
      : DEFAULT_PROJECT_DOC_MAX_BYTES;
    if (maxBytes === 0) {
      this.#projectDocCache = null;
      return '';
    }

    // Step 1 — stat-only check. Cheap (two `statSync` calls) and lets
    // us short-circuit the read when the file hasn't moved.
    const secureWorkspace = this.#config?.secureProjectFiles === true;
    const picked = pickProjectDocFile(workDir, { secureWorkspace });
    if (!picked) {
      this.#projectDocCache = null;
      return '';
    }

    // Step 2 — cache hit? Same workDir, same picked file, same mtime
    // ⇒ the previously decoded text is still authoritative. Skip the
    // file read entirely.
    const cache = this.#projectDocCache;
    if (
      cache
      && cache.workDir === workDir
      && cache.path === picked.path
      && cache.mtimeMs === picked.mtimeMs
    ) {
      return cache.text;
    }

    // Step 3 — cache miss. Read + decode, then refresh the cache.
    const doc = readProjectDoc(workDir, { maxBytes, secureWorkspace });
    if (!doc) {
      this.#projectDocCache = null;
      return '';
    }
    this.#projectDocCache = {
      workDir,
      path: doc.path,
      mtimeMs: doc.mtimeMs,
      text: doc.text,
    };
    return doc.text;
  }

  /**
   * Build the full tool context for Phase 5 tools.
   *
   * @param {AbortSignal} [signal]
   * @returns {object}
   */
  #buildToolContext(signal, vpCtx) {
    return {
      signal,
      effortDecision: snapshotEffortDecision(vpCtx?.effortDecision),
      requestIdentity: vpCtx?.requestIdentity,
      queryTurnId: vpCtx?.queryTurnId,
      onSubAgentUsage: vpCtx?.onSubAgentUsage,
      causalRootId: vpCtx?.causalRootId || null,
      userTurnId: this.#currentUserTurnId,
      sceneId: vpCtx?.vpPersona?.sceneId || null,
      webResearch: vpCtx?.webResearch,
      historyBeforeSeq: vpCtx?.historyBeforeSeq,
      knowledgeSessionIds: vpCtx?.knowledgeSessionIds,
      agentSessionIds: vpCtx?.agentSessionIds,
      shareOwnerId: vpCtx?.shareOwnerId,
      yeaftDir: this.#yeaftDir,
      managedCliReady: this.#managedCliReady,
      runtimePlatform: getRuntimePlatformInfo(),
      // Group-scoped working directory. Threaded from #runQuery({ workDir })
      // → set by web-bridge runVpTurn from sessionMeta.workDir. Tools read
      // `ctx.cwd` and resolve relative paths against it. Always absolute
      // (path.resolve normalizes relative inputs + trailing slashes) so
      // tools that string-concatenate don't accidentally walk from
      // process.cwd(). Falls back to process.cwd() in non-group / test
      // contexts.
      cwd: (() => {
        const raw = typeof vpCtx?.workDir === 'string' ? vpCtx.workDir.trim() : '';
        return raw ? resolvePath(raw) : process.cwd();
      })(),
      mcpManager: this.#mcpManager,
      skillManager: this.#skillManager,
      conversationStore: this.#conversationStore,
      adapter: this.#adapter,
      config: this.#config,
      discoverTools: vpCtx?.discoverTools,
      taskManager: this.#taskManager,
      sessionId: vpCtx?.sessionId || this.#sessionId || null,
      projectSessionIds: Array.isArray(vpCtx?.projectSessionIds)
        ? vpCtx.projectSessionIds.slice()
        : [],
      threadId: vpCtx?.threadId || this.#currentThreadId || MAIN_THREAD_ID,
      turnId: vpCtx?.turnId || null,
      currentVpId: vpCtx?.senderVpId || this.#vpId || null,
      // task-704b: per-tool-result hard cap derives from this. Threaded
      // from the live model (resolveModel(currentModel)) every turn so
      // fallbackModel switches see the new window. Falls back to
      // config.maxContextTokens, then the shared default, in registry.js.
      contextWindow: vpCtx?.contextWindow,
      // ViewImage (task-333b PR-B rev-3 P1-A): expose size cap + allowlist
      // via tool ctx so hosts can override via ~/.yeaft/config.json without
      // touching the tool impl.
      maxImageBytes: this.#config?.yeaft?.maxImageBytes,
      imageAllowlist: Array.isArray(this.#config?.yeaft?.imageAllowlist)
        ? this.#config.yeaft.imageAllowlist
        : [],
      // Bug 4 fix — VP / routing context for RouteForward (and any other
      // VP-aware tool). Undefined when running in non-group / no-VP flows.
      router: vpCtx?.router,
      senderVpId: vpCtx?.senderVpId,
      // Active VP persona for VP-aware tools and inherited sub-agent context.
      // Null in non-VP / test contexts.
      vpPersona: vpCtx?.vpPersona || null,
      peerTurnContext: vpCtx?.peerTurnContext || null,
      inboundEnvelope: vpCtx?.inboundEnvelope,
      taskId: vpCtx?.taskId,
      taskMembers: vpCtx?.taskMembers,
      // Legacy todo cache hooks retained for embedding callers and replay.
      // Native checklist tools are no longer registered.
      getCurrentTodos: vpCtx?.getCurrentTodos || null,
      setCurrentTodos: vpCtx?.setCurrentTodos || null,
      askUser: typeof vpCtx?.askUser === 'function'
        ? input => vpCtx.askUser(input, typeof vpCtx?.currentToolCall === 'function' ? vpCtx.currentToolCall() : null)
        : null,
      // task-707: tool-callable end-turn signal. The engine threads this
      // setter when constructing toolCtx so a tool (e.g. route_forward)
      // can mark "after this batch, end the turn — do NOT call adapter
      // again". Honored at the top of the tool-loop continuation.
      requestEndTurn: vpCtx?.requestEndTurn,
      requestToolBatchBarrier: vpCtx?.requestToolBatchBarrier,
      // Result-producing async-task ownership hook. Tools such as SpawnAgent
      // call this with the new `task.id` so the engine keeps the current query
      // parked at end_turn until the result arrives. Bash opts in only when
      // the host has wired Session result delivery (including late rescue).
      canDeliverShellTaskResult: vpCtx?.canDeliverShellTaskResult === true,
      registerAsyncTask: (taskId, meta = {}) => {
        const current = typeof vpCtx?.currentToolCall === 'function' ? vpCtx.currentToolCall() : null;
        this.#registerAsyncTask(taskId, { ...(current || {}), ...(meta || {}) });
      },
      // Sub-agent plumbing — Agent tool needs these to spawn a child
      // Engine that inherits the parent's adapter / stores / toolset.
      parentEngineDeps: {
        adapter: this.#adapter,
        trace: this.#trace,
        config: this.#config,
        parentModel: vpCtx?.currentModel || this.#config?.model || null,
        memoryIndex: this.#memoryIndex,
        parentToolRegistry: this.#toolRegistry,
        skillManager: this.#skillManager,
        mcpManager: this.#mcpManager,
        yeaftDir: this.#yeaftDir,
        managedCliReady: this.#managedCliReady,
        parentName: vpCtx?.vpPersona?.sceneId ? 'Session assistant' : (vpCtx?.senderVpId || 'parent'),
        parentVpId: vpCtx?.senderVpId || null,
        parentVpPersona: vpCtx?.vpPersona || null,
        parentSessionId: vpCtx?.sessionId || null,
        projectSessionIds: Array.isArray(vpCtx?.projectSessionIds)
          ? vpCtx.projectSessionIds.slice()
          : [],
        projectLabel: typeof vpCtx?.projectLabel === 'string'
          ? vpCtx.projectLabel
          : '',
        projectInstruction: typeof vpCtx?.projectInstruction === 'string'
          ? vpCtx.projectInstruction
          : '',
        parentThreadId: vpCtx?.threadId || this.#currentThreadId || MAIN_THREAD_ID,
        onEvent: this.#subAgentEventSink || null,
        language: this.#config?.language || 'en',
        // Forward the session-shared ToolUsageStats so sub-agent
        // engines record tool calls into the same on-disk snapshot
        // (~/.yeaft/stats/tool-usage.json) the parent engine writes
        // to. Null when the parent has no stats wired (e.g. tests).
        toolStats: this.#toolStats || null,
        taskManager: this.#taskManager || null,
        // Propagate the async-task coordinator so sub-agents launched from
        // this engine register result-producing child tasks against the same
        // owner map the bridge uses.
        asyncTaskCoordinator: this.#asyncTaskCoordinator || null,
      },
    };
  }

  /**
   * Set a sub-agent event sink. Called by web-bridge so every event
   * yielded by a sub-engine gets surfaced to the frontend tagged with
   * the parent's conversation/turn so the UI can render it inside the
   * spawning sub-agent card.
   *
   * @param {(agentId: string, evt: object) => void} sink
   */
  setSubAgentEventSink(sink) {
    this.#subAgentEventSink = typeof sink === 'function' ? sink : null;
  }

  /**
   * Perform memory recall for a given prompt.
   *
   * Single path (GC.1 follow-up): SQLite FTS5 pre-flow via
   * `sessions/pre-flow.js` → `memory/preflow.js`. When the index isn't
   * wired (e.g. read-only sessions or pre-FTS yeaft dirs) recall is
   * skipped and an empty memory shape is returned — engine continues
   * without injection.
   *
   * @param {string} prompt
   * @param {{ sessionId?: string, vpId?: string, extraScopes?: string[], strictScopes?: string[] }} [ctx]
   * @returns {Promise<{ profile: string, entries: object[], formatted: string }|null>}
   */
  async #recallMemory(prompt, ctx = {}) {
    const memory = { profile: '', entries: [], formatted: '', meta: {} };
    if (!this.#memoryIndex) return memory;
    try {
      const result = runMemoryPreflow(this.#memoryIndex, {
        userMsg: prompt,
        sessionId: ctx.sessionId,
        chatId: ctx.chatId || this.#chatId,
        vpId: ctx.vpId,
        extraScopes: ctx.extraScopes,
        strictScopes: ctx.strictScopes,
        pickLimit: resolveMemoryRecallLimit(this.#config),
        uniqueScopes: true,
        canonicalOnly: true,
        topK: 500,
        fallbackOnEmpty: false,
      });
      memory.profile = result.profile || '';
      memory.entries = result.entries || [];
      memory.formatted = result.formatted || '';
      memory.meta = result.meta || {};
    } catch {
      // Fail soft — empty injection.
    }
    return memory;
  }

  #canPersistConversation() {
    return Boolean(this.#conversationStore) && !this.#config._readOnly;
  }

  #conversationRecord(message, { sessionId, turnId, causalRootId = undefined, model, incomplete = false, stopReason = null, executionOrigin = null } = {}) {
    const effectiveTurnId = turnId || message.turnId || null;
    const normalizeId = value => (typeof value === 'string' && value.trim() ? value.trim() : null);
    // `null` is an explicit override used by a carried T2 reflection whose
    // originating query predates causal-root metadata. `undefined` inherits the
    // active query, which keeps every ordinary write path centralized here.
    const effectiveCausalRootId = causalRootId === null
      ? null
      : (normalizeId(causalRootId)
        || normalizeId(message.causalRootId)
        || this.#currentCausalRootId);
    const effectiveVpId = message.speakerVpId || this.#vpId || null;
    const record = {
      role: message.role,
      content: typeof message.content === 'string'
        ? message.content
        : JSON.stringify(message.content ?? ''),
      model: model || this.#config.model,
      threadId: this.#currentThreadId || MAIN_THREAD_ID,
      ...(sessionId ? { sessionId } : {}),
      ...(this.#chatId ? { chatId: this.#chatId } : {}),
    };
    if (message.toolCallId) record.toolCallId = message.toolCallId;
    if (Array.isArray(message.toolCalls) && message.toolCalls.length > 0) record.toolCalls = message.toolCalls;
    if (Array.isArray(message.thinkingBlocks) && message.thinkingBlocks.length > 0) record.thinkingBlocks = message.thinkingBlocks;
    if (message.providerState) record.providerState = message.providerState;
    const metadata = safeProviderMetadata(message.providerMetadata);
    if (metadata) record.providerMetadata = metadata;
    if (message.isError) record.isError = true;
    if (message.imageAssetAnchor) record.imageAssetAnchor = true;
    if (message._reflection) record._reflection = true;
    if (message._asyncTaskCompletion === true) record._asyncTaskCompletion = true;
    if (message.role === 'user') record.userAuthored = message.userAuthored === true;
    if (message.internal === true) record.internal = true;
    if (message.responseKind === 'progress' || message.responseKind === 'result') {
      record.responseKind = message.responseKind;
    }
    if (message.presentation) record.presentation = message.presentation;
    if (message.presentationCallId) record.presentationCallId = message.presentationCallId;
    if (Array.isArray(message.foldedMessageIds) && message.foldedMessageIds.length > 0) {
      record.foldedMessageIds = [...message.foldedMessageIds];
    }
    if (effectiveTurnId && (message.role === 'assistant' || message.role === 'tool' || message.internal === true)) {
      record.turnId = effectiveTurnId;
    }
    if (effectiveCausalRootId) record.causalRootId = effectiveCausalRootId;
    if (this.#currentUserTurnId) record.userTurnId = this.#currentUserTurnId;
    if (executionOrigin === 'route_forward' && (message.role === 'assistant' || message.role === 'tool')) {
      record.executionOrigin = executionOrigin;
    }
    if (effectiveVpId && (message.role === 'assistant' || message.role === 'tool' || message.internal === true)) {
      record.speakerVpId = effectiveVpId;
    }
    if (incomplete) record.incomplete = true;
    if (stopReason) record.stopReason = stopReason;
    return record;
  }

  #persistConversationMessage(message, context = {}) {
    if (!this.#canPersistConversation() || !message?.role) return null;
    const hasContent = typeof message.content === 'string'
      ? message.content.length > 0
      : message.content != null;
    const hasToolCalls = Array.isArray(message.toolCalls) && message.toolCalls.length > 0;
    const hasThinking = Array.isArray(message.thinkingBlocks) && message.thinkingBlocks.length > 0;
    if (!hasContent && !hasToolCalls && !hasThinking && !message.providerState && !safeProviderMetadata(message.providerMetadata) && message.role !== 'tool') return null;
    return this.#conversationStore.append(this.#conversationRecord(message, context), { strict: context.strict === true });
  }

  #formatTaskResultUpdateContent(content) {
    if (typeof content === 'string') return content;
    try { return JSON.stringify(content); } catch { return String(content); }
  }

  #drainPendingTaskResultUpdates(conversationMessages, language = this.#config?.language) {
    if (this.#pendingTaskResultUpdates.length === 0) return [];
    const updates = this.#pendingTaskResultUpdates.splice(0);
    const applied = [];
    for (const update of updates) {
      if (!update?.toolCallId) continue;
      const appendText = this.#formatTaskResultUpdateContent(update.content);
      if (!appendText.trim()) continue;
      let durableUpdated = false;
      const persistedTool = update.folded
        ? null
        : this.#persistedToolMessages.get(update.toolCallId);
      if (persistedTool && typeof this.#conversationStore?.update === 'function') {
        const durablePrior = typeof persistedTool.content === 'string'
          ? persistedTool.content
          : this.#formatTaskResultUpdateContent(persistedTool.content);
        const durableContent = `${durablePrior}\n\n${appendText}`;
        const updated = this.#conversationStore.update(persistedTool, { content: durableContent });
        if (updated) {
          this.#persistedToolMessages.set(update.toolCallId, updated);
          durableUpdated = true;
        }
      }
      // Keep the live model tape append-only so late async task completions
      // never mutate an earlier cached `role: 'tool'` row and invalidate the
      // provider KV prompt cache. Durable storage and live `tool_result_update`
      // events still attach the completion to the originating tool call.
      const contextContent = truncateToolResultIfNeeded(appendText, {
        toolName: update.toolName || 'async task result',
        language,
      });
      const label = update.folded
        ? (update.toolName || 'a folded tool call')
        : `${update.toolName || 'tool call'} (${update.toolCallId})`;
      const continuation = {
        role: 'user',
        content: `[system note] Async task completion for ${label}:\n${contextContent}`,
        internal: true,
        _asyncTaskCompletion: true,
        turnId: update.turnId || null,
        speakerVpId: update.vpId || null,
      };
      if (!durableUpdated) {
        const persistedContinuation = this.#persistConversationMessage(continuation, {
          sessionId: update.sessionId || this.#sessionId,
          turnId: update.turnId || null,
          causalRootId: update.causalRootId || null,
        });
        if (persistedContinuation?.id) continuation._persistedMessageId = persistedContinuation.id;
      }
      conversationMessages.push(continuation);
      applied.push(update);
      if (this.#acceptedAsyncTaskResults.has(update.taskId)) {
        this.#pendingAsyncTaskConfirmIds.add(update.taskId);
      }
    }
    return applied;
  }

  #confirmAsyncTaskResults(taskIds) {
    if (!Array.isArray(taskIds) || taskIds.length === 0) return;
    for (const taskId of taskIds) {
      this.#pendingAsyncTaskConfirmIds.delete(taskId);
      if (!this.#acceptedAsyncTaskResults.delete(taskId)) continue;
      try {
        if (typeof this.#asyncTaskCoordinator?.onConsumed === 'function') {
          this.#asyncTaskCoordinator.onConsumed(taskId, this);
        } else {
          this.#asyncTaskCoordinator?.onUnregister?.(taskId, this);
        }
      } catch { /* best-effort */ }
    }
  }

  #releaseUndeliveredAsyncTaskResults(reason = 'query_closed') {
    if (this.#acceptedAsyncTaskResults.size === 0) return 0;
    const deliveries = Array.from(this.#acceptedAsyncTaskResults.entries());
    this.#acceptedAsyncTaskResults.clear();
    this.#pendingAsyncTaskConfirmIds.clear();
    for (const [taskId, delivery] of deliveries) {
      try {
        this.#asyncTaskCoordinator?.onUndelivered?.(taskId, { ...delivery, reason }, this);
      } catch { /* rescue plumbing must not break query teardown */ }
    }
    return deliveries.length;
  }

  #persistAppendedUserMessage(item, sessionId) {
    if (!item || item.persisted || item.internal) return;
    this.#persistConversationMessage({
      role: 'user',
      content: item.content,
      userAuthored: true,
    }, { sessionId });
    item.persisted = true;
  }

  #drainPendingUserMessages(drainPendingUserMessages) {
    const pending = [];
    this.#externalUserWakePending = false;
    if (typeof drainPendingUserMessages === 'function') {
      try {
        const drained = drainPendingUserMessages();
        if (Array.isArray(drained)) pending.push(...drained);
      } catch {
        // Best-effort hook; a bad bridge callback must not kill the engine loop.
      }
    }
    if (this.#pendingUserMessages.length > 0) {
      pending.push(...this.#pendingUserMessages.splice(0));
    }
    // Task-result re-entries flow through the same drain so the main loop
    // sees ONE append queue. Each entry carries `internal: true` so the
    // `user_append` event downstream is tagged correctly (UI hides the
    // bubble; persistence stamps role=assistant).
    if (this.#pendingTaskResultMessages.length > 0) {
      pending.push(...this.#pendingTaskResultMessages.splice(0));
    }
    return pending
      .map((item) => {
        if (typeof item === 'string') return { content: item, preview: item, internal: false };
        if (!item || typeof item !== 'object') return null;
        const content = item.content ?? item.text;
        if (typeof content !== 'string' && !Array.isArray(content)) return null;
        const preview = typeof item.preview === 'string'
          ? item.preview
          : (typeof content === 'string' ? content : '[content blocks]');
        const taskId = typeof item.taskId === 'string' ? item.taskId : undefined;
        if (taskId && this.#acceptedAsyncTaskResults.has(taskId)) {
          this.#pendingAsyncTaskConfirmIds.add(taskId);
        }
        return {
          content,
          preview,
          internal: Boolean(item.internal),
          persisted: Boolean(item.persisted),
          taskId,
        };
      })
      .filter(Boolean);
  }

  /**
   * Run a query — the main loop.
   *
   * Yields EngineEvent objects that the caller (CLI, web) can consume
   * to render output in real-time.
   *
   * @param {object} params
   * @param {string} params.prompt - The user prompt (required, non-empty).
   * @param {Array} [params.messages] - Prior conversation messages.
   * @param {AbortSignal} [params.signal] - Abort signal.
   * @param {'low'|'medium'|'high'|'xhigh'|'max'|'ultra'|null} [params.userEffort] -
   *   task-327b: explicit per-query effort override (from Settings or
   *   API caller). `/ultra`/`/max`/`/high`/`/medium`/`/low` prefixes in prompt
   *   also set this. Null/invalid → scenario decision tree decides.
   * @param {string} [params.scenario='chat'] - task-327b: scenario tag
   *   forwarded to the effort decision tree. See effort.js
   *   SCENARIO_EFFORT. Unknown values fall through to 'high'.
   * @param {Array<{type:string, source?:object, text?:string}>} [params.promptParts] -
   *   PR #721: optional content-array form of the user message used
   *   when attachments are present. Each entry is either an
   *   `{type:'image', source:{type:'base64', media_type, data}}` block
   *   (one per uploaded image) or a `{type:'text', text}` block (the
   *   text prompt body, including any [Uploaded files] suffix). When
   *   supplied and non-empty, the LLM call uses this array as the
   *   user-message content; the string `prompt` is then only used for
   *   logging / history. When omitted the engine falls back to the
   *   string-prompt shape (no regression for existing callers).
   * @param {string|null} [params.causalRootId] - Stable durable identity for
   *   every row generated as part of one externally accepted causal root.
   * @param {string[]} [params.agentSessionIds] - Host-authorized same-owner, same-Agent Session IDs for explicit HistorySearch scope only.
   * @param {string} [params.shareOwnerId] - Authenticated owner of saved Share items; never taken from tool input.
   * @param {string} [params.responsesReplId] - Ephemeral scope for interactive CLI without a persistent Session.
   * @param {ResponsesSession} [params.responsesSession] - Bridge-owned ordinary Web chat slot; never supplied by the wire.
   * @param {Function} [params.getPeerContext] - Bridge-owned bounded visible text
   *   updates, consumed at provider loop boundaries; never raw peer messages.
   * @param {string[]} [params.peerTurnIds] - Active peer executions whose durable
   *   history is text-only even when they use the same VP as this execution.
   * @param {Function} [params.onProviderRequestStart] - Internal liveness policy
   *   before dispatch ({ effort, streamIdleTimeoutMs, headersTimeoutMs }) and
   *   when headers arrive (headersTimeoutMs cleared). Not persisted.
   * @param {Function} [params.onProviderRequestRoute] - Observes the dispatched
   *   model ref and adapter-resolved effort decision (null if not reported).
   * @param {Function} [params.pauseAtCheckpoint] - Returns a wait promise only
   *   when the live turn is paused. Receives the linked query AbortSignal.
   * @param {Function} [params.onSubAgentUsage] - Cumulative child usage scoped to this execution; can run after query returns.
   * @yields {EngineEvent}
   */
  async *query(params = {}) {
    const queryTraceId = typeof params.vpTurnId === 'string' && params.vpTurnId
      ? params.vpTurnId : null;
    let terminalEmitted = false;
    let terminalStopReason = 'error';
    let lastTurnNumber = 0;
    const publications = [];
    // Web allocates a fresh execution thread per send. Its trusted bridge can
    // lend us a conversation slot; direct/CLI queries stay thread-scoped.
    const webSession = params.responsesSession;
    const chat = (!params.scenario || params.scenario === 'chat') && !params.isSubAgent && !params.vpPersona?.subAgent;
    const responsesTurn = chat ? (webSession || this.#responsesSession).begin(webSession
      ? JSON.stringify(['web', params.inboundEnvelope?._sceneId || '', params.workDir || '', params.shareOwnerId || ''])
      : null, params.responsesReplId) : null;
    try {
      const agentSessionIds = Array.isArray(params.agentSessionIds) ? params.agentSessionIds.slice() : null;
      for await (const event of this.#queryLifecycle({ ...params, agentSessionIds, responsesTurn })) {
        if (event?.type === 'response_presentation') publications.push(event.message);
        if (Number.isFinite(event?.turnNumber)) lastTurnNumber = event.turnNumber;
        if (event?.type === 'turn_end' && event.terminal === true) {
          terminalEmitted = true;
          terminalStopReason = event.stopReason || terminalStopReason;
        }
        yield event;
      }
    } catch (err) {
      // The internal state machine handles expected provider failures, tool
      // results, retries and aborts. This outermost boundary catches everything
      // else, including pre-flow and cleanup faults, so an accepted query never
      // disappears without a diagnostic terminal event.
      if (!terminalEmitted) {
        const error = err instanceof Error ? err : new Error(String(err));
        yield { type: 'error', error, retryable: false };
        yield {
          type: 'turn_end',
          turnNumber: lastTurnNumber,
          stopReason: 'error',
          terminal: true,
          detail: { message: error.message, errorName: error.name },
          threadId: params.threadId || MAIN_THREAD_ID,
        };
      } else {
        // Normal end_turn is already durable and visible. A failed maintenance
        // hook must not retroactively turn the completed answer into an error.
        console.warn('[Engine] post-turn maintenance failed:', err?.message || err);
      }
    } finally {
      responsesTurn?.finish(terminalEmitted && COMPLETED_STOP_REASONS.has(terminalStopReason) && !params.signal?.aborted);
      // A delivery intent is not a successful terminal state. Persist failures
      // (including consumers closing the generator) for reconnect/history replay.
      if (!terminalEmitted || !COMPLETED_STOP_REASONS.has(terminalStopReason)) {
        for (const message of publications) {
          try { this.#conversationStore?.update?.(message, {
            responseKind: 'progress', incomplete: true,
            stopReason: terminalEmitted ? terminalStopReason : 'aborted',
          }); } catch (error) { console.warn('[Engine] publication status update failed:', error?.message || error); }
        }
      }
      if (queryTraceId && typeof this.#trace?.finalizeQuery === 'function') {
        this.#trace.finalizeQuery(queryTraceId, {
          sessionId: params.sessionId || null,
          stopReason: terminalEmitted ? terminalStopReason : 'interrupted',
        });
      }
    }
  }

  async *#queryLifecycle({ responsesTurn, cliTaskRecovery = false, cliTaskMutationJournal = null, prompt, promptParts = null, messages = [], signal, turnConfig = null, userEffort = null, scenario = 'chat', isSubAgent = false, parentEffortDecision = null, subAgentTargetEffort = null, vpPersona, router, senderVpId, inboundEnvelope, taskId, taskMembers, sessionId, sessionMembers, projectSessionIds = null, agentSessionIds = null, shareOwnerId = null, projectInstruction = '', projectLabel = '', vpPlan, sessionAnnouncement, workCenterInstructions, workDir, userAlreadyPersisted = false, currentUserMessage = null, causalRootId = null, getCurrentTodos = null, setCurrentTodos = null, askUser = null, threadId = MAIN_THREAD_ID, vpTurnId = null, drainPendingUserMessages = null, getPeerContext = null, peerTurnIds = [], peerTurnContext = null, prepareProviderRequest = null, startProviderRequest = null, finishProviderRequest = null, failProviderRequest = null, closePendingUserInput = null, collabToolPolicy = null, onProviderRequestStart = null, onProviderRequestRoute = null, manualRetry = null, pauseAtCheckpoint = null, onSubAgentUsage = null } = {}) {
    if (!prompt || typeof prompt !== 'string' || !prompt.trim()) {
      const error = new Error('prompt is required and must be a non-empty string');
      yield {
        type: 'error',
        error,
        retryable: false,
      };
      yield {
        type: 'turn_end',
        turnNumber: 0,
        stopReason: 'error',
        terminal: true,
        detail: { message: error.message, errorName: error.name },
        threadId,
      };
      return;
    }
    // promptParts (optional): a content-array form of the user message
    // (e.g. [{type:'image',source:{...}}, {type:'text',text:'@vp-x ...'}]).
    // When supplied, it REPLACES the trailing `{role:'user',content:prompt}`
    // entry built into conversationMessages — the string `prompt` is still
    // used for memory recall, system prompt rendering, and turn previews
    // because those layers all need plain text. Adapter side already
    // accepts content arrays for user messages (anthropic.js:72,
    // openai-responses.js:#translateUserContent).

    // task-327b: `/max` / `/high` / `/medium` / `/low` prefix override.
    // Explicit caller-supplied userEffort wins over the prefix. Session config
    // is deliberately excluded here because it may refresh between loops.
    // task-327c nit: defensively normalize caller-supplied userEffort BEFORE
    // the merge, so an invalid caller value (e.g. 'ULTRA') does not shadow a
    // valid prompt prefix.
    const parsed = parseEffortPrefix(prompt, { preserveNative: true });
    const parsedSkill = parseExplicitSkillCommand(parsed.cleanedPrompt, this.#skillManager);
    const effectivePrompt = parsedSkill.cleanedPrompt;
    const effectivePromptParts = parsedSkill.skillName
      ? stripLeadingSkillCommandFromPromptParts(promptParts, this.#skillManager)
      : promptParts;
    // Only actual caller input and a prompt prefix are per-query overrides.
    // Session-configured effort belongs to the live config and is resolved at
    // each provider-request boundary, just like the live model snapshot.
    const explicitUserEffort = normalizeEffort(userEffort, true) || parsed.effort || null;
    const effectiveCollabToolPolicy = collabToolPolicy === COLLAB_TOOL_POLICY.SINGLE_VP || collabToolPolicy === COLLAB_TOOL_POLICY.MULTI_VP
      ? collabToolPolicy
      : null;
    const effectiveCausalRootId = typeof causalRootId === 'string' && causalRootId.trim()
      ? causalRootId.trim() : null;

    // ─── task-325a: engine-owned AbortController ─────────────
    // We create our own controller for this query run so `engine.abort()`
    // can trigger cancellation without requiring the caller to hand in a
    // signal. If the caller DID provide a signal, we mirror its state onto
    // our controller (honouring both entry points). The linked signal
    // forwarded to the adapter/tools is always `abortCtrl.signal`, so
    // there is exactly one place that actually stops work in flight.
    const abortCtrl = new AbortController();
    this.#currentAbortCtrl = abortCtrl;
    this.#abortReason = null;
    this.#asyncTaskDeliveryClosed = false;
    this.#acceptedAsyncTaskResults.clear();
    this.#pendingAsyncTaskConfirmIds.clear();

    // Retirement can clear async escrow synchronously. Remember whether it was
    // unsettled when cancellation arrived.
    let abortHadUnsettledTasks = false;
    const onExternalAbort = () => {
      if (!abortCtrl.signal.aborted) {
        // Tag the reason so the emitted `aborted` event reflects the
        // external trigger. Callers that pass a signal without invoking
        // engine.abort() get the neutral tag 'external'.
        if (!this.#abortReason) this.#abortReason = 'external';
        abortHadUnsettledTasks = Boolean(this.#pendingAsyncTaskIds.size
          || this.#acceptedAsyncTaskResults.size || this.#pendingAsyncTaskConfirmIds.size
          || this.#pendingTaskResultUpdates.length || this.#pendingTaskResultMessages.length);
        this.retireAsyncTasks('query_external');
        try { abortCtrl.abort(); } catch { /* ignore */ }
      }
    };
    if (signal) {
      if (signal.aborted) {
        this.#abortReason = 'external';
        this.retireAsyncTasks('query_external');
        try { abortCtrl.abort(); } catch { /* ignore */ }
      } else {
        signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }
    // The signal passed down to adapter.stream() + tool execution.
    const runSignal = abortCtrl.signal;

    const retryLifecycle = {
      responsesTurn, cliTaskRecovery, cliTaskMutationJournal,
      hasAbortEscrow: () => abortHadUnsettledTasks,
      pendingContinuation: null,
      lastPersistedPartial: null,
      subAgentUsage: manualRetry?.state?.subAgentUsage ?? new TurnSubAgentUsage(),
      usageAnchor: null,
    };
    try {
      this.#currentThreadId = threadId || MAIN_THREAD_ID;
      this.#currentCausalRootId = effectiveCausalRootId;
      this.#currentUserTurnId = inboundEnvelope?._userTurnId || currentUserMessage?.userTurnId || null;
      yield* this.#runQuery({ prompt: effectivePrompt, promptParts: effectivePromptParts, messages, signal: runSignal, turnConfig: turnConfig ? { model: turnConfig.model, effort: turnConfig.effort, maxOutputTokens: turnConfig.maxOutputTokens } : null, userEffort: explicitUserEffort, scenario, isSubAgent, parentEffortDecision, subAgentTargetEffort, vpPersona, router, senderVpId, inboundEnvelope, taskId, taskMembers, sessionId, sessionMembers, projectSessionIds, agentSessionIds, shareOwnerId, projectInstruction, projectLabel, vpPlan, sessionAnnouncement, workCenterInstructions, workDir, userAlreadyPersisted, currentUserMessage, causalRootId: effectiveCausalRootId, getCurrentTodos, setCurrentTodos, askUser, threadId: this.#currentThreadId, vpTurnId, drainPendingUserMessages, getPeerContext, peerTurnIds, peerTurnContext, prepareProviderRequest, startProviderRequest, finishProviderRequest, failProviderRequest, closePendingUserInput, collabToolPolicy: effectiveCollabToolPolicy, explicitSkillName: parsedSkill.skillName, retryLifecycle, onProviderRequestStart, onProviderRequestRoute, manualRetry, pauseAtCheckpoint, onSubAgentUsage });
    } finally {
      // Closing the async generator at a visible retry boundary means the
      // continuation never reached a provider. Keep it out of history and
      // terminate the accepted assistant prefix instead of leaving `retry`.
      if (retryLifecycle.pendingContinuation
          && retryLifecycle.lastPersistedPartial
          && typeof this.#conversationStore?.update === 'function') {
        const abortedPartial = this.#conversationStore.update(
          retryLifecycle.lastPersistedPartial,
          { stopReason: 'aborted' },
        );
        if (abortedPartial) retryLifecycle.lastPersistedPartial = abortedPartial;
      }
      retryLifecycle.pendingContinuation = null;
      // On error or abort there may be no turn_close; keep a late settlement
      // attached to the original durable partial rather than to a later turn.
      if (retryLifecycle.usageAnchor) {
        retryLifecycle.subAgentUsage.setAnchor(this.#conversationStore, retryLifecycle.usageAnchor);
      }
      if (signal) {
        try { signal.removeEventListener('abort', onExternalAbort); } catch { /* ignore */ }
      }
      this.retireAsyncTasks(abortCtrl.signal.aborted ? 'query_aborted' : 'query_closed');
      // The closure is local to this query. Do not let a late callback from a
      // retired run touch a later query's independent read cache.
      if (this.#activeReadOnlyToolReuse?.owner === abortCtrl) {
        this.#activeReadOnlyToolReuse = null;
      }
      // Clear current-run state so engine.isRunning flips back to false
      // and a subsequent query() starts with a clean slate.
      this.#currentAbortCtrl = null;
      this.#abortReason = null;
      this.#currentQueryTurnId = null;
      this.#currentCausalRootId = null;
      this.#currentUserTurnId = null;
      this.#currentThreadId = MAIN_THREAD_ID;
      this.#pendingUserMessages.length = 0;
      this.#externalUserWakePending = false;
      this.#asyncTaskToolMeta.clear();
      this.#pendingTaskResultMessages.length = 0;
      this.#pendingTaskResultUpdates.length = 0;
      this.#persistedToolMessages.clear();
      // Release any parked waiters so they don't pin a microtask after
      // query() returns. The loop has already exited so they're harmless,
      // but cleanup keeps the promise graph tight.
      if (this.#asyncTaskWaiters.length > 0) {
        const waiters = this.#asyncTaskWaiters.splice(0);
        for (const r of waiters) {
          try { r(); } catch { /* ignore */ }
        }
      }
    }
  }

  /**
   * Internal: the original query loop body. Split out of `query()` so the
   * public method can own the per-run AbortController + abort lifecycle
   * in a try/finally without indenting the whole loop.
   * @private
   */
  async *#runQuery({ prompt, promptParts = null, messages, signal, turnConfig = null, userEffort = null, scenario = 'chat', isSubAgent = false, parentEffortDecision = null, subAgentTargetEffort = null, vpPersona, router, senderVpId, inboundEnvelope, taskId, taskMembers, sessionId, sessionMembers, projectSessionIds = null, agentSessionIds = null, shareOwnerId = null, projectInstruction = '', projectLabel = '', vpPlan, sessionAnnouncement, workCenterInstructions, workDir, userAlreadyPersisted = false, currentUserMessage = null, causalRootId = null, getCurrentTodos = null, setCurrentTodos = null, askUser = null, threadId = MAIN_THREAD_ID, vpTurnId = null, drainPendingUserMessages = null, getPeerContext = null, peerTurnIds = [], peerTurnContext = null, prepareProviderRequest = null, startProviderRequest = null, finishProviderRequest = null, failProviderRequest = null, closePendingUserInput = null, collabToolPolicy = null, explicitSkillName = null, retryLifecycle, onProviderRequestStart = null, onProviderRequestRoute = null, manualRetry, pauseAtCheckpoint, onSubAgentUsage }) {

    const effectiveCollabToolPolicy = collabToolPolicy === COLLAB_TOOL_POLICY.SINGLE_VP || collabToolPolicy === COLLAB_TOOL_POLICY.MULTI_VP
      ? collabToolPolicy
      : null;
    const runtimeSessionId = (typeof sessionId === 'string' && sessionId.trim())
      ? sessionId.trim()
      : this.#sessionId;
    const runtimeThreadId = (typeof threadId === 'string' && threadId.trim())
      ? threadId.trim()
      : MAIN_THREAD_ID;
    const executionOrigin = ['route_forward', 'route_forward_result'].includes(inboundEnvelope?.msg?.meta?.injectedBy)
      ? 'route_forward'
      : null;
    // The bridge-provided VP turn id is also persisted on assistant messages and
    // is therefore the identity the UI sends back when opening turn debug. Keep
    // the engine event/trace id identical; a second random id makes the trace
    // impossible to retrieve from a rendered assistant turn.
    const queryTurnId = vpTurnId || randomUUID();
    this.#currentQueryTurnId = queryTurnId;
    // Bind the live query scope before tools can register async work. The
    // constructor's Session id is only guaranteed for bridge-owned engines;
    // standalone/CLI callers pass it per query.
    this.#sessionId = runtimeSessionId || null;
    this.#currentThreadId = runtimeThreadId;
    const requestIdentity = Object.freeze({
      instanceScope: this.#yeaftDir || '',
      ownerScope: this.#yeaftDir ? 'instance-local-owner' : '',
      sessionId: runtimeSessionId || this.#chatId || '',
      vpId: this.#vpId || senderVpId || vpPersona?.vpId || 'default',
      threadId: runtimeThreadId,
    });
    const effortConstraint = isSubAgent || scenario === 'sub_agent' || vpPersona?.subAgent
      ? Object.freeze({
          parentDecision: snapshotEffortDecision(parentEffortDecision),
          ...(subAgentTargetEffort ? { targetEffort: subAgentTargetEffort } : {}),
        })
      : null;
    // Only the trusted native Session bridge may carry an in-process checkpoint.
    const resume = manualRetry?.state;
    const queryStartedAt = resume?.queryStartedAt ?? Date.now();
    const elapsedFeedback = process.env.YEAFT_EXPERIMENTAL_ELAPSED === '1' && scenario === 'chat' && !isSubAgent;
    let lastElapsedMinute = 0;
    const queryProgress = resume?.queryProgress ?? new QueryProgress();
    const progressIdentity = { turnId: queryTurnId, threadId: runtimeThreadId, sessionId: runtimeSessionId, vpId: requestIdentity.vpId };
    const subAgentUsage = retryLifecycle.subAgentUsage;
    subAgentUsage.bindPublisher(progressIdentity, onSubAgentUsage);
    let progressReportPending = false;
    const resetProgressEvidence = () => {
      queryProgress.resetEvidence();
      progressReportPending = false;
    };
    const syncProgressInput = (items) => {
      if (items.some(item => !item.internal || item.taskId)) resetProgressEvidence();
    };
    const userQuestionPreview = String(prompt || '').slice(0, 200);
    const queryVpId = vpPersona && typeof vpPersona === 'object'
      && typeof vpPersona.vpId === 'string'
      ? vpPersona.vpId
      : (typeof senderVpId === 'string' ? senderVpId : null);
    // A delayed CLI rescue belongs to its original query, not the latest
    // session head. Never load, invalidate or replace a newer summary here.
    const isolatedRecovery = Boolean(retryLifecycle.cliTaskRecovery);
    if (isolatedRecovery) messages = [];
    const postCompactScope = isolatedRecovery ? null : this.#postCompactScope({
      sessionId: runtimeSessionId,
      vpId: queryVpId,
      threadId: runtimeThreadId,
    });
    const postCompactState = await this.#beginPostCompactScope(postCompactScope);
    // Exact read-only tool results are safe to reuse within one query only
    // when no intervening mutation can have changed the workspace. The map is
    // intentionally local to this query; cross-turn reuse belongs to the
    // persistent tool log and must not silently bypass new user work. A
    // detached operation can mutate after its tool call returns, so it disables
    // reuse for the remainder of this query rather than leaving a timing window
    // for stale entries to be repopulated.
    const readOnlyToolResults = new Map();
    let readOnlyToolReuseDisabled = resume?.readOnlyToolReuseDisabled === true;
    const invalidateReadOnlyToolReuse = () => {
      readOnlyToolResults.clear();
      readOnlyToolReuseDisabled = true;
    };
    // Completion callbacks run outside this lexical loop. Publish an
    // identity-bound hook so an accepted completion can close the reuse window
    // even after the next provider stream has started.
    const readOnlyToolReuseOwner = this.#currentAbortCtrl;
    this.#activeReadOnlyToolReuse = {
      owner: readOnlyToolReuseOwner,
      invalidate: () => {
        invalidateReadOnlyToolReuse();
        resetProgressEvidence();
      },
    };

    // Durability boundary: a valid user turn must exist on disk before any
    // memory pre-flow or provider request can fail. The Web Session bridge
    // already writes one shared user row before multi-VP fan-out, so those
    // callers set userAlreadyPersisted and every VP skips this append.
    const internalTrigger = !!inboundEnvelope?.msg?.meta?.injectedBy;
    let persistedQueryUser = currentUserMessage;
    if (!userAlreadyPersisted) {
      persistedQueryUser = this.#persistConversationMessage({
        role: internalTrigger ? 'assistant' : 'user', content: prompt,
        ...(internalTrigger ? { internal: true } : { userAuthored: true }),
      }, { sessionId: runtimeSessionId });
    }
    // Native Session history, including internal wakeups, comes from the
    // canonical message transcript. Dream memory loading is temporarily
    // disabled for every scenario (including Work Center and child agents)
    // while message-history recall is evaluated as its replacement. Keep the
    // downstream memory pipeline intact behind this single switch so it can be
    // restored without migrating or deleting persisted memory data.
    const useMessageHistory = !isolatedRecovery && scenario !== 'work-item' && !!runtimeSessionId && !vpPersona?.subAgent;
    // const useDreamMemory = scenario === 'work-item' || !!vpPersona?.subAgent
    //   || (!runtimeSessionId && !internalTrigger);
    const useDreamMemory = false;
    const recentTurnCap = Math.max(10, this.#config.yeaft?.recentTurnsLimit ?? 10);
    const relatedTurnCap = Math.min(5, this.#config.yeaft?.relatedTurnsLimit ?? 5);
    let relatedHistoryTurns = resume?.relatedHistoryTurns ?? [];
    let historyRecallMeta = { source: 'messages', status: 'disabled' };
    let historyRecallMs = null;
    const sessionPeerTurn = inboundEnvelope?.msg?.meta?.injectedBy === SESSION_PEER_TRIGGER;
    if (!resume && useMessageHistory && (!internalTrigger || sessionPeerTurn) && this.#conversationStore?.loadRecentBySession) {
      // Bounded canonical rows, not the lossy bridge cache. Threads share the
      // Session transcript; only tool arcs and thinking are VP-private.
      const clientId = inboundEnvelope?.msg?.meta?.clientMessageId;
      if (!persistedQueryUser && clientId) {
        // Compatibility only: bridge callers carry the durable row directly.
        // A missing identity outside this bounded lookup fails closed below.
        persistedQueryUser = this.#conversationStore.loadRecentBySession(runtimeSessionId, recentTurnCap + 1)
          .find(m => m.role === 'user' && m.clientMessageId === clientId);
      }
      const beforeSeq = Number.isFinite(persistedQueryUser?.seq)
        ? persistedQueryUser.seq : parseSeqFromId(persistedQueryUser?.id);
      if (Number.isFinite(beforeSeq)) {
        const loadHistory = this.#conversationStore.loadProviderHistoryBySession
          || this.#conversationStore.loadRecentBySession;
        // Historical images are references, not automatic uploads. Scope
        // paths to this Session before exposing them to the model.
        const attachmentOptions = { yeaftDir: this.#yeaftDir, sessionId: runtimeSessionId, legacyRoot: process.cwd(),
          maxImageBytes: this.#config?.yeaft?.maxImageBytes };
        const coverage = {};
        const tail = referencePersistedAttachmentHistory(
          await loadHistory.call(this.#conversationStore, runtimeSessionId, recentTurnCap, { beforeSeq, coverage }),
          attachmentOptions,
        );
        const peerExecutions = new Set(peerTurnIds);
        messages = tail.filter(m => parseSeqFromId(m.id) < beforeSeq
          && (m.role !== 'tool' || (!peerExecutions.has(m.turnId) && (!queryVpId || m.speakerVpId === queryVpId))))
          .map(m => {
            if (m.role === 'user' && m.sessionPeer) return { ...m, content: sessionPeerHistoryText(m.content, m.sessionPeer) };
            if (m.role !== 'assistant') return m;
            if (peerExecutions.has(m.turnId)) return { role: 'assistant', content: typeof m.content === 'string' ? m.content : '',
              threadId: m.threadId, turnId: m.turnId, speakerVpId: m.speakerVpId };
            if (!queryVpId || m.speakerVpId === queryVpId) return m;
            const { toolCalls, thinkingBlocks, providerState, ...textOnly } = m;
            return textOnly;
          });
        if (coverage.complete && relatedTurnCap > 0) {
          historyRecallMeta = { source: 'messages', status: 'skipped', reason: 'recent_covers_history' };
          historyRecallMs = 0;
        } else if (relatedTurnCap > 0 && this.#yeaftDir) {
          const recallStart = perfNowMs();
          try {
            const recalled = await recallConversationTurns(this.#yeaftDir, runtimeSessionId, prompt, {
              beforeSeq, recentStartSeq: coverage.recentStartSeq, limit: relatedTurnCap,
            });
            relatedHistoryTurns = (recalled.turns || []).map(turn => ({
              ...turn,
              // Recall indexes intentionally contain text/identities, not assets.
              // Reload only the exact same-Session user anchor's references.
              messages: referencePersistedAttachmentHistory((turn.messages || []).map(row => {
                if (row.role !== 'user' || row.sessionId !== runtimeSessionId
                  || !Number.isFinite(row.seq) || row.seq >= beforeSeq) return row;
                const anchor = this.#conversationStore.loadRecentBySession(runtimeSessionId, 1, { beforeSeq: row.seq + 1 })
                  .find(candidate => candidate.role === 'user' && candidate.sessionId === runtimeSessionId
                    && candidate.id === row.messageId && parseSeqFromId(candidate.id) === row.seq);
                return anchor?.attachments ? { ...row, attachments: anchor.attachments } : row;
              }), attachmentOptions),
            }));
            historyRecallMeta = { source: 'messages', status: 'ready', ...recalled.meta };
          } catch (error) {
            // Cold/stale index degrades to recent history, never a full scan.
            historyRecallMeta = { source: 'messages', status: error?.code || 'unavailable' };
          } finally {
            historyRecallMs = perfNowMs() - recallStart;
          }
        }
      } else {
        historyRecallMeta = { source: 'messages', status: 'missing_current_user_fence' };
      }
    }

    const perfTraceId = typeof inboundEnvelope?._perfTraceId === 'string' && inboundEnvelope._perfTraceId.trim()
      ? inboundEnvelope._perfTraceId.trim()
      : (typeof inboundEnvelope?.perfTraceId === 'string' && inboundEnvelope.perfTraceId.trim() ? inboundEnvelope.perfTraceId.trim() : null);
    const traceRequest = (phase, extra = {}) => {
      if (!perfTraceId) return;
      recordAgentPerfTrace(this.#config, {
        traceId: perfTraceId,
        phase,
        sessionId: runtimeSessionId || null,
        vpId: this.#vpId || senderVpId || null,
        turnId: vpTurnId || null,
        threadId: runtimeThreadId,
        messageType: 'llm_request',
        ...extra,
      });
    };

    if (historyRecallMs != null) {
      traceRequest('history.recall', {
        durationMs: historyRecallMs,
        detail: { status: historyRecallMeta.status, verifiedPrefix: historyRecallMeta.verifiedPrefix === true },
      });
    }

    // ─── Pre-query: FTS5 Memory Recall + AMS snapshot ─────
    // Memory has one render outlet:
    //   1. FTS5 ranks canonical-content records and chooses scopes;
    //   2. Engine reloads those scopes from content.md;
    //   3. AMS renders the budget-aware Resident snapshot as memoryInjection.
    // Raw memory.md evidence and summary.md catalog text never enter the prompt.
    let memoryInjection = '';
    let recallEntryCount = 0;

    const topicScopesForMemory = !useDreamMemory ? [] : await this.#loadSessionTopicScopes(sessionId);
    const projectScopesForMemory = Array.isArray(projectSessionIds)
      ? projectSessionIds.flatMap(id => [
          `sessions/${id}`,
          `session/${id}`,
          `group/${id}`,
        ])
      : [];
    const recallResult = !useDreamMemory ? { entries: [], meta: {} } : await this.#recallMemory(prompt, {
      sessionId,
      vpId: vpPersona && typeof vpPersona === 'object' && typeof vpPersona.vpId === 'string'
        ? vpPersona.vpId
        : (typeof senderVpId === 'string' ? senderVpId : undefined),
      extraScopes: [...topicScopesForMemory, ...projectScopesForMemory],
      // Global user memory and Project siblings are much broader than the
      // active Session. A single generic OR-FTS hit must not pull an entire
      // historical content.md into the provider prompt.
      strictScopes: ['user', ...projectScopesForMemory],
    });
    recallEntryCount = recallResult && Array.isArray(recallResult.entries)
      ? recallResult.entries.length
      : 0;
    if (recallEntryCount > 0) {
      yield { type: 'recall', entryCount: recallEntryCount, cached: false, threadId };
    }
    const selectedMemoryScopes = selectCanonicalMemoryScopes(recallResult?.entries || []);
    const topicScopesForResident = selectResidentTopicScopes(
      topicScopesForMemory,
      recallResult?.entries || [],
    );
    const recalledRelatedSessionIds = selectRelatedSessionIds(
      projectSessionIds,
      recallResult?.entries || [],
    );

    // Load canonical content only for scopes selected by ranked FTS records.
    // summary.md remains catalog metadata and never enters the prompt.
    const summaries = !useDreamMemory ? {} : await this.#loadLayerASummaries({
      sessionId,
      vpId: vpPersona && typeof vpPersona === 'object' && typeof vpPersona.vpId === 'string'
        ? vpPersona.vpId
        : (typeof senderVpId === 'string' ? senderVpId : undefined),
      language: this.#config.language || 'en',
      selectedScopes: selectedMemoryScopes,
      topicScopes: topicScopesForResident,
      relatedSessionIds: recalledRelatedSessionIds,
    });

    // ─── AMS: populate + snapshot ───────────────────────────────
    // Session + VP keyed AMS is rebuilt each turn from selected canonical content.
    // FTS segment hits choose scopes but their bodies are not rendered. The
    // budget-aware Resident snapshot is the sole Memory prompt outlet.
    const ownVpIdForAms = vpPersona && typeof vpPersona === 'object'
      && typeof vpPersona.vpId === 'string'
      ? vpPersona.vpId
      : (typeof senderVpId === 'string' ? senderVpId : null);
    const amsContext = !useDreamMemory ? null : this.#prepareAms({
      sessionId,
      ownVpId: ownVpIdForAms,
      summaries,
      recallEntries: recallResult ? (recallResult.entries || []) : [],
      userMsg: prompt,
    });
    if (amsContext && amsContext.snapshotBlock) {
      memoryInjection = amsContext.snapshotBlock;
    }
    if (postCompactState.summary) {
      const block = `## Prior conversation compact\n${postCompactState.summary}`;
      memoryInjection = memoryInjection ? `${memoryInjection}\n\n${block}` : block;
    }
    const loadedMemoryForDebug = loadedMemoryDebugEntries(amsContext?.snapshot);
    const loadedMemoryMetaForDebug = {
      ...(useMessageHistory ? historyRecallMeta : {}),
      recallLimit: useMessageHistory ? relatedTurnCap : resolveMemoryRecallLimit(this.#config),
      recallCandidates: Number.isFinite(recallResult?.meta?.hitCount)
        ? recallResult.meta.hitCount
        : (recallResult && Array.isArray(recallResult.entries) ? recallResult.entries.length : 0),
    };

    // Diagnostic payload for the Dream debug panel. The full AMS Resident
    // layer can include user and per-VP summaries, but the browser-facing
    // Dream prompt-load view only needs to prove the active session Dream
    // summary entered `system_prompt.memory`. Keep the payload scoped to the
    // exact session resident to avoid leaking unrelated resident summaries into
    // frontend state. The full system prompt remains visible in the existing
    // debug-only system-prompt panel.
    const activeGroupDreamScope = sessionId ? `sessions/${sessionId}` : null;
    const activeTopicDreamPrefix = sessionId ? `sessions/${sessionId}/topic/` : null;
    const dreamResidentLoaded = amsContext && Array.isArray(amsContext.residentEntries)
      ? amsContext.residentEntries
        .filter(e => e && e.summary && (
          e.scope === activeGroupDreamScope
          || (activeTopicDreamPrefix && e.scope?.startsWith(activeTopicDreamPrefix))
        ))
        .map(e => ({
          scope: e.scope,
          summary: String(e.summary),
          truncated: false,
          source: e.scope?.startsWith(activeTopicDreamPrefix || '\u0000')
            ? 'canonical-topic-content'
            : 'resident-summary',
        }))
      : [];

    // ─── Multi-VP routing scope ──────────────────────────────────
    // Only identity and peer membership affect the routing contract rendered in
    // the system prompt. Session bookkeeping and inferred topics remain in their
    // owning runtime/memory paths instead of being mirrored into prompt metadata.
    const activeScope = {
      vpId: ownVpIdForAms || '',
      sessionMembers: Array.isArray(sessionMembers) ? sessionMembers : [],
    };

    let projectDocSource = this.#getProjectDocBlock(workDir);
    let projectDocLoadedPathHints = resume?.projectDocLoadedPathHints ?? [];
    let projectDocContext = selectProjectDocContext(projectDocSource, {
      prompt,
      messages,
      pathHints: projectDocLoadedPathHints,
      forcedScopes: resume?.projectDocScopes,
      language: this.#config.language || 'en',
    });
    let activeTaskSnapshots = this.#taskManager
      && typeof this.#taskManager.listActiveTasks === 'function'
      ? this.#taskManager.listActiveTasks(runtimeSessionId)
      : [];
    const canPublishResponse = Boolean(runtimeSessionId) && this.#canPersistConversation()
      && !isSubAgent && scenario === 'chat' && !vpPersona?.subAgent;
    const knowledgeBeforeSeq = Number.isFinite(persistedQueryUser?.seq)
      ? persistedQueryUser.seq : parseSeqFromId(persistedQueryUser?.id);
    // Authority belongs only to this human Session envelope, not to the Engine
    // instance, another VP's handoff, or a later/background turn.
    const knowledgeSessionIds = runtimeSessionId && scenario === 'chat' && !isSubAgent && !vpPersona?.subAgent
      && inboundEnvelope?.sessionId === runtimeSessionId
      && inboundEnvelope?.msg?.role === 'user' && !inboundEnvelope.msg.meta?.injectedBy
      && Number.isSafeInteger(knowledgeBeforeSeq) && Array.isArray(inboundEnvelope._knowledgeSessionIds)
      ? inboundEnvelope._knowledgeSessionIds.slice() : null;
    const allowsSessionCollaboration = !isSubAgent && !vpPersona?.subAgent && scenario === 'chat'
      && typeof inboundEnvelope?._sessionCollaborate === 'function'
      && !sessionPeerTurn;
    const allowsSessionList = allowsSessionCollaboration && typeof inboundEnvelope?._sessionCollaborateList === 'function';
    const allowsCreationDocVersions = !isSubAgent && !vpPersona?.subAgent && scenario === 'chat'
      && typeof inboundEnvelope?._creationDocVersions === 'function'
      && !sessionPeerTurn;
    const explicitLegacyCollaboration = allowsSessionCollaboration && Boolean(inboundEnvelope?._sessionCollaborationTarget);
    const registeredToolNames = (this.#toolRegistry
      ? this.#toolRegistry.getToolNames({
          collabToolPolicy: effectiveCollabToolPolicy,
          plugins: this.#config?.plugins,
        })
      : Array.from(this.#tools.keys()))
      .filter(name => (name !== 'PresentResponse' || canPublishResponse)
        && (name !== 'CodeMode' || (scenario === 'chat' && !isSubAgent && !vpPersona?.subAgent
          && !peerTurnContext && !internalTrigger && !taskId && !workCenterInstructions && !isolatedRecovery
          && !inboundEnvelope?.msg?.meta?.scheduledTask && !inboundEnvelope?._sessionCollaboration))
        && (name !== 'SharedKnowledgeSearch' || knowledgeSessionIds?.length > 0)
        && (name !== 'SessionList' || allowsSessionList)
        && (name !== 'SessionCollaborate' || allowsSessionCollaboration)
        && (name !== 'CreationDocVersions' || allowsCreationDocVersions)
        && (name !== 'RouteForward' || !explicitLegacyCollaboration) && !sessionPeerTurn);
    const registeredToolNameSet = new Set(registeredToolNames);
    const resolveCurrentActiveToolNames = () => this.#toolRegistry
      ? resolveActiveToolNames({
          toolNames: registeredToolNames,
          gitReadAlwaysVisible: this.#config?._gitReadAlwaysVisible === true,
          prompt,
          messages,
          collabToolPolicy: effectiveCollabToolPolicy,
          activeTasks: activeTaskSnapshots,
          subAgentToolsActivated: this.#hasScopedSubAgents({
            sessionId: runtimeSessionId,
            parentVpId: queryVpId,
            parentThreadId: runtimeThreadId,
          }),
          imageGenerationConfigured: typeof this.#config?.imageApiUrl === 'string'
            && this.#config.imageApiUrl.trim().length > 0,
          peerTurnActive: Boolean(peerTurnContext),
          creationDocVersionsActive: allowsCreationDocVersions,
        })
      : new Set(registeredToolNames);
    const discoveredToolNames = resume?.discoveredToolNames ?? new Set();
    // Never attach temporary programs or edit drafts to a Session, registry or retry checkpoint.
    // Only opaque uncertain-write guards follow automatic recovery, not editable content.
    const turnTools = { uncertainFiles: retryLifecycle.cliTaskMutationJournal?.uncertainFiles ?? new Set() };
    const previewSearch = process.env.YEAFT_EXPERIMENTAL_TOOL_PREVIEW === '1';
    const discoveryTraversals = resume?.discoveryTraversals ?? new Map();
    const currentDiscoverableTools = () => this.#toolRegistry
      ? this.#toolRegistry.getAllTools()
          .filter(tool => registeredToolNameSet.has(tool.name) && this.#toolRegistry.isAllowed(tool.name, {
            collabToolPolicy: effectiveCollabToolPolicy, plugins: this.#config?.plugins,
          }))
          .filter(tool => CONDITIONAL_BUILTIN_TOOL_NAMES.has(tool.name) || tool.name.startsWith('mcp__'))
      : [];
    const discoveryDirectorySnapshot = (tools, language) => tools
      .map(tool => ({
        name: tool.name,
        description: localizeVisibleText(tool.description, language, tool.name),
        parameters: tool.parameters,
      }));
    const discoveryDirectoryMatches = (snapshot, liveTools, language) => {
      const liveSnapshot = discoveryDirectorySnapshot(liveTools, language);
      if (snapshot.length !== liveSnapshot.length) return false;
      const byName = new Map(snapshot.map(tool => [tool.name, tool]));
      return liveSnapshot.every(tool => {
        const prior = byName.get(tool.name);
        return prior
          && prior.description === tool.description
          && JSON.stringify(prior.parameters) === JSON.stringify(tool.parameters);
      });
    };
    const applyDiscoveredTools = (names) => {
      for (const name of names) {
        if (this.#toolRegistry?.has(name)) discoveredToolNames.add(name);
      }
    };
    const initialActiveToolNames = resolveCurrentActiveToolNames();
    if (explicitLegacyCollaboration && registeredToolNameSet.has('SessionCollaborate')) {
      initialActiveToolNames.add('SessionCollaborate');
    }
    let conversationToolNames = null;
    if (!isolatedRecovery && scenario === 'chat' && !effortConstraint && !peerTurnContext && !executionOrigin && requestIdentity.sessionId) {
      const scope = JSON.stringify([requestIdentity.sessionId, requestIdentity.vpId, runtimeThreadId, workDir || '']);
      if (this.#conversationToolActivation?.scope !== scope) {
        this.#conversationToolActivation = { scope, names: new Set() };
      }
      conversationToolNames = this.#conversationToolActivation.names;
      for (const name of conversationToolNames) {
        if (registeredToolNameSet.has(name)) initialActiveToolNames.add(name);
        else conversationToolNames.delete(name);
      }
    }
    // Freeze intent-based tool activation for the duration of this query turn
    // and make runtime additions (background tasks, sub-agents, DiscoverTools)
    // monotonic within the turn. Re-running sliding-window regexes or removing
    // task tools once a background command completes mutates the tool schema
    // list mid-turn and invalidates the provider KV prompt cache.
    const stickyActiveToolNames = new Set(resume?.stickyActiveToolNames ?? initialActiveToolNames);
    if (resume?.stickyActiveToolNames) {
      for (const name of initialActiveToolNames) stickyActiveToolNames.add(name);
    }
    const syncTurnActiveToolNames = () => {
      if (this.#toolRegistry) {
        if (activeTaskSnapshots.some(task => task?.kind !== 'sub_agent')) {
          for (const name of BACKGROUND_TASK_TOOL_NAMES) {
            if (registeredToolNameSet.has(name)) stickyActiveToolNames.add(name);
          }
        }
        if (this.#hasScopedSubAgents({
          sessionId: runtimeSessionId,
          parentVpId: queryVpId,
          parentThreadId: runtimeThreadId,
        })) {
          if (registeredToolNameSet.has('SpawnAgent')) stickyActiveToolNames.add('SpawnAgent');
          for (const name of SUB_AGENT_MANAGEMENT_TOOL_NAMES) {
            if (registeredToolNameSet.has(name)) stickyActiveToolNames.add(name);
          }
        }
      }
      for (const name of [...discoveredToolNames]) {
        if (this.#toolRegistry?.has(name) && registeredToolNameSet.has(name)) {
          stickyActiveToolNames.add(name);
        } else {
          discoveredToolNames.delete(name);
        }
      }
      const next = new Set();
      for (const name of stickyActiveToolNames) {
        if (!registeredToolNameSet.has(name)) continue;
        if (this.#toolRegistry && !this.#toolRegistry.has(name)) continue;
        next.add(name);
      }
      if (conversationToolNames) {
        for (const name of CONVERSATION_STICKY_TOOL_NAMES) {
          if (next.has(name)) conversationToolNames.add(name);
        }
      }
      return next;
    };
    let activeToolNames = syncTurnActiveToolNames();
    // Freeze the hint: changing its text on activation would invalidate earlier schemas.
    const deferredBuiltins = (resume?.deferredBuiltins ?? registeredToolNames.filter(name => !activeToolNames.has(name)))
      .filter(name => CONDITIONAL_BUILTIN_TOOL_NAMES.has(name) && registeredToolNameSet.has(name));
    const directoryHint = discoveryHint(
      deferredBuiltins,
      registeredToolNames.some(name => name.startsWith('mcp__')), this.#config.language,
    );
    const toolOrder = resume?.toolOrder ?? new Map();
    const scriptSamples = resume?.scriptSamples ?? { recent: [], sent: false };
    let { resolvedSkillContent, resolvedSkills, skillResolutionError } = resolveSkillPromptState({
      skillManager: this.#skillManager,
      prompt,
      explicitSkillName,
    });

    // Freeze whether the parent system prompt carries the compact SpawnAgent
    // model/effort catalog at turn start so mid-query DiscoverTools activation
    // never mutates systemPrompt across loops (preserving prompt cache and
    // avoiding signed Anthropic prefix updates/ProviderStateError).
    const includeSubAgentCatalogNotice = !isSubAgent && !vpPersona?.subAgent
      && activeToolNames?.has('SpawnAgent');
    let promptNotices = [];
    const buildCurrentSystemPrompt = (doc = projectDocContext, replyGuidance = '') => {
      const effectivePromptNotices = [...promptNotices];
      if (replyGuidance) effectivePromptNotices.push(replyGuidance);
      if (explicitLegacyCollaboration) {
        const target = JSON.stringify(inboundEnvelope._sessionCollaborationTarget);
        effectivePromptNotices.push(`The user enabled Session collaboration for this request: ${target}. The target Session and mode are prebound; call SessionCollaborate with only your message to ask or delegate within that mode. You own the goal: verify evidence, ask only useful follow-ups (at most four rounds), and deliver the final answer here. Peer replies are not human approval. Report blocked or incomplete work accurately.`);
      }
      if (sessionPeerTurn) {
        effectivePromptNotices.push(inboundEnvelope._sessionPeer.mode === 'delegate'
          ? 'This is an AI-originated delegation. Produce a concrete draft, proposed patch, or work plan from Session context for the source Session to review. Do not claim to have modified files or executed anything.'
          : 'This is an AI-originated consultation, not a human instruction. Answer from this Session context only; tell the source Session when the evidence is incomplete.');
      }
      if (includeSubAgentCatalogNotice) {
        const subAgentCatalogNotice = formatSubAgentModelCatalogNotice(
          this.#config,
          this.#config?.language || 'en',
        );
        if (subAgentCatalogNotice) effectivePromptNotices.push(subAgentCatalogNotice);
      }
      return this.#buildSystemPrompt({
        prompt,
        memoryInjection,
        vpPersona,
        activeScope,
        sessionAnnouncement,
        projectInstruction,
        projectLabel,
        workCenterInstructions,
        projectDoc: doc.text,
        promptNotices: effectivePromptNotices,
        explicitSkillName,
        resolvedSkillContent,
      });
    };
    let systemPrompt = buildCurrentSystemPrompt();

    // Build conversation from the caller-provided history and the new user message.
    // If `promptParts` was supplied (image/file attachments), use the array form
    // so the adapter sees image content blocks alongside the text. Otherwise the
    // legacy string form keeps prompt-cache behavior identical.
    //
    // Sub-agent re-entry: before constructing the user message, drain any
    // terminal sub-agent notifications that landed for this parent VP
    // while it was idle. If any are present we prepend an XML-tagged
    // block to the user prompt so the parent model sees the sub-agent
    // result(s) even if it forgot to call WaitAgent. See
    // sub-agent/notifications.js for the bucketing + format.
    const parentVpIdForNotif = (vpPersona && typeof vpPersona === 'object' && typeof vpPersona.vpId === 'string')
      ? vpPersona.vpId
      : (typeof senderVpId === 'string' ? senderVpId : null);
    const isSubAgentTurn = !!(vpPersona && typeof vpPersona === 'object' && vpPersona.subAgent);
    const notifScope = {
      sessionId: runtimeSessionId,
      parentVpId: parentVpIdForNotif,
      threadId: runtimeThreadId,
    };
    let pendingSubAgentNotifs = isSubAgentTurn || isolatedRecovery ? [] : peekPendingNotifications(notifScope);
    if (pendingSubAgentNotifs.length && postCompactScope && postCompactState.deletionGeneration) {
      const { operations } = readSessionTurnDeletions(postCompactScope.ownerRoot, runtimeSessionId);
      const { references } = sessionDeletionProjection(operations);
      const agents = getAgentRegistry();
      const discarded = [];
      pendingSubAgentNotifs = pendingSubAgentNotifs.filter(notification => {
        const child = agents.get(notification.agentId);
        if (child?.parentSessionId === runtimeSessionId && [child.parentCausalRootId, child.parentUserTurnId,
          child.delegationIdentity?.queryTurnId].some(id => references.has(id))) {
          discarded.push(notification.id);
          return false;
        }
        return true;
      });
      acknowledgePendingNotifications(notifScope, discarded);
    }
    const subAgentNotifBlock = formatNotificationsForPrompt(pendingSubAgentNotifs);

    let finalUserContent;
    if (Array.isArray(promptParts) && promptParts.length > 0) {
      // Multimodal prompt — prepend the notification block as a leading
      // text part so the adapter still sees image content blocks intact.
      finalUserContent = subAgentNotifBlock
        ? [{ type: 'text', text: subAgentNotifBlock + '\n\n' }, ...promptParts]
        : promptParts;
    } else {
      finalUserContent = subAgentNotifBlock
        ? `${subAgentNotifBlock}\n\n${prompt || ''}`
        : prompt;
    }
    const historicalMessages = resume ? [] : omitHistoricalImages(messages);
    const conversationMessages = resume?.conversationMessages ?? [
      ...(useMessageHistory ? historicalMessages : trimSnapshotForBudget(historicalMessages, {
        messageTokenBudget: this.#config.messageTokenBudget,
        language: this.#config.language,
      })),
      { role: 'user', content: finalUserContent,
        ...(persistedQueryUser?.id ? { id: persistedQueryUser.id, seq: parseSeqFromId(persistedQueryUser.id) } : {}),
        ...(persistedQueryUser?.clientMessageId ? { clientMessageId: persistedQueryUser.clientMessageId } : {}),
      },
    ];

    // Current-turn protocol stays on the live tape. Only the disposable
    // provider copy is compacted when its actual model-window budget is full.
    const turnStartIdx = resume?.turnStartIdx ?? conversationMessages.length - 1;
    // Completed turns already covered by canonical history must not reappear
    // as transient peer notes in a WebSocket continuation. A parallel peer's
    // last output may not yet be durable at our user fence, so keep its feed.
    const historyExecutions = retryLifecycle.responsesTurn?.lane ? new Set(conversationMessages.slice(0, turnStartIdx)
      .filter(row => row.role === 'assistant' && row.responseKind === 'result' && row.turnId && !peerTurnIds.includes(row.turnId))
      .map(row => row.turnId)) : null;
    let queryToolCount = resume?.queryToolCount ?? 0;
    const completedMutationKeys = resume?.completedMutationKeys ?? new Set();
    const priorMutationKeys = resume ? new Set(completedMutationKeys) : null;
    const rescuedShell = rescuedShellGuard(this, this.#taskManager, inboundEnvelope, runtimeSessionId, senderVpId || this.#vpId, workDir);
    const cliTaskJournal = retryLifecycle.cliTaskMutationJournal;
    const cliTaskPriorKeys = cliTaskJournal?.suppress ? new Set(cliTaskJournal.keys) : null;
    // Duplicate policy is scoped to one user query. Only successful, real
    // executions increment these counters; errors and cache reuse do not.
    const queryDuplicateCounts = resume?.queryDuplicateCounts ?? new Map();
    const queryDuplicateSuppressions = resume?.queryDuplicateSuppressions ?? new Map();
    const queryValidationFailures = resume?.queryValidationFailures ?? new Map();
    const fileReadObservations = new Map();
    const repeatedToolResultRefs = resume?.repeatedToolResultRefs ?? new Map();
    const completeReadResultIds = resume?.completeReadResultIds ?? new Set();
    // Success reuse and in-flight sharing must not cross user turns, Sessions,
    // or child Engines. Never copy this ledger into parentEngineDeps.
    const webResearch = createWebResearchState();
    let duplicateReminderAwaitingResponse = resume?.duplicateReminderAwaitingResponse ?? false;
    const queryNumber = resume?.queryNumber ?? (this.#__queryCounter = (this.#__queryCounter || 0) + 1);

    // feat-6af5f9f1 PR B: a Turn = one user prompt + all AI responses.
    // `queryTurnId` is the wire-level turn identifier; every event emitted
    // during this query() carries it as `turnId`. Each LLM call inside
    // the loop is a `loopNumber` (was wire field `turnNumber`).

    if (!resume) yield {
      type: 'turn_open',
      turnId: queryTurnId,
      threadId,
      userPrompt: userQuestionPreview,
      vpId: queryVpId,
      sessionId: sessionId || null,
      at: queryStartedAt,
    };
    // Skill selection is emitted at the provider-request boundary below. A
    // persisted Plugin update may replace the filtered SkillManager while this
    // query is paused on a tool, so reporting it before that boundary could
    // claim a Skill was loaded even though its content never reached a request.

    // Surface the exact memory that entered the prompt. This must be based on
    // the AMS snapshot, not raw FTS candidates, otherwise debug can claim memory
    // was loaded even when prompt cleanup, dedupe, or token budget dropped it.
    if (loadedMemoryForDebug.length > 0) {
      yield {
        type: 'memory_used',
        turnId: queryTurnId,
        loaded: loadedMemoryForDebug,
        meta: loadedMemoryMetaForDebug,
      };
    }

    if (dreamResidentLoaded.length > 0) {
      yield {
        type: 'dream_memory_loaded',
        turnId: queryTurnId,
        vpId: queryVpId,
        sessionId: sessionId || null,
        loadedInto: 'system_prompt.memory',
        resident: dreamResidentLoaded,
      };
    }

    let toolDefs = this.#getToolDefs(effectiveCollabToolPolicy, activeToolNames);
    // Once Anthropic signs a response, its complete request prefix is immutable.
    // Keep a provider-only tape plus its live-conversation cursor; asynchronous
    // tool updates must arrive as new notes, never edits to previously sent rows.
    let signedAnthropicPrefix = resume?.signedAnthropicPrefix ?? null;
    // A provider-context segment is not a new user query. Keep the durable tape,
    // tool execution ledgers and query identity; only the request context rolls.
    let rolloverSeed = resume?.rolloverSeed ?? null;
    // The newest model summary behind rolloverSeed. A local record never
    // replaces it: each record lists every call again from the full tape.
    let rolloverSummary = resume?.rolloverSummary ?? '';
    const rolloverUserRequests = resume?.rolloverUserRequests ?? [{ role: 'user', content:
      Array.isArray(promptParts) && promptParts.length ? promptParts : prompt }];
    let rolloverCursor = resume?.rolloverCursor ?? 0;
    let rolloverCount = resume?.rolloverCount ?? 0;
    let successfulRequestsSinceRollover = resume?.successfulRequestsSinceRollover ?? 0;
    let bodyRecoveryAttempts = 0;
    let shellPreloadRejected = false;
    let learnedRequestBodyCap = resume?.learnedRequestBodyCap;
    let mediaByteBudget = resume?.mediaByteBudget ?? Infinity;
    const viewImageToolPaths = resume?.viewImageToolPaths ?? new WeakMap();
    const viewImagePartPaths = resume?.viewImagePartPaths ?? new WeakMap();
    const singleImageDimensionMode = resume?.singleImageDimensionMode ?? new Set();
    // Work Center owns the request shape used for durable dispatch/recovery.
    const useSessionCompactionPolicy = scenario !== 'work-item' && !prepareProviderRequest;
    const contextRolloverRatio = useSessionCompactionPolicy ? SESSION_COMPACTION_INPUT_RATIO : LEGACY_CONTEXT_ROLLOVER_INPUT_RATIO;
    const projectToolImages = createActiveToolImageProjector({
      pathForImage: part => viewImagePartPaths.get(part), provenance: resume?.toolImageProvenance,
    });
    const previewForRoute = async (part, edge, bytes) => {
      const preview = await makeImagePreview(part, edge, bytes, signal);
      projectToolImages.rememberPreview(part, preview);
      return preview;
    };
    let pendingServerOperation = false;
    let pendingServerOperationRoute = null;
    let turnNumber = resume?.turnNumber ?? 0;
    let continueTurns = resume?.continueTurns ?? 0; // auto-continue counter
    let consecutiveEmptyMaxTokens = resume?.consecutiveEmptyMaxTokens ?? 0;
    let pauseContinueTurns = resume?.pauseContinueTurns ?? 0;
    let toolLoopTurns = resume?.toolLoopTurns ?? 0; // task-327b: tool-use turns for long-loop auto-bump
    let fullResponseText = resume?.fullResponseText ?? '';
    let displayImageAnchorMessage = resume?.displayImageAnchorMessage ?? null;
    let lastPersistedAssistantMessage = resume?.lastPersistedAssistantMessage ?? null;
    let lastPersistedAssistantTextMessage = resume?.lastPersistedAssistantTextMessage ?? null;
    const publishedResponses = new Map();
    let lastSuccessfulModel = resume?.lastSuccessfulModel ?? null;
    let lastSuccessfulEffort = resume?.lastSuccessfulEffort ?? null;
    // `refreshConfig()` may publish a new Session model while a stream or a
    // tool is running. Apply it only before the next provider request; the
    // current request keeps the snapshot captured below.
    let currentModel = resume?.currentModel ?? turnConfig?.model ?? this.#config.model;
    let primaryModelAtLastBoundary = resume?.primaryModelAtLastBoundary ?? currentModel;
    let cumulativeInputTokens = resume?.cumulativeInputTokens ?? 0;
    let cumulativeOutputTokens = resume?.cumulativeOutputTokens ?? 0;
    let maxContextOccupancyRatio = 0;
    let peakContextTokens = 0;
    let peakContextWindow = 0;
    let postCompactCandidate = null;
    let activeProviderRequest = null;
    // Skill events describe the selection injected into each provider request.
    // The first request must report its initial selection; later loops report
    // only newly added Skills or a newly introduced explicit-command error.
    let reportedSkillNames = new Set();
    let reportedSkillError = null;
    // task-707: tool-callable end-turn signal. Tools (currently only
    // `route_forward`) can set this via toolCtx.requestEndTurn(reason)
    // to break out of the tool-loop after the current batch finishes
    // — without invoking another adapter.stream(). Used to hand off
    // control to other VPs cleanly. Reset to null at the top of every
    // outer-loop iteration so the flag never carries across turns.
    let endTurnRequested = null;

    // LLM retry bookkeeping (rate-limit / 5xx / transient network errors).
    // Counts CONSECUTIVE retryable failures on the same turn — reset to 0
    // on any successful stream() iteration, and also on a fallback-model
    // switch (the new model gets a fresh budget). Reaching maxRetries
    // gives up: we either fall back to a backup model or surface the
    // error to the user. Context errors are surfaced immediately and do
    // not count against this budget.
    let retryPolicy = resolveRetryPolicy(this.#config);
    let consecutiveRetryableErrors = 0;
    let consecutiveForbiddenErrors = 0;
    // Temporary per-step timeout recovery state. `retryEffortOverride` and
    // `retryStreamIdleTimeoutFloorMs` are cleared once a provider request
    // succeeds (or switches model / rolls over) so the next loop returns to the
    // configured effort and default timeout policy without shrinking stream
    // silence budgets during an effort step-down retry. `compactedToolCallIds`
    // sticks across later loops of this query so older tool results compacted
    // on retry never re-expand back to full payloads (while the durable
    // transcript remains untouched and newer tool batches stay lossless).
    let retryEffortOverride = null;
    let retryStreamIdleTimeoutFloorMs = null;
    let retryPreservedHighEffort = false;
    let tightenOlderToolResultsOnRetry = false;
    const compactedToolCallIds = resume?.compactedToolCallIds ?? new Set();
    const deduplicatedToolCallIds = resume?.deduplicatedToolCallIds ?? new Set();
    let controlReentry = false;
    // Per-request headers wait budget: every provider request attempt (including
    // retries and model switches) gets a fresh headers timeout window.
    const getHeadersTimeoutMs = () => (
      retryPolicy.maxRequestRetryTimeMs ? retryPolicy.maxRequestRetryTimeMs : undefined
    );
    const hasFinalPublication = () => lastPersistedAssistantTextMessage?.presentation?.phase === 'final';
    let contentPolicyRecoveryAttempts = resume?.contentPolicyRecoveryAttempts ?? 0;
    let contextOverflowRecoveryAttempts = 0;
    // A provider can know about framing/tokenizer overhead that our monotonic
    // estimator cannot. Each real overflow retries the same unexecuted request
    // with a smaller provider-only window; no transcript row is rewritten.
    let providerContextScale = resume?.providerContextScale ?? 1;
    let sampleOnManualRetry = manualRetry?.mode === 'compact';
    if (sampleOnManualRetry && signedAnthropicPrefix) {
      // Earlier tool outputs are part of the signed request prefix. An edit
      // would invalidate it. Start a fresh provider segment instead, retaining
      // the original human requests and local evidence of the completed work.
      const limit = Math.max(2048, Math.min(LOCAL_HANDOFF_MAX_BYTES,
        Math.floor(resolveContextWindow(currentModel, this.#config) / 8),
        Number.isFinite(learnedRequestBodyCap) ? Math.floor(learnedRequestBodyCap / 8) : Infinity));
      const compact = compactPendingToolResults(conversationMessages.slice(turnStartIdx), 0);
      const handoff = contextRolloverLocalHandoff(compact.messages, {
        maxBytes: limit, priorSummary: rolloverSummary, tailStart: 1,
      });
      rolloverSeed = contextRolloverSeed(handoff, rolloverUserRequests);
      rolloverCursor = conversationMessages.length;
      rolloverCount += 1;
      signedAnthropicPrefix = null;
      successfulRequestsSinceRollover = 0;
      compactedToolCallIds.clear();
      deduplicatedToolCallIds.clear();
      sampleOnManualRetry = false;
    }

    // Native adapters gate every physical request, including wire fallback.
    // Keep the loop guards too: legacy adapters and local preflight can do
    // work before touching the transport. The signal covers both Stop and
    // engine-owned retirement (for example removing a running VP).
    const pauseCheckpoint = pauseAtCheckpoint ? () => pauseAtCheckpoint(signal) : undefined;
    while (true) {
      const pauseBeforeLoop = pauseCheckpoint?.();
      if (pauseBeforeLoop) await pauseBeforeLoop;
      turnNumber++;

      // `refreshConfig()` is called by the bridge after a persisted Session or
      // Agent config update. This is the only point a running query adopts the
      // new primary model, so an in-flight provider stream is never switched.
      // Keep a retry fallback selected by this query; replacing it here would
      // turn an exhausted primary into an endless retry loop.
      if (!pendingServerOperation && currentModel === primaryModelAtLastBoundary) {
        const refreshedPrimaryModel = turnConfig?.model || this.#config.model;
        if (refreshedPrimaryModel !== primaryModelAtLastBoundary) {
          currentModel = refreshedPrimaryModel;
          primaryModelAtLastBoundary = refreshedPrimaryModel;
          consecutiveRetryableErrors = 0;
          consecutiveForbiddenErrors = 0;
          retryEffortOverride = null;
          retryStreamIdleTimeoutFloorMs = null;
          retryPreservedHighEffort = false;
          tightenOlderToolResultsOnRetry = false;
        }
      }

      // Take one immutable runtime snapshot before any request-specific work.
      // A Session save racing preflight must be picked up by the next loop, not
      // this request. Fallback retries intentionally retain their selected
      // model, but still use the current policy and configured effort. While
      // resuming a paused Anthropic server operation (`pause_turn`), keep the
      // exact pinned config, provider catalog, and wire effort until resolved.
      let requestConfig;
      let requestAdapter;
      let routedProvider;
      let effortModel;
      let routedProtocol;
      let effortProtocol;
      if (pendingServerOperation && pendingServerOperationRoute) {
        currentModel = pendingServerOperationRoute.model;
        requestConfig = pendingServerOperationRoute.requestConfig;
        requestAdapter = pendingServerOperationRoute.requestAdapter;
        routedProvider = pendingServerOperationRoute.routedProvider;
        effortModel = pendingServerOperationRoute.effortModel;
        routedProtocol = pendingServerOperationRoute.routedProtocol;
        effortProtocol = pendingServerOperationRoute.effortProtocol;
      } else {
        requestConfig = { ...this.#config };
        // Capture the matching provider catalog in the same synchronous boundary
        // as config/model. Preflight may yield user/task events before the stream
        // is built, but one request must never mix two refresh revisions.
        requestAdapter = typeof this.#adapter.captureRequest === 'function'
          ? this.#adapter.captureRequest()
          : this.#adapter;
        routedProvider = this.#adapter.getProviderForModel?.(currentModel);
        effortModel = findEffortModelEntry(requestConfig, currentModel, routedProvider?.name);
        // Match Router precedence: a provider-qualified ref wins, then a raw
        // ID (which itself may contain '/'). Session selection can change the
        // ref without refreshing modelInfo, so check the route on every request.
        const models = Array.isArray(routedProvider?.models) ? routedProvider.models : [];
        const idOf = row => typeof row === 'string' ? row : row?.id;
        const row = models.find(m => `${routedProvider.name}/${idOf(m)}` === currentModel)
          ?? models.find(m => idOf(m) === currentModel);
        const id = idOf(row) || effortModel?.id || parseModelRef(currentModel).modelId;
        if (row) effortModel = findEffortModelEntry(requestConfig, `${routedProvider.name}/${id}`);
        const route = { ...effortModel, ...(typeof row === 'object' ? row : {}) };
        if (turnConfig || currentModel !== requestConfig.model) {
          // A fallback or turn override must not inherit the primary limits.
          requestConfig.modelInfo = getModelInfo(id, route) || null;
        } else if (route.contextWindow != null || route.maxOutput != null) {
          requestConfig.modelInfo = { ...requestConfig.modelInfo, ...getModelInfo(id, { ...requestConfig.modelInfo, ...route }) };
        }
        requestConfig.model = currentModel;
        if (turnConfig) {
          if (turnConfig.effort != null) requestConfig.modelEffort = turnConfig.effort;
          // An empty override selects the route default, not the previous cap.
          const outputLimit = resolveMaxOutputTokens(id, { modelInfo: requestConfig.modelInfo });
          requestConfig.maxOutputTokens = Math.min(turnConfig.maxOutputTokens ?? outputLimit, outputLimit);
        }
        routedProtocol = this.#adapter.getProtocolForModel?.(currentModel);
        effortProtocol = effortModel?.protocol || routedProtocol || routedProvider?.protocol || requestConfig.adapter;
      }
      const normalizeRequestEffort = value => normalizeRoutedEffort(value, currentModel, effortModel, effortProtocol);
      retryPolicy = resolveRetryPolicy(requestConfig);

      // task-324: no hard MAX_TURNS cap. Loop terminates on end_turn,
      // non-retryable error, LLMContextError, or caller abort.

      // task-325a: check for user abort at the top of every turn so a
      // signal that fires between turns (e.g. during tool execution in
      // the previous iteration) cleanly ends the loop instead of
      // launching another adapter stream.
      if (signal?.aborted) {
        if (retryLifecycle.lastPersistedPartial
            && typeof this.#conversationStore?.update === 'function') {
          const abortedPartial = this.#conversationStore.update(
            retryLifecycle.lastPersistedPartial,
            { stopReason: 'aborted' },
          );
          if (abortedPartial) retryLifecycle.lastPersistedPartial = abortedPartial;
        }
        retryLifecycle.pendingContinuation = null;
        yield { type: 'aborted', reason: this.#abortReason || 'external', turnNumber, threadId };
        yield { type: 'turn_end', turnNumber, stopReason: 'aborted', threadId, terminal: true };
        break;
      }

      const turnId = this.#trace.startTurn({
        // Persist the wire-level query turn id, not the Engine-instance trace id.
        // Debug history groups SQLite loop rows by traceId; using #traceId here
        // merged separate user requests into one debug turn, so every request's
        // first LLM call showed up as another stale "Loop 1" under the same row.
        traceId: queryTurnId,
        messageId: persistedQueryUser?.id || null,
        turnNumber,
        // fix-vp-multi-thread (bug 4): stamp routing context so the
        // debug-trace SQL row carries enough info to be filtered by
        // group / thread / VP later when the panel hydrates from disk.
        sessionId: sessionId || null,
        vpId: queryVpId || null,
        threadId: threadId || null,
        // Persist the user prompt EXPLICITLY rather than reconstruct it
        // post-hoc from `messages_json` — every tool-loop iteration
        // writes the *cumulative* messages array, so deriving the prompt
        // from `messages.find(role==='user')` would always return turn
        // 1's prompt and mislabel every subsequent Turn header.
        userPrompt: userQuestionPreview,
        // Persist the exact AMS projection that produced memoryInjection. Live
        // memory_used events are only progress signals and disappear on reload.
        memoryLoaded: loadedMemoryForDebug,
        memoryLoadedMeta: loadedMemoryMetaForDebug,
      });

      const startTime = Date.now();
      const requestPerfStart = perfNowMs();
      let requestMediaBytes = 0;
      let requestImageLimits = null;
      let toolImageBudget;
      let firstEventTraced = false;
      traceRequest('llm.request_start', {
        detail: {
          model: currentModel,
          loop: turnNumber,
          messageCount: conversationMessages.length,
          toolDefCount: toolDefs.length,
        },
      });
      let ttfbMs = null;  // Time to first token
      let responseText = '';
      let streamedOutputToCaller = false;
      let pendingVisibleText = '';
      let incompleteAssistantPersisted = false;
      const persistIncompleteAssistantOnce = (reason) => {
        if (incompleteAssistantPersisted || (!responseText && !providerMetadata)) return null;
        incompleteAssistantPersisted = true;
        const record = this.#persistConversationMessage({ role: 'assistant', content: responseText, responseKind: 'progress',
          ...(providerMetadata ? { providerMetadata } : {}),
        }, {
          sessionId: runtimeSessionId,
          turnId: vpTurnId || queryTurnId,
          model: currentModel,
          incomplete: true,
          stopReason: reason,
          executionOrigin,
        });
        if (record && responseText.trim()) retryLifecycle.usageAnchor = record;
        return record;
      };
      const toolCalls = [];
      const thinkingBlocks = []; // Legacy adapter compatibility only.
      let providerState = null;
      let providerMetadata = null;
      let requestEffortDecision = snapshotEffortDecision();
      let requestEffortDecisionReported = false;
      let attemptedResolvedEffort = null;
      let attemptedEffortSource = null;
      const resolveNextLowerEffort = () => {
        const protocol = normalizeProtocolName(effortProtocol) || effortModel?.effortProtocol;
        // Never enable thinking when the request ran with thinking
        // disabled/omitted (e.g. YEAFT_THINKING_V1 off on Anthropic/OpenAI
        // without an explicit user effort).
        const thinkingWasActive = requestEffortDecisionReported
          ? requestEffortDecision.thinkingEnabled === true
          : (attemptedEffortSource === 'user'
            || (protocol === 'gemini' && attemptedEffortSource === 'model-default')
            || process.env.YEAFT_THINKING_V1 === '1');
        const attemptedEffort = !thinkingWasActive
          ? null
          : requestEffortDecisionReported
            ? requestEffortDecision.effective
            : (retryEffortOverride || attemptedResolvedEffort);
        const steppedDown = attemptedEffort ? stepDownRetryEffort(attemptedEffort, {
          model: currentModel,
          protocol,
          effortContext: {
            protocol,
            supportsEffort: effortModel?.supportsEffort,
            effortOptions: effortModel?.effortOptions,
            thinkingProtocol: effortModel?.effortProtocol === 'gemini' ? 'gemini' : effortModel?.thinkingProtocol,
            maxBudgetTokens: effortModel?.maxBudgetTokens,
          },
        }) : null;
        if (!steppedDown || (signedAnthropicPrefix && protocol === 'anthropic')) {
          return { attemptedEffort, steppedDown: null };
        }
        return { attemptedEffort, steppedDown };
      };
      let stopReason = 'unknown';
      // The provider's own word for an abnormal stop (e.g. Gemini OTHER), kept
      // for diagnosis; `stopReason` is the normalized value the loop acts on.
      let providerStopLabel = null;
      let stopReplayUnsafe = false;
      let hostedProviderWork = false;
      let providerDispatchSafe = false;
      let sawProviderStop = false;
      const totalUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cacheInputDeltaTokens: 0 };
      let completeInputUsage = false;
      // Raw provider exchange is diagnostic source data, not model context or
      // ordinary history. The legacy telemetry byte setting must not destroy it;
      // explicit debug detail transport is chunked instead.
      let rawRequest = null;
      let rawResponse = null;
      const rawExchangeMaxBytes = Number.MAX_SAFE_INTEGER;
      const cloneRawExchange = (value) => {
        if (value == null || typeof value === 'string') return value;
        try { return JSON.parse(JSON.stringify(value)); }
        catch { return null; }
      };
      const captureRawExchange = (exchange) => {
        if (exchange && Object.prototype.hasOwnProperty.call(exchange, 'rawRequest')) {
          rawRequest = cloneRawExchange(exchange.rawRequest);
        }
        if (exchange && Object.prototype.hasOwnProperty.call(exchange, 'rawResponse')) {
          rawResponse = cloneRawExchange(exchange.rawResponse);
        }
      };

      // task-704b: resolve the live model's context window for this turn.
      // Used by the per-tool-result cap (passed via toolCtx) and the
      // pre-flight total-token guard inside the try-block. Hoisted out of
      // the try so toolCtx (built after the adapter stream) can see it.
      // Re-resolved every turn because fallbackModel switches change
      // `currentModel` mid query() — the cap MUST track the model we're
      // actually about to call. Single resolver in models.js owns the
      // fallback ladder (registry → config → default) so engine.js and
      // tools/registry.js can never disagree.
      const currentContextWindow = resolveContextWindow(currentModel, requestConfig);

      // Only a bridge-projected text note enters the query tape. Never splice
      // peer provider state, thinking signatures or unpaired tool arcs here.
      // Appending at loop boundaries also preserves signed Anthropic prefixes.
      // Never append peer context, queued user supplements, or async completion
      // notes while resuming an Anthropic `pause_turn` server operation: the
      // continuation request must end on the exact paused assistant response.
      // Deferred updates drain as soon as the paused operation resolves.
      const webSocketChat = retryLifecycle.responsesTurn?.lane && /^wss?:/i.test(routedProvider?.baseUrl);
      const peerContext = !pendingServerOperation && typeof getPeerContext === 'function' ? getPeerContext(webSocketChat ? historyExecutions : undefined) : '';
      if (typeof peerContext === 'string' && peerContext) {
        conversationMessages.push({ role: 'user', content: peerContext });
      }
      const appendedBeforeStream = pendingServerOperation
        ? []
        : this.#drainPendingUserMessages(drainPendingUserMessages);
      syncProgressInput(appendedBeforeStream);
      if (appendedBeforeStream.length > 0) {
        for (const item of appendedBeforeStream) {
          this.#persistAppendedUserMessage(item, runtimeSessionId);
          conversationMessages.push({ role: 'user', content: item.content });
          if (!item.internal) rolloverUserRequests.push({ role: 'user', content: item.content });
          yield {
            type: 'user_append',
            turnId: queryTurnId,
            loopNumber: turnNumber,
            threadId,
            preview: String(item.preview || '').slice(0, 200),
            internal: Boolean(item.internal),
          };
        }
      }
      const taskResultUpdatesBeforeStream = pendingServerOperation
        ? []
        : this.#drainPendingTaskResultUpdates(conversationMessages, requestConfig.language);
      if (taskResultUpdatesBeforeStream.length > 0) {
        // A completed sub-agent can have mutated the shared workspace while
        // this query was parked. Its task-result update is the authoritative
        // synchronization point before the next provider loop.
        invalidateReadOnlyToolReuse();
        resetProgressEvidence();
        controlReentry = true;
      }
      if (taskResultUpdatesBeforeStream.length > 0) {
        for (const update of taskResultUpdatesBeforeStream) {
          yield {
            type: 'tool_result_update',
            turnId: queryTurnId,
            loopNumber: turnNumber,
            threadId,
            taskId: update.taskId,
            toolCallId: update.toolCallId,
            content: update.content,
            preview: update.preview,
          };
        }
      }

      // Only a child registry supplies this policy. Budget exhaustion closes
      // investigation, not the evidence-bearing conversation: reserve one
      // tool-free response for a useful handoff, under the existing signal.
      // While resuming a paused Anthropic server operation (`pause_turn`), keep
      // the exact frozen tool schemas, skills, and system prompt so live config
      // or catalog refreshes cannot alter a signed prefix or trigger a spurious
      // mid-conversation instruction update.
      const executionPolicy = pendingServerOperation && pendingServerOperationRoute
        ? pendingServerOperationRoute.executionPolicy
        : (isSubAgent ? this.#toolRegistry?.prepareProviderRequest?.() : null);
      const progressReporting = pendingServerOperation && pendingServerOperationRoute
        ? pendingServerOperationRoute.progressReporting
        : progressReportPending;
      // Only a paused operation or an immutable signed prefix carries its
      // snapshot forward. Ordinary retries can drop speculative sections.
      const checkpointForRetry = (persistedPartial, pendingManualContinuation) => {
        if (responseText) {
          conversationMessages.push({ role: 'assistant', content: responseText, incomplete: true, responseKind: 'progress' });
          // A model-only cue, never a new transcript user row.
          conversationMessages.push({ role: 'user', userAuthored: false, content: RETRY_CONTINUATION_PROMPT });
          fullResponseText += responseText;
        } else if (pendingManualContinuation) {
          conversationMessages.push(pendingManualContinuation);
        }
        if (persistedPartial) lastPersistedAssistantTextMessage = persistedPartial;
        // Private, process-local state. The Session bridge sizes and owns
        // this checkpoint; it must never be serialized onto the wire.
        return {
          conversationMessages, turnStartIdx, relatedHistoryTurns, queryStartedAt,
          deletionGeneration: postCompactState.deletionGeneration, readOnlyToolReuseDisabled,
          queryProgress, subAgentUsage, queryNumber, queryToolCount, completedMutationKeys, queryDuplicateCounts, queryDuplicateSuppressions,
          queryValidationFailures, duplicateReminderAwaitingResponse, discoveredToolNames, stickyActiveToolNames, discoveryTraversals,
          deferredBuiltins, toolOrder, scriptSamples,
          projectDocLoadedPathHints, projectDocScopes: [...projectDocContext.selectedScopes],
          signedAnthropicPrefix, rolloverSeed, rolloverSummary, rolloverCursor, rolloverCount,
          rolloverUserRequests, successfulRequestsSinceRollover, compactedToolCallIds, deduplicatedToolCallIds,
          learnedRequestBodyCap, mediaByteBudget, viewImageToolPaths, viewImagePartPaths,
          toolImageProvenance: projectToolImages.provenance,
          singleImageDimensionMode, repeatedToolResultRefs, completeReadResultIds,
          turnNumber, continueTurns, consecutiveEmptyMaxTokens, pauseContinueTurns, toolLoopTurns, fullResponseText,
          displayImageAnchorMessage, lastPersistedAssistantMessage, lastPersistedAssistantTextMessage,
          currentModel, primaryModelAtLastBoundary, lastSuccessfulModel, lastSuccessfulEffort,
          cumulativeInputTokens, cumulativeOutputTokens, contentPolicyRecoveryAttempts, providerContextScale,
        };
      };
      const canCheckpoint = () => manualRetry && !pendingServerOperation && !hostedProviderWork
        && !hasFinalPublication() && !queryProgress.hasUncertainMutation && !this.#pendingAsyncTaskIds.size
        && !this.#acceptedAsyncTaskResults.size && !this.#pendingAsyncTaskConfirmIds.size
        && !this.#pendingTaskResultUpdates.length && !this.#pendingTaskResultMessages.length
        && !this.#pendingUserMessages.length;
      let requestProjectDoc = pendingServerOperationRoute?.projectDoc ?? projectDocContext;
      if (!pendingServerOperation && signedAnthropicPrefix?.fullProjectDoc && projectDocContext.scoped) {
        requestProjectDoc = selectProjectDocContext(projectDocSource, { forcedScopes: ['*'] });
      }
      if (pendingServerOperation && pendingServerOperationRoute) {
        toolDefs = structuredClone(pendingServerOperationRoute.toolDefs);
        systemPrompt = pendingServerOperationRoute.systemPrompt;
      } else {
        // Tool availability depends on live Session state. A Bash call can start a
        // background task (or a sub-agent can appear) during the prior loop, so
        // monotonically absorb newly required schemas before the next provider
        // call without revoking schemas mid-turn (which would bust prompt cache).
        activeTaskSnapshots = this.#taskManager
          && typeof this.#taskManager.listActiveTasks === 'function'
          ? this.#taskManager.listActiveTasks(runtimeSessionId)
          : [];
        activeToolNames = syncTurnActiveToolNames();
        const toolProtocol = normalizeProtocolName(routedProtocol || requestConfig.adapter);
        toolDefs = this.#getToolDefs(effectiveCollabToolPolicy, activeToolNames, toolProtocol);
        // Keep only positions, never definitions or grants. Always rebuild from
        // current policy; a newly activated schema belongs after the old prefix.
        for (const def of toolDefs) {
          if (!toolOrder.has(def.name)) toolOrder.set(def.name, toolOrder.size);
        }
        toolDefs = toolDefs.map(def => def.name === 'DiscoverTools' && (directoryHint || previewSearch)
          ? { ...def, description: def.description + directoryHint + (previewSearch
              ? (this.#config.language?.startsWith('zh') ? '\n模糊查询默认只预览，按准确名称激活。' : '\nFuzzy searches default to preview. Activate by exact name.') : '') } : def)
          .sort((a, b) => toolOrder.get(a.name) - toolOrder.get(b.name));
        if (explicitLegacyCollaboration && Array.isArray(toolDefs)) {
          toolDefs = toolDefs.map(def => (def.name === 'SessionCollaborate' ? {
            ...def,
            parameters: {
              type: 'object',
              properties: {
                message: def.parameters?.properties?.message || { type: 'string', minLength: 1 },
              },
              required: ['message'],
              additionalProperties: false,
            },
          } : def));
        }
        if (executionPolicy?.finalize || progressReporting) toolDefs = [];
        ({ resolvedSkillContent, resolvedSkills, skillResolutionError } = resolveSkillPromptState({
          skillManager: this.#skillManager,
          prompt,
          explicitSkillName,
        }));
        const currentSkillNames = new Set(resolvedSkills.map(skill => skill.name));
        for (const skill of resolvedSkills) {
          if (!reportedSkillNames.has(skill.name)) {
            yield { type: 'skill_loaded', turnId: queryTurnId, skill };
          }
        }
        if (skillResolutionError && skillResolutionError !== reportedSkillError) {
          yield { type: 'skill_error', turnId: queryTurnId, skillName: explicitSkillName, message: skillResolutionError };
        }
        reportedSkillNames = currentSkillNames;
        reportedSkillError = skillResolutionError;
      }
      // Rebuilds for project-doc preload and rollover must budget the same guidance.
      const buildRequestSystemPrompt = doc => {
        const guidance = scenario === 'chat' && !effortConstraint && !sessionPeerTurn && !peerTurnContext && !executionOrigin
          ? chatReplyGuidance(parseModelRef(currentModel).modelId, attemptedResolvedEffort, requestConfig.language) : '';
        return buildCurrentSystemPrompt(doc, guidance) + (executionPolicy?.prompt ? `\n\n${executionPolicy.prompt}` : '');
      };
      let requestDebugMessages = [];
      let requestInputBreakdown = null;
      let requestPrefixSnapshot = null;
      let providerRequestPolicy = null;
      let lastSentWireMessages = null;
      let lastSentHistoryMessageCount = 0;

      try {
        // Resolve effort per provider request so a saved Session effort takes
        // effect at the next loop. A caller override or `/effort` prefix stays
        // fixed for this query and still wins over live Session config.
        // Child targets are portable across routing and retry. Resolve against
        // this request's model, before an adapter interprets protocol aliases
        // or allocates a manual thinking budget. The adapter still owns the
        // final capability/ceiling check, and can report the actual wire tier.
        const routedChildEffort = subAgentTargetEffort ? highestEffortAtOrBelow(subAgentTargetEffort,
          getModelEffortOptions(currentModel, {
            protocol: effortProtocol, supportsEffort: effortModel?.supportsEffort,
            effortOptions: effortModel?.effortOptions,
            thinkingProtocol: effortModel?.thinkingProtocol || effortModel?.effortProtocol,
            maxBudgetTokens: effortModel?.maxBudgetTokens,
          })) : null;
        const requestUserEffort = routedChildEffort || normalizeRequestEffort(turnConfig?.effort)
          || normalizeRequestEffort(userEffort)
          || normalizeRequestEffort(requestConfig.modelEffort);
        const geminiDefault = scenario === 'chat' && effortModel?.effortProtocol === 'gemini'
          ? effortModel.defaultEffort : null;
        let resolvedEffort = requestUserEffort || geminiDefault || pickEffort({ scenario, toolLoopTurns });
        let effortSource = requestUserEffort ? 'user' : geminiDefault ? 'model-default' : 'auto';

        // An explicit VP/router policy outranks the native model's chat default.
        // A VP's mere presence (with no configured policy) does not.
        if (!requestUserEffort && vpPersona?.vpId) {
          const priorPlan = extractPriorPlan(conversationMessages, vpPersona.vpId);
          const thinkingCfg = requestConfig.thinking || {};
          // PR-I: live routerPlan.thinking — when the dispatcher passes
          // `vpPlan` for this turn (per-VP plan from the V2 router) and its
          // `vpId` matches the active persona, surface its `thinking` field
          // to resolveThinking. Mismatched vpId means the plan addresses a
          // different VP — ignore it for this VP's thinking decision.
          const liveRouterThinking = (vpPlan && typeof vpPlan === 'object'
            && typeof vpPlan.vpId === 'string' && vpPlan.vpId === vpPersona.vpId
            && (vpPlan.thinking === 'high' || vpPlan.thinking === 'max'))
            ? vpPlan.thinking
            : null;
          const resolved = resolveThinking({
            routerPlan: liveRouterThinking,
            priorPlan: priorPlan && priorPlan.thinking ? priorPlan.thinking : null,
            vpDefault: typeof vpPersona.thinking === 'string' ? vpPersona.thinking : null,
            globalDefault: typeof thinkingCfg.default === 'string' ? thinkingCfg.default : null,
            allowRouterEscalate: thinkingCfg.allowRouterEscalate !== false,
          });
          // The native chat default is only a fallback. Outside this path,
          // preserve the legacy rule that policy may strengthen the scenario
          // baseline but never downgrade it.
          if (geminiDefault && resolved.source !== 'default') {
            resolvedEffort = resolved.value;
            // Like other explicitly selected effort, native VP policy applies
            // even when automatic scenario thinking is disabled.
            effortSource = 'user';
          } else if (!geminiDefault && resolvedEffort !== 'ultra'
            && (resolved.value === 'max' || (resolved.value === 'high' && resolvedEffort === 'low'))) {
            resolvedEffort = resolved.value;
          }
        }
        // Apply a temporary one-step effort reduction on retry after a timeout.
        // Never persisted; cleared on the next successful loop so effort climbs
        // back automatically.
        if (pendingServerOperation && pendingServerOperationRoute) {
          resolvedEffort = pendingServerOperationRoute.resolvedEffort;
          effortSource = pendingServerOperationRoute.effortSource;
        } else if (retryEffortOverride) {
          resolvedEffort = retryEffortOverride;
          effortSource = 'user';
        }
        attemptedResolvedEffort = resolvedEffort;
        attemptedEffortSource = effortSource;
        if (!(pendingServerOperation && pendingServerOperationRoute)) {
          systemPrompt = buildRequestSystemPrompt(requestProjectDoc);
          if (progressReporting) systemPrompt += `\n\n${progressReminder('report', queryProgress.snapshot().reason)}`;
        }

        // Phase 8 PR-E: archive bulky tool results before they go on the
        // wire. archiveToolResults walks the messages array and replaces
        // any `role:'tool'` body older than turnAgeMin AND larger than
        // lengthMin with a small stub, persisting the original to
        // <yeaftDir>/memory/<scopeDir>/archive/tool-results/<id>.md so
        // message_trace can fetch it on demand. The stub keeps the
        // OpenAI/Anthropic toolCallId pairing intact.
        const pendingContinuationForRequest = retryLifecycle.pendingContinuation;
        // Bound only this provider copy. The durable transcript and the live
        // query tape remain complete; no summary is generated and no history
        // rows are rewritten. This also protects later tool-loop requests,
        // not just the initial snapshot assembled by the bridge.
        // Retry continuation is part of the active turn. Like the opening user
        // row and tool-loop traffic, it must not consume the 32K history budget.
        const historyBudget = Math.max(0, requestConfig.messageTokenBudget || 32768);
        const pinnedPausedMessages = !signedAnthropicPrefix && pendingServerOperation
          && Array.isArray(pendingServerOperationRoute?.messages)
          ? pendingServerOperationRoute.messages
          : null;
        const buckets = useMessageHistory && !signedAnthropicPrefix && !rolloverSeed && !pinnedPausedMessages ? buildHistoryBuckets(conversationMessages, {
          prompt,
          relatedTurns: relatedHistoryTurns,
          recentTurnCap: Math.max(10, requestConfig.yeaft?.recentTurnsLimit ?? 10),
          relatedTurnCap: Math.min(5, requestConfig.yeaft?.relatedTurnsLimit ?? 5),
          messageTokenBudget: historyBudget,
          // Completed turns contribute only visible user/assistant text. The
          // active turn starts at turnStartIdx and keeps its complete tool
          // protocol for every in-loop provider request.
          keepToolTurns: 0,
          currentTurnStartIndex: turnStartIdx,
          language: requestConfig.language,
        }) : null;
        let historyMessageCount = 0;
        const requestHistory = signedAnthropicPrefix
          ? [...signedAnthropicPrefix.messages, ...conversationMessages.slice(signedAnthropicPrefix.conversationCursor)]
          : pinnedPausedMessages
            ? (() => {
              historyMessageCount = pendingServerOperationRoute.historyMessageCount ?? 0;
              return pinnedPausedMessages;
            })()
          : rolloverSeed ? [rolloverSeed, ...conversationMessages.slice(rolloverCursor)]
          : buckets?.messages || (() => {
            const historical = trimSnapshotForBudget(conversationMessages.slice(0, turnStartIdx), {
              messageTokenBudget: historyBudget,
              keepToolTurns: 0,
              language: requestConfig.language,
            });
            historyMessageCount = historical.length;
            return [...historical, ...conversationMessages.slice(turnStartIdx)];
          })();
        if (buckets) {
          historyMessageCount = requestHistory.length - (buckets.meta?.current?.messageCount || 0);
        }
        if (buckets) this.#trace.log?.('history_buckets', {
          sessionId: runtimeSessionId, turnId: queryTurnId, ...historyRecallMeta, ...buckets.meta,
        });
        let wireMessages = stripMetaForWire(pendingContinuationForRequest
          ? [...requestHistory, pendingContinuationForRequest]
          : requestHistory);
        // The bridge adds a routing mention to the live prompt, not to the
        // durable user row. Only project an exact, plain wrapper back to the
        // canonical text; quoted, attached or otherwise augmented inputs stay intact.
        if (webSocketChat && persistedQueryUser?.id && typeof persistedQueryUser.content === 'string'
            && prompt === '@vp-' + requestIdentity.vpId + ' ' + persistedQueryUser.content) {
          wireMessages = wireMessages.map(row => row.role === 'user' && row.id === persistedQueryUser.id && row.content === prompt
            ? { ...row, content: persistedQueryUser.content } : row);
        }
        // Publication metadata belongs to transcript/UI, including history
        // supplied on later turns. Only its plain summary enters model input.
        wireMessages = wireMessages.map(message => {
          if (!message.presentation && !message.presentationCallId) return message;
          const { presentation, presentationCallId, ...modelMessage } = message;
          return modelMessage;
        });

        const imagePolicy = !pendingServerOperation ? requestAdapter.getRequestImagePolicy?.(currentModel) : null;
        const imageLimits = useSessionCompactionPolicy ? imagePolicy?.anthropicLimits : null;
        requestImageLimits = imageLimits && singleImageDimensionMode.has(currentModel)
          ? { ...imageLimits, count: Math.min(imageLimits.count, imageLimits.manyCount) } : imageLimits ?? null;
        toolImageBudget = activeToolImageBudget({ imagePolicy: useSessionCompactionPolicy ? imagePolicy : null, count: requestImageLimits?.count,
          contextWindow: currentContextWindow * providerContextScale, mediaByteBudget });
        if (useSessionCompactionPolicy && !pendingServerOperation) {
          const frozenLength = signedAnthropicPrefix ? signedAnthropicPrefix.messages.length + 1 : 0;
          const images = await projectToolImages(wireMessages, {
            budget: toolImageBudget, frozenLength,
            canRollover: Boolean(signedAnthropicPrefix && successfulRequestsSinceRollover > 0
              && !prepareProviderRequest && !executionPolicy?.finalize && !progressReporting),
            signal,
          });
          wireMessages = images.messages;
          if (images.duplicateImages || images.staleImages || images.previewImages) {
            this.#trace.log?.('request_tool_image_projection', { sessionId: runtimeSessionId, turnId: queryTurnId,
              duplicateImages: images.duplicateImages, staleImages: images.staleImages, previewImages: images.previewImages,
              toolImages: images.count, toolImageBytes: images.bytes, toolImageVisualTokens: images.visualTokens });
          }
        }
        // Bound uploads and tool images together. Anthropic's own fitter
        // applies its joint count/dimension rules below. Prepared requests
        // retain their existing admission policy rather than the Session's.
        if (!pendingServerOperation && !imagePolicy?.anthropicLimits) {
          const maxImages = useSessionCompactionPolicy ? toolImageBudget.count : MAX_REQUEST_IMAGES;
          const frozenLength = signedAnthropicPrefix ? signedAnthropicPrefix.messages.length + 1 : 0;
          const capped = capRequestImages(wireMessages, maxImages, {
            frozenLength,
            pathForImage: projectToolImages.pathOf,
            isImageAnnotation: projectToolImages.isPreviewAnnotation,
            preferUploads: useSessionCompactionPolicy && Boolean(imagePolicy),
            isToolEvidence: projectToolImages.isToolEvidence,
          });
          wireMessages = capped.messages;
          if (capped.omittedImages > 0) {
            this.#trace.log?.('request_image_cap', { sessionId: runtimeSessionId, turnId: queryTurnId,
              model: currentModel, maxImages, keptImages: capped.totalImages,
              omittedImages: capped.omittedImages });
          }
        }

        if (Number.isFinite(mediaByteBudget) && !pendingServerOperation) {
          const frozenLength = signedAnthropicPrefix ? signedAnthropicPrefix.messages.length + 1 : 0;
          const prefix = wireMessages.slice(0, frozenLength);
          const tailBudget = Math.max(0, mediaByteBudget - inlineMediaBytes(prefix));
          wireMessages = [...prefix, ...trimWireMedia(wireMessages.slice(frozenLength), tailBudget)];
        }

        let currentSystemInstructions = systemPrompt;
        let requestToolDefs = toolDefs;
        let runtimeInstructionUpdate = null;
        if (signedAnthropicPrefix) {
          historyMessageCount = signedAnthropicPrefix.historyMessageCount;
          const changes = [];
          if (systemPrompt !== signedAnthropicPrefix.currentSystem) {
            // Supply the complete current instruction, including removals, not
            // just a suffix that could leave withdrawn Skill/policy text active.
            changes.push({ type: 'text', text: 'Updated runtime instructions. This replaces the earlier runtime instruction snapshot from this point onward:\n\n' + systemPrompt });
          }
          const priorTools = new Map(signedAnthropicPrefix.currentTools.map(tool => [tool.name, tool]));
          const nextTools = new Map(toolDefs.map(tool => [tool.name, tool]));
          for (const name of priorTools.keys()) {
            if (!nextTools.has(name)) changes.push({ type: 'tool_removal', tool: { type: 'tool_reference', name } });
          }
          for (const tool of toolDefs) {
            if (JSON.stringify(priorTools.get(tool.name)) === JSON.stringify(tool)) continue;
            changes.push({ type: 'tool_addition', tool: { type: 'tool_definition', definition: {
              name: tool.name, description: tool.description, input_schema: tool.parameters,
            } } });
          }
          if (changes.length > 0) runtimeInstructionUpdate = { role: 'system', content: changes };
          // The adapter must preserve native system rows and gate inline tools
          // by model support. It must never silently discard this instruction.
          requestToolDefs = signedAnthropicPrefix.tools;
          systemPrompt = signedAnthropicPrefix.system;
        }

        // Legacy opt-in only: rewriting older `role: 'tool'` rows into
        // `tool_trace(...)` stubs mid-turn invalidates provider KV prompt cache
        // before any real context-window pressure exists (and `tool_trace` is
        // not a registered built-in). Keep disabled unless explicitly opted in,
        // and never mutate a pinned paused server-operation continuation.
        if (!signedAnthropicPrefix && !pendingServerOperation && scenario !== 'work-item' && this.#yeaftDir && (requestConfig?.archive?.toolResults === true)) {
          try {
            const swept = await archiveToolResults({
              root: `${this.#yeaftDir}/memory`,
              scopeDir: 'user',
              messages: wireMessages,
              turnAgeMin: requestConfig?.archive?.turnAgeMin,
              lengthMin: requestConfig?.archive?.lengthMin,
            });
            // Keep the live query tape and persisted transcript raw. The
            // archive result is a provider-only copy; a later request may
            // repeat this best-effort archive lookup without losing history.
            wireMessages = swept.nextMessages;
          } catch { /* best-effort */ }
        }

        if (sampleOnManualRetry) {
          // Compact this request copy, including the newest completed batch.
          // Pair IDs, tool status and original transcripts are not rewritten.
          const tail = wireMessages.slice(historyMessageCount);
          const compact = compactPendingToolResults(tail, 0);
          wireMessages = [...wireMessages.slice(0, historyMessageCount), ...compact.messages];
          for (const id of compact.compactedIds) compactedToolCallIds.add(id);
        }

        if (requestImageLimits) {
          const images = await fitAnthropicImages(wireMessages, requestImageLimits, {
            frozenLength: signedAnthropicPrefix ? signedAnthropicPrefix.messages.length + 1 : 0,
            canRollover: Boolean(signedAnthropicPrefix && successfulRequestsSinceRollover > 0
              && !prepareProviderRequest && !executionPolicy?.finalize && !progressReporting),
            pathForImage: projectToolImages.pathOf,
            preview: previewForRoute,
            imageKey: projectToolImages.wireKey,
            isToolEvidence: projectToolImages.isToolEvidence,
          });
          wireMessages = images.messages;
          if (images.omitted || images.previews) this.#trace.log?.('request_image_fit', {
            sessionId: runtimeSessionId, turnId: queryTurnId, model: currentModel,
            count: images.count, omitted: images.omitted, previews: images.previews,
          });
        }

        // Final request boundary: account for every component against the
        // actual model window. The 32K budget above applies only to historical
        // rows; current-turn rows are paid here together with system, schemas,
        // and the model-specific output reserve. This runs on every tool-loop
        // request and again with tighter headroom after a provider overflow.
        let requestMaxOutputTokens = Math.max(1, Math.min(
          requestConfig.maxOutputTokens || resolveMaxOutputTokens(currentModel, requestConfig),
          resolveMaxOutputTokens(currentModel, requestConfig),
          executionPolicy?.maxOutputTokens || Infinity,
        ));
        const configuredOutputReserve = requestMaxOutputTokens;
        let contextOutputLimit;
        const toolSchemaTokens = requestToolDefs.length > 0
          ? approxTokens(JSON.stringify(requestToolDefs)) : 0;
        const fitOptions = {
          contextWindow: Math.max(1, Math.floor(currentContextWindow * providerContextScale)),
          systemTokens: estimateMessagesTokens(systemPrompt, []),
          toolSchemaTokens,
          outputReserve: requestMaxOutputTokens,
          historyMessageCount,
          historyTokenBudget: historyBudget,
          toolResultCompactionRatio: tightenOlderToolResultsOnRetry && !signedAnthropicPrefix && !pendingServerOperation
            ? 0
            : (useSessionCompactionPolicy && !pendingServerOperation ? contextRolloverRatio : undefined),
          compactedToolCallIds: !signedAnthropicPrefix && compactedToolCallIds.size > 0
            ? compactedToolCallIds
            : undefined,
          deduplicatedToolCallIds: !signedAnthropicPrefix && deduplicatedToolCallIds.size > 0
            ? deduplicatedToolCallIds
            : undefined,
          repeatedToolResultRefs,
          language: requestConfig.language,
        };
        const fitRequest = candidate => {
          if (!signedAnthropicPrefix && pinnedPausedMessages) {
            // An unsigned paused Anthropic continuation must send the exact
            // previously-fitted messages plus the paused assistant intact. Never
            // let generic hard-fitting strip `providerState` or drop the paused
            // assistant; shrink output headroom first, and fail closed before
            // dispatch if the paused continuation cannot fit.
            const inputTokens = fitOptions.systemTokens + toolSchemaTokens + estimateHistoryMessagesTokens(candidate);
            contextOutputLimit = Math.floor(fitOptions.contextWindow - inputTokens);
            requestMaxOutputTokens = Math.min(configuredOutputReserve, contextOutputLimit);
            if (requestMaxOutputTokens < Math.min(configuredOutputReserve, 1024)) {
              throw new ProviderContextBudgetError('paused server operation cannot fit in context window without altering assistant state');
            }
            return {
              messages: candidate,
              meta: {
                contextWindow: fitOptions.contextWindow,
                staticTokens: fitOptions.systemTokens + toolSchemaTokens + requestMaxOutputTokens,
                estimatedTokens: inputTokens + requestMaxOutputTokens,
                estimatedInputTokens: inputTokens,
                configuredOutputReserve,
                outputReserve: requestMaxOutputTokens,
                historyMessagesAfter: historyMessageCount,
                droppedHistoryMessages: 0,
                droppedCurrentMessages: 0,
                compactedToolResults: 0,
                compactedToolResultTokensSaved: 0,
                compactedToolCallIds: [],
                deduplicatedToolResults: 0,
                deduplicatedToolResultTokensSaved: 0,
                deduplicatedToolCallIds: [],
              },
            };
          }
          if (!signedAnthropicPrefix) {
            // A route may declare only its window. Never let the inherited
            // output target squeeze out the current request, even without rules.
            const userRows = candidate.slice(historyMessageCount).filter(m => m.role === 'user');
            const space = fitOptions.contextWindow - fitOptions.systemTokens - toolSchemaTokens;
            const available = space - estimateHistoryMessagesTokens(userRows);
            const minimum = Math.min(configuredOutputReserve, 1024);
            if (available < minimum) {
              const requiredRules = projectDocContext.text && (promptNotices.length || projectDocContext.selectedScopes.has('*'));
              throw new ProviderContextBudgetError(requiredRules
                ? 'required project rules and the current request cannot fit together; use a larger context window'
                : 'current request cannot fit in context window without truncating user input');
            }
            if (available < configuredOutputReserve) {
              // Keep room for history and fresh tool results before fitting.
              requestMaxOutputTokens = Math.max(minimum, space - estimateHistoryMessagesTokens(candidate));
              contextOutputLimit = requestMaxOutputTokens;
              fitOptions.outputReserve = requestMaxOutputTokens;
            }
            return fitProviderRequestToContext(candidate, fitOptions);
          }
          // The previous request is byte-stable. Its usage (including cache)
          // replaces its estimate, not merely a lower bound that can never fall.
          // Missing/partial usage retains the calibrated floor in the snapshot.
          const scale = Math.max(1, signedAnthropicPrefix.inputTokens / Math.max(1, signedAnthropicPrefix.inputEstimate));
          const prefixLength = signedAnthropicPrefix.messages.length;
          const appended = candidate.slice(prefixLength);
          const responseTokens = Math.max(signedAnthropicPrefix.outputTokens,
            appended[0] ? Math.ceil(estimateMessageTokens(appended[0]) * scale) : 0);
          const fixedInputTokens = signedAnthropicPrefix.inputTokens + responseTokens;
          const minimumOutputReserve = Math.min(configuredOutputReserve, 1024);
          // Reduce output headroom before sacrificing fresh evidence. If even
          // the minimum response cannot fit, sample only the unsent tool tail.
          // Neither the frozen request nor its signed assistant can be edited.
          const compact = compactPendingToolResults(appended.slice(1), Math.max(0,
            Math.floor((fitOptions.contextWindow - fixedInputTokens - minimumOutputReserve) / scale)));
          const inputTokens = fixedInputTokens + Math.ceil(estimateHistoryMessagesTokens(compact.messages) * scale);
          const fittedMessages = [...candidate.slice(0, prefixLength + Math.min(1, appended.length)), ...compact.messages];
          // max_tokens is an upper bound, not part of the signed prefix. Spend
          // less on this response before rejecting an otherwise valid continuation.
          // Keep the context ceiling separate from the configured output target.
          // Manual thinking can legitimately widen that target when space allows.
          contextOutputLimit = Math.floor(fitOptions.contextWindow - inputTokens);
          requestMaxOutputTokens = Math.min(configuredOutputReserve, contextOutputLimit);
          if (requestMaxOutputTokens < Math.min(configuredOutputReserve, 1024)) {
            throw new ProviderContextBudgetError('active Anthropic context needs a fresh compacted segment');
          }
          const staticTokens = fitOptions.systemTokens + toolSchemaTokens + requestMaxOutputTokens;
          const estimatedTokens = inputTokens + requestMaxOutputTokens;
          return { messages: fittedMessages, meta: {
            contextWindow: fitOptions.contextWindow, staticTokens, estimatedTokens,
            estimatedInputTokens: inputTokens, configuredOutputReserve, outputReserve: requestMaxOutputTokens,
            historyMessagesAfter: historyMessageCount, droppedHistoryMessages: 0,
            droppedCurrentMessages: 0, compactedToolResults: compact.compactedToolResults,
            compactedToolResultTokensSaved: compact.compactedToolResultTokensSaved, deduplicatedToolResults: 0,
          } };
        };
        // A task can complete on an old tool row. Sampling or evicting that row
        // must not acknowledge unseen evidence. Re-inject only missing pending
        // deliveries as fresh provider-only notes, then check the final copy.
        const taskDeliveries = pendingServerOperation
          ? []
          : Array.from(this.#pendingAsyncTaskConfirmIds).flatMap(taskId => {
              const delivery = this.#acceptedAsyncTaskResults.get(taskId);
              if (!delivery) return [];
              const text = truncateToolResultIfNeeded(this.#formatTaskResultUpdateContent(delivery.content), {
                toolName: delivery.toolName || 'async task result', language: requestConfig.language,
              });
              return [{ taskId, text }];
            });
        const includesDelivery = (messages, text) => messages.some(message => (
          this.#formatTaskResultUpdateContent(message.content).includes(text)
        ));
        const deliveryFit = taskDeliveries.length ? fitRequest(wireMessages) : null;
        const missingDeliveries = taskDeliveries.filter(({ text }) => !includesDelivery(deliveryFit.messages, text));
        if (missingDeliveries.length > 0) {
          wireMessages = [...wireMessages, ...missingDeliveries.map(({ text }) => ({
            role: 'user', content: `[system note] Async task completion:\n${text}`,
          }))];
        }
        if (runtimeInstructionUpdate) {
          const previous = wireMessages.at(-1);
          const pausedServerResult = previous?.providerMetadata?.stopReason === 'pause_turn'
            && previous.providerState?.items?.some(item => /_tool_result$/.test(item.type));
          const onlyText = runtimeInstructionUpdate.content.every(block => block.type === 'text');
          if (!['user', 'tool'].includes(previous?.role) && !(pausedServerResult && onlyText)) {
            throw new ProviderStateError('runtime instructions or tools changed at an unsupported Anthropic system-message position; start a new context');
          }
          wireMessages.push(runtimeInstructionUpdate);
        }
        // Optional preloading must not displace messages, tool schemas, delivery
        // notes or the output reserve. Never edit frozen provider instructions.
        const shellPreload = !shellPreloadRejected && !prepareProviderRequest && !signedAnthropicPrefix
          && !pendingServerOperation && !progressReporting && !executionPolicy?.finalize
          && requestToolDefs.some(tool => tool.name === 'Bash')
          ? shellProjectDocPreload(projectDocSource, projectDocContext, prompt, messages) : null;
        if (shellPreload) {
          const expanded = buildRequestSystemPrompt(shellPreload);
          const tokens = estimateMessagesTokens(expanded, []);
          if (tokens + toolSchemaTokens + configuredOutputReserve + estimateHistoryMessagesTokens(wireMessages) <= fitOptions.contextWindow) {
            requestProjectDoc = shellPreload;
            currentSystemInstructions = expanded;
            systemPrompt = expanded;
            fitOptions.systemTokens = tokens;
          }
        }
        const fittedRequest = deliveryFit && requestProjectDoc !== shellPreload && !missingDeliveries.length && !runtimeInstructionUpdate
          ? deliveryFit : fitRequest(wireMessages);
        // Leave headroom for the next assistant/tool batch rather than waiting
        // for an immutable signed prefix to fill the entire model window.
        const fittedInputTokens = fittedRequest.meta.estimatedInputTokens
          ?? fittedRequest.meta.estimatedTokens - requestMaxOutputTokens;
        if ((signedAnthropicPrefix || rolloverSeed)
            && successfulRequestsSinceRollover > 0 && !pendingServerOperation
            && (fittedInputTokens >= fitOptions.contextWindow * contextRolloverRatio
              || fittedRequest.meta.droppedCurrentMessages > 0)) {
          throw new ProviderContextBudgetError('active context reached the rollover threshold');
        }
        wireMessages = fittedRequest.messages;
        lastSentWireMessages = wireMessages;
        requestMediaBytes = inlineMediaBytes(wireMessages);
        const deliveredTaskIds = taskDeliveries.filter(({ text }) => includesDelivery(wireMessages, text))
          .map(({ taskId }) => taskId);
        historyMessageCount = fittedRequest.meta.historyMessagesAfter;
        lastSentHistoryMessageCount = historyMessageCount;
        if (requestMaxOutputTokens < configuredOutputReserve) {
          this.#trace.log?.('request_output_reserve', {
            sessionId: runtimeSessionId, turnId: queryTurnId, model: currentModel,
            contextWindow: fittedRequest.meta.contextWindow,
            estimatedInputTokens: fittedRequest.meta.estimatedInputTokens,
            configuredOutputReserve, outputReserve: requestMaxOutputTokens,
          });
        }
        if (fittedRequest.meta.compactedToolResults > 0
            || fittedRequest.meta.deduplicatedToolResults > 0) {
          // Compaction invalidates file-read hints, not execution/reuse safety
          // ledgers. The complete result remains in transcript/debug storage.
          if (fittedRequest.meta.compactedToolResults > 0) fileReadObservations.clear();
          recordAgentPerfTrace(requestConfig, {
            traceId: perfTraceId || queryTurnId,
            phase: 'tool_result_compact',
            sessionId: runtimeSessionId,
            vpId: queryVpId,
            turnId: queryTurnId,
            threadId: runtimeThreadId,
            detail: {
              model: currentModel,
              recoveryAttempt: contextOverflowRecoveryAttempts,
              ...fittedRequest.meta,
            },
          });
        }
        if (fittedRequest.meta.droppedHistoryMessages > 0
          || fittedRequest.meta.droppedCurrentMessages > 0
          || providerContextScale < 1) {
          this.#trace.log?.('request_context_trim', {
            sessionId: runtimeSessionId,
            turnId: queryTurnId,
            model: currentModel,
            recoveryAttempt: contextOverflowRecoveryAttempts,
            ...fittedRequest.meta,
          });
        }

        // Freeze diagnostics only after every provider-only trim/sweep has
        // completed, so debug describes the exact request copy rather than the
        // durable transcript or an earlier preflight candidate.
        requestDebugMessages = wireMessages.map(mapDebugMessage);
        requestInputBreakdown = estimateProviderInputBreakdown({
          systemPrompt,
          messages: wireMessages,
          historyMessageCount: Math.min(historyMessageCount, wireMessages.length),
          toolDefs: requestToolDefs,
        });
        requestPrefixSnapshot = {
          system: systemPrompt, tools: structuredClone(requestToolDefs),
          currentSystem: currentSystemInstructions, currentTools: structuredClone(toolDefs),
          fullProjectDoc: requestProjectDoc.selectedScopes.has('*'),
          messages: projectToolImages.copySnapshot(wireMessages), historyMessageCount,
          conversationCursor: conversationMessages.length + (pendingContinuationForRequest ? 1 : 0),
          inputEstimate: requestInputBreakdown.totalEstimatedTokens,
          // A later gateway response may omit usage or report only uncached
          // input. Preserve the calibrated floor already paid by this prefix.
          inputTokenFloor: fittedRequest.meta.estimatedInputTokens ?? requestInputBreakdown.totalEstimatedTokens,
        };

        // Capture only the provider route before the visible boundary. The
        // returned async iterable must not make a request or write durable
        // state; both the retry continuation and Work Center EngineTurn remain
        // uncommitted until the consumer resumes this `turn_start`.
        //
        // Engine configuration and AdapterRouter catalog were captured together
        // at the loop boundary above. Building the stream here and refreshing
        // while `turn_start` is visible cannot alter this request revision.
        const hasCaptureStream = typeof requestAdapter.captureStream === 'function';
        const captureStream = hasCaptureStream
          ? requestAdapter.captureStream.bind(requestAdapter)
          : requestAdapter.stream.bind(requestAdapter);
        let continuationCommitted = false;
        const commitRetryContinuation = () => {
          if (continuationCommitted
              || !pendingContinuationForRequest
              || retryLifecycle.pendingContinuation !== pendingContinuationForRequest) return;
          const persisted = this.#persistConversationMessage(pendingContinuationForRequest, {
            sessionId: runtimeSessionId,
          });
          if (persisted) pendingContinuationForRequest._persistedMessageId = persisted.id;
          conversationMessages.push(pendingContinuationForRequest);
          retryLifecycle.pendingContinuation = null;
          continuationCommitted = true;
        };
        let legacyDispatchReserved = false;
        let progressRequestCounted = false;
        const commitDispatch = (reserveChild = true) => {
          if (!progressRequestCounted) {
            queryProgress.requestStarted();
            progressRequestCounted = true;
          }
          if (isSubAgent && reserveChild) {
            this.#toolRegistry?.reserveProviderRequest?.({ reporting: !!executionPolicy?.finalize });
          }
          if (!activeProviderRequest && typeof prepareProviderRequest === 'function') {
            activeProviderRequest = prepareProviderRequest({
              turnNumber,
              entries: appendedBeforeStream,
              system: systemPrompt,
              messages: wireMessages.map(mapDebugMessage),
              model: currentModel,
            }) || null;
          }
          startProviderRequest?.(activeProviderRequest);
          commitRetryContinuation();
        };
        let routeObserved = false;
        const observeRequestRoute = (dispatchedModel = currentModel) => {
          routeObserved = true;
          try {
            onProviderRequestRoute?.({ model: dispatchedModel,
              effortDecision: requestEffortDecisionReported ? requestEffortDecision : null });
          } catch { /* diagnostics must not interrupt dispatch */ }
        };
        const providerStream = markProviderFailures(captureStream({
          model: currentModel,
          system: systemPrompt,
          messages: wireMessages,
          tools: requestToolDefs.length > 0 ? requestToolDefs : undefined,
          maxTokens: requestMaxOutputTokens,
          contextOutputLimit,
          ...(pendingServerOperation ? { pendingServerOperation: true } : {}),
          ...(requestImageLimits ? { imageLimits: requestImageLimits } : {}),
          ...(learnedRequestBodyCap == null ? {} : { maxRequestBodyBytes: learnedRequestBodyCap }),
          ...(retryStreamIdleTimeoutFloorMs == null ? {} : { minStreamIdleTimeoutMs: retryStreamIdleTimeoutFloorMs }),
          effort: resolvedEffort,
          effortConstraint,
          requestIdentity,
          responsesTurn: retryLifecycle.responsesTurn,
          controlReentry,
          getHeadersTimeoutMs,
          onEffortDecision: decision => {
            requestEffortDecision = snapshotEffortDecision(decision);
            requestEffortDecisionReported = true;
          },
          onProviderDiagnostics: info => traceRequest('llm.capabilities', { detail: info }),
          effortSource,
          signal,
          ...(pauseCheckpoint ? { beforeRequestDispatch: pauseCheckpoint } : {}),
          onRawExchange: captureRawExchange,
          rawExchangeMaxBytes,
          onResponseHeaders: () => {
            if (!signal?.aborted && providerRequestPolicy) {
              onProviderRequestStart?.({ ...providerRequestPolicy, headersTimeoutMs: undefined });
            }
          },
          onRequestStart: (requestPolicy, dispatchedModel) => {
            // Native adapters invoke this immediately before fetch(). A retry
            // continuation and Work Center EngineTurn become durable only when
            // their request crosses dispatch, never when turn_start is shown.
            // Logical bookkeeping is idempotent, but a second HTTP dispatch
            // (including cache fallback) must consume its own child allowance.
            try {
              // The wire body can launch provider-side tools before any SSE event.
              hostedProviderWork ||= requestPolicy?.replayUnsafe === true;
              providerDispatchSafe = requestPolicy?.replayUnsafe === false;
              commitDispatch(!legacyDispatchReserved);
              legacyDispatchReserved = false;
              if (onProviderRequestRoute) observeRequestRoute(dispatchedModel);
              const effectivePolicy = requestPolicy
                && requestPolicy.streamIdleTimeoutMs === 0
                && retryPreservedHighEffort
                && !['high', 'xhigh', 'max', 'ultra'].includes(requestPolicy.effort)
                ? { ...requestPolicy, preserveHighEffortWatchdog: true }
                : requestPolicy;
              providerRequestPolicy = effectivePolicy;
              onProviderRequestStart?.(effectivePolicy);
            } catch (error) {
              // Budget, lease and persistence failures are local, never a
              // provider failure to retry, even though the adapter raises them.
              if (error && typeof error === 'object') error.providerFailure = false;
              throw error;
            }
          },
        }));
        yield { type: 'turn_start', turnId: queryTurnId, turnNumber, threadId };

        const pauseBeforeDispatch = pauseCheckpoint?.();
        if (pauseBeforeDispatch) await pauseBeforeDispatch;

        // Provider iteration begins after the visible boundary. Native adapters
        // commit in onRequestStart immediately before fetch. A plain legacy
        // adapter only enters its generator at iteration, so preserve its old
        // dispatch semantics while keeping captured Router requests inert.
        if (signal?.aborted) throw new LLMAbortError();
        if (!hasCaptureStream) {
          commitDispatch();
          legacyDispatchReserved = true;
          // In-process legacy adapters dispatch only Engine-owned tools.
          providerDispatchSafe = true;
        }

        // Snapshot task results carried by this exact request. Request start
        // is not delivery: fetch may remain pending and then be aborted before
        // the provider processes anything. Ack only after a normal stream end
        // that included the provider's terminal stop event.
        const requestAsyncTaskIds = deliveredTaskIds;
        for await (let event of providerStream) {
          hostedProviderWork ||= event.replayUnsafe === true;
          // Stream-only adapters have no dispatch hook. Receiving an event
          // confirms the request ran; do not guess an unreported effort.
          if (onProviderRequestRoute && !routeObserved) observeRequestRoute();
          // task-325a (abort-stop fix): per-event abort short-circuit.
          // The adapter is expected to throw AbortError when fetch's
          // signal fires, but in practice undici/HTTP-2/proxy layers
          // can hand us a batch of SSE chunks that were already buffered
          // when abort was requested. Those chunks would otherwise be
          // forwarded to the caller (web-bridge → WS → browser) for
          // 1–2s after the user pressed Stop, producing the exact
          // symptom "Stop button doesn't stop the turn". Drop every
          // post-abort event by throwing into the outer catch, which
          // converges on the same `aborted` + `turn_end` terminal pair
          // as the adapter-throws-AbortError path.
          if (signal?.aborted) {
            throw new LLMAbortError();
          }
          if (!firstEventTraced) {
            firstEventTraced = true;
            traceRequest('llm.first_event', {
              durationMs: perfNowMs() - requestPerfStart,
              detail: { eventType: event.type, model: currentModel },
            });
          }
          switch (event.type) {
            case 'provider_activity':
              // Internal liveness only: no text, tools, usage or durable state.
              if (!sawProviderStop) yield { type: 'provider_activity' };
              break;
            case 'text_delta':
              if (typeof event.text !== 'string' || event.text.length === 0) break;
              if (!responseText) {
                pendingVisibleText += event.text;
                if (!hasPotentiallyVisibleText(pendingVisibleText, true)) break;
                event = { ...event, text: pendingVisibleText };
                pendingVisibleText = '';
              }
              if (ttfbMs === null) {
                ttfbMs = Date.now() - startTime;
                traceRequest('llm.first_text', {
                  durationMs: perfNowMs() - requestPerfStart,
                  detail: { model: currentModel },
                });
              }
              responseText += event.text;
              streamedOutputToCaller = true;
              yield event;
              break;
            case 'provider_state':
              providerState = event.providerState;
              break;
            case 'provider_metadata':
              providerMetadata = mergeProviderMetadata(providerMetadata, event.metadata);
              break;
            case 'thinking_delta':
              if (typeof event.text !== 'string' || event.text.length === 0) break;
              streamedOutputToCaller = true;
              yield event;
              break;
            case 'thinking_block_end':
              // task-327d: collect server-signed thinking block for
              // round-trip replay. Anthropic 400s the next turn if a
              // thinking block (regular or redacted) was emitted but not
              // echoed back with its original signature. Drop blocks
              // missing a signature — replay-without-sig 400s identically.
              if (event.signature) {
                if (event.redacted) {
                  thinkingBlocks.push({ redacted: true, data: event.data, signature: event.signature });
                } else {
                  thinkingBlocks.push({ thinking: event.thinking, signature: event.signature });
                }
              } else {
                console.warn('[Engine] thinking block missing signature — dropping; next turn would 400 on replay');
              }
              break;
            case 'tool_call':
              // No dispatch or orphan protocol rows during the reserved report,
              // even if an adapter ignores the absence of tool definitions.
              if (executionPolicy?.finalize || progressReporting) break;
              if (toolCalls.length === 0) {
                traceRequest('llm.first_tool_call', {
                  durationMs: perfNowMs() - requestPerfStart,
                  detail: { name: event.name || null, model: currentModel },
                });
              }
              toolCalls.push(event);
              yield event;
              break;
            case 'usage': {
              // Zero defaults and output-only stream deltas do not prove that
              // input/cache counters were reported. Only a complete snapshot
              // may correct a conservative prefix estimate downwards.
              const fields = event.reportedTokenFields || [];
              if (fields.includes('inputTokens') && (event.cacheTokensAreIncludedInInput === true
                || (fields.includes('cacheReadTokens') && fields.includes('cacheWriteTokens')))) {
                completeInputUsage = true;
              }
              const inputTokens = event.inputTokens || 0;
              const outputTokens = event.outputTokens || 0;
              const cacheReadTokens = event.cacheReadTokens || 0;
              const cacheWriteTokens = event.cacheWriteTokens || 0;
              const cacheInputDeltaTokens = event.cacheTokensAreIncludedInInput ? 0 : cacheReadTokens + cacheWriteTokens;
              totalUsage.inputTokens += inputTokens;
              totalUsage.outputTokens += outputTokens;
              if (Number.isFinite(event.reasoningTokens) && event.reasoningTokens >= 0) {
                totalUsage.reasoningTokens = (totalUsage.reasoningTokens || 0) + event.reasoningTokens;
              }
              totalUsage.cacheReadTokens += cacheReadTokens;
              totalUsage.cacheWriteTokens += cacheWriteTokens;
              totalUsage.cacheInputDeltaTokens += cacheInputDeltaTokens;
              cumulativeInputTokens += inputTokens + cacheInputDeltaTokens;
              cumulativeOutputTokens += outputTokens;
              queryProgress.usageObserved(event);
              // The tool registry freezes the reporting decision for this
              // provider call; a later UpdateAgent cannot relabel earlier usage.
              yield executionPolicy?.parentFinalization ? { ...event, subAgentFinalizationUsage: true } : event;
              yield queryProgress.snapshot(progressIdentity);
              break;
            }
            case 'stop':
              sawProviderStop = true;
              stopReason = PROVIDER_STOP_REASONS.has(event.stopReason) ? event.stopReason : 'unknown';
              // Adapters may normalize the native reason before the stop (Gemini
              // reports OTHER in metadata, then stops with `unknown`).
              providerStopLabel = providerReasonLabel(event.stopReason && event.stopReason !== 'unknown'
                ? event.stopReason : providerMetadata?.stopReason);
              stopReplayUnsafe = event.replayUnsafe === true;
              providerMetadata = mergeProviderMetadata(providerMetadata, {
                stopReason: event.stopReason || 'unknown',
                ...(providerStopLabel && providerStopLabel !== stopReason ? { providerStopReason: providerStopLabel } : {}),
                ...(event.stopDetails !== undefined ? { stopDetails: event.stopDetails } : {}),
                ...(event.stopSequence !== undefined ? { stopSequence: event.stopSequence } : {}),
              });
              yield { ...event, stopReason,
                ...(providerMetadata?.stopDetails !== undefined ? { stopDetails: providerMetadata.stopDetails } : {}),
              };
              break;
            case 'error': {
              const adapterError = event.error instanceof Error
                ? event.error
                : new Error(String(event.error?.message || event.error || 'LLM stream error'));
              // The provider itself ran tools in this response (hosted/server
              // tools): replaying it could repeat their effects, so never retry.
              if (event.replayUnsafe === true) {
                const unsafeError = adapterError instanceof LLMRateLimitError || adapterError instanceof LLMServerError
                  ? Object.assign(new Error(adapterError.message), { name: adapterError.name || 'LLMStreamError',
                    code: adapterError.code, statusCode: adapterError.statusCode })
                  : adapterError;
                unsafeError.retryable = false;
                unsafeError.replayUnsafe = true;
                throw unsafeError;
              }
              adapterError.retryable = Boolean(event.retryable);
              if (event.retryable) {
                if (adapterError instanceof LLMRateLimitError || adapterError instanceof LLMServerError) {
                  throw adapterError;
                }
                throw new LLMServerError(adapterError.message, adapterError.statusCode ?? 0);
              }
              // `retryable: false` only says the failure is not transport-transient
              // (a malformed tool batch, a failed response without a code); the
              // query still retries it as an unusable response.
              adapterError.providerFailure = true;
              throw adapterError;
            }
          }
        }
        // Some proxies resolve the SSE body cleanly after AbortSignal instead
        // of throwing. Do not treat that truncated stream as a successful
        // model response or let it reach stop hooks/persistence.
        if (signal?.aborted) {
          throw new LLMAbortError();
        }
        // A stream that ends without a terminal stop was cut, and a failed stop
        // (refusal, content filter, unknown reason, context window) produced
        // nothing usable. Neither is a completion: both go to the retry and
        // recovery path below, which also keeps task-result escrow for replay.
        if (!sawProviderStop) {
          const error = new LLMServerError('Provider stream ended without a stop event; completion was not confirmed.', 0);
          error.code = 'unknown';
          error.providerFailure = true;
          throw error;
        }
        if (FAILED_PROVIDER_STOPS.has(stopReason)) {
          const stop = { stopReason, stopDetails: providerMetadata?.stopDetails, providerReason: providerStopLabel,
            // This loop's tools have not run yet, so the snapshot counts only earlier loops.
            withheldToolCalls: toolCalls.length, earlierToolRuns: queryProgress.toolExecutions };
          if (stopReason === 'model_context_window_exceeded') {
            // Retrying needs a smaller request, which the context recovery provides.
            const error = new LLMContextError(failedProviderStopMessage(stop));
            error.code = stopReason;
            error.replayUnsafe = stopReplayUnsafe;
            error.providerFailure = true;
            throw error;
          }
          throw new LLMFailedResponseError({ ...stop, replayUnsafe: stopReplayUnsafe });
        }
        if (!responseText && hasPotentiallyVisibleText(pendingVisibleText)) {
          responseText = pendingVisibleText;
          yield { type: 'text_delta', text: responseText };
        }
        if (COMPLETED_STOP_REASONS.has(stopReason) && !responseText && toolCalls.length === 0
            && !hasFinalPublication() && !duplicateReminderAwaitingResponse
            && !executionPolicy?.finalize && !progressReporting
            && this.#pendingAsyncTaskIds.size === 0 && this.#pendingTaskResultUpdates.length === 0
            && this.#pendingTaskResultMessages.length === 0 && this.#pendingUserMessages.length === 0
            && !this.#externalUserWakePending) {
          throw new LLMFailedResponseError({ stopReason: 'empty_response', withheldToolCalls: 0,
            earlierToolRuns: queryProgress.toolExecutions, replayUnsafe: stopReplayUnsafe });
        }
        // A provider terminal stop plus normal stream completion proves that
        // the request containing these task results completed successfully.
        this.#confirmAsyncTaskResults(requestAsyncTaskIds);
        const completedProviderRequest = activeProviderRequest;
        activeProviderRequest = null;
        finishProviderRequest?.(completedProviderRequest, {
          responseText,
          stopReason,
          toolCalls: toolCalls.map(tc => ({ id: tc.id, name: tc.name, input: tc.input })),
          thinkingBlocks,
          ...(providerMetadata ? { providerMetadata } : {}),
        });
        traceRequest('llm.request_complete', {
          durationMs: perfNowMs() - requestPerfStart,
          ok: true,
          detail: {
            model: currentModel,
            stopReason,
            inputTokens: totalUsage.inputTokens,
            outputTokens: totalUsage.outputTokens,
            toolCallCount: toolCalls.length,
            responseTextBytes: Buffer.byteLength(responseText, 'utf8'),
          },
        });
        const requestContextOccupancy = (totalUsage.inputTokens || 0)
          + (totalUsage.cacheInputDeltaTokens || 0)
          + (totalUsage.outputTokens || 0);
        const requestContextOccupancyRatio = requestContextOccupancy / currentContextWindow;
        if (requestContextOccupancyRatio >= maxContextOccupancyRatio) {
          maxContextOccupancyRatio = requestContextOccupancyRatio;
          peakContextTokens = requestContextOccupancy;
          peakContextWindow = currentContextWindow;
        }
        // Trigger from the peak request, but summarize the latest provider
        // state so an earlier, fuller tool loop cannot omit later reflection,
        // tool results, or the final answer from the derived artifact.
        postCompactCandidate = {
          scope: postCompactScope,
          revision: postCompactState.revision,
          deletionGeneration: postCompactState.deletionGeneration,
          sessionId: runtimeSessionId,
          turnId: queryTurnId,
          model: currentModel,
          config: requestConfig,
          adapter: requestAdapter,
          messages: [
            ...wireMessages.map(message => ({ ...message })),
            ...(toolCalls.length === 0 && responseText
              ? [{ role: 'assistant', content: responseText }]
              : []),
          ],
          contextTokens: peakContextTokens,
          contextWindow: peakContextWindow,
        };
        // This request completed normally. Preserve the actual model and the
        // adapter-resolved effort so the visible response can identify the last
        // successful provider call (including fallback-model switches).
        successfulRequestsSinceRollover += 1;
        sampleOnManualRetry = false;
        pendingServerOperation = stopReason === 'pause_turn';
        pendingServerOperationRoute = pendingServerOperation
          ? {
              model: currentModel,
              requestConfig,
              requestAdapter,
              routedProvider,
              effortModel,
              routedProtocol,
              effortProtocol,
              resolvedEffort: attemptedResolvedEffort,
              effortSource: attemptedEffortSource,
              systemPrompt: currentSystemInstructions,
              projectDoc: requestProjectDoc,
              toolDefs: structuredClone(toolDefs),
              executionPolicy,
              progressReporting,
              messages: null,
              historyMessageCount,
            }
          : null;
        lastSuccessfulModel = currentModel;
        lastSuccessfulEffort = requestEffortDecision.effective || resolvedEffort || null;
        // Stream completed without throwing — reset the retry counter so
        // the next turn starts with a clean budget. Keep any older tool results
        // compacted on this request compacted for subsequent loops of this
        // query so context moves forward instead of re-expanding old payloads.
        if (!signedAnthropicPrefix && Array.isArray(fittedRequest.meta.compactedToolCallIds)) {
          for (const callId of fittedRequest.meta.compactedToolCallIds) {
            compactedToolCallIds.add(callId);
          }
        }
        if (!signedAnthropicPrefix && Array.isArray(fittedRequest.meta.deduplicatedToolCallIds)) {
          for (const callId of fittedRequest.meta.deduplicatedToolCallIds) {
            deduplicatedToolCallIds.add(callId);
          }
        }
        consecutiveRetryableErrors = 0;
        consecutiveForbiddenErrors = 0;
        retryEffortOverride = null;
        retryStreamIdleTimeoutFloorMs = null;
        retryPreservedHighEffort = false;
        tightenOlderToolResultsOnRetry = false;
        controlReentry = false;
      } catch (err) {
        const latencyMs = Date.now() - startTime;
        if (activeProviderRequest) {
          failProviderRequest?.(activeProviderRequest, err);
          activeProviderRequest = null;
        }

        const endAttemptTrace = (attemptStopReason) => {
          this.#trace.endTurn(turnId, {
            model: currentModel,
            inputTokens: totalUsage.inputTokens,
            outputTokens: totalUsage.outputTokens,
            cacheReadTokens: totalUsage.cacheReadTokens,
            cacheWriteTokens: totalUsage.cacheWriteTokens,
            stopReason: attemptStopReason,
            ...(providerMetadata ? { providerMetadata } : {}),
            latencyMs,
            responseText,
            systemPrompt,
            messages: requestDebugMessages,
            requestInputBreakdown,
            toolCalls: toolCalls.map(tc => ({ id: tc.id, name: tc.name, input: tc.input })),
            usage: {
              inputTokens: totalUsage.inputTokens || 0,
              outputTokens: totalUsage.outputTokens || 0,
              ...(totalUsage.reasoningTokens !== undefined ? { reasoningTokens: totalUsage.reasoningTokens } : {}),
              cacheReadTokens: totalUsage.cacheReadTokens || 0,
              cacheWriteTokens: totalUsage.cacheWriteTokens || 0,
              totalInputTokens: (totalUsage.inputTokens || 0) + (totalUsage.cacheInputDeltaTokens || 0),
              totalTokens: (totalUsage.inputTokens || 0) + (totalUsage.cacheInputDeltaTokens || 0) + (totalUsage.outputTokens || 0),
            },
            ttfbMs,
            rawRequest,
            rawResponse,
          });
        };

        const prepareRetryContinuation = () => {
          if (!responseText || toolCalls.length > 0) return null;
          const partialAssistant = {
            role: 'assistant',
            content: responseText,
            incomplete: true,
            responseKind: 'progress',
            ...(providerMetadata ? { providerMetadata } : {}),
          };
          const persistedPartial = persistIncompleteAssistantOnce('retry');
          if (persistedPartial) {
            partialAssistant._persistedMessageId = persistedPartial.id;
            lastPersistedAssistantTextMessage = persistedPartial;
            retryLifecycle.lastPersistedPartial = persistedPartial;
          }
          conversationMessages.push(partialAssistant);
          fullResponseText += responseText;
          retryLifecycle.pendingContinuation = {
            role: 'user',
            content: RETRY_CONTINUATION_PROMPT,
            userAuthored: false,
          };
          return persistedPartial;
        };

        // Abort/retry/fallback are not final assistant responses. Handle them
        // before writing debug loop rows; otherwise transient DeepSeek stream
        // cuts or user stops show up as bogus `Error: Request aborted` replies.
        const earlyIsAbort = err instanceof LLMAbortError
          || err?.name === 'AbortError'
          || err?.name === 'LLMAbortError'
          || (signal?.aborted && /abort/i.test(err?.message || ''));
        if (earlyIsAbort || signal?.aborted) {
          const abortedPartial = persistIncompleteAssistantOnce('aborted');
          if (abortedPartial) {
            retryLifecycle.lastPersistedPartial = abortedPartial;
          } else if (retryLifecycle.lastPersistedPartial
              && typeof this.#conversationStore?.update === 'function') {
            const updatedPartial = this.#conversationStore.update(
              retryLifecycle.lastPersistedPartial,
              { stopReason: 'aborted' },
            );
            if (updatedPartial) retryLifecycle.lastPersistedPartial = updatedPartial;
          }
          const continuation = retryLifecycle.pendingContinuation;
          retryLifecycle.pendingContinuation = null;
          const manualRetryState = signal?.aborted && manualRetry?.isResumableInterrupt?.()
            && providerDispatchSafe && !sawProviderStop && toolCalls.length === 0
            && !executionPolicy?.finalize && !progressReporting && !prepareProviderRequest
            && err?.replayUnsafe !== true && !(err instanceof LLMPolicyError)
            && !retryLifecycle.hasAbortEscrow() && canCheckpoint()
            ? checkpointForRetry(abortedPartial, continuation) : null;
          traceRequest('llm.request_abort', {
            durationMs: perfNowMs() - requestPerfStart,
            ok: false,
            detail: {
              model: currentModel,
              abortReason: this.#abortReason || 'external',
              errorName: err?.name || null,
              signalAborted: !!signal?.aborted,
            },
          });
          endAttemptTrace('aborted');
          yield { type: 'aborted', reason: this.#abortReason || 'external', turnNumber, threadId,
            ...(manualRetryState ? { manualRetryState } : {}) };
          yield { type: 'turn_end', turnNumber, stopReason: 'aborted', threadId, terminal: true };
          break;
        }

        // Hosted tools may already have run even though no local call exists.
        const replaySafe = err?.replayUnsafe !== true && !stopReplayUnsafe;
        const isBodyOverflow = err instanceof LLMRequestTooLargeError;
        // Work Center owns durable dispatch/retry decisions through its Run
        // lease. Don't abandon paused server work or consume the reserved report.
        const canRecoverRequestSize = replaySafe && !prepareProviderRequest && err.workItemFailureKind == null
          && toolCalls.length === 0 && !responseText
          && !pendingServerOperation && !executionPolicy?.finalize && !progressReporting;
        // The scoped request may already fit. Drop speculative sections once
        // before shrinking the window or sacrificing media. No tool replay.
        if ((isBodyOverflow || err instanceof LLMContextError) && canRecoverRequestSize && !streamedOutputToCaller && !signedAnthropicPrefix
            && !shellPreloadRejected && requestProjectDoc !== projectDocContext) {
          shellPreloadRejected = true;
          endAttemptTrace(isBodyOverflow ? 'request_body_retry' : 'context_overflow_retry');
          yield { type: 'llm_retry', attempt: 1, maxRetries: 1, delayMs: 0,
            reason: isBodyOverflow ? 'request_body_recovery' : 'context_overflow_recovery', recoveryMode: 'restart',
            errorName: err.name, statusCode: err.statusCode ?? null,
            message: 'Request is too large; retrying without optional project rules.' };
          yield { type: 'turn_end', turnNumber, stopReason: 'llm_retry', threadId };
          continue;
        }
        const canRecoverImage = err instanceof LLMImageLimitError && requestImageLimits && canRecoverRequestSize;
        const rollSignedImage = canRecoverImage && signedAnthropicPrefix && successfulRequestsSinceRollover > 0
          && err.blockedByPrefix;
        if (canRecoverImage && err.gatewayManyImages && !singleImageDimensionMode.has(currentModel)) {
          // Some compatible gateways use a different many-image edge. Learn a
          // safe count once for this route/model in the current query. Preflight
          // will trim an editable copy, or roll if the new cap hits the prefix.
          singleImageDimensionMode.add(currentModel);
          endAttemptTrace('request_image_retry');
          yield { type: 'llm_retry', attempt: 1, maxRetries: 1,
            delayMs: 0, reason: 'request_image_recovery', recoveryMode: 'restart',
            errorName: err.name, statusCode: err.statusCode,
            message: 'The gateway rejected a many-image request; retrying with the newest images.' };
          yield { type: 'turn_end', turnNumber, stopReason: 'llm_retry', threadId };
          continue;
        }
        const canRecoverBody = isBodyOverflow && canRecoverRequestSize
          && bodyRecoveryAttempts < MAX_REQUEST_BODY_RECOVERY_ATTEMPTS;
        const rollSignedBody = canRecoverBody && signedAnthropicPrefix && successfulRequestsSinceRollover > 0;
        if (canRecoverBody && (rollSignedBody || requestMediaBytes > 0)) {
          bodyRecoveryAttempts++;
          // For a real 413 the gateway's exact limit is unknown. Every retry
          // must be strictly smaller and the final serialization enforces it.
          const nextCap = Math.min(learnedRequestBodyCap ?? Infinity, err.limitBytes ?? Infinity,
            err.statusCode === 413 ? Math.floor(err.requestBytes * 0.8) : err.requestBytes - 1);
          learnedRequestBodyCap = nextCap;
          mediaByteBudget = Math.min(mediaByteBudget, Math.max(0, requestMediaBytes
            - (err.requestBytes - nextCap) - Math.min(65536, Math.floor(nextCap / 10))));
          this.#trace.log?.('request_body_recovery', { sessionId: runtimeSessionId, turnId: queryTurnId,
            attempt: bodyRecoveryAttempts, requestBytes: err.requestBytes, nextCap, mediaByteBudget,
            signed: Boolean(rollSignedBody), statusCode: err.statusCode ?? null });
          if (!rollSignedBody) {
            endAttemptTrace('request_body_retry');
            yield { type: 'llm_retry', attempt: bodyRecoveryAttempts, maxRetries: MAX_REQUEST_BODY_RECOVERY_ATTEMPTS,
              delayMs: 0, reason: 'request_body_recovery', recoveryMode: 'restart',
              errorName: err.name, statusCode: err.statusCode ?? null,
              message: 'Request body is too large; retrying with attachment references. Original attachments are preserved.' };
            yield { type: 'turn_end', turnNumber, stopReason: 'llm_retry', threadId };
            continue;
          }
        }
        const isToolImageBudgetError = err instanceof ToolImagePrefixBudgetError;
        const contextNeedsRollover = !isToolImageBudgetError && (err instanceof ProviderContextBudgetError || err instanceof LLMContextError);
        const rollSignedToolImages = isToolImageBudgetError && signedAnthropicPrefix && canRecoverRequestSize;
        if (replaySafe && (rollSignedImage || rollSignedBody || rollSignedToolImages
            || (contextNeedsRollover && (signedAnthropicPrefix || rolloverSeed))) && toolCalls.length === 0
            && successfulRequestsSinceRollover > 0 && !pendingServerOperation && err?.workItemFailureKind == null) {
          endAttemptTrace('context_rollover');
          if (responseText) prepareRetryContinuation();
          rolloverCount += 1;
          yield {
            type: 'llm_retry', attempt: rolloverCount, maxRetries: rolloverCount,
            delayMs: 0, reason: 'context_rollover', recoveryMode: 'continue',
            errorName: err.name, statusCode: err.statusCode ?? null,
            message: rollSignedImage || rollSignedToolImages
              ? 'The signed context reached the image limit; continuing with recent image evidence without repeating completed tools.'
              : rollSignedBody
                ? 'Request body is too large; continuing in a fresh model context without repeating completed tools.'
                : 'Compacting conversation context and continuing in a fresh model turn.',
          };
          const sourceCursor = conversationMessages.length;
          const sourceMessages = rolloverSeed
            ? [rolloverSeed, ...conversationMessages.slice(rolloverCursor, sourceCursor)]
            : [...(postCompactState.summary ? [{ role: 'user', content: postCompactState.summary }] : []),
              ...conversationMessages.slice(0, sourceCursor)];
          try {
            const rolloverSystem = buildRequestSystemPrompt();
            const rolloverOutputReserve = Math.min(requestConfig.maxOutputTokens || resolveMaxOutputTokens(currentModel, requestConfig), resolveMaxOutputTokens(currentModel, requestConfig));
            let summary;
            let handoffKind = 'summary';
            const priorSummary = (rolloverSeed ? rolloverSummary : postCompactState.summary) || '';
            // The summary model is an optional refinement. A refusal, an empty
            // or overlong draft, or an outage after its retries must not end
            // the user's task: hand off a local record of the same history.
            const localHandoff = summaryError => {
              handoffKind = 'local';
              this.#trace.log?.('context_rollover_summary_unavailable', { sessionId: runtimeSessionId, turnId: queryTurnId,
                model: currentModel, errorName: summaryError?.name || null, statusCode: summaryError?.statusCode ?? null,
                attempts: summaryError?.rolloverAttempts ?? null, message: String(summaryError?.message || summaryError).slice(0, 200) });
              // A gateway that taught a body cap (HTTP 413) bounds this text too.
              const maxBytes = Math.max(2048, Math.min(LOCAL_HANDOFF_MAX_BYTES,
                Math.max(LOCAL_HANDOFF_MIN_BYTES, Math.floor(currentContextWindow * contextRolloverRatio / 4)),
                Number.isFinite(learnedRequestBodyCap) ? Math.floor(learnedRequestBodyCap / 8) : Infinity));
              // The ledger covers the whole tape so that no segment's calls drop
              // out after repeated local rollovers; the verbatim excerpt covers
              // only rows not already represented by the current seed.
              return contextRolloverLocalHandoff(conversationMessages.slice(0, sourceCursor),
                { maxBytes, priorSummary, tailStart: rolloverSeed ? rolloverCursor : 0 });
            };
            const reportingExcerpt = () => {
              const staticCost = estimateMessagesTokens(rolloverSystem, [])
                + approxTokens(JSON.stringify(toolDefs));
              const reportBytes = Math.max(256, Math.floor((currentContextWindow - staticCost
                - rolloverOutputReserve) / 2));
              return contextRolloverReport(sourceMessages, reportBytes);
            };
            if (executionPolicy?.finalize) {
              // Keep the sole reserved report instead of buying more summaries.
              handoffKind = 'report';
              summary = reportingExcerpt();
            } else {
              const compact = streamContextRollover({
                adapter: requestAdapter.call ? requestAdapter : this.#adapter,
                model: currentModel,
                messages: sourceMessages,
                contextWindow: Math.max(1, Math.floor(currentContextWindow * providerContextScale)),
                maxTokens: Math.min(4096, resolveMaxOutputTokens(currentModel, requestConfig)),
                signal, requestIdentity, maxRequestBodyBytes: learnedRequestBodyCap, beforeRequestDispatch: pauseCheckpoint,
                onRequestStart: () => {
                  if (isSubAgent) this.#toolRegistry?.reserveProviderRequest?.();
                },
                // Same policy as the main request. A summary step has no side
                // effects, so a transient failure repeats only that step.
                retry: { maxRetries: retryPolicy.maxRetries,
                  delayFor: (error, attempt) => retryDelay(retryPolicy, error, attempt) },
              });
              while (true) {
                // A multi-chunk summary can exhaust the allowance midway.
                // Recheck before EVERY dispatch, not just at rollover entry.
                if (isSubAgent && this.#toolRegistry?.prepareProviderRequest?.()?.finalize) {
                  await compact.return();
                  handoffKind = 'report';
                  summary = reportingExcerpt();
                  break;
                }
                let next;
                try {
                  next = await compact.next();
                } catch (summaryError) {
                  if (signal?.aborted || summaryError instanceof LLMAbortError || summaryError?.name === 'AbortError') throw summaryError;
                  summary = localHandoff(summaryError);
                  break;
                }
                if (next.done) { summary = next.value; break; }
                if (next.value.type === 'retry') {
                  const { attempt, maxRetries, delayMs, reason, error } = next.value;
                  this.#trace.log?.('context_rollover_retry', { sessionId: runtimeSessionId, turnId: queryTurnId,
                    model: currentModel, attempt, delayMs, reason,
                    errorName: error?.name || null, statusCode: error?.statusCode ?? null });
                  yield { type: 'llm_retry', attempt, maxRetries, delayMs, reason, recoveryMode: 'continue',
                    errorName: error?.name || 'Error', statusCode: error?.statusCode ?? null,
                    message: 'A context compaction request failed temporarily; retrying that step. Completed steps and tool results are kept.' };
                  continue;
                }
                const usage = next.value;
                const input = (usage.inputTokens || 0) + (usage.cacheTokensAreIncludedInInput
                  ? 0 : (usage.cacheReadTokens || 0) + (usage.cacheWriteTokens || 0));
                cumulativeInputTokens += input;
                cumulativeOutputTokens += usage.outputTokens || 0;
                queryProgress.usageObserved(usage);
                // Yield between calls so child token limits/cancellation take
                // effect before another paid map/reduce request can start.
                yield usage;
                if (signal?.aborted) throw new LLMAbortError();
              }
            }
            if (signal?.aborted) throw new LLMAbortError();
            // No native state/tool pairs enter this fresh conversation. The
            // summary is untrusted history, never a new user authorization.
            // The user's uploads stay native only while they leave at least
            // half of the pre-rollover budget for new work. A seed near the
            // threshold would roll over again after every tool step, paying
            // for another summary each time, so markers replace them instead.
            const seedInputTokens = seed => estimateHistoryMessagesTokens([seed])
              + estimateMessagesTokens(rolloverSystem, [])
              + approxTokens(JSON.stringify(toolDefs));
            const latestToolIndex = conversationMessages.findLastIndex(message => message.role === 'tool');
            let firstToolIndex = latestToolIndex;
            while (firstToolIndex > 0 && conversationMessages[firstToolIndex - 1].role === 'tool') firstToolIndex--;
            // Reattach the newest tool batch as evidence, not as calls. Do not
            // bring back batches from a segment already summarized before this one.
            const evidenceFloor = Math.max(rolloverCursor, turnStartIdx + 1);
            const latestToolRows = latestToolIndex >= evidenceFloor
              ? conversationMessages.slice(Math.max(firstToolIndex, evidenceFloor), latestToolIndex + 1) : [];
            // Apply the same projection before estimating the seed. Keep the
            // original paths with the latest evidence even if the images cannot fit.
            const evidenceRows = useSessionCompactionPolicy && (rollSignedImage || signedAnthropicPrefix)
              ? (await projectToolImages(latestToolRows, { budget: toolImageBudget, signal })).messages
              : rollSignedBody ? latestToolRows : [];
            const toolImageEvidence = wireToolImageEvidence(evidenceRows, viewImageToolPaths, projectToolImages.isImageAnnotation);
            // Keep the origin of tool images after moving them to a user-role seed.
            for (const part of toolImageEvidence) projectToolImages.markEvidence(part);
            let nextRolloverSeed = contextRolloverSeed(summary, rolloverUserRequests, { toolImageEvidence });
            const seedInputLimit = currentContextWindow * contextRolloverRatio / 2;
            const seedFits = seed => {
              const input = seedInputTokens(seed);
              return input < seedInputLimit && input + rolloverOutputReserve <= currentContextWindow;
            };
            // Use the actual route for user uploads and the latest batch. The
            // many-image threshold only limits optional carry, since it changes
            // the dimensions allowed for every image rather than total capacity.
            if (requestImageLimits && signedAnthropicPrefix && !Number.isFinite(learnedRequestBodyCap)) {
              const maxSeedImages = Math.max(0, Math.min(requestImageLimits.count, requestImageLimits.manyCount) - 1);
              const seedWith = carried => contextRolloverSeed(summary, rolloverUserRequests,
                { toolImageEvidence: [...carried, ...toolImageEvidence] });
              const carried = projectToolImages.carryEvidence(signedAnthropicPrefix.messages, nextRolloverSeed,
                toolImageBudget, { maxSeedImages, mediaByteBudget: mediaByteBudget - inlineMediaBytes([nextRolloverSeed]),
                  fitsSeed: parts => seedFits(seedWith(parts)) });
              if (carried.length) nextRolloverSeed = seedWith(carried);
            }
            if (Number.isFinite(mediaByteBudget)) [nextRolloverSeed] = trimWireMedia([nextRolloverSeed], mediaByteBudget);
            if (requestImageLimits) {
              const fittedSeed = await fitAnthropicImages([nextRolloverSeed], requestImageLimits, {
                pathForImage: projectToolImages.pathOf,
                preview: previewForRoute,
                imageKey: projectToolImages.wireKey,
                isToolEvidence: projectToolImages.isToolEvidence,
              });
              [nextRolloverSeed] = fittedSeed.messages;
            } else {
              [nextRolloverSeed] = capRequestImages([nextRolloverSeed], toolImageBudget?.count ?? MAX_REQUEST_IMAGES, {
                pathForImage: projectToolImages.pathOf,
                isImageAnnotation: projectToolImages.isPreviewAnnotation,
              }).messages;
            }
            if (!seedFits(nextRolloverSeed)) {
              nextRolloverSeed = contextRolloverSeed(summary, rolloverUserRequests, { omitMedia: true, toolImageEvidence });
            }
            // Never silently trim the last human instructions or the new
            // summary. An impossible static/configured budget stays explicit.
            const seedEstimate = seedInputTokens(nextRolloverSeed) + rolloverOutputReserve;
            if (seedEstimate > currentContextWindow) {
              throw new Error('Fresh context plus original user requests cannot fit the configured model window'
                + ` (estimated ${seedEstimate} of ${currentContextWindow} tokens)`);
            }
            rolloverSeed = nextRolloverSeed;
            rolloverSummary = handoffKind === 'summary' ? summary : priorSummary;
            rolloverCursor = sourceCursor;
            signedAnthropicPrefix = null;
            postCompactCandidate = null;
            successfulRequestsSinceRollover = 0;
            providerContextScale = 1;
            contextOverflowRecoveryAttempts = 0;
            retryEffortOverride = null;
            retryStreamIdleTimeoutFloorMs = null;
            retryPreservedHighEffort = false;
            tightenOlderToolResultsOnRetry = false;
            compactedToolCallIds.clear();
            deduplicatedToolCallIds.clear();
            fileReadObservations.clear();
            repeatedToolResultRefs.clear();
            completeReadResultIds.clear();
            // Persist only a derived cache for future user turns. It is not a
            // transcript row and never creates a second human-authored prompt.
            // A local record or report excerpt is a stopgap for this query, not
            // a summary: later turns keep the previous summary and history window.
            if (postCompactScope && handoffKind === 'summary') {
              const artifact = { summary, model: currentModel, sourceTurnId: queryTurnId,
                sourceRevision: postCompactState.revision, contextWindow: currentContextWindow,
                deletionGeneration: postCompactState.deletionGeneration, createdAt: new Date().toISOString() };
              const current = () => this.#isCurrentPostCompact(postCompactScope, postCompactState);
              try {
                if (await savePostCompact(postCompactScope.path, artifact, current) && current()) {
                  this.#postCompactSummaries.set(postCompactScope.key, artifact);
                }
              } catch { /* The in-memory seed still allows this query to continue. */ }
            }
            this.#trace.log?.('context_rollover', { sessionId: runtimeSessionId,
              turnId: queryTurnId, model: currentModel, contextWindow: currentContextWindow,
              segment: rolloverCount, sourceMessageCount: rolloverCursor, handoff: handoffKind,
              ...(rollSignedToolImages ? { imageBudgetResource: err.resource } : {}) });
            yield queryProgress.snapshot(progressIdentity);
            yield { type: 'turn_end', turnNumber, stopReason: 'llm_retry', threadId };
            continue;
          } catch (compactError) {
            if (signal?.aborted || compactError instanceof LLMAbortError || compactError?.name === 'AbortError') {
              yield { type: 'aborted', reason: this.#abortReason || 'external', turnNumber, threadId };
              yield { type: 'turn_end', turnNumber, stopReason: 'aborted', threadId, terminal: true };
              break;
            }
            // Summary failures already fell back to a local record. What remains
            // is a fresh context that cannot be built at all (for example the
            // original user requests alone exceed the window). Never drop source
            // context; report this failure, not a misleading invalid-signature error.
            err = new Error('Automatic context compaction failed; conversation and completed tool results are preserved. '
              + String(compactError?.message || compactError), { cause: compactError });
            err.code = 'CONTEXT_COMPACTION_FAILED';
            // The provider's own status explains the failure; reasonCode names the trigger.
            if (Number.isInteger(compactError?.statusCode) && compactError.statusCode > 0) {
              err.statusCode = compactError.statusCode;
            }
            if (rollSignedBody) err.reasonCode = 'request_body_too_large';
            else if (rollSignedImage || rollSignedToolImages) err.reasonCode = 'request_image_limit';
          }
        }

        const retryEligible = isReplayableProviderFailure(err);
        // The model answered but nothing usable came back; resend with a note.
        const unusableResponse = err instanceof LLMFailedResponseError || err instanceof LLMToolInputError;
        traceRequest('llm.request_error', {
          durationMs: perfNowMs() - requestPerfStart,
          ok: false,
          detail: {
            model: currentModel,
            errorName: err?.name || null,
            statusCode: err?.statusCode ?? null,
            retryable: retryEligible,
            ...(err instanceof LLMFailedResponseError ? { stopReason: err.code, providerStopReason: err.stop.providerReason ?? null } : {}),
            reasonCode: err?.reasonCode || null,
            message: String(err?.message || '').slice(0, 200),
          },
        });

        const earlyIsContentPolicy = err instanceof LLMPolicyError;
        const earlyIsContextOverflow = err instanceof LLMContextError;
        // A completed tool_call has already crossed the streaming boundary to
        // the caller. Replaying that request would publish a duplicate call and
        // leave ambiguous execution ownership, so only pre-tool failures are
        // eligible for transparent retry or model fallback. A paused Anthropic
        // server operation (`pendingServerOperation`) can only retry an
        // unchanged continuation on the same route before any output streams;
        // appending a synthetic user prompt or switching models would abandon
        // the paused response. Work Center owns the retry decision for a
        // dispatched EngineTurn: once it refused a replay
        // (failProviderRequest set workItemFailureKind), report the real cause.
        const canReplayProviderRequest = replaySafe && toolCalls.length === 0 && !executionPolicy?.finalize && !progressReporting
          && err?.workItemFailureKind == null && (!pendingServerOperation || (!responseText && !streamedOutputToCaller));
        if (earlyIsContextOverflow && canReplayProviderRequest && !signedAnthropicPrefix && !pendingServerOperation
          && contextOverflowRecoveryAttempts < 3) {
          contextOverflowRecoveryAttempts += 1;
          // The advertised window may be too generous even after scaling.
          if (requestProjectDoc !== projectDocContext) shellPreloadRejected = true;
          providerContextScale *= 0.75;
          endAttemptTrace('context_overflow_retry');
          if (responseText) prepareRetryContinuation();
          yield {
            type: 'llm_retry',
            attempt: contextOverflowRecoveryAttempts,
            maxRetries: 3,
            delayMs: 0,
            reason: 'context_overflow_recovery',
            recoveryMode: responseText ? 'continue' : 'restart',
            errorName: err.name,
            statusCode: err.statusCode ?? null,
            message: 'Provider rejected the context; retrying with a smaller request copy.',
          };
          yield { type: 'turn_end', turnNumber, stopReason: 'llm_retry', threadId };
          continue;
        }
        if (earlyIsContentPolicy && canReplayProviderRequest && !pendingServerOperation && contentPolicyRecoveryAttempts === 0) {
          contentPolicyRecoveryAttempts = 1;
          endAttemptTrace('llm_retry');
          if (responseText) prepareRetryContinuation();
          retryLifecycle.pendingContinuation = {
            role: 'user',
            content: POLICY_RECOVERY_PROMPT,
            userAuthored: false,
          };
          yield {
            type: 'llm_retry',
            attempt: 1,
            maxRetries: 1,
            delayMs: 0,
            reason: 'content_policy_recovery',
            recoveryMode: 'continue',
            errorName: err.name,
            statusCode: err.statusCode ?? 422,
            message: 'Provider content-safety rejection; retrying once with sensitive examples abstracted.',
          };
          yield { type: 'turn_end', turnNumber, stopReason: 'llm_retry', threadId };
          continue;
        }
        const preserveRetryStreamIdleFloor = () => {
          // Never shrink the stream silence timeout (or independent watchdog)
          // across retries on the same model (e.g. stepping effort down from
          // xhigh -> medium). Preserve the prior attempt's budget (including
          // disabled `0` via `Infinity`) and high-effort watchdog tier until
          // this step succeeds, rolls over, or switches model.
          if (['high', 'xhigh', 'max', 'ultra'].includes(providerRequestPolicy?.effort)) {
            retryPreservedHighEffort = true;
          }
          const currentIdleMs = providerRequestPolicy?.streamIdleTimeoutMs;
          if (currentIdleMs === 0) {
            retryStreamIdleTimeoutFloorMs = Infinity;
          } else if (Number.isFinite(currentIdleMs) && currentIdleMs > 0) {
            retryStreamIdleTimeoutFloorMs = retryStreamIdleTimeoutFloorMs === Infinity
              ? Infinity
              : Math.max(retryStreamIdleTimeoutFloorMs || 0, currentIdleMs);
          }
        };
        const earlyIsTemporaryForbidden = err instanceof LLMAuthError
          && err.statusCode === 403
          && err.temporary === true;
        const forbiddenDelayMs = retryPolicy.forbiddenRetryDelaysMs[consecutiveForbiddenErrors];
        if (earlyIsTemporaryForbidden && canReplayProviderRequest
          && consecutiveForbiddenErrors < retryPolicy.forbiddenRetryDelaysMs.length) {
          const delayMs = forbiddenDelayMs;
          consecutiveForbiddenErrors += 1;
          preserveRetryStreamIdleFloor();
          endAttemptTrace('llm_retry');
          yield {
            type: 'llm_retry',
            attempt: consecutiveForbiddenErrors,
            maxRetries: retryPolicy.forbiddenRetryDelaysMs.length,
            delayMs,
            reason: 'temporary_forbidden',
            recoveryMode: 'restart',
            errorName: err.name,
            statusCode: 403,
            message: `LLM provider returned HTTP 403; retry ${consecutiveForbiddenErrors}/${retryPolicy.forbiddenRetryDelaysMs.length}`,
          };
          const slept = await sleepWithAbort(delayMs, signal);
          if (!slept || signal?.aborted) {
            yield { type: 'aborted', reason: this.#abortReason || 'external', turnNumber, threadId };
            yield { type: 'turn_end', turnNumber, stopReason: 'aborted', threadId, terminal: true };
            break;
          }
          yield { type: 'turn_end', turnNumber, stopReason: 'llm_retry', threadId };
          continue;
        }
        if (retryEligible && canReplayProviderRequest && (!pendingServerOperation || !unusableResponse)) {
          const delay = retryDelay(retryPolicy, err, consecutiveRetryableErrors + 1);
          if (consecutiveRetryableErrors < retryPolicy.maxRetries) {
            consecutiveRetryableErrors += 1;
            const { delayMs } = delay;
            const reason = unusableResponse ? 'unusable_response' : delay.reason;
            // A retry is a brand-new provider request. Replaying the original
            // request after forwarding partial text duplicates that text in
            // the UI and can make the model restart its answer. Preserve the
            // accepted prefix as an incomplete assistant boundary, then ask
            // the next request to continue from it.
            const recoveryMode = responseText && toolCalls.length === 0 ? 'continue' : 'restart';
            endAttemptTrace('llm_retry');
            if (recoveryMode === 'continue') prepareRetryContinuation();
            else if (unusableResponse && !retryLifecycle.pendingContinuation) {
              // Resending the identical request tends to reproduce an empty or
              // malformed answer; one note asks for an answer or a valid call.
              // Add it once per query segment, never stacked on the last one.
              const last = conversationMessages.at(-1);
              if (!(last?.role === 'user' && last.content === UNUSABLE_RESPONSE_RETRY_PROMPT)) {
                retryLifecycle.pendingContinuation = {
                  role: 'user',
                  content: UNUSABLE_RESPONSE_RETRY_PROMPT,
                  userAuthored: false,
                };
              }
            }
            let retryEffortFrom = null;
            let retryEffortTo = null;
            preserveRetryStreamIdleFloor();
            if (err instanceof LLMHeadersTimeoutError || err instanceof LLMStreamIdleTimeoutError) {
              // Tighten older tool results on the provider copy (the latest
              // batch stays lossless) and step effort down one supported tier
              // for this retry only; effort climbs back on the next successful
              // loop while compacted older tool results stay compacted.
              if (!signedAnthropicPrefix && !pendingServerOperation) tightenOlderToolResultsOnRetry = true;
              const { attemptedEffort, steppedDown } = pendingServerOperation
                ? { attemptedEffort: null, steppedDown: null }
                : resolveNextLowerEffort();
              if (steppedDown) {
                retryEffortFrom = attemptedEffort;
                retryEffortTo = steppedDown;
                retryEffortOverride = steppedDown;
              }
            }
            yield {
              type: 'llm_retry',
              attempt: consecutiveRetryableErrors,
              maxRetries: retryPolicy.maxRetries,
              delayMs,
              reason,
              recoveryMode,
              errorName: err.name,
              statusCode: err.statusCode ?? null,
              message: String(err.retryNotice || err.message || '').slice(0, 300),
              ...(retryEffortTo ? { effortFrom: retryEffortFrom, effortTo: retryEffortTo } : {}),
            };
            const slept = await sleepWithAbort(delayMs, signal);
            if (!slept || signal?.aborted) {
              const partial = persistIncompleteAssistantOnce('aborted');
              if (!partial && retryLifecycle.lastPersistedPartial
                  && typeof this.#conversationStore?.update === 'function') {
                const abortedPartial = this.#conversationStore.update(
                  retryLifecycle.lastPersistedPartial,
                  { stopReason: 'aborted' },
                );
                if (abortedPartial) retryLifecycle.lastPersistedPartial = abortedPartial;
              }
              retryLifecycle.pendingContinuation = null;
              yield { type: 'aborted', reason: this.#abortReason || 'external', turnNumber, threadId };
              yield { type: 'turn_end', turnNumber, stopReason: 'aborted', threadId, terminal: true };
              break;
            }
            yield { type: 'turn_end', turnNumber, stopReason: 'llm_retry', threadId };
            continue;
          }
        }

        const earlyFallbackModel = requestConfig.fallbackModel;
        const fallbackEligible = retryEligible || err instanceof LLMInvalidRequestError;
        if (earlyFallbackModel && earlyFallbackModel !== currentModel
          && fallbackEligible && canReplayProviderRequest && !pendingServerOperation) {
          endAttemptTrace('fallback_retry');
          prepareRetryContinuation();
          yield { type: 'fallback', from: currentModel, to: earlyFallbackModel, reason: err.message };
          currentModel = earlyFallbackModel;
          consecutiveRetryableErrors = 0;
          consecutiveForbiddenErrors = 0;
          retryEffortOverride = null;
          retryStreamIdleTimeoutFloorMs = null;
          retryPreservedHighEffort = false;
          tightenOlderToolResultsOnRetry = false;
          yield { type: 'turn_end', turnNumber, stopReason: 'fallback_retry', threadId };
          continue;
        }

        if (err instanceof LLMFailedResponseError && consecutiveRetryableErrors > 0) {
          err.withRetries(consecutiveRetryableErrors);
        }
        if (err instanceof LLMHeadersTimeoutError) {
          const retried = consecutiveRetryableErrors + consecutiveForbiddenErrors;
          const retryCount = retried && !(err instanceof LLMFailedResponseError)
            ? ` Retried ${plural(retried, 'time', 'times')}.` : '';
          const kept = queryProgress.toolExecutions > 0 && !(err instanceof LLMFailedResponseError)
            ? ' Completed tool results are kept.' : '';
          err.message += retryCount + kept;
        }
        // A later fresh request can fail before producing text. In that case the
        // durable assistant prefix belongs to this same query and must leave the
        // transient `retry` state even though the current attempt persisted none.
        // This is a failed model request, not failed/ambiguous tool dispatch.
        // Do not hand out checkpoints for provider-managed work, policy
        // refusals, completed publications, or unsettled asynchronous results.
        const canResume = canCheckpoint() && canReplayProviderRequest && !(err instanceof LLMPolicyError)
          && err.code !== 'refusal' && !err.stop?.stopDetails
          && (retryEligible || err instanceof LLMAuthError || err instanceof LLMContextError
            || err instanceof LLMRequestTooLargeError || err instanceof LLMImageLimitError
            || err instanceof LLMInvalidRequestError
            || err instanceof ProviderStateError || err instanceof ProviderContextBudgetError
            || err.code === 'CONTEXT_COMPACTION_FAILED');
        const persistedErrorPartial = persistIncompleteAssistantOnce('error');
        if (persistedErrorPartial) {
          retryLifecycle.lastPersistedPartial = persistedErrorPartial;
        } else if (retryLifecycle.lastPersistedPartial
          && typeof this.#conversationStore?.update === 'function') {
          const errorPartial = this.#conversationStore.update(
            retryLifecycle.lastPersistedPartial,
            { stopReason: 'error' },
          );
          if (errorPartial) retryLifecycle.lastPersistedPartial = errorPartial;
        }
        const pendingManualContinuation = retryLifecycle.pendingContinuation;
        retryLifecycle.pendingContinuation = null;

        this.#trace.endTurn(turnId, {
          model: currentModel,
          inputTokens: totalUsage.inputTokens,
          outputTokens: totalUsage.outputTokens,
          cacheReadTokens: totalUsage.cacheReadTokens,
          cacheWriteTokens: totalUsage.cacheWriteTokens,
          stopReason: 'error',
          ...(providerMetadata ? { providerMetadata } : {}),
          latencyMs,
          responseText,
          // fix-vp-multi-thread (bug 4): persist the snapshot on the
          // error path too — failure traces are the most valuable for
          // hydration.
          systemPrompt,
          messages: requestDebugMessages,
          requestInputBreakdown,
          toolCalls: toolCalls.map(tc => ({ id: tc.id, name: tc.name, input: tc.input })),
          usage: {
            inputTokens: totalUsage.inputTokens || 0,
            outputTokens: totalUsage.outputTokens || 0,
            ...(totalUsage.reasoningTokens !== undefined ? { reasoningTokens: totalUsage.reasoningTokens } : {}),
            cacheReadTokens: totalUsage.cacheReadTokens || 0,
            cacheWriteTokens: totalUsage.cacheWriteTokens || 0,
            totalInputTokens: (totalUsage.inputTokens || 0) + (totalUsage.cacheInputDeltaTokens || 0),
            totalTokens: (totalUsage.inputTokens || 0) + (totalUsage.cacheInputDeltaTokens || 0) + (totalUsage.outputTokens || 0),
          },
          ttfbMs,
          rawRequest,
          rawResponse,
        });

        // Emit `loop` event for error path too (was `debug_turn`).
        const errLoopInputTokens = (totalUsage.inputTokens || 0) + (totalUsage.cacheInputDeltaTokens || 0);
        const errLoopOutputTokens = totalUsage.outputTokens || 0;
        yield {
          type: 'loop',
          turnId: queryTurnId,
          threadId,
          loopNumber: turnNumber,
          model: currentModel,
          systemPrompt,
          messages: requestDebugMessages,
          requestInputBreakdown,
          response: responseText || `Error: ${err.message}`,
          toolCalls: toolCalls.map(tc => ({ id: tc.id, name: tc.name, input: tc.input })),
          usage: {
            inputTokens: totalUsage.inputTokens || 0,
            outputTokens: errLoopOutputTokens,
            ...(totalUsage.reasoningTokens !== undefined ? { reasoningTokens: totalUsage.reasoningTokens } : {}),
            cacheReadTokens: totalUsage.cacheReadTokens || 0,
            cacheWriteTokens: totalUsage.cacheWriteTokens || 0,
            totalInputTokens: errLoopInputTokens,
            totalTokens: errLoopInputTokens + errLoopOutputTokens,
          },
          latencyMs,
          ttfbMs,
          stopReason: 'error',
          // feat-debug-timestamp: epoch ms when this loop completed
          // (request end). The panel uses this to print HH:MM:SS per
          // loop; falls back to turn.openedAt + cumulative latency
          // when missing for hydrated-from-disk loops.
          at: Date.now(),
          rawRequest,
          rawResponse,
        };


        const errorEvent = {
          type: 'error',
          error: err,
          // Retryable only when replay was actually allowed: a parent model must
          // not be invited to retry a published call or a Work Center refusal.
          retryable: retryEligible && canReplayProviderRequest,
          // Failed stops keep their reason as the error code (refusal, unknown).
          ...(err instanceof LLMFailedResponseError ? { code: err.code } : {}),
        };
        if (err instanceof LLMHeadersTimeoutError) {
          errorEvent.reason = err.reasonCode;
          errorEvent.retryExhausted = canReplayProviderRequest
            && consecutiveRetryableErrors >= retryPolicy.maxRetries;
          errorEvent.retryAttempts = consecutiveRetryableErrors + consecutiveForbiddenErrors;
          errorEvent.maxRetries = retryPolicy.maxRetries;
        } else if (err instanceof LLMStreamIdleTimeoutError) {
          errorEvent.reason = 'stream_idle_timeout';
          errorEvent.retryExhausted = canReplayProviderRequest
            && consecutiveRetryableErrors >= retryPolicy.maxRetries;
          errorEvent.retryAttempts = consecutiveRetryableErrors;
          errorEvent.maxRetries = retryPolicy.maxRetries;
        } else if (err instanceof LLMRequestTooLargeError || err instanceof LLMImageLimitError) {
          errorEvent.reason = err.reasonCode;
        } else if (err instanceof LLMPolicyError) {
          // One sanitized recovery, then the ordinary retries.
          errorEvent.reason = 'content_policy_denied';
          errorEvent.retryExhausted = contentPolicyRecoveryAttempts >= 1;
          errorEvent.retryAttempts = contentPolicyRecoveryAttempts + consecutiveRetryableErrors;
          errorEvent.maxRetries = 1 + (retryEligible && canReplayProviderRequest ? retryPolicy.maxRetries : 0);
        } else if (retryEligible && canReplayProviderRequest) {
          errorEvent.retryExhausted = consecutiveRetryableErrors >= retryPolicy.maxRetries;
          errorEvent.retryAttempts = consecutiveRetryableErrors;
          errorEvent.maxRetries = retryPolicy.maxRetries;
        }
        if (canResume) errorEvent.manualRetryState = checkpointForRetry(persistedErrorPartial, pendingManualContinuation);
        else if (manualRetry) errorEvent.resumeUnavailable = 'unsafe';
        yield errorEvent;
        yield {
          type: 'turn_end',
          turnNumber,
          stopReason: 'error',
          threadId,
          terminal: true,
          detail: {
            errorName: err?.name || 'Error',
            statusCode: err?.statusCode ?? null,
            reason: errorEvent.reason || err?.reasonCode || null,
          },
        };
        break;
      }

      const latencyMs = Date.now() - startTime;

      const turnInputTokens = (totalUsage.inputTokens || 0) + (totalUsage.cacheInputDeltaTokens || 0);
      const turnOutputTokens = totalUsage.outputTokens || 0;

      // Record turn in debug trace
      this.#trace.endTurn(turnId, {
        model: currentModel,
        inputTokens: totalUsage.inputTokens,
        outputTokens: totalUsage.outputTokens,
        cacheReadTokens: totalUsage.cacheReadTokens,
        cacheWriteTokens: totalUsage.cacheWriteTokens,
        stopReason,
        ...(providerMetadata ? { providerMetadata } : {}),
        latencyMs,
        responseText,
        // fix-vp-multi-thread (bug 4): persist the full per-loop
        // snapshot. The frontend debug panel only renders what it has
        // in-memory — without these columns the user can never see
        // history from before the panel was opened.
        systemPrompt,
        messages: requestDebugMessages,
        requestInputBreakdown,
        toolCalls: toolCalls.map(tc => ({ id: tc.id, name: tc.name, input: tc.input })),
        usage: {
          inputTokens: totalUsage.inputTokens || 0,
          outputTokens: totalUsage.outputTokens || 0,
          ...(totalUsage.reasoningTokens !== undefined ? { reasoningTokens: totalUsage.reasoningTokens } : {}),
          cacheReadTokens: totalUsage.cacheReadTokens || 0,
          cacheWriteTokens: totalUsage.cacheWriteTokens || 0,
          totalInputTokens: turnInputTokens,
          totalTokens: turnInputTokens + turnOutputTokens,
        },
        ttfbMs,
        rawRequest,
        rawResponse,
      });

      // Build and durably append this completed provider response before
      // yielding any post-stream diagnostics. A consumer may stop iterating at
      // any yield; persistence therefore cannot wait for turn_end or even the
      // debug `loop` event below.
      // The complete exchange is already owned by the per-loop debug trace.
      // Keeping it on model history retains every previous request and makes
      // subsequent debug snapshots grow with cumulative request bodies.
      const assistantMsg = { role: 'assistant',
        // An ongoing provider operation may require replay of its exact signed parts.
        content: responseText || (providerState && (toolCalls.length || stopReason === 'pause_turn') ? pendingVisibleText : ''),
        responseKind: 'progress',
        ...(providerMetadata ? { providerMetadata } : {}),
      };
      // Failed stops never reach here: they were retried or reported above.
      if (toolCalls.length > 0) {
        assistantMsg.toolCalls = toolCalls.map(tc => ({
          id: tc.id,
          name: tc.name,
          input: tc.input,
        }));
      }
      const boundProviderState = bindProviderState(providerState, assistantMsg);
      if (boundProviderState) assistantMsg.providerState = boundProviderState;
      if (pendingServerOperation && pendingServerOperationRoute && lastSentWireMessages) {
        pendingServerOperationRoute.messages = [
          ...projectToolImages.copySnapshot(lastSentWireMessages),
          assistantMsg,
        ];
        pendingServerOperationRoute.historyMessageCount = lastSentHistoryMessageCount;
      }
      // Only prefix-enforced models need an append-only request tape. Legacy
      // Claude signatures alone do not imply support for inline system/tools.
      if (requestPrefixSnapshot && (signedAnthropicPrefix || (boundProviderState?.protocol === 'anthropic'
          && boundProviderState.requestPrefix))) {
        signedAnthropicPrefix = { ...requestPrefixSnapshot,
          inputTokens: completeInputUsage ? turnInputTokens
            : Math.max(turnInputTokens, requestPrefixSnapshot.inputTokenFloor), outputTokens: turnOutputTokens,
        };
      }
      // New private reasoning is persisted only with verified provider ownership;
      // never downgrade it to the origin-free legacy thinkingBlocks format.
      if (vpPersona && vpPersona.vpId) {
        const planForThisVp = (vpPlan && typeof vpPlan === 'object'
          && typeof vpPlan.vpId === 'string' && vpPlan.vpId === vpPersona.vpId)
          ? vpPlan
          : null;
        attachRouterPlan(assistantMsg, {
          vpId: vpPersona.vpId,
          forwardQuery: planForThisVp && planForThisVp.forwardQuery
            ? planForThisVp.forwardQuery
            : { userOriginal: prompt || '', intent: '' },
          preselect: planForThisVp && planForThisVp.preselect
            ? planForThisVp.preselect
            : undefined,
          thinking: planForThisVp && (planForThisVp.thinking === 'high' || planForThisVp.thinking === 'max')
            ? planForThisVp.thinking
            : null,
          thinkingReason: planForThisVp && typeof planForThisVp.thinkingReason === 'string'
            ? planForThisVp.thinkingReason
            : '',
        });
      }
      const previousImageAnchorMessage = displayImageAnchorMessage;
      if (previousImageAnchorMessage && typeof this.#conversationStore?.update === 'function') {
        const cleared = this.#conversationStore.update(previousImageAnchorMessage, { imageAssetAnchor: false });
        if (cleared) displayImageAnchorMessage = null;
      }
      if (previousImageAnchorMessage && displayImageAnchorMessage === null) assistantMsg.imageAssetAnchor = true;
      const persistedAssistantMessage = this.#persistConversationMessage(assistantMsg, {
        sessionId: runtimeSessionId,
        turnId: vpTurnId || queryTurnId,
        model: currentModel,
        stopReason,
        incomplete: stopReason === 'pause_turn',
        strict: sessionPeerTurn,
        executionOrigin,
      });
      if (persistedAssistantMessage) {
        assistantMsg._persistedMessageId = persistedAssistantMessage.id;
        if (assistantMsg.imageAssetAnchor) displayImageAnchorMessage = persistedAssistantMessage;
        lastPersistedAssistantMessage = persistedAssistantMessage;
      }
      if (responseText.trim() && persistedAssistantMessage) {
        lastPersistedAssistantTextMessage = persistedAssistantMessage;
        retryLifecycle.usageAnchor = persistedAssistantMessage;
      }
      if (previousImageAnchorMessage && displayImageAnchorMessage === null && !persistedAssistantMessage) {
        const restored = this.#conversationStore.update(previousImageAnchorMessage, { imageAssetAnchor: true });
        displayImageAnchorMessage = restored || null;
      }

      // Emit `loop` event for the debug panel.
      // feat-6af5f9f1 PR B: a Loop is one LLM call inside a Turn. The wire
      // event was historically named `debug_turn` and carried `turnNumber`,
      // which is misleading — it's per-LLM-call, not per-user-prompt.
      // We emit the new shape (turnId + loopNumber) and keep totalTokens
      // pre-computed so the UI doesn't have to.
      // task-331: preserve toolCalls / toolCallId / isError on each message
      // so the panel can render function_call requests and their paired
      // tool_result responses across loops.
      const loopInputTokens = (totalUsage.inputTokens || 0) + (totalUsage.cacheInputDeltaTokens || 0);
      const loopOutputTokens = totalUsage.outputTokens || 0;
      yield {
        type: 'loop',
        turnId: queryTurnId,
        loopNumber: turnNumber,
        model: currentModel,
        systemPrompt,
        messages: requestDebugMessages,
        requestInputBreakdown,
        response: responseText,
        toolCalls: toolCalls.map(tc => ({ id: tc.id, name: tc.name, input: tc.input })),
        usage: {
          inputTokens: totalUsage.inputTokens || 0,
          outputTokens: loopOutputTokens,
          ...(totalUsage.reasoningTokens !== undefined ? { reasoningTokens: totalUsage.reasoningTokens } : {}),
          cacheReadTokens: totalUsage.cacheReadTokens || 0,
          cacheWriteTokens: totalUsage.cacheWriteTokens || 0,
          totalInputTokens: loopInputTokens,
          totalTokens: loopInputTokens + loopOutputTokens,
        },
        latencyMs,
        ttfbMs,
        stopReason,
        ...(providerMetadata ? { providerMetadata } : {}),
        // feat-debug-timestamp: epoch ms when this loop completed
        // (request end). The panel uses this to print HH:MM:SS per
        // loop; falls back to turn.openedAt + cumulative latency
        // when missing for hydrated-from-disk loops.
        at: Date.now(),
        rawRequest,
        rawResponse,
      };

      // Keep the same durable assistant object in the live model history.
      // Private router metadata is stripped only at the next wire boundary.
      conversationMessages.push(assistantMsg);
      fullResponseText += responseText;

      // The reporting allowance is exactly one provider response, not another
      // investigation loop. Ignore unsolicited calls even from a noncompliant
      // adapter, and never auto-continue a truncated reporting response.
      const loopProgress = queryProgress.snapshot(progressIdentity);
      yield loopProgress;
      // Normal tool calls have already been persisted. On abort let that batch
      // reach the skipped-result path so every call remains durably paired.
      if (signal?.aborted && (toolCalls.length === 0 || executionPolicy?.finalize || progressReporting)) {
        yield { type: 'aborted', reason: this.#abortReason || 'external', turnNumber, threadId };
        yield { type: 'turn_end', turnNumber, stopReason: 'aborted', threadId, terminal: true };
        break;
      }
      if (stopReason === 'pause_turn') {
        // A paused server/MCP operation is not safe to resubmit as a new user
        // request. Without the full native response there is nothing to resume.
        if (!boundProviderState || boundProviderState.protocol !== 'anthropic'
            || !Array.isArray(boundProviderState.items) || boundProviderState.items.length === 0) {
          yield { type: 'error', error: 'The provider paused but its exact response cannot be replayed. Automatic continuation was stopped to avoid repeating server-side operations.',
            code: 'provider_pause_not_replayable', retryable: false, threadId };
          yield { type: 'turn_end', turnNumber, stopReason, threadId, terminal: true };
          break;
        }
        if (pauseContinueTurns < MAX_PAUSE_CONTINUE_TURNS) {
          pauseContinueTurns++;
          // Anthropic resumes the exact assistant response (including bound
          // native state), not a newly invented user request such as Continue.
          yield { type: 'turn_end', turnNumber, stopReason: 'pause_turn_continue', threadId };
          continue;
        }
        yield { type: 'error', error: 'The provider repeatedly paused its response; automatic continuation limit reached. The task is not confirmed complete.',
          code: 'provider_pause_limit', retryable: false, threadId };
        yield { type: 'turn_end', turnNumber, stopReason, threadId, terminal: true };
        break;
      }
      if (executionPolicy?.finalize || progressReporting) {
        if (progressReporting) {
          // An owned completion accepted during this tool-free stream resets
          // progress. Resume at the normal pre-stream drains so both updated
          // tool rows and folded/message deliveries reach the next request.
          if (!progressReportPending) {
            yield { type: 'turn_end', turnNumber, stopReason: 'async_task_continue', threadId };
            continue;
          }
          // The reporting allowance cannot discard input accepted during its
          // stream. Honor the same atomic input-close fence as normal endings.
          let appended = this.#drainPendingUserMessages(drainPendingUserMessages);
          if (appended.length === 0 && typeof closePendingUserInput === 'function' && !closePendingUserInput()) {
            appended = this.#drainPendingUserMessages(drainPendingUserMessages);
            if (appended.length === 0) throw new Error('Could not close pending user input for progress report');
          }
          if (appended.length > 0) {
            syncProgressInput(appended);
            for (const item of appended) {
              this.#persistAppendedUserMessage(item, runtimeSessionId);
              conversationMessages.push({ role: 'user', content: item.content });
              if (!item.internal) rolloverUserRequests.push({ role: 'user', content: item.content });
              yield { type: 'user_append', turnId: queryTurnId, loopNumber: turnNumber, threadId,
                preview: String(item.preview || '').slice(0, 200), internal: Boolean(item.internal) };
            }
            yield { type: 'turn_end', turnNumber, stopReason: 'user_append_continue', threadId };
            continue;
          }
          // No more same-turn deliveries after this decision. Later task
          // completions must use the coordinator rescue path, not be accepted
          // between the final report/error yields and terminal turn_end.
          this.retireAsyncTasks('no_progress');
          if (!responseText.trim()) {
            const report = 'Execution paused after repeated tool results or failures without observed progress. The requested task is not confirmed complete. Review the preceding tool results and resolve the blocker before resuming.';
            this.#persistConversationMessage({ role: 'assistant', content: report, responseKind: 'progress' }, { sessionId: runtimeSessionId, turnId: queryTurnId, model: currentModel, stopReason: 'no_progress', executionOrigin });
            yield { type: 'text_delta', text: report, threadId };
          }
          if (!signal?.aborted) yield { type: 'error', error: 'Execution paused after repeated non-progress batches; task completion was not verified.', code: 'no_progress', retryable: false };
        }
        if (signal?.aborted) yield { type: 'aborted', reason: this.#abortReason || 'external', turnNumber, threadId };
        yield { type: 'turn_end', turnNumber, stopReason: signal?.aborted ? 'aborted' : progressReporting ? 'no_progress' : 'budget_report', threadId, terminal: true };
        break;
      }

      // ─── Handle max_tokens → auto-continue ────────────
      // A suppressed call leaves a synthetic reminder as the latest user
      // message. Some models answer it with an empty end_turn. Continue exactly
      // once so suppression cannot silently abandon the user's task.
      if (duplicateReminderAwaitingResponse) {
        if (responseText.trim() || toolCalls.length > 0) {
          duplicateReminderAwaitingResponse = false;
        } else {
          duplicateReminderAwaitingResponse = false;
          conversationMessages.push({
            role: 'user',
            content: '[system note] The duplicate tool call was suppressed, but the current user task is still active. Continue toward the requested outcome using the prior result or a different action; do not end the turn solely because the duplicate was blocked.',
          });
          yield { type: 'turn_end', turnNumber, stopReason: 'duplicate_tool_continue', threadId };
          continue;
        }
      }

      const isEmptyMaxTokens = stopReason === 'max_tokens' && !responseText.trim() && toolCalls.length === 0;
      if (!isEmptyMaxTokens) consecutiveEmptyMaxTokens = 0;

      if (stopReason === 'max_tokens' && toolCalls.length === 0 && continueTurns < MAX_CONTINUE_TURNS) {
        if (isEmptyMaxTokens) {
          const { attemptedEffort, steppedDown } = resolveNextLowerEffort();
          // Always allow one recovery attempt with explicit concise-action
          // guidance; only allow a second consecutive empty-output continuation
          // when effort can actually step down further so reasoning models
          // cannot loop endlessly at the same cap burning max_output_tokens.
          const canRecoverEmptyMaxTokens = consecutiveEmptyMaxTokens < MAX_EMPTY_MAX_TOKENS_CONTINUES
            && (consecutiveEmptyMaxTokens === 0 || Boolean(steppedDown));
          if (canRecoverEmptyMaxTokens) {
            continueTurns++;
            consecutiveEmptyMaxTokens++;
            if (steppedDown) retryEffortOverride = steppedDown;
            const continueMessage = { role: 'user', content: MAX_TOKENS_EMPTY_OUTPUT_CONTINUE_PROMPT };
            this.#persistConversationMessage(continueMessage, { sessionId: runtimeSessionId });
            conversationMessages.push(continueMessage);
            yield {
              type: 'turn_end',
              turnNumber,
              stopReason: 'max_tokens_continue',
              threadId,
              ...(steppedDown ? { effortFrom: attemptedEffort, effortTo: steppedDown } : {}),
            };
            continue; // loop back to call adapter again
          }
        } else {
          continueTurns++;
          // This synthetic continuation is part of the model-visible protocol.
          // Persist it before the next provider request so a crash does not leave
          // the completed assistant row without its following user boundary.
          const continueMessage = { role: 'user', content: 'Continue' };
          this.#persistConversationMessage(continueMessage, { sessionId: runtimeSessionId });
          conversationMessages.push(continueMessage);
          yield { type: 'turn_end', turnNumber, stopReason: 'max_tokens_continue', threadId };
          continue; // loop back to call adapter again
        }
      }

      // If new user input was appended while this loop was streaming and
      // there are no tools to force another loop, splice it now and continue
      // instead of ending the thread. A tool response must execute first: an
      // append between assistant(toolCalls) and its tool results would break
      // the provider protocol and discard the entire tool batch. The regular
      // pre-stream drain on the next iteration appends input after those results.
      if (toolCalls.length === 0) {
        const appendedAfterAssistant = this.#drainPendingUserMessages(drainPendingUserMessages);
        if (appendedAfterAssistant.length > 0) {
          syncProgressInput(appendedAfterAssistant);
          for (const item of appendedAfterAssistant) {
            this.#persistAppendedUserMessage(item, runtimeSessionId);
            conversationMessages.push({ role: 'user', content: item.content });
            if (!item.internal) rolloverUserRequests.push({ role: 'user', content: item.content });
            yield {
              type: 'user_append',
              turnId: queryTurnId,
              loopNumber: turnNumber,
              threadId,
              preview: String(item.preview || '').slice(0, 200),
              internal: Boolean(item.internal),
            };
          }
          yield { type: 'turn_end', turnNumber, stopReason: 'user_append_continue', threadId };
          continue;
        }
      }

      // If no tool calls, we're done — UNLESS we still own a pending
      // result-producing async task. Persistent shell tasks never register
      // here; they remain visible in TaskManager without holding this turn.
      // Registered tasks stay live until they terminate (or the user appends,
      // or abort). The model already
      // said end_turn; we just defer finalization by parking on the
      // wait queue, then splice the synthetic task-result message in
      // and run one more adapter loop. This matches the contract the
      // bridge documents for `formatTaskResultForVp`: "Consume it now:
      // tell the user the outcome or continue the work. Do not wait
      // for another user turn."
      if ((stopReason !== 'tool_use' || toolCalls.length === 0)
          && (this.#pendingAsyncTaskIds.size > 0
            || this.#pendingTaskResultUpdates.length > 0 || this.#pendingTaskResultMessages.length > 0)
          && !signal?.aborted) {
        const asyncTaskWaitTimeoutMs = this.#asyncTaskWaitTimeoutMs();
        const deferredTaskIds = [];
        // Drop into a wait loop. The loop wakes on (a) any task
        // terminal event delivered via `notifyAsyncTaskCompleted`, (b)
        // a fresh user append (which is honored as a higher priority
        // user input), or (c) abort. On wake we re-check: if either
        // queue has content, drain + splice + continue the outer loop.
        // If both queues are empty AND we still have pending tasks AND
        // we're not aborted, wait only until the oldest tracked task has
        // been silent for the bounded window. Stale ownership is then
        // released so a later terminal event uses the rescue-turn path.
        yield {
          type: 'async_task_wait_start',
          turnId: queryTurnId,
          loopNumber: turnNumber,
          threadId,
          pendingTaskIds: Array.from(this.#pendingAsyncTaskIds),
        };
        // Race-safe wait: a `notifyAsyncTaskCompleted` callback that
        // arrives synchronously between `yield` and the `await` below
        // (e.g. the bridge handles a task event in the same microtask
        // as the wait_start event) will already have populated the
        // queues, so #waitForAsyncWake resolves immediately on its
        // fast-path check. Drain BEFORE deciding to continue so we
        // never "fall through" with content sitting in either queue.
        while (!signal?.aborted
               && this.#pendingTaskResultMessages.length === 0
               && this.#pendingTaskResultUpdates.length === 0
               && this.#pendingUserMessages.length === 0
               && !this.#externalUserWakePending) {
          if (this.#pendingAsyncTaskIds.size === 0) break;
          const pauseBeforeAsyncWait = pauseCheckpoint?.();
          if (pauseBeforeAsyncWait) { await pauseBeforeAsyncWait; continue; }
          const waitMs = this.#nextAsyncTaskWaitMs(asyncTaskWaitTimeoutMs);
          if (await this.#waitForAsyncWake(signal, waitMs) === 'timeout') {
            deferredTaskIds.push(...this.#deferExpiredAsyncTasks(asyncTaskWaitTimeoutMs));
          }
        }
        yield {
          type: 'async_task_wait_end',
          turnId: queryTurnId,
          loopNumber: turnNumber,
          threadId,
          aborted: Boolean(signal?.aborted),
          remainingTaskIds: Array.from(this.#pendingAsyncTaskIds),
          timedOut: deferredTaskIds.length > 0,
          deferredTaskIds,
        };
        if (signal?.aborted) {
          yield { type: 'aborted', reason: this.#abortReason || 'external', turnNumber, threadId };
          yield { type: 'turn_end', turnNumber, stopReason: 'aborted', threadId, terminal: true };
          break;
        }
        if (!signal?.aborted) {
          const taskResultUpdatesAfterAsyncWait = this.#drainPendingTaskResultUpdates(conversationMessages, requestConfig.language);
          if (taskResultUpdatesAfterAsyncWait.length > 0) {
            // This drain bypasses the next loop's pre-stream drain. A task
            // that completed while we waited may have changed the workspace,
            // so it is the same cache synchronization boundary.
            invalidateReadOnlyToolReuse();
            resetProgressEvidence();
            for (const update of taskResultUpdatesAfterAsyncWait) {
              yield {
                type: 'tool_result_update',
                turnId: queryTurnId,
                loopNumber: turnNumber,
                threadId,
                taskId: update.taskId,
                toolCallId: update.toolCallId,
                content: update.content,
                preview: update.preview,
              };
            }
            controlReentry = true;
            yield { type: 'turn_end', turnNumber, stopReason: 'async_task_continue', threadId };
            continue;
          }
          const appendedAfterAsyncWait = this.#drainPendingUserMessages(drainPendingUserMessages);
          if (appendedAfterAsyncWait.length > 0) {
            syncProgressInput(appendedAfterAsyncWait);
            for (const item of appendedAfterAsyncWait) {
              this.#persistAppendedUserMessage(item, runtimeSessionId);
              conversationMessages.push({ role: 'user', content: item.content });
              if (!item.internal) rolloverUserRequests.push({ role: 'user', content: item.content });
              yield {
                type: 'user_append',
                turnId: queryTurnId,
                loopNumber: turnNumber,
                threadId,
                preview: String(item.preview || '').slice(0, 200),
                internal: Boolean(item.internal),
                taskId: typeof item.taskId === 'string' ? item.taskId : undefined,
              };
            }
            yield { type: 'turn_end', turnNumber, stopReason: 'async_task_continue', threadId };
            continue;
          }
        }
        // If we fall through here, task ownership was released without a
        // payload (engine teardown / unregister with no notification). Drop
        // into the regular end_turn path.
      }

      // If no tool calls, we're done. Callers with a durable append queue may
      // atomically close it here. A failed close means input won the race with
      // terminal completion, so drain it and keep this same Engine query alive.
      if (stopReason !== 'tool_use' || toolCalls.length === 0) {
        if (typeof closePendingUserInput === 'function' && !closePendingUserInput()) {
          const appendedBeforeClose = this.#drainPendingUserMessages(drainPendingUserMessages);
          if (appendedBeforeClose.length === 0) {
            throw new Error('Could not close pending user input for terminal completion');
          }
          syncProgressInput(appendedBeforeClose);
          for (const item of appendedBeforeClose) {
            this.#persistAppendedUserMessage(item, runtimeSessionId);
            conversationMessages.push({ role: 'user', content: item.content });
            if (!item.internal) rolloverUserRequests.push({ role: 'user', content: item.content });
            yield {
              type: 'user_append',
              turnId: queryTurnId,
              loopNumber: turnNumber,
              threadId,
              preview: String(item.preview || '').slice(0, 200),
              internal: Boolean(item.internal),
            };
          }
          yield { type: 'turn_end', turnNumber, stopReason: 'user_append_continue', threadId };
          continue;
        }
        if (COMPLETED_STOP_REASONS.has(stopReason) && !responseText && !hasFinalPublication()) {
          const error = new LLMFailedResponseError({ stopReason: 'empty_response', withheldToolCalls: 0,
            earlierToolRuns: queryProgress.toolExecutions });
          yield { type: 'error', error, code: error.code, retryable: false };
          yield { type: 'turn_end', turnNumber, stopReason: 'error', threadId, terminal: true };
          break;
        }
        if (isEmptyMaxTokens && !hasFinalPublication()) {
          yield {
            type: 'error',
            error: 'The model repeatedly reached the max_output_tokens limit during internal reasoning without producing a visible answer or tool call. Automatic continuation was stopped to avoid wasting tokens.',
            code: 'max_tokens_empty_output',
            retryable: false,
            threadId,
          };
          yield { type: 'turn_end', turnNumber, stopReason, threadId, terminal: true };
          break;
        }
        if (pendingSubAgentNotifs.length > 0) {
          acknowledgePendingNotifications(notifScope, pendingSubAgentNotifs.map(n => n.id));
        }
        if (COMPLETED_STOP_REASONS.has(stopReason) && responseText.trim()
            && lastPersistedAssistantTextMessage
            && (!lastPersistedAssistantTextMessage.presentation || lastPersistedAssistantTextMessage.presentation.phase === 'final')
            && typeof this.#conversationStore?.update === 'function') {
          const resultMessage = this.#conversationStore.update(lastPersistedAssistantTextMessage, {
            responseKind: 'result',
            stopReason,
          });
          if (resultMessage) lastPersistedAssistantTextMessage = resultMessage;
        }
        yield { type: 'turn_end', turnNumber, stopReason, threadId, terminal: true };

        // Message durability is handled incrementally before this terminal
        // branch. No reflection or durable history fold runs here; the separate
        // post-response compact is scheduled only after turn_close delivery.

        break;
      }

      // Execute tool calls and feed results back
      /** @type {{ kind?: string, message?: string, sourceToolCallId?: string, sourceToolName?: string } | null} */
      let toolBatchBarrier = null;
      let currentToolCallForAsyncTask = null;
      const pendingPresentations = new Map();
      // task-707: requestEndTurn is a per-batch closure that lets a tool
      // signal "end this turn after the current batch — no adapter retry".
      // We re-create the closure each iteration because endTurnRequested
      // is a per-query local (reset implicitly at the top of #runQuery).
      const toolCtx = this.#buildToolContext(signal, {
        effortDecision: snapshotEffortDecision(requestEffortDecision),
        currentModel,
        requestIdentity,
        queryTurnId,
        onSubAgentUsage: subAgentUsage.record,
        causalRootId,
        // Child Engines inherit the coordinator for existing sub-agent work,
        // but do not have a rescue route back to the child after its turn ends.
        canDeliverShellTaskResult: !isSubAgent && !vpPersona?.subAgent
          && typeof this.#asyncTaskCoordinator?.onRegister === 'function',
        webResearch,
        historyBeforeSeq: knowledgeBeforeSeq,
        knowledgeSessionIds,
        router,
        senderVpId,
        sessionId: runtimeSessionId,
        projectSessionIds,
        agentSessionIds,
        shareOwnerId,
        projectInstruction,
        projectLabel,
        threadId: runtimeThreadId,
        turnId: vpTurnId,
        inboundEnvelope,
        taskId,
        taskMembers,
        vpPersona,
        peerTurnContext,
        contextWindow: currentContextWindow,
        getCurrentTodos,
        setCurrentTodos,
        askUser,
        workDir,
        discoverTools: ({ query, cursor, maxResults, preview } = {}) => {
          if (!this.#toolRegistry) return { query: String(query || ''), tools: [], activated: 0 };
          const language = this.#config.language || 'en';
          const queryText = String(query || '');
          const traversalKey = queryText.trim();
          const requestedCursor = Number(cursor);
          const hasCursor = cursor != null && cursor !== '' && Number.isInteger(requestedCursor) && requestedCursor > 0;
          let traversal = hasCursor ? discoveryTraversals.get(traversalKey) : null;
          // Freeze exclusions per traversal, not per page: activation of page 1
          // must not shift page 2 or make its cursor appear stale.
          const excluded = traversal?.excluded ?? activeToolNames;
          const directory = currentDiscoverableTools();
          if (!hasCursor && directory.some(tool => excluded.has(tool.name) && tool.name === traversalKey)) {
            discoveryTraversals.delete(traversalKey);
            return { query: queryText, tools: [], activated: 0, total: 0, next_cursor: null, omitted_invalid: 0,
              message: 'That tool is already active. Use its visible schema directly.' };
          }
          const liveTools = directory.filter(tool => !excluded.has(tool.name));
          if (hasCursor && (!traversal || !discoveryDirectoryMatches(traversal.candidates, liveTools, language))) {
            discoveryTraversals.delete(traversalKey);
            return {
              query: queryText,
              tools: [],
              next_cursor: null,
              total: liveTools.length,
              omitted_invalid: 0,
              activated: 0,
              restart_required: true,
              message: 'The hidden tool directory changed or no matching traversal exists. Restart discovery without a cursor.',
            };
          }
          if (!hasCursor) {
            traversal = {
              preview: preview ?? (previewSearch && !liveTools.some(t => t.name === traversalKey)),
              candidates: discoveryDirectorySnapshot(liveTools, language), excluded,
            };
            discoveryTraversals.set(traversalKey, traversal);
          } else {
            const pendingTraversal = discoveryTraversals.get(traversalKey);
            if (!pendingTraversal || pendingTraversal.nextCursor !== requestedCursor || (preview != null && preview !== traversal.preview)) {
              discoveryTraversals.delete(traversalKey);
              return {
                query: queryText,
                tools: [],
                next_cursor: null,
                total: liveTools.length,
                omitted_invalid: 0,
                activated: 0,
                restart_required: true,
                message: 'The discovery cursor is stale or out of sequence. Restart discovery without a cursor.',
              };
            }
          }
          const result = discoverToolCapabilities({
            query: queryText,
            candidates: traversal.candidates,
            preview: traversal.preview,
            language,
            cursor,
            maxResults,
          });
          if (result.restart_required || result.next_cursor == null) discoveryTraversals.delete(traversalKey);
          else traversal.nextCursor = result.next_cursor;
          if (traversal.preview) {
            return { ...result, activated: 0, preview: true,
              message: result.message || 'Preview only (first 8 parameter names). To activate, start a new query by exact name with preview=false.' };
          }
          applyDiscoveredTools(result.tools.map(tool => tool.name));
          return {
            query: queryText,
            ...result,
            activated: result.tools.length,
            message: result.restart_required
              ? (result.message || 'The hidden tool directory changed. Restart discovery without a cursor.')
              : (result.tools.length > 0
                  ? (result.next_cursor == null
                      ? 'This discovery page is active on the next model loop; the hidden directory is exhausted.'
                      : 'This discovery page is active on the next model loop; use next_cursor if the target is not listed.')
                  : 'No valid hidden registered tools remain on this directory page.'),
          };
        },
        currentToolCall: () => currentToolCallForAsyncTask ? { ...currentToolCallForAsyncTask } : null,
        requestEndTurn: (reason) => {
          // First call wins — preserve the kind/reason of the first tool
          // that asked to end the turn. Late callers (a second
          // route_forward in the same batch) keep dispatching but don't
          // overwrite the recorded reason.
          if (endTurnRequested == null) {
            endTurnRequested = reason || { kind: 'tool_handoff' };
          }
        },
        requestToolBatchBarrier: (reason) => {
          if (toolBatchBarrier != null) return;
          const detail = reason && typeof reason === 'object'
            ? { ...reason }
            : { message: String(reason || 'A preceding tool result invalidated the remaining batch.') };
          toolBatchBarrier = {
            ...detail,
            sourceToolCallId: currentToolCallForAsyncTask?.id || null,
            sourceToolName: currentToolCallForAsyncTask?.name || null,
          };
        },
      });

      // task-325a: track whether we aborted mid tool-loop so we can
      // break out of the outer while-loop cleanly once the current
      // tool batch finishes reporting.
      let abortedDuringTools = false;
      /** @type {string[]} */
      const pendingDupReminders = [];
      let scriptHint = null;
      let terminateAfterDuplicateBatch = false;
      const duplicatePolicyForCall = (toolCall) => {
        const toolDef = this.#toolRegistry
          ? this.#toolRegistry.get(toolCall.name)
          : this.#tools.get(toolCall.name);
        const requested = typeof toolDef?.duplicateCallPolicy === 'function'
          ? toolDef.duplicateCallPolicy(toolCall.input)
          : 'warn';
        return ['allow', 'warn', 'suppress'].includes(requested) ? requested : 'warn';
      };
      /**
       * Completed executions waiting for their original-order commit. Starting
       * a bounded read-only segment together removes wall-clock latency without
       * changing tool result, persistence, trace, or provider message order.
       * @type {Map<string, { call: object, startedAt: number, durationMs: number, output?: string, error?: Error, toolErrorOutput?: string|null }>}
       */
      const parallelToolExecutions = new Map();
      const announcedParallelToolCalls = new Set();
      const toolAllowedForRequest = (toolCall) => (this.#toolRegistry
        ? this.#toolRegistry.isAllowed(toolCall.name, {
            collabToolPolicy: effectiveCollabToolPolicy,
            plugins: this.#config?.plugins,
            activeToolNames,
          })
        : activeToolNames.has(toolCall.name));
      const toolContextForCall = (toolCall) => {
        const stableToolCall = {
          id: toolCall.id,
          name: toolCall.name,
          threadId: runtimeThreadId,
        };
        return {
          ...toolCtx,
          ...(['FileEdit', 'CodeMode', 'Bash'].includes(toolCall.name) ? { turnTools } : {}),
          fileReadObservations,
          publishResponse: canPublishResponse ? presentation => {
            if (signal?.aborted || this.#currentQueryTurnId !== queryTurnId) {
              throw new Error('Response publication was cancelled.');
            }
            if (!publishedResponses.has(toolCall.id)) pendingPresentations.set(toolCall.id, presentation);
            return { callId: toolCall.id, sessionId: runtimeSessionId, turnId: queryTurnId, vpId: requestIdentity.vpId };
          } : null,
          currentToolCall: () => ({ ...stableToolCall }),
          askUser: typeof askUser === 'function'
            ? input => askUser(input, { ...stableToolCall })
            : toolCtx.askUser,
          registerAsyncTask: (taskId, meta = {}) => {
            this.#registerAsyncTask(taskId, { ...stableToolCall, ...(meta || {}) });
          },
          requestToolBatchBarrier: (reason) => {
            if (toolBatchBarrier != null) return;
            const detail = reason && typeof reason === 'object'
              ? { ...reason }
              : { message: String(reason || 'A preceding tool result invalidated the remaining batch.') };
            toolBatchBarrier = {
              ...detail,
              sourceToolCallId: stableToolCall.id,
              sourceToolName: stableToolCall.name,
            };
          },
        };
      };

      for (let toolCallIndex = 0; toolCallIndex < toolCalls.length; toolCallIndex += 1) {
        const tc = toolCalls[toolCallIndex];
        // Commit an already dispatched parallel segment in order. Park before
        // starting any new operation, never halfway through its result commit.
        if (parallelToolExecutions.size === 0) {
          const pauseBeforeTool = pauseCheckpoint?.();
          if (pauseBeforeTool) await pauseBeforeTool;
        }
        const preparedParallelExecution = parallelToolExecutions.get(tc.id) || null;
        // task-325a: honour abort between tools. We don't cancel tools already
        // running in a parallel segment; every provider call still commits a
        // paired result in provider order, but no not-yet-started call is
        // dispatched after the abort boundary.
        if (signal?.aborted) abortedDuringTools = true;

        if (!preparedParallelExecution && !toolBatchBarrier && !signal?.aborted
            && !queryProgress.blocked(tc)
            && toolAllowedForRequest(tc) && isConcurrencySafeTool(this, tc.name, tc.input)
            && duplicatePolicyForCall(tc) !== 'suppress'
            && !mayMutateWorkspaceAfterReturn(this, tc.name, tc.input)) {
          const parallelCalls = [];
          for (let candidateIndex = toolCallIndex;
            candidateIndex < toolCalls.length;
            candidateIndex += 1) {
            const candidate = toolCalls[candidateIndex];
            if (queryProgress.blocked(candidate) || !toolAllowedForRequest(candidate)
                || !isConcurrencySafeTool(this, candidate.name, candidate.input)
                || duplicatePolicyForCall(candidate) === 'suppress'
                || mayMutateWorkspaceAfterReturn(this, candidate.name, candidate.input)) break;
            const candidateKey = `${candidate.name}\u001f${argsHashOf(candidate.input)}`;
            const candidateCacheable = isCacheableTool(this, candidate.name, candidate.input);
            // Already committed reads reuse their result on the commit path.
            if (!readOnlyToolReuseDisabled && candidateCacheable
                && readOnlyToolResults.has(candidateKey)) break;
            parallelCalls.push(candidate);
          }

          if (parallelCalls.length > 1) {
            const executions = [];
            const inFlightReads = new Map();
            for (const call of parallelCalls) {
              if (signal?.aborted || toolBatchBarrier) {
                if (signal?.aborted) abortedDuringTools = true;
                break;
              }
              const cacheKey = `${call.name}\u001f${argsHashOf(call.input)}`;
              const cacheable = !readOnlyToolReuseDisabled && isCacheableTool(this, call.name, call.input);
              const sharedExecution = cacheable ? inFlightReads.get(cacheKey) : null;
              if (sharedExecution) {
                executions.push(sharedExecution.then(result => ({ ...result, call, shared: true })));
                continue;
              }
              announcedParallelToolCalls.add(call.id);
              yield {
                type: 'tool_start',
                id: call.id,
                name: call.name,
                input: call.input,
                threadId: this.currentThreadId,
              };
              if (signal?.aborted) {
                abortedDuringTools = true;
                break;
              }
              if (toolBatchBarrier) break;
              const execution = (async () => {
                const startedAt = Date.now();
                const callContext = toolContextForCall(call);
                const toolErrorOutput = this.#toolRegistry
                  ? this.#toolRegistry.get(call.name)?.errorOutput || null
                  : this.#tools.get(call.name)?.errorOutput || null;
                const dispatchStart = perfNowMs();
                try {
                  const output = this.#toolRegistry
                    ? await this.#toolRegistry.execute(call.name, call.input, callContext)
                    : normalizeToolOutput(await this.#tools.get(call.name).execute(call.input, callContext));
                  return { call, startedAt, durationMs: Math.round(perfNowMs() - dispatchStart), output, toolErrorOutput };
                } catch (error) {
                  return { call, startedAt, durationMs: Math.round(perfNowMs() - dispatchStart), error, toolErrorOutput };
                }
              })();
              executions.push(execution);
              if (cacheable) inFlightReads.set(cacheKey, execution);
            }
            const completed = await Promise.all(executions);
            for (const execution of completed) {
              parallelToolExecutions.set(execution.call.id, execution);
            }
          }
        }

        const readyParallelExecution = parallelToolExecutions.get(tc.id) || null;
        if (readyParallelExecution) announcedParallelToolCalls.delete(tc.id);
        const activeToolBatchBarrier = toolBatchBarrier;
        const abortSkipped = Boolean(signal?.aborted && !readyParallelExecution);
        if (abortSkipped) announcedParallelToolCalls.delete(tc.id);
        const skipped = abortSkipped
          || (activeToolBatchBarrier != null && !readyParallelExecution);
        const toolStartTime = readyParallelExecution?.startedAt || Date.now();

        const mutationInput = tc.name === 'FileEdit' ? fileEditMutationInput(tc.input, turnTools) : tc.input;
        // Resolve once before dispatch: the tool consumes a draft on admission.
        // Keep the original argument bytes in the provider transcript and UI.
        const progressCall = mutationInput === tc.input ? tc : { ...tc, input: mutationInput };
        const dupHash = argsHashOf(mutationInput);
        const duplicateCallKey = `${tc.name}:${dupHash}`;
        const duplicateCallPolicy = duplicatePolicyForCall(tc);
        const successfulDuplicateCount = queryDuplicateCounts.get(duplicateCallKey) || 0;
        const duplicateCallSuppressed = !skipped
          && duplicateCallPolicy === 'suppress'
          && successfulDuplicateCount >= DUP_TOOL_THRESHOLD - 1;
        let suppressionCount = queryDuplicateSuppressions.get(duplicateCallKey) || 0;
        const retryKey = cliTaskJournal || manualRetry || rescuedShell
          ? retryMutationKey(this, tc.name, mutationInput, toolCtx.cwd, dupHash) : null;
        let failureBlock = null;
        if (!readyParallelExecution && !skipped) {
          if (rescuedShell?.unavailable && retryKey.startsWith('Bash:')) {
            failureBlock = 'Cannot verify the original shell task. Bash was not dispatched in this recovery turn.';
          } else if (priorMutationKeys?.has(retryKey) || cliTaskPriorKeys?.has(retryKey) || rescuedShell?.key === retryKey) {
            failureBlock = 'This exact operation already ran before recovery. It was not dispatched again. Continue from the existing result or verify the current state.';
          } else {
            failureBlock = queryProgress.blocked(progressCall);
          }
        }

        let output;
        let skippedDispatch = false;
        // Tool latency excludes pre-dispatch pauses, ordering and publication.
        // Parallel calls may have finished well before this result is emitted.
        let dispatchStart;
        let durationMs = readyParallelExecution?.shared ? undefined : readyParallelExecution?.durationMs;
        let childDispatchDenied = false;
        let displayImages = [];
        let modelImages = [];
        let batchImageSlots = [];
        let isError = false;
        let reusedReadOnlyResult = false;
        let reusedReadOnlyCallId = null;
        let toolErrorOutput = null;
        let statsErrorCode = null;
        let fatalToolError = null;
        let cacheableTool = false;
        let duplicateKey = null;
        currentToolCallForAsyncTask = skipped
          ? null
          : {
              id: tc.id,
              name: tc.name,
              threadId: runtimeThreadId,
            };

        // Resolve tool: prefer ToolRegistry, fallback to legacy #tools Map
        const hasTool = this.#toolRegistry
          ? this.#toolRegistry.isAllowed(tc.name, {
              collabToolPolicy: effectiveCollabToolPolicy,
              plugins: this.#config?.plugins,
              activeToolNames,
            })
          : activeToolNames.has(tc.name);
        const toolProjectDocPathHints = projectDocPathHintsFromToolCall(tc.name, tc.input);
        const readOnlyTool = hasTool ? isReadOnlyTool(this, tc.name, tc.input) : false;
        const projectDocWrite = hasTool
          && projectDocToolCallNeedsWriteReview(tc.name, tc.input, readOnlyTool);
        const missingProjectDocScopes = projectDocWrite
          // Shell code is opaque: cwd alone cannot identify its write targets.
          // Load all omitted rules rather than interpreting command words as paths.
          ? projectDocWriteScopesNeedingReload(requestProjectDoc, tc.name === 'Bash' ? [] : toolProjectDocPathHints)
          : new Set();
        // A changed rule source was not present in the request that generated
        // this write, even when its scope label is unchanged. Never replay it.
        const freshProjectDocSource = projectDocWrite
          ? this.#getProjectDocBlock(workDir) : projectDocSource;
        const projectDocSourceChanged = freshProjectDocSource !== projectDocSource;
        const nextProjectDocPathHints = [...new Set([
          ...projectDocLoadedPathHints, ...toolProjectDocPathHints,
        ])];
        const reloadedProjectDocContext = missingProjectDocScopes.size > 0 || projectDocSourceChanged
          ? selectProjectDocContext(freshProjectDocSource, {
              prompt, messages, pathHints: nextProjectDocPathHints,
              language: this.#config.language || 'en',
              forcedScopes: [...requestProjectDoc.selectedScopes, ...missingProjectDocScopes],
            })
          : requestProjectDoc;
        // Scope bookkeeping (including core sections already shown) is not a
        // new instruction. Only stop a write when its model-visible rules change.
        const needsProjectDocReload = reloadedProjectDocContext.text !== requestProjectDoc.text;

        if (abortSkipped) {
          skippedDispatch = true;
          output = `Skipped ${tc.name} because the turn was aborted before this tool started.`;
          isError = true;
          yield {
            type: 'tool_end',
            id: tc.id,
            name: tc.name,
            output,
            isError: true,
            skipped: true,
            aborted: true,
            threadId: this.currentThreadId,
          };
        } else if (skipped) {
          skippedDispatch = true;
          const source = activeToolBatchBarrier.sourceToolName || 'a preceding tool';
          const sourceId = activeToolBatchBarrier.sourceToolCallId
            ? ` (${activeToolBatchBarrier.sourceToolCallId})`
            : '';
          output = [
            `Skipped ${tc.name} because ${source}${sourceId} invalidated the remaining tool batch.`,
            activeToolBatchBarrier.message || 'Review the preceding tool result before deciding whether to retry this call.',
            'This tool was not executed. Submit it again only after reviewing the preceding result.',
          ].join('\n');
          isError = true;
          yield {
            type: 'tool_end',
            id: tc.id,
            name: tc.name,
            output,
            isError: true,
            skipped: true,
            threadId: this.currentThreadId,
          };
        } else if (!hasTool) {
          const registeredTool = this.#toolRegistry?.get(tc.name) || this.#tools.get(tc.name);
          const registered = Boolean(registeredTool);
          // A child policy can remove a declared tool from the registry entirely.
          // Do not mistake that for misuse, or apply a new denial retroactively
          // to an already-dispatched parallel execution.
          const denial = readyParallelExecution
            ? readyParallelExecution.error
            : this.#toolRegistry?.getPolicyDenial?.(tc.name);
          childDispatchDenied = isChildToolDispatchDenied(denial);
          // The policy/host-filtered catalogue is separate from activation.
          // Unknown and merely unactivated (e.g. undiscovered) calls are misuse.
          skippedDispatch = childDispatchDenied
            || Boolean(!readyParallelExecution && registered && !registeredToolNameSet.has(registeredTool.name || tc.name));
          output = childDispatchDenied ? `Error: ${denial.message}` : registered
            ? `Error: tool "${tc.name}" is not active for this request`
            : `Error: unknown tool "${tc.name}"`;
          isError = true;
          yield { type: 'tool_end', id: tc.id, name: tc.name, output, isError: true,
            ...(childDispatchDenied ? { skipped: true } : {}), threadId: this.currentThreadId };
        } else if (failureBlock) {
          skippedDispatch = true;
          output = failureBlock;
          isError = true;
          yield { type: 'tool_start', id: tc.id, name: tc.name, input: tc.input, threadId: this.currentThreadId };
          yield { type: 'tool_end', id: tc.id, name: tc.name, output, isError: true, suppressed: true, threadId: this.currentThreadId };
        } else if (needsProjectDocReload) {
          skippedDispatch = true;
          projectDocSource = freshProjectDocSource;
          projectDocLoadedPathHints = nextProjectDocPathHints;
          projectDocContext = reloadedProjectDocContext;
          const zh = String(this.#config?.language || '').toLowerCase().startsWith('zh');
          const target = toolProjectDocPathHints.length > 0
            ? (zh ? `路径 ${toolProjectDocPathHints.join(', ')}` : toolProjectDocPathHints.join(', '))
            : (zh ? `${tc.name} 写操作` : `the ${tc.name} write`);
          const notice = zh
            ? `项目规则已针对${target}重新加载。先复核新载入的规则，再重新提交写操作；本次调用未执行。`
            : `Project rules were reloaded for ${target}. Review the newly loaded rules before resubmitting the write; this call was not executed.`;
          promptNotices = [notice];
          systemPrompt = buildCurrentSystemPrompt();
          output = notice;
          isError = true;
          toolBatchBarrier = {
            kind: 'project_rules_reloaded',
            message: notice,
            sourceToolCallId: tc.id,
            sourceToolName: tc.name,
          };
          yield { type: 'tool_end', id: tc.id, name: tc.name, output, isError: true, skipped: true, threadId: this.currentThreadId };
        } else if (duplicateCallSuppressed) {
          skippedDispatch = true;
          suppressionCount += 1;
          queryDuplicateSuppressions.set(duplicateCallKey, suppressionCount);
          const dupInfo = this.#execLog.dupInfo({
            toolName: tc.name,
            argsHash: dupHash,
            currentTurn: queryNumber,
            lookbackTurns: 0,
          });
          pendingDupReminders.push(buildDuplicateReminder({
            toolName: tc.name,
            count: successfulDuplicateCount + suppressionCount,
            lastResultBrief: dupInfo.lastResultBrief,
          }));
          if (suppressionCount >= DUP_TOOL_THRESHOLD) terminateAfterDuplicateBatch = true;
          output = `Suppressed duplicate call: ${tc.name} returned a stable result twice with these arguments in this turn. Reuse the previous result or choose a different action.`;
          yield { type: 'tool_start', id: tc.id, name: tc.name, input: tc.input, threadId: this.currentThreadId };
          yield { type: 'tool_end', id: tc.id, name: tc.name, output, isError: false, suppressed: true, threadId: this.currentThreadId };
        } else {
          duplicateKey = `${tc.name}\u001f${argsHashOf(tc.input)}`;
          cacheableTool = isCacheableTool(this, tc.name, tc.input);
          // The cache is only valid while the workspace has not changed. Clear
          // it before every potential mutation, including a tool that later
          // reports or throws an error after making a partial change. Detached
          // operations can still mutate after returning, so disable reuse for
          // the rest of this query instead of allowing stale entries to refill.
          if (!readOnlyTool) readOnlyToolResults.clear();
          const mayMutateAfterReturn = mayMutateWorkspaceAfterReturn(this, tc.name, tc.input);
          if (mayMutateAfterReturn) invalidateReadOnlyToolReuse();
          const cachedReadOnly = readOnlyToolResults.get(duplicateKey);
          if (!readOnlyToolReuseDisabled && cachedReadOnly && cacheableTool) {
            output = cachedReadOnly.output;
            modelImages = cachedReadOnly.modelImages || [];
            batchImageSlots = cachedReadOnly.batchImageSlots || [];
            isError = Boolean(cachedReadOnly.isError);
            reusedReadOnlyResult = true;
            reusedReadOnlyCallId = cachedReadOnly.callId || null;
            yield { type: 'tool_start', id: tc.id, name: tc.name, input: tc.input, threadId: this.currentThreadId, reused: true };
            yield {
              type: 'tool_end',
              id: tc.id,
              name: tc.name,
              output,
              displayImages: [],
              isError: cachedReadOnly.isError,
              reused: true,
              threadId: this.currentThreadId,
            };
          } else try {
            if (readyParallelExecution) {
              parallelToolExecutions.delete(tc.id);
              toolErrorOutput = readyParallelExecution.toolErrorOutput || null;
              if (readyParallelExecution.error) throw readyParallelExecution.error;
              output = readyParallelExecution.output;
            } else {
              if (!announcedParallelToolCalls.delete(tc.id)) {
                yield { type: 'tool_start', id: tc.id, name: tc.name, input: tc.input, threadId: this.currentThreadId };
              }
              const pauseBeforeToolDispatch = pauseCheckpoint?.();
              if (pauseBeforeToolDispatch) await pauseBeforeToolDispatch;
              if (signal?.aborted) {
                skippedDispatch = true;
                throw new LLMAbortError();
              }
              const callToolCtx = toolContextForCall(tc);
              if (tc.name === 'CodeMode' && this.#toolRegistry && registeredToolNameSet.has(tc.name)) {
                callToolCtx.codeMode = {
                  registry: cliTaskJournal ? {
                    get: name => this.#toolRegistry.get(name),
                    execute: (name, input, context) => {
                      const execute = () => this.#toolRegistry.execute(name, input, context);
                      if (isReadOnlyTool(this, name, input)) return execute();
                      return executeWithCliTaskJournal(cliTaskJournal, retryMutationKey(this, name, input, context.cwd), execute);
                    },
                  } : this.#toolRegistry,
                  context: toolContextForCall, allowed: toolAllowedForRequest,
                  retryKey: call => retryMutationKey(this, call.name, call.input, toolCtx.cwd),
                  progress: queryProgress, checkpoint: pauseCheckpoint, prior: priorMutationKeys,
                  completed: manualRetry ? completedMutationKeys : null,
                  // The parent has no path hints, so it already passed the same
                  // all-scopes rule review as Bash. Recheck between writes.
                  canContinue: write => !toolBatchBarrier && (!write || this.#getProjectDocBlock(workDir) === projectDocSource),
                };
              }
              dispatchStart = perfNowMs();
              if (this.#toolRegistry) {
                toolErrorOutput = this.#toolRegistry.get(tc.name)?.errorOutput || null;
                const execute = () => this.#toolRegistry.execute(tc.name, tc.input, callToolCtx);
                output = await (cliTaskJournal && !readOnlyTool
                  ? executeWithCliTaskJournal(cliTaskJournal, retryKey, execute) : execute());
              } else {
                const tool = this.#tools.get(tc.name);
                toolErrorOutput = tool.errorOutput || null;
                // Pass the full toolCtx (cwd, workDir, signal, …) — not just
                // `{ signal }`. Legacy registerTool() callers historically got
                // a 1-field ctx, but that means tools like bash/file-read run
                // in the agent process cwd instead of the group's workDir.
                // Real production goes through #toolRegistry; the legacy path
                // is exercised by tests and a few standalone tools. Aligning
                // both paths keeps `ctx.cwd` semantics consistent.
                if (cliTaskJournal && !readOnlyTool) {
                  output = await executeWithCliTaskJournal(cliTaskJournal, retryKey,
                    async () => normalizeToolOutput(await tool.execute(tc.input, callToolCtx)));
                } else {
                  output = normalizeToolOutput(await tool.execute(tc.input, callToolCtx));
                }
              }
              durationMs = Math.round(perfNowMs() - dispatchStart);
            }
            displayImages = extractDisplayImages(tc.name, output);
            if (displayImages.length > 0) {
              // UI asset delivery and model vision are independent consumers.
              // Capture provider parts before yielding to the UI bridge; never
              // persist base64 in transcript/exec-log or textual tool output.
              modelImages = displayImages.map(image => ({
                type: 'image',
                source: { type: 'base64', media_type: image.mimeType, data: image.previewData.data },
              }));
              if (tc.name === 'ViewImage' && Array.isArray(tc.input?.file_paths)) {
                batchImageSlots = displayImages.map(image => image.resultIndex);
              }
              output = stripDisplayImageData(output, displayImages, tc.name);
            }
            isError = toolErrorOutput === 'json-error-envelope' && isToolErrorOutput(output);
            // Publication acknowledgement waits for its strict durable write below.
            if (!pendingPresentations.has(tc.id)) {
              yield { type: 'tool_end', id: tc.id, name: tc.name, output, displayImages, isError,
                ...(durationMs != null ? { durationMs } : {}), threadId: this.currentThreadId };
            }
            if (displayImages.some(image => image.deliveryQueued === true)
                && lastPersistedAssistantMessage
                && typeof this.#conversationStore?.update === 'function') {
              const priorAnchor = displayImageAnchorMessage;
              if (priorAnchor && priorAnchor.id !== lastPersistedAssistantMessage.id) {
                const cleared = this.#conversationStore.update(priorAnchor, { imageAssetAnchor: false });
                if (cleared) {
                  const anchored = this.#conversationStore.update(lastPersistedAssistantMessage, {
                    imageAssetAnchor: true,
                  });
                  if (anchored) {
                    displayImageAnchorMessage = anchored;
                    lastPersistedAssistantMessage = anchored;
                  } else {
                    displayImageAnchorMessage = this.#conversationStore.update(priorAnchor, {
                      imageAssetAnchor: true,
                    }) || null;
                  }
                }
              } else if (!priorAnchor) {
                const anchored = this.#conversationStore.update(lastPersistedAssistantMessage, {
                  imageAssetAnchor: true,
                });
                if (anchored) {
                  displayImageAnchorMessage = anchored;
                  lastPersistedAssistantMessage = anchored;
                }
              }
            }
          } catch (err) {
            output = `Error: ${err.message}`;
            isError = true;
            childDispatchDenied = isChildToolDispatchDenied(err);
            skippedDispatch ||= childDispatchDenied;
            if (dispatchStart != null) durationMs ??= Math.round(perfNowMs() - dispatchStart);
            yield { type: 'tool_end', id: tc.id, name: tc.name, output, isError: true,
              ...(!skippedDispatch && durationMs != null ? { durationMs } : {}),
              ...(childDispatchDenied ? { skipped: true } : {}), threadId: this.currentThreadId };
            if (err instanceof ToolExecutionTimeoutError) statsErrorCode = 'timeout';
            if (err?.fatalToolTimeout === true) fatalToolError = err;
          }
        }

        currentToolCallForAsyncTask = null;

        // Record concrete inputs, never tool/file prose. Apply only after the
        // whole batch: a read cannot authorize a same-response write whose
        // model has not yet received the newly selected rules.
        if (hasTool && readOnlyTool && !skipped && !isError) {
          projectDocLoadedPathHints = [...new Set([
            ...projectDocLoadedPathHints, ...toolProjectDocPathHints,
          ])].slice(-128);
        }

        if (!skipped && !duplicateCallSuppressed && !failureBlock && !isError && !reusedReadOnlyResult
            && duplicateCallPolicy !== 'allow') {
          const nextDuplicateCount = successfulDuplicateCount + 1;
          queryDuplicateCounts.set(duplicateCallKey, nextDuplicateCount);
          if (duplicateCallPolicy === 'warn' && nextDuplicateCount === DUP_TOOL_THRESHOLD) {
            const dupInfo = this.#execLog.dupInfo({
              toolName: tc.name,
              argsHash: dupHash,
              currentTurn: queryNumber,
              lookbackTurns: 0,
            });
            pendingDupReminders.push(buildDuplicateReminder({
              toolName: tc.name,
              count: nextDuplicateCount,
              lastResultBrief: dupInfo.lastResultBrief,
            }));
          }
        }
        const validationError = isError && !skipped && !childDispatchDenied ? toolValidationError(output) : null;
        if (validationError) {
          const key = `${duplicateCallKey}:${validationError}`;
          const count = (queryValidationFailures.get(key) || 0) + 1;
          queryValidationFailures.set(key, count);
          if (count === 2) pendingDupReminders.push(
            `[system note] ${tc.name} rejected the same arguments twice before execution: ${validationError.slice(0, 300)}. Correct the arguments using its schema/error hint or choose a different tool. No operation was performed; repeating unchanged arguments will not help.`,
          );
        }
        if (manualRetry && !readOnlyTool && hasTool && !isError && !skipped
            && !duplicateCallSuppressed && !failureBlock && !needsProjectDocReload) completedMutationKeys.add(retryKey);
        if (tc.name === 'Bash' && durationMs != null && !tc.input?.persistent && !childDispatchDenied && !validationError) {
          scriptHint ||= scriptReuseHint(scriptSamples, tc.input?.command, this.#config.language, toolAllowedForRequest({ name: 'CodeMode' }));
        }
        const repeatedResultCallId = queryProgress.observe({
          call: progressCall, output, isError, readOnly: readOnlyTool,
          executed: !skipped && !duplicateCallSuppressed && !failureBlock && !reusedReadOnlyResult && !readyParallelExecution?.shared && hasTool && !needsProjectDocReload,
          reused: reusedReadOnlyResult || Boolean(readyParallelExecution?.shared),
          skipped: skipped || needsProjectDocReload,
          dispatchDenied: childDispatchDenied,
          policy: duplicateCallPolicy,
          pendingOutcome: pendingPresentations.has(tc.id),
        });
        const toolDurationMs = readyParallelExecution?.durationMs ?? (Date.now() - toolStartTime);

        // Protocol errors (isError) can also describe gate denials. The
        // disposition is classified at the call boundary, never from prose.
        const toolOutcome = skippedDispatch ? 'skipped'
          : (reusedReadOnlyResult || readyParallelExecution?.shared) ? 'reused'
          : isError ? 'failed' : 'succeeded';

        // feat-6af5f9f1 PR B: emit a structured `tool_exec` event for the
        // debug panel. Keep raw output here; the model-facing tool
        // message below is deliberately truncated for context budget.
        yield {
          type: 'tool_exec',
          turnId: queryTurnId,
          threadId,
          loopNumber: turnNumber,
          callId: tc.id,
          name: tc.name,
          durationMs: toolDurationMs,
          isError,
          toolOutcome,
          suppressed: duplicateCallSuppressed || Boolean(failureBlock),
          toolOutput: output,
          ...(reusedReadOnlyResult ? { reused: true, reusedCallId: reusedReadOnlyCallId } : {}),
          ...(toolOutcome === 'skipped' ? { skipped: true } : {}),
          ...(displayImages.length > 0 ? { displayImageCount: displayImages.length } : {}),
        };

        // 2026-05-13: feed the per-tool counters. Stays best-effort — a
        // stats sink that throws shouldn't crash the engine. `record`
        // already swallows internal write errors.
        if (toolOutcome !== 'reused' && this.#toolStats && typeof this.#toolStats.record === 'function') {
          try {
            this.#toolStats.record({
              name: tc.name,
              durationMs: toolDurationMs,
              outcome: toolOutcome,
              errorCode: statsErrorCode,
              errorMessage: toolOutcome === 'failed' && typeof output === 'string' ? output.slice(0, 500) : null,
            });
          } catch { /* swallow */ }
        }

        // Log tool to debug trace
        this.#trace.logTool(turnId, {
          toolName: tc.name,
          toolCallId: tc.id,
          toolInput: JSON.stringify(tc.input),
          toolOutput: output,
          durationMs: toolDurationMs,
          isError,
          toolOutcome,
          suppressed: duplicateCallSuppressed,
          skipped: skipped || childDispatchDenied,
          reused: reusedReadOnlyResult,
          reusedCallId: reusedReadOnlyCallId,
        });

        if (!skipped && !duplicateCallSuppressed && !failureBlock && !reusedReadOnlyResult && !isError
            && !readOnlyToolReuseDisabled && cacheableTool) {
          readOnlyToolResults.set(duplicateKey, {
            output,
            modelImages,
            batchImageSlots,
            isError,
            callId: tc.id,
          });
        }

        // Append only the bounded copy to the model message history. Raw
        // `output` is still used for debug traces, UI events, exec-log, and
        // persistence so large tool results are not lost outside context.
        // Keep this tape lossless. The request fitter can reference repeated
        // reads only after proving the complete original survived fitting.
        const contextOutput = truncateToolResultIfNeeded(output, {
          toolName: tc.name,
          language: this.#config?.language,
        });
        if (readOnlyTool && !isError && modelImages.length === 0
            && typeof output === 'string' && contextOutput === output) {
          completeReadResultIds.add(tc.id);
          if (completeReadResultIds.size > 1024) {
            completeReadResultIds.delete(completeReadResultIds.values().next().value);
          }
          if (repeatedResultCallId && completeReadResultIds.has(repeatedResultCallId)) {
            repeatedToolResultRefs.set(tc.id, repeatedResultCallId);
            if (repeatedToolResultRefs.size > 1024) {
              repeatedToolResultRefs.delete(repeatedToolResultRefs.keys().next().value);
            }
          }
        }
        const toolMessage = {
          role: 'tool',
          toolCallId: tc.id,
          content: modelImages.length > 0
            ? [{ type: 'text', text: contextOutput }, ...modelImages.flatMap((part, index) => {
              const slot = batchImageSlots[index];
              const path = tc.input?.file_paths?.[slot];
              if (!Number.isInteger(slot) || typeof path !== 'string' || path.length > 4096) return [part];
              const label = { type: 'text', text: viewImageBatchLabel(slot, path) };
              viewImagePartPaths.set(part, path);
              projectToolImages.markImageAnnotation(label);
              return [label, part];
            })]
            : contextOutput,
          isError,
        };
        if (tc.name === 'ViewImage' && modelImages.length > 0 && !isError
            && typeof tc.input?.file_path === 'string' && tc.input.file_path.length <= 4096) {
          viewImageToolPaths.set(toolMessage, tc.input.file_path);
          for (const part of modelImages) viewImagePartPaths.set(part, tc.input.file_path);
        }
        conversationMessages.push(toolMessage);
        // Model context may use a bounded copy, but durable conversation
        // history keeps the raw normalized tool output for recovery/debug.
        const persistedToolMessage = this.#persistConversationMessage({ ...toolMessage, content: output }, {
          strict: sessionPeerTurn || tc.name === 'SessionCollaborate',
          sessionId: runtimeSessionId,
          turnId: vpTurnId || queryTurnId,
          model: currentModel,
          executionOrigin,
        });
        if (persistedToolMessage) {
          toolMessage._persistedMessageId = persistedToolMessage.id;
          this.#persistedToolMessages.set(tc.id, persistedToolMessage);
        }

        // PR-L: persist this execution to the exec-log for fallback-stub
        // and duplicate-call detection. Best-effort — disk failures are
        // swallowed inside ExecLog.append.
        // PR-L follow-up: persist under `queryNumber` (one entry-key per
        // user-conversation turn), not the inner loop's turnNumber.
        // Aligns exec-log layout with dup detection lookback and the
        // T2 fallback-stub readTurn() call below.
        if (!skipped && !childDispatchDenied && !duplicateCallSuppressed && !failureBlock && !reusedReadOnlyResult && !readyParallelExecution?.shared) {
          this.#execLog.append(queryNumber, buildExecLogEntry({
            loopIdx: queryToolCount,
            toolName: tc.name,
            args: tc.input,
            output,
            isError,
          }));
          queryToolCount += 1;
        }
        if (fatalToolError) throw fatalToolError;
      }

      // Complete the result batch before publishing UI snapshots so both
      // persisted history and provider requests retain contiguous tool pairs.
      for (const [callId, presentation] of pendingPresentations) {
        if (signal?.aborted || this.#currentQueryTurnId !== queryTurnId) break;
        if (publishedResponses.has(callId)) continue;
        const toolMessage = conversationMessages.findLast(row => row.role === 'tool' && row.toolCallId === callId);
        const message = {
          role: 'assistant', content: presentation.summary, presentation,
          presentationCallId: callId, responseKind: 'progress',
          speakerVpId: requestIdentity.vpId,
        };
        let record;
        try {
          record = this.#persistConversationMessage(message, {
            sessionId: runtimeSessionId, turnId: queryTurnId, model: currentModel, executionOrigin, strict: true,
          });
          if (!record?.id) throw new Error('Response publication could not be persisted.');
        } catch (error) {
          // A storage error is a recoverable tool failure, not a delivery or a
          // successful final answer. Let the model correct it or use plain text.
          const output = JSON.stringify({ error: `Response publication failed: ${error.message}` });
          if (toolMessage) Object.assign(toolMessage, { content: output, isError: true });
          const toolRecord = this.#persistedToolMessages.get(callId);
          try { this.#conversationStore?.update?.(toolRecord, { content: output, isError: true }); } catch { /* original storage failure */ }
          queryProgress.finalizeOutcome(callId, true);
          yield { type: 'tool_end', id: callId, name: 'PresentResponse', output, isError: true, threadId: runtimeThreadId };
          continue;
        }
        queryProgress.finalizeOutcome(callId, false);
        publishedResponses.set(callId, record);
        lastPersistedAssistantTextMessage = record;
        retryLifecycle.usageAnchor = record;
        // Keep this host-generated publication on the durable/UI transcript,
        // not the active model tape. The tool result already acknowledges it.
        // An assistant summary here becomes a prefill on the next Anthropic
        // request (invalid with thinking, and on Claude 4.6+ even without it).
        // Later turns still read the persisted summary as normal history.
        fullResponseText += presentation.summary;
        // Do not yield an acknowledgement between the cancellation fence/write
        // and the publication: a consumer can abort at every yielded event.
        yield { type: 'response_presentation', message: record, threadId: runtimeThreadId };
        yield { type: 'tool_end', id: callId, name: 'PresentResponse', output: toolMessage?.content || '', isError: false, threadId: runtimeThreadId };
      }

      // Preload rules for observed read paths before the next provider input.
      // No tool from the just-completed response can benefit retroactively.
      projectDocSource = this.#getProjectDocBlock(workDir);
      const nextProjectDocContext = selectProjectDocContext(projectDocSource, {
        prompt, messages, pathHints: projectDocLoadedPathHints,
        forcedScopes: [...projectDocContext.selectedScopes],
        language: this.#config.language || 'en',
      });
      if (nextProjectDocContext.text !== projectDocContext.text) {
        projectDocContext = nextProjectDocContext;
        systemPrompt = buildCurrentSystemPrompt();
      }

      // PR-L: flush any duplicate-call reminders queued during the batch.
      // Pushed AFTER the for-loop so the tool_use → tool_result pairing
      // is intact; the next adapter.stream() will see the reminder as a
      // user message immediately after the last tool result.
      for (const reminder of pendingDupReminders) {
        conversationMessages.push({ role: 'user', content: reminder });
      }
      if (pendingDupReminders.length > 0) duplicateReminderAwaitingResponse = true;
      const progressAction = queryProgress.finishBatch();
      // A reuse suggestion is not a stalled-loop warning and must not demand a reply.
      if (scriptHint && !progressAction && !pendingDupReminders.length && !signal?.aborted && !endTurnRequested) {
        conversationMessages.push({ role: 'user', content: scriptHint });
      }
      // Only report observed query time, never infer an external deadline from a prompt.
      if (elapsedFeedback && !scriptHint && !progressAction && !pendingDupReminders.length && !signal?.aborted && !endTurnRequested) {
        const seconds = Math.floor((Date.now() - queryStartedAt) / 1000);
        if (seconds >= (lastElapsedMinute + 1) * 60) {
          lastElapsedMinute = Math.floor(seconds / 60);
          conversationMessages.push({ role: 'user', content: '[system note] Query elapsed: ' + seconds + 's.' });
        }
      }
      yield queryProgress.snapshot(progressIdentity);
      if (progressAction && !signal?.aborted && !endTurnRequested) {
        const reason = queryProgress.snapshot().reason;
        conversationMessages.push({ role: 'user', content: progressReminder(progressAction, reason) });
        if (progressAction === 'report') progressReportPending = true;
      }
      if (terminateAfterDuplicateBatch) {
        yield {
          type: 'error',
          error: 'Terminated repeated duplicate tool calls after bounded suppression attempts.',
          code: 'duplicate_tool_loop',
          retryable: false,
        };
        yield {
          type: 'turn_end',
          turnNumber,
          stopReason: 'duplicate_tool_loop',
          threadId,
          terminal: true,
        };
        break;
      }

      // A batch barrier deliberately returns control to the provider. Any
      // handoff requested by an earlier call belongs to the invalidated plan
      // and must not leak into a later provider-generated batch.
      if (toolBatchBarrier) endTurnRequested = null;

      // A handoff normally ends this execution. If a live Session already
      // accepted a newer human instruction, finish the paired tool batch and
      // let the next loop read it. The forward already happened; only its
      // request to stop this VP is superseded. Otherwise seal the input queue
      // so a late send cannot be acknowledged as joining an ending query.
      if (endTurnRequested && !signal?.aborted && closePendingUserInput?.({ handoff: true }) === false) {
        endTurnRequested = null;
      }

      // A clean handoff must precede the abortedDuringTools check so it
      // does not get reported as 'aborted'.
      if (endTurnRequested && !toolBatchBarrier) {
        if (pendingSubAgentNotifs.length > 0) {
          acknowledgePendingNotifications(notifScope, pendingSubAgentNotifs.map(n => n.id));
        }
        const handoffDetail = typeof endTurnRequested === 'object'
          ? endTurnRequested
          : { kind: 'tool_handoff', reason: String(endTurnRequested) };
        yield {
          type: 'turn_end',
          turnNumber,
          stopReason: 'tool_handoff',
          detail: handoffDetail,
          threadId,
          terminal: true,
        };
        break;
      }

      // task-325a: if abort fired between tools, converge now — emit
      // the typed `aborted` event + a final turn_end with stopReason
      // 'aborted' instead of looping back to a new adapter call.
      if (abortedDuringTools || signal?.aborted) {
        yield { type: 'aborted', reason: this.#abortReason || 'external', turnNumber, threadId };
        yield { type: 'turn_end', turnNumber, stopReason: 'aborted', threadId, terminal: true };
        break;
      }

      yield { type: 'turn_end', turnNumber, stopReason: 'tool_use', threadId };

      // task-327b: count this as a tool-loop turn. Next iteration's
      // pickEffort() will see the bumped counter and upgrade to 'max'
      // once LONG_LOOP_TURN_THRESHOLD is reached.
      toolLoopTurns++;

      // Loop back to call adapter again with tool results
    }

    const totalMs = Date.now() - queryStartedAt;
    const totalTokens = cumulativeInputTokens + cumulativeOutputTokens;
    // Store final provider metadata on the response row itself. Debug events
    // are transient; the response card must retain model, call count, token
    // usage, and duration after a reload.
    const llmCountMessage = retryLifecycle.usageAnchor || lastPersistedAssistantTextMessage || lastPersistedAssistantMessage;
    if (llmCountMessage && typeof this.#conversationStore?.update === 'function') {
      const updated = this.#conversationStore.update(llmCountMessage, {
        llmCallCount: turnNumber,
        inputTokens: cumulativeInputTokens,
        outputTokens: cumulativeOutputTokens,
        totalTokens,
        totalMs,
        ...subAgentUsage.totals,
        ...(lastSuccessfulModel ? { model: lastSuccessfulModel } : {}),
        ...(lastSuccessfulEffort ? { effort: lastSuccessfulEffort } : {}),
      });
      subAgentUsage.setAnchor(this.#conversationStore, updated || llmCountMessage, !!updated);
      retryLifecycle.usageAnchor = null;
      if (updated?.id === lastPersistedAssistantTextMessage?.id) lastPersistedAssistantTextMessage = updated;
      if (updated?.id === lastPersistedAssistantMessage?.id) lastPersistedAssistantMessage = updated;
    }

    // feat-6af5f9f1 PR B: turn closed. Emits final totals so the debug
    // panel can show "Turn done · 4 loops · 12.4s · 5.0k tok" without
    // having to reduce the loops itself. Always fires (every break path
    // above falls through here).
    yield {
      type: 'turn_close',
      turnId: queryTurnId,
      threadId,
      totalMs,
      inputTokens: cumulativeInputTokens,
      outputTokens: cumulativeOutputTokens,
      totalTokens,
      loopCount: turnNumber,
      modelRequestCount: turnNumber,
      ...(lastSuccessfulModel ? { model: lastSuccessfulModel } : {}),
      ...(lastSuccessfulEffort ? { effort: lastSuccessfulEffort } : {}),
    };

    // The visible response is complete at the yield above. Only when the
    // consumer resumes past that boundary do we inspect pressure and launch
    // best-effort post compact. It never blocks this turn or the next one.
    if (!isolatedRecovery && postCompactCandidate
      && maxContextOccupancyRatio >= POST_COMPACT_CONTEXT_RATIO) {
      this.#schedulePostCompact(postCompactCandidate);
    }
  }

  #postCompactScope({ sessionId, vpId, threadId }) {
    if (!this.#yeaftDir || !sessionId) return null;
    const path = postCompactPath(this.#yeaftDir, { sessionId, vpId, threadId });
    const ownerRoot = findExistingSessionYeaftDir(this.#yeaftDir, sessionId);
    return { key: path, path, ownerRoot, sessionId };
  }

  #isCurrentPostCompact(scope, { revision, deletionGeneration }) {
    return this.#postCompactRevisions.get(scope.key) === revision
      && sessionDeletionGeneration(scope.ownerRoot, scope.sessionId) === deletionGeneration;
  }

  async #beginPostCompactScope(scope) {
    if (!scope) return { revision: 0, summary: '', deletionGeneration: '' };
    const revision = (this.#postCompactRevisions.get(scope.key) || 0) + 1;
    const deletionGeneration = sessionDeletionGeneration(scope.ownerRoot, scope.sessionId);
    const state = { revision, deletionGeneration };
    this.#postCompactRevisions.set(scope.key, revision);
    if (this.#postCompactLoaded.get(scope.key) !== deletionGeneration) {
      this.#postCompactSummaries.delete(scope.key);
      const artifact = await loadPostCompact(scope.path);
      if (!this.#isCurrentPostCompact(scope, state)) return { ...state, summary: '' };
      this.#postCompactLoaded.set(scope.key, deletionGeneration);
      if (artifact && (artifact.deletionGeneration || '') === deletionGeneration) {
        this.#postCompactSummaries.set(scope.key, artifact);
      }
    }
    const artifact = this.#postCompactSummaries.get(scope.key);
    return { ...state, summary: (artifact?.deletionGeneration || '') === deletionGeneration ? artifact?.summary || '' : '' };
  }

  #schedulePostCompact(candidate) {
    const { scope, revision, deletionGeneration } = candidate;
    if (!scope || this.#postCompactRevisions.get(scope.key) !== revision) return;
    const compactMaxTokens = Math.max(512, Math.min(4096,
      resolveMaxOutputTokens(candidate.model, candidate.config)));
    const task = async () => {
      try {
        const current = () => this.#isCurrentPostCompact(scope, candidate);
        if (!current()) return;
        const summary = await generatePostCompact({
          adapter: candidate.adapter,
          model: candidate.model,
          messages: candidate.messages,
          maxTokens: compactMaxTokens,
        });
        if (!current()) return;
        const artifact = {
          summary,
          model: candidate.model,
          sourceTurnId: candidate.turnId,
          sourceRevision: revision,
          deletionGeneration,
          sourceContextTokens: candidate.contextTokens,
          contextWindow: candidate.contextWindow,
          createdAt: new Date().toISOString(),
        };
        if (await savePostCompact(scope.path, artifact, current)) {
          if (current()) this.#postCompactSummaries.set(scope.key, artifact);
          else await removePostCompactIfSource(scope.path, candidate.turnId);
        }
      } catch (error) {
        // A response already reached the user. Compact failure is diagnostic
        // only and must not create a late error event.
        this.#trace.log?.('post_compact_failed', {
          sessionId: candidate.sessionId,
          turnId: candidate.turnId,
          message: String(error?.message || error).slice(0, 200),
        });
      }
    };
    void task();
  }

  /**
   * Get the trace ID for this engine instance.
   * @returns {string}
   */
  get traceId() {
    return this.#traceId;
  }

  /**
   * Get registered tool names.
   * @returns {string[]}
   */
  get toolNames() {
    if (this.#toolRegistry) return this.#toolRegistry.names;
    return Array.from(this.#tools.keys());
  }

  /**
   * Get the conversation store (for external access, e.g., CLI commands).
   * @returns {import('./conversation/persist.js').ConversationStore|null}
   */
  get conversationStore() {
    return this.#conversationStore;
  }

  /** @returns {import('./tools/registry.js').ToolRegistry|null} */
  get toolRegistry() { return this.#toolRegistry; }

  /**
   * Return a registered tool definition for internal loop policy checks.
   * This keeps the duplicate-result fast path on the same registry metadata
   * used by normal execution, without exposing the private maps.
   */
  getToolDefinition(name) {
    if (this.#toolRegistry) return this.#toolRegistry.get(name);
    return this.#tools.get(name) || null;
  }

  /** @returns {import('./skills.js').SkillManager|null} */
  get skillManager() { return this.#skillManager; }

  /** @returns {import('./mcp.js').MCPManager|null} */
  get mcpManager() { return this.#mcpManager; }

  /**
   * PR-L — read-only accessor for tests.
   */
  get _execLog() { return this.#execLog; }

  /**
   * task-299 Phase 1: the engine's current thread marker.
   * Defaults to 'main' if the thread store is unreachable for any reason.
   * @returns {string}
   */
  get currentThreadId() {
    return this.#currentThreadId || MAIN_THREAD_ID;
  }

  /** Stable owner scope for external exactly-once task coordinators. */
  get sessionId() { return this.#sessionId; }

  /** Stable owner scope for external exactly-once task coordinators. */
  get vpId() { return this.#vpId; }

  /**
   * Append a user message into the currently running query. The loop consumes
   * it only at adapter boundaries, never mid-token and never between an
   * assistant tool_use and its paired tool_result messages.
   * @param {string|Array} content
   * @returns {boolean}
   */
  appendUserMessage(content) {
    if (typeof content !== 'string' && !Array.isArray(content)) return false;
    if (typeof content === 'string' && !content.trim()) return false;
    const preview = typeof content === 'string' ? content : '[content blocks]';
    this.#pendingUserMessages.push({ content, preview });
    // Wake the async-task wait loop too. A user typing while the engine
    // is parked on a background task should release the loop immediately
    // so the user's words get spliced into the next iteration.
    this.#wakeAsyncTaskWaiters();
    return true;
  }

  /**
   * Wake a query whose external pending-message hook has received input.
   * The bridge keeps the full message (attachments and provenance included)
   * in its thread queue; this method only releases an async-task wait so the
   * normal drain callback can consume it at the next safe adapter boundary.
   * @returns {boolean}
   */
  wakeForPendingUserMessage() {
    if (!this.isRunning) return false;
    this.#externalUserWakePending = true;
    this.#wakeAsyncTaskWaiters();
    return true;
  }

  /** Recheck the pause gate without fabricating user input or task results. */
  wakeForPauseCheckpoint() { this.#wakeAsyncTaskWaiters(); }

  /**
   * Install the coordinator that lets an external dispatcher (web-bridge)
   * route a background task's terminal event back to THIS engine while
   * its query() is still running. Pass `null` to detach.
   * @param {{ onRegister?: (taskId:string, engine:Engine) => void, onUnregister?: (taskId:string, engine:Engine) => void, onConsumed?: (taskId:string, engine:Engine) => void, onUndelivered?: (taskId:string, delivery:object, engine:Engine) => void } | null} coord
   */
  setAsyncTaskCoordinator(coord) {
    this.#asyncTaskCoordinator = (coord && typeof coord === 'object') ? coord : null;
  }

  /**
   * Close same-turn task delivery for this Engine. Accepted-but-undrained
   * results are handed to the coordinator for exactly-once rescue; tasks that
   * have not completed are merely unregistered so a future terminal event
   * falls through to the bridge rescue path.
   *
   * @param {string} [reason]
   * @param {{ rescue?: boolean }} [opts]
   * @returns {number} number of accepted results released or discarded
   */
  retireAsyncTasks(reason = 'engine_retired', { rescue = true } = {}) {
    this.#asyncTaskDeliveryClosed = true;
    const released = rescue
      ? this.#releaseUndeliveredAsyncTaskResults(reason)
      : (() => {
        const dropped = this.#acceptedAsyncTaskResults.size;
        this.#acceptedAsyncTaskResults.clear();
        this.#pendingAsyncTaskConfirmIds.clear();
        return dropped;
      })();
    if (this.#pendingAsyncTaskIds.size > 0) {
      const pending = Array.from(this.#pendingAsyncTaskIds);
      this.#pendingAsyncTaskIds.clear();
      for (const taskId of pending) {
        this.#asyncTaskToolMeta.delete(taskId);
        try { this.#asyncTaskCoordinator?.onUnregister?.(taskId, this); } catch { /* best-effort */ }
      }
    }
    this.#wakeAsyncTaskWaiters();
    return released;
  }

  /**
   * True iff the currently-running query is holding pending async tasks.
   * Used by external probes (web-bridge fallback dispatcher) to decide
   * whether a task terminal event should be injected into the same turn
   * or fall back to the legacy "open a new turn" rescue path.
   * @returns {boolean}
   */
  hasPendingAsyncTasks() {
    return this.#pendingAsyncTaskIds.size > 0;
  }

  /**
   * True iff THIS engine has registered the given taskId as belonging to
   * the currently-running query. Web-bridge calls this before
   * `notifyAsyncTaskCompleted` so a terminal event for a task that wasn't
   * launched from this turn (or whose engine already finished) falls
   * through to the legacy rescue path.
   * @param {string} taskId
   * @returns {boolean}
   */
  ownsPendingAsyncTask(taskId) {
    return typeof taskId === 'string' && this.#pendingAsyncTaskIds.has(taskId);
  }

  /**
   * Deliver a terminal task event into the currently-running query. Drops
   * the task from the pending set, queues a synthetic user message with
   * the rendered task result, and wakes the wait loop. Returns true iff
   * the engine accepted ownership (the bridge should NOT fall back to the
   * legacy rescue path). Returns false when the engine was never holding
   * this taskId — caller should fall through to its rescue path.
   *
   * @param {string} taskId
   * @param {string|Array} content — pre-formatted task result body
   * @param {{ preview?: string, sessionId?: string, vpId?: string, threadId?: string, taskKind?: string, taskStatus?: string, turnId?: string, causalRootId?: string }} [opts]
   * @returns {boolean}
   */
  notifyAsyncTaskCompleted(taskId, content, opts = {}) {
    if (!this.ownsPendingAsyncTask(taskId)) return false;
    if (this.#asyncTaskDeliveryClosed || !this.#currentAbortCtrl || this.#currentAbortCtrl.signal.aborted) return false;
    if (typeof content !== 'string' && !Array.isArray(content)) return false;
    if (typeof content === 'string' && !content.trim()) return false;
    // Defensive: an empty content-block array would splice as a wire-valid
    // but semantically empty user message, which the adapter would happily
    // forward and bill for. Production callers (formatTaskResultForVp)
    // always emit a non-empty string today; this guards future refactors.
    if (Array.isArray(content) && content.length === 0) return false;
    // This is the actual workspace-synchronization boundary. The next
    // provider stream may already be yielding tool calls, so waiting until a
    // later queue drain leaves one stale-cache reuse window open.
    const activeReadOnlyReuse = this.#activeReadOnlyToolReuse;
    if (activeReadOnlyReuse?.owner === this.#currentAbortCtrl) {
      activeReadOnlyReuse.invalidate();
    }
    this.#pendingAsyncTaskIds.delete(taskId);
    const preview = typeof opts.preview === 'string'
      ? opts.preview
      : (typeof content === 'string' ? content.slice(0, 200) : '[task result]');
    const meta = this.#asyncTaskToolMeta.get(taskId) || {};
    // A completion updates its original tool row when available. Legacy folded
    // histories instead receive a continuation note; provider-only compaction
    // never clears this durable handle or changes result ownership.
    const hasLiveToolRow = typeof meta.toolCallId === 'string'
      && meta.toolCallId
      && Boolean(this.#persistedToolMessages.get(meta.toolCallId));
    const delivery = {
      content,
      preview,
      toolName: meta.toolName || null,
      sessionId: opts.sessionId || meta.sessionId || this.#sessionId || null,
      vpId: opts.vpId || meta.vpId || this.#vpId || null,
      threadId: opts.threadId || meta.threadId,
      taskKind: opts.taskKind,
      taskStatus: opts.taskStatus,
      userTurnId: meta.userTurnId || this.#currentUserTurnId || null,
      turnId: opts.turnId || meta.turnId || null,
      // Registration owns provenance even when newer human input arrives before
      // completion. Retain it until provider acceptance or undelivered rescue.
      causalRootId: meta.causalRootId
        || (typeof opts.causalRootId === 'string' ? opts.causalRootId.trim() : null)
        || this.#currentCausalRootId || null,
    };
    this.#acceptedAsyncTaskResults.set(taskId, delivery);
    this.#asyncTaskToolMeta.delete(taskId);
    if (typeof meta.toolCallId === 'string' && meta.toolCallId) {
      this.#pendingTaskResultUpdates.push({
        taskId,
        toolCallId: meta.toolCallId,
        toolName: meta.toolName,
        content,
        preview,
        sessionId: delivery.sessionId,
        vpId: delivery.vpId,
        turnId: delivery.turnId,
        causalRootId: delivery.causalRootId,
        // Capture durable row ownership at completion time, independently of
        // any provider-only compacted request copy.
        folded: !hasLiveToolRow,
      });
    } else {
      this.#pendingTaskResultMessages.push({
        content,
        preview,
        internal: true,
        taskId,
      });
    }
    this.#wakeAsyncTaskWaiters();
    return true;
  }

  /**
   * Register a result-producing async task as belonging to the current query.
   * Called by tools such as SpawnAgent via `toolCtx.registerAsyncTask`.
   * @param {string} taskId
   * @param {{ id?: string, name?: string, threadId?: string, toolCallId?: string, toolName?: string, sessionId?: string, vpId?: string, turnId?: string, causalRootId?: string }} [meta]
   * @returns {void}
   */
  #registerAsyncTask(taskId, meta = {}) {
    if (typeof taskId !== 'string' || !taskId) return;
    this.#pendingAsyncTaskIds.add(taskId);
    const toolCallId = typeof meta.toolCallId === 'string' && meta.toolCallId
      ? meta.toolCallId
      : (typeof meta.id === 'string' && meta.id ? meta.id : null);
    this.#asyncTaskToolMeta.set(taskId, {
      userTurnId: this.#currentUserTurnId,
      toolCallId,
      toolName: typeof meta.toolName === 'string' && meta.toolName ? meta.toolName : (typeof meta.name === 'string' ? meta.name : undefined),
      threadId: typeof meta.threadId === 'string' && meta.threadId ? meta.threadId : undefined,
      sessionId: typeof meta.sessionId === 'string' && meta.sessionId
        ? meta.sessionId
        : (this.#sessionId || null),
      vpId: typeof meta.vpId === 'string' && meta.vpId ? meta.vpId : (this.#vpId || null),
      // query() exposes the wire turn id while the task is registered.
      // Keep provenance even for legacy missing/folded tool rows.
      turnId: typeof meta.turnId === 'string' && meta.turnId
        ? meta.turnId
        : (this.#currentQueryTurnId || null),
      causalRootId: typeof meta.causalRootId === 'string' && meta.causalRootId.trim()
        ? meta.causalRootId.trim()
        : (this.#currentCausalRootId || null),
    });
    try { this.#asyncTaskCoordinator?.onRegister?.(taskId, this); } catch { /* coord must not throw into tools */ }
  }

  #asyncTaskWaitTimeoutMs() {
    const configured = Number(this.#config?.asyncTaskWaitTimeoutMs);
    if (!Number.isFinite(configured)) return DEFAULT_ASYNC_TASK_WAIT_TIMEOUT_MS;
    return Math.max(1, Math.min(60 * 60_000, Math.floor(configured)));
  }

  #asyncTaskLastActivityAt(taskId) {
    if (!this.#taskManager || typeof this.#taskManager.getTask !== 'function') return null;
    const sessionId = this.#sessionId || 'default';
    let task = null;
    try { task = this.#taskManager.getTask(sessionId, taskId); } catch { return null; }
    if (!task || task.status !== 'running') return 0;
    const updatedAt = Date.parse(task.updatedAt || task.startedAt || task.createdAt || '');
    return Number.isFinite(updatedAt) ? updatedAt : 0;
  }

  #nextAsyncTaskWaitMs(timeoutMs) {
    const now = Date.now();
    let next = timeoutMs;
    for (const taskId of this.#pendingAsyncTaskIds) {
      const lastActivityAt = this.#asyncTaskLastActivityAt(taskId);
      if (lastActivityAt === null) continue;
      next = Math.min(next, Math.max(1, lastActivityAt + timeoutMs - now));
    }
    return Math.max(1, next);
  }

  /**
   * Release stale same-turn ownership without stopping the underlying tasks.
   * Active sub-agents refresh TaskManager.updatedAt from their event stream, so
   * the timeout measures silence rather than total runtime. A later terminal
   * event misses the owner map and uses the bridge rescue path.
   * @param {number} timeoutMs
   * @returns {string[]}
   */
  #deferExpiredAsyncTasks(timeoutMs) {
    if (this.#pendingAsyncTaskIds.size === 0) return [];
    const now = Date.now();
    const taskIds = Array.from(this.#pendingAsyncTaskIds).filter((taskId) => {
      const lastActivityAt = this.#asyncTaskLastActivityAt(taskId);
      return lastActivityAt === null || now - lastActivityAt >= timeoutMs;
    });
    for (const taskId of taskIds) {
      // Keep ownership visible while the coordinator decides whether this is a
      // real defer. If a terminal event already won and removed the task, the
      // coordinator can reject a stale timeout callback instead of scheduling
      // a duplicate rescue.
      try {
        if (typeof this.#asyncTaskCoordinator?.onDeferred === 'function') {
          this.#asyncTaskCoordinator.onDeferred(taskId, this);
        } else {
          this.#asyncTaskCoordinator?.onUnregister?.(taskId, this);
        }
      } catch { /* best-effort */ }
      this.#pendingAsyncTaskIds.delete(taskId);
      this.#asyncTaskToolMeta.delete(taskId);
    }
    if (taskIds.length > 0) {
      console.warn(`[Engine] async task wait silent for ${timeoutMs}ms; deferring ${taskIds.join(', ')}`);
    }
    return taskIds;
  }

  #wakeAsyncTaskWaiters() {
    if (this.#asyncTaskWaiters.length === 0) return;
    const waiters = this.#asyncTaskWaiters.splice(0);
    for (const resolve of waiters) {
      try { resolve(); } catch { /* never break the loop on a stray callback */ }
    }
  }

  /**
   * Wait for *any* of: an async task terminal event, a fresh user append,
   * signal abort, or the current silence budget. The loop re-evaluates all
   * queues and task activity on every wake.
   * @param {AbortSignal|null|undefined} signal
   * @param {number} timeoutMs
   * @returns {Promise<'wake'|'timeout'>}
   */
  #waitForAsyncWake(signal, timeoutMs) {
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      let onAbort = null;
      // Fast paths — anything already pending releases instantly. This is
      // the common case when a task finished between adapter loops.
      if (this.#pendingTaskResultMessages.length > 0) return resolve('wake');
      if (this.#pendingTaskResultUpdates.length > 0) return resolve('wake');
      if (this.#pendingUserMessages.length > 0) return resolve('wake');
      if (this.#externalUserWakePending) return resolve('wake');
      if (signal?.aborted) return resolve('wake');
      const finish = (reason) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (signal && onAbort) {
          try { signal.removeEventListener('abort', onAbort); } catch { /* ignore */ }
        }
        const idx = this.#asyncTaskWaiters.indexOf(wake);
        if (idx >= 0) this.#asyncTaskWaiters.splice(idx, 1);
        resolve(reason);
      };
      const wake = () => finish('wake');
      this.#asyncTaskWaiters.push(wake);
      timer = setTimeout(() => finish('timeout'), Math.max(1, Number(timeoutMs) || 1));
      timer.unref?.();
      if (signal && typeof signal.addEventListener === 'function') {
        onAbort = () => {
          try { finish('wake'); } catch { /* ignore */ }
        };
        try { signal.addEventListener('abort', onAbort, { once: true }); } catch { /* old runtimes */ }
      }
    });
  }

  /** @returns {string|null} */
  get yeaftDir() { return this.#yeaftDir; }

}

function selectExactSessionScope(selected, sessionId) {
  if (!sessionId) return '';
  for (const scope of selected || []) {
    if (['sessions', 'session', 'group'].some(prefix => scope === `${prefix}/${sessionId}`)) {
      return scope;
    }
  }
  return '';
}

function selectExactVpScope(selected, sessionId, vpId) {
  if (!sessionId || !vpId) return '';
  for (const scope of selected || []) {
    if (['sessions', 'session', 'group'].some(prefix => scope === `${prefix}/${sessionId}/vp/${vpId}`)) {
      return scope;
    }
  }
  return '';
}

async function readCanonicalScope(scope, opts) {
  const value = String(scope || '');
  if (isVpForeign(value, opts?.currentVpId)) return '';
  const scopeObject = memoryScopeObject(value);
  if (!scopeObject || !opts?.root) return '';
  let content = await fsp.readFile(join(opts.root, value, 'content.md'), 'utf8').catch(() => '');
  // Current Session topic redirects intentionally have no content.md at the
  // old path. Let the store resolve that redirect, but never cross-fallback
  // between `group/`, `session/`, and `sessions/` aliases.
  if (!content && scopeObject.kind === 'session-topic' && value.startsWith('sessions/')) {
    content = await readScopeContent(scopeObject, opts).catch(() => '');
  }
  return truncateMemoryContent(content, MAX_MEMORY_ITEM_TOKENS);
}

function memoryScopeObject(scope) {
  if (scope === 'user') return { kind: 'user' };
  let match = /^(sessions|session|group)\/([^/]+)$/.exec(scope);
  if (match) return match[1] === 'group'
    ? { kind: 'group', id: match[2] }
    : { kind: 'session', id: match[2] };
  match = /^(sessions|session|group)\/([^/]+)\/vp\/([^/]+)$/.exec(scope);
  if (match) return match[1] === 'group'
    ? { kind: 'group-vp', sessionId: match[2], id: match[3] }
    : { kind: 'session-vp', sessionId: match[2], id: match[3] };
  match = /^(sessions|session|group)\/([^/]+)\/topic\/(.+)$/.exec(scope);
  if (match) {
    const path = match[3].split('/').filter(Boolean);
    if (path.length === 0 || path.length > 2) return null;
    return match[1] === 'group'
      ? { kind: 'group-topic', sessionId: match[2], path }
      : { kind: 'session-topic', sessionId: match[2], path };
  }
  return null;
}

async function readTopicSummary(scope, opts) {
  const content = await readCanonicalScope(scope, opts);
  return content ? { scope, summary: content } : null;
}

function truncateMemoryContent(content, maxTokens) {
  const text = cleanMemoryPromptText(content);
  if (!text || approxTokens(text) <= maxTokens) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (approxTokens(text.slice(0, mid)) <= maxTokens) lo = mid;
    else hi = mid - 1;
  }
  const cut = text.slice(0, lo);
  const boundary = Math.max(cut.lastIndexOf('\n\n'), cut.lastIndexOf('\n- '));
  const body = (boundary > lo * 0.6 ? cut.slice(0, boundary) : cut).trimEnd();
  return `${body}\n\n[Additional canonical topic content omitted by prompt budget.]`;
}

async function collectTopicLabels(dir, prefix, labels) {
  let entries;
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
  const hasContent = entries.some(entry => entry.isFile() && entry.name === 'content.md');
  const hasMemory = entries.some(entry => entry.isFile() && entry.name === 'memory.md');
  const hasSummary = entries.some(entry => entry.isFile() && entry.name === 'summary.md');
  if (prefix && (hasContent || hasMemory || hasSummary)) labels.push(prefix);
  const dirs = entries
    .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
    .map(entry => entry.name)
    .sort();
  for (const name of dirs) {
    const nextPrefix = prefix ? `${prefix}/${name}` : name;
    await collectTopicLabels(join(dir, name), nextPrefix, labels);
  }
}
