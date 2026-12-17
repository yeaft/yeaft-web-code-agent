import { createHash } from 'node:crypto';
import { relative, sep } from 'node:path';
import ctx from '../../context.js';
import { sendToServer } from '../../connection/buffer.js';
import { dispatchUpgradeGuardedWork, UPGRADE_ADMISSION_ERROR } from '../../connection/upgrade-admission.js';
import { safeId, fail, LIMITS, PRIVATE_AI_EVENT_TYPES } from './constants.js';
import { readMediaChunk } from './media.js';

const MAX_NAMESPACES = 4;
const MAX_CANCELLED_CLIENTS = 1024;
const CANCELLED_CLIENT_TTL_MS = 5 * 60_000;
const REVOKED_GRANT_TTL_MS = 2 * 60 * 60_000;
const MAX_REVOKED_GRANTS = 4096;
const validTargetClientId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const PUBLIC_ERRORS = new Set(['INVALID_REQUEST', 'INVALID_STATE', 'LIMIT_EXCEEDED', 'INVALID_PATH', 'INVALID_RANGE',
  'BUSY', 'NOT_FOUND', 'CONFLICT', 'REVIEW_REQUIRED', 'LOCKED', 'UNSUPPORTED', 'STALE',
  'FILE_CONFLICT', 'FILE_IS_BINARY', 'FILE_OUTSIDE_WORKSPACE', 'FILE_METADATA_UNAVAILABLE']);
function safeError(error) {
  if (PUBLIC_ERRORS.has(error?.code)) return { errorCode: error.code.toLowerCase(), error: error.message };
  return { errorCode: 'outcome_unknown', error: 'Creation operation could not be confirmed; refresh and check Agent storage or model configuration' };
}

// The Server authorizes Agent access. No request can choose a filesystem root
// or a different Agent. An authorized inline-edit Session is only a model-settings source.
export function createCreationBridge({ context = ctx, send = sendToServer,
  createService = async options => (await import('./service.js')).createCreationService(options) } = {}) {
  const scopes = new Map();
  const cancelledClientsBySocket = new WeakMap();
  const revokedGrants = new Map();
  const revokedClients = new Map();
  const clientKey = (ownerId, targetClientId) => `${ownerId}\0${targetClientId}`;
  const grantKey = (ownerId, grantId) => `${ownerId}\0${grantId}`;
  function recordTimedTombstone(map, key, ttlMs, maxSize) {
    const now = Date.now();
    for (const [k, exp] of map) {
      if (exp > now) break;
      map.delete(k);
    }
    map.delete(key);
    if (map.size >= maxSize) map.delete(map.keys().next().value);
    map.set(key, now + ttlMs);
  }
  const isGrantRevoked = (ownerId, grantId) => Boolean(
    grantId && revokedGrants.get(grantKey(ownerId, grantId)) > Date.now(),
  );
  const isClientRevoked = (ownerId, targetClientId) => Boolean(
    targetClientId && revokedClients.get(clientKey(ownerId, targetClientId)) > Date.now(),
  );
  function recordClientCancellation(socket, ownerId, targetClientId) {
    if (!socket) return;
    let cancelled = cancelledClientsBySocket.get(socket);
    if (!cancelled) cancelledClientsBySocket.set(socket, cancelled = new Map());
    const now = Date.now();
    for (const [key, expiresAt] of cancelled) {
      if (expiresAt > now) break;
      cancelled.delete(key);
    }
    const key = clientKey(ownerId, targetClientId);
    cancelled.delete(key);
    if (cancelled.size >= MAX_CANCELLED_CLIENTS) cancelled.delete(cancelled.keys().next().value);
    cancelled.set(key, now + CANCELLED_CLIENT_TTL_MS);
  }
  const isClientCancelled = (socket, ownerId, targetClientId) => targetClientId !== undefined
    && cancelledClientsBySocket.get(socket)?.get(clientKey(ownerId, targetClientId)) > Date.now();
  let cacheIdentity;
  let closed = false;
  let pending = Promise.resolve();
  function serialize(fn) {
    const operation = pending.then(fn);
    pending = operation.catch(() => {});
    return operation;
  }
  const validOwner = ownerId => typeof ownerId === 'string' && ownerId.length > 0 && ownerId.length <= 128 && !ownerId.includes('\0');
  function readIdentity(ownerId) {
    const serverUrl = context.CONFIG?.serverUrl;
    const agentId = context.agentId || context.AGENT_ID;
    const yeaftDir = context.CONFIG?.yeaftDir;
    return { yeaftDir, serverUrl, agentId, ownerId };
  }
  const sameAgent = (a, b) => a.yeaftDir === b.yeaftDir && a.serverUrl === b.serverUrl && a.agentId === b.agentId;
  async function retireAll() {
    const retired = [...scopes.values()];
    scopes.clear(); // Fence events before shutdown settles outstanding turns.
    cacheIdentity = undefined;
    await Promise.allSettled(retired.map(retireScope));
  }
  const isCurrent = (current, socket) => !closed && socket === context.ws && sameAgent(current, readIdentity(current.ownerId));
  function assertCurrent(current, socket) {
    if (!isCurrent(current, socket)) fail('INVALID_STATE', 'Agent storage identity changed');
    if (![current.yeaftDir, current.serverUrl, current.agentId].every(value => typeof value === 'string' && value && !value.includes('\0'))) {
      fail('INVALID_STATE', 'Agent storage identity is unavailable');
    }
  }
  function storageOptions({ yeaftDir, serverUrl, agentId, ownerId }) {
    const namespaceKey = createHash('sha256').update(`${serverUrl}\0${agentId}\0${ownerId}`).digest('hex').slice(0, 24);
    return { yeaftDir, namespaceKey, namespaceBinding: { serverUrl, agentId, ownerId } };
  }
  function detachSocketListener(scope) {
    if (!scope.onSocketClose) return;
    scope.socket.off('close', scope.onSocketClose);
    scope.onSocketClose = undefined;
  }
  async function retireScope(scope) {
    detachSocketListener(scope);
    await scope.runtime.close();
  }
  function touchScope(ownerId, scope, nextSocket) {
    if (scope.socket !== nextSocket) {
      const previousSocket = scope.socket;
      detachSocketListener(scope);
      scope.socket = nextSocket;
      scope.socketClosed = false;
      if (previousSocket) scope.runtime.aiAssistant?.cancelSocketJobs?.(previousSocket, { includeDurable: true });
      if (typeof nextSocket?.once === 'function' && typeof nextSocket?.off === 'function') {
        scope.onSocketClose = () => {
          scope.onSocketClose = undefined;
          scope.socketClosed = true;
          scope.runtime.aiAssistant?.cancelSocketJobs?.(nextSocket, { includeDurable: true });
        };
        nextSocket.once('close', scope.onSocketClose);
      }
    }
    scopes.delete(ownerId);
    scopes.set(ownerId, scope);
    return scope;
  }
  const isScopeSocketActive = (ownerId, scope, current, socket) => scopes.get(ownerId) === scope
    && scope.socket === socket && !scope.socketClosed && (socket?.readyState ?? 1) === 1 && isCurrent(current, socket);
  async function pruneIdle(maxSize, protectedOwner) {
    while (scopes.size > maxSize) {
      const oldestIdle = [...scopes].find(([ownerId, scope]) => ownerId !== protectedOwner && !scope.runtime.hasActiveWork());
      if (!oldestIdle) break; // Active namespaces may temporarily exceed the limit.
      const [ownerId, scope] = oldestIdle;
      scopes.delete(ownerId);
      await retireScope(scope);
    }
  }
  async function serviceForOwner(current, socket) {
    const { agentId, ownerId } = current;
    if (cacheIdentity && !sameAgent(cacheIdentity, readIdentity(ownerId))) await retireAll();
    assertCurrent(current, socket);
    const cached = scopes.get(ownerId);
    await pruneIdle(cached ? MAX_NAMESPACES : MAX_NAMESPACES - 1, ownerId);
    assertCurrent(current, socket);
    if (cached) return touchScope(ownerId, cached, socket);
    const scope = { versionStreams: new Map() };
    const streamKey = ({ creationId, bindingRevision, filePath, versionId }) => JSON.stringify([creationId, bindingRevision, filePath, versionId]);
    scope.listVersionStreams = (result, payload) => (result?.versions || []).flatMap(version => {
      if (version.status !== 'running') return [];
      const snapshot = scope.versionStreams.get(streamKey({ ...payload,
        bindingRevision: result.bindingRevision || payload.expectedBindingRevision, filePath: version.filePath, versionId: version.id }));
      if (!snapshot) return [];
      const { bytes, ...preview } = snapshot;
      return [preview];
    });
    scope.runtime = await createService({ ...storageOptions(current),
      emitEvent: event => {
        const { _targetClientId: targetClientId, ...body } = event;
        if (body.type === 'doc_version_delta') {
          const key = streamKey(body);
          const previous = body.seq === 1 ? null : scope.versionStreams.get(key);
          const delta = body.delta || '';
          const bytes = (previous?.bytes || 0) + Buffer.byteLength(delta);
          if ((body.seq === 1 || previous?.lastSeq === body.seq - 1) && bytes <= LIMITS.docVersionBytes) {
            scope.versionStreams.delete(key);
            while (scope.versionStreams.size >= LIMITS.docVersionMaxConcurrentRuns) {
              scope.versionStreams.delete(scope.versionStreams.keys().next().value);
            }
            scope.versionStreams.set(key, { versionId: body.versionId, batchId: body.batchId,
              lastSeq: body.seq, text: (previous?.text || '') + delta, bytes, phase: body.phase,
              continuationRound: body.continuationRound || 0 });
          }
        } else if (body.type === 'doc_versions_changed' && body.action === 'settled') {
          scope.versionStreams.delete(streamKey(body));
        }
        const eventSocket = scope.socket;
        const isCurrentEvent = () => isScopeSocketActive(ownerId, scope, current, eventSocket);
        if (isCurrentEvent()) {
          const privateEvent = PRIVATE_AI_EVENT_TYPES.has(body.type)
            || (body.type === 'doc_version_delta' && !context.serverCapabilities?.has('session_creation_doc_versions'));
          if (privateEvent && !validTargetClientId(targetClientId)) return;
          return send({ type: 'creation_event', ownerId, ...(privateEvent ? { targetClientId } : {}), event: body }, { isCurrent: isCurrentEvent });
        }
      },
      mediaUrlFor: (creationId, mediaKind, mediaId) =>
        `/api/yeaft/creations/${encodeURIComponent(agentId)}/${safeId(creationId)}/media/${mediaKind}/${safeId(mediaId)}`,
    });
    cacheIdentity = current;
    scopes.set(ownerId, scope);
    if (!isCurrent(current, socket)) {
      if (!sameAgent(current, readIdentity(ownerId))) await retireAll();
      else {
        scopes.delete(ownerId);
        await retireScope(scope);
      }
      fail('INVALID_STATE', 'Agent storage identity changed');
    }
    return touchScope(ownerId, scope, socket);
  }
  function correlation(msg) {
    return typeof msg.requestId === 'string' && msg.requestId.length > 0 && msg.requestId.length <= 128 ? msg.requestId : null;
  }
  const bridge = {
    hasActiveWork: () => [...scopes.values()].some(scope => scope.runtime.hasActiveWork()),
    cancelSocketJobs(socket) {
      for (const { runtime } of scopes.values()) runtime.aiAssistant?.cancelSocketJobs?.(socket, { includeDurable: true });
    },
    // Keep approval writes and lock changes in the very same owner queue.
    // Called after path resolution, before entering the per-file save lock.
    async withWritingLocks(msg, absolutePath, save) {
      const { _requestUserId: ownerId, creationId, expectedBindingRevision, expectedWritingLocks } = msg;
      if (!validOwner(ownerId) || !Array.isArray(expectedWritingLocks) || !expectedWritingLocks.every(id => typeof id === 'string')) {
        fail('INVALID_REQUEST', 'Invalid writing lock guard');
      }
      const current = readIdentity(ownerId), socket = context.ws;
      return serialize(async () => {
        const scope = await serviceForOwner(current, socket);
        const binding = scope.runtime.store.resolveWorkspaceBinding(creationId);
        if (!binding || binding.bindingRevision !== expectedBindingRevision) fail('FILE_CONFLICT', 'Writing workspace changed');
        const filePath = relative(binding.rootDir, absolutePath).split(sep).join('/');
        const { state } = scope.runtime.store.writingState(creationId, { filePath, expectedBindingRevision }, false);
        const locks = state?.locks || [];
        // Unlocking after approval only relaxes the constraints. New locks
        // always get fresh IDs, so additions/replacements still stop the save.
        const approved = new Set(expectedWritingLocks);
        if (locks.some(lock => lock.conflict || !approved.has(lock.id))) {
          fail('WRITING_LOCK_CONFLICT', 'Writing locks have changed; the draft has not been saved');
        }
        return save();
      });
    },
    async resolveWorkspaceBinding(ownerId, creationId) {
      if (!validOwner(ownerId)) return null;
      try {
        safeId(creationId);
        const current = readIdentity(ownerId);
        const socket = context.ws;
        return await serialize(async () => {
          assertCurrent(current, socket);
          if (context.creationBridge !== bridge) return null;
          const cached = cacheIdentity && sameAgent(cacheIdentity, current) && scopes.get(ownerId);
          if (cached) return cached.runtime.store.resolveWorkspaceBinding(creationId);
          // File operations after restart must not create namespaces or recover runs.
          const { createCreationStore } = await import('./store.js');
          assertCurrent(current, socket);
          if (context.creationBridge !== bridge) return null;
          const store = createCreationStore({ ...storageOptions(current), readOnly: true });
          try { return store.resolveWorkspaceBinding(creationId); }
          finally { store.close(); }
        });
      } catch { return null; }
    },
    async resolveWorkspaceRoot(ownerId, creationId) {
      return (await bridge.resolveWorkspaceBinding(ownerId, creationId))?.rootDir ?? null;
    },
    async resolveCreationForSession(ownerId, { sessionId = null, workDir = null } = {}) {
      if (!validOwner(ownerId)) return null;
      try {
        const current = readIdentity(ownerId);
        const socket = context.ws;
        return await serialize(async () => {
          assertCurrent(current, socket);
          if (context.creationBridge !== bridge) return null;
          const cached = cacheIdentity && sameAgent(cacheIdentity, current) && scopes.get(ownerId);
          if (cached) return cached.runtime.store.findBySessionId(sessionId, { workDir })?.creation ?? null;
          const { createCreationStore } = await import('./store.js');
          assertCurrent(current, socket);
          if (context.creationBridge !== bridge) return null;
          const store = createCreationStore({ ...storageOptions(current), readOnly: true });
          try { return store.findBySessionId(sessionId, { workDir })?.creation ?? null; }
          finally { store.close(); }
        });
      } catch { return null; }
    },
    async runForSession(ownerId, {
      targetClientId, grantId, authorizationSocket, sessionId, workDir, creationId, bindingRevision,
    } = {}, op, payload = {}) {
      const SESSION_ALLOWED_OPS = new Set([
        'list_doc_versions', 'get_doc_version', 'create_doc_version',
        'generate_doc_versions', 'continue_doc_version', 'cancel_doc_version',
        'list_doc_version_presets', 'save_doc_version_preset', 'delete_doc_version_preset',
      ]);
      if (!validOwner(ownerId)) fail('INVALID_REQUEST', 'Creations session operation requires authenticated ownership');
      if (!SESSION_ALLOWED_OPS.has(op)) fail('UNSUPPORTED', `Operation "${op}" is not available from session tools`);
      if (!validTargetClientId(targetClientId) || !validTargetClientId(grantId)) {
        fail('INVALID_REQUEST', 'Creation Session operation requires a current authorization');
      }
      const originSocket = authorizationSocket;
      const isGrantActive = () => !closed && context.ws === originSocket && originSocket?.readyState === 1
        && !isGrantRevoked(ownerId, grantId) && !isClientRevoked(ownerId, targetClientId);
      if (!isGrantActive()) fail('STALE', 'Creation access grant was revoked');
      const current = readIdentity(ownerId);
      return serialize(async () => {
        if (!isGrantActive()) fail('STALE', 'Creation access grant was revoked');
        const scope = await serviceForOwner(current, originSocket);
        if (closed || !isGrantActive()) fail('STALE', 'Creation access grant was revoked');
        // Link changes do not always bump the workspace revision. Resolve
        // again inside the same queue slot as the operation, before dispatch.
        const linked = scope.runtime.store.findBySessionId(sessionId, { workDir })?.creation;
        const currentBinding = linked?.workspaceBindingRevision ?? linked?.incarnation ?? linked?.createdAt;
        if (!linked || linked.id !== creationId || currentBinding !== bindingRevision) {
          fail('STALE', 'The Session’s linked Creation or workspace changed');
        }
        if (payload.creationId != null && payload.creationId !== creationId) fail('INVALID_REQUEST', 'Creation does not match the Session link');
        return scope.runtime.request({
          op,
          payload,
          meta: {
            ownerId,
            targetClientId,
            grantId,
            originSocket,
            triggeredBy: 'session',
            isGrantActive,
            isOriginActive: () => isScopeSocketActive(ownerId, scope, current, originSocket),
          },
        });
      });
    },
    async waitForSessionVersionJobs(ownerId, versionIds = [], signal = null) {
      if (!validOwner(ownerId) || !Array.isArray(versionIds) || versionIds.length === 0) return;
      const current = readIdentity(ownerId);
      const cached = !closed && cacheIdentity && sameAgent(cacheIdentity, current) && scopes.get(ownerId);
      if (!cached) return;
      const promises = versionIds.map(id => cached.runtime.aiAssistant?.waitForJob?.(id)).filter(Boolean);
      if (promises.length === 0) return;
      const all = Promise.allSettled(promises);
      if (!signal) {
        await all;
        return;
      }
      if (signal.aborted) return;
      let onAbort;
      try {
        await Promise.race([
          all,
          new Promise(resolve => {
            onAbort = () => resolve();
            signal.addEventListener('abort', onAbort, { once: true });
          }),
        ]);
      } finally {
        if (onAbort) signal.removeEventListener('abort', onAbort);
      }
    },
    async getSessionModelCatalog(ownerId) {
      if (!validOwner(ownerId)) return [];
      const originSocket = context.ws;
      const current = readIdentity(ownerId);
      return serialize(async () => {
        const scope = await serviceForOwner(current, originSocket);
        if (closed) return [];
        const configured = await scope.runtime.aiAssistant?.getAdapter?.({});
        return Array.isArray(configured?.config?.availableModels) ? configured.config.availableModels : [];
      });
    },
    async request(msg) {
      if (msg?.type !== 'creation_request') return false;
      const response = { type: 'creation_response', requestId: correlation(msg), op: typeof msg.op === 'string' ? msg.op : '' };
      const originSocket = context.ws;
      try {
        if (!response.requestId || !validOwner(msg.ownerId)) {
          fail('INVALID_REQUEST', 'Creations request requires authenticated ownership');
        }
        const { ownerId, targetClientId, grantId } = msg;
        if ((targetClientId !== undefined || (response.op === 'cancel_client_ai_jobs' && !msg.payload?.grantId)) && !validTargetClientId(targetClientId)) {
          fail('INVALID_REQUEST', 'Invalid target client identifier');
        }
        const rawGrantId = grantId ?? msg.payload?.grantId;
        if (rawGrantId !== undefined && !validTargetClientId(rawGrantId)) fail('INVALID_REQUEST', 'Invalid grant identifier');
        const safeGrantId = rawGrantId;
        const cancelledTarget = safeGrantId ? undefined : targetClientId;
        const { op } = response;
        const current = readIdentity(ownerId);
        let earlyCancelled = 0;
        if (op === 'cancel_client_ai_jobs') {
          const reason = msg.payload?.reason === 'disconnect' ? 'disconnect' : 'revoked';
          if (cancelledTarget) recordClientCancellation(originSocket, ownerId, cancelledTarget);
          if (reason !== 'disconnect') {
            if (cancelledTarget) recordTimedTombstone(revokedClients, clientKey(ownerId, cancelledTarget), REVOKED_GRANT_TTL_MS, MAX_REVOKED_GRANTS);
            if (safeGrantId) recordTimedTombstone(revokedGrants, grantKey(ownerId, safeGrantId), REVOKED_GRANT_TTL_MS, MAX_REVOKED_GRANTS);
          }
          // Synchronously abort matching jobs in any already-cached runtime so
          // an active review or durable generation cannot commit while the serialized queue is busy.
          const cached = !closed && cacheIdentity && sameAgent(cacheIdentity, current) && scopes.get(ownerId);
          if (cached) earlyCancelled = cached.runtime.aiAssistant?.cancelClientJobs?.(cancelledTarget, { reason, grantId: safeGrantId })?.cancelledCount || 0;
        }
        const isGrantActive = () => !closed && context.ws === originSocket && originSocket?.readyState !== 3
          && (!safeGrantId || !isGrantRevoked(ownerId, safeGrantId))
          && (!targetClientId || !isClientRevoked(ownerId, targetClientId));
        const checkClient = () => {
          if (op === 'inline_edit' || op === 'review_document' || op === 'reading_qa' || op === 'generate_doc_versions' || op === 'continue_doc_version') {
            if (isClientCancelled(originSocket, ownerId, targetClientId) || !isGrantActive()) {
              fail('STALE', 'Client connection was cancelled');
            }
          }
        };
        checkClient();
        response.data = await serialize(async () => {
          if (op === 'cancel_client_ai_jobs') {
            assertCurrent(current, originSocket);
            const scope = cacheIdentity && sameAgent(cacheIdentity, current) && scopes.get(ownerId);
            const queued = scope ? scope.runtime.request({ op, payload: { reason: msg.payload?.reason }, meta: { targetClientId: cancelledTarget, grantId: safeGrantId, originSocket } })
              : { cancelledCount: 0 };
            return { cancelledCount: earlyCancelled + (queued?.cancelledCount || 0) };
          }
          checkClient();
          const scope = await serviceForOwner(current, originSocket);
          if (closed) fail('INVALID_STATE', 'Creations is closed');
          checkClient(); // Cancellation may arrive while the namespace is opening.
          const payload = msg.payload ?? {};
          const result = await scope.runtime.request({ op, payload,
            meta: { ownerId, targetClientId, originSocket,
              ...(safeGrantId ? { grantId: safeGrantId } : {}),
              isGrantActive,
              ...(op === 'inline_edit' ? { modelSessionId: msg.modelSessionId } : {}),
              isOriginActive: () => isScopeSocketActive(ownerId, scope, current, originSocket),
            } });
          return op === 'list_doc_versions' && payload.scope !== 'archived'
            ? { ...result, streams: scope.listVersionStreams(result, payload) }
            : result;
        });
        response.ok = true;
      } catch (error) { Object.assign(response, { ok: false, ...safeError(error) }); }
      if (context.ws === originSocket) await send(response);
      return true;
    },
    async mediaRead(msg) {
      if (msg?.type !== 'creation_media_read') return false;
      const requestId = correlation(msg);
      const socket = context.ws;
      let response;
      try {
        if (!requestId || !validOwner(msg.ownerId)) fail('INVALID_REQUEST', 'Creations media request requires authenticated ownership');
        const current = readIdentity(msg.ownerId);
        response = await serialize(async () => {
          assertCurrent(current, socket);
          const { ownerId } = current;
          const cached = cacheIdentity && sameAgent(cacheIdentity, current) && scopes.get(ownerId);
          if (cached) return touchScope(ownerId, cached, socket).runtime.handleMediaRead(msg);
          // Media pulls must not recover runs, create namespaces, or evict cached runtimes.
          const { createCreationStore } = await import('./store.js');
          assertCurrent(current, socket);
          const store = createCreationStore({ ...storageOptions(current), readOnly: true });
          try { return readMediaChunk(store, msg); }
          finally { store.close(); }
        });
      } catch (error) { response = { type: 'creation_media_chunk', requestId, ok: false, ...safeError(error) }; }
      if (context.ws === socket) await send(response);
      return true;
    },
    async close() {
      closed = true;
      if (context.creationBridge === bridge) delete context.creationBridge;
      await serialize(retireAll);
    },
  };
  context.creationBridge = bridge;
  return bridge;
}

/** Resolve an Agent-recorded workspace binding for the Server-authenticated owner only. */
export async function resolveCreationWorkspaceBinding(ownerId, creationId, { context = ctx } = {}) {
  return (await context?.creationBridge?.resolveWorkspaceBinding(ownerId, creationId)) ?? null;
}

export async function resolveCreationWorkspaceRoot(ownerId, creationId, options) {
  return (await resolveCreationWorkspaceBinding(ownerId, creationId, options))?.rootDir ?? null;
}

export async function resolveCreationForSession(ownerId, sessionInfo, { context = ctx } = {}) {
  return (await context?.creationBridge?.resolveCreationForSession(ownerId, sessionInfo)) ?? null;
}

export async function runCreationSessionOp(ownerId, sessionMeta, op, payload, { context = ctx } = {}) {
  if (!context?.creationBridge?.runForSession) {
    fail('INVALID_STATE', 'Creations bridge is unavailable');
  }
  return context.creationBridge.runForSession(ownerId, sessionMeta, op, payload);
}

export async function waitForCreationSessionJobs(ownerId, versionIds, signal, { context = ctx } = {}) {
  return context?.creationBridge?.waitForSessionVersionJobs?.(ownerId, versionIds, signal);
}

export async function getCreationSessionModelCatalog(ownerId, { context = ctx } = {}) {
  return (await context?.creationBridge?.getSessionModelCatalog?.(ownerId)) ?? [];
}

const bridge = createCreationBridge();
export const handleCreationRequest = msg => dispatchUpgradeGuardedWork(() => bridge.request(msg), () => sendToServer({
  type: 'creation_response', requestId: msg.requestId, op: msg.op, ok: false, errorCode: 'busy', error: UPGRADE_ADMISSION_ERROR,
}));
export const handleCreationMediaRead = msg => bridge.mediaRead(msg);
export const cancelCreationsForSocket = socket => ctx.creationBridge?.cancelSocketJobs?.(socket);
export const shutdownCreations = () => bridge.close();
