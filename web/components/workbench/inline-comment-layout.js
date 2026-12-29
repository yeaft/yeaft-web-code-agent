import { rangeTop } from './inline-comment-anchors.js';

// Keep the existing list in tab/source order. Its own scrollport can still be
// scrolled by keyboard or wheel to reach a displaced/offscreen/orphaned card.
// A document scroll only updates scrollTop; geometry is invalidated separately.
export function useCommentLayout(props, comments) {
  const list = Vue.ref(null), track = Vue.ref(null);
  Vue.watch([list, track, () => props.followComments && props.commentSource, comments],
    ([viewport, content, source, notes], _, cleanup) => {
      if (!viewport || !content) return;
      const { scroller, editor, surface, ranges } = source || {};
      const cards = [...content.children];
      if (cards.length !== notes.length) return;
      let frame = 0, geometryDirty = true, reveal = Boolean(props.activeComment);
      const scrollOffset = () => Math.max(0, scroller.scrollTop) + Math.max(0, editor?.scrollTop || 0);
      function align() {
        if (!viewport.clientHeight || !scroller.clientHeight) return;
        const offset = scrollOffset();
        if (geometryDirty) {
          geometryDirty = false;
          const top = viewport.getBoundingClientRect().top;
          const heights = cards.map(card => card.offsetHeight);
          const anchors = notes.map(note => rangeTop(ranges.get(note.id)));
          const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
            + (editor ? Math.max(0, editor.scrollHeight - editor.clientHeight) : 0);
          let end = 0;
          cards.forEach((card, i) => {
            const anchor = anchors[i];
            const next = Math.max(end, anchor === null ? 0 : Math.round(anchor + offset - top));
            card.style.setProperty('--comment-before', `${next - end}px`);
            end = next + heights[i] + 8;
          });
          content.style.minHeight = `${maxScroll + viewport.clientHeight}px`;
        }
        viewport.scrollTop = offset;
      }
      function update() {
        frame = 0;
        if (scroller) align();
        if (!reveal) return;
        reveal = false;
        const card = cards[notes.findIndex(note => note.id === props.activeComment)];
        if (!card) return;
        const port = scroller ? viewport : viewport.closest('.writing-desk');
        const rect = port.getBoundingClientRect(), item = card.getBoundingClientRect();
        const top = scroller ? rect.top : (port.querySelector('.writing-bar')?.getBoundingClientRect().bottom || rect.top);
        if (item.top < top) port.scrollTop += item.top - top;
        else if (item.bottom > rect.bottom) port.scrollTop += Math.min(item.bottom - rect.bottom, item.top - top);
      }
      function schedule() { if (!frame) frame = requestAnimationFrame(update); }
      function invalidate() { geometryDirty = true; schedule(); }
      let observer;
      if (scroller) {
        observer = new ResizeObserver(invalidate);
        for (const element of new Set([viewport, scroller, editor, surface, ...cards])) if (element) observer.observe(element);
        scroller.addEventListener('scroll', schedule, { passive: true });
        editor?.addEventListener('scroll', schedule, { passive: true });
        surface?.addEventListener('load', invalidate, true);
        document.fonts?.addEventListener('loadingdone', invalidate);
      }
      const unwatch = Vue.watch(() => props.activeComment, id => {
        if (id) { reveal = true; schedule(); }
      }, { flush: 'post' });
      if (scroller || reveal) schedule();
      cleanup(() => {
        unwatch();
        cancelAnimationFrame(frame);
        if (!scroller) return;
        observer.disconnect();
        scroller.removeEventListener('scroll', schedule);
        editor?.removeEventListener('scroll', schedule);
        surface?.removeEventListener('load', invalidate, true);
        document.fonts?.removeEventListener('loadingdone', invalidate);
        viewport.scrollTop = 0;
        content.style.minHeight = '';
        for (const card of cards) card.style.removeProperty('--comment-before');
      });
    }, { flush: 'post' });
  return { commentList: list, commentTrack: track };
}
