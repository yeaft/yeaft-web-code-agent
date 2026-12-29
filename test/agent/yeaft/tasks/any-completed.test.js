import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { TaskManager, MAX_TASK_WAIT_IDS, MAX_TASK_WAIT_MS } from '../../../../agent/yeaft/tasks/manager.js';
import { emitStreamTaskEvent } from '../../../../agent/yeaft/tasks/result-delivery.js';
import waitTask from '../../../../agent/yeaft/tools/wait-task.js';

const sessionId = 'session_tasks';
const ownerVpId = 'vp_owner';

describe('WaitTask any_completed', () => {
  let dir, manager, ctx;
  const start = (opts = {}) => manager.startTask({ sessionId, ownerVpId, ...opts }).id;
  const complete = (id, opts = {}) => manager.completeTask(sessionId, id, { status: 'succeeded', exitCode: 0, ...opts });
  const call = async (input, context = ctx) => JSON.parse(await waitTask.execute(input, context));

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    dir = mkdtempSync(join(tmpdir(), 'yeaft-any-completed-'));
    manager = new TaskManager({ yeaftDir: dir });
    ctx = { taskManager: manager, sessionId, currentVpId: ownerVpId };
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });

  it('returns only the first completion signal and leaves normal model reentry to the event sink', async () => {
    const first = start({ kind: 'shell', resultDelivery: 'model_reentry' });
    const second = start();
    manager.store.appendLog(sessionId, first, 'automatic model payload');
    const engine = { ownsPendingAsyncTask: () => true, notifyAsyncTaskCompleted: vi.fn(() => true) };
    const owners = new Map([[first, { engine, sessionId, vpId: ownerVpId, threadId: 'main' }]]);
    const readTaskLog = vi.spyOn(manager, 'readTaskLog');
    manager.setEventSink(event => {
      emitStreamTaskEvent({ event, sessionId, asyncTaskOwners: owners });
      if (event.event === 'completed' && event.task.id === first) complete(second);
    });

    const waiting = call({ taskIds: [second, first], mode: 'any_completed', include_log: true });
    expect(vi.getTimerCount()).toBe(1);
    complete(first, { status: 'failed', exitCode: 7, error: 'an error' });
    expect(await waiting).toEqual({ mode: 'any_completed', timedOut: false, taskId: first, status: 'failed', resultConsumed: false });
    expect((await call({ taskIds: [second, first] })).taskId).toBe(second);
    expect((await call({ taskIds: [first] })).taskId).toBe(first);
    complete(first);
    expect(readTaskLog).not.toHaveBeenCalled();
    expect(engine.notifyAsyncTaskCompleted).toHaveBeenCalledTimes(1);
    expect(engine.notifyAsyncTaskCompleted.mock.calls[0][1]).toContain('automatic model payload');
    expect(manager.waiters.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('fails closed for every ID before revealing an already completed owned task', async () => {
    const own = start();
    const foreignVp = start({ ownerVpId: 'vp_other' });
    const foreignSession = start({ sessionId: 'session_other' });
    complete(own);
    for (const id of [foreignVp, foreignSession, 'missing', ` ${own}`]) {
      expect(await call({ taskIds: [own, id] })).toEqual({ error: `Unknown task: ${id}`, errorEffect: 'none' });
    }
    // TaskStore maps both spellings to the same directory. Authorization must not.
    const original = start({ sessionId: 'session!alias' });
    manager.completeTask('session!alias', original, { status: 'succeeded' });
    expect(await call({ taskIds: [original] }, { ...ctx, sessionId: 'session_alias' }))
      .toEqual({ error: `Unknown task: ${original}`, errorEffect: 'none' });
    expect(await call({ taskIds: [foreignSession], sessionId: 'session_other' })).toMatchObject({ error: /current Session/ });
    expect(await call({ taskIds: [foreignSession], sessionId: 'session_other' }, { taskManager: manager })).toMatchObject({ error: /current Session/ });
    expect(manager.waiters.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects ambiguous, invalid, or oversized inputs without registering any waiters', async () => {
    const id = start();
    for (const input of [
      { taskIds: [], taskId: id }, { taskId: id, mode: 'any_completed' }, { taskIds: [id], mode: 'all_completed' },
      { taskIds: [] }, { taskIds: [id, id] }, { taskIds: [, id] }, { taskIds: id },
      { taskIds: [1] }, { taskIds: [' '.repeat(3)] }, { taskIds: ['x'.repeat(129)] },
      { taskIds: Array.from({ length: MAX_TASK_WAIT_IDS + 1 }, (_, i) => `task_${i}`) },
    ]) expect(await call(input)).toMatchObject({ error: expect.any(String), errorEffect: 'none' });
    expect(manager.waiters.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('uses one capped timeout for the entire set and releases subscriptions without cancelling the tasks', async () => {
    const taskIds = [start(), start()];
    const signal = new AbortController().signal;
    const remove = vi.spyOn(signal, 'removeEventListener');
    const timeout = { mode: 'any_completed', timedOut: true, resultConsumed: false };
    expect(await call({ taskIds, timeout_ms: 0 }, { ...ctx, signal })).toEqual(timeout);
    expect(vi.getTimerCount()).toBe(0);

    const ready = vi.fn();
    // Exercise the manager ceiling directly; the tool also clamps its input.
    const waiting = manager.waitForTask(sessionId, taskIds, { mode: 'any_completed', timeoutMs: MAX_TASK_WAIT_MS * 2, signal }).then(ready);
    expect(manager.waiters.size).toBe(taskIds.length);
    await vi.advanceTimersByTimeAsync(MAX_TASK_WAIT_MS - 1);
    expect(ready).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await waiting;
    expect(ready).toHaveBeenCalledOnce();
    expect(ready).toHaveBeenCalledWith({ ok: true, timedOut: true });
    expect(remove).toHaveBeenCalledOnce();
    expect(manager.waiters.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(manager.listActiveTasks(sessionId).map(task => task.id)).toEqual(taskIds);
  });

  it('abort only releases its own registrations and does not stop other waiters or jobs', async () => {
    const [first, second, third] = [start(), start(), start()];
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const cancelled = call({ taskIds: [first, second] }, { ...ctx, signal: controller.signal });
    const rejection = expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
    const survivor = call({ taskIds: [second, third] });
    controller.abort();
    await rejection;
    expect(remove).toHaveBeenCalledOnce();
    expect([...manager.waiters.values()].map(set => set.size)).toEqual([1, 1]);
    expect(vi.getTimerCount()).toBe(1);
    expect(manager.listActiveTasks(sessionId)).toHaveLength(3);
    complete(second, { status: 'cancelled' });
    expect(await survivor).toMatchObject({ taskId: second, status: 'cancelled', timedOut: false });
    await expect(call({ taskIds: [second] }, { ...ctx, signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(manager.waiters.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ignores a completion observed after the deadline even when its timer has not run', async () => {
    const taskIds = [start(), start()];
    const now = vi.spyOn(performance, 'now');
    now.mockReturnValue(1);
    const waiting = call({ taskIds, timeout_ms: 30 });
    now.mockReturnValue(32);
    complete(taskIds[0]);
    expect(await waiting).toEqual({ mode: 'any_completed', timedOut: true, resultConsumed: false });
    expect(manager.waiters.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps the legacy single-task output and offset contract', async () => {
    const taskId = start();
    manager.store.appendLog(sessionId, taskId, 'abcdef');
    complete(taskId);
    expect(await call({ taskId, offset: 2, maxBytes: 2 })).toMatchObject({
      taskId, status: 'succeeded', terminal: true, timedOut: false, exitCode: 0,
      log: { text: 'cd', offset: 2, nextOffset: 4, endOffset: 6, truncated: true },
    });
    expect((await call({ taskId, include_log: false })).log).not.toHaveProperty('text');
    const running = start();
    const waiting = call({ taskId: running, timeout_ms: 1, include_log: false });
    await vi.advanceTimersByTimeAsync(1);
    expect(await waiting).toMatchObject({ taskId: running, status: 'running', terminal: false, timedOut: true });
  });
});
