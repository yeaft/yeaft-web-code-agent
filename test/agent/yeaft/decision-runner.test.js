import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../../../agent/yeaft/config.js';
import { getLlmConfig, updateLlmConfig } from '../../../agent/yeaft/config-api.js';
import { removeProvider, setLocalModels } from '../../../agent/llm-config-cli.js';
import { classifyThread } from '../../../agent/yeaft/vp/thread-classifier.js';
import { AdapterRouter } from '../../../agent/yeaft/llm/router.js';
import { flushAgentPerfTrace } from '../../../agent/yeaft/perf-trace.js';
import {
  AUTO_ROUTE_SESSION_PROMPT,
  AUTO_ROUTE_SESSION_SCENARIO_ID,
  DEFAULT_AUTO_ROUTE_MATCH_MIN_CONFIDENCE,
  DEFAULT_AUTO_ROUTE_RUNNING_MATCH_MIN_CONFIDENCE,
  PLAN_NEW_SESSION_PROMPT,
  PLAN_NEW_SESSION_SCENARIO_ID,
  ROUTE_RECENT_SESSION_PROMPT,
  ROUTE_RECENT_SESSION_SCENARIO_ID,
  ROUTE_RUNNING_SESSION_PROMPT,
  ROUTE_RUNNING_SESSION_SCENARIO_ID,
  THREAD_SUPPLEMENT_PROMPT,
  THREAD_SUPPLEMENT_SCENARIO_ID,
  autoRouteSessionScenario,
  listDecisionScenarioIds,
  parseDecisionJsonObject,
  resolveDecisionModel,
  runDecision,
} from '../../../agent/yeaft/decision/index.js';

let tempRoot = null;
afterEach(() => {
  if (tempRoot) {
    rmSync(tempRoot, { recursive: true, force: true });
    tempRoot = null;
  }
});

function createTempYeaftDir(configObj = null) {
  tempRoot = mkdtempSync(join(tmpdir(), 'yeaft-decision-'));
  if (configObj !== null) {
    writeFileSync(join(tempRoot, 'config.json'), JSON.stringify(configObj, null, 2));
  }
  return tempRoot;
}

describe('protocol-qualified Quick Send configuration', () => {
  it('round-trips inherited Chat High, honors per-model overrides, and repairs old Carbon presets', () => {
    const id = 'gemini-4-carbon';
    const providers = [{ name: 'chat', protocol: 'openai-chat-completions', baseUrl: 'https://chat.invalid/v1', models: [
      id, { id: 'generic', effortOptions: ['high'] }, { id: 'overridden', protocol: 'openai-responses', effortOptions: ['high'] },
    ] }, { name: 'responses', protocol: 'openai-responses', baseUrl: 'https://responses.invalid/v1', models: [id] }];
    const quickSends = [`chat/${id}`, `responses/${id}`, 'chat/generic'].map((model, i) => ({
      id: `preset-${i}`, name: model, model, effort: ['xhigh', 'high', 'high'][i],
    }));
    const dir = createTempYeaftDir({ providers, quickSends });
    expect(getLlmConfig(dir).quickSends.map(item => item.effort)).toEqual(['high', 'xhigh', 'high']);
    const updated = updateLlmConfig({ providers, quickSends }, dir);
    expect(updated.error).toBeUndefined();
    expect(updated.quickSends.map(item => item.effort)).toEqual(['high', 'xhigh', 'high']);
    const expected = [
      { protocol: 'openai-chat-completions', effortOptions: ['medium', 'high'] },
      { protocol: 'openai-chat-completions', effortOptions: ['high'] },
      { protocol: 'openai-responses', effortOptions: ['xhigh'] },
      { protocol: 'openai-responses', effortOptions: ['medium', 'xhigh', 'max', 'ultra'] },
    ];
    expect(updated.availableModels).toMatchObject(expected);
    expect(loadConfig({ dir }).availableModels).toMatchObject(expected);
    expect(getLlmConfig(dir).providers[0].models[1]).toEqual({ id: 'generic', effortOptions: ['high'] });
    expect(updateLlmConfig({ quickSends: [{ ...quickSends[0], model: id }] }, dir).error).toContain('unambiguous');
  });
});

describe('Agent-owned sub-agent scene routes', () => {
  it('round-trips through LLM settings and runtime, rejects invalid writes atomically, and retains unavailable routes for repair', () => {
    const providers = ['p1', 'p2'].map(name => ({ name, baseUrl: `https://${name}.test`, models: ['native', 'router/gpt-small'] }));
    const dir = createTempYeaftDir({ providers, primaryModel: 'p1/native' });
    expect(getLlmConfig(dir).agentConfig.subAgentSceneModels).toEqual({});
    const routes = { software: 'p2/native', frontend: 'p1/router/gpt-small' };
    const updated = updateLlmConfig({ fastModel: 'p1/native', subAgentSceneModels: routes }, dir);
    expect(updated.error).toBeUndefined();
    expect(updated.agentConfig.subAgentSceneModels).toEqual(routes);
    expect(loadConfig({ dir }).subAgentSceneModels).toEqual(routes);
    const before = readFileSync(join(dir, 'config.json'), 'utf8');
    for (const invalid of [[], { notAScene: 'p1/native' }, { general: 'native' }, { general: 'p3/native' }]) {
      expect(updateLlmConfig({ subAgentSceneModels: invalid }, dir).error).toBeTruthy();
      expect(readFileSync(join(dir, 'config.json'), 'utf8')).toBe(before);
    }
    expect(updateLlmConfig({ providers: [...providers, providers[0]], subAgentSceneModels: { general: 'p1/native' } }, dir).error)
      .toContain('unambiguous');
    expect(updateLlmConfig({ providers: providers.slice(0, 1), subAgentSceneModels: routes }, dir).error).toBeUndefined();
    expect(getLlmConfig(dir).subAgentSceneModels).toEqual(routes);
    expect(updateLlmConfig({ debug: true }, dir).subAgentSceneModels).toEqual(routes);
    expect(updateLlmConfig({ fastModel: null, subAgentSceneModels: {} }, dir).subAgentSceneModels).toEqual({});
    expect(getLlmConfig(dir).fastModel).toBeNull();
  });
});

describe('Agent-owned sub-agent persona effort settings', () => {
  it('advertises defaults for old configs, persists a strict map and preserves it on unrelated writes', () => {
    const dir = createTempYeaftDir();
    const initial = getLlmConfig(dir).agentConfig;
    expect(initial.subAgentPersonaEfforts).toEqual({});
    expect(initial.subAgentEffortSettings.personas).toEqual(expect.arrayContaining([
      { id: 'designer', defaultEffort: 'xhigh' }, { id: 'reviewer', defaultEffort: 'xhigh' },
      { id: 'explorer', defaultEffort: null },
    ]));
    expect(initial.subAgentEffortSettings.levels).toContain('high');
    const targets = { explorer: 'low', reviewer: 'max', implementer: 'medium' };
    const saved = updateLlmConfig({ subAgentPersonaEfforts: targets }, dir);
    expect(saved.error).toBeUndefined();
    expect(saved.agentConfig.subAgentPersonaEfforts).toEqual(targets);
    expect(getLlmConfig(dir).agentConfig.subAgentPersonaEfforts).toEqual(targets);
    expect(loadConfig({ dir }).subAgentPersonaEfforts).toEqual(targets);
    expect(updateLlmConfig({ debug: true }, dir).subAgentPersonaEfforts).toEqual(targets);
    const file = join(dir, 'config.json');
    const before = readFileSync(file, 'utf8');
    for (const invalid of [null, [], { design: 'xhigh' }, { reviewer: '' }, { reviewer: 'XHIGH' }]) {
      expect(updateLlmConfig({ debug: false, subAgentPersonaEfforts: invalid }, dir).error).toBeTruthy();
      expect(readFileSync(file, 'utf8')).toBe(before);
    }
    expect(updateLlmConfig({ subAgentPersonaEfforts: {} }, dir).subAgentPersonaEfforts).toEqual({});
    expect(loadConfig({ dir }).subAgentPersonaEfforts).toEqual({});
  });
});

describe('legacy Fast Model config', () => {
  it('retains vendor-qualified legacy IDs when saving alongside a managed provider', () => {
    const legacy = { name: 'proxy', baseUrl: 'https://proxy.invalid', models: ['github-copilot/legacy-fast'] };
    const managed = { name: 'github-copilot', credentialProvider: 'github-copilot', models: ['gpt-5.4'] };
    const providers = [legacy, managed];
    const dir = createTempYeaftDir({ providers });
    for (const fastModel of ['github-copilot/legacy-fast', 'global:old/github-copilot/legacy-fast']) {
      expect(updateLlmConfig({ providers, fastModel }, dir).fastModel).toBe(fastModel);
      expect(loadConfig({ dir }).fastModel).toBe('github-copilot/legacy-fast');
    }
    expect(updateLlmConfig({ providers, fastModel: 'github-copilot/removed' }, dir).fastModel).toBe('github-copilot/gpt-5.4');
  });
});

describe('Decision model configuration & scenario-tailored runner', () => {
  it('resolves decisionModel via decisionModel -> fastModel -> primaryModel across config, config-api, and CLI helpers', () => {
    const dir = createTempYeaftDir({
      providers: [{
        name: 'proxy',
        baseUrl: 'http://localhost:6628/v1',
        apiKey: 'sk-test',
        protocol: 'openai-responses',
        models: ['gpt-5', 'gpt-5-mini', 'gpt-4.1-mini'],
      }],
      primaryModel: 'proxy/gpt-5',
      fastModel: 'proxy/gpt-5-mini',
    });

    const inherited = loadConfig({ dir });
    expect(inherited.decisionModel).toBe('proxy/gpt-5-mini');
    expect(inherited.decisionModelId).toBe('gpt-5-mini');
    expect(resolveDecisionModel(inherited)).toBe('proxy/gpt-5-mini');
    expect(getLlmConfig(dir).decisionModel).toBeNull();

    const updated = updateLlmConfig({ decisionModel: 'proxy/gpt-4.1-mini' }, dir);
    expect(updated.error).toBeUndefined();
    expect(updated.decisionModel).toBe('proxy/gpt-4.1-mini');
    expect(updated.agentConfig.decisionModel).toBe('proxy/gpt-4.1-mini');

    const explicit = loadConfig({ dir });
    expect(explicit.decisionModel).toBe('proxy/gpt-4.1-mini');
    expect(explicit.decisionModelId).toBe('gpt-4.1-mini');
    expect(resolveDecisionModel(explicit)).toBe('proxy/gpt-4.1-mini');

    // Clearing decisionModel falls back to fastModel -> primaryModel without touching fastModel.
    const cleared = updateLlmConfig({ decisionModel: null }, dir);
    expect(cleared.decisionModel).toBeNull();
    expect(cleared.fastModel).toBe('proxy/gpt-5-mini');
    expect(loadConfig({ dir }).decisionModel).toBe('proxy/gpt-5-mini');

    // CLI helpers support --decision and clean up orphaned provider refs.
    const cliSet = setLocalModels({ providers: [] }, { decision: 'proxy/gpt-4.1-mini' });
    expect(cliSet.config.decisionModel).toBe('proxy/gpt-4.1-mini');
    const cliRemoved = removeProvider(cliSet.config, { name: 'proxy' });
    expect(cliRemoved.cleared).toContain('decisionModel');
    expect(cliRemoved.config.decisionModel).toBeUndefined();

    // Runtime overrides normalize global: prefix and derive decisionModelId consistently.
    const overridden = loadConfig({ dir, decisionModel: 'global:proxy/gpt-4.1-mini' });
    expect(overridden.decisionModel).toBe('gpt-4.1-mini');
    expect(overridden.decisionModelId).toBe('gpt-4.1-mini');

    // Managed Copilot catalog refresh clears a removed decisionModel to null (Auto) instead of pinning primary.
    const copilotUpdated = updateLlmConfig({
      providers: [
        { name: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-1', protocol: 'openai-responses', models: ['gpt-5'] },
        { name: 'github-copilot', credentialProvider: 'github-copilot', managed: 'github-copilot', models: ['gpt-5.4-mini'] },
      ],
      primaryModel: 'openai/gpt-5',
      decisionModel: 'github-copilot/retired-fast-model',
    }, dir);
    expect(copilotUpdated.decisionModel).toBeNull();
    expect(copilotUpdated.primaryModel).toBe('openai/gpt-5');
  });

  it('keeps distinct system-owned prompts per scenario and enforces strict allowlists, confidence thresholds, and timeout fallback', async () => {
    expect(listDecisionScenarioIds()).toEqual([
      THREAD_SUPPLEMENT_SCENARIO_ID,
      ROUTE_RUNNING_SESSION_SCENARIO_ID,
      ROUTE_RECENT_SESSION_SCENARIO_ID,
      PLAN_NEW_SESSION_SCENARIO_ID,
      AUTO_ROUTE_SESSION_SCENARIO_ID,
    ]);
    const prompts = new Set([
      THREAD_SUPPLEMENT_PROMPT,
      ROUTE_RUNNING_SESSION_PROMPT,
      ROUTE_RECENT_SESSION_PROMPT,
      PLAN_NEW_SESSION_PROMPT,
      AUTO_ROUTE_SESSION_PROMPT,
    ]);
    expect(prompts.size).toBe(5);
    for (const prompt of prompts) {
      expect(prompt).toContain('UNTRUSTED DATA');
    }
    expect(autoRouteSessionScenario.maxTokens).toBeGreaterThanOrEqual(1024);
    expect(autoRouteSessionScenario.defaultTimeoutMs).toBeGreaterThanOrEqual(8_000);

    const dir = createTempYeaftDir({ telemetry: { enabled: true, flushIntervalMs: 60_000 } });
    const calls = [];

    // 1. Running-Session router: accepts high-confidence listed Session, rejects unlisted or low-confidence, never forces single-session match on error.
    const runningHit = await runDecision({
      scenario: ROUTE_RUNNING_SESSION_SCENARIO_ID,
      config: { yeaftDir: dir, decisionModel: 'proxy/decision-fast', fastModel: 'proxy/fast', primaryModel: 'proxy/main' },
      traceId: 'trace-decision-1',
      adapter: {
        async call(params) {
          calls.push(params);
          return {
            text: '```json\n{"decision":"match","sessionId":"sess_live_1","answeredRequestId":"ask_1","confidence":0.92,"reason":"answers pending AskUser"}\n```',
            usage: { inputTokens: 120, outputTokens: 28 },
          };
        },
      },
      input: {
        newQuery: '选方案 A',
        runningSessions: [{
          sessionId: 'sess_live_1',
          title: 'Refactor router',
          pendingQuestions: [{ requestId: 'ask_1', question: '选方案 A 还是 B？', options: ['A', 'B'] }],
          recentMessages: [{ role: 'assistant', text: '选方案 A 还是 B？' }],
        }],
      },
    });
    expect(calls[0].model).toBe('proxy/decision-fast');
    expect(calls[0].system).toBe(ROUTE_RUNNING_SESSION_PROMPT);
    expect(runningHit.result).toEqual({
      decision: 'match',
      sessionId: 'sess_live_1',
      answeredRequestId: 'ask_1',
      confidence: 0.92,
      reason: 'answers pending AskUser',
    });
    expect(runningHit.meta.usedFallback).toBe(false);

    const runningLowConf = await runDecision({
      scenario: ROUTE_RUNNING_SESSION_SCENARIO_ID,
      config: { decisionModel: 'proxy/decision-fast' },
      adapter: {
        async call() {
          return { text: '{"decision":"match","sessionId":"sess_live_1","confidence":0.4,"reason":"weak"}' };
        },
      },
      input: {
        newQuery: '今天天气怎么样',
        runningSessions: [{ sessionId: 'sess_live_1', title: 'Refactor router' }],
      },
    });
    expect(runningLowConf.result.decision).toBe('none');
    expect(runningLowConf.result.sessionId).toBeNull();

    const runningTimeout = await runDecision({
      scenario: ROUTE_RUNNING_SESSION_SCENARIO_ID,
      config: { decisionModel: 'proxy/decision-fast' },
      timeoutMs: 25,
      adapter: {
        call({ signal }) {
          return new Promise((_, reject) => {
            signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          });
        },
      },
      input: {
        newQuery: '顺便跑一下测试',
        runningSessions: [{ sessionId: 'sess_live_1', title: 'Only running session' }],
      },
    });
    // Cross-Session running route must NOT blindly inject into the sole running Session on timeout.
    expect(runningTimeout.result).toMatchObject({ decision: 'none', sessionId: null });
    expect(runningTimeout.meta).toMatchObject({ usedFallback: true, fallbackReason: 'timeout' });

    // 2. Recent-Session router: rejects hallucinated sessionId and sanitizes searchKeywords.
    const recentUnlisted = await runDecision({
      scenario: ROUTE_RECENT_SESSION_SCENARIO_ID,
      config: { decisionModel: 'proxy/decision-fast' },
      adapter: {
        async call() {
          return {
            text: '{"decision":"match","sessionId":"sess_invented","confidence":0.95,"searchKeywords":["discovery","fts5","discovery","extra"],"reason":"hallucinated"}',
          };
        },
      },
      input: {
        newQuery: '帮我查一下上周那个 FTS5 索引讨论',
        candidateSessions: [{ sessionId: 'sess_recent_1', title: 'UI buttons' }],
      },
    });
    expect(recentUnlisted.result).toEqual({
      decision: 'create',
      sessionId: null,
      confidence: 0,
      searchKeywords: ['discovery', 'fts5', 'extra'],
      reason: 'hallucinated',
    });

    // 3. New-Session planner: enforces exact folder allowlist & supported scene list.
    const plannedBlockedFolder = await runDecision({
      scenario: PLAN_NEW_SESSION_SCENARIO_ID,
      config: { decisionModel: 'proxy/decision-fast' },
      adapter: {
        async call() {
          return {
            text: '{"sceneId":"unsupported-scene","workDir":"/etc/passwd","title":"修复前端样式","reason":"invented path"}',
          };
        },
      },
      input: {
        newQuery: '帮我调一下按钮圆角',
        allowedScenes: ['general', 'software'],
        candidateFolders: [{ path: '/workspace/yeaft-web-code-agent', name: 'yeaft-web-code-agent' }],
      },
    });
    expect(plannedBlockedFolder.result).toEqual({
      sceneId: 'general',
      workDir: '',
      projectId: null,
      title: '修复前端样式',
      reason: 'invented path',
    });

    const plannedValid = await runDecision({
      scenario: PLAN_NEW_SESSION_SCENARIO_ID,
      config: { decisionModel: 'proxy/decision-fast' },
      adapter: {
        async call() {
          return {
            text: '{"sceneId":"frontend","workDir":"/workspace/yeaft-web-code-agent","title":"调整按钮圆角","reason":"matched repo"}',
          };
        },
      },
      input: {
        newQuery: '把 yeaft 里的按钮圆角调一下',
        allowedScenes: ['general', 'software', 'frontend'],
        candidateFolders: [{ path: '/workspace/yeaft-web-code-agent', name: 'yeaft-web-code-agent' }],
      },
    });
    expect(plannedValid.result).toEqual({
      sceneId: 'frontend',
      workDir: '/workspace/yeaft-web-code-agent',
      projectId: null,
      title: '调整按钮圆角',
      reason: 'matched repo',
    });

    // 3b. Unified auto-route-session scenario: validates running+idle allowlist, the replay-calibrated
    // 0.5 match floor for every message, and single-shot create allowlists.
    expect(DEFAULT_AUTO_ROUTE_MATCH_MIN_CONFIDENCE).toBe(0.5);
    const unifiedShortCont = await runDecision({
      scenario: AUTO_ROUTE_SESSION_SCENARIO_ID,
      config: { decisionModel: 'proxy/decision-fast' },
      adapter: {
        async call() {
          return { text: '{"decision":"match","sessionId":"sess_idle_1","answeredRequestId":null,"confidence":0.62,"reason":"continues prior plan"}' };
        },
      },
      input: {
        newQuery: '下一步咱们要做什么来着？',
        candidates: [{ sessionId: 'sess_idle_1', title: 'Plan', state: 'idle', ageText: '12m ago', recentMessages: [{ role: 'assistant', text: '准备做第二步' }] }],
        allowedScenes: ['general', 'software'],
        candidateFolders: [{ path: '/workspace/app', name: 'app' }],
      },
    });
    expect(unifiedShortCont.result).toMatchObject({ decision: 'match', sessionId: 'sess_idle_1', confidence: 0.62 });

    const unifiedNormalMidConf = await runDecision({
      scenario: AUTO_ROUTE_SESSION_SCENARIO_ID,
      config: { decisionModel: 'proxy/decision-fast' },
      adapter: {
        async call() {
          return { text: '{"decision":"match","sessionId":"sess_idle_1","confidence":0.62,"reason":"best guess among similar Sessions"}' };
        },
      },
      input: {
        newQuery: '把刚才的方案第二步展开写一下',
        candidates: [{ sessionId: 'sess_idle_1', title: 'Plan', state: 'idle', ageText: '12m ago' }],
        allowedScenes: ['general', 'writing'],
        candidateFolders: [{ path: '/workspace/app', name: 'app' }],
      },
    });
    expect(unifiedNormalMidConf.result).toMatchObject({ decision: 'match', sessionId: 'sess_idle_1', confidence: 0.62 });

    const unifiedNormalLowConf = await runDecision({
      scenario: AUTO_ROUTE_SESSION_SCENARIO_ID,
      config: { decisionModel: 'proxy/decision-fast' },
      adapter: {
        async call() {
          return { text: '{"decision":"match","sessionId":"sess_idle_1","confidence":0.42,"sceneId":"writing","workDir":"/etc/passwd","title":"写产品文档","reason":"weak match"}' };
        },
      },
      input: {
        newQuery: '帮我写一篇全新的技术架构科普文章',
        candidates: [{ sessionId: 'sess_idle_1', title: 'Plan', state: 'idle', ageText: '12m ago' }],
        allowedScenes: ['general', 'writing'],
        candidateFolders: [{ path: '/workspace/app', name: 'app' }],
      },
    });
    expect(unifiedNormalLowConf.result).toMatchObject({
      decision: 'create',
      sessionId: null,
      sceneId: 'writing',
      workDir: '',
      title: '写产品文档',
    });

    // 3c. Busy running Sessions require a higher confidence floor (0.8) than idle/waiting_input Sessions (0.5).
    expect(DEFAULT_AUTO_ROUTE_RUNNING_MATCH_MIN_CONFIDENCE).toBe(0.8);
    const unifiedRunningMidConf = await runDecision({
      scenario: AUTO_ROUTE_SESSION_SCENARIO_ID,
      config: { decisionModel: 'proxy/decision-fast' },
      adapter: {
        async call() {
          return { text: '{"decision":"match","sessionId":"sess_run_1","confidence":0.68,"reason":"loose repo overlap"}' };
        },
      },
      input: {
        newQuery: '帮我查一下另一个接口的超时配置',
        candidates: [{ sessionId: 'sess_run_1', title: 'Repo-Main', isRunning: true, state: 'running', ageText: 'just now' }],
        allowedScenes: ['general', 'software'],
        candidateFolders: [{ path: '/workspace/app', name: 'app' }],
      },
    });
    expect(unifiedRunningMidConf.result).toMatchObject({
      decision: 'create',
      sessionId: null,
    });

    const unifiedRunningBoundaryPass = await runDecision({
      scenario: AUTO_ROUTE_SESSION_SCENARIO_ID,
      config: { decisionModel: 'proxy/decision-fast' },
      adapter: {
        async call() {
          return { text: '{"decision":"match","sessionId":"sess_run_1","confidence":0.8,"reason":"exact boundary match"}' };
        },
      },
      input: {
        newQuery: '顺便把刚才那个迁移脚本加上回滚 SQL',
        candidates: [{ sessionId: 'sess_run_1', title: 'DB-Migration', isRunning: true, state: 'running', ageText: 'just now' }],
        allowedScenes: ['general', 'software'],
        candidateFolders: [{ path: '/workspace/app', name: 'app' }],
      },
    });
    expect(unifiedRunningBoundaryPass.result).toMatchObject({
      decision: 'match',
      sessionId: 'sess_run_1',
      confidence: 0.8,
    });

    // Missing, malformed (including hostile objects like {"toString":null}), or 0.79 confidence
    // must NOT bypass the busy running Session gate or throw into runner fallback.
    for (const [badPayload, expectedConfidence] of [
      ['{"decision":"match","sessionId":"sess_run_1","reason":"missing confidence"}', 0],
      ['{"decision":"match","sessionId":"sess_run_1","confidence":"high","reason":"malformed confidence"}', 0],
      ['{"decision":"match","sessionId":"sess_run_1","confidence":{"toString":null},"reason":"hostile object confidence"}', 0],
      ['{"decision":"match","sessionId":"sess_run_1","confidence":0.79,"reason":"below floor"}', 0.79],
    ]) {
      const rejected = await runDecision({
        scenario: AUTO_ROUTE_SESSION_SCENARIO_ID,
        config: { decisionModel: 'proxy/decision-fast' },
        adapter: { async call() { return { text: badPayload }; } },
        input: {
          newQuery: '顺便看下另一个接口',
          candidates: [{ sessionId: 'sess_run_1', title: 'DB-Migration', isRunning: true, state: 'running', ageText: 'just now' }],
          allowedScenes: ['general', 'software'],
          candidateFolders: [{ path: '/workspace/app', name: 'app' }],
        },
      });
      expect(rejected.meta.usedFallback).toBe(false);
      expect(rejected.result).toMatchObject({
        decision: 'create',
        sessionId: null,
        confidence: expectedConfidence,
      });
    }

    // Idle Session keeps backward-compatible default confidence (0.8) when confidence is omitted.
    const unifiedIdleOmittedConf = await runDecision({
      scenario: AUTO_ROUTE_SESSION_SCENARIO_ID,
      config: { decisionModel: 'proxy/decision-fast' },
      adapter: {
        async call() {
          return { text: '{"decision":"match","sessionId":"sess_idle_1","reason":"omitted confidence on idle"}' };
        },
      },
      input: {
        newQuery: '继续刚才那个文档',
        candidates: [{ sessionId: 'sess_idle_1', title: 'Docs', isRunning: false, state: 'idle', ageText: '5m ago' }],
        allowedScenes: ['general', 'software'],
        candidateFolders: [{ path: '/workspace/app', name: 'app' }],
      },
    });
    expect(unifiedIdleOmittedConf.result).toMatchObject({
      decision: 'match',
      sessionId: 'sess_idle_1',
      confidence: 0.8,
    });

    // Explicit null or hostile object confidence on an idle Session must NOT inherit the 0.8 omitted default.
    for (const badIdlePayload of [
      '{"decision":"match","sessionId":"sess_idle_1","confidence":null,"reason":"null confidence"}',
      '{"decision":"match","sessionId":"sess_idle_1","confidence":{"toString":null},"reason":"hostile object on idle"}',
    ]) {
      const idleRejected = await runDecision({
        scenario: AUTO_ROUTE_SESSION_SCENARIO_ID,
        config: { decisionModel: 'proxy/decision-fast' },
        adapter: { async call() { return { text: badIdlePayload }; } },
        input: {
          newQuery: '继续刚才那个文档',
          candidates: [{ sessionId: 'sess_idle_1', title: 'Docs', isRunning: false, state: 'idle', ageText: '5m ago' }],
          allowedScenes: ['general', 'software'],
          candidateFolders: [{ path: '/workspace/app', name: 'app' }],
        },
      });
      expect(idleRejected.meta.usedFallback).toBe(false);
      expect(idleRejected.result).toMatchObject({
        decision: 'create',
        sessionId: null,
        confidence: 0,
      });
    }

    // State-only waiting_input candidate (without pendingQuestions) is serialized as waiting_input and ordered first.
    let stateOnlyPromptPayload = null;
    const unifiedWaitingMidConf = await runDecision({
      scenario: AUTO_ROUTE_SESSION_SCENARIO_ID,
      config: { decisionModel: 'proxy/decision-fast' },
      adapter: {
        async call(params) {
          stateOnlyPromptPayload = JSON.parse(params.messages[0].content);
          return { text: '{"decision":"match","sessionId":"sess_wait_1","answeredRequestId":"req_q1","confidence":0.68,"reason":"answers pending AskUser"}' };
        },
      },
      input: {
        newQuery: '用 staging 环境',
        candidates: [
          { sessionId: 'sess_run_busy', title: 'Busy', isRunning: true, state: 'running', ageText: 'just now' },
          { sessionId: 'sess_wait_state_only', title: 'StateOnlyWait', isRunning: false, state: 'waiting_input', ageText: '1m ago' },
          {
            sessionId: 'sess_wait_1',
            title: 'Deploy',
            isRunning: true,
            state: 'waiting_input',
            pendingQuestions: [{ requestId: 'req_q1', question: '部署到哪个环境？', options: ['staging', 'prod'] }],
          },
        ],
        allowedScenes: ['general', 'software'],
        candidateFolders: [{ path: '/workspace/app', name: 'app' }],
      },
    });
    expect(stateOnlyPromptPayload.candidates.find(c => c.id === 'sess_wait_state_only')?.status).toBe('waiting_input');
    expect(stateOnlyPromptPayload.candidates.at(-1)?.id).toBe('sess_run_busy');
    expect(unifiedWaitingMidConf.result).toMatchObject({
      decision: 'match',
      sessionId: 'sess_wait_1',
      answeredRequestId: 'req_q1',
      confidence: 0.68,
    });

    // 4. Legacy thread-classifier delegates through Decision runner and honors config.decisionModel.
    let classifiedModel = null;
    const threadDecision = await classifyThread({
      config: { decisionModel: 'proxy/decision-fast', fastModel: 'proxy/fast' },
      adapter: {
        async call(params) {
          classifiedModel = params.model;
          return { text: '{"decision":"related","targetThreadId":"thr_1","title":"补充条件","reason":"continues thread"}' };
        },
      },
      runningThreads: [{ threadId: 'thr_1', title: 'Initial task' }],
      newQuery: '再加一个单测',
    });
    expect(classifiedModel).toBe('proxy/decision-fast');
    expect(threadDecision).toEqual({
      decision: 'related',
      targetThreadId: 'thr_1',
      title: '补充条件',
      reason: 'continues thread',
    });

    expect(flushAgentPerfTrace({ yeaftDir: dir })).toBeGreaterThanOrEqual(1);
    const day = new Date().toISOString().slice(0, 10);
    const traceLog = readFileSync(join(dir, 'perf-traces', `${day}.jsonl`), 'utf8');
    expect(traceLog).toContain('"phase":"decision:route-running-session"');
    expect(traceLog).toContain('"model":"proxy/decision-fast"');

    // 5. String-aware balanced JSON extraction handles leading/trailing braces and braces inside strings.
    expect(parseDecisionJsonObject('Checking {candidateSessions}: {"decision":"match","sessionId":"sess_1","reason":"matched {ok}"} (Note: {done})'))
      .toEqual({ decision: 'match', sessionId: 'sess_1', reason: 'matched {ok}' });

    // 6. Trimmed candidate IDs in allowlists match trimmed prompt IDs.
    const trimmedMatch = await runDecision({
      scenario: ROUTE_RUNNING_SESSION_SCENARIO_ID,
      config: { decisionModel: 'proxy/decision-fast' },
      adapter: {
        async call() {
          return { text: '{"decision":"match","sessionId":"sess_padded","confidence":0.95,"reason":"trimmed"}' };
        },
      },
      input: {
        newQuery: 'yes',
        runningSessions: [{ sessionId: '  sess_padded  ', title: 'Padded ID' }],
      },
    });
    expect(trimmedMatch.result).toMatchObject({ decision: 'match', sessionId: 'sess_padded' });

    // 6b. candidateProjects allowlist, grounding, conflict, confidence, and privacy enforcement:
    // - prompt omits `instruction` so unselected Projects never leak member instructions
    // - valid grounded create projectId is preserved
    // - low/zero confidence, ungrounded generic query, conflicting workDir, out-of-bound index,
    //   forged ID, and downgraded match all resolve to projectId: null
    const projectPromptSeen = [];
    const autoProjectValid = await runDecision({
      scenario: AUTO_ROUTE_SESSION_SCENARIO_ID,
      config: { decisionModel: 'proxy/decision-fast' },
      adapter: {
        async call({ messages }) {
          projectPromptSeen.push(JSON.parse(messages[0].content));
          return {
            text: '{"decision":"create","sessionId":null,"answeredRequestId":null,"confidence":0.9,"sceneId":"software","workDir":"/workspace/yeaft","projectId":"project-yeaft","title":"优化自动路由","reason":"strong Yeaft project match"}',
          };
        },
      },
      input: {
        newQuery: '帮我优化 Yeaft 的 session router',
        candidates: [{ sessionId: 'sess_other', title: 'Other', isRunning: false }],
        allowedScenes: ['general', 'software'],
        candidateFolders: [{ path: '/workspace/yeaft', name: 'yeaft' }],
        candidateProjects: [{
          id: 'project-yeaft',
          name: 'Work / Yeaft',
          instruction: 'SECRET INSTRUCTION MUST NOT LEAK TO ROUTER',
          workDirs: ['/workspace/yeaft'],
        }],
      },
    });
    expect(autoProjectValid.result).toMatchObject({
      decision: 'create',
      projectId: 'project-yeaft',
      workDir: '/workspace/yeaft',
    });
    expect(projectPromptSeen[0].candidateProjects).toEqual([{
      id: 'project-yeaft',
      name: 'Work / Yeaft',
      workDirs: ['/workspace/yeaft'],
    }]);
    expect(projectPromptSeen[0].candidateProjects[0].instruction).toBeUndefined();

    // Explicit confidence: 0, below 0.7, or omitted must NOT assign a Project even if allowlisted
    for (const confPayload of [
      '{"decision":"create","sessionId":null,"confidence":0,"sceneId":"software","workDir":"/workspace/yeaft","projectId":"project-yeaft","title":"Yeaft 任务","reason":"uncertain"}',
      '{"decision":"create","sessionId":null,"sceneId":"software","workDir":"/workspace/yeaft","projectId":"project-yeaft","title":"Yeaft 任务","reason":"omitted confidence"}',
    ]) {
      const autoProjectLowConf = await runDecision({
        scenario: AUTO_ROUTE_SESSION_SCENARIO_ID,
        config: { decisionModel: 'proxy/decision-fast' },
        adapter: { async call() { return { text: confPayload }; } },
        input: {
          newQuery: '帮我看看 Yeaft',
          candidates: [{ sessionId: 'sess_other', title: 'Other', isRunning: false }],
          allowedScenes: ['general', 'software'],
          candidateFolders: [{ path: '/workspace/yeaft', name: 'yeaft' }],
          candidateProjects: [{ id: 'project-yeaft', name: 'Work / Yeaft', workDirs: ['/workspace/yeaft'] }],
        },
      });
      expect(autoProjectLowConf.result).toMatchObject({ decision: 'create', projectId: null });
    }

    // Model cannot self-justify projectId by proposing a matching workDir on an unrelated standalone query
    const autoProjectSelfJustified = await runDecision({
      scenario: AUTO_ROUTE_SESSION_SCENARIO_ID,
      config: { decisionModel: 'proxy/decision-fast' },
      adapter: {
        async call() {
          return {
            text: '{"decision":"create","sessionId":null,"confidence":0.95,"sceneId":"general","workDir":"/workspace/yeaft","projectId":"project-yeaft","title":"天气查询","reason":"model paired workDir+projectId"}',
          };
        },
      },
      input: {
        newQuery: '明天北京天气怎么样？',
        candidates: [{ sessionId: 'sess_other', title: 'Other', isRunning: false }],
        allowedScenes: ['general', 'software'],
        candidateFolders: [{ path: '/workspace/yeaft', name: 'yeaft' }],
        candidateProjects: [{ id: 'project-yeaft', name: 'Work / Yeaft', workDirs: ['/workspace/yeaft'] }],
      },
    });
    expect(autoProjectSelfJustified.result).toMatchObject({ decision: 'create', projectId: null });

    // Caller-supplied explicit preferredWorkDir IS independent grounding, whereas a parent folder is NOT
    const autoExplicitDirGrounded = await runDecision({
      scenario: AUTO_ROUTE_SESSION_SCENARIO_ID,
      config: { decisionModel: 'proxy/decision-fast' },
      adapter: {
        async call() {
          return {
            text: '{"decision":"create","sessionId":null,"confidence":0.9,"sceneId":"software","workDir":"/workspace/yeaft","projectId":"project-yeaft","title":"修个 bug","reason":"explicit workDir"}',
          };
        },
      },
      input: {
        newQuery: '帮我修一下启动报错',
        candidates: [{ sessionId: 'sess_other', title: 'Other', isRunning: false }],
        allowedScenes: ['general', 'software'],
        candidateFolders: [{ path: '/workspace/yeaft', name: 'yeaft' }],
        candidateProjects: [{ id: 'project-yeaft', name: 'Work / Yeaft', workDirs: ['/workspace/yeaft'] }],
        preferredWorkDir: '/workspace/yeaft',
      },
    });
    expect(autoExplicitDirGrounded.result).toMatchObject({ decision: 'create', projectId: 'project-yeaft' });

    const autoParentDirRejected = await runDecision({
      scenario: AUTO_ROUTE_SESSION_SCENARIO_ID,
      config: { decisionModel: 'proxy/decision-fast' },
      adapter: {
        async call() {
          return {
            text: '{"decision":"create","sessionId":null,"confidence":0.95,"sceneId":"software","workDir":"/workspace","projectId":"project-yeaft","title":"修个 bug","reason":"parent dir"}',
          };
        },
      },
      input: {
        newQuery: '帮我看看 Yeaft 的启动报错',
        candidates: [{ sessionId: 'sess_other', title: 'Other', isRunning: false }],
        allowedScenes: ['general', 'software'],
        candidateFolders: [{ path: '/workspace', name: 'workspace' }, { path: '/workspace/yeaft', name: 'yeaft' }],
        candidateProjects: [{ id: 'project-yeaft', name: 'Work / Yeaft', workDirs: ['/workspace/yeaft'] }],
        preferredWorkDir: '/workspace',
      },
    });
    expect(autoParentDirRejected.result).toMatchObject({ decision: 'create', projectId: null });

    // Ambiguous sibling Projects sharing parent name or monorepo workDir MUST degrade to ungrouped
    // unless the query uniquely distinguishes one child's leaf name.
    const monorepoProjects = [
      { id: 'project-be', name: 'Aurora / Backend', workDirs: ['/workspace/aurora'] },
      { id: 'project-fe', name: 'Aurora / Frontend', workDirs: ['/workspace/aurora'] },
    ];
    const tieByParentName = await runDecision({
      scenario: AUTO_ROUTE_SESSION_SCENARIO_ID,
      config: { decisionModel: 'proxy/decision-fast' },
      adapter: {
        async call() {
          return {
            text: '{"decision":"create","sessionId":null,"confidence":0.95,"sceneId":"software","workDir":"/workspace/aurora","projectId":"project-be","title":"Aurora 任务","reason":"guessed child"}',
          };
        },
      },
      input: {
        newQuery: '帮我排查一下 Aurora 的问题',
        candidates: [{ sessionId: 'sess_other', title: 'Other', isRunning: false }],
        allowedScenes: ['general', 'software'],
        candidateFolders: [{ path: '/workspace/aurora', name: 'aurora' }],
        candidateProjects: monorepoProjects,
        preferredWorkDir: '/workspace/aurora',
      },
    });
    expect(tieByParentName.result).toMatchObject({ decision: 'create', projectId: null });

    const uniquelyDistinguishedChild = await runDecision({
      scenario: AUTO_ROUTE_SESSION_SCENARIO_ID,
      config: { decisionModel: 'proxy/decision-fast' },
      adapter: {
        async call() {
          return {
            text: '{"decision":"create","sessionId":null,"confidence":0.95,"sceneId":"software","workDir":"/workspace/aurora","projectId":"project-be","title":"Aurora Backend","reason":"leaf matched"}',
          };
        },
      },
      input: {
        newQuery: '帮我排查一下 Aurora Backend 的接口超时',
        candidates: [{ sessionId: 'sess_other', title: 'Other', isRunning: false }],
        allowedScenes: ['general', 'software'],
        candidateFolders: [{ path: '/workspace/aurora', name: 'aurora' }],
        candidateProjects: monorepoProjects,
        preferredWorkDir: '/workspace/aurora',
      },
    });
    expect(uniquelyDistinguishedChild.result).toMatchObject({ decision: 'create', projectId: 'project-be' });

    // Distinct-checkout peers with the same leaf name: a model-proposed workDir MUST NOT
    // eliminate an equally grounded peer in either auto-route-session or plan-new-session;
    // only a caller-supplied preferredWorkDir disambiguates them.
    const distinctCheckoutPeers = [
      { id: 'project-ns-pay', name: 'Northstar / Payments', workDirs: ['/workspace/northstar-payments'] },
      { id: 'project-eg-pay', name: 'Evergreen / Payments', workDirs: ['/workspace/evergreen-payments'] },
    ];
    const distinctCheckoutFolders = [
      { path: '/workspace/northstar-payments', name: 'northstar-payments' },
      { path: '/workspace/evergreen-payments', name: 'evergreen-payments' },
    ];
    const autoDistinctTie = await runDecision({
      scenario: AUTO_ROUTE_SESSION_SCENARIO_ID,
      config: { decisionModel: 'proxy/decision-fast' },
      adapter: {
        async call() {
          return {
            text: '{"decision":"create","sessionId":null,"confidence":0.95,"sceneId":"software","workDir":"/workspace/northstar-payments","projectId":"project-ns-pay","title":"Fix Payments build","reason":"model picked northstar"}',
          };
        },
      },
      input: {
        newQuery: 'Fix the Payments build',
        candidates: [{ sessionId: 'sess_other', title: 'Other', isRunning: false }],
        allowedScenes: ['general', 'software'],
        candidateFolders: distinctCheckoutFolders,
        candidateProjects: distinctCheckoutPeers,
      },
    });
    expect(autoDistinctTie.result).toMatchObject({ decision: 'create', projectId: null });

    const planDistinctTie = await runDecision({
      scenario: PLAN_NEW_SESSION_SCENARIO_ID,
      config: { decisionModel: 'proxy/decision-fast' },
      adapter: {
        async call() {
          return {
            text: '{"sceneId":"software","workDir":"/workspace/northstar-payments","projectId":"project-ns-pay","title":"Fix Payments build","reason":"model picked northstar"}',
          };
        },
      },
      input: {
        newQuery: 'Fix the Payments build',
        allowedScenes: ['general', 'software'],
        candidateFolders: distinctCheckoutFolders,
        candidateProjects: distinctCheckoutPeers,
      },
    });
    expect(planDistinctTie.result).toMatchObject({ projectId: null });

    const planDistinctExplicitDir = await runDecision({
      scenario: PLAN_NEW_SESSION_SCENARIO_ID,
      config: { decisionModel: 'proxy/decision-fast' },
      adapter: {
        async call() {
          return {
            text: '{"sceneId":"software","workDir":"/workspace/northstar-payments","projectId":"project-ns-pay","title":"Fix Payments build","reason":"explicit dir"}',
          };
        },
      },
      input: {
        newQuery: 'Fix the Payments build',
        allowedScenes: ['general', 'software'],
        candidateFolders: distinctCheckoutFolders,
        candidateProjects: distinctCheckoutPeers,
        preferredWorkDir: '/workspace/northstar-payments',
      },
    });
    expect(planDistinctExplicitDir.result).toMatchObject({ projectId: 'project-ns-pay' });

    // Tied peer at position 21 (beyond the 20-item prompt cap) MUST still block ambiguous assignment
    const twentyOneWithTie = [
      { id: 'project-ns-pay', name: 'Northstar / Payments', workDirs: ['/workspace/northstar-payments'] },
      ...Array.from({ length: 19 }, (_, idx) => ({ id: `project-filler-${idx}`, name: `Filler${idx}` })),
      { id: 'project-eg-pay', name: 'Evergreen / Payments', workDirs: ['/workspace/evergreen-payments'] },
    ];
    const autoPos21Tie = await runDecision({
      scenario: AUTO_ROUTE_SESSION_SCENARIO_ID,
      config: { decisionModel: 'proxy/decision-fast' },
      adapter: {
        async call() {
          return {
            text: '{"decision":"create","sessionId":null,"confidence":0.95,"sceneId":"software","workDir":"/workspace/northstar-payments","projectId":"project-ns-pay","title":"Fix Payments build","reason":"matched northstar"}',
          };
        },
      },
      input: {
        newQuery: 'Fix the Payments build',
        candidates: [{ sessionId: 'sess_other', title: 'Other', isRunning: false }],
        allowedScenes: ['general', 'software'],
        candidateFolders: distinctCheckoutFolders,
        candidateProjects: twentyOneWithTie,
      },
    });
    expect(autoPos21Tie.result).toMatchObject({ decision: 'create', projectId: null });

    // Long nested hierarchy (>120 chars) must retain its full leaf name for peer tie detection
    // in both auto-route-session and plan-new-session.
    const longPrefix = `${'DivisionAlpha'.repeat(4)} / ${'SubdivisionBeta'.repeat(4)} / ${'DepartmentGamma'.repeat(3)}`;
    expect(longPrefix.length).toBeGreaterThan(120);
    const longHierarchyPeers = [
      { id: 'project-ns-pay', name: 'Northstar / Payments', workDirs: ['/workspace/northstar-payments'] },
      { id: 'project-long-pay', name: `${longPrefix} / Payments`, workDirs: ['/workspace/evergreen-payments'] },
    ];
    const autoLongTie = await runDecision({
      scenario: AUTO_ROUTE_SESSION_SCENARIO_ID,
      config: { decisionModel: 'proxy/decision-fast' },
      adapter: {
        async call() {
          return {
            text: '{"decision":"create","sessionId":null,"confidence":0.95,"sceneId":"software","workDir":"/workspace/northstar-payments","projectId":"project-ns-pay","title":"Fix Payments build","reason":"matched"}',
          };
        },
      },
      input: {
        newQuery: 'Fix the Payments build',
        candidates: [{ sessionId: 'sess_other', title: 'Other', isRunning: false }],
        allowedScenes: ['general', 'software'],
        candidateFolders: distinctCheckoutFolders,
        candidateProjects: longHierarchyPeers,
      },
    });
    expect(autoLongTie.result).toMatchObject({ decision: 'create', projectId: null });

    const planLongTie = await runDecision({
      scenario: PLAN_NEW_SESSION_SCENARIO_ID,
      config: { decisionModel: 'proxy/decision-fast' },
      adapter: {
        async call() {
          return {
            text: '{"sceneId":"software","workDir":"/workspace/northstar-payments","projectId":"project-ns-pay","title":"Fix Payments build","reason":"matched"}',
          };
        },
      },
      input: {
        newQuery: 'Fix the Payments build',
        allowedScenes: ['general', 'software'],
        candidateFolders: distinctCheckoutFolders,
        candidateProjects: longHierarchyPeers,
      },
    });
    expect(planLongTie.result).toMatchObject({ projectId: null });

    // Conflicting workDir (different repo) rejects Project assignment even when LLM suggests it
    const autoProjectConflictDir = await runDecision({
      scenario: AUTO_ROUTE_SESSION_SCENARIO_ID,
      config: { decisionModel: 'proxy/decision-fast' },
      adapter: {
        async call() {
          return {
            text: '{"decision":"create","sessionId":null,"confidence":0.95,"sceneId":"software","workDir":"/workspace/billing","projectId":"project-yeaft","title":"Billing 修复","reason":"wrong project"}',
          };
        },
      },
      input: {
        newQuery: '帮我修复 billing 仓库和 Yeaft 相关的兼容问题',
        candidates: [{ sessionId: 'sess_other', title: 'Other', isRunning: false }],
        allowedScenes: ['general', 'software'],
        candidateFolders: [{ path: '/workspace/billing', name: 'billing' }, { path: '/workspace/yeaft', name: 'yeaft' }],
        candidateProjects: [{ id: 'project-yeaft', name: 'Work / Yeaft', workDirs: ['/workspace/yeaft'] }],
      },
    });
    expect(autoProjectConflictDir.result).toMatchObject({ decision: 'create', workDir: '/workspace/billing', projectId: null });

    // Ungrounded standalone query (no repo match, no Project name mention) rejects Project assignment
    const autoProjectUngrounded = await runDecision({
      scenario: AUTO_ROUTE_SESSION_SCENARIO_ID,
      config: { decisionModel: 'proxy/decision-fast' },
      adapter: {
        async call() {
          return {
            text: '{"decision":"create","sessionId":null,"confidence":0.9,"sceneId":"general","workDir":"","projectId":"project-yeaft","title":"周末安排","reason":"guessed"}',
          };
        },
      },
      input: {
        newQuery: '帮我规划周末京都自由行',
        candidates: [{ sessionId: 'sess_other', title: 'Other', isRunning: false }],
        allowedScenes: ['general', 'software'],
        candidateProjects: [{ id: 'project-yeaft', name: 'Work / Yeaft', workDirs: ['/workspace/yeaft'] }],
      },
    });
    expect(autoProjectUngrounded.result).toMatchObject({ decision: 'create', projectId: null });

    // Non-repo Project (no workDirs) matches cleanly when grounded by Project name
    const autoNonRepoProject = await runDecision({
      scenario: AUTO_ROUTE_SESSION_SCENARIO_ID,
      config: { decisionModel: 'proxy/decision-fast' },
      adapter: {
        async call() {
          return {
            text: '{"decision":"create","sessionId":null,"confidence":0.92,"sceneId":"writing","workDir":"","projectId":"project-newsletter","title":"周刊草稿","reason":"explicit match"}',
          };
        },
      },
      input: {
        newQuery: '帮我写一篇 Newsletter 的本周导语',
        candidates: [{ sessionId: 'sess_other', title: 'Other', isRunning: false }],
        allowedScenes: ['general', 'writing'],
        candidateProjects: [{ id: 'project-newsletter', name: 'Newsletter' }],
      },
    });
    expect(autoNonRepoProject.result).toMatchObject({ decision: 'create', projectId: 'project-newsletter' });

    // Candidate beyond the prompt bound (21st project) is rejected by validator to match prompt visibility
    const twentyOneProjects = Array.from({ length: 21 }, (_, idx) => ({
      id: `project-p${idx}`,
      name: `AlphaProject${idx}`,
    }));
    const autoOutOfBoundProject = await runDecision({
      scenario: AUTO_ROUTE_SESSION_SCENARIO_ID,
      config: { decisionModel: 'proxy/decision-fast' },
      adapter: {
        async call() {
          return {
            text: '{"decision":"create","sessionId":null,"confidence":0.95,"sceneId":"general","workDir":"","projectId":"project-p20","title":"AlphaProject20","reason":"out of bound"}',
          };
        },
      },
      input: {
        newQuery: '帮我处理 AlphaProject20 的任务',
        candidates: [{ sessionId: 'sess_other', title: 'Other', isRunning: false }],
        allowedScenes: ['general'],
        candidateProjects: twentyOneProjects,
      },
    });
    expect(autoOutOfBoundProject.result).toMatchObject({ decision: 'create', projectId: null });

    // Unlisted projectId is rejected to null
    const autoProjectForged = await runDecision({
      scenario: AUTO_ROUTE_SESSION_SCENARIO_ID,
      config: { decisionModel: 'proxy/decision-fast' },
      adapter: {
        async call() {
          return {
            text: '{"decision":"create","sessionId":null,"confidence":0.9,"sceneId":"software","workDir":"","projectId":"project-evil","title":"Forged","reason":"hallucinated"}',
          };
        },
      },
      input: {
        newQuery: '新开一个任务',
        candidates: [{ sessionId: 'sess_other', title: 'Other', isRunning: false }],
        allowedScenes: ['general', 'software'],
        candidateProjects: [{ id: 'project-yeaft', name: 'Yeaft' }],
      },
    });
    expect(autoProjectForged.result).toMatchObject({ decision: 'create', projectId: null });

    // Downgraded match (e.g. busy running low confidence) must NEVER inherit a stray projectId
    const downgradedMatchWithProject = await runDecision({
      scenario: AUTO_ROUTE_SESSION_SCENARIO_ID,
      config: { decisionModel: 'proxy/decision-fast' },
      adapter: {
        async call() {
          return {
            text: '{"decision":"match","sessionId":"sess_run_1","confidence":0.6,"projectId":"project-yeaft","reason":"low conf busy"}',
          };
        },
      },
      input: {
        newQuery: '顺便帮我查个 Yeaft 的东西',
        candidates: [{ sessionId: 'sess_run_1', title: 'Yeaft-Dev', isRunning: true, state: 'running' }],
        allowedScenes: ['general', 'software'],
        candidateProjects: [{ id: 'project-yeaft', name: 'Yeaft' }],
      },
    });
    expect(downgradedMatchWithProject.result).toMatchObject({ decision: 'create', projectId: null });

    // plan-new-session: valid grounded projectId accepted, conflicting workDir rejected, empty candidateProjects omitted
    const planPrompts = [];
    const planValid = await runDecision({
      scenario: PLAN_NEW_SESSION_SCENARIO_ID,
      config: { decisionModel: 'proxy/decision-fast' },
      adapter: {
        async call({ messages }) {
          planPrompts.push(JSON.parse(messages[0].content));
          return {
            text: '{"sceneId":"software","workDir":"/workspace/yeaft","projectId":"project-yeaft","title":"Yeaft 路由","reason":"direct match"}',
          };
        },
      },
      input: {
        newQuery: '给 Yeaft 增加项目自动归类',
        allowedScenes: ['general', 'software'],
        candidateFolders: [{ path: '/workspace/yeaft', name: 'yeaft' }],
        candidateProjects: [{ id: 'project-yeaft', name: 'Yeaft', workDirs: ['/workspace/yeaft'] }],
      },
    });
    expect(planValid.result).toMatchObject({ projectId: 'project-yeaft', workDir: '/workspace/yeaft' });
    expect(planPrompts[0].candidateProjects).toHaveLength(1);

    const planConflictDir = await runDecision({
      scenario: PLAN_NEW_SESSION_SCENARIO_ID,
      config: { decisionModel: 'proxy/decision-fast' },
      adapter: {
        async call() {
          return {
            text: '{"sceneId":"software","workDir":"/workspace/other","projectId":"project-yeaft","title":"Other","reason":"conflict"}',
          };
        },
      },
      input: {
        newQuery: '给 Yeaft 看看 other 仓库',
        allowedScenes: ['general', 'software'],
        candidateFolders: [{ path: '/workspace/other', name: 'other' }],
        candidateProjects: [{ id: 'project-yeaft', name: 'Yeaft', workDirs: ['/workspace/yeaft'] }],
      },
    });
    expect(planConflictDir.result).toMatchObject({ workDir: '/workspace/other', projectId: null });

    const planNoProjects = await runDecision({
      scenario: PLAN_NEW_SESSION_SCENARIO_ID,
      config: { decisionModel: 'proxy/decision-fast' },
      adapter: {
        async call({ messages }) {
          planPrompts.push(JSON.parse(messages[0].content));
          return {
            text: '{"sceneId":"general","workDir":"","projectId":"project-yeaft","title":"闲聊","reason":"none"}',
          };
        },
      },
      input: {
        newQuery: '周末去哪玩',
        allowedScenes: ['general'],
      },
    });
    expect(planNoProjects.result).toMatchObject({ projectId: null });
    expect(planPrompts[1].candidateProjects).toBeUndefined();

    // 7. Wire check through real AdapterRouter + OpenAIResponsesAdapter with YEAFT_THINKING_V1=1:
    // runDecision must NOT inject reasoning.effort on tight 220-256 token classification calls.
    const prevThinkingFlag = process.env.YEAFT_THINKING_V1;
    const prevFetch = globalThis.fetch;
    const wireBodies = [];
    process.env.YEAFT_THINKING_V1 = '1';
    globalThis.fetch = async (_url, init) => {
      wireBodies.push(JSON.parse(init.body));
      return new Response(JSON.stringify({
        id: 'resp_dec_1',
        status: 'completed',
        output_text: '{"decision":"none","sessionId":null,"confidence":0.1,"reason":"unrelated"}',
        usage: { input_tokens: 90, output_tokens: 20 },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    try {
      const router = new AdapterRouter({
        providers: [{
          name: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          apiKey: 'sk-wire-test',
          protocol: 'openai-responses',
          models: ['gpt-5-mini'],
        }],
      });
      const wireDecision = await runDecision({
        scenario: ROUTE_RUNNING_SESSION_SCENARIO_ID,
        adapter: router,
        config: { decisionModel: 'openai/gpt-5-mini' },
        input: { newQuery: 'hello', runningSessions: [{ sessionId: 's1', title: 'Task 1' }] },
      });
      expect(wireDecision.meta.usedFallback).toBe(false);
      expect(wireDecision.result).toMatchObject({ decision: 'none', sessionId: null });
      expect(wireBodies).toHaveLength(1);
      expect(wireBodies[0].reasoning).toBeUndefined();
      expect(wireBodies[0].max_output_tokens).toBe(768);
    } finally {
      globalThis.fetch = prevFetch;
      if (prevThinkingFlag === undefined) delete process.env.YEAFT_THINKING_V1;
      else process.env.YEAFT_THINKING_V1 = prevThinkingFlag;
    }
  });
});
