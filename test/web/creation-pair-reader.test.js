// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import CreationPairReader from '../../web/components/workbench/CreationPairReader.js';
import { readerAnchor, readerBlockIndex, readerFingerprint, readerHtml, resolveReaderAnchor } from '../../web/components/workbench/creation-pair-reader-document.js';
import { en, zhCN } from '../../web/i18n/creation-pair-reader.js';

const vendor = (name) => readFileSync(resolve(process.cwd(), 'web/vendor', name), 'utf8');
const context = {};
runInNewContext(vendor('marked.min.js'), context);
const Marked = context.marked.Marked;
const index = (...blocks) => readerBlockIndex(blocks.map(readerFingerprint));

let app, host;
afterEach(() => {
  app?.unmount();
  host?.remove();
  app = host = null;
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe('creation pair reader', () => {
  it('renders normal Markdown while suppressing raw HTML, media and navigation', () => {
    const el = document.createElement('article');
    el.innerHTML = readerHtml('# Heading\n\n**bold** and `code`\n\n![secret pixel](https://example.com/pixel)\n\n[unsafe](javascript:evil) https://example.com\n\n<iframe src="https://example.com/">frame</iframe>\n\n<script>alert(1)</script>\n\n```mermaid\nA-->B\n```', 'notes.md', Marked);
    expect(el.querySelector('h1').textContent).toBe('Heading');
    expect(el.querySelector('strong').textContent).toBe('bold');
    expect(el.querySelector('pre code').textContent).toContain('A-->B');
    expect(el.querySelector('img,a,iframe,script')).toBeNull();
    expect(el.textContent).toContain('<iframe src="https://example.com/">frame</iframe>');
    expect(el.textContent).toContain('secret pixel');
  });

  it('preserves literal plain text and provides safe parser fallback', () => {
    const el = document.createElement('article');
    el.innerHTML = readerHtml('# Literal\r\n<video> & more\r\n\r\nNext', 'notes.TXT', Marked);
    expect(el.children).toHaveLength(2);
    expect(el.firstElementChild.textContent).toBe('# Literal\n<video> & more');
    expect(readerHtml('<test>', 'notes.md', null)).toContain('&lt;test&gt;');
  });

  it('reattaches unchanged anchors after insertion but rejects changed or ambiguous blocks', () => {
    const original = index('First', 'Private paragraph', 'Third');
    const mark = readerAnchor('before', original, 1, 7);
    expect(JSON.stringify(mark)).not.toContain('Private paragraph');
    expect(resolveReaderAnchor(mark, 'before', original)).toBe(1);
    expect(resolveReaderAnchor(mark, 'after', index('Inserted', 'First', 'Private paragraph', 'Third'))).toBe(2);
    expect(resolveReaderAnchor(mark, 'after', index('First', 'Replaced', 'Third'))).toBe(-1);
    expect(resolveReaderAnchor(mark, 'after', index('First', 'Private paragraph', 'Private paragraph', 'Third'))).toBe(-1);
    expect(resolveReaderAnchor(mark, 'after', index('Different', 'Private paragraph', 'New'))).toBe(-1);
    const duplicate = index('Same', 'Same', 'Third');
    expect(resolveReaderAnchor(readerAnchor('before', duplicate, 1, null), 'after', index('Same', 'Third'))).toBe(-1);
  });

  it('mounts with translated controls, persists preferences, and restores or invalidates marks', async () => {
    const Vue = new Function(`${vendor('vue.global.prod.js')}; return Vue;`)();
    vi.stubGlobal('Vue', Vue);
    vi.stubGlobal('marked', context.marked);
    const text = Vue.ref('# Chapter\n\nOriginal prose\n\nLast paragraph');
    const onCompare = vi.fn(), onEdit = vi.fn();
    host = document.createElement('div');
    document.body.append(host);
    function mount() {
      app = Vue.createApp({
        render: () => Vue.h(CreationPairReader, { text: text.value, name: 'chapter.md', resumeKey: 'unit', settingsKey: 'unit', canCompare: true, compareFiles: onCompare, onEdit }),
      });
      app.config.globalProperties.$t = (key) => en[key.split('.')[1]];
      app.mount(host);
      return Vue.nextTick();
    }
    expect(Object.keys(zhCN)).toEqual(Object.keys(en));
    await mount();
    expect(host.querySelector('article h1').textContent).toBe('Chapter');
    host.querySelector('.pair-reader-find').click();
    await Vue.nextTick();
    const find = host.querySelector('input[type="search"]');
    find.value = 'PROSE';
    find.dispatchEvent(new Event('input'));
    await Vue.nextTick();
    find.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    await Vue.nextTick();
    expect(host.querySelector('.pair-reader-results').textContent).toBe('1/1');
    host.querySelector('.pair-reader-find').click();
    host.querySelector('[data-panel="toc"]').click();
    await Vue.nextTick();
    expect(host.querySelector('.pair-reader-toc button').textContent).toBe('Chapter');
    host.querySelector('[data-panel="appearance"]').click();
    await Vue.nextTick();
    const size = host.querySelector('.pair-reader-appearance select');
    size.value = '20'; size.dispatchEvent(new Event('change'));
    await Vue.nextTick();
    expect(host.querySelector('article').style.getPropertyValue('--pair-reader-size')).toBe('20px');
    host.querySelector('[data-panel="compare"]').click();
    await Vue.nextTick();
    host.querySelector('.pair-reader-comparison button:last-child').click();
    expect(onCompare).toHaveBeenCalledWith('reverse', expect.anything());
    host.querySelector('.pair-reader-toolbar button:last-child').click();
    expect(onEdit).toHaveBeenCalledWith();
    host.querySelector('.pair-reader-mark').click();
    await Vue.nextTick();
    expect(host.querySelector('.pair-reader-return')).not.toBeNull();
    app.unmount();
    await mount();
    expect(host.querySelector('.pair-reader-return')).not.toBeNull();
    expect(host.querySelector('article').style.getPropertyValue('--pair-reader-size')).toBe('20px');
    text.value = '# Unrelated\n\nAnother paragraph';
    await Vue.nextTick();
    expect(host.querySelector('.pair-reader-return')).toBeNull();
    expect(host.querySelector('.pair-reader-progress [role="status"]').textContent).toBe(en.staleMark);
  });
});
