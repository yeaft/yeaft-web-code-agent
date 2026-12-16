import { expect } from '@playwright/test';
import { test } from '../../fixtures/test-server.js';

test.use({ serverEnv: { YEAFT_LOCAL_RUN: 'true', SERVE_DIST: process.env.SERVE_DIST || 'false' }, uiMode: null });

async function openApp(page, serverUrl, { mode, locale, theme }) {
  let agents = ['alpha', 'beta'].map(id => ({
    id, name: id === 'alpha' ? 'Alpha' : 'Legacy', online: true, status: 'ready',
    capabilities: id === 'alpha' ? ['agent_rename'] : [], conversations: [], workDir: '/fixture',
  }));
  const requests = [];
  let send;
  const base = new URL(serverUrl);
  await page.route('**/*', route => new URL(route.request().url()).origin === base.origin ? route.continue() : route.abort());
  await page.addInitScript(({ mode, locale, theme }) => {
    localStorage.setItem('yeaft-ui-mode', mode);
    localStorage.setItem('yeaft-preferred-conversation-view', 'yeaft');
    localStorage.setItem('locale', locale);
    localStorage.setItem('theme', theme);
  }, { mode, locale, theme });
  await page.routeWebSocket(/.*/, route => {
    if (new URL(route.url()).host !== base.host) return route.close();
    const upstream = route.connectToServer();
    send = message => route.send(JSON.stringify(message));
    upstream.onMessage(raw => {
      const msg = JSON.parse(String(raw));
      if (msg.type === 'agent_list') send({ ...msg, agents });
      else route.send(raw);
    });
    route.onMessage(raw => {
      const msg = JSON.parse(String(raw));
      if (msg.type === 'rename_agent') requests.push(msg);
      else upstream.send(raw);
    });
  });
  await page.goto(serverUrl);
  await page.waitForFunction(() => window.Pinia?.useChatStore?.().agents.length === 2);
  return {
    requests,
    result: ({ agentId, requestId }, payload) => send({ type: 'rename_agent_result', agentId, requestId, ...payload }),
    publishName(agentId, name) {
      agents = agents.map(agent => agent.id === agentId ? { ...agent, name } : agent);
      send({ type: 'agent_list', agents });
    },
  };
}

test('Classic LLM settings rename the selected Agent, retaining the draft on compatible errors', async ({ page, serverUrl }) => {
  const wire = await openApp(page, serverUrl, { mode: 'classic', locale: 'en', theme: 'light' });
  await page.locator('.agent-dropdown-trigger:visible').click();
  await page.getByRole('button', { name: 'Agent settings', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Agent settings' });
  await dialog.getByRole('button', { name: 'LLM configuration' }).click();
  const rename = dialog.getByRole('button', { name: 'Rename', exact: true });
  const picker = dialog.getByRole('combobox', { name: 'Agent', exact: true });
  await rename.focus();
  await page.keyboard.press('Enter');
  const input = dialog.getByRole('textbox', { name: 'Agent name' });
  await expect(input).toBeFocused();
  await input.fill('.invalid');
  await input.press('Enter');
  await expect(input).toHaveAttribute('aria-invalid', 'true');
  await expect(dialog.locator('.agent-settings-rename [role="alert"]')).toContainText('Start with a letter or number');
  expect(wire.requests).toHaveLength(0);

  await input.fill('  新主机 9._-  ');
  await input.press('Enter');
  await expect.poll(() => wire.requests.length).toBe(1);
  expect(wire.requests[0]).toEqual({ type: 'rename_agent', agentId: 'alpha', name: '新主机 9._-', requestId: expect.any(String) });
  await expect(dialog.getByRole('button', { name: 'Saving...' })).toBeDisabled();
  wire.result(wire.requests[0], { success: false, error: 'NAME_CONFLICT' });
  await expect(dialog.locator('.agent-settings-rename [role="alert"]')).toHaveText('That name is already in use.');
  await expect(input).toHaveValue('  新主机 9._-  ');

  await input.press('Enter');
  await expect.poll(() => wire.requests.length).toBe(2);
  wire.result(wire.requests[1], { success: false, error: 'unexpected upstream detail' });
  await expect(dialog.locator('.agent-settings-rename [role="alert"]')).toHaveText('Could not rename the Agent. Try again.');

  await input.press('Enter');
  await expect.poll(() => wire.requests.length).toBe(3);
  wire.result(wire.requests[2], { success: true, name: '新主机 9._-' });
  await expect(rename).toBeFocused();
  await expect(dialog.getByText('Agent renamed.', { exact: true })).toBeVisible();
  await expect(picker).toContainText('Alpha');
  wire.publishName('alpha', '新主机 9._-');
  await expect(picker).toContainText('新主机 9._-');
});

test('Cosmos at 320px keeps the Chinese editor usable and fences results after Agent changes', async ({ page, serverUrl }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  const wire = await openApp(page, serverUrl, { mode: 'cosmos', locale: 'zh-CN', theme: 'dark' });
  await page.getByRole('button', { name: '宇宙常数调整' }).click();
  await page.getByRole('dialog', { name: '宇宙常数调整' }).getByRole('button', { name: 'Agent 设置', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Agent 设置' });
  const picker = dialog.getByRole('combobox', { name: 'Agent', exact: true });
  const rename = dialog.getByRole('button', { name: '重命名', exact: true });
  await expect(rename).toBeInViewport({ ratio: 1 });
  await rename.click();
  const input = dialog.getByRole('textbox', { name: 'Agent 名称' });
  await expect(input).toBeFocused();
  await expect(input).toBeInViewport({ ratio: 1 });
  await input.press('Escape');
  await expect(rename).toBeFocused();
  await expect(dialog).toBeVisible();
  await rename.press('Enter');
  await input.fill('x'.repeat(65));
  await input.press('Enter');
  await expect(dialog.locator('.agent-settings-rename [role="alert"]')).toContainText('名称须为 1–64 个字符');
  await expect(dialog.getByRole('button', { name: '保存', exact: true })).toBeInViewport({ ratio: 1 });
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await input.fill('新名称');
  await input.press('Enter');
  await expect.poll(() => wire.requests.length).toBe(1);
  await picker.click();
  await page.getByRole('option', { name: /Legacy/ }).click();
  await expect(rename).toHaveCount(0);
  await picker.click();
  await page.getByRole('option', { name: /Alpha/ }).click();
  await rename.click();
  await expect(input).toHaveValue('Alpha');
  wire.result(wire.requests[0], { success: false, error: 'UNSUPPORTED' });
  // A later frame proves the old result was processed before asserting it did
  // not put the newly opened editor into an error state.
  wire.publishName('alpha', '其他浏览器');
  await expect(picker).toContainText('其他浏览器');
  await expect(input).toHaveValue('Alpha');
  await expect(dialog.locator('.agent-settings-rename [role="alert"]')).toHaveCount(0);
});
