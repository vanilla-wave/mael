import { useEffect, useRef, useState } from 'react';
import config from '../../../app.json';
import { AccessibilityInfo, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import Moon from 'lucide-react-native/icons/moon';
import Monitor from 'lucide-react-native/icons/monitor';
import Sun from 'lucide-react-native/icons/sun';
import { usePreferences } from '../Preferences';
import { useUi } from '../context';
import { Button, Tap } from '../primitives';
import { font, isWeb, modKey, themed, useTheme, web } from '../theme';
import { Dialog } from './Dialog';
import { SyncSection } from './SyncSettings';
import { useCloudSync } from '../useSync';

const options = [
  { id: 'light', label: 'Светлая', Icon: Sun },
  { id: 'dark', label: 'Тёмная', Icon: Moon },
  { id: 'system', label: 'Системная', Icon: Monitor },
] as const;

export default function WorkspaceSettings({ section }: { section?: 'sync' }) {
  const { workspaceName, scheme, setScheme, rename } = usePreferences();
  const { color, dark, text } = useTheme();
  const styles = useStyles();
  const ui = useUi();
  const [draft, setDraft] = useState<{ base: string; name: string } | null>(null);
  const name = draft?.name ?? workspaceName;
  const [error, setError] = useState('');
  const [focused, setFocused] = useState(false);
  // While the sync section shows a main button ("Подключить", "Войти снова"…), that leads, not "Готово".
  const [syncLeads, setSyncLeads] = useState(false);
  // The section is scrolled to without motion when the person asked for less of it.
  const still = useRef(false);
  useEffect(() => {
    let on = true;
    const set = (reduce: boolean) => void (on && (still.current = reduce));
    AccessibilityInfo.isReduceMotionEnabled().then(set, () => {});
    const listener = AccessibilityInfo.addEventListener('reduceMotionChanged', set);
    return () => {
      on = false;
      listener?.remove();
    };
  }, []);
  const sync = useCloudSync();
  const scroll = useRef<ScrollView>(null);
  // Where the sync section begins; opened from the sign, it is scrolled to once, not on every change.
  const syncAt = useRef<{ y: number; shown: boolean }>({ y: 0, shown: section !== 'sync' });
  // Not while the person types in a field: it stays in sight.
  const typing = () => isWeb
    ? document.activeElement instanceof HTMLInputElement || document.activeElement instanceof HTMLTextAreaElement
    : !!TextInput.State.currentlyFocusedInput?.();
  const reveal = () => !typing() && scroll.current?.scrollTo({ y: syncAt.current.y, animated: !still.current });
  const submit = () => {
    if (!name.trim()) return setError('Введите название пространства.');
    if (draft && draft.base !== workspaceName && name.trim() !== workspaceName) {
      setDraft({ base: workspaceName, name });
      return setError('Название уже изменено на «' + workspaceName + '». Нажмите «Готово» ещё раз, чтобы заменить его.');
    }
    if (name.trim() !== workspaceName && !rename(name)) return setError('Не удалось сохранить название на устройстве.');
    ui.close();
  };
  return (
    <Dialog title="Рабочее пространство" width={450}>
      <ScrollView ref={scroll} contentContainerStyle={styles.body} keyboardShouldPersistTaps="handled">
        <View style={styles.field}>
          <Text style={text.label}>Название</Text>
          <TextInput
            accessibilityLabel="Название пространства"
            value={name} maxLength={64} selectTextOnFocus autoCorrect={false}
            keyboardAppearance={dark ? 'dark' : 'light'}
            onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
            onChangeText={value => { setDraft({ base: workspaceName, name: value }); setError(''); }}
            style={[styles.input, focused && { borderColor: color.brand }]}
            onSubmitEditing={submit} returnKeyType="done"
          />
        </View>
        <View style={styles.field}>
          <Text style={text.label}>Оформление</Text>
          <View style={styles.choices} accessibilityRole="radiogroup" accessibilityLabel="Тема">
            {options.map(({ label, id, Icon }) => (
              <Tap key={id} accessibilityRole="radio" accessibilityLabel={label}
                accessibilityState={{ checked: scheme === id }}
                onPress={() => setError(setScheme(id) ? '' : 'Тема изменена до закрытия приложения.')}
                style={({hovered}) => [styles.choice, hovered && { backgroundColor: color.hoverMain }, scheme === id && styles.active]}>
                <Icon size={20} color={scheme === id ? color.brand : color.textMuted} strokeWidth={1.75} />
                <Text style={[styles.option, scheme === id && { color: color.brand }]}>{label}</Text>
              </Tap>
            ))}
          </View>
          <View style={styles.about}>
            <Text style={text.small}>{config.expo.name} {config.expo.version}</Text>
            {isWeb && !ui.compact && <Text style={text.small}>Сменить тему · {modKey} + Shift + L</Text>}
          </View>
        </View>
        {sync && (
          <View style={styles.field} onLayout={(e) => {
            syncAt.current.y = e.nativeEvent.layout.y;
            if (syncAt.current.shown) return;
            syncAt.current.shown = true;
            scroll.current?.scrollTo({ y: syncAt.current.y, animated: false });
          }}>
            <Text style={text.label} accessibilityRole="header">Синхронизация</Text>
            <SyncSection sync={sync} reveal={reveal} leading={setSyncLeads} />
          </View>
        )}
        {!!error && <Text accessibilityRole="alert" style={[text.body, { color: color.dangerText }]}>{error}</Text>}
        <Button label="Готово" kind={syncLeads ? 'secondary' : 'primary'} onPress={submit} style={{ minHeight: 42 }} />
      </ScrollView>
    </Dialog>
  );
}

const useStyles = themed(({color, text}) => StyleSheet.create({
  body: { paddingHorizontal: 16, paddingBottom: 16, gap: 20 },
  field: { gap: 9 },
  about: { flexDirection: 'row', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' },
  input: {
    ...text.body, fontSize: 16, backgroundColor: color.canvas, borderWidth: 1, borderColor: color.outline,
    minHeight: 42, borderRadius: 7, paddingHorizontal: 12, paddingVertical: 8, ...web({ outlineStyle: 'none' }),
  },
  choices: { flexDirection: 'row', gap: 6 },
  choice: {
    flex: 1, alignItems: 'center', justifyContent: 'center', gap: 7, paddingVertical: 12,
    minHeight: 70, backgroundColor: color.canvas, borderRadius: 8, borderWidth: 1, borderColor: color.outline,
  },
  active: { borderColor: color.brand, backgroundColor: color.selected },
  option: { color: color.textSoft, fontFamily: font.medium, fontSize: 12.5 },
}));
