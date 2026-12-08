import { createHash } from 'node:crypto';
import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';

// Real browser and production Vue components; stub the Session and Agent transport.
const workDir = '/workspace/story';
const contentHash = text => createHash('sha256').update(text).digest('hex');
const docPath = `${workDir}/README.md`;
const initial = '# The story\n\nFIRST BEFORE: This paragraph **needs** some work. :FIRST AFTER\n\nSECOND BEFORE: This paragraph needs some work. :SECOND AFTER';
const harness = `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="/styles/variables.css"><link rel="stylesheet" href="/styles/canvas.css"><link rel="stylesheet" href="/styles/creation-workbench.css">
<style>html,body,#app {height:100%;margin:0} #app {display:flex;flex-direction:column} #app > .workbench-capability-host {min-height:0;flex:1;display:flex} .creation-wb {min-width:0;min-height:0;flex:1}</style>
<script src="/vendor/marked.min.js"></script><script src="/vendor/vue.global.prod.js"></script><script src="/vendor/vue-demi.iife.js"></script><script src="/vendor/pinia.iife.prod.js"></script>
</head><body><div id="app"></div><script type="module">
import WorkbenchCapabilityHost from '/components/WorkbenchCapabilityHost.js';
import ChatInput from '/components/ChatInput.js';
import { addCanvasContextRef, provideCanvasComposerDraft } from '/utils/canvas-context.js';
import { yeaftSessionIdentityKey } from '/stores/helpers/yeaft-session-identity.js';
import { useChatStore } from '/stores/chat.js';
import { useAuthStore } from '/stores/auth.js';
import { useVpStore } from '/stores/vp.js';
import { useSessionsStore } from '/stores/sessions.js';
import { useCreationsStore } from '/stores/creations.js';
import { workbenchRouteKey, workbenchWorkspaceGeneration } from '/utils/workbench-route.js';
import translations from '/i18n/en.js';
const pinia = Pinia.createPinia();
Pinia.setActivePinia(pinia);
Pinia.useChatStore = useChatStore;
Pinia.useAuthStore = useAuthStore;
Pinia.useVpStore = useVpStore;
Pinia.useSessionsStore = useSessionsStore;
const chat = useChatStore(pinia);
const creations = useCreationsStore(pinia);
const route = { runtimeProvider: 'yeaft', agentId: 'writer', sessionId: 'drafting' };
const routeKey = workbenchRouteKey(route);
const workDir = ${JSON.stringify(workDir)};
creations.byAgent.writer = { loaded: true, list: [{ id: 'story', title: 'Story', category: 'book', rootDir: workDir, sessionId: 'drafting', workspaceBindingRevision: 'rev-story-1' }] };
Object.assign(chat, { currentAgent: 'writer', currentView: 'yeaft', yeaftActiveSessionFilter: 'drafting',
  connectionState: 'connected', authenticated: true, workbenchRouteProtocolSupported: true, creationDocVersionsSupported: true,
  yeaftStatusByAgent: { writer: { availableModels: [
    { id: 'model-a', ref: 'provider/model-a', provider: 'provider', label: 'Model A', effortOptions: ['medium', 'xhigh'] },
    { id: 'model-b', ref: 'provider/model-b', provider: 'provider', label: 'Model B', effortOptions: ['medium'] },
  ] } },
  agents: [{ id: 'writer', online: true, capabilities: ['creation_workbench_files', 'creation_doc_versions'] }] });
window.sessionSends = [];
window.editRequests = [];
window.referenceNotes = () => addCanvasContextRef(routeKey, { kind: 'source', fileName: 'notes.md', filePath: workDir + '/sources/notes.md' });
window.setSessionProcessing = async value => {
  chat.yeaftProcessingSessions[yeaftSessionIdentityKey(route.agentId, route.sessionId)] = value;
  await Vue.nextTick();
};
window.emitEdit = (type, fields) => creations.handleCreationEvent({ agentId: route.agentId,
  event: { type, jobId: 'edit-1', creationId: 'story', ...fields },
});
chat.sendWsMessage = msg => {
  if (msg.type === 'creation_request') {
    if (['inline_edit', 'cancel_ai_job'].includes(msg.op)) window.editRequests.push(msg);
    if (msg.op.includes('doc_version')) {
      fetch('/creation-rpc', { method: 'POST', body: JSON.stringify(msg) }).then(res => res.json()).then(reply => {
        creations.handleCreationResponse({ ...msg, type: 'creation_response', ...reply });
      });
      return true;
    }
    const data = msg.op === 'inline_edit' ? { jobId: 'edit-1', status: 'running' } : {};
    queueMicrotask(() => creations.handleCreationResponse({ ...msg, type: 'creation_response', ok: true, data }));
    return true;
  }
  fetch('/workbench', { method: 'POST', body: JSON.stringify(msg) }).then(res => res.json()).then(result => {
    window.dispatchEvent(new CustomEvent('workbench-message', { detail: { ...msg, ...result } }));
  });
  return true;
};
const t = (key, values = {}) => (translations[key] || key).replace(/\\{(\\w+)\\}/g, (_, name) => values[name] ?? name);
const CapabilityHost = { ...WorkbenchCapabilityHost, components: { ...WorkbenchCapabilityHost.components,
  TerminalTab: { template: '<div>Test terminal</div>' } } };
const app = Vue.createApp({ setup() {
  const draftKey = Vue.ref('story-chat');
  const creationRouteVisible = Vue.ref(true);
  const activeCapability = Vue.ref('creation');
  const panelVisible = Vue.ref(true);
  window.showCreationRoute = visible => { creationRouteVisible.value = visible; };
  window.setActiveCapability = value => { activeCapability.value = value; };
  window.setPanelVisible = visible => { panelVisible.value = visible; };
  const routeProps = { ...route, routeKey, workDir, conversationId: '_workbench:' + routeKey,
    workspaceGeneration: workbenchWorkspaceGeneration(routeKey, workDir) };
  provideCanvasComposerDraft(chat, draftKey);
  return () => [Vue.h(Vue.KeepAlive, null, { default: () => creationRouteVisible.value
    ? Vue.withDirectives(Vue.h(CapabilityHost, { key: routeKey, routeProps, activeCapability: activeCapability.value,
      panelVisible: panelVisible.value, retainedCapabilities: ['creation', 'terminal'] }), [[Vue.vShow, panelVisible.value]])
    : Vue.h('div', { key: 'other-route' }, 'Other route') }),
    Vue.h(ChatInput, { class: 'test-composer', draftKey: draftKey.value, canvasRouteKey: routeKey,
      sendFn: text => { window.sessionSends.push(text); return true; } })];
} });
app.use(pinia);
app.provide('t', t);
app.config.globalProperties.$t = t;
document.documentElement.dataset.theme = new URLSearchParams(location.search).get('theme');
app.mount('#app');
</script></body></html>`;

for (const [theme, width] of [['light', 1040], ['dark', 320]]) {
  test(`Creation quick actions and auto-save in ${theme} at ${width}px`, async ({ page, context }) => {
    let disk = initial;
    let mtimeMs = 100;
    const writes = [];
    let acknowledge;
    const firstWrite = new Promise(resolve => { acknowledge = resolve; });
    await page.setViewportSize({ width, height: 850 });
    const origin = 'https://creation.test';
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
    if (theme === 'dark') {
      // Exercise the native copy event when the Async Clipboard API is unavailable.
      await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', { value: undefined }));
    }
    await page.route(`${origin}/**`, async route => {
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
    await page.goto(`${origin}/?theme=${theme}`);
    const composer = page.locator('.test-composer');
    const message = composer.locator('textarea');
    const selection = composer.locator('.canvas-context-chip');
    const popover = page.locator('.canvas-inline-popover');
    const copy = popover.getByRole('button', { name: 'Copy', exact: true });
    const clipboardText = () => page.evaluate(() => Reflect.get(Navigator.prototype, 'clipboard', navigator).readText());
    await page.getByRole('button', { name: 'Read', exact: true }).click();
    const firstParagraph = page.locator('.canvas-doc-content p').first();
    const selectReadText = () => firstParagraph.evaluate(paragraph => {
      const range = document.createRange();
      range.setStart(paragraph.firstChild, 'FIRST BEFORE:'.length);
      range.setEnd(paragraph.lastChild, ' some work. '.length);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      paragraph.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });
    await selectReadText();
    await expect(selection).toContainText('This paragraph needs some work.');
    if (theme === 'light') await copy.press('Enter');
    else await copy.click();
    await expect.poll(clipboardText).toBe(' This paragraph needs some work. ');
    await expect(page.getByRole('status').getByText('Copied', { exact: true })).toBeVisible();
    if (theme === 'light') {
      await page.evaluate(() => Object.defineProperty(navigator.clipboard, 'writeText', {
        configurable: true, value: () => Promise.reject(new DOMException('Denied', 'NotAllowedError')),
      }));
      await copy.click();
      await expect(page.getByRole('status').filter({ hasText: 'Could not access the clipboard' })).toBeVisible();
      await page.evaluate(() => Reflect.deleteProperty(navigator.clipboard, 'writeText'));
    }
    await expect(selection).toHaveCount(0);
    await expect(message).toHaveValue('');
    expect(await page.evaluate(() => window.sessionSends)).toEqual([]);
    expect(await page.evaluate(() => window.editRequests)).toEqual([]);
    await firstParagraph.dispatchEvent('mouseup');
    await expect(selection).toHaveCount(0);

    await firstParagraph.evaluate(paragraph => {
      getSelection().removeAllRanges();
      paragraph.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });
    await selectReadText();
    await expect(selection).toContainText('This paragraph needs some work.');
    await message.fill('Can you clarify this?');
    const send = composer.getByRole('button', { name: 'Send', exact: true });
    await send.click();
    const readMessage = await page.evaluate(() => window.sessionSends[0]);
    expect(readMessage).toContain('FIRST BEFORE:');
    expect(readMessage).toContain('> [Selected text]\n> This paragraph needs some work.');
    expect(readMessage).toContain('> [After selection]\n> :FIRST AFTER');
    expect(readMessage.split('> [Selected text]')[0]).not.toContain('SECOND BEFORE:');
    await expect(selection).toHaveCount(0);
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    const editor = page.locator('.canvas-doc-editor');
    await expect(editor).toHaveValue(initial);
    await page.evaluate(() => window.referenceNotes());
    await message.fill('Keep the original viewpoint.');
    await editor.evaluate(textarea => {
      const start = textarea.value.indexOf(' **needs**');
      textarea.setSelectionRange(start, start + ' **needs** '.length);
    });
    await expect(selection.filter({ hasText: '**needs**' })).toBeVisible();
    await copy.press('Enter');
    await expect.poll(clipboardText).toBe(' **needs** ');
    await expect(selection).toHaveCount(1);
    await expect(selection).toContainText('notes.md');
    await expect(message).toHaveValue('Keep the original viewpoint.');
    expect(await page.evaluate(() => window.editRequests)).toEqual([]);
    expect(await page.evaluate(() => window.sessionSends)).toHaveLength(1);
    expect(writes).toHaveLength(0);
    await expect(editor).toHaveValue(initial);
    await editor.selectText();
    await expect(popover.getByRole('button', { name: 'Natural dialogue' })).toBeVisible();
    await expect(popover.getByRole('button', { name: 'Proofread' })).toBeVisible();
    await expect(popover.getByRole('button', { name: /review/i })).toHaveCount(0);
    const box = await popover.boundingBox();
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width + 1);
    await expect(selection.filter({ hasText: 'SECOND BEFORE: This paragraph needs some work.' })).toBeVisible();
    await popover.getByRole('button', { name: 'Add chat draft' }).click();
    const instructions = popover.getByRole('textbox', { name: 'Editing instructions' });
    await expect(instructions).toHaveValue('Keep the original viewpoint.');
    await instructions.fill('Keep the original viewpoint.\nKeep it short.');
    await popover.getByRole('button', { name: 'Strengthen logic' }).click();
    const cancel = popover.getByRole('button', { name: 'Cancel' });
    const status = popover.getByRole('status');
    await expect(status).toContainText('Rewriting selection');
    await expect.poll(() => page.evaluate(() => window.editRequests[0]?.payload)).toMatchObject({
      preset: 'strengthen_logic', instruction: 'Keep the original viewpoint.\nKeep it short.', selectedText: initial,
      modelSessionId: 'drafting',
    });
    const statusBox = await status.boundingBox();
    const cancelBox = await cancel.boundingBox();
    expect(Math.abs(statusBox.y + statusBox.height / 2 - cancelBox.y - cancelBox.height / 2)).toBeLessThan(2);
    const streamed = 'A rewritten line.\n'.repeat(60);
    await page.evaluate(delta => window.emitEdit('inline_edit_delta', { delta }), streamed);
    await expect(status).toContainText('Live preview');
    const preview = popover.getByRole('region', { name: 'Rewrite preview' });
    await expect(preview).toContainText('A rewritten line.');
    expect(await preview.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true);
    await expect(editor).toHaveValue(initial);
    await cancel.click();
    await expect(instructions).toHaveValue('Keep the original viewpoint.\nKeep it short.');
    await expect(message).toHaveValue('Keep the original viewpoint.');
    await expect.poll(() => page.evaluate(() => window.editRequests[1]?.op)).toBe('cancel_ai_job');
    await send.click();
    await expect.poll(() => page.evaluate(() => window.sessionSends[1])).toContain('SECOND BEFORE: This paragraph needs some work. :SECOND AFTER\n\nKeep the original viewpoint.');
    expect(await page.evaluate(() => window.sessionSends[1])).toContain('/workspace/story/sources/notes.md');
    await expect(selection).toHaveCount(0);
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

    const reading = theme === 'dark';
    if (reading) {
      await page.getByRole('button', { name: 'Read', exact: true }).click();
      await selectReadText();
    } else {
      await editor.selectText();
    }
    await expect(copy).toBeVisible();
    disk = disk.replace('some work.', 'an update.');
    mtimeMs += 100;
    await page.evaluate(() => window.setSessionProcessing(true));
    await page.evaluate(() => window.setSessionProcessing(false));
    if (reading) await expect(firstParagraph).toContainText('an update.');
    else await expect(editor).toHaveValue(disk);
    await expect(copy).toHaveCount(0);
    await expect(selection).toHaveCount(0);
    if (reading) await selectReadText();
    else await editor.selectText();
    await copy.click();
    await expect.poll(async () => (await clipboardText()).replace(/\r\n/g, '\n'))
      .toBe(reading ? ' This paragraph needs an update. ' : disk);

    if (reading) {
      await expect(copy).toBeVisible();
      await firstParagraph.evaluate(paragraph => {
        // The drag ended outside the reader, so its mouseup handler won't run.
        const composer = document.querySelector('.test-composer');
        getSelection().setBaseAndExtent(paragraph.firstChild, 0, composer, 0);
        composer.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      });
      await expect(copy).toHaveCount(0);
    } else {
      await expect(copy).toBeVisible();
      await page.evaluate(() => window.showCreationRoute(false));
      await expect(page.getByText('Other route')).toBeVisible();
      await page.evaluate(() => window.showCreationRoute(true));
      await expect(editor).toHaveValue(disk);
      await expect(copy).toHaveCount(0);

      await editor.evaluate(textarea => textarea.setSelectionRange(0, '# The story'.length));
      await expect(copy).toBeVisible();
      await page.evaluate(() => window.setActiveCapability('terminal'));
      await expect(page.getByText('Test terminal')).toBeVisible();
      await page.evaluate(() => window.setActiveCapability('creation'));
      await expect(editor).toHaveValue(disk);
      await expect(copy).toHaveCount(0);

      await editor.selectText();
      await expect(copy).toBeVisible();
      await page.evaluate(() => window.setPanelVisible(false));
      await expect(editor).toBeHidden();
      // Collapsing the panel to reach chat should keep the staged reference.
      await expect(selection).toContainText('an update.');
      await page.evaluate(() => window.setPanelVisible(true));
      await expect(editor).toHaveValue(disk);
      await expect(copy).toHaveCount(0);
    }

    if (reading) await page.getByRole('button', { name: 'Edit', exact: true }).click();
    const choose = text => editor.evaluate((textarea, snippet) => {
      textarea.focus();
      const start = textarea.value.indexOf(snippet);
      textarea.setSelectionRange(start, start + snippet.length);
    }, text);
    const keep = popover.getByRole('button', { name: 'Keep selection', exact: true });
    await choose('FIRST BEFORE:');
    if (reading) await keep.press('Enter');
    else await keep.click();
    await expect(editor).toBeFocused();
    await expect(selection).toHaveCount(1);
    await expect(selection).toContainText('Kept selection');
    await choose('SECOND BEFORE:');
    await copy.click();
    await expect.poll(clipboardText).toBe('SECOND BEFORE:');
    await expect(selection).toHaveCount(1);
    await expect(selection).toContainText('FIRST BEFORE:');
    await choose('The story');
    await expect(selection).toHaveCount(2);
    await expect(selection.nth(0)).toContainText('Selection 1');
    await expect(selection.nth(1)).toContainText('Selection 2');
    if (reading) await page.evaluate(() => window.setPanelVisible(false));
    await message.fill('Do these passages fit together?');
    await send.click();
    await expect.poll(() => page.evaluate(() => window.sessionSends.length)).toBe(1);
    const outgoing = await page.evaluate(() => window.sessionSends[0]);
    expect(outgoing).toContain('[Creation Selection 1]');
    expect(outgoing).toContain('> [Selected text]\n> FIRST BEFORE:');
    expect(outgoing).toContain('[Creation Selection 2]');
    expect(outgoing).toContain('> [Selected text]\n> The story');
    expect(outgoing).not.toContain('> [Selected text]\n> SECOND BEFORE:');
    expect(outgoing).toMatch(/\n\nDo these passages fit together\?$/);
    await expect(selection).toHaveCount(0);
  });
}

for (const [theme, width] of [['light', 1120], ['dark', 320]]) {
  test(`Creation document versions compare, excerpt assembly, undo and full apply in ${theme} at ${width}px`, async ({ page }) => {
    let disk = '# Chapter 1\n\nOpening draft paragraph.\n\nClosing line.';
    let mtimeMs = 100;
    const versions = new Map();
    const addVersion = ({ id, label, source = 'manual', status = 'ready', modelRef = null, content = '' }) => {
      const record = {
        id, creationId: 'story', bindingRevision: 'rev-story-1', filePath: 'README.md',
        label, note: '', source, status, byteLength: Buffer.byteLength(content),
        contentHash: contentHash(content), wordCount: content.trim() ? content.trim().split(/\s+/).length : 0,
        createdAt: new Date(Date.now() + versions.size * 10).toISOString(), finishedAt: new Date().toISOString(),
        ...(modelRef ? { modelRef } : {}),
        content,
      };
      versions.set(id, record);
      return record;
    };
    addVersion({
      id: 'ver-model-a',
      label: 'Model A Draft',
      source: 'model',
      modelRef: 'provider/model-a',
      content: '# Chapter 1\n\nOpening with vivid rain on the glass.\n\nSecond sharp beat from Model A.',
    });

    await page.setViewportSize({ width, height: 860 });
    const origin = 'https://creation.test';
    await page.route(`${origin}/**`, async route => {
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
          disk = msg.content;
          mtimeMs += 100;
          return route.fulfill({ json: { type: 'file_saved', success: true, mtimeMs, size: Buffer.byteLength(disk), contentHash: contentHash(disk) } });
        }
        return route.fulfill({ json: {} });
      }
      if (path === '/creation-rpc') {
        const msg = route.request().postDataJSON();
        const p = msg.payload || {};
        if (msg.op === 'list_doc_versions') {
          const list = [...versions.values()].reverse().map(({ content: _c, ...meta }) => meta);
          return route.fulfill({ json: { ok: true, data: { bindingRevision: 'rev-story-1', scope: 'current', filePath: 'README.md', versions: list, nextCursor: null, archivedCount: 0 } } });
        }
        if (msg.op === 'get_doc_version') {
          const ver = versions.get(p.versionId);
          return route.fulfill({ json: { ok: true, data: { version: ver, archived: false, bindingRevision: 'rev-story-1' } } });
        }
        if (msg.op === 'create_doc_version') {
          const rec = addVersion({ id: p.versionId || `ver-${versions.size + 1}`, label: p.label || 'Snapshot', content: p.content ?? '' });
          const { content: _c, ...meta } = rec;
          return route.fulfill({ json: { ok: true, data: { version: meta, deduplicated: false, bindingRevision: 'rev-story-1' } } });
        }
        if (msg.op === 'generate_doc_versions') {
          const created = (p.models || []).map((m, idx) => {
            const rec = addVersion({
              id: `gen-${idx + 1}`,
              label: m.label || m.modelRef,
              source: 'model',
              modelRef: m.modelRef,
              content: `# Chapter 1\n\nGenerated by ${m.modelRef}: ${p.prompt || 'fresh take'}.`,
            });
            const { content: _c, ...meta } = rec;
            return meta;
          });
          return route.fulfill({ json: { ok: true, data: { batchId: p.batchId, bindingRevision: 'rev-story-1', deduplicated: false, versions: created } } });
        }
        if (msg.op === 'apply_doc_version') {
          const target = versions.get(p.versionId);
          addVersion({ id: `bak-${versions.size + 1}`, label: p.diskBackupLabel || 'Backup', source: 'auto-backup', content: disk });
          disk = target.content;
          mtimeMs += 100;
          return route.fulfill({
            json: {
              ok: true,
              data: {
                applied: true, bindingRevision: 'rev-story-1', filePath: 'README.md', versionId: p.versionId,
                content: disk, mtimeMs, size: Buffer.byteLength(disk), contentHash: contentHash(disk),
                backupIds: [], createdBackupIds: [`bak-${versions.size}`],
              },
            },
          });
        }
        return route.fulfill({ json: { ok: true, data: {} } });
      }
      const file = new URL(`../../../web${path}`, import.meta.url);
      const types = { js: 'text/javascript', css: 'text/css' };
      try { await route.fulfill({ body: await readFile(file), contentType: types[path.split('.').at(-1)] }); }
      catch { await route.fulfill({ status: 404, body: '' }); }
    });

    await page.addInitScript(() => { window.confirm = () => true; });
    await page.goto(`${origin}/?theme=${theme}`);

    const editor = page.locator('.canvas-doc-editor');
    const versionsBtn = page.locator('.canvas-versions-trigger');
    await expect(versionsBtn).toBeVisible();
    await versionsBtn.click();

    const panel = page.locator('.canvas-versions-panel');
    await expect(panel).toBeVisible();
    await expect(panel.locator('.canvas-versions-raw-textarea')).toHaveValue(/vivid rain on the glass/);

    // Switch to Paragraphs view and pick a paragraph into the main draft (appending since no cursor set yet)
    await panel.getByRole('tab', { name: 'Paragraphs', exact: true }).click();
    await expect(panel.locator('.canvas-versions-para-card')).toHaveCount(3);
    await panel.locator('.canvas-versions-para-card').nth(1).getByRole('button', { name: 'Append', exact: true }).click();

    if (width <= 720) {
      await page.locator('.canvas-versions-narrow-tabs').getByRole('tab', { name: 'Draft', exact: true }).click();
    }
    await expect(editor).toHaveValue(/Opening with vivid rain on the glass\./);

    // Undo restores previous draft cleanly
    await page.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect(editor).not.toHaveValue(/Opening with vivid rain on the glass\./);

    // Open Multi-model form, pick both models, generate candidate versions, then apply one whole version
    if (width <= 720) {
      await page.locator('.canvas-versions-narrow-tabs').getByRole('tab', { name: 'Reference', exact: true }).click();
    }
    await panel.getByRole('button', { name: 'Multi-model', exact: true }).click();
    const modelChecks = panel.locator('.canvas-versions-model-check input[type="checkbox"]');
    await expect(modelChecks).toHaveCount(2);
    await modelChecks.nth(0).check();
    await modelChecks.nth(1).check();
    await panel.locator('.canvas-versions-textarea').last().fill('Sharper tension');
    await panel.getByRole('button', { name: 'Generate 2 versions', exact: true }).click();
    await expect(panel.locator('.canvas-versions-raw-textarea')).toHaveValue(/Generated by provider\/model-a: Sharper tension\./);

    // Diff tab renders diff markup without errors
    await panel.getByRole('tab', { name: 'Diff', exact: true }).click();
    await expect(panel.locator('.canvas-versions-diff-body')).toContainText('Sharper tension');

    // Apply whole version replaces editor + disk and records backup
    await panel.getByRole('button', { name: 'Use whole version', exact: true }).click();
    if (width <= 720) {
      await page.locator('.canvas-versions-narrow-tabs').getByRole('tab', { name: 'Draft', exact: true }).click();
    }
    await expect(editor).toHaveValue(/Generated by provider\/model-a: Sharper tension\./);
    expect(disk).toContain('Generated by provider/model-a: Sharper tension.');
  });
}
