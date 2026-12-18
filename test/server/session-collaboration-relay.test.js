import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockAgent, createMockWebClient } from '../helpers/mockWs.js';

vi.stubEnv('SERVER_DATA_DIR', undefined);
vi.stubEnv('TEST_DB_PATH', ':memory:');
const { CONFIG } = await import('../../server/config.js');
const { agents, pendingFiles } = await import('../../server/context.js');
const { closeDb, userDb, yeaftSessionDb, yeaftProjectDb } = await import('../../server/database.js');
const { handleClientConversation } = await import('../../server/handlers/client-conversation.js');
const { handleAgentOutput } = await import('../../server/handlers/agent-output.js');
const { handleWebConnection } = await import('../../server/ws-client.js');
const { completeLogin } = await import('../../server/auth/login.js');
const encryption = await import('../../server/encryption.js');

const savedSkipAuth = CONFIG.skipAuth;
const ownerId = userDb.getOrCreate('session-collaboration-owner').id;
const otherOwnerId = userDb.getOrCreate('session-collaboration-outsider').id;
const agentId = 'collaboration-agent';
const sourceId = 'session_source';
const targetId = 'session_target';
const targetProject = yeaftProjectDb.create(ownerId, 'Target Project');
const capabilities = ['session_collaboration', 'session_collaboration_natural', 'session_auto_route', 'session_send_retry'];
const request = {
  type: 'yeaft_session_send', agentId, sessionId: sourceId, id: 'message-1', requestId: 'request-1',
  conversationId: 'conversation-1', text: 'Work on an independent Session',
  collaboration: { sessionId: targetId, mode: 'ask' },
};

function addSession(id, name, { owner = ownerId, agent = agentId, ...meta } = {}) {
  yeaftSessionDb.upsertFromSnapshot(owner, agent, { id, name, ...meta });
}
addSession('session_foreign', 'Foreign Session', { owner: otherOwnerId });
addSession('session_other_agent', 'Other Agent', { agent: 'other-agent' });
addSession('session_archived', 'Archived Session');
yeaftSessionDb.setArchivedForAgent(ownerId, agentId, 'session_archived', true);
addSession('session_scheduled', 'Scheduled Session', { task: { enabled: false } });
yeaftProjectDb.updateInstruction(ownerId, targetProject.id, 'Target Project instructions');

let agent, client;
beforeEach(() => {
  CONFIG.skipAuth = false;
  agent = createMockAgent({ ownerId, capabilities: [...capabilities], encryptOutbound: false });
  client = createMockWebClient({ userId: ownerId, role: 'pro', encryptOutbound: false });
  agents.set(agentId, agent);
  addSession(sourceId, 'Source catalog title');
  addSession(targetId, 'Target catalog title');
  yeaftProjectDb.moveSession(ownerId, { agentId, sessionId: targetId, projectId: targetProject.id });
});
afterEach(() => {
  agents.clear();
  pendingFiles.clear();
  vi.restoreAllMocks();
  CONFIG.skipAuth = savedSkipAuth;
});
afterAll(() => {
  closeDb();
  vi.unstubAllEnvs();
});

async function send(overrides = {}) {
  await handleClientConversation('sender', client, { ...request, ...overrides }, async () => true);
}

function expectDenied(correlation = {}) {
  expect(agent.ws.getSentMessages()).toEqual([]);
  expect(client.ws.getSentMessages()).toEqual([expect.objectContaining({
    type: 'error', code: 'session_collaboration_denied', agentId, sessionId: sourceId,
    id: request.id, clientMessageId: request.id, requestId: request.requestId,
    conversationId: request.conversationId, ...correlation,
  })]);
}

it('issues a Server-only authorized frame, with uploads and quotes confined to the original send', async () => {
  const quote = { sessionId: sourceId, text: 'Source quote' };
  pendingFiles.set('owned-file', {
    userId: ownerId, uploadedAt: Date.now(), name: 'source.txt', mimeType: 'text/plain', buffer: Buffer.from('Source bytes'),
  });
  await send({ deliveryReceipt: 1, attachments: [{ fileId: 'owned-file' }], quote,
    _requestClientId: 'victim', projectContext: { projectName: 'Forged Project' },
    _sessionCollaboration: { sessionId: 'session_other_agent', sessionName: 'Forged title', ownerId: otherOwnerId, mode: 'delegate' },
  });
  expect(client.ws.getSentMessages()).toEqual([]);
  const [forwarded] = agent.ws.getSentMessages();
  expect(agent.ws.getSentMessages()).toHaveLength(1);
  expect(forwarded).toMatchObject({ type: 'session_collaboration_authorized', id: request.id, sessionId: sourceId, text: request.text,
    _requestClientId: 'sender', deliveryReceipt: 1, quote,
    files: [{ name: 'source.txt', mimeType: 'text/plain', data: Buffer.from('Source bytes').toString('base64') }],
    projectContext: { projectId: null, projectName: null },
  });
  expect(forwarded).not.toHaveProperty('collaboration');
  expect(forwarded).not.toHaveProperty('attachments');
  expect(forwarded._sessionCollaboration).toEqual({
    sessionId: targetId, sessionName: 'Target catalog title', sourceSessionName: 'Source catalog title',
    ownerId, mode: 'ask',
  });
});

describe('fail-closed collaboration admission', () => {
  it.each(['session_foreign', 'session_other_agent', 'session_archived', 'session_scheduled', 'grp_default'])(
    'denies inaccessible, inactive or non-native source %s', async sessionId => {
      await send({ sessionId });
      expectDenied({ sessionId });
    },
  );

});

it.each(['yeaft_session_send', 'yeaft_session_chat', 'unify_session_send', 'unify_group_chat', 'yeaft_auto_route_send'])(
  'strips a browser grant on plain %s and preserves ordinary sending to an older runtime', async type => {
    agent.capabilities = ['session_send_retry', 'session_auto_route'];
    const { collaboration, ...plain } = request;
    await handleClientConversation('sender', client, { ...plain, type,
      _sessionCollaboration: { ...collaboration, ownerId },
    }, async () => true);
    const message = agent.ws.getLastMessage();
    expect(message).toMatchObject({ type: type.replace(/^unify_/, 'yeaft_'), text: request.text });
    expect(message).not.toHaveProperty('_sessionCollaboration');
    expect(message).not.toHaveProperty('collaboration');
    expect(client.ws.getSentMessages()).toEqual([]);
  },
);

it('lists only same-owner active non-scheduled peer Sessions on session_collaboration_list and filters by query', async () => {
  const reqId = '11111111-2222-4333-8444-555555555555';
  await handleAgentOutput(agentId, agent, {
    type: 'session_collaboration_list', requestId: reqId, ownerId, sourceSessionId: sourceId,
  });
  expect(agent.ws.getLastMessage()).toEqual({
    type: 'session_collaboration_listed',
    requestId: reqId,
    sourceSessionId: sourceId,
    ok: true,
    truncated: false,
    sessions: [expect.objectContaining({
      sessionId: targetId,
      name: 'Target catalog title',
      projectName: 'Target Project',
    })],
  });

  // Byte-bounded pagination produces valid pages with nextCursor
  const bulkIds = [];
  for (let i = 0; i < 60; i += 1) {
    const id = `session_bulk_${String(i).padStart(3, '0')}`;
    bulkIds.push(id);
    addSession(id, `Bulk Session ${i}`, { workDir: `/very/long/path/${'segment/'.repeat(60)}${i}` });
  }
  try {
    await handleAgentOutput(agentId, agent, {
      type: 'session_collaboration_list', requestId: reqId, ownerId, sourceSessionId: sourceId,
    });
    const page1 = agent.ws.getLastMessage();
    expect(page1.ok).toBe(true);
    expect(page1.truncated).toBe(true);
    expect(page1.nextCursor).toBeGreaterThan(0);
    expect(Buffer.byteLength(JSON.stringify(page1), 'utf8')).toBeLessThanOrEqual(26 * 1024);
    await handleAgentOutput(agentId, agent, {
      type: 'session_collaboration_list', requestId: reqId, ownerId, sourceSessionId: sourceId, cursor: page1.nextCursor,
    });
    const page2 = agent.ws.getLastMessage();
    expect(page2.ok).toBe(true);
    expect(page2.sessions.length).toBeGreaterThan(0);
    expect(page2.sessions[0].sessionId).not.toBe(page1.sessions[0].sessionId);
  } finally {
    for (const id of bulkIds) yeaftSessionDb.deleteForAgent(ownerId, agentId, id);
  }

  await handleAgentOutput(agentId, agent, {
    type: 'session_collaboration_list', requestId: reqId, ownerId, sourceSessionId: sourceId, query: 'no-such-session',
  });
  expect(agent.ws.getLastMessage()).toMatchObject({ ok: true, sessions: [], truncated: false });

  await handleAgentOutput(agentId, agent, {
    type: 'session_collaboration_list', requestId: reqId, ownerId: otherOwnerId, sourceSessionId: sourceId,
  });
  expect(agent.ws.getLastMessage()).toMatchObject({ ok: false });
  expect(agent.ws.getLastMessage()).not.toHaveProperty('sessions');

  const before = agent.ws.getSentMessages().length;
  await send({ type: 'session_collaboration_list', requestId: reqId, sourceSessionId: sourceId });
  await send({ type: 'session_collaboration_listed', requestId: reqId, sourceSessionId: sourceId, ok: true, sessions: [] });
  expect(agent.ws.getSentMessages()).toHaveLength(before);
});


it('does not send a collaboration grant after the authorized Agent connection is replaced during encryption', async () => {
  agent.encryptOutbound = true;
  agent.sessionKey = new Uint8Array(32);
  const replacement = createMockAgent({ ownerId, capabilities, encryptOutbound: false });
  vi.spyOn(encryption, 'encrypt').mockImplementationOnce(async frame => {
    await Promise.resolve();
    agents.set(agentId, replacement);
    return frame;
  });
  await send();
  expectDenied();
  expect(replacement.ws.getSentMessages()).toEqual([]);
});

it('revalidates each peer admission with the current target Project and rejects a later archive', async () => {
  const frame = { type: 'session_collaboration_check', requestId: 'ff75e71b-9683-45d1-be7f-44f582e62683',
    ownerId, sourceSessionId: sourceId, sessionId: targetId };
  await handleAgentOutput(agentId, agent, frame);
  expect(agent.ws.getLastMessage()).toMatchObject({ type: 'session_collaboration_checked', ok: true,
    requestId: frame.requestId, sessionName: 'Target catalog title', sourceSessionName: 'Source catalog title',
    projectContext: { projectId: targetProject.id, projectInstruction: 'Target Project instructions' } });
  yeaftProjectDb.moveSession(ownerId, { agentId, sessionId: targetId });
  await handleAgentOutput(agentId, agent, frame);
  expect(agent.ws.getLastMessage()).toMatchObject({ ok: true, projectContext: { projectId: null } });
  yeaftSessionDb.setArchivedForAgent(ownerId, agentId, targetId, true);
  try {
    await handleAgentOutput(agentId, agent, frame);
    expect(agent.ws.getLastMessage()).toMatchObject({ ok: false });
    expect(agent.ws.getLastMessage()).not.toHaveProperty('projectContext');
  } finally { yeaftSessionDb.setArchivedForAgent(ownerId, agentId, targetId, false); }
});

it('rejects an owner mismatch on the Agent check and cannot forward private frames from a Browser', async () => {
  const frame = { type: 'session_collaboration_check', requestId: 'ff75e71b-9683-45d1-be7f-44f582e62683',
    ownerId: otherOwnerId, sourceSessionId: sourceId, sessionId: targetId };
  await handleAgentOutput(agentId, agent, frame);
  expect(agent.ws.getLastMessage()).toMatchObject({ ok: false });
  const before = agent.ws.getSentMessages().length;
  await send({ type: 'session_collaboration_authorized', _sessionCollaboration: { ownerId, sessionId: targetId, mode: 'delegate' } });
  await send({ type: 'session_collaboration_checked' });
  expect(agent.ws.getSentMessages()).toHaveLength(before);
});
