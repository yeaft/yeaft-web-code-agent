import { availableSessionHistoryRows, sameSessionRoute } from './session-navigation-history.js';

export const SESSION_PEER_NAVIGATION = Symbol('session-peer-navigation');

export function normalizeSessionPeer(peer) {
  if (!peer || typeof peer.sessionId !== 'string' || !peer.sessionId) return null;
  return {
    sessionId: peer.sessionId,
    sessionName: typeof peer.sessionName === 'string' && peer.sessionName.trim() ? peer.sessionName : peer.sessionId,
    messageId: typeof peer.messageId === 'string' ? peer.messageId : null,
    userTurnId: typeof peer.userTurnId === 'string' ? peer.userTurnId : null,
    mode: ['ask', 'delegate'].includes(peer.mode) ? peer.mode : null,
  };
}

function sessionPeerDescriptor(store, agentId, sessionId) {
  if (!agentId || !sessionId) return null;
  return availableSessionHistoryRows(store).find(({ routeRef }) => sameSessionRoute(routeRef, {
    runtimeProvider: 'yeaft', agentId, sessionId,
  })) || null;
}

export function createSessionPeerNavigation(store, getAgentId, revealMessage, nextTick) {
  const descriptor = peer => sessionPeerDescriptor(store, getAgentId(), peer?.sessionId);
  return {
    descriptor,
    async open(peer) {
      const target = descriptor(peer);
      if (!target || !store.openCatalogSession(target)) return false;
      const { agentId, sessionId } = target.routeRef;
      const current = () => sameSessionRoute(store.activeSessionRoute, target.routeRef);
      for (const messageId of new Set([peer.messageId, peer.userTurnId])) {
        if (!messageId || !current()) continue;
        const anchor = { agentId, sessionId, messageId };
        let result = anchor;
        if (!store.revealYeaftMessage(sessionId, messageId, null, agentId)) {
          result = await store.locateYeaftHistoryAnchor(anchor);
          if (!result || !current() || !await store.revealYeaftHistoryResult(result)) continue;
        }
        await nextTick();
        if (current() && await revealMessage(result)) break;
      }
      return true;
    },
  };
}

export function sessionCollaborationTargets(store, inventory, source) {
  if (!source?.agentId || !source.id || source.task || store.sessionCollaborationSupported !== true
      || !store.hasAgentCapability(source.agentId, 'session_collaboration')) return [];
  return availableSessionHistoryRows(store).filter(({ routeRef, task }) => {
    if (routeRef.runtimeProvider !== 'yeaft' || routeRef.agentId !== source.agentId
        || routeRef.sessionId === source.id || task) return false;
    const peer = inventory?.sessionById(routeRef.sessionId, source.agentId);
    return peer?.agentId === source.agentId && !peer.task
      && !inventory.isConfirmedDeletedSession?.(source.agentId, peer.id);
  });
}

export function normalizeSessionCollaboration(value, targets) {
  if (!['ask', 'delegate'].includes(value?.mode)
      || !targets.some(({ routeRef }) => routeRef.sessionId === value.sessionId)) return null;
  return { sessionId: value.sessionId, mode: value.mode };
}
