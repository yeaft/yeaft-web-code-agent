import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  createProviderContext,
  applyResponsesContinuity,
  applyChatCompletionsContinuity,
} from '../../../agent/yeaft/llm/provider-state.js';
import { OpenAIResponsesAdapter } from '../../../agent/yeaft/llm/openai-responses.js';
import { OpenAIChatCompletionsAdapter } from '../../../agent/yeaft/llm/openai-chat-completions.js';
import bashTool, { runShellCommand } from '../../../agent/yeaft/tools/bash.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json' },
});

describe('provider-state parallelToolCalls default on custom gateways', () => {
  it('enables parallel_tool_calls when tools are present on compatible custom gateways and honors opt-outs', () => {
    const gatewayCtx = createProviderContext({
      protocol: 'openai-responses',
      baseUrl: 'https://copilot.yeaft.com',
      model: 'gpt-6.2-sol',
      staticApiKey: 'test-key',
    });
    expect(gatewayCtx.capabilities.parallelToolCalls).toBe(true);

    // Without tools, do not inject parallel_tool_calls.
    const toollessResponsesBody = { model: 'gpt-6.2-sol' };
    applyResponsesContinuity(toollessResponsesBody, { context: gatewayCtx, identity: null, input: [] });
    expect(toollessResponsesBody.parallel_tool_calls).toBeUndefined();

    // With tools, default parallel_tool_calls to true.
    const responsesBody = { model: 'gpt-6.2-sol', tools: [{ type: 'function', name: 'FileRead' }] };
    applyResponsesContinuity(responsesBody, { context: gatewayCtx, identity: null, input: [] });
    expect(responsesBody.parallel_tool_calls).toBe(true);

    // Explicit per-request opt-out must be preserved.
    const optOutBody = { model: 'gpt-6.2-sol', tools: [{ type: 'function', name: 'FileRead' }], parallel_tool_calls: false };
    applyResponsesContinuity(optOutBody, { context: gatewayCtx, identity: null, input: [] });
    expect(optOutBody.parallel_tool_calls).toBe(false);

    // Explicit provider capability disable must remove parallel_tool_calls.
    const disabledCtx = createProviderContext({
      protocol: 'openai-responses',
      baseUrl: 'https://copilot.yeaft.com',
      model: 'gpt-6.2-sol',
      staticApiKey: 'test-key',
      capabilities: { parallelToolCalls: false },
    });
    expect(disabledCtx.capabilities.parallelToolCalls).toBe(false);
    const disabledBody = { model: 'gpt-6.2-sol', tools: [{ type: 'function', name: 'FileRead' }], parallel_tool_calls: true };
    applyResponsesContinuity(disabledBody, { context: disabledCtx, identity: null, input: [] });
    expect(disabledBody.parallel_tool_calls).toBeUndefined();

    // Chat completions on custom gateway also defaults on when tools are present.
    const chatCtx = createProviderContext({
      protocol: 'openai-chat-completions',
      baseUrl: 'https://gateway.invalid/v1',
      model: 'gpt-5',
      staticApiKey: 'test-key',
    });
    expect(chatCtx.capabilities.parallelToolCalls).toBe(true);
    const chatBody = { model: 'gpt-5', tools: [{ type: 'function', function: { name: 'FileRead' } }] };
    applyChatCompletionsContinuity(chatBody, { context: chatCtx, identity: null, messages: [] });
    expect(chatBody.parallel_tool_calls).toBe(true);

    // Translation proxies keep parallelToolCalls disabled.
    const translatedCtx = createProviderContext({
      protocol: 'openai-chat-completions',
      baseUrl: 'https://translator.invalid/v1',
      model: 'gpt-5',
      staticApiKey: 'test-key',
      capabilities: { translation: true },
    });
    expect(translatedCtx.capabilities.parallelToolCalls).toBe(false);
    const translatedBody = { model: 'gpt-5', tools: [{ type: 'function', function: { name: 'FileRead' } }] };
    applyChatCompletionsContinuity(translatedBody, { context: translatedCtx, identity: null, messages: [] });
    expect(translatedBody.parallel_tool_calls).toBeUndefined();
  });

  it('retries once without auto-added parallel_tool_calls when a custom gateway rejects it with HTTP 400', async () => {
    const tools = [{ name: 'FileRead', description: 'Read file', parameters: { type: 'object', properties: {} } }];
    const messages = [{ role: 'user', content: 'hello' }];
    const rejectParallel = () => jsonResponse({
      error: { message: 'Unknown parameter: parallel_tool_calls', code: 'unknown_parameter', param: 'parallel_tool_calls' },
    }, 400);

    // 1. OpenAI Responses adapter
    const responsesFetch = vi.fn()
      .mockResolvedValueOnce(rejectParallel())
      .mockResolvedValueOnce(jsonResponse({ id: 'resp_1', status: 'completed', output_text: 'ok', output: [] }));
    vi.stubGlobal('fetch', responsesFetch);
    const responsesAdapter = new OpenAIResponsesAdapter({ apiKey: 'test-key', baseUrl: 'https://gateway.invalid/v1' });
    await responsesAdapter.call({ model: 'gpt-5', system: 'sys', messages, tools });
    expect(responsesFetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(responsesFetch.mock.calls[0][1].body).parallel_tool_calls).toBe(true);
    expect(JSON.parse(responsesFetch.mock.calls[1][1].body).parallel_tool_calls).toBeUndefined();

    // 2. OpenAI Chat Completions adapter
    const chatFetch = vi.fn()
      .mockResolvedValueOnce(rejectParallel())
      .mockResolvedValueOnce(jsonResponse({
        id: 'chatcmpl_1',
        choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      }));
    vi.stubGlobal('fetch', chatFetch);
    const chatAdapter = new OpenAIChatCompletionsAdapter({ apiKey: 'test-key', baseUrl: 'https://gateway.invalid/v1' });
    await chatAdapter.call({ model: 'gpt-5', system: 'sys', messages, tools });
    expect(chatFetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(chatFetch.mock.calls[0][1].body).parallel_tool_calls).toBe(true);
    expect(JSON.parse(chatFetch.mock.calls[1][1].body).parallel_tool_calls).toBeUndefined();
  });

  it('strips both prompt_cache_key and parallel_tool_calls in one retry on combined 422 extra_forbidden, but does not retry unrelated fields', async () => {
    const tools = [{ name: 'FileRead', description: 'Read file', parameters: { type: 'object', properties: {} } }];
    const messages = [{ role: 'user', content: 'hello' }];
    const requestIdentity = {
      instanceScope: '/synthetic/instance',
      ownerScope: 'owner',
      sessionId: 'session_1',
      vpId: 'vp',
      threadId: 'main',
    };

    const combined422 = () => jsonResponse({
      detail: [
        { type: 'extra_forbidden', loc: ['body', 'prompt_cache_key'] },
        { type: 'extra_forbidden', loc: ['body', 'parallel_tool_calls'] },
      ],
    }, 422);

    const okResponsesFetch = vi.fn()
      .mockResolvedValueOnce(combined422())
      .mockResolvedValueOnce(jsonResponse({ id: 'resp_2', status: 'completed', output_text: 'ok', output: [] }));
    vi.stubGlobal('fetch', okResponsesFetch);
    const adapter = new OpenAIResponsesAdapter({ apiKey: 'test-key', baseUrl: 'https://gateway.invalid/v1' });
    await adapter.call({ model: 'gpt-5', system: 'sys', messages, tools, requestIdentity });
    expect(okResponsesFetch).toHaveBeenCalledTimes(2);
    const firstBody = JSON.parse(okResponsesFetch.mock.calls[0][1].body);
    const retryBody = JSON.parse(okResponsesFetch.mock.calls[1][1].body);
    expect(firstBody.prompt_cache_key).toMatch(/^yeaft:/);
    expect(firstBody.parallel_tool_calls).toBe(true);
    expect(retryBody.prompt_cache_key).toBeUndefined();
    expect(retryBody.parallel_tool_calls).toBeUndefined();

    // Unrelated extra_forbidden field must NOT trigger a retry.
    const unrelated422Fetch = vi.fn().mockResolvedValueOnce(jsonResponse({
      detail: [
        { type: 'extra_forbidden', loc: ['body', 'parallel_tool_calls'] },
        { type: 'extra_forbidden', loc: ['body', 'temperature'] },
      ],
    }, 422));
    vi.stubGlobal('fetch', unrelated422Fetch);
    await expect(
      adapter.call({ model: 'gpt-5', system: 'sys', messages, tools, requestIdentity }),
    ).rejects.toThrow();
    expect(unrelated422Fetch).toHaveBeenCalledTimes(1);
  });
});

describe('Bash concurrent foreground safety invariants', () => {
  it('assigns distinct systemd scope/service unit names to same-millisecond concurrent foreground calls', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const seenOptions = [];
    const stubRunProcess = async (command, args, options) => {
      seenOptions.push({ command, args, unit: options?.systemdScope?.unit || null });
      return {
        stdout: 'ok',
        stderr: '',
        code: 0,
        timedOut: false,
        truncated: false,
        terminationConfirmed: true,
        terminationError: null,
      };
    };

    const [a, b] = await Promise.all([
      runShellCommand('echo one', { cwd: process.cwd(), timeout: 5000, runProcessImpl: stubRunProcess }),
      runShellCommand('echo two', { cwd: process.cwd(), timeout: 5000, runProcessImpl: stubRunProcess }),
    ]);

    expect(a.exitCode).toBe(0);
    expect(b.exitCode).toBe(0);
    expect(seenOptions).toHaveLength(2);
    const units = seenOptions.map(c => c.unit).filter(Boolean);
    if (units.length === 2) {
      expect(units[0]).not.toBe(units[1]);
    }
  });

  it('rejects non-boolean background values so classification and execution always agree', async () => {
    await expect(
      bashTool.execute({ command: 'echo hi', background: 'true' }, { cwd: process.cwd() }),
    ).rejects.toThrow(/background must be a boolean/);
  });
});
