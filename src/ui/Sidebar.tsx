import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import Moon from 'lucide-react-native/icons/moon';
import Sun from 'lucide-react-native/icons/sun';
import Settings from 'lucide-react-native/icons/settings';
import { usePreferences } from './Preferences';
import Archive from 'lucide-react-native/icons/archive';
import type { Store } from '../core';
import { FlatList, Platform, StyleSheet, Text, View, type ListRenderItem } from 'react-native';
import { ChevronDown, ChevronRight, ChevronsLeft, Ellipsis, House, Plus, Search, SquarePen, Star, Trash } from '../icons';
import PageIcon from '../PageIcon';
import useTreeDrag, { useRootDrop } from './useTreeDrag';
import { shallowEqual, useNavigationSnapshot, useUi } from './context';
import { BrandMark, IconButton, Kbd, Tap } from './primitives';
import { themed, useTheme, font, isWeb, metrics, modKey, newNoteShortcut, untitled, web } from './theme';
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
  const styles = useStyles();
  const { color, dark, shadow } = useTheme();
  const ui = useUi();
  const snapshot = useNavigationSnapshot(true);
  const { setScheme } = usePreferences();
  const [rootNode, setRootNode] = useState<HTMLElement | null>(null);
  const root = useRootDrop(rootNode);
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

  const requested = useRef(snapshot.selectedId);
  const layout = useRef({ items, offsets });
  layout.current = { items, offsets };
  const revealSelected = useCallback(() => {
    if (!viewport.current) return;
    const { items, offsets } = layout.current;
    const key = 't:' + requested.current;
    const selectedY = offsets[items.findIndex(item => item.key === key)];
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
    requested.current = snapshot.selectedId;
    let frame = requestAnimationFrame(revealSelected);
    const unsubscribe = onReveal(ui.store, id => {
      requested.current = id;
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
    <View style={[styles.sidebar, { width, paddingTop: insetTop }, root.dragging && { zIndex: 1 }]}>
      <View style={styles.brand}>
        <Tap
          ref={isWeb ? setRootNode as unknown as React.Ref<View> : undefined}
          accessibilityRole="button" accessibilityLabel={'Открыть пространство «' + ui.workspaceName + '»'}
          accessibilityState={{selected: snapshot.selectedId === null}}
          onPress={() => ui.selectNote(null)}
          style={({ hovered }) => [
            styles.workspace, (hovered || snapshot.selectedId === null) && { backgroundColor: color.hover },
            root.dragging && { borderColor: color.brand }, root.over && styles.dropInside,
          ]}
        >
          <BrandMark size={23} />
          <Text numberOfLines={1} style={styles.brandName}>{root.dragging ? 'В корень' : ui.workspaceName}</Text>
        </Tap>
        <IconButton label={dark ? 'Включить светлую тему' : 'Включить тёмную тему'}
          size={touch ? 36 : 28}
          onPress={() => {
            if (!setScheme(dark ? 'light' : 'dark')) ui.toast('Тема изменена до закрытия приложения');
          }}>
          {dark ? <Sun size={17} color={color.textSoft} /> : <Moon size={16} color={color.textSoft} />}
        </IconButton>
        <IconButton label="Настройки пространства" size={touch ? 36 : 28} onPress={() => ui.open({ type: 'settings' })}>
          <Settings size={16} color={color.textSoft} strokeWidth={1.8} />
        </IconButton>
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
          const height = e.nativeEvent.layout.height;
          const shrank = height < viewport.current;
          viewport.current = height;
          if (!mounted.current || shrank) revealSelected();
        }}
        onScroll={(e) => {
          scrollTop.current = Math.max(0, e.nativeEvent.contentOffset.y);
          scrollPositions.set(ui.store, scrollTop.current);
        }}
        scrollEventThrottle={16}
        style={styles.flex}
        contentContainerStyle={styles.list}
        ListFooterComponent={isWeb && !ui.compact ? RootTail : undefined}
        ListFooterComponentStyle={styles.fill}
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
      {root.preview && (
        <View
          ref={root.preview.ref as unknown as React.Ref<View>}
          testID="note-drag-preview"
          aria-hidden
          pointerEvents="none"
          style={[styles.preview, shadow]}
        >
          <PageIcon icon={root.preview.note.icon} size={17} />
          <Text numberOfLines={1} style={styles.previewLabel}>{root.preview.note.title || untitled}</Text>
        </View>
      )}
    </View>
  );
});

function RootTail() {
  const ui = useUi();
  const { color, text } = useTheme();
  const styles = useStyles();
  const [node, setNode] = useState<HTMLElement | null>(null);
  const { dragging, over } = useRootDrop(node, 'tail');
  return (
    <View ref={setNode as unknown as React.Ref<View>} style={[styles.fill, over && styles.dropInside]}>
      {dragging && (
        <View pointerEvents="none" style={styles.rootTarget}>
          <House size={15} color={color.brand} />
          <Text numberOfLines={1} style={[text.small, { color: color.brand }]}>В корень · {ui.workspaceName}</Text>
        </View>
      )}
    </View>
  );
}

function Command({
  label, shortcut, count, onPress, children,
}: { label: string; shortcut?: string; count?: number; onPress: () => void; children: React.ReactNode }) {
  const styles = useStyles();
  const { color } = useTheme();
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
  const styles = useStyles();
  const { color, text } = useTheme();
  const ui = useUi();
  return (
    <View style={styles.header}>
      <Text style={[text.section, styles.flex]}>{section === 'favorites' ? 'Избранное' : 'Страницы'}</Text>
      {section === 'notes' && (
        <IconButton label="Новая заметка" size={22} onPress={() => ui.createNote(null)}>
          <Plus size={15} color={color.textMuted} strokeWidth={2} />
        </IconButton>
      )}
    </View>
  );
}

function EmptyTree() {
  const styles = useStyles();
  const { text } = useTheme();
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
  const styles = useStyles();
  const { color, text } = useTheme();
  const ui = useUi();
  const more = useRef<View>(null);
  const longPressed = useRef(false);
  const touching = useRef(false);
  const { id } = item;
  const place = nested ? 'row' : 'favorite';
  const [node, setNode] = useState<HTMLElement | null>(null);
  const [focused, setFocused] = useState(false);
  const position = useTreeDrag(id, nested && isWeb && !ui.compact, ui, node);
  const indentAt = (depth: number) => 6 + Math.min(depth, 4) * (touch ? 8 : 12) +
    Math.min(Math.max(0, depth - 4), 8) * (touch ? 1 : 2);
  const indent = indentAt(item.depth);
  const actionSize = touch ? 40 : 24;

  useEffect(() => {
    if (!node) return;
    node.title = item.title || untitled;
    const focus = () => setFocused(true);
    const blur = (e: FocusEvent) => {
      if (!(e.relatedTarget instanceof Node && node.contains(e.relatedTarget))) setFocused(false);
    };
    const resetMouse = (e: PointerEvent) => {
      if (e.pointerType === 'mouse') longPressed.current = false;
    };
    const contextMenu = (e: MouseEvent) => {
      e.preventDefault();
      if (longPressed.current) return;
      ui.noteMenu(id, { x: e.clientX, y: e.clientY, width: 0, height: 0 }, place);
    };
    node.addEventListener('focusin', focus);
    node.addEventListener('focusout', blur);
    node.addEventListener('pointerdown', resetMouse);
    node.addEventListener('contextmenu', contextMenu);
    return () => {
      node.removeEventListener('focusin', focus);
      node.removeEventListener('focusout', blur);
      node.removeEventListener('pointerdown', resetMouse);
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
        if (isWeb && !touching.current) return;
        longPressed.current = true;
        openMenu();
      } : undefined}
      onTouchStart={() => { touching.current = true; longPressed.current = false; }}
      onTouchCancel={() => { touching.current = false; }}
      onTouchEnd={(event) => {
        touching.current = false;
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
        const actions = hovered || focused || (touch && (!nested || item.selected));
        return (
          <>
            {position && position !== 'inside' && (
              <View pointerEvents="none" style={[styles.dropLine, { left: indentAt(position.depth) },
                position.edge === 'before' ? { top: -2 } : { bottom: 0 }]} />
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
              <View style={[styles.rowActions, { gap: touch ? 6 : 2 }, touch && !nested && { marginLeft: -4 }]}>
                <IconButton ref={more} label="Действия" size={actionSize} hitSlop={0} hoverColor={color.pressed} onPress={openMenu}>
                  <Ellipsis size={15} color={color.textMuted} strokeWidth={2} />
                </IconButton>
                {/* On touch, favorite rows keep creation in the menu to leave room for the title. */}
                {(nested || !touch) && (
                  <IconButton label="Добавить вложенную заметку" size={actionSize} hitSlop={0} hoverColor={color.pressed} onPress={() => ui.createNote(id)}>
                    <Plus size={15} color={color.textMuted} strokeWidth={2} />
                  </IconButton>
                )}
                {!nested && <UnpinButton item={item} size={actionSize} />}
              </View>
            )}
          </>
        );
      }}
    </Tap>
  );
}, (a, b) => a.height === b.height && a.nested === b.nested && shallowEqual(a.item, b.item));

function UnpinButton({ item, size }: { item: RowItem; size: number }) {
  const ui = useUi();
  const { color } = useTheme();
  const label = 'Убрать из избранного «' + (item.title || untitled) + '»';
  const unpin = () => ui.attempt(() => {
    ui.store.update(item.id, { favorite: false });
    ui.toast('Убрано из избранного', {
      label: 'Отменить',
      run: () => ui.attempt(() => ui.store.update(item.id, { favorite: true }), 'Не удалось вернуть в избранное'),
    });
  }, 'Не удалось убрать из избранного');
  return (
    <IconButton
      label={label}
      size={size}
      hitSlop={0}
      hoverColor={color.pressed}
      onPress={unpin}
      ref={isWeb ? node => { if (node) (node as unknown as HTMLElement).title = label; } : undefined}
      {...(isWeb && { onMouseDown: (event: MouseEvent) => event.preventDefault() })}
    >
      <Star size={16} color={color.star} fill={color.star} strokeWidth={1.7} />
    </IconButton>
  );
}

const useStyles = themed(({ color, text }) => StyleSheet.create({
  flex: { flex: 1 },
  sidebar: {
    height: '100%',
    backgroundColor: color.sidebar,
    borderRightWidth: StyleSheet.hairlineWidth,
    borderRightColor: color.hairline,
    ...web({ userSelect: 'none' }),
  },
  brand: { height: metrics.topBar, flexDirection: 'row', alignItems: 'center', gap: 2, paddingHorizontal: 8 },
  workspace: { flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 8, height: 38, paddingHorizontal: 6,
    borderRadius: 7, borderWidth: 1, borderColor: 'transparent' },
  brandName: { fontFamily: font.semibold, fontSize: 15, flexShrink: 1, color: color.text, letterSpacing: -0.2 },
  commands: { paddingHorizontal: 6, paddingBottom: 4 },
  command: { height: 32, flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 10, borderRadius: 6 },
  commandIcon: { width: 18, alignItems: 'center' },
  commandLabel: { ...text.label, flex: 1 },
  count: { fontFamily: font.medium, fontSize: 12, color: color.textFaint },
  list: { flexGrow: 1, paddingBottom: 12 },
  fill: { flexGrow: 1, borderRadius: 6 },
  rootTarget: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 16 },
  header: { height: HEADER, flexDirection: 'row', alignItems: 'flex-end', paddingBottom: 6, paddingLeft: 16, paddingRight: 12 },
  empty: { height: EMPTY, paddingHorizontal: 16, paddingTop: 6, gap: 4 },
  emptyLink: { fontFamily: font.medium, fontSize: 13, color: color.brand },
  row: { flexDirection: 'row', alignItems: 'center', marginHorizontal: 6, paddingRight: 4, borderRadius: 6, gap: 4 },
  dropInside: { backgroundColor: color.dropInside },
  // Keep the entire line above the gap. The next cell can have an opaque selection.
  dropLine: { position: 'absolute', left: 6, right: 6, height: 2, borderRadius: 1, backgroundColor: color.brand },
  preview: {
    ...web({ position: 'fixed', userSelect: 'none' }), top: 0, left: 0, zIndex: 1,
    flexDirection: 'row', alignItems: 'center', gap: 8, maxWidth: metrics.sidebar,
    height: 34, paddingHorizontal: 11, borderRadius: 8, backgroundColor: color.panel,
  },
  previewLabel: { ...text.label, color: color.text, flexShrink: 1 },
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
}));
