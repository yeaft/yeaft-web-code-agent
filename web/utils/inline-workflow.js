import { annotatedDraft, chapterWindows, collectRevisions } from './annotated-draft.js';
import { deniedPaths, identity as referenceIdentity, newBoard } from './creation-references.js';
import { textFingerprint } from './creation-fusion.js';
import { isVoiceAction } from './inline-actions.js';
import { writingRecord } from './inline-state.js';
import { writingGenerator } from './inline-generation.js';
import { applyRanges, projectRanges, trackRanges, overlaps } from './inline-ranges.js';
import { computeInlineDiff } from './creation-categories.js';
import { t as translate } from './i18n.js';

const uid = () => globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
const safeText = text => typeof text === 'string' && text.trim() && text.isWellFormed() && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(text);
const live = item => !['accepted', 'rejected', 'resolved'].includes(item.status);
const comment = item => item?.kind === 'comment';
const runnable = item => ['noted', 'pending', 'failed', 'interrupted', 'overlap'].includes(item.status);
const oversize = item => item.original.length > 8192 && new TextEncoder().encode(item.original).length > 32 * 1024;
const clean = text => text.replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, '');
const count = text => Array.from(text.replace(/\s/gu, '')).length;
const voiceScope = item => isVoiceAction(item.action)
  ? JSON.stringify([item.targetId || '', !!item.textOnly, item.refIds]) : undefined;
const staleVoice = item => isVoiceAction(item.action)
  && (item.voiceScope !== voiceScope(item) || item.voiceInstruction !== item.instruction);
export function writingDelta(item) {
  const delta = { add: 0, del: 0 };
  for (const part of computeInlineDiff(item.original, item.replacement)) {
    if (part.type !== 'equal') delta[part.type] += count(part.text);
  }
  return delta;
}

/** One lifetime = one owner, Agent, creation binding, document and model Session.
 * Only commit() publishes a change; generated text is never an editor v-model. */
export function useInlineWorkflow(props, store, emit, t) {
  const { ref, computed, watch } = Vue;
  const ready = ref(false), open = ref(false), active = ref(''), notice = ref(''), syncError = ref('');
  const preview = ref(''), libraryRef = ref(null), checked = ref([]), busy = ref(false), batch = ref(false);
  const content = () => props.file.content;
  const report = error => { syncError.value = error?.message || t('syncError'); };
  // The editable library includes the recovery outbox. A stable ID alone
  // doesn't prove that a rename or new alias was acknowledged by the Agent.
  const identity = row => JSON.stringify([row.id, row.label, row.aliases, row.source]);
  const confirmed = Vue.shallowRef(new Set());
  const project = writingRecord(store, props, null, { schema: 1, prefs: {}, library: {} }, report, saved => {
    const items = saved?.library?.items;
    const keys = Array.isArray(items) ? items.filter(r => r?.kind === 'character').map(identity) : [];
    if (keys.length !== confirmed.value.size || keys.some(key => !confirmed.value.has(key))) confirmed.value = new Set(keys);
  });
  // Attribution needs the entire roster: dropping one of two people called
  // “teacher” would turn a shared alias into a false positive.
  const voicesReady = computed(() => {
    const rows = (project.state.library.items || []).filter(row => row.kind === 'character');
    return !syncError.value && rows.length === confirmed.value.size && rows.every(row => confirmed.value.has(identity(row)));
  });
  const selectable = computed(() => (project.state.library.items || []).filter(row => row.kind !== 'character' || voicesReady.value));
  const doc = writingRecord(store, props, props.filePath, {
    schema: 1, board: newBoard(), baseline: content(), tasks: [], locks: [], history: [], budget: '', net: 0,
  }, report);
  const state = doc.state;
  const referenceResolver = Vue.shallowRef(null);
  function permitsPairReference(path) {
    const id = referenceIdentity(path);
    return !!id && !deniedPaths(state.board).has(id)
      && !state.board.cards.some(card => card.edit && referenceIdentity(card.path) === id)
      && !(project.state.library.items || []).some(row => referenceIdentity(row.source?.path) === id
        || row.facts?.some(fact => referenceIdentity(fact.origin?.path) === id));
  }
  async function resolveContext(args, valid, grants, paired) {
    const scope = sceneKey();
    const resolver = referenceResolver.value;
    const permission = resolver?.grants();
    const ctx = await libraryRef.value.resolve(args);
    if (!ctx.blocked && valid() && paired) {
      const encoder = new TextEncoder();
      if (ctx.references.length >= 8 || ctx.references.reduce((size, ref) => size + encoder.encode(ref.text).length,
        encoder.encode(paired.text).length) > 32 * 1024) throw new Error(translate('pairAI.referenceLimit'));
      // Reserve room before collecting automatic board references. This is a
      // literal excerpt selected by the author, not a request to read its file.
      ctx.references.unshift({ id: 'pair-selection', label: 'Explicit reference excerpt (text only)', source: paired.relPath, text: paired.text });
    }
    if (!ctx.blocked && valid() && grants) {
      const additional = await resolver.collect(args, grants, ctx.references);
      ctx.references.push(...additional);
    }
    if (state.board.cards.length || state.board.excluded.length || ctx.references.length || (project.state.library.items || []).length) {
      await Promise.all([doc.verify(), project.verify()]);
    }
    if (!valid() || scope !== sceneKey() || resolver?.grants() !== permission) throw new Error(t('scopeChanged'));
    return ctx;
  }
  const { generate, cancel } = writingGenerator(store, props);
  // Comments are tracked ranges, not consent to run the ordinary AI queue.
  const commentsOpen = ref(false);
  // Legacy clients round-trip the entire board but run every pending task.
  // Never store a private comment (even one awaiting retry) in that queue.
  const notes = computed(() => state.board.comments || []);
  const commentHistory = computed(() => state.board.commentHistory || []);
  // Older frontends preserve the board verbatim, but do not project comment
  // offsets when replacing the shared baseline. Never trust those offsets.
  const stampNotes = () => {
    if (notes.value.length || commentHistory.value.length) state.board.commentBase = textFingerprint(state.baseline);
    else delete state.board.commentBase;
  };
  watch(() => state.baseline, () => { if (ready.value) stampNotes(); }, { flush: 'sync' });
  const comments = computed(() => notes.value.filter(live).sort((a,b) => a.start - b.start));
  const archived = computed(() => notes.value.filter(x => !live(x)));
  const pending = computed(() => state.tasks.filter(live));
  const collection = item => comment(item) ? notes.value : state.tasks;
  const draft = ref(null);
  const current = computed(() => (commentsOpen.value ? notes.value : state.tasks).find(item => item.id === active.value));
  const anchors = () => [...pending.value, ...comments.value, ...archived.value.filter(x => x.status === 'resolved'),
    ...(draft.value ? [draft.value] : []), ...state.locks, ...state.history.flatMap(step => step.inverse),
    ...commentHistory.value.flatMap(step => step.inverse),
    ...state.board.cards.map(card => card.link).filter(Boolean)];
  const blocked = () => !ready.value || props.disabled || props.file.loading || props.file.diskChangedOnDisk
    || props.file.unconfirmedApply || props.file.bindingMismatch || props.file.versionApplyPaused || props.file.composingCount;
  const selections = () => pending.value.filter(item => !checked.value.length || checked.value.includes(item.id));
  const sceneKey = () => JSON.stringify([project.state.library.contextVersion, project.state.library.scenes?.[props.filePath] || {}]);
  const recover = () => {
    const data = JSON.stringify({ filePath: props.filePath, document: doc.recovery(), project: project.recovery() }, null, 2);
    const url = URL.createObjectURL(new Blob([data], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'writing-recovery.json';
    try { a.click(); } finally { URL.revokeObjectURL(url); }
  };
  const collides = item => [...pending.value, ...comments.value].some(other => other.id !== item.id && other.status !== 'paused'
    && (!comment(other) || comment(item) || ['ready', 'running'].includes(other.status)) && !other.conflict && overlaps(item, other));
  const locked = item => item.mode !== 'diagnose' && item.mode !== 'weave'
    && state.locks.some(lock => lock.level === 'fixed' && overlaps(item, lock));
  let applying = false, hint, closed = false, stopBatch = false, awaitingSave;
  const beforeInput = info => { hint = info; };
  function update(text) {
    if (applying || !ready.value || typeof text !== 'string') return;
    if (anchors().length) {
      trackRanges(state.baseline, text, anchors(), hint);
      if (current.value?.conflict) preview.value = '';
      if (state.baseline !== text) state.baseline = text;
    }
    hint = null;
  }
  watch(content, update, { flush: 'sync' });
  // A disconnect can outlast the initial confirmation probe. The parent
  // publishes the exact acknowledged disk snapshot before saving newer typing.
  watch(() => props.file.savedContent, saved => {
    if (!awaitingSave || state.board.commentEdit?.id !== awaitingSave.id || saved !== awaitingSave.text) return;
    awaitingSave = null;
    try {
      recoverCommentEdit(false);
      ready.value = true;
      syncError.value = '';
      update(content());
      void sync();
    } catch (error) { report(error); }
  }, { flush: 'sync' });
  async function load(discardLocal = false) {
    try {
      await Promise.all([project.load(discardLocal), doc.load(discardLocal)]);
      if (closed) return;
      const hasComments = notes.value.length || commentHistory.value.length;
      const saved = props.file.savedContent;
      if (hasComments && state.baseline !== saved && state.baseline !== content()) {
        const fresh = await referenceResolver.value.matchesSaved(saved);
        if (closed) return;
        if (!fresh || props.file.savedContent !== saved) throw new Error(t('commentStale'));
      }
      if (hasComments && state.board.commentBase !== textFingerprint(state.baseline)) {
        if (state.board.commentEdit && !discardLocal) throw new Error(t('commentPending'));
        delete state.board.commentEdit;
        for (const item of notes.value) if (item.status !== 'accepted') item.conflict = true;
        for (const step of commentHistory.value) for (const item of step.inverse) item.conflict = true;
      }
      if (state.board.commentEdit) recoverCommentEdit(discardLocal);
      stampNotes();
      for (const item of [...state.tasks, ...notes.value]) if (item.status === 'running') item.status = 'interrupted';
      ready.value = true;
      update(content());
      syncError.value = '';
    } catch (error) {
      ready.value = false;
      report(error);
      if (state.board.commentEdit || notes.value.length || commentHistory.value.length) showComments();
    }
  }
  void load();
  async function reload() {
    if (busy.value || !window.confirm(t(state.board.commentEdit ? 'discardCommentEdit' : 'confirmReload'))) return;
    stopAll();
    draft.value = null;
    ready.value = false;
    active.value = preview.value = '';
    checked.value = [];
    await load(true);
  }
  async function sync() {
    if (!ready.value) return load();
    try { await Promise.all([doc.verify(), project.verify()]); syncError.value = ''; } catch (error) { report(error); }
  }
  async function saveSpeaker(draft) {
    if (closed || blocked() || busy.value) return '';
    try {
      // Avoid appending to a stale library. If the ACK is lost the outbox
      // retries the exact same bytes, never append a second copy on retry.
      await project.verify();
      if (closed || blocked() || busy.value) return '';
      if (!draft.id) draft.id = libraryRef.value?.addSpeaker(draft);
      if (!draft.id) return '';
      await project.flush();
      if (!closed && syncError.value) await sync();
      return !closed && project.state.library.items?.some(row => row.id === draft.id) ? draft.id : '';
    } catch (error) {
      if (!closed) report(error);
      return '';
    }
  }
  const online = () => { if (syncError.value) void sync(); };
  window.addEventListener('online', online);
  Vue.onBeforeUnmount(() => { closed = stopBatch = true; window.removeEventListener('online', online); });
  function show(item, view = '', asComments = comment(item)) {
    commentsOpen.value = asComments;
    active.value = item?.id || '';
    open.value = true;
    preview.value = item?.conflict ? '' : view;
    notice.value = '';
    emit('dismiss');
  }
  function close() { open.value = false; preview.value = ''; }
  function showComments() { show(null, '', true); }
  function beginComment(span) {
    if (blocked() || busy.value || !span?.original?.trim() || range(span.start, span.end)?.original !== span.original) return;
    showComments();
    if (draft.value?.instruction.trim()) { notice.value = t('unfinishedComment'); return; }
    state.baseline = content();
    draft.value = { ...span, instruction: '' };
  }
  async function saveComment(quick = false) {
    const note = draft.value;
    if (blocked() || busy.value || !note || note.conflict || !safeText(note.instruction)
      || range(note.start, note.end)?.original !== note.original) return;
    state.board.comments ||= [];
    state.board.comments.push({ ...note, instruction: note.instruction.trim(), kind: 'comment', action: 'comment', mode: 'replace', id: uid(),
      status: 'noted', replacement: '', versions: [], feedback: '' });
    stampNotes();
    draft.value = null;
    const item = notes.value.at(-1);
    if (quick === true) {
      if (props.reading) emit('edit-comments');
      await Vue.nextTick();
      if (closed || !notes.value.includes(item)) return;
      locate(item);
      // run() verifies the board revision before any provider request.
      await run(item, true);
    } else {
      void doc.flush().catch(report);
      if (props.reading) close(); else emit('resume', note.end);
    }
  }
  function editComment(item, text) {
    if (item.status === 'running' || text === item.instruction) return;
    Object.assign(item, { instruction: text, status: 'noted', scope: null, replacement: '', feedback: '', error: '' });
    preview.value = '';
  }
  function resetComment(item, status) {
    stop(item);
    Object.assign(item, { status, scope: null, replacement: '', feedback: '', reviewed: false, error: '' });
    showComments();
  }
  function locate(item) { show(item); emit('locate', item); }
  function range(start, end) {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end || end > content().length) return null;
    return { start, end, original: content().slice(start, end) };
  }
  async function convertMarker(spec, start, end, marker) {
    if (busy.value || blocked() || state.locks.length) return;
    const original = content();
    const span = range(start, end);
    if (span?.original !== marker) return;
    busy.value = true;
    state.baseline = original;
    // The durable first phase is deliberately non-runnable. Even a reload
    // between removal and the second ACK leaves the literal recoverable.
    state.tasks.push({ ...spec, ...span, marker, id: uid(), status: 'pending', conflict: true,
      replacement: '', versions: [], feedback: '' });
    const item = state.tasks.at(-1);
    try {
      // Checkpoint locally before removing the literal. On a normal browser
      // this is synchronous: text typed immediately after Ctrl+Enter belongs
      // after the annotation, not inside a network round trip.
      if (!doc.checkpoint()) await doc.verify();
      if (closed || blocked() || original !== content() || state.locks.length || !state.tasks.includes(item)) return;
      const next = original.slice(0, start) + original.slice(end);
      emit('change', { file: props.file, original, content: next });
      if (content() !== next) return;
      Object.assign(item, { start, end: start, original: '', conflict: spec.mode !== 'insert' });
      state.baseline = next;
      doc.checkpoint();
      await Vue.nextTick();
      if (!closed && content() === next) emit('resume', start);
    } catch (error) {
      if (!closed) { report(error); show(item); }
    } finally { busy.value = false; }
  }
  function annotate(spec, start, end, quick = false) {
    if (blocked() || busy.value) return;
    if (isVoiceAction(spec.action) && !voicesReady.value) return;
    const span = range(start, end);
    if (!span || ((spec.mode === 'insert') !== (start === end) && !spec.level && !spec.marker)) return;
    state.baseline = content();
    if (spec.level) {
      if (end > start) state.locks.push({ ...span, id: uid(), level: spec.level });
      show();
      return;
    }
    state.tasks.push({ ...spec, ...span, id: uid(), status: 'pending', replacement: '', versions: [], feedback: '' });
    const item = state.tasks.at(-1);
    emit('dismiss');
    if (spec.queue) { emit('resume', end); return; }
    show(item);
    void run(item, true, quick);
  }
  // Accepting an idea follows the same conflict, undo and lock path as an inline suggestion.
  function propose(idea, start, end, queue, instruction) {
    if (blocked() || busy.value || !safeText(idea) || !range(start, end)) return;
    annotate({ action: 'custom', mode: start === end ? 'insert' : 'replace', queue: true, instruction }, start, end);
    if (queue) return true;
    const item = state.tasks.at(-1);
    Object.assign(item, { status: 'ready', scope: sceneKey(), replacement: idea });
    show(item, 'read');
    return true;
  }
  function reanchor(item) {
    const span = props.selection;
    const fresh = span && range(span.start, span.end);
    if (!fresh || fresh.original !== span.original || (span.start === span.end) !== (item.mode === 'insert')) { notice.value = t('reselect'); return; }
    stop(item);
    state.baseline = content();
    Object.assign(item, fresh, { conflict: false, status: 'pending', reviewed: false, replacement: '', diagnosis: '', feedback: '' });
    item.anchorVersion = (item.anchorVersion || 0) + 1;
    show(item);
  }
  // Share the chapter structure and placement of nearby work, not the other
  // tasks' private instructions, future source material, or model responses.
  function related(item) {
    const positions = (comment(item) ? comments : pending).value.filter(x => !x.conflict).sort((a,b) => a.start - b.start);
    const index = positions.indexOf(item);
    const nearby = positions.slice(Math.max(0, index - 8), index + 9).map(x => ({
      offset: x.start, action: /^[a-zA-Z]{1,24}$/.test(x.action) ? x.action : 'custom', scope: x.mode, drafted: x.status === 'ready',
    }));
    const headings = [...content().slice(0, item.start).matchAll(/^#{1,6}\s+(.+)$/gm)].slice(-3).map(m => m[1].slice(0, 100));
    return JSON.stringify({ headings, offset: item.start, count: positions.length, nearby }).toWellFormed();
  }
  async function run(item, immediate = false, quick = false) {
    if (blocked() || busy.value || item.conflict || item.status === 'running') return;
    if (comment(item) && (!live(item) || !safeText(item.instruction) || oversize(item))) return;
    if (collides(item) || locked(item)) { item.status = 'overlap'; return; }
    const paired = quick && !item.textOnly && item.mode !== 'diagnose' ? props.getPairReference?.() : null;
    // Claim a one-shot only at launch, before project verification can yield.
    const resolver = referenceResolver.value;
    const grants = item.textOnly ? null : resolver?.take();
    const consent = () => JSON.stringify([item.refIds, item.targetId, item.textOnly, item.instruction, resolver?.grants()]);
    const launchedWith = consent();
    const token = uid();
    const launchText = content(), launchCaret = props.editor?.selectionEnd;
    Object.assign(item, { status: 'running', error: '', candidates: [], token });
    const valid = () => !closed && item.token === token && item.status === 'running';
    try {
      const scope = sceneKey();
      await Promise.all([project.verify(), comment(item) && doc.verify()]);
      if (!valid()) return;
      if (scope !== sceneKey() || item.conflict || launchedWith !== consent()) throw new Error(t('scopeChanged'));
      if (isVoiceAction(item.action) && !item.textOnly && !voicesReady.value) throw new Error(t('syncError'));
      const small = /rephrase|word|synonym|换词/i.test(item.action);
      const radius = small ? 140 : 1200;
      const before = clean(content().slice(Math.max(0, item.start - radius), item.start));
      // Don't take the next paragraph as a fact about a limited scene.
      const suffix = content().slice(item.end, item.end + radius);
      const after = clean(project.state.library.scenes?.[props.filePath] ? suffix.split(/[\r\n]/, 1)[0] : suffix);
      const instruction = item.instruction;
      const args = { selectedText: item.original, instruction, before, after, action: item.action, refIds: item.refIds, targetId: item.targetId };
      const ctx = await resolveContext(item.textOnly ? { ...args, textOnly: true, refIds: [] } : args, valid, grants, paired);
      if (!valid()) return;
      if (launchedWith !== consent()) throw new Error(t('scopeChanged'));
      if (item.conflict) { item.status = 'interrupted'; return; }
      if (ctx.blocked) {
        Object.assign(item, { status: 'choose', candidates: ctx.candidates || [], error: ctx.blocked });
        return;
      }
      const sameContext = item.scope === scope && item.resolvedTargetId === (ctx.targetId || '')
        && (!(isVoiceAction(item.action) || comment(item)) || item.versions.at(-1)?.instruction === instruction)
        && item.guidance === ctx.guidance && JSON.stringify(item.references) === JSON.stringify(ctx.references);
      const feedback = item.feedback;
      const previous = sameContext ? item.replacement || item.diagnosis || '' : '';
      if (paired && (!permitsPairReference(paired.relPath) || !props.claimPairReference?.(paired))) {
        throw new Error(t('scopeChanged'));
      }
      const result = await generate({ id: item.id, mode: item.mode, selectedText: item.original, instruction,
        before, after, references: ctx.references, guidance: ctx.guidance, related: batch.value && !small ? related(item) : '', previous, feedback });
      if (!valid()) return;
      if (scope !== sceneKey() || launchedWith !== consent()) throw new Error(t('scopeChanged'));
      if (!safeText(result)) throw new Error(t('invalid'));
      // Publish provenance only with a successful candidate. A cancelled or
      // failed retry must not relabel an older draft as the new speaker's.
      Object.assign(item, { scope, voiceScope: voiceScope(item), voiceInstruction: isVoiceAction(item.action) ? instruction : undefined,
        resolvedTargetId: ctx.targetId || '', references: ctx.references, guidance: ctx.guidance });
      item.versions.push({ text: result, feedback, instruction, mode: item.mode, scope, voiceScope: item.voiceScope, anchorVersion: item.anchorVersion || 0 });
      item.feedback = '';
      item.reviewed = false;
      if (item.mode === 'diagnose') { item.diagnosis = result; item.status = 'diagnosed'; }
      else {
        item.replacement = result;
        item.status = 'ready';
        if (immediate && active.value === item.id && open.value && !item.conflict && launchText === content()
          && launchCaret === props.editor?.selectionEnd && !props.file.composingCount) {
          preview.value = 'read';
        }
      }
    } catch (error) {
      if (valid()) { item.status = 'failed'; item.error = error.message; }
    }
  }
  function stop(item) {
    if (item.status === 'running') { item.status = 'interrupted'; cancel(item.id); }
  }
  function reject(item) {
    if (comment(item)) return resetComment(item, 'noted');
    stop(item);
    item.status = 'rejected';
    if (active.value === item.id) show();
  }
  function remove(item) {
    stop(item);
    const list = collection(item);
    const index = list.indexOf(item);
    if (index < 0) return;
    list.splice(index, 1);
    checked.value = checked.value.filter(id => id !== item.id);
    if (comment(item)) showComments(); else show();
  }
  function combine(item) {
    const group = pending.value.filter(x => overlaps(x, item) && !x.conflict && x.status !== 'paused');
    if (group.length < 2) return;
    if (group.some(x => x.status === 'running' || x.mode !== item.mode)) { notice.value = t('different'); return; }
    if (group.some(x => isVoiceAction(x.action))) {
      const compatible = x => x.action === item.action && x.targetId === item.targetId
        && !!x.textOnly === !!item.textOnly && JSON.stringify(x.refIds) === JSON.stringify(item.refIds)
        && (item.targetId || (x.instruction === item.instruction && x.start === item.start && x.end === item.end));
      if (!group.every(compatible)) { notice.value = t('differentVoices'); return; }
    }
    const start = Math.min(...group.map(x => x.start)), end = Math.max(...group.map(x => x.end));
    const instruction = [...new Set(group.map(x => x.instruction))].join('\n');
    for (const other of group) if (other !== item) reject(other);
    Object.assign(item, range(start, end), { instruction, status: 'pending', scope: null,
      targetId: isVoiceAction(item.action) ? item.targetId : '', anchorVersion: (item.anchorVersion || 0) + 1 });
    show(item);
  }
  let batchItem;
  const chapterJob = ref(''), savingChapter = ref(false);
  function cancelBatch() {
    stopBatch = true;
    if (chapterJob.value) cancel(chapterJob.value);
    if (batchItem) stop(batchItem);
  }
  function stopAll() { cancelBatch(); state.tasks.forEach(stop); notes.value.forEach(stop); }
  const reviewable = computed(() => comments.value.filter(x => runnable(x) && !x.conflict && !locked(x) && !collides(x) && safeText(x.instruction) && !oversize(x)));
  function captureChapter(items = comments.value) {
    const draft = annotatedDraft(content(), items, state.board.chapterBrief);
    if (!draft || blocked() || syncError.value || closed || state.board.commentEdit) throw new Error(t('snapshotInvalid'));
    return draft;
  }
  // A shared request must never expand one note's private source choices to
  // another note. Custom reference selections stay available for single edits.
  const restricted = rows => rows.some(x => x.textOnly || x.targetId || Array.isArray(x.refIds));
  async function reviewContext() {
    const draft = captureChapter();
    const textOnly = restricted(comments.value);
    const valid = () => !closed && !blocked() && !syncError.value && props.chapterSupported && draft.text === content()
      && restricted(comments.value) === textOnly && JSON.stringify(draft.comments) === JSON.stringify(captureChapter().comments) && draft.brief === (state.board.chapterBrief || '').trim();
    await Promise.all([doc.verify(), project.verify()]);
    if (!valid()) throw new Error(t('chapterStale'));
    // A multi-lens review is not permission to replay a one-shot attachment.
    const ctx = await resolveContext({ selectedText: draft.text, instruction: draft.brief, action: 'comment', textOnly }, valid, textOnly ? null : new Map());
    if (ctx.blocked) throw new Error(ctx.blocked);
    if (!valid()) throw new Error(t('chapterStale'));
    return { brief: draft.brief, comments: draft.comments, expectedBindingRevision: props.bindingRevision,
      references: ctx.references, guidance: ctx.guidance };
  }
  // A chapter run either publishes one complete set of proposals or none.
  // Re-check the exact authorized ranges before every request and on return.
  async function reviseChapter() {
    if (!props.chapterSupported || busy.value || blocked() || batch.value || !reviewable.value.length) return;
    const items = [...reviewable.value];
    let draft;
    try { draft = captureChapter(items); } catch (error) { notice.value = error.message; return; }
    const scope = sceneKey();
    const resolver = referenceResolver.value;
    const textOnly = restricted(items);
    const grants = textOnly ? null : resolver?.take();
    const permission = resolver?.grants();
    const job = uid();
    const identity = () => JSON.stringify(items.map(x => [x.start, x.end, x.instruction, x.anchorVersion, x.status, x.feedback, x.textOnly, x.targetId, x.refIds]));
    const baseline = identity();
    const valid = () => !closed && !stopBatch && chapterJob.value === job && !blocked() && !busy.value && !syncError.value
      && props.chapterSupported && scope === sceneKey() && permission === resolver?.grants() && content() === draft.text
      && (state.board.chapterBrief || '').trim() === draft.brief && identity() === baseline
      && items.every((item, i) => reviewable.value[i] === item) && items.length === reviewable.value.length;
    function ensureCurrent() { if (!valid()) throw new Error(t('chapterStale')); }
    chapterJob.value = job;
    batch.value = true;
    stopBatch = false;
    notice.value = '';
    try {
      const windows = chapterWindows(draft);
      const revisions = new Map();
      for (const [index, part] of windows.entries()) {
        await Promise.all([doc.verify(), project.verify()]);
        ensureCurrent();
        const args = { selectedText: part.selectedText, instruction: draft.brief, action: 'comment', textOnly };
        const ctx = await resolveContext(args, valid, textOnly ? null : index === 0 ? grants : new Map());
        ensureCurrent();
        if (ctx.blocked) throw new Error(ctx.blocked);
        const raw = await generate({ ...part, id: job, mode: 'commentReview', instruction: draft.brief,
          references: ctx.references, guidance: ctx.guidance });
        ensureCurrent();
        const edits = collectRevisions(raw, part.comments);
        if (!edits) throw new Error(t('invalid'));
        for (const [id, text] of edits) revisions.set(id, text);
      }
      await Promise.all([doc.verify(), project.verify()]);
      ensureCurrent();
      const changes = items.map((item, i) => ({ index: notes.value.indexOf(item), text: revisions.get(draft.comments[i].id) }));
      // Publish only after the Agent confirms the whole proposal. A rejected
      // document or project quota check must leave every note retryable.
      savingChapter.value = true;
      const committed = await doc.stage(record => {
        for (const { index, text } of changes) {
          const item = record.board.comments[index];
          item.versions.push({ text, instruction: item.instruction, mode: item.mode, scope, anchorVersion: item.anchorVersion || 0 });
          Object.assign(item, { scope, replacement: text, status: 'ready', reviewed: false, feedback: '', error: '',
            resolvedTargetId: null, references: [], guidance: '' });
        }
      }).catch(error => {
        if (!['LIMIT_EXCEEDED', 'INVALID_REQUEST'].includes(error.errorCode)) report(error);
        throw error;
      });
      if (!closed) notice.value = t(committed ? 'chapterDone' : 'chapterStale');
    } catch (error) {
      if (!closed && !stopBatch && !syncError.value) notice.value = error.errorCode === 'LIMIT_EXCEEDED'
        ? t('chapterQuota') : error.message || t('invalid');
    } finally {
      savingChapter.value = false;
      chapterJob.value = '';
      batch.value = false;
    }
  }
  async function processBatch(inSelection = false, byComment = false) {
    if (batch.value) return;
    const span = props.selection;
    const list = byComment ? [...reviewable.value] : selections().filter(x => !inSelection || (span && x.start >= span.start && x.end <= span.end));
    const consent = x => JSON.stringify([x.instruction, x.feedback, x.anchorVersion, x.targetId, x.textOnly, x.refIds]);
    const authorized = new Map(list.map(x => [x, consent(x)]));
    batch.value = true;
    stopBatch = false;
    try {
      for (const item of list.sort((a, b) => a.start - b.start)) {
        if (stopBatch) break;
        if (collection(item).includes(item) && runnable(item) && consent(item) === authorized.get(item)) {
          batchItem = item;
          await run(item);
          batchItem = null;
        }
      }
    } finally { batch.value = false; }
  }
  function diagnoseEdit(item) {
    if (item.status !== 'diagnosed' || item.conflict || busy.value) return;
    item.mode = 'replace';
    item.instruction = `${t('followDiagnosis')}\n${item.instruction}`;
    item.feedback = t('followDiagnosis');
    void run(item, true);
  }
  function restore(item, version) {
    if (comment(item) && version.instruction !== item.instruction) { notice.value = t('scopeChanged'); return; }
    if (version.scope !== sceneKey()) { notice.value = t('scopeChanged'); return; }
    if ((version.anchorVersion || 0) !== (item.anchorVersion || 0)) { notice.value = t('BASELINE_CONFLICT'); return; }
    // Historical versions carry the scene but not their resolved references.
    // Permit local review, never forward them under the last run's identity.
    Object.assign(item, { resolvedTargetId: null, references: [], guidance: '', scope: version.scope, voiceScope: version.voiceScope,
      voiceInstruction: isVoiceAction(item.action) ? version.instruction : undefined,
      replacement: '', diagnosis: '' });
    if (version.mode === 'diagnose') { item.diagnosis = version.text; item.status = 'diagnosed'; }
    else { item.replacement = version.text; item.status = 'ready'; }
    item.mode = version.mode;
    item.reviewed = false;
  }
  function check(item) {
    if (item.scope !== sceneKey() || staleVoice(item)) return 'scopeChanged';
    try { applyRanges(content(), [item], state.locks); return ''; }
    catch (error) { return error.code || 'INVALID_RANGE'; }
  }
  // Prepare against the pre-edit baseline. Do not publish an archive or an
  // inverse until the file CAS acknowledges the exact proposed manuscript.
  // A tab loading between the two writes may observe either version; it must
  // never project the pre-save disk text over the prepared operation.
  function recoverCommentEdit(discard) {
    const intent = state.board.commentEdit;
    const note = notes.value.find(x => x.id === intent.noteId);
    const undoStep = intent.undoId && commentHistory.value.find(x => x.id === intent.undoId);
    const items = intent.undoId ? undoStep?.inverse : note && [note];
    if (items) {
      let result;
      try { result = applyRanges(state.baseline, items, state.locks); }
      catch { if (!discard) throw new Error(t('commentPending')); }
      if (result && result.content === props.file.savedContent) {
        finish(items, undoStep, null, result, state.baseline, intent.id);
        return;
      }
    }
    if (!discard) throw new Error(t('commentPending'));
    // Explicitly abandon the intent, not the note or the manuscript.
    delete state.board.commentEdit;
  }
  function finish(items, undoStep, markerTask, result, original, stepId) {
    delete state.board.commentEdit;
    const isComment = items.some(comment) || !!undoStep?.commentId;
    if (isComment) state.board.commentHistory ||= [];
    const history = isComment ? commentHistory.value : state.history;
    if (undoStep) history.splice(history.indexOf(undoStep), 1);
    else if (markerTask) state.tasks.splice(state.tasks.indexOf(markerTask), 1);
    else for (const item of items) item.status = 'accepted';
    projectRanges(anchors(), items);
    state.baseline = result.content;
    state.net += count(result.content) - count(original);
    if (!undoStep) history.push({ id: stepId, inverse: result.inverse, label: items.map(x => x.action).join(' · '),
      commentId: items.find(comment)?.id, markerTask });
    else if (undoStep.markerTask) {
      const start = undoStep.inverse[0].start;
      state.tasks.push({ ...undoStep.markerTask, start, end: start, status: 'pending' });
    }
    const restored = undoStep && archived.value.find(x => x.status === 'accepted' && x.id === undoStep.inverse[0]?.id);
    if (restored) {
      const start = undoStep.inverse[0].start;
      Object.assign(restored, { start, end: start + restored.original.length, status: 'noted', scope: null, replacement: '' });
    }
    return restored;
  }
  async function commit(items, undoStep, markerTask) {
    if (blocked() || busy.value || !items.length) return;
    busy.value = true;
    const original = content();
    const snapshot = JSON.stringify(items);
    try {
      // A stale tab must not be able to ignore a newly added lock.
      await Promise.all([doc.verify(), project.verify()]);
      if (!undoStep && !markerTask && items.some(item => item.scope !== sceneKey() || staleVoice(item) || !collection(item).includes(item)
        || item.status !== 'ready' || collides(item))) throw Object.assign(new Error(), { code: 'scopeChanged' });
      const history = undoStep?.commentId ? commentHistory.value : state.history;
      if (closed || blocked() || original !== content() || snapshot !== JSON.stringify(items)
        || (undoStep ? history.at(-1) !== undoStep : items.some(item => !collection(item).some(x => x.id === item.id)))) throw new Error('STALE');
      const result = applyRanges(original, items, state.locks);
      if (result.content === original) { notice.value = t('unchanged'); return; }
      const stepId = uid();
      const isComment = items.some(comment) || !!undoStep?.commentId;
      if (isComment) {
        if (props.file.saving || props.file.unconfirmedSave || props.file.probingDisk) throw new Error('STALE');
        state.board.commentEdit = { id: stepId, noteId: items[0].id, undoId: undoStep?.id };
        try {
          await doc.verify();
          if (closed || blocked() || props.file.saving || original !== content() || snapshot !== JSON.stringify(items)
            || (!undoStep && items.some(item => item.scope !== sceneKey() || collides(item)))) throw new Error('STALE');
        } catch (error) {
          delete state.board.commentEdit;
          throw error;
        }
      }
      applying = true;
      emit('change', { original, content: result.content, file: props.file });
      if (content() !== result.content) {
        delete state.board.commentEdit;
        throw new Error('STALE');
      }
      if (isComment) {
        preview.value = '';
        await new Promise(resolve => emit('save-comment', resolve));
        if (closed) return; // the next mount will reconcile the durable intent
        if (props.file.savedContent !== result.content) {
          awaitingSave = { id: stepId, text: result.content };
          ready.value = false;
          report(new Error(t('commentPending')));
          showComments();
          return;
        }
      }
      const restored = finish(items, undoStep, markerTask, result, original, stepId);
      checked.value = [];
      if (restored || items.some(comment)) showComments(); else show();
      notice.value = t(undoStep ? 'undone' : 'applied');
      applying = false;
      if (content() !== result.content) update(content());
      void sync();
    } catch (error) { notice.value = error.code ? t(error.code) : t('syncError'); }
    finally { applying = busy.value = false; }
  }
  const acceptAll = () => {
    const items = selections().filter(x => x.status === 'ready' && !collides(x) && !check(x));
    if (!items.length) { notice.value = t('noSafe'); return; }
    return commit(items);
  };
  const undo = step => commit(step.inverse, step);
  async function restoreMarker(item) {
    if (!item.marker || item.status === 'running' || item.conflict || item.start !== item.end) return;
    const edit = { ...item, mode: 'insert', replacement: item.marker };
    await commit([edit], null, item);
  }
  return { state, safeText, referenceResolver, resolveContext, propose, verify: async () => {
    await Promise.all([doc.verify(), project.verify()]);
    if (closed || blocked()) throw new Error('STALE');
  }, prefs: Vue.toRef(project.state, 'prefs'), library: Vue.toRef(project.state, 'library'), ready, open, current, active, preview,
    captureChapter, reviewContext, chapterJob, savingChapter, reviseChapter, commentsOpen, comments, commentHistory, archived, draft, reviewable, oversize, beginComment, saveComment, showComments, resetComment, editComment,
    syncError, notice, sync, saveSpeaker, selectable, voicesReady, busy, pending, checked, batch, blocked, show, close, locate, annotate, beforeInput,
    libraryRef, generate, stopJob: cancel, collides, locked, run, stop, reject, remove, combine, cancelBatch, processBatch, diagnoseEdit, permitsPairReference,
    restore, check, commit, undo, acceptAll, reanchor, restoreMarker, convertMarker, recover, reload };
}
