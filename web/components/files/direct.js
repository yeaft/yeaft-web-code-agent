// Pools are scoped to one authenticated WebSocket in this tab, not a Session.
const pools = new WeakMap();
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const token = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
const unavailable = () => new Error('Direct transfer unavailable');
const SLICE = 4 * 1024 * 1024;

function connect(store, pool, agentId, ws) {
  const pc = new RTCPeerConnection({ iceServers: [] });
  const peerId = token();
  const channel = pc.createDataChannel(peerId);
  channel.binaryType = 'arraybuffer';
  let pending, idle, disposed = false, tail = Promise.resolve();
  const peer = { close, put, get, ready: null };
  pool.set(agentId, peer);
  const current = () => !disposed && store.ws === ws && ws.readyState === 1 && store.authenticated;
  const reset = () => close(false);
  function close(failed = true) {
    if (disposed) return;
    disposed = true;
    clearTimeout(idle);
    ws.removeEventListener('close', reset);
    window.removeEventListener('workbench-message', response);
    pending?.reject(unavailable());
    pc.close();
    if (failed) pool.set(agentId, { retry: Date.now() + 600000 });
    else pool.delete(agentId);
  }
  function touch(ms = 300000) {
    clearTimeout(idle);
    idle = setTimeout(reset, ms);
  }
  function response({ detail: msg }) {
    if (pending && msg.requestId === pending.requestId && msg.agentId === agentId && msg.type === 'file_op_result') {
      if (!msg.success) {
        const error = unavailable();
        // Only an explicit Agent rejection proves the write did not commit.
        error.safeToRelay = msg.operation === 'direct' && msg.error === 'Direct transfer unavailable';
        pending.reject(error);
      }
      else { pending.reply = msg; finish(); }
    }
  }
  function finish() {
    if (pending.reply && pending.received) pending.resolve({ ...pending.reply, bytes: pending.bytes });
  }
  channel.onclose = channel.onerror = () => close();
  channel.onmessage = ({ data }) => {
    if (!pending || pending.received) return close();
    if (pending.action === 'put') {
      if (data !== pending.ticket) return close();
      pending.received = true;
      pending.commit();
    } else if (typeof data === 'string') {
      const [ticket, length] = data.split(':');
      const size = Number(length);
      if (pending.bytes || ticket !== pending.ticket || !Number.isSafeInteger(size) || size < 0 || size > SLICE) return close();
      pending.bytes = new Uint8Array(size);
      pending.received = !size;
    } else {
      if (!pending.bytes || !data.byteLength || pending.used + data.byteLength > pending.bytes.length) return close();
      pending.bytes.set(new Uint8Array(data), pending.used);
      pending.used += data.byteLength;
      pending.received = pending.used === pending.bytes.length;
    }
    finish();
  };
  ws.addEventListener('close', reset, { once: true });
  window.addEventListener('workbench-message', response);

  // Serialize one bounded staging slot per peer. Up to 512 KiB of reliable,
  // ordered 16 KiB frames can be queued without a single disk/WS round trip.
  function request(route, fields, blob, active = current) {
    const run = tail.then(async () => {
      if (!current() || !active() || route.ws !== ws || route.currentAgent !== agentId) {
        throw Object.assign(unavailable(), { safeToRelay: true });
      }
      touch();
      const ticket = token();
      const requestId = 'files-direct-' + ticket;
      let timer, submitted = false;
      const result = new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(unavailable()), fields.action === 'offer' ? 6000 : 30000);
        const commit = () => {
          if (!current() || !active() || route.ws !== ws || route.currentAgent !== agentId) return reject(unavailable());
          submitted = true;
          if (route.sendWsMessage({ ...fields, type: 'direct_file', peerId, ticket, requestId }) === false) {
            submitted = false;
            reject(unavailable());
          }
        };
        pending = { requestId, action: fields.action, ticket, resolve, reject, commit, received: !blob && fields.action === 'offer', used: 0 };
        if (blob) stream(ticket, blob, active).catch(reject);
        else commit();
      });
      try { return await result; }
      catch (error) {
        if (!submitted || !error.safeToRelay) close();
        if (!submitted) throw Object.assign(unavailable(), { safeToRelay: true });
        throw error;
      }
      finally { clearTimeout(timer); pending = null; if (!disposed) touch(); }
    });
    tail = run.catch(() => {});
    return run;
  }
  async function stream(ticket, blob, active) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const frame = Math.min(16384, pc.sctp?.maxMessageSize || 16384);
    channel.send(`${ticket}:${bytes.length}`);
    for (let i = 0; i < bytes.length; i += frame) {
      while (channel.bufferedAmount > 524288 && current() && active()) await wait(5);
      if (!current() || !active()) throw unavailable();
      channel.send(bytes.subarray(i, i + frame));
    }
  }
  function put(route, message, active) {
    const { data, ...fields } = message.uploadChunk;
    return request(route, { ...fields, action: 'put', dirPath: message.dirPath }, data, active);
  }
  function get(route, filePath, offset, version, active) {
    return request(route, { action: 'get', filePath, offset, version }, null, active);
  }
  async function start() {
    touch(10000);
    await pc.setLocalDescription(await pc.createOffer());
    const deadline = Date.now() + 1200;
    while (pc.iceGatheringState !== 'complete' && Date.now() < deadline) await wait(20);
    const { answer } = await request(store, { action: 'offer', offer: pc.localDescription.sdp });
    await pc.setRemoteDescription({ type: 'answer', sdp: answer });
    const until = Date.now() + 4000;
    while (current() && channel.readyState !== 'open' && Date.now() < until) await wait(25);
    if (!current() || channel.readyState !== 'open') throw unavailable();
    touch();
    return peer;
  }
  peer.ready = start().catch(() => { close(); return null; });
  return peer;
}

export function directFiles(store, path = store.effectiveWorkDir) {
  const ws = store.ws;
  const id = store.currentAgent;
  const root = store.effectiveWorkDir?.replaceAll('\\', '/').replace(/\/$/, '');
  const target = path?.replaceAll('\\', '/');
  if (!store.workbenchDirectSupported || !store.authenticated || ws?.readyState !== 1 || typeof RTCPeerConnection === 'undefined'
    || store.activeSessionRoute?.runtimeProvider === 'work-center' || !root || !target || target.split('/').includes('..')
    || (target !== root && !target.startsWith(root + '/'))
    || !store.agents?.find(a => a.id === id)?.capabilities?.includes('workbench_direct_v1')) return null;
  if (!pools.has(ws)) pools.set(ws, new Map());
  const pool = pools.get(ws);
  let peer = pool.get(id);
  if (peer?.retry > Date.now()) return null;
  try {
    if (!peer || peer.retry) peer = connect(store, pool, id, ws);
    return Promise.race([peer.ready, wait(350).then(() => null)]);
  } catch { pool.set(id, { retry: Date.now() + 600000 }); return null; }
}
