import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { launchLocalInBackground, matchesLocalAgent, runLocal } from '../../agent/local-run.js';

function fakeChild() {
  const child = new EventEmitter();
  child.exitCode = null;
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    child.exitCode = 0;
    queueMicrotask(() => child.emit('exit', 0));
    return true;
  };
  return child;
}

async function freeLoopbackPort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

describe('yeaft local child processes', () => {
  it('probes the stable local identity after a display rename', () => {
    expect(matchesLocalAgent({ instanceId: 'desk', name: '办公室' }, 'desk')).toBe(true);
    expect(matchesLocalAgent({ id: 'other', name: 'desk' }, 'desk')).toBe(false);
  });

  let dir = null;

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  it('hides Windows consoles for the server and agent started by a console-less daemon', async () => {
    dir = mkdtempSync(join(tmpdir(), 'yeaft-local-run-'));
    const port = await freeLoopbackPort();
    const calls = [];
    const result = await runLocal([
      '--name', 'local-run-test',
      '--yeaft-dir', join(dir, 'yeaft'),
      '--port', String(port),
    ], {
      paths: { serverEntry: join(dir, 'server.js'), webDir: join(dir, 'web') },
      dataDir: join(dir, 'server-data'),
      spawn: (command, args, options) => {
        calls.push({ command, args, options });
        return fakeChild();
      },
      waitForServer: async () => {},
      waitForAgent: async () => {},
      exit: false,
    });

    try {
      expect(calls.map(call => call.args[0])).toEqual([
        join(dir, 'server.js'),
        expect.stringMatching(/[\\/]agent[\\/]index\.js$/),
      ]);
      // `local --background` re-enters runLocal in a DETACHED_PROCESS. Without
      // windowsHide, Windows opens a visible console for each long-lived child.
      for (const { options } of calls) {
        expect(options).toMatchObject({ stdio: 'inherit', windowsHide: true });
      }
      expect(calls[0].options.env).toMatchObject({ PORT: String(port), SKIP_AUTH: 'true' });
      expect(calls[1].options.env).toMatchObject({
        YEAFT_DIR: join(dir, 'yeaft'),
        YEAFT_LOCAL_RUN: 'true',
      });
    } finally {
      await result.stop(0);
    }
    expect(result.server.killed).toBe(true);
    expect(result.agent.killed).toBe(true);
  });

  it('starts the background daemon detached and without a console window', async () => {
    const calls = [];
    const result = await launchLocalInBackground(['--name', 'local-run-test', '--port', '6999', '-d'], {
      cliPath: 'cli.js',
      quiet: true,
      spawn: (command, args, options) => {
        calls.push({ command, args, options });
        return { pid: 4242, unref() {} };
      },
    });

    expect(result).toMatchObject({ pid: 4242, background: true });
    expect(calls).toHaveLength(1);
    expect(calls[0].args).toEqual(['cli.js', 'local', '--name', 'local-run-test', '--port', '6999']);
    expect(calls[0].options).toMatchObject({ detached: true, stdio: 'ignore', windowsHide: true });
    expect(calls[0].options.env.YEAFT_LOCAL_RUN_BACKGROUND).toBe('true');
  });
});
