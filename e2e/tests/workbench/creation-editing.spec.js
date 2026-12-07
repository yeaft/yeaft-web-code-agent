import { createHash } from 'node:crypto';
import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';

// Real browser and production Vue components; stub only the Agent's Workbench replies.
const workDir = '/workspace/story';
const contentHash = text => createHash('sha256').update(text).digest('hex');
const docPath = `${workDir}/README.md`;
const initial = '# The story\n\nThis paragraph needs some work.';
const harness = `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="/styles/variables.css"><link rel="stylesheet" href="/styles/canvas.css"><link rel="stylesheet" href="/styles/creation-workbench.css">
<style>html,body,#app {height:100%;margin:0} #app {display:flex}</style>
<script src="/vendor/vue.global.prod.js"></script><script src="/vendor/vue-demi.iife.js"></script><script src="/vendor/pinia.iife.prod.js"></script>
</head><body><div id="app"></div><script type="module">
import CreationTab from '/components/workbench/CreationTab.js';
import { useChatStore } from '/stores/chat.js';
import { useCreationsStore } from '/stores/creations.js';
import { workbenchRouteKey, workbenchWorkspaceGeneration } from '/utils/workbench-route.js';
import translations from '/i18n/en.js';
const pinia = Pinia.createPinia();
Pinia.setActivePinia(pinia);
const chat = useChatStore(pinia);
const creations = useCreationsStore(pinia);
const route = { runtimeProvider: 'yeaft', agentId: 'writer', sessionId: 'drafting' };
const routeKey = workbenchRouteKey(route);
const workDir = ${JSON.stringify(workDir)};
creations.byAgent.writer = { loaded: true, list: [{ id: 'story', title: 'Story', category: 'book', rootDir: workDir, sessionId: 'drafting' }] };
Object.assign(chat, { currentAgent: 'writer', currentView: 'yeaft', yeaftActiveSessionFilter: 'drafting',
  connectionState: 'connected', authenticated: true, workbenchRouteProtocolSupported: true,
  agents: [{ id: 'writer', online: true, capabilities: ['creation_workbench_files'] }] });
chat.sendWsMessage = msg => {
  if (msg.type === 'creation_request') {
    queueMicrotask(() => creations.handleCreationResponse({ ...msg, type: 'creation_response', ok: true, data: {} }));
    return true;
  }
  fetch('/workbench', { method: 'POST', body: JSON.stringify(msg) }).then(res => res.json()).then(result => {
    window.dispatchEvent(new CustomEvent('workbench-message', { detail: { ...msg, ...result } }));
  });
  return true;
};
const t = (key, values = {}) => (translations[key] || key).replace(/\\{(\\w+)\\}/g, (_, name) => values[name] ?? name);
const app = Vue.createApp({ render: () => Vue.h(CreationTab, { ...route, routeKey, workDir,
  conversationId: '_workbench:' + routeKey, workspaceGeneration: workbenchWorkspaceGeneration(routeKey, workDir) }) });
app.use(pinia);
app.provide('t', t);
app.config.globalProperties.$t = t;
document.documentElement.dataset.theme = new URLSearchParams(location.search).get('theme');
app.mount('#app');
</script></body></html>`;

for (const [theme, width] of [['light', 1040], ['dark', 320]]) {
  test(`Creation quick actions and auto-save in ${theme} at ${width}px`, async ({ page }) => {
    let disk = initial;
    let mtimeMs = 100;
    const writes = [];
    let acknowledge;
    const firstWrite = new Promise(resolve => { acknowledge = resolve; });
    await page.setViewportSize({ width, height: 850 });
    await page.route('http://creation.test/**', async route => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/') return route.fulfill({ body: harness, contentType: 'text/html' });
      if (path === '/workbench') {
        const msg = route.request().postDataJSON();
        if (msg.type === 'list_directory') {
          return route.fulfill({ json: { type: 'directory_listing', entries: [{ name: 'README.md', type: 'file' }] } });
        }
        if (msg.type === 'read_file') {
          return route.fulfill({ json: { type: 'file_content', content: disk, mtimeMs, size: Buffer.byteLength(disk), contentHash: contentHash(disk) } });
        }
        if (msg.type === 'write_file') {
          writes.push(msg);
          expect(msg).toMatchObject({ filePath: docPath, expectedMtimeMs: mtimeMs, expectedSize: Buffer.byteLength(disk), expectedContentHash: contentHash(disk), requireTextTarget: true });
          disk = msg.content;
          mtimeMs += 100;
          if (writes.length === 1) await firstWrite;
          return route.fulfill({ json: { type: 'file_saved', success: true, mtimeMs, size: Buffer.byteLength(disk), contentHash: contentHash(disk) } });
        }
        return route.fulfill({ json: {} });
      }
      const file = new URL(`../../../web${path}`, import.meta.url);
      const types = { js: 'text/javascript', css: 'text/css' };
      try { await route.fulfill({ body: await readFile(file), contentType: types[path.split('.').at(-1)] }); }
      catch { await route.fulfill({ status: 404, body: '' }); }
    });
    await page.goto(`http://creation.test/?theme=${theme}`);
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    const editor = page.locator('.canvas-doc-editor');
    await expect(editor).toHaveValue(initial);
    await editor.selectText();
    const popover = page.locator('.canvas-inline-popover');
    await expect(popover.getByRole('button', { name: 'Natural dialogue' })).toBeVisible();
    await expect(popover.getByRole('button', { name: 'Proofread' })).toBeVisible();
    await expect(popover.getByRole('button', { name: /review/i })).toHaveCount(0);
    const box = await popover.boundingBox();
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width + 1);
    const edited = `${initial}\nAn edit saved without pressing Save.`;
    await editor.fill(edited);
    await expect(page.locator('[data-save-state="saving"]')).toBeVisible();
    await expect.poll(() => writes.length).toBe(1);
    const withComposition = edited + '\n自动保存';
    try {
      await editor.evaluate((textarea, content) => {
        textarea.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        textarea.value = content;
        textarea.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
      }, withComposition);
    } finally {
      acknowledge();
    }
    // The ACK rerenders the save state while composition is still in progress.
    await expect(page.locator('[data-save-state="pending"]')).toBeVisible();
    await expect(editor).toHaveValue(withComposition);
    expect(writes).toHaveLength(1);
    await editor.evaluate(textarea => textarea.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })));
    await expect(page.locator('[data-save-state="saved"]')).toBeVisible();
    expect(writes).toHaveLength(2);
    expect(disk).toBe(withComposition);
    await page.reload();
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    await expect(editor).toHaveValue(withComposition);
  });
}
