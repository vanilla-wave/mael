import { Platform, type TextStyle, type ViewStyle } from 'react-native';

export const color = {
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
} as const;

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

export const isWeb = Platform.OS === 'web';
export const isMac = isWeb && typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
export const modKey = isMac ? '⌘' : 'Ctrl';
export const desktop = isWeb && typeof location !== 'undefined' && location.protocol === 'listy:';
export const newNoteShortcut = desktop ? `${modKey} N` : `${modKey} Shift Enter`;

/** Web-only style props (cursor, outline, user-select) that React Native types do not know. */
export function web(style: Record<string, string | number>): ViewStyle & TextStyle {
  return (isWeb ? style : {}) as ViewStyle & TextStyle;
}

export const shadow: ViewStyle = Platform.select({
  web: { boxShadow: '0 0 0 1px rgba(15,15,15,0.05), 0 3px 6px rgba(15,15,15,0.08), 0 9px 24px rgba(15,15,15,0.14)' } as ViewStyle,
  default: {
    shadowColor: '#000',
    shadowOpacity: 0.14,
    shadowRadius: 18,
    shadowOffset: { width: 0, height: 6 },
    elevation: 12,
  },
});

export const text = {
  body: { fontFamily: font.regular, fontSize: 14, color: color.text } as TextStyle,
  label: { fontFamily: font.medium, fontSize: 14, color: color.textSoft } as TextStyle,
  small: { fontFamily: font.regular, fontSize: 12.5, color: color.textMuted } as TextStyle,
  section: { fontFamily: font.semibold, fontSize: 12, color: color.textMuted, letterSpacing: 0.1 } as TextStyle,
};

export const untitled = 'Без названия';
