import React, { useEffect, useRef } from 'react';
import { Modal, Platform, Pressable, ScrollView, StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native';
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
const keepFocus = isWeb ? ({ onMouseDown: (e: { preventDefault: () => void }) => e.preventDefault() } as object) : null;

type MenuProps = {
  commands: Command[];
  selected: number;
  onSelect: (index: number) => void;
  onPick: (command: Command) => void;
  currentType?: BlockType;
  heading?: string;
  style?: StyleProp<ViewStyle>;
  /** When true, the menu keeps the input focused (slash menu). */
  retainFocus?: boolean;
  menuRef?: React.Ref<View>;
  undo?: () => void;
  redo?: () => void;
};

export function CommandMenu({ commands, selected, onSelect, onPick, currentType, heading, style, retainFocus, menuRef, undo, redo }: MenuProps) {
  const { colors, styles, shadow } = useStyles();
  const itemRefs = useRef<(View | null)[]>([]);

  useEffect(() => {
    if (!isWeb) return;
    const node = itemRefs.current[selected] as unknown as { scrollIntoView?: (o: object) => void } | null;
    node?.scrollIntoView?.({ block: 'nearest' });
  }, [selected]);

  const shortcuts: Partial<Record<CommandId, string>> = {
    moveUp: isMac ? '⇧⌘↑' : 'Ctrl Shift ↑',
    moveDown: isMac ? '⇧⌘↓' : 'Ctrl Shift ↓',
    duplicate: isMac ? '⌘D' : 'Ctrl D',
  };
  const firstAction = commands.findIndex((c) => c.kind === 'action');

  return (
    <View ref={menuRef} style={[styles.menu, shadow, style]} {...(retainFocus ? keepFocus : null)}>
      <ScrollView
        style={styles.menuScroll}
        contentContainerStyle={styles.menuContent}
        keyboardShouldPersistTaps="always"
        nestedScrollEnabled
        showsVerticalScrollIndicator={false}
      >
        {(undo || redo) && (
          <View style={styles.sheetUndoRow}>
            {undo && (
              <Pressable onPress={undo} accessibilityRole="button" accessibilityLabel="Отменить" style={styles.sheetHalf}>
                <Undo2 size={17} color={colors.iconActive} />
                <Text style={styles.label}>Отменить</Text>
              </Pressable>
            )}
            {redo && (
              <Pressable onPress={redo} accessibilityRole="button" accessibilityLabel="Повторить" style={styles.sheetHalf}>
                <Redo2 size={17} color={colors.iconActive} />
                <Text style={styles.label}>Повторить</Text>
              </Pressable>
            )}
          </View>
        )}
        {commands.length === 0 ? (
          <Text style={styles.empty}>Ничего не найдено</Text>
        ) : (
          <>
            {firstAction !== 0 ? <Text style={styles.section}>{heading ?? 'Блоки'}</Text> : null}
            {commands.map((c, i) => {
              const Icon = ICONS[c.id];
              const active = i === selected;
              const isType = c.kind === 'type';
              const hint = c.hint ?? shortcuts[c.id];
              return (
                <React.Fragment key={c.id}>
                  {i === firstAction ? (
                    <Text style={[styles.section, i > 0 && styles.sectionGap]}>Действия</Text>
                  ) : null}
                  <Pressable
                    ref={(r) => {
                      itemRefs.current[i] = r;
                    }}
                    onPress={() => onPick(c)}
                    onPointerMove={isWeb ? () => { if (!active) onSelect(i); } : undefined}
                    focusable={false}
                    accessibilityRole="menuitem"
                    accessibilityLabel={c.label}
                    style={({ pressed }) => [
                      styles.item,
                      isType ? styles.typeItem : styles.actionItem,
                      (active || pressed) && { backgroundColor: pressed ? colors.pressed : colors.hover },
                    ]}
                  >
                    {isType ? (
                      <View style={styles.tile}>
                        <Icon size={18} color={colors.text} strokeWidth={1.75} />
                      </View>
                    ) : (
                      <View style={styles.actionIcon}>
                        <Icon size={16} color={c.id === 'delete' ? colors.danger : colors.iconActive} strokeWidth={1.9} />
                      </View>
                    )}
                    <View style={styles.itemText}>
                      <Text numberOfLines={1} style={[styles.label, c.id === 'delete' && { color: colors.danger }]}>
                        {c.label}
                      </Text>
                      {isType && c.description ? (
                        <Text numberOfLines={1} style={styles.description}>
                          {c.description}
                        </Text>
                      ) : null}
                    </View>
                    {currentType === c.id ? (
                      <Check size={15} color={colors.iconActive} strokeWidth={2.2} />
                    ) : hint && isWeb ? (
                      <Text style={styles.hint}>{hint}</Text>
                    ) : null}
                  </Pressable>
                </React.Fragment>
              );
            })}
          </>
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
  number: 'Нумерация',
  h1: 'Заголовок 1',
  h2: 'Заголовок 2',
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
    width: 300,
    maxWidth: '100%',
    backgroundColor: colors.menu,
    borderRadius: 10,
    overflow: 'hidden',
    ...(isWeb ? null : { borderWidth: StyleSheet.hairlineWidth, borderColor: colors.menuBorder }),
  },
  menuScroll: { maxHeight: 336 },
  menuContent: { paddingVertical: 6 },
  section: {
    fontFamily: fonts.medium,
    fontSize: 11.5,
    letterSpacing: 0.2,
    color: colors.muted,
    paddingHorizontal: 14,
    paddingTop: 4,
    paddingBottom: 6,
  },
  sectionGap: {
    marginTop: 6,
    paddingTop: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.divider,
  },
  empty: { fontFamily: fonts.regular, fontSize: 14, color: colors.muted, paddingHorizontal: 14, paddingVertical: 8 },
  item: {
    flexDirection: 'row',
    alignItems: 'center',
    marginHorizontal: 5,
    borderRadius: 6,
    paddingHorizontal: 8,
    ...(isWeb ? ({ cursor: 'pointer', userSelect: 'none' } as object) : null),
  },
  typeItem: { paddingVertical: 4, minHeight: 48 },
  actionItem: { paddingVertical: 5, minHeight: 32 },
  tile: {
    width: 40,
    height: 40,
    borderRadius: 7,
    backgroundColor: colors.tile,
    borderWidth: 1,
    borderColor: colors.tileBorder,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 11,
  },
  actionIcon: { width: 24, alignItems: 'center', marginRight: 8 },
  itemText: { flex: 1, minWidth: 0 },
  label: { fontFamily: fonts.medium, fontSize: 14, lineHeight: 19, color: colors.text, letterSpacing: -0.1 },
  description: { fontFamily: fonts.regular, fontSize: 12, lineHeight: 16, color: colors.muted, marginTop: 1 },
  hint: { fontFamily: fonts.regular, fontSize: 12, color: colors.placeholder, marginLeft: 8 },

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
