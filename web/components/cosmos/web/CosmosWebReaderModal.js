/**
 * CosmosWebReaderModal — Full-screen centered Cosmic Glass Magazine Dialog for:
 *  Mode A: Expanded AI Web-Researched Deep Intelligence Report (68ch comfortable typography)
 *  Mode B: Daily Intelligence archive and explicit legacy AI briefing
 *
 * Uses Pinia `useCosmicWebStore`, `renderSafeMessageMarkdown`, and `$t('cosmos.web.*')`.
 */
import { useCosmicWebStore } from '../../../stores/cosmicWeb.js';
import { renderCosmicWebProse } from '../../../utils/safe-message-markdown.js';
import {
  buildVisibleFollowUpMediaMap,
  mergeVerifiedMedia,
} from '../../../cosmos/web-media.js';
import {
  buildArticleFallbackMedia,
  buildArticleRenderBlocks,
  stripDuplicateLeadingHeading,
} from '../../../cosmos/web-article.js';
import {
  COSMIC_WEB_FOLLOW_UP_MAX_LENGTH,
  computeAgentPopoverStyle,
} from '../../../cosmos/web-composer.js';
import { getLocale, t } from '../../../utils/i18n.js';
import CosmosWebIntelligenceArchive from './CosmosWebIntelligenceArchive.js';

const PERSPECTIVE_OPTIONS = [
  { id: 'balanced', labelKey: 'cosmos.web.prefs.perspectiveBalanced', shortKey: 'cosmos.web.report.perspectiveBalancedShort' },
  { id: 'engineering', labelKey: 'cosmos.web.prefs.perspectiveEngineering', shortKey: 'cosmos.web.report.perspectiveEngineeringShort' },
  { id: 'product', labelKey: 'cosmos.web.prefs.perspectiveBusiness', shortKey: 'cosmos.web.report.perspectiveBusinessShort' },
  { id: 'investing', labelKey: 'cosmos.web.prefs.perspectiveInvesting', shortKey: 'cosmos.web.report.perspectiveInvestingShort' },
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
  name: 'CosmosWebReaderModal',
  components: { CosmosWebIntelligenceArchive },
  props: {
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
  },
  emits: ['toast', 'dispatch-to-planet', 'restore-focus'],
  setup() {
    const webStore = useCosmicWebStore();
    return { webStore };
  },
  data() {
    return {
      dispatchAgentId: '',
      composerInput: '',
      agentPickerOpen: false,
      agentPopoverStyle: {},
      briefPerspective: 'balanced',
      briefAgentId: '',
      copySuccess: false,
      failedMediaUrls: {},
      PERSPECTIVE_OPTIONS,
    };
  },
  computed: {
    isDailyMode() {
      return Boolean(this.webStore.dailyBriefingOpen);
    },
    isArchiveMode() {
      return this.isDailyMode && !this.webStore.dailyBriefingLegacy;
    },
    isExpandedReportMode() {
      return Boolean(this.webStore.readerOpen && this.webStore.readerExpanded && !this.webStore.dailyBriefingOpen);
    },
    isOpen() {
      return this.isDailyMode || this.isExpandedReportMode;
    },
    cluster() {
      return this.webStore.activeCluster;
    },
    aiBrief() {
      return this.webStore.aiBriefData;
    },
    daily() {
      return this.webStore.dailyBriefingData;
    },
    sourceFootnotes() {
      const items = this.cluster?.items || this.cluster?.sources || [];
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
      return out.slice(0, 8);
    },
    primarySafeUrl() {
      const candidate = this.webStore.activeArticleUrl
        || this.cluster?.primaryUrl
        || this.cluster?.url
        || this.sourceFootnotes[0]?.url
        || '';
      return isSafeHttpUrl(candidate) ? candidate : '';
    },
    activeBriefEvidenceCount() {
      if (this.aiBrief?.researched !== true) return 0;
      if (this.aiBrief?.evidenceCount == null) return 0;
      const n = Number(this.aiBrief.evidenceCount);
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
        headline: this.cluster?.headline || this.cluster?.title || '',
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
        this.cluster?.media,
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
      const items = Array.isArray(this.cluster?.items) ? this.cluster.items : [];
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
        || this.cluster?.summaryExcerpt
        || this.cluster?.excerpt
        || '',
      ).trim();
    },
    safeReportCitations() {
      const list = this.aiBrief?.citations;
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
    verifiedMedia() {
      return mergeVerifiedMedia(
        this.aiBrief?.media,
        this.cluster?.media,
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
      if (!this.aiBrief && !this.webStore.aiBriefLoading) return [];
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
        this.aiBrief?.communityHighlights,
        this.cluster?.communityComments,
      );
    },
    reportSections() {
      const secs = this.aiBrief?.sections;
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
      const md = this.aiBrief?.fullMarkdown || this.aiBrief?.markdown || this.aiBrief?.rawMarkdown || '';
      return md ? renderCosmicWebProse(md) : '';
    },
    dailySignals() {
      return Array.isArray(this.daily?.signalsToWatch) && this.daily.signalsToWatch.length
        ? this.daily.signalsToWatch
        : [];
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
    availableAgents() {
      const list = Array.isArray(this.agents) ? this.agents : [];
      return list.slice().sort((a, b) => Number(Boolean(b?.online)) - Number(Boolean(a?.online)));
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
    effectiveBriefingAgentId() {
      const cand = this.briefAgentId || this.effectiveDispatchAgentId;
      if (cand && this.briefingCapableAgents.some((a) => a.id === cand)) {
        return cand;
      }
      return undefined;
    },
    effectiveFollowUpAgentId() {
      const cand = this.briefAgentId || this.effectiveDispatchAgentId;
      if (cand && this.followUpCapableAgents.some((a) => a.id === cand)) {
        return cand;
      }
      return undefined;
    },
    selectedAgentObj() {
      return this.availableAgents.find((a) => a && a.id === this.effectiveDispatchAgentId) || null;
    },
    isBookmarked() {
      return Boolean(this.cluster?.isBookmarked ?? this.cluster?.bookmarked);
    },
  },
  watch: {
    isArchiveMode(open, wasOpen) {
      if (!this.isOpen || open === wasOpen) return;
      this.agentPickerOpen = false;
      this.$nextTick(() => {
        this.$refs.modalShell?.focus();
        if (this.$refs.modalBodyRef) this.$refs.modalBodyRef.scrollTop = 0;
        this.attachComposerResizeObserver();
        this.syncComposerHeight();
      });
    },
    briefingCapableAgents(list) {
      if (this.briefAgentId && !list.some((a) => a.id === this.briefAgentId)) {
        this.briefAgentId = '';
      }
    },
    isOpen: {
      immediate: true,
      handler(open, prev) {
        if (open) {
          this._dockRequested = false;
          this._previousActiveElement = typeof document !== 'undefined' ? document.activeElement : null;
          this._lastOpenMode = this.isDailyMode ? 'daily' : 'report';
          this.briefPerspective = this.webStore.prefs?.defaultPerspective || 'balanced';
          const prefAgent = this.webStore.prefs?.preferredAgentId || '';
          this.briefAgentId = this.briefingCapableAgents.some((a) => a.id === prefAgent) ? prefAgent : '';
          this.dispatchAgentId = this.effectiveDispatchAgentId;
          this.agentPickerOpen = false;
          this.attachFocusContainment();
          this.$nextTick(() => {
            this.$refs.modalShell?.focus?.();
            this.attachComposerResizeObserver();
            this.syncComposerHeight();
          });
        } else {
          this.detachFocusContainment();
          this.detachComposerResizeObserver();
          this.agentPickerOpen = false;
          if (prev === true) {
            const prevEl = this._previousActiveElement;
            const closedMode = this._lastOpenMode || 'report';
            const dockRequested = Boolean(this._dockRequested);
            this._previousActiveElement = null;
            this._dockRequested = false;
            this.$nextTick(() => {
              if (closedMode === 'daily' && this.webStore.intelligenceLink) return;
              if (dockRequested) {
                this.$emit('restore-focus', { mode: closedMode, reason: 'dock' });
                return;
              }
              const canRestorePrev = Boolean(
                prevEl
                && prevEl !== document.body
                && prevEl !== document.documentElement
                && prevEl.isConnected
                && typeof prevEl.focus === 'function',
              );
              if (canRestorePrev) {
                prevEl.focus();
              } else {
                this.$emit('restore-focus', { mode: closedMode });
              }
            });
          }
        }
      },
    },
    agentPickerOpen(open) {
      if (open) {
        this.$nextTick(() => this.updateAgentPopoverPosition());
      }
    },
    'webStore.readerClusterId'() {
      this.composerInput = '';
      this.agentPickerOpen = false;
      this.copySuccess = false;
      this.failedMediaUrls = {};
      this.$nextTick(() => this.resetComposerHeight());
    },
    'webStore.sourceSelectionRev'() {
      this.failedMediaUrls = {};
    },
    'webStore.explicitSourceSwitchRev'() {
      this.composerInput = '';
      this.$nextTick(() => this.resetComposerHeight());
    },
  },
  mounted() {
    document.addEventListener('pointerdown', this.handleOutsideAgentPicker);
    window.addEventListener('resize', this.handleWindowResize);
    this.$nextTick(() => {
      if (this.isOpen) {
        this.attachComposerResizeObserver();
        this.syncComposerHeight();
      }
    });
  },
  beforeUnmount() {
    this.detachFocusContainment();
    this.detachComposerResizeObserver();
    document.removeEventListener('pointerdown', this.handleOutsideAgentPicker);
    window.removeEventListener('resize', this.handleWindowResize);
  },
  methods: {
    handleOutsideAgentPicker(e) {
      if (!this.agentPickerOpen) return;
      const wrap = this.$refs.modalAgentPickerWrap;
      const popover = this.$refs.modalAgentPopover;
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
      this.agentPopoverStyle = computeAgentPopoverStyle(this.$refs.modalComposerBar);
    },
    attachComposerResizeObserver() {
      this.detachComposerResizeObserver();
      if (typeof ResizeObserver !== 'function') return;
      const el = this.$refs.dispatchInput;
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
    domainLabel(domainId) {
      const d = (this.webStore.domains || []).find((x) => x.id === domainId);
      if (!d) return domainId || '';
      return getLocale() === 'en' ? (d.labelEn || d.labelZh || d.id) : (d.labelZh || d.labelEn || d.id);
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
      const el = this.$refs.dispatchInput;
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
      const el = this.$refs.dispatchInput;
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
      this.submitModalFollowUp();
    },
    renderFollowUpHtml(text) {
      return text ? renderCosmicWebProse(String(text)) : '';
    },
    selectStorySource(src) {
      if (!this.cluster?.id || !src?.id) return;
      this.webStore.selectArticleSource(this.cluster.id, {
        itemId: src.id,
        url: src.url || null,
        perspective: this.briefPerspective,
        agentId: this.effectiveBriefingAgentId,
      });
    },
    onBackdropEsc() {
      if (this.webStore.lightboxMedia) return;
      if (this.agentPickerOpen) {
        this.agentPickerOpen = false;
        this.$nextTick(() => this.$refs.modalAgentTrigger?.focus?.());
        return;
      }
      this.closeModal();
    },
    attachFocusContainment() {
      if (typeof document === 'undefined' || this._focusTrapBound) return;
      document.addEventListener('keydown', this.handleModalKeydown, true);
      document.addEventListener('focusin', this.handleModalFocusIn, true);
      this._focusTrapBound = true;
    },
    detachFocusContainment() {
      if (typeof document === 'undefined' || !this._focusTrapBound) return;
      document.removeEventListener('keydown', this.handleModalKeydown, true);
      document.removeEventListener('focusin', this.handleModalFocusIn, true);
      this._focusTrapBound = false;
    },
    getFocusableElements(root) {
      if (!root) return [];
      return Array.from(
        root.querySelectorAll('button, [href], input, select, textarea, summary, [tabindex]:not([tabindex="-1"])'),
      ).filter((el) => {
        const closedDetails = el.closest('details:not([open])');
        return !(el.hasAttribute('tabindex') && el.tabIndex < 0) && !el.disabled && getComputedStyle(el).display !== 'none'
          && !el.closest('[hidden], [inert], [aria-hidden="true"]')
          && (!closedDetails || (el.tagName === 'SUMMARY' && el.parentElement === closedDetails));
      });
    },
    handleModalKeydown(e) {
      if (!this.isOpen || this.webStore.lightboxMedia) return;
      if (e.key === 'Escape' && this.agentPickerOpen) {
        this.agentPickerOpen = false;
        e.preventDefault();
        e.stopPropagation();
        this.$nextTick(() => this.$refs.modalAgentTrigger?.focus?.());
        return;
      }
      if (e.key === 'Tab') {
        this.handleTabTrap(e);
      }
    },
    handleModalFocusIn(e) {
      if (!this.isOpen || this.webStore.lightboxMedia) return;
      const root = this.$refs.modalShell;
      const popover = this.$refs.modalAgentPopover;
      if (!root) return;
      const insideModal = root.contains(e.target) || Boolean(popover && popover.contains(e.target));
      if (e.target && !insideModal) {
        const focusables = this.getFocusableElements(root);
        if (focusables.length) focusables[0].focus();
        else root.focus();
      }
    },
    handleTabTrap(e) {
      const root = this.$refs.modalShell;
      const popover = this.$refs.modalAgentPopover;
      if (!root) return;
      const focusables = [
        ...this.getFocusableElements(root),
        ...(popover ? this.getFocusableElements(popover) : []),
      ];
      if (!focusables.length) {
        e.preventDefault();
        root.focus();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;
      const insideAny = root.contains(active) || Boolean(popover && popover.contains(active));
      if (e.shiftKey) {
        if (active === first || active === root || !insideAny) {
          e.preventDefault();
          last.focus();
        }
      } else if (active === last || !insideAny) {
        e.preventDefault();
        first.focus();
      }
    },
    closeModal() {
      if (this.isDailyMode) {
        this.webStore.closeDailyBriefing();
      } else {
        this.webStore.readerExpanded = false;
      }
    },
    closeAllReader() {
      this.webStore.closeDailyBriefing();
      this.webStore.closeClusterReader();
    },
    collapseToDrawer() {
      this._dockRequested = true;
      this.webStore.drawerCollapsed = false;
      this.webStore.readerExpanded = false;
    },
    switchPerspective(pId) {
      if (!pId || this.briefPerspective === pId || !this.cluster?.id) return;
      this.briefPerspective = pId;
      this.regenerateAiBrief();
    },
    isSafeCitationUrl(url) {
      return isSafeHttpUrl(url);
    },
    selectReaderTab(tab, options = {}) {
      this.webStore.setReaderTab(tab, {
        perspective: this.briefPerspective,
        agentId: this.effectiveBriefingAgentId,
        ...options,
      });
    },
    activateAiFromArticleCta(options = {}) {
      this.selectReaderTab('ai', options);
      this.$nextTick(() => {
        this.$refs.modalAiPanel?.focus?.();
      });
    },
    onReaderTabKeydown(e, currentTab) {
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        const target = currentTab === 'article' ? 'modalTabAiBtn' : 'modalTabArticleBtn';
        this.$refs[target]?.focus?.();
        return;
      }
      if (e.key === 'Home') {
        e.preventDefault();
        this.$refs.modalTabArticleBtn?.focus?.();
        return;
      }
      if (e.key === 'End') {
        e.preventDefault();
        this.$refs.modalTabAiBtn?.focus?.();
        return;
      }
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        this.selectReaderTab(currentTab);
      }
    },
    retryLoadArticle() {
      if (!this.cluster?.id) return;
      this.webStore.loadArticle(this.cluster.id, { force: true });
    },
    openAiSynthesize() {
      this.activateAiFromArticleCta({ mode: 'synthesize', force: true });
    },
    regenerateAiBrief() {
      if (!this.cluster?.id) return;
      this.webStore.generateAiBrief(this.cluster.id, {
        mode: 'brief',
        perspective: this.briefPerspective,
        agentId: this.effectiveBriefingAgentId,
        research: !this.cluster?.isPrivateSource,
        force: true,
      });
    },
    regenerateDaily() {
      this.webStore.openLegacyDailyBriefing({
        agentId: this.briefAgentId || undefined,
        perspective: this.briefPerspective,
        force: true,
      });
    },
    selectAgent(agentId) {
      this.dispatchAgentId = agentId;
      this.agentPickerOpen = false;
      this.$nextTick(() => this.$refs.modalAgentTrigger?.focus?.());
    },
    async submitModalFollowUp(explicitQuestion = null) {
      const q = String(explicitQuestion ?? this.composerInput ?? '').trim();
      if (!q) return;
      if (this.isDailyMode) {
        // Generated daily follow-up suggestions dispatch as aiFollowUp; typed composer drafts use userNote
        // so pressing Enter and clicking the primary Fly button emit identical payloads.
        if (explicitQuestion) {
          this.dispatchPromptToPlanet(q, 'fly');
        } else {
          this.submitDispatch('fly');
        }
        return;
      }
      if (!this.cluster?.id || this.webStore.followUpLoading) return;
      if (!this.canUseInlineFollowUp) {
        this.$emit('toast', t('cosmos.web.report.upgradeAgentHint'));
        return;
      }
      if (!explicitQuestion && q.length > COSMIC_WEB_FOLLOW_UP_MAX_LENGTH) {
        this.webStore.followUpError = t('cosmos.web.report.followUpTooLong');
        return;
      }
      const submittedClusterId = this.cluster.id;
      const prevFail = this.webStore.lastFailedFollowUp;
      if (!explicitQuestion) {
        this.composerInput = '';
        this.$nextTick(() => this.resetComposerHeight());
      }
      const entry = await this.webStore.askFollowUp(submittedClusterId, q, {
        agentId: this.effectiveFollowUpAgentId,
        perspective: this.briefPerspective,
      });
      const failedMeta = this.webStore.lastFailedFollowUp;
      if (
        !entry
        && !explicitQuestion
        && failedMeta
        && failedMeta !== prevFail
        && failedMeta.clusterId === submittedClusterId
        && failedMeta.question === q
        && this.cluster?.id === submittedClusterId
        && !this.composerInput.trim()
      ) {
        this.composerInput = q;
        this.$nextTick(() => this.syncComposerHeight());
      }
      this.$nextTick(() => {
        const scroller = this.$refs.modalBodyRef;
        if (scroller) scroller.scrollTop = scroller.scrollHeight;
      });
    },
    dispatchPromptToPlanet(question, mode = 'fly') {
      const agentId = this.effectiveDispatchAgentId;
      if (!agentId) {
        this.$emit('toast', t('cosmos.web.dispatch.noAgent'));
        return;
      }
      const title = this.isDailyMode
        ? (this.daily?.headline || t('cosmos.web.daily.title'))
        : (this.cluster?.headline || this.cluster?.title || '');
      this.$emit('dispatch-to-planet', {
        agentId,
        planetId: this.agentToPlanet?.[agentId] || null,
        mode,
        intent: 'deepdive',
        userNote: '',
        aiFollowUp: String(question || '').trim() || null,
        clusterId: this.isDailyMode ? null : (this.cluster?.id || null),
        headline: title,
        url: this.isDailyMode ? null : (this.primarySafeUrl || null),
        summary: this.isDailyMode
          ? (this.daily?.overview || '')
          : (this.aiBrief?.tldr || this.cluster?.summaryExcerpt || ''),
      });
      this.$emit('toast', mode === 'fly'
        ? t('cosmos.web.dispatch.sentFly')
        : t('cosmos.web.dispatch.sentBackground'));
      if (mode === 'fly') {
        this.closeAllReader();
      }
    },
    submitDispatch(mode = 'fly') {
      const agentId = this.effectiveDispatchAgentId;
      if (!agentId) {
        this.$emit('toast', t('cosmos.web.dispatch.noAgent'));
        return;
      }
      const title = this.isDailyMode
        ? (this.daily?.headline || t('cosmos.web.daily.title'))
        : (this.cluster?.headline || this.cluster?.title || '');
      const userNote = String(this.composerInput || '').trim();
      this.$emit('dispatch-to-planet', {
        agentId,
        planetId: this.agentToPlanet?.[agentId] || null,
        mode,
        intent: 'deepdive',
        userNote,
        aiFollowUp: null,
        clusterId: this.isDailyMode ? null : (this.cluster?.id || null),
        headline: title,
        url: this.isDailyMode ? null : (this.primarySafeUrl || null),
        summary: this.isDailyMode
          ? (this.daily?.overview || '')
          : (this.aiBrief?.tldr || this.cluster?.summaryExcerpt || ''),
      });
      this.$emit('toast', mode === 'fly'
        ? t('cosmos.web.dispatch.sentFly')
        : t('cosmos.web.dispatch.sentBackground'));
      this.composerInput = '';
      this.$nextTick(() => this.resetComposerHeight());
      if (mode === 'fly') {
        this.closeAllReader();
      }
    },
    async copyMarkdown() {
      const parts = [];
      if (this.cluster?.headline) parts.push(`# ${this.cluster.headline}`);
      if (this.isArticleTab) {
        const rawArticleMd = String(this.webStore.articleData?.markdown || this.webStore.articleData?.contentMd || '').trim();
        const articleMd = stripDuplicateLeadingHeading(rawArticleMd, this.cluster?.headline || '');
        if (articleMd) {
          parts.push(articleMd);
        } else if (this.fallbackExcerpt) {
          parts.push(this.fallbackExcerpt);
        }
      } else {
        if (this.aiBrief?.tldr) parts.push(`> ${this.aiBrief.tldr}`);
        if (this.reportSections.length) {
          for (const s of this.aiBrief.sections || []) {
            if (s.heading) parts.push(`## ${s.heading}`);
            if (s.body) parts.push(s.body);
            if (Array.isArray(s.bullets) && s.bullets.length) {
              parts.push(s.bullets.map((b) => `- ${b}`).join('\n'));
            }
          }
        } else if (this.aiBrief?.fullMarkdown || this.aiBrief?.markdown) {
          parts.push(this.aiBrief.fullMarkdown || this.aiBrief.markdown);
        } else if (Array.isArray(this.aiBrief?.bullets)) {
          parts.push(this.aiBrief.bullets.map((b) => `- ${b}`).join('\n'));
        }
      }
      const text = parts.join('\n\n').trim();
      if (!text) return;
      try {
        await navigator.clipboard.writeText(text);
        this.copySuccess = true;
        this.$emit('toast', t('cosmos.web.reader.copied'));
        setTimeout(() => { this.copySuccess = false; }, 1800);
      } catch {
        this.$emit('toast', t('cosmos.web.reader.copyFailed'));
      }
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
  },
  template: `
    <div
      v-if="isOpen"
      class="cw-modal-backdrop"
      :inert="Boolean(webStore.lightboxMedia)"
      role="dialog"
      aria-modal="true"
      :aria-label="isArchiveMode ? $t('cosmos.web.intelligence.title') : isDailyMode ? (daily?.headline || $t('cosmos.web.daily.title')) : (cluster?.headline || $t('cosmos.web.report.badge'))"
      @pointerdown.stop
      @wheel.stop
      @click.self="closeModal"
      @keydown.esc.stop.prevent="onBackdropEsc"
    >
      <div ref="modalShell" class="cw-modal-shell cw-reader-modal" :class="{ 'cw-intel-modal': isArchiveMode }" tabindex="-1">
        <!-- Fixed Weightless Header -->
        <header class="cw-modal-header">
          <div class="cw-modal-header-left">
            <template v-if="isArchiveMode">
              <span class="cw-badge cw-badge-accent" aria-hidden="true">✦</span>
              <h2 class="cw-modal-title">{{ $t('cosmos.web.intelligence.title') }}</h2>
            </template>
            <template v-else-if="isDailyMode">
              <span class="cw-badge cw-badge-accent">{{ $t('cosmos.web.daily.badge') }}</span>
              <h2 class="cw-modal-title">{{ daily?.headline || $t('cosmos.web.daily.title') }}</h2>
            </template>
            <template v-else>
              <span v-if="cluster?.domainId" class="cw-report-domain">
                <span class="cw-dot" :class="'cw-dot-' + (cluster?.colorToken || 'cyan')"></span>
                <span>{{ domainLabel(cluster.domainId) }}</span>
              </span>
              <span class="cw-badge cw-badge-accent">{{ isAiTab ? $t('cosmos.web.report.badge') : $t('cosmos.web.reader.tabArticle') }}</span>
            </template>
          </div>

          <div class="cw-modal-header-actions">
            <button v-if="isDailyMode && !isArchiveMode" type="button" class="cw-text-btn" @click="webStore.openDailyBriefing()">
              {{ $t('cosmos.web.intelligence.backToArchive') }}
            </button>
            <template v-if="!isDailyMode && cluster">
              <button
                type="button"
                class="cw-icon-btn"
                :class="{ 'is-active': isBookmarked }"
                :title="$t('cosmos.web.action.bookmark')"
                :aria-label="$t('cosmos.web.action.bookmark')"
                @click="webStore.toggleBookmark(cluster.id)"
              >{{ isBookmarked ? '★' : '☆' }}</button>
              <button
                type="button"
                class="cw-text-btn"
                @click="copyMarkdown"
              >{{ copySuccess ? $t('cosmos.web.reader.copied') : $t('cosmos.web.reader.copyMd') }}</button>
              <button
                type="button"
                class="cw-text-btn"
                @click="collapseToDrawer"
              >{{ $t('cosmos.web.reader.dockToDrawer') }}</button>
            </template>
            <button
              type="button"
              class="cw-icon-btn"
              :title="$t('cosmos.web.action.close')"
              :aria-label="$t('cosmos.web.action.close')"
              @click="closeModal"
            >✕</button>
          </div>
        </header>

        <!-- Scrollable Magazine Body -->
        <div ref="modalBodyRef" class="cw-modal-body cw-reader-body" :class="{ 'cw-intel-body': isArchiveMode }">
          <CosmosWebIntelligenceArchive v-if="isArchiveMode" :key="webStore.intelligenceOpenRevision" :store="webStore"
            @legacy="webStore.openLegacyDailyBriefing()" />
          <!-- MODE B: Daily AI Star Briefing -->
          <div v-else-if="isDailyMode" class="cw-reading-column">
            <div class="cw-daily-controls">
              <label class="cw-inline-field">
                <span>{{ $t('cosmos.web.prefs.perspectiveLabel') }}</span>
                <select v-model="briefPerspective" class="cw-select">
                  <option v-for="opt in PERSPECTIVE_OPTIONS" :key="opt.id" :value="opt.id">
                    {{ $t(opt.labelKey) }}
                  </option>
                </select>
              </label>
              <label class="cw-inline-field">
                <span>{{ $t('cosmos.web.prefs.agentLabel') }}</span>
                <select v-model="briefAgentId" class="cw-select">
                  <option value="">{{ $t('cosmos.web.prefs.agentAuto') }}</option>
                  <option v-for="ag in briefingCapableAgents" :key="ag.id" :value="ag.id">
                    {{ ag.name || ag.id }}
                  </option>
                </select>
              </label>
              <button
                type="button"
                class="cw-btn cw-btn-subtle"
                :disabled="webStore.dailyBriefingLoading"
                @click="regenerateDaily"
              >{{ $t('cosmos.web.daily.regenerate') }}</button>
            </div>

            <div v-if="webStore.dailyBriefingLoading" class="cw-shimmer-block">
              <p class="cw-shimmer-label">
                <span class="cw-spinner cw-spinner-sm" aria-hidden="true"></span>
                <span>{{ $t('cosmos.web.daily.loading') }}</span>
              </p>
              <div class="cw-shimmer-line is-wide"></div>
              <div class="cw-shimmer-line is-mid"></div>
              <div class="cw-shimmer-line is-short"></div>
            </div>

            <div v-else-if="webStore.dailyBriefingError" class="cw-state-box cw-state-error">
              <p>{{ webStore.dailyBriefingError }}</p>
              <button type="button" class="cw-btn cw-btn-primary" @click="regenerateDaily">
                {{ $t('cosmos.web.action.retry') }}
              </button>
            </div>

            <template v-else-if="daily">
              <div v-if="daily.generatedAt || daily.agentName" class="cw-meta-row">
                <span v-if="daily.agentName">{{ $t('cosmos.web.ai.byAgent', { name: daily.agentName }) }}</span>
                <span v-if="daily.generatedAt">{{ formatTime(daily.generatedAt) }}</span>
              </div>

              <blockquote v-if="daily.overview" class="cw-pull-quote cw-daily-overview">
                <p>{{ daily.overview }}</p>
              </blockquote>

              <section
                v-for="(sec, idx) in (daily.sections || [])"
                :key="sec.id || sec.domain || idx"
                class="cw-brief-section"
              >
                <h3 class="cw-section-heading">
                  <span v-if="sec.colorToken" class="cw-dot" :class="'cw-dot-' + sec.colorToken"></span>
                  {{ sec.domain || sec.title || domainLabel(sec.domainId) }}
                </h3>
                <ul v-if="Array.isArray(sec.bullets) && sec.bullets.length" class="cw-bullet-list">
                  <li v-for="(b, bIdx) in sec.bullets" :key="bIdx">{{ b }}</li>
                </ul>
              </section>

              <section v-if="dailySignals.length" class="cw-whisper-section">
                <h4 class="cw-whisper-heading">{{ $t('cosmos.web.daily.signalsTitle') }}</h4>
                <ul class="cw-whisper-prompts">
                  <li v-for="(sig, idx) in dailySignals" :key="idx" class="cw-whisper-item">
                    <button
                      type="button"
                      class="cw-whisper-btn"
                      @click="dispatchPromptToPlanet(typeof sig === 'string' ? sig : (sig.label || sig.title))"
                    >
                      <span class="cw-whisper-arrow" aria-hidden="true">→</span>
                      <span class="cw-whisper-text">{{ typeof sig === 'string' ? sig : (sig.label || sig.title) }}</span>
                    </button>
                  </li>
                </ul>
              </section>

              <section v-if="Array.isArray(daily.followUps) && daily.followUps.length" class="cw-whisper-section">
                <h4 class="cw-whisper-heading">{{ $t('cosmos.web.report.followUpTitle') }}</h4>
                <ul class="cw-whisper-prompts">
                  <li v-for="(q, idx) in daily.followUps" :key="idx" class="cw-whisper-item">
                    <button
                      type="button"
                      class="cw-whisper-btn"
                      @click="dispatchPromptToPlanet(q)"
                    >
                      <span class="cw-whisper-arrow" aria-hidden="true">→</span>
                      <span class="cw-whisper-text">{{ q }}</span>
                    </button>
                  </li>
                </ul>
              </section>
            </template>

            <div v-else class="cw-state-box">
              <p>{{ $t('cosmos.web.daily.empty') }}</p>
              <button type="button" class="cw-btn cw-btn-primary" @click="regenerateDaily">
                {{ $t('cosmos.web.daily.generateNow') }}
              </button>
            </div>
          </div>

          <!-- MODE A: Expanded Story Reader (Original Text + Images First, On-Demand AI Brief) -->
          <div v-else class="cw-reading-column">
            <h1 class="cw-article-headline">{{ cluster?.headline || cluster?.title || '' }}</h1>

            <div class="cw-report-meta-top">
              <span v-if="cluster?.publishedAt" class="cw-report-time">{{ formatTime(cluster.publishedAt) }}</span>
              <span v-if="cluster?.heatScore !== undefined" class="cw-report-time">
                {{ $t('cosmos.web.feed.heatLabel', { score: Math.round(cluster.heatScore) }) }}
              </span>
              <span v-if="cluster?.isPrivateSource" class="cw-verified-tag">
                {{ $t('cosmos.web.report.privateLocalBadge') }}
              </span>
              <span v-else-if="isAiTab && activeBriefEvidenceCount > 0" class="cw-verified-tag">
                ✦ {{ $t('cosmos.web.report.webVerified', { count: activeBriefEvidenceCount }) }}
              </span>
            </div>

            <!-- Source Switcher & Subtle External Footnotes -->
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
                  id="cw-modal-tab-article"
                  ref="modalTabArticleBtn"
                  type="button"
                  role="tab"
                  aria-controls="cw-modal-panel-article"
                  :tabindex="isArticleTab ? 0 : -1"
                  class="cw-reader-tab cw-reader-tab-article"
                  :class="{ 'is-active': isArticleTab }"
                  :aria-selected="isArticleTab"
                  @click="selectReaderTab('article')"
                  @keydown="onReaderTabKeydown($event, 'article')"
                >{{ $t('cosmos.web.reader.tabArticleShort') }}</button>
                <button
                  id="cw-modal-tab-ai"
                  ref="modalTabAiBtn"
                  type="button"
                  role="tab"
                  aria-controls="cw-modal-panel-ai"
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
                  <span v-if="!isAiTab && aiBrief && !webStore.aiBriefLoading" class="cw-tab-ready-dot" aria-hidden="true"></span>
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
                  @click="regenerateAiBrief"
                >↻ {{ $t('cosmos.web.ai.regenerate') }}</button>
              </div>
            </div>

            <!-- PRIMARY VIEW: Clean Original Article (Text + Proxied Inline Images) -->
            <div
              v-if="isArticleTab"
              id="cw-modal-panel-article"
              ref="modalArticlePanel"
              role="tabpanel"
              aria-labelledby="cw-modal-tab-article"
              tabindex="-1"
              class="cw-reader-tabpanel"
            >
              <template v-if="webStore.articleLoading">
                <blockquote v-if="fallbackExcerpt" class="cw-pull-quote cw-immediate-excerpt">
                  <p>{{ fallbackExcerpt }}</p>
                </blockquote>
                <section v-if="articleFallbackMedia.length" class="cw-media-section">
                  <div class="cw-media-strip cw-media-strip-wide">
                    <button
                      v-for="(m, idx) in articleFallbackMedia"
                      :key="m.proxyUrl + idx"
                      type="button"
                      class="cw-media-tile"
                      @click="webStore.openLightbox(m)"
                    >
                      <img
                        :src="m.proxyUrl"
                        :alt="m.caption || cluster?.headline || ''"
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

              <div v-else-if="!articleUnavailable" class="cw-article-flow cw-article-flow-wide">
                <section v-if="articleFallbackMedia.length" class="cw-media-section">
                  <div class="cw-media-strip cw-media-strip-wide">
                    <button
                      v-for="(m, idx) in articleFallbackMedia"
                      :key="m.proxyUrl + idx"
                      type="button"
                      class="cw-media-tile"
                      @click="webStore.openLightbox(m)"
                    >
                      <img
                        :src="m.proxyUrl"
                        :alt="m.caption || cluster?.headline || ''"
                        loading="lazy"
                        class="cw-media-img"
                        @error="onMediaError(m)"
                      />
                      <span v-if="m.kind === 'gif'" class="cw-gif-badge">{{ $t('cosmos.web.report.gifBadge') }}</span>
                      <span v-if="m.caption" class="cw-media-caption">{{ m.caption }}</span>
                    </button>
                  </div>
                </section>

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
                        :alt="block.caption || cluster?.headline || ''"
                        loading="lazy"
                        class="cw-article-img"
                        @error="onMediaError(block)"
                      />
                      <span v-if="block.kind === 'gif'" class="cw-gif-badge">{{ $t('cosmos.web.report.gifBadge') }}</span>
                    </button>
                    <figcaption v-if="block.caption" class="cw-article-figcaption">{{ block.caption }}</figcaption>
                  </figure>
                </template>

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

              <div v-else class="cw-article-flow cw-article-flow-wide">
                <blockquote v-if="fallbackExcerpt" class="cw-pull-quote cw-immediate-excerpt">
                  <p>{{ fallbackExcerpt }}</p>
                </blockquote>
                <section v-if="articleFallbackMedia.length" class="cw-media-section">
                  <div class="cw-media-strip cw-media-strip-wide">
                    <button
                      v-for="(m, idx) in articleFallbackMedia"
                      :key="m.proxyUrl + idx"
                      type="button"
                      class="cw-media-tile"
                      @click="webStore.openLightbox(m)"
                    >
                      <img
                        :src="m.proxyUrl"
                        :alt="m.caption || cluster?.headline || ''"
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
              id="cw-modal-panel-ai"
              ref="modalAiPanel"
              role="tabpanel"
              aria-labelledby="cw-modal-tab-ai"
              tabindex="-1"
              class="cw-reader-tabpanel"
            >
              <!-- Perspective Switcher (Only in AI Mode) -->
              <div class="cw-perspective-bar">
                <div class="cw-perspective-pills" role="group" :aria-label="$t('cosmos.web.prefs.perspectiveLabel')">
                  <button
                    v-for="opt in PERSPECTIVE_OPTIONS"
                    :key="opt.id"
                    type="button"
                    class="cw-persp-btn"
                    :class="{ 'is-active': briefPerspective === opt.id }"
                    :aria-pressed="briefPerspective === opt.id"
                    @click="switchPerspective(opt.id)"
                  >{{ $t(opt.shortKey) }}</button>
                </div>
              </div>

              <!-- Immediate 0ms Stored Excerpt (Shown while AI is loading or unavailable) -->
              <blockquote
                v-if="fallbackExcerpt && (webStore.aiBriefLoading || webStore.aiBriefError || !aiBrief)"
                class="cw-pull-quote cw-immediate-excerpt"
              >
                <p>{{ fallbackExcerpt }}</p>
              </blockquote>

              <!-- Loading Shimmer -->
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
                    <button type="button" class="cw-btn cw-btn-primary" @click="regenerateAiBrief">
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

              <!-- Magazine Editorial Flow -->
              <div v-else-if="aiBrief" class="cw-magazine-flow">
                <blockquote v-if="aiBrief.tldr" class="cw-pull-quote">
                  <p>{{ aiBrief.tldr }}</p>
                </blockquote>

                <section v-if="verifiedMedia.length" class="cw-media-section">
                  <div class="cw-media-strip cw-media-strip-wide">
                    <button
                      v-for="(m, idx) in verifiedMedia"
                      :key="m.proxyUrl + idx"
                      type="button"
                      class="cw-media-tile"
                      @click="webStore.openLightbox(m)"
                    >
                      <img
                        :src="m.proxyUrl"
                        :alt="m.caption || cluster?.headline || ''"
                        loading="lazy"
                        class="cw-media-img"
                        @error="onMediaError(m)"
                      />
                      <span v-if="m.kind === 'gif'" class="cw-gif-badge">{{ $t('cosmos.web.report.gifBadge') }}</span>
                      <span v-if="m.caption" class="cw-media-caption">{{ m.caption }}</span>
                    </button>
                  </div>
                </section>

                <template v-if="reportSections.length">
                  <section v-for="(sec, idx) in reportSections" :key="idx" class="cw-editorial-sec">
                    <h3 v-if="sec.heading" class="cw-editorial-h">{{ sec.heading }}</h3>
                    <div v-if="sec.html" class="cw-markdown-prose" v-html="sec.html"></div>
                    <ul v-if="sec.bullets.length" class="cw-bullet-list">
                      <li v-for="(b, bIdx) in sec.bullets" :key="bIdx">{{ b }}</li>
                    </ul>
                  </section>
                </template>

                <template v-else>
                  <section v-if="Array.isArray(aiBrief.bullets) && aiBrief.bullets.length" class="cw-editorial-sec">
                    <h3 class="cw-editorial-h">{{ $t('cosmos.web.ai.keyPoints') }}</h3>
                    <ul class="cw-bullet-list">
                      <li v-for="(b, idx) in aiBrief.bullets" :key="idx">{{ b }}</li>
                    </ul>
                  </section>
                  <section v-if="aiBrief.impact" class="cw-editorial-sec">
                    <h3 class="cw-editorial-h">{{ $t('cosmos.web.ai.impact') }}</h3>
                    <p class="cw-editorial-p">{{ aiBrief.impact }}</p>
                  </section>
                  <div
                    v-if="!aiBrief.tldr && renderedAiMarkdownHtml"
                    class="cw-markdown-prose"
                    v-html="renderedAiMarkdownHtml"
                  ></div>
                </template>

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

              <div v-else class="cw-state-box">
                <p>{{ $t('cosmos.web.ai.empty') }}</p>
                <div class="cw-state-actions">
                  <button type="button" class="cw-btn cw-btn-primary" @click="regenerateAiBrief">
                    ✦ {{ $t('cosmos.web.ai.generateNow') }}
                  </button>
                </div>
              </div>

              <!-- Deterministic Media while AI loading -->
              <section v-if="webStore.aiBriefLoading && verifiedMedia.length" class="cw-media-section">
                <div class="cw-media-strip cw-media-strip-wide">
                  <button
                    v-for="(m, idx) in verifiedMedia"
                    :key="m.proxyUrl + idx"
                    type="button"
                    class="cw-media-tile"
                    @click="webStore.openLightbox(m)"
                  >
                    <img
                      :src="m.proxyUrl"
                      :alt="m.caption || cluster?.headline || ''"
                      loading="lazy"
                      class="cw-media-img"
                      @error="onMediaError(m)"
                    />
                    <span v-if="m.kind === 'gif'" class="cw-gif-badge">{{ $t('cosmos.web.report.gifBadge') }}</span>
                  </button>
                </div>
              </section>
            </div>

            <!-- Authentic Community Hot Comments -->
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

            <!-- Inline Follow-Up Q&A Thread -->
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

            <!-- Whispering Editorial Follow-Up Prompts -->
            <section v-if="isAiTab && aiBrief && Array.isArray(aiBrief.followUps) && aiBrief.followUps.length" class="cw-whisper-section">
              <h4 class="cw-whisper-heading">{{ $t('cosmos.web.report.followUpTitle') }}</h4>
              <p v-if="agentsLive && !canUseInlineFollowUp" class="cw-inline-hint">{{ $t('cosmos.web.report.upgradeAgentHint') }}</p>
              <ul class="cw-whisper-prompts">
                <li v-for="(q, idx) in aiBrief.followUps" :key="idx" class="cw-whisper-item">
                  <button
                    type="button"
                    class="cw-whisper-btn"
                    :disabled="webStore.followUpLoading || !canUseInlineFollowUp"
                    :title="canUseInlineFollowUp ? $t('cosmos.web.report.askAiHint') : $t('cosmos.web.report.upgradeAgentHint')"
                    @click="submitModalFollowUp(q)"
                  >
                    <span class="cw-whisper-arrow" aria-hidden="true">→</span>
                    <span class="cw-whisper-text">{{ q }}</span>
                  </button>
                  <button
                    type="button"
                    class="cw-whisper-planet-btn"
                    :title="$t('cosmos.web.report.sendToPlanetHint')"
                    :aria-label="$t('cosmos.web.report.sendToPlanetHint')"
                    @click.stop="dispatchPromptToPlanet(q, 'fly')"
                  >☉</button>
                </li>
              </ul>
            </section>
          </div>
        </div>

        <!-- Fixed Two-Row Atmospheric Bottom Composer -->
        <footer v-if="!isArchiveMode" class="cw-modal-footer">
          <div ref="modalComposerBar" class="cw-composer-bar">
            <textarea
              ref="dispatchInput"
              v-model="composerInput"
              rows="1"
              class="cw-composer-input"
              :placeholder="isDailyMode ? $t('cosmos.web.report.dailyComposerPlaceholder') : $t('cosmos.web.report.composerPlaceholder')"
              :aria-label="isDailyMode ? $t('cosmos.web.report.dailyComposerPlaceholder') : $t('cosmos.web.report.composerPlaceholder')"
              @input="onComposerInput"
              @keydown.enter="onComposerEnter"
            ></textarea>

            <div class="cw-composer-toolbar">
              <div ref="modalAgentPickerWrap" class="cw-agent-picker-wrap">
                <button
                  ref="modalAgentTrigger"
                  type="button"
                  class="cw-agent-trigger"
                  :aria-expanded="agentPickerOpen"
                  :title="$t('cosmos.web.report.agentPickerTitle')"
                  @click="agentPickerOpen = !agentPickerOpen"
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
                  @click="submitDispatch('background')"
                >
                  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <path d="M2.5 8h8.25M7.75 4.75L11 8l-3.25 3.25M13.5 3.75v8.5" />
                  </svg>
                </button>
                <template v-if="!isDailyMode">
                  <button
                    type="button"
                    class="cw-composer-icon-btn cw-composer-fly-btn"
                    :disabled="!effectiveDispatchAgentId"
                    :title="$t('cosmos.web.report.flyDispatchShort')"
                    :aria-label="$t('cosmos.web.report.flyDispatchShort')"
                    @click="submitDispatch('fly')"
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
                    @click="submitModalFollowUp()"
                  >
                    <span v-if="webStore.followUpLoading" class="cw-spinner cw-spinner-xs" aria-hidden="true"></span>
                    <svg v-else viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <path d="M8 12.25V3.75M4.5 7.25L8 3.75l3.5 3.5" />
                    </svg>
                  </button>
                </template>
                <button
                  v-else
                  type="button"
                  class="cw-send-orb cw-composer-fly-btn"
                  :disabled="!effectiveDispatchAgentId"
                  :title="$t('cosmos.web.report.flyDispatchShort')"
                  :aria-label="$t('cosmos.web.report.flyDispatchShort')"
                  @click="submitDispatch('fly')"
                >
                  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <path d="M4.5 11.5L11.5 4.5M6.25 4.5H11.5V9.75" />
                  </svg>
                </button>
              </div>
            </div>
          </div>
        </footer>
      </div>

      <!-- Viewport-Contained Modal Agent Picker Popover (outside .cw-modal overflow clip) -->
      <div
        v-if="agentPickerOpen"
        ref="modalAgentPopover"
        class="cw-agent-popover is-modal-popover"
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
    </div>
  `,
};
