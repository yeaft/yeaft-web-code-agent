import { EventEmitter } from 'node:events';
import { spawn } from 'child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MCPManager, __mcpConnectionPoolSizeForTests, __resetMcpConnectionPoolForTests } from '../../../agent/yeaft/mcp.js';
import { buildMcpFlattenedTools } from '../../../agent/yeaft/tools/mcp-tools.js';
import { ToolRegistry } from '../../../agent/yeaft/tools/registry.js';

vi.mock('child_process', () => ({ spawn: vi.fn() }));

const config = {
  name: 'example', command: 'mcp-test-server', args: ['--stdio'],
  cwd: process.cwd(), env: { MCP_TEST: 'true' },
};
const toolName = 'example__echo';
const brokenPipe = () => Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });

class FakeChild extends EventEmitter {
  pid = 123;
  stdin = new EventEmitter();
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  closeOnKill = true;
  kill = vi.fn(() => {
    if (this.closeOnKill) queueMicrotask(() => this.emit('close', null));
    return true;
  });

  constructor() {
    super();
    for (const stream of [this.stdin, this.stdout, this.stderr]) {
      stream.destroy = vi.fn(() => { stream.destroyed = true; });
    }
    this.stdin.writable = true;
    this.stdin.write = vi.fn(line => {
      this.emit(JSON.parse(line).method);
      return true;
    });
  }

  waitForWrite(method) {
    if (this.messages.some(message => message.method === method)) return Promise.resolve();
    return new Promise(resolve => this.once(method, resolve));
  }

  get messages() {
    return this.stdin.write.mock.calls.map(([line]) => JSON.parse(line));
  }

  reply(method, result, error) {
    const request = this.messages.findLast(message => message.method === method);
    expect(request?.id).toBeTruthy();
    this.stdout.emit('data', JSON.stringify({ jsonrpc: '2.0', id: request.id, result, error }) + '\n');
  }

  async initialize(tools = [{ name: 'echo' }]) {
    this.reply('initialize', {});
    await this.waitForWrite('tools/list');
    this.reply('tools/list', { tools });
  }
}

let children;
beforeEach(() => {
  vi.useFakeTimers();
  children = [];
  vi.mocked(spawn).mockReset().mockImplementation(() => {
    const child = new FakeChild();
    children.push(child);
    return child;
  });
});

afterEach(async () => {
  try {
    const cleanup = __resetMcpConnectionPoolForTests();
    for (const child of children) child.emit('close', null);
    await cleanup;
  } finally {
    vi.useRealTimers();
  }
});

async function connectAdapter(name, tools) {
  const manager = new MCPManager();
  const connected = manager.connect({ ...config, name });
  const child = children.at(-1);
  await child.initialize(tools);
  await connected;
  const registry = new ToolRegistry().registerAll(buildMcpFlattenedTools(manager));
  return { registry, child };
}

describe('targeted MCP tool adapters', () => {
  const ask = 'mcp__workiq__ask';
  it('reports the ask RPC reply deadline, cancels only that request, and never retries it', async () => {
    const { registry, child } = await connectAdapter('workiq', [{ name: 'ask' }]);
    const input = { question: 'fixture timeout' };
    const call = registry.execute(ask, input).catch(err => err);
    const { id } = child.messages.at(-1);
    await vi.advanceTimersByTimeAsync(120_000);
    const error = await call;
    expect(error.message).toMatch(/RPC call "tools\/call" to "workiq" timed out \(120000ms\).*Server completion is unknown/);
    expect(child.messages.at(-1)).toEqual({
      jsonrpc: '2.0', method: 'notifications/cancelled',
      params: { requestId: id, reason: 'Client reply deadline exceeded' },
    });
    child.reply('tools/call', { late: true });
    expect(vi.getTimerCount()).toBe(0);
    expect(child.kill).not.toHaveBeenCalled();
    expect(child.messages.filter(msg => msg.method === 'tools/call')).toHaveLength(1);
  });

});

describe('MCP client stdio lifecycle', () => {
  it.each(['stdout EOF', 'child close', 'drain timeout'])(
    'drains buffered replies after exit and retires outstanding calls on %s',
    async (finish) => {
      const manager = new MCPManager();
      const connected = manager.connect(config);
      const [child] = children;
      await child.initialize();
      await connected;
      const unanswered = manager.callTool(toolName).catch(err => err);
      const buffered = manager.callTool(toolName).catch(err => err);

      child.emit('exit', 1);
      child.stdin.write.mock.calls.at(-1)[1](brokenPipe());
      expect(() => child.stdin.emit('error', brokenPipe())).not.toThrow();
      child.stdin.emit('close'); // routine closure of the exited process's stdin
      expect(child.stdout.destroy).not.toHaveBeenCalled();
      expect(manager.listTools()).toEqual([]);
      await expect(manager.callTool(toolName)).rejects.toThrow(/not ready/);
      child.reply('tools/call', { buffered: true });
      expect(await buffered).toEqual({ buffered: true });
      expect(child.stdout.destroy).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(2); // unanswered RPC and stdout drain deadline

      if (finish === 'stdout EOF') child.stdout.emit('end');
      else if (finish === 'child close') child.emit('close', 1);
      else vi.advanceTimersByTime(2_000);

      expect((await unanswered).message).toMatch(/code 1/);
      expect(child.stdout.destroy).toHaveBeenCalledTimes(1);
      expect(child.kill).not.toHaveBeenCalled();
      expect(__mcpConnectionPoolSizeForTests()).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(child.messages.filter(msg => msg.method === 'tools/call')).toHaveLength(2);
      expect(spawn).toHaveBeenCalledTimes(1);
    },
  );

  it('retires and terminates the child when stdout reaches EOF before process exit', async () => {
    const manager = new MCPManager();
    const connected = manager.connect(config);
    const [child] = children;
    child.closeOnKill = false;
    await child.initialize();
    await connected;
    const unanswered = manager.callTool(toolName).catch(err => err);
    const answered = manager.callTool(toolName);

    child.reply('tools/call', { final: true });
    child.stdout.emit('end');
    expect(__mcpConnectionPoolSizeForTests()).toBe(0);
    expect(child.kill.mock.calls).toEqual([['SIGTERM']]);
    expect((await unanswered).message).toMatch(/stdout closed/);
    await expect(answered).resolves.toEqual({ final: true });
    await expect(manager.callTool(toolName)).rejects.toThrow(/not ready/);
    expect(child.messages.filter(msg => msg.method === 'tools/call')).toHaveLength(2);
    expect(spawn).toHaveBeenCalledTimes(1);

    child.emit('exit', null, 'SIGTERM');
    child.emit('close', null, 'SIGTERM');
    expect(vi.getTimerCount()).toBe(0);
  });

});
