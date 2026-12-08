/**
 * Creation Document Versions store — Pinia store managing per-document version
 * snapshots, multi-model parallel candidate generation streams, and apply/delete
 * coordination strictly scoped by `(agentId, creationId, bindingRevision, filePath)`.
 */
import { useCreationsStore } from './creations.js';
import { useChatStore } from './chat.js';

const { defineStore } = Pinia;

const KEY_SEP = '\u001f';
const STREAM_WATCHDOG_MS = 70_000;
const RUNNING_RECONCILE_DELAYS_MS = [1_500, 4_000, 10_000, 20_000];
const streamWatchdogs = new Map();
const scopeReconcileTimers = new Map();
const scopeReconcileAttempts = new Map();
let versionStoreGen = 0;

export function docVersionsScopeKey(agentId, creationId, bindingRevision, filePath) {
  return `${agentId}${KEY_SEP}${creationId}${KEY_SEP}${bindingRevision}${KEY_SEP}${filePath}`;
}

export function archivedVersionsScopeKey(agentId, creationId, bindingRevision) {
  return `archived${KEY_SEP}${agentId}${KEY_SEP}${creationId}${KEY_SEP}${bindingRevision}`;
}

export function docVersionContentKey(agentId, creationId, bindingRevision, filePath, versionId) {
  return `${agentId}${KEY_SEP}${creationId}${KEY_SEP}${bindingRevision}${KEY_SEP}${filePath}${KEY_SEP}${versionId}`;
}

export function supportsCreationDocVersions(chatStore, agentId) {
  if (!agentId || !chatStore) return false;
  if (chatStore.creationDocVersionsSupported !== true) return false;
  const agents = Array.isArray(chatStore.agents) ? chatStore.agents : [];
  const agent = agents.find(candidate => candidate?.id === agentId)
    || (chatStore.currentAgentInfo?.id === agentId ? chatStore.currentAgentInfo : null);
  if (!agent || agent.online === false || agent.status === 'offline') return false;
  return Array.isArray(agent.capabilities) && agent.capabilities.includes('creation_doc_versions');
}

function createEmptyBucket() {
  return {
    versions: [],
    nextCursor: null,
    archivedCount: 0,
    loading: false,
    loaded: false,
    error: null,
    revision: 0,
  };
}

function clearStreamWatchdog(key) {
  const timer = streamWatchdogs.get(key);
  if (timer) {
    clearTimeout(timer);
    streamWatchdogs.delete(key);
  }
}

function clearAllStreamWatchdogs() {
  for (const timer of streamWatchdogs.values()) clearTimeout(timer);
  streamWatchdogs.clear();
}

function clearScopeReconcileTimer(scopeKey) {
  const timer = scopeReconcileTimers.get(scopeKey);
  if (timer) {
    clearTimeout(timer);
    scopeReconcileTimers.delete(scopeKey);
  }
}

function clearAllScopeReconcileTimers() {
  for (const timer of scopeReconcileTimers.values()) clearTimeout(timer);
  scopeReconcileTimers.clear();
  scopeReconcileAttempts.clear();
}

function randomClientId(prefix) {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (uuid) return `${prefix}-${uuid}`;
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function upsertVersionMeta(list, item) {
  if (!item?.id) return list;
  const idx = list.findIndex(entry => entry && entry.id === item.id);
  if (idx >= 0) {
    const next = list.slice();
    next[idx] = { ...next[idx], ...item };
    return next;
  }
  return [item, ...list].sort((a, b) => {
    const ca = String(a?.createdAt || '');
    const cb = String(b?.createdAt || '');
    if (ca !== cb) return cb.localeCompare(ca);
    return String(b?.id || '').localeCompare(String(a?.id || ''));
  });
}

export const useCreationDocVersionsStore = defineStore('creationDocVersions', {
  state: () => ({
    bucketsByKey: {},
    archivedByKey: {},
    contentsByKey: {},
    streamsByKey: {},
    registeredBatches: {},
    activeListenersByScope: {},
    headChangeNotice: null,
    headChangeSeq: 0,
  }),

  actions: {
    _ensureBucket(key) {
      if (!Object.hasOwn(this.bucketsByKey, key)) {
        this.bucketsByKey[key] = createEmptyBucket();
      }
      return this.bucketsByKey[key];
    },

    _ensureArchivedBucket(key) {
      if (!Object.hasOwn(this.archivedByKey, key)) {
        this.archivedByKey[key] = createEmptyBucket();
      }
      return this.archivedByKey[key];
    },

    getBucket(agentId, creationId, bindingRevision, filePath) {
      if (!agentId || !creationId || !bindingRevision || !filePath) return null;
      return this.bucketsByKey[docVersionsScopeKey(agentId, creationId, bindingRevision, filePath)] || null;
    },

    getArchivedBucket(agentId, creationId, bindingRevision) {
      if (!agentId || !creationId || !bindingRevision) return null;
      return this.archivedByKey[archivedVersionsScopeKey(agentId, creationId, bindingRevision)] || null;
    },

    getVersionContent(agentId, creationId, bindingRevision, filePath, versionId) {
      if (!agentId || !creationId || !bindingRevision || !filePath || !versionId) return null;
      return this.contentsByKey[docVersionContentKey(agentId, creationId, bindingRevision, filePath, versionId)] || null;
    },

    getStream(agentId, creationId, bindingRevision, filePath, versionId) {
      if (!agentId || !creationId || !bindingRevision || !filePath || !versionId) return null;
      return this.streamsByKey[docVersionContentKey(agentId, creationId, bindingRevision, filePath, versionId)] || null;
    },

    registerOpenScope(agentId, creationId, bindingRevision, filePath) {
      if (!agentId || !creationId || !bindingRevision || !filePath) return '';
      const key = docVersionsScopeKey(agentId, creationId, bindingRevision, filePath);
      const prev = this.activeListenersByScope[key];
      this.activeListenersByScope[key] = {
        agentId,
        creationId,
        bindingRevision,
        filePath,
        count: (prev?.count || 0) + 1,
      };
      return key;
    },

    unregisterOpenScope(key) {
      if (!key || !Object.hasOwn(this.activeListenersByScope, key)) return;
      const entry = this.activeListenersByScope[key];
      if (entry.count > 1) entry.count -= 1;
      else {
        delete this.activeListenersByScope[key];
        clearScopeReconcileTimer(key);
        scopeReconcileAttempts.delete(key);
      }
    },

    _scheduleScopeReconcile(scope, { delayMs = null, resetAttempts = false } = {}) {
      if (!scope?.agentId || !scope?.creationId || !scope?.bindingRevision || !scope?.filePath) return;
      const key = docVersionsScopeKey(scope.agentId, scope.creationId, scope.bindingRevision, scope.filePath);
      if (resetAttempts) scopeReconcileAttempts.delete(key);
      const attempt = scopeReconcileAttempts.get(key) || 0;
      if (delayMs === null && attempt >= RUNNING_RECONCILE_DELAYS_MS.length) return;
      const waitMs = delayMs ?? RUNNING_RECONCILE_DELAYS_MS[attempt];
      clearScopeReconcileTimer(key);
      const gen = versionStoreGen;
      const timer = setTimeout(() => {
        scopeReconcileTimers.delete(key);
        if (gen !== versionStoreGen) return;
        scopeReconcileAttempts.set(key, attempt + 1);
        void this.loadVersions(scope.agentId, scope.creationId, scope.bindingRevision, scope.filePath).catch(() => {
          if (gen !== versionStoreGen) return;
          if (this.bucketsByKey[key]?.versions?.some(v => v?.status === 'running') || this.activeListenersByScope[key]) {
            this._scheduleScopeReconcile(scope);
          }
        });
      }, waitMs);
      scopeReconcileTimers.set(key, timer);
    },

    _touchStreamWatchdog(streamKey, scope) {
      clearStreamWatchdog(streamKey);
      const gen = versionStoreGen;
      const timer = setTimeout(() => {
        streamWatchdogs.delete(streamKey);
        if (gen !== versionStoreGen) return;
        const stream = this.streamsByKey[streamKey];
        if (stream) {
          this.streamsByKey[streamKey] = { ...stream, timedOut: true };
        }
        if (scope?.agentId && scope?.creationId && scope?.bindingRevision && scope?.filePath) {
          void this.loadVersions(scope.agentId, scope.creationId, scope.bindingRevision, scope.filePath).catch(() => {
            this._scheduleScopeReconcile(scope);
          });
        }
      }, STREAM_WATCHDOG_MS);
      streamWatchdogs.set(streamKey, timer);
    },

    async loadVersions(agentId, creationId, bindingRevision, filePath, { cursor = null, append = false, checkApplyId = '' } = {}) {
      if (!agentId || !creationId || !bindingRevision || !filePath) return null;
      const creationsStore = useCreationsStore();
      const gen = versionStoreGen;
      const key = docVersionsScopeKey(agentId, creationId, bindingRevision, filePath);
      const bucket = this._ensureBucket(key);
      bucket.loading = true;
      bucket.error = null;
      try {
        const res = await creationsStore.request(agentId, 'list_doc_versions', {
          creationId,
          expectedBindingRevision: bindingRevision,
          scope: 'current',
          filePath,
          ...(cursor ? { cursor } : {}),
          ...(checkApplyId ? { checkApplyId } : {}),
        });
        if (gen !== versionStoreGen) return null;
        const incoming = Array.isArray(res?.versions) ? res.versions : [];
        const merged = append ? [...bucket.versions] : [];
        for (const item of incoming) {
          if (!item?.id) continue;
          const idx = merged.findIndex(existing => existing?.id === item.id);
          if (idx >= 0) merged[idx] = { ...merged[idx], ...item };
          else merged.push(item);
        }
        // Clean up stream buffers for versions that have reached terminal status.
        let hasRunning = false;
        for (const item of merged) {
          if (!item?.id) continue;
          if (item.status === 'running') {
            hasRunning = true;
            // Peer tabs that learn about a running version via list_doc_versions also
            // need a watchdog so they reconcile even if a settled event is missed.
            const sKey = docVersionContentKey(agentId, creationId, bindingRevision, filePath, item.id);
            if (!streamWatchdogs.has(sKey)) {
              this._touchStreamWatchdog(sKey, { agentId, creationId, bindingRevision, filePath });
            }
            continue;
          }
          const sKey = docVersionContentKey(agentId, creationId, bindingRevision, filePath, item.id);
          clearStreamWatchdog(sKey);
          if (Object.hasOwn(this.streamsByKey, sKey)) delete this.streamsByKey[sKey];
        }
        if (!hasRunning) {
          clearScopeReconcileTimer(key);
          scopeReconcileAttempts.delete(key);
        }
        bucket.versions = merged;
        bucket.nextCursor = res?.nextCursor ?? null;
        bucket.archivedCount = Number(res?.archivedCount || 0);
        bucket.loaded = true;
        bucket.revision += 1;
        return res;
      } catch (error) {
        if (gen === versionStoreGen) {
          bucket.error = error?.message || 'Failed to load versions';
        }
        throw error;
      } finally {
        if (gen === versionStoreGen) bucket.loading = false;
      }
    },

    async loadArchivedVersions(agentId, creationId, bindingRevision, { filePath = '', cursor = null, append = false } = {}) {
      if (!agentId || !creationId || !bindingRevision) return null;
      const creationsStore = useCreationsStore();
      const gen = versionStoreGen;
      const key = archivedVersionsScopeKey(agentId, creationId, bindingRevision);
      const bucket = this._ensureArchivedBucket(key);
      bucket.loading = true;
      bucket.error = null;
      try {
        const res = await creationsStore.request(agentId, 'list_doc_versions', {
          creationId,
          expectedBindingRevision: bindingRevision,
          scope: 'archived',
          ...(filePath ? { filePath } : {}),
          ...(cursor ? { cursor } : {}),
        });
        if (gen !== versionStoreGen) return null;
        const incoming = Array.isArray(res?.versions) ? res.versions : [];
        const merged = append ? [...bucket.versions] : [];
        for (const item of incoming) {
          if (!item?.id) continue;
          const idx = merged.findIndex(existing => existing?.id === item.id && existing?.bindingRevision === item.bindingRevision);
          if (idx >= 0) merged[idx] = { ...merged[idx], ...item };
          else merged.push(item);
        }
        bucket.versions = merged;
        bucket.nextCursor = res?.nextCursor ?? null;
        bucket.loaded = true;
        bucket.revision += 1;
        return res;
      } catch (error) {
        if (gen === versionStoreGen) {
          bucket.error = error?.message || 'Failed to load archived versions';
        }
        throw error;
      } finally {
        if (gen === versionStoreGen) bucket.loading = false;
      }
    },

    async loadVersionContent(agentId, creationId, expectedBindingRevision, filePath, versionId, { bindingRevision = expectedBindingRevision, force = false } = {}) {
      if (!agentId || !creationId || !expectedBindingRevision || !filePath || !versionId) return null;
      const cKey = docVersionContentKey(agentId, creationId, bindingRevision, filePath, versionId);
      const existing = this.contentsByKey[cKey];
      if (!force && existing?.loaded && typeof existing.content === 'string') {
        return existing;
      }
      const creationsStore = useCreationsStore();
      const gen = versionStoreGen;
      this.contentsByKey[cKey] = {
        ...(existing || {}),
        loading: true,
        error: null,
      };
      try {
        const res = await creationsStore.request(agentId, 'get_doc_version', {
          creationId,
          expectedBindingRevision,
          ...(bindingRevision !== expectedBindingRevision ? { bindingRevision } : {}),
          filePath,
          versionId,
        });
        if (gen !== versionStoreGen) return null;
        const version = res?.version;
        const entry = {
          version,
          content: typeof version?.content === 'string' ? version.content : null,
          archived: Boolean(res?.archived),
          loading: false,
          loaded: true,
          error: null,
        };
        this.contentsByKey[cKey] = entry;
        if (version && !res?.archived) {
          const bKey = docVersionsScopeKey(agentId, creationId, expectedBindingRevision, filePath);
          if (this.bucketsByKey[bKey]) {
            const { content: _omit, ...meta } = version;
            this.bucketsByKey[bKey].versions = upsertVersionMeta(this.bucketsByKey[bKey].versions, meta);
          }
        }
        return entry;
      } catch (error) {
        if (gen === versionStoreGen) {
          this.contentsByKey[cKey] = {
            ...(this.contentsByKey[cKey] || {}),
            loading: false,
            error: error?.message || 'Failed to load version content',
          };
        }
        throw error;
      }
    },

    async createManualVersion(agentId, creationId, bindingRevision, filePath, { label, note = '', content, versionId = randomClientId('ver') } = {}) {
      const creationsStore = useCreationsStore();
      const gen = versionStoreGen;
      const res = await creationsStore.request(agentId, 'create_doc_version', {
        creationId,
        expectedBindingRevision: bindingRevision,
        filePath,
        versionId,
        label,
        note,
        content,
        source: 'manual',
      });
      if (gen !== versionStoreGen) return res;
      if (res?.version) {
        const key = docVersionsScopeKey(agentId, creationId, bindingRevision, filePath);
        const bucket = this._ensureBucket(key);
        bucket.versions = upsertVersionMeta(bucket.versions, res.version);
        bucket.loaded = true;
        bucket.revision += 1;
        const cKey = docVersionContentKey(agentId, creationId, bindingRevision, filePath, res.version.id);
        this.contentsByKey[cKey] = {
          version: { ...res.version, content },
          content,
          archived: false,
          loading: false,
          loaded: true,
          error: null,
        };
      }
      return res;
    },

    async deleteVersion(agentId, creationId, expectedBindingRevision, filePath, versionId, { bindingRevision = expectedBindingRevision } = {}) {
      const creationsStore = useCreationsStore();
      const gen = versionStoreGen;
      const res = await creationsStore.request(agentId, 'delete_doc_version', {
        creationId,
        expectedBindingRevision,
        ...(bindingRevision !== expectedBindingRevision ? { bindingRevision } : {}),
        filePath,
        versionId,
      });
      if (gen !== versionStoreGen) return res;
      const cKey = docVersionContentKey(agentId, creationId, bindingRevision, filePath, versionId);
      delete this.contentsByKey[cKey];
      delete this.streamsByKey[cKey];
      clearStreamWatchdog(cKey);
      if (bindingRevision === expectedBindingRevision) {
        const bKey = docVersionsScopeKey(agentId, creationId, expectedBindingRevision, filePath);
        if (this.bucketsByKey[bKey]) {
          this.bucketsByKey[bKey].versions = this.bucketsByKey[bKey].versions.filter(v => v?.id !== versionId);
          this.bucketsByKey[bKey].revision += 1;
        }
      } else {
        const aKey = archivedVersionsScopeKey(agentId, creationId, expectedBindingRevision);
        if (this.archivedByKey[aKey]) {
          this.archivedByKey[aKey].versions = this.archivedByKey[aKey].versions.filter(
            v => !(v?.id === versionId && v?.bindingRevision === bindingRevision && v?.filePath === filePath),
          );
          this.archivedByKey[aKey].revision += 1;
        }
        const bKey = docVersionsScopeKey(agentId, creationId, expectedBindingRevision, filePath);
        if (this.bucketsByKey[bKey] && this.bucketsByKey[bKey].archivedCount > 0 && res?.deleted) {
          this.bucketsByKey[bKey].archivedCount -= 1;
        }
      }
      return res;
    },

    async generateVersions(agentId, creationId, bindingRevision, filePath, options = {}) {
      const creationsStore = useCreationsStore();
      const gen = versionStoreGen;
      const batchId = options.batchId || randomClientId('vbatch');
      const batchKey = `${agentId}${KEY_SEP}${creationId}${KEY_SEP}${bindingRevision}${KEY_SEP}${filePath}${KEY_SEP}${batchId}`;
      // Register before RPC so early doc_version_delta frames are buffered rather than dropped.
      this.registeredBatches[batchKey] = {
        agentId,
        creationId,
        bindingRevision,
        filePath,
        batchId,
        createdAt: Date.now(),
      };
      try {
        const res = await creationsStore.request(agentId, 'generate_doc_versions', {
          creationId,
          expectedBindingRevision: bindingRevision,
          filePath,
          batchId,
          mode: options.mode || 'rewrite_doc',
          prompt: options.prompt || '',
          ...(options.baseContent !== undefined ? { baseContent: options.baseContent } : {}),
          ...(options.selectionStart !== undefined ? { selectionStart: options.selectionStart } : {}),
          ...(options.selectionEnd !== undefined ? { selectionEnd: options.selectionEnd } : {}),
          ...(options.outline !== undefined ? { outline: options.outline } : {}),
          ...(options.extraContext ? { extraContext: options.extraContext } : {}),
          models: options.models || [],
          ...(options.locale ? { locale: options.locale } : {}),
          ...(options.category ? { category: options.category } : {}),
        });
        if (gen !== versionStoreGen) return res;
        const bKey = docVersionsScopeKey(agentId, creationId, bindingRevision, filePath);
        const bucket = this._ensureBucket(bKey);
        for (const item of Array.isArray(res?.versions) ? res.versions : []) {
          bucket.versions = upsertVersionMeta(bucket.versions, item);
          if (item.status === 'running') {
            const sKey = docVersionContentKey(agentId, creationId, bindingRevision, filePath, item.id);
            if (!this.streamsByKey[sKey]) {
              this.streamsByKey[sKey] = { text: '', lastSeq: 0, gap: false, timedOut: false };
            }
            this._touchStreamWatchdog(sKey, { agentId, creationId, bindingRevision, filePath });
          }
        }
        bucket.loaded = true;
        bucket.revision += 1;
        return res;
      } catch (error) {
        if (gen === versionStoreGen) {
          delete this.registeredBatches[batchKey];
        }
        throw error;
      }
    },

    async cancelVersion(agentId, versionId) {
      if (!agentId || !versionId) return null;
      const creationsStore = useCreationsStore();
      return creationsStore.cancelAiJob(agentId, versionId);
    },

    async cancelBatch(agentId, versionIds = []) {
      const ids = Array.isArray(versionIds) ? versionIds.filter(Boolean).slice(0, 4) : [];
      return Promise.allSettled(ids.map(id => this.cancelVersion(agentId, id)));
    },

    async applyVersion(agentId, creationId, bindingRevision, filePath, payload = {}) {
      const creationsStore = useCreationsStore();
      const res = await creationsStore.request(agentId, 'apply_doc_version', {
        creationId,
        expectedBindingRevision: bindingRevision,
        filePath,
        ...payload,
      });
      if (res?.applied) {
        void this.loadVersions(agentId, creationId, bindingRevision, filePath).catch(() => {});
      }
      return res;
    },

    handleDocVersionEvent(agentId, eventType, payload = {}) {
      if (!agentId || !payload) return;
      const creationId = payload.creationId;
      const bindingRevision = payload.bindingRevision;
      const filePath = payload.filePath;
      if (!creationId || !bindingRevision || !filePath) return;

      if (eventType === 'doc_version_delta') {
        const versionId = payload.versionId || payload.jobId;
        const batchId = payload.batchId;
        const seq = Number(payload.seq);
        const delta = typeof payload.delta === 'string' ? payload.delta : '';
        if (!versionId || !Number.isSafeInteger(seq) || seq < 1) return;

        const batchKey = batchId ? `${agentId}${KEY_SEP}${creationId}${KEY_SEP}${bindingRevision}${KEY_SEP}${filePath}${KEY_SEP}${batchId}` : '';
        const bKey = docVersionsScopeKey(agentId, creationId, bindingRevision, filePath);
        const bucket = this.bucketsByKey[bKey];
        const knownRunning = bucket?.versions?.some(v => v?.id === versionId && v.status === 'running');
        if (!knownRunning && (!batchKey || !this.registeredBatches[batchKey])) return;

        const sKey = docVersionContentKey(agentId, creationId, bindingRevision, filePath, versionId);
        const prev = this.streamsByKey[sKey] || { text: '', lastSeq: 0, gap: false, timedOut: false };
        if (seq <= prev.lastSeq) return; // Ignore duplicate or reordered frames.
        const gap = prev.gap || seq !== prev.lastSeq + 1;
        this.streamsByKey[sKey] = {
          text: gap ? prev.text : `${prev.text}${delta}`,
          lastSeq: seq,
          gap,
          timedOut: false,
        };
        this._touchStreamWatchdog(sKey, { agentId, creationId, bindingRevision, filePath });
        return;
      }

      if (eventType === 'doc_versions_changed') {
        const bKey = docVersionsScopeKey(agentId, creationId, bindingRevision, filePath);
        const scope = { agentId, creationId, bindingRevision, filePath };
        if (payload.versionId && payload.action === 'settled') {
          const sKey = docVersionContentKey(agentId, creationId, bindingRevision, filePath, payload.versionId);
          clearStreamWatchdog(sKey);
          delete this.streamsByKey[sKey];
          delete this.contentsByKey[sKey];
          // Optimistically reflect the committed terminal status on the cached row
          // immediately, while still reconciling the full metadata list (with retry
          // on transient errors) so the panel can never stay stuck in `running`.
          const bucket = this.bucketsByKey[bKey];
          if (bucket && typeof payload.status === 'string' && payload.status && payload.status !== 'running') {
            const idx = bucket.versions.findIndex(v => v?.id === payload.versionId);
            if (idx >= 0) {
              const next = bucket.versions.slice();
              next[idx] = { ...next[idx], status: payload.status };
              bucket.versions = next;
              bucket.revision += 1;
            }
          }
        }
        if (payload.headChanged === true) {
          this.headChangeSeq += 1;
          this.headChangeNotice = {
            seq: this.headChangeSeq,
            agentId,
            creationId,
            bindingRevision,
            filePath,
            versionId: payload.versionId || null,
            contentHash: payload.contentHash || null,
            mtimeMs: payload.mtimeMs ?? null,
            size: payload.size ?? null,
          };
        }
        if (this.bucketsByKey[bKey] || this.activeListenersByScope[bKey]) {
          void this.loadVersions(agentId, creationId, bindingRevision, filePath).catch(() => {
            this._scheduleScopeReconcile(scope, { resetAttempts: true });
          });
        }
      }
    },

    reconcileAfterReconnect(agentId = null) {
      const filterAgentId = agentId ? String(agentId).trim() : null;
      const scopesToRefresh = new Map();
      for (const [key, entry] of Object.entries(this.activeListenersByScope)) {
        if (!entry || (filterAgentId && entry.agentId !== filterAgentId)) continue;
        scopesToRefresh.set(key, entry);
      }
      for (const key of Object.keys(this.bucketsByKey)) {
        const parts = key.split(KEY_SEP);
        if (parts.length !== 4) continue;
        const [aId, cId, bRev, fPath] = parts;
        if (filterAgentId && aId !== filterAgentId) continue;
        if (this.bucketsByKey[key]?.versions?.some(v => v?.status === 'running')) {
          scopesToRefresh.set(key, { agentId: aId, creationId: cId, bindingRevision: bRev, filePath: fPath });
        }
      }
      const chatStore = (() => { try { return useChatStore(); } catch { return null; } })();
      const tasks = [];
      for (const scope of scopesToRefresh.values()) {
        if (chatStore && !supportsCreationDocVersions(chatStore, scope.agentId)) continue;
        // Only retire live stream buffers for scopes we are actively reconciling on
        // this pass; never drop watchdogs before capability negotiation completes.
        const prefix = `${scope.agentId}${KEY_SEP}${scope.creationId}${KEY_SEP}${scope.bindingRevision}${KEY_SEP}${scope.filePath}${KEY_SEP}`;
        for (const sKey of Object.keys(this.streamsByKey)) {
          if (sKey.startsWith(prefix)) {
            clearStreamWatchdog(sKey);
            delete this.streamsByKey[sKey];
          }
        }
        tasks.push(
          this.loadVersions(scope.agentId, scope.creationId, scope.bindingRevision, scope.filePath).catch(() => {
            this._scheduleScopeReconcile(scope, { resetAttempts: true });
          }),
        );
      }
      return Promise.all(tasks);
    },

    clearAll() {
      versionStoreGen += 1;
      clearAllStreamWatchdogs();
      clearAllScopeReconcileTimers();
      this.bucketsByKey = {};
      this.archivedByKey = {};
      this.contentsByKey = {};
      this.streamsByKey = {};
      this.registeredBatches = {};
      this.activeListenersByScope = {};
      this.headChangeNotice = null;
    },
  },
});
