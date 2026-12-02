// Session persistence, recovery, and history helpers

import { useAuthStore } from '../auth.js';
import { t } from '../../utils/i18n.js';
import { alertDialog } from '../../utils/dialog.js';
import { chatCatalogKey, normalizeChatRuntimeProvider } from './session-catalog.js';

// ★ sessionLoading 超时保护：防止 loading 状态永远卡住
const SESSION_LOADING_TIMEOUT = 30000; // 30 秒
const loadingStates = new WeakMap();
const pendingConversationStarts = new WeakMap();

export function setSessionLoading(store, loading, text = '', request = null) {
  clearTimeout(loadingStates.get(store)?.timer);
  loadingStates.delete(store);
  store.sessionLoading = loading;
  store.sessionLoadingText = text;
  if (loading) {
    const timer = setTimeout(() => {
      if (store.sessionLoading) {
        console.warn('[SessionLoading] Timeout, clearing loading state');
        store.sessionLoading = false;
        store.sessionLoadingText = '';
      }
      loadingStates.delete(store);
    }, SESSION_LOADING_TIMEOUT);
    loadingStates.set(store, { timer, request });
  }
}

export function clearSessionLoading(store) {
  setSessionLoading(store, false);
}

export function sendCliConversationStart(store, message, loadingText) {
  const request = {
    requestId: crypto.randomUUID(),
    agentId: message.agentId,
    conversationId: message.conversationId || crypto.randomUUID(),
    operation: message.type,
  };
  pendingConversationStarts.set(store, request);
  setSessionLoading(store, true, loadingText, request);
  if (store.sendWsMessage({ ...message, conversationId: request.conversationId, requestId: request.requestId }) === false) {
    handleCliConversationStartRejection(store, { ...request, code: 'agent_unavailable' });
  }
}

function finishCliConversationStart(store, msg, operation, allowLegacy = false) {
  const pending = pendingConversationStarts.get(store);
  if (!pending || pending.agentId !== msg.agentId || pending.operation !== operation
    || pending.conversationId !== msg.conversationId
    || (pending.requestId !== msg.requestId && !(allowLegacy && !msg.requestCorrelated && !msg.requestId))) return false;
  pendingConversationStarts.delete(store);
  if (loadingStates.get(store)?.request === pending) clearSessionLoading(store);
  return true;
}

export function finishCliConversationStartSuccess(store, msg, operation) {
  // All tabs receive inventory updates, but only the tab with the matching
  // outstanding Start request may activate the resulting conversation.
  return finishCliConversationStart(store, msg, operation, true);
}

export function invalidateCliConversationStartNavigation(store) {
  const pending = pendingConversationStarts.get(store);
  if (!pending) return;
  pendingConversationStarts.delete(store);
  if (loadingStates.get(store)?.request === pending) clearSessionLoading(store);
  store._pendingPaneId = null;
  store._pendingSessionTitle = null;
}

export function handleCliConversationStartRejection(store, msg) {
  if (!finishCliConversationStart(store, msg, msg.operation)) return;
  store._pendingPaneId = null;
  if (msg.operation === 'resume_conversation') store._pendingSessionTitle = null;
  const key = msg.code === 'agent_busy' ? 'chat.session.upgradeBusy'
    : msg.code === 'agent_unavailable' ? 'chat.session.agentUnavailable' : 'chat.session.startRejected';
  void alertDialog(t(key));
}

export function checkPendingRecovery(store) {
  if (store.currentConversation) {
    store.pendingRecovery = null;
    return;
  }

  const lastSession = store.lastUsedSession;
  const lastAgent = store.lastUsedAgent;

  if (lastSession && lastSession.sessionId && lastAgent) {
    const agent = store.agents.find(a => a.id === lastAgent && a.online);
    if (agent) {
      store.pendingRecovery = {
        agentId: lastAgent,
        agentName: agent.name,
        sessionId: lastSession.sessionId,
        workDir: lastSession.workDir,
        provider: normalizeChatRuntimeProvider(lastSession.provider),
        catalogKey: lastSession.catalogKey || null,
      };
      store.recoveryDismissed = false;
      console.log('[Recovery] Found recoverable session:', store.pendingRecovery);
    }
  }
}

export function performRecovery(store) {
  if (!store.pendingRecovery) return;

  const { agentId, sessionId, workDir, provider } = store.pendingRecovery;
  console.log('[Recovery] Performing recovery:', sessionId);

  store.selectAgent(agentId);

  setTimeout(() => {
    store.resumeConversation(sessionId, workDir, agentId, { provider: normalizeChatRuntimeProvider(provider) });
    store.pendingRecovery = null;
    store.recoveryDismissed = false;
  }, 500);
}

export function dismissRecovery(store) {
  store.recoveryDismissed = true;
  store.pendingRecovery = null;
}

export function autoRestoreConversation(store, conversationId) {
  const conv = store.conversations.find(c => c.id === conversationId);
  if (!conv) return;


  store.activeConversations = [conversationId];
  store.currentWorkDir = conv.workDir;

  if (store.messagesMap[conversationId]?.length > 0) {
    // Messages already in messagesMap, nothing to do
    console.log('[AutoRestore] Restored from messagesMap:', store.messagesMap[conversationId].length, 'messages');
  } else if (conv.claudeSessionId) {
    store.messagesMap[conversationId] = [];
    console.log('[AutoRestore] Loading history for session:', conv.claudeSessionId);
    sendCliConversationStart(store, {
      type: 'resume_conversation',
      agentId: conv.agentId || store.currentAgent,
      claudeSessionId: conv.claudeSessionId,
      workDir: conv.workDir,
      conversationId: conversationId
    }, t('chat.session.loadingHistory'));
  } else {
    store.messagesMap[conversationId] = [];
    // ★ Phase 6.1: 使用 turns 加载最近 5 个 turn
    store.requestChatHistory?.(conversationId, { mode: 'recent', turns: 5 });
  }

  store.sendWsMessage({
    type: 'select_conversation',
    conversationId
  });

  // ★ Restore panels is now called directly from agentHandler after conversation restore
}

/**
 * Restore panels from localStorage.
 * Filters out panels with conversationIds that no longer exist in store.conversations.
 * If only 0-1 valid panels remain, exit split mode (empty array).
 * Exported so agentHandler can call it independently of autoRestoreConversation.
 */
export function restorePanels(store) {
  // Only restore once per session — skip if already in split mode
  if (store.panels.length > 0) return;

  const raw = localStorage.getItem('panels');
  if (!raw) return;

  let panels;
  try {
    panels = JSON.parse(raw);
  } catch {
    localStorage.removeItem('panels');
    return;
  }

  if (!Array.isArray(panels) || panels.length < 2) {
    localStorage.removeItem('panels');
    return;
  }

  // Validate: each panel needs an id; conversationId must exist (or be null)
  const convIds = new Set(store.conversations.map(c => c.id));
  const validPanels = panels
    .filter(p => p && typeof p.id === 'string')
    .map(p => ({
      id: p.id,
      conversationId: (p.conversationId && convIds.has(p.conversationId)) ? p.conversationId : null,
      activeRightPanel: p.activeRightPanel || null
    }));

  if (validPanels.length < 2) {
    localStorage.removeItem('panels');
    return;
  }

  store.panels = validPanels;
  store.activePanelId = validPanels[0]?.id || null;

  // Ensure all panel conversationIds are in activeConversations + have messagesMap entries
  for (const panel of validPanels) {
    if (panel.conversationId) {
      if (!store.activeConversations.includes(panel.conversationId)) {
        store.activeConversations.push(panel.conversationId);
      }
      if (!store.messagesMap[panel.conversationId]) {
        store.messagesMap[panel.conversationId] = [];
      }
      if (!store.messagesMap[panel.conversationId].length) {
        store.requestChatHistory?.(panel.conversationId, { mode: 'recent', turns: 5 });
      }
    }
  }

  console.log('[Panels] Restored', validPanels.length, 'panels from localStorage');
}

export function saveOpenSessions(store) {
  if (!store.currentAgent) return;

  localStorage.setItem('lastUsedAgent', store.currentAgent);
  localStorage.setItem('lastViewedConversation', store.currentConversation || '');
  store.lastViewedConversation = store.currentConversation;

  if (store.currentConversation) {
    const conv = store.conversations.find(c => c.id === store.currentConversation);
    if (conv?.claudeSessionId && conv?.workDir) {
      const provider = normalizeChatRuntimeProvider(conv.provider);
      const persisted = {
        sessionId: conv.claudeSessionId,
        workDir: conv.workDir,
        agentId: conv.agentId || store.currentAgent,
        provider,
        catalogKey: chatCatalogKey(conv.id),
        version: 2,
      };
      localStorage.setItem('lastUsedSession', JSON.stringify(persisted));
      localStorage.setItem('lastViewedSessionRef', JSON.stringify(persisted));
      store.lastUsedSession = persisted;
    }
  }
  store.lastUsedAgent = store.currentAgent;

  // ★ Persist panels to localStorage (split-screen state survives refresh)
  if (store.panels.length > 0) {
    localStorage.setItem('panels', JSON.stringify(store.panels));
  } else {
    localStorage.removeItem('panels');
  }
}

export function getLastSession(store) {
  return store.lastUsedSession;
}

export function clearLastSession(store) {
  localStorage.removeItem('lastUsedAgent');
  localStorage.removeItem('lastUsedSession');
  localStorage.removeItem('lastViewedSessionRef');
  localStorage.removeItem('lastViewedConversation');
  localStorage.removeItem('panels');
  localStorage.removeItem('splitPanesSaved');
  store.lastUsedAgent = null;
  store.lastUsedSession = null;
  store.lastViewedConversation = null;
}

export function listHistorySessions(store, workDir, provider) {
  if (!store.currentAgent) {
    store.historySessionsLoading = false;
    return;
  }
  if (!workDir) {
    store.historySessions = [];
    store.historySessionsLoading = false;
    return;
  }
  const requestId = Date.now().toString();
  store._historySessionsRequestId = requestId;
  store.historySessionsLoading = true;
  store.historySessions = [];
  store.sendWsMessage({
    type: 'list_history_sessions',
    workDir,
    provider: provider || 'claude-code',
    requestId
  });
}

export function listFolders(store, provider) {
  if (!store.currentAgent) {
    store.foldersLoading = false;
    return Promise.resolve();
  }
  store.foldersLoading = true;
  store.folders = [];

  const requestId = Date.now().toString();
  store._foldersRequestId = requestId;

  return new Promise((resolve) => {
    if (store._foldersResolve) {
      store._foldersResolve();
    }
    store._foldersResolve = resolve;
    store.sendWsMessage({
      type: 'list_folders',
      provider: provider || 'claude-code',
      requestId
    });
    setTimeout(() => {
      if (store._foldersResolve === resolve) {
        store._foldersResolve();
        store._foldersResolve = null;
        store.foldersLoading = false;
      }
    }, 10000);
  });
}

export function listFoldersForAgent(store, agentId, provider) {
  if (!agentId) {
    store.foldersLoading = false;
    return Promise.resolve();
  }
  store.foldersLoading = true;
  store.folders = [];

  const requestId = Date.now().toString();
  store._foldersRequestId = requestId;

  return new Promise((resolve) => {
    if (store._foldersResolve) {
      store._foldersResolve();
    }
    store._foldersResolve = resolve;
    store.sendWsMessage({
      type: 'list_folders',
      agentId,
      provider: provider || 'claude-code',
      requestId
    });
    setTimeout(() => {
      if (store._foldersResolve === resolve) {
        store._foldersResolve();
        store._foldersResolve = null;
        store.foldersLoading = false;
      }
    }, 10000);
  });
}

export function listModelsForAgent(store, agentId, provider) {
  if (!agentId) return Promise.resolve([]);
  const requestId = `models-${Date.now()}-${Math.random().toString(36).slice(2,8)}`;
  store._modelsRequestId = requestId;
  store.providerModelsLoading = true;
  return new Promise((resolve) => {
    if (store._modelsResolve) store._modelsResolve([]);
    if (store._modelsTimeout) clearTimeout(store._modelsTimeout);
    store._modelsResolve = resolve;
    store.sendWsMessage({
      type: 'list_models',
      agentId,
      provider: provider || 'claude-code',
      requestId,
    });
    store._modelsTimeout = setTimeout(() => {
      if (store._modelsResolve === resolve) {
        store._modelsResolve([]);
        store._modelsResolve = null;
        store.providerModelsLoading = false;
      }
      store._modelsTimeout = null;
    }, 10000);
  });
}

export function listHistorySessionsForAgent(store, agentId, workDir, provider) {
  if (!agentId) {
    store.historySessionsLoading = false;
    return;
  }
  if (!workDir) {
    store.historySessions = [];
    store.historySessionsLoading = false;
    return;
  }
  const requestId = Date.now().toString();
  store._historySessionsRequestId = requestId;
  store.historySessionsLoading = true;
  store.historySessions = [];
  store.sendWsMessage({
    type: 'list_history_sessions',
    agentId,
    workDir,
    provider: provider || 'claude-code',
    requestId
  });
}

export async function loadGlobalSessions(store, limit = 20) {
  const authStore = useAuthStore();
  if (!authStore.isAuthenticated) return;

  store.globalSessionsLoading = true;
  try {
    const response = await fetch(`/api/sessions?limit=${limit}`);
    if (response.ok) {
      const data = await response.json();
      store.globalSessions = data.sessions || [];
    }
  } catch (err) {
    console.error('Failed to load global sessions:', err);
  } finally {
    store.globalSessionsLoading = false;
  }
}

export async function deleteGlobalSession(store, sessionId) {
  const authStore = useAuthStore();
  if (!authStore.isAuthenticated) return false;

  try {
    const response = await fetch(`/api/sessions/${sessionId}`, {
      method: 'DELETE'
    });
    if (response.ok) {
      store.globalSessions = store.globalSessions.filter(s => s.id !== sessionId);
      return true;
    }
  } catch (err) {
    console.error('Failed to delete session:', err);
  }
  return false;
}

export function findAgentForSession(store, session) {
  if (session.agentId) {
    return store.agents.find(a => a.id === session.agentId);
  }
  if (session.agentName) {
    return store.agents.find(a => a.name === session.agentName);
  }
  return null;
}

export function isSessionResumable(store, session) {
  const agent = findAgentForSession(store, session);
  return agent && agent.online;
}
