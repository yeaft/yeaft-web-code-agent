import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pairSource, stagePairQuote } from '../../web/components/workbench/canvas-pair-ai.js';
import { addCanvasContextRef, clearAllCanvasContextRefs, formatCanvasContextPrefix, getCanvasContextRefs,
  MAX_CANVAS_REFS, removeCanvasContextRef, stageCanvasComparison } from '../../web/utils/canvas-context.js';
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
const comparison = (task = en.missingPrompt, reference = source) => ({
  filePath: '/workspace/docs/current.md', fileName: 'Compare draft', task, draft,
  reference: { path: reference.relPath, text: reference.text },
});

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
    expect(stagePairQuote(route, pairSource(source, [source], draft.path)).ref.snippet).toBe(source.text);
    expect(getCanvasContextRefs('yeaft:other:session')).toEqual([]);
  });

  it('stores a single removable comparison with distinct literal snapshots and a selected task', () => {
    const text = '@literal\rline\u2028new “quote”';
    const input = comparison(en.reversePrompt, { ...source, text });
    const { ok, ref } = stageCanvasComparison(route, input);
    expect(ok).toBe(true);
    expect(stageCanvasComparison(route, input).ref.id).toBe(ref.id);
    const prefix = formatCanvasContextPrefix(getCanvasContextRefs(route));
    expect(prefix).toContain(en.reversePrompt);
    expect(prefix).not.toContain('@');
    expect(JSON.parse(prefix.split('\n').at(-1).slice(2))).toEqual({ draft, reference: { path: source.relPath, text } });
    removeCanvasContextRef(route, ref.id);
    expect(formatCanvasContextPrefix(getCanvasContextRefs(route))).toBe('');
  });

  it('rejects oversized UTF-8 snapshots and does not evict existing references', () => {
    expect(stagePairQuote(route, { ...source, text: 'a'.repeat(801) }).reason).toBe('quoteLimit');
    expect(stageCanvasComparison(route, comparison(en.missingPrompt, { ...source, text: '甲'.repeat(17000) })).reason).toBe('compareLimit');
    for (let i = 0; i < MAX_CANVAS_REFS; i++) addCanvasContextRef(route, { filePath: `/existing/${i}` });
    const before = getCanvasContextRefs(route).slice();
    expect(stageCanvasComparison(route, comparison()).reason).toBe('refsFull');
    expect(stagePairQuote(route, source).reason).toBe('refsFull');
    expect(getCanvasContextRefs(route)).toEqual(before);
  });

  it('budgets all pending comparisons together without charging duplicates or removed chips', () => {
    const large = { ...source, text: '甲'.repeat(9000) };
    const first = stageCanvasComparison(route, comparison(en.missingPrompt, large));
    expect(first.ok).toBe(true);
    expect(stageCanvasComparison(route, comparison(en.missingPrompt, large)).ref.id).toBe(first.ref.id);
    expect(stageCanvasComparison(route, comparison(en.driftPrompt, large)).reason).toBe('compareLimit');
    removeCanvasContextRef(route, first.ref.id);
    expect(stageCanvasComparison(route, comparison(en.driftPrompt, large)).ok).toBe(true);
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
