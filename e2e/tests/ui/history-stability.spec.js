import { expect } from '@playwright/test';
import { test } from '../../fixtures/test-server.js';

test.use({ serverEnv: { YEAFT_LOCAL_RUN: 'true', SERVE_DIST: process.env.SERVE_DIST || 'false' } });

async function openHistory(page, mockAgent, count, reload = null) {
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
    if (reload?.waiting && request.type === 'yeaft_load_history' && request.limit !== 0) {
      reload.request = request;
      reload.reset = () => mockAgent.send({ type: 'yeaft_history_chunk', ...base, mode: 'recent',
        streamId: 'steady', revision: 2, messages: rows.slice(0, 4), oldestSeq: 1, latestSeq: 4, hasMore: false });
      reload.respond = () => mockAgent.send({ type: 'yeaft_history_chunk', ...base, mode: 'delta',
        streamId: 'steady', revision: 1, latestSeq: 60, messages: [] });
      return;
    }
    const send = (start, end, mode, hasMore = start > 0) => mockAgent.send({ type: 'yeaft_history_chunk', ...base, mode, streamId: 'steady', revision: 1,
      messages: rows.slice(start, end), oldestSeq: start + 1, latestSeq: 60, hasMore });
    // Zero complete turns: a frame limit split the last reply from its prompt.
    if (request.type === 'yeaft_load_history' && request.limit !== 0) send(60 - Math.max(1, count * 2), 60, 'recent');
    if (request.type === 'yeaft_load_more_history') pending.push((start, hasMore) => send(start, request.beforeSeq - 1, 'older', hasMore));
    if (request.type === 'yeaft_load_history_outline') mockAgent.send({ type: 'yeaft_history_outline', ...base, error: 'unavailable' });
  });
  mockAgent.send({ type: 'agent_capabilities_updated', capabilities: ['session_history_safe_delta', 'session_history_outline', 'workbench_session_routes', 'plaintext-ok'] });
  await page.waitForFunction(id => window.Pinia.useChatStore().hasAgentCapability(id, 'session_history_outline'), mockAgent.agentId);
  mockAgent.send({ type: 'yeaft_output', event: { type: 'session_list_updated', sessions: [
    { id: sessionId, name: sessionId, roster: ['omni'], defaultVpId: 'omni', workDir: '/tmp/test' },
  ] } });
  await page.locator('.sidebar-session-row').filter({ hasText: sessionId }).click();
  if (count) await expect(page.locator('.turn-rail-tick.is-current')).toHaveAttribute('aria-label', 'Prompt 30:');
  else await expect(page.locator('.markdown-body').filter({ hasText: 'Response 59 ' })).toBeVisible();
  return pending;
}

for (const width of [1280, 390]) {
  test(`reply-only first page does not rewrap when prompts arrive at ${width}px`, async ({ chatPage: page, mockAgent }) => {
    await page.setViewportSize({ width, height: 760 });
    if (width === 390) await page.locator('.yeaft-topbar-sidebar-toggle:visible, .header-sidebar-toggle:visible').first().click();
    const pending = await openHistory(page, mockAgent, 0);
    await expect.poll(() => pending.length).toBe(1);
    await expect(page.locator('.turn-rail')).toHaveCount(0);
    const reply = page.locator('.markdown-body').filter({ hasText: 'Response 59 ' });
    const before = await reply.boundingBox();
    pending[0](40);
    await expect(page.locator('.turn-rail-tick')).toHaveCount(10);
    const after = await reply.boundingBox();
    expect(after.width).toBe(before.width);
    expect(after.height).toBeCloseTo(before.height, 2); // Firefox fractional rect precision
    expect(Math.abs(after.y - before.y)).toBeLessThan(1); // scrollTop rounds to a CSS pixel
  });
}

test('late layout above the first viewport never pushes the tail away for a frame', async ({ chatPage: page, mockAgent }) => {
  await openHistory(page, mockAgent, 10);
  const gaps = await page.locator('.chat-container').evaluate(async el => {
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
    for (let i = 0; i < 6; i++) await frame();
    // Model an image gaining intrinsic height in the mounted overscan row.
    const previous = [...el.querySelectorAll('.virtual-transcript-item')].at(-2);
    previous.style.paddingBottom = '400px';
    const gaps = [];
    for (let i = 0; i < 6; i++) {
      await frame();
      gaps.push(Math.round(el.scrollHeight - el.scrollTop - el.clientHeight));
    }
    return [...new Set(gaps)];
  });
  expect(gaps).toEqual([0]);
});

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
  await expect(page.locator('.chat-container')).toHaveCSS('scrollbar-width', 'none');
  await page.getByRole('option', { name: 'Prompt 21:' }).click();
  await recordPrompt(page, 'Prompt 21:');
  // Trigger prefetch without moving the viewport by a physical wheel delta.
  await page.locator('.chat-container').evaluate(el => {
    // WebKit actually scrolls on an uncancelled synthetic wheel. Let the
    // component receive the input, then suppress only the native movement.
    el.addEventListener('wheel', event => event.preventDefault(), { once: true, passive: false });
    el.dispatchEvent(new WheelEvent('wheel', { deltaY: -1, bubbles: true, cancelable: true }));
  });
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
  pending[0](40);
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

test('cold history paints a single stable tail from the first frame', async ({ chatPage: page, mockAgent }) => {
  await page.evaluate(() => {
    const frames = [];
    function sample() {
      const chat = document.querySelector('.chat-container');
      const last = [...document.querySelectorAll('[data-rail-prompt]')].find(el => el.textContent.includes('Prompt 30:'));
      if (last || frames.length) frames.push([document.querySelectorAll('.turn-rail-tick').length,
        last ? Math.round(last.getBoundingClientRect().top) : null, chat && chat.scrollHeight - chat.scrollTop - chat.clientHeight]);
      requestAnimationFrame(sample);
    }
    window.framesSeen = frames;
    sample();
  });
  const pending = await openHistory(page, mockAgent, 1);
  await expect.poll(() => pending.length).toBe(1);
  await page.waitForFunction(() => window.framesSeen.some(f => f[0] === 1));
  pending[0](40);
  await expect(page.locator('.turn-rail-tick')).toHaveCount(10);
  await page.waitForFunction(() => window.framesSeen.filter(f => f[0] === 10).length >= 8);
  const frames = await page.evaluate(() => window.framesSeen);
  expect([...new Set(frames.map(f => f[0]))]).toEqual([1, 10]);
  expect([...new Set(frames.map(f => f[1]))]).toHaveLength(1);
  expect(frames.every(f => f[2] === 0)).toBe(true);
});

test.describe('touch turn navigation', () => {
  test.use({ hasTouch: true });

  test('phone marks hug the edge without stealing taps from the transcript', async ({ chatPage: page, mockAgent }, info) => {
    await openHistory(page, mockAgent, 30);
    const rail = page.locator('.turn-rail');
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 760 });
      await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, width === 320 ? 'light' : 'dark');
      await page.screenshot({ path: info.outputPath(`edge-${width}.png`), animations: 'disabled' });
      const layout = await rail.evaluate(nav => {
        const chat = nav.closest('.chat-container');
        const edge = chat.getBoundingClientRect().right;
        const text = chat.querySelector('.virtual-transcript').getBoundingClientRect();
        const tick = nav.querySelector('.is-current');
        const end = tick.getBoundingClientRect().right - parseFloat(getComputedStyle(tick).paddingRight);
        const track = nav.querySelector('.turn-rail-track');
        const left = nav.getBoundingClientRect().left;
        return { inset: edge - end, gutter: edge - text.right, gap: left - text.right,
          hit: (track?.getBoundingClientRect().left ?? edge) - left, overflow: chat.scrollWidth - chat.clientWidth };
      });
      expect.soft(layout.inset).toBeLessThanOrEqual(6);
      expect.soft(layout.gutter).toBeLessThanOrEqual(30);
      expect.soft(layout.gap).toBeGreaterThanOrEqual(0);
      expect.soft(layout.hit).toBeGreaterThanOrEqual(24);
      expect.soft(layout.overflow).toBe(0);
    }
    const target = rail.getByRole('option', { name: 'Prompt 28:' });
    await target.tap();
    await expect(target).toHaveAttribute('aria-current', 'step');
  });

  test('the current mark paints at full width and stays put through a short final page', async ({ chatPage: page, mockAgent }) => {
    await page.evaluate(() => {
      const frames = [];
      function sample() {
        const ticks = document.querySelectorAll('.turn-rail-tick');
        const current = document.querySelector('.turn-rail-tick.is-current');
        if (ticks.length || frames.length) frames.push([ticks.length, current?.ariaLabel,
          current && getComputedStyle(current, '::before').width, current?.getBoundingClientRect().top]);
        requestAnimationFrame(sample);
      }
      window.framesSeen = frames;
      sample();
    });
    const pending = await openHistory(page, mockAgent, 3);
    await expect.poll(() => pending.length).toBe(1);
    await page.waitForFunction(() => window.framesSeen.length >= 3);
    // End the history at 14 turns, before the rail reaches its 19-mark cap.
    pending[0](32, false);
    await expect(page.locator('.turn-rail-more')).toHaveCount(0);
    await expect(page.locator('.turn-rail-tick')).toHaveCount(14);
    await page.waitForFunction(() => window.framesSeen.filter(f => f[0] === 14).length >= 5);
    const frames = await page.evaluate(() => window.framesSeen);
    expect([...new Set(frames.map(f => f[0]))]).toEqual([3, 14]);
    expect(frames.every(([, name, width, top]) => name === 'Prompt 30:' && width === '21px' && top === frames[0][3])).toBe(true);
  });

  test('a held finger scrubs visible marks without panning; an immediate swipe still scrolls', async ({ chatPage: page, mockAgent, browserName }) => {
    test.skip(browserName !== 'chromium', 'Native touch injection uses CDP');
    await openHistory(page, mockAgent, 30);
    await page.setViewportSize({ width: 390, height: 760 });
    const list = page.locator('.turn-rail-list');
    const preview = page.locator('.turn-rail-preview');
    const option = n => list.getByRole('option', { name: `Prompt ${n}:` });
    await expect(option(30)).toBeInViewport();
    const top = () => list.evaluate(el => el.scrollTop);
    const initial = await top();
    const cdp = await page.context().newCDPSession(page);
    const send = async (type, n) => {
      const box = n && await option(n).boundingBox();
      await cdp.send('Input.dispatchTouchEvent', { type, touchPoints: box ? [{ x: box.x + 10, y: box.y + box.height / 2 }] : [] });
    };
    await send('touchStart', 23);
    await expect(preview).toContainText('Prompt 23:');
    await send('touchMove', 18);
    await expect(preview).toContainText('Prompt 18:');
    await send('touchMove', 27);
    await expect(preview).toContainText('Prompt 27:');
    expect(await top()).toBe(initial);
    await send('touchEnd');
    await expect(option(27)).toHaveCSS('height', '26px');
    await expect(option(30)).toHaveAttribute('aria-current', 'step');
    await expect(preview).toContainText('Prompt 27:');
    await option(27).tap();
    await expect(option(27)).toHaveAttribute('aria-current', 'step');
    await expect(preview).toHaveCount(0);
    const beforeSwipe = await top();
    await send('touchStart', 18);
    await send('touchMove', 25);
    await send('touchEnd');
    await expect.poll(top).toBeLessThan(beforeSwipe);
    await expect(preview).toHaveCount(0);
  });

  test('compact taps navigate; holding exposes large targets without committing', async ({ chatPage: page, mockAgent }) => {
    await openHistory(page, mockAgent, 10);
    await page.setViewportSize({ width: 360, height: 760 });
    const list = page.getByRole('listbox');
    const option = n => list.getByRole('option', { name: `Prompt ${n}:` });
    await expect(list).toHaveCSS('height', '120px');
    await option(26).tap();
    await expect(option(26)).toHaveAttribute('aria-current', 'step');
    await expect(page.locator('.msg-row.msg-flash')).toHaveCount(0);
    expect(mockAgent.messages('yeaft_load_history_outline')).toHaveLength(0);
    const touch = { pointerType: 'touch', isPrimary: true, pointerId: 7 };
    await option(28).dispatchEvent('pointerdown', touch);
    const preview = page.locator('.turn-rail-preview');
    await expect(preview).toContainText('Prompt 28:');
    const next = await option(24).boundingBox();
    // Touch moves keep targeting the originally pressed mark.
    await option(28).dispatchEvent('pointermove', { ...touch, clientY: next.y + next.height / 2 });
    await expect(preview).toContainText('Prompt 24:');
    await option(28).dispatchEvent('pointercancel', touch);
    await expect(preview).toHaveCount(0);
    await expect(option(26)).toHaveAttribute('aria-current', 'step');
    await option(28).dispatchEvent('pointerdown', touch);
    await expect(preview).toContainText('Prompt 28:');
    await option(28).dispatchEvent('pointerup', touch);
    await option(28).dispatchEvent('click', { detail: 1 });
    await expect(option(26)).toHaveAttribute('aria-current', 'step');
    await expect(option(28)).toHaveCSS('height', '26px');
    await option(28).tap();
    await expect(option(28)).toHaveAttribute('aria-current', 'step');
    await expect(list).toHaveCSS('height', '120px');
  });
});

for (const turns of [0, 1, 3]) {
  test(`F5 shows a scan-limited tail (${turns} prompts) before Agent validation`, async ({ chatPage: page, mockAgent }) => {
    const reload = {};
    const pending = await openHistory(page, mockAgent, turns === 3 ? 1 : turns, reload);
    await expect.poll(() => pending.length).toBe(1);
    // Even the one automatic older page may not reach ten prompts. In the
    // other cases refresh before that page is received.
    if (turns === 3) {
      pending[0](54);
      await expect(page.locator('.turn-rail-tick')).toHaveCount(3);
    }
    reload.waiting = true;
    await page.reload();
    await page.waitForFunction(id => window.Pinia?.useChatStore?.().agents.some(a => a.id === id), mockAgent.agentId);
    mockAgent.send({ type: 'yeaft_output', event: { type: 'session_list_updated', sessions: [
      { id: 'steady-history', name: 'steady-history', roster: ['omni'], defaultVpId: 'omni', workDir: '/tmp/test' },
    ] } });
    await expect.poll(() => reload.request?.type).toBe('yeaft_load_history');
    expect(reload.request).toMatchObject({ afterSeq: 60, streamId: 'steady', revision: 1 });
    const reply = page.locator('.markdown-body').filter({ hasText: 'Response 59 ' });
    await expect(reply).toBeVisible();
    await expect(page.locator('.turn-rail-tick')).toHaveCount(turns);
    const before = await reply.boundingBox();
    reload.respond();
    await expect.poll(() => pending.length).toBe(2);
    expect(mockAgent.messages('yeaft_load_more_history').at(-1).beforeSeq).toBe(turns ? 61 - 2 * turns : 60);
    pending[1](40);
    await expect(page.locator('.turn-rail-tick')).toHaveCount(10);
    const after = await reply.boundingBox();
    expect(after.width).toBe(before.width);
    expect(Math.abs(after.y - before.y)).toBeLessThan(1);
  });
}

test('F5 restores ten turns together before the delta arrives', async ({ chatPage: page, mockAgent }) => {
  const reload = {};
  const pending = await openHistory(page, mockAgent, 3, reload);
  await expect.poll(() => pending.length).toBe(1);
  pending[0](40);
  await expect(page.locator('.turn-rail-tick')).toHaveCount(10);
  // Age the payload, not the visit: commonly loaded Sessions have no fixed TTL.
  await page.evaluate(async () => {
    const db = await new Promise(resolve => {
      const request = indexedDB.open('yeaft-session-tails');
      request.onsuccess = () => resolve(request.result);
    });
    const tx = db.transaction('tails', 'readwrite');
    const table = tx.objectStore('tails');
    const cursor = table.openCursor();
    cursor.onsuccess = () => {
      const item = cursor.result;
      const day = 86400000;
      const old = Date.now() - 45 * day;
      const record = { payload: { ...item.value.payload, savedAt: old }, lastAccessed: Date.now() - 13 * day };
      item.update(record);
      for (let i = 0; i < 17; i++) table.put(record, ['other', 'a', `recent-${i}`]);
      table.put({ ...record, lastAccessed: Date.now() - 14 * day }, ['other', 'a', 'cold']);
    };
    await new Promise(resolve => { tx.oncomplete = resolve; });
    db.close();
  });
  reload.waiting = true;
  await page.addInitScript(() => {
    window.tailFrames = [];
    function sample() {
      const count = document.querySelectorAll('.turn-rail-tick').length;
      if (count || window.tailFrames.length) window.tailFrames.push(count);
      requestAnimationFrame(sample);
    }
    requestAnimationFrame(sample);
  });
  await page.reload();
  await page.waitForFunction(id => window.Pinia?.useChatStore?.().agents.some(a => a.id === id), mockAgent.agentId, { timeout: 5000 });
  mockAgent.send({ type: 'yeaft_output', event: { type: 'session_list_updated', sessions: [
    { id: 'steady-history', name: 'steady-history', roster: ['omni'], defaultVpId: 'omni', workDir: '/tmp/test' },
  ] } });
  await expect.poll(() => reload.request?.type).toBe('yeaft_load_history');
  expect(reload.request).toMatchObject({ afterSeq: 60, streamId: 'steady', revision: 1 });
  await expect(page.locator('.turn-rail-tick')).toHaveCount(10);
  await recordPrompt(page, 'Prompt 30:');
  reload.respond();
  await page.waitForFunction(() => !window.Pinia.useChatStore().yeaftLoadingMoreHistory);
  expect(await page.evaluate(() => window.stopProbe())).toEqual([0]);
  expect(pending).toHaveLength(1);
  expect(await page.evaluate(() => [...new Set(window.tailFrames)])).toEqual([10]);
  await expect.poll(() => page.evaluate(async () => {
    const db = await new Promise(resolve => {
      const request = indexedDB.open('yeaft-session-tails');
      request.onsuccess = () => resolve(request.result);
    });
    const request = db.transaction('tails').objectStore('tails').getAllKeys();
    db.close();
    return new Promise(resolve => { request.onsuccess = () => resolve(request.result.map(key => key[2]).sort()); });
  })).toEqual(['steady-history', ...Array.from({ length: 17 }, (_, i) => `recent-${i}`)].sort());
});

test('new tab restores the disk tail, replaces a deleted revision and purges it on logout', async ({ chatPage, mockAgent }) => {
  const reload = {};
  await openHistory(chatPage, mockAgent, 10, reload);
  const page = await chatPage.context().newPage();
  const url = chatPage.url();
  await chatPage.close();
  reload.waiting = true;
  await page.goto(url);
  await page.waitForFunction(id => window.Pinia?.useChatStore?.().agents.some(a => a.id === id), mockAgent.agentId);
  mockAgent.send({ type: 'yeaft_output', event: { type: 'session_list_updated', sessions: [
    { id: 'steady-history', name: 'steady-history', roster: ['omni'], defaultVpId: 'omni', workDir: '/tmp/test' },
  ] } });
  await expect.poll(() => reload.request?.afterSeq).toBe(60);
  await expect(page.locator('.turn-rail-tick')).toHaveCount(10);
  reload.reset();
  await expect(page.locator('.turn-rail-tick')).toHaveCount(2);
  await expect(page.getByText('Prompt 30:', { exact: true })).toHaveCount(0);
  const revisions = () => page.evaluate(async () => {
    const db = await new Promise(resolve => {
      const request = indexedDB.open('yeaft-session-tails');
      request.onsuccess = () => resolve(request.result);
    });
    const request = db.transaction('tails').objectStore('tails').getAll();
    db.close();
    return new Promise(resolve => { request.onsuccess = () => resolve(request.result.map(row => row.payload.revision)); });
  });
  await expect.poll(revisions).toEqual([2]);
  await page.evaluate(() => window.Pinia.useAuthStore().reset());
  await expect.poll(revisions).toEqual([]);
});
