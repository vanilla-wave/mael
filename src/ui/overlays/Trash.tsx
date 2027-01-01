import { useMemo, useState } from 'react';
import { FlatList, StyleSheet, Text, TextInput, View } from 'react-native';
import { RotateCcw, Trash as TrashIcon } from '../../icons';
import type { Note } from '../../core';
import { deletionGroup } from '../../core/tree';
import { firstLine, fold } from '../../core/search';
import PageIcon from '../../PageIcon';
import { useSnapshot, useUi, type Ui } from '../context';
import { IconButton, Tap } from '../primitives';
import { themed, untitled, useTheme } from '../theme';
import { head, pathLabel, plural, relativeTime, trashRoots } from '../tree';
import { Dialog, useDialogStyles } from './Dialog';
import type { CloudSync } from '../../sync/connection';
import { useCloudSync } from '../useSync';

const name = (note: Note) => head(note).title || untitled;

/** Both entry points show the exact group the store would remove. */
export function confirmPurge(ui: Ui, id: string, sync: CloudSync | null) {
  const snapshot = ui.store.getSnapshot();
  const ids = deletionGroup(snapshot, id);
  if (!ids.length) return;
  // What it says of the other devices is true only for the connection as it is now.
  const connected = !!sync && sync.view().status.state !== 'off';
  const path = pathLabel(snapshot, id, untitled);
  const names = ids.map((key) => name(snapshot.notes[key]));
  const count = plural(ids.length, 'заметка будет удалена', 'заметки будут удалены', 'заметок будут удалены');
  const excerpt = snapshot.notes[id].title.trim() && firstLine(snapshot.notes[id]);
  const message = [
    path ? `Из «${path}»` : 'Верхний уровень',
    `${ids.length} ${count} без возможности восстановления.`,
    names.map((title) => `• ${title}`).join('\n'),
    excerpt && `«${excerpt}»`,
    connected && (ids.length === 1 ? 'Эта заметка удалится' : 'Эти заметки удалятся') + ' и на других устройствах, подключённых к синхронизации.',
    'Заметки, удалённые отдельно, останутся в корзине.',
  ].filter(Boolean).join('\n\n');

  ui.open({
    type: 'confirm',
    title: 'Удалить навсегда?',
    message,
    confirmLabel: 'Удалить навсегда',
    destructive: true,
    onConfirm: () => ui.attempt(() => {
      const latest = ui.store.getSnapshot();
      const now = deletionGroup(latest, id);
      if (now.length !== ids.length || now.some((key, i) => key !== ids[i] ||
          latest.notes[key].deletedAt !== snapshot.notes[key].deletedAt ||
          latest.notes[key].updatedAt !== snapshot.notes[key].updatedAt)) {
        ui.toast('Корзина изменилась. Проверьте список ещё раз.');
        return;
      }
      // Connected or disconnected meanwhile: what the confirmation said of the other devices is not true
      // any more. Nothing is deleted; the person looks again and presses again.
      const connectedNow = !!sync && sync.view().status.state !== 'off';
      if (connectedNow !== connected) return ui.toast('Синхронизация изменилась. Проверьте ещё раз.');
      ui.store.purge(id);
    }, 'Не удалось удалить заметку'),
  });
}

export default function Trash() {
  const ui = useUi();
  const sync = useCloudSync();
  const { color, dark } = useTheme();
  const styles = useStyles();
  const dialogStyles = useDialogStyles();
  const [query, setQuery] = useState('');
  const snapshot = useSnapshot((s) => s);
  const { groups, deleted } = useMemo(() => ({
    groups: trashRoots(snapshot),
    deleted: Object.values(snapshot.notes).filter((n) => n.deletedAt !== null),
  }), [snapshot]);
  const shown = useMemo(() => {
    const q = fold(query.trim());
    if (!q) return groups;
    // Allow recovery of just a matching page, even if its parent was deleted with it.
    return deleted.filter((n) => fold(name(n)).includes(q) || n.blocks.some((b) => fold(b.text).includes(q)))
      .sort((a, b) => (b.deletedAt ?? 0) - (a.deletedAt ?? 0));
  }, [groups, deleted, query]);

  const restore = (item: Note) =>
    ui.attempt(() => {
      ui.store.restore(item.id);
      ui.toast(`«${name(item)}» восстановлена`, { label: 'Открыть', run: () => {
        ui.close();
        ui.selectNote(item.id);
      } });
    }, 'Не удалось восстановить заметку');

  return (
    <Dialog title="Корзина" width={520}>
      {(deleted.length > 1 || !!query) && (
        <TextInput
          value={query}
          onChangeText={setQuery}
          placeholder="Найти в корзине…"
          accessibilityLabel="Найти в корзине"
          placeholderTextColor={color.textFaint}
          keyboardAppearance={dark ? 'dark' : 'light'}
          style={dialogStyles.input}
        />
      )}
      <FlatList
        data={shown}
        keyExtractor={(i) => i.id}
        style={styles.list}
        keyboardShouldPersistTaps="handled"
        ListEmptyComponent={<Text style={dialogStyles.emptyText}>{deleted.length ? 'Ничего не найдено' : 'Корзина пуста'}</Text>}
        renderItem={({ item }) => {
          const from = pathLabel(snapshot, item.id, untitled) || 'Верхний уровень';
          const excerpt = item.title.trim() && firstLine(item);
          return (
            <Tap
              accessibilityRole="button"
              onPress={() => {
                ui.close();
                ui.selectNote(item.id);
              }}
              style={({ hovered, pressed }) => [dialogStyles.row, styles.row, (hovered || pressed) && { backgroundColor: color.hoverMain }]}
            >
              <PageIcon icon={item.icon} size={19} />
              <View style={styles.text}>
                <Text numberOfLines={1} style={dialogStyles.rowTitle}>{name(item)}</Text>
                <Text style={dialogStyles.rowMeta}>{from}</Text>
                {!!excerpt && <Text numberOfLines={1} style={[dialogStyles.rowMeta, styles.excerpt]}>{excerpt}</Text>}
                <Text style={dialogStyles.rowMeta}>{relativeTime(item.deletedAt ?? 0)}</Text>
              </View>
              <IconButton label="Восстановить" size={ui.compact ? 40 : 32} onPress={() => restore(item)}>
                <RotateCcw size={16} color={color.textMuted} strokeWidth={1.9} />
              </IconButton>
              <IconButton label="Удалить навсегда" size={ui.compact ? 40 : 32} hoverColor={color.dangerSoft} onPress={() => confirmPurge(ui, item.id, sync)}>
                <TrashIcon size={16} color={color.textMuted} strokeWidth={1.9} />
              </IconButton>
            </Tap>
          );
        }}
      />
      {!!deleted.length && (
        <Text style={dialogStyles.footerHint}>Вложенные заметки можно найти и восстановить отдельно.</Text>
      )}
    </Dialog>
  );
}

const useStyles = themed(({ color }) => StyleSheet.create({
  list: { flexGrow: 0, flexShrink: 1, paddingVertical: 4 },
  row: { paddingVertical: 8, paddingRight: 6 },
  text: { flex: 1, minWidth: 0, gap: 2 },
  excerpt: { color: color.textSoft },
}));
