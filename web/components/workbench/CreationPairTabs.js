// Only the workspace that started the drag can resolve it into an inventory entry.
export const tabType = 'application/x-yeaft-creation-tab';
export const referenceType = 'application/x-yeaft-creation-reference';

export default {
  name: 'CreationPairTabs',
  props: { files: Array, active: String, reader: Boolean, isDirty: Function },
  emits: ['choose', 'close', 'pick', 'start', 'open-other'],
  template: `
    <div class="pair-tabs" :class="reader ? 'pair-read-tabs' : 'pair-write-tabs'">
      <div ref="strip" class="pair-strip" @wheel="wheel">
        <div v-for="file in files" :key="file.path" class="pair-tab" :class="{ current: file.relPath === active }"
          :data-tab="file.relPath" draggable="true" @dragstart="$emit('start', $event, file)"
          @auxclick.middle.prevent="$emit('close', file)" @contextmenu.prevent="$emit('open-other', $event, file)">
          <button type="button" class="pair-tab-name" :title="file.relPath" :aria-pressed="file.relPath === active"
            @click="$emit('choose', file)">{{ label(file) }}<span v-if="isDirty(file.path)" :title="$t('pair.unsaved')"> •</span></button>
          <button type="button" class="pair-icon pair-close" :aria-label="$t('pair.close', { name: file.relPath })"
            :disabled="!reader && isDirty(file.path)" :title="!reader && isDirty(file.path) ? $t('pair.unsaved') : $t('pair.close', { name: file.relPath })"
            @click="$emit('close', file)"><svg viewBox="0 0 20 20"><path d="m5 5 10 10M5 15 15 5"/></svg></button>
        </div>
      </div>
      <button type="button" class="pair-icon pair-add" :title="$t(reader ? 'pair.pick' : 'pair.open')"
        :aria-label="$t(reader ? 'pair.pick' : 'pair.open')" @click="$emit('pick')"><svg viewBox="0 0 20 20"><path d="M3 10h14M10 3v14"/></svg></button>
      <slot />
    </div>`,
  watch: { active: { flush: 'post', handler() { this.reveal(); } } },
  mounted() { this.reveal(); },
  methods: {
    label(file) { return this.files.some(f => f.path !== file.path && f.name === file.name) ? file.relPath : file.name; },
    reveal() { this.$refs.strip.querySelector('.current')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' }); },
    wheel(event) {
      const el = this.$refs.strip;
      if (!event.ctrlKey && !event.deltaX && el.scrollWidth > el.clientWidth) {
        el.scrollLeft += event.deltaY;
        event.preventDefault();
      }
    },
  },
};
