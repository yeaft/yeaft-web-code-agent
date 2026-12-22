import { expect } from '@playwright/test';
import { isolatedPreferencesTest as test } from '../../fixtures/test-server.js';

test.use({ serverEnv: { YEAFT_LOCAL_RUN: 'true', SERVE_DIST: process.env.BOSS_KEY_PRODUCTION || 'false' }, uiMode: null });

const session = (agentId, sessionId, title, runtimeProvider = 'yeaft') => ({
  catalogKey: runtimeProvider === 'yeaft' ? `yeaft:${agentId}:${sessionId}` : `chat:${sessionId}`,
  title, availability: 'online', workDir: '/fixture', runtimeProvider, lastMessageAt: Date.now(),
  routeRef: { runtimeProvider, agentId, sessionId },
});
const privateSession = session('alpha', 'source', 'Private working session');
const alpha = session('alpha', 'same', 'Alpha destination');
const beta = session('beta', 'same', 'Beta destination');
const cli = session('beta', 'cli', 'CLI conversation', 'copilot');
const oldCli = { id: 'old-cli', provider: 'claude-code', title: 'Previous CLI conversation', claudeSessionId: 'old-cli-provider-id', workDir: '/fixture' };
const agents = [
  { id: 'alpha', name: 'Alpha', online: true, conversations: [] },
  { id: 'beta', name: 'Beta', online: true, conversations: [{ id: 'cli', provider: 'copilot', title: cli.title, workDir: '/fixture' }] },
];

async function open(page, url, { mode = 'classic', targets, binding = 'Alt+Q', previousCli = false, startEmpty = false, fixtureCatalog = [privateSession, alpha, beta, cli], extraAgents = [], holdNativeCreate = false, diskSession = null } = {}) {
  const origin = new URL(url).origin;
  const host = new URL(url).host;
  const sent = [];
  let push;
  let snapshotRaw;
  let catalog = startEmpty ? [] : fixtureCatalog;
  let currentAgents = [...(previousCli ? [{ ...agents[0], conversations: [oldCli] }, agents[1]] : agents), ...extraAgents];
  await page.route(/.*/, route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.addInitScript(({ mode, targets, binding, previousCli, startEmpty }) => {
    localStorage.setItem('locale', 'en');
    if (!localStorage.getItem('yeaft-ui-mode')) localStorage.setItem('yeaft-ui-mode', mode);
    if (previousCli || startEmpty) localStorage.setItem('yeaft-preferred-conversation-view', 'yeaft');
    if (previousCli) {
      localStorage.setItem('lastViewedConversation', 'old-cli');
    }
    if (targets && !localStorage.getItem('yeaft:user-shortcuts:v2:skip-auth')) {
      localStorage.setItem('yeaft:user-shortcuts:v2:skip-auth', JSON.stringify({ bindings: { bossKey: binding }, bossKeyTargets: targets }));
    }
  }, { mode, targets, binding, previousCli, startEmpty });
  await page.routeWebSocket(/.*/, route => {
    if (new URL(route.url()).host !== host) return route.close();
    const upstream = route.connectToServer();
    push = msg => route.send(JSON.stringify(msg));
    upstream.onMessage(raw => {
      const msg = JSON.parse(String(raw));
      if (msg.type === 'session_catalog_snapshot') {
        snapshotRaw = msg;
        push({ ...msg, catalog });
      } else if (msg.type === 'agent_list') push({ ...msg, agents: currentAgents });
      else route.send(raw);
    });
    route.onMessage(raw => {
      const msg = JSON.parse(String(raw));
      sent.push(msg);
      if (msg.type === 'select_agent') {
        const agent = currentAgents.find(candidate => candidate.id === msg.agentId);
        if (agent) push({ type: 'agent_selected', agentId: agent.id, agentName: agent.name, requestId: msg.requestId,
          workDir: '/fixture', conversations: agent.conversations });
      } else if (diskSession && msg.type === 'yeaft_scan_workdir_sessions') {
        push({ type: 'yeaft_output', agentId: msg.agentId, event: { type: 'session_crud_result',
          op: 'scan_workdir', requestId: msg.requestId, ok: true, sessions: [diskSession] } });
      } else if (!(holdNativeCreate && msg.type === 'yeaft_create_session')
          && !(diskSession && msg.type === 'yeaft_restore_session')) upstream.send(raw);
    });
  });
  await page.goto(url);
  await waitForCatalog(page);
  return {
    sent,
    snapshot(rows) {
      catalog = rows;
      push({ ...snapshotRaw, catalog });
    },
    agents(next) {
      currentAgents = next;
      push({ type: 'agent_list', agents: currentAgents });
    },
    push: msg => push(msg),
  };
}

const waitForCatalog = page => page.waitForFunction(() => {
  const store = window.Pinia?.useChatStore?.();
  return store?._hasHandledAgentList && store?.sidebarSessionCatalogLoading === false;
});
const route = page => expect.poll(() => page.evaluate(() => window.Pinia.useChatStore().activeSessionRoute));
const sidebar = page => page.locator('.sidebar-navigation:visible');
const cover = page => page.locator('.boss-key-cover');
const settings = page => page.getByRole('dialog', { name: 'Settings', exact: true });

test('Miss hides the pane across repeat keys, late inventory and reload; only a Session row restores it', async ({ page, serverUrl }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const wire = await open(page, serverUrl, { targets: [alpha.routeRef, beta.routeRef] });
  await sidebar(page).getByRole('button', { name: /Private working session/ }).click();
  await route(page).toEqual(privateSession.routeRef);
  wire.snapshot([privateSession, cli]);
  await expect(sidebar(page).getByRole('button', { name: alpha.title })).toHaveCount(0);
  await page.keyboard.press('Alt+Q');
  await expect(cover(page).getByRole('main').getByRole('status')).toHaveText('Loading...');
  await expect(page.locator('.yeaft-page, .chat-page, .cosmos-page')).toHaveCount(0);
  wire.snapshot([privateSession, alpha, beta, cli]);
  await expect(cover(page).getByRole('button', { name: alpha.title })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Alt+Q');
  await expect(cover(page)).toBeVisible();
  await page.reload();
  await waitForCatalog(page);
  await expect(cover(page)).toBeVisible();
  await expect(page.locator('.yeaft-page, .chat-page, .cosmos-page')).toHaveCount(0);
  await cover(page).getByRole('button', { name: cli.title }).click();
  await route(page).toEqual(cli.routeRef);
  wire.push({ type: 'conversation_selected', conversationId: 'stale-ack' });
  wire.push({ type: 'conversation_resumed', agentId: 'alpha', conversationId: 'stale-resume',
    claudeSessionId: 'old-cli', provider: 'claude-code', workDir: '/fixture', requestId: 'old-start', requestCorrelated: true });
  await page.waitForFunction(() => window.Pinia.useChatStore().conversations.some(conv => conv.id === 'stale-resume'));
  await expect(cover(page)).toHaveCount(0);
  await route(page).toEqual(cli.routeRef);
});

test('Galaxy jumps between planets; the miss screen stays usable at 320px and returns to a planet drawer', async ({ page, serverUrl }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const wire = await open(page, serverUrl, { mode: 'cosmos', targets: [beta.routeRef] });
  await expect(page.locator('.cosmos-page')).toBeVisible();
  await page.getByRole('button', { name: 'Cosmic Constants' }).click();
  await page.locator('.cosmos-cfg-settings').click();
  await expect(settings(page).getByRole('combobox', { name: 'Boss key Session for Beta' })).toContainText(beta.title);
  await page.keyboard.press('Alt+Q');
  await expect(settings(page)).toHaveCount(0);
  await route(page).toEqual(beta.routeRef);
  await expect(page.locator('.cosmos-drawer-titles')).toContainText(beta.title);
  wire.snapshot([privateSession, alpha]);
  await page.waitForFunction(() => !window.Pinia.useChatStore().sidebarSessionCatalog.some(row => row.title === 'Beta destination'));
  await page.setViewportSize({ width: 320, height: 600 });
  await page.keyboard.press('Alt+Q');
  await expect(cover(page)).toHaveAttribute('data-planet-theme', 'system');
  await expect(cover(page).getByRole('main').getByRole('status')).toBeInViewport();
  await expect(cover(page).getByRole('button', { name: alpha.title })).toBeInViewport();
  expect(await cover(page).evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await cover(page).getByRole('button', { name: alpha.title }).press('Enter');
  await route(page).toEqual(alpha.routeRef);
  await expect(cover(page)).toHaveCount(0);
  await expect(page.locator('.cosmos-drawer-titles')).toContainText(alpha.title);
});

test('Account shortcuts migrate once and follow a second browser without overwriting newer edits', async ({ page, browser, serverUrl }) => {
  const api = `${serverUrl}/api/user/preferences`;
  const read = async () => (await (await page.request.get(api)).json()).shortcuts;
  await open(page, serverUrl, { targets: [beta.routeRef, alpha.routeRef], binding: 'Alt+Y' });
  await expect.poll(read).toMatchObject({ revision: 1, bindings: { bossKey: 'Alt+Y' }, bossKeyTargets: [beta.routeRef, alpha.routeRef] });
  const initial = await read();
  const other = await browser.newPage();
  try {
    await open(other, serverUrl, { mode: 'cosmos', targets: [alpha.routeRef] });
    await other.keyboard.press('Alt+Y');
    await route(other).toEqual(beta.routeRef);
    expect(await other.evaluate(() => document.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'e', code: 'KeyE', altKey: true, bubbles: true, cancelable: true,
    })))).toBe(false);
    await other.getByRole('button', { name: 'Cosmic Constants' }).click();
    await other.locator('.cosmos-cfg-settings').click();
    await settings(other).getByRole('button', { name: 'Clear Boss key Session for Alpha' }).click();
    await settings(other).getByRole('button', { name: 'Clear Boss key Session for Beta' }).click();
    await settings(other).locator('.user-shortcuts-record[aria-labelledby^="shortcut-label-bossKey"]').click();
    await other.keyboard.press('Alt+Z');
    await expect.poll(read).toMatchObject({ revision: 4, bindings: { bossKey: 'Alt+Z' }, bossKeyTargets: [] });
    expect((await page.request.get(api, { headers: { 'X-Preferences-Owner': 'someone-else' } })).status()).toBe(403);
    const write = shortcuts => page.request.patch(api, { data: { shortcuts } });
    expect((await write({ ...initial, revision: 2 })).status()).toBe(409);
    expect((await write({ ...initial, revision: 5, bossKeyTargets: [alpha.routeRef, alpha.routeRef] })).status()).toBe(400);
    const refreshed = page.waitForResponse(r => r.url() === api && r.request().method() === 'GET');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await refreshed;
    await page.keyboard.press('Alt+Z');
    await expect(cover(page)).toBeVisible();
    await expect(cover(other)).toHaveCount(0);
  } finally { await other.close(); }
});
