/* Agent display-name history, shared by all instances of the current OS user. */
import { lstatSync, realpathSync, mkdirSync, readFileSync, readdirSync } from 'fs';
import { isAbsolute, join, relative, resolve } from 'path';
import { homedir, platform } from 'os';
import { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_INSTANCE_ID, getConfigDir, getDefaultYeaftDir, loadServiceConfig, resolveServiceInstanceId, validateInstanceId,
} from './config.js';
import { getSystemdServicePath } from './linux.js';
import { getLaunchdPlistPath } from './macos.js';

const ALIAS_NAME = /^[\p{L}\p{N}][\p{L}\p{N}\p{M} ._-]*$/u;
const OS = platform();

function aliasPath(local) {
  return join(getConfigDir(DEFAULT_INSTANCE_ID), local ? 'local-aliases.db' : 'aliases.db');
}

function aliasError(code, message) {
  return Object.assign(new Error(message), { code });
}

function openAliasReader(local) {
  const path = aliasPath(local);
  if (!lstatSync(path, { throwIfNoEntry: false })) return null;
  return new DatabaseSync(path, { readOnly: true });
}

function safeInstanceId(name) {
  try { return validateInstanceId(name); } catch { return null; }
}

function sameInstance(left, right) {
  return instanceIdKey(left) === instanceIdKey(right);
}

function instanceIdKey(id) {
  // The literal "default" has a separate data root, even on Windows.
  if (id === DEFAULT_INSTANCE_ID) return '';
  return OS === 'win32' ? id.toLowerCase() : id;
}

// CLI selects the installed data root, not an inherited YEAFT_DIR from another service.
function dataKey(id, { local, yeaftDir }) {
  let dir = yeaftDir;
  if (!dir && local) {
    const path = join(getConfigDir(id), 'local.json');
    if (lstatSync(path, { throwIfNoEntry: false })) dir = JSON.parse(readFileSync(path, 'utf8')).yeaftDir;
  } else if (!dir) {
    const config = loadServiceConfig(id);
    dir = config?.yeaftDir;
    if (dir && !isAbsolute(dir) && OS !== 'win32') {
      // systemd and launchd start in the configured workDir, not the caller's cwd.
      const cwd = config.workDir || homedir();
      // chdir follows symlinks before the service resolves any '..' segments.
      if (isAbsolute(cwd)) dir = resolve(realpathSync.native(cwd), dir);
    }
  }
  // A running Agent knows its own cwd. A management CLI cannot infer a different
  // package's PM2/local launcher directory safely from a relative legacy config.
  if (!yeaftDir && dir && !isAbsolute(dir)) {
    throw aliasError('NAME_CONFLICT', 'Cannot verify the service data root. Specify the exact instance ID.');
  }
  let absolute = resolve(dir || getDefaultYeaftDir(id));
  if (lstatSync(absolute, { throwIfNoEntry: false })) absolute = realpathSync.native(absolute);
  return JSON.stringify([instanceIdKey(id), OS === 'win32' ? absolute.toLowerCase() : absolute]);
}

function hasLocalInstance(id) {
  if (id === DEFAULT_INSTANCE_ID) return true;
  // A bare data-root directory may just be another instance's default workDir.
  const paths = [getConfigDir(id), join(getDefaultYeaftDir(id), 'config.json')];
  if (OS === 'linux') paths.push(getSystemdServicePath(id));
  if (OS === 'darwin') paths.push(getLaunchdPlistPath(id));
  return paths.some(path => {
    try { return lstatSync(path, { throwIfNoEntry: false }); } catch (error) {
      if (error.code !== 'ENAMETOOLONG') throw error;
      return false;
    }
  });
}

function installedDisplayNames() {
  const base = getConfigDir(DEFAULT_INSTANCE_ID);
  let entries;
  try { entries = readdirSync(join(base, 'instances'), { withFileTypes: true }); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    entries = [];
  }
  const configs = [[DEFAULT_INSTANCE_ID, base]];
  for (const entry of entries) {
    if ((entry.isDirectory() || entry.isSymbolicLink()) && safeInstanceId(entry.name)) {
      configs.push([entry.name, join(base, 'instances', entry.name)]);
    }
  }
  const names = [];
  for (const [id, dir] of configs) {
    let contents;
    try { contents = readFileSync(join(dir, 'config.json'), 'utf8'); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      continue;
    }
    const name = JSON.parse(contents)?.agentName;
    if (typeof name === 'string' && name.trim()) names.push([id, name.trim()]);
  }
  return names;
}

/** Return the current display alias for a stable local instance ID, or ''. */
export function readAgentAlias(instanceId, scope = {}) {
  try {
    const id = validateInstanceId(instanceId);
    const db = openAliasReader(scope.local);
    if (!db) return '';
    try {
      return db.prepare('SELECT name FROM current_alias WHERE instance_key = ?').get(dataKey(id, scope))?.name || '';
    } finally {
      db.close();
    }
  } catch {
    return '';
  }
}

/** Reserve the new name and unambiguous old names without changing identity or files. */
export function renameAgent(instanceId, originalName, name, scope = {}) {
  const normalized = typeof name === 'string' ? name.trim() : '';
  if (!normalized || normalized.length > 64 || !ALIAS_NAME.test(normalized)) {
    throw aliasError('INVALID_NAME', 'Agent name must be 1–64 characters, start with a letter or number, and contain only letters, numbers, marks, spaces, dots, underscores, or dashes');
  }

  const id = validateInstanceId(instanceId);
  const key = dataKey(id, scope);
  const original = typeof originalName === 'string' ? originalName.trim() : '';
  const names = new Set([id, original, normalized].filter(Boolean));
  mkdirSync(getConfigDir(DEFAULT_INSTANCE_ID), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(aliasPath(scope.local));
  try {
    // SQLite serializes name claims across processes and rolls back on failure or crash.
    db.exec(`PRAGMA busy_timeout = 3000; BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS alias_history (name TEXT PRIMARY KEY, instance_id TEXT NOT NULL, data_key TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS current_alias (instance_key TEXT PRIMARY KEY, name TEXT NOT NULL) STRICT;`);
    const lookup = db.prepare('SELECT data_key FROM alias_history WHERE name = ?');
    const claim = db.prepare('INSERT INTO alias_history (name, instance_id, data_key) VALUES (?, ?, ?)');
    const installed = scope.local ? [] : installedDisplayNames();
    for (const candidate of names) {
      const owner = lookup.get(candidate)?.data_key;
      const candidateId = safeInstanceId(candidate);
      if ((owner && owner !== key)
        || (candidateId && !sameInstance(candidateId, id) && hasLocalInstance(candidateId))
        || installed.some(([otherId, otherName]) => !sameInstance(otherId, id) && otherName === candidate)) {
        // Pre-existing conflicts must not prevent switching to a unique name.
        if (candidate !== normalized) continue;
        throw aliasError('NAME_CONFLICT', `Agent name ${JSON.stringify(candidate)} belongs to another local instance`);
      }
      if (!owner) claim.run(candidate, id, key);
    }
    db.prepare(`INSERT INTO current_alias (instance_key, name) VALUES (?, ?)
      ON CONFLICT (instance_key) DO UPDATE SET name = excluded.name`).run(key, normalized);
    db.exec('COMMIT');
    return normalized;
  } finally {
    db.close();
  }
}

function resolveRestartName(rawName, local) {
  const name = rawName.trim();
  const id = safeInstanceId(rawName);
  let history;
  const db = openAliasReader(local);
  if (db) {
    try {
      // A failed first write may leave an empty DB; it owns no names yet.
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'alias_history'").get()) {
        history = db.prepare('SELECT instance_id, data_key FROM alias_history WHERE name = ?').get(name);
      }
    } finally {
      db.close();
    }
  }
  let owner = history && validateInstanceId(history.instance_id);
  if (owner && !sameInstance(name, owner) && history.data_key !== dataKey(owner, { local })) {
    throw aliasError('NAME_CONFLICT', 'Alias belongs to a different data root. Specify the exact instance ID.');
  }
  // An installation added after a rename can introduce a second original label.
  if (!local) {
    for (const [otherId, label] of installedDisplayNames()) {
      if (label !== name) continue;
      if (owner && !sameInstance(owner, otherId)) {
        throw aliasError('NAME_CONFLICT', 'Restart name is ambiguous. Use --instance <id> directly.');
      }
      owner = otherId;
    }
  }
  if (id && hasLocalInstance(id)) {
    if (owner && !sameInstance(id, owner)) {
      throw aliasError('NAME_CONFLICT', `Restart name ${JSON.stringify(name)} is ambiguous: it matches instance ${JSON.stringify(id)} and an alias of ${JSON.stringify(owner)}. Run the CLI directly with --instance <id> and no --name.`);
    }
    // PM2 names preserve case, whereas a Windows config path usually does not.
    const persistedId = !local && OS === 'win32' ? loadServiceConfig(id)?.instanceId : null;
    if (persistedId && safeInstanceId(persistedId) === persistedId && sameInstance(persistedId, id)) return persistedId;
    return owner || id;
  }
  return owner || validateInstanceId(rawName);
}

/** Resolve --name through local alias history only for the service restart command. */
export function resolveRestartInstanceId(args = [], env = process.env, { local = false } = {}) {
  // Released one-click wrappers append --name <fixed ID> --yeaft-dir <owned root>.
  // Treat only this verified suffix as an ID. User-supplied names must still resolve to it.
  const last = args.lastIndexOf('--name');
  const fixed = !local && last >= 0 && args[last + 2] === '--yeaft-dir' && safeInstanceId(args[last + 1]);
  const data = fixed && loadServiceConfig(fixed)?.yeaftDir;
  if (data && args[last + 3] && !relative(data, args[last + 3])
      && !relative(data, join(homedir(), '.yeaft', 'installations', fixed, 'data'))) {
    const userArgs = args.slice(0, last);
    if ((userArgs.includes('--name') || userArgs.includes('--instance'))
        && resolveRestartInstanceId(userArgs, env) !== fixed) {
      throw aliasError('NAME_CONFLICT', 'Restart arguments target different instances');
    }
    return fixed;
  }
  let target;
  return resolveServiceInstanceId(args, env, {
    management: true,
    resolveName(rawName) {
      const id = resolveRestartName(rawName, local);
      if (target !== undefined && id !== target) {
        throw aliasError('NAME_CONFLICT', `Restart --name values target different instances (${JSON.stringify(target)} and ${JSON.stringify(id)}). Run the CLI directly with --instance <id> and no --name.`);
      }
      target = id;
      return id;
    },
  });
}
