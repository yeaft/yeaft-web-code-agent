import dns from 'node:dns/promises';
import fs from 'node:fs';
import { constants as fsConstants } from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { setImmediate } from 'node:timers/promises';
import { Agent } from 'undici';
import {
  WINDOWS_ACCESS, WINDOWS_SHARE, openWindowsChild, supportsWindowsNativeFiles, withWindowsDirectory,
} from './windows-directory.js';

export const QA_TOOL_RESULT_MAX_BYTES = 12 * 1024;
const MAX_FETCH_RAW_BYTES = 64 * 1024;
const MAX_FETCH_REDIRECTS = 3;
const MAX_LIST_ENTRIES = 200;
const MAX_LIST_SCAN_ENTRIES = 1000;
const MAX_READ_BYTES = 64 * 1024;
const MAX_READ_LINES = 200;
const MAX_GREP_DIRS = 128;
const MAX_GREP_ENTRIES = 2000;
const MAX_GREP_FILES = 200;
const MAX_GREP_FILE_BYTES = 128 * 1024;
const MAX_GREP_MATCHES = 30;
const MAX_GREP_DEPTH = 8;
const SKIP_DIRS = new Set(['.git', 'node_modules', '.next', 'dist', 'build', '.cache', '__pycache__']);
const BINARY_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.bmp', '.ico', '.webp', '.svg', '.avif',
  '.mp3', '.mp4', '.avi', '.mov', '.wav', '.flac', '.webm', '.ogg',
  '.zip', '.tar', '.gz', '.bz2', '.7z', '.rar',
  '.exe', '.dll', '.so', '.dylib', '.o', '.wasm',
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  '.woff', '.woff2', '.ttf', '.otf', '.eot', '.sqlite', '.db',
]);

const fdPath = fd => `/proc/self/fd/${fd}`;
const CHILD_OPEN_SKIP_CODES = new Set(['ENOENT', 'EACCES', 'EPERM', 'ENOTDIR', 'ELOOP', 'EBUSY', 'INVALID_PATH']);
const isWindows = () => process.platform === 'win32';

class WorkspaceDriftError extends Error {
  constructor(message) {
    super(message);
    this.name = 'WorkspaceDriftError';
  }
}

export function supportsPinnedQaWorkspace() {
  if (isWindows()) return supportsWindowsNativeFiles();
  return Boolean(fsConstants.O_NOFOLLOW) && Boolean(fsConstants.O_DIRECTORY)
    && process.platform === 'linux' && fs.existsSync('/proc/self/fd');
}

// One child at a time, relative to a held directory and without following links.
// Linux resolves names under /proc/self/fd; Windows opens them with NtCreateFile.
function openChildFileSync(dirFd, name) {
  if (isWindows()) return openWindowsChild(dirFd, name, { access: WINDOWS_ACCESS.READ, share: WINDOWS_SHARE.ALL }).fd;
  return fs.openSync(`${fdPath(dirFd)}/${name}`, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | (fsConstants.O_NONBLOCK ?? 0));
}

function openChildDirSync(dirFd, name) {
  if (isWindows()) {
    return openWindowsChild(dirFd, name, {
      directory: true, access: WINDOWS_ACCESS.READ, share: WINDOWS_SHARE.READ | WINDOWS_SHARE.WRITE,
    }).fd;
  }
  return fs.openSync(`${fdPath(dirFd)}/${name}`, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_DIRECTORY);
}

// A held Windows directory (and its ancestors) cannot be renamed, so its
// canonical path names exactly that directory while the handle is open.
function openDirSync(dirFd, canonical) {
  return fs.opendirSync(isWindows() ? canonical : fdPath(dirFd));
}

function captureWindowsWorkspaceBinding(binding) {
  const expected = binding.boundRootIdentity ?? null;
  try {
    return withWindowsDirectory(binding.rootDir, binding.rootDir, { rootIdentity: expected ?? undefined }, (_fd, _check, canonical, stat) => {
      let closed = false;
      // The root handle cannot outlive this call; each tool call pins the
      // root chain again and re-checks this identity before any access.
      return {
        rootDir: canonical,
        boundRootIdentity: expected
          ?? { dev: String(stat.dev), ino: String(stat.ino), windowsFileId: stat.windowsFileId },
        rootStat: stat,
        isClosed: () => closed,
        close: () => { closed = true; },
      };
    });
  } catch {
    return null;
  }
}

/**
 * Synchronously open and pin the canonical workspace root directory descriptor
 * at job-acceptance time, keeping `rootFd` held open until `close()` is called
 * on job settlement so the OS cannot reuse the inode while the job is active.
 * On Windows the binding carries the verified root identity instead of a fd.
 */
export function capturePinnedWorkspaceBinding(binding) {
  if (!binding?.rootDir || !supportsPinnedQaWorkspace()) return null;
  const rootDir = binding.rootDir;
  if (typeof rootDir !== 'string' || !path.isAbsolute(rootDir) || rootDir.includes('\0')) return null;
  if (isWindows()) return captureWindowsWorkspaceBinding(binding);
  const dirFlags = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_DIRECTORY;
  let fd;
  try {
    fd = fs.openSync(rootDir, dirFlags);
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!stat.isDirectory()) {
      fs.closeSync(fd);
      return null;
    }
    const real = fs.realpathSync(fdPath(fd));
    if (real !== rootDir) {
      fs.closeSync(fd);
      return null;
    }
    const expected = binding.boundRootIdentity ?? null;
    if (expected != null && (String(stat.dev) !== String(expected.dev) || String(stat.ino) !== String(expected.ino))) {
      fs.closeSync(fd);
      return null;
    }
    let closed = false;
    const pinnedFd = fd;
    fd = undefined;
    return {
      rootDir: real,
      boundRootIdentity: expected ?? { dev: String(stat.dev), ino: String(stat.ino) },
      rootFd: pinnedFd,
      rootStat: stat,
      isClosed: () => closed,
      close: () => {
        if (closed) return;
        closed = true;
        try { fs.closeSync(pinnedFd); } catch { /* ignore */ }
      },
    };
  } catch {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    return null;
  }
}

/**
 * Determine whether an IPv4 or IPv6 address is strictly public (non-private,
 * non-loopback, non-link-local, non-CGNAT, non-multicast, non-reserved).
 */
export function isPublicIp(rawIp) {
  if (typeof rawIp !== 'string') return false;
  let ip = rawIp.trim().toLowerCase();
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx >= 0) ip = ip.slice(0, zoneIdx);

  if (ip.startsWith('::ffff:')) {
    const rest = ip.slice(7);
    if (net.isIPv4(rest)) {
      ip = rest;
    } else {
      const hexParts = rest.split(':');
      if (hexParts.length === 2) {
        const hi = parseInt(hexParts[0], 16);
        const lo = parseInt(hexParts[1], 16);
        if (Number.isFinite(hi) && Number.isFinite(lo)) {
          ip = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
        }
      }
    }
  }

  if (net.isIPv4(ip)) {
    const [a, b, c] = ip.split('.').map(Number);
    if (a === 0) return false;
    if (a === 10) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a === 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 0 && c === 0) return false;
    if (a === 192 && b === 0 && c === 2) return false;
    if (a === 192 && b === 168) return false;
    if (a === 198 && (b === 18 || b === 19)) return false;
    if (a === 198 && b === 51 && c === 100) return false;
    if (a === 203 && b === 0 && c === 113) return false;
    if (a >= 224) return false;
    return true;
  }

  if (net.isIPv6(ip)) {
    if (ip === '::' || ip === '::1') return false;
    const first = ip.split(':')[0] || '0';
    const val = parseInt(first, 16);
    if (!Number.isFinite(val)) return false;
    if ((val & 0xfe00) === 0xfc00) return false;
    if ((val & 0xffc0) === 0xfe80) return false;
    if ((val & 0xffc0) === 0xfec0) return false;
    if ((val & 0xff00) === 0xff00) return false;
    if (ip.startsWith('2001:db8:')) return false;
    if ((val & 0xe000) !== 0x2000) return false;
    return true;
  }

  return false;
}

export function validatePublicHttpsUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim() || rawUrl.length > 2048) {
    throw new Error('URL must be a valid https:// address');
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('Invalid URL format');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('Only https:// URLs are permitted');
  }
  if (parsed.username || parsed.password) {
    throw new Error('URLs with embedded credentials are not permitted');
  }
  if (!parsed.hostname || parsed.hostname === 'localhost' || parsed.hostname.endsWith('.local') || parsed.hostname.endsWith('.internal')) {
    throw new Error('Private or local hostnames are not permitted');
  }
  if (net.isIP(parsed.hostname) && !isPublicIp(parsed.hostname)) {
    throw new Error('Private IP addresses are not permitted');
  }
  return parsed;
}

export function redactUrlForSummary(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || '').trim());
    return `${parsed.origin}${parsed.pathname}`.slice(0, 120);
  } catch {
    return '';
  }
}

function stripHtmlToText(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Shared public-egress HTTPS transport: validates URL + DNS + actual socket
 * connect IP, enforces manual redirects with per-hop re-validation (never
 * forwarding Authorization/Cookie across redirects, and disabling redirects on
 * credential-bearing POSTs), and caps streamed response bytes before decoding.
 */
async function safePublicRequest(rawUrl, {
  method = 'GET',
  headers = {},
  body = undefined,
  allowRedirects = true,
  maxBytes = MAX_FETCH_RAW_BYTES,
  signal,
  fetchImpl = globalThis.fetch,
} = {}) {
  let current = validatePublicHttpsUrl(rawUrl);

  const publicLookup = (hostname, options, cb) => {
    const wantAll = Boolean(options?.all);
    dns.lookup(hostname, { all: true, verbatim: true }).then((records) => {
      if (!Array.isArray(records) || records.length === 0) {
        cb(new Error('DNS lookup returned no addresses'));
        return;
      }
      for (const rec of records) {
        if (!isPublicIp(rec.address)) {
          cb(new Error('Blocked connection to non-public IP address'));
          return;
        }
      }
      if (wantAll) cb(null, records);
      else cb(null, records[0].address, records[0].family);
    }).catch(cb);
  };

  const dispatcher = new Agent({
    connect: { lookup: publicLookup },
    headersTimeout: 10_000,
    bodyTimeout: 10_000,
  });

  try {
    let activeHeaders = { 'User-Agent': 'YeaftReadingQA/1.0', ...headers };
    const maxHops = allowRedirects ? MAX_FETCH_REDIRECTS : 0;
    for (let hop = 0; hop <= maxHops; hop++) {
      signal?.throwIfAborted?.();
      if (!net.isIP(current.hostname)) {
        const records = await dns.lookup(current.hostname, { all: true, verbatim: true });
        if (!records.length || records.some(r => !isPublicIp(r.address))) {
          throw new Error('Blocked connection to non-public IP address');
        }
      }
      const res = await fetchImpl(current.toString(), {
        method,
        redirect: 'manual',
        headers: activeHeaders,
        ...(body !== undefined ? { body } : {}),
        dispatcher,
        signal,
      });

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers?.get?.('location');
        await res.body?.cancel?.().catch?.(() => {});
        if (!allowRedirects || !location || hop === maxHops) {
          throw new Error('Redirects are not allowed or redirect limit exceeded');
        }
        const nextUrl = validatePublicHttpsUrl(new URL(location, current).toString());
        if (nextUrl.origin !== current.origin) {
          const stripped = {};
          for (const [k, v] of Object.entries(activeHeaders)) {
            if (!['authorization', 'cookie', 'x-api-key'].includes(k.toLowerCase())) stripped[k] = v;
          }
          activeHeaders = stripped;
        }
        current = nextUrl;
        continue;
      }

      if (!res.ok) {
        await res.body?.cancel?.().catch?.(() => {});
        throw new Error(`HTTP ${res.status}`);
      }

      const contentType = String(res.headers?.get?.('content-type') || '').toLowerCase();
      if (contentType && !/(text\/|application\/json|application\/xml|application\/xhtml)/.test(contentType)) {
        await res.body?.cancel?.().catch?.(() => {});
        throw new Error('Unsupported content type');
      }

      const chunks = [];
      let total = 0;
      if (res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        try {
          while (total < maxBytes) {
            signal?.throwIfAborted?.();
            const { done, value } = await reader.read();
            if (done) break;
            if (!value) continue;
            const remaining = maxBytes - total;
            chunks.push(value.byteLength > remaining ? value.subarray(0, remaining) : value);
            total += Math.min(value.byteLength, remaining);
          }
        } finally {
          await reader.cancel().catch(() => {});
        }
      } else {
        const text = await res.text();
        chunks.push(Buffer.from(text, 'utf8').subarray(0, maxBytes));
      }

      return {
        url: current.toString(),
        contentType,
        text: Buffer.concat(chunks).toString('utf8'),
        truncated: total >= maxBytes,
      };
    }
    throw new Error('Redirect limit exceeded');
  } finally {
    await dispatcher.close().catch(() => {});
  }
}

export async function safePublicFetch(rawUrl, { maxLength = 8000, signal, fetchImpl = globalThis.fetch } = {}) {
  const res = await safePublicRequest(rawUrl, {
    method: 'GET',
    headers: { Accept: 'text/html,text/plain,application/json;q=0.9,*/*;q=0.1' },
    allowRedirects: true,
    signal,
    fetchImpl,
  });
  const cleaned = res.contentType.includes('html') ? stripHtmlToText(res.text) : res.text;
  const limit = Math.min(Math.max(Number(maxLength) || 8000, 500), 12_000);
  return JSON.stringify({
    url: redactUrlForSummary(res.url),
    content: cleaned.slice(0, limit),
    truncated: cleaned.length > limit || res.truncated,
  });
}

function parseDdgHtmlResults(html, limit) {
  const results = [];
  const linkRe = /<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const snippetRe = /<a[^>]+class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>|<div[^>]+class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/div>/gi;
  const snippets = [];
  let sm;
  while ((sm = snippetRe.exec(html)) !== null) {
    snippets.push(stripHtmlToText(sm[1] || sm[2] || '').slice(0, 320));
  }
  let m;
  let idx = 0;
  while ((m = linkRe.exec(html)) !== null && results.length < limit) {
    let href = m[1].replace(/&amp;/g, '&');
    try {
      const u = new URL(href, 'https://html.duckduckgo.com');
      const uddg = u.searchParams.get('uddg');
      if (uddg) href = uddg;
      validatePublicHttpsUrl(href);
    } catch {
      idx++;
      continue;
    }
    results.push({
      title: stripHtmlToText(m[2]).slice(0, 200),
      url: redactUrlForSummary(href),
      snippet: snippets[idx] || '',
    });
    idx++;
  }
  return results;
}

export async function safePublicWebSearch(query, { limit = 4, config, signal, fetchImpl = globalThis.fetch } = {}) {
  const q = String(query || '').trim().slice(0, 300);
  if (!q) throw new Error('Search query is required');
  const cappedLimit = Math.min(Math.max(Number(limit) || 4, 1), 6);

  if (config?.search?.tavilyApiKey) {
    const res = await safePublicRequest('https://api.tavily.com/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        api_key: config.search.tavilyApiKey,
        query: q,
        max_results: cappedLimit,
        include_answer: true,
      }),
      allowRedirects: false,
      signal,
      fetchImpl,
    });
    const parsed = JSON.parse(res.text);
    const items = Array.isArray(parsed?.results) ? parsed.results.slice(0, cappedLimit).map(r => ({
      title: String(r?.title || '').slice(0, 200),
      url: redactUrlForSummary(r?.url || ''),
      snippet: String(r?.content || r?.snippet || '').slice(0, 400),
    })) : [];
    return JSON.stringify({
      provider: 'tavily',
      query: q,
      ...(typeof parsed?.answer === 'string' && parsed.answer ? { answer: parsed.answer.slice(0, 1200) } : {}),
      results: items,
    });
  }

  const searchApiUrl = config?.search?.searchApiUrl || config?.searchApiUrl;
  if (searchApiUrl) {
    const base = validatePublicHttpsUrl(searchApiUrl);
    base.searchParams.set('q', q);
    base.searchParams.set('limit', String(cappedLimit));
    const res = await safePublicRequest(base.toString(), {
      method: 'GET',
      headers: { Accept: 'application/json' },
      allowRedirects: false,
      signal,
      fetchImpl,
    });
    const parsed = JSON.parse(res.text);
    const rawList = Array.isArray(parsed?.results) ? parsed.results : (Array.isArray(parsed) ? parsed : []);
    const items = rawList.slice(0, cappedLimit).map(r => ({
      title: String(r?.title || '').slice(0, 200),
      url: redactUrlForSummary(r?.url || ''),
      snippet: String(r?.snippet || r?.content || '').slice(0, 400),
    }));
    return JSON.stringify({ provider: 'search_api', query: q, results: items });
  }

  if (config?.search?.disableHtmlFallback === true) {
    throw new Error('Web search is not configured');
  }

  const ddgUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`;
  const res = await safePublicRequest(ddgUrl, {
    method: 'GET',
    headers: { Accept: 'text/html' },
    allowRedirects: true,
    signal,
    fetchImpl,
  });
  return JSON.stringify({
    provider: 'duckduckgo',
    query: q,
    results: parseDdgHtmlResults(res.text, cappedLimit),
  });
}

function splitRelativeSegments(rawPath = '.') {
  if (typeof rawPath !== 'string') throw new Error('Invalid workspace path');
  const trimmed = rawPath.trim().replaceAll('\\', '/');
  if (!trimmed || trimmed === '.') return [];
  if (trimmed.includes('\0') || trimmed.startsWith('/') || /^[A-Za-z]:/.test(trimmed)) {
    throw new Error('Path must be relative to the creation workspace');
  }
  const parts = trimmed.split('/').filter(Boolean);
  for (const seg of parts) {
    if (seg === '.' || seg === '..') {
      throw new Error('Path traversal is not permitted');
    }
  }
  return parts;
}

/**
 * Open a pinned descriptor chain from `binding.rootDir` through `segments`,
 * verifying `boundRootIdentity` (dev/ino) and canonical path on every handle,
 * keeping all directory descriptors open for the duration of `use(leafFd)`.
 */
async function withPinnedDirectory(binding, segments, use) {
  if (!supportsPinnedQaWorkspace()) {
    throw new Error('Pinned workspace access is not supported on this platform');
  }
  const rootDir = binding?.rootDir;
  if (typeof rootDir !== 'string' || !path.isAbsolute(rootDir) || rootDir.includes('\0')) {
    throw new Error('Invalid workspace root');
  }
  if (isWindows()) {
    // Every directory from the drive root down stays held without delete
    // sharing, so none can be renamed or swapped for a junction meanwhile.
    return withWindowsDirectory(rootDir, path.join(rootDir, ...segments),
      { rootIdentity: binding.boundRootIdentity ?? undefined, matchCase: true },
      (dirFd, check, canonical, rootStat) => use(dirFd, canonical, {
        rootStat,
        verifyAncestors: check,
        verifyHandle: () => {},
      }));
  }
  const dirFlags = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_DIRECTORY;
  const handles = [];
  const verify = ({ fd, canonical, stat }) => {
    let real;
    let current;
    try {
      real = fs.realpathSync(fdPath(fd));
      current = fs.lstatSync(canonical, { bigint: true });
    } catch {
      throw new WorkspaceDriftError('Workspace directory changed');
    }
    if (real !== canonical || !current.isDirectory() || current.dev !== stat.dev || current.ino !== stat.ino) {
      throw new WorkspaceDriftError('Workspace directory identity changed');
    }
  };
  const openStep = (anchor, canonical, isRoot) => {
    const fd = fs.openSync(anchor, dirFlags);
    try {
      const stat = fs.fstatSync(fd, { bigint: true });
      if (!stat.isDirectory()) throw new Error('Target is not a directory');
      if (isRoot && binding.boundRootIdentity != null) {
        if (String(stat.dev) !== String(binding.boundRootIdentity.dev)
          || String(stat.ino) !== String(binding.boundRootIdentity.ino)) {
          throw new Error('Bound workspace root identity mismatch');
        }
      }
      verify({ fd, canonical, stat });
      handles.push({ fd, canonical, stat });
      return fd;
    } catch (err) {
      fs.closeSync(fd);
      throw err;
    }
  };

  try {
    let curCanonical = rootDir;
    let curFd;
    const ownsRootFd = !(typeof binding.rootFd === 'number' && !binding.isClosed?.());
    if (!ownsRootFd) {
      const rootStat = binding.rootStat ?? fs.fstatSync(binding.rootFd, { bigint: true });
      if (binding.boundRootIdentity != null) {
        if (String(rootStat.dev) !== String(binding.boundRootIdentity.dev)
          || String(rootStat.ino) !== String(binding.boundRootIdentity.ino)) {
          throw new WorkspaceDriftError('Bound workspace root identity mismatch');
        }
      }
      const rootEntry = { fd: binding.rootFd, canonical: curCanonical, stat: rootStat, borrowed: true };
      verify(rootEntry);
      handles.push(rootEntry);
      curFd = binding.rootFd;
    } else {
      curFd = openStep(rootDir, curCanonical, true);
    }
    for (const seg of segments) {
      handles.forEach(verify);
      curCanonical = path.join(curCanonical, seg);
      curFd = openStep(`${fdPath(curFd)}/${seg}`, curCanonical, false);
    }
    handles.forEach(verify);
    return await use(curFd, curCanonical, {
      rootStat: handles[0].stat,
      verifyAncestors: () => handles.forEach(verify),
      verifyHandle: verify,
    });
  } finally {
    for (const h of handles.reverse()) {
      if (h.borrowed) continue;
      try { fs.closeSync(h.fd); } catch { /* ignore */ }
    }
  }
}

async function listWorkspaceDirPinned(binding, rawRelPath = '.') {
  const segments = splitRelativeSegments(rawRelPath);
  return withPinnedDirectory(binding, segments, async (dirFd, canonical) => {
    const dir = openDirSync(dirFd, canonical);
    const entries = [];
    let scanned = 0;
    let truncated = false;
    try {
      while (scanned < MAX_LIST_SCAN_ENTRIES) {
        const d = dir.readSync();
        if (!d) break;
        scanned++;
        if (d.name.startsWith('.') || SKIP_DIRS.has(d.name) || d.isSymbolicLink()) continue;
        if (entries.length >= MAX_LIST_ENTRIES) {
          truncated = true;
          break;
        }
        const rel = segments.length ? `${segments.join('/')}/${d.name}` : d.name;
        if (d.isDirectory()) entries.push({ path: `${rel}/`, type: 'dir' });
        else if (d.isFile()) entries.push({ path: rel, type: 'file' });
      }
      if (scanned >= MAX_LIST_SCAN_ENTRIES) truncated = true;
    } finally {
      dir.closeSync();
    }
    entries.sort((a, b) => (a.type === b.type ? a.path.localeCompare(b.path) : (a.type === 'dir' ? -1 : 1)));
    return JSON.stringify({
      path: segments.length ? segments.join('/') : '.',
      entries,
      ...(truncated ? { truncated: true } : {}),
    });
  });
}

async function readWorkspaceFilePinned(binding, rawRelPath, { offset = 0, limit = MAX_READ_LINES } = {}) {
  const segments = splitRelativeSegments(rawRelPath);
  if (segments.length === 0) throw new Error('File path is required');
  const fileName = segments[segments.length - 1];
  if (BINARY_EXTS.has(path.extname(fileName).toLowerCase())) {
    throw new Error('Binary files cannot be read as text');
  }
  return withPinnedDirectory(binding, segments.slice(0, -1), async (parentFd) => {
    const fd = openChildFileSync(parentFd, fileName);
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile()) throw new Error('Target is not a regular file');
      const buf = Buffer.allocUnsafe(Math.min(st.size || MAX_READ_BYTES, MAX_READ_BYTES));
      let bytesRead = 0;
      while (bytesRead < buf.length) {
        const n = fs.readSync(fd, buf, bytesRead, buf.length - bytesRead, bytesRead);
        if (n <= 0) break;
        bytesRead += n;
      }
      const slice = buf.subarray(0, bytesRead);
      if (slice.includes(0)) throw new Error('Binary files cannot be read as text');
      const text = slice.toString('utf8');
      const allLines = text.split(/\r\n|\n|\r/);
      const start = Math.max(0, Math.min(offset, allLines.length));
      const maxLines = Math.min(Math.max(limit, 1), MAX_READ_LINES);
      const selected = allLines.slice(start, start + maxLines);
      const numbered = selected.map((line, i) => `${start + i + 1}: ${line}`).join('\n');
      return JSON.stringify({
        path: segments.join('/'),
        startLine: start + 1,
        endLine: start + selected.length,
        totalLines: allLines.length,
        truncated: st.size > MAX_READ_BYTES || start + selected.length < allLines.length,
        content: numbered,
      });
    } finally {
      fs.closeSync(fd);
    }
  });
}

async function grepWorkspaceLiteralPinned(binding, query, { relPath = '.', caseInsensitive = true, signal } = {}) {
  const needleRaw = String(query || '').trim();
  if (!needleRaw || needleRaw.length > 200) throw new Error('Search keyword must be 1-200 characters');
  const needle = caseInsensitive ? needleRaw.toLowerCase() : needleRaw;
  const startSegments = splitRelativeSegments(relPath);

  const matches = [];
  let dirsVisited = 0;
  let entriesVisited = 0;
  let filesScanned = 0;
  let truncated = false;

  async function walkPinnedDir(dirFd, canonicalDir, relPrefix, depth, { verifyAncestors, verifyHandle, activeStack }) {
    if (dirsVisited >= MAX_GREP_DIRS || entriesVisited >= MAX_GREP_ENTRIES
      || filesScanned >= MAX_GREP_FILES || matches.length >= MAX_GREP_MATCHES) {
      truncated = true;
      return;
    }
    const checkAll = () => {
      verifyAncestors();
      activeStack.forEach(verifyHandle);
    };
    checkAll();
    dirsVisited++;
    const dir = openDirSync(dirFd, canonicalDir);
    const childDirs = [];
    try {
      while (entriesVisited < MAX_GREP_ENTRIES && filesScanned < MAX_GREP_FILES && matches.length < MAX_GREP_MATCHES) {
        signal?.throwIfAborted?.();
        const d = dir.readSync();
        if (!d) break;
        entriesVisited++;
        if (entriesVisited % 64 === 0) {
          await setImmediate();
          signal?.throwIfAborted?.();
          checkAll();
        }
        if (d.name.startsWith('.') || SKIP_DIRS.has(d.name) || d.isSymbolicLink()) continue;
        const rel = relPrefix ? `${relPrefix}/${d.name}` : d.name;
        if (d.isDirectory()) {
          if (depth < MAX_GREP_DEPTH && dirsVisited + childDirs.length < MAX_GREP_DIRS) {
            childDirs.push({ name: d.name, rel });
          } else {
            truncated = true;
          }
          continue;
        }
        if (!d.isFile() || BINARY_EXTS.has(path.extname(d.name).toLowerCase())) continue;

        filesScanned++;
        let fd;
        try {
          fd = openChildFileSync(dirFd, d.name);
          const st = fs.fstatSync(fd);
          if (!st.isFile() || st.size === 0 || st.size > MAX_GREP_FILE_BYTES) continue;
          const buf = Buffer.allocUnsafe(st.size);
          let readTotal = 0;
          while (readTotal < st.size) {
            const n = fs.readSync(fd, buf, readTotal, st.size - readTotal, readTotal);
            if (n <= 0) break;
            readTotal += n;
          }
          const slice = buf.subarray(0, readTotal);
          if (slice.includes(0)) continue;
          const lines = slice.toString('utf8').split(/\r\n|\n|\r/);
          for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            const hay = caseInsensitive ? line.toLowerCase() : line;
            if (hay.includes(needle)) {
              matches.push({ path: rel, line: i + 1, text: line.slice(0, 240) });
              if (matches.length >= MAX_GREP_MATCHES) {
                truncated = true;
                break;
              }
            }
          }
        } catch {
          // Skip unreadable or vanished files
        } finally {
          if (fd !== undefined) {
            try { fs.closeSync(fd); } catch { /* ignore */ }
          }
        }
      }
      if (entriesVisited >= MAX_GREP_ENTRIES || filesScanned >= MAX_GREP_FILES) truncated = true;
    } finally {
      dir.closeSync();
    }

    for (const child of childDirs) {
      if (dirsVisited >= MAX_GREP_DIRS || entriesVisited >= MAX_GREP_ENTRIES
        || filesScanned >= MAX_GREP_FILES || matches.length >= MAX_GREP_MATCHES) {
        truncated = true;
        break;
      }
      signal?.throwIfAborted?.();
      checkAll();
      let childFd;
      let pushed = false;
      try {
        try {
          childFd = openChildDirSync(dirFd, child.name);
        } catch (openErr) {
          if (CHILD_OPEN_SKIP_CODES.has(openErr?.code)) continue;
          throw openErr;
        }
        const childStat = fs.fstatSync(childFd, { bigint: true });
        if (!childStat.isDirectory()) continue;
        const childCanonical = path.join(canonicalDir, child.name);
        const entry = { fd: childFd, canonical: childCanonical, stat: childStat };
        verifyHandle(entry);
        activeStack.push(entry);
        pushed = true;
        await walkPinnedDir(childFd, childCanonical, child.rel, depth + 1, { verifyAncestors, verifyHandle, activeStack });
      } finally {
        if (pushed) activeStack.pop();
        if (childFd !== undefined) {
          try { fs.closeSync(childFd); } catch { /* ignore */ }
        }
      }
    }
    checkAll();
  }

  await withPinnedDirectory(binding, startSegments, async (startFd, startCanonical, helpers) => {
    const activeStack = [];
    await walkPinnedDir(startFd, startCanonical, startSegments.join('/'), 0, {
      ...helpers,
      activeStack,
    });
    helpers.verifyAncestors();
  });

  return JSON.stringify({
    query: needleRaw,
    matches,
    filesScanned,
    ...(truncated ? { truncated: true } : {}),
  });
}

export function sanitizeQaToolInput(name, rawInput) {
  const input = rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput) ? rawInput : {};
  switch (name) {
    case 'WebSearch': {
      const query = typeof input.query === 'string' ? input.query.trim().slice(0, 300) : '';
      if (!query) throw new Error('WebSearch requires a non-empty query');
      const limit = Number.isInteger(input.limit) ? Math.min(Math.max(input.limit, 1), 6) : 4;
      return { sanitized: { query, limit }, summary: query.slice(0, 120) };
    }
    case 'WebFetch': {
      const parsed = validatePublicHttpsUrl(input.url);
      const max_length = Number.isInteger(input.max_length) ? Math.min(Math.max(input.max_length, 500), 12_000) : 8000;
      const cleanUrl = parsed.toString();
      return { sanitized: { url: cleanUrl, max_length }, summary: redactUrlForSummary(cleanUrl) };
    }
    case 'ListDir': {
      const rel = typeof input.path === 'string' ? input.path.trim().slice(0, 256) : '.';
      splitRelativeSegments(rel);
      return { sanitized: { path: rel || '.' }, summary: (rel || '.').slice(0, 120) };
    }
    case 'Grep': {
      const pattern = typeof input.pattern === 'string' ? input.pattern.trim().slice(0, 200) : '';
      if (!pattern) throw new Error('Grep requires a non-empty search keyword');
      const rel = typeof input.path === 'string' ? input.path.trim().slice(0, 256) : '.';
      splitRelativeSegments(rel);
      const case_insensitive = input.case_insensitive !== false;
      return { sanitized: { pattern, path: rel || '.', case_insensitive }, summary: pattern.slice(0, 120) };
    }
    case 'FileRead': {
      const file_path = typeof input.file_path === 'string' ? input.file_path.trim().slice(0, 256) : '';
      const segs = splitRelativeSegments(file_path);
      if (segs.length === 0) throw new Error('FileRead requires a relative file_path');
      const offset = Number.isInteger(input.offset) && input.offset >= 0 ? Math.min(input.offset, 100_000) : 0;
      const limit = Number.isInteger(input.limit) ? Math.min(Math.max(input.limit, 1), MAX_READ_LINES) : MAX_READ_LINES;
      return { sanitized: { file_path: segs.join('/'), offset, limit }, summary: segs.join('/').slice(0, 120) };
    }
    default:
      throw new Error(`Unknown tool: ${String(name || '')}`);
  }
}

export async function buildDefaultReadingQaTools({ workspaceBinding, config, fetchImpl } = {}) {
  const defs = [];
  let hasWebTools = false;
  let hasLocalTools = false;

  if (config?.search?.disableWebResearch !== true) {
    hasWebTools = true;
    defs.push(
      {
        name: 'WebSearch',
        description: 'Search the web for authoritative facts, definitions, or up-to-date information. Use 1-2 targeted queries max.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Focused search query (max 300 chars)' },
            limit: { type: 'number', description: 'Max results (default 4, max 6)' },
          },
          required: ['query'],
        },
        execute: async (input, signal) => safePublicWebSearch(input.query, {
          limit: input.limit,
          config,
          signal,
          fetchImpl,
        }),
      },
      {
        name: 'WebFetch',
        description: 'Fetch readable text from a public https:// URL returned by WebSearch.',
        parameters: {
          type: 'object',
          properties: {
            url: { type: 'string', description: 'Public https:// URL to fetch' },
            max_length: { type: 'number', description: 'Max characters (default 8000, max 12000)' },
          },
          required: ['url'],
        },
        execute: async (input, signal) => safePublicFetch(input.url, {
          maxLength: input.max_length,
          signal,
          fetchImpl,
        }),
      },
    );
  }

  let pinnedBinding = null;
  if (typeof workspaceBinding?.rootFd === 'number' && !workspaceBinding.isClosed?.()) {
    try {
      await withPinnedDirectory(workspaceBinding, [], async () => { pinnedBinding = workspaceBinding; });
    } catch {
      pinnedBinding = null;
    }
  } else if (workspaceBinding?.rootDir && workspaceBinding?.boundRootIdentity) {
    const captured = capturePinnedWorkspaceBinding(workspaceBinding);
    if (captured) {
      // Standalone callers (e.g. unit tests) that pass a plain binding without a job-owned fd
      // get a validated identity snapshot; close the temporary descriptor after validation.
      captured.close();
      pinnedBinding = { rootDir: captured.rootDir, boundRootIdentity: captured.boundRootIdentity };
    }
  }

  if (pinnedBinding) {
    hasLocalTools = true;
    defs.push(
      {
        name: 'ListDir',
        description: 'List regular files and folders inside the current creation workspace (e.g. "." or "sources"). Read-only.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative path inside the creation workspace (default ".")' },
          },
        },
        execute: async (input) => listWorkspaceDirPinned(pinnedBinding, input.path),
      },
      {
        name: 'Grep',
        description: 'Search literal keywords across regular text files in the current creation workspace (including sources/ and sibling docs). Read-only.',
        parameters: {
          type: 'object',
          properties: {
            pattern: { type: 'string', description: 'Literal search keyword or phrase' },
            path: { type: 'string', description: 'Optional relative subdirectory inside workspace' },
            case_insensitive: { type: 'boolean', description: 'Case-insensitive search (default true)' },
          },
          required: ['pattern'],
        },
        execute: async (input, signal) => grepWorkspaceLiteralPinned(pinnedBinding, input.pattern, {
          relPath: input.path,
          caseInsensitive: input.case_insensitive !== false,
          signal,
        }),
      },
      {
        name: 'FileRead',
        description: 'Read a regular text file inside the current creation workspace (e.g. a file in sources/ or docs/). Read-only.',
        parameters: {
          type: 'object',
          properties: {
            file_path: { type: 'string', description: 'Relative file path inside the creation workspace' },
            offset: { type: 'number', description: 'Start line (0-based, default 0)' },
            limit: { type: 'number', description: 'Max lines to read (default 200, max 200)' },
          },
          required: ['file_path'],
        },
        execute: async (input) => readWorkspaceFilePinned(pinnedBinding, input.file_path, {
          offset: input.offset,
          limit: input.limit,
        }),
      },
    );
  }

  return { defs, hasWebTools, hasLocalTools };
}
