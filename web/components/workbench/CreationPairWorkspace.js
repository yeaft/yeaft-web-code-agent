import { readCreationResume, writeCreationResume } from '../../utils/creation-resume.js';
import PaneResizeHandle from '../PaneResizeHandle.js';
import CreationPairReader from './CreationPairReader.js';
import CreationPairTabs, { referenceType, tabType } from './CreationPairTabs.js';

const paths = value => Array.isArray(value) ? [...new Set(value.filter(p => typeof p === 'string'))] : [];
const fraction = value => Number.isFinite(value) ? Math.min(.8, Math.max(.2, value)) : .45;
function resume(key) {
  const saved = readCreationResume(key);
  return {
    tabs: paths(saved?.tabs), split: saved?.split === true, flipped: saved?.flipped === true,
    focus: saved?.focus === true, ratio: fraction(saved?.ratio), vertical: fraction(saved?.vertical),
    groups: (Array.isArray(saved?.groups) ? saved.groups : []).filter(g => typeof g?.writer === 'string')
      .map(g => ({ writer: g.writer, tabs: paths(g.tabs), active: typeof g.active === 'string' ? g.active : '' })),
  };
}

/** Exactly one editable canvas. The reader is a second projection of the same
 * draft store, never a second owner of saves, selections or AI jobs. */
export default {
  name: 'CreationPairWorkspace',
  components: { CreationPairTabs, CreationPairReader, PaneResizeHandle },
  props: {
    scope: String, files: Array, writer: Object, canvas: Object, visible: Boolean,
    getDraft: Function, isDirty: Function, generation: String,
  },
  emits: ['write', 'load', 'focus', 'read-path', 'pin'],
  template: `
    <div ref="shell" class="pair-shell" :class="{ 'pair-stacked': stacked, 'pane-split': stacked, 'pair-flipped': state.flipped,
      'pair-focused': state.focus, 'pair-visible': shown }" @keydown.esc="escape" @dragover="dragOver" @drop="drop"
      @dragleave="!$event.currentTarget.contains($event.relatedTarget) && (hint = '')" @dragend="hint = ''">
      <div class="creation-wb-doc-canvas" data-pane="write">
        <CreationPairTabs v-if="writer || writers.length" :files="writers" :active="writer?.relPath" :is-dirty="isDirty"
          @choose="write" @close="close($event, false)" @pick="pick('write')" @start="start" @open-other="menuFor">
          <button type="button" class="pair-icon pair-toggle" :aria-pressed="shown" :disabled="!writer"
            :aria-label="$t('pair.toggle')" :title="$t('pair.toggle')" @click="toggle">
            <svg viewBox="0 0 20 20"><rect x="2" y="3" width="16" height="14" rx="2"/><path d="M10 3v14"/></svg><span>{{ $t('pair.toggle') }}</span>
          </button>
          <button v-if="state.split || state.focus" type="button" class="pair-icon pair-focus" :aria-pressed="state.focus" :title="$t(state.focus ? 'pair.exit' : 'pair.focus')"
            :aria-label="$t(state.focus ? 'pair.exit' : 'pair.focus')" @click="toggleFocus">
            <svg viewBox="0 0 20 20"><path :d="state.focus ? 'M3 7h4V3m6 0v4h4m0 6h-4v4m-6 0v-4H3' : 'M3 7V3h4m6 0h4v4m0 6v4h-4m-6 0H3v-4'"/></svg>
          </button>
        </CreationPairTabs>
        <slot />
      </div>
      <PaneResizeHandle v-if="shown" :controls="paneId" :label="$t('pair.resize')" :pane="state.flipped ? 'previous' : 'next'"
        :horizontal="stacked" :min-size="minimum" :min-remaining="remaining" :default-size="Math.round(extent * .45)"
        :model-value="size" @update:model-value="resize" />
      <section v-if="shown" :id="paneId" class="pair-side" data-pane="read" :style="{ flexBasis: size + 'px' }" :aria-label="$t('pair.read')">
        <CreationPairTabs reader :files="readers" :active="current?.relPath" :is-dirty="isDirty" @choose="read" @close="close($event, true)"
          @pick="pick('read')" @start="start" @open-other="menuFor">
          <button type="button" class="pair-icon pair-flip" :title="$t('pair.flip')" :aria-label="$t('pair.flip')" @click="state.flipped = !state.flipped">
            <svg viewBox="0 0 20 20"><path d="M3 7h14l-4-4M17 13H3l4 4"/></svg>
          </button>
          <button v-if="current" type="button" class="pair-icon pair-refresh" :disabled="draft?.loading || current.path === writer.path"
            :title="$t('pair.refresh')" :aria-label="$t('pair.refresh')" @click="refresh"><svg viewBox="0 0 20 20"><path d="M17 8a7 7 0 1 0 0 5M17 3v5h-5"/></svg></button>
          <button type="button" class="pair-icon pair-hide" :title="$t('pair.hide')" :aria-label="$t('pair.hide')" @click="toggle">
            <svg viewBox="0 0 20 20"><path d="m5 5 10 10M5 15 15 5"/></svg>
          </button>
        </CreationPairTabs>
        <div v-if="current && failure" class="pair-message" role="alert">{{ failure }} <button type="button" class="btn-secondary" @click="refresh">{{ $t('common.retry') }}</button></div>
        <template v-else-if="current && draft?.loaded && typeof draft.content === 'string'">
          <div v-if="warning" class="pair-notice" role="status">{{ warning }}
            <button type="button" class="btn-ghost" @click="updated = false" v-if="updated">{{ $t('common.close') }}</button>
          </div>
          <CreationPairReader :key="viewKey" :text="draft.content" :name="current.name" :resume-key="viewKey" :settings-key="keyBase && keyBase + ':type'"
            :can-quote="canvas?.pairCanQuote && canSend" :can-use="canvas?.pairCanUse && canSend" :can-compare="canvas?.pairCanCompare && canSend"
            @quote="action('pairQuote', $event)" @use="action('pairUse', $event)" :compare-files="compareFiles" :writer-text="writer.content" @edit="edit" />
        </template>
        <div v-else-if="current" role="status" class="pair-message">{{ $t('files.loadingFile') }}</div>
        <div v-if="!current && picker !== 'read'" class="pair-message"><button type="button" class="btn-secondary" @click="pick('read')">{{ $t('pair.pick') }}</button>{{ $t('pair.drop') }}</div>
      </section>
      <div v-if="hint" class="pair-drop" :class="hint" :style="hintStyle">{{ $t(hint === 'read' ? 'pair.read' : hint === 'pin' ? 'pair.pin' : 'pair.open') }}</div>
      <div v-if="picker" class="pair-overlay" @mousedown.self="dismiss">
        <div class="pair-picker" role="dialog" :aria-label="$t(picker === 'read' ? 'pair.pick' : 'pair.open')">
          <div><strong>{{ $t(picker === 'read' ? 'pair.pick' : 'pair.open') }}</strong><button class="btn-ghost" type="button" @click="dismiss">{{ $t('common.close') }}</button></div>
          <input ref="search" type="search" v-model="query" :placeholder="$t('pair.search')" :aria-label="$t('pair.search')" @keydown.enter.prevent="choose(matches[0])" />
          <div class="pair-options"><button type="button" v-for="file in matches" :key="file.path" @click="choose(file)" :title="file.relPath">{{ file.relPath }}</button>
            <p v-if="!matches.length">{{ $t('pair.empty') }}</p></div>
          <small v-if="picker === 'read'">{{ $t('pair.drop') }}</small>
        </div>
      </div>
      <div v-if="menu" ref="menuEl" class="pair-menu" :style="menu.style" @click="menu = null">
        <button type="button" v-if="writer" @click="read(menu.file)">{{ $t('pair.read') }}</button>
        <button type="button" @click="write(menu.file)">{{ $t('pair.open') }}</button>
        <button type="button" v-if="canvas?.desk?.ready" @click="$emit('pin', menu.file.relPath)">{{ $t('pair.pin') }}</button>
      </div>
    </div>`,
  setup(props, { emit }) {
    const shell = Vue.ref(), search = Vue.ref(), menuEl = Vue.ref();
    const paneId = `creation-reader-${Vue.getCurrentInstance().uid}`;
    const t = Vue.getCurrentInstance().proxy.$t;
    const keyBase = props.scope && props.scope + ':pair';
    const state = Vue.reactive(resume(keyBase));
    const menu = Vue.ref(null), picker = Vue.ref(''), query = Vue.ref(''), hint = Vue.ref('');
    const width = Vue.ref(0), height = Vue.ref(0), updated = Vue.ref(false);
    const inventory = Vue.computed(() => new Map(props.files.map(file => [file.relPath, file])));
    const resolve = names => names.map(p => inventory.value.get(p)).filter(Boolean);
    const active = Vue.computed(() => props.writer?.relPath || '');
    const writers = Vue.computed(() => resolve(state.tabs));
    const group = Vue.computed(() => state.groups.find(g => g.writer === active.value));
    const readers = Vue.computed(() => resolve(group.value?.tabs || []));
    const current = Vue.computed(() => readers.value.find(f => f.relPath === group.value?.active) || readers.value[0]);
    const shown = Vue.computed(() => Boolean(props.visible && active.value && state.split && !props.canvas?.pairToolsOpen));
    const draft = Vue.computed(() => current.value && props.getDraft(current.value.path));
    const canSend = Vue.computed(() => current.value?.path !== props.writer?.path && !draft.value?.loading && !draft.value?.diskChangedOnDisk && !draft.value?.diskChangedToBinary);
    const failure = Vue.computed(() => draft.value?.loadError || (draft.value?.isBinary ? t('files.binaryFile') : ''));
    const warning = Vue.computed(() => draft.value?.diskChangedOnDisk || draft.value?.diskChangedToBinary ? t('pair.conflict')
      : draft.value?.isDirty ? t('pair.live') : updated.value ? t('pair.updated') : '');
    const viewKey = Vue.computed(() => keyBase && keyBase + ':' + JSON.stringify([active.value, current.value?.relPath]));
    const stacked = Vue.computed(() => width.value < 720);
    const extent = Vue.computed(() => Math.max(1, stacked.value ? height.value - 12 : width.value));
    const minimum = Vue.computed(() => stacked.value ? Math.min(180, Math.floor(extent.value / 2)) : 300);
    const remaining = Vue.computed(() => stacked.value ? Math.min(240, Math.ceil(extent.value / 2)) : 360);
    const size = Vue.computed(() => Math.max(minimum.value, Math.min(extent.value - remaining.value,
      Math.round(extent.value * (stacked.value ? state.vertical : state.ratio)))));
    function resize(px) { state[stacked.value ? 'vertical' : 'ratio'] = fraction(px / extent.value); }
    function dismiss() { picker.value = ''; menu.value = null; }
    function escape(event) {
      if (event.defaultPrevented) return;
      if (picker.value || menu.value) dismiss();
      else if (state.focus) state.focus = false;
      else return;
      event.preventDefault();
    }
    function pick(which) {
      query.value = '';
      picker.value = which;
      Vue.nextTick(() => search.value?.focus());
    }
    function menuFor(event, node) {
      const file = inventory.value.get(node.relPath);
      if (!file || node.type === 'folder') return;
      event.preventDefault();
      dismiss();
      const rect = shell.value.getBoundingClientRect();
      menu.value = { file, style: { left: Math.max(0, Math.min(rect.width - 218, event.clientX - rect.left)) + 'px',
        top: Math.max(0, Math.min(rect.height - 135, event.clientY - rect.top)) + 'px' } };
      Vue.nextTick(() => menuEl.value?.querySelector('button')?.focus());
    }
    const matches = Vue.computed(() => {
      const needle = query.value.trim().toLowerCase();
      const sameName = props.files.filter(f => f.name === props.writer?.name && f.path !== props.writer.path);
      const recent = [...state.groups].reverse().flatMap(g => g.tabs);
      const ordered = new Set([...sameName, ...resolve(recent), ...writers.value, ...props.files]);
      return [...ordered].filter(f => f.relPath.toLowerCase().includes(needle));
    });
    function choose(file) {
      if (!file) return;
      if (picker.value === 'read') read(file);
      else write(file);
    }
    function write(file) { dismiss(); emit('write', file); }
    function edit() {
      const target = current.value;
      const chapter = inventory.value.get(active.value);
      write(target);
      Vue.nextTick(() => {
        if (props.writer?.path !== target.path) return;
        props.canvas?.setDocMode?.('edit');
        // Keep the chapter in view without replacing a pairing the author already chose.
        if (chapter && chapter !== target && !current.value) read(chapter);
      });
    }
    function read(file) {
      dismiss();
      if (!active.value) return write(file);
      props.canvas?.collapsePairTools();
      state.split = true;
      if (!group.value) state.groups.push({ writer: active.value, tabs: [], active: '' });
      if (!group.value.tabs.includes(file.relPath)) group.value.tabs.push(file.relPath);
      group.value.active = file.relPath;
    }
    function toggleFocus() {
      if (!state.focus) props.canvas?.collapsePairTools();
      state.focus = !state.focus;
    }
    function toggle() {
      dismiss();
      if (shown.value) state.split = false;
      else {
        props.canvas?.collapsePairTools();
        state.split = true;
        if (!current.value) pick('read');
      }
    }
    function close(file, reader) {
      if (!reader && props.isDirty(file.path)) return;
      if (!reader && writers.value.length === 1) state.focus = false;
      const list = reader ? readers.value : writers.value;
      const index = list.indexOf(file);
      const next = list[index + 1] || list[index - 1];
      if (reader) {
        group.value.tabs = group.value.tabs.filter(p => p !== file.relPath);
        if (group.value.active === file.relPath) group.value.active = next?.relPath || '';
      } else {
        state.tabs = state.tabs.filter(p => p !== file.relPath);
        if (file.relPath === active.value) write(next);
      }
    }
    function compareFiles(mode, signal) {
      if (!props.visible || !shown.value || !canSend.value || failure.value || !props.canvas?.pairCanCompare) return;
      const { path, relPath } = current.value;
      return props.canvas.pairCompare({ path, relPath, text: draft.value.content, mode }, signal);
    }
    function action(method, text) {
      const file = current.value;
      if (!props.visible || !shown.value || !file || !text || !canSend.value || failure.value) return;
      if (method !== 'pairUse') state.focus = false;
      props.canvas?.[method]({ path: file.path, relPath: file.relPath, text });
    }
    function refresh() {
      if (props.visible && shown.value && current.value && current.value.path !== props.writer.path) emit('load', current.value);
    }
    Vue.watch(active, path => {
      dismiss();
      if (path && !state.tabs.includes(path)) state.tabs.push(path);
      if (!path && !state.tabs.length) state.focus = false;
    }, { immediate: true });
    Vue.watch([shown, current, () => props.visible, active], () => {
      updated.value = false;
      emit('read-path', shown.value ? current.value?.path || '' : '');
      refresh();
    }, { immediate: true });
    Vue.watch([viewKey, () => draft.value?.baseContentHash], ([key, hash], [prevKey, prev]) => {
      if (key === prevKey && prev && hash && hash !== prev && current.value?.path !== props.writer?.path) updated.value = true;
    });
    Vue.watch(state, () => writeCreationResume(keyBase, state));
    Vue.watch(() => state.focus && Boolean(active.value), value => emit('focus', value), { immediate: true });
    Vue.watch(() => props.visible, visible => { if (!visible) dismiss(); });

    function start(event, file) {
      event.dataTransfer.effectAllowed = 'copyMove';
      event.dataTransfer.setData(tabType, JSON.stringify([paneId, file.relPath]));
    }
    function destination(event) {
      if (event.target.closest('.writing-rail')) return 'pin';
      if (!active.value || event.target.closest('.pair-write-tabs')) return 'write';
      if (shown.value) return event.target.closest('[data-pane]')?.dataset.pane || 'read';
      const rect = shell.value.getBoundingClientRect();
      const after = stacked.value ? event.clientY > rect.top + rect.height / 2 : event.clientX > rect.left + rect.width / 2;
      return after !== state.flipped ? 'read' : 'write';
    }
    const hintStyle = Vue.computed(() => {
      if (hint.value === 'pin') return {};
      const after = (hint.value === 'read') !== state.flipped;
      const length = shown.value ? (hint.value === 'read' ? size.value : extent.value - size.value) : extent.value / 2;
      return stacked.value ? { height: length + 'px', [after ? 'bottom' : 'top']: 0 } : { width: length + 'px', [after ? 'right' : 'left']: 0 };
    });
    function dragOver(event) {
      if (![tabType, referenceType].some(type => event.dataTransfer?.types.includes(type))) return;
      event.preventDefault();
      hint.value = destination(event);
    }
    function drop(event) {
      hint.value = '';
      const tab = event.dataTransfer?.getData(tabType);
      const raw = tab || event.dataTransfer?.getData(referenceType);
      if (!raw) return;
      event.preventDefault();
      let data;
      try { data = JSON.parse(raw); } catch { return; }
      if (!Array.isArray(data) || data[0] !== (tab ? paneId : props.generation)) return;
      const file = inventory.value.get(data[1]);
      if (!file) return;
      const dest = destination(event);
      if (dest === 'pin') return emit('pin', file.relPath);
      if (!active.value) return write(file);
      const reader = dest === 'read';
      const tabElement = event.target.closest('[data-tab]');
      const before = tabElement?.dataset.tab;
      const after = tabElement && event.clientX > tabElement.getBoundingClientRect().left + tabElement.offsetWidth / 2;
      if (reader) read(file);
      else write(file);
      const list = reader ? group.value.tabs : state.tabs;
      if (before && before !== file.relPath && list.includes(before)) {
        if (list.includes(file.relPath)) list.splice(list.indexOf(file.relPath), 1);
        list.splice(list.indexOf(before) + Number(after), 0, file.relPath);
      }
    }
    let observer;
    const onFocus = () => { if (shell.value?.getClientRects().length && !draft.value?.isDirty) refresh(); };
    const outside = event => { if (menu.value && !menuEl.value?.contains(event.target)) menu.value = null; };
    Vue.onMounted(() => {
      if (typeof ResizeObserver !== 'undefined') {
        observer = new ResizeObserver(([entry]) => {
          if (!entry?.contentRect.width) return;
          width.value = entry.contentRect.width;
          height.value = entry.contentRect.height;
        });
        observer.observe(shell.value);
      }
      document.addEventListener('pointerdown', outside);
      window.addEventListener('focus', onFocus);
    });
    Vue.onBeforeUnmount(() => {
      observer?.disconnect();
      document.removeEventListener('pointerdown', outside);
      window.removeEventListener('focus', onFocus);
      emit('focus', false);
    });
    return { shell, menuEl, search, paneId, state, keyBase, active, writers, readers, current, draft, canSend, failure, warning, updated,
      viewKey, shown, stacked, size, minimum, remaining, extent, resize, picker, query, matches, pick, choose, dismiss, escape,
      menu, menuFor, read, write, close, toggle, toggleFocus, edit, refresh, action, compareFiles, start, dragOver, drop, hint, hintStyle };
  },
};
