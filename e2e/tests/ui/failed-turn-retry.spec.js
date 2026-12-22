import { expect } from '@playwright/test';
import { test } from '../../fixtures/test-server.js';
import { sessionTurnsFixture } from '../../helpers/session-turns.js';

test.use({ serverEnv: { SERVE_DIST: 'true', YEAFT_LOCAL_RUN: 'true' } });

test('a retryable failure has one icon on its own turn and resumes without a new message', async ({ chatPage: page, mockAgent }, info) => {
  test.setTimeout(60_000);
  const sessionId = 'session_retry_execution';
  await page.setViewportSize({ width: 1280, height: 840 });
  await page.evaluate(() => localStorage.setItem('locale', 'en'));
  await page.reload();
  const wire = await sessionTurnsFixture(page, mockAgent, { sessionId });
  const first = await wire.send('Run the build check');
  wire.delta(first, 'Partial build output');
  const [execution] = first.executions;
  const retry = { ...execution, userTurnId: first.userTurnId, retryToken: 'tok-1', preferredMode: 'compact' };
  const publish = (retries) => wire.event({ type: 'session_turns', turns: wire.turns, retryableTurns: retries });
  const retryButton = page.locator(`button[data-retry-turn-id="${execution.turnId}"]`);
  const block = page.locator('.message-block').filter({ hasText: 'Partial build output' });
  await expect(block).toContainText('Run the build check');

  // The error itself is not authority to retry, and not a banner in the transcript.
  wire.event({ type: 'error', ...execution, message: 'Provider error detail', retryTurnId: execution.turnId, retryToken: 'tok-1' });
  await expect(retryButton).toHaveCount(0);
  wire.finish(first, 'errored', { deferSnapshot: true });
  publish([retry]);
  await expect(block.locator('button.yeaft-execution-retry')).toHaveCount(1);
  await expect(retryButton).toBeVisible();
  await expect(retryButton).toHaveText('');
  await expect(retryButton).toHaveAccessibleName('Retry execution');
  await expect(page.locator('.messages')).not.toContainText('Provider error detail');

  await retryButton.click();
  const authorized = await mockAgent.waitForMessage('session_turn_retry_authorized');
  expect(authorized).toMatchObject({ agentId: mockAgent.agentId, sessionId, turnId: execution.turnId, retryToken: 'tok-1', mode: 'compact' });
  await expect(retryButton).toBeDisabled();
  const ack = ({ requestId, _requestClientId, _dispatchId, turnId } = authorized, ok = true) => mockAgent.send({
    type: 'yeaft_session_retry_result', sessionId, turnId, requestId, _requestClientId, _dispatchId,
    ok, ...(!ok ? { error: 'relay_unavailable' } : {}),
  });
  ack(authorized, false);
  await expect(retryButton).toBeEnabled();
  await expect(page.locator('.messages')).toContainText('The Agent could not continue this execution.');
  await expect(page.locator('.messages')).not.toContainText('relay_unavailable');
  await page.evaluate(() => {
    const chat = window.Pinia.useChatStore();
    chat.connectionState = 'reconnecting';
    chat.chatHistoryConnectionGeneration += 1;
  });
  await expect(retryButton).toHaveCount(0);
  await page.evaluate(() => { window.Pinia.useChatStore().connectionState = 'connected'; });
  await expect(retryButton).toHaveCount(0);
  publish([retry]);
  await expect(retryButton).toBeVisible();

  const second = await wire.send('A different turn');
  wire.delta(second, 'Unrelated response');
  await expect(page.locator('.message-block').filter({ hasText: 'A different turn' }).locator('button.yeaft-execution-retry')).toHaveCount(0);
  await expect(retryButton).toBeVisible();
  await page.setViewportSize({ width: 320, height: 640 });
  await page.evaluate(() => window.Pinia.useChatStore().closeSessionSidebar());
  await retryButton.scrollIntoViewIfNeeded();
  for (const theme of ['light', 'dark']) {
    await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
    expect(await block.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    await page.screenshot({ path: info.outputPath(`retry-execution-320-${theme}.png`), animations: 'disabled' });
  }

  await retryButton.focus();
  await page.keyboard.press('Enter');
  const again = await mockAgent.waitForMessage('session_turn_retry_authorized');
  expect(again).toMatchObject({ turnId: authorized.turnId, retryToken: authorized.retryToken, mode: 'compact' });
  expect(again.requestId).not.toBe(authorized.requestId);
  ack(again);
  await expect(retryButton).toHaveCount(0);
  wire.event({ type: 'vp_turn_start', ...execution, userTurnId: first.userTurnId, retry: true });
  await expect(page.locator('.messages')).toContainText('Partial build output');
  expect(mockAgent.messages('yeaft_session_send')).toHaveLength(2);
});

test('a stopped execution can continue only while its checkpoint is retained', async ({ chatPage: page, mockAgent }) => {
  const sessionId = 'session_continue_execution';
  await page.evaluate(() => localStorage.setItem('locale', 'en'));
  await page.reload();
  const wire = await sessionTurnsFixture(page, mockAgent, { sessionId });
  const root = await wire.send('Continue the existing task');
  const [execution] = root.executions;
  await page.locator('[data-message-composer] .stop-btn').click();
  expect(await mockAgent.waitForMessage('yeaft_abort_all')).toMatchObject({ sessionId, keepCheckpoint: true });
  wire.finish(root, 'aborted', { deferSnapshot: true });
  const turns = [{ ...root, state: 'aborted', executions: [{ ...execution, state: 'aborted', resumeUnavailable: 'checkpointUnavailable' }] }];
  const checkpoint = { ...execution, userTurnId: root.userTurnId, retryToken: 'checkpoint', interruption: 'stopped' };
  wire.event({ type: 'session_turns', turns, retryableTurns: [checkpoint] });
  const button = page.getByRole('button', { name: 'Continue execution', exact: true });
  await expect(button).toBeVisible();
  await expect(page.getByText('The continuation checkpoint is no longer available.')).toHaveCount(0);
  await button.click();
  const request = await mockAgent.waitForMessage('session_turn_retry_authorized');
  expect(request).toMatchObject({ sessionId, turnId: execution.turnId, retryToken: 'checkpoint', mode: 'plain' });
  // The checkpoint can expire between snapshot and admission.
  mockAgent.send({ type: 'yeaft_session_retry_result', sessionId, turnId: request.turnId, requestId: request.requestId,
    _requestClientId: request._requestClientId, _dispatchId: request._dispatchId, ok: false, error: 'expired' });
  wire.event({ type: 'session_turns', turns, retryableTurns: [] });
  await expect(button).toHaveCount(0);
  await expect(page.getByText('The continuation checkpoint is no longer available.')).toBeVisible();
  turns[0].executions[0].resumeUnavailable = 'forceTerminated';
  wire.event({ type: 'session_turns', turns, retryableTurns: [] });
  await expect(page.getByText('This execution was force-stopped before a safe continuation point could be confirmed.')).toBeVisible();
  expect(mockAgent.messages('yeaft_session_send')).toHaveLength(1);
  expect(mockAgent.messages('session_turn_retry_authorized')).toHaveLength(1);
});

test('historical checkpoints do not label a healthy turn or a recovered execution', async ({ chatPage: page, mockAgent }) => {
  await page.evaluate(() => localStorage.setItem('locale', 'en'));
  await page.reload();
  const wire = await sessionTurnsFixture(page, mockAgent);
  const old = await wire.send('Stopped task');
  old.executions[0].resumeUnavailable = 'checkpointUnavailable';
  wire.finish(old, 'aborted');
  const notice = page.getByText('The continuation checkpoint is no longer available.');
  await expect(notice).toBeVisible();
  const current = await wire.send('Healthy task');
  wire.delta(current, 'Normal response');
  await expect(page.locator('.messages')).toContainText('Normal response');
  await expect(notice).toHaveCount(0);
  current.executions[0].resumeUnavailable = 'checkpointUnavailable';
  wire.snapshot();
  wire.finish(current);
  await wire.open();
  await expect(page.locator('.messages')).toContainText('Normal response');
  await expect(notice).toHaveCount(0);
});
