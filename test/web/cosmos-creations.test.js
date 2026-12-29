// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, readFileSync, readdirSync } from 'node:fs';
import { fixtureDir } from '../helpers/fixture-dir.js';
import { runInNewContext } from 'node:vm';
import { join, resolve } from 'node:path';
import * as Vue from 'vue';
import { mount, flushPromises, enableAutoUnmount } from '@vue/test-utils';
import { workbenchWorkspaceGeneration } from '../../web/utils/workbench-route.js';
import { annotatedDraft, annotatedMarkdown, draftSegments, chapterWindows, collectRevisions } from '../../web/utils/annotated-draft.js';
import { applyRanges, projectRanges, trackRanges } from '../../web/utils/inline-ranges.js';
import { dialogueSpeaker, resolveInlineLibrary } from '../../web/utils/inline-library.js';

it('attributes a dialogue turn without assuming the addressee is the speaker', () => {
  const people = [
    { id: 'ning', label: '宁溪', aliases: ['阿宁', '老师'] }, { id: 'zhou', label: '老周', aliases: ['老师'] },
    { id: 'ada', label: 'Ada' },
  ];
  for (const [before, selectedText, after, id] of [
    ['老周说：“坐。”阿宁对老周低声说：“我', '不坐', '了。”', 'ning'],
    ['“', '不坐了', '。”阿宁答道。', 'ning'], ['阿宁：', '你先走。', '', 'ning'],
    ['', '“Come back,”', ' said Ada.', 'ada'], ['Ada said, “', 'Wait.', '”', 'ada'],
    ['阿宁说：', '', '', 'ning'], ['“', '老周，等一等。', '”', ''],
    ['老周道：“好。”\n“', '好。', '”', ''], ['老师说：“', '等一下。', '”', ''],
    ['她对老周说：“', '走。', '”', ''], ['老周说：', '“走。”阿宁问：“去哪？”', '', ''],
    ['阿宁说：“', '走吧。', '”老周问：“去哪里？”', 'ning'],
    ['阿宁对面的老周说：“', '门没锁。', '”', ''], ['阿宁跟老周一起说：“', '好。', '”', ''],
    ['“', '门没锁。', '”阿宁对老周说。', 'ning'],
  ]) expect(dialogueSpeaker(people, { before, selectedText, after }).detected, before + selectedText + after).toBe(id);
});

it('does not silently override an explicit dialogue marker with a different nearby speaker', async () => {
  const items = ['阿宁', '老周'].map(label => ({ kind: 'character', label, id: label }));
  const result = await resolveInlineLibrary({ items, message: key => key, request: {
    action: 'dialogue', before: '阿宁说：', instruction: '具体要求：老周接话',
  } });
  expect(result.blocked).toBe('chooseSpeaker');
  expect(result.candidates.map(c => c.id).sort()).toEqual(['老周', '阿宁']);
  expect(result.references).toEqual([]);
});

// Expose reactive Pinia shim matching web/index.html runtime environment before importing web modules.
globalThis.Vue = Vue;
const storeDefs = new Map();
let storeInstances = new Map();
function resetPiniaStores() {
  storeInstances = new Map();
}
function instantiateStore(id) {
  if (storeInstances.has(id)) return storeInstances.get(id);
  const def = storeDefs.get(id);
  if (!def) throw new Error(`Unknown store: ${id}`);
  const stateObj = Vue.reactive(typeof def.state === 'function' ? def.state() : {});
  const store = stateObj;
  for (const [k, fn] of Object.entries(def.getters || {})) {
    const comp = Vue.computed(() => fn.call(store, store));
    Object.defineProperty(store, k, {
      get: () => comp.value,
      enumerable: true,
      configurable: true,
    });
  }
  const actionListeners = new Set();
  store.$onAction = listener => {
    actionListeners.add(listener);
    return () => actionListeners.delete(listener);
  };
  for (const [k, fn] of Object.entries(def.actions || {})) {
    store[k] = (...args) => {
      const callbacks = [];
      for (const listener of actionListeners) listener({ name: k, args, after: cb => callbacks.push(cb) });
      const complete = result => {
        for (const cb of callbacks) cb(result);
        return result;
      };
      const result = fn.apply(store, args);
      if (!callbacks.length) return result;
      return result instanceof Promise ? result.then(complete) : complete(result);
    };
  }
  storeInstances.set(id, store);
  return store;
}
globalThis.Pinia = {
  defineStore: (id, def) => {
    storeDefs.set(id, def);
    return () => instantiateStore(id);
  },
};

import en from '../../web/i18n/en.js';
// The native image worker is unrelated to Session CRUD and cannot load in happy-dom.
vi.mock('../../agent/yeaft/image-preview.js', () => ({ makeImagePreview: vi.fn() }));

import { createCreationService } from '../../agent/yeaft/creations/service.js';
import { handleAgentCreation } from '../../server/handlers/agent-creation.js';
import { agents as relayAgents, webClients } from '../../server/context.js';
import { userDb } from '../../server/database.js';
import { createCreationRelay } from '../../server/handlers/client-creation.js';

enableAutoUnmount(afterEach);
afterEach(() => vi.restoreAllMocks());

describe('Cosmos Creations — End-to-End Web Store <-> Server Relay <-> Agent Service', () => {
  let tempDirA;
  let tempDirB;
  let externalDir;
  let serviceA;
  let serviceB;
  let relay;
  let uploads;
  let creationsStore;
  let chatStore;
  let webClient;
  let agentA;
  let adapterFactory;

  beforeEach(async () => {
    tempDirA = mkdtempSync(join(fixtureDir(), 'yeaft-creations-web-a-'));
    tempDirB = mkdtempSync(join(fixtureDir(), 'yeaft-creations-web-b-'));
    externalDir = null;
    resetPiniaStores();

    const [{ useChatStore }, { useCreationsStore }] = await Promise.all([
      import('../../web/stores/chat.js'),
      import('../../web/stores/creations.js'),
    ]);
    chatStore = useChatStore();
    creationsStore = useCreationsStore();

    webClient = { authenticated: true, userId: 'alice', role: 'user' };
    agentA = { id: 'agent-a', ownerId: 'alice', capabilities: ['creations', 'creation_workbench_files'] };
    adapterFactory = vi.fn();
    const agentMap = new Map();
    const services = new Map();

    uploads = new Map();
    relay = createCreationRelay({
      agentMap, uploads, now: () => Date.now(),
      accessError: (agentId, userId) => {
        if (userId !== 'alice') return 'Agent access denied';
        return agentMap.has(agentId) ? null : 'Agent not found or offline';
      },
      isActive: () => true,
      skipAuth: () => false,
      send: async (_client, msg) => {
        if (msg.type === 'creation_response') {
          creationsStore.handleCreationResponse(msg);
        }
      },
      forward: async (agent, msg) => {
        const svc = services.get(agent.id);
        try {
          const data = await svc.request({ op: msg.op, payload: msg.payload, meta: { targetClientId: msg.targetClientId } });
          await relay.response(agent.id, agent, {
            type: 'creation_response',
            requestId: msg.requestId,
            op: msg.op,
            ok: true,
            data,
          });
        } catch (err) {
          await relay.response(agent.id, agent, {
            type: 'creation_response',
            requestId: msg.requestId,
            op: msg.op,
            ok: false,
            error: err.message,
            errorCode: String(err.code || 'error').toLowerCase(),
          });
        }
        return true;
      },
    });

    const mockEngineFactory = ({ toolRegistry }) => ({
      async *query({ prompt }) {
        const tool = toolRegistry.get('creation_upsert_outlines');
        if (tool && prompt.includes('outline_now')) {
          yield { type: 'tool_start', id: 'tc-1', name: 'creation_upsert_outlines' };
          await tool.execute({
            nodes: [
              { title: 'Volume 1', type: 'folder', outlineMd: 'Opening arc' },
              { title: 'Chapter 1', type: 'unit', outlineMd: 'Hero awakens' },
            ],
          });
          yield { type: 'tool_end', id: 'tc-1', name: 'creation_upsert_outlines', isError: false };
        }
        yield { type: 'text_delta', text: 'Planned ' };
        yield { type: 'text_delta', text: 'successfully.' };
        yield { type: 'turn_end', terminal: true, stopReason: 'end_turn' };
      },
    });

    serviceA = createCreationService({
      yeaftDir: tempDirA,
      adapterFactory,
      engineFactory: mockEngineFactory,
      emitEvent: ({ _targetClientId, ...event }) => {
        if (_targetClientId) return handleAgentCreation(agentA.id, agentA, {
          type: 'creation_event', ownerId: agentA.ownerId, targetClientId: _targetClientId, event,
        });
        creationsStore.handleCreationEvent({ type: 'creation_event', agentId: agentA.id, event });
      },
    });
    serviceB = createCreationService({
      yeaftDir: tempDirB,
      engineFactory: mockEngineFactory,
      emitEvent: (event) => {
        creationsStore.handleCreationEvent({ type: 'creation_event', agentId: 'agent-b', event });
      },
    });

    agentMap.set(agentA.id, agentA);
    agentMap.set('agent-b', { id: 'agent-b', capabilities: ['creations', 'creation_workbench_files'] });
    services.set('agent-a', serviceA);
    services.set('agent-b', serviceB);

    chatStore.sendWsMessage = vi.fn((msg) => {
      if (msg.type === 'creation_request') {
        void relay.request(webClient, msg);
        return true;
      }
      return true;
    });
  });

  afterEach(async () => {
    creationsStore?.clearAll();
    relay?.close();
    await serviceA?.close();
    await serviceB?.close();
    rmSync(tempDirA, { recursive: true, force: true });
    rmSync(tempDirB, { recursive: true, force: true });
    if (externalDir) rmSync(externalDir, { recursive: true, force: true });
  });

  it('round-trips isolated inline edits and concurrent partial reviews, then reloads workflow and annotation state', async () => {
    const received = [];
    const siblingSend = vi.fn();
    const socket = send => ({ readyState: 1, send });
    Object.assign(webClient, { encryptOutbound: false, ws: socket(raw => {
      const msg = JSON.parse(raw);
      received.push(msg);
      creationsStore.handleCreationEvent(msg);
    }) });
    const sibling = { ...webClient, ws: socket(siblingSend) };
    vi.spyOn(userDb, 'isActive').mockImplementation(id => id === webClient.userId);
    relayAgents.set(agentA.id, agentA);
    webClients.set(webClient.ws, webClient);
    webClients.set(sibling.ws, sibling);

    const filePath = 'docs/chapter.md';
    const content = 'An old line.\nA second line.';
    const finishEdit = deferred();
    const reviewResults = [deferred(), deferred()];
    const call = vi.fn().mockImplementationOnce(() => reviewResults[0].promise)
      .mockImplementationOnce(() => reviewResults[1].promise);
    adapterFactory.mockResolvedValueOnce({ model: 'fixture', adapter: {
      async *captureStream() {
        yield { type: 'text_delta', text: 'A new ' };
        await finishEdit.promise;
        yield { type: 'text_delta', text: 'line.' };
      },
    } }).mockResolvedValueOnce({ model: 'fixture', adapter: { call } });
    try {
      // Prove the sibling is an eligible recipient, not merely absent from the relay.
      await handleAgentCreation(agentA.id, agentA, { type: 'creation_event', ownerId: agentA.ownerId,
        event: { type: 'creation_upserted', creation: { id: 'public-probe', title: 'Shared Creation' } },
      });
      expect(siblingSend).toHaveBeenCalledTimes(1);
      siblingSend.mockClear();
      const { creation } = await creationsStore.createCreation(agentA.id, { title: 'Atlas', category: 'book' });
      const target = { creationId: creation.id, filePath };
      expect(await creationsStore.loadDocStates(agentA.id, creation.id)).toEqual({});
      await creationsStore.setDocState(agentA.id, creation.id, filePath, 'review');
      expect(await creationsStore.loadDocStates(agentA.id, creation.id)).toEqual({
        [filePath]: { status: 'review', updatedAt: expect.any(String), openReviewCount: 0 },
      });

      const { jobId: edit } = await creationsStore.startInlineEdit(agentA.id, {
        ...target, fullContent: content, selectedText: 'An old line.', lineStart: 1, preset: 'polish',
      });
      await vi.waitFor(() => expect(creationsStore.inlineEditJobs[edit]).toMatchObject({ status: 'running', revisedText: 'A new ' }));
      finishEdit.resolve();
      await vi.waitFor(() => expect(creationsStore.inlineEditJobs[edit]).toMatchObject({
        status: 'completed', originalText: 'An old line.', revisedText: 'A new line.', diffHunks: expect.any(Array),
      }));
      expect(received.filter(msg => msg.event.jobId === edit).map(msg => msg.event.type)).toEqual([
        'inline_edit_delta', 'inline_edit_delta', 'inline_edit_complete',
      ]);

      const lensIds = ['logic_continuity', 'prose_craft'];
      const { jobId: review } = await creationsStore.startDocumentReview(agentA.id, { ...target, content, lensIds });
      // Neither reviewer can finish until both have independently reached the adapter.
      await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(2));
      reviewResults[1].resolve({ text: 'invalid review JSON' });
      await vi.waitFor(() => expect(creationsStore.reviewJobs[review]).toMatchObject({
        status: 'running', lensResults: [expect.objectContaining({ lensId: lensIds[1], status: 'failed' })],
      }));
      reviewResults[0].resolve({ text: JSON.stringify({ summary: 'Continuity needs work', annotations: [
        { severity: 'blocker', title: 'Clarify the timeline', quote: 'An old line.', lineStart: 1, suggestedReplacement: 'A new line.' },
      ] }) });
      await vi.waitFor(() => expect(creationsStore.reviewJobs[review]).toMatchObject({
        status: 'partial', lensResults: [
          expect.objectContaining({ lensId: lensIds[0], status: 'completed' }),
          expect.objectContaining({ lensId: lensIds[1], status: 'failed' }),
        ],
      }));
      expect(received.filter(msg => msg.event.jobId === review).map(msg => msg.event.type)).toEqual([
        'review_lens_complete', 'review_lens_complete', 'review_complete',
      ]);
      expect(siblingSend).not.toHaveBeenCalled();
      const persisted = await creationsStore.loadDocReview(agentA.id, creation.id, filePath);
      expect(persisted.review).toMatchObject({ jobId: review, status: 'partial', annotations: [
        expect.objectContaining({ status: 'open', severity: 'blocker', title: 'Clarify the timeline', suggestedReplacement: 'A new line.' }),
      ] });
      const [annotation] = persisted.review.annotations;
      expect((await creationsStore.loadDocStates(agentA.id, creation.id))[filePath]).toMatchObject({ status: 'review', openReviewCount: 1 });
      await creationsStore.resolveReviewAnnotation(agentA.id, creation.id, filePath, annotation.id, 'accepted');
      expect((await creationsStore.loadDocReview(agentA.id, creation.id, filePath)).review.annotations)
        .toEqual([{ ...annotation, status: 'accepted' }]);
      await creationsStore.setDocState(agentA.id, creation.id, filePath, 'final');
      expect((await creationsStore.loadDocStates(agentA.id, creation.id))[filePath]).toMatchObject({ status: 'final', openReviewCount: 0 });
    } finally {
      finishEdit.resolve();
      for (const result of reviewResults) result.resolve({ text: '{"annotations":[]}' });
      webClients.delete(sibling.ws);
      webClients.delete(webClient.ws);
      relayAgents.delete(agentA.id);
    }
  });

  it('enforces strict per-Agent isolation and round-trips full Creation lifecycle', async () => {
    // 1. Create on agent-a and agent-b separately
    const resA = await creationsStore.createCreation('agent-a', {
      title: 'Cyber Xianxia 500',
      kind: 'book',
      prompt: 'Build a 500-chapter novel',
      autoPlan: false,
      textSources: [{ title: 'Seed Lore', content: 'Spirit code runs beneath Iron City.' }],
    });
    const resB = await creationsStore.createCreation('agent-b', {
      title: 'Q4 Deck',
      kind: 'deck',
      autoPlan: false,
    });

    expect(resA.creation.id).toBeTruthy();
    expect(resB.creation.id).toBeTruthy();

    await creationsStore.selectGalaxyAgent('agent-a', { force: true });
    expect(creationsStore.currentAgentCreations.map((c) => c.title)).toEqual(['Cyber Xianxia 500']);

    await creationsStore.selectGalaxyAgent('agent-b', { force: true });
    expect(creationsStore.currentAgentCreations.map((c) => c.title)).toEqual(['Q4 Deck']);

    // 2. Open creation on agent-a -> defaults to studio (no readable content yet)
    await creationsStore.openCreation('agent-a', resA.creation.id);
    expect(creationsStore.activeCreation.mode).toBe('studio');

    // 3. Upsert locked Canon (world + ledger) and verify fields survive round-trip
    const canonItem = await creationsStore.upsertCanon('agent-a', resA.creation.id, {
      type: 'ledger',
      title: 'Foreshadowing Tracker',
      contentMd: 'Major plot hooks',
      state: { rows: [{ name: 'Northern Abyss', detail: 'Elder dying words', status: 'open' }] },
      pinned: true,
      lockedByUser: true,
    });
    expect(canonItem.lockedByUser).toBe(true);
    expect(canonItem.state.rows[0].name).toBe('Northern Abyss');

    // 4. Create multi-modality units inside the same Creation (markdown_doc + image_gallery)
    const ch1 = await creationsStore.createNode('agent-a', resA.creation.id, {
      nodeType: 'unit',
      modality: 'markdown_doc',
      title: 'Chapter 1',
      outlineMd: 'Rain in Iron City',
      content: '# Chapter 1\n\nAcid rain fell over the spirit conduits.',
    });
    const artGallery = await creationsStore.createNode('agent-a', resA.creation.id, {
      nodeType: 'unit',
      modality: 'image_gallery',
      title: 'Character Art',
      content: JSON.stringify({ frames: [{ frameId: 'f1', title: 'Lin Chen', caption: 'Protagonist' }] }),
    });
    expect(ch1.node.modality).toBe('markdown_doc');
    expect(artGallery.node.modality).toBe('image_gallery');

    // 5. Re-open creation -> now has readable content -> defaults to Read Mode!
    await creationsStore.openCreation('agent-a', resA.creation.id);
    expect(creationsStore.activeCreation.mode).toBe('read');

    // 6. Propose edit on Chapter 1 -> shows up in pendingProposalsForActive -> accept updates content
    const prop = serviceA.store.proposeUnitEdit(resA.creation.id, ch1.node.id, {
      proposedContent: '# Chapter 1\n\nAcid rain hissed across the rusty spirit conduits.',
      summary: 'Sharpen sensory verb',
    });
    await creationsStore.loadNode('agent-a', resA.creation.id, ch1.node.id);
    expect(creationsStore.pendingProposalsForActive.unitProposals.some((p) => p.id === prop.id)).toBe(true);

    await creationsStore.resolveProposal('agent-a', resA.creation.id, prop.id, 'accept');
    expect(creationsStore.activeNodeContent.content).toContain('hissed across the rusty');
    expect(creationsStore.pendingProposalsForActive.unitProposals.length).toBe(0);

    // 7. Send scoped message -> streams events cleanly into threadMessagesByKey
    const turn = await creationsStore.sendMessage('agent-a', resA.creation.id, {
      scopeType: 'global',
      text: 'outline_now please create Volume 1 and Chapter 1 outline',
    });
    await serviceA.runner.waitForRun(turn.run.id);
    const threadBucket = creationsStore.threadMessagesByKey[`agent-a\u001f${resA.creation.id}\u001f${turn.threadId}`];
    expect(threadBucket.messages.some((m) => m.role === 'assistant' && m.content.includes('Planned successfully.'))).toBe(true);
    expect(threadBucket.streamingMessage).toBeNull();

    // 8. Export Markdown & check safe mediaUrl (no JWT token in URL!)
    const exported = await creationsStore.exportCreation('agent-a', resA.creation.id, 'markdown');
    expect(exported.content).toContain('Cyber Xianxia 500');
    expect(exported.content).toContain('hissed across the rusty');

    const url = creationsStore.mediaUrl('agent-a', resA.creation.id, 'source', 'src-1');
    expect(url).toBe(`/api/yeaft/creations/agent-a/${resA.creation.id}/media/source/src-1`);
    expect(url).not.toContain('token=');
  });

  it('creates a folder-backed Session/Project linkage and routes it from Cosmos to Classic Workbench', async () => {
    const { sessions } = await registerBrowserStores();
    // The Creation RPC travels through the real relay/service; Session and Project RPCs are separate boundaries.
    interceptSocket(chatStore, request => {
      if (request.type === 'yeaft_create_session') return sessionAck(chatStore, request, 'create', { session: { id: 'session-new' } });
      if (request.type === 'yeaft_project_mutation') return projectAck(chatStore, request, { result: { id: 'project-new' } });
    });
    vi.spyOn(chatStore, 'createYeaftSession');
    vi.spyOn(chatStore, 'mutateProject');
    const result = await creationsStore.createWorkspaceCreation({
      agentId: 'agent-a', title: 'Atlas', newProjectName: 'New maps', sessionMode: 'new', prompt: 'Plan the atlas',
    });
    expectWorkspace(result.rootDir, 'Atlas');
    expect(chatStore.createYeaftSession).toHaveBeenCalledWith({ agentId: 'agent-a', displayName: 'Atlas', workDir: result.rootDir });
    expect(chatStore.mutateProject.mock.calls).toEqual([
      ['create', { name: 'New maps' }, 'agent-a'],
      ['move_session', { sessionId: 'session-new', projectId: 'project-new' }, 'agent-a'],
    ]);
    const linked = await creationsStore.findByFolder('agent-a', result.rootDir);
    expect(linked).toMatchObject({ id: result.creation.id, sessionId: 'session-new', projectId: 'project-new' });
    sessions.applySnapshotUpsert({ id: 'session-new', name: 'Atlas' }, 'agent-a');
    expect(await creationsStore.resolveCreationSession('agent-a', linked)).toMatchObject({
      sessionId: 'session-new', rootDir: result.rootDir,
    });
    expect(chatStore.createYeaftSession).toHaveBeenCalledTimes(1);

    chatStore.uiMode = 'cosmos';
    chatStore.setUiMode = vi.fn();
    chatStore.enterYeaft = vi.fn();
    chatStore.setActiveSessionFilter = vi.fn();
    sessions.setActive = vi.fn();
    await creationsStore.openCreationInClassic({ agentId: 'agent-a', creationId: linked.id, mode: 'read', openedFromGalaxy: true });
    expect(chatStore.setUiMode).toHaveBeenCalledWith('classic');
    expect(sessions.setActive).toHaveBeenCalledWith('session-new', 'agent-a');
    expect(chatStore.setActiveSessionFilter).toHaveBeenCalledWith('session-new', { agentId: 'agent-a', force: true });
    expect(creationsStore.pendingWorkbenchTarget).toMatchObject({
      agentId: 'agent-a', sessionId: 'session-new', creationId: linked.id, rootDir: result.rootDir,
      maximize: true, openedFromGalaxy: true,
    });
  });

  it('B04: CAS revision conflict in updateNode preserves server content', async () => {
    const res = await creationsStore.createCreation('agent-a', {
      title: 'CAS Novel',
      kind: 'book',
      autoPlan: false,
    });
    const created = await creationsStore.createNode('agent-a', res.creation.id, {
      nodeType: 'unit',
      modality: 'markdown_doc',
      title: 'Chapter 1',
      content: 'Server v1',
    });
    await creationsStore.openCreation('agent-a', res.creation.id, { mode: 'read' });
    const rev1 = creationsStore.activeNode.currentRevId;

    // Simulate a concurrent server update to v2
    await creationsStore.updateNode('agent-a', res.creation.id, created.node.id, {
      content: 'Server v2',
      baseRevId: rev1,
    });
    expect(creationsStore.activeNodeContent.content).toBe('Server v2');

    // Attempt stale CAS save with rev1 -> store must NOT overwrite server content!
    const conflictRes = await creationsStore.updateNode('agent-a', res.creation.id, created.node.id, {
      content: 'Stale local draft',
      baseRevId: rev1,
    });
    expect(conflictRes.conflict).toBe(true);
    expect(creationsStore.activeNodeContent.content).toBe('Server v2');

  });

  it('reconcileAfterReconnect refreshes clean active node body and preserves dirty draft', async () => {
    const { creationNodeKey } = await import('../../web/stores/creations.js');
    const created = await creationsStore.createCreation('agent-a', { title: 'Reconnect Book', kind: 'book' });
    const cid = created.creation.id;
    const unitRes = await creationsStore.createNode('agent-a', cid, { kind: 'unit', title: 'Ch 1' });
    const uid = unitRes.node.id;
    await creationsStore.updateNode('agent-a', cid, uid, { content: 'Version 1' });
    await creationsStore.openCreation('agent-a', cid, { mode: 'read' });

    const nKey = creationNodeKey('agent-a', cid, uid);
    expect(creationsStore.nodeContentsByKey[nKey].content).toBe('Version 1');

    // Simulate remote update on backend while client disconnected
    serviceA.store.updateNode(cid, uid, { content: 'Version 2 from server' });

    // Clean node -> reconcileAfterReconnect fetches updated body
    await creationsStore.reconcileAfterReconnect('agent-a');
    expect(creationsStore.nodeContentsByKey[nKey].content).toBe('Version 2 from server');

    // Mark node dirty with local unsaved draft
    creationsStore.setNodeDirty('agent-a', cid, uid, true);
    creationsStore.nodeContentsByKey[nKey].content = 'Unsaved local draft';
    serviceA.store.updateNode(cid, uid, { content: 'Version 3 from server' });

    // Dirty node -> reconcileAfterReconnect skips loadNode and preserves local draft
    await creationsStore.reconcileAfterReconnect('agent-a');
    expect(creationsStore.nodeContentsByKey[nKey].content).toBe('Unsaved local draft');
    expect(creationsStore.nodeContentsByKey[nKey].dirty).toBe(true);
  });

});

const t = key => en[key] || key;
const interpolateTranslation = (key, params = {}) => t(key).replace(/\{(\w+)\}/g, (match, name) => params[name] ?? match);
const route = { runtimeProvider: 'yeaft', agentId: 'agent-a', sessionId: 'session-a' };
const rootDir = '/workspace/atlas';
const routeKey = 'yeaft:agent-a:session-a';
const routeProps = { ...route, routeKey, workDir: rootDir, conversationId: `_workbench:${routeKey}`, workspaceGeneration: workbenchWorkspaceGeneration(routeKey, rootDir) };
const hostileHtml = '<script>alert(1)</script><img src="./cover.png" onerror="alert(2)"><a href="javascript:alert(3)">Unsafe link</a>';

function interceptSocket(chat, handle) {
  const send = chat.sendWsMessage.bind(chat);
  return (chat.sendWsMessage = vi.fn(request => handle(request) ?? send(request)));
}

function sessionAck(chat, request, op, fields) {
  queueMicrotask(() => chat.handleYeaftOutput({
    type: 'yeaft_output', agentId: request.agentId,
    event: { type: 'session_crud_result', requestId: request.requestId, op, ok: true, ...fields },
  }));
  return true;
}

function projectAck(chat, request, fields) {
  queueMicrotask(() => chat.handleYeaftOutput({
    type: 'yeaft_output', agentId: request.agentId,
    event: { type: 'project_mutation_result', projectsAuthoritative: true,
      requestId: request.requestId, op: request.op, ok: true, ...fields },
  }));
  return true;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function fireWindowEvent(type, detail) {
  window.dispatchEvent(new CustomEvent(type, { detail }));
}

function render(component, { props, stubs, attachTo, translate = t } = {}) {
  return mount(component, { props, attachTo, global: { mocks: { $t: translate }, provide: { t: translate }, stubs } });
}

function installMarkdownParser() {
  const vendor = {};
  runInNewContext(readFileSync('web/vendor/marked.min.js', 'utf8'), vendor);
  vi.stubGlobal('marked', vendor.marked);
}

function button(wrapper, label, selector = 'button') {
  const match = wrapper.findAll(selector).find(item => item.text() === label);
  expect(match, `Missing ${selector} with text ${label}`).toBeDefined();
  return match;
}

async function openOverflowAction(wrapper, label) {
  await wrapper.get(`[aria-label="${t('creation.workbench.moreActions')}"]`).trigger('click');
  await button(wrapper.get('.creation-wb-more-menu'), label, '[role="menuitem"]').trigger('click');
}

async function registerBrowserStores() {
  const [{ useChatStore }, { useSessionsStore }, { useAuthStore }, { useVpStore }] = await Promise.all([
    import('../../web/stores/chat.js'), import('../../web/stores/sessions.js'),
    import('../../web/stores/auth.js'), import('../../web/stores/vp.js'),
  ]);
  Object.assign(Pinia, { useChatStore, useSessionsStore, useAuthStore, useVpStore });
  return { chat: useChatStore(), sessions: useSessionsStore(), auth: useAuthStore() };
}

function expectWorkspace(path, title) {
  expect(readdirSync(path).sort()).toEqual(['README.md', 'docs', 'images', 'sources', 'videos']);
  expect(readFileSync(join(path, 'README.md'), 'utf8')).toContain(`# ${title}`);
}

it('sanitizes Creation markup and rejects unsafe URL schemes without dropping safe content', async () => {
  const { sanitizeCreationHtml, isSafeCreationUrl } = await import('../../web/components/cosmos/creations/sanitize.js');
  const cleaned = sanitizeCreationHtml(`<p>Safe</p>${hostileHtml}<iframe></iframe><svg></svg>`);
  expect(cleaned).toContain('<p>Safe</p>');
  expect(cleaned).toContain('src="./cover.png"');
  expect(cleaned).toContain('<a>Unsafe link</a>');
  expect(cleaned).not.toMatch(/<script|onerror|javascript:|<iframe|<svg/i);
  for (const url of ['javascript:alert(1)', ' JaVa\nScRiPt:alert(1)', 'data:text/html,unsafe', '//example.test']) {
    expect(isSafeCreationUrl(url), url).toBe(false);
  }
  expect(isSafeCreationUrl('./cover.png')).toBe(true);
  expect(isSafeCreationUrl('https://example.test')).toBe(true);
  expect(isSafeCreationUrl('mailto:art@example.test')).toBe(false);
  expect(isSafeCreationUrl('mailto:art@example.test', { allowMailto: true })).toBe(true);
});

describe('File Canvas and route-scoped composer references', () => {
  let context;
  let FileCanvasView;
  const otherRoute = 'yeaft:agent-b:session-b';

  beforeEach(async () => {
    resetPiniaStores();
    [context, { default: FileCanvasView }] = await Promise.all([
      import('../../web/utils/canvas-context.js'), import('../../web/components/workbench/FileCanvasView.js'),
    ]);
    installMarkdownParser();
  });

  afterEach(() => {
    context.clearCanvasContextRefs(routeKey);
    context.clearCanvasContextRefs(otherRoute);
    vi.unstubAllGlobals();
  });

  it('keeps immutable annotated snapshots on their route and preserves a replacement across a late ACK', () => {
    const data = { filePath: 'a.md', bindingKey: 'a', snapshot: 'first', count: 1 };
    expect(context.stageAnnotatedDraft(routeKey, data)).toBe('snapshotAdded');
    const [first] = context.getCanvasContextRefs(routeKey);
    expect(context.stageAnnotatedDraft(routeKey, { ...data, snapshot: 'new' })).toBe('snapshotAdded');
    context.removeCanvasContextRefsByIds(routeKey, [first.id]);
    expect(context.getCanvasContextRefs(routeKey).map(x => x.snapshot)).toEqual(['new']);
    expect(context.getCanvasContextRefs(otherRoute)).toHaveLength(0);
    expect(context.stageAnnotatedDraft(routeKey, { ...data, snapshot: 'a'.repeat(256 * 1024 + 1) })).toBe('snapshotLimit');
    expect(context.getCanvasContextRefs(routeKey)[0].snapshot).toBe('new');
  });

  const originalContent = 'First line\nOld passage\nLast line';
  const contentHash = content => createHash('sha256').update(content).digest('hex');
  const hasMarkFinal = wrapper => wrapper.findAll('.canvas-review-bulk-bar button')
    .some(item => item.text().includes(t('creation.docStatus.markFinal')));

  async function canvasAiFixture(reply, content = originalContent, props = {}) {
    const { chat } = await registerBrowserStores();
    const { useCreationsStore } = await import('../../web/stores/creations.js');
    const store = useCreationsStore();
    const sessionSend = vi.spyOn(chat, 'sendYeaftSessionMessage');
    const wire = vi.spyOn(chat, 'sendWsMessage').mockImplementation(request => {
      if (request.type !== 'creation_request') return true;
      queueMicrotask(() => store.handleCreationResponse({
        ...request, type: 'creation_response', ok: true, data: reply(request),
      }));
      return true;
    });
    const file = Vue.reactive({ name: 'chapter.md', path: 'docs/chapter.md', content });
    const wrapper = render(FileCanvasView, { translate: interpolateTranslation, props: {
      routeKey, file, agentId: route.agentId, creationId: 'atlas',
      'onUpdate:content': content => { file.content = content; }, ...props,
    } });
    const event = (type, fields) => store.handleCreationEvent({
      agentId: route.agentId, event: { type, creationId: 'atlas', filePath: file.path, ...fields },
    });
    async function selectPassage() {
      if (!wrapper.find('.canvas-doc-editor').exists()) await button(wrapper, t('creation.canvas.edit')).trigger('click');
      const editor = wrapper.get('.canvas-doc-editor');
      const start = file.content.indexOf('Old passage');
      editor.element.setSelectionRange(start, start + 'Old passage'.length);
      await editor.trigger('select');
      return editor;
    }
    return { store, wire, sessionSend, file, wrapper, event, selectPassage };
  }

  it('F1/B4, F2: replaces only the selected duplicate in CRLF text and expires Undo after typing', async () => {
    const { normalizedOffsetToRawOffset, spliceEditorInput } = await import('../../web/components/workbench/FileCanvasView.js');
    expect(spliceEditorInput('a\r\nb\nc\rd', 'a\nB\nc\nd')).toBe('a\r\nB\nc\rd');
    expect(spliceEditorInput('a\r\nb', 'ab')).toBe('ab');
    expect(spliceEditorInput('a\r\nb', 'a\n\nb')).toBe('a\r\n\r\nb');
    const original = 'a\r\nb\r\nb\r\n';
    expect([4, 5, 6].map(offset => normalizedOffsetToRawOffset(original, offset))).toEqual([6, 7, 9]);
    const { wrapper, file, event } = await canvasAiFixture(({ op }) => (
      op === 'inline_edit' ? { jobId: 'duplicate', status: 'running' } : {}
    ), original);
    await button(wrapper, t('creation.canvas.edit')).trigger('click');
    const editor = wrapper.get('textarea');
    // Happy DOM does not normalize textarea newlines as a browser does.
    editor.element.value = editor.element.value.replace(/\r\n/g, '\n');
    expect(editor.element.value.slice(4, 5)).toBe('b');
    editor.element.setSelectionRange(4, 5);
    await editor.trigger('select');
    const popover = wrapper.get('.canvas-inline-popover');
    await button(popover, t('creation.inlineEdit.polish')).trigger('click');
    await flushPromises();
    event('inline_edit_complete', { jobId: 'duplicate', originalText: 'b', revisedText: 'replacement' });
    await Vue.nextTick();
    await button(popover, `✓ ${t('creation.inlineEdit.replace')}`).trigger('click');
    expect(file.content).toBe('a\r\nb\r\nreplacement\r\n');
    expect(wrapper.find('.canvas-undo-toast').exists()).toBe(true);
    await editor.setValue('typed elsewhere\nb\nreplacement\n');
    expect(file.content).toBe('typed elsewhere\nb\nreplacement\n');
    expect(wrapper.find('.canvas-undo-toast').exists()).toBe(false);
  });

  const blocker = { id: 'blocker', lensId: 'prose_craft', severity: 'blocker', title: 'State the decision',
    lineStart: 2, lineEnd: 2, quote: 'Old passage', suggestedReplacement: 'New passage', status: 'open' };

  async function requestSelectionReview(wrapper) {
    const trigger = wrapper.get('.canvas-review-trigger');
    await trigger.trigger('click');
    await flushPromises();
    const panel = wrapper.get('.canvas-review-panel');
    for (const lens of panel.findAll('.canvas-review-lens-chip')) {
      if ((lens.text() === t('creation.review.lens.prose_craft')) !== (lens.attributes('aria-pressed') === 'true')) {
        await lens.trigger('click');
      }
    }
    await button(panel, t('creation.review.startSelection')).trigger('click');
    await flushPromises();
  }

  async function startSelectionReview(selectPassage, wrapper) {
    await selectPassage();
    await requestSelectionReview(wrapper);
  }

  it('F2/F6: accepting and undoing a selection fix stays local and cannot authorize changed content', async () => {
    const review = { jobId: 'durable', scope: 'document', status: 'completed', annotations: [],
      contentHash: contentHash(originalContent) };
    const { wrapper, store, wire, file, event, selectPassage } = await canvasAiFixture(({ op }) => {
      if (op === 'get_doc_review') return { review };
      if (op === 'review_document') return { jobId: 'selection', status: 'running' };
      return {};
    });
    const resolve = vi.spyOn(store, 'resolveReviewAnnotation');
    await wrapper.get('.canvas-review-trigger').trigger('click');
    await flushPromises();
    expect(hasMarkFinal(wrapper)).toBe(true);
    await startSelectionReview(selectPassage, wrapper);
    event('review_complete', { jobId: 'selection', scope: 'selection', annotations: [blocker] });
    await Vue.nextTick();
    const card = wrapper.get('.canvas-review-card');
    await button(card, t('creation.review.acceptFix')).trigger('click');
    expect(file.content).toBe(originalContent.replace(blocker.quote, blocker.suggestedReplacement));
    expect(card.classes()).toContain('is-accepted');
    expect(hasMarkFinal(wrapper)).toBe(false);
    await button(wrapper.get('.canvas-undo-toast'), t('creation.canvas.undoReplace')).trigger('click');
    expect(file.content).toBe(originalContent);
    expect(card.classes()).toContain('is-open');
    expect(hasMarkFinal(wrapper)).toBe(true);
    expect(resolve).not.toHaveBeenCalled();
    expect(wire.mock.calls.some(([request]) => request.op === 'update_review_annotation')).toBe(false);
    expect(store.getDocReview(route.agentId, 'atlas', file.path)).toEqual(review);
  });

  it('strips network-path attributes in the sanitizer and in rendered Canvas Markdown', async () => {
    const { sanitizeCreationHtml, isSafeSameOriginPreviewUrl } = await import('../../web/components/cosmos/creations/sanitize.js');
    const urls = [String.raw`/\evil.example/x`, String.raw`\/evil.example/x`, String.raw`\\evil.example\x`];
    const markup = urls.map(url => `<a href="${url}">Link</a><img src="${url}" alt="Image">`).join('')
      + '<a href="https://example.test/safe">Safe</a>';
    const file = { name: 'README.md', path: `${rootDir}/README.md`, content: markup };
    const wrapper = render(FileCanvasView, { props: { routeKey, file } });
    const assertAttributes = query => {
      const links = query('a');
      const images = query('img');
      expect(links.map(node => node.getAttribute('href'))).toEqual([null, null, null, 'https://example.test/safe']);
      expect(images.map(node => node.getAttribute('src'))).toEqual([null, null, null]);
    };
    const sanitized = new DOMParser().parseFromString(sanitizeCreationHtml(markup), 'text/html');
    assertAttributes(tag => [...sanitized.body.querySelectorAll(tag)]);
    const canvas = wrapper.get('.canvas-doc-content');
    assertAttributes(tag => canvas.findAll(tag).map(node => node.element));
    for (const url of [...urls, 'https://evil.example/api/preview/1', 'javascript:void(0)']) {
      expect(isSafeSameOriginPreviewUrl(url), url).toBe(false);
    }
    expect(isSafeSameOriginPreviewUrl('/api/preview/local')).toBe(true);

    // Encoded separators survive the HTML pass; Canvas must reject them when resolving workspace paths.
    const reference = '%2F%5Cevil.example/x';
    const relativeFile = { ...file, content: `<a href="${reference}">Link</a><img src="${reference}" alt="Image"> <img src="./cover.png">` };
    for (const url of ['https://evil.example/api/preview/1', 'javascript:void(0)', '/api/preview/local']) {
      const resolveMediaUrl = vi.fn(() => url);
      await wrapper.setProps({ file: relativeFile, resolveMediaUrl });
      expect(canvas.get('a').element.hasAttribute('href')).toBe(false);
      expect(canvas.get('img[alt="Image"]').element.hasAttribute('src')).toBe(false);
      expect(resolveMediaUrl).toHaveBeenCalledExactlyOnceWith(`${rootDir}/cover.png`);
      expect(canvas.find('img[src]').exists()).toBe(url === '/api/preview/local');
    }
  });

  it.each([
    ['disabled (Quick Composer)', { enableCanvasRefs: false }, []],
    ['explicit empty (unbound Split Pane)', { canvasRouteKey: '' }, []],
    ['explicit route (Split Pane)', { canvasRouteKey: otherRoute }, ['local.png']],
  ])('does not inherit active Session refs with Canvas refs %s', async (_mode, props, names) => {
    const ChatInput = await configureComposerRoute();
    context.addCanvasContextRef(routeKey, { kind: 'image', filePath: '/atlas/global.png' });
    context.addCanvasContextRef(otherRoute, { kind: 'image', filePath: '/other/local.png' });
    const sendFn = vi.fn(() => true);
    const wrapper = render(ChatInput, { props: { ...props, sendFn } });
    expect(wrapper.findAll('.canvas-chip-name').map(chip => chip.text())).toEqual(names);
    await wrapper.get('textarea').setValue('Send');
    await wrapper.get('button.send-btn').trigger('click');
    expect(sendFn).toHaveBeenCalledTimes(1);
    expect(sendFn.mock.calls[0][0]).not.toContain('global.png');
    if (names.length) expect(sendFn.mock.calls[0][0]).toContain('local.png');
    else expect(sendFn.mock.calls[0][0]).toBe('Send');
    expect(context.getCanvasContextRefs(routeKey)).toHaveLength(1);
  });

  it('sends Canvas refs through the real composer, preserving them on rejection and clearing them on acceptance', async () => {
    const { chat } = await registerBrowserStores();
    chat.currentView = 'yeaft';
    chat.connectionState = 'connected';
    chat.authenticated = true;
    chat.currentAgent = route.agentId;
    chat.yeaftActiveSessionFilter = route.sessionId;
    const { default: ChatInput } = await import('../../web/components/ChatInput.js');
    const { addCanvasContextRef, getCanvasContextRefs, formatCanvasContextPrefix } = context;
    addCanvasContextRef(routeKey, { kind: 'doc', filePath: '/atlas/intro.md', lineStart: 4, snippet: 'The opening' });
    const video = addCanvasContextRef(routeKey, { kind: 'video', filePath: '/atlas/clip.mp4', timestampSec: 81 });
    addCanvasContextRef(otherRoute, { kind: 'image', filePath: '/other/hidden.png' });
    const sendFn = vi.fn().mockReturnValueOnce(false).mockResolvedValueOnce(true);
    const wrapper = render(ChatInput, { props: { sendFn } });
    expect(wrapper.findAll('.canvas-context-chip').map(chip => chip.get('.canvas-chip-name').text())).toEqual(['intro.md', 'clip.mp4']);
    expect(wrapper.get('.canvas-chip-video').text()).toContain('@ 01:21');
    expect(wrapper.findAll('button').map(b => [b.text(), b.attributes('title'), b.attributes('aria-label'), b.attributes('class')].join(' ')).join('\n')).not.toMatch(/creation/i);
    const send = wrapper.get('button.send-btn');
    expect(send.element.disabled).toBe(false);
    const prefix = formatCanvasContextPrefix(getCanvasContextRefs(routeKey));
    await send.trigger('click');
    expect(sendFn).toHaveBeenNthCalledWith(1, prefix, undefined);
    expect(getCanvasContextRefs(routeKey)).toHaveLength(2);
    expect(wrapper.findAll('.canvas-context-chip')).toHaveLength(2);
    await wrapper.get('.canvas-chip-doc .canvas-chip-remove').trigger('click');
    await wrapper.get('textarea').setValue('Discuss the clip');
    await send.trigger('click');
    await flushPromises();
    expect(sendFn).toHaveBeenNthCalledWith(2, `${formatCanvasContextPrefix([video])}\n\nDiscuss the clip`, undefined);
    expect(getCanvasContextRefs(routeKey)).toEqual([]);
    expect(getCanvasContextRefs(otherRoute)).toHaveLength(1);
    expect(wrapper.find('.canvas-context-chip').exists()).toBe(false);
    expect(send.element.disabled).toBe(true);
  });
});

async function configureComposerRoute() {
  const { chat } = await registerBrowserStores();
  Object.assign(chat, { currentView: 'yeaft', connectionState: 'connected', authenticated: true,
    currentAgent: route.agentId, yeaftActiveSessionFilter: route.sessionId });
  expect(chat.activeSessionRoute).toEqual(route);
  return (await import('../../web/components/ChatInput.js')).default;
}

// Simulate only the Workbench transport. Keep the real route metadata and request IDs
// so file navigation, response correlation, and component lifecycle all run normally.
function respondWorkbench(request, response) {
  queueMicrotask(() => fireWindowEvent('workbench-message', { ...request, ...response }));
  return true;
}

function mockWorkbenchFiles(chat, listings = {}, contents = {}, reply = () => undefined) {
  return interceptSocket(chat, request => {
    if (['restore_file_tabs', 'update_file_tabs'].includes(request.type)) return true;
    let response = reply(request);
    if (response === true) return true; // Response is held by the fixture.
    if (response) return respondWorkbench(request, response);
    if (request.type === 'list_directory') {
      response = { type: 'directory_listing', entries: (listings[request.dirPath] || []).map(entry => ({ ...entry })) };
    } else if (request.type === 'read_file') {
      response = Object.hasOwn(contents, request.filePath)
        ? { type: 'file_content', content: contents[request.filePath] }
        : { type: 'file_content', error: 'Fixture has no preview' };
    } else if (request.type === 'write_file') {
      contents[request.filePath] = request.content;
      response = { type: 'file_saved', success: true };
    }
    if (response) return respondWorkbench(request, response);
  });
}

describe('Folder Creation and Files in Workbench', () => {
  let chat;
  let creations;
  let FileCanvasView;
  let CreationTab;

  beforeEach(async () => {
    resetPiniaStores();
    ({ chat } = await registerBrowserStores());
    const [{ useCreationsStore }, canvas, creation] = await Promise.all([
      import('../../web/stores/creations.js'),
      import('../../web/components/workbench/FileCanvasView.js'),
      import('../../web/components/workbench/CreationTab.js'),
    ]);
    creations = useCreationsStore();
    FileCanvasView = canvas.default;
    CreationTab = creation.default;
    chat.currentAgent = route.agentId;
    chat.currentView = 'yeaft';
    chat.yeaftActiveSessionFilter = route.sessionId;
    chat.agents = [{ id: route.agentId, online: true, capabilities: ['creations', 'file_editor', 'creation_workbench_files', 'workbench_session_routes'] }];
    chat.workbenchRouteProtocolSupported = true;
    chat.connectionState = 'connected';
    chat.authenticated = true;
    creations.byAgent[route.agentId] = { loaded: true, list: [] };
    installMarkdownParser();
  });

  afterEach(() => vi.unstubAllGlobals());

  it('refuses a Creation Workbench open when the Agent only offers Files and the Creation API', async () => {
    const { default: WorkbenchPanel } = await import('../../web/components/WorkbenchPanel.js');
    // Like an Agent build without safe Creation file access: Files works, Creation does not.
    chat.agents[0].capabilities = ['file_editor', 'creations', 'workbench_session_routes'];
    const wrapper = render(WorkbenchPanel, { props: { ownerRoute: route, ownerWorkDir: rootDir } });
    expect(wrapper.get('[data-workbench-capability="creation"]').classes()).toContain('unavailable');
    expect(wrapper.get('[data-workbench-capability="files"]').classes()).not.toContain('unavailable');
    // Say why, instead of a generic "unavailable on this Agent".
    expect(wrapper.get('[data-workbench-capability="creation"]').text()).toContain(t('workbench.creationUnsupported'));
    expect(wrapper.get('[data-workbench-capability="files"]').text()).not.toContain(t('workbench.creationUnsupported'));
    const detail = { routeKey, rootDir, maximize: true };
    expect(chat.workbenchMaximized).toBe(false);
    fireWindowEvent('workbench-open-creation', detail);
    await Vue.nextTick();
    expect(detail.accepted).toBeUndefined();
    expect(chat.workbenchMaximized).toBe(false);
    expect(wrapper.findComponent(CreationTab).exists()).toBe(false);
  });

  it('autosaves the latest buffer after typing pauses, including edits made while a save is in flight', async () => {
    const path = `${rootDir}/README.md`;
    creations.byAgent[route.agentId].list = [{ id: 'atlas', rootDir, sessionId: route.sessionId }];
    const writes = [];
    mockWorkbenchFiles(chat, { [rootDir]: [{ name: 'README.md', type: 'file' }] }, {}, request => {
      if (request.type === 'read_file') return { type: 'file_content', content: 'Original', mtimeMs: 100, size: 8, contentHash: 'a'.repeat(64) };
      if (request.type === 'write_file') { writes.push(request); return true; }
    });
    const tab = render(CreationTab, { props: routeProps });
    await flushPromises();
    const canvas = tab.getComponent(FileCanvasView);
    await button(canvas, t('creation.canvas.edit')).trigger('click');
    const editor = canvas.get('textarea');
    vi.useFakeTimers();
    try {
      await editor.setValue('First');
      await vi.advanceTimersByTimeAsync(500);
      await editor.setValue('Newest');
      await vi.advanceTimersByTimeAsync(500);
      expect(writes).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(600);
      expect(writes).toEqual([expect.objectContaining({ filePath: path, content: 'Newest', expectedMtimeMs: 100, expectedSize: 8, expectedContentHash: 'a'.repeat(64), requireTextTarget: true })]);
      expect(canvas.get('[data-save-state]').attributes('data-save-state')).toBe('saving');
      await editor.setValue('Typed during the write');
      await vi.advanceTimersByTimeAsync(1100);
      expect(writes).toHaveLength(1);
      respondWorkbench(writes[0], { type: 'file_saved', success: true, mtimeMs: 200, size: 6, contentHash: 'b'.repeat(64) });
      await vi.advanceTimersByTimeAsync(0);
      expect(writes[1]).toMatchObject({ filePath: path, content: 'Typed during the write', expectedMtimeMs: 200, expectedSize: 6, expectedContentHash: 'b'.repeat(64) });
      respondWorkbench(writes[1], { type: 'file_saved', success: true, mtimeMs: 300, size: 22, contentHash: 'c'.repeat(64) });
      await vi.advanceTimersByTimeAsync(0);
      expect(canvas.get('[data-save-state]').attributes('data-save-state')).toBe('saved');
      expect(canvas.props('file')).toMatchObject({ isDirty: false, savedContent: 'Typed during the write' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a conflicting auto-save draft and does not retry or force an overwrite', async () => {
    const path = rootDir + '/README.md';
    creations.byAgent[route.agentId].list = [{ id: 'atlas', rootDir, sessionId: route.sessionId }];
    const writes = [];
    mockWorkbenchFiles(chat, { [rootDir]: [{ name: 'README.md', type: 'file' }] }, {}, request => {
      if (request.type === 'read_file') return { type: 'file_content', content: 'Original', mtimeMs: 100, size: 8, contentHash: 'a'.repeat(64) };
      if (request.type === 'write_file') {
        writes.push(request);
        return { type: 'file_saved', success: false, errorCode: 'FILE_CONFLICT' };
      }
    });
    const tab = render(CreationTab, { props: routeProps });
    await flushPromises();
    const canvas = tab.getComponent(FileCanvasView);
    await button(canvas, t('creation.canvas.edit')).trigger('click');
    vi.useFakeTimers();
    try {
      await canvas.get('textarea').setValue('Unsaved');
      await vi.advanceTimersByTimeAsync(1200);
      expect(canvas.get('[data-save-state]').attributes('data-save-state')).toBe('conflict');
      await canvas.get('textarea').setValue('Still unsaved');
      await vi.advanceTimersByTimeAsync(3000);
      expect(writes).toEqual([expect.objectContaining({ filePath: path, expectedMtimeMs: 100, expectedSize: 8, expectedContentHash: 'a'.repeat(64) })]);
      expect(canvas.props('file')).toMatchObject({ content: 'Still unsaved', savedContent: 'Original', isDirty: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['committed', 'not written', 'external change'])('reconciles an unacknowledged save after remount (%s)', async outcome => {
    const path = rootDir + '/README.md';
    const version = (content, mtimeMs) => ({ type: 'file_content', content, mtimeMs,
      size: Buffer.byteLength(content), contentHash: createHash('sha256').update(content).digest('hex') });
    const original = version('Original', 100);
    const commits = version('Submitted edit', 200);
    let disk = original;
    const writes = [];
    creations.byAgent[route.agentId].list = [{ id: 'atlas', rootDir, sessionId: route.sessionId }];
    mockWorkbenchFiles(chat, { [rootDir]: [{ name: 'README.md', type: 'file' }] }, {}, req => {
      if (req.type === 'read_file') return disk;
      if (req.type === 'write_file') { writes.push(req); return true; }
    });
    let tab = render(CreationTab, { props: routeProps });
    await flushPromises();
    const canvas = tab.getComponent(FileCanvasView);
    await button(canvas, t('creation.canvas.edit')).trigger('click');
    vi.useFakeTimers();
    try {
      await canvas.get('textarea').setValue(commits.content);
      await vi.advanceTimersByTimeAsync(1000);
      expect(writes).toHaveLength(1);
      await canvas.get('textarea').setValue('Newer draft');
      if (outcome === 'committed') disk = commits;
      if (outcome === 'external change') disk = version('Externally edited', 300);
      chat.connectionState = 'reconnecting';
      tab.unmount();
      await vi.advanceTimersByTimeAsync(0);
      const leave = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(leave);
      expect(leave.defaultPrevented).toBe(true);
      chat.connectionState = 'connected';
      tab = render(CreationTab, { props: routeProps });
      await vi.advanceTimersByTimeAsync(1050);
      const draft = creations.getDocDraft(route.agentId, rootDir, path);
      expect(draft.content).toBe('Newer draft');
      if (outcome === 'external change') {
        expect(writes).toHaveLength(1);
        expect(draft).toMatchObject({ isDirty: true, diskChangedOnDisk: true });
      } else {
        expect(writes[1]).toMatchObject({ content: 'Newer draft', expectedContentHash: disk.contentHash });
        respondWorkbench(writes[1], { ...version('Newer draft', 400), type: 'file_saved', success: true });
        await vi.advanceTimersByTimeAsync(0);
        expect(draft).toMatchObject({ isDirty: false, savedContent: 'Newer draft' });
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps independent dirty drafts when switching documents and a partial refresh cannot list one', async () => {
    const first = `${rootDir}/docs/First.md`;
    const second = `${rootDir}/README.md`;
    let failSubdir = false;
    creations.byAgent[route.agentId].list = [{ id: 'drafts', rootDir, sessionId: route.sessionId }];
    const send = mockWorkbenchFiles(chat, {
      [rootDir]: [{ name: 'docs', type: 'directory' }, { name: 'README.md', type: 'file' }],
      [`${rootDir}/docs`]: [{ name: 'First.md', type: 'file' }],
    }, { [first]: '# First on disk', [second]: '# Readme on disk' }, request => {
      if (failSubdir && request.type === 'list_directory' && request.dirPath === `${rootDir}/docs`) {
        return { type: 'directory_listing', error: 'Permission denied' };
      }
    });
    const wrapper = render(CreationTab, { props: routeProps });
    await flushPromises();
    const edit = async text => {
      const canvas = wrapper.getComponent(FileCanvasView);
      if (!canvas.find('textarea').exists()) await button(canvas, t('creation.canvas.edit')).trigger('click');
      await canvas.get('textarea').setValue(text);
    };
    const select = async path => {
      await wrapper.get(`.creation-wb-tree-row[title="${path}"]`).trigger('click');
      await flushPromises();
    };
    const reads = () => send.mock.calls.filter(([request]) => request.type === 'read_file').map(([request]) => request.filePath);
    await edit('# Readme draft');
    await select('docs/First.md');
    await edit('# First draft');
    await select('README.md');
    expect(wrapper.vm.activeDocFile).toMatchObject({ path: second, content: '# Readme draft', isDirty: true });
    await select('docs/First.md');
    expect(wrapper.vm.activeDocFile).toMatchObject({ path: first, content: '# First draft', isDirty: true });
    expect([...wrapper.vm.docDrafts.keys()].sort()).toEqual([`${rootDir}::${second}`, `${rootDir}::${first}`].sort());
    await select('README.md');
    expect(reads()).toEqual([second, first]);
    failSubdir = true;
    await openOverflowAction(wrapper, t('creation.workbench.refresh'));
    await flushPromises();
    expect(wrapper.vm.activeDocFile).toMatchObject({ path: second, content: '# Readme draft', isDirty: true });
    await select('docs/First.md');
    expect(wrapper.vm.activeDocFile).toMatchObject({ path: first, content: '# First draft', isDirty: true });
    expect(wrapper.vm.docDrafts.get(`${rootDir}::${second}`).content).toBe('# Readme draft');
    expect(reads()).toEqual([second, first, second, first]); // Refresh starts a new probe visit.
    await select('README.md');
    await select('docs/First.md');
    expect(reads()).toEqual([second, first, second, first]);
  });

  it('keeps failed saves dirty and compares a delayed save acknowledgment against its submitted text', async () => {
    const path = `${rootDir}/README.md`;
    const writes = [];
    creations.byAgent[route.agentId].list = [{ id: 'save', rootDir, sessionId: route.sessionId }];
    mockWorkbenchFiles(chat, { [rootDir]: [{ name: 'README.md', type: 'file' }] }, { [path]: '# On disk' }, request => {
      if (request.type !== 'write_file') return;
      writes.push(request);
      return true;
    });
    const wrapper = render(CreationTab, { props: routeProps });
    await flushPromises();
    const canvas = wrapper.getComponent(FileCanvasView);
    await button(canvas, t('creation.canvas.edit')).trigger('click');
    await canvas.get('textarea').setValue('# Submitted');
    const save = () => canvas.get('.canvas-save-btn').trigger('click');
    await save();
    expect(writes[0]).toMatchObject({ filePath: path, content: '# Submitted' });
    respondWorkbench(writes[0], { type: 'file_saved', success: false, error: 'Disk full' });
    await flushPromises();
    expect(wrapper.text()).toContain('Disk full');
    expect(wrapper.vm.activeDocFile).toMatchObject({ isDirty: true, savedContent: '# On disk', saving: false });
    await save();
    expect(writes[1]).toMatchObject({ filePath: path, content: '# Submitted' });
    expect(wrapper.vm.activeDocFile.saving).toBe(true);
    await canvas.get('textarea').setValue('# Typed while saving');
    respondWorkbench(writes[1], { type: 'file_saved', success: true });
    await flushPromises();
    expect(wrapper.vm.activeDocFile).toMatchObject({
      content: '# Typed while saving', savedContent: '# Submitted', isDirty: true, saving: false,
    });
    expect(canvas.get('.canvas-save-btn').element.disabled).toBe(false);
  });

});

describe('Creation document versions helpers & store', () => {
  it('recovers lost-ACK apply without losing an unbacked draft when disk equals candidate hash, and refreshes peer head without stealing activeDocPath', async () => {
    const { default: CreationTab } = await import('../../web/components/workbench/CreationTab.js');
    const { default: FileCanvasView } = await import('../../web/components/workbench/FileCanvasView.js');
    const { useCreationDocVersionsStore } = await import('../../web/stores/creation-doc-versions.js');
    const { useChatStore } = await import('../../web/stores/chat.js');
    const { useCreationsStore } = await import('../../web/stores/creations.js');
    const chat = useChatStore();
    const creations = useCreationsStore();
    const versions = useCreationDocVersionsStore();
    versions.clearAll();

    const rootDir = '/workspace/ver-recover';
    const pathA = `${rootDir}/a.md`;
    const pathB = `${rootDir}/b.md`;
    const hashA = 'a'.repeat(64);
    const hashB = 'b'.repeat(64);
    const route = { runtimeProvider: 'yeaft', agentId: 'agent-v', sessionId: 'sess-v' };
    const { workbenchRouteKey } = await import('../../web/utils/workbench-route.js');
    const routeKey = workbenchRouteKey(route);
    chat.currentAgent = route.agentId;
    chat.currentView = 'yeaft';
    chat.yeaftActiveSessionFilter = route.sessionId;
    chat.connectionState = 'connected';
    chat.authenticated = true;
    chat.workbenchRouteProtocolSupported = true;
    chat.creationDocVersionsSupported = true;
    chat.agents = [{ id: route.agentId, online: true, capabilities: ['creations', 'creation_workbench_files', 'creation_doc_versions'] }];
    creations.byAgent[route.agentId] = {
      loaded: true,
      list: [{ id: 'book-v', title: 'Book', rootDir, sessionId: route.sessionId, workspaceBindingRevision: 'rev-1' }],
    };

    let diskA = { content: 'Original A', mtimeMs: 100, size: 10, contentHash: hashA };
    let diskB = { content: 'Original B', mtimeMs: 100, size: 10, contentHash: hashB };
    const readRequests = [];
    chat.sendWsMessage = vi.fn(msg => {
      const dispatch = detail => queueMicrotask(() => window.dispatchEvent(new CustomEvent('workbench-message', { detail })));
      if (msg.type === 'list_directory') {
        dispatch({
          type: 'directory_listing', requestId: msg.requestId,
          entries: [{ name: 'a.md', type: 'file' }, { name: 'b.md', type: 'file' }],
        });
        return true;
      }
      if (msg.type === 'read_file') {
        readRequests.push(msg);
        const rec = msg.filePath === pathB ? diskB : diskA;
        dispatch({ type: 'file_content', requestId: msg.requestId, ...rec });
        return true;
      }
      return true;
    });

    const wrapper = render(CreationTab, {
      props: {
        routeKey, runtimeProvider: 'yeaft', agentId: route.agentId, sessionId: route.sessionId,
        conversationId: '_workbench', workDir: rootDir, workspaceGeneration: 'gen-1',
      },
    });
    await flushPromises();

    // 1. Open a.md, make an unsaved edit, then apply a version whose hash ALREADY equals disk (hashA),
    //    and drop the ACK (ambiguous RPC). Must NOT throw ReferenceError; must set unconfirmedApply.
    const draftA = creations.getDocDraft(route.agentId, rootDir, pathA);
    expect(draftA).toBeTruthy();
    draftA.content = 'My precious unsaved draft';
    draftA.isDirty = true;
    draftA.bufferVersion += 1;
    const applySpy = vi.spyOn(versions, 'applyVersion').mockRejectedValueOnce(
      Object.assign(new Error('timeout'), { errorCode: 'outcome_unknown', ambiguous: true }),
    );
    const listSpy = vi.spyOn(versions, 'loadVersions').mockResolvedValueOnce({
      versions: [], recentApplyIds: [],
    });

    const canvas = wrapper.getComponent(FileCanvasView);
    const staging = deferred();
    const stageSpy = vi.spyOn(versions, 'createManualVersion').mockReturnValueOnce(staging.promise);
    const pendingFusion = canvas.vm.onApplyFusedDraft({ content: 'Merged before the next edit' });
    await flushPromises();
    expect(stageSpy).toHaveBeenCalledOnce();
    draftA.content = 'New typing while the version was saved';
    draftA.bufferVersion += 1;
    staging.resolve({ version: { id: 'staged-fusion', label: 'Merged' } });
    await pendingFusion;
    expect(applySpy).not.toHaveBeenCalled();
    expect(draftA.content).toBe('New typing while the version was saved');
    stageSpy.mockRestore();
    draftA.content = 'My precious unsaved draft';
    draftA.bufferVersion += 1;

    canvas.vm.$emit('apply-doc-version', {
      version: { id: 'ver-same-as-disk', label: 'Same As Disk', contentHash: hashA },
    });
    await flushPromises();
    expect(draftA.unconfirmedApply).toMatchObject({
      versionId: 'ver-same-as-disk',
      originalHash: hashA,
      candidateHash: hashA,
      hadUnsavedDraftDifferentFromDisk: true,
    });
    expect(draftA.diskChangedOnDisk).toBe(false);

    // Reconcile when Agent never committed (recentApplyIds does NOT include applyId):
    // even though diskHash === candidateHash === hashA, the unbacked draft MUST be preserved!
    canvas.vm.$emit('verify-unconfirmed-apply');
    await flushPromises();
    expect(draftA.unconfirmedApply).toBeNull();
    expect(draftA.content).toBe('My precious unsaved draft');
    expect(draftA.isDirty).toBe(true);

    // Now test lost ACK where Agent DID commit (recentApplyIds includes applyId):
    // buffer updates cleanly to the applied content.
    applySpy.mockRejectedValueOnce(
      Object.assign(new Error('timeout'), { errorCode: 'outcome_unknown', ambiguous: true }),
    );
    canvas.vm.$emit('apply-doc-version', {
      version: { id: 'ver-same-as-disk', label: 'Same As Disk', contentHash: hashA },
    });
    await flushPromises();
    const committedApplyId = draftA.unconfirmedApply.applyId;
    listSpy.mockResolvedValueOnce({ versions: [], recentApplyIds: [committedApplyId] });
    canvas.vm.$emit('verify-unconfirmed-apply');
    await flushPromises();
    expect(draftA.unconfirmedApply).toBeNull();
    expect(draftA.content).toBe('Original A');
    expect(draftA.isDirty).toBe(false);

    // 2. Switch active document to b.md, then receive a peer headChangeNotice for a.md
    //    with same contentHash (hashA) but bumped mtimeMs (500). Must refresh a.md's
    //    baseMtimeMs WITHOUT switching activeDocPath away from b.md!
    await wrapper.vm.onDocTreeClick({ type: 'file', path: pathB, name: 'b.md', relPath: 'b.md' });
    await flushPromises();
    expect(wrapper.vm.activeDocPath).toBe(pathB);
    diskA = { content: 'Original A', mtimeMs: 500, size: 10, contentHash: hashA };
    versions.handleDocVersionEvent(route.agentId, 'doc_versions_changed', {
      creationId: 'book-v', bindingRevision: 'rev-1', filePath: 'a.md',
      headChanged: true, contentHash: hashA, mtimeMs: 500, size: 10, action: 'applied',
    });
    await flushPromises();
    expect(wrapper.vm.activeDocPath).toBe(pathB);
    expect(draftA.baseMtimeMs).toBe(500);

    applySpy.mockRestore();
    listSpy.mockRestore();
    versions.clearAll();
  });

});

describe('Creation inline range writes', () => {
  const range = (id, start, original) => ({ id, start, end: start + original.length, original });
  const edit = (id, start, original, replacement, mode = 'replace') => ({ ...range(id, start, original), replacement, mode });

  it('keeps the second identical selection across leading author input and refuses a changed selection', () => {
    const original = '同一句。\r\n🪶另一段\r\n同一句。';
    const target = edit('second', original.lastIndexOf('同一句。'), '同一句。', '缩短。');
    const prefix = '新增一段。\r\n\r\n再新增一段。\r\n\r\n';
    const current = prefix + original;
    trackRanges(original, current, [target]);
    expect(target.start).toBe(current.lastIndexOf('同一句。'));
    expect(applyRanges(current, [target]).content).toBe(prefix + '同一句。\r\n🪶另一段\r\n缩短。');

    const authorEdit = current.slice(0, target.start) + '作者重写。';
    trackRanges(current, authorEdit, [target]);
    expect(target.conflict).toBe(true);
    expect(() => applyRanges(authorEdit, [target])).toThrow(expect.objectContaining({ code: 'BASELINE_CONFLICT', editId: 'second' }));
  });

  it('validates the full batch, leaves inputs untouched and can apply only independent accepted items', () => {
    const content = '一章。二章。三章。四章。五章。';
    const tasks = ['一', '二', '三', '四', '五'].map((n, i) => Object.freeze(edit(n, i * 3, n + '章。', `[${n}]`)));
    const stale = edit('stale', 6, '错误。', '写错段');
    const accepted = [tasks[3], tasks[0]];
    expect(() => applyRanges(content, [...accepted, stale])).toThrow(expect.objectContaining({ code: 'BASELINE_CONFLICT' }));
    const result = applyRanges(content, Object.freeze(accepted));
    expect(result.content).toBe('[一]二章。三章。[四]五章。');
    expect(tasks[3].start).toBe(9);
    expect(applyRanges(result.content, result.inverse).content).toBe(content);
    expect(() => applyRanges('abc', [edit('a', 1, '', '?', 'insert'), edit('b', 1, '', '!', 'insert')]))
      .toThrow(expect.objectContaining({ code: 'OVERLAP' }));
    expect(applyRanges('abc', [edit('notes', 0, 'abc', '只读诊断', 'diagnose')])).toEqual({ content: 'abc', inverse: [] });
  });

  it('checks proof and meaning permissions and updates accepted lock baselines in both directions', () => {
    const content = '引｜你好，朋友。｜阳光落下。';
    const proof = { ...range('proof', 2, '你好，朋友。'), level: 'proof' };
    const meaning = { ...range('meaning', content.indexOf('阳光'), '阳光落下。'), level: 'meaning' };
    expect(() => applyRanges(content, [edit('rewrite', 2, '你好', '再见')], [proof]))
      .toThrow(expect.objectContaining({ code: 'LOCKED', lockId: 'proof' }));
    const checked = edit('checked', meaning.start, '阳光落下。', '日光照下来。');
    expect(() => applyRanges(content, [checked], [meaning])).toThrow(expect.objectContaining({ code: 'LOCKED' }));
    checked.reviewed = true;
    const batch = [checked, edit('punctuation', 4, '，', '！')];
    const result = applyRanges(content, batch, [proof, meaning]);
    projectRanges([proof, meaning], batch);
    expect(proof.original).toBe('你好！朋友。');
    expect(meaning.original).toBe('日光照下来。');
    expect(applyRanges(result.content, result.inverse, [proof, meaning]).content).toBe(content);
    projectRanges([proof, meaning], result.inverse);
    expect(proof.original).toBe('你好，朋友。');
    expect(meaning.original).toBe('阳光落下。');
    expect(() => applyRanges(content, [edit('drop-lock-edge', 7, '。', '')], [proof]))
      .toThrow(expect.objectContaining({ code: 'LOCKED' }));
    const edgeCorrection = edit('correct-lock-edge', 6, '友。', '友');
    const corrected = applyRanges(content, [edgeCorrection], [proof]);
    const correctedProof = { ...proof };
    projectRanges([correctedProof], [edgeCorrection]);
    expect(applyRanges(corrected.content, corrected.inverse, [correctedProof]).content).toBe(content);
    expect(() => applyRanges(content, [edit('elsewhere', 0, '引', '首')], [{ ...range('empty', 3, ''), level: 'fixed' }]))
      .toThrow(expect.objectContaining({ code: 'INVALID_RANGE' }));
    expect(() => applyRanges(content, [edit('elsewhere', 0, '引', '首')], [{ ...proof, conflict: true }]))
      .toThrow(expect.objectContaining({ code: 'LOCK_CONFLICT' }));
  });

});


describe('Creation reference workspace: resolve from the original, never from display order', () => {
  it('does not even read excluded or unapproved files, including case aliases, facts and stage-bound files', async () => {
    const { collectReferences, newBoard, deniedPaths, permittedItems } = await import('../../web/utils/creation-references.js');
    const board = newBoard();
    board.cards = ['draft','spoiler','voice','character','plan'].map((name,i) => ({ id:name, path:name+'.md', policy:['read','auto','style','auto','auto'][i] }));
    board.excluded = ['Spoiler.md'];
    const items = [{source:{path:'character.md'}},{source:{path:'spoiler.md'}},{facts:[{origin:{path:'VOICE.md'}}]}];
    expect(permittedItems(items,deniedPaths(board))).toEqual([items[0],{facts:[]}]);
    const paths = [];
    const read = async path => { paths.push(path); return {content:'Topical fact\nDO_NOT_SEND'}; };
    const args = { board, items, request:{selectedText:'topical',instruction:''}, references:[], once:new Set(['spoiler','character']), read };
    const refs = await collectReferences(args);
    expect(paths).toEqual(['voice.md','plan.md']);
    expect(refs[1].text).toBe('Topical fact');
    expect(JSON.stringify(refs)).not.toContain('DO_NOT_SEND');
    expect(await collectReferences({...args, request:{textOnly:true}})).toEqual([]);
  });
});

describe('Annotated manuscript projection', () => {
  it('retains crossing anchors and escapes Markdown in a separate annotated export', () => {
    const text = 'A🐈BC';
    const rows = [{ start: 0, end: 4, original: 'A🐈B', instruction: '<b>1</b>' },
      { start: 1, end: 5, original: '🐈BC', instruction: 'second' }];
    const draft = annotatedDraft(text, rows, 'Brief');
    expect(draftSegments(draft)).toEqual([{ begin: 'C1', comment: '<b>1</b>' }, 'A', { begin: 'C2', comment: 'second' }, '🐈B', { end: 'C1' }, 'C', { end: 'C2' }]);
    expect(annotatedMarkdown(draft, 'Note')).toContain('Note: Brief');
    expect(annotatedMarkdown(draft, 'Note')).not.toContain('<b>');
    expect(annotatedDraft('B🐈BC', rows)).toBeNull();
    expect(annotatedDraft(text, [{ ...rows[0], conflict: true }])).toBeNull();
  });
  it('chunks only between anchors and rejects incomplete, oversized or duplicate model answers', () => {
    const text = `Start.\r\n${'🐈'.repeat(70000)}\n# Next\nEnd.`;
    const rows = ['Start.', 'End.'].map(original => ({ original, start: text.indexOf(original), end: text.indexOf(original) + original.length, instruction: 'Trim' }));
    const parts = chapterWindows(annotatedDraft(text, rows));
    expect(parts).toHaveLength(2);
    parts.forEach(({ selectedText, comments }, i) => {
      expect(selectedText.isWellFormed()).toBe(true);
      expect(Buffer.byteLength(selectedText)).toBeLessThanOrEqual(256 * 1024);
      expect(selectedText.slice(comments[0].start, comments[0].end)).toBe(rows[i].original);
    });
    const ids = parts.flatMap(p => p.comments);
    const item = { id: 'C1', text: 'Valid.' };
    for (const edits of [[item], [item, item], [item, { id: 'C2', text: 'x'.repeat(32769) }]]) {
      expect(collectRevisions(JSON.stringify({ edits }), ids)).toBeNull();
    }
  });
});
