import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Animated, Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { X } from '../../icons';
import { useDialogLayer } from './useDialogLayer';
import { useUi, type MenuItem, type Rect } from '../context';
import { Button, DESTRUCTIVE, IconButton, Tap } from '../primitives';
import { font, isWeb, themed, useTheme, web } from '../theme';

function useFadeIn() {
  const opacity = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    Animated.timing(opacity, { toValue: 1, duration: 120, useNativeDriver: !isWeb }).start();
  }, [opacity]);
  return opacity;
}

// React Native Web already tracks visual viewport height and scale.
// Also follow the visible top when a software keyboard pans the page.
function useViewportTop() {
  const [top, setTop] = useState(0);
  useEffect(() => {
    if (!isWeb || !window.visualViewport) return;
    const viewport = window.visualViewport;
    const update = () => setTop(viewport.scale === 1 ? Math.max(0, viewport.offsetTop) : 0);
    update();
    viewport.addEventListener('resize', update);
    viewport.addEventListener('scroll', update);
    return () => {
      viewport.removeEventListener('resize', update);
      viewport.removeEventListener('scroll', update);
    };
  }, []);
  return top;
}

type DialogProps = {
  titleLabel?: string;
  title?: string;
  width?: number;
  /** "top" pins the dialog near the top (search); "center" centers it. */
  placement?: 'top' | 'center';
  children: ReactNode;
  footer?: ReactNode;
};

/** Modal shell: centered card on desktop, bottom sheet (or full top sheet) on phones. */
export function Dialog({ title, titleLabel, width = 480, placement = 'center', children, footer }: DialogProps) {
  const ui = useUi();
  const { color } = useTheme();
  const styles = useStyles();
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const top = useViewportTop();
  const opacity = useFadeIn();
  const layer = useDialogLayer();
  const sheet = ui.compact || (placement === 'top' && height < 420);
  const fullTop = sheet && placement === 'top';

  return (
    <Animated.View
      ref={layer}
      role="dialog"
      aria-modal
      accessibilityLabel={title || titleLabel || 'Действия'}
      style={[StyleSheet.absoluteFill, styles.layer, { opacity, top, maxHeight: height }]}
    >
      <Pressable tabIndex={-1} accessibilityLabel="Закрыть" style={[StyleSheet.absoluteFill, styles.scrim]} onPress={ui.close} />
      <View
        pointerEvents="box-none"
        style={[
          StyleSheet.absoluteFill,
          sheet
            ? { justifyContent: fullTop ? 'flex-start' : 'flex-end' }
            : { alignItems: 'center', justifyContent: placement === 'top' ? 'flex-start' : 'center', padding: 24 },
          !sheet && placement === 'top' && { paddingTop: Math.max(48, height * 0.12) },
        ]}
      >
        <View
          accessibilityViewIsModal
          style={[
            styles.card,
            sheet
              ? [
                  styles.sheet,
                  fullTop
                    ? { paddingTop: insets.top + 6, paddingBottom: insets.bottom, height: '100%', borderRadius: 0 }
                    : { paddingBottom: insets.bottom + 8, maxHeight: height * 0.86 },
                ]
              : { width: '100%', maxWidth: width, maxHeight: height * (placement === 'top' ? 0.72 : 0.82) },
          ]}
        >
          {title !== undefined && (
            <View style={styles.titleRow}>
              <Text style={styles.title} numberOfLines={1}>{title}</Text>
              <IconButton label="Закрыть" onPress={ui.close}>
                <X size={17} color={color.textMuted} strokeWidth={2} />
              </IconButton>
            </View>
          )}
          {children}
          {footer}
        </View>
      </View>
    </Animated.View>
  );
}

const MENU_WIDTH = 272;

export function Menu({ anchor, items }: { anchor: Rect | null; items: (MenuItem | 'divider')[] }) {
  const ui = useUi();
  const styles = useStyles();

  const run = (item: MenuItem) => {
    ui.close();
    item.run();
  };

  if (ui.compact || !anchor) {
    return (
      <Dialog>
        <ScrollView style={styles.sheetMenu} contentContainerStyle={{ paddingVertical: 6 }}>
          {items.map((item, i) =>
            item === 'divider' ? <View key={`d${i}`} style={styles.divider} /> : <MenuRow key={item.label} item={item} tall onPress={() => run(item)} />,
          )}
        </ScrollView>
      </Dialog>
    );
  }

  return <FloatingMenu anchor={anchor} items={items} run={run} />;
}

function FloatingMenu({ anchor, items, run }: { anchor: Rect; items: (MenuItem | 'divider')[]; run: (item: MenuItem) => void }) {
  const ui = useUi();
  const styles = useStyles();
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const opacity = useFadeIn();
  const layer = useDialogLayer();
  const estimated = items.reduce((h, item) => h + (item === 'divider' ? 9 : 32), 12);
  const left = Math.max(8, Math.min(anchor.x - insets.left, width - insets.left - insets.right - MENU_WIDTH - 8));
  const below = anchor.y + anchor.height + 4;
  const top = below + estimated > height - insets.bottom - 8 ? Math.max(insets.top + 8, anchor.y - estimated - 4) : below;
  const maxHeight = height - insets.bottom - top - 8;

  return (
    <Animated.View ref={layer} role="dialog" aria-modal accessibilityLabel="Действия" style={[StyleSheet.absoluteFill, styles.layer, { opacity }]}>
      <Pressable tabIndex={-1} accessibilityLabel="Закрыть меню" style={StyleSheet.absoluteFill} onPress={ui.close} />
      <ScrollView style={[styles.card, styles.menu, { left, top, maxHeight }]} contentContainerStyle={{ paddingVertical: 6 }}>
        {items.map((item, i) =>
          item === 'divider' ? <View key={`d${i}`} style={styles.divider} /> : <MenuRow key={item.label} item={item} onPress={() => run(item)} />,
        )}
      </ScrollView>
    </Animated.View>
  );
}

function MenuRow({ item, onPress, tall }: { item: MenuItem; onPress: () => void; tall?: boolean }) {
  const { color } = useTheme();
  const styles = useStyles();
  const Icon = item.icon;
  const tint = item.destructive ? color.danger : color.textSoft;
  return (
    <Tap
      {...(item.destructive ? DESTRUCTIVE : null)}
      accessibilityRole="menuitem"
      disabled={item.disabled}
      onPress={onPress}
      style={({ hovered, pressed }) => [
        styles.menuRow,
        tall && { height: 46, paddingHorizontal: 18 },
        (hovered || pressed) && { backgroundColor: item.destructive ? color.dangerSoft : color.hoverMain },
        item.disabled && { opacity: 0.4 },
      ]}
    >
      {Icon && <Icon size={tall ? 18 : 16} color={tint} strokeWidth={1.8} />}
      <Text style={[styles.menuLabel, tall && { fontSize: 15.5 }, { color: item.destructive ? color.dangerText : color.text }]} numberOfLines={1}>
        {item.label}
      </Text>
      {item.hint && isWeb && <Text style={styles.menuHint}>{item.hint}</Text>}
    </Tap>
  );
}

export function Confirm({
  title, message, confirmLabel, destructive, onConfirm,
}: { title: string; message: string; confirmLabel: string; destructive?: boolean; onConfirm: () => void }) {
  const ui = useUi();
  const styles = useStyles();
  const { width } = useWindowDimensions();
  const stacked = width < 390;
  const actionStyle = ui.compact && [styles.touchAction, !stacked && styles.flex];
  return (
    <Dialog titleLabel={title} width={420}>
      <ScrollView style={styles.sheetMenu} contentContainerStyle={styles.confirm}>
        <Text style={styles.confirmTitle} numberOfLines={3}>{title}</Text>
        <Text style={styles.confirmMessage}>{message}</Text>
        <View style={[styles.confirmActions, stacked && { flexDirection: 'column' }]}>
          <Button label="Отмена" onPress={ui.close} style={actionStyle} />
          <Button
            label={confirmLabel}
            kind={destructive ? 'danger' : 'primary'}
            style={actionStyle}
            onPress={() => {
              ui.close();
              onConfirm();
            }}
          />
        </View>
      </ScrollView>
    </Dialog>
  );
}

export const useDialogStyles = themed(({ color, text }) => StyleSheet.create({
  input: {
    fontFamily: font.regular,
    fontSize: 15,
    color: color.text,
    height: 44,
    paddingHorizontal: 16,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: color.hairline,
    ...web({ outlineStyle: 'none', caretColor: color.brand }),
  },
  emptyText: { ...text.small, textAlign: 'center', paddingVertical: 28 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 38, paddingHorizontal: 12, marginHorizontal: 6, borderRadius: 6 },
  rowTitle: { fontFamily: font.medium, fontSize: 14, color: color.text, flexShrink: 1 },
  rowMeta: { ...text.small, fontSize: 12 },
  footerHint: {
    ...text.small, fontSize: 12, paddingHorizontal: 16, paddingVertical: 9,
    borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: color.hairline,
  },
}));

const useStyles = themed(({ color, text, shadow }) => StyleSheet.create({
  flex: { flex: 1 },
  layer: { zIndex: 50 },
  scrim: { backgroundColor: color.scrim },
  card: { flexShrink: 1, backgroundColor: color.panel, borderRadius: 12, overflow: 'hidden', ...shadow },
  sheet: { width: '100%', borderBottomLeftRadius: 0, borderBottomRightRadius: 0, borderTopLeftRadius: 16, borderTopRightRadius: 16 },
  sheetMenu: { flexGrow: 0 },
  titleRow: { flexDirection: 'row', alignItems: 'center', paddingLeft: 16, paddingRight: 8, height: 48 },
  title: { flex: 1, fontFamily: font.semibold, fontSize: 15, color: color.text },
  menu: { position: 'absolute', width: MENU_WIDTH, borderRadius: 10 },
  menuRow: { flexDirection: 'row', alignItems: 'center', gap: 10, height: 32, marginHorizontal: 4, paddingHorizontal: 10, borderRadius: 6 },
  menuLabel: { flex: 1, fontFamily: font.regular, fontSize: 14 },
  menuHint: { fontFamily: font.regular, fontSize: 12, color: color.textFaint },
  divider: { height: StyleSheet.hairlineWidth, backgroundColor: color.hairline, marginVertical: 4, marginHorizontal: 10 },
  confirm: { padding: 20, gap: 10 },
  confirmTitle: { fontFamily: font.semibold, fontSize: 16, color: color.text },
  confirmMessage: { ...text.body, color: color.textSoft, lineHeight: 20 },
  touchAction: { minHeight: 44 },
  confirmActions: { flexDirection: 'row', justifyContent: 'flex-end', gap: 8, marginTop: 12 },
}));
