/**
 * router.js — AdapterRouter: routes LLM calls to the correct provider adapter
 *
 * Given a providers array from config.json:
 *   [{ name, baseUrl, apiKey, protocol?, models[] }, ...]
 *
 * `models[]` accepts two shapes (mixable in the same provider):
 *   - bare string id: "gpt-5"                          ← legacy, still supported
 *   - object:         { id: "gpt-5", protocol?: "..." } ← per-model override
 *
 * Effective protocol for each (provider, model) is resolved in this order:
 *   1. per-model `protocol` override on the model entry
 *   2. provider-level `protocol` (explicit config wins over inference)
 *   3. heuristic by model id (claude-* → anthropic, gpt-/o1-/o3-/o4-/chatgpt-* → openai-responses, gemini-* → gemini)
 *   4. default `openai-responses`
 *
 * This lets a single provider (e.g. GitHub Copilot, a unified proxy) serve
 * Anthropic, OpenAI (Responses or Chat Completions) and Gemini families
 * without splitting into separate provider entries.
 */

import { LLMAdapter, LLMAuthError, MAX_STREAM_IDLE_TIMEOUT_MS } from './adapter.js';
import { requestImagePolicy } from './request-image-policy.js';
import { cloneGeminiOptions } from './gemini-options.js';
import { configuredEffortOptions, getThinkingCapability, normalizeEffort, normalizeOpenAIReasoningEffort, parseModelRef, resolveChatEffort, resolveGeminiEffort } from '../models.js';
import {
  GITHUB_COPILOT_BASE_URL,
  GITHUB_COPILOT_CREDENTIAL_PROVIDER,
  GITHUB_COPILOT_PROVIDER_NAME,
  isGitHubCopilotProvider,
  normalizeKnownProviderForRuntime,
} from './known-providers.js';
import { ProviderStateError, createCredentialScopeId, createProviderContext, hasSignedProviderState } from './provider-state.js';
import { pairSanitize } from '../pair-sanitize.js';

/**
 * Normalize a model entry to its `{id, protocol?}` object form. Accepts
 * either a bare string or an object so legacy `models: ["gpt-5"]` configs
 * keep working unchanged.
 *
 * @param {string|object} entry
 * @returns {{id: string, protocol?: string} | null}
 */
/**
 * Normalize legacy or canonical protocol names.
 * Accepts canonical `'anthropic' | 'openai-responses' | 'openai-chat-completions' | 'gemini'`,
 * plus legacy `'chat-completions'` / `'openai'` aliases mapped to `'openai-chat-completions'`
 * so older configs do not break silently.
 *
 * @param {unknown} value
 * @returns {string|undefined}
 */
export function normalizeProtocolName(value) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed === 'chat-completions' || trimmed === 'openai') return 'openai-chat-completions';
  return trimmed;
}

export function normalizeModelEntry(entry, providerProtocol) {
  if (typeof entry === 'string') {
    return entry ? { id: entry } : null;
  }
  if (entry && typeof entry === 'object' && typeof entry.id === 'string' && entry.id) {
    const out = { id: entry.id };
    const maxOutput = Number(entry.maxOutput);
    if (Number.isFinite(maxOutput) && maxOutput >= 1) out.maxOutput = Math.floor(maxOutput);
    const geminiOptions = cloneGeminiOptions(entry.geminiOptions);
    if (geminiOptions !== undefined) out.geminiOptions = geminiOptions;
    if (entry.capabilities && typeof entry.capabilities === 'object') out.capabilities = { ...entry.capabilities };
    if (Number.isFinite(entry.streamIdleTimeoutMs) && entry.streamIdleTimeoutMs >= 0) {
      out.streamIdleTimeoutMs = Math.min(MAX_STREAM_IDLE_TIMEOUT_MS, Math.floor(entry.streamIdleTimeoutMs));
    }
    const normalizedProtocol = normalizeProtocolName(entry.protocol);
    if (normalizedProtocol) {
      out.protocol = normalizedProtocol;
    }
    if (typeof entry.supportsEffort === 'boolean') out.supportsEffort = entry.supportsEffort;
    if (typeof entry.thinkingProtocol === 'string' && entry.thinkingProtocol) {
      out.thinkingProtocol = entry.thinkingProtocol;
    }
    const protocol = normalizedProtocol || normalizeProtocolName(providerProtocol) || inferProtocolFromModelId(entry.id);
    const effortOptions = configuredEffortOptions(entry.effortOptions, entry.id, protocol);
    if (effortOptions) out.effortOptions = effortOptions;
    if (Number.isFinite(entry.maxBudgetTokens) && entry.maxBudgetTokens > 0) {
      out.maxBudgetTokens = entry.maxBudgetTokens;
    }
    return out;
  }
  return null;
}

function finalAdapterParams(params, resolved) {
  // This is a model-level config setting, not a per-request override.
  const { geminiOptions: _ignored, ...out } = params;
  if (resolved.protocol === 'gemini') {
    const geminiOptions = cloneGeminiOptions(resolved.entry?.geminiOptions);
    if (geminiOptions !== undefined) out.geminiOptions = geminiOptions;
  }
  return out;
}

/**
 * Infer the wire protocol from a model id when neither the model entry
 * nor the provider declared one. Centralized so the LlmTab preview and
 * the router agree on the same rule.
 *
 * Returns null when the id doesn't match a known family — the caller
 * falls back to the provider-level protocol (or the global default).
 */
export function inferProtocolFromModelId(modelId) {
  if (typeof modelId !== 'string' || !modelId) return null;
  const id = modelId.toLowerCase();
  // Anthropic family: claude-*, claude (bare), or anything starting with
  // "claude" so vendor-prefixed ids like "anthropic.claude-..." also match.
  if (id.startsWith('claude') || id.includes('/claude') || id.includes('.claude')) {
    return 'anthropic';
  }
  if (/(?:^|[/.])gemini(?:-|$)/.test(id)) return 'gemini';
  // OpenAI Responses-API family. Models that route through /v1/responses:
  //   gpt-*, o1*, o3*, o4*, chatgpt-*, codex-*, omni-*.
  // Note: Chat-Completions-only models are intentionally NOT matched here —
  // they fall through to the provider-level protocol and the router will
  // refuse if that doesn't resolve to a supported value.
  if (/^(gpt-|o1|o3|o4|chatgpt-|codex-|omni-)/.test(id)) {
    return 'openai-responses';
  }
  return null;
}

/**
 * task-327a: feature-flag accessor. Read lazily so tests can flip.
 */
function thinkingV1Enabled() {
  return process.env.YEAFT_THINKING_V1 === '1';
}

/**
 * task-327a: router-level effort filter.
 *
 * Strips `effort` from the outgoing params when:
 *   - feature flag is off (thinkingV1 == off)
 *   - effort value is unknown
 *   - the effective API or explicit capability override excludes this tier
 *
 * Adapter-level guards also enforce these rules; this is defense in depth
 * so a no-op path stays consistently a no-op regardless of adapter.
 *
 * @param {object} params
 * @returns {object} new params object with effort possibly removed
 */
export function filterEffortForModel(params, context = {}) {
  if (!params || !('effort' in params)) return params;
  if (!thinkingV1Enabled()) {
    if (params.effortSource !== 'user' && !(context.protocol === 'gemini' && params.effortSource === 'model-default')) {
      const { effort: _drop, effortSource: _source, ...rest } = params;
      return rest;
    }
  }
  const modelId = parseModelRef(params.model).modelId;
  const effortContext = {
    protocol: context.protocol,
    supportsEffort: context.entry?.supportsEffort,
    effortOptions: context.entry?.effortOptions,
    thinkingProtocol: context.entry?.thinkingProtocol,
    maxBudgetTokens: context.entry?.maxBudgetTokens,
  };
  const cap = getThinkingCapability(modelId, effortContext);
  if (!cap.supportsThinking || cap.thinkingProtocol === 'none') {
    const { effort: _drop, effortSource: _source, ...rest } = params;
    return rest;
  }
  const options = cap.effortOptions;
  let supported;
  if (context.protocol === 'openai-chat-completions') {
    supported = resolveChatEffort(modelId, params.effort, options);
  } else if (context.protocol === 'gemini') {
    supported = resolveGeminiEffort(modelId, params.effort, options);
  } else {
    const norm = cap.thinkingProtocol === 'openai-reasoning' ? normalizeOpenAIReasoningEffort(params.effort) : normalizeEffort(params.effort);
    supported = options.includes(norm) ? norm : null;
  }
  if (!supported) {
    const { effort: _drop, effortSource: _source, ...rest } = params;
    return rest;
  }
  return { ...params, effort: supported, effortSource: params.effortSource };
}

/**
 * task-715: last-line-of-defense pair sanitize at the wire.
 *
 * `pairSanitize` already runs in the persisted-history path
 * (`conversation/persist.js#loadRecentBySession`), but the engine's main loop
 * mutates `conversationMessages` AFTER those — appending tool results
 * mid-loop, archiving bulky tool results into stubs, and (in failure
 * paths) potentially leaving an assistant `tool_use` whose matching
 * `role:'tool'` was dropped or never produced. Anthropic's Messages
 * API rejects either shape with HTTP 400 ("Each tool_use block must
 * have a corresponding tool_result block in the next message").
 *
 * The router is the SINGLE choke point through which every
 * adapter.stream() / adapter.call() flows. Sanitizing here means no
 * caller can accidentally bypass the guard — including the per-VP
 * group-mode path that surfaced the bug.
 *
 * Implementation: call `pairSanitize` exactly once and compare the
 * result to the input. If nothing changed (length matches AND each
 * assistant kept its toolCalls count), return the original `params`
 * reference so the happy path is one O(n) walk + one comparison
 * walk, no allocation downstream. If something WAS dropped, return
 * `{ ...params, messages: cleaned }` and log a diagnostic so a
 * recurrence stays traceable in agent logs.
 *
 * @param {object} params
 * @returns {object}
 */
export function sanitizeMessagesForWire(params) {
  if (!params || !Array.isArray(params.messages)) return params;
  const cleaned = pairSanitize(params.messages);
  if (sliceUnchanged(params.messages, cleaned)) return params;
  // Pair repair may discard an entire textless assistant. Do not silently lose
  // active signed reasoning before the adapter's projection/ownership checks.
  for (const message of params.messages) {
    if (!message?.toolCalls?.length) continue;
    const signed = hasSignedProviderState(message.providerState)
      || (!message.providerState && message.thinkingBlocks?.length);
    if (!signed) continue;
    if (!cleaned.some(candidate => (message.providerState ? candidate?.providerState === message.providerState
      : candidate?.thinkingBlocks === message.thinkingBlocks) && candidate.toolCalls?.length === message.toolCalls.length)) {
      throw new ProviderStateError('pair repair would change a signed tool turn; restore its tool results or start a new context');
    }
  }
  console.warn(
    `[router] dropped tool_use/tool_result orphans before wire send: ` +
    `${params.messages.length} → ${cleaned.length} messages`
  );
  return { ...params, messages: cleaned };
}

/**
 * Cheap structural equality between the original messages array and
 * the post-sanitize result. Same length AND every assistant kept its
 * toolCalls count = no orphans were dropped. We do NOT compare full
 * deep equality — `pairSanitize` only ever shrinks, never reorders or
 * mutates payloads.
 */
function sliceUnchanged(original, cleaned) {
  if (original.length !== cleaned.length) return false;
  for (let i = 0; i < original.length; i += 1) {
    const a = original[i];
    const b = cleaned[i];
    if (!a || !b) continue;
    const aCalls = Array.isArray(a.toolCalls) ? a.toolCalls.length : 0;
    const bCalls = Array.isArray(b.toolCalls) ? b.toolCalls.length : 0;
    if (aCalls !== bCalls) return false;
  }
  return true;
}

function normalizedOrigin(url) {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

/**
 * Anthropic native uses x-api-key. Copilot's Anthropic-compatible endpoint uses
 * a bearer token, and dynamic credential providers generally hand back bearer
 * tokens unless explicitly overridden.
 *
 * @param {object} provider
 * @returns {'x-api-key'|'bearer'}
 */
export function anthropicAuthHeaderModeForProvider(provider) {
  const explicit = provider?.anthropicAuthHeaderMode || provider?.authHeaderMode;
  if (explicit === 'bearer' || explicit === 'x-api-key') return explicit;
  if (provider?.credentialProvider) return 'bearer';
  if (provider?.name === GITHUB_COPILOT_PROVIDER_NAME) return 'bearer';
  if (normalizedOrigin(provider?.baseUrl) === GITHUB_COPILOT_BASE_URL) return 'bearer';
  return 'x-api-key';
}

/**
 * AdapterRouter — Implements LLMAdapter, routes by model → provider.
 */
export class AdapterRouter extends LLMAdapter {
  /** @type {Map<string, {provider: object, entry: {id: string, protocol?: string}}>} */
  #modelToProvider;

  /** @type {Map<string, LLMAdapter>} provider + endpoint + protocol + credential fingerprint → cached adapter */
  #adapterCache;

  /** @type {object[]} normalized providers array */
  #providers;

  /** @type {Set<string>} managed providers backed by an explicit model catalog */
  #authoritativeManagedProviders;

  /** @type {{ streamIdleTimeoutMs?: number, highEffortStreamIdleTimeoutMs?: number }} */
  #streamIdlePolicy;

  /**
   * @param {{ providers: object[], llmRetry?: { streamIdleTimeoutMs?: number, highEffortStreamIdleTimeoutMs?: number } }} params
   * @param {object[]} params.providers — Array of { name, baseUrl, apiKey, protocol?, models[] }
   */
  constructor({ providers, llmRetry = {} }) {
    super();
    this.#streamIdlePolicy = {
      streamIdleTimeoutMs: llmRetry.streamIdleTimeoutMs,
      highEffortStreamIdleTimeoutMs: llmRetry.highEffortStreamIdleTimeoutMs,
    };
    this.#providers = [];
    this.#modelToProvider = new Map();
    this.#adapterCache = new Map();
    this.refreshProviders(providers);
  }

  /**
   * Replace the provider/model index after config.json changes. Existing
   * provider adapters are dropped because credentials, baseUrl, protocol,
   * or model ownership may have changed along with the list.
   *
   * @param {object[]} providers
   */
  refreshProviders(providers) {
    const rawProviders = Array.isArray(providers) ? providers : [];
    this.#authoritativeManagedProviders = new Set(rawProviders
      .filter(provider => isGitHubCopilotProvider(provider)
        && Array.isArray(provider.models)
        && provider.models.length > 0)
      .map(provider => provider.name || GITHUB_COPILOT_PROVIDER_NAME));
    this.#providers = rawProviders.map(provider => normalizeKnownProviderForRuntime(provider));
    this.#modelToProvider = new Map();
    this.#adapterCache = new Map();

    // Register exact provider/model refs before bare IDs. Some vendors use
    // slash-delimited IDs, which must not shadow another provider's exact ref.
    // Within each kind of lookup, the first configured provider still wins.
    const rows = [];
    for (const provider of this.#providers) {
      if (!Array.isArray(provider.models)) continue;
      for (const raw of provider.models) {
        const entry = normalizeModelEntry(raw, provider.protocol);
        if (!entry) continue;
        const row = { provider, entry };
        rows.push(row);
        if (!provider.name) continue;
        const ref = `${provider.name}/${entry.id}`;
        if (!this.#modelToProvider.has(ref)) this.#modelToProvider.set(ref, row);
      }
    }
    for (const row of rows) {
      if (!this.#modelToProvider.has(row.entry.id)) this.#modelToProvider.set(row.entry.id, row);
    }
  }

  /**
   * Capture the current routing table for one request before it reaches an
   * async boundary. A later config save may replace the live catalog, but an
   * already-created stream must dispatch through this immutable revision.
   *
   * @returns {{providers: object[], modelToProvider: Map<string, {provider: object, entry: {id: string, protocol?: string}}>, authoritativeManagedProviders: Set<string>, adapterCache: Map<string, LLMAdapter>}}
   */
  #captureDispatchSnapshot() {
    return {
      providers: this.#providers,
      modelToProvider: this.#modelToProvider,
      authoritativeManagedProviders: this.#authoritativeManagedProviders,
      adapterCache: this.#adapterCache,
    };
  }

  /**
   * Resolve an explicit provider/model ref against a provider row even when
   * the local model catalog is stale. The provider name still must exist; the
   * fallback only skips the per-provider models[] membership check.
   *
   * @param {string} modelRef
   * @returns {{provider: object, entry: {id: string, protocol?: string}} | null}
   */
  #resolveProviderQualifiedFallback(modelRef, snapshot = null) {
    const parsed = parseModelRef(modelRef);
    if (!parsed.providerName || !parsed.modelId) return null;

    const providers = snapshot?.providers || this.#providers;
    const authoritativeManagedProviders = snapshot?.authoritativeManagedProviders
      || this.#authoritativeManagedProviders;
    const candidates = providers.filter(p => p && p.name === parsed.providerName);
    if (candidates.length === 0) return null;
    // An explicit managed catalog is authoritative. A qualified ref is not
    // permission to resurrect a model that catalog just removed. Legacy rows
    // with no models still use the bundled fallback catalog above.
    if (authoritativeManagedProviders.has(parsed.providerName)) return null;

    const inferred = inferProtocolFromModelId(parsed.modelId);
    // If a provider row explicitly declares openai-chat-completions, allow
    // provider-qualified fallback models (including Gemini/Claude/custom IDs)
    // to route through that explicit protocol.
    for (const provider of candidates) {
      if (normalizeProtocolName(provider.protocol) === 'openai-chat-completions') {
        return { provider, entry: { id: parsed.modelId, protocol: 'openai-chat-completions' } };
      }
    }
    if (!inferred) return null;
    const entry = { id: parsed.modelId, protocol: inferred };

    // Provider-qualified refs are explicit enough to tolerate a stale
    // providers[].models catalog. Prefer a provider row that already serves
    // this protocol through at least one model entry. That covers the common
    // Copilot shape: provider.protocol=openai-responses plus per-model
    // protocol='anthropic' for Claude entries.
    for (const provider of candidates) {
      const models = Array.isArray(provider.models) ? provider.models : [];
      for (const raw of models) {
        const existing = normalizeModelEntry(raw, provider.protocol);
        if (!existing) continue;
        try {
          if (this.#effectiveProtocol(provider, existing) === inferred) {
            return { provider, entry };
          }
        } catch {
          // Ignore invalid existing entries while looking for a compatible row.
        }
      }
    }

    // If no existing entry proves mixed-protocol support, fall back to rows
    // whose provider-level protocol is absent or directly compatible.
    for (const provider of candidates) {
      if (!provider.protocol || provider.protocol === inferred) {
        return { provider, entry };
      }
    }

    return null;
  }

  #unknownModelError(modelRef, snapshot = null) {
    const parsed = parseModelRef(modelRef);
    const providers = snapshot?.providers || this.#providers;
    const modelToProvider = snapshot?.modelToProvider || this.#modelToProvider;
    if (parsed.providerName) {
      const providerModels = [];
      let sawProvider = false;
      for (const provider of providers) {
        if (!provider || provider.name !== parsed.providerName) continue;
        sawProvider = true;
        for (const raw of Array.isArray(provider.models) ? provider.models : []) {
          const entry = normalizeModelEntry(raw, provider.protocol);
          if (entry) providerModels.push(entry.id);
        }
      }
      if (sawProvider) {
        return new Error(
          `Model "${modelRef}" is not listed under provider "${parsed.providerName}" and no compatible protocol row could be inferred. ` +
          `Available models for this provider: ${providerModels.join(', ') || '(none)'}. ` +
          `Add "${parsed.modelId}" to config.json providers[].models or refresh the model catalog.`
        );
      }
    }
    return new Error(
      `Model "${modelRef}" not found in any provider. ` +
      `Available models: ${[...modelToProvider.keys()].join(', ') || '(none)'}. ` +
      `Check your config.json providers[].models arrays.`
    );
  }

  /**
   * Resolve the effective wire protocol for a (provider, model) pair.
   *
   * Resolution order:
   *   1. Per-model entry override (provider.models[i].protocol)
   *   2. Provider-level protocol (explicit config wins over inference)
   *   3. Heuristic from model id (claude-* → anthropic, gpt-* → openai-responses, gemini-* → gemini)
   *   4. Default "openai-responses"
   *
   * Explicit `openai-chat-completions` (at model or provider level) is honored
   * for any model, including proxies serving Claude or Gemini over Chat Completions.
   *
   * @param {object} provider — Provider config
   * @param {{id: string, protocol?: string}} entry — Normalized model entry
   * @returns {'anthropic' | 'openai-responses' | 'openai-chat-completions' | 'gemini'}
   */
  #effectiveProtocol(provider, entry) {
    const modelId = entry.id;
    const perModel = normalizeProtocolName(entry.protocol);
    const inferred = inferProtocolFromModelId(modelId);
    const providerLevel = normalizeProtocolName(provider.protocol);
    const resolved = perModel || providerLevel || inferred || 'openai-responses';

    // Keep guarding against accidentally routing Claude models to the Responses API
    // (which Anthropic endpoints do not speak), while allowing explicit Chat Completions
    // gateways (e.g. unified proxies) to route Claude over /chat/completions.
    if (inferred === 'anthropic' && resolved !== 'anthropic' && resolved !== 'openai-chat-completions') {
      const parts = [];
      if (perModel) parts.push(`per-model="${perModel}"`);
      if (providerLevel) parts.push(`provider-level="${providerLevel}"`);
      const detail = parts.length ? ` (${parts.join(', ')})` : '';
      throw new Error(
        `Claude models require protocol="anthropic" or explicit protocol="openai-chat-completions". ` +
        `Provider "${provider.name}" resolved protocol="${resolved}" for model "${modelId}"${detail}.`
      );
    }
    return resolved;
  }

  /**
   * Resolve a model ID to its provider's adapter (lazy-created, cached).
   *
   * @param {string} modelId
   * @returns {Promise<{adapter: LLMAdapter, modelId: string}>}
   */
  async #resolveAdapter(modelRef, snapshot = null) {
    const hit = this.#getModelRoute(modelRef, snapshot);
    if (!hit) {
      throw this.#unknownModelError(modelRef, snapshot);
    }
    const { provider, entry } = hit;

    // Compute the effective protocol per model — a single provider may need
    // multiple adapters (e.g. mixed config: openai-responses for gpt-5*, anthropic
    // for claude-*). Cache key includes the protocol.
    const protocol = this.#effectiveProtocol(provider, entry);

    // Resolve apiKey. Default path: provider.apiKey (static string from
    // config.json) — completely unchanged from before. Opt-in path: when
    // provider.credentialProvider is set, ask the credential registry for
    // a live token. Throws with a clear hint if no token is available.
    const { apiKey, credentialScopeId } = await this.#resolveCredentials(provider);

    // Cache key includes a short fingerprint of the apiKey so that when a
    // credential provider rotates the token (e.g. Copilot 30-min refresh)
    // we rebuild the adapter rather than reuse one with a stale Authorization
    // header. For static providers the apiKey never changes so this stays
    // a one-time-build cache exactly like before.
    const apiKeyFp = apiKey ? this.#shortFingerprint(apiKey) : 'none';
    const anthropicAuthHeaderMode = protocol === 'anthropic'
      ? anthropicAuthHeaderModeForProvider(provider)
      : null;
    const authModeKey = anthropicAuthHeaderMode || 'default';
    // Split rows can have the same display name and serve distinct endpoints.
    // Match the endpoint selected for this model, even with the same token.
    const prefix = JSON.stringify([provider.name, provider.baseUrl, protocol, authModeKey]) + ':';
    const cacheKey = prefix + apiKeyFp;
    const adapterCache = snapshot?.adapterCache || this.#adapterCache;
    const cached = adapterCache.get(cacheKey);
    if (cached) return { adapter: cached, modelId: entry.id, protocol, entry, credentialScopeId };

    // Token rotation eviction: when a credential provider hands us a NEW
    // fingerprint for the same (provider, protocol) pair, drop the stale
    // entry so the cache doesn't grow unboundedly over a long-lived process
    // (Copilot tokens rotate every ~30 min). Static-apiKey providers never
    // change fingerprint, so this loop never finds anything to evict for
    // them — back-compat preserved.
    for (const key of adapterCache.keys()) {
      if (key.startsWith(prefix)) adapterCache.delete(key);
    }

    let adapter;

    if (protocol === 'anthropic') {
      const { AnthropicAdapter } = await import('./anthropic.js');
      adapter = new AnthropicAdapter({
        apiKey,
        baseUrl: provider.baseUrl,
        authHeaderMode: anthropicAuthHeaderMode,
        ...this.#streamIdlePolicy,
      });
    } else if (protocol === 'openai-responses') {
      // OpenAI Responses API (/v1/responses)
      const { OpenAIResponsesAdapter } = await import('./openai-responses.js');
      adapter = new OpenAIResponsesAdapter({
        apiKey,
        baseUrl: provider.baseUrl,
        ...this.#streamIdlePolicy,
      });
    } else if (protocol === 'openai-chat-completions') {
      // OpenAI Chat Completions API (/v1/chat/completions)
      const { OpenAIChatCompletionsAdapter } = await import('./openai-chat-completions.js');
      adapter = new OpenAIChatCompletionsAdapter({
        apiKey,
        baseUrl: provider.baseUrl,
        ...this.#streamIdlePolicy,
      });
    } else if (protocol === 'gemini') {
      const { GeminiAdapter } = await import('./gemini.js');
      adapter = new GeminiAdapter({ apiKey, baseUrl: provider.baseUrl, ...this.#streamIdlePolicy });
    } else {
      throw new Error(
        `Unsupported protocol "${protocol}" for provider "${provider.name}". ` +
        `Use protocol: "anthropic", "openai-responses", "openai-chat-completions" or "gemini".`
      );
    }

    adapterCache.set(cacheKey, adapter);
    return { adapter, modelId: entry.id, protocol, entry, credentialScopeId };
  }

  /** Resolve transport credentials and their matching replay identity together.
   * Static routes do no extra I/O. Copilot scope follows the source credential,
   * so exchanging/refreshing an access token cannot change continuation ownership.
   * @param {object} provider
   * @returns {Promise<{apiKey: string, credentialScopeId?: string}>}
   */
  async #resolveCredentials(provider) {
    const name = provider && provider.credentialProvider;
    if (name === GITHUB_COPILOT_CREDENTIAL_PROVIDER) {
      const { resolveRawToken, exchangeToken } = await import('./credentials/github-copilot.js');
      const raw = provider.githubToken || (await resolveRawToken())?.token;
      if (!raw) throw new Error('github-copilot credential provider could not resolve a token. Sign in or configure a GitHub token.');
      let apiKey;
      try {
        apiKey = (await exchangeToken(raw)).apiToken;
      } catch (error) {
        if (provider.githubToken) throw error;
        apiKey = raw; // Preserve the managed provider's existing fallback.
      }
      return { apiKey, credentialScopeId: provider.credentialScopeId || createCredentialScopeId(raw, name) };
    }
    if (!name) return { apiKey: provider?.apiKey || '', credentialScopeId: provider?.credentialScopeId };
    const { getCredentialProvider, CREDENTIAL_PROVIDER_NAMES } = await import('./credentials/index.js');
    const cp = getCredentialProvider(name);
    if (!cp) {
      throw new Error(
        `Unknown credentialProvider "${name}" on provider "${provider.name}". ` +
        `Known providers: ${CREDENTIAL_PROVIDER_NAMES.join(', ')}. ` +
        `Remove the field to use the static apiKey.`
      );
    }
    const apiKey = await cp.getApiKey();
    // Unknown dynamic schemes cannot assert account continuity across rotation.
    return { apiKey, credentialScopeId: provider.credentialScopeId || createCredentialScopeId(apiKey, name) };
  }

  /**
   * Short stable fingerprint of an apiKey for use in the adapter cache key.
   * Never log the apiKey itself. 8 hex chars is plenty for in-process
   * uniqueness — we only need to distinguish "same token" vs "rotated".
   */
  #shortFingerprint(s) {
    // Tiny non-crypto FNV-1a 32-bit hash — avoids loading `crypto` on the
    // hot path. Collisions don't matter for security (the apiKey is still
    // sent verbatim in the request); they only matter for cache freshness
    // and FNV is more than enough.
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i += 1) {
      h ^= s.charCodeAt(i);
      h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
    }
    return h.toString(16).padStart(8, '0');
  }

  /**
   * Stream a model response — routes to the correct provider adapter.
   *
   * @param {import('./adapter.js').StreamParams} params
   * @returns {AsyncGenerator<import('./adapter.js').StreamEvent>}
   */
  async #refreshRejectedCredential(provider, model, adapterCache = this.#adapterCache) {
    if (!provider?.credentialProvider) return false;
    try {
      if (provider.credentialProvider === 'github-copilot' && provider.githubToken) {
        const githubCopilot = await import('./credentials/github-copilot.js');
        githubCopilot.invalidateApiTokenCache();
        await githubCopilot.exchangeToken(provider.githubToken);
      } else {
        const { getCredentialProvider } = await import('./credentials/index.js');
        const credentialProvider = getCredentialProvider(provider.credentialProvider);
        if (!credentialProvider?.refreshApiKey) return false;
        await credentialProvider.refreshApiKey();
      }
    } catch (err) {
      throw new LLMAuthError('LLM credential refresh failed', err?.statusCode ?? 401, {
        reasonCode: err?.reasonCode || 'credential_refresh_failed',
        provider: provider.name || null,
        model,
        credentialRefreshable: true,
      });
    }
    adapterCache.clear();
    return true;
  }

  #annotateAuthError(err, provider, model) {
    if (err?.name !== 'LLMAuthError') return;
    err.provider = provider?.name || null;
    err.model = model;
    err.credentialRefreshable = Boolean(provider?.credentialProvider);
  }

  captureRequest() {
    // Engine captures this object in the same synchronous boundary as its
    // config snapshot. The returned closure keeps the matching provider
    // catalog even when request preflight yields before stream construction.
    const dispatchSnapshot = this.#captureDispatchSnapshot();
    return {
      captureStream: params => this.#streamWithSnapshot(params, dispatchSnapshot),
      call: params => this.#callWithSnapshot(params, dispatchSnapshot),
      getRequestImagePolicy: model => {
        const hit = this.#getModelRoute(model, dispatchSnapshot);
        return hit ? requestImagePolicy(this.#effectiveProtocol(hit.provider, hit.entry), hit.entry.id, hit.provider.baseUrl) : null;
      },
    };
  }

  captureStream(params) {
    // `async *stream()` does not execute until its first `next()`. Capture the
    // route in this ordinary method so a config save after capture returns
    // cannot replace the catalog before the request actually dispatches.
    return this.captureRequest().captureStream(params);
  }

  stream(params) {
    return this.captureStream(params);
  }

  async *#streamWithSnapshot(params, dispatchSnapshot) {
    let refreshedCredential = false;
    while (true) {
      const resolved = await this.#resolveAdapter(params.model, dispatchSnapshot);
      const provider = this.#getProviderForModel(params.model, dispatchSnapshot);
      const providerContext = createProviderContext({ protocol: resolved.protocol, baseUrl: provider?.baseUrl,
        providerId: provider?.name, credentialScopeId: resolved.credentialScopeId,
        staticApiKey: provider?.credentialProvider ? undefined : provider?.apiKey, model: resolved.modelId,
        capabilities: { ...provider?.capabilities, ...resolved.entry?.capabilities },
      });
      const effortContext = {
        protocol: resolved.protocol,
        supportsEffort: resolved.entry?.supportsEffort,
        effortOptions: resolved.entry?.effortOptions,
        thinkingProtocol: resolved.entry?.thinkingProtocol,
        maxBudgetTokens: resolved.entry?.maxBudgetTokens,
      };
      const filtered = filterEffortForModel({ ...params, model: resolved.modelId }, resolved);
      const sanitized = sanitizeMessagesForWire(filtered);
      // Resolve the absolute model > provider override per request, never on
      // the shared adapter: two models may use the same cached instance.
      const configuredTimeout = [resolved.entry?.streamIdleTimeoutMs, provider?.streamIdleTimeoutMs]
        .find(value => Number.isFinite(value) && value >= 0);
      const modelRef = provider?.name ? `${provider.name}/${resolved.modelId}` : resolved.modelId;
      try {
        yield* resolved.adapter.stream({ ...finalAdapterParams(sanitized, resolved), model: resolved.modelId, effortContext, providerContext,
          ...(params.onRequestStart ? { onRequestStart: policy => params.onRequestStart(policy, modelRef) } : {}),
          streamIdleTimeoutMs: configuredTimeout, rawExchangeMaxBytes: params.rawExchangeMaxBytes });
        return;
      } catch (err) {
        this.#annotateAuthError(err, provider, params.model);
        if (err?.statusCode !== 401 || refreshedCredential
          || !(await this.#refreshRejectedCredential(provider, params.model, dispatchSnapshot.adapterCache))) throw err;
        refreshedCredential = true;
      }
    }
  }

  /**
   * Make a single model call — routes to the correct provider adapter.
   *
   * @param {import('./adapter.js').CallParams} params
   * @returns {Promise<{ text: string, stopReason?: 'end_turn'|'tool_use'|'max_tokens', usage: { inputTokens: number, outputTokens: number } }>}
   */
  call(params) {
    return this.#callWithSnapshot(params, this.#captureDispatchSnapshot());
  }

  async #callWithSnapshot(params, dispatchSnapshot) {
    let refreshedCredential = false;
    while (true) {
      const resolved = await this.#resolveAdapter(params.model, dispatchSnapshot);
      const provider = this.#getProviderForModel(params.model, dispatchSnapshot);
      const providerContext = createProviderContext({ protocol: resolved.protocol, baseUrl: provider?.baseUrl,
        providerId: provider?.name, credentialScopeId: resolved.credentialScopeId,
        staticApiKey: provider?.credentialProvider ? undefined : provider?.apiKey, model: resolved.modelId,
        capabilities: { ...provider?.capabilities, ...resolved.entry?.capabilities },
      });
      const effortContext = {
        protocol: resolved.protocol,
        supportsEffort: resolved.entry?.supportsEffort,
        effortOptions: resolved.entry?.effortOptions,
        thinkingProtocol: resolved.entry?.thinkingProtocol,
        maxBudgetTokens: resolved.entry?.maxBudgetTokens,
      };
      const filtered = filterEffortForModel({ ...params, model: resolved.modelId }, resolved);
      const sanitized = sanitizeMessagesForWire(filtered);
      try {
        return await resolved.adapter.call({ ...finalAdapterParams(sanitized, resolved), model: resolved.modelId, effortContext, providerContext });
      } catch (err) {
        this.#annotateAuthError(err, provider, params.model);
        if (err?.statusCode !== 401 || refreshedCredential
          || !(await this.#refreshRejectedCredential(provider, params.model, dispatchSnapshot.adapterCache))) throw err;
        refreshedCredential = true;
      }
    }
  }

  /** Resolve the exact model/provider row used by both dispatch and preflight. */
  #getModelRoute(modelRef, snapshot = null) {
    const modelToProvider = snapshot?.modelToProvider || this.#modelToProvider;
    return modelToProvider.get(modelRef) || this.#resolveProviderQualifiedFallback(modelRef, snapshot);
  }

  #getProviderForModel(modelId, snapshot = null) {
    return this.#getModelRoute(modelId, snapshot)?.provider ?? null;
  }

  /**
   * Get the provider config for a given model.
   *
   * @param {string} modelId
   * @returns {object|null} — Provider config or null
   */
  getProviderForModel(modelId) {
    return this.#getProviderForModel(modelId);
  }

  /** Synchronous policy lookup only: no adapter creation, credentials or I/O.
   * Use dispatch's own precedence, including qualified aliases on split providers. */
  getProtocolForModel(modelRef) {
    const hit = this.#getModelRoute(modelRef);
    if (!hit) return null;
    try { return this.#effectiveProtocol(hit.provider, hit.entry); }
    catch { return null; } // An invalid route still fails normally on actual dispatch.
  }

  /** Resolved request policy only; never expose credentials or the mutable route. */
  getModelPolicy(modelRef) {
    const hit = this.#getModelRoute(modelRef);
    if (!hit) return null;
    const { id, maxOutput, supportsEffort, thinkingProtocol, maxBudgetTokens, effortOptions } = hit.entry;
    return { id, maxOutput, supportsEffort, thinkingProtocol, maxBudgetTokens,
      effortOptions: effortOptions?.slice(), protocol: this.#effectiveProtocol(hit.provider, hit.entry),
    };
  }

  /**
   * List all available models across all providers.
   *
   * @returns {{ modelId: string, providerName: string }[]}
   */
  listAvailableModels() {
    const result = [];
    const seen = new Set();
    for (const provider of this.#providers) {
      if (!Array.isArray(provider.models)) continue;
      for (const raw of provider.models) {
        const entry = normalizeModelEntry(raw, provider.protocol);
        if (!entry) continue;
        const key = `${provider.name}/${entry.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        result.push({ modelId: entry.id, providerName: provider.name });
      }
    }
    return result;
  }

  /**
   * Get the raw providers config.
   *
   * @returns {object[]}
   */
  get providers() {
    return this.#providers;
  }
}
