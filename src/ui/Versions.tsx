import { useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { X } from '../icons';
import { serializeDoc } from '../editor/model';
import { useSnapshot, useUi } from './context';
import { Button, IconButton } from './primitives';
import { Dialog } from './overlays/Dialog';
import { desktop, font, isWeb, themed, useTheme } from './theme';
import { useCloudSync, useSyncConnected } from './useSync';

export function PageNotice() {
  const ui = useUi();
  const { color } = useTheme();
  const styles = useStyles();
  const [example, setExample] = useState(() => ui.store.isFirstLaunch() ? ui.store.getSnapshot().selectedId : null);
  const id = useSnapshot(s => s.selectedId);
  const conflict = useSnapshot(s => s.selectedId ? s.notes[s.selectedId]?.conflictOf : null);
  // Connected, the notes do not stay in this browser only.
  const connected = useSyncConnected();
  const withSync = !!useCloudSync();
  if (conflict && id) return (
    <View style={styles.notice} accessibilityRole="alert">
      <Text style={styles.label}>Есть две версии. Вы редактируете отдельную копию.</Text>
      <Button label="Сравнить" onPress={() => ui.open({ type: 'versions', id })} />
    </View>
  );
  if (!example || example !== id || connected) return null;
  return (
    <View style={styles.notice}>
      <Text style={styles.label}>Это пример. Ваши записи {withSync ? 'хранятся' : 'останутся только'} {isWeb && !desktop ? 'в этом браузере' : 'на этом устройстве'}{withSync ? ', пока синхронизация не подключена' : ''}.</Text>
      <IconButton label="Скрыть подсказку" onPress={() => setExample(null)}>
        <X size={16} color={color.textMuted} />
      </IconButton>
    </View>
  );
}

export function Versions({ id }: { id: string }) {
  const ui = useUi();
  const { text } = useTheme();
  const styles = useStyles();
  const copy = useSnapshot(s => s.notes[id]);
  const original = useSnapshot(s => copy?.conflictOf ? s.notes[copy.conflictOf] : null);
  return (
    <Dialog title="Две версии заметки" width={720}>
      <ScrollView contentContainerStyle={styles.comparison}>
        <Text style={text.small}>Эту заметку меняли одновременно. Вложенные страницы остались у исходной записи. Можно скопировать нужные фрагменты из обеих версий.</Text>
        <Text style={styles.heading}>Текущая копия</Text>
        <Text selectable style={styles.doc}>{copy && serializeDoc(copy)}</Text>
        <Text style={styles.heading}>Исходная запись</Text>
        <Text selectable style={styles.doc}>{original ? serializeDoc(original) : 'Страница больше недоступна.'}</Text>
        <Button label={original ? 'Оставить обе версии' : 'Оставить копию'} kind="primary" onPress={() => {
          ui.store.keepBoth(id);
          ui.close();
        }} />
        {original && <Button label="Открыть исходную запись" onPress={() => {
          ui.close();
          ui.selectNote(original.id);
        }} />}
      </ScrollView>
    </Dialog>
  );
}

const useStyles = themed(({ color, text }) => StyleSheet.create({
  notice: { backgroundColor: color.notice, paddingHorizontal: 12, paddingVertical: 5, gap: 6, flexDirection: 'row', alignItems: 'center' },
  label: { flex: 1, ...text.small, color: color.noticeText, lineHeight: 18 },
  comparison: { padding: 20, paddingTop: 4, gap: 12 },
  heading: { ...text.label, fontFamily: font.semibold, marginTop: 6 },
  doc: { ...text.body, padding: 12, borderRadius: 6, backgroundColor: color.sidebar, lineHeight: 22 },
}));
