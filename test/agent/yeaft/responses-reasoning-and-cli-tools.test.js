import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createProviderContext,
  createProviderState,
  bindProviderState,
  replayProviderState,
  applyResponsesContinuity,
} from '../../../agent/yeaft/llm/provider-state.js';
import { OpenAIResponsesAdapter } from '../../../agent/yeaft/llm/openai-responses.js';
import { stepDownRetryEffort } from '../../../agent/yeaft/effort.js';
import { githubCopilotModelEntries } from '../../../agent/yeaft/llm/known-providers.js';
import { filterEffortForModel, normalizeModelEntry } from '../../../agent/yeaft/llm/router.js';
import { loadSession } from '../../../agent/yeaft/session.js';
import { CLI_PEER_TOOL_NAMES, CLI_NON_INTERACTIVE_UI_TOOL_NAMES } from '../../../agent/yeaft/cli.js';
import { createFullRegistry } from '../../../agent/yeaft/tools/index.js';

const tmpDirs = [];

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  while (tmpDirs.length) {
    rmSync(tmpDirs.pop(), { recursive: true, force: true });
  }
});

const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json' },
});

const collect = async stream => {
  const events = [];
  for await (const event of stream) events.push(event);
  return events;
};

const identity = {
  instanceScope: '/synthetic/instance',
  ownerScope: 'owner-1',
  sessionId: 'sess-1',
  vpId: 'vp-1',
  threadId: 'main',
};

describe('openai-responses High effort', () => {
  it('preserves the managed catalog override and treats High as its own retry tier', () => {
    const model = 'gpt-6.3-astra';
    const protocol = 'openai-responses';
    const [managed] = githubCopilotModelEntries([{ id: model, effortOptions: ['high'] }]);
    const entry = normalizeModelEntry(managed, protocol);
    expect(entry).toMatchObject({ id: model, protocol, effortOptions: ['high'] });
    const params = { model, effortSource: 'user' };
    expect(filterEffortForModel({ ...params, effort: 'high' }, { protocol, entry }).effort).toBe('high');
    expect(filterEffortForModel({ ...params, effort: 'xhigh' }, { protocol, entry })).not.toHaveProperty('effort');
    expect(stepDownRetryEffort('xhigh', { model, protocol })).toBe('high');
    expect(stepDownRetryEffort('high', { model, protocol })).toBe('medium');
    expect(stepDownRetryEffort('xhigh', { model, protocol, effortContext: { effortOptions: ['medium', 'xhigh'] } })).toBe('medium');
  });

  it.each(['call', 'stream'])('keeps explicit Astra High distinct on %s, including final request overrides', async method => {
    const fetch = vi.fn(async () => method === 'call'
      ? jsonResponse({ id: 'resp_1', status: 'completed', output: [] })
      : new Response('event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_1","status":"completed","output":[]}}\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      }));
    vi.stubGlobal('fetch', fetch);
    const adapter = new OpenAIResponsesAdapter({ apiKey: 'test-key', baseUrl: 'https://gateway.invalid/v1' });
    const onEffortDecision = vi.fn();
    const params = { model: 'gpt-6.3-astra', messages: [{ role: 'user', content: 'Hello' }], effortSource: 'user', onEffortDecision };
    const request = opts => method === 'call' ? adapter.call({ ...params, ...opts }) : collect(adapter.stream({ ...params, ...opts }));

    await request({ effort: 'high', effortContext: { effortOptions: ['high'] } });
    await request({ effort: 'xhigh' });
    await request({ effort: 'high', effortContext: { effortOptions: ['xhigh'] } });
    await request({ extraBody: { reasoning: { effort: 'high', summary: 'auto' } } });
    await request({ effort: 'xhigh', effortConstraint: { targetEffort: 'high' } });
    expect(fetch.mock.calls.map(([, options]) => JSON.parse(options.body).reasoning)).toEqual([
      { effort: 'high' }, { effort: 'xhigh' }, undefined, { effort: 'high', summary: 'auto' }, { effort: 'high' },
    ]);
    expect(onEffortDecision.mock.calls.map(([decision]) => decision.effective)).toEqual(['high', 'xhigh', null, 'high', 'high']);
  });
});

describe('custom openai-responses gateway nativeReasoningState', () => {
  it('enables nativeReasoningState by default on non-translation custom gateways and supports round-trip replay when encrypted reasoning is returned', () => {
    const gatewayCtx = createProviderContext({
      protocol: 'openai-responses',
      baseUrl: 'https://copilot.yeaft.com',
      model: 'gpt-6.2-sol',
      staticApiKey: 'test-key',
    });
    expect(gatewayCtx.capabilities.nativeReasoningState).toBe(true);

    const body = { model: 'gpt-6.2-sol' };
    applyResponsesContinuity(body, { context: gatewayCtx, identity, input: [] });
    expect(body.include).toEqual(['reasoning.encrypted_content']);

    // Round-trip provider state creation & replay when encrypted reasoning is present
    const items = [
      { type: 'reasoning', id: 'rs_1', encrypted_content: 'ENCRYPTED-REASONING-BLOB', summary: [] },
      { type: 'function_call', call_id: 'call_1', name: 'FileRead', arguments: '{"path":"a.js"}' },
    ];
    const assistantMsg = {
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'call_1', name: 'FileRead', input: { path: 'a.js' } }],
    };
    const state = bindProviderState(
      createProviderState({ context: gatewayCtx, identity, items }),
      assistantMsg,
    );
    expect(state).not.toBeNull();
    assistantMsg.providerState = state;
    const replayed = replayProviderState(assistantMsg, gatewayCtx, identity);
    expect(replayed).toEqual(items);

    // On unverified custom gateways, output WITHOUT encrypted reasoning stays on legacy replay (null providerState)
    const plainItems = [
      { type: 'function_call', id: 'fc_output_only', call_id: 'call_2', name: 'FileRead', arguments: '{"path":"b.js"}' },
    ];
    expect(createProviderState({ context: gatewayCtx, identity, items: plainItems })).toBeNull();

    // Explicit opt-out disables nativeReasoningState
    const optOutCtx = createProviderContext({
      protocol: 'openai-responses',
      baseUrl: 'https://copilot.yeaft.com',
      model: 'gpt-6.2-sol',
      staticApiKey: 'test-key',
      capabilities: { nativeReasoningState: false },
    });
    expect(optOutCtx.capabilities.nativeReasoningState).toBe(false);
    const optOutBody = { model: 'gpt-6.2-sol', include: ['reasoning.encrypted_content'] };
    applyResponsesContinuity(optOutBody, { context: optOutCtx, identity, input: [] });
    expect(optOutBody.include).toBeUndefined();

    // Translation proxies keep nativeReasoningState disabled
    const translatedCtx = createProviderContext({
      protocol: 'openai-responses',
      baseUrl: 'https://translator.invalid/v1',
      model: 'gpt-6.2-sol',
      staticApiKey: 'test-key',
      capabilities: { translation: true },
    });
    expect(translatedCtx.capabilities.nativeReasoningState).toBe(false);
  });

  it('retries on exact-index 422 literal_error and 400 invalid value on both call() and stream(), but ignores caller-entry errors', async () => {
    const messages = [{ role: 'user', content: 'hello' }];
    const adapter = new OpenAIResponsesAdapter({ apiKey: 'test-key', baseUrl: 'https://gateway.invalid/v1' });

    // 1. 422 literal_error at exact auto-added index 1 -> retries stripping only reasoning.encrypted_content (call)
    const literal422Fetch = vi.fn()
      .mockResolvedValueOnce(jsonResponse({
        detail: [{ type: 'literal_error', loc: ['body', 'include', 1] }],
      }, 422))
      .mockResolvedValueOnce(jsonResponse({ id: 'resp_1', status: 'completed', output_text: 'ok', output: [] }));
    vi.stubGlobal('fetch', literal422Fetch);

    const diagnostics = [];
    await adapter.call({
      model: 'gpt-5',
      system: 'sys',
      messages,
      requestIdentity: identity,
      extraBody: { include: ['file_search_call.results'] },
      onProviderDiagnostics: d => diagnostics.push(d),
    });
    expect(literal422Fetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(literal422Fetch.mock.calls[0][1].body).include).toEqual([
      'file_search_call.results',
      'reasoning.encrypted_content',
    ]);
    expect(JSON.parse(literal422Fetch.mock.calls[1][1].body).include).toEqual(['file_search_call.results']);
    expect(diagnostics.at(-1)?.nativeReasoningState).toBe(false);

    // 2. 400 invalid_value with include[1] and long >120 char Supported values suffix -> retries cleanly on stream()
    const longSupportedSuffix = "Supported values are: 'file_search_call.results', 'message.input_image.image_url', 'computer_call_output.output.image_url', 'web_search_call.action.sources', 'code_interpreter_call.outputs'.";
    const invalid400Fetch = vi.fn()
      .mockResolvedValueOnce(jsonResponse({
        error: {
          message: `Invalid value: 'reasoning.encrypted_content'. ${longSupportedSuffix}`,
          code: 'invalid_value',
          param: 'include[1]',
        },
      }, 400))
      .mockResolvedValueOnce(jsonResponse({
        id: 'resp_2',
        status: 'completed',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'stream-ok' }] }],
      }));
    vi.stubGlobal('fetch', invalid400Fetch);

    const events = await collect(adapter.stream({
      model: 'gpt-5',
      system: 'sys',
      messages,
      requestIdentity: identity,
      extraBody: { include: ['file_search_call.results'] },
    }));
    expect(invalid400Fetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(invalid400Fetch.mock.calls[1][1].body).include).toEqual(['file_search_call.results']);
    expect(events.some(e => e.type === 'text_delta' && e.text === 'stream-ok')).toBe(true);

    // 2b. Prefix-colliding caller values ('reasoning.encrypted_content_v2', '.v2', ':v2') must NOT trigger a retry
    for (const [badValue, badMessage] of [
      ['reasoning.encrypted_content_v2', "Invalid value: 'reasoning.encrypted_content_v2'"],
      ['reasoning.encrypted_content.v2', 'Invalid value: reasoning.encrypted_content.v2'],
      ['reasoning.encrypted_content:v2', 'Invalid value: reasoning.encrypted_content:v2'],
    ]) {
      const prefixCollisionFetch = vi.fn().mockResolvedValueOnce(jsonResponse({
        error: {
          message: badMessage,
          code: 'invalid_value',
          param: 'include',
        },
      }, 400));
      vi.stubGlobal('fetch', prefixCollisionFetch);
      await expect(adapter.call({
        model: 'gpt-5',
        system: 'sys',
        messages,
        requestIdentity: identity,
        extraBody: { include: [badValue] },
      })).rejects.toThrow();
      expect(prefixCollisionFetch).toHaveBeenCalledTimes(1);
    }

    // 3. 422 literal_error at caller's index 0 must NOT trigger a retry
    const callerIdxErrorFetch = vi.fn().mockResolvedValueOnce(jsonResponse({
      detail: [{ type: 'literal_error', loc: ['body', 'include', 0] }],
    }, 422));
    vi.stubGlobal('fetch', callerIdxErrorFetch);
    await expect(adapter.call({
      model: 'gpt-5',
      system: 'sys',
      messages,
      requestIdentity: identity,
      extraBody: { include: ['bad_caller_entry'] },
    })).rejects.toThrow();
    expect(callerIdxErrorFetch).toHaveBeenCalledTimes(1);

    // 4. Whole-field include rejection when caller supplied entries must NOT silently drop caller entries
    const wholeWithCallerFetch = vi.fn().mockResolvedValueOnce(jsonResponse({
      error: { message: 'Unknown parameter: include', code: 'unknown_parameter', param: 'include' },
    }, 400));
    vi.stubGlobal('fetch', wholeWithCallerFetch);
    await expect(adapter.call({
      model: 'gpt-5',
      system: 'sys',
      messages,
      requestIdentity: identity,
      extraBody: { include: ['file_search_call.results'] },
    })).rejects.toThrow();
    expect(wholeWithCallerFetch).toHaveBeenCalledTimes(1);
  });

  it('restores legacy input and disables native state capture after include rejection across a two-turn tool loop', async () => {
    const tools = [{ name: 'FileRead', description: 'Read file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }];
    const adapter = new OpenAIResponsesAdapter({ apiKey: 'test-key', baseUrl: 'https://legacy-gw.invalid/v1' });
    const rejectInclude = () => jsonResponse({
      error: { message: 'Unknown parameter: include', code: 'unknown_parameter', param: 'include' },
    }, 400);

    // Turn 1: rejects include -> retries without include -> returns function_call with output-only id field
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(rejectInclude())
      .mockResolvedValueOnce(jsonResponse({
        id: 'resp_t1',
        status: 'completed',
        output: [{
          type: 'function_call',
          id: 'fc_output_only_id',
          call_id: 'call_1',
          name: 'FileRead',
          arguments: '{"path":"a.js"}',
        }],
      }))
      // Turn 2: rejects include -> retries without include AND legacy input (no output-only id)
      .mockResolvedValueOnce(rejectInclude())
      .mockResolvedValueOnce(jsonResponse({
        id: 'resp_t2',
        status: 'completed',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] }],
      }));
    vi.stubGlobal('fetch', fetchMock);

    const turn1Events = await collect(adapter.stream({
      model: 'gpt-5',
      system: 'sys',
      messages: [{ role: 'user', content: 'read a.js' }],
      tools,
      requestIdentity: identity,
    }));
    // No provider_state emitted after include fallback
    expect(turn1Events.some(e => e.type === 'provider_state')).toBe(false);
    const tc = turn1Events.find(e => e.type === 'tool_call');
    expect(tc).toBeTruthy();

    // Turn 2: even if a prior assistant message carried providerState, include fallback rebuilds legacy input
    const priorCtx = createProviderContext({
      protocol: 'openai-responses',
      baseUrl: 'https://legacy-gw.invalid/v1',
      model: 'gpt-5',
      staticApiKey: 'test-key',
    });
    const priorItems = [
      { type: 'reasoning', id: 'rs_old', encrypted_content: 'OLD-ENC', summary: [] },
      { type: 'function_call', id: 'fc_output_only_id', call_id: 'call_1', name: 'FileRead', arguments: '{"path":"a.js"}' },
    ];
    const assistantWithState = {
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'call_1', name: 'FileRead', input: { path: 'a.js' } }],
    };
    assistantWithState.providerState = bindProviderState(
      createProviderState({ context: priorCtx, identity, items: priorItems }),
      assistantWithState,
    );

    const turn2Events = await collect(adapter.stream({
      model: 'gpt-5',
      system: 'sys',
      messages: [
        { role: 'user', content: 'read a.js' },
        assistantWithState,
        { role: 'tool', toolCallId: 'call_1', content: 'file contents' },
      ],
      tools,
      requestIdentity: identity,
    }));
    expect(turn2Events.some(e => e.type === 'text_delta' && e.text === 'done')).toBe(true);
    const turn2RetryBody = JSON.parse(fetchMock.mock.calls[3][1].body);
    expect(turn2RetryBody.include).toBeUndefined();
    // Legacy input has no reasoning item and no output-only fc_output_only_id
    expect(turn2RetryBody.input.some(item => item.type === 'reasoning')).toBe(false);
    const replayedCall = turn2RetryBody.input.find(item => item.type === 'function_call');
    expect(replayedCall).toMatchObject({ type: 'function_call', call_id: 'call_1', name: 'FileRead' });
    expect(replayedCall.id).toBeUndefined();
  });

  it('strips prompt_cache_key, parallel_tool_calls, and auto-added include in one retry on combined 422 extra_forbidden', async () => {
    const tools = [{ name: 'FileRead', description: 'Read file', parameters: { type: 'object', properties: {} } }];
    const messages = [{ role: 'user', content: 'hello' }];
    const combined422 = () => jsonResponse({
      detail: [
        { type: 'extra_forbidden', loc: ['body', 'prompt_cache_key'] },
        { type: 'extra_forbidden', loc: ['body', 'parallel_tool_calls'] },
        { type: 'extra_forbidden', loc: ['body', 'include'] },
      ],
    }, 422);

    const fetchMock = vi.fn()
      .mockResolvedValueOnce(combined422())
      .mockResolvedValueOnce(jsonResponse({ id: 'resp_2', status: 'completed', output_text: 'ok', output: [] }));
    vi.stubGlobal('fetch', fetchMock);

    const diagnostics = [];
    const adapter = new OpenAIResponsesAdapter({ apiKey: 'test-key', baseUrl: 'https://gateway.invalid/v1' });
    await adapter.call({
      model: 'gpt-5',
      system: 'sys',
      messages,
      tools,
      requestIdentity: identity,
      onProviderDiagnostics: d => diagnostics.push(d),
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const firstBody = JSON.parse(fetchMock.mock.calls[0][1].body);
    const retryBody = JSON.parse(fetchMock.mock.calls[1][1].body);
    expect(firstBody.include).toEqual(['reasoning.encrypted_content']);
    expect(firstBody.parallel_tool_calls).toBe(true);
    expect(firstBody.prompt_cache_key).toMatch(/^yeaft:/);
    expect(retryBody.include).toBeUndefined();
    expect(retryBody.parallel_tool_calls).toBeUndefined();
    expect(retryBody.prompt_cache_key).toBeUndefined();
    expect(firstBody.instructions).toBeUndefined();
    expect(firstBody.input[0]).toEqual({
      type: 'message',
      role: 'developer',
      content: [{ type: 'input_text', text: 'sys' }],
    });
    expect(retryBody.instructions).toBeUndefined();
    expect(retryBody.input[0]).toEqual({
      type: 'message',
      role: 'developer',
      content: [{ type: 'input_text', text: 'sys' }],
    });
    expect(diagnostics.at(-1)).toMatchObject({
      nativeReasoningState: false,
      promptCaching: 'rejected-fallback',
    });
  });

  it('sends system prompt as a leading developer message in input[] instead of top-level instructions for stream() and call()', async () => {
    const sseBody = [
      'event: response.completed',
      `data: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_s', status: 'completed', output: [], usage: { input_tokens: 10, output_tokens: 2 } } })}`,
      '',
    ].join('\n');
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(sseBody, { status: 200, headers: { 'content-type': 'text/event-stream' } }))
      .mockResolvedValueOnce(jsonResponse({ id: 'resp_c', status: 'completed', output_text: 'ok', output: [] }));
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new OpenAIResponsesAdapter({ apiKey: 'test-key', baseUrl: 'https://gateway.invalid/v1' });
    for await (const _ev of adapter.stream({
      model: 'gpt-5',
      system: 'You are a precise coding assistant.',
      messages: [{ role: 'user', content: 'hi' }],
      requestIdentity: identity,
    })) { /* drain */ }

    await adapter.call({
      model: 'gpt-5',
      system: 'You are a precise coding assistant.',
      messages: [{ role: 'user', content: 'hi' }],
      requestIdentity: identity,
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const call of fetchMock.mock.calls) {
      const body = JSON.parse(call[1].body);
      expect(body.instructions).toBeUndefined();
      expect(body.input[0]).toEqual({
        type: 'message',
        role: 'developer',
        content: [{ type: 'input_text', text: 'You are a precise coding assistant.' }],
      });
      expect(body.input[1]).toEqual({
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'hi' }],
      });
    }
  });

  it('respects explicit extraBody.instructions replacement and suppression without also inserting a developer message across stream(), call(), and fallback', async () => {
    const sseBody = [
      'event: response.completed',
      `data: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_s', status: 'completed', output: [], usage: { input_tokens: 10, output_tokens: 2 } } })}`,
      '',
    ].join('\n');
    const include422 = () => jsonResponse({
      detail: [{ type: 'extra_forbidden', loc: ['body', 'include'] }],
    }, 422);

    const fetchMock = vi.fn()
      // 1. stream() with string override
      .mockResolvedValueOnce(new Response(sseBody, { status: 200, headers: { 'content-type': 'text/event-stream' } }))
      // 2. call() with null suppression + include fallback retry
      .mockResolvedValueOnce(include422())
      .mockResolvedValueOnce(jsonResponse({ id: 'resp_c', status: 'completed', output_text: 'ok', output: [] }));
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new OpenAIResponsesAdapter({ apiKey: 'test-key', baseUrl: 'https://gateway.invalid/v1' });
    for await (const _ev of adapter.stream({
      model: 'gpt-5',
      system: 'base system prompt',
      messages: [{ role: 'user', content: 'hi' }],
      extraBody: { instructions: 'explicit override' },
      requestIdentity: identity,
    })) { /* drain */ }

    await adapter.call({
      model: 'gpt-5',
      system: 'base system prompt',
      messages: [{ role: 'user', content: 'hi' }],
      extraBody: { instructions: null },
      requestIdentity: identity,
    });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    const streamBody = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(streamBody.instructions).toBe('explicit override');
    expect(streamBody.input).toEqual([
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
    ]);

    const firstCallBody = JSON.parse(fetchMock.mock.calls[1][1].body);
    const retryCallBody = JSON.parse(fetchMock.mock.calls[2][1].body);
    for (const body of [firstCallBody, retryCallBody]) {
      expect(body.instructions).toBeNull();
      expect(body.input).toEqual([
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
      ]);
    }
  });
});

describe('CLI tool exclusion does not affect Web UI or stream-json PresentResponse', () => {
  it('excludes CLI peer and non-interactive UI tools in print mode while keeping PresentResponse for stream-json and all tools for Web UI', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'yeaft-cli-tools-'));
    tmpDirs.push(dir);

    // 1. Print mode excludes peer tools + AskUser + PresentResponse
    const printSession = await loadSession({
      dir,
      workDir: dir,
      skipMCP: true,
      skipSkills: true,
      excludeTools: [...CLI_PEER_TOOL_NAMES, ...CLI_NON_INTERACTIVE_UI_TOOL_NAMES],
    });
    try {
      const names = new Set(printSession.toolRegistry.names);
      for (const excluded of [...CLI_PEER_TOOL_NAMES, ...CLI_NON_INTERACTIVE_UI_TOOL_NAMES]) {
        expect(names.has(excluded)).toBe(false);
      }
      expect(names.has('Bash')).toBe(true);
      expect(names.has('FileRead')).toBe(true);
      expect(names.has('FileEdit')).toBe(true);
      expect(names.has('SpawnAgent')).toBe(true);
    } finally {
      await printSession.shutdown();
    }

    // 2. Output-only stream-json excludes peer tools + AskUser, but KEEPS PresentResponse
    const streamSession = await loadSession({
      dir,
      workDir: dir,
      skipMCP: true,
      skipSkills: true,
      excludeTools: [...CLI_PEER_TOOL_NAMES, 'AskUser'],
    });
    try {
      const names = new Set(streamSession.toolRegistry.names);
      for (const excluded of [...CLI_PEER_TOOL_NAMES, 'AskUser']) {
        expect(names.has(excluded)).toBe(false);
      }
      expect(names.has('PresentResponse')).toBe(true);
    } finally {
      await streamSession.shutdown();
    }

    // 3. Web UI full registry retains every interactive and peer tool untouched
    const webRegistry = createFullRegistry();
    const webNames = new Set(webRegistry.names);
    for (const toolName of [...CLI_PEER_TOOL_NAMES, ...CLI_NON_INTERACTIVE_UI_TOOL_NAMES]) {
      expect(webNames.has(toolName)).toBe(true);
    }
  });
});
