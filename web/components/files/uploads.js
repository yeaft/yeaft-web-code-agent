import { directFiles } from './direct.js';

const queues = new WeakMap();
const CHUNK = 4 * 1024 * 1024;
const MAX_BYTES = 256 * 1024 * 1024;
const LEGACY_MAX = 32 * 1024 * 1024;
const PREFIX = 'files-upload-';

function encodeLegacyFile(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => resolve(reader.result.slice(reader.result.indexOf(',') + 1));
    reader.readAsDataURL(blob);
  });
}

// A single in-flight slice per Files tab bounds encoding memory and websocket backlog.
export function createUploads(store, refs) {
  // KeepAlive can retain an inactive panel across authentication changes.
  const queue = Vue.shallowRef(createQueue(store, refs));
  const stop = Vue.watch(() => [store.ws, store.workbenchDirectSupported, refs.owner?.()],
    ([, , owner], [, , previousOwner]) => {
    const previous = queue.value;
    previous.disconnect();
    queue.value = createQueue(store, refs);
    // Retain local Files only within the same login. Never automatically replay
    // a write whose final acknowledgement might have been lost.
    if (owner && owner === previousOwner) {
      for (const row of previous.rows.value) {
        if (!row.file || row.scope !== refs.identity()) continue;
        queue.value.rows.value.push({ ...row, state: 'failed', committing: false,
          error: row.error || refs.t(row.committing ? 'files.uploadTimeout' : 'files.uploadOffline') });
      }
    }
  }, { flush: 'sync' });
  return {
    rows: Vue.computed(() => queue.value.rows.value),
    enqueue: (...args) => queue.value.enqueue(...args),
    retry: row => queue.value.retry(row),
    remove: row => queue.value.remove(row),
    accept: msg => queue.value.accept(msg),
    cancelQueue: () => queue.value.cancelQueue(),
    download: path => queue.value.download(path),
    prewarm: () => queue.value.prewarm(),
    cleanup() { stop(); queue.value.cleanup(); },
  };
}

function createQueue(store, { getEffectiveWorkDir, t, identity, refreshDirectory }) {
  const socket = store.ws;
  const key = identity();
  const pool = socket && typeof socket === 'object' && store.workbenchDirectSupported
    ? (queues.get(socket) || new Map()) : null;
  if (pool) {
    queues.set(socket, pool);
    if (pool.has(key)) return pool.get(key).attach(refreshDirectory);
  }
  const rows = Vue.ref([]);
  let pending = null;
  let running = false;
  let disposed = false;
  const uid = () => Array.from(crypto.getRandomValues(new Uint32Array(4)), n => n.toString(16).padStart(8, '0')).join('');
  const current = row => !disposed && (!pool || (store.ws === socket && socket.readyState === 1)) && row.scope === identity() && row.state === 'sending';
  const base = row => ({ type: 'upload_to_dir', dirPath: row.dir, workDir: row.workDir, requestId: PREFIX + uid() });
  const metadata = row => ({ id: row.id, name: row.name, size: row.size });

  function send(message) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(t('files.uploadTimeout'))), 120000);
      pending = { requestId: message.requestId, resolve, reject, timer };
      if (store.sendWsMessage(message) === false) reject(new Error(t('files.uploadOffline')));
    }).finally(() => { clearTimeout(pending.timer); pending = null; });
  }

  function accept(msg) {
    if (msg.requestId?.startsWith?.('files-direct-')) return true;
    if (!msg.requestId?.startsWith?.(PREFIX)) return false;
    if (pending?.requestId === msg.requestId) {
      if (msg.success) pending.resolve(msg);
      else pending.reject(new Error(msg.error || msg.message || t('chatInput.uploadFailed')));
    }
    return true; // Ignore late acks without clearing unrelated file operations.
  }

  function abandon(row) {
    if (row.started && !row.committing && row.scope === identity() && (!pool || store.ws === socket)) {
      store.sendWsMessage({ ...base(row), uploadChunk: { ...metadata(row), cancel: true } });
    }
  }

  async function transfer(row, relayOnly = false) {
    const chunks = store.workbenchUploadSupported && store.agents?.find(agent => agent.id === store.currentAgent)?.capabilities?.includes('workbench_upload_chunks');
    if (!chunks && row.size > LEGACY_MAX) throw new Error(t('files.uploadUpgrade'));
    const peer = !relayOnly && chunks && await directFiles(store, row.dir);
    row.transport = peer ? 'direct' : 'relay';
    const start = performance.now();
    do {
      if (!current(row)) throw new Error(t('files.uploadOffline'));
      const end = chunks ? Math.min(row.written + CHUNK, row.size) : row.size;
      const data = chunks ? row.file.slice(row.written, end) : await encodeLegacyFile(row.file);
      if (!current(row)) throw new Error(t('files.uploadOffline'));
      row.committing = end === row.size;
      row.started = true;
      const message = chunks
        ? { ...base(row), uploadChunk: { ...metadata(row), offset: row.written, data } }
        : { ...base(row), files: [{ name: row.name, data }] };
      let ack;
      try {
        ack = peer ? await peer.put(store, message, () => current(row)) : await send(message);
      } catch (error) {
        if (!peer || !current(row) || (row.committing && !error.safeToRelay)) throw error;
        // Never replay an ambiguous commit. Retire any partial staging file and
        // start a fresh upload on the authenticated relay, at most once.
        row.committing = false;
        if (row.written || !error.safeToRelay) abandon(row);
        Object.assign(row, { id: uid(), written: 0, percent: 0, speed: null, started: false });
        return transfer(row, true);
      }
      row.speed = speed(end, start);
      if (chunks && (ack.written !== end || ack.complete !== row.committing)) throw new Error(t('chatInput.uploadFailed'));
      row.written = end;
      row.percent = row.committing ? 100 : Math.floor(1000 * end / row.size) / 10;
    } while (row.written < row.size);
  }

  async function pump() {
    if (running || disposed) return;
    running = true;
    try {
      let row;
      while (!disposed && (row = rows.value.find(r => r.state === 'queued'))) {
        row.state = 'sending';
        try {
          await transfer(row);
          row.state = 'done';
          row.file = null;
          if (!disposed && row.scope === identity()) refreshDirectory(row.dir);
        } catch (e) {
          if (row.state === 'sending') {
            row.state = 'failed';
            row.error = row.transport === 'direct' ? t('files.uploadTimeout') : e.message;
            abandon(row);
          }
        }
      }
    } finally { running = false; release(); }
  }

  function enqueue(files, dir) {
    if (!dir || disposed) return;
    rows.value = rows.value.filter(r => r.state !== 'done');
    for (const file of files) {
      const invalid = file.size > MAX_BYTES;
      rows.value.push({ id: uid(), name: file.name, size: file.size, file: invalid ? null : file,
        dir, scope: identity(), workDir: getEffectiveWorkDir(), written: 0, percent: 0,
        state: invalid ? 'failed' : 'queued', error: invalid ? t('files.uploadLimit') : '' });
    }
    return pump();
  }

  function retry(row) {
    if (row.state !== 'failed' || !row.file || row.scope !== identity()) return;
    Object.assign(row, { id: uid(), written: 0, percent: 0, started: false, committing: false, error: '', state: 'queued' });
    return pump();
  }

  function remove(row) {
    if (row.state === 'sending') {
      if (row.committing) return;
      row.state = 'cancelled';
      if (!row.path) pending?.reject(new Error('Cancelled'));
      abandon(row);
    }
    rows.value = rows.value.filter(r => r !== row);
  }

  function cancelQueue() {
    rows.value.filter(r => r.state === 'queued' || r.state === 'sending').forEach(remove);
  }

  function speed(bytes, start) {
    return (bytes / 1048576 * 1000 / Math.max(1, performance.now() - start)).toFixed(1);
  }

  let downloads = 0;
  async function download(path) {
    const candidate = directFiles(store, path);
    if (!candidate) return false;
    const peer = await candidate;
    if (!peer || disposed) return disposed || !attached;
    const name = path.split(/[\\/]/).pop();
    const row = Vue.reactive({ id: uid(), name, path, state: 'sending', transport: 'direct', percent: 0 });
    rows.value.push(row);
    downloads++;
    const active = () => !disposed && row.state === 'sending' && store.ws === socket && key === identity();
    try {
      const parts = [];
      const start = performance.now();
      let version, offset = 0;
      do {
        const reply = await peer.get(store, path, offset, version, active);
        if (!active()) return true;
        if (!Number.isSafeInteger(reply.size) || reply.size < offset || reply.size > MAX_BYTES
          || reply.bytes.length !== Math.min(CHUNK, reply.size - offset) || !reply.version
          || (version && reply.version !== version)) throw new Error('Invalid download');
        version = reply.version;
        parts.push(new Blob([reply.bytes]));
        offset += reply.bytes.length;
        row.percent = reply.size ? Math.floor(100 * offset / reply.size) : 100;
        row.speed = speed(offset, start);
      } while (row.percent < 100);
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob(parts, { type: 'application/octet-stream' }));
      link.download = name;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 60000);
      row.state = 'done';
      return true;
    } catch {
      const retryRelay = active() && attached;
      remove(row);
      return !retryRelay;
    } finally { downloads--; release(); }
  }

  let attached = true;
  function attach(refresh) {
    attached = true;
    refreshDirectory = refresh;
    return api;
  }
  function receive(event) { accept(event.detail); }
  function release() {
    if (attached || running || downloads || !pool) return;
    if (pool.get(key) === api) pool.delete(key);
    window.removeEventListener('workbench-message', receive);
    disposed = true;
  }
  function cleanup() {
    attached = false;
    refreshDirectory = () => {};
    if (pool) return release();
    disposed = true;
    cancelQueue();
    pending?.reject(new Error('Disposed'));
  }
  function disconnect() {
    disposed = true;
    attached = false;
    pending?.reject(new Error(t('files.uploadOffline')));
    if (pool?.get(key) === api) pool.delete(key);
    window.removeEventListener('workbench-message', receive);
  }
  const api = { disconnect, rows, enqueue, accept, retry, remove, cancelQueue, cleanup, attach, download,
    prewarm: () => directFiles(store) };
  if (pool) {
    pool.set(key, api);
    window.addEventListener('workbench-message', receive);
  }
  return api;
}
