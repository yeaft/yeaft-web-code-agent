/**
 * Creation Document Versions store — Pinia store managing per-document version
 * snapshots, multi-model parallel candidate generation streams, and apply/delete
 * coordination strictly scoped by `(agentId, creationId, bindingRevision, filePath)`.
 */
import { useCreationsStore } from './creations.js';
import { useChatStore } from './chat.js';

const { defineStore } = Pinia;

const KEY_SEP = '\u001f';
const RUNNING_POLL_MS = 20_000;
const LIVE_SNAPSHOT_POLL_MS = 3_000;
const RUNNING_RECONCILE_DELAYS_MS = [1_500, 4_000, 10_000, 20_000];
const runningPollTimers = new Map();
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

export function docVersionPrefsKey(agentId, creationId, bindingRevision) {
  return `${agentId}${KEY_SEP}${creationId}${KEY_SEP}${bindingRevision}`;
}

export function supportsCreationDocVersions(chatStore, agentId, { enhanced = false } = {}) {
  if (!agentId || !chatStore) return false;
  if (chatStore.creationDocVersionsSupported !== true) return false;
  const agents = Array.isArray(chatStore.agents) ? chatStore.agents : [];
  const agent = agents.find(candidate => candidate?.id === agentId)
    || (chatStore.currentAgentInfo?.id === agentId ? chatStore.currentAgentInfo : null);
  if (!agent || agent.online === false || agent.status === 'offline') return false;
  return Array.isArray(agent.capabilities) && agent.capabilities.includes('creation_doc_versions')
    && (!enhanced || agent.capabilities.includes('creation_doc_versions_enhanced'));
}

export function isRetryableDocVersion(version) {
  return Boolean(version?.batchId && version?.modelRef
    && ['failed', 'cancelled'].includes(version.status));
}

function requireEnhancedVersions(agentId) {
  if (!supportsCreationDocVersions(useChatStore(), agentId, { enhanced: true })) {
    throw Object.assign(new Error('Agent upgrade required for enhanced document versions'), {
      errorCode: 'unsupported_capability',
    });
  }
}

function emptyStream(startedAt = Date.now()) {
  return { text: '', lastSeq: 0, gap: false, phase: 'thinking', continuationRound: 0, startedAt, lastEventAt: Date.now() };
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

function clearRunningPoll(scopeKey) {
  const timer = runningPollTimers.get(scopeKey);
  if (timer) {
    clearTimeout(timer);
    runningPollTimers.delete(scopeKey);
  }
}

function clearAllRunningPolls() {
  for (const timer of runningPollTimers.values()) clearTimeout(timer);
  runningPollTimers.clear();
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
    restartingByKey: {},
    activeListenersByScope: {},
    presetsByAgent: {},
    rememberedRefFilesByKey: {},
    headChangeNotice: null,
    headChangeSeq: 0,
    sessionBatchNotice: null,
    sessionBatchNoticeSeq: 0,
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

    getPresetsState(agentId) {
      if (!agentId) return { presets: [], lastUsedModels: [], loaded: false, loading: false };
      return this.presetsByAgent[agentId] || { presets: [], lastUsedModels: [], loaded: false, loading: false };
    },

    getRememberedRefFiles(agentId, creationId, bindingRevision) {
      if (!agentId || !creationId || !bindingRevision) return [];
      return this.rememberedRefFilesByKey[docVersionPrefsKey(agentId, creationId, bindingRevision)] || [];
    },

    async loadPresets(agentId, creationId = '', bindingRevision = '') {
      if (!agentId) return null;
      requireEnhancedVersions(agentId);
      const creationsStore = useCreationsStore();
      const gen = versionStoreGen;
      const prev = this.presetsByAgent[agentId] || { presets: [], lastUsedModels: [], loaded: false, loading: false };
      this.presetsByAgent[agentId] = { ...prev, loading: true };
      try {
        const res = await creationsStore.request(agentId, 'list_doc_version_presets', {
          ...(creationId ? { creationId } : {}),
          ...(bindingRevision ? { expectedBindingRevision: bindingRevision } : {}),
        });
        if (gen !== versionStoreGen) return null;
        this.presetsByAgent[agentId] = {
          presets: Array.isArray(res?.presets) ? res.presets : [],
          lastUsedModels: Array.isArray(res?.lastUsedModels) ? res.lastUsedModels : [],
          loaded: true,
          loading: false,
        };
        if (creationId && bindingRevision && Array.isArray(res?.rememberedRefFiles)) {
          this.rememberedRefFilesByKey[docVersionPrefsKey(agentId, creationId, bindingRevision)] = res.rememberedRefFiles;
        }
        return res;
      } catch (err) {
        if (gen === versionStoreGen && this.presetsByAgent[agentId]) {
          this.presetsByAgent[agentId] = { ...this.presetsByAgent[agentId], loading: false };
        }
        throw err;
      }
    },

    async savePreset(agentId, { presetId = '', name, models = [], isDefault = false } = {}) {
      if (!agentId) return null;
      requireEnhancedVersions(agentId);
      const creationsStore = useCreationsStore();
      const gen = versionStoreGen;
      const res = await creationsStore.request(agentId, 'save_doc_version_preset', {
        ...(presetId ? { presetId } : {}),
        name,
        models,
        isDefault: Boolean(isDefault),
      });
      if (gen !== versionStoreGen) return res;
      if (res?.preset) {
        const prev = this.presetsByAgent[agentId] || { presets: [], lastUsedModels: [], loaded: true, loading: false };
        let list = prev.presets.slice();
        if (res.preset.isDefault) {
          list = list.map(p => (p.id === res.preset.id ? p : { ...p, isDefault: false }));
        }
        const idx = list.findIndex(p => p.id === res.preset.id);
        if (idx >= 0) list[idx] = res.preset;
        else list.unshift(res.preset);
        list.sort((a, b) => Number(Boolean(b.isDefault)) - Number(Boolean(a.isDefault))
          || String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
        this.presetsByAgent[agentId] = { ...prev, presets: list, loaded: true };
      }
      return res;
    },

    async deletePreset(agentId, presetId) {
      if (!agentId || !presetId) return null;
      requireEnhancedVersions(agentId);
      const creationsStore = useCreationsStore();
      const gen = versionStoreGen;
      const res = await creationsStore.request(agentId, 'delete_doc_version_preset', { presetId });
      if (gen !== versionStoreGen) return res;
      const prev = this.presetsByAgent[agentId];
      if (prev) {
        this.presetsByAgent[agentId] = {
          ...prev,
          presets: prev.presets.filter(p => p.id !== presetId),
        };
      }
      return res;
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

    _ensureRunningPoll(scope) {
      if (!scope?.agentId || !scope?.creationId || !scope?.bindingRevision || !scope?.filePath) return;
      const scopeKey = docVersionsScopeKey(scope.agentId, scope.creationId, scope.bindingRevision, scope.filePath);
      if (runningPollTimers.has(scopeKey)) return;
      const gen = versionStoreGen;
      const timer = setTimeout(() => {
        runningPollTimers.delete(scopeKey);
        if (gen !== versionStoreGen) return;
        const bucket = this.bucketsByKey[scopeKey];
        if (!bucket?.versions?.some(v => v?.status === 'running')) return;
        // Silent background reconciliation only — NEVER marks a long-thinking model timed out!
        void this.loadVersions(scope.agentId, scope.creationId, scope.bindingRevision, scope.filePath).catch(() => {
          if (gen === versionStoreGen && this.bucketsByKey[scopeKey]?.versions?.some(v => v?.status === 'running')) {
            this._ensureRunningPoll(scope);
          }
        });
      }, this.bucketsByKey[scopeKey]?.hasStreamSnapshots && this.activeListenersByScope[scopeKey]
        ? LIVE_SNAPSHOT_POLL_MS : RUNNING_POLL_MS);
      runningPollTimers.set(scopeKey, timer);
    },

    async loadVersions(agentId, creationId, bindingRevision, filePath, { cursor = null, append = false, checkApplyId = '' } = {}) {
      if (!agentId || !creationId || !bindingRevision || !filePath) return null;
      const creationsStore = useCreationsStore();
      const gen = versionStoreGen;
      const key = docVersionsScopeKey(agentId, creationId, bindingRevision, filePath);
      const bucket = this._ensureBucket(key);
      const requestSeq = (bucket.requestSeq || 0) + 1;
      bucket.requestSeq = requestSeq;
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
        if (requestSeq !== bucket.requestSeq) return res;
        const incoming = Array.isArray(res?.versions) ? res.versions : [];
        const merged = append ? [...bucket.versions] : [];
        const liveSnapshots = new Map((Array.isArray(res?.streams) ? res.streams : [])
          .filter(stream => typeof stream?.versionId === 'string').map(stream => [stream.versionId, stream]));
        bucket.hasStreamSnapshots = Array.isArray(res?.streams);
        for (const item of incoming) {
          if (!item?.id) continue;
          const idx = merged.findIndex(existing => existing?.id === item.id);
          if (idx >= 0) merged[idx] = { ...merged[idx], ...item };
          else merged.push(item);
          const sKey = docVersionContentKey(agentId, creationId, bindingRevision, filePath, item.id);
          if (item.status === 'running') {
            const previous = this.streamsByKey[sKey] || emptyStream(Date.parse(item.createdAt) || Date.now());
            const snapshot = liveSnapshots.get(item.id);
            // Snapshots arrive via an authorized exact-scope RPC. They replace
            // (never append to) the live preview, and cannot undo newer deltas.
            if (snapshot && snapshot.batchId === item.batchId && typeof snapshot.text === 'string'
              && Number.isSafeInteger(snapshot.lastSeq) && snapshot.lastSeq >= previous.lastSeq) {
              this.streamsByKey[sKey] = {
                ...previous,
                text: snapshot.text,
                lastSeq: snapshot.lastSeq,
                gap: false,
                phase: snapshot.phase || previous.phase,
                continuationRound: snapshot.continuationRound ?? previous.continuationRound,
                lastEventAt: Date.now(),
              };
            } else if (!this.streamsByKey[sKey]) {
              this.streamsByKey[sKey] = previous;
            }
          } else {
            delete this.streamsByKey[sKey];
          }
        }
        bucket.versions = merged;
        if (merged.some(item => item.status === 'running')) {
          this._ensureRunningPoll({ agentId, creationId, bindingRevision, filePath });
        } else {
          clearRunningPoll(key);
          clearScopeReconcileTimer(key);
          scopeReconcileAttempts.delete(key);
        }
        bucket.nextCursor = res?.nextCursor ?? null;
        bucket.archivedCount = Number(res?.archivedCount || 0);
        bucket.loaded = true;
        bucket.revision += 1;
        return res;
      } catch (error) {
        if (gen === versionStoreGen && requestSeq === bucket.requestSeq) {
          bucket.error = error?.message || 'Failed to load versions';
        }
        throw error;
      } finally {
        if (gen === versionStoreGen && requestSeq === bucket.requestSeq) bucket.loading = false;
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
      const known = this.getBucket(agentId, creationId, expectedBindingRevision, filePath)?.versions?.find(item => item.id === versionId);
      if (!force && existing?.loaded && typeof existing.content === 'string'
        && (!known?.contentHash || existing.version?.contentHash === known.contentHash)) {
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
      const enhanced = supportsCreationDocVersions(useChatStore(), agentId, { enhanced: true });
      const usesEnhancedInput = options.referenceFiles?.length || options.referenceAttachments?.length
        || options.useRememberedReferences === true || options.selectionText || options.presetName;
      if (!enhanced && usesEnhancedInput) requireEnhancedVersions(agentId);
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
          ...(options.selectionText ? { selectionText: options.selectionText } : {}),
          ...(options.outline !== undefined ? { outline: options.outline } : {}),
          ...(options.extraContext ? { extraContext: options.extraContext } : {}),
          ...(enhanced && Array.isArray(options.referenceFiles) ? { referenceFiles: options.referenceFiles } : {}),
          ...(Array.isArray(options.referenceAttachments) && options.referenceAttachments.length > 0
            ? { referenceAttachments: options.referenceAttachments } : {}),
          ...(enhanced && options.useRememberedReferences !== undefined ? { useRememberedReferences: Boolean(options.useRememberedReferences) } : {}),
          ...(options.presetName ? { presetName: options.presetName } : {}),
          models: options.models || [],
          ...(options.locale ? { locale: options.locale } : {}),
          ...(options.category ? { category: options.category } : {}),
        });
        if (gen !== versionStoreGen) return res;
        const bKey = docVersionsScopeKey(agentId, creationId, bindingRevision, filePath);
        const bucket = this._ensureBucket(bKey);
        const nowTs = Date.now();
        let hasRunning = false;
        for (const item of Array.isArray(res?.versions) ? res.versions : []) {
          bucket.versions = upsertVersionMeta(bucket.versions, item);
          if (item.status === 'running') {
            hasRunning = true;
            const sKey = docVersionContentKey(agentId, creationId, bindingRevision, filePath, item.id);
            if (!this.streamsByKey[sKey]) {
              this.streamsByKey[sKey] = {
                text: '',
                lastSeq: 0,
                gap: false,
                phase: 'thinking',
                continuationRound: 0,
                startedAt: nowTs,
                lastEventAt: nowTs,
              };
            }
          }
        }
        if (hasRunning) {
          this._ensureRunningPoll({ agentId, creationId, bindingRevision, filePath });
        }
        // Keep cached last-used models and remembered reference files synchronized
        if (Array.isArray(options.models) && options.models.length > 0) {
          const prevPresets = this.presetsByAgent[agentId] || { presets: [], lastUsedModels: [], loaded: false, loading: false };
          this.presetsByAgent[agentId] = { ...prevPresets, lastUsedModels: options.models.slice() };
        }
        if (enhanced && Array.isArray(options.referenceFiles)) {
          this.rememberedRefFilesByKey[docVersionPrefsKey(agentId, creationId, bindingRevision)] = options.referenceFiles.slice();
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

    async continueVersion(agentId, creationId, bindingRevision, filePath, versionId, { locale } = {}) {
      requireEnhancedVersions(agentId);
      const gen = versionStoreGen;
      const scope = { agentId, creationId, bindingRevision, filePath };
      const bKey = docVersionsScopeKey(agentId, creationId, bindingRevision, filePath);
      const sKey = docVersionContentKey(agentId, creationId, bindingRevision, filePath, versionId);
      if (this.restartingByKey[sKey]) return null;
      const batchId = randomClientId('vbatch');
      const batchKey = `${bKey}${KEY_SEP}${batchId}`;
      const bucket = this._ensureBucket(bKey);
      this.restartingByKey[sKey] = true;
      this.registeredBatches[batchKey] = { ...scope, batchId, createdAt: Date.now() };
      try {
        const res = await useCreationsStore().request(agentId, 'continue_doc_version', {
          creationId, expectedBindingRevision: bindingRevision, filePath, versionId, batchId,
          ...(locale ? { locale } : {}),
        });
        if (gen !== versionStoreGen) return null;
        // Retry creates an immutable descendant, not a fourth slot. The
        // response can point at an already-running descendant from another tab.
        const item = res?.versions?.find(candidate => candidate.sourceVersionId === versionId && candidate.batchId === res.batchId);
        if (!item) throw new Error('Agent did not resume the requested document version');
        if (!bucket.versions.some(existing => existing.id === item.id)) {
          bucket.versions = upsertVersionMeta(bucket.versions, item);
          bucket.revision += 1;
        }
        if (item.status === 'running') this._ensureRunningPoll(scope);
        bucket.loaded = true;
        return res;
      } catch (error) {
        if (gen === versionStoreGen) this._scheduleScopeReconcile(scope, { resetAttempts: true });
        throw error;
      } finally {
        if (gen === versionStoreGen) {
          delete this.restartingByKey[sKey];
          delete this.registeredBatches[batchKey];
        }
      }
    },

    async cancelVersion(agentId, creationId, bindingRevision, filePath, versionId) {
      if (!agentId || !versionId) return null;
      const creationsStore = useCreationsStore();
      if (!supportsCreationDocVersions(useChatStore(), agentId, { enhanced: true })) {
        return creationsStore.cancelAiJob(agentId, versionId);
      }
      return creationsStore.request(agentId, 'cancel_doc_version', {
        creationId, expectedBindingRevision: bindingRevision, filePath, versionId,
      });
    },

    async cancelBatch(agentId, creationId, bindingRevision, filePath, versionIds) {
      const ids = Array.isArray(versionIds) ? versionIds.filter(Boolean).slice(0, 4) : [];
      return Promise.allSettled(ids.map(id => this.cancelVersion(agentId, creationId, bindingRevision, filePath, id)));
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
        const sKey = docVersionContentKey(agentId, creationId, bindingRevision, filePath, versionId);
        const version = bucket?.versions?.find(v => v?.id === versionId);
        if (version?.batchId && version.batchId !== batchId) return;
        if (version ? version.status !== 'running' : (!batchKey || !this.registeredBatches[batchKey])) return;
        const nowTs = Date.now();
        const prev = this.streamsByKey[sKey] || emptyStream(nowTs);
        if (seq <= prev.lastSeq) return; // Ignore duplicate or reordered frames.
        const gap = prev.gap || seq !== prev.lastSeq + 1;
        const nextPhase = typeof payload.phase === 'string' && payload.phase
          ? payload.phase
          : (delta ? 'streaming' : prev.phase);
        const nextContRound = Number.isInteger(payload.continuationRound)
          ? payload.continuationRound
          : prev.continuationRound;
        this.streamsByKey[sKey] = {
          ...prev,
          text: gap ? prev.text : `${prev.text}${delta}`,
          lastSeq: seq,
          gap,
          phase: nextPhase,
          continuationRound: nextContRound,
          startedAt: prev.startedAt || nowTs,
          lastEventAt: nowTs,
        };
        this._ensureRunningPoll({ agentId, creationId, bindingRevision, filePath });
        return;
      }

      if (eventType === 'doc_versions_changed') {
        const bKey = docVersionsScopeKey(agentId, creationId, bindingRevision, filePath);
        const scope = { agentId, creationId, bindingRevision, filePath };
        if (payload.action === 'batch_started' && payload.batchId) {
          const batchKey = `${agentId}${KEY_SEP}${creationId}${KEY_SEP}${bindingRevision}${KEY_SEP}${filePath}${KEY_SEP}${payload.batchId}`;
          if (!this.registeredBatches[batchKey]) {
            this.registeredBatches[batchKey] = {
              agentId,
              creationId,
              bindingRevision,
              filePath,
              batchId: payload.batchId,
              createdAt: Date.now(),
            };
          }
          if (payload.triggeredBy === 'session') {
            this.sessionBatchNoticeSeq += 1;
            this.sessionBatchNotice = {
              seq: this.sessionBatchNoticeSeq,
              agentId,
              creationId,
              bindingRevision,
              filePath,
              batchId: payload.reviewBatchId || payload.batchId,
              mode: payload.mode || 'rewrite_doc',
              versionCount: Number(payload.versionCount) || 0,
              models: Array.isArray(payload.models) ? payload.models : [],
              ts: Date.now(),
            };
            void this.loadVersions(agentId, creationId, bindingRevision, filePath).catch(() => {
              this._scheduleScopeReconcile(scope, { resetAttempts: true });
            });
          }
        }
        if (payload.versionId && payload.action === 'settled') {
          const sKey = docVersionContentKey(agentId, creationId, bindingRevision, filePath, payload.versionId);
          delete this.streamsByKey[sKey];
          const bucket = this.bucketsByKey[bKey];
          if (bucket && typeof payload.status === 'string' && payload.status && payload.status !== 'running') {
            const idx = bucket.versions.findIndex(v => v?.id === payload.versionId);
            if (idx >= 0) {
              const next = bucket.versions.slice();
              next[idx] = {
                ...next[idx],
                status: payload.status,
                ...(typeof payload.incomplete === 'boolean' ? { incomplete: payload.incomplete } : {}),
              };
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

    requestFocusBatch({ agentId = '', creationId = '', bindingRevision = '', filePath = '', batchId = '', versionCount = 2, mode = 'rewrite_doc' } = {}) {
      if (!creationId || !filePath || !batchId) return;
      this.sessionBatchNoticeSeq += 1;
      this.sessionBatchNotice = {
        seq: this.sessionBatchNoticeSeq,
        agentId,
        creationId,
        bindingRevision,
        filePath,
        batchId,
        mode,
        versionCount,
        models: [],
        ts: Date.now(),
      };
    },

    reconcileAfterReconnect(agentId = null) {
      const gen = versionStoreGen;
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
        const scopeKey = docVersionsScopeKey(scope.agentId, scope.creationId, scope.bindingRevision, scope.filePath);
        clearRunningPoll(scopeKey);
        tasks.push(
          this.loadVersions(scope.agentId, scope.creationId, scope.bindingRevision, scope.filePath).catch(() => {
            if (gen === versionStoreGen) this._scheduleScopeReconcile(scope, { resetAttempts: true });
          }),
        );
      }
      return Promise.all(tasks);
    },

    clearAll() {
      versionStoreGen += 1;
      clearAllRunningPolls();
      clearAllScopeReconcileTimers();
      this.bucketsByKey = {};
      this.archivedByKey = {};
      this.contentsByKey = {};
      this.streamsByKey = {};
      this.registeredBatches = {};
      this.restartingByKey = {};
      this.activeListenersByScope = {};
      this.presetsByAgent = {};
      this.rememberedRefFilesByKey = {};
      this.headChangeNotice = null;
      this.sessionBatchNotice = null;
    },
  },
});
