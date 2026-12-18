import { createHash } from 'node:crypto';
import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';

// Real browser and production Vue components; stub the Session and Agent transport.
import { harness, workDir } from './creation-harness.js';
const isolatedStyles = '<link rel="stylesheet" href="/styles/variables.css"><link rel="stylesheet" href="/styles/canvas.css"><link rel="stylesheet" href="/styles/creation-workbench.css">';
const siteStyles = process.env.SERVE_DIST === 'true'
  ? '<link rel="stylesheet" href="/dist/style.bundle.css">'
  : '<link rel="stylesheet" href="/styles/index.css">';
const siteHarness = harness.replace(isolatedStyles, siteStyles);
const contentHash = text => createHash('sha256').update(text).digest('hex');
const docPath = `${workDir}/README.md`;
const initial = '# The story\n\nFIRST BEFORE: This paragraph **needs** some work. :FIRST AFTER\n\nSECOND BEFORE: This paragraph needs some work. :SECOND AFTER';
async function writingFixture(page, text, width = 1150, html = harness) {
  const origin = 'https://creation-writing.test';
  const records = new Map(), writes = [], errors = [];
  page.on('console', msg => { if (msg.type() === 'error') console.error(msg.text().slice(0, 480)); });
  let disk = text;
  page.on('pageerror', e => { errors.push(String(e)); console.error(e.message); });
  await page.setViewportSize({ width, height: 840 });
  await page.route(`${origin}/**`, async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/') return route.fulfill({ body: html, contentType: 'text/html' });
    if (path === '/creation-rpc') {
      const { op, payload } = route.request().postDataJSON();
      const key = JSON.stringify([payload.creationId, payload.expectedBindingRevision, payload.filePath]);
      let data = records.get(key) || { revision: 0, state: null };
      if (op === 'set_writing_state') {
        if (payload.revision !== data.revision) return route.fulfill({ json: { ok: false, error: 'STALE' } });
        data = { revision: data.revision + 1, state: payload.state };
        records.set(key, data);
      }
      return route.fulfill({ json: { ok: true, data } });
    }
    if (path === '/workbench') {
      const msg = route.request().postDataJSON();
      if (msg.type === 'list_directory') return route.fulfill({ json: { type: 'directory_listing', entries: [{ name: 'README.md', type: 'file' }] } });
      if (msg.type === 'write_file') { disk = msg.content; writes.push(disk); }
      return route.fulfill({ json: { type: msg.type === 'read_file' ? 'file_content' : 'file_saved', success: true,
        content: disk, mtimeMs: 100 + writes.length, size: Buffer.byteLength(disk), contentHash: contentHash(disk) } });
    }
    try { await route.fulfill({ body: await readFile(new URL(`../../../web${path}`, import.meta.url)), contentType: path.endsWith('.css') ? 'text/css' : 'text/javascript' }); }
    catch { await route.fulfill({ status: 404, body: '' }); }
  });
  await page.goto(`${origin}/?writing=1&theme=${width < 400 ? 'dark' : 'light'}`);
  const editor = page.locator('.canvas-doc-editor');
  await expect(editor).toHaveValue(text);
  await expect(page.getByRole('button', { name: /Insert or edit/ })).toBeEnabled();
  const select = snippet => editor.evaluate((el, str) => {
    el.focus(); const start = el.value.lastIndexOf(str); el.setSelectionRange(start, start + str.length);
    el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  }, snippet);
  const complete = async (revisedText, mode = 'replace') => page.evaluate(({ revisedText, mode }) => window.emitEdit('inline_edit_complete',
    { status: 'completed', mode, canApply: mode !== 'diagnose', revisedText }), { revisedText, mode });
  return { editor, select, complete, errors, writes, records, desk: page.locator('.writing-desk'), popup: page.locator('.writing-popover') };
}

test('Creation reader and editor keep their layout with the full site stylesheet', async ({ page }, testInfo) => {
  expect(siteHarness).toContain(siteStyles);
  const html = siteHarness.replace('</head>', '<style>.test-composer{display:none}</style></head>');
  const { editor } = await writingFixture(page, '# 河岸\n\n渡船靠岸时，天刚亮。\n\n她收好船票，沿着石阶走上码头。', 1064, html);
  await page.evaluate(async () => (await import('/utils/i18n.js')).setLocale('zh-CN'));
  const toolbar = page.locator('.canvas-toolbar');
  await toolbar.locator('.canvas-doc-tree-toggle[aria-pressed="true"]').click();
  await toolbar.getByRole('button', { name: '阅读', exact: true }).click();
  for (const [theme, width] of [['dark', 1064], ['light', 1064], ['dark', 320]]) {
    await page.setViewportSize({ width, height: 630 });
    await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
    await expect(page.locator('.canvas-doc-content')).toContainText('渡船靠岸');
    await page.screenshot({ path: testInfo.outputPath(`reader-${theme}-${width}.png`), animations: 'disabled' });
    await expect(toolbar).toHaveCSS('display', 'flex');
    await expect(toolbar.locator('.canvas-seg-btn.active')).toHaveCSS('appearance', 'none');
    expect(await page.locator('.canvas-doc-scroll').evaluate(el => parseFloat(getComputedStyle(el).paddingLeft))).toBeGreaterThan(0);
    expect(await toolbar.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  }
  await toolbar.getByRole('button', { name: '编辑', exact: true }).click();
  await expect(editor).toHaveCSS('resize', 'none');
  await toolbar.locator('.reference-toggle').click();
  await expect(page.locator('.writing-rail')).toHaveCSS('display', 'flex');
});

test('Creation document tree resizes, remembers its width and yields to focus and drawer layouts', async ({ page }) => {
  const { errors } = await writingFixture(page, initial);
  const handle = page.getByRole('separator', { name: 'Resize document tree' });
  const tree = page.locator('.creation-wb-doc-tree');
  const checkWidth = async width => {
    await expect(handle).toHaveAttribute('aria-valuenow', String(width));
    await expect(tree).toHaveCSS('width', `${width}px`);
  };
  await checkWidth(220);
  await expect(tree).toHaveId(await handle.getAttribute('aria-controls'));
  const { x, y, width, height } = await handle.boundingBox();
  await page.mouse.move(x + width / 2, y + height / 2);
  await page.mouse.down();
  await page.mouse.move(x + width / 2 + 80, y + height / 2);
  await page.mouse.up();
  await checkWidth(300);
  await handle.press('ArrowRight');
  await checkWidth(316);
  await page.reload();
  await checkWidth(316);
  await page.locator('.focus-writing').click();
  await expect(handle).toBeHidden();
  await expect(tree).toBeHidden();
  await page.locator('.focus-writing').click();
  await handle.press('End');
  await checkWidth(460);
  await page.setViewportSize({ width: 920, height: 840 });
  await checkWidth(360);
  await page.setViewportSize({ width: 320, height: 840 });
  await expect(tree).toBeHidden();
  await page.locator('.canvas-doc-tree-toggle').click();
  await expect(tree).toBeVisible();
  await expect(handle).toBeHidden();
  await page.setViewportSize({ width: 1150, height: 840 });
  await checkWidth(460);
  await handle.dblclick();
  await checkWidth(220);
  await handle.press('ArrowLeft');
  await checkWidth(204);
  await handle.press('Home');
  await checkWidth(220);
  expect(errors).toEqual([]);
});

for (const width of [1150, 320]) test(`Inline writing: preview and accept only the second occurrence, undo after typing (${width})`, async ({ page }) => {
  const sentence = 'The meeting took place at noon.';
  const text = `${sentence}\n\n${sentence}`;
  const { editor, select, complete, desk, popup, writes, errors } = await writingFixture(page, text, width);
  await select(sentence);
  await popup.getByRole('button', { name: /Condense/ }).click();
  await expect(desk).toContainText('Generating');
  await expect.poll(() => page.evaluate(() => window.editRequests[0]?.payload)).toMatchObject({ selectedText: sentence,
    modelSessionId: 'drafting', writing: { mode: 'replace', before: sentence + '\n\n', after: '', references: [] } });
  await complete('We met at noon.');
  await expect(desk.locator('.writing-accept')).toBeEnabled();
  await expect(page.locator('.writing-preview')).toContainText('We met at noon.');
  expect(writes).toEqual([]);
  await expect(editor).toHaveValue(text);
  await desk.locator('.writing-accept').click();
  await expect(editor).toHaveValue(`${sentence}\n\nWe met at noon.`);
  await editor.press('Control+End');
  await page.keyboard.insertText(' More.');
  await desk.getByRole('button', { name: 'Undo acceptance' }).click();
  await expect(editor).toHaveValue(text + ' More.');
  expect(errors).toEqual([]);
});

test('Inline writing: marker confirmation, continued typing, refresh and isolated batch retry', async ({ page }) => {
  const text = '【通知】 a@b.test https://example.test/ 【景：quoted example】\n' + '第一句。'.repeat(490);
  const { editor, desk, popup, writes, records, select, complete, errors } = await writingFixture(page, text);
  await editor.press('Control+End');
  await page.keyboard.insertText('【景：入夜，最多40字】');
  await editor.press('Control+Enter');
  await expect(editor).toHaveValue(text);
  await page.keyboard.insertText('夜色初临。');
  await editor.press('Control+/');
  const search = popup.getByRole('searchbox');
  await search.fill('zhuanchang');
  await search.press('Shift+Enter');
  await expect(editor).toBeFocused();
  await page.keyboard.insertText('下一幕。');
  await page.keyboard.insertText('【补：衔接】');
  await editor.press('Control+Enter');
  await page.keyboard.insertText('结尾。');
  for (const [snippet, intent] of [['【通知】', 'Shorten the notice'], ['下一幕。', 'Clarify the transition']]) {
    await select(snippet);
    await popup.getByRole('button', { name: 'Custom instruction' }).click();
    await popup.locator('textarea').fill(intent);
    await popup.getByRole('button', { name: 'Add to queue' }).click();
  }
  await editor.press('Control+End');
  await page.keyboard.insertText('尾声。');
  await expect.poll(() => [...records.values()].find(x => x.state.tasks)?.state.tasks.length).toBe(5);
  await expect.poll(() => writes.at(-1)).toBe(text + '夜色初临。下一幕。结尾。尾声。');
  expect(await page.evaluate(() => window.editRequests)).toEqual([]);
  await page.reload();
  await page.getByRole('button', { name: 'Writing queue 5' }).click();
  await expect(desk.locator('.writing-list')).toHaveCount(5);
  await desk.getByRole('button', { name: 'Run chapter' }).click();
  const requests = () => page.evaluate(() => window.editRequests.map(x => x.payload.writing?.mode));
  await expect.poll(requests).toEqual(['replace']);
  await complete('通知');
  await expect.poll(requests).toEqual(['replace', 'insert']);
  await page.evaluate(() => window.emitEdit('inline_edit_complete', { status: 'failed', error: 'test interruption' }));
  await expect.poll(requests).toEqual(['replace', 'insert', 'insert']);
  await complete('新的一天。', 'insert');
  await expect.poll(requests).toEqual(['replace', 'insert', 'insert', 'replace']);
  await complete('下一场。');
  await expect.poll(requests).toHaveLength(5);
  await complete('入夜。', 'insert');
  await expect(desk).toContainText('Failed');
  await desk.getByRole('button', { name: 'Run chapter' }).click();
  await expect.poll(requests).toHaveLength(6);
  await complete('太阳落下了。', 'insert');
  await expect(desk.locator('.writing-list').filter({ hasText: 'For review' })).toHaveCount(5);
  const rows = desk.locator('.writing-list');
  await rows.nth(0).locator('input').check();
  await rows.nth(3).locator('input').check();
  await desk.getByRole('button', { name: 'Accept safe edits' }).click();
  await expect(rows).toHaveCount(3);
  for (let i = 0; i < 3; i++) {
    await rows.first().locator('button').click();
    await desk.getByRole('button', { name: 'Reject' }).click();
  }
  await expect(rows).toHaveCount(0);
  await expect(editor).toHaveValue(text.replace('【通知】', '通知') + '太阳落下了。夜色初临。下一幕。结尾。尾声。');
  expect(errors).toEqual([]);
});

test('Inline writing: diagnosis is read-only and refinement stays on the moved range', async ({ page }) => {
  const text = 'The meeting took place at noon.';
  const { editor, desk, popup, select, complete, writes } = await writingFixture(page, text);
  await select(text);
  await popup.getByRole('button', { name: /Diagnose/ }).click();
  await expect.poll(() => page.evaluate(() => window.editRequests.length)).toBe(1);
  await complete('The opening can be shorter.', 'diagnose');
  await expect(desk.locator('.writing-accept')).toHaveCount(0);
  await desk.getByRole('button', { name: 'Draft the change' }).click();
  await expect.poll(() => page.evaluate(() => window.editRequests[1]?.payload.writing.previous)).toContain('opening');
  await complete('The meeting was at noon.');
  await desk.getByPlaceholder(/Shorter/).fill('再短些');
  await desk.getByRole('button', { name: 'Rewrite / refine' }).click();
  await expect.poll(() => page.evaluate(() => window.editRequests[2]?.payload.writing)).toMatchObject({ feedback: '再短些', previous: 'The meeting was at noon.' });
  expect(writes).toEqual([]);
  await editor.press('Control+Home');
  await page.keyboard.insertText('Intro.\n\nAnother paragraph.\n\n');
  await complete('Noon.');
  await desk.locator('.writing-accept').click();
  await expect(editor).toHaveValue('Intro.\n\nAnother paragraph.\n\nNoon.');
});

test('Creation opens in Edit and resumes the last workspace, document and mode without overriding explicit opens', async ({ page }) => {
  const origin = 'https://creation-resume.test';
  let chapterAvailable = true;
  let chapterReadable = true;
  const reads = [];
  await page.route(`${origin}/**`, async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/') return route.fulfill({ body: harness, contentType: 'text/html' });
    if (path === '/workbench') {
      const request = route.request().postDataJSON();
      if (request.type === 'list_directory') {
        const entries = [{ name: 'README.md', type: 'file' }];
        if (chapterAvailable) entries.push({ name: 'Chapter 2.md', type: 'file' });
        return route.fulfill({ json: { entries } });
      }
      if (request.type === 'read_file') {
        reads.push(request.filePath);
        if (!chapterReadable && request.filePath.endsWith('/Chapter 2.md')) return route.fulfill({ json: { error: 'Document could not be read' } });
        const content = `# ${request.filePath.split('/').at(-1)}\n\nFrom ${request.workDir}`;
        return route.fulfill({ json: { content, mtimeMs: 100, size: Buffer.byteLength(content), contentHash: contentHash(content) } });
      }
      return route.fulfill({ json: {} });
    }
    const types = { js: 'text/javascript', css: 'text/css' };
    try { await route.fulfill({ body: await readFile(new URL(`../../../web${path}`, import.meta.url)), contentType: types[path.split('.').at(-1)] }); }
    catch { await route.fulfill({ status: 404, body: '' }); }
  });
  await page.setViewportSize({ width: 1100, height: 850 });
  await page.goto(origin);
  const editor = page.locator('.canvas-doc-editor');
  const reader = page.locator('.canvas-doc-content');
  // Creation documents open ready to write.
  await expect(editor).toHaveValue(/From \/workspace\/story/);
  await page.evaluate(() => window.openCreationTarget('other'));
  await expect(editor).toHaveValue(/From \/workspace\/other/);
  await page.getByRole('button', { name: 'Chapter 2.md', exact: true }).click();
  await expect(editor).toHaveValue('# Chapter 2.md\n\nFrom /workspace/other');
  await page.getByRole('button', { name: 'Read', exact: true }).click();
  await expect(reader).toContainText('From /workspace/other');

  reads.length = 0;
  await page.reload();
  // The chosen mode and document come back after a reload.
  await expect(reader).toContainText('Chapter 2.md');
  await expect(editor).toHaveCount(0);
  expect(reads).toEqual(['/workspace/other/Chapter 2.md']);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await expect(editor).toHaveValue('# Chapter 2.md\n\nFrom /workspace/other');
  await page.getByRole('tab', { name: /Sources/ }).click();
  await page.reload();
  await expect(page.getByRole('tab', { name: /Sources/ })).toHaveAttribute('aria-selected', 'true');

  await page.goto(`${origin}/?account=someone-else`);
  await expect(editor).toHaveValue(/From \/workspace\/story/);
  await page.goto(origin);
  await expect(page.getByRole('tab', { name: /Sources/ })).toHaveAttribute('aria-selected', 'true');
  await page.goto(`${origin}/?open=story`);
  await expect(editor).toHaveValue(/From \/workspace\/story/);
  await page.getByRole('button', { name: 'Chapter 2.md', exact: true }).click();
  await expect(editor).toHaveValue(/Chapter 2\.md/);

  await page.setViewportSize({ width: 320, height: 850 });
  chapterReadable = false;
  await page.reload();
  const error = page.getByRole('alert').filter({ hasText: 'Document could not be read' });
  await expect(error).toBeVisible();
  await error.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(error).toBeVisible();
  await error.getByRole('button', { name: 'Show folders', exact: true }).click();
  await page.getByRole('button', { name: 'README.md', exact: true }).click();
  await expect(editor).toHaveValue(/README\.md/);
  await page.getByRole('button', { name: 'Show folders', exact: true }).click();
  chapterReadable = true;
  await page.getByRole('button', { name: 'Chapter 2.md', exact: true }).click();
  await expect(editor).toHaveValue(/Chapter 2\.md/);

  await page.goto(`${origin}/?binding=rev-story-2`);
  await expect(editor).toHaveValue(/README\.md/);
  chapterAvailable = false;
  reads.length = 0;
  await page.goto(origin);
  await expect(editor).toHaveValue(/README\.md/);
  expect(reads).toEqual(['/workspace/story/README.md']);
});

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
    const brief = 'Keep the narrator close to the scene.';
    const requests = [];
    const retries = [];
    let releaseBriefRead;
    let holdBriefRead = false;
    const briefReadGate = new Promise(resolve => { releaseBriefRead = resolve; });
    const scope = width <= 720 ? 'rewrite_selection' : 'rewrite_doc';
    const addVersion = ({ id, label, source = 'manual', status = 'ready', modelRef = null, content = '', ...meta }) => {
      const record = {
        id, creationId: 'story', bindingRevision: 'rev-story-1', filePath: 'README.md',
        label, note: '', source, status, byteLength: Buffer.byteLength(content),
        contentHash: contentHash(content), wordCount: content.trim() ? content.trim().split(/\s+/).length : 0,
        createdAt: new Date(Date.now() + versions.size * 10).toISOString(), finishedAt: new Date().toISOString(),
        ...(modelRef ? { modelRef } : {}),
        ...meta, content,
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
          return route.fulfill({ json: { type: 'directory_listing', entries: [{ name: 'README.md', type: 'file' }, { name: 'brief.md', type: 'file' }] } });
        }
        if (msg.type === 'read_file') {
          const isBrief = msg.filePath.endsWith('/brief.md');
          if (isBrief && holdBriefRead) await briefReadGate;
          const text = isBrief ? brief : disk;
          return route.fulfill({ json: { type: 'file_content', content: text, mtimeMs, size: Buffer.byteLength(text), contentHash: contentHash(text) } });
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
          const list = [...versions.values()].reverse().filter(ver => ver.filePath === p.filePath).map(({ content: _c, ...meta }) => meta);
          return route.fulfill({ json: { ok: true, data: { bindingRevision: 'rev-story-1', scope: 'current', filePath: p.filePath, versions: list, nextCursor: null, archivedCount: 0 } } });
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
          requests.push(p);
          const created = (p.models || []).map((m, idx) => {
            const fragment = `Generated by ${m.modelRef}: ${p.prompt}.`;
            const selection = p.mode === 'rewrite_selection';
            const rec = addVersion({
              id: `gen-${idx + 1}`,
              batchId: p.batchId, ordinal: idx, mode: p.mode, effort: m.effort,
              baseContentHash: contentHash(p.baseContent),
              ...(selection ? {
                selectionStart: p.selectionStart, selectionEnd: p.selectionEnd,
                selectionOriginal: p.baseContent.slice(p.selectionStart, p.selectionEnd),
                candidateFragment: fragment,
              } : {}),
              label: m.label || m.modelRef,
              source: 'model',
              status: idx === 1 ? 'failed' : 'ready',
              modelRef: m.modelRef,
              content: selection
                ? p.baseContent.slice(0, p.selectionStart) + fragment + p.baseContent.slice(p.selectionEnd)
                : `# Chapter 1\n\n${fragment}`,
            });
            const { content: _c, ...meta } = rec;
            return meta;
          });
          return route.fulfill({ json: { ok: true, data: { batchId: p.batchId, bindingRevision: 'rev-story-1', deduplicated: false, versions: created } } });
        }
        if (msg.op === 'continue_doc_version') {
          retries.push(p);
          const original = versions.get(p.versionId);
          const updated = addVersion({ ...original, status: 'ready', id: 'gen-2-retried',
            batchId: p.batchId, reviewBatchId: original.batchId, sourceVersionId: original.id,
            label: 'Model B — retried', createdAt: new Date(Date.now() + 1_000).toISOString(),
          });
          const { content: _content, ...meta } = updated;
          return route.fulfill({ json: { ok: true, data: { batchId: p.batchId, versions: [meta] } } });
        }
        if (msg.op === 'apply_doc_version') {
          expect(p.expectedContentHash).toBe(contentHash(disk));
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
    await expect(panel.getByText('Opening with vivid rain on the glass.', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Edit', exact: true }).click();

    // Pick a paragraph into the main draft (Insert when Edit already set a caret).
    await panel.getByRole('tab', { name: 'Paragraphs', exact: true }).click();
    await expect(panel.locator('.canvas-versions-para-card')).toHaveCount(3);
    await panel.locator('.canvas-versions-para-card').nth(1).getByRole('button', { name: /^(Insert|Append)$/ }).click();

    if (width <= 720) {
      await page.locator('.canvas-versions-narrow-tabs').getByRole('tab', { name: 'Draft', exact: true }).click();
    }
    await expect(editor).toHaveValue(/Opening with vivid rain on the glass\./);

    // Undo restores previous draft cleanly
    await page.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect(editor).not.toHaveValue(/Opening with vivid rain on the glass\./);

    const original = await editor.inputValue();
    const originalPassage = 'Opening draft paragraph.';
    if (scope === 'rewrite_selection') {
      await editor.evaluate((input, text) => {
        const start = input.value.indexOf(text);
        input.focus();
        input.setSelectionRange(start, start + text.length);
        input.dispatchEvent(new Event('click', { bubbles: true }));
      }, originalPassage);
    }
    if (width <= 720) {
      await page.locator('.canvas-versions-narrow-tabs').getByRole('tab', { name: 'Reference', exact: true }).click();
    }
    await panel.getByRole('button', { name: 'Multi-model', exact: true }).click();
    const rewriteDoc = panel.getByRole('radio', { name: 'Rewrite doc' });
    const rewriteSelection = panel.getByRole('radio', { name: 'Rewrite selection' });
    await expect(scope === 'rewrite_selection' ? rewriteSelection : rewriteDoc).toBeChecked();
    if (scope === 'rewrite_selection') {
      await rewriteDoc.click();
      await expect(rewriteDoc).toBeChecked();
      await rewriteSelection.click();
    }
    const modelChecks = panel.locator('.canvas-versions-model-check input[type="checkbox"]');
    await expect(modelChecks).toHaveCount(3);
    for (const model of await modelChecks.all()) await model.check();
    await panel.getByLabel('Effort for Model C').selectOption('max');
    await panel.locator('.canvas-versions-gen-form > textarea').fill('Sharper tension');
    await panel.locator('.canvas-versions-refs-toggle').click();
    await panel.getByRole('checkbox', { name: /brief\.md/ }).check();
    await panel.locator('input[type="file"]').setInputFiles({
      name: 'voice.txt', mimeType: 'text/plain', buffer: Buffer.from('Keep the prose terse.'),
    });
    await expect(panel.locator('.canvas-versions-ref-chip-name')).toHaveText('voice.txt');
    await panel.getByRole('button', { name: 'Generate 3 versions', exact: true }).click();
    const stage = page.getByRole('dialog', { name: 'Multi-model compare & merge' });
    await expect(stage).toBeVisible();
    // Two candidates produced text; the failed one keeps its Retry next to the grid.
    const columns = stage.locator('.canvas-fuse-col-head');
    const failed = stage.locator('.canvas-fuse-problem');
    await expect(columns).toHaveCount(2);
    await expect(failed).toHaveCount(1);
    await expect(columns.nth(1)).toContainText('max');
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      mode: scope, baseContent: original, referenceFiles: ['brief.md'],
      referenceAttachments: [{ name: 'voice.txt', content: 'Keep the prose terse.' }],
    });
    expect(disk).toBe(original);
    await page.reload();
    await expect(stage).toBeVisible();
    await expect(columns).toHaveCount(2);
    await expect(failed).toHaveCount(1);

    // An explicit Session result must supersede the remembered compare stage.
    addVersion({ id: 'session-single', batchId: 'session-new', label: 'Fresh Session result', source: 'model', content: 'New single-model draft.' });
    await page.evaluate(() => window.focusSessionBatch('session-new', 1));
    await expect(stage).toBeHidden();
    await expect(panel).toContainText('Fresh Session result');
    await expect(panel.getByText('New single-model draft.', { exact: true })).toBeVisible();
    await page.evaluate(batchId => window.focusSessionBatch(batchId, 3), requests[0].batchId);
    await expect(stage).toBeVisible();
    await failed.getByRole('button', { name: 'Retry', exact: true }).click();
    await expect(failed).toHaveCount(0);
    await expect(columns).toHaveCount(3);
    await expect(columns.nth(1)).toContainText('Model B — retried');
    expect(retries).toHaveLength(1);
    expect(retries[0]).toMatchObject({ versionId: 'gen-2', batchId: expect.any(String) });
    expect(retries[0].batchId).not.toBe(requests[0].batchId);

    await stage.getByRole('tab', { name: 'Diff', exact: true }).click();
    await expect(stage.locator('.canvas-versions-diff-body')).toContainText('Sharper tension');
    if (scope === 'rewrite_selection') {
      expect(requests[0].baseContent.slice(requests[0].selectionStart, requests[0].selectionEnd)).toBe(originalPassage);
      await stage.getByRole('tab', { name: 'Compare & merge', exact: true }).click();
      await stage.locator('.canvas-fuse-cell[role="button"]').first().click();
      await expect(stage.locator('.canvas-fuse-cell[aria-pressed="true"]')).toHaveCount(1);
      await stage.getByRole('button', { name: 'Apply merged draft', exact: true }).click();
    } else {
      await stage.getByRole('button', { name: 'Use whole version', exact: true }).first().click();
    }
    const generated = 'Generated by provider/model-a: Sharper tension.';
    await expect.poll(() => disk).toBe(scope === 'rewrite_selection'
      ? original.replace(originalPassage, generated)
      : `# Chapter 1\n\n${generated}`);
    expect([...versions.values()].some(entry => entry.source === 'auto-backup' && entry.content === original)).toBe(true);

    // Keep the target read pending until the requested batch is already cached.
    for (const ordinal of [0, 1]) addVersion({ id: `brief-${ordinal}`, filePath: 'brief.md',
      batchId: 'brief-compare', ordinal, label: `Brief candidate ${ordinal + 1}`, source: 'model', content: 'Reviewed brief.' });
    holdBriefRead = true;
    const briefVersions = page.waitForResponse(res => res.url().endsWith('/creation-rpc')
      && res.request().postDataJSON().op === 'list_doc_versions'
      && res.request().postDataJSON().payload.filePath === 'brief.md');
    await page.evaluate(() => window.focusSessionBatch('brief-compare', 2, 'brief.md'));
    await briefVersions;
    await expect(page.getByRole('status').filter({ hasText: 'Loading file' })).toBeVisible();
    releaseBriefRead();
    await expect(stage).toBeVisible();
    await expect(columns).toHaveCount(2);
    await expect(columns.first()).toContainText('Brief candidate 1');
  });
}

const mergeChapter = {
  original: ['天黑前，林墨和大宝在院门口看天。', '雨桐喊他们进屋吃饭。'].join('\n\n'),
  a: [
    '天快黑了，西边的山头只剩一道暗红的边。',
    '陆大宝蹲在院门口，仰头看着天，脖子都仰酸了。',
    '林墨站在他身边，目光落在远处的晒谷场上。',
    '“墨子，看啥呢？”陆大宝揉着后颈问。',
    '林墨收回目光，神色平静：“大宝哥，咱们可能碰上个好机会。”',
    '林雨桐从灶房探出头来，鼻尖上蹭了一道灰：“哥，吃饭了！”',
    '林墨顺手接过她手里的粗瓷碟子，曲指在她鼻尖上点了一下：“蹭灰了。进屋，边吃边聊。”',
    '林雨桐抬起手背往鼻尖上一抹，吐了下舌头，跟着两个哥哥进了屋。',
  ].join('\n\n'),
  b: [
    '天快黑了，头顶只有两片灰扑扑的秋云慢吞吞往南飘，连只归巢的山雀都没有。',
    '陆大宝仰得脖子发酸，低下头揉了揉后颈：“墨子，看啥呢？”',
    '林墨收回目光，转头看他，平静道：“大宝哥，咱们可能碰上个好机会。”',
    '灶房门帘一掀，林雨桐端着碟子出来，鼻尖上蹭了道灰：“开饭啦！”',
    '林墨接过碟子，点了点她的鼻尖：“蹭灰了。进屋，边吃边聊。”',
  ].join('\n\n'),
  d: [
    '天色暗下来，西山顶上最后一点红也褪了。',
    '陆大宝仰得脖子发酸，低下头揉了揉后颈，侧脸问：“墨子，看啥呢？”',
    '林墨收回目光，转头看向身旁的大宝哥，神色平静。',
    '“大宝哥，咱们可能碰上个好机会。”',
    '“哥！吃饭了！”林雨桐在屋里喊。',
    '林墨应了一声，和大宝一前一后进了屋。',
  ].join('\n\n'),
};

for (const [theme, width] of [['light', 1440], ['dark', 1440], ['dark', 320]]) {
  test(`Creation compare & merge opens in one click and resumes a half-finished merge in ${theme} at ${width}px`, async ({ page }) => {
    const narrow = width <= 720;
    let disk = mergeChapter.original;
    let mtimeMs = 100;
    const versions = new Map();
    const addVersion = ({ id, content = '', status = 'ready', ...meta }) => {
      const record = {
        id, creationId: 'story', bindingRevision: 'rev-story-1', filePath: 'README.md', note: '', status,
        byteLength: Buffer.byteLength(content), contentHash: contentHash(content), wordCount: content.length,
        createdAt: new Date(Date.now() + versions.size * 10).toISOString(), finishedAt: new Date().toISOString(),
        ...meta, content,
      };
      versions.set(id, record);
      return record;
    };
    const model = { source: 'model', batchId: 'merge-batch', mode: 'rewrite_doc', baseContentHash: contentHash(disk), prompt: '加强画面感' };
    addVersion({ ...model, id: 'cand-a', ordinal: 0, label: 'Carbon High', effort: 'high', modelRef: 'p/carbon', content: mergeChapter.a });
    addVersion({ ...model, id: 'cand-b', ordinal: 1, label: 'DeepSeek Flash Max', effort: 'max', modelRef: 'p/deepseek', content: mergeChapter.b });
    addVersion({ ...model, id: 'cand-c', ordinal: 2, label: 'GPT-6.2 Astra Max', effort: 'max', modelRef: 'p/gpt', status: 'failed', errorCode: 'model_failed' });
    addVersion({ ...model, id: 'cand-d', ordinal: 3, label: 'Neon XHigh', effort: 'xhigh', modelRef: 'p/neon', content: mergeChapter.d });

    await page.setViewportSize({ width, height: 900 });
    const origin = 'https://creation-merge.test';
    await page.route(`${origin}/**`, async route => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/') return route.fulfill({ body: harness, contentType: 'text/html' });
      if (path === '/workbench') {
        const msg = route.request().postDataJSON();
        if (msg.type === 'list_directory') return route.fulfill({ json: { entries: [{ name: 'README.md', type: 'file' }] } });
        if (msg.type === 'read_file') {
          return route.fulfill({ json: { content: disk, mtimeMs, size: Buffer.byteLength(disk), contentHash: contentHash(disk) } });
        }
        return route.fulfill({ json: {} });
      }
      if (path === '/creation-rpc') {
        const msg = route.request().postDataJSON();
        const p = msg.payload || {};
        if (msg.op === 'list_doc_versions') {
          const list = [...versions.values()].reverse().filter(ver => ver.filePath === p.filePath).map(({ content: _c, ...meta }) => meta);
          return route.fulfill({ json: { ok: true, data: { bindingRevision: 'rev-story-1', scope: 'current', filePath: p.filePath, versions: list, nextCursor: null, archivedCount: 0 } } });
        }
        if (msg.op === 'get_doc_version') {
          return route.fulfill({ json: { ok: true, data: { version: versions.get(p.versionId), archived: false, bindingRevision: 'rev-story-1' } } });
        }
        if (msg.op === 'create_doc_version') {
          const { content: _c, ...meta } = addVersion({ id: p.versionId || `merged-${versions.size}`, label: p.label, source: 'manual', content: p.content });
          return route.fulfill({ json: { ok: true, data: { version: meta, deduplicated: false, bindingRevision: 'rev-story-1' } } });
        }
        if (msg.op === 'apply_doc_version') {
          expect(p.expectedContentHash).toBe(contentHash(disk));
          addVersion({ id: `bak-${versions.size}`, label: 'Backup', source: 'auto-backup', content: disk });
          disk = versions.get(p.versionId).content;
          mtimeMs += 100;
          return route.fulfill({ json: { ok: true, data: {
            applied: true, bindingRevision: 'rev-story-1', filePath: 'README.md', versionId: p.versionId,
            content: disk, mtimeMs, size: Buffer.byteLength(disk), contentHash: contentHash(disk), backupIds: [], createdBackupIds: [],
          } } });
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
    const shot = async name => {
      if (process.env.CREATION_SHOTS_DIR) {
        await page.screenshot({ path: `${process.env.CREATION_SHOTS_DIR}/${name}-${theme}-${width}.png` });
      }
    };

    // Creation opens ready to write, and the latest batch is one click away.
    const editor = page.locator('.canvas-doc-editor');
    await expect(editor).toHaveValue(mergeChapter.original);
    const entry = page.locator('.canvas-fuse-trigger');
    await expect(entry).toContainText('Compare & merge');
    await expect(entry).toContainText('3');
    await entry.click();
    const stage = page.getByRole('dialog', { name: 'Multi-model compare & merge' });
    await expect(stage).toBeVisible();
    await expect(stage.locator('.canvas-fuse-col-head')).toHaveCount(3);
    await expect(stage.locator('.canvas-fuse-problem')).toContainText('GPT-6.2 Astra Max');

    // Rows follow the story, not paragraph numbers: every model's “opportunity” line sits in one row.
    const beat = stage.locator('.canvas-fuse-row', { hasText: '林墨收回目光，神色平静' });
    await expect(beat).toHaveCount(1);
    await expect(beat.locator('.canvas-fuse-cell').nth(1)).toContainText('转头看他');
    await expect(beat.locator('.canvas-fuse-cell').nth(2)).toContainText('转头看向身旁的大宝哥');
    await expect(beat.locator('.canvas-fuse-cell').nth(2)).toContainText('咱们可能碰上个好机会');

    await stage.locator('.canvas-fuse-col-head').first().getByRole('button', { name: 'Use as base', exact: true }).click();
    const progress = stage.locator('.canvas-fuse-progress');
    await expect(progress).toContainText('8/8 paragraphs merged');
    const dishRow = stage.locator('.canvas-fuse-row', { hasText: '粗瓷碟子' });
    if (narrow) await stage.getByRole('tab', { name: /DeepSeek Flash Max/ }).click();
    const pickedB = dishRow.locator('.canvas-fuse-cell').nth(1);
    await pickedB.click();
    await expect(pickedB).toHaveAttribute('aria-pressed', 'true');
    await expect(dishRow.locator('.canvas-fuse-result')).toContainText('B · picked');

    const firstResult = stage.locator('.canvas-fuse-row').first().locator('.canvas-fuse-result');
    await firstResult.getByRole('button', { name: 'Edit merged paragraph 1', exact: true }).click();
    const rowEditor = stage.getByRole('textbox', { name: 'Edit merged paragraph 1' });
    await rowEditor.fill('暮色压下来，西山只剩一线红。');
    await rowEditor.press('Control+Enter');
    await expect(firstResult).toContainText('Edited');
    await expect(firstResult).toContainText('暮色压下来');

    if (!narrow) {
      // Keyboard: move down a beat and press 3 to take D's version of it.
      const dinnerRow = stage.locator('.canvas-fuse-row', { hasText: '林雨桐从灶房探出头来' });
      await beat.locator('.canvas-fuse-cell').first().focus();
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('3');
      await expect(dinnerRow.locator('.canvas-fuse-cell').nth(2)).toHaveAttribute('aria-pressed', 'true');
      await page.keyboard.press('Control+z');
      await expect(dinnerRow.locator('.canvas-fuse-cell').nth(2)).toHaveAttribute('aria-pressed', 'false');
    }
    await shot('merge');

    // Leaving halfway keeps the merge; the toolbar offers to resume it.
    await stage.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(stage).toBeHidden();
    await expect(entry).toContainText('Resume merge');
    await expect(entry).toContainText('8/8');
    await page.reload();
    await expect(editor).toHaveValue(mergeChapter.original);
    await expect(entry).toContainText('Resume merge');
    await shot('toolbar');
    await entry.click();
    await expect(pickedB).toHaveAttribute('aria-pressed', 'true');
    await expect(firstResult).toContainText('暮色压下来');

    // Reloading with the stage open reopens it in place.
    await page.reload();
    await expect(stage).toBeVisible();
    await expect(pickedB).toHaveAttribute('aria-pressed', 'true');

    await stage.getByRole('button', { name: 'Apply merged draft', exact: true }).click();
    await expect.poll(() => disk).toMatch(/^暮色压下来，西山只剩一线红。\n\n陆大宝蹲在院门口/);
    expect(disk).toContain('林墨接过碟子，点了点她的鼻尖');
    expect(disk).not.toContain('粗瓷碟子');
    expect(disk.endsWith('跟着两个哥哥进了屋。')).toBe(true);
    await expect(stage).toBeHidden();
    await expect(editor).toHaveValue(disk);
    await expect(entry).toContainText('Compare & merge');
    await expect(entry).not.toContainText('Resume');
  });
}

// Cosmos maps workbench surfaces to sheer glass tokens; full-pane overlays must still hide what is underneath.
const cosmosHarness = siteHarness
  .replace('</head>', '<style>.cosmos-workbench-host > #app {flex:1;min-height:0}</style></head>')
  .replace('<body><div id="app"></div>', '<body><aside class="cosmos-drawer is-workbench-split" data-planet-theme="earth" style="--c-panel-w:100vw;animation:none"><div class="cosmos-drawer-body is-workbench-split"><div class="cosmos-drawer-chat">Planet chat</div><div class="cosmos-workbench-host"><div id="app"></div></div></div></aside>');

// Toolbar menus drop down over the document area, which the open compare stage covers; they must
// open above the stage and stay clickable.
async function expectToolbarMenusAboveStage(page, shot = async () => {}) {
  const toolbar = page.locator('.canvas-toolbar');
  const topmost = selector => page.evaluate(sel => [...document.querySelectorAll(`${sel} [role="menuitem"]`)].map(item => {
    const box = item.getBoundingClientRect();
    return Boolean(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)?.closest(sel));
  }), selector);

  await toolbar.locator('.canvas-status-pill').click();
  const statusMenu = page.locator('.canvas-status-menu');
  await expect(statusMenu.getByRole('menuitem', { name: 'In review', exact: true })).toBeVisible();
  const statusHits = await topmost('.canvas-status-menu');
  expect(statusHits.length).toBeGreaterThanOrEqual(3);
  expect(statusHits.every(Boolean)).toBe(true);
  await shot('status-menu');
  await statusMenu.getByRole('menuitem', { name: 'In review', exact: true }).click();
  await expect(statusMenu).toHaveCount(0);
  await expect(toolbar.locator('.canvas-status-pill')).toHaveText(/In review/);

  const more = toolbar.getByRole('button', { name: 'More', exact: true });
  await more.click();
  const moreHits = await topmost('.canvas-more-menu');
  expect(moreHits.length).toBeGreaterThanOrEqual(3);
  expect(moreHits.every(Boolean)).toBe(true);
  await more.click();
  await expect(page.locator('.canvas-more-menu')).toHaveCount(0);
}

for (const width of [1440, 1920]) {
  test(`Creation compare stage covers the editor and Versions panel inside the Cosmos drawer at ${width}px`, async ({ page }) => {
    expect(cosmosHarness).toContain(siteStyles);
    expect(cosmosHarness).toContain('<div class="cosmos-workbench-host"><div id="app"></div>');
    const disk = '# Chapter 1\n\nUNDERLYING EDITOR TEXT that must stay hidden behind the compare stage.\n\n## Scene 2\n\nMore covered text.';
    const versions = ['Carbon High', 'DeepSeek Flash Max', 'Neon XHigh'].map((label, ordinal) => {
      const content = `# Chapter 1\n\nCandidate ${ordinal + 1} from ${label}.`;
      return {
        id: `cand-${ordinal + 1}`, creationId: 'story', bindingRevision: 'rev-story-1', filePath: 'README.md',
        batchId: 'cosmos-batch', ordinal, mode: 'rewrite_doc', label, source: 'model', status: 'ready',
        modelRef: `provider/model-${ordinal + 1}`, effort: 'high', byteLength: Buffer.byteLength(content),
        contentHash: contentHash(content), wordCount: 6, baseContentHash: contentHash(disk),
        createdAt: new Date(Date.now() + ordinal).toISOString(), finishedAt: new Date().toISOString(), content,
      };
    });
    await page.setViewportSize({ width, height: 900 });
    const origin = 'https://creation-cosmos.test';
    await page.route(`${origin}/**`, async route => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/') return route.fulfill({ body: cosmosHarness, contentType: 'text/html' });
      if (path === '/workbench') {
        const msg = route.request().postDataJSON();
        if (msg.type === 'list_directory') return route.fulfill({ json: { type: 'directory_listing', entries: [{ name: 'README.md', type: 'file' }] } });
        if (msg.type === 'read_file') {
          return route.fulfill({ json: { type: 'file_content', content: disk, mtimeMs: 100, size: Buffer.byteLength(disk), contentHash: contentHash(disk) } });
        }
        return route.fulfill({ json: {} });
      }
      if (path === '/creation-rpc') {
        const msg = route.request().postDataJSON();
        const p = msg.payload || {};
        if (msg.op === 'list_doc_versions') {
          const list = p.filePath === 'README.md' ? versions.map(({ content: _c, ...meta }) => meta).reverse() : [];
          return route.fulfill({ json: { ok: true, data: { bindingRevision: 'rev-story-1', scope: 'current', filePath: p.filePath, versions: list, nextCursor: null, archivedCount: 0 } } });
        }
        if (msg.op === 'get_doc_version') {
          return route.fulfill({ json: { ok: true, data: { version: versions.find(ver => ver.id === p.versionId), archived: false, bindingRevision: 'rev-story-1' } } });
        }
        return route.fulfill({ json: { ok: true, data: {} } });
      }
      const types = { js: 'text/javascript', css: 'text/css' };
      try { await route.fulfill({ body: await readFile(new URL(`../../../web${path}`, import.meta.url)), contentType: types[path.split('.').at(-1)] }); }
      catch { await route.fulfill({ status: 404, body: '' }); }
    });
    await page.goto(`${origin}/?theme=dark`);

    await page.locator('.canvas-versions-trigger').click();
    const panel = page.locator('.canvas-versions-panel');
    await expect(panel).toBeVisible();
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    await expect(page.locator('.canvas-doc-editor')).toHaveValue(/UNDERLYING EDITOR TEXT/);
    // The outline navigates the document underneath, so it closes and its button goes away under the stage.
    const outline = page.locator('.canvas-toolbar').getByRole('button', { name: /Outline/ });
    await outline.click();
    await expect(page.locator('.canvas-toc-rail')).toBeVisible();
    await page.evaluate(() => window.focusSessionBatch('cosmos-batch', 3));
    const stage = page.getByRole('dialog', { name: 'Multi-model compare & merge' });
    await expect(stage).toBeVisible();
    await expect(outline).toHaveCount(0);
    await expect(page.locator('.canvas-toc-rail')).toHaveCount(0);
    await expect(stage.locator('.canvas-fuse-col-head')).toHaveCount(3);
    const beat = stage.locator('.canvas-fuse-row', { hasText: 'Candidate 1 from Carbon High.' });
    await expect(beat).toContainText('Candidate 3 from Neon XHigh.');

    const coverage = await page.evaluate(() => {
      const stageEl = document.querySelector('.canvas-compare-stage');
      const stageBox = stageEl.getBoundingClientRect();
      const alpha = color => {
        const match = color.match(/rgba?\(([^)]+)\)/);
        if (!match) return 0;
        const parts = match[1].split(/[\s,/]+/).filter(Boolean);
        return parts.length > 3 ? Number(parts[3]) : 1;
      };
      const probes = ['.canvas-doc-editor', '.canvas-versions-panel'].map(selector => {
        const box = document.querySelector(selector).getBoundingClientRect();
        const x = Math.max(box.left, stageBox.left) + 12;
        const y = Math.max(box.top, stageBox.top) + Math.min(box.height, stageBox.height) / 2;
        return { selector, covered: Boolean(document.elementFromPoint(x, y)?.closest('.canvas-compare-stage')) };
      });
      return {
        backgroundAlpha: alpha(getComputedStyle(stageEl).backgroundColor),
        headerAlpha: alpha(getComputedStyle(document.querySelector('.canvas-fuse-head')).backgroundColor),
        probes,
      };
    });
    expect(coverage.probes).toEqual([
      { selector: '.canvas-doc-editor', covered: true },
      { selector: '.canvas-versions-panel', covered: true },
    ]);
    expect(coverage.backgroundAlpha).toBe(1);
    expect(coverage.headerAlpha).toBe(1);

    await expectToolbarMenusAboveStage(page);
    await expect(stage).toBeVisible();
  });
}

// Classic split: the Creation sits in the real workbench panel shell, whose left edge resizes the panel.
const panelHarness = siteHarness
  .replace('</head>', '<style>.workbench-panel .test-composer{display:none}</style></head>')
  .replace('<body><div id="app"></div>', '<body style="display:flex"><main style="flex:1;min-width:0">Session chat</main><div class="workbench-panel expanded" style="width:720px;flex-shrink:0"><div class="workbench-content"><div id="app"></div></div><div class="resize-handle"></div></div>');

for (const theme of ['light', 'dark']) {
  test(`Creation keeps the panel edge draggable and its chrome compact during compare & merge in ${theme}`, async ({ page }) => {
    expect(panelHarness).toContain('<div class="resize-handle"></div>');
    expect(panelHarness).toContain(siteStyles);
    const disk = mergeChapter.original;
    const versions = [['cand-a', 'Carbon High', mergeChapter.a], ['cand-b', 'DeepSeek Flash Max', mergeChapter.b],
      ['cand-c', 'GPT-6.2 Astra Max', ''], ['cand-d', 'Neon XHigh', mergeChapter.d]].map(([id, label, content], ordinal) => ({
      id, creationId: 'story', bindingRevision: 'rev-story-1', filePath: 'README.md', batchId: 'merge-batch', ordinal,
      mode: 'rewrite_doc', label, source: 'model', status: content ? 'ready' : 'failed', errorCode: content ? undefined : 'model_failed',
      modelRef: `p/${id}`, effort: 'max', byteLength: Buffer.byteLength(content), contentHash: contentHash(content),
      wordCount: content.length, baseContentHash: contentHash('an older draft'),
      createdAt: new Date(Date.now() + ordinal).toISOString(), finishedAt: new Date().toISOString(), content,
    }));
    await page.setViewportSize({ width: 1200, height: 900 });
    const origin = 'https://creation-panel.test';
    await page.route(`${origin}/**`, async route => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/') return route.fulfill({ body: panelHarness, contentType: 'text/html' });
      if (path === '/workbench') {
        const msg = route.request().postDataJSON();
        if (msg.type === 'list_directory') return route.fulfill({ json: { entries: [{ name: 'README.md', type: 'file' }] } });
        if (msg.type === 'read_file') {
          return route.fulfill({ json: { content: disk, mtimeMs: 100, size: Buffer.byteLength(disk), contentHash: contentHash(disk) } });
        }
        return route.fulfill({ json: {} });
      }
      if (path === '/creation-rpc') {
        const msg = route.request().postDataJSON();
        const p = msg.payload || {};
        if (msg.op === 'list_doc_versions') {
          const list = p.filePath === 'README.md' ? versions.map(({ content: _c, ...meta }) => meta).reverse() : [];
          return route.fulfill({ json: { ok: true, data: { bindingRevision: 'rev-story-1', scope: 'current', filePath: p.filePath, versions: list, nextCursor: null, archivedCount: 0 } } });
        }
        if (msg.op === 'get_doc_version') {
          return route.fulfill({ json: { ok: true, data: { version: versions.find(ver => ver.id === p.versionId), archived: false, bindingRevision: 'rev-story-1' } } });
        }
        return route.fulfill({ json: { ok: true, data: {} } });
      }
      const types = { js: 'text/javascript', css: 'text/css' };
      try { await route.fulfill({ body: await readFile(new URL(`../../../web${path}`, import.meta.url)), contentType: types[path.split('.').at(-1)] }); }
      catch { await route.fulfill({ status: 404, body: '' }); }
    });
    await page.goto(`${origin}/?theme=${theme}`);
    const shot = async name => {
      if (process.env.CREATION_SHOTS_DIR) await page.screenshot({ path: `${process.env.CREATION_SHOTS_DIR}/${name}-${theme}.png` });
    };
    await expect(page.locator('.canvas-doc-editor')).toHaveValue(disk);

    // Empty media views stay out of the way; the document toolbar fits on one row.
    await expect(page.locator('.creation-wb-tabs [role="tab"]')).toHaveText([/Docs/, /Sources/]);
    const toolbar = page.locator('.canvas-toolbar');
    await expect(toolbar.getByRole('button', { name: 'Aa', exact: true })).toHaveCount(0);
    const rowTops = () => toolbar.evaluate(bar => [...bar.querySelectorAll('button')]
      .filter(btn => btn.offsetParent).map(btn => Math.round(btn.getBoundingClientRect().top + btn.offsetHeight / 2)));
    const singleRow = tops => tops.length >= 5 && Math.max(...tops) - Math.min(...tops) <= 2;
    expect(singleRow(await rowTops())).toBe(true);

    // Font size lives in the "···" menu now.
    await toolbar.getByRole('button', { name: 'More', exact: true }).click();
    const typography = page.getByRole('group', { name: 'Typography' });
    await expect(typography.locator('.canvas-zoom-readout')).toHaveText('16px');
    await typography.getByRole('menuitem', { name: 'Zoom in', exact: true }).click();
    await expect(typography.locator('.canvas-zoom-readout')).toHaveText('17px');
    await page.keyboard.press('Escape');
    await expect(typography).toHaveCount(0);

    await page.locator('.canvas-versions-trigger').click();
    await expect(page.locator('.canvas-versions-narrow-tabs')).toBeVisible();
    await page.locator('.canvas-fuse-trigger').click();
    const stage = page.getByRole('dialog', { name: 'Multi-model compare & merge' });
    await expect(stage).toBeVisible();
    await expect(stage.getByRole('tab', { name: /DeepSeek Flash Max/ })).toBeVisible();
    // The Draft / Reference switcher is covered by the stage, so it goes away.
    await expect(page.locator('.canvas-versions-narrow-tabs')).toHaveCount(0);
    // The failed candidate and its Retry share the header row instead of taking a row of their own.
    const failed = stage.locator('.canvas-compare-header .canvas-fuse-problem');
    await expect(failed).toContainText('GPT-6.2 Astra Max');
    await expect(failed).toHaveAttribute('title', /model_failed/);
    await expect(failed.getByRole('button', { name: 'Retry', exact: true })).toBeVisible();
    expect(singleRow(await rowTops())).toBe(true);
    await shot('panel-compare');
    await expectToolbarMenusAboveStage(page, name => shot(`panel-${name}`));
    await expect(stage).toBeVisible();

    // Every point along the panel's left edge reaches the resize handle, including over the
    // Creation topbar, the compare stage and its footer.
    const edge = await page.evaluate(() => {
      const panel = document.querySelector('.workbench-panel').getBoundingClientRect();
      const misses = [];
      for (let y = Math.ceil(panel.top) + 1; y < panel.bottom - 1; y += 8) {
        for (const dx of [2, 5]) {
          const hit = document.elementFromPoint(panel.left + dx, y);
          if (!hit?.classList.contains('resize-handle')) misses.push({ dx, y, hit: hit?.className || hit?.tagName || null });
        }
      }
      const handle = document.querySelector('.resize-handle');
      return { misses, cursor: getComputedStyle(handle).cursor, width: handle.getBoundingClientRect().width };
    });
    expect(edge.misses).toEqual([]);
    expect(edge.cursor).toBe('col-resize');
    expect(edge.width).toBeGreaterThanOrEqual(6);
    await stage.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(stage).toBeHidden();
    await expect(page.locator('.canvas-versions-narrow-tabs')).toBeVisible();
  });
}
