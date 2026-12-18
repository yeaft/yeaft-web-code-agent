/** CSS inputs for a horizontal split. Put these on a definite-height,
 * unpadded `.pane-split` wrapper, and size the controlled pane with
 * `var(--pane-split-size)`. Pass the same pixel limits to the handle. */
export function paneSplitStyle(size, { minSize, minRemaining, maxLimit = Infinity }) {
  return {
    '--pane-split-preferred': `${size}px`,
    '--pane-split-min': `${minSize}px`,
    '--pane-split-remaining': `${minRemaining}px`,
    '--pane-split-max': Number.isFinite(maxLimit) ? `${maxLimit}px` : '100%',
  };
}

/** Accessible divider for an adjacent pane. `horizontal` is a horizontal
 * line moved up/down, otherwise the line moves left/right. Sizes are pixels
 * belonging to the caller; the handle only measures its local split. */
export default {
  name: 'PaneResizeHandle',
  props: {
    modelValue: { type: Number, required: true },
    label: { type: String, required: true },
    controls: { type: String, required: true },
    pane: { type: String, default: 'next', validator: value => value === 'next' || value === 'previous' },
    horizontal: Boolean,
    minSize: { type: Number, default: 280 },
    maxLimit: { type: Number, default: Infinity },
    minRemaining: { type: Number, default: 360 },
    defaultSize: { type: Number, default: 400 },
  },
  emits: ['update:modelValue'],
  data() { return { availableSize: 0, dragging: false }; },
  computed: {
    // On short stacks divide the available height rather than enforcing
    // desktop minimums that would push one pane out of view.
    effectiveMin() { return this.horizontal ? Math.min(this.minSize, Math.floor(this.availableSize / 2)) : this.minSize; },
    maxSize() {
      const remaining = this.horizontal ? Math.min(this.minRemaining, Math.ceil(this.availableSize / 2)) : this.minRemaining;
      return Math.max(this.effectiveMin, Math.min(this.maxLimit, this.availableSize - remaining));
    },
    currentSize() { return this.clamp(this.modelValue); },
    // Arrow keys move the divider in the direction pressed.
    growKey() { return this.pane === 'previous' ? (this.horizontal ? 'ArrowDown' : 'ArrowRight') : (this.horizontal ? 'ArrowUp' : 'ArrowLeft'); },
    shrinkKey() { return this.pane === 'previous' ? (this.horizontal ? 'ArrowUp' : 'ArrowLeft') : (this.horizontal ? 'ArrowDown' : 'ArrowRight'); },
  },
  watch: {
    horizontal: { flush: 'post', handler() { this.finishDrag(); this.measure?.(); } },
  },
  mounted() {
    this.measure = () => {
      const parent = this.$el.parentElement;
      this.availableSize = this.horizontal
        ? Math.max(0, (parent?.clientHeight || 0) - this.$el.offsetHeight)
        : parent?.clientWidth || 0;
      if (!this.$el.getClientRects().length) this.finishDrag();
    };
    this.measure();
    this.observer = new ResizeObserver(this.measure);
    this.observer.observe(this.$el.parentElement);
    this.observer.observe(this.$el);
    window.addEventListener('blur', this.finishDrag);
  },
  beforeUnmount() {
    this.finishDrag();
    this.observer?.disconnect();
    window.removeEventListener('blur', this.finishDrag);
  },
  methods: {
    clamp(size) { return Math.round(Math.max(this.effectiveMin, Math.min(this.maxSize, size))); },
    setSize(size) {
      const value = this.clamp(size);
      // A nudge against a temporary height bound must not replace a saved preference.
      if (!this.horizontal || value !== this.currentSize) this.$emit('update:modelValue', value);
    },
    resetSize() {
      // Reset the preference, even on a canvas too short to show it yet.
      if (this.horizontal) this.$emit('update:modelValue', Math.round(Math.max(this.minSize, Math.min(this.maxLimit, this.defaultSize))));
      else this.setSize(this.defaultSize);
    },
    paneElement() {
      if (this.horizontal) return Array.from(this.$el.parentElement.children).find(el => el.id === this.controls);
      return this.pane === 'previous' ? this.$el.previousElementSibling : this.$el.nextElementSibling;
    },
    startDrag(event) {
      if (!event.isPrimary || event.button !== 0) return;
      event.preventDefault();
      this.finishDrag();
      this.measure();
      // Focus taken only for the drag is released afterwards, so a mouse
      // resize leaves no focus indicator behind.
      const releaseFocus = document.activeElement !== this.$el;
      this.$el.focus({ preventScroll: true });
      const rect = this.paneElement()?.getBoundingClientRect();
      this.drag = {
        id: event.pointerId,
        position: this.horizontal ? event.clientY : event.clientX,
        size: (this.horizontal ? rect?.height : rect?.width) || this.currentSize,
        releaseFocus,
        cursor: document.body.style.cursor,
        userSelect: document.body.style.userSelect,
      };
      this.$el.setPointerCapture(event.pointerId);
      this.dragging = true;
      document.body.style.cursor = this.horizontal ? 'row-resize' : 'col-resize';
      document.body.style.userSelect = 'none';
    },
    moveDrag(event) {
      if (!this.drag || event.pointerId !== this.drag.id) return;
      const delta = (this.horizontal ? event.clientY : event.clientX) - this.drag.position;
      this.setSize(this.drag.size + (this.pane === 'previous' ? delta : -delta));
    },
    finishDrag(event) {
      const drag = this.drag;
      if (!drag || (event?.pointerId != null && event.pointerId !== drag.id)) return;
      this.drag = null;
      this.dragging = false;
      document.body.style.cursor = drag.cursor;
      document.body.style.userSelect = drag.userSelect;
      if (this.$el.hasPointerCapture(drag.id)) this.$el.releasePointerCapture(drag.id);
      if (drag.releaseFocus && document.activeElement === this.$el) this.$el.blur();
    },
    onKeydown(event) {
      if (event.key === 'Home') {
        event.preventDefault();
        this.resetSize();
        return;
      }
      const step = event.shiftKey ? 64 : 16;
      const sizes = {
        [this.growKey]: this.currentSize + step,
        [this.shrinkKey]: this.currentSize - step,
        End: this.maxSize,
      };
      if (!Object.hasOwn(sizes, event.key)) return;
      event.preventDefault();
      this.setSize(sizes[event.key]);
    },
  },
  template: `
    <div class="pane-resize-handle" :class="{ 'is-dragging': dragging, 'pane-resize-handle--horizontal': horizontal }"
         role="separator" tabindex="0" :aria-orientation="horizontal ? 'horizontal' : 'vertical'"
         :aria-label="label" :aria-controls="controls"
         :aria-valuemin="effectiveMin" :aria-valuemax="maxSize" :aria-valuenow="currentSize"
         @pointerdown="startDrag" @pointermove="moveDrag" @pointerup="finishDrag"
         @pointercancel="finishDrag" @lostpointercapture="finishDrag"
         @keydown="onKeydown" @dblclick="resetSize"></div>
  `,
};
