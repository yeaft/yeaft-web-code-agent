/**
 * js-repl.js — Isolated JavaScript REPL & read-only batch orchestrator.
 *
 * Evaluates JavaScript code inside a zero-permission child process
 * (`js-repl-worker.js`) scoped per execution principal (session, VP, thread,
 * workDir). Host and worker communicate strictly via JSON IPC — no host-realm
 * functions or objects are ever exposed to evaluated code.
 *
 * When invoked through Engine, exposes a data-only `tools` bridge for parallel
 * read-only workspace inspection (`FileRead`, `Grep`, `Glob`, `ListDir`,
 * `GitRead`), bounded by call count, wall-clock timeout (enforced via SIGKILL),
 * and an invocation-owned AbortController that cancels in-flight reads on exit.
 *
 * task-333b: merged the former `JsReplReset` tool into this one as a
 * `reset: true` parameter. The old JsReplReset name is kept below as a
 * deprecated alias for one release.
 */

import { defineTool } from './types.js';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/** Read-only workspace tools eligible for bounded batching inside JsRepl. */
export const JS_REPL_READ_ONLY_TOOLS = Object.freeze([
  'FileRead',
  'Grep',
  'Glob',
  'ListDir',
  'GitRead',
]);

function resolveWorkerPath() {
  return fileURLToPath(new URL('./js-repl-worker.js', import.meta.url));
}
const DEFAULT_EVAL_TIMEOUT_MS = 30_000;
const WORKER_STARTUP_TIMEOUT_MS = 10_000;
const WORKER_IDLE_TTL_MS = 5 * 60_000;
const IN_FLIGHT_DRAIN_MS = 2_000;
const MAX_NESTED_TOOL_CALLS = 20;
const MAX_WORKERS = 16;

function permissionFlag() {
  const major = Number.parseInt(String(process.versions.node || '').split('.')[0], 10);
  return Number.isFinite(major) && major >= 23 ? '--permission' : '--experimental-permission';
}

function principalKeyFor(ctx) {
  const sessionId = typeof ctx?.sessionId === 'string' ? ctx.sessionId.trim() : '';
  const vpId = typeof ctx?.currentVpId === 'string' ? ctx.currentVpId.trim() : '';
  const threadId = typeof ctx?.threadId === 'string'
    ? ctx.threadId.trim()
    : (typeof ctx?.currentToolCall?.()?.threadId === 'string' ? ctx.currentToolCall().threadId.trim() : '');
  const workDir = typeof ctx?.workDir === 'string'
    ? ctx.workDir.trim()
    : (typeof ctx?.cwd === 'string' ? ctx.cwd.trim() : '');
  return JSON.stringify([sessionId || '__default__', vpId, threadId || 'main', workDir]);
}

/** @type {Map<string, { child: import('node:child_process').ChildProcess, idleTimer: any, ready: Promise<void>, alive: boolean }>} */
const workerPool = new Map();
/** @type {Map<string, Promise<any>>} */
const principalLocks = new Map();
let evalSeq = 0;

function killWorkerEntry(key, entry) {
  if (!entry) return;
  entry.alive = false;
  if (entry.idleTimer) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  }
  if (workerPool.get(key) === entry) {
    workerPool.delete(key);
  }
  try {
    if (entry.child && entry.child.exitCode === null && entry.child.signalCode === null) {
      entry.child.kill('SIGKILL');
    }
  } catch {
    // ignore already-exited
  }
}

export function disposeJsReplWorkers() {
  for (const [key, entry] of [...workerPool.entries()]) {
    killWorkerEntry(key, entry);
  }
}

function scheduleIdleCleanup(key, entry) {
  if (entry.idleTimer) clearTimeout(entry.idleTimer);
  entry.idleTimer = setTimeout(() => {
    killWorkerEntry(key, entry);
  }, WORKER_IDLE_TTL_MS);
  entry.idleTimer.unref?.();
  entry.child.unref?.();
}

function spawnWorker(key) {
  if (workerPool.size >= MAX_WORKERS) {
    const oldestKey = workerPool.keys().next().value;
    if (oldestKey !== undefined) {
      killWorkerEntry(oldestKey, workerPool.get(oldestKey));
    }
  }

  const workerPath = resolveWorkerPath();
  const child = spawn(
    process.execPath,
    [permissionFlag(), `--allow-fs-read=${workerPath}`, workerPath],
    {
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      env: { PATH: '' },
    },
  );

  let stderrTail = '';
  child.stderr?.on('data', (chunk) => {
    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2048);
  });

  const entry = {
    child,
    idleTimer: null,
    alive: true,
    ready: null,
  };

  entry.ready = new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off('message', onMsg);
      child.off('error', onErr);
      child.off('exit', onExit);
      fn(val);
    };
    const onMsg = (msg) => {
      if (msg && msg.type === 'ready') finish(resolve);
    };
    const onErr = (err) => finish(reject, err);
    const onExit = (code, sig) => finish(
      reject,
      new Error(`JsRepl worker exited during startup (code=${code}, signal=${sig})${stderrTail ? `: ${stderrTail.trim()}` : ''}`),
    );
    const timer = setTimeout(() => {
      killWorkerEntry(key, entry);
      finish(reject, new Error('JsRepl worker startup timed out'));
    }, WORKER_STARTUP_TIMEOUT_MS);
    timer.unref?.();
    child.on('message', onMsg);
    child.on('error', onErr);
    child.on('exit', onExit);
  });

  child.on('exit', () => {
    entry.alive = false;
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    if (workerPool.get(key) === entry) {
      workerPool.delete(key);
    }
  });

  workerPool.set(key, entry);
  return entry;
}

async function acquireWorker(key) {
  let entry = workerPool.get(key);
  if (entry && entry.alive && entry.child.connected && entry.child.exitCode === null) {
    // Refresh LRU order and pause idle timer while active.
    workerPool.delete(key);
    workerPool.set(key, entry);
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    entry.child.ref?.();
    await entry.ready;
    return entry;
  }
  if (entry) killWorkerEntry(key, entry);
  entry = spawnWorker(key);
  await entry.ready;
  return entry;
}

async function runSerialized(key, fn) {
  const prev = principalLocks.get(key) || Promise.resolve();
  let release;
  const next = new Promise((resolve) => { release = resolve; });
  const tail = prev.catch(() => {}).then(() => next);
  principalLocks.set(key, tail);
  try {
    await prev.catch(() => {});
    return await fn();
  } finally {
    release();
    if (principalLocks.get(key) === tail) {
      principalLocks.delete(key);
    }
  }
}

function errorEnvelope(message, outputLines = []) {
  const payload = { error: message };
  if (Array.isArray(outputLines) && outputLines.length > 0) {
    payload.output = outputLines.join('\n');
  }
  return JSON.stringify(payload);
}

export const jsRepl = defineTool({
  name: 'JsRepl',
  description: {
    en: `Evaluate JavaScript code in an isolated, zero-permission REPL environment, with optional async batching over read-only workspace tools.

The REPL state persists across calls within the same execution scope (Session/VP/thread/workspace).

Guidelines:
- Use for calculations, data transformations, quick experiments, and batching/filtering multiple read-only inspections in one step
- Supports \`await\`, \`return\`, and \`Promise.all\` via a read-only \`tools\` object when available (\`tools.FileRead\`, \`tools.Grep\`, \`tools.Glob\`, \`tools.ListDir\`, \`tools.GitRead\`, up to ${MAX_NESTED_TOOL_CALLS} calls per invocation), e.g.:
  \`const [a, b] = await Promise.all([tools.FileRead({ file_path: 'a.js' }), tools.Grep({ pattern: 'foo' })]); console.log(a.slice(0, 200), b);\`
- When using \`await\`, use \`console.log(...)\` or \`return ...\` to output results; assign to \`globalThis.x = ...\` if you want to persist state across async calls
- Pass \`reset: true\` to wipe the scoped REPL state before evaluating (clean slate); \`code\` is optional when resetting
- Strictly read-only & sandboxed: no direct filesystem writes, shell execution, or network access from within the REPL`,
    zh: `在零权限隔离的 REPL 环境中执行 JavaScript 代码，并支持通过只读 \`tools\` 代理进行异步批量代码侦察与本地过滤。

REPL 状态在同一执行主体（Session/VP/线程/工作目录）的多次调用间保持。

使用指南：
- 用于计算、数据转换、快速实验，以及在单次调用中并发聚合/过滤多个只读代码检查
- 支持 \`await\`、\`return\` 与 \`Promise.all\`，可通过只读 \`tools\` 对象调用当前允许的只读工具（\`tools.FileRead\`、\`tools.Grep\`、\`tools.Glob\`、\`tools.ListDir\`、\`tools.GitRead\`，单次最多 ${MAX_NESTED_TOOL_CALLS} 次调用），例如：
  \`const [a, b] = await Promise.all([tools.FileRead({ file_path: 'a.js' }), tools.Grep({ pattern: 'foo' })]); console.log(a.slice(0, 200), b);\`
- 使用 \`await\` 时，通过 \`console.log(...)\` 或 \`return ...\` 输出结果；如需跨异步调用保留变量请挂载到 \`globalThis\`
- 传入 \`reset: true\` 可在执行前清除当前作用域的 REPL 状态；仅清空时 \`code\` 可省略
- 严格只读且进程级隔离：不能在 REPL 内直接写文件、执行 Shell 或访问网络`
  },
  parameters: {
    type: 'object',
    properties: {
      code: {
        type: 'string',
        description: {
          en: 'JavaScript code to evaluate (supports top-level `await` and `return`). Optional when reset=true and you only want to clear state.',
          zh: '要执行的 JavaScript 代码（支持顶层 `await` 与 `return`）。当 reset=true 且只想清空状态时可省略。',
        },
      },
      reset: {
        type: 'boolean',
        description: {
          en: 'When true, reset the scoped REPL process BEFORE evaluating `code`. If `code` is omitted, just resets.',
          zh: '为 true 时，在求值前先重置当前作用域的 REPL 进程。若省略 code，则仅重置。',
        },
      },
    },
  },
  isConcurrencySafe: () => false,
  isReadOnly: () => true,
  cacheWithinQuery: false,
  async execute(input, ctx) {
    const { code, reset } = input || {};
    const key = principalKeyFor(ctx);

    return runSerialized(key, async () => {
      if (reset) {
        killWorkerEntry(key, workerPool.get(key));
        if (!code) {
          return JSON.stringify({ success: true, message: 'REPL context reset' });
        }
      }

      if (!code) return errorEnvelope('code is required (or pass reset=true to clear state)');
      if (ctx?.signal?.aborted) return errorEnvelope('JsRepl execution aborted');

      const timeoutMs = Number.isFinite(ctx?.jsReplTimeoutMs) && ctx.jsReplTimeoutMs > 0
        ? ctx.jsReplTimeoutMs
        : DEFAULT_EVAL_TIMEOUT_MS;

      const allowedTools = typeof ctx?.invokeReadOnlyTool === 'function' && Array.isArray(ctx?.availableReadOnlyTools)
        ? ctx.availableReadOnlyTools.filter(name => JS_REPL_READ_ONLY_TOOLS.includes(name))
        : [];
      const allowedSet = new Set(allowedTools);

      let entry;
      try {
        entry = await acquireWorker(key);
      } catch (err) {
        return errorEnvelope(err?.message || 'Failed to start JsRepl sandbox');
      }

      const evalId = `e_${++evalSeq}`;
      const invocationAbort = new AbortController();
      const inFlightTools = new Set();
      let nestedCallCount = 0;
      let closed = false;
      let timedOutOrAborted = false;

      const onParentAbort = () => {
        timedOutOrAborted = true;
        invocationAbort.abort(new Error('JsRepl execution aborted'));
        killWorkerEntry(key, entry);
      };
      if (ctx?.signal) {
        if (ctx.signal.aborted) {
          onParentAbort();
          return errorEnvelope('JsRepl execution aborted');
        }
        ctx.signal.addEventListener('abort', onParentAbort, { once: true });
      }

      try {
        const evalOutcome = await new Promise((resolve) => {
          let settled = false;
          const finish = (outcome) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            entry.child.off('message', onMessage);
            entry.child.off('exit', onExit);
            entry.child.off('error', onError);
            resolve(outcome);
          };

          const sendToolReply = (reply) => {
            if (closed || !entry.alive || !entry.child.connected) return;
            try {
              entry.child.send(reply);
            } catch {
              // worker already gone
            }
          };

          const onMessage = (msg) => {
            if (!msg || typeof msg !== 'object') return;
            if (msg.type === 'eval_result' && msg.id === evalId) {
              finish(msg);
              return;
            }
            if (msg.type === 'tool_call' && msg.evalId === evalId) {
              const { callId, name, input: toolInput } = msg;
              if (closed || invocationAbort.signal.aborted) {
                sendToolReply({ type: 'tool_result', evalId, callId, ok: false, error: 'JsRepl execution aborted' });
                return;
              }
              if (!allowedSet.has(name) || typeof ctx?.invokeReadOnlyTool !== 'function') {
                sendToolReply({ type: 'tool_result', evalId, callId, ok: false, error: `Tool "${name}" is not allowed inside JsRepl` });
                return;
              }
              nestedCallCount += 1;
              if (nestedCallCount > MAX_NESTED_TOOL_CALLS) {
                sendToolReply({
                  type: 'tool_result',
                  evalId,
                  callId,
                  ok: false,
                  error: `JsRepl exceeded the maximum of ${MAX_NESTED_TOOL_CALLS} nested read-only tool calls per invocation`,
                });
                return;
              }
              const p = Promise.resolve()
                .then(() => ctx.invokeReadOnlyTool(name, toolInput, { signal: invocationAbort.signal }))
                .then(
                  (output) => {
                    sendToolReply({ type: 'tool_result', evalId, callId, ok: true, output });
                  },
                  (err) => {
                    sendToolReply({ type: 'tool_result', evalId, callId, ok: false, error: err?.message || String(err) });
                  },
                )
                .finally(() => {
                  inFlightTools.delete(p);
                });
              inFlightTools.add(p);
            }
          };

          const onExit = (code, sig) => {
            finish({
              ok: false,
              output: [],
              error: timedOutOrAborted
                ? (ctx?.signal?.aborted ? 'JsRepl execution aborted' : `JsRepl execution timed out after ${timeoutMs}ms`)
                : `JsRepl worker terminated unexpectedly (code=${code}, signal=${sig})`,
            });
          };

          const onError = (err) => {
            finish({ ok: false, output: [], error: err?.message || String(err) });
          };

          const timer = setTimeout(() => {
            timedOutOrAborted = true;
            invocationAbort.abort(new Error(`JsRepl execution timed out after ${timeoutMs}ms`));
            killWorkerEntry(key, entry);
            finish({ ok: false, output: [], error: `JsRepl execution timed out after ${timeoutMs}ms` });
          }, timeoutMs);
          timer.unref?.();

          entry.child.on('message', onMessage);
          entry.child.on('exit', onExit);
          entry.child.on('error', onError);

          try {
            entry.child.send({ type: 'eval', id: evalId, code, allowedTools });
          } catch (err) {
            killWorkerEntry(key, entry);
            finish({ ok: false, output: [], error: err?.message || String(err) });
          }
        });

        if (!evalOutcome.ok) {
          return errorEnvelope(evalOutcome.error || 'JsRepl evaluation failed', evalOutcome.output);
        }

        const parts = [];
        if (reset) parts.push('(REPL context reset)');
        if (Array.isArray(evalOutcome.output) && evalOutcome.output.length > 0) {
          parts.push(evalOutcome.output.join('\n'));
        }
        if (evalOutcome.result) {
          parts.push(`→ ${evalOutcome.result}`);
        }
        return parts.join('\n') || '(no output)';
      } finally {
        closed = true;
        if (ctx?.signal) {
          ctx.signal.removeEventListener('abort', onParentAbort);
        }
        if (!invocationAbort.signal.aborted) {
          invocationAbort.abort(new Error('JsRepl invocation completed'));
        }
        if (inFlightTools.size > 0) {
          await Promise.race([
            Promise.allSettled([...inFlightTools]),
            new Promise((resolve) => {
              const t = setTimeout(resolve, IN_FLIGHT_DRAIN_MS);
              t.unref?.();
            }),
          ]);
        }
        if (entry.alive && entry.child.connected && entry.child.exitCode === null) {
          scheduleIdleCleanup(key, entry);
        }
      }
    });
  },
});

/**
 * Deprecated alias — `JsReplReset`. task-333b merged reset behaviour into
 * `JsRepl` via `reset: true`. Kept registered for one release so older
 * prompts / saved tool calls still resolve. Emits a one-time deprecation
 * warning on first invocation, then delegates to jsRepl.execute with reset.
 */
const _jsReplResetWarned = { v: false };
function warnJsReplResetDeprecated() {
  if (_jsReplResetWarned.v) return;
  _jsReplResetWarned.v = true;
  // eslint-disable-next-line no-console
  console.warn('[deprecated] JsReplReset → JsRepl. Call JsRepl with { reset: true } to clear REPL state.');
}

export const jsReplReset = defineTool({
  name: 'JsReplReset',
  description: {
    en: 'DEPRECATED — use JsRepl with `reset: true` instead. Resets the persistent REPL context. Removal target: v0.2.0.',
    zh: '已废弃——请改用带有 `reset: true` 参数的 JsRepl。它会清空持久 REPL 上下文。计划在 v0.2.0 移除。',
  },
  parameters: { type: 'object', properties: {} },
  isConcurrencySafe: () => false,
  isReadOnly: () => false,
  async execute(input, ctx) {
    warnJsReplResetDeprecated();
    return jsRepl.execute({ reset: true }, ctx);
  },
});
