import { expect } from '@playwright/test';
import { test } from '../../fixtures/test-server.js';

test.use({ serverEnv: { YEAFT_LOCAL_RUN: 'true', SERVE_DIST: process.env.SERVE_DIST || 'false' } });

test('120 questions: browse lightweight pages, jump across gaps, ignore late windows and return to latest', async ({ chatPage: page, mockAgent }, info) => {
  const sessionId = 'rail-history';
  const conversationId = 'yeaft-rail';
  const rows = Array.from({ length: 240 }, (_, i) => ({
    id: `m${i + 1}`, seq: i + 1, sessionId, ts: Date.now() - 240000 + i * 1000,
    userTurnId: `turn-${i >> 1}`, role: i % 2 ? 'assistant' : 'user',
    content: i % 2 ? `Response ${i >> 1} ${'Long response. '.repeat(64)}` : `Question ${1 + (i >> 1)}: ${'Look at this context. '.repeat(7)}`,
  }));
  const outline = rows.map(row => ({ role: row.role, messageId: row.id, entryId: `entry-${row.id}`, indexGeneration: 1,
    entryStartSeq: row.seq, entryEndSeq: row.seq, seq: row.seq, snippet: row.content.slice(0, 180) }));
  const windows = [];
  const relocations = [];
  mockAgent._messageHandlers.push(request => {
    if (request.sessionId !== sessionId) return;
    const base = { requestId: request.requestId, _requestClientId: request._requestClientId, sessionId, conversationId };
    if (request.type === 'yeaft_load_history' && request.limit !== 0) {
      mockAgent.send({ type: 'yeaft_history_chunk', ...base, mode: 'recent', messages: rows.slice(-2 * request.limit), oldestSeq: 241 - 2 * request.limit, latestSeq: 240, hasMore: true });
    } else if (request.type === 'yeaft_load_history_outline') {
      if (request.requestId.startsWith('history_anchor_')) {
        relocations.push(() => mockAgent.send({ type: 'yeaft_history_outline', ...base,
          results: [{ ...outline[request.beforeSeq - 2], indexGeneration: 2 }] }));
        return;
      }
      const end = (request.beforeSeq || 241) - 1;
      const start = Math.max(0, end - request.limit);
      mockAgent.send({ type: 'yeaft_history_outline', ...base, results: outline.slice(start, end), hasMore: start > 0, nextBeforeSeq: start + 1 });
    } else if (request.type === 'yeaft_load_history_window') {
      const start = request.anchorSeq - 1;
      windows.push(error => mockAgent.send({ type: 'yeaft_history_window', ...base, entryId: request.entryId, error,
        indexGeneration: request.indexGeneration, sourceMessageIds: [request.anchorMessageId], messages: rows.slice(start, start + 10) }));
    }
  });
  mockAgent.send({ type: 'agent_capabilities_updated', capabilities: ['session_history_outline', 'workbench_session_routes', 'plaintext-ok'] });
  await page.waitForFunction(id => window.Pinia.useChatStore().hasAgentCapability(id, 'session_history_outline'), mockAgent.agentId);
  mockAgent.send({ type: 'yeaft_output', event: { type: 'session_list_updated', sessions: [
    { id: sessionId, name: sessionId, roster: ['omni'], defaultVpId: 'omni', workDir: '/tmp/test' },
  ] } });
  await page.locator('.sidebar-session-row').filter({ hasText: sessionId }).click();
  const list = page.locator('.turn-rail-list');
  const active = list.locator('.is-current');
  const tick = n => list.getByRole('option', { name: `Question ${n}:` });
  const preview = page.locator('.turn-rail-preview');
  await expect(active).toHaveAttribute('aria-label', /^Question 120:/);
  await expect(list.getByRole('option')).toHaveCount(10);
  await expect(tick(111)).toBeVisible();
  await expect(list.locator('.is-mounted')).not.toHaveCount(0);
  // The profile follows the reading position, not the hover preview.
  const mark = option => option.evaluate(el => {
    const style = getComputedStyle(el, '::before');
    return [style.width, style.height, el.clientHeight, parseFloat(style.borderRadius) > 0];
  });
  await expect.poll(() => mark(active)).toEqual(['21px', '2px', 10, true]);
  expect(await mark(tick(115))).toEqual(['12px', '2px', 10, true]);
  // Even the shortest tick accepts hover and click well to the left of its ink.
  await tick(115).hover({ position: { x: 2, y: 5 } });
  await expect(page.locator('.turn-rail-track')).toBeVisible();
  await expect(page.locator('.turn-rail-more')).toHaveCount(0);
  const hit = await tick(115).boundingBox();
  expect((await page.locator('.turn-rail-track').boundingBox()).x - hit.x).toBeGreaterThanOrEqual(36);
  await expect(preview).toContainText('115 / 120');
  await expect(preview).toContainText('Question 115:');
  expect(await mark(active)).toEqual(['21px', '2px', 10, true]);
  await expect(page.locator('.turn-rail-track i')).not.toHaveCSS('opacity', '0');
  expect(await preview.locator('span').evaluate(el => el.clientHeight / parseFloat(getComputedStyle(el).lineHeight))).toBeLessThanOrEqual(2.1);
  expect(await list.getByRole('option').count()).toBeLessThanOrEqual(30);
  expect(windows).toHaveLength(0);
  await tick(115).click({ position: { x: 2, y: 5 } });
  await expect(active).toHaveAttribute('aria-label', /^Question 115:/);
  await expect(page.locator('[data-rail-prompt]').filter({ hasText: 'Question 115:' })).toBeInViewport();
  expect(windows).toHaveLength(0);
  await page.locator('.chat-container').hover();
  await page.mouse.wheel(0, 620);
  await expect(active).not.toHaveAttribute('aria-label', /^Question 115:/);
  await expect(active).toHaveCount(1);
  const top = await page.locator('.chat-container').evaluate(el => el.scrollTop);
  await list.hover();
  await page.mouse.wheel(0, -180);
  await expect(tick(100)).toBeInViewport();
  expect(await page.locator('.chat-container').evaluate(el => el.scrollTop)).toBe(top);
  const track = await page.locator('.turn-rail-track').boundingBox();
  const thumb = await page.locator('.turn-rail-track i').boundingBox();
  await page.mouse.move(track.x + 5, thumb.y + thumb.height / 2);
  await page.mouse.down();
  await page.mouse.move(track.x + 5, track.y, { steps: 8 });
  await page.mouse.up();
  await tick(1).click();
  await expect.poll(() => windows.length).toBe(1);
  await tick(11).click();
  await expect.poll(() => windows.length).toBe(2);
  windows[1]('stale_result');
  await expect.poll(() => relocations.length).toBe(1);
  relocations[0]();
  await expect.poll(() => windows.length).toBe(3);
  expect(mockAgent.messages('yeaft_load_history_window').at(-1)).toMatchObject({ anchorMessageId: 'm21', indexGeneration: 2 });
  windows[2]();
  await expect(active).toHaveAttribute('aria-label', /^Question 11:/);
  const row = page.locator('[data-rail-prompt]').filter({ hasText: 'Question 11:' });
  await expect(row).toBeInViewport();
  windows[0]();
  await page.waitForFunction(() => !Object.keys(window.Pinia.useChatStore()._yeaftHistoryWindowPendingByKey).length);
  await expect(row).toBeInViewport();
  await expect(active).toHaveAttribute('aria-label', /^Question 11:/);
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
  await page.mouse.move(0, 0);
  await expect.poll(() => list.locator('.turn-rail-tick').evaluateAll(ticks => {
    const current = ticks.findIndex(el => el.hasAttribute('aria-current'));
    return ticks.slice(current - 4, current + 5).map(el => parseFloat(getComputedStyle(el, '::before').width));
  })).toEqual([12, 13, 15, 17, 21, 17, 15, 13, 12]);
  await expect(page.locator('.turn-rail-track i')).toHaveCSS('opacity', '0');
  await expect.poll(() => active.evaluate(el => getComputedStyle(el, '::after').opacity)).toBe('0');
  await page.screenshot({ path: info.outputPath('rest.png'), animations: 'disabled' });
  await tick(12).hover();
  await page.screenshot({ path: info.outputPath('desktop.png'), animations: 'disabled' });
  // A local click supersedes even a stale locator lookup in progress.
  await tick(3).click();
  await expect.poll(() => windows.length).toBe(4);
  windows[3]('stale_result');
  await expect.poll(() => relocations.length).toBe(2);
  await tick(12).click();
  await expect(active).toHaveAttribute('aria-label', /^Question 12:/);
  relocations[1]();
  await page.waitForFunction(() => !Object.keys(window.Pinia.useChatStore()._yeaftHistoryResultRefreshByRequestId).length);
  expect(mockAgent.messages('yeaft_load_history_window')).toHaveLength(4);
  await page.locator('.scroll-to-latest').click();
  await expect(active).toHaveAttribute('aria-label', /^Question 120:/);
  await page.setViewportSize({ width: 320, height: 720 });
  await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
  await list.focus();
  await list.press('ArrowUp');
  await expect(preview).toContainText('Question 119:');
  expect((await mark(tick(119)))[2]).toBeGreaterThanOrEqual(24);
  const box = await preview.boundingBox();
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(320);
  await page.screenshot({ path: info.outputPath('mobile.png'), animations: 'disabled' });
  await list.press('Enter');
  await expect(active).toHaveAttribute('aria-label', /^Question 119:/);
  await expect(page.locator('[data-rail-prompt]').filter({ hasText: 'Question 119:' })).toBeInViewport();
});

test('150 resident turns: a tall unmeasured predecessor cannot evict the jump target on a narrow screen', async ({ chatPage: page, mockAgent }) => {
  const sessionId = 'resident';
  const rows = Array.from({ length: 300 }, (_, i) => ({
    id: `m${i + 1}`, seq: i + 1, sessionId, ts: 1700000000000 + i * 1000,
    userTurnId: `turn-${i >> 1}`, role: i % 2 ? 'assistant' : 'user',
    content: i % 2 ? `Response ${i >> 1} ${'Long response. '.repeat(20 + (i % 7) * 86)}` : `Jump ${1 + (i >> 1)}:`,
  }));
  mockAgent._messageHandlers.push(request => {
    if (request.type !== 'yeaft_load_history' || request.sessionId !== sessionId || request.limit === 0) return;
    mockAgent.send({ type: 'yeaft_history_chunk', requestId: request.requestId, _requestClientId: request._requestClientId,
      sessionId, conversationId: 'yeaft-resident', mode: 'recent', messages: rows, oldestSeq: 1, latestSeq: 300, hasMore: false });
  });
  mockAgent.send({ type: 'yeaft_output', event: { type: 'session_list_updated', sessions: [
    { id: sessionId, name: sessionId, roster: ['omni'], defaultVpId: 'omni', workDir: '/tmp/test' },
  ] } });
  await page.locator('.sidebar-session-row').filter({ hasText: sessionId }).click();
  const list = page.locator('.turn-rail-list');
  await expect(list.locator('.is-current')).toHaveAttribute('aria-label', 'Jump 150:');
  for (const n of [1, 28, 149, 10, 75, 31]) {
    if (n === 10) await page.setViewportSize({ width: 320, height: 760 });
    await list.evaluate((el, n) => {
      el.scrollTop = (n - 1) * parseInt(getComputedStyle(el).getPropertyValue('--tick-size')) - el.clientHeight / 2;
    }, n);
    await list.getByRole('option', { name: `Jump ${n}:`, exact: true }).click();
    await expect(list.locator('.is-current')).toHaveAttribute('aria-label', `Jump ${n}:`);
    // Let the virtual transcript commit measured heights, not just its estimates.
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve)))));
    await expect(page.locator('[data-rail-prompt]').filter({ hasText: `Jump ${n}:` })).toBeInViewport();
  }
  expect(mockAgent.messages('yeaft_load_history_window')).toHaveLength(0);
});
