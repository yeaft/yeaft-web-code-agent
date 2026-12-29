/**
 * wait-task.js — Bounded wait for Session background tasks.
 */

import { defineTool } from './types.js';
import { isTerminalTaskStatus } from '../tasks/store.js';
import { DEFAULT_TASK_WAIT_MS, MAX_TASK_WAIT_IDS, MAX_TASK_WAIT_MS } from '../tasks/manager.js';

// Leave room for JSON escaping and status metadata inside the 32 KiB tool
// projection. Larger logs remain available through ReadTaskLog.
const MAX_LOG_BYTES = 4096;

export function taskWaitResult(result) {
  if (!result?.ok) return { error: result?.error || 'Unable to wait for task' };
  const task = result.task;
  if (!task) return { error: 'Task state unavailable' };
  const log = task.log && typeof task.log === 'object' ? task.log : {};
  const taskResult = task.result && typeof task.result === 'object' ? task.result : {};
  return {
    taskId: task.id,
    status: task.status,
    terminal: isTerminalTaskStatus(task.status),
    timedOut: result.timedOut === true,
    exitCode: Number.isInteger(taskResult.exitCode) ? taskResult.exitCode : null,
    signal: taskResult.signal || null,
    resultDelivery: task.resultDelivery,
    resultConsumed: false,
    ...(task.runtime?.subAgentId ? { agentId: task.runtime.subAgentId } : {}),
    ...(task.runtime?.cancelRequestedAt ? { cancelPending: !isTerminalTaskStatus(task.status) } : {}),
    next_steps: 'Status only; no output was consumed. ReadTaskLog with your last read offset (or tail) for evidence; use WaitAgent for a child result. Do not use log.endOffset as an already-read cursor.',
    error: taskResult.error || null,
    log: {
      ...(log.path ? { path: log.path } : {}),
      bytes: Number.isFinite(log.bytes) ? log.bytes : 0,
      endOffset: Number.isFinite(log.bytes) ? log.bytes : 0,
    },
  };
}

export default defineTool({
  name: 'WaitTask',
  description: {
    en: 'Wait for one background task by taskId (status and a bounded log excerpt by default), or pass taskIds to wait for any one to complete (mode=any_completed). The latter returns only a completion signal (taskId and status) or a timeout, never logs or task results; automatic model delivery is unchanged. For a single task, set include_log=false for status and log metadata only and use offset for unread output. Prefer a generous bounded timeout (e.g. 15000–60000 ms or the 120000 ms default) over rapid polling. Waiting does not stop or retry tasks; child outcomes still require WaitAgent.',
    zh: '按 taskId 有界等待单个后台任务（默认返回状态和有界日志片段），或传 taskIds 等待任一任务结束（mode=any_completed）。后者仅返回完成信号（taskId 和状态）或超时，不返回日志或任务结果，不改变自动模型投递。单任务模式下，可设 include_log=false 只取状态和日志引用，用 offset 读取未读输出。请使用较长有界超时（如 15000–60000 ms 或默认 120000 ms），避免高频轮询。等待不会取消或重试任务，子 Agent 结果仍须用 WaitAgent 收集。',
  },
  parameters: {
    type: 'object',
    properties: {
      taskId: { type: 'string', description: { en: 'Single task ID (mutually exclusive with taskIds)', zh: '单个任务 ID（与 taskIds 互斥）' } },
      taskIds: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: MAX_TASK_WAIT_IDS,
        description: { en: 'Distinct IDs in the current Session, for any_completed mode', zh: '当前 Session 内互不相同的任务 ID，用于 any_completed 模式' } },
      mode: { type: 'string', enum: ['any_completed'], description: { en: 'Optional with taskIds; do not set for a single taskId', zh: '可随 taskIds 提供；使用单个 taskId 时不传' } },
      sessionId: { type: 'string', description: { en: 'Session id (defaults to current Session)', zh: 'Session ID（默认当前 Session）' } },
      timeout_ms: { type: 'number', description: { en: `Wait timeout in milliseconds (default ${DEFAULT_TASK_WAIT_MS}, max ${MAX_TASK_WAIT_MS}). Prefer 15000-60000 ms or the default for long-running commands rather than short 1000 ms polling loops.`, zh: `等待超时毫秒数（默认 ${DEFAULT_TASK_WAIT_MS}，最大 ${MAX_TASK_WAIT_MS}）。长耗时命令优先使用 15000–60000 ms 或默认值，避免 1000 ms 短轮询。` } },
      include_log: { type: 'boolean', description: { en: 'Single task only: return a bounded log excerpt (default true)', zh: '仅单任务：附带有界日志片段（默认 true）' } },
      offset: { type: 'integer', minimum: 0, description: { en: 'Single task only: last read nextOffset; omit for the tail', zh: '仅单任务：上次已读的 nextOffset；省略则取末尾' } },
      maxBytes: { type: 'integer', minimum: 1, maximum: MAX_LOG_BYTES, description: { en: `Single task only: maximum excerpt bytes (default and max ${MAX_LOG_BYTES})`, zh: `仅单任务：日志片段字节上限（默认及最大 ${MAX_LOG_BYTES}）` } },
    },
  },
  timeoutMs: 0,
  isConcurrencySafe: () => true,
  isReadOnly: () => true,
  cacheWithinQuery: false,
  duplicateCallPolicy: () => 'allow',
  async execute(input = {}, ctx = {}) {
    if (!ctx.taskManager) return JSON.stringify({ error: 'task manager unavailable' });
    const any = input.taskIds !== undefined || input.mode !== undefined;
    const currentSession = ctx.sessionId || (any ? 'default' : null);
    if (currentSession && input.sessionId && input.sessionId !== currentSession) {
      return JSON.stringify({ error: 'Task access is limited to the current Session', errorEffect: 'none' });
    }
    const sessionId = input.sessionId || ctx.sessionId || 'default';
    const options = {
      timeoutMs: Math.min(Math.max(Number.isFinite(input.timeout_ms) ? input.timeout_ms : DEFAULT_TASK_WAIT_MS, 0), MAX_TASK_WAIT_MS),
      signal: ctx.signal || null,
      ownerVpId: ctx.currentVpId || null,
    };
    if (any) {
      if (input.taskId !== undefined || (input.mode !== undefined && input.mode !== 'any_completed')) {
        return JSON.stringify({ error: 'Use taskIds with any_completed mode, or taskId by itself', errorEffect: 'none' });
      }
      const result = await ctx.taskManager.waitForTask(sessionId, input.taskIds, { ...options, mode: 'any_completed' });
      if (!result.ok) return JSON.stringify({ error: result.error, errorEffect: 'none' });
      return JSON.stringify({
        mode: 'any_completed',
        timedOut: result.timedOut,
        ...(result.timedOut ? {} : { taskId: result.taskId, status: result.status }),
        resultConsumed: false,
      });
    }
    if (!input.taskId) return JSON.stringify({ error: 'taskId is required' });
    const result = await ctx.taskManager.waitForTask(sessionId, input.taskId, options);
    const response = taskWaitResult(result);
    const includeLog = input.include_log !== false;
    if (includeLog && result?.ok && result.task && !ctx.signal?.aborted) {
      try {
        const hasOffset = Number.isFinite(input.offset);
        const excerpt = ctx.taskManager.readTaskLog(sessionId, input.taskId, {
          offset: input.offset,
          maxBytes: Math.min(MAX_LOG_BYTES, Math.max(1, Number.isFinite(input.maxBytes) ? input.maxBytes : MAX_LOG_BYTES)),
          tail: !hasOffset,
        }, ctx.currentVpId || null);
        if (excerpt) {
          response.log = {
            ...excerpt,
            endOffset: excerpt.bytes,
            // Store.truncated describes an unread suffix, not an omitted head.
            omittedBefore: excerpt.offset > (hasOffset ? input.offset : 0),
          };
          response.next_steps = 'Only log.offset..log.nextOffset was read; log.endOffset is NOT an already-read cursor. Inspect this evidence and status; use ReadTaskLog for omitted or remaining output, or WaitTask with offset=log.nextOffset for new output. A timeout does not stop the task; child outcomes still require WaitAgent.';
        } else {
          response.logReadError = 'Task log unavailable';
        }
      } catch (error) {
        // A log read failure must not discard the known execution outcome.
        response.logReadError = error.message || 'Unable to read task log';
      }
    }
    return JSON.stringify(response, null, 2);
  },
});
