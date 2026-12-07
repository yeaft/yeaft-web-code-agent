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
