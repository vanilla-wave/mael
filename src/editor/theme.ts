import { Platform, type TextStyle } from 'react-native';
import { font as fonts, themed, type Theme } from '../ui/theme';
import type { BlockType } from './model';

export { fonts };

const editorColors = ({ dark, color }: Theme) => ({
  title: dark ? '#F4F4F2' : '#242528',
  text: dark ? '#E5E5E2' : '#37352F',
  muted: dark ? color.textMuted : '#706F6B',
  placeholder: dark ? color.textFaint : '#75766F',
  icon: dark ? color.textFaint : '#75746F',
  iconActive: dark ? color.textSoft : '#6F6E69',
  hover: dark ? color.hoverMain : 'rgba(55, 53, 47, 0.07)',
  pressed: dark ? color.pressed : 'rgba(55, 53, 47, 0.12)',
  divider: dark ? color.divider : '#E6E5E2',
  blue: color.brand,
  checkBorder: dark ? '#858582' : '#A8A7A3',
  checkFill: dark ? '#4177CF' : color.primary,
  checkEmpty: dark ? 'transparent' : color.canvas,
  checkMark: color.onPrimary,
  strike: dark ? '#888885' : '#C9C8C4',
  selectedBlock: dark ? color.selected : 'rgba(55, 106, 198, 0.09)',
  selection: dark ? 'rgba(103, 160, 255, 0.33)' : 'rgba(55, 106, 198, 0.28)',
  drop: dark ? color.brand : 'rgba(55, 106, 198, 0.5)',
  quoteBar: dark ? color.textSoft : '#242528',
  menu: color.panel,
  menuBorder: dark ? color.outline : 'rgba(15, 15, 15, 0.08)',
  tile: color.chip,
  tileBorder: dark ? color.outline : 'rgba(15, 15, 15, 0.09)',
  tileSelected: dark ? color.selected : 'rgba(55, 106, 198, 0.07)',
  grabber: dark ? '#656565' : '#DAD9D6',
  danger: dark ? color.danger : '#C4443B',
  backdrop: color.scrim,
});

type EditorColors = ReturnType<typeof editorColors>;

// The shared theme hook caches each sheet per palette. Context changes reach
// memoized rows without replacing their TextInputs or editor history.
export function editorStyles<T>(create: (colors: EditorColors) => T) {
  return themed(theme => {
    const colors = editorColors(theme);
    const appearance: 'dark' | 'light' = theme.dark ? 'dark' : 'light';
    return { colors, styles: create(colors), appearance, shadow: theme.shadow };
  });
}

export type Metrics = ReturnType<typeof getMetrics>;

type Typo = { fontSize: number; lineHeight: number; letterSpacing: number; fontFamily: string };

export function getMetrics(compact: boolean) {
  const body: Typo = compact
    ? { fontSize: 16, lineHeight: 25, letterSpacing: -0.1, fontFamily: fonts.regular }
    : { fontSize: 17, lineHeight: 27, letterSpacing: -0.15, fontFamily: fonts.regular };
  const h1: Typo = compact
    ? { fontSize: 23, lineHeight: 30, letterSpacing: -0.45, fontFamily: fonts.bold }
    : { fontSize: 26, lineHeight: 34, letterSpacing: -0.55, fontFamily: fonts.bold };
  const h2: Typo = compact
    ? { fontSize: 19.5, lineHeight: 27, letterSpacing: -0.3, fontFamily: fonts.semibold }
    : { fontSize: 22, lineHeight: 30, letterSpacing: -0.35, fontFamily: fonts.semibold };
  const quote: Typo = compact
    ? { fontSize: 17, lineHeight: 26, letterSpacing: -0.15, fontFamily: fonts.regular }
    : { fontSize: 18.5, lineHeight: 29, letterSpacing: -0.2, fontFamily: fonts.regular };
  const title: Typo = compact
    ? { fontSize: 32, lineHeight: 39, letterSpacing: -0.8, fontFamily: fonts.bold }
    : { fontSize: 42, lineHeight: 50, letterSpacing: -1.1, fontFamily: fonts.bold };

  return {
    compact,
    body,
    title,
    typo: { text: body, bullet: body, number: body, todo: body, quote, h1, h2, divider: body } as Record<BlockType, Typo>,
    // Leave room for the desktop toolbar between the title and the first line.
    titleGap: compact ? 12 : 32,
    /** Space above a block, keyed by its type. */
    spaceAbove: {
      text: 2,
      bullet: 1,
      number: 1,
      todo: 1,
      quote: compact ? 6 : 8,
      h1: compact ? 18 : 26,
      h2: compact ? 13 : 18,
      divider: 2,
    } as Record<BlockType, number>,
    /** Vertical padding inside each row. */
    pad: compact ? 2.5 : 3,
    markerWidth: compact ? 24 : 26,
    gutter: 48,
    tailHeight: compact ? 72 : 120,
  };
}

/** Styles that strip platform chrome from TextInput. */
export function bareInput(colors: EditorColors): TextStyle {
  return {
    padding: 0,
    paddingTop: 0,
    paddingBottom: 0,
    margin: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    textAlignVertical: 'top',
    includeFontPadding: false,
    ...(Platform.OS === 'web'
      ? ({ outlineStyle: 'none', outlineWidth: 0, resize: 'none', overflow: 'hidden', caretColor: colors.blue } as object)
      : null),
  };
}
