import { useCreationsStore } from '../../stores/creations.js';
import { t } from '../../utils/i18n.js';
import { attachCreationExcerpt } from '../../utils/creation-library-mentions.js';
import { useInlineWorkflow, writingDelta } from '../../utils/inline-workflow.js';
import { inlineActionById, setWritingTarget } from '../../utils/inline-actions.js';
import PaneResizeHandle, { paneSplitStyle } from '../PaneResizeHandle.js';
import NavigationIcon from '../NavigationIcon.js';
import ReferencePanel from './ReferencePanel.js';
import { useReferenceWorkspace } from './reference-workspace.js';
import InlineLibrary from './InlineLibrary.js';

const queueSplit = { minSize: 96, minRemaining: 96, defaultSize: 200 };

export default {
  name: 'InlineDesk', components: { InlineLibrary, PaneResizeHandle, NavigationIcon, ReferencePanel },
  props: {
    agentId: String, creationId: String, bindingRevision: String, filePath: String, modelSessionId: String,
    category: String, routeKey: String, resumeViewKey: String, file: Object, disabled: Boolean,
    editor: Object, selection: Object, markdownPaths: Array, workspaceFiles: Array, sourceBusy: Function, reading: Boolean,
  },
  emits: ['change', 'resume', 'locate', 'dismiss', 'save-comment'],
  setup(props, { emit }) {
    const tr = key => t(`creation.writing.${key}`);
    const flow = useInlineWorkflow(props, useCreationsStore(), emit, tr);
    const { state, prefs, current, notice } = flow;
    const refs = useReferenceWorkspace(props, flow, emit);
    const queuePaneId = `writing-queue-${Vue.useId()}`;
    const queueSize = Vue.computed(() => Number.isInteger(state.board.queueHeight) ? state.board.queueHeight : queueSplit.defaultSize);
    const queueStyle = Vue.computed(() => paneSplitStyle(queueSize.value, queueSplit));
    const label = item => item.kind === 'comment' ? tr('comment') : inlineActionById(item.action) ? t(`creation.actions.${item.action}`) : item.action;
    const commentBox = Vue.ref(null);
    Vue.watch(() => [flow.open.value, flow.commentsOpen.value, flow.draft.value, current.value], () => {
      if (flow.open.value && flow.commentsOpen.value && !current.value) Vue.nextTick(() => commentBox.value?.focus());
    }, { flush: 'post' });
    const delta = Vue.computed(() => current.value?.status === 'ready' ? writingDelta(current.value) : { add: 0, del: 0 });
    const exceeds = Vue.computed(() => prefs.value.chapterBudget != null && state.net + delta.value.add - delta.value.del > prefs.value.chapterBudget);
    const send = ({ references }) => {
      const ok = references.every(ref => attachCreationExcerpt(props.routeKey, ref));
      notice.value = tr(ok ? 'sent' : 'noComposer');
    };
    const line = item => props.file.content.slice(0, item.start).split(/\r\n|\r|\n/).length;
    // Export only the live editor value, never the temporary preview DOM or sidecar.
    const exportDraft = () => {
      const url = URL.createObjectURL(new Blob([props.file.content], { type: 'text/plain;charset=utf-8' }));
      try {
        const link = document.createElement('a');
        link.download = props.filePath.split(/[\\/]/).at(-1);
        link.href = url;
        link.click();
      } finally { setTimeout(() => URL.revokeObjectURL(url), 1000); }
    };
    async function copyDraft() {
      try { await navigator.clipboard.writeText(props.file.content); notice.value = t('common.copied'); }
      catch { notice.value = t('creation.canvas.selectionCopyFailed'); }
    }
    return { ...flow, refs, tr, label, commentBox, setWritingTarget, delta, exceeds, send, line, exportDraft, copyDraft, queuePaneId, queueSize, queueSplit, queueStyle };
  },
  template: `
    <div class="writing-rail" :class="{ 'has-board': !reading && ready && state.board.open, 'has-queue': open, 'pane-split': !reading && ready && state.board.open && open }" :style="queueStyle">
    <ReferencePanel v-if="!reading && ready && state.board.open" :desk="refs" />
    <PaneResizeHandle v-if="!reading && ready && state.board.open && open" class="writing-queue-resize" horizontal pane="next"
      v-bind="queueSplit" :controls="queuePaneId" :label="tr('title')"
      :model-value="queueSize" @update:model-value="state.board.queueHeight = $event" />
    <aside v-show="open" :id="queuePaneId" class="writing-desk" :inert="busy && !!state.board.commentEdit" :aria-label="tr(commentsOpen ? 'comments' : 'title')" @keydown.esc.stop="close">
      <header class="writing-bar">
        <button v-if="commentsOpen" type="button" class="btn-ghost" @click="showComments"><NavigationIcon :name="current ? 'back' : 'comment'" /> {{ tr('comments') }} · {{ comments.length }}</button>
        <button v-else type="button" class="btn-ghost" @click="show()">{{ tr('title') }} · {{ pending.length }}</button>
        <button v-if="current?.status === 'ready'" type="button" class="btn-primary writing-accept"
          :disabled="busy || blocked() || !!check(current) || collides(current)" @click="commit([current])">{{ tr('accept') }}</button>
        <small v-else-if="!commentsOpen">{{ tr('net') }} {{ state.net }}<span v-if="prefs.chapterBudget != null"> / {{ prefs.chapterBudget }}</span></small>
        <button type="button" class="btn-ghost" :aria-label="tr('close')" :title="tr('close')" @click="close"><NavigationIcon name="close" /></button>
      </header>
      <div v-if="syncError" role="alert">{{ tr('syncError') }} {{ syncError }}
        <button class="btn-secondary" @click="sync">{{ tr('retry') }}</button>
        <button class="btn-ghost" @click="recover">{{ tr('recover') }}</button>
        <button class="btn-ghost" @click="reload">{{ tr('reload') }}</button>
      </div>
      <p v-else-if="!ready" role="status">{{ tr('loading') }}</p>
      <p v-if="notice" role="status">{{ notice }}</p>
      <template v-if="ready">
        <div v-if="current" :key="current.id" class="writing-task">
          <div class="writing-row">
            <button type="button" class="btn-ghost" @click="locate(current)">L{{ line(current) }} · {{ label(current) }}</button>
            <small>{{ tr(current.mode) }} · {{ tr(current.status) }}</small>
          </div>
          <div v-if="current.conflict" role="alert">
            {{ tr('BASELINE_CONFLICT') }}
            <button class="btn-secondary" @click="reanchor(current)">{{ tr('reselect') }}</button>
          </div>
          <div v-if="commentsOpen && collides(current)" role="alert">{{ tr('commentOverlap') }}</div>
          <div v-else-if="collides(current) && current.status !== 'paused'" role="alert">
            {{ tr('OVERLAP') }} <button class="btn-secondary" @click="combine(current)">{{ tr('merge') }}</button>
            <button v-if="current.status !== 'running'" class="btn-secondary" @click="current.status = 'paused'; show()">{{ tr('skip') }}</button>
          </div>
          <button v-if="current.status === 'paused'" class="btn-secondary" @click="current.status = 'pending'">{{ tr('resume') }}</button>
          <p v-if="locked(current)" role="alert">{{ tr('LOCKED') }}</p>
          <p v-if="current.error" role="alert">{{ current.error }}</p>
          <div v-if="current.status === 'choose'" class="writing-row">
            <button v-for="person of current.candidates" :key="person.id" class="btn-secondary" @click="setWritingTarget(current, person.id); run(current, true)">{{ person.label }}</button>
            <button class="btn-secondary" @click="current.textOnly = true; run(current, true)">{{ tr('bodyOnly') }}</button>
          </div>
          <template v-if="commentsOpen">
            <blockquote class="comment-quote">{{ current.original }}</blockquote>
            <textarea :value="current.instruction" @input="editComment(current, $event.target.value)" :aria-label="tr('comment')" maxlength="1000" rows="3" :disabled="busy || current.status === 'running'"></textarea>
            <p v-if="oversize(current)" role="alert">{{ tr('commentLimit') }}</p>
          </template>
          <details v-else :open="current.status === 'pending'">
            <summary>{{ tr('intent') }}</summary>
            <blockquote>{{ current.original }}</blockquote>
            <textarea v-model="current.instruction" :aria-label="tr('intent')" rows="4" :disabled="current.status === 'running'"></textarea>
          </details>
          <details>
            <summary>{{ tr('refs') }} {{ current.references?.length || 0 }}</summary>
            <p>{{ current.guidance }}</p>
            <div v-for="r in current.references" :key="r.id"><strong>{{ r.label }} · {{ r.source }}</strong><blockquote>{{ r.text }}</blockquote></div>
            <label><input type="checkbox" v-model="current.textOnly" />{{ tr('bodyOnly') }}</label>
            <label v-if="refs.mentions.items.some(x => x.kind === 'character') || current.targetId">{{ tr('target') }}
              <select :value="current.targetId || ''" @change="setWritingTarget(current, $event.target.value)"><option value="">{{ tr('auto') }}</option><option v-for="c of refs.mentions.items.filter(x => x.kind === 'character')" :value="c.id" :key="c.id">{{ c.label }}</option></select>
            </label>
            <button class="btn-ghost" @click="current.refIds = undefined">{{ tr('auto') }}</button>
            <label v-for="r in refs.mentions.items" :key="r.id" class="writing-check">
              <input type="checkbox" :checked="(current.refIds || current.references?.map(x => x.id) || []).includes(r.id)"
                @change="current.refIds = [...new Set([...(current.refIds || current.references?.map(x => x.id) || []).filter(id => id !== r.id), ...($event.target.checked ? [r.id] : [])])]" />{{ r.label }}
            </label>
          </details>
          <template v-if="current.status === 'diagnosed'">
            <blockquote>{{ current.diagnosis }}</blockquote>
            <button class="btn-primary" @click="diagnoseEdit(current)">{{ tr('follow') }}</button>
            <button class="btn-ghost" @click="send({references:[{id: current.id, label: tr('diagnose'), text: current.diagnosis}]})">{{ tr('discuss') }}</button>
          </template>
          <template v-if="current.status === 'ready'">
            <div class="writing-row">
              <button v-for="mode in ['read','diff','original']" class="btn-ghost" :key="mode" :aria-pressed="preview === mode" :disabled="current.conflict" @click="preview = mode">{{ tr(mode) }}</button>
              <small>+{{ delta.add }} −{{ delta.del }}</small>
            </div>
            <details @toggle="$event.target.open && (preview = '')"><summary>{{ tr('manual') }}</summary>
              <textarea rows="5" v-model="current.replacement" @input="current.reviewed = false" :aria-label="tr('manual')"></textarea>
            </details>
            <label v-if="state.locks.some(x => x.level === 'meaning')"><input type="checkbox" v-model="current.reviewed" />{{ tr('reviewed') }}</label>
            <p v-if="check(current)" role="alert">{{ tr(check(current)) }}</p>
            <div v-if="exceeds" role="alert">{{ tr('exceeds') }} <button class="btn-ghost" @click="current.feedback = tr('compress'); run(current, true)">{{ tr('compress') }}</button></div>
          </template>
          <div v-if="current.status === 'running'" class="writing-row" role="status">
            {{ tr('running') }} <button class="btn-secondary" @click="stop(current)">{{ tr('cancel') }}</button>
          </div>
          <template v-else>
            <input v-if="current.versions.length" v-model="current.feedback" :placeholder="tr('feedback')" :aria-label="tr('feedback')" @keydown.enter.exact="!$event.isComposing && run(current, true)" />
            <div class="writing-row">
              <button class="btn-secondary" :disabled="current.conflict || busy || collides(current) || locked(current) || (commentsOpen && (!safeText(current.instruction) || oversize(current)))" @click="run(current, true)">{{ tr(commentsOpen && current.status !== 'ready' ? 'reviewComment' : current.versions.length ? 'refine' : 'run') }}</button>
              <button v-if="!commentsOpen || current.status === 'ready'" class="btn-ghost" @click="reject(current)">{{ tr(commentsOpen ? 'discardProposal' : 'reject') }}</button>
              <button v-if="commentsOpen" class="btn-ghost" :disabled="busy" @click="resetComment(current, 'resolved')">{{ tr('resolve') }}</button>
              <button v-if="current.marker && current.start === current.end && !current.conflict" class="btn-ghost" @click="restoreMarker(current)">{{ tr('literal') }}</button>
              <button class="btn-ghost" :disabled="busy" @click="remove(current)">{{ tr(commentsOpen ? 'deleteComment' : 'delete') }}</button>
            </div>
          </template>
          <details v-if="current.versions.length"><summary>{{ tr('versions') }} · {{ current.versions.length }}</summary>
            <article v-for="(v,i) in current.versions" :key="i"><small>{{ v.instruction }} {{ v.feedback }}</small><blockquote>{{ v.text }}</blockquote>
              <button class="btn-secondary" :disabled="current.status === 'running'" @click="restore(current,v)">{{ tr('restore') }}</button>
            </article>
          </details>
        </div>
        <template v-else-if="commentsOpen">
          <form v-if="draft" class="comment-form" @submit.prevent="saveComment">
            <blockquote class="comment-quote">{{ draft.original }}</blockquote>
            <textarea ref="commentBox" v-model="draft.instruction" :aria-label="tr('comment')" rows="3" maxlength="1000" :placeholder="tr('commentHint')"
              @keydown.enter="!$event.isComposing && ($event.ctrlKey || $event.metaKey) && ($event.preventDefault(), saveComment())"></textarea>
            <div v-if="draft.conflict" role="alert">{{ tr('commentChanged') }}
              <button v-if="selection?.original" type="button" class="btn-secondary" @click="Object.assign(draft, selection, { conflict: false })">{{ tr('reselect') }}</button>
            </div>
            <div class="writing-row">
              <button class="btn-primary" type="submit" :disabled="busy || blocked() || draft.conflict || !safeText(draft.instruction)">{{ tr('saveComment') }}</button>
              <button class="btn-ghost" type="button" @click="draft = null; reading && close()">{{ tr('cancel') }}</button>
            </div>
          </form>
          <template v-if="!reading">
            <div v-if="!draft" class="writing-row">
              <button v-if="batch" class="btn-secondary" @click="cancelBatch">{{ tr('cancel') }}</button>
              <button v-else-if="comments.length" class="btn-primary" :disabled="busy || blocked() || !reviewable.length" @click="processBatch(false, true)">{{ tr('reviewComments') }} · {{ reviewable.length }}</button>
              <button v-if="selection?.original?.trim()" class="btn-ghost" @click="beginComment(selection)">{{ tr('addComment') }}</button>
            </div>
            <small v-if="!draft">{{ tr('commentGuide') }}</small>
            <button type="button" class="btn-ghost writing-comment" v-for="item of comments" :key="item.id" @click="locate(item)">
              <small>L{{ line(item) }} · {{ tr(item.conflict ? 'conflict' : locked(item) ? 'LOCKED' : collides(item) ? 'overlap' : item.status) }}</small>
              <span class="comment-quote">{{ item.original }}</span><span>{{ item.instruction }}</span>
            </button>
            <button v-if="commentHistory.length" class="btn-secondary" :disabled="busy" @click="undo(commentHistory.at(-1))">{{ tr('undoComment') }}</button>
            <details v-if="archived.length"><summary>{{ tr('resolved') }} · {{ archived.length }}</summary>
              <article v-for="item in archived" :key="item.id">
                <blockquote class="comment-quote">{{ item.original }}</blockquote><p>{{ item.instruction }}</p>
                <button v-if="item.status === 'resolved'" class="btn-secondary" @click="resetComment(item, 'noted')">{{ tr('reopen') }}</button>
                <small v-else>{{ tr(item.status) }}</small>
                <button class="btn-ghost" @click="remove(item)">{{ tr('deleteComment') }}</button>
              </article>
            </details>
          </template>
        </template>
        <template v-else>
          <div v-if="pending.length" class="writing-row">
            <button v-if="batch" class="btn-secondary" @click="cancelBatch">{{ tr('cancel') }}</button>
            <template v-else>
              <button class="btn-primary" @click="processBatch()">{{ tr(checked.length ? 'selected' : 'all') }}</button>
              <button class="btn-ghost" :disabled="!selection || selection.start === selection.end" @click="processBatch(true)">{{ tr('selection') }}</button>
              <button class="btn-secondary" :disabled="busy || blocked()" @click="acceptAll">{{ tr('acceptAll') }}</button>
            </template>
          </div>
          <p v-else>{{ tr('empty') }}</p>
          <div class="writing-list" v-for="item of pending" :key="item.id">
            <input type="checkbox" v-model="checked" :value="item.id" :aria-label="label(item)" />
            <button class="btn-ghost" @click="locate(item)">
              <strong>L{{ line(item) }} · {{ label(item) }}</strong>
              <small>{{ tr(item.conflict ? 'conflict' : item.status !== 'paused' && collides(item) ? 'overlap' : item.status) }}</small>
              <span>{{ item.original || item.instruction }}</span>
            </button>
          </div>
          <div v-for="(lock,i) in state.locks" :key="lock.id" class="writing-row">
            <span>{{ tr(lock.level) }} · {{ lock.original.slice(0,24) }}</span>
            <button class="btn-ghost" @click="state.locks.splice(i,1)">{{ tr('unlock') }}</button>
          </div>
          <button v-if="state.history.length" class="btn-secondary" :disabled="busy" @click="undo(state.history.at(-1))">{{ tr('undo') }}</button>
          <details v-if="state.tasks.length"><summary>{{ tr('history') }}</summary>
            <div v-for="item in state.tasks.filter(x => ['rejected','accepted'].includes(x.status))" :key="item.id">
              <strong>{{ tr(item.status) }} · {{ label(item) }}</strong><p>{{ item.instruction }}</p><blockquote>{{ item.replacement || item.diagnosis }}</blockquote>
              <button v-if="item.status === 'rejected'" class="btn-ghost" @click="reanchor(item)">{{ tr('reselect') }}</button>
              <button class="btn-ghost" @click="remove(item)">{{ tr('delete') }}</button>
            </div>
          </details>
          <label><input type="checkbox" :checked="prefs.autoShow !== false" @change="prefs.autoShow = $event.target.checked" />{{ tr('autoShow') }}</label>
          <div class="writing-row">
            <button class="btn-ghost" @click="copyDraft">{{ tr('copyDraft') }}</button>
            <button class="btn-ghost" @click="exportDraft">{{ tr('exportDraft') }}</button>
          </div>
        </template>
        <InlineLibrary v-show="!commentsOpen" ref="libraryRef" :denied="refs.denied" :pins="refs.available" :resolve-pin="refs.resolvePin" :agent-id="agentId" :creation-id="creationId" :binding-revision="bindingRevision" :file-path="filePath"
          :category="category" :fiction="prefs.fiction === true" :selection="selection?.original || ''" :selection-start="selection?.start" :markdown-paths="markdownPaths"
          :content="file.content" :route-key="routeKey" :library="library" :selectable="selectable" :generate="generate" @send-reference="send" />
      </template>
    </aside>
    </div>
  `,
};
