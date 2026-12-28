// @vitest-environment happy-dom
import { beforeAll, afterEach, describe, expect, it, vi } from 'vitest';
import * as Vue from 'vue';

let createWsHandler;

beforeAll(async () => {
  globalThis.Vue = Vue;
  ({ createWsHandler } = await import('../../web/components/files/wsHandler.js'));
});

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); localStorage.clear(); });

function harness() {
  const openFiles = Vue.ref([]);
  const activeFileIndex = Vue.ref(-1);
  const activeFile = Vue.computed(() => openFiles.value[activeFileIndex.value]);
  const cursor = vi.fn();
  const createEditor = vi.fn(file => {
    file.cmInstance = { setCursor: cursor, scrollIntoView: vi.fn(), focus: vi.fn() };
  });
  const openFileInTab = vi.fn((path, name, owner) => {
    openFiles.value.push({
      path, name, ...owner, requestId: 'read-1', loading: true,
      content: null, originalContent: null, fileType: 'text', cmInstance: null,
    });
    activeFileIndex.value = openFiles.value.length - 1;
  });
  const renderOfficeLocal = vi.fn();
  const handler = createWsHandler({
    store: { currentAgent: 'agent-b', currentConversation: '_workbench:yeaft:agent-b:session-y' },
    normalizePath: path => path?.replace(/\\/g, '/'),
    getEffectiveWorkDir: () => '/fixture/project',
    openFiles, activeFileIndex, activeFile,
    fileSaving: Vue.ref(false), saveTabsState: vi.fn(), createEditor, openFileInTab,
    tree: {}, fp: {}, qo: {}, ops: { takePendingDownload: () => null },
    textPreviewMode: Vue.ref(false), renderOfficeLocal, editorContainer: Vue.ref(null),
    routeKey: 'yeaft:agent-b:session-y', workspaceGeneration: 'generation-1',
  });
  return { ...handler, openFiles, createEditor, cursor, renderOfficeLocal };
}

describe('Files response correlation', () => {
  it('does not accept a matching request id from a different conversation', () => {
    const h = harness();
    h.handleOpenFile({ detail: {
      filePath: 'docs/guide.txt', agentId: 'agent-b',
      conversationId: '_workbench:yeaft:agent-b:session-y',
      workbenchRouteKey: 'yeaft:agent-b:session-y', workspaceGeneration: 'generation-1',
    } });
    h.handleWorkbenchMessage({ detail: {
      type: 'file_content', requestId: 'read-1', filePath: '/fixture/project/docs/guide.txt',
      content: 'wrong', agentId: 'agent-b', conversationId: '_workbench:yeaft:agent-b:other',
      workbenchRouteKey: 'yeaft:agent-b:session-y', workbenchWorkspaceGeneration: 'generation-1',
    } });
    expect(h.openFiles.value[0]).toMatchObject({ loading: true, content: null });
  });
});

describe('Files transfer ownership', () => {
  async function setup() {
    const { createUploads } = await import('../../web/components/files/uploads.js');
    const direct = vi.spyOn(await import('../../web/components/files/direct.js'), 'directFiles').mockReturnValue(null);
    const sent = [];
    const store = Vue.shallowReactive({ owner: 'alice', ws: { readyState: 1 }, currentAgent: 'a', workbenchDirectSupported: true,
      workbenchUploadSupported: true, agents: [{ id: 'a', capabilities: ['workbench_upload_chunks'] }],
      sendWsMessage: message => sent.push(message) });
    const queue = createUploads(store, { owner: () => store.owner, identity: () => 'route', t: s => s, getEffectiveWorkDir: () => '/root', refreshDirectory() {} });
    const upload = () => queue.enqueue([new File(['a'], 'a.txt')], '/root');
    const ack = async () => {
      await vi.waitFor(() => expect(sent[0]?.uploadChunk.name).toBe('a.txt'));
      queue.accept({ requestId: sent[0].requestId, success: true, complete: true, written: 1 });
    };
    return { store, sent, queue, direct, upload, ack };
  }
  afterEach(() => vi.restoreAllMocks());

  it('does not cancel the pending relay write when a concurrent download is cancelled', async () => {
    const { queue, direct, upload, sent, ack } = await setup();
    const writing = upload();
    await vi.waitFor(() => expect(sent.length).toBe(1));
    const read = Promise.withResolvers();
    direct.mockReturnValue({ get: () => read.promise });
    const downloading = queue.download('/root/b');
    await vi.waitFor(() => expect(queue.rows.value.length).toBe(2));
    queue.remove(queue.rows.value[1]);
    read.reject(new Error('closed'));
    await downloading;
    await ack();
    await writing;
    expect(queue.rows.value[0].state).toBe('done');
    queue.cleanup();
  });

  it('rebinds a cached Files panel after reconnect and relays an unsubmitted write', async () => {
    const { queue, store, direct, upload, ack } = await setup();
    store.ws = { readyState: 1 };
    const put = vi.fn().mockRejectedValue(Object.assign(new Error('closed'), { safeToRelay: true }));
    direct.mockReturnValue({ put });
    const writing = upload();
    await ack();
    await writing;
    expect(put).toHaveBeenCalledOnce();
    expect(queue.rows.value[0]).toMatchObject({ state: 'done', transport: 'relay' });
    queue.cleanup();
  });

  it('keeps interrupted and queued files for manual retry only within the same login', async () => {
    const { queue, sent, store } = await setup();
    const writing = queue.enqueue([new File(['a'], 'a.txt'), new File(['b'], 'b.txt')], '/root');
    await vi.waitFor(() => expect(sent.length).toBe(1));
    store.ws = { readyState: 1 };
    await writing;
    expect(queue.rows.value.map(r => [r.state, r.error, r.file.name])).toEqual([
      ['failed', 'files.uploadTimeout', 'a.txt'], ['failed', 'files.uploadOffline', 'b.txt'],
    ]);
    expect(sent).toHaveLength(1);
    store.owner = 'bob';
    expect(queue.rows.value).toHaveLength(0);
    queue.cleanup();
  });

  it('restarts an unacknowledged non-final slice under a fresh id', async () => {
    const { queue, sent, direct } = await setup();
    direct.mockReturnValue({ put: async () => { throw new Error('timeout'); } });
    const size = 4194305;
    const writing = queue.enqueue([new File([new Uint8Array(size)], 'large')], '/root');
    await vi.waitFor(() => expect(sent.length).toBe(2));
    expect(sent[0].uploadChunk.cancel).toBe(true);
    expect(sent[1].uploadChunk.id).not.toBe(sent[0].uploadChunk.id);
    queue.accept({ requestId: sent[1].requestId, success: true, complete: false, written: size - 1 });
    await vi.waitFor(() => expect(sent.length).toBe(3));
    queue.accept({ requestId: sent[2].requestId, success: true, complete: true, written: size });
    await writing;
    expect(queue.rows.value[0].state).toBe('done');
    queue.cleanup();
  });

  it('never replays a final write with unknown acknowledgement', async () => {
    const { queue, direct, upload, sent } = await setup();
    direct.mockReturnValue({ put: async () => { throw new Error('timeout'); } });
    await upload();
    expect(sent).toHaveLength(0);
    expect(queue.rows.value[0].state).toBe('failed');
    queue.cleanup();
  });
});
