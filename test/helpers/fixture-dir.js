import { accessSync, constants, statfsSync } from 'node:fs';
import { tmpdir } from 'node:os';

// Only for data fixtures, never executable scripts. Keep real files, locks,
// SQLite journals and atomic replacements, but avoid syncing a VM disk per write.
export function fixtureDir() {
  if (process.platform === 'linux' && !process.env.TMPDIR && process.availableMemory() >= 2 * 1024 ** 3) {
    try {
      const { bavail, bsize } = statfsSync('/dev/shm');
      if (bavail * bsize >= 512 * 1024 * 1024) {
        accessSync('/dev/shm', constants.W_OK | constants.X_OK);
        return '/dev/shm';
      }
    } catch { /* Missing or read-only in some containers. */ }
  }
  return tmpdir();
}
