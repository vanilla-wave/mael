import React, { useEffect, useLayoutEffect, useRef } from 'react';
import { Modal, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View, useWindowDimensions, type StyleProp, type ViewStyle } from 'react-native';
import {
  ArrowDown,
  ArrowUp,
  Check,
  Copy,
  Heading1,
  Heading2,
  List,
  ListOrdered,
  ListTodo,
  Minus,
  Redo2,
  Search,
  TextQuote,
  Trash2,
  Type,
  Undo2,
} from '../icons';
import { COMMANDS, type BlockType, type Command, type CommandId } from './model';
import { editorStyles, fonts } from './theme';
import { isMac } from '../ui/theme';

const isWeb = Platform.OS === 'web';

type IconType = React.ComponentType<{ size?: number; color?: string; strokeWidth?: number }>;

export const ICONS: Record<CommandId, IconType> = {
  text: Type,
  h1: Heading1,
  h2: Heading2,
  todo: ListTodo,
  bullet: List,
  number: ListOrdered,
  quote: TextQuote,
  divider: Minus,
  moveUp: ArrowUp,
  moveDown: ArrowDown,
  duplicate: Copy,
  delete: Trash2,
};

/** Keeps the text caret where it is when the menu is clicked on the web. */
export const keepFocus = isWeb ? ({
  onMouseDown: (e: MouseEvent) => { if (!(e.target instanceof HTMLInputElement)) e.preventDefault(); },
} as object) : null;

type MenuProps = {
  commands: Command[];
  selected: number;
  onSelect: (index: number) => void;
  onPick: (command: Command) => void;
  currentType?: BlockType;
  heading?: string;
  style?: StyleProp<ViewStyle>;
  touch: boolean;
  query?: string;
  onQuery?: (text: string) => void;
  menuRef?: React.Ref<View>;
  undo?: () => void;
  redo?: () => void;
};

export function CommandMenu({ commands, selected, onSelect, onPick, currentType, heading, style,
  menuRef, undo, redo, touch, query, onQuery }: MenuProps) {
  const { colors, styles, shadow } = useStyles();
  const itemRefs = useRef<(View | null)[]>([]);
  const scroll = useRef<ScrollView>(null);
  const search = useRef<TextInput>(null);
  useLayoutEffect(() => {
    // The picker owns text, paste, IME and deletion while it is open.
    if (isWeb && search.current) (search.current as unknown as HTMLElement).focus({ preventScroll: true });
  }, []);
  const actions = commands.filter(c => c.kind === 'action');
  const types = commands.filter(c => c.kind === 'type');
  const tiles = touch && types.length === TYPE_COMMANDS.length;
  const { width, height } = useWindowDimensions();
  const short = touch && height < 310;
  const singleRow = tiles && short && width >= 660;

  useEffect(() => {
    if (!isWeb) return;
    // Scroll only the open menu. scrollIntoView also moves the notebook.
    const list = scroll.current?.getScrollableNode() as HTMLElement | undefined;
    const row = itemRefs.current[selected] as unknown as HTMLElement | null;
    if (!list || !row || !list.contains(row)) return;
    const r = row.getBoundingClientRect();
    const bounds = list.getBoundingClientRect();
    if (r.top < bounds.top) list.scrollTop += r.top - bounds.top;
    else if (r.bottom > bounds.bottom) list.scrollTop += r.bottom - bounds.bottom;
  }, [selected, commands]);

  const shortcuts: Partial<Record<CommandId, string>> = {
    moveUp: isMac ? '⇧⌘↑' : 'Ctrl Shift ↑',
    moveDown: isMac ? '⇧⌘↓' : 'Ctrl Shift ↓',
    duplicate: isMac ? '⌘D' : 'Ctrl D',
  };
  const item = (c: Command, i: number) => {
    const Icon = ICONS[c.id];
    const isType = c.kind === 'type';
    const active = i === selected;
    const current = currentType === c.id;
    const label = c.label + (shortcuts[c.id] ? '  ' + shortcuts[c.id] : '');
    return (
      <Pressable key={c.id} ref={node => {
          itemRefs.current[i] = node;
          if (isWeb && node && !isType) (node as unknown as HTMLElement).title = label;
        }}
        onPress={() => onPick(c)}
        onPointerMove={isWeb ? () => { if (!active) onSelect(i); } : undefined}
        focusable={false}
        accessibilityRole="menuitem"
        accessibilityLabel={c.label}
        accessibilityState={{ selected: current }}
        style={({ pressed }) => [
          styles.item, isType ? styles.typeItem : styles.actionItem,
          tiles && isType ? styles.compactTile : { height: touch ? 42 : 31 },
          tiles && isType && short && { height: 44, gap: 2 },
          singleRow && isType && { width: '12.5%' },
          tiles && current && { backgroundColor: colors.tileSelected },
          (active || pressed) && { backgroundColor: pressed ? colors.pressed : colors.hover },
        ]}
      >
        <Icon size={17} strokeWidth={1.8}
          color={c.id === 'delete' ? colors.danger : current ? colors.blue : colors.iconActive} />
        {tiles && isType ? (
          <Text numberOfLines={1} style={[styles.tileName, current && { color: colors.blue }]}>
            {SHORT_LABELS[c.id] ?? c.label}
          </Text>
        ) : isType ? (
          <>
            <Text numberOfLines={1} style={[styles.label, styles.itemText, current && {color: colors.blue}]}>
              {c.label}
            </Text>
            {current ? <Check size={15} color={colors.blue} strokeWidth={2.2} />
              : c.hint && !touch ? <Text style={styles.hint}>{c.hint}</Text> : null}
          </>
        ) : c.id === 'duplicate' && !touch ? <Text style={styles.actionLabel}>Дублировать</Text> : null}
      </Pressable>
    );
  };
  return (
    <View ref={menuRef} style={[styles.menu, shadow, touch && {width: singleRow ? 540 : 278}, style]} {...keepFocus}
      accessibilityRole="menu" accessibilityLabel={heading ?? 'Блоки'}>
      {onQuery && (
        <View style={[styles.filter, short && {height: 34}]}>
          <Search size={15} color={colors.icon} strokeWidth={1.8} />
          <TextInput ref={search} accessibilityLabel="Найти тип блока" value={query ?? ''}
            onChangeText={onQuery} placeholder={heading + '…'} placeholderTextColor={colors.muted}
            style={[styles.search, { fontSize: touch ? 16 : 14 }]} autoComplete="off" autoCorrect={false}
            maxLength={60} returnKeyType="done" />
        </View>
      )}
      <ScrollView ref={scroll} style={styles.menuScroll} contentContainerStyle={[styles.menuContent, short && {paddingVertical: 2}]}
        keyboardShouldPersistTaps="always" nestedScrollEnabled showsVerticalScrollIndicator={short}>
        {!onQuery && <Text style={styles.caption}>Блоки</Text>}
        {commands.length === 0 ? <Text style={styles.empty}>Ничего не найдено</Text>
          : tiles ? <View style={styles.grid}>{types.map(item)}</View> : types.map(item)}
        {(actions.length > 0 || undo || redo) && (
          <View style={styles.actions}>
            {undo && <Pressable onPress={undo} accessibilityRole="button" accessibilityLabel="Отменить" style={styles.extra}>
              <Undo2 size={17} color={colors.iconActive} />
            </Pressable>}
            {redo && <Pressable onPress={redo} accessibilityRole="button" accessibilityLabel="Повторить" style={styles.extra}>
              <Redo2 size={17} color={colors.iconActive} />
            </Pressable>}
            {actions.map((c, i) => item(c, i + types.length))}
          </View>
        )}
      </ScrollView>
    </View>
  );
}

type SheetProps = {
  visible: boolean;
  blockType?: BlockType;
  canUndo: boolean;
  canRedo: boolean;
  onPick: (id: CommandId) => void;
  onUndo: () => void;
  onRedo: () => void;
  onClose: () => void;
};

const TYPE_COMMANDS = COMMANDS.filter((c) => c.kind === 'type');
const ACTION_COMMANDS = COMMANDS.filter((c) => c.kind === 'action');
const SHORT_LABELS: Partial<Record<CommandId, string>> = {
  bullet: 'Список',
  number: 'Номера',
  h1: 'Заг. 1',
  h2: 'Заг. 2',
  divider: 'Линия',
};

/** Bottom sheet with block actions, used on phones and tablets. */
export function BlockSheet({ visible, blockType, canUndo, canRedo, onPick, onUndo, onRedo, onClose }: SheetProps) {
  const { colors, styles, shadow } = useStyles();
  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose} statusBarTranslucent>
      <Pressable style={styles.backdrop} onPress={onClose} accessibilityLabel="Закрыть" />
      <View style={styles.sheet} pointerEvents="box-none">
        <ScrollView style={[styles.sheetCard, shadow]} contentContainerStyle={styles.sheetContent}>
          <View style={styles.grabber} />
          <Text style={styles.sheetHeading}>Превратить в</Text>
          <View style={styles.grid}>
            {TYPE_COMMANDS.map((c) => {
              const Icon = ICONS[c.id];
              const active = blockType === c.id;
              return (
                <Pressable
                  key={c.id}
                  onPress={() => onPick(c.id)}
                  accessibilityRole="button"
                  accessibilityLabel={c.label}
                  accessibilityState={{ selected: active }}
                  style={({ pressed }) => [styles.gridItem, pressed && { opacity: 0.6 }]}
                >
                  <View style={[styles.gridTile, active && styles.gridTileActive]}>
                    <Icon size={20} color={active ? colors.blue : colors.text} strokeWidth={1.75} />
                  </View>
                  <Text numberOfLines={1} style={[styles.gridLabel, active && { color: colors.blue }]}>
                    {SHORT_LABELS[c.id] ?? c.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          <View style={styles.sheetActions}>
            {ACTION_COMMANDS.map((c) => {
              const Icon = ICONS[c.id];
              const danger = c.id === 'delete';
              return (
                <Pressable
                  key={c.id}
                  onPress={() => onPick(c.id)}
                  accessibilityRole="button"
                  style={({ pressed }) => [styles.sheetRow, pressed && { backgroundColor: colors.hover }]}
                >
                  <Icon size={19} color={danger ? colors.danger : colors.iconActive} strokeWidth={1.9} />
                  <Text style={[styles.sheetRowText, danger && { color: colors.danger }]}>{c.label}</Text>
                </Pressable>
              );
            })}
            <View style={styles.sheetUndoRow}>
              <Pressable
                disabled={!canUndo}
                onPress={onUndo}
                accessibilityRole="button"
                style={({ pressed }) => [styles.sheetHalf, pressed && { backgroundColor: colors.hover }, !canUndo && { opacity: 0.35 }]}
              >
                <Undo2 size={18} color={colors.iconActive} strokeWidth={1.9} />
                <Text style={styles.sheetRowText}>Отменить</Text>
              </Pressable>
              <Pressable
                disabled={!canRedo}
                onPress={onRedo}
                accessibilityRole="button"
                style={({ pressed }) => [styles.sheetHalf, pressed && { backgroundColor: colors.hover }, !canRedo && { opacity: 0.35 }]}
              >
                <Redo2 size={18} color={colors.iconActive} strokeWidth={1.9} />
                <Text style={styles.sheetRowText}>Повторить</Text>
              </Pressable>
            </View>
          </View>
        </ScrollView>
      </View>
    </Modal>
  );
}

const useStyles = editorStyles(colors => StyleSheet.create({
  menu: {
    width: 264, maxWidth: '100%', backgroundColor: colors.menu, borderRadius: 9,
    overflow: 'hidden', flexShrink: 1,
    ...(isWeb ? null : { borderWidth: StyleSheet.hairlineWidth, borderColor: colors.menuBorder }),
  },
  menuScroll: { maxHeight: isWeb ? 440 : 300, flexShrink: 1 },
  menuContent: { padding: 5 },
  filter: {
    height: 38, paddingHorizontal: 13, flexDirection: 'row', alignItems: 'center', gap: 9,
    borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.divider,
  },
  search: {
    minWidth: 0, flex: 1, padding: 0, color: colors.text, fontFamily: fonts.regular,
    ...(isWeb ? { outlineStyle: 'none', caretColor: colors.blue } as object : null),
  },
  caption: { paddingHorizontal: 8, lineHeight: 25, fontFamily: fonts.medium, fontSize: 12, color: colors.muted },
  empty: { fontFamily: fonts.regular, fontSize: 14, color: colors.muted, paddingHorizontal: 8, paddingVertical: 8 },
  item: {
    flexDirection: 'row', alignItems: 'center', borderRadius: 5, gap: 9,
    ...(isWeb ? ({ cursor: 'pointer', userSelect: 'none' } as object) : null),
  },
  typeItem: { paddingHorizontal: 8 },
  actions: {
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center',
    marginTop: 4, paddingTop: 4, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.divider,
  },
  actionItem: { justifyContent: 'center', paddingHorizontal: 6, minWidth: 36, gap: 6, flexGrow: 1 },
  compactTile: {
    width: '25%', height: 53, flexDirection: 'column', justifyContent: 'center', gap: 4, paddingHorizontal: 1,
  },
  tileName: { fontFamily: fonts.medium, fontSize: 11, color: colors.text },
  extra: { minWidth: 36, flexGrow: 1, height: 42, alignItems: 'center', justifyContent: 'center' },
  itemText: { flex: 1, minWidth: 0 },
  label: { fontFamily: fonts.regular, fontSize: 14, lineHeight: 19, color: colors.text, letterSpacing: -0.1 },
  actionLabel: { fontFamily: fonts.medium, fontSize: 12.5, color: colors.text },
  hint: { fontFamily: fonts.regular, fontSize: 12, color: colors.placeholder },

  backdrop: { ...StyleSheet.absoluteFillObject, backgroundColor: colors.backdrop },
  sheet: { flex: 1, justifyContent: 'flex-end' },
  sheetCard: {
    flexGrow: 0,
    backgroundColor: colors.menu,
    borderTopLeftRadius: 18,
    borderTopRightRadius: 18,
  },
  sheetContent: {
    paddingHorizontal: 12,
    paddingBottom: 34,
    paddingTop: 8,
  },
  grabber: { alignSelf: 'center', width: 36, height: 4, borderRadius: 2, backgroundColor: colors.grabber, marginBottom: 12 },
  sheetHeading: { fontFamily: fonts.medium, fontSize: 12.5, color: colors.muted, paddingHorizontal: 8, marginBottom: 10 },
  grid: { flexDirection: 'row', flexWrap: 'wrap' },
  gridItem: { width: '25%', alignItems: 'center', paddingVertical: 6 },
  gridTile: {
    width: 52,
    height: 52,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: colors.tileBorder,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.tile,
  },
  gridTileActive: { borderColor: colors.blue, backgroundColor: colors.tileSelected },
  gridLabel: { fontFamily: fonts.regular, fontSize: 11.5, color: colors.text, marginTop: 6 },
  sheetActions: { marginTop: 10, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.divider, paddingTop: 6 },
  sheetRow: { flexDirection: 'row', alignItems: 'center', gap: 14, paddingHorizontal: 12, height: 46, borderRadius: 10 },
  sheetRowText: { fontFamily: fonts.regular, fontSize: 16, color: colors.text },
  sheetUndoRow: { flexDirection: 'row', marginTop: 2 },
  sheetHalf: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 14, paddingHorizontal: 12, height: 46, borderRadius: 10 },
}));
