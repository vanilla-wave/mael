import { forwardRef, useState, type ReactNode } from 'react';
import { Image, Pressable, StyleSheet, Text, View, type PressableProps, type StyleProp, type ViewStyle } from 'react-native';
import { font, themed, useTheme, web } from './theme';

export type TapState = { pressed: boolean; hovered: boolean };

export type TapProps = Omit<PressableProps, 'style' | 'children'> & {
  style?: StyleProp<ViewStyle> | ((state: TapState) => StyleProp<ViewStyle>);
  children?: ReactNode | ((state: TapState) => ReactNode);
};

/** Pressable that also reports pointer hover (web and desktop) to its style and children. */
export const Tap = forwardRef<View, TapProps>(function Tap({ style, children, ...rest }, ref) {
  const [hovered, setHovered] = useState(false);
  return (
    <Pressable
      ref={ref}
      onPointerEnter={(e) => { if (e.nativeEvent.pointerType !== 'touch') setHovered(true); }}
      onPointerLeave={() => setHovered(false)}
      style={({ pressed }) => [web({ cursor: 'pointer' }), typeof style === 'function' ? style({ pressed, hovered }) : style]}
      {...rest}
    >
      {({ pressed }) => (typeof children === 'function' ? children({ pressed, hovered }) : children)}
    </Pressable>
  );
});

/** Marks a control whose press cannot be undone: a dialog never gives it the first focus (see useDialogLayer). */
export const DESTRUCTIVE = { dataSet: { destructive: 'true' } } as object;
/** Where the focus goes when a dialog above closes and the control that opened it is gone (see useDialogLayer). */
export const FOCUS_RETURN = { dataSet: { focusReturn: 'true' } } as object;

type IconButtonProps = Omit<PressableProps, 'style' | 'children'> & {
  label: string;
  size?: number;
  style?: StyleProp<ViewStyle>;
  hoverColor?: string;
  children: ReactNode;
};

/** Square, quiet icon button with hover and pressed tints. */
export const IconButton = forwardRef<View, IconButtonProps>(function IconButton(
  { label, size = 28, style, hoverColor, children, disabled, onPress, ...rest },
  ref,
) {
  const { color } = useTheme();
  const styles = useStyles();
  return (
    <Tap
      ref={ref}
      accessibilityRole="button"
      accessibilityLabel={label}
      hitSlop={6}
      onPress={(event) => {
        event.stopPropagation();
        onPress?.(event);
      }}
      disabled={disabled}
      style={({ pressed, hovered }) => [
        styles.iconButton,
        { width: size, height: size },
        (hovered || pressed) && !disabled && { backgroundColor: pressed ? color.pressed : (hoverColor ?? color.hover) },
        disabled && { opacity: 0.35 },
        style,
      ]}
      {...rest}
    >
      {children}
    </Tap>
  );
});

type ButtonProps = {
  label: string;
  onPress: () => void;
  kind?: 'primary' | 'secondary' | 'danger' | 'ghost';
  icon?: ReactNode;
  style?: StyleProp<ViewStyle>;
  /** Shown dimmed and ignores presses, for example while its action runs. */
  disabled?: boolean;
};

export const Button = forwardRef<View, ButtonProps>(function Button({ label, onPress, kind = 'secondary', icon, style, disabled }, ref) {
  const styles = useStyles();
  const tone = useTones()[kind];
  return (
    <Tap
      ref={ref}
      {...(kind === 'danger' ? DESTRUCTIVE : null)}
      accessibilityRole="button"
      accessibilityState={disabled ? { disabled } : undefined}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed, hovered }) => [
        styles.button,
        { backgroundColor: tone.bg, borderColor: tone.border },
        (hovered || pressed) && !disabled && { backgroundColor: tone.hover },
        disabled && { opacity: 0.5 },
        style,
      ]}
    >
      {icon}
      <Text style={[styles.buttonText, { color: tone.fg }]}>{label}</Text>
    </Tap>
  );
});

const useTones = themed(({ color }) => ({
  primary: { bg: color.primary, hover: color.primaryHover, border: color.primary, fg: color.onPrimary },
  secondary: { bg: color.panel, hover: color.hoverMain, border: color.outline, fg: color.text },
  danger: { bg: color.destructive, hover: color.destructiveHover, border: color.destructive, fg: color.onPrimary },
  ghost: { bg: 'transparent', hover: color.hoverMain, border: 'transparent', fg: color.textSoft },
}));

export function BrandMark({ size = 24 }: { size?: number }) {
  return (
    <Image
      source={require('../../assets/icon-favicon.png')}
      style={{ width: size, height: size }}
      fadeDuration={0}
      accessible={false}
    />
  );
}

export function Kbd({ children }: { children: string }) {
  const styles = useStyles();
  return (
    <View style={styles.kbd}>
      <Text style={styles.kbdText}>{children}</Text>
    </View>
  );
}

const useStyles = themed(({ color }) => StyleSheet.create({
  iconButton: { alignItems: 'center', justifyContent: 'center', borderRadius: 6 },
  button: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6,
    minHeight: 34, paddingVertical: 6, paddingHorizontal: 12, borderRadius: 7, borderWidth: 1,
  },
  buttonText: { textAlign: 'center', flexShrink: 1, fontFamily: font.medium, fontSize: 14 },
  kbd: {
    paddingHorizontal: 5, height: 19, borderRadius: 5, justifyContent: 'center',
    borderWidth: StyleSheet.hairlineWidth, borderColor: color.outline, backgroundColor: color.chip,
  },
  kbdText: { fontFamily: font.medium, fontSize: 11, color: color.textMuted },
}));
