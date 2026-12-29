import { EventEmitter } from 'node:events';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  agents: new Map(), webClients: new Map(), previewFiles: new Map(),
  users: new Map(), workbenchSessions: new Map(), trackMessageBytesSent: () => {},
  directoryCache: new Map(), DIR_CACHE_TTL: 60_000, DIR_CACHE_MAX_SIZE: 100,
}));
vi.mock('../../server/context.js', async () => {
  const { PendingFileStore } = await import('../../server/pending-files.js');
  return Object.assign(state, { pendingFiles: new PendingFileStore() });
});
vi.mock('../../server/config.js', () => ({
  CONFIG: { skipAuth: false, jwtSecret: 'creation-relay-test-secret', jwtExpiresIn: '5m', jwtRenewThresholdMs: 120_000, maxFileSize: 50 * 1024 * 1024, browserRuntime: {}, fileCleanupInterval: 600_000 },
  getUserByUsername: username => state.users.get(username),
}));
vi.mock('../../server/auth.js', async () => ({ logout: (await import('../../server/auth/token.js')).logout }));
vi.mock('../../server/database.js', () => ({ userDb: {
  isActive: id => [...state.users.values()].some(user => user.id === id && user.deletion_state === 'active'),
  get: id => [...state.users.values()].find(user => user.id === id),
  getByUsername: username => state.users.get(username),
  getOrCreate: username => state.users.get(username),
  updateLogin: () => {},
}, scheduledTaskReceiptDb: { getByUser: () => [] } }));
vi.mock('../../server/yeaft-asset-store.js', () => ({ yeaftAssetStore: {} }));
vi.mock('../../server/db/user-db.js', () => ({ userDb: {
  get: id => [...state.users.values()].find(user => user.id === id),
} }));
vi.mock('../../server/db/yeaft-session-db.js', () => ({ yeaftSessionDb: {
  getForAgent: (userId, agentId, id) => state.workbenchSessions.get(JSON.stringify([userId, agentId, id])),
} }));

import { CONFIG } from '../../server/config.js';
import { activeSessions, revokedSessions, revokedTokens } from '../../server/auth/session-store.js';
import { issueSessionToken, logout, verifyToken } from '../../server/auth/token.js';
import { createCreationRelay, getClientRelayId } from '../../server/handlers/client-creation.js';
import { createCreationBridge } from '../../agent/yeaft/creations/index.js';
import { parseUploadFrame } from '../../agent/upload-frame.js';
import { handleClientWorkbench } from '../../server/handlers/client-workbench.js';
import { __testResetWorkbenchCorrelations, peekWorkbenchRequest } from '../../server/workbench-correlation.js';
import { resolveAgentAccessError } from '../../server/ws-utils.js';
import { workbenchRouteKey, workbenchWorkspaceGeneration } from '../../server/workbench-route.js';
import { handleAgentFileTerminal } from '../../server/handlers/agent-file-terminal.js';
import { handleAgentCreation } from '../../server/handlers/agent-creation.js';
import { validateCreationAttachments } from '../../server/creation-attachment-policy.js';
import { closeCreationMediaReads, CREATION_MEDIA_CHUNK_BYTES, readCreationMediaChunk } from '../../server/creation-media-relay.js';
import { registerAuthRoutes } from '../../server/routes/auth-routes.js';
import { registerUploadRoutes } from '../../server/routes/upload-routes.js';

const agentId = 'user-a:agent-a';
const owner = { username: 'alice', role: 'pro' };
const source = { agentId, creationId: 'creation-a', mediaKind: 'asset', mediaId: 'media-a' };
const url = `/api/yeaft/creations/${agentId}/creation-a/media/asset/media-a`;
const msg = (extra = {}) => ({ type: 'creation_request', requestId: 'browser-1', agentId, op: 'get_creation', ...extra });
const socket = () => Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), close: vi.fn() });
const browser = userId => ({ authenticated: true, userId, username: userId === 'user-a' ? 'alice' : 'bob', role: 'pro', encryptOutbound: false, ws: socket() });
const app = express();
registerAuthRoutes(app, { requireAuth: (_req, res) => res.sendStatus(500), checkRateLimit: () => true });
registerUploadRoutes(app, {
  requireAuth: (_req, res) => res.sendStatus(500),
  requireSessionAuth: (req, res, next) => {
    const username = req.get('test-user');
    if (!username) return res.sendStatus(401);
    req.user = { username, role: 'pro' };
    next();
  },
});

let relay, agent, client, peer, other;
beforeEach(() => {
  state.agents.clear();
  state.webClients.clear();
  state.pendingFiles.clear();
  state.users.clear();
  state.previewFiles.clear();
  state.directoryCache.clear();
  state.workbenchSessions.clear();
  state.users.set('alice', { id: 'user-a', deletion_state: 'active' });
  state.users.set('bob', { id: 'user-b', deletion_state: 'active' });
  agent = { ownerId: 'user-a', conversations: new Map(), capabilities: ['creations', 'creation_workbench_files'], encryptOutbound: false, ws: socket() };
  state.agents.set(agentId, agent);
  client = browser('user-a');
  peer = browser('user-a');
  other = browser('user-b');
  state.webClients.set('client', client).set('peer', peer).set('other', other);
  relay = createCreationRelay();
});
afterEach(() => {
  relay.close();
  __testResetWorkbenchCorrelations();
  closeCreationMediaReads(agentId, agent);
  activeSessions.clear();
  revokedTokens.clear();
  revokedSessions.clear();
  delete CONFIG.maxPendingUploadBytesPerUser;
  delete CONFIG.maxPendingUploadBytes;
  vi.useRealTimers();
  vi.restoreAllMocks();
});
const frame = connection => JSON.parse(connection.ws.send.mock.lastCall[0]);

function serveMedia(bytes, mimeType = 'audio/mpeg', filename = 'media.mp3', version) {
  agent.ws.send.mockImplementation(wire => {
    const pull = JSON.parse(wire);
    const end = Math.min(bytes.length - 1, pull.end);
    void handleAgentCreation(agentId, agent, {
      ...pull, type: 'creation_media_chunk', mimeType, filename, totalSize: bytes.length, end, version,
      data: bytes.subarray(pull.start, end + 1).toString('base64'),
    });
  });
}
const binaryParser = (res, callback) => {
  const chunks = [];
  res.on('data', chunk => chunks.push(chunk));
  res.on('error', callback);
  res.on('end', () => callback(null, Buffer.concat(chunks)));
};
const get = (path = url, username = 'alice') => request(app).get(path).set('test-user', username).buffer(true).parse(binaryParser);

describe('Creation Workbench relay and previews', () => {
  const route = { runtimeProvider: 'yeaft', agentId, sessionId: 'session-a' };
  const workDir = '/workspace/session';
  const routeKey = workbenchRouteKey(route);
  const workspaceGeneration = workbenchWorkspaceGeneration(routeKey, workDir);
  const filePath = '/workspace/creation/cover.png';
  const bytes = Buffer.from('art');
  const send = extra => handleClientWorkbench('client', client, {
    agentId, workbenchRoute: route, requestId: 'browser-1', creationId: ' creation-a ',
    _requestUserId: 'spoofed', _requestClientId: 'other', _workbenchRequestId: 'spoofed', ...extra,
  }, id => !resolveAgentAccessError(id, client.userId, client.role));

  beforeEach(() => {
    client.workbenchRouteProtocol = 1;
    state.users.get('alice').role = 'pro';
    state.workbenchSessions.set(JSON.stringify(['user-a', agentId, route.sessionId]), { id: route.sessionId, workDir });
    agent.capabilities.push('workbench_session_routes', 'workbench_request_correlation', 'workbench_video_stream', 'response_image_preview');
  });

  it('authorizes each direct slice against the current Session and binds identity to the socket', async () => {
    const request = { type: 'direct_file', action: 'get', filePath: workDir + '/a', workDir: '/other',
      workbenchRouteKey: routeKey, workbenchWorkspaceGeneration: workspaceGeneration, creationId: undefined };
    await send(request);
    expect(agent.ws.send).not.toHaveBeenCalled();
    agent.capabilities.push('workbench_direct_v1');
    await send({ ...request, action: 'offer', workbenchWorkspaceGeneration: 'old' });
    expect(frame(client)).toMatchObject({ type: 'file_op_result', requestId: 'browser-1', success: false });
    expect(client.ws.send).toHaveBeenCalledTimes(2);
    await send({ ...request, creationId: 'creation-a' });
    expect(agent.ws.send).not.toHaveBeenCalled();
    await send(request);
    expect(frame(agent)).toMatchObject({ type: 'direct_file', action: 'get', workDir,
      _requestClientId: 'client', _requestUserId: 'user-a', _workbenchRequestId: expect.not.stringMatching(/^spoofed$/) });
    state.workbenchSessions.clear();
    await send(request);
    expect(agent.ws.send).toHaveBeenCalledTimes(1);
  });

  it('binds Files upload acks to the authenticated user and original browser, never Creation', async () => {
    const request = { type: 'upload_to_dir', dirPath: workDir, workbenchWorkspaceGeneration: workspaceGeneration, workbenchRouteKey: routeKey, uploadChunk: { id: 'test', data: Buffer.from([255, 0, 42]) } };
    await send({ ...request, creationId: undefined });
    expect(agent.ws.send).not.toHaveBeenCalled();
    agent.capabilities.push('workbench_upload_chunks');
    await send(request);
    await send({ ...request, creationId: undefined, workbenchWorkspaceGeneration: 'old' });
    expect(agent.ws.send).not.toHaveBeenCalled();
    await send({ ...request, creationId: undefined });
    const outbound = parseUploadFrame(agent.ws.send.mock.calls.at(-1)[0]);
    expect(outbound).toMatchObject({ _requestUserId: 'user-a', workbenchRouteKey: routeKey, uploadChunk: request.uploadChunk });
    await handleAgentFileTerminal(agentId, agent, {
      type: 'file_op_result', operation: 'upload', success: true, written: 123, complete: false,
      _workbenchRequestId: outbound._workbenchRequestId, conversationId: outbound.conversationId,
    });
    expect(frame(client)).toMatchObject({ requestId: 'browser-1', written: 123, complete: false });
    expect(other.ws.send).not.toHaveBeenCalled();
  });

  it('limits concurrent legacy uploads before encryption and releases on socket completion', async () => {
    delete client.workbenchRouteProtocol;
    agent.capabilities = [];
    agent.encryptOutbound = true;
    agent.sessionKey = new Uint8Array(32);
    const request = { type: 'upload_to_dir', workbenchRoute: undefined, creationId: undefined,
      dirPath: workDir, files: [{ name: 'file', data: 'A'.repeat(4194304) }] };
    await Promise.all([send(request), send(request), send(request)]);
    expect(agent.ws.send).toHaveBeenCalledTimes(2);
    expect(frame(client).error).toContain('queue full');
    agent.ws.send.mock.calls[0][1]();
    await send(request);
    expect(agent.ws.send).toHaveBeenCalledTimes(3);
    for (const [, done] of agent.ws.send.mock.calls) done();
  });

  it('strips cancel extras and rejects legacy writes behind a blocked socket', async () => {
    agent.capabilities.push('workbench_upload_chunks');
    const common = { type: 'upload_to_dir', dirPath: workDir, creationId: undefined,
      workbenchWorkspaceGeneration: workspaceGeneration, workbenchRouteKey: routeKey };
    await send({ ...common, extra: 'extra', uploadChunk: { id: 'key', cancel: true, data: 'unused' } });
    expect(frame(agent).uploadChunk).toEqual({ id: 'key', cancel: true });
    expect(frame(agent).extra).toBeUndefined();
    agent.ws.bufferedAmount = 48 * 1024 * 1024;
    await send({ ...common, files: [{ name: 'file', data: 'YQ==' }] });
    expect(agent.ws.send).toHaveBeenCalledTimes(1);
    expect(frame(client).error).toContain('queue full');
  });

  it('bounds unacknowledged binary writes and releases capacity on ack', async () => {
    agent.capabilities.push('workbench_upload_chunks');
    const request = { type: 'upload_to_dir', dirPath: workDir, creationId: undefined,
      workbenchWorkspaceGeneration: workspaceGeneration, workbenchRouteKey: routeKey,
      uploadChunk: { id: 'test', data: Buffer.alloc(4194304) } };
    await send(request);
    await send(request);
    await send(request);
    expect(agent.ws.send).toHaveBeenCalledTimes(2);
    expect(frame(client).error).toContain('queue full');
    const sent = parseUploadFrame(agent.ws.send.mock.calls[0][0]);
    await handleAgentFileTerminal(agentId, agent, { type: 'file_op_result', success: true,
      _workbenchRequestId: sent._workbenchRequestId, conversationId: sent.conversationId });
    await send(request);
    expect(agent.ws.send).toHaveBeenCalledTimes(3);
  });

  it.each(['list_directory', 'read_file', 'write_file', 'upload_to_dir'])('stamps the authenticated owner on correlated %s', async type => {
    expect(await send({ type, filePath, dirPath: '.' })).toBe(true);
    const outbound = frame(agent);
    expect(outbound).toMatchObject({ type, creationId: 'creation-a', _requestUserId: 'user-a' });
    expect(outbound._requestClientId).toBeUndefined();
    expect(outbound._workbenchRequestId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('rejects a route-less Creation file read without forwarding or minting a preview', async () => {
    delete client.workbenchRouteProtocol;
    agent.capabilities = ['creations', 'creation_workbench_files'];
    await send({ type: 'read_file', filePath, workbenchRoute: undefined });
    expect(agent.ws.send).not.toHaveBeenCalled();
    const responses = client.ws.send.mock.calls.map(([wire]) => JSON.parse(wire));
    expect(responses).toContainEqual(expect.objectContaining({
      type: 'file_content', requestId: 'browser-1', error: 'Invalid Workbench Session route',
    }));
    expect(responses.every(response => !response.previewToken && !response.previewUrl)).toBe(true);
    expect(state.previewFiles.size).toBe(0);
  });

  async function mintImage() {
    await send({ type: 'read_file', filePath, responseImagePreview: true });
    const { _workbenchRequestId, conversationId } = frame(agent);
    const pending = peekWorkbenchRequest({ agentId, requestId: _workbenchRequestId, responseType: 'file_content' });
    expect(pending).toMatchObject({ userId: 'user-a', creationId: 'creation-a', routeKey, workspaceGeneration });
    // The response does not have to echo any user or Creation fields.
    await handleAgentFileTerminal(agentId, agent, {
      type: 'file_content', _workbenchRequestId, conversationId, filePath,
      binary: true, mimeType: 'image/png', content: bytes.toString('base64'),
    });
    const { fileId, previewToken, previewUrl } = frame(client);
    expect(previewToken).toMatch(/^wb1\./);
    return { fileId, previewToken, previewUrl, pending };
  }

  it('revalidates minted image previews even on a cache hit, and evicts stale bytes on denial', async () => {
    const { fileId, previewToken, previewUrl } = await mintImage();
    expect(state.previewFiles.get(fileId)).toMatchObject({ token: previewToken, buffer: bytes });
    let revoked = false;
    agent.ws.send.mockImplementation(wire => {
      const pull = JSON.parse(wire);
      expect(pull).toMatchObject({ type: 'read_file', creationId: 'creation-a', _requestUserId: 'user-a',
        filePath, download: true, responseImagePreview: true, workDir, workbenchRoute: route,
        workbenchWorkspaceGeneration: workspaceGeneration });
      void handleAgentFileTerminal(agentId, agent, {
        ...pull, type: 'file_content', binary: !revoked, mimeType: 'image/png',
        ...(revoked ? { error: 'Creation workspace is unavailable.', errorCode: 'FILE_OUTSIDE_WORKSPACE' }
          : { content: bytes.toString('base64') }),
      });
    });
    // Simulate unlinking after minting, before any cached bytes can be served.
    revoked = true;
    await request(app).get(previewUrl).expect(502, 'Creation workspace is unavailable.');
    expect(state.previewFiles.has(fileId)).toBe(false);
    // The same capability can refill after the Agent recognizes the link again.
    revoked = false;
    const response = await get(previewUrl).expect(200);
    expect(response.body).toEqual(bytes);
    expect(agent.ws.send).toHaveBeenCalledTimes(3);
  });

  const videoMetadata = { filePath: '/workspace/creation/clip.mp4', size: 8, mtimeMs: 1234, mimeType: 'video/mp4' };

  async function mintVideo(metadata = videoMetadata) {
    await send({ type: 'video_metadata', filePath: metadata.filePath });
    const probe = frame(agent);
    expect(probe).toMatchObject({ type: 'video_metadata', creationId: 'creation-a', _requestUserId: 'user-a' });
    await handleAgentFileTerminal(agentId, agent, {
      type: 'video_metadata', _workbenchRequestId: probe._workbenchRequestId, conversationId: probe.conversationId, ...metadata,
    });
    const capability = frame(client);
    expect(capability.previewToken).toMatch(/^wbv1\./);
    return capability;
  }

  it.each([
    ['HEAD with an unsatisfiable range', 'head', 8, 'bytes=9999-', 'FILE_OUTSIDE_WORKSPACE', 403],
    ['GET with a range on a zero-byte video', 'get', 0, 'bytes=0-0', 'ENOENT', 404],
  ])('rejects a revoked Creation video capability on %s without disclosing its size', async (_label, method, size, range, errorCode, status) => {
    const { previewUrl } = await mintVideo({ ...videoMetadata, size });
    agent.ws.send.mockImplementation(wire => {
      const pull = JSON.parse(wire);
      expect(pull).toMatchObject({
        type: 'video_metadata', creationId: 'creation-a', _requestUserId: 'user-a',
        filePath: videoMetadata.filePath, workDir, workbenchRoute: route, workbenchWorkspaceGeneration: workspaceGeneration,
      });
      void handleAgentFileTerminal(agentId, agent, {
        ...pull, error: 'Creation workspace is unavailable.', errorCode,
      });
    });

    const denied = await request(app)[method](previewUrl).set('Range', range).expect(status);
    expect(denied.headers['content-range']).toBeUndefined();
    expect(agent.ws.send).toHaveBeenCalledTimes(2);
  });

});

describe('Creation WebSocket relay', () => {
  it('keeps writing tasks and generation scoped to upgraded Agents and workbench users', async () => {
    agent.capabilities.push('creation_doc_versions');
    const payload = { creationId: 'book', filePath: 'chapter.md', expectedBindingRevision: 'current' };
    await relay.request(client, msg({ op: 'get_writing_state', payload }));
    expect(frame(client)).toMatchObject({ errorCode: 'unsupported_capability' });
    agent.capabilities.push('creation_inline_writing');
    const basic = { ...browser('user-a'), role: 'free' };
    for (const op of ['get_writing_state', 'set_writing_state', 'inline_edit']) {
      await relay.request(basic, msg({ op, payload: op === 'inline_edit' ? { writing: { mode: 'insert' } } : payload }));
      expect(frame(basic)).toMatchObject({ errorCode: 'forbidden' });
    }
    await relay.request(client, msg({ op: 'set_writing_state', payload: { ...payload, rootDir: '/other' } }));
    expect(frame(client)).toMatchObject({ errorCode: 'invalid_request' });
    expect(agent.ws.send).not.toHaveBeenCalled();
    await relay.request(client, msg({ op: 'get_writing_state', payload }));
    expect(frame(agent)).toMatchObject({ op: 'get_writing_state', ownerId: 'user-a', payload });
  });

  it('relays chapter comment reviews only to capable Agents with an authorized model Session', async () => {
    agent.capabilities.push('creation_inline_writing');
    const payload = { creationId: 'book', filePath: 'chapter.md', modelSessionId: 'session_author', selectedText: 'Chapter',
      writing: { mode: 'commentReview', expectedBindingRevision: 'current', comments: [{ id: 'C1', start: 0, end: 7, instruction: 'Revise' }] } };
    const req = msg({ op: 'inline_edit', payload });
    await relay.request(client, req);
    expect(frame(client)).toMatchObject({ errorCode: 'unsupported_capability' });
    agent.capabilities.push('creation_comment_review');
    const basic = { ...browser('user-a'), role: 'free' };
    await relay.request(basic, req);
    expect(frame(basic)).toMatchObject({ errorCode: 'forbidden' });
    state.workbenchSessions.set(JSON.stringify(['user-b', agentId, payload.modelSessionId]), {});
    await relay.request(client, req);
    expect(frame(client)).toMatchObject({ errorCode: 'forbidden' });
    await relay.request(client, { ...req, payload: { ...payload, selectedText: 'x'.repeat(5 * 1024 * 1024) } });
    expect(frame(client)).toMatchObject({ errorCode: 'limit_exceeded' });
    expect(agent.ws.send).not.toHaveBeenCalled();
    state.workbenchSessions.set(JSON.stringify(['user-a', agentId, payload.modelSessionId]), {});
    await relay.request(client, req);
    expect(frame(agent)).toMatchObject({ op: 'inline_edit', ownerId: 'user-a', modelSessionId: payload.modelSessionId,
      targetClientId: getClientRelayId(client), payload: { selectedText: payload.selectedText, writing: payload.writing } });
    expect(frame(agent).payload).not.toHaveProperty('modelSessionId');
  });

  it.each(['request', 'response', 'event'])('closes a revoked session and blocks Creation %s delivery', async kind => {
    client.authToken = issueSessionToken('alice');
    if (kind === 'response') await relay.request(client, msg());
    logout(client.authToken);
    if (kind === 'request') {
      await relay.request(client, msg());
      expect(agent.ws.send).not.toHaveBeenCalled();
    } else if (kind === 'response') {
      await relay.response(agentId, agent, { type: 'creation_response', requestId: frame(agent).requestId, ok: true });
    } else {
      await handleAgentCreation(agentId, agent, { type: 'creation_event', ownerId: 'user-a', event: { type: 'creation_updated' } });
      expect(frame(peer).type).toBe('creation_event');
    }
    expect(client.ws.close).toHaveBeenCalledWith(1008, 'Session no longer valid');
    expect(client.ws.send).not.toHaveBeenCalled();
  });

  it('authorizes the owner, replaces the correlation ID and does not trust browser identity', async () => {
    await relay.request(client, msg({ ownerId: 'spoofed', targetClientId: getClientRelayId(peer), payload: { creationId: 'creation-a' } }));
    expect(frame(agent)).toEqual({ type: 'creation_request', requestId: expect.stringMatching(/^[0-9a-f-]{36}$/), op: 'get_creation', ownerId: 'user-a', targetClientId: getClientRelayId(client), payload: { creationId: 'creation-a' } });
    expect(frame(agent).requestId).not.toBe('browser-1');
  });

  it('ignores wrong Agent IDs and socket objects, then delivers only once to the requesting browser', async () => {
    await relay.request(client, msg());
    const response = { type: 'creation_response', requestId: frame(agent).requestId, ok: true, data: { title: 'Private' }, agentId: 'spoofed', op: 'spoofed' };
    await relay.response('wrong-agent', agent, response);
    await relay.response(agentId, { ...agent }, response);
    expect(client.ws.send).not.toHaveBeenCalled();
    await relay.response(agentId, agent, response);
    await relay.response(agentId, agent, response);
    expect(client.ws.send).toHaveBeenCalledTimes(1);
    expect(frame(client)).toEqual({ type: 'creation_response', agentId, requestId: 'browser-1', op: 'get_creation', ok: true, data: response.data });
    expect(peer.ws.send).not.toHaveBeenCalled();
    expect(other.ws.send).not.toHaveBeenCalled();
  });

  it.each(['request', 'response', 'idle'])('cancels AI jobs when logout is detected on %s', async via => {
    vi.useFakeTimers();
    const token = issueSessionToken('alice');
    Object.assign(client, { authToken: token, authExpiresAt: verifyToken(token).exp * 1000 });
    await relay.request(client, msg({ op: 'inline_edit' }));
    const startFrame = frame(agent);
    logout(token);
    if (via === 'request') await relay.request(client, msg());
    if (via === 'response') await relay.response(agentId, agent, { type: 'creation_response', requestId: startFrame.requestId, ok: true });
    if (via === 'idle') await vi.advanceTimersByTimeAsync(1000);
    expect(frame(agent, 1)).toMatchObject({ op: 'cancel_client_ai_jobs', targetClientId: startFrame.targetClientId });
    expect(client.ws.send).not.toHaveBeenCalled();
  });

  it('delivers targeted events to one socket only, including in skip-auth mode, without leaking routing metadata', async () => {
    const event = { type: 'inline_edit_delta', delta: 'private' };
    const envelope = { type: 'creation_event', ownerId: 'user-a', targetClientId: getClientRelayId(client), event };
    await handleAgentCreation(agentId, agent, { ...envelope, ownerId: 'mismatched' });
    expect(client.ws.send).not.toHaveBeenCalled();
    await handleAgentCreation(agentId, agent, envelope);
    expect(frame(client)).toEqual({ type: 'creation_event', agentId, event });
    const prior = CONFIG.skipAuth;
    try {
      CONFIG.skipAuth = true;
      await handleAgentCreation(agentId, agent, envelope);
    } finally { CONFIG.skipAuth = prior; }
    expect(client.ws.send).toHaveBeenCalledTimes(2);
    expect(peer.ws.send).not.toHaveBeenCalled();
    expect(other.ws.send).not.toHaveBeenCalled();
  });

});

describe('Creation upload attachment policy', () => {
  const ref = { fileId: 'upload-id' };
  const payload = { attachments: [ref] };
  let entry;
  beforeEach(() => {
    entry = { userId: 'user-a', name: 'notes.md', mimeType: 'text/markdown', uploadedAt: Date.now(), buffer: Buffer.from('notes') };
    state.pendingFiles.set(ref.fileId, entry);
  });

  it('requires upload ownership and checks the original TTL, including the exact expiry boundary', () => {
    expect(validateCreationAttachments(other, payload)).toMatchObject({ ok: false, errorCode: 'forbidden' });
    expect(validateCreationAttachments(other, payload, { skipAuth: true }).ok).toBe(true);
    expect(validateCreationAttachments(client, payload, { now: () => entry.uploadedAt + 600_000 })).toMatchObject({ ok: false, errorCode: 'attachment_expired' });
    expect(validateCreationAttachments(client, payload, { now: () => entry.uploadedAt - 1 })).toMatchObject({ ok: false, errorCode: 'attachment_expired' });
  });

});

describe('Creation media HTTP streaming', () => {
  const bytes = Buffer.from('0123456789');
  it('streams a full body in bounded chunks with authenticated, no-transform headers', async () => {
    const big = Buffer.alloc(CREATION_MEDIA_CHUNK_BYTES + 7, 'a');
    big.write('ID3');
    serveMedia(big);
    const response = await get().expect(200).expect('Content-Length', String(big.length))
      .expect('Accept-Ranges', 'bytes').expect('X-Content-Type-Options', 'nosniff')
      .expect('Cache-Control', 'private, no-store, no-transform').expect('Content-Disposition', /^inline;/);
    expect(response.body.equals(big)).toBe(true);
    expect(agent.ws.send.mock.calls.map(([wire]) => { const { start, end } = JSON.parse(wire); return [start, end]; }))
      .toEqual([[0, CREATION_MEDIA_CHUNK_BYTES - 1], [CREATION_MEDIA_CHUNK_BYTES, big.length - 1]]);
  });

  it('requires a session, denies other users and hides missing media', async () => {
    await request(app).get(url).expect(401);
    await request(app).head(url).expect(401);
    await get(url, 'bob').expect(403);
    await get(url.replace('media-a', '%2e%2e%2fother')).expect(404);
    expect(agent.ws.send).not.toHaveBeenCalled();
    agent.ws.send.mockImplementation(wire => {
      const { requestId } = JSON.parse(wire);
      void handleAgentCreation(agentId, agent, { type: 'creation_media_chunk', requestId, errorCode: 'NOT_FOUND' });
    });
    await get().expect(404);
  });

  it('sandboxes inline SVG assets only, forces downloads and never serves active HTML inline', async () => {
    serveMedia(Buffer.from('<svg/>'), 'image/svg+xml', '../pictué.svg');
    await get().expect(200).expect('Content-Type', 'image/svg+xml')
      .expect('Content-Disposition', "inline; filename*=UTF-8''pictu%C3%A9.svg")
      .expect('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
    for (const path of [url.replace('/asset/', '/source/'), `${url}?download=1`]) {
      const response = await get(path).expect(200).expect('Content-Disposition', /^attachment;/);
      expect(response.headers['content-security-policy']).toBeUndefined();
    }
    serveMedia(Buffer.from('<h1>active</h1>'), 'text/html');
    await get().expect(200).expect('Content-Disposition', /^attachment;/).expect('Content-Type', 'application/octet-stream');
  });
});

describe('Creation media chunk correlation and limits', () => {
  const read = signal => readCreationMediaChunk(owner, { ...source, start: 0, end: 9 }, signal);
  const reply = data => ({ ...frame(agent), type: 'creation_media_chunk', start: 0, end: 0, totalSize: 1, filename: 'a', mimeType: 'image/png', data });

  it('ignores spoofed socket and agent ID, and validates canonical base64', async () => {
    const pending = read();
    expect(frame(agent)).toMatchObject({ type: 'creation_media_read', ownerId: 'user-a' });
    const response = reply('YQ==');
    await handleAgentCreation(agentId, { ...agent }, response);
    await handleAgentCreation('other-id', agent, response);
    await handleAgentCreation(agentId, agent, { ...response, data: 'YR==' });
    await expect(pending).rejects.toMatchObject({ status: 502 });
  });

});


describe('Staged upload intake quota', () => {
  const upload = (user, ...sizes) => {
    const req = request(app).post('/api/upload').set('test-user', user);
    for (const size of sizes) req.attach('files', Buffer.alloc(size), 'data.bin');
    return req;
  };

  beforeEach(() => {
    CONFIG.maxPendingUploadBytesPerUser = 64;
    CONFIG.maxPendingUploadBytes = 100;
  });

  it('enforces per-user and global quotas, then releases on consumption and expiry', async () => {
    const { body } = await upload('alice', 64).expect(200);
    await upload('alice', 1).expect(413);
    await upload('bob', 37).expect(413);
    await upload('bob', 36).expect(200);
    expect(state.pendingFiles.size).toBe(2);
    state.pendingFiles.delete(body.files[0].fileId);
    await upload('alice', 64).expect(200);
    state.pendingFiles.prune(Date.now() + CONFIG.fileCleanupInterval, CONFIG.fileCleanupInterval);
    expect(state.pendingFiles.size).toBe(0);
    await upload('bob', 64).expect(200);
  });

  it('enforces capability, role, field whitelist, and targeted delta privacy for document version ops', async () => {
    // Agent without creation_doc_versions capability is rejected with unsupported_capability
    await relay.request(client, msg({
      op: 'list_doc_versions',
      payload: { creationId: 'c1', expectedBindingRevision: 'rev-1', filePath: 'ch1.md' },
    }));
    expect(frame(client)).toMatchObject({ ok: false, errorCode: 'unsupported_capability' });

    agent.capabilities = ['creations', 'creation_workbench_files', 'creation_doc_versions'];

    // Non-pro/admin user is rejected for version operations
    const basicClient = { ...browser('user-a'), role: 'free' };
    await relay.request(basicClient, msg({
      op: 'list_doc_versions',
      payload: { creationId: 'c1', expectedBindingRevision: 'rev-1', filePath: 'ch1.md' },
    }));
    expect(frame(basicClient)).toMatchObject({ ok: false, errorCode: 'forbidden' });

    // Unexpected field (e.g. spoofed rootDir or ownerId) is rejected by strict key whitelist
    await relay.request(client, msg({
      op: 'create_doc_version',
      payload: { creationId: 'c1', expectedBindingRevision: 'rev-1', filePath: 'ch1.md', content: 'hi', rootDir: '/etc' },
    }));
    expect(frame(client)).toMatchObject({ ok: false, errorCode: 'invalid_request' });

    // Valid generate_doc_versions forwards and tracks client for disconnect cancellation
    await relay.request(client, msg({
      op: 'generate_doc_versions',
      payload: { creationId: 'c1', expectedBindingRevision: 'rev-1', filePath: 'ch1.md', models: [{ modelRef: 'p/m1' }] },
    }));
    const forwarded = JSON.parse(agent.ws.send.mock.lastCall[0]);
    expect(forwarded).toMatchObject({ type: 'creation_request', op: 'generate_doc_versions', ownerId: 'user-a' });
    const targetClientId = forwarded.targetClientId;

    // Private doc_version_delta routes ONLY to the initiating browser tab, never to peer or other owner
    client.ws.send.mockClear();
    peer.ws.send.mockClear();
    other.ws.send.mockClear();
    await handleAgentCreation(agentId, agent, {
      type: 'creation_event',
      ownerId: 'user-a',
      targetClientId,
      event: { type: 'doc_version_delta', creationId: 'c1', bindingRevision: 'rev-1', filePath: 'ch1.md', versionId: 'v1', seq: 1, delta: 'abc' },
    });
    expect(client.ws.send).toHaveBeenCalledTimes(1);
    expect(peer.ws.send).not.toHaveBeenCalled();
    expect(other.ws.send).not.toHaveBeenCalled();

    // Missing targetClientId on private doc_version_delta is dropped
    client.ws.send.mockClear();
    await handleAgentCreation(agentId, agent, {
      type: 'creation_event',
      ownerId: 'user-a',
      event: { type: 'doc_version_delta', creationId: 'c1', bindingRevision: 'rev-1', filePath: 'ch1.md', versionId: 'v1', seq: 2, delta: 'def' },
    });
    expect(client.ws.send).not.toHaveBeenCalled();

    // Owner-scoped doc_versions_changed reaches same-owner tabs, never other owners
    await handleAgentCreation(agentId, agent, {
      type: 'creation_event',
      ownerId: 'user-a',
      event: { type: 'doc_versions_changed', creationId: 'c1', bindingRevision: 'rev-1', filePath: 'ch1.md', action: 'settled' },
    });
    expect(client.ws.send).toHaveBeenCalledTimes(1);
    expect(peer.ws.send).toHaveBeenCalledTimes(1);
    expect(other.ws.send).not.toHaveBeenCalled();
  });

  it('revokes document-version access, responses, events, and active jobs immediately on authoritative role downgrade', async () => {
    vi.useFakeTimers();
    try {
      agent.capabilities = ['creations', 'creation_workbench_files', 'creation_doc_versions'];
      // Global ownerless Agent accessible only to admin.
      const adminAgentId = 'global-agent';
      const adminAgent = { id: adminAgentId, ownerId: null, conversations: new Map(), encryptOutbound: false, capabilities: ['creations', 'creation_workbench_files', 'creation_doc_versions'], ws: socket() };
      state.agents.set(adminAgentId, adminAgent);
      const adminUser = { id: 'admin-1', username: 'admin-user', role: 'admin', deletion_state: 'active' };
      state.users.set('admin-user', adminUser);
      const adminClient = { authenticated: true, userId: 'admin-1', username: 'admin-user', role: 'admin', encryptOutbound: false, ws: socket() };
      state.webClients.set('admin-tab', adminClient);

      // Start a version generation job on the ownerless Agent, then send a non-version inline_edit
      // to verify that `requiresWorkbenchRole` is preserved across subsequent AI ops.
      await relay.request(adminClient, msg({
        agentId: adminAgentId,
        requestId: 'gen-req-1',
        op: 'generate_doc_versions',
        payload: { creationId: 'c1', expectedBindingRevision: 'rev-1', filePath: 'ch1.md', models: [{ modelRef: 'p/m1' }] },
      }));
      const genForwarded = JSON.parse(adminAgent.ws.send.mock.lastCall[0]);
      const targetClientId = genForwarded.targetClientId;
      await relay.request(adminClient, msg({
        agentId: adminAgentId,
        requestId: 'edit-req-2',
        op: 'inline_edit',
        payload: { creationId: 'c1', filePath: 'ch1.md', selectedText: 'hello' },
      }));

      // Demote admin to 'user' in authoritative DB while socket stays connected with cached role='admin'.
      adminUser.role = 'user';

      // 1. Existing socket can no longer dispatch doc_version or ownerless-Agent requests.
      adminClient.ws.send.mockClear();
      await relay.request(adminClient, msg({
        agentId: adminAgentId,
        requestId: 'after-demote',
        op: 'list_doc_versions',
        payload: { creationId: 'c1', expectedBindingRevision: 'rev-1', filePath: 'ch1.md' },
      }));
      expect(frame(adminClient)).toMatchObject({ ok: false, errorCode: 'forbidden' });

      // 2. Late response for the pre-demotion request is dropped.
      adminClient.ws.send.mockClear();
      await relay.response(adminAgentId, adminAgent, { type: 'creation_response', requestId: genForwarded.requestId, ok: true, data: { versions: [] } });
      expect(adminClient.ws.send).not.toHaveBeenCalled();

      // 3. Targeted doc_version_delta & owner-scoped doc_versions_changed are dropped for demoted user.
      adminClient.ws.send.mockClear();
      await handleAgentCreation(adminAgentId, adminAgent, {
        type: 'creation_event',
        ownerId: 'admin-1',
        targetClientId,
        event: { type: 'doc_version_delta', creationId: 'c1', bindingRevision: 'rev-1', filePath: 'ch1.md', versionId: 'v1', seq: 1, delta: 'secret' },
      });
      expect(adminClient.ws.send).not.toHaveBeenCalled();

      // 4. Periodic check cancels running jobs on the Agent when role is downgraded even on an owned Agent.
      const proUser = { id: 'user-pro', username: 'pro-user', role: 'pro', deletion_state: 'active' };
      state.users.set('pro-user', proUser);
      const ownedAgentId = 'user-pro:owned-agent';
      const ownedAgent = { id: ownedAgentId, ownerId: 'user-pro', conversations: new Map(), encryptOutbound: false, capabilities: ['creations', 'creation_workbench_files', 'creation_doc_versions'], ws: socket() };
      state.agents.set(ownedAgentId, ownedAgent);
      const proClient = { authenticated: true, userId: 'user-pro', username: 'pro-user', role: 'pro', encryptOutbound: false, ws: socket() };
      state.webClients.set('pro-tab', proClient);
      await relay.request(proClient, msg({
        agentId: ownedAgentId, requestId: 'pro-gen', op: 'generate_doc_versions',
        payload: { creationId: 'c1', expectedBindingRevision: 'rev-1', filePath: 'ch1.md', models: [{ modelRef: 'p/m1' }] },
      }));
      // Subsequent non-version AI op must NOT clear requiresWorkbenchRole.
      await relay.request(proClient, msg({
        agentId: ownedAgentId, requestId: 'pro-edit', op: 'inline_edit',
        payload: { creationId: 'c1', filePath: 'ch1.md', selectedText: 'hi' },
      }));
      ownedAgent.ws.send.mockClear();
      proUser.role = 'user';
      await vi.advanceTimersByTimeAsync(1100);
      const cancelCalls = ownedAgent.ws.send.mock.calls.map(([raw]) => JSON.parse(raw)).filter(f => f.op === 'cancel_client_ai_jobs');
      expect(cancelCalls.length).toBeGreaterThanOrEqual(1);
      // And doc_versions_changed is not delivered to the demoted user even on their own Agent.
      proClient.ws.send.mockClear();
      await handleAgentCreation(ownedAgentId, ownedAgent, {
        type: 'creation_event',
        ownerId: 'user-pro',
        event: { type: 'doc_versions_changed', creationId: 'c1', bindingRevision: 'rev-1', filePath: 'ch1.md', action: 'settled' },
      });
      expect(proClient.ws.send).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('rechecks the linked Creation inside the serialized Session operation, after a queued relink', async () => {
    const context = { CONFIG: { yeaftDir: '/fixture', serverUrl: 'wss://relay.example' }, agentId, ws: agent.ws };
    const original = { id: 'book-original', workspaceBindingRevision: 'rev-original' };
    const replacement = { id: 'book-new', workspaceBindingRevision: 'rev-new' };
    let linked = original;
    const run = vi.fn(({ op }) => {
      if (op === 'update_creation') linked = replacement;
      return { versions: [] };
    });
    const bridge = createCreationBridge({ context, send: vi.fn(), createService: () => ({
      store: { findBySessionId: () => ({ creation: linked }) }, request: run, close: vi.fn(),
    }) });
    context.creationBridge = bridge;
    const session = { sessionId: 'session_writer', workDir: '/novel', targetClientId: 'tab', grantId: 'grant', authorizationSocket: agent.ws };
    const forLink = creation => ({ ...session, creationId: creation.id, bindingRevision: creation.workspaceBindingRevision });
    const payload = { creationId: original.id, expectedBindingRevision: original.workspaceBindingRevision, filePath: 'chapter.md' };
    try {
      await bridge.runForSession('user-a', forLink(original), 'list_doc_versions', payload);
      expect(await bridge.resolveCreationForSession('user-a', session)).toEqual(original);
      const relink = bridge.request({ type: 'creation_request', requestId: 'relink', ownerId: 'user-a', op: 'update_creation' });
      const stale = bridge.runForSession('user-a', forLink(original), 'list_doc_versions', payload);
      await expect(stale).rejects.toMatchObject({ code: 'STALE' });
      await relink;
      expect(run.mock.calls.map(([request]) => request.op)).toEqual(['list_doc_versions', 'update_creation']);
      await expect(bridge.runForSession('user-a', forLink(replacement), 'list_doc_versions', {
        ...payload, creationId: replacement.id, expectedBindingRevision: replacement.workspaceBindingRevision,
      })).resolves.toEqual({ versions: [] });
    } finally { await bridge.close(); }
  });

});
