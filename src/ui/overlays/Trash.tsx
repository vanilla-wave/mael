import { useMemo, useState } from 'react';
import { FlatList, StyleSheet, Text, TextInput, View } from 'react-native';
import { RotateCcw, Trash as TrashIcon } from '../../icons';
import { ancestors } from '../../core';
import PageIcon from '../../PageIcon';
import { listEqual, useSnapshot, useUi } from '../context';
import { IconButton, Tap } from '../primitives';
import { color, untitled } from '../theme';
import { relativeTime, trashRoots } from '../tree';
import { Dialog, dialogStyles } from './Dialog';

type Item = { id: string; title: string; icon: string; deletedAt: number; from: string };

export default function Trash() {
  const ui = useUi();
  const [query, setQuery] = useState('');
  const items = useSnapshot(
    (s) =>
      trashRoots(s).map((n): Item => {
        const parent = ancestors(s, n.id).at(-1);
        return { id: n.id, title: n.title, icon: n.icon, deletedAt: n.deletedAt ?? 0, from: parent ? parent.title || untitled : '' };
      }),
    listEqual,
  );
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? items.filter((i) => (i.title || untitled).toLowerCase().includes(q)) : items;
  }, [items, query]);

  const purge = (item: Item) =>
    ui.open({
      type: 'confirm',
      title: 'Удалить навсегда?',
      message: `«${item.title || untitled}» и все вложенные заметки будут удалены без возможности восстановления.`,
      confirmLabel: 'Удалить навсегда',
      destructive: true,
      onConfirm: () => ui.attempt(() => ui.store.purge(item.id), 'Не удалось удалить заметку'),
    });

  const restore = (item: Item) =>
    ui.attempt(() => {
      ui.store.restore(item.id);
      ui.toast(`«${item.title || untitled}» восстановлена`, { label: 'Открыть', run: () => {
        ui.close();
        ui.selectNote(item.id);
      } });
    }, 'Не удалось восстановить заметку');

  return (
    <Dialog title="Корзина" width={520}>
      {(items.length > 6 || !!query) && (
        <TextInput
          value={query}
          onChangeText={setQuery}
          placeholder="Найти в корзине…"
          placeholderTextColor={color.textFaint}
          style={dialogStyles.input}
        />
      )}
      <FlatList
        data={shown}
        keyExtractor={(i) => i.id}
        style={styles.list}
        keyboardShouldPersistTaps="handled"
        ListEmptyComponent={<Text style={dialogStyles.emptyText}>{items.length ? 'Ничего не найдено' : 'Корзина пуста'}</Text>}
        renderItem={({ item }) => (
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
              <Text numberOfLines={1} style={[dialogStyles.rowTitle, !item.title && { color: color.textMuted }]}>
                {item.title || untitled}
              </Text>
              <Text numberOfLines={1} style={dialogStyles.rowMeta}>
                {relativeTime(item.deletedAt)}
                {item.from ? ` · из «${item.from}»` : ''}
              </Text>
            </View>
            <IconButton label="Восстановить" onPress={() => restore(item)}>
              <RotateCcw size={16} color={color.textMuted} strokeWidth={1.9} />
            </IconButton>
            <IconButton label="Удалить навсегда" hoverColor={color.dangerSoft} onPress={() => purge(item)}>
              <TrashIcon size={16} color={color.textMuted} strokeWidth={1.9} />
            </IconButton>
          </Tap>
        )}
      />
      {!!items.length && (
        <Text style={dialogStyles.footerHint}>Заметки восстанавливаются вместе со вложенными страницами.</Text>
      )}
    </Dialog>
  );
}

const styles = StyleSheet.create({
  list: { flexGrow: 0, flexShrink: 1, paddingVertical: 4 },
  row: { paddingVertical: 6, paddingRight: 6 },
  text: { flex: 1, minWidth: 0, gap: 1 },
});
