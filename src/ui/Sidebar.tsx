import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import Archive from 'lucide-react-native/icons/archive';
import type { Store } from '../core';
import { FlatList, Platform, StyleSheet, Text, View, type ListRenderItem } from 'react-native';
import { ChevronDown, ChevronRight, ChevronsLeft, Ellipsis, Plus, Search, SquarePen, Trash } from '../icons';
import PageIcon from '../PageIcon';
import useTreeDrag from './useTreeDrag';
import { shallowEqual, useNavigationSnapshot, useUi } from './context';
import { BrandMark, IconButton, Kbd, Tap } from './primitives';
import { color, font, isWeb, metrics, modKey, newNoteShortcut, text, untitled, web } from './theme';
import { onReveal, sidebarData, type SidebarItem } from './tree';

type RowItem = Extract<SidebarItem, { kind: 'row' }>;

const HEADER = 40;
const EMPTY = 72;
const scrollPositions = new WeakMap<Store, number>();

// Width and input method are independent on tablets and hybrid laptops.
function isTouchScreen() {
  return !isWeb || (typeof window !== 'undefined' &&
    (navigator.maxTouchPoints > 0 || window.matchMedia?.('(any-pointer: coarse), (pointer: coarse)').matches));
}

type SidebarProps = { width: number; onCollapse: () => void; insetTop?: number; insetBottom?: number };

export default memo(function Sidebar({ width, onCollapse, insetTop = 0, insetBottom = 0 }: SidebarProps) {
  const ui = useUi();
  const snapshot = useNavigationSnapshot(true);
  const { rows: items, trashCount } = sidebarData(snapshot);
  const touch = ui.compact || isTouchScreen();
  const rowHeight = touch ? 44 : metrics.row;
  const list = useRef<FlatList<SidebarItem>>(null);
  const viewport = useRef(0);
  const scrollTop = useRef(0);
  const mounted = useRef(false);

  const offsets = useMemo(() => {
    const out: number[] = [];
    let y = 0;
    for (const item of items) {
      out.push(y);
      y += item.kind === 'row' ? rowHeight : item.kind === 'header' ? HEADER : EMPTY;
    }
    out.push(y);
    return out;
  }, [items, rowHeight]);

  const selectedKey = 't:' + snapshot.selectedId;
  const selectedIndex = items.findIndex((row) => row.key === selectedKey);
  const selection = useRef<number | undefined>(undefined);
  selection.current = offsets[selectedIndex];
  const revealSelected = useCallback(() => {
    if (!viewport.current) return;
    const selectedY = selection.current;
    const previous = scrollPositions.get(ui.store) ?? 0;
    let offset = mounted.current ? scrollTop.current : previous;
    if (selectedY !== undefined && (selectedY < offset || selectedY + rowHeight > offset + viewport.current)) {
      offset = Math.max(0, selectedY - Math.floor((viewport.current - rowHeight) / 2));
    }
    mounted.current = true;
    if (Math.abs(offset - scrollTop.current) >= 1) {
      list.current?.scrollToOffset({ offset, animated: false });
    }
  }, [rowHeight, ui.store]);

  // Wait for the expanded list to finish layout. Never jump back to the selection
  // when the user is browsing another branch and expands it by hand.
  useLayoutEffect(() => {
    let frame = requestAnimationFrame(revealSelected);
    const unsubscribe = onReveal(ui.store, () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(revealSelected);
    });
    return () => {
      cancelAnimationFrame(frame);
      unsubscribe();
    };
  }, [revealSelected, snapshot.selectedId, ui.store]);

  const getItemLayout = useCallback(
    (_: ArrayLike<SidebarItem> | null | undefined, index: number) => ({
      index,
      offset: offsets[index],
      length: offsets[index + 1] - offsets[index],
    }),
    [offsets],
  );

  const renderItem = useCallback<ListRenderItem<SidebarItem>>(
    ({ item }) =>
      item.kind === 'row' ? (
        <Row item={item} height={rowHeight} touch={touch} nested={item.key.startsWith('t:')} />
      ) : item.kind === 'header' ? (
        <SectionHeader section={item.section} />
      ) : (
        <EmptyTree />
      ),
    [rowHeight, touch],
  );

  return (
    <View style={[styles.sidebar, { width, paddingTop: insetTop }]}>
      <View style={styles.brand}>
        <BrandMark size={24} />
        <Text style={styles.brandName}>Листы</Text>
        <View style={styles.flex} />
        <IconButton label="Скрыть боковую панель" onPress={onCollapse}>
          <ChevronsLeft size={18} color={color.textMuted} strokeWidth={1.8} />
        </IconButton>
      </View>

      <View style={styles.commands}>
        <Command label="Поиск" shortcut={touch ? undefined : `${modKey} K`} onPress={() => ui.open({ type: 'search' })}>
          <Search size={16} color={color.textMuted} strokeWidth={1.9} />
        </Command>
        <Command label="Новая заметка" shortcut={newNoteShortcut} onPress={() => ui.createNote(null)}>
          <SquarePen size={16} color={color.textMuted} strokeWidth={1.9} />
        </Command>
      </View>

      <FlatList
        ref={list}
        onLayout={(e) => {
          viewport.current = e.nativeEvent.layout.height;
          if (!mounted.current) revealSelected();
        }}
        onScroll={(e) => {
          scrollTop.current = Math.max(0, e.nativeEvent.contentOffset.y);
          scrollPositions.set(ui.store, scrollTop.current);
        }}
        scrollEventThrottle={16}
        style={styles.flex}
        contentContainerStyle={styles.list}
        data={items}
        keyExtractor={(item) => item.key}
        renderItem={renderItem}
        getItemLayout={getItemLayout}
        initialNumToRender={40}
        maxToRenderPerBatch={40}
        windowSize={9}
        removeClippedSubviews={Platform.OS === 'android'}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      />

      <View style={[styles.footer, { paddingBottom: 6 + insetBottom }]}>
        <Command label="Архив заметок" onPress={() => ui.open({ type: 'archive' })}>
          <Archive size={16} color={color.textMuted} strokeWidth={1.9} />
        </Command>
        <Command label="Корзина" count={trashCount} onPress={() => ui.open({ type: 'trash' })}>
          <Trash size={16} color={color.textMuted} strokeWidth={1.9} />
        </Command>
      </View>
    </View>
  );
});

function Command({
  label, shortcut, count, onPress, children,
}: { label: string; shortcut?: string; count?: number; onPress: () => void; children: React.ReactNode }) {
  return (
    <Tap
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={({ hovered, pressed }) => [styles.command, (hovered || pressed) && { backgroundColor: pressed ? color.pressed : color.hover }]}
    >
      {({ hovered }) => (
        <>
          <View style={styles.commandIcon}>{children}</View>
          <Text style={styles.commandLabel} numberOfLines={1}>{label}</Text>
          {!!count && <Text style={styles.count}>{count}</Text>}
          {shortcut && isWeb && (hovered || label === 'Поиск') && <Kbd>{shortcut}</Kbd>}
        </>
      )}
    </Tap>
  );
}

function SectionHeader({ section }: { section: 'favorites' | 'notes' }) {
  const ui = useUi();
  return (
    <View style={styles.header}>
      <Text style={[text.section, styles.flex]}>{section === 'favorites' ? 'Избранное' : 'Мои заметки'}</Text>
      {section === 'notes' && (
        <IconButton label="Новая заметка" size={22} onPress={() => ui.createNote(null)}>
          <Plus size={15} color={color.textMuted} strokeWidth={2} />
        </IconButton>
      )}
    </View>
  );
}

function EmptyTree() {
  const ui = useUi();
  return (
    <View style={styles.empty}>
      <Text style={text.small}>Здесь пока пусто.</Text>
      <Tap onPress={() => ui.createNote(null)} accessibilityRole="button">
        {({ hovered }) => (
          <Text style={[styles.emptyLink, hovered && { textDecorationLine: 'underline' }]}>Создать первую заметку</Text>
        )}
      </Tap>
    </View>
  );
}

const Row = memo(function Row({ item, height, nested, touch }: { item: RowItem; height: number; nested: boolean; touch: boolean }) {
  const ui = useUi();
  const more = useRef<View>(null);
  const longPressed = useRef(false);
  const { id } = item;
  const place = nested ? 'row' : 'favorite';
  const [node, setNode] = useState<HTMLElement | null>(null);
  const [focused, setFocused] = useState(false);
  const position = useTreeDrag(id, nested && isWeb && !ui.compact, ui, node);
  const indent = 6 + Math.min(item.depth, 4) * (touch ? 8 : 12) +
    Math.min(Math.max(0, item.depth - 4), 8) * (touch ? 1 : 2);
  const actionSize = touch ? 40 : 24;

  useEffect(() => {
    if (!node) return;
    node.title = item.title || untitled;
    const focus = () => setFocused(true);
    const blur = (e: FocusEvent) => {
      if (!(e.relatedTarget instanceof Node && node.contains(e.relatedTarget))) setFocused(false);
    };
    const contextMenu = (e: MouseEvent) => {
      e.preventDefault();
      if (longPressed.current) return;
      ui.noteMenu(id, { x: e.clientX, y: e.clientY, width: 0, height: 0 }, place);
    };
    node.addEventListener('focusin', focus);
    node.addEventListener('focusout', blur);
    node.addEventListener('contextmenu', contextMenu);
    return () => {
      node.removeEventListener('focusin', focus);
      node.removeEventListener('focusout', blur);
      node.removeEventListener('contextmenu', contextMenu);
    };
  }, [node, item.title, id, place, ui]);

  const openMenu = () => {
    const target = more.current;
    if (!target || ui.compact) return ui.noteMenu(id, null, place);
    target.measureInWindow((x, y, w, h) => ui.noteMenu(id, { x, y, width: w, height: h }, place));
  };

  return (
    <Tap
      accessibilityRole="button"
      ref={isWeb ? setNode as unknown as React.Ref<View> : undefined}
      accessibilityLabel={item.title || untitled}
      aria-current={item.selected ? "page" : undefined}
      aria-expanded={item.hasChildren ? item.expanded : undefined}
      onPress={() => ui.selectNote(id)}
      onLongPress={touch ? () => {
        longPressed.current = true;
        openMenu();
      } : undefined}
      onTouchStart={() => { longPressed.current = false; }}
      onTouchEnd={(event) => {
        // Mobile browsers can synthesize a click on the newly opened menu
        // item under the finger, bypassing the row's long-press handling.
        if (isWeb && longPressed.current) event.preventDefault();
      }}
      delayLongPress={350}
      style={({ hovered, pressed }) => [
        styles.row,
        { height, paddingLeft: indent },
        position === 'inside' ? styles.dropInside : nested && item.selected ? styles.rowSelected : (hovered || pressed) && { backgroundColor: pressed ? color.pressed : color.hover },
      ]}
    >
      {({ hovered }) => {
        const actions = hovered || focused || (touch && item.selected);
        return (
          <>
            {(position === 'before' || position === 'after') && (
              <View pointerEvents="none" style={[styles.dropLine, { left: indent }, position === 'before' ? { top: 0 } : { bottom: -item.span * height }]} />
            )}
            {nested &&
              (item.hasChildren ? (
                <IconButton
                  label={item.expanded ? 'Свернуть' : 'Развернуть'}
                  size={touch ? 28 : 20}
                  hoverColor={color.pressed}
                  onPress={() => ui.store.toggle(id)}
                >
                  {item.expanded ? (
                    <ChevronDown size={14} color={color.textMuted} strokeWidth={2.2} />
                  ) : (
                    <ChevronRight size={14} color={color.textMuted} strokeWidth={2.2} />
                  )}
                </IconButton>
              ) : (
                <View style={{ width: touch ? 28 : 20 }} />
              ))}
            <View style={styles.rowIcon}>
              {item.depth >= 5
                ? <Text accessibilityLabel={`Уровень ${item.depth + 1}`} style={styles.level}>{item.depth + 1}</Text>
                : <PageIcon icon={item.icon} size={17} />}
            </View>
            <View style={styles.labelColumn}>
              <Text
                numberOfLines={1}
                style={[text.label, nested && item.selected && styles.rowTitleSelected, !item.title && styles.untitled]}
              >
                {item.title || untitled}
              </Text>
              {item.conflict && <Text numberOfLines={1} style={styles.conflict}>Копия</Text>}
            </View>
            {actions && (
              <View style={[styles.rowActions, { gap: touch ? 6 : 2 }]}>
                <IconButton ref={more} label="Действия" size={actionSize} hitSlop={0} hoverColor={color.pressed} onPress={openMenu}>
                  <Ellipsis size={15} color={color.textMuted} strokeWidth={2} />
                </IconButton>
                <IconButton label="Добавить вложенную заметку" size={actionSize} hitSlop={0} hoverColor={color.pressed} onPress={() => ui.createNote(id)}>
                  <Plus size={15} color={color.textMuted} strokeWidth={2} />
                </IconButton>
              </View>
            )}
          </>
        );
      }}
    </Tap>
  );
}, (a, b) => a.height === b.height && a.nested === b.nested && shallowEqual(a.item, b.item));

const styles = StyleSheet.create({
  flex: { flex: 1 },
  sidebar: {
    height: '100%',
    backgroundColor: color.sidebar,
    borderRightWidth: StyleSheet.hairlineWidth,
    borderRightColor: color.hairline,
    ...web({ userSelect: 'none' }),
  },
  brand: { height: metrics.topBar, flexDirection: 'row', alignItems: 'center', gap: 10, paddingLeft: 16, paddingRight: 10 },
  brandName: { fontFamily: font.bold, fontSize: 17, color: color.text, letterSpacing: -0.2 },
  commands: { paddingHorizontal: 6, paddingBottom: 4 },
  command: { height: 32, flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 10, borderRadius: 6 },
  commandIcon: { width: 18, alignItems: 'center' },
  commandLabel: { ...text.label, flex: 1 },
  count: { fontFamily: font.medium, fontSize: 12, color: color.textFaint },
  list: { paddingBottom: 12 },
  header: { height: HEADER, flexDirection: 'row', alignItems: 'flex-end', paddingBottom: 6, paddingLeft: 16, paddingRight: 12 },
  empty: { height: EMPTY, paddingHorizontal: 16, paddingTop: 6, gap: 4 },
  emptyLink: { fontFamily: font.medium, fontSize: 13, color: color.brand },
  row: { flexDirection: 'row', alignItems: 'center', marginHorizontal: 6, paddingRight: 4, borderRadius: 6, gap: 4 },
  dropInside: { backgroundColor: '#c9dcfa' },
  dropLine: { position: 'absolute', left: 6, right: 6, height: 2, backgroundColor: color.brand },
  rowSelected: { backgroundColor: color.selected },
  level: { ...text.small, fontSize: 11, borderLeftWidth: 1, borderLeftColor: color.textFaint, paddingLeft: 4 },
  conflict: { ...text.small, color: color.brand, fontSize: 11 },
  rowIcon: { width: 22, alignItems: 'center' },
  labelColumn: { flex: 1, minWidth: 0, marginLeft: 3 },
  rowTitleSelected: { fontFamily: font.semibold, color: color.text },
  untitled: { color: color.textMuted },
  rowActions: { flexDirection: 'row' },
  footer: {
    paddingHorizontal: 6,
    paddingVertical: 6,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: color.hairline,
  },
});
