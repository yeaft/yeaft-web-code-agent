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
async function writingFixture(page, body, run, { project, answer = shorter, sources = {}, beforeWrite } = {}) {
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
    const candidate = typeof answer === 'function' ? answer(calls.length) : answer;
    if (candidate === null) { res.writeHead(400); res.end('Fixture refused this request'); return; }
    const text = request.instructions?.includes('Mode: diagnose') ? 'Repeated weekday in the last clause.' : candidate;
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
      if (event.type.startsWith('inline_edit') || event.type.startsWith('review_')) await page.evaluate(e => window.writingEvent(e), event);
    } });
    const { workspaceBindingRevision: binding } = service.store.createCreation({ id: 'story', rootDir: story });
    if (project) service.request({ op: 'set_writing_state', payload: { creationId: 'story', filePath: null,
      expectedBindingRevision: binding, revision: 0, state: project } });
    page.on('pageerror', error => { errors.push(error.message); console.error(error.stack); });
    await page.context().exposeFunction('writingRPC', async ({ op, payload }) => {
      try {
        const { modelSessionId, ...args } = payload;
        return { ok: true, data: await service.request({ op, payload: args, meta: { modelSessionId, targetClientId: 'fixture' } }) };
      } catch (error) { return { ok: false, error: error.message, errorCode: error.code }; }
    });
    await page.context().route(`${origin}/**`, async route => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/') {
        const body = process.env.CREATION_DIST_CSS === '1'
          ? harness.replace(/<link rel="stylesheet"[^>]+>/g, '').replace('</head>', '<link rel="stylesheet" href="/dist/style.bundle.css"></head>')
          : harness.replace('</head>', '<link rel="stylesheet" href="/styles/controls.css"></head>');
        return route.fulfill({ contentType: 'text/html', body });
      }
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
          await beforeWrite?.(msg.content);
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
    const record = () => service.request({ op: 'get_writing_state', payload: { creationId: 'story', expectedBindingRevision: binding, filePath: 'README.md' } });
    const snapshot = () => record().state;
    await expect(editor).toHaveValue(body.replace(/\r\n?/g, '\n'));
    await expect(page.locator('.inline-library')).toBeAttached();
    const changeOtherTab = (state, filePath = 'README.md', revision = 0) => service.request({ op: 'set_writing_state', payload: { creationId: 'story',
      expectedBindingRevision: binding, filePath, revision, state } });
    const libraryState = () => service.request({ op: 'get_writing_state', payload: { creationId: 'story', expectedBindingRevision: binding, filePath: null } }).state?.library;
    await run({ calls, writes, release, editor, selectLast, snapshot, record, changeOtherTab, libraryState, archive });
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

async function addComment(page, selectLast, text, note, shortcut = false) {
  await selectLast(text);
  if (shortcut) await page.locator('.canvas-doc-editor').press('Control+Alt+m');
  else await page.locator('.inline-comment').click();
  const box = page.locator('.comment-form textarea');
  await expect(box).toBeFocused();
  await box.fill(note);
  await box.press('Control+Enter');
  await expect(box).toHaveCount(0);
}

test('comments: annotate duplicate in CRLF, reload, review explicitly, rebase, accept and undo', async ({ page }) => {
  const raw = `${sentence}\r\nKeep this.\r\n${sentence}`;
  await writingFixture(page, raw, async ({ editor, selectLast, calls, release, snapshot, writes }) => {
    await addComment(page, selectLast, sentence, 'Cut the repetition. TAG_2');
    await addComment(page, selectLast, 'Keep this.', 'PRIVATE_1', true);
    await expect.poll(() => snapshot()?.board.comments?.length).toBe(2);
    expect(snapshot().board.comments[0].start).toBe(raw.lastIndexOf(sentence));
    expect(snapshot().tasks).toEqual([]);
    expect(writes).toEqual([]);
    await page.reload();
    await expect(page.locator('.comment-highlight')).toHaveText(['Keep this.', sentence]);
    await page.locator('.canvas-comments').click();
    const desk = page.locator('.writing-desk');
    await desk.locator('.writing-comment').first().click();
    await expect(editor).toBeFocused();
    expect(await editor.evaluate(el => el.selectionStart === el.selectionEnd)).toBe(true);
    await expect(page.locator('.writing-popover')).toHaveCount(0);
    await desk.getByRole('button', { name: 'Resolve comment' }).click();
    await expect(desk.locator('.writing-comment')).toHaveCount(1);
    await page.locator('.canvas-review-trigger').click();
    expect(calls).toEqual([]);
    await page.locator('.review-comments').click();
    await expect.poll(() => calls.length).toBe(1);
    expect(JSON.stringify(calls[0])).toContain('TAG_2');
    expect(JSON.stringify(calls[0])).not.toContain('PRIVATE_1');
    await editor.press('Control+Home');
    await page.keyboard.insertText('New.\n');
    release();
    await expect(desk.locator('.writing-comment')).toContainText('For review');
    await desk.locator('.writing-comment').click();
    await desk.getByRole('button', { name: 'Read in place' }).click();
    await expect(page.locator('.writing-preview mark')).toHaveText(shorter);
    await expect(editor).toHaveValue('New.\n' + raw.replaceAll('\r', ''));
    await desk.locator('.writing-accept').click();
    await expect(editor).toHaveValue(`New.\n${sentence}\nKeep this.\n${shorter}`);
    await editor.press('Control+End');
    await page.keyboard.insertText(' Later.');
    await desk.getByRole('button', { name: /Undo/i }).click();
    await expect(editor).toHaveValue('New.\n' + raw.replaceAll('\r', '') + ' Later.');
    await expect(page.locator('.comment-highlight')).toHaveText(sentence);
    await expect(desk.locator('.writing-comment')).toContainText('TAG_2');
  });
});

test('comments: reading selection, narrow layout, changed target and re-anchor', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 760 });
  await writingFixture(page, 'Rain falls.\n\nAnother line.', async ({ editor, calls, snapshot, selectLast }) => {
    await page.getByRole('button', { name: 'Read', exact: true }).click();
    await page.locator('.canvas-doc-content p').first().evaluate(p => {
      const r = document.createRange(); r.selectNodeContents(p);
      getSelection().removeAllRanges(); getSelection().addRange(r);
      p.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });
    await page.getByRole('button', { name: 'Add comment' }).click();
    await page.locator('.comment-form textarea').fill('Use present tense.');
    await page.getByRole('button', { name: 'Save comment' }).click();
    await expect.poll(() => snapshot()?.board.comments?.[0]?.original).toBe('Rain falls.');
    await expect(page.locator('.canvas-doc-content')).toBeVisible();
    await page.locator('.canvas-comments').click();
    await expect(editor).toBeVisible();
    const desk = page.locator('.writing-desk');
    expect(await desk.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await selectLast('Rain');
    await page.keyboard.insertText('Snow');
    await expect(desk.locator('.writing-comment')).toContainText('Changed');
    await expect(page.locator('.comment-highlight')).toHaveCount(0);
    await expect(desk.getByRole('button', { name: /Revise from comments/ })).toBeDisabled();
    await desk.locator('.writing-comment').click();
    await selectLast('Snow falls.');
    await desk.getByRole('button', { name: 'Re-anchor to selection' }).click();
    await expect(page.locator('.comment-highlight')).toHaveText('Snow falls.');
    await expect.poll(() => snapshot()?.board.comments[0].original).toBe('Snow falls.');
    // Legacy clients enumerate tasks without checking action, even after re-anchoring.
    expect(snapshot().tasks).toEqual([]);
    expect(calls).toEqual([]);
  });
});

test('comments: formatted prose must not bind to a different literal occurrence', async ({ page }) => {
  await writingFixture(page, 'Rain **falls**.\n\nRain falls.', async ({ calls, snapshot }) => {
    await page.getByRole('button', { name: 'Read', exact: true }).click();
    const select = async n => {
      await page.locator('.canvas-doc-content p').nth(n).evaluate(p => {
        const range = document.createRange(); range.selectNodeContents(p);
        getSelection().removeAllRanges(); getSelection().addRange(range);
        p.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      });
      await page.getByRole('button', { name: 'Add comment' }).click();
    };
    await select(0);
    await expect(page.getByText(/Cannot locate the exact passage/)).toBeVisible();
    await expect(page.locator('.comment-form')).toHaveCount(0);
    await select(1);
    await page.locator('.comment-form textarea').fill('Keep this short');
    await page.getByRole('button', { name: 'Save comment' }).click();
    await expect.poll(() => snapshot()?.board.comments?.[0]?.start).toBe('Rain **falls**.\n\n'.length);
    expect(calls).toEqual([]);
  });
});

test('comments: deleting a repeated line with mixed endings only orphans the deleted occurrence', async ({ page }) => {
  await writingFixture(page, 'Same.\r\nSame.\nTail.', async ({ editor, selectLast, calls, writes }) => {
    const first = () => editor.evaluate(el => {
      el.focus(); el.setSelectionRange(0, 5); el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });
    await addComment(page, first, 'Same.', 'First');
    await addComment(page, selectLast, 'Same.', 'Second');
    await editor.evaluate(el => { el.focus(); el.setSelectionRange(0, 6); });
    await editor.press('Delete');
    const notes = page.locator('.writing-comment');
    await expect(notes.filter({ hasText: 'First' })).toContainText('Changed');
    await expect(notes.filter({ hasText: 'Second' })).toContainText('Open');
    await expect.poll(() => writes).toEqual(['Same.\nTail.']);
    expect(calls).toEqual([]);
  });
});

test('comments: an older client can round-trip the board but never queues comments or silently moves them', async ({ page }) => {
  await writingFixture(page, 'Line. Line.', async ({ selectLast, record, changeOtherTab, snapshot, calls }) => {
    await addComment(page, selectLast, 'Line.', 'PRIVATE');
    await expect.poll(() => snapshot()?.board.comments?.length).toBe(1);
    const { state, revision } = record();
    expect(state.tasks).toEqual([]);
    expect(JSON.stringify(state.tasks)).not.toContain('PRIVATE');
    changeOtherTab({ ...state, baseline: 'Line. Line. Line.' }, 'README.md', revision);
    await page.reload();
    await page.locator('.canvas-comments').click();
    const note = page.locator('.writing-comment');
    await expect(note).toContainText('PRIVATE');
    await expect(note).toContainText('Changed');
    expect(calls).toEqual([]);
  });
});

test('comments: acceptance and undo cannot get ahead of the manuscript on disk', async ({ page }) => {
  test.setTimeout(60000); // two additional page boots while holding the respective ACKs
  const snapshots = [];
  let readState;
  await writingFixture(page, sentence, async ({ editor, selectLast, release, snapshot, writes }) => {
    readState = snapshot;
    await addComment(page, selectLast, sentence, 'Shorter');
    release();
    const desk = page.locator('.writing-desk');
    await desk.getByRole('button', { name: /Revise from comments/ }).click();
    await expect(desk.locator('.writing-comment')).toContainText('For review');
    await desk.locator('.writing-comment').click();
    await desk.locator('.writing-accept').click();
    await expect.poll(() => writes, { timeout: 15000 }).toEqual([shorter]);
    expect(snapshots[0].history).toEqual([]);
    expect(snapshots[0].board.comments[0].status).toBe('ready');
    expect(snapshots[0].board.commentEdit.id).toBeTruthy();
    await expect.poll(() => snapshot()?.board.comments[0].status).toBe('accepted');
    await page.reload();
    await page.locator('.canvas-comments').click();
    await desk.getByRole('button', { name: /Undo/i }).click();
    await expect.poll(() => writes, { timeout: 15000 }).toEqual([shorter, sentence]);
    expect(snapshots[1].history).toHaveLength(0); // old clients can only undo entries in history
    expect(snapshots[1].board.commentHistory).toHaveLength(1);
    expect(snapshots[1].board.comments[0].status).toBe('accepted');
    await expect.poll(() => snapshot()?.board.comments[0].status).toBe('noted');
    await page.reload();
    await expect(editor).toHaveValue(sentence);
    await expect(page.locator('.comment-highlight')).toHaveText(sentence);
  }, { beforeWrite: async () => {
    const pending = readState();
    snapshots.push(pending);
    const observer = await page.context().newPage();
    try {
      await observer.goto(page.url());
      await expect(observer.locator('.canvas-doc-editor')).toHaveValue(pending.baseline);
      await expect(observer.locator('.writing-desk [role=alert]')).toContainText('Comment edit not confirmed');
    } finally { await observer.close(); }
    expect(readState()).toEqual(pending);
  } });
});

test('comments: reconcile a saved file if the final sidecar write never arrived', async ({ page }) => {
  await writingFixture(page, sentence, async ({ selectLast, release, snapshot, writes, editor }) => {
    await addComment(page, selectLast, sentence, 'Shorter');
    const desk = page.locator('.writing-desk');
    release();
    await desk.getByRole('button', { name: /Revise from comments/ }).click();
    await expect(desk.locator('.writing-comment')).toContainText('For review', { timeout: 12000 });
    await desk.locator('.writing-comment').click();
    await page.evaluate(() => {
      const forward = window.writingRPC;
      window.writingRPC = msg => msg.op === 'set_writing_state' && msg.payload.state?.board?.commentHistory?.length
        ? new Promise(() => {}) : forward(msg);
    });
    await desk.locator('.writing-accept').click();
    await expect.poll(() => writes).toEqual([shorter]);
    expect(snapshot().board.commentEdit).toBeTruthy();
    // A fresh tab cannot fall back to the first tab's sessionStorage outbox.
    const other = await page.context().newPage();
    await other.goto(page.url());
    await expect(other.locator('.canvas-doc-editor')).toHaveValue(shorter);
    await other.locator('.canvas-comments').click();
    await other.locator('.writing-desk').getByRole('button', { name: /Undo/i }).click();
    await expect(other.locator('.canvas-doc-editor')).toHaveValue(sentence);
    await expect.poll(() => snapshot()?.board.comments?.[0]?.status).toBe('noted');
    await other.close();
    expect(snapshot().history).toHaveLength(0);
  });
});

test('comments: stale file read followed by fresh metadata cannot poison Undo; old queue cannot consume it', async ({ page }) => {
  await writingFixture(page, sentence, async ({ selectLast, release, record, editor }) => {
    await addComment(page, selectLast, sentence, 'Shorter');
    release();
    const desk = page.locator('.writing-desk');
    await desk.getByRole('button', { name: /Revise from comments/ }).click();
    await expect(desk.locator('.writing-comment')).toContainText('For review');
    await desk.locator('.writing-comment').click();
    await desk.locator('.writing-accept').click();
    await expect.poll(() => record().state.board.comments[0].status).toBe('accepted');
    const saved = record();
    const observer = await page.context().newPage();
    let stale = true;
    await observer.route('**/workbench', async route => {
      if (stale && route.request().postDataJSON().type === 'read_file') {
        stale = false;
        return route.fulfill({ json: { type: 'file_content', content: sentence, mtimeMs: 100, size: sentence.length, contentHash: hash(sentence) } });
      }
      return route.fallback();
    });
    await observer.goto(page.url());
    await expect(observer.locator('.canvas-doc-editor')).toHaveValue(sentence);
    await expect(observer.locator('.writing-desk [role=alert]')).toContainText('Refresh the file');
    await observer.close();
    expect(record()).toEqual(saved);
    expect(saved.state.history.at(-1)).toBeUndefined();
    await desk.getByRole('button', { name: /Undo/i }).click();
    await expect(editor).toHaveValue(sentence);
    await expect.poll(() => record().state.board.comments[0].status).toBe('noted');
  });
});

test('comments: lost manuscript ACK with newer typing still archives and undoes only the accepted range', async ({ page }) => {
  await writingFixture(page, sentence, async ({ selectLast, release, snapshot, writes, editor }) => {
    await addComment(page, selectLast, sentence, 'Shorter');
    release();
    const desk = page.locator('.writing-desk');
    await desk.getByRole('button', { name: /Revise from comments/ }).click();
    await expect(desk.locator('.writing-comment')).toContainText('For review');
    await desk.locator('.writing-comment').click();
    await page.evaluate(() => {
      const fetchFile = window.fetch;
      window.fetch = async (url, options) => {
        if (url !== '/workbench' || JSON.parse(options.body).type !== 'write_file') return fetchFile(url, options);
        window.fetch = fetchFile;
        await fetchFile(url, options);
        const chat = Pinia.useChatStore();
        chat.connectionState = 'disconnected';
        await Vue.nextTick();
        chat.connectionState = 'connected';
        return new Promise(() => {}); // the committed write's response never reaches the client
      };
    });
    await desk.locator('.writing-accept').click();
    await expect.poll(() => writes).toEqual([shorter, shorter + ' Tail.']);
    await expect.poll(() => snapshot()?.board.comments[0].status).toBe('accepted');
    await page.reload();
    await page.locator('.canvas-comments').click();
    await desk.getByRole('button', { name: /Undo/i }).click();
    await expect(editor).toHaveValue(sentence + ' Tail.');
    await expect.poll(() => snapshot()?.board.comments[0].status).toBe('noted');
  }, { beforeWrite: async text => {
    if (text !== shorter) return;
    await page.locator('.canvas-doc-editor').press('Control+End');
    await page.keyboard.insertText(' Tail.');
  } });
});

test('comments: ordinary queue excludes notes, comment-only batch isolates instructions, changing a note invalidates its suggestion', async ({page}) => {
  await writingFixture(page, 'One. Two. Three.', async ({ selectLast, calls, release, editor }) => {
    await addComment(page, selectLast, 'Two.', 'RULE_B');
    await addComment(page, selectLast, 'One.', 'RULE_A');
    const desk = page.locator('.writing-desk');
    await page.locator('.canvas-tool-btn').filter({ hasText: 'Writing queue' }).click();
    await expect(desk.locator('.writing-list')).toHaveCount(0);
    await page.locator('.canvas-comments').click();
    await desk.getByRole('button', { name: /Revise from comments/ }).click();
    await expect.poll(() => calls.length).toBe(1);
    release();
    await expect.poll(() => calls.length).toBe(2);
    expect(JSON.stringify(calls[0])).toContain('RULE_A');
    expect(JSON.stringify(calls[0])).not.toContain('RULE_B');
    expect(JSON.stringify(calls[1])).toContain('RULE_B');
    expect(JSON.stringify(calls[1])).not.toContain('RULE_A');
    await desk.locator('.writing-comment').first().click();
    await expect(desk.locator('.writing-accept')).toBeEnabled();
    await desk.getByRole('textbox', { name: 'Comment', exact: true }).fill('NEW_RULE');
    await expect(desk.locator('.writing-accept')).toHaveCount(0);
    await desk.getByRole('button', { name: 'Revise from comment', exact: true }).click();
    await expect.poll(() => calls.length).toBe(3);
    expect(JSON.stringify(calls[2])).not.toContain('RULE_A');
    expect(JSON.stringify(calls[2])).toContain('NEW_RULE');
    await expect(desk.locator('.writing-accept')).toBeEnabled();
    await desk.getByRole('button', { name: 'Discard suggestion' }).click();
    await expect(desk.locator('.writing-comment').first()).toContainText('NEW_RULE');
    await expect(editor).toHaveValue('One. Two. Three.');
  });
});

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

test('Pair: compare complete manuscripts without tools or chat, invalidate the analysis on editing', async ({ page }) => {
  const sources = { 'plan.md': 'START_PLAN ' + '夜'.repeat(3456) + ' END_PLAN' };
  await writingFixture(page, sentence, async ({ calls, writes, release, editor }) => {
    await page.locator('.pair-toggle').click();
    await page.locator('.pair-options button').filter({ hasText: 'plan.md' }).click();
    await page.locator('[data-panel="compare"]').click();
    expect(calls).toHaveLength(0);
    await page.locator('.pair-reader-comparison button').last().click();
    await expect.poll(() => calls.length).toBe(1);
    expect(calls[0].tools || []).toEqual([]);
    const sent = JSON.stringify(calls[0]);
    for (const part of [sentence, 'START_PLAN', 'END_PLAN', 'updates to the source']) expect(sent).toContain(part);
    release();
    await expect(page.locator('.pair-analysis-result')).toContainText('Repeated weekday');
    expect(await page.evaluate(() => window.sessionSends)).toEqual([]);
    await expect(editor).toHaveValue(sentence);
    expect(writes).toEqual([]);
    await editor.fill('An updated manuscript.');
    await expect(page.locator('.pair-analysis-result')).toHaveCount(0);
  }, { sources, answer: 'Repeated weekday in the last clause.' });
});

const openRefs = page => page.locator('.reference-toggle').click();
const pin = (page, path) => page.locator('.ref-add > select').selectOption(path);
test('reference notes: document persistence, template reuse, queue and explicit preview without sending', async ({page}) => {
  const idea = 'Ask why the date changed.';
  await writingFixture(page, sentence, async ({ editor, calls, writes, snapshot, selectLast }) => {
    await openRefs(page);
    const notes = page.locator('.ref-notes'), input = notes.locator('.ref-notes-body > textarea');
    await expect(input).not.toBeVisible();
    await notes.locator('.ref-notes-toggle').click();
    await input.fill(idea);
    const picker = notes.locator('.ref-note-actions select');
    await picker.selectOption('manage');
    await notes.locator('input').fill('Date check');
    await notes.locator('.ref-template-tools .btn-secondary').click();
    await input.press('Control+Enter');
    await expect.poll(() => snapshot()?.board.notes[0]?.text).toBe(idea);
    await page.reload();
    await expect(notes.locator('.ref-note p')).toHaveText(idea);
    await expect(input).not.toBeVisible();
    await notes.locator('.ref-new').click();
    await picker.selectOption({ label: 'Date check' });
    await expect(input).toHaveValue(idea);
    await picker.selectOption('interview');
    await expect(input).toHaveValue(/date changed\.\nSource:/);
    await expect(notes.locator('.ref-note-preview')).not.toBeVisible();
    await selectLast('grant');
    await expect(notes.locator('.ref-note-queue')).toBeVisible();
    await selectLast(' ');
    await expect(notes.locator('.ref-note-queue')).not.toBeVisible();
    await expect(notes.locator('.ref-note-preview')).not.toBeVisible();
    expect(snapshot().tasks).toEqual([]);
    await selectLast();
    await notes.locator('.ref-note-preview').click();
    await expect(page.locator('.writing-preview mark')).toHaveText(idea);
    await expect(editor).toHaveValue(sentence);
    await page.locator('.writing-bar button').last().click();
    await editor.click();
    await notes.locator('.ref-note-queue').click();
    await expect.poll(() => snapshot()?.tasks.at(-1)?.status).toBe('pending');
    expect(snapshot().tasks.at(-1).instruction).toContain(idea);
    expect(snapshot().tasks.at(-1).mode).toBe('insert');
    expect(calls).toEqual([]);
    expect(writes).toEqual([]);
  });
});

test('reference heights: drag, keyboard, reset, reload, stacked panels and short screens', async ({page}) => {
  await page.setViewportSize({ width: 1250, height: 900 });
  await writingFixture(page, sentence, async ({snapshot}) => {
    await openRefs(page);
    await page.locator('.ref-notes-toggle').click();
    async function drag(selector) {
      const handle = page.locator(selector);
      await expect(handle).toHaveAttribute('aria-orientation','horizontal');
      const height = () => handle.evaluate(el => document.getElementById(el.getAttribute('aria-controls')).offsetHeight);
      const {x,y,width,height:h} = await handle.boundingBox();
      const initial = await height();
      await page.mouse.move(x+width/2,y+h/2);
      await page.mouse.down();
      await page.mouse.move(x+width/2,y+h/2-36,{steps:5});
      await page.mouse.up();
      await expect.poll(height).toBe(initial+36);
      await handle.press('ArrowDown');
      await expect.poll(height).toBe(initial+20);
      await handle.dblclick();
      await expect.poll(height).toBe(initial);
      await handle.press('ArrowUp');
      await expect.poll(height).toBe(initial+16);
      return initial+16;
    }
    const height = await drag('.ref-notes-resize');
    await expect.poll(() => snapshot()?.board.notesHeight).toBe(height);
    await page.reload();
    await expect(page.locator('.ref-notes-resize')).toHaveAttribute('aria-valuenow',String(height));
    await page.getByRole('button',{name:/Writing queue 0/}).click();
    const queueHeight = await drag('.writing-queue-resize');
    await expect.poll(() => snapshot()?.board.queueHeight).toBe(queueHeight);
    const canvas = page.locator('.canvas-doc-layout');
    const {width} = await canvas.boundingBox();
    await page.setViewportSize({width: Math.round(1250-width+850), height:900});
    await page.locator('.canvas-versions-trigger').click();
    await drag('.canvas-stack-resize');
    await page.locator('.canvas-versions-trigger').click();
    await page.setViewportSize({width:320,height:560});
    for (const selector of ['.ref-library','.ref-notes','.writing-desk']) {
      await expect(page.locator(selector)).toBeVisible();
      expect(await page.locator(selector).evaluate(el => el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
    }
    await page.setViewportSize({width:1250,height:900});
    await expect(page.locator('.ref-notes-resize')).toHaveAttribute('aria-valuenow',String(height));
  });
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

test('inline: polish dialogue binds the selected speaker, not the scene default, and filters future knowledge', async ({ page }) => {
  const body = '“I will bring you some more firewood.”';
  const project = { schema: 1, prefs: {}, library: { scenes: { 'README.md': { speaker: 'first', viewpoint: 'first', progress: 1 } }, items: [
    { kind: 'character', id: 'first', label: 'Lin', aliases: ['Teacher'], facts: [{ text: 'OTHER_VOICE', knowledge: 'public' }] },
    { kind: 'character', id: 'second', label: 'Ada', aliases: ['Teacher'], facts: [{ text: 'ADA_CLIPPED_SPEECH', knowledge: 'public' },
      { text: 'NOT_YET_REVEALED', knowledge: 'public', revealAt: 4 }] },
    { kind: 'rule', id: 'form', label: 'Style', facts: [{ text: 'STYLE_CARD', knowledge: 'public' }] },
  ] } };
  await writingFixture(page, body, async ({ editor, selectLast, calls, release, snapshot }) => {
    await selectLast(body);
    const popup = page.locator('.writing-popover');
    await popup.getByRole('button', { name: 'Polish dialogue' }).click();
    await popup.getByRole('combobox', { name: 'Speaker' }).selectOption('second');
    await popup.getByRole('button', { name: 'Subtle' }).click();
    await popup.locator('textarea').fill('Still affectionate @Sty');
    await popup.getByRole('button', { name: '@Style' }).click();
    await popup.getByRole('button', { name: 'Add to queue' }).click();
    await expect.poll(() => snapshot()?.tasks[0]?.targetId).toBe('second');
    expect(calls).toHaveLength(0);
    await page.reload();
    await expect(editor).toHaveValue(body);
    await page.getByRole('button', { name: /Writing queue 1/ }).click();
    await page.locator('.writing-desk').getByRole('button', { name: 'Run chapter', exact: true }).click();
    await expect.poll(() => calls.length).toBe(1);
    const wire = JSON.stringify(calls[0]);
    for (const token of ['Speaker: Ada', 'ADA_CLIPPED_SPEECH', 'STYLE_CARD', 'Still affectionate', 'subtext']) expect(wire).toContain(token);
    expect(wire).not.toMatch(/OTHER_VOICE|NOT_YET_REVEALED/);
    release();
    await expect.poll(() => snapshot()?.tasks[0]?.status).toBe('ready');
    await expect(editor).toHaveValue(body);
  }, { project, answer: '“I’ll bring more wood.”' });
});

test('inline: quick editor follows the theme at 320px and accepts a temporary voice without a library', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  const body = 'More firewood for you.';
  await writingFixture(page, body, async ({ editor, selectLast, calls, release }) => {
    await selectLast(body);
    const popup = page.locator('.writing-popover');
    await popup.getByRole('button', { name: 'Custom instruction' }).click();
    const input = popup.locator('textarea');
    await input.fill('More natural');
    expect(await input.evaluate(el => {
      const style = getComputedStyle(el);
      return style.color === getComputedStyle(el.closest('.writing-popover')).color && style.backgroundColor !== 'rgb(255, 255, 255)';
    })).toBe(true);
    await popup.getByRole('button', { name: 'Back' }).click();
    await popup.getByRole('button', { name: 'Polish dialogue' }).click();
    await popup.getByRole('textbox', { name: 'Speaker' }).fill('A reserved older brother');
    expect(await popup.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth)).toBe(true);
    await popup.getByRole('button', { name: 'Generate now' }).click();
    await expect.poll(() => calls.length).toBe(1);
    expect(JSON.stringify(calls[0])).toContain('A reserved older brother');
    release();
    await expect(editor).toHaveValue(body);
  }, { answer: 'I’ll bring you more wood.' });
});

const speakers = { schema: 1, prefs: {}, library: {
  scenes: { 'README.md': { speaker: 'zhou', viewpoint: 'zhou', progress: 1 } },
  items: [
    { kind: 'character', label: '周先生', aliases: ['老周', '老师'], id: 'zhou', facts: [{ text: 'ZHOU_VOICE', knowledge: 'public' }] },
    { kind: 'character', label: '宁溪', aliases: ['阿宁', '老师'], id: 'ning', facts: [
      { text: 'NING_DIALECT', knowledge: 'public' }, { text: 'LATER_SECRET', knowledge: 'public', revealAt: 2 },
      { text: 'PRIVATE_DIARY', knowledge: 'restricted', knownTo: ['zhou'] },
    ] },
    { kind: 'character', label: 'Ada', id: 'ada', facts: [] },
  ],
} };

test('inline: selecting only the inner words binds the attributed speaker and sends just permitted context', async ({ page }) => {
  const body = '门外下起雨。\r\n阿宁对老周说：“我明天再来。”\r\nNEXT_SCENE';
  await writingFixture(page, body, async ({ selectLast, calls, release, snapshot }) => {
    await selectLast('明天再来');
    const popup = page.locator('.writing-popover');
    await popup.getByRole('button', { name: 'Polish dialogue' }).click();
    await expect(popup.getByRole('combobox', { name: 'Speaker' })).toHaveValue('ning');
    await expect(popup.getByRole('button', { name: 'Auto', exact: true })).toHaveAttribute('aria-pressed', 'true');
    expect(calls).toHaveLength(0);
    await popup.getByRole('button', { name: 'Generate now' }).click();
    await expect.poll(() => calls.length).toBe(1);
    const wire = JSON.stringify(calls[0]);
    for (const token of ['阿宁对老周说', '门外下起雨', 'Speaker: 宁溪', 'NING_DIALECT', 'Choose register']) expect(wire).toContain(token);
    expect(wire).not.toMatch(/NEXT_SCENE|ZHOU_VOICE|LATER_SECRET|PRIVATE_DIARY/);
    release();
    await expect.poll(() => snapshot()?.tasks[0]?.original).toBe('明天再来');
  }, { project: speakers, answer: '明儿来' });
});

test('inline: ambiguous shared title prompts before dispatch; manuscript only skips even the chapter speaker', async ({ page }) => {
  await writingFixture(page, '老师问：“谁来？”', async ({ selectLast, calls, release }) => {
    await selectLast('谁来？');
    const popup = page.locator('.writing-popover');
    await popup.getByRole('button', { name: 'Polish dialogue' }).click();
    await expect(popup.getByRole('button', { name: 'Generate now' })).toBeDisabled();
    await expect(popup.locator('optgroup option')).toHaveCount(2);
    expect(calls).toHaveLength(0);
    await popup.getByRole('combobox', { name: 'Speaker' }).selectOption('');
    await popup.getByRole('button', { name: 'Generate now' }).click();
    await expect.poll(() => calls.length).toBe(1);
    expect(JSON.stringify(calls[0])).not.toMatch(/NING_DIALECT|ZHOU_VOICE|Speaker:|PRIVATE_DIARY/);
    release();
  }, { project: speakers });
});

test('inline: a location modifier is not a speaker; only the confirmed voice reaches the model', async ({ page }) => {
  const project = structuredClone(speakers);
  project.library.scenes['README.md'].viewpoint = 'ning';
  project.library.items[1].facts.push({ text: 'NING_ONLY', knowledge: 'restricted', knownTo: ['ning'] });
  await writingFixture(page, '阿宁对面的老周说：“门没锁。”', async ({ selectLast, calls, release }) => {
    await selectLast('门没锁');
    const popup = page.locator('.writing-popover');
    await popup.getByRole('button', { name: 'Polish dialogue' }).click();
    await expect(popup.getByRole('button', { name: 'Generate now' })).toBeDisabled();
    await popup.getByRole('combobox', { name: 'Speaker' }).selectOption('zhou');
    await popup.getByRole('button', { name: 'Generate now' }).click();
    await expect.poll(() => calls.length).toBe(1);
    expect(JSON.stringify(calls[0])).toContain('ZHOU_VOICE');
    expect(JSON.stringify(calls[0])).not.toMatch(/NING_ONLY|NING_DIALECT/);
    release();
  }, { project });
});

test('inline: create a project voice at the caret, reload and add dialogue without replacing text', async ({ page }) => {
  const body = '夜色深了。阿宁低声道：';
  await writingFixture(page, body, async ({ editor, libraryState, calls, release, snapshot }) => {
    const popup = page.locator('.writing-popover');
    const open = async () => {
      await editor.focus();
      await editor.press('Control+End');
      await page.getByRole('button', { name: 'Insert or edit selection' }).click();
      await popup.getByRole('button', { name: 'Add dialogue' }).click();
    };
    await open();
    await popup.getByRole('button', { name: 'New character' }).click();
    await popup.getByLabel('Name', { exact: true }).fill('宁溪');
    await popup.getByLabel('Aliases').fill('阿宁，小宁');
    await popup.getByLabel('Background and voice').fill('NING_SHORT_SENTENCES');
    await popup.getByRole('button', { name: 'Save and select' }).click();
    await expect.poll(() => libraryState()?.items?.[0]?.label).toBe('宁溪');
    const id = libraryState().items[0].id;
    await expect(popup.getByRole('combobox', { name: 'Speaker' })).toHaveValue(id);
    await page.reload();
    await expect(editor).toHaveValue(body);
    await open();
    await expect(popup.getByRole('combobox', { name: 'Speaker' })).toHaveValue(id);
    expect(calls).toHaveLength(0);
    await popup.getByRole('button', { name: 'Generate now' }).click();
    await expect.poll(() => calls.length).toBe(1);
    const wire = JSON.stringify(calls[0]);
    for (const token of ['Mode: insert', 'Speaker: 宁溪', 'NING_SHORT_SENTENCES', '阿宁低声道']) expect(wire).toContain(token);
    release();
    await expect.poll(() => snapshot()?.tasks[0]?.status).toBe('ready');
    await expect(editor).toHaveValue(body);
    await page.locator('.writing-accept').click();
    await expect(editor).toHaveValue(body + '“走吧。”');
  }, { answer: '“走吧。”' });
});

test('inline: competing project update keeps the unsaved character form, never selects a phantom card', async ({ page }) => {
  await writingFixture(page, '“等一等。”', async ({ selectLast, calls, changeOtherTab, libraryState }) => {
    await selectLast('等一等');
    const popup = page.locator('.writing-popover');
    await popup.getByRole('button', { name: 'Polish dialogue' }).click();
    await popup.getByRole('button', { name: 'New character' }).click();
    await popup.getByLabel('Name', { exact: true }).fill('新人');
    changeOtherTab(speakers, null);
    await popup.getByRole('button', { name: 'Save and select' }).click();
    await expect(popup.getByRole('alert')).toBeVisible();
    await expect(popup.getByLabel('Name', { exact: true })).toHaveValue('新人');
    expect(libraryState().items).toHaveLength(3);
    expect(calls).toHaveLength(0);
  });
});

test('inline: a CAS loser after preflight cannot select or queue a rejected character', async ({ page }) => {
  await writingFixture(page, '新人说：“等一等。”', async ({ selectLast, changeOtherTab, libraryState }) => {
    await page.exposeFunction('competingSave', () => changeOtherTab(speakers, null));
    await page.evaluate(() => {
      const forward = window.writingRPC;
      window.writingRPC = async msg => {
        if (msg.op === 'set_writing_state' && !msg.payload.filePath) {
          window.writingRPC = forward;
          await window.competingSave();
        }
        return forward(msg);
      };
    });
    await selectLast('等一等');
    const popup = page.locator('.writing-popover');
    await popup.getByRole('button', { name: 'Polish dialogue' }).click();
    await popup.getByRole('button', { name: 'New character' }).click();
    await popup.getByLabel('Name', { exact: true }).fill('新人');
    await popup.getByRole('button', { name: 'Save and select' }).click();
    await expect(popup.getByRole('alert')).toBeVisible();
    await popup.getByRole('button', { name: 'Cancel' }).click();
    await popup.getByRole('button', { name: 'Back' }).click();
    await popup.getByRole('button', { name: 'Polish dialogue' }).click();
    await expect(popup.getByRole('textbox', { name: 'Speaker' })).toBeVisible();
    expect(libraryState().items.map(i => i.label)).not.toContain('新人');
  });
});

test('inline: a rejected alias on an existing ID cannot bind a queued voice', async ({ page }) => {
  await writingFixture(page, '老师问：“谁来？”\n新人说：“等一等。”', async ({ selectLast, changeOtherTab, calls, release }) => {
    const desk = page.locator('.writing-desk');
    await page.getByRole('button', { name: 'Writing queue 0' }).click();
    await desk.locator('.inline-library > summary').click();
    const card = desk.locator('.inline-library-card').filter({ hasText: '周先生' }).first();
    await card.locator('summary').first().click();
    await card.getByRole('button', { name: 'Edit card' }).click();
    await desk.getByLabel('Aliases (comma-separated)').fill('老师,新人');
    const other = structuredClone(speakers);
    other.library.items[1].aliases.push('新人');
    changeOtherTab(other, null, 1);
    await desk.getByRole('button', { name: 'Save card' }).click();
    await expect(desk).toContainText('Writing state not synced');
    await selectLast('等一等');
    const popup = page.locator('.writing-popover');
    await popup.getByRole('button', { name: 'Polish dialogue' }).click();
    await expect(popup.getByRole('button', { name: 'Add to queue' })).toBeDisabled();
    await expect(popup.locator('option[value="zhou"]')).toHaveCount(0);
    await popup.getByRole('button', { name: 'Close' }).click();
    // Both confirmed cards are teachers. Hiding an unconfirmed rename must
    // not make the remaining teacher look like the sole possible speaker.
    await selectLast('谁来？');
    await popup.getByRole('button', { name: 'Polish dialogue' }).click();
    await expect(popup.getByRole('button', { name: 'Add to queue' })).toBeDisabled();
    await expect(popup.locator('option[value="ning"]:checked')).toHaveCount(0);
    await popup.getByRole('button', { name: 'Close' }).click();
    page.once('dialog', dialog => dialog.accept());
    await desk.getByRole('button', { name: 'Load synced version' }).click();
    await expect(desk).not.toContainText('Writing state not synced');
    await selectLast('等一等');
    await popup.getByRole('button', { name: 'Polish dialogue' }).click();
    await expect(popup.getByRole('combobox', { name: 'Speaker' })).toHaveValue('ning');
    await popup.getByRole('button', { name: 'Generate now' }).click();
    await expect.poll(() => calls.length).toBe(1);
    expect(JSON.stringify(calls[0])).toContain('NING_DIALECT');
    expect(JSON.stringify(calls[0])).not.toContain('ZHOU_VOICE');
    release();
  }, { project: speakers });
});

test('inline: retrying a lost project ACK confirms the same card exactly once', async ({ page }) => {
  await writingFixture(page, '“等一等。”', async ({ selectLast, libraryState }) => {
    await page.evaluate(() => {
      const forward = window.writingRPC;
      window.writingRPC = async msg => {
        const reply = await forward(msg);
        if (msg.op !== 'set_writing_state' || msg.payload.filePath) return reply;
        window.writingRPC = forward;
        return { ok: false, error: 'Lost ACK', errorCode: 'TIMEOUT' };
      };
    });
    await selectLast('等一等');
    const popup = page.locator('.writing-popover');
    await popup.getByRole('button', { name: 'Polish dialogue' }).click();
    await popup.getByRole('button', { name: 'New character' }).click();
    await popup.getByLabel('Name', { exact: true }).fill('新人');
    await popup.getByRole('button', { name: 'Save and select' }).click();
    await expect(popup.getByRole('alert')).toBeVisible();
    const id = libraryState().items[0].id;
    await popup.getByRole('button', { name: 'Save and select' }).click();
    await expect(popup.getByRole('combobox', { name: 'Speaker' })).toHaveValue(id);
    expect(libraryState().items).toHaveLength(1);
  });
});

const voiceScene = { schema: 1, prefs: {}, library: {
  scenes: { 'README.md': { speaker: 'lee', viewpoint: 'lee' } },
  items: [
    { kind: 'character', label: 'Mo', id: 'mo', facts: [{ text: 'MO_VOICE', knowledge: 'public' }] },
    { kind: 'character', label: 'Lee', id: 'lee', facts: [{ text: 'LEE_SECRET', knowledge: 'restricted', knownTo: ['lee'] }] },
  ],
} };
const dialogue = '“It will be fine.”';
async function polishAs(page, selectLast, speaker, run = 'Add to queue') {
  await selectLast(dialogue);
  const popup = page.locator('.writing-popover');
  await popup.getByRole('button', { name: 'Polish dialogue' }).click();
  await popup.getByRole('combobox', { name: 'Speaker' }).selectOption(speaker);
  await popup.getByRole('button', { name: run }).click();
}

test('inline: editing a dialogue marker direction invalidates the old voice even after history restore', async ({ page }) => {
  await writingFixture(page, '入夜。', async ({ editor, calls, release, snapshot }) => {
    await editor.press('Control+End');
    await page.keyboard.insertText('【对：阿宁接话】');
    await editor.press('Control+Enter');
    await expect(editor).toHaveValue('入夜。');
    await page.getByRole('button', { name: 'Writing queue 1' }).click();
    const desk = page.locator('.writing-desk');
    release();
    await desk.getByRole('button', { name: 'Run chapter', exact: true }).click();
    await expect.poll(() => snapshot()?.tasks[0]?.status).toBe('ready');
    await desk.locator('.writing-list button').first().click();
    await desk.locator('summary').filter({ hasText: 'Instruction and original' }).click();
    const field = desk.getByLabel('Instruction and original');
    await field.fill((await field.inputValue()).replace('阿宁接话', '老周接话'));
    await expect(desk.locator('.writing-accept')).toBeDisabled();
    await desk.getByRole('button', { name: 'Rewrite / refine' }).click();
    await expect.poll(() => snapshot()?.tasks[0]?.versions.length).toBe(2);
    expect(JSON.stringify(calls[0])).toContain('NING_DIALECT');
    expect(JSON.stringify(calls[1])).toContain('ZHOU_VOICE');
    await expect(desk.locator('.writing-accept')).toBeEnabled();
    await desk.locator('summary').filter({ hasText: 'Revision history' }).click();
    await desk.getByRole('button', { name: 'Restore suggestion' }).first().click();
    await expect(desk.locator('.writing-accept')).toBeDisabled();
    await expect(editor).toHaveValue('入夜。');
  }, { project: speakers, answer: n => n === 1 ? '旧稿' : '新稿' });
});

test('inline: failed speaker switch and history restore cannot reattribute a previous suggestion', async ({ page }) => {
  await writingFixture(page, dialogue, async ({ selectLast, calls, release, snapshot }) => {
    release();
    await polishAs(page, selectLast, 'mo', 'Generate now');
    const desk = page.locator('.writing-desk');
    const refine = desk.getByRole('button', { name: 'Rewrite / refine' });
    await expect.poll(() => snapshot()?.tasks[0]?.status).toBe('ready');
    await desk.locator('summary').filter({ hasText: 'References used' }).click();
    await desk.locator('.writing-task select').selectOption('lee');
    await expect(desk.locator('.writing-accept')).toBeDisabled();
    await refine.click();
    await expect.poll(() => snapshot()?.tasks[0]?.status).toBe('failed');
    await refine.click();
    await expect.poll(() => snapshot()?.tasks[0]?.status).toBe('ready');
    await desk.locator('summary').filter({ hasText: 'Revision history' }).click();
    await desk.getByRole('button', { name: 'Restore suggestion' }).first().click();
    await expect(desk.locator('.writing-accept')).toBeDisabled();
    await refine.click();
    await expect.poll(() => calls.length).toBe(4);
    for (const request of calls.slice(1)) {
      expect(JSON.stringify(request)).toContain('Speaker: Lee');
      expect(JSON.stringify(request)).not.toMatch(/MO_VOICE|MO_ONLY/);
    }
  }, { project: voiceScene, answer: n => n === 1 ? 'MO_ONLY' : n === 2 ? null : 'LEE_ONLY' });
});

test('inline: combining tasks keeps an explicit speaker, refuses conflicting speakers', async ({ page }) => {
  await writingFixture(page, dialogue, async ({ selectLast, calls, release, snapshot }) => {
    const desk = page.locator('.writing-desk');
    async function combine() {
      await page.getByRole('button', { name: /Writing queue 2/ }).click();
      await desk.locator('.writing-list button').first().click();
      await desk.getByRole('button', { name: 'Combine similar tasks' }).click();
    }
    await polishAs(page, selectLast, 'mo');
    await polishAs(page, selectLast, 'mo');
    await combine();
    await desk.getByRole('button', { name: 'Generate now' }).click();
    await expect.poll(() => calls.length).toBe(1);
    expect(JSON.stringify(calls[0])).toContain('Speaker: Mo');
    expect(JSON.stringify(calls[0])).not.toContain('LEE_SECRET');
    release();
    await expect.poll(() => snapshot()?.tasks[0]?.status).toBe('ready');
    await desk.getByRole('button', { name: 'Close', exact: true }).click();
    await polishAs(page, selectLast, 'lee');
    await combine();
    await expect(desk).toContainText('Different speakers');
    expect(calls).toHaveLength(1);
  }, { project: voiceScene, answer: 'All right.' });
});

test('comment margin: follows the source in both modes, keeps colliding cards apart, and collapses', async ({ page }) => {
  await page.setViewportSize({ width: 1500, height: 780 });
  const lead = 'Repeated phrase.';
  const anchor = `${lead} Neighbor phrase.`;
  const body = `**Repeated phrase.**\n\n${'Intro paragraph.\n\n'.repeat(22)}${anchor}\n\n${'More prose.\n\n'.repeat(25)}`;
  await writingFixture(page, body, async ({ editor, selectLast, calls }) => {
    await addComment(page, selectLast, lead, 'On the literal occurrence', true);
    await addComment(page, selectLast, 'Neighbor phrase.', 'A nearby note', true);
    const desk = page.locator('.writing-desk');
    const list = desk.locator('.writing-comment-list');
    const cards = list.locator('.writing-comment');
    const editMark = page.locator('.comment-mirror .comment-highlight').first();
    await expect(list).toHaveClass(/follows-source/);
    await editor.evaluate(el => {
      const highlight = el.previousElementSibling.querySelector('.comment-highlight');
      el.scrollTop += highlight.getBoundingClientRect().top - el.getBoundingClientRect().top - 260;
    });
    await expect.poll(async () => Math.abs((await cards.first().boundingBox()).y - (await editMark.boundingBox()).y)).toBeLessThan(5);
    const [first, second] = await Promise.all([cards.first().boundingBox(), cards.last().boundingBox()]);
    expect(second.y).toBeGreaterThanOrEqual(first.y + first.height + 6);
    const editBox = await editMark.boundingBox();
    await page.mouse.click(editBox.x + 10, editBox.y + 8);
    await expect(cards.first()).toHaveAttribute('aria-current', 'true');

    await page.getByRole('button', { name: 'Read', exact: true }).click();
    await expect(page.locator('.canvas-doc-content')).toBeVisible();
    await expect(editor).toBeHidden();
    const readerAnchor = page.locator('.canvas-doc-content p').filter({ hasText: anchor });
    await readerAnchor.evaluate(el => { el.closest('.canvas-doc-scroll').scrollTop = el.offsetTop - 240; });
    const readerMark = () => page.evaluate(() => {
      const [range] = CSS.highlights.get('creation-comment') || [];
      if (!range) return null;
      const { x, y } = range.getBoundingClientRect();
      return { x, y, parent: range.startContainer.parentElement.textContent };
    });
    await expect.poll(async () => (await readerMark())?.parent).toBe(anchor);
    await expect.poll(async () => Math.abs((await cards.first().boundingBox()).y - (await readerMark()).y)).toBeLessThan(5);
    await readerAnchor.evaluate(el => { el.closest('.canvas-doc-scroll').scrollTop += 48; });
    await expect.poll(async () => Math.abs((await cards.first().boundingBox()).y - (await readerMark()).y)).toBeLessThan(5);
    const readBox = await readerMark();
    await page.mouse.click(readBox.x + 10, readBox.y + 8);
    await expect(cards.first()).toHaveAttribute('aria-current', 'true');
    await expect.poll(() => page.evaluate(() => [...CSS.highlights.get('creation-comment-active') || []][0]?.toString())).toBe(lead);

    await page.locator('.canvas-comments').click();
    await expect(desk).toBeHidden();
    await expect(readerAnchor).toBeVisible();
    await page.locator('.canvas-comments').click();
    await expect(desk).toBeVisible();
    await expect(editor).toBeHidden();
    await page.locator('.canvas-comments').click();
    await page.setViewportSize({ width: 320, height: 760 });
    await page.locator('.canvas-comments').click();
    await expect(editor).toBeVisible();
    await expect(list).not.toHaveClass(/follows-source/);
    await expect(cards).toHaveCount(2);
    expect(await desk.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect(calls).toEqual([]);
  });
});

test('annotated turn: explicit snapshot sends full text and open notes once, not via slash commands', async ({ page }) => {
  const body = 'Start.\r\n' + '正文'.repeat(1200) + ' Again.\r\nAgain. @Ada';
  await writingFixture(page, body, async ({ selectLast, calls, writes }) => {
    await addComment(page, selectLast, 'Again.', 'Only second @Lin');
    await addComment(page, selectLast, 'Start.', 'Private resolved');
    const desk = page.locator('.writing-desk');
    await desk.locator('.writing-comment').first().click();
    await desk.getByRole('button', { name: 'Resolve comment' }).click();
    await desk.locator('.comment-options summary').click();
    await desk.getByLabel('Chapter brief').fill('Keep the rhythm');
    const chat = page.locator('.test-composer');
    const input = chat.locator('textarea');
    const chip = chat.locator('.canvas-chip-annotated');
    await input.fill('Read and revise');
    const attach = desk.getByRole('button', { name: 'Attach to chat' });
    await attach.click();
    await expect(chip).toContainText('Annotated snapshot · 1');
    await expect(input).toHaveValue('Read and revise');
    await chip.locator('button').click();
    await expect(chip).toHaveCount(0);
    await attach.click();
    await expect(chip).toBeVisible();
    await input.fill('/help');
    await expect(chip).toHaveCount(0);
    await input.fill('Read and revise');
    await expect(chip).toHaveCount(1);
    expect(await page.evaluate(() => window.sessionSends)).toEqual([]);
    await chat.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(chip).toHaveCount(0);
    const [message] = await page.evaluate(() => window.sessionSends);
    expect(message).not.toMatch(/Private resolved|@Lin|@Ada/);
    expect(message.endsWith('\n\nRead and revise')).toBe(true);
    const data = JSON.parse(message.split('\n')[1].slice(2));
    expect(data.brief).toBe('Keep the rhythm');
    expect(data.segments).toEqual([body.slice(0, body.lastIndexOf('Again.')), { begin: 'C1', comment: 'Only second @Lin' }, 'Again.', { end: 'C1' }, ' @Ada']);
    expect(calls).toEqual([]);
    expect(writes).toEqual([]);
  });
});

test('annotated turn: save only and save with a quick AI revision have separate consent', async ({ page }) => {
  await writingFixture(page, `Zero.\n${sentence}`, async ({ selectLast, calls, release, writes }) => {
    await addComment(page, selectLast, 'Zero.', 'Not part of the quick edit');
    expect(calls).toHaveLength(0);
    await selectLast();
    await page.locator('.inline-comment').click();
    await page.locator('.comment-form textarea').fill('Only this note');
    await page.getByRole('button', { name: 'Save & revise with AI' }).click();
    await expect.poll(() => calls.length).toBe(1);
    expect(JSON.stringify(calls[0])).toContain('Only this note');
    expect(JSON.stringify(calls[0])).not.toContain('Not part of the quick edit');
    release();
    await expect(page.locator('.writing-preview mark')).toHaveText(shorter);
    expect(writes).toHaveLength(0);
  });
});

test('annotated turn: chapter revision uses one request and maps reordered edits to exact duplicate spans', async ({ page }) => {
  const body = 'Same.\r\nMiddle.\r\nSame.';
  await writingFixture(page, body, async ({ editor, selectLast, calls, release, snapshot, writes }) => {
    await page.evaluate(() => window.enableChapterReview());
    await addComment(page, selectLast, 'Same.', 'Soften');
    await addComment(page, selectLast, 'Middle.', 'Trim');
    const desk = page.locator('.writing-desk');
    await desk.locator('.comment-options summary').click();
    await desk.getByLabel('Chapter brief').fill('One voice');
    await desk.getByRole('button', { name: /Revise chapter/ }).click();
    await expect.poll(() => calls.length).toBe(1);
    const request = JSON.stringify(calls[0]);
    for (const key of ['One voice', 'Soften', 'Trim', 'Same.', 'Middle.']) expect(request).toContain(key);
    release();
    await expect(desk.locator('.writing-comment')).toHaveText([/For review/, /For review/]);
    expect(snapshot().board.comments.map(x => x.replacement)).toEqual(['Last.', 'Mid.']);
    expect(writes).toEqual([]);
    await desk.locator('.writing-comment').last().click();
    await desk.locator('.writing-accept').click();
    await expect(editor).toHaveValue('Same.\nMiddle.\nLast.');
    await expect.poll(() => writes).toEqual(['Same.\r\nMiddle.\r\nLast.']);
    expect(calls.length).toBe(1);
  }, { answer: JSON.stringify({ edits: [{ id: 'C2', text: 'Last.' }, { id: 'C1', text: 'Mid.' }] }) });
});

test('annotated turn: changing the draft during generation discards the entire response', async ({ page }) => {
  await writingFixture(page, 'First.\nSecond.', async ({ editor, selectLast, calls, release, snapshot }) => {
    await page.evaluate(() => window.enableChapterReview());
    await addComment(page, selectLast, 'First.', 'Trim');
    const desk = page.locator('.writing-desk');
    await desk.getByRole('button', { name: /Revise chapter/ }).click();
    await expect.poll(() => calls.length).toBe(1);
    await editor.fill('First.\nSecond. Third.');
    release();
    await expect(desk).toContainText('Results discarded');
    expect(snapshot().board.comments[0].versions).toEqual([]);
  }, { answer: JSON.stringify({ edits: [{ id: 'C1', text: 'New.' }] }) });
});

test('annotated turn: explicit multi-lens opt-in passes author notes without changing the numbered manuscript', async ({ page }) => {
  await writingFixture(page, 'First.\nSecond.', async ({ selectLast, calls, release }) => {
    await page.evaluate(() => window.enableChapterReview());
    await addComment(page, selectLast, 'Second.', 'Adjust the ending');
    await page.locator('.canvas-review-trigger').click();
    const panel = page.locator('.canvas-review-panel');
    const include = panel.getByRole('checkbox', { name: /Include open comments/ });
    await expect(include).not.toBeChecked();
    await include.check();
    await panel.locator('.canvas-review-custom-input').fill('Read as a proofreader');
    await panel.locator('.canvas-review-custom-input').press('Enter');
    await expect.poll(() => calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      const payload = JSON.stringify(call);
      expect(payload).toContain('Adjust the ending');
      expect(payload).toContain('2: Second.');
    }
    release();
  }, { answer: JSON.stringify({ summary: 'fine', annotations: [] }) });
});

test('annotated turn: chapter request cannot override a note restricted to manuscript text', async ({ page }) => {
  const project = { schema: 1, prefs: {}, library: { items: [
    { kind: 'character', id: 'ada', label: 'Ada', facts: [{ text: 'ADA_PRIVATE_DETAIL', knowledge: 'public' }] },
  ] } };
  await writingFixture(page, 'Ada waits.\nThe bell rings.', async ({ selectLast, calls, release }) => {
    await page.evaluate(() => window.enableChapterReview());
    await addComment(page, selectLast, 'Ada waits.', 'Trim');
    const desk = page.locator('.writing-desk');
    await desk.locator('.writing-comment').click();
    const textOnly = desk.getByLabel('Text only', { exact: true });
    await textOnly.evaluate(el => el.closest('details').open = true);
    await textOnly.check();
    await desk.locator('.writing-bar button').first().click();
    await desk.getByRole('button', { name: /Revise chapter/ }).click();
    await expect.poll(() => calls.length).toBe(1);
    expect(JSON.stringify(calls[0])).not.toContain('ADA_PRIVATE_DETAIL');
    release();
    await expect(desk.locator('.writing-comment')).toContainText('For review');
  }, { project, answer: JSON.stringify({ edits: [{ id: 'C1', text: 'Ada stays.' }] }) });
});

for (const large of [false, true]) test(`comment anchors: Markdown heading cannot hide other notes (${large ? 'long' : 'short'})`, async ({ page }) => {
  const lines = Array.from({ length: 15 }, (_, i) => `Paragraph ${i}${i % 2 ? ':' : '.'}`);
  const body = ['# Heading', '# Closed #', '  1. First item', '[ref]: https://example.org',
    '> 1. A quoted item.\n>    Further detail.\nLazy continuation.', 'Use `npm start`', ...lines, large ? 'a'.repeat(260000) : 'Last.'].join('\n\n');
  await writingFixture(page, body, async ({ selectLast, record, changeOtherTab, editor }) => {
    await addComment(page, selectLast, '# Heading', 'Title');
    await expect.poll(() => record().state?.board.comments?.length).toBe(1);
    const { state, revision } = record();
    for (const original of ['# Closed #', '1. First item', 'Use `npm start`', ...lines]) {
      const start = body.indexOf(original);
      state.board.comments.push({ ...state.board.comments[0], id: original, start, end: start + original.length, original });
    }
    changeOtherTab(state, 'README.md', revision);
    await page.reload();
    await expect(editor).toBeVisible();
    await expect(page.locator('.comment-highlight')).toHaveCount(19);
    await page.getByRole('button', { name: 'Read', exact: true }).click();
    await expect.poll(() => page.evaluate(() => [...CSS.highlights.get('creation-comment') || []].map(r => r.toString()))).toEqual(['Heading', 'Closed', 'First item', 'Use npm start', ...lines]);
  });
});

test('annotated turn: a rejected chapter save publishes neither a suggestion nor success', async ({ page }) => {
  await writingFixture(page, 'Beginning.', async ({ selectLast, record, changeOtherTab, release, calls, editor }) => {
    await addComment(page, selectLast, 'Beginning.', 'Shorten.');
    await expect.poll(() => record().state?.board.comments?.length).toBe(1);
    const { state, revision } = record();
    state.board.notes.push({ text: 'x'.repeat(3 * 1024 * 1024 - Buffer.byteLength(JSON.stringify(state)) - 4000) });
    changeOtherTab(state, 'README.md', revision);
    await page.reload();
    await expect(editor).toBeVisible();
    await page.evaluate(() => window.enableChapterReview());
    const desk = page.locator('.writing-desk');
    await page.locator('.canvas-comments').click();
    await desk.getByRole('button', { name: /Revise chapter/ }).click();
    release();
    await expect(desk).toContainText('Writing state too large', { timeout: 10000 });
    expect(calls).toHaveLength(1);
    await expect(desk).not.toContainText('Suggestions ready');
    await expect(desk.locator('.writing-comment')).not.toContainText('For review');
    expect(record().state.board.comments[0].status).toBe('noted');
  }, { answer: JSON.stringify({ edits: [{ id: 'C1', text: 'X'.repeat(3000) }] }) });
});

test('annotated turn: lost chapter ACK stays unconfirmed until retry and never duplicates a candidate', async ({ page }) => {
  await writingFixture(page, 'Beginning.', async ({ selectLast, record, release, calls }) => {
    await page.evaluate(() => window.enableChapterReview());
    await addComment(page, selectLast, 'Beginning.', 'Shorten.');
    await page.evaluate(() => {
      const rpc = window.writingRPC;
      let lost = false;
      window.writingRPC = async msg => {
        const reply = await rpc(msg);
        if (!lost && msg.op === 'set_writing_state' && msg.payload.state.board?.comments?.[0].status === 'ready') {
          lost = true;
          return { ok: false, error: 'ACK lost' };
        }
        return reply;
      };
    });
    const desk = page.locator('.writing-desk');
    await desk.getByRole('button', { name: /Revise chapter/ }).click();
    release();
    await expect(desk.locator('[role=alert]')).toContainText('ACK lost');
    await expect(desk.locator('.writing-comment')).not.toContainText('For review');
    const confirmed = record();
    expect(confirmed.state.board.comments[0].versions).toHaveLength(1);
    await desk.getByRole('button', { name: 'Retry sync' }).click();
    await expect(desk.locator('[role=alert]')).toHaveCount(0);
    await expect(desk.locator('.writing-comment')).toContainText('For review');
    expect(record()).toEqual(confirmed);
    expect(calls).toHaveLength(1);
  }, { answer: JSON.stringify({ edits: [{ id: 'C1', text: 'Start.' }] }) });
});
