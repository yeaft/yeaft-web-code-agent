import NavigationIcon from '../NavigationIcon.js';
import { getLocale, t } from '../../utils/i18n.js';
import { zh, en } from '../../i18n/inline-actions.js';
import { dialogueSpeaker } from '../../utils/inline-library.js';
import {
  INLINE_ACTIONS, buildInlineAction, setWritingTarget, inlineActionById, inlineModes, inlineActionSearchRank,
  recommendedInlineActions, resolveInlineMode, validInlineWordCount, isVoiceAction,
} from '../../utils/inline-actions.js';

const freeAction = Object.freeze({ id: 'free', mode: 'replace' });
const maxPins = 4;
const maxRecent = 6;
const maxCustom = 30;
const maxRefs = 6;
const list = value => Array.isArray(value) ? value : [];
const numberOrNull = value => value === '' || value == null ? null : Number(value);
const isComposing = event => event.isComposing || event.keyCode === 229;
const creativeIds = new Set(['scenery', 'inner', 'emotionBeat', 'movement', 'appearance', 'dialogue', 'dialogueTone', 'subtext', 'interest', 'viewpoint']);
const customId = () => `custom-${Array.from(crypto.getRandomValues(new Uint32Array(4)), n => n.toString(16).padStart(8, '0')).join('')}`;
const actionDetails = {
  scenery: ['tone'], inner: ['object', 'emotion'], emotionBeat: ['object', 'emotion'], movement: ['object', 'emotion'],
  appearance: ['object'], dialogue: ['object', 'tone'], dialogueTone: ['object', 'tone'], subtext: ['object', 'tone'],
  viewpoint: ['object'], transition: ['tone', 'stop'], continue: ['tone', 'stop'],
};

export default {
  name: 'InlineActions',
  components: { NavigationIcon },
  // The host owns persistence and all manuscript positions. Only this project's prefs
  // are mutated here (pinned, recent, last, custom, defaults, autoShow, fiction, chapterBudget).
  props: {
    prefs: { type: Object, required: true },
    selection: { type: String, default: '' },
    before: { type: String, default: '' }, after: { type: String, default: '' }, addSpeaker: Function,
    voicesReady: { type: Boolean, default: true },
    cursor: { type: Boolean, default: false },
    category: { type: String, default: '' },
    library: { type: Object, default: null },
  },
  emits: ['action', 'close', 'lock', 'manage'],
  expose: ['focusSearch'],
  data() {
    return {
      panel: '', query: '', activeIndex: 0, activeAction: null, intent: '', queue: false,
      mode: 'auto', refIds: [], details: {}, error: '', draft: null, speakerId: '', newSpeaker: null,
    };
  },
  computed: {
    defaults() { return this.prefs.defaults || {}; },
    fiction() { return this.prefs.fiction === true || this.category === 'fiction'; },
    hasTarget() { return this.cursor || !!this.selection.trim(); },
    canLock() { return !this.cursor && !!this.selection.trim(); },
    customActions() { return list(this.prefs.custom).filter(a => a?.id && a.label && a.instruction); },
    available() { return [...INLINE_ACTIONS, ...this.customActions]; },
    pinned() { return [...new Set(list(this.prefs.pinned))].filter(id => this.byId(id)).slice(0, maxPins); },
    speakers() { return this.referenceItems.filter(item => item.kind === 'character'); },
    voice() { return isVoiceAction(this.activeAction?.id); },
    speakerPending() { return !!(this.newSpeaker?.saving || this.newSpeaker?.id); },
    attribution() { return dialogueSpeaker(this.speakers, { before: this.before, selectedText: this.selection, after: this.after }); },
    otherSpeakers() { return this.speakers.filter(person => !this.attribution.candidates.includes(person)); },
    bodyOnly() { return this.voice && this.speakers.length > 0 && this.speakerId === ''; },
    recommended() {
      const ids = recommendedInlineActions({ selection: this.selection, cursor: this.cursor, category: this.category, fiction: this.fiction });
      // Book is the default creation category, not “fiction”. Do not require a
      // preference, quotation marks or a pre-existing profile to polish speech.
      const dialogue = this.category === 'book' || this.fiction || this.speakers.length || /[“”「」『』"]/u.test(this.selection);
      const quick = [...this.pinned];
      if (dialogue && ids[3] === 'clarify') ids.splice(3, 1);
      if (dialogue) quick.push(this.cursor ? 'dialogue' : 'character-voice');
      return [...new Set([...quick, ...ids])].map(id => this.byId(id)).filter(this.isAvailable).slice(0, 5);
    },
    recent() { return list(this.prefs.recent).map(id => this.byId(id)).filter(this.isAvailable).slice(0, maxRecent); },
    lastAction() {
      const action = this.byId(this.prefs.last?.id);
      return this.isAvailable(action) ? action : null;
    },
    results() {
      const locale = getLocale();
      const query = this.query.trim();
      return this.available.filter(action => this.isAvailable(action) && (query || this.fiction || isVoiceAction(action.id) || !creativeIds.has(action.id)))
        .map(action => ({ action, rank: inlineActionSearchRank(action, query, locale) }))
        .filter(({ rank }) => rank).sort((a, b) => b.rank - a.rank).map(({ action }) => action);
    },
    modes() { return inlineModes(this.cursor); },
    referenceItems() {
      return list(this.library?.items).filter(item => typeof item?.id === 'string' && item.id && item.label);
    },
    mentionItems() {
      if (this.bodyOnly) return [];
      const match = /(?:^|\s)@([^\s@]*)$/u.exec(this.intent);
      if (!match) return [];
      const query = match[1].normalize('NFKC').toLowerCase();
      return this.referenceItems.filter(item => !this.refIds.includes(item.id)
        && [item.label, ...list(item.aliases)].some(name => typeof name === 'string' && name.normalize('NFKC').toLowerCase().includes(query))).slice(0, 6);
    },
    panelTitle() {
      if (this.panel === 'compose') return this.label(this.activeAction);
      if (this.panel === 'search') return this.tr('toolbar');
      if (this.panel === 'custom' && this.draft?.id) return this.tr('editCustom');
      return this.tr(this.panel);
    },
    actionDefaultMode() { return resolveInlineMode(this.activeAction, this.cursor); },
    effectiveMode() { return resolveInlineMode(this.activeAction, this.cursor, this.mode); },
    detailFields() {
      if (this.voice) return [];
      if (this.activeAction === freeAction || this.activeAction?.label) return ['object', 'emotion', 'tone', 'stop'];
      return Object.hasOwn(actionDetails, this.activeAction?.id) ? actionDetails[this.activeAction.id] : ['tone'];
    },
    voiceOverLimit() { return this.voice && this.speakerId && !this.refIds.includes(this.speakerId) && this.refIds.length >= maxRefs; },
    canSubmit() {
      if (this.voiceOverLimit || this.newSpeaker || (this.voice && (!this.voicesReady || this.speakerId === null))) return false;
      if (this.voice && this.speakerId && !this.speakers.some(person => person.id === this.speakerId)) return false;
      return this.hasTarget && this.activeAction && (this.activeAction !== freeAction || !!this.intent.trim());
    },
  },
  watch: {
    prefs() { this.resetPanel(); },
    cursor() { this.resetPanel(); },
    selection() { this.resetPanel(); },
    voicesReady(ready) {
      if (!this.voice || this.newSpeaker) return;
      this.speakerId = ready && !this.speakers.length ? '' : null;
    },
    bodyOnly(value) { if (value) this.refIds = []; },
    query() { this.activeIndex = 0; },
  },
  methods: {
    tr(key) {
      const path = `creation.actions.${key}`;
      const translated = t(path);
      return translated !== path ? translated : (getLocale().startsWith('zh') ? zh : en)[path];
    },
    label(action) { return action.label || this.tr(action.id); },
    byId(id) { return inlineActionById(id) || this.customActions.find(a => a.id === id); },
    isAvailable(action) { return !!action && (this.cursor ? action.mode !== 'replace' : action.mode !== 'insert'); },
    scope(action) { return resolveInlineMode(action, this.cursor, this.defaults.mode); },
    quickTitle(action) { return `${this.label(action)} — ${this.tr(this.scope(action))}${this.queue ? ` · ${this.tr('queue')}` : ''}`; },
    validRefs(ids) {
      const available = new Set(this.referenceItems.map(item => item.id));
      return [...new Set(list(ids))].filter(id => available.has(id)).slice(0, maxRefs);
    },
    setDefault(key, value) { this.prefs.defaults = { ...this.defaults, [key]: value }; },
    resetPanel() {
      Object.assign(this, { panel: '', activeAction: null, speakerId: '', newSpeaker: null, query: '', intent: '', mode: 'auto', refIds: [], details: {}, error: '', draft: null });
    },
    async focusSearch() {
      this.resetPanel();
      this.panel = 'search';
      this.activeIndex = 0;
      await this.$nextTick();
      this.$refs.search?.focus();
    },
    toggleOptions() {
      this.resetPanel();
      this.panel = 'options';
      this.$nextTick(() => this.$refs.optionsMode?.focus({ preventScroll: true }));
    },
    back() {
      if (this.newSpeaker) { this.newSpeaker = null; this.error = ''; return; }
      this.resetPanel();
      this.$nextTick(() => this.$refs.more?.focus({ preventScroll: true }));
    },
    quick(action) {
      if (isVoiceAction(action.id)) this.choose(action);
      else this.dispatch(action);
    },
    choose(action) {
      this.activeAction = action;
      this.speakerId = '';
      if (this.voice && (!this.voicesReady || this.speakers.length)) this.speakerId = this.voicesReady ? this.attribution.detected || null : null;
      this.intent = '';
      this.mode = this.modes.includes(this.defaults.mode) && this.defaults.mode !== this.actionDefaultMode && action.mode !== 'diagnose' ? this.defaults.mode : 'auto';
      this.refIds = this.validRefs(action.refIds);
      this.details = this.voice ? { voice: 'contextual' } : {};
      this.error = '';
      this.panel = 'compose';
      this.$nextTick(() => (this.$refs.speaker || this.$refs.intent)?.focus({ preventScroll: true }));
    },
    openFree() { this.choose(freeAction); },
    speakerLabel(person) {
      return [person.label, person.id === this.attribution.detected && this.tr('detected'), person.source?.title, person.source?.path].filter(Boolean).join(' · ');
    },
    createSpeaker() {
      this.newSpeaker = { name: '', aliases: '', brief: '' };
      this.$nextTick(() => this.$refs.newName?.focus({ preventScroll: true }));
    },
    async saveSpeaker() {
      const draft = this.newSpeaker;
      if (!draft || draft.saving) return;
      draft.saving = true;
      this.error = '';
      const id = await this.addSpeaker(draft);
      if (this.newSpeaker !== draft) return;
      draft.saving = false;
      if (!id) { this.error = 'speakerError'; return; }
      this.speakerId = id;
      this.newSpeaker = null;
      delete this.details.speaker;
      this.error = '';
      this.$nextTick(() => this.$refs.speaker?.focus({ preventScroll: true }));
    },
    mention(item) {
      if (this.refIds.length >= maxRefs) return;
      this.refIds.push(item.id);
      this.intent = this.intent.slice(0, this.intent.lastIndexOf('@')) + `@${item.label} `;
      this.$nextTick(() => this.$refs.intent?.focus());
    },
    onSearchKey(event) {
      if (isComposing(event) || !['ArrowDown', 'ArrowUp', 'Enter'].includes(event.key) || !this.results.length) return;
      event.preventDefault();
      event.stopPropagation();
      const count = this.results.length;
      const index = Math.min(this.activeIndex, count - 1);
      if (event.key === 'Enter') {
        if (event.shiftKey && !isVoiceAction(this.results[index].id)) this.dispatch(this.results[index], { queue: true });
        else this.choose(this.results[index]);
      } else {
        this.activeIndex = (index + (event.key === 'ArrowDown' ? 1 : count - 1)) % count;
        this.$nextTick(() => this.$refs.results?.children[this.activeIndex]?.scrollIntoView?.({ block: 'nearest' }));
      }
    },
    onIntentKey(event) {
      if (isComposing(event) || event.key !== 'Enter' || !(event.ctrlKey || event.metaKey)) return;
      event.preventDefault();
      event.stopPropagation();
      this.submit(event.shiftKey || this.queue);
    },
    onEscape(event) {
      if (isComposing(event)) return;
      event.preventDefault();
      this.$emit('close');
    },
    preserveSelection(event) {
      if (event.button === 0 && event.target.closest?.('button')) event.preventDefault();
    },
    togglePin(id) {
      if (this.pinned.includes(id)) this.prefs.pinned = this.pinned.filter(value => value !== id);
      else if (this.pinned.length < maxPins) this.prefs.pinned = [...this.pinned, id];
    },
    pinLabel(id) { return this.tr(this.pinned.includes(id) ? 'unpin' : this.pinned.length >= maxPins ? 'pinsFull' : 'pin'); },
    dispatch(action, { mode, queue = this.queue, intent = '', details = {}, refIds = action.refIds, defaults = this.defaults, targetId } = {}) {
      if (!this.hasTarget) return;
      this.error = '';
      const scope = resolveInlineMode(action, this.cursor, mode ?? defaults.mode);
      const options = { ...defaults, ...details };
      options.min = numberOrNull(options.min);
      options.max = numberOrNull(options.max);
      if (scope !== 'diagnose' && options.length === 'count' && !validInlineWordCount(options.min, options.max)) {
        this.error = 'invalidCount';
        return;
      }
      const payload = buildInlineAction(action, {
        locale: getLocale(), mode: scope, queue, intent, options, refIds: this.validRefs(refIds), fiction: this.fiction || creativeIds.has(action.id),
      });
      if (!payload) { this.error = 'tooLong'; return; }
      if (action !== freeAction) {
        this.prefs.recent = [action.id, ...list(this.prefs.recent).filter(id => id !== action.id)].slice(0, maxRecent);
        // Do not store the selection, freeform modifiers, or bound character IDs as repeat state.
        this.prefs.last = { id: action.id, mode: scope, strength: options.strength, length: options.length, min: options.min, max: options.max };
      }
      if (targetId) setWritingTarget(payload, targetId);
      if (this.bodyOnly) payload.textOnly = true;
      this.$emit('action', payload);
    },
    submit(queue) {
      if (this.canSubmit) this.dispatch(this.activeAction, { mode: this.mode, queue, intent: this.intent, details: this.details, refIds: this.bodyOnly ? [] : this.refIds,
        targetId: this.voice ? this.speakerId : '' });
    },
    repeat() {
      if (isVoiceAction(this.lastAction?.id)) this.choose(this.lastAction);
      else if (this.lastAction) this.dispatch(this.lastAction, { defaults: this.prefs.last, refIds: [] });
    },
    editCustom(action) {
      this.draft = action ? { ...action, refIds: this.validRefs(action.refIds) } : { label: '', instruction: '', mode: 'auto', refIds: [] };
      this.error = '';
      this.panel = 'custom';
      this.$nextTick(() => this.$refs.customName?.focus());
    },
    saveCustom() {
      const label = this.draft.label.trim();
      const instruction = this.draft.instruction.trim();
      if (!label || !instruction || (!this.draft.id && this.customActions.length >= maxCustom)) return;
      const id = this.draft.id || customId();
      const saved = { id, label, instruction, mode: this.draft.mode, refIds: this.validRefs(this.draft.refIds) };
      this.prefs.custom = this.draft.id ? this.customActions.map(action => action.id === id ? saved : action) : [...this.customActions, saved];
      this.choose(saved);
    },
    deleteCustom() {
      const id = this.draft.id;
      if (!id) return;
      this.prefs.custom = this.customActions.filter(action => action.id !== id);
      this.prefs.pinned = list(this.prefs.pinned).filter(value => value !== id);
      this.prefs.recent = list(this.prefs.recent).filter(value => value !== id);
      if (this.prefs.last?.id === id) delete this.prefs.last;
      this.focusSearch();
    },
  },
  template: `
    <div class="inline-actions" @mousedown.stop="preserveSelection" @keydown.esc.stop="onEscape">
      <div v-if="!panel" class="inline-actions-bar inline-quick-bar" role="group" :aria-label="tr('toolbar')">
        <button v-for="action in recommended" :key="action.id" type="button" class="btn-ghost inline-action-quick"
          :title="quickTitle(action)" :aria-label="quickTitle(action)" :disabled="!hasTarget" @click="quick(action)">
          {{ label(action) }}<small v-if="scope(action) === 'weave'" class="inline-action-badge">{{ tr('weaveBadge') }}</small>
          <small v-else-if="scope(action) === 'diagnose' && action.mode !== 'diagnose'" class="inline-action-badge">{{ tr('diagnoseBadge') }}</small>
        </button>
        <button type="button" ref="more" class="btn-ghost inline-more" @click="focusSearch">{{ tr('more') }} <NavigationIcon name="down" :size="14" /></button>
      </div>
      <div v-if="!panel" class="inline-actions-bar inline-tools">
        <button type="button" class="btn-ghost inline-intent" @click="openFree">{{ tr('intent') }}</button>
        <span v-if="queue" class="inline-action-label">{{ tr('queue') }}</span>
        <slot />
        <button type="button" class="btn-ghost" :aria-label="tr('options')" :title="tr('options')" @click="toggleOptions"><NavigationIcon name="settings" /></button>
        <button type="button" class="btn-ghost" :aria-label="tr('close')" :title="tr('close')" @click="$emit('close')"><NavigationIcon name="close" /></button>
      </div>
      <template v-else>
        <div class="inline-actions-bar inline-panel-heading">
          <button type="button" class="btn-ghost" :aria-label="tr('back')" :title="tr('back')" @click="back"><NavigationIcon name="back" /></button>
          <strong>{{ newSpeaker ? tr('newSpeaker') : panelTitle }}</strong>
          <button type="button" class="btn-ghost" :aria-label="tr('close')" :title="tr('close')" @click="$emit('close')"><NavigationIcon name="close" /></button>
        </div>
        <div class="inline-actions-panel" :key="panel">
        <template v-if="panel === 'search'">
          <input ref="search" v-model="query" type="search" spellcheck="false" :placeholder="tr('search')" :aria-label="tr('search')" @keydown="onSearchKey" />
          <span class="inline-action-label">{{ tr('searchKeys') }}</span>
          <span v-if="results.length" class="inline-action-sr" aria-live="polite">{{ label(results[Math.min(activeIndex, results.length - 1)]) }}</span>
          <div v-if="!query && recent.length" class="inline-actions-bar">
            <span class="inline-action-label">{{ tr('recent') }}</span>
            <button v-for="action in recent" :key="action.id" type="button" class="btn-ghost" @click="choose(action)">{{ label(action) }}</button>
          </div>
          <p v-if="!results.length" role="status">{{ tr('noResults') }}</p>
          <ul v-else ref="results" class="inline-action-results">
            <li v-for="(action, index) in results" :key="action.id" :class="{ 'inline-action-active': index === activeIndex }">
              <button type="button" class="btn-ghost inline-action-result" :aria-label="quickTitle(action)" @click="choose(action)">
                {{ label(action) }} <small v-if="action.code" class="inline-action-label">{{ action.code }}</small>
              </button>
              <button v-if="action.label" type="button" class="btn-ghost" @click="editCustom(action)">{{ tr('editCustom') }}</button>
              <button type="button" class="btn-ghost" :aria-pressed="pinned.includes(action.id)"
                :disabled="!pinned.includes(action.id) && pinned.length >= 4" :title="pinLabel(action.id)" :aria-label="pinLabel(action.id) + ': ' + label(action)"
                @click="togglePin(action.id)">{{ pinned.includes(action.id) ? '★' : '☆' }}</button>
            </li>
          </ul>
          <div class="inline-actions-bar">
            <button v-if="lastAction" type="button" class="btn-ghost" :disabled="!hasTarget" @click="repeat">{{ tr('repeat') }} · {{ label(lastAction) }}</button>
            <button type="button" class="btn-ghost" :disabled="customActions.length >= 30" @click="editCustom()">{{ tr('custom') }}</button>
          </div>
        </template>
        <template v-else-if="newSpeaker">
          <label class="inline-action-line"><span>{{ tr('speakerName') }}</span><input ref="newName" v-model="newSpeaker.name" maxlength="120" :readonly="speakerPending" /></label>
          <label class="inline-action-line"><span>{{ tr('aliases') }}</span><input v-model="newSpeaker.aliases" maxlength="1000" :placeholder="tr('aliasHint')" :readonly="speakerPending" /></label>
          <label class="inline-action-field">{{ tr('profile') }}<textarea v-model="newSpeaker.brief" rows="2" maxlength="500" :placeholder="tr('profileHint')" :readonly="speakerPending"></textarea></label>
          <small class="inline-action-label">{{ tr('profileScope') }}</small>
          <div class="inline-actions-bar inline-submit">
            <button v-if="error" type="button" class="btn-ghost" @click="$emit('manage')">{{ tr('manageSync') }}</button>
            <button type="button" class="btn-ghost" :disabled="newSpeaker.saving" @click="back">{{ tr('cancel') }}</button>
            <button type="button" class="btn-primary" :disabled="!newSpeaker.name.trim() || newSpeaker.saving" @click="saveSpeaker">{{ tr(newSpeaker.saving ? 'saving' : 'saveSpeaker') }}</button>
          </div>
        </template>
        <template v-else-if="panel === 'compose'">
          <template v-if="voice">
            <div class="inline-actions-bar inline-speaker">
              <label class="inline-action-line"><span>{{ tr('speaker') }}</span>
                <select v-if="speakers.length" ref="speaker" v-model="speakerId">
                  <option :value="null" disabled>{{ tr('chooseSpeaker') }}</option>
                  <optgroup v-if="attribution.candidates.length" :label="tr('nearby')">
                    <option v-for="person of attribution.candidates" :key="person.id" :value="person.id">{{ speakerLabel(person) }}</option>
                  </optgroup>
                  <option value="">{{ tr('bodyOnly') }}</option>
                  <option v-for="person of otherSpeakers" :key="person.id" :value="person.id">{{ speakerLabel(person) }}</option>
                </select>
                <input v-else ref="speaker" v-model="details.speaker" type="text" maxlength="96" :disabled="!voicesReady" :placeholder="tr('voiceHint')" />
              </label>
              <button v-if="addSpeaker && voicesReady" type="button" class="btn-ghost" @click="createSpeaker" :title="tr('newSpeaker')" :aria-label="tr('newSpeaker')"><NavigationIcon name="add" /></button>
            </div>
            <button v-if="!voicesReady" type="button" class="btn-ghost" @click="$emit('manage')">{{ tr('voiceSync') }}</button>
            <div class="inline-actions-bar inline-voice" role="group" :aria-label="tr('tone')">
              <button v-for="key in ['contextual','spoken','distinctive','subtle']" :key="key" type="button" class="btn-ghost"
                :aria-pressed="details.voice === key" @click="details.voice = key">{{ tr(key) }}</button>
            </div>
          </template>
          <textarea ref="intent" v-model="intent" rows="2" maxlength="950" :placeholder="tr(voice ? 'dialogueHint' : 'instruction')" :aria-label="tr('intent')" @keydown="onIntentKey"></textarea>
          <div v-if="mentionItems.length || refIds.length" class="inline-actions-bar">
            <button type="button" class="btn-secondary" v-for="item of mentionItems" :key="item.id" :disabled="refIds.length >= 6" @click="mention(item)">@{{ item.label }} {{ item.source?.title || item.source?.path }}</button>
            <button type="button" class="btn-ghost" v-for="item of referenceItems.filter(r => refIds.includes(r.id))" :key="item.id" @click="refIds = refIds.filter(id => id !== item.id)">{{ item.label }} ×</button>
          </div>
          <p v-if="voiceOverLimit" role="alert" class="inline-action-danger">{{ tr('voiceLimit') }}</p>
          <details class="inline-action-details">
            <summary><NavigationIcon name="chevron" :size="14" />{{ tr(effectiveMode) }} · {{ tr('adjust') }}</summary>
            <label class="inline-action-line"><span>{{ tr('mode') }}</span>
              <select v-model="mode" :disabled="activeAction.mode === 'diagnose'">
                <option value="auto">{{ tr(actionDefaultMode) }}</option>
                <option v-for="value in modes.filter(value => value !== actionDefaultMode)" :key="value" :value="value">{{ tr(value) }}</option>
              </select>
            </label>
            <div class="inline-actions-fields">
              <template v-if="effectiveMode !== 'diagnose'">
                <label class="inline-action-field">{{ tr('strength') }}
                  <select :value="details.strength || defaults.strength || 'balanced'" @change="details.strength = $event.target.value">
                    <option v-for="value in ['balanced', 'proof', 'light', 'rewrite']" :key="value" :value="value">{{ tr(value) }}</option>
                  </select>
                </label>
                <label class="inline-action-field">{{ tr('length') }}
                  <select :value="details.length || defaults.length || 'natural'" @change="details.length = $event.target.value">
                    <option v-for="value in ['natural', 'sentence', 'short', 'count']" :key="value" :value="value">{{ tr(value) }}</option>
                  </select>
                </label>
                <template v-if="(details.length || defaults.length) === 'count'">
                  <label v-for="key in ['min', 'max']" :key="key" class="inline-action-field">{{ tr(key) }}
                    <input type="number" min="1" max="100000" step="1" :value="details[key] ?? defaults[key]" @input="details[key] = $event.target.value" />
                  </label>
                </template>
              </template>
              <label v-for="field in detailFields" :key="field" class="inline-action-field">{{ tr(field) }}
                <input v-model="details[field]" type="text" maxlength="96" />
              </label>
            </div>
            <label v-if="referenceItems.length && !bodyOnly" class="inline-action-field">{{ tr('refs') }}
              <select v-model="refIds" multiple size="3">
                <option v-for="item in referenceItems" :key="item.id" :value="item.id" :disabled="refIds.length >= 6 && !refIds.includes(item.id)">{{ item.label }}{{ item.source?.path ? ' — ' + item.source.path : '' }}</option>
              </select>
            </label>
          </details>
          <div class="inline-actions-bar inline-submit">
            <button type="button" class="btn-primary" :disabled="!canSubmit" @click="submit(false)">{{ tr('run') }}</button>
            <button type="button" class="btn-secondary" :disabled="!canSubmit" @click="submit(true)">{{ tr('queue') }}</button>
          </div>
        </template>
        <template v-else-if="panel === 'options'">
          <div class="inline-actions-fields">
            <label class="inline-action-field">{{ tr('mode') }}
              <select ref="optionsMode" :value="modes.includes(defaults.mode) ? defaults.mode : 'auto'" @change="setDefault('mode', $event.target.value)">
                <option value="auto">{{ tr('auto') }}</option>
                <option v-for="value in modes" :key="value" :value="value">{{ tr(value) }}</option>
              </select>
            </label>
            <label class="inline-action-field">{{ tr('strength') }}
              <select :value="defaults.strength || 'balanced'" @change="setDefault('strength', $event.target.value)">
                <option v-for="value in ['balanced', 'proof', 'light', 'rewrite']" :key="value" :value="value">{{ tr(value) }}</option>
              </select>
            </label>
            <label class="inline-action-field">{{ tr('length') }}
              <select :value="defaults.length || 'natural'" @change="setDefault('length', $event.target.value)">
                <option v-for="value in ['natural', 'sentence', 'short', 'count']" :key="value" :value="value">{{ tr(value) }}</option>
              </select>
            </label>
            <template v-if="defaults.length === 'count'">
              <label v-for="key in ['min', 'max']" :key="key" class="inline-action-field">{{ tr(key) }}
                <input type="number" min="1" max="100000" step="1" :value="defaults[key]" @input="setDefault(key, $event.target.value)" />
              </label>
            </template>
            <label class="inline-action-field">{{ tr('chapterBudget') }}
              <input type="number" min="0" max="100000" step="1" :value="prefs.chapterBudget" @change="prefs.chapterBudget = $event.target.validity.valid ? numberOrNull($event.target.value) : prefs.chapterBudget" />
            </label>
          </div>
          <label class="inline-action-check"><input type="checkbox" v-model="queue" />{{ tr('queue') }}</label>
          <label class="inline-action-check"><input type="checkbox" :checked="prefs.autoShow !== false" @change="prefs.autoShow = $event.target.checked" />{{ tr('autoShow') }}</label>
          <label v-if="category !== 'fiction'" class="inline-action-check"><input type="checkbox" v-model="prefs.fiction" />{{ tr('fiction') }}</label>
          <div v-if="canLock" class="inline-actions-bar">
            <span class="inline-action-label">{{ tr('lock') }}</span>
            <button v-for="(key, level) in { fixed: 'fixed', proof: 'lockProof', meaning: 'meaning' }" :key="level" type="button" class="btn-ghost" @click="$emit('lock', level)">{{ tr(key) }}</button>
          </div>
        </template>
        <template v-else-if="panel === 'custom'">
          <label class="inline-action-field">{{ tr('name') }}
            <input ref="customName" v-model.trim="draft.label" type="text" maxlength="64" />
          </label>
          <label class="inline-action-field">{{ tr('instruction') }}
            <textarea v-model.trim="draft.instruction" rows="3" maxlength="768"></textarea>
          </label>
          <label class="inline-action-field">{{ tr('mode') }}
            <select v-model="draft.mode">
              <option v-for="value in ['auto', ...modes]" :key="value" :value="value">{{ tr(value) }}</option>
            </select>
          </label>
          <label v-if="referenceItems.length" class="inline-action-field">{{ tr('refs') }}
            <select v-model="draft.refIds" multiple size="3">
              <option v-for="item in referenceItems" :key="item.id" :value="item.id" :disabled="draft.refIds.length >= 6 && !draft.refIds.includes(item.id)">{{ item.label }}{{ item.source?.path ? ' — ' + item.source.path : '' }}</option>
            </select>
          </label>
          <div class="inline-actions-bar">
            <button type="button" class="btn-primary" :disabled="!draft.label || !draft.instruction" @click="saveCustom">{{ tr('save') }}</button>
            <button type="button" class="btn-ghost" @click="focusSearch">{{ tr('cancel') }}</button>
            <button v-if="draft.id" type="button" class="btn-ghost inline-action-danger" @click="deleteCustom">{{ tr('remove') }}</button>
          </div>
        </template>
        </div>
      </template>
      <p v-if="error" class="inline-action-danger" role="alert">{{ tr(error) }}</p>
    </div>
  `,
};
