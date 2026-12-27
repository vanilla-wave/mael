import { Platform, type TextStyle } from 'react-native';
import type { BlockType } from './model';

export const colors = {
  title: '#242528',
  text: '#37352F',
  muted: '#706F6B',
  placeholder: '#75766F',
  icon: '#75746F',
  iconActive: '#6F6E69',
  hover: 'rgba(55, 53, 47, 0.07)',
  pressed: 'rgba(55, 53, 47, 0.12)',
  divider: '#E6E5E2',
  blue: '#376AC6',
  checkBorder: '#A8A7A3',
  selection: 'rgba(55, 106, 198, 0.28)',
  drop: 'rgba(55, 106, 198, 0.5)',
  quoteBar: '#242528',
  menu: '#FFFFFF',
  menuBorder: 'rgba(15, 15, 15, 0.08)',
  tile: '#FFFFFF',
  tileBorder: 'rgba(15, 15, 15, 0.09)',
  danger: '#C4443B',
  backdrop: 'rgba(15, 15, 15, 0.28)',
};

export const fonts = {
  regular: 'Inter_400Regular',
  medium: 'Inter_500Medium',
  semibold: 'Inter_600SemiBold',
  bold: 'Inter_700Bold',
};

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
    titleGap: compact ? 12 : 18,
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
export const bareInput: TextStyle = {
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

export const shadow = Platform.select({
  web: { boxShadow: '0 0 0 1px rgba(15,15,15,0.05), 0 3px 6px rgba(15,15,15,0.08), 0 9px 24px rgba(15,15,15,0.14)' } as object,
  default: {
    shadowColor: '#0F0F0F',
    shadowOpacity: 0.14,
    shadowRadius: 16,
    shadowOffset: { width: 0, height: 6 },
    elevation: 8,
  },
});
