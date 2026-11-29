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

beforeEach(() => { ctx.ws = originSocket; });

afterEach(() => {
  Object.assign(ctx, original);
  __testHooks.resetAbortState();
  vi.resetAllMocks();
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

it('limits the guarded capability to non-container Linux', () => {
  expect(supportsIdleRemoteUpgrade('linux', {})).toBe(true);
  expect(supportsIdleRemoteUpgrade('linux', { YEAFT_AGENT_RUNTIME: 'container_agent' })).toBe(false);
  expect(supportsIdleRemoteUpgrade('win32', {})).toBe(false);
  expect(supportsIdleRemoteUpgrade('darwin', {})).toBe(false);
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
    execFile.mockImplementation((_file, args, _options, callback) => {
      callback(null, args[0] === 'prefix' ? dir : args.includes('engines.node') ? '>=22' : '1.2.4');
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


it.each(['replacement', 'runner-exit', 'accepted'])('only acknowledges a live accepted handoff on the original connection (%s)', async mode => {
  const dir = mkdtempSync(join(tmpdir(), 'yeaft-guarded-handoff-'));
  try {
    const run = createUnixUpgradeRun(dir);
    writeFileSync(run.readyPath, String(process.pid));
    let connected = true;
    const sendUpgradeAck = vi.fn(async (_payload, options) => {
      expect(options.isCurrent()).toBe(true);
      expect(existsSync(run.acceptedPath)).toBe(true);
      return 'sent';
    });
    const handoff = launchUnixUpgrade({
      run, instanceId: 'test', isSystemd: true, serviceRunnerPath: 'unused', sendUpgradeAck,
      isOriginCurrent: () => connected,
      beforeAuthorize: () => {
        if (mode === 'replacement') connected = false;
        if (mode === 'accepted') setTimeout(() => writeFileSync(run.acceptedPath, ''), 0);
      },
    }, {
      execFileAsync: vi.fn(async () => {}),
      processRunning: () => mode !== 'runner-exit' || !existsSync(run.authorizePath),
    });
    if (mode === 'accepted') {
      await expect(handoff).resolves.toHaveProperty('unit');
      expect(sendUpgradeAck).toHaveBeenCalledOnce();
    } else {
      await expect(handoff).rejects.toThrow(mode === 'replacement' ? /connection changed/ : /before accepting handoff/);
      expect(sendUpgradeAck).not.toHaveBeenCalled();
      expect(existsSync(run.cancelPath)).toBe(true);
      if (mode === 'replacement') expect(existsSync(run.authorizePath)).toBe(false);
    }
  } finally { rmSync(dir, { force: true, recursive: true }); }
});
