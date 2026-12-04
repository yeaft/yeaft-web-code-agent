import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';

const dataDir = mkdtempSync(join(tmpdir(), 'yeaft-output-relay-'));
vi.stubEnv('SERVER_DATA_DIR', dataDir);
const { CONFIG } = await import('../../server/config.js');
const { default: db, closeDb, userDb } = await import('../../server/database.js');
const { agents, webClients, userStatsDeltas } = await import('../../server/context.js');
const { generateSessionKey, decrypt } = await import('../../server/encryption.js');
const { issueSessionToken, revokeToken } = await import('../../server/auth/token.js');
const { handleAgentOutput } = await import('../../server/handlers/agent-output.js');
const { handleWebConnection } = await import('../../server/ws-client.js');

const originalSkipAuth = CONFIG.skipAuth;
const owner = userDb.getOrCreate('relay-owner');
const foreign = userDb.getOrCreate('relay-foreign');
const agent = { ownerId: owner.id, conversations: new Map() };
const output = overrides => ({ type: 'yeaft_output', sessionId: 'session',
  data: { type: 'text_delta', text: 'delta' }, ...overrides });
const deliver = msg => handleAgentOutput('agent', agent, msg);

function socket() {
  const ws = Object.assign(new EventEmitter(), { readyState: WebSocket.OPEN, send: vi.fn() });
  ws.close = vi.fn((code) => {
    ws.readyState = WebSocket.CLOSED;
    ws.emit('close', code);
  });
  return ws;
}

function tab(id, overrides = {}) {
  const client = { ws: socket(), userId: owner.id, authenticated: true, encryptOutbound: false,
    authToken: `test-${id}`, authSessionId: id, authIssuedAt: Math.floor(Date.now() / 1000),
    authExpiresAt: Date.now() + 60_000, ...overrides };
  webClients.set(id, client);
  return client.ws;
}

beforeEach(() => {
  CONFIG.skipAuth = false;
  agents.set('agent', agent);
});
afterEach(() => {
  CONFIG.skipAuth = originalSkipAuth;
  agents.clear();
  webClients.clear();
  userStatsDeltas.clear();
  vi.restoreAllMocks();
});
afterAll(() => {
  closeDb();
  rmSync(dataDir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

it.each(['session_output', 'claude_output', 'yeaft_history_chunk'])(
  'routes %s to owner tabs without scanning other accounts or encoding twice', async type => {
    const first = tab('first');
    const second = tab('second');
    const outsider = tab('foreign', { userId: foreign.id, role: 'admin' });
    const unauthenticated = tab('unauthenticated', { authenticated: false });
    const closed = tab('closed');
    closed.readyState = WebSocket.CLOSED;
    const allClients = vi.spyOn(webClients, Symbol.iterator);
    const toJSON = vi.fn(() => 'text: 你好');
    const text = { toJSON };
    const data = { type: 'text_delta', text };
    const msg = type === 'yeaft_history_chunk' ? { type, messages: [{ role: 'user', content: text }] }
      : { type, sessionId: '', vpId: '', turnId: 'turn', userTurnId: 'user-turn', threadId: 'thread', data };
    await deliver(msg);
    expect(allClients).not.toHaveBeenCalled();
    expect(toJSON).toHaveBeenCalledTimes(1);
    expect(first.send).toHaveBeenCalledTimes(1);
    expect(second.send.mock.calls).toEqual(first.send.mock.calls);
    for (const ws of [outsider, unauthenticated, closed]) expect(ws.send).not.toHaveBeenCalled();
    const wire = first.send.mock.lastCall[0];
    const frame = JSON.parse(wire);
    expect(frame.type).toBe(type === 'session_output' ? 'yeaft_output' : type);
    expect(frame.messages?.[0]?.content ?? frame.data.text).toBe('text: 你好');
    if (type === 'session_output') {
      expect(frame).toMatchObject({ agentId: 'agent', sessionId: '', vpId: '', turnId: 'turn', userTurnId: 'user-turn', threadId: 'thread' });
      expect(userStatsDeltas.get(owner.id).bytesSent).toBe(2 * wire.length);
    }
  },
);

it.each(['yeaft_output', 'yeaft_history_chunk'])('keeps correlated %s on the requester, with no owner fallback', async type => {
  const requester = tab('requester');
  const sibling = tab('sibling');
  const outsider = tab('other', { userId: foreign.id });
  const message = type === 'yeaft_output' ? output() : { type, sessionId: 'session', messages: [] };
  for (const id of ['requester', 'missing', 'other']) await deliver({ ...message, _requestClientId: id });
  expect(requester.send).toHaveBeenCalledTimes(1);
  expect(sibling.send).not.toHaveBeenCalled();
  expect(outsider.send).not.toHaveBeenCalled();
  expect(JSON.parse(requester.send.mock.lastCall[0])).not.toHaveProperty('_requestClientId');
});

it('keeps legacy encryption per socket and skips expired sessions and pending deletion', async () => {
  const plain = tab('plain');
  const firstKey = generateSessionKey();
  const secondKey = generateSessionKey();
  const first = tab('encrypted-a', { encryptOutbound: true, sessionKey: firstKey });
  const second = tab('encrypted-b', { encryptOutbound: true, sessionKey: secondKey });
  const expired = tab('expired', { authExpiresAt: Date.now() - 1 });
  await deliver(output());
  const expected = JSON.parse(plain.send.mock.lastCall[0]);
  const encryptedA = JSON.parse(first.send.mock.lastCall[0]);
  const encryptedB = JSON.parse(second.send.mock.lastCall[0]);
  expect(await decrypt(encryptedA, firstKey)).toEqual(expected);
  expect(await decrypt(encryptedB, secondKey)).toEqual(expected);
  expect(await decrypt(encryptedA, secondKey)).toBeNull();
  expect(expired.close).toHaveBeenCalledWith(1008, 'Session no longer valid');
  expect(expired.send).not.toHaveBeenCalled();

  db.prepare("UPDATE users SET deletion_state = 'pending' WHERE id = ?").run(owner.id);
  try {
    const toJSON = vi.fn(() => 'never serialized');
    await deliver(output({ data: { type: 'text_delta', text: { toJSON } } }));
    for (const ws of [plain, first, second]) expect(ws.send).toHaveBeenCalledTimes(1);
    expect(toJSON).not.toHaveBeenCalled();
  } finally {
    db.prepare("UPDATE users SET deletion_state = 'active' WHERE id = ?").run(owner.id);
  }
});

it('registers authenticated connections, removes them on close, and rechecks revocation after reconnect', async () => {
  const url = token => new URL(`http://localhost/?inventory=request&token=${token}`);
  const first = socket();
  handleWebConnection(first, url(issueSessionToken(owner.username)));
  expect(JSON.parse(first.send.mock.lastCall[0])).toMatchObject({ type: 'auth_result', success: true });
  const [[firstId, registered]] = webClients;
  registered.encryptOutbound = false;
  await deliver(output());
  expect(first.send).toHaveBeenCalledTimes(2);
  first.close(1000);
  expect(webClients.has(firstId)).toBe(false);
  expect([...webClients.entriesForUser(owner.id)]).toEqual([]);

  const reconnect = socket();
  const token = issueSessionToken(owner.username);
  handleWebConnection(reconnect, url(token));
  const [[newId, newClient]] = webClients;
  expect(newId).not.toBe(firstId);
  newClient.encryptOutbound = false;
  await deliver(output());
  expect(reconnect.send).toHaveBeenCalledTimes(2);
  revokeToken(token);
  await deliver(output());
  expect(reconnect.send).toHaveBeenCalledTimes(2);
  expect(reconnect.close).toHaveBeenCalledWith(1008, 'Session no longer valid');
  expect([...webClients.entriesForUser(owner.id)]).toEqual([]);
});

it('removes old owner membership when a client ID is reused or the registry is cleared', () => {
  tab('reused');
  const oldBucket = webClients.entriesForUser(owner.id);
  const ws = tab('reused', { userId: foreign.id });
  expect([...oldBucket]).toEqual([]);
  expect([...webClients.entriesForUser(foreign.id)]).toEqual([['reused', expect.objectContaining({ ws })]]);
  const bucket = webClients.entriesForUser(foreign.id);
  webClients.clear();
  expect([...bucket]).toEqual([]);
  expect([...webClients.entriesForUser(foreign.id)]).toEqual([]);
});

it('preserves skip-auth broadcast for ordinary output but not for a task result', async () => {
  CONFIG.skipAuth = true;
  const owned = tab('owner');
  const outsider = tab('other', { userId: foreign.id });
  await deliver(output());
  await deliver(output({ event: { type: 'session_crud_result', op: 'run_task', ok: false } }));
  expect(owned.send).toHaveBeenCalledTimes(2);
  expect(outsider.send).toHaveBeenCalledTimes(1);
});
