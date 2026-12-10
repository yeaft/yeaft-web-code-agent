import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { AnthropicAdapter } from '../../../agent/yeaft/llm/anthropic.js';
import { OpenAIResponsesAdapter } from '../../../agent/yeaft/llm/openai-responses.js';
import { GeminiAdapter } from '../../../agent/yeaft/llm/gemini.js';
import { LLMRequestTooLargeError } from '../../../agent/yeaft/llm/adapter.js';
import { ANTHROPIC_IMAGE_LIMITS, fitAnthropicImages, LLMImageLimitError } from '../../../agent/yeaft/llm/anthropic-images.js';
import { makeImagePreview } from '../../../agent/yeaft/image-preview.js';
import { imageDimensionsFromBase64 } from '../../../agent/yeaft/image-dimensions.js';
import { createRequire } from 'node:module';
import { createProviderContext } from '../../../agent/yeaft/llm/provider-state.js';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTrace, DebugTrace } from '../../../agent/yeaft/debug-trace.js';
import { commitSessionTurnDeletion } from '../../../agent/yeaft/conversation/turn-deletion-journal.js';
import { AdapterRouter } from '../../../agent/yeaft/llm/router.js';
import { Engine } from '../../../agent/yeaft/engine.js';
import { NullTrace } from '../../../agent/yeaft/debug-trace.js';
import { ToolRegistry } from '../../../agent/yeaft/tools/registry.js';
import bashTool from '../../../agent/yeaft/tools/bash.js';

const identity = { instanceScope: 'instance', ownerScope: 'owner', sessionId: 'session', vpId: 'vp', threadId: 'main' };
const context = createProviderContext({ protocol: 'anthropic', providerId: 'test', credentialScopeId: 'account', model: 'claude-opus-5-5' });
const params = { model: 'claude-opus-5-5', system: 'fixed', messages: [{ role: 'user', content: 'question' }], requestIdentity: identity, providerContext: context };
const json = value => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });

const collect = async generator => { const events = []; for await (const event of generator) events.push(event); return events; };
afterEach(() => vi.unstubAllGlobals());

describe('Anthropic evolving Messages protocol', () => {
  it.each(['direct', 'routed'])('sends concise %s Messages Bash guidance without changing tools or a signed batch', async (route) => {
    const yeaftDir = mkdtempSync(join(tmpdir(), 'anthropic-bash-'));
    onTestFinished(() => rmSync(yeaftDir, { recursive: true, force: true }));
    const signed = [{ type: 'thinking', thinking: '', signature: 'batch-signature' },
      { type: 'tool_use', id: 'check-1', name: 'Bash', input: { command: 'check fixture' } }];
    const fetch = vi.fn()
      .mockResolvedValueOnce(json({ id: 'signed', content: signed, stop_reason: 'tool_use' }))
      .mockResolvedValueOnce(json({ content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn' }));
    vi.stubGlobal('fetch', fetch);
    const registry = new ToolRegistry();
    const execute = vi.fn(async () => 'fixture passed');
    registry.register({ ...bashTool, execute });
    const routed = route === 'routed';
    const provider = { name: 'proxy', apiKey: 'synthetic', baseUrl: 'https://gateway.invalid' };
    const adapter = routed ? new AdapterRouter({ providers: [
      { ...provider, protocol: 'openai-responses', models: [{ id: params.model, protocol: 'anthropic' }] },
    ] }) : new AnthropicAdapter(provider);
    const engine = new Engine({
      adapter,
      config: { adapter: routed ? 'openai-responses' : 'anthropic', model: routed ? `proxy/${params.model}` : params.model,
        modelEffort: 'max', maxOutputTokens: 4096, projectDocMaxBytes: 0 },
      trace: new NullTrace(),
      toolRegistry: registry,
      yeaftDir,
    });
    const events = await collect(engine.query({ prompt: 'Verify the fixtures', messages: [], sessionId: 'fixtures' }));
    expect(events.filter(event => event.type === 'error')).toEqual([]);
    expect(events.find(event => event.type === 'turn_end' && event.terminal)).toMatchObject({ stopReason: 'end_turn' });
    expect(fetch).toHaveBeenCalledTimes(2);
    const [first, next] = fetch.mock.calls.map(([, request]) => JSON.parse(request.body));
    const generic = registry.getToolDefs('en', { protocol: 'openai-responses' })[0];
    const [bash] = first.tools;
    expect(bash.description).toMatch(/independent.*same (?:response|batch)/i);
    expect(bash.description).toMatch(/assertions/i);
    expect(Buffer.byteLength(bash.description)).toBeLessThan(Buffer.byteLength(generic.description));
    expect(bash.input_schema).toEqual(generic.parameters);
    expect(first.output_config.effort).toBe('max');
    expect(next.tools).toEqual(first.tools);
    expect(next.messages[1].content).toEqual(signed);
    expect(next.messages.at(-1)).toMatchObject({ role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'check-1', content: 'fixture passed' },
    ] });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(registry.getToolDefs('zh', { protocol: 'anthropic' })[0].description).toContain('断言');
    expect(registry.getToolDefs('en', { protocol: 'anthropic', activeToolNames: new Set() })).toEqual([]);
    expect(registry.getToolDefs('en', { protocol: 'gemini' })[0]).toEqual(generic);
  });

  it('validates actual byte limits and signed prefixes before dispatch, and appends supported instruction/tool changes', async () => {
    const signed = [{ type: 'thinking', thinking: '', signature: 'opaque-signature' },
      { type: 'tool_use', id: 'read', name: 'Read', input: {} }];
    const fetch = vi.fn().mockResolvedValueOnce(json({ id: 'signed', content: signed, stop_reason: 'tool_use' }))
      .mockImplementation(() => Promise.resolve(json({ content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn' })));
    vi.stubGlobal('fetch', fetch);
    const adapter = new AnthropicAdapter({ apiKey: 'synthetic' });
    const request = { ...params, tools: [{ name: 'Read', description: 'Read evidence', parameters: { type: 'object' } }] };
    const initial = await collect(adapter.stream(request));
    const providerState = initial.find(event => event.type === 'provider_state').providerState;
    expect(providerState.requestPrefix?.digest).toMatch(/^sha256:/);
    const next = { ...request, messages: [...request.messages, { role: 'assistant', content: '',
      toolCalls: [{ id: 'read', name: 'Read', input: {} }], providerState }, { role: 'tool', toolCallId: 'read', content: 'result' },
    { role: 'system', content: [{ type: 'text', text: 'New runtime instruction.' },
      { type: 'tool_addition', tool: { type: 'tool_definition', definition: { name: 'Grep', input_schema: { type: 'object' } } } }] }] };
    // A lower output ceiling is not signed; changing only max_tokens is safe.
    await collect(adapter.stream({ ...next, maxTokens: 2048 }));
    const wire = JSON.parse(fetch.mock.calls[1][1].body);
    expect(wire.max_tokens).toBe(2048);
    expect(wire.messages[1].content).toEqual(signed);
    expect(wire.messages.at(-1)).toEqual(next.messages.at(-1));
    expect(fetch.mock.calls[1][1].headers['anthropic-beta']).toBe('inline-tools-2026-09-15');
    await expect(adapter.call({ ...next, maxTokens: 2048, contextOutputLimit: 2048, effort: 'xhigh', effortSource: 'user',
      effortContext: { thinkingProtocol: 'anthropic' } })).rejects.toThrow(/output settings exceed/);
    await expect(adapter.call({ ...next, maxTokens: 2048, contextOutputLimit: 2048, extraBody: { max_tokens: 3000 } })).rejects.toThrow(/output settings exceed/);
    await expect(adapter.call({ ...next, system: 'changed prefix' })).rejects.toThrow(/prefix changed/);
    expect(fetch).toHaveBeenCalledTimes(2);
    await expect(adapter.call({ ...params, model: 'claude-sonnet-4', messages: [{ role: 'system', content: 'new' }] })).rejects.toThrow(/does not support mid-conversation/);
    expect(fetch).toHaveBeenCalledTimes(2);

    const admission = vi.fn();
    const requestBody = { ...params, messages: [{ role: 'user', content: '中文 🙂 \u0000' }], onRequestStart: admission };
    for (const [native, model] of [[adapter, params.model],
      [new OpenAIResponsesAdapter({ apiKey: 'synthetic' }), 'gpt-5'],
      [new GeminiAdapter({ apiKey: 'synthetic' }), 'gemini-3-flash-preview']]) {
      for (const mode of ['unary', 'stream']) {
        fetch.mockReset().mockImplementation(async () => new Response(null, { status: 413 }));
        admission.mockClear();
        const call = overrides => {
          const args = { ...requestBody, ...overrides, model, providerContext: undefined };
          return mode === 'unary' ? native.call(args) : collect(native.stream(args));
        };
        await expect(call({})).rejects.toBeInstanceOf(LLMRequestTooLargeError);
        const serialized = fetch.mock.lastCall[1].body;
        const bytes = Buffer.byteLength(serialized);
        expect(bytes).toBeGreaterThan(serialized.length);
        await expect(call({ maxRequestBodyBytes: bytes - 1 })).rejects.toMatchObject({ requestBytes: bytes, limitBytes: bytes - 1 });
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(admission).toHaveBeenCalledTimes(1);
        await expect(call({ maxRequestBodyBytes: bytes })).rejects.toMatchObject({ requestBytes: bytes, statusCode: 413 });
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(fetch.mock.lastCall[1].body).toBe(serialized);
      }
    }

    const png = (width, height = 16) => {
      const data = Buffer.from('89504e470d0a1a0a0000000d494844520000000000000000', 'hex');
      data.writeUInt32BE(width, 16); data.writeUInt32BE(height, 20);
      return { type: 'image', source: { type: 'base64', media_type: 'image/png', data: data.toString('base64') } };
    };
    const small = png(3000);
    const large = png(16, 3303);
    const toolCall = { role: 'assistant', toolCalls: [{ id: 'read', name: 'Read', input: { fake: png(8001) } }] };
    const result = { role: 'tool', toolCallId: 'read', content: [large], isError: true };
    const mixedRequest = count => ({ ...params, onRequestStart: admission, imageLimits: ANTHROPIC_IMAGE_LIMITS,
      messages: [{ role: 'user', content: Array(count).fill(small) }, toolCall, result] });
    fetch.mockReset().mockImplementation(async () => json({ content: [{ type: 'text', text: 'valid' }], stop_reason: 'end_turn' }));
    admission.mockClear();
    await adapter.call(mixedRequest(19));
    expect(JSON.parse(fetch.mock.calls[0][1].body).messages.at(-1).content[0]).toMatchObject({
      type: 'tool_result', tool_use_id: 'read', is_error: true, content: [large],
    });
    await expect(adapter.call(mixedRequest(20))).rejects.toBeInstanceOf(LLMImageLimitError);
    await expect(collect(adapter.stream(mixedRequest(20)))).rejects.toMatchObject({ reasonCode: 'request_image_limit' });
    await expect(adapter.call({ ...mixedRequest(0), messages: [{ role: 'user', content: [png(16, 8001)] }] })).rejects.toBeInstanceOf(LLMImageLimitError);
    await expect(adapter.call({ ...mixedRequest(101), messages: [{ role: 'user', content: Array(101).fill(small) }] })).rejects.toBeInstanceOf(LLMImageLimitError);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(admission).toHaveBeenCalledTimes(1);
    // Direct callers such as Work Center do not opt into Session fitting.
    await adapter.call({ ...mixedRequest(20), imageLimits: undefined });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(admission).toHaveBeenCalledTimes(2);
    const repeated = mixedRequest(20);
    const fitted = await fitAnthropicImages(repeated.messages, ANTHROPIC_IMAGE_LIMITS);
    expect(fitted.messages[0].content.filter(part => part.type === 'image')).toHaveLength(19);
    expect(fitted.messages[2]).toBe(result);
    expect(repeated.messages[0].content).toEqual(Array(20).fill(small));
    await adapter.call({ ...repeated, messages: fitted.messages });
    const gatewayError = 'At least one image exceeds max allowed dimensions for many-image requests: 2500 pixels';
    fetch.mockImplementation(async () => new Response(JSON.stringify({ error: { message: gatewayError } }), { status: 400 }));
    const fittedRequest = { ...repeated, messages: fitted.messages };
    for (const dispatch of [request => adapter.call(request), request => collect(adapter.stream(request))]) {
      await expect(dispatch(fittedRequest)).rejects.toMatchObject({ reasonCode: 'request_image_limit', gatewayManyImages: true });
      await expect(dispatch({ ...fittedRequest, imageLimits: undefined })).rejects.toThrow(gatewayError);
    }
    const opaque = { type: 'image', source: { type: 'url', url: 'https://example.invalid/image.png' } };
    const withOpaque = [{ role: 'user', content: [...Array(20).fill(small), opaque] }];
    const opaqueFit = await fitAnthropicImages(withOpaque, ANTHROPIC_IMAGE_LIMITS);
    expect(opaqueFit.messages[0].content.filter(part => part.type === 'image')).toHaveLength(20);
    expect(opaqueFit.messages[0].content.at(-1)).toBe(opaque);

    const frozen = [{ role: 'user', content: [small] }];
    const cannotPreview = await fitAnthropicImages([...frozen, { role: 'user', content: [png(9000)] }], ANTHROPIC_IMAGE_LIMITS, {
      frozenLength: 1, canRollover: true, preview: makeImagePreview,
    });
    expect(cannotPreview).toMatchObject({ count: 1, previews: 0, omitted: 1 });
    expect(cannotPreview.messages[0]).toBe(frozen[0]);
    expect(cannotPreview.messages[1].content[0].text).toContain('smaller copy or crop');

    // C1: 20 images are locked in a signed prefix and a new 3840-pixel tool
    // screenshot exceeds the many-image edge. A route-sized preview fits
    // without rebuilding the context; an upload in the same place, or a
    // screenshot whose preview fails, still asks for a fresh segment.
    const signedPrefix = [{ role: 'user', content: Array(20).fill(small) },
      { role: 'assistant', toolCalls: [{ id: 'shot', name: 'ViewImage', input: {} }] }];
    const screenshot = png(3840, 1080);
    const shot = { role: 'tool', toolCallId: 'shot', content: [screenshot] };
    const routePreview = vi.fn(async (_part, edge) => png(edge, 844));
    const signedFit = { frozenLength: 2, canRollover: true, preview: routePreview };
    const previewed = await fitAnthropicImages([...signedPrefix, shot], ANTHROPIC_IMAGE_LIMITS, signedFit);
    expect(routePreview).toHaveBeenCalledWith(screenshot, ANTHROPIC_IMAGE_LIMITS.manyEdge, ANTHROPIC_IMAGE_LIMITS.base64Bytes);
    expect(previewed).toMatchObject({ count: 21, previews: 1, omitted: 0 });
    expect(previewed.messages.slice(0, 2)).toEqual(signedPrefix);
    expect(previewed.messages[2].content.at(-1)).toEqual(png(3000, 844));
    await expect(fitAnthropicImages([signedPrefix[0], { role: 'user', content: [screenshot] }], ANTHROPIC_IMAGE_LIMITS,
      { ...signedFit, frozenLength: 1 })).rejects.toMatchObject({ blockedByPrefix: true });
    expect(routePreview).toHaveBeenCalledTimes(1);
    await expect(fitAnthropicImages([...signedPrefix, shot], ANTHROPIC_IMAGE_LIMITS, { ...signedFit, preview: async () => null }))
      .rejects.toMatchObject({ blockedByPrefix: true });

    const require = createRequire(new URL('../../../agent/package.json', import.meta.url));
    // The encoder is optional; test the real conversion wherever it is installed.
    let sharp;
    try { sharp = require('sharp'); }
    catch (err) {
      // Missing is fine; a broken install must not silently skip the checks.
      if (err.code !== 'MODULE_NOT_FOUND' && !/Could not load the .sharp. module/.test(err.message)) throw err;
    }
    if (sharp) {
      const data = await sharp({ create: { width: 9000, height: 24, channels: 3, background: '#112233' } }).png().toBuffer();
      const original = { ...small, source: { ...small.source, data: data.toString('base64') } };
      const withPreview = await fitAnthropicImages([{ role: 'user', content: [original] }], ANTHROPIC_IMAGE_LIMITS, {
        preview: makeImagePreview, pathForImage: () => 'original.png',
      });
      expect(withPreview).toMatchObject({ count: 1, previews: 1, omitted: 0 });
      const [marker, image] = withPreview.messages[0].content;
      expect(marker.text).toContain('original.png');
      expect(image.source.media_type).toBe('image/webp');
      expect(imageDimensionsFromBase64(image.source.data)).toMatchObject({ width: 8000 });
      expect(imageDimensionsFromBase64(original.source.data)).toMatchObject({ width: 9000 });
    }

    // Every provider gets images labelled by their bytes: Anthropic answers a
    // PNG declared as image/jpeg with HTTP 400 and the turn stops.
    const pngData = Buffer.from('89504e470d0a1a0a0000000d494844520000000100000001', 'hex').toString('base64');
    const mislabeled = { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: pngData } };
    const unknown = { type: 'image', source: { type: 'base64', media_type: 'image/gif', data: Buffer.from('no known signature here').toString('base64') } };
    const userRow = { role: 'user', content: [{ type: 'text', text: 'compare' }, mislabeled, unknown] };
    const messages = [userRow,
      { role: 'assistant', content: '', toolCalls: [{ id: 'view', name: 'ViewImage', input: {} }] },
      { role: 'tool', toolCallId: 'view', content: [{ type: 'text', text: 'detail-dark-before.jpg' }, mislabeled] }];
    const snapshot = structuredClone(messages);
    fetch.mockReset().mockImplementation(async () => new Response(null, { status: 413 }));
    const sent = async (adapter, model, rows) => {
      await expect(adapter.call({ ...params, model, messages: rows, providerContext: undefined }))
        .rejects.toBeInstanceOf(LLMRequestTooLargeError);
      return JSON.parse(fetch.mock.lastCall[1].body);
    };
    const anthropic = await sent(new AnthropicAdapter({ apiKey: 'synthetic' }), params.model, messages);
    expect(anthropic.messages[0].content.slice(1).map(part => part.source.media_type)).toEqual(['image/png', 'image/gif']);
    expect(anthropic.messages[2].content[0]).toMatchObject({ type: 'tool_result',
      content: [{ type: 'text' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: pngData } }] });
    const openai = JSON.stringify(await sent(new OpenAIResponsesAdapter({ apiKey: 'synthetic' }), 'gpt-5', messages));
    expect(openai.split(`data:image/png;base64,${pngData}`)).toHaveLength(3);
    expect(openai).not.toContain('data:image/jpeg');
    const gemini = JSON.stringify(await sent(new GeminiAdapter({ apiKey: 'synthetic' }), 'gemini-3-flash-preview', [userRow]));
    expect(gemini).toContain(JSON.stringify({ inlineData: { mimeType: 'image/png', data: pngData } }));
    expect(gemini).not.toContain('image/jpeg');
    expect(messages).toEqual(snapshot);

    if (sharp) {
      // A mislabeled original is decoded by its real format and still previewed.
      const data = await sharp({ create: { width: 2643, height: 24, channels: 3, background: '#0b1622' } }).png().toBuffer();
      const preview = await makeImagePreview({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: data.toString('base64') } },
        1600, 200 * 1024);
      expect(preview?.source.media_type).toBe('image/webp');
      expect(imageDimensionsFromBase64(preview.source.data)).toMatchObject({ width: 1600 });
    }
  });

});

describe('Session debug trace deletion', () => {
  function record(trace, sessionId, traceId, messageId) {
    const loop = trace.startTurn({ sessionId, traceId, messageId, turnNumber: 1, userPrompt: 'same prompt' });
    trace.endTurn(loop, {
      stopReason: 'tool_use',
      rawRequest: { messages: [{ role: 'user', content: 'raw request body' }] },
      rawResponse: { text: 'raw response body' },
      toolCalls: [{ id: 'tool-call', name: 'test-tool' }],
    });
    trace.logTool(loop, { toolName: 'test-tool', toolCallId: 'tool-call', toolInput: 'tool input', toolOutput: 'tool output' });
    return loop;
  }

  it('replays explicit skipped tool outcomes without guessing on legacy traces', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'debug-tool-outcome-'));
    const writer = new DebugTrace(dir);
    const reader = new DebugTrace(dir);
    try {
      const loop = record(writer, 'session', 'turn', 'message'); // Legacy call without outcome.
      const output = 'Project rules reloaded; this call was not executed.';
      writer.logTool(loop, { toolName: 'Bash', toolCallId: 'blocked', isError: true, toolOutcome: 'skipped', toolOutput: output });
      writer.logTool(loop, { toolName: 'Bash', toolCallId: 'legacy', isError: true, toolOutput: output });
      writer.finalizeQuery('turn', { sessionId: 'session' });
      await writer.close();
      const detail = await reader.fetchTurnDebug({ sessionId: 'session', turnId: 'turn' });
      const tools = detail.turns[0].tools;
      expect(tools.find(tool => tool.callId === 'blocked')).toMatchObject({ toolOutcome: 'skipped', isError: true });
      expect(tools.find(tool => tool.callId === 'legacy')).toMatchObject({ isError: true });
      expect(tools.find(tool => tool.callId === 'legacy')).not.toHaveProperty('toolOutcome');
    } finally {
      await writer.close();
      await reader.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('removes full persisted request directories and live/queued payloads without touching neighboring traces', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'debug-delete-'));
    const trace = new DebugTrace(dir);
    try {
      const target = record(trace, 'session-a', 'target', 'client-id');
      record(trace, 'session-a', 'another-target', 'persistent-id');
      trace.finalizeQuery('another-target', { sessionId: 'session-a' });
      record(trace, 'session-a', 'keep', 'different-id');
      record(trace, 'session-b', 'target', 'client-id');
      await trace.flush();
      const debug = join(dir, 'sessions', 'session-a', 'debug');
      const paths = readdirSync(join(debug, 'requests'));
      expect(paths).toHaveLength(3);
      expect(readdirSync(join(debug, 'turns'))).toHaveLength(3);
      const detail = await trace.fetchTurnDebug({ sessionId: 'session-a', turnId: 'target' });
      expect(detail.loops[0]).toMatchObject({ rawRequest: { messages: [{ content: 'raw request body' }] },
        rawResponse: { text: 'raw response body' }, toolCalls: [{ id: 'tool-call' }] });
      expect(detail.turns[0].tools[0]).toMatchObject({ toolInput: 'tool input', toolOutput: 'tool output' });
      expect(await trace.queryTools()).toHaveLength(4); // Hydrate the cached index.

      const queued = record(trace, 'session-a', 'queued', 'queued-message');
      const flush = trace.flush();
      const ids = { sessionId: 'session-a', turnIds: ['target', 'queued', 'same prompt'], messageIds: ['persistent-id'] };
      const deletion = trace.deleteSessionTurns(ids);
      trace.endTurn(target, { rawResponse: 'late append' });
      trace.logTool(queued, { toolOutput: 'late queued tool' });
      expect(trace.startTurn({ sessionId: 'session-a', traceId: 'queued' })).toBe('null');
      expect(await deletion).toEqual({ deletedRequests: 2 });
      await flush;
      trace.finalizeQuery('target', { sessionId: 'session-a' });
      expect(await trace.deleteSessionTurns(ids)).toEqual({ deletedRequests: 0 });
      expect(await trace.deleteSessionTurns({ turnIds: ['target'] })).toEqual({ deletedRequests: 0 });
      expect(await trace.deleteSessionTurns({ sessionId: 'absent', messageIds: ['client-id'] })).toEqual({ deletedRequests: 0 });
      expect((await trace.fetchTurnDebug({ sessionId: 'session-a', turnId: 'target' })).loops).toEqual([]);
      expect(await trace.queryTools()).toHaveLength(2);
      expect((await trace.stats()).requestCount).toBe(2);
      for (const path of paths.filter(path => !path.includes('-keep-'))) {
        expect(existsSync(join(debug, 'requests', path))).toBe(false);
      }
      expect(readdirSync(join(debug, 'turns'))).toHaveLength(1);
      await trace.close();
      const restarted = new DebugTrace(dir);
      try {
        expect(await restarted.resumeTrace({ sessionId: 'session-a', turnId: 'target' })).toBe(false);
        expect((await restarted.fetchTurnDebug({ sessionId: 'session-b', turnId: 'target' })).loops).toHaveLength(1);
      } finally { await restarted.close(); }
      const disabled = createTrace({ enabled: false, dirPath: dir });
      expect(await disabled.deleteSessionTurns({ sessionId: 'session-b', messageIds: ['client-id'] })).toEqual({ deletedRequests: 1 });
    } finally { await trace.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('filters surviving trace data using canonical Session tombstones loaded after restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'debug-delete-tombstones-'));
    const writer = new DebugTrace(dir);
    const reader = new DebugTrace(dir);
    try {
      record(writer, 'session-a', 'by-execution'); // Historical traces have no messageId.
      record(writer, 'session-a', 'by-client', 'client-id');
      record(writer, 'session-a', 'by-durable', 'durable-id');
      record(writer, 'session-b', 'by-execution', 'client-id');
      await writer.close();
      expect(await reader.queryTools()).toHaveLength(4); // Journal absent; cache hydrated.
      commitSessionTurnDeletion(dir, 'session-a', [], {
        version: 1, sessionId: 'session-a', turnId: 'user-turn',
        anchorMessageIds: ['durable-id'], messageIds: ['durable-id'], clientMessageIds: ['client-id'],
        executionIds: ['by-execution'], referenceIds: ['durable-id', 'client-id', 'user-turn'],
      });
      const request = { sessionId: 'session-a', turnId: 'by-execution' };
      expect((await reader.fetchTurnDebug(request)).loops).toEqual([]);
      expect((await reader.fetchRecentDebugHistory({ sessionId: 'session-a', indexOnly: true })).turns).toEqual([]);
      expect((await reader.fetchRecentDebugHistory({ sessionId: 'session-a', search: 'same prompt' })).turns).toEqual([]);
      expect((await reader.fetchRecentDebugHistory({ detailTurnId: 'by-execution' })).turns[0].sessionId).toBe('session-b');
      expect(await reader.resumeTrace(request)).toBe(false);
      expect((await reader.queryByMessage('client-id')).turns).toHaveLength(1);
      expect((await reader.queryByMessage('durable-id')).turns).toEqual([]);
      expect((await reader.queryByTrace('by-execution')).turns).toHaveLength(1);
      expect(await reader.queryRecent()).toHaveLength(1);
      expect(await reader.queryTools()).toHaveLength(1);
      expect(await reader.search('raw response body')).toHaveLength(1);
      expect((await reader.stats()).requestCount).toBe(1);
      expect(readdirSync(join(dir, 'sessions', 'session-a', 'debug', 'requests'))).toHaveLength(3);
    } finally {
      await writer.close();
      await reader.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
