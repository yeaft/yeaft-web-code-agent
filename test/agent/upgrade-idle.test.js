import { afterEach, expect, it, vi } from 'vitest';
import { execFile } from 'child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ctx from '../../agent/context.js';
import { handleUpgradeAgent } from '../../agent/connection/upgrade.js';
import { sendToServer } from '../../agent/connection/buffer.js';
import { createUnixUpgradeRun, launchUnixUpgrade } from '../../agent/unix-upgrade.js';
import { __testHooks } from '../../agent/yeaft/web-bridge.js';

vi.mock('child_process', async (importOriginal) => ({
  ...await importOriginal(),
  execFile: vi.fn(),
}));
vi.mock('../../agent/connection/buffer.js', async (importOriginal) => ({
  ...await importOriginal(),
  sendToServer: vi.fn(async () => 'sent'),
}));

const original = { agentVersion: ctx.agentVersion, conversations: ctx.conversations };
const correlation = { clientId: 'owner-client', requestId: 'cosmos-upgrade', requireIdle: true };

afterEach(() => {
  Object.assign(ctx, original);
  __testHooks.resetAbortState();
  vi.resetAllMocks();
});

it.each(['hidden native turn', 'CLI turn'])('rejects a %s before contacting npm', async (work) => {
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
  }), undefined);
});

it('rejects a second guarded upgrade during lookup, without applying the guard to Classic', async () => {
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
    }), undefined);
  } finally {
    execFile.mock.calls[0]?.at(-1)(null, ctx.agentVersion);
    await classic;
  }
  expect(sendToServer).toHaveBeenLastCalledWith(expect.objectContaining({
    requestId: 'classic', success: true, alreadyLatest: true,
  }), undefined);
});

it('cancels the Unix handoff if work arrives while the success ACK is queued', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'yeaft-idle-handoff-'));
  try {
    const run = createUnixUpgradeRun(dir);
    const busy = new Error('Agent became busy');
    let idle = true;
    const execFileAsync = vi.fn(async () => {});
    writeFileSync(run.readyPath, String(process.pid));
    const sendUpgradeAck = vi.fn(async (_payload, { isCurrent }) => {
      idle = false;
      expect(isCurrent()).toBe(false);
      return 'dropped';
    });
    await expect(launchUnixUpgrade({
      run, instanceId: 'test', isSystemd: true, serviceRunnerPath: 'unused', sendUpgradeAck,
      beforeAuthorize: () => { if (!idle) throw busy; },
    }, { execFileAsync })).rejects.toBe(busy);
    expect(sendUpgradeAck).toHaveBeenCalledOnce();
    expect(existsSync(run.authorizePath)).toBe(false);
    expect(existsSync(run.cancelPath)).toBe(true);
    expect(execFileAsync).toHaveBeenLastCalledWith('systemctl', expect.arrayContaining(['stop']), expect.anything());
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});
