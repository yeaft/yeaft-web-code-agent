import { useChatStore } from '../../stores/chat.js';
import { useCreationDocVersionsStore } from '../../stores/creation-doc-versions.js';
import { t } from '../../utils/i18n.js';
import { createInlineLibraryTransport, libraryReadResponse } from '../../utils/inline-library-io.js';
import { sourcePath, identity, rawOffset, normalize, sections, pinRange, relocate, patchSource,
  deniedPaths, collectReferences } from '../../utils/creation-references.js';

const uid = () => globalThis.crypto?.randomUUID?.() || `pin-${Date.now()}-${Math.random().toString(36).slice(2)}`;
const tr = key => t(`creation.ref.${key}`);
const maxBytes = 10 * 1024 * 1024;
const exceedsLimit = text => typeof text === 'string' && (text.length > maxBytes || new TextEncoder().encode(text).length > maxBytes);
const sha = value => /^[a-f0-9]{64}$/.test(value);
const snapshot = (file, card) => {
  const span = file && relocate(file, card.anchor);
  return span && { ...span, hash: file.contentHash, text: file.content.slice(span.start, span.end) };
};

/** Owned by the same keyed InlineDesk as the queue. Only the sidecar is
 * durable; file bytes are read through the current scoped workbench route. */
export function useReferenceWorkspace(props, flow, emit) {
  const { computed, watch, ref, reactive, shallowReactive } = Vue;
  const store = useChatStore();
  const chat = Vue.inject('workbench-store', null) || store;
  const safeWrite = computed(() => store.agents?.find(a => a.id === props.agentId)?.capabilities?.includes('creation_reference_safe_write'));
  const versions = useCreationDocVersionsStore();
  const transport = createInlineLibraryTransport(chat, window, sourcePath);
  const board = computed(() => flow.state.board);
  const cards = computed(() => board.value.cards);
  const library = flow.selectable;
  const paths = computed(() => [...new Set((props.workspaceFiles || []).map(x => sourcePath(x.relPath)).filter(Boolean))]);
  const once = reactive(new Map());
  const files = shallowReactive(new Map()), revisions = shallowReactive(new Map()), loading = reactive(new Set());
  const selections = shallowReactive(new Map()), pending = new Map();
  const oversized = reactive(new Set());
  const problem = ref(''), saving = ref(''), idea = ref(''), working = ref(''), note = ref('');
  const denied = computed(() => deniedPaths(board.value));
  const same = path => identity(path) === identity(props.filePath);
  const has = card => !closed && cards.value.includes(card);
  const visible = computed(() => board.value.tabs ? cards.value.filter(c => c.id === board.value.active) : cards.value);
  const busy = path => !paths.value.includes(path) || same(path) || props.sourceBusy?.(path);
  let closed = false, timer, savedTimer, generation = 0;
  const manuscript = computed(() => ({ content: props.file.content, contentHash: `draft:${props.file.bufferVersion}` }));
  const get = path => same(path) ? manuscript.value : files.get(path);
  const snapshots = new WeakMap(), outlines = new WeakMap();
  const view = card => {
    const file = get(card.path);
    if (!file) return null;
    const old = snapshots.get(card);
    if (old?.file === file && old.anchor === card.anchor) return old.value;
    const value = snapshot(file, card);
    snapshots.set(card, { file, anchor: card.anchor, value });
    return value;
  };
  function headings(card) {
    const file = get(card.path);
    if (card.anchor || !file) return [];
    if (!outlines.has(file)) outlines.set(file, sections(file.content));
    return outlines.get(file);
  }
  const read = async path => {
    if (closed || !paths.value.includes(path) || same(path)) return null;
    if (pending.has(path)) return pending.get(path);
    const request = transport.request(props, { type: 'read_file', filePath: path, creationReference: true })
      .then(reply => {
        if (reply.errorCode === 'REFERENCE_TOO_LARGE' || reply.size > maxBytes || exceedsLimit(reply.content)) {
          oversized.add(path);
          return null;
        }
        oversized.delete(path);
        const file = libraryReadResponse(reply, maxBytes);
        return sha(file?.contentHash) ? file : null;
      })
      .catch(() => null).finally(() => pending.delete(path));
    pending.set(path, request);
    return request;
  };
  async function refresh(path) {
    if (closed || loading.has(path) || same(path) || saving.value === path) return;
    loading.add(path);
    try {
      const file = await read(path);
      if (closed || saving.value === path || !cards.value.some(c => c.path === path)) return;
      const previous = files.get(path);
      if (previous?.contentHash !== file?.contentHash || previous?.mtimeMs !== file?.mtimeMs) files.set(path, file);
    } finally { loading.delete(path); }
  }
  async function refreshAll() {
    if (!flow.ready.value || !board.value.open || document.hidden) return;
    for (const path of new Set(visible.value.map(c => c.path))) await refresh(path);
  }
  watch(() => [flow.ready.value, board.value.open, board.value.active, board.value.tabs, paths.value], refreshAll);
  const activate = () => {
    clearInterval(timer);
    window.addEventListener('focus', refreshAll);
    timer = setInterval(refreshAll, 20000);
  };
  const deactivate = () => {
    clearInterval(timer);
    clearTimeout(savedTimer);
    window.removeEventListener('focus', refreshAll);
    generation++;
    if (working.value) flow.stopJob(working.value);
    working.value = '';
    transport.cancel();
    once.clear();
  };
  Vue.onMounted(activate);
  Vue.onActivated(activate);
  Vue.onDeactivated(deactivate);
  Vue.onBeforeUnmount(() => { closed = true; deactivate(); });

  function toggle() { board.value.open = !board.value.open; }
  function pin(path, anchor = null) {
    if (!paths.value.includes(path) || !flow.ready.value) return;
    const b = board.value;
    const existing = !anchor && cards.value.find(c => !c.anchor && c.path === path);
    if (!existing && cards.value.length >= 32) { problem.value = tr('limit'); return; }
    const card = existing || { id: uid(), path, anchor, title: '', policy: 'read', progress: '', folded: false, scroll: 0 };
    if (!existing) cards.value.push(card);
    card.folded = false;
    b.active = card.id;
    b.open = true;
    void refresh(path);
    return card.id;
  }
  function unpin(card) {
    if (!has(card) || card.edit || saving.value === card.path) return;
    if (working.value === card.id) flow.stopJob(card.id);
    cards.value.splice(cards.value.indexOf(card), 1);
    once.delete(card.id);
    selections.delete(card.id);
    if (!cards.value.some(c => c.path === card.path)) { files.delete(card.path); revisions.delete(card.path); }
    if (board.value.active === card.id) board.value.active = cards.value[0]?.id || '';
  }
  function move(id, index) {
    const list = cards.value, from = list.findIndex(c => c.id === id);
    if (from >= 0 && index >= 0 && index < list.length) list.splice(index, 0, ...list.splice(from, 1));
  }
  // For a pinned section its live heading is already the card title. Keep
  // the raw span (including the heading) for edits and offset all selections.
  function reader(card) {
    const snap = view(card);
    if (!snap || !card.anchor?.section) return snap;
    const heading = /^ {0,3}#{1,6}[ \t]+([^\r\n]*)(?:\r\n?|\n|$)/.exec(snap.text);
    if (!heading) return snap;
    return { ...snap, title: heading[1].trim(), start: snap.start + heading[0].length,
      text: snap.text.slice(heading[0].length) };
  }
  function select(card, el) {
    const snap = reader(card);
    if (!snap || normalize(snap.text) !== el.value) return;
    const start = snap.start + rawOffset(snap.text, el.selectionStart), end = snap.start + rawOffset(snap.text, el.selectionEnd);
    selections.set(card.id, { start, end, hash: snap.hash });
  }
  function selection(card) {
    const span = selections.get(card.id);
    if (!span || span.start === span.end || span.hash !== view(card)?.hash) { problem.value = tr('select'); return; }
    return span;
  }
  function clip(card, heading) {
    const file = get(card.path);
    const span = heading || selection(card);
    if (!span || !file) return;
    const anchor = pinRange(file, span.start, span.end, !!heading);
    if (anchor) pin(card.path, anchor);
  }
  function rebind(card, path) {
    if (!has(card) || card.edit || !paths.value.includes(path) || saving.value) return;
    // This is an explicit new whole-file pin. Do not transfer permissions,
    // body links or a pending AI response to the replacement.
    unpin(card);
    pin(path);
  }
  function locate(card) {
    const span = view(card);
    if (!span) return;
    const id = pin(card.path);
    Vue.nextTick(() => {
      const el = elements.get(id);
      if (!el) return;
      const text = get(card.path).content;
      const start = normalize(text.slice(0, span.start)).length;
      el.focus();
      el.setSelectionRange(start, start + normalize(span.text).length);
      const mirror = el.cloneNode();
      mirror.value = el.value.slice(0, start);
      mirror.style.cssText = `position:absolute;visibility:hidden;width:${el.offsetWidth}px;min-height:0;height:0`;
      el.parentElement.append(mirror);
      try { el.scrollTop = Math.max(0, mirror.scrollHeight - 36); } finally { mirror.remove(); }
    });
  }
  const elements = new Map();
  function mount(card, el) {
    if (!el) { elements.delete(card.id); return; }
    if (el !== elements.get(card.id)) {
      elements.set(card.id, el);
      Vue.nextTick(() => { el.scrollTop = card.scroll || 0; });
    }
  }
  function changePolicy(card, policy) {
    const path = identity(card.path);
    once.delete(card.id);
    if (policy === 'exclude') {
      if (!board.value.excluded.some(p => identity(p) === path)) board.value.excluded.push(card.path);
      for (const c of cards.value.filter(c => identity(c.path) === path)) { c.policy = 'read'; once.delete(c.id); }
    } else {
      card.policy = policy;
      card.approvedHash = policy === 'read' ? null : view(card)?.hash;
    }
  }
  const excluded = path => board.value.excluded.some(p => identity(p) === identity(path));
  const bound = path => (flow.library.value.items || []).some(row => identity(row.source?.path) === identity(path)
    || row.facts?.some(f => identity(f.origin?.path) === identity(path)));
  const available = computed(() => cards.value.filter(c => c.policy === 'auto' && !same(c.path) && !bound(c.path)
    && !denied.value.has(identity(c.path)) && !c.edit && c.approvedHash && view(c)?.hash === c.approvedHash)
    .map(c => ({ id: c.id, label: c.title || c.anchor?.title || c.path, aliases: [c.path], path: c.path })));
  const mentions = computed(() => ({ items: [...library.value.filter(r => !denied.value.has(identity(r.source?.path))), ...available.value] }));
  const grants = () => JSON.stringify([board.value.excluded, cards.value.map(c => [c.id, c.path, c.anchor, c.policy, c.approvedHash, !!c.edit])]);
  flow.referenceResolver.value = { grants, take() { const selected = new Map(once); once.clear(); return selected; },
    // The manuscript read and its writing metadata are independent requests.
    // Revalidate a mismatched base with a fresh, binding-scoped disk read.
    async matchesSaved(text) {
      const reply = await transport.request(props, { type: 'read_file', filePath: props.filePath });
      return !reply.error && !reply.truncated && !reply.isBinary && !reply.binary && reply.content === text;
    },
    collect: (request, selected, references) => collectReferences({ board: board.value, items: flow.library.value.items || [],
      once: selected, request, references, read: path => busy(path) ? null : read(path) }) };

  async function resolvePin(id) {
    if (!available.value.some(c => c.id === id)) return { references: [] };
    const signature = grants();
    const refs = await flow.referenceResolver.value.collect({ refIds: [id] }, new Set(), []);
    await flow.verify();
    return { references: signature === grants() ? refs.filter(r => r.id === id) : [] };
  }
  function edit(card, append = '') {
    if (!safeWrite.value) { problem.value = tr('upgrade'); return; }
    const snap = view(card);
    if (!snap || card.edit || busy(card.path) || !sha(snap.hash)) return;
    const draft = normalize(snap.text) + (append ? `\n${append}\n` : '');
    const bytes = new TextEncoder().encode(JSON.stringify([flow.state, draft])).length;
    if (bytes > 2800 * 1024) { problem.value = tr('quota'); return; }
    card.edit = { hash: snap.hash, draft };
  }
  async function save(card, undo = false) {
    if (!safeWrite.value) { problem.value = tr('upgrade'); return; }
    if (!has(card) || busy(card.path) || saving.value || (undo && card.edit)) return;
    const path = card.path, file = files.get(path), span = view(card), last = revisions.get(path);
    const draft = card.edit?.draft;
    if (!file || !sha(file.contentHash) || (undo ? last?.hash !== file.contentHash : !span || span.hash !== card.edit?.hash)) {
      problem.value = tr('stale'); return;
    }
    const patch = undo ? { content: last.before } : patchSource(file, span, draft);
    if (exceedsLimit(patch.content)) { problem.value = tr('tooLarge'); return; }
    if (patch.content === file.content) { delete card.edit; return; }
    saving.value = path;
    problem.value = '';
    try {
      await flow.verify();
      if (!safeWrite.value || !has(card) || busy(path) || card.path !== path || card.edit?.draft !== draft || file !== files.get(path)) throw new Error();
      const result = await transport.request(props, { type: 'write_file', filePath: path, content: patch.content, referenceWrite: true,
        requireTextTarget: true, expectedWritingLocks: [], expectedContentHash: file.contentHash,
        ...(Number.isFinite(file.mtimeMs) ? { expectedMtimeMs: file.mtimeMs } : {}),
        ...(Number.isFinite(file.size) ? { expectedSize: file.size } : {}) });
      if (result.recoveryFile) { problem.value = `${tr('recovered')} ${result.recoveryFile}`; return; }
      if (result.error || result.success === false || !sha(result.contentHash)) throw new Error();
      versions.handleDocVersionEvent(props.agentId, 'doc_versions_changed', { action: 'reference_write', creationId: props.creationId,
        bindingRevision: props.bindingRevision, filePath: path, headChanged: true, contentHash: result.contentHash,
        size: result.size, mtimeMs: result.mtimeMs });
      if (!has(card)) return;
      const updated = { content: patch.content, contentHash: result.contentHash, size: result.size, mtimeMs: result.mtimeMs };
      files.set(path, updated);
      if (undo) {
        revisions.delete(path);
        if (last.id === card.id) card.anchor = last.anchor;
      } else {
        revisions.set(path, { hash: result.contentHash, before: file.content, id: card.id, anchor: card.anchor });
        if (card.anchor) card.anchor = pinRange(updated, span.start, patch.end, card.anchor.section)
          || pinRange(updated, span.start, patch.end) || card.anchor;
        delete card.edit;
      }
      once.delete(card.id);
      card.policy = 'read';
      problem.value = tr('saved');
      clearTimeout(savedTimer);
      savedTimer = setTimeout(() => { if (problem.value === tr('saved')) problem.value = ''; }, 2500);
    } catch { problem.value = tr('stale'); }
    finally { saving.value = ''; void refresh(path); }
  }
  function link(card) {
    const span = props.selection;
    if (!span?.original || props.file.content.slice(span.start, span.end) !== span.original) { problem.value = tr('target'); return; }
    flow.state.baseline = props.file.content;
    card.link = { ...span };
    emit('dismiss');
  }
  watch(() => props.selection, pos => {
    if (!pos || !board.value.follow || !board.value.open) return;
    const match = cards.value.find(c => c.link && !c.link.conflict && c.link.start <= pos.start && pos.end <= c.link.end);
    if (match) { board.value.active = match.id; match.folded = false; }
  });
  function remember(text, fromComposer = false) {
    if (!text?.trim()) return;
    board.value.notes.unshift({ id: uid(), text });
    board.value.notesOpen = true;
    if (fromComposer) note.value = '';
  }
  async function explore(card) {
    if (working.value || excluded(card.path) || denied.value.has(identity(card.path)) || same(card.path)) return;
    const span = selection(card);
    if (!span) return;
    const epoch = ++generation;
    // Snapshot consent at click time. A later @ belongs to a different request,
    // even if the previous source read has not reached the provider yet.
    const signature = grants(), prompt = card.prompt || tr('ideas'), path = card.path;
    const refIds = [...(card.mentions || [])];
    const matches = () => JSON.stringify(refIds) === JSON.stringify(card.mentions || [])
      && (card.prompt || tr('ideas')) === prompt;
    working.value = card.id;
    const valid = () => epoch === generation && matches() && has(card) && working.value === card.id && signature === grants() && path === card.path;
    try {
      await flow.verify();
      const file = await read(path);
      if (!valid() || file?.contentHash !== span.hash || busy(path)) throw new Error();
      const selectedText = file.content.slice(span.start, span.end);
      const context = refIds.length
        ? await flow.resolveContext({ action: 'reference', selectedText, instruction: prompt, refIds }, valid)
        : { references: [], guidance: '' };
      if (!valid() || context.blocked) throw new Error();
      const result = await flow.generate({ id: card.id, mode: 'explore', selectedText, instruction: prompt,
        references: context.references, guidance: context.guidance });
      if (!flow.safeText(result)) throw new Error('Invalid response');
      if (valid()) card.result = { text: result, hash: span.hash, references: context.references };
    } catch { if (!closed) problem.value = tr('failed'); }
    finally { if (epoch === generation) working.value = ''; }
  }
  function use(card, queue) {
    if (!card.result || card.result.hash !== view(card)?.hash) { problem.value = tr('failed'); return; }
    problem.value = propose(card.result.text, queue);
  }
  function propose(text, queue) {
    const pos = props.selection;
    if (!pos || props.file.content.slice(pos.start, pos.end) !== pos.original) return tr('target');
    const instruction = tr('reuse') + '\n' + text;
    if (queue && new TextEncoder().encode(instruction).length > 4096) return tr('shorten');
    if (!flow.propose(text, pos.start, pos.end, queue, instruction)) return tr('unavailable');
    return queue ? tr('queued') : '';
  }
  const targetExcerpt = computed(() => {
    const pos = props.selection;
    if (!pos) return '';
    if (pos.original) return Array.from(pos.original.slice(0, 40)).slice(0, 18).join('');
    const text = props.file.content;
    const before = Array.from(text.slice(Math.max(0, pos.start - 20), pos.start)).slice(-9).join('');
    const after = Array.from(text.slice(pos.start, pos.start + 20)).slice(0, 9).join('');
    return before + '│' + after;
  });
  return reactive({ board, available, mentions, resolvePin, visible, paths, files, oversized, revisions, saving, once, problem, working, idea, note, library, denied, targetExcerpt,
    syncError: flow.syncError, prefs: flow.prefs, target: computed(() => props.selection), tr, same, busy, view, reader, toggle,
    pin, unpin, move, select, hasSelection: c => { const s = selections.get(c.id); return s && s.start !== s.end && s.hash === view(c)?.hash; }, clip, rebind, locate, mount, changePolicy, excluded, bound, refreshAll, refresh,
    edit, save, link, jump: card => emit('locate', card.link), remember, explore, use, propose,
    cancel: id => { if (working.value === id) { generation++; working.value = ''; flow.stopJob(id); } }, headings });
}
