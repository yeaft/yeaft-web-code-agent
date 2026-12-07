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

test('The keyboard can open a planet preview, upgrade, and return focus', async ({ page, serverUrl }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  const wire = await openCosmos(page, serverUrl, [agent('alpha', 'Alpha'), agent('beta', 'Beta')]);
  const tag = planetTag(page, 'Alpha');
  const betaNode = planetTag(page, 'Beta').locator('..');
  const card = preview(page);
  const single = singleUpgrade(card);
  await tag.focus();
  await page.keyboard.press('Enter');
  await expect(card).toBeFocused();
  // Layout-driven pointerenter without pointermove must not steal keyboard focus.
  await betaNode.dispatchEvent('pointerenter', { pointerType: 'mouse', clientX: 100, clientY: 100 });
  await expect(card).toHaveAccessibleName('Alpha');
  await expect(card).toBeFocused();
  // A 1px motion across a boundary still switches the focused card.
  await page.mouse.move(99, 100);
  await betaNode.dispatchEvent('pointerenter', { pointerType: 'mouse', clientX: 100, clientY: 100 });
  await betaNode.dispatchEvent('pointermove', { bubbles: true, pointerType: 'mouse', clientX: 100, clientY: 100 });
  await expect(card).toHaveAccessibleName('Beta');
  await tag.focus();
  await page.keyboard.press('Enter');
  await expect(card).toBeFocused();
  await expect(card).toHaveAccessibleName('Alpha');
  await page.setViewportSize({ width: 900, height: 240 });
  await expect(card).toBeInViewport({ ratio: 1 });
  await page.keyboard.press('Tab');
  await expect(single).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(confirmUpgrade(page)).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(single).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(confirmUpgrade(page)).toBeFocused();
  await page.keyboard.press('Enter');
  await expect.poll(() => wire.requests.length).toBe(1);
  await expect(single).toBeDisabled();
  await expect(single).toBeFocused();
  // Re-activation while pending is a no-op; the focus target stays available.
  await page.keyboard.press('Enter');
  await expect(page.locator('.app-dialog')).toHaveCount(0);
  wire.ack(wire.requests[0], { alreadyLatest: true, version: '1.0.0' });
  await expect(result(page)).toContainText('already at the latest version');
  await page.keyboard.press('Escape');
  await expect(single).toBeFocused();

  // Successful single-Agent upgrade + reconnect removes the button; an empty preview
  // (no session rows) must fall back to the focusable hover card rather than body.
  await page.keyboard.press('Enter');
  await expect(confirmUpgrade(page)).toBeFocused();
  await page.keyboard.press('Enter');
  await expect.poll(() => wire.requests.length).toBe(2);
  await expect(single).toBeDisabled();
  await expect(single).toBeFocused();
  wire.ack(wire.requests[1], { version: '2.0.0' });
  wire.list([agent('alpha', 'Alpha', { version: '2.0.0', upgradeAvailable: null, upToDate: true }), agent('beta', 'Beta')]);
  await expect(result(page)).toContainText('Alpha completed the upgrade and reconnected');
  await page.keyboard.press('Escape');
  await expect(single).toHaveCount(0);
  await expect(card).toBeFocused();
  await page.waitForTimeout(400);
  await expect(card).toBeVisible();
  await expect(card).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(card).toHaveCount(0);
  await expect(tag).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(card).toBeFocused();
  await page.setViewportSize({ width: 650, height: 600 });
  await expect(card).toHaveCount(0);
  await page.setViewportSize({ width: 1280, height: 720 });
  await expect(card).toHaveCount(0);
  expect(wire.requests).toHaveLength(2);
});

test('One-Agent upgrade restores keyboard focus across real Server disconnect and reconnect', async ({ page, serverUrl }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  const wire = await openCosmos(page, serverUrl, [agent('alpha', 'Alpha')]);
  const tag = planetTag(page, 'Alpha');
  const card = preview(page);
  const single = singleUpgrade(card);
  const constantsBtn = page.getByRole('button', { name: 'Cosmic Constants' });

  // 1. Real Server disconnect removes Alpha from agent_list (empty array), unmounting the preview.
  await tag.focus();
  await page.keyboard.press('Enter');
  await expect(card).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(single).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(confirmUpgrade(page)).toBeFocused();
  await page.keyboard.press('Enter');
  await expect.poll(() => wire.requests.length).toBe(1);
  await expect(single).toBeDisabled();
  await expect(single).toBeFocused();
  wire.ack(wire.requests[0], { version: '2.0.0' });
  wire.list([]);
  await expect(card).toHaveCount(0);
  await expect(constantsBtn).toBeFocused();

  // Reconnect Alpha as current: dismissing the result returns focus to Alpha's planet tag.
  wire.list([agent('alpha', 'Alpha', { version: '2.0.0', upgradeAvailable: null, upToDate: true })]);
  await expect(result(page)).toContainText('Alpha completed the upgrade and reconnected');
  await page.keyboard.press('Escape');
  await expect(planetTag(page, 'Alpha')).toBeFocused();

  // 2. If another Agent inherits Alpha's planet when Alpha disconnects, Beta must not hijack focus.
  const beta = agent('beta', 'Beta');
  wire.list([agent('alpha', 'Alpha', { version: '2.0.0', upgradeAvailable: '3.0.0', upToDate: false }), beta]);
  await expect(planetTag(page, 'Alpha')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(card).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(single).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(confirmUpgrade(page)).toBeFocused();
  await page.keyboard.press('Enter');
  await expect.poll(() => wire.requests.length).toBe(2);
  wire.ack(wire.requests[1], { version: '3.0.0' });
  wire.list([beta]);
  await expect(card).toHaveCount(0);
  await expect(constantsBtn).toBeFocused();
  // Simulate timeout while Alpha is still absent: dismissing returns to Cosmic Constants, not Beta.
  await page.evaluate(() => window.Pinia.useChatStore().finishAgentOperation('alpha', 'upgrade', 'timeout'));
  await expect(result(page)).toContainText('before the timeout');
  await page.keyboard.press('Escape');
  await expect(constantsBtn).toBeFocused();
  expect(wire.requests).toHaveLength(2);
});

test.describe('compact touch layout', () => {
  test.use({ viewport: { width: 320, height: 720 }, hasTouch: true, isMobile: true });

  test('Conversation surfaces have no upgrade row; Agent operations and batch remain visible and tappable', async ({ page, serverUrl }, testInfo) => {
    const wire = await openCosmos(page, serverUrl, [agent('alpha', 'Alpha')]);
    await planetTag(page, 'Alpha').tap();
    const composer = page.locator('.cosmos-quick-composer');
    await expect(composer).toBeVisible();
    await expect(singleUpgrade(composer)).toHaveCount(0);
    await composer.locator('.cosmos-quick-open-btn').tap();
    const drawer = page.locator('.cosmos-drawer');
    await expect(drawer).toBeVisible();
    await expect(singleUpgrade(drawer)).toHaveCount(0);
    await drawer.getByRole('button', { name: 'Close panel', exact: true }).tap();
    await page.getByRole('button', { name: 'Cosmic Constants' }).tap();
    const constants = page.getByRole('dialog', { name: 'Cosmic Constants' });
    const bulk = bulkUpgrade(constants.locator('.cosmos-const-head'));
    await expect(bulk).toBeInViewport({ ratio: 1 });
    await expect(bulk.locator('.cosmos-upgrade-label')).toHaveText('Upgrade');
    await expect(bulk.locator('.cosmos-upgrade-count')).toHaveText('1');
    const headLayout = await constants.evaluate((el) => {
      const title = el.querySelector('.cosmos-const-title');
      const sym = el.querySelector('.cosmos-const-sym');
      const bulkBtn = el.querySelector('.cosmos-upgrade-icon-btn');
      const resetBtn = el.querySelector('.cosmos-const-reset-btn');
      const rTitle = title.getBoundingClientRect();
      const rSym = sym.getBoundingClientRect();
      const rBulk = bulkBtn.getBoundingClientRect();
      const rReset = resetBtn.getBoundingClientRect();
      const overlaps = (a, b) => a.left < b.right - 1 && a.right > b.left + 1 && a.top < b.bottom - 1 && a.bottom > b.top + 1;
      return {
        noHorizontalOverflow: el.scrollWidth <= el.clientWidth + 1,
        titleNotEllipsized: title.scrollWidth <= title.clientWidth + 1,
        titleSymNoOverlap: !overlaps(rTitle, rSym),
        bulkResetNoOverlap: !overlaps(rBulk, rReset),
      };
    });
    expect(headLayout).toEqual({
      noHorizontalOverflow: true,
      titleNotEllipsized: true,
      titleSymNoOverlap: true,
      bulkResetNoOverlap: true,
    });
    await constants.screenshot({ path: testInfo.outputPath('cosmos-constants-320-en.png') });
    await bulk.tap();
    await expect(page.locator('.app-dialog')).toContainText('Upgrade the following 1 Agent(s)');
    await page.locator('.app-dialog').getByRole('button', { name: 'Cancel', exact: true }).tap();
    await expect(page.locator('.app-dialog')).toHaveCount(0);
    await constants.getByRole('button', { name: 'Agent settings', exact: true }).tap();
    const operations = page.getByRole('dialog', { name: 'Agent settings' });
    await operations.getByRole('button', { name: 'Upgrade', exact: true }).tap();
    await expect(page.locator('.app-dialog')).toContainText('Upgrade Agent "Alpha"');
    await confirmUpgrade(page).tap();
    await expect.poll(() => wire.requests.map(req => [req.agentId, req.type])).toEqual([['alpha', 'upgrade_agent_idle']]);
    wire.ack(wire.requests[0], { alreadyLatest: true, version: '1.0.0' });
    await expect(result(page)).toContainText('already at the latest version');
  });

  test('zh-CN 320px header keeps visible localized upgrade cue without truncation or overflow', async ({ page, serverUrl }, testInfo) => {
    await openCosmos(page, serverUrl, [agent('alpha', 'Alpha')], { locale: 'zh-CN' });
    await page.getByRole('button', { name: '宇宙常数调整' }).tap();
    const constants = page.getByRole('dialog', { name: '宇宙常数调整' });
    const bulk = constants.locator('.cosmos-const-head').getByRole('button', { name: '升级 1 台 Agent', exact: true });
    await expect(bulk).toBeInViewport({ ratio: 1 });
    await expect(bulk.locator('.cosmos-upgrade-label')).toHaveText('升级');
    await expect(bulk.locator('.cosmos-upgrade-count')).toHaveText('1');
    const headLayout = await constants.evaluate((el) => {
      const title = el.querySelector('.cosmos-const-title');
      const sym = el.querySelector('.cosmos-const-sym');
      const bulkBtn = el.querySelector('.cosmos-upgrade-icon-btn');
      const resetBtn = el.querySelector('.cosmos-const-reset-btn');
      const rTitle = title.getBoundingClientRect();
      const rSym = sym.getBoundingClientRect();
      const rBulk = bulkBtn.getBoundingClientRect();
      const rReset = resetBtn.getBoundingClientRect();
      const overlaps = (a, b) => a.left < b.right - 1 && a.right > b.left + 1 && a.top < b.bottom - 1 && a.bottom > b.top + 1;
      return {
        noHorizontalOverflow: el.scrollWidth <= el.clientWidth + 1,
        titleNotEllipsized: title.scrollWidth <= title.clientWidth + 1,
        titleSymNoOverlap: !overlaps(rTitle, rSym),
        bulkResetNoOverlap: !overlaps(rBulk, rReset),
      };
    });
    expect(headLayout).toEqual({
      noHorizontalOverflow: true,
      titleNotEllipsized: true,
      titleSymNoOverlap: true,
      bulkResetNoOverlap: true,
    });
    await constants.screenshot({ path: testInfo.outputPath('cosmos-constants-320-zh.png') });
    await bulk.tap();
    await expect(page.locator('.app-dialog')).toContainText('将以下 1 台 Agent 逐台升级');
    await page.locator('.app-dialog').getByRole('button', { name: '取消', exact: true }).tap();
  });
});

test('Headers reflow cleanly at 200% text-only zoom without overlap or title truncation', async ({ page, serverUrl }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const longHost = 'prodwestusworkernode042longunbrokenlabel.internal';
  await openCosmos(page, serverUrl, [agent('alpha', longHost), agent('beta', 'Beta')]);
  const constantsBtn = page.getByRole('button', { name: 'Cosmic Constants' });
  await constantsBtn.click();
  const controls = page.locator('.cosmos-constants-popover');
  // Bind long unbroken hostname to Neptune (longest English planet name) to stress-test the hover card header.
  await controls.locator('.cosmos-binding-row', { hasText: longHost }).locator('select').selectOption('neptune');

  // Apply 200% text-only zoom (root font-size 200%, container px widths unchanged).
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });

  const constantsZoom = await controls.evaluate((el) => {
    const title = el.querySelector('.cosmos-const-title');
    const sym = el.querySelector('.cosmos-const-sym');
    const bulkBtn = el.querySelector('.cosmos-upgrade-icon-btn');
    const resetBtn = el.querySelector('.cosmos-const-reset-btn');
    const rTitle = title.getBoundingClientRect();
    const rSym = sym.getBoundingClientRect();
    const rBulk = bulkBtn.getBoundingClientRect();
    const rReset = resetBtn.getBoundingClientRect();
    const overlaps = (a, b) => a.left < b.right - 1 && a.right > b.left + 1 && a.top < b.bottom - 1 && a.bottom > b.top + 1;
    return {
      noHorizontalOverflow: el.scrollWidth <= el.clientWidth + 1,
      titleNotEllipsized: title.scrollWidth <= title.clientWidth + 1,
      symWrappedBelowTitle: rSym.top >= rTitle.bottom - 1,
      titleSymNoOverlap: !overlaps(rTitle, rSym),
      bulkResetNoOverlap: !overlaps(rBulk, rReset),
    };
  });
  expect(constantsZoom).toEqual({
    noHorizontalOverflow: true,
    titleNotEllipsized: true,
    symWrappedBelowTitle: true,
    titleSymNoOverlap: true,
    bulkResetNoOverlap: true,
  });
  await controls.screenshot({ path: testInfo.outputPath('cosmos-constants-zoom-200.png') });
  await page.keyboard.press('Escape');

  await planetTag(page, longHost).hover();
  const card = preview(page);
  await expect(card).toContainText('Neptune');
  await expect(card.locator('.cosmos-hover-name')).toHaveText(longHost);
  const hoverZoom = await card.evaluate((el) => {
    const id = el.querySelector('.cosmos-hover-id');
    const pip = el.querySelector('.cosmos-hover-id .cosmos-status-pip');
    const name = el.querySelector('.cosmos-hover-name');
    const planet = el.querySelector('.cosmos-hover-planet');
    const btn = el.querySelector('.cosmos-upgrade-inline-btn');
    const rCard = el.getBoundingClientRect();
    const rId = id.getBoundingClientRect();
    const rPip = pip.getBoundingClientRect();
    const rName = name.getBoundingClientRect();
    const rPlanet = planet.getBoundingClientRect();
    const rBtn = btn.getBoundingClientRect();
    const overlaps = (a, b) => a.left < b.right - 1 && a.right > b.left + 1 && a.top < b.bottom - 1 && a.bottom > b.top + 1;
    return {
      noHorizontalOverflow: el.scrollWidth <= el.clientWidth + 1,
      nameNotClipped: name.scrollWidth <= name.clientWidth + 1 && getComputedStyle(name).textOverflow !== 'ellipsis',
      nameInsideCard: rName.right <= rCard.right + 1,
      nameInlineWithPip: rName.top <= rPip.bottom + 1,
      btnWrappedBelowId: rBtn.top >= rId.bottom - 1,
      planetInsideCard: rPlanet.right <= rCard.right + 1,
      idBtnNoOverlap: !overlaps(rId, rBtn),
      planetBtnNoOverlap: !overlaps(rPlanet, rBtn),
    };
  });
  expect(hoverZoom).toEqual({
    noHorizontalOverflow: true,
    nameNotClipped: true,
    nameInsideCard: true,
    nameInlineWithPip: true,
    btnWrappedBelowId: true,
    planetInsideCard: true,
    idBtnNoOverlap: true,
    planetBtnNoOverlap: true,
  });
  await card.screenshot({ path: testInfo.outputPath('cosmos-hover-card-zoom-200.png') });
});

test('Keyboard batch upgrade retains focus for both single-Agent and multi-Agent batches', async ({ page, serverUrl }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  const alpha = agent('alpha', 'Alpha');
  const beta = agent('beta', 'Beta');
  const wire = await openCosmos(page, serverUrl, [alpha]);
  await page.getByRole('button', { name: 'Cosmic Constants' }).click();
  const controls = page.locator('.cosmos-constants-popover');
  const bulk = bulkUpgrade(controls);
  const reset = controls.locator('.cosmos-const-reset-btn');

  // 1. One-Agent batch: count drops to 0 during batchPending, opener stays focusable, then falls back to Reset on completion.
  await expect(bulk).toHaveAccessibleName('Upgrade 1 Agent');
  await bulk.focus();
  await page.keyboard.press('Enter');
  await expect(confirmUpgrade(page)).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(bulk).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(confirmUpgrade(page)).toBeFocused();
  await page.keyboard.press('Enter');
  await expect.poll(() => wire.requests.length).toBe(1);
  await expect(bulk).toBeDisabled();
  await expect(bulk).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('.app-dialog')).toHaveCount(0);
  wire.ack(wire.requests[0], { version: '2.0.0' });
  wire.list([{ ...alpha, online: false }]);
  await page.waitForFunction(() => !window.Pinia.useChatStore().agents[0]?.online);
  wire.list([{ ...alpha, version: '2.0.0', upgradeAvailable: null, upToDate: true }]);
  await expect(result(page)).toContainText('1 upgraded');
  await page.keyboard.press('Escape');
  await expect(bulk).toHaveCount(0);
  await expect(reset).toBeFocused();

  // 2. Multi-Agent batch leaving a nonzero eligible count: opener stays aria-disabled and focused while pending.
  const nextAlpha = { ...alpha, version: '2.0.0', upgradeAvailable: '3.0.0', upToDate: false };
  const nextBeta = { ...beta, version: '2.0.0', upgradeAvailable: '3.0.0', upToDate: false };
  wire.list([nextAlpha, nextBeta]);
  await expect(bulk).toHaveAccessibleName('Upgrade 2 Agents');
  await bulk.focus();
  await page.keyboard.press('Enter');
  await expect(confirmUpgrade(page)).toBeFocused();
  await page.keyboard.press('Enter');
  await expect.poll(() => wire.requests.length).toBe(2);
  await expect(bulk).toBeDisabled();
  await expect(bulk).toBeFocused();
  await expect(bulk.locator('.cosmos-upgrade-count')).toHaveText('1');
  await page.keyboard.press('Enter');
  await expect(page.locator('.app-dialog')).toHaveCount(0);
  wire.ack(wire.requests[1], { alreadyLatest: true, version: '2.0.0' });
  await expect.poll(() => wire.requests.length).toBe(3);
  wire.ack(wire.requests[2], { alreadyLatest: true, version: '2.0.0' });
  await expect(result(page)).toContainText('2 already current');
  await page.keyboard.press('Escape');
  await expect(bulk).toBeEnabled();
  await expect(bulk).toBeFocused();

  // 3. Stale-snapshot confirm immediately chains a result dialog; dismissing it must return focus to Bulk Upgrade.
  await page.keyboard.press('Enter');
  await expect(confirmUpgrade(page)).toBeFocused();
  wire.list([
    { ...nextAlpha, upgradeAvailable: '3.1.0' },
    { ...nextBeta, upgradeAvailable: '3.1.0' },
  ]);
  await page.waitForFunction(() => window.Pinia.useChatStore().agents[0]?.upgradeAvailable === '3.1.0');
  await page.keyboard.press('Enter');
  await expect(result(page)).toContainText('No upgrade requests were sent');
  await page.keyboard.press('Escape');
  await expect(bulk).toBeEnabled();
  await expect(bulk).toBeFocused();
  expect(wire.requests).toHaveLength(3);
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


test('Never falls back to Classic against an older Server even if the Agent advertises support', async ({ page, serverUrl }) => {
  const wire = await openCosmos(page, serverUrl, [agent('alpha', 'Alpha')], { legacyServer: true });
  await page.getByRole('button', { name: 'Cosmic Constants' }).click();
  const controls = page.locator('.cosmos-constants-popover');
  await expect(bulkUpgrade(controls)).toHaveCount(0);
  await expect(controls.getByText('This Server does not support Cosmos upgrades yet.')).toBeVisible();
  await page.keyboard.press('Escape');
  await planetTag(page, 'Alpha').hover();
  await expect(singleUpgrade(preview(page))).toBeDisabled();
  await expect(preview(page).getByText('This Server does not support Cosmos upgrades yet.')).toBeVisible();
  expect(wire.requests).toHaveLength(0);
});


test('Screenshot fleet has no upgrade controls when current; unknown is not a new release', async ({ page, serverUrl }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const current = { version: '1.0.836', upgradeAvailable: null, upToDate: true };
  const fleet = [agent('2', 'server-2', current), agent('1', 'server', current), agent('c1', 'C1', {
    ...current, platform: 'win32', capabilities: [safe],
  })];
  const wire = await openCosmos(page, serverUrl, fleet);
  const constants = page.getByRole('button', { name: 'Cosmic Constants' });
  const controls = page.locator('.cosmos-constants-popover');
  const bulk = bulkUpgrade(controls);
  await constants.click();
  await expect(controls).toBeVisible();
  await expect(bulk).toHaveCount(0);
  await page.keyboard.press('Escape');
  await planetTag(page, 'C1').hover();
  await expect(preview(page)).toHaveAccessibleName('C1');
  await expect(singleUpgrade(preview(page))).toHaveCount(0);
  await page.evaluate(() => { window.Pinia.useChatStore().wsVerifying = true; });
  await expect(singleUpgrade(preview(page))).toHaveCount(0);
  await page.evaluate(() => { window.Pinia.useChatStore().wsVerifying = false; });
  await constants.click();
  // A Windows-only update has no guarded batch, but the reason remains visible.
  wire.list([...fleet.slice(0, 2), { ...fleet[2], upgradeAvailable: '1.0.837', upToDate: false }]);
  await expect(controls.getByText('This Agent does not support idle-guarded upgrades.', { exact: false })).toBeVisible();
  await expect(bulk).toHaveCount(0);

  // Publishing a newer package updates the same connected browser.
  const newer = fleet.map(a => ({ ...a, upgradeAvailable: '1.0.837', upToDate: false }));
  wire.list(newer);
  await expect(bulkUpgrade(controls.locator('.cosmos-const-head'))).toBeVisible();
  await expect(bulk.locator('.cosmos-upgrade-label')).toHaveText('Upgrade');
  await expect(bulk.locator('.cosmos-upgrade-count')).toHaveText('2');
  const constantsLayout = await controls.evaluate((el) => {
    const title = el.querySelector('.cosmos-const-title');
    const sym = el.querySelector('.cosmos-const-sym');
    const bulkBtn = el.querySelector('.cosmos-const-head .cosmos-upgrade-icon-btn');
    const resetBtn = el.querySelector('.cosmos-const-reset-btn');
    const cfgItems = Array.from(el.querySelectorAll('.cosmos-cfg-item'));
    const sliders = el.querySelectorAll('.cosmos-const-slider');
    const lastSliderRect = sliders[sliders.length - 1].getBoundingClientRect();
    const firstCfgRect = cfgItems[0].getBoundingClientRect();
    const rTitle = title.getBoundingClientRect();
    const rSym = sym.getBoundingClientRect();
    const borderWidths = (node) => {
      const cs = getComputedStyle(node);
      return [cs.borderTopWidth, cs.borderRightWidth, cs.borderBottomWidth, cs.borderLeftWidth];
    };
    return {
      noHorizontalOverflow: el.scrollWidth <= el.clientWidth + 1,
      headerSameRow: Math.abs(rTitle.top - rSym.top) < 8 && rSym.left >= rTitle.right - 1,
      titleNotEllipsized: title.scrollWidth <= title.clientWidth + 1,
      bulkBorders: borderWidths(bulkBtn),
      resetBorders: borderWidths(resetBtn),
      cfgCount: cfgItems.length,
      cfgLabels: cfgItems.map((item) => item.textContent.replace('›', '').trim()),
      cfgBorders: cfgItems.map(borderWidths),
      cfgBelowSliders: firstCfgRect.top >= lastSliderRect.bottom,
    };
  });
  expect(constantsLayout.noHorizontalOverflow).toBe(true);
  expect(constantsLayout.headerSameRow).toBe(true);
  expect(constantsLayout.titleNotEllipsized).toBe(true);
  expect(constantsLayout.bulkBorders).toEqual(['0px', '0px', '0px', '0px']);
  expect(constantsLayout.resetBorders).toEqual(['0px', '0px', '0px', '0px']);
  expect(constantsLayout.cfgCount).toBe(2);
  expect(constantsLayout.cfgLabels).toEqual(['Settings', 'Agent settings']);
  expect(constantsLayout.cfgBorders).toEqual([['0px', '0px', '0px', '0px'], ['0px', '0px', '0px', '0px']]);
  expect(constantsLayout.cfgBelowSliders).toBe(true);
  await controls.screenshot({ path: testInfo.outputPath('cosmos-constants-upgrade.png') });
  await controls.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await controls.screenshot({ path: testInfo.outputPath('cosmos-constants-bottom.png') });
  await bulk.click();
  await expect(page.locator('.app-dialog')).toContainText('C1 — This Agent does not support idle-guarded upgrades');
  await page.locator('.app-dialog').screenshot({ path: testInfo.outputPath('cosmos-upgrade-confirm.png') });
  // Registry failure (or any stale confirmation) cannot start the batch.
  wire.list(fleet.map(a => ({ ...a, upToDate: false })));
  await expect(bulk).toHaveCount(0);
  await confirmUpgrade(page).click();
  await expect(result(page)).toContainText('No upgrade requests were sent');
  await dismissResult(page);
  expect(wire.requests).toHaveLength(0);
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
