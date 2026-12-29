import { randomUUID } from 'node:crypto';
import { CONFIG } from '../config.js';
import { agents, pendingFiles } from '../context.js';
import { isClientSessionValid, resolveAuthoritativeClientRole } from '../auth/client-session.js';
import { isTokenRevoked } from '../auth/token.js';
import { MAX_CREATION_IN_FLIGHT_BYTES, MAX_CREATION_IN_FLIGHT_BYTES_PER_USER, validateCreationAttachments } from '../creation-attachment-policy.js';
import { userDb } from '../database.js';
import { yeaftSessionDb } from '../db/yeaft-session-db.js';
import { resolveAgentAccessError, sendToAgent, sendToWebClient } from '../ws-utils.js';

const OPS = new Set([
  'get_writing_state', 'set_writing_state',
  'list_creations', 'create_creation', 'get_creation', 'update_creation', 'delete_creation', 'ensure_workspace', 'find_by_folder',
  'add_sources', 'import_source_folder', 'get_source', 'delete_source', 'upsert_canon', 'get_canon', 'delete_canon',
  'create_node', 'get_node', 'update_node', 'reorder_nodes', 'delete_node', 'restore_revision',
  'list_proposals', 'get_proposal', 'resolve_proposal', 'get_thread', 'send_message', 'start_batch_run', 'control_run', 'export_creation',
  'inline_edit', 'review_document', 'reading_qa', 'cancel_ai_job', 'get_doc_states', 'set_doc_state', 'get_doc_review', 'update_review_annotation',
  'list_doc_versions', 'get_doc_version', 'create_doc_version', 'delete_doc_version', 'generate_doc_versions', 'continue_doc_version', 'cancel_doc_version', 'apply_doc_version',
  'list_doc_version_presets', 'save_doc_version_preset', 'delete_doc_version_preset',
]);
const DOC_VERSION_OPS = new Set([
  'get_writing_state', 'set_writing_state',
  'list_doc_versions', 'get_doc_version', 'create_doc_version', 'delete_doc_version', 'generate_doc_versions', 'continue_doc_version', 'cancel_doc_version', 'apply_doc_version',
  'list_doc_version_presets', 'save_doc_version_preset', 'delete_doc_version_preset',
]);
const ENHANCED_DOC_VERSION_OPS = new Set([
  'continue_doc_version', 'cancel_doc_version', 'list_doc_version_presets', 'save_doc_version_preset', 'delete_doc_version_preset',
]);
const ENHANCED_GENERATE_KEYS = new Set([
  'referenceFiles', 'referenceAttachments', 'selectionText', 'presetName', 'useRememberedReferences',
]);
const DURABLE_DOC_VERSION_OPS = new Set(['generate_doc_versions', 'continue_doc_version']);
const MAX_DURABLE_GRANTS = 4096;
const DOC_VERSION_MAX_PAYLOAD_BYTES = 8 * 1024 * 1024;
// Bound the serialized request (including worst-case JSON escaping of valid fields).
const COMMENT_REVIEW_MAX_PAYLOAD_BYTES = 5 * 1024 * 1024;
const DOC_VERSION_ALLOWED_KEYS = Object.freeze({
  get_writing_state: new Set(['creationId', 'expectedBindingRevision', 'filePath']),
  set_writing_state: new Set(['creationId', 'expectedBindingRevision', 'filePath', 'revision', 'state']),
  list_doc_versions: new Set(['creationId', 'expectedBindingRevision', 'scope', 'filePath', 'cursor', 'limit', 'checkApplyId']),
  get_doc_version: new Set(['creationId', 'expectedBindingRevision', 'bindingRevision', 'filePath', 'versionId']),
  create_doc_version: new Set(['creationId', 'expectedBindingRevision', 'filePath', 'versionId', 'label', 'note', 'content', 'source']),
  delete_doc_version: new Set(['creationId', 'expectedBindingRevision', 'bindingRevision', 'filePath', 'versionId']),
  generate_doc_versions: new Set([
    'creationId', 'expectedBindingRevision', 'filePath', 'batchId', 'mode', 'prompt',
    'baseContent', 'selectionStart', 'selectionEnd', 'selectionText', 'outline',
    'extraContext', 'referenceFiles', 'referenceAttachments', 'useRememberedReferences',
    'models', 'presetName', 'locale', 'category',
  ]),
  continue_doc_version: new Set(['creationId', 'expectedBindingRevision', 'filePath', 'versionId', 'batchId', 'locale']),
  cancel_doc_version: new Set(['creationId', 'expectedBindingRevision', 'filePath', 'versionId']),
  apply_doc_version: new Set([
    'creationId', 'expectedBindingRevision', 'filePath', 'versionId',
    'expectedMtimeMs', 'expectedSize', 'expectedContentHash', 'draftContent',
    'diskBackupLabel', 'draftBackupLabel', 'applyId',
  ]),
  list_doc_version_presets: new Set(['creationId', 'expectedBindingRevision']),
  save_doc_version_preset: new Set(['presetId', 'id', 'name', 'models', 'isDefault']),
  delete_doc_version_preset: new Set(['presetId', 'id']),
});
const clientRelayIds = new WeakMap();
export function getClientRelayId(client) {
  let id = clientRelayIds.get(client);
  if (!id) clientRelayIds.set(client, id = randomUUID());
  return id;
}

export const hasClientRelayId = (client, id) => typeof id === 'string' && id.length > 0 && clientRelayIds.get(client) === id;

const AI_START_OPS = new Set(['inline_edit', 'review_document', 'reading_qa', 'generate_doc_versions', 'continue_doc_version']);
const UPLOAD_OPS = new Set(['create_creation', 'add_sources', 'send_message']);
const MAX_PENDING_PER_CLIENT = 32;
const MAX_PENDING = 1024;
const MAX_AGENT_BUFFERED_BYTES = 16 * 1024 * 1024;

/** Keep browser correlations private and bind each request to the exact Agent connection. */
export function createCreationRelay({
  agentMap = agents, send = (client, message, options) => sendToWebClient(client, message, options),
  forward = (agent, message, options) => sendToAgent(agent, message, options),
  accessError = (...args) => resolveAgentAccessError(...args),
  isActive = id => userDb.isActive(id),
  getUser = typeof userDb?.get === 'function' ? id => userDb.get(id) : null,
  skipAuth = () => CONFIG.skipAuth,
  timeoutMs = 45_000, uploads = pendingFiles, uploadTtlMs = CONFIG.fileCleanupInterval ?? 600_000, now = Date.now,
} = {}) {
  const pending = new Map();
  const counts = new Map();
  const bytesByUser = new Map();
  const aiClientAgents = new Map();
  const durableGrants = new Map();
  const closedClients = new WeakSet();
  let aiSessionCheck;
  let inFlightBytes = 0;
  const authenticated = client => isClientSessionValid(client, { skipAuth: skipAuth(), isActive, getUser });
  const active = client => !closedClients.has(client) && authenticated(client);
  const effectiveRole = (client, { strict = false } = {}) => resolveAuthoritativeClientRole(
    client, { skipAuth: skipAuth(), getUser, strict },
  );
  const hasDocVersionRole = client => {
    if (skipAuth()) return true;
    const role = effectiveRole(client, { strict: true });
    return role === 'admin' || role === 'pro';
  };
  function stopAiSessionCheckIfIdle() {
    if (aiClientAgents.size || durableGrants.size) return;
    clearInterval(aiSessionCheck);
    aiSessionCheck = undefined;
  }
  function dispatchRevokeGrant(entry) {
    const shouldSend = () => agentMap.get(entry.agentId) === entry.agent;
    if (!shouldSend()) return;
    try {
      Promise.resolve(forward(entry.agent, {
        type: 'creation_request',
        requestId: randomUUID(),
        op: 'cancel_client_ai_jobs',
        payload: {
          ...(entry.targetClientId ? { targetClientId: entry.targetClientId } : {}),
          grantId: entry.grantId,
        },
        ownerId: entry.ownerId,
        ...(entry.targetClientId ? { targetClientId: entry.targetClientId } : {}),
        grantId: entry.grantId,
      }, { shouldSend })).catch(() => {});
    } catch { /* cancellation is best effort */ }
  }
  function isDurableGrantValid(entry) {
    if (skipAuth()) return true;
    if (entry.authToken && (entry.authExpiresAt <= now()
        || isTokenRevoked(entry.authToken, entry.authSessionId, entry.authIssuedAt))) return false;
    if (!entry.userId || !isActive(entry.userId)) return false;
    const role = effectiveRole(entry, { strict: true });
    return (role === 'admin' || role === 'pro') && !accessError(entry.agentId, entry.userId, role);
  }
  function ensureAiSessionCheckTimer() {
    if (aiSessionCheck) return;
    aiSessionCheck = setInterval(() => {
      for (const trackedClient of aiClientAgents.keys()) {
        const trackedBindings = aiClientAgents.get(trackedClient);
        if (!active(trackedClient)) {
          revokeClientCreationJobs(trackedClient, 'revoked');
          continue;
        }
        if (!trackedBindings) continue;
        const role = effectiveRole(trackedClient);
        for (const [trackedAgentId, info] of trackedBindings) {
          const roleBlocked = info.requiresWorkbenchRole && !skipAuth() && role !== 'admin' && role !== 'pro';
          if (roleBlocked || accessError(trackedAgentId, trackedClient.userId, role)) {
            trackedBindings.delete(trackedAgentId);
            if (!trackedBindings.size) aiClientAgents.delete(trackedClient);
            const shouldSend = () => agentMap.get(trackedAgentId) === info.agent;
            if (shouldSend()) {
              try {
                Promise.resolve(forward(info.agent, {
                  type: 'creation_request', requestId: randomUUID(), op: 'cancel_client_ai_jobs',
                  payload: { targetClientId: info.targetClientId }, ownerId: info.ownerId, targetClientId: info.targetClientId,
                }, { shouldSend })).catch(() => {});
              } catch { /* cancellation is best effort */ }
            }
          }
        }
      }
      for (const [key, entry] of durableGrants) {
        if (agentMap.get(entry.agentId) !== entry.agent) {
          durableGrants.delete(key);
          continue;
        }
        if (!isDurableGrantValid(entry)) {
          durableGrants.delete(key);
          dispatchRevokeGrant(entry);
        }
      }
      stopAiSessionCheckIfIdle();
    }, 1000);
    aiSessionCheck.unref?.();
  }
  function registerDurableGrant(client, agentId, agent, { ownerId, targetClientId }) {
    const key = JSON.stringify([agentId, targetClientId]);
    const existing = durableGrants.get(key);
    if (existing?.agent === agent && existing.ownerId === ownerId && existing.authToken === (client.authToken || null)) {
      return existing.grantId;
    }
    const grantId = randomUUID();
    if (skipAuth()) return grantId;
    if (!existing && durableGrants.size >= MAX_DURABLE_GRANTS) return null;
    if (existing) dispatchRevokeGrant(existing);
    durableGrants.set(key, {
      grantId,
      agentId,
      agent,
      ownerId,
      userId: client.userId,
      role: client.role,
      authToken: client.authToken || null,
      authSessionId: client.authSessionId,
      authIssuedAt: client.authIssuedAt,
      authExpiresAt: client.authExpiresAt,
      targetClientId,
    });
    ensureAiSessionCheckTimer();
    return grantId;
  }
  function revokeClientCreationJobs(client, reason = 'revoked') {
    const bindings = aiClientAgents.get(client);
    if (bindings) {
      aiClientAgents.delete(client);
      for (const [agentId, { agent, ownerId, targetClientId }] of bindings) {
        const shouldSend = () => agentMap.get(agentId) === agent;
        if (!shouldSend()) continue;
        try {
          Promise.resolve(forward(agent, { type: 'creation_request', requestId: randomUUID(), op: 'cancel_client_ai_jobs',
            payload: { targetClientId, ...(reason === 'disconnect' ? { reason: 'disconnect' } : {}) }, ownerId, targetClientId }, { shouldSend })).catch(() => {});
        } catch { /* cancellation is best effort */ }
      }
    }
    // On security revocation (NOT transient tab disconnect), also revoke durable & session grants
    // associated with this client immediately.
    if (reason !== 'disconnect') {
      const clientRelayId = clientRelayIds.get(client);
      for (const [key, entry] of durableGrants) {
        const matchesClient = (clientRelayId && entry.targetClientId === clientRelayId)
          || (client?.authToken && entry.authToken === client.authToken);
        if (matchesClient) {
          durableGrants.delete(key);
          dispatchRevokeGrant(entry);
        }
      }
    }
    stopAiSessionCheckIfIdle();
  }
  function trackAiClient(client, agentId, binding) {
    let bindings = aiClientAgents.get(client);
    if (!bindings) aiClientAgents.set(client, bindings = new Map());
    const prev = bindings.get(agentId);
    const sameAgent = prev && prev.agent === binding.agent;
    bindings.set(agentId, {
      ...binding,
      requiresWorkbenchRole: Boolean((sameAgent && prev.requiresWorkbenchRole) || binding.requiresWorkbenchRole),
    });
    ensureAiSessionCheckTimer();
  }
  const reply = (client, agentId, requestId, op, value, options) => send(
    client, { type: 'creation_response', agentId, requestId, op, ...value }, options,
  );
  function forget(id) {
    const row = pending.get(id);
    if (!row) return false;
    clearTimeout(row.timer);
    pending.delete(id);
    if (row.client) {
      const remaining = (counts.get(row.client) || 1) - 1;
      if (remaining > 0) counts.set(row.client, remaining);
      else counts.delete(row.client);
    }
    if (row.uploadBytes) {
      inFlightBytes -= row.uploadBytes;
      const userBytes = bytesByUser.get(row.userKey) - row.uploadBytes;
      if (userBytes) bytesByUser.set(row.userKey, userBytes);
      else bytesByUser.delete(row.userKey);
    }
    return true;
  }

  return {
    async request(client, msg) {
      if (msg?.type !== 'creation_request') return false;
      const agentId = typeof msg.agentId === 'string' ? msg.agentId : '';
      const browserRequestId = typeof msg.requestId === 'string' && msg.requestId.length <= 128 ? msg.requestId : null;
      const op = typeof msg.op === 'string' ? msg.op : '';
      const reject = (errorCode, error) => reply(client, agentId, browserRequestId, op, { ok: false, error, errorCode });
      if (!active(client)) {
        if (!closedClients.has(client)) revokeClientCreationJobs(client);
        if (client?.authenticated) await reject('forbidden', 'Authentication required');
        return true;
      }
      if (!agentId || !browserRequestId || !OPS.has(op)) {
        await reject('invalid_request', 'Invalid Creation request');
        return true;
      }
      const error = accessError(agentId, client.userId, effectiveRole(client));
      const agent = agentMap.get(agentId);
      if (error || !agent) {
        await reject(error === 'Agent access denied' ? 'forbidden' : 'offline', error || 'Agent not found or offline');
        return true;
      }
      if (!agent.capabilities?.includes('creations')) {
        await reject('unsupported_capability', 'Agent does not support Creations');
        return true;
      }
      const writingJob = op === 'inline_edit' && msg.payload?.writing !== undefined;
      const commentReview = (writingJob && msg.payload.writing?.mode === 'commentReview')
        || (op === 'review_document' && msg.payload?.authorReview !== undefined);
      const needsRole = DOC_VERSION_OPS.has(op) || writingJob || commentReview;
      if ((op === 'get_writing_state' || op === 'set_writing_state' || writingJob)
        && !agent.capabilities?.includes('creation_inline_writing')) {
        await reject('unsupported_capability', 'Agent upgrade required for inline writing');
        return true;
      }
      if (commentReview && !agent.capabilities?.includes('creation_comment_review')) {
        await reject('unsupported_capability', 'Agent upgrade required for comment review');
        return true;
      }
      if (op === 'import_source_folder' && !agent.capabilities?.includes('creation_import_source_folder')) {
        await reject('unsupported_capability', 'Agent does not support importing local source folders');
        return true;
      }
      if (needsRole && !hasDocVersionRole(client)) {
        await reject('forbidden', 'Creation workbench requires pro or admin role');
        return true;
      }
      if (DOC_VERSION_OPS.has(op)) {
        if (!agent.capabilities?.includes('creation_doc_versions')) {
          await reject('unsupported_capability', 'Agent does not support Creation document versions');
          return true;
        }
        if (ENHANCED_DOC_VERSION_OPS.has(op) && !agent.capabilities?.includes('creation_doc_versions_enhanced')) {
          await reject('unsupported_capability', 'Agent upgrade required for enhanced Creation document version features');
          return true;
        }
      }
      if (pending.size >= MAX_PENDING || (counts.get(client) || 0) >= MAX_PENDING_PER_CLIENT) {
        await reject('busy', 'Too many pending Creation requests');
        return true;
      }
      if (agent.ws?.bufferedAmount > MAX_AGENT_BUFFERED_BYTES) {
        await reject('busy', 'Agent send queue is full');
        return true;
      }
      if (msg.payload != null && (typeof msg.payload !== 'object' || Array.isArray(msg.payload))) {
        await reject('invalid_request', 'Invalid Creation payload');
        return true;
      }
      const source = msg.payload ?? {};
      const { files: _clientFiles, modelSessionId, ...payload } = source;
      let payloadBudgetBytes = 0;
      if (DOC_VERSION_OPS.has(op)) {
        const allowedKeys = DOC_VERSION_ALLOWED_KEYS[op];
        for (const key of Object.keys(source)) {
          if (!allowedKeys.has(key)) {
            await reject('invalid_request', `Unexpected field "${key}" in ${op}`);
            return true;
          }
          if (op === 'generate_doc_versions' && ENHANCED_GENERATE_KEYS.has(key)
            && !agent.capabilities?.includes('creation_doc_versions_enhanced')) {
            await reject('unsupported_capability', `Agent upgrade required for "${key}" in ${op}`);
            return true;
          }
        }
      }
      if (DOC_VERSION_OPS.has(op) || commentReview) {
        let serializedBytes = 0;
        try { serializedBytes = Buffer.byteLength(JSON.stringify(payload), 'utf8'); }
        catch {
          await reject('invalid_request', 'Invalid Creation payload');
          return true;
        }
        if (serializedBytes > (commentReview ? COMMENT_REVIEW_MAX_PAYLOAD_BYTES : DOC_VERSION_MAX_PAYLOAD_BYTES)) {
          await reject('limit_exceeded', `${commentReview ? 'Comment review' : 'Document version'} payload exceeds the relay size limit`);
          return true;
        }
        payloadBudgetBytes = serializedBytes;
      }
      if (op === 'inline_edit' && modelSessionId !== undefined) {
        // Model config is readable for existing legacy IDs as well as new
        // session_* IDs; the exact catalog lookup still decides ownership.
        if (typeof modelSessionId !== 'string' || !/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/.test(modelSessionId)) {
          await reject('invalid_request', 'Invalid model Session');
          return true;
        }
        if (!skipAuth() && !yeaftSessionDb.getForAgent(client.userId, agentId, modelSessionId)) {
          await reject('forbidden', 'Model Session is not accessible');
          return true;
        }
      }
      let entries = [];
      let fileIds = [];
      let uploadBytes = 0;
      if (UPLOAD_OPS.has(op)) {
        const result = validateCreationAttachments(client, source, { uploads, skipAuth: skipAuth(), uploadTtlMs, now });
        if (!result.ok) {
          await reject(result.errorCode, result.error);
          return true;
        }
        delete payload.attachments;
        ({ entries, fileIds, totalBytes: uploadBytes } = result);
      }

      const serverRequestId = randomUUID();
      // The Agent echoes this namespace key in events; use the same durable
      // identity as the browser ACL and the HTTP media relay.
      const ownerId = client.userId || client.username || 'local-development';
      const userKey = ownerId;
      const userBytes = bytesByUser.get(userKey) || 0;
      const totalInFlightRequestBytes = uploadBytes + payloadBudgetBytes;
      if (userBytes + totalInFlightRequestBytes > MAX_CREATION_IN_FLIGHT_BYTES_PER_USER
          || inFlightBytes + totalInFlightRequestBytes > MAX_CREATION_IN_FLIGHT_BYTES) {
        await reject('busy', 'Too many Creation attachment bytes in flight');
        return true;
      }
      if (totalInFlightRequestBytes) {
        bytesByUser.set(userKey, userBytes + totalInFlightRequestBytes);
        inFlightBytes += totalInFlightRequestBytes;
      }
      const timer = setTimeout(() => {
        const current = pending.get(serverRequestId);
        if (forget(serverRequestId) && current?.client && active(current.client) && (current.client.userId || ownerId) === userKey) {
          void Promise.resolve().then(() => reject('timeout', 'Creation request timed out; refresh before retrying')).catch(() => {});
        }
      }, timeoutMs);
      timer.unref?.();
      pending.set(serverRequestId, { client, agent, agentId, browserRequestId, op, needsRole, timer, userKey, uploadBytes: totalInFlightRequestBytes, fileIds });
      counts.set(client, (counts.get(client) || 0) + 1);
      const targetClientId = getClientRelayId(client);
      const shouldSend = () => active(client)
        && (!needsRole || hasDocVersionRole(client))
        && !accessError(agentId, client.userId, effectiveRole(client))
        && agentMap.get(agentId) === agent;
      let sent;
      try {
        if (entries.length) payload.files = entries.map(({ name, mimeType, buffer }) => ({
          name, mimeType, data: buffer.toString('base64'), size: buffer.length,
        }));
        let durableGrantId = null;
        if (DURABLE_DOC_VERSION_OPS.has(op) && agent.capabilities?.includes('creation_doc_versions_enhanced')) {
          durableGrantId = registerDurableGrant(client, agentId, agent, { ownerId, targetClientId });
          if (!durableGrantId) {
            forget(serverRequestId);
            await reject('busy', 'Too many active Creation generation authorizations');
            return true;
          }
        }
        if (AI_START_OPS.has(op)) {
          trackAiClient(client, agentId, {
            agent,
            ownerId,
            targetClientId,
            requiresWorkbenchRole: needsRole,
          });
        }
        sent = await forward(agent, { type: 'creation_request', requestId: serverRequestId, op, payload, ownerId, targetClientId,
          ...(durableGrantId ? { grantId: durableGrantId } : {}),
          ...(op === 'inline_edit' && modelSessionId ? { modelSessionId } : {}),
        }, { shouldSend });
      } catch {
        // A thrown transport error does not prove a mutation was never delivered.
        const wasPending = forget(serverRequestId);
        if (!active(client)) {
          if (!closedClients.has(client)) revokeClientCreationJobs(client);
        }
        else if (wasPending) await reject('outcome_unknown', 'Agent delivery could not be confirmed; refresh before retrying');
        return true;
      }
      if (sent === false) {
        const wasPending = forget(serverRequestId);
        if (!active(client)) {
          if (!closedClients.has(client)) revokeClientCreationJobs(client);
        }
        else if (wasPending) {
          if (needsRole && !hasDocVersionRole(client)) await reject('forbidden', 'Creation workbench requires pro or admin role');
          else if (accessError(agentId, client.userId, effectiveRole(client)) === 'Agent access denied') await reject('forbidden', 'Agent access denied');
          else await reject('offline', 'Agent is offline; refresh before retrying');
        }
      }
      return true;
    },
    async response(agentId, agent, msg) {
      if (msg?.type !== 'creation_response') return false;
      const row = pending.get(msg.requestId);
      if (!row || row.agentId !== agentId || row.agent !== agent || agentMap.get(agentId) !== agent) return true;
      forget(msg.requestId);
      // Ingestion succeeded even if the browser disconnected or is no longer authorized to see the reply.
      if (msg.ok === true) {
        for (const fileId of row.fileIds) uploads.delete(fileId);
      }
      if (!row.client) return true;
      const canDeliver = targetClient => {
        if (!active(targetClient)) {
          if (!closedClients.has(targetClient)) revokeClientCreationJobs(targetClient);
          return false;
        }
        if (row.needsRole && !hasDocVersionRole(targetClient)) return false;
        if (accessError(agentId, targetClient.userId, effectiveRole(targetClient, { strict: row.needsRole }))) return false;
        return true;
      };
      if (!canDeliver(row.client)) return true;
      await reply(row.client, row.agentId, row.browserRequestId, row.op, msg.ok === true
        ? { ok: true, data: msg.data }
        : { ok: false,
          error: typeof msg.error === 'string' ? msg.error.slice(0, 500) : 'Creation request failed',
          errorCode: typeof msg.errorCode === 'string' && /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(msg.errorCode) ? msg.errorCode : 'requestFailed',
        }, { shouldSend: canDeliver });
      return true;
    },
    revokeClientCreationJobs,
    registerDurableGrant,
    clearAgent(agentId, agent) {
      for (const [client, bindings] of aiClientAgents) {
        if (bindings.get(agentId)?.agent !== agent) continue;
        bindings.delete(agentId);
        if (!bindings.size) aiClientAgents.delete(client);
      }
      for (const [key, entry] of durableGrants) {
        if (entry.agentId === agentId && entry.agent === agent) durableGrants.delete(key);
      }
      stopAiSessionCheckIfIdle();
      for (const [id, row] of pending) {
        if (row.agentId !== agentId || row.agent !== agent || !forget(id) || !row.client || !active(row.client)) continue;
        void Promise.resolve().then(() => reply(row.client, agentId, row.browserRequestId, row.op, {
          ok: false, errorCode: 'outcome_unknown', error: 'Agent disconnected; refresh before retrying',
        })).catch(() => {});
      }
    },
    clearClient(client) {
      closedClients.add(client);
      revokeClientCreationJobs(client, 'disconnect');
      for (const [id, row] of pending) {
        if (row.client !== client) continue;
        if (row.fileIds?.length) {
          // Detach browser delivery and release in-flight relay budget, while retaining the
          // ingestion correlation until the Agent responds or times out so successful uploads
          // still release staged intake quota immediately.
          row.client = null;
          counts.delete(client);
          if (row.uploadBytes) {
            inFlightBytes -= row.uploadBytes;
            const userBytes = bytesByUser.get(row.userKey) - row.uploadBytes;
            if (userBytes) bytesByUser.set(row.userKey, userBytes);
            else bytesByUser.delete(row.userKey);
            row.uploadBytes = 0;
          }
        } else {
          forget(id);
        }
      }
    },
    close() {
      for (const id of pending.keys()) forget(id);
      aiClientAgents.clear();
      durableGrants.clear();
      stopAiSessionCheckIfIdle();
    },
  };
}

const relay = createCreationRelay();
export const handleClientCreation = (client, msg) => relay.request(client, msg);
export const deliverCreationResponse = (agentId, agent, msg) => relay.response(agentId, agent, msg);
export const revokeClientCreationJobs = client => relay.revokeClientCreationJobs(client);
export const clearCreationRequestsForClient = client => relay.clearClient(client);
export const clearCreationRequestsForAgent = (agentId, agent) => relay.clearAgent(agentId, agent);

// Session send and retry share the same live authorization. A retry never
// inherits the role or the relay identity stored with the failed turn.
export function canAuthorizeSessionCreationDocVersions(client, agentId, agent) {
  if (agents.get(agentId) !== agent || !agent?.capabilities?.includes('creation_doc_versions_enhanced')
      || !isClientSessionValid(client)) return false;
  const role = resolveAuthoritativeClientRole(client, { strict: true });
  return (CONFIG.skipAuth || role === 'admin' || role === 'pro') && !resolveAgentAccessError(agentId, client.userId, role);
}

export function authorizeSessionCreationDocVersions(client, agentId, agent) {
  if (!canAuthorizeSessionCreationDocVersions(client, agentId, agent)) return null;
  const ownerId = client.userId || client.username || 'local-development';
  const targetClientId = getClientRelayId(client);
  const grantId = relay.registerDurableGrant(client, agentId, agent, { ownerId, targetClientId });
  return grantId ? { ownerId, targetClientId, grantId } : null;
}
