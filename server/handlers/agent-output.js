import { randomUUID } from 'crypto';
import { messageDb, scheduledTaskReceiptDb, sessionUiMetadataDb, userDb, userStatsDb, yeaftProjectDb, yeaftSessionDb } from '../database.js';
import { transaction } from '../db/connection.js';
import { broadcastAgentList, broadcastSessionCatalog, forwardToClients, prepareWebClientSend, sendToAgent, sendToWebClient, verifyAgentOwnership } from '../ws-utils.js';
import { advanceYeaftDebugRequestChunk, consumeYeaftDebugRequest, webClients, previewFiles, agents } from '../context.js';
import { CONFIG } from '../config.js';
import { detectImageMime, yeaftAssetStore } from '../yeaft-asset-store.js';
import { assetUploads } from '../asset-upload.js';
import { sessionAttachmentUrl } from '../session-attachment-relay.js';
import { cachePreviewFile } from '../preview-files.js';
import { recordPerfTraceEvent } from '../perf-trace.js';
import {
  consumePendingAutoRouteProjectDispatch,
  discardPendingAutoRouteProjectDispatch,
  syncProjectContextsToAgents,
} from './client-conversation.js';
import { routeSessionTurnRetryResult, SESSION_RETRY_RESULT } from './session-turn-retry.js';


/** Keep Skill detail read-only and browser-safe, including replies from newer Agents. */
function projectPluginSkillDetail(detail) {
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return null;
  const out = {};
  for (const field of ['name', 'description', 'trigger', 'category', 'tier', 'content']) {
    if (typeof detail[field] === 'string' || detail[field] === null) out[field] = detail[field];
  }
  for (const field of ['keywords', 'references', 'templates']) {
    if (Array.isArray(detail[field])) out[field] = detail[field].filter(item => typeof item === 'string');
  }
  if (detail.contentTruncated === true) out.contentTruncated = true;
  return out;
}

// Older Dream bridges reused the ordinary debug lifecycle with a reserved
// dream- turn id. Drop these before projection/relay, not only named Dream events.
function isRetiredDreamEvent(event) {
  return ['yeaft_dream_snapshot', 'yeaft_dream_status', 'yeaft_dream_result', 'dream_progress', 'dream_memory_loaded'].includes(event?.type)
    || (['turn_open', 'loop', 'turn_close'].includes(event?.type)
      && typeof event.turnId === 'string' && event.turnId.startsWith('dream-'));
}

export function decorateYeaftSessionsWithPinned(agentId, sessions) {
  const rawRows = Array.isArray(sessions) ? sessions : [];
  const rowsById = new Map();
  let authoritative = true;
  try {
    for (const row of yeaftSessionDb.getByAgent(agentId)) {
      if (row && row.id) rowsById.set(row.id, row);
    }
  } catch (e) {
    authoritative = false;
    console.warn(`[Server] yeaft session metadata decorate read failed for agent ${agentId}:`, e?.message || e);
  }
  if (!authoritative) return rawRows;
  return rawRows.map(s => {
    if (!s || !s.id) return s;
    const row = rowsById.get(s.id);
    const pinned = !!row?.isPinned;
    return {
      ...s,
      pinned,
      isPinned: pinned,
      ...(Number.isFinite(row?.sortOrder) ? { sortOrder: row.sortOrder } : {}),
    };
  });
}

function reconcileAuthoritativeSessionSnapshot(ownerId, agentId, sessions) {
  const rows = Array.isArray(sessions) ? sessions : [];
  transaction(() => {
    yeaftSessionDb.reconcileFromSnapshot(ownerId, agentId, rows);
    yeaftProjectDb.reconcileAgentSessions(
      ownerId,
      agentId,
      rows.map(row => row?.id).filter(Boolean),
    );
  })();
  return rows;
}

async function syncYeaftSessionMetadata(agentId, agent, event) {
  if (!event || typeof event !== 'object') return event;
  const ownerId = agent?.ownerId || null;

  if (event.type === 'session_list_updated') {
    const rows = Array.isArray(event.sessions) ? event.sessions : [];
    agent.yeaftSessions = new Map(rows
      .filter(session => session?.id)
      .map(session => [session.id, { ...session }]));
    try {
      if (ownerId) {
        // Catalog discovery can precede the one-time legacy Project import.
        // Existing memberships are protected by importLegacyProjects itself.
        reconcileAuthoritativeSessionSnapshot(ownerId, agentId, rows);
        yeaftProjectDb.importLegacyProjects(
          ownerId,
          agentId,
          event.projects,
          sessionId => rows.some(row => row?.id === sessionId),
        );
        await syncProjectContextsToAgents(ownerId, agentId);
      }
    } catch (e) {
      console.warn(`[Server] yeaft session persist failed for agent ${agentId}:`, e?.message || e);
    }
    return { ...event, sessions: decorateYeaftSessionsWithPinned(agentId, rows) };
  }

  if (event.type !== 'session_crud_result') return event;
  const op = event.op;
  const sessionId = event.sessionId;
  if (event.ok && op === 'list' && Array.isArray(event.sessions)) {
    try {
      if (ownerId) {
        reconcileAuthoritativeSessionSnapshot(ownerId, agentId, event.sessions);
        await syncProjectContextsToAgents(ownerId, agentId);
      }
    } catch (e) {
      console.warn(`[Server] yeaft session list persist failed for agent ${agentId}:`, e?.message || e);
    }
    return { ...event, sessions: decorateYeaftSessionsWithPinned(agentId, event.sessions) };
  }
  // Task state is Agent-authored. Persist successful CRUD rows as well as full
  // snapshots so reloads after an acknowledgement cannot show stale run state.
  if (event.ok && ownerId && event.session?.id
      && (['update_config', 'update_task', 'run_task'].includes(op)
        || (event.session.task && op !== 'copy' && op !== 'merge'))) {
    try {
      const existing = yeaftSessionDb.getForAgent(ownerId, agentId, event.session.id);
      yeaftSessionDb.upsertFromSnapshot(ownerId, agentId, { ...existing, ...event.session });
      agent.yeaftSessions ??= new Map();
      agent.yeaftSessions.set(event.session.id, { ...existing, ...event.session });
      if (op === 'create') await syncProjectContextsToAgents(ownerId, agentId);
    } catch (e) {
      console.warn(`[Server] task Session persist failed for agent ${agentId}:`, e?.message || e);
    }
  }
  // A fork/merge is a new Session on the same Agent, not a new Project. Resolve
  // membership here (never from browser/Agent project metadata) before the
  // successful acknowledgement can focus the new Session in the browser.
  if (event.ok && ownerId && (op === 'copy' || op === 'merge') && event.sourceSessionId && event.session?.id) {
    try {
      if (event.sourceSessionId === event.session.id || event.otherSessionId === event.session.id) {
        throw new Error('Fork/merge must have a new Session identity');
      }
      transaction(() => {
        // Replayed acknowledgements must not undo a later user Project move.
        if (yeaftSessionDb.getForAgent(ownerId, agentId, event.session.id)) return;
        yeaftSessionDb.upsertFromSnapshot(ownerId, agentId, event.session);
        yeaftProjectDb.inheritSessionProject(ownerId, agentId, event.sourceSessionId, event.session.id);
      })();
    } catch (e) {
      console.warn('[Server] Session Project inheritance failed:', e?.message || e);
      return {
        ...event,
        ok: false,
        error: {
          code: 'project_inheritance_failed',
          message: `${op === 'merge' ? 'Merged Session' : 'Fork'} ${event.session.id} was created, but its Project could not be saved.`,
        },
      };
    }
  }
  if (!event.ok || !ownerId || !sessionId || (op !== 'archive' && op !== 'delete')) return event;

  if (op === 'archive') {
    try {
      yeaftSessionDb.setArchivedForAgent(ownerId, agentId, sessionId, true);
      yeaftProjectDb.removeSession(ownerId, agentId, sessionId);
    } catch (e) {
      console.warn('[Server] Yeaft Session metadata archive failed:', e?.message || e);
    }
    return event;
  }

  try {
    yeaftSessionDb.deleteForAgent(ownerId, agentId, sessionId);
    yeaftProjectDb.removeSession(ownerId, agentId, sessionId);
    sessionUiMetadataDb.deleteForRoute(ownerId, {
      runtimeProvider: 'yeaft',
      agentId,
      sessionId,
    });
  } catch (e) {
    console.warn('[Server] Yeaft Session metadata cleanup failed:', e?.message || e);
  }
  assetUploads.clearSession(agent.ws, sessionId);
  try {
    yeaftAssetStore.deleteScope({ ownerId, agentId, sessionId });
  } catch (e) {
    console.warn('[Server] Yeaft asset cleanup failed:', e?.message || e);
  }
  return event;
}

function projectMessageAttachments(message, agentId, sessionId) {
  const attachments = message?.attachments;
  if (!Array.isArray(attachments) || attachments.length === 0) return message;
  return { ...message, attachments: attachments.filter(att => att && typeof att === 'object').map(att => {
    const { name, mimeType, isImage, attachmentId, previewData } = att;
    const metadata = { name, mimeType, isImage: isImage === true };
    const url = sessionAttachmentUrl(agentId, sessionId, attachmentId);
    if (url) {
      return { ...metadata, attachmentId, ...(metadata.isImage ? { preview: url } : {}), download: `${url}?download=1` };
    }
    // Rolling upgrade: old Agents sent previews inline. Keep their existing
    // gallery behavior, without forwarding preview bytes or local paths.
    if (typeof previewData?.data !== 'string' || previewData.data.length > 14 * 1024 * 1024) return metadata;
    const buffer = Buffer.from(previewData.data, 'base64');
    const previewMime = detectImageMime(buffer);
    if (!previewMime) return metadata;
    const fileId = randomUUID();
    const token = randomUUID();
    if (!cachePreviewFile(fileId, {
      buffer,
      mimeType: previewMime,
      filename: previewData.filename || name || `attachment-${Date.now()}`,
      createdAt: Date.now(),
      token,
    })) return metadata;
    return { ...metadata, preview: `/api/preview/${fileId}?token=${encodeURIComponent(token)}` };
  }) };
}

function hydrateInlinePreviewData(data, agentId, sessionId) {
  if (!data?.message) return data;
  const message = projectMessageAttachments(data.message, agentId, sessionId);
  return message === data.message ? data : { ...data, message };
}

export function projectConfirmedAssetImages(messages, { ownerId, agentId, sessionId }, assetStore = yeaftAssetStore) {
  const turnIds = [...new Set(messages
    .filter(message => message?.role === 'assistant')
    .map(message => message.turnId || message.threadId || null)
    .filter(Boolean))];
  const imagesByTurn = assetStore.describeTurns({ ownerId, agentId, sessionId, turnIds });
  return messages.map((message) => {
    if (!message || message.role !== 'assistant') return message;
    const { images: _pendingImages, ...rest } = message;
    const turnId = message.turnId || message.threadId || null;
    const images = turnId ? imagesByTurn.get(turnId) || [] : [];
    const toolCallIds = new Set((Array.isArray(message.toolCalls) ? message.toolCalls : [])
      .map(toolCall => toolCall?.id)
      .filter(Boolean));
    const vpId = message.speakerVpId || message.vpId || null;
    const projectedImages = images.filter(image => {
      if (image.vpId && image.vpId !== vpId) return false;
      return image.sourceToolCallId
        ? toolCallIds.has(image.sourceToolCallId)
        : message.imageAssetAnchor === true;
    });
    const toolOrder = [...toolCallIds];
    projectedImages.sort((a, b) => (
      toolOrder.indexOf(a.sourceToolCallId) - toolOrder.indexOf(b.sourceToolCallId)
      || (a.sourceImageIndex ?? 0) - (b.sourceImageIndex ?? 0)
    ));
    return projectedImages.length > 0 ? { ...rest, images: projectedImages } : rest;
  });
}

async function storeYeaftAsset(agentId, agent, msg, data) {
  let stored = false;
  let error = null;
  try {
    if (!agent.ownerId || !msg.sessionId || !data) {
      throw new Error('Incomplete Yeaft asset payload');
    }
    const legacy = msg.image;
    const image = yeaftAssetStore.put({
      ownerId: agent.ownerId, agentId, sessionId: msg.sessionId,
      assetId: msg.metadata?.assetId || legacy?.assetId, data,
      mimeType: msg.metadata?.mimeType || legacy?.mimeType || legacy?.previewData?.mimeType,
      filename: msg.metadata?.filename || legacy?.filename || legacy?.previewData?.filename,
      width: msg.metadata?.width ?? legacy?.width,
      height: msg.metadata?.height ?? legacy?.height,
      turnId: msg.turnId || null,
      sourceToolCallId: msg.sourceToolCallId || null,
      sourceImageIndex: msg.sourceImageIndex,
      vpId: msg.vpId || null,
      threadId: msg.threadId || null,
    });
    stored = true;
    // conversationId tells the browser where to display the asset; it must
    // not override the authenticated owner used for routing.
    await forwardToClients(agentId, null, {
      type: 'yeaft_asset_ready', conversationId: msg.conversationId,
      agentId, sessionId: msg.sessionId,
      ...(msg.vpId ? { vpId: msg.vpId } : {}),
      ...(msg.turnId ? { turnId: msg.turnId } : {}),
      ...(msg.threadId ? { threadId: msg.threadId } : {}),
      image: msg.sourceToolCallId
        ? { ...image, sourceToolCallId: msg.sourceToolCallId,
          ...(Number.isInteger(msg.sourceImageIndex) && msg.sourceImageIndex >= 0 ? { sourceImageIndex: msg.sourceImageIndex } : {}) }
        : image,
      _requestUserId: agent.ownerId,
    });
  } catch (err) {
    error = err?.message || String(err);
    console.warn(`[Server] Failed to store Yeaft asset: ${error}`);
  }
  if (msg.deliveryId) {
    await sendToAgent(agent, {
      type: 'yeaft_asset_ack',
      deliveryId: msg.deliveryId,
      ok: stored,
      ...(!stored && /quota exceeded|invalid|unsupported|MIME|must be between|does not match|incomplete/i.test(error || '') ? { permanent: true } : {}),
      ...(error ? { error } : {}),
    });
  }
}

export async function handleAgentAssetChunk(agentId, agent, msg) {
  // Match whole-asset ownership. Agents without an owner cannot publish assets.
  if (!agent.ownerId || agent.encryptOutbound) return;
  const result = assetUploads.append(agent.ws, msg);
  if (result.status === 'complete') {
    await storeYeaftAsset(agentId, agent, { ...result.asset, deliveryId: msg.deliveryId }, result.data);
  } else if (result.status === 'invalid') {
    await sendToAgent(agent, { type: 'yeaft_asset_ack', deliveryId: msg.deliveryId, ok: false,
      permanent: true, error: 'Invalid Yeaft asset upload' });
  }
  // Busy, incomplete or expired uploads do not acknowledge durability. The
  // Agent retries them from offset zero using the existing durable outbox.
}

/**
 * Handle CLI/Yeaft output and interaction messages from agent.
 * Types: claude_output (legacy Claude/Copilot CLI output frame),
 *        yeaft_output / yeaft_session_output / session_output,
 *        chat_image, context_usage, execution_cancelled,
 *        background_task_started, background_task_output,
 *        slash_commands_update, compact_status, ask_user_question,
 *        conversation_mcp_update, error,
 *        btw_stream, btw_done, btw_error
 */
export async function handleAgentOutput(agentId, agent, msg) {
  switch (msg.type) {
    case SESSION_RETRY_RESULT:
      await routeSessionTurnRetryResult(agentId, agent, msg);
      break;

    case 'claude_output': {
      let lastMessageAt = null;
      // 保存消息到数据库
      try {
        const data = msg.data;
        if (data && msg.conversationId) {
          if (data.type === 'user' && data.message?.content) {
            const rawContent = data.message.content;
            const content = typeof rawContent === 'string'
              ? rawContent
              : (Array.isArray(rawContent) ? rawContent.map(b => b.text || '').join('') : JSON.stringify(rawContent));
            // Skip empty content — tool_result arrays produce '' which shouldn't be stored as user messages
            if (content) {
              // 检查 convInfo 上暂存的 expertSelections，保存为 metadata
              const conv = agent.conversations.get(msg.conversationId);
              // fix-usermsg-dup: pull the client-stamped id stashed by the
              // `chat` handler so the echo carries it back to the web for
              // optimistic-dedup, AND so the DB row preserves it for
              // post-refresh `sync_messages_result` replay. Without the DB
              // half, refresh → resend would lose the dedup key and fall
              // back to the unreliable content-equality path.
              const clientMessageId = conv?._pendingClientMessageId || null;
              // Review M2 (Torvalds): build the payload first, then
              // clear the stash. Mixing mutation with build made the
              // delete look conditional on the JSON construction.
              const metaParts = {};
              if (conv?._pendingExperts) metaParts.experts = conv._pendingExperts;
              if (clientMessageId) metaParts.clientMessageId = clientMessageId;
              if (conv) {
                delete conv._pendingExperts;
                delete conv._pendingClientMessageId;
              }
              const metadata = Object.keys(metaParts).length > 0 ? JSON.stringify(metaParts) : null;
              const at = Date.now();
              const dbId = messageDb.add(msg.conversationId, 'user', content, 'user', null, null, metadata, at);
              lastMessageAt = at;
              msg.data.dbMessageId = dbId;
              if (clientMessageId) {
                msg.data.clientMessageId = clientMessageId;
              }
              // User-turn stats are recorded at the web send boundary so
              // inbound payload bytes are counted exactly once.
            }
          }
          if (data.type === 'assistant' && data.message?.content) {
            let content;
            if (typeof data.message.content === 'string') {
              content = data.message.content;
            } else if (Array.isArray(data.message.content)) {
              content = data.message.content
                .filter(block => block.type === 'text' && block.text)
                .map(block => block.text)
                .join('');
            } else {
              content = JSON.stringify(data.message.content);
            }
            if (content) {
              const at = Date.now();
              const dbId = messageDb.add(msg.conversationId, 'assistant', content, 'assistant', null, null, null, at);
              lastMessageAt = at;
              msg.data.dbMessageId = dbId;
            }
          }
          if (data.type === 'assistant' && data.message?.content) {
            const contents = Array.isArray(data.message.content)
              ? data.message.content
              : [data.message.content];
            for (const item of contents) {
              if (item.type === 'tool_use') {
                messageDb.add(
                  msg.conversationId,
                  'assistant',
                  JSON.stringify(item.input || {}),
                  'tool_use',
                  item.name,
                  JSON.stringify(item.input || {})
                );
              }
            }
          }
          if (data.type === 'result') {
            const resultContent = typeof data.result === 'string'
              ? data.result
              : JSON.stringify(data.result);
            const truncated = resultContent.length > 10000
              ? resultContent.slice(0, 10000) + '...[truncated]'
              : resultContent;
            messageDb.add(msg.conversationId, 'tool', truncated, 'tool_result');
          }
        }
      } catch (e) {
        // 静默处理保存错误，不影响正常流程
      }
      await forwardToClients(agentId, msg.conversationId, {
        type: 'claude_output',
        conversationId: msg.conversationId,
        ...(lastMessageAt ? { messageActivity: { agentId, lastMessageAt } } : {}),
        data: msg.data
      });
      break;
    }

    case 'context_usage':
      await forwardToClients(agentId, msg.conversationId, {
        type: 'context_usage',
        conversationId: msg.conversationId,
        inputTokens: msg.inputTokens,
        maxTokens: msg.maxTokens,
        percentage: msg.percentage
      });
      break;

    case 'execution_cancelled': {
      const cancelledConv = agent.conversations.get(msg.conversationId);
      if (cancelledConv) {
        cancelledConv.processing = false;
      }
      await forwardToClients(agentId, msg.conversationId, {
        type: 'execution_cancelled',
        conversationId: msg.conversationId
      });
      await broadcastAgentList();
      break;
    }

    case 'background_task_started':
      console.log(`[Background] Task started: ${msg.task?.id} in conversation ${msg.conversationId}`);
      await forwardToClients(agentId, msg.conversationId, {
        type: 'background_task_started',
        conversationId: msg.conversationId,
        task: msg.task
      });
      break;

    case 'background_task_output':
      await forwardToClients(agentId, msg.conversationId, {
        type: 'background_task_output',
        conversationId: msg.conversationId,
        taskId: msg.taskId,
        task: msg.task,
        newOutput: msg.newOutput
      });
      break;

    case 'subagent_started':
    case 'subagent_message':
    case 'subagent_completed':
      await forwardToClients(agentId, msg.conversationId, msg);
      break;

    case 'slash_commands_update': {
      const isYeaftCommandSet = msg.commandSet === 'yeaft';
      let slashCommandDescriptions;
      if (isYeaftCommandSet) {
        // Yeaft publishes an authoritative hot-reload snapshot. Keep it out of
        // the Claude cache used by agent_selected and clear removed descriptions.
        agent.yeaftSlashCommands = msg.slashCommands || [];
        if (msg.slashCommandDescriptions) {
          agent.yeaftSlashCommandDescriptions = { ...msg.slashCommandDescriptions };
        }
        slashCommandDescriptions = agent.yeaftSlashCommandDescriptions || {};
      } else {
        // Claude Chat remains the legacy/default command set selected clients receive.
        agent.slashCommands = msg.slashCommands || [];
        if (msg.slashCommandDescriptions) {
          agent.slashCommandDescriptions = { ...agent.slashCommandDescriptions, ...msg.slashCommandDescriptions };
        }
        slashCommandDescriptions = agent.slashCommandDescriptions || {};
      }
      const commandSet = msg.commandSet ? { commandSet: msg.commandSet } : {};
      if (msg.conversationId === '__preload__') {
        // Agent-level preload: broadcast to all owner clients with agentId.
        for (const [, client] of webClients) {
          if (client.authenticated && (CONFIG.skipAuth || agent.ownerId === client.userId)) {
            await sendToWebClient(client, {
              type: 'slash_commands_update',
              agentId,
              ...commandSet,
              slashCommands: msg.slashCommands,
              slashCommandDescriptions,
            });
          }
        }
      } else {
        // Per-conversation update. Preserve commandSet so the web store can
        // isolate Yeaft snapshots from the Claude agent-level fallback.
        await forwardToClients(agentId, msg.conversationId, {
          type: 'slash_commands_update',
          agentId,
          conversationId: msg.conversationId,
          ...commandSet,
          slashCommands: msg.slashCommands,
          slashCommandDescriptions,
        });
      }
      break;
    }

    case 'compact_status':
      console.log(`[Compact] Status: ${msg.status} for conversation ${msg.conversationId}`);
      await forwardToClients(agentId, msg.conversationId, {
        type: 'compact_status',
        conversationId: msg.conversationId,
        status: msg.status,
        message: msg.message
      });
      break;

    case 'ask_user_question':
      console.log(`[AskUser] Question for conversation ${msg.conversationId}, requestId: ${msg.requestId}`);
      // Persist requestId + questions into the AskUserQuestion tool_use DB record
      try {
        if (msg.conversationId && msg.requestId) {
          // Search enough messages to find the tool_use record (may be far from latest
          // if there was a lot of streaming output between tool_use and ask_user_question)
          const recent = messageDb.getRecent(msg.conversationId, 100);
          // Find the LATEST unlinked AskUserQuestion (search from newest to oldest)
          let askMsg = null;
          for (let i = recent.length - 1; i >= 0; i--) {
            const m = recent[i];
            if (m.message_type === 'tool_use' && m.tool_name === 'AskUserQuestion') {
              // Check if already linked to a different requestId
              if (m.metadata) {
                try {
                  const existing = JSON.parse(m.metadata);
                  if (existing.askRequestId && existing.askRequestId !== msg.requestId) continue;
                } catch { /* proceed */ }
              }
              askMsg = m;
              break;
            }
          }
          if (askMsg) {
            messageDb.updateMetadata(askMsg.id, JSON.stringify({
              askRequestId: msg.requestId,
              askQuestions: msg.questions
            }));
          }
        }
      } catch (e) {
        // Silent — don't block the main flow
      }
      await forwardToClients(agentId, msg.conversationId, {
        type: 'ask_user_question',
        conversationId: msg.conversationId,
        requestId: msg.requestId,
        questions: msg.questions
      });
      break;

    case 'conversation_mcp_update':
      await forwardToClients(agentId, msg.conversationId, {
        type: 'conversation_mcp_update',
        conversationId: msg.conversationId,
        servers: msg.servers,
        serverTools: msg.serverTools
      });
      break;

    case 'error':
      await forwardToClients(agentId, msg.conversationId, {
        type: 'error',
        conversationId: msg.conversationId,
        message: msg.message
      });
      break;

    case 'btw_stream':
      await forwardToClients(agentId, msg.conversationId, {
        type: 'btw_stream',
        conversationId: msg.conversationId,
        delta: msg.delta
      });
      break;

    case 'btw_done':
      await forwardToClients(agentId, msg.conversationId, {
        type: 'btw_done',
        conversationId: msg.conversationId
      });
      break;

    case 'btw_error':
      await forwardToClients(agentId, msg.conversationId, {
        type: 'btw_error',
        conversationId: msg.conversationId,
        error: msg.error
      });
      break;

    case 'pong_session': {
      // Forward pong to specific client (if clientId provided) or broadcast
      if (msg.clientId) {
        const targetClient = webClients.get(msg.clientId);
        if (targetClient) {
          await sendToWebClient(targetClient, {
            type: 'pong_session',
            conversationId: msg.conversationId,
            status: msg.status,
            isProcessing: msg.isProcessing,
            currentTool: msg.currentTool
          });
        }
      } else {
        await forwardToClients(agentId, msg.conversationId, {
          type: 'pong_session',
          conversationId: msg.conversationId,
          status: msg.status,
          isProcessing: msg.isProcessing,
          currentTool: msg.currentTool
        });
      }
      break;
    }

    case 'chat_image': {
      // Image from Claude response (tool screenshots, etc.) — persisted on agent side,
      // cached on server in previewFiles for web client serving via /api/preview/:fileId
      const dataSize = msg.data ? Buffer.byteLength(msg.data, 'base64') : 0;
      if (dataSize > 10 * 1024 * 1024) {
        console.warn(`[Server] Chat image too large: ${dataSize} bytes, skipping`);
        break;
      }
      const fileId = randomUUID();
      const token = randomUUID();
      previewFiles.set(fileId, {
        buffer: Buffer.from(msg.data, 'base64'),
        mimeType: msg.mimeType,
        filename: msg.filename || `chat-${Date.now()}.png`,
        createdAt: Date.now(),
        token
      });
      await forwardToClients(agentId, msg.conversationId, {
        type: 'chat_image',
        conversationId: msg.conversationId,
        fileId,
        previewToken: token,
        mimeType: msg.mimeType
      });
      console.log(`[Server] Cached chat image: fileId=${fileId}, conv=${msg.conversationId}, mime=${msg.mimeType}`);
      break;
    }

    case 'yeaft_asset_put':
      await storeYeaftAsset(agentId, agent, msg, msg.image?.previewData?.data);
      break;

    case 'yeaft_output':
    case 'yeaft_session_output':
    case 'session_output': {
      if (isRetiredDreamEvent(msg.event)) break;
      const activityEvent = msg.event;
      const isActivityHint = activityEvent?.type === 'session_message_activity';
      // Older Agents echo the user message after its first turn; use that
      // as evidence during rolling upgrades, never a reconnect or a rename.
      if (isActivityHint || (activityEvent?.type === 'session_message' && activityEvent.text)) {
        const sessionId = msg.sessionId;
        const lastMessageAt = isActivityHint ? activityEvent.lastMessageAt
          : (activityEvent.messageTs ?? activityEvent.ts);
        try {
          if (yeaftSessionDb.recordMessageActivity(agent.ownerId, agentId, sessionId, lastMessageAt)) {
            for (const [, client] of webClients) {
              if (client.authenticated && client.userId === agent.ownerId) {
                await sendToWebClient(client, { type: 'session_message_activity', agentId, sessionId, lastMessageAt });
              }
            }
          }
        } catch (error) {
          console.warn(`[Server] session activity relay failed for ${agentId}:`, error.message);
        }
        if (isActivityHint) break;
      }
      // Journal terminal identities before the first await/broadcast, even if
      // there are no browsers online. Session reads can then clear older runs
      // that a freshly hydrated client has never received itself.
      scheduledTaskReceiptDb.recordNotificationRun(agent.ownerId, agentId, msg.event);
      const data = hydrateInlinePreviewData(msg.data, agentId, msg.sessionId);
      let event = await syncYeaftSessionMetadata(agentId, agent, msg.event);
      if ((event?.type === 'session_list_updated' || event?.type === 'session_crud_result') && agent.ownerId) {
        event = {
          ...event,
          projects: yeaftProjectDb.listForAgent(agent.ownerId, agentId),
          projectsAuthoritative: true,
        };
      }
      // Task notifications are live owner events, never request-client events.
      // Do not widen this boundary in skip-auth mode when an owner is known.
      const taskNotification = event?.type === 'scheduled_task_notification';
      const taskResult = event?.type === 'session_crud_result'
        && (['update_task', 'run_task'].includes(event.op) || event.session?.task);
      const configResult = event?.type === 'session_crud_result' && event.op === 'update_config';
      let catalogChanged = !!((taskResult || configResult) && event.ok && event.session?.id);
      if (event?.type === 'yeaft_status') {
        agent.yeaftStatus = event;
        await broadcastAgentList();
      }
      if (event?.type === 'vp_turn_end') {
        userStatsDb.recordTurnCompleted(agent.ownerId, event.ts || Date.now());
      }
      if (event?.type === 'session_roster_changed' && agent.ownerId && event.sessionId) {
        try {
          const existing = yeaftSessionDb.getForAgent(agent.ownerId, agentId, event.sessionId);
          if (existing) {
            yeaftSessionDb.upsertFromSnapshot(agent.ownerId, agentId, {
              id: event.sessionId,
              name: event.name != null ? event.name : (existing.name || event.sessionId),
              roster: Array.isArray(event.roster) ? event.roster : (existing.roster || []),
              defaultVpId: Object.hasOwn(event, 'defaultVpId') ? event.defaultVpId : (existing.defaultVpId || null),
              workDir: existing.workDir || '',
              config: existing.config || {},
              ...(existing.task ? { task: existing.task } : {}),
              announcement: typeof event.announcement === 'string'
                ? event.announcement
                : (existing.announcement || ''),
              createdAt: existing.createdAt || Date.now(),
              metadataUpdatedAt: event.metadataUpdatedAt || existing.metadataUpdatedAt || existing.createdAt || null,
            });
            catalogChanged = true;
          }
        } catch (e) {
          console.warn(`[Server] yeaft roster persist failed for agent ${agentId}:`, e?.message || e);
        }
      }
      if (msg.perfTraceId) {
        recordPerfTraceEvent({
          traceId: msg.perfTraceId,
          source: 'server',
          phase: 'relay.agent_output_received',
          at: Date.now(),
          userId: agent.ownerId || null,
          agentId,
          sessionId: msg.sessionId || null,
          vpId: msg.vpId || null,
          turnId: msg.turnId || null,
          threadId: msg.threadId || null,
          messageType: data?.type || msg.event?.type || msg.type,
          bytes: Buffer.byteLength(JSON.stringify(msg)),
        });
      }
      // History request completions are client-scoped; live Session output stays
      // broadcast to every authenticated tab owned by this user.
      const hasRequestedClient = !taskNotification
        && typeof msg._requestClientId === 'string' && !!msg._requestClientId;
      const requestedClient = hasRequestedClient ? webClients.get(msg._requestClientId) : null;
      const restrictToOwner = taskNotification || taskResult;
      const outputClients = hasRequestedClient
        ? (requestedClient ? [[msg._requestClientId, requestedClient]] : [])
        : (CONFIG.skipAuth && !restrictToOwner ? webClients : webClients.entriesForUser(agent.ownerId));
      let sendOutput;
      // Forward Yeaft Session output to all authenticated clients of this agent's owner.
      // Payload carries { conversationId, data } (assistant output frame) or { event } (metadata).
      //
      // Compatibility: accept neutral aliases from newer agents, but always
      // relay the legacy `yeaft_output` envelope so older web bundles continue
      // to render during rolling upgrades.
      //
      // Envelope passthrough — every field the agent stamped on the envelope
      // (groupId, vpId, turnId) MUST be forwarded verbatim. The
      // frontend uses vpId + turnId in `handleYeaftOutput` to set
      // `_currentYeaftVpId` / `_currentYeaftTurnId`, which in turn drive
      // `stampSpeakerOnVpMessage` so streaming assistant deltas get a
      // `speakerVpId`. Without that, MessageList falls through from
      // VpTurnBlock (with avatar) to a plain AssistantTurn (no avatar) —
      // the bug v0.1.756 fixed. Keep this spread in sync with the agent
      // side `sendSessionOutputFrame` / `sendSessionEvent` in agent/yeaft/web-bridge.js.
      //
      // (2026-05-13: `featureId` field dropped from the envelope along
      // with the rest of the Feature system.)
      //
      // Forward semantics: `!= null` (not truthy) — a relay should
      // pass through whatever was stamped, including empty strings. IDs
      // are non-empty in practice, but we don't want the relay silently
      // eating a legitimate "" or 0 if one ever shows up.
      for (const [, c] of outputClients) {
        // Check at delivery time too: a receipt may arrive while an earlier
        // client's async send is pending. Never mute later runs or metadata.
        if (taskNotification && scheduledTaskReceiptDb.has(
          agent.ownerId, agentId, event.sessionId, event.runId,
        )) break;
        const ownerMatches = restrictToOwner
          ? !!agent.ownerId && c.userId === agent.ownerId
          : CONFIG.skipAuth || c.userId === agent.ownerId;
        if (c.authenticated && ownerMatches) {
          // Correlated ingress rejection, not an assistant result. Keep the
          // top-level Session error envelope supported by older Web bundles.
          if (hasRequestedClient && msg.sessionId && !msg.turnId && data?.type === 'error'
              && typeof data.clientMessageId === 'string' && data.clientMessageId) {
            await sendToWebClient(c, { type: 'error', agentId, sessionId: msg.sessionId,
              conversationId: msg.conversationId || null, clientMessageId: data.clientMessageId,
              id: data.clientMessageId, code: data.code, message: data.message });
            continue;
          }
          sendOutput ??= prepareWebClientSend({
            type: 'yeaft_output',
            conversationId: msg.conversationId,
            ...(msg.perfTraceId != null ? { perfTraceId: msg.perfTraceId } : {}),
            ...(msg.requestId != null ? { requestId: msg.requestId } : {}),
            // Stamp the source agent so the web sessions store can keep
            // per-agent rosters (cross-agent listing in the unified
            // sidebar). Older web bundles ignore the extra field.
            agentId: agentId,
            ...(msg.sessionId != null ? { sessionId: msg.sessionId } : {}),
            ...(msg.vpId != null ? { vpId: msg.vpId } : {}),
            ...(msg.turnId != null ? { turnId: msg.turnId } : {}),
            ...(msg.userTurnId != null ? { userTurnId: msg.userTurnId } : {}),
            ...(msg.threadId != null ? { threadId: msg.threadId } : {}),
            data,
            event,
          });
          await sendOutput(c);
          if (msg.perfTraceId) {
            recordPerfTraceEvent({
              traceId: msg.perfTraceId,
              source: 'server',
              phase: 'relay.forward_to_web',
              at: Date.now(),
              userId: c.userId || null,
              agentId,
              sessionId: msg.sessionId || null,
              vpId: msg.vpId || null,
              turnId: msg.turnId || null,
              threadId: msg.threadId || null,
              messageType: data?.type || msg.event?.type || msg.type,
            });
          }
        }
      }
      // Nested `session_list_updated` events carry the same authoritative
      // snapshot as the top-level alias below. Re-project the server-owned
      // catalog after reconciliation so the unified sidebar updates in both
      // local no-auth and deployed runtimes. Roster changes are handled by
      // their own metadata branch above.
      if ((event?.type === 'session_list_updated' || catalogChanged) && agent.ownerId) {
        await broadcastSessionCatalog(agent.ownerId);
      }
      break;
    }

    case 'session_collaboration_check': {
      const { requestId, ownerId, sourceSessionId, sessionId } = msg;
      const validId = id => typeof id === 'string' && id.length <= 128 && /^session_[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id);
      if (agents.get(agentId) !== agent || !agent.capabilities?.includes('session_collaboration')
          || typeof requestId !== 'string' || !/^[a-f0-9-]{36}$/.test(requestId)
          || !validId(sourceSessionId) || !validId(sessionId) || sourceSessionId === sessionId) break;
      let projectContext = null;
      let sessionName = null;
      let sourceSessionName = null;
      if (!CONFIG.skipAuth && agent.ownerId && agent.ownerId === ownerId && userDb.isActive(ownerId)) {
        const from = yeaftSessionDb.getForAgent(ownerId, agentId, sourceSessionId);
        const to = yeaftSessionDb.getForAgent(ownerId, agentId, sessionId);
        if (from?.isArchived === false && !from.task && to?.isArchived === false && !to.task) {
          projectContext = yeaftProjectDb.contextForSession(ownerId, agentId, sessionId)
            || { projectId: null, projectName: null, projectInstruction: '', sessionIds: [] };
          sessionName = to.name || sessionId;
          sourceSessionName = from.name || sourceSessionId;
        }
      }
      await sendToAgent(agent, { type: 'session_collaboration_checked', requestId, sourceSessionId, sessionId,
        ok: Boolean(projectContext),
        ...(projectContext ? { projectContext, sessionName, sourceSessionName } : {}) },
      { shouldSend: () => agents.get(agentId) === agent && (!projectContext || agent.ownerId === ownerId) });
      break;
    }

    case 'session_collaboration_list': {
      const { requestId, ownerId, sourceSessionId, query, cursor } = msg;
      const validId = id => typeof id === 'string' && id.length <= 128 && /^session_[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id);
      if (agents.get(agentId) !== agent || !agent.capabilities?.includes('session_collaboration_natural')
          || typeof requestId !== 'string' || !/^[a-f0-9-]{36}$/.test(requestId)
          || !validId(sourceSessionId)) break;
      const filterText = typeof query === 'string' ? query.trim().slice(0, 160).toLocaleLowerCase() : '';
      const startOffset = Number.isInteger(cursor) && cursor > 0 ? cursor : 0;
      const MAX_LIST_BYTES = 24 * 1024;
      let sessions = null;
      let truncated = false;
      let nextCursor = null;
      if (!CONFIG.skipAuth && agent.ownerId && agent.ownerId === ownerId && userDb.isActive(ownerId)) {
        const from = yeaftSessionDb.getForAgent(ownerId, agentId, sourceSessionId);
        if (from?.isArchived === false && !from.task) {
          const projectNameBySession = new Map();
          for (const project of yeaftProjectDb.listForAgent(ownerId, agentId)) {
            for (const sid of project.sessionIds || []) {
              if (sid) projectNameBySession.set(sid, project.name || null);
            }
          }
          const allRows = yeaftSessionDb.getByAgent(agentId)
            .filter(row => row && row.userId === ownerId && row.isArchived === false && !row.task
              && validId(row.id) && row.id !== sourceSessionId)
            .sort((a, b) => (b.lastMessageAt || b.updatedAt || 0) - (a.lastMessageAt || a.updatedAt || 0));
          const matched = [];
          for (const row of allRows) {
            const projectName = projectNameBySession.get(row.id) || null;
            const entry = {
              sessionId: row.id,
              name: (typeof row.name === 'string' && row.name.trim() ? row.name.trim().slice(0, 160) : row.id),
              ...(projectName ? { projectName: String(projectName).slice(0, 120) } : {}),
              ...(typeof row.workDir === 'string' && row.workDir.trim() ? { workDir: row.workDir.trim().slice(0, 512) } : {}),
              ...(Number.isFinite(row.lastMessageAt) ? { lastMessageAt: row.lastMessageAt } : {}),
              ...(Number.isFinite(row.updatedAt) ? { updatedAt: row.updatedAt } : {}),
            };
            if (filterText) {
              const haystack = `${entry.name}\n${entry.sessionId}\n${entry.projectName || ''}\n${entry.workDir || ''}`.toLocaleLowerCase();
              if (!haystack.includes(filterText)) continue;
            }
            matched.push(entry);
          }
          const page = [];
          let bytes = 256;
          for (let i = startOffset; i < matched.length; i += 1) {
            const entry = matched[i];
            const entryBytes = Buffer.byteLength(JSON.stringify(entry), 'utf8') + 2;
            if (page.length >= 200 || (page.length > 0 && bytes + entryBytes > MAX_LIST_BYTES)) {
              truncated = true;
              nextCursor = i;
              break;
            }
            bytes += entryBytes;
            page.push(entry);
          }
          sessions = page;
        }
      }
      await sendToAgent(agent, {
        type: 'session_collaboration_listed',
        requestId,
        sourceSessionId,
        ok: Array.isArray(sessions),
        ...(Array.isArray(sessions) ? { sessions, truncated, ...(nextCursor ? { nextCursor } : {}) } : {}),
      }, { shouldSend: () => agents.get(agentId) === agent && (!sessions || agent.ownerId === ownerId) });
      break;
    }

    case 'yeaft_auto_route_commit_project': {
      const requestId = typeof msg.requestId === 'string' ? msg.requestId.trim().slice(0, 160) : '';
      const commitToken = typeof msg.commitToken === 'string' ? msg.commitToken.trim() : '';
      const sessionId = typeof msg.sessionId === 'string' && msg.sessionId.trim()
        ? msg.sessionId.trim()
        : (typeof msg.session?.id === 'string' ? msg.session.id.trim() : '');
      const requestedProjectId = typeof msg.projectId === 'string' ? msg.projectId.trim() : '';
      const emptyContext = {
        projectId: null,
        projectName: null,
        projectInstruction: '',
        sessionIds: [],
      };
      const respondCommit = async (ok, projectContext = null) => {
        if (!commitToken && !requestId) return;
        const resolved = projectContext && typeof projectContext === 'object' ? projectContext : emptyContext;
        await sendToAgent(agent, {
          type: 'yeaft_auto_route_project_committed',
          requestId: requestId || null,
          commitToken: commitToken || null,
          sessionId: sessionId || null,
          ok: ok === true,
          projectId: resolved.projectId || null,
          projectContext: resolved,
        });
      };

      const dispatch = consumePendingAutoRouteProjectDispatch(agentId, commitToken);
      if (!dispatch || !sessionId || !requestedProjectId) {
        await respondCommit(false, emptyContext);
        break;
      }
      const ownerId = dispatch.ownerId;
      if ((agent?.ownerId && agent.ownerId !== ownerId)
          || !dispatch.allowedProjectIds.has(requestedProjectId)) {
        await respondCommit(false, emptyContext);
        break;
      }

      let freshContext = null;
      let assigned = false;
      try {
        const result = transaction(() => {
          const existing = yeaftSessionDb.getForAgent(ownerId, agentId, sessionId);
          // Only a brand-new, non-archived Session can accept an auto-route Project commit.
          // If the Session already existed in SQLite (e.g. replayed commit after user ungrouped it),
          // refuse to re-attach it.
          if (existing) {
            return { assigned: false, context: yeaftProjectDb.contextForSession(ownerId, agentId, sessionId) };
          }
          const sessionSnapshot = msg.session && typeof msg.session === 'object'
            ? { ...msg.session, id: sessionId }
            : { id: sessionId, name: sessionId, createdAt: new Date().toISOString() };
          if (sessionSnapshot.isArchived) {
            return { assigned: false, context: null };
          }
          yeaftSessionDb.upsertFromSnapshot(ownerId, agentId, sessionSnapshot);
          const outcome = yeaftProjectDb.assignNewSessionProject(
            ownerId,
            agentId,
            sessionId,
            requestedProjectId,
          );
          const ctx = yeaftProjectDb.contextForSession(ownerId, agentId, sessionId);
          return { assigned: outcome?.assigned === true, context: ctx, sessionSnapshot };
        })();
        assigned = result.assigned === true;
        freshContext = result.context || null;
        if (result.sessionSnapshot) {
          agent.yeaftSessions ??= new Map();
          agent.yeaftSessions.set(sessionId, result.sessionSnapshot);
        }
      } catch (err) {
        console.warn(`[Server] Failed to commit auto-routed Session ${sessionId} to Project ${requestedProjectId}:`, err?.message || err);
        freshContext = null;
      }
      // Acknowledge immediately with the committed SQLite snapshot BEFORE
      // fan-out broadcasts so a concurrent mutation during catalog/sync fan-out
      // cannot delay or make this ACK stale relative to subsequent sync frames.
      await respondCommit(Boolean(freshContext?.projectId), freshContext || emptyContext);
      if (assigned) {
        await syncProjectContextsToAgents(ownerId, agentId);
        await broadcastSessionCatalog(ownerId);
      }
      break;
    }

    case 'yeaft_session_send_accepted': {
      // A receipt belongs to the socket that submitted the send, never to
      // another tab (nor a replacement socket that might have missed it).
      const client = webClients.get(msg._requestClientId);
      if (client?.authenticated && verifyAgentOwnership(agentId, client.userId, client.role)
          && typeof msg.sessionId === 'string' && msg.sessionId
          && typeof msg.clientMessageId === 'string' && msg.clientMessageId) {
        await sendToWebClient(client, { type: msg.type, agentId, sessionId: msg.sessionId,
          clientMessageId: msg.clientMessageId });
      }
      break;
    }

    case 'yeaft_session_routed': {
      const targetClient = msg._requestClientId ? webClients.get(msg._requestClientId) : null;
      const effectiveOwnerId = agent?.ownerId
        || (targetClient?.authenticated && verifyAgentOwnership(agentId, targetClient.userId, targetClient.role)
          ? targetClient.userId
          : null);
      if (typeof msg._autoRouteCommitToken === 'string' && msg._autoRouteCommitToken.trim()) {
        discardPendingAutoRouteProjectDispatch(agentId, msg._autoRouteCommitToken.trim());
      }
      let assignedProjectId = null;
      if (msg.ok && effectiveOwnerId && msg.decision === 'created' && msg.session?.id) {
        try {
          const existing = yeaftSessionDb.getForAgent(effectiveOwnerId, agentId, msg.session.id);
          const mergedSession = { ...existing, ...msg.session };
          yeaftSessionDb.upsertFromSnapshot(effectiveOwnerId, agentId, mergedSession);
          agent.yeaftSessions ??= new Map();
          agent.yeaftSessions.set(msg.session.id, mergedSession);
          assignedProjectId = yeaftProjectDb.contextForSession(effectiveOwnerId, agentId, msg.session.id)?.projectId || null;
          await broadcastSessionCatalog(effectiveOwnerId);
        } catch (err) {
          console.warn(`[Server] Failed to persist auto-routed Session ${msg.session.id}:`, err?.message || err);
        }
      }
      const targets = targetClient ? [[msg._requestClientId, targetClient]] : webClients;
      for (const [, c] of targets) {
        if (!c?.authenticated || !verifyAgentOwnership(agentId, c.userId, c.role)) continue;
        if (effectiveOwnerId && !CONFIG.skipAuth && c.userId !== effectiveOwnerId) continue;
        await sendToWebClient(c, {
          type: 'yeaft_session_routed',
          ok: msg.ok === true,
          agentId,
          requestId: msg.requestId ?? null,
          clientMessageId: msg.clientMessageId ?? null,
          sessionId: typeof msg.sessionId === 'string' ? msg.sessionId : null,
          decision: msg.decision === 'created' ? 'created' : (msg.decision === 'matched' ? 'matched' : null),
          tier: typeof msg.tier === 'string' ? msg.tier : null,
          title: typeof msg.title === 'string' ? msg.title.slice(0, 240) : null,
          sceneId: typeof msg.sceneId === 'string' ? msg.sceneId.slice(0, 64) : null,
          workDir: typeof msg.workDir === 'string' ? msg.workDir.slice(0, 512) : '',
          projectId: assignedProjectId,
          confidence: Number.isFinite(msg.confidence) ? msg.confidence : null,
          reason: typeof msg.reason === 'string' ? msg.reason.slice(0, 400) : '',
          decisionModel: typeof msg.decisionModel === 'string' ? msg.decisionModel.slice(0, 160) : null,
          ...(typeof msg.routeSource === 'string' ? { routeSource: msg.routeSource.slice(0, 32) } : {}),
          ...(msg.ok === true && (msg.delivery === 'appended' || msg.delivery === 'queued') ? { delivery: msg.delivery } : {}),
          ...(msg.answeredAskUser === true ? { answeredAskUser: true } : {}),
          ...(msg.ok !== true && typeof msg.code === 'string' ? { code: msg.code.slice(0, 64) } : {}),
          ...(msg.error ? { error: String(msg.error).slice(0, 400) } : {}),
        });
      }
      break;
    }

    case 'yeaft_history_outline': {
      const targetClient = msg._requestClientId ? webClients.get(msg._requestClientId) : null;
      if (targetClient?.authenticated && (CONFIG.skipAuth || targetClient.userId === agent.ownerId)) {
        await sendToWebClient(targetClient, {
          type: 'yeaft_history_outline',
          agentId,
          requestId: msg.requestId ?? null,
          sessionId: msg.sessionId ?? null,
          results: Array.isArray(msg.results) ? msg.results : [],
          hasMore: !!msg.hasMore,
          nextBeforeSeq: msg.nextBeforeSeq ?? null,
          nextCursor: msg.nextCursor && typeof msg.nextCursor === 'object' ? msg.nextCursor : null,
          totalCount: Number.isFinite(msg.totalCount) ? msg.totalCount : null,
          ...(typeof msg.perfTraceId === 'string' ? { perfTraceId: msg.perfTraceId } : {}),
          ...(msg.error ? { error: msg.error } : {}),
        });
      }
      break;
    }

    case 'yeaft_history_search_result': {
      const targetClient = msg._requestClientId ? webClients.get(msg._requestClientId) : null;
      if (targetClient?.authenticated && (CONFIG.skipAuth || targetClient.userId === agent.ownerId)) {
        await sendToWebClient(targetClient, {
          type: 'yeaft_history_search_result',
          agentId,
          requestId: msg.requestId ?? null,
          sessionId: msg.sessionId ?? null,
          query: msg.query || '',
          senderKey: msg.senderKey || '',
          results: Array.isArray(msg.results) ? msg.results : [],
          hasMore: !!msg.hasMore,
          nextBeforeSeq: msg.nextBeforeSeq ?? null,
          nextCursor: msg.nextCursor && typeof msg.nextCursor === 'object' ? msg.nextCursor : null,
          ...(typeof msg.perfTraceId === 'string' ? { perfTraceId: msg.perfTraceId } : {}),
          ...(msg.error ? { error: msg.error } : {}),
        });
      }
      break;
    }

    case 'yeaft_history_window': {
      const targetClient = msg._requestClientId ? webClients.get(msg._requestClientId) : null;
      if (targetClient?.authenticated && (CONFIG.skipAuth || targetClient.userId === agent.ownerId)) {
        const messages = Array.isArray(msg.messages) ? projectConfirmedAssetImages(
          msg.messages.map(row => projectMessageAttachments(row, agentId, msg.sessionId)),
          { ownerId: agent.ownerId, agentId, sessionId: msg.sessionId },
        ) : [];
        await sendToWebClient(targetClient, {
          type: 'yeaft_history_window',
          agentId,
          requestId: msg.requestId ?? null,
          conversationId: msg.conversationId ?? null,
          sessionId: msg.sessionId ?? null,
          entryId: msg.entryId ?? null,
          indexGeneration: msg.indexGeneration ?? null,
          entryStartSeq: msg.entryStartSeq ?? null,
          entryEndSeq: msg.entryEndSeq ?? null,
          sourceMessageIds: Array.isArray(msg.sourceMessageIds) ? msg.sourceMessageIds : [],
          anchorMessageId: msg.anchorMessageId ?? null,
          anchorSeq: msg.anchorSeq ?? null,
          messages,
          oldestSeq: msg.oldestSeq ?? null,
          hasMoreBefore: !!msg.hasMoreBefore,
          rowCount: Number.isFinite(msg.rowCount) ? msg.rowCount : messages.length,
          byteCount: Number.isFinite(msg.byteCount) ? msg.byteCount : null,
          ...(msg.error ? { error: msg.error } : {}),
        });
      }
      break;
    }

    case 'yeaft_history_chunk': {
      const messages = Array.isArray(msg.messages)
        ? projectConfirmedAssetImages(
          msg.messages.map(row => projectMessageAttachments(row, agentId, msg.sessionId)),
          { ownerId: agent.ownerId, agentId, sessionId: msg.sessionId },
        )
        : [];
      // Forward a "load older messages" pagination chunk to the same
      // authenticated clients. Distinct from `yeaft_output` because the
      // frontend needs to PREPEND these older messages above the current
      // history (whereas yeaft_output flows through an append pipeline).
      if (msg.perfTraceId) {
        recordPerfTraceEvent({
          traceId: msg.perfTraceId,
          source: 'server',
          phase: 'relay.agent_output_received',
          at: Date.now(),
          userId: agent.ownerId || null,
          agentId,
          sessionId: msg.sessionId || null,
          messageType: msg.type,
          bytes: Buffer.byteLength(JSON.stringify(msg)),
          detail: { mode: msg.mode || 'older', count: messages.length },
        });
      }
      const hasRequestedClient = typeof msg._requestClientId === 'string' && !!msg._requestClientId;
      const requestedClient = hasRequestedClient ? webClients.get(msg._requestClientId) : null;
      const historyClients = hasRequestedClient
        ? (requestedClient ? [[msg._requestClientId, requestedClient]] : [])
        : (CONFIG.skipAuth ? webClients : webClients.entriesForUser(agent.ownerId));
      let sendHistory;
      for (const [, c] of historyClients) {
        if (c.authenticated && (CONFIG.skipAuth || c.userId === agent.ownerId)) {
          sendHistory ??= prepareWebClientSend({
            type: 'yeaft_history_chunk',
            agentId,
            conversationId: msg.conversationId,
            ...(msg.perfTraceId != null ? { perfTraceId: msg.perfTraceId } : {}),
            ...(msg.requestId != null ? { requestId: msg.requestId } : {}),
            ...(msg.sessionId != null ? { sessionId: msg.sessionId } : {}),
            messages,
            mode: msg.mode || 'older',
            oldestSeq: msg.oldestSeq ?? null,
            nextBeforeSeq: msg.nextBeforeSeq ?? msg.oldestSeq ?? null,
            hasMore: !!msg.hasMore,
            latestSeq: msg.latestSeq ?? null,
            afterSeq: msg.afterSeq ?? null,
            hasMoreAfter: !!msg.hasMoreAfter,
            streamId: msg.streamId ?? null,
            revision: msg.revision ?? null,
            turns: msg.turns ?? null,
            pageKind: msg.pageKind === 'gap' ? 'gap' : (msg.pageKind || null),
            gapStopAtSeq: msg.gapStopAtSeq ?? null,
            cacheEpoch: msg.cacheEpoch ?? null,
            ...(msg.error ? { error: msg.error } : {}),
          });
          await sendHistory(c);
          if (msg.perfTraceId) {
            recordPerfTraceEvent({
              traceId: msg.perfTraceId,
              source: 'server',
              phase: 'relay.forward_to_web',
              at: Date.now(),
              userId: c.userId || null,
              agentId,
              sessionId: msg.sessionId || null,
              messageType: msg.type,
            });
          }
        }
      }
      break;
    }

    case 'yeaft_dream_status':
    case 'yeaft_dream_result':
    case 'yeaft_dream_snapshot':
      // Retired UI: older Agents may still send these. Do not relay memory data.
      break;

    case 'yeaft_plugin_catalog_result': {
      const targetClient = msg._requestClientId ? webClients.get(msg._requestClientId) : null;
      if (targetClient?.authenticated && (CONFIG.skipAuth || targetClient.userId === agent.ownerId)) {
        await sendToWebClient(targetClient, {
          type: 'yeaft_plugin_catalog_result',
          agentId,
          requestId: msg.requestId || null,
          catalog: msg.catalog || { tools: [], skills: [], mcpServers: [] },
          ...(Object.prototype.hasOwnProperty.call(msg, 'skillDetail')
            ? { skillDetail: projectPluginSkillDetail(msg.skillDetail) } : {}),
          error: msg.error || null,
        });
      }
      break;
    }

    case 'yeaft_managed_skill_result': {
      const targetClient = msg._requestClientId ? webClients.get(msg._requestClientId) : null;
      if (targetClient?.authenticated && (CONFIG.skipAuth || targetClient.userId === agent.ownerId)) {
        await sendToWebClient(targetClient, {
          type: 'yeaft_managed_skill_result',
          agentId,
          requestId: msg.requestId || null,
          scope: msg.scope || null,
          sessionId: msg.sessionId || null,
          result: msg.result || null,
          catalog: msg.catalog || { tools: [], skills: [], skillSources: [], mcpServers: [] },
          error: msg.error || null,
        });
      }
      break;
    }

    case 'yeaft_tool_stats':
      // 2026-05-13: relay tool-call counters from the agent to the web
      // client that requested them. Whitelist `snapshot`/`registered`/
      // `unused` so a future schema bump can't leak unrelated fields,
      // and tolerate a `error` field for graceful failure replies.
      for (const [, c] of webClients) {
        if (c.authenticated && (CONFIG.skipAuth || c.userId === agent.ownerId)) {
          await sendToWebClient(c, {
            type: 'yeaft_tool_stats',
            ...(msg.snapshot && typeof msg.snapshot === 'object' ? { snapshot: msg.snapshot } : { snapshot: {} }),
            ...(Array.isArray(msg.registered) ? { registered: msg.registered } : { registered: [] }),
            ...(Array.isArray(msg.unused) ? { unused: msg.unused } : { unused: [] }),
            ...(msg.error != null ? { error: msg.error } : {}),
          });
        }
      }
      break;

    case 'session_list_updated': {
      // Server-side persistence for yeaft sessions. Mirror the agent's
      // authoritative snapshot into the `yeaft_sessions` table so the
      // unified sidebar can show this user's yeaft sessions across all
      // their agents (online or not) and survive reload. Pure shadow
      // store — agent's on-disk `~/.yeaft/sessions/` remains canonical.
      // Forwarding to the web continues unchanged below.
      // fix-yeaft-session-list-and-menu: decorate the outgoing snapshot
      // with the server-side pin state. The agent has no notion of
      // pinning (pin is UI metadata that lives in the `yeaft_sessions`
      // table); the web sessions store reads `pinned: true` off each
      // row in applySnapshot and mirrors it into chatStore.pinnedSessions
      // so chat + yeaft share a single pin registry for sort logic.
      //
      // Use one batch read (`getByAgent`) and a Set lookup instead of an
      // N+1 `get(id)` per row — relays this size hot path on every
      // snapshot per connected client.
      const syncedEvent = await syncYeaftSessionMetadata(agentId, agent, msg);
      const decoratedSessions = syncedEvent.sessions;
      await broadcastSessionCatalog(agent.ownerId);
      // Relay verbatim to web (agentId stamped so the web sessions store
      // can merge per-agent rosters).
      for (const [, c] of webClients) {
        if (c.authenticated && (CONFIG.skipAuth || c.userId === agent.ownerId)) {
          await sendToWebClient(c, {
            type: msg.type,
            agentId: agentId,
            sessions: decoratedSessions,
            projects: agent.ownerId ? yeaftProjectDb.listForAgent(agent.ownerId, agentId) : [],
            projectsAuthoritative: true,
          });
        }
      }
      break;
    }

    case 'session_roster_changed': {
      // Delta event — update only the affected session row. Same as
      // above: keep the DB shadow + forward to web.
      try {
        if (agent.ownerId && msg) {
          const sessionId = msg.sessionId;
          if (sessionId) {
            const existing = yeaftSessionDb.getForAgent(agent.ownerId, agentId, sessionId);
            // Roster-delta path is a cache update, not authoritative
            // creation. If we've never seen this row before, skip and
            // wait for the next full snapshot (which carries truthful
            // createdAt / workDir / config).
            if (!existing) break;
            const merged = {
              id: sessionId,
              name: msg.name != null ? msg.name : (existing?.name || sessionId),
              roster: Array.isArray(msg.roster)
                ? msg.roster
                : (existing?.roster || []),
              defaultVpId: Object.hasOwn(msg, 'defaultVpId')
                ? msg.defaultVpId
                : (existing?.defaultVpId || null),
              workDir: existing?.workDir || '',
              config: existing?.config || {},
              ...(existing?.task ? { task: existing.task } : {}),
              announcement: typeof msg.announcement === 'string'
                ? msg.announcement
                : (existing?.announcement || ''),
              createdAt: existing?.createdAt || Date.now(),
              metadataUpdatedAt: msg.metadataUpdatedAt || existing?.metadataUpdatedAt || existing?.createdAt || null,
            };
            yeaftSessionDb.upsertFromSnapshot(agent.ownerId, agentId, merged);
            await broadcastSessionCatalog(agent.ownerId);
          }
        }
      } catch (e) {
        console.warn(`[Server] yeaft roster persist failed for agent ${agentId}:`, e?.message || e);
      }
      for (const [, c] of webClients) {
        if (c.authenticated && (CONFIG.skipAuth || c.userId === agent.ownerId)) {
          await sendToWebClient(c, { ...msg, agentId: agentId });
        }
      }
      break;
    }

    case 'session_crud_result': {
      // Task-capable Agents may use the top-level CRUD alias. Normalize it to
      // the same requester-scoped envelope as nested task acknowledgements.
      if (['update_task', 'run_task'].includes(msg.op) || msg.session?.task) {
        const { type: _type, _requestClientId, ...event } = msg;
        await handleAgentOutput(agentId, agent, { type: 'yeaft_output', _requestClientId, event });
        break;
      }
      // Surface op result to the web (the only client that cares about
      // requestId routing). Keep the server shadow table in sync for list
      // probes too: entering Yeaft asks each connected agent for its opened
      // sessions, and that response must carry persisted server-side pin
      // state before it hits the web store.
      const syncedMsg = await syncYeaftSessionMetadata(agentId, agent, msg);
      const outboundMsg = agent.ownerId
        ? { ...syncedMsg, projects: yeaftProjectDb.listForAgent(agent.ownerId, agentId), projectsAuthoritative: true }
        : { ...syncedMsg, projects: [], projectsAuthoritative: true };
      // CRUD acknowledgements are not authoritative catalog snapshots. The
      // agent emits session_list_updated after mutations; broadcast only after
      // that reconciliation so create/rename cannot briefly project stale data.
      const catalogChanged = outboundMsg?.op === 'list'
        || (outboundMsg?.op === 'update_config' && outboundMsg.ok && outboundMsg.session?.id);
      if (catalogChanged) await broadcastSessionCatalog(agent.ownerId);
      for (const [, c] of webClients) {
        if (c.authenticated && (CONFIG.skipAuth || c.userId === agent.ownerId)) {
          await sendToWebClient(c, { ...outboundMsg, agentId: agentId });
        }
      }
      break;
    }

    case 'yeaft_debug_history_chunk': {
      const chunkIndex = Number(msg.chunkIndex);
      const chunkCount = Number(msg.chunkCount);
      const validChunk = Number.isSafeInteger(chunkIndex) && Number.isSafeInteger(chunkCount)
        && chunkCount > 1 && chunkIndex >= 0 && chunkIndex < chunkCount
        && typeof msg.data === 'string' && Buffer.byteLength(msg.data, 'utf8') <= 512 * 1024;
      if (!validChunk) break;
      // Advance only a strict 0..N-1 sequence. An out-of-order "final" frame
      // cannot consume a valid request, and every accepted frame renews the TTL.
      const advanced = advanceYeaftDebugRequestChunk({
        agentId, requestId: msg.requestId, sessionId: msg.sessionId,
        chunkIndex, chunkCount,
      });
      const pending = advanced?.pending || null;
      const targetClient = pending ? webClients.get(pending.clientId) : null;
      const ownerMatches = CONFIG.skipAuth || (
        pending?.userId === agent.ownerId && targetClient?.userId === pending.userId
      );
      if (targetClient?.authenticated && ownerMatches) {
        await sendToWebClient(targetClient, {
          type: 'yeaft_debug_history_chunk', agentId,
          requestId: msg.requestId, sessionId: msg.sessionId,
          chunkIndex, chunkCount, data: msg.data,
        });
      }
      break;
    }

    case 'yeaft_debug_history': {
      // Debug history is request/Turn scoped and may contain raw provider or
      // tool payloads. The Server registered this Agent + requestId after the
      // compound Session ownership check, so rolling upgrades remain safe even
      // when an older Agent does not echo the private browser client id.
      const pending = consumeYeaftDebugRequest({
        agentId,
        requestId: msg.requestId,
        sessionId: msg.sessionId,
      });
      const targetClient = pending ? webClients.get(pending.clientId) : null;
      const ownerMatches = CONFIG.skipAuth || (
        pending?.userId === agent.ownerId
        && targetClient?.userId === pending.userId
      );
      if (targetClient?.authenticated && ownerMatches) {
        await sendToWebClient(targetClient, {
          type: 'yeaft_debug_history',
          agentId,
          loops: Array.isArray(msg.loops) ? msg.loops : [],
          turns: Array.isArray(msg.turns) ? msg.turns : [],
          dreamEvents: [],
          ...(msg.projection && typeof msg.projection === 'object' ? { projection: msg.projection } : {}),
          ...(msg.sessionId != null ? { sessionId: msg.sessionId } : {}),
          ...(msg.threadId != null ? { threadId: msg.threadId } : {}),
          ...(msg.requestId != null ? { requestId: msg.requestId } : {}),
          ...(msg.requestKind != null ? { requestKind: msg.requestKind } : {}),
          ...(msg.search != null ? { search: msg.search } : {}),
          ...(msg.hasMore != null ? { hasMore: !!msg.hasMore } : {}),
          ...(msg.limit != null ? { limit: msg.limit } : {}),
          ...(msg.indexOnly != null ? { indexOnly: !!msg.indexOnly } : {}),
          ...(msg.detailTurnId != null ? { detailTurnId: msg.detailTurnId } : {}),
          ...(msg.error != null ? { error: msg.error } : {}),
        });
      }
      break;
    }

    default:
      return false; // Not handled
  }
  return true; // Handled
}
