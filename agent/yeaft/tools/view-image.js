import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { resolve, extname, isAbsolute } from 'node:path';
import { matchesSnapshot } from './file-snapshot.js';
import { defineTool } from './types.js';
import { checkPathAllowed } from './path-safety.js';
import { isPersistedAttachmentNamespace, readPersistedAttachmentFile, resolvePersistedAttachmentPath, viewImageByteLimit } from '../attachments.js';
import { imageDimensionsFromBuffer, imageMimeFromHeader } from '../image-dimensions.js';
import { MAX_SOURCE_BYTES, MAX_SOURCE_PIXELS, MAX_TRANSFORM_EDGE, createImageSlots, encodersIdle, transformViewImage, validateViewImage } from '../image-preview.js';
import { LLMAbortError } from '../llm/adapter.js';

const EXT_TO_MIME = Object.freeze({
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.jfif': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp',
});
const ALLOWED_EXTS = Object.keys(EXT_TO_MIME);
const MAX_BATCH = 5;
const MAX_PATH = 4096;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const IMAGE_WORKER_TIMEOUT_MS = 60_000;
const MAX_ACTIVE_VIEWS = 4;
const views = createImageSlots(MAX_ACTIVE_VIEWS);

function formatBytes(n) {
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`;
  return `${(n / 1024 / 1024).toFixed(1)}MB`;
}

const fail = (error, code, extra) => ({ error, code, errorEffect: 'none', ...extra });
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const integer = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
const validPath = value => typeof value === 'string' && value.length <= MAX_PATH && !value.includes('\0') && value.trim();
const hasOnly = (value, keys) => object(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const intProperty = (minimum, maximum) => ({ type: 'integer', minimum, maximum });
const edgeProperty = intProperty(1, MAX_TRANSFORM_EDGE);
const pathProperty = { type: 'string', minLength: 1, maxLength: MAX_PATH };

// Cheap preflight before any worker. A recognizable signature/dimension alone
// is not a complete file, and a complete container may still fail to decode.
function hasImageEnvelope(buffer, mime) {
  if (mime === 'image/png') {
    let offset = 8, hasPixels = false;
    for (let chunks = 0; chunks < 8192 && offset + 12 <= buffer.length; chunks++) {
      const len = buffer.readUInt32BE(offset);
      const type = buffer.readUInt32BE(offset + 4);
      offset += 12 + len;
      if (offset > buffer.length) return false;
      if (type === 0x49444154) hasPixels = true; // IDAT
      if (type === 0x49454E44) return len === 0 && hasPixels; // IEND
    }
    return false;
  }
  if (mime === 'image/jpeg') return buffer.lastIndexOf(Buffer.from([0xff, 0xd9])) > 2;
  if (mime === 'image/gif') return buffer.lastIndexOf(0x3b) > 13;
  return buffer.length >= 20 && buffer.readUInt32LE(4) + 8 <= buffer.length
    && buffer.readUInt32LE(16) + 20 <= buffer.readUInt32LE(4) + 8; // RIFF and first chunk lengths
}

function parseInput(input) {
  if (!object(input) || Object.keys(input).some(key => !['file_path', 'file_paths', 'crop', 'resize'].includes(key))) return null;
  const { file_path, file_paths, crop, resize } = input;
  const batch = Object.hasOwn(input, 'file_paths');
  if (batch === Object.hasOwn(input, 'file_path')) return null;
  const paths = batch ? file_paths : [file_path];
  if (!Array.isArray(paths) || !integer(paths.length, 1, MAX_BATCH) || !Array.from(paths).every(validPath)) return null;
  if (crop !== undefined && (!hasOnly(crop, ['x', 'y', 'width', 'height'])
      || !integer(crop.x, 0, MAX_SOURCE_PIXELS) || !integer(crop.y, 0, MAX_SOURCE_PIXELS)
      || !integer(crop.width, 1, resize ? MAX_SOURCE_PIXELS : MAX_TRANSFORM_EDGE)
      || !integer(crop.height, 1, resize ? MAX_SOURCE_PIXELS : MAX_TRANSFORM_EDGE))) return null;
  if (resize !== undefined && (!hasOnly(resize, ['width', 'height'])
      || !integer(resize.width, 1, MAX_TRANSFORM_EDGE) || !integer(resize.height, 1, MAX_TRANSFORM_EDGE))) return null;
  return { paths, batch, crop, resize };
}

async function realRoot(path) {
  try { return await realpath(path); } catch { return path; }
}

// Read a snapshot from a regular file descriptor, not an unbounded readFile
// following a size check on a different file. Non-blocking open avoids FIFOs.
async function readProjectImage(path, maxBytes, expectedStat) {
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.ino !== expectedStat.ino || stat.dev !== expectedStat.dev) throw new Error('Image changed while opening');
    if (stat.size > maxBytes) throw Object.assign(
      new Error(`Image exceeds the remaining ${formatBytes(maxBytes)} input budget (${formatBytes(stat.size)} actual). Resize/crop the source file or use fewer images.`),
      { code: 'IMAGE_TOO_LARGE', size: stat.size },
    );
    const buffer = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) throw new Error('Image changed while reading');
      offset += bytesRead;
    }
    const after = await file.stat();
    // Windows filesystem filters can update ctime on read alone. Recheck
    // bytes on the same descriptor instead of discarding a stable snapshot.
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs
        || (after.ctimeMs !== stat.ctimeMs && (process.platform !== 'win32' || !await matchesSnapshot(file, buffer)))) {
      throw new Error('Image changed while reading');
    }
    return { buffer, modified: stat.mtime.toISOString() };
  } finally {
    await file.close();
  }
}

async function prepareImage(filePath, { cwd, allowlist, attachmentOptions, canonicalLegacyRoot, signal,
  workerSignal, batch, crop, resize, charge, maxBytes, maxOutputBytes }) {
  if (signal?.aborted) throw new LLMAbortError();
  if (filePath.split(/[/\\]/).includes('..')) return fail('Image paths must not contain `..` segments.', 'image_path_denied');
  if (process.platform === 'win32' && (/^[\\/]{2}[?.][\\/]/.test(filePath)
      || filePath.replace(/^[a-z]:/i, '').includes(':'))) return fail('Windows device and alternate data stream paths are not allowed.', 'image_path_denied');
  const absPath = resolve(cwd, filePath);
  const denyPath = () => fail('Image path is outside the authorized workspace, allowlist, or current Session attachments.', 'image_path_denied', { path: absPath });
  const attachment = Boolean(attachmentOptions.yeaftDir && attachmentOptions.sessionId
    && resolvePersistedAttachmentPath(filePath, attachmentOptions));
  const ext = extname(absPath).toLowerCase();
  let file;
  try {
    if (attachment) {
      file = readPersistedAttachmentFile(filePath, attachmentOptions, maxBytes);
    } else {
      if (checkPathAllowed(absPath, cwd, allowlist) || isPersistedAttachmentNamespace(absPath, attachmentOptions)) return denyPath();
      if (ext === '.heic' || ext === '.heif') return fail('HEIC images must be converted to JPEG first, e.g. with `sips -s format jpeg <file> --out <file>.jpg`.', 'image_format_unsupported', { supported: ALLOWED_EXTS });
      if (!Object.hasOwn(EXT_TO_MIME, ext)) return fail(`Unsupported image extension: ${ext || '(none)'}`, 'image_format_unsupported', { supported: ALLOWED_EXTS });
      const canonical = await realpath(absPath);
      // Only roots that authorized the lexical path may authorize its target.
      const roots = [cwd, ...allowlist].filter(root => !checkPathAllowed(absPath, root));
      const canonicalRoots = await Promise.all(roots.map(realRoot));
      if (canonicalRoots.every(root => checkPathAllowed(canonical, root))
          || isPersistedAttachmentNamespace(canonical, { legacyRoot: canonicalLegacyRoot })) return denyPath();
      const stat = await lstat(canonical);
      if (!stat.isFile()) return fail('Image path must point to a regular file.', 'image_not_regular');
      file = await readProjectImage(canonical, maxBytes, stat);
    }
  } catch (error) {
    if (attachment) return fail(`Failed to read Session image: ${error.message}`, 'image_attachment_unavailable');
    if (error.code === 'ENOENT') return fail(`Image not found: ${absPath}`, 'image_not_found');
    if (error.code === 'IMAGE_TOO_LARGE') return fail(error.message, 'image_too_large', { size: error.size, maxSize: maxBytes });
    return fail(`Failed to read image: ${error.message}`, 'image_read_failed');
  }
  if (signal?.aborted) throw new LLMAbortError();
  const { modified } = file;
  let { buffer } = file;
  charge(buffer.length);
  const originalMime = imageMimeFromHeader(buffer);
  if (!originalMime) return fail('File content is not PNG, JPEG, GIF or WebP.', 'image_format_unsupported', { supported: ALLOWED_EXTS });
  const original = imageDimensionsFromBuffer(buffer);
  if (!original || original.width * original.height > MAX_SOURCE_PIXELS) {
    return fail('Invalid image dimensions or input exceeds 32 megapixels.', 'image_dimensions_invalid');
  }
  if (!hasImageEnvelope(buffer, originalMime)) return fail('Truncated or malformed image container.', 'image_format_invalid');
  const transformed = Boolean(crop || resize);
  if (crop && (crop.x + crop.width > original.width || crop.y + crop.height > original.height)) {
    return fail(`Crop is outside the ${original.width}×${original.height} encoded image.`, 'image_crop_out_of_bounds');
  }
  // Defer CPU work until the pair has been admitted in input order. Each
  // worker still sees only its own bytes, not a path or a sibling's data.
  return () => renderImage({ filePath, absPath, attachment, modified, ext, buffer, originalMime, original,
    transformed, batch, crop, resize, signal, workerSignal, maxOutputBytes });
}

async function renderImage({ filePath, absPath, attachment, modified, ext, buffer, originalMime, original,
  transformed, batch, crop, resize, signal, workerSignal, maxOutputBytes }) {
  if (transformed || batch) {
    let output;
    try {
      output = transformed
        ? await transformViewImage(buffer, { crop, resize }, maxOutputBytes, workerSignal)
        : await validateViewImage(buffer, originalMime, workerSignal);
    } catch (error) {
      if (signal?.aborted || !workerSignal.aborted) throw error;
      return fail(`Image ${transformed ? 'transform' : 'decode'} time budget expired.`, transformed ? 'image_transform_failed' : 'image_decode_failed');
    }
    if (!output) return transformed
      ? fail('Image transform failed or exceeded its byte/time budget. Use a smaller resize or a valid source image; native image support is required.', 'image_transform_failed')
      : fail('Could not verify image pixels within the decode limits; native image support and a valid source are required.', 'image_decode_failed');
    if (transformed) buffer = output;
  }
  const mediaType = transformed ? 'image/webp' : originalMime;
  const dimensions = transformed ? imageDimensionsFromBuffer(buffer) : original;
  if (!dimensions) return fail('Could not read transformed dimensions.', 'image_transform_failed');
  const result = {
    // Legacy uploads are only reopenable by their original relative reference.
    path: attachment ? filePath : absPath,
    format: mediaType.slice('image/'.length).toUpperCase(),
    media_type: mediaType,
    size: buffer.length,
    sizeFormatted: formatBytes(buffer.length),
    modified,
    ...dimensions,
    ...(transformed ? { original, ...(crop ? { crop } : {}), ...(resize ? { resize } : {}) } : {}),
    image: `data:${mediaType};base64,${buffer.toString('base64')}`,
  };
  if (!attachment && EXT_TO_MIME[ext] !== originalMime) result.note = `The ${ext} extension does not match the file content (${originalMime}).`;
  return result;
}

export default defineTool({
  name: 'ViewImage',
  description: {
    en: `View a local image or compare up to ${MAX_BATCH} local images in input order. Supply exactly one of file_path or file_paths. Images are delivered as native model content; batch entries may fail independently. Inspect the whole image first, then use crop and/or resize only for unreadable details. Crop uses zero-based coordinates in the encoded image (before EXIF rotation); resize fits inside both dimensions, preserving aspect ratio (can enlarge). Crop happens before resize. Transforms use the first frame and produce WebP; without a transform the original is sent. Record key findings and reuse images already in context instead of reopening them. The model may omit images to fit its request budget.

Paths must be inside the project, owned Session attachments, or an explicit host allowlist, not URLs or other Sessions' attachments. Relative paths resolve against the project cwd. PNG, JPEG (.jpg/.jpeg/.jfif), GIF and WebP only. Input limits: 20 MiB per file and per batch (host can lower the per-file limit), 32 megapixels/image. Transformed output: at most 2048 px per edge and 2 MiB.`,
    zh: `查看单张本地图片，或比较最多 ${MAX_BATCH} 张（按输入顺序）。file_path 与 file_paths 二选一。图片以原生多模态内容传给模型，批量条目可独立失败。先查看整图，只在细节不清楚时裁切或缩放。crop 使用编码图像上从零开始的像素坐标（不应用 EXIF 旋转）；resize 保持纵横比，缩放至给定宽高的范围内（可放大）。先裁切再缩放。变换取首帧并输出 WebP；不变换时发送原图。记录关键发现并复用上下文已收到的图片；模型请求预算可能导致部分图片被省略。

只读取项目目录、当前 Session 附件或宿主明确允许的目录，不接受 URL 或其他 Session 的附件。相对路径以项目工作目录解析。支持 PNG、JPEG（.jpg/.jpeg/.jfif）、GIF、WebP。单张及整批输入上限均为 20 MiB（宿主可以调低单张上限），每张最多 3200 万像素；变换输出每边最多 2048 像素，大小最多 2 MiB。`,
  },
  parameters: {
    type: 'object',
    properties: {
      file_path: { ...pathProperty, description: 'One local image path; mutually exclusive with file_paths.' },
      file_paths: { type: 'array', minItems: 1, maxItems: MAX_BATCH, items: pathProperty, description: 'Ordered local image paths; mutually exclusive with file_path.' },
      crop: {
        type: 'object', additionalProperties: false, required: ['x', 'y', 'width', 'height'],
        description: 'Optional rectangle applied to every image, in original encoded pixels, before resize. Must be fully inside each image.',
        properties: { x: intProperty(0, MAX_SOURCE_PIXELS), y: intProperty(0, MAX_SOURCE_PIXELS), width: intProperty(1, MAX_SOURCE_PIXELS), height: intProperty(1, MAX_SOURCE_PIXELS) },
      },
      resize: {
        type: 'object', additionalProperties: false, required: ['width', 'height'],
        description: 'Optional bounding box applied to every image after crop; preserves aspect ratio and can enlarge.',
        properties: { width: edgeProperty, height: edgeProperty },
      },
    },
    additionalProperties: false,
  },
  isConcurrencySafe: () => true,
  isReadOnly: () => true,
  async execute(input, ctx) {
    const parsed = parseInput(input);
    if (!parsed) return JSON.stringify(fail('Provide either file_path or 1–5 file_paths, with an optional integer crop and/or resize. Transformed edges must be at most 2048 px.', 'image_input_invalid'));
    const { signal } = ctx || {};
    if (signal?.aborted) throw new LLMAbortError();
    if (!await views.acquire(signal)) return JSON.stringify(fail('Too many simultaneous image views. Wait for pending views before opening more.', 'image_busy'));
    try {
      const { paths, batch, crop, resize } = parsed;
      const deadline = crop || resize || batch ? AbortSignal.timeout(IMAGE_WORKER_TIMEOUT_MS) : undefined;
      const workerSignal = deadline && signal ? AbortSignal.any([deadline, signal]) : deadline;
      const cwd = resolve(ctx?.cwd || process.cwd());
      const allowlist = (Array.isArray(ctx?.imageAllowlist) ? ctx.imageAllowlist : []).filter(path => typeof path === 'string' && isAbsolute(path));
      const attachmentOptions = { yeaftDir: ctx?.yeaftDir, sessionId: ctx?.sessionId, legacyRoot: process.cwd() };
      const canonicalLegacyRoot = await realRoot(attachmentOptions.legacyRoot);
      const maxBytes = Math.min(viewImageByteLimit(ctx?.maxImageBytes), MAX_SOURCE_BYTES);
      let remaining = MAX_SOURCE_BYTES;
      const charge = size => { remaining -= size; };
      const results = [];
      // Reads charge a shared source-byte budget, so never race them. Overlap
      // at most two decodes per view; the process-wide encoder FIFO still
      // governs all views and previews. Drain both workers even on abort.
      while (results.length < paths.length) {
        const pair = [];
        const width = views.active === 1 && encodersIdle() ? 2 : 1;
        for (const path of paths.slice(results.length, results.length + width)) {
          pair.push(await prepareImage(path, { cwd, allowlist, attachmentOptions, canonicalLegacyRoot, signal,
            workerSignal, batch, crop, resize, charge, maxBytes: Math.min(maxBytes, remaining), maxOutputBytes: Math.min(maxBytes, MAX_OUTPUT_BYTES) }));
        }
        // Recheck after asynchronous reads, immediately before dispatch.
        const render = entry => typeof entry === 'function' ? entry() : entry;
        if (pair.length === 2 && (views.active > 1 || !encodersIdle())) {
          results.push({ path: paths[results.length], ...await render(pair.shift()) });
        }
        const settled = await Promise.allSettled(pair.map(render));
        if (signal?.aborted) throw new LLMAbortError();
        for (const entry of settled) {
          if (entry.status === 'rejected') throw entry.reason;
          results.push({ path: paths[results.length], ...entry.value });
        }
      }
      if (!batch) return JSON.stringify(results[0]);
      return JSON.stringify({ imageBatch: true, images: results,
        ...(results.every(entry => entry.error) ? fail('No batch images could be loaded; see per-item errors.', 'image_batch_failed') : {}) });
    } finally {
      views.release();
    }
  },
});
