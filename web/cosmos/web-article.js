/**
 * Shared Cosmic Web clean-article rendering helpers.
 *
 * Security & UX invariants:
 *   1. Text blocks are rendered exclusively through `renderCosmicWebProse` (zero raw HTML,
 *      zero unproxied image loads, zero clickable model/origin links inside prose).
 *   2. Inline image blocks are accepted ONLY when carrying a validated same-origin
 *      `/api/cosmic-web/media-proxy?url=<http(s)>` reference and are automatically hidden
 *      if that exact proxy URL fails to load.
 *   3. A leading `# H1` matching the story headline is stripped so the reader never stacks
 *      duplicate headlines back-to-back.
 */

import {
  extractValidatedProxyTargetUrl,
  isCosmicWebMediaFailed,
  mergeVerifiedMedia,
} from './web-media.js';

function normalizeCompareText(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[\s\u3000]+/g, ' ')
    .replace(/^[\p{P}\p{S}\s]+|[\p{P}\p{S}\s]+$/gu, '')
    .trim();
}

export function stripDuplicateLeadingHeading(markdown, headline) {
  const md = String(markdown || '').trim();
  if (!md) return '';
  const target = normalizeCompareText(headline);
  if (!target) return md;
  const firstNl = md.indexOf('\n');
  const firstLine = (firstNl === -1 ? md : md.slice(0, firstNl)).trim();
  const h1Match = /^#\s+(.+)$/.exec(firstLine);
  if (!h1Match) return md;
  const headingPlain = h1Match[1]
    .replace(/\\([\\`*_{}\[\]<>#!|~])/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  if (normalizeCompareText(headingPlain) !== target) return md;
  return firstNl === -1 ? '' : md.slice(firstNl + 1).trim();
}

/**
 * Build safe, ordered prose & inline-image blocks for the Cosmic Web article reader.
 *
 * @param {object | null} articleData
 * @param {{ headline?: string, failedMediaUrls?: Record<string, boolean> | Set<string>, renderProse?: (md: string) => string }} [options]
 * @returns {{ blocks: Array<object>, inlineMedia: Array<object>, hasText: boolean, hasImages: boolean }}
 */
export function buildArticleRenderBlocks(articleData, { headline = '', failedMediaUrls = null, renderProse = null } = {}) {
  const blocks = [];
  const inlineMedia = [];
  if (!articleData || typeof articleData !== 'object') {
    return { blocks, inlineMedia, hasText: false, hasImages: false };
  }
  const render = typeof renderProse === 'function' ? renderProse : (s) => s;
  const seenImages = new Set();
  let strippedLeading = false;
  let hasText = false;

  const pushProse = (rawMd, idx) => {
    let md = typeof rawMd === 'string' ? rawMd.trim() : '';
    if (!md) return;
    if (!strippedLeading) {
      strippedLeading = true;
      md = stripDuplicateLeadingHeading(md, headline);
      if (!md) return;
    }
    const html = render(md);
    if (!html) return;
    hasText = true;
    blocks.push({ type: 'markdown', key: `md-${idx}`, html });
  };

  if (Array.isArray(articleData.blocks) && articleData.blocks.length) {
    articleData.blocks.forEach((b, idx) => {
      if (!b || typeof b !== 'object') return;
      if (b.type === 'markdown') {
        pushProse(b.markdown, idx);
        return;
      }
      if (b.type === 'image') {
        const src = typeof b.proxyUrl === 'string' ? b.proxyUrl.trim() : '';
        const canonical = extractValidatedProxyTargetUrl(src);
        if (!canonical || isCosmicWebMediaFailed(src, failedMediaUrls)) return;
        if (seenImages.has(canonical)) return;
        seenImages.add(canonical);
        const mediaItem = {
          type: 'image',
          key: `img-${idx}-${canonical}`,
          url: canonical,
          proxyUrl: src,
          kind: b.kind === 'gif' ? 'gif' : 'image',
          caption: typeof b.caption === 'string' ? b.caption : '',
          sourceName: typeof b.sourceName === 'string' ? b.sourceName : '',
        };
        blocks.push(mediaItem);
        inlineMedia.push(mediaItem);
      }
    });
  } else {
    const legacyMd = articleData.markdown || articleData.contentMd || '';
    if (legacyMd) pushProse(legacyMd, 0);
  }

  return {
    blocks,
    inlineMedia,
    hasText,
    hasImages: inlineMedia.length > 0,
  };
}

/** A cover may have an opaque CDN filename and no size metadata until the browser decodes it. */
export function isDecorativeCover(image) {
  return image.naturalWidth < 200 || image.naturalHeight < 110 || image.naturalWidth > 4 * image.naturalHeight;
}

/** Use one selected-source cover after the text. Community media belongs to the whole cluster. */
export function buildArticleFallbackMedia(articleData, inlineMedia, failedMediaUrls) {
  if (Array.isArray(inlineMedia) && inlineMedia.length > 0) return [];
  const articleCandidates = [
    ...(Array.isArray(articleData?.fallbackMedia) ? articleData.fallbackMedia : []),
    ...(Array.isArray(articleData?.media) ? articleData.media : []),
  ];
  return mergeVerifiedMedia(articleCandidates, [], failedMediaUrls).slice(0, 1);
}

/** Keep attribution when the selected source is title-only and another visible report supplies text. */
export function articleExcerpt(cluster, selected, article) {
  const items = Array.isArray(cluster?.items) ? cluster.items : [];
  const candidates = [selected, article, ...items, cluster];
  for (const candidate of candidates) {
    const text = String(candidate?.summaryExcerpt || candidate?.summary || candidate?.excerpt || '').trim();
    if (!text || text === candidate.title || text === cluster?.headline) continue;
    return { text, source: candidate.sourceName || (candidate === article && selected?.sourceName) || '' };
  }
  return { text: '', source: '' };
}
