import { randomUUID } from 'node:crypto';
import ctx from '../../context.js';
import { sendToServer } from '../../connection/buffer.js';

const pending = new Map();

/** Only identifiers cross the wire. Re-read current ownership and target Project before dispatch. */
export function checkSessionPeerAuthority({ ownerId, sourceSessionId, sessionId, signal }) {
  if (signal.aborted || ctx.ws?.readyState !== 1) return Promise.resolve(null);
  const socket = ctx.ws;
  const requestId = randomUUID();
  return new Promise(resolve => {
    const abort = () => finish(null);
    const finish = value => {
      if (!pending.delete(requestId)) return;
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      resolve(value);
    };
    const timer = setTimeout(abort, 3_000);
    pending.set(requestId, { socket, sourceSessionId, sessionId, finish });
    signal.addEventListener('abort', abort, { once: true });
    // The buffer classifies this frame as connection-scoped; never replay it on reconnect.
    void sendToServer({ type: 'session_collaboration_check', requestId, ownerId, sourceSessionId, sessionId }, {
      isCurrent: () => pending.has(requestId) && socket === ctx.ws,
    }).then(outcome => { if (outcome !== 'sent') finish(null); }, abort);
  });
}

export function handleSessionPeerAuthority(msg) {
  const entry = pending.get(msg.requestId);
  if (entry?.socket !== ctx.ws || !entry || entry.sourceSessionId !== msg.sourceSessionId || entry.sessionId !== msg.sessionId) return;
  entry.finish(msg.ok === true ? msg.projectContext : null);
}
