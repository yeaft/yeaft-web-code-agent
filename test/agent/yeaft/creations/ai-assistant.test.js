import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../../../../agent/yeaft/config.js';
import { createLLMAdapter } from '../../../../agent/yeaft/llm/adapter.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCreationAiAssistant, createCreationService, MAX_CONCURRENT_JOBS } from '../../../../agent/yeaft/creations/index.js';

vi.mock('../../../../agent/yeaft/config.js', async importOriginal => ({ ...await importOriginal(), loadConfig: vi.fn() }));
vi.mock('../../../../agent/yeaft/llm/adapter.js', async importOriginal => ({ ...await importOriginal(), createLLMAdapter: vi.fn() }));
vi.mock('../../../../agent/yeaft/llm/models-dev.js', async importOriginal => {
  const actual = await importOriginal();
  const limits = { 'fixture-small-model': 16000, 'fixture-large-model': 24000 };
  return { ...actual, lookupModelLimitSync: (id, ...args) => Object.hasOwn(limits, id)
    ? { output: limits[id] } : actual.lookupModelLimitSync(id, ...args) };
});

let assistant, service, dir;
afterEach(async () => {
  await assistant?.close();
  await service?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
  assistant = service = dir = undefined;
  vi.restoreAllMocks();
});
const errorCode = code => expect.objectContaining({ code });
const json = (summary = '', annotations = []) => ({ text: JSON.stringify({ summary, annotations }) });
const editing = { selectedText: 'A cat.', preset: 'polish' };
const create = (adapter, store) => {
  const events = [];
  const adapterFactory = vi.fn(async () => ({ adapter, model: 'default-model' }));
  assistant = createCreationAiAssistant({ adapterFactory, store, emitEvent: event => events.push(event) });
  return { events, adapterFactory };
};

const createServiceWithProvider = call => {
  dir = mkdtempSync(join(tmpdir(), 'yeaft-ai-review-'));
  const events = [];
  service = createCreationService({ yeaftDir: join(dir, 'agent-data'), adapterFactory: async () => ({ adapter: { call } }), emitEvent: event => events.push(event) });
  assistant = service.aiAssistant;
  const { store } = service;
  const creationId = store.createCreation({ id: 'reviewed' }).id;
  return { store, creationId, events, review: { creationId, filePath: 'docs/ch1.md', content: 'Draft.', lensIds: ['chief_editor'] } };
};

describe('Creation AI assistant', () => {
  it('acks before streaming; uses only the supplied text, chooses the matching context, and returns reconstructable diff hunks', async () => {
    const captureStream = vi.fn(async function* () {
      yield { type: 'thinking_delta', text: 'not visible' };
      yield { type: 'text_delta', text: '```md\nA ' };
      yield { type: 'text_delta', text: 'dog.\r\nNext\n```' };
      yield { type: 'stop', stopReason: 'end_turn' };
    });
    const stream = vi.fn();
    const store = { getCreation: vi.fn(() => ({ category: 'article' })) };
    const { events, adapterFactory } = create({ captureStream, stream }, store);
    const payload = { ...editing, selectedText: 'A cat.\r\nNext', creationId: 'made', filePath: 'notes/chapter.md',
      lineStart: 4, fullContent: 'A cat.\r\nNext\r\nRight before\r\nA cat.\r\nNext\r\nRight after', model: 'picked', effort: 'low' };
    const ack = assistant.startInlineEdit(payload, { targetClientId: 'tab-1' });
    expect(ack).toEqual({ jobId: expect.any(String), status: 'running' });
    expect(assistant.hasActiveWork()).toBe(true);
    expect(adapterFactory).not.toHaveBeenCalled();
    payload.selectedText = 'later mutation';
    const result = await assistant.waitForJob(ack.jobId);
    expect(stream).not.toHaveBeenCalled();
    const [params] = captureStream.mock.calls[0];
    expect(params).toMatchObject({ model: 'picked', effort: 'low', tools: [], system: expect.stringContaining('Return ONLY the revised replacement text') });
    expect(JSON.parse(params.messages[0].content)).toMatchObject({ fileName: 'chapter.md', selectedText: 'A cat.\r\nNext',
      beforeContext: expect.stringMatching(/Right before\r\n$/), afterContext: '\r\nRight after' });
    expect(store.getCreation).toHaveBeenCalledWith('made');
    expect(result).toMatchObject({ status: 'completed', originalText: 'A cat.\r\nNext', revisedText: 'A dog.\r\nNext' });
    expect(result.diffHunks).toEqual([{ type: 'equal', text: 'A ' }, { type: 'del', text: 'cat' }, { type: 'add', text: 'dog' }, { type: 'equal', text: '.\r\nNext' }]);
    expect(events.map(event => event.type)).toEqual(['inline_edit_delta', 'inline_edit_delta', 'inline_edit_complete']);
    expect(events.every(event => event._targetClientId === 'tab-1' && event.jobId === ack.jobId && event.filePath === 'notes/chapter.md')).toBe(true);
    expect(assistant.hasActiveWork()).toBe(false);
  });

  it('rejects unsafe reference exploration text before it becomes an applicable draft', async () => {
    const { store, creationId } = createServiceWithProvider(async () => ({ text: 'idea\u0000end' }));
    const expectedBindingRevision = store.getCreation(creationId).workspaceBindingRevision;
    const { jobId } = await service.request({ op: 'inline_edit', payload: { creationId, filePath: 'notes.md',
      selectedText: 'Text', instruction: 'Explore', writing: { mode: 'explore', expectedBindingRevision } } });
    expect(await assistant.waitForJob(jobId)).toMatchObject({ status: 'failed', revisedText: '', canApply: false });
  });

  it('bounds jobs, prevents cross-tab cancellation, and closes even when the provider ignores abort', async () => {
    const call = vi.fn(() => new Promise(() => {}));
    const { events } = create({ call });
    const jobs = Array.from({ length: MAX_CONCURRENT_JOBS }, () => assistant.startInlineEdit(editing, { targetClientId: 'owner-tab' }).jobId);
    const waits = jobs.map(assistant.waitForJob);
    expect(() => assistant.startReview({ content: 'blocked' })).toThrow(errorCode('BUSY'));
    await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(MAX_CONCURRENT_JOBS));
    expect(() => assistant.cancelJob(jobs[0], { targetClientId: 'other-tab' })).toThrow(errorCode('NOT_FOUND'));
    expect(assistant.cancelJob(jobs[0], { targetClientId: 'owner-tab' })).toEqual({ jobId: jobs[0], cancelled: true });
    expect(assistant.cancelJob(jobs[0], { targetClientId: 'owner-tab' }).cancelled).toBe(false);
    await assistant.close();
    expect((await Promise.all(waits)).every(job => job.status === 'cancelled')).toBe(true);
    expect(call.mock.calls.every(([params]) => params.signal.aborted)).toBe(true);
    expect(events).toHaveLength(MAX_CONCURRENT_JOBS);
    expect(assistant.hasActiveWork()).toBe(false);
    expect(() => assistant.startInlineEdit(editing)).toThrow(errorCode('INVALID_STATE'));
  });

  it('revokes durable jobs by grant across sockets without touching another grant on the same client', async () => {
    const { events } = create({ call: vi.fn() });
    const oldSocket = {};
    const newSocket = {};
    const start = (grantId, originSocket) => assistant.launchManagedJob(
      { creationId: 'made', filePath: 'chapter.md' },
      { targetClientId: 'shared-tab', grantId, originSocket },
      ({ signal, emit }) => { emit('test_delta', {}); return signal.aborted; },
      null,
      { durable: true },
    );
    const jobs = [start('revoked', oldSocket), start('revoked', newSocket), start('other', newSocket)];
    const done = jobs.map(assistant.waitForJob);
    expect(assistant.cancelClientJobs('shared-tab', { originSocket: oldSocket, reason: 'disconnect' }).cancelledCount).toBe(0);
    expect(assistant.cancelClientJobs('shared-tab', { originSocket: newSocket, grantId: 'revoked' }).cancelledCount).toBe(2);
    expect(await Promise.all(done)).toEqual([true, true, false]);
    expect(events.map(e => e.jobId)).toEqual([jobs[2]]);
  });

  it('checks the workspace snapshot at commit even if binding bypasses local cancellation', async () => {
    let finish;
    const { store, creationId, events, review } = createServiceWithProvider(() => new Promise(resolve => { finish = resolve; }));
    const { jobId } = assistant.startReview(review);
    const done = assistant.waitForJob(jobId);
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    const rootDir = join(dir, 'workspace');
    mkdirSync(rootDir);
    expect(store.ensureWorkspace(creationId, { rootDir }).creation.rootDir).toBe(rootDir);
    finish(json('stale'));
    expect(await done).toMatchObject({ superseded: true });
    expect(store.getDocReview(creationId, review.filePath)).toBeNull();
    expect(events.some(event => event.type.startsWith('doc_'))).toBe(false);
  });

  it('qa-tools enforces public-egress URL/IP rules and pinned no-follow workspace sandboxing', async () => {
    const fs = await import('node:fs');
    const {
      isPublicIp, validatePublicHttpsUrl, redactUrlForSummary,
      buildDefaultReadingQaTools, sanitizeQaToolInput,
    } = await import('../../../../agent/yeaft/creations/qa-tools.js');

    // SSRF & credential rejection
    for (const badIp of ['127.0.0.1', '10.0.0.1', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '::1', 'fc00::1', 'fe80::1', '::ffff:127.0.0.1']) {
      expect(isPublicIp(badIp), badIp).toBe(false);
    }
    expect(isPublicIp('93.184.216.34')).toBe(true);
    expect(() => validatePublicHttpsUrl('http://example.com')).toThrow();
    expect(() => validatePublicHttpsUrl('https://user:pass@example.com/path')).toThrow();
    expect(() => validatePublicHttpsUrl('https://127.0.0.1/admin')).toThrow();
    expect(() => validatePublicHttpsUrl('https://169.254.169.254/latest/meta-data')).toThrow();
    expect(redactUrlForSummary('https://example.com/docs/a?token=secret#frag')).toBe('https://example.com/docs/a');

    // Workspace sandboxing (symlinks, traversal, boundRootIdentity)
    const testDir = fs.mkdtempSync(join(tmpdir(), 'qa-tools-'));
    try {
      const wsDir = join(testDir, 'qa-ws');
      const outsideDir = join(testDir, 'outside');
      mkdirSync(join(wsDir, 'sources'), { recursive: true });
      mkdirSync(outsideDir, { recursive: true });
      fs.writeFileSync(join(wsDir, 'sources', 'note.md'), '辨证论治是中医核心。\n第二行内容。');
      fs.writeFileSync(join(outsideDir, 'secret.txt'), 'TOP_SECRET');
      fs.symlinkSync(join(outsideDir, 'secret.txt'), join(wsDir, 'sources', 'escape.txt'));

      const realWs = fs.realpathSync(wsDir);
      const wsStat = fs.statSync(realWs, { bigint: true });
      const bundle = await buildDefaultReadingQaTools({
        workspaceBinding: { rootDir: realWs, boundRootIdentity: { dev: String(wsStat.dev), ino: String(wsStat.ino) } },
        config: { search: { disableWebResearch: true } },
      });
      expect(bundle.hasWebTools).toBe(false);
      expect(bundle.hasLocalTools).toBe(true);

      const byName = new Map(bundle.defs.map(d => [d.name, d]));
      const listOut = JSON.parse(await byName.get('ListDir').execute({ path: 'sources' }));
      expect(listOut.entries).toEqual([{ path: 'sources/note.md', type: 'file' }]); // symlink omitted

      const readOut = JSON.parse(await byName.get('FileRead').execute({ file_path: 'sources/note.md', offset: 0, limit: 10 }));
      expect(readOut.content).toContain('辨证论治是中医核心');

      await expect(byName.get('FileRead').execute({ file_path: 'sources/escape.txt', offset: 0, limit: 10 })).rejects.toThrow();
      expect(() => sanitizeQaToolInput('FileRead', { file_path: '../outside/secret.txt' })).toThrow();

      const grepOut = JSON.parse(await byName.get('Grep').execute({ pattern: '辨证论治', path: '.', case_insensitive: true }));
      expect(grepOut.matches).toHaveLength(1);
      expect(grepOut.matches[0].path).toBe('sources/note.md');

      // Mismatched boundRootIdentity disables local tools
      const badBundle = await buildDefaultReadingQaTools({
        workspaceBinding: { rootDir: realWs, boundRootIdentity: { dev: '0', ino: '0' } },
        config: { search: { disableWebResearch: true } },
      });
      expect(badBundle.hasLocalTools).toBe(false);
    } finally {
      fs.rmSync(testDir, { recursive: true, force: true });
    }
  });

});
