/**
 * js-repl-worker.js — Isolated, zero-permission child process for JsRepl.
 *
 * Spawned by js-repl.js with Node's permission model enabled (`--permission` /
 * `--experimental-permission`, read access restricted solely to this script,
 * empty environment, no fs write, no child_process, no worker_threads).
 * Communicates with the host strictly via JSON IPC messages so no host-realm
 * functions or objects are ever exposed to evaluated code.
 */

import { createContext, Script } from 'node:vm';

const SYNC_EVAL_TIMEOUT_MS = 10_000;

// Remove network globals before any user code can execute.
for (const key of ['fetch', 'WebSocket', 'EventSource']) {
  try {
    delete globalThis[key];
  } catch {
    // ignore non-configurable
  }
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

function createSandboxContext() {
  const ctx = createContext({
    console: {
      log: (...args) => { ctx.__output.push(args.map(formatValue).join(' ')); },
      error: (...args) => { ctx.__output.push('[error] ' + args.map(formatValue).join(' ')); },
      warn: (...args) => { ctx.__output.push('[warn] ' + args.map(formatValue).join(' ')); },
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
    TypeError,
    RangeError,
    SyntaxError,
    Buffer,
    tools: Object.freeze({}),
    __output: [],
  });
  return ctx;
}

let vmCtx = createSandboxContext();
const pendingToolCalls = new Map();
let callSeq = 0;

function compileCode(code) {
  try {
    return new Script(code, { filename: 'js-repl-eval.js' });
  } catch (directErr) {
    if (directErr?.name === 'SyntaxError') {
      try {
        return new Script(`(async () => {\n${code}\n})()`, { filename: 'js-repl-eval.js' });
      } catch {
        throw directErr;
      }
    }
    throw directErr;
  }
}

function makeToolsProxy(evalId, allowedTools) {
  const bridge = {};
  for (const name of Array.isArray(allowedTools) ? allowedTools : []) {
    bridge[name] = (input = {}) => new Promise((resolve, reject) => {
      const callId = `c_${++callSeq}`;
      pendingToolCalls.set(callId, { evalId, resolve, reject });
      try {
        process.send({
          type: 'tool_call',
          evalId,
          callId,
          name,
          input: input && typeof input === 'object' && !Array.isArray(input) ? input : {},
        });
      } catch (err) {
        pendingToolCalls.delete(callId);
        reject(new Error(`IPC tool_call failed: ${err?.message || String(err)}`));
      }
    });
  }
  return Object.freeze(bridge);
}

function rejectPendingForEval(evalId, reason) {
  for (const [callId, entry] of pendingToolCalls.entries()) {
    if (entry.evalId === evalId) {
      pendingToolCalls.delete(callId);
      entry.reject(new Error(reason));
    }
  }
}

async function handleEval(msg) {
  const { id, code, allowedTools } = msg;
  vmCtx.__output = [];
  vmCtx.tools = makeToolsProxy(id, allowedTools);
  try {
    const script = compileCode(code);
    let result = script.runInContext(vmCtx, {
      timeout: SYNC_EVAL_TIMEOUT_MS,
      displayErrors: true,
    });
    if (result && typeof result.then === 'function') {
      result = await result;
    }
    const output = vmCtx.__output.slice();
    const resultStr = result === undefined ? '' : formatValue(result);
    process.send({
      type: 'eval_result',
      id,
      ok: true,
      output,
      result: resultStr,
    });
  } catch (err) {
    const output = vmCtx.__output.slice();
    process.send({
      type: 'eval_result',
      id,
      ok: false,
      output,
      error: err?.message || String(err),
    });
  } finally {
    rejectPendingForEval(id, 'JsRepl evaluation finished');
    vmCtx.tools = Object.freeze({});
  }
}

process.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'reset') {
    vmCtx = createSandboxContext();
    process.send({ type: 'reset_done', id: msg.id });
    return;
  }
  if (msg.type === 'tool_result') {
    const entry = pendingToolCalls.get(msg.callId);
    if (!entry) return;
    pendingToolCalls.delete(msg.callId);
    if (msg.ok) entry.resolve(msg.output);
    else entry.reject(new Error(msg.error || 'Tool call failed'));
    return;
  }
  if (msg.type === 'eval') {
    void handleEval(msg);
  }
});

process.on('disconnect', () => {
  process.exit(0);
});

process.send?.({ type: 'ready' });
