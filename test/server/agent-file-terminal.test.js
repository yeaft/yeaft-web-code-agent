import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, realpath, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import { CONFIG } from '../../server/config.js';
import agentContext from '../../agent/context.js';
import { sendToServer } from '../../agent/connection/buffer.js';
import { handleReadFile } from '../../agent/workbench/file-ops.js';
import { supportsCreationWorkbenchFiles } from '../../agent/workbench/work-item-path.js';

const {
  forwardToClients,
  forwardToAgent,
  sendToWebClient,
  sendToAgent,
  agents,
  previewFiles,
  userFileTabs,
  webClients,
  lookupCreationBinding,
} = vi.hoisted(() => ({
  forwardToClients: vi.fn(async () => {}),
  forwardToAgent: vi.fn(async () => {}),
  sendToWebClient: vi.fn(async () => {}),
  sendToAgent: vi.fn(async () => true),
  agents: new Map(),
  previewFiles: new Map(),
  userFileTabs: new Map(),
  webClients: new Map(),
  lookupCreationBinding: vi.fn(),
}));

vi.mock('../../agent/yeaft/creations/bridge.js', () => ({ resolveCreationWorkspaceBinding: lookupCreationBinding }));

vi.mock('../../server/context.js', () => ({
  agents,
  pendingFiles: new Map(),
  previewFiles,
  userFileTabs,
  webClients,
}));

vi.mock('../../server/ws-utils.js', () => ({
  sendToWebClient,
  sendToAgent,
  forwardToClients,
  forwardToAgent,
  resolveAgentAccessError: vi.fn(() => null),
  verifyConversationOwnership: vi.fn(() => true),
  getCachedDir: vi.fn(() => null),
  setCachedDir: vi.fn(),
  invalidateParentDirCache: vi.fn(),
  clearAgentDirCache: vi.fn(),
}));

const { handleAgentFileTerminal } = await import('../../server/handlers/agent-file-terminal.js');
const { handleClientMisc } = await import('../../server/handlers/client-misc.js');
const { handleClientWorkbench } = await import('../../server/handlers/client-workbench.js');
const { cleanupWorkbenchForDisconnectedClient } = await import('../../server/ws-client.js');
const {
  __testExpireWorkbenchRequest,
  __testResetWorkbenchCorrelations,
  getWorkbenchTerminalOwner,
} = await import('../../server/workbench-correlation.js');
const { __testResetFileContentAssemblies } = await import('../../server/file-content-assembly.js');
const { readWorkbenchPreview } = await import('../../server/workbench-preview.js');
const {
  workbenchRouteKey,
  workbenchWorkspaceGeneration,
} = await import('../../server/workbench-route.js');

function routeClient(userId, overrides = {}) {
  return {
    authenticated: true,
    userId,
    role: 'pro',
    workbenchRouteProtocol: 1,
    ...overrides,
  };
}

const MIB = 1024 * 1024;
const referenceAgentCapabilities = [
  'workbench_session_routes', 'workbench_request_correlation', 'workbench_file_content_chunks',
  'creation_workbench_files', 'creation_reference_chunks', 'creation_reference_safe_write',
];
const referenceRequest = {
  type: 'read_file', requestId: 'reference-1', agentCapabilities: referenceAgentCapabilities,
  extra: { creationId: 'creation-1', filePath: 'reference.md', creationReference: true },
};
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

function referenceFrames(outbound, bytes, metadata = {}) {
  const { conversationId, _requestUserId, _workbenchRequestId, workbenchRouteKey, workbenchWorkspaceGeneration } = outbound;
  const fields = {
    type: 'file_content_chunk', binary: false, conversationId, _requestUserId, _workbenchRequestId,
    workbenchRouteKey, workbenchWorkspaceGeneration, filePath: '/creation/reference.md',
    requestedFilePath: outbound.filePath, contentHash: hash(bytes), mtimeMs: 123,
    size: bytes.length, totalBytes: bytes.length, language: 'markdown', chunkCount: 2, ...metadata,
  };
  return [0, 1].map(chunkIndex => ({
    ...fields, chunkIndex, content: bytes.subarray(chunkIndex * MIB, (chunkIndex + 1) * MIB).toString('base64'),
  }));
}

function installRouteAgent(agentId, sessions = []) {
  agents.set(agentId, {
    ownerId: sessions[0]?.userId || null,
    capabilities: [
      'terminal',
      'file_editor',
      'workbench_session_routes',
      'workbench_request_correlation',
      'workbench_terminal_cleanup_fence',
    ],
    conversations: new Map(),
    yeaftSessions: new Map(sessions.map(session => [session.id, { ...session }])),
  });
}

async function registerRouteRequest({
  type,
  agentId = 'agent-1',
  sessionId = 'session-1',
  clientId = 'client-1',
  userId = 'user-1',
  workDir = '/workspace/session-1',
  agentWorkDir = '',
  requestId = null,
  extra = {},
  agentCapabilities = null,
}) {
  const route = { runtimeProvider: 'yeaft', agentId, sessionId };
  const client = routeClient(userId, { currentAgent: agentId });
  webClients.set(clientId, client);
  installRouteAgent(agentId, [{ id: sessionId, workDir, userId }]);
  agents.get(agentId).workDir = agentWorkDir;
  if (Array.isArray(agentCapabilities)) agents.get(agentId).capabilities = [...agentCapabilities];
  forwardToAgent.mockClear();
  sendToAgent.mockClear();
  const handled = await handleClientWorkbench(
    clientId,
    client,
    {
      type,
      agentId,
      workDir,
      workbenchRoute: route,
      ...(requestId ? { requestId } : {}),
      ...extra,
    },
    async () => true,
  );
  const outbound = forwardToAgent.mock.calls.at(-1)?.[1] || sendToAgent.mock.calls.at(-1)?.[1] || null;
  return { handled, route, client, outbound };
}

describe('Agent file terminal forwarding', () => {
  const originalSkipAuth = CONFIG.skipAuth;

  beforeEach(() => {
    CONFIG.skipAuth = true;
    forwardToClients.mockClear();
    forwardToAgent.mockClear();
    sendToWebClient.mockClear();
    sendToAgent.mockClear();
    __testResetWorkbenchCorrelations();
    __testResetFileContentAssemblies();
    agents.clear();
    previewFiles.clear();
    userFileTabs.clear();
    webClients.clear();
  });

  afterEach(() => {
    CONFIG.skipAuth = originalSkipAuth;
    sendToAgent.mockReset();
    lookupCreationBinding.mockReset();
    __testResetWorkbenchCorrelations();
    __testResetFileContentAssemblies();
  });

  it('drops missing, stale, wrong-Agent, and replayed correlations', async () => {
    const { outbound } = await registerRouteRequest({
      type: 'git_status',
      requestId: 'git-1',
    });
    sendToWebClient.mockClear();

    const reply = overrides => handleAgentFileTerminal('agent-1', {}, {
      type: 'git_status_result',
      conversationId: outbound.conversationId,
      _workbenchRequestId: outbound._workbenchRequestId,
      ...overrides,
    });
    await reply({ _workbenchRequestId: null });
    await handleAgentFileTerminal('agent-2', {}, {
      type: 'git_status_result',
      conversationId: outbound.conversationId,
      _workbenchRequestId: outbound._workbenchRequestId,
    });
    expect(sendToWebClient).not.toHaveBeenCalled();

    expect(__testExpireWorkbenchRequest('agent-1', outbound._workbenchRequestId)).toBe(true);
    await reply({});
    expect(sendToWebClient).toHaveBeenCalledTimes(1);
    expect(sendToWebClient.mock.calls[0][1]).toMatchObject({
      type: 'git_status_result',
      requestId: 'git-1',
      files: [],
      error: 'Workbench request timed out',
    });

    const second = await registerRouteRequest({ type: 'git_status', requestId: 'git-2' });
    sendToWebClient.mockClear();
    await handleAgentFileTerminal('agent-1', {}, {
      type: 'git_status_result',
      conversationId: second.outbound.conversationId,
      _workbenchRequestId: second.outbound._workbenchRequestId,
    });
    await handleAgentFileTerminal('agent-1', {}, {
      type: 'git_status_result',
      conversationId: second.outbound.conversationId,
      _workbenchRequestId: second.outbound._workbenchRequestId,
    });
    expect(sendToWebClient).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['legacy Agent', { agentCapabilities: referenceAgentCapabilities.filter(cap => cap !== 'creation_reference_chunks') }],
    ['unscoped read', { extra: { creationId: undefined } }],
    ['non-boolean flag', { extra: { creationReference: 'true' } }],
    ['non-read request', { type: 'write_file' }],
  ])('does not forward the reference protocol for %s', async (_case, options) => {
    const { outbound } = await registerRouteRequest({
      ...referenceRequest, ...options,
      extra: { ...referenceRequest.extra, _creationReferenceProtocol: 1, ...options.extra },
    });
    expect(outbound).toBeTruthy();
    expect(outbound).not.toHaveProperty('creationReference');
    expect(outbound).not.toHaveProperty('_creationReferenceProtocol');
  });

  it('does not downgrade a protected reference save to an ordinary write on a legacy Agent', async () => {
    const request = { ...referenceRequest, type: 'write_file', extra: {
      creationId: 'creation-1', filePath: 'reference.md', referenceWrite: true, content: 'new text',
    } };
    for (const agentCapabilities of [['creation_workbench_files', 'workbench_session_routes', 'workbench_request_correlation'],
      referenceAgentCapabilities.filter(cap => cap !== 'creation_reference_safe_write')]) {
      expect((await registerRouteRequest({ ...request, agentCapabilities })).outbound).toBeNull();
    }
    const current = await registerRouteRequest(request);
    expect(current.outbound).toMatchObject({ referenceWrite: true, _requestUserId: 'user-1' });
  });

  it('accepts text chunks only for the matching reference, workspace and owner, without downgrading to legacy', async () => {
    const { outbound, client } = await registerRouteRequest(referenceRequest);
    const { outbound: ordinary } = await registerRouteRequest({
      ...referenceRequest, clientId: 'client-2', extra: { ...referenceRequest.extra, creationReference: false },
    });
    const dispatch = frame => handleAgentFileTerminal('agent-1', agents.get('agent-1'), frame);
    const bytes = Buffer.alloc(MIB + 1, 0x61);
    const [first, last] = referenceFrames(outbound, bytes);
    await dispatch({ ...first, conversationId: '_explorer', _workbenchRequestId: undefined });
    await dispatch({ ...first, _workbenchRequestId: ordinary._workbenchRequestId });
    await dispatch({ ...first, _requestUserId: 'other-owner' });
    await dispatch({ ...first, requestedFilePath: 'other.md' });
    await dispatch({ ...first, workbenchWorkspaceGeneration: 'other-generation' });
    await dispatch(first);
    expect(sendToWebClient).not.toHaveBeenCalled();
    await dispatch(last);
    await dispatch(last);
    expect(sendToWebClient).toHaveBeenCalledTimes(1);
    expect(sendToWebClient.mock.calls[0][0]).toBe(client);
    const result = sendToWebClient.mock.calls[0][1];
    expect(result).toMatchObject({ size: bytes.length, requestId: 'reference-1', contentHash: hash(bytes) });
    expect(hash(result.content)).toBe(hash(bytes));
  });

  it.each(['wrong hash', 'invalid UTF-8', 'wrong size', 'excessive total', 'inconsistent metadata'])(
    'rejects reference chunks with %s', async (problem) => {
      const { outbound, client } = await registerRouteRequest(referenceRequest);
      const bytes = Buffer.alloc(MIB + 1, 0x61);
      const metadata = {};
      if (problem === 'wrong hash') metadata.contentHash = '0'.repeat(64);
      if (problem === 'invalid UTF-8') bytes[MIB] = 0xff;
      if (problem === 'wrong size') metadata.size = bytes.length - 1;
      if (problem === 'excessive total') Object.assign(metadata, { totalBytes: 10 * MIB + 1, size: 10 * MIB + 1, chunkCount: 11 });
      const [first, last] = referenceFrames(outbound, bytes, metadata);
      if (problem === 'inconsistent metadata') last.mtimeMs += 1;
      for (const frame of [first, last]) await handleAgentFileTerminal('agent-1', agents.get('agent-1'), frame);
      expect(sendToWebClient).toHaveBeenCalledTimes(1);
      expect(sendToWebClient).toHaveBeenCalledWith(client, expect.objectContaining({
        type: 'file_content', requestId: 'reference-1', content: '', errorCode: 'FILE_TRANSFER_INVALID',
      }));
      expect(previewFiles.size).toBe(0);
    },
  );

  it.runIf(supportsCreationWorkbenchFiles())('transfers exactly 10 MiB and rejects one byte over via real Agent WebSocket', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'workbench-reference-')));
    const listener = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    const listening = once(listener, 'listening');
    const savedContext = { ...agentContext };
    let socket;
    try {
      const bytes = Buffer.alloc(10 * MIB, 0x61);
      bytes.write('\ufeffReference\r\n');
      bytes.write('文', MIB - 1); // Deliberately split a UTF-8 character between frames.
      const path = join(root, 'reference.md');
      await writeFile(path, bytes);
      lookupCreationBinding.mockResolvedValue({ rootDir: root, bindingRevision: 'revision-1' });
      await listening;
      const connected = once(listener, 'connection');
      socket = new WebSocket(`ws://127.0.0.1:${listener.address().port}`);
      const [[peer]] = await Promise.all([connected, once(socket, 'open')]);
      Object.assign(agentContext, {
        ws: socket, sendToServer, serverCapabilities: new Set(['workbench_file_content_chunks']),
        CONFIG: { workDir: root }, agentCapabilities: referenceAgentCapabilities,
        serverEncryptionRequired: false, outboundSendQueue: [], outboundSendQueueActive: false,
        outboundSendQueueBytes: 0, outboundSendQueueMaxBytes: 8 * MIB,
      });
      const frames = [];
      let delivered = Promise.resolve();
      peer.on('message', wire => {
        const frame = JSON.parse(wire.toString());
        frames.push({ type: frame.type, errorCode: frame.errorCode, wireBytes: wire.length });
        delivered = delivered.then(() => handleAgentFileTerminal('agent-1', agents.get('agent-1'), frame));
      });
      const requestFile = async requestId => {
        sendToWebClient.mockClear();
        frames.length = 0;
        let agentRead;
        socket.once('message', wire => { agentRead = handleReadFile(JSON.parse(wire.toString())); });
        sendToAgent.mockImplementationOnce(async (_agent, msg, { shouldSend }) => {
          if (!shouldSend()) return false;
          peer.send(JSON.stringify(msg));
          return true;
        });
        const { client, outbound } = await registerRouteRequest({
          ...referenceRequest, requestId, workDir: root,
          extra: { ...referenceRequest.extra, expectedBindingRevision: 'revision-1' },
        });
        expect(outbound).toMatchObject({ creationReference: true, _creationReferenceProtocol: 1 });
        await vi.waitFor(() => expect(sendToWebClient).toHaveBeenCalledTimes(1), { timeout: 8_000 });
        await agentRead;
        await delivered;
        expect(sendToWebClient.mock.calls[0][0]).toBe(client);
        const result = sendToWebClient.mock.calls[0][1];
        expect(result).toMatchObject({
          type: 'file_content', requestId, requestedFilePath: 'reference.md',
          workbenchRouteKey: outbound.workbenchRouteKey,
          workbenchWorkspaceGeneration: outbound.workbenchWorkspaceGeneration,
        });
        expect(result).not.toHaveProperty('_workbenchRequestId');
        expect(result).not.toHaveProperty('previewUrl');
        return result;
      };

      const accepted = await requestFile('exact-limit');
      expect(frames).toHaveLength(10);
      expect(frames.every(frame => frame.type === 'file_content_chunk' && frame.wireBytes < 2 * MIB)).toBe(true);
      expect(accepted).toMatchObject({ size: bytes.length, binary: false, contentHash: hash(bytes) });
      expect(accepted.content.startsWith('\ufeffReference\r\n')).toBe(true);
      expect(hash(Buffer.from(accepted.content, 'utf8'))).toBe(hash(bytes));
      expect(previewFiles.size).toBe(0);

      await truncate(path, bytes.length + 1);
      const rejected = await requestFile('over-limit');
      expect(rejected).toMatchObject({
        content: '', errorCode: 'REFERENCE_TOO_LARGE', errorDetails: { sizeBytes: bytes.length + 1, limitBytes: bytes.length },
      });
      expect(frames).toEqual([expect.objectContaining({ type: 'file_content', errorCode: 'REFERENCE_TOO_LARGE' })]);
      expect(lookupCreationBinding).toHaveBeenCalledTimes(2);
      expect(lookupCreationBinding).toHaveBeenCalledWith('user-1', 'creation-1');
    } finally {
      socket?.terminate();
      for (const peer of listener.clients) peer.terminate();
      await new Promise(resolve => listener.close(resolve));
      Object.assign(agentContext, savedContext);
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);
});
