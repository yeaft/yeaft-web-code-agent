import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { comparisonReferences, pairSource, stagePairQuote } from '../../web/components/workbench/canvas-pair-ai.js';
import { addCanvasContextRef, clearAllCanvasContextRefs, formatCanvasContextPrefix, getCanvasContextRefs,
  MAX_CANVAS_REFS, removeCanvasContextRef } from '../../web/utils/canvas-context.js';
import { useInlineWorkflow } from '../../web/utils/inline-workflow.js';
import { en, zhCN } from '../../web/i18n/creation-pair-ai.js';

const { generate } = vi.hoisted(() => ({ generate: vi.fn(async () => 'new passage') }));
vi.mock('../../web/utils/inline-generation.js', () => ({ writingGenerator: () => ({ generate }) }));
vi.mock('../../web/utils/inline-state.js', () => ({
  writingRecord: (_store, _props, _filePath, state) => ({ state, load: async () => {}, verify: async () => {} }),
}));

const route = 'yeaft:agent:session';
const source = { path: '/workspace/sources/base.md', relPath: 'sources/base.md', text: '  excerpt\n' };
const draft = { path: 'docs/current.md', text: 'Unsaved draft\r\n@someone' };
const allowed = { valid: () => true };

afterEach(() => {
  clearAllCanvasContextRefs();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('paired composer attachments', () => {
  it('accepts only the active authorized source path and pair, and preserves the literal excerpt', () => {
    expect(pairSource({ ...source, path: '/other/base.md' }, [source], draft.path)).toBeNull();
    expect(pairSource(source, [source], source.path)).toBeNull();
    expect(pairSource({ ...source, text: ' \n' }, [source], draft.path)).toBeNull();
    expect(stagePairQuote(route, pairSource(source, [source], draft.path), allowed).ref.snippet).toBe(source.text);
    expect(getCanvasContextRefs('yeaft:other:session')).toEqual([]);
  });

  it('fails closed when the chapter changes and does not serialize a source path', () => {
    let attached = true;
    const guard = { valid: () => attached };
    const { ref } = stagePairQuote(route, source, guard);
    const refs = getCanvasContextRefs(route);
    expect(formatCanvasContextPrefix(refs)).toContain('excerpt');
    expect(formatCanvasContextPrefix(refs)).not.toContain(source.path);
    attached = false;
    expect(formatCanvasContextPrefix(refs)).toBe('');
    expect(stagePairQuote(route, source, guard).ok).toBe(false);
    removeCanvasContextRef(route, ref.id);
    expect(refs).toHaveLength(0);
  });

  it('rejects oversized excerpts without evicting existing references', () => {
    expect(stagePairQuote(route, { ...source, text: 'a'.repeat(801) }, allowed).reason).toBe('quoteLimit');
    for (let i = 0; i < MAX_CANVAS_REFS; i++) addCanvasContextRef(route, { filePath: '/existing/' + i });
    const before = getCanvasContextRefs(route).slice();
    expect(stagePairQuote(route, source, allowed).reason).toBe('refsFull');
    expect(getCanvasContextRefs(route)).toEqual(before);
  });

  it('transports the entire reference in order, never splitting a multibyte character', () => {
    const text = 'x'.repeat(8191) + '🌱' + '雪'.repeat(8191);
    const refs = comparisonReferences(text);
    expect(refs.map(r => r.text).join('')).toBe(text);
    expect(refs.every(r => r.text.isWellFormed() && Buffer.byteLength(r.text) <= 8192)).toBe(true);
    expect(comparisonReferences(text + 'x')).toBeNull();
    const terminated = 'x'.repeat(8188) + '🌱\n';
    const chunks = comparisonReferences(terminated);
    expect(chunks.map(r => r.text).join('')).toBe(terminated);
    expect(chunks.every(r => r.text.trim() && Buffer.byteLength(r.text) <= 8192)).toBe(true);
  });

  it('has distinct prompts for all five modes in both locales', () => {
    for (const dictionary of [en, zhCN]) {
      const prompts = ['missing', 'drift', 'bridge', 'remaining', 'reverse'].map(mode => dictionary[`${mode}Prompt`]);
      expect(prompts.every(Boolean)).toBe(true);
      expect(new Set(prompts).size).toBe(5);
    }
  });
});

describe('paired inline quick edit', () => {
  beforeEach(() => {
    const ref = value => ({ value });
    vi.stubGlobal('Vue', { ref, shallowRef: ref, computed: fn => ({ get value() { return fn(); } }),
      watch: () => {}, toRef: (obj, key) => ({ get value() { return obj[key]; } }), onBeforeUnmount: () => {} });
    vi.stubGlobal('window', { addEventListener: () => {} });
  });

  async function setup() {
    let staged = source;
    const file = { content: 'original passage' };
    const claim = vi.fn(ref => {
      if (ref !== staged) return false;
      staged = null;
      return true;
    });
    const flow = useInlineWorkflow({ file, getPairReference: () => staged, claimPairReference: claim }, {}, vi.fn(), key => key);
    flow.libraryRef.value = { resolve: async () => ({ references: [], guidance: '' }) };
    await vi.waitFor(() => expect(flow.ready.value).toBe(true));
    const task = (textOnly = false) => ({ action: 'custom', mode: 'replace', status: 'pending', original: 'original',
      start: 0, end: 8, textOnly, versions: [] });
    return { flow, claim, task, file, clear: () => { staged = null; } };
  }

  it('sends the author-selected text only on the next opted-in quick edit, never on batch or text-only', async () => {
    const { flow, claim, task, file } = await setup();
    await flow.run(task());
    await flow.run(task(true), true, true);
    expect(claim).not.toHaveBeenCalled();
    await flow.run(task(), true, true);
    expect(claim).toHaveBeenCalledTimes(1);
    expect(generate.mock.lastCall[0].references).toMatchObject([{ source: source.relPath, text: source.text }]);
    await flow.run(task(), true, true);
    expect(generate.mock.lastCall[0].references).toEqual([]);
    expect(file.content).toBe('original passage');
  });

  it('never dispatches a staged excerpt removed while resolving context', async () => {
    const { flow, task, clear } = await setup();
    flow.libraryRef.value.resolve = async () => {
      clear();
      return { references: [], guidance: '' };
    };
    const edit = task();
    await flow.run(edit, true, true);
    expect(generate).not.toHaveBeenCalled();
    expect(edit.error).toBe('scopeChanged');
  });

  it('does not dispatch an excluded reference even if already staged', async () => {
    const { flow, task, claim } = await setup();
    flow.state.board.excluded.push(source.relPath);
    expect(flow.permitsPairReference(source.relPath)).toBe(false);
    await flow.run(task(), true, true);
    expect(generate).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
  });
});
