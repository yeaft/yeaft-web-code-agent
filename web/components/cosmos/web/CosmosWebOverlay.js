/**
 * CosmosWebOverlay — Cosmic Web 2.0 Interactive HUD, Feathered Translucent Right Drawer,
 * Optical Filament Drag Resize, 3D Semantic Zoom & LOD Dock, AI Web-Researched Magazine
 * Deep Intelligence Report, Media/GIF Lightbox, Authentic Community Reactions & Single-Lens Composer.
 *
 * Composes `CosmosWebReaderModal` and `CosmosWebPrefsModal`.
 * All interactive panels stop pointer/wheel propagation so scrolling never zooms the 3D stage.
 */
import { useCosmicWebStore } from '../../../stores/cosmicWeb.js';
import { renderCosmicWebProse } from '../../../utils/safe-message-markdown.js';
import {
  COSMIC_WEB_SEARCH_MAX_LENGTH,
  parseCosmicWebSearchQuery,
  splitNfkcHighlightSegments,
} from '../../../cosmos/web-search.js';
import {
  buildVisibleFollowUpMediaMap,
  mergeVerifiedMedia,
} from '../../../cosmos/web-media.js';
import {
  buildArticleFallbackMedia,
  buildArticleRenderBlocks,
} from '../../../cosmos/web-article.js';
import {
  COSMIC_WEB_FOLLOW_UP_MAX_LENGTH,
  computeAgentPopoverStyle,
} from '../../../cosmos/web-composer.js';
import { getLocale, t } from '../../../utils/i18n.js';
import CosmosWebReaderModal from './CosmosWebReaderModal.js';
import CosmosWebPrefsModal from './CosmosWebPrefsModal.js';

const PERSPECTIVE_CHIPS = [
  { id: 'balanced', labelKey: 'cosmos.web.report.perspectiveBalancedShort' },
  { id: 'engineering', labelKey: 'cosmos.web.report.perspectiveEngineeringShort' },
  { id: 'product', labelKey: 'cosmos.web.report.perspectiveBusinessShort' },
  { id: 'investing', labelKey: 'cosmos.web.report.perspectiveInvestingShort' },
];

function isSafeHttpUrl(raw) {
  if (!raw || typeof raw !== 'string') return false;
  try {
    const u = new URL(raw);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

function isEditableElement(el) {
  if (!el) return false;
  const tag = (el.tagName || '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return Boolean(el.isContentEditable);
}

function mergeCommunityComments(aiComments, clusterComments) {
  const seen = new Set();
  const out = [];
  for (const list of [aiComments, clusterComments]) {
    if (!Array.isArray(list)) continue;
    for (const c of list) {
      if (!c || typeof c !== 'object') continue;
      const text = String(c.text || c.body || c.quote || '').trim();
      if (!text) continue;
      const key = `${c.platform || ''}:${text.slice(0, 48)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        platform: c.platform || c.source || '',
        author: c.author || c.user || '',
        votes: c.votes ?? c.likes ?? c.score ?? null,
        votesLabel: c.votesLabel || '',
        text,
      });
    }
  }
  return out;
}

export default {
  name: 'CosmosWebOverlay',
  components: {
    CosmosWebReaderModal,
    CosmosWebPrefsModal,
  },
  props: {
    visible: {
      type: Boolean,
      default: false,
    },
    agents: {
      type: Array,
      default: () => [],
    },
    agentsLive: {
      type: Boolean,
      default: true,
    },
    agentToPlanet: {
      type: Object,
      default: () => ({}),
    },
    isCompact: {
      type: Boolean,
      default: false,
    },
    drawerWidth: {
      type: Number,
      default: 480,
    },
    minDrawerWidth: {
      type: Number,
      default: 360,
    },
    maxDrawerWidth: {
      type: Number,
      default: 960,
    },
    viewportWidth: {
      type: Number,
      default: 1280,
    },
    webZoom: {
      type: Number,
      default: 1.0,
    },
    webLodTier: {
      type: Number,
      default: 1,
    },
    cornerPopoverOpen: {
      type: Boolean,
      default: false,
    },
    globalModalOpen: {
      type: Boolean,
      default: false,
    },
    voyageBarWidth: {
      type: Number,
      default: 214,
    },
    cornerActionsWidth: {
      type: Number,
      default: 120,
    },
  },
  emits: [
    'toast',
    'dispatch-to-planet',
    'escape-solar',
    'hud-menu-open',
    'drawer-resize-start',
    'drawer-resize',
    'drawer-resize-end',
    'drawer-resize-reset',
    'web-zoom-delta',
    'web-zoom-reset',
  ],
  setup() {
    const webStore = useCosmicWebStore();
    return { webStore };
  },
  data() {
    return {
      searchDraft: '',
      searchTimer: null,
      searchInputError: '',
      domainMenuOpen: false,
      isDrawerLeaving: false,
      isOffline: typeof navigator !== 'undefined' ? !navigator.onLine : false,
      COSMIC_WEB_SEARCH_MAX_LENGTH,

      // Onboarding draft
      onboardDomains: [],
      onboardKeywordsInput: '',
      onboardSubmitting: false,

      // Single-lens composer & Agent picker state
      dispatchAgentId: '',
      composerInput: '',
      agentPickerOpen: false,
      agentPopoverStyle: {},
      activePerspective: 'balanced',

      // Failed media URLs (graceful hide on upstream error)
      failedMediaUrls: {},

      // Keyboard navigation cursor index
      focusedFeedIdx: -1,

      // Optical filament drag resize state
      isDraggingResize: false,
      localDrawerWidth: null,
      _activeResizeDrag: null,
      _lastResizeEvent: null,

      PERSPECTIVE_CHIPS,
    };
  },
  computed: {
    resolvedMaxDrawerWidth() {
      const vpCap = Math.max(this.minDrawerWidth, (this.viewportWidth || 1280) - 380);
      return Math.max(this.minDrawerWidth, Math.min(this.maxDrawerWidth, vpCap));
    },
    effectiveDrawerWidth() {
      const base = this.localDrawerWidth ?? this.webStore.drawerWidth ?? this.drawerWidth ?? 480;
      return Math.max(this.minDrawerWidth, Math.min(this.resolvedMaxDrawerWidth, Math.round(base)));
    },
    isModalOpen() {
      return Boolean(
        this.webStore.readerExpanded
        || this.webStore.dailyBriefingOpen
        || this.webStore.prefsModalOpen
        || this.webStore.lightboxMedia,
      );
    },
    hudLeftBound() {
      const vWidth = Number.isFinite(this.voyageBarWidth) && this.voyageBarWidth > 0
        ? Math.ceil(this.voyageBarWidth)
        : 214;
      return 16 + vWidth + 12;
    },
    hudRightBound() {
      const cWidth = Number.isFinite(this.cornerActionsWidth) && this.cornerActionsWidth > 0
        ? Math.ceil(this.cornerActionsWidth)
        : 120;
      if (this.webStore.drawerCollapsed || this.isCompact) {
        return 16 + cWidth + 12;
      }
      return this.effectiveDrawerWidth + 18 + cWidth + 12;
    },
    hudInlineAvailable() {
      return (this.viewportWidth || 1280) - this.hudLeftBound - this.hudRightBound;
    },
    isHudStacked() {
      return Boolean(this.isCompact || this.hudInlineAvailable < 360);
    },
    overlayStyleVars() {
      return {
        '--cw-drawer-w': `${this.effectiveDrawerWidth}px`,
        '--cw-hud-left': `${this.hudLeftBound}px`,
        '--cw-hud-right': `${this.hudRightBound}px`,
      };
    },
    activeSearchQuery() {
      return String(this.webStore.searchQuery || '').trim();
    },
    parsedActiveSearch() {
      return parseCosmicWebSearchQuery(this.activeSearchQuery);
    },
    searchHighlightTerms() {
      return this.parsedActiveSearch.valid ? this.parsedActiveSearch.terms : [];
    },
    feedScopeStale() {
      return Boolean(this.webStore.isFeedScopeStale || this.searchInputError);
    },
    displayFeedItems() {
      return this.feedScopeStale ? [] : (this.webStore.feedItems || []);
    },
    effectiveFeedError() {
      return this.searchInputError || this.webStore.error || '';
    },
    markAllReadDisabled() {
      return Boolean(
        this.feedScopeStale
        || this.webStore.feedLoading
        || this.webStore.refreshing
        || this.effectiveFeedError
        || !this.displayFeedItems.length,
      );
    },
    activeFilterMeta() {
      const id = this.webStore.activeDomain || 'all';
      if (id === 'all') {
        return {
          id: 'all',
          label: t('cosmos.web.filter.all'),
          dotClass: 'cw-dot-cyan',
          isStar: false,
          count: Number(this.webStore.stats?.totalClusters || 0),
        };
      }
      if (id === 'watch') {
        return {
          id: 'watch',
          label: t('cosmos.web.filter.watch'),
          dotClass: 'cw-dot-gold',
          isStar: false,
          count: Number(this.webStore.stats?.watchHitCount || 0),
        };
      }
      if (id === 'bookmarked') {
        return {
          id: 'bookmarked',
          label: t('cosmos.web.filter.bookmarked'),
          dotClass: 'cw-dot-gold',
          isStar: true,
          count: Number(this.webStore.stats?.bookmarkedCount || 0),
        };
      }
      if (id === 'unread') {
        return {
          id: 'unread',
          label: t('cosmos.web.filter.unread'),
          dotClass: 'cw-dot-cyan',
          isStar: false,
          count: Number(this.webStore.stats?.unreadCount || 0),
        };
      }
      const d = this.enabledDomains.find((x) => x.id === id)
        || (this.webStore.domains || []).find((x) => x.id === id);
      return {
        id,
        label: d ? this.domainLabel(d) : id,
        dotClass: `cw-dot-${d?.colorToken || 'cyan'}`,
        isStar: false,
        count: Number(d?.unreadCount ?? d?.itemCount ?? 0),
      };
    },
    enabledDomains() {
      return this.webStore.enabledDomainList || [];
    },
    builtInDomains() {
      return (this.webStore.domains || []).filter((d) => d && !d.isCustom);
    },
    showOnboarding() {
      return Boolean(this.webStore.bootstrapped && !this.webStore.prefs?.onboarded);
    },
    inlineReaderActive() {
      return Boolean(this.webStore.readerOpen && !this.webStore.readerExpanded);
    },
    activeCluster() {
      return this.webStore.activeCluster;
    },
    activeAiBrief() {
      return this.webStore.aiBriefData;
    },
    sourceFootnotes() {
      const items = this.activeCluster?.items || this.activeCluster?.sources || [];
      if (!Array.isArray(items)) return [];
      const seen = new Set();
      const out = [];
      for (const s of items) {
        if (!s) continue;
        const name = s.sourceName || s.sourceId || '';
        const url = isSafeHttpUrl(s.url) ? s.url : '';
        if (!name && !url) continue;
        const key = `${name}:${url}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ id: s.id || key, name: name || url, url });
      }
      return out.slice(0, 6);
    },
    primarySafeUrl() {
      const candidate = this.webStore.activeArticleUrl
        || this.activeCluster?.primaryUrl
        || this.activeCluster?.url
        || this.sourceFootnotes[0]?.url
        || '';
      return isSafeHttpUrl(candidate) ? candidate : '';
    },
    activeBriefEvidenceCount() {
      if (this.activeAiBrief?.researched !== true) return 0;
      if (this.activeAiBrief?.evidenceCount == null) return 0;
      const n = Number(this.activeAiBrief.evidenceCount);
      return Number.isFinite(n) && n > 0 ? n : 0;
    },
    isArticleTab() {
      return this.webStore.readerTab !== 'ai';
    },
    isAiTab() {
      return this.webStore.readerTab === 'ai';
    },
    articleRenderResult() {
      return buildArticleRenderBlocks(this.webStore.articleData, {
        headline: this.activeCluster?.headline || this.activeCluster?.title || '',
        failedMediaUrls: this.failedMediaUrls,
        renderProse: renderCosmicWebProse,
      });
    },
    articleBlocks() {
      return this.articleRenderResult.blocks;
    },
    articleFallbackMedia() {
      return buildArticleFallbackMedia(
        this.webStore.articleData,
        this.activeCluster?.media,
        this.articleRenderResult.inlineMedia,
        this.failedMediaUrls,
      );
    },
    articleQuality() {
      return this.webStore.articleData?.quality || '';
    },
    articleUnavailable() {
      if (this.webStore.articleLoading) return false;
      return Boolean(
        this.webStore.articleError
        || this.articleQuality === 'search_only'
        || this.articleQuality === 'blocked'
        || !this.articleBlocks.length,
      );
    },
    renderedCleanArticleHtml() {
      const md = this.webStore.articleData?.markdown || this.webStore.articleData?.contentMd || '';
      return md ? renderCosmicWebProse(md) : '';
    },
    activeSelectedItem() {
      const items = Array.isArray(this.activeCluster?.items) ? this.activeCluster.items : [];
      if (!items.length) return null;
      const pinnedId = this.webStore.activeArticleItemId || this.webStore.resolvedSourceItemId;
      if (pinnedId) {
        const hit = items.find((it) => it && it.id === pinnedId);
        if (hit) return hit;
      }
      if (this.webStore.activeArticleUrl) {
        const byUrl = items.find((it) => it && it.url === this.webStore.activeArticleUrl);
        if (byUrl) return byUrl;
      }
      return items[0];
    },
    fallbackExcerpt() {
      return String(
        this.activeSelectedItem?.summaryExcerpt
        || this.activeSelectedItem?.summary
        || this.activeCluster?.summaryExcerpt
        || this.activeCluster?.excerpt
        || '',
      ).trim();
    },
    safeReportCitations() {
      const list = this.activeAiBrief?.citations;
      if (!Array.isArray(list) || !list.length) return [];
      const seen = new Set();
      const out = [];
      for (const c of list) {
        if (!c || !isSafeHttpUrl(c.url)) continue;
        if (seen.has(c.url)) continue;
        seen.add(c.url);
        out.push({
          url: c.url,
          label: c.title || c.sourceName || c.source || c.url,
        });
      }
      return out.slice(0, 6);
    },
    briefingCapableAgents() {
      if (!this.agentsLive) return [];
      return (this.agents || []).filter(
        (a) => Boolean(a && a.online && Array.isArray(a.capabilities) && a.capabilities.includes('cosmic_web_briefing')),
      );
    },
    followUpCapableAgents() {
      if (!this.agentsLive) return [];
      return (this.agents || []).filter(
        (a) => Boolean(a && a.online && Array.isArray(a.capabilities) && a.capabilities.includes('cosmic_web_follow_up')),
      );
    },
    canUseInlineFollowUp() {
      if (!this.agentsLive) return true;
      return this.followUpCapableAgents.length > 0;
    },
    effectiveBriefingAgentId() {
      const cand = this.effectiveDispatchAgentId;
      if (cand && this.briefingCapableAgents.some((a) => a.id === cand)) {
        return cand;
      }
      return undefined;
    },
    effectiveFollowUpAgentId() {
      const cand = this.effectiveDispatchAgentId;
      if (cand && this.followUpCapableAgents.some((a) => a.id === cand)) {
        return cand;
      }
      return undefined;
    },
    verifiedMedia() {
      return mergeVerifiedMedia(
        this.activeAiBrief?.media,
        this.activeCluster?.media,
        this.failedMediaUrls,
      );
    },
    renderedPrimaryMedia() {
      if (this.isArticleTab) {
        if (this.articleRenderResult.inlineMedia.length) {
          return this.articleRenderResult.inlineMedia;
        }
        return this.articleFallbackMedia;
      }
      if (this.webStore.aiBriefError) return [];
      if (!this.activeAiBrief && !this.webStore.aiBriefLoading) return [];
      return this.verifiedMedia;
    },
    followUpMediaById() {
      return buildVisibleFollowUpMediaMap(
        this.webStore.followUpThread,
        this.renderedPrimaryMedia,
        this.failedMediaUrls,
      );
    },
    communityComments() {
      return mergeCommunityComments(
        this.activeAiBrief?.communityHighlights,
        this.activeCluster?.communityComments,
      );
    },
    reportSections() {
      const secs = this.activeAiBrief?.sections;
      if (!Array.isArray(secs) || !secs.length) return [];
      return secs
        .filter((s) => s && (s.heading || s.title || s.body || s.content || (Array.isArray(s.bullets) && s.bullets.length)))
        .map((s) => ({
          heading: s.heading || s.title || '',
          html: (s.body || s.content) ? renderCosmicWebProse(String(s.body || s.content)) : '',
          bullets: Array.isArray(s.bullets) ? s.bullets.filter(Boolean) : [],
        }));
    },
    renderedAiMarkdownHtml() {
      const md = this.activeAiBrief?.fullMarkdown || this.activeAiBrief?.markdown || this.activeAiBrief?.rawMarkdown || '';
      return md ? renderCosmicWebProse(md) : '';
    },
    availableAgents() {
      return (this.agents || []).slice().sort((a, b) => Number(Boolean(b?.online)) - Number(Boolean(a?.online)));
    },
    effectiveDispatchAgentId() {
      if (this.dispatchAgentId && this.availableAgents.some((a) => a && a.id === this.dispatchAgentId)) {
        return this.dispatchAgentId;
      }
      if (this.webStore.prefs?.preferredAgentId && this.availableAgents.some((a) => a && a.id === this.webStore.prefs.preferredAgentId)) {
        return this.webStore.prefs.preferredAgentId;
      }
      const online = this.availableAgents.find((a) => a && a.online);
      return online?.id || this.availableAgents[0]?.id || '';
    },
    selectedAgentObj() {
      return this.availableAgents.find((a) => a && a.id === this.effectiveDispatchAgentId) || null;
    },
    selectedAgentPlanet() {
      const id = this.effectiveDispatchAgentId;
      return (id && this.agentToPlanet?.[id]) ? this.agentToPlanet[id] : 'default';
    },
    activeDomainTitle() {
      const id = this.webStore.activeDomain || 'all';
      if (id === 'all') return t('cosmos.web.filter.all');
      if (id === 'watch') return t('cosmos.web.filter.watch');
      if (id === 'bookmarked') return t('cosmos.web.filter.bookmarked');
      if (id === 'unread') return t('cosmos.web.filter.unread');
      const d = this.enabledDomains.find((x) => x.id === id) || (this.webStore.domains || []).find((x) => x.id === id);
      return d ? this.domainLabel(d) : id;
    },
    hoveredPreview() {
      if (this.webStore.readerExpanded || this.webStore.dailyBriefingOpen || this.webStore.prefsModalOpen) {
        return null;
      }
      return this.webStore.hoveredNodeMeta;
    },
    isActiveClusterBookmarked() {
      return Boolean(this.activeCluster?.isBookmarked ?? this.activeCluster?.bookmarked);
    },
    zoomDisplayLabel() {
      const z = Number.isFinite(this.webZoom) ? this.webZoom.toFixed(1) : '1.0';
      const tier = this.webLodTier >= 3
        ? t('cosmos.web.zoom.tier3')
        : (this.webLodTier === 2 ? t('cosmos.web.zoom.tier2') : t('cosmos.web.zoom.tier1'));
      return `${z}× · ${tier}`;
    },
  },
  watch: {
    drawerWidth(val) {
      if (Number.isFinite(val) && !this.isDraggingResize) {
        this.localDrawerWidth = val;
      }
    },
    visible: {
      immediate: true,
      handler(val, prev) {
        if (val) {
          this.searchDraft = this.webStore?.searchQuery || '';
          this.searchInputError = '';
          this.activePerspective = this.webStore?.prefs?.defaultPerspective || 'balanced';
        } else if (prev === true) {
          this.endDrawerResize();
          this.clearSearchDebounce();
          this.searchInputError = '';
          this.agentPickerOpen = false;
          this.domainMenuOpen = false;
        }
      },
    },
    isModalOpen(val) {
      if (val) {
        this.domainMenuOpen = false;
        this.agentPickerOpen = false;
      }
    },
    cornerPopoverOpen(val) {
      if (val) {
        this.domainMenuOpen = false;
        this.agentPickerOpen = false;
      }
    },
    globalModalOpen(val) {
      if (val) {
        this.domainMenuOpen = false;
        this.agentPickerOpen = false;
      }
    },
    'webStore.searchQuery'(val) {
      const next = String(val || '');
      if (next !== this.searchDraft && !this.searchTimer) {
        this.searchDraft = next;
        this.searchInputError = '';
      }
    },
    'webStore.currentFeedScopeKey'() {
      this.focusedFeedIdx = -1;
      this.$nextTick(() => {
        if (this.$refs.feedScrollRef) {
          this.$refs.feedScrollRef.scrollTop = 0;
        }
      });
    },
    'webStore.feedItems'(items) {
      if (!this.webStore.cursorClusterId) {
        this.focusedFeedIdx = -1;
        return;
      }
      const idx = Array.isArray(items)
        ? items.findIndex((it) => it && it.id === this.webStore.cursorClusterId)
        : -1;
      if (idx >= 0) {
        this.focusedFeedIdx = idx;
      } else {
        this.focusedFeedIdx = -1;
        this.webStore.cursorClusterId = null;
      }
    },
    isCompact(val) {
      if (val) this.endDrawerResize();
      this.$nextTick(() => {
        this.syncComposerHeight();
        if (this.agentPickerOpen) this.updateAgentPopoverPosition();
      });
    },
    'webStore.drawerCollapsed'(val) {
      if (val) {
        this.endDrawerResize();
        this.agentPickerOpen = false;
        this.detachComposerResizeObserver();
      } else {
        this.$nextTick(() => {
          this.attachComposerResizeObserver();
          this.syncComposerHeight();
        });
      }
    },
    inlineReaderActive(active) {
      if (active) {
        this.$nextTick(() => {
          this.attachComposerResizeObserver();
          this.syncComposerHeight();
        });
      } else {
        this.agentPickerOpen = false;
        this.detachComposerResizeObserver();
      }
    },
    agentPickerOpen(open) {
      if (open) {
        this.$nextTick(() => this.updateAgentPopoverPosition());
      }
    },
    'webStore.domains': {
      immediate: true,
      handler(list) {
        if (Array.isArray(list) && list.length && this.onboardDomains.length === 0) {
          const builtIns = list.filter((d) => d && !d.isCustom);
          const defaults = builtIns.filter((d) => d.defaultEnabled).map((d) => d.id);
          this.onboardDomains = defaults.length > 0 ? defaults : builtIns.slice(0, 5).map((d) => d.id);
        }
      },
    },
    'webStore.drawerWidth'() {
      this.$nextTick(() => {
        this.syncComposerHeight();
        if (this.agentPickerOpen) this.updateAgentPopoverPosition();
      });
    },
    'webStore.readerClusterId'(id) {
      this.composerInput = '';
      this.agentPickerOpen = false;
      this.failedMediaUrls = {};
      this.activePerspective = this.webStore?.prefs?.defaultPerspective || 'balanced';
      this.$nextTick(() => this.resetComposerHeight());
      if (id) {
        const idx = this.webStore.feedItems.findIndex((it) => it && it.id === id);
        if (idx >= 0) this.focusedFeedIdx = idx;
      }
    },
    'webStore.sourceSelectionRev'() {
      this.failedMediaUrls = {};
    },
    'webStore.explicitSourceSwitchRev'() {
      this.composerInput = '';
      this.$nextTick(() => this.resetComposerHeight());
    },
    'webStore.lightboxMedia'(media, prev) {
      if (media && !prev) {
        this._lightboxOpener = typeof document !== 'undefined' ? document.activeElement : null;
        window.addEventListener('keydown', this.onLightboxKeydown, true);
        document.addEventListener('focusin', this.onLightboxFocusIn, true);
        this.$nextTick(() => {
          this.$refs.lightboxCloseBtn?.focus?.();
        });
      } else if (!media && prev) {
        window.removeEventListener('keydown', this.onLightboxKeydown, true);
        document.removeEventListener('focusin', this.onLightboxFocusIn, true);
        const opener = this._lightboxOpener;
        this._lightboxOpener = null;
        this.$nextTick(() => {
          if (opener && opener.isConnected && typeof opener.focus === 'function') {
            opener.focus();
          } else if (this.$refs.inlineExpandBtn?.isConnected) {
            this.$refs.inlineExpandBtn.focus();
          } else if (this.$refs.drawerShell?.isConnected) {
            this.$refs.drawerShell.focus();
          }
        });
      }
    },
  },
  mounted() {
    window.addEventListener('keydown', this.handleGlobalKeydown);
    window.addEventListener('online', this.handleOnlineChange);
    window.addEventListener('offline', this.handleOnlineChange);
    window.addEventListener('blur', this.endDrawerResize);
    window.addEventListener('resize', this.handleWindowResize);
    window.addEventListener('pointerdown', this.handleOutsideDomainMenu, true);
    window.addEventListener('pointerdown', this.handleOutsideAgentPicker, true);
    this.$nextTick(() => {
      if (this.inlineReaderActive && !this.webStore.drawerCollapsed) {
        this.attachComposerResizeObserver();
        this.syncComposerHeight();
      }
    });
  },
  beforeUnmount() {
    window.removeEventListener('keydown', this.handleGlobalKeydown);
    window.removeEventListener('keydown', this.onLightboxKeydown, true);
    document.removeEventListener('focusin', this.onLightboxFocusIn, true);
    window.removeEventListener('online', this.handleOnlineChange);
    window.removeEventListener('offline', this.handleOnlineChange);
    window.removeEventListener('blur', this.endDrawerResize);
    window.removeEventListener('resize', this.handleWindowResize);
    window.removeEventListener('pointerdown', this.handleOutsideDomainMenu, true);
    window.removeEventListener('pointerdown', this.handleOutsideAgentPicker, true);
    this.detachComposerResizeObserver();
    this.endDrawerResize();
    this.clearSearchDebounce();
  },
  methods: {
    clearSearchDebounce() {
      if (this.searchTimer) {
        clearTimeout(this.searchTimer);
        this.searchTimer = null;
      }
    },
    handleOnlineChange() {
      this.isOffline = typeof navigator !== 'undefined' ? !navigator.onLine : false;
    },
    handleOutsideAgentPicker(e) {
      if (!this.agentPickerOpen) return;
      const wrap = this.$refs.agentPickerWrap;
      const popover = this.$refs.inlineAgentPopover;
      if ((wrap && wrap.contains(e.target)) || (popover && popover.contains(e.target))) {
        return;
      }
      this.agentPickerOpen = false;
    },
    handleWindowResize() {
      this.syncComposerHeight();
      if (this.agentPickerOpen) this.updateAgentPopoverPosition();
    },
    updateAgentPopoverPosition() {
      this.agentPopoverStyle = computeAgentPopoverStyle(this.$refs.inlineComposerBar);
    },
    attachComposerResizeObserver() {
      this.detachComposerResizeObserver();
      if (typeof ResizeObserver !== 'function') return;
      const el = this.$refs.inlineDispatchInput;
      if (!el) return;
      let lastWidth = -1;
      const ro = new ResizeObserver((entries) => {
        const w = Math.round(entries?.[0]?.contentRect?.width ?? 0);
        if (w !== lastWidth) {
          lastWidth = w;
          this.syncComposerHeight();
        }
        if (this.agentPickerOpen) this.updateAgentPopoverPosition();
      });
      ro.observe(el);
      this._composerResizeObserver = ro;
    },
    detachComposerResizeObserver() {
      if (this._composerResizeObserver) {
        try { this._composerResizeObserver.disconnect(); } catch { /* ignore */ }
        this._composerResizeObserver = null;
      }
    },
    handleOutsideDomainMenu(e) {
      if (!this.domainMenuOpen) return;
      const wrap = this.$refs.domainPickerWrap;
      if (wrap && e?.target && wrap.contains(e.target)) return;
      this.domainMenuOpen = false;
    },
    isDomainMenuOpen() {
      return Boolean(this.domainMenuOpen);
    },
    closeDomainMenu({ restoreFocus = false } = {}) {
      if (!this.domainMenuOpen) return false;
      this.domainMenuOpen = false;
      if (restoreFocus) {
        this.$nextTick(() => this.$refs.domainTriggerRef?.focus?.());
      }
      return true;
    },
    toggleDomainMenu({ focusTarget = null } = {}) {
      const next = !this.domainMenuOpen;
      this.domainMenuOpen = next;
      if (next) {
        this.agentPickerOpen = false;
        this.$emit('hud-menu-open');
        this.$nextTick(() => {
          const menu = this.$refs.domainMenuEl;
          if (!menu) return;
          const items = Array.from(menu.querySelectorAll('[role="menuitemradio"]:not([disabled]), [role="menuitem"]:not([disabled])'));
          const activeItem = menu.querySelector('[aria-checked="true"]');
          if (focusTarget === 'first' && items[0]) {
            items[0].focus();
          } else if (focusTarget === 'last' && items.length) {
            items[items.length - 1].focus();
          } else if (focusTarget === 'active') {
            (activeItem || items[0])?.focus?.();
          }
          if (activeItem && typeof activeItem.scrollIntoView === 'function') {
            activeItem.scrollIntoView({ block: 'nearest' });
          }
        });
      }
    },
    onDomainTriggerClick(e) {
      // Keyboard-triggered click (Enter / Space) has detail === 0 -> move focus cleanly into the menu.
      this.toggleDomainMenu({ focusTarget: e?.detail === 0 ? 'active' : null });
    },
    onDomainTriggerKeydown(e) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const target = e.key === 'ArrowUp' ? 'last' : 'first';
        if (!this.domainMenuOpen) {
          this.toggleDomainMenu({ focusTarget: target });
        } else {
          const menu = this.$refs.domainMenuEl;
          const items = menu
            ? Array.from(menu.querySelectorAll('[role="menuitemradio"]:not([disabled]), [role="menuitem"]:not([disabled])'))
            : [];
          if (items.length) (target === 'last' ? items[items.length - 1] : items[0]).focus();
        }
      } else if (e.key === 'Escape' && this.domainMenuOpen) {
        e.preventDefault();
        e.stopPropagation();
        this.closeDomainMenu({ restoreFocus: true });
      }
    },
    onDomainMenuKeydown(e) {
      if (!this.domainMenuOpen) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        this.closeDomainMenu({ restoreFocus: true });
        return;
      }
      if (e.key === 'Tab') {
        this.domainMenuOpen = false;
        return;
      }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
      const menu = this.$refs.domainMenuEl;
      if (!menu) return;
      const items = Array.from(menu.querySelectorAll('[role="menuitemradio"]:not([disabled]), [role="menuitem"]:not([disabled])'));
      if (!items.length) return;
      e.preventDefault();
      const idx = items.indexOf(document.activeElement);
      if (e.key === 'Home') items[0].focus();
      else if (e.key === 'End') items[items.length - 1].focus();
      else if (e.key === 'ArrowDown') items[(idx + 1 + items.length) % items.length].focus();
      else if (e.key === 'ArrowUp') items[(idx - 1 + items.length) % items.length].focus();
    },
    onDomainPickerFocusOut(e) {
      if (!this.domainMenuOpen) return;
      const wrap = this.$refs.domainPickerWrap;
      const next = e?.relatedTarget;
      if (next && wrap && !wrap.contains(next)) {
        this.domainMenuOpen = false;
      }
    },
    selectDomainFromMenu(domainId) {
      this.domainMenuOpen = false;
      this.webStore.drawerCollapsed = false;
      if (this.inlineReaderActive) {
        this.webStore.closeClusterReader();
      }
      this.webStore.selectDomain(domainId);
      this.$nextTick(() => this.$refs.domainTriggerRef?.focus?.());
    },
    openPrefsFromDomainMenu() {
      this.domainMenuOpen = false;
      // Restore focus to the persistent trigger BEFORE opening the modal so CosmosWebPrefsModal
      // captures domainTriggerRef as `_previousActiveElement` and restores focus to it on close.
      this.$refs.domainTriggerRef?.focus?.();
      this.openPrefs();
    },
    toggleAgentPicker() {
      const next = !this.agentPickerOpen;
      this.agentPickerOpen = next;
      if (next) this.domainMenuOpen = false;
    },
    searchErrorLabel(errorCode) {
      if (errorCode === 'too_long') return t('cosmos.web.search.errorTooLong');
      if (errorCode === 'too_many_terms') return t('cosmos.web.search.errorTooManyTerms');
      return t('cosmos.web.search.errorInvalidSyntax');
    },
    highlightParts(text) {
      return splitNfkcHighlightSegments(text, this.searchHighlightTerms);
    },
    domainLabel(d) {
      if (!d) return '';
      return getLocale() === 'en'
        ? (d.labelEn || d.nameEn || d.labelZh || d.nameZh || d.name || d.id)
        : (d.labelZh || d.nameZh || d.labelEn || d.nameEn || d.name || d.id);
    },
    domainLabelById(domainId) {
      const d = (this.webStore.domains || []).find((x) => x.id === domainId)
        || this.enabledDomains.find((x) => x.id === domainId);
      return d ? this.domainLabel(d) : (domainId || '');
    },
    agentPlanetClass(agentId) {
      const p = (agentId && this.agentToPlanet?.[agentId]) ? this.agentToPlanet[agentId] : 'default';
      return `is-${p}`;
    },
    isAgentBriefingCapable(ag) {
      return Boolean(ag && ag.online && Array.isArray(ag.capabilities) && ag.capabilities.includes('cosmic_web_briefing'));
    },
    onMediaError(mediaOrUrl) {
      if (!mediaOrUrl) return;
      const proxyUrl = typeof mediaOrUrl === 'string'
        ? mediaOrUrl.trim()
        : (typeof mediaOrUrl === 'object' && typeof mediaOrUrl.proxyUrl === 'string' ? mediaOrUrl.proxyUrl.trim() : '');
      if (!proxyUrl) return;
      // Track failures strictly by exact proxyUrl so an expired/failed signature falls through to a fresh replacement token.
      const next = Object.create(null);
      if (this.failedMediaUrls) Object.assign(next, this.failedMediaUrls);
      next[proxyUrl] = true;
      this.failedMediaUrls = next;
    },
    syncComposerHeight() {
      const el = this.$refs.inlineDispatchInput;
      if (!el || !el.style) return;
      if (!this.composerInput) {
        el.style.height = '';
        if (this.agentPickerOpen) this.updateAgentPopoverPosition();
        return;
      }
      el.style.height = 'auto';
      const sh = Number(el.scrollHeight || 0);
      if (sh > 0) {
        const cssMax = typeof getComputedStyle === 'function' ? Number.parseFloat(getComputedStyle(el).maxHeight) : NaN;
        const maxH = Number.isFinite(cssMax) && cssMax > 0 ? cssMax : 112;
        el.style.height = `${Math.min(sh, maxH)}px`;
      }
      if (this.agentPickerOpen) this.updateAgentPopoverPosition();
    },
    resetComposerHeight() {
      const el = this.$refs.inlineDispatchInput;
      if (el && el.style) {
        el.style.height = '';
      }
    },
    onComposerInput() {
      this.syncComposerHeight();
    },
    onComposerEnter(e) {
      if (e.shiftKey || e.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      this.submitInlineFollowUp();
    },
    renderFollowUpHtml(text) {
      return text ? renderCosmicWebProse(String(text)) : '';
    },
    onLightboxFocusIn(e) {
      if (!this.webStore.lightboxMedia) return;
      const dialog = this.$refs.lightboxDialog;
      if (dialog && e.target && !dialog.contains(e.target)) {
        this.$refs.lightboxCloseBtn?.focus?.();
      }
    },
    onLightboxKeydown(e) {
      if (!this.webStore.lightboxMedia || this.globalModalOpen) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        this.webStore.closeLightbox();
        return;
      }
      if (e.key === 'Tab') {
        const dialog = this.$refs.lightboxDialog;
        if (!dialog) return;
        const focusables = Array.from(
          dialog.querySelectorAll('button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'),
        );
        if (!focusables.length) {
          e.preventDefault();
          dialog.focus();
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement;
        if (e.shiftKey) {
          if (active === first || !dialog.contains(active)) {
            e.preventDefault();
            last.focus();
          }
        } else if (active === last || !dialog.contains(active)) {
          e.preventDefault();
          first.focus();
        }
      }
    },
    applySearchDraft({ reveal = true } = {}) {
      const parsed = parseCosmicWebSearchQuery(this.searchDraft);
      if (!parsed.valid) {
        this.searchInputError = this.searchErrorLabel(parsed.errorCode);
        if (reveal) {
          this.webStore.drawerCollapsed = false;
          if (this.inlineReaderActive) this.webStore.closeClusterReader();
        }
        return;
      }
      this.searchInputError = '';
      this.webStore.setSearchQuery(this.searchDraft, { reveal });
    },
    onSearchInput() {
      if (this.searchTimer) clearTimeout(this.searchTimer);
      this.searchTimer = setTimeout(() => {
        this.searchTimer = null;
        this.applySearchDraft({ reveal: true });
      }, 220);
    },
    submitSearchNow() {
      this.clearSearchDebounce();
      this.applySearchDraft({ reveal: true });
    },
    onSearchEsc(e) {
      if (this.cornerPopoverOpen) {
        // Yield Escape to topmost Signal / Constants / Star Atlas popover first.
        return;
      }
      if (this.domainMenuOpen) {
        e.preventDefault();
        e.stopPropagation();
        this.closeDomainMenu({ restoreFocus: false });
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      if (this.searchDraft || this.webStore.searchQuery || this.searchInputError) {
        this.clearSearch();
      } else {
        this.$refs.searchInputRef?.blur?.();
      }
    },
    clearSearch() {
      this.searchDraft = '';
      this.searchInputError = '';
      this.clearSearchDebounce();
      this.webStore.setSearchQuery('', { reveal: false });
    },
    searchAcrossAllDomains() {
      this.webStore.drawerCollapsed = false;
      if (this.inlineReaderActive) {
        this.webStore.closeClusterReader();
      }
      this.webStore.selectDomain('all');
    },
    handleReaderRestoreFocus({ mode } = {}) {
      this.$nextTick(() => {
        if (mode === 'daily' && this.$refs.dailyBriefingBtn?.isConnected) {
          this.$refs.dailyBriefingBtn.focus();
          return;
        }
        if (this.inlineReaderActive && this.$refs.inlineExpandBtn?.isConnected) {
          this.$refs.inlineExpandBtn.focus();
          return;
        }
        if (this.$refs.drawerShell?.isConnected) {
          this.$refs.drawerShell.focus();
        }
      });
    },
    collapseDrawer({ restoreFocus = false } = {}) {
      this.webStore.drawerCollapsed = true;
      if (restoreFocus) {
        this.$nextTick(() => this.$refs.drawerExpandTabRef?.focus?.());
      }
    },
    onDrawerBeforeEnter(el) {
      this.isDrawerLeaving = false;
      if (el) {
        const shouldBeInert = Boolean(this.webStore.lightboxMedia);
        el.inert = shouldBeInert;
        if (shouldBeInert) el.setAttribute?.('inert', '');
        else el.removeAttribute?.('inert');
      }
    },
    onDrawerBeforeLeave(el) {
      this.isDrawerLeaving = true;
      if (el) {
        el.inert = true;
        el.setAttribute?.('inert', '');
      }
    },
    onDrawerAfterLeave() {
      this.isDrawerLeaving = false;
    },
    expandDrawer({ restoreFocus = false } = {}) {
      this.webStore.drawerCollapsed = false;
      if (restoreFocus) {
        this.$nextTick(() => {
          if (this.$refs.drawerCollapseBtn?.isConnected) {
            this.$refs.drawerCollapseBtn.focus();
          } else if (this.$refs.drawerShell?.isConnected) {
            this.$refs.drawerShell.focus();
          }
        });
      }
    },
    toggleDrawer() {
      if (this.webStore.drawerCollapsed) this.expandDrawer();
      else this.collapseDrawer();
    },
    openPrefs() {
      this.webStore.prefsModalOpen = true;
    },
    openDailyBriefing() {
      this.webStore.openDailyBriefing();
    },
    async triggerRefresh() {
      if (this.isOffline) {
        this.$emit('toast', t('cosmos.web.status.offlineHint'));
        return;
      }
      await this.webStore.refreshNow({ domainId: this.webStore.activeDomain, force: true });
      if (!this.webStore.error) {
        this.$emit('toast', t('cosmos.web.status.refreshed'));
      }
    },

    // Optical Filament Drag Resize Handle
    detachWindowResizeListeners() {
      window.removeEventListener('pointermove', this.moveDrawerResize);
      window.removeEventListener('pointerup', this.endDrawerResize);
      window.removeEventListener('pointercancel', this.endDrawerResize);
    },
    startDrawerResize(ev) {
      if (this.isCompact || (ev.button !== undefined && ev.button !== 0)) return;
      this.endDrawerResize();
      const handle = this.$refs.resizeHandleRef;
      this._activeResizeDrag = {
        pointerId: ev.pointerId,
        startX: ev.clientX,
        startWidth: this.effectiveDrawerWidth,
        moved: false,
      };
      try {
        handle?.setPointerCapture?.(ev.pointerId);
      } catch { /* ignore */ }
      window.addEventListener('pointermove', this.moveDrawerResize);
      window.addEventListener('pointerup', this.endDrawerResize);
      window.addEventListener('pointercancel', this.endDrawerResize);
    },
    moveDrawerResize(ev) {
      if (!ev || ev === this._lastResizeEvent) return;
      const drag = this._activeResizeDrag;
      if (!drag || (ev.pointerId != null && drag.pointerId != null && ev.pointerId !== drag.pointerId)) return;
      this._lastResizeEvent = ev;
      const delta = drag.startX - ev.clientX;
      if (!drag.moved) {
        if (Math.abs(delta) < 2) return;
        drag.moved = true;
        this.isDraggingResize = true;
        document.body.style.cursor = 'col-resize';
        this.$emit('drawer-resize-start');
      }
      const upper = this.resolvedMaxDrawerWidth;
      const nextWidth = Math.max(this.minDrawerWidth, Math.min(upper, Math.round(drag.startWidth + delta)));
      this.localDrawerWidth = nextWidth;
      this.webStore.setDrawerWidth(nextWidth, { persist: false });
      this.$emit('drawer-resize', nextWidth);
    },
    endDrawerResize(ev = null) {
      if (ev && ev === this._lastResizeEvent) return;
      const drag = this._activeResizeDrag;
      if (!drag) return;
      if (ev) this._lastResizeEvent = ev;
      this._activeResizeDrag = null;
      this.detachWindowResizeListeners();
      this.isDraggingResize = false;
      document.body.style.cursor = '';
      try {
        if (drag.pointerId != null) {
          this.$refs.resizeHandleRef?.releasePointerCapture?.(drag.pointerId);
        }
      } catch { /* ignore */ }
      if (drag.moved) {
        this.webStore.setDrawerWidth(this.effectiveDrawerWidth, { persist: true });
        this.$emit('drawer-resize-end', this.effectiveDrawerWidth);
      }
    },
    resetDrawerResize() {
      this.endDrawerResize();
      this.localDrawerWidth = null;
      this.webStore.resetDrawerWidth();
      this.$emit('drawer-resize-reset');
    },
    onResizeHandleKeydown(ev) {
      const step = 24;
      const baseWidth = this.effectiveDrawerWidth;
      const upper = this.resolvedMaxDrawerWidth;
      if (ev.key === 'ArrowLeft') {
        ev.preventDefault();
        const next = Math.min(upper, baseWidth + step);
        this.localDrawerWidth = next;
        this.webStore.setDrawerWidth(next);
        this.$emit('drawer-resize', next);
        this.$emit('drawer-resize-end', next);
      } else if (ev.key === 'ArrowRight') {
        ev.preventDefault();
        const next = Math.max(this.minDrawerWidth, baseWidth - step);
        this.localDrawerWidth = next;
        this.webStore.setDrawerWidth(next);
        this.$emit('drawer-resize', next);
        this.$emit('drawer-resize-end', next);
      } else if (ev.key === 'Home') {
        ev.preventDefault();
        this.resetDrawerResize();
      } else if (ev.key === 'End') {
        ev.preventDefault();
        const next = upper;
        this.localDrawerWidth = next;
        this.webStore.setDrawerWidth(next);
        this.$emit('drawer-resize', next);
        this.$emit('drawer-resize-end', next);
      }
    },

    // Onboarding
    toggleOnboardDomain(id) {
      const idx = this.onboardDomains.indexOf(id);
      if (idx >= 0) this.onboardDomains.splice(idx, 1);
      else this.onboardDomains.push(id);
    },
    async submitOnboarding(useDefaults = false) {
      if (this.onboardSubmitting || !this.builtInDomains.length) return;
      this.onboardSubmitting = true;
      try {
        const keywords = useDefaults
          ? []
          : String(this.onboardKeywordsInput || '').split(/[,，\n]+/).map((s) => s.trim()).filter(Boolean);
        const validIds = new Set(this.builtInDomains.map((d) => d.id));
        const defaultCatalogIds = this.builtInDomains.filter((d) => d.defaultEnabled).map((d) => d.id);
        const fallbackDefaults = defaultCatalogIds.length > 0
          ? defaultCatalogIds
          : this.builtInDomains.slice(0, 5).map((d) => d.id);
        const filteredDraft = this.onboardDomains.filter((id) => validIds.has(id));
        const domains = useDefaults || filteredDraft.length === 0
          ? fallbackDefaults
          : filteredDraft;
        await this.webStore.completeOnboarding({
          enabledDomains: domains,
          watchKeywords: keywords,
        });
        this.$emit('toast', t('cosmos.web.onboarding.readyToast'));
      } catch (err) {
        this.$emit('toast', err?.message || t('cosmos.web.prefs.saveFailed'));
      } finally {
        this.onboardSubmitting = false;
      }
    },

    // Feed & Reader interactions
    onCardEnter(item) {
      if (!item?.id) return;
      this.webStore.hoveredClusterId = item.id;
      this.webStore.emitPulse({ clusterId: item.id, domainId: item.domainId, count: 4 });
    },
    onCardLeave(item) {
      if (this.webStore.hoveredClusterId === item?.id) {
        this.webStore.hoveredClusterId = null;
      }
    },
    openStory(item) {
      if (!item?.id) return;
      this.webStore.openClusterReader(item.id, { expanded: false });
    },
    selectReaderTab(tab, options = {}) {
      this.webStore.setReaderTab(tab, {
        perspective: this.activePerspective,
        agentId: this.effectiveBriefingAgentId,
        ...options,
      });
    },
    activateAiFromArticleCta(options = {}) {
      this.selectReaderTab('ai', options);
      this.$nextTick(() => {
        this.$refs.inlineAiPanel?.focus?.();
      });
    },
    onReaderTabKeydown(e, currentTab) {
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        const target = currentTab === 'article' ? 'inlineTabAiBtn' : 'inlineTabArticleBtn';
        this.$refs[target]?.focus?.();
        return;
      }
      if (e.key === 'Home') {
        e.preventDefault();
        this.$refs.inlineTabArticleBtn?.focus?.();
        return;
      }
      if (e.key === 'End') {
        e.preventDefault();
        this.$refs.inlineTabAiBtn?.focus?.();
        return;
      }
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        this.selectReaderTab(currentTab);
      }
    },
    retryLoadArticle() {
      if (!this.activeCluster?.id) return;
      this.webStore.loadArticle(this.activeCluster.id, { force: true });
    },
    openAiSynthesize() {
      this.activateAiFromArticleCta({ mode: 'synthesize', force: true });
    },
    selectStorySource(src) {
      if (!this.activeCluster?.id || !src?.id) return;
      this.webStore.selectArticleSource(this.activeCluster.id, {
        itemId: src.id,
        url: src.url || null,
        perspective: this.activePerspective,
        agentId: this.effectiveBriefingAgentId,
      });
    },
    quickDispatchCard(item) {
      if (!item?.id) return;
      const agentId = this.effectiveDispatchAgentId;
      if (!agentId) {
        this.$emit('toast', t('cosmos.web.dispatch.noAgent'));
        return;
      }
      const title = item.headline || item.title || '';
      this.$emit('dispatch-to-planet', {
        agentId,
        planetId: this.agentToPlanet?.[agentId] || null,
        mode: 'fly',
        intent: 'deepdive',
        userNote: '',
        clusterId: item.id,
        headline: title,
        url: isSafeHttpUrl(item.primaryUrl || item.url) ? (item.primaryUrl || item.url) : null,
        summary: item.summaryExcerpt || item.excerpt || '',
      });
      this.$emit('toast', t('cosmos.web.dispatch.sentFly'));
    },
    focusSearch() {
      this.$nextTick(() => {
        this.$refs.searchInputRef?.focus?.();
      });
    },
    isSafeCitationUrl(url) {
      return isSafeHttpUrl(url);
    },
    switchPerspective(pId) {
      if (!pId || this.activePerspective === pId || !this.activeCluster?.id) return;
      this.activePerspective = pId;
      this.webStore.generateAiBrief(this.activeCluster.id, {
        perspective: pId,
        agentId: this.effectiveBriefingAgentId,
        research: !this.activeCluster?.isPrivateSource,
        force: true,
      });
    },
    regenerateReport() {
      if (!this.activeCluster?.id) return;
      this.webStore.generateAiBrief(this.activeCluster.id, {
        perspective: this.activePerspective,
        agentId: this.effectiveBriefingAgentId,
        research: !this.activeCluster?.isPrivateSource,
        force: true,
      });
    },
    selectAgent(agentId) {
      this.dispatchAgentId = agentId;
      this.agentPickerOpen = false;
      this.$nextTick(() => this.$refs.inlineAgentTrigger?.focus?.());
    },
    async submitInlineFollowUp(explicitQuestion = null) {
      const q = String(explicitQuestion ?? this.composerInput ?? '').trim();
      if (!q || !this.activeCluster?.id || this.webStore.followUpLoading) return;
      if (!this.canUseInlineFollowUp) {
        this.$emit('toast', t('cosmos.web.report.upgradeAgentHint'));
        return;
      }
      if (!explicitQuestion && q.length > COSMIC_WEB_FOLLOW_UP_MAX_LENGTH) {
        this.webStore.followUpError = t('cosmos.web.report.followUpTooLong');
        return;
      }
      const submittedClusterId = this.activeCluster.id;
      const prevFail = this.webStore.lastFailedFollowUp;
      if (!explicitQuestion) {
        this.composerInput = '';
        this.$nextTick(() => this.resetComposerHeight());
      }
      const entry = await this.webStore.askFollowUp(submittedClusterId, q, {
        agentId: this.effectiveFollowUpAgentId,
        perspective: this.activePerspective,
      });
      const failedMeta = this.webStore.lastFailedFollowUp;
      if (
        !entry
        && !explicitQuestion
        && failedMeta
        && failedMeta !== prevFail
        && failedMeta.clusterId === submittedClusterId
        && failedMeta.question === q
        && this.activeCluster?.id === submittedClusterId
        && !this.composerInput.trim()
      ) {
        this.composerInput = q;
        this.$nextTick(() => this.syncComposerHeight());
      }
      this.$nextTick(() => {
        const scroller = this.$refs.readerScrollRef;
        if (scroller) {
          scroller.scrollTop = scroller.scrollHeight;
        }
      });
    },
    dispatchFollowUpToPlanet(question) {
      const agentId = this.effectiveDispatchAgentId;
      if (!agentId) {
        this.$emit('toast', t('cosmos.web.dispatch.noAgent'));
        return;
      }
      const title = this.activeCluster?.headline || this.activeCluster?.title || '';
      this.$emit('dispatch-to-planet', {
        agentId,
        planetId: this.agentToPlanet?.[agentId] || null,
        mode: 'fly',
        intent: 'deepdive',
        userNote: '',
        aiFollowUp: String(question || '').trim() || null,
        clusterId: this.activeCluster?.id || null,
        headline: title,
        url: this.primarySafeUrl || null,
        summary: this.activeAiBrief?.tldr || this.activeCluster?.summaryExcerpt || '',
      });
      this.$emit('toast', t('cosmos.web.dispatch.sentFly'));
    },
    submitInlineDispatch(mode = 'fly') {
      const agentId = this.effectiveDispatchAgentId;
      if (!agentId) {
        this.$emit('toast', t('cosmos.web.dispatch.noAgent'));
        return;
      }
      const title = this.activeCluster?.headline || this.activeCluster?.title || '';
      const userNote = String(this.composerInput || '').trim();
      this.$emit('dispatch-to-planet', {
        agentId,
        planetId: this.agentToPlanet?.[agentId] || null,
        mode,
        intent: 'deepdive',
        userNote,
        aiFollowUp: null,
        clusterId: this.activeCluster?.id || null,
        headline: title,
        url: this.primarySafeUrl || null,
        summary: this.activeAiBrief?.tldr || this.activeCluster?.summaryExcerpt || '',
      });
      this.$emit('toast', mode === 'fly'
        ? t('cosmos.web.dispatch.sentFly')
        : t('cosmos.web.dispatch.sentBackground'));
      this.composerInput = '';
      this.$nextTick(() => this.resetComposerHeight());
    },
    formatTime(ts) {
      if (!ts) return '';
      try {
        const d = new Date(ts);
        if (Number.isNaN(d.getTime())) return '';
        const diffMin = Math.max(0, Math.round((Date.now() - d.getTime()) / 60000));
        if (diffMin < 1) return t('cosmos.web.time.justNow');
        if (diffMin < 60) return t('cosmos.web.time.minutesAgo', { count: diffMin });
        const diffHr = Math.round(diffMin / 60);
        if (diffHr < 24) return t('cosmos.web.time.hoursAgo', { count: diffHr });
        return d.toLocaleDateString(getLocale() === 'en' ? 'en-US' : 'zh-CN', { month: 'short', day: 'numeric' });
      } catch {
        return '';
      }
    },

    // Global Keyboard Shortcuts
    handleGlobalKeydown(e) {
      if (!this.visible || this.globalModalOpen) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (isEditableElement(e.target)) return;

      const key = e.key;
      if (key === 'Escape') {
        if (e.defaultPrevented) return;
        if (this.webStore.lightboxMedia) {
          this.webStore.closeLightbox();
          e.preventDefault();
        } else if (this.webStore.prefsModalOpen) {
          this.webStore.prefsModalOpen = false;
          e.preventDefault();
        } else if (this.webStore.dailyBriefingOpen) {
          this.webStore.closeDailyBriefing();
          e.preventDefault();
        } else if (this.webStore.readerExpanded) {
          this.webStore.readerExpanded = false;
          e.preventDefault();
        } else if (this.cornerPopoverOpen) {
          // Let CosmosPage close the topmost Signal / Constants popover or Star Atlas before touching drawer sub-state.
          return;
        } else if (this.domainMenuOpen) {
          this.closeDomainMenu({ restoreFocus: true });
          e.preventDefault();
        } else if (this.agentPickerOpen) {
          this.agentPickerOpen = false;
          this.$nextTick(() => this.$refs.inlineAgentTrigger?.focus?.());
          e.preventDefault();
        } else if (this.webStore.readerOpen) {
          this.webStore.closeClusterReader();
          e.preventDefault();
        }
        return;
      }

      if (
        this.cornerPopoverOpen
        || this.domainMenuOpen
        || this.webStore.prefsModalOpen
        || this.webStore.dailyBriefingOpen
        || this.webStore.lightboxMedia
      ) return;

      const items = this.displayFeedItems;
      const resolveFeedTargetId = () => {
        if (this.feedScopeStale || !items.length) return null;
        const allowedIds = new Set(items.map((it) => it && it.id).filter(Boolean));
        for (const cand of [this.webStore.cursorClusterId, this.webStore.selectedClusterId, items[this.focusedFeedIdx]?.id]) {
          if (cand && allowedIds.has(cand)) return cand;
        }
        return null;
      };
      if (key === 'j' || key === 'J') {
        if (!items.length) return;
        e.preventDefault();
        const cursorIdx = this.webStore.cursorClusterId
          ? items.findIndex((it) => it && it.id === this.webStore.cursorClusterId)
          : -1;
        const baseIdx = cursorIdx >= 0 ? cursorIdx : this.focusedFeedIdx;
        this.focusedFeedIdx = Math.min(items.length - 1, baseIdx + 1);
        const item = items[this.focusedFeedIdx];
        if (item) {
          this.webStore.cursorClusterId = item.id;
          if (!this.webStore.readerOpen) this.webStore.selectedClusterId = item.id;
          this.webStore.hoveredClusterId = item.id;
          this.webStore.emitPulse({ clusterId: item.id, domainId: item.domainId, count: 6 });
        }
      } else if (key === 'k' || key === 'K') {
        if (!items.length) return;
        e.preventDefault();
        const cursorIdx = this.webStore.cursorClusterId
          ? items.findIndex((it) => it && it.id === this.webStore.cursorClusterId)
          : -1;
        const baseIdx = cursorIdx >= 0 ? cursorIdx : this.focusedFeedIdx;
        this.focusedFeedIdx = Math.max(0, baseIdx <= 0 ? 0 : baseIdx - 1);
        const item = items[this.focusedFeedIdx];
        if (item) {
          this.webStore.cursorClusterId = item.id;
          if (!this.webStore.readerOpen) this.webStore.selectedClusterId = item.id;
          this.webStore.hoveredClusterId = item.id;
          this.webStore.emitPulse({ clusterId: item.id, domainId: item.domainId, count: 6 });
        }
      } else if (key === 'Enter') {
        if (e.target?.closest?.('button, a, input, select, textarea, [role="button"]')) return;
        const targetId = resolveFeedTargetId();
        if (targetId && !this.webStore.readerOpen) {
          e.preventDefault();
          this.webStore.openClusterReader(targetId, { expanded: false });
        }
      } else if (key === 's' || key === 'S') {
        const targetId = (this.webStore.readerOpen && this.webStore.readerClusterId)
          ? this.webStore.readerClusterId
          : resolveFeedTargetId();
        if (targetId) {
          e.preventDefault();
          this.webStore.toggleBookmark(targetId);
        }
      } else if (key === 'e' || key === 'E') {
        if (this.webStore.readerOpen) {
          e.preventDefault();
          this.webStore.readerExpanded = !this.webStore.readerExpanded;
        }
      } else if (key === 'r' || key === 'R') {
        e.preventDefault();
        this.triggerRefresh();
      }
    },
  },
  template: `
    <div
      v-if="visible"
      class="cosmos-web-scope cw-overlay"
      :class="{
        'is-compact': isCompact,
        'is-hud-stacked': isHudStacked,
        'is-drawer-collapsed': webStore.drawerCollapsed,
        'is-drawer-open': !webStore.drawerCollapsed,
        'is-resizing': isDraggingResize,
        'is-modal-open': isModalOpen,
      }"
      :style="overlayStyleVars"
      role="region"
      :aria-label="$t('cosmos.web.regionLabel')"
    >
      <!-- Top Floating Atmospheric HUD Bar (Single-Row aligned with Voyage Bar & Corner Actions) -->
      <div class="cw-hud-slot" :class="{ 'is-menu-open': domainMenuOpen }" :inert="Boolean(webStore.lightboxMedia)">
        <header
          class="cw-hud-bar"
          @pointerdown.stop
          @wheel.stop
        >
          <!-- Subscription & Focus Dropdown Menu -->
          <div
            ref="domainPickerWrap"
            class="cw-domain-picker"
            :class="{ 'is-open': domainMenuOpen }"
            @focusout="onDomainPickerFocusOut"
          >
            <button
              ref="domainTriggerRef"
              type="button"
              class="cw-domain-trigger"
              aria-haspopup="menu"
              :aria-expanded="domainMenuOpen ? 'true' : 'false'"
              aria-controls="cw-domain-dropdown-menu"
              :aria-label="$t('cosmos.web.filter.domainsLabel') + ' · ' + activeFilterMeta.label"
              @click="onDomainTriggerClick"
              @keydown="onDomainTriggerKeydown"
            >
              <span v-if="activeFilterMeta.isStar" class="cw-domain-star" aria-hidden="true">★</span>
              <span v-else class="cw-dot" :class="activeFilterMeta.dotClass" aria-hidden="true"></span>
              <span class="cw-domain-trigger-label">{{ activeFilterMeta.label }}</span>
              <span v-if="activeFilterMeta.count > 0" class="cw-pill-count">{{ activeFilterMeta.count }}</span>
              <svg class="cw-domain-caret" :class="{ 'is-open': domainMenuOpen }" viewBox="0 0 16 16" aria-hidden="true">
                <path d="M4.5 6.5 8 10l3.5-3.5" />
              </svg>
            </button>

            <div
              v-if="domainMenuOpen"
              id="cw-domain-dropdown-menu"
              ref="domainMenuEl"
              class="cw-domain-menu"
              role="menu"
              :aria-label="$t('cosmos.web.filter.domainsLabel')"
              @pointerdown.stop
              @wheel.stop
              @keydown="onDomainMenuKeydown"
            >
              <!-- Quick Views (All / Unread / Watch Hits / Saved) -->
              <div class="cw-domain-quick-grid" role="group" :aria-label="$t('cosmos.web.filter.domainsLabel')">
                <button
                  type="button"
                  role="menuitemradio"
                  tabindex="-1"
                  class="cw-domain-quick-item"
                  :class="{ 'is-active': webStore.activeDomain === 'all' }"
                  :aria-checked="webStore.activeDomain === 'all' ? 'true' : 'false'"
                  @click="selectDomainFromMenu('all')"
                >
                  <span class="cw-dot cw-dot-cyan" aria-hidden="true"></span>
                  <span class="cw-domain-item-name">{{ $t('cosmos.web.filter.all') }}</span>
                  <span v-if="webStore.stats.totalClusters" class="cw-pill-count">{{ webStore.stats.totalClusters }}</span>
                </button>

                <button
                  type="button"
                  role="menuitemradio"
                  tabindex="-1"
                  class="cw-domain-quick-item"
                  :class="{ 'is-active': webStore.activeDomain === 'unread' }"
                  :aria-checked="webStore.activeDomain === 'unread' ? 'true' : 'false'"
                  @click="selectDomainFromMenu('unread')"
                >
                  <span class="cw-dot cw-dot-teal" aria-hidden="true"></span>
                  <span class="cw-domain-item-name">{{ $t('cosmos.web.filter.unread') }}</span>
                  <span v-if="webStore.stats.unreadCount > 0" class="cw-pill-count">{{ webStore.stats.unreadCount }}</span>
                </button>

                <button
                  type="button"
                  role="menuitemradio"
                  tabindex="-1"
                  class="cw-domain-quick-item"
                  :class="{ 'is-active': webStore.activeDomain === 'watch' }"
                  :aria-checked="webStore.activeDomain === 'watch' ? 'true' : 'false'"
                  @click="selectDomainFromMenu('watch')"
                >
                  <span class="cw-dot cw-dot-gold" aria-hidden="true"></span>
                  <span class="cw-domain-item-name">{{ $t('cosmos.web.filter.watch') }}</span>
                  <span v-if="webStore.stats.watchHitCount > 0" class="cw-pill-count">{{ webStore.stats.watchHitCount }}</span>
                </button>

                <button
                  type="button"
                  role="menuitemradio"
                  tabindex="-1"
                  class="cw-domain-quick-item"
                  :class="{ 'is-active': webStore.activeDomain === 'bookmarked' }"
                  :aria-checked="webStore.activeDomain === 'bookmarked' ? 'true' : 'false'"
                  @click="selectDomainFromMenu('bookmarked')"
                >
                  <span class="cw-domain-star" aria-hidden="true">★</span>
                  <span class="cw-domain-item-name">{{ $t('cosmos.web.filter.bookmarked') }}</span>
                  <span v-if="webStore.stats.bookmarkedCount > 0" class="cw-pill-count">{{ webStore.stats.bookmarkedCount }}</span>
                </button>
              </div>

              <div class="cw-domain-menu-head">
                <span>{{ $t('cosmos.web.filter.subscribedHeading') }}</span>
                <span class="cw-domain-menu-total">{{ enabledDomains.length }}</span>
              </div>

              <div class="cw-domain-menu-list">
                <button
                  v-for="d in enabledDomains"
                  :key="d.id"
                  type="button"
                  role="menuitemradio"
                  tabindex="-1"
                  class="cw-domain-menu-item"
                  :class="{ 'is-active': webStore.activeDomain === d.id }"
                  :aria-checked="webStore.activeDomain === d.id ? 'true' : 'false'"
                  @click="selectDomainFromMenu(d.id)"
                >
                  <span class="cw-dot" :class="'cw-dot-' + (d.colorToken || 'cyan')" aria-hidden="true"></span>
                  <span class="cw-domain-item-name">{{ domainLabel(d) }}</span>
                  <span v-if="d.isCustom" class="cw-domain-custom-tag">{{ $t('cosmos.web.filter.customBadge') }}</span>
                  <span v-if="d.unreadCount > 0" class="cw-pill-count">{{ d.unreadCount }}</span>
                  <span v-if="webStore.activeDomain === d.id" class="cw-domain-check" aria-hidden="true">✓</span>
                </button>

                <button
                  v-if="!enabledDomains.length"
                  type="button"
                  role="menuitem"
                  tabindex="-1"
                  class="cw-domain-menu-empty"
                  @click="openPrefsFromDomainMenu"
                >{{ $t('cosmos.web.filter.noDomainsHint') }}</button>
              </div>

              <div class="cw-domain-menu-foot">
                <button
                  type="button"
                  role="menuitem"
                  tabindex="-1"
                  class="cw-domain-manage-btn"
                  @click="openPrefsFromDomainMenu"
                >
                  <svg class="cw-btn-svg" viewBox="0 0 16 16" aria-hidden="true">
                    <path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11" />
                    <circle cx="5.5" cy="4.5" r="1.4" />
                    <circle cx="10.5" cy="8" r="1.4" />
                    <circle cx="6.5" cy="11.5" r="1.4" />
                  </svg>
                  <span>{{ $t('cosmos.web.filter.manageDomains') }}</span>
                </button>
              </div>
            </div>
          </div>

          <span class="cw-hud-divider" aria-hidden="true"></span>

          <div class="cw-hud-controls">
            <div class="cw-search-box" :class="{ 'is-active': Boolean(activeSearchQuery), 'is-error': Boolean(searchInputError), 'is-loading': webStore.feedLoading && Boolean(activeSearchQuery) }">
              <svg class="cw-search-icon" viewBox="0 0 16 16" aria-hidden="true">
                <circle cx="7" cy="7" r="4.6" />
                <path d="M10.5 10.5 13.8 13.8" />
              </svg>
              <input
                ref="searchInputRef"
                v-model="searchDraft"
                type="search"
                :maxlength="COSMIC_WEB_SEARCH_MAX_LENGTH"
                class="cw-search-input"
                :aria-invalid="searchInputError ? 'true' : undefined"
                :placeholder="$t('cosmos.web.search.placeholderShort')"
                :aria-label="$t('cosmos.web.search.placeholder')"
                @input="onSearchInput"
                @keydown.enter.prevent="submitSearchNow"
                @keydown.esc="onSearchEsc"
              />
              <span v-if="webStore.feedLoading && activeSearchQuery" class="cw-spinner cw-spinner-xs cw-search-spinner" aria-hidden="true"></span>
              <button
                v-else-if="searchDraft || activeSearchQuery || searchInputError"
                type="button"
                class="cw-search-clear"
                :aria-label="$t('cosmos.web.action.clear')"
                @click="clearSearch"
              >×</button>
            </div>

            <button
              ref="dailyBriefingBtn"
              type="button"
              class="cw-hud-btn cw-hud-btn-accent"
              :title="$t('cosmos.web.intelligence.title')"
              :aria-label="webStore.intelligenceSignals?.length ? $t('cosmos.web.intelligence.title') + ' · ' + $t('cosmos.web.intelligence.unread') : $t('cosmos.web.intelligence.title')"
              @click="openDailyBriefing"
            >
              <span class="cw-hud-btn-glyph" aria-hidden="true">✦</span>
              <span class="cw-hud-btn-text">{{ $t('cosmos.web.intelligence.title') }}</span>
              <span v-if="webStore.intelligenceSignals?.length" class="cw-dot cw-dot-cyan" aria-hidden="true"></span>
            </button>

            <button
              type="button"
              class="cw-hud-btn"
              :class="{ 'is-spinning': webStore.refreshing }"
              :disabled="webStore.refreshing"
              :title="$t('cosmos.web.hud.refresh')"
              :aria-label="$t('cosmos.web.hud.refresh')"
              @click="triggerRefresh"
            >
              <span class="cw-refresh-glyph" aria-hidden="true">↻</span>
              <span class="cw-hud-btn-label">{{ $t('cosmos.web.hud.refresh') }}</span>
            </button>

            <button
              type="button"
              class="cw-hud-btn"
              :title="$t('cosmos.web.hud.customize')"
              :aria-label="$t('cosmos.web.hud.customize')"
              @click="openPrefs"
            >
              <svg class="cw-btn-svg" viewBox="0 0 16 16" aria-hidden="true">
                <path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11" />
                <circle cx="5.5" cy="4.5" r="1.4" />
                <circle cx="10.5" cy="8" r="1.4" />
                <circle cx="6.5" cy="11.5" r="1.4" />
              </svg>
              <span class="cw-hud-btn-label">{{ $t('cosmos.web.hud.customize') }}</span>
            </button>
          </div>
        </header>
      </div>

      <!-- Offline / Stale Banner -->
      <div v-if="isOffline" class="cw-status-banner" role="status" aria-live="polite" @pointerdown.stop>
        <span>{{ $t('cosmos.web.status.offlineHint') }}</span>
      </div>

      <!-- Persistent Graph Sync Error Banner (shown when drawer is retracted so retry stays reachable on both desktop & mobile) -->
      <div
        v-else-if="webStore.graphError && !webStore.graphLoading && webStore.drawerCollapsed"
        class="cw-status-banner cw-graph-error-banner"
        role="status"
        aria-live="polite"
        @pointerdown.stop
      >
        <span>{{ $t('cosmos.web.search.graphSyncFailed') }}</span>
        <button
          type="button"
          class="cw-text-btn cw-search-scope-btn cw-graph-retry-btn"
          @click="webStore.retryCurrentScope()"
        >{{ $t('cosmos.web.search.retryGraph') }}</button>
      </div>

      <!-- First-Time Interactive Interest Onboarding Card (Supports all 9 Built-in Domains) -->
      <section
        v-if="showOnboarding"
        class="cw-onboarding-card"
        role="region"
        :aria-label="$t('cosmos.web.onboarding.title')"
        @pointerdown.stop
        @wheel.stop
      >
        <h2 class="cw-onboarding-title">{{ $t('cosmos.web.onboarding.title') }}</h2>
        <p class="cw-onboarding-subtitle">{{ $t('cosmos.web.onboarding.subtitle') }}</p>

        <div class="cw-onboarding-grid">
          <button
            v-for="d in builtInDomains"
            :key="d.id"
            type="button"
            class="cw-onboard-domain"
            :class="['cw-tone-' + (d.colorToken || 'cyan'), { 'is-selected': onboardDomains.includes(d.id) }]"
            :aria-pressed="onboardDomains.includes(d.id)"
            @click="toggleOnboardDomain(d.id)"
          >
            <div class="cw-onboard-domain-head">
              <span class="cw-dot" :class="'cw-dot-' + (d.colorToken || 'cyan')"></span>
              <strong>{{ domainLabel(d) }}</strong>
            </div>
            <div v-if="Array.isArray(d.sources) && d.sources.length" class="cw-onboard-sources">
              <span v-for="s in d.sources.slice(0, 3)" :key="s.id" class="cw-mini-tag">{{ s.name || s.id }}</span>
            </div>
          </button>
        </div>

        <div class="cw-field-group">
          <label class="cw-field-label">{{ $t('cosmos.web.onboarding.keywordsLabel') }}</label>
          <input
            v-model="onboardKeywordsInput"
            type="text"
            class="cw-input"
            :placeholder="$t('cosmos.web.onboarding.keywordsPlaceholder')"
          />
        </div>

        <div class="cw-onboarding-actions">
          <button
            type="button"
            class="cw-btn cw-btn-primary"
            :disabled="onboardSubmitting || !builtInDomains.length"
            @click="submitOnboarding(false)"
          >{{ onboardSubmitting ? $t('cosmos.web.prefs.saving') : $t('cosmos.web.onboarding.igniteCta') }}</button>
          <button
            type="button"
            class="cw-btn cw-btn-subtle"
            :disabled="onboardSubmitting || !builtInDomains.length"
            @click="submitOnboarding(true)"
          >{{ $t('cosmos.web.onboarding.useDefaultsCta') }}</button>
        </div>
      </section>

      <!-- Floating 3D Star Hover Preview Tooltip -->
      <aside
        v-if="hoveredPreview"
        class="cw-hover-preview"
        aria-live="polite"
      >
        <div class="cw-hover-meta">
          <span v-if="hoveredPreview.domainId" class="cw-badge" :class="'cw-tone-' + (hoveredPreview.colorToken || 'cyan')">
            {{ domainLabelById(hoveredPreview.domainId) }}
          </span>
          <span v-if="hoveredPreview.itemCount">{{ $t('cosmos.web.feed.sourcesCount', { count: hoveredPreview.itemCount }) }}</span>
          <span v-if="hoveredPreview.publishedAt">{{ formatTime(hoveredPreview.publishedAt) }}</span>
        </div>
        <div class="cw-hover-headline">{{ hoveredPreview.headline || hoveredPreview.title || hoveredPreview.labelZh }}</div>
      </aside>

      <!-- 3D Semantic Zoom & LOD Micro-Control Dock (Bottom-Left) -->
      <div
        class="cw-zoom-dock"
        :inert="Boolean(webStore.lightboxMedia)"
        role="group"
        :aria-label="$t('cosmos.web.zoom.dockLabel')"
        @pointerdown.stop
        @wheel.stop
      >
        <button
          type="button"
          class="cw-zoom-btn"
          :title="$t('cosmos.web.zoom.out')"
          :aria-label="$t('cosmos.web.zoom.out')"
          @click="$emit('web-zoom-delta', -0.25)"
        >−</button>
        <span class="cw-zoom-readout">{{ zoomDisplayLabel }}</span>
        <button
          type="button"
          class="cw-zoom-btn"
          :title="$t('cosmos.web.zoom.in')"
          :aria-label="$t('cosmos.web.zoom.in')"
          @click="$emit('web-zoom-delta', 0.25)"
        >+</button>
        <span class="cw-zoom-sep" aria-hidden="true"></span>
        <button
          type="button"
          class="cw-zoom-reset"
          @click="$emit('web-zoom-reset')"
        >{{ $t('cosmos.web.zoom.reset') }}</button>
        <template v-if="webStore.graphError && !webStore.graphLoading">
          <span class="cw-zoom-sep" aria-hidden="true"></span>
          <button
            type="button"
            class="cw-zoom-reset cw-zoom-graph-retry"
            @click="webStore.retryCurrentScope()"
          >{{ $t('cosmos.web.search.retryGraph') }}</button>
        </template>
      </div>

      <!-- Right-Edge Re-Expand Tab when Drawer is Retracted -->
      <button
        v-if="webStore.drawerCollapsed"
        ref="drawerExpandTabRef"
        type="button"
        class="cw-drawer-expand-tab"
        :inert="Boolean(webStore.lightboxMedia)"
        :title="$t('cosmos.web.hud.expandDrawer')"
        :aria-label="$t('cosmos.web.hud.expandDrawer')"
        @pointerdown.stop
        @wheel.stop
        @click="expandDrawer({ restoreFocus: true })"
      >
        <svg class="cw-expand-chevron" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M10.5 3.5 6 8l4.5 4.5" />
        </svg>
        <span class="cw-expand-label">{{ $t('cosmos.web.hud.panelShort') }}</span>
        <span v-if="webStore.stats.unreadCount > 0" class="cw-expand-badge">{{ webStore.stats.unreadCount > 999 ? '999+' : webStore.stats.unreadCount }}</span>
      </button>

      <!-- Feathered Full-Height Right Intelligence Drawer (Solar-System Aesthetic) -->
      <transition
        name="cw-drawer-slide"
        @before-enter="onDrawerBeforeEnter"
        @before-leave="onDrawerBeforeLeave"
        @after-leave="onDrawerAfterLeave"
        @leave-cancelled="onDrawerAfterLeave"
      >
        <aside
          v-if="!webStore.drawerCollapsed"
          ref="drawerShell"
          class="cw-drawer"
          :class="{ 'is-resizing': isDraggingResize, 'is-leaving': isDrawerLeaving }"
          :inert="Boolean(webStore.lightboxMedia || isDrawerLeaving)"
          role="complementary"
          tabindex="-1"
          :aria-label="$t('cosmos.web.drawer.label')"
          @pointerdown.stop
          @wheel.stop
        >
        <!-- Left-Edge Optical Filament Drag Resize Handle -->
        <div
          v-if="!isCompact"
          ref="resizeHandleRef"
          class="cw-drawer-resize-handle"
          :class="{ 'is-dragging': isDraggingResize }"
          role="separator"
          aria-orientation="vertical"
          tabindex="0"
          :aria-label="$t('cosmos.web.drawer.resize')"
          :title="$t('cosmos.web.drawer.resize')"
          :aria-valuemin="minDrawerWidth"
          :aria-valuemax="resolvedMaxDrawerWidth"
          :aria-valuenow="effectiveDrawerWidth"
          @pointerdown.stop="startDrawerResize"
          @pointermove="moveDrawerResize"
          @pointerup="endDrawerResize"
          @pointercancel="endDrawerResize"
          @lostpointercapture="endDrawerResize"
          @keydown="onResizeHandleKeydown"
          @dblclick.stop="resetDrawerResize"
        ></div>

        <!-- MODE 1: Inline AI Deep Intelligence Report -->
        <template v-if="inlineReaderActive">
          <div class="cw-drawer-head">
            <button
              type="button"
              class="cw-text-btn"
              @click="webStore.closeClusterReader()"
            >← {{ $t('cosmos.web.reader.backToFeed') }}</button>

            <div class="cw-drawer-header-right">
              <button
                ref="inlineExpandBtn"
                type="button"
                class="cw-text-btn"
                @click="webStore.readerExpanded = true"
              >{{ $t('cosmos.web.reader.expandCentered') }}</button>
              <button
                type="button"
                class="cw-icon-btn"
                :class="{ 'is-active': isActiveClusterBookmarked }"
                :aria-label="$t('cosmos.web.action.bookmark')"
                @click="activeCluster && webStore.toggleBookmark(activeCluster.id)"
              >{{ isActiveClusterBookmarked ? '★' : '☆' }}</button>
              <button
                ref="drawerCollapseBtn"
                type="button"
                class="cw-icon-btn cw-drawer-collapse-btn"
                :title="$t('cosmos.web.hud.collapseDrawer')"
                :aria-label="$t('cosmos.web.hud.collapseDrawer')"
                @click="collapseDrawer({ restoreFocus: true })"
              >
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M5.5 3.5 10 8l-4.5 4.5M12.5 3.5v9" />
                </svg>
              </button>
            </div>
          </div>

          <div ref="readerScrollRef" class="cw-drawer-scroll cw-report-body">
            <!-- Graph Sync Error Strip inside scrollable body so short viewports never clip the footer composer -->
            <div v-if="webStore.graphError && !webStore.graphLoading" class="cw-search-context cw-search-context-inline is-error" role="status" aria-live="polite">
              <span class="cw-search-context-text">{{ $t('cosmos.web.search.graphSyncFailed') }}</span>
              <div class="cw-search-context-actions">
                <button
                  type="button"
                  class="cw-text-btn cw-search-scope-btn cw-graph-retry-btn"
                  @click="webStore.retryCurrentScope()"
                >{{ $t('cosmos.web.search.retryGraph') }}</button>
              </div>
            </div>

            <!-- Grounded Header & Source Footnotes (0ms Immediate) -->
            <div class="cw-report-meta-top">
              <span v-if="activeCluster?.domainId" class="cw-report-domain">
                <span class="cw-dot" :class="'cw-dot-' + (activeCluster?.colorToken || 'cyan')"></span>
                <span>{{ domainLabelById(activeCluster.domainId) }}</span>
              </span>
              <span v-if="activeCluster?.publishedAt" class="cw-report-time">{{ formatTime(activeCluster.publishedAt) }}</span>
              <span v-if="activeCluster?.isPrivateSource" class="cw-verified-tag">
                {{ $t('cosmos.web.report.privateLocalBadge') }}
              </span>
              <span v-else-if="isAiTab && activeBriefEvidenceCount > 0" class="cw-verified-tag">
                ✦ {{ $t('cosmos.web.report.webVerified', { count: activeBriefEvidenceCount }) }}
              </span>
            </div>

            <h2 class="cw-report-headline">{{ activeCluster?.headline || activeCluster?.title || '' }}</h2>

            <!-- Source Switcher & Subtle External Verification Links -->
            <div v-if="sourceFootnotes.length" class="cw-source-footnotes">
              <span class="cw-footnote-label">{{ $t('cosmos.web.report.sourcesLabel') }}</span>
              <template v-for="(src, idx) in sourceFootnotes" :key="src.id">
                <button
                  v-if="sourceFootnotes.length > 1"
                  type="button"
                  class="cw-footnote-switch"
                  :class="{ 'is-active': (activeSelectedItem?.id || sourceFootnotes[0]?.id) === src.id }"
                  @click="selectStorySource(src)"
                >{{ src.name }}</button>
                <span v-else-if="!src.url" class="cw-footnote-text">{{ src.name }}</span>
                <a
                  v-if="src.url"
                  :href="src.url"
                  target="_blank"
                  rel="noopener noreferrer"
                  class="cw-footnote-link"
                  :aria-label="src.name"
                >{{ sourceFootnotes.length > 1 ? '↗' : (src.name + ' ↗') }}</a>
                <span v-if="idx < sourceFootnotes.length - 1" class="cw-footnote-dot" aria-hidden="true">·</span>
              </template>
            </div>

            <!-- Reader Mode Switcher: Original Text & Images (Default) vs On-Demand AI Brief -->
            <div class="cw-reader-mode-bar">
              <div class="cw-reader-tabs" role="tablist" :aria-label="$t('cosmos.web.reader.modeGroupLabel')">
                <button
                  id="cw-inline-tab-article"
                  ref="inlineTabArticleBtn"
                  type="button"
                  role="tab"
                  aria-controls="cw-inline-panel-article"
                  :tabindex="isArticleTab ? 0 : -1"
                  class="cw-reader-tab cw-reader-tab-article"
                  :class="{ 'is-active': isArticleTab }"
                  :aria-selected="isArticleTab"
                  @click="selectReaderTab('article')"
                  @keydown="onReaderTabKeydown($event, 'article')"
                >{{ $t('cosmos.web.reader.tabArticleShort') }}</button>
                <button
                  id="cw-inline-tab-ai"
                  ref="inlineTabAiBtn"
                  type="button"
                  role="tab"
                  aria-controls="cw-inline-panel-ai"
                  :tabindex="isAiTab ? 0 : -1"
                  class="cw-reader-tab cw-reader-tab-ai"
                  :class="{ 'is-active': isAiTab }"
                  :aria-selected="isAiTab"
                  @click="selectReaderTab('ai')"
                  @keydown="onReaderTabKeydown($event, 'ai')"
                >
                  <span v-if="webStore.aiBriefLoading" class="cw-spinner cw-spinner-xs" aria-hidden="true"></span>
                  <span v-else aria-hidden="true">✦</span>
                  <span>{{ $t('cosmos.web.reader.tabAi') }}</span>
                  <span v-if="!isAiTab && activeAiBrief && !webStore.aiBriefLoading" class="cw-tab-ready-dot" aria-hidden="true"></span>
                </button>
              </div>

              <div class="cw-reader-mode-actions">
                <a
                  v-if="isArticleTab && primarySafeUrl"
                  :href="primarySafeUrl"
                  target="_blank"
                  rel="noopener noreferrer"
                  class="cw-text-btn cw-open-origin-link"
                >{{ $t('cosmos.web.reader.openOriginal') }} ↗</a>
                <button
                  v-if="isAiTab"
                  type="button"
                  class="cw-text-btn cw-regen-btn"
                  :disabled="webStore.aiBriefLoading"
                  @click="regenerateReport"
                >↻ {{ $t('cosmos.web.ai.regenerate') }}</button>
              </div>
            </div>

            <!-- PRIMARY VIEW: Clean Original Article (Text + Proxied Inline Images, Never Loads Source Website) -->
            <div
              v-if="isArticleTab"
              id="cw-inline-panel-article"
              ref="inlineArticlePanel"
              role="tabpanel"
              aria-labelledby="cw-inline-tab-article"
              tabindex="-1"
              class="cw-reader-tabpanel"
            >
              <template v-if="webStore.articleLoading">
                <blockquote v-if="fallbackExcerpt" class="cw-pull-quote cw-immediate-excerpt">
                  <p>{{ fallbackExcerpt }}</p>
                </blockquote>
                <section v-if="articleFallbackMedia.length" class="cw-media-section">
                  <div class="cw-media-strip">
                    <button
                      v-for="(m, idx) in articleFallbackMedia"
                      :key="m.proxyUrl + idx"
                      type="button"
                      class="cw-media-tile"
                      @click="webStore.openLightbox(m)"
                    >
                      <img
                        :src="m.proxyUrl"
                        :alt="m.caption || activeCluster?.headline || ''"
                        loading="lazy"
                        class="cw-media-img"
                        @error="onMediaError(m)"
                      />
                      <span v-if="m.kind === 'gif'" class="cw-gif-badge">{{ $t('cosmos.web.report.gifBadge') }}</span>
                    </button>
                  </div>
                </section>
                <div class="cw-shimmer-block" role="status" aria-live="polite">
                  <p class="cw-shimmer-label">
                    <span class="cw-spinner cw-spinner-sm" aria-hidden="true"></span>
                    <span>{{ $t('cosmos.web.reader.loadingOriginal') }}</span>
                  </p>
                  <div class="cw-shimmer-line is-wide"></div>
                  <div class="cw-shimmer-line is-mid"></div>
                  <div class="cw-shimmer-line is-short"></div>
                </div>
              </template>

              <div v-else-if="!articleUnavailable" class="cw-article-flow">
                <!-- Fallback Cover / Feed Gallery ONLY when article body itself has no inline images -->
                <section v-if="articleFallbackMedia.length" class="cw-media-section">
                  <div class="cw-media-strip">
                    <button
                      v-for="(m, idx) in articleFallbackMedia"
                      :key="m.proxyUrl + idx"
                      type="button"
                      class="cw-media-tile"
                      @click="webStore.openLightbox(m)"
                    >
                      <img
                        :src="m.proxyUrl"
                        :alt="m.caption || activeCluster?.headline || ''"
                        loading="lazy"
                        class="cw-media-img"
                        @error="onMediaError(m)"
                      />
                      <span v-if="m.kind === 'gif'" class="cw-gif-badge">{{ $t('cosmos.web.report.gifBadge') }}</span>
                      <span v-if="m.caption" class="cw-media-caption">{{ m.caption }}</span>
                    </button>
                  </div>
                </section>

                <!-- Interleaved Original Prose & Inline Proxied Images -->
                <template v-for="block in articleBlocks" :key="block.key">
                  <div
                    v-if="block.type === 'markdown'"
                    class="cw-markdown-prose cw-article-prose"
                    v-html="block.html"
                  ></div>
                  <figure v-else-if="block.type === 'image'" class="cw-article-figure">
                    <button
                      type="button"
                      class="cw-article-figure-btn"
                      :aria-label="block.caption || $t('cosmos.web.reader.enlargeImage')"
                      @click="webStore.openLightbox(block)"
                    >
                      <img
                        :src="block.proxyUrl"
                        :alt="block.caption || activeCluster?.headline || ''"
                        loading="lazy"
                        class="cw-article-img"
                        @error="onMediaError(block)"
                      />
                      <span v-if="block.kind === 'gif'" class="cw-gif-badge">{{ $t('cosmos.web.report.gifBadge') }}</span>
                    </button>
                    <figcaption v-if="block.caption" class="cw-article-figcaption">{{ block.caption }}</figcaption>
                  </figure>
                </template>

                <!-- Subtle Notice when Original Text is Partial or Truncated -->
                <div v-if="articleQuality === 'partial' || webStore.articleData?.truncated" class="cw-article-notice">
                  <p class="cw-article-notice-text">
                    {{ articleQuality === 'partial' ? $t('cosmos.web.reader.partialNotice') : $t('cosmos.web.reader.truncatedNotice') }}
                  </p>
                  <div class="cw-article-notice-actions">
                    <button type="button" class="cw-text-btn cw-notice-ai-btn" @click="activateAiFromArticleCta()">
                      ✦ {{ $t('cosmos.web.reader.openAiBriefCta') }}
                    </button>
                    <a
                      v-if="primarySafeUrl"
                      :href="primarySafeUrl"
                      target="_blank"
                      rel="noopener noreferrer"
                      class="cw-text-btn"
                    >{{ $t('cosmos.web.reader.openOriginal') }} ↗</a>
                  </div>
                </div>
              </div>

              <!-- Graceful Fallback when Original Site Blocks Extraction or Entry is Search-Only -->
              <div v-else class="cw-article-flow">
                <blockquote v-if="fallbackExcerpt" class="cw-pull-quote cw-immediate-excerpt">
                  <p>{{ fallbackExcerpt }}</p>
                </blockquote>
                <section v-if="articleFallbackMedia.length" class="cw-media-section">
                  <div class="cw-media-strip">
                    <button
                      v-for="(m, idx) in articleFallbackMedia"
                      :key="m.proxyUrl + idx"
                      type="button"
                      class="cw-media-tile"
                      @click="webStore.openLightbox(m)"
                    >
                      <img
                        :src="m.proxyUrl"
                        :alt="m.caption || activeCluster?.headline || ''"
                        loading="lazy"
                        class="cw-media-img"
                        @error="onMediaError(m)"
                      />
                      <span v-if="m.kind === 'gif'" class="cw-gif-badge">{{ $t('cosmos.web.report.gifBadge') }}</span>
                      <span v-if="m.caption" class="cw-media-caption">{{ m.caption }}</span>
                    </button>
                  </div>
                </section>
                <div class="cw-state-box cw-article-fallback">
                  <p class="cw-fallback-title">
                    {{ articleQuality === 'search_only' ? $t('cosmos.web.reader.searchOnlyTitle') : $t('cosmos.web.reader.blockedTitle') }}
                  </p>
                  <p class="cw-fallback-desc">
                    {{ webStore.articleError || (articleQuality === 'search_only' ? $t('cosmos.web.reader.searchOnlyDesc') : $t('cosmos.web.reader.blockedDesc')) }}
                  </p>
                  <div class="cw-state-actions">
                    <button
                      v-if="articleQuality === 'search_only'"
                      type="button"
                      class="cw-btn cw-btn-primary"
                      @click="openAiSynthesize"
                    >✦ {{ $t('cosmos.web.reader.aiSynthesizeCta') }}</button>
                    <template v-else>
                      <button type="button" class="cw-btn cw-btn-primary" @click="activateAiFromArticleCta()">
                        ✦ {{ $t('cosmos.web.reader.openAiBriefCta') }}
                      </button>
                      <button type="button" class="cw-btn cw-btn-subtle" @click="retryLoadArticle">
                        {{ $t('cosmos.web.reader.retryExtract') }}
                      </button>
                    </template>
                    <a
                      v-if="primarySafeUrl"
                      :href="primarySafeUrl"
                      target="_blank"
                      rel="noopener noreferrer"
                      class="cw-btn cw-btn-subtle cw-btn-link"
                    >{{ $t('cosmos.web.reader.openOriginal') }} ↗</a>
                  </div>
                </div>
              </div>
            </div>

            <!-- SECONDARY ON-DEMAND VIEW: AI Magazine Deep Report -->
            <div
              v-else
              id="cw-inline-panel-ai"
              ref="inlineAiPanel"
              role="tabpanel"
              aria-labelledby="cw-inline-tab-ai"
              tabindex="-1"
              class="cw-reader-tabpanel"
            >
              <!-- Perspective Switcher (Only in AI Mode) -->
              <div class="cw-perspective-bar">
                <div class="cw-perspective-pills" role="group" :aria-label="$t('cosmos.web.prefs.perspectiveLabel')">
                  <button
                    v-for="p in PERSPECTIVE_CHIPS"
                    :key="p.id"
                    type="button"
                    class="cw-persp-btn"
                    :class="{ 'is-active': activePerspective === p.id }"
                    :aria-pressed="activePerspective === p.id"
                    @click="switchPerspective(p.id)"
                  >{{ $t(p.labelKey) }}</button>
                </div>
              </div>

              <!-- Immediate 0ms Stored Excerpt (Shown while AI is loading or unavailable) -->
              <blockquote
                v-if="fallbackExcerpt && (webStore.aiBriefLoading || webStore.aiBriefError || !activeAiBrief)"
                class="cw-pull-quote cw-immediate-excerpt"
              >
                <p>{{ fallbackExcerpt }}</p>
              </blockquote>

              <!-- Atmospheric Researching Shimmer -->
              <div v-if="webStore.aiBriefLoading" class="cw-shimmer-block" role="status" aria-live="polite">
                <p class="cw-shimmer-label">
                  <span class="cw-spinner cw-spinner-sm" aria-hidden="true"></span>
                  <span>{{ $t('cosmos.web.report.researching') }}</span>
                </p>
                <div class="cw-shimmer-line is-wide"></div>
                <div class="cw-shimmer-line is-mid"></div>
                <div class="cw-shimmer-line is-short"></div>
              </div>

              <!-- Graceful Non-AI Digest + Error / Retry -->
              <div v-else-if="webStore.aiBriefError" class="cw-magazine-flow">
                <div class="cw-state-box cw-state-error">
                  <p>{{ agentsLive && !briefingCapableAgents.length ? $t('cosmos.web.report.offlineHint') : webStore.aiBriefError }}</p>
                  <div class="cw-state-actions">
                    <button type="button" class="cw-btn cw-btn-primary" @click="regenerateReport">
                      {{ $t('cosmos.web.action.retry') }}
                    </button>
                    <button
                      type="button"
                      class="cw-btn cw-btn-subtle"
                      @click="selectReaderTab('article')"
                    >{{ $t('cosmos.web.reader.tabArticle') }}</button>
                  </div>
                </div>
              </div>

              <!-- AI Magazine Deep Report Content -->
              <div v-else-if="activeAiBrief" class="cw-magazine-flow">
                <!-- 1. Open Editorial Pull-Quote Lead (tldr) -->
                <blockquote v-if="activeAiBrief.tldr" class="cw-pull-quote">
                  <p>{{ activeAiBrief.tldr }}</p>
                </blockquote>

                <!-- 2. Verified Visual Media & GIF Gallery -->
                <section v-if="verifiedMedia.length" class="cw-media-section">
                  <div class="cw-media-strip">
                    <button
                      v-for="(m, idx) in verifiedMedia"
                      :key="m.proxyUrl + idx"
                      type="button"
                      class="cw-media-tile"
                      @click="webStore.openLightbox(m)"
                    >
                      <img
                        :src="m.proxyUrl"
                        :alt="m.caption || activeCluster?.headline || ''"
                        loading="lazy"
                        class="cw-media-img"
                        @error="onMediaError(m)"
                      />
                      <span v-if="m.kind === 'gif'" class="cw-gif-badge">{{ $t('cosmos.web.report.gifBadge') }}</span>
                      <span v-if="m.caption" class="cw-media-caption">{{ m.caption }}</span>
                    </button>
                  </div>
                </section>

                <!-- 3. Rich Multi-Section Editorial Body (v2 schema) -->
                <template v-if="reportSections.length">
                  <section v-for="(sec, idx) in reportSections" :key="idx" class="cw-editorial-sec">
                    <h3 v-if="sec.heading" class="cw-editorial-h">{{ sec.heading }}</h3>
                    <div v-if="sec.html" class="cw-markdown-prose" v-html="sec.html"></div>
                    <ul v-if="sec.bullets.length" class="cw-bullet-list">
                      <li v-for="(b, bIdx) in sec.bullets" :key="bIdx">{{ b }}</li>
                    </ul>
                  </section>
                </template>

                <!-- Smooth v1 Fallback (bullets + impact + fullMarkdown) -->
                <template v-else>
                  <section v-if="Array.isArray(activeAiBrief.bullets) && activeAiBrief.bullets.length" class="cw-editorial-sec">
                    <h3 class="cw-editorial-h">{{ $t('cosmos.web.ai.keyPoints') }}</h3>
                    <ul class="cw-bullet-list">
                      <li v-for="(b, idx) in activeAiBrief.bullets" :key="idx">{{ b }}</li>
                    </ul>
                  </section>
                  <section v-if="activeAiBrief.impact" class="cw-editorial-sec">
                    <h3 class="cw-editorial-h">{{ $t('cosmos.web.ai.impact') }}</h3>
                    <p class="cw-editorial-p">{{ activeAiBrief.impact }}</p>
                  </section>
                  <div
                    v-if="!activeAiBrief.tldr && renderedAiMarkdownHtml"
                    class="cw-markdown-prose"
                    v-html="renderedAiMarkdownHtml"
                  ></div>
                </template>

                <!-- Subtle Verified Web Citations Footnote -->
                <div v-if="safeReportCitations.length" class="cw-source-footnotes cw-report-citations">
                  <span class="cw-footnote-label">{{ $t('cosmos.web.report.sourcesLabel') }}</span>
                  <template v-for="(cit, cIdx) in safeReportCitations" :key="cit.url">
                    <a
                      :href="cit.url"
                      target="_blank"
                      rel="noopener noreferrer"
                      class="cw-footnote-link"
                    >{{ cit.label }} ↗</a>
                    <span v-if="cIdx < safeReportCitations.length - 1" class="cw-footnote-dot" aria-hidden="true">·</span>
                  </template>
                </div>
              </div>

              <!-- Empty AI State (Manual Trigger Safety Net) -->
              <div v-else class="cw-state-box">
                <p>{{ $t('cosmos.web.ai.empty') }}</p>
                <div class="cw-state-actions">
                  <button type="button" class="cw-btn cw-btn-primary" @click="regenerateReport">
                    ✦ {{ $t('cosmos.web.ai.generateNow') }}
                  </button>
                </div>
              </div>

              <!-- Deterministic Media visible even while AI is still researching -->
              <section v-if="webStore.aiBriefLoading && verifiedMedia.length" class="cw-media-section">
                <div class="cw-media-strip">
                  <button
                    v-for="(m, idx) in verifiedMedia"
                    :key="m.proxyUrl + idx"
                    type="button"
                    class="cw-media-tile"
                    @click="webStore.openLightbox(m)"
                  >
                    <img
                      :src="m.proxyUrl"
                      :alt="m.caption || activeCluster?.headline || ''"
                      loading="lazy"
                      class="cw-media-img"
                      @error="onMediaError(m)"
                    />
                    <span v-if="m.kind === 'gif'" class="cw-gif-badge">{{ $t('cosmos.web.report.gifBadge') }}</span>
                  </button>
                </div>
              </section>
            </div>

            <!-- 4. Authentic Community Hot Comments (ONLY when real comments exist) -->
            <section v-if="communityComments.length" class="cw-comments-section">
              <h3 class="cw-editorial-h">{{ $t('cosmos.web.report.commentsTitle') }}</h3>
              <div class="cw-comments-list">
                <article v-for="(cm, idx) in communityComments" :key="idx" class="cw-comment-card">
                  <div class="cw-comment-head">
                    <span v-if="cm.platform" class="cw-comment-platform">{{ cm.platform }}</span>
                    <span v-if="cm.author" class="cw-comment-author">{{ cm.author }}</span>
                    <span v-if="cm.votesLabel || cm.votes" class="cw-comment-votes">{{ cm.votesLabel || cm.votes }}</span>
                  </div>
                  <p class="cw-comment-text">{{ cm.text }}</p>
                </article>
              </div>
            </section>

            <!-- 5. Inline AI Follow-Up Q&A Thread -->
            <section v-if="webStore.followUpThread.length || webStore.followUpLoading || webStore.followUpError" class="cw-followups-thread">
              <article v-for="fu in webStore.followUpThread" :key="fu.id" class="cw-followup-entry">
                <div class="cw-followup-q">{{ fu.question }}</div>
                <div class="cw-markdown-prose cw-followup-a" v-html="renderFollowUpHtml(fu.answer)"></div>
                <ul v-if="fu.bullets && fu.bullets.length" class="cw-bullet-list">
                  <li v-for="(b, bIdx) in fu.bullets" :key="bIdx">{{ b }}</li>
                </ul>
                <div v-if="(followUpMediaById[fu.id] || []).length" class="cw-media-strip cw-media-strip-sm">
                  <button
                    v-for="(m, mIdx) in (followUpMediaById[fu.id] || [])"
                    :key="mIdx"
                    type="button"
                    class="cw-media-tile"
                    @click="webStore.openLightbox(m)"
                  >
                    <img
                      :src="m.proxyUrl"
                      :alt="m.caption || ''"
                      loading="lazy"
                      class="cw-media-img"
                      @error="onMediaError(m)"
                    />
                  </button>
                </div>
                <div v-if="fu.citations && fu.citations.length" class="cw-source-footnotes">
                  <template v-for="(c, cIdx) in fu.citations.slice(0, 4)" :key="cIdx">
                    <a
                      v-if="c && isSafeCitationUrl(c.url)"
                      :href="c.url"
                      target="_blank"
                      rel="noopener noreferrer"
                      class="cw-footnote-link"
                    >{{ c.title || c.sourceName || c.source || c.url }} ↗</a>
                  </template>
                </div>
              </article>

              <div v-if="webStore.followUpLoading" class="cw-shimmer-label">
                <span class="cw-spinner cw-spinner-sm" aria-hidden="true"></span>
                <span>{{ $t('cosmos.web.report.followUpLoading') }}</span>
              </div>
              <p v-if="webStore.followUpError" class="cw-inline-error">{{ webStore.followUpError }}</p>
            </section>

            <!-- 6. Whispering Editorial Follow-Up Prompts (NO Pill Bubbles!) -->
            <section v-if="isAiTab && activeAiBrief && Array.isArray(activeAiBrief.followUps) && activeAiBrief.followUps.length" class="cw-whisper-section">
              <h4 class="cw-whisper-heading">{{ $t('cosmos.web.report.followUpTitle') }}</h4>
              <p v-if="agentsLive && !canUseInlineFollowUp" class="cw-inline-hint">{{ $t('cosmos.web.report.upgradeAgentHint') }}</p>
              <ul class="cw-whisper-prompts">
                <li v-for="(q, idx) in activeAiBrief.followUps" :key="idx" class="cw-whisper-item">
                  <button
                    type="button"
                    class="cw-whisper-btn"
                    :disabled="webStore.followUpLoading || !canUseInlineFollowUp"
                    :title="canUseInlineFollowUp ? $t('cosmos.web.report.askAiHint') : $t('cosmos.web.report.upgradeAgentHint')"
                    @click="submitInlineFollowUp(q)"
                  >
                    <span class="cw-whisper-arrow" aria-hidden="true">→</span>
                    <span class="cw-whisper-text">{{ q }}</span>
                  </button>
                  <button
                    type="button"
                    class="cw-whisper-planet-btn"
                    :title="$t('cosmos.web.report.sendToPlanetHint')"
                    :aria-label="$t('cosmos.web.report.sendToPlanetHint')"
                    @click.stop="dispatchFollowUpToPlanet(q)"
                  >☉</button>
                </li>
              </ul>
            </section>
          </div>

          <!-- 7. Sleek Two-Row Atmospheric Bottom Composer -->
          <div class="cw-drawer-footer">
            <div ref="inlineComposerBar" class="cw-composer-bar">
              <!-- Auto-Growing Borderless Multi-Line Input -->
              <textarea
                ref="inlineDispatchInput"
                v-model="composerInput"
                rows="1"
                class="cw-composer-input"
                :placeholder="$t('cosmos.web.report.composerPlaceholder')"
                :aria-label="$t('cosmos.web.report.composerPlaceholder')"
                @input="onComposerInput"
                @keydown.enter="onComposerEnter"
                @keydown.escape="agentPickerOpen && (agentPickerOpen = false)"
              ></textarea>

              <!-- Utility Row: Agent Picker on Left, Planet Dispatch + Primary Ask AI Send Orb on Right -->
              <div class="cw-composer-toolbar">
                <div ref="agentPickerWrap" class="cw-agent-picker-wrap">
                  <button
                    ref="inlineAgentTrigger"
                    type="button"
                    class="cw-agent-trigger"
                    :aria-expanded="agentPickerOpen"
                    :title="$t('cosmos.web.report.agentPickerTitle')"
                    @click="toggleAgentPicker"
                  >
                    <span class="cw-planet-orb" :class="agentPlanetClass(effectiveDispatchAgentId)"></span>
                    <span class="cw-agent-trigger-name">
                      {{ selectedAgentObj ? (selectedAgentObj.name || selectedAgentObj.id) : $t('cosmos.web.report.noAgentShort') }}
                    </span>
                    <span v-if="selectedAgentObj && !selectedAgentObj.online" class="cw-agent-offline-dot" :title="$t('cosmos.web.status.offline')"></span>
                    <svg class="cw-agent-chevron" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <path d="M3 4.75L6 7.75L9 4.75" />
                    </svg>
                  </button>
                </div>

                <div class="cw-composer-actions">
                  <button
                    type="button"
                    class="cw-composer-icon-btn cw-composer-bg-btn"
                    :disabled="!effectiveDispatchAgentId"
                    :title="$t('cosmos.web.report.bgDispatchShort')"
                    :aria-label="$t('cosmos.web.report.bgDispatchShort')"
                    @click="submitInlineDispatch('background')"
                  >
                    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <path d="M2.5 8h8.25M7.75 4.75L11 8l-3.25 3.25M13.5 3.75v8.5" />
                    </svg>
                  </button>
                  <button
                    type="button"
                    class="cw-composer-icon-btn cw-composer-fly-btn"
                    :disabled="!effectiveDispatchAgentId"
                    :title="$t('cosmos.web.report.flyDispatchShort')"
                    :aria-label="$t('cosmos.web.report.flyDispatchShort')"
                    @click="submitInlineDispatch('fly')"
                  >
                    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <path d="M4.5 11.5L11.5 4.5M6.25 4.5H11.5V9.75" />
                    </svg>
                  </button>
                  <span class="cw-composer-divider" aria-hidden="true"></span>
                  <button
                    type="button"
                    class="cw-send-orb cw-composer-ask-btn"
                    :disabled="!composerInput.trim() || webStore.followUpLoading || !canUseInlineFollowUp"
                    :aria-busy="webStore.followUpLoading ? 'true' : undefined"
                    :title="canUseInlineFollowUp ? $t('cosmos.web.report.askAiHint') : $t('cosmos.web.report.upgradeAgentHint')"
                    :aria-label="canUseInlineFollowUp ? $t('cosmos.web.report.askAiHint') : $t('cosmos.web.report.upgradeAgentHint')"
                    @click="submitInlineFollowUp()"
                  >
                    <span v-if="webStore.followUpLoading" class="cw-spinner cw-spinner-xs" aria-hidden="true"></span>
                    <svg v-else viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <path d="M8 12.25V3.75M4.5 7.25L8 3.75l3.5 3.5" />
                    </svg>
                  </button>
                </div>
              </div>
            </div>
          </div>
        </template>

        <!-- MODE 2: Intelligence Feed List (Zero Box-in-Box Atmospheric Editorial Rows) -->
        <template v-else>
          <div class="cw-drawer-head">
            <div class="cw-drawer-title-group">
              <h2 class="cw-drawer-title">{{ activeDomainTitle }}</h2>
              <span v-if="!feedScopeStale && webStore.feedTotal" class="cw-meta-pill">{{ webStore.feedTotal }}</span>
            </div>
            <div class="cw-drawer-header-right">
              <div class="cw-segmented cw-segmented-sm" role="tablist">
                <button
                  type="button"
                  role="tab"
                  class="cw-seg-btn"
                  :class="{ 'is-active': webStore.sortMode === 'heat' }"
                  :aria-selected="webStore.sortMode === 'heat'"
                  @click="webStore.setSortMode('heat')"
                >{{ $t('cosmos.web.sort.heat') }}</button>
                <button
                  type="button"
                  role="tab"
                  class="cw-seg-btn"
                  :class="{ 'is-active': webStore.sortMode === 'latest' }"
                  :aria-selected="webStore.sortMode === 'latest'"
                  @click="webStore.setSortMode('latest')"
                >{{ $t('cosmos.web.sort.latest') }}</button>
              </div>
              <button
                type="button"
                class="cw-text-btn"
                :disabled="markAllReadDisabled"
                :title="$t('cosmos.web.action.markAllRead')"
                @click="webStore.markAllRead()"
              >{{ $t('cosmos.web.action.markAllRead') }}</button>
              <button
                ref="drawerCollapseBtn"
                type="button"
                class="cw-icon-btn cw-drawer-collapse-btn"
                :title="$t('cosmos.web.hud.collapseDrawer')"
                :aria-label="$t('cosmos.web.hud.collapseDrawer')"
                @click="collapseDrawer({ restoreFocus: true })"
              >
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M5.5 3.5 10 8l-4.5 4.5M12.5 3.5v9" />
                </svg>
              </button>
            </div>
          </div>

          <!-- Active Search Context Strip -->
          <div v-if="activeSearchQuery || searchInputError" class="cw-search-context" :class="{ 'is-error': Boolean(effectiveFeedError && feedScopeStale) }" role="status" aria-live="polite">
            <span class="cw-search-context-text">
              <span v-if="!searchInputError && (webStore.feedLoading || webStore.refreshing || (feedScopeStale && !effectiveFeedError))" class="cw-spinner cw-spinner-xs" aria-hidden="true"></span>
              {{ searchInputError
                ? searchInputError
                : ((webStore.feedLoading || webStore.refreshing)
                  ? $t('cosmos.web.search.searching', { query: activeSearchQuery })
                  : (effectiveFeedError && feedScopeStale
                    ? effectiveFeedError
                    : (feedScopeStale
                      ? $t('cosmos.web.search.searching', { query: activeSearchQuery })
                      : $t('cosmos.web.search.resultsSummary', { query: activeSearchQuery, count: webStore.feedTotal })))) }}
            </span>
            <div class="cw-search-context-actions">
              <button
                v-if="webStore.graphError && !webStore.graphLoading"
                type="button"
                class="cw-text-btn cw-search-scope-btn cw-graph-retry-btn"
                @click="searchInputError ? webStore.fetchGraph() : webStore.retryCurrentScope()"
              >{{ $t('cosmos.web.search.retryGraph') }}</button>
              <button
                v-if="!searchInputError && webStore.activeDomain !== 'all'"
                type="button"
                class="cw-text-btn cw-search-scope-btn"
                @click="searchAcrossAllDomains"
              >{{ $t('cosmos.web.search.searchAllDomains') }}</button>
              <button
                type="button"
                class="cw-text-btn"
                @click="clearSearch"
              >{{ $t('cosmos.web.action.clear') }}</button>
            </div>
          </div>

          <!-- Standalone Graph Sync Error Strip (when not searching, e.g. after clearing search) -->
          <div v-else-if="webStore.graphError && !webStore.graphLoading" class="cw-search-context is-error" role="status" aria-live="polite">
            <span class="cw-search-context-text">{{ $t('cosmos.web.search.graphSyncFailed') }}</span>
            <div class="cw-search-context-actions">
              <button
                type="button"
                class="cw-text-btn cw-search-scope-btn cw-graph-retry-btn"
                @click="webStore.retryCurrentScope()"
              >{{ $t('cosmos.web.search.retryGraph') }}</button>
            </div>
          </div>

          <div ref="feedScrollRef" class="cw-drawer-scroll cw-feed-list" role="list">
            <!-- Loading skeleton -->
            <div v-if="!searchInputError && (webStore.loading || webStore.feedLoading || webStore.refreshing || (feedScopeStale && !effectiveFeedError)) && (!displayFeedItems.length || feedScopeStale)" class="cw-state-box">
              <div class="cw-spinner" aria-hidden="true"></div>
              <p>{{ activeSearchQuery ? $t('cosmos.web.search.searching', { query: activeSearchQuery }) : $t('cosmos.web.feed.loading') }}</p>
            </div>

            <!-- Error state -->
            <div v-else-if="effectiveFeedError && (!displayFeedItems.length || feedScopeStale)" class="cw-state-box cw-state-error">
              <p>{{ effectiveFeedError }}</p>
              <div class="cw-state-actions">
                <button v-if="searchInputError" type="button" class="cw-btn cw-btn-subtle" @click="clearSearch">
                  {{ $t('cosmos.web.action.clear') }}
                </button>
                <button v-else type="button" class="cw-btn cw-btn-primary" @click="webStore.retryCurrentScope()">
                  {{ $t('cosmos.web.action.retry') }}
                </button>
              </div>
            </div>

            <!-- Empty state -->
            <div v-else-if="!displayFeedItems.length" class="cw-state-box">
              <p>{{ activeSearchQuery ? $t('cosmos.web.search.empty', { query: activeSearchQuery }) : $t('cosmos.web.feed.empty') }}</p>
              <div class="cw-state-actions">
                <button
                  v-if="activeSearchQuery && webStore.activeDomain !== 'all'"
                  type="button"
                  class="cw-btn cw-btn-primary"
                  @click="searchAcrossAllDomains"
                >{{ $t('cosmos.web.search.searchAllDomains') }}</button>
                <button
                  v-if="webStore.searchQuery || webStore.activeDomain !== 'all'"
                  type="button"
                  class="cw-btn cw-btn-subtle"
                  @click="clearSearch(); webStore.selectDomain('all')"
                >{{ $t('cosmos.web.feed.resetFilter') }}</button>
                <button v-if="!activeSearchQuery" type="button" class="cw-btn cw-btn-primary" @click="triggerRefresh">
                  {{ $t('cosmos.web.hud.refresh') }}
                </button>
              </div>
            </div>

            <!-- Editorial Feed Rows -->
            <template v-else>
              <article
                v-for="(item, idx) in displayFeedItems"
                :key="item.id"
                role="listitem"
                tabindex="0"
                class="cw-feed-card"
                :class="{
                  'is-unread': item.unread !== false && !item.isRead,
                  'is-watch-hit': Boolean(item.watchHit),
                  'is-selected': (webStore.cursorClusterId || webStore.selectedClusterId) === item.id || focusedFeedIdx === idx,
                }"
                @mouseenter="onCardEnter(item)"
                @mouseleave="onCardLeave(item)"
                @click="openStory(item)"
                @keydown.enter.self.prevent="openStory(item)"
              >
                <div class="cw-card-top">
                  <div class="cw-card-badges">
                    <span class="cw-dot" :class="'cw-dot-' + (item.colorToken || 'cyan')"></span>
                    <span class="cw-card-domain">{{ domainLabelById(item.domainId) }}</span>
                    <span v-if="item.watchHit" class="cw-badge cw-badge-gold">{{ $t('cosmos.web.badge.watchHit') }}</span>
                  </div>
                  <span class="cw-card-time">{{ formatTime(item.publishedAt) }}</span>
                </div>

                <h3 class="cw-card-headline">
                  <template v-if="searchHighlightTerms.length">
                    <template v-for="(seg, sIdx) in highlightParts(item.headline || item.title)" :key="sIdx">
                      <mark v-if="seg.hit" class="cw-search-hl">{{ seg.text }}</mark>
                      <template v-else>{{ seg.text }}</template>
                    </template>
                  </template>
                  <template v-else>{{ item.headline || item.title }}</template>
                </h3>

                <p v-if="item.summaryExcerpt || item.excerpt" class="cw-card-excerpt">
                  <template v-if="searchHighlightTerms.length">
                    <template v-for="(seg, sIdx) in highlightParts(item.summaryExcerpt || item.excerpt)" :key="sIdx">
                      <mark v-if="seg.hit" class="cw-search-hl">{{ seg.text }}</mark>
                      <template v-else>{{ seg.text }}</template>
                    </template>
                  </template>
                  <template v-else>{{ item.summaryExcerpt || item.excerpt }}</template>
                </p>

                <div class="cw-card-bottom">
                  <div class="cw-card-meta">
                    <span v-if="item.sourceNames && item.sourceNames.length" class="cw-card-sources">
                      {{ item.sourceNames.slice(0, 2).join(' · ') }}
                      <template v-if="item.sourceNames.length > 2"> +{{ item.sourceNames.length - 2 }}</template>
                    </span>
                    <span v-if="item.heatScore !== undefined" class="cw-card-heat">
                      {{ Math.round(item.heatScore) }}
                    </span>
                  </div>

                  <div class="cw-card-actions" @click.stop>
                    <button
                      type="button"
                      class="cw-card-act-btn"
                      :class="{ 'is-active': Boolean(item.isBookmarked ?? item.bookmarked) }"
                      :title="$t('cosmos.web.action.bookmark')"
                      :aria-label="$t('cosmos.web.action.bookmark')"
                      @click="webStore.toggleBookmark(item.id)"
                    >{{ (item.isBookmarked ?? item.bookmarked) ? '★' : '☆' }}</button>
                    <button
                      type="button"
                      class="cw-card-act-btn"
                      :title="$t('cosmos.web.action.dispatchShort')"
                      @click="quickDispatchCard(item)"
                    >{{ $t('cosmos.web.action.dispatchShort') }}</button>
                  </div>
                </div>
              </article>

              <!-- Load More -->
              <div v-if="webStore.feedHasMore && !feedScopeStale" class="cw-load-more">
                <button
                  type="button"
                  class="cw-btn cw-btn-subtle"
                  :disabled="webStore.feedLoading"
                  @click="webStore.loadMoreFeed()"
                >{{ webStore.feedLoading ? $t('cosmos.web.feed.loading') : $t('cosmos.web.feed.loadMore') }}</button>
              </div>
            </template>
          </div>
        </template>
        </aside>
      </transition>

      <!-- Viewport-Contained Inline Agent Picker Popover (outside .cw-drawer overflow clip) -->
      <div
        v-if="agentPickerOpen && inlineReaderActive && !webStore.drawerCollapsed && !isModalOpen && !globalModalOpen"
        ref="inlineAgentPopover"
        class="cw-agent-popover"
        :style="agentPopoverStyle"
        role="region"
        :aria-label="$t('cosmos.web.report.agentPickerTitle')"
        @pointerdown.stop
        @wheel.stop
      >
        <div v-if="!availableAgents.length" class="cw-agent-popover-empty">
          {{ $t('cosmos.web.dispatch.noAgent') }}
        </div>
        <button
          v-for="ag in availableAgents"
          :key="ag.id"
          type="button"
          class="cw-agent-option"
          :class="{ 'is-selected': ag.id === effectiveDispatchAgentId }"
          :aria-pressed="ag.id === effectiveDispatchAgentId"
          @click="selectAgent(ag.id)"
        >
          <span class="cw-planet-orb" :class="agentPlanetClass(ag.id)"></span>
          <span class="cw-agent-option-name">{{ ag.name || ag.id }}</span>
          <span class="cw-status-dot" :class="{ 'is-online': ag.online }"></span>
          <span v-if="isAgentBriefingCapable(ag)" class="cw-agent-cap-tag">AI</span>
        </button>
      </div>

      <!-- Full-Screen Centered Magazine Reader & Daily Briefing Modal -->
      <CosmosWebReaderModal
        :agents="agents"
        :agents-live="agentsLive"
        :agent-to-planet="agentToPlanet"
        @toast="$emit('toast', $event)"
        @dispatch-to-planet="$emit('dispatch-to-planet', $event)"
        @restore-focus="handleReaderRestoreFocus"
      />

      <!-- Domain & Preferences Studio Modal -->
      <CosmosWebPrefsModal
        :agents="agents"
        :agents-live="agentsLive"
        @toast="$emit('toast', $event)"
      />

      <!-- Full-Screen Verified Media & GIF Lightbox -->
      <div
        v-if="webStore.lightboxMedia"
        ref="lightboxDialog"
        class="cw-lightbox"
        role="dialog"
        aria-modal="true"
        tabindex="-1"
        :aria-label="$t('cosmos.web.report.mediaTitle')"
        @pointerdown.stop
        @wheel.stop
        @click.self="webStore.closeLightbox()"
      >
        <button
          ref="lightboxCloseBtn"
          type="button"
          class="cw-lightbox-close"
          :aria-label="$t('cosmos.web.report.lightboxClose')"
          @click="webStore.closeLightbox()"
        >✕</button>
        <figure class="cw-lightbox-figure">
          <img
            :src="webStore.lightboxMedia.proxyUrl"
            :alt="webStore.lightboxMedia.caption || ''"
            class="cw-lightbox-img"
          />
          <figcaption v-if="webStore.lightboxMedia.caption || webStore.lightboxMedia.sourceName" class="cw-lightbox-caption">
            <span v-if="webStore.lightboxMedia.caption">{{ webStore.lightboxMedia.caption }}</span>
            <span v-if="webStore.lightboxMedia.sourceName" class="cw-lightbox-source">{{ webStore.lightboxMedia.sourceName }}</span>
          </figcaption>
        </figure>
      </div>
    </div>
  `,
};
