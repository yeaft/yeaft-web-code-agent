import { spawn } from 'child_process';
import { randomUUID } from 'crypto';
import { existsSync } from 'fs';
import { homedir, platform as osPlatform } from 'os';
import { join } from 'path';
import { DatabaseSync } from 'node:sqlite';
import ctx from '../context.js';
import { AcpClient } from './acp-client.js';
import { cacheCopilotModelsFromAcp } from './copilot-models.js';

export const name = 'copilot';

export const capabilities = Object.freeze({
  compact: false,         // TODO: probe ACP for /compact equivalent
  clear: true,            // session/new gives us a fresh transcript
  expert: false,          // Copilot has /fleet, different model
  mcp: true,              // ACP advertises mcpCapabilities at init
  subagents: false,
  attachments: true,      // ACP promptCapabilities.image + embeddedContext
  askUser: true,          // session/request_permission round-trip
  modelPicker: false,
});

const COPILOT_BIN = process.env.COPILOT_BIN || 'copilot';
// YOLO is now opt-in only; per-conv allowAllTools is the normal channel.
const YOLO = process.env.COPILOT_YOLO === '1';
const ACP_PROTOCOL_VERSION = 1;
// Boot handshake (initialize / session/new / session/load) timeout. A wedged or
// mis-installed CLI would otherwise leave the request pending forever — and with
// deferred boot that means a session that never finishes connecting. session/prompt
// is deliberately NOT bounded: a turn can legitimately run for minutes.
const BOOT_REQUEST_TIMEOUT_MS = 120_000;

export function resolveCopilotLaunchOptions({ cwd, env = process.env, platform = osPlatform(), bin = COPILOT_BIN } = {}) {
  const isWindows = platform === 'win32';
  return {
    command: bin || 'copilot',
    options: {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      ...(isWindows ? { shell: true, windowsHide: true } : {}),
    },
  };
}

/**
 * Start (or resume) a Copilot ACP session.
 *
 * Spawns one persistent `copilot --acp` child per conversation and runs the
 * ACP handshake: initialize → session/new (or session/load). The child stays
 * alive for the conversation's lifetime; each turn is a `session/prompt`
 * JSONRPC request, not a fresh process.
 */
export async function start(opts) {
  const conversationId = opts.conversationId;
  // Tear down any prior entry so we don't leak children.
  const prior = ctx.conversations.get(conversationId);
  dispose(prior, 'replaced');

  const providerOptions = opts.providerOptions || prior?.providerOptions || {};
  const allowAllTools = YOLO || !!providerOptions.allowAllTools;

  const state = {
    providerName: name,
    conversationId,
    query: null,
    inputStream: null,
    workDir: opts.workDir,
    claudeSessionId: opts.resumeSessionId || null,  // set after session/new or session/load
    sessionId: opts.resumeSessionId || null,
    createdAt: prior?.createdAt || Date.now(),
    abortController: null,
    tools: [],
    slashCommands: [],
    model: null,
    userId: opts.userId,
    username: opts.username,
    disallowedTools: prior?.disallowedTools || null,
    copilotChild: null,
    acpClient: null,
    providerOptions,
    allowAllTools,
    capabilities,
    initialized: false,
    _bootPromise: null,  // in-flight _bootAcp() promise; coalesces concurrent boots
    pendingPermissions: new Map(),  // requestId → { resolve, reject } for ask-user round-trip
    usage: { inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheCreation: 0, totalCostUsd: 0 },
  };
  ctx.conversations.set(conversationId, state);

  const resumeSessionId = opts.resumeSessionId || null;

  // deferBoot: return immediately without awaiting the ACP handshake. The slow
  // part — spawn `copilot --acp` → initialize → session/new — would otherwise
  // block the caller (session create/resume) from emitting conversation_created,
  // so the sidebar row only appears after the whole handshake (~tens of seconds
  // on a cold CLI). With deferBoot the row shows instantly and the boot runs in
  // the background; the first sendInput joins the same in-flight boot via
  // _ensureBooted instead of spawning a second child.
  if (opts.deferBoot) {
    _ensureBooted(state, resumeSessionId).catch((err) => {
      // _emitBootError writes to the WebSocket; if that itself throws (server
      // gone) there's nothing more to do — don't turn it into an unhandled rejection.
      try { _emitBootError(state, err); } catch { /* noop */ }
    });
    return state;
  }

  // Foreground boot (self-heal paths that must have a live session before
  // dispatching the very next action). Best-effort; failures emit a result
  // envelope and leave state in place so the next sendInput retries.
  try {
    await _ensureBooted(state, resumeSessionId);
  } catch (err) {
    _emitBootError(state, err);
  }
  return state;
}

function _emitBootError(state, err) {
  sendOutput(state.conversationId, {
    type: 'result',
    subtype: 'error',
    session_id: state.sessionId,
    is_error: true,
    error: `copilot ACP init failed: ${err?.message || err}. Run \`copilot login\` and ensure CLI >= 1.0.59.`,
  });
}

/**
 * Ensure the ACP child + session are up, coalescing concurrent callers onto a
 * single in-flight boot. A backgrounded start() (deferBoot) and an early
 * sendInput therefore share ONE boot instead of spawning two children. Throws
 * if the boot fails; the in-flight promise is cleared either way so the next
 * call retries from scratch.
 */
async function _ensureBooted(state, resumeSessionId) {
  // Readiness requires a sessionId too, not just `initialized`. `initialized`
  // flips true right after the `initialize` response but BEFORE session/new
  // establishes state.sessionId — a message arriving in that window would
  // otherwise prompt with sessionId:null and lose the turn. Gating on sessionId
  // keeps callers coalesced onto the in-flight boot until the session exists.
  if (state.initialized && state.acpClient && state.sessionId) return;
  if (state._bootPromise) return state._bootPromise;
  const p = (async () => {
    try {
      await _bootAcp(state, resumeSessionId);
    } finally {
      // Only clear if we're still the current boot — a crash-close (which nulls
      // _bootPromise) followed by a fresh boot must not have its promise wiped
      // by this stale finally.
      if (state._bootPromise === p) state._bootPromise = null;
    }
  })();
  state._bootPromise = p;
  return p;
}

async function _bootAcp(state, resumeSessionId) {
  const args = ['--acp'];
  if (Array.isArray(state.providerOptions?.addDirs)) {
    for (const d of state.providerOptions.addDirs) args.push('--add-dir', String(d));
  }

  const launch = resolveCopilotLaunchOptions({ cwd: state.workDir });
  const child = spawn(launch.command, args, launch.options);
  state.copilotChild = child;

  let stderrBuf = '';
  const STDERR_CAP = 64 * 1024;
  let client = null;
  let childError = null;
  child.stderr.on('data', (chunk) => {
    if (stderrBuf.length < STDERR_CAP) {
      stderrBuf += chunk.toString('utf8').slice(0, STDERR_CAP - stderrBuf.length);
    }
  });
  child.on('error', (err) => {
    const message = `copilot process error: ${err?.message || err}`;
    childError = new Error(message);
    if (state.turnActive) _sendTurnError(state, message);
    if (client) client.close(message);
  });
  child.on('close', (code) => {
    // Ignore a late close from a child that's already been replaced (e.g. a
    // reboot spawned a new one) or torn down — otherwise this would clobber the
    // live boot's acpClient/_bootPromise and orphan the new child.
    if (state.copilotChild !== child) return;
    if (state.turnActive) {
      const tail = stderrBuf.trim().slice(-2000);
      _sendTurnError(state, tail || `copilot exited mid-turn (code ${code})`);
      _completeTurn(state);
    }
    if (state.acpClient) {
      try { state.acpClient.close(`copilot exited (code ${code})`); } catch { /* noop */ }
    }
    // Drain any in-flight permission prompts so the frontend dialog unwedges
    // and the Promise GC roots release.
    _drainPendingPermissions(state, 'child closed');
    state.copilotChild = null;
    state.acpClient = null;
    state.initialized = false;
    state._bootPromise = null;
  });

  client = new AcpClient({
    stdin: child.stdin,
    stdout: child.stdout,
    onNotification: (method, params) => _handleAcpNotification(state, method, params),
    onRequest: (method, params) => _handleAcpRequest(state, method, params),
    onError: (err) => {
      if (ctx?.CONFIG?.debug) console.warn('[copilot] acp transport:', err?.message || err);
    },
  });
  state.acpClient = client;
  if (childError) {
    client.close(childError.message);
    throw childError;
  }

  // 1) initialize
  const initResp = await client.request('initialize', {
    protocolVersion: ACP_PROTOCOL_VERSION,
    clientCapabilities: {},
  }, { timeoutMs: BOOT_REQUEST_TIMEOUT_MS });
  state.acpCapabilities = initResp?.agentCapabilities || {};
  state.initialized = true;

  // 2) session/new or session/load
  if (resumeSessionId && state.acpCapabilities.loadSession) {
    const r = await client.request('session/load', {
      sessionId: resumeSessionId,
      cwd: state.workDir,
      mcpServers: [],
    }, { timeoutMs: BOOT_REQUEST_TIMEOUT_MS });
    state.sessionId = resumeSessionId;
    state.claudeSessionId = resumeSessionId;
    if (Array.isArray(r?.modes?.availableModes)) state.acpModes = r.modes.availableModes;
    if (Array.isArray(r?.models?.availableModels)) cacheCopilotModelsFromAcp(r.models.availableModels);
    _sendSessionIdUpdate(state);
  } else {
    if (resumeSessionId && !state.acpCapabilities.loadSession) {
      // Surface the downgrade — silently handing back a fresh session would
      // confuse a user who asked to resume.
      sendOutput(state.conversationId, {
        type: 'system',
        subtype: 'info',
        message: 'Copilot CLI does not advertise loadSession capability — starting a new session instead of resuming.',
      });
    }
    const r = await client.request('session/new', {
      cwd: state.workDir,
      mcpServers: [],
    }, { timeoutMs: BOOT_REQUEST_TIMEOUT_MS });
    state.sessionId = r?.sessionId || randomUUID();
    state.claudeSessionId = state.sessionId;
    if (Array.isArray(r?.modes?.availableModes)) state.acpModes = r.modes.availableModes;
    if (Array.isArray(r?.models?.availableModels)) cacheCopilotModelsFromAcp(r.models.availableModels);
    _sendSessionIdUpdate(state);
  }

  // 3) Emit a system_init envelope so the UI populates tools / model panels.
  // Copilot's built-in toolset is not enumerated over ACP today; advertise the
  // well-known core set so the panel isn't empty.
  state.tools = _knownCopilotTools();
  sendOutput(state.conversationId, {
    type: 'system',
    subtype: 'init',
    session_id: state.sessionId,
    model: state.model,
    tools: state.tools,
    mcp_servers: [],
    permissionMode: state.allowAllTools ? 'bypassPermissions' : 'default',
  });
}

export async function sendInput(state, prompt, opts = {}) {
  const conversationId = opts.conversationId || state.conversationId;
  if (!conversationId) throw new Error('copilot: conversationId required');

  // Ensure ACP child + session are up; reboot if a prior crash dropped them.
  // _ensureBooted coalesces onto a backgrounded deferBoot still in flight, so a
  // fast first message doesn't spawn a second child. Gate on sessionId too: a
  // message can land after `initialize` but before session/new, when initialized
  // is already true but sessionId is still null.
  if (!state.initialized || !state.acpClient || !state.sessionId) {
    try {
      await _ensureBooted(state, state.sessionId || null);
    } catch (err) {
      _sendTurnError(state, `copilot ACP reinit failed: ${err?.message || err}`);
      _completeTurn(state, conversationId);
      return;
    }
  }

  const abortController = new AbortController();
  state.abortController = abortController;
  state.turnActive = true;
  state.turnCompletedEmitted = false;
  state.turnErrorEmitted = false;
  state.turnResultReceived = false;

  // Build prompt content blocks. ACP ContentBlock variants: text, image,
  // audio, resource, resource_link. Web attachments arrive on `opts.attachments`
  // (existing wire shape: [{type:'image', data, mimeType} | {type:'text', text}]).
  const promptBlocks = [{ type: 'text', text: String(prompt ?? '') }];
  if (Array.isArray(opts.attachments)) {
    for (const a of opts.attachments) {
      if (!a) continue;
      if (a.type === 'image' && a.data) {
        promptBlocks.push({ type: 'image', data: a.data, mimeType: a.mimeType || 'image/png' });
      } else if (a.type === 'text' && a.text) {
        promptBlocks.push({ type: 'text', text: String(a.text) });
      } else if (typeof a === 'string') {
        promptBlocks.push({ type: 'text', text: a });
      }
    }
  }

  abortController.signal.addEventListener('abort', () => {
    if (state.acpClient && state.sessionId) {
      try { state.acpClient.notify('session/cancel', { sessionId: state.sessionId }); }
      catch { /* noop */ }
    }
  });

  try {
    const resp = await state.acpClient.request('session/prompt', {
      sessionId: state.sessionId,
      prompt: promptBlocks,
    });
    const stopReason = resp?.stopReason || 'end_turn';
    const isErr = stopReason === 'refusal' || stopReason === 'error';
    sendOutput(conversationId, {
      type: 'result',
      subtype: isErr ? 'error' : 'success',
      session_id: state.sessionId,
      stop_reason: stopReason,
      is_error: isErr,
      error: isErr ? `copilot stop_reason=${stopReason}` : undefined,
    });
  } catch (err) {
    _sendTurnError(state, err?.message || String(err));
  } finally {
    _completeTurn(state, conversationId);
  }
}

export function abort(state) {
  if (state?.abortController) {
    try { state.abortController.abort(); } catch { /* noop */ }
  }
  if (state?.acpClient && state.sessionId) {
    try { state.acpClient.notify('session/cancel', { sessionId: state.sessionId }); }
    catch { /* noop */ }
  }
  _drainPendingPermissions(state, 'aborted');
  // Fallback: if Copilot ignores session/cancel and the prompt never resolves,
  // SIGTERM the child after a grace period — the close handler will then
  // synthesize the result envelope + turn_completed.
  if (state?.copilotChild && !state._abortKillTimer) {
    state._abortKillTimer = setTimeout(() => {
      state._abortKillTimer = null;
      if (state.turnActive && state.copilotChild) {
        try { state.copilotChild.kill('SIGTERM'); } catch { /* noop */ }
      }
    }, 10000);
    state._abortKillTimer.unref?.();
  }
}

export function dispose(state, reason = 'disposed') {
  if (!state) return;
  if (state.abortController) {
    try { state.abortController.abort(); } catch { /* noop */ }
    state.abortController = null;
  }
  if (state._abortKillTimer) {
    clearTimeout(state._abortKillTimer);
    state._abortKillTimer = null;
  }
  _drainPendingPermissions(state, reason);
  if (state.acpClient) {
    try { state.acpClient.close(reason); } catch { /* noop */ }
    state.acpClient = null;
  }
  if (state.copilotChild) {
    try { state.copilotChild.kill('SIGTERM'); } catch { /* noop */ }
    state.copilotChild = null;
  }
  state.initialized = false;
  state._bootPromise = null;
  state.turnActive = false;
}

/**
 * /clear support: ask ACP for a brand-new session under the same
 * conversationId. Keeps the child alive — no spawn cost.
 */
export async function clear(state) {
  if (!state) return;
  if (!state.initialized || !state.acpClient) {
    try {
      await _bootAcp(state, null);
      return;
    } catch (err) {
      _sendTurnError(state, `copilot ACP reinit failed during clear: ${err?.message || err}`);
      return;
    }
  }
  // A fresh session invalidates any in-flight permission prompts.
  _drainPendingPermissions(state, 'session cleared');
  try {
    const r = await state.acpClient.request('session/new', {
      cwd: state.workDir,
      mcpServers: [],
    });
    state.sessionId = r?.sessionId || randomUUID();
    state.claudeSessionId = state.sessionId;
    _sendSessionIdUpdate(state);
    sendOutput(state.conversationId, {
      type: 'system',
      subtype: 'init',
      session_id: state.sessionId,
      model: state.model,
      tools: state.tools,
      mcp_servers: [],
      permissionMode: state.allowAllTools ? 'bypassPermissions' : 'default',
    });
  } catch (err) {
    _sendTurnError(state, `copilot clear failed: ${err?.message || err}`);
    if (ctx?.CONFIG?.debug) console.warn('[copilot] clear failed:', err?.message || err);
  }
}

// ---------- internals ----------

function sendOutput(conversationId, data) {
  ctx.sendToServer({ type: 'claude_output', conversationId, data });
}

function _sendSessionIdUpdate(state) {
  if (!state?.conversationId || !state.sessionId) return;
  ctx.sendToServer({
    type: 'session_id_update',
    conversationId: state.conversationId,
    claudeSessionId: state.sessionId,
    workDir: state.workDir,
  });
}

function _sendTurnError(state, error) {
  if (!state || state.turnErrorEmitted) return;
  state.turnErrorEmitted = true;
  sendOutput(state.conversationId, {
    type: 'result',
    subtype: 'error',
    session_id: state.sessionId,
    is_error: true,
    error,
  });
}

function _completeTurn(state, conversationId = state?.conversationId) {
  if (!state || state.turnCompletedEmitted) return;
  state.turnCompletedEmitted = true;
  state.turnActive = false;
  ctx.sendToServer({
    type: 'turn_completed',
    conversationId,
    claudeSessionId: state.sessionId,
    workDir: state.workDir,
  });
}

function _handleAcpNotification(state, method, params) {
  if (method === 'session/update') {
    _handleSessionUpdate(state, params);
    return;
  }
  if (ctx?.CONFIG?.debug) console.warn('[copilot] unknown ACP notification:', method);
}

async function _handleAcpRequest(state, method, params) {
  if (method === 'session/request_permission') {
    return _handlePermissionRequest(state, params);
  }
  // fs/read_text_file, fs/write_text_file, terminal/* — Copilot's agent
  // doesn't need them because it runs its own tools, but answer politely
  // to anything we don't implement.
  throw Object.assign(new Error(`unsupported method: ${method}`), { code: -32601 });
}

function _handleSessionUpdate(state, params) {
  if (!params || !params.sessionId || params.sessionId !== state.sessionId) {
    // Stale update from a prior session; ignore.
    return;
  }
  const upd = params.update || params;
  const kind = upd.sessionUpdate;
  switch (kind) {
    case 'agent_message_chunk': {
      const text = _extractText(upd.content);
      if (!text) return;
      sendOutput(state.conversationId, {
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'text', text }] },
      });
      return;
    }
    case 'agent_thought_chunk': {
      const text = _extractText(upd.content);
      if (!text) return;
      sendOutput(state.conversationId, {
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'thinking', thinking: text }] },
      });
      return;
    }
    case 'user_message_chunk': {
      // Echo of our own prompt — drop (frontend already shows it).
      return;
    }
    case 'tool_call': {
      const id = upd.toolCallId || upd.id || randomUUID();
      const toolName = upd.title || upd.kind || 'tool';
      const input = upd.rawInput || upd.input || {};
      sendOutput(state.conversationId, {
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'tool_use', id, name: toolName, input }] },
      });
      return;
    }
    case 'tool_call_update': {
      const id = upd.toolCallId || upd.id;
      if (!id) return;
      const status = upd.status;
      // Only emit a tool_result when the call reaches a terminal state with
      // some content/output; intermediate "in_progress" updates would render
      // as duplicate empty results in the existing renderer.
      const isTerminal = status === 'completed' || status === 'failed';
      if (!isTerminal) return;
      const text = _extractToolContent(upd.content) || (upd.rawOutput ? _stringify(upd.rawOutput) : '');
      sendOutput(state.conversationId, {
        type: 'user',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text, is_error: status === 'failed' }] },
      });
      return;
    }
    case 'plan': {
      // Optional: render as a todo-style assistant message. Keep it minimal.
      const entries = Array.isArray(upd.entries) ? upd.entries : [];
      if (!entries.length) return;
      const text = entries.map(e => `- [${e.status === 'completed' ? 'x' : ' '}] ${e.content}`).join('\n');
      sendOutput(state.conversationId, {
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'text', text: `**Plan:**\n${text}` }] },
      });
      return;
    }
    case 'available_commands_update': {
      if (Array.isArray(upd.availableCommands)) {
        state.slashCommands = upd.availableCommands.map(c => c.name || c).filter(Boolean);
      }
      return;
    }
    default:
      if (ctx?.CONFIG?.debug) console.warn('[copilot] unhandled session update:', kind);
  }
}

async function _handlePermissionRequest(state, params) {
  const opt = Array.isArray(params?.options) ? params.options : [];
  // Defensive: ACP forbids empty options but if a buggy server sends one,
  // reject the request rather than fabricating an optionId Copilot won't
  // recognise.
  if (opt.length === 0) {
    return { outcome: { outcome: 'cancelled' } };
  }
  // Auto-approve if the user enabled allowAllTools (or YOLO env).
  if (state.allowAllTools) {
    const allow = opt.find(o => o.kind === 'allow_always' || o.kind === 'allow_once') || opt[0];
    return { outcome: { outcome: 'selected', optionId: allow.optionId } };
  }
  // Otherwise route through the existing AskUserQuestion UI. Emit the same
  // Claude-style tool_use first, then link it with ask_user_question so the
  // regular card renders and answer routing can stay provider-agnostic.
  const requestId = `copilot-perm-${randomUUID()}`;
  const question = _formatPermissionPrompt(params);
  const questions = [{
    header: 'Copilot permission',
    question,
    options: opt.map(o => ({ label: o.name || o.optionId })),
    multiSelect: false,
  }];
  sendOutput(state.conversationId, {
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [{
        type: 'tool_use',
        id: requestId,
        name: 'AskUserQuestion',
        input: { questions },
      }],
    },
  });
  return new Promise((resolve) => {
    state.pendingPermissions.set(requestId, { resolve, options: opt });
    ctx.sendToServer({
      type: 'ask_user_question',
      conversationId: state.conversationId,
      requestId,
      questions,
    });
  });
}

/**
 * Drain every in-flight permission prompt with a "cancelled" outcome. Called
 * on child close, abort, and clear so dangling Promises don't pin GC roots
 * and the frontend ask-user dialog unwedges.
 */
function _drainPendingPermissions(state, reason) {
  const m = state?.pendingPermissions;
  if (!m || m.size === 0) return;
  for (const { resolve } of m.values()) {
    try { resolve({ outcome: { outcome: 'cancelled' } }); } catch { /* noop */ }
  }
  m.clear();
  if (ctx?.CONFIG?.debug) console.warn(`[copilot] drained pending permissions: ${reason}`);
}

/**
 * Called by conversation.js when the frontend posts an ask_user_response for
 * a permission prompt we issued. Exported so the message router can hand it
 * back without exposing the state internals.
 */
export function respondToPermissionRequest(state, requestId, optionId) {
  const slot = state?.pendingPermissions?.get(requestId);
  if (!slot) {
    console.warn(`[copilot] respondToPermissionRequest: no pending permission for ${requestId}`);
    return false;
  }
  state.pendingPermissions.delete(requestId);
  const opt = slot.options.find(o => o.optionId === optionId || o.name === optionId) || slot.options[0];
  slot.resolve({ outcome: { outcome: 'selected', optionId: opt?.optionId || optionId } });
  return true;
}

function _formatPermissionPrompt(params) {
  const tc = params?.toolCall || {};
  const title = tc.title || tc.kind || 'tool';
  const rawIn = tc.rawInput;
  let suffix = '';
  if (rawIn && typeof rawIn === 'object') {
    try { suffix = '\n```\n' + JSON.stringify(rawIn, null, 2).slice(0, 600) + '\n```'; }
    catch { /* noop */ }
  }
  return `Copilot wants to run \`${title}\`. Allow?${suffix}`;
}

function _extractText(content) {
  if (!content) return '';
  if (typeof content === 'string') return content;
  if (content.type === 'text' && typeof content.text === 'string') return content.text;
  if (Array.isArray(content)) {
    return content.map(c => (c?.type === 'text' ? c.text : '')).filter(Boolean).join('');
  }
  return '';
}

function _extractToolContent(content) {
  if (!content) return '';
  if (Array.isArray(content)) {
    const parts = [];
    for (const c of content) {
      if (!c) continue;
      // ToolCallContent variants: content (with ContentBlock), diff
      if (c.type === 'content' && c.content) parts.push(_extractText(c.content));
      else if (c.type === 'diff') parts.push(`diff: ${c.path || ''}\n${c.newText || ''}`);
      else if (typeof c === 'string') parts.push(c);
      else parts.push(_stringify(c));
    }
    return parts.filter(Boolean).join('\n');
  }
  return _stringify(content);
}

function _stringify(v) {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  try { return JSON.stringify(v); } catch { return String(v); }
}

function _knownCopilotTools() {
  // Best-effort static list (Copilot doesn't expose its toolset over ACP).
  return [
    { name: 'bash', description: 'Execute shell commands' },
    { name: 'read', description: 'Read file contents' },
    { name: 'write', description: 'Write to a file' },
    { name: 'edit', description: 'Edit a file in place' },
    { name: 'grep', description: 'Search file contents' },
    { name: 'glob', description: 'Find files by glob' },
    { name: 'list_dir', description: 'List directory contents' },
    { name: 'web_fetch', description: 'Fetch URL contents' },
    { name: 'web_search', description: 'Search the web' },
    { name: 'ask_user', description: 'Ask the user a question' },
  ];
}

export default { name, capabilities, start, sendInput, abort, clear, listFolders, listSessions, loadHistory, respondToPermissionRequest };


// ---------- history surface (reads ~/.copilot/session-store.db) ----------

export function getCopilotDbPath() {
  return process.env.COPILOT_DB_PATH || join(homedir(), '.copilot', 'session-store.db');
}

let _dbHandle = null;
let _dbHandlePath = null;
function openDb() {
  const path = getCopilotDbPath();
  if (!existsSync(path)) return null;
  if (_dbHandle && _dbHandlePath === path) return _dbHandle;
  if (_dbHandle) {
    try { _dbHandle.close(); } catch { /* noop */ }
    _dbHandle = null;
  }
  try {
    _dbHandle = new DatabaseSync(path, { readOnly: true });
    _dbHandlePath = path;
    return _dbHandle;
  } catch (err) {
    if (ctx?.CONFIG?.debug) console.warn('[copilot] cannot open session DB:', err?.message || err);
    return null;
  }
}

// Exposed for tests so they can drop the cached handle when swapping
// COPILOT_DB_PATH between cases.
export function _resetCopilotDbHandle() {
  if (_dbHandle) {
    try { _dbHandle.close(); } catch { /* noop */ }
  }
  _dbHandle = null;
  _dbHandlePath = null;
}

function toEpochMs(iso) {
  if (!iso) return 0;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : 0;
}

export async function listFolders() {
  const db = openDb();
  if (!db) return [];
  try {
    const rows = db.prepare(`
      SELECT cwd, COUNT(*) AS sessionCount, MAX(updated_at) AS lastUpdated
      FROM sessions
      WHERE cwd IS NOT NULL AND cwd <> ''
      GROUP BY cwd
      ORDER BY lastUpdated DESC
    `).all();
    return rows.map(r => ({
      name: r.cwd,
      path: r.cwd,
      sessionCount: Number(r.sessionCount) || 0,
      lastModified: toEpochMs(r.lastUpdated),
    }));
  } catch (err) {
    if (ctx?.CONFIG?.debug) console.warn('[copilot] listFolders failed:', err?.message || err);
    return [];
  }
}

export async function listSessions(workDir) {
  if (!workDir) return [];
  const db = openDb();
  if (!db) return [];
  try {
    const rows = db.prepare(`
      SELECT s.id, s.summary, s.created_at, s.updated_at,
             (SELECT user_message FROM turns WHERE session_id = s.id ORDER BY turn_index ASC LIMIT 1) AS first_user
      FROM sessions s
      WHERE s.cwd = ?
      ORDER BY s.updated_at DESC
    `).all(workDir);
    return rows.map(r => {
      const preview = (r.first_user || '').toString().slice(0, 100);
      const title = (r.summary && r.summary.trim()) || preview || r.id.slice(0, 8);
      return {
        sessionId: r.id,
        workDir,
        title,
        preview,
        lastModified: toEpochMs(r.updated_at) || toEpochMs(r.created_at),
      };
    }).filter(s => s.title);
  } catch (err) {
    if (ctx?.CONFIG?.debug) console.warn('[copilot] listSessions failed:', err?.message || err);
    return [];
  }
}

export async function loadHistory(workDir, sessionId, limit = 500) {
  if (!sessionId) return [];
  const db = openDb();
  if (!db) return [];
  try {
    const allTurns = db.prepare(`
      SELECT turn_index, user_message, assistant_response, timestamp
      FROM turns WHERE session_id = ? ORDER BY turn_index ASC
    `).all(sessionId);
    // Apply limit at the turn level so we never split a tool_use / tool_result
    // pair when truncating. Each turn typically expands to <=4 messages, so
    // ceil(limit/4) turns is a safe upper bound that preserves recency.
    const turns = limit && allTurns.length > Math.ceil(limit / 4)
      ? allTurns.slice(-Math.ceil(limit / 4))
      : allTurns;

    // Tool-call events per turn, in order. Copilot's schema is not fully
    // documented; in some versions a single tool call writes multiple rows
    // (e.g. a "started" row with the command and a "completed" row with
    // output/exit_code). Dedupe by tool_call_id, preferring rows that
    // carry output so we render one tool_use + one tool_result per call.
    const events = db.prepare(`
      SELECT id, turn_index, tool_call_id, event_type, command, output, exit_code,
             event_key, event_value, created_at
      FROM forge_trajectory_events
      WHERE session_id = ?
      ORDER BY turn_index ASC, id ASC
    `).all(sessionId);

    const mergedByCallId = new Map();
    const orderedKeys = [];
    for (const e of events) {
      const key = e.tool_call_id || `__row:${e.id}`;
      const prev = mergedByCallId.get(key);
      if (!prev) {
        orderedKeys.push(key);
        mergedByCallId.set(key, { ...e });
      } else {
        // Merge later rows in; non-null values win so the "completed" row
        // adds output/exit_code without erasing the "started" row's command.
        for (const [k, v] of Object.entries(e)) {
          if (v != null && v !== '') prev[k] = v;
        }
      }
    }
    const eventsByTurn = new Map();
    for (const key of orderedKeys) {
      const e = mergedByCallId.get(key);
      const arr = eventsByTurn.get(e.turn_index) || [];
      arr.push(e);
      eventsByTurn.set(e.turn_index, arr);
    }

    const messages = [];
    for (const t of turns) {
      const timestamp = toEpochMs(t.timestamp) || undefined;
      if (t.user_message) {
        messages.push({
          type: 'user', timestamp,
          message: { role: 'user', content: [{ type: 'text', text: String(t.user_message) }] },
        });
      }
      // Render any tool calls captured for this turn as assistant tool_use +
      // user tool_result pairs, then the final assistant text.
      const turnEvents = eventsByTurn.get(t.turn_index) || [];
      for (const e of turnEvents) {
        if (!e.event_type) continue;
        const toolId = e.tool_call_id || `copilot-${t.turn_index}-${messages.length}`;
        const toolName = e.event_type;
        const input = e.command
          ? { command: e.command }
          : (e.event_key ? { [e.event_key]: e.event_value } : {});
        messages.push({
          type: 'assistant',
          message: { role: 'assistant', content: [{ type: 'tool_use', id: toolId, name: toolName, input }] },
        });
        const outText = e.output != null
          ? String(e.output)
          : (e.exit_code != null ? `exit ${e.exit_code}` : '');
        messages.push({
          type: 'user',
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: outText }] },
        });
      }
      if (t.assistant_response) {
        messages.push({
          type: 'assistant', timestamp,
          message: { role: 'assistant', content: [{ type: 'text', text: String(t.assistant_response) }] },
        });
      }
    }
    return messages;
  } catch (err) {
    if (ctx?.CONFIG?.debug) console.warn('[copilot] loadHistory failed:', err?.message || err);
    return [];
  }
}

