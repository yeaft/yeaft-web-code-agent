// The Agent holds the authoritative revision. Keep a tab-local outbox only
// while a save is unacknowledged, including during reload or disconnection.
const drains = new Map();
const encode = value => JSON.stringify(value);

export function writingRecord(store, scope, path, initial, report, onConfirmed) {
  const { agentId, creationId, bindingRevision, resumeViewKey } = scope;
  const payload = { creationId, filePath: path, expectedBindingRevision: bindingRevision };
  const key = `creation.writing:${encode([resumeViewKey, agentId, payload])}`;
  const state = Vue.reactive(initial);
  const defaults = encode(initial);
  let revision = 0, pending, flight, stop, timer, error, disposed = false;
  const request = (op, extra) => store.request(agentId, op, { ...payload, ...extra });
  function cache(value) {
    if (!resumeViewKey) return false;
    try {
      if (value) sessionStorage.setItem(key, encode({ revision, state: value, flight }));
      else sessionStorage.removeItem(key);
      return true;
    } catch { return false; }
  }
  async function load(discardLocal = false) {
    clearTimeout(timer);
    stop?.();
    await drains.get(key)?.catch(() => {});
    const result = await request('get_writing_state');
    if (disposed) return;
    if (!Number.isSafeInteger(result?.revision)) throw new Error('Invalid writing revision');
    revision = result.revision;
    if (discardLocal) {
      pending = false;
      error = null;
      cache(null);
      Object.assign(state, JSON.parse(defaults));
    }
    let local;
    try { if (resumeViewKey) local = JSON.parse(sessionStorage.getItem(key)); } catch { /* no local outbox */ }
    if (local && encode(local.state) === encode(result.state)) { cache(null); local = null; }
    if (local && local.revision !== revision && !(local.revision + 1 === revision && encode(local.flight) === encode(result.state))) {
      throw new Error('STALE');
    }
    flight = null;
    const saved = local?.state ?? result.state;
    if (saved) {
      if (saved.schema !== 1) throw new Error('Invalid writing record');
      for (const k of Object.keys(initial)) if (Object.hasOwn(saved, k)) state[k] = saved[k];
    }
    stop = Vue.watch(state, dirty, { flush: 'sync' });
    onConfirmed?.(result.state);
    if (local) dirty();
  }
  function dirty() {
    pending = true;
    clearTimeout(timer);
    timer = setTimeout(() => flush().catch(report), 180);
  }
  function flush() {
    clearTimeout(timer);
    if (drains.has(key)) return drains.get(key).then(flush);
    if (!pending && !flight) return Promise.resolve();
    const drain = (async () => {
      while (pending || flight) {
        // A timeout does not mean that the revision was not committed. Replay
        // exactly the in-flight bytes before sending subsequent changes.
        if (!flight) {
          pending = false;
          flight = JSON.parse(encode(state));
        }
        cache(state);
        try {
          const reply = await request('set_writing_state', { revision, state: flight });
          if (reply?.revision !== revision + 1) throw new Error('STALE');
          revision = reply.revision;
          error = null;
          const confirmed = flight;
          flight = null;
          cache(null);
          if (!disposed) onConfirmed?.(confirmed);
        } catch (e) {
          error = e;
          // A definitive rejection can't have advanced this revision. An ambiguous
          // timeout/disconnect still needs the exact original bytes for replay.
          if (['LIMIT_EXCEEDED', 'INVALID_REQUEST'].includes(e?.errorCode)) {
            flight = null;
            pending = true;
          }
          cache(state);
          throw e;
        }
      }
    })().finally(() => drains.delete(key));
    drains.set(key, drain);
    return drain;
  }
  async function verify() {
    await flush();
    const latest = await request('get_writing_state');
    if (latest?.revision !== revision || error || pending) {
      const stale = new Error('STALE');
      if (latest?.revision !== revision) report(stale);
      throw stale;
    }
  }
  function leave() {
    if (pending || flight || drains.has(key)) cache(state);
    void flush().catch(report);
  }
  window.addEventListener('pagehide', leave);
  Vue.onBeforeUnmount(() => {
    disposed = true;
    stop?.();
    window.removeEventListener('pagehide', leave);
    leave();
  });
  function recovery() {
    if (pending || flight) return state;
    try { return JSON.parse(sessionStorage.getItem(key))?.state || state; } catch { return state; }
  }
  return { state, load, flush, verify, recovery, checkpoint: () => cache(state) };
}
