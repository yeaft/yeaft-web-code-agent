/**
 * Agent-owned model catalog and runtime capabilities. A config read publishes
 * only a changed catalog (or read error). Registration replays the snapshot
 * because the Server's per-connection cache is new even if ours is unchanged.
 */

import { createHash } from 'node:crypto';
import { watch } from 'node:fs';
import { basename, join } from 'node:path';
import ctx from '../context.js';
import { sendToServer } from '../connection/buffer.js';
import { loadConfig } from './config.js';
import { DEFAULT_YEAFT_DIR } from './init.js';

const CONFIG_FILENAME = 'config.json';
const DEBOUNCE_MS = 300;

function normalizeAvailableModels(models) {
  if (!Array.isArray(models)) return [];
  return models
    .map((m) => {
      if (typeof m === 'string') return { id: m, label: m };
      if (!m || typeof m !== 'object' || typeof m.id !== 'string' || !m.id) return null;
      return { ...m, label: m.label || m.id };
    })
    .filter(Boolean);
}

export function createYeaftStatusCache(options = {}) {
  const load = options.loadConfig || loadConfig;
  const openWatch = options.watch || watch;
  const emit = options.emit || ((event) => sendToServer({ type: 'yeaft_output', event }));
  const now = options.now || Date.now;
  const catalogEpoch = `${process.pid}-${now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  const configDir = () => (options.getYeaftDir ? options.getYeaftDir() : ctx.CONFIG?.yeaftDir)
    || process.env.YEAFT_DIR || DEFAULT_YEAFT_DIR;
  let snapshot = null;
  let watcher = null;
  let settleTimer = null;
  let watchingDir = null;
  let onConfigRead = null;

  function buildEvent() {
    return { type: 'yeaft_status', availableModels: [], ...snapshot, refreshing: false };
  }

  function current() {
    return snapshot ? { ...snapshot, availableModels: normalizeAvailableModels(snapshot.availableModels) } : null;
  }

  function emitSnapshot() {
    if (!snapshot) return null;
    const event = buildEvent();
    emit(event);
    return event;
  }

  // Accept only unoverridden Agent config, never a Session/VP effective config.
  // All reads and commits are synchronous so an older read cannot publish after
  // a newer save, even when a file notification arrives on the same tick.
  function observeConfig(config, { reason = 'config_read', replay = false, refreshRuntime = false } = {}) {
    if (config.configReadError) return snapshot ? buildEvent() : null;
    const model = config.primaryModel || config.model || null;
    const modelEffort = config.modelEffort || null;
    const availableModels = normalizeAvailableModels(config.availableModels);
    const catalogDigest = createHash('sha256')
      .update(JSON.stringify({ model, modelEffort, availableModels }))
      .digest('hex');
    const changed = catalogDigest !== snapshot?.catalogDigest;
    // Runtime routing can change without any public model change (e.g. key or
    // endpoint rotation). The runtime owns that separate, private deduplication.
    if (refreshRuntime) onConfigRead?.(config);
    if (!changed && !snapshot?.refreshError) return replay ? emitSnapshot() : buildEvent();

    const refreshedAt = now();
    snapshot = {
      ...snapshot,
      yeaftDir: config.dir || configDir(),
      model,
      modelEffort,
      availableModels,
      catalogEpoch,
      catalogDigest,
      catalogRevision: (snapshot?.catalogRevision || 0) + Number(changed),
      catalogRefreshedAt: refreshedAt,
      refreshedAt,
      refreshStartedAt: refreshedAt,
      refreshReason: reason,
      refreshError: null,
      refreshing: false,
    };
    return emitSnapshot();
  }

  function refresh({ reason = 'manual', replay = false, refreshRuntime = false, jsonConfig } = {}) {
    let config;
    const dir = configDir();
    try {
      config = load({ dir }, { strictConfigJson: true, jsonConfig });
    } catch {
      // A direct writer can temporarily expose invalid JSON. Keep the last good
      // list and never put raw parser text (which can contain secrets) on the wire.
      const refreshError = 'Could not read Agent config.json';
      if (snapshot?.refreshError === refreshError && !replay) return buildEvent();
      snapshot = { ...snapshot, yeaftDir: dir, refreshError, refreshReason: reason, refreshing: false };
      return emitSnapshot();
    }
    return observeConfig(config, { reason, replay, refreshRuntime });
  }

  function hydrateFromSession(sessionLike, { reason = 'session_ready', emitEvent = true } = {}) {
    if (!sessionLike) return null;
    const previous = snapshot || {};
    const sessionConfig = sessionLike.config;
    const next = {
      ...previous,
      ...(!previous.catalogDigest && {
        model: sessionConfig?.primaryModel || sessionConfig?.model || previous.model || null,
        modelEffort: sessionConfig?.modelEffort || previous.modelEffort || null,
        availableModels: sessionConfig?.availableModels?.length
          ? normalizeAvailableModels(sessionConfig.availableModels)
          : previous.availableModels,
      }),
      yeaftDir: previous.yeaftDir || sessionLike.yeaftDir || sessionConfig?.dir || null,
      skills: sessionLike.status?.skills ?? previous.skills,
      mcpServers: sessionLike.status?.mcpServers ?? previous.mcpServers,
      tools: sessionLike.status?.tools ?? previous.tools,
    };
    const sameStatus = ['model', 'modelEffort', 'availableModels', 'yeaftDir', 'skills', 'mcpServers', 'tools']
      .every(key => JSON.stringify(next[key]) === JSON.stringify(previous[key]));
    if (sameStatus && snapshot) return buildEvent();
    snapshot = { ...next, refreshedAt: now(), refreshReason: reason };
    return emitEvent ? emitSnapshot() : buildEvent();
  }

  function scheduleRead() {
    clearTimeout(settleTimer);
    settleTimer = setTimeout(() => {
      settleTimer = null;
      if (!watchingDir) return;
      // On inode-based platforms the old watcher survives an atomic replace,
      // but still points at the old inode. Rebind *before* reading the path.
      rebindWatch();
      refresh({ reason: 'config_changed', refreshRuntime: true });
    }, options.debounceMs ?? DEBOUNCE_MS);
    settleTimer.unref?.();
  }

  function open(target, directory = false) {
    const next = openWatch(target, { persistent: false }, (_event, filename) => {
      if (watcher !== next) return;
      if (directory && filename != null && basename(String(filename)).toLowerCase() !== CONFIG_FILENAME) return;
      scheduleRead();
    });
    next.on('error', () => {
      if (watcher !== next) return;
      watcher = null;
      next.close();
      scheduleRead();
    });
    return next;
  }

  function rebindWatch() {
    const previous = watcher;
    const file = join(watchingDir, CONFIG_FILENAME);
    watcher = null;
    try {
      try {
        watcher = open(file);
      } catch (error) {
        if (error?.code !== 'ENOENT') return;
        watcher = open(watchingDir, true);
        // Close the gap between ENOENT and watching the directory: if the file
        // appeared in that window, switch to file watch now, not on another edit.
        try {
          const fileWatcher = open(file);
          watcher.close();
          watcher = fileWatcher;
        } catch { /* retain the directory watcher until creation */ }
      }
    } catch { /* reconnect and natural config reads still work without fs.watch */ }
    finally { previous?.close(); }
  }

  // Called at registration, including reconnect. Never arms a periodic read.
  function start({ onRead } = {}) {
    const reason = watchingDir ? 'reconnect' : 'startup';
    clearTimeout(settleTimer);
    settleTimer = null;
    watchingDir = configDir();
    onConfigRead = onRead || null;
    rebindWatch();
    return refresh({ reason, replay: true, refreshRuntime: true });
  }

  function stop() {
    clearTimeout(settleTimer);
    settleTimer = null;
    watchingDir = null;
    onConfigRead = null;
    const previous = watcher;
    watcher = null;
    previous?.close();
  }

  return { current, refresh, observeConfig, hydrateFromSession, start, stop };
}

export const yeaftStatusCache = createYeaftStatusCache();

export function startYeaftStatusRefresh(options) {
  return yeaftStatusCache.start(options);
}

export function stopYeaftStatusRefresh() {
  yeaftStatusCache.stop();
}

export function refreshYeaftStatus(options) {
  return yeaftStatusCache.refresh(options);
}

export function observeYeaftConfig(config, options) {
  return yeaftStatusCache.observeConfig(config, options);
}

export function hydrateYeaftStatusFromSession(sessionLike, options) {
  return yeaftStatusCache.hydrateFromSession(sessionLike, options);
}
