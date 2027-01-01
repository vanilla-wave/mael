// A quiet sign in the top bar: nothing while sync goes by itself, a small mark when the person has to
// do something or edits have stayed unsent for long. Red only when something is wrong; signing in again
// comes after every reload on the web, so it stays grey. Its words show on hover; a press opens the sync
// settings. It takes no space while hidden, announces nothing and never takes the focus.

import { useEffect, useRef, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { CloudAlert } from '../icons';
import { useUi } from './context';
import { Tap } from './primitives';
import { syncWords } from './syncText';
import { font, themed, useTheme } from './theme';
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
  const label = !words.attention ? 'Изменения давно не отправлены'
    : view.status.state === 'damaged' && view.status.page ? 'Одну страницу не удаётся отправить'
    : words.title;
  return <Mark label={label} alarm={words.alarm} />;
}

function Mark({ label, alarm }: { label: string; alarm: boolean }) {
  const ui = useUi();
  const styles = useStyles();
  const { color } = useTheme();
  // The words show on keyboard focus too, not only on hover.
  const [focused, setFocused] = useState(false);
  return (
    <Tap accessibilityRole="button" accessibilityLabel={label + '. Настройки синхронизации'}
      onPress={() => ui.open({ type: 'settings', section: 'sync' })}
      onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
      style={({ hovered, pressed }) => [styles.mark, (hovered || pressed) && { backgroundColor: color.hoverMain }]}>
      {({ hovered }) => (
        <>
          <CloudAlert size={16} color={alarm ? color.danger : color.textMuted} strokeWidth={1.9} />
          {(hovered || focused) && (
            <View pointerEvents="none" style={styles.tip}>
              <Text style={styles.tipText}>{label}</Text>
            </View>
          )}
        </>
      )}
    </Tap>
  );
}

const useStyles = themed(({ color }) => StyleSheet.create({
  mark: { alignItems: 'center', justifyContent: 'center', width: 28, height: 28, borderRadius: 6 },
  tip: {
    position: 'absolute', top: 32, right: 0, zIndex: 30, width: 220, paddingHorizontal: 10, paddingVertical: 7,
    borderRadius: 7, backgroundColor: color.toast,
  },
  tipText: { fontFamily: font.regular, fontSize: 12.5, lineHeight: 17, color: color.toastText },
}));
