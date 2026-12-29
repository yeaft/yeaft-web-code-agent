/**
 * manager.js — Session-scoped background task manager.
 *
 * First-class tasks cover shell background commands today and provide the
 * shared model that sub-agents can attach to next.
 */

import { randomUUID } from 'crypto';
import {
  TaskStore,
  TASK_RESULT_DELIVERY,
  TASK_STATUS,
  isTerminalTaskStatus,
  normalizeTaskResultDelivery,
  taskResultDeliveryFor,
} from './store.js';
import { startShellProcess } from './shell-runner.js';
import { getRuntimePlatformInfo } from '../runtime-platform.js';

const LOG_PREVIEW_BYTES = 4096;
const SUB_AGENT_LOG_PREVIEW_BYTES = 1024 * 1024;
const DEFAULT_CANCEL_ESCALATION_MS = 2000;
export const DEFAULT_TASK_WAIT_MS = 120_000;
export const MAX_TASK_WAIT_MS = 600_000;
export const MAX_TASK_WAIT_IDS = 32;

function logPreviewBytesFor(task) {
  return task?.kind === 'sub_agent' ? SUB_AGENT_LOG_PREVIEW_BYTES : LOG_PREVIEW_BYTES;
}

function nowIso() {
  return new Date().toISOString();
}

function makeTaskId() {
  return `task_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
}

// An omitted effort means unobserved; null means the adapter reported no
// effective tier. A legacy task has no route at all.
function subAgentRouteSnapshot(kind, route) {
  if (kind !== 'sub_agent' || !route || typeof route !== 'object') return undefined;
  return {
    ...(typeof route.model === 'string' && route.model ? { model: route.model } : {}),
    ...(typeof route.effort === 'string' || route.effort === null ? { effort: route.effort } : {}),
    ...(typeof route.sceneId === 'string' || route.sceneId === null ? { sceneId: route.sceneId } : {}),
  };
}

function publicSnapshot(task) {
  if (!task) return null;
  return {
    id: task.id,
    sessionId: task.sessionId,
    ownerVpId: task.ownerVpId || null,
    kind: task.kind,
    title: task.title,
    status: task.status,
    resultDelivery: taskResultDeliveryFor(task),
    createdAt: task.createdAt,
    startedAt: task.startedAt,
    updatedAt: task.updatedAt,
    endedAt: task.endedAt || null,
    runtime: task.runtime || {},
    log: task.log || {},
    result: task.result || {},
    source: task.source || {},
    ...(task.kind === 'sub_agent' && task.subAgentRoute ? { subAgentRoute: { ...task.subAgentRoute } } : {}),
  };
}

export class TaskManager {
  constructor({ yeaftDir, onEvent = null, runtimePlatform = null, cancelEscalationMs = DEFAULT_CANCEL_ESCALATION_MS } = {}) {
    if (!yeaftDir) throw new Error('TaskManager requires yeaftDir');
    this.store = new TaskStore({ yeaftDir });
    this.onEvent = typeof onEvent === 'function' ? onEvent : null;
    this.runtimePlatform = runtimePlatform || getRuntimePlatformInfo();
    this.cancelEscalationMs = Number.isFinite(cancelEscalationMs)
      ? Math.max(0, Math.floor(cancelEscalationMs))
      : DEFAULT_CANCEL_ESCALATION_MS;
    this.active = new Map();
    this.processes = new Map();
    this.cancelEscalationTimers = new Map();
    this.waiters = new Map();
    this.pendingStartupEvents = [];
    this.#loadPersistedRunningTasks();
  }

  setEventSink(onEvent) {
    const sink = typeof onEvent === 'function' ? onEvent : null;
    this.onEvent = sink;
    if (!sink || this.pendingStartupEvents.length === 0) return;

    const pending = this.pendingStartupEvents;
    this.pendingStartupEvents = [];
    for (const event of pending) this.#deliverEvent(event, sink);
  }

  #key(sessionId, taskId) {
    return `${sessionId || 'default'}::${taskId}`;
  }

  #deliverEvent(event, sink = this.onEvent) {
    try { sink?.(event); } catch { /* event sinks must not break tasks */ }
  }

  #taskForOwner(sessionId, taskId, ownerVpId = null) {
    const task = this.active.get(this.#key(sessionId, taskId)) || this.store.readTask(sessionId, taskId);
    // Store path normalization is not an authorization check: distinct ids can
    // map to the same path. Verify the persisted identity as well as the owner.
    if (!task || task.sessionId !== (sessionId || 'default') || task.id !== taskId) return null;
    if (ownerVpId && task.ownerVpId !== ownerVpId) return null;
    return task;
  }

  #settleWaiters(key, task) {
    const waiters = this.waiters.get(key);
    if (!waiters) return;
    this.waiters.delete(key);
    for (const settle of [...waiters]) settle(task);
  }

  #emit(event, task, extra = {}, { deferUntilSink = false } = {}) {
    const payload = { type: 'yeaft_task_event', event, task: publicSnapshot(task), ...extra };
    if (!this.onEvent && deferUntilSink) {
      this.pendingStartupEvents.push(payload);
      return;
    }
    this.#deliverEvent(payload);
  }

  #loadPersistedRunningTasks() {
    for (const task of this.store.loadActiveTasks()) {
      const orphaned = {
        ...task,
        status: TASK_STATUS.ORPHANED,
        updatedAt: nowIso(),
        endedAt: nowIso(),
        result: {
          ...(task.result || {}),
          error: 'Agent restarted while task was running; process control was lost.',
        },
      };
      this.store.writeTask(orphaned);
      this.store.appendEvent(orphaned.sessionId, { event: 'orphaned', taskId: orphaned.id });
      this.#emit('completed', orphaned, {}, { deferUntilSink: true });
    }
  }

  startTask({ sessionId, ownerVpId = null, kind = 'tool', title = '', runtime = {}, source = {}, logPath = null, resultDelivery = TASK_RESULT_DELIVERY.STATUS_ONLY, subAgentRoute = null } = {}) {
    const taskId = makeTaskId();
    const resolvedSessionId = sessionId || 'default';
    const normalizedResultDelivery = normalizeTaskResultDelivery(resultDelivery);
    if (normalizedResultDelivery !== resultDelivery) {
      console.warn(`[Yeaft] Invalid task resultDelivery ${String(resultDelivery)}; using ${TASK_RESULT_DELIVERY.STATUS_ONLY}.`);
    }
    const route = subAgentRouteSnapshot(kind, subAgentRoute);
    const task = {
      id: taskId,
      sessionId: resolvedSessionId,
      ownerVpId,
      kind,
      title: title || kind,
      status: TASK_STATUS.RUNNING,
      resultDelivery: normalizedResultDelivery,
      createdAt: nowIso(),
      startedAt: nowIso(),
      updatedAt: nowIso(),
      endedAt: null,
      source,
      runtime,
      ...(route ? { subAgentRoute: route } : {}),
      log: {
        path: logPath || this.store.logPath(resolvedSessionId, taskId),
        bytes: 0,
        preview: '',
      },
      result: {},
    };
    this.store.writeTask(task);
    this.store.appendEvent(task.sessionId, { event: 'started', taskId: task.id, kind: task.kind });
    this.active.set(this.#key(task.sessionId, task.id), task);
    this.#emit('started', task);
    return publicSnapshot(task);
  }

  completeTask(sessionId, taskId, opts = {}) {
    return this.#completeTask(sessionId, taskId, opts);
  }

  // Replace model and effort together so an unreported effort on a fallback
  // request cannot be mistaken for the previous model's effort.
  setSubAgentRoute(sessionId, taskId, route) {
    const task = this.active.get(this.#key(sessionId, taskId));
    const next = subAgentRouteSnapshot(task?.kind, route);
    if (!next) return;
    const previous = task.subAgentRoute;
    if (previous && previous.model === next.model && previous.effort === next.effort
      && previous.sceneId === next.sceneId) return;
    const updated = { ...task, subAgentRoute: next, updatedAt: nowIso() };
    this.store.writeTask(updated);
    Object.assign(task, updated);
    this.#emit('updated', task);
  }

  startShellTask({ command, cwd, sessionId, ownerVpId = null, title = '', source = {}, runtimePlatform = null, resultDelivery = TASK_RESULT_DELIVERY.STATUS_ONLY } = {}) {
    if (!command || typeof command !== 'string') throw new Error('command is required');
    const runtime = runtimePlatform || this.runtimePlatform;
    const started = this.startTask({
      sessionId,
      ownerVpId,
      kind: 'shell',
      title: title || command.slice(0, 120),
      resultDelivery,
      source,
      runtime: {
        command,
        cwd,
        pid: null,
        systemdScope: null,
        platform: runtime?.platform || process.platform,
      },
    });
    const key = this.#key(started.sessionId, started.id);
    const task = this.active.get(key);
    const onError = (err) => this.#completeTask(task.sessionId, task.id, {
      status: TASK_STATUS.FAILED,
      error: err?.message || String(err),
    });
    let runner;
    try {
      runner = startShellProcess({
        command,
        cwd,
        runtimePlatform: runtime,
        scopeId: task.id,
        onOutput: (stream, text) => {
          const prefix = stream === 'stderr' ? '[stderr] ' : '';
          this.store.appendLog(task.sessionId, task.id, prefix ? text.split(/(\n)/).map(part => part === '\n' ? part : (part ? `${prefix}${part}` : part)).join('') : text);
          this.refreshTaskLog(task.sessionId, task.id);
        },
        onExit: ({ code, signal }) => {
          this.#completeTask(task.sessionId, task.id, {
            status: code === 0 ? TASK_STATUS.SUCCEEDED : TASK_STATUS.FAILED,
            exitCode: code,
            signal,
          });
        },
        onError,
      });
    } catch (err) {
      // A synchronous spawn failure has the same terminal contract as an
      // asynchronous 'error'. Let Bash register its owner before delivery.
      queueMicrotask(() => onError(err));
      return started;
    }

    task.runtime.pid = runner.pid;
    task.runtime.systemdScope = runner.systemdScope || null;
    this.processes.set(key, runner);
    this.store.writeTask(task);
    this.#emit('updated', task);
    return publicSnapshot(task);
  }

  /** Stop automatic follow-up for matching owned shell jobs without stopping them. */
  detachShellTaskResults(sessionId, matches) {
    for (const task of this.active.values()) {
      if ((sessionId && task.sessionId !== sessionId) || task.kind !== 'shell'
          || task.resultDelivery !== TASK_RESULT_DELIVERY.MODEL_REENTRY || !matches(task)) continue;
      task.resultDelivery = TASK_RESULT_DELIVERY.STATUS_ONLY;
      task.updatedAt = nowIso();
      try { this.store.writeTask(task); } catch (err) {
        // Stop must still abort the turn and suppress callbacks in this process.
        console.warn(`[Yeaft] Could not persist detached delivery for ${task.id}:`, err?.code || err?.name);
      }
      this.#emit('updated', task);
    }
  }

  #completeTask(sessionId, taskId, { status, exitCode = null, signal = null, error = null, summary = null } = {}) {
    const key = this.#key(sessionId, taskId);
    const task = this.active.get(key) || this.store.readTask(sessionId, taskId);
    if (!task || isTerminalTaskStatus(task.status)) return publicSnapshot(task);
    const escalationTimer = this.cancelEscalationTimers.get(key);
    if (escalationTimer) {
      clearTimeout(escalationTimer);
      this.cancelEscalationTimers.delete(key);
    }
    const logPath = task.log?.path || this.store.logPath(sessionId, taskId);
    const tail = this.store.readLogFile(logPath, { tail: true, maxBytes: logPreviewBytesFor(task) });
    const cancelRequested = !!task.runtime?.cancelRequestedAt;
    task.status = cancelRequested ? TASK_STATUS.CANCELLED : (status || TASK_STATUS.FAILED);
    task.updatedAt = nowIso();
    task.endedAt = nowIso();
    task.log = { ...(task.log || {}), path: tail.path, bytes: tail.bytes, preview: tail.text };
    task.result = { ...(task.result || {}), exitCode, signal, error, summary };
    this.store.writeTask(task);
    this.store.appendEvent(sessionId, { event: 'completed', taskId, status: task.status, exitCode, signal, error, summary });
    this.active.delete(key);
    this.processes.delete(key);
    // Claim the first completion before calling a potentially reentrant sink.
    // Promise continuations still run after the normal event has been emitted.
    this.#settleWaiters(key, task);
    this.#emit('completed', task);
    return publicSnapshot(task);
  }

  cancelTask(sessionId, taskId, ownerVpId = null) {
    const key = this.#key(sessionId, taskId);
    const task = this.#taskForOwner(sessionId, taskId, ownerVpId);
    if (!task) return { ok: false, error: `Unknown task: ${taskId}` };
    if (isTerminalTaskStatus(task.status)) return { ok: true, task: publicSnapshot(task) };
    const runner = this.processes.get(key);
    if (!runner) {
      return {
        ok: false,
        error: 'Unable to cancel task: no live process handle.',
        task: publicSnapshot(task),
      };
    }

    if (!task.runtime?.cancelRequestedAt) {
      const signalled = runner.kill('SIGTERM');
      if (!signalled) {
        return {
          ok: false,
          error: 'Unable to cancel task: process-tree signal failed.',
          task: publicSnapshot(task),
        };
      }
      const cancelRequestedAt = nowIso();
      task.runtime = {
        ...(task.runtime || {}),
        cancelRequestedAt,
        cancelSignal: 'SIGTERM',
        cancelEscalationMs: this.cancelEscalationMs,
      };
      task.updatedAt = cancelRequestedAt;
      this.store.writeTask(task);
      this.active.set(key, task);
      this.store.appendEvent(sessionId, { event: 'cancel_requested', taskId, signal: 'SIGTERM' });
      this.#emit('updated', task, { cancelRequested: true });

      if (this.cancelEscalationMs >= 0 && !this.cancelEscalationTimers.has(key)) {
        const timer = setTimeout(() => {
          this.cancelEscalationTimers.delete(key);
          const current = this.active.get(key) || this.store.readTask(sessionId, taskId);
          if (!current || isTerminalTaskStatus(current.status)) return;
          const liveRunner = this.processes.get(key);
          const escalated = liveRunner ? liveRunner.kill('SIGKILL') : false;
          current.runtime = {
            ...(current.runtime || {}),
            cancelEscalatedAt: nowIso(),
            cancelEscalatedSignal: 'SIGKILL',
            cancelEscalationFailed: !escalated,
          };
          current.updatedAt = current.runtime.cancelEscalatedAt;
          this.store.writeTask(current);
          this.active.set(key, current);
          this.store.appendEvent(sessionId, { event: 'cancel_escalated', taskId, signal: 'SIGKILL', ok: escalated });
          this.#emit('updated', current, { cancelEscalated: true, cancelEscalationOk: escalated });
        }, this.cancelEscalationMs);
        if (typeof timer.unref === 'function') timer.unref();
        this.cancelEscalationTimers.set(key, timer);
      }
    }

    return { ok: true, task: publicSnapshot(task), pending: true };
  }

  listActiveTasks(sessionId = null, ownerVpId = null) {
    const tasks = Array.from(this.active.values()).filter(task => (
      (!sessionId || task.sessionId === sessionId)
      && (!ownerVpId || task.ownerVpId === ownerVpId)
    ));
    return tasks.map(publicSnapshot);
  }

  getTask(sessionId, taskId, ownerVpId = null) {
    return publicSnapshot(this.#taskForOwner(sessionId, taskId, ownerVpId));
  }

  readTaskLog(sessionId, taskId, opts = {}, ownerVpId = null) {
    const task = this.#taskForOwner(sessionId, taskId, ownerVpId);
    if (!task) return null;
    if (task?.log?.path) return this.store.readLogFile(task.log.path, opts);
    return this.store.readLog(sessionId, taskId, opts);
  }

  /** Wait for one task snapshot (legacy), or an any_completed signal for a list of IDs. */
  waitForTask(sessionId, taskId, options = {}) {
    if (options.mode === 'any_completed') return this.#waitForAnyTask(sessionId, taskId, options);
    return this.#waitForCompletion(sessionId, [taskId], options, false);
  }

  #waitForAnyTask(sessionId, taskIds, options) {
    if (!Array.isArray(taskIds) || taskIds.length < 1 || taskIds.length > MAX_TASK_WAIT_IDS
        || [...taskIds].some(id => typeof id !== 'string' || !id.trim() || id.length > 128)
        || new Set(taskIds).size !== taskIds.length) {
      return Promise.resolve({ ok: false, error: `taskIds must contain 1–${MAX_TASK_WAIT_IDS} distinct, non-empty task IDs (up to 128 characters each)` });
    }
    return this.#waitForCompletion(sessionId, taskIds, options, true);
  }

  async #waitForCompletion(sessionId, taskIds, { timeoutMs = DEFAULT_TASK_WAIT_MS, signal = null, ownerVpId = null }, any) {
    const timeout = Math.max(0, Number.isFinite(timeoutMs) ? Math.floor(timeoutMs) : DEFAULT_TASK_WAIT_MS);
    const deadline = any ? performance.now() + Math.min(timeout, MAX_TASK_WAIT_MS) : null;
    const unknown = taskId => ({ ok: false, error: `Unknown task: ${taskId}` });
    const aborted = () => Object.assign(new Error('Task wait aborted'), { name: 'AbortError' });
    const completed = task => any
      ? { ok: true, timedOut: false, taskId: task.id, status: task.status }
      : { ok: true, timedOut: false, task: publicSnapshot(task) };
    const timedOut = { ok: true, timedOut: true };

    if (any && signal?.aborted) throw aborted();
    let firstTerminal = null;
    // Authorize the entire set before exposing any state or installing waiters.
    for (const taskId of taskIds) {
      const task = this.#taskForOwner(sessionId, taskId, ownerVpId);
      if (!task) return unknown(taskId);
      if (!firstTerminal && isTerminalTaskStatus(task.status)) firstTerminal = task;
    }
    if (any && signal?.aborted) throw aborted();
    if (firstTerminal) return completed(firstTerminal);
    if (signal?.aborted) throw aborted();
    if (any && performance.now() >= deadline) return timedOut;

    return new Promise((resolve, reject) => {
      let timer = null;
      let settled = false;
      const keys = taskIds.map(taskId => this.#key(sessionId, taskId));
      const cleanup = () => {
        if (timer !== null) clearTimeout(timer);
        for (const key of keys) {
          const waiters = this.waiters.get(key);
          if (waiters?.delete(onComplete) && waiters.size === 0) this.waiters.delete(key);
        }
        signal?.removeEventListener?.('abort', onAbort);
      };
      const finish = (value, error = null) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (error) reject(error);
        else resolve(value);
      };
      const onComplete = task => finish(any && performance.now() >= deadline ? timedOut : completed(task));
      const onAbort = () => finish(null, aborted());
      const onTimeout = () => {
        if (any) return finish(timedOut);
        try {
          const [taskId] = taskIds;
          const latest = this.#taskForOwner(sessionId, taskId, ownerVpId);
          if (!latest) finish(unknown(taskId));
          else finish({ ok: true, timedOut: !isTerminalTaskStatus(latest.status), task: publicSnapshot(latest) });
        } catch (error) {
          finish(null, error);
        }
      };

      // Lookup and registration are synchronous with no host callbacks between
      // them; task completion runs on the same event loop.
      try {
        for (const key of keys) {
          const waiters = this.waiters.get(key) || new Set();
          waiters.add(onComplete);
          this.waiters.set(key, waiters);
        }
        signal?.addEventListener?.('abort', onAbort, { once: true });
        if (settled) return;
        if (signal?.aborted) return onAbort();
        timer = setTimeout(onTimeout, any ? Math.max(0, Math.ceil(deadline - performance.now())) : timeout);
        timer.unref?.();
      } catch (error) {
        finish(null, error);
      }
    });
  }

  setTaskLogPath(sessionId, taskId, logPath) {
    if (!logPath || typeof logPath !== 'string') return null;
    const key = this.#key(sessionId, taskId);
    const task = this.active.get(key) || this.store.readTask(sessionId, taskId);
    if (!task) return null;
    task.log = { ...(task.log || {}), path: logPath };
    task.updatedAt = nowIso();
    this.store.writeTask(task);
    if (!isTerminalTaskStatus(task.status)) this.active.set(key, task);
    return this.refreshTaskLog(sessionId, taskId);
  }

  refreshTaskLog(sessionId, taskId) {
    const key = this.#key(sessionId, taskId);
    const task = this.active.get(key) || this.store.readTask(sessionId, taskId);
    if (!task) return null;
    const logPath = task.log?.path || this.store.logPath(sessionId, taskId);
    const tail = this.store.readLogFile(logPath, { tail: true, maxBytes: logPreviewBytesFor(task) });
    task.log = { ...(task.log || {}), path: tail.path, bytes: tail.bytes, preview: tail.text };
    task.updatedAt = nowIso();
    this.store.writeTask(task);
    if (!isTerminalTaskStatus(task.status)) this.active.set(key, task);
    this.#emit('updated', task);
    return publicSnapshot(task);
  }
}
