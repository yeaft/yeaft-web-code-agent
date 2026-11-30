/**
 * Shared Cosmic Web media canonicalization & deduplication helpers.
 *
 * Media proxy URLs carry expiring per-request HMAC tokens (`&exp=...&sig=...`),
 * so comparing raw `proxyUrl` strings misses identical upstream images signed at
 * different times. Canonicalizing by the underlying upstream URL ensures:
 *   1. Story hero media never duplicates between cluster enrichment and AI brief.
 *   2. Follow-up Q&A entries never repeat the story's own images or images already
 *      shown in earlier follow-up turns.
 */

export function canonicalCosmicWebMediaKey(media) {
  if (!media) return '';
  const rawUrl = typeof media === 'string'
    ? media.trim()
    : (typeof media.url === 'string' && media.url.trim()
      ? media.url.trim()
      : '');
  const proxyUrl = typeof media === 'object' && typeof media.proxyUrl === 'string'
    ? media.proxyUrl.trim()
    : '';

  let candidate = rawUrl;
  if (!candidate && proxyUrl) {
    try {
      const parsedProxy = new URL(proxyUrl, 'http://localhost');
      const proxied = parsedProxy.searchParams.get('url');
      if (proxied && proxied.trim()) {
        candidate = proxied.trim();
      }
    } catch {
      // Fall through to raw proxyUrl
    }
  }
  if (!candidate) return proxyUrl;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      parsed.hash = '';
      return parsed.href;
    }
  } catch {
    // Non-absolute fallback
  }
  return candidate;
}

export function isCosmicWebMediaFailed(media, failedSet) {
  if (!failedSet || !media) return false;
  const proxyUrl = typeof media === 'string'
    ? media.trim()
    : (typeof media.proxyUrl === 'string' ? media.proxyUrl.trim() : '');
  if (proxyUrl && failedSet[proxyUrl]) return true;
  const key = canonicalCosmicWebMediaKey(media);
  return Boolean(key && failedSet[key]);
}

export function mergeVerifiedMedia(aiMedia, clusterMedia, failedSet) {
  const seen = new Set();
  const out = [];
  for (const list of [aiMedia, clusterMedia]) {
    if (!Array.isArray(list)) continue;
    for (const m of list) {
      if (!m || typeof m !== 'object') continue;
      const src = typeof m.proxyUrl === 'string' && m.proxyUrl.trim() ? m.proxyUrl.trim() : '';
      if (!src || isCosmicWebMediaFailed(m, failedSet)) continue;
      const key = canonicalCosmicWebMediaKey(m) || src;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        url: typeof m.url === 'string' ? m.url : '',
        proxyUrl: src,
        kind: m.kind === 'gif' ? 'gif' : 'image',
        caption: typeof m.caption === 'string' ? m.caption : '',
        sourceName: typeof m.sourceName === 'string' ? m.sourceName : '',
        width: m.width || null,
        height: m.height || null,
      });
    }
  }
  return out;
}

/**
 * Filter media lists for each follow-up entry so no follow-up repeats media
 * already displayed in the primary story or in an earlier follow-up turn.
 *
 * @param {Array<object>} thread
 * @param {Array<object>} primaryMedia
 * @param {Record<string, boolean>} failedSet
 * @returns {Record<string, Array<object>>}
 */
export function buildVisibleFollowUpMediaMap(thread, primaryMedia, failedSet) {
  const seen = new Set();
  if (Array.isArray(primaryMedia)) {
    for (const m of primaryMedia) {
      const key = canonicalCosmicWebMediaKey(m);
      if (key) seen.add(key);
    }
  }
  const map = Object.create(null);
  if (!Array.isArray(thread)) return map;
  for (const fu of thread) {
    if (!fu || !fu.id) continue;
    const filtered = [];
    if (Array.isArray(fu.media)) {
      for (const m of fu.media) {
        if (!m || typeof m !== 'object') continue;
        const src = typeof m.proxyUrl === 'string' && m.proxyUrl.trim() ? m.proxyUrl.trim() : '';
        if (!src || isCosmicWebMediaFailed(m, failedSet)) continue;
        const key = canonicalCosmicWebMediaKey(m) || src;
        if (seen.has(key)) continue;
        seen.add(key);
        filtered.push(m);
      }
    }
    map[fu.id] = filtered;
  }
  return map;
}
