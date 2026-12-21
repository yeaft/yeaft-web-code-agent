import { expect } from '@playwright/test';
import { test } from '../../fixtures/test-server.js';

test.use({ serverEnv: { YEAFT_LOCAL_RUN: 'true', SERVE_DIST: process.env.SERVE_DIST || 'false' } });

async function openHistory(page, mockAgent, count) {
  const sessionId = 'steady-history';
  const rows = Array.from({ length: 60 }, (_, i) => ({
    id: `m${i + 1}`, seq: i + 1, sessionId, ts: 1700000000000 + i * 1000,
    userTurnId: `turn-${i >> 1}`, role: i % 2 ? 'assistant' : 'user',
    content: i % 2 ? `Response ${i} ${'Long response. '.repeat(i === 39 || i === 53 ? 640 : count === 1 ? 1 : 64)}` : `Prompt ${1 + (i >> 1)}:`,
  }));
  const pending = [];
  mockAgent._messageHandlers.push(request => {
    if (request.sessionId !== sessionId) return;
    const base = { requestId: request.requestId, _requestClientId: request._requestClientId, sessionId, conversationId: 'yeaft-steady' };
    const send = (start, end, mode) => mockAgent.send({ type: 'yeaft_history_chunk', ...base, mode,
      messages: rows.slice(start, end), oldestSeq: start + 1, latestSeq: 60, hasMore: start > 0 });
    if (request.type === 'yeaft_load_history' && request.limit !== 0) send(60 - count * 2, 60, 'recent');
    if (request.type === 'yeaft_load_more_history') pending.push(start => send(start, request.beforeSeq - 1, 'older'));
    if (request.type === 'yeaft_load_history_outline') mockAgent.send({ type: 'yeaft_history_outline', ...base, error: 'unavailable' });
  });
  mockAgent.send({ type: 'agent_capabilities_updated', capabilities: ['session_history_outline', 'workbench_session_routes', 'plaintext-ok'] });
  await page.waitForFunction(id => window.Pinia.useChatStore().hasAgentCapability(id, 'session_history_outline'), mockAgent.agentId);
  mockAgent.send({ type: 'yeaft_output', event: { type: 'session_list_updated', sessions: [
    { id: sessionId, name: sessionId, roster: ['omni'], defaultVpId: 'omni', workDir: '/tmp/test' },
  ] } });
  await page.locator('.sidebar-session-row').filter({ hasText: sessionId }).click();
  await expect(page.locator('.turn-rail-tick.is-current')).toHaveAttribute('aria-label', 'Prompt 30:');
  return pending;
}

// A final-position assertion alone misses an unmount or a flash between two good frames.
async function recordPrompt(page, text) {
  const prompt = page.locator('[data-rail-prompt]').filter({ hasText: text });
  await expect(prompt).toBeInViewport();
  await prompt.evaluate(async el => {
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
    for (let i = 0; i < 5; i++) await frame();
    const top = el.getBoundingClientRect().top;
    const samples = [];
    let raf;
    const sample = () => {
      samples.push(el.isConnected ? Math.round(el.getBoundingClientRect().top - top) : 'unmounted');
      raf = requestAnimationFrame(sample);
    };
    sample();
    window.stopProbe = async () => {
      for (let i = 0; i < 8; i++) await frame();
      cancelAnimationFrame(raf);
      return [...new Set(samples)];
    };
  });
}

test('loading older turns keeps the reading row mounted and still through the last page', async ({ chatPage: page, mockAgent }) => {
  const pending = await openHistory(page, mockAgent, 10);
  await page.getByRole('option', { name: 'Prompt 21:' }).click();
  await recordPrompt(page, 'Prompt 21:');
  // Trigger prefetch without moving the viewport by a physical wheel delta.
  await page.locator('.chat-container').dispatchEvent('wheel', { deltaY: -1 });
  await expect.poll(() => pending.length).toBe(1);
  pending[0](0);
  await expect(page.locator('.turn-rail-track')).toBeVisible();
  expect(await page.evaluate(() => window.stopProbe())).toEqual([0]);
});

test('a page arriving at scrollTop zero does not shift the first paragraph on remeasurement', async ({ chatPage: page, mockAgent }) => {
  const pending = await openHistory(page, mockAgent, 10);
  await page.setViewportSize({ width: 320, height: 720 });
  await page.locator('.chat-container').evaluate(el => {
    el.dispatchEvent(new WheelEvent('wheel', { deltaY: -1, bubbles: true }));
    el.scrollTop = 0;
  });
  await expect.poll(() => pending.length).toBe(1);
  await recordPrompt(page, 'Prompt 21:');
  pending[0](20);
  await expect(page.locator('.turn-rail-track')).toBeVisible();
  expect(await page.evaluate(() => window.stopProbe())).toEqual([0]);
});

test('automatic backfill keeps the latest prompt in place', async ({ chatPage: page, mockAgent }) => {
  const pending = await openHistory(page, mockAgent, 3);
  await expect.poll(() => pending.length).toBe(1);
  await recordPrompt(page, 'Prompt 30:');
  pending[0](50);
  await expect.poll(() => pending.length).toBe(2);
  pending[1](40);
  await expect(page.locator('.turn-rail-tick')).toHaveCount(10);
  expect(await page.evaluate(() => window.stopProbe())).toEqual([0]);
});

test('removing the load hint near the bottom preserves a paused reader', async ({ chatPage: page, mockAgent }) => {
  const pending = await openHistory(page, mockAgent, 3);
  await expect.poll(() => pending.length).toBe(1);
  await page.locator('.chat-container').evaluate(el => {
    el.dispatchEvent(new WheelEvent('wheel', { deltaY: -1, bubbles: true }));
    el.scrollTop = el.scrollHeight - el.clientHeight - 20;
  });
  await recordPrompt(page, 'Prompt 30:');
  pending[0](0);
  await expect(page.locator('.turn-rail-track')).toBeVisible();
  expect(await page.evaluate(() => window.stopProbe())).toEqual([0]);
});

test('short tail stays visible when backfill measures a new window above it', async ({ chatPage: page, mockAgent }) => {
  const pending = await openHistory(page, mockAgent, 1);
  await expect.poll(() => pending.length).toBe(1);
  // Deterministic short rows and one unexpectedly tall predecessor.
  await page.addStyleTag({ content: `
    .virtual-transcript-item { height: 100px; }
    .virtual-transcript-item[data-virtual-index="25"] { height: 1800px; }
  ` });
  await page.setViewportSize({ width: 1100, height: 980 });
  await page.locator('.chat-container').evaluate(el => {
    const gaps = new Set();
    let raf;
    function sample() {
      gaps.add(Math.round(el.scrollHeight - el.scrollTop - el.clientHeight));
      raf = requestAnimationFrame(sample);
    }
    sample();
    window.stopProbe = async () => {
      for (let i = 0; i < 10; i++) await new Promise(resolve => requestAnimationFrame(resolve));
      cancelAnimationFrame(raf);
      return [...gaps];
    };
  });
  pending[0](0);
  await expect(page.locator('.turn-rail-track')).toBeVisible();
  expect(await page.evaluate(() => window.stopProbe())).toEqual([0]);
});

test('a late backfill respects scrolling away from the latest on a narrow screen', async ({ chatPage: page, mockAgent }) => {
  const pending = await openHistory(page, mockAgent, 3);
  await expect.poll(() => pending.length).toBe(1);
  await page.setViewportSize({ width: 320, height: 720 });
  await page.getByRole('option', { name: 'Prompt 28:' }).click();
  await recordPrompt(page, 'Prompt 28:');
  pending[0](40);
  await expect(page.locator('.turn-rail-tick')).toHaveCount(10);
  expect(await page.evaluate(() => window.stopProbe())).toEqual([0]);
});

test('outline retry is centered on the normal ticks on desktop and narrow screens', async ({ chatPage: page, mockAgent }, info) => {
  await openHistory(page, mockAgent, 10);
  await recordPrompt(page, 'Prompt 30:');
  await page.locator('.turn-rail-list').hover();
  const retry = page.locator('.turn-rail-more.is-failed');
  await expect(retry).toBeVisible();
  await retry.click();
  await expect.poll(() => mockAgent.messages('yeaft_load_history_outline').length).toBe(2);
  await expect(retry).toBeVisible();
  expect(await page.evaluate(() => window.stopProbe())).toEqual([0]);
  for (const width of [1280, 320]) {
    await page.setViewportSize({ width, height: 720 });
    await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, width === 320 ? 'light' : 'dark');
    const { x, y } = await retry.boundingBox();
    await page.screenshot({ path: info.outputPath(`retry-${width}.png`), animations: 'disabled',
      clip: { x: x - 38, y: y - 10, width: 72, height: width === 320 ? 320 : 165 } });
    const error = await retry.evaluate(button => {
      const tick = button.parentElement.querySelector('.turn-rail-tick');
      const markCenter = tick.getBoundingClientRect().right - parseFloat(getComputedStyle(tick).paddingRight)
        - parseFloat(getComputedStyle(tick, '::before').width) / 2;
      const rect = button.getBoundingClientRect();
      return rect.left + rect.width / 2 - markCenter;
    });
    expect.soft(Math.abs(error)).toBeLessThanOrEqual(1);
  }
});
