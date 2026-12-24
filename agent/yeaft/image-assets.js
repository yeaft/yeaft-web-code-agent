import { createHash } from 'node:crypto';

const SUPPORTED_IMAGE_MIME = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const MAX_UI_IMAGE_BYTES = 20 * 1024 * 1024;
const VIEW_IMAGE_BATCH_LABEL = /^ViewImage batch item [1-9]\d*: /;

export const viewImageBatchLabel = (index, path) => `ViewImage batch item ${index + 1}: ${JSON.stringify(path)}`;

/** Protocols that separate text and tool images need the surviving slots,
 * not all requested slots. Omitted images have been replaced by text before
 * this is called. A preview notice may sit between a label and its image. */
export function viewImageBatchLabels(content) {
  const labels = new Map();
  let label;
  // The first text block is raw tool metadata, never an attachment label.
  for (const part of Array.isArray(content) ? content.slice(1) : []) {
    if (part?.type === 'text' && VIEW_IMAGE_BATCH_LABEL.test(part.text)) label = part.text;
    if (part?.type === 'image' && label) {
      labels.set(part, label);
      label = undefined;
    }
  }
  return labels;
}

function parseJsonObject(value) {
  if (value && typeof value === 'object') return value;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return null;
  try { return JSON.parse(trimmed); } catch { return null; }
}

function decodeDataUri(value) {
  const match = typeof value === 'string'
    ? value.match(/^data:(image\/[A-Za-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/)
    : null;
  if (!match) return null;
  const mimeType = match[1].toLowerCase();
  if (!SUPPORTED_IMAGE_MIME.has(mimeType)) return null;
  const data = match[2].replace(/\s+/g, '');
  let buffer;
  try { buffer = Buffer.from(data, 'base64'); } catch { return null; }
  if (!buffer.length || buffer.length > MAX_UI_IMAGE_BYTES) return null;
  return { mimeType, data, buffer };
}

function imageCandidates(payload) {
  if (!payload) return [];
  if (Array.isArray(payload)) return payload;
  const out = [];
  if (payload.image) out.push(typeof payload.image === 'object' ? payload.image : { image: payload.image });
  if (payload.dataUri) out.push({ dataUri: payload.dataUri });
  if (Array.isArray(payload.images)) out.push(...payload.images);
  return out;
}

export function extractDisplayImages(toolName, output) {
  const payload = parseJsonObject(output);
  const images = [];
  const seen = new Set();
  const batch = toolName === 'ViewImage' && payload?.imageBatch === true && Array.isArray(payload.images);
  const candidates = batch ? payload.images : imageCandidates(payload);
  for (const [index, item] of candidates.entries()) {
    const dataUri = typeof item === 'string'
      ? item
      : (item?.dataUri || item?.image || (item?.data && item?.mimeType ? `data:${item.mimeType};base64,${item.data}` : null));
    const decoded = decodeDataUri(dataUri);
    if (!decoded) continue;
    const assetId = createHash('sha256').update(decoded.buffer).digest('hex');
    // Keep ordered slots even when the bytes match. The request fitter can
    // deduplicate native parts but must leave a slot marker.
    if (!batch && seen.has(assetId)) continue;
    seen.add(assetId);
    const filename = String(item?.filename || (batch ? item?.path : null) || payload?.filename || payload?.path || `${toolName || 'image'}-${assetId.slice(0, 12)}`)
      .split(/[/\\]/)
      .pop();
    images.push({
      assetId,
      mimeType: decoded.mimeType,
      filename,
      size: decoded.buffer.length,
      width: Number.isFinite(item?.width ?? payload?.width) ? Number(item?.width ?? payload.width) : null,
      height: Number.isFinite(item?.height ?? payload?.height) ? Number(item?.height ?? payload.height) : null,
      previewData: { data: decoded.data, mimeType: decoded.mimeType, filename },
      ...(batch ? { resultIndex: index } : {}),
    });
  }
  return images;
}

export function imageMetadataForPersistence(image) {
  if (!image?.assetId || !image?.mimeType) return null;
  return {
    assetId: image.assetId,
    mimeType: image.mimeType,
    filename: image.filename || 'image',
    size: Number(image.size) || null,
    width: Number(image.width) || null,
    height: Number(image.height) || null,
  };
}

export function stripDisplayImageData(output, images, toolName) {
  if (!Array.isArray(images) || images.length === 0) {
    return typeof output === 'string' ? output : JSON.stringify(output ?? '');
  }
  const payload = parseJsonObject(output);
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return '[image asset]';
  const clean = { ...payload };
  delete clean.image;
  delete clean.images;
  delete clean.dataUri;
  if (typeof clean.data === 'string' && clean.data.length > 1024) delete clean.data;
  if (toolName === 'ViewImage' && clean.imageBatch === true && Array.isArray(payload.images)) {
    const assetIds = new Map(images.map(image => [image.resultIndex, image.assetId]));
    clean.results = payload.images.map((item, index) => {
      const { image, ...metadata } = item || {};
      return { ...metadata, item: index + 1, imageAssetId: assetIds.get(index) };
    });
  }
  return JSON.stringify({ ...clean, imageAssetIds: images.map(image => image.assetId) });
}
