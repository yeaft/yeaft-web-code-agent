/**
 * Shared Cosmic Web composer helpers: follow-up length limit & viewport-contained
 * Agent picker popover geometry so short mobile/landscape drawers never clip options.
 */

export const COSMIC_WEB_FOLLOW_UP_MAX_LENGTH = 500;

/**
 * Compute viewport-clamped `position: fixed` styling for `.cw-agent-popover`
 * anchored to `.cw-composer-bar`. Opens above the composer when space permits,
 * flips below if above is cramped and below has more room, and always bounds
 * `maxHeight` inside the visible viewport so every option remains reachable.
 */
export function computeAgentPopoverStyle(anchorEl, {
  viewportWidth,
  viewportHeight,
  maxHeight = 240,
  minWidth = 210,
  maxWidth = 280,
  pad = 8,
  gap = 8,
} = {}) {
  if (!anchorEl || typeof anchorEl.getBoundingClientRect !== 'function') return {};
  const rect = anchorEl.getBoundingClientRect();
  if (!rect || (rect.width === 0 && rect.height === 0 && rect.top === 0 && rect.bottom === 0)) {
    return {};
  }
  const vw = Number(viewportWidth || (typeof window !== 'undefined' ? window.innerWidth : 0)) || 1280;
  const vh = Number(viewportHeight || (typeof window !== 'undefined' ? window.innerHeight : 0)) || 720;
  const maxAvailWidth = Math.max(120, vw - pad * 2);
  const targetWidth = Math.min(maxWidth, Math.max(Math.min(minWidth, maxAvailWidth), Math.min(rect.width, maxWidth)), maxAvailWidth);
  const left = Math.max(pad, Math.min(rect.left, vw - targetWidth - pad));
  const spaceAbove = Math.max(0, rect.top - gap - pad);
  const spaceBelow = Math.max(0, vh - rect.bottom - gap - pad);
  const openBelow = spaceAbove < 110 && spaceBelow > spaceAbove;
  const availHeight = openBelow ? spaceBelow : spaceAbove;
  const resolvedMaxHeight = Math.max(64, Math.min(maxHeight, Math.floor(availHeight)));

  const style = {
    position: 'fixed',
    left: `${Math.round(left)}px`,
    width: `${Math.round(targetWidth)}px`,
    maxHeight: `${resolvedMaxHeight}px`,
  };
  if (openBelow) {
    const rawTop = rect.bottom + gap;
    style.top = `${Math.round(Math.max(pad, Math.min(rawTop, vh - pad - resolvedMaxHeight)))}px`;
    style.bottom = 'auto';
  } else {
    const rawBottom = vh - rect.top + gap;
    style.bottom = `${Math.round(Math.max(pad, Math.min(rawBottom, vh - pad - resolvedMaxHeight)))}px`;
    style.top = 'auto';
  }
  return style;
}
