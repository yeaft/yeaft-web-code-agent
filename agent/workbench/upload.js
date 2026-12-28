import { randomUUID } from 'node:crypto';
import { lstat, open, realpath, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { hasCreationScope, resolveWorkItemPath } from './work-item-path.js';
import { forgetPartial, registerPartial } from './upload-recovery.js';
import { isUpgradeAdmissionClosed } from '../connection/upgrade-admission.js';
import { UPLOAD_SLICE_BYTES as CHUNK } from '../upload-frame.js';

const MAX_BYTES = 256 * 1024 * 1024;
const active = new Map();
const busy = new Set();
let closing = false;
export const hasActiveUploads = () => busy.size > 0 || active.size > 0;

export async function shutdownUploads() {
  closing = true;
  // In-flight writes are protected by persistent markers if shutdown cuts them short.
  await Promise.allSettled([...active.values()].filter(job => !busy.has(job.key)).map(discard));
}

async function discard(job) {
  clearTimeout(job.timer);
  active.delete(job.key);
  try { await job.handle.close(); }
  finally {
    try { await unlink(job.temp); }
    catch (e) {
      if (e.code !== 'ENOENT') { console.warn('Upload cleanup failed:', e.code); return; }
    }
    await forgetPartial(job.marker);
  }
}

function decode({ offset, size, data }) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset % CHUNK || offset > size || (offset && offset === size)) throw new Error('Invalid upload offset');
  const length = Math.min(CHUNK, size - offset);
  if (!Buffer.isBuffer(data) || data.length !== length) throw new Error('Invalid upload data');
  return data;
}

/** One outstanding write per transfer. Only a fully acknowledged sequence can replace a file. */
export async function receiveUpload(msg, workDir, serialize, yeaftDir, authorized = () => true, canonicalDir = null) {
  if (closing || isUpgradeAdmissionClosed()) throw new Error('Agent is shutting down');
  const { id, name, size, offset, cancel } = msg.uploadChunk;
  if (hasCreationScope(msg) || !msg._workbenchRequestId || !msg._requestUserId || !msg.workbenchRouteKey
    || typeof id !== 'string' || !/^[a-zA-Z0-9-]{16,80}$/.test(id)
    || typeof name !== 'string' || !name || name.length > 255 || /[\\/:\x00-\x1f]|[. ]$/.test(name)
    || !Number.isSafeInteger(size) || size < 0 || size > MAX_BYTES) throw new Error('Invalid file or upload scope (max 256 MiB)');
  const key = JSON.stringify([msg._requestUserId, msg.workbenchRouteKey, msg.workbenchWorkspaceGeneration, workDir, msg.dirPath, id]);
  if (busy.has(key)) throw new Error('Upload already in progress');
  busy.add(key);
  let job = active.get(key);
  try {
    if (job && (job.name !== name || job.size !== size)) throw new Error('Upload metadata changed');
    if (cancel === true) {
      if (job) await discard(job);
      return { cancelled: true };
    }
    if (offset !== (job?.written ?? 0)) throw new Error('Unexpected upload offset');
    const bytes = decode(msg.uploadChunk);
    clearTimeout(job?.timer);
    try {
      const directory = await resolveWorkItemPath(msg, msg.dirPath || '.', workDir);
      const parent = await realpath(directory);
      if (canonicalDir && parent !== canonicalDir) throw new Error('Upload directory changed');
      const dest = join(parent, name);
      if (!job) {
        if (active.size + busy.size > 16) throw new Error('Too many active uploads');
        const token = randomUUID();
        const temp = join(parent, `.yeaft-${token}.part`);
        const handle = await open(temp, 'wx', 0o600);
        job = { key, name, dest, size, temp, handle, written: 0 };
        active.set(key, job);
        if (yeaftDir) job.marker = await registerPartial(yeaftDir, token, temp, handle);
      }
      if (dest !== job.dest) throw new Error('Upload directory changed');
      await job.handle.writeFile(bytes);
      job.written += bytes.length;
      if (job.written === size) {
        await serialize(dest, async () => {
          const info = await job.handle.stat();
          const current = await lstat(job.temp);
          if (info.size !== size || current.ino !== info.ino || current.dev !== info.dev || !current.isFile()) throw new Error('Upload changed');
          const previous = await lstat(dest).catch(e => { if (e.code !== 'ENOENT') throw e; });
          if (previous && !previous.isFile()) throw new Error('Not a regular file');
          if (previous) await job.handle.chmod(previous.mode & 0o777);
          await job.handle.close();
          if (!authorized()) throw new Error('Transfer authorization expired');
          await rename(job.temp, dest);
        });
        active.delete(key);
        await forgetPartial(job.marker);
      } else {
        job.timer = setTimeout(() => discard(job).catch(e => console.warn('Upload expiry failed:', e.code)), 180_000);
        job.timer.unref();
      }
      return { written: job.written, complete: job.written === size };
    } catch (error) {
      if (job) await discard(job);
      throw error;
    }
  } finally {
    busy.delete(key);
    if (closing && active.has(key)) await discard(job);
  }
}
