import { computeInlineDiff } from '../../utils/creation-categories.js';
import { parseInlineMarker } from '../../utils/inline-actions.js';
import { t } from '../../utils/i18n.js';

const normalized = text => text.replace(/\r\n?/g, '\n');
// Mirror just the text before the caret. Never use marked-up document content.
function caretY(editor, offset) {
  const mirror = document.createElement('div');
  const style = getComputedStyle(editor);
  Object.assign(mirror.style, { position: 'fixed', visibility: 'hidden', top: '0', whiteSpace: 'pre-wrap',
    overflowWrap: 'break-word', font: style.font, lineHeight: style.lineHeight, letterSpacing: style.letterSpacing,
    width: `${editor.clientWidth}px`, tabSize: style.tabSize });
  mirror.textContent = editor.value.slice(0, offset);
  const point = document.createElement('span');
  point.textContent = '\u200b';
  mirror.append(point);
  document.body.append(mirror);
  try { return point.offsetTop; } finally { mirror.remove(); }
}

export function useInlineCanvas({ props, emit, chatStore, docMode, persistedDocKey, editorRef, editorSelection,
  docScrollRef, closeSelectionPopover, onEditorSelectionChange, normalizedOffsetToRawOffset, showCanvasNotice }) {
  const { ref, computed, nextTick } = Vue;
  const desk = ref(null), actions = ref(null), cursor = ref(false), target = ref(null), previewMark = ref(null);
  const supported = computed(() => Boolean(props.creationId && props.bindingRevision && persistedDocKey.value && !props.file.loading
    && chatStore?.agents?.find(a => a.id === props.agentId)?.capabilities?.includes('creation_inline_writing')));
  const key = computed(() => JSON.stringify([props.resumeViewKey, props.agentId, props.creationId, props.bindingRevision,
    persistedDocKey.value, props.modelSessionId, props.routeKey]));
  const previewTask = computed(() => desk.value?.preview && desk.value.current?.status === 'ready' && !desk.value.current.conflict
    ? desk.value.current : null);
  const changes = computed(() => previewTask.value && desk.value.preview === 'diff'
    ? computeInlineDiff(previewTask.value.original, previewTask.value.replacement) : []);
  // The textarea remains the only input. A non-interactive mirror paints
  // merged ranges behind it; use raw offsets before normalizing CRLF.
  const commentMirror = ref(null);
  const highlights = computed(() => {
    if (docMode.value !== 'edit' || !desk.value?.ready || previewTask.value) return [];
    const text = props.file.content, parts = [];
    let offset = 0;
    for (const note of desk.value.comments) {
      if (note.conflict || note.end <= offset || text.slice(note.start, note.end) !== note.original) continue;
      if (offset < note.start) parts.push({ text: normalized(text.slice(offset, note.start)) });
      parts.push({ text: normalized(text.slice(Math.max(offset, note.start), note.end)), mark: true,
        active: desk.value.open && desk.value.current === note });
      offset = note.end;
    }
    if (parts.length) parts.push({ text: normalized(text.slice(offset)) + '\u200b' });
    return parts;
  });
  function scrollHighlights() {
    const mirror = commentMirror.value, editor = editorRef.value;
    if (!mirror || !editor) return;
    mirror.style.width = `${editor.clientWidth}px`;
    mirror.scrollTop = editor.scrollTop;
  }
  Vue.watch(commentMirror, (el, _, cleanup) => {
    if (!el || !editorRef.value) return;
    const observer = new ResizeObserver(scrollHighlights);
    observer.observe(editorRef.value);
    cleanup(() => observer.disconnect());
  }, { flush: 'post' });
  Vue.watch(highlights, scrollHighlights, { flush: 'post' });
  Vue.watch([previewTask, () => desk.value?.preview], () => nextTick(() => previewMark.value?.scrollIntoView?.({ block: 'center' })));
  Vue.watch([key, docMode], () => { target.value = null; cursor.value = false; desk.value?.close(); });
  // An external reload or an accepted edit can move a caret without beforeinput.
  // Do not reuse the previous offset for a new note, even if its quote repeats.
  Vue.watch(() => props.file.content, () => { target.value = null; }, { flush: 'sync' });
  function capture() {
    const editor = editorRef.value, text = props.file.content;
    if (!editor || editor.value !== normalized(text)) return null;
    const start = normalizedOffsetToRawOffset(text, editor.selectionStart);
    const end = normalizedOffsetToRawOffset(text, editor.selectionEnd);
    return { start, end, original: text.slice(start, end) };
  }
  let inputHint;
  function beforeInput(e) {
    inputHint = null;
    if (!desk.value) return;
    const pos = capture();
    if (pos) {
      inputHint = { start: e.target.selectionStart, end: e.target.selectionEnd, inputType: e.inputType };
      desk.value.beforeInput({ ...pos, inputType: e.inputType });
    }
    dismiss();
    target.value = null;
  }
  function takeInputHint() {
    const hint = inputHint;
    inputHint = null;
    return hint;
  }
  function dismiss() { cursor.value = false; closeSelectionPopover(); }
  function resume(offset) {
    dismiss();
    const editor = editorRef.value;
    if (!editor) return;
    if (Number.isInteger(offset)) {
      const pos = normalized(props.file.content.slice(0, offset)).length;
      editor.setSelectionRange(pos, pos);
    }
    editor.focus({ preventScroll: true });
  }
  function locate(item) {
    const editor = editorRef.value;
    if (editor && !item.conflict) {
      const pos = normalized(props.file.content.slice(0, item.start)).length;
      editor.focus({ preventScroll: true });
      editor.scrollTop = Math.max(0, caretY(editor, pos) - editor.clientHeight / 3);
      // A comment has its own highlight. A native selection would trigger
      // the quick edit toolbar and attach this passage to the chat composer.
      editor.setSelectionRange(pos, item.kind === 'comment' ? pos : pos + normalized(item.original).length);
      nextTick(dismiss);
    }
  }
  // A compact toolbar can expand into a form. Measure the actual popup, not
  // the old toolbar estimate, so focusing a field never scrolls the manuscript.
  const popup = ref(null);
  let anchorY = 0;
  function placePopup() {
    const scroller = docScrollRef.value;
    if (!popup.value || !scroller) return;
    const height = popup.value.offsetHeight;
    const limit = scroller.clientHeight - height - 6;
    const below = anchorY + 26, above = anchorY - height - 24;
    const top = below <= limit || (above < 6 && anchorY < scroller.clientHeight / 2) ? below : above;
    editorSelection.top = scroller.scrollTop + Math.max(6, Math.min(limit, top));
  }
  Vue.watch(popup, (el, _, cleanup) => {
    if (!el) return;
    const observer = new ResizeObserver(placePopup);
    observer.observe(el);
    observer.observe(docScrollRef.value);
    cleanup(() => observer.disconnect());
  }, { flush: 'post' });
  function position(e) {
    const editor = editorRef.value, scroller = docScrollRef.value;
    if (!editor || !scroller) return;
    const rect = scroller.getBoundingClientRect();
    const y = e?.clientY ? e.clientY - rect.top : editor.getBoundingClientRect().top - rect.top + caretY(editor, editor.selectionEnd) - editor.scrollTop;
    anchorY = y;
    editorSelection.top = scroller.scrollTop + 6;
    nextTick(placePopup);
    editorSelection.left = Math.max(8, Math.min(rect.width - 428, (e?.clientX || rect.left + rect.width / 2) - rect.left - 170));
  }
  function selected(e) {
    if (!desk.value?.ready) return;
    cursor.value = false;
    target.value = capture();
    if (!target.value || desk.value.prefs.autoShow === false || e?.buttons || e?.isComposing || e?.key === 'Escape') {
      editorSelection.visible = false;
    } else if (editorSelection.visible) position(e);
  }
  function invoke(search = false, e) {
    if (!desk.value?.ready || desk.value.blocked()) return;
    const pos = capture();
    if (!pos) return;
    desk.value.preview = '';
    onEditorSelectionChange();
    target.value = pos;
    cursor.value = pos.start === pos.end;
    editorSelection.visible = !cursor.value;
    position(e);
    if (search) nextTick(() => actions.value?.focusSearch());
  }
  function action(spec) {
    const pos = target.value;
    if (!pos || props.file.content.slice(pos.start, pos.end) !== pos.original) return dismiss();
    if (spec.mode === 'diagnose' && !pos.original) {
      const text = props.file.content;
      const start = text.lastIndexOf('\n', pos.start - 1) + 1;
      const end = text.indexOf('\n', pos.end);
      if (!text.slice(start, end < 0 ? text.length : end).trim()) return showCanvasNotice(t('creation.writing.reselect'));
      desk.value.annotate(spec, start, end < 0 ? text.length : end);
    } else desk.value.annotate(spec, pos.start, pos.end);
  }
  function publish({ original, content, file }) {
    if (file === props.file && props.file.content === original && !desk.value.blocked()) {
      emit('update:content', content, desk.value.state.locks.map(lock => lock.id));
    }
  }
  function markerAtCaret() {
    const pos = capture();
    if (!pos) return;
    const text = props.file.content;
    const start = pos.start === pos.end ? text.lastIndexOf('【', pos.start - 1) : pos.start;
    const token = text.slice(start, pos.end);
    const spec = start >= 0 && parseInlineMarker(token, { atCaret: true });
    if (!spec || desk.value.blocked() || desk.value.busy || desk.value.state.locks.length) return false;
    void desk.value.convertMarker(spec, start, pos.end, token);
    return true;
  }
  function keydown(e) {
    if (!desk.value?.ready || e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') { dismiss(); return; }
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && markerAtCaret()) { e.preventDefault(); return; }
    if ((e.key === '/' && (e.ctrlKey || e.metaKey)) || (e.altKey && e.key === 'Enter') || (e.key === 'F10' && e.shiftKey)) {
      e.preventDefault(); invoke(true);
    }
  }
  function contextMenu(e) {
    if (!desk.value?.ready || e.shiftKey || !capture()?.original) return;
    e.preventDefault(); invoke(false, e);
  }
  function guard() {
    if (!supported.value || (desk.value?.ready && !desk.value.state.locks.length && !desk.value.syncError)) return true;
    showCanvasNotice(t('creation.writing.guard'));
    return false;
  }
  return { desk, actions, popup, cursor, key, supported, target, previewTask, previewMark, changes, dismiss, resume,
    capture, highlights, scrollHighlights, commentMirror, selected, beforeInput, takeInputHint, invoke, action, locate, publish, keydown, contextMenu, guard };
}
