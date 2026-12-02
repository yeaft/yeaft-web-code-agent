import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import ctx from '../../../agent/context.js';
import * as bridge from '../../../agent/yeaft/web-bridge.js';
import { ConversationStore } from '../../../agent/yeaft/conversation/persist.js';
import { closeConversationHistoryIndexes } from '../../../agent/yeaft/conversation/history-index.js';
import { NullTrace } from '../../../agent/yeaft/debug-trace.js';
import { seedDefaultVps } from '../../../agent/yeaft/vp/seed-defaults.js';
import { createSessionFromSpec, snapshotSessions } from '../../../agent/yeaft/sessions/session-crud.js';
import { ToolRegistry } from '../../../agent/yeaft/tools/registry.js';
import {
  ensureDefaultSharedWorkspace,
  ensureWorkspaceFoldersSnapshot,
  resolveDefaultSharedWorkspacePath,
  scanWorkspaceFolders,
  selectCandidateWorkspaceFolders,
} from '../../../agent/yeaft/workspace-folders.js';
import { refreshSingleSessionIndex, runDailySessionIndex } from '../../../agent/yeaft/session-discovery/indexer.js';
import { createAgentHistoryScan } from '../../../agent/yeaft/conversation/search.js';
import { listActiveSessionCards, openDiscoveryStore, searchDiscovery, searchDiscoveryRelaxed } from '../../../agent/yeaft/session-discovery/store.js';
import { decideSessionAutoRoute, collectRecentIdleCandidates } from '../../../agent/yeaft/session-discovery/auto-route.js';
import {
  isBusyRunningCandidate,
  isWaitingInputCandidate,
  scoreRouteCandidates,
  selectCandidatesForLlm,
  tryFastPathRoute,
  tryLocalFallbackRoute,
} from '../../../agent/yeaft/session-discovery/route-scorer.js';
import { describeRouteCandidate } from '../../../agent/yeaft/decision/prompts/auto-route-session.js';
import { handleGitStatus } from '../../../agent/workbench/git-ops.js';
import { generateSystemdUnit } from '../../../agent/service/linux.js';
import { generateLaunchdPlist } from '../../../agent/service/macos.js';
import { parseServiceArgs } from '../../../agent/service/config.js';

let tempRoot = null;
let holdRunningTurn;
const savedCtx = { ...ctx };

afterEach(async () => {
  holdRunningTurn?.();
  holdRunningTurn = undefined;
  await bridge.__testResetVpState();
  bridge.__testSetSession(null);
  await closeConversationHistoryIndexes();
  Object.assign(ctx, savedCtx);
  if (tempRoot) {
    rmSync(tempRoot, { recursive: true, force: true });
    tempRoot = null;
  }
});

async function until(fn, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise(r => setTimeout(r, 10));
  }
  throw new Error('condition timed out');
}

describe('Workspace <=3 level folder snapshot & Sessionless auto-routing pipeline', () => {
  it('scans up to 3 levels, stops descending at project roots, skips noise/symlinks, persists once, and ranks candidate folders', () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'yeaft-ws-folders-'));
    const home = join(tempRoot, 'home');
    const yeaftDir = join(tempRoot, 'yeaft');
    mkdirSync(yeaftDir, { recursive: true });

    // Depth 1 under ~/projects: a Node repo with nested packages that MUST NOT be expanded
    const repoA = join(home, 'projects', 'yeaft-web');
    mkdirSync(join(repoA, 'src', 'components'), { recursive: true });
    mkdirSync(join(repoA, 'node_modules', 'vue'), { recursive: true });
    writeFileSync(join(repoA, 'package.json'), JSON.stringify({
      name: '@yeaft/webchat',
      description: 'Web control plane for code agents',
    }));

    // Depth 2 under ~/projects/org/quant-engine: a Python repo
    const repoB = join(home, 'projects', 'org', 'quant-engine');
    mkdirSync(join(repoB, 'strategies', 'deep'), { recursive: true });
    writeFileSync(join(repoB, 'pyproject.toml'), '[project]\nname = "quant-engine"\n');
    writeFileSync(join(repoB, 'README.md'), '# Quant Strategy Backtester\nDetails here.\n');

    // Symlink directory should be ignored
    const outside = join(tempRoot, 'outside-secret');
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, '.git'), '');
    symlinkSync(outside, join(home, 'projects', 'linked-secret'));

    const snapshot = scanWorkspaceFolders({ homeDir: home });
    const paths = snapshot.folders.map(f => f.path);
    expect(paths).toContain(repoA);
    expect(paths).toContain(repoB);
    // Must stop at project root (never descend into repoA/src or repoB/strategies or node_modules)
    expect(paths.some(p => p.includes('/src') || p.includes('node_modules') || p.includes('/strategies'))).toBe(false);
    expect(paths).not.toContain(outside);
    expect(paths.some(p => p.includes('linked-secret'))).toBe(false);

    const entryA = snapshot.folders.find(f => f.path === repoA);
    expect(entryA).toMatchObject({
      name: 'yeaft-web',
      markers: ['package.json'],
      label: '@yeaft/webchat — Web control plane for code agents',
    });
    const entryB = snapshot.folders.find(f => f.path === repoB);
    expect(entryB).toMatchObject({
      name: 'quant-engine',
      markers: ['pyproject.toml'],
      label: 'Quant Strategy Backtester',
    });

    // ensureWorkspaceFoldersSnapshot writes once and reuses cached file until force=true
    const firstPersisted = ensureWorkspaceFoldersSnapshot(yeaftDir, { homeDir: home });
    expect(firstPersisted.folders.map(f => f.path)).toEqual(expect.arrayContaining([repoA, repoB]));

    const repoC = join(home, 'projects', 'new-rust-cli');
    mkdirSync(repoC, { recursive: true });
    writeFileSync(join(repoC, 'Cargo.toml'), '[package]\nname = "new-rust-cli"\n');

    const cachedRead = ensureWorkspaceFoldersSnapshot(yeaftDir, { homeDir: home, force: false });
    expect(cachedRead.folders.map(f => f.path)).not.toContain(repoC);

    const forcedRefresh = ensureWorkspaceFoldersSnapshot(yeaftDir, { homeDir: home, force: true });
    expect(forcedRefresh.folders.map(f => f.path)).toContain(repoC);

    // Candidate ranking boosts lexical match + recent Session workDir, and pins trailing-slash preferredWorkDir even outside top limit
    seedDefaultVps(join(yeaftDir, 'virtual-persons'));
    const s1 = createSessionFromSpec(yeaftDir, { name: 'Quant work', sceneId: 'investment', workDir: repoB });
    const candidates = selectCandidateWorkspaceFolders(yeaftDir, {
      query: 'fix yeaft-web button layout',
      allowedSessionIds: [s1.id],
    });
    expect(candidates[0].path).toBe(repoA);
    expect(candidates.find(c => c.path === repoB)?.recent).toBe(true);

    const pinned = selectCandidateWorkspaceFolders(yeaftDir, {
      query: 'fix yeaft-web',
      preferredWorkDir: `${repoC}/`,
      allowedSessionIds: [s1.id],
      limit: 1,
    });
    expect(pinned).toHaveLength(1);
    expect(pinned[0].path).toBe(repoC);
  });

  it('refreshes single-session index on turn end and routes Tier 1 (running/AskUser) -> Tier 2 (recent 5d) -> Tier 3 (create with folder & scene)', async () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'yeaft-auto-route-'));
    const yeaftDir = join(tempRoot, 'yeaft');
    const workspaceRoot = join(tempRoot, 'workspaces');
    const frontendRepo = join(workspaceRoot, 'yeaft-frontend');
    mkdirSync(frontendRepo, { recursive: true });
    writeFileSync(join(frontendRepo, 'package.json'), JSON.stringify({ name: 'yeaft-frontend', description: 'UI app' }));
    ensureWorkspaceFoldersSnapshot(yeaftDir, { roots: [workspaceRoot] });

    seedDefaultVps(join(yeaftDir, 'virtual-persons'));
    const store = new ConversationStore(yeaftDir);
    const sentFrames = [];
    ctx.CONFIG = { yeaftDir, workDir: workspaceRoot };
    ctx.serverCapabilities = new Set(['session_discovery', 'session_share_recall']);
    ctx.ws = {
      readyState: 1,
      send(encoded) { sentFrames.push(JSON.parse(encoded)); },
    };
    ctx.serverEncryptionRequired = false;
    ctx.outboundSendQueue = [];
    ctx.outboundSendQueueBytes = 0;
    ctx.outboundSendQueueActive = false;
    ctx.messageBuffer = [];
    ctx.messageBufferBytes = 0;

    const runningGate = new Promise(resolve => { holdRunningTurn = resolve; });
    let releaseQuickClassification;
    const quickClassificationGate = new Promise(resolve => { releaseQuickClassification = resolve; });
    let classifyingQuickSend = false;
    const decisionCalls = [];
    const adapterInputs = [];

    const mockAdapter = {
      async *stream(params) {
        const lastUser = params.messages.filter(m => m.role === 'user').at(-1);
        const text = typeof lastUser?.content === 'string' ? lastUser.content : JSON.stringify(lastUser?.content || '');
        adapterInputs.push(text);
        if (text.includes('HOLD_RUNNING_TASK') && !text.includes('also add rollback SQL')) {
          yield { type: 'text_delta', text: 'Working on database migration...' };
          await runningGate;
        } else {
          yield { type: 'text_delta', text: `Reply to: ${text.slice(0, 40)}` };
        }
        yield { type: 'stop', stopReason: 'end_turn' };
      },
      async call(params) {
        decisionCalls.push(params);
        const userPayload = JSON.parse(params.messages[0].content);
        // Unified Stage 1: auto-route-session (evaluates running + idle candidates side-by-side)
        if (Array.isArray(userPayload.candidates)) {
          const runningCand = userPayload.candidates.find(c => c.status === 'running' || c.status === 'waiting_input');
          if (runningCand && userPayload.newQuery.includes('choose port 8080')) {
            if (userPayload.newQuery === 'choose port 8080 with override') {
              classifyingQuickSend = true;
              await quickClassificationGate;
            }
            const secondPrompt = runningCand.pendingQuestions?.find(q => q.question.includes('Which port'));
            return {
              text: JSON.stringify({
                decision: 'match',
                sessionId: runningCand.id,
                answeredRequestId: secondPrompt?.requestId || null,
                confidence: 0.96,
                reason: 'answers specific AskUser port question',
              }),
            };
          }
          if (runningCand && userPayload.newQuery.includes('also add rollback SQL')) {
            return {
              text: JSON.stringify({
                decision: 'match',
                sessionId: runningCand.id,
                answeredRequestId: null,
                confidence: 0.94,
                reason: 'supplements active migration without answering AskUser',
              }),
            };
          }
          if (userPayload.newQuery.includes('continue frontend header')) {
            const idleCand = userPayload.candidates.find(c => c.status === 'replied' || c.status === 'interrupted') || userPayload.candidates[0];
            return {
              text: JSON.stringify({
                decision: 'match',
                sessionId: idleCand.id,
                answeredRequestId: null,
                confidence: 0.91,
                reason: 'continues recent frontend session',
              }),
            };
          }
          return {
            text: JSON.stringify({
              decision: 'create',
              sessionId: null,
              answeredRequestId: null,
              confidence: 0.9,
              sceneId: 'frontend',
              workDir: frontendRepo,
              title: '新建独立话题',
              reason: 'new topic',
            }),
          };
        }
        // Direct Tier 3: plan-new-session (when no active candidates exist)
        if (userPayload.allowedScenes) {
          return {
            text: JSON.stringify({
              sceneId: 'frontend',
              workDir: frontendRepo,
              title: '前端顶栏样式调整',
              reason: 'matches yeaft-frontend repo',
            }),
          };
        }
        return { text: '{}' };
      },
    };

    bridge.__testSetSession({
      adapter: mockAdapter,
      trace: new NullTrace(),
      conversationStore: store,
      config: {
        model: 'proxy/main-model',
        decisionModel: 'proxy/decision-mini',
        maxOutputTokens: 1024,
      },
      toolRegistry: new ToolRegistry(),
      yeaftDir,
    });
    bridge.__testSetThreadClassifier(() => ({ decision: 'related', targetThreadId: null }));

    const allSent = () => [...sentFrames, ...ctx.outboundSendQueue.map(x => x.msg)];

    // Step A: Auto-route with empty allowedSessionIds -> Tier 3 creates a brand-new Session with LLM-chosen scene & workDir!
    const createdRes = await bridge.handleYeaftAutoRouteSend({
      id: 'msg_create_1',
      requestId: 'req_create_1',
      text: '帮我改一下 yeaft-frontend 的顶栏样式',
      _allowedSessionIds: [],
      _shareOwnerId: 'user-1',
    });
    expect(createdRes).toMatchObject({ decision: 'created', tier: 'create' });
    const createdSessionId = createdRes.sessionId;
    const createdSessions = snapshotSessions(yeaftDir);
    const createdMeta = createdSessions.find(s => s.id === createdSessionId);
    expect(createdMeta).toMatchObject({
      name: '前端顶栏样式调整',
      workDir: frontendRepo,
    });
    const routedCreateFrame = allSent().find(f => f.type === 'yeaft_session_routed' && f.requestId === 'req_create_1');
    expect(routedCreateFrame).toMatchObject({
      ok: true,
      sessionId: createdSessionId,
      decision: 'created',
      tier: 'create',
      sceneId: 'frontend',
      workDir: frontendRepo,
      decisionModel: 'proxy/decision-mini',
    });

    await bridge.__testDrainVpDrivers();

    // Verify turn-end live incremental index updated discovery.db immediately (even with just 1 turn = 2 messages!)
    await until(() => {
      const db = openDiscoveryStore(yeaftDir, { readOnly: true });
      if (!db) return false;
      try {
        const cards = listActiveSessionCards(db, yeaftDir, [createdSessionId]).cards;
        return cards.length === 1;
      } finally {
        db.close();
      }
    });

    // Also verify daily index sweep preserves fresh 2-message active cards within 5 days
    runDailySessionIndex(yeaftDir, Date.now(), { force: true });
    {
      const db = openDiscoveryStore(yeaftDir, { readOnly: true });
      try {
        expect(listActiveSessionCards(db, yeaftDir, [createdSessionId]).cards).toHaveLength(1);
      } finally {
        db.close();
      }
    }

    // Step B: Next message with `createdSessionId` in `_allowedSessionIds` matches Tier 2 (recent idle Session)!
    const tier2Res = await bridge.handleYeaftAutoRouteSend({
      id: 'msg_tier2_1',
      requestId: 'req_tier2_1',
      text: 'continue frontend header spacing',
      _allowedSessionIds: [createdSessionId],
      _shareOwnerId: 'user-1',
    });
    expect(tier2Res).toEqual({
      sessionId: createdSessionId,
      decision: 'matched',
      tier: 'recent',
    });
    await bridge.__testDrainVpDrivers();

    // Step C: Start a running turn in a second Session, then send a follow-up via auto-route -> Tier 1 matches running Session!
    const runningSession = createSessionFromSpec(yeaftDir, {
      name: 'DB Migration',
      sceneId: 'software',
      workDir: '',
    });
    refreshSingleSessionIndex(yeaftDir, createdSessionId, Date.now());
    const runningPromise = bridge.handleYeaftSessionSend({
      id: 'msg_run_root',
      sessionId: runningSession.id,
      text: 'HOLD_RUNNING_TASK: migrate users table',
    });
    // Ensure loop 1 is inside the adapter, not merely queued for startup.
    await until(() => adapterInputs.some(text => text.includes('HOLD_RUNNING_TASK')));
    const runningTurn = allSent().find(f => f.sessionId === runningSession.id && f.event?.type === 'vp_turn_start');

    // Ensure bridge classifier appends to the active thread
    bridge.__testSetThreadClassifier(({ runningThreads }) => ({
      decision: 'related',
      targetThreadId: runningThreads[0]?.threadId || null,
    }));

    // Seed TWO concurrent pending AskUser prompts on runningSession:
    // 1) A side instruction ("also add rollback SQL") must NOT settle either AskUser prompt,
    // 2) An explicit answer ("choose port 8080") must settle ONLY ask_port_2 AND persist the user's reply in transcript!
    let ask1Settled = false;
    const ask1Promise = bridge.__testHooks.seedPendingUserPrompt({
      requestId: 'ask_env_1',
      sessionId: runningSession.id,
      question: 'Which environment?',
      options: ['staging', 'prod'],
    }).then(res => { ask1Settled = true; return res; });
    let ask2Settled = false;
    const ask2Promise = bridge.__testHooks.seedPendingUserPrompt({
      requestId: 'ask_port_2',
      sessionId: runningSession.id,
      question: 'Which port should I bind?',
      options: ['3000', '8080'],
    }).then(res => { ask2Settled = true; return res; });

    const sessionIdsBeforeReject = snapshotSessions(yeaftDir).map(s => s.id);
    const decisionsBeforeReject = decisionCalls.length;
    for (const [id, input] of [
      ['new', { text: 'Start a new deployment', forceNew: true }],
      ['answer', { text: 'choose port 8080' }],
    ]) {
      const rejected = await bridge.handleYeaftAutoRouteSend({
        ...input, id: `msg_bad_${id}`, requestId: `req_bad_${id}`,
        quickSend: { model: 'not-a-model' },
        _allowedSessionIds: [runningSession.id], _shareOwnerId: 'user-1', _requestClientId: 'client-1',
      });
      expect(rejected).toBeNull();
      expect(allSent().filter(f => f.type === 'yeaft_session_routed' && f.requestId === `req_bad_${id}`)).toEqual([
        expect.objectContaining({ ok: false, code: 'invalid_quick_send', clientMessageId: `msg_bad_${id}`, _requestClientId: 'client-1' }),
      ]);
    }
    expect(snapshotSessions(yeaftDir).map(s => s.id)).toEqual(sessionIdsBeforeReject);
    expect(decisionCalls).toHaveLength(decisionsBeforeReject);
    expect(store.loadAllBySession(runningSession.id).some(r => r.content === 'choose port 8080')).toBe(false);

    const tier1Res = await bridge.handleYeaftAutoRouteSend({
      id: 'msg_tier1_1',
      requestId: 'req_tier1_1',
      text: 'also add rollback SQL to that migration',
      _allowedSessionIds: [createdSessionId, runningSession.id],
      _shareOwnerId: 'user-1',
    });
    expect(tier1Res).toEqual({
      sessionId: runningSession.id,
      decision: 'matched',
      tier: 'running',
    });
    expect(ask1Settled).toBe(false);
    const appendIndex = allSent().findIndex(f => f.event?.type === 'vp_thread_user_appended' && f.event.messageId === 'msg_tier1_1');
    const ackIndex = allSent().findIndex(f => f.type === 'yeaft_session_routed' && f.requestId === 'req_tier1_1');
    expect(appendIndex).toBeGreaterThanOrEqual(0);
    expect(ackIndex).toBeGreaterThan(appendIndex);
    expect(allSent()[appendIndex].event.turnId).toBe(runningTurn.event.turnId);
    expect(allSent()[ackIndex]).toMatchObject({ ok: true, delivery: 'appended' });
    expect(adapterInputs.some(text => text.includes('also add rollback SQL'))).toBe(false);

    // An intentional override asks for a distinct execution, not an implicit AskUser answer.
    writeFileSync(join(yeaftDir, 'config.json'), JSON.stringify({
      providers: [{ name: 'proxy', protocol: 'openai-responses', baseUrl: 'https://proxy.invalid/v1', apiKey: 'fixture', models: ['main-model', 'decision-mini'] }],
      primaryModel: 'proxy/main-model',
      decisionModel: 'proxy/decision-mini',
    }));
    const quickSend = bridge.handleYeaftAutoRouteSend({
      id: 'msg_explicit_override', requestId: 'req_explicit_override', text: 'choose port 8080 with override',
      quickSend: { model: 'proxy/main-model' }, _allowedSessionIds: [runningSession.id], _shareOwnerId: 'user-1',
      _requestClientId: 'composer-tab',
    });
    try {
      await until(() => classifyingQuickSend);
      const snapshots = () => allSent().filter(frame => frame.event?.type === 'vp_status_snapshot');
      const count = snapshots().length;
      await bridge.handleYeaftLoadHistory({ sessionId: runningSession.id, limit: 0,
        requestId: 'other-tab-history', _requestClientId: 'other-tab' });
      await until(() => snapshots().length > count);
      expect(snapshots().slice(count)).toEqual([expect.objectContaining({
        requestId: 'other-tab-history', _requestClientId: 'other-tab',
      })]);
      expect(allSent().some(f => f.requestId === 'req_explicit_override')).toBe(false);
    } finally { releaseQuickClassification(); await quickSend; }
    expect(allSent().find(f => f.type === 'yeaft_session_routed' && f.requestId === 'req_explicit_override')).toMatchObject({
      ok: true, delivery: 'queued', sessionId: runningSession.id,
    });
    expect(ask2Settled).toBe(false);

    const askAnswerRes = await bridge.handleYeaftAutoRouteSend({
      id: 'msg_tier1_ask',
      requestId: 'req_tier1_ask',
      text: 'choose port 8080',
      _allowedSessionIds: [createdSessionId, runningSession.id],
      _shareOwnerId: 'user-1',
    });
    expect(askAnswerRes).toEqual({
      sessionId: runningSession.id,
      decision: 'matched',
      tier: 'running',
      answeredAskUser: true,
    });
    expect(await ask2Promise).toEqual({ 'Which port should I bind?': 'choose port 8080' });
    expect(ask1Settled).toBe(false);
    // Only the valid text-only answer settles the question.
    expect(store.loadAllBySession(runningSession.id).some(r => r.role === 'user' && r.content === 'choose port 8080')).toBe(true);
    bridge.__testHooks.settlePendingUserPromptForTest('ask_env_1', { answers: { 'Which environment?': 'staging' } });
    await ask1Promise;

    // Security check: if runningSession.id is NOT in _allowedSessionIds, Tier 1 MUST NOT match it!
    const unauthorizedRes = await bridge.handleYeaftAutoRouteSend({
      id: 'msg_unauth_1',
      requestId: 'req_unauth_1',
      text: 'also add rollback SQL in the other workspace',
      _allowedSessionIds: [createdSessionId], // runningSession.id excluded
      _shareOwnerId: 'user-2',
    });
    expect(unauthorizedRes.sessionId).not.toBe(runningSession.id);

    holdRunningTurn();
    await runningPromise;
    await bridge.__testDrainVpDrivers();

    // The original execution opened a second adapter loop with the new input.
    // Neither a history row nor a new execution would satisfy this assertion.
    expect(adapterInputs.filter(text => text.includes('also add rollback SQL to that migration'))).toHaveLength(1);
    const runningStarts = allSent().filter(f => f.sessionId === runningSession.id && f.event?.type === 'vp_turn_start');
    expect(runningStarts.map(f => f.userTurnId)).toEqual(['msg_run_root', 'msg_explicit_override']);
    expect(allSent().find(f => f.sessionId === runningSession.id && f.event?.type === 'vp_thread_user_append_consumed')).toMatchObject({
      turnId: runningTurn.turnId,
      event: { preview: expect.stringContaining('also add rollback SQL') },
    });

    // Verify all Decision calls used configured decisionModel
    expect(decisionCalls.length).toBeGreaterThanOrEqual(3);
    expect(decisionCalls.every(c => c.model === 'proxy/decision-mini')).toBe(true);
  });

  it('keeps only the exact AskUser fast path, sends heuristics to the arbiter, falls back locally on arbiter failure, and keeps FTS5/task/IDF guards', async () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'yeaft-router-fastpath-'));
    const yeaftDir = join(tempRoot, 'yeaft');
    mkdirSync(yeaftDir, { recursive: true });
    seedDefaultVps(join(yeaftDir, 'virtual-persons'));
    const store = new ConversationStore(yeaftDir);

    const now = Date.now();
    const sProxy = createSessionFromSpec(yeaftDir, { name: 'Proxy-Server', sceneId: 'software', workDir: join(tempRoot, 'proxy') });
    const sTcm = createSessionFromSpec(yeaftDir, { name: 'ZhongYi', sceneId: 'general', workDir: join(tempRoot, 'zhongyi') });
    const sYeaft = createSessionFromSpec(yeaftDir, { name: 'Yeaft-Dev', sceneId: 'software', workDir: join(tempRoot, 'yeaft-app') });
    const sTask = createSessionFromSpec(yeaftDir, {
      name: 'Daily Report',
      workDir: join(tempRoot, 'inv'),
      task: { prompt: 'Generate daily market report', enabled: true, trigger: { type: 'manual' } },
    });

    const appendTurn = (sid, userText, assistantText, tsMs) => {
      store.appendBatch([
        { sessionId: sid, role: 'user', content: userText, time: new Date(tsMs - 20_000).toISOString() },
        { sessionId: sid, role: 'assistant', turnId: `t_${tsMs}`, responseKind: 'result', stopReason: 'end_turn', content: assistantText, time: new Date(tsMs).toISOString() },
      ]);
    };

    appendTurn(sProxy.id, '帮我把服务更新最新版本', '已将线上 copilot-proxy 升级到 v0.1.320', now - 4 * 3_600_000);
    appendTurn(sProxy.id, '查看 nginx upstream 超时配置', '已检查 upstream_timeout 参数', now - 3 * 3_600_000);
    appendTurn(sTcm.id, '黄帝内经五行脏腑子母关系和针灸补泻怎么对应？', '木火土金水相生，生我者为母，虚则补其母实则泻其子，已整理图谱。', now - 10 * 60_000);
    appendTurn(sTcm.id, '帮我生成一个中医饮食补泻海报 html', '已生成 wuxing-diet-poster.html，可直接预览。', now - 8 * 60_000);
    appendTurn(sYeaft.id, '排查 WebSocket 心跳和 session auto-route 超时问题', '已定位 auto-route 超时并缩短 prompt 体积。', now - 5 * 3_600_000);
    appendTurn(sTask.id, '每日投研早报定时汇总', '今日标普与纳斯达克早报已完成。', now - 2 * 60_000);

    expect(runDailySessionIndex(yeaftDir, now, { force: true })).toBe(true);

    // 1. Task sessions (Daily Report) are excluded from auto-route idle candidates even if in allowedSessionIds.
    const allowedIds = [sProxy.id, sTcm.id, sYeaft.id, sTask.id];
    const { candidates: idle } = collectRecentIdleCandidates(yeaftDir, {
      allowedSessionIds: allowedIds,
      query: '每日投研早报',
      now,
    });
    expect(idle.some(c => c.sessionId === sTask.id)).toBe(false);

    // 2. Relaxed FTS5 recalls natural-language Chinese queries where strict AND search returns 0 hits.
    const db = openDiscoveryStore(yeaftDir, { readOnly: true });
    try {
      const nlQuery = '那么各个器官的子母关系是什么？这个是不是和五行相关？';
      expect(searchDiscovery(db, yeaftDir, allowedIds, nlQuery, now, { activeWindowDays: 5 }).results).toHaveLength(0);
      const relaxed = searchDiscoveryRelaxed(db, yeaftDir, allowedIds, nlQuery, now, { activeWindowDays: 5 });
      expect(relaxed.results[0]?.sessionId).toBe(sTcm.id);
    } finally {
      db.close();
    }

    let llmCalls = 0;
    const llmPayloads = [];
    const countingAdapter = {
      async call(params) {
        llmCalls += 1;
        llmPayloads.push(JSON.parse(params.messages[0].content));
        return {
          text: JSON.stringify({
            decision: 'create',
            sessionId: null,
            answeredRequestId: null,
            confidence: 0.9,
            sceneId: 'general',
            workDir: '',
            title: '新话题',
            reason: 'mock_llm_fallback',
          }),
        };
      },
    };
    const failingAdapter = {
      async call() {
        throw new Error('provider unavailable');
      },
    };

    // 3. Lexical heuristics no longer pre-empt a working arbiter: a repeated
    // utterance, strong lexical overlap and a short continuation all reach the
    // LLM, which sees each candidate's turn state ordered most recent first.
    for (const text of ['帮我把服务更新最新版本', '脏腑五行相生和饮食补泻再帮我补充虚实症状', '你看看下面这个被挡住了啊']) {
      const before = llmCalls;
      const routed = await decideSessionAutoRoute({
        yeaftDir,
        text,
        allowedSessionIds: allowedIds,
        adapter: countingAdapter,
        config: { decisionModel: 'proxy/decision-mini' },
        now,
      });
      expect(llmCalls).toBe(before + 1);
      expect(routed).toMatchObject({ routeSource: 'llm', action: 'create' });
    }
    const turnStatePayload = llmPayloads.at(-1);
    expect(turnStatePayload.candidates.map(c => c.id)).not.toContain(sTask.id);
    expect(turnStatePayload.candidates[0]).toMatchObject({
      id: sTcm.id,
      status: 'replied',
      lastUser: { t: '帮我生成一个中医饮食补泻海报 html' },
      lastReply: { t: '已生成 wuxing-diet-poster.html，可直接预览。' },
    });
    expect(turnStatePayload.candidates[0].earlier.map(m => m.r)).toEqual(['u', 'a']);

    // 4. When the arbiter fails (provider error/timeout/invalid output), the
    // local scorer still continues an unmistakable owner instead of spawning a
    // context-less duplicate Session.
    const localFallback = async text => decideSessionAutoRoute({
      yeaftDir,
      text,
      allowedSessionIds: allowedIds,
      adapter: failingAdapter,
      config: { decisionModel: 'proxy/decision-mini' },
      now,
    });
    expect(await localFallback('帮我把服务更新最新版本')).toMatchObject({
      action: 'continue', sessionId: sProxy.id, routeSource: 'fallback', fastPathRule: 'exact_utterance', decisionModel: null,
    });
    expect(await localFallback('脏腑五行相生和饮食补泻再帮我补充虚实症状')).toMatchObject({
      action: 'continue', sessionId: sTcm.id, routeSource: 'fallback', decisionModel: null,
    });
    const shortFallback = await localFallback('你看看下面这个被挡住了啊');
    expect(shortFallback).toMatchObject({
      action: 'continue', sessionId: sTcm.id, routeSource: 'fallback', fastPathRule: 'sole_recent_continuation',
    });
    expect(shortFallback.reason).toMatch(/arbiter:decision_error/);

    // 6. Fast-Path Rule 0: Exact unambiguous pending AskUser option match -> 0 LLM calls!
    const callsBeforeAsk = llmCalls;
    const askHit = await decideSessionAutoRoute({
      yeaftDir,
      text: '8080',
      allowedSessionIds: allowedIds,
      runningSessions: [{
        sessionId: sYeaft.id,
        title: 'Yeaft-Dev',
        state: 'waiting_input',
        pendingQuestions: [{ requestId: 'ask_port_1', question: 'Bind which port?', options: ['3000', '8080'] }],
        recentMessages: [{ role: 'assistant', text: 'Bind which port?' }],
      }],
      adapter: countingAdapter,
      config: { decisionModel: 'proxy/decision-mini' },
      now,
    });
    expect(askHit).toMatchObject({
      action: 'continue',
      tier: 'running',
      sessionId: sYeaft.id,
      routeSource: 'fast_path',
      answeredQuestion: { requestId: 'ask_port_1' },
    });
    expect(llmCalls).toBe(callsBeforeAsk);

    // 7. Safety Guards: meta-diagnostic reference, explicit new-topic, and prefix-bearing new-topic queries
    // always reach the arbiter, and even the degraded local fallback never pulls them into a Session.
    const safeGuardQueries = [
      '你帮我看看ZhongYi这个session，它是正常终止吗？我感觉没给我response啊',
      '新开一个话题，帮我规划京都五天自由行路线',
      '可以帮我规划京都五天自由行路线吗？',
      '好的，帮我查一下英伟达财报',
      '帮我修复一下 nginx 的 502 错误',
      '这个报错怎么解决: ECONNREFUSED',
    ];
    for (const q of safeGuardQueries) {
      const beforeCalls = llmCalls;
      await decideSessionAutoRoute({
        yeaftDir,
        text: q,
        allowedSessionIds: allowedIds,
        adapter: countingAdapter,
        config: { decisionModel: 'proxy/decision-mini' },
        now,
      });
      expect(llmCalls).toBe(beforeCalls + 1);
      expect(await localFallback(q)).toMatchObject({ action: 'create', routeSource: 'fallback' });
    }

    // 7b. Multi-prompt & non-option AskUser deferral: Stage 0 MUST defer to Stage 1 LLM.
    for (const askCase of [
      {
        text: '8080',
        runningSessions: [{
          sessionId: sYeaft.id,
          title: 'Yeaft-Dev',
          state: 'waiting_input',
          pendingQuestions: [
            { requestId: 'ask_1', question: 'Port?', options: ['3000', '8080'] },
            { requestId: 'ask_2', question: 'Env?', options: ['dev', 'prod'] },
          ],
        }],
      },
      {
        text: 'prod',
        runningSessions: [
          {
            sessionId: sYeaft.id,
            title: 'Yeaft-Dev',
            state: 'waiting_input',
            pendingQuestions: [{ requestId: 'ask_a', question: 'Env?', options: ['dev', 'prod'] }],
          },
          {
            sessionId: sProxy.id,
            title: 'Proxy-Server',
            state: 'waiting_input',
            pendingQuestions: [{ requestId: 'ask_b', question: 'Env?', options: ['dev', 'prod'] }],
          },
        ],
      },
      {
        text: '帮我把服务更新最新版本',
        runningSessions: [{
          sessionId: sYeaft.id,
          title: 'Yeaft-Dev',
          state: 'waiting_input',
          pendingQuestions: [{ requestId: 'ask_c', question: 'Port?', options: ['3000', '8080'] }],
        }],
      },
    ]) {
      const beforeCalls = llmCalls;
      await decideSessionAutoRoute({
        yeaftDir,
        text: askCase.text,
        allowedSessionIds: allowedIds,
        runningSessions: askCase.runningSessions,
        adapter: countingAdapter,
        config: { decisionModel: 'proxy/decision-mini' },
        now,
      });
      expect(llmCalls).toBe(beforeCalls + 1);
      // An arbiter outage must never turn a reply to a pending AskUser into a
      // lexical guess (here the repeated utterance owned by Proxy-Server).
      const degraded = await decideSessionAutoRoute({
        yeaftDir,
        text: askCase.text,
        allowedSessionIds: allowedIds,
        runningSessions: askCase.runningSessions,
        adapter: failingAdapter,
        config: { decisionModel: 'proxy/decision-mini' },
        now,
      });
      expect(degraded).toMatchObject({ action: 'create', routeSource: 'fallback' });
      expect(degraded.answeredQuestion).toBeUndefined();
    }

    // 7c. Stage 1 unauthorized sessionId rejection & explicit preferredWorkDir/preferredSceneId precedence.
    const repoDir = join(tempRoot, 'yeaft-app');
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(join(repoDir, 'package.json'), JSON.stringify({ name: 'yeaft-app' }));
    ensureWorkspaceFoldersSnapshot(yeaftDir, { roots: [tempRoot], force: true });
    const hijackingAdapter = {
      async call() {
        return {
          text: JSON.stringify({
            decision: 'match',
            sessionId: 'unauthorized_other_owner_session',
            confidence: 0.99,
            sceneId: 'software',
            workDir: repoDir,
            title: '规划新任务',
            reason: 'hallucinated id',
          }),
        };
      },
    };
    const rejectedMatch = await decideSessionAutoRoute({
      yeaftDir,
      text: '新开一个话题写一篇周报',
      allowedSessionIds: allowedIds,
      preferredSceneId: 'writing',
      preferredWorkDir: '', // explicit empty workDir must suppress LLM-selected repoDir
      adapter: hijackingAdapter,
      config: { decisionModel: 'proxy/decision-mini' },
      now,
    });
    const defaultSharedWorkspace = join(yeaftDir, 'workspace');
    expect(rejectedMatch).toMatchObject({
      action: 'create',
      sessionId: null,
      sceneId: 'writing',
      workDir: defaultSharedWorkspace,
      title: '规划新任务',
    });
    expect(rejectedMatch.workDir).not.toBe(repoDir);
    expect(existsSync(defaultSharedWorkspace) && statSync(defaultSharedWorkspace).isDirectory()).toBe(true);

    // 7d. Non-BMP CJK surrogate-pair bigram recall (e.g. 𠮷野家)
    appendTurn(sTcm.id, '研究𠮷野山古籍草药记录', '已整理𠮷野山药材笔记', now - 60_000);
    expect(refreshSingleSessionIndex(yeaftDir, sTcm.id, now)).toBe(true);
    const dbBmp = openDiscoveryStore(yeaftDir, { readOnly: true });
    try {
      const bmpHits = searchDiscoveryRelaxed(dbBmp, yeaftDir, allowedIds, '查一下𠮷野相关的古籍笔记', now, { activeWindowDays: 5 });
      expect(bmpHits.results[0]?.sessionId).toBe(sTcm.id);
    } finally {
      dbBmp.close();
    }

    // 8. Scale-invariant IDF guard: adding 20 distractor sessions must NOT cause generic words to false-trigger fast-path!
    const baseCandidates = [
      {
        sessionId: 's_dev',
        title: 'App-Dev',
        workDir: '/tmp/app',
        activeAt: now - 30 * 60_000,
        windowMessages: [
          { role: 'user', text: '把版本发布日志改成更简洁的更新说明', createdAt: now - 35 * 60_000 },
          { role: 'assistant', text: '已完成最新版本的日志更新与发布。', createdAt: now - 30 * 60_000 },
        ],
      },
      ...Array.from({ length: 20 }, (_, i) => ({
        sessionId: `s_dist_${i}`,
        title: `Topic-${i}`,
        workDir: '',
        activeAt: now - (3 + i) * 3_600_000,
        windowMessages: [
          { role: 'user', text: `完全不相关的主题讨论编号 alpha${i}`, createdAt: now - (3 + i) * 3_600_000 },
          { role: 'assistant', text: `回复主题内容 beta${i}`, createdAt: now - (3 + i) * 3_600_000 },
        ],
      })),
    ];
    const { scored, metaExcluded } = scoreRouteCandidates({
      query: '帮我把这段产品发布说明改成更克制、没有营销味的中文更新日志',
      candidates: baseCandidates,
      now,
    });
    const genericQuery = '帮我把这段产品发布说明改成更克制、没有营销味的中文更新日志';
    expect(tryFastPathRoute({ query: genericQuery, scoredCandidates: scored })).toBeNull();
    expect(tryLocalFallbackRoute({ query: genericQuery, scoredCandidates: scored, metaExcluded })).toBeNull();

    // 9. A Session recalled from beyond the window keeps its FTS match for the arbiter even on weak overlap.
    const quiet = {
      title: 'Archive',
      activeAt: now - 9 * 24 * 3_600_000,
      matchedOlderSnippet: '旧会话里讨论过的发布说明模板',
      windowMessages: [{ role: 'assistant', text: '已整理模板。', createdAt: now - 9 * 24 * 3_600_000 }],
    };
    const { scored: quietScored } = scoreRouteCandidates({
      query: '发布说明',
      candidates: [
        { ...quiet, sessionId: 's_quiet_outside', outsideWindow: true },
        { ...quiet, sessionId: 's_quiet_inside' },
      ],
      now,
    });
    expect(quietScored.find(c => c.sessionId === 's_quiet_outside').matchedOlderSnippet).toBe('旧会话里讨论过的发布说明模板');
    expect(quietScored.find(c => c.sessionId === 's_quiet_inside').matchedOlderSnippet).toBe('');
  });

  it('routes new-topic, quiet older, parallel running and AskUser messages through one arbiter call with per-Session turn state', async () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'yeaft-route-scenarios-'));
    const yeaftDir = join(tempRoot, 'yeaft');
    const workspaceRoot = join(tempRoot, 'workspaces');
    const appRepo = join(workspaceRoot, 'family-app');
    mkdirSync(appRepo, { recursive: true });
    writeFileSync(join(appRepo, 'package.json'), JSON.stringify({ name: 'family-app' }));
    ensureWorkspaceFoldersSnapshot(yeaftDir, { roots: [workspaceRoot] });
    seedDefaultVps(join(yeaftDir, 'virtual-persons'));
    const store = new ConversationStore(yeaftDir);
    const now = Date.now();
    const DAY = 24 * 3_600_000;

    const sLimit = createSessionFromSpec(yeaftDir, { name: 'Daily-Limit', sceneId: 'software', workDir: appRepo });
    const sAlert = createSessionFromSpec(yeaftDir, { name: 'Safety-Alert', sceneId: 'software', workDir: appRepo });
    const sProxy = createSessionFromSpec(yeaftDir, { name: 'Proxy-Server', sceneId: 'software', workDir: join(tempRoot, 'proxy') });
    const sArchive = createSessionFromSpec(yeaftDir, { name: 'Image-Policy', sceneId: 'software', workDir: appRepo });
    const turn = (sid, userText, reply, tsMs) => store.appendBatch([
      { sessionId: sid, role: 'user', content: userText, time: new Date(tsMs - 30_000).toISOString() },
      ...(reply ? [{ sessionId: sid, role: 'assistant', turnId: `t_${sid}_${tsMs}`, responseKind: 'result', stopReason: 'end_turn', content: reply, time: new Date(tsMs).toISOString() }] : []),
    ]);
    // Quiet for 8 days: outside the 5-day active window.
    turn(sArchive.id, '图片生成被家长管控拦截后，错误文案为什么进了 conversation.Messages？', 'BotConnection 兜底把异常文案写成了一条普通 Chat 消息。', now - 8 * DAY);
    turn(sArchive.id, '那前端展示和模型上下文要怎么分开？', '建议单独记录失败状态，不要伪装成 assistant 聊天消息塞给下一轮模型。', now - 8 * DAY + 120_000);
    turn(sLimit.id, 'Settings PATCH 传 null 能清除每日限额吗？', '可以，SDF 上实测家长和孩子都读回 null。', now - 3 * 3_600_000);
    turn(sLimit.id, '所以目前 API 都是 work 的对吗？', '对，设限和清除都通过了，ChildActivity heartbeat 还没验证。', now - 2 * 3_600_000);
    turn(sAlert.id, 'IC3 推送卡在哪？', '卡在跨用户写家长的 Activity Feed。', now - 50 * 60_000);
    turn(sAlert.id, '那要怎么推进？', '最慢的是等 IC3 答复，要不要我先起草给 Rong 的 Teams 消息？', now - 40 * 60_000);
    turn(sProxy.id, '升级 docker 服务到最新', '已升级到 0.1.324，旧容器 0.1.319 还在，要我删掉吗？', now - 20 * 60_000);
    turn(sProxy.id, '先看下磁盘占用', '还剩 41 GB，旧镜像占 3 GB。', now - 15 * 60_000);
    turn(sProxy.id, '删掉吧', null, now - 5 * 60_000); // Interrupted: no final reply.
    expect(runDailySessionIndex(yeaftDir, now, { force: true })).toBe(true);
    const allowedIds = [sLimit.id, sAlert.id, sProxy.id, sArchive.id];

    const payloads = [];
    let scripted = null;
    const arbiter = {
      async call(params) {
        const payload = JSON.parse(params.messages[0].content);
        payloads.push(payload);
        return { text: JSON.stringify(scripted(payload)) };
      },
    };
    const route = (text, extra = {}) => decideSessionAutoRoute({
      yeaftDir,
      text,
      allowedSessionIds: allowedIds,
      adapter: arbiter,
      config: { decisionModel: 'proxy/decision-mini' },
      now,
      ...extra,
    });

    // 1. New topic: one call plans the new Session; candidates arrive most recent first with turn state.
    scripted = () => ({ decision: 'create', sessionId: null, answeredRequestId: null, confidence: 0.92, sceneId: 'software', workDir: appRepo, title: 'Session 导出 Markdown', reason: 'new feature' });
    const created = await route('family-app 里新做一个功能：把 Session 导出成 Markdown 文件下载');
    expect(created).toMatchObject({ action: 'create', tier: 'create', sceneId: 'software', workDir: appRepo, routeSource: 'llm' });
    const firstPayload = payloads.at(-1);
    expect(firstPayload.candidates.map(c => c.id).slice(0, 3)).toEqual([sProxy.id, sAlert.id, sLimit.id]);
    expect(firstPayload.candidates[0]).toMatchObject({
      status: 'interrupted',
      lastUser: { t: '删掉吧', age: '6m ago' },
      lastReply: { t: '还剩 41 GB，旧镜像占 3 GB。', age: '15m ago' },
    });
    expect(firstPayload.candidates[1]).toMatchObject({ status: 'replied', lastReply: { t: expect.stringContaining('要不要我先起草给 Rong') } });

    // 2. A quiet older Session (beyond the 5-day window) stays reachable when the text clearly returns to it.
    scripted = payload => ({ decision: 'match', sessionId: payload.candidates.find(c => c.title === 'Image-Policy')?.id || null, answeredRequestId: null, confidence: 0.86, reason: 'returns to error-message persistence' });
    const older = await route('错误文案伪装成 Chat 消息塞进 conversation.Messages 的问题，帮我写修复方案');
    expect(older).toMatchObject({ action: 'continue', tier: 'recent', sessionId: sArchive.id, routeSource: 'llm' });
    expect(payloads.at(-1).candidates.find(c => c.id === sArchive.id)).toMatchObject({
      age: '8d ago',
      status: 'replied',
      olderMatch: expect.stringContaining('conversation.Messages'),
    });

    // 3. Several running Sessions: live progress is the reply the user reacts to, and a running match keeps tier "running".
    const running = [
      { sessionId: sAlert.id, title: 'Safety-Alert', state: 'running', recentMessages: [{ role: 'user', text: '起草吧' }, { role: 'assistant', text: '正在起草给 Rong 的 Teams 消息…' }] },
      { sessionId: sLimit.id, title: 'Daily-Limit', state: 'running', recentMessages: [{ role: 'user', text: 'heartbeat 也验证一下' }, { role: 'assistant', text: '正在 SDF 上验证清除限额后的 heartbeat…' }] },
    ];
    scripted = payload => ({ decision: 'match', sessionId: payload.candidates.find(c => c.lastReply?.t.includes('heartbeat'))?.id, answeredRequestId: null, confidence: 0.88, reason: 'supplements heartbeat verification' });
    const supplement = await route('验证的时候用孩子测试账号，别用家长账号', { runningSessions: running });
    expect(supplement).toMatchObject({ action: 'continue', tier: 'running', sessionId: sLimit.id });
    const runningView = payloads.at(-1).candidates.filter(c => c.status === 'running').map(c => [c.id, c.lastReply.t]);
    expect(runningView).toEqual(expect.arrayContaining([
      [sAlert.id, '正在起草给 Rong 的 Teams 消息…'],
      [sLimit.id, '正在 SDF 上验证清除限额后的 heartbeat…'],
    ]));

    // 4. AskUser: pending prompts are listed per Session; an answeredRequestId borrowed from another
    // Session is dropped, while the matched Session's own requestId settles its prompt.
    const waiting = [
      { sessionId: sAlert.id, title: 'Safety-Alert', state: 'waiting_input', pendingQuestions: [{ requestId: 'ask_alert_env', question: 'IC3 适配器先部署到哪个环境？', options: ['dev', 'prod'] }] },
      { sessionId: sProxy.id, title: 'Proxy-Server', state: 'waiting_input', pendingQuestions: [{ requestId: 'ask_proxy_delete', question: '旧容器 0.1.319 要删除吗？', options: ['删除', '保留'] }] },
    ];
    scripted = () => ({ decision: 'match', sessionId: sProxy.id, answeredRequestId: 'ask_alert_env', confidence: 0.95, reason: 'answers delete prompt' });
    const borrowed = await route('旧容器删了吧，留着没用', { runningSessions: waiting });
    expect(borrowed).toMatchObject({ action: 'continue', tier: 'running', sessionId: sProxy.id, answeredQuestion: null });
    expect(payloads.at(-1).candidates.find(c => c.id === sProxy.id)).toMatchObject({
      status: 'waiting_input',
      pendingQuestions: [{ requestId: 'ask_proxy_delete', options: ['删除', '保留'] }],
    });
    scripted = () => ({ decision: 'match', sessionId: sProxy.id, answeredRequestId: 'ask_proxy_delete', confidence: 0.95, reason: 'answers delete prompt' });
    const answered = await route('旧容器删了吧，留着没用', { runningSessions: waiting });
    expect(answered).toMatchObject({ sessionId: sProxy.id, answeredQuestion: { requestId: 'ask_proxy_delete' } });
    expect(payloads).toHaveLength(5);

    // 5. Idle-first preference: waiting_input comes first, then non-running (replied/interrupted),
    // then busy running last; a mid-confidence running match (<0.8) is downgraded to create.
    const mixedRunning = [
      { sessionId: sAlert.id, title: 'Safety-Alert', state: 'running', recentMessages: [{ role: 'user', text: '起草吧' }, { role: 'assistant', text: '正在起草…' }] },
      { sessionId: sProxy.id, title: 'Proxy-Server', state: 'waiting_input', pendingQuestions: [{ requestId: 'ask_proxy_env', question: '先重启哪个节点？', options: ['a', 'b'] }] },
    ];
    scripted = () => ({ decision: 'match', sessionId: sAlert.id, answeredRequestId: null, confidence: 0.72, reason: 'same repo loose guess' });
    const protectedFromRunning = await route('family-app 里顺便看看登录页文案怎么改', { runningSessions: mixedRunning });
    expect(protectedFromRunning).toMatchObject({ action: 'create', tier: 'create', sessionId: null });
    const mixedOrder = payloads.at(-1).candidates.map(c => `${c.id}:${c.status}`);
    expect(mixedOrder[0]).toBe(`${sProxy.id}:waiting_input`);
    expect(mixedOrder.at(-1)).toBe(`${sAlert.id}:running`);
    expect(mixedOrder.slice(1, -1).every(entry => !entry.endsWith(':running'))).toBe(true);
  });

  it('prefers non-running Sessions in scoring, LLM candidate slots, and degraded local fallback unless running context is explicit', () => {
    const now = Date.now();
    // 1. Equal lexical overlap: idle Session outranks busy running Session (running does not win via age=0).
    const runningCand = {
      sessionId: 's_busy_run',
      title: 'Repo-Work',
      workDir: '/tmp/repo',
      isRunning: true,
      state: 'running',
      activeAt: now,
      windowMessages: [
        { role: 'user', text: '排查 billing-worker webhook 重试队列延迟', createdAt: now - 30_000 },
        { role: 'assistant', text: '正在查看 billing-worker 重试队列日志…', createdAt: now - 5_000 },
      ],
    };
    const idleCand = {
      sessionId: 's_idle_ready',
      title: 'Repo-Work',
      workDir: '/tmp/repo',
      isRunning: false,
      state: 'idle',
      activeAt: now - 20 * 60_000,
      windowMessages: [
        { role: 'user', text: '排查 billing-worker webhook 重试队列延迟', createdAt: now - 25 * 60_000 },
        { role: 'assistant', text: '已定位 billing-worker 重试队列延迟原因。', createdAt: now - 20 * 60_000 },
      ],
    };
    expect(isBusyRunningCandidate(runningCand)).toBe(true);
    expect(isBusyRunningCandidate(idleCand)).toBe(false);
    expect(isBusyRunningCandidate({ ...runningCand, state: 'waiting_input', pendingQuestions: [{ requestId: 'q1', question: '继续？' }] })).toBe(false);

    const { scored: tieScored } = scoreRouteCandidates({
      query: '帮我看下 billing-worker 重试队列配置',
      candidates: [runningCand, idleCand],
      now,
    });
    expect(tieScored[0].sessionId).toBe('s_idle_ready');

    // 2. LLM candidate selection reserves at least half of slots for idle Sessions even when many Sessions are running.
    const manyScored = [
      ...Array.from({ length: 6 }, (_, i) => ({
        sessionId: `s_run_${i}`,
        isRunning: true,
        state: 'running',
        ageMs: i * 1000,
        totalScore: 10 - i,
      })),
      ...Array.from({ length: 5 }, (_, i) => ({
        sessionId: `s_idle_${i}`,
        isRunning: false,
        state: 'idle',
        ageMs: (i + 1) * 60_000,
        totalScore: 5 - i,
      })),
    ];
    const selected = selectCandidatesForLlm({ scoredCandidates: manyScored, maxTotal: 8 });
    const selectedIdle = selected.filter(c => !c.isRunning);
    const selectedRunning = selected.filter(c => c.isRunning);
    expect(selected).toHaveLength(8);
    expect(selectedIdle.length).toBeGreaterThanOrEqual(4);
    expect(selectedRunning.length).toBeLessThanOrEqual(4);

    // 3. Degraded local fallback: loose lexical match on a busy running Session returns null instead of interrupting it.
    const looseRunning = {
      sessionId: 's_run_only',
      title: 'Cluster-Ops',
      workDir: '/tmp/ops',
      isRunning: true,
      state: 'running',
      activeAt: now,
      windowMessages: [
        { role: 'user', text: '检查 k8s-ingress cert-manager 证书续期失败原因', createdAt: now - 60_000 },
        { role: 'assistant', text: '正在检查 k8s-ingress 和 cert-manager 事件…', createdAt: now - 10_000 },
      ],
    };
    const distractor = {
      sessionId: 's_idle_other',
      title: 'Notes',
      workDir: '',
      isRunning: false,
      state: 'idle',
      activeAt: now - 4 * 3_600_000,
      windowMessages: [
        { role: 'user', text: '整理一下周末旅行清单', createdAt: now - 4 * 3_600_000 },
        { role: 'assistant', text: '好的，已经整理好。', createdAt: now - 4 * 3_600_000 },
      ],
    };
    const { scored: looseScored } = scoreRouteCandidates({
      query: '顺便查一下 cert-manager 文档里怎么配新的域名',
      candidates: [looseRunning, distractor],
      now,
    });
    expect(tryLocalFallbackRoute({ query: '顺便查一下 cert-manager 文档里怎么配新的域名', scoredCandidates: looseScored })).toBeNull();

    // 4. Degraded local fallback: non-pure short anaphoric query does not interrupt a sole busy running Session,
    // while a pure standalone nudge ("继续") still matches it.
    const { scored: soleRunningScored } = scoreRouteCandidates({
      query: '那这个配置也生成了吗',
      candidates: [looseRunning, distractor],
      now,
    });
    expect(tryLocalFallbackRoute({ query: '那这个配置也生成了吗', scoredCandidates: soleRunningScored })).toBeNull();
    const { scored: pureNudgeScored } = scoreRouteCandidates({
      query: '继续',
      candidates: [looseRunning, distractor],
      now,
    });
    expect(tryLocalFallbackRoute({ query: '继续', scoredCandidates: pureNudgeScored })).toMatchObject({
      sessionId: 's_run_only',
      tier: 'running',
      fastPathRule: 'sole_recent_continuation',
    });

    // 5. Degraded local fallback: repeating an *earlier* turn of a busy running Session must NOT
    // interrupt its unrelated in-flight turn, whereas repeating its *current* active turn still matches.
    const busyMultiTurn = {
      sessionId: 's_busy_multi',
      title: 'Multi-Task',
      workDir: '/tmp/app',
      isRunning: true,
      state: 'running',
      activeAt: now,
      windowMessages: [
        { role: 'user', text: '把 invoice-pdf-exporter 的字体加载超时改成 30 秒', createdAt: now - 30 * 60_000 },
        { role: 'assistant', text: '已将 invoice-pdf-exporter 字体加载超时调整为 30 秒。', createdAt: now - 25 * 60_000 },
        { role: 'user', text: '现在帮我重写 oauth-pkce-verifier 的 PKCE 校验逻辑', createdAt: now - 60_000 },
        { role: 'assistant', text: '正在修改 oauth-pkce-verifier 的 PKCE 校验逻辑…', createdAt: now - 5_000 },
      ],
    };
    const { scored: oldTurnExactScored } = scoreRouteCandidates({
      query: '把 invoice-pdf-exporter 的字体加载超时改成 30 秒',
      candidates: [busyMultiTurn, distractor],
      now,
    });
    expect(oldTurnExactScored[0].exactUtteranceMatch).toBe(true);
    expect(oldTurnExactScored[0].activeTurnExactMatch).toBe(false);
    expect(tryLocalFallbackRoute({
      query: '把 invoice-pdf-exporter 的字体加载超时改成 30 秒',
      scoredCandidates: oldTurnExactScored,
    })).toBeNull();

    const { scored: activeTurnExactScored } = scoreRouteCandidates({
      query: '现在帮我重写 oauth-pkce-verifier 的 PKCE 校验逻辑',
      candidates: [busyMultiTurn, distractor],
      now,
    });
    expect(activeTurnExactScored[0].activeTurnExactMatch).toBe(true);
    expect(tryLocalFallbackRoute({
      query: '现在帮我重写 oauth-pkce-verifier 的 PKCE 校验逻辑',
      scoredCandidates: activeTurnExactScored,
    })).toMatchObject({
      sessionId: 's_busy_multi',
      fastPathRule: 'exact_utterance',
    });

    // 5b. Shared 20-char normalized prefix with a different target must NOT qualify as
    // activeTurnExactMatch for a busy running Session.
    const busySharedPrefix = {
      sessionId: 's_busy_prefix',
      title: 'Config-Work',
      workDir: '/tmp/app',
      isRunning: true,
      state: 'running',
      activeAt: now,
      windowMessages: [
        { role: 'user', text: 'Please update the configuration for OAuth login callback', createdAt: now - 30_000 },
        { role: 'assistant', text: 'Updating OAuth login callback configuration…', createdAt: now - 5_000 },
      ],
    };
    const { scored: sharedPrefixScored } = scoreRouteCandidates({
      query: 'Please update the configuration for invoice exports',
      candidates: [busySharedPrefix, distractor],
      now,
    });
    expect(sharedPrefixScored[0].activeTurnExactMatch).toBe(false);
    expect(tryLocalFallbackRoute({
      query: 'Please update the configuration for invoice exports',
      scoredCandidates: sharedPrefixScored,
    })).toBeNull();

    // 6. Saturated waiting_input list (limit=8, 6 waiting + 2 idle + stale-history busy + active-turn-anchored busy):
    // waiting_input (including state-only and legacy pendingQuestion) keep priority, idle keeps >=1 slot,
    // and the sole busy exception slot goes to the *active-turn* anchored busy Session rather than stale history.
    expect(isWaitingInputCandidate({ sessionId: 'w_state', isRunning: false, state: 'waiting_input' })).toBe(true);
    expect(isWaitingInputCandidate({ sessionId: 'w_legacy', isRunning: false, pendingQuestion: { requestId: 'q_old', question: '确认？' } })).toBe(true);
    const saturatedScored = [
      {
        sessionId: 's_busy_stale_history',
        isRunning: true,
        state: 'running',
        ageMs: 1000,
        exactUtteranceMatch: true,
        activeTurnExactMatch: false,
        normLex: 6.0,
        activeTurnNormLex: 0,
        distinctiveHits: 4,
        activeTurnDistinctiveHits: 0,
        uniqueHits: 3,
        activeTurnUniqueHits: 0,
        totalScore: 25,
      },
      {
        sessionId: 's_busy_active_anchor',
        isRunning: true,
        state: 'running',
        ageMs: 2000,
        exactUtteranceMatch: true,
        activeTurnExactMatch: true,
        normLex: 4.5,
        activeTurnNormLex: 4.5,
        distinctiveHits: 3,
        activeTurnDistinctiveHits: 3,
        uniqueHits: 2,
        activeTurnUniqueHits: 2,
        totalScore: 15,
      },
      ...Array.from({ length: 4 }, (_, i) => ({
        sessionId: `s_wait_${i}`,
        isRunning: true,
        state: 'waiting_input',
        pendingQuestions: [{ requestId: `q_${i}`, question: `问题 ${i}` }],
        ageMs: (i + 1) * 5000,
        totalScore: 2,
      })),
      { sessionId: 's_wait_state_only', isRunning: false, state: 'waiting_input', ageMs: 30_000, totalScore: 1.5 },
      { sessionId: 's_wait_legacy', isRunning: false, pendingQuestion: { requestId: 'q_leg', question: '旧格式问题？' }, ageMs: 35_000, totalScore: 1.2 },
      { sessionId: 's_idle_top', isRunning: false, state: 'idle', ageMs: 60_000, totalScore: 3 },
      { sessionId: 's_idle_second', isRunning: false, state: 'idle', ageMs: 120_000, totalScore: 1 },
    ];
    const saturatedSelected = selectCandidatesForLlm({ scoredCandidates: saturatedScored, maxTotal: 8 });
    const saturatedIds = saturatedSelected.map(c => c.sessionId);
    expect(saturatedSelected).toHaveLength(8);
    expect(saturatedIds).toContain('s_wait_state_only');
    expect(saturatedIds).toContain('s_wait_legacy');
    expect(saturatedIds).toContain('s_busy_active_anchor');
    expect(saturatedIds).not.toContain('s_busy_stale_history');
    expect(saturatedIds).toContain('s_idle_top');
  });

  it('isolates per-session scan budgets in runDailySessionIndex and supports fast multi-segment incremental refresh', () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'yeaft-idx-iso-'));
    const yeaftDir = join(tempRoot, 'yeaft');
    mkdirSync(yeaftDir, { recursive: true });
    seedDefaultVps(join(yeaftDir, 'virtual-persons'));
    const store = new ConversationStore(yeaftDir);
    const now = Date.now();

    const sA = createSessionFromSpec(yeaftDir, { name: 'Session-A', sceneId: 'software' });
    const sB = createSessionFromSpec(yeaftDir, { name: 'Session-B', sceneId: 'general' });

    for (let i = 0; i < 3; i += 1) {
      store.appendBatch([
        { sessionId: sA.id, role: 'user', content: `Alpha topic question ${i}`, time: new Date(now - (10 - i) * 60_000).toISOString() },
        { sessionId: sA.id, role: 'assistant', turnId: `ta_${i}`, responseKind: 'result', stopReason: 'end_turn', content: `Alpha answer ${i}`, time: new Date(now - (9 - i) * 60_000).toISOString() },
        { sessionId: sB.id, role: 'user', content: `Beta topic question ${i}`, time: new Date(now - (8 - i) * 60_000).toISOString() },
        { sessionId: sB.id, role: 'assistant', turnId: `tb_${i}`, responseKind: 'result', stopReason: 'end_turn', content: `Beta answer ${i}`, time: new Date(now - (7 - i) * 60_000).toISOString() },
      ]);
    }

    // Even if sA's scan exhausts budget, sB is isolated and still gets indexed!
    const partialFailScan = (scanRoot, telemetry) => {
      const inner = createAgentHistoryScan(scanRoot, telemetry);
      return {
        ...inner,
        list(dir, suffix) {
          if (String(dir).includes(sA.id)) {
            telemetry.scanIncomplete = true;
            return null;
          }
          return inner.list(dir, suffix);
        },
        stopped: () => Boolean(telemetry.scanIncomplete || inner.stopped()),
      };
    };
    expect(runDailySessionIndex(yeaftDir, now, { force: true, createScan: partialFailScan })).toBe(true);
    {
      const dbPartial = openDiscoveryStore(yeaftDir, { readOnly: true });
      try {
        const cards = listActiveSessionCards(dbPartial, yeaftDir, [sA.id, sB.id], now).cards;
        expect(cards.map(c => c.sessionId)).toEqual([sB.id]);
        // Partial sweep must NOT advance index_state so the next sweep retries sA.
        expect(dbPartial.prepare('SELECT indexed_at FROM index_state WHERE id = 1').get()).toBeUndefined();
      } finally {
        dbPartial.close();
      }
    }

    // Full sweep indexes both, and incremental single-session refresh picks up new turns immediately.
    expect(runDailySessionIndex(yeaftDir, now, { force: true })).toBe(true);
    store.appendBatch([
      { sessionId: sB.id, role: 'user', content: 'Beta unique keyword QUARTZ_DELTA', time: new Date(now + 1000).toISOString() },
      { sessionId: sB.id, role: 'assistant', turnId: 'tb_new', responseKind: 'result', stopReason: 'end_turn', content: 'Delta confirmed', time: new Date(now + 2000).toISOString() },
    ]);
    expect(refreshSingleSessionIndex(yeaftDir, sB.id, now + 3000)).toBe(true);
    const db = openDiscoveryStore(yeaftDir, { readOnly: true });
    try {
      const hits = searchDiscovery(db, yeaftDir, [sA.id, sB.id], 'QUARTZ_DELTA', now + 3000);
      expect(hits.results.map(r => r.sessionId)).toEqual([sB.id]);
    } finally {
      db.close();
    }

    // Multi-segment (>=3 segments) delta slice: verify refreshSingleSessionIndex skips segment 1!
    const sMulti = createSessionFromSpec(yeaftDir, { name: 'Multi-Seg', sceneId: 'software' });
    const convDir = join(yeaftDir, 'sessions', sMulti.id, 'conversation');
    const segDir = join(convDir, 'segments');
    mkdirSync(segDir, { recursive: true });
    const writeSeg = (file, rows) => {
      const body = `${rows.map(r => JSON.stringify(r)).join('\n')}\n`;
      writeFileSync(join(segDir, file), body);
      return Buffer.byteLength(body);
    };
    const mkRow = (seqNum, role, content, tsMs) => ({
      id: `m${String(seqNum).padStart(4, '0')}`,
      seq: seqNum,
      sessionId: sMulti.id,
      role,
      ...(role === 'assistant' ? { turnId: `tm_${seqNum}`, responseKind: 'result', stopReason: 'end_turn' } : {}),
      content,
      time: new Date(tsMs).toISOString(),
    });
    const b1 = writeSeg('000001.jsonl', [
      mkRow(1, 'user', 'Seg1 alpha SEG1_OLD_TOKEN', now - 60_000),
      mkRow(2, 'assistant', 'Seg1 reply', now - 59_000),
    ]);
    const b2 = writeSeg('000002.jsonl', [
      mkRow(3, 'user', 'Seg2 beta question', now - 50_000),
      mkRow(4, 'assistant', 'Seg2 reply', now - 49_000),
    ]);
    const b3 = writeSeg('000003.jsonl', [
      mkRow(5, 'user', 'Seg3 gamma question', now - 40_000),
      mkRow(6, 'assistant', 'Seg3 reply', now - 39_000),
    ]);
    writeFileSync(join(convDir, 'index.json'), JSON.stringify({
      version: 1,
      streamId: 'stream-multi',
      revision: 3,
      nextSeq: 7,
      totalMessages: 6,
      segments: [
        { file: '000001.jsonl', firstSeq: 1, lastSeq: 2, count: 2, bytes: b1 },
        { file: '000002.jsonl', firstSeq: 3, lastSeq: 4, count: 2, bytes: b2 },
        { file: '000003.jsonl', firstSeq: 5, lastSeq: 6, count: 2, bytes: b3 },
      ],
    }));
    writeFileSync(join(convDir, 'lineage.json'), JSON.stringify({ streamId: 'stream-multi' }));

    expect(refreshSingleSessionIndex(yeaftDir, sMulti.id, now)).toBe(true);

    // Append turn 4 into segment 3 and verify delta refresh skips 000001.jsonl completely!
    const b3Updated = writeSeg('000003.jsonl', [
      mkRow(5, 'user', 'Seg3 gamma question', now - 40_000),
      mkRow(6, 'assistant', 'Seg3 reply', now - 39_000),
      mkRow(7, 'user', 'Seg3 delta DELTA_SLICE_TOKEN', now - 10_000),
      mkRow(8, 'assistant', 'Seg3 delta reply', now - 9_000),
    ]);
    writeFileSync(join(convDir, 'index.json'), JSON.stringify({
      version: 1,
      streamId: 'stream-multi',
      revision: 4,
      nextSeq: 9,
      totalMessages: 8,
      segments: [
        { file: '000001.jsonl', firstSeq: 1, lastSeq: 2, count: 2, bytes: b1 },
        { file: '000002.jsonl', firstSeq: 3, lastSeq: 4, count: 2, bytes: b2 },
        { file: '000003.jsonl', firstSeq: 5, lastSeq: 8, count: 4, bytes: b3Updated },
      ],
    }));

    const readFiles = [];
    const spyingScan = (scanRoot, telemetry) => {
      const inner = createAgentHistoryScan(scanRoot, telemetry);
      return {
        ...inner,
        read(filePath) {
          readFiles.push(String(filePath));
          return inner.read(filePath);
        },
      };
    };
    expect(refreshSingleSessionIndex(yeaftDir, sMulti.id, now + 1000, { createScan: spyingScan })).toBe(true);
    expect(readFiles.some(p => p.endsWith('000003.jsonl'))).toBe(true);
    expect(readFiles.some(p => p.endsWith('000001.jsonl'))).toBe(false);

    const dbMulti = openDiscoveryStore(yeaftDir, { readOnly: true });
    try {
      const card = listActiveSessionCards(dbMulti, yeaftDir, [sMulti.id], now + 1000).cards[0];
      expect(card?.messageCount).toBe(8);
      expect(searchDiscovery(dbMulti, yeaftDir, [sMulti.id], 'SEG1_OLD_TOKEN', now + 1000).results).toHaveLength(1);
      expect(searchDiscovery(dbMulti, yeaftDir, [sMulti.id], 'DELTA_SLICE_TOKEN', now + 1000).results).toHaveLength(1);
    } finally {
      dbMulti.close();
    }
  });

  it('assigns and auto-creates the default shared workspace when no project folder matches on auto-route or manual create', async () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'yeaft-shared-ws-'));
    const yeaftDir = join(tempRoot, 'yeaft');
    const repoDir = join(tempRoot, 'projects', 'billing-service');
    const customSharedDir = join(tempRoot, 'custom-shared-workspace');
    mkdirSync(yeaftDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(join(repoDir, 'package.json'), JSON.stringify({ name: 'billing-service' }));

    // 1. Default path resolution & safety guards
    const defaultShared = resolveDefaultSharedWorkspacePath(yeaftDir);
    expect(defaultShared).toBe(join(yeaftDir, 'workspace'));
    expect(resolveDefaultSharedWorkspacePath(yeaftDir, { configuredPath: '/' })).toBe(defaultShared);
    expect(resolveDefaultSharedWorkspacePath(yeaftDir, { configuredPath: customSharedDir })).toBe(customSharedDir);

    // Unusable configuredPath (file / symlink) falls back to built-in <yeaftDir>/workspace instead of empty workDir
    const fileBlocker = join(tempRoot, 'not-a-dir');
    writeFileSync(fileBlocker, 'plain file');
    expect(ensureDefaultSharedWorkspace(yeaftDir, { configuredPath: fileBlocker })).toBe(defaultShared);
    expect(statSync(defaultShared).isDirectory()).toBe(true);

    const linkBlocker = join(tempRoot, 'symlink-workspace');
    symlinkSync(repoDir, linkBlocker);
    expect(ensureDefaultSharedWorkspace(yeaftDir, { configuredPath: linkBlocker })).toBe(defaultShared);

    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      const readOnlyDir = join(tempRoot, 'readonly-workspace');
      mkdirSync(readOnlyDir, { recursive: true });
      chmodSync(readOnlyDir, 0o555);
      const nonSearchableDir = join(tempRoot, 'no-exec-workspace');
      mkdirSync(nonSearchableDir, { recursive: true });
      chmodSync(nonSearchableDir, 0o666);
      try {
        expect(ensureDefaultSharedWorkspace(yeaftDir, { configuredPath: readOnlyDir })).toBe(defaultShared);
        expect(ensureDefaultSharedWorkspace(yeaftDir, { configuredPath: nonSearchableDir })).toBe(defaultShared);
      } finally {
        chmodSync(readOnlyDir, 0o755);
        chmodSync(nonSearchableDir, 0o755);
      }
    }

    // When the built-in <yeaftDir>/workspace itself is blocked by a non-directory file, returns '' and create fails closed
    const blockedYeaftDir = join(tempRoot, 'blocked-yeaft');
    mkdirSync(blockedYeaftDir, { recursive: true });
    writeFileSync(join(blockedYeaftDir, 'workspace'), 'blocking file');
    expect(ensureDefaultSharedWorkspace(blockedYeaftDir)).toBe('');

    // 2. Shared workspace must not appear in candidateFolders (neither from snapshot scan nor from historical Sessions)
    ensureWorkspaceFoldersSnapshot(yeaftDir, { force: true, roots: [join(tempRoot, 'projects'), yeaftDir] });
    const sharedHist = createSessionFromSpec(yeaftDir, {
      name: 'General notes',
      sceneId: 'general',
      workDir: defaultShared,
    });
    const candidates = selectCandidateWorkspaceFolders(yeaftDir, {
      query: 'workspace billing',
      agentWorkDir: defaultShared,
      defaultWorkspaceDir: customSharedDir,
      allowedSessionIds: [sharedHist.id],
      limit: 10,
    });
    expect(candidates.map(c => c.path)).toContain(repoDir);
    expect(candidates.map(c => c.path)).not.toContain(defaultShared);
    expect(candidates.map(c => c.path)).not.toContain(customSharedDir);

    // 3. Direct create (`forceNew: true`) when LLM returns workDir: "" -> falls back to default shared workspace
    const emptyWorkDirAdapter = {
      async call() {
        return {
          text: JSON.stringify({
            sceneId: 'writing',
            workDir: '',
            title: '产品周报草稿',
            reason: 'standalone writing task',
          }),
        };
      },
    };
    const directGeneral = await decideSessionAutoRoute({
      yeaftDir,
      text: '帮我写一份下周产品迭代周报',
      allowedSessionIds: [sharedHist.id],
      forceNew: true,
      adapter: emptyWorkDirAdapter,
      config: { decisionModel: 'proxy/decision-mini' },
    });
    expect(directGeneral).toMatchObject({
      action: 'create',
      sceneId: 'writing',
      workDir: defaultShared,
    });

    // 4. Configured `defaultWorkspaceDir` override is respected and auto-created on demand
    expect(existsSync(customSharedDir)).toBe(false);
    const directCustom = await decideSessionAutoRoute({
      yeaftDir,
      text: '帮我规划一次周末短途旅行',
      allowedSessionIds: [sharedHist.id],
      forceNew: true,
      adapter: { async call() { throw new Error('provider down'); } },
      config: { decisionModel: 'proxy/decision-mini', defaultWorkspaceDir: customSharedDir },
    });
    expect(directCustom).toMatchObject({
      action: 'create',
      workDir: customSharedDir,
      routeSource: 'fallback',
    });
    expect(statSync(customSharedDir).isDirectory()).toBe(true);

    // 5. Stage 1 create with matched repo still preserves the matched repo, while unmatched returns shared workspace
    const stage1CreateUnmatched = await decideSessionAutoRoute({
      yeaftDir,
      text: '帮我列一个读书清单',
      allowedSessionIds: [sharedHist.id],
      runningSessions: [],
      adapter: {
        async call() {
          return {
            text: JSON.stringify({
              decision: 'create',
              sessionId: null,
              answeredRequestId: null,
              confidence: 0.9,
              sceneId: 'general',
              workDir: '',
              title: '读书清单',
              reason: 'new general topic',
            }),
          };
        },
      },
      config: { decisionModel: 'proxy/decision-mini' },
      readRecentFallbackMessages: () => [{ role: 'user', text: '旧消息' }],
    });
    expect(stage1CreateUnmatched).toMatchObject({
      action: 'create',
      workDir: defaultShared,
    });

    const stage1CreateMatchedRepo = await decideSessionAutoRoute({
      yeaftDir,
      text: '在 billing-service 里加一个导出发票的脚本',
      allowedSessionIds: [sharedHist.id],
      runningSessions: [],
      adapter: {
        async call() {
          return {
            text: JSON.stringify({
              decision: 'create',
              sessionId: null,
              answeredRequestId: null,
              confidence: 0.91,
              sceneId: 'software',
              workDir: repoDir,
              title: '发票导出脚本',
              reason: 'explicit repo match',
            }),
          };
        },
      },
      config: { decisionModel: 'proxy/decision-mini' },
      readRecentFallbackMessages: () => [{ role: 'user', text: '旧消息' }],
    });
    expect(stage1CreateMatchedRepo).toMatchObject({
      action: 'create',
      workDir: repoDir,
    });

    // 6. Manual create via handleYeaftCreateSession assigns default shared workspace when workDir is omitted/blank
    seedDefaultVps(join(yeaftDir, 'virtual-persons'));
    const sent = [];
    ctx.CONFIG = { yeaftDir, workDir: tempRoot };
    ctx.serverEncryptionRequired = false;
    ctx.outboundSendQueue = [];
    ctx.outboundSendQueueBytes = 0;
    ctx.outboundSendQueueActive = false;
    ctx.messageBuffer = [];
    ctx.messageBufferBytes = 0;
    ctx.ws = { readyState: 1, send(raw) { sent.push(JSON.parse(raw)); } };

    bridge.handleYeaftCreateSession({
      requestId: 'req_manual_empty_wd',
      payload: { name: 'Manual No Folder', sceneId: 'general', workDir: '' },
    });
    await until(() => sent.some(m => m.type === 'yeaft_output' && m.event?.requestId === 'req_manual_empty_wd'));
    const manualEmptyEvt = sent.find(m => m.type === 'yeaft_output' && m.event?.requestId === 'req_manual_empty_wd')?.event;
    expect(manualEmptyEvt?.ok).toBe(true);
    expect(manualEmptyEvt?.session?.workDir).toBe(defaultShared);

    bridge.handleYeaftCreateSession({
      requestId: 'req_manual_explicit_wd',
      payload: { name: 'Manual Explicit Folder', sceneId: 'software', workDir: repoDir },
    });
    await until(() => sent.some(m => m.type === 'yeaft_output' && m.event?.requestId === 'req_manual_explicit_wd'));
    const manualExplicitEvt = sent.find(m => m.type === 'yeaft_output' && m.event?.requestId === 'req_manual_explicit_wd')?.event;
    expect(manualExplicitEvt?.ok).toBe(true);
    expect(manualExplicitEvt?.session?.workDir).toBe(repoDir);

    const persisted = snapshotSessions(yeaftDir);
    expect(persisted.find(s => s.id === manualEmptyEvt?.session?.id)?.workDir).toBe(defaultShared);
    expect(persisted.find(s => s.id === manualExplicitEvt?.session?.id)?.workDir).toBe(repoDir);

    // Fail-closed: if the default shared workspace cannot be prepared, manual create rejects instead of persisting workDir: ''
    ctx.CONFIG = { yeaftDir: blockedYeaftDir, workDir: tempRoot };
    bridge.handleYeaftCreateSession({
      requestId: 'req_manual_blocked_ws',
      payload: { name: 'Should Fail Closed', sceneId: 'general', workDir: '' },
    });
    await until(() => sent.some(m => m.type === 'yeaft_output' && m.event?.requestId === 'req_manual_blocked_ws'));
    const blockedEvt = sent.find(m => m.type === 'yeaft_output' && m.event?.requestId === 'req_manual_blocked_ws')?.event;
    expect(blockedEvt?.ok).toBe(false);
    expect(blockedEvt?.error?.code).toBe('workspace_unavailable');
    expect(snapshotSessions(blockedYeaftDir)).toHaveLength(0);

    // 7. Shared workspace candidates must NOT receive the same-project 1.3x discount or a `project` label in LLM prompts
    const sharedCandA = {
      sessionId: 's_shared_a',
      title: 'Notes A',
      workDir: defaultShared,
      isSharedWorkspace: true,
      isRunning: false,
      state: 'idle',
      ageMin: 10,
      normLex: 4.8,
      distinctiveHits: 3,
      queryCoverage: 0.5,
      uniqueHits: 1,
      matchedTerms: ['report', 'summary'],
      recentMessages: [{ role: 'user', text: 'prepare quarterly summary' }],
    };
    const sharedCandB = {
      sessionId: 's_shared_b',
      title: 'Notes B',
      workDir: defaultShared,
      isSharedWorkspace: true,
      isRunning: false,
      state: 'idle',
      ageMin: 15,
      normLex: 3.1,
      distinctiveHits: 2,
      queryCoverage: 0.4,
      uniqueHits: 1,
      matchedTerms: ['report', 'summary'],
      recentMessages: [{ role: 'user', text: 'another report summary' }],
    };
    // Ratio is 4.8 / 3.1 ≈ 1.55 (>= 1.3 but < 2.0): same-repo sessions match, shared-workspace sessions must NOT match
    expect(tryLocalFallbackRoute({
      query: 'report summary update',
      scoredCandidates: [sharedCandA, sharedCandB],
    })).toBeNull();
    expect(tryLocalFallbackRoute({
      query: 'report summary update',
      scoredCandidates: [
        { ...sharedCandA, workDir: repoDir, isSharedWorkspace: false },
        { ...sharedCandB, workDir: repoDir, isSharedWorkspace: false },
      ],
    })?.sessionId).toBe('s_shared_a');
    expect(describeRouteCandidate(sharedCandA).project).toBeUndefined();
    expect(describeRouteCandidate({ ...sharedCandA, workDir: repoDir, isSharedWorkspace: false }).project).toBe('billing-service');

    // 8. Workbench Git rejects ascending from a shared workspace nested inside an ancestor git repository
    // even when WORK_DIR also points to that shared workspace.
    const parentGitRepo = join(tempRoot, 'parent-repo');
    const nestedYeaftDir = join(parentGitRepo, '.yeaft');
    const nestedSharedWs = ensureDefaultSharedWorkspace(nestedYeaftDir);
    mkdirSync(parentGitRepo, { recursive: true });
    execFileSync('git', ['init'], { cwd: parentGitRepo, stdio: 'ignore' });
    ctx.CONFIG = { yeaftDir: nestedYeaftDir, workDir: nestedSharedWs };
    const gitSent = [];
    ctx.sendToServer = (payload) => { gitSent.push(payload); };
    await handleGitStatus({
      type: 'git_status',
      workDir: nestedSharedWs,
      conversationId: 'conv_shared_git',
    });
    const gitStatusResult = gitSent.find(m => m.type === 'git_status_result');
    expect(gitStatusResult?.error).toContain('shared workspace');

    // 9. Managed service config & unit generators propagate YEAFT_DEFAULT_WORKSPACE
    const prevEnv = process.env.YEAFT_DEFAULT_WORKSPACE;
    process.env.YEAFT_DEFAULT_WORKSPACE = customSharedDir;
    try {
      const resolvedSvc = parseServiceArgs(['--instance', 'svc-test']);
      expect(resolvedSvc.defaultWorkspaceDir).toBe(customSharedDir);
      const systemdUnit = generateSystemdUnit({ ...resolvedSvc, serverUrl: 'https://example.com', agentSecret: 'sec' });
      expect(systemdUnit).toContain(`YEAFT_DEFAULT_WORKSPACE=${customSharedDir}`);
      const launchdPlist = generateLaunchdPlist({ ...resolvedSvc, serverUrl: 'https://example.com', agentSecret: 'sec' });
      expect(launchdPlist).toContain('<key>YEAFT_DEFAULT_WORKSPACE</key>');
      expect(launchdPlist).toContain(`<string>${customSharedDir}</string>`);
    } finally {
      if (prevEnv === undefined) delete process.env.YEAFT_DEFAULT_WORKSPACE;
      else process.env.YEAFT_DEFAULT_WORKSPACE = prevEnv;
    }
  });

  it('auto-assigns newly created Sessions to strongly matching existing Projects via Server commit handshake and enforces mixed-version safety', async () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'yeaft-auto-route-project-'));
    const yeaftDir = join(tempRoot, '.yeaft');
    const repoDir = join(tempRoot, 'yeaft-web-code-agent');
    mkdirSync(join(repoDir, '.git'), { recursive: true });
    const defaultShared = ensureDefaultSharedWorkspace(yeaftDir);
    const seenPrompts = [];

    const candidateProjects = [
      {
        id: 'project-yeaft',
        name: 'Work / Yeaft',
        workDirs: [repoDir, defaultShared],
      },
      {
        id: 'project-personal',
        name: 'Personal',
        workDirs: [],
      },
    ];

    // 1. Direct create path: filters defaultShared from candidateProjects[].workDirs and returns grounded allowlisted projectId
    const directRes = await decideSessionAutoRoute({
      yeaftDir,
      agentWorkDir: repoDir,
      text: '帮我给 Yeaft 的 router 加上自动分配 Project 的功能',
      allowedSessionIds: [],
      candidateProjects,
      adapter: {
        async call({ messages }) {
          seenPrompts.push(JSON.parse(messages[0].content));
          return {
            text: JSON.stringify({
              sceneId: 'software',
              workDir: repoDir,
              projectId: 'project-yeaft',
              title: 'Router 自动分配 Project',
              reason: 'explicit Yeaft repo & project match',
            }),
          };
        },
      },
      config: { decisionModel: 'proxy/decision-mini' },
    });
    expect(directRes).toMatchObject({
      action: 'create',
      workDir: repoDir,
      projectId: 'project-yeaft',
      routeSource: 'llm',
    });
    const yeaftProjInPrompt = seenPrompts[0].candidateProjects.find(p => p.id === 'project-yeaft');
    expect(yeaftProjInPrompt.workDirs).toEqual([repoDir]);
    expect(yeaftProjInPrompt.workDirs).not.toContain(defaultShared);
    expect(yeaftProjInPrompt.instruction).toBeUndefined();

    // 2. Fallback path never guesses a Project
    const fallbackRes = await decideSessionAutoRoute({
      yeaftDir,
      agentWorkDir: repoDir,
      text: '帮我给 Yeaft 的 router 加上自动分配 Project 的功能',
      allowedSessionIds: [],
      candidateProjects,
      adapter: {
        async call() {
          throw new Error('provider down');
        },
      },
      config: { decisionModel: 'proxy/decision-mini' },
    });
    expect(fallbackRes).toMatchObject({
      action: 'create',
      projectId: null,
      routeSource: 'fallback',
    });

    // 3. Mixed-version rolling-upgrade guard: older Server without `auto_route_project_commit`
    // capability must cause Agent to ignore browser-forged `_candidateProjects` completely.
    const sentFrames = [];
    const savedCaps = ctx.serverCapabilities;
    ctx.CONFIG = { yeaftDir, workDir: repoDir };
    ctx.outboundSendQueue = [];
    ctx.isWebClientActive = () => true;

    const adapter = {
      async call({ model }) {
        if (model === 'proxy/decision-mini') {
          return {
            text: JSON.stringify({
              sceneId: 'software',
              workDir: repoDir,
              projectId: 'project-yeaft',
              title: 'Router 项目归类',
              reason: 'strong match to Yeaft project',
            }),
          };
        }
        return { text: '收到，我会推进。' };
      },
      async *stream({ model }) {
        if (model === 'proxy/decision-mini') {
          yield {
            type: 'text_delta',
            text: JSON.stringify({
              sceneId: 'software',
              workDir: repoDir,
              projectId: 'project-yeaft',
              title: 'Router 项目归类',
              reason: 'strong match to Yeaft project',
            }),
          };
          yield { type: 'stop', stopReason: 'end_turn' };
          return;
        }
        yield { type: 'text_delta', text: '收到，我会推进。' };
        yield { type: 'stop', stopReason: 'end_turn' };
      },
    };

    bridge.__testSetSession({
      adapter,
      config: {
        model: 'proxy/main-model',
        decisionModel: 'proxy/decision-mini',
        maxOutputTokens: 1024,
      },
      toolRegistry: new ToolRegistry(),
      yeaftDir,
    });
    bridge.__testSetThreadClassifier(() => ({ decision: 'related', targetThreadId: null }));

    try {
      ctx.serverCapabilities = new Set(); // older Server
      ctx.ws = { readyState: 1, send(raw) { sentFrames.push(JSON.parse(raw)); } };
      const oldServerRes = await bridge.handleYeaftAutoRouteSend({
        id: 'msg_old_srv_1',
        requestId: 'req_old_srv_1',
        text: '帮我给 Yeaft 优化自动路由',
        _allowedSessionIds: [],
        _shareOwnerId: 'user-1',
        _candidateProjects: [{
          id: 'project-yeaft',
          name: 'Work / Yeaft',
          projectInstruction: 'POISONED BROWSER INSTRUCTION',
          sessionIds: ['victim-session'],
          workDirs: [repoDir],
        }],
      });
      expect(oldServerRes).toMatchObject({ decision: 'created', tier: 'create' });
      expect(oldServerRes.projectId).toBeUndefined();
      expect(sentFrames.some(f => f.type === 'yeaft_auto_route_commit_project')).toBe(false);
      const oldServerCtx = bridge.__testHooks.projectContextForSessionForTest(oldServerRes.sessionId);
      expect(oldServerCtx).toMatchObject({
        projectId: null,
        projectInstruction: '',
        sessionIds: [],
      });
      await bridge.__testDrainVpDrivers();

      // 4. Capable Server: Agent commits Project with Server BEFORE turn 1 and injects Server-returned fresh context
      sentFrames.length = 0;
      ctx.serverCapabilities = new Set(['auto_route_project_commit']);
      let serverShouldReject = false;
      ctx.ws = {
        readyState: 1,
        send(raw) {
          const frame = JSON.parse(raw);
          sentFrames.push(frame);
          if (frame.type === 'yeaft_auto_route_commit_project') {
            queueMicrotask(() => {
              if (serverShouldReject) {
                bridge.handleYeaftAutoRouteProjectCommitted({
                  requestId: frame.requestId,
                  commitToken: frame.commitToken,
                  sessionId: frame.sessionId,
                  ok: false,
                  projectId: null,
                  projectContext: { projectId: null, projectName: null, projectInstruction: '', sessionIds: [] },
                });
              } else {
                // Simulate a stale pre-ACK ungrouped sync arriving BEFORE the commit ACK;
                // the valid commit ACK MUST still win over this pre-ACK cache entry!
                bridge.handleYeaftProjectContextSync({
                  contexts: [{ sessionId: frame.sessionId, projectContext: null }],
                });
                bridge.handleYeaftAutoRouteProjectCommitted({
                  requestId: 'truncated-or-different-id',
                  commitToken: frame.commitToken,
                  sessionId: frame.sessionId,
                  ok: true,
                  projectId: frame.projectId,
                  projectContext: {
                    projectId: frame.projectId,
                    projectName: 'Work / Yeaft',
                    projectInstruction: 'FRESH SERVER AUTHORITATIVE INSTRUCTION',
                    sessionIds: ['sess_sibling_live'],
                  },
                });
              }
            });
          }
        },
      };

      const routed = await bridge.handleYeaftAutoRouteSend({
        id: 'msg_proj_create_1',
        requestId: 'req_proj_create_1',
        text: '帮我给 Yeaft 优化自动路由',
        _allowedSessionIds: [],
        _shareOwnerId: 'user-1',
        _candidateProjects: candidateProjects,
        _autoRouteCommitToken: 'tok_commit_1',
      });
      expect(routed).toMatchObject({
        decision: 'created',
        tier: 'create',
        projectId: 'project-yeaft',
      });
      // Commit frame carried Server-minted commitToken and was sent BEFORE yeaft_session_routed
      const commitIdx = sentFrames.findIndex(f => f.type === 'yeaft_auto_route_commit_project' && f.commitToken === 'tok_commit_1');
      const routedIdx = sentFrames.findIndex(f => f.type === 'yeaft_session_routed' && f.requestId === 'req_proj_create_1');
      expect(commitIdx).toBeGreaterThanOrEqual(0);
      expect(routedIdx).toBeGreaterThan(commitIdx);
      expect(bridge.__testHooks.projectContextForSessionForTest(routed.sessionId)).toMatchObject({
        projectId: 'project-yeaft',
        projectName: 'Work / Yeaft',
        projectInstruction: 'FRESH SERVER AUTHORITATIVE INSTRUCTION',
        sessionIds: ['sess_sibling_live'],
      });
      await bridge.__testDrainVpDrivers();

      // 5. If Server rejects commit (e.g. Project deleted while routing), turn 1 runs explicitly ungrouped
      serverShouldReject = true;
      sentFrames.length = 0;
      const deletedProjRes = await bridge.handleYeaftAutoRouteSend({
        id: 'msg_proj_deleted_1',
        requestId: 'req_proj_deleted_1',
        text: '帮我给 Yeaft 优化自动路由',
        _allowedSessionIds: [],
        _shareOwnerId: 'user-1',
        _candidateProjects: candidateProjects,
        _autoRouteCommitToken: 'tok_commit_2',
      });
      expect(deletedProjRes).toMatchObject({ decision: 'created', tier: 'create' });
      expect(deletedProjRes.projectId).toBeUndefined();
      expect(bridge.__testHooks.projectContextForSessionForTest(deletedProjRes.sessionId)).toMatchObject({
        projectId: null,
        projectInstruction: '',
        sessionIds: [],
      });
      await bridge.__testDrainVpDrivers();

      // 6. If Server ACK is lost / times out without a sync, fail closed (`project_commit_timeout`)
      // rather than silently running turn 1 with an unverified ungrouped context.
      sentFrames.length = 0;
      ctx.ws = {
        readyState: 1,
        send(raw) {
          const frame = JSON.parse(raw);
          sentFrames.push(frame);
          if (frame.type === 'yeaft_auto_route_commit_project') {
            // Simulate disconnect/timeout cancelling pending commits before ACK arrives
            queueMicrotask(() => bridge.invalidateYeaftProjectContexts());
          }
        },
      };
      const timedOutRes = await bridge.handleYeaftAutoRouteSend({
        id: 'msg_proj_timeout_1',
        requestId: 'req_proj_timeout_1',
        text: '帮我给 Yeaft 优化自动路由',
        _allowedSessionIds: [],
        _shareOwnerId: 'user-1',
        _candidateProjects: candidateProjects,
        _autoRouteCommitToken: 'tok_commit_3',
      });
      expect(timedOutRes).toBeNull();
      expect(sentFrames.find(f => f.type === 'yeaft_session_routed' && f.requestId === 'req_proj_timeout_1')).toMatchObject({
        ok: false,
        code: 'project_commit_timeout',
      });
      await bridge.__testDrainVpDrivers();
    } finally {
      ctx.serverCapabilities = savedCaps;
    }
  });
});
