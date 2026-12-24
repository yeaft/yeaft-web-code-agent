// Usage: node scripts/benchmark-responses-first-delta.mjs [worktree-root] [samples]
// No network: time the actual Responses HTTP adapter against an in-process SSE fixture.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';

const samples = Number(process.argv[3] ?? 250);
assert(Number.isSafeInteger(samples) && samples > 0);
const { OpenAIResponsesAdapter } = await import(pathToFileURL(resolve(
  process.argv[2] ?? '.', 'agent/yeaft/llm/openai-responses.js',
)));
const baseUrl = 'https://offline-responses.invalid/v1';
const adapter = new OpenAIResponsesAdapter({ apiKey: 'fixture-key', baseUrl });
const identity = { instanceScope: 'instance', ownerScope: 'owner', sessionId: 'session', vpId: 'vp', threadId: 'thread' };
const item = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '首增量🙂' }] };
const sse = event => `data: ${JSON.stringify(event)}\n\n`;
const chunks = [
  sse({ type: 'response.created' }) + sse({ type: 'response.reasoning_summary_text.delta', delta: 'hidden' }),
  sse({ type: 'response.output_text.delta', delta: '' }) + sse({ type: 'response.output_text.delta', delta: '首增量🙂' }),
  sse({ type: 'response.completed', response: { status: 'completed', output: [item], usage: { input_tokens: 10, output_tokens: 3 } } }),
].map(chunk => Buffer.from(chunk));

const small = { messages: [{ role: 'user', content: 'hello' }], system: 'You are a helpful assistant.' };
const tools = Array.from({ length: 32 }, (_, index) => ({ name: `fixture_${index}`,
  description: 'Read synthetic application state for the task.',
  parameters: { type: 'object', properties: Object.fromEntries(Array.from({ length: 8 }, (_, field) => [
    `field_${field}`, { type: 'string', description: `Fixture field ${field}` },
  ])), required: ['field_0'] },
}));
const rich = { tools, system: 'Synthetic project instruction. '.repeat(160), messages: [
  ...Array.from({ length: 48 }, (_, i) => [
    { role: 'user', content: `Inspect synthetic module ${i}.` },
    { role: 'assistant', content: 'I will check the fixture.', toolCalls: [{ id: `call_${i}`, name: 'fixture_0', input: { field_0: `module_${i}` } }] },
    { role: 'tool', toolCallId: `call_${i}`, content: `Result ${i}: ` + 'synthetic tool output line\n'.repeat(100) },
    { role: 'assistant', content: 'State inspected.' },
  ]).flat(),
  ...small.messages,
] };

let dispatchedAt;
let wire;
const originalFetch = globalThis.fetch;
globalThis.fetch = async (url, options) => {
  dispatchedAt = performance.now();
  assert.equal(url, `${baseUrl}/responses`);
  wire = options.body;
  return new Response(new ReadableStream({ start(controller) {
    for (const chunk of chunks) controller.enqueue(chunk);
    controller.close();
  } }), { headers: { 'content-type': 'text/event-stream' } });
};

async function run(fixture) {
  const events = [];
  let firstDeltaAt;
  dispatchedAt = undefined;
  wire = undefined;
  const stream = adapter.stream({ ...fixture, model: 'fixture-model', requestIdentity: identity });
  const start = performance.now();
  for await (const event of stream) {
    if (firstDeltaAt === undefined && event.type === 'text_delta' && event.text.length > 0) firstDeltaAt = performance.now();
    events.push(event);
  }
  assert.deepEqual(events.map(event => event.type), ['provider_activity', 'text_delta', 'usage', 'stop']);
  assert.equal(events[1].text, '首增量🙂');
  return [dispatchedAt - start, firstDeltaAt - dispatchedAt, firstDeltaAt - start];
}

function stats(values) {
  values.sort((a, b) => a - b);
  const at = p => Number(values[Math.ceil(p * values.length) - 1].toFixed(3));
  return { p50: at(0.5), p95: at(0.95) };
}

try {
  for (const [name, fixture] of Object.entries({ small, rich })) {
    for (let i = 0; i < 40; i++) await run(fixture);
    const results = [];
    for (let i = 0; i < samples; i++) results.push(await run(fixture));
    console.log(JSON.stringify({ name, samples, bytes: Buffer.byteLength(wire),
      wireSha256: createHash('sha256').update(wire).digest('hex'),
      startToFetchMs: stats(results.map(row => row[0])),
      fetchToFirstTextMs: stats(results.map(row => row[1])),
      startToFirstTextMs: stats(results.map(row => row[2])),
    }));
  }
} finally {
  globalThis.fetch = originalFetch;
}
