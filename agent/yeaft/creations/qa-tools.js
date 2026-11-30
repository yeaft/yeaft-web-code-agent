import dns from 'node:dns/promises';
import fs from 'node:fs';
import { constants as fsConstants } from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { setImmediate } from 'node:timers/promises';
import { Agent } from 'undici';

export const QA_TOOL_RESULT_MAX_BYTES = 12 * 1024;
const MAX_FETCH_RAW_BYTES = 64 * 1024;
const MAX_FETCH_REDIRECTS = 3;
const MAX_LIST_ENTRIES = 200;
const MAX_READ_BYTES = 64 * 1024;
const MAX_READ_LINES = 200;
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

/**
 * Determine whether an IPv4 or IPv6 address is strictly public (non-private,
 * non-loopback, non-link-local, non-CGNAT, non-multicast, non-reserved).
 */
export function isPublicIp(rawIp) {
  if (typeof rawIp !== 'string') return false;
  let ip = rawIp.trim().toLowerCase();
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx >= 0) ip = ip.slice(0, zoneIdx);

  // Unwrap IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1)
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
    if (a === 0) return false;                              // 0.0.0.0/8
    if (a === 10) return false;                             // 10.0.0.0/8
    if (a === 100 && b >= 64 && b <= 127) return false;     // 100.64.0.0/10 (CGNAT)
    if (a === 127) return false;                            // 127.0.0.0/8 (loopback)
    if (a === 169 && b === 254) return false;               // 169.254.0.0/16 (link-local / metadata)
    if (a === 172 && b >= 16 && b <= 31) return false;      // 172.16.0.0/12
    if (a === 192 && b === 0 && c === 0) return false;      // 192.0.0.0/24
    if (a === 192 && b === 0 && c === 2) return false;      // TEST-NET-1
    if (a === 192 && b === 168) return false;               // 192.168.0.0/16
    if (a === 198 && (b === 18 || b === 19)) return false;  // 198.18.0.0/15
    if (a === 198 && b === 51 && c === 100) return false;   // TEST-NET-2
    if (a === 203 && b === 0 && c === 113) return false;    // TEST-NET-3
    if (a >= 224) return false;                             // multicast & reserved
    return true;
  }

  if (net.isIPv6(ip)) {
    if (ip === '::' || ip === '::1') return false;
    // Expand first hextet
    const first = ip.split(':')[0] || '0';
    const val = parseInt(first, 16);
    if (!Number.isFinite(val)) return false;
    if ((val & 0xfe00) === 0xfc00) return false; // fc00::/7 (ULA)
    if ((val & 0xffc0) === 0xfe80) return false; // fe80::/10 (link-local)
    if ((val & 0xffc0) === 0xfec0) return false; // fec0::/10 (site-local)
    if ((val & 0xff00) === 0xff00) return false; // ff00::/8 (multicast)
    if (ip.startsWith('2001:db8:')) return false; // documentation
    // Only allow global unicast (2000::/3)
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
 * Public-egress-only HTTPS fetch with DNS-rebinding defense (custom lookup
 * checking every resolved IP on the actual socket connect), manual redirect
 * re-validation, and a hard raw-byte streaming cap.
 */
export async function safePublicFetch(rawUrl, { maxLength = 8000, signal, fetchImpl = globalThis.fetch } = {}) {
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
    for (let hop = 0; hop <= MAX_FETCH_REDIRECTS; hop++) {
      signal?.throwIfAborted?.();
      // Pre-validate DNS even when fetchImpl is mocked in tests
      if (!net.isIP(current.hostname)) {
        const records = await dns.lookup(current.hostname, { all: true, verbatim: true });
        if (!records.length || records.some(r => !isPublicIp(r.address))) {
          throw new Error('Blocked connection to non-public IP address');
        }
      }
      const res = await fetchImpl(current.toString(), {
        method: 'GET',
        redirect: 'manual',
        headers: {
          'User-Agent': 'YeaftReadingQA/1.0',
          'Accept': 'text/html,text/plain,application/json;q=0.9,*/*;q=0.1',
        },
        dispatcher,
        signal,
      });

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers?.get?.('location');
        await res.body?.cancel?.().catch?.(() => {});
        if (!location || hop === MAX_FETCH_REDIRECTS) {
          throw new Error('Too many redirects or missing redirect target');
        }
        current = validatePublicHttpsUrl(new URL(location, current).toString());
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
          while (total < MAX_FETCH_RAW_BYTES) {
            signal?.throwIfAborted?.();
            const { done, value } = await reader.read();
            if (done) break;
            if (!value) continue;
            const remaining = MAX_FETCH_RAW_BYTES - total;
            chunks.push(value.byteLength > remaining ? value.subarray(0, remaining) : value);
            total += Math.min(value.byteLength, remaining);
          }
        } finally {
          await reader.cancel().catch(() => {});
        }
      } else {
        const text = await res.text();
        chunks.push(Buffer.from(text, 'utf8').subarray(0, MAX_FETCH_RAW_BYTES));
      }

      const decoded = Buffer.concat(chunks).toString('utf8');
      const cleaned = contentType.includes('html') ? stripHtmlToText(decoded) : decoded;
      const limit = Math.min(Math.max(Number(maxLength) || 8000, 500), 12_000);
      return JSON.stringify({
        url: redactUrlForSummary(current.toString()),
        content: cleaned.slice(0, limit),
        truncated: cleaned.length > limit || total >= MAX_FETCH_RAW_BYTES,
      });
    }
    throw new Error('Redirect limit exceeded');
  } finally {
    await dispatcher.close().catch(() => {});
  }
}

/**
 * Verify that `rootDir` matches `boundRootIdentity` (if recorded) and has no
 * symlinks in its canonical path.
 */
function verifyPinnedRoot(rootDir, boundRootIdentity) {
  if (typeof rootDir !== 'string' || !rootDir.trim() || !path.isAbsolute(rootDir) || rootDir.includes('\0')) {
    return null;
  }
  try {
    const flags = fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0) | (fsConstants.O_NOFOLLOW ?? 0);
    const fd = fs.openSync(rootDir, flags);
    try {
      const st = fs.fstatSync(fd, { bigint: true });
      if (!st.isDirectory()) return null;
      const real = fs.realpathSync(rootDir);
      if (real !== rootDir) return null;
      if (boundRootIdentity != null) {
        if (String(st.dev) !== String(boundRootIdentity.dev) || String(st.ino) !== String(boundRootIdentity.ino)) {
          return null;
        }
      }
      return { rootDir: real, dev: st.dev, ino: st.ino };
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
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
 * Walk segments from a verified workspace root, rejecting any symlink or
 * directory identity drift along the way.
 */
function walkVerifiedDir(pinned, segments) {
  const rootCheck = verifyPinnedRoot(pinned.rootDir, { dev: pinned.dev, ino: pinned.ino });
  if (!rootCheck) throw new Error('Workspace root is no longer valid');
  let cur = pinned.rootDir;
  for (const seg of segments) {
    cur = path.join(cur, seg);
    const st = fs.lstatSync(cur);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error('Target is not a regular directory in workspace');
    }
  }
  return cur;
}

function listWorkspaceDir(pinned, rawRelPath = '.') {
  const segments = splitRelativeSegments(rawRelPath);
  const targetDir = walkVerifiedDir(pinned, segments);
  const dirents = fs.readdirSync(targetDir, { withFileTypes: true });
  const entries = [];
  let truncated = false;
  for (const d of dirents) {
    if (d.name.startsWith('.') || SKIP_DIRS.has(d.name)) continue;
    // Never follow symlinks or stat symlink targets
    if (d.isSymbolicLink()) continue;
    if (entries.length >= MAX_LIST_ENTRIES) {
      truncated = true;
      break;
    }
    const rel = segments.length ? `${segments.join('/')}/${d.name}` : d.name;
    if (d.isDirectory()) entries.push({ path: `${rel}/`, type: 'dir' });
    else if (d.isFile()) entries.push({ path: rel, type: 'file' });
  }
  entries.sort((a, b) => (a.type === b.type ? a.path.localeCompare(b.path) : (a.type === 'dir' ? -1 : 1)));
  return JSON.stringify({
    path: segments.length ? segments.join('/') : '.',
    entries,
    ...(truncated ? { truncated: true } : {}),
  });
}

function readWorkspaceFile(pinned, rawRelPath, { offset = 0, limit = MAX_READ_LINES } = {}) {
  const segments = splitRelativeSegments(rawRelPath);
  if (segments.length === 0) throw new Error('File path is required');
  const fileName = segments[segments.length - 1];
  if (BINARY_EXTS.has(path.extname(fileName).toLowerCase())) {
    throw new Error('Binary files cannot be read as text');
  }
  const parentDir = walkVerifiedDir(pinned, segments.slice(0, -1));
  const targetFile = path.join(parentDir, fileName);
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  const fd = fs.openSync(targetFile, flags);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      throw new Error('Target is not a regular file');
    }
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
}

async function grepWorkspaceLiteral(pinned, query, { relPath = '.', caseInsensitive = true, signal } = {}) {
  const needleRaw = String(query || '').trim();
  if (!needleRaw || needleRaw.length > 200) throw new Error('Search keyword must be 1-200 characters');
  const needle = caseInsensitive ? needleRaw.toLowerCase() : needleRaw;
  const startSegments = splitRelativeSegments(relPath);
  const startDir = walkVerifiedDir(pinned, startSegments);

  const matches = [];
  let filesScanned = 0;
  let truncated = false;
  const queue = [{ dir: startDir, relPrefix: startSegments.join('/'), depth: 0 }];

  while (queue.length > 0 && matches.length < MAX_GREP_MATCHES && filesScanned < MAX_GREP_FILES) {
    signal?.throwIfAborted?.();
    const { dir, relPrefix, depth } = queue.shift();
    let dirents;
    try {
      dirents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const d of dirents) {
      if (matches.length >= MAX_GREP_MATCHES || filesScanned >= MAX_GREP_FILES) {
        truncated = true;
        break;
      }
      if (d.name.startsWith('.') || SKIP_DIRS.has(d.name) || d.isSymbolicLink()) continue;
      const rel = relPrefix ? `${relPrefix}/${d.name}` : d.name;
      const full = path.join(dir, d.name);
      if (d.isDirectory()) {
        if (depth < MAX_GREP_DEPTH) queue.push({ dir: full, relPrefix: rel, depth: depth + 1 });
        continue;
      }
      if (!d.isFile() || BINARY_EXTS.has(path.extname(d.name).toLowerCase())) continue;

      filesScanned++;
      if (filesScanned % 16 === 0) {
        await setImmediate();
        signal?.throwIfAborted?.();
      }

      let fd;
      try {
        const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
        fd = fs.openSync(full, flags);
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
        // Skip unreadable or vanished files safely
      } finally {
        if (fd !== undefined) {
          try { fs.closeSync(fd); } catch { /* ignore */ }
        }
      }
    }
  }

  return JSON.stringify({
    query: needleRaw,
    matches,
    filesScanned,
    ...(truncated ? { truncated: true } : {}),
  });
}

/**
 * Validate and sanitize a model tool call before emitting progress, executing,
 * or replaying to the provider.
 */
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
    const { default: webSearchTool } = await import('../tools/web-search.js');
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
        execute: async (input, signal) => webSearchTool.execute(
          { query: input.query, limit: input.limit },
          { config, signal },
        ),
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

  const pinned = workspaceBinding?.rootDir
    ? verifyPinnedRoot(workspaceBinding.rootDir, workspaceBinding.boundRootIdentity)
    : null;

  if (pinned) {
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
        execute: async (input) => listWorkspaceDir(pinned, input.path),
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
        execute: async (input, signal) => grepWorkspaceLiteral(pinned, input.pattern, {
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
        execute: async (input) => readWorkspaceFile(pinned, input.file_path, {
          offset: input.offset,
          limit: input.limit,
        }),
      },
    );
  }

  return { defs, hasWebTools, hasLocalTools };
}
