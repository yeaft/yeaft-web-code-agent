import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { writeAtomic } from '../storage/atomic.js';
import { isVisibleConversationRow } from './internal-control.js';
import { SESSION_TURN_DELETION_FILE } from './turn-deletion-journal.js';

// v4 requires a complete source inventory, including the deletion journal.
export const HISTORY_INDEX_SCHEMA_VERSION = 4;

const STATE_VERSION = 1;
const INDEX_DIR = 'conversation-index';
const STATE_FILE = 'mutation-state.json';
const JOURNAL_FILE = 'mutations.jsonl';
const FLUSH_DELAY_MS = 25;
const MAX_JOURNAL_BYTES = 2 * 1024 * 1024;
const MAX_RECALL_APPEND_CHECK_BYTES = 2 * 1024 * 1024;
const stateCache = new Map();
const pendingEvents = new Map();
const flushTimers = new Map();

function scopeKey(scopeKind, scopeId) {
  return `${scopeKind || 'session'}:${scopeId || '*'}`;
}

function safeJson(path, fallback) {
  if (!existsSync(path)) return fallback;
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'));
    return value && typeof value === 'object' ? value : fallback;
  } catch {
    return fallback;
  }
}

export function conversationIndexDir(ownerRoot) {
  return join(ownerRoot, INDEX_DIR);
}

export function conversationIndexScopeId(sessionId) {
  return createHash('sha256').update(String(sessionId || ''), 'utf8').digest('hex').slice(0, 24);
}

export function conversationIndexManifestPath(ownerRoot, sessionId) {
  return join(conversationIndexDir(ownerRoot), 'manifests', `${conversationIndexScopeId(sessionId)}.json`);
}

export function conversationIndexDatabasePath(ownerRoot, sessionId, generation) {
  return join(
    conversationIndexDir(ownerRoot),
    'databases',
    `${conversationIndexScopeId(sessionId)}-${generation}.sqlite`,
  );
}

export function removeConversationIndexScope(ownerRoot, sessionId) {
  if (!ownerRoot || !sessionId) return;
  const manifestPath = conversationIndexManifestPath(ownerRoot, sessionId);
  const scopeId = conversationIndexScopeId(sessionId);
  const databaseDir = join(conversationIndexDir(ownerRoot), 'databases');
  rmSync(manifestPath, { force: true });
  if (!existsSync(databaseDir)) return;
  for (const name of readdirSync(databaseDir)) {
    if (!name.startsWith(`${scopeId}-`) || !name.includes('.sqlite')) continue;
    rmSync(join(databaseDir, name), { force: true });
  }
}

export function readConversationMutationState(ownerRoot) {
  const cached = stateCache.get(ownerRoot);
  if (cached) return cached;
  const fallback = { version: STATE_VERSION, revision: 0, scopes: {} };
  const value = safeJson(join(conversationIndexDir(ownerRoot), STATE_FILE), fallback);
  const state = {
    version: STATE_VERSION,
    revision: Number(value.revision) || 0,
    scopes: value.scopes && typeof value.scopes === 'object' ? value.scopes : {},
  };
  stateCache.set(ownerRoot, state);
  return state;
}

export function readConversationMutationInfo(ownerRoot, scopeKind, scopeId) {
  const state = readConversationMutationState(ownerRoot);
  const exact = state.scopes[scopeKey(scopeKind, scopeId)] || null;
  const wildcard = state.scopes[scopeKey(scopeKind, '*')] || null;
  const selected = (Number(exact?.revision) || 0) >= (Number(wildcard?.revision) || 0)
    ? exact
    : wildcard;
  return {
    revision: Number(selected?.revision) || 0,
    reason: selected?.reason || null,
    at: selected?.at || null,
  };
}

export function readConversationMutationRevision(ownerRoot, scopeKind, scopeId) {
  return readConversationMutationInfo(ownerRoot, scopeKind, scopeId).revision;
}

function flushConversationMutations(ownerRoot) {
  const timer = flushTimers.get(ownerRoot);
  if (timer) clearTimeout(timer);
  flushTimers.delete(ownerRoot);
  const eventMap = pendingEvents.get(ownerRoot) || new Map();
  pendingEvents.delete(ownerRoot);
  const events = Array.from(eventMap.values());
  const state = stateCache.get(ownerRoot);
  if (!state || events.length === 0) return;
  const dir = conversationIndexDir(ownerRoot);
  mkdirSync(dir, { recursive: true });
  writeAtomic(join(dir, STATE_FILE), `${JSON.stringify(state, null, 2)}\n`);
  const journalPath = join(dir, JOURNAL_FILE);
  let journalBytes = 0;
  try { journalBytes = statSync(journalPath).size; } catch {}
  if (journalBytes >= MAX_JOURNAL_BYTES) writeAtomic(journalPath, '');
  appendFileSync(journalPath, events.map(event => JSON.stringify(event)).join('\n') + '\n', {
    encoding: 'utf8',
    mode: 0o644,
  });
}

function scheduleConversationMutationFlush(ownerRoot) {
  if (flushTimers.has(ownerRoot)) return;
  const timer = setTimeout(() => {
    try { flushConversationMutations(ownerRoot); }
    catch (error) { console.warn('[history-index] failed to flush mutation journal:', error?.message || error); }
  }, FLUSH_DELAY_MS);
  if (typeof timer.unref === 'function') timer.unref();
  flushTimers.set(ownerRoot, timer);
}

/**
 * Record one logical transcript mutation after the source write succeeds.
 * Fingerprint reconciliation covers a crash before the coalesced journal flush,
 * so this marker is a scheduling hint rather than a second authority.
 */
export function markConversationDirty({
  ownerRoot,
  scopeKind = 'session',
  scopeId = '*',
  reason = 'mutation',
  sourceIds = null,
  oldPath = null,
  newPath = null,
} = {}) {
  if (!ownerRoot) return null;
  const state = readConversationMutationState(ownerRoot);
  const revision = state.revision + 1;
  const key = scopeKey(scopeKind, scopeId);
  const event = {
    version: STATE_VERSION,
    revision,
    scopeKind,
    scopeId,
    reason,
    at: new Date().toISOString(),
    ...(Array.isArray(sourceIds) && sourceIds.length > 0 ? { sourceIds } : {}),
    ...(oldPath ? { oldPath } : {}),
    ...(newPath ? { newPath } : {}),
  };
  state.revision = revision;
  state.scopes[key] = { revision, reason, at: event.at };
  const events = pendingEvents.get(ownerRoot) || new Map();
  events.set(key, event);
  pendingEvents.set(ownerRoot, events);
  scheduleConversationMutationFlush(ownerRoot);
  return event;
}

function collectSourceFiles(root, out, { allowMissing = false } = {}) {
  let names;
  try { names = readdirSync(root); }
  catch (error) {
    if (allowMissing && error?.code === 'ENOENT') return;
    throw error;
  }
  names.sort();
  for (const name of names) {
    const path = join(root, name);
    const stat = statSync(path);
    if (stat.isDirectory()) {
      if (name === 'compact' || name === 'blobs') continue;
      collectSourceFiles(path, out);
      continue;
    }
    const parentName = root.split(/[\\/]/).at(-1);
    if (name.endsWith('.jsonl')
      || (name.endsWith('.md') && (parentName === 'messages' || parentName === 'cold'))) {
      out.add(path);
    }
  }
}

export function flushConversationIndexMutations(ownerRoot = null, { release = false } = {}) {
  const roots = ownerRoot
    ? [ownerRoot]
    : Array.from(new Set([...stateCache.keys(), ...pendingEvents.keys()]));
  for (const root of roots) {
    flushConversationMutations(root);
    if (release) {
      stateCache.delete(root);
      pendingEvents.delete(root);
      const timer = flushTimers.get(root);
      if (timer) clearTimeout(timer);
      flushTimers.delete(root);
    }
  }
}

function sourceStatKey(stat) {
  return [
    stat.dev,
    stat.ino,
    stat.size,
    stat.mtimeNs,
    stat.ctimeNs,
  ].join(':');
}

function stableFileDigest(path, digestCache, forceHash) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const before = statSync(path, { bigint: true });
    const key = sourceStatKey(before);
    const cached = !forceHash ? digestCache?.get(path) : null;
    if (cached?.key === key) return { digest: cached.digest, bytes: Number(before.size), key };
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    const fd = openSync(path, 'r');
    let bytes = 0;
    try {
      for (;;) {
        const count = readSync(fd, buffer, 0, buffer.length, null);
        if (count === 0) break;
        hash.update(buffer.subarray(0, count));
        bytes += count;
      }
    } finally {
      closeSync(fd);
    }
    const after = statSync(path, { bigint: true });
    if (sourceStatKey(after) !== key) continue;
    const digest = hash.digest('hex');
    digestCache?.set(path, { key, digest });
    return { digest, bytes, key };
  }
  const error = new Error(`history source changed while hashing: ${path}`);
  error.code = 'source_changed';
  throw error;
}

function sessionSourceRoots(ownerRoot, sessionId) {
  const safeSessionId = String(sessionId || '')
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .slice(0, 120)
    .replace(/^\.+$/, '_') || '_';
  return [
    join(ownerRoot, 'sessions', safeSessionId, 'conversation'),
    // Legacy on-disk alias retained for pre-Session transcript compatibility.
    join(ownerRoot, 'groups', safeSessionId, 'conversation'),
  ];
}

function sourceHash(sessionId) {
  return createHash('sha256').update(`history-source-v${STATE_VERSION}\0${sessionId}\0`, 'utf8');
}

function hashSourceEntry(hash, ownerRoot, path, digest) {
  hash.update(relative(ownerRoot, path), 'utf8').update('\0').update(digest, 'ascii').update('\0');
}

function fingerprintSources(ownerRoot, sessionId, {
  digestCache = null,
  forceHash = false,
  includeFileDigests = false,
} = {}) {
  const paths = new Set();
  const roots = sessionSourceRoots(ownerRoot, sessionId);
  for (const root of roots) collectSourceFiles(root, paths, { allowMissing: true });
  // Logical deletion is authoritative at this known path, not dependent on
  // observing its name in an earlier directory listing.
  const deletionPath = join(roots[0], SESSION_TURN_DELETION_FILE);
  try {
    statSync(deletionPath);
    paths.add(deletionPath);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  const files = [...paths].sort();
  const hash = sourceHash(sessionId);
  const fileDigests = includeFileDigests ? [] : null;
  let bytes = 0;
  const livePaths = new Set(files);
  for (const path of files) {
    const file = stableFileDigest(path, digestCache, forceHash);
    bytes += file.bytes;
    hashSourceEntry(hash, ownerRoot, path, file.digest);
    if (fileDigests) fileDigests.push({ path, bytes: file.bytes, digest: file.digest });
  }
  if (digestCache) {
    for (const path of digestCache.keys()) {
      if (!livePaths.has(path)) digestCache.delete(path);
    }
  }
  return {
    fingerprint: hash.digest('hex'),
    files: files.length,
    bytes,
    exists: files.length > 0,
    ...(fileDigests ? { fileDigests } : {}),
  };
}

export function fingerprintConversationSources(ownerRoot, sessionId, options) {
  try {
    return fingerprintSources(ownerRoot, sessionId, options);
  } catch (cause) {
    if (cause?.code === 'source_changed') throw cause;
    const error = new Error(`Cannot verify conversation sources: ${cause.message}`, { cause });
    error.code = cause?.code === 'ENOENT' ? 'source_changed' : 'source_unavailable';
    throw error;
  }
}

/** Prove the full indexed source by subtracting a bounded, append-only suffix.
 * Without a provider window only the current user is allowed outside the index.
 */
export function isIndexedPrefixBeforeUser(ownerRoot, sessionId, source, indexed, beforeSeq, recentStartSeq = beforeSeq) {
  if (!Number.isSafeInteger(beforeSeq) || beforeSeq < 1 || !source.fileDigests) return false;
  const fileDelta = source.files - indexed.files;
  const appendBytes = source.bytes - indexed.bytes;
  if ((fileDelta !== 0 && fileDelta !== 1) || !(appendBytes > 0)) return false;
  const [primary] = sessionSourceRoots(ownerRoot, sessionId);
  const segmentDir = join(primary, 'segments');
  const tail = source.fileDigests.findLast(file => dirname(file.path) === segmentDir && /^\d{6}\.jsonl$/.test(basename(file.path)));
  if (!tail || tail.bytes > MAX_RECALL_APPEND_CHECK_BYTES || tail.bytes < appendBytes) return false;
  const prefixBytes = tail.bytes - appendBytes;
  if (fileDelta !== (prefixBytes === 0 ? 1 : 0)) return false;
  let raw;
  let row;
  try {
    raw = Buffer.allocUnsafe(tail.bytes);
    const fd = openSync(tail.path, 'r');
    try {
      let offset = 0;
      while (offset < raw.length) {
        const count = readSync(fd, raw, offset, raw.length - offset, offset);
        if (count === 0) return false;
        offset += count;
      }
    } finally {
      closeSync(fd);
    }
    if (createHash('sha256').update(raw).digest('hex') !== tail.digest
      || (prefixBytes !== 0 && raw[prefixBytes - 1] !== 10)
      || raw.at(-1) !== 10) return false;
    if (!Number.isSafeInteger(recentStartSeq) || recentStartSeq < 1 || recentStartSeq > beforeSeq) return false;
    let previous = indexed.newestSeq ?? 0;
    for (let start = prefixBytes; start < raw.length;) {
      const end = raw.indexOf(10, start);
      row = JSON.parse(raw.toString('utf8', start, end));
      if (row?.sessionId !== sessionId || !Number.isSafeInteger(row.seq)
        || row.seq < recentStartSeq || row.seq <= previous || row.foldedMessageIds?.length
        || typeof row.id !== 'string' || !/^m\d+$/.test(row.id) || Number(row.id.slice(1)) !== row.seq) return false;
      // An appended answer could extend the last indexed turn. Its opening
      // user must be in the provider window, never in the older recall bucket.
      if (start === prefixBytes && !indexed.includesRecentUser
        && (row.role !== 'user' || !isVisibleConversationRow(row))) return false;
      previous = row.seq;
      start = end + 1;
    }
  } catch {
    return false;
  }
  if (row?.role !== 'user' || row.seq !== beforeSeq || !isVisibleConversationRow(row)) return false;

  const hash = sourceHash(sessionId);
  for (const file of source.fileDigests) {
    if (file === tail) {
      if (prefixBytes > 0) {
        hashSourceEntry(hash, ownerRoot, file.path, createHash('sha256').update(raw.subarray(0, prefixBytes)).digest('hex'));
      }
    } else hashSourceEntry(hash, ownerRoot, file.path, file.digest);
  }
  return hash.digest('hex') === indexed.fingerprint;
}
