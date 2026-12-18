import NavigationIcon from '../NavigationIcon.js';
import { t } from '../../utils/i18n.js';

// Notes belong to the manuscript; only explicitly saved templates are project-wide.
export default {
  name: 'ReferenceNotes',
  components: { NavigationIcon },
  props: { desk: { type: Object, required: true } },
  setup({ desk }) {
    const { tr } = desk;
    const board = Vue.toRef(desk, 'board'), prefs = Vue.toRef(desk, 'prefs');
    const title = Vue.ref(''), manage = Vue.ref(false), editing = Vue.ref('');
    const composing = Vue.ref(false), input = Vue.ref(null);
    const showComposer = Vue.computed(() => composing.value || !!desk.note || !board.value.notes.length);
    function startNote() {
      composing.value = true;
      panel.value.scrollTop = 0;
      Vue.nextTick(() => input.value?.focus({ preventScroll: true }));
    }
    const message = Vue.ref(''), messageId = Vue.ref(''), panel = Vue.ref(null);
    const presets = ['plan','interview','research','profile','article','scene'];
    const templates = Vue.computed(() => prefs.value.referenceTemplates || []);
    function feedback(text, id = '') {
      message.value = text;
      messageId.value = id;
    }
    function save(event) {
      if (event.isComposing || !desk.note.trim()) return;
      desk.remember(desk.note, true);
      composing.value = false;
      manage.value = false;
      feedback('');
    }
    function choose(event) {
      const picker = event.target, key = picker.value;
      picker.value = '';
      feedback('');
      if (key === 'manage') { manage.value = true; return; }
      const text = presets.includes(key) ? tr(key + 'Text') : templates.value[Number(key)]?.text;
      if (!text) return;
      const next = desk.note ? desk.note + '\n' + text : text;
      if (next.length > 16000) return feedback(tr('noteLimit'));
      desk.note = next;
      manage.value = false;
    }
    function addTemplate() {
      if (!title.value.trim() || !desk.note.trim()) return;
      (prefs.value.referenceTemplates ||= []).push({ title: title.value.trim(), text: desk.note });
      title.value = '';
    }
    async function copy(item) {
      try { await navigator.clipboard.writeText(item.text); feedback(t('common.copied'), item.id); }
      catch { feedback(tr('copyFailed'), item.id); }
    }
    Vue.watch(() => board.value.notes[0]?.id, () => {
      if (panel.value) panel.value.scrollTop = 0;
    });
    return { board, tr, templates, presets, title, manage, editing, panel, input, startNote, showComposer,
      message, messageId, feedback, choose, save, copy, addTemplate };
  },
  template: `
    <section ref="panel" class="ref-notes" :class="{ expanded: board.notesOpen }"
      @keydown.esc.stop="manage ? manage = false : board.notesOpen = false">
      <header class="ref-notes-head">
        <button type="button" class="btn-ghost ref-notes-toggle" :aria-expanded="!!board.notesOpen" @click="board.notesOpen = !board.notesOpen">
          <NavigationIcon name="idea" />{{ tr('notes') }}<small v-if="board.notes.length">{{ board.notes.length }}</small>
          <NavigationIcon :name="board.notesOpen ? 'down' : 'chevron'" :size="14" />
        </button>
        <button v-if="board.notesOpen && !showComposer" type="button" class="btn-ghost ref-new" @click="startNote"><NavigationIcon name="add" :size="14" />{{ tr('newNote') }}</button>
      </header>
      <div v-if="board.notesOpen" class="ref-notes-body">
        <template v-if="showComposer">
          <small>{{ tr('noteScope') }}</small>
          <textarea ref="input" v-model="desk.note" rows="2" maxlength="16000" :placeholder="tr('noteHint')" :aria-label="tr('notes')"
            @keydown.ctrl.enter.prevent.stop="save" @keydown.meta.enter.prevent.stop="save"></textarea>
          <div class="ref-row ref-note-actions">
            <select :aria-label="tr('templates')" @change="choose">
              <option value="" disabled selected>{{ tr('templates') }}</option>
              <option v-for="k of presets" :key="k" :value="k">{{ tr(k) }}</option>
              <optgroup v-if="templates.length" :label="tr('manageTemplates')">
                <option v-for="(item,i) of templates" :key="i" :value="String(i)">{{ item.title }}</option>
              </optgroup>
              <option value="manage">{{ tr(desk.note.trim() ? 'make' : 'manageTemplates') }}…</option>
            </select>
            <button type="button" class="btn-secondary ref-remember" :disabled="!desk.note.trim()" @click="save">{{ tr('keep') }}</button>
          </div>
          <small v-if="message && !messageId" role="status">{{ message }}</small>
          <div v-if="manage" class="ref-template-tools">
            <small>{{ tr('templateHint') }}</small>
            <div class="ref-row">
              <input v-model="title" maxlength="100" :placeholder="tr('templateName')" :aria-label="tr('templateName')" />
              <button type="button" class="btn-secondary" :disabled="!title.trim() || !desk.note.trim()" @click="addTemplate">{{ tr('make') }}</button>
            </div>
            <div v-for="(item,i) of templates" :key="i" class="ref-row">{{ item.title }}
              <button type="button" class="btn-ghost" :aria-label="tr('ignore') + ': ' + item.title" @click="templates.splice(i,1)">{{ tr('ignore') }}</button>
            </div>
            <button type="button" class="btn-ghost" @click="manage = false">{{ tr('finish') }}</button>
          </div>
        </template>
        <article class="ref-note" v-for="(item,i) of board.notes" :key="item.id">
          <textarea v-if="editing === item.id" v-model="item.text" :aria-label="tr('noteEdit')" rows="3"></textarea>
          <p v-else>{{ item.text }}</p>
          <div class="ref-row">
            <button type="button" class="btn-ghost" @click="copy(item)">{{ tr('copy') }}</button>
            <button type="button" class="btn-ghost" @click="editing = editing === item.id ? '' : item.id">{{ tr(editing === item.id ? 'finish' : 'noteEdit') }}</button>
            <button type="button" class="btn-ghost" v-if="editing === item.id" @click="board.notes.splice(i,1); editing = ''">{{ tr('ignore') }}</button>
          </div>
          <small v-if="message && messageId === item.id" role="status">{{ message }}</small>
          <small v-if="!desk.target">{{ tr('target') }}</small>
          <template v-else>
            <small class="ref-note-target">{{ tr(desk.target.start === desk.target.end ? 'atCursor' : 'atSelection') }} · {{ desk.targetExcerpt }}</small>
            <div class="ref-row">
              <button type="button" class="btn-secondary ref-note-preview" :disabled="!item.text.trim()" @click="feedback(desk.propose(item.text,false),item.id)">{{ tr('propose') }}</button>
              <button type="button" class="btn-ghost ref-note-queue" :disabled="!item.text.trim()" @click="feedback(desk.propose(item.text,true),item.id)">{{ tr('queue') }}</button>
            </div>
          </template>
        </article>
      </div>
    </section>`,
};
