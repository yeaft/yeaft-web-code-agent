/**
 * tool-usage.js — ToolUsageStats: per-tool call/error/latency counters
 * with throttled persistence to <yeaftDir>/stats/tool-usage.v2.json.
 *
 * Purpose: answer "which tools are defined but never called?" and
 * "which tools dominate latency / error rate?" without dragging a
 * full APM stack in. The engine emits `tool_exec` events containing
 * `{name, durationMs, outcome}` after every tool call — `record()` is
 * the hook point.
 *
 * Storage shape (JSON file):
 * ```
 * {
 *   schema: 2,
 *   legacyCheckpoint: { "<name>": {callCount, errorCount, totalDurationMs, blocked?} },
 *   tools: {
 *     "<name>": {
 *       callCount: number,
 *       errorCount: number,
 *       totalDurationMs: number,
 *       durations: number[],   // ring of last N durations for p50/p95
 *       lastCalledAt: ISO8601 string,
 *       skippedCount: number,     // not in the reliability/latency denominator
 *       legacyCallCount: number,  // calls recorded without an explicit outcome
 *       days: Record<number, {callCount, errorCount, skippedCount}>, // last 30 UTC dates
 *       recentOutcomes: (null | string)[] // last 100: null=success, safe reason=error
 *     }
 *   }
 * }
 * ```
 *
 * Persistence policy: write to a `.tmp` sibling then `rename()` so we
 * never leave a half-written JSON on disk. Throttled — flush after
 * every `flushEveryNRecords` records OR if `flushIntervalMs` has
 * passed since the last write, whichever comes first. `flush()` is
 * exposed for shutdown paths.
 *
 * Latency math: p50/p95 from a sorted copy of the durations ring.
 * Small samples (< 100 per tool) are good enough for a "noticed this
 * tool is slow" signal — not a billing-grade SLO.
 */

import { randomUUID } from 'node:crypto';
import { promises as fsp, readFileSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { homedir } from 'node:os';

const DEFAULT_RING_SIZE = 100;
const DEFAULT_FLUSH_EVERY_N = 20;
const DEFAULT_FLUSH_INTERVAL_MS = 30_000;
const SCHEMA_VERSION = 2;
const RECENT_WINDOW_SIZE = 100;
const DAY_MS = 86_400_000;
const WINDOW_DAYS = [7, 30];
const MAX_DAYS = Math.max(...WINDOW_DAYS);

const utcDay = (now) => Math.floor(now / DAY_MS);
const count = (value) => Number.isSafeInteger(value) && value >= 0 ? value : 0;
const nonnegative = (value) => Number.isFinite(value) && value >= 0;
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const emptyCounts = () => ({ callCount: 0, errorCount: 0, skippedCount: 0 });

function parseStats(raw, schema) {
  const parsed = JSON.parse(raw);
  if (!isRecord(parsed?.tools)) return null;
  return parsed.schema === schema || (schema === 1 && parsed.schema == null) ? parsed : null;
}

function legacyTotals(row) {
  if (!isRecord(row) || count(row.callCount) !== row.callCount ||
      count(row.errorCount) !== row.errorCount || row.errorCount > row.callCount ||
      !nonnegative(row.totalDurationMs)) return null;
  const { callCount, errorCount, totalDurationMs } = row;
  return { callCount, errorCount, totalDurationMs };
}

function readDays(days, today) {
  const out = Object.create(null);
  for (let day = today - MAX_DAYS + 1; day <= today; day++) {
    const row = days?.[day];
    if (!row || typeof row !== 'object') continue;
    const callCount = count(row.callCount);
    out[day] = { callCount, errorCount: Math.min(callCount, count(row.errorCount)), skippedCount: count(row.skippedCount) };
  }
  return out;
}

// Fixed vocabulary: never persist arbitrary messages, paths, URLs or provider
// strings as category keys. Unknown structured codes fall back to a category.
const ERROR_REASONS = new Set([
  'invalid_arguments', 'git_cwd_outside_repository', 'git_exit_unconfirmed',
  'git_timeout', 'git_output_limit', 'git_failed', 'git_filter_inspection_failed',
  'git_execution_error', 'bash_exit_nonzero', 'exit_nonzero',
  'timeout', 'cancelled', 'permission', 'not_found', 'network', 'rate_limit', 'conflict', 'http_error', 'other',
]);

function safeReason(value) {
  return typeof value === 'string' && ERROR_REASONS.has(value) ? value : null;
}

function errorReason(errorMessage, errorCode) {
  const explicit = safeReason(errorCode);
  if (explicit) return explicit;
  const text = typeof errorMessage === 'string' ? errorMessage.slice(0, 500) : '';
  let code;
  try {
    const parsed = JSON.parse(text);
    code = parsed?.code ?? parsed?.errorCode ?? parsed?.failureType ?? parsed?.error?.code;
  } catch {
    // Engine output may end mid-JSON. Only accept a complete allowlisted code
    // value; do not turn a truncated/free-form value into a category key.
    code = text.match(/"(?:code|errorCode|failureType)"\s*:\s*"([A-Za-z0-9_-]{1,64})"/)?.[1];
  }
  const structured = safeReason(code);
  if (structured) return structured;
  if (/timed?\s*out|timeout|ETIMEDOUT/i.test(text)) return 'timeout';
  if (/abort|cancelled|canceled/i.test(text)) return 'cancelled';
  if (/rate.?limit|too many requests|\b429\b/i.test(text)) return 'rate_limit';
  if (/EACCES|EPERM|permission denied|access denied|forbidden|unauthorized|\b40[13]\b/i.test(text)) return 'permission';
  if (/ENOENT|not found|does not exist|\b404\b/i.test(text)) return 'not_found';
  if (/ECONN|ENOTFOUND|EAI_AGAIN|fetch failed|network|socket/i.test(text)) return 'network';
  if (/already exists|uncommitted changes|conflict/i.test(text)) return 'conflict';
  if (/HTTP\s*(?:error[: ]*)?[45]\d\d/i.test(text)) return 'http_error';
  return 'other';
}

function readToolRecord(rec, ringSize) {
  const callCount = count(rec.callCount);
  return {
    callCount,
    errorCount: Math.min(callCount, count(rec.errorCount)),
    skippedCount: count(rec.skippedCount),
    legacyCallCount: Math.min(callCount, count(rec.legacyCallCount ?? callCount)),
    days: readDays(rec.days, utcDay(Date.now())),
    totalDurationMs: nonnegative(rec.totalDurationMs) ? rec.totalDurationMs : 0,
    durations: Array.isArray(rec.durations) ? rec.durations.slice(-ringSize).filter(nonnegative) : [],
    lastCalledAt: typeof rec.lastCalledAt === 'string' ? rec.lastCalledAt : null,
    // Old durations/lastError cannot tell us which calls failed. Never infer
    // recent outcomes from lifetime counters on legacy files.
    recentOutcomes: Array.isArray(rec.recentOutcomes)
      ? rec.recentOutcomes.slice(-RECENT_WINDOW_SIZE).map(value => value === null ? null : safeReason(value) || 'other')
      : [],
  };
}

function emptyToolRecord() {
  return {
    callCount: 0,
    errorCount: 0,
    totalDurationMs: 0,
    durations: [],
    lastCalledAt: null,
    skippedCount: 0,
    legacyCallCount: 0,
    days: Object.create(null),
    recentOutcomes: [],
  };
}

function percentile(sortedAsc, p) {
  if (!Array.isArray(sortedAsc) || sortedAsc.length === 0) return 0;
  const idx = Math.min(
    sortedAsc.length - 1,
    Math.max(0, Math.floor((p / 100) * sortedAsc.length))
  );
  return sortedAsc[idx];
}

export class ToolUsageStats {
  /** @type {string} */
  #path;
  #legacyPath;
  #legacyCheckpoint = Object.create(null);
  /** @type {Record<string, ReturnType<typeof emptyToolRecord>>} */
  #tools;
  /** @type {number} */
  #ringSize;
  /** @type {number} */
  #flushEveryN;
  /** @type {number} */
  #flushIntervalMs;
  /** @type {number} */
  #recordsSinceFlush;
  /** @type {number} */
  #lastFlushAt;
  /** @type {Promise<void> | null} */
  #flushInFlight;

  constructor({
    yeaftDir = process.env.YEAFT_DIR || join(homedir(), '.yeaft'),
    path = join(yeaftDir, 'stats', 'tool-usage.json'),
    ringSize = DEFAULT_RING_SIZE,
    flushEveryN = DEFAULT_FLUSH_EVERY_N,
    flushIntervalMs = DEFAULT_FLUSH_INTERVAL_MS,
  } = {}) {
    // `path` still identifies the schema-1 location, including custom paths.
    // Never write there: a downgraded writer discards fields it doesn't know.
    this.#legacyPath = path;
    const ext = extname(path);
    this.#path = `${path.slice(0, path.length - ext.length)}.v${SCHEMA_VERSION}${ext}`;
    this.#tools = Object.create(null);
    this.#ringSize = ringSize;
    this.#flushEveryN = flushEveryN;
    this.#flushIntervalMs = flushIntervalMs;
    this.#recordsSinceFlush = 0;
    this.#lastFlushAt = 0;
    this.#flushInFlight = null;
  }

  /**
   * Best-effort, read-only load. Call before recording (usually at boot).
   */
  loadSync() {
    const read = (path, schema) => {
      try { return parseStats(readFileSync(path, 'utf8'), schema); } catch { return null; }
    };
    this.#loadSnapshots(read(this.#path, SCHEMA_VERSION), read(this.#legacyPath, 1));
  }

  /**
   * Async load — alternative to loadSync for code paths that prefer
   * async I/O. Same best-effort semantics.
   */
  async load() {
    const read = async (path, schema) => {
      try { return parseStats(await fsp.readFile(path, 'utf8'), schema); } catch { return null; }
    };
    const [current, legacy] = await Promise.all([read(this.#path, SCHEMA_VERSION), read(this.#legacyPath, 1)]);
    this.#loadSnapshots(current, legacy);
  }

  #loadSnapshots(current, legacy) {
    // Rebuild from the committed pair on every read, so a read-only reload
    // before the next flush sees the same totals, not another delta.
    const tools = Object.create(null);
    const checkpoint = Object.create(null);
    for (const [name, row] of Object.entries(current?.tools ?? {})) {
      if (isRecord(row)) tools[name] = readToolRecord(row, this.#ringSize);
    }
    for (const [name, row] of Object.entries(current?.legacyCheckpoint ?? {})) {
      const totals = legacyTotals(row);
      if (totals) checkpoint[name] = row.blocked === true ? { ...totals, blocked: true } : totals;
    }
    for (const [name, row] of Object.entries(legacy?.tools ?? {})) {
      const totals = legacyTotals(row);
      if (!totals) continue;
      const prior = checkpoint[name];
      if (prior?.blocked) continue;

      const source = readToolRecord(row, this.#ringSize);
      if (!prior && !tools[name]) {
        // Includes already-classified history from the pre-fix schema-1
        // writer. True schema-1 rows have no taxonomy and remain legacy.
        tools[name] = source;
      } else {
        const calls = totals.callCount - (prior?.callCount ?? 0);
        const errors = totals.errorCount - (prior?.errorCount ?? 0);
        const duration = totals.totalDurationMs - (prior?.totalDurationMs ?? 0);
        if (prior && (calls < 0 || errors < 0 || errors > calls || duration < 0 || (calls === 0 && duration !== 0))) {
          // A reset/rewind has no generation marker. Keep the previously
          // imported data and do not guess where that stream continues.
          checkpoint[name] = { ...prior, blocked: true };
          continue;
        }
        if (calls > 0) {
          const dest = tools[name] ??= emptyToolRecord();
          dest.callCount += calls;
          dest.legacyCallCount += calls;
          dest.errorCount += errors;
          dest.totalDurationMs += duration;
          dest.durations = [...dest.durations, ...source.durations.slice(-calls)].slice(-this.#ringSize);
          dest.recentOutcomes = [...dest.recentOutcomes, ...source.recentOutcomes.slice(-calls)].slice(-RECENT_WINDOW_SIZE);
          const destTime = Date.parse(dest.lastCalledAt);
          if (Date.parse(source.lastCalledAt) > (Number.isNaN(destTime) ? -Infinity : destTime)) {
            dest.lastCalledAt = source.lastCalledAt;
          }
        }
      }
      checkpoint[name] = totals;
    }
    this.#tools = tools;
    this.#legacyCheckpoint = checkpoint;
  }

  /**
   * Record a classified attempt. Only an explicit skipped outcome excludes a
   * rejected call from the failure rate. A missing/unknown outcome retains the
   * legacy isError accounting. Error text is read only to select an allowlisted
   * reason; never store it or use it to infer the disposition.
   *
   * @param {{ name: string, durationMs?: number, outcome?: 'succeeded'|'failed'|'skipped', isError?: boolean, errorMessage?: string|null, errorCode?: string|null }} args
   */
  record({ name, durationMs = 0, outcome, isError = false, errorMessage = null, errorCode = null } = {}) {
    if (typeof name !== 'string' || !name) return;
    const now = Date.now();
    const rec = this.#tools[name] ??= emptyToolRecord();
    const skipped = outcome === 'skipped';
    const legacy = !skipped && outcome !== 'failed' && outcome !== 'succeeded';
    const failed = legacy ? isError : outcome === 'failed';
    if (!legacy) {
      const today = utcDay(now);
      if (!rec.days[today]) rec.days = readDays(rec.days, today);
      const day = rec.days[today] ??= emptyCounts();
      if (skipped) day.skippedCount += 1;
      else {
        day.callCount += 1;
        if (failed) day.errorCount += 1;
      }
    }
    if (skipped) rec.skippedCount += 1;
    else {
      const parsedDuration = Number(durationMs);
      const dur = nonnegative(parsedDuration) ? parsedDuration : 0;
      if (legacy) rec.legacyCallCount += 1;
      rec.callCount += 1;
      if (failed) rec.errorCount += 1;
      rec.totalDurationMs += dur;
      rec.durations.push(dur);
      if (rec.durations.length > this.#ringSize) rec.durations.splice(0, rec.durations.length - this.#ringSize);
      rec.lastCalledAt = new Date(now).toISOString();
      rec.recentOutcomes.push(failed ? errorReason(errorMessage, errorCode) : null);
      if (rec.recentOutcomes.length > RECENT_WINDOW_SIZE) {
        rec.recentOutcomes.splice(0, rec.recentOutcomes.length - RECENT_WINDOW_SIZE);
      }
    }
    this.#recordsSinceFlush += 1;
    this.#maybeFlush();
  }

  #maybeFlush() {
    const now = Date.now();
    const stale = now - this.#lastFlushAt >= this.#flushIntervalMs;
    const overflow = this.#recordsSinceFlush >= this.#flushEveryN;
    if (!stale && !overflow) return;
    // If a write is already in flight, skip — the in-memory state is
    // ahead of disk, but #recordsSinceFlush will trigger the next overflow.
    if (this.#flushInFlight) return;
    this.#startFlush();
  }

  /**
   * Persist current state. Writes atomically via .tmp + rename.
   *
   * Coalesces with any in-flight throttled flush — first awaits it (the
   * in-flight write captured a *snapshot* taken before this call, so it
   * may not include the latest record), then schedules a fresh singleton
   * flush so the on-disk state matches the in-memory state at the moment
   * this method resolves. Recheck after each wait so simultaneous calls
   * also serialize on this instance.
   */
  async flush() {
    while (this.#flushInFlight) {
      try { await this.#flushInFlight; } catch { /* swallow */ }
    }
    this.#startFlush();
    try { await this.#flushInFlight; } catch { /* swallow */ }
  }

  #startFlush() {
    this.#flushInFlight = this.#doFlush().catch(() => {
      // Persisted-write failures are non-fatal: in-memory state is the
      // source of truth for the current session.
    }).finally(() => {
      this.#flushInFlight = null;
    });
  }

  async #doFlush() {
    const payload = {
      schema: SCHEMA_VERSION,
      writtenAt: new Date().toISOString(),
      tools: this.#tools,
      legacyCheckpoint: this.#legacyCheckpoint,
    };
    const json = JSON.stringify(payload, null, 2);
    // Capture the records-since-flush count at write-start. Any records
    // that land during the async write must still count toward the next
    // overflow trigger, so we subtract only what we actually persisted —
    // not whatever value `#recordsSinceFlush` happens to be when rename
    // returns.
    const flushedCount = this.#recordsSinceFlush;
    const dir = dirname(this.#path);
    try {
      await fsp.mkdir(dir, { recursive: true });
    } catch {
      // mkdir failure (perm denied, etc.) — abort silently.
      return;
    }
    const tmpPath = `${this.#path}.${randomUUID()}.tmp`;
    try {
      await fsp.writeFile(tmpPath, json, 'utf8');
      await fsp.rename(tmpPath, this.#path);
      this.#lastFlushAt = Date.now();
      this.#recordsSinceFlush = Math.max(0, this.#recordsSinceFlush - flushedCount);
    } catch {
      // Try to clean the tmp file if it dangling.
      try { await fsp.unlink(tmpPath); } catch { /* swallow */ }
    }
  }

  /**
   * Snapshot for CLI/UI rendering. Lifetime includes original legacy counts;
   * rolling UTC-date counters contain only explicitly classified attempts.
   * Recent sample reasons come from the last bounded ring of counted calls.
   * Its reason counters sum to recent.errorCount and its rate is null when
   * there are no samples (including legacy files with no recentOutcomes).
   *
   * @returns {Record<string, {callCount: number, errorCount: number, errorRate: number, avgMs: number, p50Ms: number, p95Ms: number, lastCalledAt: string|null, skippedCount: number, legacyCallCount: number, windows: Record<number, {callCount: number, errorCount: number, skippedCount: number, errorRate: number|null}>, recent: {windowSize: number, callCount: number, errorCount: number, errorRate: number|null, errorReasons: Record<string, number>}}> }
   */
  snapshot() {
    /** @type {Record<string, any>} */
    const out = Object.create(null);
    const today = utcDay(Date.now());
    for (const [name, rec] of Object.entries(this.#tools)) {
      const sorted = rec.durations.slice().sort((a, b) => a - b);
      const avg = rec.callCount > 0 ? rec.totalDurationMs / rec.callCount : 0;
      const errorReasons = Object.create(null);
      let recentErrors = 0;
      for (const reason of rec.recentOutcomes) {
        if (reason === null) continue;
        recentErrors += 1;
        errorReasons[reason] = (errorReasons[reason] || 0) + 1;
      }
      const recentCalls = rec.recentOutcomes.length;
      const windows = Object.fromEntries(WINDOW_DAYS.map(size => {
        const totals = emptyCounts();
        for (let day = today - size + 1; day <= today; day++) {
          const row = rec.days[day];
          if (!row) continue;
          totals.callCount += row.callCount;
          totals.errorCount += row.errorCount;
          totals.skippedCount += row.skippedCount;
        }
        return [size, { ...totals, errorRate: totals.callCount > 0 ? totals.errorCount / totals.callCount : null }];
      }));
      out[name] = {
        callCount: rec.callCount,
        errorCount: rec.errorCount,
        errorRate: rec.callCount > 0 ? rec.errorCount / rec.callCount : 0,
        avgMs: Math.round(avg),
        p50Ms: Math.round(percentile(sorted, 50)),
        p95Ms: Math.round(percentile(sorted, 95)),
        lastCalledAt: rec.lastCalledAt,
        skippedCount: rec.skippedCount,
        legacyCallCount: rec.legacyCallCount,
        windows,
        recent: {
          windowSize: RECENT_WINDOW_SIZE,
          callCount: recentCalls,
          errorCount: recentErrors,
          errorRate: recentCalls > 0 ? recentErrors / recentCalls : null,
          errorReasons,
        },
      };
    }
    return out;
  }

  /**
   * From a list of registered tool names, return the ones that have
   * never had an attempt recorded (including skips). Useful for the
   * `yeaft-stats --unused` CLI mode — surfaces dead/defined-but-unused
   * tools.
   *
   * @param {string[]} registeredNames
   * @returns {string[]}
   */
  getRegisteredButUncalled(registeredNames) {
    if (!Array.isArray(registeredNames)) return [];
    const out = [];
    for (const name of registeredNames) {
      const rec = this.#tools[name];
      if (!rec || (rec.callCount === 0 && rec.skippedCount === 0)) out.push(name);
    }
    return out.sort();
  }

  /** Path used for persistence — for tests / CLI display. */
  get path() {
    return this.#path;
  }

  /**
   * Reset both on-disk sources as well as the in-memory counters.
   * Used by the `yeaft-stats --reset` CLI mode.
   */
  async reset() {
    while (this.#flushInFlight) await this.#flushInFlight;
    // Remove the legacy source first; otherwise a failed unlink there
    // could make already imported history reappear on the next load.
    for (const path of [this.#legacyPath, this.#path]) {
      try { await fsp.unlink(path); } catch (err) { if (err?.code !== 'ENOENT') throw err; }
    }
    this.#tools = Object.create(null);
    this.#legacyCheckpoint = Object.create(null);
    this.#recordsSinceFlush = 0;
    this.#lastFlushAt = 0;
  }
}

export default ToolUsageStats;
