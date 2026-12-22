/**
 * anthropic.js — Anthropic Messages API adapter
 *
 * POST /v1/messages with SSE streaming.
 * tool_use.input is already a parsed object (no JSON.parse needed).
 * Tool definitions use `input_schema` (not `parameters`).
 */

import {
  LLMAdapter,
  LLMRateLimitError,
  classifyFetchError,
  retryAfterFromResponse,
  LLMAuthError,
  classifyAuthError,
  classifyInvalidRequestError,
  classifyPolicyError,
  LLMContextError,
  LLMServerError, classifyUpstreamHeadersTimeout, classifyUpstreamStreamError,
  LLMToolInputError,
  LLMAbortError,
  readStreamChunkWithIdleTimeout,
  resolveStreamIdleTimeoutMs,
  redactRawRequest,
  safeHeaders,
  SseLineBuffer,
  createBoundedTextAccumulator,
  toWellFormedJson,
} from './adapter.js';
import { normalizeEffortPayload, enforceSubAgentEffortPayload, captureEffortDecision } from '../effort.js';
import {
  normalizeEffort,
  thinkingBudgetForEffort,
  getThinkingCapability,
  getModelEffortOptions,
} from '../models.js';

/**
 * task-327a: feature-flag accessor. thinkingV1 is OFF by default; set
 * env YEAFT_THINKING_V1=1 to enable. Read lazily so tests can flip.
 */
function thinkingV1Enabled() {
  return process.env.YEAFT_THINKING_V1 === '1';
}

/** Apply the native payload rules; bounded callers also use this for budget preflight. */
export function applyAnthropicThinking(body, model, effort, effortContext = {}) {
  effort = normalizeEffort(effort);
  const context = { ...effortContext, protocol: 'anthropic' };
  const cap = getThinkingCapability(model, context);
  if (!cap.supportsThinking) return;
  if (!getModelEffortOptions(model, context).includes(effort)) return;

  if (cap.thinkingProtocol === 'anthropic-adaptive') {
    body.thinking = { type: 'adaptive' };
    body.output_config = { ...(body.output_config || {}), effort };
    return;
  }

  if (cap.thinkingProtocol === 'anthropic') {
    const budget = Math.min(thinkingBudgetForEffort(model, effort) || 0, cap.maxBudgetTokens);
    if (budget && budget > 0) {
      // Anthropic manual thinking requires max_tokens > budget_tokens.
      const minMax = budget + 1024;
      if (body.max_tokens < minMax) body.max_tokens = minMax;
      body.thinking = { type: 'enabled', budget_tokens: budget };
    }
  }
}

import { ProviderContextBudgetError, ProviderStateError, createProviderContext, createProviderState, replayProviderState, providerStateBytes, applyAnthropicCaching, stripAnthropicCaching, reasoningUsage, reportedUsageFields, hasUsageCounts, validateAnthropicRequestPrefixes, supportsAnthropicPreservedThinking } from './provider-state.js';
import { fetchWithPromptCacheFallback } from './prompt-cache.js';
import { classifyAnthropicImageLimit, validateAnthropicImages } from './anthropic-images.js';
import { requestImagePolicy } from './request-image-policy.js';
import { correctImageMediaTypes } from '../image-dimensions.js';

/** Signed and paused continuations cannot recover by compacting after wire settings grow. */
function validateSignedOutputBudget(body, replayed, contextOutputLimit, pendingServerOperation = false) {
  // maxTokens is a configured target, not a context ceiling: manual thinking
  // has always been allowed to widen it. Only Engine knows the remaining space.
  if (Number.isFinite(contextOutputLimit)
      && (pendingServerOperation || replayed.some(({ state }) => state.requestPrefix))
      && body.max_tokens > contextOutputLimit) {
    throw new ProviderContextBudgetError(pendingServerOperation
      ? 'paused Anthropic continuation output settings exceed the remaining context budget; lower thinking/output settings or start a new turn'
      : 'signed Anthropic output settings exceed the remaining context budget; lower thinking/output settings or start a new turn');
  }
}

const DEFAULT_BASE_URL = 'https://api.anthropic.com';
const API_VERSION = '2023-06-01';

// Preserve provider completion semantics instead of treating future reasons as
// successful end_turn. The Engine handles paused/truncated/refused terminals.
function responseMetadata(message = {}) {
  const metadata = { protocol: 'anthropic' };
  for (const [wire, local] of Object.entries({ id: 'responseId', model: 'model', stop_reason: 'stopReason',
    stop_sequence: 'stopSequence', stop_details: 'stopDetails', input_transformations: 'inputTransformations', container: 'container' })) {
    if (message[wire] !== undefined) metadata[local] = structuredClone(message[wire]);
  }
  return metadata;
}

// Public diagnostics contain identifiers/citations, not server-tool arguments or
// results. The exact native blocks live only in owner-fenced providerState.
function contentMetadata(items = []) {
  return items.flatMap((block, index) => {
    if (block?.type === 'text' && block.citations?.length) return [{ type: 'text', index, citations: block.citations }];
    if (block?.type === 'fallback') return [{ type: 'fallback', index, model: block.model }];
    if (['server_tool_use', 'mcp_tool_use'].includes(block?.type)) return [{ type: block.type, index, id: block.id, name: block.name }];
    if (typeof block?.type === 'string' && block.type.endsWith('_tool_result')) return [{ type: block.type, index, toolUseId: block.tool_use_id }];
    return [];
  });
}

const PROVIDER_RUN_TOOL_BLOCKS = new Set(['server_tool_use', 'mcp_tool_use']);

/** Anthropic itself started server or MCP tools in this response. */
function providerRanTools(blocks) {
  return blocks.some(block => PROVIDER_RUN_TOOL_BLOCKS.has(block?.type));
}

/**
 * Flag a response in which Anthropic itself ran server or MCP tools: the
 * Engine retries failed responses, and replaying this one could repeat effects.
 */
function unusable(event, blocks) {
  return providerRanTools(blocks) ? { ...event, replayUnsafe: true } : event;
}

function stopEvent(message) {
  return { type: 'stop', stopReason: message.stop_reason || 'unknown',
    ...(message.stop_details !== undefined ? { stopDetails: message.stop_details } : {}),
    ...(message.stop_sequence !== undefined ? { stopSequence: message.stop_sequence } : {}) };
}

function truncatedToolResponse(reason) {
  return reason === 'max_tokens' || reason === 'model_context_window_exceeded';
}

// These Claude models omit readable thinking by default. Match the effective
// Messages protocol and known model IDs, not the gateway hostname or the generic
// adaptive-thinking capability (also used by non-Claude models). Only request
// public summaries; explicit display/mode choices remain authoritative.
function applyThinkingDisplay(body, context, effortContext) {
  if (context?.protocol !== 'anthropic'
      || !getThinkingCapability(body.model, { ...effortContext, protocol: 'anthropic' }).supportsThinking) return;
  const id = String(body.model || '').toLowerCase().split('/').at(-1)
    .replace(/^(?:(?:us|eu|apac|global)\.)?anthropic\./, '');
  const suffix = '(?:[-@]\\d{8})?(?:-v\\d+(?::\\d+)?)?(?:-latest)?$';
  const model = '^(?:claude-opus-(?:5(?:[.-]5)?|4[.-][78])|claude-sonnet-5(?:[.-]5)?'
    + '|claude-haiku-5[.-]5|claude-(?:fable|mythos)-5(?:[.-][12])?|claude-mythos-preview)';
  if (!new RegExp(model + suffix).test(id)) return;
  // Opus 4.7/4.8 default to thinking off; displaying it must not enable it.
  if (!body.thinking && /^claude-opus-4[.-][78]/.test(id)) return;
  const thinking = body.thinking ?? { type: 'adaptive' };
  if (['adaptive', 'enabled'].includes(thinking.type) && thinking.display === undefined) {
    body.thinking = { ...thinking, display: 'summarized' };
  }
}

/** Native inline updates preserve a signed prefix without restoring withdrawn tools.
 * These features are model-specific; never silently drop runtime instruction rows.
 */
function midConversationHeaders(body) {
  const rows = body.messages?.filter(message => message.role === 'system') || [];
  if (!rows.length) return {};
  if (!supportsAnthropicPreservedThinking(body.model)) throw new ProviderStateError('model does not support mid-conversation instructions; start a new context for changed instructions or tools');
  const inlineTools = rows.some(row => Array.isArray(row.content)
    && row.content.some(block => ['tool_addition', 'tool_removal'].includes(block?.type)));
  return inlineTools ? { 'anthropic-beta': 'inline-tools-2026-09-15' } : {};
}

function hasNonEmptyText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function requireToolInputObject(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new LLMToolInputError('Anthropic returned invalid or incomplete tool input');
  }
  return input;
}

function translateUserContent(content) {
  if (hasNonEmptyText(content)) return content;

  if (Array.isArray(content)) {
    const parts = [];
    for (const part of content) {
      if (!part || typeof part !== 'object') {
        if (hasNonEmptyText(part)) parts.push({ type: 'text', text: String(part) });
        continue;
      }
      if (part.type === 'text') {
        if (hasNonEmptyText(part.text)) parts.push(part);
        continue;
      }
      // Non-text blocks (image/document/tool_result-like compatible payloads)
      // are meaningful even without a text field. Preserve them verbatim.
      parts.push(part);
    }
    // Anthropic rejects an image whose declared type differs from its bytes.
    return parts.length > 0 ? correctImageMediaTypes(parts) : null;
  }

  return null;
}

/**
 * AnthropicAdapter — Talks to Anthropic Messages API.
 */
export class AnthropicAdapter extends LLMAdapter {
  #apiKey;
  #baseUrl;
  #authHeaderMode;
  #streamIdlePolicy;

  /**
   * @param {{ apiKey: string, baseUrl?: string, authHeaderMode?: 'x-api-key'|'bearer', streamIdleTimeoutMs?: number, highEffortStreamIdleTimeoutMs?: number }} config
   */
  constructor({ apiKey, baseUrl = DEFAULT_BASE_URL, authHeaderMode = 'x-api-key', streamIdleTimeoutMs = 0, highEffortStreamIdleTimeoutMs }) {
    super({ apiKey, baseUrl, streamIdleTimeoutMs, highEffortStreamIdleTimeoutMs });
    this.#apiKey = apiKey;
    this.#baseUrl = baseUrl;
    this.#authHeaderMode = authHeaderMode === 'bearer' ? 'bearer' : 'x-api-key';
    this.#streamIdlePolicy = { streamIdleTimeoutMs, highEffortStreamIdleTimeoutMs };
  }

  getRequestImagePolicy() { return requestImagePolicy('anthropic'); }

  #headers() {
    const headers = {
      'Content-Type': 'application/json',
      'anthropic-version': API_VERSION,
    };
    if (this.#authHeaderMode === 'bearer') {
      headers.Authorization = `Bearer ${this.#apiKey}`;
    } else {
      headers['x-api-key'] = this.#apiKey;
    }
    return headers;
  }

  /**
   * Translate UnifiedToolDef[] → Anthropic tool format.
   * @param {import('./adapter.js').UnifiedToolDef[]} tools
   * @returns {object[]}
   */
  #translateTools(tools, context) {
    if (!tools || tools.length === 0) return undefined;
    return tools.map(t => ({
      name: t.name,
      description: t.description,
      input_schema: t.parameters,
      // Native API supports per-tool streaming without the legacy beta header.
      // Unknown/translation gateways must explicitly opt in after verification.
      ...(context?.capabilities?.eagerInputStreaming ? { eager_input_streaming: true } : {}),
    }));
  }

  /**
   * Translate UnifiedMessage[] → Anthropic message format.
   * @param {import('./adapter.js').UnifiedMessage[]} messages
   * @returns {object[]}
   */
  #translateMessages(messages, context, identity, replayed = [], { requireTrailingNativeAssistant = false } = {}) {
    const result = [];
    for (let index = 0; index < messages.length; index += 1) {
      const msg = messages[index];
      if (msg.role === 'system') {
        const content = translateUserContent(msg.content);
        if (content) result.push({ role: 'system', content });
        continue;
      }
      if (msg.role === 'user') {
        const content = translateUserContent(msg.content);
        if (content) result.push({ role: 'user', content });
      } else if (msg.role === 'assistant') {
        const isRequiredPausedTail = requireTrailingNativeAssistant && index === messages.length - 1;
        const native = replayProviderState(msg, context, identity, { required: isRequiredPausedTail });
        if (isRequiredPausedTail && (!native || native.length === 0)) {
          throw new ProviderStateError('paused assistant response cannot be replayed natively under the current route');
        }
        if (native) {
          replayed.push({ state: msg.providerState, messageIndex: result.length });
          result.push({ role: 'assistant', content: native });
          continue;
        }
        const content = [];
        // Legacy records remain readable, but have no trustworthy wire origin.
        // Never replay their signatures into an arbitrary current account/model.
        if (!msg.providerState && msg.thinkingBlocks?.length && msg.toolCalls?.length) {
          throw new ProviderStateError('legacy signed tool history has no origin; start a new context');
        }
        if (hasNonEmptyText(msg.content)) {
          content.push({ type: 'text', text: msg.content });
        }
        if (msg.toolCalls) {
          for (const tc of msg.toolCalls) {
            content.push({
              type: 'tool_use',
              id: tc.id,
              name: tc.name,
              input: tc.input,
            });
          }
        }
        if (content.length > 0) result.push({ role: 'assistant', content });
      } else if (msg.role === 'tool') {
        // Anthropic requires all tool_results from the same turn in a single
        // user message. Merge consecutive tool messages into one.
        const toolResult = {
          type: 'tool_result',
          tool_use_id: msg.toolCallId,
          content: correctImageMediaTypes(msg.content),
          is_error: msg.isError || false,
        };
        const prev = result[result.length - 1];
        if (prev && prev.role === 'user' && Array.isArray(prev.content) &&
            prev.content.length > 0 && prev.content[0].type === 'tool_result') {
          // Append to existing tool_result user message
          prev.content.push(toolResult);
        } else {
          result.push({
            role: 'user',
            content: [toolResult],
          });
        }
      }
    }
    if (requireTrailingNativeAssistant && result.at(-1)?.role !== 'assistant') {
      throw new ProviderStateError('paused continuation must end on the native assistant response');
    }
    return result;
  }

  #uncachedBody(body, replayed, imageLimits) {
    // Use the pre-cache shape, including shorthand text accepted by gateways
    // that do not implement cache blocks. Do not rewrite signed history.
    const wire = toWellFormedJson(stripAnthropicCaching(body));
    validateAnthropicRequestPrefixes(wire, replayed);
    if (imageLimits) validateAnthropicImages(wire, imageLimits);
    return wire;
  }

  #dispatch({ url, headers, requestBody, signal, getHeadersTimeoutMs, onResponseHeaders, withoutCache, context, onProviderDiagnostics, beforeRequestDispatch, onRequestStart, maxRequestBodyBytes }) {
    return fetchWithPromptCacheFallback({ url, headers, body: requestBody, signal, getHeadersTimeoutMs, onResponseHeaders, providerLabel: 'Anthropic', field: 'cache_control',
      // Messages API allows 32 MB; keep a margin for gateway limits.
      withoutCache, beforeRequestDispatch, onRequestStart, maxRequestBodyBytes: Math.min(maxRequestBodyBytes ?? Infinity, 30_000_000),
      onCacheFallback: () => onProviderDiagnostics?.({ ...context.diagnostics, promptCaching: 'rejected-fallback' }),
    });
  }

  /**
   * Classify HTTP errors into our typed errors.
   * @param {number} status
   * @param {string} body
   * @param {Response | { headers?: Record<string, string> } | null} [response] -
   *   When provided, reads the `retry-after` header so the engine can honor
   *   the server hint instead of guessing a backoff delay.
   */
  #classifyError(status, body, response = null, imageLimits) {
    const authHint = `auth=${this.#authHeaderMode}`;
    if (status === 401 || status === 403) {
      return classifyAuthError(status, body);
    }
    if (status === 429) {
      const retryAfter = retryAfterFromResponse(response);
      return new LLMRateLimitError(`Anthropic rate limit (${authHint}): ${body}`, status, retryAfter);
    }
    if (status === 529) {
      const retryAfter = retryAfterFromResponse(response);
      return new LLMRateLimitError(`Anthropic overloaded (${authHint}): ${body}`, status, retryAfter);
    }
    const imageError = imageLimits && classifyAnthropicImageLimit(status, body);
    if (imageError) return imageError;
    const policyError = classifyPolicyError(status, body);
    if (policyError) return policyError;
    if (body.includes('prompt is too long') || body.includes('max_tokens')) {
      return new LLMContextError(`Anthropic context error (${authHint}): ${body}`);
    }
    const invalidRequest = classifyInvalidRequestError(status, body, {
      prefix: `Anthropic API error (${authHint})`,
      fallbackMessage: `Anthropic API error ${status} (${authHint}): ${body}`,
    });
    if (invalidRequest) return invalidRequest;
    if (status >= 500) {
      return classifyUpstreamHeadersTimeout(status, body) || new LLMServerError(`Anthropic server error (${authHint}): ${body}`, status);
    }
    const err = new Error(`Anthropic API error ${status} (${authHint}): ${body}`);
    if (Number.isInteger(status) && status > 0) err.statusCode = status;
    return err;
  }

  /**
   * @param {{ model: string, system: string, messages: import('./adapter.js').UnifiedMessage[], tools?: import('./adapter.js').UnifiedToolDef[], maxTokens?: number, contextOutputLimit?: number, effort?: 'medium'|'xhigh'|'max', effortSource?: 'user'|'auto', effortContext?: object, signal?: AbortSignal, onRawExchange?: ({rawRequest, rawResponse}) => void }} params
   * @returns {AsyncGenerator<import('./adapter.js').StreamEvent>}
   */
  async *stream({ model, system, messages, tools, maxTokens = 16384, contextOutputLimit, pendingServerOperation = false, effort, effortSource, effortContext, extraBody, providerContext, requestIdentity, onProviderDiagnostics, effortConstraint = null, onEffortDecision = null, signal, onRawExchange, rawExchangeMaxBytes = 512 * 1024, beforeRequestDispatch, onRequestStart, getHeadersTimeoutMs, onResponseHeaders, streamIdleTimeoutMs, minStreamIdleTimeoutMs, maxRequestBodyBytes, imageLimits }) {
    if (signal?.aborted) throw new LLMAbortError();

    const context = providerContext || createProviderContext({ protocol: 'anthropic', baseUrl: this.#baseUrl, staticApiKey: this.#apiKey, model });
    const replayed = [];
    const translatedMessages = this.#translateMessages(messages, context, requestIdentity, replayed, {
      requireTrailingNativeAssistant: pendingServerOperation === true,
    });
    const body = {
      model,
      max_tokens: maxTokens,
      system,
      messages: translatedMessages,
      stream: true,
    };

    // Inject Anthropic thinking only for model-supported effort values.
    // Adaptive Claude 4.7/4.8 uses output_config.effort; older manual-thinking
    // models use budget_tokens. Unsupported combinations silently drop effort.
    const normEffort = normalizeEffort(effort);
    if ((thinkingV1Enabled() || effortSource === 'user') && normEffort) {
      applyAnthropicThinking(body, model, normEffort, effortContext);
    }

    const translatedTools = this.#translateTools(tools, context);
    if (translatedTools) body.tools = translatedTools;
    if (extraBody) Object.assign(body, extraBody);
    body.model = model; // Do not let extraBody bypass origin/model ownership.
    body.messages = translatedMessages;
    body.system = system;
    normalizeEffortPayload(body, 'anthropic');
    const effortDecision = effortConstraint
      ? enforceSubAgentEffortPayload(body, { model, protocol: 'anthropic', effortContext, effortConstraint })
      : captureEffortDecision({ body, model, protocol: 'anthropic', effortContext, requested: effort, source: effortSource || 'scenario' });
    // Effort caps may enable/rebuild thinking; default display on the final mode.
    applyThinkingDisplay(body, context, effortContext);
    onEffortDecision?.(effortDecision);
    validateSignedOutputBudget(body, replayed, contextOutputLimit, pendingServerOperation === true);
    const caching = applyAnthropicCaching(body, context, onProviderDiagnostics);
    const requestBody = toWellFormedJson(caching.body);
    validateAnthropicRequestPrefixes(requestBody, replayed);
    if (imageLimits) validateAnthropicImages(requestBody, imageLimits);
    const idleMs = resolveStreamIdleTimeoutMs(this.#streamIdlePolicy, effortDecision.effective, streamIdleTimeoutMs, minStreamIdleTimeoutMs);

    const url = `${this.#baseUrl}/v1/messages`;
    const headers = { ...this.#headers(), ...midConversationHeaders(requestBody) };

    const { response, errorBody, body: wireBody } = await this.#dispatch({ url, headers, requestBody, signal, getHeadersTimeoutMs, onResponseHeaders, maxRequestBodyBytes,
      withoutCache: caching.sent ? () => this.#uncachedBody(body, replayed, imageLimits) : undefined, context, onProviderDiagnostics, beforeRequestDispatch,
      onRequestStart: headersTimeoutMs => onRequestStart?.({ effort: effortDecision.effective, streamIdleTimeoutMs: idleMs, headersTimeoutMs,
        replayUnsafe: Boolean(requestBody.mcp_servers?.length) || (Array.isArray(requestBody.tools)
          && requestBody.tools.some(tool => !tool || (tool.type != null && tool.type !== 'custom'))),
      }) });
    // Capture the final request after any pre-generation cache field rejection.
    const rawRequest = redactRawRequest({ url, method: 'POST', headers, body: wireBody });

    if (!response.ok) {
      // Capture error response too, then throw.
      if (onRawExchange) {
        try {
          onRawExchange({
            rawRequest,
            rawResponse: {
              status: response.status,
              headers: safeHeaders(response),
              body: errorBody,
            },
          });
        } catch { /* ignore */ }
      }
      throw this.#classifyError(response.status, errorBody, response, imageLimits);
    }

    // Some native-compatible gateways return a complete JSON response even
    // when streaming was requested. Seal exactly the same native blocks.
    if ((response.headers?.get('content-type') || '').includes('application/json')) {
      const result = await response.json();
      // Diagnostics must survive refused/truncated responses and local state
      // validation failures too, not only the successful publication path.
      if (onRawExchange) {
        try { onRawExchange({ rawRequest, rawResponse: { status: response.status, headers: safeHeaders(response), body: result } }); } catch { /* diagnostic only */ }
      }
      // Account for consumed tokens even when the completed response cannot
      // safely publish tools. Budget consumers may abort on this usage event.
      yield { type: 'usage', reportedTokenFields: reportedUsageFields(result.usage, 'anthropic'), usageIncomplete: !hasUsageCounts(result.usage), inputTokens: result.usage?.input_tokens || 0, outputTokens: result.usage?.output_tokens || 0,
        cacheReadTokens: result.usage?.cache_read_input_tokens || 0, cacheWriteTokens: result.usage?.cache_creation_input_tokens || 0,
        ...reasoningUsage(result.usage, 'anthropic') };
      if (signal?.aborted) throw new LLMAbortError();
      yield { type: 'provider_metadata', metadata: { ...responseMetadata(result),
        contentBlocks: contentMetadata(result.content) } };
      if (result.stop_reason === 'model_context_window_exceeded' || result.stop_reason === 'refusal'
          || !['end_turn', 'stop_sequence', 'max_tokens', 'pause_turn', 'tool_use'].includes(result.stop_reason)) {
        for (const block of result.content || []) if (block.type === 'text') yield { type: 'text_delta', text: block.text };
        yield unusable(stopEvent(result), result.content || []);
        return;
      }
      try {
        for (const block of result.content || []) {
          if (block.type !== 'tool_use') continue;
          requireToolInputObject(block.input);
          if (truncatedToolResponse(result.stop_reason)) {
            throw new LLMToolInputError(`Anthropic tool response was truncated at ${result.stop_reason}`);
          }
        }
      } catch (error) {
        if (!(error instanceof LLMToolInputError)) throw error;
        yield unusable({ type: 'error', error, retryable: false }, result.content || []);
        return;
      }
      const state = createProviderState({ context, identity: requestIdentity, items: result.content, responseId: result.id, requestBody: wireBody });
      for (const block of result.content || []) {
        if (block.type === 'text') yield { type: 'text_delta', text: block.text };
        if (block.type === 'tool_use') yield { type: 'tool_call', id: block.id, name: block.name, input: block.input };
        if (block.type === 'thinking') yield { type: 'thinking_block_end', thinking: block.thinking, signature: block.signature };
        if (block.type === 'redacted_thinking') yield { type: 'thinking_block_end', redacted: true, data: block.data };
      }
      if (state) yield { type: 'provider_state', providerState: state, providerStateBytes: providerStateBytes(state) };
      yield unusable(stopEvent(result), result.content || []);
      return;
    }

    // Parse SSE stream
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    // Incremental O(n) line splitter (see SseLineBuffer): the old
    // `buffer += chunk; buffer.split('\n')` pattern went quadratic on a
    // multi-MiB un-terminated line and froze the event loop long enough to
    // starve the WS heartbeat. The buffer also caps a single newline-less
    // line and throws a retryable error on a malformed stream.
    const sseLines = new SseLineBuffer();
    // task-327d: index-keyed per-block state. Anthropic streams content
    // blocks sequentially today, but the protocol exposes `event.index`
    // precisely because that's not guaranteed. Dispatch in
    // content_block_stop must look up by index, never "whichever scalar
    // happens to still be set." States by kind: 'tool_use', 'thinking',
    // 'redacted_thinking'. Redacted blocks carry opaque `data` instead
    // of `thinking` text but share the same echo-back rule (drop without
    // signature → next turn 400s identically).
    /** @type {Map<number, { kind: string, [k: string]: any }>} */
    const blockByIndex = new Map();
    const completedBlocks = new Map();
    let responseId;
    let stateFailed = false;
    let cumulativeReasoningTokens = 0;
    // Keep raw SSE chunks only until the engine receives the bounded exchange
    // callback. The engine owns the configured byte budget; the adapter avoids
    // quadratic string concatenation by storing chunks separately.
    const rawSseBody = createBoundedTextAccumulator(rawExchangeMaxBytes);
    const responseHeaders = safeHeaders(response);
    const responseStatus = response.status;
    let sawStop = false;
    let sawMessageStart = false;
    let cumulativeOutputTokens = 0;
    let toolInputError = null;
    let finalStop = null;
    let malformedStream = false;
    const hasToolBlocks = () => toolInputError !== null || [...blockByIndex.values()].some(block => block.kind === 'tool_use')
      || [...completedBlocks.values()].some(block => block.type === 'tool_use');
    const seenBlocks = () => [...completedBlocks.values(), ...[...blockByIndex.values()].map(block => block.native)];
    const requireClosedBlocks = () => {
      if (blockByIndex.size > 0) {
        if (hasToolBlocks()) throw new LLMToolInputError('Anthropic stream ended with an incomplete tool batch');
        throw new LLMServerError('Anthropic stream ended with an incomplete content block', 0);
      }
    };

    try {
      while (!sawStop) {
        const { done, value } = await readStreamChunkWithIdleTimeout(reader, {
          signal,
          idleMs,
          providerLabel: 'Anthropic',
        });
        if (done) break;

        const chunkText = decoder.decode(value, { stream: true });
        rawSseBody.push(chunkText);
        const lines = sseLines.push(chunkText);

        for (const line of lines) {
          // SSE permits `data:{...}` as well as `data: {...}`. Skipping the
          // compact form can lose input deltas or the max_tokens stop reason.
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (signal?.aborted) throw new LLMAbortError();
          if (sawStop) continue;
          if (data === '[DONE]') {
            // Legacy text-only gateways may use [DONE]. Tools require the
            // native message_stop boundary; never seal a partial batch here.
            if (hasToolBlocks()) throw new LLMToolInputError('Anthropic tool stream ended before stop event');
            requireClosedBlocks();
            sawStop = true;
            continue;
          }

          let event;
          try {
            event = JSON.parse(data);
          } catch {
            // Keep draining for usage, but reject any tools in this response.
            malformedStream = true;
            continue;
          }

          const type = event?.type;

          if (type === 'content_block_start') {
            const block = event.content_block;
            const idx = event.index;
            if (block?.type === 'text') {
              blockByIndex.set(idx, { kind: 'text', text: block.text || '', native: block });
              if (block.text) yield { type: 'text_delta', text: block.text };
            } else if (block?.type === 'tool_use') {
              blockByIndex.set(idx, {
                kind: 'tool_use',
                native: block,
                id: block.id,
                name: block.name,
                input: '',
              });
            } else if (block?.type === 'thinking') {
              blockByIndex.set(idx, {
                kind: 'thinking',
                native: block,
                thinking: typeof block.thinking === 'string' ? block.thinking : '',
                signature: typeof block.signature === 'string' ? block.signature : '',
              });
            } else if (block?.type === 'redacted_thinking') {
              // task-327d: API-redacted thinking. Body is opaque `data`
              // (server-encrypted, not user-readable); we still need to
              // echo it back with signature on the next turn or the API
              // 400s with the same "must be passed back" error.
              blockByIndex.set(idx, {
                kind: 'redacted_thinking',
                native: block,
                data: typeof block.data === 'string' ? block.data : '',
                signature: typeof block.signature === 'string' ? block.signature : '',
              });
            } else if (block && typeof block.type === 'string') {
              // Server-tool results and fallback boundaries are opaque native
              // blocks, not client-side tool calls. Keep their order for replay.
              blockByIndex.set(idx, { kind: 'opaque', native: block, input: '' });
            }
          } else if (type === 'content_block_delta') {
            const delta = event.delta;
            const idx = event.index;
            const st = blockByIndex.get(idx);
            if (delta?.type === 'text_delta') {
              if (st?.kind === 'text') st.text += delta.text || '';
              if (typeof delta.text === 'string' && delta.text.length > 0) {
                yield { type: 'text_delta', text: delta.text };
              }
            } else if (delta?.type === 'citations_delta') {
              if (st?.kind === 'text' && delta.citation && typeof delta.citation === 'object') {
                st.native = { ...st.native, citations: [...(st.native.citations || []), structuredClone(delta.citation)] };
              }
            } else if (delta?.type === 'thinking_delta') {
              // Forward delta for live UI; ALSO accumulate for round-trip.
              if (st && st.kind === 'thinking') st.thinking += delta.thinking || '';
              if (typeof delta.thinking === 'string' && delta.thinking.length > 0) {
                yield { type: 'thinking_delta', text: delta.thinking };
              }
            } else if (delta?.type === 'signature_delta') {
              // Anthropic typically sends signature in one delta near the
              // end of the (redacted_)thinking block. Accumulate defensively.
              if (st && (st.kind === 'thinking' || st.kind === 'redacted_thinking')) {
                st.signature += delta.signature || '';
              }
            } else if (delta?.type === 'input_json_delta') {
              if (st?.kind === 'opaque' && ['server_tool_use', 'mcp_tool_use'].includes(st.native.type) && typeof delta.partial_json === 'string') {
                st.input += delta.partial_json;
                yield { type: 'provider_activity' };
              } else if (st?.kind !== 'tool_use' || typeof delta.partial_json !== 'string') {
                toolInputError = new LLMToolInputError('Anthropic returned invalid or incomplete tool input');
              } else if (delta.partial_json.length > 0) {
                st.input += delta.partial_json;
                // No content and no throttling: the last delta defines idle time.
                yield { type: 'provider_activity' };
              }
            }
          } else if (type === 'content_block_stop') {
            const idx = event.index;
            const st = blockByIndex.get(idx);
            if (!st) {
              // Unknown / unhandled block kind (e.g. text — we don't track
              // text state because text_delta is forwarded immediately).
            } else if (st.kind === 'tool_use') {
              try {
                const parsedInput = requireToolInputObject(st.input ? JSON.parse(st.input) : st.native.input);
                completedBlocks.set(idx, { ...st.native, input: parsedInput });
              } catch {
                // Reject the entire batch, but drain to the message boundary so
                // the provider's final usage is not lost on truncated JSON.
                toolInputError = new LLMToolInputError('Anthropic returned invalid or incomplete tool input');
              }
              // Publish tools only after message_stop validates the entire
              // response, including parallel siblings and max_tokens truncation.
            } else if (st.kind === 'thinking' || st.kind === 'redacted_thinking') {
              // task-327d: emit ONE end-of-block event with the assembled
              // payload + signature. Engine collects these for replay.
              // We emit even when signature is empty so engine can
              // warn-and-drop; replaying without signature would 400.
              if (st.kind === 'thinking') {
                yield {
                  type: 'thinking_block_end',
                  thinking: st.thinking,
                  signature: st.signature,
                };
              } else {
                yield {
                  type: 'thinking_block_end',
                  redacted: true,
                  data: st.data,
                  signature: st.signature,
                };
              }
            }
            if (st?.kind === 'opaque') {
              let native = st.native;
              if (st.input) {
                try { native = { ...native, input: requireToolInputObject(JSON.parse(st.input)) }; }
                catch { throw new LLMServerError('Anthropic returned invalid server-tool input', 0); }
              }
              completedBlocks.set(idx, native);
            }
            if (st?.kind === 'text') completedBlocks.set(idx, { ...st.native, text: st.text });
            if (st?.kind === 'thinking') completedBlocks.set(idx, { ...st.native, thinking: st.thinking, signature: st.signature });
            if (st?.kind === 'redacted_thinking') completedBlocks.set(idx, { type: 'redacted_thinking', data: st.data });
            blockByIndex.delete(idx);
          } else if (type === 'message_delta') {
            // Account before validating stop_reason: failed requests still cost
            // tokens, and usage can trigger a budget abort before any retry.
            // Anthropic message_delta usage is cumulative across the response.
            // Expose only the newly consumed output tokens so shared accounting
            // can safely add events from message_start and multiple deltas.
            if (event.usage) {
              const nextOutputTokens = Math.max(0, Number(event.usage.output_tokens) || 0);
              const outputTokens = Math.max(0, nextOutputTokens - cumulativeOutputTokens);
              cumulativeOutputTokens = Math.max(cumulativeOutputTokens, nextOutputTokens);
              const reasoning = reasoningUsage(event.usage, 'anthropic');
              if (reasoning.reasoningTokens !== undefined) {
                const next = reasoning.reasoningTokens;
                reasoning.reasoningTokens = Math.max(0, next - cumulativeReasoningTokens);
                cumulativeReasoningTokens = Math.max(cumulativeReasoningTokens, next);
              }
              yield {
                type: 'usage',
                reportedTokenFields: reportedUsageFields(event.usage, 'anthropic'),
                usageIncomplete: !hasUsageCounts(event.usage, ['output_tokens']),
                ...reasoning,
                inputTokens: 0, // Only in message_start
                outputTokens,
              };
            } else yield { type: 'usage', reportedTokenFields: [], usageIncomplete: true };
            if (signal?.aborted) throw new LLMAbortError();
            yield { type: 'provider_metadata', metadata: responseMetadata({ ...event, ...event.delta }) };
            const stopReason = event.delta?.stop_reason;
            if (stopReason === 'max_tokens' && hasToolBlocks()) {
              toolInputError = new LLMToolInputError(`Anthropic tool response was truncated at ${stopReason}`);
            }
            // Only message_stop seals native state AND completion. A trailing
            // metadata-only message_delta must not erase the terminal reason.
            if (stopReason) finalStop = stopEvent(event.delta);
          } else if (type === 'message_stop') {
            if (malformedStream) {
              if (hasToolBlocks()) throw new LLMToolInputError('Anthropic returned a malformed tool stream');
              throw new LLMServerError('Anthropic returned a malformed stream event', 0);
            }
            if (finalStop?.stopReason === 'model_context_window_exceeded' || finalStop?.stopReason === 'refusal'
                || (finalStop && !['end_turn', 'stop_sequence', 'max_tokens', 'pause_turn', 'tool_use'].includes(finalStop.stopReason))) {
              sawStop = true;
              yield unusable(finalStop, seenBlocks());
              continue;
            }
            if (toolInputError) throw toolInputError;
            requireClosedBlocks();
            sawStop = true;
            if (!stateFailed) {
              const items = [...completedBlocks].sort(([a], [b]) => a - b).map(([, block]) => block);
              const state = createProviderState({ context, identity: requestIdentity, responseId, items, requestBody: wireBody });
              for (const block of items) {
                if (signal?.aborted) throw new LLMAbortError();
                if (block.type === 'tool_use') yield { type: 'tool_call', id: block.id, name: block.name, input: block.input };
              }
              if (state) yield { type: 'provider_state', providerState: state, providerStateBytes: providerStateBytes(state) };
              const publicBlocks = contentMetadata(items);
              if (publicBlocks.length) yield { type: 'provider_metadata', metadata: { protocol: 'anthropic', contentBlocks: publicBlocks } };
              yield unusable(finalStop || { type: 'stop', stopReason: 'unknown' }, items);
            }
          } else if (type === 'message_start') {
            sawMessageStart = true;
            responseId = event.message?.id;
            yield { type: 'provider_metadata', metadata: responseMetadata(event.message) };
            // Usage from message_start
            if (event.message?.usage) {
              cumulativeOutputTokens = Math.max(
                cumulativeOutputTokens,
                Math.max(0, Number(event.message.usage.output_tokens) || 0),
              );
              const reasoning = reasoningUsage(event.message.usage, 'anthropic');
              cumulativeReasoningTokens = reasoning.reasoningTokens || 0;
              yield {
                type: 'usage',
                reportedTokenFields: reportedUsageFields(event.message.usage, 'anthropic'),
                usageIncomplete: !hasUsageCounts(event.message.usage),
                ...reasoning,
                inputTokens: event.message.usage.input_tokens || 0,
                outputTokens: cumulativeOutputTokens,
                cacheReadTokens: event.message.usage.cache_read_input_tokens || 0,
                cacheWriteTokens: event.message.usage.cache_creation_input_tokens || 0,
              };
            } else yield { type: 'usage', reportedTokenFields: [], usageIncomplete: true };
          } else if (type === 'error') {
            stateFailed = true;
            const rejected = toolInputError || (malformedStream && hasToolBlocks()
              ? new LLMToolInputError('Anthropic returned a malformed tool stream') : null);
            const upstreamErr = !rejected && event.error && typeof event.error === 'object'
              ? classifyUpstreamStreamError({
                code: event.error.code,
                type: event.error.type,
                message: event.error.message,
                retryAfterMs: retryAfterFromResponse(event.error) ?? retryAfterFromResponse(response),
              })
              : null;
            if (upstreamErr && !upstreamErr.code) {
              const diagCode = event.error?.code || event.error?.type;
              if (typeof diagCode === 'string' && diagCode.trim()) upstreamErr.code = diagCode.trim();
            }
            yield unusable({
              type: 'error',
              error: rejected || upstreamErr || new Error(event.error?.message || 'Unknown streaming error'),
              retryable: !rejected && (Boolean(upstreamErr) || event.error?.type === 'overloaded_error'),
            }, seenBlocks());
            return;
          }
        }
      }
      if (signal?.aborted) throw new LLMAbortError();
      const failedStop = finalStop && !['end_turn', 'stop_sequence', 'max_tokens', 'pause_turn', 'tool_use'].includes(finalStop.stopReason);
      if (toolInputError && !failedStop) throw toolInputError;
      if (malformedStream) {
        if (hasToolBlocks()) throw new LLMToolInputError('Anthropic returned a malformed tool stream');
        throw new LLMServerError('Anthropic returned a malformed stream event', 0);
      }
      if (!sawStop && (sawMessageStart || hasToolBlocks())) {
        if (hasToolBlocks()) throw new LLMToolInputError('Anthropic tool stream ended before stop event');
        throw new LLMServerError('Anthropic stream ended before stop event', 0);
      }
      if (!failedStop) requireClosedBlocks();
    } catch (err) {
      // Once malformed input is known, a later drain failure cannot make the
      // same rejected request eligible for transport retry. Abort still wins.
      if (err instanceof LLMToolInputError) yield unusable({ type: 'error', error: err, retryable: false }, seenBlocks());
      else if (!signal?.aborted && (toolInputError || (malformedStream && hasToolBlocks()))) {
        yield unusable({ type: 'error', error: toolInputError || new LLMToolInputError('Anthropic returned a malformed tool stream'), retryable: false }, seenBlocks());
      } else {
        const classified = classifyFetchError(err, { providerLabel: 'Anthropic', signal });
        // A cut stream, idle timeout or invalid server-tool input after the
        // provider started its own tools must not be replayed either.
        if (!signal?.aborted && classified && typeof classified === 'object' && providerRanTools(seenBlocks())) {
          classified.replayUnsafe = true;
        }
        throw classified;
      }
    } finally {
      // Close malformed/aborted streams and transports that stay open after
      // message_stop. Cancellation must not delay the caller or mask its error.
      try { Promise.resolve(reader.cancel()).catch(() => {}); } catch { /* best-effort */ }
      reader.releaseLock();
      // Emit raw exchange after stream completes (or errors). Body is the
      // verbatim SSE — never truncated.
      if (onRawExchange) {
        try {
          onRawExchange({
            rawRequest,
            rawResponse: {
              status: responseStatus,
              headers: responseHeaders,
              body: rawSseBody.text(),
              format: 'sse',
              truncated: rawSseBody.truncated,
              originalBytes: rawSseBody.totalBytes,
              maxBytes: rawSseBody.maxBytes,
            },
          });
        } catch { /* ignore */ }
      }
    }
  }

  /**
   * Non-streaming call for side queries.
   *
   * task-327c: accepts `effort` for internal scenario-tagged calls
   * (dream/recall/light). Guards mirror stream() — unsupported
   * models silently drop the param. max_tokens auto-widens to budget+1024
   * when needed.
   */
  async call({ model, system, messages, maxTokens = 4096, contextOutputLimit, effort, effortSource, effortContext, extraBody, providerContext, requestIdentity, onProviderDiagnostics, effortConstraint = null, onEffortDecision = null, signal, beforeRequestDispatch, onRequestStart, maxRequestBodyBytes, imageLimits }) {
    if (signal?.aborted) throw new LLMAbortError();

    const context = providerContext || createProviderContext({ protocol: 'anthropic', baseUrl: this.#baseUrl, staticApiKey: this.#apiKey, model });
    const replayed = [];
    const translatedMessages = this.#translateMessages(messages, context, requestIdentity, replayed);
    const body = {
      model,
      max_tokens: maxTokens,
      system,
      messages: translatedMessages,
    };

    // task-327c: mirror stream()'s thinking injection for side queries.
    const normEffort = normalizeEffort(effort);
    if ((thinkingV1Enabled() || effortSource === 'user') && normEffort) {
      applyAnthropicThinking(body, model, normEffort, effortContext);
    }
    if (extraBody) Object.assign(body, extraBody);
    body.model = model; // Do not let extraBody bypass origin/model ownership.
    body.messages = translatedMessages;
    body.system = system;
    normalizeEffortPayload(body, 'anthropic');
    const effortDecision = effortConstraint
      ? enforceSubAgentEffortPayload(body, { model, protocol: 'anthropic', effortContext, effortConstraint })
      : captureEffortDecision({ body, model, protocol: 'anthropic', effortContext, requested: effort, source: effortSource || 'scenario' });
    // Effort caps may enable/rebuild thinking; default display on the final mode.
    applyThinkingDisplay(body, context, effortContext);
    onEffortDecision?.(effortDecision);
    validateSignedOutputBudget(body, replayed, contextOutputLimit);
    const caching = applyAnthropicCaching(body, context, onProviderDiagnostics);
    const requestBody = toWellFormedJson(caching.body);
    validateAnthropicRequestPrefixes(requestBody, replayed);
    if (imageLimits) validateAnthropicImages(requestBody, imageLimits);

    const url = `${this.#baseUrl}/v1/messages`;
    const headers = { ...this.#headers(), ...midConversationHeaders(requestBody) };
    const { response, errorBody, body: wireBody } = await this.#dispatch({ url, headers, requestBody, signal, maxRequestBodyBytes,
      withoutCache: caching.sent ? () => this.#uncachedBody(body, replayed, imageLimits) : undefined, context, onProviderDiagnostics, beforeRequestDispatch, onRequestStart });
    if (!response.ok) throw this.#classifyError(response.status, errorBody, response, imageLimits);

    const result = await response.json();
    for (const block of result.content || []) {
      if (block.type !== 'tool_use') continue;
      requireToolInputObject(block.input);
      if (truncatedToolResponse(result.stop_reason)) throw new LLMToolInputError(`Anthropic tool response was truncated at ${result.stop_reason}`);
    }
    const text = result.content
      ?.filter(b => b.type === 'text')
      .map(b => b.text)
      .join('') || '';

    return {
      text,
      providerState: createProviderState({ context, identity: requestIdentity, items: result.content, responseId: result.id, requestBody: wireBody }),
      stopReason: result.stop_reason || 'unknown',
      providerMetadata: { ...responseMetadata(result),
        contentBlocks: contentMetadata(result.content) },
      usage: {
        ...reasoningUsage(result.usage, 'anthropic'),
        inputTokens: result.usage?.input_tokens || 0,
        outputTokens: result.usage?.output_tokens || 0,
        cacheReadTokens: result.usage?.cache_read_input_tokens || 0,
        cacheWriteTokens: result.usage?.cache_creation_input_tokens || 0,
      },
    };
  }

}
