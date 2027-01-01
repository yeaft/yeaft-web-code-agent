import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { harness, workDir } from './creation-harness.js';

const chapter = '# 第十二章　临行\n\n天还没亮，远山就醒了。\n\n他没有急着起身，只是躺在床上，听着屋外断断续续的鸡鸣。\n\n门缝里透进来一点光。';
const base = '# 第十二章 · 底本\n\n## 清晨\n\n远山早早醒来，准备离开生活了十六年的村庄。\n\n母亲已经生了火，妹妹还在熟睡。他有些不舍，但没有表现出来。\n\n## 灶房里的母亲\n\n母亲给他准备了几个干粮，又悄悄塞给他几个铜板。\n\n' + Array.from({ length: 75 }, (_, i) => `场景 ${i + 1}。山间的雾还没有散。`).join('\n\n');
const origin = 'https://parallel-author.test';
async function workspace(page, width = 1480) {
  await page.setViewportSize({ width, height: 930 });
  const files = new Map([['README.md', chapter], ['底本.md', base], ['骨架.md', '# 章节骨架\n\n离别'], ['后记.md', '尾声']]);
  const writes = [], errors = [], reads = [], records = new Map();
  page.on('pageerror', e => { errors.push(e.message); console.error(e.stack); });
  await page.route(`${origin}/**`, async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/') return route.fulfill({ contentType: 'text/html', body: process.env.CREATION_DIST_CSS === '1'
      ? harness.replace(/<link rel="stylesheet"[^>]+>/g, '').replace('</head>', '<link rel="stylesheet" href="/dist/style.bundle.css"></head>') : harness });
    if (path === '/creation-rpc') {
      const { op, payload } = route.request().postDataJSON();
      const key = payload.filePath || '';
      if (op === 'set_writing_state') records.set(key, { revision: payload.revision + 1, state: payload.state });
      return route.fulfill({ json: { ok: true, data: records.get(key) || { state: null, revision: 0 } } });
    }
    if (path === '/workbench') {
      const msg = route.request().postDataJSON();
      if (msg.type === 'list_directory') return route.fulfill({ json: { type: 'directory_listing', entries: [...files.keys()].map(name => ({ name, type: 'file' })) } });
      const name = msg.filePath.slice(workDir.length + 1);
      if (msg.type === 'write_file') { writes.push(msg.filePath); files.set(name, msg.content); }
      else reads.push(msg.filePath);
      const content = files.get(name) || '';
      return route.fulfill({ json: { type: msg.type === 'write_file' ? 'file_saved' : 'file_content', success: true, content, mtimeMs: 123,
        size: Buffer.byteLength(content), contentHash: createHash('sha256').update(content).digest('hex') } });
    }
    if (!/\.(css|js)$/.test(path)) return route.fulfill({ status: 404 });
    return route.fulfill({ body: await readFile(new URL(`../../../web${path}`, import.meta.url)), contentType: path.endsWith('.css') ? 'text/css' : 'text/javascript' });
  });
  await page.goto(`${origin}/?writing&theme=${width < 640 ? 'dark' : 'light'}`);
  const editor = page.locator('.canvas-doc-editor');
  await expect(editor).toHaveValue(chapter);
  const row = name => page.locator(`.creation-wb-tree-row[title="${name}"]`);
  const alongside = async name => {
    await row(name).click({ button: 'right' });
    await page.locator('.pair-menu button').first().click();
    await expect(page.locator('.pair-read-tabs .current')).toContainText(name);
  };
  return { files, writes, errors, reads, row, alongside, editor, reader: page.locator('.pair-reader-document') };
}

test('Pair: independent chapter groups, writer save isolation, progress, search, swaps and resume', async ({ page }) => {
  const { editor, reader, alongside, row, writes, files, errors } = await workspace(page);
  await alongside('底本.md');
  await expect(reader).toContainText('母亲给他');
  const marked = reader.locator('[data-pair-reader-marked]');
  await reader.locator('p').nth(2).click();
  await page.locator('.pair-reader-mark').click();
  await expect(marked).toContainText('母亲给他');
  await page.locator('.pair-reader-find').click();
  await page.locator('.pair-reader-findbar input').fill('场景 59');
  await expect(page.locator('.pair-reader-results')).toContainText('1/1');
  await expect.poll(() => page.locator('.pair-reader-scroll').evaluate(el => el.scrollTop)).toBeGreaterThan(700);
  await expect(editor).toHaveValue(chapter);
  await editor.fill(chapter + '他坐起身来。');
  await editor.press('Control+s');
  await alongside('骨架.md');
  await expect(reader).toContainText('离别');
  await expect(page.locator('.pair-notice')).toHaveCount(0);
  await row('后记.md').click();
  await expect(editor).toHaveValue('尾声');
  await expect(reader).toHaveCount(0);
  await alongside('README.md');
  await expect(reader).toContainText('他坐起身来');
  await page.locator('.pair-write-tabs .pair-tab-name').first().click();
  await expect(reader).toContainText('离别');
  await page.locator('.pair-read-tabs .pair-tab-name').first().click();
  await expect(marked).toContainText('母亲给他');
  const side = page.locator('.pair-side');
  const old = await side.boundingBox();
  await page.locator('.pair-shell > .pane-resize-handle').press('ArrowLeft');
  await expect.poll(async () => (await side.boundingBox()).width).toBeGreaterThan(old.width);
  await page.locator('.pair-flip').click();
  expect((await side.boundingBox()).x).toBeLessThan((await editor.boundingBox()).x);
  await page.locator('.pair-focus').click();
  await expect(row('底本.md')).toBeHidden();
  await page.reload();
  await expect(editor).toHaveValue(files.get('README.md'));
  await expect(marked).toContainText('母亲给他');
  await expect.poll(() => page.locator('.pair-reader-scroll').evaluate(el => el.scrollTop)).toBeGreaterThan(700);
  await expect(page.locator('.pair-shell')).toHaveClass(/pair-flipped/);
  await expect(page.locator('.pair-focus')).toHaveAttribute('aria-pressed', 'true');
  await page.locator('.pair-focus').click();
  files.set('底本.md', base.replace('母亲给他', '父亲给他'));
  await page.locator('.pair-refresh').click();
  await expect(reader).toContainText('父亲给他');
  await expect(marked).toHaveCount(0);
  expect(writes).toEqual([`${workDir}/README.md`]);
  expect(errors).toEqual([]);
});

test('Pair: drag onto the right, select an excerpt and use it in a quick edit without sending', async ({ page }) => {
  const { reader, row, editor, errors, writes } = await workspace(page);
  const canvas = page.locator('.creation-wb-doc-canvas');
  await row('底本.md').dragTo(canvas, { targetPosition: { x: (await canvas.boundingBox()).width - 80, y: 190 } });
  await expect(reader).toContainText('母亲给他');
  const select = () => reader.locator('p').first().evaluate(p => { const r = document.createRange(); r.selectNodeContents(p); const s = getSelection(); s.removeAllRanges(); s.addRange(r); });
  await select();
  await page.locator('.pair-reader-quote').click();
  await expect(page.locator('.canvas-chip-doc')).toContainText('底本.md');
  await select();
  await page.locator('.pair-reader-use').click();
  await expect(page.locator('.canvas-pair-next-edit')).toContainText('底本.md');
  expect(await page.evaluate(() => [window.editRequests, window.sessionSends])).toEqual([[], []]);
  await editor.evaluate(el => { el.focus(); el.setSelectionRange(el.value.indexOf('天还没亮'), el.value.indexOf('天还没亮') + 4); el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })); });
  await page.locator('.writing-popover').getByRole('button', { name: /Condense/ }).click();
  await expect.poll(() => page.evaluate(() => window.editRequests[0]?.payload.writing?.references)).toMatchObject([{ text: '远山早早醒来，准备离开生活了十六年的村庄。' }]);
  await expect(page.locator('.canvas-pair-next-edit')).toHaveCount(0);
  await expect(editor).toHaveValue(chapter);
  expect(writes).toEqual([]);
  expect(errors).toEqual([]);
});

test('Pair: quote follows only its chapter, checks policy again on send and stays out of commands', async ({ page }) => {
  const { reader, row, alongside, errors } = await workspace(page);
  await alongside('底本.md');
  const chat = page.locator('.test-composer');
  const input = chat.locator('textarea');
  const chip = chat.locator('.canvas-chip-doc');
  const quote = async () => {
    await reader.locator('p').first().evaluate(p => { const range = document.createRange(); range.selectNodeContents(p); const s = getSelection(); s.removeAllRanges(); s.addRange(range); });
    await page.locator('.pair-reader-quote').click();
  };
  await quote();
  await expect(chip).toBeVisible();
  await row('后记.md').click();
  await expect(chip).toHaveCount(0);
  await row('README.md').click();
  await quote();
  await expect(chip).toBeVisible();
  await input.fill('/help');
  await expect(chip).toHaveCount(0);
  await input.fill('Explain');
  await input.press('Enter');
  await expect.poll(() => page.evaluate(() => window.sessionSends[0])).toContain('十六年的村庄');
  expect(await page.evaluate(() => window.sessionSends[0])).not.toContain('母亲');
  await quote();
  await expect(chip).toBeVisible();
  await page.locator('.reference-toggle').click();
  await page.locator('.ref-add > select').selectOption('底本.md');
  await page.locator('.ref-policy summary').first().click();
  await page.locator('.ref-policy select').first().selectOption('style');
  await input.fill('Do not send');
  await input.press('Enter');
  await expect(chip).toHaveCount(0);
  await expect(input).toHaveValue('Do not send');
  await page.locator('.pair-toggle').click();
  await page.locator('[data-panel="compare"]').click();
  await page.locator('.pair-reader-comparison button').first().click();
  await expect(page.locator('.pair-analysis-result')).toContainText('restricted');
  await quote();
  await expect(page.locator('.canvas-undo-toast')).toContainText('restricted');
  await expect(chip).toHaveCount(0);
  expect(await page.evaluate(() => [window.sessionSends.length, window.editRequests.length])).toEqual([1, 0]);
  expect(errors).toEqual([]);
});

test('Pair: never queue a serialized quote behind an unconfirmed session setting', async ({ page }) => {
  const { reader, alongside, row, errors } = await workspace(page);
  await alongside('底本.md');
  const input = page.locator('.test-composer textarea');
  await input.fill('Please explain');
  await reader.locator('p').first().evaluate(p => { const r = document.createRange(); r.selectNodeContents(p); getSelection().removeAllRanges(); getSelection().addRange(r); });
  await page.locator('.pair-reader-quote').click();
  await expect(page.locator('.canvas-chip-doc')).toHaveCount(1);
  await page.evaluate(async () => {
    const { yeaftSessionIdentityKey } = await import('/stores/helpers/yeaft-session-identity.js');
    const chat = window.Pinia.useChatStore();
    const key = yeaftSessionIdentityKey('writer', 'drafting');
    const pending = new Promise(resolve => { window.releaseSettings = () => { chat._sessionModelSwitchQueue.delete(key); resolve({ ok: true }); }; });
    chat._sessionModelSwitchQueue = new Map([[key, pending]]);
  });
  await input.press('Enter');
  await expect(page.locator('.test-composer [role=alert]')).toContainText('Message not sent');
  await expect(input).toHaveValue('Please explain');
  await expect(page.locator('.canvas-chip-doc')).toHaveCount(1);
  await row('后记.md').click();
  await expect(page.locator('.canvas-chip-doc')).toHaveCount(0);
  await page.evaluate(() => window.releaseSettings());
  expect(await page.evaluate(() => window.sessionSends)).toEqual([]);
  expect(errors).toEqual([]);
});

test('Pair: narrow screens stack; same file shares the draft; saved paths are not authority', async ({ page }) => {
  const { editor, reader, errors, reads } = await workspace(page, 320);
  await page.locator('.pair-toggle').click();
  await page.locator('.pair-picker input').fill('README');
  await page.locator('.pair-options button').click();
  await editor.fill('这是一段新正文。');
  await expect(reader).toHaveText('这是一段新正文。');
  expect((await reader.boundingBox()).y).toBeGreaterThan((await editor.boundingBox()).y);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  await page.locator('.pair-read-tabs .pair-add').click();
  await page.locator('.pair-options button').filter({ hasText: '底本.md' }).click();
  await expect(reader).toContainText('灶房');
  await page.evaluate(() => {
    const key = Object.keys(localStorage).find(k => k.endsWith(':pair'));
    const state = JSON.parse(localStorage.getItem(key));
    state.groups[0].tabs = ['../other/secret.md'];
    state.groups[0].active = '../other/secret.md';
    localStorage.setItem(key, JSON.stringify(state));
  });
  await page.reload();
  await expect(page.locator('.pair-side .pair-message')).toBeVisible();
  expect(reads.every(p => [workDir + '/README.md', workDir + '/底本.md'].includes(p))).toBe(true);
  expect(errors).toEqual([]);
});
