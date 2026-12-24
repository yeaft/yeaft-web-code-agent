import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { WebSocketServer } from 'ws';
import { activeToolImageBudget, createActiveToolImageProjector } from '../../../agent/yeaft/active-tool-images.js';
import { requestImagePolicy } from '../../../agent/yeaft/llm/request-image-policy.js';
import { ResponsesSession } from '../../../agent/yeaft/llm/responses-session.js';
import { Engine } from '../../../agent/yeaft/engine.js';
import { NullTrace } from '../../../agent/yeaft/debug-trace.js';
import { ToolRegistry } from '../../../agent/yeaft/tools/registry.js';
import fileRead from '../../../agent/yeaft/tools/file-read.js';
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
  expect(openAIModelsUrl('ws://localhost:6629')).toBe('http://127.0.0.1:6629/v1/models');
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

it('runs the Engine through two grouped tools, sends only new inputs and resyncs when completed tools leave history', async ({ onTestFinished }) => {
  const yeaftDir = mkdtempSync(join(tmpdir(), 'yeaft-response-ws-'));
  onTestFinished(() => rmSync(yeaftDir, { recursive: true, force: true }));
  const { router, connections, requests } = await fixture((ws, send, n) => {
    if (n <= 2) {
      const item = { ...call, call_id: `tc${n}`, id: `tool${n}`, arguments: JSON.stringify({ file_path: `file${n}`, options: { offset: 0, limit: n, column_offset: null } }) };
      const split = item.arguments.indexOf('offset') + 2;
      send({ type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '', status: 'in_progress' } });
      for (const delta of [item.arguments.slice(0, split), item.arguments.slice(split)]) {
        send({ type: 'response.function_call_arguments.delta', output_index: 0, delta });
      }
      send({ type: 'response.function_call_arguments.done', output_index: 0 });
      send(done([item], `r${n}`));
    } else { send({ type: 'response.output_text.delta', delta: 'ok' }); send(done()); }
  });
  const toolRegistry = new ToolRegistry();
  const execute = vi.fn(async () => 'file contents');
  toolRegistry.register({ ...fileRead, execute });
  const engine = new Engine({ adapter: router, trace: new NullTrace(), toolRegistry, yeaftDir,
    config: { model: params().model, maxOutputTokens: 1024, projectDocMaxBytes: 0 } });
  const events = await collect(engine.query({ prompt: 'Read twice', sessionId: 's', threadId: 'main', messages: [] }));
  expect(events.filter(e => e.type === 'error')).toEqual([]);
  const nativeInputs = [1, 2].map(n => ({ file_path: `file${n}`, offset: 0, limit: n }));
  expect(execute.mock.calls.map(([input]) => input)).toEqual(nativeInputs);
  expect(events.filter(e => e.type === 'tool_call').map(e => e.input)).toEqual(nativeInputs);
  expect(requests).toHaveLength(3);
  expect(connections).toEqual(['/v1/responses']);
  expect(requests[0]).toMatchObject({ type: 'response.create', store: false, model: 'gpt-5' });
  expect(requests[0]).not.toHaveProperty('stream');
  expect(requests[0].tools.find(t => t.name === 'FileRead')?.parameters.required).toEqual(['file_path', 'options']);
  for (const n of [1, 2]) {
    expect(requests[n].previous_response_id).toBe(`r${n}`);
    expect(requests[n].input[0]).toMatchObject({ type: 'function_call_output', call_id: `tc${n}` });
    expect(requests[n].input.some(item => item.type === 'function_call')).toBe(false);
  }
  const next = await collect(engine.query({ prompt: 'Next', sessionId: 's', messages: [
    { role: 'user', content: 'Read twice' }, { role: 'assistant', content: 'ok' },
  ] }));
  expect(next.filter(e => e.type === 'error')).toEqual([]);
  expect(connections).toHaveLength(1);
  expect(requests[3]).not.toHaveProperty('previous_response_id');
  expect(requests[3].input.map(item => item.role)).toEqual(['developer', 'user', 'assistant', 'user']);
  engine.closeResponsesSession();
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

it('keeps localhost catalog and Upgrade off the environment proxy even when NO_PROXY is empty', async () => {
  const proxyHit = vi.fn();
  const proxy = createServer((req, res) => { proxyHit(); res.writeHead(403).end(); });
  proxy.on('connect', (req, socket) => { proxyHit(); socket.destroy(); });
  const catalog = createServer((req, res) => res.end(JSON.stringify({ data: [{ id: 'gpt-5' }] })));
  const ws = new WebSocketServer({ server: catalog });
  try {
    for (const app of [proxy, catalog]) {
      app.listen(0, '127.0.0.1');
      await once(app, 'listening');
    }
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (/^(https?|no|all)_proxy$/i.test(key)) delete env[key];
    const httpProxy = `http://127.0.0.1:${proxy.address().port}`;
    await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
      import { discoverLlmModels } from './agent/llm-model-discovery.js';
      for (const providerType of ['openai-compatible', 'responses-websocket']) {
        await discoverLlmModels({ providerType, baseUrl: 'ws://localhost:${catalog.address().port}/v1', apiKey: 'fixture' });
      }
    `], { timeout: 10000, env: { ...env, NODE_USE_ENV_PROXY: '1', HTTP_PROXY: httpProxy, HTTPS_PROXY: httpProxy, NO_PROXY: '' } });
    expect(proxyHit).not.toHaveBeenCalled();
  } finally {
    for (const client of ws.clients) client.terminate();
    ws.close();
    proxy.close();
    catalog.close();
  }
}, 15000);

it('re-admits one full WS request only for a first-frame stale ID rejection, without rerunning the tool', async () => {
  const { router, requests, connections } = await fixture((ws, send, n) => {
    if (n === 1) send(done([call]));
    else if (n === 2) send({ type: 'error', status: 400, error: { code: 'previous_response_not_found' } });
    else send(done());
  });
  const req = params();
  const guard = vi.fn();
  const out = await collect(router.stream(req));
  expect(out.filter(event => event.type === 'tool_call')).toHaveLength(1);
  const providerState = out.find(event => event.type === 'provider_state').providerState;
  req.messages.push({ role: 'assistant', content: '', toolCalls: [{ id: 'tc', name: 'FileRead', input: {} }], providerState },
    { role: 'tool', toolCallId: 'tc', content: 'already ran' });
  const result = await collect(router.stream({ ...req, onRequestStart: guard }));
  expect(result.filter(event => event.type === 'tool_call')).toHaveLength(0);
  expect(result.at(-1)).toMatchObject({ type: 'stop', stopReason: 'end_turn' });
  expect(guard).toHaveBeenCalledTimes(2);
  expect(connections).toHaveLength(2);
  expect(requests[1].previous_response_id).toBe('r1');
  expect(requests[2]).not.toHaveProperty('previous_response_id');
  expect(requests[2].input).toEqual([...requests[0].input, call, ...requests[1].input]);
});

it('closes on Stop during a tool and never retries a stale-ID error after acceptance', async () => {
  const { router, requests } = await fixture((ws, send, n) => {
    if (n <= 2) send(done([call]));
    else {
      send({ type: 'response.created', response: { id: 'accepted' } });
      send({ type: 'error', error: { code: 'previous_response_not_found' } });
    }
  });
  const controller = new AbortController();
  await collect(router.stream({ ...params(), signal: controller.signal }));
  controller.abort();
  await vi.waitFor(() => expect(server.clients.size).toBe(0));
  const req = params();
  const out = await collect(router.stream(req));
  const providerState = out.find(event => event.type === 'provider_state').providerState;
  req.messages.push({ role: 'assistant', content: '', toolCalls: [{ id: 'tc', name: 'FileRead', input: {} }], providerState },
    { role: 'tool', toolCallId: 'tc', content: 'already ran' });
  const events = await collect(router.stream(req));
  expect(requests[2].previous_response_id).toBe('r1');
  expect(events.at(-1)).toMatchObject({ type: 'error', retryable: false, replayUnsafe: true });
  expect(requests).toHaveLength(3);
});

// Each call is a new query identity, even when the checkout owner is the same.
async function follow(router, slot, messages, owner = {}, extra = {}) {
  const responsesTurn = slot.begin();
  const req = params();
  const out = await collect(router.stream({ ...req, ...extra, messages, responsesTurn,
    requestIdentity: { ...req.requestIdentity, ...owner } }));
  responsesTurn.finish(out.at(-1)?.stopReason === 'end_turn');
  return out;
}
const first = [{ role: 'user', content: 'one' }];
const second = [...first, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'two' }];

it('preserves the Responses wire prefix when a five-image batch exceeds the per-request preview count', async () => {
  const { router, requests } = await fixture((ws, send, n) => send(done([text], 'r' + n)));
  const lane = new ResponsesSession();
  const image = (size, n) => {
    const bytes = Buffer.alloc(size, n);
    bytes.write('GIF89a');
    bytes.writeUInt16LE(600, 6);
    bytes.writeUInt16LE(400, 8);
    return { type: 'image', source: { type: 'base64', media_type: 'image/gif', data: bytes.toString('base64') } };
  };
  const budget = activeToolImageBudget({ imagePolicy: requestImagePolicy('openai-responses') });
  const preview = vi.fn(async part => image(60 * 1024, Buffer.from(part.source.data, 'base64')[10]));
  const project = createActiveToolImageProjector({ preview });
  const arc = (id, parts) => [{ role: 'assistant', content: '', toolCalls: [{ id, name: 'ViewImage', input: {} }] },
    { role: 'tool', toolCallId: id, content: [{ type: 'text', text: 'result' }, ...parts] }];
  // 2 MiB original + 4 previews = 3,123,884 encoded bytes. The next
  // 150 KiB crop crosses the 3 MiB base budget but fits the comparison tier.
  const tape = [...first, ...arc('one', Array.from({ length: 5 }, (_, i) => image(i ? 210 * 1024 : 2 * 1024 * 1024, i)))];
  try {
    await follow(router, lane, (await project(tape, { budget })).messages);
    const shots = frame => frame.input.flatMap(item => Array.isArray(item.output) ? item.output.filter(part => part.type === 'input_image') : []);
    expect(shots(requests[0])).toHaveLength(5);
    tape.push({ role: 'assistant', content: 'ok' }, { role: 'user', content: 'detail' }, ...arc('two', [image(150 * 1024, 8)]));
    await follow(router, lane, (await project(tape, { budget })).messages);
    expect(requests[1].previous_response_id).toBe('r1');
    expect(shots(requests[1])).toHaveLength(1);
    expect(preview).toHaveBeenCalledTimes(4);
  } finally { lane.close(); }
});

it('keeps independent sessions live, isolates scopes and resyncs edits without reconnecting', async () => {
  const { router, provider, connections, requests } = await fixture((ws, send, n) => send(done([text], 'r' + n)));
  const a = new ResponsesSession(), b = new ResponsesSession();
  const controller = new AbortController();
  await follow(router, a, first, {}, { signal: controller.signal });
  controller.abort(); // after checkout return, this signal no longer owns the socket
  await follow(router, b, first, { sessionId: 'b' });
  await Promise.all([follow(router, a, second), follow(router, b, second, { sessionId: 'b' })]);
  expect(connections).toHaveLength(2);
  expect(requests.slice(2).map(r => r.previous_response_id).sort()).toEqual(['r1', 'r2']);
  expect(requests.slice(2).map(r => r.input.length)).toEqual([1, 1]);
  await follow(router, a, [{ role: 'user', content: 'replacement' }]);
  await follow(router, a, second, {}, { maxTokens: 1234 });
  expect(connections).toHaveLength(2);
  for (const owner of [{ threadId: 'other' }, { vpId: 'other' }, { sessionId: 'other' }, { ownerScope: 'other' }]) {
    await follow(router, a, first, owner);
  }
  router.refreshProviders([provider]);
  await follow(router, a, second, { ownerScope: 'other' });
  expect(connections).toHaveLength(7);
  for (const frame of requests.slice(4)) expect(frame).not.toHaveProperty('previous_response_id');
  a.close(); b.close();
  await vi.waitFor(() => expect(server.clients.size).toBe(0));
});

it('does not drop hidden reasoning, replay a failed turn or continue a closed connection', async () => {
  const { router, connections, requests } = await fixture((ws, send, n) => {
    if (n === 1) send(done([{ type: 'reasoning', summary: [], encrypted_content: 'sealed' }, text]));
    else if (n === 3) send({ type: 'error', error: { code: 'unsupported' } });
    else send(done([text], 'r' + n));
  });
  const lane = new ResponsesSession();
  await follow(router, lane, first);
  await follow(router, lane, second);
  expect(connections).toHaveLength(1);
  expect(requests[1].input).toHaveLength(3);
  expect((await follow(router, lane, first)).at(-1).type).toBe('error');
  await follow(router, lane, second);
  expect(connections).toHaveLength(2);
  for (const ws of server.clients) ws.terminate();
  await vi.waitFor(() => expect(server.clients.size).toBe(0));
  await follow(router, lane, first);
  expect(connections).toHaveLength(3);
  for (const frame of requests) expect(frame).not.toHaveProperty('previous_response_id');
  lane.close();
});

it('checks out exclusively, rejects late returns and bounds only parked sockets', async () => {
  const { router, connections, requests } = await fixture((ws, send, n) => send(done([text], 'r' + n)));
  const lane = new ResponsesSession();
  const older = lane.begin();
  await collect(router.stream({ ...params(), messages: first, responsesTurn: older }));
  await follow(router, lane, first);
  older.finish(true);
  await follow(router, lane, second);
  expect(connections).toHaveLength(2);
  expect(requests[2].previous_response_id).toBe('r2');
  const outstanding = lane.begin();
  await collect(router.stream({ ...params(), responsesTurn: outstanding }));
  lane.close();
  outstanding.finish(true);
  await vi.waitFor(() => expect(server.clients.size).toBe(0));
  const slots = Array.from({ length: 33 }, () => new ResponsesSession());
  for (const slot of slots) await follow(router, slot, first);
  await vi.waitFor(() => expect(server.clients.size).toBe(32));
  await follow(router, slots[0], second);
  expect(requests.at(-1)).not.toHaveProperty('previous_response_id');
  for (const slot of slots) slot.close();
  await vi.waitFor(() => expect(server.clients.size).toBe(0));
});

it('continues a sessionless CLI REPL and starts fresh after /clear', async ({ onTestFinished }) => {
  const dir = mkdtempSync(join(tmpdir(), 'yeaft-response-repl-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const { provider, connections, requests } = await fixture((ws, send, n) => {
    send({ type: 'response.output_text.delta', delta: 'ok' });
    send(done([text], 'r' + n));
  });
  writeFileSync(join(dir, 'models_dev_cache.json'), '{}');
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ providers: [provider],
    primaryModel: params().model, fastModel: params().model, language: 'en' }));
  const run = promisify(execFile)(process.execPath, [resolve('agent/yeaft/cli.js'), '--interactive', '--skip-mcp', '--skip-skills'], {
    cwd: dir, timeout: 20_000,
    env: { ...process.env, YEAFT_DIR: dir, YEAFT_SKIP_MANAGED_CLI_INSTALLS: 'true' },
  });
  run.child.stdin.end('one\ntwo\n/clear\nthree\n/exit\n');
  await run;
  expect(requests).toHaveLength(3);
  expect(connections).toHaveLength(2);
  expect(requests[1].previous_response_id).toBe('r1');
  expect(requests[1].input).toEqual([{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'two' }] }]);
  expect(requests[2]).not.toHaveProperty('previous_response_id');
  expect(requests[2].prompt_cache_key).not.toBe(requests[1].prompt_cache_key);
  await vi.waitFor(() => expect(server.clients.size).toBe(0));
}, 30_000);
