// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { createHash, webcrypto } from 'node:crypto';
import { mkdtempSync, rmSync, readFileSync, readdirSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { runInNewContext } from 'node:vm';
import { basename, join, resolve } from 'node:path';
import * as Vue from 'vue';
import { mount, flushPromises, enableAutoUnmount } from '@vue/test-utils';
import { workbenchWorkspaceGeneration } from '../../web/utils/workbench-route.js';
import { applyRanges, overlaps, projectRanges, trackRanges } from '../../web/utils/inline-ranges.js';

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

import { zhCN as creationsZh, en as creationsEn } from '../../web/i18n/creations.js';
import en from '../../web/i18n/en.js';
import zhCN from '../../web/i18n/zh-CN.js';
import { getLocale } from '../../web/utils/i18n.js';
import { drawCosmosHud } from '../../web/cosmos/particle-hud.js';
// The native image worker is unrelated to Session CRUD and cannot load in happy-dom.
vi.mock('../../agent/yeaft/image-preview.js', () => ({ makeImagePreview: vi.fn() }));

import { parseMentions } from '../../agent/yeaft/sessions/pre-flow.js';
import { createCreationService } from '../../agent/yeaft/creations/service.js';
import { handleAgentCreation } from '../../server/handlers/agent-creation.js';
import { agents as relayAgents, webClients } from '../../server/context.js';
import { userDb } from '../../server/database.js';
import { createCreationRelay } from '../../server/handlers/client-creation.js';

enableAutoUnmount(afterEach);
afterEach(() => vi.restoreAllMocks());

function makeMockCanvasCtx() {
  const grad = { addColorStop: vi.fn() };
  return {
    save: vi.fn(),
    restore: vi.fn(),
    beginPath: vi.fn(),
    closePath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    quadraticCurveTo: vi.fn(),
    arc: vi.fn(),
    ellipse: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    setLineDash: vi.fn(),
    translate: vi.fn(),
    rotate: vi.fn(),
    createRadialGradient: vi.fn(() => grad),
    createLinearGradient: vi.fn(() => grad),
    globalAlpha: 1,
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    lineCap: 'butt',
  };
}

describe('Cosmos Creations — i18n, styles & celestial HUD', () => {
  it('maintains 100% zh-CN / en key parity and non-empty values', () => {
    const zhKeys = Object.keys(creationsZh).sort();
    const enKeys = Object.keys(creationsEn).sort();
    expect(zhKeys.length).toBeGreaterThan(100);
    expect(zhKeys).toEqual(enKeys);
    for (const key of ['workbench.creation', 'files.canvas', 'files.openFolderInCreation']) {
      expect(zhCN[key], key).toMatch(/\S/);
      expect(en[key], key).toMatch(/\S/);
    }
    for (const key of zhKeys) {
      expect(typeof creationsZh[key]).toBe('string');
      expect(creationsZh[key].trim().length).toBeGreaterThan(0);
      expect(typeof creationsEn[key]).toBe('string');
      expect(creationsEn[key].trim().length).toBeGreaterThan(0);
    }
  });

  it('defines every literal Creation UI translation in both locales and keeps responsive styles', () => {
    const components = [
      'cosmos/creations/CosmosGalaxyOverlay.js', 'workbench/CreationTab.js',
      'workbench/CreationCreateModal.js', 'workbench/FileCanvasView.js',
      'workbench/CanvasInlineEditPopover.js', 'workbench/CanvasReviewPanel.js',
    ];
    const missing = [];
    for (const component of components) {
      const source = readFileSync(`web/components/${component}`, 'utf8');
      const keys = new Set([...source.matchAll(/(?:\$t|\btr)\(\s*(['"])([^'"]+)\1\s*[,)]/g)].map(match => match[2]));
      expect(keys.size, component).toBeGreaterThan(0);
      for (const key of keys) {
        for (const [locale, dictionary] of [['en', en], ['zh-CN', zhCN]]) {
          if (!Object.hasOwn(dictionary, key) || !dictionary[key]?.trim()) missing.push(`${component}: ${locale}: ${key}`);
        }
      }
    }
    expect(missing).toEqual([]);
    const cosmosCss = readFileSync('web/styles/cosmos/creations.css', 'utf8');
    const wbCss = readFileSync('web/styles/creation-workbench.css', 'utf8');
    expect(cosmosCss).toMatch(/\.creation-legacy-banner\s*\{/);
    expect(cosmosCss).toMatch(/\.creation-galaxy-overlay\s+\.creation-kind-pill\s*\{/);
    expect(cosmosCss).not.toMatch(/(^|\n)\s*\.creation-kind-pill\b/);
    expect(wbCss).toMatch(/\.creation-create-category-card\s*\{/);
    expect(readFileSync('web/styles/canvas.css', 'utf8')).toMatch(/@container canvas-pane\b/);
    expect(wbCss).toMatch(/@container creation-wb\b/);
  });

  it('F11/F12/M7: anchors scoped menus and keeps the review body scrollable', () => {
    const workbench = readFileSync('web/styles/creation-workbench.css', 'utf8');
    expect(workbench).toMatch(/\.ctx-menu\.creation-wb-add-menu\s*\{[^}]*\bposition:\s*absolute\s*;/);
    expect(workbench).toMatch(/\.ctx-menu\.creation-wb-more-menu\s*\{[^}]*\bposition:\s*absolute\s*;/);
    const canvasCss = readFileSync('web/styles/canvas.css', 'utf8');
    expect(canvasCss).toMatch(/\.canvas-review-body\s*\{[^}]*\boverflow-y:\s*auto\s*;/);
    // Floating TOC items must not flex-shrink inside the scrollable column container
    expect(canvasCss).toMatch(/\.canvas-toc-list\s*\{[^}]*\boverflow-y:\s*auto\s*;/);
    expect(canvasCss).toMatch(/\.canvas-toc-item\s*\{[^}]*\bflex:\s*0\s+0\s+auto\s*;/);
    expect(canvasCss).toMatch(/\.canvas-toc-item-text\s*\{[^}]*-webkit-line-clamp:\s*2\s*;/);
  });

  it.each([1, 150])('M7/M8: reconstructs both sides of an inline diff with mixed separators (%i lines)', async count => {
    const { computeInlineDiff } = await import('../../web/utils/creation-categories.js');
    // Exercise both the token diff and the large-input line fallback.
    const original = 'old\rword\u2028one\u2029end\r\n'.repeat(count) + 'tail\r';
    const revised = 'new\u2029text\rpara\u2028end\n'.repeat(count) + 'tail\u2029';
    const diff = computeInlineDiff(original, revised);
    expect(diff.filter(hunk => hunk.type !== 'add').map(hunk => hunk.text).join('')).toBe(original);
    expect(diff.filter(hunk => hunk.type !== 'del').map(hunk => hunk.text).join('')).toBe(revised);
  });

  it('uses theme tokens in Galaxy, Workbench, and Canvas sources', () => {
    const collect = (dir) => {
      const out = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) out.push(...collect(full));
        else if (entry.name.endsWith('.js')) out.push(full);
      }
      return out;
    };
    const files = ['web/styles/canvas.css', 'web/styles/creation-workbench.css'];
    for (const dir of ['web/components/cosmos/creations', 'web/components/workbench']) {
      const components = collect(dir);
      expect(components.length, dir).toBeGreaterThan(0);
      files.push(...components);
    }
    for (const file of files) {
      const content = readFileSync(file, 'utf8');
      expect(content, `Hardcoded color in ${file}`).not.toMatch(/#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{4}|[0-9a-f]{3})\b|\brgba?\s*\(/i);
    }
  });

  it('colors Galaxy selects without resetting the caret image and reserves a right gutter', () => {
    const css = readFileSync('web/styles/cosmos/creations.css', 'utf8');
    const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
      .filter(([, selectors]) => selectors.split(',').some(selector => selector.trim() === '.creation-glass-select'))
      .map(([, , declarations]) => declarations).join('\n');
    expect(rules).toMatch(/background-color\s*:\s*var\(--creation-glass-bg-strong\)/);
    expect(rules).not.toMatch(/(?:^|[;\n])\s*background\s*:/);
    expect(rules).toMatch(/background-image\s*:/);
    const [, rightPadding] = rules.match(/padding\s*:\s*0\s+(\d+)px\s+0\s+/) || [];
    expect(Number(rightPadding)).toBeGreaterThanOrEqual(24);
  });

  it('draws all 4 celestial kinds and lifecycle states in galaxy HUD without throwing', () => {
    const ctx = makeMockCanvasCtx();
    const state = {
      galAlpha: 0.95,
      solarAlpha: 0,
      webAlpha: 0,
      parallax: { x: 0, y: 0 },
      camRot: { x: 0, y: 0 },
      realTime: 12.5,
      time: 4.2,
      mouseX: 0,
      mouseY: 0,
      planetScreen: {},
    };
    const stars = [
      { id: 'c1', kind: 'book', status: 'active', r: 0.35, theta: 0.5, unitCount: 120, sourceCount: 3 },
      { id: 'c2', kind: 'deck', status: 'generating', activeRunProgress: 0.45, r: 0.48, theta: 2.0, unitCount: 12, sourceCount: 1 },
      { id: 'c3', kind: 'gallery', status: 'seed', r: 0.56, theta: 3.4, unitCount: 0, sourceCount: 2 },
      { id: 'c4', kind: 'video', status: 'needs_attention', r: 0.62, theta: 5.1, unitCount: 5, sourceCount: 4 },
      { id: 'legacy', title: 'Legacy Book', r: 0.42, theta: 1.1, color: '#7cc4ff' },
    ];
    const layout = { cx: 640, cy: 360, span: 500, tilt: 0.4, solarAlpha: 0, galAlpha: 0.95, webAlpha: 0 };
    expect(() => drawCosmosHud(ctx, 1280, 720, state, null, stars, {}, layout, null)).not.toThrow();
    expect(ctx.ellipse).toHaveBeenCalled();
    expect(ctx.arc).toHaveBeenCalled();
  });
});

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
    tempDirA = mkdtempSync(join(tmpdir(), 'yeaft-creations-web-a-'));
    tempDirB = mkdtempSync(join(tmpdir(), 'yeaft-creations-web-b-'));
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

  it('initializes an Agent-owned folder, isolates lookup and CRUD, and removes the record', async () => {
    const { creation } = await creationsStore.createCreation('agent-a', {
      title: 'Field notes', kind: 'book', initializeFolder: true, autoPlan: false,
    });
    expect(creation.rootDir).toBeTruthy();
    expectWorkspace(creation.rootDir, 'Field notes');
    expect(await creationsStore.ensureWorkspace('agent-a', creation.id)).toMatchObject({
      rootDir: creation.rootDir, materialized: false,
    });
    expect(await creationsStore.findByFolder('agent-a', creation.rootDir)).toMatchObject({ id: creation.id });
    expect(await creationsStore.findByFolder('agent-b', creation.rootDir)).toBeNull();
    await expect(creationsStore.updateCreation('agent-b', creation.id, { title: 'Wrong Agent' })).rejects.toThrow();
    expect(await creationsStore.updateCreation('agent-a', creation.id, { title: 'Updated notes' })).toMatchObject({
      id: creation.id, title: 'Updated notes', rootDir: creation.rootDir,
    });
    expect(await creationsStore.findByFolder('agent-a', creation.rootDir)).toMatchObject({ title: 'Updated notes' });
    await creationsStore.deleteCreation('agent-a', creation.id);
    expect(await creationsStore.findByFolder('agent-a', creation.rootDir)).toBeNull();
    expect(creationsStore.creationsForAgent('agent-a')).toEqual([]);
  });

  it('materializes a legacy Creation into a folder and reuses existing folder bindings without deleting user files', async () => {
    const { creation } = await creationsStore.createCreation('agent-a', { title: 'Legacy atlas', kind: 'book', autoPlan: false });
    expect(creation.rootDir).toBeFalsy();
    const workspace = await creationsStore.ensureWorkspace('agent-a', creation.id);
    expect(workspace).toMatchObject({ materialized: true, creation: { id: creation.id } });
    expectWorkspace(workspace.rootDir, 'Legacy atlas');

    const folder = join(tempDirA, 'existing-notes');
    mkdirSync(folder);
    writeFileSync(join(folder, 'notes.md'), 'User-owned notes');
    const first = await creationsStore.bindFolderAsCreation({ agentId: 'agent-a', rootDir: folder });
    expect(first).toMatchObject({ existed: false, creation: { title: 'existing-notes', rootDir: folder } });
    const second = await creationsStore.bindFolderAsCreation({
      agentId: 'agent-a', rootDir: `${folder}/`, sessionId: 'linked-session', projectId: 'linked-project',
    });
    expect(second).toMatchObject({ existed: true, creation: {
      id: first.creation.id, rootDir: folder, sessionId: 'linked-session', projectId: 'linked-project',
    } });
    await creationsStore.deleteCreation('agent-a', first.creation.id);
    expect(readFileSync(join(folder, 'notes.md'), 'utf8')).toBe('User-owned notes');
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

  it('links an existing Session and replaces an unknown Session only when requested', async () => {
    const { sessions } = await registerBrowserStores();
    sessions.applySnapshotUpsert({ id: 'session-shared', name: 'Existing Atlas Session' }, 'agent-a');
    const [{ default: ctx }, { handleYeaftUpdateSession }, { createSession }, { sessionsRoot }] = await Promise.all([
      import('../../agent/context.js'), import('../../agent/yeaft/web-bridge.js'),
      import('../../agent/yeaft/sessions/session-store.js'), import('../../agent/yeaft/sessions/session-crud.js'),
    ]);
    createSession(sessionsRoot(tempDirA), { id: 'session-shared', roster: ['omni'] }).close();
    const agentSend = vi.fn(wire => chatStore.handleYeaftOutput({ ...JSON.parse(wire), agentId: 'agent-a' }));
    const fixture = {
      CONFIG: { yeaftDir: tempDirA }, ws: { readyState: WebSocket.OPEN, send: agentSend },
      outboundSendQueue: [], outboundSendQueueActive: false, outboundSendQueueBytes: 0, serverEncryptionRequired: false,
    };
    const previous = Object.fromEntries(Object.keys(fixture).map(key => [key, ctx[key]]));
    Object.assign(ctx, fixture);
    const send = interceptSocket(chatStore, request => {
      if (request.type === 'yeaft_update_session') {
        handleYeaftUpdateSession(request);
        return true;
      }
      if (request.type === 'yeaft_list_sessions') return sessionAck(chatStore, request, 'list', { sessions: [{ id: 'session-shared' }] });
      if (request.type === 'yeaft_create_session') return sessionAck(chatStore, request, 'create', { session: { id: 'session-replacement' } });
    });
    let creation, rootDir;
    try {
      handleYeaftUpdateSession({ requestId: 'flat-update', sessionId: 'session-shared', workDir: tempDirA });
      await flushPromises();
      expect(agentSend.mock.calls.map(([wire]) => JSON.parse(wire).event)).toContainEqual(expect.objectContaining({
        type: 'session_crud_result', op: 'update', requestId: 'flat-update', ok: false,
        error: expect.objectContaining({ code: 'invalid_patch' }),
      }));
      vi.spyOn(chatStore, 'sessionCrudRequest');
      vi.spyOn(chatStore, 'createYeaftSession');
      ({ creation, rootDir } = await creationsStore.createWorkspaceCreation({
        agentId: 'agent-a', title: 'Existing Atlas', sessionMode: 'existing', existingSessionId: 'session-shared',
      }));
      expect(creation.sessionId).toBe('session-shared');
      expect(chatStore.sessionCrudRequest).toHaveBeenCalledExactlyOnceWith(
        'update', { sessionId: 'session-shared', patch: { workDir: rootDir } }, { agentId: 'agent-a' },
      );
      expect(send).toHaveBeenCalledWith(expect.objectContaining({
        type: 'yeaft_update_session', agentId: 'agent-a', sessionId: 'session-shared', patch: { workDir: rootDir },
      }));
      expect(agentSend.mock.calls.map(([wire]) => JSON.parse(wire).event)).toContainEqual(expect.objectContaining({
        type: 'session_crud_result', op: 'update', ok: true, session: expect.objectContaining({ id: 'session-shared', workDir: rootDir }),
      }));
      expect(sessions.sessionById('session-shared', 'agent-a').workDir).toBe(rootDir);
      expect(chatStore.createYeaftSession).not.toHaveBeenCalled();
    } finally {
      await flushPromises();
      Object.assign(ctx, previous);
    }

    chatStore.connectionState = 'connected';
    const stale = await creationsStore.updateCreation('agent-a', creation.id, { sessionId: 'unknown-session' });
    expect(await creationsStore.resolveCreationSession('agent-a', stale, { createIfMissing: false })).toMatchObject({ sessionId: null, rootDir });
    expect(chatStore.createYeaftSession).not.toHaveBeenCalled();
    expect(await creationsStore.resolveCreationSession('agent-a', stale)).toMatchObject({ sessionId: 'session-replacement', rootDir });
    expect(chatStore.createYeaftSession).toHaveBeenCalledExactlyOnceWith({
      agentId: 'agent-a', displayName: 'Existing Atlas', workDir: rootDir,
    });
    expect(await creationsStore.findByFolder('agent-a', rootDir)).toMatchObject({ id: creation.id, sessionId: 'session-replacement' });
  });

  it.each(['CreationCreateModal', 'CosmosGalaxyOverlay'])('%s retries a partial creation without duplicating the Project or workspace', async launcher => {
    await registerBrowserStores();
    chatStore.agents = [{ id: 'agent-a', name: 'Alpha', online: true, capabilities: ['creations', 'creation_workbench_files'] }];
    chatStore.currentAgent = 'agent-a';
    await creationsStore.selectGalaxyAgent('agent-a');
    let sessionAttempts = 0;
    const send = interceptSocket(chatStore, request => {
      if (request.type === 'yeaft_create_session') return sessionAck(chatStore, request, 'create',
        ++sessionAttempts === 1 ? { ok: false, error: { code: 'denied', message: 'Session denied' } }
          : { session: { id: 'resumed-session' } });
      if (request.type === 'yeaft_project_mutation') return projectAck(chatStore, request, { result: { id: 'resumed-project' } });
    });
    const create = vi.spyOn(creationsStore, 'createWorkspaceCreation');
    let wrapper, submit;
    if (launcher === 'CreationCreateModal') {
      const { default: Modal } = await import('../../web/components/workbench/CreationCreateModal.js');
      wrapper = render(Modal, { stubs: { Teleport: true } });
      await wrapper.get('#creation-create-title').setValue('Resumable Atlas');
      await wrapper.get('.creation-create-inline-toggle').trigger('click');
      await wrapper.get('input#creation-create-project').setValue('New Maps');
      submit = () => wrapper.get('form').trigger('submit');
    } else {
      const { default: Overlay } = await import('../../web/components/cosmos/creations/CosmosGalaxyOverlay.js');
      wrapper = render(Overlay, { props: { visible: true, agents: chatStore.agents } });
      await flushPromises();
      Object.assign(creationsStore.igniteDraft, { open: true, title: 'Resumable Atlas' });
      await Vue.nextTick();
      const projectSelect = wrapper.findAllComponents({ name: 'ModernSelect' })[1];
      projectSelect.vm.$emit('update:modelValue', '__new__');
      await Vue.nextTick();
      await wrapper.get('.creation-ignite-inline-input').setValue('New Maps');
      submit = () => wrapper.vm.submitIgnite();
    }
    await submit();
    await flushPromises();
    const failure = await create.mock.results[0].value.catch(error => error);
    expect(failure).toMatchObject({ message: 'Session denied', partialProjectId: 'resumed-project', partialCreation: { id: expect.any(String) } });
    expect(wrapper.text()).toContain('Session denied');
    expect(wrapper.emitted('created')).toBeUndefined();
    expect(wrapper.emitted('open-creation')).toBeUndefined();

    await submit();
    await flushPromises();
    const id = failure.partialCreation.id;
    expect(create).toHaveBeenCalledTimes(2);
    expect(create).toHaveBeenNthCalledWith(2, expect.objectContaining({ resumeProjectId: 'resumed-project', resumeCreationId: id }));
    expect(await create.mock.results[1].value).toMatchObject({ creation: { id }, sessionId: 'resumed-session', projectId: 'resumed-project' });
    const requests = send.mock.calls.map(([msg]) => msg);
    expect(requests.filter(msg => msg.type === 'yeaft_project_mutation').map(msg => msg.op)).toEqual(['create', 'move_session']);
    expect(requests.filter(msg => msg.type === 'creation_request' && msg.op === 'create_creation')).toHaveLength(1);
    expect(serviceA.store.listCreations().map(item => item.id)).toEqual([id]);
    expect(sessionAttempts).toBe(2);
    const completion = launcher === 'CreationCreateModal' ? wrapper.emitted('created') : wrapper.emitted('open-creation');
    expect(completion).toHaveLength(1);
    expect(completion[0][0]).toMatchObject({ agentId: 'agent-a', sessionId: 'resumed-session',
      ...(launcher === 'CreationCreateModal' ? { creation: { id } } : { creationId: id }),
    });
  });

  it('surfaces a denied Project move without persisting unconfirmed membership', async () => {
    await registerBrowserStores();
    const send = interceptSocket(chatStore, request => {
      if (request.type === 'yeaft_create_session') return sessionAck(chatStore, request, 'create', { session: { id: 'unassigned-session' } });
      if (request.type === 'yeaft_project_mutation') return projectAck(chatStore, request, {
        ok: false, error: { code: 'forbidden', message: 'Project move denied' },
      });
    });
    const result = await creationsStore.createWorkspaceCreation({
      agentId: 'agent-a', title: 'Unassigned Atlas', projectId: 'restricted-project',
    });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'yeaft_project_mutation', op: 'move_session', agentId: 'agent-a',
      sessionId: 'unassigned-session', projectId: 'restricted-project',
    }));
    expect(result).toMatchObject({ sessionId: 'unassigned-session', projectId: null, projectWarning: 'Project move denied' });
    expect(serviceA.store.getCreation(result.creation.id)).toMatchObject({ sessionId: 'unassigned-session', projectId: null });
    const writes = send.mock.calls.map(([request]) => request).filter(request =>
      request.type === 'creation_request' && ['create_creation', 'update_creation'].includes(request.op));
    expect(writes.map(request => request.op)).toEqual(['create_creation', 'update_creation']);
    expect(writes.every(request => request.payload.projectId == null)).toBe(true);
  });

  it('rejects a failed Session create with partialCreation and retries against the same workspace', async () => {
    await registerBrowserStores();
    let attempts = 0;
    const send = interceptSocket(chatStore, request => {
      if (request.type === 'yeaft_create_session') return sessionAck(chatStore, request, 'create',
        ++attempts === 1 ? { ok: false, error: { code: 'denied', message: 'Session denied' } }
          : { session: { id: 'resumed-session' } });
    });
    const payload = { agentId: 'agent-a', title: 'Resumable Atlas' };
    const failure = await creationsStore.createWorkspaceCreation(payload).catch(error => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).toMatchObject({ message: 'Session denied', partialCreation: { id: expect.any(String), rootDir: expect.any(String) } });
    const { id, rootDir } = failure.partialCreation;
    expect(serviceA.store.getCreation(id).sessionId).toBeFalsy();
    const result = await creationsStore.createWorkspaceCreation({ ...payload, resumeCreationId: id });
    expect(result).toMatchObject({ rootDir, sessionId: 'resumed-session', creation: { id } });
    expect(serviceA.store.getCreation(id).sessionId).toBe('resumed-session');
    expect(send.mock.calls.filter(([request]) => request.op === 'create_creation')).toHaveLength(1);
    expect(serviceA.store.listCreations().map(creation => creation.id)).toEqual([id]);
    expect(attempts).toBe(2);
  });

  it('R2-F5a: adopts committed Project and Session inventory after losing each create ACK', async () => {
    const { sessions } = await registerBrowserStores();
    const { default: CreationCreateModal } = await import('../../web/components/workbench/CreationCreateModal.js');
    const agentId = route.agentId;
    chatStore.currentAgent = agentId;
    chatStore.agents = [{ id: agentId, online: true, capabilities: ['creations', 'creation_workbench_files'] }];
    const oldProject = { id: 'old-project', name: 'Maps' };
    const oldSession = { id: 'old-session', name: 'Other Session', agentId };
    const project = { id: 'committed-project', name: 'Maps' };
    const projects = [oldProject];
    const inventory = [oldSession];
    chatStore.sessionProjects = projects.slice();
    sessions.applySnapshotUpsert(oldSession, agentId);
    const list = vi.spyOn(chatStore, 'sessionCrudRequest').mockImplementation(async (op, _data, opts) => {
      expect(op).toBe('list');
      expect(opts.agentId).toBe(agentId);
      return { ok: true, projects: projects.slice(), sessions: inventory.slice() };
    });
    const mutate = vi.spyOn(chatStore, 'mutateProject').mockImplementation(async op => {
      if (op !== 'create') return { ok: true };
      projects.push(project);
      throw new Error('Project ACK lost');
    });
    const createSession = vi.spyOn(chatStore, 'createYeaftSession').mockImplementation(async ({ displayName, workDir }) => {
      inventory.push({ id: 'committed-session', name: displayName, workDir, agentId });
      throw new Error('Session ACK lost');
    });
    const modal = render(CreationCreateModal, { stubs: { Teleport: true } });
    await modal.get('#creation-create-title').setValue('Atlas');
    await modal.get('.creation-create-inline-toggle').trigger('click');
    await modal.get('input#creation-create-project').setValue('Maps');
    const submit = async () => {
      await modal.get('form').trigger('submit');
      await flushPromises();
    };
    await submit();
    expect(modal.get('[role="alert"]').text()).toBe('Project ACK lost');
    expect(createSession).not.toHaveBeenCalled();
    await submit();
    expect(modal.get('[role="alert"]').text()).toBe('Session ACK lost');
    const [partial] = serviceA.store.listCreations();
    expect(modal.emitted('created')).toBeUndefined();
    await submit();
    expect(modal.find('[role="alert"]').exists() ? modal.get('[role="alert"]').text() : null).toBeNull();
    expect(modal.emitted('created')).toEqual([[expect.objectContaining({ sessionId: 'committed-session', projectId: project.id,
      creation: expect.objectContaining({ id: partial.id }), rootDir: partial.rootDir })]]);
    expect(mutate.mock.calls).toEqual([
      ['create', { name: project.name }, agentId],
      ['move_session', { sessionId: 'committed-session', projectId: project.id }, agentId],
    ]);
    expect(createSession).toHaveBeenCalledExactlyOnceWith({ agentId, displayName: 'Atlas', workDir: partial.rootDir });
    expect(list).toHaveBeenCalled();
    expect(serviceA.store.getCreation(partial.id)).toMatchObject({ projectId: project.id, sessionId: 'committed-session' });
    expect(serviceA.store.listCreations()).toHaveLength(1);
  });

  it('R2-F5b: keeps Ignite attempt identity and committed checkpoints when the overlay unmounts mid-flight', async () => {
    const { sessions } = await registerBrowserStores();
    sessions.applySnapshotUpsert({ id: 'existing-session', name: 'Existing Session' }, route.agentId);
    const { default: CosmosGalaxyOverlay } = await import('../../web/components/cosmos/creations/CosmosGalaxyOverlay.js');
    chatStore.currentAgent = route.agentId;
    chatStore.agents = [{ id: route.agentId, online: true, capabilities: ['creations', 'creation_workbench_files'] }];
    await creationsStore.selectGalaxyAgent(route.agentId);
    const linkStarted = deferred();
    let heldLink = false;
    const send = interceptSocket(chatStore, request => {
      if (request.type === 'yeaft_create_session') return sessionAck(chatStore, request, 'create', { session: { id: 'saved-session' } });
      if (request.type === 'yeaft_project_mutation') return projectAck(chatStore, request, { result: { id: 'saved-project' } });
      if (request.op === 'update_creation' && !heldLink) {
        heldLink = true;
        linkStarted.resolve(request);
        return true;
      }
    });
    const workspace = vi.spyOn(creationsStore, 'createWorkspaceCreation');
    const mountGalaxy = () => render(CosmosGalaxyOverlay, { props: { visible: true, agents: chatStore.agents } });
    const first = mountGalaxy();
    await flushPromises();
    Object.assign(creationsStore.igniteDraft, { open: true, title: 'Resumable Ignite' });
    await Vue.nextTick();
    first.findAllComponents({ name: 'ModernSelect' })[1].vm.$emit('update:modelValue', '__new__');
    await Vue.nextTick();
    await first.get('.creation-ignite-inline-input').setValue('Saved Maps');
    const completion = first.vm.submitIgnite();
    const link = await linkStarted.promise;
    const { attemptKey } = creationsStore.igniteDraft.resume;
    expect(attemptKey).toEqual(expect.any(String));
    expect(attemptKey).not.toBe('');
    const [partial] = serviceA.store.listCreations();
    expect(creationsStore.igniteDraft.submitting).toBe(true);
    first.unmount();
    expect(creationsStore.igniteDraft).toMatchObject({ submitting: false, resume: { attemptKey } });
    creationsStore.handleCreationResponse({ ...link, type: 'creation_response', ok: false, error: 'Link interrupted' });
    await completion;
    const checkpoints = { attemptKey, projectId: 'saved-project', sessionId: 'saved-session', creationId: partial.id,
      projectAttempted: true, sessionAttempted: true };
    expect(creationsStore.igniteDraft.resume).toMatchObject(checkpoints);
    expect(first.emitted('open-creation')).toBeUndefined();
    const second = mountGalaxy();
    await flushPromises();
    expect(creationsStore.igniteDraft.resume).toMatchObject(checkpoints);
    await second.vm.submitIgnite();
    expect(workspace).toHaveBeenLastCalledWith(expect.objectContaining({ attemptKey,
      resumeProjectId: 'saved-project', resumeSessionId: 'saved-session', resumeCreationId: partial.id }));
    expect(second.emitted('open-creation')).toEqual([[expect.objectContaining({ creationId: partial.id, sessionId: 'saved-session' })]]);
    const requests = send.mock.calls.map(([msg]) => msg);
    expect(requests.filter(msg => msg.op === 'create_creation')).toHaveLength(1);
    expect(requests.filter(msg => msg.type === 'yeaft_project_mutation' && msg.op === 'create')).toHaveLength(1);
    expect(requests.filter(msg => msg.type === 'yeaft_create_session')).toHaveLength(1);
  });

  it('R2-F6: persists a revised title and kind when retrying a failed final link without recreating resources', async () => {
    await registerBrowserStores();
    const { default: CreationCreateModal } = await import('../../web/components/workbench/CreationCreateModal.js');
    chatStore.currentAgent = route.agentId;
    chatStore.agents = [{ id: route.agentId, online: true, capabilities: ['creations', 'creation_workbench_files'] }];
    let linkAttempts = 0;
    const send = interceptSocket(chatStore, request => {
      if (request.type === 'yeaft_create_session') return sessionAck(chatStore, request, 'create', { session: { id: 'saved-session' } });
      if (request.type === 'yeaft_project_mutation') return projectAck(chatStore, request, { result: { id: 'saved-project' } });
      if (request.op !== 'update_creation' || ++linkAttempts !== 1) return;
      queueMicrotask(() => creationsStore.handleCreationResponse({
        ...request, type: 'creation_response', ok: false, error: 'Final link failed',
      }));
      return true;
    });
    const submit = vi.spyOn(creationsStore, 'createWorkspaceCreation');
    const modal = render(CreationCreateModal, { stubs: { Teleport: true }, attachTo: document.body });
    const title = modal.get('#creation-create-title');
    await title.setValue('Initial title');
    await modal.get('.creation-create-inline-toggle').trigger('click');
    await modal.get('input#creation-create-project').setValue('Saved Maps');
    await modal.get('form').trigger('submit');
    await flushPromises();
    const [partial] = serviceA.store.listCreations();
    await expect(submit.mock.results[0].value).rejects.toMatchObject({
      partialProjectId: 'saved-project', partialSessionId: 'saved-session', partialCreation: { id: partial.id },
    });
    expect(modal.get('[role="alert"]').text()).toBe('Final link failed');
    expect(modal.emitted('close')).toBeUndefined();

    expect(serviceA.store.getCreation(partial.id)).toMatchObject({ title: 'Initial title', kind: 'book' });
    await title.setValue('Edited title');
    await button(modal, t('creation.category.deck'), '.creation-create-category-title').trigger('click');
    modal.get('button[type="submit"]').element.click();
    await flushPromises();
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({
      title: 'Edited title', kind: 'deck', category: 'deck', resumeProjectId: 'saved-project', resumeSessionId: 'saved-session', resumeCreationId: partial.id,
    }));
    expect(modal.emitted('created')).toEqual([[expect.objectContaining({ sessionId: 'saved-session', projectId: 'saved-project' })]]);
    expect(serviceA.store.listCreations()).toEqual([expect.objectContaining({
      id: partial.id, sessionId: 'saved-session', projectId: 'saved-project',
    })]);
    expect(serviceA.store.getCreation(partial.id)).toMatchObject({ title: 'Edited title', kind: 'deck', category: 'deck' });
    const messages = send.mock.calls.map(([request]) => request);
    expect(messages.filter(request => request.type === 'yeaft_create_session')).toHaveLength(1);
    expect(messages.filter(request => request.type === 'yeaft_project_mutation' && request.op === 'create')).toHaveLength(1);
    expect(messages.filter(request => request.op === 'create_creation')).toHaveLength(1);
    expect(linkAttempts).toBe(2);
  });

  it('R3-F1: reconciles committed Project and Session creates after dispatcher timeouts', async () => {
    const { sessions } = await registerBrowserStores();
    const { default: CreationCreateModal } = await import('../../web/components/workbench/CreationCreateModal.js');
    const { agentId } = route;
    chatStore.currentAgent = agentId;
    chatStore.agents = [{ id: agentId, online: true, capabilities: ['creations', 'creation_workbench_files'] }];
    const projects = [];
    const inventory = [];
    const send = interceptSocket(chatStore, msg => {
      if (msg.type === 'yeaft_project_mutation') {
        if (msg.op === 'create') {
          projects.push({ id: 'committed-project', name: msg.name });
          return true; // Commit without ACK; do not publish a client snapshot.
        }
        return projectAck(chatStore, msg, { projects });
      }
      if (msg.type === 'yeaft_create_session') {
        inventory.push({ ...msg.payload, id: 'committed-session', agentId });
        return true;
      }
      if (msg.type === 'yeaft_list_sessions') {
        return sessionAck(chatStore, msg, 'list', { projects: projects.slice(), sessions: inventory.slice(), projectsAuthoritative: true });
      }
    });
    const mutate = vi.spyOn(chatStore, 'mutateProject');
    const crud = vi.spyOn(chatStore, 'sessionCrudRequest');
    const workspace = vi.spyOn(creationsStore, 'createWorkspaceCreation');
    const modal = render(CreationCreateModal, { stubs: { Teleport: true } });
    await modal.get('#creation-create-title').setValue('Atlas');
    await modal.get('.creation-create-inline-toggle').trigger('click');
    await modal.get('input#creation-create-project').setValue('Maps');
    const submit = () => modal.get('form').trigger('submit');
    const timeout = { ok: false, ambiguous: true, error: { code: 'timeout' } };
    vi.useFakeTimers();
    try {
      await submit();
      expect(projects).toEqual([{ id: 'committed-project', name: 'Maps' }]);
      expect(chatStore.sessionProjects).toEqual([]);
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(mutate.mock.results[0].value).resolves.toMatchObject(timeout);
      await expect(workspace.mock.results[0].value).rejects.toMatchObject({ projectAttempted: true, sessionAttempted: false });

      await submit();
      await flushPromises();
      expect(workspace).toHaveBeenLastCalledWith(expect.objectContaining({ projectAttempted: true }));
      const [partial] = serviceA.store.listCreations();
      expect(inventory).toEqual([expect.objectContaining({ id: 'committed-session', workDir: partial.rootDir })]);
      expect(sessions.sessionById('committed-session', agentId)).toBeFalsy();
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(crud.mock.results[1].value).resolves.toMatchObject({ ...timeout, op: 'create' });
      await expect(workspace.mock.results[1].value).rejects.toMatchObject({ projectAttempted: true, sessionAttempted: true });

      await submit();
      await flushPromises();
      expect(workspace).toHaveBeenLastCalledWith(expect.objectContaining({ projectAttempted: true, sessionAttempted: true }));
      expect(crud.mock.calls.filter(([op]) => op === 'list')).toEqual([['list', {}, { agentId }], ['list', {}, { agentId }]]);
      await expect(crud.mock.results[0].value).resolves.toMatchObject({ ok: true, projects, sessions: [] });
      await expect(crud.mock.results[2].value).resolves.toMatchObject({ ok: true, projects, sessions: inventory });
      expect(send.mock.calls.filter(([msg]) => msg.type === 'yeaft_create_session')).toHaveLength(1);
      expect(send.mock.calls.filter(([msg]) => msg.type === 'yeaft_project_mutation' && msg.op === 'create')).toHaveLength(1);
      expect(modal.emitted('created')).toHaveLength(1);
      expect(serviceA.store.listCreations()).toEqual([expect.objectContaining({ id: partial.id,
        projectId: 'committed-project', sessionId: 'committed-session' })]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('R4-F1: ignores a same-title Session in another folder when retrying a timed-out create', async () => {
    await registerBrowserStores();
    const { agentId } = route;
    const options = { agentId, title: 'Atlas', attemptKey: 'workspace:retry-atlas' };
    const started = deferred();
    let creates = 0;
    const inventory = [];
    const send = interceptSocket(chatStore, msg => {
      if (msg.type === 'yeaft_create_session') {
        if (++creates === 1) {
          started.resolve();
          return true;
        }
        return sessionAck(chatStore, msg, 'create', { session: { id: 'fresh-session' } });
      }
      if (msg.type === 'yeaft_list_sessions') return sessionAck(chatStore, msg, 'list', { sessions: inventory });
    });
    vi.useFakeTimers();
    try {
      const first = creationsStore.createWorkspaceCreation(options).catch(error => error);
      await started.promise;
      await vi.advanceTimersByTimeAsync(10_000);
      const failure = await first;
      expect(failure).toMatchObject({ message: expect.stringMatching(/timeout|timed out/i), sessionAttempted: true });
      const { id, rootDir } = failure.partialCreation;
      inventory.push({ id: 'other-atlas', agentId, displayName: 'Atlas', workDir: `${rootDir}-unrelated` });
      await expect(creationsStore.createWorkspaceCreation({
        ...options, resumeCreationId: id, sessionAttempted: true, baselineSessionIds: failure.baselineSessionIds,
      })).resolves.toMatchObject({ creation: { id, sessionId: 'fresh-session' } });
      const sessionCreates = send.mock.calls.filter(([msg]) => msg.type === 'yeaft_create_session');
      expect(sessionCreates).toHaveLength(2);
      expect(sessionCreates[1][0].payload.workDir).toBe(rootDir);
    } finally {
      vi.useRealTimers();
    }
  });

  it('R3-F2: rejoins an in-flight Ignite after remount and checkpoints every completed phase', async () => {
    await registerBrowserStores();
    const { default: CosmosGalaxyOverlay } = await import('../../web/components/cosmos/creations/CosmosGalaxyOverlay.js');
    const { agentId } = route;
    chatStore.currentAgent = agentId;
    chatStore.agents = [{ id: agentId, online: true, capabilities: ['creations', 'creation_workbench_files'] }];
    await creationsStore.selectGalaxyAgent(agentId);
    const hold = request => ['yeaft_project_mutation', 'yeaft_create_session'].includes(request.type)
      || request.op === 'create_creation';
    const send = interceptSocket(chatStore, request => hold(request) ? true : undefined);
    const requests = () => send.mock.calls.map(([msg]) => msg).filter(hold);
    const workspace = vi.spyOn(creationsStore, 'createCreationWithWorkspace');
    const mountGalaxy = () => render(CosmosGalaxyOverlay, {
      props: { visible: true, agents: chatStore.agents }, attachTo: document.body,
    });
    const first = mountGalaxy();
    await flushPromises();
    Object.assign(creationsStore.igniteDraft, { open: true, title: 'In-flight Atlas' });
    await Vue.nextTick();
    first.findAllComponents({ name: 'ModernSelect' })[1].vm.$emit('update:modelValue', '__new__');
    await Vue.nextTick();
    await first.get('.creation-ignite-inline-input').setValue('Maps');
    first.get('button[type="submit"]').element.click();
    await flushPromises();
    expect(requests()).toEqual([expect.objectContaining({ type: 'yeaft_project_mutation', op: 'create' })]);
    const { attemptKey } = creationsStore.igniteDraft.resume;
    expect(attemptKey).toBeTruthy();
    first.unmount();

    const second = mountGalaxy();
    await flushPromises();
    expect(creationsStore.igniteDraft).toMatchObject({ title: 'In-flight Atlas', submitting: false, resume: { attemptKey } });
    expect(second.get('button[type="submit"]').element.disabled).toBe(false);
    second.get('button[type="submit"]').element.click();
    await flushPromises();
    expect(workspace.mock.calls.map(([args]) => [args.agentId, args.attemptKey])).toEqual([[agentId, attemptKey], [agentId, attemptKey]]);
    expect(requests()).toHaveLength(1);
    expect(second.emitted('open-creation')).toBeUndefined();

    projectAck(chatStore, requests()[0], { result: { id: 'saved-project' } });
    await flushPromises();
    expect(requests()[1]).toMatchObject({ op: 'create_creation' });
    expect(creationsStore.igniteDraft.resume).toMatchObject({ attemptKey, projectId: 'saved-project', creationId: '', sessionId: '' });
    const create = requests()[1];
    const data = await serviceA.request({ op: create.op, payload: create.payload });
    creationsStore.handleCreationResponse({ ...create, type: 'creation_response', ok: true, data });
    await flushPromises();
    expect(requests()[2]).toMatchObject({ type: 'yeaft_create_session' });
    expect(creationsStore.igniteDraft.resume).toMatchObject({ creationId: data.creation.id, sessionId: '' });
    sessionAck(chatStore, requests()[2], 'create', { session: { id: 'saved-session' } });
    await flushPromises();
    expect(requests()[3]).toMatchObject({ type: 'yeaft_project_mutation', op: 'move_session' });
    expect(creationsStore.igniteDraft.resume).toMatchObject({ projectId: 'saved-project', creationId: data.creation.id, sessionId: 'saved-session' });
    projectAck(chatStore, requests()[3], {});
    await flushPromises();
    expect(requests()).toHaveLength(4);
    expect(first.emitted('open-creation')).toBeUndefined();
    expect(second.emitted('open-creation')).toEqual([[expect.objectContaining({ creationId: data.creation.id, sessionId: 'saved-session' })]]);
    expect(serviceA.store.listCreations()).toEqual([expect.objectContaining({ id: data.creation.id, sessionId: 'saved-session' })]);
  });

  it('R4-F2: saves a remounted Ignite’s title and kind but keeps its unsubmitted file and prompt', async () => {
    await registerBrowserStores();
    const { default: CosmosGalaxyOverlay } = await import('../../web/components/cosmos/creations/CosmosGalaxyOverlay.js');
    const { agentId } = route;
    chatStore.currentAgent = agentId;
    chatStore.agents = [{ id: agentId, online: true, capabilities: ['creations', 'creation_workbench_files'] }];
    await creationsStore.selectGalaxyAgent(agentId);
    const project = deferred();
    const send = interceptSocket(chatStore, msg => {
      if (msg.type === 'yeaft_project_mutation') {
        if (msg.op === 'create') {
          project.resolve(msg);
          return true;
        }
        return projectAck(chatStore, msg, {});
      }
      if (msg.type === 'yeaft_create_session') return sessionAck(chatStore, msg, 'create', { session: { id: 'saved-session' } });
    });
    const upload = vi.spyOn(creationsStore, 'uploadRawFiles').mockResolvedValue([]);
    const workspace = vi.spyOn(creationsStore, 'createWorkspaceCreation');
    const mountGalaxy = () => render(CosmosGalaxyOverlay, { props: { visible: true, agents: chatStore.agents } });
    const file1 = new File(['original'], 'first.txt');
    const file2 = new File(['new'], 'second.txt');
    const draft = creationsStore.igniteDraft;
    const first = mountGalaxy();
    Object.assign(draft, { open: true, title: 'Original', prompt: 'Original prompt', pendingFiles: [file1] });
    await Vue.nextTick();
    first.findAllComponents({ name: 'ModernSelect' })[1].vm.$emit('update:modelValue', '__new__');
    await Vue.nextTick();
    await first.get('.creation-ignite-inline-input').setValue('Maps');
    const firstSubmit = first.vm.submitIgnite();
    const createProjectRequest = await project.promise;
    first.unmount();

    const second = mountGalaxy();
    await flushPromises();
    draft.pendingFiles.push(file2);
    await second.get('.creation-ignite-title-input').setValue('New title');
    await second.get('.creation-ignite-input').setValue('New prompt');
    draft.kind = 'deck';
    const secondSubmit = second.vm.submitIgnite();
    expect(workspace).toHaveBeenCalledTimes(2);
    expect(workspace.mock.calls[1][0]).toMatchObject({ attemptKey: workspace.mock.calls[0][0].attemptKey, rawFiles: [file1, file2] });
    projectAck(chatStore, createProjectRequest, { result: { id: 'saved-project' } });
    await Promise.all([firstSubmit, secondSubmit]);

    const snapshot = { title: 'Original', kind: 'book', prompt: 'Original prompt', files: [file1], celestial: null };
    for (const result of workspace.mock.results) await expect(result.value).resolves.toMatchObject({ _submittedSnapshot: snapshot });
    expect(upload).toHaveBeenCalledExactlyOnceWith([file1]);
    expect(send.mock.calls.filter(([msg]) => msg.op === 'create_creation')).toHaveLength(1);
    expect(serviceA.store.listCreations()).toEqual([expect.objectContaining({ title: 'New title', kind: 'deck' })]);
    expect(draft.pendingFiles).toEqual([file2]);
    expect(draft).toMatchObject({ open: true, title: '', prompt: 'New prompt', submitting: false });
    expect(second.emitted('toast')).toContainEqual([expect.stringMatching(/Unuploaded attachments|未上传的附件/)]);
    expect(second.emitted('open-creation')).toEqual([[expect.objectContaining({ promptToSend: 'Original prompt', keepIgniteDockOpen: true })]]);
    expect(first.emitted('open-creation')).toBeUndefined();
  });

  it('R5-F3: a retry after a timed-out Ignite rejoin does not consume unuploaded attachments', async () => {
    await registerBrowserStores();
    const { default: CosmosGalaxyOverlay } = await import('../../web/components/cosmos/creations/CosmosGalaxyOverlay.js');
    const { agentId } = route;
    chatStore.currentAgent = agentId;
    chatStore.agents = [{ id: agentId, online: true, capabilities: ['creations', 'creation_workbench_files'] }];
    await creationsStore.selectGalaxyAgent(agentId);
    const session = deferred();
    const rejoin = deferred();
    const send = interceptSocket(chatStore, msg => {
      if (msg.type === 'yeaft_create_session') {
        session.resolve(msg);
        return true;
      }
      if (msg.op === 'update_creation' && msg.payload.patch.title === 'Revised' && !retried) {
        rejoin.resolve(msg);
        return true;
      }
    });
    let retried = false;
    const upload = vi.spyOn(creationsStore, 'uploadRawFiles').mockResolvedValue([]);
    const workspace = vi.spyOn(creationsStore, 'createCreationWithWorkspace');
    const mountGalaxy = () => render(CosmosGalaxyOverlay, { props: { visible: true, agents: chatStore.agents } });
    const file1 = new File(['sent'], 'first.txt');
    const file2 = new File(['unsent'], 'second.txt');
    const draft = creationsStore.igniteDraft;
    const first = mountGalaxy();
    Object.assign(draft, { open: true, title: 'Original', pendingFiles: [file1] });
    await Vue.nextTick();
    const firstSubmit = first.vm.submitIgnite();
    const sessionRequest = await session.promise;
    first.unmount();

    const second = mountGalaxy();
    await flushPromises();
    Object.assign(draft, { title: 'Revised', kind: 'deck', pendingFiles: [file1, file2] });
    const secondSubmit = second.vm.submitIgnite();
    vi.useFakeTimers();
    try {
      sessionAck(chatStore, sessionRequest, 'create', { session: { id: 'saved-session' } });
      const rejoinRequest = await rejoin.promise;
      await firstSubmit;
      expect(rejoinRequest.payload.patch).toMatchObject({ title: 'Revised', kind: 'deck' });
      const id = rejoinRequest.payload.creationId;
      expect(serviceA.store.getCreation(id)).toMatchObject({ title: 'Original', kind: 'book', sessionId: 'saved-session' });
      expect(draft.resume).toMatchObject({ creationId: id, sessionId: 'saved-session' });
      await expect(workspace.mock.results[0].value).resolves.toMatchObject({ _submittedSnapshot: { files: [file1] } });
      await vi.advanceTimersByTimeAsync(45_000);
      await secondSubmit;
      expect(draft.error).toMatch(/timed out/);
      expect(second.emitted('open-creation')).toBeUndefined();

      retried = true;
      await second.vm.submitIgnite();
      expect(workspace.mock.calls[2][0]).toMatchObject({ resumeCreationId: id, rawFiles: [file1, file2] });
      await expect(workspace.mock.results[2].value).resolves.toMatchObject({ _submittedSnapshot: { files: [] } });
      expect(upload).toHaveBeenCalledExactlyOnceWith([file1]);
      expect(send.mock.calls.filter(([msg]) => msg.op === 'create_creation')).toHaveLength(1);
      expect(serviceA.store.getCreation(id)).toMatchObject({ title: 'Revised', kind: 'deck' });
      expect(draft.pendingFiles).toEqual([file1, file2]);
      expect(draft.open).toBe(true);
      expect(second.emitted('toast')).toContainEqual([expect.stringMatching(/Unuploaded attachments|未上传的附件/)]);
      expect(second.emitted('open-creation')).toEqual([[expect.objectContaining({ creationId: id, keepIgniteDockOpen: true })]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('F10/R3-F5: locks workspace inputs after a lost create ACK and retries revised metadata', async () => {
    await registerBrowserStores();
    const { default: CreationCreateModal } = await import('../../web/components/workbench/CreationCreateModal.js');
    chatStore.currentAgent = route.agentId;
    chatStore.agents = [{ id: route.agentId, online: true, capabilities: ['creations', 'creation_workbench_files'] }];
    const committed = deferred();
    let droppedAck = false;
    const send = interceptSocket(chatStore, msg => {
      if (msg.type === 'yeaft_create_session') return sessionAck(chatStore, msg, 'create', { session: { id: 'linked-session' } });
      if (msg.op !== 'create_creation' || droppedAck) return;
      droppedAck = true;
      committed.resolve(serviceA.request({ op: msg.op, payload: msg.payload }));
      return true;
    });
    const workspace = vi.spyOn(creationsStore, 'createWorkspaceCreation');
    const rootDir = join(tempDirA, 'lost-ack-workspace');
    mkdirSync(rootDir);
    const modal = render(CreationCreateModal, {
      props: { initialRootDir: rootDir }, stubs: { Teleport: true }, attachTo: document.body,
    });
    const folder = () => modal.get('#creation-create-folder');
    const dropzone = () => modal.get('.creation-dropzone');
    expect(folder().element.disabled).toBe(false);
    expect(dropzone().attributes('aria-disabled')).toBe('false');
    await modal.get('#creation-create-title').setValue('Original atlas');
    vi.useFakeTimers();
    try {
      modal.get('button[type="submit"]').element.click();
      const { creation: { id } } = await committed.promise;
      expect(serviceA.store.getCreation(id)).toMatchObject({ title: 'Original atlas', kind: 'book' });
      await vi.advanceTimersByTimeAsync(45_000);
      expect(modal.get('[role="alert"]').text()).toContain('timed out');
      expect(modal.emitted('created')).toBeUndefined();
      expect(folder().element.disabled).toBe(true);
      expect(folder().element.value).toBe(rootDir);
      expect(dropzone().attributes('aria-disabled')).toBe('true');
      expect(dropzone().attributes('tabindex')).toBe('-1');
      expect(dropzone().get('input[type="file"]').element.disabled).toBe(true);
      expect(modal.text()).toContain(t('creation.create.workspacePendingHint'));
      expect(modal.text()).not.toContain(t('creation.create.workspaceCommittedHint'));
      await modal.get('#creation-create-title').setValue('Revised slides');
      await button(modal, t('creation.category.deck'), '.creation-create-category-title').trigger('click');
      modal.get('button[type="submit"]').element.click();
      await flushPromises();
      expect(workspace).toHaveBeenLastCalledWith(expect.objectContaining({ resumeCreationId: undefined, createAttempted: true, rootDir, title: 'Revised slides', kind: 'deck', category: 'deck' }));
      const creates = send.mock.calls.map(([msg]) => msg).filter(msg => msg.op === 'create_creation');
      expect(creates).toHaveLength(2);
      expect(creates[0].payload.importKey).toBeTruthy();
      expect(creates[1].payload.importKey).toBe(creates[0].payload.importKey);
      expect(modal.emitted('created')).toEqual([[expect.objectContaining({ creation: expect.objectContaining({ id }) })]]);
      expect(serviceA.store.getCreation(id)).toMatchObject({ title: 'Revised slides', kind: 'deck', category: 'deck', sessionId: 'linked-session' });
      expect(serviceA.store.listCreations()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['added', 'replaced', 'digest missing', 'identical duplicate'])('R8-F1: retains unconfirmed attachments after a lost Ignite create ACK (%s)', async scenario => {
    await registerBrowserStores();
    const { default: CosmosGalaxyOverlay } = await import('../../web/components/cosmos/creations/CosmosGalaxyOverlay.js');
    const { agentId } = route;
    chatStore.currentAgent = agentId;
    chatStore.agents = [{ id: agentId, online: true, capabilities: ['creations', 'creation_workbench_files'] }];
    await creationsStore.selectGalaxyAgent(agentId);
    const committed = deferred();
    const handleResponse = creationsStore.handleCreationResponse;
    let droppedAck = false;
    let retryAck;
    vi.spyOn(creationsStore, 'handleCreationResponse').mockImplementation(msg => {
      if (msg.op !== 'create_creation' || !msg.ok) return handleResponse(msg);
      if (droppedAck) {
        retryAck = msg.data;
        if (scenario !== 'digest missing') return handleResponse(msg);
        // Only the compatibility case emulates an older Agent that omits the digest.
        const sources = msg.data.sources.map(({ sha256, ...source }) => source);
        return handleResponse({ ...msg, data: { ...msg.data, sources } });
      }
      droppedAck = true;
      committed.resolve(msg.data);
    });
    const send = interceptSocket(chatStore, msg => {
      if (msg.type === 'yeaft_create_session') return sessionAck(chatStore, msg, 'create', { session: { id: 'linked-session' } });
    });
    const file1 = new File(['hello'], 'brief.txt', { type: 'text/plain' });
    const file2 = new File([scenario === 'identical duplicate' ? 'hello' : 'world'],
      scenario === 'added' ? 'second.txt' : 'brief.txt', { type: 'text/plain' });
    let uploadSeq = 0;
    vi.spyOn(creationsStore, 'uploadRawFiles').mockImplementation(async files => Promise.all(files.map(async file => {
      const fileId = `${file.name}-${++uploadSeq}`;
      uploads.set(fileId, { userId: 'alice', name: file.name, mimeType: file.type, uploadedAt: Date.now(),
        buffer: Buffer.from(await file.arrayBuffer()) });
      return { fileId };
    })));
    vi.stubGlobal('crypto', webcrypto);
    const draft = creationsStore.igniteDraft;
    const galaxy = render(CosmosGalaxyOverlay, { props: { visible: true, agents: chatStore.agents } });
    Object.assign(draft, { open: true, title: 'Atlas', pendingFiles: [file1] });
    await Vue.nextTick();
    vi.useFakeTimers();
    try {
      const firstSubmit = galaxy.vm.submitIgnite();
      const { creation: { id } } = await committed.promise;
      await vi.advanceTimersByTimeAsync(45_000);
      await firstSubmit;
      expect(draft.error).toMatch(/timed out/);
      expect(galaxy.emitted('open-creation')).toBeUndefined();
      if (scenario === 'replaced') galaxy.vm.removePendingFile(0);
      if (scenario !== 'digest missing') galaxy.vm.onFilePicked({ target: { files: [file2] } });
      await galaxy.vm.submitIgnite();
      expect(draft.error).toBeNull();
      const creates = send.mock.calls.map(([msg]) => msg.payload).filter(payload => payload?.importKey);
      expect(creates).toHaveLength(2);
      expect(creates[1].importKey).toBe(creates[0].importKey);
      expect(creates[1].attachments).toEqual([
        { fileId: 'brief.txt-2' },
        ...(['added', 'identical duplicate'].includes(scenario) ? [{ fileId: `${file2.name}-3` }] : []),
      ]);
      expect(retryAck).toMatchObject({ deduplicated: true, creation: { id }, sources: [expect.objectContaining({
        name: file1.name, sha256: createHash('sha256').update('hello').digest('hex'),
      })] });
      expect(serviceA.store.listCreations()).toHaveLength(1);
      expect(serviceA.store.listSources(id)).toEqual([expect.objectContaining({ name: file1.name, byteLength: file1.size })]);
      expect(draft.pendingFiles).toHaveLength(1);
      expect(Vue.toRaw(draft.pendingFiles[0])).toBe(scenario === 'digest missing' ? file1 : file2);
      expect(draft.open).toBe(true);
      expect(galaxy.emitted('toast')).toContainEqual([expect.stringMatching(/Unuploaded attachments|未上传的附件/)]);
      expect(galaxy.emitted('open-creation')).toEqual([[expect.objectContaining({ creationId: id, keepIgniteDockOpen: true })]]);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('R4-B5: retries an interrupted folder bind with the same bounded Agent-scoped import key', async () => {
    const folder = join(tempDirA, 'long-folder-'.repeat(18));
    mkdirSync(folder);
    // Force the create path on retry, as if the lookup did not see the first write.
    vi.spyOn(creationsStore, 'findByFolder').mockResolvedValue(null);
    const create = creationsStore.createCreation;
    const rpc = vi.spyOn(creationsStore, 'createCreation').mockImplementationOnce(async (...args) => {
      await create(...args);
      throw new Error('Creation ACK lost');
    });
    const bind = (agentId, rootDir) => creationsStore.bindFolderAsCreation({ agentId, rootDir });
    await expect(bind('agent-a', folder)).rejects.toThrow('Creation ACK lost');
    const [original] = serviceA.store.listCreations();
    await expect(bind('agent-a', `${folder}/`)).resolves.toMatchObject({ creation: { id: original.id } });
    const importKey = rpc.mock.calls[0][1].importKey;
    expect(importKey).toMatch(/^bind-folder:[a-f0-9]+$/);
    expect(importKey.length).toBeLessThanOrEqual(128);
    expect(rpc.mock.calls[1][1].importKey).toBe(importKey);
    expect(serviceA.store.listCreations().map(item => item.id)).toEqual([original.id]);
    rpc.mockResolvedValue({ creation: { id: 'other' } });
    await bind('agent-b', folder);
    await bind('agent-a', `${folder}-other`);
    expect(new Set(rpc.mock.calls.map(([, payload]) => payload.importKey)).size).toBe(3);
  });

  it('R5-F1: keeps literal POSIX backslashes distinct in concurrent bind keys', async () => {
    const slash = '/repo/team/docs';
    const backslash = String.raw`/repo/team\docs`;
    vi.spyOn(creationsStore, 'findByFolder').mockResolvedValue(null);
    const create = vi.spyOn(creationsStore, 'createCreation').mockImplementation(async (_, payload) => ({
      creation: { id: payload.importKey, rootDir: payload.rootDir },
    }));
    const bind = dir => creationsStore.bindFolderAsCreation({ agentId: route.agentId, rootDir: dir });
    const [first, second, equivalent] = await Promise.all([bind(slash), bind(backslash), bind(' /repo//team/docs/ ')]);
    expect(first.creation.id).not.toBe(second.creation.id);
    expect(second.creation.rootDir).toBe(backslash);
    expect(equivalent.creation.id).toBe(first.creation.id);
    expect(create).toHaveBeenCalledTimes(2);
    await bind('/repo//team/docs/');
    expect(create.mock.calls[2][1].importKey).toBe(create.mock.calls[0][1].importKey);
  });

  it('R6-F1: shares the same bind key for both UNC spellings', async () => {
    const { normalizeWorkspacePath } = await import('../../web/stores/creations.js');
    const native = String.raw`\\host\share\docs`;
    const forward = '//host/share//docs/';
    expect([native, forward].map(normalizeWorkspacePath)).toEqual(['//host/share/docs', '//host/share/docs']);
    vi.spyOn(creationsStore, 'findByFolder').mockResolvedValue(null);
    const create = vi.spyOn(creationsStore, 'createCreation').mockResolvedValue({ creation: { id: 'unc', rootDir: native } });
    const bind = rootDir => creationsStore.bindFolderAsCreation({ agentId: route.agentId, rootDir });
    await Promise.all([bind(native), bind(forward)]);
    expect(create).toHaveBeenCalledTimes(1);
    await bind(forward);
    expect(create.mock.calls[1][1].importKey).toBe(create.mock.calls[0][1].importKey);
  });

  it.each([
    ['/repo/team/docs', String.raw`/repo/team\docs`, false],
    [String.raw`C:\Team\Docs`, 'c:/Team/Docs/', true],
    [String.raw`\\host\share\docs`, '//host/share//docs/', true],
  ])('R5-F1: reconciles a workspace at %s against Session workDir %s (match: %s)', async (creationDir, workDir, matches) => {
    await registerBrowserStores();
    const { creation } = await creationsStore.createCreation(route.agentId, { title: 'Atlas', autoPlan: false });
    // Use real inventory and Session-link RPCs, but simulate the Agent's path spelling.
    creationsStore._upsertSummary(route.agentId, { ...creation, rootDir: creationDir });
    const send = interceptSocket(chatStore, request => {
      if (request.type === 'yeaft_list_sessions') {
        return sessionAck(chatStore, request, 'list', { sessions: [{ id: 'existing', agentId: route.agentId, workDir }] });
      }
      if (request.type === 'yeaft_create_session') {
        return sessionAck(chatStore, request, 'create', { session: { id: 'fresh' } });
      }
    });
    await expect(creationsStore.createWorkspaceCreation({
      agentId: route.agentId, resumeCreationId: creation.id, sessionAttempted: true, baselineSessionIds: [],
    })).resolves.toMatchObject({ creation: { id: creation.id, sessionId: matches ? 'existing' : 'fresh' } });
    expect(send.mock.calls.filter(([msg]) => msg.type === 'yeaft_create_session')).toHaveLength(matches ? 0 : 1);
  });

  it('R5-F2: resumes a folder binding from the real Agent materialization journal', async () => {
    const folder = join(tempDirA, 'interrupted-bind');
    mkdirSync(folder);
    const interrupt = vi.spyOn(serviceA.store, 'ensureWorkspace').mockImplementationOnce(() => {
      throw new Error('Interrupted after journal commit');
    });
    expect(() => serviceA.store.createCreation({ title: 'Interrupted bind', rootDir: folder, initializeFolder: true }))
      .toThrow('Interrupted after journal commit');
    const [{ id }] = serviceA.store.listCreations();
    expect(serviceA.store.one('SELECT target_dir FROM creation_materialization_journal WHERE creation_id=?', id))
      .toMatchObject({ target_dir: folder });
    interrupt.mockRestore();
    expect(await creationsStore.findByFolder(route.agentId, folder)).toMatchObject({ id, rootDir: null });
    const ensure = vi.spyOn(creationsStore, 'ensureWorkspace');
    await expect(creationsStore.bindFolderAsCreation({ agentId: route.agentId, rootDir: folder }))
      .resolves.toMatchObject({ existed: true, creation: { id, rootDir: folder } });
    expect(ensure).toHaveBeenCalledExactlyOnceWith(route.agentId, id, { rootDir: folder });
    expectWorkspace(folder, 'Interrupted bind');
    expect(serviceA.store.getCreation(id).rootDir).toBe(folder);
  });

  it('deduplicates concurrent folder bindings and linked Session creation', async () => {
    await registerBrowserStores();
    const folder = join(tempDirA, 'concurrent');
    mkdirSync(folder);
    const bind = rootDir => creationsStore.bindFolderAsCreation({ agentId: 'agent-a', rootDir });
    const [first, second] = await Promise.all([bind(folder), bind(folder)]);
    expect(second.creation.id).toBe(first.creation.id);
    expect(chatStore.sendWsMessage.mock.calls.filter(([request]) => request.op === 'find_by_folder')).toHaveLength(1);
    expect(chatStore.sendWsMessage.mock.calls.filter(([request]) => request.op === 'create_creation')).toHaveLength(1);
    expect(serviceA.store.listCreations().map(creation => creation.id)).toEqual([first.creation.id]);

    const receipt = deferred();
    const send = interceptSocket(chatStore, request => {
      if (request.type !== 'yeaft_create_session') return;
      void receipt.promise.then(() => sessionAck(chatStore, request, 'create', { session: { id: 'single-session' } }));
      return true;
    });
    const resolveSession = () => creationsStore.resolveCreationSession('agent-a', first.creation);
    const results = Promise.all([resolveSession(), resolveSession()]);
    receipt.resolve();
    expect((await results).map(result => result.sessionId)).toEqual(['single-session', 'single-session']);
    expect(send.mock.calls.filter(([request]) => request.type === 'yeaft_create_session')).toHaveLength(1);
    expect(serviceA.store.getCreation(first.creation.id).sessionId).toBe('single-session');
  });

  it('awaits the real list and folder lookup, ignoring an unrelated ID-less Workbench reply', async () => {
    externalDir = mkdtempSync(join(tmpdir(), 'yeaft-creation-ext-'));
    await registerBrowserStores();
    const { default: CreationTab } = await import('../../web/components/workbench/CreationTab.js');
    // Another browser can bind the folder after this browser has listed Creations.
    const lookup = deferred();
    const lookupStarted = deferred();
    const listingStarted = deferred();
    const send = mockWorkbenchFiles(chatStore, {}, {}, request => {
      if (request.type !== 'list_directory') return;
      listingStarted.resolve(request);
      return true;
    });
    const socket = interceptSocket(chatStore, request => {
      if (request.op !== 'find_by_folder') return;
      lookupStarted.resolve(request);
      void lookup.promise.then(() => send(request));
      return true;
    });
    const wrapper = render(CreationTab, { props: { ...routeProps, workDir: externalDir } });
    expect(await lookupStarted.promise).toMatchObject({ agentId: route.agentId, payload: { rootDir: externalDir } });
    expect(socket.mock.calls.map(([request]) => request.op)).toEqual(['list_creations', 'find_by_folder']);
    expect(creationsStore.byAgent[route.agentId]).toMatchObject({ loaded: true, list: [] });
    expect(wrapper.vm.activeRootDir).toBe('');
    expect(socket.mock.calls.some(([request]) => request.type === 'list_directory')).toBe(false);
    const linked = serviceA.store.createCreation({ title: 'Found asynchronously', rootDir: externalDir });
    lookup.resolve();
    const listing = await listingStarted.promise;
    expect(wrapper.vm.activeCreation.id).toBe(linked.id);
    const unrelated = { ...listing };
    delete unrelated.requestId;
    fireWindowEvent('workbench-message', { ...unrelated, type: 'directory_listing', entries: [{ name: 'Unrelated.md', type: 'file' }] });
    await flushPromises();
    expect(wrapper.vm.scanning).toBe(true);
    expect(wrapper.vm.docFiles).toEqual([]);
    respondWorkbench(listing, { type: 'directory_listing', entries: [] });
    await flushPromises();
    expect(wrapper.vm.scanning).toBe(false);
    expect(wrapper.vm.docFiles).toEqual([]);
    expect(wrapper.text()).toContain('Found asynchronously');
  });

  it('does not activate an older ensureWorkspace result after a newer Creation target', async () => {
    await registerBrowserStores();
    const { default: CreationTab } = await import('../../web/components/workbench/CreationTab.js');
    const slow = serviceA.store.createCreation({ title: 'Slow legacy target' });
    const fast = serviceA.store.createCreation({ title: 'Newer target', initializeFolder: true });
    const send = mockWorkbenchFiles(chatStore);
    const ensure = deferred();
    const ensureStarted = deferred();
    interceptSocket(chatStore, request => {
      if (request.op !== 'ensure_workspace') return;
      ensureStarted.resolve(request);
      void ensure.promise.then(() => send(request));
      return true;
    });
    const wrapper = render(CreationTab, { props: { ...routeProps, workDir: '' } });
    await flushPromises();
    fireWindowEvent('workbench-creation-target', { routeKey, creationId: slow.id, seq: 1 });
    expect(await ensureStarted.promise).toMatchObject({ payload: { creationId: slow.id } });
    fireWindowEvent('workbench-creation-target', { routeKey, creationId: fast.id, seq: 2 });
    await flushPromises();
    expect(wrapper.vm.activeCreation.id).toBe(fast.id);
    ensure.resolve();
    await vi.waitFor(() => expect(creationsStore.creationsForAgent(route.agentId).find(c => c.id === slow.id).rootDir).toBeTruthy());
    await flushPromises();
    expect(wrapper.vm.activeCreation.id).toBe(fast.id);
    expect(wrapper.vm.activeRootDir).toBe(fast.rootDir);
    expect(send.mock.calls.filter(([request]) => request.type === 'list_directory').map(([request]) => request.dirPath))
      .toEqual([fast.rootDir]);
  });

  it('reads migrated legacy slides, gallery and video from the actual materialized workspace', async () => {
    await registerBrowserStores();
    const { default: CreationTab } = await import('../../web/components/workbench/CreationTab.js');
    installMarkdownParser();
    try {
      const db = serviceA.store;
      const { id } = db.createCreation({ title: 'Legacy reader' });
      db.run('UPDATE creations SET cache_dir = NULL WHERE id = ?', id);
      mkdirSync(join(db.root, id, 'assets'), { recursive: true });
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64');
      const image = db.saveAsset(id, { ext: 'png', bytes: png });
      // MP4 was a legacy asset format; seed the original metadata and bytes, not a workspace file.
      const video = Buffer.from('Legacy video bytes');
      writeFileSync(join(db.root, id, 'assets', 'legacy-clip.mp4'), video);
      db.run('INSERT INTO creation_assets VALUES (?,?,?)', id, 'legacy-clip',
        JSON.stringify({ id: 'legacy-clip', ext: 'mp4', name: 'Legacy Clip.mp4' }));
      db.createNode(id, { title: 'Slides', type: 'unit', modality: 'slide_deck', content: { description: '[Gallery](./Gallery.md)', slides: [{ title: 'Launch', bullets: ['Legacy talking point'], imageAssetId: image.id }] } });
      db.createNode(id, { title: 'Gallery', type: 'unit', modality: 'image_gallery', content: { frames: [{ title: 'Cover frame', caption: 'Legacy caption', assetId: image.id }] } });
      db.createNode(id, { title: 'Episode', type: 'unit', modality: 'video_episode', content: { videoAssetId: 'legacy-clip', scenes: [{ title: 'Intro', durationSec: 5, narration: 'Legacy narration' }] } });
      expect(db.getCreation(id).rootDir).toBeFalsy();
      const workspace = await creationsStore.ensureWorkspace(route.agentId, id);
      expect(workspace).toMatchObject({ materialized: true, creation: { id } });
      const folder = workspace.rootDir;
      const imagePath = join(folder, 'images', `${image.id}.png`);
      const videoPath = join(folder, 'videos', 'Legacy Clip.mp4');
      const imageUrl = '/api/preview/migrated-cover?token=image-capability';
      const videoUrl = '/api/preview/migrated-video?token=video-capability';
      expect(readFileSync(imagePath)).toEqual(png);
      expect(readFileSync(join(folder, 'videos', 'Legacy Clip.mp4'))).toEqual(video);
      const send = mockWorkbenchFiles(chatStore, {}, {}, request => {
        if (request.type === 'list_directory') return { type: 'directory_listing', entries: readdirSync(request.dirPath, { withFileTypes: true }).map(entry => ({
          name: entry.name, path: join(request.dirPath, entry.name), type: entry.isDirectory() ? 'directory' : 'file',
        })) };
        if (request.type === 'read_file' && request.filePath === imagePath) {
          expect(readFileSync(request.filePath)).toEqual(png);
          return { type: 'file_content', binary: true, mimeType: 'image/png', previewUrl: imageUrl };
        }
        if (request.type === 'video_metadata' && request.filePath === videoPath) {
          return { type: 'video_metadata', videoStream: true, previewUrl: videoUrl };
        }
        if (request.type === 'read_file') return { type: 'file_content', content: readFileSync(request.filePath, 'utf8') };
      });
      const wrapper = render(CreationTab, { props: { ...routeProps, workDir: folder } });
      await flushPromises();
      expect(wrapper.vm.activeCreation.id).toBe(id);
      const tabs = wrapper.findAll('.creation-wb-tab');
      expect(tabs.slice(0, 3).map(tab => tab.get('.creation-wb-tab-count').text())).toEqual(['4', '1', '1']);
      for (const [name, heading, body] of [
        ['Slides', 'Slide 1: Launch', 'Legacy talking point'],
        ['Gallery', 'Cover frame', 'Legacy caption'],
        ['Episode', 'Scene 1: Intro', 'Legacy narration'],
      ]) {
        await wrapper.get(`.creation-wb-tree-row[title="docs/${name}.md"]`).trigger('click');
        await flushPromises();
        await showReading(wrapper);
        expect(wrapper.get('.file-canvas-view').findAll('h2').map(el => el.text())).toContain(heading);
        expect(wrapper.get('.file-canvas-view').text()).toContain(body);
      }
      await wrapper.get('.creation-wb-tree-row[title="docs/Slides.md"]').trigger('click');
      await flushPromises();
      const docCanvas = () => wrapper.get('.creation-wb-doc-canvas .file-canvas-view');
      expect(readFileSync(join(folder, 'docs', 'Slides.md'), 'utf8')).toContain(`../images/${image.id}.png`);
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'read_file', filePath: imagePath, creationId: id }));
      expect(docCanvas().find('img[src^="../images/"]').exists()).toBe(false);
      await docCanvas().get('.canvas-doc-content [data-workspace-src]').trigger('click');
      await flushPromises();
      expect(tabs[1].attributes('aria-selected')).toBe('true');
      expect(wrapper.get('.canvas-kind-image img').attributes('data-canvas-path')).toBe(imagePath);
      await tabs[0].trigger('click');
      await docCanvas().get('a[data-workspace-href$="/Gallery.md"]').trigger('click');
      await flushPromises();
      expect(docCanvas().get('h1').text()).toBe('Gallery');

      await wrapper.get('.creation-wb-tree-row[title="docs/Episode.md"]').trigger('click');
      await flushPromises();
      expect(readFileSync(join(folder, 'docs', 'Episode.md'), 'utf8')).toContain('../videos/');
      const episodeLink = docCanvas().get('a[data-workspace-href]');
      expect(episodeLink.attributes()).toMatchObject({ href: '#', 'data-workspace-href': videoPath });
      await episodeLink.trigger('click');
      await flushPromises();
      expect(tabs[2].attributes('aria-selected')).toBe('true');
      const player = wrapper.get('.canvas-kind-video video');
      expect(player.attributes('data-canvas-path')).toBe(videoPath);
      expect(new URL(player.attributes('src'), location.origin).href).toBe(new URL(videoUrl, location.origin).href);
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'video_metadata', filePath: videoPath, creationId: id }));

      await tabs[0].trigger('click');
      await wrapper.get('.creation-wb-tree-row[title="docs/Slides.md"]').trigger('click');
      await flushPromises();
      const embedded = docCanvas().get('.canvas-doc-content img');
      expect(new URL(embedded.attributes('src'), location.origin).href).toBe(new URL(imageUrl, location.origin).href);
      expect(embedded.attributes('data-workspace-src')).toBe(imagePath);
    } finally {
      vi.unstubAllGlobals();
    }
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

  it('B08: clearAll() during in-flight loadNode never repopulates cleared store', async () => {
    let resolveReq;
    const origRequest = creationsStore.request;
    creationsStore.request = vi.fn(() => new Promise((r) => { resolveReq = r; }));

    const loadPromise = creationsStore.loadNode('agent-a', 'cre-1', 'node-1');
    creationsStore.clearAll();
    resolveReq({ content: 'Stale content after logout', node: { id: 'node-1', title: 'Ghost' } });
    await loadPromise;

    expect(Object.keys(creationsStore.nodeContentsByKey)).toEqual([]);
    expect(Object.keys(creationsStore.detailsByKey)).toEqual([]);
    creationsStore.request = origRequest;
  });

  it('B13: Legacy bookmark import uses deterministic importKey and does not duplicate on retry after lost ACK', async () => {
    const { default: CosmosGalaxyOverlay } = await import('../../web/components/cosmos/creations/CosmosGalaxyOverlay.js');
    const { COSMOS_BOOKS_KEY } = await import('../../web/cosmos/constants.js');
    const $t = (k) => creationsZh[k] || k;

    localStorage.removeItem('yeaft-cosmos-legacy-books-dismissed-v1');
    localStorage.removeItem('yeaft-cosmos-legacy-books-imported-v1');
    localStorage.setItem(COSMOS_BOOKS_KEY, JSON.stringify([
      { id: 'bm-1', title: 'Star Atlas', arm: 0, r: 0.4, theta: 1.0 },
      { id: 'bm-2', title: 'Nebula Guide', arm: 1, r: 0.5, theta: 2.0 },
    ]));

    await creationsStore.selectGalaxyAgent('agent-a', { force: true });

    const seenCalls = [];
    let failSecondOnce = true;
    const origCreate = creationsStore.createCreation;
    creationsStore.createCreation = vi.fn(async (agentId, payload) => {
      seenCalls.push(payload);
      const result = await origCreate.call(creationsStore, agentId, payload);
      if (payload.importKey === 'legacy-book:bm-2' && failSecondOnce) {
        failSecondOnce = false;
        throw new Error('Lost ACK');
      }
      return result;
    });

    const wrapper = mount(CosmosGalaxyOverlay, {
      props: {
        visible: true,
        agents: [{ id: 'agent-a', name: 'Alpha', online: true, capabilities: ['creations', 'creation_workbench_files'] }],
      },
      global: { mocks: { $t } },
    });
    await flushPromises();

    // Both writes are committed; the browser sees no acknowledgement for bm-2.
    await wrapper.vm.importLegacyBookmarks();
    await flushPromises();
    expect(seenCalls.map((c) => c.importKey)).toEqual(['legacy-book:bm-1', 'legacy-book:bm-2']);
    expect(JSON.parse(localStorage.getItem('yeaft-cosmos-legacy-books-imported-v1'))).toEqual(['legacy-book:bm-1']);
    expect(wrapper.vm.legacyBookmarks.map((b) => b.id)).toEqual(['bm-2']);

    // Retry: skips bm-1, retries ONLY bm-2 with exact same deterministic importKey
    await wrapper.vm.importLegacyBookmarks();
    await flushPromises();
    expect(seenCalls.map((c) => c.importKey)).toEqual(['legacy-book:bm-1', 'legacy-book:bm-2', 'legacy-book:bm-2']);
    expect(JSON.parse(localStorage.getItem('yeaft-cosmos-legacy-books-imported-v1'))).toEqual(['legacy-book:bm-1', 'legacy-book:bm-2']);
    expect(wrapper.vm.legacyBookmarks.length).toBe(0);
    await creationsStore.selectGalaxyAgent('agent-a', { force: true });
    expect(creationsStore.currentAgentCreations.map(c => c.title).sort()).toEqual(['Nebula Guide', 'Star Atlas']);

    creationsStore.createCreation = origCreate;
    localStorage.removeItem(COSMOS_BOOKS_KEY);
    localStorage.removeItem('yeaft-cosmos-legacy-books-dismissed-v1');
    localStorage.removeItem('yeaft-cosmos-legacy-books-imported-v1');
    wrapper.unmount();
  });

  it('Signal Stream suppresses floating overlays in Galaxy while keeping popover accessible', async () => {
    const { default: CosmosSignalStream } = await import('../../web/components/cosmos/CosmosSignalStream.js');
    const $t = (k) => k;
    const items = [
      {
        signalKey: 'sig-1',
        kind: 'unread',
        agentId: 'agent-a',
        agentName: 'Alpha',
        sessionId: 's-1',
        sessionTitle: 'Build logs',
        preview: 'All tests passed',
        planetId: 'earth',
        activityAt: 1000,
        dismissible: true,
      },
    ];

    // Desktop in Solar -> floating cards visible
    const wrapper = mount(CosmosSignalStream, {
      props: {
        items,
        unreadCount: 1,
        badgeCount: 1,
        isCompact: false,
        suppressFloating: false,
        popoverOpen: false,
      },
      global: { mocks: { $t } },
    });
    expect(wrapper.find('.cosmos-signal-stream').exists()).toBe(true);

    // Desktop in Galaxy (suppressFloating=true) -> floating cards suppressed
    await wrapper.setProps({ suppressFloating: true });
    expect(wrapper.find('.cosmos-signal-stream').exists()).toBe(false);

    // 320px Mobile in Galaxy (isCompact=true, suppressFloating=true) -> mobile banner suppressed
    await wrapper.setProps({ isCompact: true, suppressFloating: true });
    expect(wrapper.find('.cosmos-signal-mobile-banner').exists()).toBe(false);

    // Opening the popover via top-right trigger still works cleanly
    await wrapper.setProps({ popoverOpen: true });
    expect(wrapper.find('.cosmos-signal-popover').exists()).toBe(true);
    wrapper.unmount();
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

  it.each([['acceptance', true], ['rejection', false]])('keeps the new Agent Ignite error and selectors after stale %s', async (_outcome, ok) => {
    const { sessions } = await registerBrowserStores();
    const { default: CosmosGalaxyOverlay } = await import('../../web/components/cosmos/creations/CosmosGalaxyOverlay.js');
    const agents = [
      { id: 'agent-a', name: 'Alpha', online: true, capabilities: ['creations', 'creation_workbench_files'] },
      { id: 'agent-b', name: 'Beta', online: true, capabilities: ['creations', 'creation_workbench_files'] },
    ];
    chatStore.agents = agents;
    const sessionStarted = deferred();
    const receipt = deferred();
    interceptSocket(chatStore, request => {
      if (request.type !== 'yeaft_create_session') return;
      sessionStarted.resolve(request);
      void receipt.promise.then(() => sessionAck(chatStore, request, 'create', ok
        ? { session: { id: 'old-agent-session' } }
        : { ok: false, error: { code: 'denied', message: 'Alpha Session denied' } }));
      return true;
    });
    sessions.applySnapshotUpsert({ id: 'beta-session', name: 'Beta Session' }, 'agent-b');
    await creationsStore.selectGalaxyAgent('agent-a');
    const wrapper = render(CosmosGalaxyOverlay, { props: { visible: true, agents } });
    Object.assign(creationsStore.igniteDraft, { title: 'Alpha draft', open: true });
    const submit = wrapper.vm.submitIgnite();
    expect(await sessionStarted.promise).toMatchObject({ agentId: 'agent-a' });
    expect(creationsStore.igniteDraft.submitting).toBe(true);
    await creationsStore.selectGalaxyAgent('agent-b');
    await Vue.nextTick();
    expect(creationsStore.igniteDraft.submitting).toBe(false);
    creationsStore.igniteDraft.error = 'Beta validation error';
    const [, project, sessionMode] = wrapper.findAllComponents({ name: 'ModernSelect' });
    project.vm.$emit('update:modelValue', '__new__');
    await Vue.nextTick();
    await wrapper.get('.creation-ignite-inline-input').setValue('Beta project name');
    sessionMode.vm.$emit('update:modelValue', 'existing');
    await Vue.nextTick();
    const sessionPicker = () => wrapper.findAllComponents({ name: 'ModernSelect' })[3];
    sessionPicker().vm.$emit('update:modelValue', 'beta-session');
    await Vue.nextTick();
    receipt.resolve();
    await submit;
    await flushPromises();
    expect(wrapper.get('.creation-ignite-error').text()).toBe('Beta validation error');
    expect(project.props('modelValue')).toBe('__new__');
    expect(wrapper.get('.creation-ignite-inline-input').element.value).toBe('Beta project name');
    expect(sessionMode.props('modelValue')).toBe('existing');
    expect(sessionPicker().props('modelValue')).toBe('beta-session');
    expect(wrapper.emitted('open-creation')).toBeUndefined();
  });

  it('R9-F1: refreshes cached Creation detail and opens the Session linked by another browser', async () => {
    await registerBrowserStores();
    const { creationDetailKey } = await import('../../web/stores/creations.js');
    const { default: CosmosPage } = await import('../../web/components/cosmos/CosmosPage.js');
    const agentId = 'agent-a';
    chatStore.agents = [{ id: agentId, name: 'Alpha', online: true, capabilities: ['creations', 'creation_workbench_files'] }];
    const { creation } = await creationsStore.createCreation(agentId, { title: 'Unlinked Atlas' });
    await creationsStore.selectGalaxyAgent(agentId);
    expect(creationsStore.activeCreation).toBeNull();
    const detail = creationsStore.detailsByKey[creationDetailKey(agentId, creation.id)];
    const stale = { ...detail.creation, sessionId: null, rootDir: null, detailOnly: 'preserved' };
    detail.creation = stale;
    const linked = { id: creation.id, title: 'Linked Atlas', status: 'active', projectId: 'linked-project',
      sessionId: 'linked-by-other-browser', rootDir: '/workspace/linked' };
    const request = creationsStore.request.bind(creationsStore);
    const requests = vi.spyOn(creationsStore, 'request').mockImplementation((target, action, payload) => (
      action === 'list_creations' ? Promise.resolve({ creations: [linked] }) : request(target, action, payload)
    ));
    await creationsStore.reconcileAfterReconnect(agentId);
    expect(detail.creation).toMatchObject({ ...linked, detailOnly: 'preserved' });

    // Also cover Galaxy's read precedence independently of cache reconciliation.
    detail.creation = stale;
    chatStore.connectionState = 'connected';
    const send = interceptSocket(chatStore, request => {
      if (request.type === 'yeaft_list_sessions') return sessionAck(chatStore, request, 'list', { ok: false, error: { code: 'timeout' } });
    });
    const resolve = vi.spyOn(creationsStore, 'resolveCreationSession');
    const createSession = vi.spyOn(chatStore, 'createYeaftSession').mockRejectedValue(new Error('Unexpected Session creation'));
    vi.spyOn(globalThis, 'requestAnimationFrame').mockReturnValue(1);
    const wrapper = render(CosmosPage, { stubs: {
      CosmosQuickComposer: true, CosmosConversationDrawer: true, CosmosGalaxyOverlay: true,
      SettingsPanel: true, AgentSettingsPanel: true, SessionSettingsModal: true,
    } });
    wrapper.vm.currentBand = 'galaxy';
    await Vue.nextTick();
    await wrapper.vm.openGalaxyCreation({ agentId, creationId: creation.id });
    expect(wrapper.vm.drawerOpen).toBe(true);
    expect(chatStore.yeaftActiveSessionFilter).toBe(linked.sessionId);
    expect(creationsStore.pendingWorkbenchTarget).toMatchObject({ agentId, creationId: creation.id,
      sessionId: linked.sessionId, rootDir: linked.rootDir });
    expect(resolve).toHaveBeenCalledExactlyOnceWith(agentId, expect.objectContaining(linked), { createIfMissing: true });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'yeaft_list_sessions', agentId }));
    expect(createSession).not.toHaveBeenCalled();
    expect(requests.mock.calls.map(([, action]) => action)).not.toContain('update_creation');
  });

  it.each(['Agent list', 'local Agent snapshot', 'Agent deletion receipt', 'R11-F1: Agent deletion receipt and stale catalog'])('Galaxy replaces a confirmed-deleted Session (%s)', async source => {
    const { sessions } = await registerBrowserStores();
    const { default: CosmosPage } = await import('../../web/components/cosmos/CosmosPage.js');
    const agentId = 'agent-a';
    const deletedId = 'deleted-session';
    const replacementId = 'live-replacement';
    chatStore.agents = [{ id: agentId, name: 'Alpha', online: true, capabilities: ['creations', 'creation_workbench_files'] }];
    chatStore.connectionState = 'connected';
    const creation = serviceA.store.createCreation({ title: 'Recover Atlas', initializeFolder: true, sessionId: deletedId });
    await creationsStore.selectGalaxyAgent(agentId);
    sessions.applySnapshotUpsert({ id: deletedId, workDir: creation.rootDir }, 'agent-b');
    if (source === 'local Agent snapshot') sessions.applySnapshot([], agentId, { authoritative: true });
    const hasDeletionReceipt = source.includes('Agent deletion receipt');
    if (hasDeletionReceipt) sessions.applyCrudResult({ ok: true, op: 'delete', sessionId: deletedId }, agentId);
    if (source.includes('stale catalog')) {
      chatStore.applySessionCatalogSnapshot([{
        catalogKey: `yeaft:${agentId}:${deletedId}`, runtimeProvider: 'yeaft',
        routeRef: { runtimeProvider: 'yeaft', agentId, sessionId: deletedId },
      }]);
      expect(chatStore.hasKnownYeaftSession(deletedId, agentId)).toBe(true);
    }
    let replacement;
    const crud = vi.spyOn(chatStore, 'sessionCrudRequest');
    interceptSocket(chatStore, request => {
      if (request.type === 'yeaft_list_sessions') return sessionAck(chatStore, request, 'list', replacement || source === 'Agent list'
        ? { sessions: replacement ? [replacement] : [] } : { ok: false, error: { code: 'timeout' } });
      if (request.type === 'yeaft_create_session') {
        replacement = { id: replacementId, workDir: creation.rootDir };
        return sessionAck(chatStore, request, 'create', { session: replacement });
      }
    });
    const resolve = vi.spyOn(creationsStore, 'resolveCreationSession');
    const createSession = vi.spyOn(chatStore, 'createYeaftSession');
    const update = vi.spyOn(creationsStore, 'updateCreation');
    vi.spyOn(globalThis, 'requestAnimationFrame').mockReturnValue(1);
    const wrapper = render(CosmosPage, { stubs: {
      CosmosQuickComposer: true, CosmosConversationDrawer: true, CosmosGalaxyOverlay: true,
      SettingsPanel: true, AgentSettingsPanel: true, SessionSettingsModal: true,
    } });
    wrapper.vm.currentBand = 'galaxy';
    await Vue.nextTick();
    await wrapper.vm.openGalaxyCreation({ agentId, creationId: creation.id });
    expect(resolve).toHaveBeenCalledExactlyOnceWith(agentId, expect.objectContaining({
      id: creation.id, sessionId: deletedId, rootDir: creation.rootDir,
    }), { createIfMissing: true });
    const probe = ['list', {}, { agentId, suppressAutoSelect: true }];
    if (hasDeletionReceipt) expect(crud).not.toHaveBeenCalledWith(...probe);
    else expect(crud).toHaveBeenCalledWith(...probe);
    expect(createSession).toHaveBeenCalledExactlyOnceWith({ agentId, displayName: creation.title, workDir: creation.rootDir });
    expect(update).toHaveBeenCalledExactlyOnceWith(agentId, creation.id, { sessionId: replacementId, expectedSessionId: deletedId });
    expect(serviceA.store.getCreation(creation.id).sessionId).toBe(replacementId);
    expect(wrapper.vm.drawerOpen).toBe(true);
    expect(chatStore.yeaftActiveSessionFilter).toBe(replacementId);
    expect(creationsStore.pendingWorkbenchTarget).toMatchObject({ agentId, creationId: creation.id,
      sessionId: replacementId, rootDir: creation.rootDir });
  });

  it('R11-F2: an empty Server replay and a real list timeout do not invalidate the recorded Session', async () => {
    const { sessions } = await registerBrowserStores();
    const agentId = 'agent-a';
    const creation = serviceA.store.createCreation({ title: 'Atlas', initializeFolder: true, sessionId: 'recorded-session' });
    chatStore.connectionState = 'connected';
    chatStore.yeaftSessionInventoryCompleteSupported = true;
    chatStore.yeaftSessionHydrateRequestId = 'shadow-replay';
    chatStore.handleMessage({ type: 'yeaft_session_hydrate', agentId, requestId: 'shadow-replay', sessions: [] });
    chatStore.handleMessage({ type: 'yeaft_session_hydrate_complete', requestId: 'shadow-replay', ok: true });
    expect(sessions.hasLoadedSnapshot).toBe(true);
    expect(sessions.sessionById(creation.sessionId, agentId)).toBeNull();
    const createSession = vi.spyOn(chatStore, 'createYeaftSession').mockRejectedValue(new Error('Unexpected duplicate Session'));
    vi.useFakeTimers();
    try {
      const resolution = creationsStore.resolveCreationSession(agentId, creation);
      expect(chatStore.sendWsMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'yeaft_list_sessions', agentId }));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await resolution).toMatchObject({ sessionId: creation.sessionId });
      expect(createSession).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('R11-F3: a Classic open with no selection survives its own live list response', async () => {
    const { sessions } = await registerBrowserStores();
    const agentId = 'agent-a';
    const creation = serviceA.store.createCreation({ title: 'Atlas', initializeFolder: true, sessionId: 'target-session' });
    chatStore.agents = [{ id: agentId, online: true }];
    chatStore.connectionState = 'connected';
    chatStore.currentAgent = agentId;
    chatStore.currentView = 'yeaft';
    chatStore.uiMode = 'classic';
    chatStore.yeaftActiveSessionFilter = null;
    expect(sessions.activeSessionKey).toBeNull();
    const crud = vi.spyOn(chatStore, 'sessionCrudRequest');
    const replacement = { id: 'replacement', workDir: creation.rootDir };
    let created = false;
    const send = interceptSocket(chatStore, request => {
      if (request.type === 'yeaft_list_sessions') {
        return sessionAck(chatStore, request, 'list', { sessions: [{ id: 'other-session' }, ...(created ? [replacement] : [])] });
      }
      if (request.type === 'yeaft_create_session') {
        expect(sessions.sessionById('other-session', agentId)).not.toBeNull();
        expect(sessions.activeSessionKey).toBeNull();
        expect(chatStore.yeaftActiveSessionFilter).toBeNull();
        created = true;
        return sessionAck(chatStore, request, 'create', { session: replacement });
      }
    });
    const opened = await creationsStore.openCreationWorkspace({ agentId, creationId: creation.id });
    expect(crud).toHaveBeenCalledWith('list', {}, { agentId, suppressAutoSelect: true });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'yeaft_create_session', agentId }));
    expect(opened).toMatchObject({ creation: { id: creation.id }, sessionId: 'replacement' });
    expect(chatStore.yeaftActiveSessionFilter).toBe('replacement');
    expect(chatStore.workbenchExpanded).toBe(true);
    expect(creationsStore.pendingWorkbenchTarget).toMatchObject({ agentId, creationId: creation.id, sessionId: 'replacement' });
  });

  it.each(['list probe', 'Session creation'])('R11-F4: adopts a competing relink during %s without overwriting it', async phase => {
    const { sessions } = await registerBrowserStores();
    const agentId = 'agent-a';
    const creation = serviceA.store.createCreation({ title: 'Atlas', initializeFolder: true, sessionId: 'deleted-link' });
    chatStore.connectionState = 'connected';
    const list = deferred();
    const create = deferred();
    const send = interceptSocket(chatStore, request => {
      if (request.type === 'yeaft_list_sessions') {
        list.resolve(request);
        return true;
      }
      if (request.type === 'yeaft_create_session') {
        create.resolve(request);
        return true;
      }
      if (request.type === 'yeaft_delete_session') return sessionAck(chatStore, request, 'delete', { sessionId: request.sessionId });
    });
    const update = vi.spyOn(creationsStore, 'updateCreation');
    const resolution = creationsStore.resolveCreationSession(agentId, creation);
    const listRequest = await list.promise;
    const relink = () => serviceA.request({ op: 'update_creation', payload: {
      creationId: creation.id, patch: { sessionId: 'winner', expectedSessionId: creation.sessionId },
    } });
    if (phase === 'list probe') {
      await relink(); // Real service publishes creation_upserted to the local summary cache.
      sessionAck(chatStore, listRequest, 'list', { sessions: [{ id: 'winner' }] });
    } else {
      sessionAck(chatStore, listRequest, 'list', { sessions: [] });
      const createRequest = await create.promise;
      await relink();
      sessions.applySnapshotUpsert({ id: 'winner' }, agentId);
      sessionAck(chatStore, createRequest, 'create', { session: { id: 'orphan' } });
    }
    expect(await resolution).toMatchObject({ creation: { id: creation.id, sessionId: 'winner' }, sessionId: 'winner' });
    expect(serviceA.store.getCreation(creation.id).sessionId).toBe('winner');
    if (phase === 'list probe') {
      expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'yeaft_create_session' }));
      expect(update).not.toHaveBeenCalled();
    } else {
      expect(update).toHaveBeenCalledExactlyOnceWith(agentId, creation.id, { sessionId: 'orphan', expectedSessionId: creation.sessionId });
      // Never unconditionally hard-delete a broadcast Session that another tab may already be using.
      expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'yeaft_delete_session' }));
      expect(sessions.sessionById('winner', agentId)).not.toBeNull();
      expect(sessions.sessionById('orphan', agentId)).not.toBeNull();
    }
  });

  it('R12-F1: clears a stale deletion receipt on live authoritative Agent list after reconnect, but not on Server shadow replay', async () => {
    const { sessions } = await registerBrowserStores();
    const agentId = 'agent-a';
    const sessionId = 'restored-session';
    const creation = serviceA.store.createCreation({ title: 'Restored Atlas', initializeFolder: true, sessionId });
    chatStore.agents = [{ id: agentId, online: true }];
    chatStore.connectionState = 'connected';
    // Browser saw an archive/delete receipt before disconnecting.
    sessions.applyCrudResult({ ok: true, op: 'archive', sessionId }, agentId);
    expect(sessions.isConfirmedDeletedSession(agentId, sessionId)).toBe(true);
    // Reconnect shadow hydrate replay must NOT clear the deletion receipt.
    sessions.beginInventoryCommit();
    sessions.applySnapshot([{ id: sessionId, workDir: creation.rootDir }], agentId, { authoritative: false });
    expect(sessions.isConfirmedDeletedSession(agentId, sessionId)).toBe(true);
    // Live authoritative Agent list containing the restored Session clears the stale receipt.
    chatStore.handleMessage({
      type: 'yeaft_output',
      agentId,
      event: { type: 'session_list_updated', sessions: [{ id: sessionId, workDir: creation.rootDir }] },
    });
    expect(sessions.isConfirmedDeletedSession(agentId, sessionId)).toBe(false);
    const send = interceptSocket(chatStore, () => undefined);
    const resolved = await creationsStore.resolveCreationSession(agentId, creation);
    expect(resolved).toMatchObject({ creation: { id: creation.id }, sessionId });
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'yeaft_create_session' }));
  });

  it('R12-F2: keeps Classic open alive when session_list_updated arrives after replacement create while link write is pending', async () => {
    const { sessions } = await registerBrowserStores();
    const agentId = 'agent-a';
    const creation = serviceA.store.createCreation({ title: 'Atlas', initializeFolder: true, sessionId: 'missing-session' });
    chatStore.agents = [{ id: agentId, online: true }];
    chatStore.connectionState = 'connected';
    chatStore.currentAgent = agentId;
    chatStore.currentView = 'yeaft';
    chatStore.uiMode = 'classic';
    chatStore.yeaftActiveSessionFilter = null;
    const replacement = { id: 'replacement-2', workDir: creation.rootDir };
    let created = false;
    const linkHeld = deferred();
    const linkStarted = deferred();
    interceptSocket(chatStore, request => {
      if (request.type === 'yeaft_list_sessions') {
        return sessionAck(chatStore, request, 'list', { sessions: [{ id: 'other-session' }, ...(created ? [replacement] : [])] });
      }
      if (request.type === 'yeaft_create_session') {
        created = true;
        sessionAck(chatStore, request, 'create', { session: replacement });
        // Real Agent broadcasts a full live session_list_updated right after create ACK.
        chatStore.handleMessage({
          type: 'yeaft_output',
          agentId,
          event: { type: 'session_list_updated', sessions: [{ id: 'other-session' }, replacement] },
        });
        return true;
      }
      if (request.type === 'creation_request' && request.op === 'update_creation') {
        linkStarted.resolve(request);
        void linkHeld.promise.then(async () => {
          const data = await serviceA.request({ op: request.op, payload: request.payload });
          creationsStore.handleCreationResponse({ ...request, type: 'creation_response', ok: true, data });
        });
        return true;
      }
    });
    const openPromise = creationsStore.openCreationWorkspace({ agentId, creationId: creation.id });
    await linkStarted.promise;
    // Inventory broadcast must not have auto-selected another Session or canceled the open.
    expect(sessions.activeSessionKey).toBeNull();
    expect(chatStore.yeaftActiveSessionFilter).toBeNull();
    linkHeld.resolve();
    const opened = await openPromise;
    expect(opened).toMatchObject({ creation: { id: creation.id }, sessionId: 'replacement-2' });
    expect(chatStore.yeaftActiveSessionFilter).toBe('replacement-2');
    expect(chatStore.workbenchExpanded).toBe(true);
    expect(sessions.suppressAutoSelectDepth).toBe(0);
  });

  it('R13-F1: adopts a live Session restored by snapshot while get_creation is pending instead of replacing it', async () => {
    const { sessions } = await registerBrowserStores();
    const agentId = 'agent-a';
    const sessionId = 'restored-during-get';
    const creation = serviceA.store.createCreation({ title: 'Restored Mid-Get', initializeFolder: true, sessionId });
    chatStore.agents = [{ id: agentId, online: true }];
    chatStore.connectionState = 'connected';
    // Browser still holds an old deletion receipt when resolution begins.
    sessions.applyCrudResult({ ok: true, op: 'archive', sessionId }, agentId);
    expect(sessions.isConfirmedDeletedSession(agentId, sessionId)).toBe(true);
    const getHeld = deferred();
    const getStarted = deferred();
    const send = interceptSocket(chatStore, request => {
      if (request.type === 'creation_request' && request.op === 'get_creation') {
        getStarted.resolve(request);
        void getHeld.promise.then(async () => {
          const data = await serviceA.request({ op: request.op, payload: request.payload });
          creationsStore.handleCreationResponse({ ...request, type: 'creation_response', ok: true, data });
        });
        return true;
      }
    });
    const resolution = creationsStore.resolveCreationSession(agentId, creation);
    await getStarted.promise;
    // Live authoritative Agent snapshot restores the original Session before get_creation returns.
    chatStore.handleMessage({
      type: 'yeaft_output',
      agentId,
      event: { type: 'session_list_updated', sessions: [{ id: sessionId, workDir: creation.rootDir }] },
    });
    expect(sessions.isConfirmedDeletedSession(agentId, sessionId)).toBe(false);
    getHeld.resolve();
    const resolved = await resolution;
    expect(resolved).toMatchObject({ creation: { id: creation.id }, sessionId });
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'yeaft_create_session' }));
    expect(serviceA.store.getCreation(creation.id).sessionId).toBe(sessionId);
  });

  it('R13-F2: restores the current exact Session if reconnect inventory commits during a failed or canceled open', async () => {
    const { sessions } = await registerBrowserStores();
    const agentId = 'agent-a';
    const currentSessionId = 'current-session';
    sessions.applySnapshot([{ id: currentSessionId, workDir: '/repo/current' }], agentId, { authoritative: true });
    sessions.setActive(currentSessionId, agentId);
    chatStore.agents = [{ id: agentId, online: true }];
    chatStore.connectionState = 'connected';
    chatStore.currentAgent = agentId;
    chatStore.currentView = 'yeaft';
    chatStore.uiMode = 'classic';
    chatStore.yeaftActiveSessionFilter = currentSessionId;
    const creation = serviceA.store.createCreation({ title: 'Failing Open', initializeFolder: true, sessionId: 'missing-session' });
    const listHeld = deferred();
    const listStarted = deferred();
    interceptSocket(chatStore, request => {
      if (request.type === 'yeaft_list_sessions') {
        listStarted.resolve(request);
        return true;
      }
      if (request.type === 'yeaft_create_session') {
        return sessionAck(chatStore, request, 'create', { ok: false, error: { code: 'denied', message: 'Create failed' } });
      }
    });
    const openPromise = creationsStore.openCreationWorkspace({ agentId, creationId: creation.id });
    const listReq = await listStarted.promise;
    // Reconnect inventory commit clears activeSessionKey, remembers currentSessionId, and imports it.
    sessions.beginInventoryCommit(currentSessionId, agentId);
    expect(sessions.activeSessionKey).toBeNull();
    sessions.applySnapshot([{ id: currentSessionId, workDir: '/repo/current' }], agentId, { authoritative: true });
    // Exact current Session is restored immediately without triggering fallback route change.
    expect(sessions.activeSessionId).toBe(currentSessionId);
    expect(sessions.activeSessionKey).toBeTruthy();
    // Now cancel the open without sending any further snapshot (and let the recovery settle cleanly).
    creationsStore.cancelPendingWorkspaceOpen();
    sessionAck(chatStore, listReq, 'list', { ok: false, error: { code: 'timeout' } });
    listHeld.resolve();
    expect(await openPromise).toBeNull();
    expect(sessions.suppressAutoSelectDepth).toBe(0);
    expect(sessions.activeSessionId).toBe(currentSessionId);
    expect(sessions.activeSessionKey).toBeTruthy();
    expect(chatStore.yeaftActiveSessionFilter).toBe(currentSessionId);
  });

  it('R14-F1: adopts a live Session buffered during inventory hydration before get_creation returns without creating a replacement', async () => {
    const { sessions } = await registerBrowserStores();
    const agentId = 'agent-a';
    const sessionId = 'restored-while-buffered';
    const creation = serviceA.store.createCreation({ title: 'Buffered Restore', initializeFolder: true, sessionId });
    chatStore.agents = [{ id: agentId, online: true }];
    chatStore.connectionState = 'connected';
    sessions.applyCrudResult({ ok: true, op: 'archive', sessionId }, agentId);
    expect(sessions.isConfirmedDeletedSession(agentId, sessionId)).toBe(true);
    // Simulate active inventory hydration buffering live session_list_updated frames.
    chatStore.yeaftSessionHydrateRequestId = 'hyd-1';
    chatStore.yeaftSessionInventoryCompleteSupported = true;
    chatStore.yeaftSessionHydrateSlices = [];
    const getHeld = deferred();
    const getStarted = deferred();
    const send = interceptSocket(chatStore, request => {
      if (request.type === 'creation_request' && request.op === 'get_creation') {
        getStarted.resolve(request);
        void getHeld.promise.then(async () => {
          const data = await serviceA.request({ op: request.op, payload: request.payload });
          creationsStore.handleCreationResponse({ ...request, type: 'creation_response', ok: true, data });
        });
        return true;
      }
    });
    const resolution = creationsStore.resolveCreationSession(agentId, creation);
    await getStarted.promise;
    // Live authoritative session_list_updated arrives while hydration is still open (buffered!).
    chatStore.handleMessage({
      type: 'yeaft_output',
      agentId,
      event: { type: 'session_list_updated', sessions: [{ id: sessionId, workDir: creation.rootDir }] },
    });
    // get_creation returns BEFORE yeaft_session_hydrate_complete arrives.
    getHeld.resolve();
    const resolved = await resolution;
    expect(resolved).toMatchObject({ creation: { id: creation.id }, sessionId });
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'yeaft_create_session' }));
    // Subsequent hydration completion commits the buffered live slice cleanly.
    chatStore.handleMessage({ type: 'yeaft_session_hydrate_complete', requestId: 'hyd-1' });
    expect(sessions.isConfirmedDeletedSession(agentId, sessionId)).toBe(false);
    expect(sessions.sessionById(sessionId, agentId)).not.toBeNull();
  });

  it('R14-F2: a persisted localStorage last-viewed Session returning during inventory commit does not preempt an explicit Creation open', async () => {
    const { sessions } = await registerBrowserStores();
    const { LAST_VIEWED_YEAFT_SESSION_KEY, yeaftSessionIdentityKey } = await import('../../web/stores/helpers/yeaft-session-identity.js');
    const agentId = 'agent-a';
    const savedId = 'offline-saved-session';
    const targetId = 'creation-target-session';
    // Persist saved preference in localStorage while no Session is currently active.
    localStorage.setItem(LAST_VIEWED_YEAFT_SESSION_KEY, yeaftSessionIdentityKey(agentId, savedId));
    try {
      const creation = serviceA.store.createCreation({ title: 'Explicit Open', initializeFolder: true, sessionId: targetId });
      chatStore.agents = [{ id: agentId, online: true }];
      chatStore.connectionState = 'connected';
      chatStore.currentAgent = agentId;
      chatStore.currentView = 'yeaft';
      chatStore.uiMode = 'classic';
      chatStore.yeaftActiveSessionFilter = null;
      expect(sessions.activeSessionKey).toBeNull();
      const listStarted = deferred();
      interceptSocket(chatStore, request => {
        if (request.type === 'yeaft_list_sessions') {
          listStarted.resolve(request);
          return true;
        }
      });
      const openPromise = creationsStore.openCreationWorkspace({ agentId, creationId: creation.id });
      const listReq = await listStarted.promise;
      // Inventory commit arrives with the previously offline saved-fallback Session.
      const preferred = sessions.preferredInventoryIdentity();
      expect(preferred).toEqual({ agentId, sessionId: savedId, fromSavedFallback: true });
      sessions.beginInventoryCommit(preferred.sessionId, preferred.agentId, { fromSavedFallback: preferred.fromSavedFallback });
      sessions.applySnapshot([
        { id: savedId, workDir: '/repo/saved' },
        { id: targetId, workDir: creation.rootDir },
      ], agentId, { authoritative: true });
      // Saved localStorage preference MUST NOT preempt the route or cancel the explicit open.
      expect(sessions.activeSessionKey).toBeNull();
      expect(chatStore.yeaftActiveSessionFilter).toBeNull();
      sessionAck(chatStore, listReq, 'list', {
        sessions: [
          { id: savedId, workDir: '/repo/saved' },
          { id: targetId, workDir: creation.rootDir },
        ],
      });
      const opened = await openPromise;
      expect(opened).toMatchObject({ creation: { id: creation.id }, sessionId: targetId });
      expect(chatStore.yeaftActiveSessionFilter).toBe(targetId);
      expect(chatStore.workbenchExpanded).toBe(true);
      expect(sessions.suppressAutoSelectDepth).toBe(0);
    } finally {
      localStorage.removeItem(LAST_VIEWED_YEAFT_SESSION_KEY);
    }
  });

  it('R15-F1: archiving the saved Session after hydration completes does not cancel a pending Classic Creation open', async () => {
    const { sessions } = await registerBrowserStores();
    const { LAST_VIEWED_YEAFT_SESSION_KEY, yeaftSessionIdentityKey } = await import('../../web/stores/helpers/yeaft-session-identity.js');
    const agentId = 'agent-a';
    const savedId = 'saved-to-archive';
    const otherId = 'unrelated-other-session';
    const targetId = 'creation-target-session';
    localStorage.setItem(LAST_VIEWED_YEAFT_SESSION_KEY, yeaftSessionIdentityKey(agentId, savedId));
    try {
      const creation = serviceA.store.createCreation({ title: 'Archive Safe Open', initializeFolder: true, sessionId: targetId });
      chatStore.agents = [{ id: agentId, online: true }];
      chatStore.connectionState = 'connected';
      chatStore.currentAgent = agentId;
      chatStore.currentView = 'yeaft';
      chatStore.uiMode = 'classic';
      chatStore.yeaftActiveSessionFilter = null;
      chatStore.yeaftSessionHydrateRequestId = 'hyd-r15';
      chatStore.yeaftSessionInventoryCompleteSupported = true;
      chatStore.yeaftSessionHydrateSlices = [
        {
          agentId,
          live: false,
          sessions: [
            { id: savedId, workDir: '/repo/saved' },
            { id: otherId, workDir: '/repo/other' },
          ],
        },
      ];
      const listStarted = deferred();
      interceptSocket(chatStore, request => {
        if (request.type === 'yeaft_list_sessions') {
          listStarted.resolve(request);
          return true;
        }
      });
      const openPromise = creationsStore.openCreationWorkspace({ agentId, creationId: creation.id });
      const listReq = await listStarted.promise;
      // Real hydration-complete frame commits savedId + otherId + targetId while open is pending.
      chatStore.handleMessage({ type: 'yeaft_session_hydrate_complete', requestId: 'hyd-r15' });
      expect(sessions.activeSessionKey).toBeNull();
      // Another tab archives the saved Session while the Creation open is still awaiting listReq.
      chatStore.handleMessage({
        type: 'yeaft_output',
        agentId,
        event: { type: 'yeaft_session_crud_result', ok: true, op: 'archive', sessionId: savedId },
      });
      // Archive receipt MUST NOT auto-select otherId or cancel the pending Creation open.
      expect(sessions.activeSessionKey).toBeNull();
      expect(chatStore.yeaftActiveSessionFilter).toBeNull();
      sessionAck(chatStore, listReq, 'list', {
        sessions: [
          { id: otherId, workDir: '/repo/other' },
          { id: targetId, workDir: creation.rootDir },
        ],
      });
      const opened = await openPromise;
      expect(opened).toMatchObject({ creation: { id: creation.id }, sessionId: targetId });
      expect(chatStore.yeaftActiveSessionFilter).toBe(targetId);
      expect(chatStore.workbenchExpanded).toBe(true);
      expect(sessions.suppressAutoSelectDepth).toBe(0);
    } finally {
      localStorage.removeItem(LAST_VIEWED_YEAFT_SESSION_KEY);
    }
  });

  it('R15-F2: a failed Creation open reconciles an available saved Session immediately without waiting for another snapshot', async () => {
    const { sessions } = await registerBrowserStores();
    const { LAST_VIEWED_YEAFT_SESSION_KEY, yeaftSessionIdentityKey } = await import('../../web/stores/helpers/yeaft-session-identity.js');
    const agentId = 'agent-a';
    const savedId = 'available-saved-session';
    localStorage.setItem(LAST_VIEWED_YEAFT_SESSION_KEY, yeaftSessionIdentityKey(agentId, savedId));
    try {
      const creation = serviceA.store.createCreation({ title: 'Failing Open', initializeFolder: true, sessionId: 'deleted-session' });
      chatStore.agents = [{ id: agentId, online: true }];
      chatStore.connectionState = 'connected';
      chatStore.currentAgent = agentId;
      chatStore.currentView = 'yeaft';
      chatStore.uiMode = 'classic';
      chatStore.yeaftActiveSessionFilter = null;
      const listStarted = deferred();
      interceptSocket(chatStore, request => {
        if (request.type === 'yeaft_list_sessions') {
          listStarted.resolve(request);
          return true;
        }
        if (request.type === 'yeaft_create_session') {
          return sessionAck(chatStore, request, 'create', { ok: false, error: { code: 'denied', message: 'Cannot create replacement' } });
        }
      });
      const openPromise = creationsStore.openCreationWorkspace({ agentId, creationId: creation.id });
      const listReq = await listStarted.promise;
      // Saved Session arrives via inventory commit while suppressed.
      const preferred = sessions.preferredInventoryIdentity();
      sessions.beginInventoryCommit(preferred.sessionId, preferred.agentId, { fromSavedFallback: preferred.fromSavedFallback });
      sessions.applySnapshot([{ id: savedId, workDir: '/repo/saved' }], agentId, { authoritative: true });
      expect(sessions.activeSessionKey).toBeNull();
      // List confirms deleted-session is absent -> create_session fails -> open fails!
      sessionAck(chatStore, listReq, 'list', { sessions: [{ id: savedId, workDir: '/repo/saved' }] });
      await expect(openPromise).rejects.toThrow(/Cannot create replacement/);
      // No later snapshot is sent; savedId must immediately become active and not show "unavailable".
      expect(sessions.suppressAutoSelectDepth).toBe(0);
      expect(sessions.activeSessionId).toBe(savedId);
      expect(sessions.activeSessionKey).toBeTruthy();
      expect(sessions.waitingForLastViewedSession).toBe(false);
    } finally {
      localStorage.removeItem(LAST_VIEWED_YEAFT_SESSION_KEY);
    }
  });

  it('R16-F1: archiving the currently active Session during suppression reconciles to a remaining Session when the open fails', async () => {
    const { sessions } = await registerBrowserStores();
    const agentId = 'agent-a';
    const activeId = 'active-to-archive';
    const fallbackId = 'remaining-session';
    sessions.applySnapshot([
      { id: activeId, workDir: '/repo/active' },
      { id: fallbackId, workDir: '/repo/fallback' },
    ], agentId, { authoritative: true });
    sessions.setActive(activeId, agentId);
    chatStore.agents = [{ id: agentId, online: true }];
    chatStore.connectionState = 'connected';
    chatStore.currentAgent = agentId;
    chatStore.currentView = 'yeaft';
    chatStore.uiMode = 'classic';
    chatStore.yeaftActiveSessionFilter = activeId;
    const creation = serviceA.store.createCreation({ title: 'Failing Open', initializeFolder: true, sessionId: 'missing-session' });
    const listStarted = deferred();
    interceptSocket(chatStore, request => {
      if (request.type === 'yeaft_list_sessions') {
        listStarted.resolve(request);
        return true;
      }
      if (request.type === 'yeaft_create_session') {
        return sessionAck(chatStore, request, 'create', { ok: false, error: { code: 'denied', message: 'Create failed' } });
      }
    });
    const openPromise = creationsStore.openCreationWorkspace({ agentId, creationId: creation.id });
    const listReq = await listStarted.promise;
    // Active Session is archived while Creation open is pending.
    sessions.applyCrudResult({ ok: true, op: 'archive', sessionId: activeId }, agentId);
    // Row is removed, but suppression prevents switching route while open is pending.
    expect(sessions.activeSession).toBeNull();
    expect(chatStore.yeaftActiveSessionFilter).toBe(activeId);
    // Open fails -> suppression ends -> must reconcile off the dangling archived key to fallbackId.
    sessionAck(chatStore, listReq, 'list', { sessions: [{ id: fallbackId, workDir: '/repo/fallback' }] });
    await expect(openPromise).rejects.toThrow(/Create failed/);
    expect(sessions.suppressAutoSelectDepth).toBe(0);
    expect(sessions.activeSessionId).toBe(fallbackId);
    expect(sessions.activeSession?.id).toBe(fallbackId);
  });

  it('R16-F2: a second-Agent roster delta for a provisional retired bare Session does not cancel a pending Classic open', async () => {
    const { sessions } = await registerBrowserStores();
    const { LAST_VIEWED_YEAFT_SESSION_KEY } = await import('../../web/stores/helpers/yeaft-session-identity.js');
    const agentA = 'agent-a';
    const agentB = 'agent-b';
    const bareId = 'shared-bare-id';
    const targetId = 'creation-target';
    localStorage.setItem(LAST_VIEWED_YEAFT_SESSION_KEY, bareId);
    try {
      // Only Agent A has bareId initially, so retired-bare provisionally selects Agent A's row.
      sessions.applySnapshot([{ id: bareId, workDir: '/repo/a' }], agentA, { authoritative: true });
      expect(sessions.activeSessionId).toBe(bareId);
      expect(sessions._retiredBareActiveSessionId).toBe(bareId);
      const creation = serviceA.store.createCreation({ title: 'Bare Safe Open', initializeFolder: true, sessionId: targetId });
      chatStore.agents = [{ id: agentA, online: true }, { id: agentB, online: true }];
      chatStore.connectionState = 'connected';
      chatStore.currentAgent = agentA;
      chatStore.currentView = 'yeaft';
      chatStore.uiMode = 'classic';
      chatStore.yeaftActiveSessionFilter = bareId;
      const listStarted = deferred();
      interceptSocket(chatStore, request => {
        if (request.type === 'yeaft_list_sessions') {
          listStarted.resolve(request);
          return true;
        }
      });
      const openPromise = creationsStore.openCreationWorkspace({ agentId: agentA, creationId: creation.id });
      const listReq = await listStarted.promise;
      // Agent B publishes a roster delta with the same bareId while open is pending.
      sessions.applyRosterChange({ sessionId: bareId, name: 'Duplicate Bare', roster: [] }, agentB);
      // Suppression prevents retired-bare ambiguity from clearing the active filter and canceling open.
      expect(chatStore.yeaftActiveSessionFilter).toBe(bareId);
      sessionAck(chatStore, listReq, 'list', {
        sessions: [
          { id: bareId, workDir: '/repo/a' },
          { id: targetId, workDir: creation.rootDir },
        ],
      });
      const opened = await openPromise;
      expect(opened).toMatchObject({ creation: { id: creation.id }, sessionId: targetId });
      expect(chatStore.yeaftActiveSessionFilter).toBe(targetId);
      expect(sessions._retiredBareActiveSessionId).toBeNull();
    } finally {
      localStorage.removeItem(LAST_VIEWED_YEAFT_SESSION_KEY);
    }
  });

  it('R16-F3: hydration completing after a failed Agent A open still restores Agent B saved Session', async () => {
    const { sessions } = await registerBrowserStores();
    const { LAST_VIEWED_YEAFT_SESSION_KEY, yeaftSessionIdentityKey } = await import('../../web/stores/helpers/yeaft-session-identity.js');
    const agentA = 'agent-a';
    const agentB = 'agent-b';
    const savedB = 'saved-on-agent-b';
    localStorage.setItem(LAST_VIEWED_YEAFT_SESSION_KEY, yeaftSessionIdentityKey(agentB, savedB));
    try {
      const creation = serviceA.store.createCreation({ title: 'Agent A Failing Open', initializeFolder: true, sessionId: 'missing-a' });
      chatStore.agents = [{ id: agentA, online: true }, { id: agentB, online: true }];
      chatStore.connectionState = 'connected';
      chatStore.currentAgent = agentA;
      chatStore.currentView = 'yeaft';
      chatStore.uiMode = 'classic';
      chatStore.yeaftActiveSessionFilter = null;
      chatStore.yeaftSessionHydrateRequestId = 'hyd-r16';
      chatStore.yeaftSessionInventoryCompleteSupported = true;
      chatStore.yeaftSessionHydrateSlices = [
        { agentId: agentB, live: true, sessions: [{ id: savedB, workDir: '/repo/b' }] },
      ];
      interceptSocket(chatStore, request => {
        if (request.type === 'yeaft_list_sessions') {
          return sessionAck(chatStore, request, 'list', { sessions: [{ id: 'other-a', workDir: '/repo/a' }] });
        }
        if (request.type === 'yeaft_create_session') {
          return sessionAck(chatStore, request, 'create', { ok: false, error: { code: 'denied', message: 'Agent A denied' } });
        }
      });
      // Agent A open probes list (buffered under hyd-r16) and fails BEFORE hydration completes.
      await expect(creationsStore.openCreationWorkspace({ agentId: agentA, creationId: creation.id }))
        .rejects.toThrow(/Agent A denied/);
      expect(sessions.suppressAutoSelectDepth).toBe(0);
      // Hydration now completes: Agent B's saved Session must NOT stay stranded by Agent A's ended probe.
      chatStore.handleMessage({ type: 'yeaft_session_hydrate_complete', requestId: 'hyd-r16' });
      expect(sessions.activeSessionId).toBe(savedB);
      expect(sessions.activeSession?.agentId).toBe(agentB);
      expect(sessions.waitingForLastViewedSession).toBe(false);
    } finally {
      localStorage.removeItem(LAST_VIEWED_YEAFT_SESSION_KEY);
    }
  });

  it.each(['leave Galaxy and return', 'close the drawer'])('fences a pending Galaxy Creation open when users %s', async action => {
    const { sessions } = await registerBrowserStores();
    const { default: CosmosPage } = await import('../../web/components/cosmos/CosmosPage.js');
    chatStore.agents = [{ id: 'agent-a', name: 'Alpha', online: true, capabilities: ['creations', 'creation_workbench_files'] }];
    const ready = serviceA.store.createCreation({ title: 'Open now', initializeFolder: true, sessionId: 'ready-session' });
    sessions.applySnapshotUpsert({ id: ready.sessionId, workDir: ready.rootDir }, 'agent-a');
    const slow = serviceA.store.createCreation({ title: 'Open slowly', initializeFolder: true });
    await creationsStore.selectGalaxyAgent('agent-a');
    const requested = deferred();
    const receipt = deferred();
    interceptSocket(chatStore, request => {
      if (request.type !== 'yeaft_create_session') return;
      requested.resolve(request);
      void receipt.promise.then(() => sessionAck(chatStore, request, 'create', { session: { id: 'late-session' } }));
      return true;
    });
    // Keep real page navigation and watchers, without mounting the WebGL renderer in happy-dom.
    vi.spyOn(globalThis, 'requestAnimationFrame').mockReturnValue(1);
    const wrapper = render(CosmosPage, { stubs: {
      CosmosQuickComposer: true, CosmosConversationDrawer: true, CosmosGalaxyOverlay: true,
      SettingsPanel: true, AgentSettingsPanel: true, SessionSettingsModal: true,
    } });
    wrapper.vm.currentBand = 'galaxy'; // Input normally delivered by the particle engine's onBandChange.
    await Vue.nextTick();
    expect(wrapper.vm.projectedAgentList.map(agent => agent.id)).toContain('agent-a');
    if (action === 'close the drawer') {
      await wrapper.vm.openGalaxyCreation({ agentId: 'agent-a', creationId: ready.id, sessionId: 'ready-session', rootDir: ready.rootDir });
      expect(wrapper.vm.drawerOpen).toBe(true);
    }
    const open = wrapper.vm.openGalaxyCreation({ agentId: 'agent-a', creationId: slow.id });
    expect(await requested.promise).toMatchObject({ agentId: 'agent-a', payload: { workDir: slow.rootDir } });
    if (action === 'close the drawer') {
      wrapper.vm.closeDrawer();
    } else {
      wrapper.vm.currentBand = 'solar';
      await Vue.nextTick();
      wrapper.vm.currentBand = 'galaxy';
    }
    await Vue.nextTick();
    expect(wrapper.vm.drawerOpen).toBe(false);
    expect(creationsStore.pendingWorkbenchTarget).toBeNull();
    receipt.resolve();
    await open;
    await flushPromises();
    expect(serviceA.store.getCreation(slow.id).sessionId).toBe('late-session');
    expect(wrapper.vm.drawerOpen).toBe(false);
    expect(wrapper.vm.drawerOpenedFromGalaxy).toBe(false);
    expect(creationsStore.pendingWorkbenchTarget).toBeNull();
    expect(chatStore.workbenchMaximized).toBe(false);
  });

  it('R2-F3: routes an acknowledged Creation modal result to the new Session in the Cosmos drawer', async () => {
    const { sessions } = await registerBrowserStores();
    const [{ default: CosmosPage }, { default: CreationTab }, { default: CreationCreateModal }] = await Promise.all([
      import('../../web/components/cosmos/CosmosPage.js'), import('../../web/components/workbench/CreationTab.js'),
      import('../../web/components/workbench/CreationCreateModal.js'),
    ]);
    const agentId = route.agentId;
    chatStore.agents = [{ id: agentId, online: true, capabilities: ['creations', 'file_editor', 'creation_workbench_files', 'workbench_session_routes'] }];
    Object.assign(chatStore, { uiMode: 'cosmos', currentAgent: agentId, currentView: 'yeaft',
      yeaftActiveSessionFilter: route.sessionId, workbenchRouteProtocolSupported: true });
    const current = serviceA.store.createCreation({ title: 'Current', initializeFolder: true, sessionId: route.sessionId });
    const created = serviceA.store.createCreation({ title: 'New Cosmos Atlas', initializeFolder: true, sessionId: 'new-cosmos-session' });
    for (const record of [current, created]) {
      sessions.applySnapshotUpsert({ id: record.sessionId, workDir: record.rootDir }, agentId);
    }
    await creationsStore.selectGalaxyAgent(agentId);
    const send = mockWorkbenchFiles(chatStore);
    vi.spyOn(globalThis, 'requestAnimationFrame').mockReturnValue(1);
    const page = render(CosmosPage, { stubs: {
      CosmosQuickComposer: true, CosmosGalaxyOverlay: true, SettingsPanel: true,
      AgentSettingsPanel: true, SessionSettingsModal: true, MessageList: true, ChatInput: true, Teleport: true,
    } });
    page.vm.currentBand = 'galaxy';
    await Vue.nextTick();
    await page.vm.openGalaxyCreation({ agentId, creationId: current.id, sessionId: current.sessionId, rootDir: current.rootDir });
    await flushPromises();
    const tab = page.getComponent(CreationTab);
    expect(tab.vm.activeCreation.id).toBe(current.id);
    await tab.get(`[aria-label="${t('creation.workbench.switchCreation')}"]`).trigger('click');
    await tab.get('.creation-wb-action-card').trigger('click');
    const resolveSession = vi.spyOn(creationsStore, 'resolveCreationSession');
    const ensure = vi.spyOn(creationsStore, 'ensureWorkspace');
    const routed = vi.fn();
    window.addEventListener('cosmos-open-creation-workspace', routed, { once: true });
    try {
      tab.getComponent(CreationCreateModal).vm.$emit('created', {
        agentId, creation: created, sessionId: created.sessionId, rootDir: created.rootDir,
      });
      await flushPromises();
      expect(routed).toHaveBeenCalledTimes(1);
      expect(routed.mock.calls[0][0].detail).toMatchObject({ handled: true, agentId,
        sessionId: created.sessionId, creationId: created.id, rootDir: created.rootDir });
      expect(chatStore.uiMode).toBe('cosmos');
      expect(chatStore.yeaftActiveSessionFilter).toBe(created.sessionId);
      expect(page.vm.drawerOpen).toBe(true);
      const destination = page.getComponent(CreationTab);
      expect(destination.props('sessionId')).toBe(created.sessionId);
      expect(destination.vm.activeCreation.id).toBe(created.id);
      expect(resolveSession).not.toHaveBeenCalled();
      expect(ensure).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'creation_request', op: 'ensure_workspace' }));
    } finally {
      window.removeEventListener('cosmos-open-creation-workspace', routed);
    }
  });

  it.each(['workspace event', 'direct Galaxy open', 'workspace event with claimed root'])('R8-F2: a clean Cosmos tab must accept an unrecorded Creation before its initial prompt (%s)', async entry => {
    const { sessions } = await registerBrowserStores();
    const [{ default: CosmosPage }, { default: CreationTab }] = await Promise.all([
      import('../../web/components/cosmos/CosmosPage.js'), import('../../web/components/workbench/CreationTab.js'),
    ]);
    const { agentId, sessionId } = route;
    chatStore.agents = [{ id: agentId, online: true, capabilities: ['creations', 'file_editor', 'creation_workbench_files', 'workbench_session_routes'] }];
    Object.assign(chatStore, { uiMode: 'cosmos', currentAgent: agentId, currentView: 'yeaft',
      yeaftActiveSessionFilter: sessionId, workbenchRouteProtocolSupported: true });
    const current = serviceA.store.createCreation({ title: 'Current', initializeFolder: true, sessionId });
    const next = serviceA.store.createCreation({ title: 'Unrecorded', sessionId });
    expect(next.rootDir).toBeNull();
    sessions.applySnapshotUpsert({ id: sessionId, workDir: current.rootDir }, agentId);
    await creationsStore.selectGalaxyAgent(agentId);
    mockWorkbenchFiles(chatStore);
    vi.spyOn(globalThis, 'requestAnimationFrame').mockReturnValue(1);
    const page = render(CosmosPage, { stubs: {
      CosmosQuickComposer: true, CosmosGalaxyOverlay: true, SettingsPanel: true,
      AgentSettingsPanel: true, SessionSettingsModal: true, MessageList: true, ChatInput: true, Teleport: true,
    } });
    page.vm.currentBand = 'galaxy';
    await Vue.nextTick();
    await page.vm.openGalaxyCreation({ agentId, creationId: current.id, sessionId, rootDir: current.rootDir });
    await flushPromises();
    const tab = page.getComponent(CreationTab);
    expect(tab.vm.activeCreation.id).toBe(current.id);
    expect(creationsStore.listDirtyDocDrafts(agentId)).toEqual([]);

    const gate = deferred();
    const ensure = vi.spyOn(creationsStore, 'ensureWorkspace').mockImplementation(async () => {
      await gate.promise;
      throw new Error('Agent rejected the workspace');
    });
    const wait = vi.spyOn(creationsStore, 'waitForCreationActivation');
    const sendPrompt = vi.spyOn(chatStore, 'sendYeaftSessionMessage').mockResolvedValue({ ok: true });
    expect(creationsStore.creationsForAgent(agentId)).toContainEqual(expect.objectContaining({ id: next.id, rootDir: null }));
    const hint = entry === 'workspace event' ? null : '/hint/path';
    const prompt = 'Plan the next atlas';
    let opening;
    if (entry === 'direct Galaxy open') {
      opening = page.vm.openGalaxyCreation({ agentId, sessionId, creationId: next.id, rootDir: hint, promptToSend: prompt });
    } else {
      const openSeq = creationsStore.cancelPendingWorkspaceOpen();
      const detail = { agentId, sessionId, creationId: next.id, rootDir: hint, initialPrompt: prompt, openSeq,
        ...(hint ? { hasRecordedRoot: true } : {}) };
      fireWindowEvent('cosmos-open-creation-workspace', detail);
      expect(detail.handled).toBe(true);
    }
    await flushPromises();
    expect(ensure).toHaveBeenCalledExactlyOnceWith(agentId, next.id, hint ? { rootDir: hint } : {});
    expect(wait).toHaveBeenCalledExactlyOnceWith(creationsStore.openWorkspaceSeq, expect.objectContaining({ agentId, sessionId }));
    expect(sendPrompt).not.toHaveBeenCalled();

    gate.resolve();
    expect(await wait.mock.results[0].value).toBe(false);
    await opening;
    await flushPromises();
    expect(tab.get('.creation-wb-target-error').text()).toContain('Agent rejected the workspace');
    expect(tab.vm.activeCreation.id).toBe(current.id);
    expect(sendPrompt).not.toHaveBeenCalled();
  });

  it('R5-F4: cancels a stale Cosmos activation and does not send its prompt after a same-Session workDir change', async () => {
    const { sessions } = await registerBrowserStores();
    const [{ default: CosmosPage }, { default: CreationTab }] = await Promise.all([
      import('../../web/components/cosmos/CosmosPage.js'), import('../../web/components/workbench/CreationTab.js'),
    ]);
    const { agentId, sessionId } = route;
    chatStore.agents = [{ id: agentId, online: true, capabilities: ['creations', 'file_editor', 'creation_workbench_files', 'workbench_session_routes'] }];
    Object.assign(chatStore, { uiMode: 'cosmos', currentAgent: agentId, currentView: 'yeaft',
      yeaftActiveSessionFilter: sessionId, workbenchRouteProtocolSupported: true });
    const current = serviceA.store.createCreation({ title: 'Current', initializeFolder: true, sessionId });
    sessions.applySnapshotUpsert({ id: sessionId, workDir: current.rootDir }, agentId);
    await creationsStore.selectGalaxyAgent(agentId);
    const path = `${current.rootDir}/README.md`;
    mockWorkbenchFiles(chatStore, { [current.rootDir]: [{ name: 'README.md', type: 'file' }] }, { [path]: 'On disk' });
    vi.spyOn(globalThis, 'requestAnimationFrame').mockReturnValue(1);
    const page = render(CosmosPage, { stubs: {
      CosmosQuickComposer: true, CosmosGalaxyOverlay: true, SettingsPanel: true,
      AgentSettingsPanel: true, SessionSettingsModal: true, MessageList: true, ChatInput: true, Teleport: true,
    } });
    page.vm.currentBand = 'galaxy';
    await Vue.nextTick();
    await page.vm.openGalaxyCreation({ agentId, creationId: current.id, sessionId, rootDir: current.rootDir });
    await flushPromises();
    const tab = page.getComponent(CreationTab);
    const generation = tab.props('workspaceGeneration');
    creationsStore.getOrCreateDocDraft(agentId, current.rootDir, path).isDirty = true;

    const next = { id: 'next-atlas', rootDir: `${current.rootDir}-next`, sessionId };
    const pending = deferred();
    const ensure = vi.spyOn(creationsStore, 'ensureWorkspace').mockReturnValue(pending.promise);
    const wait = vi.spyOn(creationsStore, 'waitForCreationActivation');
    const cancelStale = vi.spyOn(creationsStore, 'cancelStaleGenerationActivations');
    const sendPrompt = vi.spyOn(chatStore, 'sendYeaftSessionMessage').mockResolvedValue({ ok: true });
    const opening = page.vm.openGalaxyCreation({ agentId, creationId: next.id, sessionId, rootDir: next.rootDir, promptToSend: 'Plan the next atlas' });
    await flushPromises();
    expect(ensure).toHaveBeenCalledExactlyOnceWith(agentId, next.id, { rootDir: next.rootDir });
    expect(wait).toHaveBeenCalledExactlyOnceWith(expect.any(Number), { agentId, sessionId, workspaceGeneration: generation });
    const [[openSeq]] = wait.mock.calls;
    const settled = vi.fn();
    void wait.mock.results[0].value.then(settled);
    expect(settled).not.toHaveBeenCalled();
    const workDir = `${current.rootDir}-changed`;
    sessions.applySnapshotUpsert({ id: sessionId, workDir }, agentId);
    await flushPromises();
    expect(chatStore.yeaftActiveSessionFilter).toBe(sessionId);
    expect(cancelStale).toHaveBeenCalledWith(routeKey, workbenchWorkspaceGeneration(routeKey, workDir));
    expect(settled).toHaveBeenCalledExactlyOnceWith(false);
    expect(creationsStore.openWorkspaceSeq).toBeGreaterThan(openSeq);
    pending.resolve({ creation: next, rootDir: next.rootDir });
    await opening;
    await flushPromises();
    expect(sendPrompt).not.toHaveBeenCalled();
  });

  it('leaves the Workbench collapsed when Cosmos opens a Creation target that Workbench refuses', async () => {
    const { sessions } = await registerBrowserStores();
    const { default: CosmosPage } = await import('../../web/components/cosmos/CosmosPage.js');
    const { default: WorkbenchPanel } = await import('../../web/components/WorkbenchPanel.js');
    const creation = serviceA.store.createCreation({ title: 'Unavailable Creation', initializeFolder: true });
    await creationsStore.selectGalaxyAgent('agent-a');
    chatStore.agents = [{ id: 'agent-a', name: 'Alpha', online: true, capabilities: ['file_editor', 'workbench_session_routes'] }];
    chatStore.workbenchRouteProtocolSupported = true;
    sessions.applySnapshotUpsert({ id: 'ready-session', name: 'Ready', workDir: creation.rootDir }, 'agent-a');
    vi.spyOn(globalThis, 'requestAnimationFrame').mockReturnValue(1);
    const open = vi.spyOn(chatStore, 'openWorkbench');
    const wrapper = render(CosmosPage, { stubs: {
      CosmosQuickComposer: true, CosmosGalaxyOverlay: true, SettingsPanel: true,
      AgentSettingsPanel: true, SessionSettingsModal: true, MessageList: true, ChatInput: true,
    } });
    wrapper.vm.currentBand = 'galaxy';
    await Vue.nextTick();
    await wrapper.vm.openGalaxyCreation({ agentId: 'agent-a', creationId: creation.id,
      sessionId: 'ready-session', rootDir: creation.rootDir, mode: 'read' });
    await flushPromises();
    expect(wrapper.vm.drawerOpen).toBe(true);
    expect(creationsStore.pendingWorkbenchTarget).toMatchObject({ creationId: creation.id, maximize: true });
    const panel = wrapper.getComponent(WorkbenchPanel);
    expect(panel.get('[data-workbench-capability="creation"]').classes()).toContain('unavailable');
    expect(panel.classes()).not.toContain('expanded');
    expect(open).not.toHaveBeenCalled();
    expect(wrapper.vm.workbenchWidened).toBe(false);
    expect(chatStore.workbenchExpanded).toBe(false);
    expect(chatStore.workbenchMaximized).toBe(false);
  });

  it.each([
    ['Agent switch', 'success'], ['unmount', 'success'], ['unmount', 'failure'],
  ])('fences all Ignite %s completion effects on late %s', async (transition, outcome) => {
    const { default: CosmosGalaxyOverlay } = await import('../../web/components/cosmos/creations/CosmosGalaxyOverlay.js');
    await creationsStore.selectGalaxyAgent('agent-a', { force: true });
    const reply = deferred();
    const submit = vi.spyOn(creationsStore, 'createWorkspaceCreation').mockImplementation(async () => {
      await reply.promise;
      if (outcome === 'failure') throw new Error('Stale failure');
      return { creation: { id: 'cre-a-new' }, projectWarning: 'Stale warning' };
    });
    const wrapper = render(CosmosGalaxyOverlay, { props: {
      visible: true,
      agents: ['agent-a', 'agent-b'].map(id => ({ id, online: true, capabilities: ['creations', 'creation_workbench_files'] })),
    } });
    await flushPromises();

    const fileA = new File(['hello'], 'notes-a.txt');
    const fileB = new File(['world'], 'notes-b.txt');
    const draft = creationsStore.igniteDraft;
    Object.assign(draft, { title: 'Draft A', prompt: 'Prompt A', open: true, pendingFiles: [fileA] });
    await Vue.nextTick();
    const completion = wrapper.vm.submitIgnite();
    expect(submit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ agentId: 'agent-a', rawFiles: [fileA] }));
    expect(draft.submitting).toBe(true);
    if (transition === 'unmount') wrapper.unmount();
    else creationsStore.selectedAgentId = 'agent-b';
    await Vue.nextTick();
    // Keep the submitted file as well as the newer one: a stale completion owns neither.
    Object.assign(draft, { title: 'Draft B', prompt: 'Prompt B', pendingFiles: [fileA, fileB],
      error: 'New draft status', submitting: true });
    const current = { ...draft };
    reply.resolve();
    await completion;
    await flushPromises();
    expect(draft).toEqual(current);
    expect(draft.pendingFiles).toBe(current.pendingFiles);
    expect(draft.pendingFiles).toEqual([fileA, fileB]);
    expect(wrapper.emitted('open-creation')).toBeUndefined();
    expect(wrapper.emitted('toast')).toBeUndefined();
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

// Creation topbar tabs by view; empty media views are not rendered, so positions shift.
function creationTab(wrapper, modality) {
  const label = t(`creation.workbench.${modality}`);
  const match = wrapper.findAll('.creation-wb-tab').find(tab => tab.get('span').text() === label);
  expect(match, `Missing Creation tab ${label}`).toBeDefined();
  return match;
}

// Creation documents open in Edit; tests that inspect rendered Markdown switch to Read.
async function showReading(wrapper) {
  const read = wrapper.find('.canvas-segmented .canvas-seg-btn');
  if (read.exists() && !read.classes().includes('active')) {
    await read.trigger('click');
    await flushPromises();
  }
}

async function openOverflowAction(wrapper, label) {
  await wrapper.get(`[aria-label="${t('creation.workbench.moreActions')}"]`).trigger('click');
  await button(wrapper.get('.creation-wb-more-menu'), label, '[role="menuitem"]').trigger('click');
}

async function openCanvasOverflowAction(wrapper, label) {
  await wrapper.get(`[aria-label="${t('creation.canvas.moreActions')}"]`).trigger('click');
  const menu = wrapper.get('.canvas-more-menu');
  const item = menu.findAll('[role="menuitem"]').find(entry => {
    const text = entry.element.cloneNode(true);
    text.querySelectorAll('[aria-hidden="true"]').forEach(icon => icon.remove());
    return text.textContent.trim() === label;
  });
  expect(item, `Missing Canvas menu action: ${label}`).toBeDefined();
  await item.trigger('click');
}

// Font size and word count sit at the top of the document "···" menu.
async function openCanvasTypography(wrapper) {
  await wrapper.get(`[aria-label="${t('creation.canvas.moreActions')}"]`).trigger('click');
  return wrapper.get(`.canvas-more-menu [role="group"][aria-label="${t('creation.canvas.typography')}"]`);
}

async function registerBrowserStores() {
  const [{ useChatStore }, { useSessionsStore }, { useAuthStore }, { useVpStore }] = await Promise.all([
    import('../../web/stores/chat.js'), import('../../web/stores/sessions.js'),
    import('../../web/stores/auth.js'), import('../../web/stores/vp.js'),
  ]);
  Object.assign(Pinia, { useChatStore, useSessionsStore, useAuthStore, useVpStore });
  return { chat: useChatStore(), sessions: useSessionsStore(), auth: useAuthStore() };
}

function expectBinaryCanvas(canvas) {
  expect(canvas.get('.canvas-binary-notice').text()).toContain(t('files.binaryFile'));
  expect(canvas.find('.canvas-toolbar').exists()).toBe(false);
  expect(canvas.find('textarea').exists()).toBe(false);
  expect(canvas.find('.canvas-save-btn').exists()).toBe(false);
}

async function expectBinaryDraftConflict(canvas, text) {
  expect(canvas.get('.creation-wb-banner[role="alert"]').text()).toMatch(/now binary.*draft text is preserved|已变为二进制文件.*草稿已保留/i);
  expect(canvas.get('.canvas-save-btn').element.disabled).toBe(true);
  if (!canvas.find('textarea').exists()) await button(canvas, t('creation.canvas.edit')).trigger('click');
  expect(canvas.get('textarea').element.value).toBe(text);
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

  it('opens Creation documents in Edit, drops the old implicit Read default and remembers the chosen mode', async () => {
    const key = 'yeaft.creation.resume:test-canvas-mode';
    // Earlier releases saved the Read default on every change; it is not a deliberate choice.
    localStorage.setItem(key, JSON.stringify({ filePath: 'a.md', mode: 'read', versionsOpen: false, batchKey: '' }));
    const file = { name: 'a.md', path: '/atlas/a.md', relPath: 'a.md', content: 'Alpha' };
    const props = { file, routeKey, resumeViewKey: key, defaultDocMode: 'edit' };
    try {
      const first = render(FileCanvasView, { translate: interpolateTranslation, props });
      await flushPromises();
      expect(first.find('.canvas-doc-editor').exists()).toBe(true);
      await button(first.get('.canvas-toolbar'), t('creation.canvas.read')).trigger('click');
      await flushPromises();
      expect(JSON.parse(localStorage.getItem(key))).toMatchObject({ mode: 'read', filePath: 'a.md', docs: { 'a.md': expect.any(Object) } });
      first.unmount();

      const again = render(FileCanvasView, { translate: interpolateTranslation, props });
      await flushPromises();
      expect(again.find('.canvas-doc-content').exists()).toBe(true);
      expect(again.find('.canvas-doc-editor').exists()).toBe(false);

      // Files keeps its reading default.
      const files = render(FileCanvasView, { translate: interpolateTranslation, props: { file, routeKey } });
      expect(files.find('.canvas-doc-content').exists()).toBe(true);
    } finally {
      localStorage.removeItem(key);
    }
  });

  it('keeps headingless documents uncluttered and exposes typography, references and workflow controls', async () => {
    const file = { name: 'notes.md', path: '/atlas/notes.md', content: 'Three plain words' };
    const wrapper = render(FileCanvasView, { translate: interpolateTranslation, props: { file, routeKey, showOpenInFiles: true } });
    const toolbar = wrapper.get('.canvas-toolbar');
    expect(toolbar.find(`[title="${t('creation.canvas.toc')}"]`).exists()).toBe(false);
    expect(toolbar.find('.canvas-status-pill').exists()).toBe(false);
    expect(toolbar.find('.canvas-word-count, .canvas-zoom-readout, .canvas-ref-btn').exists()).toBe(false);
    // Typography is an occasional setting: no toolbar button of its own.
    expect(toolbar.findAll('button').map(item => item.text())).not.toContain('Aa');
    const typography = await openCanvasTypography(wrapper);
    expect(typography.get('.canvas-word-count').text()).toBe('3 words');
    expect(typography.get('.canvas-zoom-readout').text()).toBe('16px');
    await typography.get(`[role="menuitem"][aria-label="${t('git.zoomIn')}"]`).trigger('click');
    expect(typography.get('.canvas-zoom-readout').text()).toBe('17px');
    // Adjusting the size keeps the menu open for the next step.
    expect(wrapper.find('.canvas-more-menu').exists()).toBe(true);
    await wrapper.get(`[aria-label="${t('creation.canvas.moreActions')}"]`).trigger('click');
    expect(toolbar.findAll('button').map(item => item.text())).not.toContain(t('creation.canvas.openInFiles'));
    await openCanvasOverflowAction(wrapper, t('creation.canvas.referenceFile'));
    expect(context.getCanvasContextRefs(routeKey)).toMatchObject([{ kind: 'doc', filePath: file.path }]);
    await openCanvasOverflowAction(wrapper, t('creation.canvas.openInFiles'));
    expect(wrapper.emitted('open-in-files')).toEqual([[]]);
    await wrapper.setProps({ creationId: 'atlas' });
    const status = toolbar.get('.canvas-status-pill');
    expect(status.classes()).toContain('is-draft');
    await status.trigger('click');
    await button(toolbar, t('creation.docStatus.review'), '[role="menuitem"]').trigger('click');
    expect(wrapper.emitted('update:doc-status')).toEqual([['review']]);
    await wrapper.setProps({ docStatus: 'review' });
    expect(status.classes()).toContain('is-review');
    // A chapter with only its title has nothing to navigate; Contents appears from two headings.
    await wrapper.setProps({ file: { ...file, content: '# Chapter 1\n\nBody' } });
    expect(toolbar.find(`[title="${t('creation.canvas.toc')}"]`).exists()).toBe(false);
    await wrapper.setProps({ file: { ...file, content: '# Chapter 1\n\nBody\n\n## Scene 2\n\nMore' } });
    expect(toolbar.find(`[title="${t('creation.canvas.toc')}"]`).exists()).toBe(true);
    localStorage.removeItem('yeaft.canvas.docFontSize');
  });

  it('applies typography font size directly to reader content, persists preference, wraps tables, and auto-closes floating TOC on jump', async () => {
    localStorage.removeItem('yeaft.canvas.docFontSize');
    try {
      const file = {
        name: 'study.md',
        path: '/atlas/study.md',
        content: '# Chapter 1\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n## Section 1.1\n\nBody text.',
      };
      const wrapper = render(FileCanvasView, { translate: interpolateTranslation, props: { file, routeKey, showDocTreeToggle: true, docTreeOpen: false } });
      const reader = wrapper.get('.canvas-doc-content');
      expect(reader.element.style.fontSize).toBe('16px');
      expect(wrapper.get('.canvas-doc-page').element.style.fontSize).toBe('16px');
      expect(wrapper.find('.canvas-doc-content .table-scroll-wrapper table').exists()).toBe(true);
      expect(wrapper.get('.canvas-toolbar-doc-name').text()).toContain('study.md');

      await wrapper.get('.canvas-doc-tree-toggle').trigger('click');
      expect(wrapper.emitted('toggle-doc-tree')).toEqual([[]]);

      const typography = await openCanvasTypography(wrapper);
      await typography.get(`[title="${t('git.zoomIn')}"]`).trigger('click');
      await typography.get(`[title="${t('git.zoomIn')}"]`).trigger('click');
      expect(reader.element.style.fontSize).toBe('18px');
      expect(wrapper.get('.canvas-doc-page').element.style.fontSize).toBe('18px');
      expect(localStorage.getItem('yeaft.canvas.docFontSize')).toBe('18');

      // Re-mount inherits persisted font size
      const wrapper2 = render(FileCanvasView, { translate: interpolateTranslation, props: { file, routeKey } });
      expect(wrapper2.get('.canvas-doc-content').element.style.fontSize).toBe('18px');

      // Floating TOC opens, renders count & inner text spans, tracks active heading, and auto-closes after jump
      await wrapper.get(`button[title="${t('creation.canvas.toc')}"]`).trigger('click');
      expect(wrapper.find('.canvas-toc-rail').exists()).toBe(true);
      expect(wrapper.get('.canvas-toc-count').text()).toBe('2');
      const tocItems = wrapper.findAll('.canvas-toc-item');
      expect(tocItems.every(item => item.find('.canvas-toc-item-text').exists())).toBe(true);
      await tocItems[1].trigger('click');
      expect(wrapper.find('.canvas-toc-rail').exists()).toBe(false);
      await wrapper.get(`button[title="${t('creation.canvas.toc')}"]`).trigger('click');
      expect(wrapper.findAll('.canvas-toc-item')[1].classes()).toContain('active');
      await wrapper.get('.canvas-toc-close').trigger('click');
      expect(wrapper.find('.canvas-toc-rail').exists()).toBe(false);
    } finally {
      localStorage.removeItem('yeaft.canvas.docFontSize');
    }
  });

  it('streams a category-aware quick edit, applies and undoes the diff, and cancels without sending a Session message', async () => {
    let nextJob = 0;
    const { store, wire, sessionSend, file, wrapper, event, selectPassage } = await canvasAiFixture(({ op }) => (
      op === 'inline_edit' ? { jobId: `edit-${++nextJob}`, status: 'running' } : { cancelled: true }
    ));
    const start = vi.spyOn(store, 'startInlineEdit');
    const original = file.content;
    const editor = await selectPassage();
    const popover = () => wrapper.get('.canvas-inline-popover');
    const presets = () => popover().findAll('.canvas-inline-presets > button:not(.canvas-ref-btn)').map(item => item.text());
    expect(popover().find('[role="menu"]').exists()).toBe(false);
    expect(popover().text()).toContain(t('creation.inlineEdit.contextHint'));
    expect(presets()).toEqual(['natural_voice', 'strengthen_logic', 'focus_key_points', 'polish', 'vivid', 'pace', 'concise', 'expand', 'dialogue', 'proofread'].map(preset => t(`creation.inlineEdit.${preset}`)));
    await popover().get('.canvas-inline-instructions').setValue('Keep the original narrator');
    await button(popover(), t('creation.inlineEdit.vivid')).trigger('click');
    await flushPromises();
    expect(start).toHaveBeenLastCalledWith(route.agentId, expect.objectContaining({
      category: 'book', preset: 'vivid', instruction: 'Keep the original narrator',
      filePath: file.path, selectedText: 'Old passage', fullContent: original, lineStart: 2, lineEnd: 2,
    }));
    expect(popover().get('[role=status]').text()).toBe(t('creation.inlineEdit.running'));
    expect(popover().find('.canvas-inline-stream').exists()).toBe(false);
    event('inline_edit_delta', { jobId: 'edit-1', delta: 'New ' });
    await Vue.nextTick();
    expect(popover().get('[role=status]').text()).toBe(t('creation.inlineEdit.streaming'));
    expect(popover().get('.canvas-inline-stream').element.textContent).toBe('New ');
    event('inline_edit_delta', { jobId: 'edit-1', delta: 'passage' });
    await Vue.nextTick();
    expect(popover().get('.canvas-inline-diff-box').text()).toBe('New passage');
    event('inline_edit_complete', { jobId: 'edit-1', status: 'completed', originalText: 'Old passage', revisedText: 'New passage' });
    await Vue.nextTick();
    expect(popover().get('.canvas-diff-del').text()).toBe('Old');
    expect(popover().get('.canvas-diff-add').text()).toBe('New');
    expect(file.content).toBe(original);
    await button(popover(), `✓ ${t('creation.inlineEdit.replace')}`).trigger('click');
    expect(editor.element.value).toBe('First line\nNew passage\nLast line');
    await button(wrapper.get('.canvas-undo-toast'), t('creation.canvas.undoReplace')).trigger('click');
    expect(editor.element.value).toBe(original);
    expect(wrapper.find('.canvas-undo-toast').exists()).toBe(false);

    await wrapper.setProps({ category: 'office_doc' });
    await selectPassage();
    expect(presets()).toEqual(['natural_voice', 'strengthen_logic', 'focus_key_points', 'concise', 'formal', 'bullets', 'clarify', 'polish', 'proofread'].map(preset => t(`creation.inlineEdit.${preset}`)));
    const submitCustom = async () => {
      const input = popover().get('.canvas-inline-instructions');
      await input.setValue('  Use plainer words  ');
      await input.trigger('keydown.enter');
      await flushPromises();
      expect(start).toHaveBeenLastCalledWith(route.agentId, expect.objectContaining({
        category: 'office_doc', instruction: 'Use plainer words', preset: undefined,
      }));
    };
    await submitCustom();
    await button(popover(), t('creation.inlineEdit.cancel')).trigger('click');
    await flushPromises();
    expect(store.inlineEditJobs['edit-2']).toBeUndefined();
    expect(popover().get('.canvas-inline-instructions').element.value).toBe('  Use plainer words  ');
    await submitCustom();
    // Collapsing the selection closes the popover while the third job is still running.
    editor.element.setSelectionRange(0, 0);
    await editor.trigger('select');
    await flushPromises();
    expect(wrapper.find('.canvas-inline-popover').exists()).toBe(false);
    expect(store.inlineEditJobs['edit-3']).toBeUndefined();
    expect(wire.mock.calls.map(([request]) => [request.type, request.op, request.payload.jobId])).toEqual([
      ['creation_request', 'inline_edit', undefined],
      ['creation_request', 'inline_edit', undefined],
      ['creation_request', 'cancel_ai_job', 'edit-2'],
      ['creation_request', 'inline_edit', undefined],
      ['creation_request', 'cancel_ai_job', 'edit-3'],
    ]);
    expect(sessionSend).not.toHaveBeenCalled();
    expect(context.getCanvasContextRefs(routeKey)).toEqual([]);
    expect(file.content).toBe(original);
  });

  it('reviews with category lenses and a custom prompt, then resolves and references annotations', async () => {
    const lensIds = ['executive_decision', 'consistency_clarity', 'risk_execution'];
    const lensLabel = id => t(`creation.review.lens.${id}`);
    const lenses = [...lensIds, 'custom'];
    const annotations = [
      { id: 'blocker', lensId: lensIds[0], severity: 'blocker', title: 'State the decision', lineStart: 2, lineEnd: 2,
        quote: 'Old passage', suggestedReplacement: 'Approve the plan' },
      { id: 'dismiss', lensId: lensIds[0], severity: 'suggestion', title: 'Add background', lineStart: 1 },
      { id: 'send-1', lensId: lensIds[1], severity: 'suggestion', title: 'Define terms', lineStart: 3, comment: 'Explain the acronym' },
      { id: 'send-2', lensId: 'custom', severity: 'praise', title: 'Good summary', lineStart: 1, comment: 'Keep the opening' },
    ].map(ann => ({ ...ann, status: 'open' }));
    const { store, wire, file, wrapper, event } = await canvasAiFixture(({ op, payload }) => {
      if (op === 'review_document') return { jobId: 'review', status: 'running', lenses };
      if (op === 'update_review_annotation') {
        const review = store.getDocReview(route.agentId, 'atlas', file.path);
        return { review: { ...review, annotations: review.annotations
          .map(ann => ann.id === payload.annotationId ? { ...ann, status: payload.status } : ann) } };
      }
      return {};
    });
    await wrapper.setProps({ category: 'office_doc', docStatus: 'review' });
    await button(wrapper, t('creation.canvas.edit')).trigger('click');
    await wrapper.get('.canvas-review-trigger').trigger('click');
    await flushPromises();
    const panel = wrapper.get('.canvas-review-panel');
    expect(panel.findAll('.canvas-review-lens-grid button.active').map(chip => chip.text())).toEqual(lensIds.map(lensLabel));
    await panel.get('.canvas-review-custom-input').setValue('Check the executive summary');
    await button(panel, t('creation.review.start')).trigger('click');
    await flushPromises();
    expect(wire).toHaveBeenLastCalledWith(expect.objectContaining({ op: 'review_document', payload: expect.objectContaining({
      scope: 'document', category: 'office_doc', content: file.content, lensIds, customPrompt: 'Check the executive summary',
    }) }));

    const progress = () => panel.findAll('.canvas-review-progress-chips .canvas-review-lens-chip');
    expect(progress().map(chip => chip.text())).toEqual([...lensIds.map(lensLabel), t('creation.review.customLens')].map(label => `${label} …`));
    const lensResults = lenses.map(lensId => ({ lensId, status: lensId === lensIds[2] ? 'failed' : 'completed' }));
    for (const index of [0, 2]) event('review_lens_complete', { jobId: 'review', lensResult: lensResults[index] });
    await Vue.nextTick();
    expect(store.reviewJobs.review.lensResults).toEqual([lensResults[0], lensResults[2]]);
    expect(progress()[0].classes()).toContain('active');
    expect(progress()[1].text()).toContain('…');
    expect(progress()[2].classes()).toContain('is-failed');
    event('review_complete', { jobId: 'review', status: 'partial', lensResults, annotations, overallSummary: 'Improve clarity',
      contentHash: contentHash(file.content) });
    await Vue.nextTick();
    expect(progress()).toHaveLength(0);
    expect(panel.get('[role="status"]').text()).toContain(t('creation.review.partialWarning'));
    expect(panel.get('.canvas-review-summary').text()).toContain('Improve clarity');

    const cards = () => panel.findAll('.canvas-review-card');
    const titles = () => cards().map(card => card.get('.canvas-review-card-title').text());
    const card = title => cards().find(item => item.get('.canvas-review-card-title').text() === title);
    const markFinal = () => panel.findAll('.canvas-review-bulk-bar button').find(item => item.text().includes(t('creation.docStatus.markFinal')));
    expect(titles()).toEqual(annotations.map(ann => ann.title));
    expect(markFinal()).toBeUndefined();
    await button(panel, `${t('creation.review.severitySuggestion')} (2)`).trigger('click');
    expect(titles()).toEqual(['Add background', 'Define terms']);
    await button(panel, lensLabel(lensIds[1])).trigger('click');
    expect(titles()).toEqual(['Define terms']);
    await button(panel, t('creation.review.filterAll')).trigger('click');
    await button(panel, `${t('creation.review.filterAll')} (4)`).trigger('click');
    expect(titles()).toEqual(annotations.map(ann => ann.title));

    const blocker = card('State the decision');
    await button(blocker, t('creation.review.lineRef').replace('{line}', '2')).trigger('click');
    const editor = wrapper.get('textarea.canvas-doc-editor').element;
    expect(editor.value.slice(editor.selectionStart, editor.selectionEnd)).toBe('Old passage');
    await blocker.get('input').setValue(true);
    await button(blocker, t('creation.review.acceptFix')).trigger('click');
    await flushPromises();
    expect(editor.value).toBe('First line\nApprove the plan\nLast line');
    expect(blocker.classes()).toContain('is-accepted');
    file.isDirty = true;
    await Vue.nextTick();
    expect(markFinal()).toBeUndefined();
    expect(panel.get('.canvas-review-bulk-bar').text()).toContain(t('creation.review.saveBeforeFinal'));
    await wrapper.get('.canvas-save-btn').trigger('click');
    expect(wrapper.emitted('save')).toEqual([[]]);
    file.isDirty = false;
    await Vue.nextTick();
    expect(markFinal()).toBeDefined();
    const dismiss = card('Add background');
    await dismiss.get('input').setValue(true);
    await button(dismiss, t('creation.review.dismiss')).trigger('click');
    await flushPromises();
    expect(dismiss.classes()).toContain('is-dismissed');
    expect(wire.mock.calls.map(([request]) => request).filter(request => request.op === 'update_review_annotation').map(request => request.payload)).toEqual([
      { creationId: 'atlas', filePath: file.path, annotationId: 'blocker', status: 'accepted' },
      { creationId: 'atlas', filePath: file.path, annotationId: 'dismiss', status: 'dismissed' },
    ]);
    expect(store.getDocReview(route.agentId, 'atlas', file.path).annotations.map(ann => ann.status)).toEqual(['accepted', 'dismissed', 'open', 'open']);
    await card('Define terms').get('input').setValue(true);
    await card('Good summary').get('input').setValue(true);
    await button(panel, `✦ ${interpolateTranslation('creation.review.sendToSession', { count: 2 })}`).trigger('click');
    expect(context.getCanvasContextRefs(routeKey)).toMatchObject([{ kind: 'doc', filePath: file.path,
      snippet: '1. [L3] Define terms: Explain the acronym\n2. [L1] Good summary: Keep the opening' }]);
    expect(panel.findAll('input:checked')).toHaveLength(0);
    await markFinal().trigger('click');
    expect(wrapper.emitted('update:doc-status')).toEqual([['final']]);
  });

  it('offers Mark as Final when a completed review has no annotations', async () => {
    const { wrapper, file } = await canvasAiFixture(({ op }) => (
      op === 'get_doc_review' ? { review: { jobId: 'clean-review', scope: 'document', status: 'completed', annotations: [], contentHash: contentHash(originalContent) } } : {}
    ));
    await wrapper.get('.canvas-review-trigger').trigger('click');
    await flushPromises();
    const panel = wrapper.get('.canvas-review-panel');
    expect(panel.findAll('.canvas-review-card')).toHaveLength(0);
    expect(panel.get('.canvas-review-list').text()).toContain(t('creation.review.noIssues'));
    const status = wrapper.get('.canvas-status-pill');
    for (const flag of ['isDirty', 'diskChangedOnDisk', 'diskChangedToBinary', 'probingDisk']) {
      file[flag] = true;
      await Vue.nextTick();
      expect(hasMarkFinal(wrapper)).toBe(false);
      expect(panel.get('.canvas-review-bulk-bar').text()).toContain(t('creation.review.saveBeforeFinal'));
      await status.trigger('click');
      const final = button(wrapper, t('creation.docStatus.final'), '[role="menuitem"]');
      expect(final.element.disabled, flag).toBe(true);
      expect(final.attributes('title')).toBe(t('creation.review.saveBeforeFinal'));
      await final.trigger('click');
      expect(wrapper.emitted('update:doc-status')).toBeUndefined();
      await status.trigger('click');
      file[flag] = false;
    }
    await status.trigger('click');
    expect(button(wrapper, t('creation.docStatus.final'), '[role="menuitem"]').element.disabled).toBe(false);
    await button(panel, `✓ ${t('creation.docStatus.markFinal')}`).trigger('click');
    expect(wrapper.emitted('update:doc-status')).toEqual([['final']]);
  });

  it('reviews a selection only after opening the separate Review panel and requesting it', async () => {
    const { wire, wrapper, file, selectPassage } = await canvasAiFixture(({ op }) => (
      op === 'review_document' ? { jobId: 'paragraph', status: 'running', lenses: ['prose_craft'], scope: 'selection' } : {}
    ));
    await selectPassage();
    await requestSelectionReview(wrapper);
    expect(wrapper.find('.canvas-inline-popover').exists()).toBe(false);
    const panel = wrapper.get('.canvas-review-panel');
    expect(panel.get('.canvas-review-header-title .canvas-badge').text()).toBe(t('creation.review.scopeSelection'));
    expect(panel.get('[role="status"]').text()).toContain(t('creation.review.running'));
    expect(wire.mock.calls.map(([request]) => request).filter(request => request.op === 'review_document')).toEqual([
      expect.objectContaining({ payload: expect.objectContaining({ scope: 'selection', selectedText: 'Old passage',
        lineStart: 2, lineEnd: 2, filePath: file.path, lensIds: ['prose_craft'] }) }),
    ]);
  });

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

  it.each(['stale accept', 'undo accept', 'failed dismiss'])('F1/B4, F2, F6: preserves content and annotation state on %s', async action => {
    const review = { jobId: 'document-review', scope: 'document', status: 'completed', annotations: [blocker] };
    const { wrapper, store, file } = await canvasAiFixture(({ op, payload }) => {
      if (op === 'get_doc_review') return { review };
      if (op === 'update_review_annotation') return { review: { ...review, annotations: [{ ...blocker, status: payload.status }] } };
      return {};
    });
    const resolveAnnotation = vi.spyOn(store, 'resolveReviewAnnotation');
    if (action === 'failed dismiss') resolveAnnotation.mockRejectedValueOnce(new Error('Could not save dismissal'));
    await wrapper.get('.canvas-review-trigger').trigger('click');
    await flushPromises();
    const panel = wrapper.get('.canvas-review-panel');
    const card = panel.get('.canvas-review-card');
    const status = () => store.getDocReview(route.agentId, 'atlas', file.path).annotations[0].status;
    const original = file.content;
    if (action === 'stale accept') {
      file.content = original.replace(blocker.quote, 'Typed something else');
      await Vue.nextTick();
      const unchanged = file.content;
      expect(wrapper.vm.applyReviewAnnotation(blocker)).toMatchObject({ applied: false });
      await button(card, t('creation.review.acceptFix')).trigger('click');
      expect(panel.get('.canvas-review-conflict-banner[role="alert"]').text()).toContain(t('creation.canvas.applyConflict'));
      expect(file.content).toBe(unchanged);
      expect(resolveAnnotation).not.toHaveBeenCalled();
    } else if (action === 'undo accept') {
      await button(card, t('creation.review.acceptFix')).trigger('click');
      await flushPromises();
      expect(file.content).toBe(original.replace(blocker.quote, blocker.suggestedReplacement));
      expect(status()).toBe('accepted');
      await button(wrapper.get('.canvas-undo-toast'), t('creation.canvas.undoReplace')).trigger('click');
      await flushPromises();
      expect(resolveAnnotation).toHaveBeenLastCalledWith(route.agentId, 'atlas', file.path, blocker.id, 'open');
    } else {
      await button(card, t('creation.review.dismiss')).trigger('click');
      await flushPromises();
      expect(resolveAnnotation).toHaveBeenCalledExactlyOnceWith(route.agentId, 'atlas', file.path, blocker.id, 'dismissed');
      expect(panel.get('[role="alert"]').text()).toContain('Could not save dismissal');
    }
    expect(status()).toBe('open');
    expect(card.classes()).toContain('is-open');
    if (action !== 'stale accept') expect(file.content).toBe(original);
  });

  it('F3: cancels a late review ACK on the original Agent after switching documents', async () => {
    const { store, wire, wrapper, file } = await canvasAiFixture(() => ({}));
    const ack = deferred();
    let requestA;
    const send = wire.getMockImplementation();
    wire.mockImplementation(request => {
      if (request.op !== 'review_document') return send(request);
      requestA = request;
      void ack.promise.then(() => store.handleCreationResponse({ ...request, type: 'creation_response', ok: true,
        data: { jobId: 'late-review', status: 'running' } }));
      return true;
    });
    await wrapper.get('.canvas-review-trigger').trigger('click');
    await flushPromises();
    await button(wrapper, t('creation.review.start')).trigger('click');
    expect(requestA).toMatchObject({ agentId: route.agentId, payload: { filePath: file.path } });
    const next = { name: 'next.md', path: '/atlas/next.md', content: 'Different document' };
    await wrapper.setProps({ agentId: 'agent-b', file: next });
    if (!wrapper.find('.canvas-review-panel').exists()) await wrapper.get('.canvas-review-trigger').trigger('click');
    ack.resolve();
    await flushPromises();
    expect(wire.mock.calls.map(([request]) => request).filter(request => request.op === 'cancel_ai_job')).toEqual([
      expect.objectContaining({ agentId: route.agentId, payload: { jobId: 'late-review' } }),
    ]);
    expect(store.reviewJobs['late-review']).toBeUndefined();
    expect(store.getDocReview('agent-b', 'atlas', next.path)).toBeNull();
    expect(wrapper.get('.canvas-review-panel').findAll('.canvas-review-card')).toHaveLength(0);
    expect(wrapper.get('.canvas-review-panel').text()).not.toContain(t('creation.review.running'));
  });

  it('F3: a late cancel receipt cannot reopen the configurator after a new review completes', async () => {
    let jobs = 0;
    const { wrapper, store, wire, event } = await canvasAiFixture(({ op }) => (
      op === 'review_document' ? { jobId: `cancel-race-${++jobs}`, status: 'running' } : {}
    ), originalContent, { creationId: '', persistedDocPath: '' });
    const cancelAck = deferred();
    const send = wire.getMockImplementation();
    wire.mockImplementation(request => {
      if (request.op !== 'cancel_ai_job') return send(request);
      void cancelAck.promise.then(() => store.handleCreationResponse({
        ...request, type: 'creation_response', ok: true, data: {},
      }));
      return true;
    });
    await wrapper.get('.canvas-review-trigger').trigger('click');
    await button(wrapper, t('creation.review.start')).trigger('click');
    await flushPromises();
    await button(wrapper, t('creation.review.cancel')).trigger('click');
    await button(wrapper, t('creation.review.start')).trigger('click');
    await flushPromises();
    event('review_complete', { creationId: '', jobId: 'cancel-race-2', overallSummary: 'New results' });
    await Vue.nextTick();
    cancelAck.resolve();
    await flushPromises();
    expect(wrapper.find('.canvas-review-lens-grid').exists()).toBe(false);
    expect(wrapper.get('.canvas-review-summary').text()).toContain('New results');
  });

  it('reconciles an inline completion before the start ACK only for the matching document and job', async () => {
    const { store, event, file } = await canvasAiFixture(() => {
      event('inline_edit_complete', { jobId: 'fast', revisedText: 'Short.' });
      event('inline_edit_complete', { jobId: 'fast', filePath: 'another.md', revisedText: 'Other draft' });
      return { jobId: 'fast', status: 'running' };
    });
    await store.startInlineEdit(route.agentId, { creationId: 'atlas', filePath: file.path, selectedText: 'Old passage' });
    expect(store.inlineEditJobs.fast).toMatchObject({ status: 'completed', revisedText: 'Short.' });
    store.clearAiJob('fast');
    event('inline_edit_complete', { jobId: 'fast', revisedText: 'Late.' });
    expect(store.inlineEditJobs.fast).toBeUndefined();
  });

  it.each(['clearAll', 'clearAiJob', 'reconnect'])('F4/B6: fences AI events after %s', async transition => {
    const { store, event, file } = await canvasAiFixture(({ op }) => ({ jobId: op, status: 'running' }));
    const payload = { creationId: 'atlas', filePath: file.path };
    await store.startInlineEdit(route.agentId, { ...payload, selectedText: 'Old passage' });
    await store.startDocumentReview(route.agentId, { ...payload, scope: 'document' });
    expect(store.inlineEditJobs.inline_edit.status).toBe('running');
    expect(store.reviewJobs.review_document.status).toBe('running');

    if (transition === 'clearAll') store.clearAll();
    else if (transition === 'clearAiJob') {
      store.clearAiJob('inline_edit');
      store.clearAiJob('review_document');
    } else {
      await store.reconcileAfterReconnect(route.agentId);
      expect(store.inlineEditJobs.inline_edit.status).toBe('failed');
      expect(store.reviewJobs.review_document).toBeUndefined();
    }
    const inline = store.inlineEditJobs.inline_edit;
    event('inline_edit_delta', { jobId: 'inline_edit', delta: 'Late text' });
    event('inline_edit_complete', { jobId: 'inline_edit', status: 'completed', revisedText: 'Late rewrite' });
    event('review_complete', { jobId: 'review_document', status: 'completed', annotations: [blocker] });
    if (transition === 'reconnect') {
      expect(store.inlineEditJobs.inline_edit).toBe(inline);
      expect(store.reviewJobs.review_document).toBeUndefined();
      expect(inline.revisedText).toBe('');
    } else {
      expect(store.inlineEditJobs).toEqual({});
      expect(store.reviewJobs).toEqual({});
    }
    expect(store.getDocReview(route.agentId, 'atlas', file.path)).toBeNull();
    expect(store.getDocState(route.agentId, 'atlas', file.path)).toBeNull();
  });

  it.each(['open blocker', 'edited content'])('F5: a clean selection review does not finalize a document with %s', async reason => {
    const documentReview = { jobId: 'document-review', scope: 'document', status: 'completed',
      annotations: reason === 'open blocker' ? [blocker] : [], contentHash: contentHash(originalContent) };
    const { wrapper, file, store, event, selectPassage } = await canvasAiFixture(({ op }) => {
      if (op === 'get_doc_review') return { review: documentReview };
      if (op === 'review_document') return { jobId: 'selection-review', status: 'running', scope: 'selection' };
      return {};
    });
    await wrapper.get('.canvas-review-trigger').trigger('click');
    await flushPromises();
    const panel = wrapper.get('.canvas-review-panel');
    expect(hasMarkFinal(panel)).toBe(reason === 'edited content');
    if (reason === 'edited content') file.content += '\nUnreviewed edit';
    await selectPassage();
    await requestSelectionReview(wrapper);
    event('review_complete', { jobId: 'selection-review', scope: 'selection', status: 'completed', annotations: [] });
    await Vue.nextTick();
    expect(panel.get('.canvas-review-list').text()).toContain(t('creation.review.noIssues'));
    expect(hasMarkFinal(panel)).toBe(false);
    expect(wrapper.emitted('update:doc-status')).toBeUndefined();
    expect(store.getDocReview(route.agentId, 'atlas', file.path)).toEqual(documentReview);
  });

  it('F8: retains the rewritten candidate across a no-op refine and a failed refine retry', async () => {
    let jobs = 0;
    const { wrapper, file, event, wire, selectPassage } = await canvasAiFixture(({ op }) => (
      op === 'inline_edit' ? { jobId: `refine-${++jobs}`, status: 'running' } : {}
    ));
    const originalText = 'Old passage';
    const candidate = 'New passage';
    const complete = async (jobId, originalText) => {
      event('inline_edit_complete', { jobId, originalText, revisedText: candidate });
      await Vue.nextTick();
    };
    await selectPassage();
    const popover = wrapper.get('.canvas-inline-popover');
    const replace = () => button(popover, `✓ ${t('creation.inlineEdit.replace')}`);
    const refine = async instruction => {
      await button(popover, `↻ ${t('creation.inlineEdit.refine')}`).trigger('click');
      const input = popover.get('input');
      await input.setValue(instruction);
      await input.trigger('keydown.enter');
      await flushPromises();
    };
    await button(popover, t('creation.inlineEdit.polish')).trigger('click');
    await flushPromises();
    await complete('refine-1', originalText);
    await refine('Keep this wording');
    await complete('refine-2', candidate);
    expect(replace().element.disabled).toBe(false);
    expect(popover.get('.canvas-diff-del').text()).toBe('Old');
    expect(popover.get('.canvas-diff-add').text()).toBe('New');
    await refine('Make it more direct');
    event('inline_edit_complete', { jobId: 'refine-3', status: 'failed', error: 'Reviewer unavailable' });
    await Vue.nextTick();
    await button(popover, 'Retry').trigger('click');
    await flushPromises();
    const edits = wire.mock.calls.map(([request]) => request).filter(request => request.op === 'inline_edit');
    expect(edits.map(({ payload }) => payload.selectedText)).toEqual([originalText, candidate, candidate, candidate]);
    expect(edits[3].payload.instruction).toBe('Make it more direct');
    await complete('refine-4', candidate);
    await replace().trigger('click');
    expect(file.content).toBe('First line\nNew passage\nLast line');
  });

  it('F9: stages only complete annotations that fit and keeps overflow checked', async () => {
    const annotations = Array.from({ length: 7 }, (_, index) => {
      const id = `note-${index + 1}`;
      return { id, title: id, severity: 'suggestion', status: 'open', lineStart: index + 1,
        comment: `${'Detail '.repeat(60)}end of ${id}` };
    });
    const { wrapper, file } = await canvasAiFixture(({ op }) => (
      op === 'get_doc_review' ? { review: { scope: 'document', status: 'completed', annotations } } : {}
    ));
    await wrapper.get('.canvas-review-trigger').trigger('click');
    await flushPromises();
    const panel = wrapper.get('.canvas-review-panel');
    const cards = panel.findAll('.canvas-review-card');
    expect(cards).toHaveLength(7);
    for (const card of cards) await card.get('input').setValue(true);
    await button(panel, `✦ ${interpolateTranslation('creation.review.sendToSession', { count: 7 })}`).trigger('click');
    expect(context.getCanvasContextRefs(routeKey).map(({ filePath, snippet }) => [filePath, snippet])).toEqual(
      annotations.slice(0, 6).map(({ title, lineStart, comment }) => [file.path, `${lineStart}. [L${lineStart}] ${title}: ${comment}`]),
    );
    expect(cards.filter(card => card.get('input').element.checked).map(card => card.get('.canvas-review-card-title').text()))
      .toEqual(['note-7']);
    expect(panel.get('[role="alert"]').text()).toContain(interpolateTranslation('creation.review.addPartialWarning', { count: 1 }));
  });

  it('R3-1: bounds repetitive lookup and never matches outside the reviewed window', async () => {
    const { applyTextReplacement } = await import('../../web/components/workbench/FileCanvasView.js');
    const repetitive = 'a'.repeat(256 * 1024);
    const start = performance.now();
    const result = applyTextReplacement(repetitive, { originalText: 'aa', revisedText: 'b' });
    expect(performance.now() - start).toBeLessThan(100);
    expect(result).toEqual({ applied: false, content: repetitive, reason: 'ambiguous' });

    const content = 'First line\nSecond line\nThird line';
    const anchor = { originalText: 'First line\nSecond line', revisedText: 'Replacement', lineStart: 1 };
    expect(applyTextReplacement(content, { ...anchor, lineEnd: 1 })).toEqual({ applied: false, content, reason: 'stale' });
    expect(applyTextReplacement(content, { ...anchor, lineEnd: 2 })).toEqual({ applied: true, content: 'Replacement\nThird line' });
    const restricted = 'prior\nReviewed\nother';
    for (const originalText of ['prior\nReviewed', 'prior\nReviewed\nother', 'prior', 'other']) {
      expect(applyTextReplacement(restricted, { originalText, revisedText: 'replacement', lineStart: 2 }))
        .toEqual({ applied: false, reason: 'stale', content: restricted });
    }
    expect(applyTextReplacement(restricted, { originalText: 'prior', revisedText: 'replacement' }))
      .toEqual({ applied: true, content: 'replacement\nReviewed\nother' });

  });

  it.each(['[link](https://example.test\n"A B")', '<a title="A B">label</a>'])('R3-2: rejects hidden source matches in %s while keeping Read-mode Q&A enabled', async markup => {
    const content = `${markup}\n\n**A** B`;
    const { wrapper, file, wire } = await canvasAiFixture(() => ({}), content);
    const paragraph = wrapper.get('.canvas-doc-content p:last-child');
    const anchorNode = paragraph.get('strong').element.firstChild;
    const focusNode = paragraph.element.lastChild;
    expect(paragraph.text()).toBe('A B');
    const selection = vi.spyOn(window, 'getSelection').mockReturnValue({
      isCollapsed: false, anchorNode, focusNode, toString: () => 'A B',
      getRangeAt: () => ({ getBoundingClientRect: () => ({ top: 0, left: 0, width: 20 }) }),
    });
    try {
      await wrapper.get('.canvas-doc-page').trigger('mouseup');
      const popover = wrapper.get('.canvas-reading-qa-popover');
      // Hidden markdown syntax still marks raw offsets unavailable (ambiguous), never targeting hidden syntax:
      const qaPopover = wrapper.findAllComponents({ name: 'CanvasReadingQaPopover' }).find(c => c.props('scope') === 'selection');
      expect(qaPopover.props()).toMatchObject({ selectedText: 'A B', lineStart: undefined, lineEnd: undefined });
      // Yet in Read mode, quick Q&A buttons & question input stay enabled so the reader can always ask AI:
      expect(button(popover, t('creation.readingQa.explain')).element.disabled).toBe(false);
      expect(button(popover, t('creation.readingQa.example')).element.disabled).toBe(false);
      expect(popover.get('.canvas-inline-input').element.disabled).toBe(false);
      expect(popover.get('.canvas-ref-btn').element.disabled).toBe(false);
      expect(file.content).toBe(content);
      expect(wire).not.toHaveBeenCalled();
    } finally {
      selection.mockRestore();
    }
  });

  it('Reading mode selection Q&A streams answers and Study AI menu launches whole-doc Q&A panel directly', async () => {
    const content = '# 中医基础\n\n**辨证论治**是中医学的核心诊疗原则。';
    const { wrapper, store: creationsStore, wire } = await canvasAiFixture((msg) => {
      if (msg.op === 'reading_qa') {
        return { jobId: `qa-${msg.payload?.preset || 'custom'}`, status: 'running' };
      }
      return {};
    }, content, { category: 'study' });

    // 1. Selecting formatted text in Read mode opens Reading Q&A and streams answer on quick button click
    const paragraph = wrapper.get('.canvas-doc-content p');
    const anchorNode = paragraph.get('strong').element.firstChild;
    const selection = vi.spyOn(window, 'getSelection').mockReturnValue({
      isCollapsed: false, anchorNode, focusNode: anchorNode, toString: () => '辨证论治',
      getRangeAt: () => ({ getBoundingClientRect: () => ({ top: 10, left: 10, width: 40 }) }),
    });
    try {
      await wrapper.get('.canvas-doc-page').trigger('mouseup');
      const popover = wrapper.get('.canvas-reading-qa-popover:not(.is-doc-panel)');
      await button(popover, t('creation.readingQa.explain')).trigger('click');
      await Vue.nextTick();
      expect(wire).toHaveBeenCalledWith(expect.objectContaining({
        op: 'reading_qa',
        payload: expect.objectContaining({
          scope: 'selection',
          preset: 'explain',
          selectedText: '辨证论治',
        }),
      }));
      creationsStore.handleCreationEvent({
        agentId: 'agent-a',
        event: { type: 'reading_qa_tool', jobId: 'qa-explain', toolName: 'WebSearch', summary: '辨证论治' },
      });
      creationsStore.handleCreationEvent({
        agentId: 'agent-a',
        event: { type: 'reading_qa_delta', jobId: 'qa-explain', delta: '简单来说，就是先辨明证候再定治法。' },
      });
      creationsStore.handleCreationEvent({
        agentId: 'agent-a',
        event: { type: 'reading_qa_complete', jobId: 'qa-explain', status: 'completed', answer: '简单来说，就是先辨明证候再定治法。', toolsUsed: [{ name: 'WebSearch', summary: '辨证论治' }] },
      });
      await Vue.nextTick();
      expect(popover.text()).toContain('简单来说，就是先辨明证候再定治法。');
      expect(popover.text()).toContain(t('creation.readingQa.usedWeb'));
    } finally {
      selection.mockRestore();
    }

    // 2. Clicking an action in the Study AI toolbar menu immediately runs whole-document Q&A panel
    await wrapper.get('.canvas-study-trigger').trigger('click');
    const studyMenu = wrapper.get('.canvas-study-menu');
    expect(studyMenu.text()).toContain(t('creation.study.action.qaDesc'));
    const qaBtn = studyMenu.findAll('button').find(b => b.text().includes(t('creation.study.action.qa')));
    expect(qaBtn).toBeDefined();
    await qaBtn.trigger('click');
    await Vue.nextTick();
    expect(wire).toHaveBeenCalledWith(expect.objectContaining({
      op: 'reading_qa',
      payload: expect.objectContaining({
        scope: 'document',
        preset: 'study_qa',
        category: 'study',
      }),
    }));
    const docPanel = wrapper.get('.canvas-reading-qa-popover.is-doc-panel');
    creationsStore.handleCreationEvent({
      agentId: 'agent-a',
      event: { type: 'reading_qa_complete', jobId: 'qa-study_qa', status: 'completed', answer: '1. 什么是辨证论治？', toolsUsed: [] },
    });
    await Vue.nextTick();
    expect(docPanel.text()).toContain('什么是辨证论治？');
  });

  it('Reading Q&A reconciles completion-before-ACK, strips images, hides failed partial output, and bounds long follow-up history', async () => {
    let resolveStart;
    const content = '# Test\n\n**Alpha** passage and **Beta** passage.';
    const { wrapper, store: creationsStore, wire } = await canvasAiFixture((msg) => {
      if (msg.op === 'reading_qa' && msg.payload?.preset === 'explain') {
        return new Promise((resolve) => { resolveStart = resolve; });
      }
      if (msg.op === 'reading_qa') {
        return { jobId: 'qa-followup', status: 'running' };
      }
      return {};
    }, content, { category: 'study' });

    // 1. Completion-before-ACK even after >128 progress deltas overflow the progress buffer
    const qaPromise = creationsStore.startReadingQa('agent-a', {
      scope: 'selection', preset: 'explain', selectedText: 'Alpha',
    });
    await vi.waitFor(() => expect(resolveStart).toBeTypeOf('function'));
    for (let i = 0; i < 135; i++) {
      creationsStore.handleCreationEvent({
        agentId: 'agent-a',
        event: { type: 'reading_qa_delta', jobId: 'qa-early', delta: '.' },
      });
    }
    creationsStore.handleCreationEvent({
      agentId: 'agent-a',
      event: { type: 'reading_qa_complete', jobId: 'qa-early', status: 'completed', answer: 'Early answer ![pixel](https://evil.test/p.png)', toolsUsed: [] },
    });
    resolveStart({ jobId: 'qa-early', status: 'running' });
    await qaPromise;
    expect(creationsStore.readingQaJobs['qa-early']).toMatchObject({
      status: 'completed',
      answer: 'Early answer ![pixel](https://evil.test/p.png)',
    });

    // 2. Mount selection Q&A, verify <img> is stripped, failed partial output is NOT actionable, and >8KiB history is bounded
    const paragraph = wrapper.get('.canvas-doc-content p');
    const anchorNode = paragraph.get('strong').element.firstChild;
    const selection = vi.spyOn(window, 'getSelection').mockReturnValue({
      isCollapsed: false, anchorNode, focusNode: anchorNode, toString: () => 'Alpha',
      getRangeAt: () => ({ getBoundingClientRect: () => ({ top: 10, left: 10, width: 40 }) }),
    });
    try {
      await wrapper.get('.canvas-doc-page').trigger('mouseup');
      const popover = wrapper.get('.canvas-reading-qa-popover:not(.is-doc-panel)');
      await button(popover, t('creation.readingQa.example')).trigger('click');
      await Vue.nextTick();
      const longAnswer = `${'中'.repeat(3500)} ![img](https://evil.test/x.png)`;
      creationsStore.handleCreationEvent({
        agentId: 'agent-a',
        event: { type: 'reading_qa_complete', jobId: 'qa-followup', status: 'completed', answer: longAnswer, toolsUsed: [] },
      });
      await Vue.nextTick();
      // External <img> stripped
      expect(popover.find('img').exists()).toBe(false);
      // Submit follow-up: history entry MUST be <= 8 KiB UTF-8 bytes
      const input = popover.get('.canvas-inline-input');
      await input.setValue('继续展开');
      await input.trigger('keydown', { key: 'Enter' });
      await Vue.nextTick();
      const followCall = wire.mock.calls.at(-1)[0];
      expect(followCall.op).toBe('reading_qa');
      for (const h of followCall.payload.history) {
        expect(Buffer.byteLength(h.content, 'utf8')).toBeLessThanOrEqual(8 * 1024);
      }
      // Fail the follow-up after a partial delta: failed partial text must NOT overwrite completed answer
      creationsStore.handleCreationEvent({
        agentId: 'agent-a',
        event: { type: 'reading_qa_delta', jobId: 'qa-followup', delta: 'PARTIAL_BROKEN' },
      });
      creationsStore.handleCreationEvent({
        agentId: 'agent-a',
        event: { type: 'reading_qa_complete', jobId: 'qa-followup', status: 'failed', error: 'timeout' },
      });
      await Vue.nextTick();
      expect(popover.text()).not.toContain('PARTIAL_BROKEN');
    } finally {
      selection.mockRestore();
    }
  });

  it('R3-2: checks repeated unclosed link candidates without rescanning suffixes', async () => {
    const { isInsideHiddenMarkdownSyntax } = await import('../../web/components/workbench/FileCanvasView.js');
    const content = `${']('.repeat(65536)}A B`;
    const start = performance.now();
    expect(isInsideHiddenMarkdownSyntax(content, content.length - 3, content.length)).toBe(false);
    expect(performance.now() - start).toBeLessThan(100);
    const escaped = '[label](https://example.test/a\\)b\n"A B (title)")';
    expect(isInsideHiddenMarkdownSyntax(escaped, escaped.indexOf('A B'), escaped.indexOf('A B') + 3)).toBe(true);
    const blankLine = '[label](url\n\n"A B")';
    expect(isInsideHiddenMarkdownSyntax(blankLine, blankLine.indexOf('A B'), blankLine.indexOf('A B') + 3)).toBe(false);
  });

  it.each(['save', 'navigate', 'unmount'])('R3-3: failed durable Accept never publishes provisional text during %s', async action => {
    const review = { jobId: 'durable', scope: 'document', status: 'completed', annotations: [blocker],
      contentHash: contentHash(originalContent) };
    const saved = vi.fn();
    const { wrapper, store, file } = await canvasAiFixture(({ op }) => op === 'get_doc_review' ? { review } : {},
      originalContent, { onSave: () => saved(file.content) });
    const response = deferred();
    const resolve = vi.spyOn(store, 'resolveReviewAnnotation').mockReturnValueOnce(response.promise);
    file.isDirty = true;
    await wrapper.get('.canvas-review-trigger').trigger('click');
    await flushPromises();
    const card = wrapper.get('.canvas-review-card');
    const accept = button(card, t('creation.review.acceptFix'));
    await accept.trigger('click');
    expect(accept.element.disabled).toBe(true);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(file.content).toBe(originalContent);
    expect(wrapper.emitted('update:content')).toBeUndefined();
    if (action === 'save') {
      await wrapper.get('.canvas-save-btn').trigger('click');
      expect(saved).toHaveBeenCalledExactlyOnceWith(originalContent);
    } else if (action === 'navigate') {
      await wrapper.setProps({ file: { ...file, path: 'docs/other.md' } });
    } else {
      wrapper.unmount();
    }
    response.reject(new Error('Could not save acceptance'));
    await flushPromises();
    expect(file.content).toBe(originalContent);
    expect(wrapper.emitted('update:content')).toBeUndefined();
    if (action === 'save') {
      expect(wrapper.find('.canvas-undo-toast').exists()).toBe(false);
      expect(card.classes()).toContain('is-open');
      expect(wrapper.get('.canvas-review-panel [role="alert"] span').text()).toBe('Could not save acceptance');
    }
  });

  it('R3-3: reopens a committed acceptance without overwriting text typed while it was pending', async () => {
    const review = { jobId: 'durable', scope: 'document', status: 'completed', annotations: [blocker] };
    const { wrapper, store, file } = await canvasAiFixture(({ op }) => op === 'get_doc_review' ? { review } : {});
    const response = deferred();
    const resolve = vi.spyOn(store, 'resolveReviewAnnotation').mockReturnValueOnce(response.promise);
    await wrapper.get('.canvas-review-trigger').trigger('click');
    await flushPromises();
    await button(wrapper, t('creation.review.acceptFix')).trigger('click');
    file.content += '\nTyped during the request';
    await Vue.nextTick();
    response.resolve();
    await flushPromises();
    expect(file.content).toBe(`${originalContent}\nTyped during the request`);
    expect(resolve.mock.calls).toEqual(['accepted', 'open'].map(status => [route.agentId, 'atlas', file.path, blocker.id, status]));
    expect(wrapper.get('.canvas-review-conflict-banner').exists()).toBe(true);
  });

  it('keeps the accepted review and undo snapshot if a writing lock blocks undo before or during reopening', async () => {
    const review = { jobId: 'durable', scope: 'document', status: 'completed', annotations: [blocker] };
    const { wrapper, store, file } = await canvasAiFixture(({ op }) => op === 'get_doc_review' ? { review } : {});
    const resolve = vi.spyOn(store, 'resolveReviewAnnotation');
    await wrapper.get('.canvas-review-trigger').trigger('click');
    await flushPromises();
    await button(wrapper, t('creation.review.acceptFix')).trigger('click');
    await flushPromises();
    const guard = vi.spyOn(wrapper.vm.writing, 'guard').mockReturnValue(false);
    await wrapper.vm.undoLastReplacement();
    expect(resolve.mock.calls.map(args => args[4])).toEqual(['accepted']);
    guard.mockReturnValueOnce(true);
    await wrapper.vm.undoLastReplacement();
    expect(resolve.mock.calls.map(args => args[4])).toEqual(['accepted', 'open', 'accepted']);
    expect(file.content).toBe(originalContent.replace(blocker.quote, blocker.suggestedReplacement));
    guard.mockReturnValue(true);
    await wrapper.vm.undoLastReplacement();
    expect(file.content).toBe(originalContent);
  });

  it.each(['different doc with identical content', 'new typing', 'open failure'])('R3-4: durable Undo preserves the buffer on %s', async scenario => {
    const review = { jobId: 'durable', scope: 'document', status: 'completed', annotations: [blocker] };
    const { wrapper, store, file } = await canvasAiFixture(({ op }) => op === 'get_doc_review' ? { review } : {});
    const resolve = vi.spyOn(store, 'resolveReviewAnnotation');
    await wrapper.get('.canvas-review-trigger').trigger('click');
    await flushPromises();
    await button(wrapper, t('creation.review.acceptFix')).trigger('click');
    await flushPromises();
    const post = originalContent.replace(blocker.quote, blocker.suggestedReplacement);
    expect(file.content).toBe(post);
    const response = deferred();
    resolve.mockReturnValueOnce(response.promise);
    const undo = button(wrapper, t('creation.canvas.undoReplace'));
    await undo.trigger('click');
    expect(undo.element.disabled).toBe(true);
    await wrapper.vm.undoLastReplacement();
    expect(resolve.mock.calls.map(args => args[4])).toEqual(['accepted', 'open']);
    const newFile = { ...file, path: 'docs/other.md' };
    if (scenario === 'different doc with identical content') {
      await wrapper.setProps({ file: newFile });
      expect(wrapper.find('.canvas-undo-toast').exists()).toBe(false);
    } else if (scenario === 'new typing') {
      file.content += '\nMore text';
      await Vue.nextTick();
    }
    if (scenario === 'open failure') response.reject(new Error('Unable to reopen'));
    else response.resolve();
    await flushPromises();
    expect(wrapper.emitted('update:content')).toEqual([[post]]);
    if (scenario === 'open failure') {
      expect(file.content).toBe(post);
      expect(wrapper.get('.canvas-undo-toast[role="alert"]').text()).toContain(t('creation.review.reopenFailed'));
      expect(resolve).toHaveBeenCalledTimes(2);
    } else {
      expect(resolve.mock.calls.slice(1)).toEqual(['open', 'accepted'].map(status => [route.agentId, 'atlas', file.path, blocker.id, status]));
      expect(newFile.content).toBe(post);
      expect(file.content).toBe(scenario === 'new typing' ? `${post}\nMore text` : post);
    }
  });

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

  it('R3-2: a selection review cannot replace text outside the verified offsets on the same line', async () => {
    const { wrapper, event, file, selectPassage } = await canvasAiFixture(({ op }) => (
      op === 'review_document' ? { jobId: 'selection', scope: 'selection', status: 'running' } : {}
    ), 'First line\nOld passage and untouched text\nLast line');
    await startSelectionReview(selectPassage, wrapper);
    expect(wrapper.vm.reviewSelection).toMatchObject({ rawStart: 11, rawEnd: 22, lineStart: 2, lineEnd: 2 });
    event('review_complete', { jobId: 'selection', scope: 'selection', annotations: [{ ...blocker, quote: 'untouched text' }] });
    await Vue.nextTick();
    await button(wrapper, t('creation.review.acceptFix')).trigger('click');
    expect(wrapper.get('.canvas-review-conflict-banner').exists()).toBe(true);
    expect(file.content).toContain('Old passage and untouched text');
  });

  it('F5: retires a superseded run and shows the latest durable review', async () => {
    const { wrapper, store, event } = await canvasAiFixture(({ op }) => (
      op === 'review_document' ? { jobId: 'older', status: 'running' } : {}
    ));
    await wrapper.get('.canvas-review-trigger').trigger('click');
    await flushPromises();
    await button(wrapper, t('creation.review.start')).trigger('click');
    await flushPromises();
    const latest = { jobId: 'newer', scope: 'document', status: 'completed', annotations: [],
      overallSummary: 'Newer review', contentHash: contentHash(originalContent) };
    event('doc_review_updated', { review: latest });
    event('review_complete', { jobId: 'older', superseded: true, overallSummary: 'Stale review', annotations: [blocker] });
    await Vue.nextTick();
    expect(wrapper.get('.canvas-review-superseded-banner').text()).toBe(t('creation.review.supersededNotice'));
    expect(wrapper.get('.canvas-review-summary').text()).toContain('Newer review');
    expect(wrapper.find('.canvas-review-card').exists()).toBe(false);
    expect(store.reviewJobs.older).toBeUndefined();
    expect(hasMarkFinal(wrapper)).toBe(true);
  });

  it('F6: mounting against a cached review authorizes only the matching UTF-8 revision', async () => {
    const revisionA = `${originalContent}\r\n${'Résumé 🌱 '.repeat(15)}`;
    const revisionB = `${revisionA}\nUnreviewed copy`;
    const review = { jobId: 'durable', scope: 'document', status: 'completed', annotations: [], contentHash: contentHash(revisionA) };
    const { wrapper, file } = await canvasAiFixture(({ op }) => op === 'get_doc_review' ? { review } : {}, revisionB);
    await wrapper.get('.canvas-review-trigger').trigger('click');
    await flushPromises();
    expect(wrapper.get('.canvas-review-list').text()).toContain(t('creation.review.noIssues'));
    expect(hasMarkFinal(wrapper)).toBe(false);
    file.content = revisionA;
    await Vue.nextTick();
    expect(hasMarkFinal(wrapper)).toBe(true);
  });

  it('F6: a durable fix cannot authorize unrelated edits already in the document', async () => {
    const review = { jobId: 'durable', scope: 'document', status: 'completed', annotations: [blocker],
      contentHash: contentHash(originalContent) };
    const { wrapper, file } = await canvasAiFixture(({ op }) => op === 'get_doc_review' ? { review } : {},
      `${originalContent}\nUnreviewed edits`);
    await wrapper.get('.canvas-review-trigger').trigger('click');
    await flushPromises();
    const card = wrapper.get('.canvas-review-card');
    await button(card, t('creation.review.acceptFix')).trigger('click');
    await flushPromises();
    expect(card.classes()).toContain('is-accepted');
    expect(file.content).toContain(blocker.suggestedReplacement);
    expect(hasMarkFinal(wrapper)).toBe(false);
  });

  it('F6: reconnect refreshes cached and running durable review targets before allowing Final', async () => {
    const initial = { jobId: 'cached', scope: 'document', status: 'completed', annotations: [], contentHash: contentHash(originalContent) };
    const runningPath = 'docs/appendix.md';
    const { wrapper, store, wire, file } = await canvasAiFixture(({ op, payload }) => {
      if (op === 'get_doc_review') return { review: initial };
      if (op === 'review_document') return { jobId: payload.filePath === runningPath ? 'running-appendix' : 'running-chapter', status: 'running' };
      return {};
    });
    await wrapper.get('.canvas-review-trigger').trigger('click');
    await flushPromises();
    expect(hasMarkFinal(wrapper)).toBe(true);
    await button(wrapper, t('creation.review.reRun')).trigger('click');
    await button(wrapper, t('creation.review.start')).trigger('click');
    await flushPromises();
    expect(store.reviewJobs['running-chapter'].status).toBe('running');
    await store.startDocumentReview(route.agentId, { creationId: 'atlas', filePath: runningPath, scope: 'document', content: originalContent });
    expect(store.getDocReview(route.agentId, 'atlas', runningPath)).toBeNull();
    const pending = new Map();
    const send = wire.getMockImplementation();
    wire.mockImplementation(request => {
      if (request.op !== 'get_doc_review') return send(request);
      pending.set(request.payload.filePath, request);
      return true;
    });
    const reconnect = store.reconcileAfterReconnect(route.agentId);
    await Vue.nextTick();
    expect([...pending.keys()].sort()).toEqual([runningPath, file.path].sort());
    expect(store.isDocReviewRefreshing(route.agentId, 'atlas', file.path)).toBe(true);
    expect(wrapper.get('.canvas-review-panel').text()).toContain(t('creation.review.refreshing'));
    expect(hasMarkFinal(wrapper)).toBe(false);
    const refreshed = { ...initial, jobId: 'new-durable', annotations: [blocker] };
    for (const [filePath, request] of pending) {
      store.handleCreationResponse({ ...request, type: 'creation_response', ok: true,
        data: { filePath, review: filePath === file.path ? refreshed : { ...initial, jobId: 'running-appendix' } } });
    }
    await reconnect;
    await Vue.nextTick();
    expect(store.isDocReviewRefreshing(route.agentId, 'atlas', file.path)).toBe(false);
    expect(wrapper.get('.canvas-review-panel').text()).not.toContain(t('creation.review.refreshing'));
    expect(wrapper.get('.canvas-review-card-title').text()).toBe(blocker.title);
    expect(hasMarkFinal(wrapper)).toBe(false);
    expect(store.getDocReview(route.agentId, 'atlas', runningPath)?.jobId).toBe('running-appendix');
    expect(store.reviewJobs['running-chapter']).toBeUndefined();
  });

  it('R3-5: failed reconnect refresh locks persisted actions until Retry sync succeeds', async () => {
    const suggestion = { ...blocker, severity: 'suggestion' };
    const review = { jobId: 'cached', scope: 'document', status: 'completed', annotations: [suggestion],
      contentHash: contentHash(originalContent) };
    const { wrapper, store } = await canvasAiFixture(({ op }) => op === 'get_doc_review' ? { review } : {});
    await wrapper.get('.canvas-review-trigger').trigger('click');
    await flushPromises();
    expect(hasMarkFinal(wrapper)).toBe(true);
    const { request } = store;
    let fail = true;
    vi.spyOn(store, 'request').mockImplementation((agentId, op, payload) => {
      if (fail && op === 'get_doc_review') {
        fail = false;
        return Promise.reject(new Error('Reload failed'));
      }
      return request(agentId, op, payload);
    });
    await store.reconcileAfterReconnect(route.agentId);
    await Vue.nextTick();
    const docStale = () => store.isDocReviewStale(route.agentId, 'atlas', 'docs/chapter.md');
    expect(docStale()).toBe(true);
    const banner = wrapper.get('.canvas-review-conflict-banner');
    expect(banner.text()).toContain(t('creation.review.refreshFailed'));
    expect(button(wrapper, t('creation.review.acceptFix')).element.disabled).toBe(true);
    expect(button(wrapper, t('creation.review.dismiss')).element.disabled).toBe(true);
    expect(hasMarkFinal(wrapper)).toBe(false);
    await button(banner, t('creation.review.retryRefresh')).trigger('click');
    await flushPromises();
    expect(docStale()).toBe(false);
    expect(wrapper.find('.canvas-review-conflict-banner').exists()).toBe(false);
    expect(button(wrapper, t('creation.review.acceptFix')).element.disabled).toBe(false);
    expect(hasMarkFinal(wrapper)).toBe(true);
  });

  it.each([true, false])('F9: stages a long note losslessly or not at all (enough slots: %s)', async fits => {
    const comment = `${'🚀'.repeat(600)}${' '.repeat(130)}\n${'👨‍👩‍👧‍👦'.repeat(40)}END  \n  `;
    const annotations = [{ id: 'long', title: 'Long note', comment, lineStart: 1, status: 'open' }];
    const { wrapper } = await canvasAiFixture(({ op }) => op === 'get_doc_review'
      ? { review: { jobId: 'durable', scope: 'document', status: 'completed', annotations } } : {});
    if (!fits) {
      for (let i = 0; i < 5; i += 1) {
        context.addCanvasContextRef(routeKey, { kind: 'doc', filePath: `docs/existing-${i}.md`, snippet: `Reference ${i}` });
      }
    }
    const before = [...context.getCanvasContextRefs(routeKey)];
    await wrapper.get('.canvas-review-trigger').trigger('click');
    await flushPromises();
    const panel = wrapper.get('.canvas-review-panel');
    const checkbox = panel.get('.canvas-review-card input');
    await checkbox.setValue(true);
    await button(panel, `✦ ${interpolateTranslation('creation.review.sendToSession', { count: 1 })}`).trigger('click');
    const after = context.getCanvasContextRefs(routeKey);
    if (fits) {
      expect(after).toHaveLength(2);
      expect(after.every(ref => Array.from(ref.snippet).length <= 760 && ref.snippet.isWellFormed())).toBe(true);
      expect(after.map(ref => ref.snippet.replace(/^\[Part \d+\/2\] /, '')).join('')).toBe(`1. [L1] Long note: ${comment}`);
      expect(checkbox.element.checked).toBe(false);
    } else {
      expect(before).toHaveLength(5);
      expect(after).toEqual(before);
      expect(checkbox.element.checked).toBe(true);
      expect(panel.get('[role="alert"]').text()).toContain(interpolateTranslation('creation.review.addPartialWarning', { count: 1 }));
    }
  });

  it('R3-9: hides Refine for an empty rewrite but keeps Replace and Discard enabled', async () => {
    const { wrapper, file, event, selectPassage } = await canvasAiFixture(({ op }) => (
      op === 'inline_edit' ? { jobId: 'delete', status: 'running' } : {}
    ));
    await selectPassage();
    const popover = wrapper.get('.canvas-inline-popover');
    await button(popover, t('creation.inlineEdit.polish')).trigger('click');
    await flushPromises();
    event('inline_edit_complete', { jobId: 'delete', revisedText: '' });
    await Vue.nextTick();
    expect(popover.get('.canvas-diff-del').text()).toBe('Old passage');
    expect(popover.find('.canvas-diff-add').exists()).toBe(false);
    expect(popover.findAll('button').some(item => item.text().includes(t('creation.inlineEdit.refine')))).toBe(false);
    const replace = button(popover, `✓ ${t('creation.inlineEdit.replace')}`);
    expect(replace.element.disabled).toBe(false);
    expect(button(popover, `✕ ${t('creation.inlineEdit.discard')}`).element.disabled).toBe(false);
    await replace.trigger('click');
    expect(file.content).toBe('First line\n\nLast line');
  });

  it('M4: displays the standalone reviewed line range from the completion event', async () => {
    const { wrapper, event, wire } = await canvasAiFixture(({ op }) => (
      op === 'review_document' ? { jobId: 'standalone', status: 'running' } : {}
    ), originalContent, { creationId: '', persistedDocPath: '' });
    await wrapper.get('.canvas-review-trigger').trigger('click');
    await button(wrapper, t('creation.review.start')).trigger('click');
    await flushPromises();
    event('review_complete', { jobId: 'standalone', creationId: '', truncated: true, reviewedLines: { start: 1, end: 42 } });
    await Vue.nextTick();
    expect(wrapper.get('.canvas-review-truncated-banner').text()).toBe(interpolateTranslation('creation.review.truncatedWarning', { end: 42 }));
    expect(wire.mock.calls.map(([request]) => request.op)).not.toContain('get_doc_review');
  });

  it.each([['client_timeout', 'timeout'], ['connection_interrupted', 'reconnected']])(
    'M4: localizes %s in review and inline edit', async (code, key) => {
      const { wrapper, store, selectPassage } = await canvasAiFixture(({ op }) => ({ jobId: op, status: 'running' }),
        originalContent, { creationId: '', persistedDocPath: '' });
      await wrapper.get('.canvas-review-trigger').trigger('click');
      await button(wrapper, t('creation.review.start')).trigger('click');
      await flushPromises();
      await selectPassage();
      await button(wrapper.get('.canvas-inline-popover'), t('creation.inlineEdit.polish')).trigger('click');
      await flushPromises();
      store.failStaleAiJobs(route.agentId, code);
      await Vue.nextTick();
      for (const selector of ['.canvas-review-panel', '.canvas-inline-popover']) {
        expect(wrapper.get(`${selector} [role="alert"]`).text()).toContain(t(`creation.ai.${key}`));
        expect(wrapper.get(selector).text()).not.toContain(code);
      }
    },
  );

  it('deduplicates references, dispatches the canonical reference, and evicts only the oldest item on the same route', () => {
    const { addCanvasContextRef, getCanvasContextRefs, removeCanvasContextRef, clearCanvasContextRefs } = context;
    const listener = vi.fn();
    window.addEventListener('canvas-context-added', listener, { once: true });
    const first = addCanvasContextRef(` ${routeKey} `, { kind: 'doc', filePath: '/atlas/intro.md', snippet: 'Intro' });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener.mock.calls[0][0].detail).toEqual({ routeKey, ref: first });
    expect(addCanvasContextRef(routeKey, { kind: 'doc', filePath: '/atlas/intro.md', snippet: ' Intro ' }).id).toBe(first.id);
    expect(getCanvasContextRefs(routeKey)).toHaveLength(1);

    const isolated = addCanvasContextRef(otherRoute, { kind: 'image', filePath: '/atlas/cover.png' });
    const newest = Array.from({ length: 6 }, (_, i) => addCanvasContextRef(routeKey, {
      kind: 'video', filePath: '/atlas/trailer.mp4', timestampSec: i,
    }));
    expect(getCanvasContextRefs(routeKey)).toEqual(newest);
    removeCanvasContextRef(routeKey, newest[2].id);
    expect(getCanvasContextRefs(routeKey)).toEqual(newest.filter((_, i) => i !== 2));
    clearCanvasContextRefs(routeKey);
    expect(getCanvasContextRefs(routeKey)).toEqual([]);
    expect(getCanvasContextRefs(otherRoute)).toEqual([isolated]);
  });

  it('formats timestamps and exact Markdown quote blocks for documents, images, and video', () => {
    const { formatTimestampLabel, formatCanvasContextPrefix } = context;
    expect([0, 65.9, 3661, -1, NaN].map(formatTimestampLabel)).toEqual(['00:00', '01:05', '01:01:01', '00:00', '00:00']);
    expect(formatCanvasContextPrefix([])).toBe('');
    expect(formatCanvasContextPrefix([
      { kind: 'doc', filePath: '/atlas/intro.md', lineStart: 2, lineEnd: 3, snippet: 'First\nSecond' },
      { kind: 'image', filePath: '/atlas/cover.png' },
      { kind: 'video', filePath: '/atlas/trailer.mp4', timestampSec: 65 },
    ])).toBe('> [Canvas Doc] `/atlas/intro.md` (L2-L3)\n> First\n> Second\n\n'
      + '> [Canvas Image] `/atlas/cover.png`\n\n> [Canvas Video] `/atlas/trailer.mp4` @ 01:05');
  });

  it('neutralizes mentions in each Canvas reference field without changing user mention routing', () => {
    for (const ref of [
      { kind: 'image', filePath: '/atlas/cover @bot.png' },
      { kind: 'image', fileName: 'cover @bot.png' },
      { kind: 'video', filePath: '/atlas/trailer.mp4', timestampLabel: '01:05 @bot' },
      { kind: 'doc', filePath: '/atlas/intro.md', snippet: 'First line\r\n@bot second line' },
    ]) {
      const prefix = context.formatCanvasContextPrefix([ref]);
      expect(prefix).toContain('@\u200Bbot');
      expect(parseMentions(prefix)).toEqual([]);
      expect(parseMentions(`${prefix}\n\nPlease review this @alice`)).toEqual(['alice']);
    }
  });

  it('neutralizes Canvas references even when an @ is adjacent to a slash, punctuation or Unicode', () => {
    const prefix = context.formatCanvasContextPrefix([{
      kind: 'doc', filePath: 'notes/@editor.md', snippet: '(@reviewer) 中文@writer',
    }]);
    expect(prefix).toContain('notes/@\u200Beditor.md');
    expect(prefix).toContain('(@\u200Breviewer) 中文@\u200Bwriter');
    expect(parseMentions(prefix)).toEqual([]);
    expect(parseMentions(`${prefix}\n\nAsk @alice and @bob`)).toEqual(['alice', 'bob']);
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
    [String.raw`/repo/team\docs/README.md`, 'notes.md', String.raw`/repo/team\docs/notes.md`],
    ['repo/README.md', 'chapter%5Cdraft.md', String.raw`repo/chapter\draft.md`],
    [String.raw`\\host\share\docs\README.md`, 'chapter%5Cdraft.md', '//host/share/docs/chapter/draft.md'],
    ['//host/share/docs/README.md', 'notes.md', '//host/share/docs/notes.md'],
    ['//host/share/docs/../docs/README.md', '../../../notes.md', '//host/share/notes.md'],
    [String.raw`C:\docs\README.md`, '../../notes.md', 'C:/notes.md'],
    ['C:/docs/README.md', 'chapter%5Cdraft.md', 'C:/docs/chapter/draft.md'],
  ])('R7-F3: resolves Canvas links from %s with target %s', async (path, href, targetPath) => {
    const file = { name: 'README.md', path, content: `[Notes](${href})` };
    const wrapper = render(FileCanvasView, { props: { routeKey, file } });
    await wrapper.get('.canvas-doc-content a').trigger('click');
    expect(wrapper.emitted('open-relative-link')).toEqual([[expect.objectContaining({ targetPath })]]);
  });

  it.each([['png', 'img', 'load'], ['mp4', 'video', 'loadeddata']])(
    'correlates late %s media events with the emitting DOM node, not the current file',
    async (ext, tag, loadEvent) => {
      const file = Vue.reactive({ name: `old.${ext}`, path: `/atlas/old.${ext}`, blobUrl: '/api/preview/old' });
      const wrapper = render(FileCanvasView, { props: { routeKey, file } });
      const media = wrapper.get(tag);
      const old = { path: file.path, url: file.blobUrl };
      expect(media.attributes()).toMatchObject({ 'data-canvas-path': old.path, 'data-canvas-url': old.url });
      // The input changes before Vue patches the DOM node whose resource finished loading.
      Object.assign(file, { name: `new.${ext}`, path: `/atlas/new.${ext}`, blobUrl: '/api/preview/new' });
      const loaded = media.trigger(loadEvent);
      const failed = media.trigger('error');
      await Promise.all([loaded, failed]);
      expect(wrapper.emitted('media-load')).toEqual([[old]]);
      expect(wrapper.emitted('media-error')).toEqual([[old]]);
      expect(wrapper.get(tag).attributes('data-canvas-path')).toBe(file.path);
    },
  );

  it('classifies supported documents, images and videos but not source files or archives', async () => {
    const { isCanvasSupportedFile } = await import('../../web/components/workbench/FileCanvasView.js');
    for (const [kind, extensions] of [['doc', ['md', 'txt']], ['image', ['png', 'svg', 'webp']], ['video', ['mp4', 'webm']], [null, ['js', 'json', 'zip']]]) {
      for (const ext of extensions) expect(isCanvasSupportedFile(`atlas.${ext}`), ext).toBe(kind);
    }
    expect(isCanvasSupportedFile({ path: '/atlas/README.MD' })).toBe('doc');
  });

  it('reads sanitized Markdown, navigates its TOC, and edits, references and saves a selection', async () => {
    const file = Vue.reactive({ name: 'intro.md', path: '/atlas/intro.md', content: `# Atlas\n\n## Opening\n\n**Bold**\n\n${hostileHtml}` });
    const wrapper = render(FileCanvasView, { props: { routeKey, file, 'onUpdate:content': content => {
      file.content = content;
      file.isDirty = true;
    } } });
    const reader = wrapper.get('.canvas-doc-content');
    expect(reader.get('h1').text()).toBe('Atlas');
    expect(reader.get('h2').text()).toBe('Opening');
    expect(reader.get('strong').text()).toBe('Bold');
    expect(reader.find('img').exists()).toBe(false);
    const unresolved = reader.get('button.canvas-rel-media-link');
    expect(unresolved.attributes('data-workspace-href')).toBe('/atlas/cover.png');
    await unresolved.trigger('click');
    expect(wrapper.emitted('open-relative-link')).toEqual([[{ targetPath: '/atlas/cover.png', rawHref: '/atlas/cover.png', kind: 'image' }]]);
    const resolveMediaUrl = vi.fn(path => path === '/atlas/cover.png' ? '/api/preview/atlas-cover?token=fixture' : '');
    await wrapper.setProps({ resolveMediaUrl });
    expect(resolveMediaUrl).toHaveBeenCalledWith('/atlas/cover.png');
    expect(reader.get('img').attributes()).toMatchObject({
      src: '/api/preview/atlas-cover?token=fixture', 'data-workspace-src': '/atlas/cover.png',
    });
    expect(reader.find('img[src="./cover.png"]').exists()).toBe(false);
    expect(reader.get('a').text()).toBe('Unsafe link');
    expect(reader.html()).not.toMatch(/<script|onerror|javascript:/i);

    await wrapper.get(`button[title="${t('creation.canvas.toc')}"]`).trigger('click');
    const entries = wrapper.findAll('.canvas-toc-item');
    expect(entries.map(item => item.text())).toEqual(['Atlas', 'Opening']);
    expect(entries[1].classes()).toContain('canvas-toc-level-2');
    await button(wrapper, t('creation.canvas.edit')).trigger('click');
    const editor = wrapper.get('textarea.canvas-doc-editor');
    expect(wrapper.find('.canvas-doc-content').exists()).toBe(false);
    await entries[1].trigger('click');
    expect(editor.element.value.slice(editor.element.selectionStart, editor.element.selectionEnd)).toBe('## Opening');
    const draft = '# Atlas revised\n\nFirst line\nSecond line';
    await editor.setValue(draft);
    expect(wrapper.emitted('update:content')).toEqual([[draft]]);
    editor.element.setSelectionRange(draft.indexOf('First line'), draft.length);
    await editor.trigger('select');
    await wrapper.get('.canvas-ref-btn').trigger('click');
    expect(context.getCanvasContextRefs(routeKey)).toMatchObject([
      { kind: 'doc', filePath: file.path, snippet: 'First line\nSecond line', lineStart: 3, lineEnd: 4 },
    ]);
    await wrapper.get('.canvas-save-btn').trigger('click');
    expect(wrapper.emitted('save')).toEqual([[]]);
    await button(wrapper, t('creation.canvas.read')).trigger('click');
    expect(wrapper.find('textarea').exists()).toBe(false);
    expect(wrapper.get('.canvas-doc-content h1').text()).toBe('Atlas revised');
  });

  it('zooms and references images, and displays text SVG only in safe image mode', async () => {
    const file = { name: 'cover.png', path: '/atlas/cover.png', blobUrl: 'blob:cover' };
    const wrapper = render(FileCanvasView, { props: { routeKey, file } });
    const image = wrapper.get('.canvas-image-stage img');
    expect(image.attributes('src')).toBe(file.blobUrl);
    const viewport = wrapper.get('.canvas-image-viewport');
    const readout = () => wrapper.find('.canvas-zoom-readout');
    expect(viewport.classes()).toContain('is-fit');
    expect(readout().exists()).toBe(false);
    await viewport.trigger('dblclick');
    expect(readout().text()).toBe('100%');
    expect(viewport.classes()).not.toContain('is-fit');
    await viewport.trigger('dblclick');
    expect(viewport.classes()).toContain('is-fit');
    expect(readout().exists()).toBe(false);

    const stage = wrapper.get('.canvas-image-stage');
    await stage.trigger('wheel', { deltaY: -100 });
    expect(readout().exists()).toBe(false);
    await stage.trigger('wheel', { ctrlKey: true, deltaY: -100 });
    expect(readout().text()).toBe('115%');
    expect(image.element.style.transform).toBe('scale(1.15)');
    await stage.trigger('wheel', { ctrlKey: true, deltaY: 100 });
    expect(readout().text()).toBe('100%');
    await stage.trigger('wheel', { ctrlKey: true, deltaY: -100 });
    await openCanvasOverflowAction(wrapper, t('creation.canvas.actualSize'));
    expect(readout().text()).toBe('100%');
    expect(image.element.style.transform).toBe('scale(1)');
    await openCanvasOverflowAction(wrapper, t('creation.canvas.fit'));
    expect(viewport.classes()).toContain('is-fit');
    expect(readout().exists()).toBe(false);
    await wrapper.get('.canvas-ref-btn').trigger('click');
    expect(context.getCanvasContextRefs(routeKey)).toMatchObject([{ kind: 'image', filePath: file.path }]);

    const svg = '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(2)</script><circle r="3"/></svg>';
    await wrapper.setProps({ file: { path: '/atlas/drawing.svg', name: 'drawing.svg', fileType: 'text', content: svg } });
    const preview = wrapper.get('.canvas-image-stage .svg-preview-container');
    expect(preview.get('img').attributes('src')).toBe(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`);
    expect(wrapper.find('.canvas-image-stage svg, .canvas-image-stage script, .canvas-image-stage [onload]').exists()).toBe(false);
  });

  it('uses native video controls and adds, seeks, references and deletes timestamp markers', async () => {
    const file = { name: 'trailer.webm', path: '/atlas/trailer.webm', blobUrl: 'blob:trailer' };
    const wrapper = render(FileCanvasView, { props: { routeKey, file } });
    const video = wrapper.get('video[controls]');
    expect(video.attributes('src')).toBe(file.blobUrl);
    expect(wrapper.find('.canvas-rate-select').exists()).toBe(false);
    video.element.currentTime = 65.8;
    await video.trigger('timeupdate');
    expect(wrapper.get('.canvas-ref-btn').text()).toContain('@ 01:05');
    await wrapper.get('.canvas-ref-btn').trigger('click');
    expect(context.getCanvasContextRefs(routeKey)).toMatchObject([
      { kind: 'video', filePath: file.path, timestampSec: 65, timestampLabel: '01:05' },
    ]);
    const add = button(wrapper, `+ ${t('creation.canvas.addBookmark')}`);
    await add.trigger('click');
    await add.trigger('click');
    expect(wrapper.findAll('.canvas-video-marker')).toHaveLength(1);
    video.element.currentTime = 0;
    await video.trigger('timeupdate');
    const jump = wrapper.get('.canvas-marker-jump');
    expect(jump.text()).toBe('01:05');
    await jump.trigger('click');
    expect(video.element.currentTime).toBe(65);
    await wrapper.get('.canvas-marker-remove').trigger('click');
    expect(wrapper.find('.canvas-video-marker').exists()).toBe(false);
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

  it('auto-attaches only a Creation selection and consumes it only after successful send', async () => {
    const { wrapper: canvas, selectPassage, file } = await canvasAiFixture(() => ({}), undefined, { selectionScope: 'workspace' });
    const ChatInput = await configureComposerRoute();
    const sendFn = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    const composer = render(ChatInput, { translate: interpolateTranslation, props: { canvasRouteKey: routeKey, sendFn } });
    const otherComposer = render(ChatInput, { props: { canvasRouteKey: otherRoute, sendFn } });
    const editor = await selectPassage();
    const chips = () => composer.findAll('.canvas-context-chip');
    expect(chips()).toHaveLength(1);
    expect(chips()[0].text()).toContain('Old passage');
    expect(otherComposer.find('.canvas-context-chip').exists()).toBe(false);
    const send = composer.get('button.send-btn');
    expect(send.element.disabled).toBe(true); // a selection alone is not a request
    await composer.get('textarea').setValue('Tighten this.');
    await send.trigger('click');
    expect(sendFn.mock.calls[0][0]).toContain('> [Before selection]\n> First line\n> [Selected text]\n> Old passage\n> [After selection]\n> Last line\n\nTighten this.');
    expect(chips()).toHaveLength(1);
    await send.trigger('click');
    expect(chips()).toHaveLength(0);
    await editor.trigger('select'); // the already-consumed range cannot reappear
    expect(chips()).toHaveLength(0);
    editor.element.setSelectionRange(0, 'First line'.length);
    await editor.trigger('select');
    expect(chips()[0].text()).toContain('First line');
    await composer.get('textarea').setValue('/help');
    expect(chips()).toHaveLength(0);
    await composer.get('textarea').setValue('No selection, please.');
    await chips()[0].get('button').trigger('click');
    await editor.trigger('select');
    await send.trigger('click');
    expect(sendFn.mock.lastCall[0]).toBe('No selection, please.');
    await selectPassage();
    expect(chips()).toHaveLength(1);
    await canvas.setProps({ file: { ...file, path: 'docs/other.md' } });
    expect(chips()).toHaveLength(0);
  });

  it('keeps multiple editor selections for one Session message, independently of the current range', async () => {
    const { wrapper: canvas, selectPassage, file } = await canvasAiFixture(() => ({}), undefined, { selectionScope: 'workspace' });
    const ChatInput = await configureComposerRoute();
    const sendFn = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    const composer = render(ChatInput, { translate: interpolateTranslation, props: { canvasRouteKey: routeKey, sendFn } });
    const editor = await selectPassage();
    const select = async (text) => {
      const start = file.content.indexOf(text);
      editor.element.setSelectionRange(start, start + text.length);
      await editor.trigger('select');
    };
    const keep = () => button(canvas, t('creation.canvas.keepSelection'), '.canvas-inline-popover button').trigger('click');
    const refs = () => context.getCanvasContextRefs(routeKey);
    await keep();
    await select('Old passage');
    expect(refs().map(ref => ref.snippet)).toEqual(['Old passage']);
    await select('First line');
    await keep();
    await select('Last line');
    expect(refs().map(ref => ref.snippet)).toEqual(['Old passage', 'First line', 'Last line']);
    await composer.findAll('.canvas-context-chip')[1].get('button').trigger('click');
    await composer.get('textarea').setValue('Compare these passages.');
    const send = composer.get('button.send-btn');
    await send.trigger('click');
    expect(refs().map(ref => ref.snippet)).toEqual(['Old passage', 'Last line']);
    const message = sendFn.mock.lastCall[0];
    expect(message).toContain('[Creation Selection 1] `docs/chapter.md` (L2)');
    expect(message).toContain('> [Selected text]\n> Old passage\n> [After selection]\n> Last line');
    expect(message).toContain('[Creation Selection 2] `docs/chapter.md` (L3)');
    expect(message).not.toContain('> [Selected text]\n> First line');
    expect(message).toMatch(/\n\nCompare these passages\.$/);
    await send.trigger('click');
    expect(refs()).toEqual([]);
  });

  it('bounds kept excerpts without dropping any of them or other kinds of reference', () => {
    const sources = Array.from({ length: context.MAX_CANVAS_REFS }, (_, i) => context.addCanvasContextRef(routeKey, {
      kind: 'source', filePath: `/atlas/sources/${i}.md`,
    }));
    const stage = i => context.stageCanvasSelection(routeKey, {
      filePath: 'docs/ch.md', snippet: 'Same text', lineStart: 1, lineEnd: 1, rawStart: i * 10, rawEnd: i * 10 + 9,
    });
    const keptIds = Array.from({ length: context.MAX_RETAINED_SELECTIONS }, (_, i) => {
      const ref = stage(i);
      expect(context.retainCanvasSelection(routeKey, ref.id)).toBe('retained');
      return ref.id;
    });
    const newest = stage(keptIds.length);
    expect(context.retainCanvasSelection(otherRoute, newest.id)).toBe('missing');
    expect(context.retainCanvasSelection(routeKey, newest.id)).toBe('limit');
    expect(context.getCanvasContextRefs(routeKey).map(ref => ref.id)).toEqual([
      ...sources.map(ref => ref.id), ...keptIds, newest.id,
    ]);
    context.removeCanvasContextRef(routeKey, keptIds[0]);
    expect(context.retainCanvasSelection(routeKey, newest.id)).toBe('retained');
    expect(context.getCanvasContextRefs(routeKey).filter(ref => ref.retainedSelection)).toHaveLength(keptIds.length);
  });

  it('keeps explicit source references when a long automatic selection is replaced or cleared', () => {
    const sources = Array.from({ length: 6 }, (_, n) => context.addCanvasContextRef(routeKey, {
      kind: 'source', filePath: `/atlas/sources/${n}.md`,
    }));
    const ref = context.stageCanvasSelection(routeKey, { snippet: 'a'.repeat(7999) + '🌟 tail', filePath: '/atlas/ch.md' });
    expect(ref.snippet).toBe('a'.repeat(7999));
    expect(context.formatCanvasContextPrefix([ref])).toContain('> [Selection excerpt truncated]');
    const next = context.stageCanvasSelection(routeKey, { snippet: 'Next', filePath: '/atlas/ch.md' });
    expect(context.getCanvasContextRefs(routeKey)).toEqual([...sources, next]);
    context.removeCanvasContextRef(routeKey, next.id);
    expect(context.getCanvasContextRefs(routeKey)).toEqual(sources);
  });

  it('clears only the send snapshot on the original route, even after navigation', async () => {
    const ChatInput = await configureComposerRoute();
    const original = context.addCanvasContextRef(routeKey, { kind: 'doc', filePath: '/atlas/first.md', snippet: '@vp is quoted' });
    const other = context.addCanvasContextRef(otherRoute, { kind: 'image', filePath: '/other/local.png' });
    const acknowledgment = deferred();
    const sendFn = vi.fn(() => acknowledgment.promise);
    const wrapper = render(ChatInput, { props: { canvasRouteKey: routeKey, sendFn } });
    await wrapper.get('button.send-btn').trigger('click');
    const prefix = context.formatCanvasContextPrefix([original]);
    expect(prefix).toContain('> @\u200Bvp is quoted');
    expect(prefix).not.toContain('@vp');
    expect(sendFn).toHaveBeenCalledExactlyOnceWith(prefix, undefined);
    const late = context.addCanvasContextRef(routeKey, { kind: 'doc', filePath: '/atlas/later.md' });
    await wrapper.setProps({ canvasRouteKey: otherRoute });
    expect(wrapper.get('.canvas-chip-name').text()).toBe('local.png');
    expect(context.getCanvasContextRefs(routeKey)).toEqual([original, late]);
    acknowledgment.resolve(true);
    await flushPromises();
    expect(context.getCanvasContextRefs(routeKey)).toEqual([late]);
    expect(context.getCanvasContextRefs(otherRoute)).toEqual([other]);
  });

  it('clears all route refs through the Canvas API, Creations clearAll, and auth reset', async () => {
    const { auth } = await registerBrowserStores();
    const { useCreationsStore } = await import('../../web/stores/creations.js');
    const creations = useCreationsStore();
    const seed = () => {
      for (const key of [routeKey, otherRoute]) {
        context.addCanvasContextRef(key, { kind: 'image', filePath: '/atlas/cover.png' });
        expect(context.getCanvasContextRefs(key)).toHaveLength(1);
      }
    };
    const expectEmpty = () => {
      for (const key of [routeKey, otherRoute]) expect(context.getCanvasContextRefs(key)).toEqual([]);
    };
    seed();
    context.clearAllCanvasContextRefs();
    expectEmpty();
    seed();
    creations.clearAll();
    expectEmpty();
    seed();
    // The reset must clear refs directly even if Creations has not registered.
    const registered = Pinia.useCreationsStore;
    delete Pinia.useCreationsStore;
    try {
      auth.reset();
      expectEmpty();
    } finally {
      if (registered) Pinia.useCreationsStore = registered;
    }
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
  async function libraryComposerFixture() {
    const ChatInput = await configureComposerRoute();
    const { chat } = await registerBrowserStores();
    const { default: InlineLibrary } = await import('../../web/components/workbench/InlineLibrary.js');
    chat.yeaftConversationId = 'library-composer';
    const draftKey = Vue.ref('main-library-draft');
    const creationId = Vue.ref('manuscript-a');
    const sceneSession = Vue.ref(true);
    const showLibrary = Vue.ref(true);
    const wire = vi.spyOn(chat, 'sendWsMessage').mockReturnValue(false);
    const sendFn = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    const library = { items: [
      { id: 's', label: 'Setting', kind: 'background', aliases: ['港湾'], source: { path: 'materials/secret.md' }, facts: [
        { text: 'The harbor opens at dawn; ask @voyager', knowledge: 'public' },
        { text: 'Withheld until verified', knowledge: 'public', excerpt: 'Stale excerpt' },
        { text: 'Private plot twist', knowledge: 'restricted', knownTo: ['someone-else'] },
      ] },
      { id: 'sealed', label: 'Sealed', kind: 'background', source: { path: 'materials/sealed.md' }, facts: [
        { text: 'Not in the chat', knowledge: 'public', excerpt: 'Bound excerpt' },
      ] },
    ] };
    const wrapper = render({ setup() {
      context.provideCanvasComposerDraft(chat, draftKey);
      return () => Vue.h('div', [
        showLibrary.value && Vue.h(InlineLibrary, { library, filePath: 'draft.md', creationId: creationId.value,
          agentId: route.agentId, routeKey, bindingRevision: 'binding-a' }),
        Vue.h(ChatInput, { sendFn, draftKey: draftKey.value, conversationId: chat.yeaftConversationId,
          hideVpMentions: sceneSession.value }),
      ]);
    } });
    return { wrapper, chat, sendFn, wire, creationId, sceneSession, showLibrary };
  }

  it('attaches a removable library excerpt by keyboard and alias, and never reads or sends the source', async () => {
    const { wrapper, sendFn, wire } = await libraryComposerFixture();
    const textarea = wrapper.get('[data-message-composer] textarea');
    const trigger = wrapper.get('.creation-library-trigger');
    await textarea.setValue('author@example.test');
    expect(wrapper.find('.creation-library-picker').exists()).toBe(false);
    await trigger.trigger('click');
    const search = wrapper.get('input[role="combobox"]');
    await search.trigger('keydown', { key: 'ArrowDown' });
    expect(wrapper.get('[role="option"][aria-selected="true"]').text()).toContain('Sealed');
    await search.trigger('keydown', { key: 'Enter' });
    await flushPromises();
    expect(wrapper.get('.creation-library-picker [role="status"]').text()).toBe(t('chatInput.library.unavailable'));
    expect(wrapper.find('.canvas-chip-library').exists()).toBe(false);
    await search.trigger('keydown', { key: 'Escape' });

    textarea.element.value = 'Discuss @港湾 later';
    textarea.element.setSelectionRange('Discuss @港湾'.length, 'Discuss @港湾'.length);
    await textarea.trigger('input');
    expect(wrapper.findAll('[role="option"]')).toHaveLength(1);
    await textarea.trigger('keydown', { key: 'Enter' });
    await flushPromises();
    expect(sendFn).not.toHaveBeenCalled();
    expect(textarea.element.value).toBe('Discuss  later');
    expect(wrapper.get('.canvas-chip-library').text()).toContain('The harbor opens at dawn');
    await wrapper.get('.canvas-chip-library button').trigger('click');
    expect(wrapper.find('.canvas-chip-library').exists()).toBe(false);

    await trigger.trigger('click');
    await wrapper.get('[role="option"]').trigger('click');
    await flushPromises();
    await wrapper.get('.send-btn').trigger('click');
    expect(wrapper.find('.canvas-chip-library').exists()).toBe(true);
    await wrapper.get('.send-btn').trigger('click');
    const text = sendFn.mock.calls[1][0];
    expect(text).toContain('ask @\u200bvoyager');
    expect(text).toContain('Discuss  later');
    expect(text).not.toMatch(/Withheld|Private plot|secret\.md|consult this file/);
    expect(wire.mock.calls.some(([request]) => request.type === 'read_file')).toBe(false);
    expect(wrapper.find('.canvas-chip-library').exists()).toBe(false);
  });

  it('invalidates Creation excerpts and pending choices on role, project, route and library teardown', async () => {
    const { wrapper, chat, sceneSession, creationId, showLibrary } = await libraryComposerFixture();
    const { attachCreationExcerpt } = await import('../../web/utils/creation-library-mentions.js');
    const { parseMentions } = await import('../../agent/yeaft/sessions/pre-flow.js');
    const excerpt = { id: 's', label: '@reviewer', text: 'Ask @another-vp' };
    expect(attachCreationExcerpt(routeKey, excerpt)).toBe(true);
    expect(parseMentions(context.formatCanvasContextPrefix([context.creationLibraryContextRef(excerpt)]))).toEqual([]);
    await Vue.nextTick();
    expect(wrapper.find('.canvas-chip-library').exists()).toBe(true);
    creationId.value = 'new-scope';
    await Vue.nextTick();
    expect(wrapper.find('.canvas-chip-library').exists()).toBe(false);
    async function pick() {
      await wrapper.get('.creation-library-trigger').trigger('click');
      await wrapper.get('[role="option"]').trigger('click');
      await flushPromises();
      expect(wrapper.find('.canvas-chip-library').exists()).toBe(true);
    }
    await pick();
    sceneSession.value = false;
    await Vue.nextTick();
    expect(wrapper.find('.canvas-chip-library').exists()).toBe(false);
    await wrapper.get('[data-message-composer] textarea').setValue('@港湾');
    expect(wrapper.find('.creation-library-picker').exists()).toBe(false);
    await pick();
    creationId.value = 'manuscript-b';
    await Vue.nextTick();
    expect(wrapper.find('.canvas-chip-library').exists()).toBe(false);
    await pick();
    chat.yeaftActiveSessionFilter = 'session-b';
    await Vue.nextTick();
    expect(wrapper.find('.creation-library-trigger').exists()).toBe(false);
    expect(wrapper.find('.canvas-chip-library').exists()).toBe(false);
    chat.yeaftActiveSessionFilter = route.sessionId;
    await Vue.nextTick();

    await wrapper.get('.creation-library-trigger').trigger('click');
    const choice = wrapper.get('[role="option"]').trigger('click');
    showLibrary.value = false;
    await choice;
    await flushPromises();
    expect(wrapper.find('.creation-library-trigger').exists()).toBe(false);
    expect(wrapper.find('.canvas-chip-library').exists()).toBe(false);
    expect(wrapper.get('[data-message-composer] textarea').element.value).toBe('@港湾');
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

  it('consolidates title switching, create actions and category switching in the Workbench topbar', async () => {
    creations.byAgent[route.agentId].list = [{ id: 'atlas', title: 'Atlas', category: 'book', rootDir, sessionId: route.sessionId }];
    const send = mockWorkbenchFiles(chat, { [rootDir]: [] }, {}, request => {
      if (request.type !== 'creation_request') return;
      queueMicrotask(() => creations.handleCreationResponse({ ...request, type: 'creation_response', ok: true,
        data: request.op === 'update_creation' ? { creation: { ...creations.byAgent[route.agentId].list[0], ...request.payload } } : {} }));
      return true;
    });
    const wrapper = render(CreationTab, { props: routeProps });
    await flushPromises();
    expect(wrapper.findAll('.creation-wb-topbar')).toHaveLength(1);
    const topbar = () => wrapper.get('.creation-wb-topbar');
    expect(topbar().get('.creation-wb-title-trigger').text()).toBe('Atlas');
    // A book without media keeps empty Images / Videos views out of the topbar.
    const tabLabels = () => topbar().findAll('[role="tab"]').map(tab => tab.text());
    expect(tabLabels()).toEqual([t('creation.workbench.docs'), t('creation.workbench.sources')]);
    expect(topbar().findAll('.creation-wb-tab-count')).toHaveLength(0);
    expect(wrapper.get('.creation-wb-doc-tree-head').findAll('button').map(item => item.attributes('aria-label')))
      .toEqual([t('files.hideTree')]);
    await topbar().get('.creation-wb-title-trigger').trigger('click');
    expect(wrapper.get('.creation-wb-onboarding .creation-wb-back-btn').exists()).toBe(true);
    await wrapper.get('.creation-wb-back-btn').trigger('click');
    await topbar().get(`[aria-label="${t('creation.workbench.addMenu')}"]`).trigger('click');
    const add = topbar().get('.creation-wb-add-menu');
    expect(add.findAll('[role="menuitem"]').map(item => item.text())).toEqual([
      t('creation.workbench.newDoc'),
      t('creation.workbench.newFolder'),
      t('creation.workbench.uploadMedia'),
      t('creation.workbench.uploadSources'),
      t('creation.workbench.importSourceFolder'),
    ]);
    await button(add, t('creation.workbench.newDoc'), '[role="menuitem"]').trigger('click');
    expect(wrapper.get('.creation-wb-mini-input').isVisible()).toBe(true);
    await wrapper.get('.creation-wb-mini-input').trigger('keydown.esc');
    const more = () => topbar().get(`[aria-label="${t('creation.workbench.moreActions')}"]`);
    await more().trigger('click');
    const categories = () => topbar().get('.creation-wb-more-menu [role="radiogroup"]');
    expect(categories().findAll('[role="radio"]')).toHaveLength(8);
    expect(categories().get('[aria-checked="true"]').text()).toBe(t('creation.category.book'));
    await button(categories(), t('creation.category.office_doc'), '[role="radio"]').trigger('click');
    await flushPromises();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ op: 'update_creation', payload: expect.objectContaining({
      creationId: 'atlas', category: 'office_doc',
    }) }));
    await more().trigger('click');
    expect(categories().get('[aria-checked="true"]').text()).toBe(t('creation.category.office_doc'));
    // Media Creations always show their media views, even while empty.
    await button(categories(), t('creation.category.media'), '[role="radio"]').trigger('click');
    await flushPromises();
    expect(tabLabels()).toEqual([
      t('creation.workbench.docs'),
      t('creation.workbench.images'),
      t('creation.workbench.videos'),
      t('creation.workbench.sources'),
    ]);
  });

  it('toggles the document tree from the Canvas toolbar without rendering a collapsed side rail', async () => {
    creations.byAgent[route.agentId].list = [{ id: 'atlas', title: 'Atlas', category: 'study', rootDir, sessionId: route.sessionId }];
    mockWorkbenchFiles(chat, { [rootDir]: [{ name: 'guide.md', type: 'file' }] }, { [`${rootDir}/guide.md`]: '# Guide\n\nHello' });
    const wrapper = render(CreationTab, { props: routeProps });
    await flushPromises();
    expect(wrapper.find('.creation-wb-doc-tree').exists()).toBe(true);
    expect(wrapper.find('.creation-wb-tree-rail').exists()).toBe(false);
    await wrapper.get('.canvas-doc-tree-toggle').trigger('click');
    expect(wrapper.find('.creation-wb-doc-tree').exists()).toBe(false);
    expect(wrapper.find('.creation-wb-tree-rail').exists()).toBe(false);
    expect(wrapper.get('.canvas-toolbar-doc-name').text()).toContain('guide.md');
    await wrapper.get('.canvas-doc-tree-toggle').trigger('click');
    expect(wrapper.find('.creation-wb-doc-tree').exists()).toBe(true);
  });

  it('renders only the Canvas toolbar on both image and video detail', async () => {
    creations.byAgent[route.agentId].list = [{ id: 'atlas', rootDir, sessionId: route.sessionId }];
    mockWorkbenchFiles(chat, { [rootDir]: [{ name: 'cover.svg', type: 'file' }, { name: 'trailer.mp4', type: 'file' }] },
      { [`${rootDir}/cover.svg`]: '<svg xmlns="http://www.w3.org/2000/svg"/>' }, request => {
        if (request.type === 'video_metadata') return { type: 'video_metadata', videoStream: true, previewUrl: '/api/preview/trailer.mp4' };
      });
    const wrapper = render(CreationTab, { props: routeProps });
    await flushPromises();
    for (const [tab, kind] of [['images', 'image'], ['videos', 'video']]) {
      const tabButton = button(wrapper, t(`creation.workbench.${tab}`), '[role="tab"] > span:first-child');
      expect(tabButton.element.parentElement.querySelector('.creation-wb-tab-count').textContent).toBe('1');
      await tabButton.trigger('click');
      await wrapper.get(`.creation-wb-${kind}-card`).trigger('click');
      await flushPromises();
      const detail = wrapper.get(`.creation-wb-media-detail:has(.canvas-kind-${kind})`);
      expect(detail.element.closest('[role="tabpanel"]').style.display).not.toBe('none');
      expect(detail.findAll('.creation-wb-media-bar')).toHaveLength(0);
      expect(detail.findAll('.canvas-toolbar')).toHaveLength(1);
      expect(detail.get(`.canvas-${kind}-stage`).exists()).toBe(true);
    }
  });

  it('keeps Cosmos Creation topbar dropdown menus unclipped and above the canvas toolbar', () => {
    const cosmosCss = readFileSync('web/styles/cosmos/conversation.css', 'utf8');
    const wbCss = readFileSync('web/styles/creation-workbench.css', 'utf8');
    const ctxBlock = cosmosCss.match(/\.cosmos-workbench-host \.ctx-menu\s*\{[^}]*\}/)?.[0] || '';
    expect(ctxBlock).toBeTruthy();
    expect(ctxBlock).not.toMatch(/max-height\s*:\s*calc\(100%/);
    expect(ctxBlock).not.toMatch(/max-width\s*:\s*min\([^,]+,\s*calc\(100%/);
    expect(ctxBlock).toMatch(/100vh/);
    expect(wbCss).toMatch(/\.creation-wb-topbar\s*\{[^}]*position\s*:\s*relative;[^}]*z-index\s*:\s*40;/s);
  });

  it('lists uploaded source files and imported folders under Sources tab and deletes them with inline confirmation', async () => {
    creations.byAgent[route.agentId].list = [{ id: 'atlas', title: 'Atlas', category: 'study', rootDir, sessionId: route.sessionId }];
    const dirs = {
      [rootDir]: [
        { name: 'README.md', type: 'file', size: 120 },
        { name: 'sources', type: 'directory' },
      ],
      [`${rootDir}/sources`]: [
        { name: 'syllabus.pdf', type: 'file', size: 2048 },
        { name: 'textbook', type: 'directory' },
      ],
      [`${rootDir}/sources/textbook`]: [
        { name: 'ch1.md', type: 'file', size: 512 },
      ],
    };
    const deletedPaths = [];
    const send = mockWorkbenchFiles(chat, dirs, { [`${rootDir}/README.md`]: '# Atlas' }, (request) => {
      if (request.type === 'delete_files') {
        deletedPaths.push(...(request.paths || []));
        for (const p of request.paths || []) {
          if (p === `${rootDir}/sources/syllabus.pdf`) {
            dirs[`${rootDir}/sources`] = dirs[`${rootDir}/sources`].filter((e) => e.name !== 'syllabus.pdf');
          } else if (p === `${rootDir}/sources/textbook`) {
            dirs[`${rootDir}/sources`] = dirs[`${rootDir}/sources`].filter((e) => e.name !== 'textbook');
            delete dirs[`${rootDir}/sources/textbook`];
          }
        }
        return {
          type: 'file_op_result',
          operation: 'delete',
          success: true,
          deletedCount: (request.paths || []).length,
          errorCount: 0,
        };
      }
    });

    const wrapper = render(CreationTab, { props: routeProps });
    await flushPromises();

    // Sources tab shows count of all files under sources/ (including non-md PDFs)
    const sourcesTab = creationTab(wrapper, 'sources');
    expect(sourcesTab.get('span').text()).toBe(t('creation.workbench.sources'));
    expect(sourcesTab.get('.creation-wb-tab-count').text()).toBe('2');

    await sourcesTab.trigger('click');
    await Vue.nextTick();

    // Shows top-level folder and file; expanding folder reveals nested file
    let rows = wrapper.findAll('.creation-wb-source-row');
    expect(rows).toHaveLength(2);
    expect(rows[0].text()).toContain('textbook');
    expect(rows[1].text()).toContain('syllabus.pdf');

    await rows[0].get('.creation-wb-source-main').trigger('click');
    await Vue.nextTick();
    rows = wrapper.findAll('.creation-wb-source-row');
    expect(rows).toHaveLength(3);
    expect(rows[1].text()).toContain('ch1.md');

    // Guard refuses deleting paths outside sources/
    await wrapper.vm.confirmDeleteSource({ path: `${rootDir}/README.md`, name: 'README.md', type: 'file' });
    expect(deletedPaths).toHaveLength(0);

    // Inline confirmation deletes a single uploaded file
    await rows[2].get('.creation-wb-source-delete-btn').trigger('click');
    await Vue.nextTick();
    expect(rows[2].find('.creation-wb-source-confirm-btn').exists()).toBe(true);
    await rows[2].get('.creation-wb-source-confirm-btn').trigger('click');
    await flushPromises();

    expect(deletedPaths).toEqual([`${rootDir}/sources/syllabus.pdf`]);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'delete_files',
      creationId: 'atlas',
      paths: [`${rootDir}/sources/syllabus.pdf`],
    }));
    expect(wrapper.findAll('.creation-wb-source-row').map((r) => r.text()).join(' ')).not.toContain('syllabus.pdf');

    // Inline confirmation deletes an entire imported folder
    const folderRow = wrapper.findAll('.creation-wb-source-row')[0];
    await folderRow.get('.creation-wb-source-delete-btn').trigger('click');
    await Vue.nextTick();
    await folderRow.get('.creation-wb-source-confirm-btn').trigger('click');
    await flushPromises();

    expect(deletedPaths).toEqual([`${rootDir}/sources/syllabus.pdf`, `${rootDir}/sources/textbook`]);
    expect(wrapper.findAll('.creation-wb-source-row')).toHaveLength(0);
  });

  it.each(['eligible', 'offline', 'prefilled folder'])('shows eight category cards and the expected settings disclosure (%s)', async mode => {
    const { default: CreationCreateModal } = await import('../../web/components/workbench/CreationCreateModal.js');
    chat.agents = mode === 'offline' ? [] : [{ ...chat.agents[0], name: 'Atlas Agent' }];
    const props = mode === 'prefilled folder' ? { initialRootDir: rootDir } : {};
    const modal = render(CreationCreateModal, { props, stubs: { Teleport: true }, attachTo: document.body });
    await flushPromises();
    const expected = ['article', 'book', 'office_doc', 'deck', 'sheet', 'media', 'design', 'study'].map(id => t(`creation.category.${id}`));
    expect(modal.findAll('.creation-create-category-card .creation-create-category-title').map(item => item.text())).toEqual(expected);
    expect(modal.get('.creation-create-category-card[aria-checked="true"]').text()).toContain(t('creation.category.book'));
    const settings = modal.get('.creation-create-settings-bar');
    const toggle = settings.get('.creation-create-settings-toggle');
    const panel = settings.get('.creation-create-settings-panel');
    expect(settings.get('.creation-create-settings-summary').text()).toContain(t('creation.create.newSessionShort'));
    expect(toggle.attributes('aria-expanded')).toBe(String(mode !== 'eligible'));
    expect(panel.isVisible()).toBe(mode !== 'eligible');
    if (mode === 'eligible') {
      toggle.element.click();
      await Vue.nextTick();
      expect(modal.get('.creation-create-settings-toggle').attributes('aria-expanded')).toBe('true');
      expect(modal.get('.creation-create-settings-panel').isVisible()).toBe(true);
    } else if (mode === 'prefilled folder') {
      expect(modal.get('#creation-create-folder').element.value).toBe(rootDir);
    } else {
      expect(panel.get('.creation-create-hint.is-warning').text()).toMatch(/agent/i);
    }
  });

  it('opens Markdown in Files, switches between Preview, Canvas and Edit, and promotes a folder', async () => {
    const { default: FilesTab } = await import('../../web/components/FilesTab.js');
    mockWorkbenchFiles(chat, {
      [rootDir]: [{ name: 'docs', type: 'directory' }, { name: 'atlas.md', type: 'file' }, { name: 'build.js', type: 'file' }],
    }, { [`${rootDir}/atlas.md`]: `# Atlas\n\n${hostileHtml}`, [`${rootDir}/build.js`]: 'const edition = 1;' });
    const wrapper = render(FilesTab, { props: routeProps });
    await flushPromises();
    await wrapper.get('[data-tree-path$="/atlas.md"]').trigger('click');
    await flushPromises();
    expect(wrapper.get(`[aria-label="${t('files.openFolderInCreation')}"]`).exists()).toBe(true);
    const canvas = () => wrapper.get('.file-action-canvas');
    const preview = () => button(wrapper, t('files.preview'), '.file-content-actions button');
    const edit = () => button(wrapper, t('files.edit'), '.file-content-actions button');
    expect(canvas().text()).toBe(`✦ ${t('files.canvas')}`);
    await preview().trigger('click');
    const markdown = wrapper.get('.md-file-preview');
    expect(markdown.get('h1').text()).toBe('Atlas');
    expect(markdown.get('img').attributes('src')).toBe('./cover.png');
    expect(markdown.get('a').text()).toBe('Unsafe link');
    expect(markdown.html()).not.toMatch(/<script|onerror|javascript:/i);
    await canvas().trigger('click');
    expect(canvas().attributes('aria-pressed')).toBe('true');
    expect(wrapper.getComponent(FileCanvasView).get('h1').text()).toBe('Atlas');
    expect(wrapper.find('.md-file-preview').exists()).toBe(false);
    await canvas().trigger('click');
    expect(preview().attributes('aria-pressed')).toBe('true');
    expect(wrapper.findComponent(FileCanvasView).exists()).toBe(false);
    await canvas().trigger('click');
    await edit().trigger('click');
    expect(wrapper.findComponent(FileCanvasView).exists()).toBe(false);
    expect(edit().attributes('aria-pressed')).toBe('true');
    expect(wrapper.get('textarea').element.value).toBe(`# Atlas\n\n${hostileHtml}`);

    await wrapper.get('[data-tree-path$="/build.js"]').trigger('click');
    await flushPromises();
    await vi.waitFor(() => expect(wrapper.find('.file-editor-container textarea').element?.value).toBe('const edition = 1;'));
    expect(wrapper.find('.file-action-canvas').exists()).toBe(false);
    const open = vi.fn();
    window.addEventListener('workbench-open-creation', open);
    try {
      await wrapper.get('[data-tree-path$="/docs"]').trigger('contextmenu');
      const openItem = button(wrapper, `✦ ${t('files.openFolderInCreation')}`, '.ctx-menu .ctx-menu-item');
      expect(openItem.attributes('role')).toBe('menuitem');
      expect(openItem.attributes('tabindex')).toBe('0');
      await openItem.trigger('keydown.enter');
      expect(open).toHaveBeenCalledTimes(1);
      expect(open.mock.calls[0][0].detail).toMatchObject({ routeKey, rootDir: `${rootDir}/docs` });
      // The Creation API alone does not advertise managed-root file access.
      chat.agents = [{ id: route.agentId, online: true, capabilities: ['file_editor', 'creations'] }];
      chat.currentAgentInfo = chat.agents[0];
      await Vue.nextTick();
      expect(wrapper.find(`[aria-label="${t('files.openFolderInCreation')}"]`).exists()).toBe(false);
      await wrapper.get('[data-tree-path$="/docs"]').trigger('contextmenu');
      expect(wrapper.findAll('.ctx-menu .ctx-menu-item').some(el => el.text().includes(t('files.openFolderInCreation')))).toBe(false);
    } finally {
      window.removeEventListener('workbench-open-creation', open);
    }
  });

  it('opens the real Creation capability for route-scoped events and consumes matching pending targets', async () => {
    const { default: WorkbenchPanel } = await import('../../web/components/WorkbenchPanel.js');
    const firstDir = `${rootDir}/first`;
    const secondDir = `${rootDir}/second`;
    const first = { id: 'first', title: 'First folder', rootDir: firstDir };
    const second = { id: 'second', title: 'Second folder', rootDir: secondDir };
    creations.byAgent[route.agentId].list = [first, second];
    const send = mockWorkbenchFiles(chat);
    const wrapper = render(WorkbenchPanel, { props: { ownerRoute: route, ownerWorkDir: rootDir } });
    expect(wrapper.get('.workbench-capability-card[data-workbench-capability="creation"]').classes()).not.toContain('unavailable');
    expect(wrapper.classes()).not.toContain('expanded');
    fireWindowEvent('workbench-open-creation', { routeKey: 'other-route', rootDir: firstDir });
    await Vue.nextTick();
    expect(wrapper.findComponent(CreationTab).exists()).toBe(false);
    const detail = { routeKey, creationId: first.id, rootDir: firstDir, maximize: false };
    fireWindowEvent('workbench-open-creation', detail);
    await flushPromises();
    expect(detail.accepted).toBe(true);
    expect(wrapper.classes()).toContain('expanded');
    expect(wrapper.classes()).not.toContain('maximized');
    expect(wrapper.get('.workbench-capability-host').classes()).toContain('capability-creation');
    expect(wrapper.getComponent(CreationTab).text()).toContain(first.title);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'list_directory', dirPath: firstDir, workbenchRoute: route }));

    const target = creations.setPendingWorkbenchTarget({ ...route, sessionId: 'other-session', creationId: second.id, rootDir: secondDir, maximize: true });
    await Vue.nextTick();
    expect(creations.pendingWorkbenchTarget).toEqual(target);
    expect(wrapper.classes()).not.toContain('maximized');
    wrapper.unmount();
    // The store queues this target before the destination Workbench mounts on navigation.
    creations.setPendingWorkbenchTarget({ ...route, creationId: second.id, rootDir: secondDir, maximize: true });
    const destination = render(WorkbenchPanel, { props: { ownerRoute: route, ownerWorkDir: rootDir } });
    await flushPromises();
    expect(destination.classes()).toEqual(expect.arrayContaining(['expanded', 'maximized']));
    expect(destination.getComponent(CreationTab).text()).toContain(second.title);
    expect(creations.pendingWorkbenchTarget).toBeNull();
  });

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

  it('dispatches the route-scoped Creation dirty check and respects a canceled Workbench close', async () => {
    const { default: WorkbenchPanel } = await import('../../web/components/WorkbenchPanel.js');
    const readme = `${rootDir}/README.md`;
    creations.byAgent[route.agentId].list = [{ id: 'dirty', rootDir, sessionId: route.sessionId }];
    mockWorkbenchFiles(chat, { [rootDir]: [{ name: 'README.md', type: 'file' }] }, { [readme]: '# On disk' });
    const wrapper = render(WorkbenchPanel, { props: { ownerRoute: route, ownerWorkDir: rootDir } });
    fireWindowEvent('workbench-open-creation', { routeKey, rootDir, creationId: 'dirty' });
    await flushPromises();
    const tab = wrapper.getComponent(CreationTab);
    const canvas = tab.getComponent(FileCanvasView);
    await button(canvas, t('creation.canvas.edit')).trigger('click');
    await canvas.get('textarea').setValue('# Do not lose this');
    const check = vi.fn();
    const confirm = vi.fn(() => false);
    vi.stubGlobal('confirm', confirm);
    window.addEventListener('creation-check-dirty', check);
    try {
      expect(await wrapper.vm.closeCapability('creation')).toBe(false);
      expect(check).toHaveBeenCalledTimes(1);
      expect(check.mock.calls[0][0].detail).toEqual({ routeKey, workspaceGeneration: tab.props('workspaceGeneration'),
        dirtyCount: 1, dirtyFiles: ['README.md'] });
      expect(confirm).toHaveBeenCalledExactlyOnceWith(t('files.unsavedConfirm'));
      expect(wrapper.getComponent(CreationTab).get('textarea').element.value).toBe('# Do not lose this');
      confirm.mockReturnValue(true);
      expect(await wrapper.vm.closeCapability('creation')).toBe(true);
      await Vue.nextTick();
      expect(wrapper.findComponent(CreationTab).exists()).toBe(false);
    } finally {
      window.removeEventListener('creation-check-dirty', check);
    }
  });

  it('delivers the prompt from the Workbench Creation modal created event to the linked Session', async () => {
    const { default: CreationCreateModal } = await import('../../web/components/workbench/CreationCreateModal.js');
    const { sessions } = await registerBrowserStores();
    sessions.applySnapshotUpsert({ id: route.sessionId, name: 'Atlas', workDir: rootDir }, route.agentId);
    const send = mockWorkbenchFiles(chat, {}, {}, request => request.type === 'yeaft_session_send' ? true : undefined);
    const wrapper = render(CreationTab, { props: routeProps });
    await flushPromises();
    wrapper.getComponent(CreationCreateModal).vm.$emit('created', {
      agentId: route.agentId, sessionId: route.sessionId, creation: { id: 'new-atlas', rootDir },
      rootDir, prompt: '  Start planning the atlas  ',
    });
    await flushPromises();
    expect(wrapper.vm.activeCreation.id).toBe('new-atlas');
    expect(send.mock.calls.map(([msg]) => msg).filter(msg => msg.type === 'yeaft_session_send')).toEqual([
      expect.objectContaining({ agentId: route.agentId, sessionId: route.sessionId, text: 'Start planning the atlas' }),
    ]);
  });

  it.each([
    ['cross-Agent', 'agent-b', route.sessionId],
    ['cross-Session', route.agentId, 'session-b'],
  ])('routes a promptless %s modal result without scanning it in the old CreationTab', async (_kind, agentId, sessionId) => {
    const { default: CreationCreateModal } = await import('../../web/components/workbench/CreationCreateModal.js');
    const { sessions } = await registerBrowserStores();
    if (agentId !== route.agentId) chat.agents.push({ id: agentId, online: true, capabilities: ['creations'] });
    const creation = { id: 'destination', agentId, sessionId, rootDir: '/workspace/destination' };
    creations.byAgent[agentId] = { loaded: true, list: [creation] };
    sessions.applySnapshotUpsert({ id: sessionId, workDir: creation.rootDir }, agentId);
    const send = mockWorkbenchFiles(chat, {}, {}, () => true);
    const wrapper = render(CreationTab, { props: { ...routeProps, workDir: '' } });
    await flushPromises();
    wrapper.getComponent(CreationCreateModal).vm.$emit('created', { agentId, sessionId, creation, prompt: '' });
    await flushPromises();
    expect(chat.currentAgent).toBe(agentId);
    expect(sessions.sessions[sessions.activeSessionKey]).toMatchObject({ agentId, id: sessionId });
    expect(chat.workbenchExpanded).toBe(true);
    expect(creations.pendingWorkbenchTarget).toMatchObject({ agentId, sessionId, creationId: creation.id, rootDir: creation.rootDir });
    expect(wrapper.vm.activeCreation).toBeFalsy();
    expect(send.mock.calls.filter(([msg]) => ['list_directory', 'yeaft_session_send'].includes(msg.type))).toEqual([]);
  });

  it('drops a late upload file read after switching Creations', async () => {
    const next = { id: 'next', rootDir: '/workspace/next' };
    creations.byAgent[route.agentId].list = [{ id: 'first', rootDir, sessionId: route.sessionId }, next];
    let finishRead;
    vi.stubGlobal('FileReader', class {
      readAsArrayBuffer() {
        finishRead = () => {
          this.result = new Uint8Array([1]).buffer;
          this.onload();
        };
      }
    });
    const send = mockWorkbenchFiles(chat, {}, {}, request => {
      if (request.type === 'create_file') return { type: 'file_created', success: true };
      if (request.type === 'upload_to_dir') return { type: 'files_uploaded', success: true };
    });
    const wrapper = render(CreationTab, { props: routeProps });
    await flushPromises();
    expect(wrapper.vm.activeCreation.id).toBe('first');
    const input = wrapper.get('input[type="file"]');
    Object.defineProperty(input.element, 'files', { value: [new File(['image'], 'cover.png')] });
    await input.trigger('change');
    expect(finishRead).toBeTypeOf('function');
    expect(wrapper.vm.uploading).toBe(true);
    fireWindowEvent('workbench-creation-target', { routeKey, creationId: next.id });
    await flushPromises();
    expect(wrapper.vm.activeCreation.id).toBe(next.id);
    finishRead();
    await flushPromises();
    expect(send.mock.calls.filter(([msg]) => ['create_file', 'upload_to_dir'].includes(msg.type))).toEqual([]);
    expect(wrapper.vm.uploading).toBe(false);
  });

  it('uploads videos and images from Docs into their own folders while the media views are hidden', async () => {
    creations.byAgent[route.agentId].list = [{ id: 'book', title: 'Book', category: 'book', rootDir, sessionId: route.sessionId }];
    vi.stubGlobal('FileReader', class {
      readAsArrayBuffer() {
        this.result = new Uint8Array([1]).buffer;
        queueMicrotask(() => this.onload());
      }
    });
    const listings = { [rootDir]: [] };
    const send = mockWorkbenchFiles(chat, listings, {}, request => {
      if (request.type === 'create_file') return { type: 'file_created', success: true };
      if (request.type === 'upload_to_dir') {
        const name = request.dirPath.slice(rootDir.length + 1);
        if (!listings[rootDir].some(entry => entry.name === name)) listings[rootDir].push({ name, type: 'directory' });
        listings[request.dirPath] = request.files.map(file => ({ name: file.name, type: 'file' }));
        return { type: 'files_uploaded', success: true };
      }
      if (request.type === 'video_metadata') return { type: 'video_metadata', videoStream: true, previewUrl: '/api/preview/clip.mp4' };
    });
    const wrapper = render(CreationTab, { props: routeProps });
    await flushPromises();
    const tabLabels = () => wrapper.findAll('.creation-wb-tab').map(tab => tab.get('span').text());
    expect(tabLabels()).toEqual([t('creation.workbench.docs'), t('creation.workbench.sources')]);

    await wrapper.get(`[aria-label="${t('creation.workbench.addMenu')}"]`).trigger('click');
    await button(wrapper.get('.creation-wb-add-menu'), t('creation.workbench.uploadMedia'), '[role="menuitem"]').trigger('click');
    await flushPromises();
    const input = wrapper.get('input[type="file"]');
    expect(input.attributes('accept')).toBe('image/*,video/*');
    Object.defineProperty(input.element, 'files', { value: [
      new File(['v'], 'clip.mp4', { type: 'video/mp4' }),
      new File(['i'], 'cover.png', { type: 'image/png' }),
      new File(['t'], 'notes.txt', { type: 'text/plain' }),
    ] });
    await input.trigger('change');
    await flushPromises();

    const uploads = send.mock.calls.map(([msg]) => msg).filter(msg => msg.type === 'upload_to_dir');
    expect(uploads.map(msg => [msg.dirPath, msg.files.map(file => file.name)])).toEqual([
      [`${rootDir}/videos`, ['clip.mp4']],
      [`${rootDir}/images`, ['cover.png']],
    ]);
    expect(tabLabels()).toEqual([
      t('creation.workbench.docs'),
      t('creation.workbench.images'),
      t('creation.workbench.videos'),
      t('creation.workbench.sources'),
    ]);
    expect(creationTab(wrapper, 'videos').get('.creation-wb-tab-count').text()).toBe('1');
  });

  it.each(['bound', 'denied', 'missing root'])('opens an unregistered Files folder only after its binding is %s', async outcome => {
    const folder = '/workspace/imported';
    const creation = { id: 'durable-binding', title: 'Imported', rootDir: folder };
    vi.spyOn(creations, 'findByFolder').mockResolvedValue(null);
    const pending = deferred();
    const bind = vi.spyOn(creations, 'bindFolderAsCreation').mockReturnValue(pending.promise);
    const send = mockWorkbenchFiles(chat);
    const wrapper = render(CreationTab, { props: { ...routeProps, workDir: '' } });
    const scans = () => send.mock.calls.map(([msg]) => msg).filter(msg => msg.type === 'list_directory');
    fireWindowEvent('workbench-creation-target', { routeKey, rootDir: folder });
    await flushPromises();
    expect(bind).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ agentId: route.agentId, sessionId: route.sessionId, rootDir: folder }));
    expect(scans()).toEqual([]);
    if (outcome === 'denied') {
      pending.resolve(Promise.reject(new Error('Folder binding denied')));
      await flushPromises();
      expect(wrapper.get('.creation-wb-target-error').text()).toContain('Folder binding denied');
      expect(wrapper.vm.activeRootDir).toBe('');
      expect(scans()).toEqual([]);
    } else if (outcome === 'missing root') {
      pending.resolve({ creation: { ...creation, rootDir: null }, rootDir: folder });
      await flushPromises();
      expect(wrapper.get('.creation-wb-target-error').text()).toContain(t('creation.workbench.bindFailed'));
      expect(wrapper.vm.activeRootDir).toBe('');
      expect(scans()).toEqual([]);
    } else {
      pending.resolve({ creation });
      await flushPromises();
      expect(wrapper.vm.activeCreation).toMatchObject(creation);
      expect(scans()).toEqual([expect.objectContaining({ creationId: creation.id, dirPath: folder })]);
    }
  });

  it('does not let a slow current-folder bind replace a newer explicit Creation selection', async () => {
    const chosen = { id: 'selected', title: 'Newer selection', rootDir: `${rootDir}/selected` };
    creations.byAgent[route.agentId].list = [chosen];
    const pending = deferred();
    const bind = vi.spyOn(creations, 'bindFolderAsCreation').mockReturnValue(pending.promise);
    const send = mockWorkbenchFiles(chat);
    const wrapper = render(CreationTab, { props: routeProps });
    await flushPromises();
    const onboarding = wrapper.get('.creation-wb-onboarding');
    await onboarding.findAll('.creation-wb-action-card')[1].trigger('click');
    expect(bind).toHaveBeenCalledExactlyOnceWith({ agentId: route.agentId, sessionId: route.sessionId, rootDir });
    await onboarding.get('.creation-wb-existing-card').trigger('click');
    await flushPromises();
    expect(wrapper.vm.activeCreation.id).toBe(chosen.id);
    pending.resolve({ creation: { id: 'stale-bind', rootDir } });
    await flushPromises();
    expect(wrapper.vm.activeCreation.id).toBe(chosen.id);
    expect(send.mock.calls.map(([msg]) => msg).filter(msg => msg.type === 'list_directory')).toEqual([
      expect.objectContaining({ dirPath: chosen.rootDir, creationId: chosen.id }),
    ]);
  });

  it('immediately reloads a selected video when only its mtime changes on rescan', async () => {
    const path = `${rootDir}/intro.mp4`;
    const entry = { name: 'intro.mp4', type: 'file', size: 42, mtimeMs: 1000 };
    creations.byAgent[route.agentId].list = [{ id: 'video-refresh', rootDir, sessionId: route.sessionId }];
    const send = mockWorkbenchFiles(chat, { [rootDir]: [entry] }, {}, request => {
      if (request.type === 'video_metadata') return { type: 'video_metadata', videoStream: true, previewUrl: `/api/preview/intro-${entry.mtimeMs}` };
    });
    const wrapper = render(CreationTab, { props: routeProps });
    await flushPromises();
    await creationTab(wrapper, 'videos').trigger('click');
    await wrapper.get('.creation-wb-video-card').trigger('click');
    await flushPromises();
    const requests = () => send.mock.calls.map(([msg]) => msg).filter(msg => msg.type === 'video_metadata');
    const video = () => wrapper.get('video');
    expect(requests()).toHaveLength(1);
    expect(video().attributes('src')).toBe(new URL('/api/preview/intro-1000', location.origin).href);
    const rescan = async () => {
      await openOverflowAction(wrapper, t('creation.workbench.refresh'));
      await flushPromises();
    };
    await rescan();
    expect(requests()).toHaveLength(1);
    entry.mtimeMs = 2000;
    await rescan();
    expect(requests()).toEqual(Array.from({ length: 2 }, () => expect.objectContaining({ filePath: path, creationId: 'video-refresh' })));
    expect(video().attributes()).toMatchObject({ src: new URL('/api/preview/intro-2000', location.origin).href, 'data-canvas-path': path });
    expect(wrapper.find('.canvas-media-loading-overlay').exists()).toBe(false);
  });

  it('renders SVG in the gallery and Canvas without an SVG ObjectURL, and rejects unsafe image/video URLs', async () => {
    const { default: SvgPreview } = await import('../../web/components/files/SvgPreview.js');
    const objectUrl = vi.spyOn(URL, 'createObjectURL');
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>';
    const jsUrl = 'javascript:alert(1)';
    const external = 'https://evil.test/api/preview/external';
    creations.byAgent[route.agentId].list = [{ id: 'media', rootDir, sessionId: route.sessionId }];
    mockWorkbenchFiles(chat, {
      [rootDir]: ['diagram.svg', 'unsafe.png', 'unsafe.mp4'].map(name => ({ name, type: 'file' })),
    }, { [`${rootDir}/diagram.svg`]: svg }, request => {
      if (request.type === 'read_file' && request.filePath.endsWith('/unsafe.png')) {
        return { type: 'file_content', binary: true, mimeType: 'image/png', previewUrl: jsUrl };
      }
      if (request.type === 'video_metadata') return { type: 'video_metadata', videoStream: true, previewUrl: external };
    });
    const wrapper = render(CreationTab, { props: routeProps });
    await flushPromises();
    const tabs = wrapper.findAll('.creation-wb-tab');
    await tabs[1].trigger('click');
    await flushPromises();
    const cards = wrapper.findAll('.creation-wb-image-card');
    expect(cards[0].getComponent(SvgPreview).props('content')).toBe(svg);
    expect(cards[0].element.tagName).toBe('BUTTON');
    expect(cards[0].element.querySelectorAll('button')).toHaveLength(0);
    expect(cards[1].find('img').exists()).toBe(false);
    await cards[0].trigger('click');
    expect(wrapper.getComponent(FileCanvasView).getComponent(SvgPreview).props('content')).toBe(svg);
    await cards[1].trigger('click');
    await flushPromises();
    const canvas = wrapper.getComponent(FileCanvasView);
    expect(canvas.get('[role="alert"]').text()).toBe(t('creation.workbench.previewUnavailable'));
    expect(canvas.find('img').exists()).toBe(false);
    await tabs[2].trigger('click');
    await wrapper.get('.creation-wb-video-card').trigger('click');
    await flushPromises();
    const videoCanvas = wrapper.getComponent('.canvas-kind-video');
    expect(videoCanvas.get('[role="alert"]').text()).toBe(t('files.videoStreamUnavailable'));
    expect(wrapper.find('video').exists()).toBe(false);
    expect(wrapper.html()).not.toContain(external);
    expect(wrapper.html()).not.toContain(jsUrl);
    expect(objectUrl.mock.calls.map(([blob]) => blob.type)).not.toContain('image/svg+xml');
  });

  it('references one Source through the real composer without attaching its bytes or affecting another route', async () => {
    const { default: ChatInput } = await import('../../web/components/ChatInput.js');
    const { getCanvasContextRefs, clearAllCanvasContextRefs } = await import('../../web/utils/canvas-context.js');
    clearAllCanvasContextRefs();
    creations.byAgent[route.agentId].list = [{ id: 'atlas', rootDir, sessionId: route.sessionId }];
    const sourceDir = rootDir + '/sources';
    const sendFile = mockWorkbenchFiles(chat, {
      [rootDir]: [{ name: 'README.md', type: 'file' }, { name: 'sources', type: 'directory' }],
      [sourceDir]: [{ name: 'reference @writer.txt', type: 'file' }, { name: 'other.txt', type: 'file' }],
    }, { [rootDir + '/README.md']: '# Atlas' });
    const tab = render(CreationTab, { props: routeProps });
    const sendFn = vi.fn(() => true);
    const composer = render(ChatInput, { props: { canvasRouteKey: routeKey, sendFn } });
    await flushPromises();
    await creationTab(tab, 'sources').trigger('click');
    expect(composer.findAll('.canvas-context-chip')).toHaveLength(0);
    const sourceRow = tab.findAll('.creation-wb-source-row').find(row => row.text().includes('reference @writer.txt'));
    await sourceRow.get('.creation-wb-source-reference').trigger('click');
    expect(composer.get('.canvas-chip-source .canvas-chip-name').text()).toBe('reference @writer.txt');
    expect(getCanvasContextRefs('yeaft:agent-b:session-a')).toEqual([]);
    expect(sendFile.mock.calls.some(([req]) => req.type === 'read_file' && req.filePath.startsWith(sourceDir))).toBe(false);
    await composer.get('textarea').setValue('Use this to check the dates');
    await composer.get('button.send-btn').trigger('click');
    expect(sendFn).toHaveBeenCalledExactlyOnceWith(
      '> [Creation Source — consult this file for the request] "' + sourceDir + '/reference \\u0040writer.txt"\n\nUse this to check the dates', undefined,
    );
    expect(getCanvasContextRefs(routeKey)).toEqual([]);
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

  it.each([false, true])('persists an undo to the old base when a save ACK was lost (during disk check: %s)', async duringProbe => {
    const path = rootDir + '/README.md';
    const original = { type: 'file_content', content: 'A', mtimeMs: 100, size: 1, contentHash: 'a'.repeat(64) };
    const committed = { type: 'file_content', content: 'B', mtimeMs: 200, size: 1, contentHash: 'b'.repeat(64) };
    let probe;
    const writes = [];
    creations.byAgent[route.agentId].list = [{ id: 'atlas', rootDir, sessionId: route.sessionId }];
    mockWorkbenchFiles(chat, { [rootDir]: [{ name: 'README.md', type: 'file' }] }, {}, req => {
      if (req.type === 'read_file') {
        if (!writes.length) return original;
        if (duringProbe) { probe = req; return true; }
        return committed;
      }
      if (req.type === 'write_file') { writes.push(req); return true; }
    });
    const tab = render(CreationTab, { props: routeProps });
    await flushPromises();
    const canvas = tab.getComponent(FileCanvasView);
    await button(canvas, t('creation.canvas.edit')).trigger('click');
    const editor = canvas.get('textarea');
    vi.useFakeTimers();
    try {
      await editor.setValue('B');
      await vi.advanceTimersByTimeAsync(1000);
      expect(writes).toHaveLength(1);
      chat.connectionState = 'reconnecting';
      await vi.advanceTimersByTimeAsync(0);
      chat.connectionState = 'connected';
      await vi.advanceTimersByTimeAsync(duringProbe ? 1000 : 0);
      if (duringProbe) expect(probe).toBeDefined();
      await editor.setValue('A');
      const leave = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(leave);
      expect(leave.defaultPrevented).toBe(true);
      expect(canvas.find('[data-save-state="saved"]').exists()).toBe(false);
      if (duringProbe) respondWorkbench(probe, committed);
      await vi.advanceTimersByTimeAsync(1050);
      expect(writes).toHaveLength(2);
      expect(writes[1]).toMatchObject({ content: 'A', expectedContentHash: committed.contentHash });
      respondWorkbench(writes[1], { ...original, type: 'file_saved', success: true, mtimeMs: 300 });
      await vi.advanceTimersByTimeAsync(0);
      expect(canvas.find('[data-save-state="saved"]').exists()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('resumes a queued auto-save on reconnect, but never writes against an old Agent without a content version', async () => {
    const path = rootDir + '/README.md';
    creations.byAgent[route.agentId].list = [{ id: 'atlas', rootDir, sessionId: route.sessionId }];
    let hasHash = false;
    const writes = [];
    mockWorkbenchFiles(chat, { [rootDir]: [{ name: 'README.md', type: 'file' }] }, {}, request => {
      if (request.type === 'read_file') return {
        type: 'file_content', content: 'Original', mtimeMs: 100, size: 8, ...(hasHash ? { contentHash: 'a'.repeat(64) } : {}),
      };
      if (request.type === 'write_file') {
        writes.push(request);
        return { type: 'file_saved', success: true, mtimeMs: 200, size: 14, contentHash: 'b'.repeat(64) };
      }
    });
    const tab = render(CreationTab, { props: routeProps });
    await flushPromises();
    const canvas = tab.getComponent(FileCanvasView);
    await button(canvas, t('creation.canvas.edit')).trigger('click');
    vi.useFakeTimers();
    try {
      await canvas.get('textarea').setValue('Keep this text');
      await vi.advanceTimersByTimeAsync(1200);
      expect(writes).toHaveLength(0);
      expect(canvas.get('[data-save-state]').attributes('data-save-state')).toBe('failed');
      expect(canvas.get('.canvas-save-btn').element.disabled).toBe(false);
      chat.connectionState = 'reconnecting';
      await Vue.nextTick();
      expect(canvas.get('[data-save-state]').attributes('data-save-state')).toBe('offline');
      hasHash = true;
      await openOverflowAction(tab, t('creation.workbench.refresh'));
      await flushPromises();
      await vi.advanceTimersByTimeAsync(1200);
      expect(writes).toHaveLength(0);
      chat.connectionState = 'connected';
      await vi.advanceTimersByTimeAsync(1200);
      expect(writes).toEqual([expect.objectContaining({ filePath: path, content: 'Keep this text', expectedContentHash: 'a'.repeat(64) })]);
      expect(canvas.get('[data-save-state]').attributes('data-save-state')).toBe('saved');
    } finally {
      vi.useRealTimers();
    }
  });

  it('R2-F1: shares one live draft and save state across two Sessions on the same Creation', async () => {
    const path = `${rootDir}/README.md`;
    creations.byAgent[route.agentId].list = [{ id: 'atlas', rootDir, sessionId: route.sessionId }];
    const send = mockWorkbenchFiles(chat, { [rootDir]: [{ name: 'README.md', type: 'file' }] }, { [path]: '# On disk' });
    const first = render(CreationTab, { props: routeProps });
    const second = render(CreationTab, { props: { ...routeProps, sessionId: 'session-b', routeKey: 'yeaft:agent-a:session-b',
      conversationId: '_workbench:yeaft:agent-a:session-b', workspaceGeneration: 'atlas-b-generation' } });
    await flushPromises();
    const a = first.getComponent(FileCanvasView);
    const b = second.getComponent(FileCanvasView);
    const draft = creations.getDocDraft(route.agentId, rootDir, path);
    expect(a.props('file')).toBe(draft);
    expect(b.props('file')).toBe(draft);
    await button(a, t('creation.canvas.edit')).trigger('click');
    await a.get('textarea').setValue('# A draft');
    await button(b, t('creation.canvas.edit')).trigger('click');
    expect(b.get('textarea').element.value).toBe('# A draft');
    await b.get('textarea').setValue('# Newer B draft');
    expect(a.get('textarea').element.value).toBe('# Newer B draft');
    expect(a.get('.canvas-save-btn').element.disabled).toBe(false);
    await b.get('.canvas-save-btn').trigger('click');
    await flushPromises();
    expect(draft).toMatchObject({ savedContent: '# Newer B draft', isDirty: false });
    expect(a.get('textarea').element.value).toBe('# Newer B draft');
    expect(a.find('.canvas-save-btn').exists()).toBe(false);
    await first.trigger('keydown', { key: 's', ctrlKey: true });
    expect(send.mock.calls.map(([msg]) => msg).filter(msg => msg.type === 'write_file')).toEqual([
      expect.objectContaining({ filePath: path, content: '# Newer B draft', workbenchRoute: { ...route, sessionId: 'session-b' } }),
    ]);
  });

  it.each(['open the switcher', 'choose a card'])('R2-F2: fences a slow Sidebar open when users %s', async action => {
    const { default: YeaftSidebar } = await import('../../web/components/YeaftSidebar.js');
    const { default: WorkbenchPanel } = await import('../../web/components/WorkbenchPanel.js');
    const { sessions } = await registerBrowserStores();
    sessions.applySnapshotUpsert({ id: route.sessionId, workDir: rootDir }, route.agentId);
    sessions.setActive(route.sessionId, route.agentId);
    const first = { id: 'first', title: 'Current Creation', rootDir, sessionId: route.sessionId };
    const slow = { ...first, id: 'slow', title: 'Slow Sidebar Creation', rootDir: `${rootDir}-slow` };
    const next = { ...first, id: 'next', title: 'New Workbench Selection', rootDir: `${rootDir}-next` };
    creations.byAgent[route.agentId].list = [first, slow, next];
    const send = mockWorkbenchFiles(chat);
    const sidebar = render(YeaftSidebar, { stubs: { Teleport: true } });
    const panel = render(WorkbenchPanel, { props: { ownerRoute: route, ownerWorkDir: rootDir } });
    fireWindowEvent('workbench-open-creation', { routeKey, creationId: first.id, rootDir });
    await flushPromises();
    const tab = panel.getComponent(CreationTab);
    expect(tab.vm.activeCreation.id).toBe(first.id);
    const showSwitcher = () => tab.get(`[aria-label="${t('creation.workbench.switchCreation')}"]`).trigger('click');
    if (action === 'choose a card') await showSwitcher();
    const pending = deferred();
    const resolveSession = vi.spyOn(creations, 'resolveCreationSession').mockReturnValueOnce(pending.promise);
    const opening = sidebar.vm.onOpenSidebarCreation({ agentId: route.agentId, creation: slow });
    expect(resolveSession).toHaveBeenCalledExactlyOnceWith(route.agentId, slow, { createIfMissing: true });
    if (action === 'open the switcher') {
      await showSwitcher();
      pending.resolve({ creation: slow, sessionId: route.sessionId, rootDir: slow.rootDir });
      await opening;
      await flushPromises();
      expect(tab.find('.creation-wb-existing-list').exists()).toBe(true);
    }
    await tab.get(`.creation-wb-existing-card:has([title="${next.rootDir}"])`).trigger('click');
    await flushPromises();
    expect(tab.vm.activeCreation.id).toBe(next.id);
    if (action === 'choose a card') {
      pending.resolve({ creation: slow, sessionId: route.sessionId, rootDir: slow.rootDir });
      await opening;
      await flushPromises();
    }
    expect(chat.yeaftActiveSessionFilter).toBe(route.sessionId);
    expect(panel.getComponent(CreationTab).vm.activeCreation.id).toBe(next.id);
    expect(creations.pendingWorkbenchTarget).toBeNull();
    expect(send.mock.calls.some(([msg]) => msg.type === 'list_directory' && msg.dirPath === slow.rootDir)).toBe(false);
  });

  it('R2-F4a: does not send the same-Session modal prompt when the user keeps a dirty document', async () => {
    const { default: CreationCreateModal } = await import('../../web/components/workbench/CreationCreateModal.js');
    const { sessions } = await registerBrowserStores();
    sessions.applySnapshotUpsert({ id: route.sessionId, workDir: rootDir }, route.agentId);
    creations.byAgent[route.agentId].list = [{ id: 'atlas', rootDir, sessionId: route.sessionId }];
    const path = `${rootDir}/README.md`;
    const send = mockWorkbenchFiles(chat, { [rootDir]: [{ name: 'README.md', type: 'file' }] }, { [path]: '# On disk' });
    const confirm = vi.fn(() => false);
    vi.stubGlobal('confirm', confirm);
    const sendPrompt = vi.spyOn(chat, 'sendYeaftSessionMessage').mockResolvedValue({ ok: true });
    const tab = render(CreationTab, { props: routeProps });
    await flushPromises();
    const canvas = tab.getComponent(FileCanvasView);
    await button(canvas, t('creation.canvas.edit')).trigger('click');
    await canvas.get('textarea').setValue('# Keep this draft');
    await tab.get(`[aria-label="${t('creation.workbench.switchCreation')}"]`).trigger('click');
    await tab.get('.creation-wb-action-card').trigger('click');
    const next = { id: 'new-atlas', rootDir: `${rootDir}-new`, sessionId: route.sessionId };
    tab.getComponent(CreationCreateModal).vm.$emit('created', {
      agentId: route.agentId, sessionId: route.sessionId, rootDir: next.rootDir, creation: next, prompt: 'Plan the new atlas',
    });
    await flushPromises();
    expect(confirm).toHaveBeenCalledExactlyOnceWith(t('creation.workbench.unsavedSwitchConfirm'));
    expect(tab.vm.activeCreation.id).toBe('atlas');
    expect(creations.getDocDraft(route.agentId, rootDir, path)).toMatchObject({ content: '# Keep this draft', isDirty: true });
    expect(sendPrompt).not.toHaveBeenCalled();
    expect(send.mock.calls.some(([msg]) => msg.type === 'list_directory' && msg.dirPath === next.rootDir)).toBe(false);
  });

  it('R6-F1: matches and uses the Agent-recorded POSIX backslash path without rewriting it', async () => {
    const workspace = String.raw`/repo/team\docs`;
    const path = `${workspace}/README.md`;
    creations.byAgent[route.agentId].list = [
      { id: 'slash', rootDir: '/repo/team/docs' }, { id: 'literal', rootDir: workspace },
    ];
    vi.spyOn(creations, 'findByFolder').mockResolvedValue(null);
    const send = mockWorkbenchFiles(chat, { [workspace]: [{ name: 'README.md', type: 'file' }] }, { [path]: 'On disk' });
    const tab = render(CreationTab, { props: { ...routeProps, workDir: workspace } });
    await flushPromises();
    expect(tab.vm.activeCreation.id).toBe('literal');
    expect(tab.vm.activeRootDir).toBe(workspace);
    expect(send.mock.calls.map(([msg]) => msg).filter(msg => ['list_directory', 'read_file'].includes(msg.type))).toEqual([
      expect.objectContaining({ type: 'list_directory', dirPath: workspace, workDir: workspace }),
      expect.objectContaining({ type: 'read_file', filePath: path, workDir: workspace }),
    ]);
    expect(tab.vm.activeDocFile.content).toBe('On disk');
    tab.vm.onDocContentUpdate('Revised');
    await tab.vm.saveDoc();
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'write_file', filePath: path, workDir: workspace }));
  });

  it.each(['recorded', 'rejected', 'missing'])('R6-F2: explicit target waits for the Agent-recorded root (%s)', async outcome => {
    const { sessions } = await registerBrowserStores();
    sessions.applySnapshotUpsert({ id: route.sessionId, workDir: rootDir }, route.agentId);
    const requestedRoot = `${rootDir}/requested`;
    const recordedRoot = `${rootDir}/recorded`;
    const current = { id: 'atlas', rootDir, sessionId: route.sessionId };
    const pending = { id: 'pending', rootDir: null };
    creations.byAgent[route.agentId].list = [current, pending];
    const send = mockWorkbenchFiles(chat);
    const sendPrompt = vi.spyOn(chat, 'sendYeaftSessionMessage').mockResolvedValue({ ok: true });
    const confirm = vi.fn(() => true);
    vi.stubGlobal('confirm', confirm);
    const tab = render(CreationTab, { props: routeProps });
    await flushPromises();
    const scans = () => send.mock.calls.filter(([msg]) => msg.type === 'list_directory').map(([msg]) => msg.dirPath);
    const gate = deferred();
    const ensure = vi.spyOn(creations, 'ensureWorkspace').mockImplementation(async () => {
      await gate.promise;
      if (outcome === 'rejected') throw new Error('Agent rejected the workspace');
      const creation = outcome === 'recorded' ? { ...pending, rootDir: recordedRoot } : pending;
      creations._upsertSummary(route.agentId, creation);
      return { creation, rootDir: creation.rootDir };
    });
    const receipt = vi.spyOn(creations, 'resolveCreationActivation');
    const opening = creations.openCreationWorkspace({ ...route, creationId: pending.id, rootDir: requestedRoot,
      initialPrompt: 'Plan the next atlas', uiMode: 'classic' });
    await flushPromises();
    expect(ensure).toHaveBeenCalledExactlyOnceWith(route.agentId, pending.id, { rootDir: requestedRoot });
    expect(receipt).not.toHaveBeenCalled();
    expect(scans()).toEqual([rootDir]);
    expect(sendPrompt).not.toHaveBeenCalled();

    gate.resolve();
    await opening;
    await flushPromises();
    const accepted = outcome === 'recorded';
    expect(receipt).toHaveBeenCalledExactlyOnceWith(expect.any(Number), accepted,
      { workspaceGeneration: routeProps.workspaceGeneration });
    expect(scans()).toEqual(accepted ? [rootDir, recordedRoot] : [rootDir]);
    expect(tab.vm.activeRootDir).toBe(accepted ? recordedRoot : rootDir);
    expect(confirm).not.toHaveBeenCalled();
    if (accepted) {
      expect(sendPrompt).toHaveBeenCalledExactlyOnceWith({ groupId: route.sessionId, text: 'Plan the next atlas' });
    } else {
      expect(sendPrompt).not.toHaveBeenCalled();
      expect(tab.get('.creation-wb-target-error').text()).toContain(outcome === 'rejected'
        ? 'Agent rejected the workspace' : t('creation.workbench.missingRootDir'));
    }
  });

  it.each([false, true])('R7-F2: Classic first mount waits for the destination receipt (accepted: %s)', async accepted => {
    const { sessions } = await registerBrowserStores();
    const { default: WorkbenchPanel } = await import('../../web/components/WorkbenchPanel.js');
    sessions.applySnapshotUpsert({ id: route.sessionId, workDir: rootDir }, route.agentId);
    const creation = { id: 'unrecorded', rootDir: null, sessionId: route.sessionId };
    creations.byAgent[route.agentId].list = [creation];
    mockWorkbenchFiles(chat);
    const gate = deferred();
    const ensure = vi.spyOn(creations, 'ensureWorkspace')
      .mockResolvedValueOnce({ creation, rootDir: null }) // Session resolution leaves the workspace unrecorded.
      .mockImplementation(async () => {
        await gate.promise;
        if (!accepted) throw new Error('Agent rejected the workspace');
        return { creation: { ...creation, rootDir }, rootDir };
      });
    const wait = vi.spyOn(creations, 'waitForCreationActivation');
    const sendPrompt = vi.spyOn(chat, 'sendYeaftSessionMessage').mockResolvedValue({ ok: true });
    const panel = render(WorkbenchPanel);
    expect(panel.findComponent(CreationTab).exists()).toBe(false);
    expect(creations.hasMountedCreationTab(route.agentId, route.sessionId)).toBe(false);
    expect(creations.listDirtyDocDrafts(route.agentId)).toEqual([]);

    const opening = creations.openCreationWorkspace({ ...route, creationId: creation.id,
      initialPrompt: 'Plan the next atlas', uiMode: 'classic' });
    await flushPromises();
    const tab = panel.getComponent(CreationTab);
    expect(ensure.mock.calls).toEqual([[route.agentId, creation.id], [route.agentId, creation.id, {}]]);
    expect(wait).toHaveBeenCalledTimes(1);
    const settled = vi.fn();
    void wait.mock.results[0].value.then(settled);
    await Vue.nextTick();
    expect(settled).not.toHaveBeenCalled();
    expect(sendPrompt).not.toHaveBeenCalled();

    gate.resolve();
    await opening;
    expect(settled).toHaveBeenCalledExactlyOnceWith(accepted);
    if (accepted) {
      expect(sendPrompt).toHaveBeenCalledExactlyOnceWith({ groupId: route.sessionId, text: 'Plan the next atlas' });
    } else {
      expect(tab.get('.creation-wb-target-error').text()).toContain('Agent rejected the workspace');
      expect(sendPrompt).not.toHaveBeenCalled();
    }
  });

  it('R3-F3: gates a Classic Sidebar prompt on the mounted CreationTab activation receipt', async () => {
    const { default: YeaftSidebar } = await import('../../web/components/YeaftSidebar.js');
    const { sessions } = await registerBrowserStores();
    sessions.applySnapshotUpsert({ id: route.sessionId, workDir: rootDir }, route.agentId);
    const current = { id: 'atlas', rootDir, sessionId: route.sessionId };
    const next = { id: 'next', rootDir: `${rootDir}-next`, sessionId: route.sessionId };
    creations.byAgent[route.agentId].list = [current];
    const path = `${rootDir}/README.md`;
    mockWorkbenchFiles(chat, { [rootDir]: [{ name: 'README.md', type: 'file' }] }, { [path]: '# On disk' });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ json: async () => ({}) }));
    const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    vi.stubGlobal('confirm', confirm);
    const sendPrompt = vi.spyOn(chat, 'sendYeaftSessionMessage').mockResolvedValue({ ok: true });
    const receipt = vi.spyOn(creations, 'resolveCreationActivation');
    const tab = render(CreationTab, { props: routeProps });
    const sidebar = render(YeaftSidebar);
    await flushPromises();
    const canvas = tab.getComponent(FileCanvasView);
    await button(canvas, t('creation.canvas.edit')).trigger('click');
    await canvas.get('textarea').setValue('# Keep this draft');

    const prepare = vi.spyOn(creations, 'ensureWorkspace');
    for (const accepted of [false, true]) {
      const pending = deferred();
      prepare.mockReturnValueOnce(pending.promise);
      const opening = sidebar.vm.onCreationCreated({ ...route, creation: next, prompt: 'Plan the next atlas' });
      await flushPromises();
      expect(prepare).toHaveBeenLastCalledWith(route.agentId, next.id, { rootDir: next.rootDir });
      expect(sendPrompt).not.toHaveBeenCalled();
      expect(tab.vm.activeCreation.id).toBe(current.id);
      pending.resolve({ creation: next, rootDir: next.rootDir });
      await opening;
      expect(receipt).toHaveBeenLastCalledWith(expect.any(Number), accepted, { workspaceGeneration: routeProps.workspaceGeneration });
      expect(tab.vm.activeCreation.id).toBe(accepted ? next.id : current.id);
      if (!accepted) expect(sendPrompt).not.toHaveBeenCalled();
    }
    expect(confirm.mock.calls).toEqual(Array.from({ length: 2 }, () => [t('creation.workbench.unsavedSwitchConfirm')]));
    expect(sendPrompt).toHaveBeenCalledExactlyOnceWith({ groupId: route.sessionId, text: 'Plan the next atlas' });
    expect(creations.getDocDraft(route.agentId, rootDir, path)).toMatchObject({ content: '# Keep this draft', isDirty: true });
  });

  it.each(['accept', 'unmount', 'cancel', 'clear'])('R4-F3: settles a slow dirty activation on %s, not on elapsed time', async outcome => {
    const { sessions } = await registerBrowserStores();
    sessions.applySnapshotUpsert({ id: route.sessionId, workDir: rootDir }, route.agentId);
    const current = { id: 'atlas', rootDir, sessionId: route.sessionId };
    const next = { id: 'slow', rootDir: `${rootDir}-slow`, sessionId: route.sessionId };
    creations.byAgent[route.agentId].list = [current];
    const path = `${rootDir}/README.md`;
    mockWorkbenchFiles(chat, { [rootDir]: [{ name: 'README.md', type: 'file' }] }, { [path]: 'On disk' });
    const confirm = vi.fn(() => true);
    vi.stubGlobal('confirm', confirm);
    const sendPrompt = vi.spyOn(chat, 'sendYeaftSessionMessage').mockResolvedValue({ ok: true });
    const tab = render(CreationTab, { props: routeProps });
    await flushPromises();
    const canvas = tab.getComponent(FileCanvasView);
    await button(canvas, t('creation.canvas.edit')).trigger('click');
    await canvas.get('textarea').setValue('Unsaved');

    const pending = deferred();
    const prepare = vi.spyOn(creations, 'ensureWorkspace').mockReturnValue(pending.promise);
    const wait = vi.spyOn(creations, 'waitForCreationActivation');
    vi.useFakeTimers();
    try {
      const opening = creations.openCreationWorkspace(route.agentId, next, {
        rootDir: next.rootDir, sessionId: next.sessionId, initialPrompt: 'Plan the next atlas', uiMode: 'classic',
      });
      await Vue.nextTick();
      expect(prepare).toHaveBeenCalledExactlyOnceWith(route.agentId, next.id, { rootDir: next.rootDir });
      const activation = wait.mock.results[0].value;
      const settled = vi.fn();
      void activation.then(settled);
      await vi.advanceTimersByTimeAsync(5_500);
      expect(settled).not.toHaveBeenCalled();
      expect(sendPrompt).not.toHaveBeenCalled();
      expect(confirm).not.toHaveBeenCalled();

      if (outcome === 'unmount') tab.unmount();
      if (outcome === 'cancel') creations.cancelPendingWorkspaceOpen();
      if (outcome === 'clear') creations.clearAll();
      if (outcome === 'accept') pending.resolve({ creation: next, rootDir: next.rootDir });
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toHaveBeenCalledExactlyOnceWith(outcome === 'accept');
      await opening;
      if (outcome === 'accept') {
        expect(confirm).toHaveBeenCalledTimes(1);
        expect(sendPrompt).toHaveBeenCalledExactlyOnceWith({ groupId: next.sessionId, text: 'Plan the next atlas' });
      } else {
        pending.resolve({ creation: next, rootDir: next.rootDir });
        await vi.advanceTimersByTimeAsync(0);
        expect(confirm).not.toHaveBeenCalled();
        expect(sendPrompt).not.toHaveBeenCalled();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('R4-F3: unregister settles only when the last tab for the waiting route is gone', async () => {
    creations.registerCreationTabRoute(routeKey, route);
    creations.registerCreationTabRoute('other-mounted-tab', route);
    const other = { ...route, sessionId: 'other-session' };
    creations.registerCreationTabRoute('unrelated-tab', other);
    const activation = creations.waitForCreationActivation(creations.cancelPendingWorkspaceOpen(), route);
    const settled = vi.fn();
    void activation.then(settled);
    creations.unregisterCreationTabRoute('unrelated-tab');
    creations.unregisterCreationTabRoute(routeKey);
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();
    creations.unregisterCreationTabRoute('other-mounted-tab');
    await Promise.resolve();
    expect(settled).toHaveBeenCalledExactlyOnceWith(false);
  });

  it('R3-F4: a direct Files open cancels a pending Classic Sidebar open on the same route', async () => {
    const [{ default: YeaftSidebar }, { default: WorkbenchPanel }] = await Promise.all([
      import('../../web/components/YeaftSidebar.js'), import('../../web/components/WorkbenchPanel.js'),
    ]);
    const { sessions } = await registerBrowserStores();
    sessions.applySnapshotUpsert({ id: route.sessionId, workDir: rootDir }, route.agentId);
    const slow = { id: 'slow', title: 'Slow Sidebar', rootDir: `${rootDir}/slow`, sessionId: route.sessionId };
    const files = { id: 'files', title: 'Newer Files folder', rootDir: `${rootDir}/files` };
    creations.byAgent[route.agentId].list = [slow, files];
    const send = mockWorkbenchFiles(chat);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ json: async () => ({}) }));
    const pending = deferred();
    const resolve = vi.spyOn(creations, 'resolveCreationSession').mockReturnValueOnce(pending.promise);
    const open = vi.spyOn(creations, 'openCreationWorkspace');
    const sidebar = render(YeaftSidebar);
    const panel = render(WorkbenchPanel, { props: { ownerRoute: route, ownerWorkDir: rootDir } });
    await sidebar.get('.sidebar-creations-toggle').trigger('click');
    await sidebar.get('.sidebar-creations-item[title="Slow Sidebar"]').trigger('click');
    expect(resolve).toHaveBeenCalledExactlyOnceWith(route.agentId, slow, { createIfMissing: true });
    const detail = { routeKey, rootDir: files.rootDir };
    fireWindowEvent('workbench-open-creation', detail);
    await flushPromises();
    expect(detail.accepted).toBe(true);
    expect(panel.getComponent(CreationTab).vm.activeCreation.id).toBe(files.id);

    pending.resolve({ creation: slow, sessionId: slow.sessionId, rootDir: slow.rootDir });
    await expect(open.mock.results[0].value).resolves.toBeNull();
    await flushPromises();
    expect(creations.pendingWorkbenchTarget).toBeNull();
    expect(panel.getComponent(CreationTab).vm.activeCreation.id).toBe(files.id);
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'list_directory', dirPath: slow.rootDir }));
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

  it('restores store-owned drafts after unmount and reports dirty documents across this Agent’s Creation roots', async () => {
    const next = { id: 'next-root', rootDir: '/workspace/next-root' };
    const first = { id: 'atlas', rootDir, sessionId: route.sessionId };
    const [firstPath, nextPath] = [`${rootDir}/First.md`, `${next.rootDir}/Next.md`];
    creations.byAgent[route.agentId].list = [first, next];
    mockWorkbenchFiles(chat, {
      [rootDir]: [{ name: 'First.md', type: 'file' }], [next.rootDir]: [{ name: 'Next.md', type: 'file' }],
    }, { [firstPath]: '# First on disk', [nextPath]: '# Next on disk' });
    vi.stubGlobal('confirm', vi.fn(() => true));
    const mountTab = () => render(CreationTab, { props: routeProps });
    const edit = async (tab, text) => {
      const canvas = tab.getComponent(FileCanvasView);
      await button(canvas, t('creation.canvas.edit')).trigger('click');
      await canvas.get('textarea').setValue(text);
    };
    const tab = mountTab();
    await flushPromises();
    await edit(tab, '# First draft');
    fireWindowEvent('workbench-creation-target', { routeKey, creationId: next.id });
    await flushPromises();
    expect(tab.vm.activeCreation.id).toBe(next.id);
    await edit(tab, '# Next draft');
    tab.unmount(); // The drawer drops CreationTab when returning to Galaxy.
    expect(creations.getDocDraft(route.agentId, rootDir, firstPath)).toMatchObject({ content: '# First draft', isDirty: true });
    expect(creations.getDocDraft(route.agentId, next.rootDir, nextPath)).toMatchObject({ content: '# Next draft', isDirty: true });
    creations.setDocDraft('agent-b', rootDir, firstPath, { name: 'Other Agent.md', isDirty: true });

    const reopened = mountTab();
    await flushPromises();
    expect(reopened.getComponent(FileCanvasView).props('file')).toMatchObject({ content: '# First draft', isDirty: true });
    const check = { routeKey, agentId: route.agentId, workspaceGeneration: routeProps.workspaceGeneration, dirtyCount: 0, dirtyFiles: [] };
    fireWindowEvent('workbench-close-creation-capability', check);
    expect(check.dirtyCount).toBe(2);
    expect(check.dirtyFiles.sort()).toEqual(['First.md', 'Next.md']);
    fireWindowEvent('workbench-creation-target', { routeKey, creationId: next.id });
    await flushPromises();
    expect(reopened.getComponent(FileCanvasView).props('file')).toMatchObject({ content: '# Next draft', isDirty: true });
  });

  it.each([false, true])('handles a binary Markdown read in CreationTab (concurrent draft: %s)', async dirty => {
    const name = 'README.md';
    const path = `${rootDir}/${name}`;
    creations.byAgent[route.agentId].list = [{ id: 'atlas', rootDir, sessionId: route.sessionId }];
    let read;
    const send = mockWorkbenchFiles(chat, { [rootDir]: [{ name, type: 'file' }] }, {}, request => {
      if (request.type !== 'read_file') return;
      read = request;
      return true;
    });
    const tab = render(CreationTab, { props: routeProps });
    await flushPromises();
    expect(read).toMatchObject({ filePath: path });
    // Model a newer local edit by the time the pending initial read settles.
    const draft = { content: '# Unsaved draft', savedContent: '# On disk', isDirty: true };
    if (dirty) Object.assign(tab.vm.activeDocFile, draft);
    respondWorkbench(read, { type: 'file_content', isBinary: true, content: 'not editable' });
    await flushPromises();
    const canvas = tab.getComponent(FileCanvasView);
    if (dirty) {
      expect(creations.getDocDraft(route.agentId, rootDir, path)).toMatchObject({ ...draft, diskChangedToBinary: true, isBinary: false });
      await expectBinaryDraftConflict(canvas, draft.content);
    } else {
      expectBinaryCanvas(canvas);
    }
    await tab.trigger('keydown', { key: 's', ctrlKey: true });
    expect(send.mock.calls.some(([msg]) => msg.type === 'write_file')).toBe(false);
  });

  it('R2-F7: probes a dirty Markdown draft on reopen and only saves against a verified text target', async () => {
    const name = 'README.md';
    const path = `${rootDir}/${name}`;
    creations.byAgent[route.agentId].list = [{ id: 'atlas', rootDir, sessionId: route.sessionId }];
    let disk = { content: '# Initial text', mtimeMs: 100, size: 14 };
    const send = mockWorkbenchFiles(chat, { [rootDir]: [{ name, type: 'file' }] }, {}, request => {
      if (request.type === 'read_file') return { type: 'file_content', ...disk };
    });
    const reads = () => send.mock.calls.map(([msg]) => msg).filter(msg => msg.type === 'read_file');
    const writes = () => send.mock.calls.map(([msg]) => msg).filter(msg => msg.type === 'write_file');
    const first = render(CreationTab, { props: routeProps });
    await flushPromises();
    const original = first.getComponent(FileCanvasView);
    await button(original, t('creation.canvas.edit')).trigger('click');
    await original.get('textarea').setValue('# Unsaved draft');
    expect(reads()).toHaveLength(1);
    first.unmount(); // Back to Galaxy drops the drawer's CreationTab.
    const reopened = render(CreationTab, { props: routeProps });
    await flushPromises();
    expect(reads().map(msg => msg.filePath)).toEqual([path, path]);
    const canvas = reopened.getComponent(FileCanvasView);
    const save = canvas.get('.canvas-save-btn');
    expect(canvas.props('file')).toMatchObject({ diskChangedOnDisk: false, isDirty: true, content: '# Unsaved draft' });
    expect(save.element.disabled).toBe(false);
    await save.trigger('click');
    await flushPromises();
    expect(writes()).toEqual([expect.objectContaining({ filePath: path, content: '# Unsaved draft',
      requireTextTarget: true, expectedMtimeMs: 100, expectedSize: 14 })]);
    expect(canvas.props('file').isDirty).toBe(false);

    // Keep the fixture's disk in sync with the acknowledged write before editing again.
    disk = { content: '# Unsaved draft', mtimeMs: 100, size: 14 };
    if (!canvas.find('textarea').exists()) await button(canvas, t('creation.canvas.edit')).trigger('click');
    canvas.vm.$emit('update:content', '# New draft', ['keep-dialogue']);
    await Vue.nextTick();
    const { baseMtimeMs, baseSize } = canvas.props('file');
    disk = { content: '# Text changed on disk', mtimeMs: 300, size: 22 };
    await openOverflowAction(reopened, t('creation.workbench.refresh'));
    await flushPromises();
    expect(reads()).toHaveLength(3);
    expect(canvas.props('file')).toMatchObject({ diskChangedOnDisk: true, baseMtimeMs, baseSize,
      isDirty: true, content: '# New draft' });
    expect(save.element.disabled).toBe(true);
    expect(button(canvas, getLocale() === 'zh-CN' ? '从磁盘重新加载' : 'Reload from disk').element.disabled).toBe(false);
    await button(canvas, getLocale() === 'zh-CN' ? '覆盖磁盘文件' : 'Overwrite disk').trigger('click');
    await flushPromises();
    expect(writes()).toHaveLength(2);
    expect(writes()[1]).toMatchObject({ filePath: path, content: '# New draft', requireTextTarget: true, expectedWritingLocks: ['keep-dialogue'] });
    expect(writes()[1]).not.toHaveProperty('expectedMtimeMs');
    expect(writes()[1]).not.toHaveProperty('expectedSize');
    expect(canvas.props('file').isDirty).toBe(false);
  });

  it('R3-F6: the automatic refresh after an Agent turn detects a text conflict without rebasing the draft', async () => {
    const name = 'README.md';
    const path = `${rootDir}/${name}`;
    creations.byAgent[route.agentId].list = [{ id: 'atlas', rootDir, sessionId: route.sessionId }];
    let disk = { content: 'Original', mtimeMs: 100, size: 8 };
    const send = mockWorkbenchFiles(chat, { [rootDir]: [{ name, type: 'file' }] }, {}, request => {
      if (request.type === 'read_file') return { type: 'file_content', ...disk };
    });
    const tab = render(CreationTab, { props: routeProps });
    await flushPromises();
    const canvas = tab.getComponent(FileCanvasView);
    await button(canvas, t('creation.canvas.edit')).trigger('click');
    await canvas.get('textarea').setValue('Unsaved draft');
    const turn = type => chat.handleYeaftOutput({ type: 'yeaft_output', agentId: route.agentId,
      event: { type, turnId: 'editing-turn', vpId: 'writer', sessionId: route.sessionId } });
    vi.useFakeTimers();
    try {
      turn('vp_turn_start');
      await Vue.nextTick();
      expect(chat.isYeaftSessionProcessing(route.sessionId, route.agentId)).toBe(true);
      disk = { content: 'Agent text', mtimeMs: 200, size: 10 };
      turn('vp_turn_end');
      await Vue.nextTick();
      expect(chat.isYeaftSessionProcessing(route.sessionId, route.agentId)).toBe(false);
      await vi.advanceTimersByTimeAsync(450);
      await flushPromises();
      expect(send.mock.calls.filter(([msg]) => msg.type === 'read_file').map(([msg]) => msg.filePath)).toEqual([path, path]);
      expect(canvas.props('file')).toMatchObject({ isDirty: true, content: 'Unsaved draft', savedContent: 'Original',
        diskChangedOnDisk: true, baseMtimeMs: 100, baseSize: 8, observedDiskMtimeMs: 200, observedDiskSize: 10 });
      expect(canvas.get('.canvas-save-btn').element.disabled).toBe(true);
      await button(canvas, getLocale() === 'zh-CN' ? '从磁盘重新加载' : 'Reload from disk').trigger('click');
      await flushPromises();
      expect(canvas.props('file')).toMatchObject({ content: 'Agent text', isDirty: false,
        diskChangedOnDisk: false, baseMtimeMs: 200, baseSize: 10 });
      expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'write_file' }));
    } finally {
      vi.useRealTimers();
    }
  });

  it('R3-F7: probes the second dirty document on first selection after remount and retains binary conflict on read error', async () => {
    const first = `${rootDir}/README.md`;
    const second = `${rootDir}/Second.md`;
    creations.byAgent[route.agentId].list = [{ id: 'atlas', rootDir, sessionId: route.sessionId }];
    let secondDisk = { content: 'Second on disk' };
    const send = mockWorkbenchFiles(chat, {
      [rootDir]: ['README.md', 'Second.md'].map(name => ({ name, type: 'file' })),
    }, { [first]: 'First on disk' }, msg => {
      if (msg.type === 'read_file' && msg.filePath === second) return { type: 'file_content', ...secondDisk };
    });
    const reads = () => send.mock.calls.filter(([msg]) => msg.type === 'read_file').map(([msg]) => msg.filePath);
    const selectSecond = async tab => {
      await tab.get('.creation-wb-tree-row[title="Second.md"]').trigger('click');
      await flushPromises();
    };
    const edit = async (tab, content) => {
      const canvas = tab.getComponent(FileCanvasView);
      if (!canvas.find('textarea').exists()) await button(canvas, t('creation.canvas.edit')).trigger('click');
      await canvas.get('textarea').setValue(content);
    };
    const tab = render(CreationTab, { props: routeProps });
    await flushPromises();
    await edit(tab, 'First draft');
    await selectSecond(tab);
    await edit(tab, 'Second draft');
    tab.unmount();

    secondDisk = { isBinary: true, size: 4096 };
    const reopened = render(CreationTab, { props: routeProps });
    await flushPromises();
    expect(reads()).toEqual([first, second, first]);
    expect(reopened.vm.activeDocFile).toMatchObject({ path: first, content: 'First draft', isDirty: true });
    await selectSecond(reopened);
    expect(reads()).toEqual([first, second, first, second]);
    const canvas = reopened.getComponent(FileCanvasView);
    expect(canvas.props('file')).toMatchObject({ path: second, diskChangedToBinary: true, isDirty: true });
    await expectBinaryDraftConflict(canvas, 'Second draft');

    secondDisk = { error: 'Permission denied', content: '' };
    await openOverflowAction(reopened, t('creation.workbench.refresh'));
    await flushPromises();
    expect(reads()).toEqual([first, second, first, second, second]);
    expect(canvas.props('file')).toMatchObject({ diskChangedToBinary: true, isDirty: true, content: 'Second draft' });
    await expectBinaryDraftConflict(canvas, 'Second draft');
  });

  it('R4-F4: starts a new probe visit when a cached Session’s CreationTab is reactivated', async () => {
    const first = `${rootDir}/README.md`;
    const second = `${rootDir}/Second.md`;
    const otherRoute = { ...routeProps, sessionId: 'session-b', routeKey: 'yeaft:agent-a:session-b',
      conversationId: '_workbench:yeaft:agent-a:session-b', workDir: '/workspace/other' };
    creations.byAgent[route.agentId].list = [
      { id: 'atlas', rootDir, sessionId: route.sessionId },
      { id: 'other', rootDir: otherRoute.workDir, sessionId: otherRoute.sessionId },
    ];
    let secondDisk = { content: 'Second on disk' };
    const send = mockWorkbenchFiles(chat, {
      [rootDir]: ['README.md', 'Second.md'].map(name => ({ name, type: 'file' })),
    }, { [first]: 'First on disk' }, msg => {
      if (msg.type === 'read_file' && msg.filePath === second) return { type: 'file_content', ...secondDisk };
    });
    const reads = () => send.mock.calls.filter(([msg]) => msg.type === 'read_file').map(([msg]) => msg.filePath);
    const selected = Vue.shallowRef(routeProps);
    const wrapper = render({ setup: () => () => Vue.h(Vue.KeepAlive, null, {
      default: () => Vue.h(CreationTab, { ...selected.value, key: selected.value.routeKey }),
    }) });
    const tab = () => wrapper.getComponent(CreationTab);
    const select = async name => {
      await tab().get(`.creation-wb-tree-row[title="${name}"]`).trigger('click');
      await flushPromises();
    };
    const edit = async text => {
      const canvas = tab().getComponent(FileCanvasView);
      if (!canvas.find('textarea').exists()) await button(canvas, t('creation.canvas.edit')).trigger('click');
      await canvas.get('textarea').setValue(text);
    };
    await flushPromises();
    const cached = tab().vm.$.uid;
    await edit('First draft');
    await select('Second.md');
    await edit('Second draft');
    await select('README.md');
    expect(reads()).toEqual([first, second]);

    selected.value = otherRoute;
    await flushPromises();
    expect(tab().vm.activeCreation.id).toBe('other');
    secondDisk = { isBinary: true, size: 4096 };
    selected.value = routeProps;
    await flushPromises();
    expect(tab().vm.$.uid).toBe(cached);
    expect(reads()).toEqual([first, second, first]);
    expect(tab().vm.activeDocFile).toMatchObject({ path: first, content: 'First draft', isDirty: true });
    await select('Second.md');
    expect(reads()).toEqual([first, second, first, second]);
    expect(tab().vm.activeDocFile).toMatchObject({ path: second, content: 'Second draft', isDirty: true, diskChangedToBinary: true });
  });

  it('R5-F5: queues a fresh dirty probe when KeepAlive reactivates before the old probe settles', async () => {
    const path = `${rootDir}/README.md`;
    const otherRoute = { ...routeProps, sessionId: 'session-b', routeKey: 'yeaft:agent-a:session-b',
      conversationId: '_workbench:yeaft:agent-a:session-b', workDir: '/workspace/other' };
    creations.byAgent[route.agentId].list = [
      { id: 'atlas', rootDir, sessionId: route.sessionId },
      { id: 'other', rootDir: otherRoute.workDir, sessionId: otherRoute.sessionId },
    ];
    let hold = false;
    let binary = false;
    let oldProbe;
    const send = mockWorkbenchFiles(chat, { [rootDir]: [{ name: 'README.md', type: 'file' }] }, {}, msg => {
      if (msg.type !== 'read_file' || msg.filePath !== path) return;
      if (hold) {
        oldProbe = msg;
        return true;
      }
      return { type: 'file_content', ...(binary ? { isBinary: true, size: 4096 } : { content: 'On disk' }) };
    });
    const reads = () => send.mock.calls.filter(([msg]) => msg.type === 'read_file' && msg.filePath === path);
    const selected = Vue.shallowRef(routeProps);
    const wrapper = render({ setup: () => () => Vue.h(Vue.KeepAlive, null, {
      default: () => Vue.h(CreationTab, { ...selected.value, key: selected.value.routeKey }),
    }) });
    await flushPromises();
    const tab = wrapper.getComponent(CreationTab);
    const uid = tab.vm.$.uid;
    const canvas = tab.getComponent(FileCanvasView);
    await button(canvas, t('creation.canvas.edit')).trigger('click');
    await canvas.get('textarea').setValue('Unsaved');
    hold = true;
    const refresh = tab.vm.refreshWorkspace();
    await flushPromises();
    expect(oldProbe).toMatchObject({ filePath: path });
    expect(tab.vm.activeDocFile.probingDisk).toBe(true);

    selected.value = otherRoute;
    await flushPromises();
    expect(wrapper.getComponent(CreationTab).vm.activeCreation.id).toBe('other');
    hold = false;
    binary = true;
    selected.value = routeProps;
    await flushPromises();
    expect(wrapper.getComponent(CreationTab).vm.$.uid).toBe(uid);
    expect(reads()).toHaveLength(2);
    expect(tab.vm.activeDocFile.diskChangedToBinary).toBe(false);

    respondWorkbench(oldProbe, { type: 'file_content', content: 'On disk' });
    await refresh;
    await flushPromises();
    expect(reads()).toHaveLength(3);
    expect(tab.vm.activeDocFile).toMatchObject({ content: 'Unsaved', isDirty: true, diskChangedToBinary: true, probingDisk: false });
  });

  it('R6-F4: a cached tab reprobes a shared dirty draft when another tab finishes its stale probe', async () => {
    const path = `${rootDir}/README.md`;
    const sessionId = 'session-b';
    const otherKey = `yeaft:${route.agentId}:${sessionId}`;
    const otherRoute = { ...routeProps, sessionId, routeKey: otherKey, conversationId: `_workbench:${otherKey}`,
      workspaceGeneration: workbenchWorkspaceGeneration(otherKey, rootDir) };
    creations.byAgent[route.agentId].list = [{ id: 'atlas', rootDir, sessionId: route.sessionId }];
    vi.spyOn(creations, 'findByFolder').mockResolvedValue(null); // Tab B uses the cached folder match.
    let heldProbe;
    let hold = false;
    let binary = false;
    const send = mockWorkbenchFiles(chat, { [rootDir]: [{ name: 'README.md', type: 'file' }] }, {}, msg => {
      if (msg.type !== 'read_file') return;
      if (hold) {
        heldProbe = msg;
        return true;
      }
      return { type: 'file_content', ...(binary ? { isBinary: true, size: 4096 } : { content: 'On disk' }) };
    });
    const readSessions = () => send.mock.calls.filter(([msg]) => msg.type === 'read_file').map(([msg]) => msg.workbenchRoute.sessionId);
    const selected = Vue.shallowRef(otherRoute);
    const wrapper = render({ setup: () => () => Vue.h(Vue.KeepAlive, null, {
      default: () => Vue.h(CreationTab, { ...selected.value, key: selected.value.routeKey }),
    }) });
    const activeTab = () => wrapper.getComponent(CreationTab);
    await flushPromises();
    const tabB = activeTab().vm;
    expect(tabB.activeDocFile).toMatchObject({ path, content: 'On disk' });
    selected.value = routeProps;
    await flushPromises();
    const tabA = activeTab().vm;
    expect(tabA.$.uid).not.toBe(tabB.$.uid);
    expect(tabA.activeCreation.id).toBe(tabB.activeCreation.id);
    expect(tabA.activeDocFile).toBe(tabB.activeDocFile);
    tabA.onDocContentUpdate('Unsaved');
    const readsBeforeProbe = readSessions();
    hold = true;
    const refresh = tabA.refreshWorkspace();
    await flushPromises();
    expect(heldProbe).toMatchObject({ filePath: path, workbenchRoute: { sessionId: route.sessionId } });
    expect(tabA.activeDocFile.probingDisk).toBe(true);

    hold = false;
    binary = true;
    selected.value = otherRoute;
    await flushPromises();
    expect(activeTab().vm.$.uid).toBe(tabB.$.uid);
    expect(tabA.$.isDeactivated).toBe(true);
    expect(readSessions()).toEqual([...readsBeforeProbe, route.sessionId]);
    expect(tabB.activeDocFile.diskChangedToBinary).toBe(false);
    respondWorkbench(heldProbe, { type: 'file_content', content: 'On disk' });
    await refresh;
    await flushPromises();
    expect(readSessions()).toEqual([...readsBeforeProbe, route.sessionId, sessionId]);
    expect(tabB.activeDocFile).toMatchObject({ content: 'Unsaved', isDirty: true, diskChangedToBinary: true, probingDisk: false });
  });

  it('R2-F8: only creates download anchors for safe correlated video metadata', async () => {
    const { default: FilesTab } = await import('../../web/components/FilesTab.js');
    const name = 'clip.mp4';
    const path = `${rootDir}/${name}`;
    const send = mockWorkbenchFiles(chat, { [rootDir]: [{ name, type: 'file' }] }, {}, request => {
      if (request.type === 'video_metadata') return true;
    });
    const files = render(FilesTab, { props: routeProps });
    await flushPromises();
    const create = vi.spyOn(document, 'createElement');
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const download = async previewUrl => {
      await files.get(`[data-tree-path$="/${name}"]`).trigger('contextmenu');
      await button(files, t('files.download'), '.ctx-menu .ctx-menu-item').trigger('click');
      const [request] = send.mock.lastCall;
      expect(request).toMatchObject({ type: 'video_metadata', download: true, filePath: path });
      expect(request.requestId).toEqual(expect.any(String));
      respondWorkbench(request, { type: 'video_metadata', videoStream: true, previewUrl });
      await flushPromises();
    };
    const anchors = () => create.mock.calls.filter(([tag]) => tag === 'a');
    for (const unsafe of ['https://evil.example/a.mp4', 'javascript:alert(1)', String.raw`/\evil.example/a.mp4`]) {
      await download(unsafe);
      expect(anchors(), unsafe).toHaveLength(0);
      expect(click, unsafe).not.toHaveBeenCalled();
    }
    await download('/api/preview/clip?token=local-capability');
    expect(anchors()).toHaveLength(1);
    expect(click).toHaveBeenCalledTimes(1);
    const [anchor] = click.mock.contexts;
    expect(anchor.download).toBe(name);
    expect(anchor.href).toBe(`${location.origin}/api/preview/clip?token=local-capability&download=1`);
  });

  it('keeps a Files text draft when a correlated read reports binary, and blocks unsafe downloads', async () => {
    const { default: FilesTab } = await import('../../web/components/FilesTab.js');
    const name = 'notes.txt';
    const path = `${rootDir}/${name}`;
    const send = mockWorkbenchFiles(chat, { [rootDir]: [{ name, type: 'file' }] }, { [path]: 'On disk' });
    const files = render(FilesTab, { props: routeProps });
    await flushPromises();
    await files.get(`[data-tree-path$="/${name}"]`).trigger('click');
    await flushPromises();
    await files.get('.file-action-canvas').trigger('click');
    const canvas = files.getComponent(FileCanvasView);
    await button(canvas, t('creation.canvas.edit')).trigger('click');
    await canvas.get('textarea').setValue('Unsaved text');
    const [read] = send.mock.calls.find(([msg]) => msg.type === 'read_file');
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    for (const previewUrl of ['https://evil.example/api/preview/1', 'javascript:void(0)', '/api/preview/local']) {
      respondWorkbench(read, { type: 'file_content', isBinary: true, content: 'not editable', previewUrl });
      await flushPromises();
      expectBinaryCanvas(files.getComponent(FileCanvasView));
      expect(files.vm.activeFile).toMatchObject({ content: 'Unsaved text', originalContent: 'On disk', isDirty: true });
      expect(files.findAll('.file-content-actions button').map(el => el.text())).not.toContain(t('files.edit'));
      expect(files.find('.file-content-actions button[title$="(Ctrl+S)"]').exists()).toBe(false);
      await button(files, t('files.download'), '.file-content-actions button').trigger('click');
      expect(click).toHaveBeenCalledTimes(previewUrl === '/api/preview/local' ? 1 : 0);
    }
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

  it.each([
    ['cover.png', 'img.canvas-image-el', 'load', 'media-load'],
    ['cover.png', 'img.canvas-image-el', 'error', 'media-error'],
    ['clip.mp4', 'video.canvas-video-el', 'loadedmetadata', 'media-load'],
    ['clip.mp4', 'video.canvas-video-el', 'error', 'media-error'],
  ])('mounts %s (%s) while loading and propagates %s to Files', async (name, selector, event, emitted) => {
    const { default: FilesTab } = await import('../../web/components/FilesTab.js');
    const isVideo = name.endsWith('.mp4');
    const path = `${rootDir}/${name}`;
    const previewUrl = `/api/preview/${name}?token=fixture`;
    mockWorkbenchFiles(chat, { [rootDir]: [{ name, type: 'file' }] }, {}, request => {
      if (request.type === 'read_file' && request.filePath === path) {
        return { type: 'file_content', binary: true, mimeType: 'image/png', previewUrl };
      }
      if (request.type === 'video_metadata' && request.filePath === path) {
        return { type: 'video_metadata', videoStream: true, mimeType: 'video/mp4', previewUrl };
      }
    });
    const wrapper = render(FilesTab, { props: routeProps });
    await flushPromises();
    await wrapper.get(`[data-tree-path="${path}"]`).trigger('click');
    await flushPromises();
    await wrapper.get('.file-action-canvas').trigger('click');
    const canvas = wrapper.getComponent(FileCanvasView);
    const file = canvas.props('file');
    expect(file).toMatchObject({ path, previewLoading: true });
    expect(canvas.find('.canvas-media-loading-overlay').exists()).toBe(true);
    const media = canvas.get(selector);
    const url = new URL(previewUrl, location.href).href;
    expect(media.attributes('src')).toBe(url);
    await media.trigger(event);
    expect(canvas.emitted(emitted)).toEqual([[{ path, url }]]);
    expect(file.previewLoading).toBe(false);
    expect(file.previewError).toBe(event === 'error'
      ? t(isVideo ? 'files.videoPreviewLoadFailed' : 'files.previewLoadFailed') : null);
    expect(canvas.find('.canvas-media-loading-overlay').exists()).toBe(false);
  });

  it('invalidates cached CodeMirror state when Canvas edits a Files text buffer', async () => {
    const [{ default: FilesTab }, { updateFileText }] = await Promise.all([
      import('../../web/components/FilesTab.js'), import('../../web/components/files/fileEditor.js'),
    ]);
    const path = `${rootDir}/README.md`;
    mockWorkbenchFiles(chat, { [rootDir]: [{ name: 'README.md', type: 'file' }] }, { [path]: '# Original' });
    const wrapper = render(FilesTab, { props: routeProps });
    await flushPromises();
    await wrapper.get(`[data-tree-path="${path}"]`).trigger('click');
    await flushPromises();
    await wrapper.get('.file-action-canvas').trigger('click');
    const canvas = wrapper.getComponent(FileCanvasView);
    const file = canvas.props('file');
    file.cmState = { cached: 'old CodeMirror document' };
    await button(canvas, t('creation.canvas.edit')).trigger('click');
    await canvas.get('textarea').setValue('# Updated in Canvas');
    expect(file).toMatchObject({ content: '# Updated in Canvas', isDirty: true, cmState: null });
    // Test the shared helper too: FilesTab's defensive invalidation must not hide a regression here.
    const buffer = { content: '# Original', originalContent: '# Original', cmState: { cached: true } };
    updateFileText(buffer, '# Edited');
    expect(buffer).toMatchObject({ content: '# Edited', isDirty: true, cmState: null });
  });

  it.each([
    ['images', 'image', 'png', '.creation-wb-image-card'],
    ['videos', 'video', 'mp4', '.creation-wb-video-card'],
  ])('keeps the selection in tab %s (%s) by path after a rescan prepends a file', async (tab, kind, ext, card) => {
    const initial = `Z-selected.${ext}`;
    const added = `A-prepended.${ext}`;
    const files = [{ name: initial, type: 'file' }];
    creations.byAgent[route.agentId].list = [{ id: 'rescan', rootDir, sessionId: route.sessionId }];
    mockWorkbenchFiles(chat, { [rootDir]: files }, {}, request => {
      const previewUrl = `/api/preview/${basename(request.filePath || 'unused')}?token=fixture`;
      if (request.type === 'read_file') return { type: 'file_content', binary: true, mimeType: 'image/png', previewUrl };
      if (request.type === 'video_metadata') return { type: 'video_metadata', videoStream: true, previewUrl };
    });
    const wrapper = render(CreationTab, { props: routeProps });
    await flushPromises();
    await creationTab(wrapper, tab).trigger('click');
    await flushPromises();
    await wrapper.get(card).trigger('click');
    await flushPromises();
    const selection = () => wrapper.getComponent(FileCanvasView).props('file');
    expect(selection()).toMatchObject({ path: `${rootDir}/${initial}`, fileType: kind });
    files.unshift({ name: added, type: 'file' });
    await openOverflowAction(wrapper, t('creation.workbench.refresh'));
    await flushPromises();
    const filesAfterScan = kind === 'image' ? wrapper.vm.imageFiles : wrapper.vm.videoFiles;
    expect(filesAfterScan.map(item => item.path)).toEqual([`${rootDir}/${added}`, `${rootDir}/${initial}`]);
    expect(wrapper.get('.creation-wb-media-detail .canvas-media-nav-inline .canvas-zoom-readout').text()).toBe('2 / 2');
    expect(selection()).toMatchObject({ path: `${rootDir}/${initial}`, fileType: kind });
  });

  it('R8-F3: opens the literal POSIX backslash file from Markdown and blocks network paths', async () => {
    const repo = '/repo';
    const readme = `${repo}/README.md`;
    const literal = String.raw`/repo/chapter\draft.md`;
    const nested = `${repo}/chapter/draft.md`;
    creations.byAgent[route.agentId].list = [{ id: 'backslash-links', rootDir: repo, sessionId: route.sessionId }];
    const send = mockWorkbenchFiles(chat, {
      [repo]: [{ name: 'README.md', type: 'file' }, { name: 'chapter', type: 'directory' },
        { name: String.raw`chapter\draft.md`, type: 'file' }],
      [`${repo}/chapter`]: [{ name: 'draft.md', type: 'file' }],
    }, {
      [readme]: String.raw`[draft](chapter%5Cdraft.md) [evil](\\\evil.example/x) [evil](/\evil.example/x)`,
      [literal]: '# Literal backslash',
      [nested]: '# Nested file',
    });
    const wrapper = render(CreationTab, { props: { ...routeProps, workDir: repo,
      workspaceGeneration: workbenchWorkspaceGeneration(routeKey, repo) } });
    await flushPromises();
    await showReading(wrapper);
    expect(wrapper.vm.docFiles.map(file => file.path)).toEqual(expect.arrayContaining([literal, nested]));
    const canvas = wrapper.getComponent(FileCanvasView);
    expect(canvas.props('file').path).toBe(readme);
    const [draftLink, ...unsafeLinks] = canvas.findAll('.canvas-doc-content a');
    expect(unsafeLinks.map(link => [link.text(), link.attributes('href'), link.attributes('data-workspace-href')]))
      .toEqual([['evil', undefined, undefined], ['evil', undefined, undefined]]);
    await draftLink.trigger('click');
    await flushPromises();
    await showReading(wrapper);
    expect(canvas.props('file').path).toBe(literal);
    expect(canvas.get('h1').text()).toBe('Literal backslash');
    expect(send.mock.calls.map(([msg]) => msg).filter(msg => msg.type === 'read_file').map(msg => msg.filePath))
      .toEqual([readme, literal]);
  });

  it('F7: never aliases a literal POSIX backslash file to a nested file’s persisted workflow', async () => {
    const { isPersistableDocPath } = await import('../../web/components/workbench/CreationTab.js');
    const literal = 'chapter\\draft.md';
    const nested = 'chapter/draft.md';
    expect(isPersistableDocPath(literal)).toBe(false);
    expect(isPersistableDocPath(nested)).toBe(true);
    creations.byAgent[route.agentId].list = [{ id: 'atlas', rootDir, sessionId: route.sessionId }];
    const review = { jobId: 'nested-review', scope: 'document', status: 'completed',
      annotations: [{ id: 'nested-note', title: 'Nested file only', severity: 'blocker', status: 'open' }] };
    for (const event of [
      { type: 'doc_state_updated', status: 'review' }, { type: 'doc_review_updated', review },
    ]) creations.handleCreationEvent({ agentId: route.agentId, event: { creationId: 'atlas', filePath: nested, ...event } });
    const loadReview = vi.spyOn(creations, 'loadDocReview').mockResolvedValue(review);
    mockWorkbenchFiles(chat, {
      [rootDir]: [{ name: literal, type: 'file' }, { name: 'chapter', type: 'directory' }],
      [`${rootDir}/chapter`]: [{ name: 'draft.md', type: 'file' }],
    }, { [`${rootDir}/${literal}`]: 'Literal backslash', [`${rootDir}/${nested}`]: 'Nested file' });
    const tab = render(CreationTab, { props: routeProps });
    await flushPromises();
    const canvas = tab.getComponent(FileCanvasView);
    const open = async relPath => {
      const entry = tab.vm.docFiles.find(file => file.relPath === relPath);
      expect(entry).toBeDefined();
      tab.vm.onDocTreeClick(entry);
      await flushPromises();
      expect(canvas.props('file').path).toBe(`${rootDir}/${relPath}`);
    };
    await open(nested);
    expect(canvas.props('docStatus')).toBe('review');
    await canvas.get('.canvas-review-trigger').trigger('click');
    await flushPromises();
    expect(canvas.get('.canvas-review-card-title').text()).toBe('Nested file only');
    expect(loadReview).toHaveBeenLastCalledWith(route.agentId, 'atlas', nested);
    loadReview.mockClear();
    await open(literal);
    expect(canvas.props('docStatus')).toBe('draft');
    expect(canvas.props('persistedDocPath')).toBe('');
    if (!canvas.find('.canvas-review-panel').exists()) await canvas.get('.canvas-review-trigger').trigger('click');
    await flushPromises();
    expect(canvas.get('.canvas-review-panel').findAll('.canvas-review-card')).toHaveLength(0);
    expect(loadReview).not.toHaveBeenCalled();
  });

  it('onboards an unbound folder, scans its nested files into modality tabs, saves a document and opens Files', async () => {
    const existing = { id: 'other', title: 'Other Creation', rootDir: '/workspace/other' };
    const creation = { id: 'atlas', title: 'Atlas Creation', rootDir, sessionId: route.sessionId };
    creations.byAgent[route.agentId].list = [existing];
    vi.spyOn(creations, 'bindFolderAsCreation');
    const chapter = `${rootDir}/chapters/part-1/opening.md`;
    const send = mockWorkbenchFiles(chat, {
      [rootDir]: [{ name: 'README.md', type: 'file' }, { name: 'chapters', type: 'directory' }, { name: 'cover.png', type: 'file' }, { name: 'intro.mp4', type: 'file' }, { name: 'build.js', type: 'file' }],
      [`${rootDir}/chapters`]: [{ name: 'part-1', type: 'directory' }],
      [`${rootDir}/chapters/part-1`]: [{ name: 'opening.md', type: 'file' }],
    }, { [`${rootDir}/README.md`]: '# Atlas overview', [chapter]: '# Opening chapter' }, request => {
      if (request.type === 'create_file') return { type: 'file_op_result', operation: 'create', success: true };
      if (request.type === 'video_metadata') return { type: 'video_metadata', videoStream: true, previewUrl: '/api/preview/intro' };
    });
    interceptSocket(chat, request => {
      if (request.type !== 'creation_request') return;
      let data;
      if (request.op === 'find_by_folder') data = { creation: null };
      else if (request.op === 'create_creation') data = { creation, nodes: [], sources: [] };
      else return;
      queueMicrotask(() => creations.handleCreationResponse({
        type: 'creation_response', agentId: request.agentId, requestId: request.requestId, op: request.op, ok: true, data,
      }));
      return true;
    });
    const wrapper = render(CreationTab, { props: routeProps });
    await flushPromises();
    const onboarding = wrapper.get('.creation-wb-onboarding');
    expect(onboarding.findAll('.creation-wb-action-title').map(el => el.text())).toEqual([
      t('creation.workbench.createNew'), t('creation.workbench.useCurrentFolder'),
    ]);
    expect(onboarding.get('.creation-wb-existing-section h3').text()).toBe(t('creation.workbench.openExisting'));
    expect(onboarding.get('.creation-wb-existing-list button').text()).toContain(existing.title);
    await onboarding.findAll('.creation-wb-action-card')[1].trigger('click');
    await flushPromises();
    expect(creations.bindFolderAsCreation).toHaveBeenCalledWith({ agentId: route.agentId, sessionId: route.sessionId, rootDir });
    expect(creations.creationsForAgent(route.agentId)).toContainEqual(creation);
    expect(wrapper.find('.creation-wb-onboarding').exists()).toBe(false);
    expect(send.mock.calls.map(([msg]) => msg).filter(msg => msg.type === 'list_directory').map(msg => msg.dirPath))
      .toEqual([rootDir, `${rootDir}/chapters`, `${rootDir}/chapters/part-1`]);
    const tabs = wrapper.findAll('.creation-wb-tab');
    expect(tabs.map(tab => tab.get('span').text())).toEqual([
      t('creation.workbench.docs'),
      t('creation.workbench.images'),
      t('creation.workbench.videos'),
      t('creation.workbench.sources'),
    ]);
    expect(tabs.slice(0, 3).map(tab => tab.get('.creation-wb-tab-count').text())).toEqual(['2', '1', '1']);
    await tabs[1].trigger('click');
    expect(tabs[1].attributes('aria-selected')).toBe('true');
    expect(wrapper.get('.creation-wb-image-card').text()).toContain('cover.png');
    await tabs[2].trigger('click');
    expect(tabs[2].attributes('aria-selected')).toBe('true');
    expect(wrapper.get('.creation-wb-video-card').text()).toContain('intro.mp4');
    await wrapper.get('.creation-wb-video-card').trigger('click');
    await flushPromises();
    expect(wrapper.get('video').attributes('data-canvas-path')).toBe(`${rootDir}/intro.mp4`);
    await tabs[0].trigger('click');
    await showReading(wrapper);
    expect(wrapper.getComponent(FileCanvasView).get('h1').text()).toBe('Atlas overview');
    expect(wrapper.find('.creation-wb-tree-row[title="chapters/part-1/opening.md"]').exists()).toBe(false);
    await wrapper.get('.creation-wb-tree-row.is-folder[title="chapters/part-1"]').trigger('click');
    await wrapper.get('.creation-wb-tree-row[title="chapters/part-1/opening.md"]').trigger('click');
    await flushPromises();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'read_file', filePath: chapter, workbenchRoute: route }));
    const canvas = wrapper.getComponent(FileCanvasView);
    await showReading(canvas);
    expect(canvas.get('h1').text()).toBe('Opening chapter');
    await button(canvas, t('creation.canvas.edit')).trigger('click');
    await canvas.get('textarea').setValue('# Revised chapter');
    await canvas.get('.canvas-save-btn').trigger('click');
    await flushPromises();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'write_file', filePath: chapter, content: '# Revised chapter', workbenchRoute: route }));
    expect(canvas.find('.canvas-save-btn').exists()).toBe(false);
    await wrapper.get(`[aria-label="${t('creation.workbench.addMenu')}"]`).trigger('click');
    await button(wrapper, t('creation.workbench.newDoc'), '[role="menuitem"]').trigger('click');
    await wrapper.get('.creation-wb-mini-input').setValue('notes.md');
    await wrapper.get('.creation-wb-mini-input').trigger('keydown.enter');
    await flushPromises();
    const types = ['list_directory', 'read_file', 'write_file', 'create_file', 'video_metadata'];
    const calls = send.mock.calls.map(([msg]) => msg).filter(msg => types.includes(msg.type));
    expect(new Set(calls.map(msg => msg.type))).toEqual(new Set(types));
    for (const msg of calls) expect(msg, msg.type).toMatchObject({ creationId: creation.id, workbenchRoute: route });
    expect(calls).toContainEqual(expect.objectContaining({ type: 'create_file', filePath: `${rootDir}/notes.md`, isDirectory: false }));
    const openFiles = vi.fn();
    const openDir = vi.fn();
    window.addEventListener('workbench-open-capability', openFiles);
    window.addEventListener('workbench-files-open-dir', openDir);
    try {
      await openOverflowAction(wrapper, t('creation.workbench.openInFiles'));
      expect(openFiles.mock.calls[0][0].detail).toEqual({ routeKey, capabilityId: 'files' });
      expect(openDir.mock.calls[0][0].detail).toEqual({ routeKey, agentId: route.agentId, dirPath: rootDir, workspaceGeneration: routeProps.workspaceGeneration });
    } finally {
      window.removeEventListener('workbench-open-capability', openFiles);
      window.removeEventListener('workbench-files-open-dir', openDir);
    }
  });
});

describe('Creation launchers in Classic and Cosmos', () => {
  const alpha = { id: 'user_1700000000000_a3f:Alpha', online: true, capabilities: ['creations', 'creation_workbench_files', 'file_editor', 'workbench_session_routes'] };
  const beta = { id: 'user_1700000000000_b4f:Beta', name: 'Beta Studio', online: true, capabilities: ['creations', 'creation_workbench_files'] };
  const project = { id: 'maps', name: 'Map Project' };
  const linkedSession = { id: 'mapping', name: 'Mapping Session', workDir: rootDir };
  const atlas = { id: 'atlas', title: 'Field Atlas', kind: 'book', agentId: alpha.id, projectId: project.id, sessionId: linkedSession.id, rootDir };
  const film = { id: 'atlas', title: 'Night Film', kind: 'video', agentId: beta.id };
  let chat;
  let creations;
  let CreationCreateModal;

  beforeEach(async () => {
    resetPiniaStores();
    const stores = await registerBrowserStores();
    chat = stores.chat;
    const [{ useCreationsStore }, modal] = await Promise.all([
      import('../../web/stores/creations.js'), import('../../web/components/workbench/CreationCreateModal.js'),
    ]);
    CreationCreateModal = modal.default;
    creations = useCreationsStore();
    chat.agents = [alpha, beta];
    chat.currentAgent = alpha.id;
    chat.sessionProjects = [project];
    chat.sendWsMessage = vi.fn(() => false);
    stores.sessions.applySnapshotUpsert(linkedSession, alpha.id);
    stores.sessions.applySnapshotUpsert({ id: 'other', name: 'Other Agent Session' }, beta.id);
    creations.selectedAgentId = alpha.id;
    creations.byAgent[alpha.id] = { loaded: true, list: [atlas] };
    creations.byAgent[beta.id] = { loaded: true, list: [film] };
  });

  afterEach(() => vi.unstubAllGlobals());

  it.each([
    { sessionMode: 'existing', projectId: 'maps', newProjectName: '', existingSessionId: 'mapping' },
    { sessionMode: 'new', projectId: '', newProjectName: 'New Maps', existingSessionId: '' },
  ])('submits the Creation modal with the selected Project and $sessionMode Session', async selection => {
    creations.createWorkspaceCreation = vi.fn().mockResolvedValue({ agentId: alpha.id, creation: atlas, sessionId: atlas.sessionId });
    // Inline only Teleport so the real form remains queryable within its wrapper.
    const wrapper = render(CreationCreateModal, { stubs: { Teleport: true } });
    const [agentSelect, projectSelect] = wrapper.findAllComponents({ name: 'ModernSelect' });
    expect(agentSelect.props('options').map(option => option.label)).toEqual(['Alpha', 'Beta Studio']);
    expect(agentSelect.props('modelValue')).toBe(alpha.id);
    expect(wrapper.get('button[type="submit"]').element.disabled).toBe(true);
    await wrapper.get('#creation-create-title').setValue('New Atlas');
    const liveProjectSelect = wrapper.findAllComponents({ name: 'ModernSelect' })[1];
    expect(liveProjectSelect.props('options').find(option => option.value === project.id)?.label).toBe(project.name);
    await liveProjectSelect.get('.modern-select-trigger').trigger('click');
    await liveProjectSelect.findAll('.modern-select-option').find(opt => opt.text().includes(project.name)).trigger('click');
    await Vue.nextTick();
    const modes = () => wrapper.findAll('.creation-session-mode-toggle [role="radio"]');
    expect(modes().map(mode => mode.attributes('aria-checked'))).toEqual(['true', 'false']);
    await modes()[1].trigger('click');
    expect(modes()[1].attributes('aria-checked')).toBe('true');
    const sessionSelect = wrapper.findAllComponents({ name: 'ModernSelect' })[2];
    expect(sessionSelect.props('options').map(option => option.label)).toEqual([linkedSession.name]);
    sessionSelect.vm.pick(sessionSelect.props('options').find(option => option.value === linkedSession.id));
    await Vue.nextTick();
    if (selection.newProjectName) {
      const toggle = wrapper.get('.creation-create-inline-toggle');
      expect(toggle.text()).toBe(`+ ${t('creation.create.newProject')}`);
      await toggle.trigger('click');
      expect(wrapper.get('button[type="submit"]').element.disabled).toBe(true);
      await wrapper.get('input#creation-create-project').setValue(selection.newProjectName);
      await modes()[0].trigger('click');
      expect(modes()[0].attributes('aria-checked')).toBe('true');
      expect(wrapper.find('.creation-existing-session-wrap').exists()).toBe(false);
    }
    expect(wrapper.get('button[type="submit"]').element.disabled).toBe(false);
    await wrapper.get('form').trigger('submit');
    await flushPromises();
    expect(creations.createWorkspaceCreation).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      ...selection, agentId: alpha.id, title: 'New Atlas', kind: 'book',
    }));
    expect(wrapper.emitted('created')[0][0]).toMatchObject({ agentId: alpha.id, creation: atlas });
  });

  it.each(['upload failure', 'invalid-folder rejection', 'Project-phase timeout'])(
    'R3-8: unlocks workspace inputs after %s', async scenario => {
      const wrapper = render(CreationCreateModal, { props: { initialRootDir: rootDir }, stubs: { Teleport: true } });
      await wrapper.get('#creation-create-title').setValue('Retryable atlas');
      const folder = wrapper.get('#creation-create-folder');
      const dropzone = wrapper.get('.creation-dropzone');
      const fileInput = dropzone.get('input[type="file"]');
      const rpc = vi.spyOn(creations, 'request').mockRejectedValue(new Error('Invalid folder'));
      if (scenario === 'upload failure') {
        vi.spyOn(creations, 'uploadRawFiles').mockRejectedValue(new Error('Upload failed'));
        Object.defineProperty(fileInput.element, 'files', { configurable: true, value: [new File(['draft'], 'draft.md')] });
        await fileInput.trigger('change');
      } else if (scenario === 'Project-phase timeout') {
        vi.spyOn(chat, 'mutateProject').mockResolvedValue({ ok: false, error: 'Project timed out' });
        await wrapper.get('.creation-create-inline-toggle').trigger('click');
        await wrapper.get('input#creation-create-project').setValue('New Project');
      }
      await wrapper.get('form').trigger('submit');
      await flushPromises();
      expect(wrapper.get('[role="alert"]').text()).toContain({
        'upload failure': 'Upload failed', 'invalid-folder rejection': 'Invalid folder', 'Project-phase timeout': 'Project timed out',
      }[scenario]);
      expect(rpc.mock.calls.filter(([, op]) => op === 'create_creation')).toHaveLength(scenario === 'invalid-folder rejection' ? 1 : 0);
      expect(folder.element.disabled).toBe(false);
      await folder.setValue(`${rootDir}/changed`);
      expect(folder.element.value).toBe(`${rootDir}/changed`);
      expect(dropzone.attributes('aria-disabled')).toBe('false');
      expect(fileInput.element.disabled).toBe(false);
      expect(wrapper.text()).not.toContain(t('creation.create.workspacePendingHint'));
      expect(wrapper.text()).not.toContain(t('creation.create.workspaceCommittedHint'));
    },
  );

  it('F10: locks the committed folder and uploads on retry but accepts revised linkage and metadata', async () => {
    const create = vi.spyOn(creations, 'createWorkspaceCreation')
      .mockRejectedValueOnce(Object.assign(new Error('Session creation failed'), { partialCreation: atlas }))
      .mockResolvedValueOnce({ agentId: alpha.id, creation: atlas, sessionId: linkedSession.id });
    const wrapper = render(CreationCreateModal, { props: { initialRootDir: rootDir }, stubs: { Teleport: true } });
    await wrapper.get('#creation-create-title').setValue('New Atlas');
    expect(wrapper.get('#creation-create-folder').element.disabled).toBe(false);
    expect(wrapper.get('.creation-dropzone').attributes('aria-disabled')).toBe('false');
    await wrapper.get('form').trigger('submit');
    await flushPromises();

    expect(create).toHaveBeenCalledTimes(1);
    expect(wrapper.text()).toContain('Session creation failed');
    expect(wrapper.get('#creation-create-folder').element.disabled).toBe(true);
    const dropzone = wrapper.get('.creation-dropzone');
    expect(dropzone.attributes('aria-disabled')).toBe('true');
    expect(dropzone.attributes('tabindex')).toBe('-1');
    expect(dropzone.get('input[type="file"]').element.disabled).toBe(true);
    expect(wrapper.text()).toContain(t('creation.create.workspaceCommittedHint'));
    const title = wrapper.get('#creation-create-title');
    const category = wrapper.findAll('.creation-create-category-card').find(card => card.text().includes(t('creation.category.deck')));
    const projectSelect = wrapper.findAllComponents({ name: 'ModernSelect' })[1];
    const existingMode = wrapper.findAll('.creation-session-mode-toggle [role="radio"]')[1];
    expect([title.element.disabled, category.element.disabled, projectSelect.props('disabled'), existingMode.element.disabled]).toEqual([false, false, false, false]);
    await title.setValue('Revised Atlas');
    await category.trigger('click');
    const liveProjectSelect = wrapper.findAllComponents({ name: 'ModernSelect' })[1];
    liveProjectSelect.vm.pick(liveProjectSelect.props('options').find(option => option.value === project.id));
    await Vue.nextTick();
    await existingMode.trigger('click');
    const session = wrapper.findAllComponents({ name: 'ModernSelect' })[2];
    expect(session.props('disabled')).toBe(false);
    session.vm.pick(session.props('options').find(option => option.value === linkedSession.id));
    await Vue.nextTick();
    await wrapper.get('form').trigger('submit');
    await flushPromises();
    expect(create).toHaveBeenCalledTimes(2);
    expect(create).toHaveBeenLastCalledWith(expect.objectContaining({ resumeCreationId: atlas.id, rootDir,
      title: 'Revised Atlas', category: 'deck', projectId: project.id, sessionMode: 'existing', existingSessionId: linkedSession.id }));
  });

  it.each(['a newer open', 'explicit cancellation'])('ignores a late workspace resolution after %s, including its prompt', async supersededBy => {
    const { sessions } = await registerBrowserStores();
    chat.currentView = 'yeaft';
    chat.yeaftActiveSessionFilter = atlas.sessionId;
    sessions.setActive(atlas.sessionId, alpha.id);
    const slow = { ...atlas, id: 'slow', sessionId: 'slow-session' };
    // The newer open stays on the current Session; a route-change watcher alone cannot fence the first open.
    const fast = { ...atlas, id: 'fast' };
    creations.byAgent[alpha.id].list.push(slow, fast);
    sessions.applySnapshotUpsert({ id: slow.sessionId, workDir: rootDir }, alpha.id);
    const pending = deferred();
    const resolved = creation => ({ creation, sessionId: creation.sessionId, rootDir });
    const resolve = vi.spyOn(creations, 'resolveCreationSession').mockImplementation((_agentId, creation) => (
      creation.id === slow.id ? pending.promise : Promise.resolve(resolved(creation))
    ));
    const openWorkbench = vi.spyOn(chat, 'openWorkbench');
    const sendPrompt = vi.spyOn(chat, 'sendYeaftSessionMessage').mockResolvedValue({ ok: true });
    const opening = creations.openCreationWorkspace({ agentId: alpha.id, creationId: slow.id, promptToSend: 'Stale prompt' });
    expect(resolve).toHaveBeenCalledExactlyOnceWith(alpha.id, slow, { createIfMissing: true });
    if (supersededBy === 'a newer open') {
      await creations.openCreationWorkspace({ agentId: alpha.id, creationId: fast.id });
      expect(creations.pendingWorkbenchTarget).toMatchObject({ creationId: fast.id, sessionId: fast.sessionId });
    } else {
      creations.cancelPendingWorkspaceOpen();
      expect(creations.pendingWorkbenchTarget).toBeNull();
    }
    const target = creations.pendingWorkbenchTarget;
    pending.resolve(resolved(slow));
    expect(await opening).toBeNull();
    expect(sessions.activeSessionId).toBe(atlas.sessionId);
    expect(chat.yeaftActiveSessionFilter).toBe(atlas.sessionId);
    expect(creations.pendingWorkbenchTarget).toBe(target);
    expect(openWorkbench).toHaveBeenCalledTimes(supersededBy === 'a newer open' ? 1 : 0);
    expect(sendPrompt).not.toHaveBeenCalled();
  });

  it.each([
    ['model', true], ['scene', true], ['model', false], ['scene', false],
  ])('R2-F4b: waits for %s config before sending the initial prompt (navigated away: %s)', async (queue, navigate) => {
    const { yeaftSessionIdentityKey } = await import('../../web/stores/helpers/yeaft-session-identity.js');
    const { sessions } = await registerBrowserStores();
    chat.uiMode = 'classic';
    chat.currentView = 'yeaft';
    chat.yeaftActiveSessionFilter = atlas.sessionId;
    sessions.setActive(atlas.sessionId, alpha.id);
    const otherSessionId = 'other-alpha';
    sessions.applySnapshotUpsert({ id: otherSessionId, workDir: rootDir }, alpha.id);
    const config = deferred();
    const key = yeaftSessionIdentityKey(alpha.id, atlas.sessionId);
    const queueName = queue === 'scene' ? '_sessionSceneSwitches' : '_sessionModelSwitchQueue';
    chat[queueName] = new Map([[key, queue === 'scene' ? { promise: config.promise } : config.promise]]);
    const sendPrompt = vi.spyOn(chat, 'sendYeaftSessionMessage').mockResolvedValue({ ok: true });
    const open = creations.openCreationWorkspace({ agentId: alpha.id, creationId: atlas.id, sessionId: atlas.sessionId,
      rootDir, initialPrompt: 'Start mapping' });
    await flushPromises();
    expect(creations.pendingWorkbenchTarget).toMatchObject({ creationId: atlas.id, sessionId: atlas.sessionId });
    expect(sendPrompt).not.toHaveBeenCalled();
    if (navigate) {
      chat.setActiveSessionFilter(otherSessionId, { agentId: alpha.id, force: true });
      expect(chat.yeaftActiveSessionFilter).toBe(otherSessionId);
    }
    chat[queueName].delete(key);
    config.resolve({ ok: true });
    await open;
    if (navigate) expect(sendPrompt).not.toHaveBeenCalled();
    else expect(sendPrompt).toHaveBeenCalledExactlyOnceWith({ groupId: atlas.sessionId, text: 'Start mapping' });
  });

  it('releases Ignite on unmount and lets a remount own the next attempt on the same Agent', async () => {
    const { default: CosmosGalaxyOverlay } = await import('../../web/components/cosmos/creations/CosmosGalaxyOverlay.js');
    const old = deferred();
    const current = deferred();
    const submit = vi.spyOn(creations, 'createWorkspaceCreation').mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
    const mountGalaxy = () => render(CosmosGalaxyOverlay, { props: { visible: true, agents: [alpha, beta] } });
    const first = mountGalaxy();
    await flushPromises();
    Object.assign(creations.igniteDraft, { open: true, title: 'Old attempt' });
    await first.get('form').trigger('submit');
    expect(submit).toHaveBeenCalledTimes(1);
    expect(creations.igniteDraft.submitting).toBe(true);
    first.unmount();
    expect(creations.igniteDraft.submitting).toBe(false);

    const second = mountGalaxy();
    await flushPromises();
    expect(creations.selectedAgentId).toBe(alpha.id);
    expect(second.get('button[type="submit"]').element.disabled).toBe(false);
    await second.get('.creation-ignite-title-input').setValue('Current attempt');
    await second.get('form').trigger('submit');
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({ agentId: alpha.id, title: 'Current attempt' }));
    old.resolve(Promise.reject(new Error('Stale Ignite error')));
    await flushPromises();
    expect(creations.igniteDraft).toMatchObject({ title: 'Current attempt', submitting: true, error: null });
    expect(second.get('button[type="submit"]').element.disabled).toBe(true);
    current.resolve({ creation: atlas, sessionId: atlas.sessionId, rootDir });
    await flushPromises();
    expect(creations.igniteDraft.submitting).toBe(false);
    expect(first.emitted('open-creation')).toBeUndefined();
    expect(second.emitted('open-creation')).toEqual([[expect.objectContaining({ creationId: atlas.id })]]);
  });

  it('excludes CLI Sessions from Ignite and requires a name for a new Project', async () => {
    const { default: CosmosGalaxyOverlay } = await import('../../web/components/cosmos/creations/CosmosGalaxyOverlay.js');
    const { sessions } = await registerBrowserStores();
    const cliKey = sessions.applySnapshotUpsert({ id: 'cli', name: 'Claude CLI' }, alpha.id);
    sessions.sessions[cliKey].runtimeProvider = 'claude-code'; // Expose a mixed inventory to the picker.
    const submit = vi.spyOn(creations, 'createWorkspaceCreation').mockResolvedValue({ creation: atlas });
    const wrapper = render(CosmosGalaxyOverlay, { props: { visible: true, agents: [alpha, beta] } });
    await flushPromises();
    await wrapper.get('.creation-ignite-input').trigger('focus');
    await wrapper.get('.creation-ignite-title-input').setValue('Named Creation');
    const [, projectSelect, sessionMode] = wrapper.findAllComponents({ name: 'ModernSelect' });
    sessionMode.vm.$emit('update:modelValue', 'existing');
    await Vue.nextTick();
    expect(wrapper.findAllComponents({ name: 'ModernSelect' })[3].props('options').map(option => option.value)).toEqual([linkedSession.id]);
    projectSelect.vm.$emit('update:modelValue', '__new__');
    await Vue.nextTick();
    const name = wrapper.get('.creation-ignite-inline-input');
    await name.setValue('   ');
    expect(wrapper.get('button[type="submit"]').element.disabled).toBe(true);
    await wrapper.get('form').trigger('submit');
    expect(submit).not.toHaveBeenCalled();
    await name.setValue('New Maps');
    expect(wrapper.get('button[type="submit"]').element.disabled).toBe(false);
    await wrapper.get('form').trigger('submit');
    expect(submit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      newProjectName: 'New Maps', existingSessionId: linkedSession.id,
    }));
  });

  it('keeps the modal open on a denied Project move and lets the user open the unassigned Creation', async () => {
    const creation = { ...atlas, projectId: null };
    const submit = vi.spyOn(creations, 'createWorkspaceCreation').mockResolvedValue({
      agentId: alpha.id, sessionId: linkedSession.id, creation, projectId: null,
      requestedProjectId: project.id, projectWarning: 'Project move denied',
    });
    const wrapper = render(CreationCreateModal, { stubs: { Teleport: true } });
    await wrapper.get('#creation-create-title').setValue('Unassigned Atlas');
    wrapper.findAllComponents({ name: 'ModernSelect' })[1].vm.$emit('update:modelValue', project.id);
    await Vue.nextTick();
    await wrapper.get('form').trigger('submit');
    await flushPromises();
    expect(wrapper.get('[role="dialog"]').isVisible()).toBe(true);
    expect(wrapper.get('[role="alert"]').text()).toBe('Project move denied');
    expect(wrapper.emitted('created')).toBeUndefined();
    expect(wrapper.emitted('close')).toBeUndefined();
    await button(wrapper, `${t('common.open')} — ${t('creation.create.noProject')}`).trigger('click');
    expect(wrapper.emitted('created')).toEqual([[expect.objectContaining({ creation, projectId: null, sessionId: linkedSession.id })]]);
    expect(wrapper.emitted('close')).toEqual([[]]);
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it('renders friendly Galaxy Agents, shows Ignite linkage controls and opens the linked Creation in either mode', async () => {
    const { default: CosmosGalaxyOverlay } = await import('../../web/components/cosmos/creations/CosmosGalaxyOverlay.js');
    const wrapper = render(CosmosGalaxyOverlay, { props: { visible: true, agents: [alpha, beta] } });
    await flushPromises();
    expect(wrapper.findAll('.creation-agent-pill').map(pill => pill.findAll('span')[1].text())).toEqual(['Alpha', 'Beta Studio']);
    await wrapper.get('.creation-ignite-input').trigger('focus');
    const [agent, projectSelect, session] = wrapper.findAllComponents({ name: 'ModernSelect' });
    expect(agent.props('options').find(option => option.value === alpha.id)?.label).toBe('Alpha');
    expect(projectSelect.props('options').find(option => option.value === project.id)?.label).toBe(project.name);
    expect(session.props('options').map(option => option.value)).toEqual(['new', 'existing']);
    session.vm.$emit('update:modelValue', 'existing');
    await Vue.nextTick();
    expect(wrapper.findAllComponents({ name: 'ModernSelect' })[3].props('options')[0]?.label).toBe(linkedSession.name);

    await wrapper.findAll('.creation-view-btn')[1].trigger('click');
    expect(wrapper.get('.creation-catalog-card').text()).toContain(atlas.title);
    // Inspector targets normally arrive from the Galaxy particle interaction.
    creations.inspectorTarget = { agentId: alpha.id, creationId: atlas.id };
    await Vue.nextTick();
    const inspector = wrapper.get('.creation-inspector-card');
    expect(inspector.get('.creation-meta-badge.is-project').text()).toBe(project.name);
    expect(inspector.get('.creation-meta-badge.is-session').text()).toBe(linkedSession.name);
    expect(inspector.get('.creation-meta-path').attributes('title')).toBe(rootDir);
    await button(inspector, t('creation.inspector.landRead')).trigger('click');
    await button(inspector, t('creation.galaxy.openSession')).trigger('click');
    expect(wrapper.emitted('open-creation')).toEqual(['read', 'studio'].map(mode => [{ agentId: alpha.id, creationId: atlas.id, mode }]));
  });

  it('keeps the Cosmos drawer chat interactive in split Workbench and returns to Galaxy', async () => {
    const { default: CosmosConversationDrawer } = await import('../../web/components/cosmos/CosmosConversationDrawer.js');
    chat.currentView = 'yeaft';
    chat.yeaftActiveSessionFilter = linkedSession.id;
    chat.workbenchRouteProtocolSupported = true;
    const wrapper = render(CosmosConversationDrawer, { props: {
      agent: alpha, planetId: 'earth', widened: true, viewportWidth: 1024,
    }, stubs: { MessageList: true, ChatInput: true },
      // Exercise the fallback label; the current English dictionary calls it “Star Map”.
      translate: key => key === 'creation.interior.ascend' ? key : t(key),
    });
    const panel = wrapper.get('.cosmos-drawer-body');
    const conversation = wrapper.get('.cosmos-drawer-chat');
    expect(panel.classes()).not.toContain('is-workbench-split');
    expect(wrapper.find('.cosmos-back-galaxy-btn').exists()).toBe(false);
    chat.workbenchExpanded = true;
    await wrapper.setProps({ openedFromGalaxy: true });
    expect(panel.classes()).toContain('is-workbench-split');
    expect(conversation.attributes('inert')).toBeUndefined();
    expect(conversation.attributes('aria-hidden')).toBeUndefined();
    expect(wrapper.get('.cosmos-workbench-host').isVisible()).toBe(true);
    await wrapper.setProps({ viewportWidth: 1023 });
    expect(panel.classes()).not.toContain('is-workbench-split');
    expect(conversation.attributes('inert')).toBeDefined();
    await wrapper.setProps({ viewportWidth: 1280, widened: false });
    expect(panel.classes()).not.toContain('is-workbench-split');
    chat.workbenchMaximized = true;
    await wrapper.setProps({ widened: true });
    expect(panel.classes()).not.toContain('is-workbench-split');
    expect(conversation.attributes('aria-hidden')).toBe('true');
    const back = wrapper.get('.cosmos-back-galaxy-btn');
    expect(back.text()).toBe('Back to Galaxy');
    expect(back.get('svg').attributes('aria-hidden')).toBe('true');
    await back.trigger('click');
    expect(wrapper.emitted('return-galaxy')).toEqual([[]]);
  });

  it('highlights a sidebar Creation only when both Agent and Session match', async () => {
    const { default: YeaftSidebar } = await import('../../web/components/YeaftSidebar.js');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ json: async () => ({ version: '1.0.0' }) }));
    creations.byAgent[alpha.id].list.push({ ...atlas, id: 'other-session', title: 'Different Session', sessionId: 'other' });
    creations.byAgent[beta.id].list = [{ ...film, sessionId: linkedSession.id }];
    chat.currentView = 'yeaft';
    chat.yeaftActiveSessionFilter = linkedSession.id;
    chat.yeaftAgentId = alpha.id;
    const wrapper = render(YeaftSidebar, { stubs: { Teleport: true } });
    await flushPromises();
    await wrapper.get('.sidebar-creations-toggle').trigger('click');
    const rows = () => Object.fromEntries(wrapper.findAll('.sidebar-creations-item').map(row => [
      row.get('.sidebar-creations-title').text(), row.classes().includes('active'),
    ]));
    expect(rows()).toEqual({ 'Field Atlas': true, 'Night Film': false, 'Different Session': false });
    chat.yeaftAgentId = beta.id;
    chat.currentAgent = beta.id;
    await Vue.nextTick();
    expect(rows()).toEqual({ 'Field Atlas': false, 'Night Film': true, 'Different Session': false });
  });

  it('lists distinct per-Agent Creations in the Classic sidebar and opens the real create modal', async () => {
    const { default: YeaftSidebar } = await import('../../web/components/YeaftSidebar.js');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ json: async () => ({ version: '1.0.0' }) }));
    const wrapper = render(YeaftSidebar, { stubs: { Teleport: true } });
    await flushPromises();
    const section = wrapper.get('.sidebar-creations');
    expect(section.get('.sidebar-creations-count').text()).toBe('2');
    await section.get('.sidebar-creations-toggle').trigger('click');
    const rows = section.findAll('.sidebar-creations-item');
    expect(rows.map(row => row.get('.sidebar-creations-title').text()).sort()).toEqual(['Field Atlas', 'Night Film']);
    const agentByTitle = Object.fromEntries(rows.map(row => [row.get('.sidebar-creations-title').text(), row.get('.sidebar-creations-agent').text()]));
    expect(agentByTitle).toEqual({ 'Field Atlas': 'Alpha', 'Night Film': 'Beta Studio' });
    expect(wrapper.findComponent(CreationCreateModal).exists()).toBe(false);
    await section.get('.sidebar-creations-add-btn').trigger('click');
    const modal = wrapper.getComponent(CreationCreateModal);
    expect(modal.get('[role="dialog"]').isVisible()).toBe(true);
    expect(modal.findAllComponents({ name: 'ModernSelect' })[0].props('modelValue')).toBe(alpha.id);
  });

  it('only creates on Agents that can open Creation files, but still lists Creations on older Agents', async () => {
    // An older Agent advertises Creations but cannot open their workspace files.
    const older = { ...beta, capabilities: ['creations'] };
    chat.agents = [{ ...alpha, online: false }, older];
    chat.currentAgent = older.id;
    const { default: YeaftSidebar } = await import('../../web/components/YeaftSidebar.js');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ json: async () => ({ version: '1.0.0' }) }));
    const sidebar = render(YeaftSidebar, { stubs: { Teleport: true } });
    await flushPromises();
    const section = sidebar.get('.sidebar-creations');
    expect(section.get('.sidebar-creations-count').text()).toBe('1');
    expect(section.get('.sidebar-creations-add-btn').element.disabled).toBe(true);

    chat.agents = [alpha, older];
    const modal = render(CreationCreateModal, { stubs: { Teleport: true } });
    const agentSelect = modal.findAllComponents({ name: 'ModernSelect' })[0];
    expect(agentSelect.props('modelValue')).toBe(alpha.id);
    expect(agentSelect.props('options').find(option => option.value === older.id))
      .toMatchObject({ disabled: true, badge: t('creation.create.noCreationsCap') });
    expect(agentSelect.props('options').find(option => option.value === alpha.id)).toMatchObject({ disabled: false, badge: '' });
  });

  it('supports Design and Study categories, builds deep-research study prompts with uploaded files, and browses Agent folders via FolderPickerDialog', async () => {
    const submit = vi.spyOn(creations, 'createWorkspaceCreation').mockResolvedValue({
      agentId: alpha.id, creation: { ...atlas, category: 'study' }, sessionId: linkedSession.id, rootDir: '/workspace/study-notes',
    });
    const sendWs = vi.fn().mockReturnValue(true);
    chat.sendWsMessage = sendWs;
    const wrapper = render(CreationCreateModal, { stubs: { Teleport: true } });

    // Select Study category and verify capability chips appear
    const studyCard = wrapper.findAll('.creation-create-category-card').find(card => card.text().includes(t('creation.category.study')));
    const designCard = wrapper.findAll('.creation-create-category-card').find(card => card.text().includes(t('creation.category.design')));
    expect(designCard).toBeTruthy();
    expect(studyCard).toBeTruthy();
    await studyCard.trigger('click');
    const chips = wrapper.findAll('.creation-study-chip');
    expect(chips).toHaveLength(4);
    expect(chips.every(chip => chip.attributes('aria-pressed') === 'true')).toBe(true);

    // Browse folder using FolderPickerDialog
    await wrapper.get('.creation-create-settings-toggle').trigger('click');
    const browseBtn = wrapper.get('.creation-folder-browse-btn');
    expect(browseBtn.element.disabled).toBe(false);
    await browseBtn.trigger('click');
    expect(sendWs).toHaveBeenCalledWith(expect.objectContaining({
      type: 'list_directory',
      conversationId: '_workdir_picker',
      directoryPickerScope: 'agent',
      agentId: alpha.id,
    }));
    const reqId = sendWs.mock.calls[0][0].requestId;
    window.dispatchEvent(new CustomEvent('workbench-message', {
      detail: {
        type: 'directory_listing',
        conversationId: '_workdir_picker',
        requestId: reqId,
        agentId: alpha.id,
        dirPath: '/workspace/study-notes',
        entries: [{ name: 'chapters', type: 'directory' }],
      },
    }));
    await Vue.nextTick();
    const picker = wrapper.getComponent({ name: 'FolderPickerDialog' });
    picker.vm.$emit('confirm');
    await Vue.nextTick();
    expect(wrapper.get('#creation-create-folder').element.value).toBe('/workspace/study-notes');

    // Attach a reference file and submit Study creation
    await wrapper.get('#creation-create-title').setValue('Raft Consensus');
    const fileInput = wrapper.get('.creation-dropzone input[type="file"]');
    Object.defineProperty(fileInput.element, 'files', { configurable: true, value: [new File(['raft paper'], 'raft.pdf')] });
    await fileInput.trigger('change');
    await wrapper.get('form').trigger('submit');
    await flushPromises();

    expect(submit).toHaveBeenCalledTimes(1);
    const callArg = submit.mock.calls[0][0];
    expect(callArg.category).toBe('study');
    expect(callArg.rootDir).toBe('/workspace/study-notes');
    expect(callArg.prompt).toContain('Raft Consensus');
    expect(callArg.prompt).toContain('raft.pdf');
    expect(callArg.prompt).toMatch(/Deep Research|深入检索/i);
    expect(callArg.prompt).toMatch(/Learning Framework|学习框架/i);
    expect(callArg.prompt).toMatch(/Worked Examples|实战样例/i);
    expect(callArg.prompt).toMatch(/Practice Questions|题目问答/i);
  });

  it('exposes Study AI assistant actions in FileCanvasView and aligns Galaxy HUD top bar with notifications', async () => {
    const { default: FileCanvasView } = await import('../../web/components/workbench/FileCanvasView.js');
    const wrapper = render(FileCanvasView, {
      props: {
        file: { path: '/workspace/study/01-intro.md', name: '01-intro.md', content: '# Intro\nCore concepts.' },
        category: 'study',
        routeKey: 'agent-a:sess-study',
        creationId: 'study-1',
        persistedDocKey: '01-intro.md',
      },
      stubs: { Teleport: true },
    });
    const trigger = wrapper.get('.canvas-study-trigger');
    await trigger.trigger('click');
    const items = wrapper.findAll('.canvas-study-menu [role="menuitem"]');
    expect(items).toHaveLength(4);
    await items[3].trigger('click');
    const emitted = wrapper.emitted('referenced');
    expect(emitted).toHaveLength(1);
    expect(emitted[0][0].snippet).toMatch(/practice questions|练习题/i);

    const galaxyCss = readFileSync(resolve('web/styles/cosmos/creations.css'), 'utf8');
    expect(galaxyCss).toMatch(/\.creation-galaxy-overlay\s*\{[^}]*padding:\s*calc\(10px\s*\+\s*env\(safe-area-inset-top,\s*0px\)\)/s);
    expect(galaxyCss).toMatch(/@media\s*\(max-width:\s*1280px\)/);
  });

  it('promotes Working Directory, inherits existing Session workDir, and imports local folders into sources/', async () => {
    const { useSessionsStore } = await import('../../web/stores/sessions.js');
    const sessions = useSessionsStore();
    sessions.applySnapshotUpsert(
      { id: 'sess-existing', agentId: alpha.id, name: 'Existing Research', workDir: '/workspace/existing-session-dir', runtimeProvider: 'yeaft' },
      alpha.id,
    );
    chat.agents = [
      { ...alpha, capabilities: [...alpha.capabilities, 'creation_import_source_folder'] },
      beta,
    ];
    const wsCalls = [];
    chat.sendWsMessage = vi.fn((msg) => { wsCalls.push(msg); return true; });
    const submit = vi.spyOn(creations, 'createWorkspaceCreation').mockResolvedValue({
      agentId: alpha.id,
      creation: { id: 'study-2', title: 'Systems Design', category: 'study', rootDir: '/workspace/existing-session-dir' },
      sessionId: 'sess-existing',
      rootDir: '/workspace/existing-session-dir',
      prompt: 'ok',
    });

    const wrapper = render(CreationCreateModal, { stubs: { Teleport: true }, attachTo: document.body });
    await flushPromises();

    // Working directory input is immediately visible in the main form without expanding settings
    expect(wrapper.get('#creation-create-folder').isVisible()).toBe(true);
    expect(wrapper.get('.creation-create-settings-toggle').attributes('aria-expanded')).toBe('false');
    expect(wrapper.get('.creation-create-settings-panel').isVisible()).toBe(false);

    // Import a local folder via FolderPickerDialog in sourceDir mode
    await wrapper.get('.creation-import-folder-btn').trigger('click');
    await Vue.nextTick();
    const listMsg = wsCalls.find((m) => m.type === 'list_directory' && m.conversationId === '_workdir_picker');
    expect(listMsg).toBeTruthy();
    window.dispatchEvent(new CustomEvent('workbench-message', {
      detail: {
        type: 'directory_listing',
        conversationId: '_workdir_picker',
        requestId: listMsg.requestId,
        agentId: alpha.id,
        dirPath: '/data/reference-books',
        entries: [{ name: 'notes', type: 'directory' }],
      },
    }));
    await Vue.nextTick();
    wrapper.getComponent({ name: 'FolderPickerDialog' }).vm.$emit('confirm');
    await Vue.nextTick();
    expect(wrapper.find('.creation-file-item.is-source-dir').text()).toContain('/data/reference-books');
    expect(wrapper.find('.creation-file-target-badge').text()).toContain('sources/reference-books/');

    // Switch to linking an existing session that has a workDir — folder path should inherit and lock
    await wrapper.get('.creation-create-settings-toggle').trigger('click');
    await Vue.nextTick();
    const existingBtn = wrapper.findAll('.creation-mode-btn')[1];
    await existingBtn.trigger('click');
    await Vue.nextTick();
    expect(wrapper.get('#creation-create-folder').element.value).toBe(linkedSession.workDir);
    expect(wrapper.get('#creation-create-folder').element.disabled).toBe(true);
    expect(wrapper.find('.creation-folder-inherited-badge').exists()).toBe(true);

    // Switching to another existing session updates the inherited workDir
    const sessionSelect = wrapper.findAllComponents({ name: 'ModernSelect' }).find((c) => c.attributes('id') === 'creation-create-session');
    sessionSelect.vm.$emit('update:modelValue', 'sess-existing');
    await Vue.nextTick();
    expect(wrapper.get('#creation-create-folder').element.value).toBe('/workspace/existing-session-dir');

    // Select study category and submit
    const studyCard = wrapper.findAll('.creation-create-category-card')[7];
    await studyCard.trigger('click');
    await wrapper.get('#creation-create-title').setValue('Systems Design');
    await wrapper.get('form').trigger('submit');
    await flushPromises();

    expect(submit).toHaveBeenCalledTimes(1);
    const arg = submit.mock.calls[0][0];
    expect(arg.rootDir).toBe('/workspace/existing-session-dir');
    expect(arg.sourceDirs).toEqual(['/data/reference-books']);
    expect(typeof arg.promptBuilder).toBe('function');
    // promptBuilder uses confirmed Agent destRelPath (including deduplicated suffixes)
    expect(arg.promptBuilder([{ destRelPath: 'sources/reference-books-2' }])).toContain('sources/reference-books-2/');
  });

  it('supports working directory and local folder import in Galaxy Ignite Dock', async () => {
    const { default: CosmosGalaxyOverlay } = await import('../../web/components/cosmos/creations/CosmosGalaxyOverlay.js');
    chat.agents = [
      { ...alpha, capabilities: [...alpha.capabilities, 'creation_import_source_folder'] },
      beta,
    ];
    creations.selectedAgentId = alpha.id;
    const wsCalls = [];
    chat.sendWsMessage = vi.fn((msg) => { wsCalls.push(msg); return true; });
    const submit = vi.spyOn(creations, 'createWorkspaceCreation').mockResolvedValue({
      agentId: alpha.id,
      creation: { id: 'ig-1', title: 'Ignite Study', category: 'study', rootDir: '/workspace/ignite-dir' },
      sessionId: 'sess-ig',
      rootDir: '/workspace/ignite-dir',
      prompt: 'ok',
    });

    const wrapper = render(CosmosGalaxyOverlay, {
      props: { visible: true, agents: chat.agents },
      stubs: { Teleport: true },
    });
    await flushPromises();
    await wrapper.get('.creation-ignite-input').setValue('Build a distributed systems guide');
    await wrapper.get('.creation-ignite-input').trigger('focus');
    await Vue.nextTick();

    // Set working directory directly in the expanded Ignite dock
    const workdirInput = wrapper.get('.creation-ignite-workdir-input');
    await workdirInput.setValue('/workspace/ignite-dir');

    // Import a local folder via the Ignite dock button
    await wrapper.get(`[aria-label="${t('creation.create.importFolderBtn')}"]`).trigger('click');
    await Vue.nextTick();
    const listMsg = wsCalls.find((m) => m.type === 'list_directory' && m.conversationId === '_workdir_picker');
    expect(listMsg).toBeTruthy();
    window.dispatchEvent(new CustomEvent('workbench-message', {
      detail: {
        type: 'directory_listing',
        conversationId: '_workdir_picker',
        requestId: listMsg.requestId,
        agentId: alpha.id,
        dirPath: '/data/papers',
        entries: [],
      },
    }));
    await Vue.nextTick();
    wrapper.getComponent({ name: 'FolderPickerDialog' }).vm.$emit('confirm');
    await Vue.nextTick();
    expect(wrapper.find('.creation-file-chip.is-source-dir').text()).toContain('papers');

    await wrapper.get('form.creation-ignite-dock').trigger('submit');
    await flushPromises();

    expect(submit).toHaveBeenCalledTimes(1);
    const arg = submit.mock.calls[0][0];
    expect(arg.rootDir).toBe('/workspace/ignite-dir');
    expect(arg.sourceDirs).toEqual(['/data/papers']);
    expect(arg.prompt).toBe('Build a distributed systems guide');
    expect(typeof arg.promptBuilder).toBe('function');
    expect(arg.promptBuilder([{ destRelPath: 'sources/papers-2' }])).toContain('sources/papers-2/');
  });
});

describe('Creation document versions helpers & store', () => {
  it('splits paragraphs preserving fenced code blocks, splices excerpts without swallowing selection, and formats version quotes', async () => {
    const { splitVersionParagraphs, spliceExcerptIntoDocument } = await import('../../web/utils/creation-doc-versions.js');
    const { addVersionExcerptRef, formatCanvasContextPrefix, getCanvasContextRefs, clearCanvasContextRefs } = await import('../../web/utils/canvas-context.js');

    const md = '# Title\r\n\r\nFirst para.\r\n\r\n```js\r\nconst a = 1;\r\n\r\nconst b = 2;\r\n```\r\n\r\nLast para.';
    const blocks = splitVersionParagraphs(md);
    expect(blocks).toHaveLength(4);
    expect(blocks[2].isFence).toBe(true);
    expect(blocks[2].text).toContain('const a = 1;');
    expect(blocks[2].text).toContain('const b = 2;');
    expect(md.slice(blocks[1].start, blocks[1].end)).toBe('First para.');

    // Insert does not swallow an existing selection [0..5]; replaces only in replace mode
    const inserted = spliceExcerptIntoDocument('Hello world', ' [picked]', { mode: 'insert', cursorStart: 0, cursorEnd: 5 });
    expect(inserted.content).toBe('Hello [picked] world');
    const replaced = spliceExcerptIntoDocument('Hello world', 'Greetings', { mode: 'replace', cursorStart: 0, cursorEnd: 5 });
    expect(replaced.content).toBe('Greetings world');
    const appended = spliceExcerptIntoDocument('Line 1\r\nLine 2', 'Line 3', { mode: 'append' });
    expect(appended.content).toBe('Line 1\r\nLine 2\r\n\r\nLine 3');

    // Version excerpt reference formats as text-only block with version label & neutralized @mentions
    const routeKey = 'yeaft::agent-v::sess-v';
    clearCanvasContextRefs(routeKey);
    const overlong = addVersionExcerptRef(routeKey, { filePath: 'ch1.md', versionId: 'v1', versionLabel: 'Model A', snippet: 'a'.repeat(900) });
    expect(overlong).toMatchObject({ ok: false, reason: 'too_long' });
    const added = addVersionExcerptRef(routeKey, {
      filePath: 'ch1.md', fileName: 'ch1.md', versionId: 'v1', versionLabel: 'Model A', snippet: 'Keep @alice sharp.', lineStart: 3, lineEnd: 4,
    });
    expect(added.ok).toBe(true);
    const prefix = formatCanvasContextPrefix(getCanvasContextRefs(routeKey));
    expect(prefix).toContain('[Creation Version Excerpt — text only, not a workspace file]');
    expect(prefix).toContain('Model A [v1] (L3-L4)');
    expect(prefix).toContain('@\u200Balice');
    clearCanvasContextRefs(routeKey);
  });

  it('gates document versions on both Server and Agent capabilities and tracks sequence-fenced streams', async () => {
    const { useCreationDocVersionsStore, supportsCreationDocVersions } = await import('../../web/stores/creation-doc-versions.js');
    const { useChatStore } = await import('../../web/stores/chat.js');
    const chat = useChatStore();
    const versions = useCreationDocVersionsStore();
    versions.clearAll();

    chat.agents = [{ id: 'ag-v', online: true, capabilities: ['creations', 'creation_workbench_files', 'creation_doc_versions'] }];
    chat.creationDocVersionsSupported = false;
    expect(supportsCreationDocVersions(chat, 'ag-v')).toBe(false);
    chat.creationDocVersionsSupported = true;
    expect(supportsCreationDocVersions(chat, 'ag-v')).toBe(true);
    chat.agents = [{ id: 'ag-v', online: true, capabilities: ['creations', 'creation_workbench_files'] }];
    expect(supportsCreationDocVersions(chat, 'ag-v')).toBe(false);

    // Sequence deduplication & gap detection for streaming deltas
    versions.registeredBatches['ag-v\u001fc1\u001frev-1\u001fch1.md\u001fbatch-1'] = { batchId: 'batch-1' };
    versions.handleDocVersionEvent('ag-v', 'doc_version_delta', {
      creationId: 'c1', bindingRevision: 'rev-1', filePath: 'ch1.md', batchId: 'batch-1', versionId: 'v1', seq: 1, delta: 'One ',
    });
    versions.handleDocVersionEvent('ag-v', 'doc_version_delta', {
      creationId: 'c1', bindingRevision: 'rev-1', filePath: 'ch1.md', batchId: 'batch-1', versionId: 'v1', seq: 1, delta: 'DUP',
    });
    versions.handleDocVersionEvent('ag-v', 'doc_version_delta', {
      creationId: 'c1', bindingRevision: 'rev-1', filePath: 'ch1.md', batchId: 'batch-1', versionId: 'v1', seq: 2, delta: 'Two',
    });
    expect(versions.getStream('ag-v', 'c1', 'rev-1', 'ch1.md', 'v1')).toMatchObject({ text: 'One Two', lastSeq: 2, gap: false });
    // Sequence gap freezes preview instead of corrupting text
    versions.handleDocVersionEvent('ag-v', 'doc_version_delta', {
      creationId: 'c1', bindingRevision: 'rev-1', filePath: 'ch1.md', batchId: 'batch-1', versionId: 'v1', seq: 4, delta: 'Four',
    });
    expect(versions.getStream('ag-v', 'c1', 'rev-1', 'ch1.md', 'v1')).toMatchObject({ text: 'One Two', lastSeq: 4, gap: true });

    // Settled event updates cached running status optimistically AND emits headChangeNotice on apply
    const scopeKey = 'ag-v\u001fc1\u001frev-1\u001fch1.md';
    versions.bucketsByKey[scopeKey] = {
      versions: [{ id: 'v1', status: 'running', label: 'Model A' }],
      nextCursor: null, archivedCount: 0, loading: false, loaded: true, error: null, revision: 1,
    };
    const loadSpy = vi.spyOn(versions, 'loadVersions').mockRejectedValueOnce(new Error('transient net err'));
    versions.handleDocVersionEvent('ag-v', 'doc_versions_changed', {
      creationId: 'c1', bindingRevision: 'rev-1', filePath: 'ch1.md', versionId: 'v1', status: 'ready', action: 'settled',
    });
    expect(versions.bucketsByKey[scopeKey].versions[0].status).toBe('ready');
    versions.handleDocVersionEvent('ag-v', 'doc_versions_changed', {
      creationId: 'c1', bindingRevision: 'rev-1', filePath: 'ch1.md', versionId: 'v1', headChanged: true, contentHash: 'a'.repeat(64), action: 'applied',
    });
    expect(versions.headChangeSeq).toBe(1);
    expect(versions.headChangeNotice).toMatchObject({ agentId: 'ag-v', creationId: 'c1', bindingRevision: 'rev-1', filePath: 'ch1.md', contentHash: 'a'.repeat(64) });

    // Real reconnect flow: disconnect clears creationDocVersionsSupported -> auth_result sets
    // _creationDocVersionsReconnectPending (without prematurely dropping watchdogs) -> first
    // agent_list re-enables capability and reconciles -> failed list triggers bounded retry.
    vi.useFakeTimers();
    try {
      const { handleAgentList } = await import('../../web/stores/helpers/handlers/agentHandler.js');
      versions.bucketsByKey[scopeKey] = {
        versions: [{ id: 'v2', status: 'running', label: 'Model B' }],
        nextCursor: null, archivedCount: 0, loading: false, loaded: true, error: null, revision: 1,
      };
      versions.streamsByKey['ag-v\u001fc1\u001frev-1\u001fch1.md\u001fv2'] = { text: 'partial', lastSeq: 1, gap: false, timedOut: false };
      // Simulate disconnect state right after auth_result (capability not yet negotiated):
      chat.creationDocVersionsSupported = false;
      chat.agents = [];
      chat._hasHandledAgentList = false;
      chat._creationDocVersionsReconnectPending = true;
      loadSpy.mockReset();
      loadSpy.mockRejectedValueOnce(new Error('offline on first reconnect'));
      loadSpy.mockResolvedValueOnce({ versions: [{ id: 'v2', status: 'ready', label: 'Model B' }] });
      // Early call before agent_list must NOT drop streams or call loadVersions:
      await versions.reconcileAfterReconnect('ag-v');
      expect(loadSpy).toHaveBeenCalledTimes(0);
      expect(versions.getStream('ag-v', 'c1', 'rev-1', 'ch1.md', 'v2')).toBeTruthy();
      // Now the authenticated agent_list arrives with Server + Agent capability flags:
      handleAgentList(chat, {
        type: 'agent_list',
        creationDocVersionsSupported: true,
        agents: [{ id: 'ag-v', online: true, capabilities: ['creations', 'creation_workbench_files', 'creation_doc_versions'] }],
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(loadSpy).toHaveBeenCalledTimes(1);
      expect(chat._creationDocVersionsReconnectPending).toBe(false);
      await vi.advanceTimersByTimeAsync(1600);
      expect(loadSpy).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
    loadSpy.mockRestore();
    versions.clearAll();
  });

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

  it('supports >70s reasoning without false timeout, batch grouping, paragraph alignment, reading-mode selection handoff, presets, reference soft warning, 3-column fusion, and Session-triggered linkage', async () => {
    vi.useFakeTimers();
    try {
      const {
        SOFT_REFERENCE_CHAR_WARNING,
        computeReferenceChars,
        groupVersionsIntoBatches,
        locateSelectionInRawMarkdown,
      } = await import('../../web/utils/creation-doc-versions.js');
      const { alignBatchParagraphs } = await import('../../web/utils/creation-paragraph-align.js');
      const { useCreationDocVersionsStore } = await import('../../web/stores/creation-doc-versions.js');
      const { useChatStore } = await import('../../web/stores/chat.js');
      const { useCreationsStore } = await import('../../web/stores/creations.js');
      const CanvasVersionsPanel = (await import('../../web/components/workbench/CanvasVersionsPanel.js')).default;
      const CanvasVersionCompareStage = (await import('../../web/components/workbench/CanvasVersionCompareStage.js')).default;
      const ToolLine = (await import('../../web/components/ToolLine.js')).default;

      // 1. Reading-mode selection fallback locates formatted Markdown paragraph uniquely
      const rawMd = '# Chapter 1\n\nThe **brass lantern** flickered in the `cold` wind.\n\nAnother paragraph.';
      const located = locateSelectionInRawMarkdown(rawMd, 'The brass lantern flickered in the cold wind.');
      expect(located).toBeTruthy();
      expect(rawMd.slice(located.rawStart, located.rawEnd)).toBe('The **brass lantern** flickered in the `cold` wind.');

      // 2. Batch grouping & aligned paragraph matrix
      const grouped = groupVersionsIntoBatches([
        { id: 'v2', batchId: 'b1', ordinal: 1, source: 'model', label: 'DeepSeek', createdAt: '2026-12-08T00:00:02Z' },
        { id: 'v1', batchId: 'b1', ordinal: 0, source: 'model', label: 'Gemini', createdAt: '2026-12-08T00:00:01Z' },
        { id: 'v3', batchId: 'b1', ordinal: 2, source: 'model', label: 'GPT', createdAt: '2026-12-08T00:00:03Z' },
      ]);
      expect(grouped).toHaveLength(1);
      expect(grouped[0].versions.map(v => v.id)).toEqual(['v1', 'v2', 'v3']);
      const rows = alignBatchParagraphs([
        { id: 'v1', letter: 'A', label: 'Gemini', text: 'Para 1A\n\nPara 2A' },
        { id: 'v2', letter: 'B', label: 'DeepSeek', text: 'Para 1B\n\nPara 2B' },
      ]);
      expect(rows).toHaveLength(2);
      expect(rows[0].cells[0].block.text).toBe('Para 1A');
      expect(rows[1].cells[1].block.text).toBe('Para 2B');

      // 3. Reference char counting & soft warning threshold (5000 chars, no hard truncation)
      expect(SOFT_REFERENCE_CHAR_WARNING).toBe(5000);
      expect(computeReferenceChars({
        refFileCharsMap: { 'docs/brief.md': 3200, 'chapters/STATE.md': 1500 },
        selectedRefFiles: ['docs/brief.md', 'chapters/STATE.md'],
        attachments: [{ name: 'extra.txt', content: 'x'.repeat(600) }],
      })).toBe(5300);

      // 4. Store does NOT falsely time out a running stream after >70s of reasoning silence,
      //    and handles Session-triggered batch_started notifications smoothly!
      const chat = useChatStore();
      const creations = useCreationsStore();
      const versions = useCreationDocVersionsStore();
      versions.clearAll();
      chat.creationDocVersionsSupported = true;
      chat.currentAgent = 'ag-mm';
      chat.yeaftAvailableModels = [
        { id: 'gemini-4-carbon', ref: 'copilot/gemini-4-carbon', provider: 'copilot', protocol: 'openai-chat-completions', label: 'Gemini 4 Carbon', effortOptions: ['medium', 'high'] },
        { id: 'deepseek-flash', ref: 'copilot/deepseek-flash', provider: 'copilot', protocol: 'openai-chat-completions', label: 'DeepSeek Flash', effortOptions: ['high', 'max'] },
        { id: 'gpt-6.2-astra', ref: 'copilot/gpt-6.2-astra', provider: 'copilot', protocol: 'openai-responses', label: 'GPT-6.2 Astra', effortOptions: ['xhigh', 'max'] },
      ];
      chat.agents = [{
        id: 'ag-mm',
        online: true,
        capabilities: ['creations', 'creation_workbench_files', 'creation_doc_versions', 'creation_doc_versions_enhanced'],
      }];
      const reqSpy = vi.spyOn(creations, 'request').mockImplementation(async (_agentId, op, payload) => {
        if (op === 'list_doc_versions') {
          return {
            versions: [
              { id: 'v-a', batchId: 'b-sess', ordinal: 0, source: 'model', status: 'running', label: 'Gemini 4 Carbon', modelRef: 'copilot/gemini-4-carbon', effort: 'high', bindingRevision: 'rev-1', filePath: 'ch03.md', createdAt: '2026-12-08T01:00:00Z' },
              { id: 'v-b', batchId: 'b-sess', ordinal: 1, source: 'model', status: 'running', label: 'DeepSeek Flash', modelRef: 'copilot/deepseek-flash', effort: 'max', bindingRevision: 'rev-1', filePath: 'ch03.md', createdAt: '2026-12-08T01:00:01Z' },
            ],
            nextCursor: null,
            archivedCount: 0,
          };
        }
        if (op === 'list_doc_version_presets') {
          return {
            presets: [{
              id: 'p-trio', name: '三模型小说组', isDefault: true,
              models: [
                { modelRef: 'copilot/gemini-4-carbon', effort: 'high', label: 'Gemini 4 Carbon' },
                { modelRef: 'copilot/deepseek-flash', effort: 'max', label: 'DeepSeek Flash' },
                { modelRef: 'copilot/gpt-6.2-astra', effort: 'max', label: 'GPT-6.2 Astra' },
              ],
            }],
            lastUsedModels: [],
            rememberedRefFiles: ['docs/current-brief.md'],
          };
        }
        if (op === 'generate_doc_versions') {
          return {
            batchId: payload.batchId,
            bindingRevision: 'rev-1',
            versions: payload.models.map((m, idx) => ({
              id: `v-gen-${idx}`, batchId: payload.batchId, ordinal: idx, source: 'model', status: 'running',
              label: m.label || m.modelRef, modelRef: m.modelRef, effort: m.effort || null,
              bindingRevision: 'rev-1', filePath: payload.filePath, createdAt: '2026-12-08T01:00:00Z',
            })),
          };
        }
        return {};
      });

      versions.handleDocVersionEvent('ag-mm', 'doc_versions_changed', {
        creationId: 'novel-1', bindingRevision: 'rev-1', filePath: 'ch03.md',
        batchId: 'b-sess', action: 'batch_started', triggeredBy: 'session', versionCount: 2,
      });
      expect(versions.sessionBatchNotice?.batchId).toBe('b-sess');
      versions.handleDocVersionEvent('ag-mm', 'doc_version_delta', {
        creationId: 'novel-1', bindingRevision: 'rev-1', filePath: 'ch03.md',
        batchId: 'b-sess', versionId: 'v-b', seq: 1, delta: '', phase: 'thinking',
      });
      // Advance 90 seconds with zero text deltas -> must NOT mark timedOut!
      await vi.advanceTimersByTimeAsync(90_000);
      const liveStream = versions.getStream('ag-mm', 'novel-1', 'rev-1', 'ch03.md', 'v-b');
      expect(liveStream?.phase).toBe('thinking');
      expect(liveStream?.timedOut).toBeUndefined();

      // 5. CanvasVersionsPanel auto-hydrates default 3-model preset + remembered ref files,
      //    shows soft warning when >5000 chars without truncating, and submits referenceFiles + referenceAttachments
      const panel = render(CanvasVersionsPanel, {
        props: {
          visible: true,
          agentId: 'ag-mm',
          creationId: 'novel-1',
          bindingRevision: 'rev-1',
          filePath: 'ch03.md',
          fileName: 'ch03.md',
          content: 'Original chapter text.',
          readingSelectionInfo: { rawStart: 0, rawEnd: 8, text: 'Original', exact: true },
          workspaceFiles: [
            { path: '/ws/docs/current-brief.md', relPath: 'docs/current-brief.md', name: 'current-brief.md', size: 12_000 },
            { path: '/ws/chapters/STATE.md', relPath: 'chapters/STATE.md', name: 'STATE.md', size: 400 },
          ],
          readWorkspaceFile: async (rel) => ({ content: 'a'.repeat(rel.includes('brief') ? 5200 : 200), chars: rel.includes('brief') ? 5200 : 200 }),
        },
      });
      await flushPromises();
      panel.vm.openGenerateSubPanel();
      await flushPromises();
      expect(panel.vm.genMode).toBe('rewrite_selection');
      expect(panel.vm.selectedModels).toHaveLength(3);
      expect(panel.vm.selectedRefFiles).toEqual(['docs/current-brief.md']);
      expect(panel.vm.totalRefChars).toBe(5200);
      expect(panel.text()).toContain('5200');

      // 6. CanvasVersionCompareStage renders 3 versions, allows paragraph cherry-picking into Fusion Draft,
      //    and emits apply-fused-draft with assembled text
      const verA = { id: 'c-a', batchId: 'b-cmp', ordinal: 0, source: 'model', status: 'ready', label: 'Gemini', modelRef: 'copilot/gemini-4-carbon', effort: 'high', bindingRevision: 'rev-1', filePath: 'ch03.md', wordCount: 4, baseContentHash: 'old-hash' };
      const verB = { id: 'c-b', batchId: 'b-cmp', ordinal: 1, source: 'model', status: 'ready', label: 'DeepSeek', modelRef: 'copilot/deepseek-flash', effort: 'max', bindingRevision: 'rev-1', filePath: 'ch03.md', wordCount: 4, incomplete: true, baseContentHash: 'old-hash' };
      const verC = { id: 'c-c', batchId: 'b-cmp', ordinal: 2, source: 'model', status: 'ready', label: 'GPT', modelRef: 'copilot/gpt-6.2-astra', effort: 'max', bindingRevision: 'rev-1', filePath: 'ch03.md', wordCount: 4, baseContentHash: 'old-hash' };
      versions.contentsByKey[`ag-mm\u001fnovel-1\u001frev-1\u001fch03.md\u001fc-a`] = { version: verA, content: 'Opening A\n\nEnding A', loaded: true, loading: false, error: null };
      versions.contentsByKey[`ag-mm\u001fnovel-1\u001frev-1\u001fch03.md\u001fc-b`] = { version: verB, content: 'Opening B\n\nEnding B', loaded: true, loading: false, error: null };
      versions.contentsByKey[`ag-mm\u001fnovel-1\u001frev-1\u001fch03.md\u001fc-c`] = { version: verC, content: 'Opening C\n\nEnding C', loaded: true, loading: false, error: null };
      const prevConfirm = window.confirm;
      window.confirm = vi.fn(() => true);
      const stage = render(CanvasVersionCompareStage, {
        props: {
          visible: true,
          agentId: 'ag-mm',
          creationId: 'novel-1',
          bindingRevision: 'rev-1',
          filePath: 'ch03.md',
          fileName: 'ch03.md',
          content: 'Edited chapter text',
          currentContentHash: 'new-hash',
          batch: {
            kind: 'batch',
            key: 'batch:b-cmp',
            batchId: 'b-cmp',
            mode: 'rewrite_doc',
            baseContentHash: 'old-hash',
            referenceMeta: [{ kind: 'workspace', path: 'docs/current-brief.md', name: 'current-brief.md', chars: 5200 }],
            versions: [verA, verB, verC],
          },
        },
      });
      await flushPromises();
      expect(stage.vm.isStaleBase).toBe(true);
      expect(stage.find('.canvas-compare-stale-banner').exists()).toBe(true);
      expect(stage.find('.canvas-versions-incomplete-pill').exists()).toBe(true);

      // Compare & merge is the default: pick paragraph 1 from A and paragraph 2 from B
      expect(stage.vm.stageMode).toBe('fuse');
      expect(stage.vm.alignedRows).toHaveLength(2);
      stage.vm.togglePick(0, 'c-a');
      stage.vm.togglePick(1, 'c-b');
      await flushPromises();
      expect(stage.vm.fusionText).toBe('Opening A\n\nEnding B');
      stage.vm.emitApplyFusedDraft();
      expect(stage.emitted('apply-fused-draft')?.[0]?.[0]?.content).toBe('Opening A\n\nEnding B');

      // 7. ToolLine renders quick jump button for CreationDocVersions tool results
      const openEvents = [];
      const onOpen = ev => openEvents.push(ev.detail);
      window.addEventListener('workbench-open-creation', onOpen);
      const toolLine = render(ToolLine, {
        props: {
          toolName: 'CreationDocVersions',
          toolInput: { action: 'generate', filePath: 'ch03.md' },
          hasResult: true,
          toolResult: JSON.stringify({
            ok: true, batchId: 'b-tool', bindingRevision: 'rev-1',
            versions: [{ id: 'x1' }, { id: 'x2' }, { id: 'x3' }],
            uiAction: { type: 'open_doc_versions', creationId: 'novel-1', filePath: 'ch03.md', batchId: 'b-tool', mode: 'rewrite_doc' },
          }),
        },
      });
      const actionBtn = toolLine.find('.tool-line-action-btn');
      expect(actionBtn.exists()).toBe(true);
      await actionBtn.trigger('click');
      await flushPromises();
      expect(openEvents).toEqual([{ creationId: 'novel-1', filePath: 'ch03.md', batchId: 'b-tool' }]);
      expect(versions.sessionBatchNotice?.batchId).toBe('b-tool');

      window.removeEventListener('workbench-open-creation', onOpen);
      window.confirm = prevConfirm;
      reqSpy.mockRestore();
      versions.clearAll();
    } finally {
      vi.useRealTimers();
    }
  });

  it('rehydrates exact-scope running snapshots on browser reopen and reconnect without dropping completed content or newer deltas', async () => {
    const { useCreationDocVersionsStore } = await import('../../web/stores/creation-doc-versions.js');
    const { useChatStore } = await import('../../web/stores/chat.js');
    const { useCreationsStore } = await import('../../web/stores/creations.js');
    const { groupVersionsIntoBatches } = await import('../../web/utils/creation-doc-versions.js');
    const versions = useCreationDocVersionsStore();
    versions.clearAll();
    const chat = useChatStore();
    chat.creationDocVersionsSupported = true;
    chat.agents = [{ id: 'agent-live', online: true, capabilities: ['creation_doc_versions', 'creation_doc_versions_enhanced'] }];
    const scope = ['agent-live', 'book', 'rev-1', 'chapter.md'];
    const identity = { source: 'model', batchId: 'original-batch', bindingRevision: 'rev-1', filePath: 'chapter.md' };
    const ready = { ...identity, id: 'done', status: 'ready', ordinal: 0, contentHash: 'done-hash' };
    const running = { ...identity, id: 'live', status: 'running', ordinal: 1 };
    const snapshot = (text, lastSeq) => ({ versionId: 'live', batchId: 'original-batch', text, lastSeq, phase: 'streaming' });
    const list = streams => ({ versions: [running, ready], streams });
    const request = vi.spyOn(useCreationsStore(), 'request')
      .mockResolvedValueOnce(list([snapshot('Complete prefix', 3), { ...snapshot('different batch', 9), versionId: 'done' }]))
      .mockResolvedValueOnce({ version: { ...ready, content: 'Completed sibling text' } })
      .mockResolvedValueOnce(list([snapshot('stale prefix', 2)]))
      .mockResolvedValueOnce(list([snapshot('Complete prefix plus after gap', 7)]));
    vi.useFakeTimers();
    try {
      versions.registerOpenScope(...scope);
      await versions.loadVersions(...scope);
      expect(versions.getStream(...scope, 'live')).toMatchObject({ text: 'Complete prefix', lastSeq: 3 });
      expect(versions.getStream(...scope, 'done')).toBeNull();
      const completed = await versions.loadVersionContent(...scope, 'done');
      const delta = (seq, text) => versions.handleDocVersionEvent(scope[0], 'doc_version_delta', {
        creationId: scope[1], ...identity, versionId: 'live', seq, delta: text,
      });
      delta(4, ' plus');
      await versions.reconcileAfterReconnect();
      expect(versions.getStream(...scope, 'live')).toMatchObject({ text: 'Complete prefix plus', lastSeq: 4 });
      delta(6, ' after gap');
      expect(versions.getStream(...scope, 'live').gap).toBe(true);
      await vi.advanceTimersByTimeAsync(3000);
      expect(versions.getStream(...scope, 'live')).toMatchObject({ text: 'Complete prefix plus after gap', lastSeq: 7, gap: false });
      const group = groupVersionsIntoBatches(versions.getBucket(...scope).versions)[0];
      expect(group.versions.map(v => [v.id, v.ordinal])).toEqual([['done', 0], ['live', 1]]);
      expect(await versions.loadVersionContent(...scope, 'done')).toEqual(completed);
      expect(request).toHaveBeenCalledTimes(4);

      let deliver;
      request.mockImplementationOnce(() => new Promise(resolve => { deliver = resolve; }));
      const pending = versions.loadVersions(...scope);
      useCreationsStore().clearAll(); // same reset used on authentication changes
      deliver(list([snapshot('old owner text', 8)]));
      await pending;
      expect(versions.getBucket(...scope)).toBeNull();
      expect(versions.getVersionContent(...scope, 'done')).toBeNull();
      expect(versions.getStream(...scope, 'live')).toBeNull();
    } finally {
      versions.clearAll();
      vi.useRealTimers();
    }
  });

  it('retries a single candidate against its original batch and preserves early frames and sibling identity', async () => {
    const { useCreationDocVersionsStore } = await import('../../web/stores/creation-doc-versions.js');
    const { useChatStore } = await import('../../web/stores/chat.js');
    const { useCreationsStore } = await import('../../web/stores/creations.js');
    const { groupVersionsIntoBatches } = await import('../../web/utils/creation-doc-versions.js');
    const versions = useCreationDocVersionsStore();
    const chat = useChatStore();
    chat.creationDocVersionsSupported = true;
    chat.agents = [{ id: 'agent-retry', capabilities: ['creation_doc_versions', 'creation_doc_versions_enhanced'] }];
    const scope = ['agent-retry', 'book-r', 'rev-1', 'chapter.md'];
    const identity = { source: 'model', batchId: 'original-batch', bindingRevision: 'rev-1', filePath: 'chapter.md' };
    const ready = { ...identity, id: 'done', status: 'ready', ordinal: 0 };
    const failed = { ...identity, id: 'candidate', status: 'failed', ordinal: 1, modelRef: 'provider/model' };
    const request = vi.spyOn(useCreationsStore(), 'request').mockResolvedValueOnce({ versions: [failed, ready] });
    try {
      await versions.loadVersions(...scope);
      request.mockImplementationOnce(async (_agent, _op, { batchId }) => {
        expect(batchId).not.toBe(failed.batchId);
        const descendant = { ...failed, batchId, reviewBatchId: failed.batchId,
          id: 'candidate-retry', sourceVersionId: failed.id, status: 'running' };
        versions.handleDocVersionEvent(scope[0], 'doc_version_delta', {
          ...identity, batchId, creationId: scope[1], versionId: descendant.id, seq: 1, delta: 'Early output',
        });
        return { batchId, versions: [descendant] };
      });
      await versions.continueVersion(...scope, failed.id, { locale: 'en' });
      expect(request).toHaveBeenLastCalledWith(scope[0], 'continue_doc_version', {
        creationId: scope[1], expectedBindingRevision: scope[2], filePath: scope[3], batchId: expect.any(String), versionId: failed.id, locale: 'en',
      });
      expect(versions.getStream(...scope, 'candidate-retry')).toMatchObject({ text: 'Early output', lastSeq: 1 });
      const groups = groupVersionsIntoBatches(versions.getBucket(...scope).versions);
      expect(groups.map(g => g.versions.map(v => [v.id, v.ordinal, v.status]))).toEqual([[['done', 0, 'ready'], ['candidate-retry', 1, 'running']]]);
    } finally {
      versions.clearAll();
    }
  });

  it('omits empty enhanced fields on an old Agent but rejects real enhanced requests instead of dropping references', async () => {
    const { useCreationDocVersionsStore } = await import('../../web/stores/creation-doc-versions.js');
    const { useChatStore } = await import('../../web/stores/chat.js');
    const { useCreationsStore } = await import('../../web/stores/creations.js');
    const versions = useCreationDocVersionsStore();
    const chat = useChatStore();
    chat.creationDocVersionsSupported = true;
    chat.agents = [{ id: 'agent-legacy', capabilities: ['creation_doc_versions'] }];
    const scope = ['agent-legacy', 'book', 'rev-1', 'chapter.md'];
    const request = vi.spyOn(useCreationsStore(), 'request').mockResolvedValue({ versions: [] });
    try {
      const options = { models: [{ modelRef: 'provider/model' }], referenceFiles: [], referenceAttachments: [],
        useRememberedReferences: false, selectionText: '', extraContext: 'Notes supported by the legacy protocol' };
      await versions.generateVersions(...scope, options);
      expect(request).toHaveBeenLastCalledWith(scope[0], 'generate_doc_versions', {
        creationId: scope[1], expectedBindingRevision: scope[2], filePath: scope[3],
        batchId: expect.any(String), mode: 'rewrite_doc', prompt: '', models: options.models, extraContext: options.extraContext,
      });
      for (const extra of [{ referenceFiles: ['brief.md'] }, { referenceAttachments: [{ name: 'local.txt', content: 'Private' }] },
        { useRememberedReferences: true }, { selectionText: 'A selection' }, { presetName: 'A preset' }]) {
        await expect(versions.generateVersions(...scope, { ...options, ...extra })).rejects.toMatchObject({ errorCode: 'unsupported_capability' });
      }
      await expect(versions.continueVersion(...scope, 'failed')).rejects.toMatchObject({ errorCode: 'unsupported_capability' });
      await expect(versions.loadPresets(scope[0], scope[1], scope[2])).rejects.toMatchObject({ errorCode: 'unsupported_capability' });
      expect(request).toHaveBeenCalledTimes(1);
      chat.agents[0].capabilities.push('creation_doc_versions_enhanced');
      await versions.generateVersions(...scope, { ...options, referenceFiles: ['brief.md'] });
      expect(request).toHaveBeenLastCalledWith(scope[0], 'generate_doc_versions', expect.objectContaining({ referenceFiles: ['brief.md'] }));
    } finally {
      versions.clearAll();
    }
  });

  it('renders candidate image labels as plain text without inserting image nodes', async () => {
    const { renderSafeVersionMarkdown } = await import('../../web/utils/creation-doc-versions.js');
    const previousMarked = globalThis.marked;
    globalThis.marked = { parse: text => text };
    try {
      const html = renderSafeVersionMarkdown('<p>Before <img alt="A > B &amp; &lt;b&gt;example&lt;/b&gt;" src="https://example.test/hidden"> after</p>');
      const body = new DOMParser().parseFromString(html, 'text/html').body;
      expect(body.querySelector('img, b')).toBeNull();
      expect(body.textContent).toBe('Before [A > B & <b>example</b>] after');
    } finally {
      if (previousMarked === undefined) delete globalThis.marked;
      else globalThis.marked = previousMarked;
    }
  });

  it('resizes adjacent fusion columns including the merged draft, skipping unavailable versions', async () => {
    const Stage = (await import('../../web/components/workbench/CanvasVersionCompareStage.js')).default;
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback) { this.callback = callback; }
      observe(element) {
        Object.defineProperty(element, 'clientWidth', { configurable: true, value: 996 });
        this.callback();
      }
      disconnect() {}
    });
    const versions = ['running', 'failed', 'running'].map((status, i) => ({ id: `m${i}`, status, label: `Model ${i}` }));
    const stage = render(Stage, { props: { visible: true, batch: { key: 'batch:resize', versions } } });
    try {
      await flushPromises();
      const handles = stage.findAll('[role="separator"]');
      expect(handles).toHaveLength(2);
      expect(handles[1].attributes('aria-label')).toContain('Model 2');
      const widths = () => stage.get('.canvas-fuse-grid').element.style.getPropertyValue('--fuse-widths').split(' ').map(parseFloat);
      expect(widths()).toEqual([300, 300, 360]);
      await handles[0].trigger('keydown', { key: 'ArrowRight' });
      expect(widths()).toEqual([316, 284, 360]);
      await handles[1].trigger('keydown', { key: 'End' });
      expect(widths()).toEqual([316, 492, 152]);
      await handles[1].trigger('dblclick');
      expect(widths()).toEqual([300, 300, 360]);
      await stage.setProps({ batch: { key: 'batch:resize', versions: versions.slice(0, 2) } });
      expect(stage.findAll('[role="separator"]')).toHaveLength(1);
      expect(widths()).toHaveLength(2);
    } finally {
      stage.unmount();
      vi.unstubAllGlobals();
    }
  });

  it('keeps selection fusion limited to the captured passage and never saves a fragment as a whole chapter', async () => {
    const { useCreationDocVersionsStore, docVersionContentKey } = await import('../../web/stores/creation-doc-versions.js');
    const CanvasVersionCompareStage = (await import('../../web/components/workbench/CanvasVersionCompareStage.js')).default;
    const versions = useCreationDocVersionsStore();
    const original = 'Original passage';
    const head = 'Before\n\n';
    const tail = '\n\nAfter\n\nOriginal passage';
    const fragment = 'New passage';
    const scope = { agentId: 'ag-fuse', creationId: 'book-fuse', bindingRevision: 'rev-fuse', filePath: 'chapter.md' };
    const candidate = {
      id: 'candidate-fuse', status: 'ready', label: 'Candidate A', mode: 'rewrite_selection',
      filePath: scope.filePath, bindingRevision: scope.bindingRevision,
      selectionStart: head.length, selectionEnd: head.length + original.length,
      selectionOriginal: original, candidateFragment: fragment,
    };
    const key = docVersionContentKey(scope.agentId, scope.creationId, scope.bindingRevision, scope.filePath, candidate.id);
    versions.contentsByKey[key] = { version: candidate, content: head + fragment + tail, loaded: true };
    const prevConfirm = window.confirm;
    const prevAlert = window.alert;
    window.confirm = vi.fn(() => true);
    window.alert = vi.fn();
    const stage = render(CanvasVersionCompareStage, { props: {
      ...scope, visible: true, content: head + original + tail,
      batch: { key: 'batch:fuse', mode: 'rewrite_selection', versions: [candidate] },
    } });
    try {
      // Even with the diff showing the full chapter, the candidate contributes only its selected passage.
      stage.vm.fragmentOnly = false;
      await flushPromises();
      stage.vm.toggleBase(candidate.id);
      await flushPromises();
      expect(stage.vm.fusionText).toBe(fragment);
      stage.vm.emitApplyFusedDraft();
      expect(stage.emitted('apply-fused-draft')?.[0]?.[0]?.content).toBe(head + fragment + tail);

      // Editing the selected occurrence must not retarget the identical passage later in the chapter.
      await stage.setProps({ content: head + 'Manually edited passage' + tail });
      stage.vm.emitSaveFusedVersion();
      stage.vm.emitApplyFusedDraft();
      expect(stage.emitted('save-fused-version')).toBeUndefined();
      expect(stage.emitted('apply-fused-draft')).toHaveLength(1);
    } finally {
      window.confirm = prevConfirm;
      window.alert = prevAlert;
      versions.clearAll();
    }
  });

  it('resumes a half-finished merge on the same story beats and clears it once applied', async () => {
    const { useCreationDocVersionsStore, docVersionContentKey } = await import('../../web/stores/creation-doc-versions.js');
    const CanvasVersionCompareStage = (await import('../../web/components/workbench/CanvasVersionCompareStage.js')).default;
    const versions = useCreationDocVersionsStore();
    const scope = { agentId: 'ag-resume', creationId: 'book-resume', bindingRevision: 'rev-resume', filePath: 'chapter.md' };
    const candidate = (id, ordinal, content) => {
      const version = { id, ordinal, status: 'ready', label: `Model ${ordinal + 1}`, source: 'model', batchId: 'b-resume',
        filePath: scope.filePath, bindingRevision: scope.bindingRevision };
      versions.contentsByKey[docVersionContentKey(scope.agentId, scope.creationId, scope.bindingRevision, scope.filePath, id)] = {
        version, content, loaded: true, loading: false,
      };
      return version;
    };
    const a = candidate('v-a', 0, 'Rain on the glass.\n\nShe opened the door.\n\nThe hall was dark.');
    const b = candidate('v-b', 1, 'A soft rain tapped the glass.\n\nCold air rushed in as she opened the door.\n\nInside, a lamp flickered.\n\nThe hall was dark and silent.');
    const draftKey = 'test:creation-fusion:resume';
    localStorage.removeItem(draftKey);
    const props = { ...scope, visible: true, content: 'Old chapter', draftKey,
      batch: { key: 'batch:b-resume', mode: 'rewrite_doc', versions: [a, b] } };
    const prevConfirm = window.confirm;
    window.confirm = vi.fn(() => true);
    try {
      const first = render(CanvasVersionCompareStage, { props });
      await flushPromises();
      // B has more paragraphs, so it anchors the rows; A's shorter paragraphs land on the same beats.
      const cell = (row, id) => row.cells.find(c => c.versionId === id)?.block?.text || '';
      const doorRow = first.vm.alignedRows.findIndex(row => cell(row, 'v-b').includes('opened the door'));
      expect(cell(first.vm.alignedRows[doorRow], 'v-a')).toBe('She opened the door.');
      expect(cell(first.vm.alignedRows[3], 'v-a')).toBe('The hall was dark.');

      first.vm.toggleBase('v-b');
      first.vm.togglePick(doorRow, 'v-a');
      await flushPromises();
      const merged = first.vm.fusionText;
      expect(merged).toBe('A soft rain tapped the glass.\n\nShe opened the door.\n\nInside, a lamp flickered.\n\nThe hall was dark and silent.');
      expect(first.vm.progress).toEqual({ done: 4, total: 4 });
      first.unmount();

      const second = render(CanvasVersionCompareStage, { props });
      await flushPromises();
      expect(second.vm.fusion.base).toBe('v-b');
      expect(second.vm.fusionText).toBe(merged);
      expect(second.vm.activeRow).toBe(doorRow);
      expect(second.emitted('draft-change')?.at(-1)?.[0]).toMatchObject({ hasDraft: true, done: 4, total: 4 });

      second.vm.clearFusion();
      expect(second.vm.fusionText).toBe('');
      second.vm.undo();
      expect(second.vm.fusionText).toBe(merged);

      second.vm.emitApplyFusedDraft();
      const [[payload]] = second.emitted('apply-fused-draft');
      expect(payload.content).toBe(merged);
      payload.onApplied();
      expect(localStorage.getItem(draftKey)).toBeNull();
      expect(second.vm.draftEmpty).toBe(true);
    } finally {
      window.confirm = prevConfirm;
      localStorage.removeItem(draftKey);
      versions.clearAll();
    }
  });

  it('keeps each batch merge intact across close and direct batch switches, and saves an open row edit', async () => {
    const { useCreationDocVersionsStore, docVersionContentKey } = await import('../../web/stores/creation-doc-versions.js');
    const { loadFusionDraft } = await import('../../web/utils/creation-fusion.js');
    const CanvasVersionCompareStage = (await import('../../web/components/workbench/CanvasVersionCompareStage.js')).default;
    const versions = useCreationDocVersionsStore();
    const scope = { agentId: 'ag-switch', creationId: 'book-switch', bindingRevision: 'rev-switch', filePath: 'chapter.md' };
    const candidate = (batchId, id, ordinal, content) => {
      const version = { id, ordinal, status: 'ready', label: `Model ${ordinal + 1}`, source: 'model', batchId,
        filePath: scope.filePath, bindingRevision: scope.bindingRevision };
      // Both batches were opened before, so their text is already cached when the stage switches.
      versions.contentsByKey[docVersionContentKey(scope.agentId, scope.creationId, scope.bindingRevision, scope.filePath, id)] = {
        version, content, loaded: true, loading: false,
      };
      return version;
    };
    const batchX = { key: 'batch:bx', mode: 'rewrite_doc', versions: [
      candidate('bx', 'x-a', 0, 'One A.\n\nTwo A.\n\nThree A.'),
      candidate('bx', 'x-b', 1, 'One B.\n\nTwo B.\n\nThree B.'),
    ] };
    const batchY = { key: 'batch:by', mode: 'rewrite_doc', versions: [
      candidate('by', 'y-a', 0, 'Alpha first.\n\nAlpha second.'),
      candidate('by', 'y-b', 1, 'Beta first.\n\nBeta second.\n\nBeta third.\n\nBeta fourth.'),
    ] };
    const keyFor = name => `test:creation-fusion:switch:${name}`;
    for (const name of ['x', 'y']) localStorage.removeItem(keyFor(name));
    const stage = render(CanvasVersionCompareStage, { props: { ...scope, visible: true, content: 'Doc', draftKey: keyFor('x'), batch: batchX } });
    try {
      await flushPromises();
      stage.vm.toggleBase('x-a');
      stage.vm.togglePick(1, 'x-b');
      await flushPromises();
      const mergedX = stage.vm.fusionText;
      expect(mergedX).toBe('One A.\n\nTwo B.\n\nThree A.');
      const savedX = { base: 'x-a', picks: { 1: { versionId: 'x-b', text: 'Two B.' } }, edits: {} };

      // Close, then open another batch whose rows differ.
      await stage.setProps({ batch: null, draftKey: '' });
      await flushPromises();
      await stage.setProps({ batch: batchY, draftKey: keyFor('y') });
      await flushPromises();
      expect(loadFusionDraft(keyFor('x'))).toMatchObject({ state: savedX, progress: { done: 3, total: 3 } });
      expect(stage.vm.draftEmpty).toBe(true);

      // Switch straight back while a row editor is still open on Y.
      stage.vm.toggleBase('y-b');
      stage.vm.startEdit(0);
      stage.vm.editingText = 'My own opening.';
      await stage.setProps({ batch: batchX, draftKey: keyFor('x') });
      await flushPromises();
      expect(loadFusionDraft(keyFor('y'))).toMatchObject({
        state: { base: 'y-b', picks: {}, edits: { 0: { text: 'My own opening.' } } }, progress: { done: 4, total: 4 },
      });
      expect(loadFusionDraft(keyFor('x')).state).toEqual(savedX);
      expect(stage.vm.fusionText).toBe(mergedX);

      // Leaving with an open row editor keeps the typed words.
      stage.vm.startEdit(2);
      stage.vm.editingText = 'Ending rewritten.';
      stage.unmount();
      expect(loadFusionDraft(keyFor('x')).state.edits[2].text).toBe('Ending rewritten.');
      expect(loadFusionDraft(keyFor('x')).state.picks).toEqual(savedX.picks);
    } finally {
      for (const name of ['x', 'y']) localStorage.removeItem(keyFor(name));
      versions.clearAll();
    }
  });
});

describe('Creation compare & merge alignment and drafts', () => {
  let alignBatchParagraphs;
  let clearFusionDraft;
  let composeFusionText;
  let emptyFusionState;
  let fusionAlignmentSignature;
  let loadFusionDraft;
  let remapFusionState;
  let resolveFusionRows;
  let saveFusionDraft;
  beforeAll(async () => {
    ({ alignBatchParagraphs } = await import('../../web/utils/creation-paragraph-align.js'));
    ({
      clearFusionDraft, composeFusionText, emptyFusionState, fusionAlignmentSignature,
      loadFusionDraft, remapFusionState, resolveFusionRows, saveFusionDraft,
    } = await import('../../web/utils/creation-fusion.js'));
  });

  const A = [
    '天快黑了，西边的山头只剩一道暗红的边。',
    '陆大宝蹲在院门口，仰头看着天，脖子都仰酸了。',
    '林墨站在他身边，目光落在远处的晒谷场上。',
    '“墨子，看啥呢？”陆大宝揉着后颈问。',
    '林墨收回目光，神色平静：“大宝哥，咱们可能碰上个好机会。”',
    '林雨桐从灶房探出头来，鼻尖上蹭了一道灰：“哥，吃饭了！”',
    '林墨顺手接过她手里的粗瓷碟子，曲指在她鼻尖上点了一下：“蹭灰了。进屋，边吃边聊。”',
    '林雨桐抬起手背往鼻尖上一抹，吐了下舌头，跟着两个哥哥进了屋。',
  ].join('\n\n');
  const B = [
    '天快黑了，头顶只有两片灰扑扑的秋云慢吞吞往南飘，连只归巢的山雀都没有。',
    '陆大宝仰得脖子发酸，低下头揉了揉后颈：“墨子，看啥呢？”',
    '林墨收回目光，转头看他，平静道：“大宝哥，咱们可能碰上个好机会。”',
    '灶房门帘一掀，林雨桐端着碟子出来，鼻尖上蹭了道灰：“开饭啦！”',
    '林墨接过碟子，点了点她的鼻尖：“蹭灰了。进屋，边吃边聊。”',
  ].join('\n\n');
  const D = [
    '天色暗下来，西山顶上最后一点红也褪了。',
    '陆大宝仰得脖子发酸，低下头揉了揉后颈，侧脸问：“墨子，看啥呢？”',
    '林墨收回目光，转头看向身旁的大宝哥，神色平静。',
    '“大宝哥，咱们可能碰上个好机会。”',
    '“哥！吃饭了！”林雨桐在屋里喊。',
    '林墨应了一声，和大宝一前一后进了屋。',
  ].join('\n\n');

  const candidates = () => [
    { id: 'a', letter: 'A', text: A, stable: true },
    { id: 'b', letter: 'B', text: B, stable: true },
    { id: 'd', letter: 'D', text: D, stable: true },
  ];
  const cellText = (row, id) => row.cells.find(cell => cell.versionId === id)?.block?.text || '';
  const rowWith = (rows, id, needle) => rows.find(row => cellText(row, id).includes(needle));

  describe('content-based paragraph alignment', () => {
    it('keeps every model on the same story beat when paragraph counts differ', () => {
      const rows = alignBatchParagraphs(candidates());
      // The candidate with the most paragraphs anchors the rows.
      expect(rows).toHaveLength(8);
      expect(rows.every(row => row.anchorId === 'a')).toBe(true);
      // Openings share no wording; position decides, so they still start together.
      expect(cellText(rows[0], 'b')).toContain('头顶只有两片灰扑扑的秋云');
      expect(cellText(rows[0], 'd')).toContain('天色暗下来');

      const opportunity = rowWith(rows, 'a', '好机会');
      expect(cellText(opportunity, 'b')).toContain('好机会');
      // D split this beat into narration + dialogue; both stay in the same row.
      expect(cellText(opportunity, 'd')).toContain('林墨收回目光');
      expect(cellText(opportunity, 'd')).toContain('好机会');

      const dish = rowWith(rows, 'a', '粗瓷碟子');
      expect(cellText(dish, 'b')).toContain('蹭灰了');
      const dinnerCall = rowWith(rows, 'a', '吃饭了');
      expect(cellText(dinnerCall, 'b')).toContain('开饭啦');
      expect(cellText(dinnerCall, 'd')).toContain('吃饭了');

      // Order inside each candidate is preserved and nothing is dropped.
      for (const [id, text] of [['b', B], ['d', D]]) {
        const joined = rows.map(row => cellText(row, id)).filter(Boolean).join('\n\n');
        expect(joined).toBe(text);
      }
    });

    it('prefers finished candidates as the anchor so streaming output never reshuffles rows', () => {
      const streaming = `${D}\n\n多出来的一段。\n\n再多一段。\n\n还有一段。`;
      const rows = alignBatchParagraphs([
        { id: 'a', text: A, stable: true },
        { id: 'live', text: streaming, stable: false },
      ]);
      expect(rows.every(row => row.anchorId === 'a')).toBe(true);
      expect(rows).toHaveLength(8);
    });

    it('aligns long chapters quickly', () => {
      const chapter = (seed, n) => Array.from({ length: n }, (_, i) => (
        `第${i}段：${seed}${'林墨大宝雨桐'[i % 3]}在${['村口', '晒谷场', '灶房', '山脚'][i % 4]}说起第${i * 7}件事。`
      )).join('\n\n');
      const started = performance.now();
      const rows = alignBatchParagraphs([
        { id: 'a', text: chapter('甲', 320) },
        { id: 'b', text: chapter('乙', 290) },
        { id: 'c', text: chapter('丙', 300) },
        { id: 'd', text: chapter('丁', 310) },
      ]);
      expect(rows).toHaveLength(320);
      expect(performance.now() - started).toBeLessThan(1500);
    });
  });

  describe('merge draft', () => {
    it('fills rows from a base, lets picks and edits override, and reproduces a single version exactly', () => {
      const rows = alignBatchParagraphs(candidates());
      const usable = new Set(['a', 'b', 'd']);
      const sources = new Map(candidates().map(c => [c.id, c.text]));

      const baseOnly = { ...emptyFusionState(), base: 'a' };
      expect(composeFusionText(resolveFusionRows(rows, baseOnly, usable), sources)).toBe(A);

      const dishRow = rowWith(rows, 'a', '粗瓷碟子').rowIndex;
      const state = {
        base: 'a',
        picks: { [dishRow]: { versionId: 'b', text: cellText(rows[dishRow], 'b') } },
        edits: { 0: { text: '暮色压下来。\n', anchor: cellText(rows[0], 'a') } },
      };
      const resolved = resolveFusionRows(rows, state, usable);
      expect(resolved[0]).toMatchObject({ kind: 'edit', text: '暮色压下来。' });
      expect(resolved[dishRow]).toMatchObject({ kind: 'pick', versionId: 'b' });
      expect(resolved[1].kind).toBe('base');
      const merged = composeFusionText(resolved, sources);
      expect(merged.startsWith('暮色压下来。\n\n陆大宝蹲在院门口')).toBe(true);
      expect(merged).toContain('林墨接过碟子，点了点她的鼻尖');
      expect(merged).not.toContain('粗瓷碟子');

      // An emptied row is removed from the merge instead of falling back to the base.
      const removed = resolveFusionRows(rows, { ...state, edits: { 1: { text: '' } } }, usable);
      expect(composeFusionText(removed, sources)).not.toContain('陆大宝蹲在院门口');
    });

    it('keeps picked words when candidates are re-aligned', () => {
      const rows = alignBatchParagraphs(candidates());
      const dishRow = rowWith(rows, 'a', '粗瓷碟子').rowIndex;
      const picked = cellText(rows[dishRow], 'b');
      const state = { base: 'd', picks: { [dishRow]: { versionId: 'b', text: picked } }, edits: {} };

      // A gains an extra opening paragraph: rows shift but the pick follows its text.
      const longerA = `开篇新增的一段。\n\n${A}`;
      const next = alignBatchParagraphs([{ id: 'a', text: longerA }, { id: 'b', text: B }, { id: 'd', text: D }]);
      const moved = remapFusionState(state, next);
      expect(moved.base).toBe('d');
      const [row] = Object.keys(moved.picks).map(Number);
      expect(moved.picks[row].text).toBe(picked);
      expect(cellText(next[row], 'b')).toBe(picked);

      // A pick whose text is gone becomes an edit so the words are never lost.
      const rewritten = alignBatchParagraphs([{ id: 'a', text: A }, { id: 'b', text: B.replace('点了点她的鼻尖', '弹了下她的鼻尖') }]);
      const kept = remapFusionState(state, rewritten);
      expect(Object.values(kept.edits).map(edit => edit.text)).toContain(picked);
      expect(kept.base).toBe('');
    });

    it('signature changes only when finished text changes', () => {
      const one = fusionAlignmentSignature([{ id: 'a', text: 'x' }], 'doc');
      expect(fusionAlignmentSignature([{ id: 'a', text: 'x' }], 'doc')).toBe(one);
      expect(fusionAlignmentSignature([{ id: 'a', text: 'y' }], 'doc')).not.toBe(one);
    });
  });

  describe('merge draft storage', () => {
    beforeEach(() => localStorage.clear());

    it('round-trips drafts and evicts the least recently used beyond the cap', () => {
      const draft = {
        sig: 's', state: { base: 'a', picks: { 3: { versionId: 'b', text: 'B3' } }, edits: { 1: { text: 'mine' } } },
        mode: 'fuse', activeRow: 3, focusedId: 'b', progress: { done: 2, total: 9 },
      };
      expect(saveFusionDraft('k:0', draft)).toBe(true);
      expect(loadFusionDraft('k:0')).toMatchObject({
        sig: 's', mode: 'fuse', activeRow: 3, focusedId: 'b', progress: { done: 2, total: 9 },
        state: { base: 'a', picks: { 3: { versionId: 'b', text: 'B3' } }, edits: { 1: { text: 'mine', anchor: '' } } },
      });
      for (let i = 1; i <= 24; i += 1) saveFusionDraft(`k:${i}`, draft);
      expect(loadFusionDraft('k:0')).toBeNull();
      expect(loadFusionDraft('k:24')).not.toBeNull();
      clearFusionDraft('k:24');
      expect(loadFusionDraft('k:24')).toBeNull();
      expect(loadFusionDraft('')).toBeNull();
    });

    it('ignores malformed stored data', () => {
      localStorage.setItem('bad', '{not json');
      localStorage.setItem('old', JSON.stringify({ v: 0, state: {} }));
      expect(loadFusionDraft('bad')).toBeNull();
      expect(loadFusionDraft('old')).toBeNull();
      localStorage.setItem('mixed', JSON.stringify({ v: 1, state: { picks: { x: { versionId: 'a', text: 't' }, 2: { versionId: 5 } }, edits: { '-1': { text: 'n' } } } }));
      expect(loadFusionDraft('mixed').state).toEqual(emptyFusionState());
    });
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

  it('does not guess where repeated text was deleted; a verified beforeinput position disambiguates', () => {
    const ambiguous = range('second', 1, '甲');
    trackRanges('甲甲', '甲', [ambiguous]);
    expect(ambiguous.conflict).toBe(true);
    trackRanges('甲', '甲甲', [ambiguous], { start: 0, end: 0, inputType: 'insertText' });
    expect(ambiguous.conflict).toBe(true);

    const known = range('second', 1, '甲');
    trackRanges('甲甲', '甲', [known], { start: 1, end: 1, inputType: 'deleteContentBackward' });
    expect(known).toEqual(range('second', 0, '甲'));

    const mismatch = range('second', 2, '甲');
    trackRanges('甲:甲甲', '甲:甲', [mismatch], { start: 0, end: 1, inputType: 'deleteByCut' });
    expect(mismatch.conflict).toBe(true);
  });

  it('tracks an empty anchor but conflicts on same-point author input and maps nonempty edges explicitly', () => {
    const point = edit('insert', 1, '', '🪶', 'insert');
    trackRanges('ab', 'x::ab', [point]);
    expect(point.start).toBe(4);
    expect(applyRanges('x::ab', [point]).content).toBe('x::a🪶b');
    trackRanges('x::ab', 'x::a!b', [point]);
    expect(point.conflict).toBe(true);
    expect(applyRanges('', [edit('initial', 0, '', '草稿', 'insert')]).content).toBe('草稿');

    const left = range('left', 0, 'a'), right = range('right', 1, 'b');
    trackRanges('ab', 'a!b', [left, right]);
    expect(left).toEqual(range('left', 0, 'a'));
    expect(right).toEqual(range('right', 2, 'b'));
    expect(overlaps(point, range('same', 4, ''))).toBe(true);
    expect(overlaps(range('atEdge', 1, ''), left)).toBe(false);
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

  it('weaves around a locked quote, reports overlap, and undoes only AI additions', () => {
    const content = '前|他停步。“等我。”他走了。|后';
    const scene = '他停步。“等我。”他走了。';
    const quote = { ...range('dialogue', content.indexOf('“'), '“等我。”'), level: 'fixed' };
    const weave = edit('action', 2, scene, '他停步。攥紧纸条。“等我。”他走了。', 'weave');
    const trim = edit('trim', content.indexOf('他走了'), '他走了。', '离开。');
    expect(() => applyRanges(content, [weave, trim], [quote])).toThrow(expect.objectContaining({ code: 'OVERLAP' }));
    expect(() => applyRanges(content, [edit('split', 2, scene, scene.replace('等我', '等，等等我'), 'weave')], [quote]))
      .toThrow(expect.objectContaining({ code: 'LOCKED', lockId: 'dialogue' }));
    expect(() => applyRanges(content, [edit('drops', 2, scene, scene.replace('停步', ''), 'weave')], [quote]))
      .toThrow(expect.objectContaining({ code: 'INVALID_WEAVE' }));

    const result = applyRanges(content, [weave], [quote]);
    expect(result.content).toBe('前|他停步。攥紧纸条。“等我。”他走了。|后');
    projectRanges([quote, trim], [weave]);
    expect(quote.start).toBe(result.content.indexOf('“'));
    expect(trim.start).toBe(result.content.indexOf('他走了'));
    expect(result.inverse).toMatchObject([{ original: '攥紧纸条。', replacement: '' }]);
    const author = result.content.replace('他走了', '转身，他走了');
    trackRanges(result.content, author, [...result.inverse, quote]);
    expect(applyRanges(author, result.inverse, [quote]).content).toBe(content.replace('他走了', '转身，他走了'));
    const inside = result.content.replace('纸条', '手帕');
    trackRanges(result.content, inside, result.inverse);
    expect(() => applyRanges(inside, result.inverse, [quote])).toThrow(expect.objectContaining({ code: 'BASELINE_CONFLICT' }));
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

  it('handles adjacent deletions, rejects competing weave insertions and preserves Unicode offsets', () => {
    const deleted = applyRanges('abcd', [edit('second', 2, 'c', ''), edit('first', 1, 'b', '')]);
    expect(deleted.content).toBe('ad');
    expect(deleted.inverse).toMatchObject([{ start: 1, end: 1, replacement: 'bc', mode: 'insert' }]);
    expect(applyRanges(deleted.content, deleted.inverse).content).toBe('abcd');
    const woven = applyRanges('🪶中🎇', [edit('unicode', 0, '🪶中🎇', '🪶甲中乙🎇', 'weave')]);
    expect(woven.inverse.map(({ start, end }) => [start, end])).toEqual([[2, 3], [4, 5]]);
    expect(applyRanges(woven.content, woven.inverse).content).toBe('🪶中🎇');
    expect(() => applyRanges('ab', [edit('left', 0, 'a', 'aX', 'weave'), edit('right', 1, 'b', 'Yb', 'weave')]))
      .toThrow(expect.objectContaining({ code: 'OVERLAP' }));
  });
});

describe('inline writing library', () => {
  const person = (id, label, facts = [], aliases = []) => ({ kind: 'character', id, label, aliases, facts });
  const message = key => key;
  const route = { runtimeProvider: 'yeaft', agentId: 'library-agent', sessionId: 'library-session' };
  const scope = { agentId: route.agentId, creationId: 'library-project', bindingRevision: 'binding-1',
    routeKey: 'yeaft:library-agent:library-session', filePath: 'chapter.md', content: 'Opening' };
  const publicFact = text => ({ knowledge: 'public', text });
  beforeEach(() => resetPiniaStores());

  it('requires disambiguation and clears restricted facts when stage, speaker, or POV is uncertain', async () => {
    const { resolveInlineLibrary } = await import('../../web/utils/inline-library.js');
    const items = [person('a', 'Lin', [
      publicFact('Voice is terse.'),
      { ...publicFact('New uniform.'), stage: 'Act II' },
      { text: 'Lin knows the code.', knowledge: 'restricted', knownTo: ['a'], viewpoints: ['a'], stage: 'Act I' },
      { text: 'Unconfirmed.' },
    ], ['Lee']), person('b', 'Ada', [publicFact('Voice is brisk.')], ['Lee'])];
    const resolve = (request, scene) => resolveInlineLibrary({ items, request, scene, message });
    expect(await resolve({ action: 'dialogueTone', selectedText: 'Lee spoke.', after: 'Lin walked.' })).toMatchObject({
      references: [], blocked: 'chooseSpeaker', candidates: [{ id: 'a', label: 'Lin — Lee' }, { id: 'b', label: 'Ada — Lee' }],
    });
    const chosen = await resolve({ action: '对白', selectedText: 'Lee spoke.', targetId: 'a' });
    expect(chosen.references[0].text).toBe('Voice is terse.');
    expect(chosen.targetId).toBe('a');
    const scene = { stage: 'Act I', viewpoint: 'a', refIds: ['a'] };
    expect((await resolve({ action: '内心', instruction: '对象: Lin' }, scene)).references[0].text).toContain('knows the code');
    const otherSpeaker = await resolve({ action: 'dialogue', targetId: 'b' }, scene);
    expect(otherSpeaker.references.map(ref => ref.text).join(' ')).not.toContain('knows the code');
    expect((await resolve({ action: 'viewpoint', selectedText: 'Lin spoke.' }, scene)).blocked).toBe('chooseViewpoint');
    const explicitView = await resolve({ action: '调整视角', refIds: ['a'], instruction: 'Subject: Ada' }, scene);
    expect(explicitView.targetId).toBe('b');
    expect(explicitView.references.map(ref => ref.text).join(' ')).not.toContain('knows the code');
    expect((await resolve({ action: 'polish', refIds: ['b'] }, scene)).references.map(ref => ref.id)).toEqual(['b']);
  });

  it('matches word boundaries, withholds stale excerpts, and stays within the server UTF-8 budget', async () => {
    const { resolveInlineLibrary, libraryBytes } = await import('../../web/utils/inline-library.js');
    const readExcerpt = vi.fn(async () => 'new');
    const items = [person('ann', 'Ann', [publicFact('word-boundary miss')]), person('a', '安宁', [
      { ...publicFact('old'), excerpt: 'old' }, publicFact('甲'.repeat(2000)), publicFact('乙'.repeat(2000)),
    ])];
    items[1].source = { path: 'people.md', anchor: '["安宁"]' };
    const result = await resolveInlineLibrary({ items, request: { selectedText: 'Annex meets 安宁。', action: 'expand' }, readExcerpt, message });
    expect(result.references.map(ref => ref.id)).toEqual(['a']);
    expect(result.references[0].text).not.toContain('old');
    expect(libraryBytes(result.references[0].text)).toBe(6000);
    expect(readExcerpt).toHaveBeenCalledOnce();
  });

  it('finds multiple unique Markdown people without duplicate anchors or fenced fake entries', async () => {
    const { scanLibraryMarkdown, librarySourceExcerpt, stageLibraryMarkdownWrite } = await import('../../web/utils/inline-library-markdown.js');
    const original = '\uFEFF---\r\ntitle: People\r\n---\r\n# Cast\r\n## Lin\r\nProfile\r\n### Voice\r\nSoft\r\n## Ada\r\nPractical\r\n```md\r\n## Fake\r\n```\r\n## Twins\r\none\r\n## Twins\r\ntwo\r\n';
    const { sections } = scanLibraryMarkdown(original);
    expect(sections.map(s => s.title)).toEqual(['Cast', 'Lin', 'Voice', 'Ada']);
    const source = { path: 'people.md', anchor: '["Cast","Lin"]' };
    expect(librarySourceExcerpt(original, source.anchor)).toBe('Profile\r\n### Voice\r\nSoft');
    const file = { content: original, contentHash: '1'.repeat(64), size: 200, mtimeMs: 4 };
    const plan = stageLibraryMarkdownWrite(file, source, 'New note <tag>');
    expect(plan.payload).toMatchObject({ type: 'write_file', filePath: 'people.md', requireTextTarget: true,
      expectedContentHash: file.contentHash, expectedSize: 200, expectedMtimeMs: 4 });
    expect(plan.payload.content).toContain(`${plan.inserted}\r\n\r\n### Voice`);
    expect(plan.payload.content.replace(`\r\n\r\n${plan.inserted}\r\n\r\n`, '')).toBe(original);
    expect(stageLibraryMarkdownWrite({ ...file, content: plan.payload.content }, source, 'New note <tag>')).toBeNull();
    expect(stageLibraryMarkdownWrite(file, { ...source, path: '../people.md' }, 'note')).toBeNull();
    expect(stageLibraryMarkdownWrite(file, { ...source, anchor: '["Cast","Twins"]' }, 'note')).toBeNull();
    expect(stageLibraryMarkdownWrite({ ...file, content: '# Lin\n```md\n' }, { ...source, anchor: '["Lin"]' }, 'note')).toBeNull();
  });

  it('binds two people, refreshes only after a scoped read, and requires explicit guarded write confirmation', async () => {
    const { default: InlineLibrary } = await import('../../web/components/workbench/InlineLibrary.js');
    const library = Vue.reactive({});
    let disk = '# Lin\nVoice is terse.\n## Notes\nGrew up in the city.\n# Ada\nVoice is brisk.';
    const hash = () => createHash('sha256').update(disk).digest('hex');
    const request = vi.fn(payload => {
      const fileContent = { type: 'file_content', content: disk, contentHash: hash(), mtimeMs: 1, size: disk.length, filePath: '/project/people.md' };
      if (payload.type === 'write_file') {
        expect(payload.expectedContentHash).toBe(hash());
        disk = payload.content;
      }
      queueMicrotask(() => window.dispatchEvent(new CustomEvent('workbench-message', { detail: {
        ...(payload.type === 'read_file' ? fileContent : { type: 'file_saved', success: true, contentHash: hash() }),
        requestId: payload.requestId, requestedFilePath: payload.filePath, workbenchRouteKey: payload.workbenchRouteKey, agentId: route.agentId,
      } })));
      return true;
    });
    const wrapper = mount(InlineLibrary, { props: { ...scope, library }, global: {
      provide: { 'workbench-store': { activeSessionRoute: route, effectiveWorkDir: '/session', sendWsMessage: request } },
    } });
    const vm = wrapper.vm;
    vm.sourcePath = 'people.md';
    await vm.readBinding();
    expect(library.items).toBeUndefined();
    const checks = wrapper.findAll('.inline-library-checks input');
    await checks[0].setValue(true);
    await checks[2].setValue(true);
    await wrapper.find('.inline-library-checks').element.closest('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushPromises();
    expect(library.items.map(item => item.label)).toEqual(['Lin', 'Ada']);
    expect(request.mock.calls[0][0]).toMatchObject({ agentId: route.agentId, type: 'read_file', workbenchRoute: route,
      creationId: scope.creationId, filePath: 'people.md', expectedBindingRevision: scope.bindingRevision });
    const lin = () => library.items[0];
    await vm.refresh(lin());
    expect(vm.inspection.excerpt).toContain('Voice is terse.');
    expect(lin().facts).toEqual([]);
    vm.reviewExcerpt(lin());
    vm.editor.fact.knowledge = 'public';
    await vm.saveEditor();
    expect((await vm.resolve({ action: 'rewrite', selectedText: 'Lin answered.' })).references[0].text).toContain('Voice is terse.');
    vm.openWrite(lin(), 'New information');
    await flushPromises();
    expect(vm.writePlan.inserted).toBe('> New information');
    expect(request.mock.calls.filter(([payload]) => payload.type === 'write_file')).toHaveLength(0);
    disk += '\nChanged by another editor.';
    await vm.confirmWrite(lin());
    expect(request.mock.calls.filter(([payload]) => payload.type === 'write_file')).toHaveLength(0);
    expect(vm.notice).toBe(vm.msg('writeConflict'));
    await vm.previewWrite(lin());
    const previousContext = library.contextVersion;
    await vm.confirmWrite(lin());
    expect(library.contextVersion).not.toBe(previousContext);
    expect(request.mock.calls.filter(([payload]) => payload.type === 'write_file')).toHaveLength(1);
    expect(disk).toContain('> New information\n\n## Notes');
    expect((await vm.resolve({ action: 'rewrite', selectedText: 'Lin answered.' })).references).toEqual([]);
  });

  it('keeps extracted candidates out of the library until confirmation and emits only in-scope references', async () => {
    const { default: InlineLibrary } = await import('../../web/components/workbench/InlineLibrary.js');
    const library = Vue.reactive({});
    const generate = vi.fn(async () => JSON.stringify([
      { kind: 'character', label: 'Lin', text: 'Lin owns a lantern.', evidence: 'Lin held her lantern.', knowledge: 'public', source: { path: '../forged.md' } },
      { kind: 'background', label: 'Spoiler', text: 'Invented fact', evidence: 'Not in the text.' },
    ]));
    const wrapper = mount(InlineLibrary, { props: { ...scope, library, generate, selection: 'Lin held her lantern.' } });
    const vm = wrapper.vm;
    await vm.extract();
    expect(library.items).toBeUndefined();
    expect(vm.proposals.map(row => row.label)).toEqual(['Lin']);
    vm.reviewProposal(vm.proposals[0]);
    expect(vm.editor.fact.knowledge).toBe('');
    vm.saveEditor();
    await vm.send(library.items[0]);
    expect(wrapper.emitted('send-reference')).toBeUndefined();
    vm.openFact(library.items[0], 0);
    expect(vm.editor.fact.basis).toBe('speculation');
    vm.editor.fact.basis = 'fact';
    vm.editor.fact.knowledge = 'public';
    vm.saveEditor();
    expect(library.items[0].source).toBeUndefined();
    await vm.send(library.items[0]);
    expect(wrapper.emitted('send-reference')[0][0].references).toEqual([
      expect.objectContaining({ id: library.items[0].id, label: 'Lin', text: 'Lin owns a lantern.' }),
    ]);
    let finish;
    generate.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = vm.extract();
    await wrapper.setProps({ filePath: 'different.md' });
    finish(JSON.stringify([{ kind: 'character', label: 'Lin', text: 'Lantern', evidence: 'Lin held her lantern.' }]));
    await pending;
    expect(vm.proposals).toEqual([]);
  });
});

describe('Creation inline action palette', () => {
  let InlineActions;
  let parseInlineMarker;
  let recommendedInlineActions;
  beforeAll(async () => {
    ({ default: InlineActions } = await import('../../web/components/workbench/InlineActions.js'));
    ({ parseInlineMarker, recommendedInlineActions } = await import('../../web/utils/inline-actions.js'));
  });

  it('recognizes only complete explicit markers and distinguishes thoughts, emotions, and behavior', () => {
    for (const text of ['【通知】', '【通知：明天开会】', '【景：】', '【景：  】', '【景：入夜', '《【景：入夜】》', '示例【景：入夜】', '【景：入夜】。', '【景：入夜】\n', '【景：入夜\n雨停】', '【景：引述【示例】】', '【景：夜】【简：短】', '/景', 'a@b.com', 'https://example.test/景']) {
      expect(parseInlineMarker(text), text).toBeNull();
    }
    for (const code of '景心情动貌对趣补转扩简改续') {
      expect(parseInlineMarker(`【${code}：可选要求】`)).toMatchObject({ queue: true, instruction: expect.stringContaining('可选要求') });
    }
    expect(parseInlineMarker('【景:入夜，最多40字】')).toMatchObject({ action: 'scenery', mode: 'weave', instruction: expect.stringContaining('最多40字') });
    expect(parseInlineMarker('【心：@角色名 他不能让对方看出自己已知情】').instruction).toContain('人物此刻能知道');
    expect(parseInlineMarker('【情：让读者觉得不舍】').instruction).toContain('不默认写内心独白');
    expect(parseInlineMarker('【动：让对方看到犹豫】').instruction).toContain('不写内心解释');
    expect(parseInlineMarker('【续：到楼梯口停下】').mode).toBe('insert');
    expect(parseInlineMarker('【简：不要省略结论】').mode).toBe('replace');
  });

  it('offers contextual actions and condenses nonfiction in one click without any library', async () => {
    expect(recommendedInlineActions({ selection: '海面', category: 'book' })[0]).toBe('rephrase');
    expect(recommendedInlineActions({ selection: '“你真的要走？”', fiction: true }).slice(0, 2)).toEqual(['dialogueTone', 'subtext']);
    expect(recommendedInlineActions({ selection: '第一段。\n\n第二段。' })).toEqual(expect.arrayContaining(['concise', 'pace', 'transition', 'diagnostic']));
    const prefs = Vue.reactive({ defaults: { strength: 'light' } });
    const wrapper = mount(InlineActions, { props: { prefs, selection: '调查共有十一人参与。', category: 'article' } });
    expect(wrapper.findAll('.inline-action-quick')).toHaveLength(5);
    await wrapper.get('.inline-action-quick').trigger('click');
    expect(wrapper.emitted('action')).toEqual([[{ action: 'concise', mode: 'replace', queue: false, instruction: expect.stringContaining('不编造事实') }]]);
    expect(wrapper.emitted('action')[0][0].instruction).toContain('力度：轻改');
    expect(prefs.recent).toEqual(['concise']);
  });

  it('focuses search and navigates pinyin with IME-safe Enter, then queues the highlighted cursor action', async () => {
    const wrapper = mount(InlineActions, { attachTo: document.body, props: { prefs: Vue.reactive({}), cursor: true } });
    await wrapper.vm.focusSearch();
    expect(document.activeElement).toBe(wrapper.get('input[type=search]').element);
    const search = wrapper.get('input[type=search]');
    await search.setValue('zhuan chang');
    await search.trigger('keydown', { key: 'Enter', shiftKey: true, isComposing: true });
    expect(wrapper.emitted('action')).toBeUndefined();
    await search.trigger('keydown', { key: 'Enter', shiftKey: true });
    expect(wrapper.emitted('action')).toEqual([[{ action: 'transition', mode: 'insert', queue: true, instruction: expect.stringContaining('新文字') }]]);
    await search.setValue('');
    await search.trigger('keydown', { key: 'ArrowDown' });
    expect(wrapper.get('.inline-action-active').text()).toContain('补例子');
    await search.trigger('keydown', { key: 'Escape' });
    expect(wrapper.emitted('close')).toHaveLength(1);
  });

  it('keeps diagnosis read-only even with a rewrite preference and requires valid count ranges for editing', async () => {
    const prefs = Vue.reactive({ pinned: ['diagnostic'], defaults: { mode: 'weave', strength: 'rewrite', length: 'count', min: 50, max: 40 } });
    const wrapper = mount(InlineActions, { props: { prefs, selection: '原来的一段内容。' } });
    await wrapper.findAll('.inline-action-quick')[1].trigger('click');
    expect(wrapper.emitted('action')).toBeUndefined();
    expect(wrapper.get('[role=alert]').text()).toContain('字数范围');
    await wrapper.get('.inline-action-quick').trigger('click');
    expect(wrapper.emitted('action')[0][0]).toMatchObject({ action: 'diagnostic', mode: 'diagnose', queue: false });
    expect(wrapper.emitted('action')[0][0].instruction).not.toContain('可重写');
  });

  it('queues a free intent in an explicit weave scope without altering project defaults', async () => {
    const prefs = Vue.reactive({ defaults: { strength: 'balanced' } });
    const wrapper = mount(InlineActions, { props: { prefs, selection: '这是一段需要补充的原文。' } });
    const click = text => wrapper.findAll('button').find(button => button.text() === text).trigger('click');
    await click('自由输入');
    expect(wrapper.findAll('button').find(button => button.text() === '立即生成').element.disabled).toBe(true);
    await wrapper.get('textarea').setValue('补一条已经证实的细节。');
    const [mode, strength, length] = wrapper.findAll('select');
    await mode.setValue('weave');
    await strength.setValue('light');
    await length.setValue('sentence');
    await click('加入待办');
    const emitted = wrapper.emitted('action')[0][0];
    expect(emitted).toMatchObject({ action: 'free', mode: 'weave', queue: true });
    expect(emitted.instruction).toContain('仅一句');
    expect(emitted.instruction).toContain('原文的每个字符和顺序必须保留');
    expect(prefs.defaults).toEqual({ strength: 'balanced' });
  });

  it('stores reusable custom actions and bindings but repeats without the previous selection, intent, or people', async () => {
    const prefs = Vue.reactive({});
    const library = { items: [{ id: 'c1', label: '老师甲' }, { id: 'c2', label: '老师乙' }] };
    const wrapper = mount(InlineActions, { props: { prefs, selection: '第一处原文。', library } });
    await wrapper.vm.focusSearch();
    const click = text => wrapper.findAll('button').find(button => button.text() === text).trigger('click');
    await click('自定义动作');
    await wrapper.get('input[type=text]').setValue('简洁收尾');
    await wrapper.get('textarea').setValue('收束结尾并保留原来的信息。');
    await wrapper.get('select[multiple]').setValue(['c1']);
    await click('保存动作');
    expect(prefs.custom[0]).toMatchObject({ label: '简洁收尾', refIds: ['c1'] });
    await wrapper.get('textarea').setValue('这一次只看老师甲。');
    await click('加入待办');
    expect(wrapper.emitted('action')[0][0]).toMatchObject({ action: '简洁收尾', queue: true, refIds: ['c1'] });
    expect(wrapper.emitted('action')[0][0].instruction).toContain('这一次只看老师甲');
    await wrapper.setProps({ selection: '第二处原文。' });
    await wrapper.vm.focusSearch();
    await click('重复上次动作 · 简洁收尾');
    const repeat = wrapper.emitted('action')[1][0];
    expect(repeat).toMatchObject({ action: '简洁收尾', queue: false, instruction: expect.stringContaining('收束结尾') });
    expect(repeat).not.toHaveProperty('refIds');
    expect(repeat.instruction).not.toMatch(/第一处原文|老师甲/);
  });
});

describe('Cosmos Creations — writing library confirmation', () => {
  let InlineLibrary, parseLibraryExtraction;
  beforeAll(async () => {
    ({ default: InlineLibrary } = await import('../../web/components/workbench/InlineLibrary.js'));
    ({ parseLibraryExtraction } = await import('../../web/utils/inline-library.js'));
  });
  const proposal = (kind, label, evidence, basis = 'fact') => ({ kind, label, evidence, basis, text: evidence });
  const open = (props = {}, request) => {
    const library = Vue.reactive({ items: [], scenes: {} });
    const route = { runtimeProvider: 'yeaft', agentId: 'a', sessionId: 'library-session' };
    const routeKey = 'yeaft:a:library-session';
    const sendWsMessage = ({ filePath, type, requestId, ...args }) => {
      request({ ...args, filePath, type }).then(data => window.dispatchEvent(new CustomEvent('workbench-message', {
        detail: { ...data, requestId, requestedFilePath: filePath, agentId: 'a', workbenchRouteKey: routeKey },
      })));
      return true;
    };
    const wrapper = mount(InlineLibrary, {
      props: { library, agentId: 'a', creationId: 'draft', bindingRevision: 'binding-1', routeKey, filePath: 'chapter.md', ...props },
      global: { provide: { 'workbench-store': { activeSessionRoute: route, effectiveWorkDir: '/session', sendWsMessage } } },
    });
    return { wrapper, ui: wrapper.vm, library };
  };

  it('accepts grounded card types, classifies conservatively and ignores model-supplied origin or permissions', () => {
    const output = [
      { ...proposal('location', 'Docks', ' Docks '), offset: 0, id: 'injected', knowledge: 'public', path: '../other.md' },
      { ...proposal('custom', 'Lark', 'Lark', 'unsupported'), customKind: 'Organization' },
      proposal('custom', 'Lark', 'Lark'), proposal('relationship', 'Unknown', 'not verbatim'),
    ];
    expect(parseLibraryExtraction(JSON.stringify(output), 'x Docks then Lark or Lark')).toEqual([
      { kind: 'location', customKind: '', label: 'Docks', aliases: [], text: 'Docks', evidence: ' Docks ', basis: 'fact', offset: 1 },
      { kind: 'custom', customKind: 'Organization', label: 'Lark', aliases: [], text: 'Lark', evidence: 'Lark', basis: 'speculation', offset: null },
    ]);
  });

  it('only retrieves author-approved facts after rejecting, reviewing individually and confirming a batch', async () => {
    const content = 'Intro\nMara blushes. Docks are closed. A rumor spreads.';
    const generate = vi.fn(async () => JSON.stringify([
      proposal('character', 'Mara', 'Mara blushes.'), proposal('location', 'Docks', 'Docks are closed.'),
      proposal('source', 'Rumor', 'A rumor spreads.', 'speculation'), proposal('term', 'Rejected', 'Intro'),
    ]));
    const { ui, library } = open({ content, selection: content, generate });
    await ui.extract();
    expect(generate.mock.calls[0][0].instruction).toContain('not a lasting personality trait');
    expect(library.items).toEqual([]);
    ui.dismissProposal(ui.proposals[3]);
    ui.reviewProposal(ui.proposals[0]);
    ui.editor.fact.knowledge = 'public';
    ui.saveEditor();
    ui.confirmAll();
    expect(ui.proposals).toEqual([]);
    expect(library.items.map(row => row.label)).toEqual(['Mara', 'Docks', 'Rumor']);
    expect(library.items[0].facts[0].origin).toEqual({ path: 'chapter.md', quote: 'Mara blushes.', start: 6, end: 19, line: 2 });
    expect(library.items[2].facts[0]).toMatchObject({ basis: 'speculation', knowledge: '' });
    const result = await ui.resolve({ refIds: library.items.map(row => row.id) });
    expect(result.references.map(row => row.label)).toEqual(['Mara', 'Docks']);
  });

  it('saves a manual selection to a custom card or an existing card, using the supplied offset for repeated text', async () => {
    const content = 'Door\nDoor';
    const { wrapper, ui, library } = open({ content, selection: 'Door', selectionStart: 5 });
    ui.fromSelection();
    ui.editor.kind = 'custom';
    ui.editor.customKind = 'Artifact';
    ui.editor.label = 'Door';
    ui.saveEditor();
    expect(library.items[0]).toMatchObject({ kind: 'custom', customKind: 'Artifact', facts: [{ knowledge: '', origin: { start: 5, line: 2 } }] });
    await wrapper.setProps({ content: 'A latch', selection: 'latch', selectionStart: 2 });
    ui.fromSelection();
    ui.editor.id = library.items[0].id;
    ui.editor.fact.knowledge = 'public';
    ui.saveEditor();
    expect(library.items).toHaveLength(1);
    expect(library.items[0].facts[1]).toMatchObject({ text: 'latch', origin: { start: 2 } });
  });

  it('binds only direct Markdown children using existing scoped reads; stale excerpts require fresh approval', async () => {
    let source = 'Mara lives in town.';
    const request = vi.fn(async () => ({ type: 'file_content', content: source }));
    const { ui, library } = open({ markdownPaths: ['people/Mara.md', 'people/Notes.txt', 'people/nested/A.md', '../people/A.md', 'else/A.md'] }, request);
    ui.sourceDirectory = 'people';
    ui.prepareDirectory();
    await ui.confirmDirectory();
    expect(request.mock.calls).toEqual([[expect.objectContaining({ type: 'read_file', filePath: 'people/Mara.md',
      expectedBindingRevision: 'binding-1', agentId: 'a', creationId: 'draft', workbenchRouteKey: 'yeaft:a:library-session' })]]);
    const [mara] = library.items;
    expect(mara).toMatchObject({ label: 'Mara', kind: 'character', facts: [], source: { path: 'people/Mara.md', anchor: '' } });
    await ui.refresh(mara);
    ui.reviewExcerpt(mara);
    ui.editor.fact.knowledge = 'public';
    await ui.saveEditor();
    const refIds = [mara.id];
    expect((await ui.resolve({ refIds })).references[0].text).toBe(source);
    source = 'Mara lives by the docks.';
    expect((await ui.resolve({ refIds })).references).toEqual([]);
    await ui.refresh(library.items[0]);
    expect(ui.sourceChanged(library.items[0], library.items[0].facts[0])).toBe(true);
    expect(library.items[0].facts[0]).toMatchObject({ sourceStale: true, knowledge: '' });
    source = 'Mara lives in town.';
    expect((await ui.resolve({ refIds })).references).toEqual([]);
    source = 'Mara lives by the docks.';
    ui.reviewExcerpt(library.items[0], 0);
    expect(ui.editor.fact.knowledge).toBe('');
    ui.editor.fact.knowledge = 'public';
    await ui.saveEditor();
    expect(library.items[0].facts).toHaveLength(1);
    expect((await ui.resolve({ refIds })).references[0].text).toBe(source);
  });

  it('previews write-back without writing and keeps the preview hash in the final CAS request', async () => {
    const hash = 'a'.repeat(64);
    const request = vi.fn(async ({ type }) => type === 'read_file'
      ? { type: 'file_content', content: 'Original', contentHash: hash }
      : { type: 'file_saved', success: false });
    const { ui, library } = open({}, request);
    library.items = [{ id: 'm', kind: 'character', label: 'Mara', source: { path: 'people/Mara.md', anchor: '' }, facts: [] }];
    ui.openWrite(library.items[0], 'Append only');
    await flushPromises();
    expect(ui.writePlan.inserted).toBe('> Append only');
    expect(request.mock.calls.map(([p]) => p.type)).toEqual(['read_file']);
    await ui.confirmWrite(library.items[0]);
    expect(request.mock.calls[2][0]).toMatchObject({ type: 'write_file', expectedContentHash: hash, requireTextTarget: true, content: 'Original\n\n> Append only\n\n' });
    await ui.confirmWrite(library.items[0]);
    expect(request).toHaveBeenCalledTimes(3);
  });
});

describe('Inline writing library — character roles and narrative scope', () => {
  const approved = (text, scope = {}) => ({ text, knowledge: 'public', ...scope });
  const person = (id, label, facts = [], aliases = []) => ({ kind: 'character', id, label, aliases, facts });
  const background = (id, facts) => ({ kind: 'background', id, label: id, facts, always: true });
  const message = key => key;
  const references = result => result.references.map(ref => ref.text).join('\n');
  const lookup = async input => (await import('../../web/utils/inline-library.js')).resolveInlineLibrary({ message, ...input });

  it('adds an observable beat for a different speaker in a limited flashback without sending spoilers', async () => {
    const a = person('a', '甲');
    const b = person('b', '乙', [
      approved('乙把茶杯放下', { timeline: '主线', stage: '重逢', storyTime: 2, revealAt: 7 }),
      approved('仅在后文揭晓', { timeline: '主线', storyTime: 1, revealAt: 8 }),
      approved('故事时间尚未发生', { timeline: '主线', storyTime: 3, revealAt: 7 }),
      approved('乙当时不知道', { knowledge: 'restricted', knownTo: ['a'] }),
      approved('只允许异视角', { viewpoints: ['b'] }),
      approved('后续阶段', { stage: '尾声' }),
      approved('仅在平行线发生', { timeline: '支线', stage: '重逢' }),
      { text: '未经确认' },
    ]);
    const result = await lookup({ items: [a, b], scene: { viewpoint: 'a', timeline: '主线', stage: '重逢', storyTime: 2, progress: 7 },
      request: { selectedText: '乙：“你认得甲吗？”', action: 'inner', instruction: '补写心理' } });
    expect(result).toMatchObject({ targetId: 'b', references: [{ id: 'b', text: '乙把茶杯放下' }] });
    expect(result.guidance).toContain('speaker: 乙');
    expect(result.guidance).toContain('focusTarget 乙');
    expect(result.guidance).toContain('viewpoint: 甲');
    expect(result.guidance).toContain('observableOnly');
    expect(result.guidance).toContain('keepViewpoint');
  });

  it('allows a deliberate switch, but still checks time and protects a different speaker in dialogue', async () => {
    const items = [person('a', '甲'), person('b', '乙', [
      approved('乙的已知信息', { knowledge: 'restricted', knownTo: ['b'] }),
      approved('乙在未来才知道', { knowledge: 'restricted', knownTo: ['b'], storyTime: 4 }),
      approved('甲乙皆知', { knowledge: 'restricted', knownTo: ['a', 'b'] }),
    ])];
    const scene = { viewpoint: 'a', subject: 'a', speaker: 'b', storyTime: 2 };
    for (const action of ['dialogue', 'dialogueTone', 'subtext']) {
      const result = await lookup({ items, scene, request: { action, selectedText: '乙：“原来你是甲。”' } });
      expect(result.targetId).toBe('b');
      expect(references(result)).toBe('甲乙皆知');
      expect(result.guidance).toContain('speaker: 乙');
      expect(result.guidance).toContain('focusTarget 甲');
      expect(result.guidance).toContain('viewpoint: 甲');
    }
    for (const request of [{ action: 'viewpoint', instruction: '对象: 乙' }, { action: 'inner', targetId: 'b', allowViewpointSwitch: true }]) {
      const result = await lookup({ items, scene, request });
      expect(result.guidance).toContain('viewpoint: 乙');
      expect(result.guidance).not.toContain('observableOnly');
      expect(references(result)).toBe('乙的已知信息\n\n甲乙皆知');
    }
    expect(await lookup({ items, scene, request: { action: 'viewpoint', selectedText: '乙抬头。' } }))
      .toMatchObject({ blocked: 'chooseViewpoint', candidates: [{ id: 'b' }] });
  });

  it('disambiguates shared titles and retains a confirmed stable ID after a rename', async () => {
    const a = person('a', '王老师', [approved('王的口吻')], ['老师']);
    const b = person('b', '李老师', [approved('李的口吻')], ['老师']);
    const others = [person('c', '未出现的第三人', [approved('无关档案')])];
    const request = { action: 'dialogueTone', selectedText: '老师：“快进来。”' };
    expect(await lookup({ items: [a, b, ...others], request })).toMatchObject({
      blocked: 'chooseSpeaker', references: [], candidates: [{ id: 'a' }, { id: 'b' }],
    });
    expect((await lookup({ items: [a, b, ...others], request: { ...request, selectedText: '李老师：“快进来。”' } })).targetId).toBe('b');
    const renamed = { ...b, label: '陈教授', aliases: [] };
    const result = await lookup({ items: [a, renamed, ...others], scene: { refIds: ['a', 'c'] }, request: { ...request, targetId: 'b' } });
    expect(result).toMatchObject({ targetId: 'b', references: [{ id: 'b', label: '陈教授', text: '李的口吻' }] });
    expect(result.guidance).toContain('speaker: 陈教授');
  });

  it('does not guess unresolved pronouns, infer a speaker from an addressee, or require a profile for every action', async () => {
    const items = [person('a', '甲'), person('b', '乙'), person('c', '丙')];
    expect(await lookup({ items, request: { action: 'inner', selectedText: '他看着他。', before: '甲见到了乙。' } }))
      .toMatchObject({ blocked: 'chooseTarget', candidates: [{ id: 'a' }, { id: 'b' }] });
    expect(await lookup({ items, scene: { speaker: 'a' }, request: { action: 'dialogue', selectedText: '乙：“站住。”' } }))
      .toMatchObject({ blocked: 'chooseSpeaker', candidates: [{ id: 'b' }, { id: 'a' }] });
    expect(await lookup({ items, request: { action: 'dialogue', selectedText: '乙对甲说：“站住。”' } }))
      .toMatchObject({ targetId: 'b' });
    expect((await lookup({ items, request: { action: 'dialogue', selectedText: '丁对甲说：“站住。”' } })).targetId).toBeUndefined();
    const untagged = await lookup({ items, request: { action: 'dialogue', selectedText: '“甲，你来了。”' } });
    expect(untagged.targetId).toBeUndefined();
    expect(untagged.guidance).toContain('manuscriptOnly');
    const noProfile = await lookup({ items: [], request: { action: 'inner', selectedText: '他看了一眼桌面。' } });
    expect(noProfile.blocked).toBeUndefined();
    expect(noProfile.references).toEqual([]);
    expect(noProfile.guidance).toContain('observableOnly');
  });

  it('keeps actual wording actions local and suppresses fictional assumptions in non-fiction', async () => {
    const { buildInlineAction, inlineActionById } = await import('../../web/utils/inline-actions.js');
    const items = [person('b', '乙', [approved('Profile')]), background('notes', [approved('Reference')])];
    const wording = buildInlineAction(inlineActionById('rephrase'), { locale: 'en', refIds: ['notes'] });
    const result = await lookup({ items, request: { ...wording, selectedText: '乙' } });
    expect(result.references).toEqual([]);
    expect(result.guidance).toContain('wordingOnly');
    expect(result.guidance).toContain('nonfiction');
    const inner = buildInlineAction(inlineActionById('inner'), { locale: 'en', options: { object: '乙' } });
    const noSwitch = await lookup({ items, scene: { allowInnerViewpointSwitch: true }, request: inner });
    expect(noSwitch.targetId).toBe('b');
    expect(noSwitch.guidance).toContain('nonfiction');
    expect(noSwitch.guidance).toContain('observableOnly');
    expect(noSwitch.guidance).not.toContain('viewpoint: 乙');
  });

  it('preserves legacy scope, handles zero, and fails closed on unknown or invalid coordinates', async () => {
    const items = [background('ledger', [approved('Legacy', { stage: 'Opening' }),
      approved('Zero', { storyTime: 0, revealAt: 0 }), approved('Invalid', { storyTime: 'sometime' }),
      approved('Timeline', { timeline: 'A' })])];
    const request = { action: 'reference', refIds: ['ledger'] };
    expect(references(await lookup({ items, scene: { stage: 'opening' }, request }))).toBe('Legacy');
    expect(references(await lookup({ items, scene: { stage: 'opening', timeline: 'a', storyTime: 0, progress: '0' }, request })))
      .toBe('Legacy\n\nZero\n\nTimeline');
  });

  it('edits and persists independent scene roles and time coordinates without dropping existing scene settings', async () => {
    const { default: InlineLibrary } = await import('../../web/components/workbench/InlineLibrary.js');
    const library = Vue.reactive({ items: [person('a', '甲'), person('b', '乙', [approved('voice')])],
      scenes: { 'draft.md': { stage: '重逢', viewpoint: 'a', refIds: ['b'] } } });
    const wrapper = mount(InlineLibrary, { props: { library, filePath: 'draft.md' } });
    const form = wrapper.get('.inline-library-section form');
    const field = key => form.findAll('label').find(label => label.text().startsWith(wrapper.vm.msg(key))).get('input, select');
    await field('timeline').setValue('主线');
    await field('storyTime').setValue('2');
    await field('progress').setValue('7');
    await field('speaker').setValue('b');
    await field('subject').setValue('a');
    await field('allowInnerViewpointSwitch').setValue(true);
    await form.trigger('submit');
    expect(library.scenes['draft.md']).toEqual({ stage: '重逢', timeline: '主线', storyTime: 2, progress: 7,
      viewpoint: 'a', speaker: 'b', subject: 'a', allowInnerViewpointSwitch: true, refIds: ['b'] });
    expect(await wrapper.vm.resolve({ action: 'dialogue', selectedText: '“你终于来了。”' }))
      .toMatchObject({ targetId: 'b', references: [{ id: 'b', text: 'voice' }] });
  });

  it('invalidates stale approved excerpts without exposing the old or current source text', async () => {
    const card = { ...background('notes', [approved('old secret', { excerpt: 'old' }), approved('safe manual fact')]), source: { path: 'notes.md' } };
    const fresh = await lookup({ items: [card], readExcerpt: async () => 'old' });
    expect(references(fresh)).toContain('old secret');
    const stale = await lookup({ items: [card], readExcerpt: async () => 'changed secret' });
    expect(stale).toMatchObject({ expired: true, references: [{ text: 'safe manual fact' }] });
    expect(stale.guidance).toContain('expiredSource');
    expect(JSON.stringify(stale)).not.toContain('changed secret');
  });

  it('caps the actual serialized UTF-8 of each reference, the array, and the reference count', async () => {
    const create = facts => Array.from({ length: 9 }, (_, i) => background(`参考${i}`, facts));
    const small = await lookup({ items: create([approved('简短')]) });
    expect(small.references).toHaveLength(6);
    const large = await lookup({ items: create([approved('龙'.repeat(2650)), approved('😀'.repeat(900)), approved('"'.repeat(80))]) });
    expect(large.references).toHaveLength(4);
    for (const ref of large.references) expect(Buffer.byteLength(JSON.stringify(ref))).toBeLessThanOrEqual(8 * 1024);
    expect(Buffer.byteLength(JSON.stringify(large.references))).toBeLessThanOrEqual(32 * 1024);
  });
});


describe('Creation reference workspace: resolve from the original, never from display order', () => {
  it('distinguishes renamed siblings, rejects deleted or duplicated bodies and ignores headings inside code', async () => {
    const { sections, pinRange, relocate } = await import('../../web/utils/creation-references.js');
    const content = '# Plan\n## Day\nOne\n## Day\nTwo\n### Part\n```\n# example\n```\n## End\n';
    const file = { content, contentHash: 'A' };
    const headings = sections(content);
    expect(headings.map(h => h.title)).toEqual(['Plan','Day','Day','Part','End']);
    const h = headings[2];
    const anchor = pinRange(file,h.start,h.end,true);
    const updated = 'Intro\n' + content.replace('## Day\nTwo','## Night\nTwo');
    const range = relocate({content:updated},anchor);
    expect(updated.slice(range.start,range.end)).toBe('## Night\nTwo\n### Part\n```\n# example\n```\n');
    expect(relocate({content: content.slice(0,h.start) + content.slice(h.end)},anchor)).toBeNull();
    expect(relocate({content: content + content},anchor)).toBeNull();
  });
  it('never promotes an originally ambiguous section to the last surviving duplicate', async () => {
    const { pinRange, relocate } = await import('../../web/utils/creation-references.js');
    const text = '# A\nB\n';
    const file = {content:text.repeat(2),contentHash:'v1'};
    const a = pinRange(file,text.length,text.length*2,true);
    expect(relocate(file,a).start).toBe(text.length);
    expect(relocate({content:text,contentHash:'v2'},a)).toBeNull();
  });
  it('tracks a bounded quote through prefix inserts and patches only its original span, preserving mixed newlines', async () => {
    const { pinRange, relocate, patchSource, rawOffset } = await import('../../web/utils/creation-references.js');
    const file = {content:'A\r\nQ\nB\r\nQ\nC',contentHash:'A'};
    const start = file.content.lastIndexOf('Q');
    expect(rawOffset(file.content,6)).toBe(start);
    const a = pinRange(file,start,start+1);
    const updated = {content:'Intro\r\n' + file.content};
    const span = relocate(updated,a);
    expect(span.start).toBe(start + 7);
    expect(patchSource(updated,span,'Question\nAnswer').content).toBe('Intro\r\nA\r\nQ\nB\r\nQuestion\r\nAnswer\nC');
    expect(relocate({content:'A\r\nQ\nB\r\nC'},a)).toBeNull();
  });
  it('does not move the second repeated quote to the first based only on a transferred right neighbor', async () => {
    const { pinRange, relocate } = await import('../../web/utils/creation-references.js');
    const q = 'QUOTE', block = c => c.repeat(48);
    const content = block('a') + q + block('b') + block('c') + q + block('d');
    const start = content.lastIndexOf(q);
    const anchor = pinRange({ content, contentHash: 'first' },start,start+q.length);
    const moved = block('a') + q + block('d') + block('e') + q + block('f');
    expect(relocate({content:moved,contentHash:'second'},anchor)).toBeNull();
  });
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
