import { fetchYeaftToolStats } from './helpers/tool-stats.js';
import { LEGACY_PRODUCT_SURFACES_ENABLED } from '../utils/legacy-product-surfaces.js';
import { touchTail } from './helpers/yeaft-tail-db.js';
import { RECENT_HISTORY_TURNS, tryDiskBootstrap, saveReloadTail, discardReloadTail } from './helpers/yeaft-reload-tail.js';
import { useAuthStore } from './auth.js';
import { availableSessionHistoryRows, sameSessionRoute, sessionNavigationHistory } from '../utils/session-navigation-history.js';
import {
  persistedYeaftUserMessageId, yeaftTurnDeletionFence, isYeaftTurnDeletionFenceCurrent,
  isYeaftTurnDeletionFrameCurrent, settleYeaftTurnDeletion, YEAFT_DELETE_TURN_TIMEOUT_MS,
} from './helpers/yeaft-turn-deletion.js';
import { readPersonUiPreferences, writePersonUiPreferences } from './helpers/person-ui-preference.js';
import {
  applySessionSidebarWidth, clampSessionSidebarWidth, readSessionSidebarWidth, writeSessionSidebarWidth,
} from './helpers/session-sidebar-width.js';
import { availableDigitalPersonAgents, resolveDigitalPersonAgentId } from '../utils/digital-person-agent.js';
import {
  currentWorkCenterBrowserOwner,
  isWorkCenterBrowserFenceCurrent,
  readWorkCenterBrowserState,
  subscribeWorkCenterBrowserOwner,
  writeWorkCenterDrafts,
  writeWorkCenterOutbox,
} from './helpers/work-center-browser-state.js';
import { composerModelCatalog, findCatalogModel, normalizeModelEffort } from '../utils/modelRefs.js';
import { setLocale, getLocale } from '../utils/i18n.js';
import { applyDocumentTheme } from '../utils/document-theme.js';
import { agentSupportsYeaftPlugins } from '../utils/yeaft-plugin-capability.js';
import { agentSupportsYeaftManagedSkills } from '../utils/yeaft-managed-skill-capability.js';
import { useUserPreferences } from '../utils/user-preferences.js';
import { clearLocalCosmosPreferences } from '../cosmos/constants.js';

// Helper modules
import * as wsHelpers from './helpers/websocket.js';
import * as agentRenameHelpers from './helpers/agent-rename.js';
import {
  canRetrySessionSend,
  confirmSessionSendsFromTurns,
  findRetryableSessionSendRow,
  getRetryableSessionSendPayload,
  interruptSessionSends,
  settleSessionSend,
  trackSessionSend,
} from './helpers/yeaft-send-delivery.js';
import * as pluginConfigHelpers from './helpers/plugin-config.js';
import * as scheduledTaskHelpers from './helpers/scheduled-tasks.js';
import * as msgHelpers from './helpers/messages.js';
import * as assistantOutputHelpers from './helpers/assistantOutput.js';
import * as handlerHelpers from './helpers/messageHandler.js';
import * as convHelpers from './helpers/conversation.js';
import * as sessionHelpers from './helpers/session.js';
import * as watchdogHelpers from './helpers/watchdog.js';
import { conversationRepositoryFor } from './helpers/conversation-repository.js';
import * as yeaftViewHelpers from './helpers/yeaft-view.js';
import * as yeaftAutoRouteHelpers from './helpers/yeaft-auto-route.js';
import {
  extractLatestAssistantPreview,
  recordYeaftSessionReplyPreview,
  reconcileYeaftReplyPreviewsFromStatuses,
  clearYeaftSessionReplyPreview,
  clearYeaftAgentAskPreviews,
  hasPendingOptimisticPreviewRoot,
  isModelReentryTask,
} from './helpers/yeaft-reply-preview.js';
import {
  clearYeaftConversationPromotion,
  migrateYeaftConversationState,
  pendingYeaftConversationPromotion,
  rememberYeaftConversationPromotion,
  retargetYeaftConversationPromotion,
} from './helpers/yeaft-conversation-state.js';
import {
  isRetiredYeaftConversation,
  resolveCurrentYeaftConversation,
  retireYeaftConversation,
  reviveYeaftConversation,
} from './helpers/yeaft-conversation-generation.js';
import { incVpTyping, decVpTyping } from './helpers/vp-typing.js';
import { selectActiveConversationId } from './helpers/active-conv.js';
import { trimDebugRetention } from './helpers/debug-retention.js';
import {
  beginCatalogMutation,
  beginChatHistoryRequest,
  cancelChatHistoryRequest,
  chatCatalogKey,
  finishCatalogMutation,
  yeaftCatalogKey,
} from './helpers/session-catalog.js';
import {
  sidebarCatalogAuthIsCurrent,
  sidebarSessionCatalogRows,
  sidebarSessionCatalogIsLoading,
} from './helpers/sidebar-session-catalog.js';
import {
  applyWorkItemSummary,
  isWorkItemDetailResponseStale,
  mergeWorkItemDetail,
  mergeActionMessages,
  workCenterActivitySnapshot,
  normalizeWorkCenterActionGeneration,
  workCenterActionMessageKey,
  workCenterActionRequestScopeKey,
  mergeWorkItemSummary,
  workItemDetailNeedsRefresh,
  workItemDetailRefreshIdentity,
} from './helpers/work-center.js';
import { createPerfTraceId, recordPerfTrace, measureNextPaint } from './helpers/perfTrace.js';
import { normalizeSessionMessageQuote } from '../utils/session-message-quote.js';
import { markTurnResponseKinds } from '../utils/turn-response.js';
import { normalizeWaitingAnimation, readWaitingAnimationPreference, writeWaitingAnimationPreference } from '../components/waiting/index.js';
import {
  workbenchRouteKey,
  workbenchWorkspaceGeneration,
} from '../utils/workbench-route.js';
import {
  yeaftHistoryIdentityKey,
  yeaftHistoryResultIdentity,
  yeaftOptimisticMessageIdentity,
} from './helpers/yeaft-history-identity.js';
import {
  activeYeaftHistoryIdentity,
  activeYeaftHistoryLoadState,
  beginYeaftHistoryLoad,
  failYeaftHistoryLoad,
  finishYeaftHistoryLoad,
  isCurrentYeaftHistoryResponse,
  markYeaftHistoryLoadSlow,
  syncActiveYeaftHistoryLoad,
  YEAFT_HISTORY_LOAD_TIMEOUT_MS,
  YEAFT_HISTORY_PAGE_TIMEOUT_MS,
  YEAFT_HISTORY_SLOW_MS,
  yeaftHistoryNeedsReconnectValidation,
} from './helpers/yeaft-history-load.js';
import {
  yeaftAgentSessionIdentityPrefix,
  yeaftSessionIdentityKey,
  yeaftTurnIdentityKey,
} from './helpers/yeaft-session-identity.js';
import {
  getDefaultYeaftVisibleTurns,
  getYeaftWindowLoadStepTurns,
  buildYeaftMessageTurnSpans,
  hasHiddenScopedYeaftMessageTurns,
  sliceScopedYeaftMessagesByRecentTurns,
} from './helpers/yeaft-message-window.js';
import {
  isDurableYeaftHistoryRow,
  pruneConversationMessageRetention,
  touchYeaftHistoryCache,
} from './helpers/yeaft-history-cache.js';
import { planNextYeaftHistoryPage } from './helpers/yeaft-history-pagination.js';
import { clearLiveSessionTools } from './helpers/session-tool-details.js';
import { applySubAgentUsage, mergeSubAgentUsage } from './helpers/sub-agent-usage.js';
import { applyQueryProgress, pruneQueryProgress, reconcileQueryProgressSnapshot, reopenQueryProgress, retireQueryProgress, retireSettledQueryProgress } from './helpers/query-progress.js';
import { normalizeTimelineErrorDetail } from './helpers/vp-timeline.js';
import { applySessionTurns, applyUserMessageRoute, clearSessionTurns, clearLiveSessionTurns, LIVE_SESSION_TURN_STATES } from './helpers/yeaft-session-turns.js';
import {
  clearYeaftRetryableTurn,
  clearYeaftRetryableTurnsForScope,
  handleYeaftTurnRetryResult,
  interruptYeaftTurnRetries,
  prepareYeaftTurnForRetryResume,
  reconcileYeaftRetryableTurns,
  recordYeaftRetryableError,
  requestYeaftTurnRetry,
} from './helpers/yeaft-turn-retry.js';
import { YEAFT_RUNNING_VP_STATES, statusOwnsRunningTurn, stopOrphanedTurnMessages } from './helpers/yeaft-runtime-state.js';

const { defineStore } = Pinia;

// Stable empty array for getters — avoids creating new [] on every call,
// which prevents Vue computed from treating each call as a new value.
const EMPTY_ARRAY = Object.freeze([]);

// UI status mirrors are Agent-scoped. The broker key is Session + VP inside
// one Agent process; the Web aggregates multiple Agent processes, so omitting
// agentId conflates identical Session/VP ids across Agents.
const vpStatusKey = (agentId, sessionId, vpId) => `${agentId || ''}::${sessionId || ''}::${vpId}`;

function yeaftSessionOwnerIds(state, sessionId) {
  const owners = new Set();
  if (!sessionId) return owners;
  for (const row of state?.sessionCatalog || []) {
    if (row?.runtimeProvider !== 'yeaft' || row?.routeRef?.sessionId !== sessionId) continue;
    if (row.routeRef.agentId) owners.add(row.routeRef.agentId);
  }
  if (owners.size === 0) {
    const sessionsStore = getSessionsStore();
    for (const row of sessionsStore?.sessionList || []) {
      if (row?.id === sessionId && row?.agentId) owners.add(row.agentId);
    }
  }
  return owners;
}

function uniqueYeaftSessionOwner(state, sessionId) {
  const owners = yeaftSessionOwnerIds(state, sessionId);
  return owners.size === 1 ? owners.values().next().value : null;
}

function hasUniqueLegacyYeaftSessionOwner(state, sessionId, agentId) {
  return !!agentId && uniqueYeaftSessionOwner(state, sessionId) === agentId;
}

function matchesYeaftRuntimeIdentity(row, sessionId, agentId) {
  if (!row || row.sessionId !== sessionId) return false;
  return agentId ? row.agentId === agentId : !row.agentId;
}

function isCurrentSessionTurnSnapshot(state, snapshot) {
  if (!snapshot) return false;
  const currentGen = Number(state?.chatHistoryConnectionGeneration || 0);
  if (currentGen > 0 && snapshot.connectionGeneration != null && snapshot.connectionGeneration !== currentGen) {
    return false;
  }
  return true;
}

function lookupYeaftRootIdForTurn(state, agentId, sessionId, turnId) {
  if (!state || !sessionId || !turnId) return null;
  const key = yeaftSessionIdentityKey(agentId, sessionId);
  const snapshot = key ? state.yeaftSessionTurnsBySession?.[key] : null;
  if (snapshot && isCurrentSessionTurnSnapshot(state, snapshot)) {
    for (const turn of (snapshot.turns || [])) {
      if ((turn.executions || []).some(exec => exec?.turnId === turnId)) {
        return turn.userTurnId || null;
      }
    }
  }
  const turnKey = yeaftTurnStateKey(state, agentId, turnId);
  const active = state.activeVpTurns?.[turnKey];
  if (active && matchesYeaftRuntimeIdentity(active, sessionId, agentId) && active.userTurnId) {
    return active.userTurnId;
  }
  return null;
}

function isYeaftSessionProcessingState(state, sessionId, agentId = null) {
  if (!sessionId) return false;
  const resolvedAgentId = agentId || resolveAgentIdForSession(state, sessionId);
  const processingKey = yeaftSessionIdentityKey(resolvedAgentId, sessionId);
  if (processingKey && state.yeaftProcessingSessions?.[processingKey]) return true;
  if (resolvedAgentId && hasPendingOptimisticPreviewRoot(state, yeaftCatalogKey(resolvedAgentId, sessionId))) return true;
  const turnSnap = processingKey ? state.yeaftSessionTurnsBySession?.[processingKey] : null;
  if (isCurrentSessionTurnSnapshot(state, turnSnap)
      && turnSnap.turns?.some(turn => LIVE_SESSION_TURN_STATES.has(turn.state))) return true;
  if (state.yeaftProcessingSessions?.[sessionId]
      && hasUniqueLegacyYeaftSessionOwner(state, sessionId, resolvedAgentId)) return true;
  for (const info of Object.values(state.activeVpTurns || {})) {
    if (matchesYeaftRuntimeIdentity(info, sessionId, resolvedAgentId)) return true;
  }
  for (const status of Object.values(state.vpStatuses || {})) {
    if (!matchesYeaftRuntimeIdentity(status, sessionId, resolvedAgentId)) continue;
    if (YEAFT_RUNNING_VP_STATES.has(status?.state)) return true;
  }
  return false;
}

function projectYeaftProcessingSnapshot(state, agentId, statuses, scopedSessionId = null) {
  let next = { ...(state.yeaftProcessingSessions || {}) };
  if (agentId) {
    const prefix = yeaftAgentSessionIdentityPrefix(agentId);
    next = Object.fromEntries(Object.entries(next).filter(([key]) => (
      scopedSessionId ? key !== yeaftSessionIdentityKey(agentId, scopedSessionId) : !key.startsWith(prefix)
    )));
    if (scopedSessionId) {
      if (hasUniqueLegacyYeaftSessionOwner(state, scopedSessionId, agentId)) delete next[scopedSessionId];
    } else {
      for (const key of Object.keys(next)) {
        if (hasUniqueLegacyYeaftSessionOwner(state, key, agentId)) delete next[key];
      }
    }
  } else if (scopedSessionId) {
    delete next[scopedSessionId];
  } else {
    next = {};
  }
  for (const row of statuses || []) {
    const sessionId = row?.sessionId || row?.groupId || null;
    if (!sessionId || !YEAFT_RUNNING_VP_STATES.has(row?.state)) continue;
    const key = yeaftSessionIdentityKey(agentId, sessionId) || sessionId;
    next[key] = true;
  }
  return next;
}

function yeaftTurnStateKey(state, agentId, turnId) {
  const scopedKey = yeaftTurnIdentityKey(agentId, turnId);
  if (scopedKey && state?.activeVpTurns?.[scopedKey]) return scopedKey;
  if (state?.activeVpTurns?.[turnId]
      && (!agentId || !state.activeVpTurns[turnId]?.agentId || state.activeVpTurns[turnId].agentId === agentId)) return turnId;
  return scopedKey || turnId || '';
}

const MAX_COSMOS_DISMISSED_SIGNALS = 160;

function clearCosmosDismissedSignalsForScope(state, { agentId = null, sessionId = null, kinds = null } = {}) {
  const map = state?.cosmosDismissedSignalsByKey;
  if (!map) return false;
  if (sessionId && !agentId) return false;
  const keys = Object.keys(map);
  if (keys.length === 0) return false;
  const kindList = Array.isArray(kinds) && kinds.length > 0 ? kinds : null;
  const matchesKind = (sig) => !kindList || (typeof sig === 'string' && kindList.some((k) => sig.startsWith(`${k}\u001f`)));
  if (!agentId && !sessionId && !kindList) {
    state.cosmosDismissedSignalsByKey = {};
    return true;
  }
  const exactKey = agentId && sessionId ? `${agentId}\u001f${sessionId}` : null;
  const agentPrefix = agentId && !sessionId ? `${agentId}\u001f` : null;
  let changed = false;
  const next = {};
  for (const [key, sig] of Object.entries(map)) {
    const scopeMatch = exactKey
      ? key === exactKey
      : (agentPrefix ? key.startsWith(agentPrefix) : true);
    if (scopeMatch && matchesKind(sig)) {
      changed = true;
      continue;
    }
    next[key] = sig;
  }
  if (!changed) return false;
  state.cosmosDismissedSignalsByKey = next;
  return true;
}

function resolveCliConversationAgentId(state, conversationId, explicitAgentId = null) {
  if (!conversationId) return null;
  if (explicitAgentId) return explicitAgentId;
  const conv = (state?.conversations || []).find((c) => c?.id === conversationId);
  if (conv?.agentId) return conv.agentId;
  for (const list of [state?.sidebarSessionCatalog, state?.sessionCatalog]) {
    if (!Array.isArray(list)) continue;
    const matches = list.filter((row) => row?.routeRef?.runtimeProvider !== 'yeaft' && row?.routeRef?.sessionId === conversationId && row?.routeRef?.agentId);
    if (matches.length === 1) return matches[0].routeRef.agentId;
  }
  const dismissedMap = state?.cosmosDismissedSignalsByKey;
  if (dismissedMap) {
    const suffix = `\u001f${conversationId}`;
    const matchingKeys = Object.keys(dismissedMap).filter((k) => k.endsWith(suffix) && dismissedMap[k]?.startsWith('running\u001f'));
    if (matchingKeys.length === 1) {
      const sep = matchingKeys[0].indexOf('\u001f');
      if (sep > 0) return matchingKeys[0].slice(0, sep);
    }
  }
  return state?.currentAgent || null;
}

function clearYeaftAgentRuntimeState(state, agentId) {
  clearSessionTurns(state, agentId);
  clearYeaftRetryableTurnsForScope(state, agentId);
  clearLiveSessionTools(state, { agentId });
  clearYeaftAgentAskPreviews(state, agentId);
  clearCosmosDismissedSignalsForScope(state, { agentId: agentId || null, kinds: ['running', 'waiting'] });
  if (!agentId) {
    state.activeVpTurns = {};
    state.yeaftQueryProgressByTurn = {};
    state._yeaftEndedQueryExecutions = {};
    state.stoppingVpTurnIds = {};
    state.vpStatuses = {};
    state.yeaftVpStatusSnapshotByAgent = {};
    state.yeaftVpStatusSnapshotBySession = {};
    state.yeaftProcessingSessions = {};
    return;
  }
  state.activeVpTurns = Object.fromEntries(
    Object.entries(state.activeVpTurns || {}).filter(([, row]) => row?.agentId && row.agentId !== agentId)
  );
  state.yeaftQueryProgressByTurn = Object.fromEntries(
    Object.entries(state.yeaftQueryProgressByTurn || {}).filter(([, row]) => row.agentId !== agentId)
  );
  state.stoppingVpTurnIds = Object.fromEntries(
    Object.entries(state.stoppingVpTurnIds || {}).filter(([turnId]) => state.activeVpTurns?.[turnId])
  );
  state.vpStatuses = Object.fromEntries(
    Object.entries(state.vpStatuses || {}).filter(([, row]) => row?.agentId && row.agentId !== agentId)
  );
  const nextAgentSnaps = { ...(state.yeaftVpStatusSnapshotByAgent || {}) };
  delete nextAgentSnaps[agentId];
  state.yeaftVpStatusSnapshotByAgent = nextAgentSnaps;
  const prefix = yeaftAgentSessionIdentityPrefix(agentId);
  state.yeaftVpStatusSnapshotBySession = Object.fromEntries(
    Object.entries(state.yeaftVpStatusSnapshotBySession || {}).filter(([key]) => !key.startsWith(prefix))
  );
  state.yeaftProcessingSessions = Object.fromEntries(
    Object.entries(state.yeaftProcessingSessions || {}).filter(([key]) => !key.startsWith(prefix))
  );
}

const YEAFT_HISTORY_DELTA_ROWS = 100;
const YEAFT_HISTORY_DELTA_BYTES = 512 * 1024;
const YEAFT_SESSION_INVENTORY_TIMEOUT_MS = 15_000;
const YEAFT_SESSION_CRUD_TIMEOUT_MS = 10_000;
const YEAFT_SCENE_RECEIPT_TIMEOUT_MS = 30_000;
// Other tabs still consume the Agent's broadcasts. This tab can recognize
// its own expired scene writes without keeping request IDs forever.
const LOCAL_SCENE_REQUEST_PREFIX = `grc_scene_${Math.random().toString(36).slice(2)}_`;
const YEAFT_SESSION_COPY_SUCCESS_MS = 450;
const YEAFT_HISTORY_OUTLINE_RETRY_DELAYS_MS = Object.freeze([150, 300, 600, 1_000]);
const YEAFT_HISTORY_OUTLINE_RETRYABLE_ERRORS = new Set(['index_building', 'stale_result']);
const YEAFT_CATALOG_STATUS_FIELDS = Object.freeze([
  'model',
  'availableModels',
  'refreshedAt',
  'catalogRefreshedAt',
  'catalogEpoch',
  'catalogRevision',
  'catalogDigest',
  'refreshStartedAt',
  'refreshReason',
  'refreshError',
  'refreshing',
]);
const YEAFT_RETIRED_CATALOG_EPOCH_LIMIT = 8;
const YEAFT_ASK_TERMINAL_CACHE_LIMIT = 64;
const WORK_CENTER_ACTIVITY_STATUSES = Object.freeze(['running', 'waiting']);
const WORK_CENTER_ACTIVITY_PAGE_LIMIT = 100;
const WORK_CENTER_ACTIVITY_MAX_PAGES_PER_STATUS = 10;
function workCenterClientMessageKey(agentId, workItemId) {
  return `${agentId || ''}:${workItemId || ''}`;
}

function normalizedWorkCenterMessageTarget(target) {
  if (target?.kind === 'action' && typeof target.actionId === 'string'
      && Number.isInteger(Number(target.generation)) && Number(target.generation) > 0) {
    return { kind: 'action', actionId: target.actionId, generation: Number(target.generation) };
  }
  return { kind: 'coordinator' };
}

function normalizedWorkCenterDraftTarget(target) {
  if (typeof target === 'string') return target;
  if (target?.kind === 'action' && typeof target.actionId === 'string') {
    return {
      kind: 'action',
      actionId: target.actionId,
      generation: Number.isInteger(Number(target.generation)) ? Number(target.generation) : 0,
    };
  }
  return { kind: 'coordinator' };
}

function workCenterEnvelopePayload(value = {}) {
  const quote = normalizeSessionMessageQuote(value.quote);
  return {
    agentId: value.agentId || '',
    workItemId: value.workItemId || '',
    target: normalizedWorkCenterMessageTarget(value.target),
    text: String(value.text || ''),
    ...(quote ? { quote } : {}),
    attachments: Array.isArray(value.attachments) ? value.attachments.map(attachment => ({
      fileId: attachment?.fileId || '',
      name: attachment?.name || '',
      mimeType: attachment?.mimeType || '',
      size: Math.max(0, Number(attachment?.size) || 0),
    })) : [],
    revision: Number(value.revision) || 0,
    planRevision: Number(value.planRevision) || 0,
    ledgerRevision: Number(value.ledgerRevision) || 0,
    coordinatorRevision: Number(value.coordinatorRevision) || 0,
  };
}

function askUserEventIdentity(msg, event, conversationId) {
  return {
    conversationId: conversationId || null,
    agentId: msg?.agentId || event?.agentId || null,
    requestId: event?.requestId || null,
    toolCallId: event?.toolCallId || null,
    sessionId: msg?.sessionId || event?.sessionId || null,
    vpId: msg?.vpId || event?.vpId || null,
    turnId: msg?.turnId || event?.turnId || null,
    threadId: msg?.threadId || event?.threadId || null,
  };
}

function askUserRowIdentity(row, conversationId) {
  return {
    conversationId: conversationId || null,
    agentId: row?.agentId || null,
    requestId: row?.askRequestId || null,
    toolCallId: row?.toolId || null,
    sessionId: row?.sessionId || row?.groupId || null,
    vpId: row?.vpId || row?.speakerVpId || null,
    turnId: row?.turnId || null,
    threadId: row?.threadId || null,
  };
}

const ASK_USER_IDENTITY_FIELDS = Object.freeze([
  'conversationId',
  'agentId',
  'requestId',
  'toolCallId',
  'sessionId',
  'vpId',
  'turnId',
  'threadId',
]);

function exactAskUserIdentity(candidate, expected) {
  return ASK_USER_IDENTITY_FIELDS.every(field => !expected[field] || candidate[field] === expected[field]);
}

function compatibleAskUserIdentity(candidate, expected) {
  return ASK_USER_IDENTITY_FIELDS.every(field => !candidate[field] || !expected[field] || candidate[field] === expected[field]);
}

function findAskUserRow(messages, identity, conversationId) {
  const candidates = (messages || []).filter(row => row?.type === 'tool-use'
    && (row.toolName === 'AskUser' || row.toolName === 'AskUserQuestion')
    && (!identity.requestId || !row.askRequestId || row.askRequestId === identity.requestId)
    && (!identity.toolCallId || !row.toolId || row.toolId === identity.toolCallId));
  const exact = candidates.filter(row => exactAskUserIdentity(askUserRowIdentity(row, conversationId), identity));
  if (exact.length === 1) return exact[0];
  const compatible = candidates.filter(row => compatibleAskUserIdentity(askUserRowIdentity(row, conversationId), identity));
  return compatible.length === 1 ? compatible[0] : null;
}

function askUserTerminalKey(identity) {
  return ASK_USER_IDENTITY_FIELDS.map(field => identity[field] || '').join('\u0000');
}

function rememberAskUserTerminal(state, identity, event) {
  const key = askUserTerminalKey(identity);
  const entries = {
    ...(state._yeaftAskTerminalEvents || {}),
    [key]: { identity, event, receivedAt: Date.now() },
  };
  const keys = Object.keys(entries);
  if (keys.length > YEAFT_ASK_TERMINAL_CACHE_LIMIT) {
    keys.sort((a, b) => entries[a].receivedAt - entries[b].receivedAt);
    for (const staleKey of keys.slice(0, keys.length - YEAFT_ASK_TERMINAL_CACHE_LIMIT)) delete entries[staleKey];
  }
  state._yeaftAskTerminalEvents = entries;
}

function takeAskUserTerminal(state, identity) {
  const entries = state._yeaftAskTerminalEvents || {};
  const exactKey = askUserTerminalKey(identity);
  let key = entries[exactKey] ? exactKey : null;
  if (!key) {
    const compatible = Object.entries(entries)
      .filter(([, entry]) => compatibleAskUserIdentity(entry.identity || {}, identity));
    if (compatible.length === 1) key = compatible[0][0];
  }
  if (!key) return null;
  const terminal = entries[key];
  const { [key]: _removed, ...rest } = entries;
  state._yeaftAskTerminalEvents = rest;
  return terminal?.event || null;
}

function hasPendingToolCall(state, conversationId, sessionId) {
  return (state.messagesMap?.[conversationId] || []).some(row => row?.type === 'tool-use'
    && row.sessionId === sessionId
    && row.hasResult === false);
}

function applyAskUserTerminal(row, event) {
  if (event.type === 'ask_user_answer_rejected' && (row.askAnswered || row.askExpired)) return;
  // Relay/network errors are retryable, unlike an unavailable request. Keep
  // the submitted answer and request identity so it can be resent explicitly.
  if (event.type === 'ask_user_answer_rejected' && event.reason === 'agent_unavailable') {
    row.askError = 'agent_unavailable';
    row.askSubmittedAt = 0;
    return;
  }
  row.askError = event.type === 'ask_user_answer_rejected' ? event.reason || 'unavailable' : null;
  row.askSubmittedAt = null;
  if (event.type === 'ask_user_answered') {
    row.askAnswered = true;
    row.selectedAnswers = event.answers || {};
    row.askExpired = false;
  } else {
    row.isHistory = true;
    row.askExpired = true;
    row.askAnswered = false;
    row.selectedAnswers = null;
  }
  row.askPending = false;
  row.pendingAnswers = null;
  row.askSubmitGeneration = null;
  row.askRequestId = null;
}

// Yeaft message ids are `NNNNNN-…` where NNNNNN is the zero-padded seq.
// Pull the seq out so the store can stamp / advance its delta cursor on
// every live message that arrives.
function parseYeaftMessageSeq(id) {
  if (!id || typeof id !== 'string') return null;
  const m = id.match(/^(\d+)/);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

function parsePersistedMessageSeq(id) {
  if (!id || typeof id !== 'string') return null;
  const match = id.match(/^m(\d+)$/);
  if (!match) return null;
  const seq = Number(match[1]);
  return Number.isFinite(seq) ? seq : null;
}

function outlineResultIdentity(row) {
  return yeaftHistoryResultIdentity(row);
}

function taskStopKey(agentId, sessionId, taskId) {
  return `${yeaftSessionIdentityKey(agentId, sessionId)}::${taskId || ''}`;
}

function keepRunningSessionTasks(tasksById) {
  return Object.fromEntries(
    Object.entries(tasksById || {}).filter(([, task]) => task?.status === 'running')
  );
}

function getSessionsStore() {
  try {
    if (typeof window === 'undefined') return null;
    return window.Pinia?.useSessionsStore?.() || (window.__useSessionsStore && window.__useSessionsStore()) || null;
  } catch {
    return null;
  }
}

function persistCatalogYeaftOrder(rows) {
  const sessionsStore = getSessionsStore();
  if (!sessionsStore?.reorderSessionsGlobally) return;
  const yeaftOrder = (Array.isArray(rows) ? rows : [])
    .filter(row => row?.runtimeProvider === 'yeaft')
    .map(row => `${row.routeRef?.agentId || ''}\u001f${row.routeRef?.sessionId || ''}`)
    .filter(key => !key.startsWith('\u001f'));
  sessionsStore.reorderSessionsGlobally(yeaftOrder);
}

/**
 * Resolve the agent that owns a given Yeaft session. This is the single
 * source of truth for routing session-scoped operations (send / history /
 * abort / config), replacing the old page-level `yeaftAgentId` pointer that
 * could drift out of sync with the selected session and cause cross-agent
 * "Session not found" races.
 *
 * Resolution order:
 *   1. The session row in the sessions store (`sessionById(id).agentId`) —
 *      authoritative, kept fresh by `group_list_updated` snapshots.
 *   2. The per-session agent cache `yeaftSessionAgentById` — covers the brief
 *      window before the sessions store has the row.
 *   3. `currentAgent` — the agent this client is bound to (also what the
 *      server falls back to). Used when no session id is given.
 */
function resolveAgentIdForSession(state, sessionId, explicitAgentId = null) {
  if (explicitAgentId) return explicitAgentId;
  if (sessionId) {
    const gs = getSessionsStore();
    const activeSession = gs?.activeSessionKey ? gs.sessions?.[gs.activeSessionKey] : null;
    if (activeSession?.id === sessionId && activeSession.agentId) return activeSession.agentId;
    const sess = gs && typeof gs.sessionById === 'function' ? gs.sessionById(sessionId, state?.currentAgent || null) : null;
    if (sess && sess.agentId) return sess.agentId;
    const mapped = state?.yeaftSessionAgentById ? state.yeaftSessionAgentById[sessionId] : null;
    if (mapped) return mapped;
  }
  return state?.currentAgent || null;
}

function resolveYeaftWorkbenchWorkDir(state) {
  const sessionId = resolveActiveYeaftSessionId(state);
  const agentId = resolveAgentIdForSession(state, sessionId);
  const session = getSessionsStore()?.sessionById?.(sessionId, agentId);
  const agent = state.currentAgentInfo?.id === agentId
    ? state.currentAgentInfo
    : state.agents?.find(row => row?.id === agentId);
  const cleanWorkDir = value => typeof value === 'string' ? value.trim() : '';
  return cleanWorkDir(session?.workDir) || cleanWorkDir(agent?.workDir);
}

function isAgentVersionAtLeast(version, minimum) {
  const parse = value => String(value || '').replace(/^v/, '').split('.').slice(0, 3).map(part => Number.parseInt(part, 10));
  const current = parse(version);
  const required = parse(minimum);
  if (current.length < 3 || required.length < 3 || [...current, ...required].some(part => !Number.isFinite(part))) return false;
  for (let index = 0; index < 3; index += 1) {
    if (current[index] !== required[index]) return current[index] > required[index];
  }
  return true;
}

function agentHasCapability(state, agentId, capability) {
  if (!agentId || !capability) return false;
  const agent = Array.isArray(state?.agents) ? state.agents.find(candidate => candidate?.id === agentId) : null;
  const selectedAgent = state?.currentAgentInfo?.id === agentId ? state.currentAgentInfo : null;
  const capabilities = agent?.capabilities || selectedAgent?.capabilities || [];
  if (capabilities.includes(capability)) return true;
  // Session history search shipped before its explicit capability token. Keep
  // those transitional Agents working while rejecting older builds that would
  // silently drop the request and leave the panel spinning forever.
  return capability === 'session_history_search'
    && isAgentVersionAtLeast(agent?.version || selectedAgent?.version, '1.0.166');
}

function resolveActiveYeaftSessionId(state, { fallbackDefault = false } = {}) {
  if (state?.yeaftActiveSessionFilter) return state.yeaftActiveSessionFilter;
  const gs = getSessionsStore();
  if (gs?.activeSessionId) return gs.activeSessionId;
  if (fallbackDefault) return 'grp_default';
  return null;
}

function yeaftWatchdogOwner(event, fallback = 'session') {
  return [
    event?.vpId || event?.ownerVpId || 'vp',
    event?.threadId || 'thread',
    event?.turnId || fallback,
  ].join(':');
}

function resolveYeaftEnvelopeConversationId(state, agentId, conversationId = null) {
  if (conversationId) return conversationId;
  return (agentId && state?.yeaftConversationIdsByAgent?.[agentId])
    || state?.yeaftConversationId
    || null;
}

function resolveYeaftConversationIdForSession(state, sessionId = null, preferredAgentId = null) {
  const targetSessionId = sessionId || state?.yeaftActiveSessionFilter || null;
  // Reuse the single owner-resolver so this stays in lock-step with how
  // sends / history / aborts pick the agent. An explicit Agent id from a
  // history result wins so delayed hover/click work cannot retarget itself.
  const agentId = preferredAgentId || resolveAgentIdForSession(state, targetSessionId);
  const agentConversationId = agentId && state?.yeaftConversationIdsByAgent
    ? state.yeaftConversationIdsByAgent[agentId]
    : null;
  return agentConversationId || state?.yeaftConversationId || null;
}

function isVisibleYeaftOutput(state, sessionId, agentId) {
  if (state?.currentView !== 'yeaft') return false;
  const activeSessionId = state?.yeaftActiveSessionFilter || null;
  // A Session-scoped page cannot grant an anonymous metadata frame authority
  // to move its visible pointer. Older/malformed producers may omit sessionId;
  // those frames can refresh caches, but only an identified active Session can
  // promote a local conversation to the real bridge id.
  if (activeSessionId && sessionId !== activeSessionId) return false;
  const activeAgentId = resolveAgentIdForSession(state, activeSessionId);
  return !activeAgentId || !agentId || activeAgentId === agentId;
}

// Debug history is request-bounded on disk. The panel loads only the newest
// request globally by default; search can ask the agent-side index for a small
// result window, and details are fetched one request at a time on expansion.
// A single request can legitimately run 100-200 loops, so the live
// in-memory loop cap must not be smaller than that or the panel will miss loops
// while the request is still streaming. 1000 covers the expected 5-request
// window while staying finite.
const MAX_YEAFT_DEBUG_LOOPS = 1000;
const DEFAULT_YEAFT_DEBUG_HISTORY_LIMIT = 1;
const SEARCH_YEAFT_DEBUG_HISTORY_LIMIT = 5;

// Reads belong to both the authenticated browser owner and its socket. A
// generation alone can be reused after logout, so never use it as an owner fence.
function workCenterReadFence(store) {
  return {
    ownerGeneration: Number(store._workCenterActivityOwnerGeneration || 0),
    connectionGeneration: Number(store.chatHistoryConnectionGeneration || 0),
    owner: currentWorkCenterBrowserOwner(),
  };
}

function isWorkCenterReadCurrent(store, fence) {
  return !!fence
    && fence.ownerGeneration === Number(store._workCenterActivityOwnerGeneration || 0)
    && fence.connectionGeneration === Number(store.chatHistoryConnectionGeneration || 0)
    && (fence.owner ? isWorkCenterBrowserFenceCurrent(fence.owner) : !currentWorkCenterBrowserOwner());
}

function pendingSessionConfiguration(store, agentId, sessionId) {
  const key = yeaftSessionIdentityKey(agentId, sessionId);
  return store._sessionSceneSwitches?.get(key)?.promise || store._sessionModelSwitchQueue?.get(key);
}

export const useChatStore = defineStore('chat', {
  state: () => ({
    ws: null,
    authenticated: false,
    _hasHandledAgentList: false,
    _hasHandledYeaftSessionHydrate: false,
    yeaftSessionInventoryCompleteSupported: null,
    yeaftSessionDeleteTurnSupported: false,
    sessionCollaborationSupported: false,
    idleAgentUpgradeSupported: false,
    workbenchRouteProtocolSupported: null,
    workbenchDirectSupported: false,
    workbenchUploadSupported: false,
    sessionDiscoverySupported: false,
    creationDocVersionsSupported: false,
    workCenterWorkbenchProtocolSupported: null,
    browserRuntimeProtocolSupported: null,
    browserRuntimeSetupProtocolSupported: null,
    browserRuntimeServerEnabled: false,
    yeaftSessionHydrateRequestId: null,
    yeaftSessionHydrateSlices: [],
    yeaftSessionHydrateCrudDeltas: null, // request-scoped live mutations replayed at inventory commit
    yeaftSessionHydrateError: null,
    _yeaftSessionInventorySocketQuarantined: false,
    sessionKey: null, // Uint8Array for encryption
    // feat-ws-plaintext-negotiation: defaults `true` (= assume old
    // server, keep encrypting outbound for back-compat). Cleared to
    // `false` in the auth_result handler when the server advertises
    // `acceptPlaintext: true`. Receive path (parseWsMessage) stays
    // unconditional so old encrypted frames still decrypt.
    serverEncryptionRequired: true,
    // 连接状态
    sessionForkPendingKey: null, // one explicit copy operation at a time across both UI entry points
    sessionForkState: 'idle', // idle | copying | success | error
    sessionMergeSource: null, // explicit (agentId, sessionId) chosen by an entry point
    sessionMergePendingKey: null,
    sessionBranchNavigationGeneration: 0,
    digitalPersonOpen: false,
    digitalPersonAgentId: null,
    digitalPersonUiEnabledByAgent: readPersonUiPreferences(),
    connectionState: 'disconnected', // 'disconnected' | 'connecting' | 'connected' | 'reconnecting' | 'updating'
    networkOffline: false, // browser's offline hint; not an origin reachability test
    wsVerifying: false, // open transport is being checked after a wake or network change
    connectionNoticeVisible: false, // delayed visibility gate for transient reconnect/offline notices
    _connectionNoticeTimer: null,
    reconnectAttempts: 0,
    maxReconnectAttempts: 10,
    reconnectTimer: null,
    agents: [],
    currentAgent: null,
    currentAgentInfo: null,
    // 所有活跃的 conversations（跨所有 agents）
    // 每个 conversation 包含 { id, agentId, agentName, workDir, claudeSessionId, createdAt, processing }
    conversations: [],
    // ★ Multi-column: active conversations (max 3), replaces old currentConversation
    activeConversations: [],  // [convId, ...] — first element is primary
    currentWorkDir: null,
    // Page-local reading anchors survive MessageList remounts, never persisted.
    transcriptReadingPositions: new Map(),
    // ★ Multi-column: unified message store, replaces old messages[] + messagesCache{}
    messagesMap: {},  // { [conversationId]: messages[] }
    _messageUiKeySequence: 0,
    // perf-chat-session-switch-cache: per-conversation pagination /
    // cursor state for the chat-mode cache in messagesMap.
    //
    // Replaces the global `hasMoreMessages` singleton (still kept
    // below as a backwards-compatible mirror for MessageList) — the
    // singleton got clobbered on every selectConversation switch and
    // silently dropped the "Load older" affordance in multi-panel use.
    //
    // Shape: { [conversationId]: {
    //   lastSeenDbId: number|null, // max(dbMessageId) cached so
    //                              // selectConversation doesn't have
    //                              // to re-walk messagesMap on every
    //                              // sidebar click. `null` when the
    //                              // conv was hydrated with only
    //                              // streaming partials (cold-load
    //                              // fallback re-anchors next sync).
    //   hasMoreOlder: boolean,     // server-asserted "older rows
    //                              // exist on disk." ONLY stamped
    //                              // from cold-load / older-pagination
    //                              // responses; delta syncs do NOT
    //                              // overwrite it (the server's
    //                              // `hasMore` field doesn't speak to
    //                              // older history on the
    //                              // `afterMessageId` branch — see
    //                              // handleSyncMessagesResult).
    // } }
    //
    // Naming intentionally mirrors yeaftSessionHistoryState (below).
    chatSessionState: {},
    // ★ Split-screen: panel state (unified single/multi-panel)
    panels: [],  // [{ id: 'panel-0', conversationId: convId }, ...] — empty = single-screen mode
    activePanelId: null,  // Currently focused panel ID (for multi-panel click routing)
    _pendingPaneId: null,  // Tracks which panel requested a new session (split mode only)
    // 会话标题缓存：conversationId -> title (最新用户消息，使用对象而非 Map 以确保响应式)
    conversationTitles: {},
    customConversationTitles: {},
    // Per-conversation 处理状态：conversationId -> true (使用对象而非 Set 以确保响应式)
    processingConversations: {},
    // Per-Yeaft-session processing state: `${agentId}\u001f${sessionId}` -> true.
    // A bare sessionId is accepted only as a legacy wire fallback when the
    // catalog proves exactly one Agent owns that id.
    yeaftProcessingSessions: {},
    // Session completion notifications live only for the current Web client.
    // A terminal end_turn received while another Session is open marks the
    // source Session unread until the user opens it. Key by catalog identity so
    // equal sessionIds owned by different Agents never clear each other.
    yeaftUnreadSessionKeys: {},
    // Bounded per-Session latest reply & AskUser plain-text cache (keyed by yeaftCatalogKey)
    // so Cosmos Signal Stream can display 2~3 lines of real AI output even after background
    // message retention pruning.
    yeaftSessionReplyPreviewByKey: {},
    // Authoritative `vp_status_snapshot` receipts per Agent (unscoped) and per Session (scoped),
    // including empty/idle snapshots so stale sessionsStore `running` flags cannot override them.
    yeaftVpStatusSnapshotByAgent: {},
    yeaftVpStatusSnapshotBySession: {},
    // Per-client map of Cosmos Signal Stream items explicitly dismissed by the user
    // (`${agentId}\u001f${sessionId}` -> stateSignature). Hidden until a genuine state
    // change occurs (status change, new AskUser prompt, new completion/reply, or new run).
    cosmosDismissedSignalsByKey: {},
    scheduledTaskNotifications: [],
    scheduledTaskNotificationOwnerId: null,
    scheduledTaskReceiptProtocolSupported: false,
    // Page-local settings/modal state projected for task read receipts only.
    yeaftConversationCovered: false,
    theme: localStorage.getItem('theme') || (typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'),
    themeFollowSystem: !localStorage.getItem('theme'),
    // Which waiting animation the typing indicator plays: 'random', one id, or 'off'.
    waitingAnimation: readWaitingAnimationPreference(),
    locale: localStorage.getItem('locale') || 'zh-CN',
    // Per-conversation 执行状态追踪：conversationId -> { currentTool, toolHistory, lastActivity }
    executionStatusMap: {},
    // Per-conversation session health: conversationId -> { status: 'agent-offline'|'session-lost'|'cli-exited' }
    sessionHealth: {},
    // 历史会话列表 (用于恢复对话框)
    historySessions: [],
    historySessionsLoading: false,
    // 可用的工作目录列表
    folders: [],
    foldersLoading: false,
    providerModels: [],
    providerModelsLoading: false,
    // Context 用量
    contextUsage: null,
    // 上次使用的 agent 和 session（持久化）
    lastUsedAgent: localStorage.getItem('lastUsedAgent') || null,
    lastUsedSession: JSON.parse(localStorage.getItem('lastUsedSession') || 'null'),
    // 所有打开的会话信息（持久化）
    lastViewedConversation: localStorage.getItem('lastViewedConversation') || null,
    // 会话恢复状态
    pendingRecovery: null,  // 待恢复的会话信息
    recoveryDismissed: false,  // 用户是否已拒绝恢复
    // Loading 状态
    sessionLoading: false,  // 创建/恢复会话时的 loading
    sessionLoadingText: '',  // loading 时显示的文字
    agentSwitching: false,  // 切换 agent 时的 loading
    pendingAgentSelection: null, // { agentId, requestId }; fences stale agent_selected replies
    // 临时保存恢复会话时的标题
    _pendingSessionTitle: null,
    // Workbench visibility is scoped to the exact Agent + Session route.
    workbenchExpanded: false,
    workbenchMaximized: false,
    workbenchPanelStateByRoute: {},
    workbenchCapabilitiesByContext: new Map(),
    // 桌面侧栏折叠与移动端抽屉开关由 Chat / Yeaft Session 共用。
    sidebarCollapsed: false,
    sessionSidebarOpen: false,
    // Desktop sidebar width (px), shared by Session and Work Center sidebars.
    sessionSidebarWidth: readSessionSidebarWidth(),
    // Context compact 状态: { conversationId, status: 'compacting'|'completed', message }
    compactStatus: null,
    // Context clear 状态: { conversationId, status: 'clearing'|'completed' }
    clearStatus: null,
    // Refresh session loading 状态
    refreshingSession: false,       // legacy global fallback for non-split mode
    refreshingSessionMap: {},       // per-conversation: { [convId]: boolean }
    // 代理端口映射: agentId → [{port, label, enabled}]
    proxyPorts: {},
    // ★ Phase 6: 消息分页状态
    hasMoreMessages: false,
    loadingMoreMessages: false,
    chatHistoryRequests: {},
    chatHistoryRequestIdSupported: null,
    chatHistoryConnectionGeneration: 0,
    sessionCatalog: [],
    hiddenSessionCatalog: [],
    sessionProjects: [],
    sessionCatalogLoaded: false,
    sessionCatalogProtocolSupported: null,
    scheduledTaskProtocolSupported: false,
    sidebarCatalogOwnerId: null,
    sidebarCatalogAuthGeneration: null,
    sidebarLegacySessionCatalog: [],
    sessionCatalogMutationRequests: {},
    projectMutationRequests: {},
    activeCatalogKey: null,
    openUnifiedSessionCreate: false,
    openUnifiedChatCreate: false,
    pendingUnifiedSessionSettings: null,
    pluginCenterOpen: false,
    pluginCenterAgentId: null,
    pluginConfigByAgent: {},
    pluginStateGeneration: 0,
    pluginCatalogByKey: {},
    pluginCatalogRequestByKey: {},
    managedSkillRequestByKey: {},
    _pluginPending: {},
    // Yeaft 分页状态 (parallel to the Chat-mode flags above):
    //  - yeaftHasMoreHistory: server told us there's at least one earlier
    //    turn for the active group that we haven't loaded yet.
    //  - yeaftLoadingMoreHistory: a `yeaft_load_more_history` request is
    //    in flight; gates the click handler + drives the spinner.
    //  - yeaftOldestLoadedSeq: the seq of the oldest message currently
    //    in messagesMap[yeaftConversationId]. Doubles as the cursor
    //    (`beforeSeq`) for the next page request.
    yeaftHasMoreHistory: false,
    yeaftLoadingMoreHistory: false,
    yeaftOldestLoadedSeq: null,
    yeaftHistoryLoadError: null,
    // Exact request joined or started by the topbar message-refresh action.
    // Automatic bootstrap, browser-cache revalidation, reconnect delta, and
    // older-page loads must not animate or disable that manual control.
    _yeaftManualHistoryRefresh: null,
    // Group-scoped Yeaft history cursors/cache metadata. The legacy three
    // flags above mirror the currently active group for component
    // compatibility; this map is the source of truth across group switches.
    // Shape: { [groupId || '__all__']: { loaded, hasMore, loading, oldestSeq, count } }
    yeaftSessionHistoryState: {},
    _yeaftTurnDeletePending: {},
    // Per-session mutation epoch; also marks a required authoritative replay
    // when the session is next opened (or a refresh must be retried).
    yeaftTurnDeleteHistoryBySession: {},
    // Legacy per-Session reveal budget. The default is now unbounded because
    // VirtualTranscript already limits DOM work; explicit history navigation may
    // still record a larger value here without hiding resident rows on switches.
    yeaftMessageWindowState: {},
    // Resident Session ranges keyed by Agent + Session. These describe only
    // the small Agent-provided windows in this page; they are not persisted.
    yeaftHistoryCacheState: {},
    // De-dupe metadata-only Yeaft bootstrap requests while waiting for the
    // session_ready replay. Group history requests are de-duped separately by
    // yeaftSessionHistoryState[groupId].loading.
    yeaftBootstrapMetaLoadingKey: null,
    yeaftHistoryPerfTraceBySession: {},
    // One idle prefetch timer per Agent-scoped Session. Timers only start an
    // older-page request after the shared recent/delta/older fence is idle.
    _yeaftHistoryPrefetchBySession: {},
    // Session history search is request-scoped. Results are never derived from
    // the bounded render cache, and the request id prevents stale debounce
    // responses from one query/session replacing a newer panel state.
    yeaftHistorySearchState: {
      requestId: null,
      agentId: null,
      sessionId: null,
      query: '',
      senderKey: '',
      loading: false,
      results: [],
      hasMore: false,
      nextBeforeSeq: null,
      nextCursor: null,
      error: null,
    },
    // Lightweight Session outline pages live only for this browser page. They
    // are keyed by agent + session so duplicate session ids cannot bleed across
    // agents, and avoid creating a second persistent copy of conversation text.
    yeaftHistoryOutlineBySession: {},
    _yeaftHistoryOutlineTimeouts: {},
    _yeaftHistorySearchTimeout: null,
    _yeaftHistoryWindowPendingByKey: {},
    // A versioned search/outline locator can become stale after transcript
    // mutation. These request-scoped waiters allow one bounded locator refresh
    // without weakening Agent/Session/generation ownership checks.
    _yeaftHistoryResultRefreshByRequestId: {},
    _yeaftHistoryRevealLeases: {},
    _yeaftHistoryRevealSequence: 0,
    // Search/outline navigation temporarily renders one server-provided,
    // contiguous history window. Detached windows remain cached but never mix
    // with the recent tail as if the missing interval were present.
    yeaftHistoryFocusWindowBySession: {},
    // One-shot marker: set true by the websocket onclose handler on a real
    // disconnect, consumed by handleAgentList to run bounded Yeaft history and
    // visible Work Center catch-up after the socket comes back. Without this
    // gate those requests would re-fire on every routine agent_list broadcast
    // (status flips, turn_completed, latency pings).
    _yeaftReconnectCatchUpPending: false,
    // Agents whose opened Yeaft sessions have been listed during the current
    // Yeaft page visit. Used by agent_list to catch agents that become online
    // after enterYeaft(), without spamming yeaft_list_sessions on every
    // routine status broadcast.
    _yeaftOpenedSessionsLoadedAgents: {},
    // Last-known {online, version} of the Yeaft agent, persisted ACROSS
    // agent_list frames. Needed because the server DELETES an agent from its
    // map on disconnect (server/ws-agent.js handleAgentDisconnect), so a
    // process restart appears as present(v1) → ABSENT → present(v2) — the
    // agent is never broadcast as present-but-offline. Diffing only against
    // the immediately-previous store.agents misses the restart because the
    // intermediate absent frame already erased the agent. This snapshot
    // survives the absent frame so handleAgentList can detect "came back
    // online" / "version changed" across the gap. Keyed by agent id so a
    // cross-agent switch doesn't compare against a stale agent.
    _yeaftAgentSeen: null, // { id, online, version } | null
    // 可用的 slash commands 列表（按 conversationId 隔离，从 Claude SDK init 消息获取）
    slashCommandsMap: {},  // { [conversationId]: string[] }
    // Slash command 描述映射（从 agent 端传递，所有 conversation 共用）
    slashCommandDescriptions: {},  // { commandName: description }
    // 输入框草稿（按 conversationId 保存，切换时不丢失）
    inputDrafts: {},

    // MCP servers 配置: agentId -> [{ name, enabled, source }]
    mcpServers: {},

    // Expert role definitions (from agent): { [roleId]: { name, messagePrefix, messagePrefixEn, actions } }
    expertRoleDefinitions: null,

    // LLM config: agentId -> { providers, primaryModel, fastModel, language, loaded }
    llmConfig: {},
    llmModelDiscovery: {},
    llmGithubDevice: null,

    // models.dev community registry snapshot (shared across agents — same
    // public catalog). Shape: { registry, fetchedAt, error, loaded }.
    // Populated by store.loadModelsDevRegistry() on demand.
    modelsDevRegistry: { registry: {}, fetchedAt: 0, error: null, loaded: false },
    _modelsDevPending: null,

    // task-318: per-agent Yeaft runtime settings cache. Keyed by agentId.
    // Shape: { maxConcurrentThreads, autoArchiveIdleDays, error, loaded, at }
    yeaftSettings: {},

    // Search settings cache (web-search backend + Tavily key state).
    // Single record (not per-agent) — config.json is one file per agent's
    // ~/.yeaft, so the active `currentAgent` determines which agent we
    // talked to last. Shape:
    //   { backend, tavilyKeyConfigured, tavilyKeyMasked, disableHtmlFallback,
    //     loaded, error, at }
    searchSettings: null,

    // Local telemetry settings cache. Trace payloads never travel through
    // this state; only the bounded configuration does.
    telemetrySettings: null,
    telemetrySettingsByAgent: {},
    telemetryRequestByAgent: {},
    workCenterFeatureSettingsByAgent: {},
    workCenterFeatureRequestByAgent: {},
    agentOperations: {},
    agentUpgradeBatch: null,
    // Last live Tavily /usage probe.
    //   { plan, used, limit, paygoUsed, paygoLimit } | { error }
    tavilyUsage: null,
    tavilyUsageLoading: false,

    // Yeaft MCP servers UI state — populated from `yeaft_mcp_list_result`
    // (initial load) and refreshed on every `yeaft_mcp_updated` broadcast
    // (after add/remove/reload on any client). Shape:
    //   yeaftMcpServers: [{ name, command, args, env }, ...]
    //   yeaftMcpRuntime: { connected, toolCount, perServer: [{ name, ready, toolCount }] }
    _perfTraceQueue: [],
    _perfTraceFlushTimer: null,
    yeaftPerfTraceByMessageId: {},
    yeaftPerfTraceByTurnId: {},
    yeaftMcpServers: [],
    yeaftMcpRuntime: { connected: false, toolCount: 0, perServer: [] },
    yeaftMcpLoading: false,
    yeaftMcpError: null,

    // /btw mode state (multi-turn side question)
    btwMode: false,              // whether in btw mode
    btwMessages: [],             // [{ role: 'user'|'assistant', content }]
    btwLoading: false,           // waiting for assistant reply
    btwSessionId: null,          // forked session ID for multi-turn

    // Per-conversation MCP servers: conversationId -> [{ name, enabled, source }]
    conversationMcpServers: {},
    // Per-conversation MCP server tools: conversationId -> { serverName: [toolName, ...] }
    conversationMcpServerTools: {},
    // MCP 面板是否展开
    mcpPanelOpen: false,

    // =====================
    // Expert Panel (帮帮团) 状态
    // =====================
    expertSelections: [],             // 当前已选的角色/Action: [{ role: string, action: string|null }]
    customExpertRoles: [],            // 自定义帮帮团角色 (from server DB)

    // =====================
    // Sub-Agent 状态 (JSONL watcher)
    // =====================
    subagents: {},                    // { [conversationId]: { [subagentId]: SubagentInfo } }
    activeSubagentId: null,           // 当前展开的 subagent ID (null = 列表模式)
    activeRightPanel: null,           // null | 'subagents' | 'experts' — 右侧面板互斥切换

    // =====================
    // Session Pin 置顶
    // =====================
    pinnedSessions: JSON.parse(localStorage.getItem('pinned-sessions') || '[]'),

    // =====================
    // Yeaft 独立页面状态
    // =====================
    // Refresh restores the last user-selected conversation surface. Runtime
    // transition state stays separate so a cold Yeaft restore can still return
    // to the last Chat conversation after bootstrap replaces the active id.
    ...yeaftViewHelpers.createInitialConversationViewState(),
    uiMode: yeaftAutoRouteHelpers.readUiMode(),
    yeaftLastAutoRouteResult: null,
    _pendingAutoRouteRequests: null,
    workCenterOpen: false,
    workCenterUiEnabled: LEGACY_PRODUCT_SURFACES_ENABLED && localStorage.getItem('work-center-ui-enabled') !== 'false',
    workCenterAgentId: null,
    workCenterItemsByAgent: {},
    workCenterActivityConnectionGeneration: -1,
    workCenterActivityByAgent: {},
    workCenterActivityLoadingByAgent: {},
    workCenterActivityErrorByAgent: {},
    _workCenterActivityGenerationByAgent: {},
    _workCenterActivityEventGenerationByAgent: {},
    _workCenterActivityEventsByAgent: {},
    _workCenterActivityOwnerGeneration: 0,
    workCenterListPageByAgent: {},
    workCenterListMoreLoadingByAgent: {},
    _workCenterListGenerationByAgent: {},
    _workCenterListQueryByAgent: {},
    _workCenterListFiltersByAgent: {},
    _workCenterListMoreRequestsByAgent: {},
    _workCenterListEventGenerationByAgent: {},
    _workCenterListEventsByAgent: {},
    _workCenterDeletedIdsByAgent: {},
    workCenterDetailByAgent: {},
    workCenterActionMessages: {},
    workCenterActionMessagesLoading: {},
    workCenterActionMessagesError: {},
    workCenterActionRequests: {},
    workCenterActionRequestDetails: {},
    workCenterActionRequestsLoading: {},
    workCenterActionRequestsError: {},
    workCenterActionRequestDetailsLoading: {},
    workCenterActionRequestDetailsError: {},
    workCenterLoadedByAgent: {},
    workCenterLoadingByAgent: {},
    workCenterErrorByAgent: {},
    workCenterWatcherByAgent: {},
    workCenterSettingsByAgent: {},
    workCenterRuntimeByAgent: {},
    workCenterDeliveryInstructionsByAgent: {},
    _workCenterDeliveryInstructionsGenerationByAgent: {},
    workCenterSettingsLoadingByAgent: {},
    workCenterSettingsErrorByAgent: {},
    _workCenterSettingsGenerationByAgent: {},
    _workCenterDetailRequestGenerationByAgent: {},
    _workCenterDetailRequestFenceByAgent: {},
    _workCenterDetailEventRefreshByAgent: {},
    _workCenterActionInputGenerationByAgent: {},
    _workCenterActionMessageRequests: {},
    _workCenterActionMessageGenerationByKey: {},
    _workCenterActionRequestsGeneration: {},
    _workCenterActionRequestDetailsGeneration: {},

    workCenterPending: {},
    workCenterComposerDrafts: {},
    workCenterMessageOutbox: {},
    _workCenterBrowserFence: null,
    _workCenterBrowserUnsubscribe: null,
    workCenterCreateDraft: null,
    yeaftConversationId: null,     // 当前 Yeaft agent 的虚拟 conversationId（从 agent session_ready 获取）
    yeaftConversationIdsByAgent: {}, // { [agentId]: conversationId } 跨机器 agent 的 Yeaft message cache 隔离
    _yeaftPendingConversationPromotions: {}, // { [agentId]: { sourceConversationId, targetConversationId } }
    _yeaftRetiredConversationIdsByAgent: {}, // { [agentId]: string[] }, bounded bridge-generation fence
    _yeaftRetiredConversationTargetsByAgent: {}, // { [agentId]: { [retiredId]: currentId } }
    yeaftSessionAgentById: {},      // Legacy bare-session owner cache; activeSessionKey wins when ids collide.
    yeaftModel: null,              // agent/default Yeaft 模型名；Session override lives in sessions[].config.model
    yeaftModelEffort: null,        // agent/default effort；Session override lives in sessions[].config.modelEffort
    yeaftSessionSceneSelections: {},
    yeaftSessionModelSelections: {}, // Agent/Session-scoped previews until persistence is acknowledged
    yeaftSessionReady: false,     // Session 是否已初始化
    yeaftStatus: null,            // { skills, mcpServers, tools } 从 session_ready 获取
    yeaftAvailableModels: [],     // 可用模型列表 [{ id, provider, label }]
    yeaftStatusByAgent: {},       // { [agentId]: cached yeaft_status/session_ready payload }
    _yeaftRetiredCatalogEpochsByAgent: {}, // { [agentId]: string[] }, bounded restart fence
    yeaftModelsRefreshing: false, // 当前 agent 的 model/status 后台刷新状态
    yeaftModelRefreshError: null, // 当前 agent 最近一次 refresh 错误（保留旧模型列表）
    yeaftYeaftDir: null,          // agent 的 ~/.yeaft 绝对路径（session_ready 携带）— Yeaft workbench 的默认 workDir
    yeaftActiveTasksBySession: {}, // { [`${agentId}\u001f${sessionId}`]: { [taskId]: task snapshot } }
    yeaftStoppingTasksById: {}, // { [`${agentId}\u001f${sessionId}::${taskId}`]: true }
    yeaftToolStatsByAgent: new Map(), // agentId -> { data, pending }
    _yeaftToolStatsOnlySeenAgent: null, // false once more than one Agent is known
    _yeaftToolStatsTaggedServer: false,
    // feat-6af5f9f1 PR B: debug panel data refactor.
    //
    //   Turn = one user prompt + all AI responses (top level)
    //   Loop = one LLM call inside a Turn
    //   Tool = one tool execution inside a Loop
    //
    // `yeaftDebugLoops` is a flat list (per-LLM-call). `yeaftDebugTurnsById`
    // is a {turnId -> turn record} map carrying turn-level data (user
    // prompt, vp, group, memory_used, memory_adjust, totals).
    // `yeaftDebugTurnOrder` preserves insertion order so the panel can
    // render newest-first.
    yeaftDebugLoops: [],
    yeaftDebugTurnsById: {},
    yeaftDebugTurnOrder: [],
    // Hydration status for the persistent file-backed trace round-trip.
    // `loadYeaftDebugHistory()` flips `yeaftDebugHistoryLoading` while
    // the request is in flight; the
    // `yeaft_debug_history` case in messageHandler resets it and stamps
    // `yeaftDebugHistoryFetchedAt`. `yeaftDebugHistoryError` is non-null
    // when the 10-second guard timer fires before the agent replies
    // (agent down / relay loss).
    yeaftDebugHistoryLoading: false,
    yeaftDebugHistoryError: null,
    yeaftDebugHistoryFetchedAt: 0,
    yeaftDebugHistoryProjection: null,
    yeaftDebugHistoryLimit: DEFAULT_YEAFT_DEBUG_HISTORY_LIMIT,
    yeaftDebugHistoryHasMore: false,
    // Turn-level debug panel (per-turn action entry). The panel no longer boots
    // into a history browser: clicking the debug action on an AI turn opens this
    // panel and issues a precise `yeaft_fetch_debug_history` detail request
    // for exactly that turn. `requestId` guards stale responses; the panel
    // only renders `yeaftDebugTurnsById[yeaftDebugPanel.turnId]`.
    yeaftDebugPanel: {
      open: false,
      status: 'idle', // idle | loading | ready | unavailable | error
      requestId: null,
      agentId: null,
      sessionId: null,
      turnId: null,
      error: null,
    },
    // Debug-panel toolbar state.
    // `yeaftDebugSearch` is sent to the agent as a regex over bounded request
    // summaries so the request log can find traces outside the 5-row window.
    // `yeaftDebugSessionFilter` is an optional debug-side pin; default null
    // means the request log is global across Sessions.
    yeaftDebugSearch: '',
    yeaftDebugSessionFilter: null,
    // PR-L: V7 tool-history reflection cards. Keyed by `${conversationId}:${trigger}:${loopRange[0]}-${loopRange[1]}`.
    // Each entry: { trigger, status, loopRange, toolCount, content, durationMs, error,
    // anchorMsgId, anchorOrder }. Rendered inline by MessageList — anchored
    // after the message present at first emit (`pending`).
    yeaftReflectionCards: {},
    // PR-M3: sub-agent cards. Keyed by `${conversationId}:${agentId}`.
    // Each entry: { agentId, agentName, status, text, toolCallCount, turns,
    // error, anchorMsgId, anchorOrder, expanded, updatedAt }.
    // Populated by `sub_agent_event` handler — fed by Engine
    // sub-agent event sink → web-bridge.js → yeaft_output.
    yeaftSubAgentCards: {},
    // ★ task-341: Sidebar V2 is now the only sidebar. Flag kept as a
    // constant `true` for backward-compat with any lingering reads.
    // Legacy <aside class="yeaft-sidebar"> deleted in YeaftPage.
    yeaftSidebarV2Enabled: true,

    // ★ task-fix (group-switch): active group filter for the Yeaft stream.
    // When a user clicks a group row in the sidebar, the main pane narrows
    // to messages tagged with that groupId (both inbound agent messages
    // and outbound user messages sent via the group-chat action). null =
    // no group filter. Mutually exclusive with yeaftActiveThreadFilter —
    // setting one clears the other so the view has a single predicate.
    yeaftActiveSessionFilter: null,

    // (PR #693 review I4 + Fowler M2: removed `pendingGroupSettingsRequest`
    // store-as-event-bus field — replaced by a normal emit chain since
    // MessageList is mounted directly inside YeaftPage.)

    // Bug 1: in-flight SEND-context group, set transiently by
    // handleYeaftOutput before dispatching streaming chunks. Read by
    // addMessageToConversation so arriving messages get stamped with the
    // ORIGINATING group (carried in the yeaft_output envelope) rather than
    // the user's CURRENT filter (which can change while a reply streams).
    _currentYeaftSessionId: null,

    // Per-VP turn routing: set transiently by handleYeaftOutput so that
    // addMessageToConversation / appendToAssistant can route by turnId.
    _currentYeaftVpId: null,
    _currentYeaftTurnId: null,
    _currentYeaftThreadId: null,
    _currentYeaftUserTurnId: null,
    yeaftSessionTurnsBySession: {},
    yeaftUserMessageRoutes: {},
    yeaftRetryableTurnsByKey: {},
    yeaftRetryPendingByKey: {},
    // Terminal AskUser events can beat their tool-use row during reconnect.
    // Keep a small bounded cache and apply the event when the row replays.
    _yeaftAskTerminalEvents: {},
    // Feature system fully removed 2026-05-13; per-VP turns are folded
    // by VpTurnBlock keyed off vpId + message id.

    // Active VP turns — keyed by turnId. Cleared on result or abort ack.
    activeVpTurns: {},
    yeaftQueryProgressByTurn: {},
    yeaftLiveToolExecutions: {},
    _yeaftEndedQueryExecutions: {},

    // vp-status (2026-05-15): authoritative per-VP status table, mirrored
    // from the agent broker. Shape: { [vpId]: { state, since, turnId,
    // groupId } }. Populated by `vp_status_snapshot` (bulk) and updated
    // by `vp_status_changed` (per transition). The vp-timeline helper
    // reads this as the single source of truth — the previous design
    // reverse-inferred from message-level `isStreaming` flags and would
    // drift any time a flag-clearing event was missed.
    //
    // Keyed by vpId only (not (groupId, vpId)) because the timeline
    // pane is already group-scoped: it renders rows for the active
    // group's roster, so multiple groups' status tables never share
    // a row. The composite key lives on the wire (see broker.snapshot)
    // and the `groupId` field is preserved in each entry, so if a
    // future feature wants to display VP status across groups the
    // data is there.
    vpStatuses: {},

    // Per-turn stop requests awaiting the agent ack / terminal event. Used to
    // keep VP-list stop buttons from firing duplicate aborts while the agent
    // tears down a running or queued VP turn.
    stoppingVpTurnIds: {},

    // VP runtime turns: the conversation is a single message stream, and
    // Yeaft message blocks are keyed by VP + message id.

    // task-fix: per-VP typing indicator for Yeaft group chat.
    //   Shape: { [conversationId]: { [vpId]: refCount } }
    //   Nesting by conversationId is what isolates Yeaft typing state from
    //   the Chat view — so a VP that's still streaming when the user
    //   switches to a Chat tab does NOT bleed its avatar / typing dots
    //   into the Chat view (cross-mode state leak).
    // Populated by `vp_typing_start` / `vp_typing_end` events emitted from
    // the agent's handleYeaftGroupChat fan-out loop. Consumed by
    // VpSpeakerHeader to render a three-dot animation next to the VP's
    // avatar — replaces the old global "running cat" which was ambiguous
    // when N VPs were speaking concurrently.
    // The refCount (not a boolean) is so overlapping sends to the same VP
    // degrade gracefully — the dot stays on until the last concurrent
    // dispatch ends.
    yeaftVpTyping: {},

    // ★ task-334-ui-g: VP CRUD pending-request map.
    // Each `vpCrudRequest()` stashes its resolver here keyed by requestId;
    // the `vp_crud_result` event looks it up and resolves the caller. Using
    // a Map (not a plain object) because request IDs are ephemeral and we
    // want O(1) delete on resolve. Guarded with lazy-init in the action so
    // hydration from SSR / rehydration doesn't trip on a non-Map value.
    _vpCrudPending: null,


    // VP-block redesign (2026-05-08): the per-turn detail drawer
    // (`yeaftOpenVpTurnDetail`) was retired alongside VpQuickCard /
    // VpTurnDetailDrawer. Per-turn inspection now happens through the
    // VpTurnBlock collapse layer in the message list.
  }),

  getters: {
    legacyProductSurfacesEnabled: () => LEGACY_PRODUCT_SURFACES_ENABLED,
    pluginCenterAgents: state => pluginConfigHelpers.pluginCenterAgents(state),
    sidebarSessionCatalog(state) {
      if (!sidebarCatalogAuthIsCurrent(state, useAuthStore())) return [];
      return sidebarSessionCatalogRows(state, getSessionsStore()?.sessionList || []);
    },
    sidebarSessionCatalogLoading(state) {
      return !sidebarCatalogAuthIsCurrent(state, useAuthStore())
        || sidebarSessionCatalogIsLoading(state, getSessionsStore()?.sessionList || []);
    },
    // ★ Multi-column: compatibility shim — reads activeConversations[0]
    currentConversation: (state) => state.activeConversations[0] || null,
    // The single source-of-truth selector for "which conversation is the
    // active view sourcing from?". Lives in
    // `helpers/active-conv.js` so the rule can be unit-tested against a
    // plain state shape, and so the three getters below share the
    // canonical implementation instead of each open-coding the ternary.
    activeConversationId: (state) => selectActiveConversationId(state),
    activeSessionRoute(state) {
      if (state.currentView === 'yeaft') {
        const sessionId = resolveActiveYeaftSessionId(state);
        if (!sessionId) return null;
        return {
          runtimeProvider: 'yeaft',
          agentId: resolveAgentIdForSession(state, sessionId),
          sessionId,
        };
      }
      const conversationId = selectActiveConversationId(state);
      if (!conversationId) return null;
      const conversation = state.conversations.find(row => row?.id === conversationId && row.type !== 'yeaft');
      if (!conversation) return null;
      return {
        runtimeProvider: conversation.provider === 'copilot' ? 'copilot' : 'claude-code',
        agentId: conversation.agentId || state.currentAgent || null,
        sessionId: conversationId,
      };
    },
    // ★ Multi-column: compatibility shim — reads messagesMap for primary conversation
    messages(state) {
      const convId = this.activeConversationId;
      const raw = convId ? (state.messagesMap[convId] || EMPTY_ARRAY) : EMPTY_ARRAY;
      // task-fix (session-switch): session filter narrows the stream to one session.
      // Every Yeaft message is stamped with a sessionId at creation time
      // (addMessageToConversation defaults to grp_default), so strict
      // equality is safe — no message can slip through "untagged".
      // Falls back to legacy `groupId` so in-flight messages from older
      // builds still match during a deploy window.
      if (state.currentView === 'yeaft') {
        const sessionId = state.yeaftActiveSessionFilter || null;
        const sessionKey = yeaftHistoryIdentityKey(resolveAgentIdForSession(state, sessionId), sessionId);
        const visibleTurns = state.yeaftMessageWindowState[sessionKey]?.visibleTurns
          || getDefaultYeaftVisibleTurns();
        const focusWindowKey = state.yeaftHistoryFocusWindowBySession?.[sessionKey]?.windowKey || null;
        return sliceScopedYeaftMessagesByRecentTurns(
          raw,
          state.yeaftActiveSessionFilter || null,
          visibleTurns,
          focusWindowKey,
        );
      }
      return raw;
    },
    // ★ Yeaft: the raw message list for the active Yeaft conversation (no thread filter applied).
    yeaftAllMessages: (state) => {
      const convId = resolveYeaftConversationIdForSession(state);
      return convId ? (state.messagesMap[convId] || EMPTY_ARRAY) : EMPTY_ARRAY;
    },
    yeaftVisibleMessages(state) {
      const convId = resolveYeaftConversationIdForSession(state);
      const raw = convId ? (state.messagesMap[convId] || EMPTY_ARRAY) : EMPTY_ARRAY;
      const sessionId = state.yeaftActiveSessionFilter || null;
      const sessionKey = yeaftHistoryIdentityKey(resolveAgentIdForSession(state, sessionId), sessionId);
      const visibleTurns = state.yeaftMessageWindowState[sessionKey]?.visibleTurns
        || getDefaultYeaftVisibleTurns();
      const focusWindowKey = state.yeaftHistoryFocusWindowBySession?.[sessionKey]?.windowKey || null;
      return sliceScopedYeaftMessagesByRecentTurns(
        raw,
        state.yeaftActiveSessionFilter || null,
        visibleTurns,
        focusWindowKey,
      );
    },
    hasHiddenYeaftMessages(state) {
      if (state.currentView !== 'yeaft') return false;
      const convId = resolveYeaftConversationIdForSession(state);
      const raw = convId ? (state.messagesMap[convId] || EMPTY_ARRAY) : EMPTY_ARRAY;
      const sessionId = state.yeaftActiveSessionFilter || null;
      const sessionKey = yeaftHistoryIdentityKey(resolveAgentIdForSession(state, sessionId), sessionId);
      const visibleTurns = state.yeaftMessageWindowState[sessionKey]?.visibleTurns
        || getDefaultYeaftVisibleTurns();
      return hasHiddenScopedYeaftMessageTurns(raw, state.yeaftActiveSessionFilter || null, visibleTurns);
    },
    yeaftSessionTurns(state) {
      if (state.currentView !== 'yeaft') return EMPTY_ARRAY;
      const agentId = resolveAgentIdForSession(state, state.yeaftActiveSessionFilter);
      const key = yeaftSessionIdentityKey(agentId, state.yeaftActiveSessionFilter);
      const snapshot = state.yeaftSessionTurnsBySession[key];
      return snapshot?.turns || EMPTY_ARRAY;
    },
    activeYeaftHistoryState(state) {
      return activeYeaftHistoryLoadState(state);
    },
    yeaftManualHistoryRefreshLoading(state) {
      const manual = state._yeaftManualHistoryRefresh || null;
      if (!manual?.requestId) return false;
      const sessionKey = yeaftHistoryIdentityKey(manual.agentId, manual.sessionId);
      const activeIdentity = activeYeaftHistoryIdentity(state);
      const load = state.yeaftSessionHistoryState?.[sessionKey] || null;
      return activeIdentity.sessionKey === sessionKey
        && load?.loading === true
        && load.requestId === manual.requestId;
    },
    yeaftInitialHistoryLoading(state) {
      const load = activeYeaftHistoryLoadState(state);
      return state.currentView === 'yeaft'
        && !!state.yeaftActiveSessionFilter
        && !!load?.loading
        && !load?.loaded
        && this.yeaftVisibleMessages.length === 0;
    },
    // task-fix: per-VP typing-indicator getters scoped to the CURRENT
    // conversation. Components read these instead of the underlying
    // `yeaftVpTyping` shape so the nested data layout stays an internal
    // detail of the store. The cross-mode isolation invariant is then
    // a property of the getter contract, not something each consumer has
    // to remember to enforce.
    //
    // Routes through `activeConversationId` so chat-mode handlers that
    // clobber `activeConversations` while the user is in Yeaft cannot
    // make typing badges silently disappear.
    vpsTypingInCurrentConv(state) {
      const convId = this.activeConversationId;
      if (!convId) return EMPTY_ARRAY;
      const inner = (state.yeaftVpTyping || {})[convId];
      if (!inner) return EMPTY_ARRAY;
      const ids = Object.keys(inner).filter((vpId) => (inner[vpId] || 0) > 0);
      return ids.length === 0 ? EMPTY_ARRAY : ids;
    },
    // Factory getter: "is `vpId` typing in the current conversation?"
    // Pinia getters that return a function of the props are how we
    // expose argument-taking lookups while still keeping the underlying
    // shape private to the store. VpSpeakerHeader uses this so it never
    // touches the nested map directly.
    isVpTypingInCurrentConv(state) {
      return (vpId) => {
        if (!vpId) return false;
        const convId = this.activeConversationId;
        if (!convId) return false;
        const inner = (state.yeaftVpTyping || {})[convId];
        if (!inner) return false;
        return (inner[vpId] || 0) > 0;
      };
    },
    // feat-6af5f9f1 PR B: Turn-grouped debug records for the redesigned
    // panel. Returns `[{ turnId, userPrompt, vpId, groupId, openedAt,
    //                    loops: Loop[], reflections: Card[], memoryLoaded,
    //                    memoryAdjust, totalMs, totalTokens, loopCount }, ...]`
    // sorted newest-first.
    //
    // Request log filtering is independent from the main Session pane. By
    // default it shows the loaded global trace window; an explicit debug filter
    // may still pin a Session for legacy callers, but active Session selection
    // no longer narrows the request log.
    yeaftDebugTurnsForActiveSession: (state) => {
      const order = state.yeaftDebugTurnOrder || EMPTY_ARRAY;
      const byId = state.yeaftDebugTurnsById || {};
      const allLoops = state.yeaftDebugLoops || EMPTY_ARRAY;
      const reflections = state.yeaftReflectionCards || {};

      const debugFilter = state.yeaftDebugSessionFilter;
      let target;
      if (debugFilter === '__all__') {
        target = null;
      } else if (debugFilter) {
        target = debugFilter;
      } else {
        target = null;
      }

      // Group loops by turnId once.
      const loopsByTurn = {};
      for (const loop of allLoops) {
        if (!loop || !loop.turnId) continue;
        if (!loopsByTurn[loop.turnId]) loopsByTurn[loop.turnId] = [];
        loopsByTurn[loop.turnId].push(loop);
      }
      // Group reflections by turnId.
      const reflectionsByTurn = {};
      for (const key of Object.keys(reflections)) {
        const card = reflections[key];
        if (!card || !card.turnId) continue;
        if (!reflectionsByTurn[card.turnId]) reflectionsByTurn[card.turnId] = [];
        reflectionsByTurn[card.turnId].push(card);
      }

      const out = [];
      for (let i = order.length - 1; i >= 0; i--) {
        const turnId = order[i];
        const turn = byId[turnId];
        if (!turn) continue;
        if (target && turn.sessionId && turn.sessionId !== target) continue;

        const loops = loopsByTurn[turnId] || EMPTY_ARRAY;
        const refls = reflectionsByTurn[turnId] || EMPTY_ARRAY;

        // fix-debug-panel-live-aggregates: the turn header (NL · Xms · Y tok)
        // is sourced from `turn.loopCount` / `totalMs` / `totalTokens`, which
        // are only stamped by the `turn_close` event (chat.js:1130). While a
        // turn is still in flight those fields are 0, so the header shows
        // "0L 0ms 0 tok". Worse, the template falls back to
        // `turn.loops.length` for the L count, but the global loop ring is
        // capped at MAX_YEAFT_DEBUG_LOOPS for live detail payloads,
        // so a long in-flight turn can otherwise pin the header at that cap.
        // For old turns hydrated from SQLite
        // whose `turn_close` was never persisted, the row stays "0L" forever.
        //
        // Fix: derive live aggregates from the per-turn loops we just
        // grouped and prefer them whenever the turn isn't closed. For
        // closed turns we trust the stamped totals (they include the
        // final partial loop), but still backfill loopCount when it's 0
        // — that's the SQLite-hydration case where the engine recorded
        // every loop row but never wrote a turn-level summary.
        const liveLoopCount = loops.length;
        let liveTokens = 0;
        let liveMs = 0;
        for (const lp of loops) {
          const u = lp && lp.usage;
          if (u && Number.isFinite(u.totalTokens)) liveTokens += u.totalTokens;
          else if (u) liveTokens += (u.totalInputTokens || ((u.inputTokens || 0) + (u.cacheReadTokens || 0) + (u.cacheWriteTokens || 0))) + (u.outputTokens || 0);
          if (lp && Number.isFinite(lp.latencyMs)) liveMs += lp.latencyMs;
        }
        const isOpen = !turn.closedAt;
        const merged = {
          ...turn,
          loopCount: (isOpen || !turn.loopCount) ? liveLoopCount : turn.loopCount,
          totalTokens: (isOpen || !turn.totalTokens) ? liveTokens : turn.totalTokens,
          totalMs: (isOpen || !turn.totalMs) ? liveMs : turn.totalMs,
          loops,
          reflections: refls,
        };
        out.push(merged);
      }
      return out;
    },
    // PR C: distinct sessionIds present in the current debug history,
    // for the toolbar session-filter dropdown.
    yeaftDebugAvailableSessions: (state) => {
      const seen = new Set();
      for (const turnId of state.yeaftDebugTurnOrder || EMPTY_ARRAY) {
        const turn = state.yeaftDebugTurnsById[turnId];
        if (turn && turn.sessionId) seen.add(turn.sessionId);
      }
      return Array.from(seen).sort();
    },
    // PR C: total turns ignoring filters — used to render "showing M of N"
    // in the toolbar so the user knows when they have unsearched data.
    yeaftDebugTurnTotal: (state) => {
      return (state.yeaftDebugTurnOrder || EMPTY_ARRAY).length;
    },
    // ★ Multi-column: compatibility shim — alias for messagesMap
    messagesCache: (state) => state.messagesMap,
    // ★ Multi-column: whether multiple columns are active
    isMultiColumn: (state) => state.activeConversations.length > 1,
    // ★ Split-screen: whether in split-screen mode (2+ panels)
    isSplitMode: (state) => state.panels.length > 1,
    // 当前页面/session 是否在处理中。
    // Chat uses the active conversation id; Yeaft must be scoped to the
    // selected Session because one virtual Yeaft conversation contains many
    // Sessions and VP turns can overlap across them.
    isProcessing: (state) => {
      if (state.currentView === 'yeaft') {
        const sessionId = resolveActiveYeaftSessionId(state);
        if (!sessionId) return false;
        return isYeaftSessionProcessingState(state, sessionId, resolveAgentIdForSession(state, sessionId));
      }
      return state.currentConversation ? !!state.processingConversations[state.currentConversation] : false;
    },
    canSend: (state) => {
      if (!state.currentAgent || !state.currentConversation) return false;
      return true; // 始终允许发送（排队机制支持）
    },
    currentAgentName: (state) => {
      return state.currentAgentInfo?.name || '选择 Agent';
    },
    currentAgentWorkDir: (state) => {
      return state.currentAgentInfo?.workDir || '';
    },
    // Effective workDir for the workbench (Files / Git tabs).
    //
    // Chat mode: the conversation's project dir (`currentWorkDir`) takes
    // precedence, falling back to the agent's cwd. Preserves prior behavior.
    //
    // Yeaft mode matches Server route resolution: Session cwd, then its
    // owning Agent's execution cwd. yeaftDir owns runtime data, not code.
    effectiveWorkDir: (state) => {
      if (state.currentView === 'yeaft') {
        return resolveYeaftWorkbenchWorkDir(state);
      }
      return state.currentWorkDir || state.currentAgentInfo?.workDir || '';
    },
    fileReferenceResolutionContextKey: (state) => {
      const route = state.currentView === 'yeaft'
        ? (() => {
            const sessionId = resolveActiveYeaftSessionId(state);
            return sessionId ? {
              runtimeProvider: 'yeaft',
              agentId: resolveAgentIdForSession(state, sessionId),
              sessionId,
            } : null;
          })()
        : (() => {
            const conversationId = selectActiveConversationId(state);
            const conversation = state.conversations.find(row => row?.id === conversationId && row.type !== 'yeaft');
            return conversation ? {
              runtimeProvider: conversation.provider === 'copilot' ? 'copilot' : 'claude-code',
              agentId: conversation.agentId || state.currentAgent || null,
              sessionId: conversationId,
            } : null;
          })();
      const agentId = route?.agentId || state.currentAgent || null;
      const conversationId = route?.runtimeProvider === 'yeaft'
        ? resolveYeaftConversationIdForSession(state, route.sessionId, agentId)
        : state.currentConversation;
      const canResolve = agentHasCapability(state, agentId, 'file_reference_resolution');
      if (!agentId || !conversationId || !canResolve) return '';
      const workDir = state.currentView === 'yeaft'
        ? resolveYeaftWorkbenchWorkDir(state)
        : state.currentWorkDir || state.currentAgentInfo?.workDir || '';
      return JSON.stringify([
        state.connectionState,
        state.authenticated,
        state.workbenchRouteProtocolSupported,
        route?.runtimeProvider || '',
        agentId,
        route?.sessionId || '',
        conversationId,
        workDir,
        agentHasCapability(state, agentId, 'file_editor'),
        agentHasCapability(state, agentId, 'workbench_session_routes'),
        agentHasCapability(state, agentId, 'response_image_preview'),
      ]);
    },
    // 当前 Agent 的能力列表
    currentAgentCapabilities: (state) => {
      return state.currentAgentInfo?.capabilities || ['terminal', 'file_editor', 'background_tasks'];
    },
    // 检查当前 Agent 是否支持指定能力
    hasCapability: (state) => (capability) => {
      const caps = state.currentAgentInfo?.capabilities || ['terminal', 'file_editor', 'background_tasks'];
      return caps.includes(capability);
    },
    // Workbench routes can remain bound to an Agent other than the page-level
    // currentAgent while Session inventory and history settle. Capability
    // checks for those routes must use the route owner, not the selected Agent.
    hasAgentCapability: (state) => (agentId, capability) => (
      agentHasCapability(state, agentId, capability)
    ),
    // 获取会话标题
    getConversationTitle: (state) => (conversationId) => {
      return state.customConversationTitles[conversationId] || state.conversationTitles[conversationId] || null;
    },
    // 获取当前会话的执行状态
    executionStatus: (state) => {
      if (!state.currentConversation) {
        return { currentTool: null, toolHistory: [], lastActivity: null };
      }
      return state.executionStatusMap[state.currentConversation] || { currentTool: null, toolHistory: [], lastActivity: null };
    },
    // 检查某个会话是否在处理中
    isConversationProcessing: (state) => (conversationId) => {
      return !!state.processingConversations[conversationId];
    },
    // True while a non-Claude provider session boots in the background (between
    // conversation_created and its system_init / error frame). Drives the
    // "connecting" indicator so a deferred boot doesn't look idle.
    isConversationConnecting: (state) => (conversationId) => {
      if (!conversationId) return false;
      const conv = state.conversations.find(c => c.id === conversationId);
      return !!conv?.connecting;
    },
    isConversationCompacting: (state) => (conversationId) => {
      if (!conversationId) return false;
      return state.compactStatus?.conversationId === conversationId
        && state.compactStatus?.status === 'compacting';
    },
    isYeaftSessionProcessing: (state) => (sessionId, agentId = null) => (
      isYeaftSessionProcessingState(state, sessionId, agentId)
    ),
    isSessionHistorySyncing: (state) => (routeRef) => {
      const sessionId = routeRef?.sessionId || null;
      if (!sessionId) return false;
      if (routeRef.runtimeProvider === 'yeaft') {
        return !!state.yeaftSessionHistoryState?.[
          yeaftHistoryIdentityKey(routeRef.agentId || null, sessionId)
        ]?.loading;
      }
      return !!state.chatHistoryRequests?.[chatCatalogKey(sessionId)]?.loading;
    },
    isYeaftSessionUnread: (state) => (sessionId, agentId = null) => {
      if (!sessionId) return false;
      const ownerAgentId = resolveAgentIdForSession(state, sessionId, agentId);
      if (!ownerAgentId) return false;
      return !!state.yeaftUnreadSessionKeys?.[yeaftCatalogKey(ownerAgentId, sessionId)];
    },
    // 是否显示恢复提示
    showRecoveryBanner: (state) => {
      return state.pendingRecovery && !state.recoveryDismissed && !state.currentConversation;
    },
    // 当前会话的 subagent 列表
    currentSubagents: (state) => {
      if (!state.currentConversation) return EMPTY_ARRAY;
      const convSubagents = state.subagents[state.currentConversation];
      if (!convSubagents) return EMPTY_ARRAY;
      return Object.values(convSubagents);
    },
    // 是否有正在运行的 subagent
    hasRunningSubagents: (state) => {
      if (!state.currentConversation) return false;
      const convSubagents = state.subagents[state.currentConversation];
      if (!convSubagents) return false;
      return Object.values(convSubagents).some(s => s.status === 'running');
    },
    // 运行中的 subagent 数
    runningSubagentCount: (state) => {
      if (!state.currentConversation) return 0;
      const convSubagents = state.subagents[state.currentConversation];
      if (!convSubagents) return 0;
      return Object.values(convSubagents).filter(s => s.status === 'running').length;
    },
    // 当前展开的 subagent 的消息列表
    activeSubagentMessages: (state) => {
      if (!state.currentConversation || !state.activeSubagentId) return EMPTY_ARRAY;
      const convSubagents = state.subagents[state.currentConversation];
      if (!convSubagents) return EMPTY_ARRAY;
      const agent = convSubagents[state.activeSubagentId];
      const messages = Array.isArray(agent?.messages) ? agent.messages : EMPTY_ARRAY;
      return messages.filter((msg) => msg?.type === 'text');
    },
    // 当前选中的后台任务详情（保留接口兼容）
    selectedTaskInfo: () => {
      return null;
    },
    // 当前 conversation 的 MCP servers 列表
    currentMcpServers: (state) => {
      if (!state.currentConversation) return EMPTY_ARRAY;
      return state.conversationMcpServers[state.currentConversation] || EMPTY_ARRAY;
    }
  },

  actions: {
    /**
     * Activate the Chat surface and finish any suspended Yeaft-to-Chat
     * transition. Cold Yeaft restores carry a pending Chat conversation rather
     * than a live snapshot. Restore it only on an ordinary return to Chat,
     * not when an explicit catalog destination is already being selected.
     *
     * @param {{ persistPreference?: boolean, restoreColdSelection?: boolean }} options
     */
    activateChatView({ persistPreference = false, restoreColdSelection = true } = {}) {
      const pendingChatRestoreConversationId = restoreColdSelection ? this._pendingChatRestoreConversationId : null;
      this._pendingChatRestoreConversationId = null;
      const pendingChatConversation = pendingChatRestoreConversationId
        ? this.conversations.find(conversation => conversation.id === pendingChatRestoreConversationId)
        : null;
      const pendingChatAgent = pendingChatConversation?.agentId
        ? this.agents.find(agent => agent.id === pendingChatConversation.agentId && agent.online)
        : null;
      if (!this._savedChatIdentity && pendingChatConversation && pendingChatAgent) {
        this._savedChatIdentity = {
          agentId: pendingChatAgent.id,
          agentInfo: { ...pendingChatAgent },
          workDir: pendingChatConversation.workDir || pendingChatAgent.workDir || null,
        };
      }
      this.currentView = 'chat';
      if (persistPreference) {
        yeaftViewHelpers.persistPreferredConversationView('chat');
      }
      const chatIdentity = this._savedChatIdentity || null;
      const pendingTargetsAnotherAgent = this.pendingAgentSelection
        && this.pendingAgentSelection.agentId !== chatIdentity?.agentId;
      if (chatIdentity?.agentId
          && (this.currentAgent !== chatIdentity.agentId || pendingTargetsAnotherAgent)) {
        this.selectAgent(chatIdentity.agentId);
      }
      yeaftViewHelpers.applyLeaveYeaftTransition(this);
      if (pendingChatRestoreConversationId && pendingChatConversation && pendingChatAgent) {
        this.autoRestoreConversation(pendingChatRestoreConversationId);
        this.sendWsMessage({
          type: 'refresh_conversation',
          conversationId: pendingChatRestoreConversationId,
        });
      }
    },

    // =====================
    // Work Center
    // =====================
    isDigitalPersonUiEnabled(agentId = this.currentAgent) {
      return !!agentId && Object.hasOwn(this.digitalPersonUiEnabledByAgent, agentId)
        && this.digitalPersonUiEnabledByAgent[agentId] === true;
    },
    setDigitalPersonUiEnabled(enabled, agentId = this.currentAgent) {
      if (!LEGACY_PRODUCT_SURFACES_ENABLED || !agentId) return false;
      this.digitalPersonUiEnabledByAgent = {
        ...this.digitalPersonUiEnabledByAgent, [agentId]: enabled === true,
      };
      writePersonUiPreferences(this.digitalPersonUiEnabledByAgent);
      if (enabled !== true && this.digitalPersonAgentId === agentId) this.leaveDigitalPerson();
      return true;
    },
    enterDigitalPerson(agentId = null) {
      if (!LEGACY_PRODUCT_SURFACES_ENABLED) return false;
      agentId = agentId || resolveDigitalPersonAgentId(this);
      if (!availableDigitalPersonAgents(this).some(agent => agent.id === agentId)) return false;
      this.leaveWorkCenter();
      this.closePluginCenter();
      this.digitalPersonAgentId = agentId;
      this.digitalPersonOpen = true;
      this.closeSessionSidebar();
      return true;
    },
    leaveDigitalPerson() { this.digitalPersonOpen = false; },
    enterWorkCenter(agentId = null) {
      if (!LEGACY_PRODUCT_SURFACES_ENABLED) return false;
      if (!this.hydrateWorkCenterBrowserState()) return false;
      const compatibleAgents = this.agents.filter(agent => agent?.online
        && Array.isArray(agent.capabilities) && agent.capabilities.includes('work_center'));
      const target = compatibleAgents.some(agent => agent.id === agentId)
        ? agentId
        : (compatibleAgents.some(agent => agent.id === this.workCenterAgentId)
          ? this.workCenterAgentId
          : (compatibleAgents[0]?.id || null));
      // Work Center requests carry their own Agent identity. Do not switch the
      // chat Agent: leaving this surface must return to the original Session.
      this.leaveDigitalPerson();
      this.closePluginCenter();
      this.workCenterAgentId = target;
      this.workCenterOpen = true;
      // Reveal the destination instead of leaving the mobile drawer over it.
      this.closeSessionSidebar();
      if (target) this.listWorkItems(target).catch(() => {});
      return true;
    },
    leaveWorkCenter() {
      if (!this.workCenterOpen) return;
      this.workCenterOpen = false;
      const url = new URL(window.location.href);
      for (const key of ['workAgentId', 'workItemId', 'workContent']) url.searchParams.delete(key);
      window.history.replaceState({ ...window.history.state, workCenter: false, workCenterContent: false },
        '', `${url.pathname}${url.search}${url.hash}`);
    },
    setWorkCenterUiEnabled(enabled) {
      if (!LEGACY_PRODUCT_SURFACES_ENABLED) return;
      this.workCenterUiEnabled = enabled !== false;
      try {
        localStorage.setItem('work-center-ui-enabled', String(this.workCenterUiEnabled));
      } catch (_) { /* keep the in-memory preference when storage is unavailable */ }
      if (!this.workCenterUiEnabled) this.leaveWorkCenter();
    },
    setUiMode(mode, { persistCloud = true, writeLocal = true } = {}) {
      const next = mode === 'classic' ? 'classic' : 'cosmos';
      this.uiMode = writeLocal ? yeaftAutoRouteHelpers.writeUiMode(next) : next;
      if (persistCloud) {
        try { useUserPreferences().saveCosmosConfig?.({ uiMode: this.uiMode }); } catch (_) { /* ignore in isolated test hosts */ }
      }
      return this.uiMode;
    },
    openPluginCenter(agentId = null) {
      const agents = pluginConfigHelpers.pluginCenterAgents(this);
      const inspectable = agent => agent?.online || this.pluginConfigByAgent[agent?.id]?.loaded;
      const target = agents.find(agent => inspectable(agent) && agent.id === agentId)
        || agents.find(agent => inspectable(agent) && agent.id === this.currentAgent)
        || agents.find(agent => inspectable(agent) && agent.id === this.pluginCenterAgentId)
        || agents.find(agent => inspectable(agent))
        || null;
      if (!target) return false;
      this.leaveDigitalPerson();
      this.leaveWorkCenter();
      this.pluginCenterAgentId = target.id;
      this.pluginCenterOpen = true;
      return true;
    },
    closePluginCenter() {
      this.pluginCenterOpen = false;
    },
    pluginCatalogKey(agentId, workDir = '') {
      return `${agentId || ''}\u001f${String(workDir || '').trim()}`;
    },
    clearPluginState() {
      pluginConfigHelpers.clearPluginState(this);
    },
    loadPluginConfig(agentId = this.pluginCenterAgentId || this.currentAgent) {
      return pluginConfigHelpers.loadPluginConfig(this, agentId);
    },
    savePluginConfig(plugins, agentId = this.pluginCenterAgentId || this.currentAgent) {
      return pluginConfigHelpers.savePluginConfig(this, plugins, agentId);
    },
    setPluginEnabled(field, itemName, enabled, catalogNames, agentId = this.pluginCenterAgentId || this.currentAgent) {
      return pluginConfigHelpers.setPluginEnabled(this, field, itemName, enabled, catalogNames, agentId);
    },
    retryPluginConfig(agentId = this.pluginCenterAgentId || this.currentAgent) {
      return pluginConfigHelpers.retryPluginConfig(this, agentId);
    },
    activePluginSession() {
      const sessionId = this.yeaftActiveSessionFilter || getSessionsStore()?.activeSessionId || null;
      if (!sessionId) return { sessionId: '', workDir: '' };
      const agentId = resolveAgentIdForSession(this, sessionId);
      const row = getSessionsStore()?.sessionById?.(sessionId, agentId) || null;
      return {
        sessionId,
        agentId: row?.agentId || agentId || '',
        workDir: typeof row?.workDir === 'string' ? row.workDir.trim() : '',
      };
    },
    managedSkillRequestKey(agentId, scope, sessionId) {
      return `${agentId || ''}\u001f${scope || ''}\u001f${sessionId || ''}`;
    },
    mutateManagedSkill({ action, scope, skill, name, sessionId = '' } = {}, agentId = this.pluginCenterAgentId || this.currentAgent) {
      if (!agentId) return Promise.resolve({ catalog: { tools: [], skills: [], skillSources: [], mcpServers: [] }, error: 'no agent' });
      const target = this.agents.find(agent => agent?.id === agentId);
      if (!agentSupportsYeaftManagedSkills(target)) {
        return Promise.resolve({ catalog: { tools: [], skills: [], skillSources: [], mcpServers: [] }, error: 'The selected Agent does not support Skill management; upgrade and restart the Agent' });
      }
      const requestId = `managed-skill-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const key = this.managedSkillRequestKey(agentId, scope, sessionId);
      this.managedSkillRequestByKey = { ...this.managedSkillRequestByKey, [key]: requestId };
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          const pending = this._pluginPending?.[requestId];
          if (!pending) return;
          delete this._pluginPending[requestId];
          resolve({ catalog: { tools: [], skills: [], skillSources: [], mcpServers: [] }, error: 'timeout' });
        }, 10_000);
        this._pluginPending[requestId] = {
          resolve, timer, kind: 'managed-skill', agentId, key,
          workDir: scope === 'project' ? (this.activePluginSession().workDir || '') : '',
        };
        this.sendWsMessage({
          type: 'yeaft_managed_skill', agentId, requestId, action, scope,
          ...(sessionId ? { sessionId } : {}),
          ...(skill ? { skill } : {}),
          ...(name ? { name } : {}),
        });
      });
    },
    loadPluginSkillDetail(name, agentId = this.pluginCenterAgentId || this.currentAgent, workDir = '') {
      return pluginConfigHelpers.loadPluginSkillDetail(this, name, agentId, workDir);
    },
    loadPluginCatalog(agentId = this.pluginCenterAgentId || this.currentAgent, workDir = '') {
      if (!agentId) return Promise.resolve({ catalog: { tools: [], skills: [], mcpServers: [] }, error: 'no agent' });
      const target = this.agents.find(agent => agent?.id === agentId);
      if (!agentSupportsYeaftPlugins(target)) {
        return Promise.resolve({ catalog: { tools: [], skills: [], mcpServers: [] }, error: 'The selected Agent does not support Plugins; upgrade and restart the Agent' });
      }
      const key = this.pluginCatalogKey(agentId, workDir);
      const requestId = `plugins-catalog-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      this.pluginCatalogRequestByKey = { ...this.pluginCatalogRequestByKey, [key]: requestId };
      this.pluginCatalogByKey = {
        ...this.pluginCatalogByKey,
        [key]: { ...(this.pluginCatalogByKey[key] || {}), loading: true, error: null },
      };
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          const pending = this._pluginPending?.[requestId];
          if (!pending) return;
          delete this._pluginPending[requestId];
          if (this.pluginCatalogRequestByKey?.[key] === requestId) {
            this.pluginCatalogByKey = {
              ...this.pluginCatalogByKey,
              [key]: { ...(this.pluginCatalogByKey[key] || {}), loading: false, error: 'timeout' },
            };
          }
          resolve({ catalog: { tools: [], skills: [], mcpServers: [] }, error: 'timeout' });
        }, 10_000);
        this._pluginPending[requestId] = { resolve, timer, kind: 'catalog', agentId, key };
        this.sendWsMessage({ type: 'yeaft_plugin_catalog', agentId, requestId, workDir: String(workDir || '').trim() });
      });
    },
    enterWorkCenterFromSession(session, seedGoal = '') {
      if (!LEGACY_PRODUCT_SURFACES_ENABLED || !session?.id) return;
      const agentId = session.agentId || resolveAgentIdForSession(this, session.id);
      const requirement = String(seedGoal || session.title || session.name || '').trim();
      this.workCenterCreateDraft = {
        sourceAgentId: agentId,
        requirement,
        workDir: String(session.workDir || '').trim(),
        origin: { sessionId: session.id, messageId: null, createdBy: 'user' },
        linkedSessionIds: [session.id],
      };
      this.enterWorkCenter(agentId);
    },
    hydrateWorkCenterBrowserState() {
      if (!this._workCenterBrowserUnsubscribe) {
        this._workCenterBrowserUnsubscribe = subscribeWorkCenterBrowserOwner(() => {
          if (!isWorkCenterBrowserFenceCurrent(this._workCenterBrowserFence)) {
            this.clearWorkCenterBrowserState();
          }
        });
      }
      const fence = currentWorkCenterBrowserOwner();
      if (!fence) {
        this._workCenterBrowserFence = null;
        this.workCenterComposerDrafts = {};
        this.workCenterMessageOutbox = {};
        this.clearWorkCenterActivityState();
        return false;
      }
      if (!isWorkCenterBrowserFenceCurrent(this._workCenterBrowserFence)) {
        this.clearWorkCenterActivityState();
        const persisted = readWorkCenterBrowserState(fence);
        this._workCenterBrowserFence = fence;
        this.workCenterComposerDrafts = persisted.drafts;
        this.workCenterMessageOutbox = persisted.outbox;
      }
      return true;
    },
    clearWorkCenterBrowserState() {
      this._workCenterBrowserFence = null;
      this.workCenterComposerDrafts = {};
      this.workCenterMessageOutbox = {};
      this.clearWorkCenterActivityState();
    },
    clearWorkCenterActivityState() {
      this._workCenterActivityOwnerGeneration = Number(this._workCenterActivityOwnerGeneration || 0) + 1;
      this.workCenterActivityByAgent = {};
      this.workCenterActivityLoadingByAgent = {};
      this.workCenterActivityErrorByAgent = {};
      this._workCenterActivityGenerationByAgent = {};
      this._workCenterActivityEventGenerationByAgent = {};
      this._workCenterActivityEventsByAgent = {};
      // Invalidate list/detail writers as well: they can synchronize activity.
      for (const field of ['_workCenterListGenerationByAgent', '_workCenterDetailRequestGenerationByAgent']) {
        this[field] = Object.fromEntries(Object.entries(this[field] || {})
          .map(([agentId, generation]) => [agentId, Number(generation || 0) + 1]));
      }
      for (const field of [
        'workCenterItemsByAgent', 'workCenterDetailByAgent', 'workCenterLoadedByAgent',
        'workCenterLoadingByAgent', 'workCenterErrorByAgent', 'workCenterListPageByAgent',
        'workCenterListMoreLoadingByAgent', 'workCenterWatcherByAgent',
        '_workCenterListQueryByAgent', '_workCenterListFiltersByAgent',
        '_workCenterListMoreRequestsByAgent', '_workCenterListEventsByAgent',
        '_workCenterDetailRequestFenceByAgent', '_workCenterDetailEventRefreshByAgent',
      ]) this[field] = {};
    },
    workCenterComposerKey(agentId, workItemId) {
      return workCenterClientMessageKey(agentId, workItemId);
    },
    saveWorkCenterComposerDraft(agentId, workItemId, draft = {}) {
      const key = workCenterClientMessageKey(agentId, workItemId);
      if (!agentId || !workItemId) return;
      const quote = normalizeSessionMessageQuote(draft.quote);
      const next = {
        ...(this.workCenterComposerDrafts || {}),
        [key]: {
          text: String(draft.text || ''),
          ...(quote ? { quote } : {}),
          attachments: Array.isArray(draft.attachments) ? draft.attachments : [],
          target: normalizedWorkCenterDraftTarget(draft.target),
          error: String(draft.error || ''),
        },
      };
      if (!writeWorkCenterDrafts(next, this._workCenterBrowserFence)) return false;
      this.workCenterComposerDrafts = next;
      return true;
    },
    loadWorkCenterComposerDraft(agentId, workItemId) {
      return this.workCenterComposerDrafts?.[workCenterClientMessageKey(agentId, workItemId)] || null;
    },
    removeWorkCenterComposerDraft(agentId, workItemId) {
      const key = workCenterClientMessageKey(agentId, workItemId);
      const next = { ...(this.workCenterComposerDrafts || {}) };
      delete next[key];
      if (!writeWorkCenterDrafts(next, this._workCenterBrowserFence)) return false;
      this.workCenterComposerDrafts = next;
      return true;
    },
    prepareWorkCenterMessageEnvelope(input = {}) {
      const payload = workCenterEnvelopePayload(input);
      const key = workCenterClientMessageKey(payload.agentId, payload.workItemId);
      const existing = this.workCenterMessageOutbox?.[key] || null;
      if (existing) return existing;
      const envelope = {
        ...payload,
        clientMessageId: globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`,
        createdAt: Date.now(),
      };
      const next = { ...(this.workCenterMessageOutbox || {}), [key]: envelope };
      if (!writeWorkCenterOutbox(next, this._workCenterBrowserFence)) return null;
      this.workCenterMessageOutbox = next;
      return envelope;
    },
    loadWorkCenterMessageEnvelope(agentId, workItemId) {
      return this.workCenterMessageOutbox?.[workCenterClientMessageKey(agentId, workItemId)] || null;
    },
    replaceWorkCenterMessageEnvelopeAttachments(agentId, workItemId, attachments = []) {
      const key = workCenterClientMessageKey(agentId, workItemId);
      const envelope = this.workCenterMessageOutbox?.[key];
      if (!envelope) return null;
      const replacement = {
        ...envelope,
        attachments: Array.isArray(attachments) ? attachments.map(attachment => ({
          fileId: attachment?.fileId || '',
          name: attachment?.name || '',
          mimeType: attachment?.mimeType || '',
          size: Math.max(0, Number(attachment?.size) || 0),
        })) : [],
      };
      const next = { ...(this.workCenterMessageOutbox || {}), [key]: replacement };
      if (!writeWorkCenterOutbox(next, this._workCenterBrowserFence)) return null;
      this.workCenterMessageOutbox = next;
      return replacement;
    },
    discardWorkCenterMessageEnvelope(agentId, workItemId) {
      const key = workCenterClientMessageKey(agentId, workItemId);
      const next = { ...(this.workCenterMessageOutbox || {}) };
      delete next[key];
      if (!writeWorkCenterOutbox(next, this._workCenterBrowserFence)) return false;
      this.workCenterMessageOutbox = next;
      return true;
    },
    confirmWorkCenterMessageEnvelope(agentId, workItemId, clientMessageId) {
      const key = workCenterClientMessageKey(agentId, workItemId);
      const envelope = this.workCenterMessageOutbox?.[key];
      if (!envelope || envelope.clientMessageId !== clientMessageId) return false;
      const next = { ...(this.workCenterMessageOutbox || {}) };
      delete next[key];
      if (!writeWorkCenterOutbox(next, this._workCenterBrowserFence)) return false;
      this.workCenterMessageOutbox = next;
      this.removeWorkCenterComposerDraft(agentId, workItemId);
      return true;
    },
    workCenterRequest(op, payload = {}, agentId = null) {
      const target = agentId || this.workCenterAgentId || this.currentAgent;
      if (!target) return Promise.reject(new Error('No Agent selected'));
      const requestId = `work-center-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          delete this.workCenterPending[requestId];
          reject(new Error('Work Center request timed out'));
        }, 30_000);
        this.workCenterPending[requestId] = {
          resolve,
          reject,
          timer,
          agentId: target,
          op,
          clientMessageId: typeof payload.clientMessageId === 'string' ? payload.clientMessageId : null,
        };
        this.sendWsMessage({ type: 'work_center_request', agentId: target, requestId, op, payload });
      });
    },
    workItemMatchesBoardQuery(item, filters = {}) {
      if (!item) return false;
      if (filters.lane && item.boardLane !== filters.lane) return false;
      if (filters.vpId && !(item.executors || []).some(executor => executor?.id === filters.vpId)) return false;
      if (filters.workItemType && item.workItemType !== filters.workItemType) return false;
      if (filters.updatedFrom && Number(item.updatedAt) < Number(filters.updatedFrom)) return false;
      if (filters.updatedTo && Number(item.updatedAt) > Number(filters.updatedTo)) return false;
      const keyword = String(filters.keyword || '').trim().toLowerCase();
      return !keyword || String(item.title || '').toLowerCase().includes(keyword)
        || String(item.goal || '').toLowerCase().includes(keyword);
    },
    applyWorkItemBoardSummary(items, summary, filters = {}) {
      const merged = applyWorkItemSummary(items, summary);
      const accepted = merged.find(item => item?.id === summary?.id) || null;
      if (!accepted || this.workItemMatchesBoardQuery(accepted, filters)) return merged;
      return merged.filter(item => item.id !== accepted.id);
    },
    workItemIsActive(summary) {
      return !!summary && WORK_CENTER_ACTIVITY_STATUSES.includes(summary.status)
        && !['done', 'cancelled'].includes(summary.lifecycle);
    },
    applyWorkItemActivitySummary(items, summary) {
      const merged = applyWorkItemSummary(items, summary);
      const accepted = merged.find(item => item?.id === summary?.id) || null;
      if (!accepted || this.workItemIsActive(accepted)) return merged;
      return merged.filter(item => item.id !== accepted.id);
    },
    syncWorkCenterActivity(agentId, snapshot) {
      if (!snapshot?.id || this.workItemDeleted(agentId, snapshot.id)) return;
      const cached = this._workCenterActivityEventsByAgent[agentId]?.[snapshot.id]?.summary;
      const current = this.workCenterActivityByAgent[agentId] || [];
      const summary = applyWorkItemSummary(applyWorkItemSummary(current, cached), snapshot)
        .find(item => item.id === snapshot.id);
      const generation = Number(this._workCenterActivityEventGenerationByAgent[agentId] || 0) + 1;
      this._workCenterActivityEventGenerationByAgent = {
        ...this._workCenterActivityEventGenerationByAgent, [agentId]: generation,
      };
      // Keep a versioned terminal snapshot even after removing the visible row.
      // A late list/event must not resurrect a completed Item.
      this._workCenterActivityEventsByAgent = {
        ...this._workCenterActivityEventsByAgent,
        [agentId]: { ...(this._workCenterActivityEventsByAgent[agentId] || {}),
          [snapshot.id]: { generation, summary } },
      };
      this.workCenterActivityByAgent = {
        ...this.workCenterActivityByAgent,
        [agentId]: this.applyWorkItemActivitySummary(current, summary),
      };
    },
    async loadWorkCenterActivity(agentId = null) {
      const target = agentId || this.workCenterAgentId || this.currentAgent;
      if (!target) return [];
      const generation = Number(this._workCenterActivityGenerationByAgent[target] || 0) + 1;
      const readFence = workCenterReadFence(this);
      const eventGeneration = Number(this._workCenterActivityEventGenerationByAgent[target] || 0);
      this._workCenterActivityGenerationByAgent = {
        ...this._workCenterActivityGenerationByAgent, [target]: generation,
      };
      this.workCenterActivityLoadingByAgent = {
        ...this.workCenterActivityLoadingByAgent, [target]: true,
      };
      this.workCenterActivityErrorByAgent = {
        ...this.workCenterActivityErrorByAgent, [target]: null,
      };
      try {
        const pages = await Promise.all(WORK_CENTER_ACTIVITY_STATUSES.map(async status => {
          const items = [];
          const cursors = new Set();
          let cursor = null;
          for (let page = 0; page < WORK_CENTER_ACTIVITY_MAX_PAGES_PER_STATUS; page += 1) {
            const payload = { status, limit: WORK_CENTER_ACTIVITY_PAGE_LIMIT };
            if (cursor) payload.cursor = cursor;
            const data = await this.workCenterRequest('list', payload, target);
            if (!isWorkCenterReadCurrent(this, readFence)) return [];
            if (Array.isArray(data?.items)) items.push(...data.items);
            const nextCursor = typeof data?.nextCursor === 'string' && data.nextCursor
              ? data.nextCursor : null;
            if (!nextCursor || cursors.has(nextCursor)) break;
            cursors.add(nextCursor);
            cursor = nextCursor;
          }
          return items;
        }));
        const requestStillCurrent = this._workCenterActivityGenerationByAgent[target] === generation
          && isWorkCenterReadCurrent(this, readFence);
        if (!requestStillCurrent) return pages.flat();
        const currentById = new Map((this.workCenterActivityByAgent[target] || [])
          .map(item => [item.id, item]));
        const events = this._workCenterActivityEventsByAgent[target] || {};
        let merged = [];
        for (const item of pages.flat()) {
          if (!item?.id || this.workItemDeleted(target, item.id)) continue;
          const cached = events[item.id]?.summary;
          let previous = currentById.get(item.id);
          if (cached) previous = applyWorkItemSummary(previous ? [previous] : [], cached)[0];
          const accepted = applyWorkItemSummary(previous ? [previous] : [], item)[0] || item;
          merged = this.applyWorkItemActivitySummary(merged, accepted);
        }
        for (const entry of Object.values(this._workCenterActivityEventsByAgent[target] || {})) {
          if (Number(entry?.generation) <= eventGeneration) continue;
          merged = this.applyWorkItemActivitySummary(merged, entry.summary);
        }
        this.workCenterActivityByAgent = { ...this.workCenterActivityByAgent, [target]: merged };
        return merged;
      } catch (err) {
        if (this._workCenterActivityGenerationByAgent[target] === generation
            && isWorkCenterReadCurrent(this, readFence)) {
          this.workCenterActivityErrorByAgent = {
            ...this.workCenterActivityErrorByAgent, [target]: err?.message || String(err),
          };
        }
        throw err;
      } finally {
        if (this._workCenterActivityGenerationByAgent[target] === generation
            && isWorkCenterReadCurrent(this, readFence)) {
          this.workCenterActivityLoadingByAgent = {
            ...this.workCenterActivityLoadingByAgent, [target]: false,
          };
        }
      }
    },
    async listWorkItems(agentId = null, filters = {}) {
      const target = agentId || this.workCenterAgentId || this.currentAgent;
      if (!target) return [];
      const normalizedFilters = {
        lane: ['needs_attention', 'active', 'closed'].includes(filters.lane) ? filters.lane : null,
        keyword: String(filters.keyword || filters.search || '').trim(),
        vpId: String(filters.vpId || '').trim(),
        workItemType: String(filters.workItemType || '').trim(),
        createdFrom: Number(filters.createdFrom) || null,
        createdTo: Number(filters.createdTo) || null,
        updatedFrom: Number(filters.updatedFrom) || null,
        updatedTo: Number(filters.updatedTo) || null,
        limit: Math.min(Math.max(Number(filters.limit) || 100, 1), 200),
      };
      const readFence = workCenterReadFence(this);
      const queryKey = JSON.stringify(normalizedFilters);
      const generation = Number(this._workCenterListGenerationByAgent[target] || 0) + 1;
      const eventGeneration = Number(this._workCenterListEventGenerationByAgent[target] || 0);
      this._workCenterListGenerationByAgent = { ...this._workCenterListGenerationByAgent, [target]: generation };
      this._workCenterListQueryByAgent = { ...this._workCenterListQueryByAgent, [target]: queryKey };
      this._workCenterListFiltersByAgent = { ...this._workCenterListFiltersByAgent, [target]: normalizedFilters };
      this.workCenterLoadingByAgent = { ...this.workCenterLoadingByAgent, [target]: true };
      this.workCenterErrorByAgent = { ...this.workCenterErrorByAgent, [target]: null };
      try {
        const data = await this.workCenterRequest('list', normalizedFilters, target);
        const items = (Array.isArray(data?.items) ? data.items : [])
          .filter(item => !this.workItemDeleted(target, item?.id));
        const requestStillCurrent = isWorkCenterReadCurrent(this, readFence)
          && this._workCenterListGenerationByAgent[target] === generation
          && this._workCenterListQueryByAgent[target] === queryKey
          && this.workCenterAgentId === target;
        if (requestStillCurrent) {
          const events = this._workCenterListEventsByAgent[target] || {};
          const currentById = new Map((this.workCenterItemsByAgent[target] || []).map(item => [item.id, item]));
          // A list response can carry an older resource projection even when it
          // was requested after the last event. Fence matching rows, not only
          // events that arrived while this request was pending.
          let mergedItems = items.flatMap(item => {
            const cached = events[item.id]?.summary;
            const previous = applyWorkItemSummary(cached ? [cached] : [], currentById.get(item.id));
            const accepted = applyWorkItemSummary(previous, item)[0];
            this.syncWorkCenterActivity(target, accepted);
            return this.workItemMatchesBoardQuery(accepted, normalizedFilters) ? [accepted] : [];
          });
          for (const entry of Object.values(events)) {
            if (Number(entry?.generation) <= eventGeneration || entry?.queryKey !== queryKey) continue;
            mergedItems = this.applyWorkItemBoardSummary(
              mergedItems, entry.summary, normalizedFilters,
            );
          }
          this.workCenterItemsByAgent = { ...this.workCenterItemsByAgent, [target]: mergedItems };
          this.workCenterListPageByAgent = {
            ...this.workCenterListPageByAgent,
            [target]: { nextCursor: data?.nextCursor || null, queryKey },
          };
          this.workCenterWatcherByAgent = { ...this.workCenterWatcherByAgent, [target]: data?.watcher || null };
          this.workCenterLoadedByAgent = { ...this.workCenterLoadedByAgent, [target]: true };
        }
        return items;
      } catch (err) {
        if (isWorkCenterReadCurrent(this, readFence)
            && this._workCenterListGenerationByAgent[target] === generation
            && this._workCenterListQueryByAgent[target] === queryKey) {
          this.workCenterErrorByAgent = { ...this.workCenterErrorByAgent, [target]: err?.message || String(err) };
        }
        throw err;
      } finally {
        if (isWorkCenterReadCurrent(this, readFence)
            && this._workCenterListGenerationByAgent[target] === generation
            && this._workCenterListQueryByAgent[target] === queryKey) {
          this.workCenterLoadingByAgent = { ...this.workCenterLoadingByAgent, [target]: false };
        }
      }
    },
    async loadMoreWorkItems(agentId = null) {
      const target = agentId || this.workCenterAgentId || this.currentAgent;
      const page = this.workCenterListPageByAgent[target];
      const filters = this._workCenterListFiltersByAgent[target];
      if (!target || !page?.nextCursor || !filters) return [];
      const readFence = workCenterReadFence(this);
      const queryKey = page.queryKey;
      const generation = this._workCenterListGenerationByAgent[target];
      const eventGeneration = Number(this._workCenterListEventGenerationByAgent[target] || 0);
      const cursor = page.nextCursor;
      const requestKey = `${generation}:${queryKey}:${cursor}`;
      if (this._workCenterListMoreRequestsByAgent[target]?.key === requestKey) {
        return this._workCenterListMoreRequestsByAgent[target].request;
      }
      this.workCenterListMoreLoadingByAgent = {
        ...this.workCenterListMoreLoadingByAgent, [target]: true,
      };
      const request = (async () => {
        try {
          const data = await this.workCenterRequest('list', { ...filters, cursor }, target);
          const currentPage = this.workCenterListPageByAgent[target];
          if (!isWorkCenterReadCurrent(this, readFence)
              || this._workCenterListGenerationByAgent[target] !== generation
              || this._workCenterListQueryByAgent[target] !== queryKey
              || currentPage?.queryKey !== queryKey
              || currentPage?.nextCursor !== cursor
              || this.workCenterAgentId !== target) return [];
          let merged = [...(this.workCenterItemsByAgent[target] || [])];
          const events = this._workCenterListEventsByAgent[target] || {};
          for (const item of Array.isArray(data?.items) ? data.items : []) {
            if (this.workItemDeleted(target, item?.id)) continue;
            const index = merged.findIndex(current => current.id === item.id);
            const cached = events[item.id]?.summary;
            const previous = applyWorkItemSummary(cached ? [cached] : [], index < 0 ? null : merged[index]);
            const accepted = applyWorkItemSummary(previous, item)[0];
            this.syncWorkCenterActivity(target, accepted);
            if (index >= 0) merged.splice(index, 1);
            if (this.workItemMatchesBoardQuery(accepted, filters)) merged.splice(index < 0 ? merged.length : index, 0, accepted);
          }
          for (const entry of Object.values(events)) {
            if (Number(entry?.generation) <= eventGeneration || entry?.queryKey !== queryKey) continue;
            merged = this.applyWorkItemBoardSummary(merged, entry.summary, filters);
          }
          this.workCenterItemsByAgent = { ...this.workCenterItemsByAgent, [target]: merged };
          this.workCenterListPageByAgent = {
            ...this.workCenterListPageByAgent,
            [target]: { nextCursor: data?.nextCursor || null, queryKey },
          };
          return data?.items || [];
        } finally {
          if (isWorkCenterReadCurrent(this, readFence)
              && this._workCenterListMoreRequestsByAgent[target]?.key === requestKey) {
            const pending = { ...this._workCenterListMoreRequestsByAgent };
            delete pending[target];
            this._workCenterListMoreRequestsByAgent = pending;
            this.workCenterListMoreLoadingByAgent = {
              ...this.workCenterListMoreLoadingByAgent, [target]: false,
            };
          }
        }
      })();
      this._workCenterListMoreRequestsByAgent = {
        ...this._workCenterListMoreRequestsByAgent,
        [target]: { key: requestKey, request },
      };
      return request;
    },
    workItemDeleted(agentId, id) {
      return !!this._workCenterDeletedIdsByAgent[agentId]?.[id];
    },
    removeWorkItemState(agentId, id) {
      this._workCenterDeletedIdsByAgent = {
        ...this._workCenterDeletedIdsByAgent,
        [agentId]: { ...(this._workCenterDeletedIdsByAgent[agentId] || {}), [id]: true },
      };
      this.beginWorkCenterDetailWrite(agentId);
      this.workCenterItemsByAgent = {
        ...this.workCenterItemsByAgent,
        [agentId]: (this.workCenterItemsByAgent[agentId] || []).filter(item => item.id !== id),
      };
      this.workCenterActivityByAgent = {
        ...this.workCenterActivityByAgent,
        [agentId]: (this.workCenterActivityByAgent[agentId] || []).filter(item => item.id !== id),
      };
      if (this.workCenterDetailByAgent[agentId]?.id === id) {
        this.workCenterDetailByAgent = { ...this.workCenterDetailByAgent, [agentId]: null };
      }
      const prefix = `${agentId}:${id}:`;
      for (const field of [
        'workCenterActionMessages', 'workCenterActionMessagesLoading', 'workCenterActionMessagesError',
        'workCenterActionRequests', 'workCenterActionRequestsLoading', 'workCenterActionRequestsError',
        'workCenterActionRequestDetails', 'workCenterActionRequestDetailsLoading', 'workCenterActionRequestDetailsError',
        '_workCenterActionMessageRequests', '_workCenterActionMessageGenerationByKey',
        '_workCenterActionRequestsGeneration', '_workCenterActionRequestDetailsGeneration',
      ]) {
        const next = {};
        for (const [key, value] of Object.entries(this[field] || {})) {
          if (!key.startsWith(prefix)) next[key] = value;
        }
        this[field] = next;
      }
    },
    beginWorkCenterDetailWrite(agentId) {
      const generation = Number(this._workCenterDetailRequestGenerationByAgent[agentId] || 0) + 1;
      this._workCenterDetailRequestGenerationByAgent = {
        ...this._workCenterDetailRequestGenerationByAgent,
        [agentId]: generation,
      };
      this._workCenterDetailRequestFenceByAgent = {
        ...this._workCenterDetailRequestFenceByAgent,
        [agentId]: workCenterReadFence(this),
      };
      return generation;
    },
    commitWorkCenterDetail(agentId, detail, generation) {
      if (detail?.id && this.workItemDeleted(agentId, detail.id)) return false;
      if (generation != null
          && (Number(this._workCenterDetailRequestGenerationByAgent[agentId] || 0) !== generation
            || !isWorkCenterReadCurrent(this, this._workCenterDetailRequestFenceByAgent?.[agentId]))) return false;
      const current = this.workCenterDetailByAgent[agentId];
      const accepted = mergeWorkItemDetail(current, detail);
      if (current && accepted === current) return false;
      this.workCenterDetailByAgent = { ...this.workCenterDetailByAgent, [agentId]: accepted };
      this.syncWorkCenterActivity(agentId, workCenterActivitySnapshot(accepted));
      return true;
    },
    async getWorkItem(id, agentId = null) {
      const target = agentId || this.workCenterAgentId || this.currentAgent;
      const generation = this.beginWorkCenterDetailWrite(target);
      const detail = await this.workCenterRequest('get', { id }, target);
      this.commitWorkCenterDetail(target, detail, generation);
      return this.workCenterDetailByAgent[target] || detail;
    },
    invalidateWorkItemActionMessages(agentId, id, actionId, actionGeneration) {
      if (!agentId || !id || !actionId) return null;
      const expectedGeneration = normalizeWorkCenterActionGeneration(actionGeneration);
      const key = workCenterActionMessageKey(agentId, id, actionId, expectedGeneration);
      this._workCenterActionMessageGenerationByKey = {
        ...this._workCenterActionMessageGenerationByKey,
        [key]: Number(this._workCenterActionMessageGenerationByKey[key] || 0) + 1,
      };
      for (const field of [
        'workCenterActionMessages',
        'workCenterActionMessagesLoading',
        'workCenterActionMessagesError',
      ]) {
        const next = { ...this[field] };
        delete next[key];
        this[field] = next;
      }
      const pending = { ...this._workCenterActionMessageRequests };
      for (const requestKey of Object.keys(pending)) {
        if (requestKey.startsWith(`${key}:`)) delete pending[requestKey];
      }
      this._workCenterActionMessageRequests = pending;
      return key;
    },
    async loadWorkItemActionMessages(id, actionId, actionGeneration, cursor, agentId = null) {
      const target = agentId || this.workCenterAgentId || this.currentAgent;
      const expectedGeneration = normalizeWorkCenterActionGeneration(actionGeneration);
      const key = workCenterActionMessageKey(target, id, actionId, expectedGeneration);
      const cacheGeneration = Number(this._workCenterActionMessageGenerationByKey[key] || 0);
      const requestKey = `${key}:${cursor == null ? 'latest' : String(cursor)}`;
      if (this._workCenterActionMessageRequests[requestKey]) return this._workCenterActionMessageRequests[requestKey];
      this.workCenterActionMessagesLoading = { ...this.workCenterActionMessagesLoading, [key]: true };
      this.workCenterActionMessagesError = { ...this.workCenterActionMessagesError, [key]: null };
      const request = (async () => {
        try {
          const data = await this.workCenterRequest('get_action_messages', {
            id, actionId, generation: expectedGeneration, cursor, limit: 20,
          }, target);
          if (this.workItemDeleted(target, id)
              || normalizeWorkCenterActionGeneration(data?.generation) !== expectedGeneration
              || Number(this._workCenterActionMessageGenerationByKey[key] || 0) !== cacheGeneration) return data;
          const current = this.workCenterActionMessages[key]?.messages || [];
          const messages = mergeActionMessages(current, data?.messages || []);
          const existingPage = this.workCenterActionMessages[key];
          const currentCursor = existingPage?.nextCursor;
          const requestedCursor = cursor == null ? null : Number(cursor);
          const activeCursor = currentCursor == null ? null : Number(currentCursor);
          const shouldAdvanceCursor = !existingPage
            || requestedCursor == null
            || (activeCursor != null && requestedCursor === activeCursor);
          this.workCenterActionMessages = {
            ...this.workCenterActionMessages,
            [key]: {
              generation: expectedGeneration,
              messages,
              nextCursor: shouldAdvanceCursor ? (data?.nextCursor ?? null) : currentCursor,
              total: Math.max(Number(data?.total) || 0, Number(existingPage?.total) || 0, messages.length),
            },
          };
          return data;
        } catch (error) {
          if (Number(this._workCenterActionMessageGenerationByKey[key] || 0) === cacheGeneration) {
            this.workCenterActionMessagesError = {
              ...this.workCenterActionMessagesError,
              [key]: error?.message || String(error),
            };
          }
          throw error;
        } finally {
          if (this._workCenterActionMessageRequests[requestKey] === request) {
            const pending = { ...this._workCenterActionMessageRequests };
            delete pending[requestKey];
            this._workCenterActionMessageRequests = pending;
            const stillLoading = Object.keys(pending).some(candidate => candidate.startsWith(`${key}:`));
            this.workCenterActionMessagesLoading = { ...this.workCenterActionMessagesLoading, [key]: stillLoading };
          }
        }
      })();
      this._workCenterActionMessageRequests = {
        ...this._workCenterActionMessageRequests,
        [requestKey]: request,
      };
      return request;
    },
    async loadWorkItemActionRequests(id, actionId, actionGeneration, agentId = null) {
      const target = agentId || this.workCenterAgentId || this.currentAgent;
      const expectedGeneration = normalizeWorkCenterActionGeneration(actionGeneration);
      const key = workCenterActionRequestScopeKey(target, id, actionId, expectedGeneration);
      const requestGeneration = Number(this._workCenterActionRequestsGeneration[key] || 0) + 1;
      this._workCenterActionRequestsGeneration = {
        ...this._workCenterActionRequestsGeneration,
        [key]: requestGeneration,
      };
      this.workCenterActionRequestsLoading = { ...this.workCenterActionRequestsLoading, [key]: true };
      this.workCenterActionRequestsError = { ...this.workCenterActionRequestsError, [key]: null };
      try {
        const data = await this.workCenterRequest('get_action_requests', {
          id, actionId, generation: expectedGeneration,
        }, target);
        const accepted = !this.workItemDeleted(target, id)
          && normalizeWorkCenterActionGeneration(data?.generation) === expectedGeneration
          && this._workCenterActionRequestsGeneration[key] === requestGeneration;
        if (accepted) {
          this.workCenterActionRequests = { ...this.workCenterActionRequests, [key]: data?.requests || [] };
        }
        return accepted ? (data?.requests || []) : (this.workCenterActionRequests[key] || []);
      } catch (error) {
        if (this._workCenterActionRequestsGeneration[key] === requestGeneration) {
          this.workCenterActionRequestsError = {
            ...this.workCenterActionRequestsError,
            [key]: error?.message || String(error),
          };
        }
        throw error;
      } finally {
        if (this._workCenterActionRequestsGeneration[key] === requestGeneration) {
          this.workCenterActionRequestsLoading = { ...this.workCenterActionRequestsLoading, [key]: false };
        }
      }
    },
    async loadWorkItemActionRequest(id, actionId, actionGeneration, runId, requestId, agentId = null) {
      const target = agentId || this.workCenterAgentId || this.currentAgent;
      const expectedGeneration = normalizeWorkCenterActionGeneration(actionGeneration);
      const scopeKey = workCenterActionRequestScopeKey(target, id, actionId, expectedGeneration);
      const key = `${scopeKey}:${runId}:${requestId}`;
      const requestGeneration = Number(this._workCenterActionRequestDetailsGeneration[key] || 0) + 1;
      this._workCenterActionRequestDetailsGeneration = {
        ...this._workCenterActionRequestDetailsGeneration,
        [key]: requestGeneration,
      };
      this.workCenterActionRequestDetailsLoading = {
        ...this.workCenterActionRequestDetailsLoading,
        [key]: true,
      };
      this.workCenterActionRequestDetailsError = {
        ...this.workCenterActionRequestDetailsError,
        [key]: null,
      };
      try {
        const data = await this.workCenterRequest('get_action_request', {
          id, actionId, generation: expectedGeneration, runId, requestId,
        }, target);
        const accepted = !this.workItemDeleted(target, id)
          && normalizeWorkCenterActionGeneration(data?.generation) === expectedGeneration
          && this._workCenterActionRequestDetailsGeneration[key] === requestGeneration;
        if (accepted) {
          this.workCenterActionRequestDetails = {
            ...this.workCenterActionRequestDetails,
            [key]: data?.request || null,
          };
        }
        return accepted ? (data?.request || null) : (this.workCenterActionRequestDetails[key] || null);
      } catch (error) {
        if (this._workCenterActionRequestDetailsGeneration[key] === requestGeneration) {
          this.workCenterActionRequestDetailsError = {
            ...this.workCenterActionRequestDetailsError,
            [key]: error?.message || String(error),
          };
        }
        throw error;
      } finally {
        if (this._workCenterActionRequestDetailsGeneration[key] === requestGeneration) {
          this.workCenterActionRequestDetailsLoading = {
            ...this.workCenterActionRequestDetailsLoading,
            [key]: false,
          };
        }
      }
    },
    async loadWorkCenterSettings(agentId = null) {
      const target = agentId || this.workCenterAgentId || this.currentAgent;
      if (!target) throw new Error('No Agent selected');
      const generation = Number(this._workCenterSettingsGenerationByAgent[target] || 0) + 1;
      this._workCenterSettingsGenerationByAgent = {
        ...this._workCenterSettingsGenerationByAgent,
        [target]: generation,
      };
      this.workCenterSettingsLoadingByAgent = { ...this.workCenterSettingsLoadingByAgent, [target]: true };
      this.workCenterSettingsErrorByAgent = { ...this.workCenterSettingsErrorByAgent, [target]: null };
      try {
        const data = await this.workCenterRequest('get_settings', {}, target);
        if (this._workCenterSettingsGenerationByAgent[target] === generation) {
          this.workCenterSettingsByAgent = { ...this.workCenterSettingsByAgent, [target]: data?.settings || null };
          this.workCenterRuntimeByAgent = { ...this.workCenterRuntimeByAgent, [target]: data?.runtime || null };
        }
        return data;
      } catch (err) {
        if (this._workCenterSettingsGenerationByAgent[target] === generation) {
          this.workCenterSettingsErrorByAgent = {
            ...this.workCenterSettingsErrorByAgent,
            [target]: err?.message || String(err),
          };
        }
        throw err;
      } finally {
        if (this._workCenterSettingsGenerationByAgent[target] === generation) {
          this.workCenterSettingsLoadingByAgent = { ...this.workCenterSettingsLoadingByAgent, [target]: false };
        }
      }
    },
    async refreshWorkCenterRuntime(agentId = null) {
      const target = agentId || this.workCenterAgentId || this.currentAgent;
      if (!target) throw new Error('No Agent selected');
      const generation = Number(this._workCenterSettingsGenerationByAgent[target] || 0) + 1;
      this._workCenterSettingsGenerationByAgent = {
        ...this._workCenterSettingsGenerationByAgent,
        [target]: generation,
      };
      this.workCenterSettingsLoadingByAgent = { ...this.workCenterSettingsLoadingByAgent, [target]: true };
      this.workCenterSettingsErrorByAgent = { ...this.workCenterSettingsErrorByAgent, [target]: null };
      try {
        const data = await this.workCenterRequest('refresh_runtime', {}, target);
        if (this._workCenterSettingsGenerationByAgent[target] === generation) {
          this.workCenterSettingsByAgent = { ...this.workCenterSettingsByAgent, [target]: data?.settings || null };
          this.workCenterRuntimeByAgent = { ...this.workCenterRuntimeByAgent, [target]: data?.runtime || null };
        }
        return data;
      } catch (err) {
        if (this._workCenterSettingsGenerationByAgent[target] === generation) {
          this.workCenterSettingsErrorByAgent = {
            ...this.workCenterSettingsErrorByAgent,
            [target]: err?.message || String(err),
          };
        }
        throw err;
      } finally {
        if (this._workCenterSettingsGenerationByAgent[target] === generation) {
          this.workCenterSettingsLoadingByAgent = { ...this.workCenterSettingsLoadingByAgent, [target]: false };
        }
      }
    },
    async saveWorkCenterSettings(settings, agentId = null) {
      const target = agentId || this.workCenterAgentId || this.currentAgent;
      if (!target) throw new Error('No Agent selected');
      const generation = Number(this._workCenterSettingsGenerationByAgent[target] || 0) + 1;
      this._workCenterSettingsGenerationByAgent = {
        ...this._workCenterSettingsGenerationByAgent,
        [target]: generation,
      };
      const data = await this.workCenterRequest('update_settings', { settings }, target);
      if (this._workCenterSettingsGenerationByAgent[target] === generation) {
        this.workCenterSettingsByAgent = { ...this.workCenterSettingsByAgent, [target]: data?.settings || null };
        this.workCenterRuntimeByAgent = { ...this.workCenterRuntimeByAgent, [target]: data?.runtime || null };
        this.workCenterSettingsErrorByAgent = { ...this.workCenterSettingsErrorByAgent, [target]: null };
      }
      return data;
    },
    previewWorkCenterPlan(payload = {}, agentId = null) {
      const target = agentId || this.workCenterAgentId || this.currentAgent;
      return this.workCenterRequest('preview', payload, target);
    },
    async loadWorkCenterDeliveryInstructions(agentId = null) {
      const target = agentId || this.workCenterAgentId || this.currentAgent;
      if (!target) return [];
      const generation = Number(this._workCenterDeliveryInstructionsGenerationByAgent[target] || 0) + 1;
      this._workCenterDeliveryInstructionsGenerationByAgent = {
        ...this._workCenterDeliveryInstructionsGenerationByAgent,
        [target]: generation,
      };
      const data = await this.workCenterRequest('list_delivery_instructions', { limit: 12 }, target);
      if (this._workCenterDeliveryInstructionsGenerationByAgent[target] === generation) {
        this.workCenterDeliveryInstructionsByAgent = {
          ...this.workCenterDeliveryInstructionsByAgent,
          [target]: Array.isArray(data?.values) ? data.values : [],
        };
      }
      return this.workCenterDeliveryInstructionsByAgent[target] || [];
    },
    async createWorkItem(payload, agentId = null) {
      const target = agentId || this.workCenterAgentId || this.currentAgent;
      const generation = this.beginWorkCenterDetailWrite(target);
      const detail = await this.workCenterRequest('create', payload, target);
      await this.listWorkItems(target, this._workCenterListFiltersByAgent[target] || {});
      this.commitWorkCenterDetail(target, detail, generation);
      return detail;
    },
    async updateWorkItem(id, patch, agentId = null) {
      const target = agentId || this.workCenterAgentId || this.currentAgent;
      const generation = this.beginWorkCenterDetailWrite(target);
      const detail = await this.workCenterRequest('update', { id, patch }, target);
      await this.listWorkItems(target, this._workCenterListFiltersByAgent[target] || {});
      this.commitWorkCenterDetail(target, detail, generation);
      return detail;
    },
    async updateWorkItemSchedule(id, schedule, agentId = null) {
      const target = agentId || this.workCenterAgentId || this.currentAgent;
      const generation = this.beginWorkCenterDetailWrite(target);
      const detail = await this.workCenterRequest('update_schedule', { id, schedule }, target);
      await this.listWorkItems(target, this._workCenterListFiltersByAgent[target] || {});
      this.commitWorkCenterDetail(target, detail, generation);
      return detail;
    },
    async startWorkItem(id, agentId = null) {
      const target = agentId || this.workCenterAgentId || this.currentAgent;
      const generation = this.beginWorkCenterDetailWrite(target);
      const detail = await this.workCenterRequest('start', { id }, target);
      await this.listWorkItems(target, this._workCenterListFiltersByAgent[target] || {});
      this.commitWorkCenterDetail(target, detail, generation);
      return detail;
    },
    async cancelWorkItem(id, agentId = null) {
      const target = agentId || this.workCenterAgentId || this.currentAgent;
      const generation = this.beginWorkCenterDetailWrite(target);
      const detail = await this.workCenterRequest('cancel', { id }, target);
      await this.listWorkItems(target, this._workCenterListFiltersByAgent[target] || {});
      this.commitWorkCenterDetail(target, detail, generation);
      return detail;
    },
    async resumeWorkItem(id, revision, agentId = null, executionControlRevision = undefined) {
      const target = agentId || this.workCenterAgentId || this.currentAgent;
      const generation = this.beginWorkCenterDetailWrite(target);
      const payload = { id, revision };
      if (executionControlRevision != null) payload.executionControlRevision = executionControlRevision;
      const detail = await this.workCenterRequest('resume', payload, target);
      await this.listWorkItems(target, this._workCenterListFiltersByAgent[target] || {});
      this.commitWorkCenterDetail(target, detail, generation);
      return detail;
    },
    async extendWorkItemBudget(id, executionControlRevision, additions, agentId = null) {
      const target = agentId || this.workCenterAgentId || this.currentAgent;
      const generation = this.beginWorkCenterDetailWrite(target);
      const detail = await this.workCenterRequest('extend_budget', { id, executionControlRevision, additions }, target);
      await this.listWorkItems(target, this._workCenterListFiltersByAgent[target] || {});
      this.commitWorkCenterDetail(target, detail, generation);
      return detail;
    },
    async deleteWorkItem(id, revision, agentId = null) {
      const target = agentId || this.workCenterAgentId || this.currentAgent;
      const result = await this.workCenterRequest('delete', { id, revision }, target);
      this.removeWorkItemState(target, id);
      return result;
    },
    async postWorkItemMessage(id, text, targetRef, revision, attachments = [], agentId = null, fence = {}, quote = null) {
      if (!this.hydrateWorkCenterBrowserState()) {
        throw new Error('Work Center browser owner is unavailable; sign in again and retry');
      }
      const target = agentId || this.workCenterAgentId || this.currentAgent;
      const envelope = this.prepareWorkCenterMessageEnvelope({
        agentId: target,
        workItemId: id,
        target: targetRef,
        text,
        quote,
        attachments,
        revision,
        planRevision: fence.planRevision,
        ledgerRevision: fence.ledgerRevision,
        coordinatorRevision: fence.coordinatorRevision,
      });
      if (!envelope) throw new Error('Work Center browser owner changed; reopen Work Center and try again');
      const clientMessageId = envelope.clientMessageId;
      const current = this.workCenterDetailByAgent[target]?.id === id
        ? this.workCenterDetailByAgent[target] : null;
      const detail = await this.workCenterRequest('post_work_item_message', {
        id: envelope.workItemId,
        clientMessageId,
        text: envelope.text,
        target: envelope.target,
        revision: envelope.revision,
        planRevision: envelope.planRevision || Number(current?.planRevision) || 0,
        ledgerRevision: envelope.ledgerRevision || Number(current?.ledgerRevision) || 0,
        coordinatorRevision: Number.isInteger(Number(envelope.coordinatorRevision))
          ? Number(envelope.coordinatorRevision) : Number(current?.coordinatorRevision) || 0,
        ...(envelope.quote ? { quote: envelope.quote } : {}),
        attachments: envelope.attachments,
      }, target);
      if (envelope.target.kind === 'coordinator') {
        if (!detail?.accepted) throw new Error('Work Center Coordinator did not accept the message');
        this.confirmWorkCenterMessageEnvelope(target, id, clientMessageId);
        return detail;
      }
      await this.listWorkItems(target, this._workCenterListFiltersByAgent[target] || {});
      this.confirmWorkCenterMessageEnvelope(target, id, clientMessageId);
      return detail;
    },
    async sendWorkItemMessage(id, text, revision, attachments = [], agentId = null, fence = {}, quote = null) {
      const target = agentId || this.workCenterAgentId || this.currentAgent;
      const current = this.workCenterDetailByAgent[target]?.id === id
        ? this.workCenterDetailByAgent[target] : null;
      const accepted = await this.workCenterRequest('work_item_message', {
        id,
        text,
        revision,
        planRevision: Number.isInteger(Number(fence.planRevision))
          ? Number(fence.planRevision) : Number(current?.planRevision) || 0,
        ledgerRevision: Number.isInteger(Number(fence.ledgerRevision))
          ? Number(fence.ledgerRevision) : Number(current?.ledgerRevision) || 0,
        coordinatorRevision: Number.isInteger(Number(fence.coordinatorRevision))
          ? Number(fence.coordinatorRevision) : Number(current?.coordinatorRevision) || 0,
        ...(normalizeSessionMessageQuote(quote) ? { quote: normalizeSessionMessageQuote(quote) } : {}),
        attachments: Array.isArray(attachments) ? attachments : [],
      }, target);
      if (!accepted?.accepted) throw new Error('Work Center Coordinator did not accept the message');
      return accepted;
    },
    async retryWorkItemAction(id, actionId, revision, actionGeneration, agentId = null) {
      const target = agentId || this.workCenterAgentId || this.currentAgent;
      const generation = this.beginWorkCenterDetailWrite(target);
      const detail = await this.workCenterRequest('retry_action', {
        id, actionId, revision, generation: actionGeneration,
      }, target);
      await this.listWorkItems(target, this._workCenterListFiltersByAgent[target] || {});
      this.commitWorkCenterDetail(target, detail, generation);
      return detail;
    },
    async sendWorkItemActionInput(id, text, actionId, revision, actionGeneration, attachments = [], agentId = null, quote = null) {
      const target = agentId || this.workCenterAgentId || this.currentAgent;
      const generation = Number(this._workCenterActionInputGenerationByAgent[target] || 0) + 1;
      this._workCenterActionInputGenerationByAgent = {
        ...this._workCenterActionInputGenerationByAgent,
        [target]: generation,
      };
      const safeQuote = normalizeSessionMessageQuote(quote);
      const detail = await this.workCenterRequest('action_input', {
        id, text, actionId, revision, generation: actionGeneration, attachments,
        ...(safeQuote ? { quote: safeQuote } : {}),
      }, target);
      await this.listWorkItems(target, this._workCenterListFiltersByAgent[target] || {});
      const current = this.workCenterDetailByAgent[target];
      const currentAction = current?.actions?.find(action => action?.id === actionId);
      const requestStillCurrent = current?.id === id
        && Number(current.revision) === Number(revision)
        && currentAction
        && Number(currentAction.generation) === Number(actionGeneration);
      const accepted = mergeWorkItemDetail(current, detail);
      if (this._workCenterActionInputGenerationByAgent[target] === generation
        && requestStillCurrent
        && !isWorkItemDetailResponseStale(accepted, current)) {
        this.workCenterDetailByAgent = { ...this.workCenterDetailByAgent, [target]: accepted };
        return accepted;
      }
      return current?.id === id ? current : detail;
    },
    async guideWorkItemAction(id, guidance, actionId, revision, actionGeneration, attachments = [], agentId = null) {
      const target = agentId || this.workCenterAgentId || this.currentAgent;
      const generation = this.beginWorkCenterDetailWrite(target);
      const detail = await this.workCenterRequest('guide', {
        id, guidance, actionId, revision, generation: actionGeneration, attachments,
      }, target);
      await this.listWorkItems(target, this._workCenterListFiltersByAgent[target] || {});
      this.commitWorkCenterDetail(target, detail, generation);
      return detail;
    },
    previewWorkItemAttachment(id, attachmentId, agentId = null) {
      const target = agentId || this.workCenterAgentId || this.currentAgent;
      return this.workCenterRequest('preview_attachment', { id, attachmentId }, target);
    },
    applyWorkCenterEvent(agentId, event) {
      if (!agentId || !event?.workItem) return;
      const summary = event.workItem;
      if (event.clientMessageId) {
        this.confirmWorkCenterMessageEnvelope(agentId, summary.id, event.clientMessageId);
        const pendingEntry = Object.entries(this.workCenterPending || {}).find(([, pending]) => (
          pending?.agentId === agentId && pending.clientMessageId === event.clientMessageId
        ));
        if (pendingEntry) {
          const [requestId, pending] = pendingEntry;
          clearTimeout(pending.timer);
          delete this.workCenterPending[requestId];
          pending.resolve(event.type === 'coordinator.turn_started'
            ? { accepted: true, turnId: null, receipt: true }
            : event.workItem);
        }
      }
      const current = this.workCenterItemsByAgent[agentId] || [];
      if (event.type === 'work_item.deleted') {
        this.removeWorkItemState(agentId, summary.id);
        return;
      }
      if (this.workItemDeleted(agentId, summary.id)) return;
      const filters = this._workCenterListFiltersByAgent[agentId] || {};
      const cachedSummary = this._workCenterListEventsByAgent[agentId]?.[summary.id]?.summary || null;
      // Only full board snapshots participate here. Activity has an independent
      // lifecycle fence and may contain a body-free, partial detail projection.
      let identityBase = cachedSummary ? [cachedSummary] : [];
      const boardCurrent = current.find(item => item?.id === summary.id) || null;
      if (boardCurrent) identityBase = applyWorkItemSummary(identityBase, boardCurrent);
      const acceptedSummary = applyWorkItemSummary(identityBase, summary)
        .find(item => item?.id === summary.id) || summary;
      const eventGeneration = Number(this._workCenterListEventGenerationByAgent[agentId] || 0) + 1;
      this._workCenterListEventGenerationByAgent = {
        ...this._workCenterListEventGenerationByAgent, [agentId]: eventGeneration,
      };
      this._workCenterListEventsByAgent = {
        ...this._workCenterListEventsByAgent,
        [agentId]: {
          ...(this._workCenterListEventsByAgent[agentId] || {}),
          [summary.id]: {
            generation: eventGeneration,
            queryKey: this._workCenterListQueryByAgent[agentId] || null,
            summary: acceptedSummary,
          },
        },
      };
      this.syncWorkCenterActivity(agentId, acceptedSummary);
      const nextItems = this.applyWorkItemBoardSummary(current, acceptedSummary, filters);
      this.workCenterItemsByAgent = {
        ...this.workCenterItemsByAgent,
        [agentId]: nextItems,
      };
      const selected = this.workCenterDetailByAgent[agentId];
      if (selected?.id === summary.id) {
        const eventSummary = event.type === 'run.finished'
          && event.actionId
          && Array.isArray(summary.actionStats)
          && summary.actionStats.some(action => action?.id === event.actionId)
          ? { ...summary, eventActionId: event.actionId }
          : summary;
        const refreshIdentity = workItemDetailRefreshIdentity(selected, eventSummary);
        const coordinatorRevision = Number(summary.coordinatorRevision);
        const currentCoordinatorRevision = Number(selected.coordinatorRevision) || 0;
        const coordinatorRefresh = Number.isInteger(coordinatorRevision)
          && coordinatorRevision > currentCoordinatorRevision;
        const needsRefresh = workItemDetailNeedsRefresh(selected, eventSummary);
        this.workCenterDetailByAgent = {
          ...this.workCenterDetailByAgent,
          [agentId]: mergeWorkItemSummary(selected, summary),
        };
        if (needsRefresh) {
          this.refreshWorkItemDetailAfterActionChange(
            agentId,
            summary,
            coordinatorRefresh ? null : refreshIdentity,
          );
        }
      }
    },
    async refreshWorkItemDetailAfterActionChange(agentId, summary, refreshIdentity = null) {
      const summaryAction = refreshIdentity
        ? (Array.isArray(summary.actionStats) ? summary.actionStats : [])
            .find(action => action?.id === refreshIdentity.actionId)
        : ((Array.isArray(summary.actionStats) ? summary.actionStats : [])
            .find(action => action?.id === summary.currentActionId) || summary.currentAction);
      const expectedActionId = refreshIdentity?.actionId || summary.currentActionId || null;
      const summaryGeneration = Number(refreshIdentity?.generation ?? summaryAction?.generation);
      const expectedGeneration = Number.isInteger(summaryGeneration) && summaryGeneration > 0
        ? summaryGeneration
        : null;
      const coordinatorRevision = Number(summary.coordinatorRevision);
      const expectedCoordinatorRevision = !refreshIdentity
        && Number.isInteger(coordinatorRevision) && coordinatorRevision >= 0
        ? coordinatorRevision : null;
      const expectedAttempt = Number(refreshIdentity?.attempt);
      const refreshAttempt = Number.isInteger(expectedAttempt) && expectedAttempt >= 0
        ? expectedAttempt
        : null;
      const key = expectedCoordinatorRevision != null
        ? `${summary.id}:coordinator:${expectedCoordinatorRevision}`
        : `${summary.id}:${expectedActionId}${expectedGeneration == null ? '' : `:${expectedGeneration}`}${refreshAttempt == null ? '' : `:${refreshAttempt}`}`;
      if (this._workCenterDetailEventRefreshByAgent[agentId]?.key === key) return;
      const generation = this.beginWorkCenterDetailWrite(agentId);
      const refresh = { key, generation };
      this._workCenterDetailEventRefreshByAgent = {
        ...this._workCenterDetailEventRefreshByAgent,
        [agentId]: refresh,
      };
      if (refreshIdentity) {
        this.invalidateWorkItemActionMessages(
          agentId,
          summary.id,
          refreshIdentity.actionId,
          refreshIdentity.generation,
        );
      }
      const latestMessages = expectedActionId && expectedGeneration != null
        ? this.loadWorkItemActionMessages(
            summary.id,
            expectedActionId,
            expectedGeneration,
            null,
            agentId,
          ).catch(() => null)
        : null;
      try {
        const detail = await this.workCenterRequest('get', { id: summary.id }, agentId);
        const selected = this.workCenterDetailByAgent[agentId];
        const selectedAction = selected?.actions?.find(action => action?.id === expectedActionId);
        const detailAction = detail?.actions?.find(action => action?.id === expectedActionId);
        const selectedGenerationMatches = expectedGeneration == null
          || normalizeWorkCenterActionGeneration(selectedAction?.generation) === expectedGeneration;
        const detailGenerationMatches = expectedGeneration == null
          || normalizeWorkCenterActionGeneration(detailAction?.generation) >= expectedGeneration;
        const coordinatorRevisionMatches = expectedCoordinatorRevision == null
          || Number(detail?.coordinatorRevision) === expectedCoordinatorRevision;
        const actionIdentityMatches = expectedCoordinatorRevision != null
          || (selectedGenerationMatches
            && detailGenerationMatches
            && (summary.currentActionId == null
              ? detail?.currentActionId == null
              : selected?.currentActionId === summary.currentActionId
                && detail?.currentActionId === summary.currentActionId));
        if (selected?.id === summary.id
            && coordinatorRevisionMatches
            && actionIdentityMatches
            && this.commitWorkCenterDetail(agentId, detail, generation)
            && latestMessages) {
          await latestMessages;
        }
      } catch {
        // The next event or explicit selection retries; event handling remains non-fatal.
      } finally {
        if (this._workCenterDetailEventRefreshByAgent[agentId] === refresh) {
          const next = { ...this._workCenterDetailEventRefreshByAgent };
          delete next[agentId];
          this._workCenterDetailEventRefreshByAgent = next;
        }
      }
    },

    // =====================
    // Yeaft 页面
    // =====================
    cacheYeaftAgentStatus(agentId, status, { allowBootstrapCatalog = false } = {}) {
      if (!agentId || !status) return;
      const previous = this.yeaftStatusByAgent[agentId] || {};
      const previousRevision = Number(previous.catalogRevision) || 0;
      const incomingRevision = Number(status.catalogRevision) || 0;
      const previousEpoch = typeof previous.catalogEpoch === 'string' ? previous.catalogEpoch : '';
      const incomingEpoch = typeof status.catalogEpoch === 'string' ? status.catalogEpoch : '';
      const previousCatalogAt = Number(previous.catalogRefreshedAt) || 0;
      const incomingCatalogAt = Number(status.catalogRefreshedAt) || 0;
      const statusHasCatalog = Array.isArray(status.availableModels);
      const statusIsConfigCatalog = status.type === 'yeaft_status'
        && statusHasCatalog
        && (incomingRevision > 0 || incomingCatalogAt > 0);
      const retiredEpochs = Array.isArray(this._yeaftRetiredCatalogEpochsByAgent?.[agentId])
        ? this._yeaftRetiredCatalogEpochsByAgent[agentId]
        : [];
      const incomingEpochRetired = !!incomingEpoch && retiredEpochs.includes(incomingEpoch);
      const sameEpoch = !!incomingEpoch && incomingEpoch === previousEpoch;
      const sameVersion = incomingRevision > 0
        ? sameEpoch && incomingRevision === previousRevision
        : incomingCatalogAt > 0 && incomingCatalogAt === previousCatalogAt;
      const newerVersion = incomingRevision > 0
        ? (!!incomingEpoch && (incomingEpoch !== previousEpoch || incomingRevision > previousRevision))
        : previousRevision === 0 && incomingCatalogAt > previousCatalogAt;
      const sameDigest = incomingRevision > 0
        ? !!status.catalogDigest && !!previous.catalogDigest && status.catalogDigest === previous.catalogDigest
        : status.catalogDigest === previous.catalogDigest;
      const acceptConfigCatalog = statusIsConfigCatalog
        && !incomingEpochRetired
        && (newerVersion || (sameVersion && sameDigest));
      const acceptBootstrapCatalog = allowBootstrapCatalog
        && previousRevision === 0
        && previousCatalogAt === 0
        && !statusIsConfigCatalog
        && statusHasCatalog;
      const acceptedCatalog = acceptConfigCatalog || acceptBootstrapCatalog;
      const nextStatus = { ...status };
      if (!acceptedCatalog) {
        for (const field of YEAFT_CATALOG_STATUS_FIELDS) delete nextStatus[field];
      }
      const next = { ...previous, ...nextStatus };
      if (acceptedCatalog) {
        if (acceptConfigCatalog && previousEpoch && incomingEpoch && previousEpoch !== incomingEpoch) {
          const nextRetiredEpochs = [...retiredEpochs.filter(epoch => epoch !== previousEpoch), previousEpoch]
            .slice(-YEAFT_RETIRED_CATALOG_EPOCH_LIMIT);
          this._yeaftRetiredCatalogEpochsByAgent = {
            ...(this._yeaftRetiredCatalogEpochsByAgent || {}),
            [agentId]: nextRetiredEpochs,
          };
        }
        next.availableModels = status.availableModels;
        next.catalogRefreshedAt = acceptConfigCatalog ? incomingCatalogAt : null;
        next.catalogEpoch = acceptConfigCatalog ? incomingEpoch || null : null;
        next.catalogRevision = acceptConfigCatalog ? incomingRevision || null : null;
        next.catalogDigest = acceptConfigCatalog ? status.catalogDigest || null : null;
      }
      this.yeaftStatusByAgent = { ...this.yeaftStatusByAgent, [agentId]: next };
      if (this.currentAgent === agentId) this.applyCachedYeaftStatus(agentId);
    },
    applyCachedYeaftStatus(agentId = this.currentAgent) {
      const cached = agentId ? this.yeaftStatusByAgent[agentId] : null;
      if (!cached) return false;
      this.yeaftModel = cached.model || null;
      this.yeaftModelEffort = cached.modelEffort || null;
      this.yeaftAvailableModels = Array.isArray(cached.availableModels) ? cached.availableModels : [];
      this.yeaftModelsRefreshing = !!cached.refreshing;
      this.yeaftModelRefreshError = cached.refreshError || null;
      this.yeaftYeaftDir = cached.yeaftDir || null;
      this.yeaftStatus = {
        skills: cached.skills,
        mcpServers: cached.mcpServers,
        tools: cached.tools,
        multiVp: !!cached.multiVp,
      };
      return true;
    },
    activateYeaftAgentCatalog(targetAgentId, previousAgentId = this.currentAgent) {
      const cached = targetAgentId ? this.yeaftStatusByAgent[targetAgentId] : null;
      if (cached) this.applyCachedYeaftStatus(targetAgentId);
      if (Array.isArray(cached?.availableModels)) return true;
      this.yeaftModel = null;
      this.yeaftModelEffort = null;
      this.yeaftAvailableModels = [];
      if (!cached) this.yeaftStatus = null;
      this.yeaftModelsRefreshing = !!targetAgentId && !cached?.refreshError;
      this.yeaftModelRefreshError = cached?.refreshError || null;
      if (previousAgentId !== targetAgentId) this.yeaftYeaftDir = null;
      return false;
    },
    activateYeaftAgent(agentId, agentInfo = null) {
      if (!agentId) return false;
      const previousAgentId = this.currentAgent;
      this.currentAgent = agentId;
      if (agentInfo) this.currentAgentInfo = agentInfo;
      window.Pinia?.useVpStore?.()?.activateAgent?.(agentId);
      return this.activateYeaftAgentCatalog(agentId, previousAgentId);
    },
    resolveYeaftSessionAgentId(sessionId) {
      return resolveAgentIdForSession(this, sessionId);
    },
    requestYeaftSessionInventory() {
      // Legacy Servers do not echo requestId, so overlapping requests cannot be
      // separated safely. Reuse the current owner until its slice quiet-window
      // commits. After either a quiet commit or timeout, replace the socket before
      // another request: the old request may still deliver identity-less slices.
      if (this.yeaftSessionInventoryCompleteSupported === false
          && this.yeaftSessionHydrateRequestId) {
        return this.yeaftSessionHydrateRequestId;
      }
      if (this._yeaftSessionInventorySocketQuarantined) {
        this.manualReconnect();
        return null;
      }
      clearTimeout(this._legacyYeaftSessionHydrateTimer);
      this._legacyYeaftSessionHydrateTimer = null;
      const requestId = `session_inventory_${crypto.randomUUID()}`;
      this.yeaftSessionHydrateRequestId = requestId;
      this.yeaftSessionHydrateSlices = [];
      this.yeaftSessionHydrateCrudDeltas = null;
      this._hasHandledAgentList = false;
      this._hasHandledYeaftSessionHydrate = false;
      this.yeaftSessionHydrateError = null;
      const knownConvIds = this.conversations.map(c => c.id).filter(Boolean);
      const sent = this.sendWsMessage({
        type: 'get_agents',
        requestId,
        conversationIds: knownConvIds.length > 0 ? knownConvIds : undefined,
      });
      if (!sent) {
        this.yeaftSessionHydrateRequestId = null;
        this.yeaftSessionHydrateSlices = [];
        this.yeaftSessionHydrateCrudDeltas = null;
        this.yeaftSessionHydrateError = 'session_inventory_send_failed';
        return null;
      }
      setTimeout(() => {
        if (this.yeaftSessionHydrateRequestId !== requestId) return;
        this.yeaftSessionHydrateRequestId = null;
        this.yeaftSessionHydrateSlices = [];
        this.yeaftSessionHydrateCrudDeltas = null;
        this.yeaftSessionHydrateError = 'session_inventory_timeout';
        if (this.yeaftSessionInventoryCompleteSupported !== true) {
          this._yeaftSessionInventorySocketQuarantined = true;
        }
      }, YEAFT_SESSION_INVENTORY_TIMEOUT_MS);
      return requestId;
    },
    beginYeaftHistoryLoad(options) {
      const request = beginYeaftHistoryLoad(this, options);
      if (!request) return null;
      const { agentId, sessionId } = options || {};
      const scope = { agentId, sessionId, requestId: request.requestId };
      const waitsForTail = request.state.mode === 'recent' || request.state.mode === 'delta';
      if (waitsForTail) {
        setTimeout(() => {
          if (markYeaftHistoryLoadSlow(this, scope)
              && this.yeaftTurnDeleteHistoryBySession?.[request.sessionKey]?.needsReplay) {
            // Do not extend the lifetime of a transcript invalidated by deletion.
            this.dropYeaftInvalidatedTranscript(agentId, sessionId);
          }
        }, YEAFT_HISTORY_SLOW_MS);
      }
      setTimeout(() => {
        if (failYeaftHistoryLoad(this, {
          ...scope,
          error: 'history_load_timeout',
          acceptLateChunk: waitsForTail,
        })) console.warn(`[Yeaft] history load timed out for ${agentId}/${sessionId}`);
      }, waitsForTail ? YEAFT_HISTORY_LOAD_TIMEOUT_MS : YEAFT_HISTORY_PAGE_TIMEOUT_MS);
      return request;
    },
    finishYeaftHistoryLoad(msg, patch = {}) {
      const committed = finishYeaftHistoryLoad(this, msg, patch);
      if (committed && !msg.hasMoreAfter && typeof window !== 'undefined'
          && (msg.mode === 'recent' || msg.mode === 'delta' || committed.mode === 'prefetch')) {
        saveReloadTail(this, useAuthStore(), msg.agentId, msg.sessionId);
      }
      // A tool-heavy turn can use up the tail's scan/frame budget. Try one
      // older page for missing prompts after a complete tail, but never chain
      // older reads to hit a turn target. Leave the frontier for user scrollback.
      if (committed?.serverHasMore && !committed.paginationError
          && Number.isFinite(committed.serverOldestFetchedSeq)
          && (msg.mode === 'recent' || (msg.mode === 'delta' && !msg.hasMoreAfter))) {
        const { sessionId, agentId } = msg;
        queueMicrotask(() => {
          const active = activeYeaftHistoryIdentity(this);
          if (this.currentView !== 'yeaft' || active.sessionId !== sessionId || active.agentId !== agentId
              || activeYeaftHistoryLoadState(this)?.generation !== committed.generation) return;
          const rows = this.messagesMap[this.yeaftConversationId] || [];
          // Count the same user prompts as the rail, not assistant/tool rows or detached jumps.
          let missing = RECENT_HISTORY_TURNS;
          for (let i = rows.length - 1; i >= 0 && missing; i--) {
            const row = rows[i];
            if ((row.sessionId ?? row.groupId) === sessionId && row.type === 'user'
                && !row._historyWindowDetached && !row._historyWindowPrefetched) missing--;
          }
          if (missing) this.loadMoreYeaftHistory(missing, { agentId, sessionId, background: true });
        });
      }
      return committed;
    },
    isCurrentYeaftHistoryResponse(msg) {
      return isCurrentYeaftHistoryResponse(this, msg);
    },
    syncActiveYeaftHistoryLoad() {
      return syncActiveYeaftHistoryLoad(this);
    },
    enterYeaft(agentId = null, { deferBootstrap = false } = {}) {
      const previousAgentId = this.currentAgent;
      yeaftViewHelpers.beginYeaftTransition(this);
      // Capture the chat-side activeConversations snapshot BEFORE flipping
      // currentView. The transition helper is idempotent: if we're
      // already in Yeaft (e.g. switching agents, programmatic re-entry,
      // a redundant call), it will NOT overwrite the existing snapshot
      // with the yeaft-only array — which would otherwise cause
      // leaveYeaft to "restore" the yeaft conversationId back into Chat
      // and leak yeaft messages into the Chat view.
      //
      // The agent the Yeaft page operates on is `currentAgent` — the single
      // client/server-synced pointer. An explicit caller remains authoritative;
      // ordinary Chat → Yeaft entry must otherwise adopt the exact active
      // Session owner before falling back to the Chat Agent. Inventory restore
      // intentionally does not switch currentAgent while Chat is still visible.
      const activeSessionId = resolveActiveYeaftSessionId(this);
      const activeSessionAgentId = !agentId && activeSessionId
        ? resolveAgentIdForSession(this, activeSessionId)
        : null;
      let targetAgentId = agentId || activeSessionAgentId || this.currentAgent || null;
      if (!targetAgentId) {
        const online = this.agents.find(a => a.online);
        if (online) targetAgentId = online.id;
      }
      // Keep currentAgent / currentAgentInfo in sync with the Yeaft agent
      // selection. The sidebar header indicator and the entire Files /
      // Workbench subsystem key off `currentAgent` (e.g. file ops send
      // `agentId: store.currentAgent`). Without this sync they remained
      // stuck on whichever agent Chat had auto-selected first, so opening
      // Yeaft for the 2nd/3rd agent showed the wrong agent badge and
      // browsed the first agent's folder.
      //
      // `selectAgent` only kicks off the async agent_selected round-trip, so
      // we ALSO set `currentAgent` synchronously here: the rest of this method
      // and `requestYeaftSessionBootstrap` (called at the end) route on
      // `currentAgent`, and must see the new agent this turn rather than after
      // the round-trip lands. selectAgent runs first (while currentAgent is
      // still the old value) so its same-agent guard doesn't swallow the
      // select_agent frame; the sync assignment then mirrors what
      // handleAgentSelected will re-affirm.
      if (targetAgentId && this.currentAgent !== targetAgentId) {
        this.selectAgent(targetAgentId);
        this.currentAgent = targetAgentId;
        const info = this.agents.find(a => a.id === targetAgentId);
        if (info) this.currentAgentInfo = info;
      }
      const appliedCachedStatus = this.applyCachedYeaftStatus(targetAgentId);
      if (!appliedCachedStatus && previousAgentId && previousAgentId !== targetAgentId) {
        this.yeaftAvailableModels = [];
        this.yeaftStatus = null;
        this.yeaftModelsRefreshing = true;
        this.yeaftModelRefreshError = null;
      }
      // Create/select a per-agent local conversationId immediately so
      // MessageList has something to render. A/B agents run distinct Yeaft
      // bridges, so sharing one global placeholder lets their history frames
      // collide before session_ready has replayed.
      if (targetAgentId) {
        let agentConvId = this.yeaftConversationIdsByAgent?.[targetAgentId] || null;
        if (!agentConvId) {
          agentConvId = `yeaft-local-${targetAgentId}-${Date.now()}`;
          this.yeaftConversationIdsByAgent = {
            ...(this.yeaftConversationIdsByAgent || {}),
            [targetAgentId]: agentConvId,
          };
        }
        this.yeaftConversationId = agentConvId;
      } else if (!this.yeaftConversationId) {
        this.yeaftConversationId = `yeaft-local-${Date.now()}`;
      }
      if (!this.messagesMap[this.yeaftConversationId]) {
        this.messagesMap[this.yeaftConversationId] = [];
      }
      // Snapshot (only on the Chat → Yeaft edge) and swap activeConversations.
      // Reads `this.currentView` to decide; must run BEFORE the flip below.
      yeaftViewHelpers.applyEnterYeaftTransition(this);
      this.currentView = 'yeaft';
      yeaftViewHelpers.persistPreferredConversationView('yeaft');
      // task-fix-yeaft-load-more-empty: clear leaked Chat-mode pagination
      // flags. `hasMoreMessages` is set true by Chat's `db_messages_loaded`
      // / `sync_messages_result` handlers and would otherwise survive the
      // Chat → Yeaft transition, surfacing a "加载更多消息" hint that does
      // nothing in Yeaft (Yeaft history doesn't live in messageDb).
      this.hasMoreMessages = false;
      this.loadingMoreMessages = false;
      // Reset Yeaft pagination cursor on every entry. The agent will re-prime
      // these via `history_loaded` once the bootstrap replay completes.
      this.yeaftHasMoreHistory = false;
      this.yeaftLoadingMoreHistory = false;
      this.yeaftOldestLoadedSeq = null;

      // Always request a session_ready replay so model + status + session
      // snapshot are repopulated on every Yeaft entry. Backend's
      // handleYeaftLoadHistory is idempotent: the session_ready handler
      // either migrates the local convId (first time) or refreshes model /
      // status fields (re-entry). For the active session, also replay the
      // visible history unless that session has already completed a history
      // load in this UI lifecycle. A non-empty shared messagesMap is not
      // enough evidence: it may hold stale rows for `grp_fun` while newer
      // persisted rows were written during a previous page/session.
      // Entering Yeaft runs its own catch-up bootstrap below, so any pending
      // reconnect catch-up flag (possibly set while the user was in Chat view
      // during a drop) is subsumed — clear it so handleAgentList doesn't fire
      // a redundant second catch-up on the next routine agent_list.
      this._yeaftReconnectCatchUpPending = false;
      this.loadOpenedYeaftSessionsForConnectedAgents(null, { force: true });
      if (!deferBootstrap) {
        this.requestYeaftSessionBootstrap({ forceSessionReady: true, catchUpHistory: true, forceHistoryReplay: true });
      }
    },

    loadOpenedYeaftSessionsForConnectedAgents(agentIds = null, { force = false } = {}) {
      const ids = Array.isArray(agentIds)
        ? agentIds.filter(Boolean)
        : (Array.isArray(this.agents) ? this.agents.filter(a => a && a.online && a.id).map(a => a.id) : []);
      const uniqueIds = [...new Set(ids)];
      if (!this._yeaftOpenedSessionsLoadedAgents || typeof this._yeaftOpenedSessionsLoadedAgents !== 'object') {
        this._yeaftOpenedSessionsLoadedAgents = {};
      }
      const requested = [];
      for (const agentId of uniqueIds) {
        if (!force && this._yeaftOpenedSessionsLoadedAgents[agentId]) continue;
        this._yeaftOpenedSessionsLoadedAgents[agentId] = Date.now();
        requested.push(agentId);
        this.sessionCrudRequest('list', {}, { agentId }).catch((err) => {
          delete this._yeaftOpenedSessionsLoadedAgents[agentId];
          console.warn(`[Yeaft] failed to load opened sessions for agent ${agentId}:`, err?.message || err);
        });
      }
      return requested;
    },

    requestYeaftSessionBootstrap({ forceSessionReady = false, catchUpHistory = false, forceHistoryReplay = false, navigation = false } = {}) {
      if (!this.currentAgent) return;
      const activeSessionId = resolveActiveYeaftSessionId(this);
      const targetAgentId = activeSessionId
        ? resolveAgentIdForSession(this, activeSessionId)
        : this.currentAgent;
      const sessionKey = yeaftHistoryIdentityKey(targetAgentId, activeSessionId);
      if (activeSessionId && typeof window !== 'undefined'
          && tryDiskBootstrap(this, useAuthStore(), targetAgentId, activeSessionId, () => {
            this.requestYeaftSessionBootstrap({ forceSessionReady: true, catchUpHistory: true, forceHistoryReplay: true, navigation });
          })) return true;
      const sessionState = activeSessionId
        ? this.yeaftSessionHistoryState[sessionKey]
        : null;
      const needSessionReady = forceSessionReady || !this.yeaftSessionReady || !this.yeaftModel || !this.yeaftStatus;
      const latestSeq = Number.isFinite(sessionState?.latestSeq) ? sessionState.latestSeq : null;
      const hasCachedSessionRows = !!activeSessionId
        && !!this.yeaftConversationId
        && Array.isArray(this.messagesMap?.[this.yeaftConversationId])
        && this.messagesMap[this.yeaftConversationId].some(row => row && (row.sessionId ?? row.groupId ?? null) === activeSessionId);
      const deletionRefresh = this.yeaftTurnDeleteHistoryBySession?.[sessionKey];
      const needsDeletionReplay = deletionRefresh?.needsReplay;
      // Reconnect only fetches the active Session. Validate any other loaded
      // Session against its durable identity when it is next opened.
      const needsReconnectValidation = yeaftHistoryNeedsReconnectValidation(this, sessionState);
      // Older Agents cannot distinguish an empty tail from one blocked by
      // an unfinished tool call. Keep their original navigation replay.
      const canValidateWithDelta = (!navigation || this.hasAgentCapability(targetAgentId, 'session_history_safe_delta'))
        && typeof sessionState?.streamId === 'string' && sessionState.streamId.length > 0
        && Number.isFinite(sessionState.revision) && latestSeq !== null
        && (hasCachedSessionRows || sessionState.count === 0);
      const validateCache = needsReconnectValidation || ((catchUpHistory || navigation) && sessionState?.loaded);
      const mustReplay = needsDeletionReplay || (validateCache && !canValidateWithDelta);
      const needHistoryReplay = !!activeSessionId && (mustReplay
        ? !sessionState?.loading
        : msgHelpers.shouldReplayYeaftSessionHistory({ sessionState, hasCachedSessionRows, force: !!forceHistoryReplay }));
      const needHistoryCatchUp = !!activeSessionId
        && !needHistoryReplay
        && msgHelpers.shouldCatchUpLoadedYeaftSession(sessionState, validateCache);
      if (!needSessionReady && !needHistoryReplay && !needHistoryCatchUp) return false;
      // Route session-scoped history through the single resolver (sessions
      // store → per-session cache → currentAgent), same as every other
      // session-scoped emitter. The old inline `cache || currentAgent` skipped
      // the authoritative sessionById lookup, so in the cold/cross-agent window
      // it could ship yeaft_load_history to an agent that doesn't own the
      // session — the exact misroute this refactor removes.
      const metaKey = `${targetAgentId}:${activeSessionId || '__none__'}`;
      const metadataOnly = needSessionReady && !needHistoryReplay && !needHistoryCatchUp;
      if (metadataOnly && this.yeaftBootstrapMetaLoadingKey === metaKey) return false;
      if (metadataOnly) this.yeaftBootstrapMetaLoadingKey = metaKey;
      let historyRequest = null;
      if (activeSessionId && needHistoryReplay) {
        historyRequest = this.beginYeaftHistoryLoad({
          agentId: targetAgentId,
          sessionId: activeSessionId,
          mode: 'recent',
          preserveLoaded: false,
        });
      } else if (activeSessionId && hasCachedSessionRows && !sessionState?.loaded) {
        this.yeaftSessionHistoryState = {
          ...this.yeaftSessionHistoryState,
          [sessionKey]: {
            ...(sessionState || {}),
            loaded: true,
            loading: false,
            hasMore: !!sessionState?.hasMore,
            oldestSeq: Number.isFinite(sessionState?.oldestSeq) ? sessionState.oldestSeq : null,
            count: sessionState?.count || 0,
            latestSeq,
          },
        };
        this.yeaftLoadingMoreHistory = false;
      } else if (activeSessionId && needHistoryCatchUp) {
        historyRequest = this.beginYeaftHistoryLoad({
          agentId: targetAgentId,
          sessionId: activeSessionId,
          mode: 'delta',
          preserveLoaded: true,
          latestSeq,
        });
      }
      const payload = {
        type: 'yeaft_load_history',
        agentId: targetAgentId,
        sessionId: activeSessionId,
        ...(historyRequest ? { requestId: historyRequest.requestId } : {}),
      };
      if (needHistoryCatchUp) {
        payload.afterSeq = latestSeq;
        if (typeof sessionState.streamId === 'string') payload.streamId = sessionState.streamId;
        if (Number.isFinite(sessionState.revision)) payload.revision = sessionState.revision;
      } else {
        payload.limit = needHistoryReplay
          ? Math.max(RECENT_HISTORY_TURNS, needsDeletionReplay ? deletionRefresh.replayLimit : 0) : 0;
      }
      const perfTraceId = createPerfTraceId();
      payload.perfTraceId = perfTraceId;
      const historyMode = needHistoryCatchUp ? 'delta' : (needHistoryReplay ? 'recent' : 'metadata');
      if (activeSessionId) {
        this.yeaftHistoryPerfTraceBySession = {
          ...(this.yeaftHistoryPerfTraceBySession || {}),
          [sessionKey]: perfTraceId,
        };
      }
      recordPerfTrace(this, {
        traceId: perfTraceId,
        phase: 'history.request_send',
        agentId: targetAgentId,
        sessionId: activeSessionId,
        messageType: payload.type,
        bytes: JSON.stringify(payload).length,
        detail: {
          mode: historyMode,
          limit: payload.limit ?? null,
          afterSeq: payload.afterSeq ?? null,
          hasCachedSessionRows,
          needSessionReady,
        },
      });
      if (!this.sendWsMessage(payload)) {
        if (metadataOnly) this.yeaftBootstrapMetaLoadingKey = null;
        if (historyRequest) failYeaftHistoryLoad(this, {
          agentId: targetAgentId,
          sessionId: activeSessionId,
          requestId: historyRequest.requestId,
          error: 'history_load_send_failed',
        });
        return false;
      }
      return true;
    },
    leaveYeaft() {
      this.activateChatView({ persistPreference: true });
    },
    fetchYeaftToolStats(agentId) {
      fetchYeaftToolStats(this, agentId);
    },
    /**
     * Hydrate the Yeaft debug panel from the persistent file-backed trace.
     * The agent keeps request JSON under the Yeaft debug folder; before this
     * action existed the panel only displayed turns observed live via
     * `yeaft_output`, so everything before the panel was mounted was invisible.
     *
     * Round-trip: web → server → agent (handleYeaftFetchDebugHistory) →
     * web (`yeaft_debug_history` case in messageHandler merges into
     * `yeaftDebugLoops` / `yeaftDebugTurnsById` / `yeaftDebugTurnOrder`).
     */
    loadYeaftDebugHistory({ groupId, limit, indexOnly = false, detailTurnId = null, search = undefined } = {}) {
      const targetAgentId = resolveAgentIdForSession(this, groupId);
      if (!targetAgentId) return;
      const searchPattern = typeof search === 'string' ? search.trim() : (this.yeaftDebugSearch || '').trim();
      const isDetailRequest = typeof detailTurnId === 'string' && detailTurnId;
      const maxListLimit = searchPattern && !isDetailRequest ? SEARCH_YEAFT_DEBUG_HISTORY_LIMIT : DEFAULT_YEAFT_DEBUG_HISTORY_LIMIT;
      const rawLimit = Number.isFinite(limit) && limit > 0 ? limit : this.yeaftDebugHistoryLimit || maxListLimit;
      const requestedLimit = Math.max(1, Math.min(maxListLimit, rawLimit));
      const requestKind = isDetailRequest ? 'detail' : 'list';
      const requestId = `dbg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
      const requestKey = JSON.stringify({
        agentId: targetAgentId,
        groupId: groupId || null,
        limit: requestedLimit,
        indexOnly: !!indexOnly,
        detailTurnId: detailTurnId || null,
        search: isDetailRequest ? '' : searchPattern,
      });
      if (this._yeaftDebugHistoryInFlightKey === requestKey) return;
      this._yeaftDebugHistoryInFlightKey = requestKey;
      if (isDetailRequest) this._yeaftDebugHistoryLatestDetailRequestId = requestId;
      else this._yeaftDebugHistoryLatestListRequestId = requestId;
      this.yeaftDebugHistoryLimit = requestedLimit;
      this.yeaftDebugHistoryLoading = true;
      this.yeaftDebugHistoryError = null;
      this.yeaftDebugHistoryProjection = null;
      const payload = {
        type: 'yeaft_fetch_debug_history',
        agentId: targetAgentId,
        requestId,
        requestKind,
        limit: requestedLimit,
      };
      if (indexOnly) payload.indexOnly = true;
      if (typeof detailTurnId === 'string' && detailTurnId) payload.detailTurnId = detailTurnId;
      else if (searchPattern) payload.search = searchPattern;
      if (typeof groupId === 'string' && groupId) payload.sessionId = groupId;
      this._yeaftDebugHistoryPending = { payload, attempt: 0, startedAt: Date.now() };
      handlerHelpers.clearDebugHistoryChunks(this);
      this.refreshYeaftDebugHistoryTimeout(requestId);
      this.sendWsMessage(payload);
    },

    /** Fetch live details only for the explicitly opened Agent/Session/Turn. */
    scheduleYeaftDebugDetailRefresh(msg, turnId) {
      const panel = this.yeaftDebugPanel;
      if (!panel?.open || panel.turnId !== turnId || panel.agentId !== msg.agentId
          || (panel.sessionId && panel.sessionId !== msg.sessionId)) return;
      this._yeaftDebugDetailDirty = true;
      if (this._yeaftDebugDetailRefreshTimer) return;
      this._yeaftDebugDetailRefreshTimer = setTimeout(() => {
        this._yeaftDebugDetailRefreshTimer = null;
        if (!this.yeaftDebugPanel?.open || this.yeaftDebugPanel.requestId !== panel.requestId) return;
        if (this.yeaftDebugHistoryLoading) return; // Completion schedules the dirty refresh.
        this._yeaftDebugDetailDirty = false;
        this.loadYeaftDebugHistory({ groupId: panel.sessionId, detailTurnId: panel.turnId });
      }, 500);
    },

    /** Refresh only on an accepted chunk of the current Agent-scoped request. */
    refreshYeaftDebugHistoryTimeout(requestId) {
      const pending = this._yeaftDebugHistoryPending;
      if (!pending || pending.payload.requestId !== requestId) return;
      if (this._fetchYeaftDebugHistoryTimer) clearTimeout(this._fetchYeaftDebugHistoryTimer);
      this._fetchYeaftDebugHistoryTimer = setTimeout(() => {
        if (this._yeaftDebugHistoryPending !== pending) return;
        if (this.yeaftDebugHistoryLoading && pending.attempt < 1) {
          pending.attempt += 1;
          pending.startedAt = Date.now();
          pending.payload = { ...pending.payload, requestId: `dbg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}` };
          if (pending.payload.requestKind === 'detail') this._yeaftDebugHistoryLatestDetailRequestId = pending.payload.requestId;
          else this._yeaftDebugHistoryLatestListRequestId = pending.payload.requestId;
          handlerHelpers.clearDebugHistoryChunks(this);
          this.refreshYeaftDebugHistoryTimeout(pending.payload.requestId);
          this.sendWsMessage(pending.payload);
          return;
        }
        if (this.yeaftDebugHistoryLoading) {
          this.yeaftDebugHistoryLoading = false;
          this.yeaftDebugHistoryError = 'debug_history_timeout';
          if (this.yeaftDebugPanel?.status === 'loading') {
            this.yeaftDebugPanel = {
              ...this.yeaftDebugPanel,
              status: 'error',
              error: this.yeaftDebugHistoryError,
            };
          }
        }
        this._yeaftDebugHistoryInFlightKey = null;
        this._fetchYeaftDebugHistoryTimer = null;
        this._yeaftDebugHistoryPending = null;
        this._yeaftDebugHistoryLatestDetailRequestId = null;
        this._yeaftDebugHistoryLatestListRequestId = null;
        handlerHelpers.clearDebugHistoryChunks(this);
      }, Math.max(0, Math.min(30_000, 300_000 - (Date.now() - pending.startedAt))));
    },

    /**
     * Turn-level debug entry (action in an AI turn footer). Opens the debug
     * panel and issues a precise detail fetch for exactly this turn — the
     * panel no longer boots into a history browser. The requestId on the
     * panel plus messageHandler's `_yeaftDebugHistoryLatestDetailRequestId`
     * guard guarantee a stale response can never overwrite a newer panel.
     *
     * @param {{ sessionId?: string|null, turnId: string }} params
     */
    openYeaftTurnDebug({ sessionId = null, turnId = null } = {}) {
      const targetAgentId = resolveAgentIdForSession(this, sessionId);
      if (!targetAgentId) return;
      this.workbenchExpanded = false;
      this.workbenchMaximized = false;
      this.rememberWorkbenchPanelState();
      const requestId = `dbgpanel_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
      // Turn-scoped entries flip to loading until the detail response arrives.
      const status = turnId ? 'loading' : 'idle';
      this.yeaftDebugPanel = {
        open: true,
        status,
        requestId,
        agentId: targetAgentId,
        sessionId: sessionId || null,
        turnId: turnId || null,
        error: null,
      };
      // Only a concrete finished Turn issues a detail fetch.
      if (!turnId) return;
      // Detail fetches carry the full request for one turn; the bounded
      // list limit does not apply (agent returns the complete turn).
      this.loadYeaftDebugHistory({
        groupId: sessionId || undefined,
        limit: 1,
        detailTurnId: turnId,
      });
    },

    /**
     * Close the turn-level debug panel and release the single-turn detail
     * payload so large raw request bodies do not stay resident in the
     * browser after the panel is dismissed.
     */
    closeYeaftDebugPanel() {
      if (this._yeaftDebugDetailRefreshTimer) clearTimeout(this._yeaftDebugDetailRefreshTimer);
      this._yeaftDebugDetailRefreshTimer = null;
      this._yeaftDebugDetailDirty = false;
      if (this._fetchYeaftDebugHistoryTimer) clearTimeout(this._fetchYeaftDebugHistoryTimer);
      this._fetchYeaftDebugHistoryTimer = null;
      this._yeaftDebugHistoryPending = null;
      this._yeaftDebugHistoryInFlightKey = null;
      this._yeaftDebugHistoryLatestDetailRequestId = null;
      this._yeaftDebugHistoryLatestListRequestId = null;
      this.yeaftDebugHistoryLoading = false;
      handlerHelpers.clearDebugHistoryChunks(this);
      const panel = this.yeaftDebugPanel || {};
      const turnId = panel.turnId || null;
      this.yeaftDebugPanel = {
        open: false,
        status: 'idle',
        requestId: null,
        agentId: null,
        sessionId: null,
        turnId: null,
        error: null,
      };
      if (turnId && this.yeaftDebugTurnsById && this.yeaftDebugTurnsById[turnId]) {
        const nextTurnsById = { ...this.yeaftDebugTurnsById };
        delete nextTurnsById[turnId];
        this.yeaftDebugTurnsById = nextTurnsById;
        this.yeaftDebugTurnOrder = (this.yeaftDebugTurnOrder || []).filter(id => id !== turnId);
        this.yeaftDebugLoops = (this.yeaftDebugLoops || []).filter(loop => !loop || loop.turnId !== turnId);
      }
    },
    /**
     * Resolve the agent that owns a Yeaft session. Public wrapper over the
     * module-private resolver so components / sibling stores (vp.js) can route
     * session-scoped frames by the session's owning agent instead of a
     * page-level pointer. Falls back to `currentAgent` when no session id is
     * given or the session's agent is not yet known.
     */
    agentIdForSession(sessionId) {
      return resolveAgentIdForSession(this, sessionId);
    },

    // Permission-bound excerpts must stay in the composer rather than become
    // plain text waiting for a future model/scene acknowledgement.
    canDispatchSessionNow(agentId, sessionId) {
      return !!sessionId && !!agentId && agentId === resolveAgentIdForSession(this, sessionId)
        && !pendingSessionConfiguration(this, agentId, sessionId);
    },

    /**
     * Send a group-scoped Yeaft chat message. Routes through the agent-side
     * GroupCoordinator which fans out to the target VP(s) or falls back to
     * the group's defaultVpId. This is the SOLE Yeaft send path —
     * `sendYeaftChat` (legacy 1:1) was removed; callers without a real
     * groupId should pass `'grp_default'`.
     *
     * @param {{groupId:string, text:string, mentions?:string[],
     *           attachments?:Array<{fileId:string,name:string,preview?:string,
     *                               isImage?:boolean,mimeType?:string}>,
     *           quote?:object}} payload
     */
    sendYeaftSessionMessage({ groupId, text, mentions, attachments, quote, quickSend, cosmosDelivery }) {
      // Route by the session's owning agent, not a page-level pointer. A
      // cross-agent click or a late session_ready replay used to leave the
      // old `yeaftAgentId` pointing at a different agent, so the send hit an
      // agent that has no such session on disk → "Session not found".
      const targetAgentId = resolveAgentIdForSession(this, groupId);
      if (!groupId || !targetAgentId) return false;
      const pendingConfig = pendingSessionConfiguration(this, targetAgentId, groupId);
      if (pendingConfig) {
        const authGeneration = Number(useAuthStore().authGeneration || 0);
        const connectionGeneration = Number(this.chatHistoryConnectionGeneration || 0);
        return pendingConfig.then(result => {
          if (!result?.ok || authGeneration !== Number(useAuthStore().authGeneration || 0)
              || connectionGeneration !== Number(this.chatHistoryConnectionGeneration || 0)
              || targetAgentId !== resolveAgentIdForSession(this, groupId)) return false;
          return this.sendYeaftSessionMessage({ groupId, text, mentions, attachments, quote, quickSend, cosmosDelivery });
        }).catch(() => false);
      }
      // Presets originate from the visible Agent. Reject a stale cross-Agent send
      // rather than applying another instance's model catalog to this Session.
      if (quickSend && (targetAgentId !== this.currentAgent || this.connectionState !== 'connected'
        || !this.agents?.some(agent => agent.id === targetAgentId && agent.online))) return false;
      if (quickSend?.effort != null) {
        const model = findCatalogModel(composerModelCatalog(this, targetAgentId).availableModels, quickSend.model);
        if (model?.protocol === 'openai-chat-completions') {
          const effort = normalizeModelEffort(quickSend.effort, model);
          if (!model.effortOptions?.includes(effort)) return false;
          quickSend = { ...quickSend, effort };
        }
      }
      const safeAttachments = Array.isArray(attachments)
        ? attachments.filter((a) => a && a.fileId)
        : [];
      const safeQuote = normalizeSessionMessageQuote(quote);
      // PR #721: image-only send guard. The previous early-return on
      // `!text?.trim()` silently dropped sends where the user attached
      // a file with no text. When attachments are present we synthesize
      // a placeholder so the agent path runs end-to-end; the LLM still
      // sees the image content blocks via `_promptParts`.
      const hasAttachments = safeAttachments.length > 0;
      if (!text?.trim() && !hasAttachments) return false;
      const effectiveText = text?.trim() ? text : '(attached files)';
      const sentAt = Date.now();
      const clientMessageId = `u_${sentAt.toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
      const perfTraceId = createPerfTraceId();
      const wsMsg = {
        type: 'yeaft_session_send',
        deliveryReceipt: 1,
        agentId: targetAgentId,
        id: clientMessageId,
        sessionId: groupId,
        text: effectiveText,
        mentions: Array.isArray(mentions) ? mentions : [],
        perfTraceId,
        ...(cosmosDelivery === true ? { cosmosDelivery: true } : {}),
        ...(quickSend ? { quickSend: {
          model: quickSend.model,
          effort: quickSend.effort ?? null,
          maxOutputTokens: quickSend.maxOutputTokens ?? null,
        } } : {}),
        ...(safeQuote ? { quote: safeQuote } : {}),
      };
      if (safeAttachments.length > 0) {
        // Wire-side: only the fields the server resolver needs. The
        // server (`client-conversation.js` yeaft_* relay) consumes
        // `attachments[].fileId` against pendingFiles and forwards
        // `files: [{name,mimeType,data:base64,isImage}]` to the agent.
        wsMsg.attachments = safeAttachments.map((a) => ({
          fileId: a.fileId,
          isImage: !!a.isImage,
        }));
      }
      // Do not create a local message/processing state until WebSocket.send
      // accepts the frame. Never replay a chat frame on reconnect: if it was
      // queued just before a drop, delivery is ambiguous until history catches up.
      if (this.sendWsMessage(wsMsg) === false) return false;
      this.yeaftPerfTraceByMessageId = {
        ...(this.yeaftPerfTraceByMessageId || {}),
        [clientMessageId]: perfTraceId,
      };
      recordPerfTrace(this, {
        traceId: perfTraceId,
        phase: 'send.prepare',
        agentId: targetAgentId,
        sessionId: groupId,
        turnId: clientMessageId,
        messageType: 'yeaft_session_send',
        detail: {
          mentionCount: Array.isArray(mentions) ? mentions.length : 0,
          attachmentCount: safeAttachments.length,
          quoted: !!safeQuote,
        },
      });
      const activeYeaftConvId = resolveYeaftConversationIdForSession(this, groupId);
      if (groupId) {
        const processingKey = yeaftSessionIdentityKey(targetAgentId, groupId);
        this.yeaftProcessingSessions = {
          ...this.yeaftProcessingSessions,
          ...(processingKey ? { [processingKey]: true } : {}),
        };
        this.recordYeaftSessionPreview(groupId, targetAgentId, {
          beginTurn: true,
          rootId: clientMessageId,
          at: sentAt,
        });
      }
      if (activeYeaftConvId) {
        const localMsg = {
          id: clientMessageId,
          messageId: clientMessageId,
          clientMessageId,
          stableKey: yeaftOptimisticMessageIdentity(targetAgentId, groupId, clientMessageId),
          uiKey: yeaftOptimisticMessageIdentity(targetAgentId, groupId, clientMessageId),
          type: 'user',
          agentId: targetAgentId,
          deliveryState: 'pending',
          content: effectiveText,
          // This direct repository write bypasses addMessageToConversation's
          // timestamp normalization. Anchor the optimistic row at send time so
          // timestamped replies cannot sort before it while history is pending.
          timestamp: sentAt,
          sessionId: groupId,
          // Use the client message id as the optimistic local turn id so
          // the row has a stable message-block key until server frames arrive.
          turnId: clientMessageId,
          ...(safeQuote ? { quote: safeQuote } : {}),
        };
        if (safeAttachments.length > 0) {
          // Local-render shape mirrors what `MessageItem` already
          // expects for Chat-mode user messages (preview thumbnail +
          // attachments badge). We deliberately KEEP the `preview`
          // data-URL on the local copy only — the WS frame strips it
          // because the server already has the file bytes via fileId.
          localMsg.attachments = safeAttachments.map((a) => ({
            fileId: a.fileId,
            name: a.name,
            preview: a.preview,
            isImage: !!a.isImage,
            mimeType: a.mimeType || '',
          }));
        }
        conversationRepositoryFor(this).upsertOverlay({
          conversationId: activeYeaftConvId,
          agentId: targetAgentId,
          sessionId: groupId,
          row: localMsg,
        });
        trackSessionSend(this, { agentId: targetAgentId, sessionId: groupId, clientMessageId }, {
          wsMsg: { ...wsMsg },
        });
        this.processingConversations[activeYeaftConvId] = true;
        this._turnCompletedConvs?.delete(activeYeaftConvId);
        if (this._closedAt?.[activeYeaftConvId]) {
          delete this._closedAt[activeYeaftConvId];
        }
        this.getOrCreateExecutionStatus(activeYeaftConvId);
        watchdogHelpers.startYeaftWatchdog(this, activeYeaftConvId);
      }
      recordPerfTrace(this, {
        traceId: perfTraceId,
        phase: 'send.websocket_send',
        agentId: targetAgentId,
        sessionId: groupId,
        turnId: clientMessageId,
        messageType: wsMsg.type,
        bytes: JSON.stringify(wsMsg).length,
      });
      return true;
    },

    canRetryYeaftSessionSend(message) {
      return this.hasAgentCapability(message?.agentId, 'session_send_retry') && canRetrySessionSend(this, message);
    },

    retryYeaftSessionSend(message) {
      if (!this.canRetryYeaftSessionSend(message)) return false;
      const targetAgentId = message.agentId;
      const groupId = message.sessionId;
      const clientMessageId = message.clientMessageId;
      if (this.connectionState !== 'connected'
          || (Array.isArray(this.agents) && this.agents.length > 0
            && !this.agents.some(agent => agent.id === targetAgentId && agent.online))) {
        return false;
      }
      const identity = { agentId: targetAgentId, sessionId: groupId, clientMessageId };
      const saved = getRetryableSessionSendPayload(this, identity);
      const row = findRetryableSessionSendRow(this, identity);
      if (!saved?.wsMsg || !row) return false;
      const perfTraceId = createPerfTraceId();
      const wsMsg = {
        ...saved.wsMsg,
        type: 'yeaft_session_send',
        deliveryReceipt: 1,
        deliveryRetry: 1,
        agentId: targetAgentId,
        id: clientMessageId,
        sessionId: groupId,
        perfTraceId,
      };
      if (this.sendWsMessage(wsMsg) === false) return false;
      row.deliveryState = 'pending';
      delete row.status;
      delete row.error;
      this.yeaftPerfTraceByMessageId = {
        ...(this.yeaftPerfTraceByMessageId || {}),
        [clientMessageId]: perfTraceId,
      };
      const processingKey = yeaftSessionIdentityKey(targetAgentId, groupId);
      this.yeaftProcessingSessions = {
        ...this.yeaftProcessingSessions,
        ...(processingKey ? { [processingKey]: true } : {}),
      };
      this.recordYeaftSessionPreview(groupId, targetAgentId, {
        beginTurn: true,
        rootId: clientMessageId,
        at: row.timestamp || Date.now(),
      });
      const activeYeaftConvId = this.yeaftConversationIdsByAgent?.[targetAgentId]
        || resolveYeaftConversationIdForSession(this, groupId);
      if (activeYeaftConvId) {
        this.processingConversations[activeYeaftConvId] = true;
        this._turnCompletedConvs?.delete(activeYeaftConvId);
        if (this._closedAt?.[activeYeaftConvId]) {
          delete this._closedAt[activeYeaftConvId];
        }
        this.getOrCreateExecutionStatus(activeYeaftConvId);
        watchdogHelpers.startYeaftWatchdog(this, activeYeaftConvId);
      }
      trackSessionSend(this, identity, { wsMsg });
      recordPerfTrace(this, {
        traceId: perfTraceId,
        phase: 'send.websocket_send',
        agentId: targetAgentId,
        sessionId: groupId,
        turnId: clientMessageId,
        messageType: wsMsg.type,
        bytes: JSON.stringify(wsMsg).length,
      });
      return true;
    },

    sendYeaftAutoRouteMessage(payload) {
      return yeaftAutoRouteHelpers.sendYeaftAutoRouteMessage(this, payload);
    },
    handleYeaftSessionRouted(msg) {
      return yeaftAutoRouteHelpers.handleYeaftSessionRouted(this, msg, yeaftSessionIdentityKey);
    },
    handleYeaftAutoRouteError(msg) {
      return yeaftAutoRouteHelpers.handleYeaftAutoRouteError(this, msg);
    },
    clearPendingAutoRoutes(reason = 'cancelled') {
      yeaftAutoRouteHelpers.clearPendingAutoRoutes(this, reason);
    },

    cancelYeaftTask({ agentId = null, sessionId, taskId }) {
      const targetSessionId = typeof sessionId === 'string' ? sessionId.trim() : '';
      const targetTaskId = typeof taskId === 'string' ? taskId.trim() : '';
      const targetAgentId = resolveAgentIdForSession(this, targetSessionId, agentId);
      if (!targetAgentId || !targetSessionId || !targetTaskId) return false;
      this.yeaftStoppingTasksById = {
        ...this.yeaftStoppingTasksById,
        [taskStopKey(targetAgentId, targetSessionId, targetTaskId)]: true,
      };
      this.sendWsMessage({
        type: 'yeaft_task_cancel',
        agentId: targetAgentId,
        sessionId: targetSessionId,
        taskId: targetTaskId,
        clientRequestId: `task_cancel_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      });
      return true;
    },

    continueYeaftHistoryDelta(sessionId, agentId = null, afterSeq = null) {
      const targetSessionId = sessionId || null;
      const targetAgentId = resolveAgentIdForSession(this, targetSessionId, agentId);
      if (!targetAgentId || !targetSessionId || !Number.isFinite(afterSeq)) return false;
      const sessionKey = yeaftHistoryIdentityKey(targetAgentId, targetSessionId);
      const current = this.yeaftSessionHistoryState?.[sessionKey] || null;
      if (current?.loading || this.yeaftTurnDeleteHistoryBySession?.[sessionKey]?.needsReplay) return false;
      const historyRequest = this.beginYeaftHistoryLoad({
        agentId: targetAgentId,
        sessionId: targetSessionId,
        mode: 'delta',
        preserveLoaded: true,
        latestSeq: afterSeq,
      });
      if (!historyRequest) return false;
      this.yeaftSessionHistoryState = {
        ...this.yeaftSessionHistoryState,
        [sessionKey]: {
          ...this.yeaftSessionHistoryState[sessionKey],
          syncingAfterSeq: afterSeq,
        },
      };
      const payload = {
        type: 'yeaft_load_history',
        agentId: targetAgentId,
        sessionId: targetSessionId,
        requestId: historyRequest.requestId,
        afterSeq,
        maxRows: YEAFT_HISTORY_DELTA_ROWS,
        maxBytes: YEAFT_HISTORY_DELTA_BYTES,
        ...(typeof current?.streamId === 'string' ? { streamId: current.streamId } : {}),
        ...(Number.isFinite(current?.revision) ? { revision: current.revision } : {}),
      };
      if (!this.sendWsMessage(payload)) {
        failYeaftHistoryLoad(this, {
          agentId: targetAgentId,
          sessionId: targetSessionId,
          requestId: historyRequest.requestId,
          error: 'history_load_send_failed',
        });
        return false;
      }
      return true;
    },

    yeaftTurnDeleteTarget(message) {
      if (this.currentView !== 'yeaft' || this.yeaftConversationCovered || this.digitalPersonOpen || this.workCenterOpen || this.pluginCenterOpen) return null;
      const messageId = persistedYeaftUserMessageId(message);
      if (!messageId) return null;
      const { agentId, sessionId } = activeYeaftHistoryIdentity(this);
      if (!agentId || !sessionId || getSessionsStore()?.sessionById?.(sessionId, agentId)?.task
          || (message.sessionId ?? message.groupId) !== sessionId
          || (message.agentId && message.agentId !== agentId)) return null;
      const key = yeaftHistoryIdentityKey(agentId, sessionId);
      const { streamId, revision } = this.yeaftSessionHistoryState[key] || {};
      return { agentId, sessionId, messageId, streamId, revision,
        epoch: this.yeaftTurnDeleteHistoryBySession?.[key]?.epoch,
        ...yeaftTurnDeletionFence(this, useAuthStore()) };
    },

    yeaftTurnDeleteUnavailable(target) {
      const { agentId, sessionId } = target;
      const key = yeaftHistoryIdentityKey(agentId, sessionId);
      const agent = this.agents.find(agent => agent.id === agentId);
      if (this.yeaftSessionDeleteTurnSupported !== true || !Array.isArray(agent?.capabilities)
          || !agent.capabilities.includes('session_delete_turn')) return 'unsupported';
      if (this._yeaftTurnDeletePending[key]) return 'pending';
      if (this.connectionState !== 'connected' || !agent.online) return 'offline';
      if (this.yeaftTurnDeleteHistoryBySession?.[key]?.needsReplay
          || yeaftHistoryNeedsReconnectValidation(this, this.yeaftSessionHistoryState[key])) return 'refreshing';
      if (this.isYeaftSessionProcessing(sessionId, agentId)
          || this.sessionForkPendingKey === yeaftCatalogKey(agentId, sessionId)) return 'running';
      return null;
    },

    deleteYeaftSessionTurn(target) {
      const { agentId, sessionId, messageId } = target || {};
      const key = yeaftHistoryIdentityKey(agentId, sessionId);
      const conversationId = this.yeaftConversationIdsByAgent?.[agentId];
      const resident = this.messagesMap[conversationId]?.find(row =>
        (row?.sessionId ?? row?.groupId) === sessionId && persistedYeaftUserMessageId(row) === messageId);
      const current = resident && this.yeaftTurnDeleteTarget(resident);
      if (!current || current.agentId !== agentId || current.sessionId !== sessionId || !messageId
          || current.epoch !== target.epoch || current.streamId !== target.streamId || current.revision !== target.revision
          || !isYeaftTurnDeletionFenceCurrent(this, useAuthStore(), target)) {
        return Promise.resolve({ ok: false, errorCode: 'stale' });
      }
      const unavailable = this.yeaftTurnDeleteUnavailable(target);
      if (unavailable) return Promise.resolve({ ok: false, errorCode: unavailable });

      const requestId = `yeaft_delete_turn_${crypto.randomUUID()}`;
      return new Promise(resolve => {
        const pending = { ...target, requestId, resolve, timer: setTimeout(() => {
          if (settleYeaftTurnDeletion(this, pending, { ok: false, errorCode: 'unconfirmed' })
              && isYeaftTurnDeletionFenceCurrent(this, useAuthStore(), pending)) {
            this.invalidateYeaftDeletedTurn(pending);
          }
        }, YEAFT_DELETE_TURN_TIMEOUT_MS) };
        this._yeaftTurnDeletePending = { ...this._yeaftTurnDeletePending, [key]: pending };
        if (!this.sendWsMessage({ type: 'yeaft_session_delete_turn', agentId, sessionId, requestId, messageId })) {
          settleYeaftTurnDeletion(this, pending, { ok: false, errorCode: 'offline' });
        }
      });
    },

    handleYeaftTurnDeletion(msg) {
      const { agentId, sessionId } = msg;
      if (typeof agentId !== 'string' || !agentId || typeof sessionId !== 'string' || !sessionId
          || !isYeaftTurnDeletionFrameCurrent(msg, useAuthStore())) return;
      if (msg.type === 'yeaft_session_turn_deleted') {
        if (typeof msg.turnId !== 'string' || !msg.turnId) return;
        this.invalidateYeaftDeletedTurn(msg);
        return;
      }
      const key = yeaftHistoryIdentityKey(agentId, sessionId);
      const pending = this._yeaftTurnDeletePending[key];
      if (!pending || msg.requestId !== pending.requestId || typeof msg.ok !== 'boolean'
          || !isYeaftTurnDeletionFenceCurrent(this, useAuthStore(), pending)) return;
      if (msg.ok) this.invalidateYeaftDeletedTurn(msg);
      settleYeaftTurnDeletion(this, pending, { ok: msg.ok, errorCode: msg.errorCode,
        ...(msg.cleanupPending === true ? { cleanupPending: true } : {}) });
    },

    interruptYeaftTurnDeletions() {
      for (const [key, refresh] of Object.entries(this.yeaftTurnDeleteHistoryBySession || {})) {
        if (!refresh.needsReplay) continue;
        const { agentId, sessionId } = refresh;
        const requestId = this.yeaftSessionHistoryState[key]?.requestId;
        failYeaftHistoryLoad(this, { agentId, sessionId, requestId, error: 'history_load_send_failed' });
        this.dropYeaftInvalidatedTranscript(agentId, sessionId);
      }
      for (const pending of Object.values(this._yeaftTurnDeletePending || {})) {
        settleYeaftTurnDeletion(this, pending, { ok: false, errorCode: 'unconfirmed' });
        if (isYeaftTurnDeletionFenceCurrent(this, useAuthStore(), pending)) {
          this.invalidateYeaftDeletedTurn(pending, { reload: false });
        }
      }
    },

    retryYeaftFailedTurn({ agentId, sessionId, turnId, retryToken = null, mode = 'plain' } = {}) {
      return requestYeaftTurnRetry(this, { agentId, sessionId, turnId, retryToken, mode });
    },

    handleYeaftTurnRetryResult(msg) {
      return handleYeaftTurnRetryResult(this, msg);
    },

    handleYeaftThreadStatesSnapshot(msg) {
      return reconcileYeaftRetryableTurns(this, msg);
    },

    interruptYeaftTurnRetries() {
      interruptYeaftTurnRetries(this);
    },

    invalidateYeaftDeletedTurn({ agentId, sessionId, turnId }, { reload = true } = {}) {
      const key = yeaftHistoryIdentityKey(agentId, sessionId);
      const previous = this.yeaftTurnDeleteHistoryBySession?.[key];
      if (turnId && previous?.lastDeletedTurnId === turnId) return;
      const panel = this.yeaftDebugPanel;
      if (panel?.agentId === agentId && panel.sessionId === sessionId) this.closeYeaftDebugPanel();
      // Cached raw loops can contain the removed tool activity. Scope the
      // eviction through their sessions, including list responses in flight.
      const pendingDebug = this._yeaftDebugHistoryPending?.payload;
      if (pendingDebug?.agentId === agentId && (!pendingDebug.sessionId || pendingDebug.sessionId === sessionId)) {
        if (!panel?.open || panel.sessionId === sessionId) this.closeYeaftDebugPanel();
      }
      const debugTurns = this.yeaftDebugTurnsById || {};
      const staleDebugIds = new Set(Object.keys(debugTurns).filter(id => {
        const row = debugTurns[id];
        return row?.sessionId === sessionId && (!row.agentId || row.agentId === agentId);
      }));
      if (staleDebugIds.size) {
        this.yeaftDebugTurnsById = Object.fromEntries(Object.entries(debugTurns).filter(([id]) => !staleDebugIds.has(id)));
        this.yeaftDebugTurnOrder = this.yeaftDebugTurnOrder.filter(id => !staleDebugIds.has(id));
        this.yeaftDebugLoops = this.yeaftDebugLoops.filter(loop => !staleDebugIds.has(loop?.turnId));
      }
      const active = this.currentView === 'yeaft' && activeYeaftHistoryIdentity(this).sessionKey === key;
      // Inactive sessions drop cached rows immediately. Keep the active
      // projection until the replacement chunk so Vue can preserve anchors.
      const conversationId = this.yeaftConversationIdsByAgent?.[agentId];
      const residentTurns = new Set((this.messagesMap[conversationId] || []).flatMap(row => {
        const id = persistedYeaftUserMessageId(row);
        return id && (row.sessionId ?? row.groupId) === sessionId
          && !row._historyWindowDetached && !row._historyWindowPrefetched ? [row.userTurnId || id] : [];
      })).size;
      this.clearYeaftHistoryMemory({ agentId, sessionId, preserveLiveRows: true,
        preserveSessionOwner: true, preserveTranscript: true });
      this.clearYeaftSessionPreview(sessionId, agentId);
      this.yeaftTurnDeleteHistoryBySession = {
        ...this.yeaftTurnDeleteHistoryBySession,
        [key]: { agentId, sessionId, epoch: crypto.randomUUID(), lastDeletedTurnId: turnId || previous?.lastDeletedTurnId,
          needsReplay: true, replayLimit: Math.max(previous?.needsReplay ? previous.replayLimit : 0, Math.min(50, residentTurns + 1)) },
      };
      if (!active || !reload || !this.reloadYeaftMessages()) this.dropYeaftInvalidatedTranscript(agentId, sessionId);
    },

    dropYeaftInvalidatedTranscript(agentId, sessionId, conversationId = this.yeaftConversationIdsByAgent?.[agentId]
      || (this.currentAgent === agentId ? this.yeaftConversationId : null)) {
      if (!conversationId || !this.messagesMap[conversationId]) return;
      const now = this.messagesMap[conversationId];
      this.messagesMap = { ...this.messagesMap, [conversationId]: now.filter(row =>
        (row?.sessionId ?? row?.groupId) !== sessionId
        || (!isDurableYeaftHistoryRow(row) && (row.isStreaming || row.status === 'pending'
          || (row.type === 'user' && row.clientMessageId && row.clientMessageId === row.messageId)))) };
    },

    clearYeaftHistoryMemory({
      agentId = null,
      sessionId = null,
      preserveLiveRows = false,
      preserveSessionOwner = false,
      preserveTranscript = false,
      cacheOnly = false,
    } = {}) {
      const targetAgentId = agentId || null;
      const targetSessionId = sessionId || null;
      if (targetAgentId && targetSessionId && !cacheOnly && typeof window !== 'undefined') {
        discardReloadTail(useAuthStore().userId, targetAgentId, targetSessionId);
      }
      if (!preserveLiveRows && !cacheOnly) clearSessionTurns(this, targetAgentId, targetSessionId);
      if (!targetAgentId && !targetSessionId) {
        for (const pending of Object.values(this._yeaftTurnDeletePending || {})) {
          settleYeaftTurnDeletion(this, pending, { ok: false, errorCode: 'stale' });
        }
        this.yeaftTurnDeleteHistoryBySession = {};
        this.yeaftUnreadSessionKeys = {};
        this.clearYeaftSessionPreview();
        clearCosmosDismissedSignalsForScope(this);
      } else if (targetAgentId && targetSessionId && !preserveLiveRows && !cacheOnly) {
        this.clearYeaftSessionPreview(targetSessionId, targetAgentId);
        this.markYeaftSessionRead(targetSessionId, targetAgentId);
        clearCosmosDismissedSignalsForScope(this, { agentId: targetAgentId, sessionId: targetSessionId });
      }
      const sessionKey = targetAgentId && targetSessionId
        ? yeaftHistoryIdentityKey(targetAgentId, targetSessionId)
        : null;
      if (!preserveTranscript) {
        if (sessionKey) this.transcriptReadingPositions?.delete(`yeaft\u001f${sessionKey}`);
        else this.transcriptReadingPositions?.clear();
      }
      const remainingPendingWindows = {};
      for (const [pendingKey, pending] of Object.entries(this._yeaftHistoryWindowPendingByKey || {})) {
        const matches = !sessionKey
          || (pending?.agentId === targetAgentId && pending?.sessionId === targetSessionId);
        if (!matches) {
          remainingPendingWindows[pendingKey] = pending;
          continue;
        }
        clearTimeout(pending?.timeout);
        pending?.resolve?.(false);
      }
      this._yeaftHistoryWindowPendingByKey = remainingPendingWindows;
      const remainingPrefetches = {};
      for (const [prefetchKey, pending] of Object.entries(this._yeaftHistoryPrefetchBySession || {})) {
        if (sessionKey && prefetchKey !== sessionKey) {
          remainingPrefetches[prefetchKey] = pending;
          continue;
        }
        pending.cancelled = true;
        if (pending.idle && typeof globalThis.cancelIdleCallback === 'function') {
          globalThis.cancelIdleCallback(pending.handle);
        } else {
          clearTimeout(pending.handle);
        }
      }
      this._yeaftHistoryPrefetchBySession = remainingPrefetches;
      const remainingResultRefreshes = {};
      for (const [requestId, refresh] of Object.entries(this._yeaftHistoryResultRefreshByRequestId || {})) {
        const matches = !sessionKey
          || (refresh?.agentId === targetAgentId && refresh?.sessionId === targetSessionId);
        if (!matches) {
          remainingResultRefreshes[requestId] = refresh;
          continue;
        }
        clearTimeout(refresh?.timeout);
        refresh?.resolve?.(null);
      }
      this._yeaftHistoryResultRefreshByRequestId = remainingResultRefreshes;

      const scopedConversationId = targetAgentId
        ? this.yeaftConversationIdsByAgent?.[targetAgentId] || null
        : null;
      const conversationIds = sessionKey
        ? new Set([scopedConversationId || (targetAgentId === this.currentAgent ? this.yeaftConversationId : null)].filter(Boolean))
        : new Set(Object.values(this.yeaftConversationIdsByAgent || {}).filter(Boolean));
      if (!sessionKey && this.yeaftConversationId) conversationIds.add(this.yeaftConversationId);
      // A retained source is merged into the new bridge on foreground return.
      // Discard the same Session there too, or cleared rows can reappear.
      for (const [owner, promotion] of Object.entries(this._yeaftPendingConversationPromotions || {})) {
        if ((!sessionKey || owner === targetAgentId) && promotion.sourceConversationId) {
          conversationIds.add(promotion.sourceConversationId);
        }
      }
      const nextMessagesMap = { ...(this.messagesMap || {}) };
      for (const conversationId of conversationIds) {
        if (preserveTranscript || !Array.isArray(nextMessagesMap[conversationId])) continue;
        nextMessagesMap[conversationId] = sessionKey
          ? nextMessagesMap[conversationId].filter(row => {
              if ((row?.sessionId ?? row?.groupId ?? null) !== targetSessionId) return true;
              return preserveLiveRows && !isDurableYeaftHistoryRow(row);
            })
          : [];
      }
      this.messagesMap = nextMessagesMap;

      const clearMapKey = (source) => {
        if (!sessionKey) return {};
        const { [sessionKey]: _removed, ...remaining } = source || {};
        return remaining;
      };
      this.yeaftSessionHistoryState = clearMapKey(this.yeaftSessionHistoryState);
      this.yeaftHistoryCacheState = clearMapKey(this.yeaftHistoryCacheState);
      this.yeaftMessageWindowState = clearMapKey(this.yeaftMessageWindowState);
      this.yeaftHistoryFocusWindowBySession = clearMapKey(this.yeaftHistoryFocusWindowBySession);
      this.yeaftHistoryOutlineBySession = clearMapKey(this.yeaftHistoryOutlineBySession);
      if (sessionKey) {
        const outlineTimeout = this._yeaftHistoryOutlineTimeouts?.[sessionKey];
        if (outlineTimeout) clearTimeout(outlineTimeout);
        this._yeaftHistoryOutlineTimeouts = clearMapKey(this._yeaftHistoryOutlineTimeouts);
      } else {
        for (const timeout of Object.values(this._yeaftHistoryOutlineTimeouts || {})) {
          if (timeout) clearTimeout(timeout);
        }
        this._yeaftHistoryOutlineTimeouts = {};
      }
      const searchMatches = !sessionKey || (
        this.yeaftHistorySearchState?.agentId === targetAgentId
        && this.yeaftHistorySearchState?.sessionId === targetSessionId
      );
      if (searchMatches) {
        if (this._yeaftHistorySearchTimeout) clearTimeout(this._yeaftHistorySearchTimeout);
        this._yeaftHistorySearchTimeout = null;
        this.yeaftHistorySearchState = {
          requestId: null,
          agentId: null,
          sessionId: null,
          query: '',
          senderKey: '',
          loading: false,
          results: [],
          hasMore: false,
          nextBeforeSeq: null,
          nextCursor: null,
          error: null,
        };
      }
      this._yeaftHistoryRevealLeases = sessionKey
        ? Object.fromEntries(Object.entries(this._yeaftHistoryRevealLeases || {})
          .filter(([, lease]) => lease?.sessionKey !== sessionKey))
        : {};
      if (!sessionKey) {
        this.yeaftHasMoreHistory = false;
        this.yeaftLoadingMoreHistory = false;
        this.yeaftOldestLoadedSeq = null;
      }
      if (!preserveSessionOwner && targetSessionId
          && this.yeaftSessionAgentById?.[targetSessionId] === targetAgentId) {
        const { [targetSessionId]: _removed, ...remaining } = this.yeaftSessionAgentById;
        this.yeaftSessionAgentById = remaining;
      }
      this.syncActiveYeaftHistoryLoad();
    },

    getYeaftMessageWindowKey(sessionId = null, agentId = null) {
      const targetSessionId = sessionId || this.yeaftActiveSessionFilter || null;
      const targetAgentId = resolveAgentIdForSession(this, targetSessionId, agentId);
      return yeaftHistoryIdentityKey(targetAgentId, targetSessionId);
    },

    showLatestYeaftMessageWindow(sessionId = null, agentId = null) {
      const sessionKey = this.getYeaftMessageWindowKey(sessionId, agentId);
      if (!sessionKey || !this.yeaftHistoryFocusWindowBySession?.[sessionKey]) return false;
      const { [sessionKey]: _focused, ...remaining } = this.yeaftHistoryFocusWindowBySession;
      this.yeaftHistoryFocusWindowBySession = remaining;
      return true;
    },

    pruneYeaftMessageWindow(sessionId = null, agentId = null) {
      if (this.currentView !== 'yeaft') return;
      const sessionKey = this.getYeaftMessageWindowKey(sessionId, agentId);
      const revealProtected = Object.values(this._yeaftHistoryRevealLeases || {})
        .some(lease => lease?.sessionKey === sessionKey);
      if (revealProtected) return;
      this.yeaftMessageWindowState = {
        ...this.yeaftMessageWindowState,
        [sessionKey]: { visibleTurns: getDefaultYeaftVisibleTurns() },
      };
    },

    expandYeaftMessageWindow(sessionId = null, turns = getYeaftWindowLoadStepTurns(), agentId = null) {
      if (this.currentView !== 'yeaft') return;
      const sessionKey = this.getYeaftMessageWindowKey(sessionId, agentId);
      const current = this.yeaftMessageWindowState[sessionKey]?.visibleTurns
        || getDefaultYeaftVisibleTurns();
      const next = current + Math.max(1, Number.isFinite(turns) ? Math.floor(turns) : getYeaftWindowLoadStepTurns());
      this.yeaftMessageWindowState = {
        ...this.yeaftMessageWindowState,
        [sessionKey]: { visibleTurns: next },
      };
    },

    isYeaftMessageCached(sessionId, messageId, conversationId = null, agentId = null) {
      const targetSessionId = sessionId || this.yeaftActiveSessionFilter || null;
      const targetConversationId = conversationId
        || resolveYeaftConversationIdForSession(this, targetSessionId, agentId);
      if (!targetConversationId || !messageId) return false;
      return (this.messagesMap[targetConversationId] || []).some(message => (
        (!targetSessionId || (message?.sessionId ?? message?.groupId ?? null) === targetSessionId)
        && ((message?.id || message?.messageId) === messageId || message?.persistedMessageId === messageId)
      ));
    },

    revealYeaftMessage(sessionId, messageId, conversationId = null, agentId = null) {
      const targetSessionId = sessionId || this.yeaftActiveSessionFilter || null;
      const targetAgentId = resolveAgentIdForSession(this, targetSessionId, agentId);
      const targetConversationId = conversationId
        || resolveYeaftConversationIdForSession(this, targetSessionId, targetAgentId);
      if (!targetConversationId || !messageId) return false;
      const scoped = (this.messagesMap[targetConversationId] || []).filter((message) => {
        if (message?._historyWindowPrefetched === true) return false;
        if (!targetSessionId) return true;
        return (message?.sessionId ?? message?.groupId ?? null) === targetSessionId;
      });
      const targetIndex = scoped.findIndex(message => (
        (message?.id || message?.messageId) === messageId
        || message?.persistedMessageId === messageId
      ));
      let resolvedTargetIndex = targetIndex;
      if (resolvedTargetIndex < 0) {
        const prefetched = (this.messagesMap[targetConversationId] || []).find(message => (
          message?._historyWindowPrefetched === true
          && (message?.sessionId ?? message?.groupId ?? null) === targetSessionId
          && ((message?.id || message?.messageId) === messageId || message?.persistedMessageId === messageId)
        ));
        if (!prefetched) return false;
        prefetched._historyWindowPrefetched = false;
        scoped.push(prefetched);
        scoped.sort((left, right) => {
          const leftSeq = Number.isFinite(left?.seq) ? left.seq : null;
          const rightSeq = Number.isFinite(right?.seq) ? right.seq : null;
          if (leftSeq !== null && rightSeq !== null && leftSeq !== rightSeq) return leftSeq - rightSeq;
          if (leftSeq !== null && rightSeq === null) return -1;
          if (leftSeq === null && rightSeq !== null) return 1;
          return (left?.timestamp || 0) - (right?.timestamp || 0);
        });
        resolvedTargetIndex = scoped.indexOf(prefetched);
      }
      const target = scoped[resolvedTargetIndex];
      const windowKey = target?._historyWindowKey || null;
      const sessionKey = this.getYeaftMessageWindowKey(targetSessionId, targetAgentId);
      if (windowKey) {
        const focusedRows = (this.messagesMap[targetConversationId] || []).filter(message => (
          (message?.sessionId ?? message?.groupId ?? null) === targetSessionId
          && message?._historyWindowKey === windowKey
        ));
        const spans = buildYeaftMessageTurnSpans(focusedRows);
        if (spans.length === 0) return false;
        this.yeaftHistoryFocusWindowBySession = {
          ...(this.yeaftHistoryFocusWindowBySession || {}),
          [sessionKey]: { windowKey, messageId, conversationId: targetConversationId },
        };
        this.yeaftMessageWindowState = {
          ...this.yeaftMessageWindowState,
          [sessionKey]: { visibleTurns: getDefaultYeaftVisibleTurns() },
        };
        return true;
      }

      // Compatibility for already-resident contiguous history and synthetic
      // tool-only rows that predate explicit history-window metadata.
      const spans = buildYeaftMessageTurnSpans(scoped);
      const targetSpan = spans.findIndex(span => resolvedTargetIndex >= span.start && resolvedTargetIndex < span.end);
      if (targetSpan < 0) return false;
      const visibleTurns = Math.max(getDefaultYeaftVisibleTurns(), spans.length - targetSpan);
      this.yeaftMessageWindowState = {
        ...this.yeaftMessageWindowState,
        [sessionKey]: { visibleTurns },
      };
      return true;
    },

    getYeaftHistoryOutlineState(sessionId = null, agentId = null) {
      const targetSessionId = sessionId || this.yeaftActiveSessionFilter || null;
      const targetAgentId = resolveAgentIdForSession(this, targetSessionId, agentId);
      const key = yeaftHistoryIdentityKey(targetAgentId, targetSessionId);
      const base = this.yeaftHistoryOutlineBySession[key] || {
        requestId: null,
        agentId: targetAgentId,
        sessionId: targetSessionId,
        loading: false,
        results: [],
        hasMore: false,
        nextBeforeSeq: null,
        nextCursor: null,
        totalCount: null,
        loaded: false,
        retryAttempt: 0,
        error: null,
      };
      const conversationId = resolveYeaftConversationIdForSession(
        this,
        targetSessionId,
        targetAgentId,
      );
      const liveRows = conversationId ? (this.messagesMap[conversationId] || []) : [];
      const byId = new Map((base.results || []).map(result => [outlineResultIdentity(result), result]));
      let liveOnlyCount = 0;
      for (const row of liveRows) {
        if ((row?.sessionId ?? row?.groupId ?? null) !== targetSessionId) continue;
        const messageId = row.messageId || row.id;
        if (!messageId) continue;
        const optimisticUser = row.type === 'user'
          && !!row.clientMessageId
          && messageId === row.clientMessageId;
        const inFlightAssistant = row.type === 'assistant' && row.isStreaming === true;
        if (!optimisticUser && !inFlightAssistant) continue;
        const role = row.type;
        const turnId = row.turnId || row.threadId || messageId;
        const speakerVpId = row.speakerVpId || row.vpId || null;
        const identity = outlineResultIdentity({
          role,
          messageId,
          clientMessageId: row.clientMessageId,
          turnId,
          speakerVpId,
        });
        const existing = byId.get(identity);
        const raw = typeof row.content === 'string' ? row.content : '';
        const text = raw.replace(/\s+/g, ' ').trim();
        byId.set(identity, {
          ...existing,
          agentId: targetAgentId,
          sessionId: targetSessionId,
          messageId: Number.isFinite(existing?.seq) ? existing.messageId : messageId,
          ...(row.clientMessageId ? { clientMessageId: row.clientMessageId } : {}),
          turnId,
          role,
          speakerVpId: speakerVpId || existing?.speakerVpId || null,
          timestamp: row.timestamp || row.ts || existing?.timestamp || null,
          snippet: text.length > 180 ? `${text.slice(0, 180).trimEnd()}…` : (text || existing?.snippet || ''),
        });
        if (!existing) liveOnlyCount += 1;
      }
      const asTime = value => {
        const parsed = typeof value === 'number' ? value : Date.parse(value || '');
        return Number.isFinite(parsed) ? parsed : 0;
      };
      const results = Array.from(byId.values()).sort((a, b) => {
        if (Number.isFinite(a.seq) && Number.isFinite(b.seq)) return a.seq - b.seq;
        return asTime(a.timestamp) - asTime(b.timestamp);
      });
      return {
        ...base,
        results,
        totalCount: Number.isFinite(base.totalCount) ? base.totalCount + liveOnlyCount : base.totalCount,
      };
    },

    promoteYeaftHistoryOutlineRow(row, agentId = null) {
      const sessionId = row?.sessionId ?? row?.groupId ?? null;
      const key = yeaftHistoryIdentityKey(agentId, sessionId);
      const state = this.yeaftHistoryOutlineBySession[key];
      if (!sessionId || !agentId || !state?.loaded || state.loading) return false;
      const role = row?.type;
      if (role !== 'user' && role !== 'assistant') return false;
      const messageId = row.dbMessageId || row.messageId || row.id || null;
      const seq = parsePersistedMessageSeq(messageId);
      if (!messageId || !Number.isFinite(seq)) return false;
      const turnId = row.turnId || row.threadId || messageId;
      const speakerVpId = row.speakerVpId || row.vpId || null;
      const raw = typeof row.content === 'string' ? row.content : '';
      const text = raw.replace(/\s+/g, ' ').trim();
      const identity = outlineResultIdentity({
        role,
        messageId,
        clientMessageId: row.clientMessageId,
        turnId,
        speakerVpId,
      });
      const byId = new Map((state.results || []).map(result => [outlineResultIdentity(result), result]));
      const existing = byId.get(identity);
      byId.set(identity, {
        ...existing,
        agentId,
        sessionId,
        messageId,
        ...(row.clientMessageId ? { clientMessageId: row.clientMessageId } : {}),
        turnId,
        seq,
        role,
        speakerVpId,
        timestamp: row.timestamp || row.ts || existing?.timestamp || null,
        snippet: text.length > 180 ? `${text.slice(0, 180).trimEnd()}…` : (text || existing?.snippet || ''),
      });
      // Do not discard older pages the reader has opened when a live turn lands.
      const limit = Math.max(50, state.results?.length || 0);
      const ordered = Array.from(byId.values()).sort((a, b) => (a.seq || 0) - (b.seq || 0));
      const overflowed = ordered.length > limit;
      const results = ordered.slice(-limit);
      this.yeaftHistoryOutlineBySession = {
        ...this.yeaftHistoryOutlineBySession,
        [key]: {
          ...state,
          results,
          hasMore: state.hasMore || overflowed,
          nextCursor: overflowed ? null : state.nextCursor,
          nextBeforeSeq: overflowed && Number.isFinite(results[0]?.seq)
            ? results[0].seq
            : state.nextBeforeSeq,
          totalCount: Number.isFinite(state.totalCount) && !existing ? state.totalCount + 1 : state.totalCount,
        },
      };
      return true;
    },

    promoteCompletedYeaftHistoryOutline(conversationId, turnId = null, agentId = null) {
      const rows = this.messagesMap[conversationId] || [];
      let anchor = null;
      const textParts = [];
      for (let i = rows.length - 1; i >= 0; i--) {
        const row = rows[i];
        if (row?.type === 'user') break;
        if (turnId && row?.turnId && row.turnId !== turnId) continue;
        if (row?.type !== 'assistant') continue;
        const text = typeof row.content === 'string' ? row.content.replace(/\s+/g, ' ').trim() : '';
        if (!anchor) anchor = row;
        else if (!String(anchor.content || '').trim() && text) anchor = row;
        if (text) textParts.unshift(text);
      }
      if (!anchor) return false;
      return this.promoteYeaftHistoryOutlineRow(
        { ...anchor, content: textParts.join(' ') },
        agentId,
      );
    },

    invalidateYeaftHistoryOutline(sessionId, agentId = null) {
      const key = yeaftHistoryIdentityKey(agentId, sessionId);
      const state = this.yeaftHistoryOutlineBySession[key];
      if (!sessionId || !agentId || !state) return false;
      if (state.loading) {
        this.yeaftHistoryOutlineBySession = {
          ...this.yeaftHistoryOutlineBySession,
          [key]: { ...state, refreshPending: true },
        };
        return true;
      }
      this.yeaftHistoryOutlineBySession = {
        ...this.yeaftHistoryOutlineBySession,
        [key]: { ...state, loaded: false, refreshPending: false },
      };
      const activeAgentId = resolveAgentIdForSession(this, sessionId);
      if (this.currentView === 'yeaft'
        && this.yeaftActiveSessionFilter === sessionId
        && activeAgentId === agentId) {
        return this.loadYeaftHistoryOutline({
          force: true,
          targetSessionId: sessionId,
          targetAgentId: agentId,
        });
      }
      return true;
    },

    loadYeaftHistoryOutline({
      append = false,
      force = false,
      targetSessionId = null,
      targetAgentId = null,
      retryAttempt = 0,
    } = {}) {
      if (this.currentView !== 'yeaft' && !targetSessionId) return false;
      const sessionId = targetSessionId || this.yeaftActiveSessionFilter || null;
      const agentId = targetAgentId || resolveAgentIdForSession(this, sessionId);
      if (!sessionId || !agentId) return false;
      const key = yeaftHistoryIdentityKey(agentId, sessionId);
      if (this.yeaftTurnDeleteHistoryBySession?.[key]?.needsReplay) return false;
      const previous = this.getYeaftHistoryOutlineState(sessionId, agentId);
      if (!append && previous.loaded && !force) return true;
      if (append && (!previous.hasMore || !Number.isFinite(previous.nextBeforeSeq))) return false;
      if (previous.loading) return false;
      if (!agentHasCapability(this, agentId, 'session_history_outline')) {
        this.yeaftHistoryOutlineBySession = {
          ...this.yeaftHistoryOutlineBySession,
          [key]: { ...previous, error: 'unsupported', loading: false },
        };
        return false;
      }

      const requestId = `history_outline_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const nextState = {
        ...previous,
        requestId,
        agentId,
        sessionId,
        loading: true,
        requestAppend: append,
        refreshPending: false,
        retryAttempt,
        error: null,
      };
      this.yeaftHistoryOutlineBySession = { ...this.yeaftHistoryOutlineBySession, [key]: nextState };
      const previousTimeout = this._yeaftHistoryOutlineTimeouts[key];
      if (previousTimeout) clearTimeout(previousTimeout);
      const timeout = setTimeout(() => {
        const current = this.yeaftHistoryOutlineBySession[key];
        if (current?.requestId !== requestId) return;
        const nextTimeouts = { ...this._yeaftHistoryOutlineTimeouts };
        delete nextTimeouts[key];
        this._yeaftHistoryOutlineTimeouts = nextTimeouts;
        const refreshPending = current.refreshPending === true;
        this.yeaftHistoryOutlineBySession = {
          ...this.yeaftHistoryOutlineBySession,
          [key]: {
            ...current,
            requestId: null,
            loading: false,
            requestAppend: false,
            loaded: refreshPending ? false : current.loaded,
            refreshPending: false,
            error: refreshPending ? null : 'timeout',
          },
        };
        if (refreshPending) {
          this.loadYeaftHistoryOutline({
            force: true,
            targetSessionId: sessionId,
            targetAgentId: agentId,
          });
        }
      }, 10000);
      this._yeaftHistoryOutlineTimeouts = { ...this._yeaftHistoryOutlineTimeouts, [key]: timeout };
      const perfTraceId = createPerfTraceId();
      const payload = {
        type: 'yeaft_load_history_outline',
        agentId,
        sessionId,
        requestId,
        perfTraceId,
        limit: 50,
        ...(append && previous.nextCursor ? { cursor: previous.nextCursor } : {}),
        ...(append && !previous.nextCursor && Number.isFinite(previous.nextBeforeSeq)
          ? { beforeSeq: previous.nextBeforeSeq }
          : {}),
      };
      recordPerfTrace(this, {
        traceId: perfTraceId,
        phase: 'history_outline.request_send',
        agentId,
        sessionId,
        messageType: payload.type,
        bytes: JSON.stringify(payload).length,
        detail: { append, limit: payload.limit },
      });
      this.sendWsMessage(payload);
      return true;
    },

    handleYeaftHistoryOutline(msg) {
      if (!msg?.agentId || !msg?.sessionId) return false;
      const anchor = this._yeaftHistoryResultRefreshByRequestId?.[msg.requestId];
      if (anchor?.source === 'exact-anchor') {
        if (msg.agentId !== anchor.agentId || msg.sessionId !== anchor.sessionId) return false;
        const result = !msg.error && Array.isArray(msg.results)
          ? msg.results.find(row => row?.messageId === anchor.messageId && row.seq === anchor.seq) : null;
        anchor.resolve(result ? { ...result, agentId: msg.agentId, sessionId: msg.sessionId } : null);
        return true;
      }
      const key = yeaftHistoryIdentityKey(msg.agentId, msg.sessionId);
      const state = this.yeaftHistoryOutlineBySession[key];
      if (!state || msg.requestId !== state.requestId) return false;
      const timeout = this._yeaftHistoryOutlineTimeouts[key];
      if (timeout) clearTimeout(timeout);
      const nextTimeouts = { ...this._yeaftHistoryOutlineTimeouts };
      delete nextTimeouts[key];
      this._yeaftHistoryOutlineTimeouts = nextTimeouts;
      const retryAttempt = Number.isInteger(state.retryAttempt) ? state.retryAttempt : 0;
      if (YEAFT_HISTORY_OUTLINE_RETRYABLE_ERRORS.has(msg.error)
        && retryAttempt < YEAFT_HISTORY_OUTLINE_RETRY_DELAYS_MS.length) {
        const delay = YEAFT_HISTORY_OUTLINE_RETRY_DELAYS_MS[retryAttempt];
        const nextTimeout = setTimeout(() => {
          const current = this.yeaftHistoryOutlineBySession[key];
          if (current?.requestId !== msg.requestId || current.loading !== true) return;
          const nextRetryTimeouts = { ...this._yeaftHistoryOutlineTimeouts };
          delete nextRetryTimeouts[key];
          this._yeaftHistoryOutlineTimeouts = nextRetryTimeouts;
          const refreshPending = current.refreshPending === true;
          this.yeaftHistoryOutlineBySession = {
            ...this.yeaftHistoryOutlineBySession,
            [key]: {
              ...current,
              requestId: null,
              loading: false,
              refreshPending: false,
            },
          };
          this.loadYeaftHistoryOutline({
            // A durable mutation during backoff invalidates the old append cursor.
            // Restart from the newest page instead of letting the retry clear the
            // pending refresh and leave the outline stale.
            append: refreshPending ? false : state.requestAppend === true,
            force: true,
            targetSessionId: msg.sessionId,
            targetAgentId: msg.agentId,
            retryAttempt: retryAttempt + 1,
          });
        }, delay);
        this._yeaftHistoryOutlineTimeouts = {
          ...this._yeaftHistoryOutlineTimeouts,
          [key]: nextTimeout,
        };
        return true;
      }
      const incoming = Array.isArray(msg.results)
        ? msg.results.map(result => ({ ...result, agentId: msg.agentId, sessionId: msg.sessionId }))
        : [];
      const sourceResults = state.requestAppend ? [...(state.results || []), ...incoming] : incoming;
      const byId = new Map(sourceResults
        .filter(result => result?.messageId)
        .map(result => [outlineResultIdentity(result), result]));
      const results = Array.from(byId.values()).sort((a, b) => (a.seq || 0) - (b.seq || 0));
      const refreshPending = state.refreshPending === true;
      this.yeaftHistoryOutlineBySession = {
        ...this.yeaftHistoryOutlineBySession,
        [key]: {
          ...state,
          requestId: null,
          loading: false,
          requestAppend: false,
          refreshPending: false,
          loaded: refreshPending ? false : !msg.error,
          results,
          hasMore: !!msg.hasMore,
          nextBeforeSeq: Number.isFinite(msg.nextBeforeSeq) ? msg.nextBeforeSeq : null,
          nextCursor: msg.nextCursor && typeof msg.nextCursor === 'object' ? msg.nextCursor : null,
          totalCount: Number.isFinite(msg.totalCount) ? msg.totalCount : state.totalCount,
          error: refreshPending ? null : (msg.error || null),
        },
      };
      const resultRefresh = this._yeaftHistoryResultRefreshByRequestId?.[msg.requestId];
      if (resultRefresh?.source === 'outline') {
        clearTimeout(resultRefresh.timeout);
        const { [msg.requestId]: _resolved, ...rest } = this._yeaftHistoryResultRefreshByRequestId;
        this._yeaftHistoryResultRefreshByRequestId = rest;
        const refreshed = results.find(candidate => (
          (resultRefresh.messageId && candidate?.messageId === resultRefresh.messageId)
          || (resultRefresh.entryId && candidate?.entryId === resultRefresh.entryId)
        ));
        resultRefresh.resolve(refreshed || null);
      }
      if (refreshPending) {
        this.loadYeaftHistoryOutline({
          force: true,
          targetSessionId: msg.sessionId,
          targetAgentId: msg.agentId,
        });
      }
      return true;
    },

    searchYeaftHistory(query, { append = false, senderKey = '' } = {}) {
      if (this.currentView !== 'yeaft') return false;
      const normalized = typeof query === 'string' ? query.trim() : '';
      const normalizedSenderKey = typeof senderKey === 'string' && (senderKey === 'user' || senderKey.startsWith('vp:'))
        ? senderKey.slice(0, 103)
        : '';
      const sessionId = this.yeaftActiveSessionFilter || null;
      const agentId = resolveAgentIdForSession(this, sessionId);
      if (this.yeaftTurnDeleteHistoryBySession?.[yeaftHistoryIdentityKey(agentId, sessionId)]?.needsReplay) return false;
      if (this._yeaftHistorySearchTimeout) {
        clearTimeout(this._yeaftHistorySearchTimeout);
        this._yeaftHistorySearchTimeout = null;
      }
      if (!sessionId || !agentId || (Array.from(normalized).length < 1 && !normalizedSenderKey)) {
        this.yeaftHistorySearchState = {
          requestId: null,
          agentId,
          sessionId,
          query: normalized,
          senderKey: normalizedSenderKey,
          loading: false,
          results: [],
          hasMore: false,
          nextBeforeSeq: null,
          nextCursor: null,
          error: null,
        };
        return false;
      }

      const previous = this.yeaftHistorySearchState || {};
      if (!agentHasCapability(this, agentId, 'session_history_search')) {
        this.yeaftHistorySearchState = {
          requestId: null,
          agentId,
          sessionId,
          query: normalized,
          senderKey: normalizedSenderKey,
          loading: false,
          results: [],
          hasMore: false,
          nextBeforeSeq: null,
          nextCursor: null,
          error: 'unsupported',
        };
        return false;
      }

      const requestId = `history_search_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      this.yeaftHistorySearchState = {
        requestId,
        agentId,
        sessionId,
        query: normalized,
        senderKey: normalizedSenderKey,
        loading: true,
        results: append && previous.query === normalized && previous.senderKey === normalizedSenderKey ? previous.results : [],
        hasMore: false,
        nextBeforeSeq: append && previous.query === normalized && previous.senderKey === normalizedSenderKey
          ? previous.nextBeforeSeq
          : null,
        nextCursor: append && previous.query === normalized && previous.senderKey === normalizedSenderKey
          ? previous.nextCursor || null
          : null,
        error: null,
      };
      this._yeaftHistorySearchTimeout = setTimeout(() => {
        if (this.yeaftHistorySearchState?.requestId !== requestId) return;
        this._yeaftHistorySearchTimeout = null;
        this.yeaftHistorySearchState = {
          ...this.yeaftHistorySearchState,
          loading: false,
          error: 'timeout',
        };
      }, 10000);
      const perfTraceId = createPerfTraceId();
      const payload = {
        type: 'yeaft_search_history',
        agentId,
        sessionId,
        requestId,
        perfTraceId,
        query: normalized,
        senderKey: normalizedSenderKey,
        limit: 20,
        ...(append
          && previous.query === normalized
          && previous.senderKey === normalizedSenderKey
          && previous.nextCursor
          ? { cursor: previous.nextCursor }
          : {}),
        ...(append
          && previous.query === normalized
          && previous.senderKey === normalizedSenderKey
          && !previous.nextCursor
          && Number.isFinite(previous.nextBeforeSeq)
          ? { beforeSeq: previous.nextBeforeSeq }
          : {}),
      };
      recordPerfTrace(this, {
        traceId: perfTraceId,
        phase: 'history_search.request_send',
        agentId,
        sessionId,
        messageType: payload.type,
        bytes: JSON.stringify(payload).length,
        detail: {
          append,
          limit: payload.limit,
          queryLength: Array.from(normalized).length,
          senderFilter: !!normalizedSenderKey,
        },
      });
      this.sendWsMessage(payload);
      return true;
    },

    handleYeaftHistorySearchResult(msg) {
      const state = this.yeaftHistorySearchState || {};
      if (!msg || msg.requestId !== state.requestId) return false;
      if (msg.agentId !== state.agentId || msg.sessionId !== state.sessionId || msg.query !== state.query || (msg.senderKey || '') !== state.senderKey) return false;
      if (this._yeaftHistorySearchTimeout) {
        clearTimeout(this._yeaftHistorySearchTimeout);
        this._yeaftHistorySearchTimeout = null;
      }
      const incoming = Array.isArray(msg.results)
        ? msg.results.map(result => ({ ...result, agentId: msg.agentId, sessionId: msg.sessionId }))
        : [];
      const byId = new Map((state.results || []).map(result => [yeaftHistoryResultIdentity(result), result]));
      for (const result of incoming) {
        if (result?.entryId || result?.messageId) byId.set(yeaftHistoryResultIdentity(result), result);
      }
      const results = Array.from(byId.values());
      this.yeaftHistorySearchState = {
        ...state,
        loading: false,
        results,
        hasMore: !!msg.hasMore,
        nextBeforeSeq: Number.isFinite(msg.nextBeforeSeq) ? msg.nextBeforeSeq : null,
        nextCursor: msg.nextCursor && typeof msg.nextCursor === 'object' ? msg.nextCursor : null,
        error: msg.error || null,
      };
      const refresh = this._yeaftHistoryResultRefreshByRequestId?.[msg.requestId];
      if (refresh) {
        clearTimeout(refresh.timeout);
        const { [msg.requestId]: _resolved, ...rest } = this._yeaftHistoryResultRefreshByRequestId;
        this._yeaftHistoryResultRefreshByRequestId = rest;
        const refreshed = results.find(candidate => (
          (refresh.messageId && candidate?.messageId === refresh.messageId)
          || (refresh.entryId && candidate?.entryId === refresh.entryId)
        ));
        refresh.resolve(refreshed || null);
      }
      return true;
    },

    locateYeaftHistoryAnchor({ agentId, sessionId, messageId }) {
      const seq = /^m\d+$/.test(messageId) ? Number(messageId.slice(1)) : null;
      if (!agentId || !sessionId || !Number.isSafeInteger(seq) || !Number.isSafeInteger(seq + 1)) return Promise.resolve(null);
      const requestId = `history_anchor_${createPerfTraceId()}`;
      return new Promise(resolve => {
        const finish = (result) => {
          clearTimeout(timeout);
          const { [requestId]: _finished, ...rest } = this._yeaftHistoryResultRefreshByRequestId;
          this._yeaftHistoryResultRefreshByRequestId = rest;
          resolve(result);
        };
        const timeout = setTimeout(() => finish(null), 5000);
        this._yeaftHistoryResultRefreshByRequestId = {
          ...this._yeaftHistoryResultRefreshByRequestId,
          [requestId]: { source: 'exact-anchor', agentId, sessionId, messageId, seq, resolve: finish, timeout },
        };
        // The history-window endpoint validates a full index locator. A small
        // outline page bounded by the row's sequence obtains it without a text search.
        if (this.sendWsMessage({ type: 'yeaft_load_history_outline', requestId, agentId, sessionId,
          beforeSeq: seq + 1, limit: 8 }) === false) finish(null);
      });
    },

    reloadYeaftHistoryResult(result) {
      const sessionId = result?.sessionId || null;
      const agentId = result?.agentId || null;
      const state = this.yeaftHistorySearchState || {};
      const searchMatches = state.agentId === agentId
        && state.sessionId === sessionId
        && (Array.from(String(state.query || '').trim()).length > 0 || !!state.senderKey);
      const useSearch = searchMatches;
      if (!sessionId || !agentId) return Promise.resolve(null);
      const query = useSearch ? (state.query || '') : '';
      const senderKey = useSearch ? (state.senderKey || '') : '';
      let requestId = null;
      let started = false;
      if (useSearch) {
        started = this.searchYeaftHistory(query, { senderKey });
        requestId = this.yeaftHistorySearchState?.requestId || null;
      } else {
        const outlineKey = yeaftHistoryIdentityKey(agentId, sessionId);
        const outlineState = this.yeaftHistoryOutlineBySession?.[outlineKey] || null;
        // A newest-page outline refresh already in flight is itself a valid
        // relocation source. Bind this bounded waiter to its exact request
        // instead of treating the outline loading guard as a permanent miss.
        if (outlineState?.loading === true
          && outlineState.requestAppend !== true
          && outlineState.requestId) {
          started = true;
          requestId = outlineState.requestId;
        } else {
          started = this.loadYeaftHistoryOutline({
            force: true,
            targetSessionId: sessionId,
            targetAgentId: agentId,
          });
          requestId = this.yeaftHistoryOutlineBySession?.[outlineKey]?.requestId || null;
        }
      }
      if (!started || !requestId) return Promise.resolve(null);
      return new Promise((resolve) => {
        const timeout = setTimeout(() => {
          const current = this._yeaftHistoryResultRefreshByRequestId?.[requestId];
          if (current?.resolve !== resolve) return;
          const { [requestId]: _expired, ...rest } = this._yeaftHistoryResultRefreshByRequestId;
          this._yeaftHistoryResultRefreshByRequestId = rest;
          resolve(null);
        }, 10000);
        this._yeaftHistoryResultRefreshByRequestId = {
          ...(this._yeaftHistoryResultRefreshByRequestId || {}),
          [requestId]: {
            agentId,
            sessionId,
            query,
            senderKey,
            source: useSearch ? 'search' : 'outline',
            messageId: result?.messageId || null,
            entryId: result?.entryId || null,
            resolve,
            timeout,
          },
        };
      });
    },

    async loadYeaftHistoryWindow(result, options) {
      const response = await this.requestYeaftHistoryWindow(result, options);
      return response.loaded;
    },

    // Pinia wraps action promises. Carry the error in the resolved value, not
    // on the Promise object, while keeping the public prefetch API boolean.
    async requestYeaftHistoryWindow(result, { validateCached = false, lease = null } = {}) {
      const sessionId = result?.sessionId || this.yeaftActiveSessionFilter || null;
      const agentId = result?.agentId || resolveAgentIdForSession(this, sessionId);
      const resultId = yeaftHistoryResultIdentity(result);
      if (this.yeaftTurnDeleteHistoryBySession?.[yeaftHistoryIdentityKey(agentId, sessionId)]?.needsReplay) return { loaded: false };
      if (!sessionId || !agentId || !result?.entryId
        || !Number.isFinite(result.indexGeneration)
        || !Number.isFinite(result.entryStartSeq)
        || !result?.messageId
        || !Number.isFinite(result.seq)) return { loaded: false };
      const conversationId = resolveYeaftConversationIdForSession(this, sessionId, agentId);
      const validatedCacheHit = (this.messagesMap[conversationId] || []).some(row => (
        (row?.sessionId ?? row?.groupId ?? null) === sessionId
        && row?.historyEntryId === result.entryId
        && row?.historyIndexGeneration === result.indexGeneration
      ));
      if (validatedCacheHit && !validateCached) return { loaded: true };

      const pendingKey = yeaftHistoryIdentityKey(
        agentId,
        `${sessionId}:${resultId}:generation:${result.indexGeneration}${validateCached ? ':reveal' : ''}`,
      );
      const pendingByKey = this._yeaftHistoryWindowPendingByKey || {};
      if (pendingByKey[pendingKey]?.promise) {
        if (lease) pendingByKey[pendingKey].lease = lease;
        return pendingByKey[pendingKey].promise;
      }

      const requestId = `history_window_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      let resolvePending = null;
      const promise = new Promise(resolve => {
        resolvePending = (loaded, error = null) => resolve({ loaded, error });
      });
      const timeout = setTimeout(() => {
        const current = this._yeaftHistoryWindowPendingByKey?.[pendingKey];
        if (current?.requestId !== requestId) return;
        const { [pendingKey]: _expired, ...rest } = this._yeaftHistoryWindowPendingByKey;
        this._yeaftHistoryWindowPendingByKey = rest;
        resolvePending(false);
      }, 10000);
      this._yeaftHistoryWindowPendingByKey = {
        ...pendingByKey,
        [pendingKey]: {
          requestId,
          agentId,
          sessionId,
          entryId: result.entryId || null,
          indexGeneration: Number.isFinite(result.indexGeneration) ? result.indexGeneration : null,
          entryStartSeq: Number.isFinite(result.entryStartSeq) ? result.entryStartSeq : null,
          resultId,
          messageId: result.messageId,
          prefetch: !validateCached,
          validateCached: !!validateCached,
          lease,
          resolve: resolvePending,
          timeout,
          promise,
        },
      };
      this.sendWsMessage({
        type: 'yeaft_load_history_window',
        agentId,
        sessionId,
        requestId,
        prefetch: !validateCached,
        ...(result.entryId ? { entryId: result.entryId } : {}),
        ...(Number.isFinite(result.indexGeneration) ? { indexGeneration: result.indexGeneration } : {}),
        ...(Number.isFinite(result.entryStartSeq) ? { entryStartSeq: result.entryStartSeq } : {}),
        anchorMessageId: result.messageId,
        anchorSeq: result.seq,
        beforeTurns: 5,
        afterTurns: 5,
        maxRows: 200,
        maxBytes: 512 * 1024,
      });
      return promise;
    },

    beginYeaftHistoryReveal(result) {
      const sessionId = result?.sessionId || null;
      const agentId = result?.agentId || null;
      const conversationId = resolveYeaftConversationIdForSession(this, sessionId, agentId);
      if (!sessionId || !agentId || !conversationId) return null;
      const sessionKey = yeaftHistoryIdentityKey(agentId, sessionId);
      const key = `${sessionKey}\u001f${conversationId}`;
      const token = ++this._yeaftHistoryRevealSequence;
      const lease = { key, token, sessionKey, agentId, sessionId, conversationId };
      this._yeaftHistoryRevealLeases = {
        ...(this._yeaftHistoryRevealLeases || {}),
        [key]: lease,
      };
      return lease;
    },

    finishYeaftHistoryReveal(lease) {
      if (!lease?.key || !Number.isFinite(lease.token)) return false;
      const current = this._yeaftHistoryRevealLeases?.[lease.key];
      if (current?.token !== lease.token) return false;
      const { [lease.key]: _finished, ...remaining } = this._yeaftHistoryRevealLeases;
      this._yeaftHistoryRevealLeases = remaining;
      return true;
    },

    async revealYeaftHistoryResult(result, revealLease = null) {
      const ownsLease = !revealLease;
      const lease = revealLease || this.beginYeaftHistoryReveal(result);
      const sessionId = result?.sessionId || null;
      const agentId = result?.agentId || null;
      const conversationId = resolveYeaftConversationIdForSession(this, sessionId, agentId);
      if (!lease || !sessionId || !agentId || !conversationId || !result?.messageId) {
        this.finishYeaftHistoryReveal(lease);
        return false;
      }

      let revealResult = result;
      let windowLoad = await this.requestYeaftHistoryWindow(revealResult, { validateCached: true, lease });
      if (!windowLoad.loaded && windowLoad.error === 'stale_result') {
        const refreshed = revealResult.role === 'user'
          ? await this.locateYeaftHistoryAnchor(revealResult) : await this.reloadYeaftHistoryResult(revealResult);
        if (this._yeaftHistoryRevealLeases?.[lease.key]?.token !== lease.token) return false;
        if (refreshed) {
          revealResult = refreshed;
          windowLoad = await this.requestYeaftHistoryWindow(revealResult, { validateCached: true, lease });
        }
      }
      if (this._yeaftHistoryRevealLeases?.[lease.key]?.token !== lease.token) return false;
      if (!windowLoad.loaded) {
        const error = windowLoad.error;
        if (error === 'history_payload_too_large' || error === 'history_delivery_failed') {
          const search = this.yeaftHistorySearchState;
          if (search?.agentId === agentId && search?.sessionId === sessionId && (search.query || search.senderKey)) {
            this.yeaftHistorySearchState = { ...search, error };
          } else {
            const outline = this.yeaftHistoryOutlineBySession?.[lease.sessionKey];
            if (outline) this.yeaftHistoryOutlineBySession = {
              ...this.yeaftHistoryOutlineBySession, [lease.sessionKey]: { ...outline, error },
            };
          }
        }
        this.finishYeaftHistoryReveal(lease);
        return false;
      }
      // A window response can settle after the reader changes Agent or Session.
      // Keep the click bound to the transcript that initiated it rather than
      // expanding an unrelated current view with the same Session id.
      if (this.currentView !== 'yeaft'
        || this.yeaftActiveSessionFilter !== sessionId
        || resolveAgentIdForSession(this, sessionId) !== agentId
        || resolveYeaftConversationIdForSession(this, sessionId, agentId) !== conversationId) {
        this.finishYeaftHistoryReveal(lease);
        return false;
      }
      const revealed = this.revealYeaftMessage(sessionId, revealResult.messageId, conversationId, agentId);
      if (!revealed || ownsLease) this.finishYeaftHistoryReveal(lease);
      return revealed;
    },

    pendingYeaftHistoryWindow(msg) {
      const pendingEntries = Object.entries(this._yeaftHistoryWindowPendingByKey || {});
      const match = pendingEntries.find(([, pending]) => pending?.requestId === msg?.requestId);
      if (!match) return null;
      const [pendingKey, pending] = match;
      if (msg.agentId !== pending.agentId || msg.sessionId !== pending.sessionId) return null;
      if (msg.entryId && pending.entryId && msg.entryId !== pending.entryId) return null;
      if (Number.isFinite(msg.indexGeneration)
        && Number.isFinite(pending.indexGeneration)
        && msg.indexGeneration !== pending.indexGeneration) return null;
      return { pendingKey, pending };
    },

    handleYeaftHistoryWindow(msg, conversationId = null) {
      const match = this.pendingYeaftHistoryWindow(msg);
      if (!match) return false;
      const { pendingKey, pending } = match;
      // A validateCached click intentionally promotes a prior hover-prefetched
      // island into the focused contiguous window. Preserve cache-only semantics
      // only for the original prefetch response, not for this validation request.
      if (pending.prefetch === true && msg.prefetch !== true && pending.validateCached !== true) msg.prefetch = true;
      clearTimeout(pending.timeout);
      const { [pendingKey]: _settled, ...rest } = this._yeaftHistoryWindowPendingByKey;
      this._yeaftHistoryWindowPendingByKey = rest;
      // The merge handler passes the exact conversation it updated. Validate
      // that same cache so agent/session switches cannot make a successful wire
      // response look navigable in the wrong transcript. Rendering expands only
      // on click; hover prefetch must not move the reader's current position.
      const loaded = !msg.error
        && !!conversationId
        && this.isYeaftMessageCached(pending.sessionId, pending.messageId, conversationId, pending.agentId);
      pending.resolve(!!loaded, msg.error || null);
      return !!loaded;
    },

    // ─── Yeaft Session creation ────────────────────────────────
    // Ordinary Sessions select a scene. Scheduled tasks and pre-scene
    // clients retain the legacy roster contract.
    createYeaftSession({ displayName, vpIds, defaultVpId, workDir, agentId, task, config, sceneId } = {}) {
      if (task !== undefined) {
        const rejection = scheduledTaskHelpers.scheduledTaskRequestError(this, agentId, 'create', task);
        if (rejection) return Promise.resolve(rejection);
      }
      const roster = Array.isArray(vpIds) ? vpIds.slice() : [];
      // Caller may pin the default VP (e.g. SessionCreateModal's star button).
      // Fall back to the first roster member when omitted or invalid so the
      // agent never receives a default outside the roster.
      const resolvedDefault = (defaultVpId && roster.includes(defaultVpId))
        ? defaultVpId
        : (roster[0] || null);
      const trimmed = (displayName || '').trim();
      const trimmedWorkDir = (workDir || '').trim();
      let payload = { roster, defaultVpId: resolvedDefault };
      if (sceneId !== undefined) {
        if (agentHasCapability(this, agentId || this.currentAgent, 'session_scenes')) {
          payload = { sceneId };
        } else if (sceneId !== 'general') {
          return Promise.resolve({ ok: false, error: { code: 'session_scenes_unsupported' } });
        }
        // General remains usable against a pre-scene Agent via its original
        // default Session creation path. Never silently discard a specialty.
      }
      if (trimmed) payload.name = trimmed;
      if (trimmedWorkDir) payload.workDir = trimmedWorkDir;
      if (task !== undefined) payload.task = task;
      if (config && typeof config === 'object') payload.config = config;
      return this.sessionCrudRequest('create', payload, { agentId });
    },
    updateScheduledTask(options) { return scheduledTaskHelpers.updateScheduledTask(this, options); },
    runScheduledTask(options) { return scheduledTaskHelpers.runScheduledTask(this, options); },
    openScheduledTaskNotification(item) { return scheduledTaskHelpers.openScheduledTaskNotification(this, item); },
    dismissScheduledTaskNotification(id) { return scheduledTaskHelpers.dismissScheduledTaskNotification(this, id); },
    bindScheduledTaskNotificationOwner(ownerId) { scheduledTaskHelpers.bindScheduledTaskNotificationOwner(this, ownerId); },
    markVisibleScheduledTaskSessionRead() {
      const route = this.activeSessionRoute;
      if (!scheduledTaskHelpers.isScheduledTaskSessionVisible(this, route?.sessionId, route?.agentId)) return false;
      const readUnread = this.markYeaftSessionRead(route.sessionId, route.agentId);
      const readTasks = scheduledTaskHelpers.markScheduledTaskSessionRead(this, route.sessionId, route.agentId,
        getSessionsStore()?.sessionById?.(route.sessionId, route.agentId)?.task?.lastRun);
      return readTasks || readUnread;
    },
    handleYeaftOutput(msg) {
      if (!msg) return;
      const taskAuth = useAuthStore();
      scheduledTaskHelpers.bindScheduledTaskNotificationOwner(this, taskAuth.userId || (taskAuth.skipAuth ? 'local' : null));
      // Ephemeral observability bypasses output/history and watchdog handling.
      if (msg.event?.type === 'query_progress') {
        applyQueryProgress(this, msg);
        return;
      }
      if (msg.event?.type === 'turn_sub_agent_usage') {
        applySubAgentUsage(this, msg);
        return;
      }
      // Rolling upgrades may still deliver old Dream LLM debug events through
      // an older Server. Never retain their prompt/response as ordinary turns.
      if (['turn_open', 'loop', 'turn_close'].includes(msg.event?.type)
          && typeof msg.event.turnId === 'string' && msg.event.turnId.startsWith('dream-')) return;
      const sendError = msg.data;
      if (sendError?.type === 'error' && !msg.turnId && sendError.clientMessageId
          && msg.agentId && (msg.sessionId || msg.groupId)) {
        handlerHelpers.handleYeaftSessionSendError(this, {
          ...sendError, agentId: msg.agentId, sessionId: msg.sessionId || msg.groupId,
        });
        return;
      }
      // Unowned results from old Agents and the scoped legacy notice sent
      // through an old Server are not execution output in this Web bundle.
      if (sendError?.type === 'result' && sendError.is_error && (msg.sessionId || msg.groupId)
          && ((!msg.turnId && !sendError.result_text)
            || (sendError.clientMessageId && msg.turnId === `send-rejected:${sendError.clientMessageId}`))) return;
      const envelopeAgentId = msg.agentId || this.yeaftAgentId || this.currentAgent || null;
      const envelopeConversationId = msg.conversationId || msg.event?.conversationId || null;
      const retiredEnvelopeConversation = isRetiredYeaftConversation(
        this,
        envelopeAgentId,
        envelopeConversationId,
      );
      if (msg.data && retiredEnvelopeConversation) {
        if (msg.data.type !== 'result') return;
        const currentConversationId = resolveCurrentYeaftConversation(
          this,
          envelopeAgentId,
          envelopeConversationId,
        );
        if (!currentConversationId) return;
        const currentTurnKey = msg.turnId
          ? yeaftTurnStateKey(this, envelopeAgentId, msg.turnId)
          : '';
        const currentOwnsTurn = !!(currentTurnKey && this.activeVpTurns?.[currentTurnKey])
          || (this.messagesMap?.[currentConversationId] || []).some(row => (
            row?.turnId === msg.turnId && (row.isStreaming || row.status === 'pending')
          ));
        if (!msg.turnId || !currentOwnsTurn) return;
        msg = { ...msg, conversationId: currentConversationId };
      }
      if (msg.perfTraceId) {
        recordPerfTrace(this, {
          traceId: msg.perfTraceId,
          phase: 'receive.yeaft_output',
          agentId: msg.agentId || null,
          sessionId: msg.sessionId || null,
          vpId: msg.vpId || null,
          turnId: msg.turnId || null,
          threadId: msg.threadId || null,
          messageType: msg.data?.type || msg.event?.type || msg.type,
        });
        if (msg.turnId) {
          this.yeaftPerfTraceByTurnId = {
            ...(this.yeaftPerfTraceByTurnId || {}),
            [msg.turnId]: msg.perfTraceId,
          };
        }
      }

      // ── Assistant output frame data: dispatch through the shared pipeline ──
      if (msg.data) {
        // Only the wire envelope may authorize Agent-scoped outline mutation.
        // UI pointers and conversation caches are not provenance.
        const frameAgentId = msg.agentId || null;
        const conversationId = resolveYeaftEnvelopeConversationId(this, frameAgentId, msg.conversationId);
        if (conversationId) {
          const frameOwner = yeaftWatchdogOwner(msg, msg.turnId || 'session');
          // A real output frame proves provider/retry/thinking silence ended.
          // Tool-result frames are also the authoritative tool_end boundary.
          for (const phase of ['retry', 'retrying', 'thinking']) {
            watchdogHelpers.resumeYeaftWatchdog(this, conversationId, `${phase}:${frameOwner}`);
          }
          if (msg.data?.tool_use_result) {
            watchdogHelpers.resumeYeaftWatchdog(this, conversationId, `tool:${frameOwner}`);
          }
        }
        // `llm_retry` remains visible while the replacement request is silent.
        // Its first real output frame proves recovery, so clear only the retry
        // annotation; the turn itself stays active until vp_turn_end.
        const frameTurnKey = msg.turnId ? yeaftTurnStateKey(this, msg.agentId || null, msg.turnId) : '';
        if (frameTurnKey && this.activeVpTurns?.[frameTurnKey]?.retryAttempt) {
          const {
            retryAttempt: _retryAttempt,
            retryMax: _retryMax,
            retryDelayMs: _retryDelayMs,
            retryReason: _retryReason,
            retryRecoveryMode: _retryRecoveryMode,
            ...activeTurn
          } = this.activeVpTurns[frameTurnKey];
          this.activeVpTurns = {
            ...this.activeVpTurns,
            [frameTurnKey]: activeTurn,
          };
        }
        if (conversationId) {
          const msgSessionId = msg.sessionId ?? msg.groupId ?? null;
          const outputIsVisible = isVisibleYeaftOutput(this, msgSessionId, frameAgentId);
          const previousAgentConvId = frameAgentId && this.yeaftConversationIdsByAgent
            ? this.yeaftConversationIdsByAgent[frameAgentId]
            : null;
          const pendingForAgent = pendingYeaftConversationPromotion(this, frameAgentId);
          if (pendingForAgent && pendingForAgent.targetConversationId !== conversationId) {
            retargetYeaftConversationPromotion(this, frameAgentId, conversationId);
          } else if (!pendingForAgent && previousAgentConvId && previousAgentConvId !== conversationId
              && !String(previousAgentConvId).startsWith('yeaft-local-')) {
            migrateYeaftConversationState(this, previousAgentConvId, conversationId, {
              removeSource: previousAgentConvId !== this.yeaftConversationId,
            });
            retireYeaftConversation(this, frameAgentId, previousAgentConvId, conversationId);
          }
          reviveYeaftConversation(this, frameAgentId, conversationId);
          const pendingPromotion = pendingYeaftConversationPromotion(this, frameAgentId, conversationId);
          const promotionSourceId = pendingPromotion?.sourceConversationId || previousAgentConvId;
          const retainVisibleSource = !outputIsVisible && promotionSourceId === this.yeaftConversationId;
          if (this.currentView === 'yeaft' && frameAgentId && promotionSourceId && promotionSourceId !== conversationId) {
            // An inactive same-agent Session can be the first frame carrying
            // the real bridge id. Copy the visible placeholder into that cache,
            // but keep the source alive until an authoritative visible frame
            // finalizes every runtime slot and watchdog under the new id.
            const removeSource = !retainVisibleSource
              && (!!pendingPromotion || String(promotionSourceId).startsWith('yeaft-local-'));
            migrateYeaftConversationState(this, promotionSourceId, conversationId, { removeSource });
            if (retainVisibleSource) {
              rememberYeaftConversationPromotion(this, frameAgentId, promotionSourceId, conversationId);
            } else if (removeSource) {
              clearYeaftConversationPromotion(this, frameAgentId, conversationId);
            }
          }
          if (frameAgentId) {
            this.yeaftConversationIdsByAgent = {
              ...(this.yeaftConversationIdsByAgent || {}),
              [frameAgentId]: conversationId,
            };
          }
          // Cache every agent's conversation, but only move the visible Yeaft
          // pointer for output from the Session the user is actually reading.
          // Otherwise a background reply looks like a conversation switch to
          // MessageList, which explicitly resumes bottom-follow and jumps away
          // from history.
          if (outputIsVisible || !this.yeaftConversationId) {
            this.yeaftConversationId = conversationId;
          }
          if (outputIsVisible) this.activeConversations = [conversationId];
          // Ensure messagesMap exists for this conversation
          if (!this.messagesMap[conversationId]) {
            this.messagesMap[conversationId] = [];
          }
          // Stamp the in-flight SEND-context session so messages land in the
          // originating session regardless of the user's current filter.
          // Inbound envelopes now carry `sessionId` (legacy `groupId` is
          // accepted as a fallback for older agents that haven't been
          // upgraded yet — drop after the next major version).
          const prevAgentId = this._currentYeaftAgentId;
          const prevGroup = this._currentYeaftSessionId;
          const prevVpId = this._currentYeaftVpId;
          const prevTurnId = this._currentYeaftTurnId;
          const prevThreadId = this._currentYeaftThreadId;
          const prevUserTurnId = this._currentYeaftUserTurnId;
          if (frameAgentId) this._currentYeaftAgentId = frameAgentId;
          if (msgSessionId != null) this._currentYeaftSessionId = msgSessionId;
          if (msg.vpId) this._currentYeaftVpId = msg.vpId;
          if (msg.turnId) this._currentYeaftTurnId = msg.turnId;
          if (msg.threadId) this._currentYeaftThreadId = msg.threadId;
          this._currentYeaftUserTurnId = msg.userTurnId || msg.data?.message?.userTurnId || null;
          // (2026-05-13) featureId stamping removed along with the Feature system.
          try {
            const renderStart = (typeof performance !== 'undefined' && typeof performance.now === 'function') ? performance.now() : Date.now();
            this.handleAssistantOutputFrame(conversationId, msg.data, frameAgentId);
            if (msg.perfTraceId) {
              const renderEnd = (typeof performance !== 'undefined' && typeof performance.now === 'function') ? performance.now() : Date.now();
              recordPerfTrace(this, {
                traceId: msg.perfTraceId,
                phase: 'store.apply_output',
                agentId: msg.agentId || null,
                sessionId: msgSessionId || null,
                vpId: msg.vpId || null,
                turnId: msg.turnId || null,
                threadId: msg.threadId || null,
                messageType: msg.data?.type || null,
                durationMs: renderEnd - renderStart,
              });
              measureNextPaint(this, {
                traceId: msg.perfTraceId,
                agentId: msg.agentId || null,
                sessionId: msgSessionId || null,
                vpId: msg.vpId || null,
                turnId: msg.turnId || null,
                threadId: msg.threadId || null,
                messageType: msg.data?.type || null,
              });
            }
            // Advance the delta cursor only for rows that the Web can restore
            // independently. A tool-use row is not durable UI state until its
            // matching result has also been persisted/projected; advancing here
            // could skip that result after a Session switch.
            const data = msg.data;
            const liveId = data?.message?.id || data?.id || null;
            const seq = parseYeaftMessageSeq(liveId);
            const contentBlocks = Array.isArray(data?.message?.content) ? data.message.content : [];
            const hasToolUse = contentBlocks.some(block => block?.type === 'tool_use');
            const hasToolResult = !!data?.tool_use_result
              || contentBlocks.some(block => block?.type === 'tool_result');
            if (msgSessionId) {
              const candidateSeq = !hasToolResult
                && !hasPendingToolCall(this, conversationId, msgSessionId)
                && (data?.type === 'user' || (data?.type === 'assistant' && !hasToolUse))
                ? seq
                : null;
              const sessionKey = yeaftHistoryIdentityKey(msg.agentId || null, msgSessionId);
              const prevState = this.yeaftSessionHistoryState[sessionKey] || {};
              const prevLatest = Number.isFinite(prevState.latestSeq) ? prevState.latestSeq : -1;
              if (candidateSeq !== null && candidateSeq > prevLatest) {
                this.yeaftSessionHistoryState = {
                  ...this.yeaftSessionHistoryState,
                  [sessionKey]: { ...prevState, latestSeq: candidateSeq },
                };
              }
            }
          } finally {
            this._currentYeaftAgentId = prevAgentId;
            this._currentYeaftSessionId = prevGroup;
            this._currentYeaftVpId = prevVpId;
            this._currentYeaftTurnId = prevTurnId;
            this._currentYeaftThreadId = prevThreadId;
            this._currentYeaftUserTurnId = prevUserTurnId;
          }
        }
        return;
      }

      // ── Metadata events ──
      const event = msg.event;
      if (!event) return;
      if (event.type === 'yeaft_session_delete_turn_result' || event.type === 'yeaft_session_turn_deleted') {
        if (event.sessionId && msg.sessionId && event.sessionId !== msg.sessionId) return;
        this.handleYeaftTurnDeletion({ ...event, agentId: msg.agentId, sessionId: event.sessionId || msg.sessionId,
          requestId: event.requestId || msg.requestId,
          ...(Object.hasOwn(msg, '_wsAuthGeneration') ? {
            _wsAuthGeneration: msg._wsAuthGeneration, _wsAuthOwnerId: msg._wsAuthOwnerId,
          } : {}),
        });
        return;
      }
      if (event.type === 'yeaft_session_retry_result') {
        if (event.sessionId && msg.sessionId && event.sessionId !== msg.sessionId) return;
        this.handleYeaftTurnRetryResult({
          ...event,
          agentId: event.agentId || msg.agentId || null,
          sessionId: event.sessionId || msg.sessionId || null,
          requestId: event.requestId || msg.requestId || null,
        });
        return;
      }
      const phaseEvent = {
        ...event,
        vpId: event.vpId || msg.vpId || null,
        threadId: event.threadId || msg.threadId || null,
        turnId: event.turnId || msg.turnId || null,
      };
      const eventConversationId = resolveYeaftEnvelopeConversationId(
        this,
        msg.agentId || null,
        msg.conversationId,
      );
      if (eventConversationId) {
        const owner = yeaftWatchdogOwner(phaseEvent);
        if (event.type === 'tool_start') {
          watchdogHelpers.pauseYeaftWatchdog(this, eventConversationId, `tool:${owner}`);
        } else if (event.type === 'tool_end') {
          watchdogHelpers.resumeYeaftWatchdog(this, eventConversationId, `tool:${owner}`);
        } else if (event.type === 'llm_retry') {
          watchdogHelpers.pauseYeaftWatchdog(this, eventConversationId, `retry:${owner}`);
        } else if (event.type === 'vp_async_task_wait_start') {
          watchdogHelpers.pauseYeaftWatchdog(this, eventConversationId, `async-wait:${owner}`);
        } else if (event.type === 'vp_async_task_wait_end') {
          watchdogHelpers.resumeYeaftWatchdog(this, eventConversationId, `async-wait:${owner}`);
        }
      }

      switch (event.type) {
        case 'session_turns': {
          if (!applySessionTurns(this, msg)) break;
          const sessionId = event.sessionId || msg.sessionId;
          if (Array.isArray(event.retryableTurns)) {
            reconcileYeaftRetryableTurns(this, msg, { scopedSessionId: sessionId });
          }
          const key = yeaftSessionIdentityKey(msg.agentId, sessionId);
          const sessionTurns = this.yeaftSessionTurnsBySession[key].turns;
          const liveTurns = sessionTurns.filter(turn => LIVE_SESSION_TURN_STATES.has(turn.state));
          this.recordYeaftSessionPreview(sessionId, msg.agentId || null, {
            syncTurns: sessionTurns,
          });
          if (!msg.sessionId || msg.sessionId === sessionId) {
            confirmSessionSendsFromTurns(this, msg.agentId, sessionId, sessionTurns);
          }
          if (liveTurns.length > 0) {
            this.yeaftProcessingSessions = { ...this.yeaftProcessingSessions, [key]: true };
            if (eventConversationId) this.processingConversations[eventConversationId] = true;
          } else this.clearYeaftSessionProcessingIfIdle(sessionId, { agentId: msg.agentId });
          break;
        }
        case 'error': {
          recordYeaftRetryableError(this, msg);
          break;
        }
        case 'vp_thread_user_appended': {
          if (retiredEnvelopeConversation || !msg.agentId || !msg.sessionId || !msg.conversationId
              || (event.sessionId && event.sessionId !== msg.sessionId)) break;
          settleSessionSend(this, { agentId: msg.agentId, sessionId: msg.sessionId,
            clientMessageId: event.messageId }, 'accepted');
          break;
        }
        case 'user_message_routed':
          if (applyUserMessageRoute(this, msg)) {
            const routedSessionId = event.sessionId || msg.sessionId || null;
            if (routedSessionId && event.userTurnId && event.messageId) {
              this.recordYeaftSessionPreview(routedSessionId, msg.agentId || null, {
                linkRootAlias: true,
                rootId: event.userTurnId,
                aliasRootId: event.messageId,
                relation: event.relation || 'new',
              });
            }
          }
          break;
        case 'project_mutation_result':
          if (event.projectsAuthoritative === true) this.finishProjectMutation(event);
          else this.finishLegacyProjectMutation(event, msg.agentId || null);
          break;

        case 'ask_user_question': {
          const conversationId = resolveYeaftEnvelopeConversationId(this, msg.agentId || null, msg.conversationId);
          if (!conversationId || !event.requestId) break;
          const identity = askUserEventIdentity(msg, event, conversationId);
          const firstQuestion = Array.isArray(event.questions) && event.questions[0]?.question
            ? event.questions[0].question
            : (event.question || '');
          const syncAskPreview = (row) => {
            if (!identity.sessionId) return;
            const settled = Boolean(event.answered || event.expired || row?.askAnswered || row?.askExpired);
            if (settled) {
              this.recordYeaftSessionPreview(identity.sessionId, identity.agentId, {
                clearAsk: true,
                askRequestId: event.requestId,
              });
            } else if (firstQuestion) {
              this.recordYeaftSessionPreview(identity.sessionId, identity.agentId, {
                askQuestion: firstQuestion,
                askRequestId: event.requestId,
                askTurnId: identity.turnId || null,
                askExpiresAt: event.expiresAt || 0,
                at: event.createdAt || Date.now(),
              });
            }
          };
          const linkPrompt = () => {
            const messages = this.messagesMap[conversationId] || [];
            const existingRow = findAskUserRow(messages, identity, conversationId);
            if (existingRow) {
              if (existingRow.askAnswered || existingRow.askExpired) {
                syncAskPreview(existingRow);
                return true;
              }
              existingRow.toolName = 'AskUserQuestion';
              if (event.toolCallId && !existingRow.toolId) existingRow.toolId = event.toolCallId;
              existingRow.agentId = identity.agentId || existingRow.agentId || null;
              // History rows may lack routing fields. Hydrate from the live
              // request, not the currently selected Session/thread.
              for (const field of ['sessionId', 'vpId', 'turnId', 'threadId']) {
                if (identity[field]) existingRow[field] = identity[field];
              }
              existingRow.hasResult = false;
              existingRow.askRequestId = event.requestId;
              existingRow.askQuestions = event.questions || [];
              existingRow.askCreatedAt = event.createdAt || null;
              existingRow.askExpiresAt = event.expiresAt || null;
              // A replay only refreshes the question metadata. It must not
              // clear an answer that this tab submitted while the Agent's
              // terminal confirmation is still in flight.
              existingRow.isHistory = false;
              const terminal = takeAskUserTerminal(this, identity);
              if (terminal) applyAskUserTerminal(existingRow, terminal);
              syncAskPreview(existingRow);
              this.messagesMap = { ...this.messagesMap, [conversationId]: messages.slice() };
              return true;
            }
            if (!event.replay) return false;
            const promptRow = {
              id: `ask-card-${event.requestId}`,
              type: 'tool-use',
              toolName: 'AskUserQuestion',
              toolId: event.toolCallId || null,
              toolInput: { questions: event.questions || [] },
              askRequestId: event.requestId,
              askQuestions: event.questions || [],
              askCreatedAt: event.createdAt || null,
              askExpiresAt: event.expiresAt || null,
              agentId: identity.agentId,
              sessionId: identity.sessionId,
              vpId: identity.vpId,
              speakerVpId: identity.vpId,
              turnId: identity.turnId,
              userTurnId: event.userTurnId || msg.userTurnId || null,
              threadId: identity.threadId || 'main',
              hasResult: false,
              isHistory: false,
              timestamp: event.createdAt || Date.now(),
            };
            const terminal = takeAskUserTerminal(this, identity);
            if (terminal) applyAskUserTerminal(promptRow, terminal);
            syncAskPreview(promptRow);
            messages.push(promptRow);
            this.messagesMap = { ...this.messagesMap, [conversationId]: messages.slice() };
            return true;
          };
          if (!linkPrompt()) {
            // If no matching tool-use row is resident yet (e.g. background session), only
            // record the live question when no buffered terminal event has already settled it.
            const bufferedKey = askUserTerminalKey(identity);
            const buffered = this._yeaftAskTerminalEvents?.[bufferedKey]?.event || null;
            const alreadySettled = Boolean(
              event.answered
              || event.expired
              || (buffered && !(buffered.type === 'ask_user_answer_rejected' && buffered.reason === 'agent_unavailable')),
            );
            syncAskPreview(alreadySettled ? { askExpired: true } : null);
            let retries = 0;
            const retryInterval = setInterval(() => {
              retries += 1;
              if (linkPrompt() || retries >= 10) clearInterval(retryInterval);
            }, 200);
          }
          break;
        }

        case 'ask_user_answered':
        case 'ask_user_answer_rejected':
        case 'ask_user_expired': {
          const conversationId = resolveYeaftEnvelopeConversationId(this, msg.agentId || null, msg.conversationId);
          if (!conversationId || !event.requestId) break;
          const messages = this.messagesMap[conversationId] || [];
          const identity = askUserEventIdentity(msg, event, conversationId);
          if (identity.sessionId && !(event.type === 'ask_user_answer_rejected' && event.reason === 'agent_unavailable')) {
            this.recordYeaftSessionPreview(identity.sessionId, identity.agentId, {
              clearAsk: true,
              askRequestId: event.requestId,
            });
          }
          const askMsg = findAskUserRow(messages, identity, conversationId);
          if (!askMsg) {
            rememberAskUserTerminal(this, identity, event);
            break;
          }
          applyAskUserTerminal(askMsg, event);
          this.messagesMap = { ...this.messagesMap, [conversationId]: messages.slice() };
          break;
        }

        case 'session_ready': {
          const agentConvId = event.conversationId;
          const statusAgentId = msg.agentId || this.currentAgent;
          if (isRetiredYeaftConversation(this, statusAgentId, agentConvId)) break;
          const previousAgentConvId = statusAgentId && this.yeaftConversationIdsByAgent
            ? this.yeaftConversationIdsByAgent[statusAgentId]
            : null;
          const currentConvId = this.yeaftConversationId ? String(this.yeaftConversationId) : '';
          const fallbackLocalConvId = currentConvId.startsWith('yeaft-local-')
            && (!statusAgentId || currentConvId.startsWith(`yeaft-local-${statusAgentId}-`) || /^yeaft-local-\d/.test(currentConvId))
            ? this.yeaftConversationId
            : null;
          const localConvId = previousAgentConvId || fallbackLocalConvId;
          const readySessionId = event.sessionId || msg.sessionId || null;
          const readyIsVisible = isVisibleYeaftOutput(this, readySessionId, statusAgentId);
          const pendingForAgent = pendingYeaftConversationPromotion(this, statusAgentId);
          if (pendingForAgent && pendingForAgent.targetConversationId !== agentConvId) {
            retargetYeaftConversationPromotion(this, statusAgentId, agentConvId);
          } else if (!pendingForAgent && previousAgentConvId && previousAgentConvId !== agentConvId
              && !String(previousAgentConvId).startsWith('yeaft-local-')) {
            retireYeaftConversation(this, statusAgentId, previousAgentConvId, agentConvId);
          }
          reviveYeaftConversation(this, statusAgentId, agentConvId);
          const pendingPromotion = pendingYeaftConversationPromotion(this, statusAgentId, agentConvId);
          const promotionSourceId = pendingPromotion?.sourceConversationId || localConvId;
          const retainVisibleSource = !readyIsVisible && promotionSourceId === this.yeaftConversationId;

          // Migrate messages from this agent's local placeholder to this
          // agent's conversationId. Do not merge the last globally-active
          // conversation blindly: with multiple machines, B's session_ready can
          // arrive while A's cache is still the global yeaftConversationId.
          if (promotionSourceId && promotionSourceId !== agentConvId) {
            const removeSource = !retainVisibleSource;
            migrateYeaftConversationState(this, promotionSourceId, agentConvId, {
              removeSource,
            });
            if (retainVisibleSource) {
              rememberYeaftConversationPromotion(this, statusAgentId, promotionSourceId, agentConvId);
            } else if (removeSource) {
              clearYeaftConversationPromotion(this, statusAgentId, agentConvId);
            }
          } else if (!this.messagesMap[agentConvId]) {
            this.messagesMap[agentConvId] = [];
          }

          if (statusAgentId) {
            // Cache this agent's conversationId + status, but do NOT change
            // which agent the page operates on. `session_ready` is just a
            // bridge replay from `statusAgentId`; flipping the active agent
            // here is what used to clobber the pointer and misroute the next
            // send. The active agent is owned by user actions (selectAgent).
            this.yeaftConversationIdsByAgent = {
              ...(this.yeaftConversationIdsByAgent || {}),
              [statusAgentId]: agentConvId,
            };
            this.cacheYeaftAgentStatus(statusAgentId, event, { allowBootstrapCatalog: readyIsVisible });
          }
          if (readyIsVisible) {
            window.Pinia?.useVpStore?.()?.activateAgent?.(statusAgentId);
            this.yeaftModel = event.model;
            this.yeaftModelEffort = event.modelEffort || null;
            this.yeaftSessionReady = true;
            this.yeaftBootstrapMetaLoadingKey = null;
            if (statusAgentId) this.applyCachedYeaftStatus(statusAgentId);
            else this.yeaftAvailableModels = event.availableModels || [];
          }
          const readyTasks = Array.isArray(event.tasks) ? event.tasks : [];
          const nextTasks = {};
          // session_ready is authoritative only for the Agent that emitted it.
          // Preserve other Agents' running rows while replacing this Agent's
          // stale running snapshot. Terminal rows leave the activity pane.
          for (const [sessionKey, tasksById] of Object.entries(this.yeaftActiveTasksBySession || {})) {
            const retainedTasks = Object.fromEntries(Object.entries(tasksById || {}).filter(([, task]) => (
              task?.id && task.status === 'running' && task.agentId && task.agentId !== statusAgentId
            )));
            const retained = keepRunningSessionTasks(retainedTasks);
            if (Object.keys(retained).length > 0) nextTasks[sessionKey] = retained;
          }
          for (const task of readyTasks) {
            if (!task?.id || !task.sessionId || task.status !== 'running') continue;
            const sessionKey = yeaftHistoryIdentityKey(statusAgentId, task.sessionId);
            nextTasks[sessionKey] = {
              ...(nextTasks[sessionKey] || {}),
              [task.id]: { ...task, agentId: statusAgentId },
            };
          }
          this.yeaftActiveTasksBySession = nextTasks;
          // Background Session replay only updates its own cached metadata.
          // The visible Session owns page-level runtime status and workbench root.
          if (readyIsVisible) {
            if (event.yeaftDir) this.yeaftYeaftDir = event.yeaftDir;
            this.yeaftStatus = {
              skills: event.skills,
              mcpServers: event.mcpServers,
              tools: event.tools,
              // task-334-ui-b: expose multi-VP feature flag surface so
              // MessageList can decide whether to render VP speaker headers.
              // Agent side (334c + feature-flag.js) determines the boolean;
              // web just mirrors it. Absent → falsy → legacy 1:1 UI.
              multiVp: !!event.multiVp,
            };
          }

          if (readyIsVisible || !this.yeaftConversationId) {
            this.yeaftConversationId = agentConvId;
          }
          // session_ready is also replayed for background agents. Keep their
          // metadata cached without manufacturing a visible conversation switch.
          if (readyIsVisible) {
            this.activeConversations = [agentConvId];
          }

          // ★ task-334-ui-a: subscribe to VP library snapshot.
          // Snapshot-only this slice; live diff (vp_updated/vp_removed)
          // arrives via the same channel once 334h ships.
          //
          // fix-session-restore-modal-unify: stamp `agentId` explicitly so
          // the server can route this subscribe to the right agent even
          // before `client.currentAgent` has converged. `msg.agentId` is
          // the envelope from the server (stamped at agent-output relay),
          // which identifies the agent that emitted this session_ready;
          // `currentAgent` is the fallback. Falling through `||` covers
          // single- and multi-agent deployments alike.
          if (Array.isArray(event.retryableTurns)) {
            reconcileYeaftRetryableTurns(this, msg, { scopedSessionId: event.sessionId || msg.sessionId || null });
          }
          const subscribeAgentId = msg.agentId || this.currentAgent || null;
          const subscribeKey = subscribeAgentId || '__current__';
          if (this._yeaftVpSubscribedAgentKey !== subscribeKey) {
            this._yeaftVpSubscribedAgentKey = subscribeKey;
            this.sendWsMessage(subscribeAgentId
              ? { type: 'yeaft_vp_subscribe', agentId: subscribeAgentId }
              : { type: 'yeaft_vp_subscribe' });
          }
          break;
        }

        case 'yeaft_status': {
          const statusAgentId = msg.agentId || this.currentAgent;
          if (statusAgentId) this.cacheYeaftAgentStatus(statusAgentId, event);
          break;
        }

        case 'context_usage':
          // Could display token usage in UI later
          break;

        case 'turn_open': {
          // feat-6af5f9f1 PR B: seed a Turn record. All loop / tool_exec /
          // memory_used / memory_adjust / reflection / turn_close events
          // for this query() will reference event.turnId.
          if (!event.turnId) break;
          const prior = this.yeaftDebugTurnsById[event.turnId];
          const turn = {
            turnId: event.turnId,
            agentId: msg.agentId || null,
            threadId: msg.threadId || event.threadId || 'main',
            ...(prior && prior.agentId === msg.agentId && prior.sessionId === (event.sessionId || msg.sessionId)
              && prior.vpId === (event.vpId || msg.vpId) && prior.threadId === (msg.threadId || event.threadId || 'main')
              ? mergeSubAgentUsage(prior) : {}),
            userPrompt: event.userPrompt || '',
            vpId: event.vpId || msg.vpId || null,
            sessionId: event.sessionId || msg.sessionId || null,
            openedAt: event.at || Date.now(),
            closedAt: null,
            totalMs: 0,
            inputTokens: 0,
            outputTokens: 0,
            totalTokens: 0,
            loopCount: 0,
            memoryLoaded: null,
            memoryLoadedMeta: null,
            memoryAdjust: null,
            tools: [],
            detailsLoaded: true,
          };
          this.yeaftDebugTurnsById = { ...this.yeaftDebugTurnsById, [event.turnId]: turn };
          const activeTurnKey = yeaftTurnStateKey(this, msg.agentId || null, event.turnId);
          const activeTurn = this.activeVpTurns?.[activeTurnKey];
          if (activeTurn && Number.isFinite(event.at)) {
            this.activeVpTurns = {
              ...this.activeVpTurns,
              [activeTurnKey]: { ...activeTurn, startedAt: event.at },
            };
          }
          if (!this.yeaftDebugTurnOrder.includes(event.turnId)) {
            this.yeaftDebugTurnOrder = [...this.yeaftDebugTurnOrder, event.turnId];
          }
          break;
        }

        case 'turn_close': {
          if (!event.turnId) break;
          const prev = this.yeaftDebugTurnsById[event.turnId];
          if (!prev) break;
          this.yeaftDebugTurnsById = {
            ...this.yeaftDebugTurnsById,
            [event.turnId]: {
              ...prev,
              closedAt: Date.now(),
              ...(Number.isFinite(event.totalMs) ? { totalMs: event.totalMs } : {}),
              ...(Number.isFinite(event.inputTokens) ? { inputTokens: event.inputTokens } : {}),
              ...(Number.isFinite(event.outputTokens) ? { outputTokens: event.outputTokens } : {}),
              ...(Number.isFinite(event.totalTokens) ? { totalTokens: event.totalTokens } : {}),
              loopCount: event.loopCount || prev.loopCount || 0,
              ...(typeof event.model === 'string' && event.model ? { model: event.model } : {}),
              ...(typeof event.effort === 'string' && event.effort ? { effort: event.effort } : {}),
            },
          };
          break;
        }

        case 'memory_used': {
          if (!event.turnId) break;
          const prev = this.yeaftDebugTurnsById[event.turnId];
          if (!prev) break;
          this.yeaftDebugTurnsById = {
            ...this.yeaftDebugTurnsById,
            [event.turnId]: {
              ...prev,
              memoryLoaded: Array.isArray(event.loaded) ? event.loaded : [],
              memoryLoadedMeta: event.meta || null,
            },
          };
          break;
        }

        case 'dream_memory_loaded':
          // Compatibility: older Agents may still emit Dream events. The Web UI
          // intentionally ignores them and does not retain their payloads.
          break;

        case 'memory_adjust': {
          if (!event.turnId) break;
          const prev = this.yeaftDebugTurnsById[event.turnId];
          if (!prev) break;
          this.yeaftDebugTurnsById = {
            ...this.yeaftDebugTurnsById,
            [event.turnId]: {
              ...prev,
              memoryAdjust: {
                sessionKey: event.sessionKey || null,
                added: event.added || 0,
                evicted: event.evicted || 0,
                skipped: event.skipped || 0,
                reason: event.reason || '',
              },
            },
          };
          break;
        }

        case 'tool_exec': {
          this.scheduleYeaftDebugDetailRefresh(msg, event.turnId);
          // feat-6af5f9f1 PR B: pin the tool execution to its turn so the
          // panel can show per-tool timing without scanning loops.messages.
          if (!event.turnId) break;
          const prev = this.yeaftDebugTurnsById[event.turnId];
          if (!prev) break;
          // Live events are only a progress index. Full tool output belongs to
          // the persisted per-Turn trace and is loaded when the debug panel is
          // opened; retaining legacy Agent payloads here can exhaust the tab.
          const tools = [...(prev.tools || []), {
            loopNumber: event.loopNumber || 0,
            callId: event.callId || null,
            name: event.name || '?',
            durationMs: event.durationMs || 0,
            isError: !!event.isError,
            ...(['skipped', 'reused'].includes(event.toolOutcome) ? { toolOutcome: event.toolOutcome } : {}),
          }];
          this.yeaftDebugTurnsById = {
            ...this.yeaftDebugTurnsById,
            [event.turnId]: { ...prev, tools },
          };
          break;
        }

        case 'loop': {
          this.scheduleYeaftDebugDetailRefresh(msg, event.turnId);
          // feat-6af5f9f1 PR B: replaces `debug_turn`. Each entry is one
          // LLM call; the parent Turn record lives in yeaftDebugTurnsById
          // under loop.turnId.
          // Keep the always-on live cache metadata-only. Complete prompts,
          // messages, responses, tool calls, and raw exchanges are persisted in
          // DebugTrace and fetched for exactly one Turn when the user opens its
          // panel. This also protects upgraded web clients from legacy Agents
          // that still send the former multi-MiB live payload shape.
          this.yeaftDebugLoops.push({
            turnId: event.turnId || null,
            loopNumber: event.loopNumber || 0,
            model: event.model,
            usage: event.usage || { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
            latencyMs: event.latencyMs,
            ttfbMs: event.ttfbMs,
            stopReason: event.stopReason,
            // feat-debug-timestamp: epoch ms when this LLM call ended
            // (stamped by the engine). Used by the panel to render
            // per-loop HH:MM:SS in the loop header row. Falls back to
            // null for legacy loops missing the field — the panel
            // computes a derived time from turn.openedAt in that case.
            at: typeof event.at === 'number' ? event.at : null,
            // Bug 3 carry-over: stamp sessionId so the panel filter narrows
            // by session. Falls back to envelope groupId if engine omitted it.
            sessionId: msg.sessionId || null,
            vpId: msg.vpId || event.vpId || null,
          });
          // fix-debug-copy-no-truncate: bound retention by count.
          // Drop oldest loop entries when the cap is exceeded, then
          // garbage-collect any turn record whose loops are all gone
          // (so yeaftDebugTurnsById / yeaftDebugTurnOrder don't grow
          // unboundedly either). This is the architectural counterpart
          // to removing per-payload truncation: payloads are kept
          // verbatim, but we keep at most MAX_YEAFT_DEBUG_LOOPS of them.
          //
          // IMPORTANT under multi-VP parallel ingest: a turn opened by
          // VP-A whose first loop hasn't arrived yet has no entry in
          // surviving loops. If VP-B's flood trips the cap right then,
          // we must NOT evict VP-A's still-open turn — its first loop
          // would arrive orphaned and silently disappear from the
          // panel, defeating the whole "verbatim debug" point. Open
          // turns (closedAt == null) are always retained.
          //
          // Logic lives in helpers/debug-retention.js so it's
          // unit-testable without Pinia/Vue globals.
          if (this.yeaftDebugLoops.length > MAX_YEAFT_DEBUG_LOOPS) {
            const next = trimDebugRetention({
              loops: this.yeaftDebugLoops,
              turnsById: this.yeaftDebugTurnsById,
              turnOrder: this.yeaftDebugTurnOrder,
              maxLoops: Math.max(MAX_YEAFT_DEBUG_LOOPS, this.yeaftDebugHistoryLimit || 0),
            });
            this.yeaftDebugLoops = next.loops;
            this.yeaftDebugTurnsById = next.turnsById;
            this.yeaftDebugTurnOrder = next.turnOrder;
          }
          break;
        }

        case 'llm_retry': {
          if (!msg.turnId) break;
          const turnKey = yeaftTurnStateKey(this, msg.agentId || null, msg.turnId);
          const active = this.activeVpTurns?.[turnKey];
          if (!active) break;
          const retryReason = event.reason === 'stream_idle_timeout'
            ? 'stream_idle_timeout'
            : 'transient_error';
          this.activeVpTurns = {
            ...this.activeVpTurns,
            [turnKey]: {
              ...active,
              retryAttempt: event.attempt || 0,
              retryMax: event.maxRetries || 0,
              retryDelayMs: event.delayMs || 0,
              retryReason,
              retryRecoveryMode: event.recoveryMode || 'restart',
            },
          };
          break;
        }

        case 'recall':
        case 'fallback':
        case 'thinking_delta':
          // Future: display these in UI
          break;

        // VP-block redesign (2026-05-08): the three Track-A / FeaturePill
        // intake handlers (`quick_preview`, `feature_started`,
        // `feature_completed`) have been removed alongside the FeatureArc
        // backend. The agent no longer emits these events; if any future
        // emitter needs feature attribution, it should ride directly on
        // the existing `featureId` envelope field that's already
        // propagated through `addMessageToConversation`.

        case 'reflection': {
          // PR-L: V7 tool-history reflection. Two phases per occurrence
          // (pending → ready) plus an error phase if generation fails.
          // We store the latest state keyed by conversationId + trigger
          // + loopRange so the UI can swap "thinking…" placeholder for
          // the rendered card.
          const convId = resolveYeaftEnvelopeConversationId(this, msg.agentId || null, msg.conversationId) || 'unknown';
          const range = Array.isArray(event.loopRange) ? event.loopRange : [0, 0];
          const key = `${convId}:${event.trigger}:${range[0]}-${range[1]}`;
          // Anchor the card to the current tail of the message list so
          // MessageList can render it inline (right after the last
          // message present at arrival time). Latch on first emit
          // (`pending`); preserve across `ready`/`error` transitions so
          // the card doesn't jump position when the body fills in.
          const existing = this.yeaftReflectionCards[key];
          const tailMsgs = this.messagesMap[convId] || [];
          const anchorMsgId = existing
            ? existing.anchorMsgId
            : (tailMsgs.length > 0 ? tailMsgs[tailMsgs.length - 1].id || null : null);
          const anchorOrder = existing
            ? existing.anchorOrder
            : tailMsgs.length;
          this.yeaftReflectionCards = {
            ...this.yeaftReflectionCards,
            [key]: {
              key,
              conversationId: convId,
              // feat-6af5f9f1 PR B: stamp turnId so the debug panel can
              // attach the card to its parent Turn.
              turnId: event.turnId || (existing && existing.turnId) || null,
              loopNumber: event.loopNumber || (existing && existing.loopNumber) || null,
              trigger: event.trigger,
              status: event.status,
              loopRange: range,
              toolCount: event.toolCount || 0,
              content: event.content || '',
              durationMs: event.durationMs || 0,
              error: event.error || null,
              sessionId: msg.sessionId || null,
              anchorMsgId,
              anchorOrder,
              updatedAt: Date.now(),
            },
          };
          break;
        }

        case 'model_switched':
          this.yeaftModel = event.model;
          this.yeaftModelEffort = event.modelEffort || null;
          break;

        case 'yeaft_task_event': {
          const task = event.task;
          if (!task?.id || !task.sessionId) break;
          const taskAgentId = msg.agentId || resolveAgentIdForSession(this, task.sessionId);
          const taskSessionKey = yeaftHistoryIdentityKey(taskAgentId, task.sessionId);
          const scopedTask = { ...task, agentId: taskAgentId };
          const bySession = { ...this.yeaftActiveTasksBySession };
          const current = { ...(bySession[taskSessionKey] || {}) };
          if (task.status === 'running') {
            current[task.id] = scopedTask;
          } else {
            delete current[task.id];
          }
          const retained = keepRunningSessionTasks(current);
          if (Object.keys(retained).length > 0) bySession[taskSessionKey] = retained;
          else delete bySession[taskSessionKey];
          this.yeaftActiveTasksBySession = bySession;
          if (task.status !== 'running') {
            const { [taskStopKey(taskAgentId, task.sessionId, task.id)]: _done, ...rest } = this.yeaftStoppingTasksById || {};
            this.yeaftStoppingTasksById = rest;
          }
          break;
        }

        case 'yeaft_task_cancel_result': {
          const taskId = event.taskId || event.task?.id || null;
          const sessionId = event.task?.sessionId || event.sessionId || msg.sessionId || null;
          const taskAgentId = msg.agentId || resolveAgentIdForSession(this, sessionId);
          if (taskId && sessionId && event.success === false) {
            const { [taskStopKey(taskAgentId, sessionId, taskId)]: _done, ...rest } = this.yeaftStoppingTasksById || {};
            this.yeaftStoppingTasksById = rest;
          }
          const task = event.task;
          if (task?.id && task.sessionId) {
            const taskSessionKey = yeaftHistoryIdentityKey(taskAgentId, task.sessionId);
            const bySession = { ...this.yeaftActiveTasksBySession };
            const current = { ...(bySession[taskSessionKey] || {}) };
            if (task.status === 'running') current[task.id] = { ...task, agentId: taskAgentId };
            else delete current[task.id];
            const retained = keepRunningSessionTasks(current);
            if (Object.keys(retained).length > 0) bySession[taskSessionKey] = retained;
            else delete bySession[taskSessionKey];
            this.yeaftActiveTasksBySession = bySession;
          }
          break;
        }

        case 'sub_agent_event': {
          // PR-M3: a sub-agent emitted an event. `agentId` identifies the
          // sub-agent; `payload` is the underlying engine event (text_delta,
          // tool_call, sub_agent_status, sub_agent_turn_end, etc.).
          // We accumulate per-agent state into a single card keyed by
          // ${convId}:${agentId} — anchored to the message present at the
          // first emit so MessageList can render it inline.
          const convId = resolveYeaftEnvelopeConversationId(this, msg.agentId || null, msg.conversationId) || 'unknown';
          const agentId = event.agentId;
          if (!agentId) break;
          const payload = event.payload || {};
          const key = `${convId}:${agentId}`;
          const existing = this.yeaftSubAgentCards[key];
          const tailMsgs = this.messagesMap[convId] || [];
          const anchorMsgId = existing
            ? existing.anchorMsgId
            : (tailMsgs.length > 0 ? tailMsgs[tailMsgs.length - 1].id || null : null);
          const anchorOrder = existing ? existing.anchorOrder : tailMsgs.length;

          const next = existing ? { ...existing } : {
            key,
            conversationId: convId,
            agentId,
            agentName: payload.agentName || 'sub-agent',
            status: 'running',
            text: '',
            toolCallCount: 0,
            turns: 0,
            error: null,
            expanded: false,
            anchorMsgId,
            anchorOrder,
            updatedAt: Date.now(),
            sessionId: msg.sessionId || null,
            // (2026-05-13) featureId removed along with the Feature system.
          };

          if (payload.agentName && !next.agentName) next.agentName = payload.agentName;

          switch (payload.type) {
            case 'sub_agent_status':
              next.status = payload.status || next.status;
              if (payload.error) next.error = payload.error;
              break;
            case 'text_delta':
              // Sub-agent text is intentionally delivered as one complete
              // result via sub_agent_turn_end. Older agents may still emit
              // deltas; ignore them here so the card doesn't present a
              // partial streamed answer as the final result.
              break;
            case 'tool_use':
            case 'tool_call':
              next.toolCallCount = Number(next.toolCallCount || 0) + 1;
              break;
            case 'tool_start':
              break;
            case 'tool_result':
            case 'tool_end':
              break;
            case 'sub_agent_turn_end': {
              next.turns += 1;
              const content = typeof payload.content === 'string' ? payload.content.trim() : '';
              if (content) next.text = next.text ? `${next.text}\n\n${content}` : content;
              if (next.status !== 'failed' && next.status !== 'closed') {
                next.status = payload.status || 'idle';
              }
              break;
            }
            case 'error':
              if (payload.error) {
                next.error = payload.error.message || String(payload.error);
              }
              break;
            default:
              break;
          }

          next.updatedAt = Date.now();
          this.yeaftSubAgentCards = { ...this.yeaftSubAgentCards, [key]: next };
          break;
        }

        case 'history_loaded':
          {
            const historyResponse = {
              ...event,
              agentId: msg.agentId || null,
              requestId: event.requestId || msg.requestId || null,
            };
            if ((historyResponse.requestId || event.sessionId != null)
                && !this.isCurrentYeaftHistoryResponse(historyResponse)) break;
            const responseAgentId = msg.agentId || null;
            const responseSessionId = event.sessionId ?? null;
            const sessionKey = yeaftHistoryIdentityKey(responseAgentId, responseSessionId);
            const traceId = msg.perfTraceId || this.yeaftHistoryPerfTraceBySession?.[sessionKey];
            if (traceId) {
            recordPerfTrace(this, {
              traceId,
              phase: 'history.loaded_event',
              agentId: msg.agentId || null,
              sessionId: event.sessionId || null,
              messageType: event.type,
              detail: { mode: event.mode || 'recent', count: event.count || 0, hasMore: !!event.hasMore },
            });
            }
            // Completion can overtake the compressed chunk. Only that chunk
            // commits data or clears the wait/error, even after a timeout.
            if (historyResponse.requestId) break;
          // Legacy history messages already rendered via assistant output frame data path.
          // This event just signals completion + carries cursors:
          //   mode:'recent' (default) — full pane replay; stamp oldestSeq /
          //     hasMore for the "Load older" hint AND latestSeq so the next
          //     re-entry can ask for a delta.
          //   mode:'delta' — incremental append; only latestSeq is meaningful.
          //     Don't touch hasMore / oldestSeq (those describe the older
          //     end and don't change on a delta tail-load).
            const mode = event.mode === 'delta' ? 'delta' : 'recent';
            const prevState = this.yeaftSessionHistoryState[sessionKey] || {};
            const nextLatest = (Number.isFinite(event.latestSeq) ? event.latestSeq
              : (Number.isFinite(prevState.latestSeq) ? prevState.latestSeq : null));
            const recentFrontier = Number.isFinite(event.nextBeforeSeq)
              ? event.nextBeforeSeq
              : (Number.isFinite(event.oldestSeq)
                ? event.oldestSeq
                : (Number.isFinite(prevState.serverOldestFetchedSeq)
                  ? prevState.serverOldestFetchedSeq
                  : (Number.isFinite(prevState.oldestSeq) ? prevState.oldestSeq : null)));
            const nextState = mode === 'delta'
              ? {
                  ...prevState,
                  loaded: true,
                  loading: false,
                  latestSeq: nextLatest,
                  syncingAfterSeq: null,
                  count: (prevState.count || 0) + (event.count || 0),
                }
              : {
                  ...prevState,
                  loaded: true,
                  loading: false,
                  hasMore: !!event.hasMore,
                  serverHasMore: !!event.hasMore,
                  oldestSeq: recentFrontier,
                  serverOldestFetchedSeq: recentFrontier,
                  count: (typeof event.count === 'number') ? event.count : 0,
                  latestSeq: nextLatest,
                  syncingAfterSeq: null,
                };
            this.yeaftSessionHistoryState = {
              ...this.yeaftSessionHistoryState,
              [sessionKey]: nextState,
            };
            const activeKey = yeaftHistoryIdentityKey(
              responseAgentId ? this.currentAgent : null,
              this.yeaftActiveSessionFilter ?? null,
            );
            if (sessionKey === activeKey) {
              if (mode === 'recent') {
                this.yeaftHasMoreHistory = nextState.hasMore;
                this.yeaftOldestLoadedSeq = nextState.serverOldestFetchedSeq;
              }
              this.yeaftLoadingMoreHistory = false;
            } else if (this.yeaftLoadingMoreHistory) {
              const activeState = this.yeaftSessionHistoryState[activeKey] || null;
              this.yeaftLoadingMoreHistory = !!activeState?.loading;
            }
          }
          break;

        // ★ task-334-ui-a + 334h: VP library snapshot + live diff.
        case 'vp_snapshot': {
          // Lazy import to avoid circular dep at module load.
          const vp = window.Pinia?.useVpStore?.() || (window.__useVpStore && window.__useVpStore());
          // fix-session-restore-modal-unify: thread `msg.agentId` (server
          // stamps it on the yeaft_output envelope at agent-output relay)
          // so the store can track which agent the cached roster belongs
          // to and the modal can detect agent switches that need a
          // fresh subscribe.
          if (vp) vp.applySnapshot(event, msg.agentId || null, msg.requestId || null);
          break;
        }
        case 'vp_snapshot_error': {
          const vp = window.Pinia?.useVpStore?.() || (window.__useVpStore && window.__useVpStore());
          if (vp) vp.failSnapshot(msg.agentId || null, msg.requestId || null, event.error || event.message || 'VP library request failed');
          break;
        }
        case 'vp_updated': {
          // task-334h: live diff. `event.reason` (persona.edit / traits.edit /
          // manual.reload) is surfaced through the store for 334-ui-b badge
          // refresh cues. Missing reason is tolerated (back-compat).
          const vp = window.Pinia?.useVpStore?.() || (window.__useVpStore && window.__useVpStore());
          if (vp && event.vp) vp.upsert(event.vp, event.reason, msg.agentId || null);
          break;
        }
        case 'vp_removed': {
          // task-334h: live diff. Reason is always 'file.removed' on-wire.
          const vp = window.Pinia?.useVpStore?.() || (window.__useVpStore && window.__useVpStore());
          if (vp && event.vpId) vp.remove(event.vpId, event.reason, msg.agentId || null);
          break;
        }

        // ★ task-334-ui-g: CRUD ack. Each pending request resolves via the
        // requestId map set up by `vpCrudRequest`.
        case 'vp_crud_result': {
          const pending = this._vpCrudPending && this._vpCrudPending.get(event.requestId);
          if (pending) {
            this._vpCrudPending.delete(event.requestId);
            pending.resolve({
              ok: !!event.ok,
              op: event.op,
              vpId: event.vpId,
              vp: event.vp,
              error: event.error || null,
            });
          }
          break;
        }

        case 'scheduled_task_notification':
          scheduledTaskHelpers.acceptScheduledTaskNotification(this, event, msg.agentId);
          break;

        // ★ task-334m: Group snapshot + roster delta + CRUD ack.
        case 'group_list_updated':
        case 'session_list_updated':
        case 'yeaft_session_hydrate': {
          // fix-yeaft-session-server-persistence: `yeaft_session_hydrate`
          // is the server-side replay on get_agents — payload shape
          // matches a snapshot but the message arrives before any agent
          // has gone through `session_ready`, so the unified sidebar can
          // render the user's full cross-agent yeaft session list on
          // reload before any agent connects.
          const gs = window.Pinia?.useSessionsStore?.() || (window.__useSessionsStore && window.__useSessionsStore());
          const rows = event.sessions || [];
          if (event.projectsAuthoritative === true && Array.isArray(event.projects)) {
            this.applySessionCatalogSnapshot(this.sessionCatalog, event.projects, null, { authoritative: false });
          } else if (Array.isArray(event.projects) && msg.agentId) {
            this.applyLegacyProjectSnapshot(event.projects, msg.agentId);
          }
          if (event.type !== 'yeaft_session_hydrate'
              && this.yeaftSessionHydrateRequestId
              && this.yeaftSessionInventoryCompleteSupported === true) {
            handlerHelpers.bufferYeaftSessionInventorySlice(this, { agentId: msg.agentId, sessions: rows }, { live: true });
            break;
          }
          const prevGroupId = gs ? (gs.activeSessionId || null) : null;
          const prevAgentId = gs?.activeSessionKey
            ? gs.sessions?.[gs.activeSessionKey]?.agentId || null
            : null;
          // msg.agentId is stamped on yeaft_output envelopes by the
          // server relay (since v0.1.882). Pass it through so the
          // sessions store can keep per-agent rosters in the unified
          // sidebar. Older agents/servers omit the field — the store
          // falls back to the legacy whole-replacement path.
          if (gs) {
            gs.applySnapshot(rows, msg.agentId || null, {
              authoritative: event.type !== 'yeaft_session_hydrate' && Array.isArray(event.sessions),
            });
            scheduledTaskHelpers.reconcileScheduledTaskNotifications(this, rows, msg.agentId);
            this._hasHandledYeaftSessionHydrate = true;
            this.yeaftSessionHydrateError = null;
          }
          const newGroupId = gs ? (gs.activeSessionId || null) : null;
          const newAgentId = gs?.activeSessionKey
            ? gs.sessions?.[gs.activeSessionKey]?.agentId || null
            : null;
          // A stable Session may still need a history bootstrap after a new
          // Agent snapshot. Selection changes already bootstrap in the store.
          if (this.currentView === 'yeaft' && newGroupId && newGroupId === prevGroupId
              && newAgentId === prevAgentId) {
            const targetAgentId = newAgentId || resolveAgentIdForSession(this, newGroupId, msg.agentId || null);
            const sessionState = this.yeaftSessionHistoryState[yeaftHistoryIdentityKey(targetAgentId, newGroupId)];
            if (msgHelpers.shouldForceHydrateActiveYeaftSession(newGroupId, prevGroupId, sessionState)) {
              this.setActiveSessionFilter(newGroupId, { agentId: targetAgentId, force: true, remember: false });
            }
          }
          break;
        }
        case 'group_roster_changed':
        case 'session_roster_changed': {
          const gs = window.Pinia?.useSessionsStore?.() || (window.__useSessionsStore && window.__useSessionsStore());
          if (gs) gs.applyRosterChange(event, msg.agentId || null);
          break;
        }
        case 'yeaft_session_crud_result':
        case 'group_crud_result':
        case 'session_crud_result': {
          const gs = window.Pinia?.useSessionsStore?.() || (window.__useSessionsStore && window.__useSessionsStore());
          // applyCrudResult above receives agentId via the second argument
          // (out-of-band). The promise path below carries agentId on the
          // payload itself because callers await a single flattened object
          // and have no envelope context. Keep these two channels in sync
          // if you change the wire-stamping rule.
          const pending = this._sessionCrudPending && this._sessionCrudPending.get(event.requestId);
          if (!pending && event.op === 'update_config'
              && typeof event.requestId === 'string' && event.requestId.startsWith(LOCAL_SCENE_REQUEST_PREFIX)) break;
          // Branch acknowledgements are broadcast for inventory updates. Only
          // the initiating tab may focus it, and another Agent must not settle
          // this tab's request even if it echoes the same request id.
          if (pending && (event.op === 'update_config' || pending.op === 'update_config') && (
            pending.op !== event.op || pending.agentId !== msg.agentId
            || (event.sessionId && event.sessionId !== pending.sessionId)
            || pending.connectionGeneration !== Number(this.chatHistoryConnectionGeneration || 0)
            || pending.authGeneration !== Number(useAuthStore().authGeneration || 0)
          )) break;
          const isTaskResult = event.op === 'update_task' || event.op === 'run_task';
          const isPendingTask = pending?.op === 'update_task' || pending?.op === 'run_task';
          if (pending && (isTaskResult || isPendingTask) && (pending.op !== event.op
              || pending.agentId !== msg.agentId
              || (event.session?.id && event.session.id !== pending.sessionId)
              || pending.connectionGeneration !== Number(this.chatHistoryConnectionGeneration || 0)
              || pending.authGeneration !== Number(useAuthStore().authGeneration || 0))) break;
          const isBranchResult = event.op === 'copy' || event.op === 'merge';
          if (pending && (isBranchResult || pending.op === 'copy' || pending.op === 'merge') && (pending.op !== event.op
              || pending.agentId !== msg.agentId
              || (event.sourceSessionId && event.sourceSessionId !== pending.sessionId)
              || (event.op === 'merge' && (event.otherSessionId !== pending.otherSessionId
                || event.sourceSessionId !== pending.sessionId)))) break;
          if (isBranchResult && event.session?.agentId && event.session.agentId !== msg.agentId) break;
          if (isBranchResult && pending && (
            pending.connectionGeneration !== Number(this.chatHistoryConnectionGeneration || 0)
            || pending.authGeneration !== Number(useAuthStore().authGeneration || 0)
          )) {
            this._sessionCrudPending.delete(event.requestId);
            pending.resolve({ ok: false, op: pending.op, error: { code: 'stale_request' } });
            break;
          }
          if (pending && (event.op === 'list' || pending.op === 'list') && (
            event.op !== pending.op || (msg.agentId && pending.agentId && msg.agentId !== pending.agentId)
          )) break;
          const isListResult = event.ok && event.op === 'list';
          const suppressAutoSelect = pending?.suppressAutoSelect === true;
          if ((isBranchResult || isListResult) && Array.isArray(event.projects)) {
            if (event.projectsAuthoritative === true) {
              this.applySessionCatalogSnapshot(this.sessionCatalog, event.projects, null, { authoritative: false });
            } else if (isListResult && msg.agentId) {
              this.applyLegacyProjectSnapshot(event.projects, msg.agentId);
            }
          }
          if (this.yeaftSessionHydrateRequestId && this.yeaftSessionInventoryCompleteSupported === true
              && event.ok && event.op === 'list' && Array.isArray(event.sessions)) {
            // A successful direct Agent list is useful even if the Server's
            // replay later fails. Apply it below and also keep it at commit.
            handlerHelpers.bufferYeaftSessionInventorySlice(this, { agentId: msg.agentId, sessions: event.sessions }, {
              live: true, suppressAutoSelect,
            });
          }
          handlerHelpers.bufferYeaftSessionCrudDelta(this, event, msg.agentId || null);
          // The initiating create/restore/branch UI owns navigation.
          if (gs) gs.applyCrudResult(event, msg.agentId || null, {
            authoritative: isListResult === true,
            suppressAutoSelect,
          });
          if (event.ok && event.op === 'delete' && event.sessionId && msg.agentId) {
            this.clearYeaftHistoryMemory({
              agentId: msg.agentId,
              sessionId: event.sessionId,
            });
          }
          if (pending) {
            const finish = () => {
              if (this._sessionCrudPending?.get(event.requestId) !== pending) return;
              this._sessionCrudPending.delete(event.requestId);
              // fix-yeaft-create-not-opened: the agent's session meta payload
              // does NOT carry an `agentId` field (the agent doesn't know its
              // own server-assigned id). The server stamps `msg.agentId` on
              // the envelope, but if we resolve the promise with the bare
              // `event.session`, the modal's `created.agentId` is undefined
              // and the cross-agent `selectAgent(owner)` short-circuits —
              // leaving `currentAgent` on the wrong agent so the new session
              // appears to "not open / not show up on the right side".
              // Stamp the envelope's agentId onto the resolved group payload
              // so callers see a wire-coherent shape. Agent payload wins if
              // it ever does start stamping (non-empty values only — an
              // empty-string agentId is treated as absent).
              const rawSession = event.session || event.group || null;
              const sessionWithAgent = (rawSession && msg.agentId && !rawSession.agentId)
                ? { ...rawSession, agentId: msg.agentId }
                : rawSession;
              const resolvedSessionId = event.sessionId || null;
              const resolvedSessionList = event.sessions || null;
              pending.resolve({
                ok: !!event.ok,
                op: event.op,
                session: sessionWithAgent,
                sessionId: resolvedSessionId,
                sourceSessionId: event.sourceSessionId || null,
                otherSessionId: event.otherSessionId || null,
                sessions: resolvedSessionList,
                projects: Array.isArray(event.projects) ? event.projects : null,
                config: event.config || null,
                error: event.error || null,
              });
            };
            void finish();
          }
          break;
        }

        // ★ task-301 Part 2: real-store push from agent.
        // H2.f.6: thread_list_updated never arrives anymore — bridge stopped
        // emitting. Case removed; legacy replay would silently fall through.

        // (2026-05-13) `yeaft_summary_history` / `yeaft_feature_crud_result`
        // cases removed along with the Feature system.

        // H2.f.6: thread_merged / thread_forked / *_failed cases removed —
        // bridge no longer emits them.

        // task-fix: per-VP typing indicator (group chat only).
        //   vp_typing_start → increment yeaftVpTyping[vpId]
        //   vp_typing_end   → decrement; delete when 0 so the getter lookup
        //                     returns falsy without retaining dead keys.
        // We use `{ ...obj }` reassignment to ensure Pinia/Vue picks up the
        // change (the state is declared as a plain object, not reactive
        // per-key). Cheap because it only holds entries for VPs currently
        // typing — usually 0–5.
        case 'vp_turn_start': {
          if (!event.turnId || !event.vpId) break;
          clearYeaftRetryableTurn(this, {
            agentId: msg.agentId || null,
            sessionId: event.sessionId || msg.sessionId || null,
            turnId: event.turnId,
            clearVpError: true,
          });
          if (event.retry === true) {
            reopenQueryProgress(this, msg.agentId, envelopeConversationId, event.turnId);
            prepareYeaftTurnForRetryResume(this, {
              agentId: msg.agentId || null,
              sessionId: event.sessionId || msg.sessionId || null,
              vpId: event.vpId,
              turnId: event.turnId,
              conversationId: resolveYeaftEnvelopeConversationId(this, msg.agentId || null, msg.conversationId),
            });
          }
          const turnKey = yeaftTurnIdentityKey(msg.agentId || null, event.turnId) || event.turnId;
          this.activeVpTurns = {
            ...this.activeVpTurns,
            [turnKey]: {
              agentId: msg.agentId || null,
              turnId: event.turnId,
              userTurnId: event.userTurnId || msg.userTurnId || null,
              vpId: event.vpId,
              sessionId: event.sessionId || null,
              threadId: event.threadId || 'main',
              conversationId: msg.conversationId || null,
              connectionGeneration: Number(this.chatHistoryConnectionGeneration || 0),
              isStreaming: true,
              startedAt: event.ts || Date.now(),
            },
          };
          if (event.sessionId) {
            const processingKey = yeaftSessionIdentityKey(msg.agentId || null, event.sessionId);
            this.yeaftProcessingSessions = {
              ...this.yeaftProcessingSessions,
              ...(processingKey ? { [processingKey]: true } : { [event.sessionId]: true }),
            };
            const startedRootId = event.userTurnId || msg.userTurnId
              || lookupYeaftRootIdForTurn(this, msg.agentId || null, event.sessionId, event.turnId);
            this.recordYeaftSessionPreview(event.sessionId, msg.agentId || null, {
              beginTurn: true,
              turnId: event.turnId,
              rootId: startedRootId,
              at: event.ts || Date.now(),
            });
          }
          break;
        }
        case 'vp_turn_end': {
          if (!event.turnId) break;
          const turnKey = yeaftTurnStateKey(this, msg.agentId || null, event.turnId);
          const removed = this.activeVpTurns?.[turnKey];
          const endedSessionId = event.sessionId || removed?.sessionId || null;
          const terminalSessionId = endedSessionId;
          const terminalAgentId = msg.agentId || removed?.agentId || null;
          const terminalVpId = event.vpId || removed?.vpId || null;
          const terminalRootId = event.userTurnId || msg.userTurnId || removed?.userTurnId
            || lookupYeaftRootIdForTurn(this, terminalAgentId, terminalSessionId, event.turnId);
          if (event.reason !== 'errored' && event.reason !== 'error') {
            clearYeaftRetryableTurn(this, {
              agentId: terminalAgentId,
              sessionId: terminalSessionId,
              turnId: event.turnId,
            });
          }
          this.completeYeaftTurnRuntime({ agentId: terminalAgentId, sessionId: terminalSessionId,
            vpId: terminalVpId, turnId: event.turnId, conversationId: envelopeConversationId });
          // Per-message lifecycle: flip every in-flight assistant message
          // owned by this VP/turn from 'pending' to the terminal status
          // carried on `event.reason` (end_turn → completed; route_forward
          // → completed; aborted → aborted; errored → errored). VP status
          // is a separate axis — this is the source of truth for "is this
          // assistant turn done".
          const reasonToStatus = {
            end_turn: 'completed',
            route_forward: 'completed',
            aborted: 'aborted',
            errored: 'errored',
            error: 'errored',
            cancelled: 'cancelled',
            canceled: 'cancelled',
          };
          const nextStatus = reasonToStatus[event.reason] || 'completed';
          const stampedAt = Date.now();
          const conv = resolveYeaftEnvelopeConversationId(this, msg.agentId || null, msg.conversationId);
          const hasConvRows = Boolean(conv && Array.isArray(this.messagesMap[conv]));
          let rows = hasConvRows ? this.messagesMap[conv] : null;
          if (hasConvRows) {
            let mutated = markTurnResponseKinds(rows, event);
            // Stamp EVERY pending assistant row owned by this turn — not
            // just the last. A turn that produced multiple assistant
            // rows (text, then tool_use, then more text) needs all of
            // them flipped, or earlier rows sit in 'pending' forever.
            // Walk forward from the user message that opened this turn
            // for determinism; reducer is idempotent so order doesn't
            // strictly matter, but forward walk keeps the per-row
            // semantics readable when debugging.
            for (let i = 0; i < rows.length; i++) {
              const m = rows[i];
              if (!m || m.type !== 'assistant') continue;
              const mSessionId = m.sessionId ?? m.groupId;
              if (event.sessionId && mSessionId && mSessionId !== event.sessionId) continue;
              if (event.vpId && m.speakerVpId && m.speakerVpId !== event.vpId) continue;
              if (event.turnId && m.turnId && m.turnId !== event.turnId) continue;
              // Metadata is independently terminal: result may have been lost.
              // Never leave a completed response looking like a live stream.
              if (m.isStreaming) { m.isStreaming = false; mutated = true; }
              // The preceding result or status reconciliation may have settled
              // the row already. Exact terminal evidence remains authoritative.
              if (m.status && m.status !== 'pending'
                  && m.turnEndDetail?.code !== 'runtime_reconciled'
                  && !((m.status === 'completed' || m.status === nextStatus) && m.turnId === event.turnId)) continue;
              m.status = nextStatus;
              m.turnEndAt = stampedAt;
              m.turnEndReason = event.reason || null;
              if (event.detail) m.turnEndDetail = event.detail;
              else if (m.turnEndDetail?.code === 'runtime_reconciled') delete m.turnEndDetail;
              if (Number.isFinite(event.durationMs)) m.turnDurationMs = event.durationMs;
              mutated = true;
            }
            if (mutated) {
              rows = rows.slice();
              this.messagesMap = { ...this.messagesMap, [conv]: rows };
            }
          }
          if (terminalSessionId) {
            if (event.reason === 'end_turn') {
              const replyPreview = rows
                ? extractLatestAssistantPreview(rows, terminalSessionId, event.turnId || null)
                : { text: '', at: 0, turnId: null };
              this.recordYeaftSessionPreview(terminalSessionId, terminalAgentId, {
                clearAsk: true,
                askTurnId: event.turnId || null,
                finalizeTurn: true,
                turnId: event.turnId || null,
                rootId: terminalRootId,
                text: replyPreview.text,
                at: replyPreview.at || stampedAt,
                kind: 'assistant',
              });
              const resolvedAgentId = resolveAgentIdForSession(this, terminalSessionId, terminalAgentId);
              const finalizedEntry = resolvedAgentId
                ? this.yeaftSessionReplyPreviewByKey?.[yeaftCatalogKey(resolvedAgentId, terminalSessionId)]
                : null;
              const rootKey = terminalRootId || (event.turnId ? `turn:${event.turnId}` : null);
              const roots = finalizedEntry?.roots || {};
              const rootEntry = roots[rootKey]
                || Object.values(roots).find(root => Object.hasOwn(root.executions, event.turnId));
              const rootHasText = Boolean(
                replyPreview.text
                || rootEntry?.finalizedText
                || (!rootEntry && finalizedEntry?.text && (!event.turnId || !finalizedEntry.turnId || finalizedEntry.turnId === event.turnId)),
              );
              const rootHasLive = Boolean(rootEntry?.hasLiveExecution);
              const activeTasks = resolvedAgentId
                ? this.yeaftActiveTasksBySession?.[yeaftHistoryIdentityKey(resolvedAgentId, terminalSessionId)]
                : null;
              const hasRunningModelReentry = Boolean(activeTasks && Object.values(activeTasks).some(task => {
                if (!isModelReentryTask(task)) return false;
                const taskRootId = task.source?.userTurnId || task.source?.causalRootId || null;
                return !taskRootId || !terminalRootId || taskRootId === terminalRootId;
              }));
              if (endedSessionId && (rootHasText || rootHasLive || !hasRunningModelReentry)) {
                this.markYeaftSessionUnread(endedSessionId, terminalAgentId || msg.agentId || null);
                const unreadAgentId = terminalAgentId || msg.agentId || null;
                if (rootHasText && rootKey && this.isYeaftSessionUnread(endedSessionId, unreadAgentId)) {
                  this.recordYeaftSessionPreview(endedSessionId, unreadAgentId, {
                    markUnreadReplyRoot: rootEntry?.rootId || rootKey,
                    turnId: event.turnId,
                  });
                }
              }
            } else {
              this.recordYeaftSessionPreview(terminalSessionId, terminalAgentId, {
                clearAsk: true,
                askTurnId: event.turnId || null,
                cancelTurn: true,
                turnId: event.turnId || null,
                rootId: terminalRootId,
                reason: event.reason || null,
              });
            }
          }
          if (hasConvRows) {
            // The provider `result` normally arrives first, but metadata is the
            // guaranteed terminal boundary for every VP. Re-prune idempotently
            // here so dropped/reordered data frames cannot leave live rows
            // resident forever.
            this.pruneConversationMessageRetention(conv, terminalSessionId, terminalAgentId);
          }
          break;
        }
        case 'yeaft_turn_aborted': {
          const explicitTurnIds = Array.isArray(event.turnIds) ? event.turnIds.filter(Boolean) : [];
          if (event.turnId) explicitTurnIds.push(event.turnId);
          if (event.success === true) {
            retireQueryProgress(this, msg.agentId, envelopeConversationId, explicitTurnIds);
            for (const abortedTurnId of explicitTurnIds) {
              clearYeaftRetryableTurn(this, {
                agentId: msg.agentId || null,
                sessionId: event.sessionId || msg.sessionId || null,
                turnId: abortedTurnId,
              });
            }
          }
          const targetSessionId = event.sessionId || null;
          const targetVpId = event.vpId || null;
          const removeIds = new Set();
          for (const turnId of explicitTurnIds) {
            const turnKey = yeaftTurnStateKey(this, msg.agentId || null, turnId);
            const row = this.activeVpTurns?.[turnKey] || null;
            if (!row || matchesYeaftRuntimeIdentity(row, row.sessionId, msg.agentId || null)) removeIds.add(turnKey);
          }
          if (targetVpId && explicitTurnIds.length === 0) {
            for (const [turnId, info] of Object.entries(this.activeVpTurns || {})) {
              if (!info || info.vpId !== targetVpId) continue;
              if (!matchesYeaftRuntimeIdentity(info, targetSessionId, msg.agentId || null)) continue;
              removeIds.add(turnId);
            }
          }
          if (removeIds.size === 0) break;
          let removedSessionId = targetSessionId;
          const activeRest = { ...(this.activeVpTurns || {}) };
          const stoppingRest = { ...(this.stoppingVpTurnIds || {}) };
          for (const turnId of removeIds) {
            const removed = activeRest[turnId];
            if (!removedSessionId && removed?.sessionId) removedSessionId = removed.sessionId;
            delete activeRest[turnId];
            delete stoppingRest[turnId];
          }
          this.activeVpTurns = activeRest;
          this.stoppingVpTurnIds = stoppingRest;
          if (removedSessionId) {
            if (explicitTurnIds.length > 0) {
              for (const abortedTurnId of explicitTurnIds) {
                this.recordYeaftSessionPreview(removedSessionId, msg.agentId || null, {
                  clearAsk: true,
                  askTurnId: abortedTurnId,
                  cancelTurn: true,
                  turnId: abortedTurnId,
                });
              }
            } else {
              this.recordYeaftSessionPreview(removedSessionId, msg.agentId || null, {
                clearAsk: true,
                cancelTurn: true,
              });
            }
          }
          this.clearYeaftSessionProcessingIfIdle(removedSessionId || null, { agentId: msg.agentId || null });
          break;
        }
        case 'yeaft_aborted': {
          if (Array.isArray(event.aborted)) retireQueryProgress(this, msg.agentId, envelopeConversationId, event.aborted);
          const sessionId = event.sessionId || msg.sessionId || null;
          if (sessionId) {
            this.recordYeaftSessionPreview(sessionId, msg.agentId || null, { clearAsk: true, cancelTurn: true });
            this.activeVpTurns = Object.fromEntries(
              Object.entries(this.activeVpTurns || {}).filter(([, info]) => (
                !matchesYeaftRuntimeIdentity(info, sessionId, msg.agentId || null)
              ))
            );
            this.stoppingVpTurnIds = Object.fromEntries(
              Object.entries(this.stoppingVpTurnIds || {}).filter(([turnId]) => this.activeVpTurns?.[turnId])
            );
            clearLiveSessionTurns(this, msg.agentId || null, sessionId);
            clearYeaftRetryableTurnsForScope(this, msg.agentId || null, sessionId);
            this.vpStatuses = Object.fromEntries(
              Object.entries(this.vpStatuses || {}).filter(([, status]) => (
                !matchesYeaftRuntimeIdentity(status, sessionId, msg.agentId || null)
              ))
            );
            this.clearYeaftSessionProcessingIfIdle(sessionId, {
              agentId: msg.agentId || null,
              ignoreStatuses: true,
            });
          } else if (event.all) {
            clearYeaftAgentRuntimeState(this, msg.agentId || null);
          }
          break;
        }
        // vp_typing_* coexists with vp_status_changed on purpose. They serve
        // two different display surfaces with different lifetimes:
        //   - `vp_typing_start` / `vp_typing_end` drive the three-dot
        //     animation next to a VP's avatar inside an *in-flight assistant
        //     bubble* (VpSpeakerHeader). It's a refcount because overlapping
        //     enqueues to the same VP should keep the dots on continuously.
        //   - `vp_status_changed` drives the *VP timeline pane* row label
        //     (typing / thinking / streaming / tool / error / offline). It's
        //     a state machine, not a refcount — exactly one state per VP.
        // Folding them into one event would force the timeline pane to
        // re-derive "is the dot animating?" from the state machine, and
        // would force the avatar dots to round-trip through a state that
        // doesn't care about overlap. Cheaper to keep them as two thin
        // streams over the same wire.
        case 'vp_typing_start': {
          if (!event.vpId) break;
          // Nest by conversationId so Yeaft typing state never leaks into
          // the Chat view (cross-mode state leak). The conversationId rides
          // on the yeaft_output envelope (msg.conversationId) — fall back to
          // the current Yeaft session id if absent.
          const convId = resolveYeaftEnvelopeConversationId(this, msg.agentId || null, msg.conversationId);
          if (!convId) break;
          this.yeaftVpTyping = incVpTyping(this.yeaftVpTyping, convId, event.vpId);
          break;
        }
        case 'vp_typing_end': {
          if (!event.vpId) break;
          const convId = resolveYeaftEnvelopeConversationId(this, msg.agentId || null, msg.conversationId);
          if (!convId) break;
          this.yeaftVpTyping = decVpTyping(this.yeaftVpTyping, convId, event.vpId);
          break;
        }

        // vp-status (2026-05-15): authoritative status from the agent
        // broker. We mirror the row into `this.vpStatuses` and let the
        // vp-timeline helper read from there. No reverse-inference from
        // `messages[].isStreaming` any more — that flag is a UI artifact
        // and was the root cause of the "stuck on streaming" bug.
        //
        // The Web adds the Agent id to the broker's Session + VP key because
        // it aggregates multiple Agent brokers in one state table.
        case 'vp_status_changed': {
          if (retiredEnvelopeConversation || !event.vpId || !event.state) break;
          if (eventConversationId) {
            const owner = yeaftWatchdogOwner(phaseEvent);
            if (event.state === 'thinking' || event.state === 'retrying' || event.state === 'tool') {
              watchdogHelpers.pauseYeaftWatchdog(
                this,
                eventConversationId,
                `${event.state}:${owner}`,
              );
            } else if (event.state === 'streaming' || event.state === 'idle' || event.state === 'error') {
              for (const phase of ['thinking', 'retrying', 'tool']) {
                watchdogHelpers.resumeYeaftWatchdog(this, eventConversationId, `${phase}:${owner}`);
              }
            }
          }
          const sessionId = event.sessionId || event.groupId || msg.sessionId || null;
          const agentId = msg.agentId || null;
          const k = vpStatusKey(agentId, sessionId, event.vpId);
          const nextStatus = {
            agentId,
            conversationId: envelopeConversationId,
            connectionGeneration: Number(this.chatHistoryConnectionGeneration || 0),
            state: event.state,
            errorDetail: event.state === 'error' ? normalizeTimelineErrorDetail(event.errorDetail) : null,
            since: event.since || Date.now(),
            turnId: event.turnId || null,
            threadId: event.threadId || 'main',
            runningThreadCount: event.runningThreadCount || 0,
            ...(Array.isArray(event.threads) ? { threads: event.threads } : {}),
            title: event.title || '',
            sessionId,
            vpId: event.vpId,
          };
          this.vpStatuses = {
            ...this.vpStatuses,
            [k]: nextStatus,
          };
          retireSettledQueryProgress(this, agentId, msg.conversationId, [nextStatus]);
          this.reconcileYeaftRuntimeFromStatuses(msg, [nextStatus], { sessionId, vpId: event.vpId });
          if (sessionId && YEAFT_RUNNING_VP_STATES.has(event.state)) {
            const processingKey = yeaftSessionIdentityKey(agentId, sessionId);
            this.yeaftProcessingSessions = {
              ...this.yeaftProcessingSessions,
              ...(processingKey ? { [processingKey]: true } : { [sessionId]: true }),
            };
            if (event.turnId) {
              const statusRootId = event.userTurnId || msg.userTurnId
                || lookupYeaftRootIdForTurn(this, agentId, sessionId, event.turnId);
              this.recordYeaftSessionPreview(sessionId, agentId, {
                beginTurn: true,
                turnId: event.turnId,
                rootId: statusRootId,
                at: event.since || Date.now(),
              });
            }
          } else if (sessionId) {
            this.clearYeaftSessionProcessingIfIdle(sessionId, { agentId });
          }
          break;
        }
        case 'vp_status_snapshot': {
          if (retiredEnvelopeConversation || (event.sessionId != null && msg.sessionId != null && event.sessionId !== msg.sessionId)) break;
          // Bulk hydrate. Snapshot scoping (see broker JSDoc):
          //   - sessionId == null → unscoped, replace the WHOLE table.
          //     This is what session_ready / reset broadcasts use, so
          //     the frontend's mirror always matches the agent's table
          //     after a reconnect.
          //   - sessionId === '<id>' → scoped, replace just that session's
          //     slice. Other sessions' entries survive.
          const eventSessionId = event.sessionId;
          const statuses = (Array.isArray(event.statuses) ? event.statuses : []).flatMap(row => {
            if (!row?.vpId) return [];
            const sessionId = row.sessionId || row.groupId || eventSessionId || null;
            return eventSessionId == null || sessionId === eventSessionId ? [{ ...row, sessionId }] : [];
          });
          if (eventSessionId == null) {
            const next = { ...(this.vpStatuses || {}) };
            if (msg.agentId) {
              for (const [k, row] of Object.entries(next)) {
                if (!row?.agentId || row.agentId === msg.agentId) delete next[k];
              }
            } else {
              for (const k of Object.keys(next)) delete next[k];
            }
            for (const row of statuses) {
              if (!row || !row.vpId) continue;
              const rowSessionId = row.sessionId || row.groupId || eventSessionId || null;
              const k = vpStatusKey(msg.agentId || null, rowSessionId, row.vpId);
              next[k] = {
                agentId: msg.agentId || null,
                conversationId: envelopeConversationId,
                connectionGeneration: Number(this.chatHistoryConnectionGeneration || 0),
                state: row.state,
                errorDetail: row.state === 'error' ? normalizeTimelineErrorDetail(row.errorDetail) : null,
                since: row.since || Date.now(),
                turnId: row.turnId || null,
                threadId: row.threadId || 'main',
                runningThreadCount: row.runningThreadCount || 0,
                ...(Array.isArray(row.threads) ? { threads: row.threads } : {}),
                title: row.title || '',
                sessionId: rowSessionId,
                vpId: row.vpId,
              };
            }
            this.vpStatuses = next;
          } else {
            const merged = { ...this.vpStatuses };
            // Drop every existing row for this sessionId, regardless of
            // the map's internal key. Iterating by entry.sessionId (not
            // by key shape) means a stray null-session leak in the table
            // doesn't haunt subsequent scoped reconnects.
            for (const [k, v] of Object.entries(merged)) {
              if (v && v.sessionId === eventSessionId
                  && (!msg.agentId || !v.agentId || v.agentId === msg.agentId)) delete merged[k];
            }
            for (const row of statuses) {
              if (!row || !row.vpId) continue;
              const rowSessionId = row.sessionId || row.groupId || eventSessionId || null;
              const k = vpStatusKey(msg.agentId || null, rowSessionId, row.vpId);
              merged[k] = {
                agentId: msg.agentId || null,
                conversationId: envelopeConversationId,
                connectionGeneration: Number(this.chatHistoryConnectionGeneration || 0),
                state: row.state,
                errorDetail: row.state === 'error' ? normalizeTimelineErrorDetail(row.errorDetail) : null,
                since: row.since || Date.now(),
                turnId: row.turnId || null,
                threadId: row.threadId || 'main',
                runningThreadCount: row.runningThreadCount || 0,
                ...(Array.isArray(row.threads) ? { threads: row.threads } : {}),
                title: row.title || '',
                sessionId: rowSessionId,
                vpId: row.vpId,
              };
            }
            this.vpStatuses = merged;
          }
          const prevProcessing = this.yeaftProcessingSessions || {};
          const nextProcessing = projectYeaftProcessingSnapshot(
            this,
            msg.agentId || null,
            statuses,
            eventSessionId == null ? null : eventSessionId,
          );
          this.yeaftProcessingSessions = nextProcessing;
          for (const key of Object.keys(prevProcessing)) {
            if (!prevProcessing[key] || nextProcessing[key]) continue;
            const sep = key.indexOf('\u001f');
            if (sep > 0) {
              const aid = key.slice(0, sep);
              const sid = key.slice(sep + 1);
              if (aid && sid) clearCosmosDismissedSignalsForScope(this, { agentId: aid, sessionId: sid, kinds: ['running'] });
            } else if (msg.agentId && key) {
              clearCosmosDismissedSignalsForScope(this, { agentId: msg.agentId, sessionId: key, kinds: ['running'] });
            }
          }
          const snapshotGen = Number(this.chatHistoryConnectionGeneration || 0);
          if (msg.agentId) {
            if (eventSessionId == null) {
              this.yeaftVpStatusSnapshotByAgent = {
                ...(this.yeaftVpStatusSnapshotByAgent || {}),
                [msg.agentId]: { generation: snapshotGen, conversationId: envelopeConversationId || null },
              };
            } else {
              const snapSessionKey = yeaftSessionIdentityKey(msg.agentId, eventSessionId);
              if (snapSessionKey) {
                this.yeaftVpStatusSnapshotBySession = {
                  ...(this.yeaftVpStatusSnapshotBySession || {}),
                  [snapSessionKey]: { generation: snapshotGen, conversationId: envelopeConversationId || null },
                };
              }
            }
            // Drop retired previous-generation `session_turns` entries within this
            // snapshot's scope so background sessions that finished during disconnect
            // cannot stay stuck in running.
            const prevTurns = this.yeaftSessionTurnsBySession || {};
            let turnsChanged = false;
            const nextTurns = {};
            const agentPrefix = yeaftAgentSessionIdentityPrefix(msg.agentId);
            const targetKey = eventSessionId == null ? null : yeaftSessionIdentityKey(msg.agentId, eventSessionId);
            for (const [tk, row] of Object.entries(prevTurns)) {
              const inScope = targetKey ? tk === targetKey : tk.startsWith(agentPrefix);
              const isStaleRow = inScope && (
                (snapshotGen > 0 && row?.connectionGeneration != null && row.connectionGeneration !== snapshotGen)
                || (envelopeConversationId && row?.conversationId && row.conversationId !== envelopeConversationId)
              );
              if (isStaleRow) {
                turnsChanged = true;
                continue;
              }
              nextTurns[tk] = row;
            }
            if (turnsChanged) this.yeaftSessionTurnsBySession = nextTurns;
          }
          reconcileYeaftReplyPreviewsFromStatuses(this, {
            agentId: msg.agentId || null,
            sessionId: eventSessionId == null ? null : eventSessionId,
            statuses,
          });
          retireSettledQueryProgress(this, msg.agentId, msg.conversationId, statuses);
          reconcileQueryProgressSnapshot(this, msg, statuses);
          if (Array.isArray(event.retryableTurns)) {
            reconcileYeaftRetryableTurns(this, msg, { scopedSessionId: eventSessionId ?? null });
          }
          this.reconcileYeaftRuntimeFromStatuses(msg, statuses, { sessionId: eventSessionId ?? null });
          break;
        }

        case 'yeaft_dream_snapshot':
        case 'yeaft_dream_status':
        case 'yeaft_dream_result':
        case 'dream_progress':
          // Compatibility with older Agents: Dream is no longer a Web feature.
          // Drop these frames without rendering or accumulating their contents.
          break;
      }
    },

    fetchExpertRoleDefinitions() {
      if (this.expertRoleDefinitions) return; // Already cached
      const agentId = this.currentAgent;
      if (!agentId) return;
      this.sendWsMessage({
        type: 'get_expert_roles',
        agentId,
      });
    },
    // ★ task-341: V2 sidebar is the only sidebar. Setter kept as no-op
    // for backward compat; also sweeps the stale localStorage key once.
    setYeaftSidebarEnabled(_enabled) {
      try {
        if (typeof localStorage !== 'undefined') {
          localStorage.removeItem('yeaft-sidebar-enabled');
        }
      } catch (_) { /* ignore storage errors */ }
    },
    // H2.f.6: thread filter / merge / fork / setActive actions removed.
    // setYeaftThreadFilter, clearYeaftThreadFilter, mergeYeaftThread,
    // forkYeaftThread, setActiveThread no longer exist.

    // ★ task-334-ui-g: VP CRUD request dispatcher.
    // Wraps `yeaft_vp_{create,update,delete,read}` in a Promise that
    // resolves when the matching `vp_crud_result` arrives (or times out
    // after 10s so the modal never hangs on a dropped WS). Returns a
    // uniform `{ok, op, vpId, vp?, error?}` shape regardless of op.
    //
    //   op      data shape
    //   create  { vpId, displayName, role, traits, modelHint, persona }
    //   update  same (vpId immutable)
    //   delete  vpId (string)
    //   read    vpId (string)
    vpCrudRequest(op, data) {
      if (!this._vpCrudPending || typeof this._vpCrudPending.get !== 'function') {
        this._vpCrudPending = new Map();
      }
      const requestId = 'vpc_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
      const typeMap = {
        create: 'yeaft_vp_create',
        update: 'yeaft_vp_update',
        delete: 'yeaft_vp_delete',
        read: 'yeaft_vp_read',
      };
      const type = typeMap[op];
      if (!type) {
        return Promise.resolve({ ok: false, op, error: { code: 'bad_op', message: 'unknown op: ' + op } });
      }
      const msg = { type, requestId };
      if (op === 'create' || op === 'update') msg.payload = data || {};
      else msg.vpId = data;

      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          if (this._vpCrudPending && this._vpCrudPending.has(requestId)) {
            this._vpCrudPending.delete(requestId);
            resolve({ ok: false, op, error: { code: 'timeout', message: 'vp_crud timeout' } });
          }
        }, 10000);
        this._vpCrudPending.set(requestId, {
          resolve: (result) => { clearTimeout(timer); resolve(result); },
        });
        this.sendWsMessage(msg);
      });
    },
    // ★ task-334m: Session CRUD request dispatcher. Mirrors vpCrudRequest.
    // Supported ops: list / create / rename / archive / add_member /
    // remove_member / set_default_vp.
    //
    //   op                data shape
    //   list              (ignored)
    //   create            { name, roster?, defaultVpId?, workDir? }  → msg.payload
    //   merge             { sessionId, otherSessionId }      → flat
    //   rename            { sessionId, name }                → flat
    //   archive           { sessionId }                      → flat
    //   add_member        { sessionId, vpId }                → flat
    //   remove_member     { sessionId, vpId }                → flat
    //   set_default_vp    { sessionId, vpId }                → flat
    //
    // Legacy callers may still pass `groupId`; the agent web-bridge accepts
    // both fields, so we pass the payload through as-is.
    sessionCrudRequest(op, data, opts = {}) {
      const { suppressAutoSelect = false } = opts;
      if (!this._sessionCrudPending || typeof this._sessionCrudPending.get !== 'function') {
        this._sessionCrudPending = new Map();
      }
      const sceneWrite = op === 'update_config' && Object.hasOwn(data?.config || {}, 'sceneId');
      const requestId = (sceneWrite ? LOCAL_SCENE_REQUEST_PREFIX : 'grc_')
        + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
      const typeMap = {
        list: 'yeaft_list_sessions',
        create: 'yeaft_create_session',
        copy: 'yeaft_copy_session',
        merge: 'yeaft_merge_sessions',
        rename: 'yeaft_rename_session',
        update: 'yeaft_update_session',
        update_config: 'yeaft_update_session_config',
        update_task: 'yeaft_scheduled_task',
        run_task: 'yeaft_scheduled_task',
        archive: 'yeaft_archive_session',
        delete: 'yeaft_delete_session',
        add_member: 'yeaft_session_add_member',
        remove_member: 'yeaft_session_remove_member',
        set_default_vp: 'yeaft_session_set_default_vp',
        reorder: 'reorder_yeaft_sessions',
        // feat-yeaft-session-restore: read-only probe (lists sessions on
        // disk for a workdir) + write (register that workdir → snapshot
        // rebroadcast). Both go via the flat-merge branch below because
        // their payloads (workDir, sessionId) are top-level on `msg`.
        scan_workdir: 'yeaft_scan_workdir_sessions',
        restore: 'yeaft_restore_session',
      };
      const type = typeMap[op];
      if (!type) {
        return Promise.resolve({ ok: false, op, error: { code: 'bad_op', message: 'unknown op: ' + op } });
      }
      const msg = { type, requestId };
      if (op === 'create') msg.payload = data || {};
      else if (data && typeof data === 'object') Object.assign(msg, data);
      if (op === 'update_task') msg.op = 'update';
      if (op === 'run_task') msg.op = 'run';
      // Per-message agentId override — lets the create modal send the new
      // session to a chosen agent rather than the active one. Server will
      // fall back to client.currentAgent when omitted.
      const overrideAgentId = opts && opts.agentId ? opts.agentId : null;
      if (overrideAgentId) msg.agentId = overrideAgentId;

      const gs = window.Pinia?.useSessionsStore?.() || (window.__useSessionsStore && window.__useSessionsStore());
      if (gs) gs.markPending(requestId, op);

      return new Promise((resolve) => {
        // Copy/merge are durable Agent operations. Once accepted by the socket they
        // may legitimately outlive a browser timer, and timing out locally would
        // report failure even though a new Session is still being committed. Keep
        // the correlated request open until its result or a real disconnect.
        const timeoutMs = Number.isFinite(opts.timeoutMs)
          ? Math.max(1, Number(opts.timeoutMs))
          : (op === 'copy' || op === 'merge' ? null
            : sceneWrite ? YEAFT_SCENE_RECEIPT_TIMEOUT_MS : YEAFT_SESSION_CRUD_TIMEOUT_MS);
        const timer = timeoutMs == null ? null : setTimeout(() => {
          if (this._sessionCrudPending && this._sessionCrudPending.has(requestId)) {
            this._sessionCrudPending.delete(requestId);
            if (gs?.pending) delete gs.pending[requestId];
            resolve({ ok: false, op, ambiguous: true, error: { code: 'timeout', message: 'session_crud timeout' } });
          }
        }, timeoutMs);
        this._sessionCrudPending.set(requestId, {
          op,
          suppressAutoSelect,
          authGeneration: Number(useAuthStore().authGeneration || 0),
          sessionId: data?.sessionId || null,
          otherSessionId: data?.otherSessionId || null,
          agentId: overrideAgentId || this.currentAgent,
          connectionGeneration: Number(this.chatHistoryConnectionGeneration || 0),
          resolve: (result) => {
            if (timer) clearTimeout(timer);
            if (gs?.pending) delete gs.pending[requestId];
            // The socket/Agent disconnect handlers settle this same receipt.
            resolve(result?.receiptInterrupted ? { ...result, ambiguous: true } : result);
          },
        });
        const sent = this.sendWsMessage(msg);
        if (['create', 'copy', 'merge', 'update_config', 'update_task', 'run_task'].includes(op) && !sent) {
          if (timer) clearTimeout(timer);
          this._sessionCrudPending.delete(requestId);
          if (gs?.pending) delete gs.pending[requestId];
          resolve({ ok: false, op, ambiguous: true, error: { code: 'agent_offline' } });
        }
      });
    },

    // H2.f.6: setActiveThread retired (multi-thread UI gone).
    // task-fix (group-switch): clicking a group row in the sidebar narrows
    // the main pane to that group. Clears task-detail filter so exactly one
    // scope is active at a time.
    //
    // Group conversation consistency: do NOT clear the shared Yeaft stream
    // on group switch. `messages` already filters by groupId; clearing the
    // backing array caused flicker and destroyed the live state for the
    // group the user just left. Keep group-stamped rows cached, but do not
    // treat cache presence as proof that the group is hydrated. A user can
    // have stale rows for `grp_fun` in memory while newer persisted rows are
    // on disk after a refresh/re-entry; switching back to that group must
    // still ask the agent for authoritative history unless this group has
    // already completed a history load in the current UI lifecycle.
    recordYeaftSessionPreview(sessionId, agentId = null, patch = {}) {
      if (!sessionId) return false;
      const ownerAgentId = resolveAgentIdForSession(this, sessionId, agentId);
      if (!ownerAgentId) return false;
      const changed = recordYeaftSessionReplyPreview(this, {
        catalogKey: yeaftCatalogKey(ownerAgentId, sessionId),
        ...patch,
      });
      if (patch?.clearAsk) {
        clearCosmosDismissedSignalsForScope(this, { agentId: ownerAgentId, sessionId, kinds: ['waiting'] });
      } else if (changed && patch?.askQuestion) {
        clearCosmosDismissedSignalsForScope(this, { agentId: ownerAgentId, sessionId });
      }
      return changed;
    },

    clearYeaftSessionPreview(sessionId = null, agentId = null) {
      if (!sessionId) return clearYeaftSessionReplyPreview(this, null);
      const ownerAgentId = resolveAgentIdForSession(this, sessionId, agentId);
      if (!ownerAgentId) return false;
      return clearYeaftSessionReplyPreview(this, yeaftCatalogKey(ownerAgentId, sessionId));
    },

    dismissCosmosSignal(signalKey, stateSignature) {
      if (!signalKey || typeof stateSignature !== 'string' || !stateSignature) return false;
      const prev = this.cosmosDismissedSignalsByKey || {};
      if (prev[signalKey] === stateSignature) return false;
      const next = { ...prev, [signalKey]: stateSignature };
      const keys = Object.keys(next);
      if (keys.length > MAX_COSMOS_DISMISSED_SIGNALS) {
        const excess = keys.length - MAX_COSMOS_DISMISSED_SIGNALS;
        for (let i = 0; i < excess; i++) {
          if (keys[i] !== signalKey) delete next[keys[i]];
        }
      }
      this.cosmosDismissedSignalsByKey = next;
      return true;
    },

    clearCosmosDismissedSignal(sessionId = null, agentId = null, opts = {}) {
      if (!sessionId && !agentId) return clearCosmosDismissedSignalsForScope(this, opts);
      const resolvedAgentId = sessionId ? resolveAgentIdForSession(this, sessionId, agentId) : agentId;
      if (sessionId && !resolvedAgentId) return false;
      return clearCosmosDismissedSignalsForScope(this, {
        agentId: resolvedAgentId || null,
        sessionId: sessionId || null,
        kinds: opts?.kinds || null,
      });
    },

    clearCliCosmosDismissedSignal(conversationId, explicitAgentId = null) {
      if (!conversationId) return false;
      const agentId = resolveCliConversationAgentId(this, conversationId, explicitAgentId);
      if (!agentId) return false;
      return clearCosmosDismissedSignalsForScope(this, {
        agentId,
        sessionId: conversationId,
        kinds: ['running'],
      });
    },

    pruneCosmosDismissedSignals(rawSignatures) {
      const prev = this.cosmosDismissedSignalsByKey;
      if (!prev) return false;
      const entries = Object.entries(prev);
      if (entries.length === 0) return false;
      let changed = false;
      const next = {};
      for (const [key, sig] of entries) {
        if (rawSignatures && rawSignatures[key] === sig) {
          next[key] = sig;
        } else {
          changed = true;
        }
      }
      if (!changed) return false;
      this.cosmosDismissedSignalsByKey = next;
      return true;
    },

    markYeaftSessionUnread(sessionId, agentId = null) {
      if (!sessionId) return false;
      const ownerAgentId = resolveAgentIdForSession(this, sessionId, agentId);
      if (!ownerAgentId) return false;
      const catalogKey = yeaftCatalogKey(ownerAgentId, sessionId);
      const visible = this.currentView === 'yeaft'
        && !this.yeaftConversationCovered
        && !this.workCenterOpen
        && !this.pluginCenterOpen
        && !this.digitalPersonOpen
        && !(this.workbenchExpanded && this.workbenchMaximized)
        && this.yeaftActiveSessionFilter === sessionId
        && resolveAgentIdForSession(this, sessionId) === ownerAgentId;
      if (visible) return false;
      clearCosmosDismissedSignalsForScope(this, { agentId: ownerAgentId, sessionId });
      // Non-numeric catalog keys retain arrival order, even within one millisecond.
      // A later reply promotes an already unread Session without adding a second entry.
      const { [catalogKey]: wasUnread, ...others } = this.yeaftUnreadSessionKeys || {};
      this.yeaftUnreadSessionKeys = { ...others, [catalogKey]: true };
      return !wasUnread;
    },

    markYeaftSessionRead(sessionId, agentId = null) {
      if (!sessionId) return false;
      const ownerAgentId = resolveAgentIdForSession(this, sessionId, agentId);
      if (!ownerAgentId) return false;
      const catalogKey = yeaftCatalogKey(ownerAgentId, sessionId);
      const roots = this.yeaftSessionReplyPreviewByKey?.[catalogKey]?.roots;
      if (roots && Object.values(roots).some(root => root.unreadReply)) {
        this.recordYeaftSessionPreview(sessionId, ownerAgentId, { clearUnreadReply: true });
      }
      if (!this.yeaftUnreadSessionKeys?.[catalogKey]) return false;
      const { [catalogKey]: _read, ...remainingUnread } = this.yeaftUnreadSessionKeys;
      this.yeaftUnreadSessionKeys = remainingUnread;
      return true;
    },

    hasKnownYeaftSession(sessionId, agentId = null) {
      if (!sessionId) return false;
      const ownerAgentId = resolveAgentIdForSession(this, sessionId, agentId);
      if (!ownerAgentId) return false;
      const catalogKey = yeaftCatalogKey(ownerAgentId, sessionId);
      return (this.sidebarSessionCatalog || []).some(row => row?.catalogKey === catalogKey)
        || (this.sessionCatalog || []).some(row => row?.catalogKey === catalogKey)
        || Boolean(getSessionsStore()?.sessionById?.(sessionId, ownerAgentId));
    },

    /**
     * Acknowledge unread/scheduled-task signals for a Yeaft Session.
     * - `sessionRead: false` (card dismiss / Mark-all-read): clears local unread and uploads
     *   exact-run scheduled-task receipts only, never sending `sessionRead: true` (which the
     *   Server rejects with `session_access_denied` for deleted or non-Yeaft sessions).
     * - `sessionRead: true` (foreground visit to a catalog-backed Yeaft Session): also sends
     *   the foreground `sessionRead` expansion when the Session is known to be a Yeaft Session.
     */
    acknowledgeYeaftSessionSignals(sessionId, agentId = null, { sessionRead = false } = {}) {
      if (!sessionId) return false;
      const ownerAgentId = resolveAgentIdForSession(this, sessionId, agentId);
      if (!ownerAgentId) return false;
      const readUnread = this.markYeaftSessionRead(sessionId, ownerAgentId);
      let readTasks = false;
      if (sessionRead && this.hasKnownYeaftSession(sessionId, ownerAgentId)) {
        const lastRun = getSessionsStore()?.sessionById?.(sessionId, ownerAgentId)?.task?.lastRun || null;
        readTasks = scheduledTaskHelpers.markScheduledTaskSessionRead(this, sessionId, ownerAgentId, lastRun);
      } else {
        const matching = (this.scheduledTaskNotifications || [])
          .filter(item => item?.agentId === ownerAgentId && item?.sessionId === sessionId);
        for (const item of matching) {
          if (scheduledTaskHelpers.dismissScheduledTaskNotification(this, item.id)) readTasks = true;
        }
      }
      return readUnread || readTasks;
    },

    acknowledgeAllYeaftSessionSignals() {
      const pairs = new Map();
      const catalogByKey = new Map();
      for (const row of [...(this.sidebarSessionCatalog || []), ...(this.sessionCatalog || [])]) {
        const ref = row?.routeRef;
        if (row?.catalogKey && ref?.runtimeProvider === 'yeaft' && ref.agentId && ref.sessionId) {
          catalogByKey.set(row.catalogKey, { agentId: ref.agentId, sessionId: ref.sessionId });
        }
      }
      for (const catalogKey of Object.keys(this.yeaftUnreadSessionKeys || {})) {
        const matched = catalogByKey.get(catalogKey);
        if (matched) {
          pairs.set(`${matched.agentId}\u001f${matched.sessionId}`, matched);
          continue;
        }
        if (!catalogKey.startsWith('yeaft:')) continue;
        const rest = catalogKey.slice('yeaft:'.length);
        const idx = rest.lastIndexOf(':');
        if (idx <= 0 || idx >= rest.length - 1) continue;
        const agentId = rest.slice(0, idx);
        const sessionId = rest.slice(idx + 1);
        pairs.set(`${agentId}\u001f${sessionId}`, { agentId, sessionId });
      }
      const leftoverTaskIds = [];
      for (const item of (this.scheduledTaskNotifications || [])) {
        if (item?.agentId && item?.sessionId) {
          pairs.set(`${item.agentId}\u001f${item.sessionId}`, { agentId: item.agentId, sessionId: item.sessionId });
        } else if (item?.id) {
          leftoverTaskIds.push(item.id);
        }
      }
      let changed = false;
      for (const { agentId, sessionId } of pairs.values()) {
        if (this.acknowledgeYeaftSessionSignals(sessionId, agentId, { sessionRead: false })) changed = true;
      }
      for (const id of leftoverTaskIds) {
        if (this.dismissScheduledTaskNotification(id)) changed = true;
      }
      if (this.yeaftUnreadSessionKeys && Object.keys(this.yeaftUnreadSessionKeys).length > 0) {
        this.yeaftUnreadSessionKeys = {};
        changed = true;
      }
      return changed;
    },

    setActiveSessionFilter(groupId, opts = {}) {
      const from = opts.remember === false ? null
        : (opts.navigationFrom === undefined ? this.visibleSessionNavigationOrigin() : opts.navigationFrom);
      const prev = this.yeaftActiveSessionFilter || null;
      const next = groupId || null;
      const targetAgentId = next
        ? resolveAgentIdForSession(this, next, opts.agentId || null)
        : this.currentAgent;
      const ownerChanged = !!next && next === prev && !!targetAgentId
        && !!this.currentAgent && targetAgentId !== this.currentAgent;
      const force = !!opts.force || ownerChanged;
      const repeatedSelection = !force && next === prev;
      this.yeaftActiveSessionFilter = next;
      // Agent selection and catalog projection are one operation. Do this
      // before every history early-return so an already-loaded Session cannot
      // keep rendering the previous Agent's model catalog.
      if (targetAgentId && next && this.currentAgent !== targetAgentId) {
        this.selectAgent(targetAgentId);
        const info = this.agents.find(a => a.id === targetAgentId);
        this.activateYeaftAgent(targetAgentId, info || null);
      } else if (targetAgentId && next) {
        this.activateYeaftAgent(targetAgentId);
      }
      if (targetAgentId && next) {
        this.markYeaftSessionRead(next, targetAgentId);
        touchYeaftHistoryCache(this, targetAgentId, next);
        if (!repeatedSelection && this.yeaftSessionHistoryState[yeaftHistoryIdentityKey(targetAgentId, next)]?.loaded) {
          const auth = useAuthStore();
          if (auth.userId && sidebarCatalogAuthIsCurrent(this, auth)) touchTail([auth.userId, targetAgentId, next]);
        }
      }

      // Session activation is atomic: commit its owning Agent conversation and
      // both visible pointers before history de-duplication can return early.
      // Otherwise selecting a Session whose request is already in flight leaves
      // the previous Agent conversation visible and the new filter projects an
      // empty pane until the user clicks again.
      if (targetAgentId && next) {
        this.yeaftSessionAgentById = {
          ...(this.yeaftSessionAgentById || {}),
          [next]: targetAgentId,
        };
        let targetConversationId = this.yeaftConversationIdsByAgent?.[targetAgentId] || null;
        if (!targetConversationId) {
          targetConversationId = `yeaft-local-${targetAgentId}-${Date.now()}`;
          this.yeaftConversationIdsByAgent = {
            ...(this.yeaftConversationIdsByAgent || {}),
            [targetAgentId]: targetConversationId,
          };
        }
        this.yeaftConversationId = targetConversationId;
        if (!this.messagesMap[targetConversationId]) this.messagesMap[targetConversationId] = [];
        if (this.currentView === 'yeaft') this.activeConversations = [targetConversationId];
      }
      const gs = getSessionsStore();
      gs?.setActive?.(next, targetAgentId);
      if (opts.remember !== false && next) {
        gs?.rememberSessionSelection?.(next, opts.agentId || null, gs.activeSessionKey);
        const route = { runtimeProvider: 'yeaft', agentId: targetAgentId, sessionId: next };
        if (sameSessionRoute(this.activeSessionRoute, route)) this.recordSessionNavigation(route, from);
      }
      if (scheduledTaskHelpers.isScheduledTaskSessionVisible(this, next, targetAgentId)
          && this.hasKnownYeaftSession(next, targetAgentId)) {
        scheduledTaskHelpers.markScheduledTaskSessionRead(this, next, targetAgentId,
          getSessionsStore()?.sessionById?.(next, targetAgentId)?.task?.lastRun);
      }
      this.syncActiveYeaftHistoryLoad();
      const historyState = this.yeaftSessionHistoryState?.[yeaftHistoryIdentityKey(targetAgentId, next)];
      if (next && targetAgentId && (!repeatedSelection || yeaftHistoryNeedsReconnectValidation(this, historyState))) {
        this.requestYeaftSessionBootstrap({
          forceSessionReady: true,
          forceHistoryReplay: true,
          navigation: !!opts.navigation,
        });
      }

    },
    // H2.f.6: setYeaftFeatureReplyThreadId / setYeaftJumpTarget /
    // clearYeaftJumpTarget actions removed.
    pendingSessionSceneSelectionFor(sessionId, agentId = this.currentAgent) {
      const selection = this.yeaftSessionSceneSelections[yeaftSessionIdentityKey(agentId, sessionId)];
      return selection?.authGeneration === Number(useAuthStore().authGeneration || 0)
        && selection.connectionGeneration === Number(this.chatHistoryConnectionGeneration || 0)
        ? selection.sceneId : null;
    },
    async updateYeaftSessionScene(sessionId, sceneId, agentId = null) {
      agentId = resolveAgentIdForSession(this, sessionId, agentId);
      if (!sessionId || !agentHasCapability(this, agentId, 'session_scenes')) {
        return { ok: false, error: { code: 'session_scenes_unsupported' } };
      }
      if (this.connectionState !== 'connected' || !this.agents.some(agent => agent.id === agentId && agent.online)) {
        return { ok: false, error: { code: 'agent_offline' } };
      }
      const row = getSessionsStore()?.sessionById?.(sessionId, agentId);
      if (!row || row.agentId !== agentId || row.task) return { ok: false, error: { code: 'invalid_session' } };
      const key = yeaftSessionIdentityKey(agentId, sessionId);
      if (!this._sessionSceneSwitches) this._sessionSceneSwitches = new Map();
      if (this._sessionSceneSwitches.has(key)) return { ok: false, error: { code: 'scene_selection_pending' } };
      const entry = {
        sceneId,
        authGeneration: Number(useAuthStore().authGeneration || 0),
        connectionGeneration: Number(this.chatHistoryConnectionGeneration || 0),
      };
      this.yeaftSessionSceneSelections[key] = entry;
      const promise = this.sessionCrudRequest('update_config', { sessionId, config: { sceneId } }, { agentId })
        .then(result => {
          // Losing the receipt does not undo an Agent write. Don't replay it
          // or send a queued message under a scene we could not confirm.
          if (result?.receiptInterrupted || result?.error?.code === 'timeout'
              || (result?.ok && result.config?.sceneId !== sceneId)) {
            return { ok: false, error: { code: 'scene_unconfirmed' } };
          }
          return result;
        });
      this._sessionSceneSwitches.set(key, { promise });
      try {
        return await promise;
      } finally {
        if (this._sessionSceneSwitches.get(key)?.promise === promise) {
          this._sessionSceneSwitches.delete(key);
          delete this.yeaftSessionSceneSelections[key];
        }
      }
    },
    sessionModelSelectionFor(sessionId, agentId = this.currentAgent) {
      const key = yeaftSessionIdentityKey(agentId, sessionId);
      const selection = this.yeaftSessionModelSelections[key];
      return selection?.authGeneration === Number(useAuthStore().authGeneration || 0)
        && selection.connectionGeneration === Number(this.chatHistoryConnectionGeneration || 0)
        ? selection.config : null;
    },
    async switchYeaftModel(modelId, groupId = null, modelEffort = undefined) {
      if (!modelId || !this.currentAgent) return;
      const targetSessionId = groupId || null;
      const agentId = targetSessionId ? resolveAgentIdForSession(this, targetSessionId) : this.currentAgent;
      if (modelEffort != null) {
        const model = findCatalogModel(composerModelCatalog(this, agentId || null).availableModels, modelId);
        if (model?.protocol === 'openai-chat-completions') {
          modelEffort = normalizeModelEffort(modelEffort, model);
          if (!model.effortOptions?.includes(modelEffort)) return { ok: false, error: { code: 'unsupported_effort' } };
        }
      }
      if (targetSessionId) {
        const key = yeaftSessionIdentityKey(agentId, targetSessionId);
        const config = { model: modelId };
        if (modelEffort !== undefined) config.modelEffort = modelEffort || null;
        const token = `${Date.now()}_${Math.random()}`;
        const authGeneration = Number(useAuthStore().authGeneration || 0);
        const connectionGeneration = Number(this.chatHistoryConnectionGeneration || 0);
        this.yeaftSessionModelSelections[key] = { config, token, authGeneration, connectionGeneration };
        // Preview immediately, but never mutate the acknowledged Session config.
        // Serialize rapid selections per Session so an older ack cannot overwrite
        // the latest choice. Other Sessions/Agents remain independent.
        if (!this._sessionModelSwitchQueue) this._sessionModelSwitchQueue = new Map();
        const previous = this._sessionModelSwitchQueue.get(key);
        const apply = async () => {
          const prior = previous ? await previous.catch(() => null) : null;
          // A real transport/Agent disconnect retires the whole queued chain,
          // even if the Agent reconnects before this microtask gets to run.
          if (['agent_offline', 'connection_changed', 'stale_request'].includes(prior?.error?.code)) {
            return { ok: false, error: prior.error };
          }
          if (!this.agents.some(agent => agent.id === agentId && agent.online)) {
            return { ok: false, error: { code: 'agent_offline' } };
          }
          if (authGeneration !== Number(useAuthStore().authGeneration || 0)
              || connectionGeneration !== Number(this.chatHistoryConnectionGeneration || 0)) {
            return { ok: false, error: { code: 'stale_request' } };
          }
          return this.sessionCrudRequest('update_config', {
            sessionId: targetSessionId, config,
          }, { agentId });
        };
        const pending = apply();
        this._sessionModelSwitchQueue.set(key, pending);
        try {
          const res = await pending;
          return { ...res, superseded: this.yeaftSessionModelSelections[key]?.token !== token };
        } finally {
          if (this.yeaftSessionModelSelections[key]?.token === token) delete this.yeaftSessionModelSelections[key];
          if (this._sessionModelSwitchQueue.get(key) === pending) this._sessionModelSwitchQueue.delete(key);
        }
      }
      this.sendWsMessage({
        type: 'yeaft_model_switch',
        model: modelId,
        modelEffort: modelEffort || null,
        agentId: this.currentAgent,
      });
      return null;
    },
    // Search query for the debug panel toolbar. The request log sends this to
    // the agent as a regex over bounded request summaries, so results are not
    // limited to the currently loaded 5-row window. Not persisted.
    setYeaftDebugSearch(query) {
      this.yeaftDebugSearch = typeof query === 'string' ? query : '';
      if (this._yeaftDebugSearchTimer) clearTimeout(this._yeaftDebugSearchTimer);
      this._yeaftDebugSearchTimer = setTimeout(() => {
        this._yeaftDebugSearchTimer = null;
        this.yeaftDebugLoops = [];
        this.yeaftDebugTurnsById = {};
        this.yeaftDebugTurnOrder = [];
        this.loadYeaftDebugHistory({
          limit: this.yeaftDebugSearch.trim() ? SEARCH_YEAFT_DEBUG_HISTORY_LIMIT : DEFAULT_YEAFT_DEBUG_HISTORY_LIMIT,
          indexOnly: true,
          search: this.yeaftDebugSearch,
        });
      }, 250);
    },

    // feat-6af5f9f1 PR C: independent debug-panel session filter. Distinct
    // from `yeaftActiveSessionFilter` (the main pane's filter) so the user
    // can debug across all sessions even when the main pane is narrowed.
    //   - null        : fall back to main pane filter (default)
    //   - '__all__'   : force "show all" regardless of main pane
    //   - <sessionId> : pin to a specific session
    setYeaftDebugSessionFilter(sessionId) {
      if (sessionId === null || sessionId === undefined) {
        this.yeaftDebugSessionFilter = null;
      } else {
        this.yeaftDebugSessionFilter = String(sessionId);
      }
    },

    toggleSubAgentCardExpand(key) {
      const card = this.yeaftSubAgentCards?.[key];
      if (!card) return;
      this.yeaftSubAgentCards = {
        ...this.yeaftSubAgentCards,
        [key]: { ...card, expanded: !card.expanded },
      };
    },

    // ─── Telemetry settings ─────────────────────────────────────
    requestTelemetrySettings(operation, agentId, settings = null) {
      if (!agentId) return Promise.reject(new Error('no agent'));
      const requestId = `telemetry-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      this.telemetryRequestByAgent = { ...this.telemetryRequestByAgent, [agentId]: requestId };
      return new Promise((resolve, reject) => {
        if (!this._telemetryPending) this._telemetryPending = {};
        const timer = setTimeout(() => {
          delete this._telemetryPending[requestId];
          if (this.telemetryRequestByAgent?.[agentId] === requestId) {
            const nextRequests = { ...this.telemetryRequestByAgent };
            delete nextRequests[agentId];
            this.telemetryRequestByAgent = nextRequests;
          }
          reject(new Error('Telemetry request timed out'));
        }, 15000);
        this._telemetryPending[requestId] = { resolve, reject, timer, agentId, operation, requestId };
        this.sendWsMessage({
          type: operation === 'load' ? 'get_telemetry_settings' : 'update_telemetry_settings',
          agentId,
          requestId,
          ...(operation === 'update' ? { settings: settings || {} } : {}),
        });
      });
    },

    loadTelemetrySettings(agentId = this.currentAgent) {
      if (!agentId) return Promise.resolve({ enabled: true, retentionDays: 3, flushIntervalMs: 1000, maxQueueSize: 5000, rawExchangeMaxBytes: 524288, traceTextMaxBytes: 262144, loaded: true });
      return this.requestTelemetrySettings('load', agentId);
    },

    updateTelemetrySettings(payload, agentId = this.currentAgent) {
      return this.requestTelemetrySettings('update', agentId, payload);
    },


    requestWorkCenterFeatureSettings(operation, agentId, settings = null) {
      if (!agentId) return Promise.reject(new Error('no agent'));
      const requestId = `work-center-feature-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      this.workCenterFeatureRequestByAgent = { ...this.workCenterFeatureRequestByAgent, [agentId]: requestId };
      return new Promise((resolve, reject) => {
        if (!this._workCenterFeaturePending) this._workCenterFeaturePending = {};
        const timer = setTimeout(() => {
          delete this._workCenterFeaturePending[requestId];
          reject(new Error('Work Center settings request timed out'));
        }, 15000);
        this._workCenterFeaturePending[requestId] = { resolve, reject, timer, agentId, operation };
        this.sendWsMessage({
          type: operation === 'load' ? 'get_work_center_feature_settings' : 'update_work_center_feature_settings',
          agentId, requestId, ...(operation === 'update' ? { settings } : {}),
        });
      });
    },

    loadWorkCenterFeatureSettings(agentId = this.currentAgent) {
      return this.requestWorkCenterFeatureSettings('load', agentId);
    },

    updateWorkCenterFeatureSettings(settings, agentId = this.currentAgent) {
      return this.requestWorkCenterFeatureSettings('update', agentId, settings);
    },

    renameAgent(agentId, name) {
      return agentRenameHelpers.renameAgent(this, agentId, name);
    },

    restartAgent(agentId) {
      if (!agentId || this.agentOperations?.[agentId]?.restart?.pending) return false;
      const requestId = `restart-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const timer = setTimeout(() => this.finishAgentOperation(agentId, 'restart', 'timeout'), 120000);
      this.agentOperations = { ...this.agentOperations, [agentId]: { ...(this.agentOperations[agentId] || {}), restart: { pending: true, acknowledged: false, startedAt: Date.now(), requestId, timer, error: null } } };
      this.sendWsMessage({ type: 'restart_agent', agentId, requestId });
      return true;
    },

    upgradeAgent(agentId, batchId = null, { requireIdle = false } = {}) {
      if (!agentId || this.agentOperations?.[agentId]?.upgrade?.pending
        || (requireIdle && (this.agentOperations?.[agentId]?.restart?.pending || this.agentUpgradeBatch?.pending && batchId !== this.agentUpgradeBatch.id))) return false;
      const agent = this.agents.find(item => item.id === agentId);
      const requestId = `upgrade-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      if (requireIdle && !this.idleAgentUpgradeSupported) return false;
      if (!this.sendWsMessage({ type: requireIdle ? 'upgrade_agent_idle' : 'upgrade_agent', agentId, requestId })) return false;
      const timer = setTimeout(() => this.finishAgentOperation(agentId, 'upgrade', 'timeout'), 120000);
      this.agentOperations = { ...this.agentOperations, [agentId]: { ...(this.agentOperations[agentId] || {}), upgrade: { pending: true, acknowledged: false, startedAt: Date.now(), requestId, oldVersion: agent?.version || null, batchId, requireIdle, timer, error: null } } };
      return true;
    },

    getUpgradableAgents(agentIds = null) {
      const selected = agentIds === null ? null : new Set(agentIds);
      return (this.agents || []).filter(agent => (
        agent?.online
        && agent.upgradeAvailable
        && (!selected || selected.has(agent.id))
        && Array.isArray(agent.capabilities)
        && agent.capabilities.includes('remote_upgrade_safe')
        && !agent.capabilities.includes('container_agent')
        && !this.agentOperations?.[agent.id]?.restart?.pending
        && !this.agentOperations?.[agent.id]?.upgrade?.pending
      ));
    },

    // An explicit selection is a confirmed snapshot; newly eligible Agents must not join it.
    upgradeAllAgents(agentIds = null, { canStart = null } = {}) {
      if (this.agentUpgradeBatch?.pending) return null;
      const candidates = this.getUpgradableAgents(agentIds);
      if (candidates.length === 0) return null;
      const batch = {
        id: `upgrade-batch-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        pending: true,
        startedAt: Date.now(),
        agentIds: candidates.map(agent => agent.id),
        skippedCount: (this.agents || []).filter(agent => agent.upgradeAvailable).length - candidates.length,
        results: {},
      };
      this.agentUpgradeBatch = batch;
      if (canStart) void this.runIdleUpgradeBatch(batch, canStart);
      else {
        for (const agent of candidates) {
          if (!this.upgradeAgent(agent.id, batch.id)) {
            this.recordAgentUpgradeBatchResult(agent.id, { status: 'failed', error: 'not_started' }, batch.id);
          }
        }
      }
      return batch.agentIds.length;
    },

    async runIdleUpgradeBatch(batch, canStart) {
      // Instances can share the same package installation. Do not start the
      // next handoff while the current updater may still hold its install lock.
      for (const agentId of batch.agentIds) {
        if (this.agentUpgradeBatch?.id !== batch.id) return;
        if (!canStart(agentId)) {
          this.recordAgentUpgradeBatchResult(agentId, { status: 'skipped' }, batch.id);
          continue;
        }
        if (!this.upgradeAgent(agentId, batch.id, { requireIdle: true })) {
          this.recordAgentUpgradeBatchResult(agentId, { status: 'failed', error: 'not_started' }, batch.id);
          continue;
        }
        await new Promise(resolve => {
          const stop = Vue.watch(() => this.agentUpgradeBatch, active => {
            if (active?.id !== batch.id || Object.hasOwn(active.results, agentId)) {
              stop();
              resolve();
            }
          });
        });
        const outcome = this.agentUpgradeBatch?.results[agentId];
        if (outcome?.error === 'timeout') {
          // Still no evidence that the first installer released a shared lock.
          for (const queuedId of batch.agentIds) {
            this.recordAgentUpgradeBatchResult(queuedId, { status: 'skipped' }, batch.id);
          }
          return;
        }
      }
    },

    recordAgentUpgradeBatchResult(agentId, result = {}, batchId = null) {
      const batch = this.agentUpgradeBatch;
      if (!batch?.pending || (batchId && batch.id !== batchId) || !batch.agentIds.includes(agentId) || Object.hasOwn(batch.results, agentId)) return null;
      const next = {
        ...batch,
        results: {
          ...batch.results,
          [agentId]: {
            status: result.status || 'failed',
            error: result.error || null,
            version: result.version || null,
            reason: result.reason || null,
          },
        },
      };
      const settled = next.agentIds.every(id => Object.hasOwn(next.results, id));
      this.agentUpgradeBatch = settled ? { ...next, pending: false, completedAt: Date.now() } : next;
      if (settled && typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('agent-upgrade-batch-complete', { detail: this.agentUpgradeBatch }));
      }
      return settled ? this.agentUpgradeBatch : null;
    },

    finishAgentOperation(agentId, operation, error = null) {
      const current = this.agentOperations?.[agentId]?.[operation];
      if (!current) return;
      clearTimeout(current.timer);
      this.agentOperations = { ...this.agentOperations, [agentId]: { ...(this.agentOperations[agentId] || {}), [operation]: { ...current, pending: false, timer: null, error } } };
      if (operation === 'upgrade' && current.batchId) {
        this.recordAgentUpgradeBatchResult(agentId, error
          ? { status: 'failed', error, version: current.targetVersion }
          : { status: 'upgraded', version: current.targetVersion }, current.batchId);
      }
    },

    // ─── Search settings (Tavily backend + key + on-demand quota) ───
    //
    // The Search tab in YeaftSettings uses these. They use
    // request/response promises keyed off the WS reply types
    // (`search_settings`, `search_settings_updated`, `tavily_usage`).
    // Since chat.js's WS layer has no first-class request/response
    // primitive, we register one-shot resolvers on `_searchPending`
    // and the messageHandler for those types pops the matching
    // resolver. This keeps the action-shape promise-based for the
    // component (`await store.updateSearchSettings(...)`) without
    // bolting on a generic RPC layer.

    /**
     * Fetch the current search settings from the agent and store them
     * on `searchSettings`. Promise resolves with the same record (or
     * an `{ error }` shape if the agent returns one).
     */
    loadSearchSettings() {
      if (!this.currentAgent) {
        this.searchSettings = { backend: 'tavily', tavilyKeyConfigured: false, tavilyKeyMasked: null, disableHtmlFallback: false, loaded: true };
        return Promise.resolve(this.searchSettings);
      }
      return new Promise((resolve) => {
        if (!this._searchPending) this._searchPending = {};
        this._searchPending.load = resolve;
        this.sendWsMessage({ type: 'get_search_settings', agentId: this.currentAgent });
      });
    },

    /**
     * Persist a partial search-settings update. `payload` may include
     * `backend`, `tavilyApiKey`, `disableHtmlFallback`. Omit fields to
     * keep them unchanged — particularly `tavilyApiKey`, which the UI
     * passes only when the user actually edited the input.
     */
    updateSearchSettings(payload) {
      if (!this.currentAgent) return Promise.resolve({ error: 'no agent' });
      return new Promise((resolve) => {
        if (!this._searchPending) this._searchPending = {};
        this._searchPending.update = resolve;
        this.sendWsMessage({
          type: 'update_search_settings',
          agentId: this.currentAgent,
          settings: payload || {},
        });
      });
    },

    /**
     * Probe Tavily's /usage endpoint with the saved key. Triggered
     * from the UI on tab open and on the "Refresh" button click —
     * never on a timer.
     */
    loadTavilyUsage() {
      if (!this.currentAgent) return Promise.resolve(null);
      this.tavilyUsageLoading = true;
      return new Promise((resolve) => {
        if (!this._searchPending) this._searchPending = {};
        this._searchPending.usage = resolve;
        this.sendWsMessage({ type: 'get_tavily_usage', agentId: this.currentAgent });
      });
    },

    // ─── Yeaft MCP CRUD ─────────────────────────────────────
    //
    // Each action sends a wire op (`yeaft_mcp_list/add/remove/reload`)
    // and registers a one-shot resolver keyed by `requestId` so concurrent
    // calls don't clobber each other. The agent always responds with the
    // result type `yeaft_mcp_*_result`; broadcast `yeaft_mcp_updated`
    // updates the cached list/runtime without a separate fetch.
    //
    // No agent? Resolve with an empty list — the Settings tab opens
    // before any agent is registered and we don't want to throw.

    loadYeaftMcpServers() {
      if (!this.currentAgent) {
        this.yeaftMcpServers = [];
        this.yeaftMcpRuntime = { connected: false, toolCount: 0, perServer: [] };
        return Promise.resolve({ servers: [], runtime: this.yeaftMcpRuntime });
      }
      this.yeaftMcpLoading = true;
      const requestId = `mcp-list-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      return new Promise((resolve) => {
        if (!this._mcpPending) this._mcpPending = {};
        this._mcpPending[requestId] = resolve;
        this.sendWsMessage({
          type: 'yeaft_mcp_list',
          agentId: this.currentAgent,
          requestId,
        });
      });
    },

    /**
     * Add or update an MCP server. `server` must contain
     * `{ name, command, args?, env? }`. Returns the agent's full response
     * so the caller can surface connectError to the UI.
     */
    addYeaftMcpServer(server) {
      if (!this.currentAgent) return Promise.resolve({ error: 'no agent' });
      this.yeaftMcpLoading = true;
      const requestId = `mcp-add-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      return new Promise((resolve) => {
        if (!this._mcpPending) this._mcpPending = {};
        this._mcpPending[requestId] = resolve;
        this.sendWsMessage({
          type: 'yeaft_mcp_add',
          agentId: this.currentAgent,
          requestId,
          server: server || {},
        });
      });
    },

    removeYeaftMcpServer(name) {
      if (!this.currentAgent) return Promise.resolve({ error: 'no agent' });
      this.yeaftMcpLoading = true;
      const requestId = `mcp-rem-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      return new Promise((resolve) => {
        if (!this._mcpPending) this._mcpPending = {};
        this._mcpPending[requestId] = resolve;
        this.sendWsMessage({
          type: 'yeaft_mcp_remove',
          agentId: this.currentAgent,
          requestId,
          name,
        });
      });
    },

    /**
     * Reload a single MCP server (`name`) or every server (no name).
     * Performs disconnect+reconnect on the agent and re-flattens tools.
     */
    reloadYeaftMcpServer(name) {
      if (!this.currentAgent) return Promise.resolve({ error: 'no agent' });
      this.yeaftMcpLoading = true;
      const requestId = `mcp-rel-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      return new Promise((resolve) => {
        if (!this._mcpPending) this._mcpPending = {};
        this._mcpPending[requestId] = resolve;
        this.sendWsMessage({
          type: 'yeaft_mcp_reload',
          agentId: this.currentAgent,
          requestId,
          name: name || null,
        });
      });
    },

    clearYeaftMessages() {
      const oldConvId = this.yeaftConversationId;
      if (oldConvId) {
        watchdogHelpers.stopProcessingWatchdog(this, oldConvId);
        delete this.messagesMap[oldConvId];
        delete this.processingConversations[oldConvId];
        delete this.executionStatusMap[oldConvId];
        delete this.refreshingSessionMap[oldConvId];
        if (this._closedAt) delete this._closedAt[oldConvId];
        this._turnCompletedConvs?.delete(oldConvId);
      }
      // Create a fresh local conversationId for the current Yeaft agent.
      this.yeaftConversationId = this.currentAgent
        ? `yeaft-local-${this.currentAgent}-${Date.now()}`
        : `yeaft-local-${Date.now()}`;
      if (this.currentAgent) {
        this.yeaftConversationIdsByAgent = {
          ...(this.yeaftConversationIdsByAgent || {}),
          [this.currentAgent]: this.yeaftConversationId,
        };
      }
      this.messagesMap[this.yeaftConversationId] = [];
      this.activeConversations = [this.yeaftConversationId];
      this.yeaftSessionReady = false;
      this.yeaftModel = null;
      this.yeaftAvailableModels = [];
      this.yeaftStatus = null;
      this._yeaftAskTerminalEvents = {};
      // feat-6af5f9f1 PR B: clear new Turn-grouped debug shape.
      this.yeaftDebugLoops = [];
      this.yeaftDebugTurnsById = {};
      this.yeaftDebugTurnOrder = [];
      // fix-vp-multi-thread (bug 4): reset hydration state — the new session
      // will start re-collecting live trace events, and the next mount of
      // the debug panel will re-issue `loadYeaftDebugHistory` to refill.
      this.yeaftDebugHistoryLoading = false;
      this.yeaftDebugHistoryError = null;
      this.yeaftDebugHistoryFetchedAt = 0;
      this.yeaftDebugHistoryProjection = null;
      // feat-6af5f9f1 PR C: clear toolbar transient state too. The group
      // filter is intentionally cleared on session reset so a stale pin
      // from a previous session doesn't hide all incoming turns.
      this.yeaftDebugSearch = '';
      this.yeaftDebugSessionFilter = null;
      // Turn-level debug panel: reset to closed on session reset so a
      // stale turnId from the previous session can never render old data.
      this.yeaftDebugPanel = {
        open: false,
        status: 'idle',
        requestId: null,
        agentId: null,
        sessionId: null,
        turnId: null,
        error: null,
      };
      if (this._yeaftDebugSearchTimer) {
        clearTimeout(this._yeaftDebugSearchTimer);
        this._yeaftDebugSearchTimer = null;
      }
      if (this._fetchYeaftDebugHistoryTimer) {
        clearTimeout(this._fetchYeaftDebugHistoryTimer);
        this._fetchYeaftDebugHistoryTimer = null;
      }
      this._yeaftDebugHistoryInFlightKey = null;
      this._yeaftDebugHistoryLatestListRequestId = null;
      this._yeaftDebugHistoryLatestDetailRequestId = null;
      this.yeaftReflectionCards = {};
      this.yeaftSubAgentCards = {};
      // VP-block redesign (2026-05-08): per-turn detail drawer retired.
      // vp-status: drop the cached per-VP status table on session reset.
      // The agent will re-broadcast a fresh snapshot after re-init.
      this.vpStatuses = {};
      clearSessionTurns(this);
      // Tell agent to reset session so Engine gets a fresh start
      if (this.currentAgent) {
        this.sendWsMessage({
          type: 'yeaft_reset',
          agentId: this.currentAgent,
        });
      }
    },

    togglePaneRightPanel(panelType, paneId = null) {
      if (paneId && this.isSplitMode) {
        const pane = this.panels.find(p => p.id === paneId);
        if (pane) { pane.activeRightPanel = pane.activeRightPanel === panelType ? null : panelType; return; }
      }
      this.activeRightPanel = this.activeRightPanel === panelType ? null : panelType;
      if (this.activeRightPanel) {
        this.workbenchExpanded = false;
        this.workbenchMaximized = false;
        this.rememberWorkbenchPanelState();
      }
    },
    getPaneRightPanel(paneId) {
      if (paneId && this.isSplitMode) {
        const pane = this.panels.find(p => p.id === paneId);
        if (pane) return pane.activeRightPanel;
      }
      return this.activeRightPanel;
    },
    setPaneRightPanel(paneId, value) {
      if (paneId && this.isSplitMode) {
        const pane = this.panels.find(p => p.id === paneId);
        if (pane) { pane.activeRightPanel = value; return; }
      }
      this.activeRightPanel = value;
    },

    applySessionCatalogSnapshot(rows, projects = null, hiddenRows = null, { authoritative = true } = {}) {
      const normalizeCatalogRows = (source) => {
        const seen = new Set();
        return (Array.isArray(source) ? source : []).filter(row => {
          if (!row?.catalogKey || seen.has(row.catalogKey)) return false;
          seen.add(row.catalogKey);
          return true;
        }).map(row => ({ ...row }));
      };
      this.sessionCatalog = normalizeCatalogRows(rows);
      if (Array.isArray(hiddenRows)) {
        this.hiddenSessionCatalog = normalizeCatalogRows(hiddenRows);
      }
      if (Array.isArray(projects)) {
        this.sessionProjects = projects
          .filter(project => project?.id)
          .map(project => ({
            ...project,
            members: Array.isArray(project.members)
              ? project.members.filter(member => member?.agentId && member?.sessionId)
              : (project.agentId
                  ? (project.sessionIds || []).map(sessionId => ({ agentId: project.agentId, sessionId }))
                  : []),
          }));
        const membership = new Map();
        for (const project of this.sessionProjects) {
          for (const member of project.members) {
            membership.set(`${member.agentId}\u001f${member.sessionId}`, project.id);
          }
        }
        this.sessionCatalog = this.sessionCatalog.map(row => (
          row.runtimeProvider === 'yeaft'
            ? { ...row, projectId: membership.get(`${row.routeRef?.agentId}\u001f${row.routeRef?.sessionId}`) || null }
            : row
        ));
      }
      if (authoritative) {
        this.sessionCatalogProtocolSupported = true;
        this.sessionCatalogLoaded = true;
        this.sidebarLegacySessionCatalog = [];
      }
    },
    mutateProject(op, payload = {}, agentId = null) {
      const targetAgentId = agentId || payload.agentId || this.currentAgent || null;
      if (op === 'move_session' && !targetAgentId) {
        return Promise.resolve({ ok: false, error: { code: 'missing_agent' } });
      }
      const requestId = `project_${crypto.randomUUID()}`;
      return new Promise(resolve => {
        const timer = setTimeout(() => {
          delete this.projectMutationRequests[requestId];
          resolve({ ok: false, ambiguous: true, error: { code: 'timeout' } });
        }, 10000);
        this.projectMutationRequests[requestId] = {
          connectionGeneration: Number(this.chatHistoryConnectionGeneration || 0),
          catalogOrder: Array.isArray(payload.catalogOrder) ? payload.catalogOrder : null,
          resolve: result => {
            clearTimeout(timer);
            resolve(result?.error?.code === 'connection_changed' ? { ...result, ambiguous: true } : result);
          },
        };
        const sent = this.sendWsMessage({
          type: 'yeaft_project_mutation',
          ...(targetAgentId ? { agentId: targetAgentId, targetAgentId } : {}),
          requestId,
          op,
          ...payload,
        });
        if (!sent) {
          clearTimeout(timer);
          delete this.projectMutationRequests[requestId];
          resolve({ ok: false, ambiguous: true, error: { code: 'send_failed' } });
        }
      });
    },
    applyLegacyProjectSnapshot(projects, agentId) {
      if (!agentId || !Array.isArray(projects)) return;
      const otherProjects = this.sessionProjects.filter(project => project.legacyAgentId !== agentId);
      const legacyProjects = projects
        .filter(project => project?.id)
        .map(project => ({
          ...project,
          id: `${agentId}\u001f${project.id}`,
          legacyProjectId: project.id,
          legacyAgentId: agentId,
          members: (project.sessionIds || []).map(sessionId => ({ agentId, sessionId })),
        }));
      this.applySessionCatalogSnapshot(this.sessionCatalog, [...otherProjects, ...legacyProjects], null, { authoritative: false });
    },
    finishLegacyProjectMutation(event, agentId) {
      if (!event?.requestId) return false;
      const pending = this.projectMutationRequests[event.requestId] || null;
      if (!pending
          || pending.connectionGeneration !== Number(this.chatHistoryConnectionGeneration || 0)) return false;
      delete this.projectMutationRequests[event.requestId];
      if (event.ok && Array.isArray(event.projects) && agentId) {
        this.applyLegacyProjectSnapshot(event.projects, agentId);
      }
      pending.resolve(event);
      return true;
    },
    finishProjectMutation(event) {
      if (!event?.requestId) return false;
      const pending = this.projectMutationRequests[event.requestId] || null;
      if (!pending
          || pending.connectionGeneration !== Number(this.chatHistoryConnectionGeneration || 0)) return false;
      delete this.projectMutationRequests[event.requestId];
      if (event.ok) {
        if (Array.isArray(pending.catalogOrder)) {
          const rowsByKey = new Map(this.sessionCatalog.map(row => [row.catalogKey, row]));
          const ordered = pending.catalogOrder
            .map((item, sortRank) => {
              const row = rowsByKey.get(item?.catalogKey);
              return row ? { ...row, sortRank } : null;
            })
            .filter(Boolean);
          if (ordered.length === this.sessionCatalog.length) {
            this.sessionCatalog = ordered;
            persistCatalogYeaftOrder(ordered);
          }
        }
        if (Array.isArray(event.projects)) {
          this.applySessionCatalogSnapshot(this.sessionCatalog, event.projects, null, { authoritative: false });
        }
      }
      pending.resolve(event);
      return true;
    },
    catalogSessionActionSupported(row, action) {
      if (this.sessionCatalogProtocolSupported !== false) return true;
      if (action === 'remove' || action === 'delete' || action === 'restore') return false;
      return action !== 'reorder' || row?.runtimeProvider === 'yeaft';
    },
    toggleCatalogSessionPin(row) {
      if (!row?.catalogKey || !row?.routeRef
        || Object.keys(this.sessionCatalogMutationRequests).length > 0) return false;
      if (this.sessionCatalogProtocolSupported === false) {
        if (this.sidebarSessionCatalogLoading) return false;
        const { runtimeProvider, agentId, sessionId } = row.routeRef;
        this.togglePin(sessionId, {
          pinned: row.pinned,
          ...(runtimeProvider === 'yeaft' ? {
            sessionKind: 'yeaft', agentId, sessionName: row.title, workDir: row.workDir,
          } : {}),
        });
        return true;
      }
      const requestId = `session_ui_${crypto.randomUUID()}`;
      const previousCatalog = beginCatalogMutation(this, requestId);
      const nextPinned = !row.pinned;
      row.pinned = nextPinned;
      const sent = this.sendWsMessage({
        type: 'set_session_ui_metadata',
        requestId,
        catalogKey: row.catalogKey,
        routeRef: row.routeRef,
        pinned: nextPinned,
        sortRank: Number.isFinite(row.sortRank) ? row.sortRank : null,
      });
      if (!sent) {
        this.sessionCatalog = previousCatalog;
        delete this.sessionCatalogMutationRequests[requestId];
        return false;
      }
      return true;
    },
    hideCatalogSession(row) {
      if (!this.catalogSessionActionSupported(row, 'remove')) return false;
      if (!row?.catalogKey || !row?.routeRef
        || Object.keys(this.sessionCatalogMutationRequests).length > 0) return false;
      const requestId = `session_hide_${crypto.randomUUID()}`;
      const previousCatalog = beginCatalogMutation(this, requestId);
      this.sessionCatalog = this.sessionCatalog.filter(item => item.catalogKey !== row.catalogKey);
      this.hiddenSessionCatalog = [
        ...(this.hiddenSessionCatalog || []).filter(item => item.catalogKey !== row.catalogKey),
        { ...row, hidden: true },
      ];
      const sent = this.sendWsMessage({
        type: 'set_session_ui_metadata',
        requestId,
        catalogKey: row.catalogKey,
        routeRef: row.routeRef,
        hidden: true,
        ...(Number.isFinite(row.sortRank) ? { sortRank: row.sortRank } : {}),
      });
      if (!sent) {
        this.sessionCatalog = previousCatalog;
        this.hiddenSessionCatalog = Array.isArray(this.sessionCatalogMutationRequests[requestId]?.previousHiddenCatalog)
          ? this.sessionCatalogMutationRequests[requestId].previousHiddenCatalog
          : [];
        delete this.sessionCatalogMutationRequests[requestId];
        return false;
      }
      return true;
    },
    restoreCatalogSession(row) {
      if (!this.catalogSessionActionSupported(row, 'restore')) return false;
      if (!row?.catalogKey || !row?.routeRef
        || Object.keys(this.sessionCatalogMutationRequests).length > 0) return false;
      const requestId = `session_restore_${crypto.randomUUID()}`;
      const previousCatalog = beginCatalogMutation(this, requestId);
      this.hiddenSessionCatalog = (this.hiddenSessionCatalog || [])
        .filter(item => item.catalogKey !== row.catalogKey);
      this.sessionCatalog = this.sessionCatalog.some(item => item.catalogKey === row.catalogKey)
        ? this.sessionCatalog
        : [...this.sessionCatalog, { ...row, hidden: false }];
      const sent = this.sendWsMessage({
        type: 'set_session_ui_metadata',
        requestId,
        catalogKey: row.catalogKey,
        routeRef: row.routeRef,
        hidden: false,
        ...(Number.isFinite(row.sortRank) ? { sortRank: row.sortRank } : {}),
      });
      if (!sent) {
        this.sessionCatalog = previousCatalog;
        this.hiddenSessionCatalog = Array.isArray(this.sessionCatalogMutationRequests[requestId]?.previousHiddenCatalog)
          ? this.sessionCatalogMutationRequests[requestId].previousHiddenCatalog
          : [];
        delete this.sessionCatalogMutationRequests[requestId];
        return false;
      }
      return true;
    },
    renameCatalogSession({ row, title } = {}) {
      if (!row?.routeRef || !title) return false;
      const { runtimeProvider, agentId, sessionId } = row.routeRef;
      if (runtimeProvider === 'yeaft') {
        this.sessionCrudRequest('rename', { sessionId, name: title }, { agentId });
      } else if (runtimeProvider === 'claude-code' || runtimeProvider === 'copilot') {
        this.renameChatSession(sessionId, title, agentId);
      } else {
        return false;
      }
      return true;
    },
    sessionForkUnavailableReason(row) {
      const route = row?.routeRef;
      if (route?.runtimeProvider !== 'yeaft' || !route.agentId || !route.sessionId) return 'bad_route';
      if (this.sessionForkPendingKey) return 'fork_pending';
      if (this.connectionState !== 'connected'
          || !this.agents.some(agent => agent.id === route.agentId && agent.online)) return 'agent_offline';
      if (this.isYeaftSessionProcessing(route.sessionId, route.agentId)
          && !this.agents.find(agent => agent.id === route.agentId)?.capabilities?.includes('session_fork_while_running')) {
        return 'session_running';
      }
      return null;
    },
    async copyCatalogSession(row, options = {}) {
      const unavailable = this.sessionForkUnavailableReason(row);
      if (unavailable) return { ok: false, op: 'copy', error: { code: unavailable } };
      const route = { ...row.routeRef };
      const fromTurn = Object.prototype.hasOwnProperty.call(options, 'throughTurnId');
      if (fromTurn) {
        if (typeof options.throughTurnId !== 'string' || !options.throughTurnId.trim()) {
          return { ok: false, op: 'copy', error: { code: 'invalid_fork_boundary' } };
        }
        if (!this.agents.find(agent => agent.id === route.agentId)?.capabilities?.includes('session_fork_from_turn')) {
          return { ok: false, op: 'copy', error: { code: 'session_fork_from_turn_unsupported' } };
        }
      }
      const fence = this.sessionBranchFence();
      this.sessionForkPendingKey = yeaftCatalogKey(route.agentId, route.sessionId);
      this.sessionForkState = 'copying';
      try {
        // Whole copies retain the old wire contract. Turn copies require an
        // explicit capability: an old Agent must never silently copy later rows.
        const result = await this.sessionCrudRequest('copy', {
          sessionId: route.sessionId,
          ...(fromTurn ? { throughTurnId: options.throughTurnId } : {}),
        }, { agentId: route.agentId });
        if (!result?.ok || !result.session?.id) return result;
        if (result.session.agentId !== route.agentId || !this.isSessionBranchFenceCurrent(fence)) return result;
        this.sessionForkState = 'success';
        await new Promise(resolve => setTimeout(resolve, YEAFT_SESSION_COPY_SUCCESS_MS));
        if (!this.isSessionBranchFenceCurrent(fence)) return result;
        const copiedRoute = {
          runtimeProvider: 'yeaft',
          agentId: route.agentId,
          sessionId: result.session.id,
        };
        this.openCatalogSession({
          catalogKey: yeaftCatalogKey(copiedRoute.agentId, copiedRoute.sessionId),
          routeRef: copiedRoute,
        });
        return result;
      } catch (error) {
        return { ok: false, op: 'copy', error: { code: 'fork_failed', message: error?.message || String(error) } };
      } finally {
        this.sessionForkState = 'idle';
        this.sessionForkPendingKey = null;
      }
    },
    // Navigation belongs to the initiating browser view, never to a broadcast
    // CRUD acknowledgement or a view entered after reconnect / owner change.
    sessionBranchFence() {
      return {
        connectionGeneration: Number(this.chatHistoryConnectionGeneration || 0),
        authGeneration: Number(useAuthStore().authGeneration || 0),
        route: JSON.stringify(this.activeSessionRoute),
        navigationGeneration: this.sessionBranchNavigationGeneration,
      };
    },
    isSessionBranchFenceCurrent(fence) {
      return fence.navigationGeneration === this.sessionBranchNavigationGeneration
        && fence.connectionGeneration === Number(this.chatHistoryConnectionGeneration || 0)
        && fence.authGeneration === Number(useAuthStore().authGeneration || 0)
        && fence.route === JSON.stringify(this.activeSessionRoute);
    },
    sessionMergeUnavailableReason(row) {
      const route = row?.routeRef;
      if (route?.runtimeProvider !== 'yeaft' || !route.agentId || !route.sessionId) return 'bad_route';
      const agent = this.agents.find(agent => agent.id === route.agentId);
      if (this.connectionState !== 'connected' || !agent?.online || row.availability === 'offline') return 'agent_offline';
      if (!agent.capabilities?.includes('session_merge')) return 'session_merge_unsupported';
      if (this.sessionMergePendingKey) return 'merge_pending';
      if (this.isYeaftSessionProcessing(route.sessionId, route.agentId)) return 'session_running';
      return null;
    },
    sessionMergeCandidates(row) {
      const source = row?.routeRef;
      const unavailable = this.sessionMergeUnavailableReason(row);
      if (!source || (unavailable && unavailable !== 'merge_pending')) return [];
      return this.sidebarSessionCatalog.filter(candidate => (
        candidate.routeRef?.runtimeProvider === 'yeaft'
        && candidate.routeRef.agentId === source.agentId
        && candidate.routeRef.sessionId !== source.sessionId
        && candidate.availability === 'online'
        && !this.isYeaftSessionProcessing(candidate.routeRef.sessionId, source.agentId)
      ));
    },
    openSessionMerge(row) {
      if (this.sessionMergeUnavailableReason(row)) return false;
      this.sessionMergeSource = { ...row, routeRef: { ...row.routeRef } };
      return true;
    },
    async mergeCatalogSessions(row, otherRow) {
      const unavailable = this.sessionMergeUnavailableReason(row);
      if (unavailable) return { ok: false, op: 'merge', error: { code: unavailable } };
      const route = row.routeRef;
      const other = otherRow?.routeRef;
      if (!other || other.runtimeProvider !== 'yeaft' || other.agentId !== route.agentId
          || !this.sessionMergeCandidates(row).some(candidate => candidate.routeRef.sessionId === other.sessionId)) {
        return { ok: false, op: 'merge', error: { code: 'invalid_merge_source' } };
      }
      this.sessionMergePendingKey = yeaftCatalogKey(route.agentId, route.sessionId);
      try {
        return await this.sessionCrudRequest('merge', {
          sessionId: route.sessionId,
          otherSessionId: other.sessionId,
        }, { agentId: route.agentId });
      } catch (error) {
        return { ok: false, op: 'merge', error: { code: 'merge_failed', message: error?.message || String(error) } };
      } finally {
        this.sessionMergePendingKey = null;
      }
    },
    reorderCatalogSessions(rows) {
      if (!Array.isArray(rows) || rows.length === 0
        || Object.keys(this.sessionCatalogMutationRequests).length > 0) return false;
      if (this.sessionCatalogProtocolSupported === false) {
        if (this.sidebarSessionCatalogLoading) return false;
        const sessions = getSessionsStore();
        const keys = rows.filter(row => row?.runtimeProvider === 'yeaft')
          .map(row => `${row.routeRef.agentId}\u001f${row.routeRef.sessionId}`);
        const ordered = sessions?.reorderSessionsGlobally?.(keys) || [];
        if (ordered.length === 0) return false;
        this.sessionCrudRequest('reorder', { sessions: ordered });
        return true;
      }
      const requestId = `session_order_${crypto.randomUUID()}`;
      const previousCatalog = beginCatalogMutation(this, requestId);
      this.sessionCatalog = rows.map((row, index) => ({ ...row, sortRank: index }));
      const sent = this.sendWsMessage({
        type: 'reorder_session_catalog',
        requestId,
        sessions: this.sessionCatalog.map((row, index) => ({
          catalogKey: row.catalogKey,
          routeRef: row.routeRef,
          pinned: !!row.pinned,
          sortRank: index,
        })),
      });
      if (!sent) {
        this.sessionCatalog = previousCatalog;
        delete this.sessionCatalogMutationRequests[requestId];
        return false;
      }
      return true;
    },
    finishSessionCatalogMutation(msg) {
      const finished = finishCatalogMutation(this, msg);
      if (!finished) return false;
      if (msg?.ok === true && msg?.type === 'session_ui_metadata_updated') {
        const applyMetadata = (row) => {
          if (!row) return;
          row.pinned = msg.pinned === true;
          if (Object.prototype.hasOwnProperty.call(msg, 'sortRank')) {
            row.sortRank = Number.isFinite(msg.sortRank) ? msg.sortRank : null;
          }
        };
        applyMetadata(this.sessionCatalog.find(item => item.catalogKey === msg.catalogKey));
        applyMetadata(this.hiddenSessionCatalog.find(item => item.catalogKey === msg.catalogKey));
      }
      if (msg?.ok === true && msg?.type === 'session_catalog_reorder_result') {
        persistCatalogYeaftOrder(this.sessionCatalog);
      }
      return true;
    },
    visibleSessionNavigationOrigin() {
      // Galaxy owns its drawer visibility and supplies an origin explicitly.
      if (this.uiMode !== 'classic' || this.workCenterOpen || this.digitalPersonOpen || this.pluginCenterOpen) return null;
      if (this.currentView === 'chat' && this.isSplitMode) {
        const panel = this.panels.find(row => row.id === (this.activePanelId || this.panels[0]?.id));
        const row = this.conversations.find(row => row.id === panel?.conversationId && row.type !== 'yeaft');
        return row && { runtimeProvider: row.provider || 'claude-code', agentId: row.agentId, sessionId: row.id };
      }
      return this.activeSessionRoute;
    },
    recordSessionNavigation(route, from) {
      const auth = useAuthStore();
      if (!auth.isAuthenticated || !auth.userId) return;
      // A local restore pointer alone isn't proof of a usable prior route.
      sessionNavigationHistory(this, String(auth.userId)).record(route, () =>
        from && availableSessionHistoryRows(this).some(row => sameSessionRoute(row.routeRef, from)) ? from : null);
    },
    resolveCatalogCliConversation(descriptor) {
      const ref = descriptor?.routeRef;
      if (!['claude-code', 'copilot'].includes(ref?.runtimeProvider)
        || !ref.agentId || !ref.sessionId || descriptor.catalogKey !== chatCatalogKey(ref.sessionId)) return null;
      const existing = this.conversations.find(row => row.id === ref.sessionId && row.type !== 'yeaft');
      if (existing) {
        return existing.agentId === ref.agentId && (existing.provider || 'claude-code') === ref.runtimeProvider
          ? existing : null;
      }
      // Catalog and conversation inventory are independent projections. Only a
      // fresh, authenticated server catalog can fill in missing CLI metadata.
      if (this.sessionCatalogProtocolSupported !== true) return null;
      const row = availableSessionHistoryRows(this).find(candidate =>
        candidate.catalogKey === descriptor.catalogKey && sameSessionRoute(candidate.routeRef, ref));
      if (!row) return null;
      return { id: ref.sessionId, agentId: ref.agentId, provider: ref.runtimeProvider,
        type: 'chat', workDir: row.workDir || '', title: row.title, agentName: row.agentName, agentOnline: true };
    },
    openCatalogSession(descriptor, { navigationFrom = this.visibleSessionNavigationOrigin() } = {}) {
      if (!descriptor?.catalogKey || !descriptor.routeRef) return false;
      const { runtimeProvider, agentId, sessionId } = descriptor.routeRef;
      if (!['yeaft', 'claude-code', 'copilot'].includes(runtimeProvider)) return false;
      const cli = runtimeProvider !== 'yeaft' && this.resolveCatalogCliConversation(descriptor);
      if (runtimeProvider !== 'yeaft' && !cli) return false;
      sessionHelpers.invalidateCliConversationStartNavigation(this);
      // Leave auxiliary surfaces before provider navigation can short-circuit
      // for an already-active Session (including CLI split panes).
      this.leaveDigitalPerson();
      this.closePluginCenter();
      this.closeSessionSidebar();
      this.activeCatalogKey = descriptor.catalogKey;
      if (runtimeProvider === 'yeaft') {
        // A repeated click is a manual refresh. Navigation instead validates
        // the cached tail once, including when two Agents share a Session id
        // (enterYeaft changes currentAgent before the filter is applied).
        const refresh = sameSessionRoute(this.activeSessionRoute, descriptor.routeRef);
        this.enterYeaft(agentId, { deferBootstrap: true });
        this.setActiveSessionFilter(sessionId, { agentId, force: !refresh, navigation: !refresh, navigationFrom });
        if (refresh) this.reloadYeaftMessages();
        return sameSessionRoute(this.activeSessionRoute, descriptor.routeRef);
      }
      if (!this.conversations.includes(cli)) this.conversations.push(cli);
      if (this.currentView === 'yeaft') this.activateChatView({ persistPreference: true, restoreColdSelection: false });
      return this.selectConversation(sessionId, agentId, { refresh: true, runtimeProvider, navigationFrom });
    },
    syncChatConversationHistory(conversationId) {
      if (!conversationId) return null;
      const catalogKey = chatCatalogKey(conversationId);
      if (this.chatHistoryRequests[catalogKey]?.loading) {
        return this.chatHistoryRequests[catalogKey].requestId;
      }
      const lastSeenDbId = msgHelpers.maxDbMessageId(this.messagesMap[conversationId]);
      return this.requestChatHistory(conversationId, lastSeenDbId === null
        ? { mode: 'recent' }
        : { mode: 'delta', afterMessageId: lastSeenDbId });
    },
    requestChatHistory(conversationId, {
      mode = 'recent', turns = mode === 'recent' ? RECENT_HISTORY_TURNS : null,
      beforeId = null, afterMessageId = null,
    } = {}) {
      if (!conversationId) return null;
      const catalogKey = chatCatalogKey(conversationId);
      if (this.chatHistoryRequestIdSupported !== true && this.chatHistoryRequests[catalogKey]?.loading) {
        return null;
      }
      const cursor = beforeId ?? afterMessageId ?? null;
      const requestId = this.beginChatHistoryRequest(conversationId, mode, cursor);
      const sent = this.sendWsMessage({
        type: 'sync_messages',
        conversationId,
        ...(turns != null ? { turns } : {}),
        ...(beforeId != null ? { beforeId } : {}),
        ...(afterMessageId != null ? { afterMessageId } : {}),
        requestId,
      });
      if (!sent) {
        cancelChatHistoryRequest(this, catalogKey, requestId, 'send_failed');
        return null;
      }
      setTimeout(() => {
        cancelChatHistoryRequest(this, catalogKey, requestId, 'history_load_timeout');
      }, 10_000);
      return requestId;
    },
    beginChatHistoryRequest(conversationId, mode = 'recent', cursor = null) {
      return beginChatHistoryRequest(this, conversationId, mode, cursor);
    },
    isCurrentChatHistoryResponse(msg) {
      if (!msg?.conversationId || !msg?.requestId || !msg?.catalogKey) return false;
      const expectedCatalogKey = chatCatalogKey(msg.conversationId);
      if (msg.catalogKey !== expectedCatalogKey) return false;
      const pending = this.chatHistoryRequests[expectedCatalogKey];
      return !!pending
        && pending.loading === true
        && pending.requestId === msg.requestId
        && Number(pending.connectionGeneration || 0) === Number(this.chatHistoryConnectionGeneration || 0);
    },
    finishChatHistoryRequest(msg) {
      if (!this.isCurrentChatHistoryResponse(msg)) return false;
      const pending = this.chatHistoryRequests[msg.catalogKey];
      this.chatHistoryRequests[msg.catalogKey] = { ...pending, loading: false };
      return true;
    },

    isRefreshingSession(convId) {
      if (convId) return !!this.refreshingSessionMap[convId];
      return this.refreshingSession;
    },
    setRefreshingSession(convId, value) {
      if (convId) { this.refreshingSessionMap[convId] = value; }
      this.refreshingSession = value;
    },

    // =====================
    // /btw mode (multi-turn side question)
    // =====================
    enterBtwMode() {
      this.btwMode = true;
      this.btwMessages = [];
      this.btwLoading = false;
      this.btwSessionId = null;
    },
    sendBtwQuestion(question) {
      if (!this.currentConversation) return false;
      if (this.sendWsMessage({
        type: 'btw_question',
        conversationId: this.currentConversation,
        question,
        btwSessionId: this.btwSessionId  // null for first question, reuse for subsequent
      }) === false) return false;
      this.btwMessages.push({ role: 'user', content: question });
      this.btwMessages.push({ role: 'assistant', content: '' }); // placeholder for streaming
      this.btwLoading = true;
      return true;
    },
    closeBtw() {
      this.btwMode = false;
      this.btwMessages = [];
      this.btwLoading = false;
      this.btwSessionId = null;
    },
    appendBtwDelta(delta) {
      const lastMsg = this.btwMessages[this.btwMessages.length - 1];
      if (lastMsg && lastMsg.role === 'assistant') {
        lastMsg.content += delta;
      }
    },

    // =====================
    // Sub-Agents
    // =====================
    addSubagent(conversationId, info) {
      if (!this.subagents[conversationId]) {
        this.subagents[conversationId] = {};
      }
      this.subagents[conversationId][info.id] = {
        id: info.id,
        slug: info.slug || info.id,
        type: info.type || 'Task',
        description: info.description || '',
        parentToolUseId: info.parentToolUseId || null,
        status: 'running',
        startTime: Date.now(),
        messages: [],
        toolCallCount: 0
      };
      // Auto-open panel when first subagent starts for current conversation
      if (conversationId === this.currentConversation && this.activeRightPanel !== 'subagents') {
        this.activeRightPanel = 'subagents';
      }
    },
    appendSubagentMessage(conversationId, subagentId, message) {
      const convSubagents = this.subagents[conversationId];
      if (!convSubagents || !convSubagents[subagentId]) return;
      const agent = convSubagents[subagentId];
      if (message?.type === 'tool') {
        agent.toolCallCount = Number(agent.toolCallCount || 0) + 1;
        return;
      }
      if (message?.type === 'text') agent.messages.push(message);
    },
    completeSubagent(conversationId, subagentId) {
      const convSubagents = this.subagents[conversationId];
      if (!convSubagents || !convSubagents[subagentId]) return;
      convSubagents[subagentId].status = 'completed';
    },

    // =====================
    // WebSocket helpers
    // =====================
    sendWsMessage(msg) { return wsHelpers.sendWsMessage(this, msg); },
    parseWsMessage(data) { return wsHelpers.parseWsMessage(this, data); },
    connect() { wsHelpers.connect(this); },
    scheduleReconnect(fastDelay) { wsHelpers.scheduleReconnect(this, fastDelay); },
    manualReconnect() { wsHelpers.manualReconnect(this); },
    revealConnectionNotice() { wsHelpers.revealConnectionNotice(this); },
    startHeartbeat() { wsHelpers.startHeartbeat(this); },
    stopHeartbeat() { wsHelpers.stopHeartbeat(this); },
    setupVisibilityHandler() { wsHelpers.setupVisibilityHandler(this); },

    // =====================
    // Message dispatcher
    // =====================
    handleMessage(msg) { handlerHelpers.handleMessage(this, msg); },

    // =====================
    // Assistant output processing
    // =====================
    getOrCreateExecutionStatus(conversationId) { return assistantOutputHelpers.getOrCreateExecutionStatus(this, conversationId); },
    handleAssistantOutputFrame(conversationId, data, frameAgentId = null) {
      assistantOutputHelpers.handleAssistantOutputFrame(this, conversationId, data, frameAgentId);
    },
    handleClaudeOutput(conversationId, data) { this.handleAssistantOutputFrame(conversationId, data, null); },

    // =====================
    // Message CRUD
    // =====================
    addMessageToConversation(conversationId, msg) {
      return msgHelpers.addMessageToConversation(this, conversationId, msg);
    },
    pruneConversationMessageRetention(conversationId, sessionId = null, agentId = null, limits = undefined) {
      return pruneConversationMessageRetention(this, { conversationId, sessionId, agentId, limits });
    },
    appendToAssistantMessageForConversation(conversationId, text, opts) { msgHelpers.appendToAssistantMessageForConversation(this, conversationId, text, opts); },
    finishStreamingForConversation(conversationId, options) { msgHelpers.finishStreamingForConversation(this, conversationId, options); },
    sweepStaleStreamingForConversation(conversationId) { msgHelpers.sweepStaleStreamingForConversation(this, conversationId); },
    appendToAssistantMessage(text) { this.appendToAssistantMessageForConversation(this.currentConversation, text); },
    finishStreaming() { this.finishStreamingForConversation(this.currentConversation); },
    addMessage(msg) { this.addMessageToConversation(this.currentConversation, msg); },
    loadHistoryMessages(historyMessages) { msgHelpers.loadHistoryMessages(this, historyMessages); },
    formatDbMessage(dbMsg) { return msgHelpers.formatDbMessage(dbMsg); },

    // =====================
    // Conversation lifecycle
    // =====================
    selectAgent(agentId) { return convHelpers.selectAgent(this, agentId); },
    createConversation(workDir, agentId = null, disallowedTools = null, options = undefined) { convHelpers.createConversation(this, workDir, agentId, disallowedTools, options); },
    resumeConversation(claudeSessionId, workDir, agentId = null, disallowedToolsOrOptions = null, maybeOptions = null) { convHelpers.resumeConversation(this, claudeSessionId, workDir, agentId, disallowedToolsOrOptions, maybeOptions); },
    selectConversation(conversationId, agentId, options = {}) {
      const conversation = this.conversations.find(row => row?.id === conversationId && row.type !== 'yeaft');
      const route = conversation && {
        runtimeProvider: conversation.provider || 'claude-code', agentId: conversation.agentId, sessionId: conversationId,
      };
      if (options.runtimeProvider && (!route || route.runtimeProvider !== options.runtimeProvider || route.agentId !== agentId)) return false;
      const from = options.navigationFrom === undefined ? this.visibleSessionNavigationOrigin() : options.navigationFrom;
      convHelpers.selectConversation(this, conversationId, agentId, options);
      const selected = !!route && this.currentView === 'chat' && (this.isSplitMode
        ? this.panels.find(panel => panel.id === (this.activePanelId || this.panels[0]?.id))?.conversationId === conversationId
        : sameSessionRoute(this.activeSessionRoute, route));
      if (selected) this.recordSessionNavigation(route, from);
      return selected;
    },
    updateConversationSettings(conversationId, settings) { convHelpers.updateConversationSettings(this, conversationId, settings); },
    toggleConversationMcp(serverName, enabled) { convHelpers.toggleConversationMcp(this, serverName, enabled); },
    deleteConversation(conversationId, agentId) { convHelpers.deleteConversation(this, conversationId, agentId); },
    closeSession(conversationId, agentId) { convHelpers.closeSession(this, conversationId, agentId); },
    // ★ Multi-column: column management
    appendColumn(conversationId) { convHelpers.appendColumn(this, conversationId); },
    removeColumn(conversationId) { convHelpers.removeColumn(this, conversationId); },
    sendMessageToConversation(conversationId, text, attachments = [], options = {}) { return convHelpers.sendMessageToConversation(this, conversationId, text, attachments, options); },
    cancelExecutionForConversation(conversationId) { convHelpers.cancelExecutionForConversation(this, conversationId); },
    // ★ Split-screen: panel management
    addPanel() {
      if (this.panels.length >= 3) return;
      const makePanelState = (id, conversationId) => ({
        id,
        conversationId,
        // Panel-local state (split mode only; non-split reads global store)
        activeRightPanel: null
      });
      if (this.panels.length === 0) {
        // Entering split mode: try to restore previous split layout
        const saved = localStorage.getItem('splitPanesSaved');
        if (saved) {
          try {
            const panels = JSON.parse(saved);
            if (Array.isArray(panels) && panels.length >= 2) {
              // Validate conversationIds still exist
              const convIds = new Set(this.conversations.map(c => c.id));
              const validPanels = panels
                .filter(p => p && typeof p.id === 'string')
                .map(p => ({
                  ...makePanelState(p.id, null),
                  conversationId: (p.conversationId && convIds.has(p.conversationId)) ? p.conversationId : null
                }));
              if (validPanels.length >= 2) {
                this.panels = validPanels;
                this.activePanelId = validPanels[0].id;
                // Ensure activeConversations includes all panel conversations
                for (const panel of validPanels) {
                  if (panel.conversationId && !this.activeConversations.includes(panel.conversationId)) {
                    this.activeConversations.push(panel.conversationId);
                  }
                  // Load messages for chat conversations that aren't cached
                  if (panel.conversationId && !this.messagesMap[panel.conversationId]) {
                    this.messagesMap[panel.conversationId] = [];
                    this.requestChatHistory(panel.conversationId, { mode: 'recent' });
                  }
                }
                localStorage.removeItem('splitPanesSaved');
                this.saveOpenSessions();
                return;
              }
            }
          } catch { /* ignore corrupt data */ }
          localStorage.removeItem('splitPanesSaved');
        }
        // Fallback: fresh split — first panel inherits current conversation
        this.panels = [
          makePanelState('panel-0', this.currentConversation),
          makePanelState('panel-1', null)
        ];
        this.activePanelId = 'panel-0';
        // Ensure second conv is in activeConversations if set
      } else {
        const nextId = 'panel-' + Date.now();
        this.panels.push(makePanelState(nextId, null));
      }
      this.saveOpenSessions();
    },
    removePanel(panelId) {
      const idx = this.panels.findIndex(p => p.id === panelId);
      if (idx < 0) return;
      this.panels.splice(idx, 1);
      if (this.panels.length <= 1) {
        // Exit split mode: remaining panel's conversation becomes primary
        const remaining = this.panels[0];
        if (remaining?.conversationId) {
          this.activeConversations = [remaining.conversationId];
        }
        this.panels = [];
        this.activePanelId = null;
      } else if (this.activePanelId === panelId) {
        // Active panel was removed, switch to first remaining
        this.activePanelId = this.panels[0]?.id || null;
      }
      this.saveOpenSessions();
    },
    setPanelConversation(panelId, conversationId, { refresh = false } = {}) {
      const panel = this.panels.find(p => p.id === panelId);
      if (!panel) return;
      const repeatedSelection = panel.conversationId === conversationId;
      panel.conversationId = conversationId;
      // Ensure conversation is in activeConversations
      if (conversationId && !this.activeConversations.includes(conversationId)) {
        this.activeConversations.push(conversationId);
      }
      // Ensure messagesMap entry exists
      if (conversationId && !this.messagesMap[conversationId]) {
        this.messagesMap[conversationId] = [];
        this.syncChatConversationHistory(conversationId);
      } else if (conversationId && (refresh || !repeatedSelection)) {
        this.syncChatConversationHistory(conversationId);
      }
      this.saveOpenSessions();
    },
    setActivePanel(panelId) {
      this.activePanelId = panelId;
    },
    // ★ Split to new panel: add a conversation to a new panel on the right
    splitToPanel(conversationId) {
      if (!conversationId) return;
      const makePanelState = (id, convId) => ({
        id,
        conversationId: convId,
        activeRightPanel: null
      });
      if (this.panels.length === 0) {
        // Not in split mode yet — enter split mode
        this.panels = [
          makePanelState('panel-0', this.currentConversation),
          makePanelState('panel-' + Date.now(), conversationId)
        ];
        this.activePanelId = this.panels[1].id;
      } else if (this.panels.length >= 3) {
        // Max panels reached — replace last panel
        this.panels[this.panels.length - 1].conversationId = conversationId;
        this.activePanelId = this.panels[this.panels.length - 1].id;
      } else {
        // Add new panel
        const newId = 'panel-' + Date.now();
        this.panels.push(makePanelState(newId, conversationId));
        this.activePanelId = newId;
      }
      // Ensure conversation is in activeConversations
      if (!this.activeConversations.includes(conversationId)) {
        this.activeConversations.push(conversationId);
      }
      // Ensure messagesMap entry exists
      if (!this.messagesMap[conversationId]) {
        this.messagesMap[conversationId] = [];
        this.requestChatHistory(conversationId, { mode: 'recent' });
      }
      this.saveOpenSessions();
    },
    // ★ Check if a conversation is in any panel
    isInAnyPanel(conversationId) {
      return this.panels.some(p => p.conversationId === conversationId);
    },
    // ★ Session Pin
    setSessionPinned(sessionId, pinned, meta = {}) {
      if (!sessionId) return;
      const agentId = meta && meta.agentId ? meta.agentId : null;
      if (this.sessionCatalogProtocolSupported === false && !agentId) {
        const conversation = this.conversations.find(row => row.id === sessionId);
        if (conversation) conversation.pinned = !!pinned;
      }
      const isPinned = agentId
        ? !!(getSessionsStore()?.sessionById?.(sessionId, agentId)?.pinned)
        : this.pinnedSessions.includes(sessionId);
      if (pinned && !isPinned) {
        this.pinnedSessions.unshift(sessionId);
      } else if (!pinned && isPinned) {
        const idx = this.pinnedSessions.indexOf(sessionId);
        if (idx >= 0) this.pinnedSessions.splice(idx, 1);
      }
      try {
        localStorage.setItem('pinned-sessions', JSON.stringify(this.pinnedSessions));
      } catch (e) {
        console.warn('[chat] failed to persist pinnedSessions:', e?.message || e);
      }
      // If this id is a Yeaft Session row, keep its metadata in sync too.
      // Chat conversations are ignored by the sessions store because they
      // don't exist in that map.
      try {
        const gs = window.Pinia?.useSessionsStore?.() || (window.__useSessionsStore && window.__useSessionsStore());
        const targetAgentId = resolveAgentIdForSession(this, sessionId, agentId);
        if (gs && typeof gs.applyPinState === 'function') gs.applyPinState(sessionId, !!pinned, targetAgentId);
      } catch (_) { /* no sessions store in some tests */ }
    },
    togglePin(sessionId, meta = {}) {
      const agentId = meta && meta.agentId ? meta.agentId : null;
      const row = agentId ? getSessionsStore()?.sessionById?.(sessionId, agentId) : null;
      const hasExplicitPinned = meta && Object.prototype.hasOwnProperty.call(meta, 'pinned');
      const isPinned = row ? !!row.pinned : (hasExplicitPinned ? !!meta.pinned : this.pinnedSessions.includes(sessionId));
      const nextPinned = !isPinned;
      // Optimistic local update; the server `session_pinned` ack reapplies
      // the authoritative state and updates Yeaft session row metadata.
      this.setSessionPinned(sessionId, nextPinned, { agentId });
      const payload = {
        type: nextPinned ? 'pin_session' : 'unpin_session',
        conversationId: sessionId,
      };
      if (meta && meta.sessionKind === 'yeaft') {
        payload.sessionKind = 'yeaft';
        if (meta.agentId) payload.agentId = meta.agentId;
        if (meta.sessionName) payload.sessionName = meta.sessionName;
        if (meta.workDir) payload.workDir = meta.workDir;
      }
      // Persist to server.
      this.sendWsMessage(payload);
    },
    isSessionPinned(sessionId) {
      return this.pinnedSessions.includes(sessionId);
    },
    /**
     * fix-yeaft-session-list-and-menu: single owner for `pinnedSessions`
     * + its localStorage cache. Called by the yeaft sessions store when a
     * server-decorated snapshot arrives so the in-memory + cached pin
     * state stays consistent with what the server says.
     *
     * Scoping rule — `pinnedSessions` is shared across chat + every
     * yeaft agent, so this call must only touch ids that belong to
     * `agentId`. Callers pass `isOwnedByAgent(id)` to identify which of
     * the currently-pinned ids are this agent's, so unpins coming from
     * agent A don't accidentally drop a pin owned by agent B (whose
     * snapshot will reconcile on its own pass) or by a chat session.
     *
     * @param {string|null} agentId
     * @param {Set<string>} pinnedInSnapshot  ids the snapshot says are pinned
     * @param {(id:string) => boolean} isOwnedByAgent  predicate for "this id is owned by `agentId`"
     */
    applyServerPinSnapshot(agentId, pinnedInSnapshot, isOwnedByAgent) {
      if (!Array.isArray(this.pinnedSessions)) return;
      // Add: snapshot pins the chat store doesn't know yet. unshift to
      // match togglePin's "newest at the front" ordering.
      const existing = new Set(this.pinnedSessions);
      const toAdd = [];
      for (const id of pinnedInSnapshot) {
        if (!existing.has(id)) toAdd.push(id);
      }
      if (toAdd.length > 0) {
        this.pinnedSessions = [...toAdd, ...this.pinnedSessions];
      }
      // Remove: pins this agent owns but the snapshot no longer marks
      // as pinned. Cross-agent / chat-owned ids are untouched.
      if (agentId) {
        const next = this.pinnedSessions.filter(id => {
          if (!isOwnedByAgent(id)) return true;       // foreign / chat / other agent
          return pinnedInSnapshot.has(id);             // this agent: obey snapshot
        });
        if (next.length !== this.pinnedSessions.length) {
          this.pinnedSessions = next;
        }
      }
      try {
        localStorage.setItem('pinned-sessions', JSON.stringify(this.pinnedSessions));
      } catch (e) {
        console.warn('[chat] failed to persist pinnedSessions:', e?.message || e);
      }
    },
    completeYeaftTurnRuntime({ agentId = null, sessionId, vpId, turnId, conversationId }) {
      const turnKey = yeaftTurnStateKey(this, agentId, turnId);
      const removed = this.activeVpTurns?.[turnKey];
      if (!sessionId) sessionId = removed?.sessionId;
      if (!vpId) vpId = removed?.vpId;
      if (!agentId) agentId = removed?.agentId;
      retireQueryProgress(this, agentId, conversationId || removed?.conversationId, [turnId]);
      const { [turnKey]: _active, ...active } = this.activeVpTurns;
      const { [turnKey]: _stopping, ...stopping } = this.stoppingVpTurnIds;
      this.activeVpTurns = active;
      this.stoppingVpTurnIds = stopping;
      const statuses = { ...this.vpStatuses };
      for (const [key, status] of Object.entries(statuses)) {
        if (status?.vpId !== vpId || !matchesYeaftRuntimeIdentity(status, sessionId, agentId)) continue;
        if (Array.isArray(status.threads)) {
          // Error rows are already terminal. Keep their turn identity even if
          // the Agent didn't include errorDetail so the UI can scope them.
          const threads = status.threads.map(thread => thread.turnId === turnId && thread.state !== 'error'
            ? { ...thread, state: 'idle', status: 'idle', turnId: null } : thread);
          const live = threads.filter(thread => YEAFT_RUNNING_VP_STATES.has(thread.state));
          const state = ['tool', 'streaming', 'retrying', 'thinking', 'typing', 'error', 'idle']
            .find(candidate => threads.some(thread => thread.state === candidate)) || 'idle';
          statuses[key] = { ...status, threads, runningThreadCount: live.length, state,
            turnId: status.turnId === turnId && status.state !== 'error' ? null : status.turnId };
        } else if ((!status.turnId || status.turnId === turnId)
            && !Object.values(active).some(turn => turn.vpId === vpId
              && matchesYeaftRuntimeIdentity(turn, sessionId, agentId))) {
          statuses[key] = { ...status, state: status.state === 'error' ? 'error' : 'idle',
            turnId: status.state === 'error' ? status.turnId : null, runningThreadCount: 0 };
        }
      }
      this.vpStatuses = statuses;
      this.clearYeaftSessionProcessingIfIdle(sessionId, { agentId });
    },
    reconcileYeaftRuntimeFromStatuses(msg, statuses, { sessionId = null, vpId = null } = {}) {
      const agentId = msg.agentId;
      const conversationId = msg.conversationId;
      if (!agentId || !conversationId || this.connectionState !== 'connected'
          || !this.agents.some(agent => agent.id === agentId && agent.online)
          || this.yeaftConversationIdsByAgent?.[agentId] !== conversationId
          || isRetiredYeaftConversation(this, agentId, conversationId)) return;
      const active = { ...this.activeVpTurns };
      const stopping = { ...this.stoppingVpTurnIds };
      const affectedSessions = new Set();
      for (const [key, turn] of Object.entries(active)) {
        if (turn.agentId !== agentId || (sessionId != null && turn.sessionId !== sessionId)
            || (vpId != null && turn.vpId !== vpId)) continue;
        const live = statuses.some(status => statusOwnsRunningTurn(status, turn)
          // Older brokers lack a complete thread inventory. Their running
          // aggregate alone cannot prove that a particular turn has finished.
          || (status?.vpId === turn.vpId && (status.sessionId || status.groupId) === turn.sessionId
            && !Array.isArray(status.threads) && YEAFT_RUNNING_VP_STATES.has(status.state)));
        if (live) continue;
        delete active[key];
        delete stopping[key];
        stopOrphanedTurnMessages(this, turn, conversationId);
        affectedSessions.add(turn.sessionId);
      }
      this.activeVpTurns = active;
      this.stoppingVpTurnIds = stopping;
      pruneQueryProgress(this, agentId, conversationId, { sessionId, vpId });
      for (const id of affectedSessions) this.clearYeaftSessionProcessingIfIdle(id, { agentId });
    },
    clearYeaftSessionProcessingIfIdle(sessionId, { agentId = null, ignoreStatuses = false } = {}) {
      if (!sessionId) return;
      const resolvedAgentId = agentId || resolveAgentIdForSession(this, sessionId);
      const hasActiveTurn = Object.values(this.activeVpTurns || {}).some((info) => (
        matchesYeaftRuntimeIdentity(info, sessionId, resolvedAgentId)
      ));
      if (hasActiveTurn) return;
      const sessionKey = yeaftSessionIdentityKey(resolvedAgentId, sessionId);
      if (!ignoreStatuses && resolvedAgentId
        && hasPendingOptimisticPreviewRoot(this, yeaftCatalogKey(resolvedAgentId, sessionId))) return;
      const turnSnap = sessionKey ? this.yeaftSessionTurnsBySession?.[sessionKey] : null;
      if (!ignoreStatuses && isCurrentSessionTurnSnapshot(this, turnSnap)
        && turnSnap.turns?.some(turn => LIVE_SESSION_TURN_STATES.has(turn.state))) return;
      if (!ignoreStatuses) {
        const hasRunningStatus = Object.values(this.vpStatuses || {}).some((status) => (
          matchesYeaftRuntimeIdentity(status, sessionId, resolvedAgentId)
          && YEAFT_RUNNING_VP_STATES.has(status?.state)
        ));
        if (hasRunningStatus) return;
      }
      const processingKey = yeaftSessionIdentityKey(resolvedAgentId, sessionId);
      const next = { ...(this.yeaftProcessingSessions || {}) };
      if (processingKey) delete next[processingKey];
      if (hasUniqueLegacyYeaftSessionOwner(this, sessionId, resolvedAgentId)) delete next[sessionId];
      this.yeaftProcessingSessions = next;
      if (resolvedAgentId && sessionId) {
        clearCosmosDismissedSignalsForScope(this, { agentId: resolvedAgentId, sessionId, kinds: ['running'] });
      }
      const conversationId = this.yeaftConversationIdsByAgent?.[resolvedAgentId];
      const prefix = yeaftAgentSessionIdentityPrefix(resolvedAgentId);
      if (conversationId && !Object.keys(next).some(key => key.startsWith(prefix))
          && !Object.values(this.activeVpTurns).some(turn => turn.agentId === resolvedAgentId)
          && !Object.values(this.vpStatuses).some(status => status.agentId === resolvedAgentId
            && YEAFT_RUNNING_VP_STATES.has(status.state))) {
        delete this.processingConversations[conversationId];
        watchdogHelpers.stopProcessingWatchdog(this, conversationId);
      }
    },
    sendMessage(text, attachments = [], options = {}) { return convHelpers.sendMessage(this, text, attachments, options); },
    cancelExecution() { convHelpers.cancelExecution(this); },
    /**
     * Bug 5: Yeaft-mode stop. ChatInput's default cancel calls
     * cancelExecution() (Chat-mode), which sends `cancel_execution` keyed
     * to a Claude-CLI conversationId — that is a no-op for Yeaft because
     * Yeaft runs its own engine inside the agent and tracks abort
     * controllers per-thread. Send `yeaft_abort_all` instead so every
     * in-flight thread's AbortController fires. The agent emits
     * `yeaft_aborted` ack which clears `processingConversations` via the
     * standard pipeline.
     */
    cancelYeaft() {
      if (!this.currentAgent) return;
      this.sendWsMessage({
        type: 'yeaft_abort_all',
        agentId: this.currentAgent,
      });
      // Clear only this Agent's local runtime slice. The Web may be showing
      // same-id Sessions from other Agents in the unified catalog.
      const activeConversationId = this.yeaftConversationIdsByAgent?.[this.currentAgent] || this.yeaftConversationId;
      if (activeConversationId) delete this.processingConversations[activeConversationId];
      clearYeaftAgentRuntimeState(this, this.currentAgent);
    },
    cancelYeaftSession(sessionId, { agentId = null, waitForAck = false, keepCheckpoint = false } = {}) {
      const targetAgentId = resolveAgentIdForSession(this, sessionId, agentId);
      if (!targetAgentId || !sessionId) return false;
      const sent = this.sendWsMessage({
        type: 'yeaft_abort_all',
        agentId: targetAgentId,
        sessionId,
        // Composer Stop still cancels the entire Session. Only the Agent
        // knows whether one unambiguous execution can be continued later.
        ...(keepCheckpoint ? { keepCheckpoint: true } : {}),
      });
      if (sent === false) return false;
      // Task controls keep the runtime projection until an authoritative ack/end.
      // Optimistic cleanup would release their stop latch while abort is in flight.
      if (waitForAck) return true;
      this.recordYeaftSessionPreview(sessionId, targetAgentId, { clearAsk: true, cancelTurn: true });
      clearLiveSessionTurns(this, targetAgentId, sessionId);
      this.activeVpTurns = Object.fromEntries(
        Object.entries(this.activeVpTurns || {}).filter(([, info]) => (
          !matchesYeaftRuntimeIdentity(info, sessionId, targetAgentId)
        ))
      );
      this.stoppingVpTurnIds = Object.fromEntries(
        Object.entries(this.stoppingVpTurnIds || {}).filter(([turnId]) => this.activeVpTurns?.[turnId])
      );
      this.vpStatuses = Object.fromEntries(
        Object.entries(this.vpStatuses || {}).filter(([, status]) => (
          !matchesYeaftRuntimeIdentity(status, sessionId, targetAgentId)
        ))
      );
      this.clearYeaftSessionProcessingIfIdle(sessionId, {
        agentId: targetAgentId,
        ignoreStatuses: true,
      });
      return true;
    },
    /**
     * Per-VP stop: abort a single VP turn by turnId without affecting siblings.
     * `sessionId` / `vpId` are optional metadata for newer agents; old agents
     * still use the turnId-only path.
     */
    stopYeaftTurn({ userTurnId, sessionId = this.yeaftActiveSessionFilter, agentId = null } = {}) {
      const targetAgentId = resolveAgentIdForSession(this, sessionId, agentId);
      if (!userTurnId || !sessionId || !targetAgentId) return false;
      const key = yeaftSessionIdentityKey(targetAgentId, sessionId);
      const turn = this.yeaftSessionTurnsBySession[key]?.turns.find(row => row.userTurnId === userTurnId);
      if (!turn || !LIVE_SESSION_TURN_STATES.has(turn.state)) return false;
      // Backend resolves all queued/running executions from the root, including
      // executions not yet announced via vp_turn_start after reconnect.
      return this.sendWsMessage({ type: 'yeaft_abort_turn', agentId: targetAgentId, sessionId, userTurnId }) !== false;
    },
    setYeaftTurnPaused({ userTurnId, sessionId = this.yeaftActiveSessionFilter, agentId = null, paused } = {}) {
      if (typeof paused !== 'boolean') return false;
      if (this.connectionState !== 'connected' || this.wsVerifying) return false;
      const targetAgentId = resolveAgentIdForSession(this, sessionId, agentId);
      if (!userTurnId || !sessionId || !targetAgentId) return false;
      if (!this.agents.some(agent => agent.id === targetAgentId && agent.online)) return false;
      if (!this.hasAgentCapability(targetAgentId, 'session_turn_pause')) return false;
      const conversationId = this.yeaftConversationIdsByAgent?.[targetAgentId];
      const key = yeaftSessionIdentityKey(targetAgentId, sessionId);
      const snapshot = this.yeaftSessionTurnsBySession?.[key];
      if (!snapshot || !conversationId
          || snapshot.conversationId !== conversationId
          || snapshot.connectionGeneration !== Number(this.chatHistoryConnectionGeneration || 0)) {
        return false;
      }
      const turn = snapshot.turns.find(row => row.userTurnId === userTurnId);
      if (!turn || !LIVE_SESSION_TURN_STATES.has(turn.state) || turn.state === 'cancelling' || turn.canPause !== true) {
        return false;
      }
      // No optimistic paused state: wait for authoritative `session_turns`.
      return this.sendWsMessage({
        type: 'yeaft_session_pause',
        agentId: targetAgentId,
        sessionId,
        userTurnId,
        paused,
      }) !== false;
    },
    cancelVpTurn(turnId, { sessionId = null, vpId = null, agentId = null } = {}) {
      // sessionId is optional metadata from newer agents. When present we route
      // by the session's owner; the legacy turnId-only path (no sessionId)
      // resolves to currentAgent — matching the pre-refactor behavior where the
      // abort always hit the active page agent.
      const targetAgentId = resolveAgentIdForSession(this, sessionId, agentId);
      if (!targetAgentId || !turnId) return;
      const turnKey = yeaftTurnStateKey(this, targetAgentId, turnId);
      this.stoppingVpTurnIds = {
        ...this.stoppingVpTurnIds,
        [turnKey]: Date.now(),
      };
      const msg = {
        type: 'yeaft_abort_turn',
        agentId: targetAgentId,
        turnId,
      };
      if (sessionId) msg.sessionId = sessionId;
      if (vpId) msg.vpId = vpId;
      this.sendWsMessage(msg);
    },
    cancelVpTurnForSession(vpId, sessionId = null) {
      if (!vpId) return false;
      const targetSessionId = sessionId || this.yeaftActiveSessionFilter || null;
      if (!targetSessionId) return false;
      const targetAgentId = resolveAgentIdForSession(this, targetSessionId);
      if (!targetAgentId) return false;
      const map = this.activeVpTurns || {};
      let bestTurnId = null;
      let bestStartedAt = -Infinity;
      for (const [turnKey, info] of Object.entries(map)) {
        if (!info || info.vpId !== vpId) continue;
        if (!matchesYeaftRuntimeIdentity(info, targetSessionId, targetAgentId)) continue;
        const ts = (typeof info.startedAt === 'number') ? info.startedAt : 0;
        if (ts >= bestStartedAt) {
          bestStartedAt = ts;
          bestTurnId = turnKey;
        }
      }
      if (!bestTurnId) {
        const status = this.vpStatuses?.[vpStatusKey(targetAgentId, targetSessionId, vpId)] || null;
        if (status?.turnId && !['idle', 'offline'].includes(status.state)) {
          bestTurnId = status.turnId;
        }
      }
      if (bestTurnId) {
        const rawTurnId = map[bestTurnId]?.turnId || bestTurnId;
        this.cancelVpTurn(rawTurnId, { sessionId: targetSessionId, vpId });
        return true;
      }
      this.sendWsMessage({
        type: 'yeaft_abort_turn',
        agentId: targetAgentId,
        sessionId: targetSessionId,
        vpId,
      });
      return true;
    },
    answerUserQuestion(requestId, answers, conversationId) { convHelpers.answerUserQuestion(this, requestId, answers, conversationId); },
    refreshAgents() { convHelpers.refreshAgents(this); },
    refreshConversation() { convHelpers.refreshConversation(this); },

    // ★ Phase 6.1: 分页加载（基于 turn，统一走 DB）
    loadMoreMessages() {
      // task-fix-yeaft-load-more-empty: action-level guard. The hint and
      // scroll-trigger in MessageList both gate on currentView, but this
      // is the authoritative stop — Yeaft history doesn't live in the
      // SQLite messageDb that `sync_messages` queries, so dispatching
      // here from Yeaft always returns empty. Any future caller (hotkey,
      // devtools, programmatic) is covered by this single line.
      if (this.currentView === 'yeaft') return;
      if (this.loadingMoreMessages || !this.hasMoreMessages || !this.currentConversation) return;
      this.loadingMoreMessages = true;
      // feat-chat-load-perf: per-call generation so a stale timer from an
      // earlier load-more can't clobber an in-flight second request's
      // spinner. Incremented before the WS dispatch; the setTimeout
      // closure compares against its captured value and bails if a newer
      // call has taken over.
      const generation = (this._loadMoreGeneration = (this._loadMoreGeneration || 0) + 1);

      const msgs = this.messagesMap[this.currentConversation] || [];
      const firstMsgWithId = msgs.find(m => m.dbMessageId);
      const targetConvId = this.currentConversation;
      const cursor = firstMsgWithId?.dbMessageId ?? null;
      this.requestChatHistory(targetConvId, {
        mode: 'older',
        turns: 5,
        beforeId: cursor,
      });

      // feat-chat-load-perf: client-side timeout so the spinner can't get
      // stuck forever. Pre-fix, `loadingMoreMessages` was only cleared by
      // `handleSyncMessagesResult` — any dropped WS message (reconnect mid-
      // flight, server timeout, agent crash) left the user with an
      // indefinite spinner and "history load doesn't work" UX. The 10s
      // budget is generous (a healthy sync round-trip is < 200ms); after
      // it expires we just clear the spinner so the user can scroll and
      // retry. The generation guard above prevents a stale timer from
      // clearing a fresh in-flight request, and the targetConvId match
      // prevents touching an unrelated conversation's UI state if the
      // user switches mid-flight. No clearTimeout by design — guards make
      // stale timers harmless and avoid plumbing a handle through the WS
      // reply path.
      setTimeout(() => {
        if (this._loadMoreGeneration !== generation) return;
        if (this.loadingMoreMessages && this.currentConversation === targetConvId) {
          console.warn('[loadMoreMessages] WS response timeout (10s); clearing spinner');
          this.loadingMoreMessages = false;
        }
      }, 10000);
    },

    /**
     * Yeaft-side counterpart to loadMoreMessages. Requests one more page of
     * older history (20 turns by default) for the active group, using the
     * cursor stamped by the latest `history_loaded` / `yeaft_history_chunk`
     * event. The agent reads from the persisted hot+cold conversation and
     * replies with a `yeaft_history_chunk` envelope; the chunk handler
     * prepends the messages to messagesMap and updates the cursor.
     *
     * Idempotent: re-entering while a page is in flight is a no-op
     * (`yeaftLoadingMoreHistory` gates), and we don't fire if the agent
     * already told us there's nothing more to load.
     */

    reloadYeaftMessages() {
      if (this.currentView !== 'yeaft') return false;
      const sessionId = resolveActiveYeaftSessionId(this);
      const targetAgentId = resolveAgentIdForSession(this, sessionId);
      if (!targetAgentId) return false;
      const sessionKey = yeaftHistoryIdentityKey(targetAgentId, sessionId);
      const deletionRefresh = this.yeaftTurnDeleteHistoryBySession?.[sessionKey];

      // Manual reload means "show me the persisted pane again", not a delta.
      // Do not blank the pane before the reply arrives: load-history also
      // replays metadata (session_ready/status/VP snapshots), and those can be
      // slower than the disk read. The `recent` history chunk atomically
      // replaces this session's persisted rows when it lands, preserving any
      // live streaming row and preventing the refresh button from showing an
      // empty conversation during the round trip.

      const activeRequest = this.yeaftSessionHistoryState?.[sessionKey];
      // Only reuse a tail read. Taking the scoped request fence away from an
      // older page makes its late chunk, error and timeout harmless.
      if (activeRequest?.loading && !['older', 'prefetch'].includes(activeRequest.mode)) {
        if (!activeRequest.requestId) return false;
        this._yeaftManualHistoryRefresh = {
          agentId: targetAgentId,
          sessionId,
          requestId: activeRequest.requestId,
        };
        return activeRequest.requestId;
      }
      const historyRequest = this.beginYeaftHistoryLoad({
        agentId: targetAgentId,
        sessionId,
        mode: 'recent',
        preserveLoaded: false,
      });
      if (!historyRequest) return false;
      this._yeaftManualHistoryRefresh = {
        agentId: targetAgentId,
        sessionId,
        requestId: historyRequest.requestId,
      };

      const perfTraceId = createPerfTraceId();
      this.yeaftHistoryPerfTraceBySession = {
        ...(this.yeaftHistoryPerfTraceBySession || {}),
        [sessionKey]: perfTraceId,
      };
      const payload = {
        type: 'yeaft_load_history',
        agentId: targetAgentId,
        limit: Math.max(RECENT_HISTORY_TURNS, deletionRefresh?.needsReplay ? deletionRefresh.replayLimit : 0),
        sessionId,
        requestId: historyRequest.requestId,
        perfTraceId,
      };
      recordPerfTrace(this, {
        traceId: perfTraceId,
        phase: 'history.request_send',
        agentId: targetAgentId,
        sessionId,
        messageType: payload.type,
        bytes: JSON.stringify(payload).length,
        detail: { mode: 'manual-reload', limit: payload.limit },
      });
      if (!this.sendWsMessage(payload)) {
        failYeaftHistoryLoad(this, {
          agentId: targetAgentId,
          sessionId,
          requestId: historyRequest.requestId,
          error: 'history_load_send_failed',
        });
        return false;
      }
      return true;
    },

    loadMoreYeaftHistory(turns = getYeaftWindowLoadStepTurns(), {
      sessionId = null,
      agentId = null,
      background = false,
    } = {}) {
      if (this.currentView !== 'yeaft') return false;
      const targetSessionId = sessionId || resolveActiveYeaftSessionId(this);
      const targetAgentId = resolveAgentIdForSession(this, targetSessionId, agentId);
      if (!targetAgentId || !targetSessionId) return false;
      const sessionKey = yeaftHistoryIdentityKey(targetAgentId, targetSessionId);
      const previousState = this.yeaftSessionHistoryState?.[sessionKey] || {};
      if (this.yeaftTurnDeleteHistoryBySession?.[sessionKey]?.needsReplay) return false;
      if (previousState.loading || !previousState.hasMore) return false;
      const requestedTurns = Math.min(
        50,
        Math.max(1, Number.isFinite(turns) ? Math.floor(turns) : getYeaftWindowLoadStepTurns()),
      );

      const cacheRanges = this.yeaftHistoryCacheState?.[sessionKey]?.ranges || [];
      const cacheEpoch = Number(this.yeaftHistoryCacheState?.[sessionKey]?.rangeEpoch) || 0;
      const planned = planNextYeaftHistoryPage(previousState, cacheRanges, cacheEpoch);
      this.yeaftSessionHistoryState = {
        ...(this.yeaftSessionHistoryState || {}),
        [sessionKey]: planned.state,
      };
      if (!planned.request) {
        this.syncActiveYeaftHistoryLoad();
        return false;
      }
      const historyRequest = this.beginYeaftHistoryLoad({
        agentId: targetAgentId,
        sessionId: targetSessionId,
        mode: background ? 'prefetch' : 'older',
        preserveLoaded: true,
        latestSeq: this.yeaftSessionHistoryState[sessionKey]?.latestSeq ?? null,
      });
      if (!historyRequest) return false;
      const perfTraceId = createPerfTraceId();
      this.yeaftHistoryPerfTraceBySession = {
        ...(this.yeaftHistoryPerfTraceBySession || {}),
        [sessionKey]: perfTraceId,
      };
      const payload = {
        type: 'yeaft_load_more_history',
        agentId: targetAgentId,
        sessionId: targetSessionId,
        requestId: historyRequest.requestId,
        beforeSeq: planned.request.beforeSeq,
        pageKind: planned.request.kind,
        gapStopAtSeq: planned.request.stopAtSeq,
        cacheEpoch: planned.request.cacheEpoch,
        turns: requestedTurns,
        perfTraceId,
      };
      recordPerfTrace(this, {
        traceId: perfTraceId,
        phase: 'history_more.request_send',
        agentId: targetAgentId,
        sessionId: targetSessionId,
        messageType: payload.type,
        bytes: JSON.stringify(payload).length,
        detail: {
          beforeSeq: payload.beforeSeq,
          turns: payload.turns,
          pageKind: planned.request.kind,
          gapStopAtSeq: planned.request.stopAtSeq,
          background,
        },
      });
      if (!this.sendWsMessage(payload)) {
        failYeaftHistoryLoad(this, {
          agentId: targetAgentId,
          sessionId: targetSessionId,
          requestId: historyRequest.requestId,
          error: 'history_load_send_failed',
        });
        return false;
      }
      return true;
    },


    // =====================
    // Session persistence
    // =====================
    checkPendingRecovery() { sessionHelpers.checkPendingRecovery(this); },
    performRecovery() { sessionHelpers.performRecovery(this); },
    dismissRecovery() { sessionHelpers.dismissRecovery(this); },
    autoRestoreConversation(conversationId) { sessionHelpers.autoRestoreConversation(this, conversationId); },
    saveOpenSessions() { sessionHelpers.saveOpenSessions(this); },
    getLastSession() { return sessionHelpers.getLastSession(this); },
    clearLastSession() { sessionHelpers.clearLastSession(this); },
    listHistorySessions(workDir) { sessionHelpers.listHistorySessions(this, workDir); },
    listFolders() { return sessionHelpers.listFolders(this); },
    listFoldersForAgent(agentId, provider) { return sessionHelpers.listFoldersForAgent(this, agentId, provider); },
    listModelsForAgent(agentId, provider) { return sessionHelpers.listModelsForAgent(this, agentId, provider); },
    listHistorySessionsForAgent(agentId, workDir, provider) { sessionHelpers.listHistorySessionsForAgent(this, agentId, workDir, provider); },
    async loadGlobalSessions(limit = 20) { return sessionHelpers.loadGlobalSessions(this, limit); },
    async deleteGlobalSession(sessionId) { return sessionHelpers.deleteGlobalSession(this, sessionId); },
    findAgentForSession(session) { return sessionHelpers.findAgentForSession(this, session); },
    isSessionResumable(session) { return sessionHelpers.isSessionResumable(this, session); },

    // =====================
    // Watchdog
    // =====================
    _isRecentlyClosed(conversationId) { return watchdogHelpers.isRecentlyClosed(this, conversationId); },
    _startProcessingWatchdog(conversationId) { watchdogHelpers.startProcessingWatchdog(this, conversationId); },
    _resetProcessingWatchdog(conversationId) { watchdogHelpers.resetProcessingWatchdog(this, conversationId); },
    _stopProcessingWatchdog(conversationId) { watchdogHelpers.stopProcessingWatchdog(this, conversationId); },

    startRefreshTimeout(convId) {
      const target = convId || this.currentConversation;
      if (!target) return;
      if (!this._refreshTimeouts) this._refreshTimeouts = {};
      if (this._refreshTimeouts[target]) clearTimeout(this._refreshTimeouts[target]);
      this._refreshTimeouts[target] = setTimeout(() => {
        this.setRefreshingSession(target, false);
        delete this._refreshTimeouts[target];
      }, 10000);
    },

    // =====================
    // UI helpers
    // =====================
    toggleTheme() {
      this.theme = this.theme === 'dark' ? 'light' : 'dark';
      // User made an explicit choice — stop following the system from now on.
      this.themeFollowSystem = false;
      localStorage.setItem('theme', this.theme);
      applyDocumentTheme(this.theme);
    },

    setWaitingAnimation(choice) {
      this.waitingAnimation = normalizeWaitingAnimation(choice);
      writeWaitingAnimationPreference(this.waitingAnimation);
    },

    initTheme() {
      applyDocumentTheme(this.theme);
      // If the user has never explicitly picked a theme, follow the OS.
      if (this.themeFollowSystem && typeof window !== 'undefined' && window.matchMedia) {
        const mql = window.matchMedia('(prefers-color-scheme: dark)');
        const apply = (e) => {
          if (!this.themeFollowSystem) return;
          this.theme = e.matches ? 'dark' : 'light';
          applyDocumentTheme(this.theme);
        };
        if (mql.addEventListener) mql.addEventListener('change', apply);
        else if (mql.addListener) mql.addListener(apply);
      }
    },

    // models.dev registry loader. Returns the cached snapshot when fresh
    // (<1h) unless forceRefresh is true. Coalesces concurrent requests so
    // multiple LlmTab mounts don't fan out to N WebSocket requests.
    loadModelsDevRegistry({ forceRefresh = false } = {}) {
      const fresh = this.modelsDevRegistry.loaded
        && !this.modelsDevRegistry.error
        && (Date.now() - this.modelsDevRegistry.fetchedAt) < 60 * 60 * 1000;
      if (!forceRefresh && fresh) {
        return Promise.resolve(this.modelsDevRegistry);
      }
      const agentId = this.currentAgent;
      if (!agentId) {
        return Promise.resolve(this.modelsDevRegistry);
      }
      // Piggyback only when the in-flight request is at least as strong.
      // A pending non-force batch can't satisfy a forceRefresh caller —
      // otherwise the refresh button is a no-op during the 20s window.
      if (this._modelsDevPending && (!forceRefresh || this._modelsDevPending.force)) {
        return new Promise(resolve => this._modelsDevPending.resolvers.push(resolve));
      }
      // Pre-empt a weaker in-flight batch (resolve its waiters with the
      // current snapshot so they don't hang) before launching a stronger
      // one.
      if (this._modelsDevPending) {
        const old = this._modelsDevPending;
        this._modelsDevPending = null;
        if (old.timer) clearTimeout(old.timer);
        for (const r of old.resolvers) r(this.modelsDevRegistry);
      }
      return new Promise(resolve => {
        const batch = { resolvers: [resolve], force: forceRefresh, timer: null };
        this._modelsDevPending = batch;
        try {
          this.sendWsMessage({
            type: 'get_models_dev_registry',
            agentId,
            forceRefresh,
          });
        } catch (e) {
          if (this._modelsDevPending === batch) this._modelsDevPending = null;
          resolve(this.modelsDevRegistry);
          return;
        }
        // Safety timeout: clear pending after 20s so a dropped reply
        // doesn't permanently wedge the picker. Guarded so a later batch
        // (or a delivered reply that already cleared _modelsDevPending)
        // is not double-resolved.
        batch.timer = setTimeout(() => {
          if (this._modelsDevPending === batch) {
            this._modelsDevPending = null;
            for (const r of batch.resolvers) r(this.modelsDevRegistry);
          }
        }, 20000);
      });
    },

    changeLocale(locale) {
      this.locale = locale;
      setLocale(locale);
      // task-708: live-locale propagation. Push the new language to the
      // agent so the per-VP Engine pool (and 1:1-chat session.engine)
      // re-renders the system prompt in the chosen language on the very
      // next turn — no session reload required. Skipped when no Yeaft
      // agent is bound (Chat-only or pre-connect state).
      if (this.currentAgent) {
        try {
          this.sendWsMessage({
            type: 'update_llm_config',
            agentId: this.currentAgent,
            config: { language: locale },
          });
        } catch { /* best-effort; locale already applied to UI */ }
      }
    },

    // =====================
    // Custom expert roles CRUD
    // =====================
    async fetchCustomExpertRoles() {
      const authStore = useAuthStore();
      try {
        const headers = {};
        if (authStore.token) headers['Authorization'] = `Bearer ${authStore.token}`;
        const response = await fetch('/api/expert-roles/custom', { headers });
        if (response.ok) {
          const data = await response.json();
          this.customExpertRoles = data.roles || [];
        }
      } catch (err) {
        console.error('Failed to fetch custom expert roles:', err);
      }
    },

    async createCustomExpertRole(role) {
      const authStore = useAuthStore();
      try {
        const headers = { 'Content-Type': 'application/json' };
        if (authStore.token) headers['Authorization'] = `Bearer ${authStore.token}`;
        const response = await fetch('/api/expert-roles/custom', {
          method: 'POST',
          headers,
          body: JSON.stringify(role)
        });
        if (response.ok) {
          const data = await response.json();
          this.customExpertRoles.push(data.role);
          return data.role;
        } else {
          const err = await response.json().catch(() => ({}));
          throw new Error(err.error || 'Failed to create custom expert role');
        }
      } catch (err) {
        console.error('Failed to create custom expert role:', err);
        throw err;
      }
    },

    async updateCustomExpertRole(roleId, role) {
      const authStore = useAuthStore();
      try {
        const headers = { 'Content-Type': 'application/json' };
        if (authStore.token) headers['Authorization'] = `Bearer ${authStore.token}`;
        const response = await fetch(`/api/expert-roles/custom/${roleId}`, {
          method: 'PUT',
          headers,
          body: JSON.stringify(role)
        });
        if (response.ok) {
          const data = await response.json();
          const idx = this.customExpertRoles.findIndex(r => r.id === roleId);
          if (idx !== -1) {
            this.customExpertRoles[idx] = data.role;
          }
          return data.role;
        } else {
          const err = await response.json().catch(() => ({}));
          throw new Error(err.error || 'Failed to update custom expert role');
        }
      } catch (err) {
        console.error('Failed to update custom expert role:', err);
        throw err;
      }
    },

    async deleteCustomExpertRole(roleId) {
      const authStore = useAuthStore();
      try {
        const headers = {};
        if (authStore.token) headers['Authorization'] = `Bearer ${authStore.token}`;
        const response = await fetch(`/api/expert-roles/custom/${roleId}`, {
          method: 'DELETE',
          headers
        });
        if (response.ok) {
          this.customExpertRoles = this.customExpertRoles.filter(r => r.id !== roleId);
          return true;
        } else {
          const err = await response.json().catch(() => ({}));
          throw new Error(err.error || 'Failed to delete custom expert role');
        }
      } catch (err) {
        console.error('Failed to delete custom expert role:', err);
        throw err;
      }
    },

    rememberWorkbenchPanelState(route = this.activeSessionRoute, panelWidth) {
      const routeKey = typeof route === 'string' ? route : workbenchRouteKey(route);
      if (!routeKey) return false;
      const previous = this.workbenchPanelStateByRoute[routeKey] || {};
      const width = Number.isFinite(panelWidth) && panelWidth > 0
        ? Math.round(panelWidth)
        : previous.width;
      this.workbenchPanelStateByRoute = {
        ...this.workbenchPanelStateByRoute,
        [routeKey]: {
          expanded: !!this.workbenchExpanded,
          maximized: !!this.workbenchExpanded && !!this.workbenchMaximized,
          ...(Number.isFinite(width) && width > 0 ? { width } : {}),
        },
      };
      return true;
    },

    workbenchPanelWidthForRoute(route = this.activeSessionRoute) {
      const routeKey = typeof route === 'string' ? route : workbenchRouteKey(route);
      const width = routeKey ? this.workbenchPanelStateByRoute[routeKey]?.width : null;
      return Number.isFinite(width) && width > 0 ? width : null;
    },

    restoreWorkbenchPanelState(route = this.activeSessionRoute) {
      const routeKey = workbenchRouteKey(route);
      const saved = routeKey ? this.workbenchPanelStateByRoute[routeKey] : null;
      this.workbenchExpanded = !!saved?.expanded;
      this.workbenchMaximized = !!saved?.expanded && !!saved?.maximized;
      return !!saved;
    },

    openWorkbench() {
      this.workbenchExpanded = true;
      this.activeRightPanel = null;
      this.closeYeaftDebugPanel();
      this.rememberWorkbenchPanelState();
    },

    toggleWorkbench() {
      if (this.workbenchExpanded) {
        this.workbenchExpanded = false;
        this.workbenchMaximized = false;
        this.rememberWorkbenchPanelState();
        return;
      }
      this.openWorkbench();
    },

    toggleSidebar() {
      this.sidebarCollapsed = !this.sidebarCollapsed;
    },

    initSessionSidebarWidth() {
      applySessionSidebarWidth(this.sessionSidebarWidth);
    },

    setSessionSidebarWidth(width) {
      const next = clampSessionSidebarWidth(width);
      if (next === this.sessionSidebarWidth) return;
      this.sessionSidebarWidth = next;
      applySessionSidebarWidth(next);
      writeSessionSidebarWidth(next);
    },

    toggleSessionSidebar() {
      this.sessionSidebarOpen = !this.sessionSidebarOpen;
    },

    closeSessionSidebar() {
      this.sessionSidebarOpen = false;
    },

    toggleWorkbenchMaximized() {
      this.workbenchMaximized = !this.workbenchMaximized;
      this.rememberWorkbenchPanelState();
    },

    renameChatSession(convId, title, agentId = null) {
      const trimmed = title && title.trim() ? title.trim() : '';
      if (trimmed) this.customConversationTitles[convId] = trimmed;
      else delete this.customConversationTitles[convId];
      this.sendWsMessage({
        type: 'update_conversation_settings',
        conversationId: convId,
        ...(agentId ? { agentId } : {}),
        title: trimmed,
      });
    },

    resolveMessageFileReferences(references) {
      const route = this.activeSessionRoute;
      const agentId = route?.agentId || this.currentAgent || null;
      const conversationId = route?.runtimeProvider === 'yeaft'
        ? resolveYeaftConversationIdForSession(this, route.sessionId, agentId)
        : this.currentConversation;
      // Automatic message previews use the same negotiated Session route as
      // the Workbench. Older Agents may resolve files but cannot accept routes;
      // never downgrade these background requests to an unscoped conversation.
      const routeKey = workbenchRouteKey(route);
      const supported = routeKey && agentId && conversationId
        && this.workbenchRouteProtocolSupported === true
        && agentHasCapability(this, agentId, 'file_reference_resolution')
        && agentHasCapability(this, agentId, 'file_editor')
        && agentHasCapability(this, agentId, 'workbench_session_routes');
      const paths = [...new Set((Array.isArray(references) ? references : [])
        .filter(path => typeof path === 'string' && path.trim())
        .map(path => path.trim()))].slice(0, 32);
      if (!supported || paths.length === 0) return null;
      const workDir = this.effectiveWorkDir || '';
      const workbenchRoute = route ? {
        runtimeProvider: route.runtimeProvider,
        agentId: route.agentId,
        sessionId: route.sessionId,
      } : null;
      const requestId = `file_refs_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      const sent = this.sendWsMessage({
        type: 'resolve_file_references',
        requestId,
        references: paths,
        agentId,
        conversationId,
        workDir,
        workbenchRoute,
      });
      return sent ? requestId : null;
    },

    requestMessageImagePreview(filePath) {
      const route = this.activeSessionRoute;
      const agentId = route?.agentId || this.currentAgent || null;
      const conversationId = route?.runtimeProvider === 'yeaft'
        ? resolveYeaftConversationIdForSession(this, route.sessionId, agentId)
        : this.currentConversation;
      const routeKey = workbenchRouteKey(route);
      const supported = routeKey && agentId && conversationId
        && this.workbenchRouteProtocolSupported === true
        && (agentId === this.currentAgent
          ? this.hasCapability('file_editor') && this.hasCapability('workbench_session_routes')
            && this.hasCapability('response_image_preview')
          : agentHasCapability(this, agentId, 'file_editor')
            && agentHasCapability(this, agentId, 'workbench_session_routes')
            && agentHasCapability(this, agentId, 'response_image_preview'));
      const path = typeof filePath === 'string' ? filePath.trim() : '';
      if (!supported || !path) return null;
      const requestId = `message_image_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      const sent = this.sendWsMessage({
        type: 'read_file',
        requestId,
        filePath: path,
        responseImagePreview: true,
        agentId,
        conversationId,
        workDir: this.effectiveWorkDir || '',
        workbenchRoute: {
          runtimeProvider: route.runtimeProvider,
          agentId: route.agentId,
          sessionId: route.sessionId,
        },
      });
      return sent ? requestId : null;
    },

    openFileInExplorer(filePath, { hideTree = false, line = null } = {}) {
      const activeRoute = this.activeSessionRoute;
      const route = activeRoute ? {
        runtimeProvider: activeRoute.runtimeProvider,
        agentId: activeRoute.agentId,
        sessionId: activeRoute.sessionId,
      } : null;
      const routeKey = workbenchRouteKey(route);
      const workDir = this.effectiveWorkDir || '';
      const workspaceGeneration = workbenchWorkspaceGeneration(routeKey, workDir);
      const agentId = route?.agentId || this.currentAgent || null;
      const conversationId = route?.runtimeProvider === 'yeaft'
        ? resolveYeaftConversationIdForSession(this, route.sessionId, agentId)
        : this.currentConversation;
      const canOpenFiles = this.workbenchRouteProtocolSupported === true
        && agentHasCapability(this, agentId, 'file_editor')
        && agentHasCapability(this, agentId, 'workbench_session_routes');
      if (!agentId || !conversationId || !canOpenFiles) return false;
      const path = typeof filePath === 'string' ? filePath.trim() : '';
      if (!path) return false;
      const wasExpanded = this.workbenchExpanded;
      this.openWorkbench();
      this.workbenchMaximized = false;
      this.rememberWorkbenchPanelState();
      const dispatchOpen = () => {
        const currentRouteKey = workbenchRouteKey(this.activeSessionRoute);
        const currentWorkDir = this.effectiveWorkDir || '';
        if (currentRouteKey !== routeKey
          || currentWorkDir !== workDir
          || workbenchWorkspaceGeneration(currentRouteKey, currentWorkDir) !== workspaceGeneration) return;
        window.dispatchEvent(new CustomEvent('open-file-in-explorer', {
          detail: {
            filePath: path,
            agentId,
            conversationId,
            workDir,
            workbenchRoute: route,
            workbenchRouteKey: routeKey,
            workspaceGeneration,
            hideTree: !!hideTree,
            line: Number.isFinite(line) && line > 0 ? line : null,
          }
        }));
      };
      if (wasExpanded) dispatchOpen();
      else Vue.nextTick(dispatchOpen);
      return true;
    },

    logout() {
      const authStore = useAuthStore();
      authStore.logout();
      this.authenticated = false;
      wsHelpers.resetConnectionNotice(this);
      this.sessionKey = null;
      this.agents = [];
      agentRenameHelpers.interruptAgentRenames(this);
      this.clearPluginState();
      this.clearPendingAutoRoutes('logout');
      interruptSessionSends(this, { clearPayloads: true });
      this.yeaftLastAutoRouteResult = null;
      this.currentAgent = null;
      this.currentAgentInfo = null;
      this.yeaftStatusByAgent = {};
      this.yeaftUnreadSessionKeys = {};
      this.yeaftSessionReplyPreviewByKey = {};
      this.yeaftVpStatusSnapshotByAgent = {};
      this.yeaftVpStatusSnapshotBySession = {};
      this.cosmosDismissedSignalsByKey = {};
      clearLocalCosmosPreferences(undefined, { includeUiMode: true });
      this.uiMode = 'cosmos';
      this.yeaftConversationCovered = false;
      this._yeaftRetiredCatalogEpochsByAgent = {};
      this.conversations = [];
      this.activeConversations = [];
      this.messagesMap = {};
      this.transcriptReadingPositions = new Map();
      clearSessionTurns(this);
      this.conversationTitles = {};
      this.customConversationTitles = {};
      this.processingConversations = {};
      this.executionStatusMap = {};
      this.workbenchExpanded = false;
      this.workbenchMaximized = false;
      this.workbenchPanelStateByRoute = {};
      this.workbenchCapabilitiesByContext.clear();
      this.subagents = {};
      this.activeSubagentId = null;
      this.activeRightPanel = null;
      this.pinnedSessions = [];
      this.clearWorkCenterBrowserState();
      if (this.ws) {
        this.ws.close();
      }
    }
  }
});
