import { randomUUID } from 'node:crypto';
import { expect } from '@playwright/test';
import { test } from '../../fixtures/test-server.js';
import { createVpStatusBroker } from '../../../agent/yeaft/vp-status-broker.js';
import { OTHER_SESSION, pane, SESSION, sessionTurnsFixture } from '../../helpers/session-turns.js';

test.use({ serverEnv: { SERVE_DIST: 'true', YEAFT_LOCAL_RUN: 'true' } });
test('Latest stays outside the message action hit area with Workbench open', async ({ chatPage: page, mockAgent }) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  const wire = await sessionTurnsFixture(page, mockAgent);
  const chat = page.locator('.yeaft-page .chat-container');
  const latest = page.locator('.yeaft-page .scroll-to-latest');
  const toggle = page.locator('.yeaft-workbench-toggle');
  const fullWidth = (await chat.boundingBox()).width;
  await toggle.click();
  await expect.poll(async () => (await chat.boundingBox()).width).toBeLessThan(fullWidth - 100);
  const turn = await wire.send('Review the opening scene. '.repeat(24).trim());
  wire.delta(turn, 'Long response paragraph.\n\n'.repeat(90));
  const actions = chat.locator('.message-user-actions').last();
  await expect(actions).toBeAttached();
  await expect.poll(() => chat.evaluate(el => el.scrollHeight > el.clientHeight * 2)).toBe(true);
  for (const width of [1400, 1600, 320]) {
    if (width !== 1400) {
      if (width === 1600) await toggle.click();
      await page.setViewportSize({ width, height: 740 });
    }
    await chat.press('Home');
    await expect(latest).not.toHaveClass(/is-hidden/);
    await expect.poll(async () => {
      const box = await chat.boundingBox();
      const button = await latest.boundingBox();
      const rightGap = box.x + box.width - button.x - button.width;
      const below = button.y >= box.y + box.height - 0.5;
      return rightGap >= 0 && rightGap <= 32 && below === (width !== 1600);
    }).toBe(true);
    await actions.locator('button').first().click({ trial: true });
    const height = await chat.evaluate(el => el.clientHeight);
    await latest.click();
    await expect(latest).toHaveClass(/is-hidden/);
    expect(await chat.evaluate(el => el.clientHeight)).toBe(height);
  }
});

test('response status follows the latest message and stays with its own turn when lanes split', async ({ chatPage: page, mockAgent }, info) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  const wire = await sessionTurnsFixture(page, mockAgent);
  const messages = page.locator('.yeaft-page .messages');
  const footer = messages.locator(':scope > .session-response-status');
  const note = turn => pane(page, turn).locator('.concurrent-turn-body > .session-response-status');
  const sendWait = (turn, waitingStage, revision) => wire.event({
    type: 'query_progress', sessionId: SESSION, ...turn.executions[0], waitingStage, revision,
  });
  const expectBelow = async (status, message) => {
    await expect(status).toBeVisible();
    await expect(message).toBeVisible();
    await expect.poll(async () => {
      const [noteBox, messageBox] = await Promise.all([status.boundingBox(), message.boundingBox()]);
      return noteBox && messageBox && noteBox.y >= messageBox.y + messageBox.height - 1;
    }).toBe(true);
  };

  const storedWait = (turnId) => page.evaluate((id) => {
    const entry = Object.values(window.Pinia.useChatStore().yeaftQueryProgressByTurn || {})
      .find(row => row?.progress?.turnId === id);
    if (!entry) return null;
    return {
      hasWaitingStage: Object.hasOwn(entry.progress, 'waitingStage'),
      waitingStage: entry.progress.waitingStage === undefined ? 'MISSING' : entry.progress.waitingStage,
      revision: entry.progress.revision,
    };
  }, turnId);

  const waitingSr = messages.locator('.session-waiting-stage-status');
  const compactWait = messages.locator('.session-compact-waiting-phase');
  const statusToggle = page.locator('.yeaft-session-status-toggle');
  const activityRowFor = (label) => page.locator('.yeaft-session-status-pane .yeaft-vp-timeline-row', { hasText: label });

  const a = await wire.send('Earlier request');
  sendWait(a, 'provider', 1);
  await expect.poll(() => storedWait(a.executions[0].turnId)).toEqual({ hasWaitingStage: true, waitingStage: 'provider', revision: 1 });
  await expect(footer).toBeEmpty();
  await expect(footer).toHaveCSS('position', 'absolute');
  await expect(compactWait).toHaveCount(0); // Session Status pane is open on desktop
  await expect(waitingSr).toHaveRole('status');
  await expect(waitingSr).toHaveCSS('position', 'absolute');
  await expect(waitingSr).toContainText('waiting for model…');
  await expect(activityRowFor('Earlier request').locator('.yeaft-vp-timeline-row-status')).toHaveText('waiting for model…');
  // Collapsing the Session Status pane reveals a compact single-line phase label without verbose prose
  await statusToggle.click();
  await expect(page.locator('.yeaft-session-status-pane')).toBeHidden();
  await expect(compactWait).toBeVisible();
  await expect(compactWait).toHaveText('waiting for model…');
  await statusToggle.click();
  await expect(page.locator('.yeaft-session-status-pane')).toBeVisible();
  await expect(compactWait).toHaveCount(0);
  wire.delta(a, 'First response update');
  sendWait(a, null, 2);
  await expect.poll(() => storedWait(a.executions[0].turnId)).toEqual({ hasWaitingStage: true, waitingStage: null, revision: 2 });
  await expect(footer).toBeEmpty();
  await expect(footer).toHaveCSS('position', 'absolute');
  await expect(waitingSr).toHaveText('');
  await expect(activityRowFor('Earlier request').locator('.yeaft-vp-timeline-row-status')).not.toHaveText('waiting for model…');
  sendWait(a, 'provider', 3);
  await expect.poll(() => storedWait(a.executions[0].turnId)).toEqual({ hasWaitingStage: true, waitingStage: 'provider', revision: 3 });
  await expect(footer).toBeEmpty();
  await expect(messages.locator('.session-response-status-line')).toHaveCount(0);

  const b = await wire.send('Later request');
  wire.delta(b, 'Second response update');
  sendWait(b, 'retrying', 1);
  await expect.poll(() => storedWait(b.executions[0].turnId)).toEqual({ hasWaitingStage: true, waitingStage: 'retrying', revision: 1 });
  await expect(footer).toBeEmpty();
  await expect(note(a)).toBeEmpty();
  await expect(note(b)).toBeEmpty();
  await expect(messages.locator('.session-response-status-line')).toHaveCount(0);
  await expect(activityRowFor('Earlier request').locator('.yeaft-vp-timeline-row-status')).toHaveText('waiting for model…');
  await expect(activityRowFor('Later request').locator('.yeaft-vp-timeline-row-status')).toHaveText('retrying request…');
  // Even with Session Status collapsed, parallel lane headers expose live per-turn waiting phases
  await statusToggle.click();
  await expect(page.locator('.yeaft-session-status-pane')).toBeHidden();
  await expect(pane(page, a).locator('.concurrent-turn-state')).toHaveRole('status');
  await expect(pane(page, a).locator('.concurrent-turn-state')).toHaveText('waiting for model…');
  await expect(pane(page, b).locator('.concurrent-turn-state')).toHaveRole('status');
  await expect(pane(page, b).locator('.concurrent-turn-state')).toHaveText('retrying request…');
  await expect(compactWait).toHaveCount(0);
  // Lane-announced phases are not duplicated in the transcript live region, while a standalone
  // live execution with no matching lane IS still announced via .session-waiting-stage-status.
  await expect(waitingSr).toHaveText('');
  wire.event({
    type: 'vp_status_snapshot',
    sessionId: SESSION,
    statuses: [
      {
        sessionId: SESSION, vpId: a.executions[0].vpId, state: 'streaming', since: a.startedAt,
        turnId: b.executions[0].turnId, runningThreadCount: 2,
        threads: [
          { ...a.executions[0], since: a.startedAt, updatedAt: a.startedAt },
          { ...b.executions[0], since: b.startedAt, updatedAt: b.startedAt },
        ],
      },
      {
        sessionId: SESSION, vpId: 'standalone-vp', state: 'tool', since: Date.now(),
        turnId: 'standalone-turn', runningThreadCount: 1,
        threads: [{ turnId: 'standalone-turn', threadId: 'bg', state: 'tool', since: Date.now(), updatedAt: Date.now() }],
      },
    ],
  });
  wire.event({
    type: 'query_progress', sessionId: SESSION, vpId: 'standalone-vp', turnId: 'standalone-turn',
    threadId: 'bg', waitingStage: 'background_task', revision: 1,
  });
  await expect.poll(() => storedWait('standalone-turn')).toEqual({ hasWaitingStage: true, waitingStage: 'background_task', revision: 1 });
  await expect(waitingSr).toHaveText('waiting for background task…');
  await statusToggle.click();
  await expect(page.locator('.yeaft-session-status-pane')).toBeVisible();

  // While parallel lanes a and b stay open, a timed-out sibling execution on lane b renders its
  // failure notice inside lane b without leaking to lane a or the transcript footer.
  const bSiblingExec = {
    vpId: 'sibling-vp', threadId: 'thread-b-sibling', turnId: 'engine-b-sibling', state: 'error',
    since: Date.now(), settledTurnId: 'engine-b-sibling',
    errorDetail: { code: 'provider_watchdog_timeout', retryAttempts: 0 },
  };
  b.executions.push({ vpId: bSiblingExec.vpId, threadId: bSiblingExec.threadId, turnId: bSiblingExec.turnId, state: 'errored' });
  wire.event({ type: 'session_turns', sessionId: SESSION, turns: wire.turns });
  wire.event({
    type: 'vp_status_snapshot',
    sessionId: SESSION,
    statuses: [
      {
        sessionId: SESSION, vpId: a.executions[0].vpId, state: 'streaming', since: a.startedAt,
        turnId: b.executions[0].turnId, runningThreadCount: 2,
        threads: [
          { ...a.executions[0], since: a.startedAt, updatedAt: a.startedAt },
          { ...b.executions[0], since: b.startedAt, updatedAt: b.startedAt },
        ],
      },
      {
        sessionId: SESSION, vpId: bSiblingExec.vpId, state: 'error', since: bSiblingExec.since,
        threads: [bSiblingExec],
      },
    ],
  });
  await expect(note(b).locator('.is-failure')).toContainText('The provider response timed out');
  await expectBelow(note(b), pane(page, b).locator('.assistant-turn'));
  await expect(note(a)).toBeEmpty();
  await expect(footer).toBeEmpty();
  b.executions.pop();

  wire.finish(a);
  await expect(messages.locator('.parallel-turn-region')).toHaveCount(0);
  await expect(footer).toBeEmpty();
  await expect(messages.locator('.session-response-status-line')).toHaveCount(0);

  // A timeout still surfaces a failure notice below the latest message, without moving it to a banner.
  const failure = { ...b.executions[0], state: 'error', since: Date.now(), settledTurnId: b.executions[0].turnId,
    errorDetail: { code: 'provider_watchdog_timeout', retryAttempts: 1 } };
  wire.finish(b, 'errored', { deferSnapshot: true });
  wire.event({ type: 'vp_status_snapshot', sessionId: SESSION, statuses: [{
    sessionId: SESSION, vpId: failure.vpId, state: 'error', since: failure.since, threads: [failure],
  }] });
  const errorNote = footer.locator('.is-failure');
  await expect(errorNote).toContainText('timed out after retrying');
  await expectBelow(footer, messages.locator('.assistant-turn').filter({ hasText: 'Second response update' }));
  await expect(footer).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(footer).toHaveCSS('position', 'static');
  await expect(messages.locator('.session-response-status-line')).toHaveCount(1);
  await page.setViewportSize({ width: 320, height: 800 });
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'dark';
    window.Pinia.useChatStore().changeLocale('zh-CN');
  });
  await expect(errorNote).toContainText('重试后模型服务响应仍然超时');
  expect(await errorNote.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath('session-inline-timeout-dark-320.png'), animations: 'disabled' });

  await wire.open(OTHER_SESSION);
  await expect(messages.locator('.session-response-status-line')).toHaveCount(0);
});

test('a timed-out parallel turn keeps a named status at the conversation tail after its lane closes', async ({ chatPage: page, mockAgent }) => {
  const wire = await sessionTurnsFixture(page, mockAgent);
  const a = await wire.send('First running request');
  const b = await wire.send('Second running request');
  const c = await wire.send('Request that timed out');
  wire.delta(c, Array.from({ length: 60 }, (_, i) => `Progress update ${i + 1} before timeout.`).join('\n\n'));
  await expect(pane(page, c)).toBeAttached();
  wire.finish(c, 'errored', { deferSnapshot: true });
  const error = { ...c.executions[0], state: 'error', since: Date.now(), settledTurnId: c.executions[0].turnId,
    errorDetail: { code: 'provider_watchdog_timeout' } };
  const retryableTurns = Array.from({ length: 14 }, (_, i) => ({
    turnId: `older-timeout-${i}`, retryToken: `token-${i}`, vpId: error.vpId,
    message: `Earlier request ${i + 1} also timed out and can be retried.`,
  }));
  wire.event({ type: 'session_turns', sessionId: SESSION, turns: wire.turns, retryableTurns });
  wire.event({ type: 'vp_status_snapshot', sessionId: SESSION, statuses: [{
    sessionId: SESSION, vpId: error.vpId, state: 'streaming', runningThreadCount: 2,
    threads: [a.executions[0], b.executions[0], error],
  }] });
  await expect(pane(page, c)).toHaveCount(0);
  await expect(pane(page, a)).toBeVisible();
  await expect(pane(page, b)).toBeAttached();
  const messages = page.locator('.yeaft-page .messages');
  const failure = messages.locator(':scope > .session-response-status .is-failure');
  await expect(failure).toContainText('The provider response timed out');
  await expect(failure.locator('q')).toHaveText('Request that timed out');
  await expect(messages.locator('.session-response-status-line.is-failure')).toHaveCount(1);

  const scroller = page.locator('.yeaft-page .virtual-transcript-scroller');
  const retryBar = messages.locator('.yeaft-failed-turn-status-bar');
  await expect(retryBar.locator('.yeaft-failed-turn-banner')).toHaveCount(retryableTurns.length);
  expect((await retryBar.boundingBox()).height).toBeGreaterThan(await scroller.evaluate(el => el.clientHeight));
  await scroller.press('Home');
  await expect(failure).not.toBeInViewport();
  await page.locator('.yeaft-page .scroll-to-latest').click();
  await expect(failure).toBeInViewport({ ratio: 0.99 });
});

test('native Session progress is ephemeral, scoped and readable in light/dark at 320px', async ({ chatPage: page, mockAgent }, info) => {
  test.setTimeout(60_000); // Includes three viewport/theme captures and two reconnects.
  await page.setViewportSize({ width: 1400, height: 900 });
  const session = { id: 'progress-session', name: 'Query progress', roster: ['progress-vp'], defaultVpId: 'progress-vp' };
  mockAgent.send({ type: 'yeaft_output', event: { type: 'session_list_updated', sessions: [session] } });
  await expect.poll(() => page.evaluate(id => window.Pinia.useChatStore().sessionCatalog.some(row => row.routeRef.sessionId === id), session.id)).toBe(true);
  await page.evaluate(({ agentId, sessionId }) => {
    const chat = window.Pinia.useChatStore();
    chat.openCatalogSession(chat.sessionCatalog.find(row => row.routeRef.agentId === agentId && row.routeRef.sessionId === sessionId));
    chat.closeSessionSidebar();
  }, { agentId: mockAgent.agentId, sessionId: session.id });
  // Real bridge identity, not the UI's cold-start yeaft-local placeholder.
  const conversationId = `yeaft-${randomUUID()}`;
  mockAgent.send({ type: 'yeaft_output', conversationId, sessionId: session.id,
    event: { type: 'session_ready', conversationId, sessionId: session.id, model: 'test-model' } });
  await expect.poll(() => page.evaluate(agentId => window.Pinia.useChatStore().yeaftConversationIdsByAgent[agentId], mockAgent.agentId)).toBe(conversationId);
  const event = { type: 'query_progress', sessionId: session.id, vpId: 'progress-vp', turnId: 'progress-turn', threadId: 'main',
    revision: 1, modelRequests: 2, toolExecutions: 3, reusedCalls: 1, repeatedCalls: 2, failedCalls: 2,
    inputTokens: 1234567, outputTokens: 98765,
    toolStats: [{ name: 'Bash', executions: 2, failedCalls: 2, blockedCalls: 1 }, { name: 'FileRead', executions: 1, failedCalls: 0, blockedCalls: 0 }], toolStatsTruncated: false,
    stage: 'warning', reason: 'repeated_results', lastEvidenceAt: Date.now(), stagnantBatches: 2 };
  const send = e => mockAgent.send({ type: 'yeaft_output', conversationId, sessionId: e.sessionId, event: e });
  let now = Date.now();
  let lastSnapshot;
  const broker = createVpStatusBroker({ now: () => ++now, send: frame => {
    if (frame.type === 'vp_status_snapshot') lastSnapshot = frame;
    send(frame);
  } });
  // Open the Session in the middle of its turn: the tab never saw vp_turn_start.
  broker.transition({ sessionId: session.id, vpId: event.vpId, turnId: event.turnId, threadId: event.threadId, state: 'tool' });
  broker.broadcastSnapshot({ sessionId: session.id });
  // Transient waitingStage progress updates stay in the store for signal/phase projections
  // without rendering redundant inline waiting lines inside the conversation transcript.
  const storedStage = () => page.evaluate((turnId) => {
    const entry = Object.values(window.Pinia.useChatStore().yeaftQueryProgressByTurn || {})
      .find(row => row?.progress?.turnId === turnId);
    if (!entry) return null;
    return {
      hasWaitingStage: Object.hasOwn(entry.progress, 'waitingStage'),
      waitingStage: entry.progress.waitingStage === undefined ? 'MISSING' : entry.progress.waitingStage,
      revision: entry.progress.revision,
    };
  }, event.turnId);
  const wait = { type: event.type, sessionId: event.sessionId, vpId: event.vpId, threadId: event.threadId,
    turnId: event.turnId, revision: event.revision++, waitingStage: 'provider' };
  broker.recordQueryProgress(wait);
  send(wait);
  await expect.poll(storedStage).toEqual({ hasWaitingStage: true, waitingStage: 'provider', revision: wait.revision });
  const waitStatus = page.locator('.messages > .session-response-status');
  const waitSr = page.locator('.messages .session-waiting-stage-status');
  const compactPhase = page.locator('.messages .session-compact-waiting-phase');
  const rowStatus = page.locator('.yeaft-session-status-pane .yeaft-vp-timeline-row-status').first();
  await expect(waitStatus).toHaveRole('status');
  await expect(waitStatus).toBeEmpty();
  await expect(waitStatus).toHaveCSS('position', 'absolute');
  await expect(waitSr).toHaveRole('status');
  await expect(waitSr).toHaveCSS('position', 'absolute');
  await expect(waitSr).toHaveText('waiting for model…');
  await expect(rowStatus).toHaveText('waiting for model…');
  await expect(compactPhase).toHaveCount(0);
  // With Session Status collapsed, Classic users can still distinguish waiting phases cleanly
  await page.locator('.yeaft-session-status-toggle').click();
  await expect(page.locator('.yeaft-session-status-pane')).toBeHidden();
  await expect(compactPhase).toBeVisible();
  await expect(compactPhase).toHaveText('waiting for model…');
  const retryingWait = { ...wait, revision: event.revision++, waitingStage: 'retrying' };
  send(retryingWait);
  await expect.poll(storedStage).toEqual({ hasWaitingStage: true, waitingStage: 'retrying', revision: retryingWait.revision });
  await expect(compactPhase).toHaveText('retrying request…');
  await page.locator('.yeaft-session-status-toggle').click();
  await expect(page.locator('.yeaft-session-status-pane')).toBeVisible();
  await expect(compactPhase).toHaveCount(0);
  await expect(rowStatus).toHaveText('retrying request…');
  await expect(page.locator('.messages .typing-status-banner').filter({ hasText: 'still waiting for the model provider' })).toHaveCount(0);
  const toolWait = { ...wait, revision: event.revision++, waitingStage: 'tool' };
  send(toolWait);
  await expect.poll(storedStage).toEqual({ hasWaitingStage: true, waitingStage: 'tool', revision: toolWait.revision });
  await expect(waitStatus).toBeEmpty();
  await expect(waitSr).toHaveText('using tool…');
  await expect(rowStatus).toHaveText('using tool…');
  const clearedWait = { ...wait, revision: event.revision++, waitingStage: null };
  send(clearedWait);
  await expect.poll(storedStage).toEqual({ hasWaitingStage: true, waitingStage: null, revision: clearedWait.revision });
  await expect(waitStatus).toBeEmpty();
  await expect(waitSr).toHaveText('');
  await expect(rowStatus).toHaveText('using tool…');
  send(wait); // An out-of-order stage cannot resurrect a cleared waitingStage.
  // Flush with an observable store update on the same wire before asserting the stale wait was ignored.
  send({ type: 'vp_status_changed', sessionId: session.id, vpId: 'stale-wait-fence', state: 'idle' });
  await expect.poll(() => page.evaluate(() => Object.values(window.Pinia.useChatStore().vpStatuses)
    .some(status => status.vpId === 'stale-wait-fence'))).toBe(true);
  await expect.poll(storedStage).toEqual({ hasWaitingStage: true, waitingStage: null, revision: clearedWait.revision });
  await expect(waitSr).toHaveText('');
  await expect(rowStatus).toHaveText('using tool…');
  const toolFrame = data => mockAgent.send({ type: 'yeaft_output', conversationId, sessionId: session.id,
    vpId: event.vpId, turnId: event.turnId, threadId: event.threadId, data });
  const startCall = (id, name, ts) => toolFrame({ type: 'assistant', ts,
    message: { content: [{ type: 'tool_use', id, name, input: { displayResource: id } }] } });
  const result = (id, is_error) => toolFrame({ type: 'user',
    tool_use_result: [{ type: 'tool_result', tool_use_id: id, content: 'example result', is_error }] });
  const call = (id, name) => { startCall(id, name); result(id, false); };
  call('first-call.txt', 'FileRead');
  const detailToggle = page.getByRole('button', { name: 'Tool call details', exact: true });
  const details = page.getByRole('list', { name: 'Tool call details', exact: true });
  await expect(page.locator('.messages .tool-line')).toHaveCount(0);
  await expect(detailToggle).toHaveAttribute('aria-expanded', 'false');
  await detailToggle.press('Space');
  await expect(details.locator('.tool-line.completed')).toContainText('first-call.txt');
  const statusToggle = page.locator('.yeaft-session-status-toggle');
  const toolOnlyStatus = page.locator('.messages .session-tool-only-status');
  await expect(page.locator('.messages .assistant-turn')).toHaveCount(0);
  await statusToggle.click();
  await expect(page.locator('.yeaft-session-status-pane')).toBeHidden();
  await expect(toolOnlyStatus).toHaveRole('status');
  await expect(toolOnlyStatus).toHaveText('Running');
  await expect(toolOnlyStatus).toHaveCSS('position', 'absolute');
  await statusToggle.click();
  await detailToggle.press('Space');
  const initialProgress = { ...event, stage: 'running', reason: null, failedCalls: 0, toolStats: [] };
  // The new tab needs no new progress event, even during a long tool call.
  broker.recordQueryProgress(initialProgress);
  broker.broadcastSnapshot({ sessionId: session.id });
  const progresses = page.locator('.yeaft-query-progress:not(.is-tools-only)');
  const progress = progresses.first();
  await expect(progress).toBeVisible();
  await expect(progress).toContainText('Tools 3');
  // Counts may arrive after calls. Adding metrics must not recreate or close
  // this turn's open disclosure, and new calls insert above existing rows.
  await expect(progress.locator('.yeaft-query-progress-counts')).toHaveText(/Requests 2\s*Tools 3\s*Details/);
  await expect(detailToggle).toHaveAttribute('aria-expanded', 'true');
  await expect(detailToggle.locator('.yeaft-model-chevron.open')).toHaveCount(1);
  for (let i = 0; i < 8; i++) call(`newer-${i}.log`, 'FileGrep');
  startCall('still-pending.log', 'FileGrep');
  result('newer-9.log', true); // Reconnect may deliver the result before its call.
  await expect(details.locator('.tool-line')).toHaveCount(10);
  const pending = details.locator('.tool-line').filter({ hasText: 'still-pending.log' });
  await expect(pending).toHaveClass(/running/);
  startCall('newer-9.log', 'FileGrep');
  await expect(details.locator('.tool-line')).toHaveCount(11);
  const latest = details.locator('.tool-line').first();
  await expect(latest).toContainText('newer-9.log');
  await expect(latest).toHaveClass(/error/);
  await expect(pending).toHaveClass(/running/);
  // Complete the sibling without affecting the first call's error status.
  result('still-pending.log', false);
  await expect(pending).toHaveClass(/completed/);
  await expect(details.locator('.tool-line').last()).toContainText('first-call.txt');
  await expect(details.getByRole('combobox')).toHaveCount(0);
  expect(await details.evaluate(el => el.scrollHeight > el.clientHeight && el.scrollWidth <= el.clientWidth)).toBe(true);
  expect(await page.evaluate(() => Object.keys(window.Pinia.useChatStore().activeVpTurns))).toHaveLength(0);
  // A delayed start should supply the timer without replacing the recovered metrics.
  send({ ...event, type: 'vp_turn_start' });
  await expect(page.locator('.yeaft-session-activity-elapsed')).toBeVisible();
  await expect(progress).toBeVisible();
  await expect(progress.locator('.yeaft-query-progress-failures-toggle')).toHaveCount(0);
  const liveStatus = progress.getByRole('status');
  await expect(liveStatus).toBeEmpty();
  await expect(liveStatus).toHaveCSS('position', 'absolute');
  event.revision++;
  send({ ...event, text: 'PRIVATE_PROGRESS_TEXT', input: { secret: 'PRIVATE_PROGRESS_TEXT' } });
  await page.evaluate(agentId => window.Pinia.useVpStore().applySnapshot({ vps: [{
    vpId: 'progress-vp', displayName: 'Software assistant', displayNameZh: '软件全能助手',
    description: 'End-to-end software product, engineering, quality, release and operations',
    descriptionZh: '端到端的软件产品、工程、质量、发布与运行能力',
  }] }, agentId), mockAgent.agentId);
  await expect(progress).toContainText('Requests 2');
  await expect(progress).toContainText('1,234,567');
  await expect(progress).toContainText('98,765');
  await expect(page.locator('.yeaft-session-status-pane')).not.toContainText('Software assistant');
  await expect(page.locator('.yeaft-session-activity-elapsed')).toContainText(/Elapsed .+s/);
  await expect(progress.getByRole('button', { name: 'Tool call details', exact: true })).toBeVisible();
  await expect(liveStatus).toHaveText('Progress warning · Repeated tool results');
  await expect(liveStatus).toBeVisible();
  const usage = progress.getByRole('group', { name: 'This turn · current thread' });
  await expect(usage).toHaveAccessibleDescription(/not context size/);
  await expect(usage.getByText('1,234,567', { exact: true })).toHaveCSS('font-size', '12px');
  await progress.getByRole('button', { name: 'Failed 2, show tool breakdown' }).focus();
  await page.keyboard.press('Enter');
  await expect(progress.locator('.yeaft-query-progress-failures')).toContainText('Bash');
  await expect(progress.locator('.yeaft-query-progress-failures')).not.toContainText('FileRead');
  await expect(progress.locator('.yeaft-query-progress-tool-row').last()).toHaveAccessibleName('Bash: 2 runs, 2 failed calls, 1 blocked calls');
  await expect(progress.getByRole('button', { name: 'Failed 2, show tool breakdown' })).toHaveAttribute('aria-expanded', 'true');
  Object.assign(event, { revision: event.revision + 1, subAgentInputTokens: 4000, subAgentOutputTokens: 15 });
  broker.recordQueryProgress(event);
  broker.broadcastSnapshot({ sessionId: session.id });
  await expect(usage).toContainText('1,238,567');
  await expect(usage).toContainText('98,780');
  await expect(usage).toHaveAccessibleDescription(/From sub-agents: 4,000 input, 15 output/);
  const assertHeader = async () => {
    const bounds = await page.locator('.yeaft-vp-timeline-row-header').first().evaluate(el => {
      const header = el.getBoundingClientRect();
      const abort = el.querySelector('.yeaft-vp-timeline-abort').getBoundingClientRect();
      return { headerTop: header.top, headerBottom: header.bottom, abortTop: abort.top, abortBottom: abort.bottom };
    });
    expect(bounds.abortTop).toBe(bounds.headerTop);
    expect(bounds.abortBottom).toBeLessThanOrEqual(bounds.headerBottom);
  };
  await assertHeader();
  await expect(page.locator('body')).not.toContainText('PRIVATE_PROGRESS_TEXT');
  // An older snapshot or a delivery with conflicting Session ownership cannot overwrite the live metrics.
  mockAgent.send({ type: 'yeaft_output', conversationId, sessionId: 'another-session', event: { ...event, revision: 3, modelRequests: 999 } });
  send({ ...event, revision: 3, sessionId: 'another-session', modelRequests: 999 });
  send({ ...event, revision: 0, modelRequests: 999 });
  broker.broadcastSnapshot({ sessionId: session.id });
  broker.broadcastSnapshot();
  await expect(progress).toContainText('Requests 2');
  await progress.getByRole('button', { name: 'Failed 2, show tool breakdown' }).click();
  await page.screenshot({ path: info.outputPath('query-progress-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 320, height: 800 });
  await page.getByRole('button', { name: 'Show Session status', exact: true }).click();
  // Mobile mounts its own pane, so disclosure starts closed rather than
  // inheriting ephemeral desktop component state.
  await progress.getByRole('button', { name: 'Failed 2, show tool breakdown' }).click();
  await detailToggle.click();
  for (const theme of ['light', 'dark']) {
    await page.evaluate(theme => document.documentElement.dataset.theme = theme, theme);
    await expect(progress).toBeVisible();
    await expect(progress).toContainText('Requests 2');
    await assertHeader();
    expect(await progress.locator('.yeaft-query-progress-failures').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect(await progress.evaluate(el => { const r = el.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth; })).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(await details.evaluate(el => el.scrollHeight > el.clientHeight && el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath(`query-progress-${theme}-320.png`), fullPage: true });
  }
  await page.evaluate(() => window.Pinia.useChatStore().changeLocale('zh-CN'));
  await expect(progress.getByRole('group', { name: '当前线程 · 本轮累计' })).toContainText('输入 token');
  await expect(progress.getByRole('status')).toHaveText('进度警告 · 工具结果重复');
  await expect(progress.getByRole('button', { name: '工具调用详情', exact: true })).toHaveText('详情');
  await expect(progress).toContainText('执行');
  await assertHeader();
  expect(await progress.locator('.yeaft-query-progress-failures').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath('query-progress-zh-dark-320.png'), fullPage: true });
  await page.evaluate(() => window.Pinia.useChatStore().changeLocale('en'));
  // Two live threads, followed by a completed latest thread: the aggregate
  // turnId is null, so recovery must consult the broker's threads[] owners.
  const parallel = { ...event, revision: 1, turnId: 'parallel-turn', threadId: 'parallel', modelRequests: 7 };
  send({ ...parallel, type: 'vp_turn_start' });
  send(parallel);
  broker.transition({ ...parallel, state: 'tool' });
  await expect(progresses.filter({ hasText: 'Requests 7' })).toBeVisible();
  await expect(progress).toBeVisible();
  broker.transition({ sessionId: session.id, vpId: event.vpId, threadId: 'finished', turnId: 'finished-turn', state: 'tool' });
  broker.settleIdle({ sessionId: session.id, vpId: event.vpId, threadId: 'finished' });
  broker.broadcastSnapshot();
  await expect(progress).toBeVisible();
  await expect(progresses.filter({ hasText: 'Requests 7' })).toBeVisible();
  await expect(progress).toBeVisible();
  const liveOwners = () => page.evaluate(agentId => {
    const chat = window.Pinia.useChatStore();
    return Object.values(chat.activeVpTurns).filter(row => row.agentId === agentId).map(row => ({
      turnId: row.turnId, authorized: row.connectionGeneration === chat.chatHistoryConnectionGeneration,
      revision: Object.values(chat.yeaftQueryProgressByTurn).find(entry => entry.agentId === agentId
        && entry.progress.turnId === row.turnId && entry.connectionGeneration === chat.chatHistoryConnectionGeneration)?.progress.revision ?? null,
    })).sort((a, b) => a.turnId.localeCompare(b.turnId));
  }, mockAgent.agentId);
  await expect.poll(liveOwners).toEqual([
    { turnId: parallel.turnId, authorized: true, revision: 1 },
    { turnId: event.turnId, authorized: true, revision: event.revision },
  ]);
  const generation = await page.evaluate(() => window.Pinia.useChatStore().chatHistoryConnectionGeneration);
  const agentId = mockAgent.agentId;
  await mockAgent.disconnect();
  await expect.poll(() => page.evaluate(id => window.Pinia.useChatStore().agents.some(a => a.id === id && a.online), agentId)).toBe(false);
  await expect(progresses).toHaveCount(0);
  expect(await page.evaluate(() => window.Pinia.useChatStore().connectionState)).toBe('connected');
  expect(await page.evaluate(() => window.Pinia.useChatStore().chatHistoryConnectionGeneration)).toBe(generation);
  await mockAgent.connect();
  expect(mockAgent.agentId).toBe(agentId);
  await expect.poll(() => page.evaluate(id => window.Pinia.useChatStore().agents.some(a => a.id === id && a.online), agentId)).toBe(true);
  send({ ...event, revision: event.revision + 1 });
  send({ ...parallel, revision: 2 });
  broker.transition({ ...event, state: 'streaming' });
  await expect(progresses).toHaveCount(0);
  await expect.poll(liveOwners).toEqual([
    { turnId: parallel.turnId, authorized: false, revision: null },
    { turnId: event.turnId, authorized: false, revision: null },
  ]);
  // Replace the transcript projection under a still-live turn. The incoming
  // window omits the already observed calls; it must not replace the live list.
  const reload = await page.evaluate(({ agentId, sessionId }) => window.Pinia.useChatStore().beginYeaftHistoryLoad({ agentId, sessionId, mode: 'recent' }),
    { agentId, sessionId: session.id });
  mockAgent.send({ type: 'yeaft_history_chunk', conversationId, sessionId: session.id,
    requestId: reload.requestId, mode: 'recent', oldestSeq: 9000, latestSeq: 9000, hasMore: false,
    messages: [{ id: 'm009000', seq: 9000, role: 'assistant', content: 'Transcript refreshed', ts: Date.now() + 1000,
      sessionId: session.id, vpId: event.vpId, turnId: event.turnId, threadId: event.threadId,
      toolCalls: [{ id: 'from-replay', name: 'FileRead', input: { displayResource: 'replay-only.txt' } }] }] });
  await expect.poll(() => page.evaluate(conversationId => (window.Pinia.useChatStore().messagesMap[conversationId] || [])
    .filter(row => row.type === 'tool-use').map(row => row.toolId), conversationId)).toEqual(['from-replay']);
  broker.recordQueryProgress({ ...parallel, revision: 1 });
  broker.recordQueryProgress(event);
  broker.broadcastSnapshot();
  await expect.poll(liveOwners).toEqual([
    { turnId: parallel.turnId, authorized: true, revision: 1 },
    { turnId: event.turnId, authorized: true, revision: event.revision },
  ]);
  await expect(progresses).toHaveCount(2);
  await detailToggle.click();
  await expect(details.locator('.tool-line')).toHaveCount(11);
  await expect(details.locator('.tool-line.error')).toContainText('newer-9.log');
  await expect(details).not.toContainText('replay-only.txt');
  send({ ...parallel, revision: 2 });
  send({ ...event, revision: event.revision + 1, stage: 'recovering', reason: 'repeated_failure' });
  await expect(progress.getByRole('status')).toHaveText('Recovering · Repeated tool failures');
  await expect(progresses).toHaveCount(2);
  await expect.poll(liveOwners).toEqual([
    { turnId: parallel.turnId, authorized: true, revision: 2 },
    { turnId: event.turnId, authorized: true, revision: event.revision + 1 },
  ]);
  // Browser reconnect likewise needs a fresh snapshot, not old observations.
  await page.evaluate(() => { const chat = window.Pinia.useChatStore(); chat.connectionState = 'reconnecting'; chat.chatHistoryConnectionGeneration++; });
  await expect(progresses).toHaveCount(0);
  await page.evaluate(() => { window.Pinia.useChatStore().connectionState = 'connected'; });
  const recovered = { ...event, revision: event.revision + 1, stage: 'recovering', reason: 'repeated_failure', toolExecutions: 8 };
  broker.recordQueryProgress(recovered);
  broker.broadcastSnapshot({ sessionId: session.id });
  await expect(progress).toContainText('Tools 8');
  const staleRunningSnapshot = lastSnapshot;
  send({ ...parallel, type: 'yeaft_turn_aborted', success: true });
  send({ ...event, type: 'vp_turn_end', reason: 'errored' });
  send(staleRunningSnapshot);
  send({ ...event, revision: 4 });
  const afterReplay = async vpId => {
    // Observe the state after the replay has arrived, not during the gap before it.
    send({ type: 'vp_status_changed', sessionId: session.id, vpId, state: 'idle' });
    await expect.poll(() => page.evaluate(id => Object.values(window.Pinia.useChatStore().vpStatuses)
      .some(status => status.vpId === id), vpId)).toBe(true);
    await expect(progresses).toHaveCount(0);
  };
  await afterReplay('terminal-replay-marker');
  await expect(detailToggle).toHaveCount(0);
  await expect(details).toHaveCount(0);
  await expect(page.locator('.messages .assistant-turn').getByRole('status')).toHaveCount(0);
  await expect(toolOnlyStatus).toBeEmpty();
  broker.settleIdle({ sessionId: session.id, vpId: event.vpId, threadId: event.threadId });
  broker.settleIdle({ sessionId: session.id, vpId: parallel.vpId, threadId: parallel.threadId });
  broker.broadcastSnapshot({ sessionId: session.id });
  expect(lastSnapshot.queryProgress).toBeUndefined();
  // The browser may see only the broker's idle transition, with no start,
  // result, vp_turn_end, or abort ack for that execution.
  const statusOnly = { ...event, turnId: 'status-only-turn', revision: 1, toolExecutions: 12 };
  broker.transition({ ...statusOnly, state: 'tool' });
  broker.recordQueryProgress(statusOnly);
  broker.broadcastSnapshot({ sessionId: session.id });
  await expect(progresses.filter({ hasText: 'Tools 12' })).toBeVisible();
  const statusOnlyRunningSnapshot = lastSnapshot;
  const queued = { ...statusOnly, turnId: 'next-turn-on-same-thread', toolExecutions: 1 };
  broker.transition({ ...queued, state: 'typing' });
  broker.settleIdle({ sessionId: session.id, vpId: statusOnly.vpId,
    threadId: statusOnly.threadId, settledTurnId: statusOnly.turnId });
  await expect(progresses).toHaveCount(0);
  send(statusOnlyRunningSnapshot);
  send({ ...statusOnly, revision: 2 });
  await afterReplay('status-only-replay-marker');
  broker.transition({ ...queued, state: 'tool' });
  broker.recordQueryProgress(queued);
  broker.broadcastSnapshot({ sessionId: session.id });
  await expect(progresses).toHaveCount(1);
  await expect(progresses.first()).toContainText('Tools 1');
  expect(await page.evaluate(() => JSON.stringify(window.Pinia.useChatStore().messagesMap))).not.toContain('query_progress');
});
