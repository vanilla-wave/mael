// A quiet sign in the top bar: nothing while sync goes by itself, a small mark when the person has to
// do something or edits have stayed unsent for long. Red only when something is wrong; signing in again
// comes after every reload on the web, so it stays grey. Its words show on hover; a press opens the sync
// settings. It takes no space while hidden, announces nothing and never takes the focus.

import { useEffect, useRef, useState } from 'react';
import { StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { CloudAlert } from '../icons';
import { useUi } from './context';
import { Tap } from './primitives';
import { syncWords } from './syncText';
import { font, isTouchScreen, themed, useTheme } from './theme';
import { useCloudSync, useSyncView } from './useSync';

/** Unsent edits for this long show the sign, whatever the status. */
export const UNSENT_FOR_LONG = 5 * 60_000;

export function SyncSign() {
  const sync = useCloudSync();
  const view = useSyncView(sync);
  const count = view && view.status.state !== 'off' ? view.status.unsent : 0;
  const unsent = count > 0;
  // Something went out (fewer unsent): the five minutes count again from there.
  const [round, setRound] = useState(0);
  const last = useRef(count);
  useEffect(() => {
    if (count < last.current) setRound((n) => n + 1);
    last.current = count;
  }, [count]);
  const [late, setLate] = useState(false);
  useEffect(() => {
    setLate(false);
    if (!unsent) return;
    const timer = setTimeout(() => setLate(true), UNSENT_FOR_LONG);
    return () => clearTimeout(timer);
  }, [unsent, round]);
  if (!view) return null;
  // No page title here: the sign is on every screen; the settings name the page.
  const words = syncWords(view.status, () => '');
  if (!words.attention && !(unsent && late)) return null;
  const label = !words.attention ? 'Изменения давно не отправлены в Google Drive'
    : view.status.state === 'damaged' && view.status.page ? 'Одну страницу не удаётся отправить'
    : words.title;
  return <Mark label={label} alarm={words.alarm} />;
}

/** The words never come closer than this to the window's edge. */
const EDGE = 8;
const TIP = 220;

function Mark({ label, alarm }: { label: string; alarm: boolean }) {
  const ui = useUi();
  const styles = useStyles();
  const { color } = useTheme();
  const { width } = useWindowDimensions();
  // The words show on keyboard focus too, not only on hover.
  const [focused, setFocused] = useState(false);
  // Where the mark ends on the window, measured when the words show: they hang from its right edge,
  // moved right as far as a narrow window needs.
  const mark = useRef<View>(null);
  const [end, setEnd] = useState<number | null>(null);
  const measure = () => mark.current?.measureInWindow((x, _y, w) => setEnd(x + w));
  useEffect(() => {
    if (focused) measure();
  }, [focused, width]);
  const tip = Math.min(TIP, width - 2 * EDGE);
  const shift = end === null ? 0 : Math.max(0, EDGE - (end - tip));
  // A finger gets 44 px (the web has no hitSlop); the mark inside stays as small as the bar's other icons.
  const box = ui.compact || isTouchScreen() ? 44 : 28;
  return (
    <Tap ref={mark} accessibilityRole="button" accessibilityLabel={label + '. Настройки синхронизации'}
      onPress={() => ui.open({ type: 'settings', section: 'sync' })}
      onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
      onHoverIn={measure}
      style={[styles.box, { width: box, height: box }]}>
      {({ hovered, pressed }) => (
        <>
          <View style={[styles.mark, (hovered || pressed) && { backgroundColor: color.hoverMain }]}>
            <CloudAlert size={16} color={alarm ? color.danger : color.textMuted} strokeWidth={1.9} />
          </View>
          {(hovered || focused) && (
            <View pointerEvents="none" style={[styles.tip, { top: box - (box - 28) / 2 + 4, width: tip, right: -shift - (box - 28) / 2 }]}>
              <Text style={styles.tipText}>{label}</Text>
            </View>
          )}
        </>
      )}
    </Tap>
  );
}

const useStyles = themed(({ color }) => StyleSheet.create({
  box: { alignItems: 'center', justifyContent: 'center' },
  mark: { alignItems: 'center', justifyContent: 'center', width: 28, height: 28, borderRadius: 6 },
  tip: {
    position: 'absolute', zIndex: 30, paddingHorizontal: 10, paddingVertical: 7,
    borderRadius: 7, backgroundColor: color.toast,
  },
  tipText: { fontFamily: font.regular, fontSize: 12.5, lineHeight: 17, color: color.toastText },
}));
