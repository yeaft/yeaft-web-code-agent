import { lstat, mkdir, readdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { randomUUID } from 'node:crypto';

const processId = randomUUID();

// Register the exclusively created file before writing any payload. A crash
// between rename and unregister leaves only a marker, never a deletion target.
export async function registerPartial(root, id, temp, handle) {
  const dir = join(root, 'pending-uploads');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const marker = join(dir, id);
  const { dev, ino } = await handle.stat({ bigint: true });
  await writeFile(marker, JSON.stringify({ temp, pid: process.pid, processId, dev: String(dev), ino: String(ino) }), { flag: 'wx', mode: 0o600 });
  return marker;
}

export async function forgetPartial(marker) {
  if (marker) await unlink(marker).catch(e => { if (e.code !== 'ENOENT') console.warn('Upload marker cleanup failed:', e.code); });
}

export async function recoverPartials(root) {
  const dir = join(root, 'pending-uploads');
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isFile() || !/^[a-f0-9-]{36}$/.test(entry.name)) continue;
    const marker = join(dir, entry.name);
    try {
      const { temp, pid, processId: owner, dev, ino } = JSON.parse(await readFile(marker, 'utf8'));
      if (!Number.isSafeInteger(pid) || pid <= 0 || basename(temp) !== `.yeaft-${entry.name}.part`) continue;
      // Containers often start a new process with the very same PID.
      if (pid === process.pid) {
        if (owner === processId) continue;
      } else {
        try { process.kill(pid, 0); continue; } catch (e) { if (e.code !== 'ESRCH') continue; }
      }
      const file = await lstat(temp, { bigint: true }).catch(e => { if (e.code !== 'ENOENT') throw e; });
      if (file?.isFile() && String(file.dev) === dev && String(file.ino) === ino) await unlink(temp);
      await forgetPartial(marker);
    } catch (e) { console.warn('Upload recovery skipped:', e.code || 'invalid marker'); }
  }
}
