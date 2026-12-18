// Sub-agent model, effort, scene, designer persona, and machine-oriented prompt protocol.

import { describe, it, expect, beforeEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { _resetPersonaCache } from '../../../agent/yeaft/personas.js';
import { STATUS } from '../../../agent/yeaft/sub-agent/status.js';
import { _resetNotifications } from '../../../agent/yeaft/sub-agent/notifications.js';
import agentTool, { _resetAgentRegistry, getAgentRegistry } from '../../../agent/yeaft/tools/agent.js';
import sendMessage from '../../../agent/yeaft/tools/send-message.js';
import waitAgent from '../../../agent/yeaft/tools/wait-agent.js';
import listAgents from '../../../agent/yeaft/tools/list-agents.js';
import closeAgent from '../../../agent/yeaft/tools/close-agent.js';
import { TaskManager } from '../../../agent/yeaft/tasks/manager.js';
import { ToolRegistry } from '../../../agent/yeaft/tools/registry.js';
import { defineTool } from '../../../agent/yeaft/tools/types.js';
import { NullTrace } from '../../../agent/yeaft/debug-trace.js';
import { AdapterRouter } from '../../../agent/yeaft/llm/router.js';
function mkCatalogConfig(overrides = {}) {
  return {
    model: 'anthropic/claude-sonnet-4.6',
    primaryModel: 'anthropic/claude-sonnet-4.6',
    fastModel: 'openai/gpt-5.4-mini',
    maxOutputTokens: 4096,
    language: 'en',
    _readOnly: true,
    availableModels: [
      {
        id: 'claude-sonnet-4.6',
        ref: 'anthropic/claude-sonnet-4.6',
        provider: 'anthropic',
        protocol: 'anthropic',
        supportsEffort: true,
        effortOptions: ['medium', 'xhigh', 'max'],
        effortProtocol: 'anthropic-adaptive',
        contextWindow: 200000,
        maxOutput: 16384,
      },
      {
        id: 'gpt-5.4',
        ref: 'openai/gpt-5.4',
        provider: 'openai',
        protocol: 'openai-responses',
        supportsEffort: true,
        effortOptions: ['medium', 'xhigh', 'max', 'ultra'],
        effortProtocol: 'openai-reasoning',
        contextWindow: 400000,
        maxOutput: 32768,
      },
      {
        id: 'gpt-5.4-mini',
        ref: 'openai/gpt-5.4-mini',
        provider: 'openai',
        protocol: 'openai-responses',
        supportsEffort: true,
        effortOptions: ['medium', 'xhigh'],
        effortProtocol: 'openai-reasoning',
        contextWindow: 200000,
        maxOutput: 16384,
      },
      {
        id: 'gemini-3.8-flash',
        ref: 'google/gemini-3.8-flash',
        provider: 'google',
        protocol: 'gemini',
        supportsEffort: true,
        effortOptions: ['low', 'medium', 'high'],
        effortProtocol: 'gemini',
        contextWindow: 200000,
        maxOutput: 8192,
      },
      {
        id: 'plain-no-effort',
        ref: 'proxy/plain-no-effort',
        provider: 'proxy',
        protocol: 'openai-responses',
        supportsEffort: false,
        effortOptions: [],
        contextWindow: 64000,
        maxOutput: 4096,
      },
    ],
    ...overrides,
  };
}

function mkParentRegistry() {
  const reg = new ToolRegistry();
  const readTool = defineTool({ name: 'FileRead', aliases: ['Read'], description: 'read', parameters: { type: 'object', properties: {} }, isReadOnly: () => true, execute: async () => 'ok' });
  const gitTool = defineTool({ name: 'GitRead', description: 'git', parameters: { type: 'object', properties: {} }, isReadOnly: () => true, execute: async () => 'ok' });
  const grepTool = defineTool({ name: 'Grep', description: 'grep', parameters: { type: 'object', properties: {} }, isReadOnly: () => true, execute: async () => 'ok' });
  const globTool = defineTool({ name: 'Glob', description: 'glob', parameters: { type: 'object', properties: {} }, isReadOnly: () => true, execute: async () => 'ok' });
  const listTool = defineTool({ name: 'ListDir', description: 'ls', parameters: { type: 'object', properties: {} }, isReadOnly: () => true, execute: async () => 'ok' });
  const webSearch = defineTool({ name: 'WebSearch', description: 'search', parameters: { type: 'object', properties: {} }, isReadOnly: () => true, execute: async () => 'ok' });
  const webFetch = defineTool({ name: 'WebFetch', description: 'fetch', parameters: { type: 'object', properties: {} }, isReadOnly: () => true, execute: async () => 'ok' });
  const writeTool = defineTool({ name: 'FileWrite', description: 'write', parameters: { type: 'object', properties: {} }, execute: async () => 'ok' });
  const bashTool = defineTool({ name: 'Bash', description: 'bash', parameters: { type: 'object', properties: {} }, execute: async () => 'ok' });
  reg.registerAll([readTool, gitTool, grepTool, globTool, listTool, webSearch, webFetch, writeTool, bashTool, agentTool, waitAgent, listAgents, closeAgent]);
  return reg;
}

describe('sub-agent model, effort, scene, and machine protocol', () => {
  beforeEach(() => {
    _resetPersonaCache();
    _resetAgentRegistry();
    _resetNotifications();
    vi.restoreAllMocks();
  });

  it('settles each child reply to the submitting callback, including consumed usage from a failed follow-up', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yeaft-sub-agent-usage-'));
    const missionUsage = vi.fn();
    const followUpUsage = vi.fn();
    let requests = 0;
    const adapter = {
      async *stream() {
        requests++;
        if (requests === 1) {
          yield { type: 'usage', inputTokens: 2, outputTokens: 3, cacheReadTokens: 8 };
          yield { type: 'text_delta', text: 'done' };
          yield { type: 'stop', stopReason: 'end_turn' };
        } else {
          yield { type: 'usage', inputTokens: 14, outputTokens: 4, cacheReadTokens: 8, cacheTokensAreIncludedInInput: true };
          const error = new Error('permanent fixture failure');
          error.replayUnsafe = true;
          throw error;
        }
      },
    };
    const ctx = { sessionId: 'usage-test', threadId: 'main', currentVpId: 'tester',
      parentEngineDeps: { adapter, config: mkCatalogConfig(), trace: new NullTrace(), yeaftDir: dir, subAgentLogDir: dir } };
    let child;
    try {
      const spawn = JSON.parse(await agentTool.execute({ name: 'usage-test', mission: 'first request' },
        { ...ctx, onSubAgentUsage: missionUsage }));
      child = getAgentRegistry().get(spawn.agentId);
      await vi.waitFor(() => expect(child?.status).toBe(STATUS.IDLE));
      expect(missionUsage.mock.calls).toEqual([[`${child.id}:1`, { inputTokens: 10, outputTokens: 3 }]]);
      await sendMessage.execute({ agent_id: child.id, message: 'follow-up' }, { ...ctx, onSubAgentUsage: followUpUsage });
      await child.driverPromise;
      expect(child.status).toBe(STATUS.FAILED);
      expect(missionUsage).toHaveBeenCalledTimes(1);
      expect(followUpUsage.mock.calls).toEqual([[`${child.id}:2`, { inputTokens: 14, outputTokens: 4 }]]);
    } finally {
      if (child) await closeAgent.execute({ agent_id: child.id }, ctx);
      await child?.driverPromise;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('dispatches a scene-mapped child to its exact provider despite slash IDs and caches, then persists the wire effort', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yeaft-sub-agent-task-route-'));
    const events = [];
    const taskManager = new TaskManager({ yeaftDir: dir, onEvent: event => events.push(event) });
    const model = 'openai/gpt-5.4';
    const config = mkCatalogConfig({ subAgentSceneModels: { frontend: model } });
    const adapter = new AdapterRouter({ providers: [
      { name: 'proxy', protocol: 'openai-chat-completions', baseUrl: 'https://proxy.invalid/v1',
        apiKey: 'fixture', models: [model] },
      { name: 'openai', protocol: 'openai-responses', baseUrl: 'https://alternate.invalid/v1',
        apiKey: 'fixture', models: ['gpt-5.4-mini'] },
      { name: 'openai', protocol: 'openai-responses', baseUrl: 'https://openai.invalid/v1',
        apiKey: 'fixture', models: ['gpt-5.4'] },
    ] });
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    let captureDispatch;
    const dispatched = new Promise(resolve => { captureDispatch = resolve; });
    const urls = [];
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      urls.push(String(url));
      if (urls.length > 1) {
        captureDispatch(JSON.parse(init.body));
        await gate;
      }
      return new Response([
        'data: {"type":"response.output_text.delta","delta":"status: done"}',
        'data: {"type":"response.completed","response":{"id":"resp_1","status":"completed"}}',
        '', '',
      ].join('\n\n'), { headers: { 'content-type': 'text/event-stream' } });
    }));
    let child;
    try {
      expect(adapter.getProtocolForModel(model)).toBe('openai-responses');
      expect(adapter.getProviderForModel(model).baseUrl).toBe('https://openai.invalid/v1');
      expect(adapter.getProviderForModel(`proxy/${model}`).name).toBe('proxy');
      for await (const _event of adapter.stream({ model: 'gpt-5.4-mini', messages: [] })) { /* warm adapter cache */ }
      const spawn = JSON.parse(await agentTool.execute({
        name: 'route-test', mission: 'Check route', scene: 'frontend', model: config.model,
      }, {
        sessionId: 's', sceneId: 'software', currentVpId: 'omni', taskManager,
        parentEngineDeps: { adapter, config, trace: new NullTrace(), taskManager,
          yeaftDir: dir, subAgentLogDir: dir, parentToolRegistry: mkParentRegistry() },
      }));
      expect(spawn.success).toBe(true);
      child = getAgentRegistry().get(spawn.agentId);
      expect(events[0]).toMatchObject({ event: 'started', task: {
        source: { sceneId: 'software' }, subAgentRoute: { model, sceneId: 'frontend' },
      } });
      expect(events[0].task.subAgentRoute).not.toHaveProperty('effort');
      expect(await dispatched).toMatchObject({ model: 'gpt-5.4', reasoning: { effort: 'medium' } });
      expect(urls).toEqual(['https://alternate.invalid/v1/responses', 'https://openai.invalid/v1/responses']);
      const route = { model, effort: 'medium', sceneId: 'frontend' };
      expect(events.some(event => event.event === 'updated' && event.task.subAgentRoute?.effort === 'medium')).toBe(true);
      expect(taskManager.listActiveTasks('s')[0].subAgentRoute).toEqual(route);
      expect(taskManager.store.readTask('s', spawn.taskId).subAgentRoute).toEqual(route);
      release();
      await child.driverPromise;
      expect(events.find(event => event.event === 'completed')).toMatchObject({ event: 'completed', task: { status: 'succeeded', subAgentRoute: route } });
      expect(new TaskManager({ yeaftDir: dir }).getTask('s', spawn.taskId).subAgentRoute).toEqual(route);
    } finally {
      release();
      await child?.driverPromise;
      vi.unstubAllGlobals();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

});
