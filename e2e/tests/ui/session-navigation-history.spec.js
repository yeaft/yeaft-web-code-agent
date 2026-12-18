import { expect } from '@playwright/test';
import { test } from '../../fixtures/test-server.js';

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
const capabilities = ['workbench_session_routes', 'file_editor', 'creation_workbench_files'];
const agents = [
  { id: 'alpha', name: 'Alpha', online: true, capabilities, conversations: [] },
  { id: 'beta', name: 'Beta', online: true, capabilities, conversations: [] }, // CLI is initially catalog-only
];

async function open(page, url, mode, bossTarget = mode === 'cosmos') {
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
      if (msg.type === 'select_agent') {
        const agent = agents.find(agent => agent.id === msg.agentId);
        if (agent) push({ type: 'agent_selected', agentId: agent.id, agentName: agent.name, requestId: msg.requestId,
          workDir: '/fixture', capabilities, conversations: agent.conversations });
      } else upstream.send(raw);
    });
  });
  await page.goto(url);
  await ready(page);
  return {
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
  for (const chord of ['Alt+W', 'Alt+E']) await page.keyboard.press(chord);
  await expect(cover).toBeVisible();
  await expect(page.locator('.yeaft-page, .chat-page, .cosmos-page')).toHaveCount(0);
  await cover.getByRole('button', { name: middle.title }).click();
  await active(page).toEqual(middle.routeRef);
  await page.keyboard.press('Alt+W');
  await active(page).toEqual(branch.routeRef);
});

for (const mode of ['classic', 'cosmos']) {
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
