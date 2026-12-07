import { userMessageRoute } from './yeaft-session-turns.js';
// Provider-neutral assistant output frame processing helpers.

import { resetProcessingWatchdog, stopProcessingWatchdog } from './watchdog.js';
import { markAllToolsCompleted } from './handlers/conversationHandler.js';
import { sameUserMessage } from './dedup.js';
import { normalizeSessionPeer } from '../../utils/session-collaboration.js';
import { applyToolResult, recordLiveSessionTool, recordLiveSessionToolResult } from './session-tool-details.js';
import { isQueryExecutionSettled } from './query-progress.js';
import { markTurnResponseKinds } from '../../utils/turn-response.js';
import { extractLatestAssistantPreview } from './yeaft-reply-preview.js';

function syncLiveReplyPreview(store, conversationId, frameAgentId, sessionId, turnId, explicitText = '', ts = null, {
  live = true,
  fromResult = false,
  rootId = null,
} = {}) {
  if (!store?.recordYeaftSessionPreview || !frameAgentId || !sessionId) return;
  const scopedTurnId = turnId || null;
  const scopedRootId = rootId || store._currentYeaftUserTurnId || null;
  if (explicitText) {
    store.recordYeaftSessionPreview(sessionId, frameAgentId, {
      text: explicitText,
      at: ts || Date.now(),
      kind: 'assistant',
      turnId: scopedTurnId,
      rootId: scopedRootId,
      live,
      fromResult,
    });
    return;
  }
  const latest = extractLatestAssistantPreview(store.messagesMap?.[conversationId], sessionId, scopedTurnId);
  if (latest.text) {
    store.recordYeaftSessionPreview(sessionId, frameAgentId, {
      text: latest.text,
      at: latest.at || ts || Date.now(),
      kind: 'assistant',
      turnId: latest.turnId || scopedTurnId,
      rootId: scopedRootId,
      live,
      fromResult,
    });
  }
}

function promoteOrInvalidateOutline(store, row, frameAgentId = null) {
  if (!frameAgentId) return false;
  if (store.promoteYeaftHistoryOutlineRow?.(row, frameAgentId)) return true;
  const sessionId = row?.sessionId ?? row?.groupId ?? store._currentYeaftSessionId ?? null;
  if (sessionId) return !!store.invalidateYeaftHistoryOutline?.(sessionId, frameAgentId);
  return false;
}

function normalizeUserVisibleContent(content) {
  let value = content;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if ((trimmed.startsWith('[') && trimmed.endsWith(']')) || (trimmed.startsWith('{') && trimmed.endsWith('}'))) {
      try { value = JSON.parse(trimmed); } catch { value = content; }
    }
  }
  if (Array.isArray(value)) {
    return value
      .map((part) => {
        if (typeof part === 'string') return part;
        if (!part || typeof part !== 'object') return '';
        if (part.type === 'text' && typeof part.text === 'string') return part.text;
        if (part.type === 'input_text' && typeof part.text === 'string') return part.text;
        return '';
      })
      .join('')
      .replace(/\n\n\[Uploaded files\][\s\S]*$/m, '')
      .trim();
  }
  if (value && typeof value === 'object') {
    if (typeof value.text === 'string') return value.text.trim();
    if (typeof value.content === 'string') return value.content.trim();
    return '';
  }
  return typeof value === 'string'
    ? value.replace(/\n\n\[Uploaded files\][\s\S]*$/m, '').trim()
    : '';
}

export function getOrCreateExecutionStatus(store, conversationId) {
  if (!store.executionStatusMap[conversationId]) {
    store.executionStatusMap[conversationId] = {
      currentTool: null,
      toolHistory: [],
      lastActivity: null
    };
  }
  return store.executionStatusMap[conversationId];
}

export function handleAssistantOutputFrame(store, conversationId, data, frameAgentId = null) {
  if (!conversationId) return;

  const sessionId = store._currentYeaftSessionId;
  const turnId = store._currentYeaftTurnId;
  const vpId = store._currentYeaftVpId;
  const threadId = store._currentYeaftThreadId || 'main';
  const nativeExecution = frameAgentId && sessionId && turnId && vpId
    ? { agentId: frameAgentId, conversationId, sessionId, turnId, vpId, threadId } : null;
  const liveToolOwner = nativeExecution && !data.history && !data.isHistory
    && !isQueryExecutionSettled(store, frameAgentId, conversationId, turnId) ? nativeExecution : null;
  const matchesToolScope = row => row.type === 'tool-use' && (!turnId || row.turnId === turnId)
    && (!nativeExecution || ((row.sessionId ?? row.groupId) === sessionId
      && (row.speakerVpId || row.vpId) === vpId && (row.threadId || 'main') === threadId
      && (!row.agentId || row.agentId === frameAgentId)));
  const execStatus = getOrCreateExecutionStatus(store, conversationId);
  execStatus.lastActivity = Date.now();

  resetProcessingWatchdog(store, conversationId);

  if (data.type === 'system') {
    if (data.subtype === 'init') {
      // Backend session is up (e.g. Copilot's ACP handshake finished) — clear
      // the connecting flag set when the row was created with a deferred boot.
      const conv = store.conversations.find(c => c.id === conversationId);
      if (conv && conv.connecting) conv.connecting = false;
      return;
    }
    if (data.message) {
      store.addMessageToConversation(conversationId, {
        type: 'system',
        content: typeof data.message === 'string' ? data.message : JSON.stringify(data.message, null, 2)
      });
    }
    return;
  }

  if (data.type === 'assistant') {
    const content = data.message?.content;
    if (!content) return;

    // A publication is an independent assistant row, not a text delta and not
    // a lifecycle boundary. Stable persisted identity makes delivery retries and
    // history/live overlap converge without appending the summary twice.
    if (data.message?.presentation) {
      if (!data.message.id || !store._currentYeaftSessionId || !store._currentYeaftTurnId) return;
      const existing = (store.messagesMap[conversationId] || []).find(row => (row.messageId || row.id) === data.message.id
        && row.sessionId === store._currentYeaftSessionId
        && (!frameAgentId || !row.agentId || row.agentId === frameAgentId));
      if (existing) return;
      store.finishStreamingForConversation(conversationId, { completeLifecycle: false });
      const row = store.addMessageToConversation(conversationId, {
        id: data.message.id, messageId: data.message.id, type: 'assistant',
        // Publication summaries are already ordinary text. JSON-looking prose
        // must not be decoded as transport blocks (copy/quote/replay need it verbatim).
        content: typeof content === 'string' ? content : normalizeUserVisibleContent(content),
        presentation: data.message.presentation,
        presentationCallId: data.message.presentationCallId,
        responseKind: data.message.responseKind === 'result' ? 'result' : 'progress',
        timestamp: data.ts || null, isStreaming: false,
        status: data.message.responseKind === 'result' ? 'completed' : 'pending',
        agentId: frameAgentId, sessionId: store._currentYeaftSessionId,
        vpId: store._currentYeaftVpId, turnId: store._currentYeaftTurnId,
        threadId: store._currentYeaftThreadId,
      });
      promoteOrInvalidateOutline(store, row, frameAgentId);
      if (!data.history && !data.isHistory) {
        syncLiveReplyPreview(store, conversationId, frameAgentId, sessionId, turnId,
          row?.presentation?.summary || row?.content || '', data.ts || Date.now());
      }
      return;
    }

    // New assistant message means all previous tools are done
    const msgs = store.messagesMap[conversationId] || [];
    for (const msg of msgs) {
      if (!msg.hasResult && matchesToolScope(msg)) {
        msg.hasResult = true;
      }
    }
    for (const t of execStatus.toolHistory) {
      if (t.status === 'running') t.status = 'done';
    }
    execStatus.currentTool = null;

    // content 可能是字符串或数组
    if (typeof content === 'string') {
      store.appendToAssistantMessageForConversation(conversationId, content, {
        id: data.message?.id || data.message?.messageId || null,
        ts: data.ts || data.message?.ts || data.message?.time || null,
        sessionId: store._currentYeaftSessionId || null,
        vpId: store._currentYeaftVpId || null,
        turnId: store._currentYeaftTurnId || null,
        threadId: store._currentYeaftThreadId || null,
      });
      if (!data.history && !data.isHistory) {
        syncLiveReplyPreview(store, conversationId, frameAgentId, sessionId, turnId, '', data.ts || Date.now());
      }
      return;
    }
    if (!Array.isArray(content)) return;

    // Empty content array = finish-streaming signal (text was fully streamed via deltas)
    if (content.length === 0) {
      store.finishStreamingForConversation(conversationId);
      return;
    }

    let appendedText = false;
    for (const block of content) {
      if (block.type === 'text') {
        appendedText = true;
        store.appendToAssistantMessageForConversation(conversationId, block.text, {
          id: data.message?.id || data.message?.messageId || null,
          ts: data.ts || data.message?.ts || data.message?.time || null,
          sessionId: store._currentYeaftSessionId || null,
          vpId: store._currentYeaftVpId || null,
          turnId: store._currentYeaftTurnId || null,
          threadId: store._currentYeaftThreadId || null,
        });
      } else if (block.type === 'image_asset' && block.image) {
        store.addMessageToConversation(conversationId, {
          type: 'chat-image', ...block.image,
          sessionId: store._currentYeaftSessionId || null,
          vpId: store._currentYeaftVpId || null,
          speakerVpId: store._currentYeaftVpId || null,
          turnId: store._currentYeaftTurnId || null,
          threadId: store._currentYeaftThreadId || null,
        });
      } else if (block.type === 'tool_use') {
        // Finish any in-progress streaming so typing dots reappear during tool execution.
        // Without this, isStreaming stays true on the assistant message, which suppresses
        // the typing indicator (showTypingDots = isProcessing && !hasStreamingMessage).
        // Tool execution ends the current text chunk, not the VP turn. Keep
        // lifecycle status pending until vp_turn_end / terminal result.
        store.finishStreamingForConversation(conversationId, { completeLifecycle: false });

        execStatus.currentTool = {
          name: block.name,
          input: block.input,
          startTime: Date.now()
        };
        execStatus.toolHistory.unshift({
          name: block.name,
          input: block.input,
          timestamp: Date.now(),
          status: 'running'
        });
        if (execStatus.toolHistory.length > 20) {
          execStatus.toolHistory.pop();
        }

        const toolRow = {
          type: 'tool-use',
          toolId: block.id || block.tool_use_id || null,
          toolName: block.name,
          toolInput: block.input,
          startTime: Number.isFinite(data.ts) && data.ts > 0 ? data.ts : Date.now(),
          isHistory: block.history === true || data.history === true || data.isHistory === true,
          sessionId: store._currentYeaftSessionId || null,
          vpId: store._currentYeaftVpId || null,
          turnId: store._currentYeaftTurnId || null,
          threadId: store._currentYeaftThreadId || null,
        };
        if (liveToolOwner) recordLiveSessionTool(store, liveToolOwner, toolRow);
        store.addMessageToConversation(conversationId, toolRow);
      }
    }
    if (appendedText && !data.history && !data.isHistory) {
      syncLiveReplyPreview(store, conversationId, frameAgentId, sessionId, turnId, '', data.ts || Date.now());
    }
  } else if (data.type === 'user') {
    // Yeaft and provider adapters may use a user-role frame for model-only
    // protocol messages. Tool results still need to update their ToolLine, but
    // this provenance must block the fallback human-bubble branch below.
    const sessionPeer = store._currentYeaftSessionId
      ? normalizeSessionPeer(data.message?.sessionPeer || data.sessionPeer) : null;
    const modelOnlyUserFrame = data.internal === true || data.message?.internal === true
      || (!sessionPeer && (data.userAuthored === false || data.message?.userAuthored === false));

    // Legacy Claude CLI quirk: skill/slash command local output (e.g.
    // /context, /cost) is echoed as a user frame whose content is wrapped
    // in <local-command-stdout>. Other providers (including Copilot CLI)
    // can ignore this branch by never emitting that marker.
    const rawUserContent = data.message?.content;
    const userContent = normalizeUserVisibleContent(rawUserContent);

    // NOTE: Compact-summary and <task-notification> filtering used to live
    // here as a defensive web-side guard. As of feat-claude-chat-subagent-
    // compact-toolline (agent/claude.js parseTaskNotification +
    // isCompactSummary), the agent rewrites both classes of "fake user
    // messages" into synthetic assistant.tool_use blocks (__SubagentResult,
    // __CompactSummary) BEFORE they ever reach this code path. Keeping a
    // second copy of the detection regex here would mean two places to keep
    // in sync — and worse, would silently drop the message when we want to
    // surface it as a ToolLine. If the agent ever fails to recognise a new
    // variant, the message will fall through and render as a user bubble;
    // that's a visible regression we can fix at the source, not a silent
    // data loss.

    // Filter legacy Claude CLI internal markers (not user-visible).
    // - <local-command-caveat> — CLI 内部 caveat 标记
    // - <command-name>/<command-message>/<command-args> — slash command 元数据
    if (typeof userContent === 'string') {
      if (userContent.includes('<local-command-caveat>') || userContent.includes('<command-name>')) {
        return;
      }
    }

    if (typeof userContent === 'string' && userContent.includes('<local-command-stdout>')) {
      const match = userContent.match(/<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/);
      if (match) {
        store.appendToAssistantMessageForConversation(conversationId, match[1].trim());
        store.finishStreamingForConversation(conversationId);
        return;
      }
      // If local-command-stdout tag exists but regex didn't match, log for debugging
      console.warn('[assistantOutput] local-command-stdout detected but regex failed, content length:', userContent.length);
    }

    let toolResults = [];

    if (data.tool_use_result) {
      const results = Array.isArray(data.tool_use_result) ? data.tool_use_result : [data.tool_use_result];
      toolResults = results;
    } else if (data.message?.content) {
      const content = data.message.content;
      const blocks = Array.isArray(content) ? content : [];
      toolResults = blocks.filter(b => b.type === 'tool_result');
    }

    if (toolResults.length > 0) {
      const msgs = store.messagesMap[conversationId] || [];

      for (const result of toolResults) {
        if (execStatus.toolHistory.length > 0) {
          const runningIdx = execStatus.toolHistory.findIndex(t => t.status === 'running');
          if (runningIdx >= 0) execStatus.toolHistory[runningIdx].status = 'done';
        }

        const resultToolUseId = result.tool_use_id || result.toolUseId || result.tool_call_id || result.toolCallId || null;
        if (liveToolOwner && !result.history && !result.isHistory) recordLiveSessionToolResult(store, liveToolOwner, resultToolUseId, result);
        const exact = resultToolUseId && msgs.findLast(row => matchesToolScope(row) && row.toolId === resultToolUseId);
        // A missing identified native call is not permission to complete a different one.
        const fallback = (!resultToolUseId || !nativeExecution) && !exact
          ? msgs.findLast(row => matchesToolScope(row) && !row.hasResult) : null;
        if (exact || fallback) applyToolResult(exact || fallback, result);
      }

      execStatus.currentTool = null;
    } else if (!modelOnlyUserFrame && ((typeof userContent === 'string' && userContent.trim()) || (Array.isArray(data.message?.attachments) && data.message.attachments.length > 0))) {
      // 普通用户消息（agent 广播回来的）
      // 发送端已通过 addMessage 本地添加，检查是否已存在以避免重复
      //
      // fix-usermsg-dup: prefer the server-stamped `clientMessageId` for
      // dedup. The shared `sameUserMessage` helper (web/stores/helpers/
      // dedup.js) encodes the canonical rule — id-equality when both
      // sides have an id, content-equality only as a legacy fallback.
      // See review I2 (Fowler) for why this lives in a single helper
      // rather than being reimplemented at each gate.
      const echoClientMsgId = sessionPeer ? null : data.message?.clientMessageId || data.clientMessageId || null;
      const route = userMessageRoute(store, frameAgentId, store._currentYeaftSessionId, echoClientMsgId || data.message?.id);
      const userTurnId = data.message?.userTurnId || store._currentYeaftUserTurnId || route?.userTurnId || null;
      const turnRelation = data.message?.turnRelation || data.message?.relation || route?.turnRelation || null;
      const persistedId = frameAgentId && store._currentYeaftSessionId
        && /^m\d+$/.test(data.message?.id || '') ? data.message.id : null;
      const echoCandidate = {
        type: 'user',
        content: userContent,
        clientMessageId: echoClientMsgId,
        ...(sessionPeer ? { sessionPeer, sessionId: store._currentYeaftSessionId, messageId: data.message?.id } : {}),
      };
      const msgs = store.messagesMap[conversationId] || [];
      const duplicate = msgs.some(m => sameUserMessage(m, echoCandidate));
      if (!duplicate) {
        const persistedUserRow = store.addMessageToConversation(conversationId, {
          ...(data.message?.id ? { id: data.message.id, messageId: data.message.id } : {}),
          ...(data.ts ? { ts: data.ts } : {}),
          ...(persistedId ? { persistedMessageId: persistedId } : {}),
          type: 'user',
          content: userContent,
          ...(sessionPeer ? { sessionPeer } : {}),
          ...(userTurnId ? { userTurnId } : {}),
          ...(turnRelation ? { turnRelation } : {}),
          // Preserve attachment metadata from agent history replay
          ...(data.message?.attachments ? { attachments: data.message.attachments } : {}),
          ...(data.message?.quote ? { quote: data.message.quote } : {}),
          // Stamp the echo id on the freshly-added message so any future
          // dedup pass (e.g. sync_messages_result merge) still matches.
          ...(echoClientMsgId ? { clientMessageId: echoClientMsgId } : {}),
          // Bug 1: forward original ts so history messages keep their real
          // timestamp instead of using arrival time.
        });
        promoteOrInvalidateOutline(store, persistedUserRow, frameAgentId);
        if (!data.history && !data.isHistory && frameAgentId && sessionId) {
          // A new live user message opens (or appends to) its user-turn root in the
          // Cosmos preview cache without consuming Classic unread state.
          store.recordYeaftSessionPreview?.(sessionId, frameAgentId, {
            beginTurn: true,
            rootId: userTurnId || echoClientMsgId || persistedUserRow?.id || null,
            aliasRootId: echoClientMsgId || null,
            relation: turnRelation || null,
            at: data.ts || Date.now(),
            preserveLiveIfInFlight: turnRelation === 'supplement',
          });
        }
      } else if (echoClientMsgId) {
        // Common live-send path (NOT a rare race): the dedup gate above
        // already collapsed the echo's row onto the optimistic row by
        // clientMessageId. The optimistic row never has a `dbMessageId`
        // or server-side `ts`/`id` — those only exist after the server
        // persists the message. Stamp them now so subsequent
        // `sync_messages_result` merges can match by `dbMessageId` in
        // addition to `clientMessageId`, and so any sort-by-server-ts
        // surfaces the correct ordering. Review T-I2 (Torvalds):
        // previous comment made this look like a rare race-loser
        // branch — it isn't, every successful send hits it.
        for (let i = msgs.length - 1; i >= 0; i--) {
          if (msgs[i].type === 'user' && msgs[i].clientMessageId === echoClientMsgId
              && (!frameAgentId || !store._currentYeaftSessionId
                || (msgs[i].sessionId ?? msgs[i].groupId) === store._currentYeaftSessionId)) {
            if (persistedId) msgs[i].persistedMessageId = persistedId;
            if (userTurnId) msgs[i].userTurnId = userTurnId;
            if (turnRelation) msgs[i].turnRelation = turnRelation;
            if (data.dbMessageId && !msgs[i].dbMessageId) msgs[i].dbMessageId = data.dbMessageId;
            if (data.message?.id && !msgs[i].messageId) {
              msgs[i].id = data.message.id;
              msgs[i].messageId = data.message.id;
            }
            if (data.ts && !msgs[i].ts) msgs[i].ts = data.ts;
            promoteOrInvalidateOutline(store, msgs[i], frameAgentId);
            break;
          }
        }
      }
    }
  } else if (data.type === 'result') {
    // CLI results finish the conversation. Native results finish only their
    // execution; sibling turns keep their processing state and watchdog.
    const resultConv = store.conversations.find(c => c.id === conversationId);
    if (!store._currentYeaftSessionId) {
      delete store.processingConversations[conversationId];
      stopProcessingWatchdog(store, conversationId);
      store.clearCliCosmosDismissedSignal?.(conversationId, frameAgentId || resultConv?.agentId || null);
    }

    // A terminal result also resolves the connecting state: either the backend
    // session booted (init already cleared it) or boot failed and surfaced this
    // error frame — either way the row is no longer "connecting".
    if (resultConv && resultConv.connecting) resultConv.connecting = false;

    // Clear per-VP turn tracking if this result belongs to a specific turnId.
    // `result` is the terminal frame for this VP turn. `vp_turn_end` normally
    // clears the session-scoped flag, but result is the older/stronger signal
    // and covers missed or reordered metadata events. Keep the idle check
    // session-scoped so sibling VP turns in the same session remain running.
    let completedYeaftSessionId = store._currentYeaftSessionId || null;
    let completedUserTurnId = store._currentYeaftUserTurnId || null;
    if (store._currentYeaftTurnId) {
      const activeTurn = Object.entries(store.activeVpTurns || {}).find(([, row]) => (
        (row?.turnId === store._currentYeaftTurnId
          || (!row?.turnId && row === store.activeVpTurns[store._currentYeaftTurnId]))
        && (!store._currentYeaftAgentId || !row?.agentId || row.agentId === store._currentYeaftAgentId)
      ));
      if (activeTurn) {
        const [, turn] = activeTurn;
        if (!completedYeaftSessionId && turn?.sessionId) completedYeaftSessionId = turn.sessionId;
        if (!completedUserTurnId && turn?.userTurnId) completedUserTurnId = turn.userTurnId;
      }
    }
    if (completedYeaftSessionId && store._currentYeaftTurnId) {
      store.completeYeaftTurnRuntime({ agentId: store._currentYeaftAgentId || null,
        sessionId: completedYeaftSessionId, vpId: store._currentYeaftVpId,
        turnId: store._currentYeaftTurnId, conversationId });
    }
    if (completedYeaftSessionId && typeof store.clearYeaftSessionProcessingIfIdle === 'function') {
      store.clearYeaftSessionProcessingIfIdle(completedYeaftSessionId, {
        agentId: store._currentYeaftAgentId || null,
      });
    }
    // A native conversation can contain other running Sessions and turns.
    // Fence stale agent-list processing only after all of them have settled.
    const hasSibling = Object.values(store.activeVpTurns || {}).some(turn =>
      turn.conversationId === conversationId
      || (store._currentYeaftAgentId && turn.agentId === store._currentYeaftAgentId));
    if (!hasSibling) {
      if (!store._closedAt) store._closedAt = {};
      store._closedAt[conversationId] = Date.now();
      if (!store._turnCompletedConvs) store._turnCompletedConvs = new Set();
      store._turnCompletedConvs.add(conversationId);
    }
    execStatus.currentTool = null;
    markAllToolsCompleted(store, conversationId, store._currentYeaftSessionId ? {
      sessionId: store._currentYeaftSessionId,
      vpId: store._currentYeaftVpId,
      turnId: store._currentYeaftTurnId,
      threadId: store._currentYeaftThreadId,
    } : null);
    const msgs = store.messagesMap[conversationId] || [];
    // ★ Display result text only when no assistant message exists for this turn.
    // Normal conversation: text was already streamed via 'assistant' messages,
    // so result_text is a duplicate — skip it.
    // Slash commands (/skills, /context): no assistant message was streamed,
    // result_text is the only output — append it.
    const resultText = data.result_text || '';
    if (typeof resultText === 'string' && resultText.trim()) {
      // Check if any assistant message exists in this turn (streaming or finished).
      // Walk backwards from the end; stop at the first user/human message (turn boundary).
      let hasAssistantInTurn = false;
      for (let i = msgs.length - 1; i >= 0; i--) {
        if (store._currentYeaftTurnId) {
          if (msgs[i].turnId !== store._currentYeaftTurnId) continue;
          if (msgs[i].type === 'assistant') { hasAssistantInTurn = true; break; }
        } else {
          if (msgs[i].type === 'assistant') { hasAssistantInTurn = true; break; }
          if (msgs[i].type === 'user') break;
        }
      }
      if (!hasAssistantInTurn) {
        store.appendToAssistantMessageForConversation(conversationId, resultText.trim());
      }
    }
    store.finishStreamingForConversation(conversationId);
    let resolvedResultReason = data.stopped ? 'aborted' : (data.is_error ? 'errored' : 'end_turn');
    if (completedYeaftSessionId && store._currentYeaftTurnId) {
      const settled = msgs.find(row => row.type === 'assistant' && row.turnId === store._currentYeaftTurnId
        && (row.sessionId ?? row.groupId) === completedYeaftSessionId
        && row.turnEndReason && row.turnEndDetail?.code !== 'runtime_reconciled');
      const brokerError = Object.values(store.vpStatuses || {}).some(status => (
        status?.agentId === store._currentYeaftAgentId && status.sessionId === completedYeaftSessionId
        && status.vpId === store._currentYeaftVpId
        && (Array.isArray(status.threads)
          ? status.threads.some(thread => thread.state === 'error'
            && (thread.threadId || 'main') === (store._currentYeaftThreadId || 'main'))
          : status.state === 'error')
      ));
      const reason = data.stopped ? 'aborted' : data.is_error || brokerError ? 'errored' : settled?.turnEndReason || 'end_turn';
      resolvedResultReason = reason;
      const event = { sessionId: completedYeaftSessionId, vpId: store._currentYeaftVpId,
        turnId: store._currentYeaftTurnId, reason };
      markTurnResponseKinds(msgs, event);
      for (const row of msgs) {
        if (row.type !== 'assistant' || row.turnId !== event.turnId
            || (row.sessionId ?? row.groupId) !== event.sessionId
            || (event.vpId && (row.speakerVpId || row.vpId) !== event.vpId)) continue;
        row.isStreaming = false;
        if (row.status && !['pending', 'completed'].includes(row.status)
            && row.turnEndDetail?.code !== 'runtime_reconciled') continue;
        row.status = ['end_turn', 'route_forward'].includes(reason) ? 'completed' : reason;
        row.turnEndReason = reason;
        row.turnEndAt = Date.now();
        if (row.turnEndDetail?.code === 'runtime_reconciled') delete row.turnEndDetail;
      }
    }
    if (!data.history && !data.isHistory && completedYeaftSessionId) {
      const resultAgentId = frameAgentId || store._currentYeaftAgentId;
      if (resolvedResultReason === 'end_turn') {
        syncLiveReplyPreview(store, conversationId, resultAgentId, completedYeaftSessionId, store._currentYeaftTurnId, '', data.ts || Date.now(), {
          live: false,
          fromResult: true,
          rootId: completedUserTurnId,
        });
      } else if (resultAgentId && store._currentYeaftTurnId) {
        store.recordYeaftSessionPreview?.(completedYeaftSessionId, resultAgentId, {
          cancelTurn: true,
          turnId: store._currentYeaftTurnId,
          rootId: completedUserTurnId,
          reason: resolvedResultReason,
        });
      }
    }
    const outlinePromoted = frameAgentId && store.promoteCompletedYeaftHistoryOutline?.(
      conversationId,
      store._currentYeaftTurnId || null,
      frameAgentId,
    );
    if (!outlinePromoted && completedYeaftSessionId && frameAgentId) {
      store.invalidateYeaftHistoryOutline?.(completedYeaftSessionId, frameAgentId);
    }
    // v0.1.768 — orphan sweep: when this is the last per-VP `result` for
    // the conversation, clear any stale `isStreaming: true` flag left
    // behind by a prior turn whose `result` was lost (WS hiccup, agent
    // restart, page reload). Without this, an orphan message persists
    // across the user-message turn fence and the VP shows '生成中'
    // forever. By this point `processingConversations[convId]` has
    // already been cleared above (line 189), so the operative gate
    // inside the helper is `activeVpTurns` being empty — i.e. every
    // concurrent fan-out peer has also drained. The helper still
    // re-checks both gates defensively so it stays safe if invoked
    // from any future call site.
    store.sweepStaleStreamingForConversation(conversationId);
    // VirtualTranscript bounds mounted DOM, not the Pinia source array. Prune at
    // the terminal boundary so streaming rows, pending AskUser cards, and
    // optimistic sends are never evicted mid-turn.
    if (completedYeaftSessionId && frameAgentId) {
      store.pruneConversationMessageRetention?.(
        conversationId,
        completedYeaftSessionId,
        frameAgentId,
      );
    }
  }
}
