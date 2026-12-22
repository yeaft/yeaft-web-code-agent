import { afterEach, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import { WebSocketServer } from 'ws';
import { ResponsesSession } from '../../../agent/yeaft/llm/responses-session.js';
import { AdapterRouter } from '../../../agent/yeaft/llm/router.js';

let server;
afterEach(async () => {
  for (const ws of server.clients) ws.terminate();
  await new Promise(resolve => server.close(resolve));
});

async function setup(negotiate = true) {
  const frames = [], connections = [];
  server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  server.on('headers', (headers, req) => {
    if (negotiate && req.headers['x-yeaft-responses-mux'] === '1') headers.push('X-Yeaft-Responses-Mux: 1');
  });
  server.on('connection', ws => {
    connections.push(ws);
    ws.on('message', data => {
      const frame = JSON.parse(data);
      frames.push({ ws, ...frame });
    });
  });
  await once(server, 'listening');
  const baseUrl = `ws://127.0.0.1:${server.address().port}/responses`;
  const client = (sessionId, apiKey = 'key', scope = {}) => {
    const router = new AdapterRouter({ providers: [{ name: 'proxy', protocol: 'openai-responses', models: ['gpt-5'], baseUrl, apiKey }] });
    const slot = new ResponsesSession();
    const requestIdentity = { instanceScope: 'i', ownerScope: 'o', sessionId, vpId: 'v', threadId: 'main', ...scope };
    return {
      close: () => slot.close(),
      async ask(history = [], signal, limit) {
        const responsesTurn = slot.begin();
        const messages = [...history, { role: 'user', content: sessionId }];
        const events = [];
        try {
          for await (const event of router.stream({ model: 'proxy/gpt-5', messages, signal, requestIdentity,
            extraBody: { stream_id: 'forged' }, responsesTurn, maxRequestBodyBytes: limit })) events.push(event);
          return events;
        } finally { responsesTurn.finish(events.at(-1)?.stopReason === 'end_turn'); }
      },
    };
  };
  const requests = () => frames.filter(f => f.type === 'response.create');
  const wait = n => vi.waitFor(() => expect(requests()).toHaveLength(n));
  return { client, frames, requests, connections, wait };
}
function send({ ws, stream_id }, event) { ws.send(JSON.stringify({ stream_id, ...event })); }
function delta(f, text) { send(f, { type: 'response.output_text.delta', delta: text }); }
function finish(f, text, phase = 'final_answer') {
  const output = [{ type: 'message', phase, role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text, annotations: [], logprobs: [] }] }];
  send(f, { type: 'response.completed', response: { id: `id-${text}`, status: 'completed', output } });
}
const history = name => [{ role: 'user', content: name }, { role: 'assistant', content: name.toUpperCase() }];

it('negotiates one cold connection across adapters; interleaved streams keep independent follow-up IDs', async () => {
  const { client, connections, requests, wait } = await setup();
  const a = client('a'), b = client('b');
  const both = Promise.all([a.ask(), b.ask()]);
  await wait(2);
  expect(connections).toHaveLength(1);
  const [x, y] = requests().sort((i, j) => JSON.stringify(i.input).localeCompare(JSON.stringify(j.input)));
  expect(x.stream_id).toMatch(/^[a-z0-9-]{36}$/);
  expect(x.stream_id).not.toBe(y.stream_id);
  delta(x, 'A'); delta(y, 'B'); finish(y, 'B'); finish(x, 'A');
  const [one, two] = await both;
  expect(one).toContainEqual(expect.objectContaining({ text: 'A' }));
  expect(two).toContainEqual(expect.objectContaining({ text: 'B' }));
  const more = Promise.all([b.ask(history('b')), a.ask(history('a'))]);
  await wait(4);
  for (const f of requests().slice(2)) {
    expect(f.previous_response_id).toBe(f.stream_id === x.stream_id ? 'id-A' : 'id-B');
    expect(f.input).toHaveLength(1);
    finish(f, 'ok');
  }
  await more;
  a.close(); b.close();
  await vi.waitFor(() => expect(server.clients.size).toBe(0));
});

it('aborts only one lane and discards late output without delivering it to a sibling', async () => {
  const { client, frames, requests, connections, wait } = await setup();
  const abort = new AbortController();
  const a = client('a'), b = client('b');
  const one = a.ask([], abort.signal).catch(e => e);
  await wait(1);
  const two = b.ask();
  await wait(2);
  const [x, y] = requests();
  abort.abort();
  expect(await one).toMatchObject({ name: 'LLMAbortError' });
  await vi.waitFor(() => expect(frames.at(-1)).toMatchObject({ type: 'stream.close', stream_id: x.stream_id }));
  delta(x, 'private'); delta(y, 'safe'); finish(y, 'safe');
  expect(JSON.stringify(await two)).not.toContain('private');
  expect(connections).toHaveLength(1);
  b.close();
});

it('never guesses the recipient of untagged events or replays dispatched work after shared failure', async () => {
  const { client, requests, connections, wait } = await setup();
  const a = client('a'), b = client('b');
  const result = Promise.allSettled([a.ask(), b.ask()]);
  await wait(2);
  delta({ ws: connections[0] }, 'unroutable');
  for (const item of await result) expect(item).toMatchObject({ status: 'rejected', reason: { replayUnsafe: true } });
  const again = a.ask(history('a'));
  await wait(3);
  expect(requests()[2]).not.toHaveProperty('previous_response_id');
  finish(requests()[2], 'safe'); await again;
  expect(connections).toHaveLength(2);
  a.close();
});

it('isolates owners, instances and credentials and spills over at 16 retained lanes', async () => {
  const { client, connections, requests, wait } = await setup();
  const slots = [...Array.from({ length: 17 }, (_, n) => client('s' + n)), client('a', 'other'),
    client('a', 'key', { ownerScope: 'other' }), client('b', 'key', { instanceScope: 'other' })];
  const result = Promise.all(slots.map(s => s.ask()));
  await wait(20);
  expect(connections).toHaveLength(5);
  expect(new Set(requests().map(f => f.stream_id)).size).toBe(20);
  for (const f of requests()) finish(f, 'ok');
  await result;
  slots.forEach(s => s.close());
});

it('keeps old servers on isolated sockets without a stream_id even during simultaneous startup', async () => {
  const { client, connections, requests, wait } = await setup(false);
  const slots = [client('a'), client('b'), client('c')];
  const result = Promise.all(slots.map(s => s.ask()));
  await wait(3);
  expect(connections).toHaveLength(3);
  for (const f of requests()) { expect(f).not.toHaveProperty('stream_id'); finish(f, 'ok'); }
  await result;
  slots.forEach(s => s.close());
});

it('bounds tagged frame bytes before sending and resyncs non-final phases without evicting siblings', async () => {
  const { client, requests, connections, wait } = await setup();
  const a = client('a'), b = client('b');
  const answer = a.ask();
  await wait(1);
  const { ws, ...wire } = requests()[0];
  finish(requests()[0], 'A', 'commentary');
  await answer;
  await expect(b.ask([], undefined, Buffer.byteLength(JSON.stringify(wire)) - 1)).rejects.toMatchObject({ name: 'LLMRequestTooLargeError' });
  const again = a.ask(history('a'));
  await wait(2);
  expect(requests()[1].stream_id).toBe(wire.stream_id);
  expect(requests()[1].input).toHaveLength(3);
  expect(requests()[1]).not.toHaveProperty('previous_response_id');
  finish(requests()[1], 'ok'); await again;
  expect(connections).toEqual([ws]);
  a.close(); b.close();
});

it('replaces only the stale lane after a definitive first-event rejection', async () => {
  const { client, requests, connections, wait } = await setup();
  const a = client('a'), b = client('b');
  const first = a.ask(); await wait(1);
  finish(requests()[0], 'A'); await first;
  const sibling = b.ask(); await wait(2);
  const follow = a.ask(history('a')); await wait(3);
  expect(requests()[2].previous_response_id).toBe('id-A');
  send(requests()[2], { type: 'error', status: 400, error: { code: 'previous_response_not_found' } });
  await wait(4);
  expect(requests()[3].stream_id).not.toBe(requests()[0].stream_id);
  expect(requests()[3].input).toHaveLength(3);
  expect(requests()[3]).not.toHaveProperty('previous_response_id');
  finish(requests()[3], 'ok'); finish(requests()[1], 'B');
  for (const events of await Promise.all([follow, sibling])) expect(events.at(-1).stopReason).toBe('end_turn');
  expect(connections).toHaveLength(1);
  a.close(); b.close();
});
