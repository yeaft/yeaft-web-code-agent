import NavigationIcon from '../NavigationIcon.js';
import PaneResizeHandle, { paneSplitStyle } from '../PaneResizeHandle.js';
import ReferenceNotes from './ReferenceNotes.js';

export default {
  name: 'ReferencePanel',
  components: { NavigationIcon, PaneResizeHandle, ReferenceNotes },
  props: { desk: { type: Object, required: true } },
  setup(props) {
    const { tr } = props.desk;
    const pick = Vue.ref(''), settings = Vue.ref(false);
    const notesId = 'creation-notes-' + Vue.useId();
    const actions = ['ideas','alternatives','outcome','logic','missing','motive','outline','summary','conflicts'];
    const label = card => card.title || props.desk.reader(card)?.title || card.anchor?.title || card.path.split('/').at(-1);
    function reorder(e, index) {
      if (!e.dataTransfer.types.includes('application/x-creation-pin')) return;
      e.stopPropagation();
      props.desk.move(e.dataTransfer.getData('application/x-creation-pin'), index);
    }
    const split = { minSize: 64, minRemaining: 64, defaultSize: 232 };
    const board = Vue.toRef(props.desk, 'board');
    const height = Vue.computed(() => Number.isInteger(board.value.notesHeight) ? board.value.notesHeight : split.defaultSize);
    const style = Vue.computed(() => paneSplitStyle(height.value, split));
    return { tr, board, pick, actions, settings, notesId, label, reorder, split, height, style };
  },
  template: `
    <aside class="reference-panel pane-split" :style="style" :aria-label="tr('title')" @keydown.esc.stop="settings ? settings = false : desk.toggle()">
      <div class="ref-library">
      <header class="ref-bar">
        <strong>{{ tr('title') }} <small v-if="board.cards.length">{{ board.cards.length }}</small></strong>
        <button type="button" class="btn-ghost ref-layout" @click="board.tabs = !board.tabs">{{ tr(board.tabs ? 'cards' : 'tabs') }}</button>
        <button type="button" class="btn-ghost ref-refresh" :aria-label="tr('refresh')" :title="tr('refresh')" @click="desk.refreshAll()"><NavigationIcon name="refresh" /></button>
        <button type="button" class="btn-ghost ref-config" :aria-expanded="settings" :aria-label="tr('settings')" :title="tr('settings')" @click="settings = !settings"><NavigationIcon name="settings" /></button>
        <button type="button" class="btn-ghost" :aria-label="tr('close')" :title="tr('close')" @click="desk.toggle()"><NavigationIcon name="close" /></button>
      </header>
      <div v-if="settings" class="ref-settings">
        <label><input type="checkbox" v-model="board.follow" />{{ tr('follow') }}</label>
        <button v-for="(path,i) of board.excluded" :key="path" class="btn-secondary" @click="board.excluded.splice(i,1)">{{ tr('allow') }} · {{ path }}</button>
      </div>
      <div class="ref-add">
        <select v-model="pick" :aria-label="tr('open')" @change="desk.pin(pick); pick = ''">
          <option value="" disabled>＋ {{ tr('open') }}</option>
          <option v-for="path of desk.paths" :key="path" :value="path">{{ path }}</option>
        </select>
      </div>
      <p v-if="desk.syncError" role="alert">{{ desk.syncError }}</p>
      <div v-if="desk.problem" class="ref-notice" role="status">{{ desk.problem }} <button class="btn-ghost" :aria-label="tr('close')" @click="desk.problem = ''">×</button></div>
      <small v-if="!board.cards.length" class="ref-empty">{{ tr('hint') }}</small>
      <div class="ref-tabs" v-if="board.tabs">
        <button v-for="c of board.cards" :key="c.id" class="btn-ghost" :aria-pressed="c.id === board.active" @click="board.active = c.id">{{ label(c) }}</button>
      </div>
      <article v-for="c of desk.visible" :key="c.id" class="ref-card" :data-progress="c.progress" :class="{linked: c.id === board.active && board.follow}"
        @dragover.prevent @drop.prevent="reorder($event, board.cards.indexOf(c))">
        <div class="ref-row ref-card-heading">
          <button type="button" class="btn-ghost ref-fold" :aria-expanded="!c.folded" :title="c.path" draggable="true"
            @dragstart="$event.dataTransfer.setData('application/x-creation-pin', c.id)" @click="c.folded = !c.folded"><NavigationIcon :name="c.folded ? 'chevron' : 'down'" :size="14" /><span>{{ label(c) }}</span></button>
          <select class="ref-progress" v-model="c.progress" :aria-label="tr('progress')">
            <option value="">{{ tr('progress') }}</option><option v-for="k of ['next','now','done']" :key="k" :value="k">{{ tr(k) }}</option>
          </select>
        </div>
        <template v-if="!c.folded">
          <button v-if="c.anchor && !c.edit && desk.view(c)" type="button" class="btn-ghost ref-source" @click="desk.locate(c)"
            :aria-label="tr('source') + ': ' + c.path" :title="tr('source')">{{ c.path }} <span aria-hidden="true">↗</span></button>
          <small class="ref-path" v-else-if="c.anchor || c.title">{{ c.path }}</small>
          <template v-if="c.edit">
            <label>{{ tr('editing') }} {{ c.path }}<textarea class="ref-text ref-edit" v-model="c.edit.draft" :disabled="!!desk.saving" @keydown.ctrl.s.prevent.stop="desk.save(c)"></textarea></label>
            <div class="ref-row">
              <button class="btn-primary ref-save" :disabled="!!desk.saving || desk.busy(c.path) || desk.view(c)?.hash !== c.edit.hash" @click="desk.save(c)">{{ tr('save') }}</button>
              <button class="btn-secondary" :disabled="!!desk.saving" @click="delete c.edit">{{ tr('discard') }}</button>
            </div>
            <span v-if="desk.view(c)?.hash !== c.edit.hash" role="alert">{{ tr('stale') }}</span>
          </template>
          <template v-else-if="desk.view(c)">
            <textarea class="ref-text" readonly rows="3" :aria-label="label(c)" :ref="el => desk.mount(c, el)" :value="desk.reader(c).text"
              @scroll="c.scroll = $event.target.scrollTop" @select="desk.select(c, $event.target)" @mouseup="desk.select(c, $event.target)"></textarea>
            <div class="ref-row ref-commands">
              <button v-if="desk.hasSelection(c)" class="btn-ghost ref-clip" @mousedown.prevent @click="desk.clip(c)">{{ tr('clip') }}</button>
              <select v-if="!c.anchor && desk.headings(c).length" class="ref-headings" :aria-label="tr('section')"
                @change="desk.clip(c, desk.headings(c)[$event.target.value]); $event.target.value = ''">
                <option value="">{{ tr('section') }}</option><option v-for="(h,i) of desk.headings(c)" :key="h.start" :value="i">{{ i+1 }} · {{ h.title }}</option>
              </select>
              <button v-if="!desk.same(c.path)" class="btn-ghost ref-start-edit" :disabled="desk.busy(c.path)" @click="desk.edit(c)">{{ tr('edit') }}</button>
              <button v-if="desk.revisions.get(c.path)?.id === c.id" class="btn-ghost" @click="desk.save(c,true)">{{ tr('undo') }}</button>
            </div>
            <details class="ref-policy" v-if="!desk.same(c.path)">
              <summary>{{ tr('context') }} · {{ tr(desk.excluded(c.path) ? 'exclude' : c.policy) }}{{ desk.once.has(c.id) ? ' ＋1' : '' }}</summary>
              <select :aria-label="tr('context')" :value="desk.excluded(c.path) ? 'exclude' : c.policy" :disabled="desk.excluded(c.path)" @change="desk.changePolicy(c,$event.target.value)">
                <option v-for="k of ['read','auto','style','exclude']" :key="k" :value="k" :disabled="k === 'auto' && desk.bound(c.path)">{{ tr(k) }}</option>
              </select>
              <button class="btn-secondary" v-if="c.policy !== 'read' && c.approvedHash !== desk.view(c).hash" @click="desk.changePolicy(c,c.policy)">{{ tr('renew') }}</button>
              <small v-if="desk.bound(c.path)">{{ tr('bound') }}</small>
              <label v-else-if="!desk.excluded(c.path) && c.policy !== 'style'"><input type="checkbox" :checked="desk.once.has(c.id)" @change="$event.target.checked ? desk.once.set(c.id, desk.view(c).hash) : desk.once.delete(c.id)" />{{ tr('once') }}</label>
              <template v-if="!desk.excluded(c.path) && c.policy !== 'style'">
                <select :value="actions.find(a => c.prompt === tr(a)) || ''" @change="c.prompt = tr($event.target.value)" :aria-label="tr('explore')">
                  <option disabled value="">{{ tr('chooseAction') }}</option><option v-for="a of actions" :key="a" :value="a">{{ tr(a) }}</option></select>
                <textarea v-model="c.prompt" rows="2" maxlength="1800" :placeholder="tr('ideas')" :aria-label="tr('request')"></textarea>
                <select v-if="desk.library.length" :aria-label="tr('mention')" @change="(c.mentions ||= []).push($event.target.value); $event.target.value = ''">
                  <option value="" disabled>@ {{ tr('mention') }}</option><option v-for="row in desk.library" :key="row.id" :value="row.id">{{ row.label }}</option>
                </select>
                <button class="btn-ghost" v-for="(id,i) of c.mentions" :key="i" @click="c.mentions.splice(i,1)">@{{ desk.library.find(r => r.id === id)?.label }} ×</button>
                <button v-if="desk.working === c.id" class="btn-secondary" @click="desk.cancel(c.id)">{{ tr('cancel') }}</button>
                <button v-else class="btn-secondary ref-explore" :disabled="!!desk.working || desk.busy(c.path)" @click="desk.explore(c)">{{ tr('explore') }}</button>
              </template>
              <div v-if="c.result" class="ref-result">
                <p>{{ c.result.text }}</p>
                <small v-for="r in c.result.references" :key="r.id">{{ r.label }} · {{ r.text }}</small>
                <button class="btn-secondary" @click="desk.remember(c.result.text)">{{ tr('keep') }}</button>
                <template v-if="c.result.hash === desk.view(c).hash">
                  <button class="btn-secondary" @click="desk.edit(c,c.result.text)">{{ tr('append') }}</button>
                  <p>{{ tr('target') }} {{ desk.target ? desk.target.start + '–' + desk.target.end : '' }}</p>
                  <button class="btn-secondary" :disabled="!desk.target" @click="desk.use(c,true)">{{ tr('queue') }}</button>
                  <button class="btn-primary ref-propose" :disabled="!desk.target" @click="desk.use(c,false)">{{ tr('propose') }}</button>
                </template>
                <button class="btn-ghost" @click="delete c.result">{{ tr('ignore') }}</button>
              </div>
            </details>
          </template>
          <div v-else role="status">{{ tr(desk.oversized.has(c.path) ? 'tooLarge' : 'missingSource') }} <button class="btn-secondary" @click="desk.refresh(c.path)">{{ tr('refresh') }}</button>
            <select :aria-label="tr('rebind')" @change="desk.rebind(c,$event.target.value)"><option value="" disabled>{{ tr('rebind') }}</option><option v-for="p in desk.paths" :key="p">{{ p }}</option></select>
          </div>
          <details class="ref-more">
            <summary>{{ tr('manage') }}</summary>
            <input v-model="c.title" :placeholder="tr('rename')" :aria-label="tr('rename')" maxlength="120" />
            <button class="btn-ghost" :aria-label="tr('up')" @click="desk.move(c.id,board.cards.indexOf(c)-1)">↑</button>
            <button class="btn-ghost" :aria-label="tr('down')" @click="desk.move(c.id,board.cards.indexOf(c)+1)">↓</button>
            <button class="btn-ghost" @click="desk.link(c)">{{ tr('link') }}</button>
            <button v-if="c.link" class="btn-ghost" :disabled="c.link.conflict" @click="desk.jump(c)">{{ tr(c.link.conflict ? 'target' : 'jump') }}</button>
            <button class="btn-ghost ref-unpin" :disabled="!!c.edit || !!desk.saving" @click="desk.unpin(c)">{{ tr('unpin') }}</button>
          </details>
        </template>
      </article>
      </div>
      <PaneResizeHandle v-if="board.notesOpen" horizontal class="ref-notes-resize"
        :label="tr('noteSize')" :controls="notesId" v-bind="split"
        :model-value="height" @update:model-value="board.notesHeight = $event" />
      <ReferenceNotes :id="notesId" :desk="desk" />
    </aside>`,
};
