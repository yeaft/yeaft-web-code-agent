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
export function createUploads(store, { getEffectiveWorkDir, t, identity, refreshDirectory }) {
  const rows = Vue.ref([]);
  let pending = null;
  let running = false;
  let disposed = false;
  const uid = () => Array.from(crypto.getRandomValues(new Uint32Array(4)), n => n.toString(16).padStart(8, '0')).join('');
  const current = row => !disposed && row.scope === identity() && row.state === 'sending';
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
    if (!msg.requestId?.startsWith?.(PREFIX)) return false;
    if (pending?.requestId === msg.requestId) {
      if (msg.success) pending.resolve(msg);
      else pending.reject(new Error(msg.error || msg.message || t('chatInput.uploadFailed')));
    }
    return true; // Ignore late acks without clearing unrelated file operations.
  }

  function abandon(row) {
    if (row.started && !row.committing && row.scope === identity()) {
      store.sendWsMessage({ ...base(row), uploadChunk: { ...metadata(row), cancel: true } });
    }
  }

  async function transfer(row) {
    const chunks = store.workbenchUploadSupported && store.agents?.find(agent => agent.id === store.currentAgent)?.capabilities?.includes('workbench_upload_chunks');
    if (!chunks && row.size > LEGACY_MAX) throw new Error(t('files.uploadUpgrade'));
    do {
      if (!current(row)) throw new Error(t('files.uploadOffline'));
      const end = chunks ? Math.min(row.written + CHUNK, row.size) : row.size;
      const data = chunks ? row.file.slice(row.written, end) : await encodeLegacyFile(row.file);
      if (!current(row)) throw new Error(t('files.uploadOffline'));
      row.committing = end === row.size;
      row.started = true;
      const ack = await send(chunks
        ? { ...base(row), uploadChunk: { ...metadata(row), offset: row.written, data } }
        : { ...base(row), files: [{ name: row.name, data }] });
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
            row.error = e.message;
            abandon(row);
          }
        }
      }
    } finally { running = false; }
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
      pending?.reject(new Error('Cancelled'));
      abandon(row);
    }
    rows.value = rows.value.filter(r => r !== row);
  }

  function cancelQueue() {
    rows.value.filter(r => r.state === 'queued' || r.state === 'sending').forEach(remove);
  }

  function cleanup() {
    disposed = true;
    cancelQueue();
    pending?.reject(new Error('Disposed'));
  }
  return { rows, enqueue, accept, retry, remove, cancelQueue, cleanup };
}
