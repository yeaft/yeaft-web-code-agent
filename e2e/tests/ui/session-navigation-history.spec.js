import { expect } from '@playwright/test';
import { isolatedPreferencesTest as test } from '../../fixtures/test-server.js';

test.use({ serverEnv: { YEAFT_LOCAL_RUN: 'true', SERVE_DIST: 'false' }, uiMode: null });

const native = (agentId, sessionId, title) => ({
  catalogKey: `yeaft:${agentId}:${sessionId}`, title, availability: 'online', workDir: '/fixture',
  routeRef: { runtimeProvider: 'yeaft', agentId, sessionId }, runtimeProvider: 'yeaft',
});
const alpha = native('alpha', 'same', 'Alpha Session');
const beta = native('beta', 'same', 'Beta Session');
const middle = native('alpha', 'middle', 'Middle Session');
const branch = native('alpha', 'branch', 'Branch Session');
const cli = { ...beta, title: 'CLI Session', catalogKey: 'chat:cli', runtimeProvider: 'copilot',
  routeRef: { runtimeProvider: 'copilot', agentId: 'beta', sessionId: 'cli' } };
const capabilities = ['workbench_session_routes', 'file_editor', 'creation_workbench_files', 'session_history_safe_delta'];
const agents = [
  { id: 'alpha', name: 'Alpha', online: true, capabilities, conversations: [] },
  { id: 'beta', name: 'Beta', online: true, capabilities, conversations: [] }, // CLI is initially catalog-only
];

async function open(page, url, mode, bossTarget = mode === 'cosmos', historyRequests = null, deepHistory = false, onHistoryReply = null) {
  await page.setViewportSize({ width: 1280, height: 800 });
  const { origin, host } = new URL(url);
  await page.route(/.*/, route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.addInitScript(({ mode, bossTarget }) => {
    localStorage.setItem('locale', 'en');
    localStorage.setItem('yeaft-ui-mode', mode);
    localStorage.setItem('yeaft:user-shortcuts:v2:skip-auth', JSON.stringify({
      bindings: { closeWorkbench: 'Alt+W' }, bossKeyTargets: bossTarget ? [{ runtimeProvider: 'yeaft', agentId: 'alpha', sessionId: 'same' }] : [],
    }));
  }, { mode, bossTarget });
  let catalog = [alpha, beta, middle, branch, cli];
  let snapshot;
  let wire;
  let holdSnapshot = false;
  let held;
  let releaseDelta;
  await page.routeWebSocket(/.*/, route => {
    if (new URL(route.url()).host !== host) return route.close();
    wire = route;
    const upstream = route.connectToServer();
    const push = msg => route.send(JSON.stringify(msg));
    upstream.onMessage(raw => {
      const msg = JSON.parse(String(raw));
      if (msg.type === 'session_catalog_snapshot') {
        snapshot = msg;
        if (holdSnapshot) held = () => push({ ...msg, catalog });
        else push({ ...msg, catalog });
      } else if (msg.type === 'yeaft_session_hydrate_complete') {
        for (const agent of agents) {
          push({ type: 'yeaft_session_hydrate', requestId: msg.requestId, agentId: agent.id,
            sessions: [alpha, beta, middle, branch].filter(row => row.routeRef.agentId === agent.id)
              .map(row => ({ id: row.routeRef.sessionId, name: row.title, agentId: agent.id, workDir: row.workDir, defaultVpId: 'fixture-vp' })) });
        }
        push(msg);
      } else if (msg.type === 'agent_list') push({ ...msg, agents });
      else route.send(raw);
    });
    route.onMessage(raw => {
      const msg = JSON.parse(String(raw));
      if (deepHistory && ['yeaft_load_more_history', 'yeaft_load_history'].includes(msg.type) && msg.sessionId) {
        if (msg.limit === 0) return;
        historyRequests.push(msg);
        const { requestId, sessionId, agentId, beforeSeq } = msg;
        if (typeof deepHistory === 'function') {
          deepHistory(msg, chunk => push({ type: 'yeaft_history_chunk', requestId, agentId, sessionId,
            conversationId: `fixture-${agentId}`, mode: beforeSeq ? 'older' : 'recent', hasMore: true, ...chunk }));
          return;
        }
        const last = beforeSeq ? beforeSeq - 1 : 540;
        const first = beforeSeq ? Math.max(1, beforeSeq - msg.turns) : 41;
        const messages = Array.from({ length: last - first + 1 }, (_, index) => {
          const seq = first + index;
          return { id: `m${seq}`, seq, sessionId, userTurnId: `u${seq}`, role: 'user', content: `History #${seq}` };
        });
        push({ type: 'yeaft_history_chunk', requestId, agentId, sessionId, conversationId: `fixture-${agentId}`,
          mode: beforeSeq ? 'older' : 'recent', streamId: `stream-${agentId}`, revision: 1,
          messages, latestSeq: 540, oldestSeq: first, hasMore: first > 1 });
        return;
      }
      if (historyRequests && msg.type === 'yeaft_load_history' && msg.sessionId) {
        if (msg.limit === 0) return;
        historyRequests.push(msg);
        const { requestId, sessionId, agentId } = msg;
        const delta = Number.isFinite(msg.afterSeq);
        const start = msg.afterSeq ?? 0;
        const end = delta && agentId === 'beta' ? 62 : 60;
        const messages = Array.from({ length: end - start }, (_, index) => start + index).map(i => ({
          id: `m${i + 1}`, seq: i + 1, sessionId, userTurnId: `turn-${i >> 1}`, role: i % 2 ? 'assistant' : 'user',
          content: i % 2 ? Array.from({ length: 5 }, (_, j) => `${agentId}-${i}-${j} ${'Reading context. '.repeat(24)}`).join('\n\n') : `Question ${i}`,
        }));
        const reply = () => push({ type: 'yeaft_history_chunk', requestId, agentId, sessionId, conversationId: `fixture-${agentId}`,
          mode: delta ? 'delta' : 'recent',
          ...(sessionId === 'same' ? { streamId: `stream-${agentId}`, revision: 1 } : {}),
          messages, latestSeq: end, oldestSeq: 1, hasMore: false });
        if (onHistoryReply) onHistoryReply(reply);
        else if (delta && messages.length) releaseDelta = reply;
        else reply();
      } else if (msg.type === 'select_agent') {
        const agent = agents.find(agent => agent.id === msg.agentId);
        if (agent) push({ type: 'agent_selected', agentId: agent.id, agentName: agent.name, requestId: msg.requestId,
          workDir: '/fixture', capabilities, conversations: agent.conversations });
      } else if (historyRequests && msg.type === 'scheduled_task_notifications_read') {
        // There are no notification records for the synthetic Sessions.
        return;
      } else upstream.send(raw);
    });
  });
  await page.goto(url);
  await ready(page);
  return {
    async deliverDelta() {
      await expect.poll(() => !!releaseDelta).toBe(true);
      releaseDelta();
    },
    snapshot(rows) {
      catalog = rows;
      wire.send(JSON.stringify({ ...snapshot, catalog }));
    },
    reconnect() {
      holdSnapshot = true;
      wire.close({ code: 4000, reason: 'Fixture reconnect' });
    },
    async release() {
      await expect.poll(() => !!held).toBe(true);
      holdSnapshot = false;
      held();
      await ready(page);
    },
  };
}

const ready = page => page.waitForFunction(() => {
  const store = window.Pinia?.useChatStore?.();
  return store?._hasHandledAgentList && store?.sidebarSessionCatalogLoading === false;
});
const active = page => expect.poll(() => page.evaluate(() => window.Pinia.useChatStore().activeSessionRoute));
const sidebar = page => page.locator('.sidebar-navigation:visible');
const select = (page, row) => sidebar(page).getByRole('button', { name: new RegExp(row.title) }).click();

// Deliberately assert the visible UI as well as the exact route; duplicate native IDs cannot be equated.
test('Classic navigates across Agents and providers, skips a missing row, branches, and leaves Loading covered', async ({ page, serverUrl }) => {
  const wire = await open(page, serverUrl, 'classic');
  const rejected = await page.evaluate(row => {
    const store = window.Pinia.useChatStore();
    return [store.conversations.some(item => item.id === row.routeRef.sessionId),
      store.openCatalogSession({ ...row, routeRef: { ...row.routeRef, agentId: 'alpha' } }),
      store.openCatalogSession({ ...row, routeRef: { ...row.routeRef, runtimeProvider: 'claude-code' } })];
  }, cli);
  expect(rejected).toEqual([false, false, false]);
  for (const row of [alpha, beta, cli]) {
    await select(page, row);
    await active(page).toEqual(row.routeRef);
  }
  await expect(page.locator('.chat-page')).toBeVisible();
  wire.snapshot([alpha, middle, branch, cli]);
  await expect(sidebar(page).getByRole('button', { name: beta.title })).toHaveCount(0);
  await page.keyboard.press('Alt+W');
  await active(page).toEqual(alpha.routeRef);
  await expect(page.locator('.yeaft-page')).toBeVisible();
  await page.keyboard.press('Alt+E');
  await active(page).toEqual(cli.routeRef);
  await page.keyboard.press('Alt+W');
  await active(page).toEqual(alpha.routeRef);
  await select(page, branch);
  await page.keyboard.press('Alt+E');
  await active(page).toEqual(branch.routeRef);

  await page.keyboard.press('Alt+Q');
  const cover = page.locator('.boss-key-cover');
  await expect(cover.getByRole('main').getByRole('status')).toHaveText('Loading...');
  await page.evaluate(() => window.Pinia.useChatStore().markYeaftSessionUnread('middle', 'alpha'));
  for (const chord of ['Alt+W', 'Alt+E', 'Alt+R']) await page.keyboard.press(chord);
  await expect(cover).toBeVisible();
  await expect(page.locator('.yeaft-page, .chat-page, .cosmos-page')).toHaveCount(0);
  await cover.getByRole('button', { name: middle.title }).click();
  await active(page).toEqual(middle.routeRef);
  await page.keyboard.press('Alt+W');
  await active(page).toEqual(branch.routeRef);
});

test('scrolling up from the tail compensates a shrinking spacer only once even if the browser clamps scrollTop', async ({ page, serverUrl }) => {
  await open(page, serverUrl, 'classic');
  const result = await page.evaluate(async () => {
    const { default: Transcript } = await import('/components/VirtualTranscript.js');
    const el = document.body.appendChild(document.createElement('div'));
    el.style.cssText = 'position:fixed;inset:0;height:800px;overflow:auto;overflow-anchor:none';
    const transcript = Vue.ref();
    const items = Array.from({ length: 10 }, (_, i) => ({ id: `row${i}`, height: i === 9 ? 900 : 400 }));
    const app = Vue.createApp({ render: () => Vue.h(Transcript, {
      ref: transcript, items, itemGap: 0, initialAlign: 'end',
      estimateHeight: (row, index) => index === 7 ? 1500 : row.height,
    }, { default: ({ item }) => Vue.h('div', { style: { height: `${item.height}px` } }) }) });
    app.mount(el);
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
    for (let i = 0; i < 5; i++) await frame();
    transcript.value.setBottomFollowEnabled(false);
    const row = el.querySelector('[data-virtual-id="row8"]');
    const first = el.querySelector('.virtual-transcript-item').dataset.virtualId;
    el.scrollTop += row.getBoundingClientRect().top + 30;
    const offsets = [];
    for (let i = 0; i < 6; i++) {
      await frame();
      offsets.push(row.getBoundingClientRect().top);
    }
    const previous = row.previousElementSibling?.dataset.virtualId;
    app.unmount();
    el.remove();
    return { first, previous, offsets };
  });
  expect(result).toEqual({ first: 'row8', previous: 'row7', offsets: Array(6).fill(-30) });
});

test('scrolling beyond 500 turns retains both ends until budget eviction and reopens cold', async ({ page, serverUrl }) => {
  test.setTimeout(60_000);
  const requests = [];
  await open(page, serverUrl, 'classic', true, requests, true);
  await page.keyboard.press('Alt+Q');
  const list = page.locator('.virtual-transcript-scroller:visible');
  await expect(list.getByText('History #540', { exact: true })).toBeInViewport();
  await list.hover();
  const promptCount = id => page.evaluate(agentId => (window.Pinia.useChatStore().messagesMap[`fixture-${agentId}`] || [])
    .filter(row => row.sessionId === 'same' && row.type === 'user').length, id);
  // A single upward gesture may prefetch more than one page.
  await expect.poll(async () => {
    await page.mouse.wheel(0, -200000);
    return promptCount('alpha');
  }).toBe(540);
  const seqs = await page.evaluate(() => window.Pinia.useChatStore().messagesMap['fixture-alpha']
    .filter(row => row.sessionId === 'same' && row.type === 'user').map(row => row.seq));
  expect(seqs).toEqual(Array.from({ length: 540 }, (_, i) => i + 1));
  await page.mouse.wheel(0, -200000);
  await expect(list.getByText('History #1', { exact: true })).toBeInViewport();
  expect(requests.filter(msg => msg.beforeSeq).map(msg => msg.beforeSeq)).toEqual([41, 21]);
  await page.mouse.wheel(0, 200000);
  await expect(list.getByText('History #540', { exact: true })).toBeInViewport();
  await select(page, beta);
  await active(page).toEqual(beta.routeRef);
  await expect.poll(() => promptCount('beta')).toBe(500);
  await page.evaluate(async () => {
    const { enforceYeaftHistoryBudget } = await import('/stores/helpers/yeaft-history-cache.js');
    const store = window.Pinia.useChatStore();
    enforceYeaftHistoryBudget(store, { maxBytes: 1 });
  });
  expect(await promptCount('alpha')).toBe(0);
  expect(await promptCount('beta')).toBe(500);
  await page.keyboard.press('Alt+W');
  await active(page).toEqual(alpha.routeRef);
  await expect.poll(() => promptCount('alpha')).toBe(500);
  expect(requests.at(-1).agentId).toBe('alpha');
  expect(requests.at(-1).afterSeq).toBeUndefined();
});

for (const mode of ['classic', 'cosmos']) {
  test(`${mode} prioritizes manual refresh over background scrollback and stops automatic backfill`, async ({ page, serverUrl }) => {
    const requests = [];
    const replies = [];
    await open(page, serverUrl, mode, true, requests, (_request, send) => {
      replies.push((seq, content, { latestSeq = seq, hasMore = true, role = 'user' } = {}) => send({
        oldestSeq: seq, latestSeq, hasMore,
        messages: [{ id: `m${seq}`, seq, role, content, userTurnId: `u${seq}` }],
      }));
    });
    await page.keyboard.press('Alt+Q');
    await active(page).toEqual(alpha.routeRef);
    await expect.poll(() => replies.length).toBe(1);
    replies[0](50, 'Previously loaded');
    await expect.poll(() => replies.length).toBe(2);
    expect(requests[1]).toMatchObject({ type: 'yeaft_load_more_history', beforeSeq: 50 });
    const list = page.locator('.virtual-transcript-scroller:visible');
    await expect(list.getByText('Previously loaded')).toBeVisible();
    if (mode === 'classic') await select(page, alpha);
    else await page.getByRole('button', { name: 'Refresh messages', exact: true }).click();
    await expect.poll(() => replies.length).toBe(3);
    expect(requests[2]).toMatchObject({ type: 'yeaft_load_history', agentId: 'alpha', sessionId: 'same' });
    expect(requests[2].beforeSeq).toBeUndefined();
    expect(requests[2].requestId).not.toBe(requests[1].requestId);
    await expect(list.getByText('Previously loaded')).toBeVisible();

    replies[2](60, 'Fresh tail');
    await expect.poll(() => replies.length).toBe(4);
    expect(requests[3]).toMatchObject({ type: 'yeaft_load_more_history', beforeSeq: 60 });
    replies[1](40, 'Stale background result', { latestSeq: 50 });
    replies[3](55, 'Backfilled assistant', { latestSeq: 60, role: 'assistant' });
    await page.waitForFunction(() => {
      const state = window.Pinia.useChatStore().activeYeaftHistoryState;
      return state?.serverOldestFetchedSeq === 55 && !state.loading;
    });
    await expect(list.getByText('Fresh tail')).toBeVisible();
    const contents = await page.evaluate(() => window.Pinia.useChatStore().messagesMap['fixture-alpha'].map(row => row.content));
    expect(contents).toEqual(['Previously loaded', 'Backfilled assistant', 'Fresh tail']);
    expect(requests).toHaveLength(4);

    await list.locator('.load-more-hint').click();
    await expect.poll(() => replies.length).toBe(5);
    expect(requests[4]).toMatchObject({ type: 'yeaft_load_more_history', beforeSeq: 55 });
    replies[4](54, 'Manually loaded older prompt', { latestSeq: 60, hasMore: false });
    await expect(list.getByText('Manually loaded older prompt')).toBeVisible();
  });

  test(`${mode} keeps slow native history recoverable and cached messages readable`, async ({ page, serverUrl }) => {
    test.setTimeout(65_000);
    await page.clock.install();
    const requests = [];
    const replies = [];
    await open(page, serverUrl, mode, true, requests, false, reply => replies.push(reply));
    await page.keyboard.press('Alt+Q');
    await active(page).toEqual(alpha.routeRef);
    await expect.poll(() => replies.length).toBe(1);
    const slow = page.getByText('Still loading conversation history. This is taking longer than usual.');
    const alert = page.locator('.yeaft-history-load-error[role="alert"]');
    if (mode === 'cosmos') await page.clock.fastForward(16_000);
    // Classic crosses the old 15s deadline in wall-clock time.
    await expect(slow).toBeVisible({ timeout: 19_000 });
    await expect(alert).toHaveCount(0);
    if (mode === 'cosmos') {
      await page.clock.fastForward(44_000);
      await expect(alert).toContainText('Loading conversation history timed out.');
      await expect(alert.getByRole('button', { name: 'Retry loading' })).toBeVisible();
    }
    replies[0]();
    await expect(alert).toHaveCount(0);
    const list = page.locator('.virtual-transcript-scroller:visible');
    await expect(list.getByText(/^alpha-59-4/)).toBeInViewport();
    await list.hover();
    await page.mouse.wheel(0, -1800);
    await expect(list.getByText(/^alpha-59-4/)).not.toBeInViewport();
    const reading = () => list.evaluate(el => {
      const top = el.getBoundingClientRect().top;
      const p = [...el.querySelectorAll('.turn-text > p')].find(p => p.getBoundingClientRect().bottom > top + 24);
      return p && { id: p.textContent.split(' ')[0], offset: Math.round(p.getBoundingClientRect().top - top) };
    });
    await expect.poll(async () => (await reading())?.id).toMatch(/^alpha-/);
    const before = await reading();
    const refresh = () => page.evaluate(() => window.Pinia.useChatStore().reloadYeaftMessages());
    expect(await refresh()).toBe(true);
    await expect.poll(() => replies.length).toBe(2);
    await page.clock.fastForward(16_000);
    await expect(slow).toHaveCount(0);
    await expect(alert).toHaveCount(0);
    expect(await reading()).toEqual(before);
    await page.clock.fastForward(44_000);
    await expect(alert).toContainText('You can keep reading the messages already loaded.');
    expect((await reading()).id).toBe(before.id);
    replies[1]();
    await expect(alert).toHaveCount(0);
    expect((await reading()).id).toBe(before.id);

    expect(await refresh()).toBe(true);
    await expect.poll(() => replies.length).toBe(3);
    await page.clock.fastForward(60_000);
    await alert.getByRole('button', { name: 'Retry loading' }).click();
    await expect.poll(() => replies.length).toBe(4);
    expect(requests[3].requestId).not.toBe(requests[2].requestId);
    replies[2]();
    replies[3]();
    await page.waitForFunction(() => window.Pinia.useChatStore().activeYeaftHistoryState?.loading === false);
    await expect(alert).toHaveCount(0);
    expect((await reading()).id).toBe(before.id);
  });

  test(`${mode} Alt+R visits latest unread first across Agents and feeds Back`, async ({ page, serverUrl }) => {
    await open(page, serverUrl, mode, true);
    await page.keyboard.press('Alt+Q');
    await active(page).toEqual(alpha.routeRef);
    await page.evaluate(() => {
      const store = window.Pinia.useChatStore();
      store.markYeaftSessionUnread('same', 'beta');
      store.markYeaftSessionUnread('middle', 'alpha');
      store.markYeaftSessionUnread('same', 'beta');
      store.markYeaftSessionUnread('missing', 'beta');
    });
    for (const row of [beta, middle, middle]) {
      await page.keyboard.press('Alt+R');
      await active(page).toEqual(row.routeRef);
      if (mode === 'cosmos') await expect(page.locator('.cosmos-drawer-titles')).toContainText(row.title);
      else await expect(page.locator('.yeaft-page')).toBeVisible();
    }
    await page.keyboard.press('Alt+W');
    await active(page).toEqual(beta.routeRef);
  });

  test(`${mode} returns to the same paragraph without replaying cached history`, async ({ page, serverUrl }) => {
    const requests = [];
    const wire = await open(page, serverUrl, mode, true, requests);
    await page.keyboard.press('Alt+Q');
    await active(page).toEqual(alpha.routeRef);
    const list = page.locator('.virtual-transcript-scroller:visible');
    const latest = (agent, index = 59) => list.locator('.turn-text > p').filter({ hasText: `${agent}-${index}-4` });
    await expect(latest('alpha')).toBeInViewport();
    if (mode === 'classic') await select(page, beta);
    else {
      await page.keyboard.press('Control+k');
      await page.locator('.cosmos-history-drawer').getByRole('button', { name: new RegExp(beta.title) }).click();
    }
    await active(page).toEqual(beta.routeRef);
    await expect(latest('beta')).toBeInViewport();
    // Scroll into the overscan row. Mounting its unmeasured predecessor
    // must not move this row again once the requested scroll is complete.
    const drift = await list.evaluate(async el => {
      const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
      for (let i = 0; i < 5; i++) await frame();
      const row = el.querySelector('.virtual-transcript-item');
      const offset = () => row.getBoundingClientRect().top - el.getBoundingClientRect().top;
      el.dispatchEvent(new WheelEvent('wheel', { deltaY: -500, bubbles: true }));
      el.scrollTop += offset() + 80;
      const top = offset();
      for (let i = 0; i < 6; i++) await frame();
      return row.isConnected && row.previousElementSibling ? Math.abs(offset() - top) : Infinity;
    });
    expect(drift).toBeLessThan(3);
    await list.hover();
    await page.mouse.wheel(0, -3400);
    await expect(latest('beta')).not.toBeInViewport();
    const reading = () => list.evaluate(el => {
      const top = el.getBoundingClientRect().top;
      const p = Array.from(el.querySelectorAll('.turn-text > p')).find(p => p.getBoundingClientRect().bottom > top + 24);
      return p && { id: p.textContent.split(' ')[0], offset: Math.round(p.getBoundingClientRect().top - top) };
    });
    await expect.poll(async () => (await reading())?.id).toMatch(/^beta-/);
    const before = await reading();
    expect(requests.map(r => r.agentId)).toEqual(['alpha', 'beta']);
    await page.keyboard.press('Alt+Q');
    await active(page).toEqual(alpha.routeRef);
    await expect(latest('alpha')).toBeInViewport();
    // The first window itself must contain the saved paragraph. Checking only
    // the final DOM misses a complete mount and teardown of the latest replies.
    await page.evaluate(() => {
      window.firstWindow = new Promise(resolve => {
        const observer = new MutationObserver(records => {
          for (const record of records) for (const node of record.addedNodes) {
            if (node.nodeType !== 1) continue;
            const transcript = node.matches('.virtual-transcript') ? node : node.querySelector('.virtual-transcript');
            if (!transcript) continue;
            observer.disconnect();
            resolve([...transcript.querySelectorAll('.turn-text > p')].map(p => p.textContent.split(' ')[0]));
            return;
          }
        });
        observer.observe(document.body, { childList: true, subtree: true });
      });
    });
    await page.keyboard.press('Alt+W');
    await active(page).toEqual(beta.routeRef);
    expect(await page.evaluate(() => window.firstWindow)).toContain(before.id);
    await expect.poll(async () => (await reading())?.id).toBe(before.id);
    expect(Math.abs((await reading()).offset - before.offset)).toBeLessThan(4);
    await wire.deliverDelta();
    await page.waitForFunction(() => window.Pinia.useChatStore().activeYeaftHistoryState?.latestSeq === 62);
    expect((await reading()).id).toBe(before.id);
    await page.locator('.scroll-to-latest:visible').click();
    await expect(latest('beta', 61)).toBeInViewport();
    await page.keyboard.press('Alt+Q');
    await active(page).toEqual(alpha.routeRef);
    await page.keyboard.press('Alt+W');
    await expect(latest('beta', 61)).toBeInViewport();
    await expect.poll(() => requests.length).toBe(6);
    expect(requests.slice(0, 2).map(r => r.limit)).toEqual([10, 10]);
    expect(requests.slice(2).map(r => r.afterSeq)).toEqual([60, 60, 60, 62]);
    for (const request of requests.slice(2)) {
      expect(request).toMatchObject({ streamId: `stream-${request.agentId}`, revision: 1 });
      expect(request.limit).toBeUndefined();
    }
    if (mode === 'classic') {
      // Same Agent, no remount. A legacy Session without a version must
      // still refresh, as must an explicit click on the active Session.
      await select(page, alpha);
      await expect(latest('alpha')).toBeInViewport();
      await list.hover();
      await page.mouse.wheel(0, -3400);
      await expect(latest('alpha')).not.toBeInViewport();
      await expect.poll(async () => (await reading())?.id).toMatch(/^alpha-/);
      const anchor = await reading();
      await select(page, middle);
      await expect(latest('alpha')).toBeInViewport();
      await select(page, alpha);
      await expect.poll(async () => (await reading())?.id).toBe(anchor.id);
      await select(page, middle);
      await expect.poll(() => requests.filter(r => r.sessionId === 'middle').length).toBe(2);
      await page.waitForFunction(() => window.Pinia.useChatStore().activeYeaftHistoryState?.loading === false);
      await select(page, middle);
      await expect.poll(() => requests.filter(r => r.sessionId === 'middle').length).toBe(3);
      for (const request of requests.filter(r => r.sessionId === 'middle')) expect(request.limit).toBeGreaterThan(0);
      // A rolling downgrade can leave a valid-looking stream cursor in the browser.
      await page.evaluate(() => {
        const agent = window.Pinia.useChatStore().agents.find(row => row.id === 'alpha');
        agent.capabilities = agent.capabilities.filter(c => c !== 'session_history_safe_delta');
      });
      await select(page, alpha);
      await expect.poll(() => requests.at(-1)?.sessionId).toBe('same');
      expect(requests.at(-1).limit).toBeGreaterThan(0);
    }
  });

  test(`${mode} Alt+Q then Alt+W restores the source workbench`, async ({ page, serverUrl }) => {
    await open(page, serverUrl, mode, true);
    await page.keyboard.press('Alt+Q');
    await active(page).toEqual(alpha.routeRef);
    if (mode === 'classic') await select(page, beta);
    else {
      await page.keyboard.press('Control+k');
      await page.locator('.cosmos-history-drawer').getByRole('button', { name: new RegExp(beta.title) }).click();
    }
    await active(page).toEqual(beta.routeRef);
    const panel = page.locator('.workbench-panel.expanded');
    await page.evaluate(() => window.Pinia.useChatStore().openWorkbench());
    for (const id of ['files', 'creation']) {
      if (id === 'creation') await panel.locator('.workbench-add-wrap > button').click();
      await panel.locator(`[data-workbench-capability="${id}"]`).click();
      const tab = panel.locator(`[data-workbench-item-id="${id}"].active`);
      await expect(tab).toBeVisible();
      if (id === 'creation') await page.evaluate(() => window.Pinia.useChatStore().toggleWorkbenchMaximized());
      await page.keyboard.press('Alt+Q');
      await active(page).toEqual(alpha.routeRef);
      await expect(panel).toHaveCount(0);
      await page.keyboard.press('Alt+W');
      await active(page).toEqual(beta.routeRef);
      await expect(tab).toBeVisible();
      if (id === 'creation') await expect(panel).toHaveClass(/maximized/);
    }
  });

  test(`${mode} history keeps independent Files and Creation workbenches`, async ({ page, serverUrl }) => {
    await open(page, serverUrl, mode);
    if (mode === 'classic') {
      await select(page, alpha);
      await select(page, beta);
    } else {
      await page.keyboard.press('Alt+Q');
      await expect(page.locator('.cosmos-drawer-titles')).toContainText(alpha.title);
      await page.keyboard.press('Control+k');
      await page.locator('.cosmos-history-drawer').getByRole('button', { name: new RegExp(beta.title) }).click();
    }
    await active(page).toEqual(beta.routeRef);
    const panel = page.locator('.workbench-panel.expanded');
    const tab = id => panel.locator(`[data-workbench-item-id="${id}"].active`);
    await page.evaluate(() => window.Pinia.useChatStore().openWorkbench());
    await panel.locator('[data-workbench-capability="files"]').click();
    await expect(tab('files')).toBeVisible();
    await page.keyboard.press('Alt+W');
    await active(page).toEqual(alpha.routeRef);
    await expect(panel).toHaveCount(0);
    await page.evaluate(() => window.Pinia.useChatStore().openWorkbench());
    await panel.locator('[data-workbench-capability="creation"]').click();
    await expect(tab('creation')).toBeVisible();
    await page.keyboard.press('Alt+E');
    await active(page).toEqual(beta.routeRef);
    await expect(tab('files')).toBeVisible();
    await page.keyboard.press('Alt+W');
    await active(page).toEqual(alpha.routeRef);
    await expect(tab('creation')).toBeVisible();
    if (mode === 'classic') {
      await select(page, cli);
      await active(page).toEqual(cli.routeRef);
      await page.keyboard.press('Alt+W');
      await active(page).toEqual(alpha.routeRef);
      await expect(tab('creation')).toBeVisible();
    }
  });
}
