import { expect } from '@playwright/test';
import { test } from '../../fixtures/test-server.js';
import { expectHoopsTimeline } from '../../helpers/hoops-timeline.js';
import { sessionTurnsFixture } from '../../helpers/session-turns.js';

// Run the actual browser modules, not component stubs or injected message arrays.
test.use({ serverEnv: { YEAFT_LOCAL_RUN: 'true', SERVE_DIST: process.env.SERVE_DIST || 'false' } });

// Ink on a stage animation's canvas: the scene was drawn, not merely mounted.
const drawnPixels = scene => scene.locator('canvas').evaluate((canvas) => {
  const { data } = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
  let count = 0;
  for (let i = 3; i < data.length; i += 4) if (data[i] > 0) count += 1;
  return count;
});
const drawnFrame = scene => scene.locator('canvas').evaluate(canvas => canvas.toDataURL());

// Check composited pixels, not just the canvas bounds: both ends of a wide
// scene must show the stage rather than the plain chat background.
async function expectVisibleStageEdges(scene, path) {
  const screenshot = await scene.screenshot({ path, scale: 'css', animations: 'disabled' });
  const edgeContrast = await scene.page().evaluate(async (encoded) => {
    const image = new Image();
    image.src = `data:image/png;base64,${encoded}`;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(image, 0, 0);
    return [1, canvas.width - 2].map((x) => {
      const page = ctx.getImageData(x, 0, 1, 1).data;
      const floor = ctx.getImageData(x, Math.round(canvas.height * 0.7), 1, 1).data;
      return Math.max(...[0, 1, 2].map(channel => Math.abs(floor[channel] - page[channel])));
    });
  }, screenshot.toString('base64'));
  for (const contrast of edgeContrast) expect(contrast, 'the backdrop is visible at each edge').toBeGreaterThan(6);
}

test('one native Session turn shows its waiting indicator, retains the ordinary transcript and merges appended tools across replay', async ({ chatPage: page, mockAgent }, info) => {
  test.setTimeout(60_000); // Includes real canvas, reduced-motion and two viewport transitions.
  const wire = await sessionTurnsFixture(page, mockAgent);
  await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
  const indicator = page.locator('.typing-indicator');
  const hoops = indicator.locator('.hoops-scene');
  const cat = indicator.locator('.svg-running-cat');
  const dots = indicator.locator('> span:not(.svg-cat-walk)');
  const chooseWaitingAnimation = choice => page.evaluate(value => window.Pinia.useChatStore().setWaitingAnimation(value), choice);
  // The default picks one at random; pin one to assert on it.
  await chooseWaitingAnimation('hoops');
  const start = Date.now();
  await page.clock.setFixedTime(start);
  const turn = await wire.send('Single root question');
  // The chosen animation draws its first frame as soon as the wait starts,
  // with no waiting caption, dots, or time needed for an intro to finish.
  await expect(hoops).toHaveAttribute('aria-hidden', 'true');
  await expect(hoops).toHaveText('');
  await expect(hoops.locator('canvas')).toBeVisible();
  await expect(dots).toHaveCount(0);
  await expect(hoops).toHaveAttribute('data-motion', 'live');
  await expect.poll(() => drawnPixels(hoops)).toBeGreaterThan(200);
  const rimStart = await expectHoopsTimeline();
  // Inspect the actual chat canvas. A coloured video-sized rectangle, or a
  // lost silhouette after a faulty layer transform, must not pass on timing alone.
  const seekRim = async (ms, beat) => {
    await page.clock.setFixedTime(start + Math.ceil(rimStart + ms));
    await expect(hoops).toHaveAttribute('data-beat', beat);
    const colour = await hoops.locator('canvas').evaluate(canvas => {
      const { width, height } = canvas;
      const { data } = canvas.getContext('2d').getImageData(Math.round(width / 2 - 0.88 * height), 0,
        Math.floor(1.76 * height), height);
      let clear = 0, ink = 0, grey = 0, orange = 0, blue = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3] < 40) clear++;
        if (data[i + 3] < 210) continue;
        const r = data[i], g = data[i + 1], b = data[i + 2];
        if (r < 85 && b < 100) ink++;
        if (r > 115 && r < 155 && b - r < 26) grey++;
        if (r > 180 && g < 156 && r - b > 98) orange++;
        if (b - r > 70) blue++;
      }
      return { ink, grey, orange, blue, clear: clear * 4 / data.length };
    });
    expect(colour.clear).toBeGreaterThan(0.45);
    expect(colour.blue).toBe(0);
    expect(colour.grey).toBeGreaterThan(30);
    expect(colour.orange).toBeGreaterThan(2);
    // By the swish the shooter has run below the camera.
    if (beat !== 'swish') expect(colour.ink).toBeGreaterThan(16);
  };
  await seekRim(0, 'pass');
  await seekRim(2050, 'gather');
  await seekRim(3150, 'release');
  await seekRim(3900, 'swish');
  await page.clock.setSystemTime(Date.now());
  // Measure against the conversation's actual body text, including the
  // animation's vertical padding in the five-line budget.
  const fiveLines = await indicator.evaluate((el) => {
    const probe = document.createElement('div');
    probe.className = 'markdown-body';
    el.closest('.messages').append(probe);
    const height = 5 * parseFloat(getComputedStyle(probe).lineHeight);
    probe.remove();
    return height;
  });
  const stageBox = scene => scene.evaluate((el) => {
    const stage = el.getBoundingClientRect();
    const canvas = el.querySelector('canvas');
    const picture = canvas.getBoundingClientRect();
    const row = el.parentElement.getBoundingClientRect();
    return { width: stage.width, height: stage.height, rowHeight: row.height,
      canvasHeight: picture.height, backing: canvas.height / canvas.width,
      leftGap: picture.left - row.left, rightGap: row.right - picture.right };
  });
  const expectCompactStage = async (scene) => {
    const box = await stageBox(scene);
    expect(box.rowHeight, 'animation and padding fit within five lines').toBeLessThanOrEqual(fiveLines + 0.02);
    expect(box.canvasHeight).toBeCloseTo(box.height, 1);
    expect(box.leftGap).toBeCloseTo(0, 1);
    expect(box.rightGap).toBeCloseTo(0, 1);
    // The backing store follows the canvas once ResizeObserver has reported.
    await expect.poll(async () => { const current = await stageBox(scene); return Math.abs(current.backing - current.height / current.width); }).toBeLessThan(0.01);
  };
  const desktop = page.viewportSize();
  await page.setViewportSize({ width: 1920, height: desktop.height });
  await expectCompactStage(hoops);
  expect((await stageBox(hoops)).width).toBeGreaterThan(960);
  await expectVisibleStageEdges(hoops, info.outputPath('waiting-stage-desktop.png'));
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
  await page.setViewportSize({ width: 320, height: desktop.height });
  await expect.poll(async () => (await stageBox(hoops)).width).toBeLessThan(300);
  await expectCompactStage(hoops);
  await expectVisibleStageEdges(hoops, info.outputPath('waiting-stage-mobile.png'));
  // A conversation column narrower than the capped picture still uses the
  // original 11:5 aspect ratio instead of stretching or cropping it.
  await indicator.evaluate(el => { el.style.maxWidth = '200px'; });
  const narrow = await stageBox(hoops);
  expect(narrow.width).toBe(200);
  expect(narrow.height).toBeCloseTo(narrow.width * 5 / 11, 1);
  await expectCompactStage(hoops);
  await indicator.evaluate(el => { el.style.removeProperty('max-width'); });
  await page.setViewportSize(desktop);
  // Panels can settle differently after the round trip; wait for the stage to stop resizing.
  await expect.poll(async () => { const before = (await stageBox(hoops)).width; await page.waitForTimeout(250); return (await stageBox(hoops)).width === before; }).toBe(true);
  await expect(cat).toHaveCount(0);
  await expect(page.locator('.yeaft-session-status-pane canvas')).toHaveCount(0);
  // Reduced motion never leaves the wait frozen: the scene's key moments
  // take turns, each held still and dissolved into the next. Without it the
  // play moves on.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(hoops).toHaveAttribute('data-motion', 'calm');
  const firstStill = await hoops.getAttribute('data-still');
  await expect.poll(() => hoops.getAttribute('data-still'), { timeout: 6000, intervals: [100] }).not.toBe(firstStill);
  await page.waitForTimeout(600); // Past the dissolve, the still holds.
  const still = await drawnFrame(hoops);
  await page.waitForTimeout(300);
  expect(await drawnFrame(hoops)).toBe(still);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await expect(hoops).toHaveAttribute('data-motion', 'live');
  await expect.poll(() => drawnFrame(hoops)).not.toBe(still);
  // A new choice applies to the wait on screen. Every animation offered in
  // Settings plays without the dots, off leaves the dots alone, and random
  // settles on exactly one animation.
  await chooseWaitingAnimation('dragon');
  const dragon = indicator.locator('.dragon-scene');
  await expect(dragon).toHaveText('');
  await expect(dragon.locator('canvas')).toBeVisible();
  await expectCompactStage(dragon);
  await expect(hoops).toHaveCount(0);
  await expect(dots).toHaveCount(0);
  await expect.poll(() => drawnPixels(dragon)).toBeGreaterThan(200);
  await expectVisibleStageEdges(dragon, info.outputPath('waiting-stage-dragon.png'));
  await chooseWaitingAnimation('cat');
  await expect(cat).toBeVisible();
  await expect(indicator.locator('.waiting-stage')).toHaveCount(0);
  // With motion reduced the cat stays where it starts but keeps moving.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.waitForTimeout(600);
  await expect(cat).toHaveClass(/speed-(normal|tired|napping)/);
  expect(await cat.evaluate(el => new DOMMatrix(getComputedStyle(el.parentElement).transform).m41)).toBe(0);
  expect(await cat.evaluate(el => el.getAnimations({ subtree: true }).length)).toBeGreaterThan(0);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await expect(dots).toHaveCount(0);
  // A waiting status colours the dots, not an animation standing in their place.
  const setCompacting = on => page.evaluate((compacting) => {
    const store = window.Pinia.useChatStore();
    store.compactStatus = compacting ? { conversationId: store.currentConversation, status: 'compacting' } : null;
  }, on);
  await setCompacting(true);
  await expect(indicator).toHaveClass(/status-compacting/);
  await expect(indicator.locator('.svg-cat-walk')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await chooseWaitingAnimation('off');
  await expect(dots).toHaveCount(3);
  await expect(dots.first()).toHaveCSS('background-color', 'rgba(91, 155, 213, 0.6)');
  await setCompacting(false);
  await expect(indicator).not.toHaveClass(/status-compacting/);
  await expect(indicator.locator('.waiting-stage, .svg-running-cat')).toHaveCount(0);
  await chooseWaitingAnimation('random');
  const candidate = indicator.locator('.waiting-stage, .svg-running-cat');
  await expect(candidate).toHaveCount(1);
  const picked = await candidate.evaluate(element => ['hoops-scene', 'dragon-scene', 'svg-running-cat'].map(name => '.' + name).find(selector => element.matches(selector)));
  const answer = page.locator('.assistant-turn');
  const replyMarkers = page.locator('.assistant-turn .session-response-running-dot, .assistant-turn .cursor-blink');
  wire.delta(turn, 'Single answer begins');
  await expect(answer).toContainText('Single answer begins');
  // Streaming text replaces the waiting animation, with no blinking marker.
  await expect(indicator).toHaveCount(0);
  await expect(answer.getByRole('status')).toHaveText('Running');
  await expect(replyMarkers).toHaveCount(0);
  await expect(page.locator('.parallel-turn-tabs')).toHaveCount(0);
  wire.tool(turn, 'before-append', 'Bash', { command: 'printf test\n' });
  // Back after the text, the turn keeps the animation it started with.
  await expect(indicator.locator(picked)).toBeVisible();
  await expect(replyMarkers).toHaveCount(0);
  await wire.send('Extra detail for the same turn', turn);
  wire.tool(turn, 'after-append', 'Grep');
  // A new assistant row after a tool loop, not a delta into the old text row.
  wire.delta(turn, 'Appended answer finishes.', 'reply-after-append');
  await expect(answer).toHaveCount(1);
  await expect(answer).toContainText('Single answer begins');
  await expect(answer).toContainText('Appended answer finishes.');

  await page.setViewportSize({ width: 320, height: desktop.height });
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
  wire.delta(turn, '\n\n- A longer sentence that wraps onto the next line on a small screen and ends here in **bold.**', 'reply-after-append');
  await expect(answer.locator('.turn-text li strong')).toHaveText('bold.');
  await expect(answer.getByRole('status')).toHaveText('Running');
  await expect(replyMarkers).toHaveCount(0);
  await page.setViewportSize(desktop);
  const details = page.getByRole('list', { name: 'Tool call details', exact: true });
  const toolLines = details.locator('.tool-line');
  const statusToggle = page.locator('.yeaft-session-status-toggle');
  if (await statusToggle.getAttribute('aria-expanded') === 'false') await statusToggle.click();
  const detailToggle = page.getByRole('button', { name: 'Tool call details', exact: true });
  await expect(answer.locator('.tool-line')).toHaveCount(0);
  await expect(toolLines).toHaveCount(0);
  await detailToggle.press('Enter');
  await expect(toolLines).toHaveCount(2);
  await expect(toolLines.first()).toContainText('Grep');
  await page.keyboard.press('Tab');
  await expect(toolLines.first()).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(toolLines.last()).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(details.locator('.bash-output')).toContainText('before-append evidence');
  await expect(page.locator('.vp-turn-block')).toHaveCount(1);
  await expect(page.locator('.message-user-block').filter({ hasText: 'Extra detail for the same turn' })).toHaveCount(1);
  wire.finish(turn);
  await expect(answer).not.toHaveClass(/streaming/);
  await expect(answer.getByRole('status')).toHaveCount(0);
  await expect(detailToggle).toHaveCount(0);
  await expect(details).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Execution status', exact: true })).toBeFocused();
  // The wait ends with the turn.
  await expect(indicator).toHaveCount(0);
  await page.reload();
  await page.waitForFunction(id => window.Pinia?.useChatStore?.().agents.some(agent => agent.id === id && agent.status === 'ready'), mockAgent.agentId);
  await wire.open();
  await expect(answer).toHaveCount(1);
  await expect(answer).toContainText('Single answer begins');
  await expect(answer).toContainText('Appended answer finishes.');
  await expect(answer.locator('.tool-line')).toHaveCount(0);
  await expect(answer.getByRole('status')).toHaveCount(0);
  if (await statusToggle.getAttribute('aria-expanded') === 'false') await statusToggle.click();
  await expect(detailToggle).toHaveCount(0);
  await expect(page.locator('.message-block')).toHaveCount(1);
  for (const [theme, width] of [['light', 1400], ['dark', 320]]) {
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate(theme => document.documentElement.dataset.theme = theme, theme);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath(`append-merged-${theme}-${width}.png`), fullPage: true, animations: 'disabled' });
  }
  await expect(page.locator('.parallel-turn-region')).toHaveCount(0);
  await expect(page.locator('.message-user-block').filter({ hasText: 'Single root question' })).toHaveCount(1);
});

test('Delete turn from a saved supplement replays the remaining Session in both tabs', async ({ chatPage: page, context, mockAgent, serverUrl }) => {
  const sessionId = 'session_delete_turn_e2e';
  const name = 'Saved turn deletion';
  const conversationId = 'yeaft-delete-turn-e2e';
  const deletedTurn = { userTurnId: 'm1', turnId: 'execution-a', threadId: 'thread-a' };
  const keptTurn = { userTurnId: 'm7', turnId: 'execution-b', threadId: 'thread-b' };
  const ts = Date.now();
  const user = (seq, content, turn, relation = 'new') => ({ id: `m${seq}`, seq, role: 'user',
    content, sessionId, ts: ts + seq, userTurnId: turn.userTurnId, relation, clientMessageId: `send-${seq}` });
  const assistant = (seq, content, turn, toolCalls) => ({ id: `m${seq}`, seq, role: 'assistant',
    content, sessionId, ts: ts + seq, speakerVpId: 'omni', ...turn, ...(toolCalls ? { toolCalls } : {}) });
  let rows = [
    user(1, 'Prompt to remove', deletedTurn),
    assistant(2, 'First reply to remove', deletedTurn),
    assistant(3, '', deletedTurn, [{ id: 'tool-a', name: 'Read', input: { file_path: 'before.txt' } }]),
    user(4, 'Supplement to remove', deletedTurn, 'supplement'),
    assistant(5, '', deletedTurn, [{ id: 'tool-b', name: 'Grep', input: { pattern: 'after' } }]),
    assistant(6, 'Final reply to remove', deletedTurn),
    user(7, 'Prompt to keep', keptTurn),
    assistant(8, 'Reply to keep', keptTurn),
  ];
  let revision = 1;
  const loads = () => mockAgent.messages('yeaft_load_history').filter(request => request.sessionId === sessionId && request.limit !== 0);
  const replyWithHistory = request => mockAgent.send({
    type: 'yeaft_history_chunk', sessionId, conversationId, mode: 'recent',
    requestId: request.requestId, _requestClientId: request._requestClientId,
    messages: rows, oldestSeq: rows[0].seq, latestSeq: rows.at(-1).seq,
    hasMore: false, streamId: 'delete-e2e-history', revision,
  });
  let holdHistory = false;
  const authorized = () => mockAgent.messages('session_turn_delete_authorized');
  let announcement;
  mockAgent._messageHandlers.push(request => {
    if (request.type === 'yeaft_load_history' && request.sessionId === sessionId && request.limit !== 0 && !holdHistory) {
      replyWithHistory(request);
    }
    if (request.type !== 'session_turn_delete_authorized' || request.sessionId !== sessionId) return;
    const target = rows.find(row => row.role === 'user' && row.id === request.messageId);
    const result = { type: 'yeaft_session_delete_turn_result', sessionId, requestId: request.requestId };
    if (!target) {
      mockAgent.send({ ...result, ok: false, errorCode: 'message_not_found' });
      return;
    }
    const deletedMessageIds = rows.filter(row => row.userTurnId === target.userTurnId).map(row => row.id);
    rows = rows.filter(row => row.userTurnId !== target.userTurnId);
    revision++;
    const deletion = { sessionId, turnId: `deletion-${target.userTurnId}`, deletedMessageIds };
    mockAgent.send({ ...result, ...deletion, ok: true });
    // Release the broadcast separately to prove the requester reacts to the ACK
    // and the other tab reacts to the broadcast, not a shared history response.
    announcement = { type: 'yeaft_session_turn_deleted', ...deletion };
  });
  const openSession = async tab => {
    await tab.waitForFunction(id => window.Pinia?.useChatStore?.().agents.some(agent => agent.id === id && agent.status === 'ready'), mockAgent.agentId);
    mockAgent.send({ type: 'yeaft_output', event: { type: 'session_list_updated', sessions: [
      { id: sessionId, name, roster: ['omni'], defaultVpId: 'omni', workDir: '/tmp/test' },
    ] } });
    const sidebarToggle = tab.locator('.yeaft-topbar-sidebar-toggle');
    const sessionRow = tab.locator('.sidebar-session-row').filter({ hasText: name });
    if (await sidebarToggle.isVisible() && !await sessionRow.isVisible()) await sidebarToggle.click();
    await sessionRow.click();
  };
  const removedText = rows.filter(row => row.userTurnId === deletedTurn.userTurnId && row.content).map(row => row.content);
  const expectKept = async tab => {
    await expect(tab.getByText('Prompt to keep', { exact: true })).toBeVisible();
    await expect(tab.getByText('Reply to keep', { exact: true })).toBeVisible();
  };
  const expectDeleted = async tab => {
    await expectKept(tab);
    for (const text of removedText) await expect(tab.getByText(text, { exact: true })).toHaveCount(0);
    await expect(tab.getByRole('button', { name: 'Delete turn', exact: true })).toHaveCount(1);
  };

  await openSession(page);
  for (const text of removedText) await expect(page.getByText(text, { exact: true })).toBeVisible();
  const toolDetails = page.getByRole('button', { name: 'Tool call details', exact: true });
  const statusToggle = page.locator('.yeaft-session-status-toggle');
  if (await statusToggle.getAttribute('aria-expanded') === 'false') await statusToggle.click();
  await expect(toolDetails).toHaveCount(0);
  await expect(page.locator('.messages .tool-line')).toHaveCount(0);
  await expectKept(page);
  const peer = await context.newPage();
  await peer.goto(serverUrl);
  await openSession(peer);
  await expectKept(peer);
  await expect(peer.getByText('Supplement to remove', { exact: true })).toBeVisible();

  await page.setViewportSize({ width: 320, height: 900 });
  const supplement = page.locator('.message.user').filter({ hasText: 'Supplement to remove' });
  const action = supplement.getByRole('button', { name: 'Delete turn', exact: true });
  const dialog = page.getByRole('dialog', { name: 'Delete turn' });
  const confirm = dialog.getByRole('button', { name: 'Delete turn', exact: true });
  const cancel = dialog.getByRole('button', { name: 'Cancel', exact: true });
  const openDialog = async () => {
    await supplement.hover();
    await action.click();
    await expect(dialog).toContainText(/entire turn.*appended messages.*replies and tool activity.*cannot be undone/i);
    await expect(confirm).toBeInViewport({ ratio: 1 });
    await expect(cancel).toBeInViewport({ ratio: 1 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  };
  await openDialog();
  const initialLoadCount = loads().length;
  await cancel.click();
  await expect(dialog).toBeHidden();
  await expect(action).toBeFocused();
  await expect(supplement).toBeVisible();
  if (await statusToggle.getAttribute('aria-expanded') === 'false') await statusToggle.click();
  await expect(toolDetails).toHaveCount(0);
  await page.getByRole('button', { name: 'Close Session status', exact: true }).click();
  expect(authorized()).toHaveLength(0);

  holdHistory = true;
  await openDialog();
  await confirm.click();
  await expect.poll(authorized).toHaveLength(1);
  expect(authorized()[0]).toMatchObject({ agentId: mockAgent.agentId, sessionId, messageId: 'm4' });
  expect(mockAgent.messages('yeaft_session_delete_turn')).toHaveLength(0);
  await expect.poll(() => loads().length).toBe(initialLoadCount + 1);
  const requesterReplay = loads().at(-1);
  expect(requesterReplay.afterSeq).toBeUndefined();
  await expect(page.getByRole('status').filter({ hasText: 'Refreshing Session history' })).toBeVisible();
  await expect(supplement).toBeVisible(); // No optimistic splice: wait for authoritative history.
  replyWithHistory(requesterReplay);
  await expectDeleted(page);
  await expect(peer.getByText('Supplement to remove', { exact: true })).toBeVisible();
  mockAgent.send(announcement);
  await expect.poll(() => loads().length).toBe(initialLoadCount + 2);
  const peerReplay = loads().at(-1);
  expect(peerReplay.afterSeq).toBeUndefined();
  expect(requesterReplay._requestClientId).toBeTruthy();
  expect(peerReplay._requestClientId).toBeTruthy();
  expect(peerReplay._requestClientId).not.toBe(requesterReplay._requestClientId);
  await expect(peer.getByText('Supplement to remove', { exact: true })).toBeVisible();
  replyWithHistory(peerReplay);
  await expectDeleted(peer);
  expect(loads()).toHaveLength(initialLoadCount + 2); // ACK and broadcast dedupe in the requester.

  holdHistory = false;
  await peer.reload();
  await openSession(peer);
  await expect.poll(() => loads().length).toBeGreaterThan(initialLoadCount + 2);
  await expectDeleted(peer);
});

test('Session status pauses one turn and restores its resume control after reload', async ({ chatPage: page, mockAgent }) => {
  test.setTimeout(60_000);
  const sessionId = 'session_status_pause';
  await page.setViewportSize({ width: 1280, height: 800 });
  const wire = await sessionTurnsFixture(page, mockAgent, { sessionId });
  const turn = await wire.send('First running turn');
  wire.delta(turn, 'Partial reply stays visible.');
  await expect(page.locator('.messages .vp-turn-block-streaming')).toBeVisible();
  await expect(page.locator('.messages .vp-turn-block-stop')).toHaveCount(0);
  const sibling = await wire.send('Second running turn');
  turn.canPause = sibling.canPause = true;
  wire.snapshot();

  const toggle = page.locator('.yeaft-session-status-toggle');
  const statusPane = page.locator('.yeaft-session-status-pane');
  const openStatus = async () => {
    if (await statusPane.isHidden()) await toggle.click();
    await expect(statusPane).toBeVisible();
  };
  const turnRow = statusPane.locator('.yeaft-vp-timeline-row').filter({ hasText: 'First running turn' });
  const siblingRow = statusPane.locator('.yeaft-vp-timeline-row').filter({ hasText: 'Second running turn' });
  const pause = turnRow.getByRole('button', { name: 'Pause First running turn' });
  const resume = turnRow.getByRole('button', { name: 'Resume First running turn' });
  const stop = turnRow.getByRole('button', { name: /^Stop / });
  await openStatus();
  await expect(pause).toBeVisible();
  await expect(stop).toBeVisible();
  await expect(page.locator('.messages').getByRole('button', { name: /^Pause / })).toHaveCount(0);
  await expect(pause).toHaveText('');

  await pause.click();
  expect(await mockAgent.waitForMessage('session_turn_pause_authorized')).toEqual({
    type: 'session_turn_pause_authorized', sessionId, userTurnId: turn.userTurnId, paused: true,
  });
  await expect(pause).toBeVisible(); // Waits for the authoritative snapshot.
  turn.pauseState = 'pausing';
  wire.snapshot();
  await expect(resume).toBeVisible();
  turn.pauseState = 'paused';
  wire.snapshot();
  await expect(turnRow).toHaveClass(/is-paused/);
  await expect(stop).toBeVisible();
  await expect(siblingRow.getByRole('button', { name: 'Pause Second running turn' })).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await wire.open();
  await openStatus();
  await expect(resume).toBeVisible();
  await expect(stop).toBeVisible();
  await resume.focus();
  await page.keyboard.press('Enter');
  expect(await mockAgent.waitForMessage('session_turn_pause_authorized')).toEqual({
    type: 'session_turn_pause_authorized', sessionId, userTurnId: turn.userTurnId, paused: false,
  });
  delete turn.pauseState;
  wire.snapshot();
  await expect(pause).toBeVisible();
  await expect(turnRow).not.toHaveClass(/is-paused/);
  await expect(page.locator('.messages')).toContainText('Partial reply stays visible.');
  expect(mockAgent.messages('yeaft_session_send')).toHaveLength(2);
});
