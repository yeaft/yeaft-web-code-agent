import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ctx from '../../../agent/context.js';
import { AdapterRouter } from '../../../agent/yeaft/llm/router.js';
import { loadConfig } from '../../../agent/yeaft/config.js';
import { getLlmConfig, getPluginConfig, updatePluginConfig } from '../../../agent/yeaft/config-api.js';
import { createYeaftStatusCache } from '../../../agent/yeaft/status-cache.js';
import { flushAllAgentPerfTraces } from '../../../agent/yeaft/perf-trace.js';
import { closeConversationHistoryIndexes } from '../../../agent/yeaft/conversation/history-index.js';
import { __testHooks, __testResetVpState, __testSetSession, refreshLiveSessionCatalog, resetYeaftSession } from '../../../agent/yeaft/web-bridge.js';
import { _resetAgentRegistry } from '../../../agent/yeaft/tools/agent.js';
import { loadSessionConfig, resolveSessionConfig, saveSessionConfig } from '../../../agent/yeaft/sessions/session-config.js';
import { createSession } from '../../../agent/yeaft/sessions/session-store.js';
import { sessionsRoot } from '../../../agent/yeaft/sessions/session-crud.js';
import { SkillChangeProbe } from '../../../agent/yeaft/skill-change-probe.js';
import { SkillManager } from '../../../agent/yeaft/skills.js';
import { NullTrace } from '../../../agent/yeaft/debug-trace.js';

const roots = [];
const originalConfig = ctx.CONFIG;

function tempRoot(prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

function makeDir() {
  return tempRoot('yeaft-session-config-');
}

afterEach(async () => {
  flushAllAgentPerfTraces();
  await __testResetVpState();
  __testHooks.resetRuntimeFactoriesForTest();
  await closeConversationHistoryIndexes();
  ctx.CONFIG = originalConfig;
  __testSetSession(null);
  _resetAgentRegistry();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

it('probes layered skills off-thread without installing stale data or reloading unchanged skills', async () => {
  const user = makeDir(), project = makeDir();
  const write = (dir, body) => writeFileSync(join(dir, 'test.md'), '---\nname: test\ndescription: test\n---\n' + body);
  write(user, 'base'); write(project, 'override');
  const manager = new SkillManager([user, project], { tierByDir: { [user]: 'user', [project]: 'project' } });
  manager.load();
  const load = vi.spyOn(manager, 'load');
  const probe = new SkillChangeProbe();
  try {
    expect(await probe.changed(manager)).toBe(false);
    write(user, 'shadowed');
    expect(await probe.changed(manager)).toBe(false);
    write(project, 'modified');
    expect(await probe.changed(manager)).toBe(true);
    expect(load).not.toHaveBeenCalled();
    expect(manager.get('test').content).toContain('override');
    manager.load();
    expect(await probe.changed(manager)).toBe(false);
    rmSync(join(project, 'test.md'));
    expect(await probe.changed(manager)).toBe(true);
    const pending = probe.changed(manager);
    probe.stop();
    expect(await pending).toBe(false);
  } finally { probe.stop(); }
});

describe('Yeaft session-scoped model config', () => {
  it('keeps High from disk to wire for a qualified Chat alias missing from the local model catalog', async () => {
    const root = makeDir(), sessionId = 'stale-catalog';
    // Same-name rows are supported. The qualified Chat fallback can be the second row.
    const providers = [
      { name: 'proxy', protocol: 'openai-responses', baseUrl: 'https://responses.invalid/v1', apiKey: 'fixture', models: ['listed-responses'] },
      { name: 'proxy', protocol: 'chat-completions', baseUrl: 'https://chat.invalid/v1', apiKey: 'fixture', models: ['listed-chat'] },
    ];
    const config = { providers, adapter: 'openai-responses', availableModels: [], model: 'listed' };
    const selection = { model: 'proxy/unlisted-alias', modelEffort: 'high' };
    createSession(sessionsRoot(root), { id: sessionId, roster: ['omni'] }).close();
    expect(saveSessionConfig(root, sessionId, selection, config)).toEqual(selection);
    const resolved = resolveSessionConfig(config, loadSessionConfig(root, sessionId, config));
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }));
    try {
      await new AdapterRouter({ providers }).call({ model: resolved.model, effort: resolved.modelEffort, effortSource: 'user', messages: [{ role: 'user', content: 'Hi' }] });
      expect(String(fetch.mock.calls[0][0])).toBe('https://chat.invalid/v1/chat/completions');
      expect(JSON.parse(fetch.mock.calls[0][1].body)).toMatchObject({ model: 'unlisted-alias', reasoning_effort: 'high' });
      // A listed model on the first row still uses Responses, even with a stale public catalog.
      expect(resolveSessionConfig(config, { ...selection, model: 'proxy/listed-responses' }).modelEffort).toBe('high');
    } finally { fetch.mockRestore(); }
  });

  it('fails closed for an invalid config.json root and preserves every bad file', () => {
    const root = makeDir();
    const configPath = join(root, 'config.json');
    for (const invalidRoot of ['{"plugins":{"tools":["FileRead"]}', '[]']) {
      writeFileSync(configPath, invalidRoot);

      expect(loadConfig({ dir: root })).toMatchObject({
        plugins: { tools: [], skills: [], mcpServers: [] },
        pluginConfigError: expect.stringContaining('config.json is invalid'),
      });
      expect(getPluginConfig(root)).toMatchObject({ error: expect.stringContaining('Failed to read plugin config') });
      expect(updatePluginConfig({ tools: ['Bash'] }, root)).toMatchObject({
        error: expect.stringContaining('Failed to read plugin config'),
      });
      expect(readFileSync(configPath, 'utf8')).toBe(invalidRoot);
    }
  });

  it('refreshes endpoint and key on a natural config read without publishing an unchanged model list', async () => {
    const root = makeDir();
    const path = join(root, 'config.json');
    const write = (host, key) => writeFileSync(path, JSON.stringify({ providers: [{
      name: 'sandbox', protocol: 'openai-chat-completions', baseUrl: `https://${host}.invalid/v1`, apiKey: key, models: ['same'],
    }] }));
    write('old', 'old-fixture');
    const initial = loadConfig({ dir: root });
    const adapter = new AdapterRouter({ providers: initial.providers });
    ctx.CONFIG = { yeaftDir: root };
    __testSetSession({ yeaftDir: root, config: initial, adapter, trace: new NullTrace() });
    const emit = vi.fn();
    const watch = () => { throw Object.assign(new Error('No file notifications'), { code: 'ENOSYS' }); };
    const cache = createYeaftStatusCache({ getYeaftDir: () => root, emit, watch });
    let applied;
    cache.start({ onRead: config => { applied = refreshLiveSessionCatalog(config); } });
    await applied;
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }));
    try {
      write('new', 'new-fixture');
      const onReadConfig = vi.fn();
      getLlmConfig(root, { onReadConfig });
      cache.refresh({ reason: 'llm_config_read', refreshRuntime: true, jsonConfig: onReadConfig.mock.lastCall[0] });
      await applied;
      await adapter.call({ model: 'sandbox/same', messages: [{ role: 'user', content: 'Hi' }] });
      expect(String(fetch.mock.calls[0][0])).toBe('https://new.invalid/v1/chat/completions');
      expect(new Headers(fetch.mock.calls[0][1].headers).get('authorization')).toBe('Bearer new-fixture');
      expect(emit).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(emit.mock.calls)).not.toMatch(/old-fixture|new-fixture|\.invalid/);
    } finally {
      cache.stop();
      fetch.mockRestore();
    }
  });

  it('does not reopen tools on a retired runtime when a same-catalog edit races with reset', async () => {
    const root = makeDir();
    const path = join(root, 'config.json');
    const write = (tools) => writeFileSync(path, JSON.stringify({
      providers: [{ name: 'sandbox', apiKey: 'fixture', models: ['same'] }],
      ...(tools && { plugins: { tools } }),
    }));
    write();
    ctx.CONFIG = { yeaftDir: root };
    const makeSession = config => ({ yeaftDir: root, config, status: {}, shutdown: vi.fn(async () => {}),
      adapter: { refreshProviders: vi.fn() }, trace: new NullTrace() });
    const old = makeSession(loadConfig({ dir: root }));
    let releaseTeardown;
    let onDisconnect;
    const disconnectStarted = new Promise(resolve => { onDisconnect = resolve; });
    const disconnectGate = new Promise(resolve => { releaseTeardown = resolve; });
    const managers = [];
    const skills = { size: 0, list: () => [] };
    let replacement;
    __testHooks.setRuntimeFactoriesForTest({
      createSkillManager: () => skills,
      loadMcpConfig: () => ({ servers: [{ name: 'fixture', command: 'never-spawned' }] }),
      createMcpManager: () => {
        const first = managers.length === 0;
        const manager = { connectAll: vi.fn(async () => ({ connected: ['fixture'], failed: [] })),
          disconnectAll: vi.fn(async () => {
            if (first) { onDisconnect(); await disconnectGate; }
          }), getTools: () => [], getStatus: () => ({}) };
        managers.push(manager);
        return manager;
      },
      loadSession: async options => {
        const config = loadConfig({ dir: root });
        options.onConfigLoaded?.(config);
        replacement = makeSession(config);
        return replacement;
      },
    });
    __testSetSession(old);
    await __testHooks.scheduleBaseRuntimeLoadForTest();
    const reset = resetYeaftSession();
    let hot;
    try {
      await disconnectStarted;
      write(['Bash']);
      const emit = vi.fn();
      let read;
      const cache = createYeaftStatusCache({ getYeaftDir: () => root, emit, watch: () => { throw new Error('disabled'); } });
      // Simulate a publication after reset begins without changing models.
      cache.observeConfig(old.config);
      cache.start({ onRead: config => { read = refreshLiveSessionCatalog(config); } });
      hot = read;
      await new Promise(resolve => setImmediate(resolve));
      expect(__testHooks.runtimeLifecycleSnapshotForTest().ownerSession).toBeNull();
      cache.stop();
    } finally {
      releaseTeardown();
      await Promise.all([reset, hot]);
    }
    await __testHooks.scheduleBaseRuntimeLoadForTest();
    expect(managers).toHaveLength(2);
    expect(old.adapter.refreshProviders).not.toHaveBeenCalled();
    expect(__testHooks.runtimeLifecycleSnapshotForTest().ownerSession).toBe(replacement);
    expect(replacement.config.plugins.tools).toEqual(['Bash']);
    expect(managers[0].disconnectAll).toHaveBeenCalledTimes(1);
  });

});
