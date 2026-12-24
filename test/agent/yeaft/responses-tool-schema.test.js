import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFullRegistry } from '../../../agent/yeaft/tools/index.js';
import { mcpListTools, mcpCallTool } from '../../../agent/yeaft/tools/mcp-tools.js';
import { PersonCapabilities } from '../../../agent/yeaft/person/capabilities.js';
import { EXECUTION_GOAL_TOOL } from '../../../agent/yeaft/person/execution-goal.js';
import { LLMToolInputError } from '../../../agent/yeaft/llm/adapter.js';
import { OpenAIResponsesAdapter } from '../../../agent/yeaft/llm/openai-responses.js';
import {
  createProposeWorkItemActionsTool, createRequestWorkItemReplanTool, createSubmitWorkItemPlanTool,
  createSubmitWorkItemReplanTool, createWorkItemToolRegistry, createWorkItemVpTool,
} from '../../../agent/yeaft/work-center/runner.js';

const json = data => new Response(JSON.stringify(data), { headers: { 'content-type': 'application/json' } });
const sse = events => new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
const collect = async iterator => { const events = []; for await (const event of iterator) events.push(event); return events; };
const callItem = (name, args, suffix = '1') => ({ type: 'function_call', id: `fc_${suffix}`, call_id: `call_${suffix}`, name, arguments: JSON.stringify(args), status: 'completed' });
const done = (output = []) => ({ id: 'response_1', status: 'completed', output, usage: { input_tokens: 10, output_tokens: 8 } });
const params = { model: 'gpt-5', messages: [{ role: 'user', content: 'Use the tool.' }] };
const responses = () => new OpenAIResponsesAdapter({ apiKey: 'fixture' });
const inputSchema = { type: 'object', additionalProperties: false, properties: {
  values: { type: 'array', uniqueItems: true, items: { type: 'string' } },
  text: { type: 'string' },
}, required: ['values'] };
const tool = (name, parameters) => ({ name, parameters, description: `Fixture ${name}` });
const asFunction = t => ({ type: 'function', ...t });
afterEach(() => vi.unstubAllGlobals());

// Independent assertion against the supported Responses schema vocabulary.
const strictKeys = new Set(['type', 'description', 'properties', 'required', 'additionalProperties', 'items', 'anyOf', 'enum',
  'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf', 'minItems', 'maxItems']);
function strictSchema(schema, path, root = true) {
  expect(Object.keys(schema).filter(key => !strictKeys.has(key)), path).toEqual([]);
  if (root) { expect(schema.type, path).toBe('object'); expect(schema.anyOf, path).toBeUndefined(); }
  if (schema.type === 'object' || Array.isArray(schema.type) && schema.type.includes('object')) {
    expect(schema.additionalProperties, path).toBe(false);
    expect(schema.required, path).toEqual(Object.keys(schema.properties));
    for (const [key, child] of Object.entries(schema.properties)) strictSchema(child, `${path}.${key}`, false);
  }
  if (schema.enum) expect(schema.enum.length, path).toBeGreaterThan(0);
  if (schema.items) strictSchema(schema.items, `${path}[]`, false);
  schema.anyOf?.forEach((child, i) => strictSchema(child, `${path}/anyOf/${i}`, false));
}

describe('Responses strict tool boundary', () => {
  it('groups common built-ins without changing native input, descriptions, or external same-name tools', async () => {
    const registry = createFullRegistry();
    const fixtures = [
      ['Bash', { command: 'echo "options": text' }, { background: false, timeout_ms: 0, taskTitle: '' }],
      ['Grep', { pattern: 'needle' }, { path: 'src', output_mode: 'content', context: 0, fixed_strings: false }],
      ['FileRead', { file_path: 'x' }, { offset: 0, limit: 1 }],
      ['WebFetch', { url: 'https://example.test/' }, {}],
      ['ReadTaskLog', { taskId: 'id' }, { offset: 0, tail: false }],
    ];
    const tools = registry.getToolDefs('en').filter(t => fixtures.some(([name]) => name === t.name));
    expect(tools.map(t => t.name).sort()).toEqual(fixtures.map(([name]) => name).sort());
    const before = structuredClone(tools);
    vi.stubGlobal('fetch', vi.fn(async (_url, req) => {
      const body = JSON.parse(req.body);
      const items = fixtures.map(([name, base, options], i) => {
        const source = tools.find(t => t.name === name).parameters;
        const t = body.tools.find(t => t.name === name);
        expect(t.strict).toBe(true);
        strictSchema(t.parameters, name);
        expect(t.parameters.required).toEqual([...source.required, 'options']);
        const group = t.parameters.properties.options;
        expect(group.type).toEqual(['object', 'null']);
        expect(group.required).toEqual(Object.keys(source.properties).filter(key => !source.required.includes(key)));
        for (const key of group.required) expect(group.properties[key].description).toBe(source.properties[key].description);
        const dense = Object.fromEntries(group.required.map(key => [key, options[key] ?? null]));
        return callItem(name, { ...base, options: Object.keys(options).length ? dense : null }, i);
      });
      return json(done(items));
    }));
    const result = await collect(responses().stream({ ...params, tools }));
    expect(result.filter(e => e.type === 'tool_call').map(({ name, input }) => [name, input]))
      .toEqual(fixtures.map(([name, base, options]) => [name, { ...base, ...options }]));
    expect(tools).toEqual(before);

    const bash = tools.find(t => t.name === 'Bash');
    const external = asFunction({ ...bash, parameters: { ...bash.parameters, additionalProperties: false } });
    vi.stubGlobal('fetch', vi.fn(async (_url, req) => {
      const [wire] = JSON.parse(req.body).tools;
      expect(wire.parameters.properties).not.toHaveProperty('options');
      expect(wire.parameters.properties).toHaveProperty('background');
      return json(done([callItem('Bash', { command: 'echo external', background: false })]));
    }));
    const externalResult = await collect(responses().stream({ ...params, tools, extraBody: { tools: [external] } }));
    expect(externalResult.find(e => e.type === 'tool_call')?.input).toEqual({ command: 'echo external', background: false });
  });

  it('replays original wire items (including pre-grouped flat history) and reconstructs native-only history', async () => {
    const tools = createFullRegistry().getToolDefs().filter(t => t.name === 'Bash');
    const adapter = responses();
    const requestIdentity = { instanceScope: 'i', ownerScope: 'o', sessionId: 's', vpId: 'v', threadId: 'main' };
    const command = 'echo ok';
    const background = false;
    const grouped = callItem('Bash', { command, options: { background } });
    const flat = callItem('Bash', { command, background });
    for (const [item, initialTools] of [[grouped, tools], [flat, []], [flat, tools]]) {
      vi.stubGlobal('fetch', vi.fn(async () => json(done([item]))));
      const events = await collect(adapter.stream({ ...params, requestIdentity, tools: initialTools }));
      expect(events.find(e => e.type === 'tool_call')?.input).toEqual({ command, background });
      const state = events.find(e => e.type === 'provider_state')?.providerState;
      expect(state?.items).toEqual([item]);
      const toolCalls = [{ id: item.call_id, name: item.name, input: { command, background } }];
      for (const providerState of [state, undefined]) {
        const messages = [...params.messages, { role: 'assistant', content: '', toolCalls, providerState },
          { role: 'tool', toolCallId: item.call_id, content: 'ok' }];
        const fetch = vi.fn(async () => json(done()));
        vi.stubGlobal('fetch', fetch);
        expect((await collect(adapter.stream({ ...params, requestIdentity, tools, messages }))).at(-1).type).toBe('stop');
        const wire = JSON.parse(fetch.mock.calls[0][1].body).input.find(i => i.type === 'function_call');
        if (providerState) expect(wire).toEqual(item);
        else expect(JSON.parse(wire.arguments)).toEqual({ command, options: { cwd: null, timeout_ms: null,
          background, persistent: null, taskTitle: null } });
      }
    }
  });

  it.each([
    '{"command":"echo ok","options":[true]}',
    '{"command":"echo ok","options":"{}"}',
    '{"command":"echo ok","options":{"command":"echo override"}}',
    '{"command":"echo ok","options":{"__proto__":{"background":true}}}',
    '{"command":"echo ok","options":{"unknown":null}}',
    '{"command":"echo ok","options":{"background":"false"}}',
    '{"command":"echo ok","background":true,"options":null}',
    '{"command":"echo ok","background":null,"options":{"background":false}}',
    '{"command":"echo ok","options":{"background":false,"backgr\\u006fund":true}}',
    '{"command":"echo ok","options":{"persistent":true},"options":null}',
    '{"command":"echo ok","co\\u006dmand":"echo override","options":null}',
  ])('withholds the whole batch on invalid Bash options: %s', async args => {
    const tools = createFullRegistry().getToolDefs().filter(t => t.name === 'Bash');
    const good = callItem('Bash', { command: 'echo first', options: null });
    const bad = { ...callItem('Bash', {}, '2'), arguments: args };
    for (const reply of [() => json(done([good, bad])), () => sse([
      { type: 'response.output_item.done', output_index: 0, item: good },
      { type: 'response.output_item.done', output_index: 1, item: bad },
      { type: 'response.completed', response: done([good]) },
    ])]) {
      vi.stubGlobal('fetch', vi.fn(async () => reply()));
      const events = await collect(responses().stream({ ...params, tools }));
      expect(events.map(e => e.type)).toEqual(['usage', 'error']);
      expect(events.at(-1)).toMatchObject({ error: expect.any(LLMToolInputError), retryable: false });
    }
  });

  it('decodes nullable ViewImage options and keeps image slots native and ordered on the Responses wire', async () => {
    const tools = createFullRegistry().getToolDefs('en').filter(entry => entry.name === 'ViewImage');
    expect(tools).toHaveLength(1);
    const input = { file_paths: ['one.png', 'two.webp'], resize: { width: 100, height: 100 } };
    const request = callItem('ViewImage', { file_path: null, crop: null, ...input });
    const fetch = vi.fn(async () => json(done([request])));
    vi.stubGlobal('fetch', fetch);
    const adapter = responses();
    const events = await collect(adapter.stream({ ...params, tools }));
    expect(events.find(event => event.type === 'tool_call')).toMatchObject({ id: request.call_id, input });
    expect(events.find(event => event.type === 'tool_call').input).toEqual(input);
    const schema = JSON.parse(fetch.mock.lastCall[1].body).tools.find(entry => entry.name === 'ViewImage').parameters;
    expect(schema.properties.file_paths).toMatchObject({ type: ['array', 'null'], maxItems: 5 });
    const text = value => ({ type: 'text', text: value });
    const image = (media_type, data) => ({ type: 'image', source: { type: 'base64', media_type, data } });
    const messages = [...params.messages,
      { role: 'assistant', content: '', toolCalls: [{ id: request.call_id, name: 'ViewImage', input }] },
      { role: 'tool', toolCallId: request.call_id, content: [text('ViewImage batch item 1: "one.png"'), image('image/png', 'YWJj'),
        text('ViewImage batch item 2: "two.webp"'), image('image/webp', 'ZGVm')] }];
    fetch.mockResolvedValueOnce(json(done()));
    await adapter.call({ ...params, tools, messages });
    const result = JSON.parse(fetch.mock.lastCall[1].body).input.find(entry => entry.type === 'function_call_output');
    expect(result.call_id).toBe(request.call_id);
    expect(result.output).toMatchObject([
      { type: 'input_text', text: 'ViewImage batch item 1: "one.png"' }, { type: 'input_image', image_url: 'data:image/png;base64,YWJj' },
      { type: 'input_text', text: 'ViewImage batch item 2: "two.webp"' }, { type: 'input_image', image_url: 'data:image/webp;base64,ZGVm' },
    ]);
  });

  it('sends every registered Session, Person and Work Center function as strict without mutating its source contract', async () => {
    const source = createFullRegistry();
    source.registerAll([mcpListTools, mcpCallTool]);
    const person = new PersonCapabilities(null, 'fixture');
    const create = [createWorkItemVpTool, createSubmitWorkItemPlanTool, createProposeWorkItemActionsTool, createRequestWorkItemReplanTool, createSubmitWorkItemReplanTool];
    const work = vps => createWorkItemToolRegistry({ workDir: process.cwd(), runTools: create.map(factory => factory({
      workItem: { planRevision: 7 }, vps, actions: [], action: {}, isRunActive: () => true,
    })) }).getToolDefs();
    const catalogs = [source.getToolDefs('en'), source.getToolDefs('zh'), [...person.executionTools(), EXECUTION_GOAL_TOOL],
      work([]), work([{ id: 'vp-fixture', role: 'Fixture' }])];
    for (const tools of catalogs) {
      const before = structuredClone(tools);
      vi.stubGlobal('fetch', vi.fn(async (_url, req) => {
        const body = JSON.parse(req.body);
        expect(body.tools.map(t => t.name)).toEqual(tools.map(t => t.name));
        for (const t of body.tools) {
          expect(t.strict, t.name).toBe(true);
          strictSchema(t.parameters, t.name);
        }
        const reply = body.tools.find(t => t.name === 'Conversation__reply');
        if (reply) expect(reply.parameters.properties.messageIds.description).toMatch(/at most once/);
        const propose = body.tools.find(t => t.name === 'ProposeWorkItemActions');
        if (propose) {
          expect(propose.parameters.properties.dependencyPatches.maxItems).toBe(0);
          const candidates = propose.parameters.properties.actions.items.properties.candidateVpIds;
          if (!candidates.items.enum) expect(candidates.maxItems).toBe(0);
          else expect(candidates.items.enum).toEqual(['vp-fixture']);
        }
        return json(done());
      }));
      expect((await collect(responses().stream({ ...params, tools }))).at(-1).type).toBe('stop');
      expect(tools).toEqual(before);
    }
  });

  it('fails malformed batches and runs only strictly complete content-filtered batches (SSE, JSON, call, extraBody)', async () => {
    const active = asFunction(tool('mcp__fixture__open', { type: 'object', additionalProperties: true }));
    const good = callItem(active.name, { argumentsJson: '{"id":"good"}' });
    const malformed = callItem(active.name, { argumentsJson: '{bad inner JSON' }, '2');
    const make = [() => json(done([good, malformed])), () => sse([
      { type: 'response.output_item.added', output_index: 0, item: good },
      { type: 'response.function_call_arguments.done', output_index: 0, arguments: good.arguments },
      { type: 'response.output_item.done', output_index: 1, item: malformed },
      { type: 'response.completed', response: done([good]) },
    ]), () => sse([
      { type: 'response.output_item.done', output_index: 0, item: good },
      { type: 'response.completed', response: done([callItem(active.name, { argumentsJson: '{"id":"different"}' })]) },
    ])];
    const options = { ...params, tools: [tool('Unused', inputSchema)], extraBody: { tools: [active, { type: 'web_search' }] } };
    for (const reply of make) {
      vi.stubGlobal('fetch', vi.fn(async (_url, req) => {
        const body = JSON.parse(req.body);
        expect(body.tools[0]).toMatchObject({ name: active.name, strict: true });
        expect(body.tools[1]).toEqual({ type: 'web_search' });
        return reply();
      }));
      const result = await collect(responses().stream(options));
      expect(result.map(event => event.type)).toEqual(['usage', 'error']);
      expect(result.at(-1)).toMatchObject({ retryable: false, error: expect.any(LLMToolInputError) });
    }
    vi.stubGlobal('fetch', vi.fn(async () => json(done([malformed]))));
    await expect(responses().call(options)).rejects.toBeInstanceOf(LLMToolInputError);
    // Without a content filter an item marked incomplete still rejects the batch as non-retryable tool
    // input on every ending, never as a retryable transport failure (EOF) or a generic failure. The
    // request carries a hosted tool (web_search), so the response is also flagged as unsafe to replay.
    const truncated = { ...good, status: 'incomplete' };
    for (const ending of [[], [{ type: 'response.failed', response: { error: { code: 'server_error', message: 'boom' } } }],
      [{ type: 'response.completed', response: done([truncated]) }],
      [{ type: 'response.incomplete', response: { ...done([truncated]), status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } } }]]) {
      vi.stubGlobal('fetch', vi.fn(async () => sse([{ type: 'response.output_item.done', output_index: 0, item: truncated }, ...ending])));
      const result = await collect(responses().stream(options));
      expect(result.filter(event => event.type === 'tool_call' || event.type === 'error'))
        .toEqual([{ type: 'error', retryable: false, replayUnsafe: true, error: expect.any(LLMToolInputError) }]);
    }

    const filtered = output => ({ id: 'response_filtered', status: 'incomplete', incomplete_details: { reason: 'content_filter' },
      output, usage: { input_tokens: 10, output_tokens: 8 } });
    // A filter verdict alone does not withhold calls. llm-proxy marks every filtered item incomplete,
    // so strict argument parsing proves completeness; the filtered items never become replay state.
    const proxied = { ...good, status: 'incomplete' };
    const cut = { ...proxied, arguments: good.arguments.slice(0, -3) };
    const streamed = item => sse([{ type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '', status: 'in_progress' } },
      { type: 'response.function_call_arguments.done', output_index: 0, arguments: item.arguments },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.incomplete', response: filtered([item]) }]);
    for (const reply of [() => streamed(proxied), () => json(filtered([proxied]))]) {
      vi.stubGlobal('fetch', vi.fn(async () => reply()));
      const result = await collect(responses().stream(options));
      expect(result.filter(event => event.type === 'tool_call')).toEqual([expect.objectContaining({ id: good.call_id, name: active.name })]);
      expect(result.some(event => event.type === 'provider_state' || event.type === 'error')).toBe(false);
      expect(result.at(-1)).toEqual({ type: 'stop', stopReason: 'tool_use', stopDetails: { type: 'content_filter',
        reason: 'content_filter', blocked: 'response', withheldToolCalls: 0 } });
    }
    // Any cut-off, malformed or inconsistent call withholds the whole batch, counting each exposed call once by call_id.
    const sibling = callItem('Unlisted', {}, '3');
    const filteredReplies = [
      // llm-proxy relays cut-off arguments verbatim.
      [() => streamed(cut), 1, [active.name]],
      // One whole call does not license running a sibling that was cut off.
      [() => json(filtered([proxied, { ...cut, id: 'fc_4', call_id: 'call_4' }])), 2, [active.name]],
      // The terminal projection omits a sibling the stream already completed.
      [() => sse([{ type: 'response.output_item.done', output_index: 0, item: good },
        { type: 'response.output_item.done', output_index: 1, item: sibling },
        { type: 'response.incomplete', response: filtered([sibling]) }]), 2, [active.name, 'undeclared tool']],
      // Arguments were still streaming when the filter stopped the response.
      [() => sse([{ type: 'response.output_item.added', output_index: 0, item: { ...good, arguments: '', status: 'in_progress' } },
        { type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"argumentsJson":' },
        { type: 'response.incomplete', response: filtered([]) }]), 1, [active.name]],
      [() => json(filtered([good, malformed])), 2, [active.name]],
    ];
    for (const [reply, count, names] of filteredReplies) {
      vi.stubGlobal('fetch', vi.fn(async () => reply()));
      const result = await collect(responses().stream(options));
      expect(result.some(event => event.type === 'tool_call' || event.type === 'provider_state')).toBe(false);
      expect(result.at(-1)).toEqual({ type: 'stop', stopReason: 'refusal', replayUnsafe: true, stopDetails: { type: 'content_filter',
        reason: 'content_filter', blocked: 'response', withheldToolCalls: count, withheldTools: names } });
    }
    vi.stubGlobal('fetch', vi.fn(async () => json(filtered([good]))));
    expect(await responses().call(options)).toMatchObject({ stopReason: 'refusal', providerState: null });

    // After any 2xx the hosted tool may already have run, so even a thrown cut stream or failed JSON
    // response is unsafe to replay. An HTTP rejection happens before generation and stays retryable.
    const thrown = async reply => {
      vi.stubGlobal('fetch', vi.fn(async () => reply()));
      try { await collect(responses().stream(options)); } catch (error) { return error; }
      throw new Error('expected the stream to throw');
    };
    for (const reply of [() => sse([{ type: 'response.output_text.delta', delta: 'cut' }]), () => json({ status: 'failed', output: [] })]) {
      expect(await thrown(reply)).toMatchObject({ name: 'LLMServerError', replayUnsafe: true });
    }
    const rejected = await thrown(() => new Response('{"error":{"message":"busy"}}', { status: 503 }));
    expect(rejected.name).toBe('LLMServerError');
    expect(rejected.replayUnsafe).toBeUndefined();
  });
});
