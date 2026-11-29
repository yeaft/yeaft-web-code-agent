import { expect } from '@playwright/test';
import { test } from '../../fixtures/test-server.js';

test.use({ serverEnv: { YEAFT_LOCAL_RUN: 'true', SERVE_DIST: process.env.SERVE_DIST || 'false' }, uiMode: null });

async function openApp(page, serverUrl, { mode, locale, theme, view = 'yeaft' }) {
  await page.route('**/*', route => new URL(route.request().url()).origin === new URL(serverUrl).origin
    ? route.continue() : route.abort());
  await page.addInitScript(({ mode, locale, theme, view }) => {
    localStorage.setItem('yeaft-ui-mode', mode);
    localStorage.setItem('yeaft-preferred-conversation-view', view);
    localStorage.setItem('locale', locale);
    localStorage.setItem('theme', theme);
  }, { mode, locale, theme, view });
  await page.goto(serverUrl);
  await expect(page.locator(mode === 'cosmos' ? '.cosmos-page' : `.${view}-page`)).toBeVisible();
}

test.describe('phone settings', () => {
  test.use({ viewport: { width: 320, height: 568 }, isMobile: true, hasTouch: true });

  test('Classic Settings lists every category and returns to the list from long pages', async ({ page, serverUrl }, testInfo) => {
    await openApp(page, serverUrl, { mode: 'classic', locale: 'zh-CN', theme: 'light' });
    await page.locator('.yeaft-topbar-sidebar-toggle').tap();
    await page.locator('#session-sidebar .sidebar-nav-item').tap();
    const dialog = page.getByRole('dialog', { name: '设置', exact: true });
    const categories = dialog.getByRole('navigation', { name: '设置' });
    const entries = categories.getByRole('button');
    await expect(entries).toHaveText(['通用', '账号', '安全', 'Sandbox', 'Yeaft', '邀请', '仪表板']);
    for (const entry of await entries.all()) await expect(entry).toBeInViewport({ ratio: 1 });
    await expect(dialog.getByText('Agent 密钥', { exact: true })).not.toBeVisible();
    const security = categories.getByRole('button', { name: '安全', exact: true });
    await security.focus();
    await page.keyboard.press('Enter');
    await expect(dialog.getByRole('heading', { name: '安全' })).toBeVisible();
    await expect(categories).not.toBeVisible();
    const back = dialog.getByRole('button', { name: '返回全部设置' });
    await expect(back).toBeFocused();
    await dialog.locator('.settings-scroll').evaluate(el => { el.scrollTop = el.scrollHeight; });
    await expect(dialog.getByText('注销账户', { exact: true }).first()).toBeInViewport();
    await expect(back).toBeInViewport({ ratio: 1 });
    await page.keyboard.press('Enter');
    await expect(security).toBeFocused();
    await categories.getByRole('button', { name: '通用', exact: true }).tap();
    await expect(dialog.getByRole('button', { name: '主题' })).toBeInViewport();
    await back.tap();
    await dialog.screenshot({ path: testInfo.outputPath('classic-settings-index-light.png') });
    await dialog.getByRole('button', { name: '关闭设置' }).tap();
    await expect(dialog).toHaveCount(0);
  });

  test('Classic Chat connects directly to Security and keeps admin categories hidden for a Pro account', async ({ page, serverUrl }) => {
    await openApp(page, serverUrl, { mode: 'classic', locale: 'en', theme: 'light', view: 'chat' });
    // Simulate the missing-key state on the real welcome screen, then use the
    // same Settings panel as the sidebar entry. Role injection is UI-only.
    await page.route('**/api/user/agent-secret', route => route.fulfill({ json: { agentSecret: null } }));
    await page.reload();
    await page.getByRole('button', { name: 'Open Security settings' }).tap();
    const dialog = page.getByRole('dialog', { name: 'Settings', exact: true });
    await expect(dialog.getByRole('heading', { name: 'Security' })).toBeVisible();
    await page.evaluate(() => { window.Pinia.useAuthStore().role = 'pro'; });
    await dialog.getByRole('button', { name: 'Back to all settings' }).tap();
    await expect(dialog.getByRole('navigation').getByRole('button')).toHaveText(['General', 'Account', 'Security', 'Sandbox', 'Yeaft']);
    await dialog.getByRole('button', { name: 'Close settings' }).tap();
    await page.locator('.header-sidebar-toggle').tap();
    await page.locator('#session-sidebar .sidebar-nav-item').tap();
    await expect(dialog.getByRole('heading', { name: 'Settings' })).toBeVisible();
  });

  test('Cosmos Connect Agent keeps its shortcut and has a path to other settings without an Agent', async ({ page, serverUrl }, testInfo) => {
    await openApp(page, serverUrl, { mode: 'cosmos', locale: 'en', theme: 'dark' });
    const dialog = page.locator('.settings-dialog');
    const categories = dialog.locator('.settings-nav');
    await page.getByRole('button', { name: 'Connect Agent', exact: true }).tap();
    await expect(dialog.getByRole('heading', { name: 'Security' })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Back to all settings' })).toBeVisible();
    await expect(dialog.locator('.sp-cmd-group')).toBeVisible();
    await expect(categories).not.toBeVisible();
    await dialog.screenshot({ path: testInfo.outputPath('cosmos-security-dark.png') });
    await dialog.getByRole('button', { name: 'Back to all settings' }).tap();
    await categories.getByRole('button', { name: 'Account', exact: true }).tap();
    await expect(dialog.getByRole('heading', { name: 'Account' })).toBeVisible();
    await dialog.getByRole('button', { name: 'Close settings' }).tap();
    await expect(dialog).toHaveCount(0);

    const constantsTrigger = page.getByRole('button', { name: 'Cosmic Constants' });
    await constantsTrigger.tap();
    const constants = page.getByRole('dialog', { name: 'Cosmic Constants' });
    const settings = constants.getByRole('button', { name: 'Settings', exact: true });
    await expect(settings).toBeInViewport({ ratio: 1 });
    await settings.tap();
    await expect(categories).toBeVisible();
    await expect(dialog.getByRole('heading', { name: 'Security' })).not.toBeVisible();

    // Short, wide phones still get vertical navigation without losing the close action.
    await page.setViewportSize({ width: 667, height: 320 });
    const dashboard = categories.getByRole('button', { name: 'Dashboard', exact: true });
    await dashboard.scrollIntoViewIfNeeded();
    await expect(dashboard).toBeInViewport({ ratio: 1 });
    await expect(dialog.getByRole('button', { name: 'Close settings' })).toBeInViewport({ ratio: 1 });
    await dashboard.tap();
    await expect(dialog.getByRole('heading', { name: 'Dashboard', exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(constantsTrigger).toBeFocused();
    await expect(dialog).toHaveCount(0);
  });
});

test('desktop keeps the Settings sidebar and the Classic Yeaft default section', async ({ page, serverUrl }) => {
  await openApp(page, serverUrl, { mode: 'classic', locale: 'en', theme: 'dark' });
  await page.locator('#session-sidebar .sidebar-nav-item').click();
  const dialog = page.getByRole('dialog', { name: 'Settings', exact: true });
  const categories = dialog.getByRole('navigation', { name: 'Settings' });
  await expect(categories).toBeVisible();
  await page.keyboard.press('Control+f');
  await expect(dialog.getByRole('button', { name: 'Close settings' })).toBeFocused();
  await expect(dialog.getByRole('heading', { name: 'Yeaft', exact: true })).toBeVisible();
  await expect(dialog.getByRole('tab', { name: 'Search', exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Back to all settings' })).not.toBeVisible();
  await categories.getByRole('button', { name: 'General', exact: true }).click();
  await expect(dialog.getByRole('heading', { name: 'General', exact: true })).toBeVisible();
  await expect(categories).toBeVisible();
});
