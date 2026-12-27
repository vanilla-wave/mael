import { createContext, useContext } from 'react';
import { Platform, type TextStyle, type ViewStyle } from 'react-native';

const light = {
  canvas: '#ffffff',
  sidebar: '#f7f7f6',
  hairline: '#ebebea',
  divider: '#efefed',
  text: '#1f1f1e',
  textSoft: '#4b4b48',
  textMuted: '#6b6b67',
  textFaint: '#73736e',
  hover: '#ececea',
  hoverMain: '#f2f2f0',
  pressed: '#e4e4e1',
  selected: '#e2e8f1',
  brand: '#376AC6',
  star: '#E9A93A',
  danger: '#d1453b',
  dangerSoft: '#fdeeed',
  scrim: 'rgba(24, 24, 22, 0.28)',
  chip: '#ffffff',
  panel: '#ffffff',
  outline: '#dededa',
  primary: '#376ac6',
  primaryHover: '#2f5db0',
  destructive: '#c83a32',
  destructiveHover: '#b1332b',
  dangerText: '#922e1e',
  dangerHover: '#fbdfdd',
  notice: '#f4f6fa',
  noticeText: '#3b526f',
  onPrimary: '#ffffff',
  dropInside: '#c9dcfa',
  toast: '#2c2c2a',
  toastText: '#f4f4f2',
  toastAction: '#9dbcf2',
  coverChip: 'rgba(255,255,255,0.94)',
};
export type Palette = typeof light;

// Neutral surfaces keep illustrations and page icons in their original colours.
const night: Palette = {
  canvas: '#191919', sidebar: '#202020', panel: '#252525', chip: '#2b2b2b',
  hairline: '#343434', divider: '#383838', outline: '#474747',
  text: '#ededeb', textSoft: '#d5d5d2', textMuted: '#ababaa', textFaint: '#a5a5a3',
  hover: '#2c2c2c', hoverMain: '#323232', pressed: '#3a3a39', selected: '#293b52',
  brand: '#8bb4ff', star: '#f0b754', danger: '#ff9188', dangerSoft: '#402626',
  scrim: 'rgba(0,0,0,0.52)', primary: '#376ac6', primaryHover: '#4275cf',
  destructive: '#c83a32', destructiveHover: '#b1332b', dangerText: '#ffafa6', dangerHover: '#562b2a',
  notice: '#202a36', noticeText: '#b8d3fa', onPrimary: '#ffffff', dropInside: '#314d70',
  toast: '#393939', toastText: '#f5f5f4', toastAction: '#a8c9ff',
  coverChip: 'rgba(32,32,32,0.95)',
};

export const font = {
  regular: 'Inter_400Regular',
  medium: 'Inter_500Medium',
  semibold: 'Inter_600SemiBold',
  bold: 'Inter_700Bold',
} as const;

export const metrics = {
  sidebar: 268,
  topBar: 52,
  row: 34,
  column: 730,
  icon: 66,
  compactBreakpoint: 768,
} as const;

// Width and input method are independent on tablets and hybrid laptops.
export function isTouchScreen() {
  return !isWeb || (typeof window !== 'undefined' &&
    (navigator.maxTouchPoints > 0 || window.matchMedia?.('(any-pointer: coarse), (pointer: coarse)').matches));
}

export const isWeb = Platform.OS === 'web';
export const isMac = isWeb && typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
export const modKey = isMac ? '⌘' : 'Ctrl';
export const desktop = isWeb && typeof location !== 'undefined' && location.protocol === 'listy:';
export const newNoteShortcut = desktop ? `${modKey} N` : `${modKey} Shift Enter`;

/** Web-only style props (cursor, outline, user-select) that React Native types do not know. */
export function web(style: Record<string, string | number>): ViewStyle & TextStyle {
  return (isWeb ? style : {}) as ViewStyle & TextStyle;
}

const shadow: ViewStyle = Platform.select({
  web: { boxShadow: '0 0 0 1px rgba(15,15,15,0.05), 0 3px 6px rgba(15,15,15,0.08), 0 9px 24px rgba(15,15,15,0.14)' } as ViewStyle,
  default: {
    shadowColor: '#000',
    shadowOpacity: 0.14,
    shadowRadius: 18,
    shadowOffset: { width: 0, height: 6 },
    elevation: 12,
  },
});

const typography = (color: Palette) => ({
  body: { fontFamily: font.regular, fontSize: 14, color: color.text } as TextStyle,
  label: { fontFamily: font.medium, fontSize: 14, color: color.textSoft } as TextStyle,
  small: { fontFamily: font.regular, fontSize: 12.5, color: color.textMuted } as TextStyle,
  section: { fontFamily: font.semibold, fontSize: 12, color: color.textMuted, letterSpacing: 0.1 } as TextStyle,
});

function themeFor(color: Palette, dark: boolean) {
  return {
    color, dark, text: typography(color),
    shadow: dark && isWeb
      ? web({ boxShadow: '0 0 0 1px #424242, 0 6px 24px rgba(0,0,0,.45)' })
      : shadow,
  };
}

export const themes = { light: themeFor(light, false), dark: themeFor(night, true) };
export type Theme = typeof themes.light;
export const ThemeContext = createContext<Theme>(themes.light);
export const useTheme = () => useContext(ThemeContext);

/** Build each sheet only once per colour scheme, including for virtualized rows. */
export function themed<T>(create: (theme: Theme) => T) {
  let day: T | undefined;
  let evening: T | undefined;
  return function useStyles() {
    const theme = useTheme();
    return theme.dark ? (evening ??= create(theme)) : (day ??= create(theme));
  };
}

export const untitled = 'Без названия';
