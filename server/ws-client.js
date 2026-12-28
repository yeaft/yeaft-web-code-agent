import { randomUUID } from 'crypto';
import { parseUploadFrame } from '../agent/upload-frame.js';
import { WebSocket } from 'ws';
import { CONFIG } from './config.js';
import { generateSkipAuthSession } from './auth.js';
import { isClientSessionValid } from './auth/client-session.js';
import { authenticateRequest } from './auth/request-auth.js';
import { encodeKey } from './encryption.js';
import { scheduledTaskReceiptDb, userDb } from './database.js';
import {
  agents,
  clearAgentSettingsRequestsForClient,
  clearYeaftDebugRequestsForClient,
  webClients,
} from './context.js';
import {
  applyClientHello,
  BROWSER_RUNTIME_PROTOCOL,
  BROWSER_RUNTIME_SETUP_PROTOCOL,
  WORKBENCH_ROUTE_PROTOCOL,
} from './client-protocol.js';
import {
  clearWorkbenchCorrelationsForClient,
  workbenchTerminalCleanupMessage,
} from './workbench-correlation.js';
import { agentSupportsWorkbenchTerminalCleanupFence } from './workbench-route.js';
import { clearBrowserRuntimeForClient } from './browser-runtime-routes.js';
import {
  parseMessage, sendToWebClient, sendToAgent,
  broadcastAgentList, resolveAgentAccessError, sendAgentListToClient
} from './ws-utils.js';
import { handleClientConversation } from './handlers/client-conversation.js';
import { clearSessionTurnDeletesForClient } from './handlers/session-turn-delete.js';
import { clearSessionTurnRetriesForClient } from './handlers/session-turn-retry.js';
import { handleClientWorkbench } from './handlers/client-workbench.js';
import { CLIENT_BROWSER_TYPES, handleClientBrowser } from './handlers/client-browser.js';
import { handleClientMisc } from './handlers/client-misc.js';
import { rejectRetiredFeatureRequest } from './retired-features.js';
import { clearSessionDiscoveryRequests, handleClientSessionDiscovery } from './handlers/session-discovery.js';
import { clearCreationRequestsForClient, handleClientCreation } from './handlers/client-creation.js';
import { recordPerfTraceEvent } from './perf-trace.js';
import { markWebHeartbeatPong } from './heartbeat-policy.js';

export function cleanupWorkbenchForDisconnectedClient(clientId) {
  for (const agent of agents.values()) {
    if (agent.directClients?.delete(clientId)) {
      void sendToAgent(agent, { type: 'direct_file_close', clientId }).catch(() => {});
    }
  }
  const ownedTerminals = clearWorkbenchCorrelationsForClient(clientId);
  for (const owner of ownedTerminals) {
    const agent = agents.get(owner.agentId);
    const closeMessage = workbenchTerminalCleanupMessage(owner);
    if (!agent || !closeMessage || !agentSupportsWorkbenchTerminalCleanupFence(agent)) continue;
    void sendToAgent(agent, closeMessage)
      .catch(error => console.warn('[Workbench] PTY disconnect cleanup failed:', error.message));
  }
}

export function handleWebConnection(ws, url, req = {}) {
  const clientId = randomUUID();

  let authenticated = false;
  let sessionKey = null;
  let authToken = null;
  let authExpiresAt;
  let authSessionId;
  let authIssuedAt;
  let username = null;
  let userId = null;
  let role = null;

  // Check for skip auth mode
  if (CONFIG.skipAuth) {
    authenticated = true;
    const session = generateSkipAuthSession();
    sessionKey = session.sessionKey;
    username = 'dev-user';
    role = 'admin';
  } else {
    const result = authenticateRequest({
      cookieHeader: req.headers?.cookie,
      queryToken: url.searchParams.get('token'),
    }, { fullSession: true });
    authenticated = !!result;
    authToken = result?.token ?? null;
    authSessionId = result?.sid;
    authIssuedAt = result?.iat;
    if (Number.isFinite(result?.exp)) authExpiresAt = result.exp * 1000;
    sessionKey = result?.sessionKey || null;
    username = result?.username || null;
    role = result?.role === 'admin' ? 'admin' : (result ? 'pro' : null);
  }

  // Authenticated mode must never recreate a deleted or pending account from
  // a surviving JWT. SKIP_AUTH retains its development bootstrap behavior.
  if (authenticated && username) {
    try {
      const user = CONFIG.skipAuth
        ? userDb.getOrCreate(username)
        : userDb.getByUsername(username);
      if (!user || (!CONFIG.skipAuth && user.deletion_state !== 'active')) {
        authenticated = false;
      } else {
        userId = user.id;
        userDb.updateLogin(userId);
      }
    } catch (e) {
      authenticated = false;
      console.error('Failed to resolve user:', e.message);
    }
  }

  if (!authenticated) {
    ws.send(JSON.stringify({ type: 'auth_result', success: false, error: 'Authentication required' }));
    ws.close(1008, 'Authentication required');
    return;
  }

  const connectionId = randomUUID();
  webClients.set(clientId, {
    id: clientId,
    connectionId,
    connectionGeneration: connectionId,
    ws,
    authenticated,
    authToken,
    authExpiresAt,
    authSessionId,
    authIssuedAt,
    username,
    userId,
    role,
    currentAgent: null,
    currentConversation: null,
    sessionKey,
    webHeartbeatPendingSince: null,
    // feat-ws-plaintext-negotiation: per-client flag. Defaults `true`
    // (= old client, encrypt outbound for back-compat). Flipped to
    // `false` when the client sends `client_hello { plaintextOk: true }`
    // — see early dispatch in handleWebMessage.
    encryptOutbound: true,
    // Explicit protocols have no omission-based downgrade for security fields.
    workbenchRouteProtocol: 0,
    browserRuntimeProtocol: 0,
    browserRuntimeSetupProtocol: 0,
  });

  const client = webClients.get(clientId);
  ws.on('pong', () => markWebHeartbeatPong(client));

  console.log(`Web client connected: ${clientId} (authenticated: ${authenticated})`);

  // Send auth result unencrypted (client doesn't have key yet).
  // `acceptPlaintext: true` advertises that this server will accept
  // plaintext from a new client. Old clients ignore the unknown field.
  // The corresponding flip on the server side (stop encrypting outbound
  // to this client) happens when the new client confirms it can speak
  // plaintext via the `client_hello` frame — see handleWebMessage.
  ws.send(JSON.stringify({
    type: 'auth_result',
    success: true,
    sessionKey: sessionKey ? encodeKey(sessionKey) : null,
    role,
    acceptPlaintext: true,
    webHeartbeatProbeProtocol: 1,
    yeaftSessionInventoryComplete: true,
    yeaftSessionDeleteTurn: true,
    idleAgentUpgradeProtocol: 1,
    sessionCatalogProtocol: 1,
    sessionCollaborationSupported: !CONFIG.skipAuth,
    scheduledTaskProtocol: 1,
    scheduledTaskReceiptProtocol: 1,
    scheduledTaskReceipts: scheduledTaskReceiptDb.getByUser(userId),
    workbenchRouteProtocol: WORKBENCH_ROUTE_PROTOCOL,
    workbenchUploadProtocol: 1,
    workbenchDirectProtocol: process.env.YEAFT_DIRECT_FILES === '0' ? 0 : 1,
    browserRuntimeProtocol: BROWSER_RUNTIME_PROTOCOL,
    browserRuntimeSetupProtocol: BROWSER_RUNTIME_SETUP_PROTOCOL,
    browserRuntimeEnabled: CONFIG.browserRuntime.enabled,
  }));
  // Modern Web requests its own inventory after auth. Keep the push for
  // legacy/read-only clients, but never make it another all-tab broadcast.
  const inventoryFallback = url.searchParams.get('inventory') === 'request' ? null : setTimeout(() => {
    if (webClients.get(clientId) !== client || client.inventorySnapshotRequested) return;
    void sendAgentListToClient(client).catch(error => console.warn('[WS] Initial inventory failed:', error.message));
  }, 100);

  ws.on('message', async (data, isBinary) => {
    const client = webClients.get(clientId);
    if (!requireValidClientSession(client)) return;
    if (isBinary && client.encryptOutbound !== false && !CONFIG.skipAuth) return;
    const msg = isBinary ? parseUploadFrame(data) : await parseMessage(data, client?.sessionKey);
    if (!msg) return;
    if (msg.perfTraceId) {
      recordPerfTraceEvent({
        traceId: msg.perfTraceId,
        source: 'server',
        phase: 'websocket.web_received',
        at: Date.now(),
        userId: client?.userId || null,
        agentId: msg.agentId || client?.currentAgent || null,
        sessionId: msg.sessionId || null,
        messageType: msg.type,
        bytes: data.length || 0,
      });
    }
    handleWebMessage(clientId, msg);
  });

  ws.once('close', (code) => {
    clearTimeout(inventoryFallback);
    const client = webClients.get(clientId);
    // Web 客户端断开时，检查是否需要禁用其关联 Agent 的端口
    if (client?.currentAgent) {
      const agentId = client.currentAgent;
      const agent = agents.get(agentId);
      if (agent?.proxyPorts?.length > 0) {
        // 检查是否还有其他 Web 客户端连接到同一个 agent
        let otherClientsOnAgent = false;
        for (const [otherId, otherClient] of webClients.entries()) {
          if (otherId !== clientId && otherClient.currentAgent === agentId && otherClient.ws.readyState === WebSocket.OPEN) {
            otherClientsOnAgent = true;
            break;
          }
        }
        // 只有当没有其他 Web 客户端连接到同一 agent 时才禁用
        if (!otherClientsOnAgent) {
          agent.proxyPorts = agent.proxyPorts.map(p => ({ ...p, enabled: false }));
          if (agent.ws.readyState === WebSocket.OPEN) {
            sendToAgent(agent, { type: 'proxy_update_ports', ports: agent.proxyPorts });
          }
          broadcastAgentList();
        }
      }
    }
    clearSessionDiscoveryRequests(client);
    clearCreationRequestsForClient(client);
    clearAgentSettingsRequestsForClient(clientId);
    clearYeaftDebugRequestsForClient(clientId);
    clearSessionTurnDeletesForClient(clientId);
    clearSessionTurnRetriesForClient(clientId);
    const browserPeers = clearBrowserRuntimeForClient(client);
    for (const peer of browserPeers) {
      const agent = agents.get(peer.agentId);
      if (!agent) continue;
      void sendToAgent(agent, {
        type: 'browser_peer_detach',
        agentId: peer.agentId,
        browserSessionId: peer.browserSessionId,
        peerId: peer.peerId,
        connectionGeneration: peer.connectionGeneration,
        serverIdentity: {
          ownerUserId: peer.ownerUserId,
          clientId: peer.clientId,
          webConnectionId: peer.webConnectionId,
          webConnectionGeneration: peer.webConnectionGeneration,
        },
      }).catch(error => console.warn('[BrowserRuntime] peer disconnect cleanup failed:', error.message));
    }
    cleanupWorkbenchForDisconnectedClient(clientId);
    webClients.delete(clientId);
    console.log(`Web client disconnected: ${clientId} (code=${code})`);
  });

  ws.on('error', (err) => {
    console.error(`Web client error (${clientId}):`, err.message);
  });
}

// Workbench 功能（terminal、file、git、proxy）仅 admin/pro 可用
const WORKBENCH_TYPES = new Set([
  ...CLIENT_BROWSER_TYPES,
  'terminal_create', 'terminal_input', 'terminal_resize', 'terminal_close',
  'direct_file', 'read_file', 'video_metadata', 'resolve_file_references', 'write_file', 'create_file', 'delete_files', 'move_files', 'copy_files', 'upload_to_dir', 'file_search',
  'git_status', 'git_diff', 'git_add', 'git_reset', 'git_restore', 'git_commit', 'git_push',
  'proxy_update_ports', 'update_file_tabs', 'restore_file_tabs'
]);

function requireValidClientSession(client) {
  if (isClientSessionValid(client)) return true;
  if (client?.authenticated) {
    client.authenticated = false;
    client.ws.close(1008, 'Account disabled');
  }
  return false;
}

async function handleWebMessage(clientId, msg) {
  const client = webClients.get(clientId);
  if (!requireValidClientSession(client)) return;

  // feat-ws-plaintext-negotiation: early capability frame from new web
  // clients. Tells the server "you may stop encrypting outbound to me".
  // Old clients never send this; their per-client `encryptOutbound` flag
  // stays `true` and we keep the ciphertext path.
  if (msg.type === 'client_hello') {
    const wasEncrypted = client.encryptOutbound;
    applyClientHello(client, msg);
    if (wasEncrypted && client.encryptOutbound === false) {
      console.log(`[WS] Client ${clientId} negotiated plaintext mode`);
    }
    await sendToWebClient(client, {
      type: 'client_hello_ack',
      sessionDiscoverySupported: true,
      creationDocVersionsSupported: true,
      workbenchRouteProtocol: client.workbenchRouteProtocol,
      browserRuntimeProtocol: client.browserRuntimeProtocol,
      browserRuntimeSetupProtocol: client.browserRuntimeSetupProtocol,
      browserRuntimeEnabled: CONFIG.browserRuntime.enabled,
    });
    return;
  }

  // Workbench 权限检查：仅 admin 和 pro 可用（当前所有用户都是 pro 或 admin）
  // Background peer negotiation must never terminate a streaming chat turn.
  const accessFailure = message => sendToWebClient(client, msg.type === 'direct_file' ? {
    type: 'file_op_result', operation: 'direct_file', success: false, error: message,
    agentId: msg.agentId, requestId: msg.requestId, conversationId: msg.conversationId,
    workbenchRouteKey: msg.workbenchRouteKey, workbenchWorkspaceGeneration: msg.workbenchWorkspaceGeneration,
  } : { type: 'error', message });
  if (!CONFIG.skipAuth && WORKBENCH_TYPES.has(msg.type) && client.role !== 'admin' && client.role !== 'pro') {
    console.warn(`[Security] User ${client.userId} (role=${client.role}) denied workbench action: ${msg.type}`);
    await accessFailure('Permission denied: workbench access requires pro or admin role');
    return;
  }

  // Helper: check agent access (ownership + availability)
  const checkAgentAccess = async (agentId) => {
    const error = resolveAgentAccessError(agentId, client.userId, client.role);
    if (!error) return true;
    if (error === 'Agent access denied') {
      console.warn(`[Security] User ${client.userId} denied access to agent ${agentId}`);
    } else {
      console.warn(`[WS] Agent unavailable for user ${client.userId}: ${agentId || '(none)'}`);
    }
    await accessFailure(error);
    return false;
  };

  // Dispatch to handler sub-modules
  if (await rejectRetiredFeatureRequest(client, msg, sendToWebClient)) return;
  if (await handleClientConversation(clientId, client, msg, checkAgentAccess)) return;
  if (await handleClientBrowser(client, msg, checkAgentAccess)) return;
  if (await handleClientWorkbench(clientId, client, msg, checkAgentAccess)) return;
  if (await handleClientCreation(client, msg)) return;
  if (await handleClientSessionDiscovery(client, msg)) return;
  if (await handleClientMisc(clientId, client, msg, checkAgentAccess)) return;
}
