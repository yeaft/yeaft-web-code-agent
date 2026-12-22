import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { WebSocketServer } from 'ws';
import { Engine } from '../../../agent/yeaft/engine.js';
import { NullTrace } from '../../../agent/yeaft/debug-trace.js';
import { ToolRegistry } from '../../../agent/yeaft/tools/registry.js';
import { AdapterRouter } from '../../../agent/yeaft/llm/router.js';
import { withModelFetchAdmission } from '../../../agent/yeaft/llm/adapter.js';
import { discoverLlmModels, openAIModelsUrl } from '../../../agent/llm-model-discovery.js';
import { updateLlmConfig } from '../../../agent/yeaft/config-api.js';
import { responsesSocketUrl } from '../../../agent/yeaft/llm/responses-endpoint.js';

let server;
afterEach(async () => {
  if (!server) return;
  for (const client of server.clients) client.terminate();
  await new Promise(resolve => server.close(resolve));
  server = null;
});
const collect = async gen => { const out = []; for await (const event of gen) out.push(event); return out; };
const call = { type: 'function_call', id: 'tool', call_id: 'tc', name: 'FileRead', arguments: '{}', status: 'completed' };
const text = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] };
const done = (output = [text], id = 'r1') => ({ type: 'response.completed', response: {
  id, status: 'completed', output, usage: { input_tokens: 7, output_tokens: 1 },
} });
const params = () => ({ model: 'gateway/gpt-5', messages: [{ role: 'user', content: 'read' }],
  requestIdentity: { instanceScope: 'i', ownerScope: 'o', sessionId: 's', vpId: 'v', threadId: 'main' } });

async function fixture(handle) {
  const requests = [], connections = [];
  server = new WebSocketServer({ port: 0, host: '127.0.0.1',
    verifyClient: ({ req }) => req.headers.authorization === 'Bearer fixture' });
  server.on('connection', (ws, req) => {
    connections.push(req.url);
    ws.on('message', data => {
      requests.push(JSON.parse(data));
      handle?.(ws, event => ws.send(JSON.stringify(event)), requests.length);
    });
  });
  await once(server, 'listening');
  const baseUrl = `ws://127.0.0.1:${server.address().port}/v1`;
  const provider = { name: 'gateway', protocol: 'openai-responses', models: ['gpt-5'], baseUrl, apiKey: 'fixture' };
  return { router: new AdapterRouter({ providers: [provider] }), provider, connections, requests };
}

it('tests Upgrade only, rejects cleartext remote credentials and validates model protocols', async ({ onTestFinished }) => {
  const dir = mkdtempSync(join(tmpdir(), 'yeaft-ws-settings-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const { provider, connections, requests } = await fixture();
  expect(responsesSocketUrl('wss://example.test/v1/responses/')).toBe('wss://example.test/v1/responses');
  expect(openAIModelsUrl('wss://example.test/v1')).toBe('https://example.test/v1/models');
  const catalog = await discoverLlmModels({ ...provider, providerType: 'openai-compatible', fetchFn: async url => {
    expect(url).toBe(provider.baseUrl.replace('ws:', 'http:') + '/models');
    return Response.json({ data: [{ id: 'a', supported_endpoints: ['ws:/responses'] },
      { id: 'b', supported_endpoints: ['/responses'] }, { id: 'c' }] });
  } });
  expect(catalog.providerModels).toEqual(['a', 'c']);
  for (const url of ['ws://example.test', 'ws://localhost.example.test', 'wss://token@host', 'ws://127.0.0.1?key=x']) {
    expect(() => responsesSocketUrl(url)).toThrow();
  }
  expect(updateLlmConfig({ providers: [{ ...provider, models: [{ id: 'other', protocol: 'anthropic' }] }] }, dir).error).toMatch(/Responses/);
  const options = { ...provider, providerType: 'responses-websocket' };
  await expect(discoverLlmModels({ ...options, apiKey: 'wrong' })).rejects.toMatchObject({ statusCode: 401 });
  expect(await discoverLlmModels(options)).toEqual({ source: 'websocket-upgrade' });
  expect(connections).toEqual(['/v1/responses']);
  expect(requests).toEqual([]);
});

it('runs the Engine through two tools, sends only new inputs and closes after final text', async ({ onTestFinished }) => {
  const yeaftDir = mkdtempSync(join(tmpdir(), 'yeaft-response-ws-'));
  onTestFinished(() => rmSync(yeaftDir, { recursive: true, force: true }));
  const { router, connections, requests } = await fixture((ws, send, n) => {
    if (n <= 2) send(done([{ ...call, call_id: `tc${n}`, id: `tool${n}` }], `r${n}`));
    else { send({ type: 'response.output_text.delta', delta: 'ok' }); send(done()); }
  });
  const toolRegistry = new ToolRegistry();
  const execute = vi.fn(async () => 'file contents');
  toolRegistry.register({ name: 'FileRead', description: 'Read', parameters: { type: 'object', properties: {} }, execute });
  const engine = new Engine({ adapter: router, trace: new NullTrace(), toolRegistry, yeaftDir,
    config: { model: params().model, maxOutputTokens: 1024, projectDocMaxBytes: 0 } });
  const events = await collect(engine.query({ prompt: 'Read twice', sessionId: 's', threadId: 'main', messages: [] }));
  expect(events.filter(e => e.type === 'error')).toEqual([]);
  expect(execute).toHaveBeenCalledTimes(2);
  expect(requests).toHaveLength(3);
  expect(connections).toEqual(['/v1/responses']);
  expect(requests[0]).toMatchObject({ type: 'response.create', store: false, model: 'gpt-5' });
  expect(requests[0]).not.toHaveProperty('stream');
  for (const n of [1, 2]) {
    expect(requests[n].previous_response_id).toBe(`r${n}`);
    expect(requests[n].input[0]).toMatchObject({ type: 'function_call_output', call_id: `tc${n}` });
    expect(requests[n].input.some(item => item.type === 'function_call')).toBe(false);
  }
  await vi.waitFor(() => expect(server.clients.size).toBe(0));
});

it('never accepts a caller-supplied response ID, mismatched history or a different query', async () => {
  const { router, requests, connections } = await fixture((ws, send, n) => send(n % 2 ? done([call]) : done()));
  for (const change of ['prefix', 'identity', 'settings']) {
    const req = params();
    req.extraBody = { previous_response_id: 'forged' };
    const out = await collect(router.stream(req));
    const providerState = out.find(e => e.type === 'provider_state').providerState;
    req.messages.push({ role: 'assistant', content: '', toolCalls: [{ id: 'tc', name: 'FileRead', input: {} }], providerState },
      { role: 'tool', toolCallId: 'tc', content: 'ok' });
    if (change === 'prefix') req.messages[0].content = 'edited';
    if (change === 'identity') req.requestIdentity = { ...req.requestIdentity };
    if (change === 'settings') req.maxTokens = 1234;
    await collect(router.stream(req));
  }
  expect(connections).toHaveLength(6);
  for (const frame of requests) expect(frame).not.toHaveProperty('previous_response_id');
});

it('keeps side queries on WS, respects revocation, budgets and concurrent request isolation', async () => {
  const { router, requests, connections } = await fixture((ws, send) => send(done()));
  const req = params();
  await expect(withModelFetchAdmission(() => { throw new Error('revoked'); }, () => router.call(req))).rejects.toThrow('revoked');
  await expect(router.call({ ...req, maxRequestBodyBytes: 1 })).rejects.toMatchObject({ name: 'LLMRequestTooLargeError' });
  expect(requests).toHaveLength(0);
  const started = vi.fn();
  const out = await Promise.all([router.call(req), collect(router.stream({ ...req, onRequestStart: started }))]);
  expect(out[0]).toMatchObject({ text: 'ok', stopReason: 'end_turn', usage: { inputTokens: 7, outputTokens: 1 } });
  expect(started).toHaveBeenCalledTimes(1);
  expect(requests).toHaveLength(2);
  expect(connections).toHaveLength(3);
});

it('does not replay, run partial tools or hang on error frames, malformed JSON, disconnect, abort or timeout', async () => {
  const controller = new AbortController();
  const { router, requests } = await fixture((ws, send, n) => {
    send({ type: 'response.output_item.done', output_index: 0, item: call });
    if (n === 1) send({ type: 'error', status: 400, error: { code: 'websocket_model_not_supported', message: 'unsupported' } });
    if (n === 2) ws.send('{invalid');
    if (n === 3) ws.terminate();
    if (n === 4) controller.abort();
  });
  const out = await collect(router.stream(params()));
  expect(out.map(e => e.type)).toEqual(['error']);
  expect(out[0]).toMatchObject({ retryable: false, replayUnsafe: true, error: { code: 'websocket_model_not_supported' } });
  for (let n = 2; n <= 3; n++) await expect(collect(router.stream(params()))).rejects.toMatchObject({ replayUnsafe: true });
  await expect(router.call({ ...params(), signal: controller.signal })).rejects.toMatchObject({ name: 'LLMAbortError' });
  const timed = new AdapterRouter({ providers: [{ name: 'gateway', protocol: 'openai-responses', models: ['gpt-5'],
    baseUrl: `ws://127.0.0.1:${server.address().port}/v1`, apiKey: 'fixture', streamIdleTimeoutMs: 40 }] });
  await expect(collect(timed.stream(params()))).rejects.toMatchObject({ name: 'LLMStreamIdleTimeoutError', replayUnsafe: true });
  expect(requests).toHaveLength(5);
});
