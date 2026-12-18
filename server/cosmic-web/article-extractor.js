import { cleanText, decodeEntities, normalizeMedia, parseAttributesLinear, resolveHttpUrl, scanMarkup } from './rss-parser.js';
import { createRedactionBudget, redactPrivateTextMask } from './private-redactor.js';

export const ARTICLE_EXTRACTOR_VERSION = 9;

const MAX_ARTICLE_IMAGES = 16;
const MAX_IMAGE_CANDIDATE_CHECKS = 128;
const MAX_SRCSET_CANDIDATES = 24;
const MAX_SRCSET_TOKENS = 64;
const discard = new Set('script style noscript svg nav header footer aside form iframe template button noembed noframes xmp textarea'.split(' '));
const rawTags = new Set(['script', 'style', 'iframe', 'noembed', 'noframes', 'xmp', 'textarea']);
const rcdataTags = new Set(['title']);
const skipTags = new Set(['template', 'noscript']);
const voidTags = new Set('area base br col embed hr img input link meta param source track wbr'.split(' '));
const noise = /(?:^|[\s_-])(?:ad|ads|advert(?:isement|ising)?|sidebar|cookie(?:-banner)?|related-posts|social-share|newsletter|breadcrumbs)(?=$|[\s_-])/i;
const imgNoise = /\b(?:avatar|icon|logo|emoji|badge|tracker|pixel|spacer|spinner|placeholder)s?\b/i;
const placeholderImgPath = /(?:^|\/)(?:blank|spacer|pixel|transparent|loading|placeholder|1x1)\.(?:gif|png|jpe?g|webp)$/i;
const imagePathnameRe = /\.(?:png|jpe?g|gif|webp|avif|bmp|ico|svg)$/i;
const container = new Set(['article', 'main', 'section', 'div', 'body', 'root']);
// Keep `blocks` identical to the pre-figure private redaction contract so `<figure>`/`<figcaption>`
// never inject synthetic separators before private URL adjacency redaction runs.
const blocks = new Set('p div section article main h1 h2 h3 h4 h5 h6 ul ol li pre blockquote table tr br'.split(' '));
const displayOnlyBlocks = new Set(['figure', 'figcaption']);
const normalize = text => text.replace(/\s+/gu, ' ').trim();
const escapeMd = text => text.replace(/[\\`*_{}\[\]<>#!|~]/g, '\\$&').replace(/^([0-9]+)\.(?= )/gm, '$1\\.').replace(/^[-+=](?= )/gm, '\\$&');

function isAsciiWs(ch) {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
}

function parsePixelDim(raw) {
  if (raw == null) return null;
  const trimmed = String(raw).trim();
  if (!trimmed || trimmed.length > 32) return null;
  const body = trimmed.toLowerCase().endsWith('px')
    ? trimmed.slice(0, -2).trimEnd()
    : trimmed;
  if (!/^\d+(?:\.\d+)?$/.test(body)) return null;
  const n = Number(body);
  return Number.isFinite(n) ? n : null;
}

function extractStylePixelDim(style, propName) {
  if (typeof style !== 'string' || !style) return null;
  const bounded = style.length > 2048 ? style.slice(0, 2048) : style;
  for (const decl of bounded.split(';')) {
    const colon = decl.indexOf(':');
    if (colon === -1) continue;
    const name = decl.slice(0, colon).trim().toLowerCase();
    if (name !== propName) continue;
    const val = decl.slice(colon + 1).trim();
    if (!val || val.length > 32 || !val.toLowerCase().endsWith('px')) continue;
    const px = parsePixelDim(val);
    if (px !== null) return px;
  }
  return null;
}

function canonicalImageKey(rawUrl) {
  try {
    const u = new URL(rawUrl);
    u.hash = '';
    return u.href;
  } catch {
    return rawUrl;
  }
}

/** Linear O(N) HTML5 srcset parser (handles comma-containing CDN paths such as Cloudinary). */
function pickBestSrcsetUrl(srcset, baseUrl) {
  if (typeof srcset !== 'string' || !srcset.trim()) return null;
  const s = srcset.slice(0, 16_384);
  const candidates = [];
  let i = 0;
  let tokensChecked = 0;
  const len = s.length;
  while (i < len && candidates.length < MAX_SRCSET_CANDIDATES && tokensChecked < MAX_SRCSET_TOKENS) {
    while (i < len && (s[i] === ',' || isAsciiWs(s[i]))) i++;
    if (i >= len) break;
    tokensChecked += 1;
    const urlStart = i;
    while (i < len && !isAsciiWs(s[i])) i++;
    let rawUrl = s.slice(urlStart, i);
    let descriptor = '';
    if (rawUrl.endsWith(',')) {
      let end = rawUrl.length;
      while (end > 0 && rawUrl[end - 1] === ',') end--;
      rawUrl = rawUrl.slice(0, end);
    } else {
      while (i < len && isAsciiWs(s[i])) i++;
      const descStart = i;
      let parens = 0;
      while (i < len) {
        const ch = s[i];
        if (ch === '(') parens++;
        else if (ch === ')' && parens > 0) parens--;
        else if (ch === ',' && parens === 0) break;
        i++;
      }
      descriptor = s.slice(descStart, i).trim();
      if (i < len && s[i] === ',') i++;
    }
    if (!rawUrl || rawUrl.startsWith('data:')) continue;
    const resolved = resolveHttpUrl(decodeEntities(rawUrl), baseUrl);
    if (!resolved) continue;
    let width = null;
    let density = null;
    if (descriptor.length <= 24) {
      const wMatch = /^(\d+)w$/i.exec(descriptor);
      const xMatch = !wMatch ? /^(\d+(?:\.\d+)?)x$/i.exec(descriptor) : null;
      if (wMatch) width = Number(wMatch[1]);
      else if (xMatch) density = Number(xMatch[1]);
    }
    candidates.push({ url: resolved, width, density });
  }
  if (!candidates.length) return null;
  const withWidth = candidates.filter(c => Number.isFinite(c.width) && c.width > 40);
  if (withWidth.length) {
    const preferred = withWidth.filter(c => c.width >= 400 && c.width <= 1800);
    if (preferred.length) {
      preferred.sort((a, b) => Math.abs(a.width - 1200) - Math.abs(b.width - 1200));
      return preferred[0].url;
    }
    withWidth.sort((a, b) => b.width - a.width);
    return withWidth[0].url;
  }
  const withDensity = candidates.filter(c => Number.isFinite(c.density) && c.density > 0);
  if (withDensity.length) {
    withDensity.sort((a, b) => Math.abs(a.density - 2) - Math.abs(b.density - 2));
    return withDensity[0].url;
  }
  return candidates[candidates.length - 1].url;
}

function isTinyDecorativeDim(attrs) {
  const w = parsePixelDim(attrs?.width) ?? extractStylePixelDim(attrs?.style, 'width');
  const h = parsePixelDim(attrs?.height) ?? extractStylePixelDim(attrs?.style, 'height');
  return (w !== null && w > 0 && w <= 40) || (h !== null && h > 0 && h <= 40);
}

function tryNormalizeImageCandidate(cand, imgAttrs, baseUrl, captionOverride, animated) {
  if (typeof cand !== 'string' || !cand.trim()) return null;
  const trimmed = cand.trim();
  if (trimmed.startsWith('data:') || trimmed.startsWith('blob:')) return null;
  const normalized = normalizeMedia([{
    url: trimmed,
    alt: captionOverride || imgAttrs.alt,
    width: imgAttrs.width,
    height: imgAttrs.height,
    animated,
  }], baseUrl, 1);
  if (!normalized.length) return null;
  const hit = normalized[0];
  try {
    const parsed = new URL(hit.url);
    if (placeholderImgPath.test(parsed.pathname)) return null;
  } catch { return null; }
  return {
    url: hit.url,
    kind: hit.kind === 'gif' ? 'gif' : 'image',
    ...(hit.alt ? { caption: hit.alt } : {}),
  };
}

function extractArticleImage(imgAttrs, baseUrl, extraSourceUrls = [], captionOverride = '') {
  if (!imgAttrs) return null;
  if (imgAttrs.role === 'presentation' || imgAttrs.role === 'none') return null;
  const noiseSample = `${String(imgAttrs.class ?? '').slice(0, 512)} ${String(imgAttrs.id ?? '').slice(0, 256)} ${String(imgAttrs.alt ?? '').slice(0, 512)}`;
  if (imgNoise.test(noiseSample)) return null;
  if (isTinyDecorativeDim(imgAttrs)) return null;

  const animated = /^(?:1|true)$/i.test(imgAttrs['data-animated'] ?? '');
  const directCandidates = [
    imgAttrs['data-origin'],
    imgAttrs['data-original'],
    imgAttrs['data-src'],
    imgAttrs['data-lazy-src'],
    imgAttrs['data-actualsrc'],
    imgAttrs['data-hi-res-src'],
    imgAttrs['data-url'],
  ];
  for (const cand of directCandidates) {
    const hit = tryNormalizeImageCandidate(cand, imgAttrs, baseUrl, captionOverride, animated);
    if (hit) return hit;
  }
  // Parse srcset attributes lazily only when direct lazy-load URLs did not yield a valid image.
  if (imgAttrs['data-srcset']) {
    const picked = pickBestSrcsetUrl(imgAttrs['data-srcset'], baseUrl);
    const hit = tryNormalizeImageCandidate(picked, imgAttrs, baseUrl, captionOverride, animated);
    if (hit) return hit;
  }
  if (imgAttrs.srcset) {
    const picked = pickBestSrcsetUrl(imgAttrs.srcset, baseUrl);
    const hit = tryNormalizeImageCandidate(picked, imgAttrs, baseUrl, captionOverride, animated);
    if (hit) return hit;
  }
  const srcHit = tryNormalizeImageCandidate(imgAttrs.src, imgAttrs, baseUrl, captionOverride, animated);
  if (srcHit) return srcHit;
  for (const cand of extraSourceUrls) {
    const hit = tryNormalizeImageCandidate(cand, imgAttrs, baseUrl, captionOverride, animated);
    if (hit) return hit;
  }
  return null;
}

function extractPictureImage(pictureNode, baseUrl, captionOverride = '') {
  let imgAttrs = null;
  const sourceUrls = [];
  for (const child of pictureNode.children) {
    if (typeof child === 'string') continue;
    if (child.tag === 'img' && !imgAttrs) {
      imgAttrs = child.attrs;
    } else if (child.tag === 'source' && sourceUrls.length < 4) {
      const type = String(child.attrs?.type ?? '').toLowerCase();
      if (type && (type.includes('svg') || type.includes('video'))) continue;
      const picked = pickBestSrcsetUrl(child.attrs?.['data-srcset'] || child.attrs?.srcset, baseUrl);
      if (picked) sourceUrls.push(picked);
    }
  }
  if (imgAttrs) return extractArticleImage(imgAttrs, baseUrl, sourceUrls, captionOverride);
  if (!sourceUrls.length) return null;
  return extractArticleImage({ src: sourceUrls[0] }, baseUrl, sourceUrls.slice(1), captionOverride);
}

function findFigureCaption(node) {
  for (const child of node.children) {
    if (typeof child === 'string') continue;
    if (child.tag === 'figcaption') {
      const text = cleanText(plainVisible(child)).slice(0, 300);
      if (text) return text;
    }
  }
  return '';
}

function collectPrivateImageUrlKeys(rootNode, baseUrl) {
  const keys = new Set();
  let checked = 0;
  const addUrl = raw => {
    if (typeof raw !== 'string' || !raw.trim()) return;
    const trimmed = raw.trim();
    if (trimmed.startsWith('data:') || trimmed.startsWith('blob:')) return;
    const resolved = resolveHttpUrl(decodeEntities(trimmed), baseUrl);
    if (resolved) keys.add(canonicalImageKey(resolved));
  };
  const walk = node => {
    if (typeof node === 'string' || checked >= MAX_IMAGE_CANDIDATE_CHECKS) return;
    if (node.tag === 'img') {
      checked += 1;
      const a = node.attrs || {};
      addUrl(a['data-origin']);
      addUrl(a['data-original']);
      addUrl(a['data-src']);
      addUrl(a['data-lazy-src']);
      addUrl(a['data-actualsrc']);
      addUrl(a['data-hi-res-src']);
      addUrl(a['data-url']);
      addUrl(a.src);
      if (a['data-srcset']) addUrl(pickBestSrcsetUrl(a['data-srcset'], baseUrl));
      if (a.srcset) addUrl(pickBestSrcsetUrl(a.srcset, baseUrl));
      return;
    }
    if (node.tag === 'source') {
      checked += 1;
      const a = node.attrs || {};
      if (a['data-srcset']) addUrl(pickBestSrcsetUrl(a['data-srcset'], baseUrl));
      if (a.srcset) addUrl(pickBestSrcsetUrl(a.srcset, baseUrl));
      return;
    }
    for (const child of node.children) {
      walk(child);
      if (checked >= MAX_IMAGE_CANDIDATE_CHECKS) break;
    }
  };
  walk(rootNode);
  return keys;
}

function nodeHasDescendantImageTag(node, budget = { steps: 0 }) {
  if (typeof node === 'string' || ++budget.steps > 64) return false;
  if (node.tag === 'img' || node.tag === 'picture') return true;
  for (const child of node.children) {
    if (nodeHasDescendantImageTag(child, budget)) return true;
  }
  return false;
}

function extractHeadLeadMedia(root, baseUrl) {
  const metadata = [];
  function walkMeta(node) {
    if (typeof node === 'string') return;
    if (node.tag === 'meta' && metadata.length < 24) {
      const a = node.attrs || {};
      const name = (a.property || a.name)?.toLowerCase();
      if (['og:image', 'og:image:url', 'og:image:secure_url', 'twitter:image', 'twitter:image:src'].includes(name)) {
        metadata.push({ url: a.content });
      } else if (metadata.length && ['og:image:width', 'og:image:height', 'og:image:alt', 'og:image:type', 'twitter:image:alt'].includes(name)) {
        metadata.at(-1)[name.split(':').at(-1)] = a.content;
      }
      return;
    }
    if (node.tag === 'root' || node.tag === 'html' || node.tag === 'head') {
      for (const child of node.children) walkMeta(child);
    }
  }
  walkMeta(root);
  return normalizeMedia(metadata, baseUrl, 4).map(m => ({
    url: m.url,
    kind: m.kind === 'gif' ? 'gif' : 'image',
    ...(m.alt ? { caption: m.alt } : {}),
  }));
}

function fenceFor(code, minWidth) {
  let width = minWidth;
  for (const [run] of code.matchAll(/`+/g)) width = Math.max(width, run.length + 1);
  return '`'.repeat(width);
}

/**
 * Linear O(N) piece-stream emitter shared by Clean Article display (`preserveLinks: true`) and private AI projection
 * (`preserveLinks: false`):
 * - Appends directly into a single flat `pieces` array (ZERO O(depth × N) array copying).
 * - Passes exact ancestor `linePrefix` string down into `'sep'`/`'pre'` pieces (preserving exact nesting order
 *   for both `blockquote > ul` and `ul > blockquote` without expanding per-line pieces before the 40k output cap).
 * - Trims leading/trailing edges in O(1) amortized via `firstIdx` and tail pops, matching `markdown()` whitespace exactly.
 */
function renderPieces(rootNode, { cutoffSet = new Set(), url = null, preserveLinks = false, includeImages = false, isPrivateSource = false } = {}) {
  const pieces = [];
  const extractCodeText = preserveLinks ? plain : plainVisible;
  const seenImages = includeImages ? new Set() : null;
  const privateImageUrlKeys = (preserveLinks && isPrivateSource) ? collectPrivateImageUrlKeys(rootNode, url) : null;
  const deferredImages = [];
  let imageCount = 0;
  let imageChecks = 0;
  let formattingDepth = 0;

  function pushPiece(piece, markdownOnly) {
    if (markdownOnly) piece.markdownOnly = true;
    pieces.push(piece);
  }

  function canAttemptImage() {
    return Boolean(seenImages && imageCount < MAX_ARTICLE_IMAGES && imageChecks < MAX_IMAGE_CANDIDATE_CHECKS);
  }

  function pushImage(img) {
    if (!img || !seenImages || imageCount >= MAX_ARTICLE_IMAGES) return null;
    const key = canonicalImageKey(img.url);
    if (!key || seenImages.has(key)) return null;
    seenImages.add(key);
    imageCount += 1;
    const piece = {
      kind: 'img',
      url: img.url,
      mediaKind: img.kind === 'gif' ? 'gif' : 'image',
      ...(img.caption ? { caption: img.caption } : {}),
    };
    if (formattingDepth > 0) deferredImages.push(piece);
    else pieces.push(piece);
    return piece;
  }

  function flushDeferredImages() {
    if (formattingDepth !== 0 || !deferredImages.length) return;
    for (const imgPiece of deferredImages) pieces.push(imgPiece);
    deferredImages.length = 0;
  }

  function shouldSuppressPrivateLink(node, resolvedLink) {
    if (!isPrivateSource || !resolvedLink) return false;
    const key = canonicalImageKey(resolvedLink);
    if (privateImageUrlKeys && privateImageUrlKeys.has(key)) return true;
    if (nodeHasDescendantImageTag(node)) {
      try {
        if (imagePathnameRe.test(new URL(resolvedLink).pathname)) return true;
      } catch { /* ignore */ }
    }
    return false;
  }

  function trimLeadingRange(startIdx) {
    let idx = startIdx;
    while (idx < pieces.length) {
      const p = pieces[idx];
      if (!p || p.kind === 'sep') { pieces[idx] = null; idx++; continue; }
      if (p.kind === 'src') {
        const trimmed = p.text.trimStart();
        if (!trimmed) { pieces[idx] = null; idx++; continue; }
        pieces[idx] = { ...p, text: trimmed };
        break;
      }
      break;
    }
    return idx;
  }

  function trimTrailingRange(minIdx) {
    while (pieces.length > minIdx) {
      const p = pieces[pieces.length - 1];
      if (!p || p.kind === 'sep') { pieces.pop(); continue; }
      if (p.kind === 'src') {
        const trimmed = p.text.trimEnd();
        if (!trimmed) { pieces.pop(); continue; }
        pieces[pieces.length - 1] = { ...p, text: trimmed };
        break;
      }
      break;
    }
  }

  function pushSep(text, linePrefix, markdownOnly = false) {
    pushPiece({ kind: 'sep', text, linePrefix }, markdownOnly);
  }

  function markRangeMarkdownOnly(start, end) {
    for (let idx = start; idx < end && idx < pieces.length; idx++) {
      if (pieces[idx] && pieces[idx].kind !== 'img') {
        pieces[idx].markdownOnly = true;
      }
    }
  }

  function emit(node, linePrefix, { markdownOnly = false, figureState = null } = {}) {
    if (typeof node === 'string') {
      const text = node.replace(/\s+/gu, ' ');
      if (!text) return { visible: false, blockVisible: false, hasImage: false, firstIdx: pieces.length };
      const idx = pieces.length;
      pushPiece({ kind: 'src', text }, markdownOnly);
      const vis = text.trim().length > 0;
      return { visible: vis, blockVisible: vis && !markdownOnly, hasImage: false, firstIdx: idx };
    }
    const { tag, children, attrs } = node;
    if (tag === 'head' || tag === 'title') return { visible: false, blockVisible: false, hasImage: false, firstIdx: pieces.length };
    if (tag === 'br') {
      const idx = pieces.length;
      pushSep('\n', linePrefix, markdownOnly);
      return { visible: false, blockVisible: false, hasImage: false, firstIdx: idx };
    }
    if (includeImages && !markdownOnly && tag === 'img') {
      const idx = pieces.length;
      if (!canAttemptImage()) return { visible: false, blockVisible: false, hasImage: false, firstIdx: idx };
      imageChecks += 1;
      const cap = figureState && !figureState.attachedImg ? figureState.caption : '';
      const img = extractArticleImage(attrs, url, [], cap);
      const emitted = img ? pushImage(img) : null;
      if (emitted) {
        if (figureState && !figureState.attachedImg) figureState.attachedImg = emitted;
        return { visible: false, blockVisible: false, hasImage: true, firstIdx: idx };
      }
      return { visible: false, blockVisible: false, hasImage: false, firstIdx: idx };
    }
    if (includeImages && !markdownOnly && tag === 'picture') {
      const idx = pieces.length;
      if (!canAttemptImage()) return { visible: false, blockVisible: false, hasImage: false, firstIdx: idx };
      imageChecks += 1;
      const cap = figureState && !figureState.attachedImg ? figureState.caption : '';
      const img = extractPictureImage(node, url, cap);
      const emitted = img ? pushImage(img) : null;
      if (emitted) {
        if (figureState && !figureState.attachedImg) figureState.attachedImg = emitted;
        return { visible: false, blockVisible: false, hasImage: true, firstIdx: idx };
      }
      return { visible: false, blockVisible: false, hasImage: false, firstIdx: idx };
    }
    const openAtCutoff = cutoffSet.has(node);

    if (tag === 'pre') {
      const code = extractCodeText(node).trimEnd();
      const fence = fenceFor(code, 3);
      const firstIdx = pieces.length;
      pushSep('\n\n', linePrefix, markdownOnly);
      pushPiece({ kind: 'syn', md: fence }, markdownOnly);
      pushSep('\n', linePrefix, markdownOnly);
      if (code) pushPiece({ kind: 'pre', text: code, linePrefix }, markdownOnly);
      if (!openAtCutoff) {
        pushSep('\n', linePrefix, markdownOnly);
        pushPiece({ kind: 'syn', md: fence }, markdownOnly);
        pushSep('\n\n', linePrefix, markdownOnly);
      }
      return { visible: true, blockVisible: !markdownOnly, hasImage: false, firstIdx };
    }
    if (tag === 'code') {
      const code = extractCodeText(node).trimEnd().replace(/\n/g, ' ');
      if (!preserveLinks && !code.trim()) return { visible: false, blockVisible: false, hasImage: false, firstIdx: pieces.length };
      const idx = pieces.length;
      pushPiece({ kind: 'code', text: code }, markdownOnly);
      return { visible: true, blockVisible: !markdownOnly, hasImage: false, firstIdx: idx };
    }
    if (tag === 'ul' || tag === 'ol') {
      const liNodes = children.filter(n => n.tag === 'li');
      const firstIdx = pieces.length;
      pushSep('\n\n', linePrefix, markdownOnly);
      let visible = false;
      let blockVisible = false;
      let hasImage = false;
      let emittedBlockItems = 0;
      for (let i = 0; i < liNodes.length; i++) {
        const li = liNodes[i];
        const marker = tag === 'ul' ? '- ' : `${i + 1}. `;
        const sepIdx = i > 0 ? pieces.length : -1;
        if (i > 0) pushSep('\n', linePrefix, markdownOnly);
        const markerIdx = pieces.length;
        pushPiece({ kind: 'syn', md: marker }, markdownOnly);
        const liStart = pieces.length;
        const liOpen = cutoffSet.has(li);
        const childPrefix = linePrefix + ' '.repeat(marker.length);
        let liFirst = liStart;
        let liSetFirst = false;
        let liVisible = false;
        let liBlockVisible = false;
        let liHasImage = false;
        formattingDepth += 1;
        for (const child of li.children) {
          const res = emit(child, childPrefix, { markdownOnly, figureState });
          if (res.visible) liVisible = true;
          if (res.blockVisible) liBlockVisible = true;
          if (res.hasImage) liHasImage = true;
          if (!liSetFirst && res.firstIdx < pieces.length) { liFirst = res.firstIdx; liSetFirst = true; }
        }
        trimLeadingRange(liFirst);
        if (!liOpen) trimTrailingRange(liStart);
        formattingDepth -= 1;

        if (!liVisible && liHasImage) {
          if (sepIdx >= 0) pieces[sepIdx] = null;
          pieces[markerIdx] = null;
        } else {
          visible = true;
          if (liBlockVisible) {
            blockVisible = true;
            emittedBlockItems += 1;
          } else {
            if (sepIdx >= 0 && pieces[sepIdx]) pieces[sepIdx].markdownOnly = true;
            if (pieces[markerIdx]) pieces[markerIdx].markdownOnly = true;
          }
        }
        if (liHasImage) hasImage = true;
        if (formattingDepth === 0 && deferredImages.length) {
          flushDeferredImages();
        }
      }
      if (!visible && !hasImage) {
        pieces.length = firstIdx;
        return { visible: false, blockVisible: false, hasImage: false, firstIdx };
      }
      if (!blockVisible && pieces[firstIdx]) pieces[firstIdx].markdownOnly = true;
      if (!openAtCutoff) pushSep('\n\n', linePrefix, markdownOnly || !blockVisible);
      return { visible, blockVisible: emittedBlockItems > 0 && !markdownOnly, hasImage, firstIdx };
    }

    const isOwnFigure = includeImages && !markdownOnly && tag === 'figure';
    const nextFigureState = isOwnFigure
      ? { caption: findFigureCaption(node), attachedImg: null, captionRanges: [] }
      : figureState;

    const startIdx = pieces.length;
    const isHeading = /^h[1-6]$/.test(tag);
    const isBlockquote = tag === 'blockquote';
    const isEm = tag === 'em' || tag === 'i';
    const isStrong = tag === 'strong' || tag === 'b';
    const rawLink = (tag === 'a' && preserveLinks) ? resolveHttpUrl(attrs?.href, url) : null;
    const link = (rawLink && !shouldSuppressPrivateLink(node, rawLink)) ? rawLink : null;
    const isTableCell = preserveLinks && (tag === 'td' || tag === 'th');
    const isBlock = !isHeading && !isBlockquote && !isEm && !isStrong && tag !== 'a'
      && (blocks.has(tag) || (preserveLinks && displayOnlyBlocks.has(tag)));
    const isFormattingWrapper = isHeading || isBlockquote || isEm || isStrong || Boolean(link);

    let openSepIdx = -1;
    let openSynIdx = -1;
    if (isHeading || isBlockquote || isBlock) {
      openSepIdx = pieces.length;
      pushSep('\n\n', linePrefix, markdownOnly);
    }
    if (isFormattingWrapper) {
      openSynIdx = pieces.length;
      pieces.push(null); // Reserve O(1) slot for opening syntax token
      formattingDepth += 1;
    }

    const innerStart = pieces.length;
    const childPrefix = isBlockquote ? `${linePrefix}> ` : linePrefix;
    let visible = false;
    let blockVisible = false;
    let nonCaptionBlockVisible = false;
    let captionBlockVisible = false;
    let hasImage = false;
    let firstChildIdx = innerStart;
    let hasFirst = false;
    for (const child of children) {
      const isDirectFigcaption = Boolean(isOwnFigure && typeof child !== 'string' && child.tag === 'figcaption');
      const childStart = pieces.length;
      const res = emit(child, childPrefix, {
        markdownOnly,
        figureState: nextFigureState,
      });
      const childEnd = pieces.length;
      if (isDirectFigcaption && childEnd > childStart) {
        nextFigureState.captionRanges.push([childStart, childEnd]);
      }
      if (res.visible) visible = true;
      if (res.blockVisible) {
        blockVisible = true;
        if (isDirectFigcaption) captionBlockVisible = true;
        else nonCaptionBlockVisible = true;
      }
      if (res.hasImage) hasImage = true;
      if (!hasFirst && res.firstIdx < pieces.length) { firstChildIdx = res.firstIdx; hasFirst = true; }
    }

    if (isOwnFigure) {
      if (nextFigureState.attachedImg && nextFigureState.captionRanges.length) {
        if (!nextFigureState.attachedImg.caption && nextFigureState.caption) {
          nextFigureState.attachedImg.caption = nextFigureState.caption;
        }
        for (const [cStart, cEnd] of nextFigureState.captionRanges) {
          markRangeMarkdownOnly(cStart, cEnd);
        }
        blockVisible = nonCaptionBlockVisible;
      } else {
        blockVisible = nonCaptionBlockVisible || captionBlockVisible;
      }
    }

    if (!visible && !hasImage) {
      if (isFormattingWrapper) formattingDepth -= 1;
      pieces.length = startIdx;
      return { visible: false, blockVisible: false, hasImage: false, firstIdx: startIdx };
    }
    if (!visible && hasImage) {
      // Image-only wrapper (e.g. <a href="..."><img/></a> or <p><img/></p>): drop empty text delimiters, keep image pieces.
      if (openSepIdx >= 0) pieces[openSepIdx] = null;
      if (isFormattingWrapper) {
        formattingDepth -= 1;
        flushDeferredImages();
      }
      return { visible: false, blockVisible: false, hasImage: true, firstIdx: firstChildIdx };
    }

    if (isHeading || isBlockquote || isBlock) {
      trimLeadingRange(firstChildIdx);
      if (!openAtCutoff) trimTrailingRange(innerStart);
    } else if (isEm || isStrong || link) {
      trimLeadingRange(firstChildIdx);
      trimTrailingRange(innerStart);
    }

    const synMarkdownOnly = markdownOnly || !blockVisible;
    if (openSepIdx >= 0 && synMarkdownOnly && pieces[openSepIdx]) {
      pieces[openSepIdx].markdownOnly = true;
    }

    const finishFormatting = (firstIdx) => {
      if (isFormattingWrapper) {
        formattingDepth -= 1;
        flushDeferredImages();
      }
      return { visible: true, blockVisible: blockVisible && !markdownOnly, hasImage, firstIdx };
    };

    if (isHeading) {
      pieces[openSynIdx] = { kind: 'syn', md: `${'#'.repeat(Number(tag[1]))} `, ...(synMarkdownOnly ? { markdownOnly: true } : {}) };
      if (!openAtCutoff) pushSep('\n\n', linePrefix, synMarkdownOnly);
      return finishFormatting(openSepIdx);
    }
    if (isBlockquote) {
      pieces[openSynIdx] = { kind: 'syn', md: '> ', ...(synMarkdownOnly ? { markdownOnly: true } : {}) };
      if (!openAtCutoff) pushSep('\n\n', linePrefix, synMarkdownOnly);
      return finishFormatting(openSepIdx);
    }
    if (isEm) {
      pieces[openSynIdx] = { kind: 'syn', md: '*', ...(synMarkdownOnly ? { markdownOnly: true } : {}) };
      if (!openAtCutoff) pushPiece({ kind: 'syn', md: '*' }, synMarkdownOnly);
      return finishFormatting(openSynIdx);
    }
    if (isStrong) {
      pieces[openSynIdx] = { kind: 'syn', md: '**', ...(synMarkdownOnly ? { markdownOnly: true } : {}) };
      if (!openAtCutoff) pushPiece({ kind: 'syn', md: '**' }, synMarkdownOnly);
      return finishFormatting(openSynIdx);
    }
    if (link) {
      pieces[openSynIdx] = { kind: 'syn', md: '[', ...(synMarkdownOnly ? { markdownOnly: true } : {}) };
      pushPiece({ kind: 'syn', md: `](<${link.replace(/[<>]/g, encodeURIComponent)}>)` }, synMarkdownOnly);
      return finishFormatting(openSynIdx);
    }
    if (isTableCell && !openAtCutoff) {
      pushSep(' ', linePrefix, synMarkdownOnly);
      return { visible: true, blockVisible: blockVisible && !markdownOnly, hasImage, firstIdx: firstChildIdx };
    }
    if (isBlock) {
      if (!openAtCutoff) pushSep('\n\n', linePrefix, synMarkdownOnly);
      return { visible: true, blockVisible: blockVisible && !markdownOnly, hasImage, firstIdx: openSepIdx };
    }
    return { visible: true, blockVisible: blockVisible && !markdownOnly, hasImage, firstIdx: firstChildIdx };
  }

  emit(rootNode, '');
  formattingDepth = 0;
  flushDeferredImages();
  const compact = [];
  for (const p of pieces) if (p) compact.push(p);
  return compact;
}

/**
 * On source truncation (2 MiB, 30k tags, unclosed comment/raw/rcdata/skip/hidden tag), rewind backwards
 * across all non-whitespace content ignoring `'syn'` syntax until a surviving rendered separator or space.
 */
function rewindTrailingTokenInPieces(pieces) {
  const out = pieces.slice();
  for (let i = out.length - 1; i >= 0; i--) {
    const p = out[i];
    if (p.kind === 'syn') {
      out.splice(i, 1);
      continue;
    }
    if (p.kind === 'sep') return out;
    const text = p.text;
    let end = text.length;
    if (end > 0 && /\s/u.test(text[end - 1])) return out;
    while (end > 0 && !/\s/u.test(text[end - 1])) end--;
    if (end > 0) {
      out[i] = { ...p, text: text.slice(0, end) };
      return out;
    }
    out.splice(i, 1);
  }
  return [];
}

/**
 * Redact URLs/credentials over the exact logical text stream (`src`/`code`/`pre`/`sep`, excluding `'syn'` syntax)
 * while keeping surviving `'sep'` placeholders intact even when an inner block becomes empty after redaction.
 */
function redactPrivatePieces(pieces) {
  const logical = [];
  for (const p of pieces) {
    if (p.kind !== 'syn') logical.push(p);
  }
  const joined = logical.map(p => p.text).join('');
  if (!joined) return [];
  const budget = createRedactionBudget();
  const mask = redactPrivateTextMask(joined, budget);

  const out = [];
  let offset = 0;
  let lastKeptContentIdx = -1;
  for (const p of pieces) {
    if (p.kind === 'syn') {
      out.push(p);
      continue;
    }
    const len = p.text.length;
    if (p.kind === 'sep') {
      let anyKept = false;
      for (let k = 0; k < len; k++) {
        if (mask[offset + k]) { anyKept = true; break; }
      }
      offset += len;
      if (anyKept) out.push(p);
      continue;
    }
    let allKept = true;
    let anyKept = false;
    for (let k = 0; k < len; k++) {
      if (mask[offset + k]) anyKept = true;
      else allKept = false;
    }
    if (allKept) {
      out.push(p);
      lastKeptContentIdx = out.length - 1;
    } else if (anyKept) {
      let rebuilt = '';
      for (let k = 0; k < len; k++) {
        if (mask[offset + k]) rebuilt += p.text[k];
      }
      if (rebuilt) {
        out.push({ ...p, text: rebuilt });
        lastKeptContentIdx = out.length - 1;
      }
    }
    offset += len;
  }
  if (lastKeptContentIdx === -1) return [];
  if (budget.exhausted) out.length = lastKeptContentIdx + 1;
  return out;
}

/**
 * Bounded O(maxChars) line-by-line piece formatter:
 * - Expands `linePrefix` incrementally per line ONLY as output budget is consumed (never allocating unbounded
 *   intermediate strings for deeply nested `<blockquote>` or multiline `<pre>`).
 * - Buffers trailing whitespace in `pendingWs` so outer `.trim()` semantics and `exceeded` detection match
 *   `fullRendered.trim().slice(0, maxChars)` and `fullRendered.trim().length > maxChars` exactly.
 */
function formatBoundedPieces(pieces, { maxChars = 40_000, wordBoundary = false } = {}) {
  let out = '';
  let pendingWs = '';
  let lastSafeLen = 0;
  let exceeded = false;

  const appendRaw = (chunk, { isWs = false, canBreakInside = false } = {}) => {
    if (!chunk || exceeded) return;
    if (!out && !pendingWs) {
      const trimmed = chunk.trimStart();
      if (!trimmed) return;
      chunk = trimmed;
      isWs = false;
    }
    if (isWs) {
      if (out.length + pendingWs.length <= maxChars) pendingWs += chunk;
      return;
    }
    // Separate leading/trailing whitespace when flushing non-empty content so trailing spaces at EOF never trigger `exceeded`.
    let leadEnd = 0;
    while (leadEnd < chunk.length && /\s/u.test(chunk[leadEnd])) leadEnd++;
    if (leadEnd === chunk.length) {
      if (out.length + pendingWs.length <= maxChars) pendingWs += chunk;
      return;
    }
    let trailStart = chunk.length;
    while (trailStart > leadEnd && /\s/u.test(chunk[trailStart - 1])) trailStart--;
    const leadWs = pendingWs + chunk.slice(0, leadEnd);
    const core = chunk.slice(leadEnd, trailStart);
    const trailWs = chunk.slice(trailStart);
    pendingWs = '';

    if (out.length + leadWs.length + core.length <= maxChars) {
      if (leadWs) {
        out += leadWs;
        lastSafeLen = out.length;
      }
      out += core;
      if (canBreakInside && /\s/u.test(core)) {
        let ws = core.length - 1;
        while (ws >= 0 && !/\s/u.test(core[ws])) ws--;
        if (ws >= 0) lastSafeLen = out.length - core.length + ws + 1;
      }
      if (trailWs) {
        if (out.length + trailWs.length <= maxChars) pendingWs = trailWs;
        else pendingWs = trailWs.slice(0, Math.max(0, maxChars - out.length + 1));
      }
      return;
    }

    exceeded = true;
    const remaining = maxChars - out.length;
    if (remaining <= 0) return;
    const combined = leadWs + core;
    if (!wordBoundary) {
      out += combined.slice(0, remaining);
      return;
    }
    if (leadWs.length <= remaining) {
      out += leadWs;
      lastSafeLen = out.length;
      const coreBudget = maxChars - out.length;
      if (coreBudget > 0 && canBreakInside) {
        const slice = core.slice(0, coreBudget);
        let ws = slice.length - 1;
        while (ws >= 0 && !/\s/u.test(slice[ws])) ws--;
        if (ws >= 0) {
          out += slice.slice(0, ws + 1);
          lastSafeLen = out.length;
        }
      }
    }
  };

  const appendLinesWithPrefix = (text, prefix, { isSep = false } = {}) => {
    let pos = 0;
    while (pos < text.length && !exceeded) {
      const nl = text.indexOf('\n', pos);
      if (nl === -1) {
        appendRaw(text.slice(pos), { isWs: isSep, canBreakInside: !isSep });
        break;
      }
      if (nl > pos) appendRaw(text.slice(pos, nl), { isWs: isSep, canBreakInside: !isSep });
      appendRaw('\n', { isWs: true });
      if (prefix) appendRaw(prefix, { isWs: !prefix.trim(), canBreakInside: false });
      pos = nl + 1;
    }
  };

  for (const p of pieces) {
    if (exceeded) break;
    if (p.kind === 'src') {
      appendRaw(escapeMd(p.text), { canBreakInside: true });
    } else if (p.kind === 'syn') {
      appendRaw(p.md, { canBreakInside: false });
    } else if (p.kind === 'code') {
      const fence = fenceFor(p.text, 1);
      appendRaw(`${fence} ${p.text} ${fence}`, { canBreakInside: false });
    } else if (p.kind === 'sep') {
      if (p.linePrefix && p.text.includes('\n')) appendLinesWithPrefix(p.text, p.linePrefix, { isSep: true });
      else appendRaw(p.text, { isWs: true });
    } else if (p.kind === 'pre') {
      if (p.linePrefix && p.text.includes('\n')) appendLinesWithPrefix(p.text, p.linePrefix, { isSep: false });
      else appendRaw(p.text, { canBreakInside: true });
    }
  }

  const text = wordBoundary
    ? (exceeded ? out.slice(0, lastSafeLen) : out).trim()
    : out;
  return { text, exceeded };
}

/**
 * Split display pieces into ordered interleaved prose & inline-image blocks while sharing
 * the same 40,000-char text budget. Skips `markdownOnly` pieces (e.g. `<figcaption>` already
 * attached to its image block) so captions never print twice in the rich reader.
 */
function formatArticleBlocks(pieces, { maxChars = 40_000 } = {}) {
  const outBlocks = [];
  const media = [];
  let pending = [];
  let remaining = maxChars;
  let budgetExhausted = false;

  const flushPending = () => {
    if (!pending.length || remaining <= 0) {
      pending = [];
      return;
    }
    const formatted = formatBoundedPieces(pending, { maxChars: remaining, wordBoundary: false });
    pending = [];
    const md = formatted.text.trim();
    if (md) {
      outBlocks.push({ type: 'markdown', markdown: md });
      remaining = Math.max(0, remaining - md.length);
    }
    if (formatted.exceeded || remaining <= 0) {
      budgetExhausted = true;
    }
  };

  for (const p of pieces) {
    if (budgetExhausted) break;
    if (p.markdownOnly) continue;
    if (p.kind === 'img') {
      flushPending();
      if (budgetExhausted) break;
      const imgBlock = {
        type: 'image',
        url: p.url,
        kind: p.mediaKind === 'gif' ? 'gif' : 'image',
        ...(p.caption ? { caption: p.caption } : {}),
      };
      outBlocks.push(imgBlock);
      media.push({
        url: imgBlock.url,
        kind: imgBlock.kind,
        ...(imgBlock.caption ? { caption: imgBlock.caption } : {}),
      });
      continue;
    }
    pending.push(p);
  }
  if (!budgetExhausted) flushPending();
  return { blocks: outBlocks, media };
}

function renderPrivateAiMarkdown(best, openStack, bestWasTruncated, maxChars = 40_000) {
  const cutoffSet = bestWasTruncated ? new Set(openStack) : new Set();
  let pieces = renderPieces(best, { cutoffSet, preserveLinks: false });
  if (bestWasTruncated) pieces = rewindTrailingTokenInPieces(pieces);
  pieces = redactPrivatePieces(pieces);
  return formatBoundedPieces(pieces, { maxChars, wordBoundary: true }).text;
}

function tree(html, scanMeta) {
  const root = { tag: 'root', attrs: {}, children: [] };
  const stack = [root];
  for (const token of scanMarkup(html, { rawTags, rcdataTags, skipTags, meta: scanMeta })) {
    if (token.type !== 'tag') {
      if (!stack.at(-1).hidden) {
        stack.at(-1).children.push(token.type === 'cdata' ? token.text : decodeEntities(token.text));
      }
      continue;
    }
    const { name: tag, closing: close, attrsText, selfClosing } = token;
    if (close) {
      const at = stack.findLastIndex(n => n.tag === tag);
      if (at > 0) stack.length = at;
      continue;
    }
    if ((tag === 'p' || blocks.has(tag)) && stack.at(-1).tag === 'p') stack.pop();
    if (tag === 'li' && stack.at(-1).tag === 'li') stack.pop();
    const attrs = parseAttributesLinear(attrsText);
    const hidden = stack.at(-1).hidden || discard.has(tag) || attrs['aria-hidden'] === 'true' ||
      Object.hasOwn(attrs, 'hidden') || noise.test(`${attrs.id ?? ''} ${attrs.class ?? ''}`);
    const node = { tag, attrs, hidden, children: [] };
    if (!hidden) stack.at(-1).children.push(node);
    if (!voidTags.has(tag) && !selfClosing) {
      if (stack.length >= 128) throw new Error('Article nesting exceeds limit');
      stack.push(node);
    }
  }
  return { root, openStack: stack };
}

function plain(node) {
  return typeof node === 'string' ? node : node.children.map(plain).join('') + (blocks.has(node.tag) ? '\n' : '');
}

function plainVisible(node) {
  if (typeof node === 'string') return node;
  if (node.tag === 'head' || node.tag === 'title') return '';
  return node.children.map(plainVisible).join('') + (blocks.has(node.tag) ? '\n' : '');
}

/** Also applied to pre-fix cached Markdown. Don't mistake articles about security for interstitials. */
export function isSecurityInterstitial(text) {
  if (typeof text !== 'string' || !text || text.length > 1500) return false;
  const compact = text.replace(/\s+/gu, '');
  return (/正在进行安全检测|正在进行安全验证/.test(compact) && /系统正在检测当前网络环境|为保障您的访问安全/.test(compact))
    || /checking your browser before accessing|performing security verification|verifying you are human\. This may take/i.test(text);
}

/** Plain text from a listing, not HTML or authored Markdown. The feed caps excerpts at 1,000 characters. */
export function flashArticle(item, clusterId) {
  const markdown = escapeMd(item.summaryExcerpt);
  const truncated = item.summaryExcerpt.length >= 1000;
  return { ...extractCleanArticle(null, item.url, item.title), clusterId, itemId: item.id,
    summaryExcerpt: item.summaryExcerpt, markdown, blocks: [{ type: 'markdown', markdown }],
    quality: truncated ? 'partial' : 'full', truncated };
}

export function extractCleanArticle(html, sourceUrl, fallbackTitle = '', { isPrivateSource = false } = {}) {
  const url = resolveHttpUrl(sourceUrl);
  const base = {
    title: fallbackTitle,
    url,
    sourceUrl: url,
    markdown: '',
    aiMarkdown: '',
    blocks: [],
    media: [],
    leadMedia: [],
    extractorVersion: ARTICLE_EXTRACTOR_VERSION,
    truncated: false,
  };
  if (url) {
    const { hostname, pathname } = new URL(url);
    if (['s.weibo.com', 'top.baidu.com', 'search.bilibili.com'].includes(hostname) ||
        ((hostname === 'toutiao.com' || hostname.endsWith('.toutiao.com')) && /^\/(?:trending|hot-event)(?:\/|$)/.test(pathname))) {
      return { ...base, quality: 'search_only' };
    }
  }
  if (!html) return { ...base, quality: 'blocked' };
  const scanMeta = { truncated: false };
  const { root, openStack } = tree(html, scanMeta);
  let best = root, bestScore = -1, title = '', heading = '';
  function measure(node) {
    if (typeof node === 'string') return [normalize(node).length, 0];
    if (node.tag === 'title') { title ||= normalize(plain(node)); return [0, 0]; }
    if (node.tag === 'head') { node.children.filter(n => n.tag === 'title').forEach(measure); return [0, 0]; }
    if (node.tag === 'h1') heading ||= normalize(plain(node));
    let chars = 0, links = 0;
    for (const child of node.children) { const [c, l] = measure(child); chars += c; links += l; }
    if (node.tag === 'a') links = chars;
    const score = (chars - 0.9 * links) * (chars >= 140 && ['article', 'main'].includes(node.tag) ? 2 : 1);
    if (container.has(node.tag) && score > bestScore) { best = node; bestScore = score; }
    return [chars, links];
  }
  measure(root);
  const text = normalize(plain(best));
  const wall = /(?:sign in|log in|subscribe) to (?:read|continue|view)|登录后(?:查看|阅读|继续)|请先登录|verify you are human|access denied|captcha/i;
  const blockedTitle = wall.test(title) || (wall.test(text) && text.length < 500) || isSecurityInterstitial(text);
  const displayPieces = blockedTitle
    ? []
    : renderPieces(best, { url, preserveLinks: true, includeImages: !isPrivateSource, isPrivateSource });
  const display = blockedTitle
    ? { text: '', exceeded: false }
    : formatBoundedPieces(displayPieces, { maxChars: 40_000, wordBoundary: false });
  const { blocks: articleBlocks, media: articleMedia } = blockedTitle
    ? { blocks: [], media: [] }
    : formatArticleBlocks(displayPieces, { maxChars: 40_000 });
  const hiddenOpenAtEof = openStack.some(n => n.hidden || n.tag === 'head' || n.tag === 'title');
  const sourceTruncated = scanMeta.truncated || hiddenOpenAtEof;
  const bestWasTruncated = sourceTruncated && openStack.includes(best);
  const truncated = !blockedTitle && (display.exceeded || sourceTruncated);
  const rendered = display.text;
  const aiMarkdown = blockedTitle ? '' : renderPrivateAiMarkdown(best, openStack, bestWasTruncated, 40_000);
  const hasVisibleBody = Boolean(rendered) || articleMedia.length > 0;
  const quality = blockedTitle || !hasVisibleBody ? 'blocked' : text.length < 140 || wall.test(text) ? 'partial' : 'full';
  // Suppress fetched-page OG/Twitter lead media for private sources and pages classified `blocked` (e.g. form-only login walls).
  const leadMedia = (isPrivateSource || quality === 'blocked') ? [] : extractHeadLeadMedia(root, url);
  return {
    ...base,
    title: (title || heading || fallbackTitle).slice(0, 500),
    markdown: quality === 'blocked' ? '' : rendered,
    blocks: quality === 'blocked' ? [] : articleBlocks,
    media: quality === 'blocked' ? [] : articleMedia,
    leadMedia,
    truncated,
    aiMarkdown,
    quality,
  };
}
