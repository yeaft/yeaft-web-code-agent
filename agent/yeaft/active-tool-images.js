import { createHash } from 'node:crypto';
import { makeModelImagePreview, MODEL_IMAGE_TARGET_BASE64_CHARS } from './model-image-preview.js';
import { ProviderContextBudgetError } from './llm/provider-state.js';
import { imageDimensionsFromBase64 } from './image-dimensions.js';
import { estimateContentPartTokens } from './history-window.js';

const RECENT_TOOL_BATCHES = 3;
export const MAX_REQUEST_IMAGES = 5;
const TOOL_IMAGE_BASE64_CHARS = 3 * 1024 * 1024;
// Responses comparisons can reuse an unchanged prefix across batches. Only
// small frames can use the extra space, within the visual and wire caps.
const MULTI_TOOL_IMAGE_BASE64_CHARS = 6 * 1024 * 1024;
// If previewing fails, a single recent original can still be useful. Do not
// combine this exception with other active tool images or bypass the route fitter.
const SINGLE_IMAGE_BASE64_CHARS = 8 * 1024 * 1024;
const MAX_NEW_PREVIEWS_PER_REQUEST = 4;
const imagesIn = message => Array.isArray(message.content) ? message.content : [];
const inlineImage = part => part?.type === 'image' && part.source?.type === 'base64'
  && typeof part.source.data === 'string' && part.source.data.length > 0;
// The largest Claude vision tier charges at most this many 28px patches.
// Use it as an upper estimate across Messages models, including gateway IDs.
const MAX_CLAUDE_IMAGE_TOKENS = 4784;
const MAX_ACTIVE_VISUAL_TOKENS = 24_000;

export function activeToolImageBudget({ imagePolicy, count = imagePolicy?.count ?? MAX_REQUEST_IMAGES,
  contextWindow = Infinity, mediaByteBudget = Infinity } = {}) {
  const visualTokens = imagePolicy ? Math.min(MAX_ACTIVE_VISUAL_TOKENS,
    Math.max(MAX_CLAUDE_IMAGE_TOKENS, Math.floor(contextWindow * 0.15))) : Infinity;
  return {
    count,
    recentBatches: imagePolicy ? Infinity : RECENT_TOOL_BATCHES,
    separateCarry: Boolean(imagePolicy),
    toolImages: imagePolicy?.toolImages ?? true,
    estimate: imagePolicy?.anthropicLimits ? 'anthropic' : imagePolicy ? 'generic' : null,
    bytes: Math.min(mediaByteBudget, TOOL_IMAGE_BASE64_CHARS),
    ...(imagePolicy?.retainComparisonPrefix && count > MAX_REQUEST_IMAGES
      ? { comparisonBytes: Math.min(mediaByteBudget, MULTI_TOOL_IMAGE_BASE64_CHARS) } : {}),
    singleBytes: Math.min(mediaByteBudget, SINGLE_IMAGE_BASE64_CHARS),
    visualTokens,
  };
}

const emptyUsage = () => ({ count: 0, bytes: 0, largeBytes: 0, visualTokens: 0 });
const combined = (a, b) => ({ count: a.count + b.count, bytes: a.bytes + b.bytes,
  largeBytes: a.largeBytes + b.largeBytes, visualTokens: a.visualTokens + b.visualTokens });
const charge = (usage, image) => Object.assign(usage, combined(usage, image));
function limitReached(usage, image, budget, ignoreVisual = false) {
  if (usage.count >= budget.count) return 'count';
  // Account for large originals separately, independent of visit order. A
  // new crop must not consume space reserved for an earlier original. A
  // single oversized fallback still cannot coexist with ANY other image.
  if (usage.count === 0) {
    if (image.bytes > budget.singleBytes) return 'bytes';
  } else if (usage.largeBytes + image.largeBytes > budget.bytes
      || usage.bytes + image.bytes > (budget.comparisonBytes ?? budget.bytes)) return 'bytes';
  if (!ignoreVisual && usage.visualTokens + image.visualTokens > budget.visualTokens) return 'visual_tokens';
  return null;
}

export class ToolImagePrefixBudgetError extends ProviderContextBudgetError {
  constructor(resource) {
    super('older tool images are locked in the signed prefix');
    this.resource = resource;
  }
}

/** A query-local projection. Keep tool IDs, text, documents, uploads and
 * frozen messages intact. Digests describe the actual bytes, not object IDs
 * or paths, so matching also works after a signed snapshot is cloned. */
export function createActiveToolImageProjector({ pathForImage, preview = makeModelImagePreview, provenance } = {}) {
  const keys = new WeakMap();
  const imageCosts = new WeakMap();
  const previews = new Map();
  const imageAnnotations = provenance?.imageAnnotations ?? new WeakSet();
  const previewAnnotations = new WeakSet();
  const previewOrigins = provenance?.previewOrigins ?? new WeakMap();
  const pathFor = provenance?.pathFor ?? new WeakMap();
  // A rollover attaches completed tool evidence to a synthetic user row. Its
  // transport role changes, its origin (and retention budget) does not.
  const toolEvidenceParts = provenance?.toolEvidenceParts ?? new WeakSet();
  const carriedEvidenceParts = provenance?.carriedEvidenceParts ?? new WeakSet();
  const markEvidence = part => { if (inlineImage(part)) toolEvidenceParts.add(part); };
  const copyImageState = (from, to) => {
    if (!inlineImage(to)) return;
    if (toolEvidenceParts.has(from)) markEvidence(to);
    if (carriedEvidenceParts.has(from)) carriedEvidenceParts.add(to);
    const origin = previewOrigins.get(from);
    if (origin) previewOrigins.set(to, origin);
    const path = pathOf(from);
    if (path) pathFor.set(to, path);
  };
  const copySnapshot = (messages, snapshot) => {
    for (let i = 0; i < messages.length; i++) {
      const originals = imagesIn(messages[i]);
      if (!originals.length) continue;
      const copies = imagesIn(snapshot[i]);
      for (let p = 0; p < originals.length; p++) {
        const from = originals[p], to = copies[p];
        copyImageState(from, to);
        if (keys.has(from)) keys.set(to, keys.get(from));
        if (imageCosts.has(from)) imageCosts.set(to, imageCosts.get(from));
      }
    }
    return snapshot;
  };
  const keyFor = part => {
    if (!keys.has(part)) {
      const { media_type, mediaType, data } = part.source;
      keys.set(part, `${media_type ?? mediaType ?? ''}:${part.detail ?? ''}:${createHash('sha256').update(data).digest('hex')}`);
    }
    return keys.get(part);
  };
  const pathOf = part => pathFor.get(part) ?? pathForImage?.(part);
  const costOf = (part, budget) => {
    let cost = imageCosts.get(part);
    if (cost?.estimate === budget.estimate) return cost;
    let visualTokens = 0;
    if (budget.estimate === 'anthropic') {
      const size = imageDimensionsFromBase64(part.source.data);
      visualTokens = size ? Math.min(MAX_CLAUDE_IMAGE_TOKENS,
        Math.ceil(size.width / 28) * Math.ceil(size.height / 28)) : MAX_CLAUDE_IMAGE_TOKENS;
    } else if (budget.estimate === 'generic') {
      // The provider/window guard already bounds unfamiliar vision families.
      // Use the same conservative minimum and pixel estimate for retention.
      visualTokens = estimateContentPartTokens(part);
    }
    const bytes = Buffer.byteLength(part.source.data, 'utf8');
    cost = { count: 1, bytes, largeBytes: bytes > MODEL_IMAGE_TARGET_BASE64_CHARS ? bytes : 0,
      visualTokens, estimate: budget.estimate };
    imageCosts.set(part, cost);
    return cost;
  };
  const identityOf = part => previewOrigins.get(part) ?? keyFor(part);
  const rememberPreview = (from, to) => {
    if (!inlineImage(from) || !inlineImage(to)) return;
    copyImageState(from, to);
    previewOrigins.set(to, previewOrigins.get(from) ?? keyFor(from));
  };
  const marker = (reason, part, { hint = null } = {}) => {
    const path = pathOf(part);
    const guidance = hint
      || (path
        ? ` Original: ${JSON.stringify(path)}. Use ViewImage to reopen it or crop the original for more detail.`
        : ' See the tool result for the original; use a crop if more detail is needed.');
    return { type: 'text', text: `[${reason}${guidance}]` };
  };

  async function project(messages, { budget = activeToolImageBudget(), frozenLength = 0, canRollover = false, signal } = {}) {
    const sent = new Set();
    const frozen = emptyUsage();
    const mutable = emptyUsage();
    // Prior views have a separate bounded allowance at seed construction.
    // Charging them to active work would induce another paid rollover even
    // when the next batch fits. They still count in the hard route/body/window fits.
    const carried = emptyUsage();
    const isCarried = part => budget.separateCarry && carriedEvidenceParts.has(part);
    let recentBatches = 0, newPreviews = 0;
    let inToolBatch = false;
    let duplicateImages = 0, staleImages = 0, previewImages = 0;
    for (let i = 0; i < Math.min(frozenLength, messages.length); i++) {
      const message = messages[i];
      if (message.role !== 'user' && message.role !== 'tool') continue;
      for (const part of imagesIn(message)) {
        if (!inlineImage(part)) continue;
        sent.add(keyFor(part));
        sent.add(identityOf(part));
        if (message.role === 'tool' || toolEvidenceParts.has(part)) charge(isCarried(part) ? carried : frozen, costOf(part, budget));
      }
    }
    const seen = new Set(sent);
    const out = messages.slice();
    // Latest mutable occurrence wins. Only accepted payloads become anchors.
    for (let i = messages.length - 1; i >= frozenLength; i--) {
      const message = messages[i];
      const toolRow = message.role === 'tool';
      if (!toolRow) inToolBatch = false;
      else if (!inToolBatch) { recentBatches++; inToolBatch = true; }
      if (!toolRow && message.role !== 'user') continue;
      const content = imagesIn(message);
      let next;
      const omit = (index, reason, part, options) => {
        const text = marker(reason, part, options);
        imageAnnotations.add(text);
        (next ??= content.slice())[index] = text;
      };
      const omitDuplicate = (index, part, matched) => {
        duplicateImages++;
        const previous = matched.some(key => sent.has(key));
        omit(index, `Image not included in this tool result (duplicate content).${previous
          ? ' The same image was already supplied in this context.' : ''}`, part, previous
          ? { hint: `${pathOf(part) ? ` Original: ${JSON.stringify(pathOf(part))}.` : ''} Reuse the existing image or your findings; crop only if more detail is needed.` }
          : undefined);
      };
      for (let p = content.length - 1; p >= 0; p--) {
        const part = content[p];
        if (!budget.toolImages && toolRow && (['image', 'image_url', 'input_image'].includes(part?.type) || part?.inlineData || part?.fileData)) {
          staleImages++;
          const path = pathOf(part);
          omit(p, 'Tool image not sent: this model does not accept images in tool results.', part, {
            hint: `${path ? ` Original: ${JSON.stringify(path)}.` : ''} Use a user upload or describe the limitation instead of reopening the same image.`,
          });
          continue;
        }
        if (!inlineImage(part) || (!toolRow && !toolEvidenceParts.has(part))) continue;
        const key = keyFor(part);
        let fitted = previews.get(key) ?? part;
        if (seen.has(key) || (fitted !== part && seen.has(keyFor(fitted)))) {
          // Only a frozen copy is confirmed on the wire. A mutable match may
          // still be removed by a later provider/body/context fitter.
          omitDuplicate(p, part, [key, keyFor(fitted)]);
          continue;
        }
        if (recentBatches > budget.recentBatches) {
          staleImages++;
          omit(p, 'Older tool image not sent.', part);
          continue;
        }
        if (part.source.data.length > MODEL_IMAGE_TARGET_BASE64_CHARS && !previews.has(key)
            && newPreviews < MAX_NEW_PREVIEWS_PER_REQUEST) {
          newPreviews++;
          const candidate = await preview(part, { signal });
          // Bound the negative cache and preview memory. Don't evict a positive
          // entry while its preview may be an immutable deduplication anchor.
          if (!candidate && previews.size < 128) previews.set(key, null);
          if (candidate) {
            fitted = candidate;
            if (previews.size < 128) previews.set(key, candidate);
          }
        }
        const wireKey = keyFor(fitted);
        if (seen.has(wireKey)) {
          omitDuplicate(p, part, [wireKey]);
          continue;
        }
        const cost = costOf(fitted, budget);
        const prior = isCarried(part);
        const usage = combined(frozen, mutable);
        // For newly adaptive routes, the visual soft budget only governs
        // expansion beyond the old recent views. Don't lose a working
        // full-frame comparison; the whole model window still applies.
        const protectRecent = budget.estimate === 'generic' && recentBatches <= RECENT_TOOL_BATCHES
          && usage.count < MAX_REQUEST_IMAGES;
        const resource = prior ? null : limitReached(usage, cost, budget, protectRecent);
        if (resource) {
          if (toolRow && canRollover && frozen.count > 0 && !limitReached(mutable, cost, budget)) {
            throw new ToolImagePrefixBudgetError(resource);
          }
          staleImages++;
          const path = pathOf(part);
          if (resource === 'count') {
            omit(p, `Image not sent: at most ${budget.count} images can be attached per request.`, part, {
              hint: `${path ? ` Original: ${JSON.stringify(path)}.` : ''} Record findings from the visible images first; do not reopen images you already inspected.`,
            });
          } else {
            omit(p, `Tool image not sent: image retention budget (${resource === 'bytes' ? 'encoded size' : 'visual tokens'}).`, part);
          }
          continue;
        }
        seen.add(key);
        seen.add(wireKey);
        charge(prior ? carried : mutable, cost);
        // If the preview quota ran out but this original fit, keep its wire
        // representation on subsequent calls. Never pin an omitted image.
        if (budget.comparisonBytes && fitted === part && cost.bytes > MODEL_IMAGE_TARGET_BASE64_CHARS
            && !previews.has(key) && previews.size < 128) previews.set(key, null);
        if (fitted !== part) {
          previewImages++;
          // Identical files under distinct paths can share encoded bytes but not
          // provenance. Don't attach a different path to a cached preview object.
          const selected = { ...fitted };
          rememberPreview(part, selected);
          const annotation = marker('Model image preview.', part);
          imageAnnotations.add(annotation);
          previewAnnotations.add(annotation);
          (next ??= content.slice())[p] = [annotation, selected];
        }
      }
      if (next) out[i] = { ...message, content: next.flat() };
    }
    const { count, bytes, visualTokens } = combined(combined(frozen, mutable), carried);
    return { messages: duplicateImages || staleImages || previewImages ? out : messages,
      duplicateImages, staleImages, previewImages, count, bytes, visualTokens };
  }
  // A new segment may carry a small, distinct selection of already delivered
  // views, without replaying their tool arcs. Leave the latest batch and user
  // attachments untouched; optional images only use spare seed capacity.
  project.carryEvidence = (delivered, seed, budget, { maxSeedImages, mediaByteBudget, fitsSeed }) => {
    const usage = emptyUsage();
    const seen = new Set();
    let seedImages = 0;
    for (const part of imagesIn(seed)) {
      if (!['image', 'input_image', 'image_url'].includes(part?.type)) continue;
      seedImages++;
      if (!inlineImage(part)) continue;
      seen.add(identityOf(part));
      seen.add(keyFor(part));
      if (toolEvidenceParts.has(part)) charge(usage, costOf(part, budget));
    }
    let first, last;
    for (const message of delivered) {
      if (message.role !== 'tool' && message.role !== 'user') continue;
      for (const part of imagesIn(message)) {
        if (!inlineImage(part) || (message.role === 'user' && !toolEvidenceParts.has(part))) continue;
        if (seen.has(identityOf(part)) || seen.has(keyFor(part))) continue;
        first ??= part;
        last = part;
      }
    }
    const parts = [];
    for (const part of [first, last]) {
      if (!part || seen.has(identityOf(part)) || seen.has(keyFor(part))) continue;
      const cost = costOf(part, budget);
      if (seedImages >= maxSeedImages || cost.bytes > mediaByteBudget
          || limitReached(usage, cost, { count: Math.max(0, budget.count - 1),
            bytes: Math.floor(budget.bytes / 2), singleBytes: Math.floor(budget.bytes / 2),
            visualTokens: Math.floor(budget.visualTokens / 2) })) continue;
      const path = pathOf(part);
      const label = { type: 'text', text: `\nPreviously supplied tool image${path ? `; original: ${JSON.stringify(path)}` : ''}.\n` };
      if (fitsSeed && !fitsSeed([...parts, label, part])) continue;
      seen.add(identityOf(part));
      seen.add(keyFor(part));
      seedImages++;
      mediaByteBudget -= cost.bytes;
      charge(usage, cost);
      const selected = { ...part };
      copyImageState(part, selected);
      markEvidence(selected);
      carriedEvidenceParts.add(selected);
      parts.push(label, selected);
    }
    return parts;
  };
  // Manual retry keeps only weak metadata, not the strong preview cache.
  project.provenance = { previewOrigins, pathFor, toolEvidenceParts, carriedEvidenceParts, imageAnnotations };
  project.pathOf = pathOf;
  project.markEvidence = markEvidence;
  project.rememberPreview = rememberPreview;
  project.wireKey = part => inlineImage(part) ? keyFor(part) : null;
  project.isToolEvidence = part => toolEvidenceParts.has(part);
  project.copySnapshot = messages => copySnapshot(messages, structuredClone(messages));
  project.isImageAnnotation = part => imageAnnotations.has(part);
  project.markImageAnnotation = part => imageAnnotations.add(part);
  project.isPreviewAnnotation = part => previewAnnotations.has(part);
  return project;
}
