import { expect } from '@playwright/test';
import { test } from '../../fixtures/test-server.js';

test.use({ serverEnv: { YEAFT_LOCAL_RUN: 'true', SERVE_DIST: process.env.SERVE_DIST || 'false' }, uiMode: null });

const agents = ['alpha', 'beta'].map(id => ({
  id, name: id === 'alpha' ? 'Alpha' : 'Beta', online: true, status: 'ready', version: '1.0.0', upgradeAvailable: '2.0.0',
  capabilities: ['remote_upgrade_safe', 'remote_upgrade_idle', 'session_auto_route'], workDir: '/fixture', conversations: [],
}));
const config = id => ({ providers: Array.from({ length: 3 }, (_, i) => ({
  name: `${id}-${i}`, baseUrl: 'https://provider.invalid', apiKey: 'fixture-only', protocol: 'openai-responses', models: ['gpt-5.4'],
})), primaryModel: `${id}-0/gpt-5.4`, availableModels: [{ id: `${id}-0/gpt-5.4`, label: 'gpt-5.4', provider: `${id}-0` }] });

async function openCosmos(page, serverUrl, theme = 'light') {
  const origin = new URL(serverUrl).origin;
  const host = new URL(serverUrl).host;
  const requests = [];
  let finishUpgrade;
  await page.route(/.*/, route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.addInitScript(theme => {
    localStorage.setItem('locale', 'en');
    localStorage.setItem('theme', theme);
  }, theme);
  await page.routeWebSocket(/.*/, route => {
    if (new URL(route.url()).host !== host) return route.close();
    const upstream = route.connectToServer();
    const reply = data => route.send(JSON.stringify(data));
    upstream.onMessage(raw => {
      const message = JSON.parse(String(raw));
      if (message.type === 'agent_list') reply({ ...message, agents });
      else route.send(raw);
    });
    route.onMessage(raw => {
      const request = JSON.parse(String(raw));
      if (request.type === 'get_llm_config') {
        reply({ type: 'llm_config', agentId: request.agentId, agentConfig: config(request.agentId) });
      } else if (request.type === 'update_llm_config') {
        requests.push(request);
        reply({ type: 'llm_config_updated', agentId: request.agentId, requestId: request.requestId, agentConfig: request.config });
      } else if (request.type === 'get_models_dev_registry') {
        reply({ type: 'models_dev_registry', registry: {} });
      } else if (request.type === 'list_directory') {
        reply({ ...request, type: 'directory_listing', dirPath: '/fixture', entries: [] });
      } else if (request.type === 'upgrade_agent_idle') {
        requests.push(request);
        finishUpgrade = () => reply({ type: 'upgrade_agent_ack', agentId: request.agentId, requestId: request.requestId, success: true, alreadyLatest: true, version: '1.0.0' });
      } else upstream.send(raw);
    });
  });
  await page.goto(serverUrl);
  await expect(page.locator('.cosmos-page')).toBeVisible();
  await page.waitForFunction(() => window.Pinia?.useChatStore?.().agents.length === 2);
  return { requests, finishUpgrade: () => finishUpgrade() };
}

const planetTag = (page, name) => page.locator('.cosmos-planet-tag').filter({ hasText: name });
const planet = tag => tag.locator('..').getAttribute('data-planet-id');
const palette = locator => locator.evaluate(el => getComputedStyle(el).getPropertyValue('--accent').trim());

function settingsFor(page) {
  return page.getByRole('dialog', { name: 'Agent settings' });
}

test('Composer LLM settings follow the selected planet and save to that Agent', async ({ page, serverUrl }, testInfo) => {
  const { requests } = await openCosmos(page, serverUrl);
  const alphaPlanet = await planet(planetTag(page, 'Alpha'));
  const betaPlanet = await planet(planetTag(page, 'Beta'));
  expect(alphaPlanet).not.toBe(betaPlanet);
  await planetTag(page, 'Beta').click();
  const composer = page.locator('.cosmos-quick-composer');
  await composer.locator('.cosmos-tune-trigger').click();
  await composer.locator('.cosmos-tune-config-link').click();
  const dialog = settingsFor(page);
  const surface = page.locator('.settings-overlay.cosmos-settings-surface');
  await expect(surface).toHaveAttribute('data-planet-theme', betaPlanet);
  const betaAccent = await palette(dialog);
  expect(betaAccent).toBe(await composer.evaluate(el => getComputedStyle(el).getPropertyValue('--p-accent').trim()));
  const picker = dialog.getByRole('combobox', { name: 'Agent', exact: true });
  await expect(picker).toContainText('Beta');
  const fields = dialog.locator('.llm-provider-card input[type="text"]').first();
  await expect(fields).toHaveValue('beta-0');
  await picker.click();
  const menu = page.locator('.agent-settings-agent-menu');
  await expect(menu).toHaveAttribute('data-planet-theme', betaPlanet);
  expect(await palette(menu)).toBe(betaAccent);
  await menu.getByRole('option', { name: /Alpha/ }).click();
  await expect(surface).toHaveAttribute('data-planet-theme', alphaPlanet);
  await expect(fields).toHaveValue('alpha-0');
  expect(await palette(dialog)).not.toBe(betaAccent);

  const protocol = dialog.locator('.llm-provider-card .sp-custom-select-trigger').first();
  await protocol.click();
  await expect(dialog.locator('.sp-custom-select-menu:visible')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog.locator('.sp-custom-select-menu:visible')).toHaveCount(0);
  await expect(dialog).toBeVisible();
  const catalog = dialog.getByRole('button', { name: 'Add from Catalog' });
  await catalog.click();
  const presets = page.getByRole('dialog', { name: 'Provider Catalog (models.dev)' });
  await expect(presets).toBeVisible();
  expect(await palette(presets)).toBe(await palette(dialog));
  await page.keyboard.press('Escape');
  await expect(presets).toHaveCount(0);
  await expect(catalog).toBeFocused();

  await page.setViewportSize({ width: 320, height: 600 });
  const save = dialog.getByRole('button', { name: 'Save Changes' });
  await expect(save).toBeInViewport({ ratio: 1 });
  for (const nav of await dialog.getByRole('navigation').getByRole('button').all()) {
    await expect(nav).toBeInViewport({ ratio: 1 });
  }
  await fields.fill('alpha-updated');
  await expect(save).toBeInViewport({ ratio: 1 });
  await save.click();
  await expect(dialog.getByText('Configuration saved')).toBeVisible();
  expect(requests).toContainEqual(expect.objectContaining({ type: 'update_llm_config', agentId: 'alpha' }));
  expect(requests.find(r => r.type === 'update_llm_config').config.providers[0].name).toBe('alpha-updated');
  await dialog.screenshot({ path: testInfo.outputPath('cosmos-planet-llm-320.png') });
});

test('System settings, Agent operations and teleported Session settings retain their own styling', async ({ page, serverUrl }, testInfo) => {
  const { requests, finishUpgrade } = await openCosmos(page, serverUrl, 'dark');
  const constants = page.getByRole('button', { name: 'Cosmic Constants' });
  await constants.click();
  await page.locator('.cosmos-cfg-settings').click();
  const global = page.locator('.settings-dialog');
  await expect(page.locator('.settings-overlay.cosmos-settings-surface')).toHaveAttribute('data-planet-theme', 'system');
  await expect(global.getByRole('heading', { name: 'General' })).toBeVisible();
  await global.getByRole('button', { name: 'Close settings' }).click();
  await expect(constants).toBeFocused();
  await constants.click();
  await expect(page.locator('.cosmos-cfg-item')).toHaveCount(2);
  await page.locator('.cosmos-cfg-agent-settings').click();
  const operation = settingsFor(page);
  await expect(operation).toBeVisible();
  const upgrade = operation.getByRole('button', { name: 'Upgrade', exact: true });
  await upgrade.click();
  const confirm = page.locator('.app-dialog-overlay');
  const activeTheme = await page.locator('.settings-overlay').getAttribute('data-planet-theme');
  await expect(confirm).toHaveAttribute('data-planet-theme', activeTheme);
  await confirm.getByRole('button', { name: 'Upgrade', exact: true }).click();
  await expect.poll(() => requests.filter(r => r.type === 'upgrade_agent_idle').map(r => r.agentId)).toEqual(['alpha']);
  await operation.getByRole('button', { name: 'Close' }).click();

  await page.evaluate(() => {
    const chat = window.Pinia.useChatStore();
    const sessionId = 'cosmos-settings-session';
    const name = 'Planetary settings fixture';
    window.Pinia.useSessionsStore().applySnapshotUpsert({ id: sessionId, agentId: 'beta', name, workDir: '/fixture', roster: [] }, 'beta');
    chat.applySessionCatalogSnapshot([{
      catalogKey: `yeaft:beta:${sessionId}`, runtimeProvider: 'yeaft', routeRef: { runtimeProvider: 'yeaft', agentId: 'beta', sessionId },
      title: name, workDir: '/fixture', availability: 'online', metadataUpdatedAt: new Date().toISOString(), sortRank: 0,
    }], { replace: true });
  });
  await planetTag(page, 'Beta').click();
  await page.locator('.cosmos-quick-open-btn').click();
  const drawer = page.locator('.cosmos-drawer');
  await drawer.locator('.cosmos-session-status-btn').click();
  await drawer.locator('.yeaft-session-status-announcement-card').click();
  const session = page.locator('.group-settings-overlay');
  const sessionPlanet = await drawer.getAttribute('data-planet-theme');
  await expect(session).toHaveAttribute('data-planet-theme', sessionPlanet);
  await session.getByRole('button', { name: 'Browse' }).click();
  const folder = page.locator('.workdir-picker.folder-picker-overlay');
  await expect(folder).toHaveAttribute('data-planet-theme', sessionPlanet);
  expect(await palette(folder)).toBe(await palette(session));
  await page.keyboard.press('Escape');
  await expect(folder).toHaveCount(0);
  await expect(session).toBeVisible();
  const browse = session.getByRole('button', { name: 'Browse' });
  await browse.focus();
  finishUpgrade();
  await expect(confirm).toContainText('already at the latest version');
  await page.keyboard.press('Escape');
  await expect(confirm).toHaveCount(0);
  await expect(browse).toBeFocused();
  await session.locator('.group-settings-modal').screenshot({ path: testInfo.outputPath('cosmos-session-settings.png') });
  await page.keyboard.press('Escape');
  await expect(session).toHaveCount(0);
  await expect(drawer).toBeVisible();
});
