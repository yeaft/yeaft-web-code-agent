import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { execFile } from 'child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ctx from '../../agent/context.js';
import { handleUpgradeAgent } from '../../agent/connection/upgrade.js';
import { sendToServer } from '../../agent/connection/buffer.js';
import * as unixUpgrade from '../../agent/unix-upgrade.js';
import { reserveUpgradeAdmission, dispatchUpgradeGuardedWork } from '../../agent/connection/upgrade-admission.js';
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
