import type { TextInput, View } from 'react-native';

// Read the mirror's character range instead of estimating line wraps from a
// string length. The zero-width marker at the end covers the final caret.
function glyph(textarea: HTMLTextAreaElement, offset: number) {
  const text = textarea.previousElementSibling?.firstChild;
  if (text?.nodeType !== Node.TEXT_NODE || offset >= (text.textContent?.length ?? 0)) {
    return textarea.getBoundingClientRect();
  }
  const range = document.createRange();
  range.setStart(text, offset);
  range.setEnd(text, offset + 1);
  return range.getBoundingClientRect();
}

export function edgeColumn(node: HTMLTextAreaElement, offset: number, dir: -1 | 1) {
  const caret = glyph(node, offset);
  const edge = glyph(node, dir === -1 ? 0 : node.value.length);
  return Math.abs(edge.top - caret.top) < 2 ? caret.left : null;
}

/** Nearest character on the first/last visual line at the saved horizontal position. */
export function adjacentOffset(input: TextInput, dir: -1 | 1, x: number) {
  const node = input as unknown as HTMLTextAreaElement;
  let low = 0;
  let high = node.value.length;
  const edge = glyph(node, dir === -1 ? high : 0);
  while (low < high) {
    const mid = (low + high) >>> 1;
    const r = glyph(node, mid);
    if (r.top < edge.top - 2 || (r.top < edge.top + 2 && r.left < x)) low = mid + 1;
    else high = mid;
  }
  if (!low) return 0;
  const a = glyph(node, low - 1);
  const b = glyph(node, low);
  if (Math.abs(a.top - edge.top) < 2 && (b.top > edge.top + 2 || Math.abs(a.left - x) < Math.abs(b.left - x))) {
    return low - 1;
  }
  // Avoid placing the caret inside a surrogate pair.
  return /[\uDC00-\uDFFF]/.test(node.value[low] ?? '') ? low - 1 : low;
}

function viewport(node: HTMLElement) {
  let scroller = node.parentElement;
  while (scroller && !/^(auto|scroll)$/.test(getComputedStyle(scroller).overflowY)) {
    scroller = scroller.parentElement;
  }
  const page = scroller?.getBoundingClientRect();
  const top = Math.max(window.visualViewport?.offsetTop ?? 0, page?.top ?? 0) + 8;
  const visibleBottom = (window.visualViewport?.offsetTop ?? 0) + (window.visualViewport?.height ?? innerHeight);
  const bottom = Math.min(visibleBottom, page?.bottom ?? innerHeight) - 8;
  return { scroller, top, bottom };
}

export function ensureVisible(input: TextInput, offset: number, center = false) {
  const node = input as unknown as HTMLTextAreaElement;
  const { scroller, top, bottom } = viewport(node);
  if (!scroller || !node.isConnected) return;
  const r = glyph(node, Math.min(node.value.length, offset));
  const move = center ? (r.bottom + r.top - bottom - top) / 2
    : r.top < top ? r.top - top : r.bottom > bottom ? r.bottom - bottom : 0;
  if (move) scroller.scrollTop += move;
}

/** Fit the menu around its anchor and keep its own scroll view usable on short screens. */
export function positionMenu(popup: View, row: View, input?: TextInput, offset?: number) {
  const menu = popup as unknown as HTMLElement;
  const anchor = row as unknown as HTMLElement;
  const { top, bottom, scroller } = viewport(anchor);
  const getRect = () => {
    if (input && offset != null) return glyph(input as unknown as HTMLTextAreaElement, offset);
    const rect = anchor.getBoundingClientRect();
    // Leave a wrapped paragraph intact when there is room around it.
    return { top: rect.top, bottom: rect.height < bottom - top - 125 ? rect.bottom : rect.top + 30 };
  };
  menu.style.maxHeight = '';
  let rect = getRect();
  const gap = 7;
  // Scroll the enclosing document first if the caret is just outside it.
  if (scroller && (rect.top < top || rect.bottom > bottom)) {
    scroller.scrollTop += rect.top < top ? rect.top - top : rect.bottom - bottom;
    rect = getRect();
  }
  const above = rect.top - gap - top;
  const below = bottom - rect.bottom - gap;
  const upward = below < menu.offsetHeight && above > below;
  const height = Math.max(84, upward ? above : below);
  menu.style.maxHeight = Math.floor(height) + 'px';
  const y = upward ? rect.top - gap - menu.offsetHeight : rect.bottom + gap;
  menu.style.top = Math.max(top, Math.min(y, bottom - menu.offsetHeight)) - anchor.getBoundingClientRect().top + 'px';
}

type Selection = { start: number; end: number };
type Placement = { touch?: boolean; menu?: boolean; keepX?: boolean; reveal?: boolean };

/** Track only the current selection. After a resize or reflow, reveal it again.
 * A manual swipe only repositions the controls and must never pull the page back. */
export function trackSelection(popup: View, input: TextInput, range: Selection, touch: boolean, keepX: boolean) {
  const node = input as unknown as HTMLTextAreaElement;
  const { scroller } = viewport(node);
  let frame = 0;
  let reveal = false;
  const update = () => {
    frame = 0;
    positionSelection(popup, input, range, { touch, keepX: !reveal, reveal });
    reveal = false;
  };
  const scroll = () => { if (!frame) frame = requestAnimationFrame(update); };
  const resize = () => { reveal = true; scroll(); };
  positionSelection(popup, input, range, { touch, keepX, reveal: true });

  // Ignore the initial observer notification: a Markdown toggle should
  // not recenter the buttons just because their effect subscribed again.
  let width = node.offsetWidth;
  let height = node.offsetHeight;
  const observer = new ResizeObserver(() => {
    if (node.offsetWidth === width && node.offsetHeight === height) return;
    width = node.offsetWidth;
    height = node.offsetHeight;
    resize();
  });
  observer.observe(node);
  scroller?.addEventListener('scroll', scroll, { passive: true });
  window.addEventListener('resize', resize);
  window.visualViewport?.addEventListener('resize', resize);
  window.visualViewport?.addEventListener('scroll', scroll);
  return () => {
    cancelAnimationFrame(frame);
    observer.disconnect();
    scroller?.removeEventListener('scroll', scroll);
    window.removeEventListener('resize', resize);
    window.visualViewport?.removeEventListener('resize', resize);
    window.visualViewport?.removeEventListener('scroll', scroll);
  };
}

/** Match the selected words in GrowingInput's mirror without disturbing the real textarea. */
export function positionSelection(
  popup: View, input: TextInput, selection: Selection, { touch, menu, keepX, reveal }: Placement,
) {
  const bar = popup as unknown as HTMLElement;
  const node = input as unknown as HTMLTextAreaElement;
  const parent = bar.offsetParent;
  if (!parent || !node.isConnected) return;
  const { scroller, top, bottom } = viewport(node);
  const gap = bottom - top < 200 ? (touch ? 9 : 4) : touch ? 21 : 6;
  const lastIndex = Math.max(selection.start, selection.end - 1);
  let first = glyph(node, selection.start);
  let last = glyph(node, lastIndex);
  if (menu) bar.style.maxHeight = '';
  const height = bar.offsetHeight;
  if (reveal && scroller) {
    // A type change can move the last word by many screens. Scroll by the
    // smallest amount needed for the text and one usable row of controls.
    const space = Math.min(height, 156, bottom - top - (last.bottom - first.top) - gap);
    const above = first.top - gap - top;
    const below = bottom - last.bottom - gap;
    let move = 0;
    if (space > 0) {
      // Near the first paragraph there may be no more upward scroll.
      // Prefer the side where the picker can actually fit a complete row.
      const canUseTop = above + scroller.scrollTop >= space;
      const canUseBottom = below + scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop >= space;
      const useTop = canUseTop === canUseBottom ? above > below : canUseTop;
      move = useTop ? Math.max(last.bottom - bottom, Math.min(0, above - space))
        : Math.min(first.top - top, Math.max(0, space - below));
    } else if (first.top > bottom || last.bottom < top) {
      move = last.bottom - bottom;
    }
    if (move) {
      scroller.scrollTop += move;
      first = glyph(node, selection.start);
      last = glyph(node, lastIndex);
    }
  }
  if (!menu) {
    const hidden = last.bottom < top - 8 || first.top > bottom + 8;
    bar.style.visibility = hidden ? 'hidden' : 'visible';
    if (hidden) return;
  }
  const origin = parent.getBoundingClientRect();
  const page = scroller?.getBoundingClientRect();
  const visual = window.visualViewport;
  const left = Math.max(visual?.offsetLeft ?? 0, page?.left ?? 0) + 8;
  const right = Math.min((visual?.offsetLeft ?? 0) + (visual?.width ?? innerWidth), page?.right ?? innerWidth) - 8;
  const mid = Math.abs(first.top - last.top) < 2 ? (first.left + last.right) / 2 : first.left;
  const preferred = keepX ? bar.getBoundingClientRect().left : mid - bar.offsetWidth / 2;
  const x = Math.max(left, Math.min(right - bar.offsetWidth, preferred));
  const above = first.top - top - gap;
  const below = bottom - last.bottom - gap;
  // In landscape or over a keyboard a wrapped word may need one extra
  // line after formatting. Prefer the stable top edge in that case.
  const preferTop = !touch || bottom - top < 200;
  const up = above >= height ? preferTop || below < height : below < height && above > below;
  if (menu) bar.style.maxHeight = Math.max(70, up ? above : below) + 'px';
  const y = up ? first.top - gap - bar.offsetHeight : last.bottom + gap;
  bar.style.left = Math.round(x - origin.left) + 'px';
  bar.style.top = Math.round(Math.max(top, Math.min(y, bottom - bar.offsetHeight)) - origin.top) + 'px';
}
