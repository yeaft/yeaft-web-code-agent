import { expect } from '@playwright/test';
import { test } from '../../fixtures/test-server.js';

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

async function configure(page, agent, title) {
  await settings(page).getByRole('combobox', { name: `Boss key Session for ${agent}` }).click();
  await page.locator('.modern-select-menu:visible').getByRole('option', { name: title }).click();
}

test('Boss key settings hide idle Agents, preserve their targets and reveal them after real message activity', async ({ page, serverUrl }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const old = session('old', 'quiet', 'Previously saved');
  const neverUsed = session('never', 'empty', 'Empty session');
  const wire = await open(page, serverUrl, {
    targets: [alpha.routeRef, old.routeRef, beta.routeRef],
    fixtureCatalog: [privateSession, alpha, beta, cli,
      { ...old, lastMessageAt: Date.now() - 6 * 24 * 60 * 60_000, metadataUpdatedAt: Date.now() },
      { ...neverUsed, lastMessageAt: null, createdAt: Date.now() }],
    extraAgents: [{ id: 'old', name: 'Old', online: true, conversations: [] },
      { id: 'never', name: 'Never used', online: true, conversations: [] }],
  });
  await page.locator('#session-sidebar .sidebar-nav-item').click();
  await settings(page).getByRole('button', { name: 'General', exact: true }).click();
  const chooser = agent => settings(page).getByRole('combobox', { name: `Boss key Session for ${agent}`, exact: true });
  await expect(chooser('Alpha')).toContainText(alpha.title);
  await expect(chooser('Beta')).toContainText(beta.title);
  await expect(chooser('Old')).toHaveCount(0);
  await expect(chooser('Never used')).toHaveCount(0);
  await settings(page).getByRole('button', { name: 'Move Beta up' }).click();
  await expect(settings(page).locator('.boss-key-agent').first()).toContainText('Beta');
  const saved = settings(page).locator('.boss-key-saved');
  await expect(saved.getByRole('button', { name: 'Move Old up' })).toHaveCount(0);
  await saved.locator('summary').click();
  await saved.getByRole('button', { name: 'Move Old up' }).click();
  await expect(saved.locator('li').first()).toContainText('Old');
  await saved.getByRole('button', { name: 'Move Old down' }).click();
  await saved.locator('summary').click();
  wire.push({ type: 'session_message_activity', agentId: 'old', sessionId: 'quiet', lastMessageAt: Date.now() });
  await expect(chooser('Old')).toContainText(old.title);
  await expect(settings(page).locator('.boss-key-agent').nth(1)).toContainText('Old');
  await expect(chooser('Never used')).toHaveCount(0);
});

test('Classic settings bind per Agent, reorder priority, and capture the remapped chord from another control', async ({ page, serverUrl }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const wire = await open(page, serverUrl);
  await sidebar(page).getByRole('button', { name: /Private working session/ }).click();
  await route(page).toEqual(privateSession.routeRef);
  await page.locator('#session-sidebar .sidebar-nav-item').click();
  await settings(page).getByRole('button', { name: 'General', exact: true }).click();
  await configure(page, 'Alpha', alpha.title);
  await configure(page, 'Beta', beta.title);
  await expect(settings(page).locator('.boss-key-rank')).toHaveText(['1.', '2.']);
  await settings(page).getByRole('button', { name: 'Move Beta up' }).click();
  await expect(settings(page).locator('.boss-key-agent').first()).toContainText('Beta');
  const recorder = page.locator('.user-shortcuts-record[aria-labelledby*="shortcut-label-bossKey"]');
  await expect(recorder).toHaveText('Alt+Q');
  await recorder.click();
  await page.keyboard.press('Alt+H');
  await expect(recorder).toHaveText('Alt+H');
  await page.keyboard.press('Alt+Q');
  await expect(settings(page)).toBeVisible();
  await settings(page).getByRole('combobox', { name: 'Boss key Session for Alpha' }).focus();
  await page.keyboard.press('Alt+H');
  await route(page).toEqual(beta.routeRef);
  await expect(settings(page)).toHaveCount(0);
  await expect(page.locator('.yeaft-page')).toBeVisible();
  await expect(cover(page)).toHaveCount(0);
  expect(wire.sent.some(frame => frame.type === 'yeaft_session_send' || frame.type === 'chat')).toBe(false);

  await page.reload();
  await waitForCatalog(page);
  await page.keyboard.press('Alt+H');
  await route(page).toEqual(beta.routeRef);
  wire.agents([{ ...agents[0] }, { ...agents[1], online: false }]);
  await page.waitForFunction(() => !window.Pinia.useChatStore().agents.find(agent => agent.id === 'beta').online);
  await page.keyboard.press('Alt+H');
  await route(page).toEqual(alpha.routeRef);
  await expect(page.locator('.yeaft-page')).toBeVisible();
});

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

test('Hotkey from cold Yeaft opens the chosen CLI session without resuming the previous CLI session', async ({ page, serverUrl }) => {
  const wire = await open(page, serverUrl, { targets: [cli.routeRef], previousCli: true });
  await expect(page.locator('.yeaft-page')).toBeVisible();
  expect(await page.evaluate(() => window.Pinia.useChatStore()._pendingChatRestoreConversationId)).toBe(oldCli.id);
  await page.keyboard.press('Alt+Q');
  await route(page).toEqual(cli.routeRef);
  await expect.poll(() => wire.sent.some(frame => frame.type === 'select_conversation' && frame.conversationId === 'cli')).toBe(true);
  expect(wire.sent.filter(frame => frame.conversationId === oldCli.id && ['resume_conversation', 'refresh_conversation'].includes(frame.type))).toEqual([]);
});

test('A native Create that finishes after the boss key updates inventory without taking focus', async ({ page, serverUrl }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const wire = await open(page, serverUrl, { targets: [alpha.routeRef], holdNativeCreate: true });
  await sidebar(page).getByRole('button', { name: /Private working session/ }).click();
  await route(page).toEqual(privateSession.routeRef);
  await sidebar(page).getByRole('button', { name: 'New chat', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'New session' });
  await dialog.getByPlaceholder('Session name (optional)').fill('Delayed native session');
  await dialog.getByRole('button', { name: 'Create', exact: true }).click();
  const request = () => wire.sent.find(frame => frame.type === 'yeaft_create_session');
  await expect.poll(() => !!request()).toBe(true);
  await page.keyboard.press('Alt+Q');
  await expect(dialog).toHaveCount(0);
  await route(page).toEqual(alpha.routeRef);

  const { agentId, requestId } = request();
  wire.push({ type: 'yeaft_output', agentId, event: { type: 'session_crud_result', op: 'create', requestId,
    ok: true, session: { id: 'delayed-native', name: 'Delayed native session', workDir: '/fixture' } } });
  await page.waitForFunction(agentId => !!window.Pinia.useSessionsStore().sessionById('delayed-native', agentId), agentId);
  await route(page).toEqual(alpha.routeRef);
});

test('Closing restore on an empty page keeps the restored session in the list without opening its history', async ({ page, serverUrl }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const diskSession = { id: 'disk', name: 'Session on disk', workDir: '/fixture', legacyImport: true };
  const wire = await open(page, serverUrl, { startEmpty: true, diskSession });
  await route(page).toBeNull();
  await sidebar(page).getByRole('button', { name: 'New chat', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'New session' });
  await dialog.locator('.workdir-input-group input').fill('/fixture');
  await dialog.getByRole('button', { name: /Session on disk/ }).click();
  const request = () => wire.sent.find(frame => frame.type === 'yeaft_restore_session');
  await expect.poll(() => !!request()).toBe(true);
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(dialog).toHaveCount(0);

  const { agentId, requestId } = request();
  const created = { ...diskSession, legacyImport: false };
  wire.push({ type: 'yeaft_output', agentId, event: { type: 'session_crud_result', op: 'restore', requestId, ok: true, session: created } });
  wire.push({ type: 'yeaft_output', agentId, event: { type: 'session_list_updated', sessions: [created] } });
  const row = session(agentId, created.id, created.name);
  wire.snapshot([row]);
  const pick = sidebar(page).getByRole('button', { name: /Session on disk/ });
  await expect(pick).toBeVisible();
  await route(page).toBeNull();
  await expect(page.getByText('Choose a Session from the sidebar.')).toBeVisible();
  expect(wire.sent.some(frame => frame.type === 'yeaft_load_history' && frame.sessionId === created.id)).toBe(false);
  await pick.click();
  await route(page).toEqual(row.routeRef);
});

test('First native Create opens the new session when the modal still owns navigation', async ({ page, serverUrl }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const wire = await open(page, serverUrl, { startEmpty: true, holdNativeCreate: true });
  await route(page).toBeNull();
  await sidebar(page).getByRole('button', { name: 'New chat', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'New session' });
  await dialog.getByPlaceholder('Session name (optional)').fill('First session');
  await dialog.getByRole('button', { name: 'Create', exact: true }).click();
  const request = () => wire.sent.find(frame => frame.type === 'yeaft_create_session');
  await expect.poll(() => !!request()).toBe(true);

  const { agentId, requestId } = request();
  const created = { id: 'first-native', name: 'First session', workDir: '/fixture' };
  // Inventory can reach the tab before the correlated receipt.
  wire.push({ type: 'yeaft_output', agentId, event: { type: 'session_list_updated', sessions: [created] } });
  await page.waitForFunction(agentId => !!window.Pinia.useSessionsStore().sessionById('first-native', agentId), agentId);
  await route(page).toBeNull();
  wire.push({ type: 'yeaft_output', agentId, event: { type: 'session_crud_result', op: 'create', requestId, ok: true, session: created } });
  await expect(dialog).toHaveCount(0);
  await route(page).toEqual({ agentId, sessionId: created.id, runtimeProvider: 'yeaft' });
});
