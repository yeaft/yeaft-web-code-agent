/**
 * openai-responses.js — OpenAI Responses API adapter (/v1/responses)
 *
 * Next-gen OpenAI API recommended for GPT-5+. Differences from Chat Completions:
 *   - Endpoint: /v1/responses instead of /v1/chat/completions
 *   - Input: `input[]` array of typed items (message / function_call / function_call_output)
 *     instead of `messages[]` with role/content
 *   - System prompt: prepended to `input[]` as `{ type:'message', role:'developer', content:[{ type:'input_text', text }] }`
 *     (matching Codex and OpenAI Model Spec so `/responses` backends include system instructions in prefix KV cache)
 *   - Content parts: `input_text` / `input_image` (image_url string) / `output_text`
 *   - Tool definitions: flat `{type:"function", name, description, strict, parameters}`
 *     (no nested `function` object)
 *   - Tool call id: uses `call_id` (separate from the internal item `id`)
 *   - Stream: semantic SSE events
 *     - response.created
 *     - response.output_item.added
 *     - response.output_text.delta
 *     - response.function_call_arguments.delta / .done
 *     - response.completed  (contains final response.usage)
 *     - response.incomplete (e.g. max_output_tokens)
 *     - response.failed
 *   - Usage: only in terminal completed/incomplete events
 *
 * Id contract (agreed with PM):
 *   - Responses `function_call.call_id` ← → internal UnifiedToolCall.id (direct passthrough)
 *   - tool_result.toolCallId ← → function_call_output.call_id (direct passthrough)
 */

import { isDeepStrictEqual } from 'node:util';
import { normalizeEffortPayload, enforceSubAgentEffortPayload, captureEffortDecision } from '../effort.js';
import {
  LLMAdapter,
  LLMRateLimitError,
  LLMAuthError,
  classifyAuthError,
  classifyInvalidRequestError,
  classifyPolicyError,
  LLMContextError,
  LLMServerError, classifyUpstreamHeadersTimeout, classifyUpstreamStreamError,
  LLMToolInputError,
  LLMAbortError,
  classifyFetchError,
  retryAfterFromResponse,
  readStreamChunkWithIdleTimeout,
  resolveStreamIdleTimeoutMs,
  redactRawRequest,
  safeHeaders,
  SseLineBuffer,
  createBoundedTextAccumulator,
  toWellFormedJson,
  contentFilterStopDetails,
} from './adapter.js';
import {
  normalizeOpenAIReasoningEffort,
  getModelEffortOptions,
  getThinkingCapability,
  mapEffortToOpenAIReasoning,
} from '../models.js';

import { createProviderContext, createProviderState, replayProviderState, providerStateBytes, applyResponsesContinuity, reasoningUsage, reportedUsageFields, hasUsageCounts } from './provider-state.js';
import { responsesSocketUrl } from './responses-endpoint.js';
import { ResponsesWebSocket } from './responses-websocket.js';
import { fetchWithPromptCacheFallback } from './prompt-cache.js';
import { imageMimeFromBase64 } from '../image-dimensions.js';
import { requestImagePolicy } from './request-image-policy.js';

import { decodeResponsesInput, encodeResponsesInput, projectResponsesTools, responsesArgumentProjection } from './responses-tool-schema.js';

const DEFAULT_BASE_URL = 'https://api.openai.com/v1';

const RATE_LIMIT_CODES = new Set(['rate_limit_exceeded', 'rate_limit_error', 'slow_down']);
const TRANSIENT_FAILURE_CODES = new Set([
  'server_error', 'internal_server_error', 'server_is_overloaded', 'overloaded_error',
  'policy_capacity_unavailable', 'service_unavailable', 'vector_store_timeout',
]);

/** Classify a failed Responses payload even when its HTTP status was 200. */
function classifyResponseFailure(event, response) {
  const providerError = event.response?.error || event.error;
  const explicitCode = typeof providerError?.code === 'string' && providerError.code.trim()
    ? providerError.code.trim()
    : null;
  const errorType = typeof providerError?.type === 'string' && providerError.type.trim()
    ? providerError.type.trim()
    : null;
  const code = explicitCode || errorType;
  const diagnosticCode = code || (typeof event.response?.status === 'string' && event.response.status) || event.type;
  const message = [providerError?.message, event.message].find(value => typeof value === 'string' && value.trim())
    || `${event.type}: ${diagnosticCode}`;
  const limited = RATE_LIMIT_CODES.has(code);
  const messageDelay = limited && message.match(/\btry again in\s+(\d+(?:\.\d+)?)\s*(ms|s|seconds?)\b/i);
  const retryAfterMs = [
    retryAfterFromResponse(providerError),
    retryAfterFromResponse(event),
    retryAfterFromResponse(response),
    messageDelay ? Math.round(Number(messageDelay[1]) * (messageDelay[2].toLowerCase() === 'ms' ? 1 : 1000)) : null,
  ].find(delay => Number.isFinite(delay) && delay > 0) ?? null;
  let error;
  // An explicit code takes precedence over a broad type such as rate_limit_error
  // (e.g. insufficient_quota). A delay hint alone never makes a rejection retryable.
  if (code === 'context_length_exceeded') {
    // Same meaning as the HTTP rejection: recover with a smaller request.
    error = new LLMContextError(message);
  } else {
    const upstreamError = classifyUpstreamStreamError({
      code: explicitCode,
      type: errorType,
      message,
      retryAfterMs,
    });
    if (upstreamError) {
      error = upstreamError;
    } else if (limited || TRANSIENT_FAILURE_CODES.has(code)) {
      // Status 0 denotes a semantic failure, not an HTTP 429/5xx.
      error = limited ? new LLMRateLimitError(message, 0, retryAfterMs) : new LLMServerError(message, 0, retryAfterMs);
    } else {
      error = new Error(message);
    }
  }
  error.code = diagnosticCode;
  return error;
}

/**
 * Feature-flag accessor mirroring anthropic.js. YEAFT_THINKING_V1 is OFF by
 * default; set env to '1' to enable thinking-mode field translation. Read
 * lazily so tests can flip the flag between calls.
 */
function thinkingV1Enabled() {
  return process.env.YEAFT_THINKING_V1 === '1';
}

/**
 * Translate a normalised effort into the OpenAI Responses `reasoning.effort`
 * field. API and explicit capability filtering happens at the call site.
 */
function effortForResponses(effort) {
  return mapEffortToOpenAIReasoning(effort);
}

// Never turn malformed/missing wire arguments into an executable empty object.
function parseToolInput(argumentsJson, codec) {
  let input;
  try {
    if (typeof argumentsJson !== 'string') throw new Error();
    input = JSON.parse(argumentsJson);
  } catch {
    throw new LLMToolInputError('OpenAI returned invalid or incomplete tool input');
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new LLMToolInputError('OpenAI returned non-object tool input');
  }
  return decodeResponsesInput(input, codec, argumentsJson);
}

// Match the bounded UnifiedToolCall identity accepted by the provider collector.
// The Responses item.id is not a call_id and must never substitute for one.
function validateToolCallId(id) {
  if (typeof id !== 'string' || !id.trim() || id.length > 256) {
    throw new LLMToolInputError('OpenAI returned invalid tool call identity');
  }
  return id;
}

/** Responses reports a provider content filter as an incomplete response. */
function isContentFilterStop(response, eventType) {
  return (eventType === 'response.incomplete' || response?.status === 'incomplete')
    && response?.incomplete_details?.reason === 'content_filter';
}

/**
 * A filtered response either ran its strictly complete batch (`ran`) or withholds
 * every exposed call; withheld calls report declared names only, never arguments.
 */
function contentFilterStop(items, wireTools, { ran = false } = {}) {
  return { type: 'stop', stopReason: ran ? 'tool_use' : 'refusal', stopDetails: contentFilterStopDetails({ reason: 'content_filter',
    calledNames: ran ? [] : items.filter(item => item?.type === 'function_call').map(item => item.name),
    declaredNames: (Array.isArray(wireTools) ? wireTools : []).map(tool => tool?.name) }) };
}

/**
 * @param {boolean} incomplete The response itself was truncated.
 * @param {{ ignoreItemStatus?: boolean }} [options] A content filter marks items incomplete (llm-proxy marks
 *   every item) without proving truncation; strict argument parsing then decides completeness.
 */
function projectToolCalls(items, incomplete, codecs, { ignoreItemStatus = false } = {}) {
  const calls = [];
  const ids = new Set();
  for (const item of items) {
    if (item?.type !== 'function_call') continue;
    const id = validateToolCallId(item.call_id);
    if (ids.has(id)) throw new LLMToolInputError('OpenAI returned duplicate tool call identity');
    ids.add(id);
    if (incomplete || (!ignoreItemStatus && item.status === 'incomplete')) throw new LLMToolInputError('OpenAI tool response was truncated');
    calls.push({ type: 'tool_call', id, name: item.name || '', input: parseToolInput(item.arguments, codecs.get(item.name)) });
  }
  return calls;
}

export class OpenAIResponsesAdapter extends LLMAdapter {
  #apiKey;
  #baseUrl;
  #streamIdlePolicy;
  #socketUrl;
  #transport;

  /**
   * @param {{ apiKey: string, baseUrl?: string, streamIdleTimeoutMs?: number, highEffortStreamIdleTimeoutMs?: number }} config
   */
  constructor({ apiKey, baseUrl = DEFAULT_BASE_URL, streamIdleTimeoutMs = 0, highEffortStreamIdleTimeoutMs }) {
    super({ apiKey, baseUrl, streamIdleTimeoutMs, highEffortStreamIdleTimeoutMs });
    this.#apiKey = apiKey;
    this.#baseUrl = (baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.#socketUrl = responsesSocketUrl(this.#baseUrl);
    if (this.#socketUrl) this.#transport = new ResponsesWebSocket();
    this.#streamIdlePolicy = { streamIdleTimeoutMs, highEffortStreamIdleTimeoutMs };
  }

  /** Expose baseUrl for testing. */
  get baseUrl() { return this.#baseUrl; }

  getRequestImagePolicy() { return requestImagePolicy('openai-responses'); }

  // ─── Request translation ────────────────────────────────

  /**
   * Translate unified tool defs → Responses API tool format (flat).
   * @param {import('./adapter.js').UnifiedToolDef[]} tools
   */
  #translateTools(tools) {
    if (!tools || tools.length === 0) return undefined;
    return tools.map(t => ({
      type: 'function',
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }));
  }

  /**
   * Translate a user message's content into Responses API content parts.
   * Accepts either a string or an array of parts (text / image).
   */
  #translateUserContent(content) {
    if (typeof content === 'string') {
      return [{ type: 'input_text', text: content }];
    }
    if (Array.isArray(content)) {
      return content.map(part => {
        if (!part || typeof part !== 'object') {
          return { type: 'input_text', text: String(part ?? '') };
        }
        if (part.type === 'text') {
          return { type: 'input_text', text: part.text || '' };
        }
        if (part.type === 'image') {
          // part.source may be { url } or { data, media_type } (base64).
          // We accept the legacy `mediaType` (camelCase) for backward
          // compatibility with any caller still on the pre-fix shape;
          // the canonical wire form is now `media_type` per Anthropic.
          const src = part.source || {};
          let imageUrl;
          if (src.url) {
            imageUrl = src.url;
          } else if (src.data) {
            // The bytes decide: extensions and upload types can be wrong.
            const mt = imageMimeFromBase64(src.data) || src.media_type || src.mediaType || 'image/png';
            imageUrl = `data:${mt};base64,${src.data}`;
          } else {
            imageUrl = '';
          }
          return { type: 'input_image', image_url: imageUrl, ...(part.detail ? { detail: part.detail } : {}) };
        }
        if (part.type === 'document') {
          const src = part.source || {};
          const mediaType = src.media_type || src.mediaType;
          if (src.type === 'base64' && mediaType === 'application/pdf' && src.data) {
            return {
              type: 'input_file',
              filename: part.title || 'attachment.pdf',
              file_data: `data:application/pdf;base64,${src.data}`,
            };
          }
        }
        // Passthrough for already-shaped parts
        if (part.type === 'input_text' || part.type === 'input_image' || part.type === 'input_file') return part;
        return { type: 'input_text', text: String(part.text || '') };
      });
    }
    return [{ type: 'input_text', text: String(content ?? '') }];
  }

  /**
   * Translate UnifiedMessage[] → Responses API `input[]` array.
   *
   * Message → { type:'message', role, content: parts[] }
   * Assistant tool_calls → separate { type:'function_call', call_id, name, arguments } items
   * Tool message → { type:'function_call_output', call_id, output }
   */
  #translateInput(messages, context, identity, codecs, system = '') {
    const input = [];
    if (typeof system === 'string' && system.length > 0) {
      input.push({
        type: 'message',
        role: 'developer',
        content: [{ type: 'input_text', text: system }],
      });
    }
    for (const msg of messages) {
      if (msg.role === 'system') {
        // System is passed via the top-level `system` param as a leading developer message; skip here.
        continue;
      }
      if (msg.role === 'user') {
        input.push({
          type: 'message',
          role: 'user',
          content: this.#translateUserContent(msg.content),
        });
      } else if (msg.role === 'assistant') {
        const native = replayProviderState(msg, context, identity);
        if (native) { input.push(...native); continue; }
        // Emit a message item if there is text content
        if (msg.content && typeof msg.content === 'string' && msg.content.trim()) {
          input.push({
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: msg.content }],
          });
        }
        if (msg.toolCalls && msg.toolCalls.length > 0) {
          for (const tc of msg.toolCalls) {
            input.push({
              type: 'function_call',
              call_id: tc.id,
              name: tc.name,
              arguments: JSON.stringify(encodeResponsesInput(toWellFormedJson(tc.input ?? {}), codecs.get(tc.name))),
            });
          }
        }
      } else if (msg.role === 'tool') {
        input.push({
          type: 'function_call_output',
          call_id: msg.toolCallId,
          output: Array.isArray(msg.content) && msg.content.length > 0
              && msg.content.every(part => part && ['text', 'image', 'document'].includes(part.type))
            ? this.#translateUserContent(msg.content)
            : (typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content)),
        });
      }
    }
    return input;
  }

  async #dispatch({ url, headers, requestBody, signal, getHeadersTimeoutMs, onResponseHeaders, cacheKeySent, autoParallelToolCallsSent, autoReasoningIncludeSent, buildFallbackInput, context, onProviderDiagnostics, beforeRequestDispatch, onRequestStart, maxRequestBodyBytes, exposure, identity }) {
    if (this.#transport) {
      return this.#transport.dispatch({ url: this.#socketUrl, apiKey: this.#apiKey, body: requestBody, context, identity,
        signal, beforeRequestDispatch, onRequestStart, getHeadersTimeoutMs, onResponseHeaders, maxRequestBodyBytes, exposure });
    }
    let promptCachingStatus = cacheKeySent ? 'sent-unverified' : 'not-sent';
    let nativeReasoningActive = Boolean(requestBody.include?.includes('reasoning.encrypted_content'));
    let includeFallbackTriggered = false;
    const result = await fetchWithPromptCacheFallback({ url, headers, body: requestBody, signal, getHeadersTimeoutMs, onResponseHeaders, providerLabel: 'OpenAI', field: 'prompt_cache_key',
      maxRequestBodyBytes,
      withoutCache: cacheKeySent ? ({ prompt_cache_key, ...uncached }) => uncached : undefined,
      withoutParallelToolCalls: autoParallelToolCallsSent ? ({ parallel_tool_calls, ...withoutParallel }) => withoutParallel : undefined,
      withoutInclude: autoReasoningIncludeSent ? payload => {
        const next = { ...payload };
        if (Array.isArray(next.include)) {
          const remaining = next.include.filter(item => item !== 'reasoning.encrypted_content');
          if (remaining.length > 0) next.include = remaining;
          else delete next.include;
        }
        if (typeof buildFallbackInput === 'function') {
          next.input = toWellFormedJson(buildFallbackInput());
        }
        return next;
      } : undefined,
      beforeRequestDispatch, onRequestStart,
      onCacheFallback: () => {
        promptCachingStatus = 'rejected-fallback';
        onProviderDiagnostics?.({ ...context.diagnostics,
          nativeReasoningState: nativeReasoningActive, promptCaching: promptCachingStatus });
      },
      onIncludeFallback: () => {
        includeFallbackTriggered = true;
        nativeReasoningActive = false;
        onProviderDiagnostics?.({ ...context.diagnostics,
          nativeReasoningState: false, promptCaching: promptCachingStatus });
      },
    });
    const effectiveContext = includeFallbackTriggered
      ? { ...context, capabilities: { ...context.capabilities, nativeReasoningState: false } }
      : context;
    return { ...result, effectiveContext };
  }

  // ─── Error classification ───────────────────────────────

  #classifyError(status, body, response = null) {
    if (status === 401 || status === 403) {
      return classifyAuthError(status, body);
    }
    if (status === 429) {
      const retryAfter = retryAfterFromResponse(response);
      return new LLMRateLimitError(`Rate limit: ${body}`, status, retryAfter);
    }
    if (status === 529) {
      const retryAfter = retryAfterFromResponse(response);
      return new LLMRateLimitError(`Overloaded: ${body}`, status, retryAfter);
    }
    const policyError = classifyPolicyError(status, body);
    if (policyError) return policyError;
    if (body.includes('context_length_exceeded') || body.includes('maximum context length')) {
      return new LLMContextError(`Context too long: ${body}`);
    }
    const invalidRequest = classifyInvalidRequestError(status, body, {
      prefix: 'API error',
      fallbackMessage: `API error ${status}: ${body}`,
    });
    if (invalidRequest) return invalidRequest;
    if (status >= 500) {
      return classifyUpstreamHeadersTimeout(status, body) || new LLMServerError(`Server error: ${body}`, status);
    }
    const err = new Error(`API error ${status}: ${body}`);
    if (Number.isInteger(status) && status > 0) err.statusCode = status;
    return err;
  }

  // ─── Stop reason mapping ────────────────────────────────

  /**
   * Map a terminal response object to a unified stop reason.
   * @param {object} response — response.completed or response.incomplete payload
   * @param {boolean} sawToolCall
   */
  #mapStopReason(response, sawToolCall) {
    if (response?.status === 'incomplete') {
      const r = response.incomplete_details?.reason;
      if (r === 'max_output_tokens') return 'max_tokens';
      // A filtered answer is not a completion, even when its text looks whole.
      if (r === 'content_filter') return 'refusal';
      return 'end_turn';
    }
    if (sawToolCall) return 'tool_use';
    // Inspect the final output: if the last item is a function_call, it's tool_use
    const out = Array.isArray(response?.output) ? response.output : [];
    if (out.some(item => item?.type === 'function_call')) return 'tool_use';
    return 'end_turn';
  }

  // ─── Streaming ──────────────────────────────────────────

  /**
   * @param {{ model: string, system: string, messages: import('./adapter.js').UnifiedMessage[], tools?: import('./adapter.js').UnifiedToolDef[], maxTokens?: number, effort?: 'medium'|'xhigh'|'max'|'ultra', effortSource?: 'user'|'auto', effortContext?: object, extraBody?: object, signal?: AbortSignal, onRawExchange?: ({rawRequest, rawResponse}) => void, onRequestStart?: () => void }} params
   *
   * NOTE on `extraBody`: fields are merged before protocol normalization
   * and — because the verbatim debug feature is intentionally
   * non-truncating — will surface in the debug panel via `rawRequest.body`.
   * Do NOT put secrets in `extraBody`. Only `Authorization` / `x-api-key` /
   * `api-key` headers are auto-redacted (see `redactRawRequest` in
   * `adapter.js`); request-body fields are caller-controlled.
   */
  async *stream(params) {
    // Once an HTTP 2xx response exists, provider-hosted tools may already have
    // run. Any failure after that point (failed JSON, cut or malformed stream,
    // idle timeout) is flagged so the Engine never replays it. HTTP rejections
    // happen before generation and keep their ordinary retry.
    const exposure = { replayUnsafe: false, single: params.singleResponse === true,
      turn: this.#transport && !params.singleResponse ? params.responsesTurn : null };
    try {
      if (exposure.turn?.replId && params.requestIdentity && !params.requestIdentity.sessionId) {
        // Scope the WS projection only, never the Engine's transcript, tools or HTTP requests.
        params = { ...params, requestIdentity: { ...params.requestIdentity, sessionId: 'repl:' + exposure.turn.replId } };
      }
      yield* this.#streamResponse(params, exposure);
    } catch (error) {
      if (exposure.replayUnsafe && error && typeof error === 'object' && !(error instanceof LLMAbortError)) error.replayUnsafe = true;
      throw error;
    } finally {
      exposure.release?.();
    }
  }

  async *#streamResponse({ model, system, messages, tools, maxTokens = 16384, effort, effortSource, effortContext = {}, extraBody, providerContext, requestIdentity, onProviderDiagnostics, effortConstraint = null, onEffortDecision = null, signal, onRawExchange, rawExchangeMaxBytes = 512 * 1024, beforeRequestDispatch, onRequestStart, getHeadersTimeoutMs, onResponseHeaders, streamIdleTimeoutMs, minStreamIdleTimeoutMs, maxRequestBodyBytes }, exposure) {
    if (signal?.aborted) throw new LLMAbortError();

    const context = providerContext || createProviderContext({ protocol: 'openai-responses', baseUrl: this.#baseUrl, staticApiKey: this.#apiKey, model });
    const body = {
      model,
      stream: true,
      max_output_tokens: maxTokens,
    };
    const translatedTools = this.#translateTools(tools);
    if (translatedTools) body.tools = translatedTools;

    // The adapter's wire API owns effort, including for unknown model aliases.
    // Explicit capability overrides may disable or narrow the available tiers.
    const normEffort = normalizeOpenAIReasoningEffort(effort);
    if ((thinkingV1Enabled() || effortSource === 'user') && normEffort) {
      const cap = getThinkingCapability(model, { ...effortContext, protocol: 'openai-responses' });
      const supportedEfforts = getModelEffortOptions(model, { ...effortContext, protocol: 'openai-responses' });
      if (cap.supportsThinking && cap.thinkingProtocol === 'openai-reasoning' && supportedEfforts.includes(normEffort)) {
        const wireEffort = effortForResponses(normEffort);
        if (wireEffort) body.reasoning = { effort: wireEffort };
      }
    }

    if (extraBody) Object.assign(body, extraBody);
    const hasExplicitInstructions = Object.hasOwn(extraBody ?? {}, 'instructions');
    const developerSystem = hasExplicitInstructions ? '' : system;
    const { tools: wireTools, codecs } = projectResponsesTools(body.tools, { external: Object.hasOwn(extraBody ?? {}, 'tools') });
    if (wireTools !== undefined) body.tools = wireTools;
    const input = this.#translateInput(messages, context, requestIdentity, codecs, developerSystem);
    body.model = model; // Origin binding must describe the actual dispatched model.
    const hadExplicitParallelToolCalls = body.parallel_tool_calls !== undefined;
    const hadExplicitReasoningInclude = Array.isArray(body.include) && body.include.includes('reasoning.encrypted_content');
    // Only the transport and prompt cache use the stable Web conversation
    // lane. Native reasoning replay remains fenced to the execution thread.
    const socketIdentity = exposure.turn?.lane ? { ...requestIdentity, threadId: exposure.turn.lane } : requestIdentity;
    const cacheKeySent = applyResponsesContinuity(body, { context, identity: socketIdentity, input, onProviderDiagnostics });
    const autoParallelToolCallsSent = !hadExplicitParallelToolCalls && body.parallel_tool_calls === true;
    const autoReasoningIncludeSent = !hadExplicitReasoningInclude && Boolean(body.include?.includes('reasoning.encrypted_content'));
    normalizeEffortPayload(body, 'openai-responses');
    const effortDecision = effortConstraint
      ? enforceSubAgentEffortPayload(body, { model, protocol: 'openai-responses', effortContext, effortConstraint })
      : captureEffortDecision({ body, model, protocol: 'openai-responses', effortContext, requested: effort, source: effortSource || 'scenario' });
    onEffortDecision?.(effortDecision);
    const requestBody = toWellFormedJson(body);
    const idleMs = resolveStreamIdleTimeoutMs(this.#streamIdlePolicy, effortDecision.effective, streamIdleTimeoutMs, minStreamIdleTimeoutMs);
    // Provider-hosted tools (web search, code interpreter, remote MCP) may have
    // run during a response that then fails; the Engine never replays those.
    const replayUnsafe = Boolean(this.#transport) || Array.isArray(body.tools) && body.tools.some(tool => tool?.type !== 'function');
    const unusable = event => (replayUnsafe ? { ...event, replayUnsafe: true } : event);

    const url = `${this.#baseUrl}/responses`;
    const headers = {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${this.#apiKey}`,
    };

    const buildFallbackInput = () => this.#translateInput(
      messages,
      { ...context, capabilities: { ...context.capabilities, nativeReasoningState: false } },
      requestIdentity,
      codecs,
      developerSystem,
    );
    const { response, errorBody, body: wireBody, effectiveContext } = await this.#dispatch({ url, headers, requestBody, signal, exposure, identity: socketIdentity, getHeadersTimeoutMs, onResponseHeaders, maxRequestBodyBytes,
      cacheKeySent, autoParallelToolCallsSent, autoReasoningIncludeSent, buildFallbackInput, context, onProviderDiagnostics, beforeRequestDispatch,
      onRequestStart: headersTimeoutMs => onRequestStart?.({ effort: effortDecision.effective, streamIdleTimeoutMs: idleMs, headersTimeoutMs,
        replayUnsafe: replayUnsafe || Boolean(body.background || body.conversation || body.previous_response_id),
      }) });
    const rawRequest = redactRawRequest({ url: this.#socketUrl || url, method: this.#transport ? 'WS' : 'POST', headers, body: wireBody });

    if (!response.ok) {
      // Capture error response too, then throw. Parity with anthropic.js.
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
      throw this.#classifyError(response.status, errorBody, response);
    }
    exposure.replayUnsafe = replayUnsafe;

    if (response.headers?.get('content-type')?.includes('application/json')) {
      const result = await response.json();
      const items = Array.isArray(result.output) ? result.output : [];
      if (result.status === 'failed') throw new LLMServerError('OpenAI JSON response failed', 0);
      const filtered = isContentFilterStop(result);
      let calls = [];
      if (filtered) {
        // Run a filtered batch only when every call parses strictly; otherwise withhold all of it.
        try { calls = projectToolCalls(items, false, codecs, { ignoreItemStatus: true }); } catch (error) {
          if (!(error instanceof LLMToolInputError)) throw error;
        }
      } else try {
        calls = projectToolCalls(items, result.status === 'incomplete', codecs);
      } catch (error) {
        if (!(error instanceof LLMToolInputError)) throw error;
        const usage = result.usage || {};
        yield { type: 'usage', reportedTokenFields: reportedUsageFields(result.usage, 'openai-responses'), usageIncomplete: !hasUsageCounts(result.usage),
          inputTokens: usage.input_tokens || 0, outputTokens: usage.output_tokens || 0,
          cacheReadTokens: usage.input_tokens_details?.cached_tokens || 0, cacheWriteTokens: 0,
          cacheTokensAreIncludedInInput: true, ...reasoningUsage(usage, 'openai-responses') };
        yield unusable({ type: 'error', error, retryable: false });
        return;
      }
      for (const item of items) {
        if (item?.type === 'message') {
          for (const part of item.content || []) if (part.type === 'output_text') yield { type: 'text_delta', text: part.text };
        }
      }
      for (const call of calls) yield call;
      // Filtered items (possibly marked incomplete) are never native replay state; run calls replay from history.
      if (!filtered && ['completed', 'incomplete'].includes(result.status)) {
        const state = createProviderState({ context: effectiveContext, identity: requestIdentity, items, responseId: result.id, responsesArguments: responsesArgumentProjection(items, codecs) });
        if (state) yield { type: 'provider_state', providerState: state, providerStateBytes: providerStateBytes(state) };
      }
      const usage = result.usage || {};
      yield { type: 'usage', reportedTokenFields: reportedUsageFields(result.usage, 'openai-responses'), usageIncomplete: !hasUsageCounts(result.usage), inputTokens: usage.input_tokens || 0, outputTokens: usage.output_tokens || 0,
        cacheReadTokens: usage.input_tokens_details?.cached_tokens || 0, cacheWriteTokens: 0,
        cacheTokensAreIncludedInInput: true,
              ...reasoningUsage(usage, 'openai-responses') };
      if (result.status === 'failed') throw new LLMServerError('OpenAI JSON response failed', 0);
      yield filtered ? (calls.length > 0 ? contentFilterStop(items, body.tools, { ran: true }) : unusable(contentFilterStop(items, body.tools)))
        : unusable({ type: 'stop', stopReason: this.#mapStopReason(result, false) });
      return;
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    // Incremental O(n) line splitter (see SseLineBuffer): the old
    // `buffer += chunk; buffer.split('\n')` pattern went quadratic on a
    // multi-MiB un-terminated line and froze the event loop long enough to
    // starve the WS heartbeat. The buffer also caps a single newline-less
    // line and throws a retryable error on a malformed stream.
    const sseLines = new SseLineBuffer();

    /** Accumulate tool call arguments by output_index.
     *  Value: { callId, name, arguments } */
    const toolCallAccum = new Map();
    // Hold calls by raw output slot, never by call_id: sibling IDs must be
    // validated before any merge can overwrite or skip an executable call.
    const completedToolCalls = new Map();
    const completeToolSlot = (index, call) => {
      if (completedToolCalls.has(index) && !isDeepStrictEqual(completedToolCalls.get(index), call)) {
        throw new LLMToolInputError('OpenAI returned inconsistent tool call arguments');
      }
      completedToolCalls.set(index, call);
    };
    const toolSlotIds = new Map();
    const toolIdSlots = new Map();
    const registerToolSlot = (index, id) => {
      validateToolCallId(id);
      if (!Number.isSafeInteger(index) || index < 0
        || (toolSlotIds.has(index) && toolSlotIds.get(index) !== id)
        || (toolIdSlots.has(id) && toolIdSlots.get(id) !== index)) {
        throw new LLMToolInputError('OpenAI returned inconsistent tool call identity');
      }
      toolSlotIds.set(index, id);
      toolIdSlots.set(id, index);
    };
    let toolInputError = null;
    // Set for every tool error except an item merely marked incomplete, which a
    // content filter verdict can still leave strictly complete.
    let toolStructureError = false;
    let malformedStream = false;
    let sawToolCall = false;
    const completedItems = new Map();
    const hasToolItems = () => toolCallAccum.size > 0 || completedToolCalls.size > 0
      || [...completedItems.values()].some(item => item?.type === 'function_call');
    let emittedText = false;

    // Keep raw SSE chunks only until the engine receives the bounded exchange
    // callback. The engine owns the configured byte budget; the adapter avoids
    // quadratic string concatenation by storing chunks separately.
    const rawSseBody = createBoundedTextAccumulator(rawExchangeMaxBytes);
    const responseHeaders = safeHeaders(response);
    const responseStatus = response.status;
    let sawTerminalEvent = false;

    try {
      while (!sawTerminalEvent) {
        const { done, value } = await readStreamChunkWithIdleTimeout(reader, {
          signal,
          idleMs: this.#transport && !idleMs ? 900000 : idleMs,
          providerLabel: 'OpenAI',
        });
        if (done) break;
        const chunkText = decoder.decode(value, { stream: true });
        rawSseBody.push(chunkText);

        // SSE events are separated by blank lines; SseLineBuffer yields each
        // completed line (newline stripped) in O(n) total.
        const lines = sseLines.push(chunkText);

        for (const rawLine of lines) {
          const line = rawLine.trimEnd();
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (!data) continue;
          if (data === '[DONE]') continue;

          if (signal?.aborted) throw new LLMAbortError();
          if (sawTerminalEvent) continue;
          let event;
          try {
            event = JSON.parse(data);
          } catch {
            // Drain to the native boundary for usage, but never publish tools
            // after losing a possible argument delta. Text-only failures retain
            // the ordinary provider-error contract.
            malformedStream = true;
            continue;
          }

          const type = event?.type;

          if (type === 'response.output_item.done') {
            const item = event.item;
            const idx = event.output_index;
            if (item?.type === 'function_call') {
              try {
                registerToolSlot(idx, item.call_id);
                const [call] = projectToolCalls([item], false, codecs, { ignoreItemStatus: true });
                completeToolSlot(idx, call);
                toolCallAccum.delete(idx);
                // Decided at the terminal event: rejected unless a content filter ended the response.
                if (item.status === 'incomplete') toolInputError = new LLMToolInputError('OpenAI tool response was truncated');
              } catch (error) {
                toolInputError = error;
                toolStructureError = true;
              }
            }
            if (Number.isSafeInteger(idx) && idx >= 0 && item) completedItems.set(idx, item);
          } else if (type === 'response.output_item.added') {
            const item = event.item;
            const idx = event.output_index;
            if (item?.type === 'function_call') {
              try {
                registerToolSlot(idx, item.call_id);
                toolCallAccum.set(idx, {
                  callId: item.call_id,
                  name: item.name || '',
                  arguments: '',
                });
              } catch (error) {
                toolInputError = error;
                toolStructureError = true;
              }
            }
          } else if (type === 'response.output_text.delta') {
            if (typeof event.delta === 'string' && event.delta.length > 0) {
              emittedText = true;
              yield { type: 'text_delta', text: event.delta };
            }
          } else if (type === 'response.function_call_arguments.delta') {
            const idx = event.output_index;
            const accum = toolCallAccum.get(idx);
            if (!accum || typeof event.delta !== 'string') {
              toolInputError = new LLMToolInputError('OpenAI returned invalid or incomplete tool input');
              toolStructureError = true;
            } else if (event.delta.length > 0) {
              accum.arguments += event.delta;
              yield { type: 'provider_activity' };
            }
          } else if (type === 'response.reasoning_text.delta' || type === 'response.reasoning_summary_text.delta') {
            // Reasoning remains hidden; only report actual incremental content.
            if (typeof event.delta === 'string' && event.delta.length > 0) {
              yield { type: 'provider_activity' };
            }
          } else if (type === 'response.function_call_arguments.done') {
            const idx = event.output_index;
            const accum = toolCallAccum.get(idx);
            // Validate even an untracked done slot: a valid terminal projection
            // must not hide a malformed sibling whose added event was omitted.
            const argsStr = event.arguments === undefined ? accum?.arguments : event.arguments;
            try {
              const input = parseToolInput(argsStr, codecs.get(accum?.name));
              registerToolSlot(idx, accum?.callId);
              completeToolSlot(idx, { type: 'tool_call', id: accum.callId, name: accum.name, input });
            } catch (error) {
              // Drain through final usage before rejecting every sibling.
              toolInputError = error;
              toolStructureError = true;
            }
            toolCallAccum.delete(idx);
          } else if (type === 'response.completed' || type === 'response.incomplete') {
            sawTerminalEvent = true;
            const respObj = event.response || {};
            const filtered = isContentFilterStop(respObj, type);

            // Fallback: flush any function_call items in the final output that we
            // didn't see a .done event for (defensive against partial streams).
            const outputSlots = Array.isArray(respObj.output)
              ? [...respObj.output.entries()] : [...completedItems].sort(([a], [b]) => a - b);
            const outputArr = outputSlots.map(([, item]) => item);
            if (!emittedText) {
              for (const item of outputArr) if (item?.type === 'message') {
                for (const part of item.content || []) if (part?.type === 'output_text') yield { type: 'text_delta', text: part.text };
              }
            }
            // The filter verdict outranks partial or malformed tool output below.
            if (!filtered) try {
              // Validate all completed slots, even if a gateway omits a sibling
              // from its final output projection.
              projectToolCalls([...completedItems.values()], false, codecs);
              const calls = projectToolCalls(outputArr, type === 'response.incomplete' || respObj.status === 'incomplete', codecs);
              // Register every raw terminal slot before merging. A repeated
              // representation of the same slot is allowed; sibling reuse and
              // identity changes are not. Keep fallback output_index values.
              const toolSlots = outputSlots.filter(([, item]) => item?.type === 'function_call');
              for (const [idx, item] of toolSlots) registerToolSlot(idx, item.call_id);
              for (let i = 0; i < calls.length; i++) {
                const [idx] = toolSlots[i];
                completeToolSlot(idx, calls[i]);
                // Terminal output can finish this slot missing arguments.done.
                toolCallAccum.delete(idx);
              }
              if (toolCallAccum.size > 0) throw new LLMToolInputError('OpenAI stream ended with incomplete tool arguments');
              if ((type === 'response.incomplete' || respObj.status === 'incomplete') && completedToolCalls.size > 0) {
                throw new LLMToolInputError('OpenAI tool response was truncated');
              }
            } catch (error) {
              if (!(error instanceof LLMToolInputError)) throw error;
              toolInputError = error;
            }

            // Usage
            const usage = respObj.usage || {};
            yield {
              type: 'usage',
              reportedTokenFields: reportedUsageFields(respObj.usage, 'openai-responses'),
              usageIncomplete: !hasUsageCounts(respObj.usage),
              inputTokens: usage.input_tokens || 0,
              outputTokens: usage.output_tokens || 0,
              cacheReadTokens: usage.input_tokens_details?.cached_tokens || 0,
              cacheWriteTokens: 0,
              cacheTokensAreIncludedInInput: true,
              ...reasoningUsage(usage, 'openai-responses'),
            };

            if (filtered) {
              // A filter verdict judges generated content, not whether a delivered call may run.
              // Run the batch only when every exposed call is strictly complete: no lost delta,
              // no structural error, no arguments in flight and a consistent terminal projection.
              // A bare terminal projection with no streamed call is deliberately not taken as proof.
              let runnable = !malformedStream && !toolStructureError && toolCallAccum.size === 0 && completedToolCalls.size > 0;
              if (runnable) try {
                const toolSlots = outputSlots.filter(([, item]) => item?.type === 'function_call');
                const calls = projectToolCalls(outputArr, false, codecs, { ignoreItemStatus: true });
                for (const [idx, item] of toolSlots) registerToolSlot(idx, item.call_id);
                calls.forEach((call, i) => completeToolSlot(toolSlots[i][0], call));
              } catch (error) {
                if (!(error instanceof LLMToolInputError)) throw error;
                runnable = false;
              }
              if (runnable) {
                // Filtered items are never native replay state; run calls replay from history.
                for (const [, call] of [...completedToolCalls].sort(([a], [b]) => a - b)) {
                  sawToolCall = true;
                  yield call;
                }
                yield contentFilterStop([], body.tools, { ran: true });
                return;
              }
              // Count each exposed call once. Stream slots use output_index while the
              // terminal projection may omit siblings, so merge by call_id, not position.
              const withheld = new Map();
              const add = (key, name) => { if (!withheld.has(key)) withheld.set(key, { type: 'function_call', name }); };
              for (const [idx, item] of completedItems) if (item?.type === 'function_call') add(item.call_id ?? `slot:${idx}`, item.name);
              for (const [idx, call] of completedToolCalls) add(call?.id ?? `slot:${idx}`, call?.name);
              for (const [idx, accum] of toolCallAccum) add(accum?.callId ?? `slot:${idx}`, accum?.name);
              outputArr.forEach((item, position) => { if (item?.type === 'function_call') add(item.call_id ?? `output:${position}`, item.name); });
              yield unusable(contentFilterStop([...withheld.values()], body.tools));
              return;
            }
            if (malformedStream) {
              if (toolInputError || hasToolItems()) {
                toolInputError = new LLMToolInputError('OpenAI returned a malformed tool stream');
              } else throw new LLMServerError('OpenAI returned a malformed stream event', 0);
            }
            if (toolInputError) {
              yield unusable({ type: 'error', error: toolInputError, retryable: false });
              return;
            }
            const state = outputArr.filter(item => item?.type === 'function_call').length === completedToolCalls.size
              ? createProviderState({ context: effectiveContext, identity: requestIdentity, items: outputArr, responseId: respObj.id,
                responsesArguments: responsesArgumentProjection(outputArr, codecs) }) : null;
            // Completion events may arrive out of order; dispatch in model output order.
            for (const [, call] of [...completedToolCalls].sort(([a], [b]) => a - b)) {
              sawToolCall = true;
              yield call;
            }
            if (state) yield { type: 'provider_state', providerState: state, providerStateBytes: providerStateBytes(state) };
            if (state && (sawToolCall || exposure.turn) && !malformedStream && type === 'response.completed' && Array.isArray(respObj.output)) {
              exposure.commit?.(respObj.id, outputArr, !sawToolCall);
            }
            yield unusable({ type: 'stop', stopReason: this.#mapStopReason(respObj, sawToolCall) });
          } else if (type === 'response.failed' || type === 'response.error') {
            sawTerminalEvent = true;
            // `response.error` is a compatibility alias for older proxies.
            let rejected = toolInputError || (malformedStream && hasToolItems()
              ? new LLMToolInputError('OpenAI returned a malformed tool stream') : null);
            // Failed responses may omit item.done and carry completed calls only
            // in the terminal projection. Validate those calls for retry gating,
            // but never publish them or parse still-in-flight arguments.
            const output = event.response?.output;
            if (!rejected && Array.isArray(output)) try {
              for (const [idx, item] of output.entries()) {
                if (item?.type !== 'function_call' || item.status !== 'completed') continue;
                if (malformedStream) throw new LLMToolInputError('OpenAI returned a malformed tool stream');
                const [call] = projectToolCalls([item], false, codecs);
                registerToolSlot(idx, call.id);
                completeToolSlot(idx, call);
              }
            } catch (error) {
              if (!(error instanceof LLMToolInputError)) throw error;
              rejected = error;
            }
            const error = rejected || classifyResponseFailure(event, response);
            // Local calls are still buffered. Provider-hosted tools may have
            // already run, so don't automatically replay requests using them.
            const retryable = !rejected && !replayUnsafe
              && (error instanceof LLMRateLimitError || error instanceof LLMServerError);
            yield unusable({ type: 'error', error, retryable });
            return;
          }
          // Other semantic events (output_item.done, content_part.added, etc.) are ignored.
        }
      }
      if (toolInputError) throw toolInputError;
      if (malformedStream && !sawTerminalEvent && !hasToolItems()) {
        throw new LLMServerError('OpenAI returned a malformed stream event', 0);
      }
      if (!sawTerminalEvent) {
        if (hasToolItems()) {
          // Calls remain buffered until terminal validation, so clean EOF here
          // is a transport failure, not proof of invalid tool input. Let the
          // engine apply its bounded retry/continuation policy; known malformed
          // batches above (and in catch) still fail closed without replay.
          throw new LLMServerError('OpenAI tool stream ended before terminal event', 0);
        }
        throw new LLMServerError('OpenAI stream ended before terminal event', 0);
      }
    } catch (err) {
      // A transport failure while draining an already rejected batch must not
      // turn argument correction into an automatic request replay.
      if (err instanceof LLMToolInputError) yield unusable({ type: 'error', error: err, retryable: false });
      else if (!signal?.aborted && (toolInputError || (malformedStream && hasToolItems()))) {
        yield unusable({ type: 'error', error: toolInputError || new LLMToolInputError('OpenAI returned a malformed tool stream'), retryable: false });
      } else throw classifyFetchError(err, { providerLabel: 'OpenAI', signal });
    } finally {
      try { Promise.resolve(reader.cancel()).catch(() => {}); } catch { /* best-effort */ }
      try { reader.releaseLock(); } catch { /* noop */ }
      // Emit raw exchange after stream completes (or errors). Body is the
      // verbatim SSE — never truncated. Parity with anthropic.js.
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

  // ─── Non-streaming call() ───────────────────────────────

  /**
   * Side-query (dream / recall / light) entry point. Does
   * NOT accept `onRawExchange` — these calls intentionally don't surface
   * in the user-facing debug panel. If a future product change wants to
   * expose them, mirror the stream() instrumentation. Parity with
   * anthropic.js's `call()`.
   */
  async call(params) {
    if (!this.#transport) return this.#callHttp(params);
    // WS is always a stream, including side queries. Do not borrow the main query's continuation.
    const result = { text: '', providerState: null };
    for await (const event of this.stream({ ...params, maxTokens: params.maxTokens ?? 4096, singleResponse: true,
      onRequestStart: policy => params.onRequestStart?.(policy.headersTimeoutMs) })) {
      if (event.type === 'error') throw event.error;
      if (event.type === 'text_delta') result.text += event.text;
      if (event.type === 'provider_state') result.providerState = event.providerState;
      if (event.type === 'stop') result.stopReason = event.stopReason;
      if (event.type === 'usage') {
        const { type, reportedTokenFields, usageIncomplete, ...usage } = event;
        result.usage = usage;
      }
    }
    return result;
  }

  async #callHttp({ model, system, messages, tools, maxTokens = 4096, effort, effortSource, effortContext = {}, extraBody, providerContext, requestIdentity, onProviderDiagnostics, effortConstraint = null, onEffortDecision = null, signal, beforeRequestDispatch, onRequestStart, maxRequestBodyBytes }) {
    if (signal?.aborted) throw new LLMAbortError();

    const context = providerContext || createProviderContext({ protocol: 'openai-responses', baseUrl: this.#baseUrl, staticApiKey: this.#apiKey, model });
    const body = {
      model,
      max_output_tokens: maxTokens,
    };
    const translatedTools = this.#translateTools(tools);
    if (translatedTools) body.tools = translatedTools;

    // Mirror stream()'s thinking injection for non-streaming side queries.
    const normEffort = normalizeOpenAIReasoningEffort(effort);
    if ((thinkingV1Enabled() || effortSource === 'user') && normEffort) {
      const cap = getThinkingCapability(model, { ...effortContext, protocol: 'openai-responses' });
      const supportedEfforts = getModelEffortOptions(model, { ...effortContext, protocol: 'openai-responses' });
      if (cap.supportsThinking && cap.thinkingProtocol === 'openai-reasoning' && supportedEfforts.includes(normEffort)) {
        const wireEffort = effortForResponses(normEffort);
        if (wireEffort) body.reasoning = { effort: wireEffort };
      }
    }

    if (extraBody) Object.assign(body, extraBody);
    const hasExplicitInstructions = Object.hasOwn(extraBody ?? {}, 'instructions');
    const developerSystem = hasExplicitInstructions ? '' : system;
    const { tools: wireTools, codecs } = projectResponsesTools(body.tools, { external: Object.hasOwn(extraBody ?? {}, 'tools') });
    if (wireTools !== undefined) body.tools = wireTools;
    const input = this.#translateInput(messages, context, requestIdentity, codecs, developerSystem);
    body.model = model; // Origin binding must describe the actual dispatched model.
    const hadExplicitParallelToolCalls = body.parallel_tool_calls !== undefined;
    const hadExplicitReasoningInclude = Array.isArray(body.include) && body.include.includes('reasoning.encrypted_content');
    const cacheKeySent = applyResponsesContinuity(body, { context, identity: requestIdentity, input, onProviderDiagnostics });
    const autoParallelToolCallsSent = !hadExplicitParallelToolCalls && body.parallel_tool_calls === true;
    const autoReasoningIncludeSent = !hadExplicitReasoningInclude && Boolean(body.include?.includes('reasoning.encrypted_content'));
    normalizeEffortPayload(body, 'openai-responses');
    const effortDecision = effortConstraint
      ? enforceSubAgentEffortPayload(body, { model, protocol: 'openai-responses', effortContext, effortConstraint })
      : captureEffortDecision({ body, model, protocol: 'openai-responses', effortContext, requested: effort, source: effortSource || 'scenario' });
    onEffortDecision?.(effortDecision);
    const requestBody = toWellFormedJson(body);

    const url = `${this.#baseUrl}/responses`;
    const headers = { 'Content-Type': 'application/json', 'Authorization': `Bearer ${this.#apiKey}` };
    const buildFallbackInput = () => this.#translateInput(
      messages,
      { ...context, capabilities: { ...context.capabilities, nativeReasoningState: false } },
      requestIdentity,
      codecs,
      developerSystem,
    );
    const { response, errorBody, effectiveContext } = await this.#dispatch({ url, headers, requestBody, signal, maxRequestBodyBytes,
      cacheKeySent, autoParallelToolCallsSent, autoReasoningIncludeSent, buildFallbackInput, context, onProviderDiagnostics, beforeRequestDispatch, onRequestStart });
    if (!response.ok) throw this.#classifyError(response.status, errorBody, response);

    const result = await response.json();
    const items = Array.isArray(result.output) ? result.output : [];
    // A filtered response's calls are withheld: never validated or bound as replay state.
    const filtered = isContentFilterStop(result);
    if (!filtered) projectToolCalls(items, result.status === 'incomplete', codecs);

    // Prefer the `output_text` convenience field; fall back to output[].content[].text
    let text = '';
    if (typeof result.output_text === 'string' && result.output_text.length > 0) {
      text = result.output_text;
    } else {
      for (const item of items) {
        if (item?.type === 'message' && Array.isArray(item.content)) {
          for (const part of item.content) {
            if (part?.type === 'output_text' && typeof part.text === 'string') {
              text += part.text;
            }
          }
        }
      }
    }

    const usage = result.usage || {};
    return {
      text,
      providerState: !filtered && ['completed', 'incomplete'].includes(result.status)
        ? createProviderState({ context: effectiveContext, identity: requestIdentity, items, responseId: result.id,
          responsesArguments: responsesArgumentProjection(items, codecs) }) : null,
      stopReason: this.#mapStopReason(result, false),
      usage: {
        inputTokens: usage.input_tokens || 0,
        outputTokens: usage.output_tokens || 0,
        cacheReadTokens: usage.input_tokens_details?.cached_tokens || 0,
        cacheWriteTokens: 0,
        cacheTokensAreIncludedInInput: true,
              ...reasoningUsage(usage, 'openai-responses'),
      },
    };
  }
}
