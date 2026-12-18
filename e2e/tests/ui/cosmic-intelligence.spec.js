import { test } from '../../fixtures/test-server.js';
import { expect } from '@playwright/test';

test.use({ serverEnv: { YEAFT_LOCAL_RUN: 'true', SERVE_DIST: 'false', TEST_DB_PATH: ':memory:' }, uiMode: null });

test('opens an alert from outside News, follows evidence across the graph and manages the subscription', async ({ page, serverUrl }) => {
  test.setTimeout(80000);
  const errors = [], generated = [];
  page.on('pageerror', err => errors.push(err.message));
  const events = ['Falling compute prices', 'Expansion of cloud facilities'].map((title, i) => ({
    id: 'news-' + i, title, source: 'News desk', sourceCount: 2, summary: 'A report on capacity.', domain: 'ai', publishedAt: Date.now() - 15000,
  }));
  const eventIds = events.map(e => e.id);
  const issue = { id: 'one', date: '2026-12-18', period: 'day', alert: true, read: false, reviewed: true,
    headline: 'A shift in demand', overview: 'Demand is changing.', createdAt: Date.now(), events,
    highlights: [{ text: 'Costs fell.', eventIds: [eventIds[0]] }], updates: [],
    insights: [{ title: 'The hidden link', analysis: 'More calls per task?', alternative: 'Prior orders', impact: 'Watch capacity', eventIds }],
    outlooks: [{ claim: 'Demand could rise', reason: 'Cheaper calls', horizonDays: 30, support: 'Growth', counter: 'Decreased usage', eventIds }] };
  const archive = { issues: [issue], agents: [{ id: 'local', name: 'Local' }], today: issue.date, state: 'ready', watches: [],
    projects: [{ id: 'example', name: 'Example Project', summary: '' }], settings: { enabled: false, language: 'en', timeZone: 'UTC', time: '08:00',
      focus: '', agentId: 'local', projectId: '', projectSummary: '', notify: true, desktop: false, alerts: true, weekly: false, monthly: false, retentionDays: 90 } };
  const graph = { hubs: [{ id: 'hub:ai', domainId: 'ai', labelEn: 'AI', colorToken: 'cyan', count: 2 }],
    nodes: events.map(e => ({ id: 'cluster:' + e.id, clusterId: e.id, domainId: 'ai', colorToken: 'cyan', headline: e.title, heatScore: 90, itemCount: 2, lodTier: 1 })),
    edges: events.map(e => ({ source: `cluster:${e.id}`, target: 'hub:ai', kind: 'domain' })) };
  await page.route('**/api/cosmic-web/**', async route => {
    const path = new URL(route.request().url()).pathname.split('/cosmic-web/')[1];
    const json = data => route.fulfill({ json: data });
    if (path === 'intelligence/signals') return json({ items: issue.read ? [] : [issue] });
    if (path === 'intelligence/read') { issue.read = true; return json({ ok: true }); }
    if (path === 'intelligence/issues/one') return json(issue);
    if (path === 'intelligence/watch') archive.watches = [{ id: 'watch', issueId: issue.id, index: 0, date: issue.date, ...issue.outlooks[0], status: 'watching', updates: [] }];
    if (path === 'intelligence/settings') archive.settings = route.request().postDataJSON();
    if (path === 'intelligence/generate' || path === 'daily-briefing') generated.push(path);
    if (path.startsWith('intelligence')) return json(archive);
    return json({ prefs: { onboarded: true, enabledDomains: ['ai'] }, domains: [{ id: 'ai', enabled: true, labelEn: 'AI', colorToken: 'cyan' }],
      items: [], clusters: [], total: 0, stats: {}, graph });
  });
  await page.goto(serverUrl);
  await expect(page.locator('.cosmos-page')).toBeVisible({ timeout: 15000 });
  await page.locator('.cosmos-intelligence-alert .btn-secondary').click();
  const reader = page.locator('.cw-intel');
  await expect(reader.locator('h3#cw-intel-headline')).toHaveText(issue.headline);
  await expect.poll(() => issue.read).toBe(true);
  await reader.locator('.cw-intel-ref').first().click();
  await expect(reader.locator('[data-reference="1"]')).toBeFocused();
  await reader.locator('.cw-intel-entry .cw-btn').click();
  await expect.poll(() => archive.watches.length).toBe(1);
  await reader.locator('.cw-intel-entry .cw-intel-evidence .cw-text-btn').first().click();
  const panel = page.locator('.cosmos-web-evidence');
  await expect(panel.locator('h2')).toHaveText('The hidden link');
  await expect(panel.locator('.cosmos-web-evidence-entry')).toHaveCount(2);
  await panel.locator('.cosmos-web-evidence-entry').first().click();
  await expect(panel.locator('.cosmos-web-evidence-detail')).toContainText('A report on capacity.');
  await panel.locator('.cosmos-web-evidence-actions button').first().click();
  await expect(reader.locator('.cw-intel-issue')).toBeVisible();
  await page.setViewportSize({ width: 320, height: 640 });
  await page.evaluate(() => document.documentElement.dataset.theme = 'dark');
  await reader.locator('.cw-intel-nav button').nth(1).click();
  await expect(reader.locator('.cw-intel-watches')).toContainText('Demand could rise');
  await reader.locator('.cw-intel-nav button').nth(2).click();
  const form = reader.locator('form');
  await form.locator('input[type="checkbox"]').first().check();
  await form.locator('select').last().selectOption('example');
  await form.locator('.cw-intel-project textarea').fill('Costs and capacity');
  await form.locator('.cw-intel-project input').check();
  await expect.poll(() => reader.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await form.locator('[type="submit"]').click();
  await expect.poll(() => archive.settings).toMatchObject({ enabled: true, projectId: 'example', projectSummary: 'Costs and capacity' });
  expect(generated).toEqual([]);
  expect(errors).toEqual([]);
});
