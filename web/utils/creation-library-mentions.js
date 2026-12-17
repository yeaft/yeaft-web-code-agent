import { creationLibraryContextRef, MAX_CANVAS_REFS } from './canvas-context.js';

// A mounted Creation owns the catalogue and resolution rules for its route.
// More than one owner is ambiguous; do not pick another panel's manuscript.
let sources;
const composers = new WeakMap();
export function attachCreationExcerpt(routeKey, item) {
  const catalogue = getCreationLibrary(routeKey);
  const targets = catalogue && composers.get(catalogue);
  if (targets?.size !== 1) return false;
  return targets.values().next().value(item);
}
const registry = () => sources ??= Vue.shallowReactive(new Map());

export function registerCreationLibrary(routeKey, source) {
  const map = registry();
  map.set(routeKey, [...(map.get(routeKey) || []), source]);
  return () => {
    const remaining = (map.get(routeKey) || []).filter(item => item !== source);
    if (remaining.length) map.set(routeKey, remaining);
    else map.delete(routeKey);
  };
}

export function getCreationLibrary(routeKey) {
  const matches = routeKey && registry().get(routeKey);
  return matches?.length === 1 ? matches[0] : null;
}

/** Find the @query at the caret, not inside an address or another word. */
function creationLibraryMention(text, caret) {
  if (!Number.isInteger(caret) || /[^\s]/u.test(text[caret] || ' ')) return null;
  const match = /(?:^|\s)@([^@\s]*)$/u.exec(text.slice(0, caret));
  return match ? { start: caret - match[1].length - 1, end: caret, query: match[1] } : null;
}

function filterCreationLibrary(items, query, selectedIds) {
  const fold = text => text.normalize('NFKC').trim().toLowerCase();
  const needle = fold(query);
  return items.filter(item => !selectedIds.has(item.id)
    && [item.label, ...(item.aliases || [])].some(name => typeof name === 'string' && fold(name).includes(needle)))
    .slice(0, 12);
}

/** Keep excerpts and in-flight picks local to the current composer identity. */
export function useCreationLibraryPicker({ source, inputRef, inputText, inputElementId, disabled, scope }) {
  const refs = Vue.ref([]);
  const libraryPopup = Vue.ref(null);
  const librarySearchRef = Vue.ref(null);
  const libraryIndex = Vue.ref(0);
  const libraryStatus = Vue.ref('');
  const libraryListId = `${inputElementId}-library`;
  let request = 0;
  const setPopup = popup => {
    request++;
    libraryIndex.value = 0;
    libraryStatus.value = '';
    libraryPopup.value = popup;
  };
  const close = () => setPopup(null);
  const reset = () => {
    close();
    refs.value = [];
  };
  Vue.watch([source, ...scope], reset, { flush: 'sync' });
  // The desk button and the @ picker share the same per-composer lifetime.
  // Never leave plaintext in the longer-lived, route-only canvas bucket.
  Vue.watch(source, (catalogue, _, cleanup) => {
    if (!catalogue) return;
    const listeners = composers.get(catalogue) || new Set();
    const attach = item => {
      if (disabled() || source.value !== catalogue) return false;
      const ref = creationLibraryContextRef(item);
      if (!ref) return false;
      const other = refs.value.filter(row => row.libraryId !== ref.libraryId);
      if (other.length >= MAX_CANVAS_REFS) return false;
      refs.value = [...other, ref];
      return true;
    };
    listeners.add(attach);
    composers.set(catalogue, listeners);
    cleanup(() => listeners.delete(attach));
  }, { immediate: true, flush: 'sync' });
  Vue.watch(disabled, close, { flush: 'sync' });
  Vue.onBeforeUnmount(reset);
  Vue.onDeactivated(reset);

  const libraryItems = Vue.computed(() => libraryPopup.value && source.value
    ? filterCreationLibrary(source.value.candidates, libraryPopup.value.query, new Set(refs.value.map(ref => ref.libraryId))) : []);
  const libraryActiveId = Vue.computed(() => libraryItems.value[libraryIndex.value]
    ? `${libraryListId}-${libraryIndex.value}` : null);
  const readMention = () => {
    const ta = inputRef.value;
    return ta && ta.selectionStart === ta.selectionEnd
      ? creationLibraryMention(inputText.value, ta.selectionStart) : null;
  };
  const updateMention = enabled => {
    const mention = enabled && source.value && !disabled() && readMention();
    setPopup(mention ? { mode: 'mention', ...mention } : null);
    return Boolean(mention);
  };
  const openSearch = () => {
    if (!source.value || disabled()) return;
    if (libraryPopup.value?.mode === 'search') return close();
    setPopup({ mode: 'search', query: '' });
    const token = request;
    Vue.nextTick(() => { if (request === token) librarySearchRef.value?.focus(); });
  };
  const updateLibrarySearch = query => setPopup({ mode: 'search', query });
  const selectLibraryItem = async item => {
    const catalogue = source.value;
    const popup = libraryPopup.value;
    if (!catalogue || !popup || !libraryItems.value.includes(item) || disabled()
      || libraryStatus.value === 'chatInput.library.loading') return;
    if (refs.value.length >= MAX_CANVAS_REFS) {
      libraryStatus.value = 'chatInput.library.limit';
      return;
    }
    const draft = inputText.value;
    const atCurrentToken = () => {
      const current = readMention();
      return draft === inputText.value && current?.start === popup.start && current?.end === popup.end;
    };
    if (popup.mode === 'mention' && !atCurrentToken()) return close();
    const token = ++request;
    libraryStatus.value = 'chatInput.library.loading';
    let ref;
    try {
      const result = await catalogue.resolve(item.id);
      if (!result?.blocked) ref = creationLibraryContextRef(result?.references?.find(row => row.id === item.id));
    } catch {
      // No fallback to the source file or unreviewed catalogue content.
    }
    if (token !== request || catalogue !== source.value) return;
    if (popup.mode === 'mention' && !atCurrentToken()) return close();
    if (!ref) {
      libraryStatus.value = 'chatInput.library.unavailable';
      return;
    }
    refs.value = [...refs.value, ref];
    close();
    const accepted = request;
    if (popup.mode === 'mention') inputText.value = draft.slice(0, popup.start) + draft.slice(popup.end);
    Vue.nextTick(() => {
      if (accepted !== request) return;
      const ta = inputRef.value;
      ta?.focus();
      if (popup.mode === 'mention') ta?.setSelectionRange(popup.start, popup.start);
    });
  };
  const handleLibraryKeydown = e => {
    if (!libraryPopup.value || e.isComposing || e.keyCode === 229) return false;
    if (e.key === 'Escape') {
      e.preventDefault();
      const restoreFocus = libraryPopup.value.mode === 'search';
      close();
      if (restoreFocus) inputRef.value?.focus();
      return true;
    }
    const items = libraryItems.value;
    if (items.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault();
      libraryIndex.value = (libraryIndex.value + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      document.getElementById(libraryActiveId.value)?.scrollIntoView?.({ block: 'nearest' });
      return true;
    }
    if ((e.key === 'Enter' && !e.shiftKey) || (e.key === 'Tab' && !e.shiftKey
      && items.length && libraryPopup.value.mode === 'mention')) {
      e.preventDefault();
      if (items[libraryIndex.value]) void selectLibraryItem(items[libraryIndex.value]);
      return true;
    }
    return false;
  };
  const onLibraryFocusout = event => {
    if (libraryPopup.value?.mode === 'search' && !event.currentTarget.contains(event.relatedTarget)
      && !event.relatedTarget?.closest?.('.creation-library-trigger')) close();
  };
  const removeRefs = ids => {
    const remaining = refs.value.filter(ref => !ids.includes(ref.id));
    if (remaining.length === refs.value.length) return false;
    refs.value = remaining;
    return true;
  };

  return { refs, close, openSearch, updateMention, removeRefs, view: {
    libraryPopup, librarySearchRef, libraryIndex, libraryStatus, libraryListId, libraryItems, libraryActiveId,
    updateLibrarySearch, selectLibraryItem, handleLibraryKeydown, onLibraryFocusout,
  } };
}
