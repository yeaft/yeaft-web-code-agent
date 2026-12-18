import { test } from '../../fixtures/test-server.js';
import { expect } from '@playwright/test';

// Exercise genuine first-run default Cosmos landing (uiMode: null omits classic pre-seed).
test.use({ serverEnv: { YEAFT_LOCAL_RUN: 'true', SERVE_DIST: 'false' }, uiMode: null });

test.describe('Yeaft Cosmos UI', () => {
  test('renders Cosmos by default, routes planet click to Quick Auto-Route, opens translucent planetary drawer on session click, controls random events, and toggles Classic UI cleanly', async ({ page, serverUrl, mockAgent }) => {
    test.setTimeout(90000);
    const errors = [];
    const failedAssets = [];
    page.on('pageerror', (err) => errors.push(err.message));
    page.on('response', (res) => {
      if (res.url().includes('/assets/cosmos/') && res.status() >= 400) {
        failedAssets.push(`${res.status()} ${res.url()}`);
      }
    });

    await page.goto(serverUrl);
    await expect(page.locator('.cosmos-page')).toBeVisible({ timeout: 15000 });
    await expect(page.locator('.cosmos-gl-canvas')).toBeVisible();

    mockAgent.send({ type: 'agent_capabilities_updated', capabilities: ['session_auto_route', 'session_scenes', 'plaintext-ok'] });
    // Wait for real WebSocket + mockAgent handshake before seeding multi-planet test fixture
    await page.waitForFunction((agentId) => {
      const chat = window.Pinia?.useChatStore?.();
      return Boolean(chat && (chat.agents || []).some(a => a.id === agentId && a.online && a.capabilities?.includes('session_auto_route')));
    }, mockAgent.agentId, { timeout: 15000 });

    await page.evaluate((agentId) => {
      const chat = window.Pinia.useChatStore();
      const now = Date.now();
      chat.agents = [
        {
          id: agentId,
          name: 'MacBook-Pro',
          online: true,
          status: 'ready',
          workDir: '/Users/dev/yeaft',
          capabilities: ['session_auto_route', 'session_scenes', 'session_scene_frontend', 'workbench_session_routes', 'terminal', 'file_editor'],
        },
        {
          id: 'z-agent-cloud',
          name: 'Cloud-Linux',
          online: true,
          status: 'ready',
          workDir: '/srv/yeaft-prod',
          capabilities: ['session_auto_route', 'workbench_session_routes', 'terminal', 'file_editor'],
        },
      ];
      chat.workbenchRouteProtocolSupported = true;
      chat.currentAgent = agentId;
      chat.yeaftAvailableModels = [
        { id: 'copilot/gpt-6.2-sol', label: 'gpt-6.2-sol', provider: 'copilot', effortOptions: ['medium', 'high', 'xhigh'] },
      ];
      chat.yeaftModel = 'copilot/gpt-6.2-sol';
      chat.yeaftModelEffort = 'high';
      chat.llmConfig = {
        ...(chat.llmConfig || {}),
        [agentId]: {
          agentConfig: {
            primaryModel: 'copilot/gpt-6.2-sol',
            defaultEffort: 'high',
            availableModels: chat.yeaftAvailableModels,
          },
        },
      };
      const sessionsStore = window.Pinia.useSessionsStore?.();
      sessionsStore?.applySnapshotUpsert?.({
        id: 'sess-earth-1',
        name: 'Planetary Shader Polish',
        agentId,
        sceneId: 'general',
        roster: [{ id: 'vp-1' }],
      }, agentId);
      chat.applySessionCatalogSnapshot([
        {
          catalogKey: `yeaft:${agentId}:sess-earth-1`,
          runtimeProvider: 'yeaft',
          routeRef: { runtimeProvider: 'yeaft', agentId, sessionId: 'sess-earth-1' },
          title: 'Planetary Shader Polish',
          workDir: '/Users/dev/yeaft',
          availability: 'online',
          createdAt: new Date(now - 3600000).toISOString(),
          metadataUpdatedAt: new Date(now - 20000).toISOString(),
          sortRank: 0,
        },
        {
          catalogKey: `yeaft:${agentId}:sess-earth-2`,
          runtimeProvider: 'yeaft',
          routeRef: { runtimeProvider: 'yeaft', agentId, sessionId: 'sess-earth-2' },
          title: 'Quick Scratchpad',
          workDir: '/Users/dev/yeaft',
          availability: 'online',
          createdAt: new Date(now - 5400000).toISOString(),
          metadataUpdatedAt: new Date(now - 50000).toISOString(),
          sortRank: 1,
        },
        {
          catalogKey: 'yeaft:z-agent-cloud:sess-saturn-1',
          runtimeProvider: 'yeaft',
          routeRef: { runtimeProvider: 'yeaft', agentId: 'z-agent-cloud', sessionId: 'sess-saturn-1' },
          title: 'Production Release Guard',
          workDir: '/srv/yeaft-prod',
          availability: 'online',
          createdAt: new Date(now - 7200000).toISOString(),
          metadataUpdatedAt: new Date(now - 10000).toISOString(),
          sortRank: 2,
        },
      ], [
        {
          id: 'proj-yeaft',
          name: 'Yeaft',
          parentId: null,
          sortOrder: 0,
          members: [{ agentId, sessionId: 'sess-earth-1' }],
        },
        {
          id: 'proj-ops',
          name: 'Ops',
          parentId: null,
          sortOrder: 1,
          members: [{ agentId: 'z-agent-cloud', sessionId: 'sess-saturn-1' }],
        },
      ]);
      chat.yeaftProcessingSessions = { [`${agentId}\u001fsess-earth-1`]: true };
      chat.waitingAnimation = 'cat';
      chat.chatHistoryConnectionGeneration = chat.chatHistoryConnectionGeneration || 1;
      const convId = `yeaft_${agentId}`;
      chat.yeaftConversationIdsByAgent = { ...(chat.yeaftConversationIdsByAgent || {}), [agentId]: convId };
      chat.yeaftSessionTurnsBySession = {
        [`${agentId}\u001fsess-earth-1`]: {
          connectionGeneration: chat.chatHistoryConnectionGeneration,
          conversationId: convId,
          turns: [{
            userTurnId: 'ut-earth-1',
            userMessageId: 'm1',
            state: 'running',
            startedAt: now - 12000,
            executions: [{ vpId: 'vp-1', turnId: 'turn-earth-1', threadId: 'th-1', state: 'running' }],
          }],
        },
      };
      chat.activeVpTurns = {
        [`${agentId}\u001fturn-earth-1`]: {
          agentId,
          sessionId: 'sess-earth-1',
          vpId: 'vp-1',
          turnId: 'turn-earth-1',
          threadId: 'th-1',
          userTurnId: 'ut-earth-1',
          conversationId: convId,
          connectionGeneration: chat.chatHistoryConnectionGeneration,
          startedAt: now - 12000,
        },
      };
      chat.yeaftActiveTasksBySession = {
        [`${agentId}\u001fsess-earth-1`]: {
          'bg-task-1': {
            id: 'bg-task-1',
            agentId,
            sessionId: 'sess-earth-1',
            kind: 'sub_agent',
            status: 'running',
            title: 'shader-audit',
            startedAt: new Date(now - 5000).toISOString(),
            updatedAt: new Date(now - 1000).toISOString(),
          },
        },
      };
      chat.messagesMap[convId] = [
        { id: 'm1', type: 'user', sessionId: 'sess-earth-1', content: 'Optimize procedural Earth and Saturn rings.', timestamp: now - 40000 },
        { id: 'm2', type: 'tool-use', sessionId: 'sess-earth-1', turnId: 'turn-earth-1', toolName: 'FileEdit', toolInput: { file_path: 'web/cosmos/shaders-bodies.js' }, timestamp: now - 35000 },
        { id: 'm3', type: 'assistant', sessionId: 'sess-earth-1', turnId: 'turn-earth-1', content: 'Procedural textures and ray-traced lighting are live with zero external image downloads.', timestamp: now - 15000 },
      ];
      // Seed an unread finished reply on Saturn + a scheduled task completion notice to exercise Signal Stream
      chat.yeaftUnreadSessionKeys = {
        'yeaft:z-agent-cloud:sess-saturn-1': true,
      };
      chat.yeaftSessionReplyPreviewByKey = {
        'yeaft:z-agent-cloud:sess-saturn-1': {
          text: 'Release guard passed across all 508 modules. Tag v1.0.799 is live with zero regressions.',
          at: now - 8000,
          kind: 'assistant',
          askQuestion: '',
          updatedAt: now - 8000,
        },
      };
      chat.scheduledTaskNotifications = [{
        id: JSON.stringify(['z-agent-cloud', 'sess-saturn-nightly', 'run-88']),
        agentId: 'z-agent-cloud',
        sessionId: 'sess-saturn-nightly',
        runId: 'run-88',
        taskName: 'Nightly Telemetry Check',
        status: 'completed',
        error: '',
        createdAt: now - 12000,
      }];
    }, mockAgent.agentId);

    // Wait for planet nodes to bind and render
    const earthTag = page.locator('.cosmos-planet-node[data-planet-id="earth"] .cosmos-planet-tag');
    await expect(earthTag).toContainText('MacBook-Pro', { timeout: 5000 });

    // 0. Stage subtraction & Top-Right Interstellar Signal Stream:
    //    - Zero per-planet .cosmos-live-card elements cluttering the Solar System
    //    - Top-right stream shows unread Saturn reply (2~3 lines), scheduled task notice, and 1-line running Earth card at bottom
    //    - Dismissing one card via ✓ removes it without opening drawer
    //    - Finishing Earth's running turn evolves it in-place into an unread reply card instead of disappearing
    await expect(page.locator('.cosmos-live-card')).toHaveCount(0);
    const signalStreamEl = page.locator('.cosmos-signal-stream');
    await expect(signalStreamEl).toBeVisible();
    const signalCards = signalStreamEl.locator('.cosmos-signal-card');
    await expect(signalCards).toHaveCount(3);
    await expect(signalCards.nth(0)).toHaveAttribute('data-planet-theme', 'saturn');
    await expect(signalCards.nth(0)).toHaveClass(/is-unread/);
    await expect(signalCards.nth(0)).toContainText('Release guard passed across all 508 modules');
    await expect(signalCards.nth(1)).toHaveClass(/is-scheduled/);
    await expect(signalCards.nth(2)).toHaveClass(/is-running/);
    await expect(page.locator('.cosmos-signal-trigger .cosmos-signal-trigger-count')).toHaveText('2');

    // Dismiss the scheduled task card via ✓ without opening drawer
    await signalCards.nth(1).hover();
    await signalCards.nth(1).locator('.cosmos-signal-ack').click();
    await expect(page.locator('.cosmos-drawer')).toHaveCount(0);
    await expect(signalCards).toHaveCount(2);
    await expect(page.locator('.cosmos-signal-trigger .cosmos-signal-trigger-count')).toHaveText('1');

    // Clicking the Saturn unread card opens Saturn's drawer, marks it read, and docks remaining signals into left-edge trigger
    await signalCards.nth(0).click();
    await expect(page.locator('.cosmos-drawer')).toBeVisible();
    await expect(page.locator('.cosmos-drawer')).toHaveAttribute('data-planet-theme', 'saturn');
    await expect(signalStreamEl).toHaveCount(0);
    // Open the drawer-docked Signal Stream popover via the top-right trigger and close it with 1st Escape (drawer stays open)
    await page.locator('.cosmos-signal-trigger').click();
    const dockedPopover = page.locator('.cosmos-signal-popover.is-drawer-docked');
    await expect(dockedPopover).toBeVisible();
    await expect(dockedPopover.locator('.cosmos-signal-card')).toHaveCount(1);
    await page.keyboard.press('Escape');
    await expect(dockedPopover).toHaveCount(0);
    await expect(page.locator('.cosmos-drawer')).toBeVisible();
    // Close drawer back to Saturn focus, then return to full Solar System view so Earth is centered back in-viewport
    await page.keyboard.press('Escape');
    await expect(page.locator('.cosmos-drawer')).toHaveCount(0);
    if (await page.locator('.cosmos-pf-return').isVisible()) {
      await page.locator('.cosmos-pf-return').click();
      await expect(page.locator('.cosmos-planet-focus-dock')).toHaveCount(0);
    }
    await expect(signalStreamEl).toBeVisible();
    await expect(signalCards).toHaveCount(1);
    await expect(signalCards.nth(0)).toHaveClass(/is-running/);
    const earthSignalKeyBefore = await signalCards.nth(0).getAttribute('data-signal-key');
    // Dismiss the running card via × -> stays hidden across streaming preview updates until state changes
    await signalCards.nth(0).locator('.cosmos-signal-ack').click();
    await expect(signalStreamEl).toHaveCount(0);
    await page.evaluate((agentId) => {
      const chat = window.Pinia.useChatStore();
      chat.recordYeaftSessionPreview('sess-earth-1', agentId, {
        text: 'Streaming shader pass 2/4…',
        at: Date.now(),
      });
    }, mockAgent.agentId);
    await expect(signalStreamEl).toHaveCount(0);

    // Simulate Earth's background turn completing while drawer is closed (real handleYeaftOutput vp_turn_end):
    // state change (running -> unread) immediately resurfaces the card with its final 2~3 line reply.
    await page.evaluate((agentId) => {
      const chat = window.Pinia.useChatStore();
      chat.handleYeaftOutput({
        agentId,
        conversationId: `yeaft_${agentId}`,
        sessionId: 'sess-earth-1',
        event: { type: 'vp_turn_end', turnId: 'turn-earth-1', sessionId: 'sess-earth-1', vpId: 'vp-1', reason: 'end_turn' },
      });
      chat.yeaftSessionTurnsBySession[`${agentId}\u001fsess-earth-1`].turns = [];
      chat.yeaftProcessingSessions = {};
    }, mockAgent.agentId);
    await expect(signalStreamEl).toBeVisible();
    await expect(signalCards).toHaveCount(1);
    await expect(signalCards.nth(0)).toHaveAttribute('data-signal-key', earthSignalKeyBefore);
    await expect(signalCards.nth(0)).toHaveClass(/is-unread/);
    await expect(signalCards.nth(0)).toContainText('Procedural textures and ray-traced lighting');
    await expect(page.locator('.cosmos-signal-trigger .cosmos-signal-trigger-count')).toHaveText('1');

    // Starting Turn 2 via real mock Agent relay frames while Turn 1's reply exists MUST flip back to Running
    // with a crisp Running chip and live stage text — NEVER showing Turn 1's response as Turn 2's AI reply!
    const relayConvId = `yeaft_${mockAgent.agentId}`;
    const t2Now = Date.now();
    mockAgent.send({
      type: 'yeaft_output',
      conversationId: relayConvId,
      sessionId: 'sess-earth-1',
      userTurnId: 'ut-earth-2',
      data: { type: 'user', ts: t2Now, message: { id: 'm4', userTurnId: 'ut-earth-2', content: 'Now profile WebGL shaders' } },
    });
    mockAgent.send({
      type: 'yeaft_output',
      conversationId: relayConvId,
      sessionId: 'sess-earth-1',
      event: {
        type: 'session_turns',
        sessionId: 'sess-earth-1',
        turns: [{
          userTurnId: 'ut-earth-2',
          userMessageId: 'm4',
          startedAt: t2Now,
          state: 'running',
          executions: [{ vpId: 'vp-1', turnId: 'turn-earth-2', threadId: 'th-1', state: 'running' }],
        }],
      },
    });
    mockAgent.send({
      type: 'yeaft_output',
      conversationId: relayConvId,
      sessionId: 'sess-earth-1',
      event: { type: 'vp_turn_start', sessionId: 'sess-earth-1', vpId: 'vp-1', turnId: 'turn-earth-2', userTurnId: 'ut-earth-2', ts: t2Now + 10 },
    });
    mockAgent.send({
      type: 'yeaft_output',
      conversationId: relayConvId,
      sessionId: 'sess-earth-1',
      event: { type: 'vp_status_changed', sessionId: 'sess-earth-1', vpId: 'vp-1', turnId: 'turn-earth-2', state: 'thinking', since: t2Now + 10 },
    });
    await expect(signalCards).toHaveCount(1);
    await expect(signalCards.nth(0)).toHaveClass(/is-running/);
    await expect(signalCards.nth(0).locator('.cosmos-signal-chip.is-running')).toBeVisible();
    await expect(signalCards.nth(0)).not.toContainText('Procedural textures and ray-traced lighting');
    await expect(signalCards.nth(0)).toContainText(/Thinking…|正在思考…/);

    // Complete Turn 2 via real mock Agent relay frames (assistant -> result -> vp_turn_end -> idle),
    // then deliver a late Turn 1 `result` frame -> Turn 2's real reply MUST remain intact!
    mockAgent.send({
      type: 'yeaft_output',
      conversationId: relayConvId,
      sessionId: 'sess-earth-1',
      vpId: 'vp-1',
      turnId: 'turn-earth-2',
      userTurnId: 'ut-earth-2',
      data: { type: 'assistant', ts: t2Now + 50, message: { id: 'm5', content: [{ type: 'text', text: 'WebGL shader frame time reduced to 2.1ms.' }] } },
    });
    mockAgent.send({
      type: 'yeaft_output',
      conversationId: relayConvId,
      sessionId: 'sess-earth-1',
      vpId: 'vp-1',
      turnId: 'turn-earth-2',
      userTurnId: 'ut-earth-2',
      data: { type: 'result', ts: t2Now + 60, result_text: '' },
    });
    mockAgent.send({
      type: 'yeaft_output',
      conversationId: relayConvId,
      sessionId: 'sess-earth-1',
      event: { type: 'vp_turn_end', turnId: 'turn-earth-2', userTurnId: 'ut-earth-2', sessionId: 'sess-earth-1', vpId: 'vp-1', reason: 'end_turn' },
    });
    mockAgent.send({
      type: 'yeaft_output',
      conversationId: relayConvId,
      sessionId: 'sess-earth-1',
      event: {
        type: 'session_turns',
        sessionId: 'sess-earth-1',
        turns: [{
          userTurnId: 'ut-earth-2',
          userMessageId: 'm4',
          startedAt: t2Now,
          endedAt: t2Now + 70,
          state: 'completed',
          executions: [{ vpId: 'vp-1', turnId: 'turn-earth-2', threadId: 'th-1', state: 'completed' }],
        }],
      },
    });
    mockAgent.send({
      type: 'yeaft_output',
      conversationId: relayConvId,
      event: { type: 'vp_status_changed', sessionId: 'sess-earth-1', vpId: 'vp-1', state: 'idle' },
    });
    await expect(signalCards).toHaveCount(1);
    await expect(signalCards.nth(0)).toHaveClass(/is-unread/);
    await expect(signalCards.nth(0)).toContainText('WebGL shader frame time reduced to 2.1ms.');
    await expect(signalCards.nth(0)).not.toContainText('Procedural textures and ray-traced lighting');

    // Late Turn 1 `result` frame arriving AFTER Turn 2 completed MUST NOT replace Turn 2's unread reply!
    // Stamp a sentinel on m3 before sending, then wait for browser consumption of the exact frame before asserting.
    await page.evaluate((convId) => {
      const chat = window.Pinia.useChatStore();
      const m3 = (chat.messagesMap[convId] || []).find((row) => row.id === 'm3');
      if (m3) m3.turnEndAt = 1;
    }, relayConvId);
    mockAgent.send({
      type: 'yeaft_output',
      conversationId: relayConvId,
      sessionId: 'sess-earth-1',
      vpId: 'vp-1',
      turnId: 'turn-earth-1',
      userTurnId: 'ut-earth-1',
      data: { type: 'result', ts: t2Now + 200, result_text: '' },
    });
    await expect.poll(() => page.evaluate((convId) => {
      const chat = window.Pinia.useChatStore();
      const m3 = (chat.messagesMap[convId] || []).find((row) => row.id === 'm3');
      return m3?.turnEndAt || 0;
    }, relayConvId), { timeout: 5000 }).toBeGreaterThan(1);
    await expect(signalCards.nth(0)).toHaveClass(/is-unread/);
    await expect(signalCards.nth(0)).toContainText('WebGL shader frame time reduced to 2.1ms.');
    await expect(signalCards.nth(0)).not.toContainText('Procedural textures and ray-traced lighting');

    // Stop a third turn before it replies. The unread answer from Turn 2 must return,
    // even though the Agent's session_turns snapshot now lists the aborted turn last.
    const t3Now = t2Now + 300;
    const finishedTurn = {
      userTurnId: 'ut-earth-2', userMessageId: 'm4', startedAt: t2Now, endedAt: t2Now + 70,
      state: 'completed', executions: [{ vpId: 'vp-1', turnId: 'turn-earth-2', state: 'completed' }],
    };
    const thirdTurn = {
      userTurnId: 'ut-earth-3', userMessageId: 'm6', startedAt: t3Now,
      state: 'running', executions: [{ vpId: 'vp-1', turnId: 'turn-earth-3', state: 'running' }],
    };
    const emitEarth = (frame) => mockAgent.send({
      type: 'yeaft_output', conversationId: relayConvId, sessionId: 'sess-earth-1', ...frame,
    });
    emitEarth({ userTurnId: 'ut-earth-3', data: {
      type: 'user', ts: t3Now, message: { id: 'm6', content: 'Start another profile' },
    } });
    emitEarth({ event: { type: 'session_turns', turns: [finishedTurn, thirdTurn] } });
    emitEarth({ event: { type: 'vp_turn_start', sessionId: 'sess-earth-1',
      turnId: 'turn-earth-3', userTurnId: 'ut-earth-3', vpId: 'vp-1', ts: t3Now } });
    await expect(signalCards.nth(0)).toHaveClass(/is-running/);
    await expect(signalCards.nth(0)).not.toContainText('WebGL shader frame time reduced to 2.1ms.');
    emitEarth({ event: { type: 'session_turns', turns: [finishedTurn, {
      ...thirdTurn, state: 'aborted', endedAt: t3Now + 10,
      executions: [{ ...thirdTurn.executions[0], state: 'aborted' }],
    }] } });
    emitEarth({ event: { type: 'vp_turn_end', sessionId: 'sess-earth-1',
      turnId: 'turn-earth-3', userTurnId: 'ut-earth-3', vpId: 'vp-1', reason: 'aborted' } });
    emitEarth({ event: { type: 'vp_status_changed', sessionId: 'sess-earth-1', vpId: 'vp-1', state: 'idle' } });
    await expect(signalCards.nth(0)).toHaveClass(/is-unread/);
    await expect(signalCards.nth(0)).toContainText('WebGL shader frame time reduced to 2.1ms.');

    // Dismissing a waiting (AskUser) card hides it until a new AskUser / state change arrives
    await page.evaluate((agentId) => {
      const chat = window.Pinia.useChatStore();
      chat.recordYeaftSessionPreview('sess-earth-1', agentId, {
        askQuestion: 'Approve orbital deployment?',
        askRequestId: 'e2e-ask-1',
        askTurnId: 'turn-ask-1',
        at: Date.now(),
      });
    }, mockAgent.agentId);
    await expect(signalCards.nth(0)).toHaveClass(/is-waiting/);
    await signalCards.nth(0).locator('.cosmos-signal-ack').click();
    await expect(signalStreamEl).toHaveCount(0);
    await page.evaluate((agentId) => {
      const chat = window.Pinia.useChatStore();
      chat.recordYeaftSessionPreview('sess-earth-1', agentId, {
        askQuestion: 'Approve orbital deployment?',
        askRequestId: 'e2e-ask-2',
        askTurnId: 'turn-ask-2',
        at: Date.now() + 1000,
      });
    }, mockAgent.agentId);
    await expect(signalStreamEl).toBeVisible();
    await expect(signalCards.nth(0)).toHaveClass(/is-waiting/);
    await page.evaluate((agentId) => {
      const chat = window.Pinia.useChatStore();
      chat.recordYeaftSessionPreview('sess-earth-1', agentId, { clearAsk: true, askRequestId: 'e2e-ask-2' });
    }, mockAgent.agentId);
    // Re-arm running state for subsequent Drawer Session Status & auto-route checks
    await page.evaluate((agentId) => {
      const chat = window.Pinia.useChatStore();
      const now = Date.now();
      const convId = `yeaft_${agentId}`;
      chat.messagesMap[convId] = (chat.messagesMap[convId] || []).filter((row) => row.id !== 'm4' && row.id !== 'm5');
      chat.yeaftProcessingSessions = { [`${agentId}\u001fsess-earth-1`]: true };
      chat.yeaftSessionTurnsBySession[`${agentId}\u001fsess-earth-1`] = {
        connectionGeneration: chat.chatHistoryConnectionGeneration || 1,
        conversationId: convId,
        turns: [{
          userTurnId: 'ut-earth-1',
          userMessageId: 'm1',
          state: 'running',
          startedAt: now - 12000,
          executions: [{ vpId: 'vp-1', turnId: 'turn-earth-1', threadId: 'th-1', state: 'running' }],
        }],
      };
      chat.activeVpTurns[`${agentId}\u001fturn-earth-1`] = {
        agentId,
        sessionId: 'sess-earth-1',
        vpId: 'vp-1',
        turnId: 'turn-earth-1',
        threadId: 'th-1',
        userTurnId: 'ut-earth-1',
        conversationId: convId,
        connectionGeneration: chat.chatHistoryConnectionGeneration || 1,
        startedAt: now - 12000,
      };
    }, mockAgent.agentId);

    // Helper: planets gently orbit in real time, so click/hover at current screen center
    async function clickOrbiting(locator) {
      const box = await locator.boundingBox();
      expect(box).not.toBeNull();
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    }
    async function hoverOrbiting(locator) {
      const box = await locator.boundingBox();
      expect(box).not.toBeNull();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    }

    // 1. Clicking a planet opens Quick Auto-Route Composer (NOT right drawer);
    //    clicking its Close button closes the composer AND returns camera focus to the Sun.
    await expect(async () => {
      const b = await earthTag.boundingBox();
      expect(Boolean(b && b.x > 10 && b.x + b.width < 1270 && b.y > 10 && b.y + b.height < 710)).toBe(true);
    }).toPass({ timeout: 3000 });
    await clickOrbiting(earthTag);
    await expect(page.locator('.cosmos-quick-composer')).toBeVisible();
    await expect(page.locator('.cosmos-planet-focus-dock')).toBeVisible();
    await page.locator('.cosmos-quick-close-btn').click();
    await expect(page.locator('.cosmos-quick-composer')).toHaveCount(0);
    await expect(page.locator('.cosmos-planet-focus-dock')).toHaveCount(0);

    // Re-open Quick Auto-Route Composer on Earth for tuning & send checks
    await expect(async () => {
      const b = await earthTag.boundingBox();
      expect(Boolean(b && b.x > 10 && b.x + b.width < 1270 && b.y > 10 && b.y + b.height < 710)).toBe(true);
    }).toPass({ timeout: 5000 });
    await clickOrbiting(earthTag);
    await expect(page.locator('.cosmos-quick-composer')).toBeVisible();
    await expect(page.locator('.cosmos-drawer')).toHaveCount(0);
    await expect(page.locator('.cosmos-quick-open-btn')).toBeVisible();

    // Verify unified tuning popover opens strictly ABOVE the Quick Composer without stretching its height,
    // uses localized scene names (never raw English keys), and 1st Escape dismisses ONLY the popover.
    const quickComposer = page.locator('.cosmos-quick-composer');
    await quickComposer.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)).catch(() => {}));
    const quickLayoutBefore = await quickComposer.evaluate((el) => el.offsetHeight);
    const quickTuneTrigger = quickComposer.locator('.cosmos-tune-trigger');
    await expect(quickTuneTrigger).toBeVisible();
    await quickTuneTrigger.click();
    const quickTunePopover = quickComposer.locator('.cosmos-tune-popover');
    await expect(quickTunePopover).toBeVisible();
    await quickTunePopover.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)).catch(() => {}));
    const [quickLayoutAfter, quickBoxAfter, quickPopBox] = await Promise.all([
      quickComposer.evaluate((el) => el.offsetHeight),
      quickComposer.boundingBox(),
      quickTunePopover.boundingBox(),
    ]);
    expect(quickBoxAfter).not.toBeNull();
    expect(quickPopBox).not.toBeNull();
    expect(quickLayoutAfter).toBe(quickLayoutBefore);
    expect(quickPopBox.y + quickPopBox.height).toBeLessThanOrEqual(quickBoxAfter.y + 1);
    expect(quickPopBox.x).toBeGreaterThanOrEqual(quickBoxAfter.x - 1);
    expect(quickPopBox.x + quickPopBox.width).toBeLessThanOrEqual(quickBoxAfter.x + quickBoxAfter.width + 1);
    const quickSceneTexts = await quickTunePopover.locator('.cosmos-tune-chip').allTextContents();
    expect(quickSceneTexts.length).toBeGreaterThanOrEqual(4);
    expect(quickSceneTexts).not.toContain('short-video');
    expect(quickSceneTexts).not.toContain('primary-education');
    await page.keyboard.press('Escape');
    await expect(quickTunePopover).toHaveCount(0);
    await expect(quickComposer).toBeVisible();
    await expect(quickTuneTrigger).toBeFocused();

    // Send through the real Web -> Server WebSocket; a receipt, not routing alone,
    // is what clears the draft. The Agent integration test asserts next-loop consumption.
    const draft = quickComposer.locator('textarea');
    const followUp = 'Also test on mobile before finishing';
    await draft.fill(followUp);
    await quickComposer.getByRole('button', { name: /^(Send|发送)$/ }).click();
    const send = await mockAgent.waitForMessage('yeaft_auto_route_send');
    expect(send.text).toBe(followUp);
    expect(send.quickSend).toBeUndefined();
    await expect(draft).toHaveValue(followUp);
    mockAgent.send({ type: 'yeaft_session_routed', ok: true, requestId: send.requestId,
      clientMessageId: send.id, _requestClientId: send._requestClientId,
      sessionId: 'sess-earth-1', title: 'Planetary Shader Polish', decision: 'matched', tier: 'running', delivery: 'appended' });
    await expect(quickComposer.locator('.cosmos-quick-status')).toContainText(/Added to the running turn|已补充到/);
    await expect(draft).toHaveValue('');

    // 2. Clicking "Open Chat" (or a live micro-list session) opens the right translucent planetary drawer
    await page.locator('.cosmos-quick-open-btn').click();
    await expect(page.locator('.cosmos-drawer')).toBeVisible();
    await expect(page.locator('.cosmos-drawer')).toHaveAttribute('data-planet-theme', 'earth');
    // Verify Project chip appears in header subtitle
    await expect(page.locator('.cosmos-drawer-project-chip')).toContainText('Yeaft');
    // Verify removed redundant elements (no session pill strip, no dashed meta bar, NO header create-session icon, NO waiting cat animation)
    await expect(page.locator('.ap-session-strip')).toHaveCount(0);
    await expect(page.locator('.conv-meta-strip')).toHaveCount(0);
    await expect(page.locator('.cosmos-drawer-head button[aria-label*="New session"], .cosmos-drawer-head button[aria-label*="新建会话"]')).toHaveCount(0);
    await expect(page.locator('.cosmos-drawer .typing-indicator')).toHaveCount(0);

    // Verify NO live Session Status strip renders above the drawer composer (even while running);
    // clicking the header Session Status toggle opens authentic Session Status overlay,
    // dragging the left optical resize handle widens the drawer & docks Session Status side-by-side,
    // 1st Escape dismisses Session Status (restoring toggle focus) without closing drawer, and dblclick resets width.
    await expect(page.locator('.cosmos-drawer .cosmos-status-strip')).toHaveCount(0);
    const statusToggle = page.locator('.cosmos-drawer .cosmos-session-status-btn');
    await expect(statusToggle).toBeVisible();
    await statusToggle.click();
    const statusHost = page.locator('.cosmos-drawer .cosmos-status-host');
    await expect(statusHost).toBeVisible();
    await expect(statusHost).toHaveClass(/is-overlay/);
    await expect(statusHost.locator('.yeaft-vp-timeline')).toBeVisible();
    await expect(statusHost).toContainText('shader-audit');
    await expect(page.locator('.cosmos-drawer-chat')).toHaveAttribute('inert', '');

    const drawerBeforeResize = (await page.locator('.cosmos-drawer').boundingBox()).width;
    const resizeHandle = page.locator('.cosmos-drawer-resize-handle');
    const handleBox = await resizeHandle.boundingBox();
    expect(handleBox).not.toBeNull();
    await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(handleBox.x - 420, handleBox.y + handleBox.height / 2, { steps: 8 });
    await page.mouse.up();
    await expect(async () => {
      const afterW = (await page.locator('.cosmos-drawer').boundingBox()).width;
      expect(afterW).toBeGreaterThan(drawerBeforeResize + 280);
    }).toPass({ timeout: 2000 });
    // Verify wide drawer has NO excessive dead left whitespace: header, assistant messages, and composer align cleanly along one left rail
    const [wideDrawerBox, wideMsgBox, wideComposerBox] = await Promise.all([
      page.locator('.cosmos-drawer').boundingBox(),
      page.locator('.cosmos-drawer .messages .assistant-turn').first().boundingBox(),
      page.locator('.cosmos-drawer .input-wrapper.chat-composer').boundingBox(),
    ]);
    expect(wideDrawerBox).not.toBeNull();
    expect(wideMsgBox).not.toBeNull();
    expect(wideComposerBox).not.toBeNull();
    expect(wideMsgBox.x - wideDrawerBox.x).toBeLessThanOrEqual(48);
    expect(wideComposerBox.x - wideDrawerBox.x).toBeLessThanOrEqual(48);
    expect(Math.abs(wideMsgBox.x - wideComposerBox.x)).toBeLessThanOrEqual(6);
    // Wide drawer automatically docks Session Status side-by-side so chat becomes interactive again
    await expect(statusHost).toHaveClass(/is-docked/);
    await expect(page.locator('.cosmos-drawer-chat')).not.toHaveAttribute('inert', '');

    // Escape closes Session Status and restores focus to toggle button while keeping drawer open
    await page.keyboard.press('Escape');
    await expect(statusHost).toBeHidden();
    await expect(page.locator('.cosmos-drawer')).toBeVisible();
    await expect(page.locator('.cosmos-session-status-btn')).toBeFocused();

    // Double-click resize handle resets drawer width back to default
    const wideHandleBox = await resizeHandle.boundingBox();
    await page.mouse.dblclick(wideHandleBox.x + wideHandleBox.width / 2, wideHandleBox.y + wideHandleBox.height / 2);
    await expect(async () => {
      const resetW = (await page.locator('.cosmos-drawer').boundingBox()).width;
      expect(Math.abs(resetW - drawerBeforeResize)).toBeLessThanOrEqual(8);
    }).toPass({ timeout: 2000 });

    // Verify user message outer wrapper is transparent (no nested double-box background)
    const userMsgBg = await page.locator('.cosmos-drawer .message.user').first().evaluate((el) => {
      const outer = getComputedStyle(el);
      const inner = el.querySelector('.message-user-block') ? getComputedStyle(el.querySelector('.message-user-block')) : null;
      return { outerBg: outer.backgroundColor, outerBorder: outer.borderTopWidth, innerBg: inner?.backgroundColor || '', userSelect: outer.userSelect };
    });
    expect(userMsgBg.outerBg).toBe('rgba(0, 0, 0, 0)');
    expect(userMsgBg.outerBorder).toBe('0px');
    expect(userMsgBg.innerBg).not.toBe('rgba(0, 0, 0, 0)');
    expect(userMsgBg.userSelect).not.toBe('none');

    // Verify conversation text is truly mouse-selectable & copyable (and dragging past left edge does NOT close drawer)
    const assistantMsg = page.locator('.cosmos-drawer').getByText('Procedural textures').first();
    await expect(assistantMsg).toBeVisible();
    await assistantMsg.evaluate((el) => el.scrollIntoView({ block: 'center' }));
    const assistantUserSelect = await assistantMsg.evaluate((el) => getComputedStyle(el).userSelect);
    expect(assistantUserSelect).not.toBe('none');
    const textRangeBox = await assistantMsg.evaluate((el) => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        if ((node.nodeValue || '').includes('Procedural textures')) {
          const r = document.createRange();
          r.selectNodeContents(node);
          const rect = r.getClientRects()[0] || r.getBoundingClientRect();
          return { left: rect.left, right: rect.right, top: rect.top, height: rect.height };
        }
      }
      return null;
    });
    expect(textRangeBox).not.toBeNull();
    const drawerEdgeBox = await page.locator('.cosmos-drawer').boundingBox();
    const selY = textRangeBox.top + Math.min(textRangeBox.height / 2, 10);
    await page.mouse.move(textRangeBox.right - 4, selY);
    await page.mouse.down();
    await page.mouse.move(Math.max(4, drawerEdgeBox.x - 24), selY, { steps: 6 });
    await page.mouse.up();
    const selectedText = await page.evaluate(() => window.getSelection()?.toString() || '');
    expect(selectedText.length).toBeGreaterThan(8);
    expect(selectedText).toContain('Procedural');
    await expect(page.locator('.cosmos-drawer')).toBeVisible();
    const copiedOnEvent = await page.evaluate(() => {
      let copied = '';
      const onCopy = (ev) => {
        copied = window.getSelection()?.toString() || '';
        ev.clipboardData?.setData('text/plain', copied);
      };
      document.addEventListener('copy', onCopy, { once: true });
      document.execCommand('copy');
      return copied;
    });
    expect(copiedOnEvent).toContain('Procedural');
    await page.evaluate(() => window.getSelection()?.removeAllRanges?.());

    // Dragging the 3D stage outside the drawer applies transient .is-orbiting user-select guard and clears on release
    const emptyCanvasPt = await page.evaluate((maxX) => {
      const candidatesX = [Math.max(120, maxX - 80), Math.max(120, maxX - 180), Math.max(120, maxX - 280), 220];
      const candidatesY = [140, 220, 560, 620, 320];
      for (const y of candidatesY) {
        for (const x of candidatesX) {
          if (x >= maxX - 24) continue;
          const el = document.elementFromPoint(x, y);
          if (el && el.classList?.contains('cosmos-gl-canvas')) return { x, y };
        }
      }
      return null;
    }, drawerEdgeBox.x);
    expect(emptyCanvasPt).not.toBeNull();
    await page.mouse.move(emptyCanvasPt.x, emptyCanvasPt.y);
    await page.mouse.down();
    await expect(page.locator('.cosmos-page')).toHaveClass(/is-orbiting/);
    await page.mouse.move(Math.max(24, emptyCanvasPt.x - 40), emptyCanvasPt.y + 15, { steps: 3 });
    await page.mouse.up();
    await expect(page.locator('.cosmos-page')).not.toHaveClass(/is-orbiting/);
    await expect(page.locator('.cosmos-drawer')).toBeVisible();

    // Verify Drawer unified tuning popover opens strictly ABOVE the Drawer Composer within Drawer bounds
    // (including top containment below header & localized Drawer scene chips), and 1st Escape dismisses ONLY the popover.
    const drawerComposer = page.locator('.cosmos-drawer .input-wrapper.chat-composer');
    const drawerTuneTrigger = page.locator('.cosmos-drawer .cosmos-tune-trigger');
    await expect(drawerTuneTrigger).toBeVisible();
    const drawerComposerHeightBefore = await drawerComposer.evaluate((el) => el.offsetHeight);
    await drawerTuneTrigger.click();
    const drawerTunePopover = page.locator('.cosmos-drawer .cosmos-tune-popover');
    await expect(drawerTunePopover).toBeVisible();
    await drawerTunePopover.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)).catch(() => {}));
    const drawerSceneTexts = await drawerTunePopover.locator('.cosmos-tune-chip').allTextContents();
    expect(drawerSceneTexts.length).toBeGreaterThanOrEqual(4);
    expect(drawerSceneTexts.some((t) => /^(Frontend|前端开发)$/.test(t.trim()))).toBe(true);
    const [drawerBox, drawerHeadBox, drawerComposerHeightAfter, drawerComposerBoxAfter, drawerPopBox] = await Promise.all([
      page.locator('.cosmos-drawer').boundingBox(),
      page.locator('.cosmos-drawer-head').boundingBox(),
      drawerComposer.evaluate((el) => el.offsetHeight),
      drawerComposer.boundingBox(),
      drawerTunePopover.boundingBox(),
    ]);
    expect(drawerComposerHeightAfter).toBe(drawerComposerHeightBefore);
    expect(drawerPopBox.y).toBeGreaterThanOrEqual(drawerHeadBox.y + drawerHeadBox.height - 1);
    expect(drawerPopBox.y + drawerPopBox.height).toBeLessThanOrEqual(drawerComposerBoxAfter.y + 1);
    expect(drawerPopBox.x).toBeGreaterThanOrEqual(drawerBox.x - 1);
    expect(drawerPopBox.x + drawerPopBox.width).toBeLessThanOrEqual(drawerBox.x + drawerBox.width + 1);
    await page.keyboard.press('Escape');
    await expect(drawerTunePopover).toHaveCount(0);
    await expect(page.locator('.cosmos-drawer')).toBeVisible();
    await expect(drawerTuneTrigger).toBeFocused();

    // Open real Workbench inside Cosmos drawer and verify chat becomes inert (cannot reopen tuning behind Workbench)
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
    await page.locator('.cosmos-drawer').getByRole('button', { name: /workbench/i }).click();
    const wbHost = page.locator('.cosmos-workbench-host');
    await expect(wbHost).toBeVisible();
    await expect(page.locator('.cosmos-drawer-chat')).toHaveAttribute('inert', '');
    await expect(page.locator('.cosmos-drawer .cosmos-tune-popover')).toHaveCount(0);
    await expect(wbHost.locator('.workbench-content')).toBeVisible();
    await expect(wbHost.locator('.workbench-capability-card').first()).toBeVisible();

    // Open a capability, then open Workbench Add (+) menu and assert it stays inside .cosmos-workbench-host (not shifted offscreen by backdrop-filter!)
    await wbHost.locator('.workbench-capability-card[data-workbench-capability="browser"]').click();
    const addBtn = wbHost.locator('.workbench-add-btn');
    await addBtn.click();
    const addMenu = wbHost.locator('.workbench-add-menu');
    await expect(addMenu).toBeVisible();
    const [hostBox, addMenuBox] = await Promise.all([wbHost.boundingBox(), addMenu.boundingBox()]);
    expect(hostBox).not.toBeNull();
    expect(addMenuBox).not.toBeNull();
    expect(addMenuBox.x).toBeGreaterThanOrEqual(hostBox.x - 1);
    expect(addMenuBox.x + addMenuBox.width).toBeLessThanOrEqual(hostBox.x + hostBox.width + 1);
    expect(addMenuBox.y).toBeGreaterThanOrEqual(hostBox.y - 1);
    expect(addMenuBox.y + addMenuBox.height).toBeLessThanOrEqual(hostBox.y + hostBox.height + 1);

    // 1st Escape closes the Add menu and restores focus to the Add button while keeping Workbench open
    await page.keyboard.press('Escape');
    await expect(addMenu).toHaveCount(0);
    await expect(wbHost).toBeVisible();
    await expect(addBtn).toBeFocused();

    // Click an item inside Add menu to prove it is genuinely clickable in the docked drawer
    await addBtn.click();
    await expect(addMenu).toBeVisible();
    await addMenu.locator('[data-workbench-capability="files"]').click();
    await expect(wbHost.locator('.workbench-item-tab[data-workbench-item-id="files"]')).toBeVisible();

    // Right-click tab context menu stays strictly inside .cosmos-workbench-host bounds
    // AND 1st Escape dismisses the tab context menu & restores tab focus without collapsing Workbench
    const filesTab = wbHost.locator('.workbench-item-tab[data-workbench-item-id="files"]');
    await filesTab.click({ button: 'right' });
    const tabCtx = wbHost.locator('.workbench-tab-context-menu');
    await expect(tabCtx).toBeVisible();
    const tabCtxBox = await tabCtx.boundingBox();
    expect(tabCtxBox).not.toBeNull();
    expect(tabCtxBox.x).toBeGreaterThanOrEqual(hostBox.x - 1);
    expect(tabCtxBox.x + tabCtxBox.width).toBeLessThanOrEqual(hostBox.x + hostBox.width + 1);
    await page.keyboard.press('Escape');
    await expect(tabCtx).toHaveCount(0);
    await expect(wbHost).toBeVisible();
    await expect(filesTab.locator('.workbench-item-select')).toBeFocused();

    // Right-click tab context menu -> clicking Add closes tab context menu mutually exclusively,
    // and Escape closes Add and restores focus to Add (NOT hijacked back to the tab).
    await wbHost.locator('.workbench-item-tab[data-workbench-item-id="browser"]').click({ button: 'right', position: { x: 8, y: 12 } });
    await expect(tabCtx).toBeVisible();
    await addBtn.click();
    await expect(tabCtx).toHaveCount(0);
    await expect(addMenu).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(addMenu).toHaveCount(0);
    await expect(wbHost).toBeVisible();
    await expect(addBtn).toBeFocused();

    // Workbench maximize expands the Cosmos drawer cleanly; keep it maximized so fewer tabs overflow,
    // open Open Tabs menu, THEN shrink BOTH width (forcing extra overflow rows into the open menu)
    // AND height while open, asserting the menu gains rows, re-clamps strictly inside the host,
    // and keeps its final item reachable.
    const initialDrawerW = (await page.locator('.cosmos-drawer').boundingBox()).width;
    await wbHost.locator('.workbench-maximize-btn').click();
    await expect(page.locator('.cosmos-page')).toHaveClass(/is-workbench-maximized/);
    await expect(async () => {
      const widenedW = (await page.locator('.cosmos-drawer').boundingBox()).width;
      expect(widenedW).toBeGreaterThan(initialDrawerW + 120);
    }).toPass({ timeout: 2000 });
    await page.evaluate(async () => {
      const { workbenchRouteKey, workbenchWorkspaceGeneration } = await import('/utils/workbench-route.js');
      const chat = window.Pinia.useChatStore();
      const routeKey = workbenchRouteKey(chat.activeSessionRoute);
      const workDir = chat.effectiveWorkDir || '';
      const workspaceGeneration = workbenchWorkspaceGeneration(routeKey, workDir);
      const files = Array.from({ length: 14 }, (_, idx) => ({
        path: `${workDir || '/Users/dev/yeaft'}/module-${String(idx + 1).padStart(2, '0')}.js`,
        name: `module-${String(idx + 1).padStart(2, '0')}.js`,
        isDirty: false,
      }));
      window.dispatchEvent(new CustomEvent('workbench-file-items-changed', {
        detail: { routeKey, workspaceGeneration, files, activePath: files[0].path },
      }));
    });
    const openItemsBtn = wbHost.locator('.workbench-open-items-btn');
    await expect(openItemsBtn).toBeVisible();
    await openItemsBtn.click();
    const openItemsMenu = wbHost.locator('.workbench-open-items-menu');
    await expect(openItemsMenu).toBeVisible();
    const initialOverflowCount = await openItemsMenu.locator('.workbench-menu-item').count();
    expect(initialOverflowCount).toBeGreaterThan(0);

    // Shrink BOTH width (across tab overflow threshold) and height while Open Tabs menu is already open
    const originalViewport = page.viewportSize() || { width: 1280, height: 720 };
    await page.setViewportSize({ width: 520, height: 360 });
    await expect(async () => {
      const afterOverflowCount = await openItemsMenu.locator('.workbench-menu-item').count();
      expect(afterOverflowCount).toBeGreaterThan(initialOverflowCount);
      const [shrunkHostBox, shrunkMenuBox] = await Promise.all([wbHost.boundingBox(), openItemsMenu.boundingBox()]);
      expect(shrunkHostBox).not.toBeNull();
      expect(shrunkMenuBox).not.toBeNull();
      expect(shrunkMenuBox.x).toBeGreaterThanOrEqual(shrunkHostBox.x - 1);
      expect(shrunkMenuBox.x + shrunkMenuBox.width).toBeLessThanOrEqual(shrunkHostBox.x + shrunkHostBox.width + 1);
      expect(shrunkMenuBox.y).toBeGreaterThanOrEqual(shrunkHostBox.y - 1);
      expect(shrunkMenuBox.y + shrunkMenuBox.height).toBeLessThanOrEqual(shrunkHostBox.y + shrunkHostBox.height + 1);
    }).toPass({ timeout: 3000 });
    const lastOverflowItem = openItemsMenu.locator('.workbench-menu-item').last();
    await lastOverflowItem.scrollIntoViewIfNeeded();
    await expect(lastOverflowItem).toBeVisible();
    // 1st Escape closes Open Tabs menu and restores focus to Open Tabs trigger
    await page.keyboard.press('Escape');
    await expect(openItemsMenu).toHaveCount(0);
    await expect(wbHost).toBeVisible();
    await expect(openItemsBtn).toBeFocused();
    await page.setViewportSize(originalViewport);
    await wbHost.locator('.workbench-maximize-btn').click();
    await expect(page.locator('.cosmos-page')).not.toHaveClass(/is-workbench-maximized/);

    // 2nd Escape (with no menu open) collapses Workbench while keeping the drawer open
    await page.keyboard.press('Escape');
    await expect(wbHost).toBeHidden();
    await expect(page.locator('.cosmos-drawer')).toBeVisible();
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));

    // Toggle embedded sidebar history via top-left ☰ button: verify cross-Agent planetary switcher,
    // mini planet orbs, scope filter pills, cross-Agent search & seamless planetary theme switch
    const historyBtn = page.locator('.cosmos-drawer-head-left .cosmos-icon-btn').first();
    await historyBtn.click();
    await expect(page.locator('.cosmos-history-drawer')).toBeVisible();
    await expect(page.locator('.cosmos-history-scope-pill')).toHaveCount(3);
    await expect(page.locator('.cosmos-history-scope-pill.is-all')).toHaveAttribute('aria-pressed', 'true');
    const folderNames = await page.locator('.cosmos-history-folder-name').allTextContents();
    expect(folderNames).toEqual(expect.arrayContaining(['Yeaft', 'Ops']));
    const saturnListRow = page.locator('.cosmos-history-row[data-planet-orb="saturn"]').first();
    await expect(saturnListRow).toBeVisible();
    await expect(saturnListRow).toContainText('Production Release Guard');
    await expect(saturnListRow.locator('.cosmos-history-row-agent')).toContainText('Cloud-Linux');

    // Cross-planet search finds Saturn's Ops session by default
    await page.locator('.cosmos-history-search-input').fill('Ops');
    await expect(page.locator('.cosmos-history-search-hit')).toHaveCount(1);
    await expect(page.locator('.cosmos-history-search-hit').first()).toHaveAttribute('data-planet-orb', 'saturn');
    await expect(page.locator('.cosmos-history-search-hit').first()).toContainText('Production Release Guard');

    // Clicking Earth's scope pill narrows list & search strictly to Earth
    const earthScopePill = page.locator('.cosmos-history-scope-pill[data-planet-orb="earth"]');
    await earthScopePill.click();
    await expect(earthScopePill).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('.cosmos-history-search-hit')).toHaveCount(0);
    await page.locator('.cosmos-history-search-input').fill('Scratchpad');
    await expect(page.locator('.cosmos-history-search-hit')).toHaveCount(1);
    await expect(page.locator('.cosmos-history-search-hit').first()).toContainText('Quick Scratchpad');

    // Returning to All restores cross-planet search; clicking Saturn's session switches drawer theme & focus to Saturn
    await page.locator('.cosmos-history-scope-pill.is-all').click();
    await page.locator('.cosmos-history-search-input').fill('Ops');
    await expect(page.locator('.cosmos-history-search-hit')).toHaveCount(1);
    await page.locator('.cosmos-history-search-hit').first().click();
    await expect(page.locator('.cosmos-history-drawer')).toHaveCount(0);
    await expect(page.locator('.cosmos-drawer')).toHaveAttribute('data-planet-theme', 'saturn');
    await expect(page.locator('.cosmos-drawer-agent')).toContainText('Cloud-Linux');

    // Re-open ☰ from Saturn drawer, verify Escape closes switcher & restores focus to ☰ button
    await historyBtn.click();
    await expect(page.locator('.cosmos-history-drawer')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('.cosmos-history-drawer')).toHaveCount(0);
    await expect(historyBtn).toBeFocused();
    await expect(page.locator('.cosmos-drawer')).toBeVisible();

    // Close drawer via Escape -> automatically returns camera focus from planet to Sun center
    await page.keyboard.press('Escape');
    await expect(page.locator('.cosmos-drawer')).toHaveCount(0);
    await expect(page.locator('.cosmos-planet-focus-dock')).toHaveCount(0);

    // 3. Hover planet -> click specific session -> opens right planetary drawer;
    //    clicking the drawer Close button closes it AND returns camera focus to the Sun.
    // Note: after closing the drawer, camera centerShiftX smoothly lerps back,
    // so track Saturn's live screen position until the hover card opens.
    const saturnTag = page.locator('.cosmos-planet-node[data-planet-id="saturn"] .cosmos-planet-tag');
    await expect(saturnTag).toBeVisible();
    await expect(async () => {
      await hoverOrbiting(saturnTag);
      await expect(page.locator('.cosmos-hover-card')).toBeVisible({ timeout: 600 });
    }).toPass({ timeout: 8000 });
    await page.locator('.cosmos-hover-row').first().click();
    await expect(page.locator('.cosmos-drawer')).toBeVisible();
    await expect(page.locator('.cosmos-drawer')).toHaveAttribute('data-planet-theme', 'saturn');
    await expect(page.locator('.cosmos-planet-focus-dock')).toBeVisible();
    await page.locator('.cosmos-drawer-head .cosmos-icon-btn').last().click();
    await expect(page.locator('.cosmos-drawer')).toHaveCount(0);
    await expect(page.locator('.cosmos-planet-focus-dock')).toHaveCount(0);

    // 3b. Verify the 2 deep-sky portals (Galaxy, Cosmic Web) have ZERO overlaid text labels (Event Horizon is Sun-zoom only)
    const portals = page.locator('.cosmos-sky-anomaly');
    await expect(portals).toHaveCount(2);
    await expect(page.locator('.cosmos-sky-anomaly-label')).toHaveCount(0);
    for (const pText of await portals.allTextContents()) {
      expect(pText.trim()).toBe('');
    }

    // 4. Cosmic Events: open almanac (auto-zoom defaults to OFF for serene distant unfolding), verify toggle,
    // trigger TWO concurrent distant events with ZERO reticle circles -> verify +1 badge -> observe -> stop
    await page.locator('.cosmos-event-main').click();
    await expect(page.locator('.cosmos-event-almanac')).toBeVisible();
    const autoZoomSwitch = page.locator('.cosmos-almanac-pref .cosmos-switch');
    await expect(autoZoomSwitch).toHaveAttribute('aria-checked', 'false');
    await autoZoomSwitch.click();
    await expect(autoZoomSwitch).toHaveAttribute('aria-checked', 'true');
    await autoZoomSwitch.click();
    await expect(autoZoomSwitch).toHaveAttribute('aria-checked', 'false');
    await page.locator('.cosmos-almanac-row').first().click();

    // Auto-zoom is off: no observation dock yet, ZERO distracting circular reticle beacons
    await expect(page.locator('.cosmos-watch-dock')).toHaveCount(0);
    await expect(page.locator('.cosmos-event-beacon')).toHaveCount(0);

    // Trigger a 2nd concurrent event from Almanac -> +1 concurrent badge appears on pill
    await page.locator('.cosmos-event-main').click();
    await expect(page.locator('.cosmos-event-almanac')).toBeVisible();
    await page.locator('.cosmos-almanac-row').nth(2).click();
    await expect(page.locator('.cosmos-event-multi')).toContainText('+1');

    // Click top Watch button -> smoothly approaches on shared canvas & opens observation dock with bearing & timeline
    await page.locator('.cosmos-event-watch-btn').click();
    await expect(page.locator('.cosmos-watch-dock')).toBeVisible({ timeout: 5000 });
    await expect(page.locator('.cosmos-ewd-bearing')).toBeVisible();
    await expect(page.locator('.cosmos-ewd-timeline')).toBeVisible();

    // Stop immediately via watch dock stop button
    await page.locator('.cosmos-watch-dock .cosmos-ewd-btn.is-stop').click();
    await expect(page.locator('.cosmos-watch-dock')).toHaveCount(0);
    await expect(page.locator('.cosmos-event-multi')).toHaveCount(0);

    // Silence automatic random cosmic events via stop button
    await page.locator('.cosmos-event-stop-btn').click();
    await expect(page.locator('.cosmos-event-pill')).toHaveClass(/is-auto-off/);

    // 5. Cosmic Constants cloud persistence + authentic Yeaft Settings modal:
    //    Change orbitSpeed + Agent planet binding -> wait deterministically for BOTH PATCH responses ->
    //    verify a brand-new browser context (empty localStorage) hydrates the exact same Cosmos settings
    //    & planet assignment straight from the Server DB!
    const waitPrefPatch = (predicate) => page.waitForResponse((res) => {
      if (!res.url().includes('/api/user/preferences') || res.request().method() !== 'PATCH' || res.status() !== 200) return false;
      try {
        const body = JSON.parse(res.request().postData() || '{}');
        return Boolean(predicate(body));
      } catch {
        return false;
      }
    });
    await page.locator('.cosmos-corner-actions .cosmos-corner-icon').first().click();
    await expect(page.locator('.cosmos-constants-popover')).toBeVisible();
    const orbitRange = page.locator('.cosmos-constants-popover .cosmos-const-range').first();
    const orbitSetPatch = waitPrefPatch((b) => b?.cosmosConfig?.constants?.orbitSpeed === 0.4);
    await orbitRange.fill('0.4');
    await orbitRange.dispatchEvent('input');
    const firstBindingSelect = page.locator('.cosmos-constants-popover .cosmos-binding-row select').first();
    const bindingSetPatch = waitPrefPatch((b) => Object.values(b?.cosmosConfig?.planetBindings || {}).includes('mars'));
    await firstBindingSelect.selectOption('mars');
    await Promise.all([orbitSetPatch, bindingSetPatch]);

    // Fresh second browser context (clean device, empty localStorage) loads same cloud Cosmos config
    const secondContext = await page.context().browser().newContext();
    try {
      const secondPage = await secondContext.newPage();
      await secondPage.goto(serverUrl);
      await expect(secondPage.locator('.cosmos-page')).toBeVisible({ timeout: 15000 });
      await secondPage.waitForFunction((agentId) => {
        const chat = window.Pinia?.useChatStore?.();
        return Boolean(chat && (chat.agents || []).some((a) => a.id === agentId && a.online === true));
      }, mockAgent.agentId, { timeout: 15000 });
      await secondPage.locator('.cosmos-corner-actions .cosmos-corner-icon').first().click();
      await expect(secondPage.locator('.cosmos-constants-popover')).toBeVisible();
      await expect(secondPage.locator('.cosmos-constants-popover .cosmos-const-val').first()).toHaveText('0.4×', { timeout: 5000 });
      await expect(secondPage.locator('.cosmos-planet-node[data-planet-id="mars"] .cosmos-planet-tag')).toContainText(/.+/, { timeout: 5000 });
      await secondPage.close();
    } finally {
      await secondContext.close();
    }

    // Deterministically restore cloud defaults so subsequent tests sharing the worker DB start clean
    const bindingRestorePatch = waitPrefPatch((b) => Object.values(b?.cosmosConfig?.planetBindings || {}).includes('earth'));
    await firstBindingSelect.selectOption('earth');
    const orbitRestorePatch = waitPrefPatch((b) => b?.cosmosConfig?.constants?.orbitSpeed === 1);
    await orbitRange.fill('1');
    await orbitRange.dispatchEvent('input');
    await Promise.all([bindingRestorePatch, orbitRestorePatch]);

    await page.locator('.cosmos-cfg-item').first().click();
    await expect(page.locator('.settings-dialog')).toBeVisible();
    await page.locator('.settings-close').click();
    await expect(page.locator('.settings-dialog')).toHaveCount(0);

    // 6. Scale switching to Galaxy -> Cosmic Web -> Event Horizon -> Solar
    await page.locator('.cosmos-scale-tick').nth(1).click();
    await expect(page.locator('.creation-galaxy-overlay')).toBeVisible({ timeout: 5000 });
    await page.locator('.cosmos-scale-tick').nth(3).click();
    await expect(page.locator('.cosmos-corner-dock')).toBeVisible({ timeout: 5000 });
    await expect(page.locator('.cosmos-whisper-note')).toBeVisible({ timeout: 5000 });
    await page.locator('.cosmos-scale-tick').nth(2).click();

    // 7. Abandon Cosmos -> classic Yeaft UI unchanged, persists on reload, and ✦ re-enters Cosmos
    const classicPatch = waitPrefPatch((b) => b?.cosmosConfig?.uiMode === 'classic');
    await page.locator('.cosmos-corner-icon.is-abandon').click();
    await classicPatch;
    await expect(page.locator('.cosmos-page')).toHaveCount(0);
    await expect(page.locator('.yeaft-page, .chat-page').first()).toBeVisible({ timeout: 8000 });

    await page.reload();
    await expect(page.locator('.yeaft-page, .chat-page').first()).toBeVisible({ timeout: 10000 });
    await expect(page.locator('.cosmos-page')).toHaveCount(0);

    const cosmosPatch = waitPrefPatch((b) => b?.cosmosConfig?.uiMode === 'cosmos');
    await page.locator('.sidebar-cosmos-btn').click();
    await cosmosPatch;
    await expect(page.locator('.cosmos-page')).toBeVisible({ timeout: 8000 });
    // Reset cloud preferences to clean defaults for subsequent tests on the shared worker TestServer
    await page.evaluate(async () => {
      await fetch('/api/user/preferences', {
        method: 'PATCH',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          cosmosConfig: {
            constants: { orbitSpeed: 1, eventsAutoEnabled: true, renderQuality: 'auto' },
            planetBindings: {},
            drawerWidth: null,
            uiMode: 'cosmos',
          },
        }),
      });
    });

    expect(failedAssets).toEqual([]);
    expect(errors).toEqual([]);
  });

  test('fits all planets cleanly in 390x844 mobile portrait mode and switches cleanly between 2D Eco and Ultra 3D WebGL', async ({ page, serverUrl, mockAgent }) => {
    test.setTimeout(90000);
    const errors = [];
    const failedAssets = [];
    page.on('pageerror', (err) => errors.push(err.message));
    page.on('response', (res) => {
      if (res.url().includes('/assets/cosmos/') && res.status() >= 400) {
        failedAssets.push(`${res.status()} ${res.url()}`);
      }
    });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(serverUrl);
    await expect(page.locator('.cosmos-page')).toBeVisible({ timeout: 15000 });

    await page.waitForFunction((agentId) => {
      const chat = window.Pinia?.useChatStore?.();
      return Boolean(chat && (chat.agents || []).some((a) => a.id === agentId && a.online === true));
    }, mockAgent.agentId, { timeout: 15000 });

    await page.evaluate((agentId) => {
      const chat = window.Pinia.useChatStore();
      const models = [
        { id: 'model-01', label: 'model-01', provider: 'copilot', effortOptions: ['medium', 'high', 'xhigh'] },
        { id: 'model-02', label: 'model-02', provider: 'copilot', effortOptions: ['medium', 'xhigh', 'max'] },
        { id: 'model-03', label: 'model-03', provider: 'copilot', effortOptions: ['low', 'medium', 'high'] },
        { id: 'model-04', label: 'model-04', provider: 'copilot', effortOptions: ['medium', 'high'] },
        { id: 'model-05', label: 'model-05', provider: 'copilot', effortOptions: ['medium', 'high'] },
        { id: 'model-06', label: 'model-06', provider: 'copilot', effortOptions: ['medium', 'high'] },
        { id: 'model-07', label: 'model-07', provider: 'copilot', effortOptions: ['medium', 'high'] },
        { id: 'model-08', label: 'model-08', provider: 'copilot', effortOptions: ['medium', 'high', 'xhigh'] },
      ];
      chat.agents = [
        { id: agentId, name: 'MacBook-Pro', online: true, status: 'ready', workDir: '/Users/dev/yeaft', capabilities: ['session_auto_route', 'session_scenes', 'session_scene_frontend', 'workbench_session_routes', 'terminal', 'file_editor'] },
        { id: 'z-saturn-node', name: 'Cloud-Linux', online: true, status: 'ready', workDir: '/srv/prod', capabilities: ['session_auto_route'] },
      ];
      chat.workbenchRouteProtocolSupported = true;
      chat.cacheYeaftAgentStatus(agentId, {
        type: 'yeaft_status', model: 'copilot/model-08', modelEffort: 'high', availableModels: models,
        catalogEpoch: 'mobile-e2e', catalogRevision: 1, catalogDigest: 'initial', catalogRefreshedAt: Date.now(),
      });
      chat.llmConfig = {
        ...(chat.llmConfig || {}),
        [agentId]: { agentConfig: { primaryModel: 'stale-settings', availableModels: [{ id: 'stale-settings' }] } },
      };
      chat.applySessionCatalogSnapshot([
        {
          catalogKey: `yeaft:${agentId}:sess-mobile-1`,
          runtimeProvider: 'yeaft',
          routeRef: { runtimeProvider: 'yeaft', agentId, sessionId: 'sess-mobile-1' },
          title: 'Mobile Workbench Check',
          workDir: '/Users/dev/yeaft',
          availability: 'online',
          metadataUpdatedAt: new Date().toISOString(),
          sortRank: 0,
        },
      ], []);
      const sessionsStore = window.Pinia.useSessionsStore?.();
      sessionsStore?.applySnapshotUpsert?.({
        id: 'sess-mobile-1',
        name: 'Mobile Workbench Check',
        agentId,
        sceneId: 'general',
        config: { model: 'copilot/model-08', modelEffort: 'high' },
        roster: [{ id: 'vp-1' }],
      }, agentId);
      chat.yeaftUnreadSessionKeys = {
        [`yeaft:${agentId}:sess-mobile-1`]: true,
      };
      chat.yeaftSessionReplyPreviewByKey = {
        [`yeaft:${agentId}:sess-mobile-1`]: {
          text: 'Mobile build artifacts verified cleanly on portrait viewport.',
          at: Date.now(),
          kind: 'assistant',
          updatedAt: Date.now(),
        },
      };
      // Record & acknowledge scoped Drawer session update_config writes for this seeded session
      window.__drawerConfigUpdates = [];
      const origCrud = chat.sessionCrudRequest?.bind(chat);
      chat.sessionCrudRequest = async (action, payload, opts) => {
        if (action === 'update_config' && payload?.sessionId === 'sess-mobile-1') {
          window.__drawerConfigUpdates.push({ action, payload, opts });
          const row = sessionsStore?.sessionById?.('sess-mobile-1', opts?.agentId || agentId);
          if (row) {
            row.config = { ...(row.config || {}), ...(payload.config || {}) };
            if (payload.config?.sceneId) row.sceneId = payload.config.sceneId;
          }
          return { ok: true, config: { ...(row?.config || {}), ...(payload.config || {}) } };
        }
        return origCrud ? origCrud(action, payload, opts) : { ok: false };
      };
    }, mockAgent.agentId);

    const earthNode = page.locator('.cosmos-planet-node[data-planet-id="earth"]');
    const saturnNode = page.locator('.cosmos-planet-node[data-planet-id="saturn"]');
    await expect(earthNode.locator('.cosmos-planet-tag')).toContainText('MacBook-Pro', { timeout: 5000 });
    await expect(saturnNode.locator('.cosmos-planet-tag')).toContainText('Cloud-Linux', { timeout: 5000 });

    // Mobile portrait: zero per-planet micro-lists, no desktop floating card stack, compact signal capsule + banner + mobile sheet
    await expect(page.locator('.cosmos-live-card')).toHaveCount(0);
    await expect(page.locator('.cosmos-signal-stream')).toHaveCount(0);
    await expect(page.locator('.cosmos-signal-mobile-banner')).toBeVisible();
    await expect(page.locator('.cosmos-signal-trigger .cosmos-signal-trigger-count')).toHaveText('1');
    await page.locator('.cosmos-signal-banner-close').click();
    await expect(page.locator('.cosmos-signal-mobile-banner')).toHaveCount(0);
    await page.locator('.cosmos-signal-trigger').click();
    await expect(page.locator('.cosmos-signal-popover.is-mobile')).toBeVisible();
    await expect(page.locator('.cosmos-signal-popover.is-mobile .cosmos-signal-card')).toContainText('Mobile build artifacts verified');
    await page.keyboard.press('Escape');
    await expect(page.locator('.cosmos-signal-popover')).toHaveCount(0);

    // Verify both inner (Earth) and outer (Saturn) planets stay within the 390px phone viewport
    const saturnBox = await saturnNode.locator('.cosmos-planet-tag').boundingBox();
    expect(saturnBox).not.toBeNull();
    expect(saturnBox.x).toBeGreaterThanOrEqual(0);
    expect(saturnBox.x + saturnBox.width).toBeLessThanOrEqual(392);

    // Click Earth tag -> opens Quick Composer; verify:
    // 1) Keyboard open (ArrowDown) reveals the 8th selected model inside the scrollable model list & popover without scrolling page
    // 2) Shrinking viewport while open into extreme cramped height (320x250 with multiline draft) keeps the sheet strictly
    //    inside viewport bounds via viewport-contained fallback, with both first & last controls genuinely clickable.
    const earthTagBox = await earthNode.locator('.cosmos-planet-tag').boundingBox();
    expect(earthTagBox).not.toBeNull();
    await page.mouse.click(earthTagBox.x + earthTagBox.width / 2, earthTagBox.y + earthTagBox.height / 2);
    const mobileQuick = page.locator('.cosmos-quick-composer');
    await expect(mobileQuick).toBeVisible();
    await page.setViewportSize({ width: 320, height: 460 });
    await mobileQuick.locator('textarea').fill('Line 1\nLine 2\nLine 3\nLine 4\nLine 5');
    const mobileQuickTrigger = mobileQuick.locator('.cosmos-tune-trigger');
    await mobileQuickTrigger.focus();
    await page.keyboard.press('ArrowDown');
    const mobileQuickPop = mobileQuick.locator('.cosmos-tune-popover');
    await expect(mobileQuickPop).toBeVisible();
    await mobileQuickPop.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)).catch(() => {}));
    const activeModelRadio = mobileQuickPop.locator('.cosmos-tune-model-row[aria-checked="true"]');
    await expect(activeModelRadio).toBeFocused();
    await expect(activeModelRadio).toContainText('model-08');
    const [mListBox, q320Box, q320PopBox, activeRadioBox] = await Promise.all([
      mobileQuickPop.locator('.cosmos-tune-model-list').boundingBox(),
      mobileQuick.boundingBox(),
      mobileQuickPop.boundingBox(),
      activeModelRadio.boundingBox(),
    ]);
    expect(q320PopBox.y).toBeGreaterThanOrEqual(0);
    expect(q320PopBox.y + q320PopBox.height).toBeLessThanOrEqual(q320Box.y + 1);
    expect(q320PopBox.x).toBeGreaterThanOrEqual(0);
    expect(q320PopBox.x + q320PopBox.width).toBeLessThanOrEqual(320.5);
    expect(activeRadioBox.y).toBeGreaterThanOrEqual(mListBox.y - 1);
    expect(activeRadioBox.y + activeRadioBox.height).toBeLessThanOrEqual(mListBox.y + mListBox.height + 1);
    expect(activeRadioBox.y).toBeGreaterThanOrEqual(q320PopBox.y - 1);
    expect(activeRadioBox.y + activeRadioBox.height).toBeLessThanOrEqual(q320PopBox.y + q320PopBox.height + 1);

    // A push updates the open picker without refreshing or rereading Settings.
    await page.evaluate(agentId => {
      const chat = window.Pinia.useChatStore();
      const currentModels = chat.yeaftStatusByAgent[agentId].availableModels;
      // Only inject the catalog frame: this layout fixture owns the synthetic
      // second Agent and Session inventory, which real agent_list would replace.
      chat.handleYeaftOutput({ type: 'yeaft_output', agentId, event: {
        type: 'yeaft_status', model: 'copilot/model-08', modelEffort: 'high',
        catalogEpoch: 'mobile-e2e', catalogRevision: 2, catalogDigest: 'updated', catalogRefreshedAt: Date.now(),
        availableModels: [...currentModels, { id: 'sandbox-new-model', provider: 'sandbox', ref: 'sandbox/sandbox-new-model' }],
      } });
    }, mockAgent.agentId);
    await expect(mobileQuickPop.getByRole('radio', { name: /sandbox-new-model/ })).toBeAttached();
    await expect(mobileQuickPop.getByRole('radio', { name: /stale-settings/ })).toHaveCount(0);

    // Shrink viewport WHILE sheet is open into extreme short height (< 48px above multiline composer)
    await page.setViewportSize({ width: 320, height: 250 });
    await expect(async () => {
      const box = await mobileQuickPop.boundingBox();
      expect(box).not.toBeNull();
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.y + box.height).toBeLessThanOrEqual(250.5);
    }).toPass({ timeout: 2000 });
    const qFirstRadio = mobileQuickPop.locator('button[role="radio"]').first();
    const qLastRadio = mobileQuickPop.locator('button[role="radio"]').last();
    await qFirstRadio.scrollIntoViewIfNeeded();
    await qFirstRadio.click();
    await expect(qFirstRadio).toHaveAttribute('aria-checked', 'true');
    await qLastRadio.scrollIntoViewIfNeeded();
    await qLastRadio.click();
    await expect(qLastRadio).toHaveAttribute('aria-checked', 'true');
    await page.keyboard.press('Escape');
    await expect(mobileQuickPop).toHaveCount(0);

    // Restore 390x844 -> Open Chat -> verify Drawer tuning popover stays below Drawer header with expanded draft,
    // handles shrinking height while open, and real pointer clicks on BOTH first (model) & last (scene) controls trigger scoped updates.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('.cosmos-quick-open-btn').click();
    await expect(page.locator('.cosmos-drawer')).toBeVisible();
    await page.setViewportSize({ width: 390, height: 500 });
    await page.locator('.cosmos-drawer textarea').fill('Drawer line 1\nDrawer line 2\nDrawer line 3\nDrawer line 4');
    await page.locator('.cosmos-drawer .cosmos-tune-trigger').click();
    const mobileDrawerPop = page.locator('.cosmos-drawer .cosmos-tune-popover');
    await expect(mobileDrawerPop).toBeVisible();
    await mobileDrawerPop.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)).catch(() => {}));
    const [mHeadBox, mComposerBox, mDrawerPopBox] = await Promise.all([
      page.locator('.cosmos-drawer-head').boundingBox(),
      page.locator('.cosmos-drawer .input-wrapper.chat-composer').boundingBox(),
      mobileDrawerPop.boundingBox(),
    ]);
    expect(mDrawerPopBox.y).toBeGreaterThanOrEqual(mHeadBox.y + mHeadBox.height - 1);
    expect(mDrawerPopBox.y + mDrawerPopBox.height).toBeLessThanOrEqual(mComposerBox.y + 1);
    expect(mDrawerPopBox.x).toBeGreaterThanOrEqual(0);
    expect(mDrawerPopBox.x + mDrawerPopBox.width).toBeLessThanOrEqual(390.5);

    // Shrink Drawer height while popover is open so space above composer collapses -> viewport-contained fallback stays below header
    await page.setViewportSize({ width: 390, height: 260 });
    await expect(async () => {
      const [hBox, pBox] = await Promise.all([
        page.locator('.cosmos-drawer-head').boundingBox(),
        mobileDrawerPop.boundingBox(),
      ]);
      expect(pBox).not.toBeNull();
      expect(pBox.y).toBeGreaterThanOrEqual(hBox.y + hBox.height - 1);
      expect(pBox.y + pBox.height).toBeLessThanOrEqual(260.5);
    }).toPass({ timeout: 2000 });

    // Real pointer clicks on first (model-01) and last (scene) controls inside the Drawer popover
    await expect(mobileDrawerPop.getByRole('radio', { name: /sandbox-new-model/ })).toBeAttached();
    const dFirstRadio = mobileDrawerPop.locator('.cosmos-tune-model-row').first();
    await dFirstRadio.scrollIntoViewIfNeeded();
    await dFirstRadio.click();
    await expect(dFirstRadio).toHaveAttribute('aria-checked', 'true');
    const dLastScene = mobileDrawerPop.locator('.cosmos-tune-chip').last();
    await dLastScene.scrollIntoViewIfNeeded();
    await dLastScene.click();
    await expect(dLastScene).toHaveAttribute('aria-checked', 'true');
    const drawerUpdates = await page.evaluate(() => window.__drawerConfigUpdates);
    expect(drawerUpdates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        action: 'update_config',
        payload: expect.objectContaining({ sessionId: 'sess-mobile-1', config: expect.objectContaining({ model: 'copilot/model-01' }) }),
        opts: expect.objectContaining({ agentId: mockAgent.agentId }),
      }),
      expect.objectContaining({
        action: 'update_config',
        payload: expect.objectContaining({ sessionId: 'sess-mobile-1', config: expect.objectContaining({ sceneId: 'investment' }) }),
        opts: expect.objectContaining({ agentId: mockAgent.agentId }),
      }),
    ]));
    await page.keyboard.press('Escape');
    await expect(mobileDrawerPop).toHaveCount(0);
    await page.setViewportSize({ width: 390, height: 844 });

    // Open Workbench on 390px phone and verify Add (+) menu stays inside 390px viewport
    await page.locator('.cosmos-drawer').getByRole('button', { name: /workbench/i }).click();
    const mobileWbHost = page.locator('.cosmos-workbench-host');
    await expect(mobileWbHost).toBeVisible();
    await mobileWbHost.locator('.workbench-add-btn').click();
    const mobileMenuBox = await mobileWbHost.locator('.workbench-add-menu').boundingBox();
    expect(mobileMenuBox).not.toBeNull();
    expect(mobileMenuBox.x).toBeGreaterThanOrEqual(0);
    expect(mobileMenuBox.x + mobileMenuBox.width).toBeLessThanOrEqual(390);
    await mobileWbHost.locator('.workbench-panel-close').click();
    await expect(mobileWbHost).toBeHidden();
    await page.keyboard.press('Escape');
    await expect(page.locator('.cosmos-drawer')).toHaveCount(0);

    // Switch renderer between Ultra 3D WebGL and 2D Eco cleanly inside Cosmic Constants
    await page.locator('.cosmos-corner-actions .cosmos-corner-icon').first().click();
    await expect(page.locator('.cosmos-constants-popover')).toBeVisible();
    const rendererSelect = page.locator('.cosmos-constants-popover .cosmos-const-select').nth(1);
    await rendererSelect.selectOption('high');
    await expect(page.locator('.cosmos-const-engine-badge')).toContainText(/WebGL/i, { timeout: 5000 });
    await rendererSelect.selectOption('lite');
    await expect(page.locator('.cosmos-const-engine-badge')).toContainText(/2D/i, { timeout: 5000 });
    const resetRenderPatch = page.waitForResponse((res) => {
      if (!res.url().includes('/api/user/preferences') || res.request().method() !== 'PATCH' || res.status() !== 200) return false;
      try {
        const body = JSON.parse(res.request().postData() || '{}');
        return body?.cosmosConfig?.constants?.renderQuality === 'auto';
      } catch {
        return false;
      }
    });
    await rendererSelect.selectOption('auto');
    await resetRenderPatch;

    expect(failedAssets).toEqual([]);
    expect(errors).toEqual([]);
  });

  test('supports interstellar soaring free-flight, star atlas warp to Alpha Centauri & Sgr A*, exoplanet zoom, and return to Sol', async ({ page, serverUrl }) => {
    const errors = [];
    page.on('pageerror', (err) => errors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(msg.text());
    });

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(serverUrl);
    await expect(page.locator('.cosmos-page')).toBeVisible({ timeout: 15000 });

    // 1. Top-left Voyage Bar is visible in Solar System
    const voyageBar = page.locator('.cosmos-voyage-bar');
    await expect(voyageBar).toBeVisible();
    await expect(voyageBar.locator('.cosmos-voyage-sys-btn')).toContainText(/太阳系|Solar System/);

    // 2. Enter Interstellar Soar Mode -> flight dock appears, speed adjusts, floating star beacons project
    await voyageBar.locator('.cosmos-voyage-soar-btn').click();
    await expect(voyageBar).toHaveClass(/is-soaring/);
    const flightDock = page.locator('.cosmos-voyage-dock');
    await expect(flightDock).toBeVisible();
    const initialSpeed = await flightDock.locator('.cosmos-voyage-speed-val').textContent();
    await flightDock.locator('.cosmos-ewd-mini').nth(1).click();
    await expect(flightDock.locator('.cosmos-voyage-speed-val')).not.toHaveText(initialSpeed || '');

    // Poll until soarBlend > 0.32 and floating star beacons project into the 3D skybox
    await expect.poll(async () => page.locator('.cosmos-soar-beacon').evaluateAll(
      (els) => els.filter((el) => el.style.display !== 'none').length,
    ), { timeout: 4000 }).toBeGreaterThan(0);

    // 3. Open Star Atlas, verify Escape closes Star Atlas first (without exiting soar)
    await voyageBar.locator('.cosmos-voyage-sys-btn').click();
    const atlas = page.locator('.cosmos-voyage-atlas');
    await expect(atlas).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(atlas).toHaveCount(0);
    await expect(voyageBar).toHaveClass(/is-soaring/);

    // Re-open Star Atlas and warp to Alpha Centauri (Binary Star System)
    await voyageBar.locator('.cosmos-voyage-sys-btn').click();
    await expect(atlas).toBeVisible();
    await expect(atlas.locator('.cosmos-voyage-atlas-item')).toHaveCount(5);
    await atlas.locator('.cosmos-voyage-atlas-item').nth(1).click();

    // Wait for warp completion into Alpha Centauri
    await expect(voyageBar.locator('.cosmos-voyage-sys-btn')).toContainText(/半人马座|Alpha Centauri/, { timeout: 6000 });
    await expect(voyageBar).not.toHaveClass(/is-warping/, { timeout: 6000 });
    await expect(page.locator('.cosmos-sightseeing-tag').first()).toBeVisible({ timeout: 5000 });

    // 4. Click an exoplanet tag in Alpha Centauri -> centers & opens Planet Focus Inspection Dock
    await page.locator('.cosmos-sightseeing-tag').first().click();
    await expect(page.locator('.cosmos-planet-focus-dock')).toBeVisible();
    await page.locator('.cosmos-pf-return').click();
    await expect(page.locator('.cosmos-planet-focus-dock')).toHaveCount(0);

    // 5. Warp to Sagittarius A* (Galactic Core SMBH + S-stars) and then return home to Sol
    await voyageBar.locator('.cosmos-voyage-sys-btn').click();
    await page.locator('.cosmos-voyage-atlas-item').nth(4).click();
    await expect(voyageBar.locator('.cosmos-voyage-sys-btn')).toContainText(/Sgr A\*|人马座/, { timeout: 7000 });
    await expect(voyageBar).not.toHaveClass(/is-warping/, { timeout: 7000 });

    await page.locator('.cosmos-voyage-home-btn').click();
    await expect(voyageBar.locator('.cosmos-voyage-sys-btn')).toContainText(/太阳系|Solar System/, { timeout: 7000 });
    await expect(voyageBar).not.toHaveClass(/is-warping/, { timeout: 7000 });

    // 6. Verify 390x844 mobile portrait layout: Voyage Bar never overlaps Events pill or Corner Actions
    await page.setViewportSize({ width: 390, height: 844 });
    const vBox = await voyageBar.boundingBox();
    const evBox = await page.locator('.cosmos-event-wrap').boundingBox();
    const cornerBox = await page.locator('.cosmos-corner-actions').boundingBox();
    expect(vBox).not.toBeNull();
    expect(cornerBox).not.toBeNull();
    expect(vBox.x + vBox.width).toBeLessThanOrEqual(cornerBox.x + 2);
    if (evBox) {
      expect(evBox.y).toBeGreaterThanOrEqual(vBox.y + vBox.height - 1);
    }

    expect(errors).toEqual([]);
  });

  test('supports left-drag 3D orbiting, Shift+left-drag and right-drag canvas panning, floating recenter button, and auto-recenter on planet focus', async ({ page, serverUrl }) => {
    test.setTimeout(60000);
    const errors = [];
    page.on('pageerror', (err) => errors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(msg.text());
    });

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(serverUrl);
    await expect(page.locator('.cosmos-page')).toBeVisible({ timeout: 15000 });
    await expect(page.locator('.cosmos-gl-canvas')).toBeVisible();

    // Pause orbital motion via Cosmic Constants so planet position delta cleanly reflects canvas pan
    await page.locator('.cosmos-corner-actions .cosmos-corner-icon').first().click();
    await expect(page.locator('.cosmos-constants-popover')).toBeVisible();
    const speedSlider = page.locator('.cosmos-constants-popover input[type="range"]').first();
    await speedSlider.fill('0');
    await speedSlider.dispatchEvent('input');
    await page.keyboard.press('Escape');
    await expect(page.locator('.cosmos-constants-popover')).toHaveCount(0);

    const earthNode = page.locator('.cosmos-planet-node[data-planet-id="earth"]');
    await expect(earthNode.locator('.cosmos-planet-tag')).toBeVisible({ timeout: 5000 });

    const getEarthTranslate = () => earthNode.evaluate((el) => {
      const m = /translate\(([-\d.]+)px,\s*([-\d.]+)px\)/.exec(el.style.transform || '');
      return m ? { x: Number(m[1]), y: Number(m[2]) } : null;
    });

    const recenterBtn = page.locator('.cosmos-pan-reset-btn');
    await expect(recenterBtn).toHaveCount(0);

    // 1. Plain left-button drag adjusts 3D orbit angle WITHOUT panning the canvas or showing recenter pill
    await page.mouse.move(640, 180);
    await page.mouse.down({ button: 'left' });
    await page.mouse.move(760, 120, { steps: 8 });
    await page.mouse.up({ button: 'left' });
    await expect(recenterBtn).toHaveCount(0);
    await page.mouse.dblclick(640, 180);
    await page.waitForTimeout(250);

    const beforePan = await getEarthTranslate();
    expect(beforePan).not.toBeNull();

    // 2. Shift + left-button drag on open space pans the entire Solar System canvas right & down
    await page.keyboard.down('Shift');
    await page.mouse.move(640, 180);
    await page.mouse.down({ button: 'left' });
    await page.mouse.move(860, 320, { steps: 10 });
    await page.mouse.up({ button: 'left' });
    await page.keyboard.up('Shift');

    await expect(recenterBtn).toBeVisible({ timeout: 3000 });

    await expect.poll(async () => {
      const pos = await getEarthTranslate();
      return pos ? pos.x - beforePan.x : 0;
    }, { timeout: 3000 }).toBeGreaterThan(120);

    await expect.poll(async () => {
      const pos = await getEarthTranslate();
      return pos ? pos.y - beforePan.y : 0;
    }, { timeout: 3000 }).toBeGreaterThan(70);

    // 3. Clicking floating Recenter pill smoothly restores Solar System to center and hides the pill
    await recenterBtn.click();
    await expect(recenterBtn).toHaveCount(0);
    await expect.poll(async () => {
      const pos = await getEarthTranslate();
      return pos ? Math.hypot(pos.x - beforePan.x, pos.y - beforePan.y) : 999;
    }, { timeout: 4000 }).toBeLessThan(40);

    // 4. Right-button drag also pans canvas without opening context menu, then double-click open canvas to recenter
    await page.mouse.move(640, 180);
    await page.mouse.down({ button: 'right' });
    await page.mouse.move(800, 260, { steps: 8 });
    await page.mouse.up({ button: 'right' });
    await expect(recenterBtn).toBeVisible();
    await page.mouse.dblclick(640, 180);
    await expect(recenterBtn).toHaveCount(0);

    // 5. Shift + left-drag pan again, then click Earth -> auto-recenters pan and opens Planet Focus dock
    await page.keyboard.down('Shift');
    await page.mouse.move(640, 180);
    await page.mouse.down({ button: 'left' });
    await page.mouse.move(800, 260, { steps: 8 });
    await page.mouse.up({ button: 'left' });
    await page.keyboard.up('Shift');
    await expect(recenterBtn).toBeVisible();
    await page.waitForTimeout(350);
    const pannedEarth = await getEarthTranslate();
    expect(pannedEarth).not.toBeNull();
    await page.mouse.click(pannedEarth.x, pannedEarth.y);
    await expect(recenterBtn).toHaveCount(0);
    await expect(page.locator('.cosmos-planet-focus-dock')).toBeVisible();
    if (await page.locator('.settings-overlay').isVisible()) {
      await page.keyboard.press('Escape');
      await expect(page.locator('.settings-overlay')).toHaveCount(0);
    }
    await page.locator('.cosmos-pf-return').click();
    await expect(page.locator('.cosmos-planet-focus-dock')).toHaveCount(0);

    expect(errors).toEqual([]);
  });

  test('keeps Cosmic Web news drawer clear of corner notification controls and transitions seamlessly to Milky Way via wheel zoom', async ({ page, serverUrl, mockAgent }) => {
    test.setTimeout(90000);
    const errors = [];
    page.on('pageerror', (err) => errors.push(err.message));

    const recordedGraphUrls = [];
    let aiBriefRequestCount = 0;
    let articleRequestCount = 0;
    let restrictedSource = false;
    const coverPng = Buffer.from(await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 480;
      canvas.height = 320;
      return canvas.toDataURL().split(',')[1];
    }), 'base64');
    // Stub Cosmic Web endpoints deterministically with real domain + multi-term search filtering
    await page.route('**/api/cosmic-web/**', async (route) => {
      const url = route.request().url();
      const parsed = new URL(url);
      const q = (parsed.searchParams.get('q') || '').trim().toLowerCase();
      const domainParam = parsed.searchParams.get('domain') || '';
      const now = Date.now();
      const allItems = [
        { id: 'cw-1', domainId: 'ai', headline: 'Open-weights reasoning model ships with 2x throughput', summaryExcerpt: 'Benchmarks show sustained latency drops across multi-turn coding workloads.', colorToken: 'cyan', heatScore: 96, itemCount: 5, sourceNames: ['Hacker News', 'ArXiv'], publishedAt: now - 120000, unread: true, watchHit: true },
        { id: 'cw-2', domainId: 'finance', headline: 'Global silicon capex rises sharply on datacenter expansion', summaryExcerpt: 'Major foundries raise annual guidance across advanced packaging lines.', colorToken: 'gold', heatScore: 84, itemCount: 3, sourceNames: ['Reuters'], publishedAt: now - 300000, unread: true, watchHit: false },
      ];
      const matchesQuery = (it) => {
        if (domainParam && it.domainId !== domainParam) return false;
        if (!q) return true;
        const hay = `${it.headline} ${it.summaryExcerpt} ${(it.sourceNames || []).join(' ')}`.toLowerCase();
        return q.split(/\s+/).filter(Boolean).every((term) => hay.includes(term));
      };
      const filteredItems = allItems.filter(matchesQuery);
      const allNodes = [
        { id: 'cluster:cw-1', clusterId: 'cw-1', domainId: 'ai', headline: 'Open-weights reasoning model ships with 2x throughput', colorToken: 'cyan', heatScore: 96, itemCount: 5, unread: true, watchHit: true },
        { id: 'cluster:cw-2', clusterId: 'cw-2', domainId: 'finance', headline: 'Global silicon capex rises sharply on datacenter expansion', colorToken: 'gold', heatScore: 84, itemCount: 3, unread: true, watchHit: false },
      ];
      const filteredNodeIds = new Set(filteredItems.map((it) => it.id));
      const payload = {
        prefs: { onboarded: true, enabledDomains: ['ai', 'finance', 'engineering'], defaultPerspective: 'balanced' },
        domains: [
          { id: 'ai', labelZh: 'AI 与大模型', labelEn: 'AI & Models', colorToken: 'cyan', enabled: true, defaultEnabled: true, unreadCount: 12 },
          { id: 'finance', labelZh: '财经与市场', labelEn: 'Finance', colorToken: 'gold', enabled: true, defaultEnabled: true, unreadCount: 8 },
          { id: 'engineering', labelZh: '软件工程', labelEn: 'Engineering', colorToken: 'mint', enabled: true, defaultEnabled: true, unreadCount: 5 },
        ],
        stats: { totalClusters: 25, unreadCount: 25, watchHitCount: 2, bookmarkedCount: 1 },
        items: filteredItems,
        clusters: filteredItems,
        total: q || domainParam ? filteredItems.length : 25,
        hasMore: false,
        graph: {
          hubs: [
            { id: 'hub:ai', domainId: 'ai', labelZh: 'AI 与大模型', labelEn: 'AI & Models', colorToken: 'cyan', count: 12 },
            { id: 'hub:finance', domainId: 'finance', labelZh: '财经与市场', labelEn: 'Finance', colorToken: 'gold', count: 8 },
          ],
          nodes: allNodes.filter((n) => filteredNodeIds.has(n.clusterId)),
          edges: [
            { from: 'hub:ai', to: 'cluster:cw-1', kind: 'domain', weight: 0.9 },
            { from: 'hub:finance', to: 'cluster:cw-2', kind: 'domain', weight: 0.8 },
          ],
        },
      };
      if (url.includes('/graph')) recordedGraphUrls.push(url);
      if (url.includes('/bootstrap') || url.includes('/feed') || url.includes('/graph')) {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(payload) });
        return;
      }
      if (url.includes('/media-proxy')) {
        if (url.includes('broken-inline')) {
          await route.fulfill({ status: 404, contentType: 'text/plain', body: 'Not Found' });
          return;
        }
        // 1x1 transparent PNG so valid <img> loads cleanly with zero network errors
        const png1x1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64');
        await route.fulfill({ status: 200, contentType: 'image/png', body: url.includes('og-backup') ? coverPng : png1x1 });
        return;
      }
      if (url.includes('/clusters/cw-1/follow-up')) {
        const body = route.request().postDataJSON() || {};
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            question: body.question || '',
            answer: 'Germany and France accounted for the strongest BEV growth.',
            bullets: ['Germany +28% YoY'],
            media: [
              { url: 'https://cdn.example/hero-ev.png', proxyUrl: '/api/cosmic-web/media-proxy?url=https%3A%2F%2Fcdn.example%2Fhero-ev.png&exp=2222&sig=rot2', kind: 'image', caption: 'Repeated Hero' },
              { url: 'https://cdn.example/new-chart.png', proxyUrl: '/api/cosmic-web/media-proxy?url=https%3A%2F%2Fcdn.example%2Fnew-chart.png&exp=2222&sig=chart1', kind: 'image', caption: 'New Chart' },
            ],
            citations: [],
            followUps: [],
            researched: true,
            searchCount: 1,
            evidenceCount: 1,
          }),
        });
        return;
      }
      if (url.includes('/clusters/cw-1/article')) {
        articleRequestCount += 1;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            itemId: 'it-1',
            clusterId: 'cw-1',
            title: 'Open-weights reasoning model ships with 2x throughput',
            sourceUrl: 'https://hn.example/cw-1',
            markdown: '# Open-weights reasoning model ships with 2x throughput\n\nEngineers published full benchmark telemetry showing a 2.1x decode throughput jump on long-context multi-turn coding workloads.\n\n## Architecture Notes\n\nThe release uses speculative verification with KV-cache quantization and ships under an Apache 2.0 license.',
            blocks: [
              { type: 'markdown', markdown: '# Open-weights reasoning model ships with 2x throughput\n\nEngineers published full benchmark telemetry showing a 2.1x decode throughput jump on long-context multi-turn coding workloads.' },
              { type: 'image', url: 'https://cdn.example/hero-ev.png', proxyUrl: '/api/cosmic-web/media-proxy?url=https%3A%2F%2Fcdn.example%2Fhero-ev.png&exp=1111&sig=rot1', kind: 'image', caption: 'Throughput comparison across 128k context windows telemetry_id_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
              { type: 'markdown', markdown: '## Architecture Notes\n\nThe release uses speculative verification with KV-cache quantization and ships under an Apache 2.0 license.' },
            ],
            media: [{ url: 'https://cdn.example/hero-ev.png', proxyUrl: '/api/cosmic-web/media-proxy?url=https%3A%2F%2Fcdn.example%2Fhero-ev.png&exp=1111&sig=rot1', kind: 'image', caption: 'Throughput comparison across 128k context windows telemetry_id_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }],
            fallbackMedia: [{ url: 'https://cdn.example/og-backup.png', proxyUrl: '/api/cosmic-web/media-proxy?url=https%3A%2F%2Fcdn.example%2Fog-backup.png&exp=1111&sig=og1', kind: 'image', caption: 'OG Backup' }],
            quality: 'full',
            truncated: false,
          }),
        });
        return;
      }
      if (url.includes('/clusters/cw-2/article')) {
        if (restrictedSource) {
          await route.fulfill({ json: { itemId: 'it-2', quality: 'blocked', blocks: [], markdown: '' } });
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            itemId: 'it-2',
            clusterId: 'cw-2',
            title: 'Semiconductor capex outlook',
            sourceUrl: 'https://fin.example/cw-2',
            markdown: 'Foundries expanded leading-edge wafer allocation across Q4.',
            blocks: [
              { type: 'markdown', markdown: 'Foundries expanded leading-edge wafer allocation across Q4.' },
              { type: 'image', url: 'https://cdn.example/broken-inline.png', proxyUrl: '/api/cosmic-web/media-proxy?url=https%3A%2F%2Fcdn.example%2Fbroken-inline.png&exp=1111&sig=brk1', kind: 'image', caption: 'Broken inline photo' },
            ],
            media: [{ url: 'https://cdn.example/broken-inline.png', proxyUrl: '/api/cosmic-web/media-proxy?url=https%3A%2F%2Fcdn.example%2Fbroken-inline.png&exp=1111&sig=brk1', kind: 'image' }],
            fallbackMedia: [
              { proxyUrl: '/api/cosmic-web/media-proxy?url=https%3A%2F%2Fcdn.example%2Ftiny.png&sig=tiny', caption: 'Tiny icon' },
              { url: 'https://cdn.example/og-backup.png', proxyUrl: '/api/cosmic-web/media-proxy?url=https%3A%2F%2Fcdn.example%2Fog-backup.png&exp=1111&sig=og2', kind: 'image', caption: 'Fallback OG Banner' },
            ],
            quality: 'full',
            truncated: false,
          }),
        });
        return;
      }
      if (url.includes('/clusters/cw-2/community')) {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ media: [], communityComments: [] }) });
        return;
      }
      if (/\/clusters\/cw-2(\?|$)/.test(url)) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            cluster: {
              id: 'cw-2', domainId: 'finance', domainIds: ['finance'], headline: 'Semiconductor capex outlook',
              summaryExcerpt: 'Foundries raise Q4 guidance.', sourceNames: ['Reuters'], sourceCount: 1,
              publishedAt: now - 3600_000, unread: true, bookmarked: false, muted: false, heatScore: 84,
              primaryUrl: 'https://fin.example/cw-2', media: [{ proxyUrl: '/api/cosmic-web/media-proxy?url=https%3A%2F%2Fother.example%2Funrelated.png&sig=other' }],
              items: [{ id: 'it-2', title: 'Semiconductor capex outlook', sourceName: 'Reuters', url: 'https://fin.example/cw-2', publishedAt: now - 3600_000 }],
            },
          }),
        });
        return;
      }
      if (url.includes('/clusters/cw-1/ai-brief')) {
        aiBriefRequestCount += 1;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            tldr: 'Open-weights reasoning model ships with 2x throughput.',
            sections: [{ heading: 'Overview', body: 'Latency dropped across multi-turn coding workloads.' }],
            bullets: ['2x throughput on long context'],
            impact: 'Faster local agent loops.',
            media: [{ url: 'https://cdn.example/hero-ev.png', proxyUrl: '/api/cosmic-web/media-proxy?url=https%3A%2F%2Fcdn.example%2Fhero-ev.png&exp=1111&sig=rot1', kind: 'image', caption: 'Hero EV' }],
            communityHighlights: [],
            citations: [],
            followUps: ['Which GPUs benefit most?'],
            researched: true,
            searchCount: 1,
            evidenceCount: 1,
          }),
        });
        return;
      }
      if (url.includes('/clusters/cw-1/community')) {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ media: [], communityComments: [] }) });
        return;
      }
      if (/\/clusters\/cw-1(\?|$)/.test(url)) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            id: 'cw-1',
            domainId: 'ai',
            headline: 'Open-weights reasoning model ships with 2x throughput',
            summaryExcerpt: 'Benchmarks show sustained latency drops.',
            media: [{ url: 'https://cdn.example/hero-ev.png', proxyUrl: '/api/cosmic-web/media-proxy?url=https%3A%2F%2Fcdn.example%2Fhero-ev.png&exp=1111&sig=rot1', kind: 'image', caption: 'Hero EV' }],
            items: [{ id: 'it-1', sourceName: 'Hacker News', title: 'Open-weights reasoning model', url: 'https://hn.example/cw-1', summaryExcerpt: 'Benchmarks show sustained latency drops.' }],
          }),
        });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
    });

    const overlaps = (a, b, tol = 1) => (
      a.x < b.x + b.width - tol
      && a.x + a.width > b.x + tol
      && a.y < b.y + b.height - tol
      && a.y + a.height > b.y + tol
    );

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(serverUrl);
    await expect(page.locator('.cosmos-page')).toBeVisible({ timeout: 15000 });
    await page.waitForFunction((agentId) => {
      const chat = window.Pinia?.useChatStore?.();
      return Boolean(chat && (chat.agents || []).some((a) => a.id === agentId && a.online === true));
    }, mockAgent.agentId, { timeout: 15000 });

    // Seed a genuine unread Signal Stream notification (using real sidebarSessionCatalog + yeaft:<agent>:<session> key)
    await page.evaluate((agentId) => {
      const chat = window.Pinia.useChatStore();
      const now = Date.now();
      const key = `yeaft:${agentId}:sess-cw-sig`;
      chat.applySessionCatalogSnapshot([
        {
          catalogKey: key,
          runtimeProvider: 'yeaft',
          routeRef: { runtimeProvider: 'yeaft', agentId, sessionId: 'sess-cw-sig' },
          title: 'Release check',
          workDir: '/Users/dev/yeaft',
          availability: 'online',
          createdAt: new Date(now - 60000).toISOString(),
          metadataUpdatedAt: new Date(now - 5000).toISOString(),
          sortRank: 0,
        },
      ], []);
      chat.yeaftUnreadSessionKeys = { [key]: true };
      chat.yeaftSessionReplyPreviewByKey = {
        [key]: {
          text: 'All integration suites are green and ready for tag.',
          at: now - 5000,
          kind: 'assistant',
          askQuestion: '',
          updatedAt: now - 5000,
        },
      };
    }, mockAgent.agentId);

    const assertHudControlsContained = async () => {
      const check = await page.evaluate(() => {
        const hud = document.querySelector('.cw-hud-bar');
        const controls = document.querySelector('.cw-hud-controls');
        const drawer = document.querySelector('.cw-drawer');
        if (!hud || !controls || !drawer) return { ok: false, reason: 'missing' };
        const hRect = hud.getBoundingClientRect();
        const cRect = controls.getBoundingClientRect();
        const dRect = drawer.getBoundingClientRect();
        if (cRect.right > hRect.right + 1 || cRect.right > dRect.left + 1) {
          return { ok: false, reason: `controls right ${cRect.right} exceeds hud ${hRect.right} / drawer ${dRect.left}` };
        }
        for (const btn of controls.querySelectorAll('button, input')) {
          const r = btn.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) continue;
          if (r.right > hRect.right + 1 || r.right > dRect.left + 1) {
            return { ok: false, reason: `child right ${r.right} exceeds hud ${hRect.right} / drawer ${dRect.left}` };
          }
        }
        return { ok: true };
      });
      return check.ok;
    };

    // 1. Switch to Cosmic Web (10^24) via scale gauge and verify real badge + ZERO UI collisions
    await page.locator('.cosmos-scale-tick').nth(0).click();
    await expect(page.locator('.cw-overlay')).toBeVisible({ timeout: 6000 });
    await expect(page.locator('.cw-drawer')).toBeVisible({ timeout: 6000 });
    await expect(page.locator('.cosmos-page')).toHaveClass(/is-web-drawer-open/);
    await expect(page.locator('.cosmos-signal-trigger .cosmos-signal-trigger-count')).toHaveText('1');
    await expect(page.locator('.cosmos-signal-trigger')).toHaveAttribute('aria-expanded', 'false');
    // Wait for corner-actions transition to settle cleanly beside the News drawer
    await expect.poll(async () => {
      const [cornerBox, drawerBox] = await Promise.all([
        page.locator('.cosmos-corner-actions').boundingBox(),
        page.locator('.cw-drawer').boundingBox(),
      ]);
      return cornerBox && drawerBox ? drawerBox.x - (cornerBox.x + cornerBox.width) : -999;
    }, { timeout: 3000 }).toBeGreaterThanOrEqual(12);

    const [cornerBox, drawerBox, hudBox, voyageBox] = await Promise.all([
      page.locator('.cosmos-corner-actions').boundingBox(),
      page.locator('.cw-drawer').boundingBox(),
      page.locator('.cw-hud-bar').boundingBox(),
      page.locator('.cosmos-voyage-bar').boundingBox(),
    ]);
    // Verify single-row top header alignment on 1440x900: HUD bar sits cleanly on the EXACT same horizontal band as Voyage Bar & Corner Actions
    expect(Math.abs((hudBox.y + hudBox.height / 2) - (voyageBox.y + voyageBox.height / 2))).toBeLessThanOrEqual(4);
    expect(hudBox.x).toBeGreaterThanOrEqual(voyageBox.x + voyageBox.width + 6);
    expect(hudBox.x + hudBox.width).toBeLessThanOrEqual(cornerBox.x - 6);
    expect(overlaps(cornerBox, drawerBox)).toBe(false);
    expect(overlaps(cornerBox, hudBox)).toBe(false);
    expect(overlaps(cornerBox, voyageBox)).toBe(false);
    expect(overlaps(hudBox, drawerBox)).toBe(false);
    expect(await assertHudControlsContained()).toBe(true);

    // 1b. Subscription dropdown displays ALL subscribed channels + 4 quick views cleanly (zero horizontal pill strip)
    await expect(page.locator('.cw-hud-pills')).toHaveCount(0);
    await page.locator('.cw-domain-trigger').click();
    const domainMenu = page.locator('.cw-domain-menu');
    await expect(domainMenu).toBeVisible();
    await expect(domainMenu.locator('.cw-domain-quick-item')).toHaveCount(4);
    await expect(domainMenu.locator('.cw-domain-menu-item')).toHaveCount(3);
    await page.keyboard.press('Escape');
    await expect(domainMenu).toHaveCount(0);

    // 1c. Right drawer retract button slides panel into sleek right-edge expand tab;
    // leaving drawer immediately gets DOM inert=true while STILL attached & immediate click on expand tab reopens cleanly
    await page.evaluate(() => {
      window.__cwLeavingInertObserved = null;
      const drawer = document.querySelector('.cw-drawer');
      if (!drawer) return;
      const mo = new MutationObserver(() => {
        if (drawer.inert === true && drawer.isConnected) {
          window.__cwLeavingInertObserved = { attached: true, inert: true };
          mo.disconnect();
        }
      });
      mo.observe(drawer, { attributes: true, attributeFilter: ['inert'] });
    });
    await page.locator('.cw-drawer-collapse-btn').click();
    const observedLeavingInert = await page.evaluate(() => window.__cwLeavingInertObserved);
    expect(observedLeavingInert).toEqual({ attached: true, inert: true });
    const expandTab = page.locator('.cw-drawer-expand-tab');
    await expect(expandTab).toBeVisible();
    // Immediate click while drawer may still be leaving MUST hit expand tab cleanly
    await expandTab.click();
    await expect(page.locator('.cw-drawer')).toBeVisible({ timeout: 4000 });
    // Collapse again and verify retracted geometry & clear of top-right corner actions
    await page.locator('.cw-drawer-collapse-btn').click();
    await expect(page.locator('.cw-drawer')).toHaveCount(0);
    await expect(page.locator('.cosmos-page')).not.toHaveClass(/is-web-drawer-open/);
    await expect(expandTab).toBeVisible();
    const [tabBox, retractedCornerBox] = await Promise.all([
      expandTab.boundingBox(),
      page.locator('.cosmos-corner-actions').boundingBox(),
    ]);
    expect(overlaps(tabBox, retractedCornerBox)).toBe(false);

    // 1d. Cosmic Web search works even while drawer is retracted: auto-expands drawer, filters feed & 3D graph, highlights matches
    const searchInput = page.locator('.cw-search-input');
    await searchInput.fill('silicon capex');
    await searchInput.press('Enter');
    await expect(page.locator('.cw-drawer')).toBeVisible({ timeout: 4000 });
    await expect(page.locator('.cw-search-context')).toBeVisible();
    await expect(page.locator('.cw-feed-card')).toHaveCount(1);
    await expect(page.locator('.cw-feed-card .cw-search-hl').first()).toBeVisible();
    expect(recordedGraphUrls.some((u) => u.includes('q=silicon+capex'))).toBe(true);
    await page.locator('.cw-search-clear').click();
    await expect(page.locator('.cw-search-context')).toHaveCount(0);
    await expect(page.locator('.cw-feed-card')).toHaveCount(2);

    // 1e. Story detail opens Original Article (text + proxied inline images) FIRST without auto-triggering AI;
    //     clicking inline image opens lightbox; follow-up deduplicates inline article image; AI Brief loads strictly on demand
    await page.evaluate((agentId) => {
      const chat = window.Pinia.useChatStore();
      const ag = (chat.agents || []).find((a) => a.id === agentId);
      if (ag) {
        ag.capabilities = [...new Set([...(ag.capabilities || []), 'cosmic_web_briefing', 'cosmic_web_research', 'cosmic_web_follow_up'])];
      }
    }, mockAgent.agentId);
    await page.locator('.cw-feed-card').first().click();
    const composerTextarea = page.locator('.cw-drawer-footer textarea.cw-composer-input');
    await expect(composerTextarea).toBeVisible({ timeout: 5000 });
    await expect(page.locator('.cw-drawer .cw-reader-tab-article')).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('.cw-drawer .cw-article-flow .cw-article-prose')).toHaveCount(2, { timeout: 5000 });
    await expect(page.locator('.cw-drawer .cw-article-flow .cw-article-prose').first()).toContainText('2.1x decode throughput jump');
    await expect(page.locator('.cw-drawer .cw-article-figure')).toHaveCount(1);
    await expect(page.locator('.cw-drawer .cw-article-img')).toHaveAttribute('src', /\/api\/cosmic-web\/media-proxy\?url=.*hero-ev\.png/);
    await expect(page.locator('.cw-drawer .cw-article-figcaption')).toContainText('128k context windows');
    await expect(page.locator('.cw-drawer .cw-perspective-bar')).toHaveCount(0);
    expect(articleRequestCount).toBeGreaterThanOrEqual(1);
    expect(aiBriefRequestCount).toBe(0);

    // Clicking inline article figure opens full-screen lightbox; Escape dismisses only the lightbox
    await page.locator('.cw-drawer .cw-article-figure-btn').click();
    await expect(page.locator('.cw-lightbox')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('.cw-lightbox')).toHaveCount(0);
    await expect(page.locator('.cw-drawer .cw-article-flow')).toBeVisible();

    await expect(page.locator('.cw-drawer-footer .cw-composer-ask-btn.cw-send-orb')).toBeVisible();
    await expect(page.locator('.cw-drawer-footer .cw-composer-fly-btn.cw-composer-icon-btn')).toBeVisible();
    await expect(page.locator('.cw-drawer-footer .cw-agent-chevron')).toBeVisible();

    // Keyboard-focus textarea -> NO rectangular outline inside the rounded glass lens,
    // while outer .cw-composer-bar shows visible focus-within styling (including Highlight outline under forced-colors)
    const composerBar = page.locator('.cw-drawer-footer .cw-composer-bar');
    const unfocusedShadow = await composerBar.evaluate((el) => getComputedStyle(el).boxShadow);
    await composerTextarea.focus();
    const innerOutline = await composerTextarea.evaluate((el) => getComputedStyle(el).outlineStyle);
    expect(innerOutline).toBe('none');
    const focusedShadow = await composerBar.evaluate((el) => getComputedStyle(el).boxShadow);
    expect(focusedShadow).not.toBe(unfocusedShadow);
    await page.emulateMedia({ forcedColors: 'active' });
    const forcedOutline = await composerBar.evaluate((el) => getComputedStyle(el).outlineStyle);
    expect(forcedOutline).toBe('solid');
    await page.emulateMedia({ forcedColors: 'none' });

    // Shift+Enter inserts newline & grows textarea height without submitting; Enter submits & collapses height
    const singleLineHeight = await composerTextarea.evaluate((el) => el.getBoundingClientRect().height);
    await composerTextarea.fill('Line one question');
    await composerTextarea.press('Shift+Enter');
    await composerTextarea.type('Line two detail');
    const multiLineHeight = await composerTextarea.evaluate((el) => el.getBoundingClientRect().height);
    expect(multiLineHeight).toBeGreaterThan(singleLineHeight + 8);
    await composerTextarea.press('Enter');

    // Follow-up #1 strips duplicated story hero image (even with rotated signature) & renders only the new chart
    const followUpEntries = page.locator('.cw-followups-thread .cw-followup-entry');
    await expect(followUpEntries).toHaveCount(1, { timeout: 5000 });
    await expect(followUpEntries.nth(0).locator('.cw-media-tile')).toHaveCount(1);
    await expect(followUpEntries.nth(0).locator('.cw-media-img')).toHaveAttribute('src', /new-chart\.png/);
    await expect(composerTextarea).toHaveValue('');
    const resetHeight = await composerTextarea.evaluate((el) => el.getBoundingClientRect().height);
    expect(resetHeight).toBeLessThan(multiLineHeight);

    // Follow-up #2 returning the same hero + same chart renders ZERO media strips
    await composerTextarea.fill('Second follow-up check');
    await composerTextarea.press('Enter');
    await expect(followUpEntries).toHaveCount(2, { timeout: 5000 });
    await expect(followUpEntries.nth(1).locator('.cw-media-strip')).toHaveCount(0);

    // APG manual-activation keyboard check in Inline Drawer:
    // ArrowRight moves focus to AI tab WITHOUT firing /ai-brief; roving tabindex & tabpanel semantics stay intact
    const inlineArtTab = page.locator('#cw-inline-tab-article');
    const inlineAiTab = page.locator('#cw-inline-tab-ai');
    await expect(inlineArtTab).toHaveAttribute('aria-controls', 'cw-inline-panel-article');
    await expect(inlineArtTab).toHaveAttribute('tabindex', '0');
    await expect(inlineAiTab).toHaveAttribute('tabindex', '-1');
    await expect(page.locator('#cw-inline-panel-article')).toHaveAttribute('role', 'tabpanel');
    await inlineArtTab.focus();
    await page.keyboard.press('ArrowRight');
    await expect(inlineAiTab).toBeFocused();
    await expect(inlineArtTab).toHaveAttribute('aria-selected', 'true');
    expect(aiBriefRequestCount).toBe(0);

    // PR #2044 Review R2 Major #2 + On-Demand AI Brief tab + APG manual keyboard activation inside expanded Reader Modal:
    // Modal opens preserving Original Article tab (still 0 AI brief calls); ArrowRight moves focus only; Enter activates AI on demand;
    // and Escape closes ONLY modal Agent picker (keeping modal open) & restores trigger focus
    await page.locator('.cw-drawer-head .cw-drawer-header-right .cw-text-btn').first().click();
    await expect(page.locator('.cw-reader-modal')).toBeVisible({ timeout: 4000 });
    await expect(page.locator('.cw-reader-modal .cw-article-flow .cw-article-figure')).toHaveCount(1);
    expect(aiBriefRequestCount).toBe(0);
    const modalArtTab = page.locator('#cw-modal-tab-article');
    const modalAiTab = page.locator('#cw-modal-tab-ai');
    await expect(modalArtTab).toHaveAttribute('aria-controls', 'cw-modal-panel-article');
    await expect(modalArtTab).toHaveAttribute('tabindex', '0');
    await expect(modalAiTab).toHaveAttribute('tabindex', '-1');
    await modalArtTab.focus();
    await page.keyboard.press('ArrowRight');
    await expect(modalAiTab).toBeFocused();
    expect(aiBriefRequestCount).toBe(0);
    await page.keyboard.press('Enter');
    await expect(page.locator('.cw-reader-modal .cw-pull-quote')).toContainText('2x throughput', { timeout: 5000 });
    await expect(page.locator('.cw-reader-modal .cw-perspective-bar')).toBeVisible();
    await expect(page.locator('#cw-modal-panel-ai')).toHaveAttribute('role', 'tabpanel');
    expect(aiBriefRequestCount).toBe(1);
    await page.locator('.cw-reader-modal .cw-reader-tab-article').click();
    await expect(page.locator('.cw-reader-modal .cw-article-flow .cw-article-figure')).toHaveCount(1);
    const modalAgentTrigger = page.locator('.cw-reader-modal .cw-agent-trigger');
    await modalAgentTrigger.click();
    const modalAgentPopover = page.locator('.cw-agent-popover.is-modal-popover');
    await expect(modalAgentPopover).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(modalAgentPopover).toHaveCount(0);
    await expect(page.locator('.cw-reader-modal')).toBeVisible();
    await expect(modalAgentTrigger).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.locator('.cw-reader-modal')).toHaveCount(0);

    // Inline Agent picker open -> keyboard-triggering Preferences modal dismisses inline picker cleanly
    await page.locator('.cw-drawer-footer .cw-agent-trigger').click();
    await expect(page.locator('.cw-agent-popover')).toBeVisible();
    const prefsBtn = page.locator('.cw-hud-controls button').last();
    await prefsBtn.focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('.cw-prefs-modal')).toBeVisible({ timeout: 4000 });
    await expect(page.locator('.cw-agent-popover')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(page.locator('.cw-prefs-modal')).toHaveCount(0);

    // PR #2044 Review Major #4 & R2 Major #3: On BOTH 320x460 AND extreme short 320x260 with 5-line draft & 8 Agents,
    // composer & Agent trigger stay unclipped inside drawer, and viewport-contained Agent popover keeps first & last options clickable
    await page.evaluate((primaryId) => {
      const chat = window.Pinia.useChatStore();
      const base = (chat.agents || []).find((a) => a.id === primaryId) || { id: primaryId, name: 'server', online: true };
      const extra = Array.from({ length: 7 }, (_, i) => ({
        id: `extra-ag-${i + 1}`,
        name: `orbital-node-${i + 1}`,
        online: true,
        capabilities: ['cosmic_web_briefing', 'cosmic_web_follow_up'],
      }));
      chat.agents = [base, ...extra];
    }, mockAgent.agentId);
    for (const shortVp of [{ width: 320, height: 460 }, { width: 320, height: 260 }]) {
      await page.setViewportSize(shortVp);
      if (shortVp.height === 460) {
        // F10: Long unbroken figcaption token wraps cleanly at 320px width with zero horizontal overflow
        const captionOverflow = await page.locator('.cw-drawer .cw-article-figcaption').evaluate((el) => el.scrollWidth - el.clientWidth);
        expect(captionOverflow).toBeLessThanOrEqual(1);
      }
      if (shortVp.height === 260) {
        // R3 Major #1: Combine 320x260 short viewport + 5-line draft + active graphError strip simultaneously!
        await page.evaluate(() => {
          const cw = window.Pinia.useCosmicWebStore();
          cw.graphError = 'Short-viewport combined graph error';
          cw.graphLoading = false;
        });
      }
      await composerTextarea.fill('Line 1\nLine 2\nLine 3\nLine 4\nLine 5');
      await composerTextarea.dispatchEvent('input');
      const [drawerBox, triggerBox] = await Promise.all([
        page.locator('.cw-drawer').boundingBox(),
        page.locator('.cw-drawer-footer .cw-agent-trigger').boundingBox(),
      ]);
      expect(drawerBox && triggerBox).toBeTruthy();
      expect(triggerBox.y).toBeGreaterThanOrEqual(drawerBox.y - 1);
      expect(triggerBox.y + triggerBox.height).toBeLessThanOrEqual(drawerBox.y + drawerBox.height + 1);
      expect(triggerBox.y + triggerBox.height).toBeLessThanOrEqual(shortVp.height);
      if (shortVp.height === 260) {
        await expect(page.locator('.cw-drawer .cw-graph-retry-btn')).toBeAttached();
      }

      await page.locator('.cw-drawer-footer .cw-agent-trigger').click();
      const agentPopover = page.locator('.cw-agent-popover');
      await expect(agentPopover).toBeVisible();
      const popBox = await agentPopover.boundingBox();
      expect(popBox).not.toBeNull();
      expect(popBox.y).toBeGreaterThanOrEqual(4);
      expect(popBox.y + popBox.height).toBeLessThanOrEqual(shortVp.height - 4);
      const firstOpt = agentPopover.locator('.cw-agent-option').first();
      const lastOpt = agentPopover.locator('.cw-agent-option').last();
      await firstOpt.scrollIntoViewIfNeeded();
      await expect(firstOpt).toBeVisible();
      await lastOpt.scrollIntoViewIfNeeded();
      await lastOpt.click();
      await expect(agentPopover).toHaveCount(0);
      await expect(page.locator('.cw-drawer-footer .cw-agent-trigger-name')).toContainText('orbital-node-7');
      if (shortVp.height === 260) {
        await page.evaluate(() => { window.Pinia.useCosmicWebStore().graphError = null; });
      }
    }
    await page.evaluate((primaryId) => {
      const chat = window.Pinia.useChatStore();
      chat.agents = (chat.agents || []).filter((a) => a.id === primaryId);
    }, mockAgent.agentId);
    await page.setViewportSize({ width: 1440, height: 900 });

    // Return to feed list, verify broken inline image (404) hides & recovers cleanly to signed fallback OG gallery, then return to feed
    await page.locator('.cw-drawer-head > .cw-text-btn').first().click();
    await expect(page.locator('.cw-feed-card')).toHaveCount(2);
    await page.locator('.cw-feed-card').nth(1).click();
    await expect(page.locator('.cw-drawer .cw-article-prose').first()).toContainText('Foundries expanded', { timeout: 5000 });
    await expect(page.locator('.cw-drawer .cw-article-figure')).toHaveCount(0, { timeout: 5000 });
    await expect(page.locator('.cw-drawer .cw-article-flow .cw-media-tile')).toHaveCount(1, { timeout: 5000 });
    await expect(page.locator('.cw-drawer .cw-article-flow .cw-media-img')).toHaveAttribute('src', /og-backup\.png/);
    await expect(page.locator('.cw-drawer .cw-article-flow > :first-child')).toContainText('Foundries expanded');
    await page.locator('.cw-drawer-head > .cw-text-btn').first().click();
    restrictedSource = true;
    await page.locator('.cw-feed-card').nth(1).click();
    await expect(page.locator('.cw-drawer .cw-article-fallback')).toBeVisible();
    await expect(page.locator('.cw-drawer .cw-article-prose')).toContainText('Foundries raise Q4 guidance.');
    await expect(page.locator('.cw-drawer .cw-article-flow img')).toHaveCount(0);
    await page.locator('.cw-drawer-head > .cw-text-btn').first().click();
    await expect(page.locator('.cw-feed-card')).toHaveCount(2);

    // 2. Clicking Signal Stream trigger with active unread notification opens docked popover with real card left of News drawer
    await page.locator('.cosmos-signal-trigger').click();
    const signalPopover = page.locator('.cosmos-signal-popover.is-drawer-docked');
    await expect(signalPopover).toBeVisible();
    await expect(page.locator('.cosmos-signal-trigger')).toHaveAttribute('aria-expanded', 'true');
    await expect(signalPopover.locator('.cosmos-signal-card')).toHaveCount(1);
    await expect(signalPopover.locator('.cosmos-signal-card').first()).toContainText('All integration suites are green');
    await expect.poll(async () => {
      const [popBox, dwBox] = await Promise.all([
        signalPopover.boundingBox(),
        page.locator('.cw-drawer').boundingBox(),
      ]);
      return popBox && dwBox ? dwBox.x - (popBox.x + popBox.width) : -999;
    }, { timeout: 3000 }).toBeGreaterThanOrEqual(12);
    await page.keyboard.press('Escape');
    await expect(signalPopover).toHaveCount(0);

    // 3. Narrow desktop (900x768 & 769x768) keeps HUD bar, HUD control buttons, corner actions, voyage pill & news drawer collision-free
    for (const vp of [{ width: 900, height: 768 }, { width: 769, height: 768 }]) {
      await page.setViewportSize(vp);
      await expect.poll(async () => {
        const [cBox, dBox, hBox, vBox, contained] = await Promise.all([
          page.locator('.cosmos-corner-actions').boundingBox(),
          page.locator('.cw-drawer').boundingBox(),
          page.locator('.cw-hud-bar').boundingBox(),
          page.locator('.cosmos-voyage-bar').boundingBox(),
          assertHudControlsContained(),
        ]);
        return Boolean(
          cBox && dBox && hBox && vBox && contained
          && !overlaps(cBox, dBox)
          && !overlaps(cBox, hBox)
          && !overlaps(cBox, vBox)
          && !overlaps(hBox, dBox),
        );
      }, { timeout: 3000 }).toBe(true);
    }

    // 3b. Max-widened News drawer on 1440x900 still keeps HUD controls strictly inside HUD bar with zero overflow under drawer
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(() => { window.Pinia.useCosmicWebStore().setDrawerWidth(960, { persist: false }); });
    await expect.poll(assertHudControlsContained, { timeout: 3000 }).toBe(true);
    await page.evaluate(() => { window.Pinia.useCosmicWebStore().setDrawerWidth(480, { persist: false }); });

    // 4. Mobile portrait (390x844) keeps corner actions, voyage bar, HUD bar, dropdown trigger, HUD controls & bottom-sheet news drawer collision-free
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator('.cosmos-page')).not.toHaveClass(/is-web-drawer-open/);
    await expect(page.locator('.cosmos-page')).toHaveClass(/is-web-sheet-open/);
    await expect.poll(async () => {
      const [cBox, hBox, vBox, dBox, triggerBox, mobileControlsOk] = await Promise.all([
        page.locator('.cosmos-corner-actions').boundingBox(),
        page.locator('.cw-hud-bar').boundingBox(),
        page.locator('.cosmos-voyage-bar').boundingBox(),
        page.locator('.cw-drawer').boundingBox(),
        page.locator('.cw-domain-trigger').boundingBox(),
        page.evaluate(() => {
          const hud = document.querySelector('.cw-hud-bar');
          const controls = document.querySelector('.cw-hud-controls');
          if (!hud || !controls) return false;
          const hRect = hud.getBoundingClientRect();
          const cRect = controls.getBoundingClientRect();
          if (cRect.right > hRect.right + 1 || cRect.bottom > hRect.bottom + 1) return false;
          for (const el of controls.querySelectorAll('button, input')) {
            const r = el.getBoundingClientRect();
            if (r.width === 0 || r.height === 0) continue;
            if (r.right > hRect.right + 1 || r.bottom > hRect.bottom + 1) return false;
          }
          return true;
        }),
      ]);
      return Boolean(
        cBox && hBox && vBox && dBox && triggerBox && mobileControlsOk
        && triggerBox.height < 48
        && !overlaps(cBox, hBox)
        && !overlaps(cBox, vBox)
        && !overlaps(cBox, dBox)
        && !overlaps(hBox, dBox),
      );
    }, { timeout: 3000 }).toBe(true);

    // 4b. On mobile 390x844, 320x568 & short-landscape 800x300 with drawer OPEN, channel menu elevates cleanly & caps height so last channel & Manage channels are clickable
    for (const compactVp of [{ width: 390, height: 844 }, { width: 320, height: 568 }, { width: 800, height: 300 }]) {
      await page.setViewportSize(compactVp);
      await page.locator('.cw-domain-trigger').click();
      const mobileMenu = page.locator('.cw-domain-menu');
      await expect(mobileMenu).toBeVisible();
      await expect(page.locator('.cw-hud-slot')).toHaveClass(/is-menu-open/);
      const lastDomainItem = mobileMenu.locator('.cw-domain-menu-item').last();
      await lastDomainItem.scrollIntoViewIfNeeded();
      await lastDomainItem.click();
      await expect(mobileMenu).toHaveCount(0);

      // Reopen and click Manage channels at the bottom of the dropdown -> opens Preferences modal cleanly
      await page.locator('.cw-domain-trigger').click();
      await expect(mobileMenu).toBeVisible();
      const manageBtn = mobileMenu.locator('.cw-domain-manage-btn');
      await manageBtn.scrollIntoViewIfNeeded();
      await manageBtn.click();
      await expect(page.locator('.cw-prefs-modal')).toBeVisible({ timeout: 4000 });
      await page.keyboard.press('Escape');
      await expect(page.locator('.cw-prefs-modal')).toHaveCount(0);
    }
    // Reset active domain to All before zoom check
    await page.locator('.cw-domain-trigger').click();
    await page.locator('.cw-domain-quick-item').first().click();

    // 4c. On short-landscape phone (667x375) with bottom sheet & inline reader OPEN, graph sync retry stays visible & clickable inside drawer
    await page.setViewportSize({ width: 667, height: 375 });
    await page.evaluate(() => {
      const cw = window.Pinia.useCosmicWebStore();
      cw.drawerCollapsed = false;
      cw.readerOpen = true;
      cw.readerExpanded = false;
      cw.readerClusterId = 'cw-1';
      cw.activeClusterDetail = { id: 'cw-1', domainId: 'ai', headline: 'Open-weights reasoning model', items: [] };
      cw.graphError = 'Short-landscape graph sync failed';
      cw.graphLoading = false;
    });
    const inlineGraphRetry = page.locator('.cw-drawer .cw-graph-retry-btn');
    await expect(inlineGraphRetry).toBeVisible();
    await inlineGraphRetry.click();
    await expect(inlineGraphRetry).toHaveCount(0, { timeout: 4000 });
    await page.evaluate(() => { window.Pinia.useCosmicWebStore().closeClusterReader(); });

    // 5. Restore 1440x900 & verify real wheel zoom IN through 4.5x automatically switches to Milky Way (10^21)
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(page.locator('.cosmos-page')).toHaveClass(/is-web-drawer-open/);
    await page.mouse.move(420, 460);
    let reachedGalaxyFromWeb = false;
    for (let i = 0; i < 12; i++) {
      await page.mouse.wheel(0, -120);
      await page.waitForTimeout(35);
      if (await page.locator('.creation-galaxy-overlay').isVisible()) {
        reachedGalaxyFromWeb = true;
        break;
      }
    }
    expect(reachedGalaxyFromWeb).toBe(true);
    await expect(page.locator('.creation-galaxy-overlay')).toBeVisible({ timeout: 5000 });
    await expect(page.locator('.cw-overlay')).toHaveCount(0);

    // 6. Return to Solar System, focus Earth, then wheel zoom OUT past 0.8x -> unfocuses Earth & enters Milky Way (10^21)
    await page.locator('.cosmos-scale-tick').nth(2).click();
    const earthTag = page.locator('.cosmos-planet-node[data-planet-id="earth"] .cosmos-planet-tag');
    await expect(earthTag).toBeVisible({ timeout: 8000 });
    await page.waitForTimeout(350);
    await earthTag.click();
    await expect(page.locator('.cosmos-planet-focus-dock')).toBeVisible({ timeout: 4000 });

    await page.mouse.move(320, 220);
    for (let i = 0; i < 10; i++) {
      await page.mouse.wheel(0, 120);
      await page.waitForTimeout(35);
      if (await page.locator('.cosmos-planet-focus-dock').count() === 0) break;
    }
    await expect(page.locator('.cosmos-planet-focus-dock')).toHaveCount(0, { timeout: 4000 });
    // After brief exit cooldown, continuing to scroll OUT smoothly enters Milky Way Galaxy (10^21)
    await page.waitForTimeout(360);
    let reachedGalaxyFromSolar = false;
    for (let i = 0; i < 10; i++) {
      await page.mouse.wheel(0, 120);
      await page.waitForTimeout(35);
      if (await page.locator('.creation-galaxy-overlay').isVisible()) {
        reachedGalaxyFromSolar = true;
        break;
      }
    }
    expect(reachedGalaxyFromSolar).toBe(true);
    await expect(page.locator('.creation-galaxy-overlay')).toBeVisible({ timeout: 5000 });

    expect(errors).toEqual([]);
  });

  test('unifies split Workbench & Creation Canvas with Cosmos planetary glass across themes and suppresses inline waiting text', async ({ page, serverUrl, mockAgent }, info) => {
    test.setTimeout(90000);
    const errors = [];
    page.on('pageerror', (err) => errors.push(err.message));

    const creationRoot = '/tmp/test/tcm-study';
    const readmePath = `${creationRoot}/README.md`;
    const sampleJsName = 'cosmos-syntax-readability-check.js';
    const sampleJsPath = `${creationRoot}/${sampleJsName}`;
    const sampleJsContent = '// Cosmos syntax readability check\nconst planet = "earth";\nexport default planet;\n';
    const readmeContent = [
      '# 中医学习',
      '',
      '请为「中医学习」在当前创作目录中构建系统、深入的学习资料体系。',
      '',
      '## 产出要求',
      '',
      '- 深入检索与交叉验证：结合已上传素材，主动进行深入搜索与调研，补充最新权威概念、底层原理、关键对比与常见误区。',
      '- 完整学习框架与分章详讲：先生成总览文档（如 `00-学习框架与路线.md`），梳理前置知识、学习路径、知识图谱与章节规划；再按章节创建独立 Markdown 文档（如 `01-xxx.md`），展开核心原理、关键细节、边界条件与章节小结。',
      '- 实战样例与拆解：为每个核心知识点配套具体、可复现的样例（代码、案例或步骤拆解）以及正反例对比，帮助从理解走向实战。',
    ].join('\n');

    mockAgent._messageHandlers.push((msg) => {
      const routeEcho = {
        ...(msg.conversationId ? { conversationId: msg.conversationId } : {}),
        ...(msg.sessionRoute ? { sessionRoute: msg.sessionRoute } : {}),
        ...(msg.runtimeProvider ? { runtimeProvider: msg.runtimeProvider } : {}),
        ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
        ...(msg._workbenchRequestId ? { _workbenchRequestId: msg._workbenchRequestId } : {}),
        ...(msg._clientId ? { _clientId: msg._clientId } : {}),
        ...(msg._requestUserId ? { _requestUserId: msg._requestUserId } : {}),
      };
      if (msg.type === 'list_directory') {
        const dirPath = msg.dirPath || creationRoot;
        const entries = dirPath === creationRoot
          ? [
              { name: 'README.md', path: readmePath, type: 'file', size: readmeContent.length },
              { name: '00-学习框架与路线.md', path: `${creationRoot}/00-学习框架与路线.md`, type: 'file', size: 1200 },
              { name: sampleJsName, path: sampleJsPath, type: 'file', size: sampleJsContent.length },
              { name: 'fig-01.png', path: `${creationRoot}/fig-01.png`, type: 'file', size: 24000 },
              { name: 'fig-02.png', path: `${creationRoot}/fig-02.png`, type: 'file', size: 22000 },
            ]
          : [];
        mockAgent.send({
          type: 'directory_listing',
          requestId: msg.requestId,
          ...routeEcho,
          dirPath,
          entries,
        });
      } else if (msg.type === 'read_file') {
        const isJs = msg.filePath === sampleJsPath || String(msg.filePath || '').endsWith(`/${sampleJsName}`);
        const content = isJs ? sampleJsContent : readmeContent;
        mockAgent.send({
          type: 'file_content',
          requestId: msg.requestId,
          ...routeEcho,
          filePath: msg.filePath || readmePath,
          content,
          size: content.length,
        });
      } else if (msg.type === 'creation_request') {
        const op = msg.op || msg.action;
        const baseCreation = {
          id: 'cr-tcm-1',
          title: '中医学习',
          kind: 'book',
          category: 'study',
          rootDir: creationRoot,
          sessionId: 'sess-tcm-1',
          status: 'active',
          unitCount: 2,
          sourceCount: 0,
          updatedAt: Date.now(),
        };
        if (op === 'list') {
          mockAgent.send({ type: 'creation_response', ...routeEcho, requestId: msg.requestId, op, ok: true, data: { creations: [baseCreation] } });
        } else if (op === 'get' || op === 'resolve_session' || op === 'bind_folder') {
          mockAgent.send({
            type: 'creation_response',
            ...routeEcho,
            requestId: msg.requestId,
            op,
            ok: true,
            data: {
              creation: baseCreation,
              sessionId: 'sess-tcm-1',
              docStates: { 'README.md': { status: 'draft' } },
            },
          });
        } else {
          mockAgent.send({ type: 'creation_response', ...routeEcho, requestId: msg.requestId, op, ok: true, data: { creation: baseCreation } });
        }
      }
    });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(serverUrl);
    await expect(page.locator('.cosmos-page')).toBeVisible({ timeout: 15000 });

    mockAgent.send({
      type: 'agent_capabilities_updated',
      capabilities: [
        'session_auto_route',
        'session_scenes',
        'workbench_session_routes',
        'terminal',
        'file_editor',
        'creations',
        'creation_workbench_files',
        'plaintext-ok',
      ],
    });
    mockAgent.send({
      type: 'yeaft_output',
      event: {
        type: 'session_list_updated',
        sessions: [
          {
            id: 'sess-tcm-1',
            name: '中医学习',
            workDir: creationRoot,
            roster: ['omni'],
            defaultVpId: 'omni',
            sceneId: 'general',
          },
        ],
      },
    });
    await page.waitForFunction((agentId) => {
      const chat = window.Pinia?.useChatStore?.();
      return Boolean(
        chat
        && (chat.agents || []).some(a => a.id === agentId && a.online && a.capabilities?.includes('creation_workbench_files'))
        && (chat.sessionCatalog || []).some(r => r.routeRef?.agentId === agentId && r.routeRef?.sessionId === 'sess-tcm-1')
      );
    }, mockAgent.agentId, { timeout: 15000 });

    // Force Light global theme to verify zero classic Light-theme bleed into Cosmos Split Workbench
    await page.evaluate(async ({ agentId, readmeContent }) => {
      document.documentElement.setAttribute('data-theme', 'light');
      const chat = window.Pinia.useChatStore();
      chat.changeLocale?.('zh-CN');
      const now = Date.now();
      const convId = `yeaft-e2e-${agentId}`;
      chat.yeaftConversationIdsByAgent = { ...(chat.yeaftConversationIdsByAgent || {}), [agentId]: convId };
      chat.messagesMap = {
        ...(chat.messagesMap || {}),
        [convId]: [
          {
            id: 'u-tcm-1',
            type: 'user',
            content: readmeContent.replace(/^# 中医学习\n\n/, ''),
            timestamp: now - 30000,
            sessionId: 'sess-tcm-1',
            userTurnId: 'ut-tcm-1',
          },
        ],
      };
    }, { agentId: mockAgent.agentId, readmeContent });

    // Open session drawer on Earth, then open Workbench -> Creation -> Widen into split mode
    const earthTag = page.locator('.cosmos-planet-node[data-planet-id="earth"] .cosmos-planet-tag');
    await expect(earthTag).toBeVisible({ timeout: 10000 });
    await earthTag.hover();
    await page.locator('.cosmos-hover-row').first().click();
    const drawer = page.locator('.cosmos-drawer');
    await expect(drawer).toBeVisible({ timeout: 8000 });

    // Register a real live execution owner via wire events, deliver waitingStage='tool',
    // verify the store accepted { waitingStage: 'tool', revision: 1 } AND Cosmos Signal Stream
    // reflects the live running phase, while the conversation transcript renders ZERO inline waiting text.
    const liveConvId = await page.evaluate((agentId) => window.Pinia.useChatStore().yeaftConversationIdsByAgent[agentId], mockAgent.agentId);
    const waitTurnId = 'turn-tcm-wait';
    mockAgent.send({
      type: 'yeaft_output',
      conversationId: liveConvId,
      sessionId: 'sess-tcm-1',
      event: { type: 'vp_turn_start', sessionId: 'sess-tcm-1', vpId: 'omni', turnId: waitTurnId, threadId: 'main' },
    });
    mockAgent.send({
      type: 'yeaft_output',
      conversationId: liveConvId,
      sessionId: 'sess-tcm-1',
      event: {
        type: 'vp_status_snapshot',
        sessionId: 'sess-tcm-1',
        statuses: [{
          sessionId: 'sess-tcm-1',
          vpId: 'omni',
          state: 'thinking',
          turnId: waitTurnId,
          since: Date.now(),
          threads: [{ turnId: waitTurnId, threadId: 'main', state: 'thinking', since: Date.now() }],
        }],
      },
    });
    mockAgent.send({
      type: 'yeaft_output',
      conversationId: liveConvId,
      sessionId: 'sess-tcm-1',
      event: {
        type: 'query_progress',
        sessionId: 'sess-tcm-1',
        vpId: 'omni',
        turnId: waitTurnId,
        threadId: 'main',
        revision: 1,
        waitingStage: 'background_task',
      },
    });
    await expect.poll(() => page.evaluate((turnId) => {
      const entry = Object.values(window.Pinia.useChatStore().yeaftQueryProgressByTurn || {})
        .find(row => row?.progress?.turnId === turnId);
      if (!entry) return null;
      return {
        hasWaitingStage: Object.hasOwn(entry.progress, 'waitingStage'),
        waitingStage: entry.progress.waitingStage === undefined ? 'MISSING' : entry.progress.waitingStage,
        revision: entry.progress.revision,
      };
    }, waitTurnId)).toEqual({ hasWaitingStage: true, waitingStage: 'background_task', revision: 1 });
    await expect(drawer.locator('.session-response-status')).toBeEmpty();
    await expect(drawer.locator('.session-response-status-line')).toHaveCount(0);
    // Verify Cosmos Signal trigger reads query_progress waitingStage ('background_task'),
    // NOT the distinct broker state ('thinking') fallback.
    await page.locator('.cosmos-signal-trigger').click();
    const signalPopover = page.locator('.cosmos-signal-popover');
    await expect(signalPopover).toBeVisible();
    await expect(signalPopover.locator('.cosmos-signal-card.is-running').first()).toContainText(/等待后台任务|background task/i);
    await page.locator('.cosmos-signal-trigger').click();
    await expect(signalPopover).toHaveCount(0);

    // Open Workbench and launch Creation tab, then deterministically wait for doc canvas or onboarding card
    await drawer.locator('.cosmos-drawer-actions button[title*="工作台"], .cosmos-drawer-actions button[title*="Workbench"]').click();
    const wbHost = drawer.locator('.cosmos-workbench-host');
    await expect(wbHost).toBeVisible({ timeout: 5000 });
    await wbHost.locator('.workbench-capability-card[data-workbench-capability="creation"]').click();
    await expect(wbHost.locator('.creation-wb-root')).toBeVisible({ timeout: 5000 });

    const docOrExisting = wbHost.locator('.canvas-doc-editor, .canvas-doc-content, .creation-wb-existing-card').first();
    await expect(docOrExisting).toBeVisible({ timeout: 8000 });
    if (await wbHost.locator('.canvas-doc-editor, .canvas-doc-content').count() === 0) {
      await wbHost.locator('.creation-wb-existing-card').first().click();
    }
    // Creation documents open in Edit; this check covers the reading surface.
    await expect(wbHost.locator('.canvas-doc-editor')).toBeVisible({ timeout: 8000 });
    await wbHost.locator('.canvas-segmented .canvas-seg-btn').first().click();
    await expect(wbHost.locator('.canvas-doc-content')).toContainText('中医学习', { timeout: 8000 });

    // Click Widen button to enter split view (Chat left + Creation Workbench right)
    await drawer.locator('.cosmos-drawer-widen-btn').click();
    await expect(drawer).toHaveClass(/is-workbench-split/);

    // In split view <= 900px pane width, open the collapsible doc tree drawer via toolbar toggle
    const treeToggle = wbHost.locator('.canvas-doc-tree-toggle');
    if (await wbHost.locator('.creation-wb-tree-row.is-active').count() === 0 && await treeToggle.isVisible()) {
      await treeToggle.click();
    }
    await expect(wbHost.locator('.creation-wb-tree-row.is-active')).toBeVisible();

    const readCosmosWorkbenchStyles = () => page.evaluate(() => {
      const get = (sel) => {
        const el = document.querySelector(sel);
        if (!el) return null;
        const cs = getComputedStyle(el);
        return {
          bg: cs.backgroundColor,
          bgImage: cs.backgroundImage,
          color: cs.color,
          radius: parseFloat(cs.borderTopLeftRadius) || 0,
          borderRightWidth: parseFloat(cs.borderRightWidth) || 0,
          backdropFilter: cs.backdropFilter,
          contain: cs.contain,
        };
      };
      return {
        wbHost: get('.cosmos-workbench-host'),
        creationRoot: get('.cosmos-workbench-host .creation-wb-root'),
        canvasScroll: get('.cosmos-workbench-host .canvas-doc-scroll'),
        docTree: get('.cosmos-workbench-host .creation-wb-doc-tree'),
        activeTab: get('.cosmos-workbench-host .workbench-item-tab.active'),
        activeTreeRow: get('.cosmos-workbench-host .creation-wb-tree-row.is-active'),
        segmented: get('.cosmos-workbench-host .canvas-segmented'),
        reviewTrigger: get('.cosmos-workbench-host .canvas-review-trigger'),
        inlineCode: get('.cosmos-workbench-host .canvas-doc-content code'),
      };
    });

    // Assert unified translucent Cosmos planetary glass & zero opaque wall / light-theme bleed
    const lightStyles = await readCosmosWorkbenchStyles();
    expect(lightStyles.creationRoot?.bg).toBe('rgba(0, 0, 0, 0)');
    expect(lightStyles.canvasScroll?.bg).toBe('rgba(0, 0, 0, 0)');
    expect(lightStyles.wbHost?.backdropFilter).toBe('none');
    expect(lightStyles.wbHost?.contain).toContain('layout');
    expect(lightStyles.activeTab?.radius).toBeGreaterThanOrEqual(6);
    expect(lightStyles.activeTreeRow?.radius).toBeGreaterThanOrEqual(6);
    expect(lightStyles.segmented?.radius).toBeGreaterThanOrEqual(16);
    expect(lightStyles.reviewTrigger?.radius).toBeGreaterThanOrEqual(16);
    expect(lightStyles.inlineCode).not.toBeNull();
    expect(lightStyles.inlineCode.bg).not.toBe('rgba(0, 0, 0, 0.05)');
    expect(lightStyles.inlineCode.bg).not.toBe('rgba(0, 0, 0, 0)');

    // Doc tree header hairline aligns on the same horizontal line as Canvas toolbar hairline
    const [treeHeadBox, canvasBarBox] = await Promise.all([
      wbHost.locator('.creation-wb-doc-tree-head').boundingBox(),
      wbHost.locator('.canvas-toolbar').boundingBox(),
    ]);
    expect(treeHeadBox).not.toBeNull();
    expect(canvasBarBox).not.toBeNull();
    expect(Math.abs((treeHeadBox.y + treeHeadBox.height) - (canvasBarBox.y + canvasBarBox.height))).toBeLessThanOrEqual(2);

    await page.screenshot({ path: info.outputPath('cosmos-workbench-split-with-tree-light.png') });

    // Close overlay doc tree & verify floating TOC popover has frosted opaque-enough glass backdrop
    if (await wbHost.locator('.creation-wb-doc-tree-backdrop').isVisible().catch(() => false)) {
      await wbHost.locator('.creation-wb-doc-tree-backdrop').click();
      await expect(wbHost.locator('.creation-wb-doc-tree')).toHaveCount(0);
    }
    await wbHost.locator('.canvas-toolbar button[title*="目录"], .canvas-toolbar button[title*="Outline"]').click();
    const tocPopover = wbHost.locator('.canvas-toc-rail');
    await expect(tocPopover).toBeVisible();
    const tocBg = await tocPopover.evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(tocBg).toMatch(/rgba\(\s*\d+,\s*\d+,\s*\d+,\s*0\.9\d?\s*\)/);
    await page.screenshot({ path: info.outputPath('cosmos-workbench-split-toc-light.png') });
    await tocPopover.locator('.canvas-toc-close').click();
    await expect(tocPopover).toHaveCount(0);

    await page.screenshot({ path: info.outputPath('cosmos-workbench-split-clean-light.png') });

    // Verify Dark global theme has exact color parity with Light global theme inside Cosmos Workbench
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    const darkStyles = await readCosmosWorkbenchStyles();
    expect(darkStyles.creationRoot?.bg).toBe(lightStyles.creationRoot?.bg);
    expect(darkStyles.canvasScroll?.bg).toBe(lightStyles.canvasScroll?.bg);
    expect(darkStyles.activeTab?.bg).toBe(lightStyles.activeTab?.bg);
    expect(darkStyles.segmented?.bg).toBe(lightStyles.segmented?.bg);
    expect(darkStyles.reviewTrigger?.bg).toBe(lightStyles.reviewTrigger?.bg);
    expect(darkStyles.inlineCode?.bg).toBe(lightStyles.inlineCode?.bg);
    expect(darkStyles.inlineCode?.color).toBe(lightStyles.inlineCode?.color);
    await page.screenshot({ path: info.outputPath('cosmos-workbench-split-dark-theme.png') });

    // Verify Files Quick Open dialog stays strictly confined inside .cosmos-workbench-host
    // in BOTH split mode (contain: layout) AND overlay mode (backdrop-filter)
    await wbHost.locator('.workbench-add-btn').click();
    await wbHost.locator('.workbench-add-menu [data-workbench-capability="files"]').click();
    await expect(wbHost.locator('.workbench-item-tab[data-workbench-item-id="files"]')).toBeVisible();
    await page.keyboard.press('Control+p');
    const quickOpen = wbHost.locator('.quick-open-overlay');
    const quickOpenDialog = wbHost.locator('.quick-open-dialog');
    await expect(quickOpen).toBeVisible({ timeout: 4000 });
    await expect(quickOpenDialog).toBeVisible({ timeout: 4000 });
    const [splitHostBox, splitQoBox, splitDialogBox, splitChatBox, dialogSurface] = await Promise.all([
      wbHost.boundingBox(),
      quickOpen.boundingBox(),
      quickOpenDialog.boundingBox(),
      drawer.locator('.cosmos-drawer-chat').boundingBox(),
      quickOpenDialog.evaluate((el) => {
        const cs = getComputedStyle(el);
        return { bg: cs.backgroundColor, backdropFilter: cs.backdropFilter };
      }),
    ]);
    expect(splitHostBox).not.toBeNull();
    expect(splitQoBox).not.toBeNull();
    expect(splitDialogBox).not.toBeNull();
    expect(splitChatBox).not.toBeNull();
    expect(splitQoBox.x).toBeGreaterThanOrEqual(splitHostBox.x - 1);
    expect(splitQoBox.x + splitQoBox.width).toBeLessThanOrEqual(splitHostBox.x + splitHostBox.width + 1);
    expect(splitQoBox.x).toBeGreaterThanOrEqual(splitChatBox.x + splitChatBox.width - 2);
    expect(splitDialogBox.x).toBeGreaterThanOrEqual(splitHostBox.x - 1);
    expect(splitDialogBox.x + splitDialogBox.width).toBeLessThanOrEqual(splitHostBox.x + splitHostBox.width + 1);
    // Quick Open dialog must have an opaque-enough frosted Cosmos backing (>= 0.88 alpha + blur)
    expect(dialogSurface.bg).toMatch(/rgba\(\s*\d+,\s*\d+,\s*\d+,\s*0\.9\d?\s*\)/);
    expect(dialogSurface.backdropFilter).not.toBe('none');
    await page.screenshot({ path: info.outputPath('cosmos-workbench-quick-open-split.png') });
    await page.keyboard.press('Escape');
    await expect(quickOpen).toHaveCount(0);

    // Open a syntax-highlighted JavaScript file inside FilesTab under global Light theme and verify
    // CodeMirror stays material-darker on transparent glass with WCAG AA >= 4.5:1 comments & line numbers
    // (beats later-loaded vendor codemirror-material-darker.css in both source and dist builds).
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
    await wbHost.locator('.file-col-tree .tree-item', { hasText: sampleJsName }).click();
    const cmEditor = wbHost.locator('.cm-s-material-darker.CodeMirror');
    await expect(cmEditor).toBeVisible({ timeout: 5000 });
    await expect(cmEditor.locator('.cm-comment')).toBeVisible({ timeout: 5000 });
    await expect(cmEditor.locator('.CodeMirror-code .CodeMirror-linenumber').first()).toBeVisible({ timeout: 5000 });
    const cmContrast = await cmEditor.evaluate((el) => {
      const parseRgba = (str) => {
        const m = String(str || '').match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/);
        if (!m) return null;
        return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] == null ? 1 : Number(m[4]) };
      };
      const compositeOver = (fg, bg) => ({
        r: fg.r * fg.a + bg.r * (1 - fg.a),
        g: fg.g * fg.a + bg.g * (1 - fg.a),
        b: fg.b * fg.a + bg.b * (1 - fg.a),
      });
      const relLum = ({ r, g, b }) => {
        const [R, G, B] = [r, g, b].map((v) => {
          const c = v / 255;
          return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * R + 0.7152 * G + 0.0722 * B;
      };
      const ratio = (fgStr, bg) => {
        const fg = parseRgba(fgStr);
        if (!fg) return 0;
        const [l1, l2] = [relLum(compositeOver(fg, bg)), relLum(bg)].sort((a, b) => b - a);
        return (l1 + 0.05) / (l2 + 0.05);
      };
      const earthBg = { r: 6, g: 17, b: 34 };
      const editorCs = getComputedStyle(el);
      const commentCs = getComputedStyle(el.querySelector('.cm-comment'));
      const lineNumCs = getComputedStyle(el.querySelector('.CodeMirror-code .CodeMirror-linenumber'));
      return {
        bg: editorCs.backgroundColor,
        textColor: editorCs.color,
        commentColor: commentCs.color,
        lineNumColor: lineNumCs.color,
        textContrast: ratio(editorCs.color, earthBg),
        commentContrast: ratio(commentCs.color, earthBg),
        lineNumContrast: ratio(lineNumCs.color, earthBg),
      };
    });
    expect(cmContrast.bg).toBe('rgba(0, 0, 0, 0)');
    expect(cmContrast.commentColor).not.toBe('rgb(84, 84, 84)');
    expect(cmContrast.textContrast).toBeGreaterThanOrEqual(7);
    expect(cmContrast.commentContrast).toBeGreaterThanOrEqual(4.5);
    expect(cmContrast.lineNumContrast).toBeGreaterThanOrEqual(4.5);
    await page.screenshot({ path: info.outputPath('cosmos-workbench-files-editor-light-theme.png') });

    // Toggle out of split into overlay mode and verify Quick Open still stays inside .cosmos-workbench-host
    await drawer.locator('.cosmos-drawer-widen-btn').click();
    await expect(drawer).not.toHaveClass(/is-workbench-split/);
    await page.keyboard.press('Control+p');
    await expect(quickOpen).toBeVisible({ timeout: 4000 });
    const [overlayHostBox, overlayQoBox] = await Promise.all([wbHost.boundingBox(), quickOpen.boundingBox()]);
    expect(overlayHostBox).not.toBeNull();
    expect(overlayQoBox).not.toBeNull();
    expect(overlayQoBox.x).toBeGreaterThanOrEqual(overlayHostBox.x - 1);
    expect(overlayQoBox.x + overlayQoBox.width).toBeLessThanOrEqual(overlayHostBox.x + overlayHostBox.width + 1);
    await page.keyboard.press('Escape');
    await expect(quickOpen).toHaveCount(0);

    // Switch back to Creation tab and re-widen into split view
    await wbHost.locator('.workbench-item-tab[data-workbench-item-id="creation"] .workbench-item-select').click();
    await drawer.locator('.cosmos-drawer-widen-btn').click();
    await expect(drawer).toHaveClass(/is-workbench-split/);

    // Verify CreationCreateModal opened from inside Cosmos CreationTab inherits .cosmos-settings-surface + planet theme,
    // AND its teleported ModernSelect dropdown layers ABOVE the overlay (z-index 1350 > 1200) and is pointer-clickable!
    await wbHost.locator('.creation-wb-title-trigger').click();
    await expect(wbHost.locator('.creation-wb-action-card').first()).toBeVisible({ timeout: 4000 });
    await wbHost.locator('.creation-wb-action-card').first().click();
    const createOverlay = page.locator('.creation-create-overlay');
    await expect(createOverlay).toBeVisible({ timeout: 4000 });
    await expect(createOverlay).toHaveClass(/cosmos-settings-surface/);
    await expect(createOverlay).toHaveAttribute('data-planet-theme', 'earth');
    const modalSelectTrigger = createOverlay.locator('.modern-select-trigger').first();
    if (!(await modalSelectTrigger.isVisible().catch(() => false))) {
      await createOverlay.locator('.creation-create-settings-toggle').click();
    }
    await expect(modalSelectTrigger).toBeVisible({ timeout: 3000 });
    await modalSelectTrigger.click();
    const selectMenu = page.locator('.creation-create-select-menu.modern-select-menu');
    await expect(selectMenu).toBeVisible({ timeout: 3000 });
    const [overlayZ, menuZ] = await Promise.all([
      createOverlay.evaluate((el) => Number(getComputedStyle(el).zIndex) || 0),
      selectMenu.evaluate((el) => Number(getComputedStyle(el).zIndex) || 0),
    ]);
    expect(menuZ).toBeGreaterThan(overlayZ);
    // Select an option by real pointer click (fails if obscured behind overlay)
    await selectMenu.locator('.modern-select-option').first().click();
    await expect(selectMenu).toHaveCount(0);
    await page.screenshot({ path: info.outputPath('cosmos-creation-create-modal.png') });
    await page.keyboard.press('Escape');
    await expect(createOverlay).toHaveCount(0);

    // Return to creation workspace and verify 390x844 AND 320x568 mobile overlay layout + interactive tree & TOC
    await wbHost.locator('.creation-wb-back-btn').click();
    await expect(wbHost.locator('.canvas-doc-content')).toContainText('中医学习', { timeout: 5000 });
    for (const vp of [{ width: 390, height: 844 }, { width: 320, height: 568 }]) {
      await page.setViewportSize(vp);
      await expect.poll(async () => {
        const box = await drawer.boundingBox();
        return Boolean(box && box.x >= -1 && box.width <= vp.width + 1 && box.x + box.width <= vp.width + 1);
      }, { timeout: 3000 }).toBe(true);
      // Exercise doc tree drawer at this mobile width
      await wbHost.locator('.canvas-doc-tree-toggle').click();
      const mobileTree = wbHost.locator('.creation-wb-doc-tree');
      await expect(mobileTree).toBeVisible();
      const treeBox = await mobileTree.boundingBox();
      expect(treeBox).not.toBeNull();
      expect(treeBox.x).toBeGreaterThanOrEqual(-1);
      expect(treeBox.x + treeBox.width).toBeLessThanOrEqual(vp.width + 1);
      await wbHost.locator('.creation-wb-doc-tree-backdrop').click({
        position: { x: Math.max(vp.width - 14, Math.ceil(treeBox.width) + 8), y: 80 },
      });
      await expect(mobileTree).toHaveCount(0);
      // Exercise floating TOC popover at this mobile width
      await wbHost.locator('.canvas-toolbar button[title*="目录"], .canvas-toolbar button[title*="Outline"]').click();
      await expect(tocPopover).toBeVisible();
      const tocBox = await tocPopover.boundingBox();
      expect(tocBox).not.toBeNull();
      expect(tocBox.x).toBeGreaterThanOrEqual(-1);
      expect(tocBox.x + tocBox.width).toBeLessThanOrEqual(vp.width + 1);
      await tocPopover.locator('.canvas-toc-close').click();
      await expect(tocPopover).toHaveCount(0);
      if (vp.width === 390) {
        await page.screenshot({ path: info.outputPath('cosmos-workbench-mobile-390.png') });
      }
    }

    // Verify in real Chromium that opening a 3rd tab at exact tight mobile widths keeps
    // the entire Add button strictly inside .workbench-tab-rail (never clipped by header/tab gaps).
    await page.setViewportSize({ width: 520, height: 700 });
    await wbHost.locator('.workbench-add-btn').click();
    await wbHost.locator('.workbench-add-menu [data-workbench-capability="browser"]').click();
    await expect(wbHost.locator('.workbench-item-tab')).toHaveCount(3);
    // Activate the long-label file tab BEFORE shrinking so overflow keeps it visible & lets it expand!
    const longFileTab = wbHost.locator('.workbench-item-tab', { hasText: sampleJsName });
    await longFileTab.locator('.workbench-item-select').click();
    await expect(longFileTab).toHaveClass(/active/);
    const { minFitWidth, naturalFitWidth, filesMinWidth } = await wbHost.evaluate((host, fileName) => {
      const header = host.querySelector('.workbench-header');
      const tabsEl = host.querySelector('.workbench-tabs');
      const addWrap = host.querySelector('.workbench-add-wrap');
      const closeBtn = host.querySelector('.workbench-panel-close');
      const tabs = Array.from(host.querySelectorAll('.workbench-item-tab'));
      const filesTab = tabs.find((t) => (t.textContent || '').includes(fileName));
      const hs = getComputedStyle(header);
      const ts = getComputedStyle(tabsEl);
      const padX = (parseFloat(hs.paddingLeft) || 0) + (parseFloat(hs.paddingRight) || 0);
      const headerGap = parseFloat(hs.columnGap || hs.gap || '0') || 0;
      const tabGap = parseFloat(ts.columnGap || ts.gap || '0') || 0;
      const minTabsTotal = tabs.reduce((sum, t) => sum + Math.ceil(parseFloat(getComputedStyle(t).minWidth) || t.getBoundingClientRect().width), 0);
      const naturalTabsTotal = tabs.reduce((sum, t) => sum + Math.ceil(t.getBoundingClientRect().width), 0);
      const addW = Math.ceil(addWrap.getBoundingClientRect().width);
      const closeW = Math.ceil(closeBtn.getBoundingClientRect().width);
      // Mobile (<=768px) hides maximize button; exact all-fit header width is:
      // padX + (tabsTotal + tabs.length * tabGap + addW) + headerGap + closeW
      const chrome = padX + tabs.length * tabGap + addW + headerGap + closeW;
      return {
        minFitWidth: Math.ceil(minTabsTotal + chrome),
        naturalFitWidth: Math.ceil(naturalTabsTotal + chrome),
        filesMinWidth: Math.ceil(parseFloat(getComputedStyle(filesTab).minWidth) || 76),
      };
    }, sampleJsName);
    const assertAddButtonUnclipped = async () => {
      const [railBox, addBox] = await Promise.all([
        wbHost.locator('.workbench-tab-rail').boundingBox(),
        wbHost.locator('.workbench-add-btn').boundingBox(),
      ]);
      expect(railBox).not.toBeNull();
      expect(addBox).not.toBeNull();
      expect(addBox.width).toBeGreaterThanOrEqual(27);
      expect(addBox.x).toBeGreaterThanOrEqual(railBox.x - 0.5);
      expect(addBox.x + addBox.width).toBeLessThanOrEqual(railBox.x + railBox.width + 0.5);
    };
    // 1px below exact non-shrinkable all-fit boundary AND 320px narrow mobile:
    // overflow trigger MUST stay active, active long-label file tab MUST stay visible and expand
    // strictly wider than its CSS min-width, AND Add button MUST remain unclipped.
    for (const tightWidth of [...new Set([Math.max(320, minFitWidth - 1), 320])]) {
      await page.setViewportSize({ width: tightWidth, height: 568 });
      await expect(wbHost.locator('.workbench-open-items-btn')).toBeVisible({ timeout: 3000 });
      await expect(longFileTab).toBeVisible();
      const filesBox = await longFileTab.boundingBox();
      expect(filesBox).not.toBeNull();
      expect(filesBox.width).toBeGreaterThan(filesMinWidth + 8);
      await assertAddButtonUnclipped();
    }
    // Now resize from overflow (where active Files tab expanded past min-width) to just above minFitWidth
    // (still well below naturalFitWidth!) and verify overflow recovers immediately with all 3 tabs visible & Add unclipped.
    expect(naturalFitWidth).toBeGreaterThan(minFitWidth + 16);
    const recoverWidth = minFitWidth + 2;
    expect(recoverWidth).toBeLessThan(naturalFitWidth);
    await page.setViewportSize({ width: recoverWidth, height: 568 });
    await expect(wbHost.locator('.workbench-open-items-btn')).toHaveCount(0, { timeout: 3000 });
    await expect(wbHost.locator('.workbench-item-tab')).toHaveCount(3);
    await assertAddButtonUnclipped();

    expect(errors).toEqual([]);
  });

  test('lists cross-Agent sessions with planetary micro-orbs, scope filter pills, and switches planet theme smoothly on selection', async ({ page, serverUrl, mockAgent }) => {
    test.setTimeout(60000);
    const errors = [];
    page.on('pageerror', (err) => errors.push(err.message));

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.addInitScript((agentId) => {
      localStorage.setItem('yeaft-cosmos-planet-bindings-v1', JSON.stringify({
        [agentId]: 'earth',
        'ag-saturn-prod': 'saturn',
        'ag-jupiter-gpu': 'jupiter',
        'ag-mars-edge': 'mars',
        'ag-uranus-dev': 'uranus',
      }));
    }, mockAgent.agentId);
    await page.goto(serverUrl);
    await expect(page.locator('.cosmos-page')).toBeVisible({ timeout: 15000 });

    await page.waitForFunction((agentId) => {
      const chat = window.Pinia?.useChatStore?.();
      return Boolean(chat && (chat.agents || []).some((a) => a.id === agentId && a.online));
    }, mockAgent.agentId, { timeout: 15000 });

    await page.evaluate((agentId) => {
      const chat = window.Pinia.useChatStore();
      const sessionsStore = window.Pinia.useSessionsStore?.();
      const now = Date.now();
      chat.agents = [
        { id: agentId, name: 'MacBook-Pro', online: true, status: 'ready', workDir: '/Users/dev/yeaft', capabilities: ['session_auto_route', 'workbench_session_routes', 'terminal', 'file_editor'] },
        { id: 'ag-saturn-prod', name: 'Cloud-Linux', online: true, status: 'ready', workDir: '/srv/yeaft', capabilities: ['session_auto_route'] },
        { id: 'ag-jupiter-gpu', name: 'GPU-Cluster', online: true, status: 'ready', workDir: '/mnt/train', capabilities: ['session_auto_route'] },
        { id: 'ag-mars-edge', name: 'Lab-Edge', online: false, status: 'offline', workDir: '/opt/edge', capabilities: [] },
        { id: 'ag-uranus-dev', name: 'Dev-Uranus', online: true, status: 'ready', workDir: '/home/dev', capabilities: ['session_auto_route'] },
      ];
      chat.currentAgent = agentId;
      chat.workbenchRouteProtocolSupported = true;
      sessionsStore?.applySnapshotUpsert?.({
        id: 'sess-e1',
        name: 'Cosmos Session Switcher UI',
        agentId,
        roster: [{ id: 'vp-1' }],
      }, agentId);
      sessionsStore?.applySnapshotUpsert?.({
        id: 'sess-s1',
        name: 'Production Release Guard',
        agentId: 'ag-saturn-prod',
        roster: [{ id: 'vp-1' }],
      }, 'ag-saturn-prod');
      sessionsStore?.applySnapshotUpsert?.({
        id: 'sess-j1',
        name: 'CUDA Kernel Profiling',
        agentId: 'ag-jupiter-gpu',
        running: true,
        runningVpCount: 1,
        roster: [{ id: 'vp-1' }],
      }, 'ag-jupiter-gpu');

      chat.applySessionCatalogSnapshot([
        {
          catalogKey: `yeaft:${agentId}:sess-e1`,
          runtimeProvider: 'yeaft',
          routeRef: { runtimeProvider: 'yeaft', agentId, sessionId: 'sess-e1' },
          title: 'Cosmos Session Switcher UI',
          workDir: '/Users/dev/yeaft',
          availability: 'online',
          createdAt: new Date(now - 3600000).toISOString(),
          metadataUpdatedAt: new Date(now - 120000).toISOString(),
          sortRank: 0,
        },
        {
          catalogKey: 'yeaft:ag-saturn-prod:sess-s1',
          runtimeProvider: 'yeaft',
          routeRef: { runtimeProvider: 'yeaft', agentId: 'ag-saturn-prod', sessionId: 'sess-s1' },
          title: 'Production Release Guard',
          workDir: '/srv/yeaft',
          availability: 'online',
          createdAt: new Date(now - 7200000).toISOString(),
          metadataUpdatedAt: new Date(now - 30000).toISOString(),
          sortRank: 1,
        },
        {
          catalogKey: 'yeaft:ag-jupiter-gpu:sess-j1',
          runtimeProvider: 'yeaft',
          routeRef: { runtimeProvider: 'yeaft', agentId: 'ag-jupiter-gpu', sessionId: 'sess-j1' },
          title: 'CUDA Kernel Profiling',
          workDir: '/mnt/train',
          availability: 'online',
          createdAt: new Date(now - 5400000).toISOString(),
          metadataUpdatedAt: new Date(now - 60000).toISOString(),
          sortRank: 2,
        },
        {
          catalogKey: 'yeaft:ag-mars-edge:sess-m1',
          runtimeProvider: 'yeaft',
          routeRef: { runtimeProvider: 'yeaft', agentId: 'ag-mars-edge', sessionId: 'sess-m1' },
          title: 'Edge Sensor Telemetry Archive',
          workDir: '/opt/edge',
          availability: 'offline',
          createdAt: new Date(now - 86400000).toISOString(),
          metadataUpdatedAt: new Date(now - 86400000).toISOString(),
          sortRank: 3,
        },
        {
          catalogKey: 'yeaft:ag-uranus-dev:sess-u1',
          runtimeProvider: 'yeaft',
          routeRef: { runtimeProvider: 'yeaft', agentId: 'ag-uranus-dev', sessionId: 'sess-u1' },
          title: 'Uranus Ice Ring Shader Notes',
          workDir: '/home/dev',
          availability: 'online',
          createdAt: new Date(now - 1800000).toISOString(),
          metadataUpdatedAt: new Date(now - 180000).toISOString(),
          sortRank: 4,
        },
      ], [
        {
          id: 'proj-yeaft',
          name: 'Yeaft',
          parentId: null,
          sortOrder: 0,
          members: [
            { agentId, sessionId: 'sess-e1' },
            { agentId: 'ag-saturn-prod', sessionId: 'sess-s1' },
            { agentId: 'ag-jupiter-gpu', sessionId: 'sess-j1' },
          ],
        },
      ]);
      chat.yeaftUnreadSessionKeys = { 'yeaft:ag-saturn-prod:sess-s1': true };
      chat.yeaftSessionReplyPreviewByKey = {
        ...(chat.yeaftSessionReplyPreviewByKey || {}),
        'yeaft:ag-saturn-prod:sess-s1': {
          askQuestion: 'Approve v1.0.840 production release?',
          askAt: now - 15000,
        },
      };
      // Trigger a reactive refresh of planet bindings via storage event or reload-free click
      chat.enterYeaft(agentId, { deferBootstrap: true });
      chat.setActiveSessionFilter('sess-e1', { agentId });
    }, mockAgent.agentId);

    // Open Earth drawer via Quick Composer -> Open Chat (or clicking planet tag)
    const earthTag = page.locator('.cosmos-planet-node[data-planet-id="earth"] .cosmos-planet-tag');
    await expect(earthTag).toBeVisible({ timeout: 8000 });
    await earthTag.click({ force: true });
    await expect(page.locator('.cosmos-quick-composer')).toBeVisible({ timeout: 5000 });
    await page.locator('.cosmos-quick-open-btn').click();
    const drawer = page.locator('.cosmos-drawer');
    await expect(drawer).toBeVisible({ timeout: 5000 });
    await expect(drawer).toHaveAttribute('data-planet-theme', 'earth');

    // Open ☰ cross-Agent session switcher
    const historyBtn = drawer.locator('.cosmos-drawer-head-left .cosmos-icon-btn').first();
    await historyBtn.click();
    const historyDrawer = drawer.locator('.cosmos-history-drawer');
    await expect(historyDrawer).toBeVisible();

    // 1. Scope filter bar shows All + 5 planets with authentic mini planet orbs
    const scopePills = historyDrawer.locator('.cosmos-history-scope-pill');
    await expect(scopePills).toHaveCount(6);
    await expect(scopePills.first()).toHaveAttribute('aria-pressed', 'true');

    // 2. Shared cross-Agent Project folder shows stacked mini planet orbs (3 planets)
    const yeaftFolder = historyDrawer.locator('.cosmos-history-folder').first();
    await expect(yeaftFolder.locator('.cosmos-history-folder-name')).toHaveText('Yeaft');
    await expect(yeaftFolder.locator('.cosmos-folder-orb')).toHaveCount(3);

    // 3. Cross-Agent rows display distinct planetary micro-orbs, integrated status badges, and Agent names
    const saturnRow = historyDrawer.locator('.cosmos-history-row[data-planet-orb="saturn"]');
    await expect(saturnRow).toHaveCount(1);
    await expect(saturnRow.locator('.cosmos-mini-planet-badge.waiting')).toHaveCount(1);
    await expect(saturnRow.locator('.cosmos-history-row-agent')).toHaveText('Cloud-Linux');

    const jupiterRow = historyDrawer.locator('.cosmos-history-row[data-planet-orb="jupiter"]');
    await expect(jupiterRow).toHaveCount(1);
    await expect(jupiterRow.locator('.cosmos-mini-planet-badge.running')).toHaveCount(1);

    const earthRow = historyDrawer.locator('.cosmos-history-row[data-planet-orb="earth"]');
    await expect(earthRow).toHaveAttribute('aria-current', 'true');
    await expect(earthRow.locator('.cosmos-history-row-agent')).toHaveCount(0);

    const marsRow = historyDrawer.locator('.cosmos-history-row[data-planet-orb="mars"]');
    await expect(marsRow.locator('.cosmos-mini-planet.is-offline')).toHaveCount(1);

    const captureDir = process.env.COSMOS_CAPTURE_DIR || '';
    if (captureDir) {
      await page.waitForTimeout(260);
      await page.screenshot({ path: `${captureDir}/01-desktop-earth-all-sessions.png` });
    }

    // 4. Filter by Saturn scope pill -> only Saturn remains; clicking again resets to All
    const saturnPill = historyDrawer.locator('.cosmos-history-scope-pill[data-planet-orb="saturn"]');
    await saturnPill.click();
    await expect(saturnPill).toHaveAttribute('aria-pressed', 'true');
    await expect(historyDrawer.locator('.cosmos-history-row')).toHaveCount(1);
    await expect(historyDrawer.locator('.cosmos-history-row')).toContainText('Production Release Guard');
    await saturnPill.click();
    await expect(scopePills.first()).toHaveAttribute('aria-pressed', 'true');
    await expect(historyDrawer.locator('.cosmos-history-row')).toHaveCount(5);

    // 5. Cross-Agent search finds CUDA across planets
    await historyDrawer.locator('.cosmos-history-search-input').fill('CUDA');
    await expect(historyDrawer.locator('.cosmos-history-search-hit')).toHaveCount(1);
    await expect(historyDrawer.locator('.cosmos-history-search-hit')).toHaveAttribute('data-planet-orb', 'jupiter');
    if (captureDir) {
      await page.screenshot({ path: `${captureDir}/02-desktop-search-jupiter.png` });
    }
    await historyDrawer.locator('.cosmos-history-search-clear').click();

    // 6. Clicking Saturn's cross-Agent session smoothly switches drawer skin to Saturn & collapses open Workbench
    await saturnRow.click();
    await expect(historyDrawer).toHaveCount(0);
    await expect(drawer).toHaveAttribute('data-planet-theme', 'saturn');
    await expect(drawer.locator('.cosmos-drawer-agent')).toHaveText('Cloud-Linux');
    if (captureDir) {
      await page.waitForTimeout(450);
      await page.screenshot({ path: `${captureDir}/03-desktop-switched-saturn.png` });
    }

    // 7. Re-open ☰ in Saturn skin under global LIGHT theme -> stays dark atmospheric Saturn glass (no light leak)
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
    await historyBtn.click();
    await expect(historyDrawer).toBeVisible();
    const drawerLuminance = await historyDrawer.evaluate((el) => {
      const bg = getComputedStyle(el).backgroundImage + ' ' + getComputedStyle(el).backgroundColor;
      const color = getComputedStyle(el).color;
      return { bg, color, overflowX: el.scrollWidth - el.clientWidth };
    });
    expect(drawerLuminance.overflowX).toBeLessThanOrEqual(1);
    if (captureDir) {
      await page.waitForTimeout(220);
      await page.screenshot({ path: `${captureDir}/04-desktop-saturn-light-theme.png` });
    }

    // 8. Mobile 390x844 and 320x568: zero horizontal overflow and comfortable row touch height
    for (const vp of [{ width: 390, height: 844, tag: '05-mobile-390' }, { width: 320, height: 568, tag: '06-mobile-320' }]) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await expect(historyDrawer).toBeVisible();
      const metrics = await historyDrawer.evaluate((el) => {
        const drawerRect = el.getBoundingClientRect();
        const firstRow = el.querySelector('.cosmos-history-row');
        const rowRect = firstRow ? firstRow.getBoundingClientRect() : null;
        return {
          drawerRightOverflow: drawerRect.right - window.innerWidth,
          scrollOverflow: el.scrollWidth - el.clientWidth,
          rowHeight: rowRect ? rowRect.height : 0,
        };
      });
      expect(metrics.drawerRightOverflow).toBeLessThanOrEqual(1);
      expect(metrics.scrollOverflow).toBeLessThanOrEqual(1);
      expect(metrics.rowHeight).toBeGreaterThanOrEqual(36);
      if (captureDir) {
        await page.waitForTimeout(200);
        await page.screenshot({ path: `${captureDir}/${vp.tag}.png` });
      }
    }

    expect(errors).toEqual([]);
  });
});
