import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { execFile } from 'child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ctx from '../../agent/context.js';
import { handleUpgradeAgent } from '../../agent/connection/upgrade.js';
import { sendToServer } from '../../agent/connection/buffer.js';
import * as unixUpgrade from '../../agent/unix-upgrade.js';
import * as service from '../../agent/service.js';
import { supportsIdleRemoteUpgrade } from '../../agent/upgrade-command.js';
import { reserveUpgradeAdmission, dispatchUpgradeGuardedWork, isUpgradeAdmissionClosed } from '../../agent/connection/upgrade-admission.js';
import { handleMessage } from '../../agent/connection/message-router.js';
import { __testHooks, handleYeaftScheduledTask } from '../../agent/yeaft/web-bridge.js';
import * as legacyWorkCenter from '../../agent/yeaft/work-center/bridge.js';

const { createUnixUpgradeRun, launchUnixUpgrade } = unixUpgrade;

vi.mock('child_process', async (importOriginal) => ({
  ...await importOriginal(),
  execFile: vi.fn(),
}));
vi.mock('../../agent/connection/buffer.js', async (importOriginal) => ({
  ...await importOriginal(),
  sendToServer: vi.fn(async () => 'sent'),
}));

const original = { agentVersion: ctx.agentVersion, conversations: ctx.conversations, serverCapabilities: ctx.serverCapabilities, ws: ctx.ws };
const originSocket = { readyState: 1 };
const correlation = { socket: originSocket, clientId: 'owner-client', requestId: 'cosmos-upgrade', requireIdle: true };

beforeEach(() => {
  ctx.ws = originSocket;
  vi.stubEnv('INVOCATION_ID', 'test-systemd-invocation');
  vi.stubEnv('pm_id', undefined);
});

afterEach(() => {
  Object.assign(ctx, original);
  __testHooks.resetAbortState();
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

it.skipIf(process.platform !== 'linux').each(['hidden native turn', 'CLI turn'])('rejects a %s before contacting npm', async (work) => {
  ctx.conversations = new Map();
  if (work === 'hidden native turn') {
    // Runtime-only Session with no published catalog entry.
    __testHooks.seedRunningVpTurn({ sessionId: 'not-in-catalog' });
  } else {
    ctx.conversations.set('cli', { turnActive: true });
  }

  await handleUpgradeAgent(correlation);

  expect(execFile).not.toHaveBeenCalled();
  expect(sendToServer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    type: 'upgrade_agent_ack', clientId: correlation.clientId, requestId: correlation.requestId,
    success: false, reason: 'agent_busy',
  }), expect.objectContaining({ isCurrent: expect.any(Function) }));
});

it.skipIf(process.platform !== 'linux')('rejects a second guarded upgrade during lookup, without applying the guard to Classic', async () => {
  ctx.agentVersion = '1.2.3';
  ctx.conversations = new Map([['cli', { turnActive: true }]]);
  const classic = handleUpgradeAgent({ requestId: 'classic' });
  try {
    expect(execFile).toHaveBeenCalledTimes(1);
    ctx.conversations.clear();
    await handleUpgradeAgent(correlation);
    expect(execFile).toHaveBeenCalledTimes(1);
    expect(sendToServer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      type: 'upgrade_agent_ack', requestId: correlation.requestId, success: false, reason: 'agent_busy',
    }), expect.objectContaining({ isCurrent: expect.any(Function) }));
  } finally {
    execFile.mock.calls[0]?.at(-1)(null, ctx.agentVersion);
    await classic;
  }
  expect(sendToServer).toHaveBeenLastCalledWith(expect.objectContaining({
    requestId: 'classic', success: true, alreadyLatest: true,
  }), undefined);
});

it('limits guarded upgrade to Linux systemd services with a supported restart path', () => {
  const systemd = { INVOCATION_ID: 'test' };
  expect(supportsIdleRemoteUpgrade('linux', systemd)).toBe(true);
  expect(supportsIdleRemoteUpgrade('linux', {})).toBe(false);
  expect(supportsIdleRemoteUpgrade('linux', { ...systemd, pm_id: '0' })).toBe(false);
  expect(supportsIdleRemoteUpgrade('linux', { ...systemd, YEAFT_AGENT_RUNTIME: 'container_agent' })).toBe(false);
  expect(supportsIdleRemoteUpgrade('win32', systemd)).toBe(false);
  expect(supportsIdleRemoteUpgrade('darwin', systemd)).toBe(false);
});

it('does not reserve across a dispatch that has started but not yet published its active state', async () => {
  let finish;
  const work = dispatchUpgradeGuardedWork(() => new Promise(resolve => { finish = resolve; }), vi.fn());
  expect(reserveUpgradeAdmission(() => false)).toBeNull();
  finish();
  await work;
  const release = reserveUpgradeAdmission(() => false);
  expect(isUpgradeAdmissionClosed()).toBe(true);
  release();
  expect(isUpgradeAdmissionClosed()).toBe(false);
});

it('rejects native/CLI work before persistence and returns a correlated draft error and scheduled-run error', async () => {
  ctx.serverCapabilities = new Set(['session_send_error_relay', 'session_turn_retry']);
  const release = reserveUpgradeAdmission(() => false);
  try {
    await handleMessage({ type: 'yeaft_session_send', sessionId: 'session', id: 'draft-id',
      text: 'keep this draft', files: [{ name: 'keep.txt' }], _requestClientId: 'origin-tab' });
    expect(sendToServer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: 'yeaft_output',
      sessionId: 'session', _requestClientId: 'origin-tab', data: expect.objectContaining({
        type: 'error', clientMessageId: 'draft-id', code: 'agent_busy',
      }),
    }));
    sendToServer.mockClear();
    await handleMessage({ type: 'session_turn_retry_authorized', sessionId: 'session', turnId: 'turn',
      requestId: 'retry', _requestClientId: 'origin-tab', _dispatchId: 'dispatch' });
    expect(sendToServer).toHaveBeenCalledWith(expect.objectContaining({ type: 'yeaft_session_retry_result',
      requestId: 'retry', _requestClientId: 'origin-tab', ok: false }));
    await handleMessage({ type: 'transfer_files', conversationId: 'cli', files: [{ name: 'must-not-write.txt' }] });
    expect(sendToServer).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', conversationId: 'cli' }));
    expect(sendToServer).toHaveBeenCalledWith({ type: 'turn_completed', conversationId: 'cli', admissionRejected: true });
    handleYeaftScheduledTask({ op: 'run', sessionId: 'session', requestId: 'run', _requestClientId: 'origin-tab' });
    expect(sendToServer).toHaveBeenCalledWith(expect.objectContaining({ type: 'yeaft_output',
      event: expect.objectContaining({ type: 'session_crud_result', op: 'run_task', requestId: 'run', ok: false,
        error: expect.objectContaining({ code: 'agent_busy' }) }),
    }));
  } finally { release(); }
});

it.each(['create_conversation', 'resume_conversation'])('rejects a correlated CLI %s without creating a conversation', async operation => {
  ctx.conversations = new Map();
  const release = reserveUpgradeAdmission(() => false);
  expect(release).not.toBeNull();
  try {
    await handleMessage({ type: operation, conversationId: 'fresh', requestId: 'relay' });
    expect(sendToServer).toHaveBeenCalledExactlyOnceWith({
      type: 'conversation_start_rejected', operation, conversationId: 'fresh', requestId: 'relay', code: 'agent_busy',
    }, { isCurrent: expect.any(Function) });
    expect(ctx.conversations.size).toBe(0);
  } finally { release(); }
});

it('holds the fence while the Unix success ACK is queued and revokes ACK and handoff on send failure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'yeaft-idle-handoff-'));
  let release;
  try {
    const run = createUnixUpgradeRun(dir);
    const work = vi.fn();
    const reject = vi.fn();
    const execFileAsync = vi.fn(async () => {});
    writeFileSync(run.readyPath, String(process.pid));
    const sendUpgradeAck = vi.fn(async (_payload, { isCurrent }) => {
      expect(isCurrent()).toBe(true);
      await dispatchUpgradeGuardedWork(work, reject);
      expect(reject).toHaveBeenCalledOnce();
      return 'dropped';
    });
    await expect(launchUnixUpgrade({
      run, instanceId: 'test', isSystemd: true, serviceRunnerPath: 'unused', sendUpgradeAck,
      beforeAuthorize: () => { release = reserveUpgradeAdmission(() => false); },
    }, { execFileAsync })).rejects.toThrow('acknowledgement was not sent');
    expect(work).not.toHaveBeenCalled();
    expect(sendUpgradeAck.mock.calls[0][1].isCurrent()).toBe(false);
    expect(existsSync(run.authorizePath)).toBe(false);
    expect(existsSync(run.cancelPath)).toBe(true);
    expect(execFileAsync).toHaveBeenLastCalledWith('systemctl', expect.arrayContaining(['stop']), expect.anything());
  } finally {
    release?.();
    rmSync(dir, { force: true, recursive: true });
  }
});

it.skipIf(process.platform !== 'linux')('reopens admission when the guarded Agent handoff fails after reservation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'yeaft-agent-upgrade-failure-'));
  const savedEntrypoint = process.argv[1];
  const configDir = vi.spyOn(service, 'getConfigDir').mockReturnValue(dir);
  const launcher = vi.spyOn(unixUpgrade, 'launchUnixUpgrade').mockImplementation(async ({ beforeAuthorize }) => {
    beforeAuthorize();
    expect(isUpgradeAdmissionClosed()).toBe(true);
    throw new Error('test handoff failed');
  });
  try {
    process.argv[1] = join(dir, 'node_modules', 'agent', 'cli.js');
    ctx.agentVersion = '1.2.3';
    ctx.conversations = new Map();
    execFile.mockImplementation((file, args, _options, callback) => {
      callback(null, file === 'systemctl' ? String(process.pid) : args[0] === 'prefix' ? dir : args.includes('engines.node') ? '>=22' : '1.2.4');
    });
    await handleUpgradeAgent(correlation);
    expect(launcher).toHaveBeenCalledOnce();
    expect(isUpgradeAdmissionClosed()).toBe(false);
    expect(sendToServer).toHaveBeenLastCalledWith(expect.objectContaining({ success: false,
      requestId: correlation.requestId, error: 'test handoff failed' }), expect.objectContaining({ isCurrent: expect.any(Function) }));
  } finally {
    launcher.mockRestore();
    configDir.mockRestore();
    process.argv[1] = savedEntrypoint;
    rmSync(dir, { force: true, recursive: true });
  }
});


it.skipIf(process.platform !== 'linux').each(['lost runner', 'live runner'])('guards the final Agent exit without yielding to legacy cleanup (%s)', async mode => {
  vi.useFakeTimers();
  const dir = mkdtempSync(join(tmpdir(), 'yeaft-agent-late-abort-'));
  const savedEntrypoint = process.argv[1];
  const configDir = vi.spyOn(service, 'getConfigDir').mockReturnValue(dir);
  const exit = vi.spyOn(process, 'exit').mockImplementation(() => {});
  const close = vi.fn();
  const socket = { readyState: 1, close, removeAllListeners: vi.fn() };
  const state = { turnActive: false, disallowedTools: ['Bash'], inputStream: { done: vi.fn() } };
  const cancel = vi.fn(async () => {});
  let runnerAlive = true;
  // The retired async cleanup was the window in which the accepted runner
  // could disappear after CLI state had already been removed.
  const legacyShutdown = vi.spyOn(legacyWorkCenter, 'shutdownWorkCenter').mockImplementation(async () => {
    runnerAlive = false;
  });
  const launcher = vi.spyOn(unixUpgrade, 'launchUnixUpgrade').mockImplementation(async ({ beforeAuthorize, sendUpgradeAck }) => {
    beforeAuthorize();
    await sendUpgradeAck({ success: true, pendingRestart: true, version: '1.2.4' });
    return { assertReady: () => { if (!runnerAlive) throw new Error('Runner died after ACK'); }, cancel };
  });
  try {
    ctx.ws = socket;
    process.argv[1] = join(dir, 'node_modules', 'agent', 'cli.js');
    ctx.agentVersion = '1.2.3';
    ctx.conversations = new Map([['idle', state]]);
    execFile.mockImplementation((file, args, _options, callback) => {
      callback(null, file === 'systemctl' ? String(process.pid) : args[0] === 'prefix' ? dir : args.includes('engines.node') ? '>=22' : '1.2.4');
    });
    await handleUpgradeAgent({ ...correlation, socket });
    expect(isUpgradeAdmissionClosed()).toBe(true);
    expect(sendToServer).toHaveBeenLastCalledWith(expect.objectContaining({ success: true }), expect.anything());
    if (mode === 'lost runner') runnerAlive = false;
    await vi.advanceTimersByTimeAsync(500);
    await vi.dynamicImportSettled();
    expect(legacyShutdown).not.toHaveBeenCalled();
    if (mode === 'live runner') {
      expect(exit).toHaveBeenCalledExactlyOnceWith(0);
      expect(close).toHaveBeenCalledOnce();
      expect(cancel).not.toHaveBeenCalled();
      expect(state.inputStream.done).toHaveBeenCalledOnce();
      expect(ctx.conversations.has('idle')).toBe(false);
      return;
    }
    expect(cancel).toHaveBeenCalledOnce();
    expect(isUpgradeAdmissionClosed()).toBe(false);
    expect(exit).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    expect(state.inputStream.done).not.toHaveBeenCalled();
    expect(ctx.conversations.get('idle')).toBe(state);
    expect(state.disallowedTools).toEqual(['Bash']);
    expect(sendToServer).toHaveBeenLastCalledWith(expect.objectContaining({ success: false, error: 'Runner died after ACK' }), expect.anything());
  } finally {
    vi.clearAllTimers();
    vi.useRealTimers();
    exit.mockRestore();
    legacyShutdown.mockRestore();
    launcher.mockRestore();
    configDir.mockRestore();
    process.argv[1] = savedEntrypoint;
    rmSync(dir, { force: true, recursive: true });
  }
});


it.each(['replacement', 'runner-exit', 'dies-in-queue', 'dies-after-ack', 'accepted'])('only acknowledges a live accepted handoff on the original connection (%s)', async mode => {
  const dir = mkdtempSync(join(tmpdir(), 'yeaft-guarded-handoff-'));
  try {
    const run = createUnixUpgradeRun(dir);
    writeFileSync(run.readyPath, String(process.pid));
    let connected = true;
    let runnerAlive = true;
    const sendUpgradeAck = vi.fn(async (_payload, options) => {
      expect(existsSync(run.acceptedPath)).toBe(true);
      if (mode === 'dies-in-queue') runnerAlive = false;
      if (!options.isCurrent()) return 'dropped';
      if (mode === 'dies-after-ack') runnerAlive = false;
      return 'sent';
    });
    const handoff = launchUnixUpgrade({
      run, instanceId: 'test', isSystemd: true, serviceRunnerPath: 'unused', sendUpgradeAck,
      isOriginCurrent: () => connected,
      beforeAuthorize: () => {
        if (mode === 'replacement') connected = false;
        if (mode === 'accepted' || mode.startsWith('dies-')) setTimeout(() => writeFileSync(run.acceptedPath, ''), 0);
      },
    }, {
      execFileAsync: vi.fn(async () => {}),
      processRunning: () => runnerAlive && (mode !== 'runner-exit' || !existsSync(run.authorizePath)),
    });
    if (mode === 'accepted') {
      const result = await handoff;
      expect(sendUpgradeAck).toHaveBeenCalledOnce();
      expect(() => result.assertReady()).not.toThrow();
      runnerAlive = false;
      expect(() => result.assertReady()).toThrow('no longer ready');
      await result.cancel();
      expect(existsSync(run.cancelPath)).toBe(true);
    } else {
      const errors = { replacement: /connection changed/, 'runner-exit': /before accepting handoff/,
        'dies-in-queue': /acknowledgement was not sent/, 'dies-after-ack': /no longer ready/ };
      await expect(handoff).rejects.toThrow(errors[mode]);
      expect(sendUpgradeAck).toHaveBeenCalledTimes(mode.startsWith('dies-') ? 1 : 0);
      expect(existsSync(run.cancelPath)).toBe(true);
      if (mode === 'replacement') expect(existsSync(run.authorizePath)).toBe(false);
    }
  } finally { rmSync(dir, { force: true, recursive: true }); }
});
