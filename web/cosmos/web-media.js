/**
 * Shared Cosmic Web media proxy validation, canonicalization & deduplication helpers.
 *
 * Security & correctness invariants:
 *   1. Only same-origin `/api/cosmic-web/media-proxy` URLs carrying a valid,
 *      credential-free HTTP(S) `url` parameter are accepted for rendering.
 *   2. Canonical identity is derived from the validated upstream HTTP(S) target
 *      (preserving upstream query strings, stripping only `#hash`) so rotating
 *      HMAC `&exp=&sig=` tokens deduplicate reliably while malformed `media.url`
 *      fields cannot hijack a valid proxy identity.
 *   3. Load failures are tracked strictly by exact `proxyUrl` (never by canonical
 *      URL), so an expired or transiently failed proxy token falls through cleanly
 *      to a fresh signed token for the same image.
 */

const MEDIA_PROXY_PATH = '/api/cosmic-web/media-proxy';
const INTERNAL_ORIGIN = 'http://cosmic-web.local';

function normalizeHttpUrl(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    if (parsed.username || parsed.password) return '';
    parsed.hash = '';
    return parsed.href;
  } catch {
    return '';
  }
}

/**
 * Validate that `proxyUrl` targets the same-origin Cosmic Web media proxy with
 * a valid HTTP(S) upstream `url` parameter, returning its canonical upstream URL
 * (or `''` if invalid).
 */
export function extractValidatedProxyTargetUrl(proxyUrl) {
  if (typeof proxyUrl !== 'string') return '';
  const trimmed = proxyUrl.trim();
  if (!trimmed || trimmed.startsWith('//')) return '';
  // Reject explicit schemes / origins: proxy references must be root-relative `/api/cosmic-web/media-proxy?...`.
  if (!trimmed.startsWith(`${MEDIA_PROXY_PATH}?`)) return '';
  try {
    const parsed = new URL(trimmed, INTERNAL_ORIGIN);
    if (parsed.origin !== INTERNAL_ORIGIN || parsed.pathname !== MEDIA_PROXY_PATH) return '';
    return normalizeHttpUrl(parsed.searchParams.get('url') || '');
  } catch {
    return '';
  }
}

export function isValidCosmicWebProxyUrl(proxyUrl) {
  return Boolean(extractValidatedProxyTargetUrl(proxyUrl));
}

export function canonicalCosmicWebMediaKey(media) {
  if (!media) return '';
  if (typeof media === 'string') {
    const fromProxy = extractValidatedProxyTargetUrl(media);
    if (fromProxy) return fromProxy;
    return normalizeHttpUrl(media);
  }
  if (typeof media !== 'object') return '';
  // Prefer the validated proxy target so an arbitrary/relative `media.url` cannot override proxy identity.
  if (typeof media.proxyUrl === 'string' && media.proxyUrl.trim()) {
    return extractValidatedProxyTargetUrl(media.proxyUrl);
  }
  if (typeof media.url === 'string' && media.url.trim()) {
    return normalizeHttpUrl(media.url);
  }
  return '';
}

export function isCosmicWebMediaFailed(media, failedSet) {
  if (!failedSet || !media) return false;
  const proxyUrl = typeof media === 'string'
    ? media.trim()
    : (typeof media.proxyUrl === 'string' ? media.proxyUrl.trim() : '');
  if (!proxyUrl) return false;
  if (failedSet instanceof Set) return failedSet.has(proxyUrl);
  return Object.hasOwn(failedSet, proxyUrl) && Boolean(failedSet[proxyUrl]);
}

export function mergeVerifiedMedia(aiMedia, clusterMedia, failedSet) {
  const seen = new Set();
  const out = [];
  for (const list of [aiMedia, clusterMedia]) {
    if (!Array.isArray(list)) continue;
    for (const m of list) {
      if (!m || typeof m !== 'object') continue;
      const src = typeof m.proxyUrl === 'string' ? m.proxyUrl.trim() : '';
      const key = extractValidatedProxyTargetUrl(src);
      if (!key || isCosmicWebMediaFailed(src, failedSet)) continue;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        url: key,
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
 * actually displayed in the primary story or in an earlier follow-up turn.
 * Failed proxy URLs are skipped before canonical deduplication so a fresh
 * replacement signature for the same image can still render.
 *
 * @param {Array<object>} thread
 * @param {Array<object>} renderedPrimaryMedia
 * @param {Record<string, boolean> | Set<string>} failedSet
 * @returns {Record<string, Array<object>>}
 */
export function buildVisibleFollowUpMediaMap(thread, renderedPrimaryMedia, failedSet) {
  const seen = new Set();
  if (Array.isArray(renderedPrimaryMedia)) {
    for (const m of renderedPrimaryMedia) {
      const src = typeof m?.proxyUrl === 'string' ? m.proxyUrl.trim() : '';
      if (src && isCosmicWebMediaFailed(src, failedSet)) continue;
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
        const src = typeof m.proxyUrl === 'string' ? m.proxyUrl.trim() : '';
        const key = extractValidatedProxyTargetUrl(src);
        if (!key || isCosmicWebMediaFailed(src, failedSet)) continue;
        if (seen.has(key)) continue;
        seen.add(key);
        filtered.push(m);
      }
    }
    map[fu.id] = filtered;
  }
  return map;
}
