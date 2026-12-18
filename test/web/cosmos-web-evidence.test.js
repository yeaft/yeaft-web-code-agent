// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import * as Vue from 'vue';
import { flushPromises, shallowMount } from '@vue/test-utils';
import CosmosWebEvidence from '../../web/components/cosmos/CosmosWebEvidence.js';
import { en, zhCN } from '../../web/i18n/cosmos.js';
import { buildSemanticCosmicWebGraph, computeWebLodLayout, projectCosmicWeb } from '../../web/cosmos/web-graph.js';
import { fitWebEvidenceFrame, resolveWebEvidence } from '../../web/cosmos/web-evidence.js';
import { drawCosmosHud } from '../../web/cosmos/particle-hud.js';

// shallowMount stubs these surfaces at render time. Skip transforming their
// unrelated dependency trees as well, especially on cold Windows workers.
vi.mock('../../web/components/SettingsPanel.js', () => ({ default: {} }));
vi.mock('../../web/components/AgentSettingsPanel.js', () => ({ default: {} }));
vi.mock('../../web/components/SessionSettingsModal.js', () => ({ default: {} }));
vi.mock('../../web/components/cosmos/CosmosConversationDrawer.js', () => ({ default: {} }));
vi.mock('../../web/components/cosmos/creations/CosmosGalaxyOverlay.js', () => ({ default: {} }));

const rawGraph = {
  hubs: [{ domainId: 'tech' }, { domainId: 'policy' }],
  nodes: [
    { clusterId: 'story:a', domainId: 'tech', title: 'Live A', lodTier: 3 },
    { clusterId: 'story:b', domainId: 'policy', title: 'Live B' },
    { clusterId: 'story:other', domainId: 'tech', title: 'Unrelated' },
  ],
};
const events = [
  { id: 'story:a', title: 'Saved A', source: 'Source A', summary: '<b>Saved text</b>' },
  { id: 'tech', title: 'Archived', source: 'Source B', summary: 'Saved only in this issue' },
  { id: 'story:b', title: 'Saved B' },
];

let wrapper;
afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  vi.unstubAllGlobals();
});

it('joins exact cluster IDs without making hubs or archived snapshots into stars or permanent edges', () => {
  const graph = buildSemanticCosmicWebGraph(rawGraph);
  const before = graph.edges.slice();
  const evidence = resolveWebEvidence(graph, [...events, events[0], null]);
  expect(evidence.entries.map(({ id, onMap }) => [id, onMap])).toEqual([
    ['story:a', true], ['tech', false], ['story:b', true],
  ]);
  expect(evidence.links.map((pair) => pair.map((i) => graph.nodes[i].clusterId))).toEqual([['story:a', 'story:b']]);
  expect(graph.edges).toEqual(before);
  const unavailable = resolveWebEvidence(buildSemanticCosmicWebGraph(null), events);
  expect(unavailable.entries.every((entry) => !entry.onMap)).toBe(true);
  expect(unavailable.links).toEqual([]);
  expect(resolveWebEvidence(graph, events.slice(0, 2)).links).toEqual([]);
  expect(resolveWebEvidence(graph, []).entries).toEqual([]);
});

it.each([[1440, 900, false], [320, 568, true]])('fits a cited constellation within %ix%i without the explanation panel', (w, h, compact) => {
  const graph = buildSemanticCosmicWebGraph(rawGraph);
  const evidence = resolveWebEvidence(graph, events);
  const frame = fitWebEvidenceFrame(graph, evidence.indices, w, h, compact);
  const project = (time) => projectCosmicWeb(graph, w, h, { realTime: time, camRot: { x: 0.8, y: -0.5 } }, { ...frame, rotationMix: 1 });
  const points = project(1);
  expect(points).toEqual(project(40));
  for (const index of evidence.indices) {
    expect(points[index].x).toBeGreaterThanOrEqual(48);
    expect(points[index].x).toBeLessThan(frame.rightEdge);
    expect(points[index].y).toBeGreaterThan(0);
    expect(points[index].y).toBeLessThan(frame.bottomEdge);
  }
  const layout = computeWebLodLayout(points, {
    w, h, drawerRightEdge: frame.rightEdge, bottomEdge: frame.bottomEdge,
    evidenceNodeIds: evidence.nodeIds, selectedClusterId: 'story:a',
  });
  expect(layout.visibleNodeIds.has('cluster:story:a')).toBe(true); // Tier 3 is interactive at overview.
  expect([...layout.visibleNodeIds].every((id) => evidence.nodeIds.has(id))).toBe(true);
  expect(layout.satellites).toEqual([]);
});

it('draws dashed overlay links and dims ordinary stars without changing baseline rendering', () => {
  const graph = buildSemanticCosmicWebGraph(rawGraph);
  graph.pulses = [];
  const evidence = resolveWebEvidence(graph, events);
  const render = (webEvidence) => {
    const gradients = new Map();
    const ctx = Object.fromEntries(['save', 'restore', 'beginPath', 'moveTo', 'lineTo', 'quadraticCurveTo', 'arc', 'fill', 'stroke', 'setLineDash'].map((name) => [name, vi.fn()]));
    ctx.createRadialGradient = (x, y) => {
      const addColorStop = vi.fn();
      gradients.set(`${x},${y}`, addColorStop);
      return { addColorStop };
    };
    const state = { realTime: 0, mouseX: -1000, mouseY: -1000, telemetryBeams: [], planetScreen: {} };
    for (const node of graph.nodes) node.excite = 0;
    const points = projectCosmicWeb(graph, 1280, 720, state, { scale: 0.5 });
    drawCosmosHud(ctx, 1280, 720, state, graph, [], {}, { solarAlpha: 0, galAlpha: 0, webAlpha: 1, webProjected: points, webEvidence });
    const alpha = (clusterId) => {
      const point = points.find(({ node }) => node.clusterId === clusterId);
      return Number(gradients.get(`${point.x},${point.y}`).mock.calls[0][1].match(/([\d.]+)\)$/)[1]);
    };
    return { ctx, alpha };
  };
  const plain = render(null);
  const focused = render(evidence);
  expect(plain.ctx.setLineDash).not.toHaveBeenCalled();
  expect(focused.ctx.setLineDash).toHaveBeenCalledWith([5, 5]);
  expect(focused.ctx.lineTo).toHaveBeenCalledTimes(1);
  expect(focused.alpha('story:other')).toBeLessThan(plain.alpha('story:other') * 0.3);
  expect(focused.alpha('story:a')).toBeGreaterThan(plain.alpha('story:a'));
});

it('hands off from the issue, exposes live and archived explanation, and clears focus consistently', async () => {
  const issueId = 'issue-2026-12-18';
  const link = { issueId, title: 'A working theory', analysis: 'Tentative analysis', events };
  const auth = Vue.reactive({ userId: 'owner', authGeneration: 1 });
  const web = Vue.reactive({
    graph: rawGraph, drawerCollapsed: false, dailyBriefingOpen: true, intelligenceLink: null,
    enterWebBand: vi.fn(), leaveWebBand: vi.fn(),
    openDailyBriefing: vi.fn(async () => { web.dailyBriefingOpen = true; }),
  });
  const chat = Vue.reactive({ agents: [], sessionCatalog: [], yeaftConversationIdsByAgent: {}, messagesMap: {} });
  const restore = vi.fn();
  vi.stubGlobal('Vue', Vue);
  vi.stubGlobal('Pinia', {
    defineStore: (id) => () => (id === 'cosmicWeb' ? web : {}),
    useAuthStore: () => auth,
    useChatStore: () => chat,
    useSessionsStore: () => ({ sessionList: [] }),
    useVpStore: () => ({}),
  });
  const { default: CosmosPage } = await import('../../web/components/cosmos/CosmosPage.js');
  wrapper = shallowMount(CosmosPage, {
    attachTo: document.body,
    global: {
      config: { globalProperties: { $t: (key) => en[key] || key } },
      stubs: { CosmosWebEvidence: false, CosmosWebOverlay: {
        props: ['visible'], template: '<div/>', methods: { handleReaderRestoreFocus: restore },
      } },
    },
  });
  wrapper.vm.setScaleLogImmediate(24);
  wrapper.vm.onWebZoomDelta(1.5);
  const enter = async () => {
    web.dailyBriefingOpen = false;
    web.intelligenceLink = link;
    await flushPromises();
  };
  await enter();
  const panel = () => wrapper.get('.cosmos-web-evidence');
  const panelButton = (label) => panel().findAll('button').find((button) => button.text() === label);
  const evidenceButton = (id) => panel().findAll('[data-evidence-id]').find((button) => button.element.dataset.evidenceId === id);
  expect(panel().text()).toContain(en['cosmos.evidence.hypothesis']);
  expect(document.activeElement).toBe(panel().get('h2').element);
  const labels = wrapper.findAll('.cosmos-web-node-btn');
  expect(labels.map((label) => label.text())).toEqual(['Live A', 'Live B']);
  await labels[0].trigger('click');
  expect(evidenceButton('story:a').attributes('aria-expanded')).toBe('true');
  expect(document.activeElement).toBe(evidenceButton('story:a').element);
  expect(panel().text()).toContain('<b>Saved text</b>');
  expect(panel().find('b').exists()).toBe(false);
  expect(evidenceButton('tech').text()).toContain(en['cosmos.evidence.offMap']);
  await evidenceButton('tech').trigger('click');
  expect(panel().text()).toContain('Saved only in this issue');
  web.graph = { hubs: rawGraph.hubs, nodes: [] };
  await Vue.nextTick();
  expect(wrapper.findAll('.cosmos-web-node-btn')).toHaveLength(0);
  expect(evidenceButton('story:a').text()).toContain(en['cosmos.evidence.offMap']);

  const escape = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
  window.dispatchEvent(escape);
  await flushPromises();
  expect(escape.defaultPrevented).toBe(true);
  expect(web.intelligenceLink).toBeNull();
  expect(wrapper.vm.webCameraZoomRef).toBe(2.5);
  expect(restore).toHaveBeenCalledWith({ mode: 'daily' });
  await enter();
  await panelButton(en['cosmos.evidence.reset']).trigger('click');
  expect(web.intelligenceLink).toBeNull();
  expect(wrapper.vm.webCameraZoomRef).toBe(1);
  await enter();
  await panelButton(en['cosmos.evidence.returnToIssue']).trigger('click');
  expect(web.intelligenceLink).toBeNull();
  expect(web.openDailyBriefing).toHaveBeenCalledWith({ issueId });
  await enter();
  auth.authGeneration++;
  await Vue.nextTick();
  expect(web.intelligenceLink).toBeNull();
  expect(wrapper.find('.cosmos-web-evidence').exists()).toBe(false);
  await enter();
  wrapper.vm.setScaleLogImmediate(13);
  await Vue.nextTick();
  expect(web.intelligenceLink).toBeNull();
});

it('localizes the empty panel in Chinese and keeps every evidence string bilingual', () => {
  wrapper = shallowMount(CosmosWebEvidence, {
    props: { entries: [], compact: true },
    global: { config: { globalProperties: { $t: (key) => zhCN[key] || key } } },
  });
  expect(wrapper.get('[role=status]').text()).toBe(zhCN['cosmos.evidence.empty']);
  expect(wrapper.text()).toContain('AI 假设 · 未证实');
  const keys = (locale) => Object.keys(locale).filter((key) => key.startsWith('cosmos.evidence.')).sort();
  expect(keys(zhCN)).toEqual(keys(en));
});
