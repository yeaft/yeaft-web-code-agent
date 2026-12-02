/**
 * js-repl.js — JavaScript REPL & read-only batch orchestrator.
 *
 * Runs JavaScript code in a session-isolated persistent VM context, allowing
 * state to be maintained across calls. When invoked through Engine, also
 * exposes a bounded `tools` bridge for parallel read-only workspace inspection
 * (e.g. `await Promise.all([tools.FileRead(...), tools.Grep(...)])`) so
 * multi-file reconnaissance can be filtered/summarized locally in one turn.
 *
 * task-333b: merged the former `JsReplReset` tool into this one as a
 * `reset: true` parameter. A single tool with a reset flag eliminates a
 * duplicate schema entry in the function-call catalogue. The old
 * JsReplReset name is kept below as a deprecated alias for one release.
 */

import { defineTool } from './types.js';
import { createContext, runInContext } from 'vm';

/** Read-only workspace tools eligible for bounded batching inside JsRepl. */
export const JS_REPL_READ_ONLY_TOOLS = Object.freeze([
  'FileRead',
  'Grep',
  'Glob',
  'ListDir',
  'GitRead',
]);

const SYNC_TIMEOUT_MS = 10_000;
const ASYNC_TIMEOUT_MS = 30_000;
const MAX_NESTED_TOOL_CALLS = 20;
const MAX_VM_CONTEXTS = 32;
const TOP_LEVEL_AWAIT_RE = /(?:^|[^.\w$])await\b/;

/** Session-scoped persistent VM contexts (bounded LRU). */
const vmContexts = new Map();

function sessionKeyFor(ctx) {
  const raw = typeof ctx?.sessionId === 'string' ? ctx.sessionId.trim() : '';
  return raw || '__default__';
}

function formatValue(val) {
  if (typeof val === 'string') return val;
  if (val === undefined) return 'undefined';
  if (val === null || typeof val !== 'object') return String(val);
  try {
    return JSON.stringify(val, null, 2);
  } catch {
    return String(val);
  }
}

function getContext(sessionKey) {
  let vmContext = vmContexts.get(sessionKey);
  if (vmContext) {
    // Refresh LRU order
    vmContexts.delete(sessionKey);
    vmContexts.set(sessionKey, vmContext);
  } else {
    if (vmContexts.size >= MAX_VM_CONTEXTS) {
      const oldestKey = vmContexts.keys().next().value;
      if (oldestKey !== undefined) vmContexts.delete(oldestKey);
    }
    vmContext = createContext({
      console: {
        log: (...args) => { vmContext.__output.push(args.map(formatValue).join(' ')); },
        error: (...args) => { vmContext.__output.push('[error] ' + args.map(formatValue).join(' ')); },
        warn: (...args) => { vmContext.__output.push('[warn] ' + args.map(formatValue).join(' ')); },
      },
      setTimeout,
      setInterval,
      clearTimeout,
      clearInterval,
      JSON,
      Math,
      Date,
      RegExp,
      Array,
      Object,
      String,
      Number,
      Boolean,
      Map,
      Set,
      WeakMap,
      WeakSet,
      Promise,
      Error,
      Buffer,
      tools: Object.freeze({}),
      __output: [],
    });
    vmContexts.set(sessionKey, vmContext);
  }
  vmContext.__output = [];
  return vmContext;
}

function buildReadOnlyToolsBridge(ctx) {
  if (typeof ctx?.invokeReadOnlyTool !== 'function') {
    return { tools: Object.freeze({}), close: () => {} };
  }
  const allowedSet = new Set(
    (Array.isArray(ctx.availableReadOnlyTools) ? ctx.availableReadOnlyTools : [])
      .filter(name => JS_REPL_READ_ONLY_TOOLS.includes(name)),
  );
  if (allowedSet.size === 0) {
    return { tools: Object.freeze({}), close: () => {} };
  }

  let callCount = 0;
  let closed = false;
  const bridge = {};
  for (const name of JS_REPL_READ_ONLY_TOOLS) {
    if (!allowedSet.has(name)) continue;
    bridge[name] = async (input = {}) => {
      if (closed) throw new Error('JsRepl execution has already finished');
      if (ctx.signal?.aborted) throw new Error('JsRepl execution aborted');
      callCount += 1;
      if (callCount > MAX_NESTED_TOOL_CALLS) {
        throw new Error(`JsRepl exceeded the maximum of ${MAX_NESTED_TOOL_CALLS} nested read-only tool calls per invocation`);
      }
      return ctx.invokeReadOnlyTool(name, input);
    };
  }
  return {
    tools: Object.freeze(bridge),
    close: () => { closed = true; },
  };
}

function awaitWithTimeoutAndSignal(promise, timeoutMs, signal) {
  if (signal?.aborted) {
    return Promise.reject(new Error('JsRepl execution aborted'));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      fn(val);
    };
    const onAbort = () => finish(reject, new Error('JsRepl execution aborted'));
    const timer = setTimeout(() => {
      finish(reject, new Error(`JsRepl async execution timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(promise).then(
      val => finish(resolve, val),
      err => finish(reject, err),
    );
  });
}

export const jsRepl = defineTool({
  name: 'JsRepl',
  description: {
    en: `Evaluate JavaScript code in a persistent REPL environment, with optional async batching over read-only workspace tools.

The REPL context persists across calls within the Session — variables and functions defined in one call remain available in subsequent calls.

Guidelines:
- Use for calculations, data transformations, quick experiments, and batching/filtering multiple read-only inspections in one step
- Supports \`await\` and \`Promise.all\` via a read-only \`tools\` object when available (\`tools.FileRead\`, \`tools.Grep\`, \`tools.Glob\`, \`tools.ListDir\`, \`tools.GitRead\`, up to ${MAX_NESTED_TOOL_CALLS} calls per invocation), e.g.:
  \`const [a, b] = await Promise.all([tools.FileRead({ file_path: 'a.js' }), tools.Grep({ pattern: 'foo' })]); console.log(a.slice(0, 200), b);\`
- When using \`await\`, use \`console.log(...)\` or \`return ...\` to output results; assign to \`globalThis.x = ...\` if you want to persist state across async calls
- Pass \`reset: true\` to wipe Session REPL state before evaluating (clean slate); \`code\` is optional when resetting
- Read-only only: no direct filesystem writes, shell execution, or network access from within the REPL`,
    zh: `在持久 REPL 环境中执行 JavaScript 代码，并支持通过只读 \`tools\` 代理进行异步批量代码侦察与本地过滤。

REPL 上下文在当前 Session 的多次调用间保持——一次调用中定义的变量和函数可在后续调用中使用。

使用指南：
- 用于计算、数据转换、快速实验，以及在单次调用中并发聚合/过滤多个只读代码检查
- 支持 \`await\` 与 \`Promise.all\`，可通过只读 \`tools\` 对象调用当前允许的只读工具（\`tools.FileRead\`、\`tools.Grep\`、\`tools.Glob\`、\`tools.ListDir\`、\`tools.GitRead\`，单次最多 ${MAX_NESTED_TOOL_CALLS} 次调用），例如：
  \`const [a, b] = await Promise.all([tools.FileRead({ file_path: 'a.js' }), tools.Grep({ pattern: 'foo' })]); console.log(a.slice(0, 200), b);\`
- 使用 \`await\` 时，通过 \`console.log(...)\` 或 \`return ...\` 输出结果；如需跨异步调用保留变量请挂载到 \`globalThis\`
- 传入 \`reset: true\` 可在执行前清除当前 Session 的 REPL 状态；仅清空时 \`code\` 可省略
- 严格只读：不能在 REPL 内直接写文件、执行 Shell 或访问网络`
  },
  parameters: {
    type: 'object',
    properties: {
      code: {
        type: 'string',
        description: {
          en: 'JavaScript code to evaluate (supports top-level `await`). Optional when reset=true and you only want to clear state.',
          zh: '要执行的 JavaScript 代码（支持顶层 `await`）。当 reset=true 且只想清空状态时可省略。',
        },
      },
      reset: {
        type: 'boolean',
        description: {
          en: 'When true, reset the Session REPL context BEFORE evaluating `code`. If `code` is omitted, just resets.',
          zh: '为 true 时，在求值前先重置当前 Session 的 REPL 上下文。若省略 code，则仅重置。',
        },
      },
    },
  },
  isConcurrencySafe: () => false,
  isReadOnly: () => true,
  cacheWithinQuery: false,
  async execute(input, ctx) {
    const { code, reset } = input || {};
    const sessionKey = sessionKeyFor(ctx);

    if (reset) {
      vmContexts.delete(sessionKey);
      if (!code) {
        return JSON.stringify({ success: true, message: 'REPL context reset' });
      }
    }

    if (!code) return JSON.stringify({ error: 'code is required (or pass reset=true to clear state)' });
    if (ctx?.signal?.aborted) return 'Error: JsRepl execution aborted';

    const vmCtx = getContext(sessionKey);
    const bridgeHandle = buildReadOnlyToolsBridge(ctx);
    vmCtx.tools = bridgeHandle.tools || Object.freeze({});

    try {
      const usesTopLevelAwait = TOP_LEVEL_AWAIT_RE.test(code);
      let result;
      if (usesTopLevelAwait) {
        result = runInContext(`(async () => {\n${code}\n})()`, vmCtx, {
          timeout: SYNC_TIMEOUT_MS,
          displayErrors: true,
        });
      } else {
        try {
          result = runInContext(code, vmCtx, {
            timeout: SYNC_TIMEOUT_MS,
            displayErrors: true,
          });
        } catch (syntaxErr) {
          if (syntaxErr?.name === 'SyntaxError' && /Illegal return statement/i.test(syntaxErr.message)) {
            result = runInContext(`(() => {\n${code}\n})()`, vmCtx, {
              timeout: SYNC_TIMEOUT_MS,
              displayErrors: true,
            });
          } else {
            throw syntaxErr;
          }
        }
      }

      if (result && typeof result.then === 'function') {
        result = await awaitWithTimeoutAndSignal(result, ASYNC_TIMEOUT_MS, ctx?.signal);
      }

      const output = vmCtx.__output.slice();
      const resultStr = result === undefined ? '' : formatValue(result);

      const parts = [];
      if (reset) parts.push('(REPL context reset)');
      if (output.length > 0) parts.push(output.join('\n'));
      if (resultStr) parts.push(`→ ${resultStr}`);

      return parts.join('\n') || '(no output)';
    } catch (err) {
      const output = vmCtx.__output.slice();
      const parts = [];
      if (output.length > 0) parts.push(output.join('\n'));
      parts.push(`Error: ${err?.message || String(err)}`);
      return parts.join('\n');
    } finally {
      bridgeHandle.close?.();
      vmCtx.tools = Object.freeze({});
    }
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
