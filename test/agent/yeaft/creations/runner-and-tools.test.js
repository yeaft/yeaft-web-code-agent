import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildCreationToolRegistry, createCreationService } from '../../../../agent/yeaft/creations/index.js';

let dir;
let service;
let events;
const setup = engineFactory => (service = createCreationService({ yeaftDir: dir, bootId: 'test-boot', engineFactory,
  emitEvent: event => events.push(event), mediaUrlFor: (id, kind, mediaId) => `/mock/${id}/${kind}/${mediaId}` }));
const tool = async (registry, name, input) => JSON.parse(await registry.execute(`creation_${name}`, input));
const terminal = { type: 'turn_end', stopReason: 'end_turn', terminal: true };
const req = (op, payload) => service.request({ op, payload });
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'yeaft-creation-runner-')); events = []; });
afterEach(async () => { await service?.close(); rmSync(dir, { recursive: true, force: true }); });

it('exposes only scoped Creation tools, preserves reviewed work, and validates asset bytes', async () => {
  const { store } = setup();
  store.createCreation({ id: 'book' });
  store.createCreation({ id: 'other' });
  const [source] = store.addSources('book', { textSources: ['Comet notes'] });
  const [foreign] = store.addSources('other', { textSources: ['Foreign'] });
  store.upsertCanon('book', { id: 'fixed', title: 'Comet', lockedByUser: true });
  const registry = buildCreationToolRegistry({ store, creationId: 'book', emitEvent: event => events.push(event), mediaUrlFor: (id, kind, mediaId) => `/${id}/${kind}/${mediaId}` });
  expect(registry.names).toHaveLength(10);
  expect(registry.names.every(name => name.startsWith('creation_'))).toBe(true);
  expect(await tool(registry, 'read_source', { sourceId: source.id })).toMatchObject({ chunks: [{ text: 'Comet notes' }] });
  await expect(tool(registry, 'read_source', { sourceId: foreign.id, creationId: 'other' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect(await tool(registry, 'search_sources', { query: 'comet' })).toMatchObject([{ sourceId: source.id }]);
  expect(await tool(registry, 'read_canon', { canonId: 'fixed' })).toMatchObject({ lockedByUser: true });
  expect(await tool(registry, 'propose_canon_patch', { canonId: 'fixed', contentMd: 'Change', autoApplyUnlocked: true })).toMatchObject({ proposal: { status: 'pending', type: 'canon_patch' } });
  expect(store.getCanon('book', 'fixed').contentMd).toBe('');
  expect(await tool(registry, 'propose_canon_patch', { title: 'Brand new', autoApplyUnlocked: true })).toMatchObject({ canon: { lockedByUser: false } });
  await tool(registry, 'upsert_outlines', { nodes: [{ id: 'volume', type: 'folder', title: 'Volume' },
    { id: 'unit', parentId: 'volume', outlineMd: 'Introduction' }, { id: 'edited', parentId: 'volume' }] });
  expect(await tool(registry, 'list_structure', {})).toMatchObject([{ id: 'volume', children: [{ id: 'unit' }, { id: 'edited' }] }]);
  expect(await tool(registry, 'write_unit', { nodeId: 'unit', content: 'First\nSecond' })).toMatchObject({ node: { status: 'draft', userEdited: false } });
  await tool(registry, 'upsert_outlines', { nodes: [{ id: 'unit', outlineMd: 'Revised outline', content: 'Must not overwrite' }] });
  expect(store.getNode('book', 'unit')).toMatchObject({ content: 'First\nSecond', outlineMd: 'Revised outline' });
  await tool(registry, 'update_unit_summary', { nodeId: 'unit', summaryMd: 'Continuity stored' });
  store.updateNode('book', 'unit', { status: 'final' });
  store.updateNode('book', 'edited', { content: 'User prose' });
  expect(await tool(registry, 'write_unit', { nodeId: 'unit', content: 'First\nThird' })).toMatchObject({ proposal: { status: 'pending', diffStats: { addedLines: 1, removedLines: 1 } } });
  expect(await tool(registry, 'write_unit', { nodeId: 'edited', content: 'AI prose' })).toMatchObject({ proposal: { nodeId: 'edited' } });
  expect(await tool(registry, 'propose_unit_edit', { nodeId: 'unit', proposedContent: 'Replacement', summary: 'Edit', anchor: { quote: 'First' } })).toMatchObject({ proposal: { baseRevId: store.getNode('book', 'unit').currentRevId, anchor: { quote: 'First' }, summary: 'Edit' } });
  expect(store.getNode('book', 'unit')).toMatchObject({ content: 'First\nSecond', summaryMd: 'Continuity stored' });
  const { asset } = await tool(registry, 'save_asset', { ext: 'svg', content: '<svg xmlns="http://www.w3.org/2000/svg"></svg>' });
  expect(asset.url).toBe(`/book/asset/${asset.id}`);
  expect(store.readMediaRange('book', 'asset', asset.id, 0, 3).bytes.toString()).toBe('<svg');
  await expect(tool(registry, 'save_asset', { ext: 'png', base64: 'Zm9v' })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  expect(events.map(event => event.type)).toEqual(expect.arrayContaining(['proposal_created', 'node_content_updated', 'asset_saved']));
});

it('runs ordered chapters, checkpoints, resumes, preserves committed drafts on failure, and cancels safely', async () => {
  const order = [];
  let failedOnce = false;
  let block = false;
  let inFlight;
  let signal;
  let oldTools;
  setup(({ toolRegistry }) => ({ async *query(params) {
    const nodeId = /Draft the full unit (\w+)/.exec(params.prompt)[1];
    order.push(nodeId);
    yield { type: 'text_delta', text: 'Drafting' };
    await tool(toolRegistry, 'write_unit', { nodeId, content: `Complete prose for ${nodeId}` });
    await tool(toolRegistry, 'update_unit_summary', { nodeId, summaryMd: `Summary ${nodeId}` });
    if (nodeId === 'b' && !failedOnce) { failedOnce = true; yield { type: 'error', error: new Error('provider disconnected') }; return; }
    if (nodeId === 'c' && block) {
      signal = params.signal;
      oldTools = toolRegistry;
      inFlight();
      await new Promise(() => {});
    }
    yield terminal;
  } }));
  req('create_creation', { id: 'book' });
  for (const id of ['a', 'b', 'c']) service.store.createNode('book', { id });
  const { run } = req('start_batch_run', { creationId: 'book', nodeIds: ['a', 'b', 'c'], checkpointEvery: 1 });
  const control = action => req('control_run', { creationId: 'book', runId: run.id, action }).run;
  const current = () => service.store.getRun('book', run.id);
  const wait = () => service.runner.waitForRun(run.id);
  await wait();
  expect(current()).toMatchObject({ status: 'paused', reason: 'checkpoint', completedNodeIds: ['a'] });
  expect(service.store.getNode('book', 'a').summaryMd).toBe('Summary a');
  const revA = service.store.getNode('book', 'a').currentRevId;
  expect(control('resume').leaseEpoch).toBe(2);
  await wait();
  expect(current()).toMatchObject({ status: 'paused', reason: 'unit_failed', failedNodeId: 'b', completedNodeIds: ['a'] });
  expect(service.store.getNode('book', 'b').content).toBe('');
  control('resume');
  await wait();
  expect(current()).toMatchObject({ status: 'paused', completedNodeIds: ['a', 'b'] });
  const reached = new Promise(resolve => { inFlight = resolve; });
  block = true;
  control('resume');
  await reached;
  expect(control('cancel').status).toBe('cancelled');
  await wait();
  expect(signal.aborted).toBe(true);
  await expect(tool(oldTools, 'write_unit', { nodeId: 'c', content: 'late' })).rejects.toBeDefined();
  expect(service.store.getNode('book', 'a').currentRevId).toBe(revA);
  expect(service.store.getNode('book', 'c').content).toBe('');
  expect(order).toEqual(['a', 'b', 'b', 'c']);
  expect(events.filter(event => event.type === 'node_content_updated').map(event => event.nodeId)).toEqual(['a', 'b']);
  expect(events.some(event => event.type === 'node_content_delta')).toBe(true);
});

it('atomically persists partial cancelled turns and emits exactly one matching terminal message', async () => {
  let arrived;
  const streamed = new Promise(resolve => { arrived = resolve; });
  setup(() => ({ async *query() {
    yield { type: 'text_delta', text: 'Partial prose' };
    arrived();
    await new Promise(() => {});
  } }));
  req('create_creation', { id: 'book' });
  const { run, thread } = req('send_message', { creationId: 'book', text: 'Draft a scene' });
  const control = action => req('control_run', { creationId: 'book', runId: run.id, action });
  await streamed;
  for (const action of ['pause', 'resume']) expect(() => control(action)).toThrow(expect.objectContaining({ code: 'INVALID_STATE' }));
  expect(control('cancel').run).toMatchObject({ status: 'cancelled', reason: 'user_cancelled' });
  const persisted = req('get_thread', { creationId: 'book', threadId: thread.id }).messages.at(-1);
  expect(persisted).toMatchObject({ id: run.assistantMessageId, role: 'assistant', status: 'cancelled', text: 'Partial prose', content: 'Partial prose', runId: run.id });
  expect(events.slice(-2)).toMatchObject([{ type: 'thread_message_complete', message: persisted }, { type: 'run_updated', run: { status: 'cancelled' } }]);
  await service.runner.waitForRun(run.id);
  control('cancel');
  expect(events.filter(e => e.type === 'thread_message_complete' && e.message.id === run.assistantMessageId)).toHaveLength(1);
});
