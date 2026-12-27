import { randomUUID } from 'node:crypto';
import { lstat, open, realpath, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { hasCreationScope, resolveWorkItemPath } from './work-item-path.js';

import { UPLOAD_SLICE_BYTES as CHUNK } from '../upload-frame.js';

const MAX_BYTES = 256 * CHUNK;
const active = new Map();
const busy = new Set();

async function discard(job) {
  clearTimeout(job.timer);
  active.delete(job.key);
  try { await job.handle.close(); }
  finally { await unlink(job.temp).catch(e => { if (e.code !== 'ENOENT') console.warn('Upload cleanup failed:', e.code); }); }
}

function decode({ offset, size, data }) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset % CHUNK || offset > size || (offset && offset === size)) throw new Error('Invalid upload offset');
  const length = Math.min(CHUNK, size - offset);
  if (!Buffer.isBuffer(data) || data.length !== length) throw new Error('Invalid upload data');
  return data;
}

/** One outstanding write per transfer. Only a fully acknowledged sequence can replace a file. */
export async function receiveUpload(msg, workDir, serialize) {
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
      const dest = join(parent, name);
      if (!job) {
        if (active.size + busy.size > 16) throw new Error('Too many active uploads');
        const temp = join(parent, `.yeaft-${randomUUID()}.part`);
        const handle = await open(temp, 'wx', 0o600);
        job = { key, name, dest, size, temp, handle, written: 0 };
        active.set(key, job);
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
          await rename(job.temp, dest);
        });
        active.delete(key);
      } else {
        job.timer = setTimeout(() => discard(job).catch(e => console.warn('Upload expiry failed:', e.code)), 180_000);
        job.timer.unref();
      }
      return { written: job.written, complete: job.written === size };
    } catch (error) {
      if (job) await discard(job);
      throw error;
    }
  } finally { busy.delete(key); }
}
