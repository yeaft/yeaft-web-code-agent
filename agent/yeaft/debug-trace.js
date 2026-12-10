/**
 * debug-trace.js — file-backed debug trace for Yeaft
 *
 * Stores bounded request traces on disk without SQLite. New requests use a
 * small `meta.json` plus append-only `events.jsonl` under:
 *   <yeaftDir>/sessions/<sessionId>/debug/requests/<requestKey>/
 *
 * Loop requests remain base-plus-delta records, so cumulative messages are not
 * repeated. Legacy `trace.json` requests stay readable. Debug history is
 * best-effort: failures are logged and never allowed to stop the agent.
 */

import { createReadStream, promises as fsp } from 'fs';
import { basename, dirname, extname, join, relative, resolve, sep } from 'path';
import { createHash, randomUUID } from 'crypto';
import { createInterface } from 'readline';
import { readSessionTurnDeletions } from './conversation/turn-deletion-journal.js';

const TRACE_VERSION = 3;
const REQUEST_RETENTION = 10;
const MAX_HISTORY_LIMIT = 5;
// Debug records are diagnostic source data. They deliberately do not inherit
// model-context or ordinary history budgets, and explicit detail transport is
// chunked instead of truncating persisted values.
const TRACE_APPEND_BATCH_MS = 100;
const MAX_SEARCH_PATTERN_CHARS = 300;

function isPlainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

function safeDirComponent(value, fallback = 'unknown') {
  const raw = String(value || '').trim();
  if (!raw) return fallback;
  return raw.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 120) || fallback;
}

function storageDirComponent(value, fallback = 'unknown') {
  const raw = String(value || '').trim();
  if (!raw) return fallback;
  if (/^[a-zA-Z0-9._-]+$/.test(raw) && Buffer.byteLength(raw, 'utf8') <= 200) return raw;
  const prefix = raw.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 80) || fallback;
  const digest = createHash('sha256').update(raw).digest('hex');
  return `${prefix}-${digest}`;
}

function fileTraceRoot(inputPath) {
  const raw = String(inputPath || '').trim();
  if (!raw) return null;
  // Back-compat: callers and tests historically pass a concrete debug.db
  // path. Do NOT collapse that to dirname(raw), or unrelated temp DB paths all
  // share /tmp/debug and traces bleed across tests/sessions. Explicit dirPath
  // callers pass the Yeaft root and get session-adjacent paths.
  return extname(basename(raw)) ? `${raw}.files` : raw;
}

async function ensureDir(dir) {
  await fsp.mkdir(dir, { recursive: true });
}

async function atomicWriteText(filePath, text) {
  await ensureDir(dirname(filePath));
  const tmp = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  await fsp.writeFile(tmp, text, 'utf8');
  await fsp.rename(tmp, filePath);
}

async function readJson(filePath) {
  try {
    return JSON.parse(await fsp.readFile(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function compileTraceSearchRegex(search) {
  const raw = typeof search === 'string' ? search.trim() : '';
  if (!raw) return null;
  if (raw.length > MAX_SEARCH_PATTERN_CHARS) {
    throw new Error(`Debug search regex is too long; max ${MAX_SEARCH_PATTERN_CHARS} characters`);
  }
  let pattern = raw;
  let flags = 'i';
  const slashForm = raw.match(/^\/(.*)\/([a-z]*)$/);
  if (slashForm) {
    pattern = slashForm[1];
    flags = slashForm[2] || '';
  }
  if (regexHasUnsafeQuantifiedGroup(pattern)) {
    throw new Error('Debug search regex contains an unsafe quantified group; refine the pattern');
  }
  const allowed = new Set(['d', 'g', 'i', 'm', 's', 'u', 'v', 'y']);
  const uniqueFlags = [];
  for (const ch of flags) {
    if (!allowed.has(ch)) throw new Error(`Invalid debug search regex flag: ${ch}`);
    if (!uniqueFlags.includes(ch)) uniqueFlags.push(ch);
  }
  if (!slashForm && !uniqueFlags.includes('i')) uniqueFlags.push('i');
  const stableFlags = uniqueFlags.filter(ch => ch !== 'g' && ch !== 'y').join('');
  return new RegExp(pattern, stableFlags);
}

function regexHasUnsafeQuantifiedGroup(pattern) {
  const groupBody = String.raw`(?:[^()\\]|\\.|\[[^\]]*\]|\([^()]*\))*`;
  const nestedQuantifier = new RegExp(String.raw`\(${groupBody}[+*{]${groupBody}\)\s*[+*{]`);
  const quantifiedAlternation = new RegExp(String.raw`\(${groupBody}\|${groupBody}\)\s*[+*{]`);
  return nestedQuantifier.test(pattern) || quantifiedAlternation.test(pattern);
}

function buildTraceSearchDocument(trace) {
  const loops = Array.isArray(trace?.loops) ? trace.loops : [];
  const tools = Array.isArray(trace?.tools) ? trace.tools : [];
  const toolNames = [
    ...tools.map(t => t?.toolName || t?.name || '').filter(Boolean),
    ...(Array.isArray(trace?.toolNames) ? trace.toolNames : []),
  ].join(' ');
  const loopModels = [
    ...loops.map(l => l?.model || '').filter(Boolean),
    ...(Array.isArray(trace?.loopModels) ? trace.loopModels : []),
  ].join(' ');
  const stopReasons = [
    ...loops.map(l => l?.stopReason || '').filter(Boolean),
    ...(Array.isArray(trace?.stopReasons) ? trace.stopReasons : []),
    trace?.finalStopReason || '',
  ].filter(Boolean).join(' ');
  return [
    trace?.requestId,
    trace?.traceId,
    trace?.messageId,
    trace?.sessionId,
    trace?.vpId,
    trace?.threadId,
    trace?.mode,
    trace?.userPrompt,
    loopModels,
    stopReasons,
    toolNames,
  ].filter(v => v != null && v !== '').map(String).join('\n').slice(0, 20_000);
}

function traceMatchesRegex(trace, regex) {
  if (!regex) return true;
  try {
    return regex.test(buildTraceSearchDocument(trace));
  } catch {
    return false;
  }
}

function cloneJsonValue(value) {
  if (value == null) return value;
  try { return JSON.parse(JSON.stringify(value)); }
  catch { return null; }
}

function normalizeUsage(usage = {}, fallback = {}) {
  const inputTokens = Number.isFinite(Number(usage?.inputTokens)) ? Number(usage.inputTokens) : Number(fallback.inputTokens || 0);
  const outputTokens = Number.isFinite(Number(usage?.outputTokens)) ? Number(usage.outputTokens) : Number(fallback.outputTokens || 0);
  const cacheReadTokens = Number.isFinite(Number(usage?.cacheReadTokens)) ? Number(usage.cacheReadTokens) : Number(fallback.cacheReadTokens || 0);
  const cacheWriteTokens = Number.isFinite(Number(usage?.cacheWriteTokens)) ? Number(usage.cacheWriteTokens) : Number(fallback.cacheWriteTokens || 0);
  const totalInputTokens = Number.isFinite(Number(usage?.totalInputTokens))
    ? Number(usage.totalInputTokens)
    : inputTokens + cacheReadTokens + cacheWriteTokens;
  return {
    inputTokens,
    outputTokens,
    ...(Number.isFinite(usage?.reasoningTokens) ? { reasoningTokens: usage.reasoningTokens } : {}),
    cacheReadTokens,
    cacheWriteTokens,
    totalInputTokens,
    totalTokens: Number.isFinite(Number(usage?.totalTokens))
      ? Number(usage.totalTokens)
      : totalInputTokens + outputTokens,
  };
}

function stableEqual(a, b) {
  try { return JSON.stringify(a) === JSON.stringify(b); }
  catch { return false; }
}

function cloneRawValue(value) {
  if (value == null) return value;
  return typeof value === 'string' ? value : cloneJsonValue(value);
}

function buildRawMessagesDelta(previousMessages, nextMessages) {
  if (!Array.isArray(nextMessages)) return null;
  const priorMessages = Array.isArray(previousMessages) ? previousMessages : [];
  const prefix = messagesPrefixLength(priorMessages, nextMessages);
  if (prefix === priorMessages.length && prefix <= nextMessages.length) {
    return { messagesFrom: prefix, messagesAppend: cloneRawValue(nextMessages.slice(prefix)) };
  }
  return { messagesFrom: 0, messagesAppend: cloneRawValue(nextMessages) };
}

function rawRequestMessageKey(body) {
  if (!isPlainObject(body)) return null;
  if (Array.isArray(body.messages)) return 'messages';
  if (Array.isArray(body.input)) return 'input';
  return null;
}

function buildInitialRawRequestDelta(value) {
  if (value == null) return null;
  if (typeof value === 'string') return { replacement: value };
  if (!isPlainObject(value)) return { replacement: cloneRawValue(value) };
  const delta = { set: {}, body: {} };
  for (const [key, item] of Object.entries(value)) {
    if (key === 'body') continue;
    delta.set[key] = cloneRawValue(item);
  }
  const body = isPlainObject(value.body) ? value.body : null;
  if (body && ['input', 'messages'].some(key => Object.hasOwn(body, key) && !Array.isArray(body[key]))) {
    return { replacement: cloneRawValue(value) };
  }
  if (body) {
    for (const [key, bodyValue] of Object.entries(body)) {
      if (key === 'messages' || key === 'input') continue;
      delta.body[key] = cloneRawValue(bodyValue);
    }
    const messageKey = rawRequestMessageKey(body);
    if (messageKey) {
      delta.body.messagesKey = messageKey;
      Object.assign(delta.body, buildRawMessagesDelta([], body[messageKey]) || {});
    }
  } else if (Object.prototype.hasOwnProperty.call(value, 'body')) {
    delta.set.body = cloneRawValue(value.body);
  }
  if (Object.keys(delta.set).length === 0) delete delta.set;
  if (Object.keys(delta.body).length === 0) delete delta.body;
  if (!delta.set && !delta.body) return null;
  return delta;
}

function rawComparableRequest(value) {
  if (value == null) return null;
  if (!isPlainObject(value)) return value;
  const out = { ...value };
  if (isPlainObject(value.body)) out.body = { ...value.body };
  return out;
}

function buildRawRequestDelta(previous, next) {
  if (next == null) return previous == null ? null : { replacement: null };
  if (previous == null) return buildInitialRawRequestDelta(next);
  const comparablePrevious = rawComparableRequest(previous);
  const comparableNext = rawComparableRequest(next);
  if (typeof comparablePrevious === 'string' || typeof comparableNext === 'string') {
    return comparablePrevious === comparableNext ? null : { replacement: cloneRawValue(comparableNext) };
  }
  if (!isPlainObject(comparablePrevious) || !isPlainObject(comparableNext)) {
    return stableEqual(comparablePrevious, comparableNext) ? null : { replacement: cloneRawValue(comparableNext) };
  }

  const delta = { set: {}, body: {} };
  for (const key of Object.keys(comparableNext)) {
    if (key === 'body') continue;
    if (!stableEqual(comparablePrevious[key], comparableNext[key])) delta.set[key] = cloneRawValue(comparableNext[key]);
  }
  for (const key of Object.keys(comparablePrevious)) {
    if (key !== 'body' && !Object.prototype.hasOwnProperty.call(comparableNext, key)) delta.set[key] = null;
  }

  const prevBody = isPlainObject(comparablePrevious.body) ? comparablePrevious.body : null;
  const nextBody = isPlainObject(comparableNext.body) ? comparableNext.body : null;
  if (prevBody && nextBody && (rawRequestMessageKey(prevBody) !== rawRequestMessageKey(nextBody)
      || [prevBody, nextBody].some(body => ['input', 'messages'].some(key => Object.hasOwn(body, key) && !Array.isArray(body[key]))))) {
    return stableEqual(comparablePrevious, comparableNext) ? null : { replacement: cloneRawValue(comparableNext) };
  }
  if (prevBody && nextBody) {
    for (const key of Object.keys(nextBody)) {
      if (key === 'messages' || key === 'input') continue;
      if (!stableEqual(prevBody[key], nextBody[key])) delta.body[key] = cloneRawValue(nextBody[key]);
    }
    for (const key of Object.keys(prevBody)) {
      if (key !== 'messages' && key !== 'input' && !Object.prototype.hasOwnProperty.call(nextBody, key)) delta.body[key] = null;
    }
    const prevMessages = Array.isArray(prevBody.messages) ? prevBody.messages : prevBody.input;
    const nextMessages = Array.isArray(nextBody.messages) ? nextBody.messages : nextBody.input;
    const msgDelta = buildRawMessagesDelta(prevMessages, nextMessages);
    if (msgDelta) Object.assign(delta.body, msgDelta);
  } else if (!stableEqual(previous.body, next.body)) {
    delta.set.body = cloneRawValue(next.body);
  }

  if (Object.keys(delta.set).length === 0) delete delta.set;
  if (Object.keys(delta.body).length === 0) delete delta.body;
  if (!delta.set && !delta.body) return null;
  return delta;
}

export function applyRawRequestDelta(previous, delta) {
  if (!delta) return previous ?? null;
  if (Object.prototype.hasOwnProperty.call(delta, 'base')) return cloneJsonValue(delta.base) ?? delta.base ?? null;
  if (Object.prototype.hasOwnProperty.call(delta, 'replacement')) return cloneJsonValue(delta.replacement) ?? delta.replacement ?? null;
  const next = isPlainObject(previous) ? cloneJsonValue(previous) || {} : {};
  if (isPlainObject(delta.set)) {
    for (const [key, value] of Object.entries(delta.set)) next[key] = cloneJsonValue(value) ?? value;
  }
  if (isPlainObject(delta.body)) {
    const body = isPlainObject(next.body) ? { ...next.body } : {};
    for (const [key, value] of Object.entries(delta.body)) {
      if (key === 'messagesFrom' || key === 'messagesAppend' || key === 'messages' || key === 'messagesKey') continue;
      body[key] = cloneJsonValue(value) ?? value;
    }
    const messageKey = delta.body.messagesKey === 'messages' || delta.body.messagesKey === 'input'
      ? delta.body.messagesKey
      : (Array.isArray(body.messages) || Object.prototype.hasOwnProperty.call(delta.body, 'messages') ? 'messages' : 'input');
    if (Array.isArray(delta.body.messages)) {
      body[messageKey] = cloneJsonValue(delta.body.messages) || [];
    } else if (Array.isArray(delta.body.messagesAppend)) {
      const existing = Array.isArray(body[messageKey]) ? body[messageKey] : [];
      const from = Number.isFinite(Number(delta.body.messagesFrom)) ? Number(delta.body.messagesFrom) : existing.length;
      body[messageKey] = existing.slice(0, from).concat(cloneJsonValue(delta.body.messagesAppend) || []);
    } else if (Object.prototype.hasOwnProperty.call(delta.body, 'messagesAppend')) {
      // Preserve legacy non-array values written by older bounded traces.
      body[messageKey] = cloneJsonValue(delta.body.messagesAppend) ?? delta.body.messagesAppend;
    }
    next.body = body;
  }
  return next;
}

function messagesPrefixLength(prevMessages, nextMessages) {
  if (!Array.isArray(prevMessages) || !Array.isArray(nextMessages)) return 0;
  const max = Math.min(prevMessages.length, nextMessages.length);
  let i = 0;
  for (; i < max; i++) {
    if (!stableEqual(prevMessages[i], nextMessages[i])) break;
  }
  return i;
}

function normalizeRequestInputBreakdown(value) {
  if (!value || typeof value !== 'object') return null;
  const normalized = {};
  for (const key of [
    'systemPromptTokens',
    'historyMessageTokens',
    'toolDefinitionTokens',
    'currentTurnTokens',
    'totalEstimatedTokens',
  ]) {
    const number = Number(value[key]);
    normalized[key] = Number.isFinite(number) && number >= 0 ? Math.floor(number) : 0;
  }
  return normalized;
}

function buildRequestSnapshot(info = {}) {
  return {
    systemPrompt: String(info.systemPrompt || ''),
    messages: Array.isArray(info.messages) ? cloneJsonValue(info.messages) : [],
    requestInputBreakdown: normalizeRequestInputBreakdown(info.requestInputBreakdown),
    // Own the latest snapshot: adapters/callers may extend their message array
    // after endTurn. Keeping that live reference would silently skip raw deltas.
    rawRequest: cloneRawValue(info.rawRequest) ?? null,
  };
}

function buildRequestDelta(previous, next) {
  if (!previous) {
    const delta = {
      base: true,
      systemPrompt: next.systemPrompt || '',
      messages: Array.isArray(next.messages) ? next.messages : [],
      requestInputBreakdown: next.requestInputBreakdown || null,
    };
    const rawRequestDelta = buildRawRequestDelta(null, next.rawRequest);
    if (rawRequestDelta) delta.rawRequestDelta = rawRequestDelta;
    return delta;
  }
  const delta = {};
  if ((next.systemPrompt || '') !== (previous.systemPrompt || '')) {
    delta.systemPrompt = next.systemPrompt || '';
  }
  if (!stableEqual(next.requestInputBreakdown || null, previous.requestInputBreakdown || null)) {
    delta.requestInputBreakdown = next.requestInputBreakdown || null;
  }
  const prevMessages = Array.isArray(previous.messages) ? previous.messages : [];
  const nextMessages = Array.isArray(next.messages) ? next.messages : [];
  const prefix = messagesPrefixLength(prevMessages, nextMessages);
  if (prefix === prevMessages.length && prefix <= nextMessages.length) {
    const appended = nextMessages.slice(prefix);
    delta.messagesFrom = prefix;
    delta.messagesAppend = appended;
  } else {
    delta.messages = nextMessages;
  }
  const rawRequestDelta = buildRawRequestDelta(previous.rawRequest, next.rawRequest);
  if (rawRequestDelta) delta.rawRequestDelta = rawRequestDelta;
  return delta;
}

function applyRequestDelta(previous, delta = {}) {
  const base = previous || { systemPrompt: '', messages: [], requestInputBreakdown: null, rawRequest: null };
  const next = {
    systemPrompt: base.systemPrompt || '',
    messages: Array.isArray(base.messages) ? [...base.messages] : [],
    requestInputBreakdown: normalizeRequestInputBreakdown(base.requestInputBreakdown),
    rawRequest: base.rawRequest ?? null,
  };
  if (delta.base) {
    const nextBase = {
      systemPrompt: delta.systemPrompt || '',
      messages: Array.isArray(delta.messages) ? delta.messages : [],
      requestInputBreakdown: normalizeRequestInputBreakdown(delta.requestInputBreakdown),
      rawRequest: Object.prototype.hasOwnProperty.call(delta, 'rawRequest') ? delta.rawRequest : null,
    };
    if (Object.prototype.hasOwnProperty.call(delta, 'rawRequestDelta')) {
      nextBase.rawRequest = applyRawRequestDelta(null, delta.rawRequestDelta);
    }
    return nextBase;
  }
  if (typeof delta.systemPrompt === 'string') next.systemPrompt = delta.systemPrompt;
  if (Object.prototype.hasOwnProperty.call(delta, 'requestInputBreakdown')) {
    next.requestInputBreakdown = normalizeRequestInputBreakdown(delta.requestInputBreakdown);
  }
  if (Array.isArray(delta.messages)) {
    next.messages = delta.messages;
  } else if (Array.isArray(delta.messagesAppend)) {
    const from = Number.isFinite(Number(delta.messagesFrom)) ? Number(delta.messagesFrom) : next.messages.length;
    next.messages = next.messages.slice(0, from).concat(delta.messagesAppend);
  }
  if (Object.prototype.hasOwnProperty.call(delta, 'rawRequestDelta')) next.rawRequest = applyRawRequestDelta(next.rawRequest, delta.rawRequestDelta);
  return next;
}

export function reconstructDebugRawRequest(baseRawRequest, requestDelta) {
  if (!requestDelta || !Object.prototype.hasOwnProperty.call(requestDelta, 'rawRequestDelta')) {
    return baseRawRequest ?? null;
  }
  return applyRawRequestDelta(baseRawRequest ?? null, requestDelta.rawRequestDelta);
}

function sessionRequestsDir(rootDir, sessionId) {
  if (sessionId) return join(rootDir, 'sessions', storageDirComponent(sessionId, 'session'), 'debug', 'requests');
  return join(rootDir, 'debug', 'requests');
}

function legacySessionRequestsDir(rootDir, sessionId) {
  if (sessionId) return join(rootDir, 'sessions', safeDirComponent(sessionId), 'debug', 'requests');
  return join(rootDir, 'debug', 'requests');
}

function sessionRequestDirs(rootDir, sessionId) {
  const current = sessionRequestsDir(rootDir, sessionId);
  const legacy = legacySessionRequestsDir(rootDir, sessionId);
  return current === legacy ? [current] : [current, legacy];
}

function requestFilePath(requestDir) {
  return join(requestDir, 'trace.json');
}

function requestMetaPath(requestDir) {
  return join(requestDir, 'meta.json');
}

function requestEventsPath(requestDir) {
  return join(requestDir, 'events.jsonl');
}

function requestDirFor(rootDir, sessionId, requestKey) {
  return join(sessionRequestsDir(rootDir, sessionId), storageDirComponent(requestKey, 'request'));
}

function tracePathFor(rootDir, sessionId, requestKey) {
  return requestFilePath(requestDirFor(rootDir, sessionId, requestKey));
}

function turnLocatorName(turnId) {
  const raw = String(turnId || 'turn');
  const digest = createHash('sha256').update(raw).digest('hex').slice(0, 16);
  return `${safeDirComponent(raw, 'turn')}-${digest}.json`;
}

function turnLocatorPath(rootDir, sessionId, turnId) {
  return join(sessionRequestsDir(rootDir, sessionId), '..', 'turns', turnLocatorName(turnId));
}

function serializableTraceMeta(trace) {
  const loops = Array.isArray(trace?.loops) ? trace.loops : [];
  const tools = Array.isArray(trace?.tools) ? trace.tools : [];
  const usage = loops.reduce((acc, loop) => {
    const normalized = normalizeUsage(loop?.usage || {});
    acc.totalMs += Number(loop?.latencyMs || 0);
    acc.totalTokens += Number(normalized.totalTokens || 0);
    acc.summaryInputTokens += Number(normalized.totalInputTokens || 0);
    acc.summaryOutputTokens += Number(normalized.outputTokens || 0);
    return acc;
  }, { totalMs: 0, totalTokens: 0, summaryInputTokens: 0, summaryOutputTokens: 0 });
  const meta = {
    ...trace,
    loopCount: loops.length,
    toolCount: tools.length,
    ...usage,
    loopModels: [...new Set(loops.map(loop => loop?.model).filter(Boolean))],
    stopReasons: [...new Set(loops.map(loop => loop?.stopReason).filter(Boolean))],
    toolNames: [...new Set(tools.map(tool => tool?.toolName || tool?.name).filter(Boolean))],
  };
  delete meta._lastSnapshot;
  delete meta._persistedFormat;
  delete meta._persistedRequestDir;
  delete meta._payloadReleased;
  delete meta._failedAppend;
  delete meta.baseRequest;
  delete meta.loops;
  delete meta.tools;
  return meta;
}

function traceMatchesIdentity(trace, sessionId, turnId) {
  return !!trace
    && trace.sessionId === sessionId
    && (trace.requestId === turnId || trace.traceId === turnId);
}

function exactIds(ids) {
  return new Set((Array.isArray(ids) || ids instanceof Set ? [...ids] : [])
    .filter(id => typeof id === 'string' && id.length > 0));
}

function turnTombstones(ids) {
  return { turnIds: exactIds(ids?.turnIds), messageIds: exactIds(ids?.messageIds) };
}

function readSessionTraceTombstones(ownerRoot, sessionId) {
  const { operations } = readSessionTurnDeletions(ownerRoot, sessionId);
  return {
    turnIds: new Set(operations.flatMap(op => op.executionIds)),
    messageIds: new Set(operations.flatMap(op => [...op.messageIds, ...op.clientMessageIds])),
  };
}

function matchesTurnTombstones(trace, ids) {
  return !!ids && (ids.turnIds.has(trace.requestId) || ids.turnIds.has(trace.traceId)
    || ids.messageIds.has(trace.messageId));
}

// Unlike best-effort debug reads, deletion must report I/O errors so the
// caller can retry physical cleanup while the canonical tombstone hides it.
async function readJsonForDeletion(filePath) {
  try {
    if (!(await fsp.lstat(filePath)).isFile()) return null;
    return JSON.parse(await fsp.readFile(filePath, 'utf8'));
  } catch (err) {
    if (err?.code === 'ENOENT' || err instanceof SyntaxError) return null;
    throw err;
  }
}

async function listDeletionDir(rootDir, dir) {
  // Treat the configured storage root as trusted, but do not follow links in
  // the Session directory tree (including the legacy Session path).
  try {
    let path = rootDir;
    for (const component of relative(rootDir, dir).split(sep)) {
      if (component === '..') return [];
      path = join(path, component);
      if (!(await fsp.lstat(path)).isDirectory()) return [];
    }
    return await fsp.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return [];
    throw err;
  }
}

async function prepareJsonlAppend(filePath) {
  let text;
  try { text = await fsp.readFile(filePath, 'utf8'); }
  catch { return; }
  if (!text || text.endsWith('\n')) return;
  const lastNewline = text.lastIndexOf('\n');
  const tail = text.slice(lastNewline + 1);
  try {
    JSON.parse(tail);
    await fsp.appendFile(filePath, '\n', 'utf8');
  } catch {
    const validPrefix = lastNewline >= 0 ? text.slice(0, lastNewline + 1) : '';
    await fsp.truncate(filePath, Buffer.byteLength(validPrefix, 'utf8'));
  }
}

async function readJsonLines(filePath) {
  let text;
  try { text = await fsp.readFile(filePath, 'utf8'); }
  catch { return []; }
  const records = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { records.push(JSON.parse(line)); }
    catch { /* A process can leave one torn final append; prior records remain valid. */ }
  }
  return records;
}

async function countRequestEvents(requestDir) {
  const meta = await readJson(requestMetaPath(requestDir));
  if (!meta?.requestId) {
    const legacy = await readJson(requestFilePath(requestDir));
    return {
      loopCount: Array.isArray(legacy?.loops) ? legacy.loops.length : 0,
      toolCount: Array.isArray(legacy?.tools) ? legacy.tools.length : 0,
    };
  }
  let loopCount = 0;
  let toolCount = 0;
  const loopIds = new Set();
  const toolIds = new Set();
  const stream = createReadStream(requestEventsPath(requestDir), { encoding: 'utf8' });
  stream.on('error', () => {});
  try {
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    for await (const line of lines) {
      if (!line.trim()) continue;
      try {
        const event = JSON.parse(line);
        if (event?.type === 'loop' && event.record) {
          const id = event.record.turnRowId || event.record.loopInstanceId || `${event.record.loopNumber || 0}`;
          if (!loopIds.has(id)) { loopIds.add(id); loopCount += 1; }
        } else if (event?.type === 'tool' && event.record) {
          const id = event.record.id || `${event.record.turnRowId || ''}:${event.record.toolCallId || ''}`;
          if (!toolIds.has(id)) { toolIds.add(id); toolCount += 1; }
        }
      } catch { /* Ignore one torn final append. */ }
    }
  } catch { /* Missing/unreadable event file counts as empty. */ }
  return { loopCount, toolCount };
}

async function readRequestDir(requestDir) {
  const meta = await readJson(requestMetaPath(requestDir));
  if (!meta?.requestId) {
    const legacy = await readJson(requestFilePath(requestDir));
    return legacy ? { ...legacy, _persistedFormat: 'legacy', _persistedRequestDir: requestDir } : null;
  }
  const trace = { ...meta, _persistedFormat: 'events', _persistedRequestDir: requestDir, baseRequest: meta.legacyBaseRequest || null, loops: [], tools: [] };
  delete trace.legacyBaseRequest;
  const loopById = new Map();
  const toolById = new Map();
  for (const event of await readJsonLines(requestEventsPath(requestDir))) {
    const record = event?.record;
    if (event?.type === 'loop' && record) {
      const key = record.turnRowId || record.loopInstanceId || `${record.loopNumber || 0}`;
      loopById.set(key, record);
    } else if (event?.type === 'tool' && record) {
      const key = record.id || `${record.turnRowId || ''}:${record.toolCallId || ''}`;
      toolById.set(key, record);
    }
  }
  trace.loops = Array.from(loopById.values()).sort((a, b) => (a.loopNumber || 0) - (b.loopNumber || 0) || String(a.turnRowId || '').localeCompare(String(b.turnRowId || '')));
  trace.tools = Array.from(toolById.values()).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  if (trace.loops.length > 0) {
    const last = trace.loops.at(-1);
    trace.closedAt = meta.closedAt || last.at || null;
    trace.updatedAt = Math.max(Number(meta.updatedAt || 0), Number(last.at || 0));
  }
  return trace;
}

function summarizeTrace(trace, detailsLoaded = false) {
  const loops = Array.isArray(trace?.loops) ? trace.loops : [];
  const usage = loops.reduce((acc, loop) => {
    const u = normalizeUsage(loop?.usage || {});
    acc.totalMs += Number(loop?.latencyMs || 0);
    acc.totalTokens += u.totalTokens || 0;
    acc.summaryInputTokens += u.totalInputTokens || 0;
    acc.summaryOutputTokens += u.outputTokens || 0;
    return acc;
  }, { totalMs: 0, totalTokens: 0, summaryInputTokens: 0, summaryOutputTokens: 0 });
  return {
    turnId: trace?.requestId || trace?.traceId || '',
    userPrompt: trace?.userPrompt || '',
    sessionId: trace?.sessionId || null,
    vpId: trace?.vpId || null,
    threadId: trace?.threadId || null,
    openedAt: trace?.openedAt || 0,
    closedAt: trace?.closedAt || null,
    totalMs: loops.length > 0 ? usage.totalMs : Number(trace?.totalMs || 0),
    totalTokens: loops.length > 0 ? usage.totalTokens : Number(trace?.totalTokens || 0),
    summaryInputTokens: loops.length > 0 ? usage.summaryInputTokens : Number(trace?.summaryInputTokens || 0),
    summaryOutputTokens: loops.length > 0 ? usage.summaryOutputTokens : Number(trace?.summaryOutputTokens || 0),
    loopCount: loops.length > 0 ? loops.length : Number(trace?.loopCount || 0),
    memoryLoaded: Array.isArray(trace?.memoryLoaded) ? cloneJsonValue(trace.memoryLoaded) : null,
    memoryLoadedMeta: trace?.memoryLoadedMeta && typeof trace.memoryLoadedMeta === 'object'
      ? cloneJsonValue(trace.memoryLoadedMeta)
      : null,
    memoryAdjust: trace?.memoryAdjust && typeof trace.memoryAdjust === 'object'
      ? cloneJsonValue(trace.memoryAdjust)
      : null,
    tools: Array.isArray(trace?.tools) ? trace.tools.map(t => ({
      loopNumber: t.loopNumber || 0,
      callId: t.toolCallId || t.id || null,
      traceToolId: t.id || null,
      name: t.toolName || t.name || '?',
      toolInput: t.toolInput == null ? null : String(t.toolInput),
      toolOutput: t.toolOutput == null ? null : String(t.toolOutput),
      durationMs: t.durationMs || 0,
      isError: !!t.isError,
      ...(t.toolOutcome == null ? {} : { toolOutcome: t.toolOutcome }),
    })) : [],
    detailsLoaded,
  };
}

function expandTrace(trace) {
  const turnsById = new Map([[trace.requestId || trace.traceId, summarizeTrace(trace, true)]]);
  let snapshot = null;
  let rawRequest = trace?.baseRequest?.rawRequest ?? null;
  let latestRawRequestLoop = null;
  let latestSystemPromptLoop = null;
  const loops = [];
  for (const loop of Array.isArray(trace?.loops) ? trace.loops : []) {
    snapshot = applyRequestDelta(snapshot || trace.baseRequest || null, loop.requestDelta || {});
    if (loop?.requestDelta && Object.prototype.hasOwnProperty.call(loop.requestDelta, 'rawRequestDelta')) {
      rawRequest = reconstructDebugRawRequest(rawRequest, loop.requestDelta);
    }
    const usage = normalizeUsage(loop?.usage || {});
    loops.push({
      turnId: trace.requestId || trace.traceId,
      loopInstanceId: loop.loopInstanceId || loop.turnRowId || null,
      loopNumber: loop.loopNumber || 0,
      model: loop.model || null,
      // Keep only the latest available raw request and system prompt, each on
      // its actual source loop. Messages remain limited to the final loop.
      systemPrompt: '',
      messages: [],
      requestInputBreakdown: snapshot.requestInputBreakdown || null,
      response: loop.response || '',
      toolCalls: Array.isArray(loop.toolCalls) ? loop.toolCalls : [],
      usage,
      latencyMs: loop.latencyMs || 0,
      ttfbMs: loop.ttfbMs || null,
      stopReason: loop.stopReason || null,
      ...(loop.providerMetadata ? { providerMetadata: cloneJsonValue(loop.providerMetadata) } : {}),
      at: loop.at || null,
      rawRequest: null,
      rawResponse: loop.rawResponse ?? null,
      sessionId: trace.sessionId || null,
      vpId: trace.vpId || null,
      threadId: trace.threadId || null,
    });
    const current = loops.at(-1);
    if (rawRequest != null) {
      if (latestRawRequestLoop) latestRawRequestLoop.rawRequest = null;
      current.rawRequest = rawRequest;
      latestRawRequestLoop = current;
    }
    if (snapshot.systemPrompt) {
      if (latestSystemPromptLoop) latestSystemPromptLoop.systemPrompt = '';
      current.systemPrompt = snapshot.systemPrompt;
      latestSystemPromptLoop = current;
    }
  }
  const latest = loops.at(-1);
  if (latest && snapshot) {
    latest.messages = Array.isArray(snapshot.messages) ? snapshot.messages : [];
  }
  return { loops, turns: Array.from(turnsById.values()) };
}

export function projectDebugDetailForWire(detail) {
  // Backward-compatible export: debug detail is diagnostic source data and must
  // remain lossless. The transport splits large JSON into bounded wire frames.
  return detail && typeof detail === 'object'
    ? detail
    : { loops: [], turns: [], dreamEvents: [] };
}

function traceToLegacyRows(trace) {
  let snapshot = null;
  let rawRequest = trace?.baseRequest?.rawRequest ?? null;
  return (Array.isArray(trace?.loops) ? trace.loops : []).map((loop) => {
    snapshot = applyRequestDelta(snapshot || trace.baseRequest || null, loop.requestDelta || {});
    if (loop?.requestDelta && Object.prototype.hasOwnProperty.call(loop.requestDelta, 'rawRequestDelta')) {
      rawRequest = reconstructDebugRawRequest(rawRequest, loop.requestDelta);
    }
    const u = normalizeUsage(loop?.usage || {});
    return {
      id: loop.turnRowId || loop.loopInstanceId || randomUUID(),
      trace_id: trace.traceId || trace.requestId,
      message_id: trace.messageId || null,
      mode: trace.mode || null,
      turn_number: loop.loopNumber || 0,
      model: loop.model || null,
      input_tokens: u.inputTokens || 0,
      output_tokens: u.outputTokens || 0,
      cache_read_tokens: u.cacheReadTokens || 0,
      cache_write_tokens: u.cacheWriteTokens || 0,
      stop_reason: loop.stopReason || null,
      latency_ms: loop.latencyMs || 0,
      response_text: loop.response || '',
      started_at: loop.startedAt || trace.openedAt || 0,
      ended_at: loop.at || trace.closedAt || null,
      group_id: trace.sessionId || null,
      vp_id: trace.vpId || null,
      thread_id: trace.threadId || null,
      system_prompt: snapshot.systemPrompt || '',
      messages_json: JSON.stringify(snapshot.messages || []),
      tool_calls_json: JSON.stringify(loop.toolCalls || []),
      usage_json: JSON.stringify(u),
      ttfb_ms: loop.ttfbMs || null,
      raw_request: rawRequest == null ? null : JSON.stringify(rawRequest),
      raw_response: typeof loop.rawResponse === 'string' ? loop.rawResponse : JSON.stringify(loop.rawResponse ?? null),
      user_prompt: trace.userPrompt || '',
    };
  });
}

function traceToolToLegacy(trace, tool) {
  return {
    id: tool.id || randomUUID(),
    turn_id: tool.turnRowId || null,
    tool_name: tool.toolName || tool.name || '?',
    tool_input: tool.toolInput == null ? null : String(tool.toolInput),
    tool_output: tool.toolOutput == null ? null : String(tool.toolOutput),
    tool_call_id: tool.toolCallId || null,
    duration_ms: tool.durationMs || 0,
    is_error: tool.isError ? 1 : 0,
    suppressed: !!tool.suppressed,
    ...(tool.toolOutcome == null ? {} : { tool_outcome: tool.toolOutcome }),
    created_at: tool.createdAt || trace.openedAt || 0,
  };
}

async function readdirSafe(dir) {
  try { return await fsp.readdir(dir, { withFileTypes: true }); }
  catch { return []; }
}

async function collectRequestDirs(rootDir, sessionId = null) {
  const dirs = [];
  const addFromRequestsDir = async (requestsDir) => {
    for (const entry of await readdirSafe(requestsDir)) {
      if (entry.isDirectory()) dirs.push(join(requestsDir, entry.name));
    }
  };
  if (sessionId) {
    for (const requestsDir of sessionRequestDirs(rootDir, sessionId)) {
      await addFromRequestsDir(requestsDir);
    }
    return dirs;
  }
  await addFromRequestsDir(sessionRequestsDir(rootDir, null));
  const sessionsRoot = join(rootDir, 'sessions');
  for (const entry of await readdirSafe(sessionsRoot)) {
    if (!entry.isDirectory()) continue;
    await addFromRequestsDir(join(sessionsRoot, entry.name, 'debug', 'requests'));
  }
  return dirs;
}

async function readTraceSummaries(rootDir, sessionId = null) {
  const traces = [];
  for (const requestDir of await collectRequestDirs(rootDir, sessionId)) {
    const trace = await readRequestDir(requestDir);
    if (!trace || !trace.requestId) continue;
    if (sessionId && trace.sessionId !== sessionId) continue;
    const file = requestFilePath(requestDir);
    traces.push({ trace, file, requestDir, openedAt: Number(trace.openedAt || 0) });
  }
  traces.sort((a, b) => ((a.openedAt || 0) - (b.openedAt || 0)) || String(a.trace?.requestKey || a.file).localeCompare(String(b.trace?.requestKey || b.file)));
  return traces;
}

async function readTraceIdentity(requestDir) {
  const meta = await readJson(requestMetaPath(requestDir));
  if (meta?.requestId) return meta;
  return readJson(requestFilePath(requestDir));
}

function sameTraceIdentity(trace, expected) {
  return !!trace && !!expected
    && trace.sessionId === expected.sessionId
    && trace.requestKey === expected.requestKey
    && trace.requestId === expected.requestId;
}

async function removeRequestDirIfIdentityMatches(requestDir, expected) {
  const identity = await readTraceIdentity(requestDir);
  if (!sameTraceIdentity(identity, expected)) return false;
  try {
    await fsp.rm(requestDir, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

async function readTraceHeaders(rootDir, sessionId) {
  const traces = [];
  const requestDirs = await collectRequestDirs(rootDir, sessionId);
  for (const requestDir of requestDirs) {
    const meta = await readJson(requestMetaPath(requestDir));
    const stored = meta?.requestId ? meta : await readJson(requestFilePath(requestDir));
    if (!stored?.requestId || !stored?.requestKey) continue;
    if (sessionId != null && stored.sessionId !== sessionId) continue;
    const trace = meta?.requestId ? { ...meta } : serializableTraceMeta(stored);
    trace._persistedFormat = meta?.requestId ? 'events' : 'legacy';
    trace._persistedRequestDir = requestDir;
    traces.push({
      trace,
      file: requestFilePath(requestDir),
      requestDir,
      openedAt: Number(trace.openedAt || 0),
    });
  }
  return traces.sort((a, b) => ((a.openedAt || 0) - (b.openedAt || 0)) || String(a.trace.requestKey).localeCompare(String(b.trace.requestKey)));
}

async function readHeaderDetail(rootDir, header) {
  const requestDir = header?._persistedRequestDir
    || requestDirFor(rootDir, header?.sessionId || null, header?.requestKey);
  const trace = await readRequestDir(requestDir);
  return sameTraceIdentity(trace, header) ? trace : null;
}

/** Detail reads combine durable payload with records whose append failed. The
 * compact live rows must never overwrite full disk rows or hide unwritten data. */
async function readAvailableTrace(rootDir, trace) {
  if (!trace?._payloadReleased) return trace;
  const stored = await readHeaderDetail(rootDir, trace);
  const loops = new Map((stored?.loops || []).map(loop => [loop.turnRowId || loop.loopInstanceId, loop]));
  for (const loop of trace.loops || []) {
    if (Object.hasOwn(loop, 'requestDelta')) loops.set(loop.turnRowId || loop.loopInstanceId, loop);
  }
  const tools = new Map((stored?.tools || []).map(tool => [tool.id, tool]));
  for (const tool of trace.tools || []) {
    if (Object.hasOwn(tool, 'toolOutput')) tools.set(tool.id, tool);
  }
  return {
    ...trace,
    baseRequest: stored?.baseRequest || null,
    loops: [...loops.values()].sort((a, b) => (a.loopNumber || 0) - (b.loopNumber || 0)
      || String(a.turnRowId || '').localeCompare(String(b.turnRowId || ''))),
    tools: [...tools.values()],
  };
}

async function countDirFiles(rootDir) {
  let files = 0;
  let bytes = 0;
  const walk = async (dir) => {
    for (const entry of await readdirSafe(dir)) {
      const p = join(dir, entry.name);
      if (entry.isDirectory()) await walk(p);
      else {
        files += 1;
        try { bytes += (await fsp.stat(p)).size; } catch { /* ignore */ }
      }
    }
  };
  await walk(rootDir);
  return { files, bytes };
}

export class DebugTrace {
  /** @type {string} */
  #rootDir;
  /** @type {Map<string, { requestKey: string, sessionId: string|null, traceId: string, loopNumber: number }>} */
  #turnIndex = new Map();
  /** @type {Map<string, object>} */
  #requestCache = new Map();
  /** @type {Array<{ trace: object, type: 'loop'|'tool', record: object, initialize: boolean, writeMeta: boolean }>} */
  #pendingWrites = [];
  /** @type {Set<string>} */
  #initializedRequestKeys = new Set();
  /** @type {Set<string>} */
  #reconciledRetentionSessions = new Set();
  /** @type {Map<string, object>} Lightweight persisted metadata by request key. */
  #diskHeaders = new Map();
  /** @type {Map<string, Map<string, { trace: object, requestDirs: Set<string>, openedAt: number }>>} */
  #retentionIndex = new Map();
  /** @type {NodeJS.Timeout|null} */
  #appendTimer = null;
  /** @type {number} */
  #sequence = 0;
  /**
   * One-time metadata hydrate guard. Reads/maintenance keep only bounded
   * request headers resident. Full loop/tool payloads are loaded for one
   * selected request at a time and are never installed in #requestCache.
   * @type {boolean}
   */
  #hydrated = false;
  /** @type {Promise<void>|null} */
  #hydratePromise = null;
  /**
   * Serializes async flushes so two overlapping flushes never interleave
   * writes to the same trace file. close()/purge() await this to drain.
   * @type {Promise<void>}
   */
  #flushChain = Promise.resolve();
  /** @type {boolean} */
  #acceptingWrites = true;
  // Process-local write fence; restart visibility comes from canonical storage.
  #deletedSessionTurns = new Map();
  #loadSessionTurnTombstones;

  /**
   * @param {string} tracePath — Yeaft root or a legacy DB path (`.files` is appended).
   * @param {object} [options]
   * @param {string} [options.ownerRoot] Canonical journal root when different from the trace storage root.
   * @param {(sessionId: string) => Promise<{turnIds?: string[]|Set<string>, messageIds?: string[]|Set<string>}|null>|{turnIds?: string[]|Set<string>, messageIds?: string[]|Set<string>}|null} [options.loadSessionTurnTombstones]
   * Overrides journal lookup for stores with per-Session owners. Errors propagate
   * rather than revealing hidden traces.
   */
  constructor(tracePath, options = {}) {
    const rootDir = fileTraceRoot(tracePath);
    if (!rootDir) throw new Error('DebugTrace requires a storage path');
    this.#rootDir = resolve(rootDir);
    const ownerRoot = options?.ownerRoot ? resolve(options.ownerRoot) : this.#rootDir;
    this.#loadSessionTurnTombstones = options?.loadSessionTurnTombstones
      ?? (sessionId => readSessionTraceTombstones(ownerRoot, sessionId));
    // `textMaxBytes` remains an accepted constructor option for compatibility,
    // but debug source data is intentionally lossless.
    void options?.textMaxBytes;
    // Best-effort, fire-and-forget: atomicWriteText re-ensures the request
    // subdir before every write, so a missed mkdir here is harmless.
    ensureDir(rootDir).catch(() => {});
  }

  refreshConfig(_config = {}) {
    // Compatibility no-op: debug trace content is no longer byte-truncated.
  }

  startTurn({ traceId, messageId = null, mode = null, turnNumber = null, sessionId = null, vpId = null, threadId = null, userPrompt = null, memoryLoaded = null, memoryLoadedMeta = null } = {}) {
    if (!this.#acceptingWrites) return 'null';
    const turnRowId = randomUUID();
    if (this.#isDeleted({ sessionId, traceId, messageId })) return 'null';
    const now = Date.now();
    const request = this.#getOrCreateRequest({
      traceId: traceId || turnRowId,
      turnNumber: Number(turnNumber || 0),
      messageId,
      mode,
      sessionId,
      vpId,
      threadId,
      userPrompt,
      memoryLoaded,
      memoryLoadedMeta,
      now,
      turnRowId,
    });
    if (!request) return 'null';
    this.#turnIndex.set(turnRowId, {
      requestKey: request.requestKey,
      sessionId: request.sessionId || null,
      traceId: request.traceId,
      loopNumber: Number(turnNumber || 0),
    });
    return turnRowId;
  }

  endTurn(turnId, info = {}) {
    const ctx = this.#turnIndex.get(turnId);
    if (!ctx) return;
    const trace = this.#loadRequest(ctx.sessionId, ctx.requestKey);
    if (!trace || this.#isDeleted(trace)) return;
    const loopNumber = ctx.loopNumber || Number(info.turnNumber || 0);
    const snapshot = buildRequestSnapshot({
      ...info,
      // An explicit null describes this loop: no provider raw request was
      // captured. Do not inherit a previous loop's body and falsely attribute
      // it to a transport failure or another uncaptured attempt.
      rawRequest: Object.prototype.hasOwnProperty.call(info, 'rawRequest')
        ? info.rawRequest
        : (trace._lastSnapshot?.rawRequest ?? trace.baseRequest?.rawRequest ?? null),
    });
    const previousSnapshot = trace._lastSnapshot || this.#reconstructLastSnapshot(trace);
    if (!previousSnapshot) {
      trace.baseRequest = {
        systemPrompt: snapshot.systemPrompt,
        messages: Array.isArray(snapshot.messages) ? cloneJsonValue(snapshot.messages) : [],
        requestInputBreakdown: snapshot.requestInputBreakdown,
        rawRequest: snapshot.rawRequest ?? null,
      };
    }
    const loopIndex = (trace.loops || []).findIndex(l => l.turnRowId === turnId);
    const loop = {
      loopInstanceId: turnId,
      turnRowId: turnId,
      loopNumber,
      startedAt: trace.openedAt || Date.now(),
      model: info.model || null,
      response: String(info.responseText || ''),
      toolCalls: cloneJsonValue(Array.isArray(info.toolCalls) ? info.toolCalls : []),
      usage: normalizeUsage(info.usage || {}, {
        inputTokens: info.inputTokens || 0,
        outputTokens: info.outputTokens || 0,
        cacheReadTokens: info.cacheReadTokens || 0,
        cacheWriteTokens: info.cacheWriteTokens || 0,
      }),
      latencyMs: Number(info.latencyMs || 0),
      ttfbMs: Number.isFinite(Number(info.ttfbMs)) ? Number(info.ttfbMs) : null,
      stopReason: info.stopReason || null,
      ...(info.providerMetadata ? { providerMetadata: cloneJsonValue(info.providerMetadata) } : {}),
      at: Date.now(),
      rawResponse: typeof info.rawResponse === 'string'
        ? info.rawResponse
        : cloneJsonValue(info.rawResponse),
      // Raw request is canonical base-plus-delta data. Persisting the full
      // snapshot on every loop made a 512 KiB request consume N × 512 KiB for
      // an N-loop trace and kept the same duplication in the hydrated cache.
      rawRequest: null,
      requestDelta: buildRequestDelta(previousSnapshot, snapshot),
    };
    if (loopIndex >= 0) trace.loops[loopIndex] = loop;
    else trace.loops.push(loop);
    trace.loops.sort((a, b) => (a.loopNumber || 0) - (b.loopNumber || 0) || String(a.turnRowId || '').localeCompare(String(b.turnRowId || '')));
    trace.closedAt = loop.at;
    trace.updatedAt = loop.at;
    trace.active = info.stopReason ? !['end_turn', 'stop_sequence', 'refusal', 'model_context_window_exceeded', 'unknown', 'error', 'aborted'].includes(String(info.stopReason)) : false;
    trace._lastSnapshot = snapshot;
    this.#appendTraceRecord(trace, 'loop', loop, { writeMeta: !trace.active });
  }

  logTool(turnId, {
    toolName,
    toolCallId = null,
    toolInput = null,
    toolOutput = null,
    durationMs = null,
    isError = false,
    suppressed = false,
    toolOutcome = null,
  } = {}) {
    const id = randomUUID();
    const ctx = this.#turnIndex.get(turnId);
    if (!ctx) return id;
    const trace = this.#loadRequest(ctx.sessionId, ctx.requestKey);
    if (!trace || this.#isDeleted(trace)) return id;
    if (!Array.isArray(trace.tools)) trace.tools = [];
    const tool = {
      id,
      turnRowId: turnId,
      loopNumber: ctx.loopNumber || 0,
      toolName: toolName || '?',
      toolCallId,
      toolInput: toolInput == null ? null : String(toolInput),
      toolOutput: toolOutput == null ? null : String(toolOutput),
      durationMs: Number(durationMs || 0),
      isError: !!isError,
      suppressed: !!suppressed,
      ...(toolOutcome == null ? {} : { toolOutcome }),
      createdAt: Date.now(),
    };
    trace.tools.push(tool);
    trace.updatedAt = tool.createdAt;
    this.#appendTraceRecord(trace, 'tool', tool, { writeMeta: trace.active === false });
    return id;
  }

  // The global events.json ring belonged to Dream. Keep these call shapes for
  // compatibility, but never read, append, or rewrite its archived contents.
  logEvent() { return 'null'; }
  event() { return 'null'; }

  async queryByMessage(messageId) {
    await this.#drainWrites();
    const traces = (await this.#visibleTraces(await readTraceSummaries(this.#rootDir))).map(item => item.trace)
      .filter(trace => trace.messageId === messageId);
    return this.#expandLegacy(traces);
  }

  async queryByTrace(traceId) {
    await this.#drainWrites();
    const traces = (await this.#visibleTraces(await readTraceSummaries(this.#rootDir))).map(item => item.trace)
      .filter(trace => trace.traceId === traceId || trace.requestId === traceId);
    return this.#expandLegacy(traces);
  }

  async queryRecent(limit = 20) {
    await this.#drainWrites();
    const lim = Math.max(1, Math.min(MAX_HISTORY_LIMIT, Number(limit) || MAX_HISTORY_LIMIT));
    return (await this.#visibleTraces(await readTraceSummaries(this.#rootDir)))
      .slice(-lim)
      .reverse()
      .flatMap(({ trace }) => traceToLegacyRows(trace));
  }

  finalizeQuery(traceId, { sessionId = null, stopReason = 'end_turn' } = {}) {
    for (const trace of this.#requestCache.values()) {
      if (trace.traceId !== traceId || (sessionId != null && trace.sessionId !== sessionId) || this.#isDeleted(trace)) continue;
      trace.active = false;
      trace.closedAt ||= Date.now();
      trace.updatedAt = Date.now();
      trace.finalStopReason = stopReason;
      this.#appendTraceRecord(trace, 'finalize', { at: trace.updatedAt, stopReason }, { writeMeta: true, evictAfterWrite: true });
    }
  }

  async fetchTurnDebug({ sessionId, turnId } = {}) {
    const requestedSessionId = typeof sessionId === 'string' && sessionId ? sessionId : null;
    const requestedTurnId = typeof turnId === 'string' && turnId ? turnId : null;
    if (!requestedSessionId || !requestedTurnId
      || this.#isDeleted({ sessionId: requestedSessionId, requestId: requestedTurnId })) {
      return { loops: [], turns: [], dreamEvents: [], detailTurnId: requestedTurnId };
    }
    await this.#drainWrites();

    let trace = Array.from(this.#requestCache.values()).find(item => (
      item?.sessionId === requestedSessionId
      && (item.requestId === requestedTurnId || item.traceId === requestedTurnId)
    )) || null;
    if (trace) trace = await readAvailableTrace(this.#rootDir, trace);
    if (!trace) {
      const locator = await readJson(turnLocatorPath(this.#rootDir, requestedSessionId, requestedTurnId));
      if (locator?.requestKey && locator.sessionId === requestedSessionId && locator.requestId === requestedTurnId) {
        const located = await readRequestDir(requestDirFor(this.#rootDir, requestedSessionId, locator.requestKey));
        if (traceMatchesIdentity(located, requestedSessionId, requestedTurnId)) trace = located;
      }
    }
    if (!trace) {
      // Legacy v2 traces have no locator. Scan only as a compatibility fallback;
      // every v3 trace takes the direct sessionId + turnId path above.
      for (const item of await readTraceSummaries(this.#rootDir, requestedSessionId)) {
        if (traceMatchesIdentity(item.trace, requestedSessionId, requestedTurnId)) {
          trace = item.trace;
          break;
        }
      }
    }
    const dreamEvents = []; // Compatibility shape; retired Dream events are not replayed.
    if (!trace || (await this.#visibleTraces([{ trace }])).length === 0) {
      return { loops: [], turns: [], dreamEvents, detailTurnId: requestedTurnId };
    }
    const expanded = expandTrace(trace);
    return { ...expanded, dreamEvents, detailTurnId: requestedTurnId };
  }

  async fetchRecentDebugHistory({ limit = MAX_HISTORY_LIMIT, sessionId = null, threadId = null, indexOnly = false, detailTurnId = null, search = '' } = {}) {
    const requestedDetailTurnId = typeof detailTurnId === 'string' && detailTurnId ? detailTurnId : null;
    if (requestedDetailTurnId && sessionId) {
      const detail = await this.fetchTurnDebug({ sessionId, turnId: requestedDetailTurnId });
      return { ...detail, hasMore: false, limit: detail.loops.length, indexOnly: false };
    }
    await this.#drainWrites();
    const lim = Math.max(1, Math.min(MAX_HISTORY_LIMIT, Number(limit) || MAX_HISTORY_LIMIT));
    const searchRegex = requestedDetailTurnId ? null : compileTraceSearchRegex(search);
    const traces = (await this.#visibleTraces(await readTraceHeaders(this.#rootDir, sessionId)))
      .map(({ trace }) => trace)
      .filter(trace => !threadId || trace.threadId === threadId)
      .filter(trace => requestedDetailTurnId || traceMatchesRegex(trace, searchRegex));
    const dreamEvents = [];
    if (requestedDetailTurnId) {
      const trace = traces.find(t => t.requestId === requestedDetailTurnId || t.traceId === requestedDetailTurnId);
      if (!trace) return { loops: [], turns: [], dreamEvents, hasMore: false, limit: 0, indexOnly: false, detailTurnId: requestedDetailTurnId };
      const expanded = expandTrace(trace);
      return { ...expanded, dreamEvents, hasMore: false, limit: expanded.loops.length, indexOnly: false, detailTurnId: requestedDetailTurnId };
    }
    const selected = traces.slice(-lim);
    if (indexOnly) {
      return {
        loops: [],
        turns: selected.map(trace => ({
          ...summarizeTrace(trace, false),
          loopCount: Number(trace.loopCount || 0),
          tools: [],
        })),
        dreamEvents,
        hasMore: traces.length > selected.length,
        limit: lim,
        indexOnly: true,
      };
    }
    const selectedKeys = new Set(selected.map(trace => trace.requestKey));
    const detailed = (await this.#visibleTraces(await readTraceSummaries(this.#rootDir, sessionId)))
      .map(({ trace }) => trace)
      .filter(trace => selectedKeys.has(trace.requestKey));
    const expanded = detailed.reduce((acc, trace) => {
      const item = expandTrace(trace);
      acc.loops.push(...item.loops);
      acc.turns.push(...item.turns);
      return acc;
    }, { loops: [], turns: [] });
    return { ...expanded, dreamEvents, hasMore: traces.length > selected.length, limit: lim, indexOnly: false };
  }

  async queryTools({ name = null, since = null } = {}) {
    await this.#ensureHydrated();
    await this.#drainWrites();
    const tools = [];
    for (const { trace: header } of (await this.#visibleTraces(this.#traceSummaries())).reverse()) {
      const live = this.#requestCache.get(header.requestKey);
      const trace = live ? await readAvailableTrace(this.#rootDir, live) : await readHeaderDetail(this.#rootDir, header);
      if (!trace) continue;
      for (const tool of Array.isArray(trace.tools) ? trace.tools : []) {
        const row = traceToolToLegacy(trace, tool);
        if (name && row.tool_name !== name) continue;
        if (since && row.created_at < since) continue;
        tools.push({ trace, row });
      }
      tools.sort((a, b) => (b.row.created_at || 0) - (a.row.created_at || 0));
      if (tools.length > 100) tools.length = 100;
    }
    return (await this.#visibleTraces(tools)).map(({ row }) => row);
  }

  async search(keyword) {
    await this.#ensureHydrated();
    await this.#drainWrites();
    const needle = String(keyword || '').toLowerCase();
    if (!needle) return [];
    const results = [];
    for (const { trace: header } of (await this.#visibleTraces(this.#traceSummaries())).reverse()) {
      const live = this.#requestCache.get(header.requestKey);
      const trace = live ? await readAvailableTrace(this.#rootDir, live) : await readHeaderDetail(this.#rootDir, header);
      if (!trace || !JSON.stringify(trace).toLowerCase().includes(needle)) continue;
      results.push(...traceToLegacyRows(trace).map(row => ({ trace, row })));
      if (results.length >= 50) break;
    }
    return (await this.#visibleTraces(results)).slice(0, 50).map(({ row }) => row);
  }

  async stats() {
    await this.#ensureHydrated();
    await this.#drainWrites();
    const traces = (await this.#visibleTraces(this.#traceSummaries())).map(({ trace }) => trace);
    let turnCount = 0;
    let toolCount = 0;
    for (const header of traces) {
      const live = this.#requestCache.get(header.requestKey);
      if (live) {
        turnCount += Array.isArray(live.loops) ? live.loops.length : Number(live.loopCount || 0);
        toolCount += Array.isArray(live.tools) ? live.tools.length : Number(live.toolCount || 0);
        continue;
      }
      if (Number.isFinite(Number(header.loopCount)) && Number.isFinite(Number(header.toolCount))) {
        turnCount += Number(header.loopCount);
        toolCount += Number(header.toolCount);
        continue;
      }
      const counts = await countRequestEvents(
        header._persistedRequestDir
          || requestDirFor(this.#rootDir, header.sessionId || null, header.requestKey),
      );
      turnCount += counts.loopCount;
      toolCount += counts.toolCount;
    }
    const eventCount = 0;
    const { bytes } = await countDirFiles(this.#rootDir);
    return { turnCount, toolCount, eventCount, dbSizeBytes: bytes, fileSizeBytes: bytes, requestCount: traces.length };
  }

  async cleanup(retention = REQUEST_RETENTION) {
    await this.#ensureHydrated();
    await this.#drainWrites();
    const keep = Math.max(1, Math.min(REQUEST_RETENTION, Number(retention) || REQUEST_RETENTION));
    const before = this.#traceSummaries().length;
    await this.#chain(() => this.#pruneAll(keep));
    const after = this.#traceSummaries().length;
    return { deletedTurns: Math.max(0, before - after), deletedTools: 0, deletedEvents: 0, deletedRequests: Math.max(0, before - after) };
  }

  async compact() {
    await this.#ensureHydrated();
    const before = (await countDirFiles(this.#rootDir)).bytes;
    await this.cleanup(REQUEST_RETENTION);
    const after = (await countDirFiles(this.#rootDir)).bytes;
    return { before, after };
  }

  /**
   * Remove full debug request directories for caller-resolved, exact IDs.
   * Only this Session is considered. The return value counts directories, not
   * turns (one turn can have multiple requests or a legacy copy). This is not
   * global erasure: later requests' raw diagnostic snapshots are not redacted.
   * @param {{sessionId: string, turnIds?: string[]|Set<string>, messageIds?: string[]|Set<string>}} ids
   */
  async deleteSessionTurns({ sessionId, turnIds, messageIds } = {}) {
    const ids = turnTombstones({ turnIds, messageIds });
    if (typeof sessionId !== 'string' || ['', '.', '..'].includes(sessionId.trim())
      || (!ids.turnIds.size && !ids.messageIds.size)) {
      return { deletedRequests: 0 };
    }

    const fenced = this.#deletedSessionTurns.get(sessionId) || turnTombstones();
    for (const id of ids.turnIds) fenced.turnIds.add(id);
    for (const id of ids.messageIds) fenced.messageIds.add(id);
    this.#deletedSessionTurns.set(sessionId, fenced);
    const matches = trace => trace?.sessionId === sessionId && matchesTurnTombstones(trace, ids);
    this.#pendingWrites = this.#pendingWrites.filter(({ trace }) => !matches(trace));

    return this.#chain(async () => {
      // Any in-flight append (including retention/migration) is now settled.
      // Later batches see the fence and cannot recreate deleted directories.
      const removedKeys = new Set();
      const locatedRequests = new Map();
      const remember = trace => {
        removedKeys.add(trace.requestKey);
        const keys = locatedRequests.get(trace.requestId) || new Set();
        keys.add(trace.requestKey);
        locatedRequests.set(trace.requestId, keys);
      };
      for (const index of [this.#requestCache, this.#diskHeaders]) {
        for (const [key, trace] of index) {
          if (!matches(trace)) continue;
          remember(trace);
          index.delete(key);
        }
      }
      const retention = this.#retentionIndex.get(sessionId);
      for (const [key, { trace }] of retention || []) {
        if (!matches(trace)) continue;
        remember(trace);
        retention.delete(key);
      }
      for (const key of removedKeys) this.#initializedRequestKeys.delete(key);
      for (const [id, ctx] of this.#turnIndex) {
        if (ctx.sessionId === sessionId && removedKeys.has(ctx.requestKey)) this.#turnIndex.delete(id);
      }

      const targets = [];
      const requestPaths = sessionRequestDirs(this.#rootDir, sessionId);
      for (const requestsDir of requestPaths) {
        for (const entry of await listDeletionDir(this.#rootDir, requestsDir)) {
          if (!entry.isDirectory()) continue;
          const requestDir = join(requestsDir, entry.name);
          const meta = await readJsonForDeletion(requestMetaPath(requestDir));
          const stored = meta?.requestId ? meta : await readJsonForDeletion(requestFilePath(requestDir));
          if (!matches(stored)) continue;
          remember(stored);
          targets.push(requestDir);
        }
      }

      for (const requestsDir of requestPaths) {
        // Unlink locators first, while their request metadata is still present
        // for retry (notably when the caller supplied only message IDs).
        const turnsDir = join(requestsDir, '..', 'turns');
        for (const entry of await listDeletionDir(this.#rootDir, turnsDir)) {
          if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
          const path = join(turnsDir, entry.name);
          const locator = await readJsonForDeletion(path);
          if (locator?.sessionId !== sessionId || !locator.requestId || !locator.requestKey) continue;
          if (ids.turnIds.has(locator.requestId) || locatedRequests.get(locator.requestId)?.has(locator.requestKey)) {
            await fsp.rm(path, { force: true });
          }
        }
      }
      for (const requestDir of targets) {
        await fsp.rm(requestDir, { recursive: true, force: true });
      }
      return { deletedRequests: targets.length };
    });
  }

  #isDeleted(trace) {
    return matchesTurnTombstones(trace, this.#deletedSessionTurns.get(trace.sessionId));
  }

  async #visibleTraces(entries) {
    const canonical = new Map();
    for (const { trace } of entries) {
      const sessionId = trace.sessionId;
      if (sessionId && !canonical.has(sessionId)) {
        canonical.set(sessionId, turnTombstones(await this.#loadSessionTurnTombstones(sessionId)));
      }
    }
    return entries.filter(({ trace }) => !this.#isDeleted(trace)
      && !matchesTurnTombstones(trace, canonical.get(trace.sessionId)));
  }

  async purge() {
    this.#acceptingWrites = false;
    await this.#drainWrites();
    try { await fsp.rm(this.#rootDir, { recursive: true, force: true }); }
    catch { /* ignore */ }
    await ensureDir(this.#rootDir);
    this.#turnIndex.clear();
    this.#requestCache.clear();
    this.#diskHeaders.clear();
    this.#initializedRequestKeys.clear();
    this.#reconciledRetentionSessions.clear();
    this.#retentionIndex.clear();
    this.#deletedSessionTurns.clear();
    this.#hydrated = false;
    this.#hydratePromise = null;
    this.#acceptingWrites = true;
  }

  async close() {
    this.#acceptingWrites = false;
    await this.#drainWrites();
    // One final bounded retry, also for a failure with no later loop/finalize.
    // Persistent disk errors retain diagnostics rather than silently evicting.
    for (const trace of this.#requestCache.values()) {
      const failed = trace._failedAppend;
      if (!failed) continue;
      delete trace._failedAppend;
      for (const entry of failed.records) {
        this.#pendingWrites.push({ trace, ...entry, initialize: true,
          writeMeta: failed.writeMeta, evictAfterWrite: failed.evictAfterWrite });
      }
    }
    await this.#drainWrites();
    if ([...this.#requestCache.values()].some(trace => trace._failedAppend)) return;
    this.#requestCache.clear();
    this.#turnIndex.clear();
    this.#retentionIndex.clear();
    this.#reconciledRetentionSessions.clear();
  }

  /**
   * Force all buffered trace + event writes to disk and await them. Unlike
   * close() this does not tear down state, so the instance keeps accepting
   * writes. Useful when a caller needs durability at a checkpoint.
   */
  async flush() {
    await this.#drainWrites();
  }

  #getOrCreateRequest({ traceId, turnNumber, messageId, mode, sessionId, vpId, threadId, userPrompt, memoryLoaded, memoryLoadedMeta, now, turnRowId }) {
    const normalizedSessionId = sessionId || null;
    const isUsableExisting = (t) => (
      t?.sessionId === normalizedSessionId
      && t?.traceId === traceId
      && !this.#isDeleted(t)
      && t.active !== false
      && !(turnNumber === 1 && (t.loops || []).some(l => l.loopNumber === 1))
    );
    // Cache-only: the write path must NEVER touch disk (that was the O(N^2)
    // event-loop stall). Every trace created in this process lives in
    // #requestCache; same-traceId reuse and the legacy-duplicate-Loop-1 split
    // both only concern traces opened in THIS run.
    const sameSession = Array.from(this.#requestCache.values())
      .filter(t => (t?.sessionId || null) === normalizedSessionId);
    const existing = sameSession
      .filter(isUsableExisting)
      .sort((a, b) => ((a.openedAt || 0) - (b.openedAt || 0)) || String(a.requestKey || '').localeCompare(String(b.requestKey || '')))
      .at(-1) || null;
    if (existing) {
      existing.updatedAt = now;
      if (!Array.isArray(existing.memoryLoaded) && Array.isArray(memoryLoaded)) {
        existing.memoryLoaded = cloneJsonValue(memoryLoaded);
      }
      if (!existing.memoryLoadedMeta && memoryLoadedMeta && typeof memoryLoadedMeta === 'object') {
        existing.memoryLoadedMeta = cloneJsonValue(memoryLoadedMeta);
      }
      this.#requestCache.set(existing.requestKey, existing);
      return existing;
    }
    const seq = (this.#sequence = (this.#sequence + 1) % 1_000_000);
    const requestKey = `${String(now).padStart(13, '0')}-${String(seq).padStart(6, '0')}-${safeDirComponent(traceId || turnRowId, 'request')}-${turnRowId.slice(0, 8)}`;
    const requestId = turnNumber === 1 && sameSession.some(t => t.traceId === traceId) ? turnRowId : traceId;
    const trace = {
      version: TRACE_VERSION,
      requestKey,
      requestId,
      traceId,
      messageId,
      mode,
      sessionId: normalizedSessionId,
      vpId: vpId || null,
      threadId: threadId || null,
      userPrompt: String(userPrompt || ''),
      memoryLoaded: Array.isArray(memoryLoaded) ? cloneJsonValue(memoryLoaded) : null,
      memoryLoadedMeta: memoryLoadedMeta && typeof memoryLoadedMeta === 'object'
        ? cloneJsonValue(memoryLoadedMeta)
        : null,
      memoryAdjust: null,
      openedAt: now,
      closedAt: null,
      updatedAt: now,
      active: true,
      baseRequest: null,
      loops: [],
      tools: [],
    };
    if (this.#isDeleted(trace)) return null;
    this.#requestCache.set(requestKey, trace);
    return trace;
  }

  #loadRequest(sessionId, requestKey) {
    // Cache-only by design: endTurn/logTool always run in the same turn that
    // startTurn minted the trace, so it is already resident. Never read disk
    // on the write path — that is the stall we are eliminating.
    return this.#requestCache.get(requestKey) || null;
  }

  async resumeTrace({ sessionId, turnId } = {}) {
    if (!sessionId || !turnId) return false;
    await this.#drainWrites();
    const locator = await readJson(turnLocatorPath(this.#rootDir, sessionId, turnId));
    let trace = null;
    if (locator?.requestKey && locator.sessionId === sessionId) {
      trace = await readRequestDir(requestDirFor(this.#rootDir, sessionId, locator.requestKey));
    }
    if (!traceMatchesIdentity(trace, sessionId, turnId)) {
      trace = (await readTraceSummaries(this.#rootDir, sessionId))
        .map(item => item.trace)
        .find(item => traceMatchesIdentity(item, sessionId, turnId)) || null;
    }
    if (!trace || (await this.#visibleTraces([{ trace }])).length === 0 || this.#isDeleted(trace)) return false;
    // Legacy traces must keep their source payload until format migration has
    // durably copied it. Event traces already own their history on disk.
    if (trace._persistedFormat === 'events') {
      trace._lastSnapshot = this.#reconstructLastSnapshot(trace);
      this.#releasePersistedPayload(trace, [...trace.loops, ...trace.tools]);
    }
    trace.active = true;
    trace.closedAt = null;
    delete trace.finalStopReason;
    this.#requestCache.set(trace.requestKey, trace);
    return true;
  }

  #traceSummaries(sessionId = null) {
    const merged = new Map(this.#diskHeaders);
    for (const trace of this.#requestCache.values()) merged.set(trace.requestKey, trace);
    const out = [];
    for (const trace of merged.values()) {
      if (sessionId && trace.sessionId !== sessionId) continue;
      if (!trace?.requestId || !trace?.requestKey || this.#isDeleted(trace)) continue;
      out.push({
        trace,
        file: this.#traceFile(trace),
        openedAt: Number(trace.openedAt || 0),
      });
    }
    return out.sort((a, b) => ((a.openedAt || 0) - (b.openedAt || 0)) || String(a.trace?.requestKey || a.file).localeCompare(String(b.trace?.requestKey || b.file)));
  }

  /**
   * Load lightweight persisted metadata once. Active requests stay in
   * #requestCache; completed payloads remain on disk and are lazy-loaded only
   * for detail/search/tool queries. This prevents retained debug history from
   * expanding into a process-lifetime multi-gigabyte object graph.
   */
  async #ensureHydrated() {
    if (this.#hydrated) return;
    if (this.#hydratePromise) return this.#hydratePromise;
    this.#hydratePromise = (async () => {
      const headers = await readTraceHeaders(this.#rootDir, null);
      for (const { trace } of headers) {
        if (!trace?.requestKey || this.#requestCache.has(trace.requestKey) || this.#isDeleted(trace)) continue;
        this.#diskHeaders.set(trace.requestKey, trace.active
          ? { ...trace, active: false, interrupted: true }
          : trace);
      }
      this.#hydrated = true;
      this.#hydratePromise = null;
    })();
    return this.#hydratePromise;
  }

  #traceFile(trace) {
    return tracePathFor(this.#rootDir, trace.sessionId || null, trace.requestKey);
  }

  /** Release only exact records known to be durable; newer replacements and
   * in-flight records keep their payload. Lightweight rows preserve identity,
   * counts and usage without keeping tool output/response/request bodies. */
  #releasePersistedPayload(trace, records) {
    const persisted = new Set(records);
    trace.loops = (trace.loops || []).map(loop => {
      if (!persisted.has(loop)) return loop;
      const { response, toolCalls, rawRequest, rawResponse, requestDelta, ...meta } = loop;
      return meta;
    });
    trace.tools = (trace.tools || []).map(tool => {
      if (!persisted.has(tool)) return tool;
      const { toolInput, toolOutput, ...meta } = tool;
      return meta;
    });
    trace.baseRequest = null;
    trace._payloadReleased = true;
  }

  #appendTraceRecord(trace, type, record, { writeMeta = false, evictAfterWrite = false } = {}) {
    if (!this.#acceptingWrites || !trace?.requestKey || !record || this.#isDeleted(trace)) return;
    this.#requestCache.set(trace.requestKey, trace);
    const initialize = !this.#initializedRequestKeys.has(trace.requestKey);
    if (initialize) this.#initializedRequestKeys.add(trace.requestKey);
    this.#pendingWrites.push({
      trace,
      type,
      // Records are private immutable snapshots, already detached from caller
      // input by endTurn/logTool. Do not serialize+parse a second full copy.
      record,
      initialize,
      writeMeta: !!writeMeta,
      evictAfterWrite: !!evictAfterWrite,
    });
    if (writeMeta) {
      this.#flushPending();
      return;
    }
    if (this.#appendTimer) return;
    this.#appendTimer = setTimeout(() => {
      this.#appendTimer = null;
      this.#flushPending();
    }, TRACE_APPEND_BATCH_MS);
    if (typeof this.#appendTimer.unref === 'function') this.#appendTimer.unref();
  }

  /** Queue append-only loop/tool records onto the single-writer chain. */
  #flushPending() {
    if (this.#appendTimer) {
      clearTimeout(this.#appendTimer);
      this.#appendTimer = null;
    }
    const entries = this.#pendingWrites.splice(0);
    if (entries.length === 0) return;
    this.#chain(async () => {
      const batches = new Map();
      for (const entry of entries) {
        if (!this.#requestCache.has(entry.trace.requestKey) || this.#isDeleted(entry.trace)) continue;
        const requestDir = requestDirFor(this.#rootDir, entry.trace.sessionId || null, entry.trace.requestKey);
        const batch = batches.get(requestDir) || { trace: entry.trace, initialize: false, writeMeta: false, evictAfterWrite: false, records: [] };
        batch.trace = entry.trace;
        batch.initialize ||= entry.initialize;
        batch.writeMeta ||= entry.writeMeta;
        batch.evictAfterWrite ||= entry.evictAfterWrite;
        batch.records.push({ type: entry.type, record: entry.record });
        batches.set(requestDir, batch);
      }
      for (const [requestDir, batch] of batches) {
        const { trace } = batch;
        if (this.#isDeleted(trace)) continue;
        // A failed append may contain the base/delta for every later loop.
        // Retry it before new records (including finalize); do not run a timer
        // retry loop on a full disk. Record identity makes partial replay safe.
        if (trace._failedAppend) {
          const failed = trace._failedAppend;
          batch.records.unshift(...failed.records);
          batch.initialize = true; // recheck metadata and repair any partial tail
          batch.writeMeta ||= failed.writeMeta;
          batch.evictAfterWrite ||= failed.evictAfterWrite;
        }
        const { initialize, writeMeta, evictAfterWrite } = batch;
        const records = [...batch.records];
        const durableRecords = batch.records.map(entry => entry.record);
        const legacyRequestDir = trace._persistedFormat === 'legacy'
          ? trace._persistedRequestDir || null
          : null;
        try {
          const metaPath = requestMetaPath(requestDir);
          if (initialize) {
            const meta = serializableTraceMeta(trace);
            if (legacyRequestDir) {
              meta.legacyBaseRequest = cloneJsonValue(trace.baseRequest);
              const legacyRecords = [];
              for (const loop of Array.isArray(trace.loops) ? trace.loops : []) {
                legacyRecords.push({ type: 'loop', record: loop });
                durableRecords.push(loop);
              }
              for (const tool of Array.isArray(trace.tools) ? trace.tools : []) {
                legacyRecords.push({ type: 'tool', record: tool });
                durableRecords.push(tool);
              }
              records.unshift(...legacyRecords);
            }
            await atomicWriteText(metaPath, JSON.stringify(meta));
            await atomicWriteText(
              turnLocatorPath(this.#rootDir, trace.sessionId || null, trace.requestId),
              JSON.stringify({ requestKey: trace.requestKey, requestId: trace.requestId, sessionId: trace.sessionId || null })
            );
          }
          await ensureDir(requestDir);
          const eventPath = requestEventsPath(requestDir);
          if (initialize) await prepareJsonlAppend(eventPath);
          // Serialize/write one record at a time, not all batch strings plus a
          // second joined string. Raw diagnostics remain lossless on disk.
          const handle = await fsp.open(eventPath, 'a');
          try {
            for (const record of records) await handle.writeFile(`${JSON.stringify(record)}\n`, 'utf8');
          } finally { await handle.close(); }
          if (writeMeta) {
            const meta = serializableTraceMeta(trace);
            await atomicWriteText(metaPath, JSON.stringify(meta));
            this.#diskHeaders.set(trace.requestKey, meta);
          }
          delete trace._failedAppend;
          this.#releasePersistedPayload(trace, durableRecords);
          trace._persistedFormat = 'events';
          trace._persistedRequestDir = requestDir;
          if (legacyRequestDir && legacyRequestDir !== requestDir) {
            await removeRequestDirIfIdentityMatches(legacyRequestDir, trace);
          }
          if (evictAfterWrite) {
            // Retention must not keep a second strong reference to finalized
            // _lastSnapshot after the primary cache has evicted the request.
            const retained = this.#retentionIndex.get(trace.sessionId || '')?.get(trace.requestKey);
            if (retained) retained.trace = serializableTraceMeta(trace);
            this.#requestCache.delete(trace.requestKey);
            this.#initializedRequestKeys.delete(trace.requestKey);
            for (const [turnId, ctx] of this.#turnIndex) {
              if (ctx.requestKey === trace.requestKey) this.#turnIndex.delete(turnId);
            }
          }
        } catch (err) {
          // Keep immutable entries until a later append/close can durably retry
          // them. In particular, finalize must not evict a failed base/delta.
          trace._failedAppend = { records: batch.records, writeMeta, evictAfterWrite };
          console.warn('[Yeaft] debug trace append failed:', err?.message || err);
        }
      }
      try { await this.#pruneAll(REQUEST_RETENTION); }
      catch (err) { console.warn('[Yeaft] debug trace prune failed:', err?.message || err); }
    });
  }

  /**
   * Append `task` to the single-writer flush mutex. Each link is isolated:
   * a rejected predecessor can NEVER skip a later task (the classic
   * `chain = chain.then(task)` footgun, where one rejection poisons every
   * subsequent `.then(onFulfilled)` and silently stops all future writes).
   * Here we always `await prev` inside a swallowing try/catch before running
   * `task`, so the chain stays alive for the instance's lifetime.
   */
  #chain(task) {
    const prev = this.#flushChain;
    this.#flushChain = (async () => {
      try { await prev; } catch { /* predecessor errors already logged */ }
      return task();
    })();
    return this.#flushChain;
  }

  /** Await every scheduled write (and prune) to settle. Used by close()/queries. */
  async #drainWrites() {
    this.#flushPending();
    let prev = null;
    // The chain can grow while we await (a query's flush appends more); loop
    // until it stabilises so close() is a true barrier.
    while (this.#flushChain !== prev) {
      prev = this.#flushChain;
      try { await prev; } catch { /* per-write errors already logged */ }
    }
  }

  #reconstructLastSnapshot(trace) {
    let snapshot = null;
    for (const loop of Array.isArray(trace?.loops) ? trace.loops : []) {
      snapshot = applyRequestDelta(snapshot || trace.baseRequest || null, loop.requestDelta || {});
    }
    return snapshot;
  }

  async #pruneAll(keep) {
    const sessions = new Set();
    for (const trace of this.#diskHeaders.values()) sessions.add(trace.sessionId || null);
    for (const trace of this.#requestCache.values()) sessions.add(trace.sessionId || null);
    for (const sessionId of sessions) await this.#pruneSession(sessionId, keep);
  }

  async #pruneSession(sessionId, keep = REQUEST_RETENTION) {
    const sessionKey = sessionId || '';
    let index = this.#retentionIndex.get(sessionKey);
    if (!this.#reconciledRetentionSessions.has(sessionKey)) {
      index = new Map();
      for (const item of await readTraceHeaders(this.#rootDir, sessionId)) {
        if (this.#isDeleted(item.trace)) continue;
        const existing = index.get(item.trace.requestKey);
        if (existing) {
          existing.requestDirs.add(item.requestDir);
          const currentDir = requestDirFor(this.#rootDir, sessionId, item.trace.requestKey);
          if (item.requestDir === currentDir || existing.trace?._persistedFormat === 'legacy') {
            existing.trace = item.trace;
          }
          existing.openedAt = Math.min(existing.openedAt, item.openedAt);
        } else {
          index.set(item.trace.requestKey, {
            trace: item.trace,
            requestDirs: new Set([item.requestDir]),
            openedAt: item.openedAt,
          });
        }
      }
      this.#retentionIndex.set(sessionKey, index);
      this.#reconciledRetentionSessions.add(sessionKey);
    }
    for (const trace of this.#requestCache.values()) {
      if ((trace.sessionId || null) !== sessionId || this.#isDeleted(trace)) continue;
      const requestDir = requestDirFor(this.#rootDir, sessionId, trace.requestKey);
      const existing = index.get(trace.requestKey);
      index.set(trace.requestKey, {
        trace,
        requestDirs: new Set([...(existing?.requestDirs || []), requestDir]),
        openedAt: Math.min(Number(trace.openedAt || 0), existing?.openedAt ?? Infinity),
      });
    }
    const traces = Array.from(index.values()).filter(item => !this.#isDeleted(item.trace)).sort((a, b) => (
      (a.openedAt || 0) - (b.openedAt || 0)
      || String(a.trace.requestKey).localeCompare(String(b.trace.requestKey))
    ));
    const activeCutoff = Date.now() - 6 * 60 * 60 * 1000;
    const protectedItems = traces.filter(item => item.trace?.active && Number(item.trace?.updatedAt || 0) >= activeCutoff);
    const pruneCandidates = traces.filter(item => !protectedItems.includes(item));
    const stale = pruneCandidates.slice(0, Math.max(0, traces.length - protectedItems.length - keep));
    for (const item of stale) {
      this.#requestCache.delete(item.trace.requestKey);
      this.#diskHeaders.delete(item.trace.requestKey);
      this.#initializedRequestKeys.delete(item.trace.requestKey);
      index.delete(item.trace.requestKey);
      for (const requestDir of item.requestDirs) {
        await removeRequestDirIfIdentityMatches(requestDir, item.trace);
      }
      const locatorPaths = new Set(sessionRequestDirs(this.#rootDir, sessionId).map(requestsDir => (
        join(requestsDir, '..', 'turns', turnLocatorName(item.trace.requestId))
      )));
      for (const locatorPath of locatorPaths) {
        const locator = await readJson(locatorPath);
        if (locator?.sessionId === sessionId
          && locator.requestId === item.trace.requestId
          && locator.requestKey === item.trace.requestKey) {
          try { await fsp.rm(locatorPath, { force: true }); }
          catch { /* ignore */ }
        }
      }
    }
  }

  #expandLegacy(traces) {
    const turns = [];
    const tools = [];
    const events = [];
    for (const trace of traces) {
      turns.push(...traceToLegacyRows(trace));
      for (const tool of Array.isArray(trace.tools) ? trace.tools : []) tools.push(traceToolToLegacy(trace, tool));
    }
    return { turns, tools, events };
  }
}

export class NullTrace {
  #tracePath;

  constructor(tracePath = null) { this.#tracePath = tracePath; }

  startTurn() { return 'null'; }
  endTurn() {}
  finalizeQuery() {}
  async resumeTrace() { return false; }
  logTool() { return 'null'; }
  logEvent() { return 'null'; }
  event() { return 'null'; }
  async queryByMessage() { return { turns: [], tools: [], events: [] }; }
  async queryByTrace() { return { turns: [], tools: [], events: [] }; }
  async queryRecent() { return []; }
  async queryTools() { return []; }
  async search() { return []; }
  async stats() { return { turnCount: 0, toolCount: 0, eventCount: 0, dbSizeBytes: 0, fileSizeBytes: 0, requestCount: 0 }; }
  async cleanup() { return { deletedTurns: 0, deletedTools: 0, deletedEvents: 0, deletedRequests: 0 }; }
  async compact() { return { before: 0, after: 0 }; }
  async purge() {}
  async deleteSessionTurns(ids) {
    // Turning off collection does not erase previously collected diagnostics.
    if (!this.#tracePath) return { deletedRequests: 0 };
    return new DebugTrace(this.#tracePath).deleteSessionTurns(ids);
  }
  async close() {}
  refreshConfig() {}
  async flush() {}
  async fetchTurnDebug() { return { loops: [], turns: [], dreamEvents: [] }; }
  async fetchRecentDebugHistory() { return { loops: [], turns: [], dreamEvents: [] }; }
}

export function createTrace({ enabled, dbPath, dirPath, textMaxBytes, ownerRoot, loadSessionTurnTombstones }) {
  const path = dirPath || dbPath;
  if (!enabled || !path) return new NullTrace(path);
  return new DebugTrace(path, { textMaxBytes, ownerRoot, loadSessionTurnTombstones });
}
