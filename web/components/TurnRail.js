import { buildTurnRail, railWindow, turnViewport } from '../utils/turn-rail.js';

const DESKTOP_PITCH = 10;
const COMPACT_PITCH = 12;
const PICKER_PITCH = 26;
const BUSY_DELAY = 180;

export default {
  name: 'TurnRail',
  props: { blocks: Array, jump: Function, loadMore: Function },
  template: `
    <div ref="host" class="turn-rail-host" :class="{ 'has-rail': reserveRail }">
      <nav v-if="shown" class="turn-rail" :aria-label="$t('message.turnRail')"
        :style="{ height: height + 'px', top: shift + 'px', '--tick-size': pitch + 'px' }"
        @pointerenter="prime" @wheel.stop @touchstart.stop @touchmove.stop @pointerdown.stop @pointerleave="leave">
        <button v-if="more || loading" class="turn-rail-more" :class="{ 'is-failed': failed }" type="button" @click="older"
          :disabled="loading" :aria-label="$t(moreLabel)" :title="$t(moreLabel)">{{ showBusy ? '…' : failed ? '↻' : '⌃' }}</button>
        <div ref="list" class="turn-rail-list" tabindex="0" role="listbox" :aria-label="$t('message.turnRail')"
          :aria-activedescendant="selected >= range.start && selected < range.end ? uid + selected : undefined"
          @scroll="scrolled" @wheel="wheel" @keydown="keyDown" @focus="focus" @blur="blur" @pointerleave="leave"
          @pointermove="scrub" @touchmove="preventPan" @pointerup="finishHold" @pointercancel="cancelHold"
          @contextmenu="compact && $event.preventDefault()">
          <div :style="{ height: range.length + 'px' }">
            <div v-for="{ entry, index } in ticks" :key="entry.key" :id="uid + index" role="option"
              :aria-selected="selected === index" :aria-current="index === activeIndex ? 'step' : undefined"
              :data-distance="activeIndex < 0 ? null : Math.abs(index - activeIndex)"
              :aria-label="entry.snippet || $t('yeaft.outline.nonText')"
              class="turn-rail-tick" :class="{ 'is-mounted': mounted.has(entry.rowId), 'is-current': index === activeIndex, 'is-preview': selected === index && !!preview }"
              :style="{ top: index * pitch + 'px' }" @pointermove="point($event, index)"
              @pointerdown="hold($event, entry)" @click="clickTick($event, entry)"></div>
          </div>
        </div>
        <div v-if="range.max" class="turn-rail-track" aria-hidden="true" @pointerdown="startDrag" @pointermove="drag"
          @pointerup="stopDrag" @pointercancel="stopDrag" @lostpointercapture="stopDrag">
          <i :style="{ height: range.thumb + 'px', top: range.thumbTop + 'px' }"></i>
        </div>
        <div v-if="notice || preview" class="turn-rail-preview" :style="{ top: previewTop + 'px' }">
          <span v-if="notice" role="status">{{ $t(notice) }}</span>
          <template v-else>
            <small v-if="!more && !loading">{{ selected + 1 }} / {{ entries.length }}</small>
            <span dir="auto">{{ preview.snippet || $t('yeaft.outline.nonText') }}</span>
          </template>
        </div>
      </nav>
    </div>
  `,
  setup(props, { expose }) {
    const store = Pinia.useChatStore();
    const uid = `rail-${Vue.getCurrentInstance().uid}-`;
    const host = Vue.ref(null);
    const list = Vue.ref(null);
    const available = Vue.ref(0);
    const compact = Vue.ref(false);
    const picking = Vue.ref(false);
    const pitch = Vue.computed(() => !compact.value ? DESKTOP_PITCH : picking.value ? PICKER_PITCH : COMPACT_PITCH);
    const offset = Vue.ref(0);
    const mounted = Vue.shallowRef(new Set());
    const active = Vue.ref('');
    const cursor = Vue.ref('');
    const notice = Vue.ref('');
    const native = Vue.computed(() => store.currentView === 'yeaft' && !!store.yeaftActiveSessionFilter);
    const indexed = Vue.computed(() => native.value && store.hasAgentCapability?.(store.currentAgent, 'session_history_outline'));
    // Use the cached pages, not the live outline getter: assistant deltas do not belong on the rail.
    const outline = Vue.computed(() => indexed.value && store.yeaftHistoryOutlineBySession[store.getYeaftMessageWindowKey()]);
    const entries = Vue.computed(() => buildTurnRail(props.blocks, outline.value?.results));
    const loading = Vue.computed(() => indexed.value ? outline.value?.loading : native.value ? store.yeaftLoadingMoreHistory : store.loadingMoreMessages);
    const failed = Vue.computed(() => !!outline.value?.error);
    const more = Vue.computed(() => {
      if (!native.value) return store.hasMoreMessages;
      if (indexed.value && outline.value?.loaded) return outline.value.hasMore;
      return store.yeaftHasMoreHistory || store.hasHiddenYeaftMessages || failed.value;
    });
    const showBusy = Vue.ref(false);
    Vue.watch(loading, (busy, _, cleanup) => {
      if (!busy) { showBusy.value = false; return; }
      const delay = setTimeout(() => { showBusy.value = true; }, BUSY_DELAY);
      cleanup(() => clearTimeout(delay));
    }, { immediate: true });
    const moreLabel = Vue.computed(() => loading.value ? 'yeaft.outline.loading' : failed.value ? 'message.railRetry' : 'message.loadMore');
    const capacity = Vue.computed(() => Math.min(19, Math.floor(available.value * 0.66 / pitch.value)) * pitch.value);
    const height = Vue.computed(() => Math.min(entries.value.length * pitch.value, capacity.value));
    // Keep the bottom edge fixed even when a short final page removes the arrow.
    const anchored = Vue.ref(false);
    Vue.watchEffect(() => {
      if (entries.value.length && (more.value || loading.value)) anchored.value = true;
    });
    const shift = Vue.computed(() => anchored.value ? (capacity.value - height.value) / 2 : 0);
    const shown = Vue.computed(() => height.value > 0 && (entries.value.length > 1 || more.value || loading.value));
    // A bounded first page can contain only the end of a reply. Give it
    // the final text width during backfill without inventing a clickable tick.
    const reserveRail = Vue.computed(() => {
      if (shown.value) return true;
      if (!native.value || !props.blocks?.length || entries.value.length) return false;
      // On reload the cached reply is already visible during delta validation,
      // before prefetch starts. Keep its width stable across both requests.
      return !!store.activeYeaftHistoryState?.serverHasMore;
    });
    const range = Vue.computed(() => railWindow(entries.value.length, pitch.value, height.value, offset.value));
    const ticks = Vue.computed(() => entries.value.slice(range.value.start, range.value.end)
      .map((entry, i) => ({ entry, index: range.value.start + i })));
    // The follow target is known before the virtual rows' first layout pass.
    const atTail = Vue.ref(true);
    const activeIndex = Vue.computed(() => atTail.value ? entries.value.length - 1
      : active.value ? entries.value.findIndex(entry => entry.rowId === active.value) : -1);
    const preview = Vue.computed(() => cursor.value && entries.value.find(entry => entry.key === cursor.value));
    const selected = Vue.computed(() => preview.value ? entries.value.indexOf(preview.value) : activeIndex.value);
    const previewTop = Vue.computed(() => Math.max(0, Math.min(height.value, (selected.value + 0.5) * pitch.value - range.value.offset)));
    let observer, dragging, timer, holdTimer;
    let held = false, keyboard = false, generation = 0;
    function measure(pinned, following = true) {
      const container = host.value?.parentElement;
      if (!container) return;
      const rows = [...container.querySelectorAll('.virtual-transcript-item [data-rail-prompt]')];
      const view = turnViewport(rows, container.getBoundingClientRect().top, container.clientHeight,
        container.scrollHeight - container.scrollTop - container.clientHeight <= 2, pinned);
      if (view.mounted.length !== mounted.value.size || view.mounted.some(id => !mounted.value.has(id))) mounted.value = new Set(view.mounted);
      // During resize and streaming a following transcript can briefly report
      // the previous turn's geometry while VirtualTranscript remeasures the tail.
      atTail.value = following;
      if (view.active) active.value = view.active;
    }
    expose({ measure });
    Vue.onMounted(() => {
      const container = host.value.parentElement;
      const resize = () => {
        available.value = container.clientHeight;
        host.value.style.setProperty('--rail-preview-width', `${Math.max(1, container.clientWidth - 60)}px`);
        compact.value = container.clientWidth < 480 || window.matchMedia('(pointer: coarse)').matches;
      };
      resize();
      if (typeof ResizeObserver !== 'undefined') {
        observer = new ResizeObserver(resize);
        observer.observe(container);
      }
      measure();
    });
    Vue.onBeforeUnmount(() => { observer?.disconnect(); clearTimeout(timer); release(); generation++; });
    function scroll(top) {
      if (!list.value) return;
      list.value.scrollTop = Math.max(0, Math.min(range.value.max, top));
      offset.value = list.value.scrollTop;
    }
    function reveal(index) {
      if (index < 0 || !list.value) return;
      const y = index * pitch.value;
      if (y < offset.value || y + pitch.value > offset.value + height.value) scroll(y - (height.value - pitch.value) / 2);
    }
    // Prepending an outline page must keep the same tick under the pointer.
    Vue.watch(entries, (next, previous) => {
      if (!previous.length) return;
      const first = Math.floor(offset.value / pitch.value);
      const anchor = previous[first]?.key;
      const index = next.findIndex(entry => entry.key === anchor);
      if (index >= 0 && index !== first) scroll(offset.value + (index - first) * pitch.value);
    }, { flush: 'post' });
    const currentKey = Vue.computed(() => entries.value[activeIndex.value]?.key);
    Vue.watch([currentKey, height, list], () => { if (!dragging && !cursor.value) reveal(activeIndex.value); }, { flush: 'post' });
    Vue.watch(pitch, () => reveal(selected.value), { flush: 'post' });
    // A deliberate visit can fill up to six 50-entry outline pages (~150 questions).
    // No transcript loads on hover, no background scan on every Session switch.
    let remaining = 0;
    function prime(event) {
      if (event?.pointerType === 'touch') return;
      if (indexed.value && !outline.value?.loaded && !failed.value && more.value) older();
    }
    function older() {
      if (loading.value || !more.value) return;
      if (!indexed.value) return props.loadMore();
      remaining = 5;
      loadPage();
    }
    function loadPage() {
      if (!store.loadYeaftHistoryOutline({ append: !!outline.value?.loaded && !failed.value, force: failed.value })) remaining = 0;
    }
    Vue.watch(loading, (busy, wasBusy) => {
      if (!wasBusy || busy) return;
      if (!remaining || !indexed.value || !outline.value?.loaded || failed.value || !more.value) { remaining = 0; return; }
      remaining--;
      loadPage();
    });
    function scrolled(event) {
      const previous = offset.value;
      offset.value = event.target.scrollTop;
      // Programmatic prepend compensation already wrote offset; it must not
      // dismiss the preview while the pointer is stationary over the same tick.
      if (!keyboard && previous !== offset.value) cursor.value = '';
      if (offset.value < previous && offset.value <= pitch.value * 2 && !failed.value) older();
    }
    function wheel(event) {
      if (event.ctrlKey) return;
      keyboard = false;
      if (event.deltaY < 0 && offset.value <= 1 && !failed.value && indexed.value) older();
    }
    function point(event, index) {
      if (event.pointerType === 'touch') return;
      keyboard = false;
      cursor.value = entries.value[index]?.key;
    }
    // Keep the marks under the finger until lift. Only then spread them
    // apart for a deliberate second tap. A quick swipe stays native.
    let press;
    function hold(event, entry) {
      if (event.pointerType === 'touch' && !event.isPrimary) return;
      release();
      held = false;
      if (!compact.value || event.pointerType !== 'touch') return;
      press = { id: event.pointerId, x: event.clientX, y: event.clientY };
      holdTimer = setTimeout(() => {
        if (!list.value || !entries.value.some(item => item.key === entry.key)) return;
        held = true;
        list.value.focus({ preventScroll: true });
        keyboard = true;
        cursor.value = entry.key;
      }, 350);
    }
    function scrub(event) {
      if (press?.id !== event.pointerId) return;
      if (!held) {
        if (Math.hypot(event.clientX - press.x, event.clientY - press.y) > 8) release();
        return;
      }
      // Touch implicitly captures the starting tick, not the tick under it.
      const el = list.value;
      const y = Math.max(0, Math.min(el.clientHeight - 1, event.clientY - el.getBoundingClientRect().top));
      const entry = entries.value[Math.floor((el.scrollTop + y) / pitch.value)];
      if (entry) cursor.value = entry.key;
    }
    function preventPan(event) {
      // touch-action cannot change after pointerdown. Only cancel scrolling
      // once the long press has won, never on a normal list swipe.
      if (press && held && event.cancelable) event.preventDefault();
    }
    function finishHold(event) {
      if (press?.id !== event.pointerId) return;
      if (held) picking.value = true;
      release();
    }
    function cancelHold(event) {
      if (press?.id !== event.pointerId) return;
      if (held) blur();
      else release();
    }
    function release() { clearTimeout(holdTimer); press = null; }
    function clickTick(event, entry) {
      if (!held || !event.detail) choose(entry);
    }
    function leave() { if (!keyboard) cursor.value = ''; }
    function focus() {
      if (press || !list.value?.matches(':focus-visible')) return;
      prime();
      keyboard = true;
      picking.value = true;
      cursor.value = entries.value[activeIndex.value]?.key || entries.value[0]?.key;
      reveal(selected.value);
    }
    function blur() { release(); picking.value = false; keyboard = false; leave(); }
    function keyDown(event) {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const page = Math.max(1, Math.floor(height.value / pitch.value) - 1);
      const index = Math.max(0, selected.value);
      const target = { ArrowUp: index - 1, ArrowDown: index + 1, Home: 0, End: entries.value.length - 1,
        PageUp: index - page, PageDown: index + page }[event.key];
      if (event.key === 'Escape') { blur(); return; }
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); choose(entries.value[index]); return; }
      if (!Number.isFinite(target)) return;
      event.preventDefault();
      keyboard = true;
      picking.value = true;
      cursor.value = entries.value[Math.max(0, Math.min(entries.value.length - 1, target))]?.key;
      reveal(selected.value);
      if (target <= 0 && indexed.value) older();
    }
    async function choose(entry) {
      if (!entry) return;
      const current = ++generation;
      clearTimeout(timer);
      blur();
      notice.value = '';
      if (entry.result) timer = setTimeout(() => { notice.value = 'yeaft.outline.loading'; }, BUSY_DELAY);
      let ok;
      try {
        ok = await props.jump(entry);
      } finally {
        if (generation === current) {
          clearTimeout(timer);
          notice.value = '';
        }
      }
      if (generation !== current) return;
      if (ok === false) {
        notice.value = 'message.railError';
        timer = setTimeout(() => { notice.value = ''; }, 3000);
      }
    }
    function startDrag(event) {
      if (event.button !== 0) return;
      blur();
      const y = event.clientY - event.currentTarget.getBoundingClientRect().top;
      const { thumb, thumbTop } = range.value;
      dragging = { id: event.pointerId, grab: y >= thumbTop && y <= thumbTop + thumb ? y - thumbTop : thumb / 2 };
      event.currentTarget.setPointerCapture(event.pointerId);
      drag(event);
    }
    function drag(event) {
      if (dragging?.id !== event.pointerId || !range.value.travel) return;
      const y = event.clientY - event.currentTarget.getBoundingClientRect().top - dragging.grab;
      scroll(y / range.value.travel * range.value.max);
    }
    function stopDrag(event) {
      if (dragging?.id !== event.pointerId) return;
      dragging = null;
      if (offset.value <= 1 && indexed.value) older();
    }
    return { uid, host, list, shown, reserveRail, range, ticks, entries, activeIndex, selected, mounted, pitch, height, shift, notice, preview, previewTop,
      compact, more, failed, loading, showBusy, moreLabel, prime, older, scrolled, wheel, keyDown, point,
      hold, scrub, preventPan, finishHold, cancelHold, clickTick, leave, focus, blur, startDrag, drag, stopDrag };
  },
};
