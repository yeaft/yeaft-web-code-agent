import { libraryMarkdownPath } from './inline-library.js';
import { MAX_LIBRARY_FILE } from './inline-library-markdown.js';
import { createRouteBoundWorkbenchStore, workbenchRouteKey, workbenchWorkspaceGeneration } from './workbench-route.js';

/** Component-owned correlation; no Creation request may fall back to unscoped I/O. */
export function createInlineLibraryTransport(store, target = window, validPath = libraryMarkdownPath) {
  const pending = new Map();
  let serial = 0;
  const nonce = Math.random().toString(36).slice(2);
  const onMessage = ({ detail: message }) => {
    const entry = pending.get(message?.requestId);
    if (!entry || message.type !== entry.responseType) return;
    if (message.agentId && message.agentId !== entry.agentId) return;
    if (message.workbenchRouteKey && message.workbenchRouteKey !== entry.routeKey) return;
    if (message.requestedFilePath && validPath(message.requestedFilePath) !== entry.path) return;
    entry.finish(null, message);
  };
  let attached = false;
  const cancel = () => {
    for (const entry of pending.values()) entry.finish(new Error('Creation workspace changed'));
    if (attached) target.removeEventListener('workbench-message', onMessage);
    attached = false;
  };
  const request = (scope, payload) => {
    const path = validPath(payload.filePath);
    const responseType = payload.type === 'read_file' ? 'file_content' : payload.type === 'write_file' ? 'file_saved' : '';
    const route = store?.activeSessionRoute;
    if (!path || !responseType || !scope.creationId || !scope.bindingRevision || !scope.routeKey
      || route?.agentId !== scope.agentId || workbenchRouteKey(route) !== scope.routeKey) {
      return Promise.reject(new Error('Creation workspace is not current'));
    }
    if (!attached) {
      target.addEventListener('workbench-message', onMessage);
      attached = true;
    }
    const workDir = store.effectiveWorkDir || '';
    const bound = createRouteBoundWorkbenchStore(store, { ...route, routeKey: scope.routeKey, workDir,
      workspaceGeneration: workbenchWorkspaceGeneration(scope.routeKey, workDir) });
    const requestId = `inline-library-${nonce}-${++serial}`;
    return new Promise((resolve, reject) => {
      const finish = (error, response) => {
        clearTimeout(timer);
        pending.delete(requestId);
        if (error) reject(error);
        else resolve(response);
      };
      const timer = setTimeout(() => finish(new Error('Creation file request timed out')), 20000);
      pending.set(requestId, { ...scope, path, responseType, finish });
      try {
        if (bound.sendWsMessage({ ...payload, filePath: path, requestId, creationId: scope.creationId,
          expectedBindingRevision: scope.bindingRevision, _clientId: store.clientId }) === false) {
          finish(new Error('WebSocket unavailable'));
        }
      } catch (error) { finish(error); }
    });
  };
  return { request, cancel };
}

export function libraryReadResponse(response, limit = MAX_LIBRARY_FILE) {
  if (response?.type !== 'file_content' || response.error || response.isBinary || response.binary || response.truncated
    || typeof response.content !== 'string' || response.content.length > limit || response.size > limit) return null;
  // Refuse a lossy source round trip even when the Agent treated it as textual.
  if (response.content.includes('\uFFFD') || response.content.includes('\0')) return null;
  return { content: response.content, contentHash: response.contentHash, size: response.size, mtimeMs: response.mtimeMs,
    filePath: response.filePath };
}
