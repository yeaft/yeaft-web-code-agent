import { createHash } from 'node:crypto';
import { normalizeGeminiEndpoint } from './gemini-endpoint.js';
import { decodeResponsesInput } from './responses-tool-schema.js';

export const MAX_PROVIDER_STATE_BYTES = 4 * 1024 * 1024;
const PROTOCOLS = new Set(['openai-responses', 'openai-chat-completions', 'anthropic', 'gemini']);
const hash = value => `sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
const clone = value => structuredClone(value);
const nonempty = value => typeof value === 'string' && value.length > 0;

export class ProviderStateError extends Error {
  constructor(reason) {
    super(`Provider continuation cannot be replayed safely: ${reason}`);
    this.name = 'ProviderStateError';
    this.code = 'PROVIDER_STATE_INVALID';
  }
}

/** Recoverable capacity failure, distinct from invalid ownership/signatures. */
export class ProviderContextBudgetError extends ProviderStateError {
  constructor(reason) {
    super(reason);
    this.name = 'ProviderContextBudgetError';
    this.message = `Provider context budget requires compaction: ${reason}`;
    this.code = 'PROVIDER_CONTEXT_BUDGET';
  }
}

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]));
}

export function providerProjectionDigest(message) {
  return hash(stable({ content: message.content || '', toolCalls: (message.toolCalls || []).map(tc => ({
    id: tc.id, name: tc.name, input: tc.input ?? {},
  })) }));
}

export function providerStateBytes(state) {
  try { return Buffer.byteLength(JSON.stringify(state)); } catch { return Infinity; }
}

export function requestOwner(identity) {
  const keys = ['instanceScope', 'ownerScope', 'sessionId', 'vpId', 'threadId'];
  if (!identity || !keys.every(key => nonempty(identity[key]))) return null;
  // Persist opaque scope fingerprints, never local absolute paths/usernames.
  return Object.fromEntries(keys.map(key => [key, hash(identity[key])]));
}

/** Stable, content-free identity: no prompt, model effort, request id or token. */
export function createPromptCacheKey(identity, context) {
  const owner = requestOwner(identity);
  if (!owner || !validOrigin(context?.origin)) return null;
  return `yeaft:${hash({ owner, origin: context.origin }).slice(7, 55)}`;
}

function validOrigin(origin) {
  return origin && ['providerId', 'endpointFingerprint', 'model', 'credentialScopeId'].every(key => nonempty(origin[key]));
}

/** Opaque credential identity; never persist the credential itself. */
export function createCredentialScopeId(credential, kind = 'static-api-key') {
  return nonempty(credential) ? hash([kind, credential]) : undefined;
}

/** Protocol selects the native block format, not a hostname allowlist.
 * Native reasoning state, prompt caching, and parallel tool calls default on
 * for compatible non-translation routes; other optional wire features keep
 * their existing endpoint and opt-in rules.
 */
export function createProviderContext({ protocol, baseUrl, providerId, credentialScopeId, staticApiKey, model, capabilities = {} }) {
  let endpoint;
  try {
    const url = protocol === 'gemini' ? normalizeGeminiEndpoint(baseUrl)
      : new URL(baseUrl || (protocol === 'anthropic' ? 'https://api.anthropic.com' : 'https://api.openai.com/v1'));
    url.username = ''; url.password = ''; url.search = ''; url.hash = '';
    endpoint = url.toString().replace(/\/+$/, '');
  } catch { endpoint = ''; }
  const native = protocol === 'anthropic' ? endpoint === 'https://api.anthropic.com'
    : protocol === 'gemini' ? /^https:\/\/generativelanguage\.googleapis\.com\/v1(?:beta)?$/.test(endpoint)
      : endpoint === 'https://api.openai.com/v1';
  // A static gateway credential fences accounts just as an official key does.
  // Dynamic providers pass the scope of the source credential used for exchange,
  // not a rotating access token or a provider name shared by every account.
  if (!nonempty(credentialScopeId)) credentialScopeId = createCredentialScopeId(staticApiKey);
  const enabled = key => capabilities.translation !== true
    && (capabilities[key] ?? (key === 'nativeReasoningState' && PROTOCOLS.has(protocol) ? Boolean(endpoint) : native)) === true;
  return {
    protocol,
    origin: { providerId: providerId || protocol, endpointFingerprint: hash(endpoint), model, credentialScopeId },
    capabilities: {
      nativeReasoningState: enabled('nativeReasoningState'),
      promptCaching: Boolean(endpoint) && capabilities.translation !== true && (capabilities.promptCaching ?? true) === true,
      parallelToolCalls: Boolean(endpoint) && capabilities.translation !== true && (capabilities.parallelToolCalls ?? true) === true,
      eagerInputStreaming: protocol === 'anthropic' && enabled('eagerInputStreaming'),
    },
    diagnostics: { capabilitySource: capabilities.translation ? 'translation-disabled' : native ? 'native-endpoint'
      : protocol === 'openai-responses' && /^wss?:/.test(endpoint) ? 'responses-websocket' : 'custom-endpoint-protocol' },
  };
}

/** Models with documented prefix binding and native runtime instruction updates.
 * Do not apply modern-only wire requirements to legacy extended-thinking routes.
 */
export function supportsAnthropicPreservedThinking(model) {
  const id = String(model || '').toLowerCase().split('/').at(-1)
    .replace(/^(?:(?:us|eu|apac|global)\.)?anthropic\./, '');
  const suffix = '(?:[-@]\\d{8})?(?:-v\\d+(?::\\d+)?)?(?:-latest)?$';
  return new RegExp('^claude-(?:fable|mythos)-5(?:[-.][12])?' + suffix).test(id)
    || new RegExp('^claude-opus-(?:5(?:[.-]5)?|4[.-]8)' + suffix).test(id)
    || new RegExp('^claude-(?:sonnet|haiku)-5[.-]5' + suffix).test(id);
}

// These are replay-only server content, never client tool calls. Keep the list
// explicit: accepting arbitrary *_tool_result or unknown blocks would also let
// malformed/unsigned reasoning hide inside a supposedly replayable envelope.
const ANTHROPIC_TOOL_USES = new Set(['tool_use', 'server_tool_use', 'mcp_tool_use']);
const ANTHROPIC_SERVER_RESULTS = new Set([
  'web_search_tool_result', 'web_fetch_tool_result', 'code_execution_tool_result',
  'bash_code_execution_tool_result', 'text_editor_code_execution_tool_result',
  'tool_search_tool_result', 'mcp_tool_result',
]);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function opaqueAnthropicBlock(item) {
  if (item.type === 'fallback') return nonempty(item.model);
  if (['server_tool_use', 'mcp_tool_use'].includes(item.type)) {
    return nonempty(item.id) && nonempty(item.name) && record(item.input);
  }
  if (ANTHROPIC_SERVER_RESULTS.has(item.type)) {
    return nonempty(item.tool_use_id) && (typeof item.content === 'string'
      || (item.content !== null && typeof item.content === 'object'));
  }
  return item.type === 'container_upload' && nonempty(item.file_id);
}

function projectItems(protocol, items, responsesArguments) {
  let codecs;
  if (responsesArguments !== undefined) {
    if (protocol !== 'openai-responses' || responsesArguments?.version !== 1 || !Array.isArray(responsesArguments.tools)) {
      throw new ProviderStateError('invalid Responses argument projection');
    }
    codecs = new Map(responsesArguments.tools);
  }
  const projection = { content: '', toolCalls: [] };
  for (const item of items) {
    if (!item || typeof item !== 'object') throw new ProviderStateError('invalid item');
    if (protocol === 'openai-responses') {
      if (item.status && !['completed', 'incomplete'].includes(item.status)) throw new ProviderStateError('unfinished item');
      if (item.type === 'reasoning') {
        if (!nonempty(item.encrypted_content)) throw new ProviderStateError('reasoning missing encrypted content');
      } else if (item.type === 'message' && item.role === 'assistant' && Array.isArray(item.content)) {
        for (const part of item.content) {
          if (part.type !== 'output_text' || typeof part.text !== 'string') throw new ProviderStateError('unsupported message part');
          projection.content += part.text;
        }
      } else if (item.type === 'function_call' && nonempty(item.call_id) && nonempty(item.name) && typeof item.arguments === 'string') {
        projection.toolCalls.push({ id: item.call_id, name: item.name, input: decodeResponsesInput(JSON.parse(item.arguments), codecs?.get(item.name), item.arguments) });
      } else throw new ProviderStateError('unsupported Responses item');
    } else if (protocol === 'anthropic') {
      if (item.type === 'thinking' && typeof item.thinking === 'string' && nonempty(item.signature)) continue;
      if (item.type === 'redacted_thinking' && nonempty(item.data)) continue;
      if (opaqueAnthropicBlock(item)) continue;
      if (item.type === 'text' && typeof item.text === 'string') projection.content += item.text;
      else if (item.type === 'tool_use' && nonempty(item.id) && nonempty(item.name) && item.input && typeof item.input === 'object') {
        projection.toolCalls.push({ id: item.id, name: item.name, input: item.input });
      } else throw new ProviderStateError('unsupported or unsigned Anthropic block');
    } else if (protocol === 'gemini') {
      if (item.type !== 'part' || !record(item.part)) throw new ProviderStateError('invalid Gemini part');
      const part = item.part;
      if (part.thoughtSignature !== undefined && !nonempty(part.thoughtSignature)) {
        throw new ProviderStateError('invalid Gemini thought signature');
      }
      if (part.functionCall) {
        const call = part.functionCall;
        const id = item.toolCallId || call.id;
        if (!nonempty(id) || !nonempty(call.name) || (call.args !== undefined && !record(call.args))) {
          throw new ProviderStateError('invalid Gemini function call');
        }
        projection.toolCalls.push({ id, name: call.name, input: call.args ?? {} });
      } else if (typeof part.text === 'string') {
        if (part.thought !== true) projection.content += part.text;
      } else if (!nonempty(part.thoughtSignature)) {
        throw new ProviderStateError('unsupported Gemini part');
      }
    } else if (protocol === 'openai-chat-completions') {
      if (item.type !== 'assistant_message') throw new ProviderStateError('unsupported Chat Completions item');
      if (item.content !== undefined && item.content !== null && typeof item.content !== 'string') {
        throw new ProviderStateError('invalid Chat Completions content');
      }
      if (item.reasoning_opaque !== undefined && !nonempty(item.reasoning_opaque)) {
        throw new ProviderStateError('invalid Chat Completions reasoning_opaque');
      }
      for (const field of ['reasoning_text', 'reasoning_content', 'reasoning']) {
        if (item[field] !== undefined && typeof item[field] !== 'string') {
          throw new ProviderStateError(`invalid Chat Completions ${field}`);
        }
      }
      if (typeof item.content === 'string') projection.content += item.content;
      if (item.tool_calls !== undefined) {
        if (!Array.isArray(item.tool_calls)) throw new ProviderStateError('invalid Chat Completions tool_calls');
        for (const tc of item.tool_calls) {
          if (!record(tc) || !nonempty(tc.id) || (tc.type && tc.type !== 'function')
              || !record(tc.function) || !nonempty(tc.function.name) || typeof tc.function.arguments !== 'string') {
            throw new ProviderStateError('invalid Chat Completions tool call');
          }
          const parsed = JSON.parse(tc.function.arguments);
          if (!record(parsed)) throw new ProviderStateError('invalid Chat Completions tool arguments');
          projection.toolCalls.push({ id: tc.id, name: tc.function.name, input: parsed });
        }
      }
    }
  }
  return projection;
}

/** Whether native signatures bind the complete assistant projection. */
export function hasSignedProviderState(state) {
  // Do not trust a possibly damaged discriminator to decide whether signatures
  // exist: a protocol edit must not downgrade a signed turn to unsigned replay.
  return Array.isArray(state?.items) && state.items.some(item =>
    ['thinking', 'redacted_thinking'].includes(item?.type)
    || nonempty(item?.part?.thoughtSignature)
    || nonempty(item?.reasoning_opaque));
}

// The semantic digest alone cannot detect equivalent wire edits such as
// stripping optional nulls. Retain the raw call bytes and codec together.
function responsesWireDigest(state) {
  return hash(stable({ codecs: state.responsesArguments,
    calls: state.items.filter(item => item?.type === 'function_call') }));
}

export function createProviderState({ context, identity, items, responseId, requestBody, responsesArguments }) {
  if (!context?.capabilities?.nativeReasoningState || !validOrigin(context.origin) || !requestOwner(identity)) {
    if (context?.protocol === 'anthropic' && Array.isArray(items)
      && items.some(item => ANTHROPIC_TOOL_USES.has(item?.type))
      && items.some(item => ['thinking', 'redacted_thinking'].includes(item?.type))) {
      const missing = [!context?.capabilities?.nativeReasoningState && 'nativeReasoningState (disabled by route policy)',
        !validOrigin(context?.origin) && 'credentialScopeId (configure a route credential)',
        !requestOwner(identity) && 'request identity (instance/owner/session/VP/thread)'].filter(Boolean).join(', ');
      throw new ProviderStateError(`signed tool turn requires ${missing}; preserve the signed response and correct the route before retrying`);
    }
    if (context?.protocol === 'gemini' && hasSignedProviderState({ protocol: 'gemini', items })
      && items.some(item => item?.part?.functionCall)) {
      throw new ProviderStateError('signed Gemini tool turn requires nativeReasoningState, credential scope and request identity');
    }
    if (context?.protocol === 'openai-chat-completions' && hasSignedProviderState({ protocol: 'openai-chat-completions', items })
      && items.some(item => Array.isArray(item?.tool_calls) && item.tool_calls.length > 0)) {
      throw new ProviderStateError('signed Chat Completions tool turn requires nativeReasoningState, credential scope and request identity');
    }
    return null;
  }
  if (!Array.isArray(items) || !items.length) return null;
  // Explicit WebSocket routes also need the exact output prefix for zero-reasoning tool turns.
  // On unverified custom HTTP Responses gateways, only persist native replay state
  // when the gateway actually returned a validated encrypted reasoning item.
  // Gateways that omit encrypted reasoning keep legacy function_call replay.
  if (context.protocol === 'openai-responses'
    && context.diagnostics?.capabilitySource === 'custom-endpoint-protocol'
    && !items.some(item => item?.type === 'reasoning' && nonempty(item.encrypted_content))) {
    return null;
  }
  const state = { version: 1, protocol: context.protocol, origin: clone(context.origin), owner: requestOwner(identity),
    ...(nonempty(responseId) ? { responseId } : {}), items: clone(items) };
  if (!PROTOCOLS.has(state.protocol)) return null;
  if (context.protocol === 'openai-responses' && responsesArguments !== undefined) {
    state.version = 2;
    state.responsesArguments = clone(responsesArguments);
    state.responsesWireDigest = responsesWireDigest(state);
  }
  if (providerStateBytes(state) > MAX_PROVIDER_STATE_BYTES) throw new ProviderStateError('state exceeds byte budget');
  try { state.projectionDigest = providerProjectionDigest(projectItems(state.protocol, state.items, state.responsesArguments)); }
  catch (error) {
    if (state.protocol === 'anthropic' && items.some(item => ANTHROPIC_TOOL_USES.has(item?.type))
      && items.some(item => ['thinking', 'redacted_thinking'].includes(item?.type))) throw error;
    if (state.protocol === 'gemini' && hasSignedProviderState(state)) throw error;
    if (state.protocol === 'openai-chat-completions' && hasSignedProviderState(state)) throw error;
    return null; // unsupported/partial optional state is not replayable
  }
  if (state.protocol === 'anthropic' && requestBody && hasThinking(items)
      && supportsAnthropicPreservedThinking(requestBody.model)) {
    state.requestPrefix = anthropicRequestPrefix(requestBody);
  }
  // Replay checks the final envelope, including its projection digest.
  if (providerStateBytes(state) > MAX_PROVIDER_STATE_BYTES) throw new ProviderStateError('state exceeds byte budget');
  return state;
}

const hasThinking = items => items.some(item => ['thinking', 'redacted_thinking'].includes(item?.type));
const withoutCacheMarker = block => {
  if (!block || typeof block !== 'object') return block;
  const { cache_control, ...rest } = block;
  return rest;
};

// Only strip protocol cache markers, not identically named keys in tool inputs.
function anthropicRequestPrefix(body, messageCount = body?.messages?.length) {
  if (!Array.isArray(body?.messages) || !Number.isSafeInteger(messageCount)
    || messageCount < 0 || messageCount > body.messages.length) {
    throw new ProviderStateError('invalid Anthropic request prefix');
  }
  const thinkingChain = [];
  const messages = body.messages.slice(0, messageCount).map(message => ({ ...message,
    content: Array.isArray(message.content) ? message.content.filter(block => {
      if (!['thinking', 'redacted_thinking'].includes(block?.type)) return true;
      thinkingChain.push(hash(stable(block)));
      return false;
    }).map(withoutCacheMarker) : typeof message.content === 'string'
      ? [{ type: 'text', text: message.content }] : message.content,
  }));
  return { version: 1, digest: hash(stable({
    // Adding a cache breakpoint converts shorthand text into a block array.
    // Canonicalize that equivalent representation, not arbitrary business data.
    system: Array.isArray(body.system) ? body.system.map(withoutCacheMarker)
      : typeof body.system === 'string' ? [{ type: 'text', text: body.system }] : body.system,
    tools: Array.isArray(body.tools) ? body.tools.map(withoutCacheMarker) : [],
    messages,
  })), thinkingChain };
}

/** Validate finalized Anthropic wire prefixes after translation, caching and extraBody.
 * Entries refer to the actual wire assistant index, not a UnifiedMessage index.
 * No prompt content is persisted; legacy states without prefix metadata remain readable.
 * This deliberately fails closed, never rewriting or silently dropping signed blocks.
 * @param {object} body finalized wire request (system, tools, messages)
 * @param {{state: object, messageIndex: number}[]} entries replayed native states
 */
export function validateAnthropicRequestPrefixes(body, entries) {
  for (const { state, messageIndex } of entries) {
    if (state?.protocol !== 'anthropic' || !state.requestPrefix) continue;
    const expected = state.requestPrefix;
    if (expected.version !== 1 || !Array.isArray(expected.thinkingChain)
      || body?.messages?.[messageIndex]?.role !== 'assistant') {
      throw new ProviderStateError('invalid Anthropic request prefix metadata');
    }
    const actual = anthropicRequestPrefix(body, messageIndex);
    // Removing only the oldest reasoning is allowed; a gap or reintroduced block
    // is not. Message edits remain fenced by the independent content digest.
    const offset = expected.thinkingChain.length - actual.thinkingChain.length;
    if (expected.digest !== actual.digest || offset < 0
      || actual.thinkingChain.some((value, index) => value !== expected.thinkingChain[offset + index])) {
      throw new ProviderStateError('Anthropic request prefix changed; keep system, tools and earlier messages unchanged or start a new context');
    }
  }
}

function signedToolState(state, message) {
  if (state?.protocol === 'gemini' || state?.items?.some?.(item => nonempty(item?.part?.thoughtSignature))) {
    return (message?.toolCalls?.length > 0 || state.items?.some?.(item => item?.part?.functionCall))
      && (!Array.isArray(state.items) || hasSignedProviderState(state));
  }
  if (state?.protocol === 'openai-chat-completions' || state?.items?.some?.(item => nonempty(item?.reasoning_opaque))) {
    return (message?.toolCalls?.length > 0 || state.items?.some?.(item => Array.isArray(item?.tool_calls) && item.tool_calls.length > 0))
      && (!Array.isArray(state.items) || hasSignedProviderState(state));
  }
  return (state?.protocol === 'anthropic' || hasSignedProviderState(state))
    && (message?.toolCalls?.length > 0 || state.items?.some?.(item => ANTHROPIC_TOOL_USES.has(item?.type)))
    && (!Array.isArray(state.items) || hasThinking(state.items));
}

export function bindProviderState(state, message) {
  if (!state) return null;
  if (state.projectionDigest !== providerProjectionDigest(message)) {
    if (signedToolState(state, message)) throw new ProviderStateError('assistant projection changed in signed tool turn');
    return null;
  }
  return state;
}

/** Returns cloned native payload only after all fences. Never mutates history. */
export function replayProviderState(message, context, identity, { required = false } = {}) {
  const state = message?.providerState;
  if (!state) {
    if (required) throw new ProviderStateError('paused assistant response is missing native provider state');
    return null;
  }
  let reason = '';
  const projectedResponses = state.version === 2 && state.protocol === 'openai-responses';
  if (!PROTOCOLS.has(state.protocol) || (state.version !== 1 && !projectedResponses)
    || (!projectedResponses && state.responsesArguments !== undefined)) reason = 'unknown schema';
  else if (!context?.capabilities?.nativeReasoningState || state.protocol !== context.protocol) reason = 'protocol/capability changed';
  else if (!validOrigin(context.origin) || hash(state.origin) !== hash(context.origin)) reason = 'origin changed';
  else if (!requestOwner(identity) || hash(state.owner) !== hash(requestOwner(identity))) reason = 'owner changed';
  else if (providerStateBytes(state) > MAX_PROVIDER_STATE_BYTES) reason = 'state exceeds byte budget';
  else {
    try {
      if (projectedResponses && (!state.responsesArguments || state.responsesWireDigest !== responsesWireDigest(state))) {
        reason = 'Responses wire arguments changed';
      } else if (state.projectionDigest !== providerProjectionDigest(message)
        || state.projectionDigest !== providerProjectionDigest(projectItems(state.protocol, state.items, state.responsesArguments))) reason = 'projection changed';
    } catch { reason = 'invalid native items'; }
  }
  if (reason) {
    if (required || signedToolState(state, message)) throw new ProviderStateError(reason);
    return null;
  }
  return clone(state.items);
}

/** Mandatory normalization AFTER extraBody; generated input/storage cannot be overridden. */
export function applyResponsesContinuity(body, { context, identity, input, onProviderDiagnostics }) {
  body.input = input;
  delete body.previous_response_id;
  body.store = false;
  if (context?.capabilities?.nativeReasoningState && validOrigin(context.origin) && requestOwner(identity)) {
    body.include = [...new Set([...(Array.isArray(body.include) ? body.include.filter(v => typeof v === 'string') : []), 'reasoning.encrypted_content'])];
  } else if (Array.isArray(body.include)) {
    body.include = body.include.filter(item => item !== 'reasoning.encrypted_content');
    if (!body.include.length) delete body.include;
  }
  delete body.prompt_cache_key;
  const key = context?.capabilities?.promptCaching && createPromptCacheKey(identity, context);
  if (key) body.prompt_cache_key = key;
  if (context?.capabilities?.parallelToolCalls) {
    // Capability permits parallel calls; only default it on when tools are present
    // and never override an explicit opt-out.
    if (body.parallel_tool_calls === undefined && Array.isArray(body.tools) && body.tools.length > 0) {
      body.parallel_tool_calls = true;
    }
  } else delete body.parallel_tool_calls;
  onProviderDiagnostics?.({ ...context?.diagnostics, nativeReasoningState: Boolean(body.include?.includes('reasoning.encrypted_content')),
    promptCaching: key ? 'sent-unverified' : 'not-sent' });
  return Boolean(key);
}

/** Mandatory normalization AFTER extraBody for Chat Completions; messages/storage/cache-key cannot be spoofed. */
export function applyChatCompletionsContinuity(body, { context, identity, messages, onProviderDiagnostics }) {
  body.messages = messages;
  delete body.store;
  delete body.prompt_cache_key;
  const key = context?.capabilities?.promptCaching && createPromptCacheKey(identity, context);
  if (key) body.prompt_cache_key = key;
  if (context?.capabilities?.parallelToolCalls) {
    if (body.parallel_tool_calls === undefined && Array.isArray(body.tools) && body.tools.length > 0) {
      body.parallel_tool_calls = true;
    }
  } else {
    delete body.parallel_tool_calls;
  }
  onProviderDiagnostics?.({
    ...context?.diagnostics,
    nativeReasoningState: Boolean(context?.capabilities?.nativeReasoningState && validOrigin(context.origin) && requestOwner(identity)),
    promptCaching: key ? 'sent-unverified' : 'not-sent',
  });
  return Boolean(key);
}

/** Remove wire cache markers, not signed blocks or keys inside tool arguments. */
export function stripAnthropicCaching(body) {
  const { cache_control, ...plain } = body;
  if (Array.isArray(plain.system)) plain.system = plain.system.map(withoutCacheMarker);
  if (Array.isArray(plain.tools)) plain.tools = plain.tools.map(withoutCacheMarker);
  if (Array.isArray(plain.messages)) plain.messages = plain.messages.map(message => ({ ...message,
    content: Array.isArray(message.content) ? message.content.map(block =>
      ['thinking', 'redacted_thinking'].includes(block?.type) ? block : withoutCacheMarker(block)) : message.content,
  }));
  return plain;
}

/** At most three cache breakpoints. Never modifies signed assistant blocks. */
export function applyAnthropicCaching(body, context, onProviderDiagnostics) {
  body = stripAnthropicCaching(body);
  let sent = false;
  if (context?.capabilities?.promptCaching && validOrigin(context.origin)) {
    if (typeof body.system === 'string' && body.system) body.system = [{ type: 'text', text: body.system }];
    if (Array.isArray(body.system) && body.system.length) {
      body.system[body.system.length - 1] = { ...body.system.at(-1), cache_control: { type: 'ephemeral' } };
      sent = true;
    }
    if (body.tools?.length) {
      body.tools[body.tools.length - 1] = { ...body.tools.at(-1), cache_control: { type: 'ephemeral' } };
      sent = true;
    }
    // Latest complete user/tool_result boundary, not every growing message.
    for (let index = (body.messages?.length || 0) - 1; index >= 0; index--) {
      const message = body.messages[index];
      if (message.role !== 'user') continue;
      if (typeof message.content === 'string' && message.content) message.content = [{ type: 'text', text: message.content }];
      const last = Array.isArray(message.content) ? message.content.at(-1) : null;
      if (!['text', 'tool_result'].includes(last?.type)) continue;
      message.content[message.content.length - 1] = { ...last, cache_control: { type: 'ephemeral' } };
      sent = true;
      break;
    }
  }
  onProviderDiagnostics?.({ ...context?.diagnostics, promptCaching: sent ? 'sent-unverified' : 'not-sent' });
  return { body, sent };
}

export function reasoningUsage(usage, protocol) {
  const value = protocol === 'anthropic'
    ? usage?.output_tokens_details?.thinking_tokens
    : protocol === 'openai-chat-completions'
      ? (usage?.completion_tokens_details?.reasoning_tokens ?? usage?.reasoning_tokens)
      : usage?.output_tokens_details?.reasoning_tokens;
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? { reasoningTokens: value } : {};
}

/** Which counters the provider actually reported, before legacy zero defaults. */
export function hasUsageCounts(usage, fields = ['input_tokens', 'output_tokens']) {
  return fields.every(key => Number.isSafeInteger(usage?.[key]) && usage[key] >= 0);
}

export function reportedUsageFields(usage, protocol) {
  const counts = protocol === 'openai-chat-completions'
    ? {
        inputTokens: usage?.prompt_tokens ?? usage?.input_tokens,
        outputTokens: usage?.completion_tokens ?? usage?.output_tokens,
        cacheReadTokens: usage?.prompt_tokens_details?.cached_tokens ?? usage?.input_tokens_details?.cached_tokens,
        cacheWriteTokens: undefined,
        reasoningTokens: usage?.completion_tokens_details?.reasoning_tokens ?? usage?.reasoning_tokens,
      }
    : {
        inputTokens: usage?.input_tokens,
        outputTokens: usage?.output_tokens,
        cacheReadTokens: protocol === 'anthropic' ? usage?.cache_read_input_tokens : usage?.input_tokens_details?.cached_tokens,
        cacheWriteTokens: protocol === 'anthropic' ? usage?.cache_creation_input_tokens : undefined,
        reasoningTokens: protocol === 'anthropic' ? usage?.output_tokens_details?.thinking_tokens : usage?.output_tokens_details?.reasoning_tokens,
      };
  return Object.keys(counts).filter(key => Number.isSafeInteger(counts[key]) && counts[key] >= 0);
}
