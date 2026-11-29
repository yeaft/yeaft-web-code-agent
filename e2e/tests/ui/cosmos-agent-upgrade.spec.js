import { expect } from '@playwright/test';
import { test } from '../../fixtures/test-server.js';

test.use({ serverEnv: { YEAFT_LOCAL_RUN: 'true', SERVE_DIST: process.env.SERVE_DIST || 'false' }, uiMode: null });

const safe = 'remote_upgrade_safe';
const idle = 'remote_upgrade_idle';
const agent = (id, name, overrides = {}) => ({
  id, name, online: true, status: 'ready', version: '1.0.0', capabilities: [safe, idle], conversations: [], ...overrides,
});

async function openCosmos(page, serverUrl, initialAgents, { legacyServer = false } = {}) {
  const serverOrigin = new URL(serverUrl).origin;
  const socketHost = new URL(serverUrl).host;
  await page.route(/.*/, route => new URL(route.request().url()).origin === serverOrigin ? route.continue() : route.abort());
  await page.addInitScript(() => localStorage.setItem('locale', 'en'));
  let agents = initialAgents;
  let send;
  const requests = [];
  await page.routeWebSocket(/.*/, route => {
    if (new URL(route.url()).host !== socketHost) return route.close();
    const server = route.connectToServer();
    send = data => route.send(JSON.stringify(data));
    server.onMessage(raw => {
      const msg = JSON.parse(String(raw));
      if (msg.type === 'auth_result' && legacyServer) {
        delete msg.idleAgentUpgradeProtocol;
        send(msg);
      } else if (msg.type === 'agent_list') send({ ...msg, agents });
      else route.send(raw);
    });
    route.onMessage(raw => {
      const msg = JSON.parse(String(raw));
      // Never forward an upgrade to the local fixture server or any Agent.
      if (msg.type === 'upgrade_agent' || msg.type === 'upgrade_agent_idle') requests.push(msg);
      else server.send(raw);
    });
  });
  await page.goto(serverUrl);
  await expect(page.locator('.cosmos-page')).toBeVisible();
  await page.waitForFunction(() => window.Pinia?.useChatStore?.()._hasHandledAgentList);
  return {
    requests,
    list(next) {
      agents = next;
      send({ type: 'agent_list', agents });
    },
    ack(req, overrides) {
      send({ type: 'upgrade_agent_ack', agentId: req.agentId, requestId: req.requestId, success: true, ...overrides });
    },
  };
}

const confirmUpgrade = (page) => page.getByRole('dialog').getByRole('button', { name: 'Upgrade', exact: true });
const result = (page) => page.getByRole('dialog', { name: 'Agent upgrade result' });
const dismissResult = (page) => result(page).locator('.app-dialog-confirm').click();

test('Planet composer and drawer confirm once, show pending, and report real single results', async ({ page, serverUrl }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  const alpha = agent('alpha', 'Alpha');
  const wire = await openCosmos(page, serverUrl, [alpha]);
  await page.locator('.cosmos-planet-tag').filter({ hasText: 'Alpha' }).click();
  const composer = page.locator('.cosmos-quick-composer');
  const single = composer.getByRole('button', { name: 'Upgrade Agent', exact: true });
  await expect(single).toBeInViewport();
  const planetTheme = await composer.getAttribute('data-planet-theme');
  await single.click();
  await expect(page.locator('.app-dialog')).toContainText('Upgrade Agent "Alpha"');
  await expect(page.locator('.app-dialog-overlay')).toHaveAttribute('data-planet-theme', planetTheme);
  await page.keyboard.press('Escape');
  await expect(single).toBeFocused();
  expect(wire.requests).toHaveLength(0);

  await single.click();
  await confirmUpgrade(page).click();
  await expect.poll(() => wire.requests.length).toBe(1);
  await expect(single).toBeDisabled();
  await expect(composer.getByText('Upgrade in progress…')).toBeVisible();
  await composer.locator('.cosmos-quick-open-btn').click();
  const drawer = page.locator('.cosmos-drawer');
  const drawerUpgrade = drawer.getByRole('button', { name: 'Upgrade Agent', exact: true });
  await expect(drawerUpgrade).toBeDisabled();
  wire.ack(wire.requests[0], { version: '2.0.0' });
  await expect(drawerUpgrade).toBeDisabled();
  wire.list([{ ...alpha, online: false }]);
  await page.waitForFunction(() => !window.Pinia.useChatStore().agents[0]?.online);
  wire.list([{ ...alpha, version: '2.0.0' }]);
  await expect(result(page)).toContainText('Alpha completed the upgrade and reconnected');
  await expect(page.locator('.app-dialog-overlay')).toHaveAttribute('data-planet-theme', planetTheme);
  await dismissResult(page);

  await drawerUpgrade.click();
  await confirmUpgrade(page).click();
  await expect.poll(() => wire.requests.length).toBe(2);
  wire.ack(wire.requests[1], { alreadyLatest: true, version: '2.0.0' });
  await expect(result(page)).toContainText('already at the latest version');
  await dismissResult(page);

  await drawerUpgrade.click();
  await confirmUpgrade(page).click();
  await expect.poll(() => wire.requests.length).toBe(3);
  wire.ack(wire.requests[2], { success: false, error: 'Mock upgrade rejected' });
  await expect(result(page)).toContainText('Mock upgrade rejected');
  await dismissResult(page);

  await drawerUpgrade.click();
  await confirmUpgrade(page).click();
  await expect.poll(() => wire.requests.length).toBe(4);
  wire.ack(wire.requests[3], { version: '3.0.0' });
  wire.list([{ ...alpha, online: false }]);
  await page.waitForFunction(() => !window.Pinia.useChatStore().agents[0]?.online);
  wire.list([{ ...alpha, version: '2.0.0' }]);
  await expect(result(page)).toContainText('upgrade to 3.0.0 could not be confirmed');
  await dismissResult(page);

  await drawerUpgrade.click();
  // The runtime has activity even though this Session has no visible catalog row.
  await page.evaluate(() => {
    const chat = window.Pinia.useChatStore();
    chat.yeaftProcessingSessions = { ['alpha\u001fhidden-session']: true };
  });
  await confirmUpgrade(page).click();
  await expect(result(page)).toContainText('No upgrade requests were sent');
  await dismissResult(page);
  await expect(drawerUpgrade).toBeDisabled();
  await expect(drawer.getByText('Agent has a running session or is waiting for input.')).toBeVisible();
  expect(wire.requests.map(req => [req.agentId, req.type === 'upgrade_agent_idle'])).toEqual(Array(4).fill(['alpha', true]));
});

test('Bulk includes unbound Agents, revalidates the confirmed snapshot, and summarizes mixed outcomes', async ({ page, serverUrl }) => {
  const eligible = Array.from({ length: 9 }, (_, i) => agent(`agent-${i}`, `Agent ${i}`));
  const excluded = [
    agent('busy', 'Busy', { status: 'busy' }),
    agent('container', 'Container', { capabilities: [safe, 'container_agent'] }),
    agent('legacy', 'Legacy', { capabilities: [safe] }),
    agent('offline', 'Offline', { online: false }),
  ];
  const wire = await openCosmos(page, serverUrl, [...eligible, ...excluded]);
  await page.getByRole('button', { name: 'Cosmic Constants' }).click();
  const controls = page.locator('.cosmos-constants-popover');
  const bulk = controls.getByRole('button', { name: /Upgrade Agents/ });
  await expect(bulk).toContainText('9');
  await expect(page.locator('.cosmos-planet-tag').filter({ hasText: 'Agent 8' })).toHaveCount(0);
  await bulk.click();
  const confirmation = page.locator('.app-dialog-overlay');
  await expect(confirmation).toContainText('Upgrade 9 eligible');
  await expect(confirmation).toHaveAttribute('data-planet-theme', 'system');
  await expect(confirmation).toContainText('Agent 8');
  await expect(confirmation).not.toContainText('• Offline');
  await expect(confirmation).not.toContainText('• Legacy');
  // As confirmation stays open, one selected Agent leaves; an unselected Agent reconnects.
  const liveAgents = [...eligible.slice(1), ...excluded.slice(0, -1), { ...excluded[3], online: true }];
  wire.list(liveAgents);
  await page.waitForFunction(() => window.Pinia.useChatStore().agents.some(a => a.id === 'offline' && a.online));
  await confirmUpgrade(page).click();
  await expect.poll(() => wire.requests.length).toBe(1);
  await expect(bulk).toBeDisabled();
  await expect(controls.getByText('Batch upgrade in progress…')).toBeVisible();

  wire.ack(wire.requests[0], { version: '2.0.0' });
  const firstId = wire.requests[0].agentId;
  // Acknowledged, but the next handoff must wait for actual completion.
  await page.waitForFunction(id => window.Pinia.useChatStore().agentOperations[id]?.upgrade?.acknowledged, firstId);
  expect(wire.requests).toHaveLength(1);
  wire.list(liveAgents.map(item => item.id === firstId ? { ...item, version: '2.0.0' } : item));
  await expect.poll(() => wire.requests.length).toBe(2);

  const secondId = wire.requests[1].agentId;
  wire.ack(wire.requests[1], { version: '2.0.0' });
  const afterFirst = liveAgents.map(item => item.id === firstId ? { ...item, version: '2.0.0' } : item);
  wire.list(afterFirst.filter(item => item.id !== secondId));
  await page.waitForFunction(id => !window.Pinia.useChatStore().agents.some(agent => agent.id === id), secondId);
  wire.list(afterFirst);

  for (let index = 2; index < 8; index += 1) {
    await expect.poll(() => wire.requests.length).toBe(index + 1);
    wire.ack(wire.requests[index], { alreadyLatest: true, version: '1.0.0' });
  }
  await expect(result(page)).toContainText('1 upgraded, 6 already current, 1 failed, 5 skipped');
  await expect(result(page)).toContainText('upgrade to 2.0.0 could not be confirmed');
  expect(wire.requests.map(req => req.agentId)).toEqual(eligible.slice(1).map(item => item.id));
  expect(wire.requests.every(req => req.type === 'upgrade_agent_idle' === true)).toBe(true);
  await expect(page.locator('.app-dialog-overlay')).toHaveAttribute('data-planet-theme', 'system');
  await dismissResult(page);
  await expect(bulk).toBeEnabled();
  expect(wire.requests).toHaveLength(8);
});


test('Never falls back to Classic against an older Server even if the Agent advertises support', async ({ page, serverUrl }) => {
  const wire = await openCosmos(page, serverUrl, [agent('alpha', 'Alpha')], { legacyServer: true });
  await page.getByRole('button', { name: 'Cosmic Constants' }).click();
  const controls = page.locator('.cosmos-constants-popover');
  await expect(controls.getByRole('button', { name: /Upgrade Agents/ })).toBeDisabled();
  await expect(controls.getByText('This Server does not support Cosmos upgrades yet.')).toBeVisible();
  await page.keyboard.press('Escape');
  await page.locator('.cosmos-planet-tag').filter({ hasText: 'Alpha' }).click();
  const composer = page.locator('.cosmos-quick-composer');
  await expect(composer.getByRole('button', { name: 'Upgrade Agent', exact: true })).toBeDisabled();
  await expect(composer.getByText('This Server does not support Cosmos upgrades yet.')).toBeVisible();
  expect(wire.requests).toHaveLength(0);
});
