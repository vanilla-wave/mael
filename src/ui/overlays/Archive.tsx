import { useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { exportArchive, parseArchive } from '../../core/archive';
import { chooseBackup, saveBackup } from '../archiveFiles';
import { useSnapshot, useUi } from '../context';
import { Button } from '../primitives';
import { desktop, font, isWeb, themed, useTheme } from '../theme';
import { plural } from '../tree';
import { useOffline } from '../useOffline';
import { useCloudSync, useSyncConnected } from '../useSync';
import { Dialog } from './Dialog';

export default function Archive() {
  const ui = useUi();
  const { text } = useTheme();
  const styles = useStyles();
  const offline = useOffline();
  const [error, setError] = useState('');
  const [partial, setPartial] = useState(false);
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<{ json: string; count: number; trashed: number } | null>(null);
  const location = !isWeb || desktop ? 'в этом приложении' : 'в этом браузере по текущему адресу';
  const connected = useSyncConnected();
  // A build with sync: after a disconnect what was sent stays in Google Drive, so "only here" would not be true.
  const withSync = !!useCloudSync();
  const count = useSnapshot(s => Object.keys(s.notes).length);
  const exportFile = async (allowPartial = partial) => {
    setError('');
    setBusy(true);
    try {
      if (!allowPartial && !await ui.store.refreshForBackup()) {
        setPartial(true);
        setError('Не удалось получить все записи. Можно выгрузить только доступные данные или повторить проверку.');
        return;
      }
      const json = exportArchive(ui.store.getSnapshot());
      parseArchive(json);
      const name = (allowPartial ? 'mael-partial-' : 'mael-') + new Date().toISOString().replace(/[.:]/g, '-') + '.json';
      await saveBackup(name, json);
      ui.close();
    } catch {
      setError('Не удалось создать файл. Проверьте свободное место и попробуйте ещё раз.');
    } finally {
      setBusy(false);
    }
  };
  const choose = async () => {
    setError('');
    try {
      const json = await chooseBackup();
      if (json === null) return;
      const notes = Object.values(parseArchive(json).notes);
      if (!notes.length) return setError('В архиве нет записей.');
      setPreview({ json, count: notes.length, trashed: notes.filter(n => n.deletedAt !== null).length });
    } catch {
      setError('Не удалось прочитать файл. Выберите архив JSON, сохранённый в «mael».');
    }
  };
  const restore = () => {
    if (!preview || busy) return;
    setBusy(true);
    try {
      const added = ui.store.importArchive(preview.json);
      ui.close();
      const id = ui.store.getSnapshot().selectedId;
      if (id) ui.selectNote(id);
      void ui.store.flush().then(() => ui.toast(ui.store.status() === 'saved'
        ? 'Добавлено записей — ' + added
        : 'Записи добавлены, но сохранение ещё не завершено'));
    } catch {
      setBusy(false);
      setError('Не удалось добавить записи. Проверьте файл.');
    }
  };

  return (
    <Dialog title="Архив заметок">
      <ScrollView contentContainerStyle={styles.body}>
        {preview ? <>
          <Text style={styles.heading}>Добавить записи из архива?</Text>
          <Text style={text.body}>{preview.count} {plural(preview.count, 'страница', 'страницы', 'страниц')}, из них в корзине — {preview.trashed}.</Text>
          <Text style={styles.hint}>Текущие заметки останутся на месте. Страницы из архива появятся в конце дерева. При повторном добавлении появятся копии.</Text>
          <Button label="Добавить записи" kind="primary" onPress={restore} style={styles.button} />
          <Button label="Отмена" kind="ghost" onPress={() => setPreview(null)} style={styles.button} />
        </> : <>
          <Text style={text.body}>{connected
            ? 'Заметки хранятся ' + location + ' и синхронизируются через ваш Google Drive. Архив — отдельная копия, которая не зависит от облака.'
            : withSync ? 'Заметки хранятся ' + location + '. Синхронизация не подключена.'
            : 'Заметки хранятся только ' + location + '. Автоматической синхронизации между устройствами нет.'}</Text>
          {isWeb && !desktop && <Text style={offline === 'ready' ? styles.hint : styles.error}>
            {offline === 'ready' ? 'Приложение готово к запуску без сети.'
              : offline === 'pending' ? 'Подготовка к запуску без сети…'
                : 'Запуск без сети пока недоступен. Проверьте подключение и разрешения браузера.'}
          </Text>}
          {offline === 'unavailable' && isWeb && !desktop && window.isSecureContext && 'serviceWorker' in navigator && (
            <Button label="Повторить загрузку для офлайн-режима" onPress={() => window.dispatchEvent(new Event('listy-prepare-offline'))} />
          )}
          <View style={styles.section}>
            <Text style={styles.heading}>Резервная копия</Text>
            <Text style={styles.hint}>В файл JSON попадут все доступные записи ({count}), включая корзину, задачи и избранное. Храните файл в надёжном месте.</Text>
            {!!ui.store.unreadableCount() && <>
              <Text style={styles.error}>В архив не войдут нечитаемые записи. Сохраните их отдельно для ручного восстановления.</Text>
              <Button label="Сохранить исходные данные" onPress={() => {
                void saveBackup('mael-recovery.json', ui.store.unreadableData()).catch(() => setError('Не удалось сохранить файл.'));
              }} />
            </>}
            {ui.store.storageState() === 'recovery' && <Text style={styles.error}>Невосстановленные черновики не войдут в копию.</Text>}
            <Button label={busy ? 'Подготовка файла…' : partial ? 'Сохранить доступные записи' : 'Сохранить архив'} kind="primary" onPress={() => !busy && void exportFile()} style={styles.button} />
            {partial && <Button label="Повторить проверку" onPress={() => !busy && void exportFile(false)} />}
          </View>
          <View style={styles.section}>
            <Text style={styles.heading}>Восстановление</Text>
            <Text style={styles.hint}>Добавьте копию дерева из файла. Существующие страницы сохранятся.</Text>
            <Button label="Выбрать архив" onPress={() => void choose()} style={styles.button} />
          </View>
        </>}
        {!!error && <Text accessibilityRole="alert" style={styles.error}>{error}</Text>}
      </ScrollView>
    </Dialog>
  );
}

const useStyles = themed(({ color, text }) => StyleSheet.create({
  body: { paddingHorizontal: 20, paddingBottom: 20, gap: 12 },
  section: { gap: 9, paddingTop: 14, borderTopWidth: 1, borderTopColor: color.hairline },
  heading: { fontFamily: font.semibold, color: color.text, fontSize: 16 },
  hint: { ...text.small, lineHeight: 19, fontSize: 13.5, color: color.textSoft },
  error: { ...text.small, color: color.dangerText },
  button: { minHeight: 42 },
}));
