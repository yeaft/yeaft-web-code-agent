import { expect } from '@playwright/test';
import { test } from '../../fixtures/test-server.js';
import { sessionTurnsFixture } from '../../helpers/session-turns.js';

test.use({ serverEnv: { SERVE_DIST: 'true', YEAFT_LOCAL_RUN: 'true' } });

test('tool stats preserve legacy totals and show skipped calls separately in date windows', async ({ chatPage: page, mockAgent }) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  let upgraded = false;
  mockAgent._messageHandlers.push(request => {
    if (request.type !== 'yeaft_fetch_tool_stats') return;
    mockAgent.send({ type: 'yeaft_tool_stats', _requestClientId: request._requestClientId,
      snapshot: { Bash: { callCount: 100, errorCount: 13, errorRate: 0.13, p50Ms: 900, p95Ms: 3000, avgMs: 950,
        ...(upgraded ? { skippedCount: 7, windows: {
          7: { callCount: 20, errorCount: 1, errorRate: 0.05, skippedCount: 3 },
          30: { callCount: 40, errorCount: 6, errorRate: 0.15, skippedCount: 7 },
        } } : {}),
      } }, registered: ['Bash', 'Grep'], unused: ['Grep'],
    });
  });

  const wire = await sessionTurnsFixture(page, mockAgent);
  const turn = await wire.send('Check my tools');
  wire.delta(turn, 'Tool diagnostic answer');
  wire.finish(turn);
  const answer = page.locator('.assistant-turn').filter({ hasText: 'Tool diagnostic answer' });
  await expect(answer).toBeVisible();
  await answer.hover();
  await answer.locator('.debug-turn-action-btn').click();
  const panel = page.locator('.yeaft-debug-panel');
  await panel.getByRole('tab', { name: 'Tool Stats' }).click();
  const stats = panel.getByRole('tabpanel');
  const period = stats.getByRole('combobox', { name: 'Period' });
  const bash = stats.getByRole('row').filter({ hasText: 'Bash' }).getByRole('cell');
  await expect(bash.nth(4)).toHaveText('13.0%');
  await expect(bash.nth(3)).toHaveText('–');
  await expect(period).toHaveCount(0);

  upgraded = true;
  await stats.getByRole('button', { name: 'Refresh' }).click();
  await expect(period).toHaveValue('lifetime');
  await expect(bash.nth(3)).toHaveText('7');
  await period.selectOption('7');
  await expect(bash).toHaveText(['Bash', '20', '1', '3', '5.0%']);
  await period.focus();
  await period.press('ArrowDown');
  await expect(bash).toHaveText(['Bash', '40', '6', '7', '15.0%']);

  await page.setViewportSize({ width: 320, height: 800 });
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'dark';
    window.Pinia.useChatStore().changeLocale('zh-CN');
  });
  await expect(stats.getByRole('columnheader', { name: /未执行|跳过/ })).toBeVisible();
  expect(await panel.evaluate(el => el.getBoundingClientRect().right <= innerWidth)).toBe(true);
});
