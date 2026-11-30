import { cleanText, decodeEntities, normalizeMedia, parseAttributesLinear, resolveHttpUrl, scanMarkup } from './rss-parser.js';
import { createRedactionBudget, redactPrivateTextMask } from './private-redactor.js';

export const ARTICLE_EXTRACTOR_VERSION = 8;

const MAX_ARTICLE_IMAGES = 16;
const MAX_SRCSET_CANDIDATES = 24;
const discard = new Set('script style noscript svg nav header footer aside form iframe template button noembed noframes xmp textarea'.split(' '));
const rawTags = new Set(['script', 'style', 'iframe', 'noembed', 'noframes', 'xmp', 'textarea']);
const rcdataTags = new Set(['title']);
const skipTags = new Set(['template', 'noscript']);
const voidTags = new Set('area base br col embed hr img input link meta param source track wbr'.split(' '));
const noise = /(?:^|[\s_-])(?:ad|ads|advert(?:isement|ising)?|sidebar|cookie(?:-banner)?|related-posts|social-share|newsletter|breadcrumbs)(?=$|[\s_-])/i;
const imgNoise = /\b(?:avatar|icon|logo|emoji|badge|tracker|pixel|spacer|spinner|placeholder)s?\b/i;
const placeholderImgPath = /(?:^|\/)(?:blank|spacer|pixel|transparent|loading|placeholder|1x1)\.(?:gif|png|jpe?g|webp)$/i;
const container = new Set(['article', 'main', 'section', 'div', 'body', 'root']);
const blocks = new Set('p div section article main figure figcaption h1 h2 h3 h4 h5 h6 ul ol li pre blockquote table tr br'.split(' '));
const normalize = text => text.replace(/\s+/gu, ' ').trim();
const escapeMd = text => text.replace(/[\\`*_{}\[\]<>#!|~]/g, '\\$&').replace(/^([0-9]+)\.(?= )/gm, '$1\\.').replace(/^[-+=](?= )/gm, '\\$&');

function parsePixelDim(raw) {
  if (raw == null) return null;
  const m = /^\s*(\d+(?:\.\d+)?)\s*(?:px)?\s*$/i.exec(String(raw));
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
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
  const len = s.length;
  while (i < len && candidates.length < MAX_SRCSET_CANDIDATES) {
    while (i < len && (s[i] === ',' || /\s/.test(s[i]))) i++;
    if (i >= len) break;
    const urlStart = i;
    while (i < len && !/\s/.test(s[i])) i++;
    let rawUrl = s.slice(urlStart, i);
    let descriptor = '';
    if (rawUrl.endsWith(',')) {
      rawUrl = rawUrl.replace(/,+$/, '');
    } else {
      while (i < len && /\s/.test(s[i])) i++;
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
    const wMatch = /^(\d+)w$/i.exec(descriptor);
    const xMatch = /^(\d+(?:\.\d+)?)x$/i.exec(descriptor);
    if (wMatch) width = Number(wMatch[1]);
    else if (xMatch) density = Number(xMatch[1]);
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
  const styleWidth = /\bwidth\s*:\s*(\d+(?:\.\d+)?)\s*px/i.exec(attrs?.style ?? '')?.[1];
  const styleHeight = /\bheight\s*:\s*(\d+(?:\.\d+)?)\s*px/i.exec(attrs?.style ?? '')?.[1];
  const w = parsePixelDim(attrs?.width ?? styleWidth);
  const h = parsePixelDim(attrs?.height ?? styleHeight);
  return (w !== null && w > 0 && w <= 40) || (h !== null && h > 0 && h <= 40);
}

function extractArticleImage(imgAttrs, baseUrl, extraSourceUrls = [], captionOverride = '') {
  if (!imgAttrs) return null;
  if (imgAttrs.role === 'presentation' || imgAttrs.role === 'none') return null;
  if (imgNoise.test(`${imgAttrs.class ?? ''} ${imgAttrs.id ?? ''} ${imgAttrs.alt ?? ''}`)) return null;
  if (isTinyDecorativeDim(imgAttrs)) return null;

  const rawCandidates = [
    imgAttrs['data-origin'],
    imgAttrs['data-original'],
    imgAttrs['data-src'],
    imgAttrs['data-lazy-src'],
    imgAttrs['data-actualsrc'],
    imgAttrs['data-hi-res-src'],
    imgAttrs['data-url'],
    pickBestSrcsetUrl(imgAttrs['data-srcset'], baseUrl),
    pickBestSrcsetUrl(imgAttrs.srcset, baseUrl),
    imgAttrs.src,
    ...extraSourceUrls,
  ];
  const animated = /^(?:1|true)$/i.test(imgAttrs['data-animated'] ?? '');
  for (const cand of rawCandidates) {
    if (typeof cand !== 'string' || !cand.trim()) continue;
    const trimmed = cand.trim();
    if (trimmed.startsWith('data:') || trimmed.startsWith('blob:')) continue;
    const normalized = normalizeMedia([{
      url: trimmed,
      alt: captionOverride || imgAttrs.alt,
      width: imgAttrs.width,
      height: imgAttrs.height,
      animated,
    }], baseUrl, 1);
    if (!normalized.length) continue;
    const hit = normalized[0];
    try {
      const parsed = new URL(hit.url);
      if (placeholderImgPath.test(parsed.pathname)) continue;
    } catch { continue; }
    return {
      url: hit.url,
      kind: hit.kind === 'gif' ? 'gif' : 'image',
      ...(hit.alt ? { caption: hit.alt } : {}),
    };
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
    } else if (child.tag === 'source') {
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

function nodeHasExtractableImage(node, baseUrl) {
  if (typeof node === 'string') return false;
  if (node.tag === 'img') return Boolean(extractArticleImage(node.attrs, baseUrl));
  if (node.tag === 'picture') return Boolean(extractPictureImage(node, baseUrl));
  for (const child of node.children) {
    if (nodeHasExtractableImage(child, baseUrl)) return true;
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
function renderPieces(rootNode, { cutoffSet = new Set(), url = null, preserveLinks = false, includeImages = false } = {}) {
  const pieces = [];
  const extractCodeText = preserveLinks ? plain : plainVisible;
  const seenImages = includeImages ? new Set() : null;
  let imageCount = 0;

  function pushPiece(piece, markdownOnly) {
    if (markdownOnly) piece.markdownOnly = true;
    pieces.push(piece);
  }

  function pushImage(img) {
    if (!img || !seenImages || imageCount >= MAX_ARTICLE_IMAGES) return false;
    const key = canonicalImageKey(img.url);
    if (!key || seenImages.has(key)) return false;
    seenImages.add(key);
    imageCount += 1;
    pieces.push({
      kind: 'img',
      url: img.url,
      mediaKind: img.kind === 'gif' ? 'gif' : 'image',
      ...(img.caption ? { caption: img.caption } : {}),
    });
    return true;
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

  function emit(node, linePrefix, { markdownOnly = false, figureCaption = null } = {}) {
    if (typeof node === 'string') {
      const text = node.replace(/\s+/gu, ' ');
      if (!text) return { visible: false, hasImage: false, firstIdx: pieces.length };
      const idx = pieces.length;
      pushPiece({ kind: 'src', text }, markdownOnly);
      return { visible: text.trim().length > 0, hasImage: false, firstIdx: idx };
    }
    const { tag, children, attrs } = node;
    if (tag === 'head' || tag === 'title') return { visible: false, hasImage: false, firstIdx: pieces.length };
    if (tag === 'br') {
      const idx = pieces.length;
      pushSep('\n', linePrefix, markdownOnly);
      return { visible: false, hasImage: false, firstIdx: idx };
    }
    if (includeImages && !markdownOnly && tag === 'img') {
      const idx = pieces.length;
      const cap = figureCaption && !figureCaption.used ? figureCaption.text : '';
      const img = extractArticleImage(attrs, url, [], cap);
      if (img && pushImage(img)) {
        if (figureCaption && cap) figureCaption.used = true;
        return { visible: false, hasImage: true, firstIdx: idx };
      }
      return { visible: false, hasImage: false, firstIdx: idx };
    }
    if (includeImages && !markdownOnly && tag === 'picture') {
      const idx = pieces.length;
      const cap = figureCaption && !figureCaption.used ? figureCaption.text : '';
      const img = extractPictureImage(node, url, cap);
      if (img && pushImage(img)) {
        if (figureCaption && cap) figureCaption.used = true;
        return { visible: false, hasImage: true, firstIdx: idx };
      }
      return { visible: false, hasImage: false, firstIdx: idx };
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
      return { visible: true, hasImage: false, firstIdx };
    }
    if (tag === 'code') {
      const code = extractCodeText(node).trimEnd().replace(/\n/g, ' ');
      if (!preserveLinks && !code.trim()) return { visible: false, hasImage: false, firstIdx: pieces.length };
      const idx = pieces.length;
      pushPiece({ kind: 'code', text: code }, markdownOnly);
      return { visible: true, hasImage: false, firstIdx: idx };
    }
    if (tag === 'ul' || tag === 'ol') {
      const liNodes = children.filter(n => n.tag === 'li');
      const firstIdx = pieces.length;
      pushSep('\n\n', linePrefix, markdownOnly);
      let visible = false;
      let hasImage = false;
      for (let i = 0; i < liNodes.length; i++) {
        const li = liNodes[i];
        const marker = tag === 'ul' ? '- ' : `${i + 1}. `;
        if (i > 0) pushSep('\n', linePrefix, markdownOnly);
        pushPiece({ kind: 'syn', md: marker }, markdownOnly);
        visible = true;
        const liStart = pieces.length;
        const liOpen = cutoffSet.has(li);
        const childPrefix = linePrefix + ' '.repeat(marker.length);
        let liFirst = liStart;
        let liSetFirst = false;
        for (const child of li.children) {
          const res = emit(child, childPrefix, { markdownOnly, figureCaption });
          if (res.hasImage) hasImage = true;
          if (!liSetFirst && res.firstIdx < pieces.length) { liFirst = res.firstIdx; liSetFirst = true; }
        }
        trimLeadingRange(liFirst);
        if (!liOpen) trimTrailingRange(liStart);
      }
      if (!openAtCutoff) pushSep('\n\n', linePrefix, markdownOnly);
      return { visible, hasImage, firstIdx };
    }

    let nextFigureCaption = figureCaption;
    let figureHasImg = false;
    if (includeImages && !markdownOnly && tag === 'figure' && nodeHasExtractableImage(node, url)) {
      figureHasImg = true;
      const capText = findFigureCaption(node);
      if (capText) nextFigureCaption = { text: capText, used: false };
    }
    const childMarkdownOnly = markdownOnly || (tag === 'figcaption' && Boolean(figureCaption?.text));

    const startIdx = pieces.length;
    const isHeading = /^h[1-6]$/.test(tag);
    const isBlockquote = tag === 'blockquote';
    const isEm = tag === 'em' || tag === 'i';
    const isStrong = tag === 'strong' || tag === 'b';
    const link = (tag === 'a' && preserveLinks) ? resolveHttpUrl(attrs?.href, url) : null;
    const isTableCell = preserveLinks && (tag === 'td' || tag === 'th');
    const isBlock = !isHeading && !isBlockquote && !isEm && !isStrong && tag !== 'a' && blocks.has(tag);

    let openSepIdx = -1;
    let openSynIdx = -1;
    if (isHeading || isBlockquote || isBlock) {
      openSepIdx = pieces.length;
      pushSep('\n\n', linePrefix, childMarkdownOnly);
    }
    if (isHeading || isBlockquote || isEm || isStrong || link) {
      openSynIdx = pieces.length;
      pieces.push(null); // Reserve O(1) slot for opening syntax token
    }

    const innerStart = pieces.length;
    const childPrefix = isBlockquote ? `${linePrefix}> ` : linePrefix;
    let visible = false;
    let hasImage = false;
    let firstChildIdx = innerStart;
    let hasFirst = false;
    for (const child of children) {
      const res = emit(child, childPrefix, {
        markdownOnly: childMarkdownOnly,
        figureCaption: figureHasImg ? nextFigureCaption : figureCaption,
      });
      if (res.visible) visible = true;
      if (res.hasImage) hasImage = true;
      if (!hasFirst && res.firstIdx < pieces.length) { firstChildIdx = res.firstIdx; hasFirst = true; }
    }
    if (!visible && !hasImage) {
      pieces.length = startIdx;
      return { visible: false, hasImage: false, firstIdx: startIdx };
    }
    if (!visible && hasImage) {
      // Image-only wrapper (e.g. <a href="..."><img/></a> or <p><img/></p>): drop empty text delimiters, keep image pieces.
      if (openSepIdx >= 0) pieces[openSepIdx] = null;
      return { visible: false, hasImage: true, firstIdx: firstChildIdx };
    }

    if (isHeading || isBlockquote || isBlock) {
      trimLeadingRange(firstChildIdx);
      if (!openAtCutoff) trimTrailingRange(innerStart);
    } else if (isEm || isStrong || link) {
      trimLeadingRange(firstChildIdx);
      trimTrailingRange(innerStart);
    }

    if (isHeading) {
      pieces[openSynIdx] = { kind: 'syn', md: `${'#'.repeat(Number(tag[1]))} `, ...(childMarkdownOnly ? { markdownOnly: true } : {}) };
      if (!openAtCutoff) pushSep('\n\n', linePrefix, childMarkdownOnly);
      return { visible: true, hasImage, firstIdx: openSepIdx };
    }
    if (isBlockquote) {
      pieces[openSynIdx] = { kind: 'syn', md: '> ', ...(childMarkdownOnly ? { markdownOnly: true } : {}) };
      if (!openAtCutoff) pushSep('\n\n', linePrefix, childMarkdownOnly);
      return { visible: true, hasImage, firstIdx: openSepIdx };
    }
    if (isEm) {
      pieces[openSynIdx] = { kind: 'syn', md: '*', ...(childMarkdownOnly ? { markdownOnly: true } : {}) };
      if (!openAtCutoff) pushPiece({ kind: 'syn', md: '*' }, childMarkdownOnly);
      return { visible: true, hasImage, firstIdx: openSynIdx };
    }
    if (isStrong) {
      pieces[openSynIdx] = { kind: 'syn', md: '**', ...(childMarkdownOnly ? { markdownOnly: true } : {}) };
      if (!openAtCutoff) pushPiece({ kind: 'syn', md: '**' }, childMarkdownOnly);
      return { visible: true, hasImage, firstIdx: openSynIdx };
    }
    if (link) {
      pieces[openSynIdx] = { kind: 'syn', md: '[', ...(childMarkdownOnly ? { markdownOnly: true } : {}) };
      pushPiece({ kind: 'syn', md: `](<${link.replace(/[<>]/g, encodeURIComponent)}>)` }, childMarkdownOnly);
      return { visible: true, hasImage, firstIdx: openSynIdx };
    }
    if (isTableCell && !openAtCutoff) {
      pushSep(' ', linePrefix, childMarkdownOnly);
      return { visible: true, hasImage, firstIdx: firstChildIdx };
    }
    if (isBlock) {
      if (!openAtCutoff) pushSep('\n\n', linePrefix, childMarkdownOnly);
      return { visible: true, hasImage, firstIdx: openSepIdx };
    }
    return { visible: true, hasImage, firstIdx: firstChildIdx };
  }

  emit(rootNode, '');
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

export function extractCleanArticle(html, sourceUrl, fallbackTitle = '') {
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
  const blockedTitle = wall.test(title) || (wall.test(text) && text.length < 500);
  const displayPieces = blockedTitle ? [] : renderPieces(best, { url, preserveLinks: true, includeImages: true });
  const display = blockedTitle
    ? { text: '', exceeded: false }
    : formatBoundedPieces(displayPieces, { maxChars: 40_000, wordBoundary: false });
  const { blocks: articleBlocks, media: articleMedia } = blockedTitle
    ? { blocks: [], media: [] }
    : formatArticleBlocks(displayPieces, { maxChars: 40_000 });
  const leadMedia = blockedTitle ? [] : extractHeadLeadMedia(root, url);
  const hiddenOpenAtEof = openStack.some(n => n.hidden || n.tag === 'head' || n.tag === 'title');
  const sourceTruncated = scanMeta.truncated || hiddenOpenAtEof;
  const bestWasTruncated = sourceTruncated && openStack.includes(best);
  const truncated = !blockedTitle && (display.exceeded || sourceTruncated);
  const rendered = display.text;
  const aiMarkdown = blockedTitle ? '' : renderPrivateAiMarkdown(best, openStack, bestWasTruncated, 40_000);
  const hasVisibleBody = Boolean(rendered) || articleMedia.length > 0;
  return {
    ...base,
    title: (title || heading || fallbackTitle).slice(0, 500),
    markdown: blockedTitle ? '' : rendered,
    blocks: articleBlocks,
    media: articleMedia,
    leadMedia,
    truncated,
    aiMarkdown,
    quality: blockedTitle || !hasVisibleBody ? 'blocked' : text.length < 140 || wall.test(text) ? 'partial' : 'full',
  };
}
