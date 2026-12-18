import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createIntelligence } from './intelligence.js';
import { CONFIG } from '../config.js';
import { userDb } from '../db/user-db.js';
import * as db from '../db/cosmic-web-db.js';
import { webClients } from '../context.js';
import { sendToWebClient } from '../ws-utils.js';
import { BUILTIN_DOMAINS, BUILTIN_SOURCES } from './catalog.js';
import { fetchSource, SOURCE_EXCERPT_LIMIT } from './sources.js';
import { safeFetch, validateExternalUrl } from './safe-fetch.js';
import { setTimeout as delay } from 'node:timers/promises';
import { cleanText, normalizeMedia, parseAttributesLinear, parseTimestamp, scanMarkup } from './rss-parser.js';
import { stripPrivateUrls } from './private-redactor.js';
import { extractCommunityEnrichment, verifyStoredCommunityMedia } from './community-extractor.js';
import { canonicalMediaUrl, toProxyMediaUrl } from './media-proxy.js';
import { ARTICLE_EXTRACTOR_VERSION, extractCleanArticle, flashArticle, isSecurityInterstitial } from './article-extractor.js';
import { buildGraphProjection, canonicalizeUrl, CLUSTER_THRESHOLD, CLUSTER_WINDOW_MS, clusterSimilarity, computeHeatScore, extractTokens } from './clusterer.js';
import { clearAllCosmicWebAiRequests, listCapableAgentsForUser, requestCosmicWebAi, validateCosmicWebAiResult } from './ai-bridge.js';

export const PRIVATE_BRIEF_CONTEXT_VERSION = 7;

const briefContextFallbackSecret = randomBytes(32).toString('hex');
function briefContextSigningKey() {
  return `cw-brief-ctx-v${PRIVATE_BRIEF_CONTEXT_VERSION}:${CONFIG?.jwtSecret || briefContextFallbackSecret}`;
}
function computeBriefContextSignature(userId, clusterId, itemId, exp, briefContext) {
  return createHmac('sha256', briefContextSigningKey())
    .update(JSON.stringify([PRIVATE_BRIEF_CONTEXT_VERSION, userId, clusterId, itemId, exp, briefContext]))
    .digest('base64url');
}
function mintBriefContextToken({ userId, clusterId, itemId, briefContext, now = Date.now(), ttlMs = 6 * 60 * 60_000 }) {
  const exp = Math.floor((now + ttlMs) / 1000);
  const sig = computeBriefContextSignature(userId, clusterId, itemId, exp, briefContext);
  return `${PRIVATE_BRIEF_CONTEXT_VERSION}.${exp}.${sig}`;
}
function verifyBriefContextToken({ token, userId, clusterId, itemId, briefContext, now = Date.now() }) {
  if (typeof token !== 'string' || !token || token.length > 256) return false;
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  const ver = Number.parseInt(parts[0], 10);
  const exp = Number.parseInt(parts[1], 10);
  const sig = parts[2];
  if (ver !== PRIVATE_BRIEF_CONTEXT_VERSION || !Number.isSafeInteger(exp) || exp < Math.floor(now / 1000) || !sig) return false;
  const expected = Buffer.from(computeBriefContextSignature(userId, clusterId, itemId, exp, briefContext));
  const actual = Buffer.from(sig);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

const minute = 60_000;
const refreshTtl = 5 * minute;
const defaultDomains = BUILTIN_DOMAINS.filter(d => d.defaultEnabled).map(d => d.id);
const domainIds = new Set(BUILTIN_DOMAINS.map(d => d.id));
const builtinSourceIds = new Set(BUILTIN_SOURCES.map(s => s.id));
const colors = new Set(BUILTIN_DOMAINS.map(d => d.colorToken));
const error = (status, message) => Object.assign(new Error(message), { status });
const fail = message => { throw error(400, message); };
const lower = value => String(value ?? '').normalize('NFKC').toLowerCase();
const hash = (...args) => createHash('sha256').update(JSON.stringify(args)).digest('hex');
const object = value => value && Object.getPrototypeOf(value) === Object.prototype;
const trim = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : '';
const defaults = () => ({ enabledDomainIds: [...defaultDomains], customDomains: [], watchKeywords: [], muteKeywords: [],
  disabledSources: [], preferredAgentId: '', defaultPerspective: 'balanced', onboarded: false, autoRefreshMinutes: 15 });
const preferred = userId => {
  const stored = db.loadUserPrefs(userId);
  const prefs = { ...defaults(), ...stored };
  const normalizedCustom = prefs.customDomains.map(d => ({ aiRadar: false, ...d }));
  const persistedIds = db.listPersistedUserDomainIds(userId);
  const activeColliding = normalizedCustom.filter(d => domainIds.has(d.id));
  const activeCollidingIds = new Set(activeColliding.map(d => d.id));
  const retiredColliding = persistedIds.filter(id => domainIds.has(id) && !activeCollidingIds.has(id));
  if (!activeColliding.length && !retiredColliding.length) {
    return { ...prefs, customDomains: normalizedCustom };
  }
  // Idempotent migration: remap any active or retired legacy owner-private domain ID that collides with a built-in domain.
  // Reserve built-ins, active custom IDs, AND all persisted domain IDs in cw_sources/cw_items.
  const usedIds = new Set([
    ...domainIds,
    ...persistedIds,
    ...normalizedCustom.filter(d => !domainIds.has(d.id)).map(d => d.id),
  ]);
  const remaps = [];
  const migratedCustom = normalizedCustom.map(d => {
    if (!domainIds.has(d.id)) return d;
    let candidate = `custom-${d.id}`;
    for (let n = 2; usedIds.has(candidate); n++) candidate = `custom-${d.id}-${n}`;
    usedIds.add(candidate);
    remaps.push([d.id, candidate]);
    return { ...d, id: candidate };
  });
  for (const oldId of retiredColliding) {
    let candidate = `retired-${oldId}`;
    for (let n = 2; usedIds.has(candidate); n++) candidate = `retired-${oldId}-${n}`;
    usedIds.add(candidate);
    remaps.push([oldId, candidate]);
  }
  const remappedDisabled = new Set(Array.isArray(prefs.disabledSources) ? prefs.disabledSources : []);
  if (remaps.length) {
    db.cosmicWebTransaction(() => {
      for (const [oldId, newId] of remaps) {
        const existingSources = db.listSourcesForUserDomain(userId, oldId);
        for (const row of existingSources) {
          const newSourceId = row.kind === 'radar'
            ? `radar-${hash(userId, newId)}`
            : `rss-${hash(userId, newId, row.url)}`;
          db.remapUserSource({ userId, oldSourceId: row.id, newSourceId, newDomainId: newId });
          if (remappedDisabled.has(row.id)) {
            remappedDisabled.delete(row.id);
            remappedDisabled.add(newSourceId);
          }
        }
        if (remappedDisabled.has(radarId(oldId))) {
          remappedDisabled.delete(radarId(oldId));
          remappedDisabled.add(radarId(newId));
        }
        // Catch any remaining items/sources referencing oldId directly
        db.migrateCustomDomainId(userId, oldId, newId);
      }
      if (stored || activeColliding.length) {
        const persistedPrefs = { ...prefs, customDomains: migratedCustom, disabledSources: [...remappedDisabled] };
        db.saveUserPrefs(userId, persistedPrefs, Date.now());
      }
    });
    return { ...prefs, customDomains: migratedCustom, disabledSources: [...remappedDisabled] };
  }
  return { ...prefs, customDomains: migratedCustom, disabledSources: [...remappedDisabled] };
};
const publicPrefs = ({ enabledDomainIds, ...prefs }) => ({ ...prefs, enabledDomains: enabledDomainIds });
const radarId = domainId => `radar-${domainId}`;
const publicSourceId = row => row.kind === 'radar' ? radarId(row.domain_id) : row.id;
const itemSourceId = row => row.source_kind === 'radar' ? radarId(row.domain_id) : row.source_id;
const sourceFromRow = row => ({ id: publicSourceId(row), ownerUserId: row.owner_user_id, domainId: row.domain_id, name: row.name,
  url: row.url, kind: row.kind, lastAttemptAt: row.last_attempt_at });

const SEARCH_MAX_LENGTH = 200;
const SEARCH_MAX_TERMS = 12;

function matches(words, fields) { return words.some(word => fields.some(text => lower(text).includes(lower(word)))); }
function parseSearchQuery(raw) {
  if (raw === undefined || raw === null) return { active: false, terms: [], fullLower: '' };
  if (typeof raw !== 'string') fail('Invalid search query');
  const clean = raw.trim();
  if (!clean) return { active: false, terms: [], fullLower: '' };
  if (clean.length > SEARCH_MAX_LENGTH) fail(`Search query exceeds ${SEARCH_MAX_LENGTH} characters`);

  const terms = [];
  const seen = new Set();
  let i = 0;
  const n = clean.length;
  while (i < n) {
    while (i < n && /\s/.test(clean[i])) i += 1;
    if (i >= n) break;
    if (clean[i] === '"') {
      const end = clean.indexOf('"', i + 1);
      if (end < 0) fail('Invalid search query: unclosed quote');
      const phrase = lower(clean.slice(i + 1, end).trim());
      if (!phrase) fail('Invalid search query: empty quoted phrase');
      if (!seen.has(phrase)) {
        seen.add(phrase);
        terms.push(phrase);
        if (terms.length > SEARCH_MAX_TERMS) fail(`Search query cannot exceed ${SEARCH_MAX_TERMS} terms`);
      }
      i = end + 1;
    } else {
      let end = i;
      while (end < n && !/\s/.test(clean[end]) && clean[end] !== '"') end += 1;
      const word = lower(clean.slice(i, end).trim());
      if (word && !seen.has(word)) {
        seen.add(word);
        terms.push(word);
        if (terms.length > SEARCH_MAX_TERMS) fail(`Search query cannot exceed ${SEARCH_MAX_TERMS} terms`);
      }
      i = end;
    }
  }
  if (!terms.length) fail('Invalid search query');
  return { active: true, terms, fullLower: lower(clean.replace(/"/g, '').trim()) };
}
function scoreClusterSearch(cluster, terms, fullLower, domainMap) {
  if (!terms.length) return 1;
  const headline = lower(cluster.headline);
  const itemTitles = cluster.items.map(i => lower(i.title));
  const excerpts = [lower(cluster.summaryExcerpt), ...cluster.items.map(i => lower(i.summaryExcerpt))];
  const domainLabels = [];
  for (const id of [cluster.domainId, ...(cluster.relatedDomains ?? [])]) {
    const d = domainMap.get(id);
    if (d) {
      if (d.nameZh) domainLabels.push(lower(d.nameZh));
      if (d.nameEn) domainLabels.push(lower(d.nameEn));
      if (d.name) domainLabels.push(lower(d.name));
    }
  }
  const meta = [
    ...(cluster.sourceNames ?? []).map(lower),
    ...cluster.items.map(i => lower(i.sourceName)),
    ...(cluster.keywords ?? []).map(lower),
    ...domainLabels,
  ];
  let score = 0;
  let headlineHits = 0;
  for (const term of terms) {
    let best = 0;
    if (headline.includes(term)) {
      best = 20;
      headlineHits += 1;
    } else if (itemTitles.some(t => t.includes(term))) {
      best = 12;
    } else if (excerpts.some(t => t.includes(term))) {
      best = 6;
    } else if (meta.some(t => t.includes(term))) {
      best = 4;
    } else {
      return 0;
    }
    score += best;
  }
  if (fullLower && headline.includes(fullLower)) score += 120;
  if (headlineHits === terms.length) score += 50;
  return score;
}
function enabledIds(prefs) {
  return new Set([...prefs.enabledDomainIds, ...prefs.customDomains.filter(d => d.enabled).map(d => d.id)]);
}
function toItem(row) {
  return { id: row.id, sourceId: itemSourceId(row), domainId: row.domain_id, sourceName: row.source_name,
    url: row.url, title: row.title, summaryExcerpt: row.summary_excerpt, publishedAt: row.published_at,
    media: JSON.parse(row.media_json), excerptVersion: row.excerpt_version ?? 0 };
}

export function ingestCosmicWebItems(source, items, now = Date.now()) {
  const ownerUserId = source.ownerUserId ?? null;
  return db.cosmicWebTransaction(() => {
    db.upsertSource({ ...source, ownerUserId });
    const dated = items.filter(i => i.publishedAt >= now - db.RETENTION_MS).sort((a, b) => a.publishedAt - b.publishedAt);
    if (!dated.length) return 0;
    const recent = db.listRecentClusters(ownerUserId, Math.max(now - CLUSTER_WINDOW_MS, dated[0].publishedAt - CLUSTER_WINDOW_MS))
      .map(c => ({ id: c.id, publishedAt: c.published_at, keywords: JSON.parse(c.keywords_json) }));
    let added = 0;
    for (const i of dated) {
      const excerptVersion = Number.isInteger(i.excerptVersion) ? i.excerptVersion : 0;
      const existing = db.findItemBySourceUrl(source.id, ownerUserId, i.url);
      if (existing) {
        if (ownerUserId === null && !existing.summary_excerpt && i.summaryExcerpt) {
          db.backfillPublicExcerpt(existing.id, i.summaryExcerpt);
        }
        if (Array.isArray(i.media) && i.media.length) {
          db.backfillItemMedia(source.id, ownerUserId, i.url, i.media);
        }
        // Upgrade legacy unversioned private RSS excerpts (item + cluster) once refreshed through the sanitized single-pass pipeline.
        if (ownerUserId !== null && excerptVersion >= db.PRIVATE_EXCERPT_VERSION && (existing.excerpt_version ?? 0) < excerptVersion) {
          db.upgradePrivateExcerpt(existing.id, existing.cluster_id, ownerUserId, i.summaryExcerpt ?? '', excerptVersion);
        }
        continue;
      }
      const keywords = extractTokens(i.title);
      const withinWindow = i.publishedAt >= now - CLUSTER_WINDOW_MS;
      const prior = withinWindow && db.findRecentClusterByUrl(ownerUserId, i.url, now - CLUSTER_WINDOW_MS, now);
      let best = prior && { id: prior.id, publishedAt: prior.published_at };
      if (withinWindow && !best) {
        let score = CLUSTER_THRESHOLD;
        for (const candidate of recent) {
          if (candidate.publishedAt < now - CLUSTER_WINDOW_MS) continue;
          const similarity = clusterSimilarity(keywords, candidate.keywords);
          if (similarity >= score && (!best || similarity > score)) { best = candidate; score = similarity; }
        }
      }
      const id = best?.id ?? randomUUID();
      const cluster = { id, ownerUserId, headline: i.title, summaryExcerpt: i.summaryExcerpt ?? '', keywords, publishedAt: i.publishedAt, excerptVersion };
      db.upsertCluster(cluster);
      const candidate = best && recent.find(c => c.id === best.id);
      if (candidate) candidate.publishedAt = Math.max(candidate.publishedAt, i.publishedAt);
      else if (withinWindow) recent.push({ id, keywords, publishedAt: i.publishedAt });
      added += db.insertItem({ ...i, summaryExcerpt: i.summaryExcerpt ?? '', excerptVersion, id: randomUUID(), ownerUserId, clusterId: id,
        domainId: source.domainId, sourceId: source.id });
    }
    return added;
  });
}

function listClusters(userId, prefs, now, id) {
  const rows = db.listVisibleClusters(userId, id);
  const states = db.listUserClusterStates(userId);
  const grouped = new Map(rows.map(r => [r.id, []]));
  for (const row of db.listVisibleItems(userId, [...grouped.keys()])) grouped.get(row.cluster_id).push(row);
  const enabled = enabledIds(prefs);
  return rows.flatMap(row => {
    const rawArticles = grouped.get(row.id);
    const articles = rawArticles.filter(
      item => item.source_enabled !== 0 && !prefs.disabledSources.includes(itemSourceId(item)),
    );
    if (!articles.length) return [];
    const isPrivateSource = articles.some(a => a.owner_user_id !== null);
    // Strip untrusted private RSS media URLs from item projections and downstream Agent payloads.
    const items = articles.map(articleRow => (isPrivateSource || articleRow.owner_user_id !== null)
      ? { ...toItem(articleRow), media: [] }
      : toItem(articleRow));
    const filteredOut = articles.length < rawArticles.length;
    const headlineProven = !filteredOut && items.some(i => i.title === row.headline);
    const headline = headlineProven ? row.headline : (items[0]?.title || '');
    const provenExcerptItem = (!filteredOut && row.summary_excerpt)
      ? items.reduce((best, it) => {
        if (it.summaryExcerpt !== row.summary_excerpt) return best;
        if (!best) return it;
        return (it.excerptVersion ?? 0) > (best.excerptVersion ?? 0) ? it : best;
      }, null)
      : null;
    const preferredExcerptItem = items.reduce((best, it) => {
      if (!it.summaryExcerpt) return best;
      if (!best) return it;
      return (it.excerptVersion ?? 0) > (best.excerptVersion ?? 0) ? it : best;
    }, null);
    let summaryExcerpt;
    let excerptVersion;
    if (provenExcerptItem) {
      summaryExcerpt = provenExcerptItem.summaryExcerpt;
      excerptVersion = provenExcerptItem.excerptVersion ?? 0;
    } else if (!row.summary_excerpt && !filteredOut) {
      summaryExcerpt = '';
      excerptVersion = items[0]?.excerptVersion ?? 0;
    } else if (preferredExcerptItem) {
      summaryExcerpt = preferredExcerptItem.summaryExcerpt;
      excerptVersion = preferredExcerptItem.excerptVersion ?? 0;
    } else {
      summaryExcerpt = '';
      excerptVersion = 0;
    }
    const keywords = headlineProven
      ? JSON.parse(row.keywords_json)
      : [...new Set(items.flatMap(i => extractTokens(i.title)))];
    const fields = [headline, summaryExcerpt, ...items.map(i => i.title), ...keywords];
    // Owner-private rows belong only to custom domains; never project them into built-in domains.
    const actual = [...new Set(items
      .filter((i, idx) => articles[idx].owner_user_id === null || !domainIds.has(i.domainId))
      .map(i => i.domainId))];
    const custom = prefs.customDomains.filter(d => d.enabled && d.keywords.length && matches(d.keywords, fields)).map(d => d.id);
    const allDomains = [...new Set([...actual, ...custom])];
    if (!allDomains.length) return [];
    const domainId = allDomains.find(d => enabled.has(d)) ?? actual[0] ?? allDomains[0];
    const sourceNames = [...new Set(items.map(i => i.sourceName))];
    const state = states.get(row.id) ?? { unread: true, bookmarked: false };
    const domain = [...BUILTIN_DOMAINS, ...prefs.customDomains].find(d => d.id === domainId);
    return [{ id: row.id, clusterId: row.id, headline, summaryExcerpt,
      excerptVersion,
      primaryUrl: items[0]?.url || '', isPrivateSource,
      keywords, publishedAt: row.published_at, domainId, domainIds: allDomains, relatedDomains: allDomains.filter(d => d !== domainId),
      colorToken: domain?.colorToken ?? 'cyan', itemCount: items.length, items, sourceNames, ...state,
      isRead: !state.unread, isBookmarked: Boolean(state.bookmarked),
      watchHit: matches(prefs.watchKeywords, fields), muted: state.muted || matches(prefs.muteKeywords, fields),
      heatScore: computeHeatScore({ itemCount: sourceNames.length, publishedAt: row.published_at, now,
        hasHotMetric: articles.some(i => i.has_hot_metric) }) }];
  });
}

function keywords(value, label) {
  if (!Array.isArray(value) || value.length > 50 || value.some(v => typeof v !== 'string' || !v.trim() || v.length > 100)) fail(`Invalid ${label}`);
  return [...new Set(value.map(v => v.trim()))];
}

export function createCosmicWebService({ fetcher = safeFetch, dnsLookup, now = Date.now, notify = true,
  autoRefresh = () => process.env.NODE_ENV !== 'test' && process.env.COSMIC_WEB_DISABLE_SCHEDULER !== '1',
  isUserActive = id => (CONFIG.skipAuth && id === 'dev-user') || userDb.isActive(id),
  requestAi = requestCosmicWebAi } = {}) {
  const inflight = new Map(), cooling = new Map(), articleInflight = new Map(), articleUpgradeInflight = new Map(), articleUpgradeCooldown = new Map(), aiInflight = new Map();
  const radarCooling = new Map(), radarActive = new Set(), enrichmentInflight = new Map();
  let controller = new AbortController(), timer, initialTimer, schedulerRun;
  let stopping = false;
  const ensureRunning = (signal = controller.signal) => {
    if (stopping || signal.aborted) throw error(503, 'Cosmic Web is stopping');
  };
  const ensureActive = userId => {
    if (!isUserActive(userId)) throw error(403, 'User is no longer active');
  };
  const sourceIsActive = source => !source.ownerUserId || isUserActive(source.ownerUserId);
  // Keep outbound concurrency bounded even when several users refresh at once.
  const queue = [];
  let running = 0;
  function pump() {
    while (running < 6 && queue.length) {
      const next = queue.shift();
      running++;
      Promise.resolve().then(next.run).then(next.resolve, next.reject).finally(() => { running--; pump(); });
    }
  }
  function limit(run) {
    return new Promise((resolve, reject) => { queue.push({ run, resolve, reject }); pump(); });
  }

  function seed() {
    db.cosmicWebTransaction(() => { for (const source of BUILTIN_SOURCES) db.upsertSource(source); });
  }
  function sourcesFor(userId, prefs, domain) {
    const enabled = enabledIds(prefs);
    return [...db.listSources(), ...db.listSources(userId)].filter(s => enabled.has(s.domain_id) && (!domain || s.domain_id === domain) && !prefs.disabledSources.includes(publicSourceId(s)));
  }
  function sourcesVisibleToClient(userId, source) {
    const prefs = preferred(userId);
    return enabledIds(prefs).has(source.domainId) && !prefs.disabledSources.includes(source.id);
  }
  function update(source, signal) {
    if (!notify || signal.aborted) return;
    for (const client of webClients.values()) {
      if (!client.authenticated || !client.userId) continue;
      if (source.ownerUserId !== null ? client.userId !== source.ownerUserId : !sourcesVisibleToClient(client.userId, source)) continue;
      void sendToWebClient(client, { type: 'cosmic_web_updated', domainId: source.domainId, updatedAt: now() }).catch(() => {});
    }
  }
  function refreshSource(row, force) {
    if (row.kind === 'radar') return Promise.resolve({ skipped: true });
    const s = sourceFromRow(row);
    if (inflight.has(s.id)) return inflight.get(s.id);
    if (!force && s.lastAttemptAt != null && now() - s.lastAttemptAt < refreshTtl) return Promise.resolve({ skipped: true });
    const { signal } = controller;
    const task = limit(async () => {
      const canWrite = () => !signal.aborted && sourceIsActive(s) && db.getSource(s.id, s.ownerUserId);
      if (!canWrite()) return { skipped: true };
      let items;
      try {
        items = await fetchSource(s, {
          fetcher, dnsLookup, signal, now: now(),
          // Redact URLs in owner-private RSS excerpts BEFORE clipping to 1,000 chars with a bounded CPU budget (fail-closed).
          sanitizeExcerpt: s.ownerUserId != null ? (raw => stripPrivateUrls(raw, { maxOutputChars: 1000 })) : undefined,
        });
      }
      catch {
        if (!canWrite()) return { skipped: true };
        db.recordSourceRefresh(s.id, s.ownerUserId, now(), 'source_unavailable');
        return { failed: true };
      }
      if (!canWrite()) return { skipped: true };
      const ingested = s.ownerUserId != null
        ? items.map(it => ({ ...it, excerptVersion: db.PRIVATE_EXCERPT_VERSION }))
        : items;
      const added = ingestCosmicWebItems(s, ingested, now());
      db.recordSourceRefresh(s.id, s.ownerUserId, now());
      if (added) update(s, signal);
      return { added };
    }).finally(() => { if (inflight.get(s.id) === task) inflight.delete(s.id); });
    inflight.set(s.id, task);
    return task;
  }
  function refreshRows(rows, force = false) { return Promise.all(rows.map(row => refreshSource(row, force))); }
  function swr(userId, prefs) {
    if (stopping || !autoRefresh() || !isUserActive(userId)) return;
    try { seed(); void refreshRows(sourcesFor(userId, prefs)).catch(err => { if (err.status !== 503) console.error('[CosmicWeb] Refresh failed:', err.message); }); }
    catch (err) { console.error('[CosmicWeb] Refresh failed:', err.message); }
  }
  function visibleCluster(userId, id) {
    const value = listClusters(userId, preferred(userId), now(), id)[0];
    if (!value) throw error(404, 'Cluster not found');
    return value;
  }
  const noEnrichment = () => ({ media: [], communityComments: [] });
  const enrichmentSignature = c => hash(c.items.map(item => item.id));
  function cachedEnrichment(c, signature = enrichmentSignature(c)) {
    const cached = db.getEnrichmentCache(c.id, now());
    return cached?.signature === signature ? cached.value : null;
  }
  function enrichment(c, signal) {
    const signature = enrichmentSignature(c);
    const cached = cachedEnrichment(c, signature);
    if (cached) return Promise.resolve(cached);
    const key = hash(c.id, signature);
    if (enrichmentInflight.has(key)) return enrichmentInflight.get(key);
    // Prevent a burst of cluster requests from monopolizing the outbound queue.
    if (enrichmentInflight.size >= 6) return Promise.resolve(noEnrichment());
    const task = extractCommunityEnrichment(c.items, { fetcher: (url, options) => limit(() => fetcher(url, options)), dnsLookup, signal })
      .then(value => {
        if (!signal.aborted) {
          db.setEnrichmentCache(c.id, { signature, value }, now() + 120 * minute);
        }
        return value;
      }).catch(() => noEnrichment()).finally(() => {
        if (enrichmentInflight.get(key) === task) enrichmentInflight.delete(key);
      });
    enrichmentInflight.set(key, task);
    return task;
  }
  function storyMediaUrlSet(c, enrichmentData = null, extraMediaUrls = null) {
    const urls = new Set();
    const add = m => {
      const canonical = canonicalMediaUrl(typeof m === 'string' ? m : m?.url);
      if (canonical) urls.add(canonical);
    };
    // Prioritize active brief media first, then enriched media, then cluster items so the 24-entry
    // outbound Agent hint always retains the active brief's images even on media-heavy clusters.
    for (const m of extraMediaUrls ?? []) add(m);
    for (const m of enrichmentData?.media ?? []) add(m);
    for (const item of c?.items ?? []) {
      for (const m of item?.media ?? []) add(m);
    }
    return urls;
  }
  function filterExcludedMedia(list, excludeUrls = null) {
    if (!Array.isArray(list) || !list.length) return [];
    const seen = new Set();
    const out = [];
    for (const m of list) {
      const rawUrl = typeof m === 'string' ? m : m?.url;
      const canonical = canonicalMediaUrl(rawUrl);
      if (!canonical || seen.has(canonical)) continue;
      if (excludeUrls?.has(canonical)) continue;
      seen.add(canonical);
      out.push(m);
    }
    return out;
  }
  function signMediaList(list, userId) {
    if (!Array.isArray(list) || !list.length) return [];
    const ts = now();
    return list
      .map(m => {
        const rawUrl = typeof m === 'string' ? m : m?.url;
        const proxyUrl = toProxyMediaUrl(rawUrl, userId, ts);
        if (!proxyUrl) return null;
        return typeof m === 'string'
          ? { url: rawUrl, kind: /\.gif$/i.test(rawUrl) ? 'gif' : 'image', proxyUrl }
          : { ...m, proxyUrl };
      })
      .filter(Boolean);
  }
  function combineSignals(reqSignal) {
    if (!reqSignal) return controller.signal;
    return AbortSignal.any([controller.signal, reqSignal]);
  }
  function storedClusterMedia(c, userId) {
    // Never proxy untrusted media URLs from user-configured private RSS feeds.
    if (c.isPrivateSource) return [];
    const raw = [];
    const seen = new Set();
    for (const item of c.items ?? []) {
      for (const m of item.media ?? []) {
        const u = typeof m === 'string' ? m : m?.url;
        if (!u || seen.has(u)) continue;
        seen.add(u);
        raw.push({
          url: u,
          kind: m?.kind === 'gif' || /\.gif$/i.test(u) ? 'gif' : 'image',
          ...(m?.caption ? { caption: m.caption } : {}),
          sourceName: m?.sourceName || item.sourceName,
        });
      }
    }
    return signMediaList(raw.slice(0, 8), userId);
  }
  async function cluster(userId, id) {
    const { signal } = controller;
    ensureRunning(signal);
    ensureActive(userId);
    const c = visibleCluster(userId, id);
    const cached = cachedEnrichment(c);
    // Warm community enrichment asynchronously so opening a story never blocks on remote HTTP.
    if (!cached && !c.isPrivateSource) void enrichment(c, signal).catch(() => {});
    const media = cached?.media?.length ? signMediaList(cached.media, userId) : storedClusterMedia(c, userId);
    const { excerptVersion: _clusterEv, items: clusterItems, ...displayCluster } = c;
    return { ...displayCluster, items: clusterItems.map(({ excerptVersion: _itemEv, ...it }) => it), media, communityComments: cached?.communityComments ?? [] };
  }
  async function clusterCommunity(userId, id, reqSignal) {
    const signal = combineSignals(reqSignal);
    ensureRunning(signal);
    ensureActive(userId);
    const c = visibleCluster(userId, id);
    if (c.isPrivateSource) return { media: storedClusterMedia(c, userId), communityComments: [] };
    const value = await enrichment(c, signal);
    ensureRunning(signal);
    ensureActive(userId);
    const current = visibleCluster(userId, id);
    const valid = enrichmentSignature(c) === enrichmentSignature(current) ? value : noEnrichment();
    const media = valid.media?.length ? signMediaList(valid.media, userId) : storedClusterMedia(current, userId);
    return { media, communityComments: valid.communityComments ?? [] };
  }
  async function quick(task, fallback) {
    const timer = new AbortController();
    try { return await Promise.race([task.catch(() => fallback), delay(350, fallback, { signal: timer.signal })]); }
    finally { timer.abort(); }
  }

  async function briefingEnrichment(c, signal, skipArticleFetch = false) {
    const cached = cachedEnrichment(c);
    if (cached) return cached;
    const fallback = noEnrichment();
    if (!skipArticleFetch) {
      const complete = await quick(enrichment(c, signal), null);
      if (complete) return complete;
    }
    if (!c.items.some(item => item.media.length)) return fallback;
    const verificationSignal = AbortSignal.any([signal, AbortSignal.timeout(150)]);
    return { ...fallback, media: await verifyStoredCommunityMedia(c.items, { dnsLookup, signal: verificationSignal }) };
  }

  function filtered(userId, query = {}, background = true) {
    query ??= {};
    const parsedSearch = parseSearchQuery(query.q);
    const searchTerms = parsedSearch.terms;
    const fullLower = parsedSearch.fullLower;
    const prefs = preferred(userId);
    if (background) swr(userId, prefs);
    const enabled = enabledIds(prefs);
    const domainMap = searchTerms.length
      ? new Map([...BUILTIN_DOMAINS, ...prefs.customDomains].map(d => [d.id, d]))
      : null;
    const domain = trim(query.domainId ?? query.domain, 80);
    const truthy = v => v === true || v === 'true' || v === '1';
    const bookmarked = truthy(query.bookmarked) || query.filter === 'bookmarked';
    const unread = truthy(query.unread) || query.filter === 'unread';
    const watching = truthy(query.watch) || query.filter === 'watch';
    const scores = searchTerms.length ? new Map() : null;
    const matched = listClusters(userId, prefs, now()).filter(c => {
      const ids = [c.domainId, ...c.relatedDomains];
      if (!(bookmarked || (ids.some(d => enabled.has(d)) && !c.muted))) return false;
      if (domain && !(ids.includes(domain) && enabled.has(domain))) return false;
      if (bookmarked && !c.bookmarked) return false;
      if (unread && !c.unread) return false;
      if (watching && !c.watchHit) return false;
      if (searchTerms.length) {
        const s = scoreClusterSearch(c, searchTerms, fullLower, domainMap);
        if (!s) return false;
        scores.set(c.id, s);
      }
      return true;
    });
    return matched.sort((a, b) => (
      query.sort === 'latest'
        ? 0
        : ((scores ? (scores.get(b.id) - scores.get(a.id)) : 0) || (b.heatScore - a.heatScore))
    ) || b.publishedAt - a.publishedAt || a.id.localeCompare(b.id));
  }
  const summary = ({ items, excerptVersion: _ev, ...rest }) => rest;

  // Selection must be an exact match to a scoped, stored cluster item.
  function selectItem(cluster, { itemId, url }) {
    const item = itemId != null ? cluster.items.find(i => i.id === itemId) :
      url != null ? cluster.items.find(i => i.url === url) : cluster.items[0];
    if (!item) throw error(404, 'Article not found');
    return item;
  }

  const ARTICLE_BROWSER_HEADERS = Object.freeze({
    'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
    accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
  });

  function hasTrustedPrivateArticle(rec) {
    return Boolean(
      rec
      && rec.extractorVersion === ARTICLE_EXTRACTOR_VERSION
      && typeof rec.truncated === 'boolean'
      && typeof rec.aiMarkdown === 'string',
    );
  }

  const ARTICLE_UPGRADE_COOLDOWN_MS = 5 * minute;
  const META_RAW_TAGS = new Set(['script', 'style', 'iframe', 'noembed', 'noframes', 'xmp', 'textarea']);
  const META_RCDATA_TAGS = new Set(['title']);
  const META_SKIP_TAGS = new Set(['template', 'noscript']);
  const GB_CHARSET_ALIASES = new Set(['gbk', 'gb2312', 'gb_2312', 'gb_2312-80', 'gb18030', 'x-gbk', 'csgb2312', 'chinese', 'csiso58gb231280', 'iso-ir-58']);

  function parseCharsetParam(contentType, { allowBareParam = false } = {}) {
    if (typeof contentType !== 'string' || !contentType) return '';
    const parts = contentType.split(';');
    const startIdx = allowBareParam ? 0 : 1;
    for (let i = startIdx; i < parts.length; i++) {
      const part = parts[i].trim();
      const eq = part.indexOf('=');
      if (eq === -1) continue;
      const name = part.slice(0, eq).trim().toLowerCase();
      if (name !== 'charset') continue;
      let val = part.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1).trim();
      } else if (val.startsWith('"') || val.startsWith("'")) {
        const q = val[0];
        const endQ = val.indexOf(q, 1);
        val = (endQ === -1 ? val.slice(1) : val.slice(1, endQ)).trim();
      }
      const label = val.toLowerCase();
      if (label) return label;
    }
    return '';
  }

  function sniffHtmlMetaCharset(headProbe) {
    for (const token of scanMarkup(headProbe, { rawTags: META_RAW_TAGS, rcdataTags: META_RCDATA_TAGS, skipTags: META_SKIP_TAGS })) {
      if (token.type !== 'tag') continue;
      if (token.closing && token.name === 'head') break;
      if (!token.closing && token.name === 'body') break;
      if (token.closing || token.name !== 'meta') continue;
      const attrs = parseAttributesLinear(token.attrsText);
      if (typeof attrs.charset === 'string' && attrs.charset.trim()) {
        return attrs.charset.trim().toLowerCase();
      }
      if (typeof attrs['http-equiv'] === 'string'
        && attrs['http-equiv'].trim().toLowerCase() === 'content-type'
        && typeof attrs.content === 'string') {
        const fromContent = parseCharsetParam(attrs.content, { allowBareParam: true });
        if (fromContent) return fromContent;
      }
    }
    return '';
  }

  /**
   * Decode fetched article HTML with documented WHATWG/HTTP precedence:
   * 1. Leading BOM (UTF-8 / UTF-16LE / UTF-16BE) takes highest precedence.
   * 2. HTTP `Content-Type` `charset` parameter overrides HTML `<meta>`.
   * 3. Bounded (2,048-byte) HTML5 `<meta charset>` / `<meta http-equiv="content-type">` scan
   *    ignoring comments, scripts/templates, and non-declaration attributes (e.g. `data-charset`).
   */
  async function decodeArticleHtml(res) {
    const buf = res?.bodyBuffer;
    if (Buffer.isBuffer(buf) && buf.length) {
      if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
        return new TextDecoder('utf-8', { fatal: false }).decode(buf);
      }
      if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
        return new TextDecoder('utf-16le', { fatal: false }).decode(buf);
      }
      if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
        return new TextDecoder('utf-16be', { fatal: false }).decode(buf);
      }
      const headerCharset = parseCharsetParam(String(res.headers?.['content-type'] ?? ''));
      const charset = headerCharset || sniffHtmlMetaCharset(buf.subarray(0, 2048).toString('latin1'));
      if (GB_CHARSET_ALIASES.has(charset)) {
        try {
          return new TextDecoder('gb18030', { fatal: false }).decode(buf);
        } catch { /* fall back to default utf8 text() */ }
      }
    }
    return await res.text();
  }

  function stripKnownImageLinks(markdown, imageUrlSet) {
    if (typeof markdown !== 'string' || !markdown || !imageUrlSet || imageUrlSet.size === 0 || !markdown.includes('](')) {
      return markdown;
    }
    let out = '';
    let i = 0;
    const len = markdown.length;
    while (i < len) {
      if (markdown[i] === '[') {
        const closeBracket = markdown.indexOf(']', i + 1);
        const nextOpen = markdown.indexOf('[', i + 1);
        if (closeBracket !== -1
          && (nextOpen === -1 || nextOpen > closeBracket)
          && closeBracket - i <= 512
          && markdown[closeBracket + 1] === '(') {
          let j = closeBracket + 2;
          const limit = Math.min(len, closeBracket + 2 + 2048);
          let destStart = j;
          let destEnd = -1;
          let closeParen = -1;
          if (markdown[j] === '<') {
            destStart = j + 1;
            const gt = markdown.indexOf('>', destStart);
            if (gt !== -1 && gt < limit && markdown[gt + 1] === ')') {
              destEnd = gt;
              closeParen = gt + 1;
            }
          } else {
            let depth = 1;
            let k = j;
            while (k < limit && depth > 0) {
              if (markdown[k] === '(') depth++;
              else if (markdown[k] === ')') depth--;
              if (depth === 0) break;
              k++;
            }
            if (depth === 0) {
              destEnd = k;
              closeParen = k;
            }
          }
          if (destEnd !== -1 && closeParen !== -1) {
            const destRaw = markdown.slice(destStart, destEnd).trim();
            const canon = canonicalMediaUrl(destRaw) || destRaw;
            if (imageUrlSet.has(canon) || imageUrlSet.has(destRaw)) {
              out += markdown.slice(i + 1, closeBracket);
              i = closeParen + 1;
              continue;
            }
          }
        }
      }
      out += markdown[i];
      i++;
    }
    return out;
  }

  function projectArticleForUser(clusterObj, item, result, userId) {
    const { aiMarkdown: _omitAiMarkdown, leadMedia: rawLeadMedia, ...rest } = result || {};
    const rawBlocks = Array.isArray(result?.blocks) ? result.blocks : null;
    const rawMarkdown = typeof result?.markdown === 'string' ? result.markdown : '';
    const outBlocks = [];
    const signedInlineMedia = [];
    const allowMedia = !clusterObj?.isPrivateSource;

    const privateImageUrlSet = !allowMedia ? new Set() : null;
    if (privateImageUrlSet) {
      const addPrivateImg = raw => {
        const u = typeof raw === 'string' ? raw : raw?.url;
        if (!u) return;
        privateImageUrlSet.add(u);
        const canon = canonicalMediaUrl(u);
        if (canon) privateImageUrlSet.add(canon);
      };
      for (const b of rawBlocks || []) if (b?.type === 'image') addPrivateImg(b.url);
      for (const m of Array.isArray(result?.media) ? result.media : []) addPrivateImg(m);
      for (const m of Array.isArray(rawLeadMedia) ? rawLeadMedia : []) addPrivateImg(m);
    }

    const pushMarkdownBlock = md => {
      const cleaned = privateImageUrlSet ? stripKnownImageLinks(md, privateImageUrlSet) : md;
      const trimmed = typeof cleaned === 'string' ? cleaned.trim() : '';
      if (!trimmed) return;
      const prev = outBlocks.at(-1);
      if (prev && prev.type === 'markdown') {
        prev.markdown = `${prev.markdown}\n\n${trimmed}`;
      } else {
        outBlocks.push({ type: 'markdown', markdown: trimmed });
      }
    };
    const ts = now();
    if (rawBlocks && rawBlocks.length) {
      for (const b of rawBlocks) {
        if (!b || typeof b !== 'object') continue;
        if (b.type === 'markdown') {
          pushMarkdownBlock(b.markdown);
        } else if (b.type === 'image' && allowMedia) {
          const proxyUrl = toProxyMediaUrl(b.url, userId, ts);
          if (!proxyUrl) continue;
          const imgObj = {
            type: 'image',
            url: b.url,
            proxyUrl,
            kind: b.kind === 'gif' ? 'gif' : 'image',
            ...(b.caption ? { caption: b.caption } : {}),
            ...(item?.sourceName ? { sourceName: item.sourceName } : {}),
          };
          outBlocks.push(imgObj);
          signedInlineMedia.push({
            url: imgObj.url,
            proxyUrl: imgObj.proxyUrl,
            kind: imgObj.kind,
            ...(imgObj.caption ? { caption: imgObj.caption } : {}),
            ...(imgObj.sourceName ? { sourceName: imgObj.sourceName } : {}),
          });
        } else if (b.type === 'image' && !allowMedia && typeof b.caption === 'string' && b.caption.trim()) {
          // Legacy private cached row whose caption lived on an image block: preserve caption as prose without leaking image URLs.
          pushMarkdownBlock(b.caption);
        }
      }
    } else if (rawMarkdown) {
      pushMarkdownBlock(rawMarkdown);
    }

    let fallbackMedia = [];
    let media = [];
    if (allowMedia) {
      const fallbackCandidates = [];
      const seen = new Set();
      const addFallback = entry => {
        const u = typeof entry === 'string' ? entry : entry?.url;
        const canon = canonicalMediaUrl(u);
        if (!canon || seen.has(canon)) return;
        seen.add(canon);
        fallbackCandidates.push({
          url: canon,
          kind: entry?.kind === 'gif' || /\.gif$/i.test(canon) ? 'gif' : 'image',
          ...(entry?.caption ? { caption: entry.caption } : (entry?.alt ? { caption: entry.alt } : {})),
          ...(item?.sourceName ? { sourceName: entry?.sourceName || item.sourceName } : {}),
        });
      };
      // Never leak fetched-page OG/Twitter lead media when the page itself was classified `blocked`;
      // trusted RSS feed cover media on `item.media` remains eligible.
      if (result?.quality !== 'blocked') {
        for (const m of Array.isArray(rawLeadMedia) ? rawLeadMedia : []) addFallback(m);
      }
      for (const m of Array.isArray(item?.media) ? item.media : []) addFallback(m);
      fallbackMedia = signMediaList(fallbackCandidates.slice(0, 8), userId);
      media = signedInlineMedia.length ? signedInlineMedia : fallbackMedia;
    }

    const projectedMarkdown = !allowMedia
      ? outBlocks.filter(b => b.type === 'markdown').map(b => b.markdown).join('\n\n')
      : rawMarkdown;

    return {
      ...rest,
      markdown: projectedMarkdown,
      blocks: outBlocks,
      media,
      fallbackMedia,
      sourceUrl: item.url,
      contentMd: projectedMarkdown,
    };
  }

  function recordArticleUpgradeCooldown(itemId, until) {
    const t = now();
    if (articleUpgradeCooldown.size >= 500) {
      for (const [k, exp] of articleUpgradeCooldown) {
        if (exp <= t) articleUpgradeCooldown.delete(k);
      }
      if (articleUpgradeCooldown.size >= 500) {
        const oldest = articleUpgradeCooldown.keys().next().value;
        if (oldest !== undefined) articleUpgradeCooldown.delete(oldest);
      }
    }
    articleUpgradeCooldown.set(itemId, until);
  }

  function fetchFreshArticle(item, clusterId, isPrivateSource) {
    const { signal } = controller;
    let task = articleInflight.get(item.id);
    if (!task) {
      task = limit(async () => {
        ensureRunning(signal);
        let value = extractCleanArticle(null, item.url, item.title, { isPrivateSource });
        if (value.quality !== 'search_only') {
          try {
            const res = await fetcher(item.url, { dnsLookup, signal, headers: ARTICLE_BROWSER_HEADERS });
            if (res.status >= 200 && res.status < 300) {
              const html = await decodeArticleHtml(res);
              value = extractCleanArticle(html, res.url ?? item.url, item.title, { isPrivateSource });
            }
          } catch { /* Use the blocked fallback and a short negative cache. */ }
        }
        ensureRunning(signal);
        return { ...value, itemId: item.id, clusterId, summaryExcerpt: item.summaryExcerpt };
      }).finally(() => { if (articleInflight.get(item.id) === task) articleInflight.delete(item.id); });
      articleInflight.set(item.id, task);
    }
    return task;
  }

  // Do not serve old false positives during stale-while-revalidate or send them to AI.
  function cachedArticleFor(userId, itemId) {
    const cached = db.getArticleCache(userId, itemId, now());
    return isSecurityInterstitial(cached?.markdown) ? null : cached;
  }

  async function articleRecord(userId, id, options = {}) {
    const { signal } = controller;
    ensureRunning(signal);
    ensureActive(userId);
    const selection = typeof options === 'string' ? { itemId: options } : options;
    const c = visibleCluster(userId, id);
    const item = selectItem(c, selection);
    const { force, preserveCacheOnBlocked } = selection;
    const isForced = force === true || force === '1';
    const cached = cachedArticleFor(userId, item.id);
    // At the clipping boundary the reader already shows the excerpt while we fetch the rest.
    // Never put a potentially clipped listing in the detail cache.
    if (!isForced && !c.isPrivateSource && item.sourceId === '36kr-quick' && item.summaryExcerpt
        && item.summaryExcerpt.length < SOURCE_EXCERPT_LIMIT
        && !isSecurityInterstitial(item.summaryExcerpt) && cached?.quality !== 'full'
        && !(cached?.quality === 'partial' && cached.markdown?.length >= item.summaryExcerpt.length)) {
      const result = flashArticle(item, id);
      db.setArticleCache(userId, item.id, result, now() + 24 * 60 * minute);
      return { cluster: c, item, result };
    }
    const hasUsableCached = Boolean(cached && cached.quality !== 'blocked');
    const needsPublicBlocksUpgrade = Boolean(
      cached
      && !c.isPrivateSource
      && cached.quality !== 'search_only'
      && (!Array.isArray(cached.blocks) || cached.extractorVersion !== ARTICLE_EXTRACTOR_VERSION),
    );
    if (cached && !isForced) {
      if (!needsPublicBlocksUpgrade) {
        return { cluster: c, item, result: cached };
      }
      if (hasUsableCached) {
        // Serve usable cached text immediately while coalescing at most one background upgrade with a bounded retry cooldown.
        const retryAfter = articleUpgradeCooldown.get(item.id) ?? 0;
        if (retryAfter <= now() && !articleUpgradeInflight.has(item.id)) {
          const upgradeTask = fetchFreshArticle(item, id, false).then(result => {
            ensureRunning(signal);
            if (result.quality === 'blocked') {
              recordArticleUpgradeCooldown(item.id, now() + ARTICLE_UPGRADE_COOLDOWN_MS);
              return;
            }
            articleUpgradeCooldown.delete(item.id);
            db.setArticleCache(userId, item.id, result, now() + 24 * 60 * minute);
          }).catch(() => {
            if (!stopping && !controller.signal.aborted) {
              recordArticleUpgradeCooldown(item.id, now() + ARTICLE_UPGRADE_COOLDOWN_MS);
            }
          }).finally(() => {
            if (articleUpgradeInflight.get(item.id) === upgradeTask) articleUpgradeInflight.delete(item.id);
          });
          articleUpgradeInflight.set(item.id, upgradeTask);
        }
        return { cluster: c, item, result: cached };
      }
    }
    // Preserve any usable cached row if a forced or provenance refresh hits a transient origin failure.
    const shouldPreserveOnBlocked = Boolean(preserveCacheOnBlocked || hasUsableCached);
    const result = await fetchFreshArticle(item, id, Boolean(c.isPrivateSource));
    ensureRunning(signal);
    ensureActive(userId);
    if (shouldPreserveOnBlocked && result.quality === 'blocked' && cached && cached.quality !== 'blocked') {
      if (!c.isPrivateSource) recordArticleUpgradeCooldown(item.id, now() + ARTICLE_UPGRADE_COOLDOWN_MS);
      return { cluster: c, item, result: cached };
    }
    articleUpgradeCooldown.delete(item.id);
    db.setArticleCache(userId, item.id, result, now() + (result.quality === 'blocked' ? minute : 24 * 60 * minute));
    return { cluster: c, item, result };
  }
  async function article(userId, id, options = {}) {
    const { cluster: c, item, result } = await articleRecord(userId, id, options);
    return projectArticleForUser(c, item, result, userId);
  }

  function briefingOptions(userId, userRole, body, prefs = preferred(userId), mode = 'brief') {
    if (!object(body)) fail('Invalid briefing options');
    const perspective = body.perspective ?? prefs.defaultPerspective;
    if (!['balanced', 'engineering', 'product', 'investing'].includes(perspective)) fail('Invalid briefing perspective');
    const language = body.language === 'en' ? 'en' : 'zh-CN';
    const available = listCapableAgentsForUser(userId, userRole, mode);
    const explicitAgentId = body.agentId === '' ? null : body.agentId ?? null;
    const agent = explicitAgentId === null ? available.find(a => a.id === prefs.preferredAgentId) ?? available[0] :
      available.find(a => a.id === explicitAgentId);
    if (explicitAgentId !== null && !agent) {
      const legacy = mode !== 'brief' ? listCapableAgentsForUser(userId, userRole, 'brief').find(a => a.id === explicitAgentId) : null;
      if (legacy) throw error(409, 'Selected Agent requires an update to support this Cosmic Web feature');
      throw error(403, 'Agent is not available to this user');
    }
    if (!agent && (mode === 'follow_up' || mode === 'topic_radar')) {
      const legacyAny = listCapableAgentsForUser(userId, userRole, 'brief');
      if (legacyAny.length) throw error(409, 'Online Agents require an update to support this Cosmic Web feature');
    }
    return { perspective, language, explicitAgentId, agent };
  }

  async function ai(userId, userRole, mode, body, payload, signal, options, { resolveExcludeMediaUrls = null } = {}) {
    ensureRunning(signal);
    ensureActive(userId);
    const { perspective, language, explicitAgentId, agent } = options;
    const readExcludeSet = () => (typeof resolveExcludeMediaUrls === 'function' ? resolveExcludeMediaUrls() : null);
    const projectFollowUpMedia = record => {
      if (mode !== 'follow_up' || !record || !Array.isArray(record.media)) return record;
      const rawMedia = payload.isPrivateSource ? [] : filterExcludedMedia(record.media, readExcludeSet());
      return { ...record, media: signMediaList(rawMedia, userId) };
    };
    // Version the rendering and private-provenance contracts: old cached private responses may contain pre-upgrade excerpts or unredacted TLDRs,
    // and follow-up cache keys are bumped so previously cached cover-photo echoes or v8 figure-split redactions do not survive.
    const cacheVersion = mode === 'follow_up'
      ? (payload.isPrivateSource ? 13 : 6)
      : (payload.isPrivateSource ? 12 : 5);
    const key = hash(cacheVersion, mode, perspective, language, explicitAgentId, payload);
    const cached = db.getAiCache(userId, key, now());
    if (cached && body.force !== true) {
      if (mode === 'follow_up') {
        return { ...projectFollowUpMedia(cached), cached: true };
      }
      const media = Array.isArray(cached.media) ? signMediaList(cached.media, userId) : cached.media;
      return { ...cached, ...(media ? { media } : {}), cached: true };
    }
    if (!agent) throw error(503, 'No capable Agent is online');
    const agentId = agent.id;
    const scope = hash(userId, key, agentId);
    let shared = aiInflight.get(scope);
    if (!shared) {
      const taskController = new AbortController();
      const onShutdown = () => taskController.abort();
      controller.signal.addEventListener('abort', onShutdown, { once: true });
      const waiters = new Set();
      const initialExclude = mode === 'follow_up' && !payload.isPrivateSource ? readExcludeSet() : null;
      const outboundPayload = initialExclude?.size
        ? { ...payload, excludeMediaUrls: [...initialExclude].slice(0, 24) }
        : payload;
      const promise = Promise.resolve(requestAi({ userId, userRole, agentId, mode, perspective, language, payload: outboundPayload, signal: taskController.signal })).then(result => {
        ensureRunning(taskController.signal);
        ensureActive(userId);
        if (!validateCosmicWebAiResult(result, mode)) throw error(502, 'Agent returned an invalid briefing');
        const enriched = { ...result, agentId, agentName: agent.name, perspective, generatedAt: now() };
        if (mode === 'brief' || mode === 'synthesize' || mode === 'follow_up') {
          const rawMedia = payload.isPrivateSource
            ? []
            : (mode === 'follow_up'
              ? filterExcludedMedia(result.media ?? [], readExcludeSet())
              : (result.media?.length ? result.media : payload.media ?? []));
          enriched.media = signMediaList(rawMedia, userId);
          if (mode !== 'follow_up') enriched.communityHighlights = result.communityHighlights?.length ? result.communityHighlights : payload.communityComments ?? [];
        }
        db.setAiCache(userId, key, enriched, now() + 6 * 60 * minute);
        return { ...enriched, cached: false };
      }).finally(() => {
        controller.signal.removeEventListener('abort', onShutdown);
        if (aiInflight.get(scope) === shared) aiInflight.delete(scope);
      });
      shared = { promise, taskController, waiters };
      aiInflight.set(scope, shared);
    }
    // Refcount active callers so a shared task cancels only when the final caller leaves.
    return new Promise((resolve, reject) => {
      const token = {};
      const onCallerAbort = () => {
        shared.waiters.delete(token);
        const isShutdown = stopping || controller.signal.aborted;
        const abortErr = isShutdown ? error(503, 'Cosmic Web is stopping') : error(499, 'Cosmic Web request cancelled');
        if (shared.waiters.size === 0) shared.taskController.abort(abortErr);
        reject(abortErr);
      };
      if (signal.aborted) {
        onCallerAbort();
        return;
      }
      shared.waiters.add(token);
      signal.addEventListener('abort', onCallerAbort, { once: true });
      shared.promise.then(
        val => {
          signal.removeEventListener('abort', onCallerAbort);
          shared.waiters.delete(token);
          if (signal.aborted) return;
          try {
            resolve(mode === 'follow_up' ? projectFollowUpMedia(val) : val);
          } catch (projErr) {
            reject(projErr);
          }
        },
        err => {
          signal.removeEventListener('abort', onCallerAbort);
          shared.waiters.delete(token);
          if (!signal.aborted) reject(err);
        },
      );
    });
  }
  // Only trust private RSS excerpts produced by the versioned single-pass pre-clip sanitizer; unversioned legacy
  // private excerpts stay visible in display endpoints but are omitted from AI payloads until refreshed/upgraded.
  const trustedPrivateExcerpt = entry => entry?.excerptVersion === db.PRIVATE_EXCERPT_VERSION
    ? stripPrivateUrls(entry.summaryExcerpt, { maxOutputChars: 1000 })
    : '';
  function prioritizeSelectedSources(items, selected, isPrivateSource, max = 12) {
    const ordered = selected ? [selected, ...items.filter(it => it.id !== selected.id)] : items;
    const bounded = ordered.slice(0, max);
    if (!isPrivateSource) return bounded.map(({ excerptVersion: _ev, ...it }) => it);
    return bounded.map(({ excerptVersion, ...it }) => ({
      ...it,
      media: [],
      summaryExcerpt: trustedPrivateExcerpt({ excerptVersion, summaryExcerpt: it.summaryExcerpt }),
    }));
  }
  const storyContext = c => ({ headline: c.headline,
    summaryExcerpt: c.isPrivateSource ? trustedPrivateExcerpt(c) : c.summaryExcerpt,
    publishedAt: c.publishedAt, sourceNames: c.sourceNames.slice(0, 4),
    ...(c.isPrivateSource ? { isPrivateSource: true } : {}) });

  async function savePreferences(userId, patch) {
    const { signal } = controller;
    ensureRunning(signal);
    ensureActive(userId);
    if (!object(patch)) fail('Expected preference object');
    const previous = preferred(userId);
    const prefs = { ...previous };
    const domainPatch = patch.enabledDomains ?? patch.enabledDomainIds;
    if (domainPatch !== undefined) {
      if (!Array.isArray(domainPatch) || domainPatch.length > BUILTIN_DOMAINS.length || domainPatch.some(id => !domainIds.has(id))) fail('Invalid enabled domains');
      prefs.enabledDomainIds = [...new Set(domainPatch)];
    }
    const simple = {
      onboarded: value => typeof value === 'boolean',
      disabledSources: value => Array.isArray(value) && value.length <= BUILTIN_SOURCES.length + 20 && value.every(id => typeof id === 'string' && /^[\w-]{1,80}$/.test(id)),
      preferredAgentId: value => typeof value === 'string' && value.length <= 128,
      defaultPerspective: value => ['balanced', 'engineering', 'product', 'investing'].includes(value),
      autoRefreshMinutes: value => Number.isInteger(value) && value >= 0 && value <= 120,
    };
    for (const [key, valid] of Object.entries(simple)) {
      if (!Object.hasOwn(patch, key)) continue;
      if (!valid(patch[key])) fail(`Invalid ${key}`);
      prefs[key] = patch[key];
    }
    for (const key of ['watchKeywords', 'muteKeywords']) if (Object.hasOwn(patch, key)) prefs[key] = keywords(patch[key], key);
    if (Object.hasOwn(patch, 'customDomains')) {
      if (!Array.isArray(patch.customDomains) || patch.customDomains.length > 12) fail('At most 12 custom domains are allowed');
      const ids = new Set();
      let count = 0;
      const toValidate = new Set();
      prefs.customDomains = patch.customDomains.map(d => {
        if (!object(d)) fail('Invalid custom domain');
        const id = d.id ?? `custom-${randomUUID()}`;
        const name = trim(d.name ?? d.nameZh ?? d.nameEn, 80);
        if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(id) || domainIds.has(id) || ids.has(id) || !name) fail('Invalid or duplicate custom domain');
        if (d.enabled != null && typeof d.enabled !== 'boolean') fail('Invalid custom domain enabled state');
        if (Object.hasOwn(d, 'aiRadar') && typeof d.aiRadar !== 'boolean') fail('Invalid custom domain aiRadar state');
        ids.add(id);
        const urls = d.rssUrls ?? [];
        if (!Array.isArray(urls) || (count += urls.length) > 20) fail('At most 20 custom RSS URLs are allowed');
        const rssUrls = urls.map(value => {
          if (typeof value !== 'string' || !value.trim() || value.length > 4096) fail('Invalid custom RSS URL');
          let url;
          try { url = new URL(value); } catch { fail('Invalid custom RSS URL'); }
          url.hash = '';
          toValidate.add(url.href);
          return url.href;
        });
        return { id, name, nameZh: trim(d.nameZh, 80) || name, nameEn: trim(d.nameEn, 80) || name,
          colorToken: colors.has(d.colorToken) ? d.colorToken : 'cyan', icon: trim(d.icon, 8) || '✧', enabled: d.enabled !== false, aiRadar: d.aiRadar === true,
          keywords: keywords(d.keywords ?? d.matchKeywords ?? [], 'custom domain keywords'), rssUrls: [...new Set(rssUrls)] };
      });
      await Promise.all([...toValidate].map(async url => {
        try { await validateExternalUrl(url, { dnsLookup, signal }); }
        catch { throw signal.aborted ? error(503, 'Cosmic Web is stopping') : error(400, 'Custom RSS URL must resolve only to public HTTP(S) addresses'); }
      }));
    }
    ensureRunning(signal);
    ensureActive(userId);
    db.cosmicWebTransaction(() => {
      // Merge disjoint patches made while DNS validation was pending.
      const current = preferred(userId);
      if (domainPatch === undefined) prefs.enabledDomainIds = current.enabledDomainIds;
      for (const k of ['watchKeywords', 'muteKeywords', 'customDomains', ...Object.keys(simple)]) if (!Object.hasOwn(patch, k)) prefs[k] = current[k];
      db.saveUserPrefs(userId, prefs, now());
      if (Object.hasOwn(patch, 'customDomains')) {
        db.deactivateSources(userId);
        for (const d of prefs.customDomains.filter(d => d.enabled)) db.activateRadarSource(radarSource(userId, d));
        for (const d of prefs.customDomains.filter(d => d.enabled)) for (const url of d.rssUrls) {
          db.upsertSource({ id: `rss-${hash(userId, d.id, url)}`, ownerUserId: userId, url, domainId: d.id, name: d.name, kind: 'rss' });
        }
      }
    });
    swr(userId, prefs);
    const clusters = filtered(userId, {}, false);
    return { ...publicPrefs(prefs), ...metadata(userId, prefs, clusters), graph: graphProjection(prefs, clusters, userId) };
  }

  // cw_sources.id is globally unique, so keep storage keys owner-scoped while exposing radar-<domain> over the API.
  function radarSource(userId, domain) {
    return { id: `radar-${hash(userId, domain.id)}`, ownerUserId: userId, domainId: domain.id, name: domain.name,
      url: '', kind: 'radar' };
  }
  const briefKey = (id, itemId, agentId, isPrivateSource = false) =>
    isPrivateSource
      ? hash(5, 'brief-context', PRIVATE_BRIEF_CONTEXT_VERSION, id, itemId, agentId)
      : hash(4, 'brief-context', id, itemId, agentId);
  const briefMediaKey = (id, itemId) => hash(6, 'brief-media', id, itemId ?? '');
  function rememberBriefMedia(userId, id, itemId, mediaList) {
    if (!Array.isArray(mediaList) || !mediaList.length) return;
    const key = briefMediaKey(id, itemId);
    const existing = db.getAiCache(userId, key, now());
    // Insert the newest brief's media URLs first (MRU order) so a full 24-entry history never drops active brief media.
    const merged = new Set();
    for (const m of mediaList) {
      const canonical = canonicalMediaUrl(typeof m === 'string' ? m : m?.url);
      if (canonical) merged.add(canonical);
    }
    if (Array.isArray(existing)) {
      for (const u of existing) {
        if (typeof u === 'string' && u) merged.add(u);
      }
    }
    if (merged.size) {
      db.setAiCache(userId, key, [...merged].slice(0, 24), now() + 6 * 60 * minute);
    }
  }

  function stats(userId, prefs, rows) {
    const states = db.listUserClusterStates(userId);
    const sources = sourcesFor(userId, prefs);
    return { totalClusters: rows.length, unreadCount: rows.filter(c => c.unread).length,
      bookmarkedCount: [...states.values()].filter(s => s.bookmarked).length, watchHitCount: rows.filter(c => c.watchHit).length,
      sourcesHealthy: sources.filter(s => s.last_success_at && !s.last_error).length, sourcesTotal: sources.length,
      lastSyncedAt: sources.reduce((max, s) => Math.max(max, s.last_success_at ?? 0), 0) || null };
  }

  async function refresh(userId, body = {}) {
    const { signal } = controller;
    ensureRunning(signal);
    ensureActive(userId);
    const time = now();
    for (const [id, expires] of cooling) if (expires <= time) cooling.delete(id);
    if (cooling.has(userId)) throw error(429, 'Refresh is limited to once every 20 seconds');
    cooling.set(userId, time + 20_000);
    seed();
    const prefs = preferred(userId);
    const results = await refreshRows(sourcesFor(userId, prefs, trim(body?.domainId, 80)), body?.force !== false);
    ensureRunning(signal);
    ensureActive(userId);
    return { added: results.reduce((sum, r) => sum + (r.added ?? 0), 0), failed: results.filter(r => r.failed).length,
      updatedAt: now(), ...metadata(userId, preferred(userId)) };
  }
  const intelligence = createIntelligence({ now, active: isUserActive, preferences: preferred, requestAi,
    clusters: user => filtered(user, {}, false), signal: () => controller.signal });
  function startScheduler() {
    if (timer || !autoRefresh()) return false;
    if (stopping) {
      controller = new AbortController();
      stopping = false;
    }
    const tick = () => {
      if (stopping || schedulerRun) return;
      try {
        seed();
        db.pruneCosmicWebDb(now());
        const ownerActive = new Map();
        const privateSources = db.listActivePrivateSources().filter(row => {
          const owner = row.owner_user_id;
          if (!ownerActive.has(owner)) ownerActive.set(owner, isUserActive(owner));
          return ownerActive.get(owner);
        });
        const run = refreshRows([...db.listSources(), ...privateSources]);
        schedulerRun = run;
        void run.catch(err => { if (err.status !== 503) console.error('[CosmicWeb] Scheduled refresh failed:', err.message); })
          .finally(() => { if (schedulerRun === run) schedulerRun = undefined; });
      } catch (err) { console.error('[CosmicWeb] Scheduler failed:', err.message); }
    };
    intelligence.start();
    initialTimer = setTimeout(tick, 0);
    initialTimer.unref();
    timer = setInterval(tick, refreshTtl + Math.floor(Math.random() * 25_000));
    timer.unref();
    return true;
  }
  function stopScheduler() {
    stopping = true;
    intelligence.stop();
    clearTimeout(initialTimer); clearInterval(timer);
    initialTimer = timer = schedulerRun = undefined;
    controller.abort();
    for (const job of queue.splice(0)) job.reject(error(503, 'Cosmic Web is stopping'));
    inflight.clear(); articleInflight.clear(); articleUpgradeInflight.clear(); articleUpgradeCooldown.clear(); aiInflight.clear(); cooling.clear(); enrichmentInflight.clear(); radarCooling.clear(); radarActive.clear();
  }

  function enrichedDomains(userId, prefs, clusters) {
    const privateSources = db.listSources(userId);
    const dbSources = new Map([...db.listSources(), ...privateSources].map(s => [publicSourceId(s), s]));
    const countsByDomain = new Map();
    for (const c of clusters) {
      const seen = new Set([c.domainId, ...c.relatedDomains]);
      for (const dId of seen) {
        const entry = countsByDomain.get(dId) ?? { itemCount: 0, unreadCount: 0 };
        entry.itemCount += 1;
        if (c.unread) entry.unreadCount += 1;
        countsByDomain.set(dId, entry);
      }
    }
    const sources = [...BUILTIN_SOURCES, ...privateSources.map(sourceFromRow)];
    return [...BUILTIN_DOMAINS, ...prefs.customDomains].map(d => {
      const domainSources = sources.filter(s => s.domainId === d.id).map(s => {
        const row = dbSources.get(s.id);
        return {
          ...s,
          enabled: !prefs.disabledSources.includes(s.id),
          lastSuccessAt: row?.last_success_at ?? null,
          lastAttemptAt: row?.last_attempt_at ?? null,
          lastError: row?.last_error ?? null,
          consecutiveErrors: row?.consecutive_errors ?? 0,
        };
      });
      const counts = countsByDomain.get(d.id) ?? { itemCount: 0, unreadCount: 0 };
      return {
        ...d,
        labelZh: d.nameZh,
        labelEn: d.nameEn,
        isCustom: !domainIds.has(d.id),
        itemCount: counts.itemCount,
        unreadCount: counts.unreadCount,
        sources: domainSources,
      };
    });
  }

  function metadata(userId, prefs, clusters = filtered(userId, {}, false)) {
    return { domains: enrichedDomains(userId, prefs, clusters), stats: stats(userId, prefs, clusters) };
  }
  function graphProjection(prefs, clusters, userId) {
    if (!userId) throw new Error('Expected userId for Cosmic Web graph projection');
    return buildGraphProjection({ prefs, clusters, domains: BUILTIN_DOMAINS, userId, now: now() });
  }

  return {
    intelligence,
    bootstrap(userId, userRole) {
      const preferences = preferred(userId);
      swr(userId, preferences);
      const capableAgents = listCapableAgentsForUser(userId, userRole, 'brief').map(a => ({ ...a, online: true }));
      const prefsPub = publicPrefs(preferences);
      const clusters = filtered(userId, {}, false);
      const graph = graphProjection(preferences, clusters, userId);
      return {
        ...metadata(userId, preferences, clusters),
        sources: [...BUILTIN_SOURCES, ...db.listSources(userId).map(sourceFromRow)],
        preferences: prefsPub,
        prefs: prefsPub,
        graph,
        agents: capableAgents,
        capableAgents,
      };
    },
    feed(userId, query = {}) {
      const rows = filtered(userId, query);
      const offset = Math.max(0, Math.min(100_000, Number.parseInt(query.offset ?? query.cursor, 10) || 0));
      const limit = Math.max(1, Math.min(100, Number.parseInt(query.limit, 10) || 40));
      const clusters = rows.slice(offset, offset + limit).map(summary);
      return { clusters, total: rows.length, nextCursor: offset + limit < rows.length ? String(offset + limit) : null };
    },
    graph(userId, query) {
      const prefs = preferred(userId);
      return { ...graphProjection(prefs, filtered(userId, query), userId), ...metadata(userId, prefs) };
    },
    cluster, clusterCommunity, article,
    async aiBrief(userId, userRole, id, body = {}, reqSignal) {
      const signal = combineSignals(reqSignal);
      ensureRunning(signal);
      ensureActive(userId);
      const mode = body.mode ?? 'brief';
      if (!['brief', 'synthesize'].includes(mode)) fail('Invalid briefing mode');
      const options = briefingOptions(userId, userRole, body, preferred(userId), mode);
      const c = visibleCluster(userId, id);
      const item = selectItem(c, body);
      const cached = cachedArticleFor(userId, item.id);
      const hasTrustedCached = Boolean(cached && (!c.isPrivateSource || hasTrustedPrivateArticle(cached)));
      const articleTask = hasTrustedCached
        ? Promise.resolve(cached)
        : (body.skipArticleFetch === true
          ? Promise.resolve(null)
          : articleRecord(userId, id, { itemId: item.id, force: Boolean(cached), preserveCacheOnBlocked: Boolean(cached) }).then(entry => entry.result));
      const [content, context] = await Promise.all([
        quick(articleTask, hasTrustedCached ? cached : null),
        c.isPrivateSource ? Promise.resolve(noEnrichment()) : briefingEnrichment(c, signal, body.skipArticleFetch === true),
      ]);
      // Never enable outbound web research for owner-private feeds or legacy v1 Agents.
      const allowResearch = !c.isPrivateSource && body.research === true && Boolean(options.agent?.supportsResearch);
      // For private sources, ALWAYS use the versioned source-DOM-redacted `aiMarkdown` (computed BEFORE Markdown syntax
      // such as inline `<code>` spaces or 40k caps are synthesized); unversioned/older cached rows are re-extracted or omitted.
      const trustedPrivateContent = hasTrustedPrivateArticle(content);
      const privateArticleMd = c.isPrivateSource
        ? (trustedPrivateContent ? content.aiMarkdown : undefined)
        : content?.markdown;
      const safeArticleMd = c.isPrivateSource
        ? (privateArticleMd ? stripPrivateUrls(privateArticleMd, { maxOutputChars: 12_000 }) : undefined)
        : privateArticleMd?.slice(0, 12_000);
      const safeExcerpt = c.isPrivateSource ? trustedPrivateExcerpt(item) : item.summaryExcerpt;
      const result = await ai(userId, userRole, mode, body, {
        headline: item.title, sourceUrl: item.url, summaryExcerpt: safeExcerpt,
        isPrivateSource: c.isPrivateSource,
        ...(c.isPrivateSource ? { briefContextProvenance: true } : {}),
        research: allowResearch,
        articleMarkdown: safeArticleMd, quality: (!c.isPrivateSource || trustedPrivateContent) ? content?.quality : undefined,
        sources: prioritizeSelectedSources(c.items, item, c.isPrivateSource, 12), ...context,
      }, signal, options);
      ensureRunning(signal);
      ensureActive(userId);
      const hasCertifiedBriefContext = !c.isPrivateSource || result.briefContextVersion === PRIVATE_BRIEF_CONTEXT_VERSION;
      if (hasCertifiedBriefContext) {
        const storedBriefContext = c.isPrivateSource
          ? stripPrivateUrls(result.tldr, { maxOutputChars: 1500, failClosedTruncatedSchemeRelative: true }).trim()
          : result.tldr;
        if (storedBriefContext) {
          db.setAiCache(userId, briefKey(id, item.id, result.agentId, c.isPrivateSource), storedBriefContext, now() + 6 * 60 * minute);
        }
        if (c.isPrivateSource && storedBriefContext) {
          return {
            ...result,
            tldr: storedBriefContext,
            briefContextVersion: PRIVATE_BRIEF_CONTEXT_VERSION,
            briefContextToken: mintBriefContextToken({
              userId,
              clusterId: id,
              itemId: item.id,
              briefContext: storedBriefContext,
              now: now(),
            }),
          };
        }
      }
      if (c.isPrivateSource) {
        const { briefContextVersion: _omitUnverifiedVersion, ...uncertified } = result;
        return uncertified;
      }
      rememberBriefMedia(userId, id, item.id, result.media);
      return result;
    },
    async followUp(userId, userRole, id, body = {}, reqSignal) {
      const signal = combineSignals(reqSignal);
      ensureRunning(signal);
      ensureActive(userId);
      const options = briefingOptions(userId, userRole, body, preferred(userId), 'follow_up');
      if (typeof body.question !== 'string' || !body.question.trim() || body.question.length > 500) fail('Question must be 1–500 characters');
      const c = visibleCluster(userId, id);
      const item = selectItem(c, body);
      const cachedContext = c.isPrivateSource ? noEnrichment() : (cachedEnrichment(c) ?? noEnrichment());
      const cachedArticle = cachedArticleFor(userId, item.id);
      const resolveExcludeMediaUrls = () => {
        if (c.isPrivateSource) return new Set();
        let currentCluster = c;
        try { currentCluster = visibleCluster(userId, id); } catch { /* fall back to captured cluster */ }
        const latestEnrichment = cachedEnrichment(currentCluster);
        const briefMedia = db.getAiCache(userId, briefMediaKey(id, item.id), now());
        const latestArticle = cachedArticleFor(userId, item.id);
        // Only exclude media that was actually presented on the article surface:
        // when inline article images exist, OG/Twitter leadMedia was NOT displayed by default.
        const displayedArticleMedia = Array.isArray(latestArticle?.media) && latestArticle.media.length
          ? latestArticle.media
          : (latestArticle?.quality !== 'blocked' && Array.isArray(latestArticle?.leadMedia) ? latestArticle.leadMedia.slice(0, 1) : []);
        const extraMedia = [
          ...(Array.isArray(briefMedia) ? briefMedia : []),
          ...displayedArticleMedia,
        ];
        return storyMediaUrlSet(currentCluster, latestEnrichment, extraMedia.length ? extraMedia : null);
      };
      const cachedBriefContext = options.agent ? db.getAiCache(userId, briefKey(id, item.id, options.agent.id, c.isPrivateSource), now()) : undefined;
      const rawClientBriefContext = typeof body.briefContext === 'string' ? body.briefContext.trim() : '';
      // For private sources, never trust a plain client-supplied briefContext or version number; require server-owned cache
      // OR a valid server-minted HMAC token bound to (userId, clusterId, itemId, briefContext).
      const clientBriefContext = rawClientBriefContext && (!c.isPrivateSource || verifyBriefContextToken({
        token: body.briefContextToken,
        userId,
        clusterId: id,
        itemId: item.id,
        briefContext: rawClientBriefContext,
        now: now(),
      }))
        ? rawClientBriefContext
        : undefined;
      const rawBriefContext = cachedBriefContext || clientBriefContext;
      const allowResearch = !c.isPrivateSource && body.research === true && Boolean(options.agent?.supportsResearch);
      const safeExcerpt = c.isPrivateSource ? trustedPrivateExcerpt(item) : item.summaryExcerpt;
      // Scrub private briefContext BEFORE enforcing the 1,500-char limit so boundary-straddling username-only URLs cannot survive.
      const safeBriefContext = rawBriefContext
        ? (c.isPrivateSource ? (stripPrivateUrls(rawBriefContext, { maxOutputChars: 1500, failClosedTruncatedSchemeRelative: true }).trim() || undefined) : rawBriefContext.slice(0, 1500))
        : undefined;
      // When the user asks a follow-up directly after reading the extracted article (without running AI Brief first),
      // attach the cached article body safely so the follow-up stays grounded in the original text.
      const trustedPrivateFollowUpArticle = hasTrustedPrivateArticle(cachedArticle);
      const rawFollowUpArticleMd = c.isPrivateSource
        ? (trustedPrivateFollowUpArticle ? cachedArticle.aiMarkdown : undefined)
        : (typeof cachedArticle?.markdown === 'string' && cachedArticle.markdown.trim() ? cachedArticle.markdown : undefined);
      const safeFollowUpArticleMd = rawFollowUpArticleMd
        ? (c.isPrivateSource
          ? (stripPrivateUrls(rawFollowUpArticleMd, {
            maxOutputChars: 8_000,
            failClosedTruncatedSchemeRelative: Boolean(cachedArticle?.truncated),
          }).trim() || undefined)
          : rawFollowUpArticleMd.slice(0, 8_000))
        : undefined;
      const followUpSources = prioritizeSelectedSources(c.items, item, c.isPrivateSource, 12)
        .map(({ media: _omitStoryMedia, ...src }) => src);
      return ai(userId, userRole, 'follow_up', body, {
        ...storyContext(c), headline: item.title, sourceUrl: item.url, summaryExcerpt: safeExcerpt,
        isPrivateSource: c.isPrivateSource,
        question: body.question.trim(), research: allowResearch, briefContext: safeBriefContext ?? undefined,
        ...(safeFollowUpArticleMd ? { articleMarkdown: safeFollowUpArticleMd } : {}),
        sources: followUpSources,
        ...(cachedContext.communityComments?.length ? { communityComments: cachedContext.communityComments } : {}),
      }, signal, options, { resolveExcludeMediaUrls });
    },
    async radarScan(userId, userRole, domainId, body = {}, reqSignal) {
      const signal = combineSignals(reqSignal);
      ensureRunning(signal);
      ensureActive(userId);
      const prefs = preferred(userId);
      const domain = prefs.customDomains.find(d => d.id === domainId);
      if (!domain) throw error(404, 'Custom domain not found');
      if (!domain.aiRadar) throw error(400, 'AI Topic Radar is not enabled for this constellation');
      const options = briefingOptions(userId, userRole, body, prefs, 'topic_radar');
      if (!options.agent) throw error(503, 'No capable Agent is online');
      const time = now();
      for (const [id, expires] of radarCooling) if (expires <= time) radarCooling.delete(id);
      if (radarCooling.has(userId) || radarActive.has(userId)) throw error(429, 'Topic Radar is limited to once every 60 seconds');
      radarCooling.set(userId, time + minute);
      radarActive.add(userId);
      try {
        const result = await requestAi({ userId, userRole, agentId: options.agent.id, mode: 'topic_radar', perspective: options.perspective,
          language: options.language, payload: { topic: domain.name, topicName: domain.name, keywords: domain.keywords, research: true, excerptProvenance: true }, signal });
        if (!validateCosmicWebAiResult(result, 'topic_radar')) throw error(502, 'Agent returned an invalid radar result');
        const hasCertifiedRadarExcerpts = result.excerptVersion === db.PRIVATE_EXCERPT_VERSION;
        ensureRunning(signal);
        ensureActive(userId);
        const seen = new Set();
        const items = (await Promise.all(result.items.map(async row => {
          const url = canonicalizeUrl(row.url), title = cleanText(row.title).slice(0, 500);
          if (!url || !title || seen.has(url)) return null;
          seen.add(url);
          // DNS checks use the same global concurrency bound as source fetching.
          try { await limit(() => validateExternalUrl(url, { dnsLookup, signal, timeoutMs: 5000 })); }
          catch { return null; }
          const media = normalizeMedia([row.mediaUrl]);
          // Never run HTML entity-decoding cleanText() after Agent clipping; normalize whitespace and scrub defense-in-depth.
          const safeRadarExcerpt = typeof row.summaryExcerpt === 'string'
            ? stripPrivateUrls(row.summaryExcerpt.replace(/\s+/gu, ' ').trim(), { maxOutputChars: 1000, failClosedTruncatedSchemeRelative: true })
              .replace(/\s+/gu, ' ').trim().slice(0, 1000)
            : '';
          return { url, title, sourceName: cleanText(row.sourceName).slice(0, 150), summaryExcerpt: safeRadarExcerpt,
            publishedAt: Math.min(now(), parseTimestamp(row.publishedAt) ?? now()), media };
        }))).filter(Boolean);
        ensureRunning(signal);
        ensureActive(userId);
        const current = preferred(userId);
        const latest = current.customDomains.find(d => d.id === domainId);
        if (!latest || !latest.aiRadar || latest.name !== domain.name || JSON.stringify(latest.keywords) !== JSON.stringify(domain.keywords)) {
          throw error(409, 'Custom domain changed during scan');
        }
        const source = radarSource(userId, latest);
        const scanTime = now();
        const retained = items.filter(item => item.publishedAt >= scanTime - db.RETENTION_MS);
        const added = retained.length
          ? ingestCosmicWebItems(
            source,
            retained.map(item => ({ ...item, excerptVersion: hasCertifiedRadarExcerpts ? db.PRIVATE_EXCERPT_VERSION : 0 })),
            scanTime,
          )
          : 0;
        if (retained.length) {
          db.recordSourceRefresh(source.id, userId, scanTime);
          if (!latest.enabled) db.disableRadarSource(source.id, userId);
        }
        if (added) update(source, signal);
        const clusters = filtered(userId, {}, false);
        return { added, items: retained.map(item => ({ ...item, sourceId: radarId(domainId), domainId })), ...metadata(userId, current, clusters), graph: graphProjection(current, clusters, userId) };
      } finally { radarActive.delete(userId); }
    },
    async dailyBriefing(userId, userRole, body = {}, reqSignal) {
      const signal = combineSignals(reqSignal);
      ensureRunning(signal);
      ensureActive(userId);
      const prefs = preferred(userId);
      const options = briefingOptions(userId, userRole, body, prefs, 'daily_briefing');
      const time = now();
      const recent = c => c.publishedAt >= time - 24 * 60 * minute;
      const clusters = filtered(userId, {}, false).filter(recent);
      const enabled = enabledIds(prefs);
      const ranked = [...BUILTIN_DOMAINS, ...prefs.customDomains].filter(d => enabled.has(d.id))
        .map(({ id, nameZh, nameEn }) => ({ id, nameZh, nameEn, stories: clusters.filter(c => c.domainIds.includes(id)) }))
        .filter(d => d.stories.length)
        .sort((a, b) => b.stories.length - a.stories.length || b.stories[0].heatScore - a.stories[0].heatScore)
        .slice(0, 8);
      if (!ranked.length) {
        const top = listClusters(userId, prefs, time).filter(c => !c.muted && recent(c))
          .sort((a, b) => b.heatScore - a.heatScore || b.publishedAt - a.publishedAt).slice(0, 8);
        if (top.length) ranked.push({ id: 'top-stories', nameZh: '热门新闻', nameEn: 'Top stories', stories: top });
      }
      const domains = ranked.map(d => ({ ...d, stories: d.stories.slice(0, 8).map(storyContext) }));
      return ai(userId, userRole, 'daily_briefing', body, { date: new Date(time).toISOString().slice(0, 10), domains }, signal, options);
    },
    setClusterState(userId, id, patch) {
      ensureRunning(controller.signal);
      ensureActive(userId);
      if (!object(patch)) fail('Invalid cluster state');
      const unread = patch.unread ?? (typeof patch.read === 'boolean' ? !patch.read : undefined);
      const { bookmarked, muted } = patch;
      const fields = [unread, bookmarked, muted];
      if (fields.every(v => v === undefined) || fields.some(v => v !== undefined && typeof v !== 'boolean')) fail('Invalid cluster state');
      const state = db.saveUserClusterState(userId, id, { unread, bookmarked, muted }, now());
      if (!state) throw error(404, 'Cluster not found');
      return state;
    },
    markAllRead(userId, query = {}) {
      ensureRunning(controller.signal);
      ensureActive(userId);
      const rows = filtered(userId, query, false).filter(c => c.unread);
      db.cosmicWebTransaction(() => { for (const c of rows) db.saveUserClusterState(userId, c.id, { unread: false }, now()); });
      const prefs = preferred(userId);
      const clusters = filtered(userId, {}, false);
      return { updated: rows.length, ...metadata(userId, prefs, clusters), graph: graphProjection(prefs, clusters, userId) };
    },
    getPreferences: userId => publicPrefs(preferred(userId)), savePreferences, refresh, startScheduler, stopScheduler,
  };
}

export const cosmicWebService = createCosmicWebService();
export function startCosmicWebScheduler() { return cosmicWebService.startScheduler(); }
export function stopCosmicWebScheduler() {
  cosmicWebService.stopScheduler();
  clearAllCosmicWebAiRequests();
}
