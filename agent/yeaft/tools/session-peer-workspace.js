import path from 'node:path';
import { lstat, realpath } from 'node:fs/promises';
import { isPathInsideOrEqual } from './path-safety.js';

/** Resolve only a regular path in the explicitly delegated workspace, never a runtime path. */
export async function verifySessionPeerPath({ cwd, dataRoot }, file, { allowMissing = false } = {}) {
  const invalid = () => new Error('Session collaboration only allows regular files inside the delegated workspace (no hidden paths or links).');
  if (!cwd || !dataRoot || typeof file !== 'string' || !file) throw invalid();
  const target = path.resolve(cwd, file);
  if (!isPathInsideOrEqual(cwd, target) || isPathInsideOrEqual(dataRoot, target) || isPathInsideOrEqual(target, dataRoot)) throw invalid();
  const parts = path.relative(cwd, target).split(path.sep);
  if (parts.some(part => !part || part.startsWith('.') || /[:~]|[ .]$/.test(part))) throw invalid();
  // No named streams (including drive-relative input), 8.3 aliases, or
  // traversal through Windows paths whose spelling changes at open time.
  if (process.platform === 'win32' && file.split(/[\\/]/).some((part, index) => /:/.test(part) && !(index === 0 && /^[a-z]:$/i.test(part)))) throw invalid();
  let current = cwd;
  for (let index = 0; index < parts.length; index++) {
    current = path.join(current, parts[index]);
    let stat;
    try { stat = await lstat(current); }
    catch (error) { if (error.code === 'ENOENT' && allowMissing) return target; throw error; }
    if (stat.isSymbolicLink() || (index === parts.length - 1 ? !stat.isFile() || stat.nlink > 1 : !stat.isDirectory())) throw invalid();
    const canonical = await realpath(current);
    if (!isPathInsideOrEqual(cwd, canonical) || isPathInsideOrEqual(dataRoot, canonical)) throw invalid();
  }
  return target;
}
