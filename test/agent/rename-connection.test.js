import { afterEach, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ctx from '../../agent/context.js';
import { connect } from '../../agent/connection/index.js';
import { handleMessage } from '../../agent/connection/message-router.js';
import { sendToServer } from '../../agent/connection/buffer.js';
import { resolveRestartInstanceId } from '../../agent/service/aliases.js';

vi.mock('../../agent/connection/buffer.js', () => ({ sendToServer: vi.fn(), flushMessageBuffer: vi.fn(), parseMessage: vi.fn(), BUFFERABLE_TYPES: new Set() }));
const original = { ...ctx };
let root;
afterEach(() => {
  Object.assign(ctx, original);
  vi.unstubAllEnvs();
  if (root) rmSync(root, { force: true, recursive: true });
});

it('persists a rename before ACK and re-registers the same instance and workDir after reconnect', async () => {
  root = mkdtempSync(join(tmpdir(), 'yeaft-name-wire-'));
  for (const key of ['APPDATA', 'HOME', 'USERPROFILE']) vi.stubEnv(key, root);
  const instanceId = 'box-001';
  ctx.CONFIG = Object.freeze({ serverUrl: 'ws://localhost', instanceId, agentName: 'original', workDir: root, disallowedTools: [] });
  class Socket extends EventEmitter {
    send(frame) { this.auth = JSON.parse(frame); }
    constructor(url) { super(); this.params = new URL(url).searchParams; }
  }
  ctx.ws = null;
  connect(Socket);
  const first = ctx.ws;
  expect(first.params.get('name')).toBe('original');
  const request = { type: 'rename_agent', requestId: 'r', name: '我的电脑' };
  await handleMessage(request);
  expect(sendToServer).toHaveBeenLastCalledWith({ ...request, type: 'rename_agent_result', success: true }, expect.any(Object));
  expect(resolveRestartInstanceId(['--name', request.name])).toBe(instanceId);
  connect(Socket);
  await handleMessage({ ...request, name: 'stale' }, { socket: first });
  await handleMessage({ ...request, name: 'invalid/' });
  expect(sendToServer).toHaveBeenCalledTimes(2);
  expect(sendToServer).toHaveBeenLastCalledWith(expect.objectContaining({ success: false, error: 'INVALID_NAME' }), expect.any(Object));
  connect(Socket);
  ctx.ws.emit('message', JSON.stringify({ type: 'auth_required', tempId: 'challenge' }));
  expect(ctx.ws.auth.displayAlias).toBe(request.name);
  expect(Object.fromEntries(ctx.ws.params)).toMatchObject({ name: 'original', instanceId, id: instanceId, workDir: root });
  expect(ctx.CONFIG.agentName).toBe('original');
});
