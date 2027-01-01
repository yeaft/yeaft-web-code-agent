import { computeInlineDiff } from '../../utils/creation-categories.js';
import { parseInlineMarker } from '../../utils/inline-actions.js';
import { t } from '../../utils/i18n.js';
import { editorCommentRanges, readerCommentRanges, paintReaderComments, rangeTop, hitsComment } from './inline-comment-anchors.js';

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
  docScrollRef, readerContentRef, sanitizedDocHtml, readerProbe, docFontSize, closeSelectionPopover, clearStagedSelection,
  onEditorSelectionChange, normalizedOffsetToRawOffset, showCanvasNotice }) {
  const { ref, computed, shallowRef, nextTick, watch } = Vue;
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
  const pickedComment = ref(null);
  const activeComment = computed(() => desk.value?.open && desk.value.commentsOpen
    ? (desk.value.current?.id || pickedComment.value) : null);
  const mappedComments = computed(() => {
    const text = props.file.content;
    if (!desk.value?.ready || typeof text !== 'string') return [];
    return desk.value.comments.filter(note => !note.conflict && Number.isSafeInteger(note.start)
      && Number.isSafeInteger(note.end) && note.start >= 0 && note.end > note.start && note.end <= text.length
      && text.slice(note.start, note.end) === note.original);
  });
  const highlights = computed(() => {
    if (docMode.value !== 'edit' || !desk.value?.ready || previewTask.value) return [];
    const text = props.file.content, parts = [];
    // A legacy or rebased boundary can fall between a CR and LF. Treat it
    // like the corresponding newline in the textarea, never as two lines.
    const chunk = (start, end) => normalized(text.slice(start + Number(text[start - 1] === '\r' && text[start] === '\n'), end));
    let offset = 0;
    for (const note of mappedComments.value) {
      if (note.end <= offset) continue;
      if (offset < note.start) parts.push({ text: chunk(offset, note.start) });
      parts.push({ text: chunk(Math.max(offset, note.start), note.end), mark: true });
      offset = note.end;
    }
    if (parts.length) parts.push({ text: chunk(offset) + '\u200b' });
    return parts;
  });
  const ranges = shallowRef(new Map());
  watch([commentMirror, readerContentRef, () => docMode.value === 'read' ? sanitizedDocHtml.value : '', mappedComments, highlights], ([mirror, reader, , notes]) => {
    ranges.value = mirror && notes.length ? editorCommentRanges(mirror, props.file.content, notes)
      : reader && notes.length ? readerCommentRanges(reader, props.file.content, notes, readerProbe(reader)) : new Map();
  }, { flush: 'post' });
  watch([ranges, readerContentRef], ([byId, reader], _, cleanup) => {
    if (!reader) return;
    const clear = paintReaderComments('creation-comment', [...byId.values()]);
    if (clear) cleanup(clear);
  }, { flush: 'post' });
  watch([ranges, activeComment], ([byId, id], _, cleanup) => {
    const range = byId.get(id);
    if (!range) return;
    const clear = paintReaderComments('creation-comment-active', [range]);
    if (clear) cleanup(clear);
  }, { flush: 'post' });
  const commentSource = computed(() => ({ scroller: docScrollRef.value, editor: editorRef.value,
    surface: commentMirror.value || readerContentRef.value, ranges: ranges.value, fontSize: docFontSize.value }));
  watch(() => desk.value?.open, open => { if (!open) pickedComment.value = null; });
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
  watch(key, () => { pickedComment.value = null; target.value = null; cursor.value = false; desk.value?.close(); });
  watch(docMode, () => {
    target.value = null;
    cursor.value = false;
    pickedComment.value = null;
    if (desk.value?.open && desk.value.commentsOpen && !desk.value.draft) desk.value.showComments();
    else desk.value?.close();
  });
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
    let top = null;
    if (item.kind === 'comment') {
      pickedComment.value = item.id;
      const scroller = docScrollRef.value;
      top = rangeTop(ranges.value.get(item.id));
      if (!editor && scroller && top !== null) {
        const rect = scroller.getBoundingClientRect();
        if (top < rect.top || top > rect.bottom - 24) scroller.scrollTop += top - rect.top - scroller.clientHeight / 3;
        dismiss();
      }
    }
    if (editor && !item.conflict) {
      const pos = normalized(props.file.content.slice(0, item.start)).length;
      editor.focus({ preventScroll: true });
      const y = top === null ? caretY(editor, pos) : top - editor.getBoundingClientRect().top + editor.scrollTop;
      editor.scrollTop = Math.max(0, y - editor.clientHeight / 3);
      // A comment has its own highlight. A native selection would trigger
      // the quick edit toolbar and attach this passage to the chat composer.
      editor.setSelectionRange(pos, item.kind === 'comment' ? pos : pos + normalized(item.original).length);
      nextTick(dismiss);
    }
  }
  function clickComment(event) {
    const controller = desk.value;
    if (!controller?.ready || controller.draft || controller.busy || previewTask.value || event.defaultPrevented
      || event.detail !== 1 || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
    const reading = docMode.value === 'read';
    if (reading && (window.getSelection()?.isCollapsed === false || event.target.closest('a, button, img, [data-workspace-href]'))) return;
    const pos = reading ? null : capture();
    if (!reading && (!pos || pos.start !== pos.end)) return;
    let picked = null;
    for (const note of mappedComments.value) {
      if (!reading && note.start > pos.start) break;
      if ((!reading && note.end < pos.start) || (picked && note.end - note.start >= picked.end - picked.start)) continue;
      if (hitsComment(ranges.value.get(note.id), event)) picked = note;
    }
    if (!picked) return;
    clearStagedSelection();
    if (!controller.open || !controller.commentsOpen || controller.current) controller.showComments();
    pickedComment.value = picked.id;
    dismiss();
    return true;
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
    } else desk.value.annotate(spec, pos.start, pos.end, true);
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
    capture, highlights, scrollHighlights, commentMirror, commentSource, activeComment, clickComment,
    selected, beforeInput, takeInputHint, invoke, action, locate, publish, keydown, contextMenu, guard };
}
