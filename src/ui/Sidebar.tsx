import { memo, useCallback, useMemo, useRef } from 'react';
import { FlatList, Platform, StyleSheet, Text, View, type ListRenderItem } from 'react-native';
import { ChevronDown, ChevronRight, ChevronsLeft, Ellipsis, Plus, Search, SquarePen, Trash } from '../icons';
import PageIcon from '../PageIcon';
import useTreeDrag from './useTreeDrag';
import { shallowEqual, useNavigationSnapshot, useUi } from './context';
import { BrandMark, IconButton, Kbd, Tap } from './primitives';
import { color, font, isWeb, metrics, modKey, text, untitled, web } from './theme';
import { sidebarData, type SidebarItem } from './tree';

type RowItem = Extract<SidebarItem, { kind: 'row' }>;

const HEADER = 40;
const EMPTY = 72;

type SidebarProps = { width: number; onCollapse: () => void; insetTop?: number; insetBottom?: number };

export default memo(function Sidebar({ width, onCollapse, insetTop = 0, insetBottom = 0 }: SidebarProps) {
  const ui = useUi();
  const { rows: items, trashCount } = sidebarData(useNavigationSnapshot(true));
  const rowHeight = ui.compact ? 40 : metrics.row;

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
        <Row item={item} height={rowHeight} nested={item.key.startsWith('t:')} />
      ) : item.kind === 'header' ? (
        <SectionHeader section={item.section} />
      ) : (
        <EmptyTree />
      ),
    [rowHeight],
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
        <Command label="Поиск" shortcut={`${modKey} K`} onPress={() => ui.open({ type: 'search' })}>
          <Search size={16} color={color.textMuted} strokeWidth={1.9} />
        </Command>
        <Command label="Новая заметка" shortcut={`${modKey} N`} onPress={() => ui.createNote(null)}>
          <SquarePen size={16} color={color.textMuted} strokeWidth={1.9} />
        </Command>
      </View>

      <FlatList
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

const Row = memo(function Row({ item, height, nested }: { item: RowItem; height: number; nested: boolean }) {
  const ui = useUi();
  const more = useRef<View>(null);
  const longPressed = useRef(false);
  const { id } = item;
  const drag = useTreeDrag(id, nested && isWeb && !ui.compact, ui.store);

  const openMenu = () => {
    const target = more.current;
    if (!target || ui.compact) return ui.noteMenu(id, null, 'row');
    target.measureInWindow((x, y, w, h) => ui.noteMenu(id, { x, y, width: w, height: h }, 'row'));
  };

  return (
    <Tap
      accessibilityRole="button"
      ref={drag.ref}
      accessibilityLabel={item.title || untitled}
      aria-current={item.selected ? "page" : undefined}
      aria-expanded={item.hasChildren ? item.expanded : undefined}
      onPress={() => ui.selectNote(id)}
      onLongPress={ui.compact || !isWeb ? () => {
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
        { height, paddingLeft: 6 + Math.min(item.depth, 7) * 16 },
        drag.position === 'inside' ? styles.dropInside : nested && item.selected ? styles.rowSelected : (hovered || pressed) && { backgroundColor: pressed ? color.pressed : color.hover },
      ]}
    >
      {({ hovered }) => {
        const actions = hovered || (ui.compact && item.selected);
        return (
          <>
            {(drag.position === 'before' || drag.position === 'after') && (
              <View pointerEvents="none" style={[styles.dropLine, drag.position === 'before' ? { top: 0 } : { bottom: 0 }]} />
            )}
            {nested &&
              (item.hasChildren ? (
                <IconButton
                  label={item.expanded ? 'Свернуть' : 'Развернуть'}
                  size={20}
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
                <View style={styles.chevronSpace} />
              ))}
            <View style={styles.rowIcon}>
              <PageIcon icon={item.icon} size={17} />
            </View>
            <Text
              numberOfLines={1}
              style={[styles.rowTitle, nested && item.selected && styles.rowTitleSelected, !item.title && styles.untitled]}
            >
              {item.title || untitled}
            </Text>
            {actions && (
              <View style={styles.rowActions}>
                <IconButton ref={more} label="Действия" size={22} hoverColor={color.pressed} onPress={openMenu}>
                  <Ellipsis size={15} color={color.textMuted} strokeWidth={2} />
                </IconButton>
                <IconButton label="Добавить вложенную заметку" size={22} hoverColor={color.pressed} onPress={() => ui.createNote(id)}>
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
  chevronSpace: { width: 20 },
  rowIcon: { width: 22, alignItems: 'center' },
  rowTitle: { ...text.label, flex: 1, marginLeft: 3 },
  rowTitleSelected: { fontFamily: font.semibold, color: color.text },
  untitled: { color: color.textMuted },
  rowActions: { flexDirection: 'row', gap: 1 },
  footer: {
    paddingHorizontal: 6,
    paddingVertical: 6,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: color.hairline,
  },
});
