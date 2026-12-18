/**
 * Cosmic Web Store — Pinia store for Yeaft Cosmos Intelligence Web (Web Band).
 *
 * Manages domain constellations, 3D semantic graph payload, clustered intelligence feed,
 * in-app clean article reader, AI brief / daily star briefing, user preferences, and
 * 3D pulse signaling (`lastPulseEvent`).
 *
 * Uses standard `fetch('/api/cosmic-web/...')` (automatically authenticated via `installAuthFetch()`),
 * with generation fencing and per-channel `AbortController` to ignore stale/aborted responses.
 */

import { getLocale } from '../utils/i18n.js';

const { defineStore } = Pinia;

const FEED_PAGE_SIZE = 30;
const INTELLIGENCE_API = '/api/cosmic-web/intelligence';
const INTELLIGENCE_PERIODS = ['day', 'week', 'month'];
const DRAWER_WIDTH_STORAGE_KEY = 'yeaft-cosmos-web-drawer-width-v1';
const DRAWER_WIDTH_DEFAULT = 480;
const DRAWER_WIDTH_MIN = 360;
const DRAWER_WIDTH_MAX = 960;

function clampDrawerWidth(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return DRAWER_WIDTH_DEFAULT;
  return Math.max(DRAWER_WIDTH_MIN, Math.min(DRAWER_WIDTH_MAX, Math.round(n)));
}

function loadPersistedDrawerWidth() {
  try {
    if (typeof localStorage === 'undefined') return DRAWER_WIDTH_DEFAULT;
    const raw = localStorage.getItem(DRAWER_WIDTH_STORAGE_KEY);
    if (!raw) return DRAWER_WIDTH_DEFAULT;
    return clampDrawerWidth(raw);
  } catch {
    return DRAWER_WIDTH_DEFAULT;
  }
}

function savePersistedDrawerWidth(val) {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(DRAWER_WIDTH_STORAGE_KEY, String(clampDrawerWidth(val)));
  } catch { /* ignore storage errors */ }
}

let storeGeneration = 0;
let pulseSeq = 0;
let bandSessionSeq = 0;
let graphMutationEpoch = 0;
let graphRequestStartedSeq = 0;
let pendingMutationSeq = 0;
let clusterMutationEpoch = 0;
let graphStatsNeedsReconcile = false;
let readerSessionToken = 0;
let deferredBriefSeq = 0;
let deferredFollowUpSeq = 0;
let deferredArticleSeq = 0;
let articleLoadingOwner = 0;
let aiBriefLoadingOwner = 0;
let bootstrapInflight = null;
let feedRetryInflight = null;
let activeReaderReconcile = null;
let autoBriefTimer = null;
const channelControllers = new Map();
const channelSeq = new Map();
const mutationControllers = new Set();
const intelligenceReadRequests = new Map();
// Per-(clusterId, field) state machine: tracks confirmed baseline, latest desired intent,
// in-flight burst count, and highest-seq acknowledgment so reverse-order acks, double rejections,
// and mid-burst GET refreshes always reflect the effective intent without resurrecting stale writes.
const clusterFieldStates = new Map();
// Recently settled field values keyed by `${clusterId}:${field}` with monotonic epoch so
// a GET started BEFORE a write settled cannot clobber the just-settled state on late arrival.
const settledFieldEpochs = new Map();

function hasActiveClusterFieldMutations() {
  return clusterFieldStates.size > 0;
}

function recordSettledFieldOverride(clusterId, field, value) {
  clusterMutationEpoch += 1;
  settledFieldEpochs.set(`${clusterId}:${field}`, {
    clusterId,
    field,
    value,
    epoch: clusterMutationEpoch,
  });
  if (settledFieldEpochs.size > 200) {
    const oldestKey = settledFieldEpochs.keys().next().value;
    if (oldestKey !== undefined) settledFieldEpochs.delete(oldestKey);
  }
}

function collectEffectiveFieldOverlays(reqStartEpoch = clusterMutationEpoch) {
  if (!clusterFieldStates.size && !settledFieldEpochs.size) return null;
  const mergedByCluster = new Map();
  // 1) Apply any writes that settled AFTER this request started.
  for (const settled of settledFieldEpochs.values()) {
    if (settled.epoch <= reqStartEpoch) continue;
    const prev = mergedByCluster.get(settled.clusterId) || {};
    prev[settled.field] = settled.value;
    mergedByCluster.set(settled.clusterId, prev);
  }
  // 2) Active in-flight per-field desired intents take highest precedence (even while superseded requests drain).
  for (const state of clusterFieldStates.values()) {
    const prev = mergedByCluster.get(state.clusterId) || {};
    prev[state.field] = state.desiredValue;
    mergedByCluster.set(state.clusterId, prev);
  }
  return mergedByCluster.size ? mergedByCluster : null;
}

function mergeGraphStatsPreservingPending(currentStats, incomingStats, reqStartEpoch = clusterMutationEpoch) {
  if (!incomingStats) return { stats: currentStats, suppressed: false };
  let holdUnread = false;
  let holdBookmarked = false;
  let holdMuteRelated = false;
  for (const st of clusterFieldStates.values()) {
    if (st.field === 'unread') holdUnread = true;
    if (st.field === 'bookmarked') holdBookmarked = true;
    if (st.field === 'muted') holdMuteRelated = true;
  }
  for (const settled of settledFieldEpochs.values()) {
    if (settled.epoch <= reqStartEpoch) continue;
    if (settled.field === 'unread') holdUnread = true;
    if (settled.field === 'bookmarked') holdBookmarked = true;
    if (settled.field === 'muted') holdMuteRelated = true;
  }
  if (!holdUnread && !holdBookmarked && !holdMuteRelated) {
    return { stats: { ...currentStats, ...incomingStats }, suppressed: false };
  }
  const merged = { ...currentStats };
  let suppressed = false;
  for (const [k, v] of Object.entries(incomingStats)) {
    const isHeld = (k === 'unreadCount' && (holdUnread || holdMuteRelated))
      || (k === 'bookmarkedCount' && holdBookmarked)
      || ((k === 'totalClusters' || k === 'watchHitCount') && holdMuteRelated);
    if (isHeld) {
      suppressed = true;
    } else {
      merged[k] = v;
    }
  }
  return { stats: merged, suppressed };
}

function applyPendingMutationsToFeedItems(items, reqStartEpoch = clusterMutationEpoch) {
  if (!Array.isArray(items) || !items.length) return items;
  const mergedByCluster = collectEffectiveFieldOverlays(reqStartEpoch);
  if (!mergedByCluster) return items;
  const out = [];
  for (const it of items) {
    if (!it) continue;
    const mut = mergedByCluster.get(it.id);
    if (!mut) {
      out.push(it);
      continue;
    }
    if (mut.muted === true) continue;
    out.push({
      ...it,
      ...(mut.unread !== undefined ? { unread: mut.unread, isRead: !mut.unread } : {}),
      ...(mut.bookmarked !== undefined ? { bookmarked: mut.bookmarked, isBookmarked: mut.bookmarked } : {}),
    });
  }
  return out;
}

function applyPendingMutationsToGraph(graph, scopeKey, reqStartEpoch = clusterMutationEpoch) {
  if (!graph || !Array.isArray(graph.nodes)) return graph;
  const mergedByCluster = collectEffectiveFieldOverlays(reqStartEpoch);
  if (!mergedByCluster) return graph;
  const isUnreadScope = typeof scopeKey === 'string' && scopeKey.startsWith('unread::');
  const isBookmarkedScope = typeof scopeKey === 'string' && scopeKey.startsWith('bookmarked::');
  const removedNodeIds = new Set();
  const nextNodes = [];
  for (const n of graph.nodes) {
    if (!n) continue;
    const cid = n.clusterId || (typeof n.id === 'string' && n.id.startsWith('cluster:') ? n.id.slice(8) : n.id);
    const mut = mergedByCluster.get(cid);
    if (!mut) {
      nextNodes.push(n);
      continue;
    }
    if (mut.muted === true || (isUnreadScope && mut.unread === false) || (isBookmarkedScope && mut.bookmarked === false)) {
      removedNodeIds.add(n.id || `cluster:${cid}`);
      continue;
    }
    nextNodes.push({
      ...n,
      ...(mut.unread !== undefined ? { unread: mut.unread } : {}),
      ...(mut.bookmarked !== undefined ? { bookmarked: mut.bookmarked } : {}),
    });
  }
  if (!removedNodeIds.size) {
    return { ...graph, nodes: nextNodes };
  }
  const nextEdges = Array.isArray(graph.edges)
    ? graph.edges.filter(
      (e) => e && !removedNodeIds.has(e.source) && !removedNodeIds.has(e.target) && !removedNodeIds.has(e.from) && !removedNodeIds.has(e.to),
    )
    : [];
  return { ...graph, nodes: nextNodes, edges: nextEdges };
}

function clearAutoBriefTimer() {
  if (autoBriefTimer !== null) {
    clearTimeout(autoBriefTimer);
    autoBriefTimer = null;
  }
}

function defaultPrefs() {
  return {
    onboarded: false,
    enabledDomains: ['ai', 'tech', 'finance', 'product', 'sports'],
    disabledSources: [],
    customDomains: [],
    watchKeywords: [],
    muteKeywords: [],
    preferredAgentId: '',
    defaultPerspective: 'balanced',
    autoRefreshMinutes: 15,
  };
}

function defaultStats() {
  return {
    totalClusters: 0,
    unreadCount: 0,
    bookmarkedCount: 0,
    watchHitCount: 0,
    lastSyncedAt: null,
    sourcesHealthy: 0,
    sourcesTotal: 0,
  };
}

function normalizePrefs(raw) {
  const base = defaultPrefs();
  if (!raw || typeof raw !== 'object') return base;
  return {
    onboarded: typeof raw.onboarded === 'boolean' ? raw.onboarded : base.onboarded,
    enabledDomains: Array.isArray(raw.enabledDomains)
      ? raw.enabledDomains
      : (Array.isArray(raw.enabledDomainIds) ? raw.enabledDomainIds : base.enabledDomains),
    disabledSources: Array.isArray(raw.disabledSources) ? raw.disabledSources : base.disabledSources,
    customDomains: Array.isArray(raw.customDomains) ? raw.customDomains : base.customDomains,
    watchKeywords: Array.isArray(raw.watchKeywords) ? raw.watchKeywords : base.watchKeywords,
    muteKeywords: Array.isArray(raw.muteKeywords) ? raw.muteKeywords : base.muteKeywords,
    preferredAgentId: typeof raw.preferredAgentId === 'string' ? raw.preferredAgentId : base.preferredAgentId,
    defaultPerspective: typeof raw.defaultPerspective === 'string' ? raw.defaultPerspective : base.defaultPerspective,
    autoRefreshMinutes: Number.isInteger(raw.autoRefreshMinutes) ? raw.autoRefreshMinutes : base.autoRefreshMinutes,
  };
}

function claimArticleLoading(store) {
  articleLoadingOwner += 1;
  store.articleLoading = true;
  return articleLoadingOwner;
}

function releaseArticleLoading(store, owner) {
  if (owner !== null && articleLoadingOwner === owner) {
    store.articleLoading = false;
  }
}

function clearArticleLoading(store) {
  articleLoadingOwner += 1;
  store.articleLoading = false;
}

function claimAiBriefLoading(store) {
  aiBriefLoadingOwner += 1;
  store.aiBriefLoading = true;
  return aiBriefLoadingOwner;
}

function releaseAiBriefLoading(store, owner) {
  if (owner !== null && aiBriefLoadingOwner === owner) {
    store.aiBriefLoading = false;
  }
}

function clearAiBriefLoading(store) {
  aiBriefLoadingOwner += 1;
  store.aiBriefLoading = false;
}

function invalidateChannel(channel) {
  const prev = channelControllers.get(channel);
  if (prev) {
    try { prev.abort(); } catch { /* ignore */ }
    channelControllers.delete(channel);
  }
  channelSeq.set(channel, (channelSeq.get(channel) || 0) + 1);
}

function nextChannelRequest(channel) {
  const prev = channelControllers.get(channel);
  if (prev) {
    try { prev.abort(); } catch { /* ignore */ }
  }
  const controller = new AbortController();
  channelControllers.set(channel, controller);
  const seq = (channelSeq.get(channel) || 0) + 1;
  channelSeq.set(channel, seq);
  const gen = storeGeneration;
  return {
    controller,
    seq,
    gen,
    release() {
      if (channelControllers.get(channel) === controller) {
        channelControllers.delete(channel);
      }
    },
  };
}

function isStaleRequest(channel, seq, gen) {
  return gen !== storeGeneration || channelSeq.get(channel) !== seq;
}

function createMutationRequest() {
  const controller = new AbortController();
  mutationControllers.add(controller);
  const gen = storeGeneration;
  return {
    controller,
    gen,
    release() {
      mutationControllers.delete(controller);
    },
  };
}

function abortAllChannels() {
  for (const ch of channelSeq.keys()) {
    channelSeq.set(ch, (channelSeq.get(ch) || 0) + 1);
  }
  for (const ctrl of channelControllers.values()) {
    try { ctrl.abort(); } catch { /* ignore */ }
  }
  channelControllers.clear();
  for (const ctrl of mutationControllers.values()) {
    try { ctrl.abort(); } catch { /* ignore */ }
  }
  mutationControllers.clear();
}

function currentUiLanguage() {
  return getLocale() === 'en' ? 'en' : 'zh-CN';
}

async function apiJson(url, options = {}) {
  const res = await fetch(url, {
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
    ...options,
  });
  let payload = null;
  const contentType = res.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    payload = await res.json().catch(() => null);
  } else {
    const text = await res.text().catch(() => '');
    payload = text ? { message: text } : null;
  }
  if (!res.ok) {
    const msg = payload?.error || payload?.message || `HTTP ${res.status}`;
    const err = new Error(msg);
    err.status = res.status;
    err.payload = payload;
    throw err;
  }
  return payload || {};
}

function isAbortError(err) {
  return Boolean(err && (err.name === 'AbortError' || err.code === 20));
}

function buildFeedScopeKey(activeDomain, sortMode, searchQuery) {
  return `${activeDomain || 'all'}::${sortMode || 'heat'}::${String(searchQuery || '').trim()}`;
}

function buildGraphScopeKey(activeDomain, searchQuery) {
  const q = String(searchQuery || '').trim();
  return q ? `${activeDomain || 'all'}::${q}` : '';
}

export const useCosmicWebStore = defineStore('cosmicWeb', {
  state: () => ({
    bootstrapped: false,
    loading: false,
    refreshing: false,
    error: null,

    prefs: defaultPrefs(),
    domains: [],
    graph: null,
    graphLoading: false,
    graphError: null,
    appliedGraphScopeKey: null,
    graphStaleOnReentry: false,
    stats: defaultStats(),
    capableAgents: [],

    feedItems: [],
    feedTotal: 0,
    feedHasMore: false,
    feedLoading: false,
    feedLoaded: false,
    appliedFeedScopeKey: null,
    feedQueryRev: 0,

    activeDomain: 'all',
    searchQuery: '',
    sortMode: 'heat', // 'heat' | 'latest'

    activeInWebBand: false,
    staleOnReentry: false,

    hoveredClusterId: null,
    cursorClusterId: null,
    selectedClusterId: null,
    readerClusterId: null,
    readerItemId: null,
    sourceSelectionRev: 0,
    explicitSourceSwitchRev: 0,
    focusedDomainId: null,

    activeClusterDetail: null,
    detailLoading: false,

    readerOpen: false,
    readerExpanded: false,
    readerTab: 'article', // 'article' (default clean original text + inline images) | 'ai' (on-demand AI deep brief)

    articleLoading: false,
    articleData: null,
    articleError: null,
    cleanArticleOpen: false,
    readerSelectionMode: 'default',
    activeArticleUrl: null,
    activeArticleItemId: null,
    resolvedSourceItemId: null,
    unpinnedSourceWork: false,

    aiBriefLoading: false,
    aiBriefData: null,
    aiBriefSourceItemId: null,
    aiBriefError: null,

    followUpThread: [],
    followUpLoading: false,
    followUpError: null,
    lastFailedFollowUp: null,

    lightboxMedia: null,
    radarScanningDomainId: null,

    dailyBriefingOpen: false,
    dailyBriefingLoading: false,
    dailyBriefingData: null,
    dailyBriefingError: null,
    dailyBriefingLegacy: false,

    intelligenceArchive: null,
    intelligenceOpenRevision: 0,
    intelligenceLoading: false,
    intelligenceArchiveError: null,
    intelligencePeriod: 'day',
    intelligenceIssueId: null,
    intelligenceIssue: null,
    intelligenceIssueLoading: false,
    intelligenceIssueError: null,
    intelligenceAction: null,
    intelligenceActionError: null,
    intelligenceReadError: null,
    intelligenceSignals: [],
    intelligenceLink: null,

    prefsModalOpen: false,
    drawerCollapsed: false,
    drawerWidth: loadPersistedDrawerWidth(),

    lastPulseEvent: null,
  }),

  getters: {
    currentFeedScopeKey(state) {
      return buildFeedScopeKey(state.activeDomain, state.sortMode, state.searchQuery);
    },

    currentGraphScopeKey(state) {
      return buildGraphScopeKey(state.activeDomain, state.searchQuery);
    },

    isFeedScopeStale(state) {
      const current = buildFeedScopeKey(state.activeDomain, state.sortMode, state.searchQuery);
      if (state.appliedFeedScopeKey !== null) {
        return state.appliedFeedScopeKey !== current;
      }
      return Boolean(state.feedLoading || state.error);
    },

    isGraphScopeStale(state) {
      const current = buildGraphScopeKey(state.activeDomain, state.searchQuery);
      if (state.graphError) return true;
      return state.appliedGraphScopeKey !== null && state.appliedGraphScopeKey !== current;
    },

    visibleGraph(state) {
      if (!state.graph) return null;
      const current = buildGraphScopeKey(state.activeDomain, state.searchQuery);
      const stale = Boolean(
        state.graphError
        || (state.appliedGraphScopeKey !== null && state.appliedGraphScopeKey !== current),
      );
      if (!stale) return state.graph;
      // Retain domain constellation hubs while hiding mismatched cluster stars so
      // previous-search nodes can never stay visible or clickable after scope change/error.
      return {
        ...state.graph,
        nodes: [],
        edges: [],
      };
    },

    enabledDomainList(state) {
      const enabledSet = new Set(Array.isArray(state.prefs?.enabledDomains) ? state.prefs.enabledDomains : []);
      const builtIn = (state.domains || []).filter((d) => d && !d.isCustom && enabledSet.has(d.id));
      const custom = (state.prefs?.customDomains || [])
        .filter((c) => c && c.enabled !== false)
        .map((c) => ({
          id: c.id,
          labelZh: c.name || c.labelZh || c.id,
          labelEn: c.name || c.labelEn || c.id,
          colorToken: c.colorToken || 'violet',
          isCustom: true,
          aiRadar: Boolean(c.aiRadar),
          unreadCount: Number(state.domains?.find((d) => d.id === c.id)?.unreadCount || 0),
          itemCount: Number(state.domains?.find((d) => d.id === c.id)?.itemCount || 0),
          sources: Array.isArray(c.rssUrls) ? c.rssUrls : [],
        }));
      return [...builtIn, ...custom];
    },

    activeClusterSummary(state) {
      const targetId = state.readerClusterId || (!state.readerOpen ? state.selectedClusterId : null);
      if (!targetId) return null;
      return state.feedItems.find((item) => item && item.id === targetId) || null;
    },

    activeCluster(state) {
      if (state.readerOpen && state.readerClusterId) {
        if (state.activeClusterDetail && state.activeClusterDetail.id === state.readerClusterId) {
          return state.activeClusterDetail;
        }
        return state.feedItems.find((item) => item && item.id === state.readerClusterId) || null;
      }
      return state.activeClusterDetail || this.activeClusterSummary || null;
    },

    hoveredNodeMeta(state) {
      if (!state.hoveredClusterId) return null;
      if (!this.isFeedScopeStale) {
        const fromFeed = state.feedItems.find((i) => i && i.id === state.hoveredClusterId);
        if (fromFeed) return fromFeed;
      }
      const vis = this.visibleGraph;
      const fromGraph = vis?.nodes?.find(
        (n) => n && (n.clusterId === state.hoveredClusterId || n.id === state.hoveredClusterId),
      );
      return fromGraph || null;
    },
  },

  actions: {
    emitPulse({ domainId = null, clusterId = null, count = 8 } = {}) {
      pulseSeq += 1;
      this.lastPulseEvent = { seq: pulseSeq, domainId, clusterId, count };
    },

    setDrawerWidth(width, { persist = true } = {}) {
      const clamped = clampDrawerWidth(width);
      this.drawerWidth = clamped;
      if (persist) savePersistedDrawerWidth(clamped);
    },

    resetDrawerWidth() {
      this.setDrawerWidth(DRAWER_WIDTH_DEFAULT);
    },

    openLightbox(mediaItem) {
      if (!mediaItem || (!mediaItem.proxyUrl && !mediaItem.url)) return;
      this.lightboxMedia = mediaItem;
    },

    closeLightbox() {
      this.lightboxMedia = null;
    },

    _mergeStats(incomingStats, { reqStartEpoch = clusterMutationEpoch } = {}) {
      if (!incomingStats) return false;
      const { stats: mergedStats, suppressed } = mergeGraphStatsPreservingPending(
        this.stats,
        incomingStats,
        reqStartEpoch,
      );
      this.stats = mergedStats;
      if (suppressed) graphStatsNeedsReconcile = true;
      else if (!hasActiveClusterFieldMutations()) graphStatsNeedsReconcile = false;
      return suppressed;
    },

    _commitGraph(graph, { scopeKey = '', domains = null, stats = null, invalidateFetch = false, reqStartEpoch = clusterMutationEpoch } = {}) {
      if (!graph) return false;
      if (scopeKey !== this.currentGraphScopeKey) return false;
      if (invalidateFetch) {
        invalidateChannel('graph');
        this.graphLoading = false;
      }
      this.graph = applyPendingMutationsToGraph(graph, scopeKey, reqStartEpoch);
      this.graphError = null;
      this.appliedGraphScopeKey = scopeKey;
      this.graphStaleOnReentry = false;
      if (Array.isArray(domains)) this.domains = domains;
      if (stats) this._mergeStats(stats, { reqStartEpoch });
      return true;
    },

    _removeClusterFromGraph(clusterId) {
      if (!clusterId || !this.graph || !Array.isArray(this.graph.nodes)) return false;
      const nodeId = `cluster:${clusterId}`;
      const nextNodes = this.graph.nodes.filter(
        (n) => n && n.clusterId !== clusterId && n.id !== clusterId && n.id !== nodeId,
      );
      if (nextNodes.length === this.graph.nodes.length) return false;
      const nextEdges = Array.isArray(this.graph.edges)
        ? this.graph.edges.filter(
          (e) => e && e.source !== nodeId && e.target !== nodeId && e.from !== nodeId && e.to !== nodeId,
        )
        : [];
      this.graph = { ...this.graph, nodes: nextNodes, edges: nextEdges };
      return true;
    },

    async bootstrap({ force = false } = {}) {
      if (this.bootstrapped && this.feedLoaded && !force) return;
      if (bootstrapInflight && bootstrapInflight.gen === storeGeneration && !force) {
        return bootstrapInflight.promise;
      }

      const { controller, seq, gen } = nextChannelRequest('bootstrap');
      const reqStartEpoch = clusterMutationEpoch;
      const startGraphEpoch = graphMutationEpoch;
      this.loading = true;
      this.error = null;

      const run = (async () => {
        try {
          const data = await apiJson('/api/cosmic-web/bootstrap', { signal: controller.signal });
          if (isStaleRequest('bootstrap', seq, gen)) return;

          if (data.prefs || data.preferences) {
            this.prefs = normalizePrefs(data.prefs || data.preferences);
          }
          if (Array.isArray(data.domains)) this.domains = data.domains;
          if (data.stats) {
            this._mergeStats({ ...defaultStats(), ...data.stats }, { reqStartEpoch });
          }
          if (Array.isArray(data.capableAgents)) this.capableAgents = data.capableAgents;
          const committedEmbeddedGraph = this._commitGraph(data.graph, {
            scopeKey: '',
            invalidateFetch: true,
            reqStartEpoch,
          });

          this.bootstrapped = true;
          this.loading = false;

          // If bootstrap didn't embed initial feed or search/filter/mutation overlap occurred, fetch fresh feed & graph
          const hasSearch = Boolean(this.currentGraphScopeKey);
          const overlappedMutation = startGraphEpoch !== graphMutationEpoch || (!hasActiveClusterFieldMutations() && graphStatsNeedsReconcile);
          const needGraphFetch = hasSearch || overlappedMutation || (!committedEmbeddedGraph && this.graphStaleOnReentry);
          if (Array.isArray(data.feedItems) && !hasSearch && (this.activeDomain || 'all') === 'all' && (this.sortMode || 'heat') === 'heat') {
            this.feedItems = applyPendingMutationsToFeedItems(data.feedItems, reqStartEpoch);
            this.feedTotal = Number(data.feedTotal ?? data.feedItems.length);
            this.feedHasMore = Boolean(data.feedHasMore ?? (this.feedItems.length < this.feedTotal));
            this.feedLoaded = true;
            this.appliedFeedScopeKey = this.currentFeedScopeKey;
            if (needGraphFetch) await this.fetchGraph();
          } else {
            await Promise.all([
              this.fetchFeed({ reset: true }),
              needGraphFetch ? this.fetchGraph() : Promise.resolve(),
            ]);
          }
        } catch (err) {
          if (isAbortError(err) || isStaleRequest('bootstrap', seq, gen)) return;
          this.loading = false;
          this.error = err.message || 'Failed to load Cosmic Web';
        } finally {
          if (bootstrapInflight && bootstrapInflight.promise === run) {
            bootstrapInflight = null;
          }
        }
      })();

      bootstrapInflight = { promise: run, gen };
      return run;
    },

    async fetchFeed({ reset = true } = {}) {
      if (reset) this.feedQueryRev += 1;
      const { controller, seq, gen } = nextChannelRequest('feed');
      const expectedScopeKey = this.currentFeedScopeKey;
      const capturedBandSeq = bandSessionSeq;
      const feedReqStartEpoch = clusterMutationEpoch;
      this.feedLoading = true;
      if (reset) {
        this.error = null;
        if (this.appliedFeedScopeKey !== null && this.appliedFeedScopeKey !== expectedScopeKey) {
          this.hoveredClusterId = null;
          this.cursorClusterId = null;
          if (!this.readerOpen) this.selectedClusterId = null;
        }
      }

      const offset = reset ? 0 : this.feedItems.length;
      const params = new URLSearchParams();
      params.set('limit', String(FEED_PAGE_SIZE));
      params.set('offset', String(offset));
      params.set('sort', this.sortMode || 'heat');

      if (this.activeDomain && this.activeDomain !== 'all') {
        if (this.activeDomain === 'watch') params.set('filter', 'watch');
        else if (this.activeDomain === 'bookmarked') params.set('filter', 'bookmarked');
        else if (this.activeDomain === 'unread') params.set('filter', 'unread');
        else params.set('domain', this.activeDomain);
      }
      const q = String(this.searchQuery || '').trim();
      if (q) params.set('q', q);

      try {
        const data = await apiJson(`/api/cosmic-web/feed?${params.toString()}`, {
          signal: controller.signal,
        });
        if (
          isStaleRequest('feed', seq, gen)
          || expectedScopeKey !== this.currentFeedScopeKey
          || (!reset && this.appliedFeedScopeKey !== null && this.appliedFeedScopeKey !== expectedScopeKey)
        ) {
          return { ok: false, stale: true };
        }

        const rawItems = Array.isArray(data.items) ? data.items : (Array.isArray(data.clusters) ? data.clusters : []);
        const items = applyPendingMutationsToFeedItems(rawItems, feedReqStartEpoch);
        if (reset) {
          this.feedItems = items;
        } else {
          const seen = new Set(this.feedItems.map((it) => it.id));
          const merged = this.feedItems.slice();
          for (const it of items) {
            if (it && !seen.has(it.id)) {
              seen.add(it.id);
              merged.push(it);
            }
          }
          this.feedItems = merged;
        }
        this.feedTotal = Number(data.total ?? this.feedItems.length);
        this.feedHasMore = Boolean(data.hasMore ?? (this.feedItems.length < this.feedTotal));
        this.feedLoaded = true;
        this.appliedFeedScopeKey = expectedScopeKey;
        if (data.stats) this._mergeStats(data.stats, { reqStartEpoch: feedReqStartEpoch });
        return { ok: true, stale: false, items: this.feedItems, total: this.feedTotal, bandSeq: capturedBandSeq };
      } catch (err) {
        if (isAbortError(err) || isStaleRequest('feed', seq, gen)) {
          return { ok: false, stale: true };
        }
        this.error = err.message || 'Failed to fetch feed';
        return { ok: false, stale: false, error: err };
      } finally {
        if (!isStaleRequest('feed', seq, gen)) {
          this.feedLoading = false;
        }
      }
    },

    async loadMoreFeed() {
      if (this.feedLoading || !this.feedHasMore || this.isFeedScopeStale) return;
      await this.fetchFeed({ reset: false });
    },

    async retryCurrentScope() {
      const needFeed = Boolean(this.error || this.isFeedScopeStale || !this.feedLoaded);
      const needGraph = Boolean(this.graphError || this.isGraphScopeStale || !this.graph);
      await Promise.all([
        needFeed ? this.fetchFeed({ reset: true }) : Promise.resolve(),
        needGraph ? this.fetchGraph() : Promise.resolve(),
      ]);
    },

    async fetchGraph() {
      const { controller, seq, gen } = nextChannelRequest('graph');
      graphRequestStartedSeq += 1;
      const expectedScopeKey = this.currentGraphScopeKey;
      const capturedBandSeq = bandSessionSeq;
      const startEpoch = graphMutationEpoch;
      const graphReqStartEpoch = clusterMutationEpoch;
      this.graphLoading = true;
      this.graphError = null;
      const params = new URLSearchParams();
      const q = String(this.searchQuery || '').trim();
      if (q) {
        params.set('q', q);
        if (this.activeDomain && this.activeDomain !== 'all') {
          if (this.activeDomain === 'watch') params.set('filter', 'watch');
          else if (this.activeDomain === 'bookmarked') params.set('filter', 'bookmarked');
          else if (this.activeDomain === 'unread') params.set('filter', 'unread');
          else params.set('domain', this.activeDomain);
        }
      }
      const qs = params.toString();
      try {
        const data = await apiJson(qs ? `/api/cosmic-web/graph?${qs}` : '/api/cosmic-web/graph', {
          signal: controller.signal,
        });
        if (
          isStaleRequest('graph', seq, gen)
          || expectedScopeKey !== this.currentGraphScopeKey
          || startEpoch !== graphMutationEpoch
        ) {
          return { ok: false, stale: true };
        }
        const committed = this._commitGraph(data.graph || data, {
          scopeKey: expectedScopeKey,
          domains: data.domains,
          stats: data.stats,
          reqStartEpoch: graphReqStartEpoch,
        });
        return { ok: committed, stale: !committed, bandSeq: capturedBandSeq };
      } catch (err) {
        if (isAbortError(err) || isStaleRequest('graph', seq, gen)) {
          return { ok: false, stale: true };
        }
        this.graphError = err.message || 'Failed to sync Cosmic Web graph';
        return { ok: false, stale: false, error: err };
      } finally {
        if (!isStaleRequest('graph', seq, gen)) {
          this.graphLoading = false;
        }
      }
    },

    async refreshNow({ domainId = null, force = true } = {}) {
      if (this.refreshing) return;
      const { controller, seq, gen } = nextChannelRequest('refresh');
      const reqStartEpoch = clusterMutationEpoch;
      const startGraphEpoch = graphMutationEpoch;
      this.refreshing = true;
      this.error = null;
      try {
        const body = { force: Boolean(force) };
        if (domainId && !['all', 'watch', 'bookmarked', 'unread'].includes(domainId)) {
          body.domainId = domainId;
        }
        const data = await apiJson('/api/cosmic-web/refresh', {
          method: 'POST',
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        if (isStaleRequest('refresh', seq, gen)) return;
        const committedGraph = this._commitGraph(data.graph, {
          scopeKey: '',
          domains: data.domains,
          stats: data.stats,
          invalidateFetch: true,
          reqStartEpoch,
        });
        if (!committedGraph) {
          if (Array.isArray(data.domains)) this.domains = data.domains;
          if (data.stats) this._mergeStats(data.stats, { reqStartEpoch });
        }
        this.emitPulse({ domainId: body.domainId || null, count: 14 });
        const needGraphFetch = !committedGraph
          || startGraphEpoch !== graphMutationEpoch
          || (!hasActiveClusterFieldMutations() && graphStatsNeedsReconcile);
        await Promise.all([
          needGraphFetch ? this.fetchGraph() : Promise.resolve(),
          this.fetchFeed({ reset: true }),
        ]);
      } catch (err) {
        if (isAbortError(err) || isStaleRequest('refresh', seq, gen)) return;
        this.error = err.message || 'Refresh failed';
      } finally {
        if (!isStaleRequest('refresh', seq, gen)) {
          this.refreshing = false;
        }
      }
    },

    async selectDomain(domainId) {
      const next = domainId || 'all';
      this.activeDomain = next;
      const isSpecial = ['all', 'watch', 'bookmarked', 'unread'].includes(next);
      this.focusedDomainId = isSpecial ? null : next;
      this.emitPulse({ domainId: this.focusedDomainId, count: isSpecial ? 10 : 12 });
      const needGraphSync = Boolean(
        this.currentGraphScopeKey
        || (this.appliedGraphScopeKey !== null && this.appliedGraphScopeKey !== this.currentGraphScopeKey),
      );
      await Promise.all([
        this.fetchFeed({ reset: true }),
        needGraphSync ? this.fetchGraph() : Promise.resolve(),
      ]);
    },

    async setSortMode(mode) {
      const next = mode === 'latest' ? 'latest' : 'heat';
      if (this.sortMode === next) return;
      this.sortMode = next;
      await this.fetchFeed({ reset: true });
    },

    async setSearchQuery(q, { reveal = true } = {}) {
      const capturedBandSeq = bandSessionSeq;
      const prevGraphScope = this.currentGraphScopeKey;
      const next = String(q ?? '');
      const nextTrimmed = next.trim();
      this.searchQuery = next;
      if (reveal && nextTrimmed) {
        this.drawerCollapsed = false;
        if (this.readerOpen && !this.readerExpanded) {
          this.closeClusterReader();
        }
      }
      const targetFeedScope = this.currentFeedScopeKey;
      const targetGraphScope = this.currentGraphScopeKey;
      const needsGraphSync = Boolean(
        targetGraphScope
        || prevGraphScope
        || (this.appliedGraphScopeKey !== null && this.appliedGraphScopeKey !== targetGraphScope),
      );
      const [feedRes, graphRes] = await Promise.all([
        this.fetchFeed({ reset: true }),
        needsGraphSync ? this.fetchGraph() : Promise.resolve({ ok: true, stale: false }),
      ]);
      if (
        nextTrimmed
        && feedRes?.ok
        && graphRes?.ok
        && capturedBandSeq === bandSessionSeq
        && this.currentFeedScopeKey === targetFeedScope
        && this.currentGraphScopeKey === targetGraphScope
        && this.feedItems.length > 0
      ) {
        const top = this.feedItems[0];
        this.emitPulse({ clusterId: top?.id || null, domainId: top?.domainId || null, count: 10 });
      }
    },

    async openClusterReader(clusterId, { expanded = false, itemId = null, url = null, tab = null, debounceMs = 0 } = {}) {
      if (!clusterId) return;

      // Determine session identity strictly from open story + source selection (NOT whether activeClusterDetail has loaded yet)
      // so reopening the same story before its first detail response stays in the same session and keeps deferred actions attached.
      const isNewCluster = !this.readerOpen || this.readerClusterId !== clusterId;
      const nextUrl = url || null;
      const isUrlOnlySelection = !itemId && Boolean(nextUrl);
      const matchedExisting = !isNewCluster && isUrlOnlySelection
        ? (Array.isArray(this.activeClusterDetail?.items)
          ? this.activeClusterDetail.items.find((it) => it && it.url === nextUrl)
          : null)
        : null;
      const nextItemId = itemId || matchedExisting?.id || null;
      const isSourceChange = !isNewCluster && (
        nextItemId !== (this.activeArticleItemId || null)
        || nextUrl !== (this.activeArticleUrl || null)
      );

      // Immediately cancel any pending auto-brief timer and replace detail/community fetches.
      // Only abort source-scoped channels (article, aiBrief, followUp) and bump sourceSelectionRev
      // when actually switching story/source (or later inside reconcileTask if fresh detail confirms pin drift),
      // so reselecting the SAME open story preserves an in-flight follow-up POST, article fetch, or brief for the same pin!
      clearAutoBriefTimer();
      invalidateChannel('detail');
      invalidateChannel('community');

      const capturedGen = storeGeneration;
      const isSameSessionReopen = !isNewCluster && !isSourceChange;
      const prevSameSessionReconcile = isSameSessionReopen
        && activeReaderReconcile
        && activeReaderReconcile.clusterId === clusterId
        && activeReaderReconcile.gen === capturedGen
        && activeReaderReconcile.session === readerSessionToken
        ? activeReaderReconcile
        : null;

      const resolvedTab = tab === 'ai'
        ? 'ai'
        : (tab === 'article' ? 'article' : (isSameSessionReopen ? (this.readerTab || 'article') : 'article'));

      this.detailLoading = false;
      if (!isSameSessionReopen) {
        this.sourceSelectionRev += 1;
        this.explicitSourceSwitchRev += 1;
        invalidateChannel('article');
        invalidateChannel('aiBrief');
        invalidateChannel('followUp');
        clearArticleLoading(this);
        clearAiBriefLoading(this);
        this.followUpLoading = false;
      }

      this.cursorClusterId = clusterId;
      this.selectedClusterId = clusterId;
      this.readerClusterId = clusterId;
      this.readerOpen = true;
      this.readerExpanded = Boolean(expanded);
      this.readerTab = resolvedTab;
      this.drawerCollapsed = false;
      this.lightboxMedia = null;

      // Unified selection transition: reset transient state on new cluster OR any source change (including reset to default or URL-only)
      const prevEffectiveSourceId = !isSameSessionReopen
        ? null
        : (this.resolvedSourceItemId || this.aiBriefSourceItemId || this.activeArticleItemId || this.activeClusterDetail?.items?.[0]?.id || null);
      if (!isSameSessionReopen) {
        readerSessionToken += 1;
        if (isNewCluster || (this.activeClusterDetail && this.activeClusterDetail.id !== clusterId)) {
          this.activeClusterDetail = null;
        }
        this.articleData = null;
        this.articleError = null;
        this.cleanArticleOpen = false;
        this.readerSelectionMode = itemId ? 'item' : (nextUrl ? 'url' : 'default');
        this.activeArticleUrl = nextUrl;
        this.activeArticleItemId = nextItemId;
        this.readerItemId = nextItemId;
        this.resolvedSourceItemId = nextItemId || null;
        this.unpinnedSourceWork = false;
        this.aiBriefData = null;
        this.aiBriefSourceItemId = null;
        this.aiBriefError = null;
        this.followUpThread = [];
        this.followUpError = null;
        this.lastFailedFollowUp = null;
      }

      // Avoid flashing an empty-article fallback before detail reconciliation triggers `loadArticle`.
      // Claim an explicit loading owner so a superseded same-session reopen cannot clear a newer reopen's shimmer.
      const shouldPrimeArticleLoading = this.readerTab === 'article'
        && !this.articleData
        && !this.articleError
        && !channelControllers.has('article');
      const primedArticleOwner = shouldPrimeArticleLoading ? claimArticleLoading(this) : null;

      this.emitPulse({ clusterId, count: 10 });

      // Mark read optimistically
      this.markRead(clusterId, true);

      // Reconcile fresh detail + repin + stale invalidation as a single barrier (activeReaderReconcile)
      // so implicit-source UI actions (tab switches, perspective switches, follow-ups, clean article) during EITHER first-open
      // OR same-cluster reopen defer cleanly until repin & stale invalidation complete.
      let capturedRev = this.sourceSelectionRev;
      const reconcileEntry = {
        clusterId,
        gen: capturedGen,
        session: readerSessionToken,
        promise: null,
        hasDeferredBrief: Boolean(prevSameSessionReconcile?.hasDeferredBrief),
        hasDeferredFollowUp: Boolean(prevSameSessionReconcile?.hasDeferredFollowUp),
        hasDeferredArticle: Boolean(prevSameSessionReconcile?.hasDeferredArticle),
      };
      const reconcileTask = (async () => {
        await this.loadClusterDetail(clusterId);

        if (
          activeReaderReconcile !== reconcileEntry
          || capturedGen !== storeGeneration
          || !this.readerOpen
          || this.readerClusterId !== clusterId
          || this.sourceSelectionRev !== capturedRev
        ) {
          return { ok: false };
        }

        const detail = this.activeClusterDetail;
        // Always re-resolve URL-only selections against fresh detail items so stale IDs from prior cache cannot linger.
        if (isUrlOnlySelection && this.activeArticleUrl && Array.isArray(detail?.items)) {
          const matched = detail.items.find((it) => it && it.url === this.activeArticleUrl);
          const freshId = matched?.id || null;
          if (freshId !== this.activeArticleItemId) {
            this.activeArticleItemId = freshId;
            this.readerItemId = freshId;
          }
        }
        // Pin the concrete resolved item ID separate from user selection intent (default vs explicit item vs URL).
        // Whenever the resolved pin changes — OR any unpinned request ran while detail was still loading —
        // invalidate stale channels and clear stale data before deferred explicit actions wake up.
        const freshEffectiveSourceId = this.activeArticleItemId || (!isUrlOnlySelection ? (detail?.items?.[0]?.id || null) : null);
        this.resolvedSourceItemId = freshEffectiveSourceId;
        const pinChanged = Boolean(prevEffectiveSourceId && freshEffectiveSourceId !== prevEffectiveSourceId);
        const hadUnpinnedWork = Boolean(this.unpinnedSourceWork && freshEffectiveSourceId);
        const retainedArticleDrift = Boolean(
          this.articleData?.itemId
          && freshEffectiveSourceId
          && this.articleData.itemId !== freshEffectiveSourceId,
        );
        let restartCleanArticle = false;
        if (pinChanged || hadUnpinnedWork || retainedArticleDrift) {
          this.unpinnedSourceWork = false;
          this.sourceSelectionRev += 1;
          capturedRev = this.sourceSelectionRev;
          invalidateChannel('article');
          invalidateChannel('aiBrief');
          invalidateChannel('followUp');
          this.articleData = null;
          this.articleError = null;
          if ((this.readerTab === 'article' || this.cleanArticleOpen) && !reconcileEntry.hasDeferredArticle) {
            restartCleanArticle = true;
          }
          if (!reconcileEntry.hasDeferredArticle && !restartCleanArticle) clearArticleLoading(this);
          this.aiBriefData = null;
          this.aiBriefSourceItemId = null;
          this.aiBriefError = null;
          if (!reconcileEntry.hasDeferredBrief) clearAiBriefLoading(this);
          this.followUpThread = [];
          this.followUpError = null;
          this.lastFailedFollowUp = null;
          if (!reconcileEntry.hasDeferredFollowUp) this.followUpLoading = false;
        }
        return { ok: true, detail, capturedRev, restartCleanArticle };
      })().finally(() => {
        if (activeReaderReconcile === reconcileEntry) {
          activeReaderReconcile = null;
        }
      });
      reconcileEntry.promise = reconcileTask;
      activeReaderReconcile = reconcileEntry;

      const reconciled = await reconcileTask;
      if (!reconciled?.ok) {
        if (primedArticleOwner !== null) {
          releaseArticleLoading(this, primedArticleOwner);
        }
        return;
      }
      const { detail } = reconciled;
      capturedRev = reconciled.capturedRev;

      if (!detail?.isPrivateSource && !(Array.isArray(detail?.communityComments) && detail.communityComments.length)) {
        void this.loadClusterCommunity(clusterId, capturedRev);
      }

      if (this.readerTab === 'article') {
        if (
          !reconcileEntry.hasDeferredArticle
          && (reconciled.restartCleanArticle || (!this.articleData && !channelControllers.has('article')))
        ) {
          void this.loadArticle(clusterId, {
            itemId: this.activeArticleItemId || this.resolvedSourceItemId || undefined,
            url: this.activeArticleUrl || undefined,
          });
        } else if (primedArticleOwner !== null && !channelControllers.has('article') && !reconcileEntry.hasDeferredArticle) {
          releaseArticleLoading(this, primedArticleOwner);
        }
        return;
      }

      // User switched to AI tab while detail was reconciling — release primed article shimmer if we still own it.
      if (primedArticleOwner !== null && !channelControllers.has('article') && !reconcileEntry.hasDeferredArticle) {
        releaseArticleLoading(this, primedArticleOwner);
      }

      if (reconciled.restartCleanArticle && this.cleanArticleOpen && !reconcileEntry.hasDeferredArticle) {
        void this.loadArticle(clusterId, {
          itemId: this.activeArticleItemId || this.resolvedSourceItemId || undefined,
          url: this.activeArticleUrl || undefined,
        });
      }

      if (!this.aiBriefData && !this.aiBriefLoading && !reconcileEntry.hasDeferredBrief) {
        const allowResearch = !detail?.isPrivateSource;
        const triggerBrief = () => {
          autoBriefTimer = null;
          if (
            capturedGen !== storeGeneration
            || !this.readerOpen
            || this.readerClusterId !== clusterId
            || this.readerTab !== 'ai'
            || this.sourceSelectionRev !== capturedRev
            || this.aiBriefData
            || this.aiBriefLoading
            || reconcileEntry.hasDeferredBrief
          ) return;
          void this.generateAiBrief(clusterId, {
            research: allowResearch,
            itemId: this.activeArticleItemId || this.resolvedSourceItemId || undefined,
            url: this.activeArticleUrl || undefined,
          });
        };
        if (debounceMs > 0) {
          autoBriefTimer = setTimeout(triggerBrief, debounceMs);
        } else {
          triggerBrief();
        }
      }
    },

    async setReaderTab(tab, { agentId = null, perspective = null, mode = 'brief', force = false } = {}) {
      const nextTab = tab === 'ai' ? 'ai' : 'article';
      clearAutoBriefTimer();
      this.readerTab = nextTab;
      if (!this.readerOpen || !this.readerClusterId) return;
      const clusterId = this.readerClusterId;
      const pendingReconcile = (
        activeReaderReconcile
        && activeReaderReconcile.clusterId === clusterId
        && activeReaderReconcile.gen === storeGeneration
        && activeReaderReconcile.session === readerSessionToken
      ) ? activeReaderReconcile : null;

      if (nextTab === 'article') {
        // Switching back to Original cancels any pending tab-deferred AI brief before reconciliation resolves.
        deferredBriefSeq += 1;
        if (pendingReconcile) pendingReconcile.hasDeferredBrief = false;
        if (!channelControllers.has('aiBrief')) clearAiBriefLoading(this);

        if (pendingReconcile) {
          if (force || (!this.articleData && !channelControllers.has('article') && !pendingReconcile.hasDeferredArticle)) {
            return this.loadArticle(clusterId, { force, requireTab: 'article' });
          }
          return;
        }
        if (force || (!this.articleData && !channelControllers.has('article'))) {
          return this.loadArticle(clusterId, { force, requireTab: 'article' });
        }
        return;
      }

      if (!this.cleanArticleOpen) {
        deferredArticleSeq += 1;
        if (pendingReconcile) pendingReconcile.hasDeferredArticle = false;
        if (!channelControllers.has('article')) clearArticleLoading(this);
      }

      // Defer tab-driven AI intent across active reconciliation WITHOUT capturing a stale pre-reconcile pin,
      // so pin drift resolves against the fresh source while retaining exact agentId, perspective, and mode.
      if (pendingReconcile) {
        return this.generateAiBrief(clusterId, {
          mode,
          research: true,
          agentId: agentId || undefined,
          perspective: perspective || undefined,
          force,
          requireTab: 'ai',
        });
      }
      if (force || (!this.aiBriefData && !channelControllers.has('aiBrief'))) {
        return this.generateAiBrief(clusterId, {
          mode,
          research: !this.activeClusterDetail?.isPrivateSource,
          agentId: agentId || undefined,
          perspective: perspective || undefined,
          force,
          requireTab: 'ai',
        });
      }
    },

    async loadClusterCommunity(clusterId, capturedSourceRev = this.sourceSelectionRev) {
      if (!clusterId) return;
      const { controller, seq, gen, release } = nextChannelRequest('community');
      try {
        const data = await apiJson(`/api/cosmic-web/clusters/${encodeURIComponent(clusterId)}/community`, {
          signal: controller.signal,
        });
        if (
          isStaleRequest('community', seq, gen)
          || !this.readerOpen
          || this.readerClusterId !== clusterId
          || this.sourceSelectionRev !== capturedSourceRev
          || !this.activeClusterDetail
          || this.activeClusterDetail.id !== clusterId
        ) return;
        this.activeClusterDetail = {
          ...this.activeClusterDetail,
          ...(Array.isArray(data.media) && data.media.length ? { media: data.media } : {}),
          ...(Array.isArray(data.communityComments) ? { communityComments: data.communityComments } : {}),
        };
      } catch {
        // Community enrichment is non-critical; never surface blocking errors.
      } finally {
        release();
      }
    },

    async toggleCleanArticle(clusterId, { force = false } = {}) {
      if (!clusterId) return;
      if (this.cleanArticleOpen && !force) {
        this.cleanArticleOpen = false;
        return;
      }
      this.cleanArticleOpen = true;
      if (!this.articleData || force) {
        await this.loadArticle(clusterId, { force });
      }
    },

    async selectArticleSource(clusterId, { itemId = null, url = null, perspective = null, agentId = null } = {}) {
      if (!clusterId) return;
      const nextUrl = url || null;
      const matched = !itemId && nextUrl && Array.isArray(this.activeClusterDetail?.items)
        ? this.activeClusterDetail.items.find((it) => it && it.url === nextUrl)
        : null;
      const resolvedItemId = itemId || matched?.id || null;
      const nextMode = itemId ? 'item' : (nextUrl ? 'url' : 'default');
      // Clicking the already-active source chip in the same open story is a no-op:
      // never cancel pending follow-ups/briefs or clear the thread when the source did not change.
      const sameOpenStory = this.readerOpen && this.readerClusterId === clusterId;
      const currentEffectiveItemId = this.activeArticleItemId || this.resolvedSourceItemId || null;
      const isAlreadySelected = sameOpenStory && (
        (resolvedItemId && resolvedItemId === currentEffectiveItemId)
        || (!resolvedItemId && nextUrl && nextUrl === this.activeArticleUrl)
      );
      if (isAlreadySelected) {
        if (resolvedItemId && !this.activeArticleItemId) {
          this.readerSelectionMode = nextMode;
          this.activeArticleItemId = resolvedItemId;
          this.readerItemId = resolvedItemId;
          this.activeArticleUrl = nextUrl;
        }
        return;
      }

      clearAutoBriefTimer();
      readerSessionToken += 1;
      activeReaderReconcile = null;
      this.sourceSelectionRev += 1;
      this.explicitSourceSwitchRev += 1;
      this.readerSelectionMode = nextMode;
      this.readerItemId = resolvedItemId;
      this.activeArticleItemId = resolvedItemId;
      this.activeArticleUrl = nextUrl;
      this.resolvedSourceItemId = resolvedItemId || (!nextUrl ? (this.activeClusterDetail?.items?.[0]?.id || null) : null);
      this.unpinnedSourceWork = false;

      invalidateChannel('article');
      invalidateChannel('aiBrief');
      invalidateChannel('followUp');
      this.articleData = null;
      clearArticleLoading(this);
      this.articleError = null;
      this.aiBriefData = null;
      this.aiBriefSourceItemId = null;
      this.aiBriefError = null;
      clearAiBriefLoading(this);
      this.followUpThread = [];
      this.followUpError = null;
      this.lastFailedFollowUp = null;
      this.followUpLoading = false;

      if (this.readerTab === 'ai') {
        if (this.cleanArticleOpen) {
          void this.loadArticle(clusterId, {
            itemId: this.activeArticleItemId || this.resolvedSourceItemId || undefined,
            url: this.activeArticleUrl || undefined,
          });
        }
        return this.generateAiBrief(clusterId, {
          research: !this.activeClusterDetail?.isPrivateSource,
          itemId: this.activeArticleItemId || this.resolvedSourceItemId || undefined,
          url: this.activeArticleUrl || undefined,
          perspective: perspective || undefined,
          agentId: agentId || undefined,
        });
      }

      return this.loadArticle(clusterId, {
        itemId: this.activeArticleItemId || this.resolvedSourceItemId || undefined,
        url: this.activeArticleUrl || undefined,
      });
    },

    closeClusterReader() {
      clearAutoBriefTimer();
      readerSessionToken += 1;
      this.sourceSelectionRev += 1;
      this.explicitSourceSwitchRev += 1;
      invalidateChannel('detail');
      invalidateChannel('community');
      invalidateChannel('article');
      invalidateChannel('aiBrief');
      invalidateChannel('followUp');
      this.detailLoading = false;
      clearArticleLoading(this);
      this.cleanArticleOpen = false;
      clearAiBriefLoading(this);
      this.followUpLoading = false;
      this.followUpError = null;
      this.lastFailedFollowUp = null;
      this.lightboxMedia = null;
      this.readerOpen = false;
      this.readerExpanded = false;
      this.readerTab = 'article';
      this.readerClusterId = null;
      this.readerItemId = null;
      this.readerSelectionMode = 'default';
      this.activeArticleItemId = null;
      this.activeArticleUrl = null;
      this.resolvedSourceItemId = null;
      this.unpinnedSourceWork = false;
      this.aiBriefSourceItemId = null;
      activeReaderReconcile = null;
    },

    async loadClusterDetail(clusterId) {
      if (!clusterId) return;
      const { controller, seq, gen, release } = nextChannelRequest('detail');
      const capturedSourceRev = this.sourceSelectionRev;
      this.detailLoading = true;
      try {
        const data = await apiJson(`/api/cosmic-web/clusters/${encodeURIComponent(clusterId)}`, {
          signal: controller.signal,
        });
        if (isStaleRequest('detail', seq, gen) || !this.readerOpen || this.readerClusterId !== clusterId) return;
        const clusterObj = data.cluster || data;
        this.activeClusterDetail = clusterObj;
        if (data.aiBrief && !this.aiBriefData && !this.aiBriefLoading && this.sourceSelectionRev === capturedSourceRev) {
          this.aiBriefData = data.aiBrief;
          this.aiBriefSourceItemId = clusterObj?.items?.[0]?.id || null;
        }
      } catch (err) {
        if (isAbortError(err) || isStaleRequest('detail', seq, gen)) return;
      } finally {
        release();
        if (!isStaleRequest('detail', seq, gen)) {
          this.detailLoading = false;
        }
      }
    },

    async loadArticle(clusterId, { force = false, url = null, itemId = null, requireTab = null } = {}) {
      if (!clusterId) return;
      let deferredOwner = null;
      // Defer implicit-source Clean Article requests across first-open, reopen, and superseded reopens until the latest reconciliation finishes.
      if (!itemId && activeReaderReconcile && activeReaderReconcile.clusterId === clusterId && activeReaderReconcile.gen === storeGeneration) {
        const myGen = storeGeneration;
        const mySession = readerSessionToken;
        const mySeq = ++deferredArticleSeq;
        if (force || !this.articleData) {
          deferredOwner = claimArticleLoading(this);
          this.articleError = null;
        }
        while (
          activeReaderReconcile
          && activeReaderReconcile.clusterId === clusterId
          && activeReaderReconcile.gen === myGen
          && activeReaderReconcile.session === mySession
        ) {
          activeReaderReconcile.hasDeferredArticle = true;
          await activeReaderReconcile.promise;
          if (
            myGen !== storeGeneration
            || mySession !== readerSessionToken
            || mySeq !== deferredArticleSeq
            || !this.readerOpen
            || this.readerClusterId !== clusterId
            || (requireTab && this.readerTab !== requireTab && !this.cleanArticleOpen)
          ) {
            releaseArticleLoading(this, deferredOwner);
            return;
          }
        }
        if (requireTab && !force && this.articleData) {
          releaseArticleLoading(this, deferredOwner);
          return;
        }
      }
      const { controller, seq, gen, release } = nextChannelRequest('article');
      const capturedSourceRev = this.sourceSelectionRev;
      const isCurrentSource = () => (
        !isStaleRequest('article', seq, gen)
        && this.readerOpen
        && this.readerClusterId === clusterId
        && this.sourceSelectionRev === capturedSourceRev
      );
      const loadingOwner = claimArticleLoading(this);
      this.articleError = null;
      try {
        // Pin to the same resolved item ID as brief/follow-up without mutating explicit selection intent.
        const effectiveItemId = itemId || this.activeArticleItemId || this.resolvedSourceItemId || null;
        const effectiveUrl = effectiveItemId ? null : (url || this.activeArticleUrl || null);
        if (!effectiveItemId) this.unpinnedSourceWork = true;

        const params = new URLSearchParams();
        if (force) params.set('force', '1');
        if (effectiveItemId) params.set('itemId', effectiveItemId);
        else if (effectiveUrl) params.set('url', effectiveUrl);
        const qs = params.toString();

        const data = await apiJson(
          `/api/cosmic-web/clusters/${encodeURIComponent(clusterId)}/article${qs ? `?${qs}` : ''}`,
          { signal: controller.signal },
        );
        if (!isCurrentSource()) {
          return;
        }
        const article = data.article || data;
        this.articleData = article;
        if (article?.itemId && !this.resolvedSourceItemId) {
          this.resolvedSourceItemId = article.itemId;
        }
      } catch (err) {
        if (isAbortError(err) || !isCurrentSource()) return;
        this.articleError = err.message || 'Failed to load article';
      } finally {
        release();
        if (isCurrentSource()) {
          releaseArticleLoading(this, loadingOwner);
        }
      }
    },

    async generateAiBrief(clusterId, { mode = 'brief', agentId = null, perspective = null, force = false, itemId = null, url = null, research = true, requireTab = null } = {}) {
      if (!clusterId) return;
      let deferredOwner = null;
      // Defer implicit-source brief generation across first-open, reopen, and superseded reopens until the latest reconciliation finishes,
      // preserving the user's exact perspective, mode, and Agent selection while rechecking tab intent before dispatch.
      if (!itemId && activeReaderReconcile && activeReaderReconcile.clusterId === clusterId && activeReaderReconcile.gen === storeGeneration) {
        const myGen = storeGeneration;
        const mySession = readerSessionToken;
        const mySeq = ++deferredBriefSeq;
        if (force || !this.aiBriefData) {
          deferredOwner = claimAiBriefLoading(this);
          this.aiBriefError = null;
        }
        while (
          activeReaderReconcile
          && activeReaderReconcile.clusterId === clusterId
          && activeReaderReconcile.gen === myGen
          && activeReaderReconcile.session === mySession
        ) {
          activeReaderReconcile.hasDeferredBrief = true;
          await activeReaderReconcile.promise;
          if (
            myGen !== storeGeneration
            || mySession !== readerSessionToken
            || mySeq !== deferredBriefSeq
            || !this.readerOpen
            || this.readerClusterId !== clusterId
            || (requireTab && this.readerTab !== requireTab)
          ) {
            releaseAiBriefLoading(this, deferredOwner);
            return;
          }
        }
        if (requireTab && !force && this.aiBriefData) {
          releaseAiBriefLoading(this, deferredOwner);
          return;
        }
      }
      const { controller, seq, gen, release } = nextChannelRequest('aiBrief');
      const capturedSourceRev = this.sourceSelectionRev;
      const isCurrentSource = () => (
        !isStaleRequest('aiBrief', seq, gen)
        && this.readerOpen
        && this.readerClusterId === clusterId
        && this.sourceSelectionRev === capturedSourceRev
      );
      const loadingOwner = claimAiBriefLoading(this);
      this.aiBriefError = null;
      try {
        const effectiveUrl = url || this.activeArticleUrl || undefined;
        const matchedByUrl = !itemId && !this.activeArticleItemId && !this.readerItemId && !this.resolvedSourceItemId && effectiveUrl
          && Array.isArray(this.activeClusterDetail?.items)
          ? this.activeClusterDetail.items.find((it) => it && it.url === effectiveUrl)
          : null;
        const effectiveItemId = itemId || this.activeArticleItemId || this.readerItemId || this.resolvedSourceItemId || matchedByUrl?.id || undefined;
        if (!effectiveItemId) this.unpinnedSourceWork = true;
        const body = {
          mode,
          perspective: perspective || this.prefs.defaultPerspective || 'balanced',
          language: currentUiLanguage(),
          force: Boolean(force),
          research: Boolean(research) && !this.activeClusterDetail?.isPrivateSource,
        };
        if (effectiveItemId) body.itemId = effectiveItemId;
        else if (effectiveUrl) body.url = effectiveUrl;
        const explicitAgentId = typeof agentId === 'string' && agentId.trim() ? agentId.trim() : null;
        if (explicitAgentId) body.agentId = explicitAgentId;

        const data = await apiJson(`/api/cosmic-web/clusters/${encodeURIComponent(clusterId)}/ai-brief`, {
          method: 'POST',
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        if (!isCurrentSource()) {
          return;
        }
        this.aiBriefData = data.brief || data;
        this.aiBriefSourceItemId = effectiveItemId || null;
        if (!this.resolvedSourceItemId && this.aiBriefSourceItemId) {
          this.resolvedSourceItemId = this.aiBriefSourceItemId;
        }
      } catch (err) {
        if (isAbortError(err) || !isCurrentSource()) return;
        this.aiBriefError = err.message || 'Failed to generate AI brief';
      } finally {
        release();
        if (isCurrentSource()) {
          releaseAiBriefLoading(this, loadingOwner);
        }
      }
    },

    async askFollowUp(clusterId, question, { agentId = null, perspective = null, itemId = null, url = null } = {}) {
      const q = String(question || '').trim();
      if (!clusterId || !q) return null;
      // Defer implicit-source follow-ups across first-open, reopen, and superseded reopens until the latest reconciliation finishes
      // so submitted user questions never vanish and never carry stale briefContext from a replaced source!
      if (!itemId && activeReaderReconcile && activeReaderReconcile.clusterId === clusterId && activeReaderReconcile.gen === storeGeneration) {
        // Never overwrite an already-accepted deferred follow-up in the same session.
        if (activeReaderReconcile.session === readerSessionToken && activeReaderReconcile.hasDeferredFollowUp) {
          return null;
        }
        const myGen = storeGeneration;
        const mySession = readerSessionToken;
        const mySeq = ++deferredFollowUpSeq;
        this.followUpLoading = true;
        this.followUpError = null;
        this.lastFailedFollowUp = null;
        while (
          activeReaderReconcile
          && activeReaderReconcile.clusterId === clusterId
          && activeReaderReconcile.gen === myGen
          && activeReaderReconcile.session === mySession
        ) {
          activeReaderReconcile.hasDeferredFollowUp = true;
          await activeReaderReconcile.promise;
          if (myGen !== storeGeneration || mySession !== readerSessionToken || mySeq !== deferredFollowUpSeq
            || !this.readerOpen || this.readerClusterId !== clusterId) {
            return null;
          }
        }
      }
      const { controller, seq, gen, release } = nextChannelRequest('followUp');
      const capturedSourceRev = this.sourceSelectionRev;
      const isCurrent = () => (
        !isStaleRequest('followUp', seq, gen)
        && this.readerOpen
        && this.readerClusterId === clusterId
        && this.sourceSelectionRev === capturedSourceRev
      );
      this.followUpLoading = true;
      this.followUpError = null;
      this.lastFailedFollowUp = null;
      try {
        const effectiveUrl = url || this.activeArticleUrl || undefined;
        const matchedByUrl = !itemId && !this.activeArticleItemId && !this.readerItemId && !this.resolvedSourceItemId && effectiveUrl
          && Array.isArray(this.activeClusterDetail?.items)
          ? this.activeClusterDetail.items.find((it) => it && it.url === effectiveUrl)
          : null;
        const effectiveItemId = itemId || this.activeArticleItemId || this.readerItemId || this.resolvedSourceItemId || matchedByUrl?.id || undefined;
        if (!effectiveItemId) this.unpinnedSourceWork = true;
        const body = {
          question: q,
          perspective: perspective || this.prefs.defaultPerspective || 'balanced',
          language: currentUiLanguage(),
          research: !this.activeClusterDetail?.isPrivateSource,
        };
        if (effectiveItemId) body.itemId = effectiveItemId;
        else if (effectiveUrl) body.url = effectiveUrl;
        if (this.aiBriefData?.tldr) {
          body.briefContext = this.aiBriefData.tldr;
          if (this.aiBriefData.briefContextToken) {
            body.briefContextToken = this.aiBriefData.briefContextToken;
          }
          if (this.aiBriefData.briefContextVersion != null) {
            body.briefContextVersion = this.aiBriefData.briefContextVersion;
          }
        }
        const explicitAgentId = typeof agentId === 'string' && agentId.trim() ? agentId.trim() : null;
        if (explicitAgentId) body.agentId = explicitAgentId;

        const data = await apiJson(`/api/cosmic-web/clusters/${encodeURIComponent(clusterId)}/follow-up`, {
          method: 'POST',
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        if (!isCurrent()) return null;
        const searchCount = Number(data.searchCount ?? data.webSearchCount ?? 0);
        const evidenceCount = data.evidenceCount != null ? Number(data.evidenceCount) : (data.researched ? searchCount : 0);
        const entry = {
          id: `fu-${Date.now().toString(36)}-${seq}`,
          question: q,
          answer: data.answer || data.markdown || data.text || '',
          bullets: Array.isArray(data.bullets) ? data.bullets.filter(Boolean) : [],
          citations: Array.isArray(data.citations) ? data.citations : [],
          media: Array.isArray(data.media) ? data.media : [],
          agentName: data.agentName || '',
          searchCount,
          evidenceCount,
          webSearchCount: searchCount,
          createdAt: Date.now(),
        };
        this.followUpThread = [...this.followUpThread, entry];
        return entry;
      } catch (err) {
        if (isAbortError(err) || !isCurrent()) return null;
        this.followUpError = err.message || 'Failed to answer follow-up';
        this.lastFailedFollowUp = { clusterId, question: q, seq };
        return null;
      } finally {
        release();
        if (isCurrent()) {
          this.followUpLoading = false;
        }
      }
    },

    async scanTopicRadar(domainId, { agentId = null } = {}) {
      if (!domainId) return null;
      const { controller, seq, gen } = nextChannelRequest('radarScan');
      const reqStartEpoch = clusterMutationEpoch;
      const startGraphEpoch = graphMutationEpoch;
      this.radarScanningDomainId = domainId;
      try {
        const body = { language: currentUiLanguage() };
        const explicitAgentId = typeof agentId === 'string' && agentId.trim() ? agentId.trim() : null;
        if (explicitAgentId) body.agentId = explicitAgentId;

        const data = await apiJson(`/api/cosmic-web/domains/${encodeURIComponent(domainId)}/radar-scan`, {
          method: 'POST',
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        if (isStaleRequest('radarScan', seq, gen)) return null;
        const committedGraph = this._commitGraph(data.graph, {
          scopeKey: '',
          domains: data.domains,
          stats: data.stats,
          invalidateFetch: true,
          reqStartEpoch,
        });
        if (!committedGraph) {
          if (Array.isArray(data.domains)) this.domains = data.domains;
          if (data.stats) this._mergeStats(data.stats, { reqStartEpoch });
        }
        this.emitPulse({ domainId, count: 16 });
        const needGraphFetch = !committedGraph
          || startGraphEpoch !== graphMutationEpoch
          || (!hasActiveClusterFieldMutations() && graphStatsNeedsReconcile);
        await Promise.all([
          needGraphFetch ? this.fetchGraph() : Promise.resolve(),
          this.fetchFeed({ reset: true }),
        ]);
        if (isStaleRequest('radarScan', seq, gen)) return null;
        return data;
      } catch (err) {
        if (isAbortError(err) || isStaleRequest('radarScan', seq, gen)) return null;
        throw err;
      } finally {
        if (!isStaleRequest('radarScan', seq, gen) && this.radarScanningDomainId === domainId) {
          this.radarScanningDomainId = null;
        }
      }
    },

    async openDailyBriefing({ issueId = null, legacy = false, agentId = null, perspective = null, force = false } = {}) {
      if (!issueId && (legacy || agentId || perspective || force)) {
        return this.openLegacyDailyBriefing({ agentId, perspective, force });
      }
      invalidateChannel('dailyBriefing');
      this.dailyBriefingLoading = false;
      this.dailyBriefingLegacy = false;
      this.lightboxMedia = null;
      this.prefsModalOpen = false;
      this.readerExpanded = false;
      this.dailyBriefingOpen = true;
      this.intelligenceOpenRevision += 1;
      this.clearIntelligenceSelection();
      this.intelligenceActionError = null;
      // A direct notification link must not depend on the index being available.
      if (issueId) {
        return Promise.all([this.fetchIntelligenceArchive(), this.selectIntelligenceIssue(issueId)]);
      }
      this.intelligencePeriod = 'day';
      if (this.intelligenceAction) return this.selectIntelligencePeriod('day');
      return this.fetchIntelligenceArchive({ selectLatest: true });
    },

    async openLegacyDailyBriefing({ agentId = null, perspective = null, force = false } = {}) {
      this.clearIntelligenceSelection();
      this.dailyBriefingOpen = true;
      this.dailyBriefingLegacy = true;
      if (this.dailyBriefingData && !force) return;
      const { controller, seq, gen, release } = nextChannelRequest('dailyBriefing');
      this.dailyBriefingLoading = true;
      this.dailyBriefingError = null;
      try {
        const body = {
          perspective: perspective || this.prefs.defaultPerspective || 'balanced',
          language: currentUiLanguage(),
          force: Boolean(force),
        };
        const explicitAgentId = typeof agentId === 'string' && agentId.trim() ? agentId.trim() : null;
        if (explicitAgentId) body.agentId = explicitAgentId;

        const data = await apiJson('/api/cosmic-web/daily-briefing', {
          method: 'POST',
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        if (isStaleRequest('dailyBriefing', seq, gen) || !this.dailyBriefingOpen) return;
        this.dailyBriefingData = data.briefing || data;
      } catch (err) {
        if (isAbortError(err) || isStaleRequest('dailyBriefing', seq, gen) || !this.dailyBriefingOpen) return;
        this.dailyBriefingError = err.message || 'Failed to generate daily briefing';
      } finally {
        release();
        if (!isStaleRequest('dailyBriefing', seq, gen)) {
          this.dailyBriefingLoading = false;
        }
      }
    },

    closeDailyBriefing() {
      invalidateChannel('dailyBriefing');
      this.dailyBriefingLoading = false;
      this.dailyBriefingOpen = false;
      this.dailyBriefingLegacy = false;
      this.clearIntelligenceSelection();
    },

    clearIntelligenceSelection() {
      invalidateChannel('intelligenceIssue');
      this.intelligenceIssueId = null;
      this.intelligenceIssue = null;
      this.intelligenceIssueLoading = false;
      this.intelligenceIssueError = null;
      this.intelligenceReadError = null;
    },

    _commitIntelligenceArchive(archive) {
      if (!archive.settings || !Array.isArray(archive.issues)) throw new Error('Invalid intelligence archive');
      // An index started before /read may arrive after it; read is irreversible.
      const readIds = new Set(this.intelligenceArchive?.issues.filter((issue) => issue.read).map((issue) => issue.id));
      if (this.intelligenceIssue?.read) readIds.add(this.intelligenceIssue.id);
      this.intelligenceArchive = {
        ...archive,
        issues: archive.issues.map((issue) => readIds.has(issue.id) ? { ...issue, read: true } : issue),
      };
      this.intelligenceArchiveError = null;
    },

    async fetchIntelligenceArchive({ selectLatest = false } = {}) {
      if (this.intelligenceAction) return;
      const channel = 'intelligenceArchive';
      const { controller, seq, gen, release } = nextChannelRequest(channel);
      this.intelligenceLoading = true;
      this.intelligenceArchiveError = null;
      try {
        const archive = await apiJson(INTELLIGENCE_API, {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]),
        });
        if (isStaleRequest(channel, seq, gen)) return;
        this._commitIntelligenceArchive(archive);
        if (selectLatest && this.dailyBriefingOpen && !this.dailyBriefingLegacy && !this.intelligenceIssueId) {
          await this.selectIntelligencePeriod(this.intelligencePeriod);
        }
      } catch (err) {
        if (!isStaleRequest(channel, seq, gen) && !isAbortError(err)) this.intelligenceArchiveError = err.message;
      } finally {
        release();
        if (!isStaleRequest(channel, seq, gen)) this.intelligenceLoading = false;
      }
    },

    async selectIntelligencePeriod(period) {
      if (!INTELLIGENCE_PERIODS.includes(period)) return;
      this.intelligencePeriod = period;
      const issue = this.intelligenceArchive?.issues.find((item) => item.period === period);
      if (issue) return this.selectIntelligenceIssue(issue.id);
      this.clearIntelligenceSelection();
    },

    async selectIntelligenceIssue(id, { issue: generated = null } = {}) {
      if (!id || !this.dailyBriefingOpen || this.dailyBriefingLegacy) return;
      if (this.intelligenceIssue?.id === id) {
        if (!this.intelligenceIssue.read) return this.markIntelligenceRead(id);
        return;
      }
      this.clearIntelligenceSelection();
      const listed = this.intelligenceArchive?.issues.find((issue) => issue.id === id);
      if (listed) this.intelligencePeriod = listed.period;
      const channel = 'intelligenceIssue';
      const { controller, seq, gen, release } = nextChannelRequest(channel);
      this.intelligenceIssueId = id;
      this.intelligenceIssueLoading = true;
      try {
        const issue = generated || await apiJson(`${INTELLIGENCE_API}/issues/${encodeURIComponent(id)}`, {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]),
        });
        if (isStaleRequest(channel, seq, gen)) return;
        if (issue.id !== id || !INTELLIGENCE_PERIODS.includes(issue.period)) throw new Error('Invalid intelligence issue');
        this.intelligenceIssue = issue;
        this.intelligencePeriod = issue.period;
        if (!issue.read || this.intelligenceSignals.some((signal) => signal.id === id)) void this.markIntelligenceRead(id);
      } catch (err) {
        if (!isStaleRequest(channel, seq, gen) && !isAbortError(err)) this.intelligenceIssueError = err.message;
      } finally {
        release();
        if (!isStaleRequest(channel, seq, gen)) this.intelligenceIssueLoading = false;
      }
    },

    async markIntelligenceRead(id) {
      if (!id || intelligenceReadRequests.has(id)) return;
      const request = createMutationRequest();
      intelligenceReadRequests.set(id, request);
      const current = () => request.gen === storeGeneration && intelligenceReadRequests.get(id) === request;
      if (this.intelligenceIssueId === id) this.intelligenceReadError = null;
      try {
        await apiJson(`${INTELLIGENCE_API}/read`, {
          method: 'POST', body: JSON.stringify({ id }),
          signal: AbortSignal.any([request.controller.signal, AbortSignal.timeout(20_000)]),
        });
        if (!current()) return;
        if (this.intelligenceIssue?.id === id) this.intelligenceIssue.read = true;
        const item = this.intelligenceArchive?.issues.find((issue) => issue.id === id);
        if (item) item.read = true;
        this.intelligenceSignals = this.intelligenceSignals.filter((signal) => signal.id !== id);
        if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('cosmic-intelligence-read', { detail: { id } }));
      } catch (err) {
        if (current() && !isAbortError(err) && this.intelligenceIssueId === id) this.intelligenceReadError = err.message;
      } finally {
        request.release();
        if (current()) intelligenceReadRequests.delete(id);
      }
    },

    async _mutateIntelligence(action, path, method, body) {
      if (this.intelligenceAction) return false;
      const channel = 'intelligenceAction';
      const { controller, seq, gen, release } = nextChannelRequest(channel);
      invalidateChannel('intelligenceArchive');
      this.intelligenceLoading = false;
      this.intelligenceAction = action;
      this.intelligenceActionError = null;
      const selection = channelSeq.get('intelligenceIssue');
      let conflict = false;
      let generated = null;
      let succeeded = false;
      try {
        const data = await apiJson(INTELLIGENCE_API + path, {
          method,
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(action === 'generate' ? 195_000 : 20_000)]),
        });
        if (isStaleRequest(channel, seq, gen)) return false;
        if (action === 'generate') generated = data;
        else this._commitIntelligenceArchive(data);
        succeeded = true;
      } catch (err) {
        if (!isStaleRequest(channel, seq, gen) && !isAbortError(err)) {
          conflict = action === 'settings' && err.status === 409;
          this.intelligenceActionError = conflict ? 'settingsConflict' : err.message;
        }
      } finally {
        release();
        if (!isStaleRequest(channel, seq, gen)) this.intelligenceAction = null;
      }
      if (conflict) await this.fetchIntelligenceArchive();
      if (action === 'generate' && !isStaleRequest(channel, seq, gen)) {
        // Reconcile the server's state even for failures (e.g. another client is generating).
        const requests = [this.fetchIntelligenceArchive()];
        if (generated?.id && selection === channelSeq.get('intelligenceIssue')) {
          requests.push(this.selectIntelligenceIssue(generated.id, { issue: generated }));
        }
        await Promise.all(requests);
      }
      return succeeded;
    },

    saveIntelligenceSettings(settings) {
      return this._mutateIntelligence('settings', '/settings', 'PUT', settings);
    },

    generateIntelligence(period, { retry = false } = {}) {
      if (!INTELLIGENCE_PERIODS.includes(period) || !this.intelligenceArchive?.settings.agentId) return false;
      return this._mutateIntelligence('generate', '/generate', 'POST', { period, ...(retry ? { retry: true } : {}) });
    },

    addIntelligenceWatch(issueId, index) {
      return this._mutateIntelligence('watch', '/watch', 'POST', { issueId, index });
    },

    removeIntelligenceWatch(id) {
      return this._mutateIntelligence('watch', `/watch/${encodeURIComponent(id)}`, 'DELETE');
    },

    viewIntelligenceInStars(title, analysis, eventIds) {
      const issue = this.intelligenceIssue;
      const cited = new Set(eventIds);
      const events = issue?.events?.filter((event) => cited.has(event.id)) || [];
      if (!events.length) return;
      this.closeDailyBriefing();
      this.intelligenceLink = { issueId: issue.id, title, analysis, events };
    },

    _patchClusterLocal(clusterId, patch) {
      const idx = this.feedItems.findIndex((it) => it && it.id === clusterId);
      if (idx >= 0) {
        const next = this.feedItems.slice();
        next[idx] = { ...next[idx], ...patch };
        this.feedItems = next;
      }
      if (this.activeClusterDetail && this.activeClusterDetail.id === clusterId) {
        this.activeClusterDetail = { ...this.activeClusterDetail, ...patch };
      }
      if (this.graph && Array.isArray(this.graph.nodes)) {
        for (const n of this.graph.nodes) {
          if (n && (n.clusterId === clusterId || n.id === clusterId)) {
            if (patch.isRead !== undefined) n.unread = !patch.isRead;
            if (patch.unread !== undefined) n.unread = patch.unread;
            if (patch.isBookmarked !== undefined) n.bookmarked = patch.isBookmarked;
            if (patch.bookmarked !== undefined) n.bookmarked = patch.bookmarked;
          }
        }
      }
    },

    async toggleBookmark(clusterId) {
      if (!clusterId) return;
      const key = `${clusterId}:bookmarked`;
      const existingState = clusterFieldStates.get(key);
      const existingItem = this.feedItems.find((it) => it && it.id === clusterId)
        || (this.activeClusterDetail?.id === clusterId ? this.activeClusterDetail : null)
        || (this.graph?.nodes?.find((n) => n && (n.clusterId === clusterId || n.id === clusterId)) || null);
      const prev = existingState
        ? existingState.desiredValue
        : Boolean(existingItem?.isBookmarked ?? existingItem?.bookmarked);
      const nextVal = !prev;
      const mutId = ++pendingMutationSeq;

      let fieldState = existingState;
      if (!fieldState) {
        fieldState = {
          clusterId,
          field: 'bookmarked',
          initialConfirmedValue: prev,
          confirmedValue: prev,
          desiredValue: nextVal,
          latestIntentSeq: mutId,
          appliedCountDelta: 0,
          graphSeqAtStart: graphRequestStartedSeq,
          supersededPendingGraph: false,
          removedFromScopedGraph: false,
          pumping: false,
          pumpPromise: null,
        };
        clusterFieldStates.set(key, fieldState);
      } else {
        fieldState.desiredValue = nextVal;
        fieldState.latestIntentSeq = mutId;
      }

      graphMutationEpoch += 1;
      if (this.graphLoading) {
        fieldState.supersededPendingGraph = true;
        invalidateChannel('graph');
        this.graphLoading = false;
      }
      const affectsScopedGraphAtStart = this.activeDomain === 'bookmarked' && Boolean(this.currentGraphScopeKey);
      if (affectsScopedGraphAtStart && !nextVal && this._removeClusterFromGraph(clusterId)) {
        fieldState.removedFromScopedGraph = true;
      }
      this._patchClusterLocal(clusterId, { isBookmarked: nextVal, bookmarked: nextVal });
      const beforeCount = Number(this.stats.bookmarkedCount || 0);
      const afterCount = Math.max(0, beforeCount + (nextVal ? 1 : -1));
      this.stats.bookmarkedCount = afterCount;
      fieldState.appliedCountDelta += (afterCount - beforeCount);

      // Serialize & coalesce writes per (clusterId, field) so server always persists causal order.
      if (fieldState.pumping && fieldState.pumpPromise) {
        return fieldState.pumpPromise;
      }

      fieldState.pumping = true;
      const pumpPromise = (async () => {
        const { controller, gen, release } = createMutationRequest();
        let failed = false;
        let sentCount = 0;
        let lastAttemptedIntentSeq = 0;
        try {
          while (
            gen === storeGeneration
            && (
              sentCount === 0
              || (failed ? fieldState.latestIntentSeq > lastAttemptedIntentSeq : fieldState.desiredValue !== fieldState.confirmedValue)
            )
          ) {
            const targetVal = fieldState.desiredValue;
            const attemptSeq = fieldState.latestIntentSeq;
            lastAttemptedIntentSeq = attemptSeq;
            sentCount += 1;
            try {
              await apiJson(`/api/cosmic-web/clusters/${encodeURIComponent(clusterId)}/state`, {
                method: 'PATCH',
                body: JSON.stringify({ bookmarked: targetVal }),
                signal: controller.signal,
              });
              if (gen !== storeGeneration) return;
              fieldState.confirmedValue = targetVal;
              failed = false;
              graphMutationEpoch += 1;
            } catch {
              if (gen !== storeGeneration) return;
              failed = true;
              graphMutationEpoch += 1;
              if (fieldState.latestIntentSeq <= attemptSeq) break;
            }
          }
          if (gen !== storeGeneration) return;
          if (clusterFieldStates.get(key) === fieldState) {
            clusterFieldStates.delete(key);
          }
          const finalVal = fieldState.confirmedValue;
          this._patchClusterLocal(clusterId, { isBookmarked: finalVal, bookmarked: finalVal });
          const desiredDelta = (finalVal ? 1 : 0) - (fieldState.initialConfirmedValue ? 1 : 0);
          const countAdjust = desiredDelta - fieldState.appliedCountDelta;
          if (countAdjust !== 0) {
            this.stats.bookmarkedCount = Math.max(0, Number(this.stats.bookmarkedCount || 0) + countAdjust);
          }
          const affectsNow = this.activeDomain === 'bookmarked' && Boolean(this.currentGraphScopeKey);
          if (affectsNow && !finalVal) this._removeClusterFromGraph(clusterId);
          graphMutationEpoch += 1;
          recordSettledFieldOverride(clusterId, 'bookmarked', finalVal);

          const concurrentGraphStarted = graphRequestStartedSeq !== fieldState.graphSeqAtStart;
          const shouldReconcileSuppressed = !hasActiveClusterFieldMutations() && graphStatsNeedsReconcile;
          if (
            shouldReconcileSuppressed
            || fieldState.supersededPendingGraph
            || concurrentGraphStarted
            || this.isGraphScopeStale
            || (failed && fieldState.removedFromScopedGraph)
            || (!failed && affectsNow && finalVal)
          ) {
            if (failed) void this.fetchGraph();
            else await this.fetchGraph();
          }
        } finally {
          fieldState.pumping = false;
          if (gen === storeGeneration && clusterFieldStates.get(key) === fieldState) {
            clusterFieldStates.delete(key);
          }
          release();
        }
      })();
      fieldState.pumpPromise = pumpPromise;
      return pumpPromise;
    },

    async markRead(clusterId, read = true) {
      if (!clusterId) return;
      const key = `${clusterId}:unread`;
      const existingState = clusterFieldStates.get(key);
      const existingItem = this.feedItems.find((it) => it && it.id === clusterId)
        || (this.activeClusterDetail?.id === clusterId ? this.activeClusterDetail : null)
        || (this.graph?.nodes?.find((n) => n && (n.clusterId === clusterId || n.id === clusterId)) || null);
      const wasRead = existingState
        ? !existingState.desiredValue
        : Boolean(existingItem?.isRead ?? (existingItem?.unread === false));
      const targetRead = Boolean(read);
      if (wasRead === targetRead) {
        return existingState?.pumpPromise || undefined;
      }

      const prevUnread = !wasRead;
      const nextUnread = !targetRead;
      const mutId = ++pendingMutationSeq;
      let fieldState = existingState;
      if (!fieldState) {
        fieldState = {
          clusterId,
          field: 'unread',
          initialConfirmedValue: prevUnread,
          confirmedValue: prevUnread,
          desiredValue: nextUnread,
          latestIntentSeq: mutId,
          appliedCountDelta: 0,
          graphSeqAtStart: graphRequestStartedSeq,
          supersededPendingGraph: false,
          removedFromScopedGraph: false,
          pumping: false,
          pumpPromise: null,
        };
        clusterFieldStates.set(key, fieldState);
      } else {
        fieldState.desiredValue = nextUnread;
        fieldState.latestIntentSeq = mutId;
      }

      graphMutationEpoch += 1;
      if (this.graphLoading) {
        fieldState.supersededPendingGraph = true;
        invalidateChannel('graph');
        this.graphLoading = false;
      }
      const affectsScopedGraphAtStart = this.activeDomain === 'unread' && Boolean(this.currentGraphScopeKey);
      if (affectsScopedGraphAtStart && !nextUnread && this._removeClusterFromGraph(clusterId)) {
        fieldState.removedFromScopedGraph = true;
      }
      this._patchClusterLocal(clusterId, { isRead: !nextUnread, unread: nextUnread });
      const beforeCount = Number(this.stats.unreadCount || 0);
      const afterCount = Math.max(0, beforeCount + (nextUnread ? 1 : -1));
      this.stats.unreadCount = afterCount;
      fieldState.appliedCountDelta += (afterCount - beforeCount);

      if (fieldState.pumping && fieldState.pumpPromise) {
        return fieldState.pumpPromise;
      }

      fieldState.pumping = true;
      const pumpPromise = (async () => {
        const { controller, gen, release } = createMutationRequest();
        let failed = false;
        let sentCount = 0;
        let lastAttemptedIntentSeq = 0;
        try {
          while (
            gen === storeGeneration
            && (
              sentCount === 0
              || (failed ? fieldState.latestIntentSeq > lastAttemptedIntentSeq : fieldState.desiredValue !== fieldState.confirmedValue)
            )
          ) {
            const targetUnread = fieldState.desiredValue;
            const attemptSeq = fieldState.latestIntentSeq;
            lastAttemptedIntentSeq = attemptSeq;
            sentCount += 1;
            try {
              await apiJson(`/api/cosmic-web/clusters/${encodeURIComponent(clusterId)}/state`, {
                method: 'PATCH',
                body: JSON.stringify({ read: !targetUnread }),
                signal: controller.signal,
              });
              if (gen !== storeGeneration) return;
              fieldState.confirmedValue = targetUnread;
              failed = false;
              graphMutationEpoch += 1;
            } catch {
              if (gen !== storeGeneration) return;
              failed = true;
              graphMutationEpoch += 1;
              if (fieldState.latestIntentSeq <= attemptSeq) break;
            }
          }
          if (gen !== storeGeneration) return;
          if (clusterFieldStates.get(key) === fieldState) {
            clusterFieldStates.delete(key);
          }
          const finalUnread = fieldState.confirmedValue;
          this._patchClusterLocal(clusterId, { isRead: !finalUnread, unread: finalUnread });
          const desiredDelta = (finalUnread ? 1 : 0) - (fieldState.initialConfirmedValue ? 1 : 0);
          const countAdjust = desiredDelta - fieldState.appliedCountDelta;
          if (countAdjust !== 0) {
            this.stats.unreadCount = Math.max(0, Number(this.stats.unreadCount || 0) + countAdjust);
          }
          const affectsNow = this.activeDomain === 'unread' && Boolean(this.currentGraphScopeKey);
          if (affectsNow && !finalUnread) this._removeClusterFromGraph(clusterId);
          graphMutationEpoch += 1;
          recordSettledFieldOverride(clusterId, 'unread', finalUnread);

          const concurrentGraphStarted = graphRequestStartedSeq !== fieldState.graphSeqAtStart;
          const shouldReconcileSuppressed = !hasActiveClusterFieldMutations() && graphStatsNeedsReconcile;
          if (
            shouldReconcileSuppressed
            || fieldState.supersededPendingGraph
            || concurrentGraphStarted
            || this.isGraphScopeStale
            || (failed && fieldState.removedFromScopedGraph)
            || (!failed && affectsNow && finalUnread)
          ) {
            if (failed) void this.fetchGraph();
            else await this.fetchGraph();
          }
        } finally {
          fieldState.pumping = false;
          if (gen === storeGeneration && clusterFieldStates.get(key) === fieldState) {
            clusterFieldStates.delete(key);
          }
          release();
        }
      })();
      fieldState.pumpPromise = pumpPromise;
      return pumpPromise;
    },

    async muteCluster(clusterId) {
      if (!clusterId) return;
      const { controller, gen, release } = createMutationRequest();
      const mutId = ++pendingMutationSeq;
      const key = `${clusterId}:muted`;
      const graphSeqAtStart = graphRequestStartedSeq;
      const prevItems = this.feedItems.slice();
      const fieldState = {
        clusterId,
        field: 'muted',
        confirmedValue: false,
        desiredValue: true,
        latestIntentSeq: mutId,
        inFlight: 1,
        hasSuccess: false,
        lastAckSeq: 0,
        lastSuccessValue: false,
        hadFailure: false,
      };
      clusterFieldStates.set(key, fieldState);
      graphMutationEpoch += 1;
      const supersededPendingGraph = this.graphLoading;
      if (supersededPendingGraph) {
        invalidateChannel('graph');
        this.graphLoading = false;
      }
      const removedFromGraph = this._removeClusterFromGraph(clusterId);
      this.feedItems = this.feedItems.filter((it) => it && it.id !== clusterId);
      if (this.readerClusterId === clusterId || this.selectedClusterId === clusterId) {
        this.closeClusterReader();
        this.selectedClusterId = null;
      }
      if (this.cursorClusterId === clusterId) {
        this.cursorClusterId = null;
      }
      try {
        await apiJson(`/api/cosmic-web/clusters/${encodeURIComponent(clusterId)}/state`, {
          method: 'PATCH',
          body: JSON.stringify({ muted: true }),
          signal: controller.signal,
        });
        if (gen !== storeGeneration) return;
        fieldState.inFlight = 0;
        if (clusterFieldStates.get(key) === fieldState) clusterFieldStates.delete(key);
        graphMutationEpoch += 1;
        recordSettledFieldOverride(clusterId, 'muted', true);
        this._removeClusterFromGraph(clusterId);
        if (
          supersededPendingGraph
          || graphRequestStartedSeq !== graphSeqAtStart
          || this.isGraphScopeStale
          || (!hasActiveClusterFieldMutations() && graphStatsNeedsReconcile)
        ) {
          await this.fetchGraph();
        }
      } catch {
        if (gen !== storeGeneration) return;
        fieldState.inFlight = 0;
        if (clusterFieldStates.get(key) === fieldState) clusterFieldStates.delete(key);
        this.feedItems = prevItems;
        if (
          removedFromGraph
          || supersededPendingGraph
          || graphRequestStartedSeq !== graphSeqAtStart
          || (!hasActiveClusterFieldMutations() && graphStatsNeedsReconcile)
        ) {
          void this.fetchGraph();
        }
      } finally {
        if (gen === storeGeneration && clusterFieldStates.get(key) === fieldState && fieldState.inFlight <= 0) {
          clusterFieldStates.delete(key);
        }
        release();
      }
    },

    async markAllRead(domainIdArg = null) {
      const { controller, gen, release } = createMutationRequest();
      const capturedFeedRev = this.feedQueryRev;
      const capturedBandSeq = bandSessionSeq;
      const reqStartEpoch = clusterMutationEpoch;
      const startGraphEpoch = graphMutationEpoch;
      const wasActiveInBand = this.activeInWebBand;
      const active = domainIdArg || this.activeDomain || 'all';
      const isSpecial = ['all', 'watch', 'bookmarked', 'unread'].includes(active);
      const targetDomain = !isSpecial ? active : null;
      const targetFilter = ['watch', 'bookmarked', 'unread'].includes(active) ? active : null;
      const targetQ = String(this.searchQuery || '').trim() || null;

      // Optimistically mark matching currently-displayed items read only (never snapshot-revert over newer queries)
      this.feedItems = this.feedItems.map((it) => {
        if (!it) return it;
        if (
          !targetDomain
          || it.domainId === targetDomain
          || (Array.isArray(it.domainIds) && it.domainIds.includes(targetDomain))
        ) {
          return { ...it, isRead: true, unread: false };
        }
        return it;
      });
      const isAbandoned = () => (
        gen !== storeGeneration
        || controller.signal.aborted
        || capturedBandSeq !== bandSessionSeq
        || (wasActiveInBand && !this.activeInWebBand)
      );
      try {
        const body = {};
        if (targetDomain) body.domainId = targetDomain;
        if (targetFilter) body.filter = targetFilter;
        if (targetQ) body.q = targetQ;

        const data = await apiJson('/api/cosmic-web/mark-all-read', {
          method: 'POST',
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        if (gen !== storeGeneration) return;
        if (isAbandoned()) {
          this.staleOnReentry = true;
          return;
        }
        if (data.stats) this._mergeStats(data.stats, { reqStartEpoch });
        else if (!targetDomain && !targetFilter && !targetQ) this.stats.unreadCount = 0;
        if (Array.isArray(data.domains)) this.domains = data.domains;
        const committedGraph = this._commitGraph(data.graph, {
          scopeKey: '',
          invalidateFetch: true,
          reqStartEpoch,
        });
        const needGraphFetch = Boolean(this.currentGraphScopeKey)
          || startGraphEpoch !== graphMutationEpoch
          || (!hasActiveClusterFieldMutations() && graphStatsNeedsReconcile)
          || (!committedGraph && Boolean(data.graph));
        await Promise.all([
          this.fetchFeed({ reset: true }),
          needGraphFetch ? this.fetchGraph() : Promise.resolve(),
        ]);
      } catch {
        if (gen !== storeGeneration) return;
        if (isAbandoned()) {
          this.staleOnReentry = true;
          return;
        }
        if (this.feedQueryRev === capturedFeedRev) {
          await this.fetchFeed({ reset: true });
        }
      } finally {
        release();
      }
    },

    async savePreferences(nextPrefs) {
      const { controller, seq, gen } = nextChannelRequest('savePreferences');
      const reqStartEpoch = clusterMutationEpoch;
      const startGraphEpoch = graphMutationEpoch;
      const merged = normalizePrefs({ ...this.prefs, ...nextPrefs });
      const data = await apiJson('/api/cosmic-web/preferences', {
        method: 'PUT',
        body: JSON.stringify(merged),
        signal: controller.signal,
      });
      if (isStaleRequest('savePreferences', seq, gen)) return null;
      this.prefs = normalizePrefs(data.prefs || data.preferences || merged);
      const committedGraph = this._commitGraph(data.graph, {
        scopeKey: '',
        domains: data.domains,
        stats: data.stats,
        invalidateFetch: true,
        reqStartEpoch,
      });
      if (!committedGraph) {
        if (Array.isArray(data.domains)) this.domains = data.domains;
        if (data.stats) this._mergeStats(data.stats, { reqStartEpoch });
      }
      this.emitPulse({ count: 16 });
      if (isStaleRequest('savePreferences', seq, gen)) return null;
      const needGraphFetch = !committedGraph
        || startGraphEpoch !== graphMutationEpoch
        || (!hasActiveClusterFieldMutations() && graphStatsNeedsReconcile);
      await Promise.all([
        needGraphFetch ? this.fetchGraph() : Promise.resolve(),
        this.fetchFeed({ reset: true }),
      ]);
      if (isStaleRequest('savePreferences', seq, gen)) return null;
      return this.prefs;
    },

    async completeOnboarding({ enabledDomains, watchKeywords = [], customDomains = [] } = {}) {
      const gen = storeGeneration;
      const next = {
        ...this.prefs,
        onboarded: true,
        enabledDomains: Array.isArray(enabledDomains) && enabledDomains.length > 0
          ? enabledDomains
          : this.prefs.enabledDomains,
        watchKeywords: Array.isArray(watchKeywords) ? watchKeywords : this.prefs.watchKeywords,
        customDomains: Array.isArray(customDomains) ? customDomains : this.prefs.customDomains,
      };
      const saved = await this.savePreferences(next);
      if (gen !== storeGeneration || !saved) return;
      await this.refreshNow({ force: false });
    },

    async handleExternalUpdate(msg) {
      if (!this.activeInWebBand) {
        this.staleOnReentry = true;
        return;
      }
      const domainId = msg?.domainId || null;
      const clusterId = msg?.clusterId || null;
      this.emitPulse({ domainId, clusterId, count: 10 });
      if (!this.bootstrapped) return;
      await Promise.allSettled([
        this.fetchGraph(),
        this.fetchFeed({ reset: true }),
      ]);
    },

    async enterWebBand() {
      this.activeInWebBand = true;
      if (bootstrapInflight && bootstrapInflight.gen === storeGeneration && !this.staleOnReentry) {
        return bootstrapInflight.promise;
      }
      const needFeed = !this.feedLoaded || (this.appliedFeedScopeKey !== null && this.appliedFeedScopeKey !== this.currentFeedScopeKey);
      const needGraph = this.graphStaleOnReentry
        || Boolean(this.graphError)
        || (this.appliedGraphScopeKey !== null && this.appliedGraphScopeKey !== this.currentGraphScopeKey);
      if (!this.bootstrapped || this.staleOnReentry) {
        this.staleOnReentry = false;
        await this.bootstrap({ force: true });
      } else if (needFeed || needGraph) {
        if (feedRetryInflight && feedRetryInflight.gen === storeGeneration) {
          return feedRetryInflight.promise;
        }
        const gen = storeGeneration;
        const promise = Promise.all([
          needFeed ? this.fetchFeed({ reset: true }) : Promise.resolve(),
          needGraph ? this.fetchGraph() : Promise.resolve(),
        ]).finally(() => {
          if (feedRetryInflight && feedRetryInflight.promise === promise) {
            feedRetryInflight = null;
          }
        });
        feedRetryInflight = { gen, promise };
        await promise;
      }
    },

    leaveWebBand() {
      clearAutoBriefTimer();
      if (
        this.loading
        || this.feedLoading
        || this.refreshing
        || !this.feedLoaded
        || (this.appliedFeedScopeKey !== null && this.appliedFeedScopeKey !== this.currentFeedScopeKey)
      ) {
        this.staleOnReentry = true;
      }
      if (
        this.graphLoading
        || (this.appliedGraphScopeKey !== null && this.appliedGraphScopeKey !== this.currentGraphScopeKey)
      ) {
        this.graphStaleOnReentry = true;
      }
      bandSessionSeq += 1;
      this.sourceSelectionRev += 1;
      this.explicitSourceSwitchRev += 1;
      this.activeInWebBand = false;
      readerSessionToken += 1;
      bootstrapInflight = null;
      feedRetryInflight = null;
      activeReaderReconcile = null;
      abortAllChannels();
      this.loading = false;
      this.refreshing = false;
      this.feedLoading = false;
      this.graphLoading = false;
      this.detailLoading = false;
      clearArticleLoading(this);
      this.cleanArticleOpen = false;
      clearAiBriefLoading(this);
      this.followUpLoading = false;
      this.followUpError = null;
      this.lastFailedFollowUp = null;
      this.lightboxMedia = null;
      this.radarScanningDomainId = null;
      this.closeDailyBriefing();
      intelligenceReadRequests.clear();
      this.intelligenceAction = null;
      this.intelligenceLoading = false;
      this.intelligenceLink = null;
      this.hoveredClusterId = null;
      this.readerOpen = false;
      this.readerExpanded = false;
      this.readerTab = 'article';
      this.readerClusterId = null;
      this.readerItemId = null;
      this.activeArticleItemId = null;
      this.prefsModalOpen = false;
    },

    onLeaveWebBand() {
      this.leaveWebBand();
    },

    reset() {
      clearAutoBriefTimer();
      storeGeneration += 1;
      bandSessionSeq += 1;
      graphMutationEpoch += 1;
      readerSessionToken += 1;
      articleLoadingOwner += 1;
      aiBriefLoadingOwner += 1;
      bootstrapInflight = null;
      feedRetryInflight = null;
      activeReaderReconcile = null;
      abortAllChannels();
      intelligenceReadRequests.clear();
      channelSeq.clear();
      clusterFieldStates.clear();
      settledFieldEpochs.clear();
      graphStatsNeedsReconcile = false;
      this.$reset();
    },
  },
});

if (typeof Pinia !== 'undefined') {
  Pinia.useCosmicWebStore = useCosmicWebStore;
}
