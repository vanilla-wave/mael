import React, { useLayoutEffect, useRef } from 'react';
import { Platform, StyleSheet, Text, View, type TextInput } from 'react-native';
import Bold from 'lucide-react-native/icons/bold';
import Italic from 'lucide-react-native/icons/italic';
import Strikethrough from 'lucide-react-native/icons/strikethrough';
import Code from 'lucide-react-native/icons/code';
import Link from 'lucide-react-native/icons/link';
import { ChevronDown } from '../icons';
import { Tap } from '../ui/primitives';
import { modKey, web } from '../ui/theme';
import { COMMANDS, type BlockType } from './model';
import { activeMarks, type Mark } from './markdown';
import { ICONS, keepFocus } from './Menu';
import { editorStyles, fonts } from './theme';
import { trackSelection } from './web';

const tools = [
  { id: 'bold', label: 'Жирный', Icon: Bold, key: 'B' },
  { id: 'italic', label: 'Курсив', Icon: Italic, key: 'I' },
  { id: 'strike', label: 'Зачёркнутый', Icon: Strikethrough, key: 'Shift+X' },
  { id: 'code', label: 'Код', Icon: Code, key: 'E' },
  { id: 'link', label: 'Ссылка', Icon: Link, key: '' },
] as const;

type Props = {
  type: BlockType;
  text: string;
  range: { start: number; end: number };
  touch: boolean;
  input?: TextInput;
  onType: () => void;
  onMark: (mark: Mark) => void;
};

export function FormatBar({ type, text, range, touch, input, onType, onMark }: Props) {
  const { colors, shadow, styles } = useStyles();
  const bar = useRef<View>(null);
  const previousText = useRef(text);
  const active = activeMarks(text, range);
  const TypeIcon = ICONS[type];
  const current = COMMANDS.find(c => c.id === type)!.label;
  const size = touch ? 42 : 28;
  const iconSize = touch ? 16 : 15;
  useLayoutEffect(() => {
    if (Platform.OS !== 'web' || !bar.current || !input) return;
    // Delimiters change the width of the text. Keep the same button
    // under the pointer for toggling a mark off again.
    const keepX = previousText.current !== text;
    previousText.current = text;
    return trackSelection(bar.current, input, range, touch, keepX);
  }, [input, range, type, text, touch]);

  return (
    <View ref={bar} accessibilityRole="toolbar" accessibilityLabel="Форматирование текста"
      style={[styles.bar, touch && styles.touchBar, shadow]} {...keepFocus}>
      <Tap accessibilityRole="button" accessibilityLabel={'Тип блока: ' + current} onPress={onType}
        focusable={false}
        style={({ hovered, pressed }) => [
          styles.button, styles.type, { height: size }, touch && styles.touchType, (hovered || pressed) && styles.hover,
        ]}>
        {touch ? <TypeIcon size={iconSize} color={colors.text} /> :
          <Text numberOfLines={1} style={styles.label}>{current}</Text>}
        <ChevronDown size={12} color={colors.iconActive} />
      </Tap>
      <View style={styles.divider} />
      {tools.map(({ id, label, Icon, key }) => {
        const checked = active.has(id);
        const hint = label + (key ? '  ' + modKey + '+' + key : '');
        return (
          <Tap key={id} accessibilityRole="button" accessibilityLabel={label}
            accessibilityState={{ selected: checked }}
            ref={node => { if (Platform.OS === 'web' && node) (node as unknown as HTMLElement).title = hint; }}
            focusable={false} onPress={() => onMark(id)}
            style={({ hovered, pressed }) => [
              styles.button, { width: size, height: size },
              (hovered || pressed) && styles.hover, checked && styles.active,
            ]}>
            <Icon size={iconSize} strokeWidth={id === 'bold' ? 2.6 : 2} color={checked ? colors.blue : colors.text} />
          </Tap>
        );
      })}
    </View>
  );
}

const useStyles = editorStyles(colors => StyleSheet.create({
  bar: {
    flexDirection: 'row', alignItems: 'center', maxWidth: '100%',
    borderRadius: 8, backgroundColor: colors.menu, padding: 3,
    ...(Platform.OS === 'web' ? { position: 'absolute' as const, alignSelf: 'flex-start' as const, zIndex: 31, ...web({ userSelect: 'none' }) }
      : { alignSelf: 'center' as const, borderWidth: 1, borderColor: colors.menuBorder, marginVertical: 4 }),
  },
  touchBar: { paddingVertical: 0, paddingHorizontal: 2 },
  touchType: { gap: 2, minWidth: 42, paddingHorizontal: 5 },
  button: { justifyContent: 'center', alignItems: 'center', flexShrink: 1, minWidth: 28, borderRadius: 5 },
  type: { flexDirection: 'row', gap: 3, paddingHorizontal: 5 },
  label: { fontFamily: fonts.medium, fontSize: 12, color: colors.text, maxWidth: 112, flexShrink: 1 },
  divider: { width: 1, height: 17, marginHorizontal: 3, backgroundColor: colors.divider },
  hover: { backgroundColor: colors.hover },
  active: { backgroundColor: colors.tileSelected },
}));
