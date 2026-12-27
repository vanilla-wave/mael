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
    const {top} = anchor.getBoundingClientRect();
    return { top, bottom: top + 30 };
  };
  let rect = getRect();
  const gap = 7;
  // Scroll the enclosing document first if the caret is just outside it.
  if (scroller && (rect.top < top || rect.bottom > bottom)) {
    scroller.scrollTop += rect.top < top ? rect.top - top : rect.bottom - bottom;
    rect = getRect();
  }
  const above = rect.top - gap - top;
  const below = bottom - rect.bottom - gap;
  const upward = below < Math.min(menu.scrollHeight, 320) && above > below;
  const height = Math.max(72, upward ? above : below);
  menu.style.maxHeight = Math.floor(height) + 'px';
  const y = upward ? rect.top - gap - menu.offsetHeight : rect.bottom + gap;
  menu.style.top = Math.max(top, Math.min(y, bottom - menu.offsetHeight)) - anchor.getBoundingClientRect().top + 'px';
}
