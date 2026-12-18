import { expect } from '@playwright/test';
import { test } from '../../fixtures/test-server.js';

test.use({ serverEnv: { YEAFT_LOCAL_RUN: 'true', SERVE_DIST: process.env.SERVE_DIST || 'false' }, uiMode: null });

const safe = 'remote_upgrade_safe';
const idle = 'remote_upgrade_idle';
const agent = (id, name, overrides = {}) => ({
  id, name, online: true, status: 'ready', version: '1.0.0', upgradeAvailable: '2.0.0', capabilities: [safe, idle], conversations: [], ...overrides,
});

async function openCosmos(page, serverUrl, initialAgents, { legacyServer = false, classic = false, locale = 'en' } = {}) {
  const serverOrigin = new URL(serverUrl).origin;
  const socketHost = new URL(serverUrl).host;
  await page.route(/.*/, route => new URL(route.request().url()).origin === serverOrigin ? route.continue() : route.abort());
  await page.addInitScript(({ classic, locale }) => {
    localStorage.setItem('locale', locale);
    if (classic) localStorage.setItem('yeaft-ui-mode', 'classic');
  }, { classic, locale });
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
  await expect(page.locator(classic ? '.agent-dropdown-trigger' : '.cosmos-page')).toBeVisible();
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

const planetTag = (page, name) => page.locator('.cosmos-planet-tag').filter({ hasText: name });
const preview = (page) => page.locator('.cosmos-hover-card');
const singleUpgrade = (scope) => scope.getByRole('button', { name: 'Upgrade Agent', exact: true });
const bulkUpgrade = (scope) => scope.getByRole('button', { name: /^Upgrade (\d+ )?Agents?$/ });
const confirmUpgrade = (page) => page.locator('.app-dialog').getByRole('button', { name: 'Upgrade', exact: true });
const result = (page) => page.getByRole('dialog', { name: 'Agent upgrade result' });
const dismissResult = (page) => result(page).locator('.app-dialog-confirm').click();

test('Hovering a planet upgrades only its Agent and follows actual operation outcomes', async ({ page, serverUrl }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const alpha = agent('alpha', 'Alpha', { workDir: '/home/user/.yeaft/instances/server-2' });
  const beta = agent('beta', 'Beta');
  const wire = await openCosmos(page, serverUrl, [alpha, beta]);
  const tag = planetTag(page, 'Alpha');
  const planetTheme = await tag.locator('..').getAttribute('data-planet-id');
  const card = preview(page);
  const head = card.locator('.cosmos-hover-head');
  const single = singleUpgrade(head);
  await expect(single).toHaveCount(0);
  await tag.hover();
  await expect(card).toHaveAttribute('data-planet-theme', planetTheme);
  await expect(card).toContainText('Alpha');
  await expect(card.locator('.cosmos-hover-path')).toHaveCount(0);
  await expect(card).not.toContainText('instances/server-2');
  await expect(single).toBeInViewport({ ratio: 1 });
  const headerGeometry = await head.evaluate((el) => {
    const idRect = el.querySelector('.cosmos-hover-id').getBoundingClientRect();
    const btn = el.querySelector('.cosmos-upgrade-button');
    const btnRect = btn.getBoundingClientRect();
    const cs = getComputedStyle(btn);
    return {
      sameRow: Math.abs(idRect.top - btnRect.top) < 8 && btnRect.left >= idRect.right - 1,
      borders: [cs.borderTopWidth, cs.borderRightWidth, cs.borderBottomWidth, cs.borderLeftWidth],
    };
  });
  expect(headerGeometry.sameRow).toBe(true);
  expect(headerGeometry.borders).toEqual(['0px', '0px', '0px', '0px']);
  await card.screenshot({ path: testInfo.outputPath('cosmos-hover-card-upgrade.png') });

  await single.click();
  await expect(page.locator('.app-dialog')).toContainText('Upgrade Agent "Alpha"');
  await expect(page.locator('.app-dialog-overlay')).toHaveAttribute('data-planet-theme', planetTheme);
  await page.keyboard.press('Escape');
  await expect(single).toBeFocused();
  expect(wire.requests).toHaveLength(0);
  await planetTag(page, 'Beta').hover();
  await expect(card).toHaveAccessibleName('Beta');
  await tag.hover();
  await expect(card).toHaveAccessibleName('Alpha');

  await single.click();
  await confirmUpgrade(page).click();
  await expect.poll(() => wire.requests.length).toBe(1);
  await tag.hover();
  await expect(single).toBeDisabled();
  await expect(card.getByText('Upgrade in progress…')).toBeVisible();
  wire.ack(wire.requests[0], { version: '2.0.0' });
  await expect(single).toBeDisabled();
  wire.list([{ ...alpha, online: false }, beta]);
  await page.waitForFunction(() => !window.Pinia.useChatStore().agents[0]?.online);
  wire.list([{ ...alpha, version: '2.0.0', upgradeAvailable: null, upToDate: true }, beta]);
  await expect(result(page)).toContainText('Alpha completed the upgrade and reconnected');
  await expect(page.locator('.app-dialog-overlay')).toHaveAttribute('data-planet-theme', planetTheme);
  await dismissResult(page);
  await tag.hover();
  await expect(single).toHaveCount(0);
  const nextAlpha = { ...alpha, version: '2.0.0', upgradeAvailable: '3.0.0' };
  wire.list([nextAlpha, beta]);

  for (const [ack, text] of [
    [{ alreadyLatest: true, version: '2.0.0' }, 'already at the latest version'],
    [{ success: false, error: 'Mock upgrade rejected' }, 'Mock upgrade rejected'],
  ]) {
    await tag.hover();
    const index = wire.requests.length;
    await single.click();
    await confirmUpgrade(page).click();
    await expect.poll(() => wire.requests.length).toBe(index + 1);
    wire.ack(wire.requests[index], ack);
    await expect(result(page)).toContainText(text);
    await dismissResult(page);
  }

  await tag.hover();
  await single.click();
  await confirmUpgrade(page).click();
  await expect.poll(() => wire.requests.length).toBe(4);
  wire.ack(wire.requests[3], { version: '3.0.0' });
  wire.list([{ ...alpha, online: false }, beta]);
  await page.waitForFunction(() => !window.Pinia.useChatStore().agents[0]?.online);
  wire.list([nextAlpha, beta]);
  await expect(result(page)).toContainText('upgrade to 3.0.0 could not be confirmed');
  await dismissResult(page);

  await tag.hover();
  await single.click();
  // The runtime has activity even though this Session has no visible catalog row.
  await page.evaluate(() => {
    const chat = window.Pinia.useChatStore();
    chat.yeaftProcessingSessions = { ['alpha\u001fhidden-session']: true };
  });
  await confirmUpgrade(page).click();
  await expect(result(page)).toContainText('No upgrade requests were sent');
  await dismissResult(page);
  await tag.hover();
  await expect(single).toBeDisabled();
  await expect(card.getByText('Agent has a running session or is waiting for input.')).toBeVisible();
  expect(wire.requests.map(req => [req.agentId, req.type])).toEqual(Array(4).fill(['alpha', 'upgrade_agent_idle']));
});

test('Bulk includes unbound Agents, revalidates the confirmed snapshot, and summarizes mixed outcomes', async ({ page, serverUrl }) => {
  const eligible = Array.from({ length: 9 }, (_, i) => agent(`agent-${i}`, `Agent ${i}`));
  const excluded = [
    agent('busy', 'Busy', { status: 'busy' }),
    agent('container', 'Container', { capabilities: [safe, 'container_agent'] }),
    agent('win', 'C1', { platform: 'win32', capabilities: [safe] }),
    agent('current', 'Current', { version: '2.0.0', upgradeAvailable: null, upToDate: true }),
    agent('offline', 'Offline', { online: false }),
  ];
  const wire = await openCosmos(page, serverUrl, [...eligible, ...excluded]);
  await page.getByRole('button', { name: 'Cosmic Constants' }).click();
  const controls = page.locator('.cosmos-constants-popover');
  const bulk = bulkUpgrade(controls);
  await expect(bulk.locator('.cosmos-upgrade-label')).toHaveText('Upgrade');
  await expect(bulk.locator('.cosmos-upgrade-count')).toHaveText('9');
  await expect(page.locator('.cosmos-planet-tag').filter({ hasText: 'Agent 8' })).toHaveCount(0);
  await bulk.click();
  const confirmation = page.locator('.app-dialog-overlay');
  await expect(confirmation).toContainText('Upgrade the following 9 Agent(s)');
  await expect(confirmation).toHaveAttribute('data-planet-theme', 'system');
  await expect(confirmation).toContainText('Agent 8');
  await expect(confirmation).not.toContainText('• Current');
  await expect(confirmation).toContainText('• C1 — This Agent does not support idle-guarded upgrades');
  await expect(confirmation).toContainText('• Offline — Agent is offline.');
  // As confirmation stays open, one selected Agent leaves; an unselected Agent reconnects.
  const liveAgents = [...eligible.slice(1), ...excluded.slice(0, -1), { ...excluded.at(-1), online: true }];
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
  wire.list(liveAgents.map(item => item.id === firstId ? { ...item, version: '2.0.0', upgradeAvailable: null, upToDate: true } : item));
  await expect.poll(() => wire.requests.length).toBe(2);

  const secondId = wire.requests[1].agentId;
  wire.ack(wire.requests[1], { version: '2.0.0' });
  const afterFirst = liveAgents.map(item => item.id === firstId ? { ...item, version: '2.0.0', upgradeAvailable: null, upToDate: true } : item);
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



test('Classic hides current upgrades and still supports a Windows single-Agent update', async ({ page, serverUrl }) => {
  const c1 = agent('c1', 'C1', { platform: 'win32', capabilities: [safe], version: '1.0.836', upgradeAvailable: null, upToDate: true });
  const wire = await openCosmos(page, serverUrl, [c1], { classic: true });
  await page.locator('.agent-dropdown-trigger').click();
  const dropdown = page.locator('.agent-dropdown');
  const version = dropdown.locator('.agent-dropdown-version');
  await expect(dropdown.getByText('C1', { exact: true })).toBeVisible();
  await expect(version).toHaveText('v1.0.836');
  await expect(dropdown.getByRole('button', { name: 'Restart' })).toBeVisible();
  await expect(dropdown.locator('.agent-dropdown-upgrade-btn, .agent-dropdown-upgrade-all-option')).toHaveCount(0);
  wire.list([{ ...c1, upgradeAvailable: '1.0.837', upToDate: false }]);
  await expect(dropdown.getByRole('button', { name: 'Upgrade all' })).toBeVisible();
  const upgrade = dropdown.getByRole('button', { name: 'Update available: v1.0.837' });
  await expect(upgrade).toBeEnabled();
  await expect(version).toHaveText('v1.0.836');
  await upgrade.click();
  await page.locator('.app-dialog-confirm').click();
  await expect.poll(() => wire.requests.map(req => [req.agentId, req.type])).toEqual([['c1', 'upgrade_agent']]);

  wire.ack(wire.requests[0], { version: '1.0.837' });
  await page.waitForFunction(() => window.Pinia.useChatStore().agentOperations.c1?.upgrade?.acknowledged);
  await page.locator('.agent-dropdown-trigger').click();
  await expect(upgrade).toBeDisabled();
  await expect(dropdown.getByText('Upgrading', { exact: true })).toBeVisible();
  await expect(version).toHaveText('v1.0.836');

  wire.list([{ ...c1, version: '1.0.837' }]);
  await expect(version).toHaveText('v1.0.837');
  await expect(dropdown.locator('.agent-dropdown-upgrade-btn, .agent-dropdown-upgrade-all-option')).toHaveCount(0);
});
