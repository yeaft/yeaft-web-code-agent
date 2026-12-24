import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { imageDimensionsFromBase64, imageDimensionsFromBuffer, imageMimeFromHeader } from './image-dimensions.js';
import { LLMAbortError } from './llm/adapter.js';

export const MAX_SOURCE_BYTES = 20 * 1024 * 1024;
export const MAX_SOURCE_PIXELS = 32_000_000;
export const MAX_TRANSFORM_EDGE = 2048;
const WORKER = fileURLToPath(new URL('./image-preview-worker.js', import.meta.url));
const supported = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const MAX_ACTIVE_ENCODERS = 2;
// The worker walks a ladder of encodings within its own 8 s budget.
const ENCODER_KILL_MS = 10_000;
// A short queue is better than shipping a large original; a long one would
// stall the request. After this wait the caller keeps its reference path.
const ENCODER_WAIT_MS = 10_000;
// Independent FIFO slots for reading and transforming images. Holding a read
// slot while waiting for an encoder must not block encoder admission itself.
export function createImageSlots(limit) {
  let active = 0;
  const waiting = [];

  /** Bound CPU and memory with a short queue, not an instant refusal: answering
   * "no preview" because another Session is encoding would ship a large original.
   * Resolves true with a slot, or false after ENCODER_WAIT_MS without one. */
  async function acquire(signal, waitMs = ENCODER_WAIT_MS) {
    if (signal?.aborted) throw new LLMAbortError();
    if (active < limit) {
      active++;
      return true;
    }
    return new Promise((resolve, reject) => {
      const entry = { signal };
      const leave = () => {
        clearTimeout(entry.timer);
        signal?.removeEventListener('abort', entry.onAbort);
        const index = waiting.indexOf(entry);
        if (index >= 0) waiting.splice(index, 1);
      };
      entry.grant = () => {
        leave();
        resolve(true);
      };
      entry.onAbort = () => {
        leave();
        reject(new LLMAbortError());
      };
      entry.timer = setTimeout(() => {
        leave();
        resolve(false);
      }, waitMs);
      entry.timer.unref?.();
      signal?.addEventListener('abort', entry.onAbort, { once: true });
      waiting.push(entry);
    });
  }

  function release() {
    const next = waiting.shift();
    if (!next) {
      active--;
      return;
    }
    next.grant(); // Hand the slot directly to the next caller.
  }
  return { acquire, release, get active() { return active; } };
}
const encoders = createImageSlots(MAX_ACTIVE_ENCODERS);
const { acquire: acquireEncoder, release: releaseEncoder } = encoders;
export const encodersIdle = () => encoders.active === 0;
// A view arriving just after an idle pair starts may wait one additional
// worker lifetime. Keep automatic preview waits and the batch deadline intact.
const VIEW_WAIT_MS = ENCODER_WAIT_MS + ENCODER_KILL_MS;

function runImageWorker(input, mime, edge, maxBytes, signal, operation) {
  return new Promise((resolve, reject) => {
    // Do not inherit credentials, preload flags or loader configuration.
    const env = process.platform === 'win32' && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {};
    const args = ['--max-old-space-size=64', WORKER, mime, String(edge), String(maxBytes)];
    if (operation) args.push(operation);
    const child = spawn(process.execPath, args, {
      stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, env,
    });
    const chunks = [];
    let size = 0, stopped = false;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      child.kill('SIGKILL');
    };
    const timer = setTimeout(stop, ENCODER_KILL_MS);
    timer.unref();
    signal?.addEventListener('abort', stop, { once: true });
    child.stdin.on('error', () => {}); // Decoder may exit before consuming stdin.
    child.on('error', stop);
    child.stdout.on('data', chunk => {
      if (stopped) return;
      size += chunk.length;
      if (size > maxBytes) stop();
      else chunks.push(chunk);
    });
    child.once('close', code => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      if (signal?.aborted) reject(new LLMAbortError());
      else resolve(!stopped && code === 0 && size ? Buffer.concat(chunks, size) : null);
    });
    if (signal?.aborted) stop();
    else child.stdin.end(input);
  });
}

/** Bounded, best-effort raster conversion. Missing optional decoder, timeout
 * or a failed conversion leaves a reference. Never write over the original. */
export async function makeImagePreview(part, maxEdge, maxBase64Bytes, signal) {
  if (signal?.aborted) throw new LLMAbortError();
  const source = part.source;
  if (source?.type !== 'base64' || typeof source.data !== 'string'
      || source.data.length > Math.ceil(MAX_SOURCE_BYTES / 3) * 4) return null;
  const dimensions = imageDimensionsFromBase64(source.data);
  if (!dimensions || dimensions.width * dimensions.height > MAX_SOURCE_PIXELS) return null;
  // Decode by the sniffed format: a mislabeled original (a PNG named .jpg)
  // must still get a preview rather than ship its wrong label to the provider.
  const mime = imageMimeFromHeader(Buffer.from(source.data.slice(0, 64), 'base64'));
  if (!supported.has(mime)) return null;
  // Queued callers hold only the base64 they already had, not a decoded copy.
  if (!await acquireEncoder(signal)) return null;
  let output;
  try {
    const input = Buffer.from(source.data, 'base64');
    if (input.length > MAX_SOURCE_BYTES) return null;
    output = await runImageWorker(input, mime, maxEdge, Math.floor(maxBase64Bytes / 4) * 3, signal);
  } finally {
    releaseEncoder();
  }
  return output ? { type: 'image', source: { type: 'base64', media_type: 'image/webp', data: output.toString('base64') } } : null;
}

/** Explicit crop/resize: unlike an automatic preview, never change the
 * requested geometry to fit the byte budget and never fall back to the source. */
export async function transformViewImage(input, transform, maxBytes, signal) {
  if (signal?.aborted) throw new LLMAbortError();
  if (input.length > MAX_SOURCE_BYTES || maxBytes < 1) return null;
  const mime = imageMimeFromHeader(input);
  const size = imageDimensionsFromBuffer(input);
  if (!supported.has(mime) || !size || size.width * size.height > MAX_SOURCE_PIXELS) return null;
  if (!await acquireEncoder(signal, VIEW_WAIT_MS)) return null;
  try {
    return await runImageWorker(input, mime, MAX_TRANSFORM_EDGE, maxBytes, signal, JSON.stringify(transform));
  } finally {
    releaseEncoder();
  }
}

/** Require a positive decode acknowledgement. Missing native support, crashes
 * and timeouts must not let an unvalidated original poison a whole batch. */
export async function validateViewImage(input, mime, signal) {
  if (signal?.aborted) throw new LLMAbortError();
  if (input.length > MAX_SOURCE_BYTES || !supported.has(mime) || !await acquireEncoder(signal, VIEW_WAIT_MS)) return false;
  try {
    const ack = await runImageWorker(input, mime, MAX_TRANSFORM_EDGE, 1, signal, 'validate');
    return ack?.[0] === 1;
  } catch (error) {
    if (signal?.aborted) throw error;
    return false; // Includes a synchronous spawn error.
  } finally {
    releaseEncoder();
  }
}
