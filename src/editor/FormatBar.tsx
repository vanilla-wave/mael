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
import { positionSelection } from './web';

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
  const size = touch ? 41 : 32;
  useLayoutEffect(() => {
    if (Platform.OS !== 'web' || !bar.current || !input) return;
    // Delimiters change the width of the text. Keep the same button
    // under the pointer for toggling a mark off again.
    positionSelection(bar.current, input, range, touch, false, previousText.current !== text);
    previousText.current = text;
    const place = () => { if (bar.current) positionSelection(bar.current, input, range, touch); };
    window.addEventListener('resize', place);
    window.visualViewport?.addEventListener('resize', place);
    return () => {
      window.removeEventListener('resize', place);
      window.visualViewport?.removeEventListener('resize', place);
    };
  }, [input, range, type, text, touch]);

  return (
    <View ref={bar} accessibilityRole="toolbar" accessibilityLabel="Форматирование текста"
      style={[styles.bar, shadow]} {...keepFocus}>
      <Tap accessibilityRole="button" accessibilityLabel={'Тип блока: ' + current} onPress={onType}
        focusable={false}
        style={({ hovered, pressed }) => [
          styles.button, styles.type, { height: size }, (hovered || pressed) && styles.hover,
        ]}>
        {touch ? <TypeIcon size={17} color={colors.text} /> :
          <Text numberOfLines={1} style={styles.label}>{current}</Text>}
        <ChevronDown size={14} color={colors.iconActive} />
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
            <Icon size={17} strokeWidth={id === 'bold' ? 2.6 : 2} color={checked ? colors.blue : colors.text} />
          </Tap>
        );
      })}
    </View>
  );
}

const useStyles = editorStyles(colors => StyleSheet.create({
  bar: {
    flexDirection: 'row', alignItems: 'center', alignSelf: 'flex-start', maxWidth: '100%',
    borderRadius: 9, backgroundColor: colors.menu, padding: 4,
    ...(Platform.OS === 'web' ? { position: 'absolute' as const, zIndex: 31, ...web({ userSelect: 'none' }) }
      : { borderWidth: 1, borderColor: colors.menuBorder, marginVertical: 4 }),
  },
  button: { justifyContent: 'center', alignItems: 'center', flexShrink: 1, minWidth: 29, borderRadius: 5 },
  type: { flexDirection: 'row', gap: 5, paddingHorizontal: 7 },
  label: { fontFamily: fonts.medium, fontSize: 13, color: colors.text, maxWidth: 132, flexShrink: 1 },
  divider: { width: 1, height: 21, marginHorizontal: 4, backgroundColor: colors.divider },
  hover: { backgroundColor: colors.hover },
  active: { backgroundColor: colors.tileSelected },
}));
