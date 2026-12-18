import { test, expect } from '@playwright/test';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCreationService } from '../../../agent/yeaft/creations/service.js';
import { harness } from './creation-harness.js';

// Real Vue -> real Agent, SQLite and Responses adapter. Only the socket hop,
// workbench disk and the model itself are fixtures. No operator credentials.
const sentence = 'The grant was approved on Monday, on Monday.';
const shorter = 'The grant was approved on Monday.';
const origin = 'https://inline-author.test';
const hash = text => createHash('sha256').update(text).digest('hex');
async function writingFixture(page, body, run, { project, answer = shorter, sources = {} } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'creation-author-'));
  const story = join(dir, 'story');
  const calls = [], writes = [], errors = [];
  let disk = body, mtimeMs = 100, service;
  const archive = { text: '# Ada\nThe teacher.\n\n# Lin\nThe visitor.\n' };
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  const provider = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const request = JSON.parse(raw);
    calls.push(request);
    await wait;
    const text = request.instructions?.includes('Mode: diagnose') ? 'Repeated weekday in the last clause.' : answer;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = data => res.write(`event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`);
    send({ type: 'response.output_text.delta', delta: text });
    send({ type: 'response.completed', response: { status: 'completed', output: [] } });
    res.end();
  });
  try {
    await new Promise((resolve, reject) => provider.once('error', reject).listen(0, '127.0.0.1', resolve));
    await mkdir(story);
    await writeFile(join(dir, 'config.json'), JSON.stringify({ primaryModel: 'test/author', providers: [{ name: 'test',
      protocol: 'openai-responses', apiKey: 'fixture-only', baseUrl: `http://127.0.0.1:${provider.address().port}/v1`, models: ['author'] }] }));
    service = createCreationService({ yeaftDir: dir, emitEvent: async event => {
      if (event.type.startsWith('inline_edit')) await page.evaluate(e => window.writingEvent(e), event);
    } });
    const { workspaceBindingRevision: binding } = service.store.createCreation({ id: 'story', rootDir: story });
    if (project) service.request({ op: 'set_writing_state', payload: { creationId: 'story', filePath: null,
      expectedBindingRevision: binding, revision: 0, state: project } });
    page.on('pageerror', error => { errors.push(error.message); console.error(error.stack); });
    await page.exposeFunction('writingRPC', async ({ op, payload }) => {
      try {
        const { modelSessionId, ...args } = payload;
        return { ok: true, data: await service.request({ op, payload: args, meta: { modelSessionId, targetClientId: 'fixture' } }) };
      } catch (error) { return { ok: false, error: error.message, errorCode: error.code }; }
    });
    await page.route(`${origin}/**`, async route => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/') return route.fulfill({ contentType: 'text/html', body: harness.replace('</head>', '<link rel="stylesheet" href="/styles/controls.css"></head>') });
      if (path === '/creation-rpc') return route.fulfill({ json: { ok: true, data: { versions: [], batches: [] } } });
      if (path === '/workbench') {
        const msg = route.request().postDataJSON();
        const source = msg.filePath?.split('/').at(-1);
        if (Object.hasOwn(sources, source)) {
          const info = () => ({ size: Buffer.byteLength(sources[source]), contentHash: hash(sources[source]) });
          if (msg.type === 'write_file') {
            expect(msg.creationId).toBe('story');
            expect(msg.expectedBindingRevision).toBe(binding);
            expect(msg.expectedWritingLocks).toEqual([]);
            expect(msg.referenceWrite).toBe(true);
            if (msg.expectedContentHash !== hash(sources[source])) return route.fulfill({ json: { type: 'file_saved', error: 'STALE' } });
            sources[source] = msg.content;
            return route.fulfill({ json: { type: 'file_saved', success: true, ...info() } });
          }
          if (info().size >= 10 * 1024 * 1024) expect(msg.creationReference).toBe(true);
          return route.fulfill({ json: { type: 'file_content', content: sources[source], ...info() } });
        }
        if (msg.filePath === 'people.md') {
          expect(msg.creationId).toBe('story');
          expect(msg.expectedBindingRevision).toBe(binding);
          if (msg.type === 'write_file') {
            expect(msg.expectedContentHash).toBe(hash(archive.text));
            expect(msg.expectedWritingLocks).toEqual([]);
            archive.text = msg.content;
          }
          return route.fulfill({ json: { type: msg.type === 'read_file' ? 'file_content' : 'file_saved', success: true,
            content: archive.text, contentHash: hash(archive.text), requestedFilePath: msg.filePath, size: Buffer.byteLength(archive.text) } });
        }
        if (msg.type === 'list_directory') return route.fulfill({ json: { type: 'directory_listing', entries: ['README.md', ...Object.keys(sources)].map(name => ({ type: 'file', name })) } });
        if (msg.type === 'write_file') {
          expect(msg.expectedContentHash).toBe(hash(disk));
          disk = msg.content;
          writes.push(disk);
          mtimeMs += 100;
        }
        const info = { mtimeMs, size: Buffer.byteLength(disk), contentHash: hash(disk) };
        return route.fulfill({ json: msg.type === 'read_file' ? { type: 'file_content', content: disk, ...info } : { type: 'file_saved', success: true, ...info } });
      }
      if (!/\.(js|css)$/.test(path)) return route.fulfill({ status: 404 });
      try { return await route.fulfill({ body: await readFile(new URL(`../../../web${path}`, import.meta.url)),
        contentType: path.endsWith('.css') ? 'text/css' : 'text/javascript' }); } catch { return route.fulfill({ status: 404 }); }
    });
    await page.goto(`${origin}/?binding=${encodeURIComponent(binding)}&theme=${page.viewportSize().width < 400 ? 'dark' : 'light'}`);
    const editor = page.locator('.canvas-doc-editor');
    const selectLast = async (target = sentence) => editor.evaluate((el, text) => {
      el.focus();
      const i = el.value.lastIndexOf(text);
      el.setSelectionRange(i, i + text.length);
      el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    }, target);
    const snapshot = () => service.request({ op: 'get_writing_state', payload: { creationId: 'story', expectedBindingRevision: binding, filePath: 'README.md' } }).state;
    await expect(editor).toHaveValue(body.replace(/\r\n?/g, '\n'));
    await expect(page.locator('.inline-library')).toBeAttached();
    const changeOtherTab = state => service.request({ op: 'set_writing_state', payload: { creationId: 'story',
      expectedBindingRevision: binding, filePath: 'README.md', revision: 0, state } });
    const libraryState = () => service.request({ op: 'get_writing_state', payload: { creationId: 'story', expectedBindingRevision: binding, filePath: null } }).state?.library;
    await run({ calls, writes, release, editor, selectLast, snapshot, changeOtherTab, libraryState, archive });
    expect(errors).toEqual([]);
  } finally {
    release();
    await page.close();
    await service?.close();
    provider.closeAllConnections();
    await new Promise(resolve => provider.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
}

test('inline: real Responses wire, duplicate range rebases, accepts and undoes only AI text', async ({ page }) => {
  const body = `${sentence}\nKeep me\n${sentence}\nTail.`;
  const raw = body.replaceAll('\n', '\r\n');
  await writingFixture(page, raw, async ({ calls, release, editor, selectLast, snapshot }) => {
    await selectLast('Keep me');
    const popup = page.locator('.writing-popover');
    await popup.getByRole('button', { name: 'Run options' }).click();
    await popup.getByRole('button', { name: 'Keep exact text' }).click();
    await expect.poll(() => snapshot()?.locks.length).toBe(1);
    await editor.press('Control+End');
    await page.keyboard.insertText('!');
    await expect.poll(() => snapshot()?.baseline).toBe(raw + '!');
    expect(snapshot().locks[0].conflict).not.toBe(true);
    await selectLast();
    await page.locator('.inline-action-quick').filter({ hasText: 'Condense' }).click();
    await expect.poll(() => calls.length).toBe(1);
    expect(calls[0].model).toBe('author');
    expect(JSON.stringify(calls[0])).toContain('Mode: replace');
    await editor.focus();
    await editor.press('Control+Home');
    await page.keyboard.insertText('New.\nMore.\n');
    release();
    const accept = page.locator('.writing-accept');
    await expect(accept).toBeEnabled();
    await expect(editor).toBeFocused();
    await expect(editor).toHaveValue(`New.\nMore.\n${body}!`);
    await accept.click();
    await expect(editor).toHaveValue(`New.\nMore.\n${sentence}\nKeep me\n${shorter}\nTail.!`);
    await editor.press('Control+End');
    await page.keyboard.insertText(' Added later.');
    await page.locator('.writing-desk').getByRole('button', { name: /Undo/i }).click();
    await expect(editor).toHaveValue(`New.\nMore.\n${body}! Added later.`);
    await expect.poll(() => snapshot()?.history.length).toBe(0);
    expect(snapshot().baseline).toBe(`New.\r\nMore.\r\n${raw}! Added later.`);
  });
});

test('inline: ambiguous alias pauses before the provider, filtered flashback and lock survive review', async ({ page }) => {
  const line = '老师：“明天见。”';
  const body = '她在门口停下。\n' + line;
  const answer = line + '他抬了抬手。';
  const person = (id, label, aliases, facts = []) => ({ id, kind: 'character', label, aliases, facts });
  const project = { schema: 1, prefs: { fiction: true }, library: {
    scenes: { 'README.md': { viewpoint: 'a', timeline: 'flashback', storyTime: 1, progress: 5 } },
    items: [person('a', '观察者', []), person('b', '林先生', ['老师'], [
      { text: '抬手告别', knowledge: 'public' }, { text: 'FUTURE_SECRET', knowledge: 'public', storyTime: 2 },
      { text: 'PRIVATE_SECRET', knowledge: 'restricted', knownTo: ['b'] },
    ]), person('c', '陈先生', ['老师'], [{ text: 'OTHER_TEACHER', knowledge: 'public' }])],
  } };
  await writingFixture(page, body, async ({ calls, editor, selectLast, release, snapshot }) => {
    await selectLast(line);
    const popup = page.locator('.writing-popover');
    await popup.getByRole('button', { name: 'Run options' }).click();
    await popup.getByRole('button', { name: 'Keep exact text' }).click();
    await expect.poll(() => snapshot()?.locks.length).toBe(1);
    await selectLast(line);
    await editor.press('Control+/');
    await popup.getByRole('searchbox').fill('neixin');
    await popup.getByRole('searchbox').press('Enter');
    await popup.getByRole('button', { name: 'Generate now' }).click();
    const desk = page.locator('.writing-desk');
    await expect(desk.getByRole('button', { name: /陈先生/ })).toBeVisible();
    expect(calls).toHaveLength(0);
    await desk.getByRole('button', { name: /林先生/ }).click();
    await expect.poll(() => calls.length).toBe(1);
    const wire = JSON.stringify(calls[0]);
    expect(wire).toContain('抬手告别');
    expect(wire).toContain('can see or hear');
    expect(wire).not.toMatch(/FUTURE_SECRET|PRIVATE_SECRET|OTHER_TEACHER/);
    release();
    await expect(page.locator('.writing-preview mark')).toHaveText(answer);
    await expect(editor).toHaveValue(body);
    await desk.locator('.writing-accept').click();
    await expect(editor).toHaveValue(body + '他抬了抬手。');
    await expect.poll(() => snapshot()?.locks[0].original).toBe(line);
  }, { project, answer });
});

test('inline: IME and literal text stay untouched, confirmed note is separate from the manuscript export', async ({ page }) => {
  const body = '【通知】 writer@example.org https://example.org/a/ 【景：示例】\n';
  await writingFixture(page, body, async ({ editor, snapshot, calls }) => {
    await editor.press('Control+End');
    await page.keyboard.insertText('【景：入夜】');
    await editor.dispatchEvent('keydown', { key: 'Enter', ctrlKey: true, isComposing: true });
    await expect(editor).toHaveValue(body + '【景：入夜】');
    await editor.press('Control+Enter');
    await expect(editor).toHaveValue(body);
    await page.keyboard.insertText('后来写的正文');
    await expect.poll(() => snapshot()?.tasks.length).toBe(1);
    await page.getByRole('button', { name: 'Writing queue 1' }).click();
    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Export manuscript' }).click();
    expect(await readFile(await (await download).path(), 'utf8')).toBe(body + '后来写的正文');
    expect(calls).toEqual([]);
    await page.locator('.writing-list button').click();
    await page.getByRole('button', { name: 'Restore as plain text' }).click();
    await expect(editor).toHaveValue(body + '【景：入夜】后来写的正文');
  });
});

test('inline: conflicting tab can export unsynced tasks and reload locks without replacing the draft', async ({ page }) => {
  await writingFixture(page, sentence, async ({ editor, changeOtherTab, selectLast, snapshot }) => {
    changeOtherTab({ schema: 1, baseline: sentence, tasks: [], locks: [
      { id: 'keep', level: 'fixed', start: 0, end: sentence.length, original: sentence },
    ], history: [], net: 0 });
    await selectLast();
    const popup = page.locator('.writing-popover');
    await popup.getByRole('button', { name: 'Custom instruction' }).click();
    await popup.locator('textarea').fill('Review dates');
    await popup.getByRole('button', { name: 'Add to queue' }).click();
    await page.getByRole('button', { name: /Writing queue 1/ }).click();
    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Export local queue and references' }).click();
    const backup = JSON.parse(await readFile(await (await download).path(), 'utf8'));
    expect(backup.document.tasks[0].instruction).toContain('Review dates');
    page.once('dialog', dialog => dialog.accept());
    await page.getByRole('button', { name: 'Load synced version' }).click();
    await expect(page.getByRole('button', { name: 'Unlock' })).toBeVisible();
    await expect(editor).toHaveValue(sentence);
    expect(snapshot().tasks).toEqual([]);
    await selectLast();
    await popup.getByRole('button', { name: /Condense/ }).click();
    await expect(page.locator('.writing-desk')).toContainText('violates a lock');
  });
});

test('inline: editing the target while waiting retains both texts but blocks acceptance', async ({ page }) => {
  await writingFixture(page, sentence, async ({ editor, selectLast, release, calls }) => {
    await selectLast();
    await page.locator('.inline-action-quick').filter({ hasText: 'Condense' }).click();
    await expect.poll(() => calls.length).toBe(1);
    await editor.fill('The author rewrote this instead.');
    release();
    await expect(page.locator('.writing-accept')).toBeDisabled();
    await expect(page.locator('.writing-desk')).toContainText('Nothing overwritten');
    await expect(page.locator('.writing-desk')).toContainText(shorter);
    await expect(editor).toHaveValue('The author rewrote this instead.');
  });
});

test('inline: changing the speaker discards the inferred person and the old private candidate', async ({ page }) => {
  const body = '“It is time.”';
  const project = { schema: 1, prefs: { fiction: true }, library: {
    scenes: { 'README.md': { viewpoint: 'a', speaker: 'a' } },
    items: [
      { kind: 'character', id: 'a', label: 'Ada', facts: [{ knowledge: 'restricted', knownTo: ['a'], text: 'ADA_ONLY' }] },
      { kind: 'character', id: 'b', label: 'Lin', facts: [{ knowledge: 'public', text: 'LIN_VOICE' }] },
    ],
  } };
  await writingFixture(page, body, async ({ release, calls, selectLast }) => {
    await selectLast(body);
    release();
    await page.locator('.inline-action-quick').filter({ hasText: 'Adjust tone' }).click();
    const desk = page.locator('.writing-desk');
    await expect(desk.locator('.writing-accept')).toBeEnabled();
    expect(JSON.stringify(calls[0])).toContain('ADA_ONLY');
    const panel = desk.locator('.inline-library');
    await panel.locator('summary').first().click();
    await panel.getByText('Narrative scope for this document').click();
    await panel.getByLabel('Speaker').selectOption('b');
    await panel.getByRole('button', { name: 'Save scope' }).click();
    await expect(desk.locator('.writing-accept')).toBeDisabled();
    await desk.getByRole('button', { name: 'Rewrite / refine' }).click();
    await expect.poll(() => calls.length).toBe(2);
    expect(JSON.stringify(calls[1])).toContain('LIN_VOICE');
    expect(JSON.stringify(calls[1])).not.toContain('ADA_ONLY');
  }, { project, answer: 'ADA_ONLY draft' });
});

test('inline: approve a grounded change and preview before updating one Markdown section', async ({ page }) => {
  const body = 'Ada took the train. Lin stayed here.';
  const answer = JSON.stringify([
    { kind: 'character', label: 'Lin', evidence: 'Lin stayed here.', text: 'Stayed behind', basis: 'fact' },
    { kind: 'character', label: 'Ada', evidence: 'Ada took the train.', text: 'Travelled by train', basis: 'fact' },
  ]);
  await writingFixture(page, body, async ({ release, libraryState, archive, editor, selectLast }) => {
    await selectLast(body);
    await editor.press('Escape');
    await page.getByRole('button', { name: 'Writing queue 0' }).click();
    const panel = page.locator('.inline-library');
    await panel.locator('summary').first().click();
    await panel.getByText('Bind existing Markdown').click();
    await panel.getByLabel(/Markdown path relative/).fill('people.md');
    await panel.getByRole('button', { name: 'Read headings' }).click();
    for (const name of ['Ada', 'Lin']) await panel.getByRole('checkbox', { name }).check();
    await panel.getByRole('button', { name: 'Confirm binding' }).click();
    await expect(panel.locator('details.inline-library-card')).toHaveCount(2);
    release();
    await panel.getByRole('button', { name: /Extract candidates/ }).click();
    await panel.getByRole('button', { name: 'Reject candidate' }).first().click();
    await panel.getByRole('button', { name: 'Review candidate' }).click();
    await panel.getByLabel('Save to').selectOption({ label: 'Ada — people.md' });
    await panel.getByLabel('Knowledge scope').selectOption('public');
    await panel.getByRole('button', { name: 'Confirm and save entry' }).click();
    await panel.locator('details.inline-library-card > summary').filter({ hasText: 'Ada' }).click();
    await panel.getByRole('button', { name: 'Preview write-back' }).click();
    await expect(panel.getByRole('button', { name: 'Confirm Markdown write-back' })).toBeVisible();
    expect(archive.text).not.toContain('Travelled');
    await panel.getByRole('button', { name: 'Confirm Markdown write-back' }).click();
    await expect(panel).toContainText('Written to Markdown');
    expect(archive.text).toMatch(/Ada[\s\S]*Travelled by train[\s\S]*# Lin/);
    expect(archive.text).not.toContain('Stayed behind');
    await expect.poll(() => libraryState()?.items[0].facts[0]?.origin.quote).toBe('Ada took the train.');
    expect(libraryState().items[1].facts).toEqual([]);
    await expect(editor).toHaveValue(body);
  }, { answer });
});

const openRefs = page => page.locator('.reference-toggle').click();
const pin = (page, path) => page.locator('.ref-add > select').selectOption(path);
const mark = (el, text) => el.evaluate((node, target) => {
  node.focus();
  const start = node.value.lastIndexOf(target);
  if (start < 0) throw new Error('Missing fixture excerpt');
  node.setSelectionRange(start, start + target.length);
  node.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
}, text);

test('reference panes: drag, keyboard, reset, restore and keep manuscript space with versions open', async ({ page }) => {
  await page.setViewportSize({ width: 1580, height: 840 });
  await writingFixture(page, sentence, async ({ snapshot, editor }) => {
    await openRefs(page);
    const rail = page.locator('.writing-rail'), grip = page.locator('.writing-resize');
    const widths = el => el.evaluate(node => node.offsetWidth);
    async function drag(handle, dx) {
      const { x, y, width, height } = await handle.boundingBox();
      await page.mouse.move(x + width / 2, y + height / 2);
      await page.mouse.down();
      await page.mouse.move(x + width / 2 + dx, y + height / 2, { steps: 4 });
      await page.mouse.up();
    }
    await expect(grip).toBeVisible();
    await drag(grip, -80);
    await expect.poll(() => widths(rail)).toBe(420);
    await grip.press('ArrowRight');
    await expect.poll(() => snapshot()?.board.width).toBe(404);
    await page.reload();
    await expect.poll(() => widths(rail)).toBe(404);
    await page.locator('.canvas-versions-trigger').click();
    const side = page.locator('.canvas-side-resize'), versions = page.locator('.canvas-versions-panel');
    await expect(side).toBeVisible();
    await drag(side, 40);
    await expect.poll(() => widths(versions)).toBe(400);
    await side.dblclick();
    await expect.poll(() => widths(versions)).toBe(440);
    await grip.press('End');
    expect(await widths(page.locator('.canvas-doc-scroll'))).toBeGreaterThanOrEqual(340);
    await page.setViewportSize({width: 1150, height: 840});
    await expect(side).toBeHidden();
    await expect(grip).toBeVisible();
    await grip.press('Home');
    await expect.poll(() => widths(versions)).toBe(340);
    await expect(rail).toBeVisible();
    await expect(editor).toHaveValue(sentence);
    await page.locator('.focus-writing').click();
    await expect(page.getByRole('separator')).toHaveCount(0);
    await page.locator('.focus-writing').click();
    await page.setViewportSize({width: 320, height: 760});
    await expect(page.getByRole('separator')).toHaveCount(0);
  });
});

test('references: reconnecting to a read-only Agent keeps the unsaved source draft without downgrading the write', async ({page}) => {
  const sources = { 'notes.txt': 'original' };
  await writingFixture(page, sentence, async () => {
    await openRefs(page);
    await pin(page, 'notes.txt');
    await page.locator('.ref-start-edit').click();
    await page.locator('.ref-edit').fill('keep this edit');
    await page.evaluate(() => window.useReadOnlyReferenceAgent());
    await page.locator('.ref-save').click();
    await expect(page.locator('.ref-notice')).toContainText('Update the Agent');
    await expect(page.locator('.ref-edit')).toHaveValue('keep this edit');
    expect(sources['notes.txt']).toBe('original');
  }, { sources });
});

test('reference limit: a 10 MiB UTF-8 plan supports local edits, never saves an unreadable oversized file', async ({page}) => {
  test.setTimeout(90000);
  const limit = 10 * 1024 * 1024;
  const tail = '\r\n# Last\r\nEnd\r\n';
  const line = '文'.repeat(85) + '\n';
  const rest = limit - Buffer.byteLength(tail);
  const prefix = line.repeat(Math.floor(rest / 256)) + 'x'.repeat(rest % 256);
  const sources = { 'plan.md': prefix + tail };
  await writingFixture(page, sentence, async ({ editor }) => {
    await openRefs(page);
    await pin(page, 'plan.md');
    const cards = page.locator('.ref-card');
    await cards.first().locator('.ref-headings').selectOption('0', { timeout: 30000 });
    await expect(cards.last().locator('.ref-text')).toHaveValue('End\n');
    await cards.last().locator('.ref-start-edit').click();
    await cards.last().locator('.ref-edit').fill('# Last\nEnd!\n');
    await cards.last().locator('.ref-save').click();
    await expect(page.locator('.ref-notice')).toContainText('10 MiB');
    expect(sources['plan.md'] === prefix + tail).toBe(true);
    await cards.last().locator('.ref-edit').fill('# Last\n完\n');
    await cards.last().locator('.ref-save').click();
    await expect.poll(() => sources['plan.md'] === prefix + tail.replace('End', '完')).toBe(true);
    await expect(editor).toHaveValue(sentence);
    sources['plan.md'] += 'x';
    await page.locator('.ref-refresh').click();
    await expect(cards.first()).toContainText('10 MiB', { timeout: 20000 });
    await expect(cards.first().locator('.ref-text')).toHaveCount(0);
  }, { sources });
});

test('reference J/L: compose across three sources, update only second heading, stale external edit keeps both sides', async ({ page }) => {
  const sources = { 'story.md': '# Day\r\nFirst\r\n# Day\r\nSecond\r\n# End\r\nLater', 'speaker.md': 'Ada: careful', 'world.txt': 'A quiet room' };
  await writingFixture(page, sentence, async ({ editor, selectLast, release, calls, snapshot }) => {
    await openRefs(page);
    await pin(page, 'story.md');
    const cards = page.locator('.ref-card');
    await cards.first().locator('.ref-headings').selectOption('1');
    const second = cards.nth(1);
    await expect(second.locator('.ref-text')).toHaveValue('Second\n');
    await expect(second.locator('.ref-fold')).toContainText('Day');
    // The title is in the card header, but all offsets still include its CRLF.
    await mark(second.locator('.ref-text'),'econ');
    await second.locator('.ref-clip').click();
    await expect(cards.last().locator('.ref-text')).toHaveValue('econ');
    await cards.last().locator('.ref-more summary').click();
    await cards.last().locator('.ref-unpin').click();
    for (const [path, part] of [['speaker.md','careful'],['world.txt','quiet']]) {
      await pin(page,path);
      await expect(cards.last().locator('.ref-text')).toHaveValue(sources[path]);
      await mark(cards.last().locator('.ref-text'), part);
      await cards.last().locator('.ref-clip').click();
      await expect(cards.last().locator('.ref-text')).toHaveValue(part);
    }
    await expect(cards).toHaveCount(6);
    sources['story.md'] = 'Intro\r\n' + sources['story.md'].replace('First\r\n# Day', 'First\r\n# Night');
    await page.locator('.ref-refresh').click();
    await expect(second.locator('.ref-text')).toHaveValue('Second\n');
    await expect(second.locator('.ref-fold')).toContainText('Night');
    await second.locator('.ref-start-edit').click();
    await expect(second.locator('.ref-edit')).toHaveValue('# Night\nSecond\n');
    await second.locator('.ref-edit').fill('# Night\nRevised\n');
    await second.locator('.ref-save').click();
    await expect(second.locator('.ref-edit')).toHaveCount(0);
    expect(sources['story.md']).toBe('Intro\r\n# Day\r\nFirst\r\n# Night\r\nRevised\r\n# End\r\nLater');
    await expect(editor).toHaveValue(sentence);
    await editor.press('Control+End');
    await page.keyboard.insertText(' More.');
    await selectLast();
    await page.locator('.inline-action-quick').filter({ hasText: 'Condense' }).click();
    await expect.poll(() => calls.length).toBe(1);
    expect(JSON.stringify(calls)).not.toMatch(/Revised|careful|quiet/);
    release();
    await expect(page.locator('.writing-preview')).toBeVisible();
    await expect(page.locator('.reference-panel')).toBeVisible();
    await page.locator('.writing-accept').click();
    await expect(editor).toHaveValue(shorter + ' More.');
    await second.locator('.ref-start-edit').click();
    await second.locator('.ref-edit').fill('# Night\nNew draft\n');
    sources['story.md'] = '# Day\r\nFirst\r\n# End\r\nLater';
    await second.locator('.ref-save').click();
    await expect(page.locator('.reference-panel [role=alert]')).toBeVisible();
    await expect(second.locator('.ref-edit')).toHaveValue('# Night\nNew draft\n');
    expect(sources['story.md']).not.toContain('New draft');
    await expect.poll(() => snapshot().board.cards[1].edit.draft).toContain('New draft');
  }, { sources });
});

test('reference M: wire omits read-only, excluded knowledge and style prose; one-shot is consumed', async ({ page }) => {
  const sources = { 'unused.md': 'OLD_DO_NOT_SEND', 'restricted.md': 'FUTURE_123', 'voice.txt': 'NO_STYLE_QUOTE!', 'today.md': 'VISIBLE_ONCE' };
  const project = { schema: 1, prefs: {}, library: { items: [{ id: 'excluded', label: 'Restricted', kind: 'rule', always: true,
    source: { path: 'restricted.md' }, facts: [{ text: 'DENIED_KNOWLEDGE', knowledge: 'public' }] },
    { id: 'valid', kind: 'rule', label: 'Current', always: true, facts: [{ text: 'CURRENT_GUIDANCE', knowledge: 'public' }] }] } };
  await writingFixture(page, sentence, async ({ selectLast, release, calls }) => {
    await openRefs(page);
    for (const [path, policy] of [['unused.md','read'],['restricted.md','exclude'],['voice.txt','style'],['today.md','once']]) {
      await pin(page,path);
      const card = page.locator('.ref-card').last();
      await expect(card.locator('.ref-text')).toHaveValue(sources[path]);
      await card.locator('.ref-policy summary').click();
      if (policy === 'once') await card.locator('input[type=checkbox]').check();
      else await card.locator('.ref-policy select').first().selectOption(policy);
    }
    release();
    await selectLast();
    await page.locator('.inline-action-quick').filter({ hasText: 'Expand' }).click();
    await expect(page.locator('.writing-accept')).toBeEnabled();
    const first = JSON.stringify(calls[0]);
    expect(first).toContain('VISIBLE_ONCE');
    expect(first).toContain('styleOnly');
    expect(first).toContain('CURRENT_GUIDANCE');
    expect(first).not.toMatch(/OLD_DO_NOT_SEND|FUTURE_123|NO_STYLE_QUOTE|DENIED_KNOWLEDGE/);
    await page.locator('.writing-task input:not([type=checkbox])').last().press('Enter');
    await expect.poll(() => calls.length).toBe(2);
    expect(JSON.stringify(calls[1])).not.toMatch(/VISIBLE_ONCE|OLD_DO_NOT_SEND|FUTURE_123|NO_STYLE_QUOTE|DENIED_KNOWLEDGE/);
  }, { sources, project });
});

test('reference N/O: explore selected interview only, save notes, preview a local proposal without changing either file', async ({ page }) => {
  const sources = { 'record.txt': 'Original question. PRIVATE_TAIL' };
  await writingFixture(page, sentence, async ({ editor, selectLast, release, calls, snapshot }) => {
    await openRefs(page);
    await pin(page,'record.txt');
    const card = page.locator('.ref-card');
    await expect(card.locator('.ref-text')).toHaveValue(sources['record.txt']);
    await mark(card.locator('.ref-text'), 'Original question.');
    await card.locator('.ref-policy summary').click();
    await card.locator('.ref-explore').click();
    await expect.poll(() => calls.length).toBe(1);
    const request = JSON.stringify(calls[0]);
    expect(request).toContain('Original question.');
    expect(request).toContain('Mode: explore');
    expect(request).not.toMatch(/PRIVATE_TAIL|Monday|UNRELATED_KB/);
    release();
    await card.getByRole('button', { name: 'Save idea' }).click();
    await expect.poll(() => snapshot()?.board.notes[0]?.text).toBe(shorter);
    await expect(editor).toHaveValue(sentence);
    await selectLast();
    await editor.press('Escape');
    await card.locator('.ref-propose').click();
    await expect(page.locator('.writing-preview')).toContainText(shorter);
    await expect(editor).toHaveValue(sentence);
    await page.locator('.writing-accept').click();
    await expect(editor).toHaveValue(shorter);
    expect(sources['record.txt']).toBe('Original question. PRIVATE_TAIL');
  }, { sources, project: { schema: 1, prefs: {}, library: { items: [{ id: 'hidden', label: 'Always', kind: 'rule', always: true,
    facts: [{ text: 'UNRELATED_KB', knowledge: 'public' }] }] } } });
});

test('reference K: document-specific layout, scroll, draft, notes and focus survive switching and reload', async ({ page }) => {
  const sources = { 'second.md': 'Different article', 'z.txt': 'Interview\n'.repeat(100) };
  await writingFixture(page, sentence, async ({ snapshot, editor }) => {
    await openRefs(page);
    await pin(page, 'z.txt');
    const cards = page.locator('.ref-card');
    await expect(cards.first().locator('.ref-text')).toHaveValue(sources['z.txt']);
    await cards.first().locator('.ref-text').evaluate(el => { el.scrollTop = 320; });
    await cards.first().locator('.ref-progress').selectOption('now');
    await pin(page, 'second.md');
    await cards.last().locator('.ref-fold').click();
    await page.locator('.ref-notes > summary').click();
    await page.locator('.ref-notes > textarea').fill('Verify source');
    await page.locator('.ref-remember').click();
    await expect.poll(() => snapshot()?.board.cards[0].scroll).toBe(320);
    await page.screenshot({path: '.yeaft/desk.png'});
    await page.locator('.creation-wb-tree-name').filter({hasText:'second.md'}).click();
    await expect(editor).toHaveValue('Different article');
    await expect(page.locator('.reference-panel')).not.toBeVisible();
    await openRefs(page);
    await pin(page, 'README.md');
    await expect(cards).toHaveCount(1);
    await page.locator('.creation-wb-tree-name').filter({hasText:'README.md'}).click();
    await expect(cards).toHaveCount(2);
    await page.reload();
    await expect(cards).toHaveCount(2);
    await expect(cards.last().locator('.ref-fold')).toHaveAttribute('aria-expanded','false');
    await expect(cards.first().locator('.ref-progress')).toHaveValue('now');
    await expect.poll(() => cards.first().locator('.ref-text').evaluate(el => el.scrollTop)).toBe(320);
    await page.locator('.focus-writing').click();
    await expect(page.locator('.reference-panel')).not.toBeVisible();
    await expect(editor).toBeVisible();
    await page.locator('.focus-writing').click();
    await page.setViewportSize({ width: 320, height: 760 });
    await page.evaluate(() => document.documentElement.dataset.theme = 'dark');
    await expect(cards.first()).toBeVisible();
    await expect(editor).toBeVisible();
    await expect.poll(() => page.locator('.reference-panel').evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    expect(await editor.evaluate(el => el.clientHeight)).toBeGreaterThan(80);
    await page.screenshot({path: '.yeaft/mobile.png'});
  }, { sources });
});


test('reference O: interview workflow links a passage, switches tabs, makes a template and exports only the article', async ({ page }) => {
  const sources = { 'record.txt': 'Interview: sample source', 'outline.md': '## Outline\nEvidence' };
  await writingFixture(page, sentence, async ({ editor, selectLast, snapshot }) => {
    await openRefs(page);
    await pin(page, 'record.txt');
    const card = page.locator('.ref-card').first();
    await expect(card.locator('.ref-text')).toHaveValue(sources['record.txt']);
    await selectLast('grant');
    await editor.press('Escape');
    await card.locator('.ref-more summary').click();
    await card.getByRole('button', { name: 'Link manuscript selection' }).click();
    await editor.press('Control+Home');
    await page.keyboard.insertText('Verified: ');
    await card.getByRole('button', { name: 'Go to passage' }).click();
    expect(await editor.evaluate(el => el.value.slice(el.selectionStart,el.selectionEnd))).toBe('grant');
    await pin(page,'outline.md');
    await page.locator('.ref-layout').click();
    await expect(card.locator('.ref-text')).toHaveValue(sources['outline.md']);
    await page.locator('.ref-tabs button').first().click();
    await expect(card.locator('.ref-text')).toHaveValue(sources['record.txt']);
    await page.locator('.ref-notes > summary').click();
    await page.locator('.ref-notes details > summary').click();
    await page.locator('.ref-notes select').selectOption('interview');
    await page.locator('.ref-notes input').fill('Fact check');
    await page.locator('.ref-notes').getByRole('button', { name: 'Save project template' }).click();
    await page.locator('.ref-remember').click();
    await expect.poll(() => snapshot()?.board.notes[0]?.text).toContain('Verbatim:');
    await page.getByRole('button',{name:'Writing queue 0'}).click();
    const download = page.waitForEvent('download');
    await page.locator('.writing-desk').getByRole('button',{name:/Export/}).click();
    expect(await readFile(await (await download).path(),'utf8')).toBe('Verified: ' + sentence);
    expect(sources['record.txt']).toBe('Interview: sample source');
  }, { sources });
});

test('reference N: a late answer cannot enter another article and pinning never edits its source', async ({ page }) => {
  const sources = { 'second.md': 'Other article', 'z.txt': 'Read-only data' };
  await writingFixture(page, sentence, async ({ calls, release, editor }) => {
    await openRefs(page);
    await pin(page,'z.txt');
    const card = page.locator('.ref-card');
    await expect(card.locator('.ref-text')).toHaveValue('Read-only data');
    await mark(card.locator('.ref-text'), 'Read-only');
    await card.locator('.ref-policy summary').click();
    await card.locator('.ref-explore').click();
    await expect.poll(() => calls.length).toBe(1);
    await page.locator('.creation-wb-tree-name').filter({hasText:'second.md'}).click();
    await expect(editor).toHaveValue('Other article');
    release();
    await openRefs(page);
    await pin(page,'z.txt');
    await expect(card.locator('.ref-text')).toHaveValue('Read-only data');
    await expect(page.locator('.ref-result')).toHaveCount(0);
    await expect(editor).toHaveValue('Other article');
  }, { sources });
});

test('reference N: append an idea to a plan draft, save and undo the source, then queue at a manuscript cursor', async ({ page }) => {
  const sources = { 'plan.md': 'Hypothesis' };
  await writingFixture(page, sentence, async ({ editor, release, snapshot }) => {
    await openRefs(page);
    await pin(page,'plan.md');
    const card = page.locator('.ref-card');
    await expect(card.locator('.ref-text')).toHaveValue('Hypothesis');
    await mark(card.locator('.ref-text'),'Hypothesis');
    await card.locator('.ref-policy summary').click();
    release();
    await card.locator('.ref-explore').click();
    await card.getByRole('button', { name:'Append to source draft' }).click();
    expect(sources['plan.md']).toBe('Hypothesis');
    await card.locator('.ref-save').click();
    await expect(card.locator('.ref-text')).toHaveValue('Hypothesis\n' + shorter + '\n');
    await card.getByRole('button', { name:'Undo source save' }).click();
    await expect(card.locator('.ref-text')).toHaveValue('Hypothesis');
    await editor.press('Control+End');
    await card.locator('.ref-policy summary').click();
    await card.getByRole('button', { name:'Queue for writing' }).click();
    await expect.poll(() => snapshot()?.tasks[0]?.status).toBe('pending');
    expect(snapshot().tasks[0].start).toBe(sentence.length);
    await expect(editor).toHaveValue(sentence);
    expect(sources['plan.md']).toBe('Hypothesis');
  }, { sources });
});


test('reference grants: in-flight manuscript work cannot consume a later one-shot', async ({page}) => {
  const sources = { 'z.txt':'ONLY_AFTER_OPT_IN' };
  await writingFixture(page, sentence, async ({ selectLast, calls, release, snapshot }) => {
    await openRefs(page);
    await pin(page,'z.txt');
    const card = page.locator('.ref-card');
    await expect(card.locator('.ref-text')).toHaveValue(sources['z.txt']);
    await card.locator('.ref-policy summary').click();
    await expect.poll(() => snapshot()?.board?.cards.length).toBe(1);
    await page.evaluate(() => {
      const forward = window.writingRPC;
      window.writingRPC = async msg => {
        if (msg.op === 'get_writing_state' && !msg.payload.filePath && !window.resumeLookup) {
          await new Promise(resolve => { window.resumeLookup = resolve; });
        }
        return forward(msg);
      };
    });
    await selectLast();
    await page.locator('.inline-action-quick').filter({ hasText: 'Condense' }).click();
    await page.waitForFunction(() => !!window.resumeLookup);
    await card.locator('input[type=checkbox]').check();
    await page.evaluate(() => window.resumeLookup());
    release();
    await expect(page.locator('.writing-accept')).toBeEnabled();
    expect(JSON.stringify(calls[0])).not.toContain('ONLY_AFTER_OPT_IN');
    await page.locator('.writing-task input:not([type=checkbox])').last().press('Enter');
    await expect.poll(() => calls.length).toBe(2);
    expect(JSON.stringify(calls[1])).toContain('ONLY_AFTER_OPT_IN');
  }, { sources });
});

test('reference quota: discard after a definitive storage refusal can save later notes', async ({page}) => {
  const sources = { 'z.txt':'original' };
  await writingFixture(page, sentence, async ({ snapshot }) => {
    await openRefs(page);
    await pin(page,'z.txt');
    const card = page.locator('.ref-card');
    await expect.poll(() => snapshot()?.board?.cards.length).toBe(1);
    await page.evaluate(() => {
      const forward = window.writingRPC;
      window.writingRPC = msg => msg.payload.state?.board?.cards[0]?.edit
        ? Promise.resolve({ok:false,errorCode:'LIMIT_EXCEEDED',error:'Draft too large'}) : forward(msg);
    });
    await card.locator('.ref-start-edit').click();
    await expect(page.locator('.reference-panel [role=alert]').first()).toBeVisible();
    await card.getByRole('button',{name:'Discard draft'}).click();
    await card.locator('.ref-progress').selectOption('done');
    await expect.poll(() => snapshot()?.board.cards[0].progress).toBe('done');
    expect(sources['z.txt']).toBe('original');
  }, {sources});
});


test('reference grants: changing @ while a source read is pending cancels instead of expanding consent', async ({page}) => {
  const sources = { 'z.txt':'Interview question' };
  const project = { schema: 1, prefs: {}, library: { items: [{ id:'private', label:'Research', kind:'rule', facts:[{ text:'LATE_OPT_IN', knowledge:'public' }] }] } };
  await writingFixture(page, sentence, async ({ calls, release }) => {
    await openRefs(page);
    await pin(page,'z.txt');
    const card = page.locator('.ref-card');
    await expect(card.locator('.ref-text')).toHaveValue(sources['z.txt']);
    await mark(card.locator('.ref-text'),'Interview');
    await card.locator('.ref-policy summary').click();
    await page.evaluate(() => {
      const forward = window.fetch;
      window.fetch = async (...args) => {
        if (String(args[0]).endsWith('/workbench') && JSON.parse(args[1].body).filePath === 'z.txt' && !window.resumeRead) {
          await new Promise(resolve => { window.resumeRead = resolve; });
        }
        return forward(...args);
      };
    });
    release();
    await card.locator('.ref-explore').click();
    await page.waitForFunction(() => !!window.resumeRead);
    await card.locator('.ref-policy select').last().selectOption('private');
    await page.evaluate(() => window.resumeRead());
    await expect(card.locator('.ref-explore')).toBeEnabled();
    expect(calls).toHaveLength(0);
    await card.locator('.ref-explore').click();
    await expect(card.locator('.ref-result')).toBeVisible();
    expect(JSON.stringify(calls[0])).toContain('LATE_OPT_IN');
  }, {sources, project});
});
