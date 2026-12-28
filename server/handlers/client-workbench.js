import { CONFIG } from '../config.js';
import { agents } from '../context.js';
import { agentSupportsCreationWorkbenchFiles } from '../workbench-preview.js';
import {
  sendToWebClient, forwardToAgent, sendToAgent,
  verifyConversationOwnership, getCachedDir
} from '../ws-utils.js';
import {
  agentSupportsWorkbenchRequestCorrelation,
  resolveWorkbenchRequest,
  workbenchPathWithinWorkspace,
} from '../workbench-route.js';
import {
  deleteWorkbenchRequest,
  getWorkbenchTerminalOwner,
  registerWorkbenchRequest, reserveLegacyUpload,
  registerWorkbenchTerminalOwner,
} from '../workbench-correlation.js';

/**
 * Handle workbench messages from web client (terminal, file, git operations).
 * Types: terminal_create, terminal_input, terminal_resize, terminal_close,
 *        read_file, write_file, list_directory,
 *        git_status, git_diff, git_add, git_reset, git_restore, git_commit, git_push,
 *        file_search, create_file, delete_files, move_files, copy_files, upload_to_dir
 */
/**
 * Yeaft sessions use an agent-generated virtual conversationId
 * ('yeaft-<timestamp>', see agent/yeaft/web-bridge.js) that exists neither in
 * agent.conversations nor in the sessions DB table, so
 * verifyConversationOwnership always falls through to "not found → deny".
 * For these ids the ownership boundary is the Agent itself: by the time we
 * get here the pro/admin workbench role gate (ws-client.js) and
 * checkAgentAccess → verifyAgentOwnership have both passed — the same trust
 * model already used by read_file and '_'-prefixed agent-level writes.
 */
function isYeaftVirtualConversation(conversationId) {
  return typeof conversationId === 'string' && conversationId.startsWith('yeaft-');
}

async function denyWorkbenchRoute(client, msg) {
  const error = 'Invalid Workbench Session route';
  console.warn(`[Security] Invalid Workbench route for ${msg?.type || 'unknown'}`);
  const response = workbenchFailureResponse({
    agentId: msg?.agentId || client.currentAgent,
    msg,
    resolved: {
      conversationId: msg?.conversationId,
      routeKey: msg?.workbenchRouteKey,
      workspaceGeneration: msg?.workbenchWorkspaceGeneration,
    },
    error,
  });
  if (response) await sendToWebClient(client, response);
  // History file-link previews are background requests, not failed chat turns.
  // Their correlated result already terminates the request without polluting
  // the conversation (or stopping an unrelated streaming answer).
  if (response && (msg?.type === 'resolve_file_references' || msg?.type === 'direct_file')) return;
  await sendToWebClient(client, { type: 'error', message: error });
}

const AGENT_DIRECTORY_PICKER_CONVERSATION = '_workdir_picker';

const CREATION_WORKBENCH_TYPES = new Set([
  'list_directory', 'read_file', 'write_file', 'create_file',
  'delete_files', 'move_files', 'copy_files', 'upload_to_dir',
]);
// Match the ID format used by the Agent's Creation store.
const CREATION_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/;

const RESPONSE_TYPES = Object.freeze({
  terminal_create: ['terminal_created', 'terminal_error'],
  read_file: ['file_content'],
  video_metadata: ['video_metadata'],
  resolve_file_references: ['file_references_resolved'],
  write_file: ['file_saved'],
  list_directory: ['directory_listing'],
  git_status: ['git_status_result'],
  git_diff: ['git_diff_result'],
  git_add: ['git_op_result'],
  git_reset: ['git_op_result'],
  git_restore: ['git_op_result'],
  git_commit: ['git_op_result'],
  git_push: ['git_op_result'],
  file_search: ['file_search_result'],
  create_file: ['file_op_result'],
  delete_files: ['file_op_result'],
  move_files: ['file_op_result'],
  copy_files: ['file_op_result'],
  direct_file: ['file_op_result'],
  upload_to_dir: ['file_op_result'],
});

const TIMEOUT_RESPONSE_TYPES = Object.freeze({
  terminal_create: 'terminal_error',
  read_file: 'file_content',
  video_metadata: 'video_metadata',
  resolve_file_references: 'file_references_resolved',
  write_file: 'file_saved',
  list_directory: 'directory_listing',
  git_status: 'git_status_result',
  git_diff: 'git_diff_result',
  git_add: 'git_op_result',
  git_reset: 'git_op_result',
  git_restore: 'git_op_result',
  git_commit: 'git_op_result',
  git_push: 'git_op_result',
  file_search: 'file_search_result',
  create_file: 'file_op_result',
  delete_files: 'file_op_result',
  move_files: 'file_op_result',
  copy_files: 'file_op_result',
  direct_file: 'file_op_result',
  upload_to_dir: 'file_op_result',
});

const FILE_OPERATIONS = Object.freeze({
  create_file: 'create',
  delete_files: 'delete',
  move_files: 'move',
  copy_files: 'copy',
  upload_to_dir: 'upload',
});

function workbenchFailureResponse({ agentId, msg, resolved, error }) {
  if (!Object.hasOwn(TIMEOUT_RESPONSE_TYPES, msg.type)) return null;
  const type = TIMEOUT_RESPONSE_TYPES[msg.type];
  const response = {
    type,
    agentId,
    conversationId: resolved.conversationId,
    workbenchRouteKey: resolved.routeKey,
    workbenchWorkspaceGeneration: resolved.workspaceGeneration,
    ...(typeof msg.requestId === 'string' ? { requestId: msg.requestId } : {}),
    error,
  };
  if (msg.type === 'terminal_create') {
    return { ...response, terminalId: msg.terminalId || null, message: error };
  }
  if (msg.type === 'read_file' || msg.type === 'video_metadata') {
    return { ...response, filePath: msg.filePath, requestedFilePath: msg.filePath };
  }
  if (msg.type === 'resolve_file_references') {
    return { ...response, references: [] };
  }
  if (msg.type === 'write_file') {
    return { ...response, filePath: msg.filePath, requestedFilePath: msg.filePath };
  }
  if (msg.type === 'list_directory') {
    return { ...response, dirPath: msg.dirPath, entries: [] };
  }
  if (msg.type === 'git_status') {
    return { ...response, files: [] };
  }
  if (msg.type === 'git_diff') {
    return { ...response, diff: '' };
  }
  if (msg.type.startsWith('git_')) {
    return { ...response, success: false, operation: msg.type.slice(4) };
  }
  if (msg.type === 'file_search') {
    return { ...response, query: msg.query, results: [] };
  }
  return {
    ...response,
    success: false,
    operation: FILE_OPERATIONS[msg.type] || msg.type,
  };
}

const WORKBENCH_PATH_FIELDS = Object.freeze({
  read_file: ['filePath'],
  video_metadata: ['filePath'],
  write_file: ['filePath'],
  list_directory: ['dirPath'],
  git_diff: ['filePath'],
  git_add: ['filePath'],
  git_reset: ['filePath'],
  git_restore: ['filePath'],
  file_search: ['dirPath'],
  create_file: ['filePath'],
  delete_files: ['paths'],
  move_files: ['paths', 'destination'],
  copy_files: ['paths', 'destination'],
  upload_to_dir: ['dirPath'],
});

function workCenterPathsAreConfined(msg, resolved) {
  if (resolved.route?.runtimeProvider !== 'work-center') return true;
  for (const field of WORKBENCH_PATH_FIELDS[msg.type] || []) {
    const values = Array.isArray(msg[field]) ? msg[field] : [msg[field]];
    for (const value of values) {
      if (value == null || value === '') continue;
      if (!workbenchPathWithinWorkspace(value, resolved.workDir)) return false;
    }
  }
  return true;
}

function canonicalWorkbenchMessage(msg, resolved, { canonicalWorkDir = false } = {}) {
  const {
    _requestUserId: _ignoredUserId,
    _requestClientId: _ignoredClientId,
    _workbenchRequestId: _ignoredRequestId,
    creationReference: _ignoredReference,
    _creationReferenceProtocol: _ignoredReferenceProtocol,
    creationId,
    ...clientFields
  } = msg || {};
  if (creationId) clientFields.creationId = creationId;
  if (resolved.legacy) return {
    ...clientFields,
    ...(resolved.conversationId ? { conversationId: resolved.conversationId } : {}),
  };
  if (!workCenterPathsAreConfined(clientFields, resolved)) return null;
  return {
    ...clientFields,
    agentId: resolved.agentId,
    conversationId: resolved.conversationId,
    workDir: (canonicalWorkDir || msg?.responseImagePreview) ? resolved.workDir : resolved.requestedWorkDir,
    workbenchRoute: resolved.route,
    workbenchRouteKey: resolved.routeKey,
    workbenchWorkspaceGeneration: resolved.workspaceGeneration,
  };
}

// Only the binary protocol can carry a slice. Rebuild legacy and cancel
// messages from their wire fields so arbitrary JSON cannot bypass quotas.
function uploadEnvelope(msg) {
  const { type, agentId, conversationId, requestId, workbenchRoute, workbenchRouteKey,
    workbenchWorkspaceGeneration, workDir, dirPath, creationId, expectedBindingRevision } = msg;
  const header = { type, agentId, conversationId, requestId, workbenchRoute, workbenchRouteKey,
    workbenchWorkspaceGeneration, workDir, dirPath };
  if (creationId) Object.assign(header, { creationId, expectedBindingRevision });
  if (msg.uploadChunk) {
    const { id, name, size, offset, cancel, data } = msg.uploadChunk;
    if (msg.files || (cancel !== true && !Buffer.isBuffer(data))) return null;
    header.uploadChunk = cancel === true ? { id, name, size, cancel } : { id, name, size, offset };
  }
  if (Buffer.byteLength(JSON.stringify(header)) > 32768) return null;
  if (header.uploadChunk) {
    if (!header.uploadChunk.cancel) header.uploadChunk.data = msg.uploadChunk.data;
  } else if (msg.files !== undefined) {
    if (!Array.isArray(msg.files) || msg.files.length > 256) return null;
    let encoded = 0;
    header.files = [];
    for (const file of msg.files) {
      if (typeof file?.name !== 'string' || file.name.length > 255 || typeof file.data !== 'string') return null;
      encoded += file.data.length;
      if (encoded > 4 * Math.ceil(32 * 1024 * 1024 / 3) || /[^A-Za-z0-9+/=]/.test(file.data)) return null;
      header.files.push({ name: file.name, data: file.data });
    }
  }
  return header;
}

function uploadCost(msg) {
  if (msg.type !== 'upload_to_dir') return 0;
  if (msg.uploadChunk) return (msg.uploadChunk.data?.length || 0) + 65536;
  return 65536 + (msg.files || []).reduce((n, file) => n + file.data.length + 2048, 0);
}

function timeoutReporter(client, ownerId, response) {
  return async () => {
    if (response && client.authenticated && client.userId === ownerId) await sendToWebClient(client, response);
  };
}

function correlateWorkbenchRequest({ agentId, clientId, client, msg, resolved, canonical }) {
  if (resolved.legacy) {
    return {
      ...canonical,
      _requestUserId: client.userId,
      _requestClientId: clientId,
    };
  }
  const expectedResponseTypes = RESPONSE_TYPES[msg.type];
  if (!expectedResponseTypes) return canonical;
  const supportsRequestCorrelation = agentSupportsWorkbenchRequestCorrelation(agents.get(agentId));
  const registration = {
    agentId,
    clientId,
    userId: client.userId,
    routeKey: resolved.routeKey,
    conversationId: resolved.conversationId,
    workspaceGeneration: resolved.workspaceGeneration,
    route: resolved.route,
    role: client.role,
    requestType: msg.type,
    responseImagePreview: msg.type === 'read_file' && msg.responseImagePreview === true,
    creationId: canonical.creationId ?? null,
    creationReferencePath: canonical.creationReference === true ? canonical.filePath : null,
    expectedResponseTypes,
    publicRequestId: typeof msg.requestId === 'string' ? msg.requestId : null,
    terminalId: msg.terminalId || null,
    allowLegacyCorrelation: !supportsRequestCorrelation,
    uploadBytes: uploadCost(msg),
    onTimeout: timeoutReporter(client, client.userId, workbenchFailureResponse({
      agentId, msg, resolved, error: 'Workbench request timed out',
    })),
  };
  const requestId = registerWorkbenchRequest(registration);
  if (!requestId) return null;
  if (msg.type === 'terminal_create'
      && !registerWorkbenchTerminalOwner({ ...registration, requestId })) {
    deleteWorkbenchRequest({ agentId, requestId });
    return null;
  }
  return {
    ...canonical,
    _workbenchRequestId: requestId,
    ...(canonical.creationId || (msg.type === 'upload_to_dir' && msg.uploadChunk) || !supportsRequestCorrelation ? { _requestUserId: client.userId } : {}),
    ...(!supportsRequestCorrelation ? { _requestClientId: clientId } : {}),
  };
}

async function forwardCorrelatedWorkbenchRequest({ agentId, clientId, client, msg, resolved, canonical }) {
  const creationScoped = msg.creationId != null && msg.creationId !== '';
  const agent = agents.get(agentId);
  if (msg.type === 'upload_to_dir' && !resolved.legacy && (msg.uploadChunk || msg.workbenchWorkspaceGeneration)
    && (msg.workbenchWorkspaceGeneration !== resolved.workspaceGeneration || msg.workbenchRouteKey !== resolved.routeKey)) {
    await denyWorkbenchRoute(client, msg);
    return true;
  }
  if (msg.type === 'upload_to_dir' && msg.uploadChunk && (creationScoped || resolved.legacy || msg.files
    || (msg.uploadChunk.cancel !== true && !Buffer.isBuffer(msg.uploadChunk.data))
    || !agent?.capabilities?.includes('workbench_upload_chunks') || !agentSupportsWorkbenchRequestCorrelation(agent))) {
    await denyWorkbenchRoute(client, msg);
    return true;
  }
  if (!canonical || (creationScoped && (resolved.legacy || !agentSupportsCreationWorkbenchFiles(agent)))
    || (msg.type === 'write_file' && msg.referenceWrite === true && (!creationScoped || !agent?.capabilities?.includes('creation_reference_safe_write')))) {
    await denyWorkbenchRoute(client, msg);
    return true;
  }
  if (creationScoped && msg.type === 'read_file' && msg.creationReference === true
      && typeof canonical.filePath === 'string' && canonical.filePath.length > 0
      && agentSupportsWorkbenchRequestCorrelation(agent)
      && agent.capabilities.includes('creation_reference_chunks')) {
    canonical = { ...canonical, creationReference: true, _creationReferenceProtocol: 1 };
  }
  const outbound = correlateWorkbenchRequest({ agentId, clientId, client, msg, resolved, canonical });
  const legacyUpload = msg.type === 'upload_to_dir' && resolved.legacy;
  const release = legacyUpload ? reserveLegacyUpload(clientId, agentId, uploadCost(msg)) : null;
  if (msg.type === 'upload_to_dir' && (!outbound || (legacyUpload && !release)
    || (agent.ws?.bufferedAmount || 0) + uploadCost(msg) > 48 * 1024 * 1024)) {
    release?.();
    if (outbound) deleteWorkbenchRequest({ agentId, requestId: outbound._workbenchRequestId });
    await sendToWebClient(client, workbenchFailureResponse({ agentId, msg, resolved, error: 'Upload queue full. Retry later.' }));
    return true;
  }
  if (!outbound) return false;
  if (msg.type === 'read_file' || msg.type === 'video_metadata' || msg.type === 'resolve_file_references') {
    console.log(`[Server] Forwarding ${msg.type} to agent ${agentId}, conv=${canonical.conversationId}${msg.filePath ? `, path=${msg.filePath}` : ''}`);
  }
  try {
    if (legacyUpload) {
      const sent = await sendToAgent(agent, outbound, {
        shouldSend: () => agents.get(agentId) === agent,
        onWritten: release,
      });
      if (!sent) release();
    } else if (msg.type === 'upload_to_dir' && msg.uploadChunk) {
      if (!await sendToAgent(agent, outbound)) {
        deleteWorkbenchRequest({ agentId, requestId: outbound._workbenchRequestId });
        await denyWorkbenchRoute(client, msg);
      }
    } else if (creationScoped) {
      // Encryption can yield: do not send a scoped request on a replaced connection.
      const sent = await sendToAgent(agent, outbound, {
        shouldSend: () => agents.get(agentId) === agent && agentSupportsCreationWorkbenchFiles(agent),
      });
      if (!sent) {
        deleteWorkbenchRequest({ agentId, requestId: outbound._workbenchRequestId });
        await denyWorkbenchRoute(client, msg);
      }
    } else {
      await forwardToAgent(agentId, outbound);
    }
    return true;
  } catch (error) {
    release?.();
    if (outbound._workbenchRequestId) {
      deleteWorkbenchRequest({ agentId, requestId: outbound._workbenchRequestId });
    }
    throw error;
  }
}

export async function handleClientWorkbench(clientId, client, msg, checkAgentAccess) {
  if (msg.creationId != null && msg.creationId !== '') {
    const rawId = msg.creationId;
    const creationId = typeof rawId === 'string' && rawId.length <= 256 ? rawId.trim() : '';
    // Video metadata is a dedicated preview handshake, not a general file op.
    // Its branch below requires video streaming and opaque correlation support.
    if (!CREATION_ID.test(creationId) || !client.authenticated || !client.userId
        || (!CREATION_WORKBENCH_TYPES.has(msg.type) && msg.type !== 'video_metadata')) {
      await denyWorkbenchRoute(client, msg);
      return true;
    }
    if (msg.expectedBindingRevision !== undefined && (typeof msg.expectedBindingRevision !== 'string'
        || !/^[A-Za-z0-9._:-]{1,128}$/.test(msg.expectedBindingRevision))) {
      await denyWorkbenchRoute(client, msg);
      return true;
    }
    msg = { ...msg, creationId };
  }
  switch (msg.type) {
    case 'direct_file': {
      // Each slice requires a new, server-authored route. Never accept a peer's
      // client id, root, operation envelope or correlation id from the wire.
      const { agentId, requestId, action, peerId, ticket, offset, size, name, id, filePath, dirPath, version, offer } = msg;
      if (!agentId || !await checkAgentAccess(agentId)) return true;
      const agent = agents.get(agentId);
      const resolved = resolveWorkbenchRequest(client, msg, agentId);
      if (process.env.YEAFT_DIRECT_FILES === '0' || !client.authenticated || !client.userId
        || !agent?.capabilities?.includes('workbench_direct_v1') || !agentSupportsWorkbenchRequestCorrelation(agent)
        || !resolved?.workDir || resolved.legacy || resolved.scope !== 'main'
        || resolved.routeKey !== msg.workbenchRouteKey || resolved.workspaceGeneration !== msg.workbenchWorkspaceGeneration
        || !['offer', 'put', 'get'].includes(action) || typeof requestId !== 'string' || requestId.length > 100
        || JSON.stringify(msg).length > 32768 || client.ws?.readyState !== 1) {
        await denyWorkbenchRoute(client, msg);
        return true;
      }
      const canonical = canonicalWorkbenchMessage({ type: 'direct_file', requestId, action, peerId, ticket,
        offset, size, name, id, filePath, dirPath, version, offer }, resolved, { canonicalWorkDir: true });
      const outbound = correlateWorkbenchRequest({ agentId, clientId, client, msg, resolved, canonical });
      if (!outbound) return true;
      (agent.directClients ??= new Set()).add(clientId);
      const sent = await sendToAgent(agent, { ...outbound, _requestClientId: clientId, _requestUserId: client.userId }, {
        shouldSend: () => agents.get(agentId) === agent && client.ws?.readyState === 1,
      });
      if (!sent) deleteWorkbenchRequest({ agentId, requestId: outbound._workbenchRequestId });
      return true;
    }
    // Terminal messages (forward to agent)
    case 'terminal_create':
    case 'terminal_input':
    case 'terminal_resize':
    case 'terminal_close': {
      const termAgentId = msg.agentId || client.currentAgent;
      if (!termAgentId) return;
      if (!await checkAgentAccess(termAgentId)) return;
      const resolved = resolveWorkbenchRequest(client, msg, termAgentId, {
        allowMissingSession: msg.type === 'terminal_close',
      });
      if (!resolved) {
        await denyWorkbenchRoute(client, msg);
        return;
      }
      const termConvId = resolved.conversationId || msg.conversationId || client.currentConversation;
      if (!termConvId) return;
      if (resolved.legacy && !CONFIG.skipAuth && !isYeaftVirtualConversation(termConvId) && !verifyConversationOwnership(termConvId, client.userId, client.role)) {
        console.warn(`[Security] User ${client.userId} terminal access denied for ${termConvId}`);
        await sendToWebClient(client, { type: 'error', message: 'Permission denied' });
        return;
      }
      let terminalResolved = { ...resolved, conversationId: termConvId };
      if (!resolved.legacy && msg.type !== 'terminal_create') {
        const owner = getWorkbenchTerminalOwner(termAgentId, msg.terminalId);
        const ownerMatches = owner
          && owner.clientId === clientId
          && owner.userId === client.userId
          && owner.routeKey === resolved.routeKey
          && owner.conversationId === termConvId;
        const generationMatches = msg.type === 'terminal_close'
          ? msg.workbenchWorkspaceGeneration === owner?.workspaceGeneration
          : owner?.workspaceGeneration === resolved.workspaceGeneration;
        if (!ownerMatches || !generationMatches) {
          await denyWorkbenchRoute(client, msg);
          return;
        }
        if (msg.type === 'terminal_close') {
          terminalResolved = {
            ...terminalResolved,
            workspaceGeneration: owner.workspaceGeneration,
          };
        }
      }
      const forwarded = await forwardCorrelatedWorkbenchRequest({
        agentId: termAgentId,
        clientId,
        client,
        msg,
        resolved: terminalResolved,
        canonical: canonicalWorkbenchMessage(msg, terminalResolved, {
          canonicalWorkDir: msg.type === 'terminal_create',
        }),
      });
      if (!forwarded) {
        await denyWorkbenchRoute(client, msg);
        return;
      }
      break;
    }

    case 'resolve_file_references':
    case 'read_file':
    case 'video_metadata': {
      const fileAgentId = msg.agentId || client.currentAgent;
      if (!fileAgentId) { console.warn('[Server] read_file: no agentId'); return; }
      if (!await checkAgentAccess(fileAgentId)) return;
      const resolved = resolveWorkbenchRequest(client, msg, fileAgentId);
      if (!resolved) {
        await denyWorkbenchRoute(client, msg);
        return;
      }
      const fileConvId = resolved.conversationId || msg.conversationId || client.currentConversation || '_explorer';
      if (msg.type === 'video_metadata'
          && ((msg.creationId && resolved.legacy)
            || !agents.get(fileAgentId)?.capabilities?.includes?.('workbench_video_stream')
            || !agentSupportsWorkbenchRequestCorrelation(agents.get(fileAgentId)))) {
        await sendToWebClient(client, workbenchFailureResponse({
          agentId: fileAgentId,
          msg,
          resolved: { ...resolved, conversationId: fileConvId },
          error: 'Video streaming is not supported by this Agent',
        }));
        return;
      }
      if (msg.responseImagePreview
          && !agents.get(fileAgentId)?.capabilities?.includes?.('response_image_preview')) {
        await sendToWebClient(client, workbenchFailureResponse({
          agentId: fileAgentId,
          msg,
          resolved: { ...resolved, conversationId: fileConvId },
          error: 'Response image preview is not supported by this Agent',
        }));
        return;
      }
      await forwardCorrelatedWorkbenchRequest({
        agentId: fileAgentId,
        clientId,
        client,
        msg,
        resolved,
        canonical: canonicalWorkbenchMessage(msg, { ...resolved, conversationId: fileConvId }, {
          canonicalWorkDir: !resolved.legacy
            && (msg.type === 'resolve_file_references' || msg.type === 'video_metadata'),
        }),
      });
      break;
    }

    case 'write_file': {
      const writeAgentId = msg.agentId || client.currentAgent;
      if (!writeAgentId) return;
      if (!await checkAgentAccess(writeAgentId)) return;
      const resolved = resolveWorkbenchRequest(client, msg, writeAgentId);
      if (!resolved) {
        await denyWorkbenchRoute(client, msg);
        return;
      }
      const writeConvId = resolved.conversationId || msg.conversationId || client.currentConversation || '_explorer';
      const isAgentLevelWrite = writeConvId.startsWith('_') || isYeaftVirtualConversation(writeConvId);
      if (resolved.legacy && !isAgentLevelWrite) {
        if (!CONFIG.skipAuth && !verifyConversationOwnership(writeConvId, client.userId, client.role)) {
          console.warn(`[Security] User ${client.userId} file write denied for ${writeConvId}`);
          await sendToWebClient(client, { type: 'error', message: 'Permission denied' });
          return;
        }
      }
      await forwardCorrelatedWorkbenchRequest({
        agentId: writeAgentId,
        clientId,
        client,
        msg,
        resolved,
        canonical: canonicalWorkbenchMessage(msg, { ...resolved, conversationId: writeConvId }),
      });
      break;
    }

    case 'list_directory': {
      const dirAgentId = msg.agentId || client.currentAgent;
      if (!dirAgentId) return;
      if (!await checkAgentAccess(dirAgentId)) return;

      const isAgentDirectoryPicker = msg.directoryPickerScope === 'agent'
        && msg.conversationId === AGENT_DIRECTORY_PICKER_CONVERSATION
        && !msg.workbenchRoute
        && typeof msg.requestId === 'string'
        && msg.requestId.length > 0;
      if (isAgentDirectoryPicker) {
        if (msg.creationId) {
          await denyWorkbenchRoute(client, msg);
          return true;
        }
        const agent = agents.get(dirAgentId);
        const defaultWorkDir = typeof agent?.workDir === 'string' ? agent.workDir : '';
        const correlationKey = `agent-directory-picker:${dirAgentId}`;
        const internalRequestId = registerWorkbenchRequest({
          agentId: dirAgentId,
          clientId,
          userId: client.userId,
          routeKey: correlationKey,
          conversationId: AGENT_DIRECTORY_PICKER_CONVERSATION,
          workspaceGeneration: correlationKey,
          route: null,
          role: client.role,
          requestType: 'agent_directory_picker',
          expectedResponseTypes: ['directory_listing'],
          publicRequestId: msg.requestId,
        });
        if (!internalRequestId) return;
        const canonical = {
          type: 'list_directory',
          agentId: dirAgentId,
          conversationId: AGENT_DIRECTORY_PICKER_CONVERSATION,
          directoryPickerScope: 'agent',
          dirPath: typeof msg.dirPath === 'string' ? msg.dirPath : defaultWorkDir,
          workDir: defaultWorkDir,
          _workbenchRequestId: internalRequestId,
        };
        try {
          await forwardToAgent(dirAgentId, canonical);
        } catch (error) {
          deleteWorkbenchRequest({ agentId: dirAgentId, requestId: internalRequestId });
          throw error;
        }
        return;
      }

      const resolved = resolveWorkbenchRequest(client, msg, dirAgentId);
      if (!resolved) {
        await denyWorkbenchRoute(client, msg);
        return;
      }
      const canonical = canonicalWorkbenchMessage(msg, {
        ...resolved,
        conversationId: resolved.conversationId || msg.conversationId || client.currentConversation || '_explorer',
      });

      // Session and Creation requests bypass the unscoped Agent/path cache.
      const cached = resolved.legacy && !canonical.creationId ? getCachedDir(dirAgentId, canonical.dirPath) : null;
      if (cached) {
        await sendToWebClient(client, {
          type: 'directory_listing',
          agentId: dirAgentId,
          conversationId: canonical.conversationId,
          requestId: canonical.requestId,
          workbenchRouteKey: canonical.workbenchRouteKey,
          dirPath: canonical.dirPath,
          entries: cached,
          fromCache: true
        });
        return;
      }

      await forwardCorrelatedWorkbenchRequest({
        agentId: dirAgentId,
        clientId,
        client,
        msg,
        resolved,
        canonical: canonical ? { ...canonical, type: 'list_directory' } : null,
      });
      break;
    }

    case 'git_status':
    case 'git_diff':
    case 'git_add':
    case 'git_reset':
    case 'git_restore':
    case 'git_commit':
    case 'git_push':
    case 'file_search': {
      const gitAgentId = msg.agentId || client.currentAgent;
      if (!gitAgentId) return;
      if (!await checkAgentAccess(gitAgentId)) return;
      const resolved = resolveWorkbenchRequest(client, msg, gitAgentId);
      if (!resolved) {
        await denyWorkbenchRoute(client, msg);
        return;
      }
      await forwardCorrelatedWorkbenchRequest({
        agentId: gitAgentId,
        clientId,
        client,
        msg,
        resolved,
        canonical: canonicalWorkbenchMessage(msg, resolved),
      });
      break;
    }

    case 'create_file':
    case 'delete_files':
    case 'move_files':
    case 'copy_files':
    case 'upload_to_dir': {
      const fopAgentId = msg.agentId || client.currentAgent;
      if (!fopAgentId) return;
      if (!await checkAgentAccess(fopAgentId)) return;
      if (msg.type === 'upload_to_dir') {
        const envelope = uploadEnvelope(msg);
        if (!envelope) { await denyWorkbenchRoute(client, msg); return; }
        msg = envelope;
      }
      const resolved = resolveWorkbenchRequest(client, msg, fopAgentId);
      if (!resolved) {
        await denyWorkbenchRoute(client, msg);
        return;
      }
      await forwardCorrelatedWorkbenchRequest({
        agentId: fopAgentId,
        clientId,
        client,
        msg,
        resolved,
        canonical: canonicalWorkbenchMessage(msg, resolved),
      });
      break;
    }

    default:
      return false; // Not handled
  }
  return true; // Handled
}
