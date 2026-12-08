/**
 * Message handler — thin switch dispatcher.
 * Delegates to sub-handlers for complex message types.
 */

import { LEGACY_PRODUCT_SURFACES_ENABLED } from '../../utils/legacy-product-surfaces.js';
import { acceptSessionDiscoveryResponse } from './session-discovery.js';
import { acceptPersonResponse } from './digital-person.js';
import { acceptPluginConfigReply, acceptPluginSkillDetailReply } from './plugin-config.js';
import { applyScheduledTaskReceipts, bindScheduledTaskNotificationOwner, reconcileScheduledTaskNotifications } from './scheduled-tasks.js';
import { useAuthStore } from '../auth.js';
import { useCreationsStore } from '../creations.js';
import { useCosmicWebStore } from '../cosmicWeb.js';
import { decodeKey } from '../../utils/encryption.js';
import { t } from '../../utils/i18n.js';
import { stopProcessingWatchdog, startLegacyWatchdog } from './watchdog.js';
import { clearSessionLoading, handleCliConversationStartRejection } from './session.js';
import { syncConnectionNotice } from './websocket.js';
import { settleSessionSend } from './yeaft-send-delivery.js';
import { applyDebugRawRequestDelta } from '../../components/yeaft-debug-helpers.js';
import { readLastViewedYeaftSession } from './yeaft-session-identity.js';
import { legacySidebarCatalogReady, sidebarCatalogAuthIsCurrent } from './sidebar-session-catalog.js';
import { handleAgentList, handleAgentSelected } from './handlers/agentHandler.js';
import {
  handleConversationCreated,
  handleConversationResumed,
  handleConversationDeleted,
  handleTurnCompleted,
  handleConversationClosed,
  handleConversationRefresh,
  handleExecutionCancelled,
  handleSyncMessagesResult,
  handleYeaftHistoryChunk,
  handleYeaftHistoryWindow,
} from './handlers/conversationHandler.js';


function defaultAgentLlmConfig(msg = {}) {
  return {
    providers: msg.providers || [],
    primaryModel: msg.primaryModel || null,
    fastModel: msg.fastModel || null,
    decisionModel: msg.decisionModel || null,
    language: msg.language || 'en'
  };
}

const DEBUG_HISTORY_DEFAULT_LIMIT = 1;
const DEBUG_HISTORY_SEARCH_LIMIT = 5;
const LEGACY_YEAFT_SESSION_INVENTORY_QUIET_MS = 500;
const DEBUG_HISTORY_CHUNK_MAX_BYTES = 512 * 1024;
const DEBUG_HISTORY_REASSEMBLY_TTL_MS = 30_000;
const debugHistoryChunksByStore = new WeakMap();

export function clearDebugHistoryChunks(store) {
  debugHistoryChunksByStore.delete(store);
}

function acceptDebugHistoryChunk(store, msg) {
  let debugHistoryChunks = debugHistoryChunksByStore.get(store);
  if (!debugHistoryChunks) {
    debugHistoryChunks = new Map();
    debugHistoryChunksByStore.set(store, debugHistoryChunks);
  }
  const agentId = typeof msg?.agentId === 'string' ? msg.agentId : '';
  const requestId = typeof msg?.requestId === 'string' ? msg.requestId : '';
  const chunkIndex = Number(msg?.chunkIndex);
  const chunkCount = Number(msg?.chunkCount);
  const data = typeof msg?.data === 'string' ? msg.data : null;
  const panelAgentId = store.yeaftDebugPanel?.agentId || null;
  const pending = store._yeaftDebugHistoryPending?.payload;
  const expected = pending?.requestId || store._yeaftDebugHistoryLatestDetailRequestId || store._yeaftDebugHistoryLatestListRequestId;
  if (!agentId || !requestId || (panelAgentId && agentId !== panelAgentId) || (pending && agentId !== pending.agentId) || requestId !== expected
      || !Number.isSafeInteger(chunkIndex) || !Number.isSafeInteger(chunkCount)
      || chunkCount <= 1 || chunkIndex < 0 || chunkIndex >= chunkCount
      || data == null || new TextEncoder().encode(data).byteLength > DEBUG_HISTORY_CHUNK_MAX_BYTES) return null;

  const now = Date.now();
  for (const [key, state] of debugHistoryChunks) {
    if (state.expiresAt <= now) debugHistoryChunks.delete(key);
  }
  const key = `${agentId}\u0000${requestId}`;
  let state = debugHistoryChunks.get(key);
  if (!state) {
    if (chunkIndex !== 0) return null;
    state = { nextIndex: 0, chunkCount, parts: [], bytes: 0, expiresAt: now + DEBUG_HISTORY_REASSEMBLY_TTL_MS };
    debugHistoryChunks.set(key, state);
  }
  const bytes = new TextEncoder().encode(data).byteLength;
  if (state.chunkCount !== chunkCount || chunkIndex !== state.nextIndex) {
    debugHistoryChunks.delete(key);
    return null;
  }
  state.parts.push(data);
  state.bytes += bytes;
  state.nextIndex += 1;
  state.expiresAt = now + DEBUG_HISTORY_REASSEMBLY_TTL_MS;
  store.refreshYeaftDebugHistoryTimeout?.(requestId);
  if (state.nextIndex !== state.chunkCount) return null;
  debugHistoryChunks.delete(key);
  try {
    const payload = JSON.parse(state.parts.join(''));
    return payload?.type === 'yeaft_debug_history' && payload.requestId === requestId ? { ...payload, agentId } : null;
  } catch {
    return null;
  }
}

export function handleYeaftSessionSendError(store, msg) {
  settleSessionSend(store, msg, 'rejected');
  // Session errors must never fall back to the currently visible CLI/Agent.
  const conversationId = msg.agentId && msg.sessionId
    ? store.yeaftConversationIdsByAgent?.[msg.agentId]
    : null;
  if (!conversationId) {
    if (msg.agentId && msg.sessionId && msg.clientMessageId) {
      const cancelled = store.recordYeaftSessionPreview?.(msg.sessionId, msg.agentId, {
        cancelTurn: true,
        rootId: msg.clientMessageId,
        reason: 'errored',
      });
      if (cancelled) {
        store.clearYeaftSessionProcessingIfIdle?.(msg.sessionId, { agentId: msg.agentId });
      }
    }
    return;
  }
  const rows = store.messagesMap[conversationId] || [];
  const optimisticIndex = rows.findIndex(row => row.type === 'user'
    && row.sessionId === msg.sessionId
    && row.clientMessageId === msg.clientMessageId
    && (row.messageId || row.id) === msg.clientMessageId);
  // Ignore unmatched, already persisted or duplicate rejections. They cannot
  // authorize a lifecycle change for a newer send after navigation/reconnect.
  if (!msg.clientMessageId || optimisticIndex < 0) return;
  const optimistic = rows[optimisticIndex];
  if (optimistic.status === 'error') return;
  const content = msg.code === 'session_collaboration_denied' ? t('yeaft.collaboration.denied') : msg.message;
  optimistic.status = 'error';
  optimistic.error = content;
  store.recordYeaftSessionPreview?.(msg.sessionId, msg.agentId, {
    cancelTurn: true,
    rootId: msg.clientMessageId,
    reason: 'errored',
  });
  store.addMessageToConversation(conversationId, {
    type: 'error',
    content,
    agentId: msg.agentId,
    sessionId: msg.sessionId,
    turnId: msg.clientMessageId,
  });

  // The runtime and pending-root ledger, not the transcript's optimistic IDs,
  // decide if other work is still in flight.
  store.clearYeaftSessionProcessingIfIdle(msg.sessionId, { agentId: msg.agentId });
}

function sessionsStore() {
  return window.Pinia?.useSessionsStore?.()
    || (window.__useSessionsStore && window.__useSessionsStore());
}

export function bufferYeaftSessionInventorySlice(store, msg, { live = false, suppressAutoSelect = false } = {}) {
  const agentId = msg.agentId || null;
  const slices = Array.isArray(store.yeaftSessionHydrateSlices) ? store.yeaftSessionHydrateSlices : [];
  // The initial Server replay may still be in transit after a live, full
  // Agent snapshot has arrived. It cannot replace that newer inventory.
  if (!live && slices.some(slice => slice.agentId === agentId && slice.live)) return;
  if (live) store.yeaftSessionHydrateCrudDeltas?.agents?.delete(agentId);
  store.yeaftSessionHydrateSlices = [...slices.filter(slice => slice.agentId !== agentId), {
    agentId,
    sessions: Array.isArray(msg.sessions) ? msg.sessions : [],
    live,
    suppressAutoSelect,
  }];
}

/** Preserve exact, live CRUD receipts across an older in-flight inventory. */
export function bufferYeaftSessionCrudDelta(store, event, agentId) {
  const requestId = store.yeaftSessionHydrateRequestId;
  if (!requestId || !agentId || !event?.ok) return;
  const session = event.session || event.group;
  const inserted = ['create', 'restore', 'copy', 'merge'].includes(event.op);
  const removed = event.op === 'delete' || event.op === 'archive';
  if (!inserted && !removed && event.op !== 'update_config') return;
  const sessionId = inserted ? session?.id : (event.sessionId || event.groupId);
  if (!sessionId) return;
  if (store.yeaftSessionHydrateCrudDeltas?.requestId !== requestId) {
    store.yeaftSessionHydrateCrudDeltas = { requestId, agents: new Map() };
  }
  const agents = store.yeaftSessionHydrateCrudDeltas.agents;
  if (!agents.has(agentId)) agents.set(agentId, new Map());
  const rows = agents.get(agentId);
  const previous = rows.get(sessionId);
  if (removed) rows.set(sessionId, null);
  else if (inserted) rows.set(sessionId, { insert: true, patch: session });
  else if (previous !== null) rows.set(sessionId, {
    insert: previous?.insert || false,
    patch: { ...previous?.patch, ...session, id: sessionId, config: event.config || {} },
  });
}

function applyYeaftSessionInventoryDeltas(slices, deltas) {
  if (!deltas?.size) return slices;
  const result = new Map(slices.map(slice => [slice.agentId, slice]));
  for (const [agentId, updates] of deltas) {
    const slice = result.get(agentId);
    const rows = new Map((slice?.sessions || []).filter(row => row?.id).map(row => [row.id, row]));
    for (const [sessionId, delta] of updates) {
      if (!delta) rows.delete(sessionId);
      else if (delta.insert || rows.has(sessionId)) {
        rows.set(sessionId, { ...rows.get(sessionId), ...delta.patch });
      }
    }
    if (rows.size || slice) result.set(agentId, { ...slice, agentId, sessions: [...rows.values()] });
  }
  return [...result.values()];
}

export function hasBufferedLiveYeaftSession(store, agentId, sessionId) {
  if (!store?.yeaftSessionHydrateRequestId || !agentId || !sessionId) return false;
  const deltas = store.yeaftSessionHydrateCrudDeltas?.requestId === store.yeaftSessionHydrateRequestId
    ? store.yeaftSessionHydrateCrudDeltas?.agents : null;
  const merged = applyYeaftSessionInventoryDeltas(
    Array.isArray(store.yeaftSessionHydrateSlices) ? store.yeaftSessionHydrateSlices : [],
    deltas,
  );
  const slice = merged.find(s => s && s.agentId === agentId && s.live === true);
  return Boolean(slice && Array.isArray(slice.sessions) && slice.sessions.some(row => row?.id === sessionId));
}

// New Servers send an explicit completion frame. Older Servers do not, so the
// quiet timer below synthesizes that boundary. Both paths commit the same
// buffered snapshot and never expose per-Agent slices to the live store.
function commitBufferedYeaftSessionInventory(store) {
  const sessions = sessionsStore();
  const preferred = sessions?.preferredInventoryIdentity?.()
    || { ...readLastViewedYeaftSession(), fromSavedFallback: true };
  if (typeof sessions?.beginInventoryCommit === 'function') {
    sessions.beginInventoryCommit(preferred.sessionId, preferred.agentId, {
      fromSavedFallback: Boolean(preferred.fromSavedFallback),
    });
  } else if (typeof sessions?.resetInventory === 'function') {
    sessions.resetInventory();
  }
  const deltas = store.yeaftSessionHydrateCrudDeltas?.requestId === store.yeaftSessionHydrateRequestId
    ? store.yeaftSessionHydrateCrudDeltas?.agents : null;
  const mergedSlices = applyYeaftSessionInventoryDeltas(
    Array.isArray(store.yeaftSessionHydrateSlices) ? store.yeaftSessionHydrateSlices : [], deltas,
  );
  const slices = mergedSlices.some(slice => slice.agentId)
    ? mergedSlices.filter(slice => slice.agentId) : mergedSlices;
  const orderedSlices = preferred.agentId
    ? [
        ...slices.filter(slice => slice.agentId === preferred.agentId),
        ...slices.filter(slice => slice.agentId !== preferred.agentId),
      ]
    : slices;
  if (orderedSlices.length === 0) sessions?.applySnapshot?.([], null, { authoritative: false });
  orderedSlices.forEach((slice, index) => {
    sessions?.applySnapshot?.(slice.sessions || [], slice.agentId || null, {
      deferActivation: index < orderedSlices.length - 1,
      authoritative: slice.live === true,
    });
    reconcileScheduledTaskNotifications(store, slice.sessions, slice.agentId);
  });
  store.yeaftSessionHydrateSlices = [];
  store.yeaftSessionHydrateCrudDeltas = null;
}

function scheduleLegacyYeaftSessionInventoryComplete(store) {
  const requestId = store.yeaftSessionHydrateRequestId || null;
  if (store.yeaftSessionInventoryCompleteSupported !== false || !requestId) return;
  clearTimeout(store._legacyYeaftSessionHydrateTimer);
  store._legacyYeaftSessionHydrateTimer = setTimeout(() => {
    if (store.yeaftSessionHydrateRequestId !== requestId) return;
    store._legacyYeaftSessionHydrateTimer = null;
    commitBufferedYeaftSessionInventory(store);
    store._hasHandledYeaftSessionHydrate = true;
    settleOmittedSessionCatalogCapability(store);
    store.yeaftSessionHydrateRequestId = null;
    store.yeaftSessionHydrateError = null;
    // A quiet window is only a heuristic boundary. Keep this socket available
    // for normal traffic, but never reuse its identity-less inventory namespace:
    // late slices from this completed request cannot be distinguished from the next.
    store._yeaftSessionInventorySocketQuarantined = true;
  }, LEGACY_YEAFT_SESSION_INVENTORY_QUIET_MS);
}

// Pre-capability Servers with catalog support always send the snapshot between
// agent_list and inventory completion. Omission alone is not a downgrade: wait
// for that existing boundary, so they cannot flash legacy rows on first paint.
function settleOmittedSessionCatalogCapability(store) {
  if (store.sessionCatalogProtocolSupported == null && legacySidebarCatalogReady(store)) {
    store.sessionCatalogProtocolSupported = false;
  }
}

function cloneDebugValue(value) {
  if (value == null) return value;
  try { return JSON.parse(JSON.stringify(value)); }
  catch { return value; }
}

function applyDebugRequestDelta(previous, delta = {}) {
  const base = previous || { systemPrompt: '', messages: [], rawRequest: null };
  const next = {
    systemPrompt: base.systemPrompt || '',
    messages: Array.isArray(base.messages) ? [...base.messages] : [],
    rawRequest: base.rawRequest ?? null,
  };
  if (delta?.base) {
    const nextBase = {
      systemPrompt: delta.systemPrompt || '',
      messages: Array.isArray(delta.messages) ? delta.messages : [],
      rawRequest: null,
    };
    if (Object.prototype.hasOwnProperty.call(delta, 'rawRequestDelta')) {
      nextBase.rawRequest = applyDebugRawRequestDelta(null, delta.rawRequestDelta);
    }
    return nextBase;
  }
  if (typeof delta?.systemPrompt === 'string') next.systemPrompt = delta.systemPrompt;
  if (Array.isArray(delta?.messages)) {
    next.messages = delta.messages;
  } else if (Array.isArray(delta?.messagesAppend)) {
    const from = Number.isFinite(Number(delta.messagesFrom)) ? Number(delta.messagesFrom) : next.messages.length;
    next.messages = next.messages.slice(0, from).concat(delta.messagesAppend);
  }
  if (Object.prototype.hasOwnProperty.call(delta || {}, 'rawRequestDelta')) next.rawRequest = applyDebugRawRequestDelta(next.rawRequest, delta.rawRequestDelta);
  return next;
}

function hydrateDebugLoopRequests(loops = []) {
  const snapshotsByTurn = new Map();
  return loops.map((loop) => {
    if (!loop || !loop.requestDelta) return loop;
    const turnId = loop.turnId || '__unknown__';
    const previous = snapshotsByTurn.get(turnId) || loop.requestBase || null;
    const rawRequestBase = previous?.rawRequest ?? null;
    const snapshot = applyDebugRequestDelta(previous, loop.requestDelta);
    snapshotsByTurn.set(turnId, snapshot);
    return {
      ...loop,
      systemPrompt: typeof loop.systemPrompt === 'string' && loop.systemPrompt ? loop.systemPrompt : snapshot.systemPrompt,
      messages: Array.isArray(loop.messages) && loop.messages.length > 0 ? loop.messages : snapshot.messages,
      rawRequest: loop.rawRequest === undefined ? snapshot.rawRequest : loop.rawRequest,
      rawRequestBase,
    };
  });
}

function applyCatalogMessageActivity(store, auth, msg, { agentId, sessionId, lastMessageAt }, native) {
  if (!sidebarCatalogAuthIsCurrent(store, auth) || !agentId || !sessionId
      || !Number.isSafeInteger(lastMessageAt) || lastMessageAt <= 0
      || (Object.hasOwn(msg, '_wsAuthGeneration') && (msg._wsAuthGeneration !== auth.authGeneration
        || msg._wsAuthOwnerId !== (auth.userId || null)))) return;
  for (const catalog of [store.sessionCatalog, store.hiddenSessionCatalog]) {
    const row = catalog?.find(row => row.routeRef?.agentId === agentId && row.routeRef.sessionId === sessionId
      && (row.routeRef.runtimeProvider === 'yeaft') === native);
    if (row && lastMessageAt > (row.lastMessageAt || 0)) row.lastMessageAt = lastMessageAt;
  }
}

export function handleMessage(store, msg) {
  if (!LEGACY_PRODUCT_SURFACES_ENABLED && [
    'work_center_event', 'work_center_response', 'work_center_feature_settings',
    'work_center_feature_settings_updated', 'person_response',
  ].includes(msg?.type)) return;
  const authStore = useAuthStore();
  // The socket identity gate excludes replaced sockets. Also reject a still-open
  // old-owner socket during the logout/re-authentication transition.
  if (['work_center_response', 'work_center_event', 'person_response'].includes(msg?.type)
      && Object.hasOwn(msg, '_wsAuthGeneration')
      && (msg._wsAuthGeneration !== authStore.authGeneration
        || msg._wsAuthToken !== (authStore.getActiveToken?.() || authStore.token || null))) return;
  // A renewed HTTP token does not change the owner of an existing socket.
  // Socket replacement is fenced by websocket.js; generation and owner fence
  // logout/login without rejecting normal same-account JWT renewal.
  if (['scheduled_task_notifications_read', 'session_discovery_response'].includes(msg?.type)
      && Object.hasOwn(msg, '_wsAuthGeneration')
      && (msg._wsAuthGeneration !== authStore.authGeneration
        || msg._wsAuthOwnerId !== (authStore.userId || null))) return;
  if (msg?.type === 'yeaft_debug_history_chunk') {
    const assembled = acceptDebugHistoryChunk(store, msg);
    if (!assembled) return;
    msg = assembled;
  }

  switch (msg.type) {
    case 'session_discovery_response':
      acceptSessionDiscoveryResponse(store, msg);
      break;

    case 'person_response':
      acceptPersonResponse(store, msg);
      break;

    case 'work_center_response': {
      const pending = msg.requestId ? store.workCenterPending[msg.requestId] : null;
      if (!pending) break;
      clearTimeout(pending.timer);
      delete store.workCenterPending[msg.requestId];
      if (msg.ok) pending.resolve(msg.data);
      else {
        const error = new Error(msg.error || 'Work Center request failed');
        if (msg.errorCode === 'WORK_CENTER_INPUT_STALE') error.code = msg.errorCode;
        pending.reject(error);
      }
      break;
    }

    case 'work_center_event':
      store.applyWorkCenterEvent(msg.agentId, msg.event);
      break;

    case 'client_hello_ack':
      store.sessionDiscoverySupported = msg.sessionDiscoverySupported === true;
      store.creationDocVersionsSupported = msg.creationDocVersionsSupported === true;
      store.workbenchRouteProtocolSupported = msg.workbenchRouteProtocol === 1;
      store.workCenterWorkbenchProtocolSupported = LEGACY_PRODUCT_SURFACES_ENABLED && msg.workCenterWorkbenchProtocol === 1;
      store.browserRuntimeProtocolSupported = msg.browserRuntimeProtocol === 1;
      store.browserRuntimeSetupProtocolSupported = msg.browserRuntimeSetupProtocol === 1;
      store.browserRuntimeServerEnabled = msg.browserRuntimeEnabled === true;
      window.dispatchEvent(new CustomEvent('browser-runtime-message', { detail: msg }));
      break;

    case 'auth_result':
      store.idleAgentUpgradeSupported = msg.success === true && msg.idleAgentUpgradeProtocol === 1;
      store.yeaftSessionDeleteTurnSupported = msg.success === true && msg.yeaftSessionDeleteTurn === true;
      store.sessionCollaborationSupported = msg.success === true && msg.sessionCollaborationSupported === true;
      if (msg.success) {
        store.authenticated = true;
        syncConnectionNotice(store);

        if (msg.sessionKey) {
          store.sessionKey = decodeKey(msg.sessionKey);
          authStore.setSessionKey(msg.sessionKey);
        }

        // feat-ws-plaintext-negotiation: new server tells us it accepts
        // plaintext outbound from us. Stop encrypting on send. Receive
        // path stays unconditional so any in-flight ciphertext still
        // decrypts cleanly.
        if (msg.acceptPlaintext === true) {
          store.serverEncryptionRequired = false;
        }
        store.scheduledTaskProtocolSupported = msg.scheduledTaskProtocol === 1;
        bindScheduledTaskNotificationOwner(store, authStore.userId || (authStore.skipAuth ? 'local' : null));
        store.scheduledTaskReceiptProtocolSupported = msg.scheduledTaskReceiptProtocol === 1;
        applyScheduledTaskReceipts(store, msg.scheduledTaskReceipts, { reconnect: true });
        if (msg.sessionCatalogProtocol === 1) store.sessionCatalogProtocolSupported = true;
        else if (msg.sessionCatalogProtocol === 0 || msg.sessionCatalogProtocol === false) {
          store.sessionCatalogProtocolSupported = false;
        }
        store.yeaftSessionInventoryCompleteSupported = msg.yeaftSessionInventoryComplete === true;
        // auth_result advertises Server support; the route protocol is usable
        // only after Server confirms it processed our client_hello.
        store.workbenchRouteProtocolSupported = false;
        store.sessionDiscoverySupported = false;
        store.creationDocVersionsSupported = false;
        store.workCenterWorkbenchProtocolSupported = false;
        store.browserRuntimeProtocolSupported = false;
        store.browserRuntimeSetupProtocolSupported = false;
        store.browserRuntimeServerEnabled = msg.browserRuntimeEnabled === true;
        window.dispatchEvent(new CustomEvent('browser-runtime-message', { detail: msg }));
        store.yeaftSessionHydrateSlices = [];
        store.yeaftSessionHydrateCrudDeltas = null;
        store._hasHandledYeaftSessionHydrate = false;
        store.yeaftSessionHydrateError = null;

        if (msg.role) {
          authStore.role = msg.role;
        }

        if (typeof store.requestYeaftSessionInventory === 'function') {
          store.requestYeaftSessionInventory();
        } else {
          const knownConvIds = store.conversations.map(c => c.id).filter(Boolean);
          store.sendWsMessage({
            type: 'get_agents',
            conversationIds: knownConvIds.length > 0 ? knownConvIds : undefined,
          });
        }

        store.checkPendingRecovery();
      } else {
        store.addMessage({
          type: 'error',
          content: msg.error || t('login.error.loginFailed')
        });
        authStore.handleAuthFailure?.(undefined, msg._wsAuthToken, msg._wsAuthGeneration);
      }
      break;

    case 'scheduled_task_notifications_read':
      if (msg.ok !== false) applyScheduledTaskReceipts(store, msg.receipts);
      break;

    case 'agent_list':
      handleAgentList(store, msg);
      settleOmittedSessionCatalogCapability(store);
      // Work Center projects live scheduler changes through work_center_event.
      // Routine inventory frames also carry latency/status updates, so refreshing
      // here turns every broadcast into a visible loading → empty/content cycle.
      break;

    case 'yeaft_session_hydrate': {
      if (store.yeaftSessionInventoryCompleteSupported === true
          && (!msg.requestId || msg.requestId !== store.yeaftSessionHydrateRequestId)) break;
      if (store.yeaftSessionInventoryCompleteSupported !== true
          && !store.yeaftSessionHydrateRequestId) break;
      if (msg.requestId && store.yeaftSessionHydrateRequestId
          && msg.requestId !== store.yeaftSessionHydrateRequestId) break;
      bufferYeaftSessionInventorySlice(store, msg);
      if (store.yeaftSessionInventoryCompleteSupported !== true) {
        scheduleLegacyYeaftSessionInventoryComplete(store);
      }
      break;
    }

    case 'yeaft_session_hydrate_complete':
      if (store.yeaftSessionInventoryCompleteSupported === true
          && (!msg.requestId || msg.requestId !== store.yeaftSessionHydrateRequestId)) break;
      if (store.yeaftSessionHydrateRequestId && !msg.requestId) break;
      if (msg.requestId && store.yeaftSessionHydrateRequestId
          && msg.requestId !== store.yeaftSessionHydrateRequestId) break;
      clearTimeout(store._legacyYeaftSessionHydrateTimer);
      store._legacyYeaftSessionHydrateTimer = null;
      if (msg.ok !== false) commitBufferedYeaftSessionInventory(store);
      else store.yeaftSessionHydrateSlices = [];
      store.yeaftSessionHydrateCrudDeltas = null;
      store.yeaftSessionHydrateRequestId = null;
      store._hasHandledYeaftSessionHydrate = msg.ok !== false;
      store.yeaftSessionHydrateError = msg.ok === false
        ? (msg.error || 'session_inventory_failed')
        : null;
      settleOmittedSessionCatalogCapability(store);
      break;

    case 'session_catalog_snapshot':
      // The frame itself proves support, even when its inventory failed. Never
      // downgrade that failure into an apparently authoritative legacy empty.
      store.sessionCatalogProtocolSupported = true;
      if (msg.ok === false || !Array.isArray(msg.catalog)) {
        store.sessionCatalogLoaded = false;
        break;
      }
      store.applySessionCatalogSnapshot(
        msg.catalog,
        msg.projectsAuthoritative === true ? msg.projects : null,
        msg.hiddenCatalog,
        { authoritative: true },
      );
      break;

    case 'session_ui_metadata_updated':
      store.finishSessionCatalogMutation?.(msg);
      break;

    case 'session_catalog_reorder_result':
      store.finishSessionCatalogMutation?.(msg);
      break;

    case 'agent_selected':
      if (!handleAgentSelected(store, msg)) break;
      if (LEGACY_PRODUCT_SURFACES_ENABLED && store.workCenterOpen && store.workCenterAgentId) {
        store.listWorkItems(store.workCenterAgentId).catch(() => {});
      }
      break;

    case 'conversation_start_rejected':
      handleCliConversationStartRejection(store, msg);
      break;

    case 'conversation_created':
      handleConversationCreated(store, msg);
      break;

    case 'conversation_resumed':
      handleConversationResumed(store, msg);
      break;

    case 'conversation_selected':
      // Receipt only: every select_conversation sender commits the selection
      // locally before the reply. A late reply must not reopen an old Session.
      break;

    case 'conversation_settings_updated': {
      const settingsConv = store.conversations.find(c => c.id === msg.conversationId);
      if (settingsConv && msg.disallowedTools !== undefined) {
        settingsConv.disallowedTools = msg.disallowedTools;
      }
      // 同步 conversationMcpServers 中的 enabled 状态
      const convMcpList = store.conversationMcpServers[msg.conversationId];
      if (convMcpList && msg.disallowedTools) {
        const disallowedSet = new Set(msg.disallowedTools);
        const serverToolsMap = store.conversationMcpServerTools[msg.conversationId] || {};
        for (const server of convMcpList) {
          const tools = serverToolsMap[server.name];
          if (tools && tools.length > 0) {
            // Server is disabled if any of its tools is in disallowedTools
            server.enabled = !tools.some(t => disallowedSet.has(t));
          } else {
            // Fallback: check prefix pattern
            server.enabled = !disallowedSet.has(`mcp__${server.name}`);
          }
        }
      }
      // 标记需要重启
      if (msg.needRestart && settingsConv) {
        settingsConv.needRestart = true;
      }
      break;
    }

    case 'sync_messages_result':
      handleSyncMessagesResult(store, msg);
      break;

    case 'conversation_deleted':
      handleConversationDeleted(store, msg);
      break;

    case 'conversation_delete_result':
      if (msg.ok) handleConversationDeleted(store, msg);
      break;

    case 'turn_completed':
      handleTurnCompleted(store, msg);
      break;

    case 'conversation_closed':
      handleConversationClosed(store, msg);
      break;

    case 'session_message_activity':
      applyCatalogMessageActivity(store, authStore, msg, msg, true);
      break;

    case 'claude_output':
      if (msg.messageActivity) applyCatalogMessageActivity(store, authStore, msg, {
        ...msg.messageActivity, sessionId: msg.conversationId,
      }, false);
      store.handleAssistantOutputFrame(msg.conversationId, msg.data);
      break;

    case 'yeaft_output':
    case 'yeaft_session_output':
    case 'session_output':
      store.handleYeaftOutput(msg);
      break;

    case 'yeaft_session_send_accepted':
      settleSessionSend(store, msg, 'accepted');
      break;

    case 'yeaft_session_routed':
      store.handleYeaftSessionRouted?.(msg);
      break;

    case 'yeaft_asset_ready': {
      // A durable upload may still carry the conversation ID from before an
      // Agent restart. The authenticated Agent, not that ID, owns the Session.
      const conversationId = msg.agentId
        ? store.yeaftConversationIdsByAgent?.[msg.agentId] || msg.conversationId
        : msg.conversationId || store.yeaftConversationId;
      if (!conversationId || !msg.image) break;
      if (!store.messagesMap[conversationId]) store.messagesMap[conversationId] = [];
      const duplicate = store.messagesMap[conversationId].some(row =>
        row?.type === 'chat-image' && row.assetId === msg.image.assetId
        && row.sessionId === msg.sessionId && row.turnId === msg.turnId
        && (row.speakerVpId || row.vpId || '') === (msg.vpId || '')
        && (row.sourceToolCallId || '') === (msg.image.sourceToolCallId || '')
        && row.sourceImageIndex === msg.image.sourceImageIndex
      );
      if (!duplicate) store.addMessageToConversation(conversationId, {
        type: 'chat-image', ...msg.image,
        sessionId: msg.sessionId || null, vpId: msg.vpId || null,
        speakerVpId: msg.vpId || null, turnId: msg.turnId || null,
        threadId: msg.threadId || null,
      });
      break;
    }

    case 'yeaft_session_delete_turn_result':
    case 'yeaft_session_turn_deleted':
      store.handleYeaftTurnDeletion(msg);
      break;

    case 'yeaft_session_retry_result':
      store.handleYeaftTurnRetryResult?.(msg);
      break;

    case 'yeaft_session_thread_states':
      store.handleYeaftThreadStatesSnapshot?.(msg);
      break;

    case 'yeaft_history_chunk':
      handleYeaftHistoryChunk(store, msg);
      break;

    case 'yeaft_history_outline':
      store.handleYeaftHistoryOutline(msg);
      break;

    case 'yeaft_history_search_result':
      store.handleYeaftHistorySearchResult(msg);
      break;

    case 'yeaft_history_window': {
      const pendingWindow = store.pendingYeaftHistoryWindow?.(msg);
      if (!pendingWindow) break;
      if (pendingWindow.pending?.prefetch === true) msg.prefetch = true;
      // Re-check the exact pending object immediately before merging. Owner and
      // Session cleanup replaces the pending map, so a response captured before
      // that transition cannot write plaintext rows after it.
      if (store.pendingYeaftHistoryWindow?.(msg)?.pending !== pendingWindow.pending) break;
      const conversationId = msg.error ? null : handleYeaftHistoryWindow(store, msg);
      store.handleYeaftHistoryWindow(msg, conversationId);
      break;
    }

    // 2026-05-16: tool-usage stats reply from the agent. The agent
    // emits this as a BARE top-level message (see
    // `agent/yeaft/web-bridge.js#handleYeaftFetchToolStats` —
    // `sendToServer({type:'yeaft_tool_stats', ...})` — NOT wrapped in
    // a `yeaft_output` envelope), so we MUST route it from the
    // top-level switch. A previous version put the case inside
    // `handleYeaftOutput`'s inner `switch (event.type)`, which was
    // unreachable for this protocol shape — the reply was silently
    // dropped, the 10-second timeout in `fetchYeaftToolStats` always
    // fired, and the drawer rendered "Tool stats are unavailable
    // right now" even though the agent had answered in <100ms.
    //
    // Server may also synthesize a fast-fail reply with
    // `{snapshot:{}, registered:[], unused:[], notice}` when no
    // agent is selected / available / online — see
    // `server/handlers/client-conversation.js#emptyYeaftToolStats`.
    // Both paths land here; the store distinguishes via `notice`.
    case 'yeaft_tool_stats': {
      if (store._fetchYeaftToolStatsTimer) {
        clearTimeout(store._fetchYeaftToolStatsTimer);
        store._fetchYeaftToolStatsTimer = null;
      }
      // `typeof [] === 'object'` — be specific about plain-object so an
      // accidental array payload doesn't surface as numeric-keyed rows.
      const rawSnap = msg?.snapshot;
      const snapshot = rawSnap && typeof rawSnap === 'object' && !Array.isArray(rawSnap)
        ? rawSnap
        : {};
      store.yeaftToolStats = {
        snapshot,
        registered: Array.isArray(msg?.registered) ? msg.registered : [],
        unused: Array.isArray(msg?.unused) ? msg.unused : [],
        error: typeof msg?.error === 'string' ? msg.error : null,
        notice: typeof msg?.notice === 'string' ? msg.notice : null,
        fetchedAt: Date.now(),
      };
      store.yeaftToolStatsLoading = false;
      break;
    }

    // Hydrate the Yeaft debug panel from the persistent file-backed trace.
    // The agent replies via a bare top-level `yeaft_debug_history` message
    // (mirrors `yeaft_tool_stats` shape — NOT a `yeaft_output` envelope), so
    // we route it from the top-level switch here. Without this, the debug
    // panel only shows turns that happened after the panel was opened.
    case 'yeaft_debug_history': {
      const panelAgentId = store.yeaftDebugPanel?.agentId || null;
      if (panelAgentId && msg?.agentId && msg.agentId !== panelAgentId) break;
      const requestId = typeof msg?.requestId === 'string' ? msg.requestId : '';
      const isDetailFetch = typeof msg?.detailTurnId === 'string' && msg.detailTurnId;
      const expectedRequestId = isDetailFetch
        ? store._yeaftDebugHistoryLatestDetailRequestId
        : store._yeaftDebugHistoryLatestListRequestId;
      if (expectedRequestId && requestId !== expectedRequestId) break;
      if (!expectedRequestId && requestId) break;
      const pending = store._yeaftDebugHistoryPending?.payload;
      if (pending && (pending.requestId !== requestId || pending.agentId !== msg.agentId
          || (msg.sessionId && pending.sessionId !== msg.sessionId))) break;
      store._yeaftDebugHistoryPending = null;
      clearDebugHistoryChunks(store);
      if (store._fetchYeaftDebugHistoryTimer) {
        clearTimeout(store._fetchYeaftDebugHistoryTimer);
        store._fetchYeaftDebugHistoryTimer = null;
      }
      store._yeaftDebugHistoryInFlightKey = null;
      const rawTurns = Array.isArray(msg?.turns) ? msg.turns : [];
      const listLimit = msg?.search ? DEBUG_HISTORY_SEARCH_LIMIT : DEBUG_HISTORY_DEFAULT_LIMIT;
      const turns = isDetailFetch ? rawTurns : rawTurns.slice(-listLimit);
      const turnIds = new Set(turns.map(turn => turn?.turnId).filter(Boolean));
      const rawLoops = hydrateDebugLoopRequests(Array.isArray(msg?.loops) ? msg.loops : []);
      const loops = isDetailFetch ? rawLoops : rawLoops.filter(loop => !loop?.turnId || turnIds.has(loop.turnId));
      store.yeaftDebugHistoryHasMore = !!msg?.hasMore || (!isDetailFetch && rawTurns.length > turns.length);
      // A single-request detail fetch may return `limit = loopCount`; do not
      // let that shrink the global debug retention window after the index
      // loader deliberately raised it to keep long expanded requests stable.
      if (!msg?.detailTurnId && Number.isFinite(msg?.limit) && msg.limit > 0) {
        store.yeaftDebugHistoryLimit = Math.min(listLimit, msg.limit);
      }
      // Merge detail fetches into existing in-memory state, but treat list
      // fetches/searches as a bounded replacement window. That keeps the debug
      // panel from accumulating old request rows after repeated searches while
      // still letting an explicit expand hydrate one request's full payload.
      if (!store.yeaftDebugTurnsById || typeof store.yeaftDebugTurnsById !== 'object') {
        store.yeaftDebugTurnsById = {};
      }
      if (!Array.isArray(store.yeaftDebugLoops)) {
        store.yeaftDebugLoops = [];
      }
      if (!Array.isArray(store.yeaftDebugTurnOrder)) {
        store.yeaftDebugTurnOrder = [];
      }
      // C1 fix: keys are `turnId`, NOT `id`. Both turn records (from
      // fetchRecentDebugHistory) and live `turn_open` events use `turnId`
      // throughout the codebase — see chat.js:1041 and the Turn shape in
      // yeaftDebugTurnsById's selectors. Reading `turn.id` here would
      // silently drop every hydrated row.
      const nextTurnsById = isDetailFetch ? { ...store.yeaftDebugTurnsById } : {};
      for (const turn of turns) {
        const tid = turn?.turnId;
        if (!tid) continue;
        const existing = nextTurnsById[tid];
        if (existing) {
          // Index rows are lightweight placeholders. Detail rows carry full
          // request data and should replace placeholders, while preserving
          // live-only fields that persisted debug history does not store.
          const merged = turn?.detailsLoaded
            ? { ...existing, ...turn }
            : { ...turn, ...existing };
          if (merged.memoryLoaded == null && existing.memoryLoaded != null) merged.memoryLoaded = existing.memoryLoaded;
          if (merged.memoryAdjust == null && existing.memoryAdjust != null) merged.memoryAdjust = existing.memoryAdjust;
          nextTurnsById[tid] = merged;
        } else {
          nextTurnsById[tid] = turn;
        }
      }
      store.yeaftDebugTurnsById = nextTurnsById;
      // I1 fix: merge loops by turnId+loopNumber instead of clobbering.
      // Live-streamed loops collected between request-issued and
      // reply-arrived would otherwise be silently overwritten.
      const loopKey = (l) => l?.loopInstanceId || `${l?.turnId || ''}#${l?.loopNumber || 0}`;
      const liveLoops = store.yeaftDebugLoops;
      const liveByKey = new Map();
      for (const live of liveLoops) {
        if (!live) continue;
        liveByKey.set(loopKey(live), live);
      }
      const hydratedKeys = new Set();
      const mergedLoops = [];
      for (const hydrated of loops) {
        if (!hydrated) continue;
        const key = loopKey(hydrated);
        hydratedKeys.add(key);
        // Detail fetches are the authoritative full snapshot; merge them over
        // the live metadata row while preserving any live-only sequencing or
        // status fields. List fetches remain lightweight and must not replace
        // a richer live row. Hydrated order drives the final ordering so long
        // requests are restored chronologically instead of appending gaps.
        const live = liveByKey.get(key);
        mergedLoops.push(isDetailFetch
          ? { ...(live || {}), ...hydrated }
          : (live || hydrated));
      }
      if (isDetailFetch) {
        for (const live of liveLoops) {
          if (!live || hydratedKeys.has(loopKey(live))) continue;
          mergedLoops.push(live);
        }
      }
      store.yeaftDebugLoops = mergedLoops;
      // Rebuild turn order. Index refreshes carry a chronological
      // request list and may replace the order. Detail fetches carry exactly
      // one request; they must NOT move that request in the list just because
      // its payload arrived later.
      const seenIds = new Set();
      const mergedOrder = [];
      const appendTurnId = (tid) => {
        if (!tid || seenIds.has(tid)) return;
        seenIds.add(tid);
        mergedOrder.push(tid);
      };
      if (isDetailFetch) {
        for (const tid of store.yeaftDebugTurnOrder) appendTurnId(tid);
        for (const turn of turns) appendTurnId(turn?.turnId);
      } else {
        for (const turn of turns) appendTurnId(turn?.turnId);
      }
      store.yeaftDebugTurnOrder = isDetailFetch ? mergedOrder : mergedOrder.slice(-listLimit);
      store.yeaftDebugHistoryLoading = false;
      store.yeaftDebugHistoryError = typeof msg?.error === 'string' ? msg.error : null;
      store.yeaftDebugHistoryProjection = msg?.projection && typeof msg.projection === 'object'
        ? msg.projection
        : null;
      store.yeaftDebugHistoryFetchedAt = Date.now();
      if (store._yeaftDebugDetailDirty && !store.yeaftDebugHistoryError) {
        store.scheduleYeaftDebugDetailRefresh?.({ agentId: store.yeaftDebugPanel?.agentId,
          sessionId: store.yeaftDebugPanel?.sessionId }, store.yeaftDebugPanel?.turnId);
      }
      // Turn-level debug panel: a detail fetch that matches the panel's
      // current turn flips status to ready/error. Stale detail responses
      // were already dropped by the requestId guard above.
      if (isDetailFetch && store.yeaftDebugPanel && store.yeaftDebugPanel.turnId === msg.detailTurnId) {
        store.yeaftDebugPanel = {
          ...store.yeaftDebugPanel,
          status: store.yeaftDebugHistoryError ? 'error' : 'ready',
          error: store.yeaftDebugHistoryError,
        };
      }
      break;
    }

    case 'chat_image':
      // Image from Claude response (tool screenshots, etc.)
      if (msg.conversationId && msg.fileId) {
        store.addMessageToConversation(msg.conversationId, {
          type: 'chat-image',
          fileId: msg.fileId,
          previewToken: msg.previewToken,
          mimeType: msg.mimeType
        });
      }
      break;

    case 'error': {
      if (store.handleYeaftAutoRouteError?.(msg)) {
        break;
      }
      if (msg.sessionId || (msg.clientMessageId && msg.code)) {
        handleYeaftSessionSendError(store, msg);
        break;
      }
      const errorConvId = msg.conversationId || store.currentConversation;
      // 'No agent available' is part of the chat-rejection whitelist
      // below and follows the same lifecycle (transient bubble + dedup
      // collapse) as its peers, so it belongs here too. Keep these two
      // lists in sync — every chat-rejection string MUST also be a
      // system error string, otherwise the user sees a non-transient
      // red bubble that never auto-dismisses.
      const isSystemError = ['Permission denied', 'Agent not found', 'No conversation selected', 'Agent is still syncing', 'No agent available', 'Agent access denied'].some(
        s => msg.message?.includes(s)
      );
      if (msg.message?.includes('Agent is still syncing') || msg.message?.includes('Agent not found')) {
        clearSessionLoading(store);
      }

      // fix-chat-reconnect-race — these three server errors mean the
      // chat the user just sent was DROPPED. The optimistic user bubble
      // is already on screen and processingConversations is `true`, so
      // without clearing them here the typing indicator spins forever
      // and the user has no idea anything went wrong (the system error
      // bubble below auto-disappears in 5s).
      //
      // We DELIBERATELY exclude 'Permission denied' / 'Agent not found'
      // / 'Agent access denied' — those can be triggered by auxiliary
      // messages (select_conversation, sync_messages, refresh, etc.)
      // that aren't tied to the current turn. Clearing processing on
      // those would clobber an unrelated in-flight chat.
      //
      // Placed BEFORE the dedup branch on purpose: the dedup branch
      // `return`s early on duplicate bubbles within 3s, but the user
      // may have sent a second chat in that window — its processing
      // state still needs to be cleared.
      //
      // Match the `.some()` shape used by `isSystemError` above so the
      // two whitelists stay grep-symmetric — when this list grows, the
      // diff stays small and obviously parallel to the larger one.
      const isChatRejection = ['No conversation selected', 'Agent is still syncing', 'No agent available'].some(
        s => msg.message?.includes(s)
      );
      if (isChatRejection && errorConvId) {
        delete store.processingConversations[errorConvId];
        stopProcessingWatchdog(store, errorConvId);
        store.finishStreamingForConversation(errorConvId);
      }

      // B: Dedup — collapse identical system error bubbles arriving within 3s.
      // Keep the first, drop repeats, append " (×N)" counter to the kept bubble.
      if (isSystemError && errorConvId) {
        const msgs = store.messagesMap[errorConvId];
        if (msgs && msgs.length > 0) {
          // Find the most recent error bubble (scan from tail, short walk)
          for (let i = msgs.length - 1; i >= 0 && i >= msgs.length - 5; i--) {
            const last = msgs[i];
            if (last && last.type === 'error' && last._sysErrBaseContent !== undefined) {
              if (last._sysErrBaseContent === msg.message && (Date.now() - (last._sysErrFirstAt || 0)) <= 3000) {
                last._sysErrCount = (last._sysErrCount || 1) + 1;
                last.content = `${last._sysErrBaseContent} (×${last._sysErrCount})`;
                // Extend auto-remove window so the counted bubble stays visible
                if (last._sysErrRemoveTimer) {
                  clearTimeout(last._sysErrRemoveTimer);
                  last._sysErrRemoveTimer = setTimeout(() => {
                    const cur = store.messagesMap[errorConvId];
                    if (cur) {
                      const idx = cur.findIndex(m => m.id === last.id);
                      if (idx >= 0) cur.splice(idx, 1);
                    }
                  }, 5000);
                }
                return;
              }
              break;
            }
          }
        }
      }

      const errorId = Date.now().toString() + Math.random().toString(36).substr(2, 9);
      const newMsg = {
        type: 'error',
        content: msg.message,
        transient: isSystemError,
        dbMessageId: isSystemError ? ('err_' + errorId) : undefined
      };
      if (isSystemError) {
        newMsg._sysErrBaseContent = msg.message;
        newMsg._sysErrCount = 1;
        newMsg._sysErrFirstAt = Date.now();
      }
      store.addMessageToConversation(errorConvId, newMsg);
      // Resolve the actual pushed object (addMessageToConversation spreads into a new object)
      let pushedMsg = null;
      if (isSystemError && errorConvId) {
        const arr = store.messagesMap[errorConvId];
        if (arr && arr.length > 0) pushedMsg = arr[arr.length - 1];
      }
      if (isSystemError && errorConvId && pushedMsg) {
        const convId = errorConvId;
        const errMsgId = 'err_' + errorId;
        pushedMsg._sysErrRemoveTimer = setTimeout(() => {
          const msgs = store.messagesMap[convId];
          if (msgs) {
            const idx = msgs.findIndex(m => m.id === errMsgId);
            if (idx >= 0) {
              msgs.splice(idx, 1);
            }
          }
        }, 5000);
      }
      if (!isSystemError && errorConvId) {
        delete store.processingConversations[errorConvId];
        stopProcessingWatchdog(store, errorConvId);
        store.finishStreamingForConversation(errorConvId);
      }
      break;
    }

    case 'history_sessions_list':
      if (msg.requestId && store._historySessionsRequestId && msg.requestId !== store._historySessionsRequestId) {
        break;
      }
      store.historySessions = msg.sessions || [];
      store.historySessionsLoading = false;
      break;

    case 'folders_list':
      console.log('[folders_list] Received:', msg.folders?.length || 0, 'folders, requestId:', msg.requestId);
      if (msg.requestId && store._foldersRequestId && msg.requestId !== store._foldersRequestId) {
        console.log('[folders_list] Stale response ignored, expected:', store._foldersRequestId);
        break;
      }
      store.folders = msg.folders || [];
      store.foldersLoading = false;
      if (store._foldersResolve) {
        store._foldersResolve();
        store._foldersResolve = null;
      }
      break;

    case 'models_list':
      if (msg.requestId && store._modelsRequestId && msg.requestId !== store._modelsRequestId) break;
      store.providerModels = msg.models || [];
      store.providerModelsLoading = false;
      if (store._modelsTimeout) { clearTimeout(store._modelsTimeout); store._modelsTimeout = null; }
      if (store._modelsResolve) {
        store._modelsResolve(store.providerModels);
        store._modelsResolve = null;
      }
      break;


    case 'conversation_refresh':
      handleConversationRefresh(store, msg);
      break;

    case 'session_pinned':
      // Server confirms pin state. Chat applies this optimistically in
      // togglePin(), but Yeaft Session rows also need their own metadata
      // updated so later session-list refreshes and active-session sorting
      // cannot drop the persisted pin. The agentId is part of the Yeaft row
      // identity; duplicate session ids can exist across agents.
      if (msg.conversationId) {
        const meta = msg.agentId ? { agentId: msg.agentId } : {};
        if (typeof store.setSessionPinned === 'function') {
          store.setSessionPinned(msg.conversationId, !!msg.pinned, meta);
        } else {
          try {
            const gs = window.Pinia?.useSessionsStore?.() || (window.__useSessionsStore && window.__useSessionsStore());
            if (gs && typeof gs.applyPinState === 'function') {
              gs.applyPinState(msg.conversationId, !!msg.pinned, msg.agentId || store.yeaftSessionAgentById?.[msg.conversationId] || store.currentAgent || null);
            }
          } catch (_) { /* no sessions store in tests */ }
        }
      }
      break;

    case 'execution_cancelled':
      handleExecutionCancelled(store, msg);
      break;

    case 'slash_commands_update':
      if (Array.isArray(msg.slashCommands)) {
        const slashCommands = [...new Set(msg.slashCommands)];
        if (msg.commandSet === 'yeaft') {
          // Keep early preloads even before a bridge identity is known. This
          // namespace must never share Claude Chat's agent:<id> fallback.
          if (msg.agentId) {
            store.slashCommandsMap[`yeaft-agent:${msg.agentId}`] = slashCommands;
          }
          // Route an authoritative Yeaft snapshot only to the sending Agent's
          // canonical conversation. `__preload__` is shared transport state,
          // not a cache key: using it or the global visible pointer lets Agent B
          // overwrite (or clear) Agent A's autocomplete catalogue.
          const frameConversationId = msg.conversationId && msg.conversationId !== '__preload__'
            ? msg.conversationId
            : null;
          const agentConversationId = msg.agentId
            ? store.yeaftConversationIdsByAgent?.[msg.agentId] || null
            : null;
          const canonicalConversationId = frameConversationId || agentConversationId;
          if (canonicalConversationId) {
            store.slashCommandsMap[canonicalConversationId] = slashCommands;
          }

          const visibleConversationId = store.yeaftConversationId || null;
          const visibleBelongsToSender = msg.agentId
            ? store.currentAgent === msg.agentId
              && (agentConversationId === visibleConversationId || frameConversationId === visibleConversationId)
            : frameConversationId === visibleConversationId;
          if (visibleConversationId && visibleBelongsToSender) {
            store.slashCommandsMap[visibleConversationId] = slashCommands;
          }
        } else {
          if (msg.conversationId) {
            store.slashCommandsMap[msg.conversationId] = slashCommands;
          }
          if (msg.agentId) {
            // Claude Chat commands remain an agent-level fallback, but must not
            // overwrite Yeaft's isolated command catalogue while that view is open.
            store.slashCommandsMap[`agent:${msg.agentId}`] = slashCommands;
          }
        }
      }
      // Descriptions are harmless when their command is not in the active list;
      // keep the shared cache cumulative so switching back to Chat does not lose
      // Claude command help after a Yeaft skill refresh.
      if (msg.slashCommandDescriptions) {
        store.slashCommandDescriptions = { ...store.slashCommandDescriptions, ...msg.slashCommandDescriptions };
      }
      break;

    case 'compact_status':
      {
        const convId = msg.conversationId;
        console.log(`[Compact] Status: ${msg.status} for ${convId}`);
        store.compactStatus = {
          conversationId: convId,
          status: msg.status,
          message: msg.message
        };
        if (msg.status === 'completed') {
          setTimeout(() => {
            if (store.compactStatus?.conversationId === convId && store.compactStatus?.status === 'completed') {
              store.compactStatus = null;
            }
          }, 3000);
        } else if (msg.status === 'compacting') {
          setTimeout(() => {
            if (store.compactStatus?.conversationId === convId && store.compactStatus?.status === 'compacting') {
              console.warn(`[Compact] Timeout: clearing stale compacting status for ${convId}`);
              store.compactStatus = null;
            }
          }, 30000);
        }
      }
      break;

    case 'pong_session': {
      const pongConvId = msg.conversationId;
      if (!pongConvId) break;

      // Clear pong timeout (watchdog sets it)
      if (store._pongTimeouts?.[pongConvId]) {
        clearTimeout(store._pongTimeouts[pongConvId]);
        delete store._pongTimeouts[pongConvId];
      }

      if (msg.status === 'unsupported') {
        // Old agent doesn't support ping — stop ping watchdog, fallback to legacy 90s refresh
        stopProcessingWatchdog(store, pongConvId);
        startLegacyWatchdog(store, pongConvId);
        break;
      }

      if (msg.status === 'ok') {
        // Clear health warning
        if (store.sessionHealth?.[pongConvId]) {
          delete store.sessionHealth[pongConvId];
        }
        // Sync processing state: if agent says not processing, clear frontend state
        if (!msg.isProcessing && store.processingConversations[pongConvId]) {
          console.log(`[Pong] Agent says not processing for ${pongConvId}, clearing`);
          delete store.processingConversations[pongConvId];
          stopProcessingWatchdog(store, pongConvId);
          store.finishStreamingForConversation(pongConvId);
        }
      } else {
        // session-lost, cli-exited, agent-offline
        if (!store.sessionHealth) store.sessionHealth = {};
        store.sessionHealth[pongConvId] = { status: msg.status };
        // Clear processing state for terminal statuses
        if (msg.status === 'session-lost' || msg.status === 'cli-exited') {
          // Auto-refresh (prevent duplicate)
          if (!store._autoRefreshed) store._autoRefreshed = {};
          if (!store._autoRefreshed[pongConvId]) {
            store._autoRefreshed[pongConvId] = true;
            const conv = store.conversations.find(c => c.id === pongConvId);
            store.sendWsMessage({
              type: 'refresh_conversation',
              conversationId: pongConvId,
              agentId: conv?.agentId
            });
          }
          // Clear processing state
          delete store.processingConversations[pongConvId];
          stopProcessingWatchdog(store, pongConvId);
          store.finishStreamingForConversation(pongConvId);
        }
      }
      break;
    }

    case 'ask_user_question':
      if (msg.conversationId) {
        const tryLink = () => {
          const msgs = store.messagesMap[msg.conversationId] || [];
          for (let i = msgs.length - 1; i >= 0; i--) {
            if (msgs[i].type === 'tool-use' && msgs[i].toolName === 'AskUserQuestion' && !msgs[i].askRequestId) {
              msgs[i].askRequestId = msg.requestId;
              msgs[i].askQuestions = msg.questions;
              return true;
            }
          }
          return false;
        };
        if (!tryLink()) {
          let retries = 0;
          const retryInterval = setInterval(() => {
            retries++;
            if (tryLink() || retries >= 10) {
              clearInterval(retryInterval);
            }
          }, 200);
        }
      }
      break;

    case 'dream_enabled_changed':
      // Compatibility with older servers. No Dream state is retained in Web.
      break;

    case 'restart_agent_ack': {
      const current = store.agentOperations?.[msg.agentId]?.restart;
      const matches = !!msg.requestId && current?.requestId === msg.requestId;
      if (!current?.pending || !matches) break;
      if (current.pending) {
        store.agentOperations = { ...store.agentOperations, [msg.agentId]: { ...(store.agentOperations[msg.agentId] || {}), restart: { ...current, acknowledged: true } } };
      }
      window.dispatchEvent(new CustomEvent('agent-restart-ack', { detail: { agentId: msg.agentId, requestId: msg.requestId } }));
      break;
    }

    case 'upgrade_agent_ack': {
      const current = store.agentOperations?.[msg.agentId]?.upgrade;
      const matches = !!msg.requestId && current?.requestId === msg.requestId;
      if (!current?.pending || !matches) break;
      if (current.pending) {
        if (!msg.success || msg.alreadyLatest) {
          if (current.batchId && msg.alreadyLatest) {
            store.recordAgentUpgradeBatchResult?.(msg.agentId, { status: 'already_latest', version: msg.version || null }, current.batchId);
          } else if (current.batchId && !msg.success) {
            store.recordAgentUpgradeBatchResult?.(msg.agentId, { status: 'failed', error: msg.error || null, reason: msg.reason || null, version: msg.version || null }, current.batchId);
          }
          store.finishAgentOperation?.(msg.agentId, 'upgrade', msg.error || null);
        } else store.agentOperations = { ...store.agentOperations, [msg.agentId]: { ...(store.agentOperations[msg.agentId] || {}), upgrade: { ...current, acknowledged: true, targetVersion: msg.version || null } } };
      }
      window.dispatchEvent(new CustomEvent('agent-upgrade-ack', { detail: { agentId: msg.agentId, requestId: msg.requestId, batchId: current.batchId || null, success: msg.success, error: msg.error, alreadyLatest: msg.alreadyLatest, version: msg.version, reason: msg.reason, currentNode: msg.currentNode, requiredNode: msg.requiredNode, requiredCapability: msg.requiredCapability } }));
      break;
    }

    // Browser Runtime setup/lifecycle/signaling belongs to the dedicated browser store.
    case 'browser_runtime_status_result':
    case 'browser_runtime_install_progress':
    case 'browser_runtime_error':
    case 'browser_session_created':
    case 'browser_session_error':
    case 'browser_session_snapshot':
    case 'browser_session_list_result':
    case 'browser_peer_prepared':
    case 'browser_peer_offer':
    case 'browser_peer_ice_candidate':
    case 'browser_peer_state':
    case 'browser_peer_error':
      window.dispatchEvent(new CustomEvent('browser-runtime-message', { detail: msg }));
      break;

    // Workbench messages - forward to components
    case 'terminal_created':
    case 'terminal_output':
    case 'terminal_closed':
    case 'terminal_error':
    case 'file_content':
    case 'video_metadata':
    case 'file_references_resolved':
    case 'file_saved':
    case 'directory_listing':
    case 'git_status_result':
    case 'git_diff_result':
    case 'git_op_result':
    case 'file_op_result':
    case 'file_search_result':
    case 'file_tabs_restored':
      if (msg.type === 'file_content') console.log('[Store] Dispatching file_content workbench-message:', msg.type, msg.filePath);
      if (msg.type === 'directory_listing') console.log('[Store] Dispatching directory_listing workbench-message, convId:', msg.conversationId, 'entries:', msg.entries?.length);
      window.dispatchEvent(new CustomEvent('workbench-message', { detail: msg }));
      break;

    case 'server_updating':
      console.log('[WS] Server is updating, will reconnect automatically');
      store.connectionState = 'updating';
      syncConnectionNotice(store);
      break;

    case 'context_usage':
      store.contextUsage = {
        inputTokens: msg.inputTokens,
        maxTokens: msg.maxTokens,
        percentage: msg.percentage,
        conversationId: msg.conversationId
      };
      break;

    // MCP servers configuration (agent-level, for Settings > Tools tab)
    case 'mcp_servers_list':
    case 'mcp_config_updated':
      if (msg.agentId && msg.servers) {
        store.mcpServers[msg.agentId] = msg.servers;
      }
      break;

    // Expert roles definition from agent
    case 'expert_roles_list':
      if (msg.roles) {
        store.expertRoleDefinitions = msg.roles;
      }
      break;

    // LLM configuration from agent. This is agent-local only; no server-global
    // provider layer is merged here.
    case 'llm_models_discovered':
      if (msg.agentId) {
        store.llmModelDiscovery = store.llmModelDiscovery || {};
        store.llmModelDiscovery[msg.agentId] = msg;
      }
      break;

    case 'llm_config':
    case 'llm_config_updated':
      if (msg.agentId) {
        const agentConfig = msg.agentConfig || defaultAgentLlmConfig(msg);
        const effectiveConfig = msg.effectiveConfig || agentConfig;
        store.llmConfig[msg.agentId] = {
          providers: msg.providers || effectiveConfig.providers || [],
          primaryModel: msg.primaryModel || effectiveConfig.primaryModel || null,
          fastModel: msg.fastModel || effectiveConfig.fastModel || null,
          decisionModel: msg.decisionModel ?? effectiveConfig.decisionModel ?? null,
          language: msg.language || agentConfig.language || effectiveConfig.language || 'en',
          needsSetup: msg.needsSetup ?? effectiveConfig.needsSetup ?? false,
          agentConfig,
          effectiveConfig,
          requestId: msg.requestId || null,
          statusRefreshError: msg.statusRefreshError || null,
          error: msg.error || null,
          loaded: true
        };
      }
      break;

    case 'models_dev_registry':
      store.modelsDevRegistry = {
        registry: msg.registry || {},
        fetchedAt: msg.fetchedAt || Date.now(),
        error: msg.error || null,
        loaded: true,
      };
      if (store._modelsDevPending) {
        const batch = store._modelsDevPending;
        store._modelsDevPending = null;
        if (batch.timer) clearTimeout(batch.timer);
        for (const r of batch.resolvers) r(store.modelsDevRegistry);
      }
      break;

    // task-318: Yeaft runtime settings (thread cap + auto-archive days)
    case 'yeaft_settings':
    case 'yeaft_settings_updated':
      if (msg.agentId) {
        store.yeaftSettings[msg.agentId] = {
          maxConcurrentThreads: msg.maxConcurrentThreads ?? 6,
          autoArchiveIdleDays: msg.autoArchiveIdleDays ?? 30,
          error: msg.error || null,
          loaded: true,
          at: Date.now(),
        };
      }
      break;

    // Agent-level plugin configuration. Replies are request-scoped because
    // the Plugin Center can inspect a non-current Agent.
    case 'yeaft_plugins':
    case 'yeaft_plugins_updated': {
      acceptPluginConfigReply(store, msg);
      break;
    }

    case 'yeaft_managed_skill_result': {
      const pending = msg.requestId ? store._pluginPending?.[msg.requestId] : null;
      const mutation = pending?.kind === 'managed-skill' ? pending : null;
      const catalog = msg.catalog && typeof msg.catalog === 'object'
        ? {
            tools: Array.isArray(msg.catalog.tools) ? msg.catalog.tools : [],
            skills: Array.isArray(msg.catalog.skills) ? msg.catalog.skills : [],
            skillSources: Array.isArray(msg.catalog.skillSources) ? msg.catalog.skillSources : [],
            mcpServers: Array.isArray(msg.catalog.mcpServers) ? msg.catalog.mcpServers : [],
          }
        : { tools: [], skills: [], skillSources: [], mcpServers: [] };
      if (mutation && store.managedSkillRequestByKey?.[mutation.key] === msg.requestId) {
        const catalogKey = store.pluginCatalogKey?.(mutation.agentId, mutation.workDir || '') || '';
        store.pluginCatalogByKey = {
          ...store.pluginCatalogByKey,
          [catalogKey]: { catalog, loading: false, error: msg.error || null, loaded: true, at: Date.now() },
        };
      }
      if (mutation) {
        clearTimeout(mutation.timer);
        delete store._pluginPending[msg.requestId];
        mutation.resolve({ catalog, error: msg.error || null, result: msg.result || null });
      }
      break;
    }

    case 'yeaft_plugin_catalog_result': {
      if (acceptPluginSkillDetailReply(store, msg)) break;
      const pending = msg.requestId ? store._pluginPending?.[msg.requestId] : null;
      const catalogPending = pending?.kind === 'catalog' ? pending : null;
      const catalog = msg.catalog && typeof msg.catalog === 'object'
        ? {
            tools: Array.isArray(msg.catalog.tools) ? msg.catalog.tools : [],
            skills: Array.isArray(msg.catalog.skills) ? msg.catalog.skills : [],
            skillSources: Array.isArray(msg.catalog.skillSources) ? msg.catalog.skillSources : [],
            mcpServers: Array.isArray(msg.catalog.mcpServers) ? msg.catalog.mcpServers : [],
          }
        : { tools: [], skills: [], skillSources: [], mcpServers: [] };
      const key = catalogPending?.key;
      // A catalog cache belongs to the latest request for its Agent/workDir key.
      // Stale, expired, and unknown replies must not overwrite that cache.
      if (key && store.pluginCatalogRequestByKey?.[key] === msg.requestId) {
        store.pluginCatalogByKey = {
          ...store.pluginCatalogByKey,
          [key]: { catalog, loading: false, error: msg.error || null, loaded: true, at: Date.now() },
        };
      }
      if (catalogPending) {
        clearTimeout(catalogPending.timer);
        delete store._pluginPending[msg.requestId];
        catalogPending.resolve({ catalog, error: msg.error || null });
      }
      break;
    }

    // Local telemetry settings. Only bounded config is returned; raw trace
    // payloads remain agent-local.
    case 'telemetry_settings':
    case 'telemetry_settings_updated': {
      const record = {
        enabled: msg.enabled !== false,
        retentionDays: msg.retentionDays ?? 3,
        flushIntervalMs: msg.flushIntervalMs ?? 1000,
        maxQueueSize: msg.maxQueueSize ?? 5000,
        rawExchangeMaxBytes: msg.rawExchangeMaxBytes ?? 524288,
        traceTextMaxBytes: msg.traceTextMaxBytes ?? 262144,
        error: msg.error || null,
        loaded: true,
        at: Date.now(),
      };
      const expectedOperation = msg.type === 'telemetry_settings_updated' ? 'update' : 'load';
      // A response without request identity has no provenance. It may be a late
      // legacy response for any earlier browser request, so it cannot settle one.
      const match = msg.requestId
        ? { requestId: msg.requestId, pending: store._telemetryPending?.[msg.requestId] }
        : null;
      const pending = match?.pending;
      if (!pending || pending.agentId !== msg.agentId || pending.operation !== expectedOperation) break;
      clearTimeout(pending.timer);
      delete store._telemetryPending[match.requestId];
      if (store.telemetryRequestByAgent?.[pending.agentId] === match.requestId) {
        store.telemetrySettingsByAgent = { ...store.telemetrySettingsByAgent, [pending.agentId]: record };
        if (store.currentAgent === pending.agentId) store.telemetrySettings = record;
      }
      pending.resolve(record);
      break;
    }


    case 'work_center_feature_settings':
    case 'work_center_feature_settings_updated': {
      const operation = msg.type === 'work_center_feature_settings_updated' ? 'update' : 'load';
      const pending = msg.requestId ? store._workCenterFeaturePending?.[msg.requestId] : null;
      if (!pending || pending.agentId !== msg.agentId || pending.operation !== operation) break;
      clearTimeout(pending.timer);
      delete store._workCenterFeaturePending[msg.requestId];
      const record = {
        enabled: msg.enabled === true,
        source: msg.source || 'config',
        overridden: msg.overridden === true,
        error: msg.error || null,
        persisted: msg.persisted,
        effective: msg.effective,
        rolledBack: msg.rolledBack === true,
        sessionTools: msg.sessionTools || null,
        runtimeError: msg.runtimeError || null,
        unsupported: msg.unsupported === true,
        loaded: true,
      };
      if (store.workCenterFeatureRequestByAgent?.[pending.agentId] === msg.requestId) {
        store.workCenterFeatureSettingsByAgent = { ...store.workCenterFeatureSettingsByAgent, [pending.agentId]: record };
      }
      if (record.error) {
        const error = new Error(record.error);
        error.settings = record;
        pending.reject(error);
      } else {
        pending.resolve(record);
      }
      break;
    }

    // Search settings — Search tab in YeaftSettings. The store's
    // `loadSearchSettings` / `updateSearchSettings` register one-shot
    // resolvers under `_searchPending`; we pop the matching resolver
    // here. We always update `searchSettings` itself too so any
    // component watching `store.searchSettings` re-renders.
    case 'search_settings':
    case 'search_settings_updated': {
      const record = {
        backend: msg.backend || 'tavily',
        tavilyKeyConfigured: !!msg.tavilyKeyConfigured,
        tavilyKeyMasked: msg.tavilyKeyMasked || null,
        disableHtmlFallback: !!msg.disableHtmlFallback,
        error: msg.error || null,
        loaded: true,
        at: Date.now(),
      };
      store.searchSettings = record;
      const pending = store._searchPending;
      const key = msg.type === 'search_settings' ? 'load' : 'update';
      if (pending && pending[key]) {
        pending[key](record);
        delete pending[key];
      }
      break;
    }

    case 'tavily_usage': {
      const record = msg.error
        ? { error: msg.error }
        : {
            plan: msg.plan,
            used: msg.used,
            limit: msg.limit,
            paygoUsed: msg.paygoUsed,
            paygoLimit: msg.paygoLimit,
          };
      store.tavilyUsage = record;
      store.tavilyUsageLoading = false;
      const pending = store._searchPending;
      if (pending && pending.usage) {
        pending.usage(record);
        delete pending.usage;
      }
      break;
    }

    // Yeaft MCP CRUD results + live broadcast. All four request types
    // (`list/add/remove/reload`) get the same shape back so we cache
    // the lists into the same store fields and resolve the pending
    // promise via `requestId`. `yeaft_mcp_updated` is a broadcast
    // (no requestId) — same cache update, no resolver.
    case 'yeaft_mcp_list_result':
    case 'yeaft_mcp_add_result':
    case 'yeaft_mcp_remove_result':
    case 'yeaft_mcp_reload_result':
    case 'yeaft_mcp_updated': {
      if (Array.isArray(msg.servers)) {
        store.yeaftMcpServers = msg.servers;
      }
      if (msg.runtime && typeof msg.runtime === 'object') {
        store.yeaftMcpRuntime = {
          connected: !!msg.runtime.connected,
          toolCount: msg.runtime.toolCount || 0,
          perServer: Array.isArray(msg.runtime.perServer) ? msg.runtime.perServer : [],
        };
      }
      store.yeaftMcpLoading = false;
      store.yeaftMcpError = msg.error || null;
      if (msg.requestId) {
        const pending = store._mcpPending;
        if (pending && pending[msg.requestId]) {
          pending[msg.requestId](msg);
          delete pending[msg.requestId];
        }
      }
      break;
    }

    // Per-conversation MCP servers (from Claude CLI init)
    case 'conversation_mcp_update':
      if (msg.conversationId && msg.servers) {
        store.conversationMcpServers[msg.conversationId] = msg.servers;
      }
      if (msg.conversationId && msg.serverTools) {
        store.conversationMcpServerTools[msg.conversationId] = msg.serverTools;
      }
      break;


    // /btw mode streaming
    case 'btw_stream':
      store.appendBtwDelta(msg.delta);
      break;

    case 'btw_done':
      store.btwLoading = false;
      if (msg.btwSessionId) store.btwSessionId = msg.btwSessionId;
      break;

    case 'btw_error': {
      // Append error as the last assistant message content
      const lastBtw = store.btwMessages[store.btwMessages.length - 1];
      if (lastBtw && lastBtw.role === 'assistant') {
        lastBtw.content = 'Error: ' + msg.error;
      }
      store.btwLoading = false;
      break;
    }

    // Background task tracking (legacy — kept for server compatibility)
    case 'background_task_started':
    case 'background_task_output':
      // No longer rendered in frontend — superseded by subagent_* events
      break;

    // Sub-Agent JSONL messages (real-time subagent tracking)
    case 'subagent_started':
      if (msg.conversationId && msg.subagentId) {
        store.addSubagent(msg.conversationId, {
          id: msg.subagentId,
          slug: msg.slug,
          type: msg.subagentType,
          description: msg.description,
          parentToolUseId: msg.parentToolUseId
        });
      }
      break;

    case 'subagent_message':
      if (msg.conversationId && msg.subagentId && msg.message) {
        store.appendSubagentMessage(msg.conversationId, msg.subagentId, msg.message);
      }
      break;

    case 'subagent_completed':
      if (msg.conversationId && msg.subagentId) {
        store.completeSubagent(msg.conversationId, msg.subagentId);
      }
      break;

    case 'creation_response':
      useCreationsStore().handleCreationResponse(msg);
      break;

    case 'creation_event':
      useCreationsStore().handleCreationEvent(msg);
      break;

    case 'cosmic_web_updated':
      useCosmicWebStore().handleExternalUpdate(msg);
      break;

  }
}
