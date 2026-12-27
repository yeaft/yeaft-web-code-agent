import { WebSocket } from 'ws';
import { encodeUploadFrame } from '../agent/upload-frame.js';
import { agentRegistryVersion, projectAgentUpgradeVersion } from './agent-registry-version.js';
import { withoutRetiredCapabilities } from './retired-features.js';
import { CONFIG } from './config.js';
import { isClientSessionValid } from './auth/client-session.js';
import { encrypt, decrypt, isEncrypted, encodeKey } from './encryption.js';
import { sessionDb, yeaftProjectDb, yeaftSessionDb, sessionUiMetadataDb } from './database.js';
import { projectSessionCatalog } from './session-catalog.js';
import { agents, webClients, directoryCache, DIR_CACHE_TTL, DIR_CACHE_MAX_SIZE, trackMessageBytesSent } from './context.js';

/** Prepare one projected message for fan-out. Keep auth and encryption per socket;
 * serialize lazily so a relay with no eligible plaintext recipients does no work. */
export function prepareWebClientSend(msg) {
  let plaintext;
  const getPlaintext = () => plaintext ??= JSON.stringify(msg);
  return client => sendWebMessage(client, msg, getPlaintext);
}

export function sendToWebClient(client, msg, options = undefined) {
  return sendWebMessage(client, msg, undefined, options);
}

// Send message to web client.
// feat-ws-plaintext-negotiation: defaults to plaintext when the client
// advertised plaintext-ok capability via client_hello (encryptOutbound
// flipped to false). Falls back to ciphertext for old clients that
// haven't sent client_hello — back-compat. skipAuth still forces
// plaintext for local dev visibility.
async function sendWebMessage(client, msg, getPlaintext, options = undefined) {
  const shouldSend = typeof options?.shouldSend === 'function' ? options.shouldSend : null;
  if (client.ws.readyState !== WebSocket.OPEN || (client.authToken && !isClientSessionValid(client))) return;
  if (shouldSend && !shouldSend(client)) return;

  // Plaintext path: dev mode OR new client that announced plaintext-ok.
  if (CONFIG.skipAuth || client.encryptOutbound === false) {
    const payload = getPlaintext ? getPlaintext() : JSON.stringify(msg);
    trackMessageBytesSent(client.userId, payload.length, msg.type);
    client.ws.send(payload);
    return;
  }

  // Encrypted fallback for old clients that never sent client_hello.
  if (!client.sessionKey) {
    console.error('Cannot send to client: missing session key in production mode');
    client.ws.close(1008, 'Encryption required');
    return;
  }
  try {
    const encrypted = await encrypt(msg, client.sessionKey);
    if (client.ws.readyState !== WebSocket.OPEN || (client.authToken && !isClientSessionValid(client))) return;
    if (shouldSend && !shouldSend(client)) return;
    const payload = JSON.stringify(encrypted);
    trackMessageBytesSent(client.userId, payload.length, msg.type);
    if (msg.type === 'file_content') console.log(`[sendToWebClient] file_content encrypted, payload size=${payload.length}, compressed=${encrypted.z}`);
    client.ws.send(payload);
  } catch (e) {
    console.error(`[sendToWebClient] Error encrypting/sending ${msg.type}:`, e.message, e.stack);
  }
}

// Send message to agent.
// feat-ws-plaintext-negotiation: same shape as sendToWebClient — defaults
// to plaintext when the agent advertised the `plaintext-ok` capability.
// Falls back to ciphertext for old agents that haven't.
export async function sendToAgent(agent, msg, { shouldSend, onWritten } = {}) {
  const ws = agent?.ws;
  if (ws?.readyState !== WebSocket.OPEN) return false;

  if (msg.type === 'upload_to_dir' && Buffer.isBuffer(msg.uploadChunk?.data)) {
    if ((!CONFIG.skipAuth && agent.encryptOutbound !== false) || (shouldSend && !shouldSend())) return false;
    const binary = encodeUploadFrame(msg);
    if (!binary) return false;
    ws.send(binary, { compress: false });
    return true;
  }
  let frame = msg;
  if (!CONFIG.skipAuth && agent.encryptOutbound !== false) {
    if (!agent.sessionKey) {
      console.error('Cannot send to agent: missing session key in production mode');
      ws.close(1008, 'Encryption required');
      return false;
    }
    frame = await encrypt(msg, agent.sessionKey);
  }
  if (agent.ws !== ws || ws.readyState !== WebSocket.OPEN || (typeof shouldSend === 'function' && !shouldSend())) return false;
  if (onWritten) ws.send(JSON.stringify(frame), onWritten);
  else ws.send(JSON.stringify(frame));
  return true;
}

// Parse incoming message (decrypt if needed)
export async function parseMessage(data, sessionKey) {
  try {
    const parsed = JSON.parse(data.toString());

    if (sessionKey && isEncrypted(parsed)) {
      return await decrypt(parsed, sessionKey);
    }

    return parsed;
  } catch (e) {
    console.error('Failed to parse message:', e.message);
    return null;
  }
}

function onlineAgentIdsForUser(userId, role = null) {
  return new Set(
    Array.from(agents.entries())
      .filter(([, agent]) => agent?.ws?.readyState === WebSocket.OPEN)
      .filter(([, agent]) => CONFIG.skipAuth
        || agent.ownerId === userId
        || (!agent.ownerId && role === 'admin'))
      .map(([agentId]) => agentId),
  );
}

export function verifyPersistedAgentOwnership(agentId, userId, role = null) {
  if (CONFIG.skipAuth) return true;
  if (!agentId || !userId) return false;
  const agent = agents.get(agentId);
  if (agent) {
    if (agent.ownerId === userId) return true;
    return !agent.ownerId && role === 'admin';
  }
  return sessionDb.hasOwnedRoute(userId, agentId)
    || sessionDb.getByUser(userId).some(row => row.user_id === userId && row.agent_id === agentId)
    || yeaftSessionDb.getByUser(userId).some(row => row.agentId === agentId);
}

function catalogProjectionInputs(userId, role = null) {
  const chatSessions = sessionDb.getActiveCatalogByUser(userId).filter((session) => {
    if (CONFIG.skipAuth || session.user_id === userId) return true;
    if (session.user_id != null) return false;
    // Legacy NULL-owner rows require a durable route proof when their Agent is
    // offline. This same predicate protects catalog mutations.
    return verifyPersistedAgentOwnership(session.agent_id, userId, role);
  });
  const yeaftSessions = yeaftSessionDb.getByUser(userId);
  const metadata = sessionUiMetadataDb.getByUser(userId);
  return {
    chatSessions,
    yeaftSessions,
    metadata,
    onlineAgentIds: onlineAgentIdsForUser(userId, role),
  };
}

export function buildSessionCatalog(userId, role = null) {
  return projectSessionCatalog(catalogProjectionInputs(userId, role));
}

export function buildHiddenSessionCatalog(userId, role = null) {
  return projectSessionCatalog({
    ...catalogProjectionInputs(userId, role),
    includeHidden: true,
  }).filter(row => row.hidden === true);
}

// Broadcast the owner-scoped read model after canonical Session state changes.
export async function broadcastSessionCatalog(userId) {
  if (!userId) return;
  for (const [, client] of webClients) {
    if (!client?.authenticated) continue;
    if (client.userId !== userId) continue;
    try {
      await sendToWebClient(client, {
        type: 'session_catalog_snapshot',
        catalog: buildSessionCatalog(userId, client.role),
        hiddenCatalog: buildHiddenSessionCatalog(userId, client.role),
        projects: yeaftProjectDb.list(userId),
        projectsAuthoritative: true,
      });
    } catch (e) {
      console.warn('[Server] session catalog projection failed:', e?.message || e);
    }
  }
}

// Keep the initial inventory and live broadcasts on the same owner-scoped projection.
export async function sendAgentListToClient(client) {
  if (!client?.authenticated || client.ws.readyState !== WebSocket.OPEN
      || (client.authToken && !isClientSessionValid(client))) return;
  const latestVersion = agentRegistryVersion.current();
  // 按 owner 过滤：只显示属于该用户的 agent，或 ownerId=null 的全局 agent（仅 admin 可见）
  const agentList = Array.from(agents.entries())
    .filter(([, agent]) =>
      CONFIG.skipAuth ||
      agent.ownerId === client.userId ||
      (!agent.ownerId && client.role === 'admin')
    )
    .map(([id, agent]) => ({
      id,
      name: agent.name,
      instanceId: agent.instanceId || null,
      workDir: agent.workDir,
      online: agent.ws.readyState === WebSocket.OPEN,
      status: agent.status || 'ready',
      latency: agent.latency || null,
      capabilities: withoutRetiredCapabilities(agent.capabilities || ['terminal', 'file_editor', 'background_tasks']),
      ...(agent.capabilityMetadataProvided === true ? { capabilityMetadataProvided: true } : {}),
      version: agent.version || null,
      ...projectAgentUpgradeVersion(latestVersion, agent.version),
      dreamEnabled: agent.dreamEnabled === true,
      yeaftStatus: agent.yeaftStatus || null,
      proxyPorts: agent.proxyPorts || [],
      conversations: Array.from(agent.conversations.values()).filter(c =>
        CONFIG.skipAuth || !c.userId || c.userId === client.userId
      ).map(c => {
        // fix-chat-title-sticky: lazy-hydrate `customTitle` from
        // the DB whenever it's missing, so pre-fix in-memory
        // convInfo objects (and any future rebuild path that
        // forgets) still produce a correct broadcast.
        if (!c.title || c.customTitle === undefined) {
          const dbSession = sessionDb.get(c.id);
          if (dbSession?.title) {
            c.title = c.title || dbSession.title;
          }
          if (dbSession) {
            c.pinned = !!dbSession.is_pinned;
            if (c.customTitle === undefined) c.customTitle = !!dbSession.customTitle;
          }
        } else {
          const dbSession = sessionDb.get(c.id);
          if (dbSession) c.pinned = !!dbSession.is_pinned;
        }
        return c;
      })
    }));
  await sendToWebClient(client, {
    type: 'agent_list',
    creationDocVersionsSupported: true,
    agents: agentList
  });
  try {
    await sendToWebClient(client, {
      type: 'session_catalog_snapshot',
      catalog: buildSessionCatalog(client.userId, client.role),
      hiddenCatalog: buildHiddenSessionCatalog(client.userId, client.role),
      projects: yeaftProjectDb.list(client.userId),
      projectsAuthoritative: true,
    });
  } catch (e) {
    console.warn('[Server] session catalog projection failed:', e?.message || e);
  }
}

// 广播 agent 列表给所有已认证的 web 客户端（按 owner 过滤）
export async function broadcastAgentList() {
  for (const client of webClients.values()) await sendAgentListToClient(client);
}

// 发送 conversation 列表给特定客户端
export async function sendConversationList(clientId, agentId) {
  const client = webClients.get(clientId);
  const agent = agents.get(agentId);

  if (client && agent) {
    const filteredConvs = Array.from(agent.conversations.values()).filter(c =>
      CONFIG.skipAuth || !c.userId || c.userId === client.userId
    ).map(c => {
      // fix-chat-title-sticky: same lazy-hydrate as broadcastAgentList —
      // ensure `customTitle` is reliably set on the wire so the
      // per-message auto-title gate stays honest after restart / sync.
      if (!c.title || c.customTitle === undefined) {
        const dbSession = sessionDb.get(c.id);
        if (dbSession?.title) {
          c.title = c.title || dbSession.title;
        }
        if (dbSession) {
          c.pinned = !!dbSession.is_pinned;
          if (c.customTitle === undefined) c.customTitle = !!dbSession.customTitle;
        }
      } else {
        const dbSession = sessionDb.get(c.id);
        if (dbSession) c.pinned = !!dbSession.is_pinned;
      }
      return c;
    });
    await sendToWebClient(client, {
      type: 'conversation_list',
      agentId,
      conversations: filteredConvs
    });
  }
}

// 通知会话更新给相关客户端
export async function notifyConversationUpdate(agentId, msg, pendingStart = null) {
  // 对于 folders_list、history_sessions_list，优先定向发送给请求者
  if (msg.type === 'folders_list' || msg.type === 'history_sessions_list' || msg.type === 'models_list') {
    const targetClientId = msg._requestClientId;
    if (targetClientId) {
      const targetClient = webClients.get(targetClientId);
      if (targetClient?.authenticated) {
        const { _requestClientId, ...cleanMsg } = msg;
        await sendToWebClient(targetClient, cleanMsg);
        return;
      }
      // Target client disconnected/reconnected — fall through to broadcast
    }
    // Fallback: 如果没有 _requestClientId 或 target 不可用，发送给所有已认证客户端
    const { _requestClientId: _, ...cleanMsg } = msg;
    for (const [, client] of webClients) {
      if (client.authenticated) {
        await sendToWebClient(client, cleanMsg);
      }
    }
    return;
  }

  // 对于 conversation_created 和 conversation_resumed，只发送给拥有该会话的用户的客户端
  // 避免其他用户收到后误触发 select_conversation 导致 Permission denied
  if (msg.type === 'conversation_created' || msg.type === 'conversation_resumed') {
    const msgWithAgent = { ...msg, agentId, ...(pendingStart ? { requestCorrelated: true } : {}) };
    const ownerId = msg.userId;
    for (const [clientId, client] of webClients) {
      // 只发送给已认证且属于同一用户的客户端（或开发模式下所有客户端）
      if (client.authenticated && (!ownerId || CONFIG.skipAuth || client.userId === ownerId)) {
        const requestId = pendingStart?.clientId === clientId && pendingStart.details.userId === client.userId
          ? pendingStart.details.browserRequestId : null;
        await sendToWebClient(client, requestId ? { ...msgWithAgent, requestId } : msgWithAgent);
      }
    }
    return;
  }

  for (const [, client] of webClients) {
    if (client.authenticated && client.currentAgent === agentId) {
      await sendToWebClient(client, msg);
    }
  }
}

/**
 * 检查用户是否有权访问指定的 Agent
 * @param {string} agentId
 * @param {string} userId
 * @param {string} [role] - 用户角色，ownerId=null 的全局 agent 仅 admin 可访问
 * @returns {boolean}
 */
export function verifyAgentOwnership(agentId, userId, role = null) {
  if (CONFIG.skipAuth) return true;
  const agent = agents.get(agentId);
  if (!agent) return false;
  if (agent.ownerId === userId) return true;
  // ownerId=null 表示通过全局 AGENT_SECRET 连接，仅 admin 可访问
  if (!agent.ownerId && role === 'admin') return true;
  return false;
}

export function resolveAgentAccessError(agentId, userId, role = null) {
  if (!agentId) return 'Agent not found';
  const agent = agents.get(agentId);
  if (!agent) return 'Agent not found or offline';
  if (!verifyAgentOwnership(agentId, userId, role)) return 'Agent access denied';
  if (agent.ws?.readyState !== WebSocket.OPEN) return 'Agent not found or offline';
  return null;
}

/**
 * Broadcast an Agent-level event to every authenticated browser that may
 * access the Agent. Unlike conversation forwarding, this also supports
 * ownerless global Agents, which are visible only to admins.
 */
export async function forwardAgentEvent(agentId, msg, matchesRecipient = () => true) {
  for (const [, client] of webClients) {
    if (!isClientSessionValid(client)) continue;
    if (!verifyAgentOwnership(agentId, client.userId, client.role) || !matchesRecipient(client)) continue;
    await sendToWebClient(client, msg, {
      // Re-check session validity, authoritative role, Agent ownership, and
      // caller predicate immediately before ws.send so a role downgrade during
      // async encryption/gzip cannot deliver a revoked frame.
      shouldSend: c => isClientSessionValid(c) && verifyAgentOwnership(agentId, c.userId, c.role) && matchesRecipient(c),
    });
  }
}

// 转发消息给拥有该会话的用户的所有客户端
export async function forwardToClients(agentId, conversationId, msg) {
  // ★ Security: 从 agent.conversations 获取会话的 userId
  const agent = agents.get(agentId);
  const conv = agent?.conversations.get(conversationId);
  // ★ Security: ownerId 优先级: conversation.userId > _requestUserId > agent.ownerId
  // 确保生产模式下不会因 ownerId 缺失而向所有用户广播
  const ownerId = conv?.userId || msg._requestUserId || agent?.ownerId || null;

  let forwarded = false;
  const recipients = !ownerId && CONFIG.skipAuth ? webClients : webClients.entriesForUser(ownerId);
  const send = prepareWebClientSend(msg);
  for (const [clientId, client] of recipients) {
    // 只发送给已认证且属于同一用户的客户端
    // 仅在开发模式下，无 ownerId 时允许广播给所有已认证客户端
    if (client.authenticated && (CONFIG.skipAuth ? (!ownerId || client.userId === ownerId) : (ownerId && client.userId === ownerId))) {
      try {
        await send(client);
        forwarded = true;
      } catch (e) {
        console.error(`[Forward] Error sending ${msg.type} to client ${clientId}:`, e.message);
      }
    }
  }
  if (!forwarded) {
    if (msg.type === 'file_content') {
      console.warn(`[Forward] file_content NOT forwarded! conv=${conversationId}, agent=${agentId}, ownerId=${ownerId}, _reqUser=${msg._requestUserId}, webClients=${webClients.size}`);
    } else if (msg.type === 'claude_output') {
      console.warn(`[Forward] No authenticated clients for conv=${conversationId}, owner=${ownerId}`);
    } else if (msg.type === 'directory_listing') {
      console.warn(`[Forward] directory_listing NOT forwarded! conv=${conversationId}, agent=${agentId}, ownerId=${ownerId}, _reqUser=${msg._requestUserId}, webClients=${webClients.size}`);
    }
  }
}

// 转发消息给指定 agent
export async function forwardToAgent(agentId, msg) {
  const agent = agents.get(agentId);
  if (!agent) return false;
  return sendToAgent(agent, msg);
}

// 通过 agent name 查找 agent
export function findAgentByName(agentName) {
  let match = null;
  for (const [id, agent] of agents) {
    if ((agent.proxyName ?? agent.name) !== agentName && id !== agentName) continue;
    if (match) return null;
    match = { id, agent };
  }
  return match;
}

/**
 * 检查用户是否拥有指定的会话
 */
export function verifyConversationOwnership(conversationId, userId, role = null) {
  if (!conversationId || !userId) {
    console.warn(`[Ownership] Check failed: conversationId=${conversationId}, userId=${userId} (missing parameter)`);
    return false;
  }

  // 先从内存中的 agent conversations 查找
  for (const [agentId, agent] of agents) {
    const conv = agent.conversations.get(conversationId);
    if (conv) {
      // Legacy ownerless conversations inherit the Agent route ACL; they are
      // not public merely because the old row lacks user_id.
      if (!conv.userId) return verifyPersistedAgentOwnership(agentId, userId, role);
      const match = conv.userId === userId;
      if (!match) {
        console.warn(`[Ownership] Mismatch for ${conversationId}: conv.userId=${conv.userId}, client.userId=${userId}, agent=${agentId}`);
      }
      return match;
    }
  }

  // 再从数据库查找
  try {
    const session = sessionDb.get(conversationId);
    if (session) {
      if (!session.user_id) {
        const allowed = verifyPersistedAgentOwnership(session.agent_id, userId, role);
        if (!allowed) {
          console.warn(`[Ownership] Legacy Session ${conversationId} has no durable owner proof for userId=${userId}`);
        }
        return allowed;
      }
      const match = session.user_id === userId;
      if (!match) {
        console.warn(`[Ownership] DB mismatch for ${conversationId}: session.user_id=${session.user_id}, client.userId=${userId}`);
      }
      return match;
    }
  } catch (e) {
    console.error('Failed to verify conversation ownership:', e.message);
  }

  // conversation 在内存和数据库中都找不到 — 拒绝访问
  console.warn(`[Ownership] Conversation ${conversationId} not found anywhere, userId=${userId}, denying access`);
  return false;
}

// ★ Phase 4: Directory cache helpers

function normalizeDirPath(p) {
  return (p || '').replace(/\\/g, '/').replace(/\/+$/, '');
}

function getDirCacheKey(agentId, dirPath) {
  return `${agentId}:${normalizeDirPath(dirPath)}`;
}

export function getCachedDir(agentId, dirPath) {
  const key = getDirCacheKey(agentId, dirPath);
  const cached = directoryCache.get(key);
  if (cached && Date.now() - cached.timestamp < DIR_CACHE_TTL) {
    return cached.entries;
  }
  if (cached) directoryCache.delete(key);
  return null;
}

export function setCachedDir(agentId, dirPath, entries) {
  if (directoryCache.size >= DIR_CACHE_MAX_SIZE) {
    const oldest = [...directoryCache.entries()].sort((a, b) => a[1].timestamp - b[1].timestamp)[0];
    if (oldest) directoryCache.delete(oldest[0]);
  }
  directoryCache.set(getDirCacheKey(agentId, dirPath), {
    entries, timestamp: Date.now()
  });
}

export function clearAgentDirCache(agentId) {
  const prefix = `${agentId}:`;
  const keysToDelete = [];
  for (const key of directoryCache.keys()) {
    if (key.startsWith(prefix)) keysToDelete.push(key);
  }
  for (const key of keysToDelete) directoryCache.delete(key);
}

export function invalidateParentDirCache(agentId, filePath) {
  if (!filePath) return;
  const parentDir = filePath.replace(/[\\\/][^\\\/]+$/, '');
  if (parentDir) {
    const key = getDirCacheKey(agentId, parentDir);
    directoryCache.delete(key);
  }
}
