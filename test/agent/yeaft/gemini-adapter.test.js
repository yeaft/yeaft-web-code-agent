import { afterEach, describe, expect, it, vi } from 'vitest';
import { GeminiAdapter } from '../../../agent/yeaft/llm/gemini.js';
import { createLLMAdapter, LLMToolInputError } from '../../../agent/yeaft/llm/adapter.js';
import { join } from 'node:path';
const originalFetch = global.fetch;
afterEach(() => { global.fetch = originalFetch; vi.useRealTimers(); });
const params = { model: 'gemini-2.5-flash', messages: [{ role: 'user', content: 'hello' }] };
const adapter = () => new GeminiAdapter({ apiKey: 'secret' });
const json = body => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
const candidate = (parts, finishReason = 'STOP') => ({ candidates: [{ index: 0, content: { role: 'model', parts }, ...(finishReason ? { finishReason } : {}) }] });
const collect = async iterator => { const out = []; for await (const event of iterator) out.push(event); return out; };
function sse(events, tail = '') {
  const text = events.map(event => `data:${JSON.stringify(event)}\r\n\r\n`).join('') + tail;
  const bytes = new TextEncoder().encode(text);
  return new Response(new ReadableStream({ start(c) { for (let i = 0; i < bytes.length; i += 13) c.enqueue(bytes.slice(i, i + 13)); c.close(); } }), { headers: { 'content-type': 'text/event-stream' } });
}

describe('native Gemini adapter', () => {
  it.each(['call', 'stream'])('fences an aborted request parked before fetch (%s)', async method => {
    global.fetch = vi.fn(async () => json(candidate([{ text: 'unexpected' }])));
    const controller = new AbortController();
    const gate = Promise.withResolvers();
    const beforeRequestDispatch = vi.fn(() => gate.promise);
    const onRequestStart = vi.fn();
    const getHeadersTimeoutMs = vi.fn();
    const request = { ...params, signal: controller.signal, beforeRequestDispatch, onRequestStart, getHeadersTimeoutMs };
    const result = method === 'call' ? adapter().call(request) : collect(adapter().stream(request));
    try {
      await vi.waitFor(() => expect(beforeRequestDispatch).toHaveBeenCalledOnce(), { timeout: 500 });
      for (const hook of [getHeadersTimeoutMs, onRequestStart, global.fetch]) expect(hook).not.toHaveBeenCalled();
    } finally {
      controller.abort();
      gate.resolve();
    }
    await expect(result).rejects.toMatchObject({ name: 'LLMAbortError' });
    for (const hook of [getHeadersTimeoutMs, onRequestStart, global.fetch]) expect(hook).not.toHaveBeenCalled();
  });

  it('uses generateContent, native parameters, system instructions, schemas, images and redacted key', async () => {
    global.fetch = vi.fn(async () => json(candidate([{ text: 'ok' }])));
    const exchange = vi.fn(), onProviderDiagnostics = vi.fn();
    const instance = await createLLMAdapter({ adapter: 'gemini', apiKey: 'secret', baseUrl: 'https://gateway.test/custom?tenant=a', headers: { 'X-Route': 'local' } });
    const result = await instance.call({ ...params, system: 'system', messages: [{ role: 'system', content: 'rules' }, { role: 'user', content: [{ type: 'text', text: 'image' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'YWJj' } }] }],
      tools: [{ name: 'read', description: 'Read', parameters: { type: 'object', additionalProperties: false } }],
      maxTokens: 123, temperature: 0, stopSequences: ['STOP'], jsonMode: true, effort: 'medium', onRawExchange: exchange, onProviderDiagnostics });
    const [url, req] = global.fetch.mock.calls[0];
    const body = JSON.parse(req.body);
    expect(url).toBe('https://gateway.test/custom/models/gemini-2.5-flash:generateContent?tenant=a');
    expect(req.headers['x-goog-api-key']).toBe('secret');
    expect(req.headers['X-Route']).toBe('local');
    expect(body).not.toHaveProperty('cachedContent');
    expect(onProviderDiagnostics.mock.lastCall[0]).toMatchObject({ promptCaching: 'provider-managed-unverified' });
    expect(body.systemInstruction.parts).toEqual([{ text: 'system' }, { text: 'rules' }]);
    expect(body.contents[0].parts[1]).toEqual({ inlineData: { mimeType: 'image/png', data: 'YWJj' } });
    expect(body.tools[0].functionDeclarations[0].parametersJsonSchema.additionalProperties).toBe(false);
    expect(body.generationConfig).toMatchObject({ maxOutputTokens: 123, temperature: 0, stopSequences: ['STOP'], responseMimeType: 'application/json', thinkingConfig: { thinkingBudget: 8192 } });
    expect(exchange.mock.calls[0][0].rawRequest.headers['x-goog-api-key']).toBe('***');
    expect(result).toMatchObject({ text: 'ok', stopReason: 'end_turn' });
  });

  it('maps native ViewImage response parts to surviving batch slots, without advertising images to Gemini 2', async () => {
    global.fetch = vi.fn(async () => json(candidate([{ text: 'ok' }])));
    const text = value => ({ type: 'text', text: value });
    const image = data => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data } });
    const messages = [...params.messages,
      { role: 'assistant', content: '', toolCalls: [{ id: 'batch', name: 'ViewImage', input: {} }] },
      { role: 'tool', toolCallId: 'batch', content: [text('metadata'), text('ViewImage batch item 1: "old.png"'),
        text('[Image not sent]'), text('ViewImage batch item 2: "left.png"'), image('YWJj'),
        text('ViewImage batch item 4: "right.png"'), image('ZGVm')] }];
    const getReply = async model => {
      await adapter().call({ ...params, model, messages });
      return JSON.parse(global.fetch.mock.lastCall[1].body).contents.at(-1).parts[0].functionResponse;
    };
    const reply = await getReply('gemini-3-flash-preview');
    expect(reply.parts.map(part => part.inlineData.data)).toEqual(['YWJj', 'ZGVm']);
    expect(reply.response.output.split('Native image order (attached slots only):\n')[1]).toBe(
      'ViewImage batch item 2: "left.png"\nViewImage batch item 4: "right.png"');
    const unsupported = await getReply('gemini-2.5-flash');
    expect(unsupported).not.toHaveProperty('parts');
    expect(unsupported.response.output).not.toContain('Native image order');
  });

  it('streams incremental public thought summaries/text and reports cumulative usage only once including thought cost', async () => {
    global.fetch = vi.fn(async () => sse([
      candidate([{ thought: true, text: 'plan' }], null),
      { ...candidate([{ text: 'hé' }], null), usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 1, thoughtsTokenCount: 3 } },
      { ...candidate([{ text: 'llo' }]), usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 2, thoughtsTokenCount: 4, cachedContentTokenCount: 10 } },
    ]));
    const onProviderDiagnostics = vi.fn();
    const events = await collect(adapter().stream({ ...params, onProviderDiagnostics }));
    expect(global.fetch.mock.calls[0][0]).toContain(':streamGenerateContent?alt=sse');
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(global.fetch.mock.calls[0][1].body)).not.toHaveProperty('cachedContent');
    expect(onProviderDiagnostics.mock.lastCall[0]).toMatchObject({ promptCaching: 'implicit' });
    expect(events.filter(e => e.type === 'text_delta').map(e => e.text)).toEqual(['hé', 'llo']);
    expect(events.find(e => e.type === 'thinking_delta').text).toBe('plan');
    expect(events.filter(e => e.type === 'usage')).toEqual([expect.objectContaining({ inputTokens: 20, outputTokens: 6, reasoningTokens: 4, cacheReadTokens: 10, cacheTokensAreIncludedInInput: true })]);
    expect(events.at(-1)).toEqual({ type: 'stop', stopReason: 'end_turn' });
  });

  it('rejects invalid, malformed, truncated or unfinished batches, runs complete filtered calls and withholds invalid ones', async () => {
    const valid = { functionCall: { name: 'read', args: {} } };
    const responses = [
      () => sse([candidate([valid, { functionCall: { name: 'read', args: '{bad' } }])]),
      () => sse([candidate([valid], null)], 'data:{bad}\n\n'),
      () => sse([candidate([valid], 'MAX_TOKENS')]),
      () => sse([candidate([valid], null)]),
      () => sse([candidate([valid], 'MALFORMED_FUNCTION_CALL')]),
    ];
    for (const response of responses) {
      global.fetch = vi.fn(async () => response());
      const events = await collect(adapter().stream(params));
      expect(events.some(e => e.type === 'tool_call')).toBe(false);
      expect(events.at(-1)).toMatchObject({ type: 'error', retryable: false, error: expect.any(LLMToolInputError) });
    }
    global.fetch = vi.fn(async () => json(candidate([{ functionCall: { name: 'read', args: [] } }])));
    await expect(adapter().call(params)).rejects.toBeInstanceOf(LLMToolInputError);
    // A response filter verdict alone does not withhold a complete call: it runs and the verdict is recorded.
    global.fetch = vi.fn(async () => sse([candidate([{ functionCall: { id: 'call-safe', name: 'read', args: { path: 'a' } } }], 'SAFETY')]));
    const ran = await collect(adapter().stream(params));
    expect(ran.filter(e => e.type === 'tool_call')).toEqual([{ type: 'tool_call', id: 'call-safe', name: 'read', input: { path: 'a' } }]);
    expect(ran.at(-1)).toEqual({ type: 'stop', stopReason: 'tool_use', stopDetails: { type: 'content_filter', reason: 'SAFETY',
      blocked: 'response', withheldToolCalls: 0 } });
    // An invalid filtered batch is withheld whole, never echoing provider-chosen names or arguments of undeclared functions.
    global.fetch = vi.fn(async () => sse([candidate([valid, { functionCall: { name: '<img src=x>', args: ['filtered'] } }], 'SAFETY')]));
    const filtered = await collect(adapter().stream(params));
    expect(filtered.some(e => e.type === 'tool_call')).toBe(false);
    expect(filtered.at(-1)).toEqual({ type: 'stop', stopReason: 'refusal', stopDetails: { type: 'content_filter', reason: 'SAFETY',
      blocked: 'response', withheldToolCalls: 2, withheldTools: ['undeclared tool'] } });
    global.fetch = vi.fn(async () => sse([{ promptFeedback: { blockReason: 'PROHIBITED_CONTENT' } }]));
    expect((await collect(adapter().stream(params))).at(-1)).toEqual({ type: 'stop', stopReason: 'refusal',
      stopDetails: { type: 'content_filter', reason: 'PROHIBITED_CONTENT', blocked: 'prompt', withheldToolCalls: 0 } });
    // A later candidate verdict describes the response, not the prompt.
    global.fetch = vi.fn(async () => sse([{ promptFeedback: { blockReason: 'SAFETY' } }, candidate([{ text: 'partial' }], 'RECITATION')]));
    expect((await collect(adapter().stream(params))).at(-1)).toMatchObject({ stopReason: 'refusal',
      stopDetails: { reason: 'RECITATION', blocked: 'response', withheldToolCalls: 0 } });
  });

  it('assigns unique response-local IDs for repeated no-arg tool calls without changing signed parts', async () => {
    const identity = { instanceScope: 'i', ownerScope: 'o', sessionId: 's', vpId: 'v', threadId: 't' };
    const parts = [{ functionCall: { name: 'ListTasks' }, thoughtSignature: 'signed-empty-args' }];
    global.fetch = vi.fn(async () => sse([candidate(parts)]));
    const history = [...params.messages];
    const ids = [];
    for (let i = 0; i < 2; i++) {
      const events = await collect(adapter().stream({ ...params, messages: history, requestIdentity: identity }));
      const tool = events.find(event => event.type === 'tool_call');
      expect(tool).toMatchObject({ name: 'ListTasks', input: {} });
      ids.push(tool.id);
      const state = events.find(event => event.type === 'provider_state').providerState;
      expect(state.items[0].part).toEqual(parts[0]);
      history.push({ role: 'assistant', content: '', toolCalls: [{ id: tool.id, name: tool.name, input: tool.input }], providerState: state },
        { role: 'tool', toolCallId: tool.id, content: `result-${i}` });
    }
    expect(ids[0]).not.toBe(ids[1]);
    global.fetch = vi.fn(async () => json(candidate([{ text: 'done' }])));
    expect((await adapter().call({ ...params, messages: history, requestIdentity: identity })).text).toBe('done');
    const contents = JSON.parse(global.fetch.mock.calls[0][1].body).contents;
    expect(contents.filter(row => row.role === 'model').map(row => row.parts)).toEqual([parts, parts]);
    expect(contents.filter(row => row.role === 'user').flatMap(row => row.parts).filter(part => part.functionResponse).map(part => part.functionResponse.response.output)).toEqual(['result-0', 'result-1']);
  });

});
