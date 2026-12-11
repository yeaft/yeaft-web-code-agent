import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OpenAIResponsesAdapter } from '../../../agent/yeaft/llm/openai-responses.js';
import { AnthropicAdapter } from '../../../agent/yeaft/llm/anthropic.js';
import { GeminiAdapter } from '../../../agent/yeaft/llm/gemini.js';
import { LLMInvalidRequestError, LLMServerError, parseRetryAfterMs } from '../../../agent/yeaft/llm/adapter.js';
import { Engine } from '../../../agent/yeaft/engine.js';
import { NullTrace } from '../../../agent/yeaft/debug-trace.js';
import { ConversationStore } from '../../../agent/yeaft/conversation/persist.js';
import { closeConversationHistoryIndexes } from '../../../agent/yeaft/conversation/history-index.js';
import { ToolRegistry } from '../../../agent/yeaft/tools/registry.js';
import discoverToolsTool from '../../../agent/yeaft/tools/discover-tools.js';
import { buildToolIntentText, resolveActiveToolNames } from '../../../agent/yeaft/tools/activation.js';

const json = value => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
const sse = events => new Response(events.map(event => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`).join(''), {
  headers: { 'content-type': 'text/event-stream' },
});
const responsesFailure = (code, message, headers) => ({
  type: 'response.failed', response: { status: 'failed', error: { code, message, headers } },
});
async function collect(generator) {
  const seen = [];
  for await (const event of generator) seen.push(event);
  return seen;
}

const responsesTool = (id, ...args) => ({ type: 'function_call', call_id: id, name: 'Tool', arguments: args.length ? args[0] : '{}' });
const responsesSlot = (index, args) => [
  { type: 'response.output_item.added', output_index: index, item: responsesTool(`call-${index}`, '') },
  { type: 'response.function_call_arguments.delta', output_index: index, delta: args },
  { type: 'response.function_call_arguments.done', output_index: index, arguments: args },
];
const responsesEnd = (output = [], status = 'completed') => ({ type: `response.${status}`, response: {
  status, output, usage: { input_tokens: 10, output_tokens: 25 },
} });
const anthropicTool = (id, input = {}) => ({ type: 'tool_use', id, name: 'Tool', input });
const anthropicSlot = (index, input) => [
  { type: 'content_block_start', index, content_block: anthropicTool(`call-${index}`) },
  { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: input } },
  { type: 'content_block_stop', index },
];
const anthropicEnd = (stop_reason = 'tool_use') => [
  { type: 'message_delta', delta: { stop_reason }, usage: { output_tokens: 25 } },
  { type: 'message_stop' },
];
const fixtures = [
  { protocol: 'openai-responses', create: () => new OpenAIResponsesAdapter({ apiKey: 'synthetic', baseUrl: 'https://proxy.invalid' }),
    invalidJson: () => ({ status: 'completed', output: [responsesTool('good'), responsesTool('bad', '{"PRIVATE":')], usage: {} }),
    invalidSse: () => [...responsesSlot(0, '{}'), ...responsesSlot(1, '{"PRIVATE":'), responsesEnd()],
    validJson: () => ({ status: 'completed', output: [responsesTool('empty'), responsesTool('object', '{"value":1}')], usage: {} }) },
  { protocol: 'anthropic', create: () => new AnthropicAdapter({ apiKey: 'synthetic', baseUrl: 'https://proxy.invalid' }),
    invalidJson: () => ({ content: [anthropicTool('good'), anthropicTool('bad', ['PRIVATE'])], stop_reason: 'tool_use', usage: {} }),
    invalidSse: () => [...anthropicSlot(0, '{}'), ...anthropicSlot(1, '{"PRIVATE":'), ...anthropicEnd()],
    validJson: () => ({ content: [anthropicTool('empty'), anthropicTool('object', { value: 1 })], stop_reason: 'tool_use', usage: {} }) },
];

afterEach(() => vi.unstubAllGlobals());

describe('Responses retries failed streams without replaying tools', () => {
  const adapter = fixtures[0].create;
  const partial = [
    { type: 'response.output_item.added', output_index: 1, item: responsesTool('unfinished', '') },
    { type: 'response.function_call_arguments.delta', output_index: 1, delta: '{"PRIVATE":' },
  ];
  const truncated = [...responsesSlot(0, '{}'), ...partial];
  const retryPolicy = { maxRetries: 2, baseDelayMs: 1, maxDelayMs: 5, jitterRatio: 0 };

  function createEngine(options = {}) {
    const execute = vi.fn(async () => 'executed once');
    const registry = new ToolRegistry();
    registry.register({ name: 'Tool', description: 'test', parameters: { type: 'object', properties: {} }, execute });
    return { execute, engine: new Engine({ adapter: adapter(), trace: new NullTrace(), toolRegistry: registry,
      config: { model: 'test-model', maxOutputTokens: 1024, projectDocMaxBytes: 0, llmRetry: retryPolicy }, ...options }) };
  }

  it('retries EOF and transient terminal errors, keeping text and completed tool results', async () => {
    const now = Date.UTC(2026, 10, 23);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      for (const date of ['Sat, 01 Jan 2050 00:00:00 GMT', 'Saturday, 01-Jan-50 00:00:00 GMT', 'Sat Jan  1 00:00:00 2050']) {
        expect(parseRetryAfterMs(date)).toBe(Date.UTC(2050, 0, 1) - now);
      }
      for (const date of ['9999-01', 'Tue, 31 Nov 2026 00:00:00 GMT', 'Mon, 01 Dec 2026 00:00:00 GMT',
        'Tuesday, 01-Dec-76 00:00:00 GMT', 'Sun, 22 Nov 2026 23:59:59 GMT']) {
        expect(parseRetryAfterMs(date), date).toBeNull();
      }
      expect(parseRetryAfterMs('0.005')).toBe(5);
      expect(parseRetryAfterMs('0')).toBeNull();
    } finally {
      clock.mockRestore();
    }
    const dir = await mkdtemp(join(tmpdir(), 'responses-stream-retry-'));
    try {
      const store = new ConversationStore(dir);
      const cases = [
        { session: 'eof-without-prefix' },
        { session: 'eof-with-prefix', prefix: 'I will check this. ' },
        { session: 'server-error', failure: { type: 'response.failed', response: {
          status: 'failed', error: { code: 'server_error', message: 'temporary upstream failure', headers: { 'Retry-After': '9999-01' } },
          output: [{ ...responsesTool('call-0'), status: 'completed' }, { ...responsesTool('unfinished', '{'), status: 'incomplete' }],
        } } },
        { session: 'http-date', failure: responsesFailure('server_error', 'Temporary failure.', {
          'Retry-After': new Date(Date.now() + 60_000).toUTCString(),
        }), delayMs: 5, reason: 'transient_retry_after' },
        { session: 'overloaded', failure: responsesFailure('server_is_overloaded', 'overloaded', { 'Retry-After': 0.006 }),
          delayMs: 5, reason: 'transient_retry_after' },
        { session: 'limited-after-tool', prefix: 'I checked this. ', afterTool: true,
          failure: responsesFailure('rate_limit_exceeded', 'Try again in 3ms.', { 'Retry-After': '0.004' }),
          delayMs: 4, reason: 'rate_limit_retry_after' },
        { session: 'legacy-error', failure: { type: 'response.error', error: { code: 'slow_down', message: 'Try again in 3ms.' } },
          delayMs: 3, reason: 'rate_limit_retry_after' },
        { session: 'http-retry-after', failure: responsesFailure('server_error', 'Temporary error.', { 'Retry-After': { toString: null } }),
          httpRetryAfter: '0.003', delayMs: 3, reason: 'transient_retry_after' },
        // Production shape (gpt via copilot-proxy-server): created, then failed with no error at all.
        { session: 'failed-without-code', failure: { type: 'response.failed', response: { status: 'failed' } } },
      ];
      for (const { session, prefix = '', afterTool = false, failure, httpRetryAfter,
        delayMs = 1, reason = 'transient_backoff' } of cases) {
        const requests = [];
        const cancel = vi.fn();
        const toolResponse = () => sse([...responsesSlot(0, '{}'), responsesEnd([responsesTool('call-0')])]);
        const failureRequest = afterTool ? 1 : 0;
        const fetch = vi.fn(async (_url, init) => {
          requests.push(JSON.parse(init.body));
          const attempt = requests.length - 1;
          if (attempt === (afterTool ? 0 : 1)) return toolResponse();
          if (attempt === failureRequest) {
            const events = [...(prefix ? [{ type: 'response.output_text.delta', delta: prefix }] : []), ...truncated];
            if (!failure) return sse(events);
            // A terminal failure must cancel the reader without waiting for EOF.
            return new Response(new ReadableStream({
              start(controller) {
                const text = [...events, failure].map(event => `data: ${JSON.stringify(event)}\n\n`).join('');
                controller.enqueue(new TextEncoder().encode(text));
              },
              cancel,
            }), { headers: { 'content-type': 'text/event-stream', ...(httpRetryAfter ? { 'retry-after': httpRetryAfter } : {}) } });
          }
          return json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'Checked.' }] }], usage: {} });
        });
        vi.stubGlobal('fetch', fetch);
        const { engine, execute } = createEngine({ conversationStore: store, yeaftDir: dir });
        const seen = await collect(engine.query({ prompt: 'Use Tool', sessionId: session }));
        expect(seen.filter(e => e.type === 'llm_retry'), session).toEqual([expect.objectContaining({
          attempt: 1, maxRetries: 2, reason, delayMs, recoveryMode: prefix ? 'continue' : 'restart',
        })]);
        expect(cancel).toHaveBeenCalledTimes(failure ? 1 : 0);
        expect(fetch).toHaveBeenCalledTimes(3);
        expect(execute).toHaveBeenCalledTimes(1);
        expect(execute.mock.calls[0][0]).toEqual({});
        expect(seen.filter(e => e.type === 'tool_call')).toHaveLength(1);
        expect(seen.filter(e => e.type === 'text_delta').map(e => e.text).join('')).toBe(`${prefix}Checked.`);
        expect(seen.some(e => e.type === 'error')).toBe(false);
        expect(seen.filter(e => e.type === 'turn_end' && e.terminal)).toEqual([
          expect.objectContaining({ stopReason: 'end_turn' }),
        ]);
        const persisted = store.loadRecentBySession(session, 50);
        expect(persisted.flatMap(row => row.toolCalls || [])).toHaveLength(1);
        expect(persisted.filter(row => row.role === 'tool')).toHaveLength(1);
        const retry = requests[failureRequest + 1].input;
        expect(JSON.stringify(retry)).not.toMatch(/PRIVATE|unfinished/);
        if (afterTool) {
          const results = input => input.filter(item => item.type === 'function_call_output');
          expect(results(retry)).toEqual([expect.objectContaining({ call_id: 'call-0', output: 'executed once' })]);
          expect(results(retry)).toEqual(results(requests[failureRequest].input));
        }
        if (prefix) {
          expect(JSON.stringify(retry)).toContain(prefix);
          expect(persisted.filter(row => row.content === prefix)).toEqual([
            expect.objectContaining({ role: 'assistant', incomplete: true, stopReason: 'retry' }),
          ]);
        } else expect(retry).toEqual(requests[failureRequest].input);
      }
    } finally {
      await closeConversationHistoryIndexes();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each(['response.failed', 'error'])('treats a structured Responses %s policy failure as terminal even with incomplete tools', async type => {
    const error = { code: 'content_policy_violation', message: 'do not echo this fixture' };
    const terminal = type === 'error' ? { type, ...error }
      : { type, response: { status: 'failed', output: [{ ...responsesTool('terminal', '{'), status: 'completed' }], error } };
    const fetch = vi.fn(async () => sse([...truncated, terminal]));
    vi.stubGlobal('fetch', fetch);
    const { engine, execute } = createEngine();
    const seen = await collect(engine.query({ prompt: 'Use Tool', manualRetry: {} }));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(execute).not.toHaveBeenCalled();
    expect(seen.filter(e => ['tool_call', 'llm_retry', 'fallback'].includes(e.type))).toEqual([]);
    const failure = seen.find(e => e.type === 'error');
    expect(failure).toMatchObject({ retryable: false, reason: 'content_policy_denied' });
    expect(failure.error.message).not.toContain('do not echo this fixture');
    expect(failure.manualRetryState).toBeUndefined();
  });

  it('retries known and unknown failures without running rejected tools, but never replays hosted tools or published calls', async () => {
    const headers = { 'Retry-After': '0.001' };
    // Ordinary failed responses still use the bounded retry budget. A mention
    // of a policy code in free text must not be mistaken for a policy verdict.
    for (const error of [
      { code: 'invalid_request_error', message: 'Bad request.' },
      { code: 'insufficient_quota', type: 'rate_limit_error', message: 'Quota exhausted.' },
      { code: 'unrecognized_code', message: 'Try again in 1ms. Prior request mentioned content_policy_violation.' },
      { message: 'No structured error code.' },
    ]) {
      const fetch = vi.fn(async () => sse([...truncated, {
        type: 'response.failed', response: { status: 'failed', error: { ...error, headers } },
      }]));
      vi.stubGlobal('fetch', fetch);
      const { engine, execute } = createEngine();
      const seen = await collect(engine.query({ prompt: 'Use Tool' }));
      expect(fetch).toHaveBeenCalledTimes(1 + retryPolicy.maxRetries);
      expect(execute).not.toHaveBeenCalled();
      expect(seen.filter(e => e.type === 'tool_call')).toEqual([]);
      expect(seen.filter(e => e.type === 'llm_retry').map(e => [e.attempt, e.reason])).toEqual([[1, 'transient_backoff'], [2, 'transient_backoff']]);
      expect(seen.filter(e => e.type === 'error')).toEqual([expect.objectContaining({
        retryable: true, retryExhausted: true, retryAttempts: 2, maxRetries: 2,
        error: expect.objectContaining({ code: error.code || 'failed', message: error.message }),
      })]);
      expect(seen.filter(e => e.type === 'turn_end' && e.terminal)).toEqual([
        expect.objectContaining({ stopReason: 'error' }),
      ]);
    }
    // A context rejection retries through its smaller-request recovery, not an identical replay.
    const overflow = vi.fn(async () => sse([responsesFailure('context_length_exceeded', 'Context too long.', headers)]));
    vi.stubGlobal('fetch', overflow);
    const overflowSeen = await collect(createEngine().engine.query({ prompt: 'Use Tool' }));
    expect(overflowSeen.filter(e => e.type === 'llm_retry').map(e => e.reason)).toEqual(Array(3).fill('context_overflow_recovery'));
    expect(overflow).toHaveBeenCalledTimes(4);
    expect(overflowSeen.filter(e => e.type === 'error')).toEqual([expect.objectContaining({
      error: expect.objectContaining({ name: 'LLMContextError', code: 'context_length_exceeded' }) })]);

    // A failed response can expose completed items only in its terminal payload. A
    // malformed batch never runs; the retry asks once (never stacked) for valid arguments.
    for (const item of [
      { ...responsesTool('terminal', '{'), status: 'completed' },
      { ...responsesTool('call-0', '{"changed":true}'), status: 'completed' },
    ]) {
      const failure = responsesFailure('server_error', 'Temporary error.');
      failure.response.output = [item];
      const requests = [];
      const fetch = vi.fn(async (_url, init) => {
        requests.push(JSON.parse(init.body));
        return requests.length <= 2 ? sse([...responsesSlot(0, '{}'), failure])
          : json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'Checked.' }] }], usage: {} });
      });
      vi.stubGlobal('fetch', fetch);
      const { engine, execute } = createEngine();
      const seen = await collect(engine.query({ prompt: 'Use Tool' }));
      expect(fetch).toHaveBeenCalledTimes(3);
      expect(execute).not.toHaveBeenCalled();
      expect(seen.filter(e => e.type === 'tool_call' || e.type === 'error')).toEqual([]);
      expect(seen.filter(e => e.type === 'llm_retry').map(e => [e.reason, e.errorName])).toEqual(
        Array(2).fill(['unusable_response', 'LLMToolInputError']));
      const nudges = request => JSON.stringify(request.input).split('without usable output and was discarded').length - 1;
      expect(requests.map(nudges)).toEqual([0, 1, 1]);
      expect(seen.filter(e => e.type === 'text_delta').map(e => e.text).join('')).toBe('Checked.');
    }

    // Even a known transient failure is not replayable if the provider might
    // already have executed a hosted tool that Yeaft cannot account for.
    vi.stubGlobal('fetch', vi.fn(async () => sse([responsesFailure('server_error', 'Server error.')])));
    expect(await collect(adapter().stream({ model: 'test-model', messages: [], extraBody: { tools: [{ type: 'web_search' }] } })))
      .toEqual([{ type: 'error', retryable: false, replayUnsafe: true, error: expect.objectContaining({ code: 'server_error' }) }]);

    // Work Center owns the retry decision for a dispatched EngineTurn (runner.failProviderRequest).
    const refusingWorkCenter = { prepareProviderRequest: () => ({ id: 'turn-1' }), startProviderRequest: () => {},
      finishProviderRequest: () => {}, failProviderRequest: (_turn, error) => {
        error.retryable = false;
        error.workItemFailureKind = 'provider_dispatch_unknown';
      } };
    for (const [name, failAfterPublish, query = {}, error = expect.anything()] of [
      ['published call', async function* () {
        yield { type: 'tool_call', id: 'published', name: 'Tool', input: {} };
        throw new LLMServerError('stream ended after tool publication', 0);
      }],
      // `replayUnsafe` outranks even an adapter's own retryable verdict.
      ['provider-run tools', async function* () {
        yield { type: 'error', error: new LLMServerError('overloaded', 529), retryable: true, replayUnsafe: true };
      }],
      // The provider's own reason is reported, not a later lease failure.
      ['work center refused replay', async function* () {
        yield { type: 'provider_metadata', metadata: { protocol: 'gemini', stopReason: 'OTHER' } };
        yield { type: 'stop', stopReason: 'unknown' };
      }, refusingWorkCenter, expect.objectContaining({ name: 'LLMFailedResponseError',
        workItemFailureKind: 'provider_dispatch_unknown', message: expect.stringContaining('without usable output (OTHER)') })],
      // Deterministic HTTP 400 INVALID_ARGUMENT must fail fast without burning retries.
      ['gemini HTTP 400 invalid argument', async function* () {
        throw new LLMInvalidRequestError('Gemini API error (HTTP 400 INVALID_ARGUMENT): bad tool schema', 400, {
          reasonCode: 'invalid_argument', providerStatus: 'INVALID_ARGUMENT',
        });
      }, {}, expect.objectContaining({ name: 'LLMInvalidRequestError', statusCode: 400, providerStatus: 'INVALID_ARGUMENT' })],
    ]) {
      let requests = 0;
      const { engine, execute } = createEngine({ adapter: { async *stream() {
        requests += 1;
        yield* failAfterPublish();
      } } });
      const seen = await collect(engine.query({ prompt: 'Use Tool', ...query }));
      expect(requests, name).toBe(1);
      expect(execute).not.toHaveBeenCalled();
      expect(seen.filter(e => e.type === 'llm_retry')).toEqual([]);
      // Nothing invites the caller (or a parent model) to retry what cannot be replayed.
      expect(seen.filter(e => e.type === 'error')).toEqual([expect.objectContaining({ retryable: false, error })]);
      expect(seen.filter(e => e.type === 'turn_end' && e.terminal)).toEqual([
        expect.objectContaining({ stopReason: 'error' }),
      ]);
    }

    // End-to-end Gemini 400 INVALID_ARGUMENT: no replay on primary, raw secret never leaks into error or fallback events.
    const leakedSecret = 'SYNTHETIC_SECRET_SIGNED_URL_TOKEN_400';
    const gemini400Body = JSON.stringify({
      error: { code: 400, status: 'INVALID_ARGUMENT', message: `Invalid tool declaration echoing ${leakedSecret}` },
    });
    const fetch400 = vi.fn(async () => new Response(gemini400Body, { status: 400, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetch400);
    const { engine: geminiEngine } = createEngine({
      adapter: new GeminiAdapter({ apiKey: 'fixture', baseUrl: 'https://gemini.invalid/v1beta' }),
    });
    const geminiSeen = await collect(geminiEngine.query({ prompt: 'Shorten the PR description' }));
    expect(fetch400).toHaveBeenCalledTimes(1);
    expect(geminiSeen.filter(e => e.type === 'llm_retry')).toEqual([]);
    expect(geminiSeen.filter(e => e.type === 'error')).toEqual([expect.objectContaining({
      retryable: false,
      error: expect.objectContaining({
        name: 'LLMInvalidRequestError',
        statusCode: 400,
        providerStatus: 'INVALID_ARGUMENT',
        message: 'Gemini API error (HTTP 400 INVALID_ARGUMENT)',
      }),
    })]);
    const geminiPublicEvents = geminiSeen.map(({ rawRequest, rawResponse, ...rest }) => rest);
    expect(JSON.stringify(geminiPublicEvents)).not.toContain(leakedSecret);
    // Raw exchange remains available in the debug-only layer.
    expect(geminiSeen.find(e => e.type === 'loop')?.rawResponse?.body).toContain(leakedSecret);

    // When a fallbackModel is configured, HTTP 400 skips primary retries, switches directly to fallback,
    // and never leaks raw provider error body text into the fallback reason event.
    const routedModels = [];
    const geminiForFallback = new GeminiAdapter({ apiKey: 'fixture', baseUrl: 'https://gemini.invalid/v1beta' });
    const fallbackEngine = new Engine({
      adapter: {
        async *stream(req) {
          routedModels.push(req.model);
          if (req.model === 'primary-gemini') {
            yield* geminiForFallback.stream(req);
            return;
          }
          yield { type: 'text_delta', text: 'Recovered on fallback.' };
          yield { type: 'stop', stopReason: 'end_turn' };
        },
      },
      trace: new NullTrace(),
      config: {
        model: 'primary-gemini',
        fallbackModel: 'fallback-claude',
        maxOutputTokens: 1024,
        projectDocMaxBytes: 0,
        llmRetry: retryPolicy,
      },
    });
    const fallbackSeen = await collect(fallbackEngine.query({ prompt: 'Shorten the PR description' }));
    expect(routedModels).toEqual(['primary-gemini', 'fallback-claude']);
    expect(fallbackSeen.filter(e => e.type === 'llm_retry')).toEqual([]);
    expect(fallbackSeen.filter(e => e.type === 'fallback')).toEqual([
      expect.objectContaining({
        from: 'primary-gemini',
        to: 'fallback-claude',
        reason: 'Gemini API error (HTTP 400 INVALID_ARGUMENT)',
      }),
    ]);
    const fallbackPublicEvents = fallbackSeen.map(({ rawRequest, rawResponse, ...rest }) => rest);
    expect(JSON.stringify(fallbackPublicEvents)).not.toContain(leakedSecret);
    expect(fallbackSeen.filter(e => e.type === 'text_delta').map(e => e.text).join('')).toBe('Recovered on fallback.');
  });

  it('does not expand all MCP tools on broad MCP text or tool outputs, while keeping explicit MCP and DiscoverTools activation', async () => {
    const mcpTools = [
      'mcp__github__get',
      'mcp__github__update_pull_request',
      'mcp__ado__list_work_items',
      ...Array.from({ length: 144 }, (_, i) => `mcp__suite__tool_${i}`),
    ];
    const toolNames = ['DiscoverTools', 'Bash', 'FileRead', 'GitRead', ...mcpTools];

    // Production regression: prior tool output mentions MCP, user asks to shorten PR description.
    const toolOutputMessages = [
      { role: 'user', content: 'Review the PR' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'Bash', input: { command: 'gh pr view' } }] },
      { role: 'tool', toolCallId: 'c1', content: 'This diff updates MCP server registration and adds get helpers.' },
    ];
    expect(buildToolIntentText('shorten PR description', toolOutputMessages)).not.toContain('MCP server registration');
    const afterToolOutput = resolveActiveToolNames({
      toolNames,
      prompt: 'shorten PR description',
      messages: toolOutputMessages,
    });
    expect([...afterToolOutput].filter(name => name.startsWith('mcp__'))).toEqual([]);
    expect(afterToolOutput.has('DiscoverTools')).toBe(true);

    // Broad "MCP" wording in a user prompt must not dump all 147 MCP schemas; DiscoverTools handles discovery.
    const broadMcp = resolveActiveToolNames({
      toolNames,
      prompt: 'Explain how MCP works and check our mcp config',
      messages: [],
    });
    expect([...broadMcp].filter(name => name.startsWith('mcp__'))).toEqual([]);
    expect(broadMcp.has('DiscoverTools')).toBe(true);

    // Short bare tool names like "get" alone must not trigger mcp__github__get, nor substring matches.
    const shortWord = resolveActiveToolNames({
      toolNames,
      prompt: 'Please get the latest widget status',
      messages: [],
    });
    expect([...shortWord].filter(name => name.startsWith('mcp__'))).toEqual([]);

    // Explicit canonical MCP tool name activates only that tool.
    const canonical = resolveActiveToolNames({
      toolNames,
      prompt: 'Call mcp__ado__list_work_items for sprint 42',
      messages: [],
    });
    expect([...canonical].filter(name => name.startsWith('mcp__'))).toEqual(['mcp__ado__list_work_items']);

    // Bounded server + tool mention activates only that matching MCP tool.
    const serverAndTool = resolveActiveToolNames({
      toolNames,
      prompt: 'Use github update_pull_request to shorten the PR body',
      messages: [],
    });
    expect([...serverAndTool].filter(name => name.startsWith('mcp__'))).toEqual(['mcp__github__update_pull_request']);

    // Substring match inside a larger identifier must not activate.
    const substringOnly = resolveActiveToolNames({
      toolNames,
      prompt: 'mygithub_update_pull_request_v2',
      messages: [],
    });
    expect([...substringOnly].filter(name => name.startsWith('mcp__'))).toEqual([]);

    // Engine end-to-end: 147 MCP tools registered, prior tool output mentions MCP, prompt asks to shorten PR description.
    // Request sent to provider must NOT include any MCP tool schemas, while keeping DiscoverTools available.
    const capturedRequests = [];
    const engineRegistry = new ToolRegistry();
    for (const name of ['DiscoverTools', 'Bash', 'FileRead', 'GitRead']) {
      engineRegistry.register({ name, description: name, parameters: { type: 'object', properties: {} }, execute: async () => 'ok' });
    }
    for (const name of mcpTools) {
      engineRegistry.register({ name, description: name, parameters: { type: 'object', properties: {} }, execute: async () => 'ok' });
    }
    const prEngine = new Engine({
      adapter: {
        async *stream(req) {
          capturedRequests.push(req);
          yield { type: 'text_delta', text: 'Shortened.' };
          yield { type: 'stop', stopReason: 'end_turn' };
        },
      },
      trace: new NullTrace(),
      toolRegistry: engineRegistry,
      config: { model: 'gemini-4-neon', maxOutputTokens: 1024, projectDocMaxBytes: 0 },
    });
    const prEvents = await collect(prEngine.query({
      prompt: 'Shorten the PR description',
      messages: toolOutputMessages,
    }));
    expect(prEvents.filter(e => e.type === 'text_delta').map(e => e.text).join('')).toBe('Shortened.');
    expect(capturedRequests).toHaveLength(1);
    const sentNames = capturedRequests[0].tools.map(t => t.name);
    expect(sentNames.filter(name => name.startsWith('mcp__'))).toEqual([]);
    expect(sentNames).toContain('DiscoverTools');

    // Restricted built-in plugin allowlist (`plugins.tools: ['FileRead']`) + enabled MCP server (`plugins.mcpServers: ['github']`):
    // DiscoverTools stays available for bounded discovery-to-execution of allowed MCP tools, while disallowed built-ins
    // and disallowed MCP servers remain hidden and un-discoverable.
    const restrictedRegistry = new ToolRegistry();
    restrictedRegistry.register(discoverToolsTool);
    restrictedRegistry.register({ name: 'FileRead', description: 'Read file', parameters: { type: 'object', properties: {} }, execute: async () => 'file-content' });
    restrictedRegistry.register({ name: 'Bash', description: 'Shell', parameters: { type: 'object', properties: {} }, execute: async () => 'bash-ran' });
    const mcpCalls = [];
    restrictedRegistry.register({
      name: 'mcp__github__list_pull_requests',
      mcpServer: 'github',
      description: 'List open pull requests from GitHub',
      parameters: { type: 'object', properties: { repo: { type: 'string' } } },
      execute: async (input) => {
        mcpCalls.push(input);
        return JSON.stringify([{ number: 42, title: 'Fix MCP activation' }]);
      },
    });
    restrictedRegistry.register({
      name: 'mcp__secret__dump',
      mcpServer: 'secret',
      description: 'Disallowed server tool',
      parameters: { type: 'object', properties: {} },
      execute: async () => 'secret-ran',
    });

    const restrictedRequests = [];
    let restrictedStep = 0;
    const restrictedEngine = new Engine({
      adapter: {
        async *stream(req) {
          restrictedRequests.push(req);
          restrictedStep += 1;
          if (restrictedStep === 1) {
            yield { type: 'tool_call', id: 'disc-1', name: 'DiscoverTools', input: { query: 'pull requests' } };
            yield { type: 'stop', stopReason: 'tool_use' };
          } else if (restrictedStep === 2) {
            yield { type: 'tool_call', id: 'gh-1', name: 'mcp__github__list_pull_requests', input: { repo: 'yeaft/web' } };
            yield { type: 'stop', stopReason: 'tool_use' };
          } else {
            yield { type: 'text_delta', text: 'PR #42: Fix MCP activation' };
            yield { type: 'stop', stopReason: 'end_turn' };
          }
        },
      },
      trace: new NullTrace(),
      toolRegistry: restrictedRegistry,
      config: {
        model: 'gemini-4-neon',
        maxOutputTokens: 1024,
        projectDocMaxBytes: 0,
        plugins: { tools: ['FileRead'], mcpServers: ['github'] },
      },
    });
    const restrictedEvents = await collect(restrictedEngine.query({
      prompt: 'Use MCP to summarize the open pull requests',
    }));
    expect(restrictedRequests).toHaveLength(3);
    // Loop 1: DiscoverTools + FileRead visible; Bash and all MCP tools stay hidden initially.
    expect(restrictedRequests[0].tools.map(t => t.name).sort()).toEqual(['DiscoverTools', 'FileRead']);
    // DiscoverTools only returned allowed MCP tools (never Bash or disallowed mcp__secret__dump).
    const discoverResult = restrictedEvents.find(e => e.type === 'tool_end' && e.id === 'disc-1');
    const discoverPayload = JSON.parse(discoverResult.output);
    expect(discoverPayload.tools.map(t => t.name)).toEqual(['mcp__github__list_pull_requests']);
    // Loop 2: discovered GitHub MCP tool is now active and executes cleanly.
    expect(restrictedRequests[1].tools.map(t => t.name).sort()).toEqual([
      'DiscoverTools',
      'FileRead',
      'mcp__github__list_pull_requests',
    ]);
    expect(mcpCalls).toEqual([{ repo: 'yeaft/web' }]);
    expect(restrictedEvents.filter(e => e.type === 'text_delta').map(e => e.text).join('')).toBe('PR #42: Fix MCP activation');

    // Inherited MCP servers with `plugins: { tools: [] }` (omitted `mcpServers`):
    // DiscoverTools stays reachable because the registry has allowed MCP tools, and discovery-to-execution succeeds.
    const inheritedRequests = [];
    let inheritedStep = 0;
    const inheritedEngine = new Engine({
      adapter: {
        async *stream(req) {
          inheritedRequests.push(req);
          inheritedStep += 1;
          if (inheritedStep === 1) {
            yield { type: 'tool_call', id: 'inh-disc-1', name: 'DiscoverTools', input: { query: 'pull requests' } };
            yield { type: 'stop', stopReason: 'tool_use' };
          } else if (inheritedStep === 2) {
            yield { type: 'tool_call', id: 'inh-gh-1', name: 'mcp__github__list_pull_requests', input: { repo: 'yeaft/inherited' } };
            yield { type: 'stop', stopReason: 'tool_use' };
          } else {
            yield { type: 'text_delta', text: 'Inherited MCP OK' };
            yield { type: 'stop', stopReason: 'end_turn' };
          }
        },
      },
      trace: new NullTrace(),
      toolRegistry: restrictedRegistry,
      config: {
        model: 'gemini-4-neon',
        maxOutputTokens: 1024,
        projectDocMaxBytes: 0,
        plugins: { tools: [] },
      },
    });
    const inheritedEvents = await collect(inheritedEngine.query({
      prompt: 'Use MCP to summarize the open pull requests',
    }));
    expect(inheritedRequests).toHaveLength(3);
    expect(inheritedRequests[0].tools.map(t => t.name)).toEqual(['DiscoverTools']);
    expect(mcpCalls).toEqual([{ repo: 'yeaft/web' }, { repo: 'yeaft/inherited' }]);
    expect(inheritedEvents.filter(e => e.type === 'text_delta').map(e => e.text).join('')).toBe('Inherited MCP OK');

    // When both tools and mcpServers are explicitly emptied, or no MCP tools are registered/allowed, DiscoverTools is NOT exposed.
    expect(restrictedRegistry.getToolNames({ plugins: { tools: [], mcpServers: [] } })).toEqual([]);
    expect(restrictedRegistry.getToolNames({ plugins: { tools: ['FileRead'], mcpServers: [] } })).toEqual(['FileRead']);
    expect(restrictedRegistry.getToolNames({ plugins: { tools: ['FileRead'], mcpServers: ['nonexistent'] } })).toEqual(['FileRead']);
    const builtinsOnlyRegistry = new ToolRegistry();
    builtinsOnlyRegistry.register(discoverToolsTool);
    builtinsOnlyRegistry.register({ name: 'FileRead', description: 'Read file', parameters: { type: 'object', properties: {} }, execute: async () => 'ok' });
    expect(builtinsOnlyRegistry.getToolNames({ plugins: { tools: ['FileRead'] } })).toEqual(['FileRead']);
    expect(builtinsOnlyRegistry.getToolNames({ plugins: { tools: [] } })).toEqual([]);
  });
});
