import { Worker } from 'node:worker_threads';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { writeAtomic } from '../storage/atomic.js';
import { sessionDeletionGeneration } from './turn-deletion-journal.js';
import { extractRecallTerms, scoreRecallTurn, normalizeRecallLimit } from './recall-relevance.js';
import {
  HISTORY_INDEX_SCHEMA_VERSION,
  conversationIndexDatabasePath,
  conversationIndexManifestPath,
  flushConversationIndexMutations,
  readConversationMutationInfo,
  readConversationMutationRevision,
} from './history-index-state.js';

const MAX_REBUILD_RETRIES = 3;
const RECALL_WAIT_MS = 1_500;
const MAX_HISTORY_INDEX_MANAGERS = 8;
const HISTORY_INDEX_IDLE_MS = 5 * 60_000;
const DESTRUCTIVE_MUTATION_REASONS = new Set([
  'archive-session',
  'clear',
  'compact-orphans',
  'delete-session',
  'delete-turn',
  'restore-session',
]);
let requestCounter = 0;
const managers = new Map();
// Session CRUD invalidates synchronously. A detached manager still owns its
// generation files until the last rebuild and query worker have drained.
const retiring = new Map();
let managerAdmission = Promise.resolve();
let managerAdmissions = 0;

async function withManagerAdmission(run) {
  const previous = managerAdmission;
  let release;
  managerAdmission = new Promise(resolve => { release = resolve; });
  managerAdmissions += 1;
  await previous;
  try {
    return await run();
  } finally {
    managerAdmissions -= 1;
    release();
  }
}

async function withinRecallDeadline(deadline, run) {
  const timeout = () => Object.assign(new Error('history recall readiness deadline exceeded'), { code: 'index_building' });
  const left = deadline - Date.now();
  if (left <= 0) throw timeout();
  let timer;
  try {
    return await Promise.race([run(), new Promise((_, reject) => {
      timer = setTimeout(() => reject(timeout()), left);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

function managerKey(ownerRoot, sessionId) {
  return `${ownerRoot}\u001f${sessionId}`;
}

function readManifest(ownerRoot, sessionId) {
  const path = conversationIndexManifestPath(ownerRoot, sessionId);
  if (!existsSync(path)) return null;
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'));
    // Retain the previous generation across projection/schema upgrades, but
    // never activate its database until it has been rebuilt.
    if (!Number.isInteger(value?.indexSchemaVersion)) return null;
    const generation = Number(value?.generation);
    if (!Number.isInteger(generation) || generation < 1) return null;
    const databasePath = conversationIndexDatabasePath(ownerRoot, sessionId, generation);
    if (value.databasePath !== databasePath) return null;
    return { ...value, generation, databasePath };
  } catch {
    return null;
  }
}

function writeManifest(ownerRoot, sessionId, manifest) {
  const path = conversationIndexManifestPath(ownerRoot, sessionId);
  mkdirSync(dirname(path), { recursive: true });
  writeAtomic(path, `${JSON.stringify(manifest, null, 2)}\n`);
}

function spawnOneShot(mode, data) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./history-index-worker.js', import.meta.url), {
      workerData: { mode, ...data },
    });
    let settled = false;
    worker.on('message', message => {
      if (message?.type === 'rebuilt' || message?.type === 'fingerprint') {
        settled = true;
        resolve(message.result);
      } else if (message?.type === 'fatal') {
        settled = true;
        reject(Object.assign(new Error(message.error), { code: message.code }));
      }
    });
    worker.on('error', error => {
      if (!settled) reject(error);
    });
    worker.on('exit', code => {
      if (!settled && code !== 0) reject(new Error(`history index rebuild worker exited ${code}`));
    });
  });
}

class HistoryIndexQueryWorker {
  constructor({ ownerRoot, sessionId, databasePath, generation }) {
    this.ownerRoot = ownerRoot;
    this.sessionId = sessionId;
    this.databasePath = databasePath;
    this.generation = generation;
    this.pending = new Map();
    this.worker = new Worker(new URL('./history-index-worker.js', import.meta.url), {
      workerData: {
        mode: 'query',
        ownerRoot,
        sessionId,
        databasePath,
        generation,
        testHooksEnabled: process.env.NODE_ENV === 'test',
      },
    });
    this.worker.on('message', message => {
      if (message?.type === 'fatal') {
        this.#rejectAll(new Error(message.error));
        return;
      }
      const pending = this.pending.get(message?.requestId);
      if (!pending) return;
      this.pending.delete(message.requestId);
      if (this.pending.size === 0) this.worker.unref();
      if (message.error) {
        const error = new Error(message.error);
        if (message.code) error.code = message.code;
        pending.reject(error);
      } else pending.resolve(message.result);
    });
    this.worker.on('error', error => this.#rejectAll(error));
    this.worker.on('exit', code => {
      if (code !== 0) this.#rejectAll(new Error(`history index query worker exited ${code}`));
    });
    // Installing a message listener refs the MessagePort again. Idle indexes
    // must not keep one-shot CLI processes alive; only in-flight reads do.
    this.worker.unref();
  }

  #rejectAll(error) {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    this.worker.unref();
  }

  request(op, payload) {
    const requestId = `history-index-${process.pid}-${++requestCounter}`;
    return new Promise((resolve, reject) => {
      this.pending.set(requestId, { resolve, reject });
      this.worker.ref();
      this.worker.postMessage({ requestId, op, payload });
    });
  }

  async close({ graceful = false } = {}) {
    if (graceful) {
      const deadline = Date.now() + 5_000;
      while (this.pending.size > 0 && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 5));
      }
    }
    try { this.worker.postMessage({ op: 'close' }); } catch {}
    await this.worker.terminate();
    this.#rejectAll(new Error('history index worker closed'));
  }
}

class SessionHistoryIndex {
  constructor(ownerRoot, sessionId) {
    this.ownerRoot = ownerRoot;
    this.sessionId = sessionId;
    this.active = null;
    this.activeManifest = null;
    this.rebuildPromise = null;
    this.reconcilePromise = null;
    this.rebuildTimer = null;
    this.idleTimer = null;
    this.lastUsedAt = Date.now();
    this.leases = 0;
    this.closed = false;
    this.usedByRecall = false;
  }

  touch() {
    if (this.closed) return;
    this.lastUsedAt = Date.now();
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.leases > 0 || this.rebuildPromise || this.reconcilePromise) {
        this.touch();
        return;
      }
      retireConversationHistoryIndex(this.ownerRoot, this.sessionId).catch(error => {
        console.warn('[history-index] idle retirement failed:', error?.message || error);
      });
    }, HISTORY_INDEX_IDLE_MS);
    if (typeof this.idleTimer.unref === 'function') this.idleTimer.unref();
  }

  acquire() {
    if (this.closed) return false;
    this.leases += 1;
    this.touch();
    return true;
  }

  release() {
    if (this.leases > 0) this.leases -= 1;
    this.touch();
  }

  get evictable() {
    return !this.closed && this.leases === 0 && !this.rebuildPromise && !this.reconcilePromise;
  }

  async #activate(manifest) {
    if (this.closed || !manifest?.databasePath || !existsSync(manifest.databasePath)) return false;
    if (this.active?.databasePath === manifest.databasePath) {
      this.activeManifest = manifest;
      return true;
    }
    const next = new HistoryIndexQueryWorker({
      ownerRoot: this.ownerRoot,
      sessionId: this.sessionId,
      databasePath: manifest.databasePath,
      generation: manifest.generation,
    });
    const previous = this.active;
    this.active = next;
    this.activeManifest = manifest;
    if (previous) {
      await previous.close({ graceful: true });
      if (previous.databasePath !== manifest.databasePath) {
        for (const suffix of ['', '-wal', '-shm']) rmSync(`${previous.databasePath}${suffix}`, { force: true });
      }
    }
    return true;
  }

  async #needsRebuild() {
    const manifest = readManifest(this.ownerRoot, this.sessionId);
    if (!manifest?.databasePath || !existsSync(manifest.databasePath)) return { needs: true, manifest };
    const revision = readConversationMutationRevision(this.ownerRoot, 'session', this.sessionId);
    if (manifest.indexSchemaVersion !== HISTORY_INDEX_SCHEMA_VERSION || Number(manifest.sourceRevision) !== revision) return { needs: true, manifest };
    if (this.active?.databasePath === manifest.databasePath) return { needs: false, manifest };
    const source = await spawnOneShot('fingerprint', {
      ownerRoot: this.ownerRoot,
      sessionId: this.sessionId,
    });
    if (source.fingerprint !== manifest.sourceFingerprint
      || source.rawFingerprint !== manifest.rawSourceFingerprint) return { needs: true, manifest };
    await this.#activate(manifest);
    return { needs: false, manifest };
  }

  async #reconcileActiveSource() {
    if (!this.active || !this.activeManifest) return false;
    if (this.reconcilePromise) return this.reconcilePromise;
    this.reconcilePromise = (async () => {
      const revision = readConversationMutationRevision(this.ownerRoot, 'session', this.sessionId);
      if (Number(this.activeManifest.sourceRevision) !== revision) {
        await this.rebuild();
        return true;
      }
      const worker = this.active;
      const manifest = this.activeManifest;
      let source;
      try {
        source = await worker.request('source-token', {});
      } catch (error) {
        if (this.closed || worker !== this.active) return false;
        throw error;
      }
      if (worker !== this.active || manifest !== this.activeManifest) return false;
      if (source.fingerprint === manifest.rawSourceFingerprint) return false;
      await this.rebuild();
      return true;
    })();
    try {
      return await this.reconcilePromise;
    } finally {
      this.reconcilePromise = null;
    }
  }

  scheduleRebuild() {
    if (this.closed || this.rebuildTimer || this.rebuildPromise || !this.active) return;
    this.rebuildTimer = setTimeout(() => {
      this.rebuildTimer = null;
      this.rebuild().catch(error => {
        console.warn('[history-index] background rebuild failed:', error?.message || error);
      });
    }, 50);
    if (typeof this.rebuildTimer.unref === 'function') this.rebuildTimer.unref();
  }

  async ensureReady({ allowStale = true, waitForBuild = true } = {}) {
    if (this.active) {
      const revision = readConversationMutationRevision(this.ownerRoot, 'session', this.sessionId);
      if (Number(this.activeManifest?.sourceRevision) !== revision) {
        this.scheduleRebuild();
        if (!allowStale) await this.rebuild();
      }
      return this.active;
    }

    const manifest = readManifest(this.ownerRoot, this.sessionId);
    if (manifest?.databasePath && existsSync(manifest.databasePath)) {
      if (allowStale && manifest.indexSchemaVersion === HISTORY_INDEX_SCHEMA_VERSION) {
        await this.#activate(manifest);
        return this.active;
      }
      const state = await this.#needsRebuild();
      if (state.needs) await this.rebuild();
      return this.active;
    }
    if (!waitForBuild) {
      this.rebuild().catch(error => {
        console.warn('[history-index] initial background build failed:', error?.message || error);
      });
      const error = new Error('history index building');
      error.code = 'index_building';
      throw error;
    }
    await this.rebuild();
    return this.active;
  }

  async rebuild() {
    if (this.rebuildPromise) return this.rebuildPromise;
    if (this.closed) throw new Error('history index manager closed');
    if (this.rebuildTimer) clearTimeout(this.rebuildTimer);
    this.rebuildTimer = null;
    this.rebuildPromise = (async () => {
      for (let attempt = 0; attempt < MAX_REBUILD_RETRIES; attempt += 1) {
        const previous = readManifest(this.ownerRoot, this.sessionId);
        const generation = Math.max(Number(previous?.generation) || 0, Number(this.activeManifest?.generation) || 0) + 1;
        const sourceRevision = readConversationMutationRevision(this.ownerRoot, 'session', this.sessionId);
        const databasePath = conversationIndexDatabasePath(this.ownerRoot, this.sessionId, generation);
        let result;
        try {
          result = await spawnOneShot('rebuild', {
            ownerRoot: this.ownerRoot,
            sessionId: this.sessionId,
            databasePath,
            generation,
            sourceRevision,
          });
        } catch (error) {
          rmSync(databasePath, { force: true });
          if (!this.closed && error?.code === 'source_changed' && attempt + 1 < MAX_REBUILD_RETRIES) continue;
          throw error;
        }
        if (this.closed) {
          for (const suffix of ['', '-wal', '-shm']) rmSync(`${databasePath}${suffix}`, { force: true });
          return null;
        }
        const currentRevision = readConversationMutationRevision(this.ownerRoot, 'session', this.sessionId);
        if (currentRevision !== sourceRevision) {
          rmSync(databasePath, { force: true });
          if (attempt + 1 < MAX_REBUILD_RETRIES) continue;
          throw new Error('history source did not stabilize during rebuild');
        }
        const manifest = {
          version: 1,
          indexSchemaVersion: HISTORY_INDEX_SCHEMA_VERSION,
          sessionId: this.sessionId,
          generation,
          databasePath,
          sourceRevision,
          sourceFingerprint: result.fingerprint,
          rawSourceFingerprint: result.rawFingerprint,
          sourceFiles: result.files,
          sourceBytes: result.bytes,
          entryCount: result.entryCount,
          builtAt: new Date().toISOString(),
        };
        writeManifest(this.ownerRoot, this.sessionId, manifest);
        await this.#activate(manifest);
        return manifest;
      }
      throw new Error('history index rebuild exhausted retries');
    })();
    try {
      return await this.rebuildPromise;
    } finally {
      this.rebuildPromise = null;
      const revision = readConversationMutationRevision(this.ownerRoot, 'session', this.sessionId);
      if (this.active && Number(this.activeManifest?.sourceRevision) !== revision) this.scheduleRebuild();
    }
  }

  async #strictRequest(op, payload, retries = 1) {
    await this.#reconcileActiveSource();
    const worker = this.active;
    const manifest = this.activeManifest;
    const revision = readConversationMutationRevision(this.ownerRoot, 'session', this.sessionId);
    const result = await worker.request(op, payload);
    const source = await worker.request('source-token', {});
    const currentRevision = readConversationMutationRevision(this.ownerRoot, 'session', this.sessionId);
    const stable = worker === this.active
      && manifest?.generation === this.activeManifest?.generation
      && revision === currentRevision
      && source.fingerprint === manifest?.rawSourceFingerprint;
    if (stable) return result;
    if (retries > 0 && op !== 'validate-and-read-window') {
      await this.rebuild();
      return this.#strictRequest(op, payload, retries - 1);
    }
    const error = new Error('history source changed during request');
    error.code = 'stale_result';
    throw error;
  }

  // Try the immutable generation before joining any rebuild. The worker can
  // prove that the current user is the only raw change and is outside the
  // recall fence. Without that proof, keep the shared readiness/read budget.
  async recall(payload, deadline) {
    this.usedByRecall = true;
    const notReady = reason => ({ turns: [], meta: { status: 'not_ready', reason } });
    const withinDeadline = run => withinRecallDeadline(deadline, run);
    const read = async () => {
      const worker = this.active;
      const manifest = this.activeManifest;
      if (!worker) return notReady('index_building');
      const revision = readConversationMutationRevision(this.ownerRoot, 'session', this.sessionId);
      const result = await withinDeadline(() => worker.request('recall-turns', {
        ...payload,
        requireVerifiedPrefix: revision !== Number(manifest.sourceRevision),
      }));
      // Never retry a result invalidated during the read. The worker fences
      // external writes; these checks also fence local generation changes.
      if (this.closed || worker !== this.active || manifest !== this.activeManifest
        || revision !== readConversationMutationRevision(this.ownerRoot, 'session', this.sessionId)
        || result.meta?.reason === 'stale_result') {
        this.scheduleRebuild();
        return notReady('stale_result');
      }
      return result;
    };

    if (!this.active && !this.rebuildPromise) {
      await withinDeadline(() => this.ensureReady({ allowStale: true, waitForBuild: false }));
    }
    const initial = this.active;
    if (initial) {
      const result = await read();
      if (result.meta?.reason !== 'proof_unavailable') return result;
    }
    // Do not cancel a timed-out build. Future queries can still use it.
    if (initial === this.active || this.rebuildPromise) await withinDeadline(() => this.rebuild());
    return read();
  }

  async request(op, payload, deadline) {
    this.leases += 1;
    this.touch();
    try {
      if (op === 'recall-turns') return await this.recall(payload, deadline);
      const mutation = readConversationMutationInfo(this.ownerRoot, 'session', this.sessionId);
      const deletionGeneration = op === 'outline' ? sessionDeletionGeneration(this.ownerRoot, this.sessionId) : '';
      const allowStale = op === 'outline'
        && !deletionGeneration
        && !payload?.cursor
        && !DESTRUCTIVE_MUTATION_REASONS.has(mutation.reason);
      const waitForBuild = payload?._waitForBuild === true;
      const worker = await this.ensureReady({ allowStale, waitForBuild });
      try {
        if (allowStale) {
          const result = await worker.request(op, payload);
          if (sessionDeletionGeneration(this.ownerRoot, this.sessionId) !== deletionGeneration) {
            return await this.#strictRequest(op, payload);
          }
          this.#reconcileActiveSource().catch(error => {
            if (!this.closed) {
              console.warn('[history-index] background source reconcile failed:', error?.message || error);
            }
          });
          return result;
        }
        return await this.#strictRequest(op, payload);
      } catch (error) {
        if (error?.code === 'stale_result' || this.closed) throw error;
        await this.rebuild();
        return this.#strictRequest(op, payload, 0);
      }
    } finally {
      this.leases -= 1;
      this.touch();
    }
  }

  async close() {
    this.closed = true;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    if (this.rebuildTimer) clearTimeout(this.rebuildTimer);
    this.rebuildTimer = null;
    await Promise.allSettled([this.rebuildPromise].filter(Boolean));
    if (this.active) await this.active.close();
    this.active = null;
    this.activeManifest = null;
    this.reconcilePromise = null;
  }
}

function detachManager(key, manager) {
  managers.delete(key);
  const closing = manager.close().finally(() => retiring.delete(key));
  retiring.set(key, closing);
  return closing;
}

async function acquireHistoryIndexManager(ownerRoot, sessionId, deadline = null) {
  const key = managerKey(ownerRoot, sessionId);
  if (deadline !== null) {
    const existing = managers.get(key);
    if (existing?.acquire()) return existing;
    // Recall is optional. Don't enqueue behind another admission (possibly
    // retiring a worker), or poll for a slot occupied by a long rebuild.
    if (managerAdmissions > 0) return null;
  }
  for (;;) {
    const manager = await withManagerAdmission(async () => {
      if (retiring.has(key)) return null;
      const existing = managers.get(key);
      if (existing?.acquire()) return existing;
      if (managers.size >= MAX_HISTORY_INDEX_MANAGERS) {
        const candidate = Array.from(managers.entries())
          .filter(([, current]) => current.evictable)
          .sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt)[0];
        if (!candidate) return null;
        await detachManager(candidate[0], candidate[1]);
      }
      if (deadline !== null && Date.now() >= deadline) return null;
      const created = new SessionHistoryIndex(ownerRoot, sessionId);
      managers.set(key, created);
      created.acquire();
      return created;
    });
    if (manager || deadline !== null) return manager;
    await (retiring.get(key) ?? new Promise(resolve => setTimeout(resolve, 5)));
  }
}

async function requestConversationHistoryIndex(ownerRoot, sessionId, op, payload) {
  const deadline = op === 'recall-turns' ? Date.now() + RECALL_WAIT_MS : null;
  const manager = deadline === null ? await acquireHistoryIndexManager(ownerRoot, sessionId)
    : await withinRecallDeadline(deadline, () => acquireHistoryIndexManager(ownerRoot, sessionId, deadline));
  if (!manager) return { turns: [], meta: { status: 'not_ready', reason: 'index_busy' } };
  try {
    return await manager.request(op, payload, deadline);
  } finally {
    manager.release();
  }
}

export async function retireConversationHistoryIndex(ownerRoot, sessionId) {
  const key = managerKey(ownerRoot, sessionId);
  const manager = managers.get(key);
  if (!manager) {
    await retiring.get(key);
    return false;
  }
  await detachManager(key, manager);
  return true;
}

/** Keep a previously used recall index warm after durable turn writes. */
export function scheduleConversationRecallRefresh(ownerRoot, sessionId) {
  const manager = managers.get(managerKey(ownerRoot, sessionId));
  if (!manager?.usedByRecall || !manager.activeManifest) return;
  if (readConversationMutationRevision(ownerRoot, 'session', sessionId) !== Number(manager.activeManifest.sourceRevision)) {
    manager.scheduleRebuild();
  }
}

export async function searchConversationIndex(ownerRoot, sessionId, query, opts = {}) {
  return requestConversationHistoryIndex(ownerRoot, sessionId, 'search', {
    query,
    ...opts,
    _waitForBuild: opts._waitForBuild !== false,
  });
}

/**
 * Recall complete visible user/assistant turns from this owner-root Session.
 * beforeSeq excludes that user turn and all later rows (exclusive seq fence).
 * limit defaults to 5, capped at 5; 0 disables recall.
 * maxTurnRows/maxTurnBytes/maxReadBytes may only lower hard worker caps. Canonical message IDs identify entries; their
 * sourceMessageIds preserve all persisted identities, including aggregated VP
 * replies. The first cold call yields not_ready and starts a background build;
 * a warm index can serve a byte-verified prefix excluding the current user.
 * Admission, readiness and reads share 1500ms, without
 * cancelling a timed-out build. Mutations during a read yield not_ready.
 * Discovery is bounded, not exhaustive: each >=3-character term uses the first
 * 32 trigram candidates (before seq filtering), and shorter terms only inspect
 * the newest 512 eligible entry metadata rows. A ready/no_match is not proof
 * that the entire Session lacks a match; meta.candidateCapped exposes caps.
 */
export async function recallConversationTurns(ownerRoot, sessionId, prompt, opts = {}) {
  const terms = extractRecallTerms(prompt);
  const limit = normalizeRecallLimit(opts.limit);
  if (limit === 0) return { turns: [], meta: { status: 'disabled', reason: 'disabled', terms } };
  const eligibility = scoreRecallTurn(terms, terms.join(' '));
  if (!eligibility.score) {
    return { turns: [], meta: { status: 'ready', reason: eligibility.reason, terms } };
  }
  try {
    return await requestConversationHistoryIndex(ownerRoot, sessionId, 'recall-turns', {
      prompt: typeof prompt === 'string' ? prompt.slice(0, 4096) : '',
      beforeSeq: opts.beforeSeq,
      limit,
      maxTurnRows: opts.maxTurnRows,
      maxTurnBytes: opts.maxTurnBytes,
      maxReadBytes: opts.maxReadBytes,
      ...(process.env.NODE_ENV === 'test' ? { _testBarrier: opts._testBarrier } : {}),
    });
  } catch (error) {
    if (!['index_building', 'stale_result', 'source_changed', 'source_unavailable'].includes(error?.code)) throw error;
    return { turns: [], meta: { status: 'not_ready', reason: error.code, terms } };
  }
}

export async function loadConversationOutlineFromIndex(ownerRoot, sessionId, opts = {}) {
  return requestConversationHistoryIndex(ownerRoot, sessionId, 'outline', {
    ...opts,
    _waitForBuild: opts._waitForBuild !== false,
  });
}

export async function validateConversationIndexAnchor(ownerRoot, sessionId, anchor) {
  return requestConversationHistoryIndex(ownerRoot, sessionId, 'validate-anchor', {
    ...anchor,
    _waitForBuild: anchor?._waitForBuild !== false,
  });
}

export async function readConversationIndexWindow(ownerRoot, sessionId, anchor) {
  return requestConversationHistoryIndex(ownerRoot, sessionId, 'validate-and-read-window', {
    ...anchor,
    _waitForBuild: anchor?._waitForBuild !== false,
  });
}

export async function closeConversationHistoryIndexes({ releaseMutationState = true } = {}) {
  await withManagerAdmission(async () => {
    for (const [key, manager] of managers) detachManager(key, manager);
    await Promise.allSettled(retiring.values());
    flushConversationIndexMutations(null, { release: releaseMutationState });
  });
}

export const __historyIndexForTest = {
  readManifest,
  writeManifest,
  managers,
  maxManagers: MAX_HISTORY_INDEX_MANAGERS,
};
