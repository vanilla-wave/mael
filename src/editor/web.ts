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

/** Match the selected words in GrowingInput's mirror without disturbing the real textarea. */
export function positionSelection(
  popup: View, input: TextInput, selection: { start: number; end: number }, touch: boolean, menu = false, keepX = false,
) {
  const bar = popup as unknown as HTMLElement;
  const node = input as unknown as HTMLTextAreaElement;
  const parent = bar.offsetParent;
  if (!parent || !node.isConnected) return;
  const { scroller, top, bottom } = viewport(node);
  const gap = bottom - top < 200 ? 4 : touch ? 15 : 9;
  const lastIndex = Math.max(selection.start, selection.end - 1);
  let first = glyph(node, selection.start);
  let last = glyph(node, lastIndex);
  if (menu) bar.style.maxHeight = '';
  const height = bar.offsetHeight;
  // If the software keyboard has just opened, expose the selection
  // and at least one full result. Never scroll a long block to its start.
  if (menu && scroller) {
    const space = Math.min(height, 114, bottom - top - (last.bottom - first.top) - gap);
    const above = first.top - gap - top;
    const below = bottom - last.bottom - gap;
    if (space > 0 && (Math.max(above, below) < space || last.bottom > bottom || first.top < top)) {
      const up = above > below;
      const move = up ? Math.max(last.bottom - bottom, Math.min(0, above - space))
        : Math.min(first.top - top, Math.max(0, space - below));
      scroller.scrollTop += move;
      first = glyph(node, selection.start);
      last = glyph(node, lastIndex);
    }
  }
  const origin = parent.getBoundingClientRect();
  const page = scroller?.getBoundingClientRect();
  const left = (page?.left ?? 0) + 8;
  const right = (page?.right ?? window.innerWidth) - 8;
  const mid = Math.abs(first.top - last.top) < 2 ? (first.left + last.right) / 2 : first.left;
  const preferred = keepX ? bar.getBoundingClientRect().left : mid - bar.offsetWidth / 2;
  const x = Math.max(left, Math.min(right - bar.offsetWidth, preferred));
  const above = first.top - top - gap;
  const below = bottom - last.bottom - gap;
  const up = above >= height ? !touch || below < height : below < height && above > below;
  if (menu) bar.style.maxHeight = Math.max(70, up ? above : below) + 'px';
  const y = up ? first.top - gap - bar.offsetHeight : last.bottom + gap;
  bar.style.left = Math.round(x - origin.left) + 'px';
  bar.style.top = Math.round(Math.max(top, Math.min(y, bottom - bar.offsetHeight)) - origin.top) + 'px';
}
