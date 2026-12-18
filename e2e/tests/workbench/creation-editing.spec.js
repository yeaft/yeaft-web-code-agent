import { createHash } from 'node:crypto';
import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';

// Real browser and production Vue components; stub the Session and Agent transport.
import { harness, workDir } from './creation-harness.js';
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
