import { useMemo, useState } from 'react';
import { FlatList, StyleSheet, Text, TextInput, View } from 'react-native';
import { ArrowLeft, Check, CornerDownRight, House } from '../../icons';
import { children, isWithin } from '../../core';
import PageIcon from '../../PageIcon';
import { useUi } from '../context';
import { IconButton, Tap } from '../primitives';
import { color, font, untitled } from '../theme';
import { isLive, moveTargets, parentIdOf, revealNote, type NoteHead } from '../tree';
import { Dialog, dialogStyles } from './Dialog';

type Target = { id: string | null; title: string; icon: string; depth: number };
const ROOT: Target = { id: null, title: 'Верхний уровень', icon: '', depth: 0 };

/** Two steps: choose a new parent (never the note itself or its subtree), then a place among its pages. */
export default function Move({ id }: { id: string }) {
  const ui = useUi();
  const snapshot = ui.store.getSnapshot();
  const note = snapshot.notes[id];
  const currentParent = note ? parentIdOf(snapshot, id) : null;
  const [query, setQuery] = useState('');
  const [parent, setParent] = useState<Target | null>(null);

  const allTargets = useMemo(() => moveTargets(snapshot, id), [snapshot, id]);
  const targets = useMemo<Target[]>(() => {
    const q = query.trim().toLowerCase();
    if (!q) return [ROOT, ...allTargets];
    return allTargets.filter((t) => (t.title || untitled).toLowerCase().includes(q)).map((t) => ({ ...t, depth: 0 }));
  }, [allTargets, query]);

  if (!note) return null;
  const name = note.title || untitled;

  const move = (parentId: string | null, beforeId?: string) => {
    ui.close();
    const latest = ui.store.getSnapshot();
    if (!isLive(latest, id) || (parentId !== null && !isLive(latest, parentId))) {
      ui.toast('Не удалось переместить заметку');
      return;
    }
    if (parentId !== null && isWithin(latest, parentId, id)) {
      ui.toast('Нельзя переместить заметку внутрь самой себя');
      return;
    }
    ui.attempt(() => {
      ui.store.move(id, parentId, beforeId);
      revealNote(ui.store, id);
      ui.toast('Заметка перемещена');
    }, 'Не удалось переместить заметку');
  };

  const pick = (target: Target) => {
    const siblings = children(snapshot, target.id).filter((n) => n.id !== id);
    if (!siblings.length) return move(target.id);
    setParent(target);
  };

  if (parent) {
    const siblings = children(snapshot, parent.id).filter((n) => n.id !== id);
    const all = children(snapshot, parent.id);
    const at = all.findIndex((n) => n.id === id);
    const currentBefore = at >= 0 ? all[at + 1]?.id : null;
    const places: { key: string; before?: string; label: string; head?: NoteHead }[] = [
      ...siblings.map((n) => ({ key: 'before:' + n.id, before: n.id, label: 'Перед', head: { id: n.id, title: n.title, icon: n.icon } })),
      { key: 'end', label: 'В конец' },
    ];
    return (
      <Dialog title={`Место в «${parent.title || untitled}»`} width={460}>
        <View style={styles.stepBar}>
          <IconButton label="Назад к выбору страницы" onPress={() => setParent(null)}>
            <ArrowLeft size={16} color={color.textMuted} strokeWidth={2} />
          </IconButton>
          <Text style={styles.stepText} numberOfLines={1}>Куда поставить «{name}»</Text>
        </View>
        <FlatList
          data={places}
          keyExtractor={(p) => p.key}
          style={styles.list}
          renderItem={({ item }) => (
            <Tap
              accessibilityRole="button"
              onPress={() => move(parent.id, item.before)}
              style={({ hovered, pressed }) => [dialogStyles.row, (hovered || pressed) && { backgroundColor: color.hoverMain }]}
            >
              <CornerDownRight size={15} color={color.textFaint} strokeWidth={1.8} />
              <Text style={styles.placeLabel}>{item.label}</Text>
              {item.head && <PageIcon icon={item.head.icon} size={17} />}
              {item.head && (
                <Text numberOfLines={1} style={dialogStyles.rowTitle}>{item.head.title || untitled}</Text>
              )}
              <View style={{ flex: 1 }} />
              {item.before === currentBefore && <Text style={dialogStyles.rowMeta}>сейчас здесь</Text>}
            </Tap>
          )}
        />
      </Dialog>
    );
  }

  return (
    <Dialog title={`Переместить «${name}»`} width={460}>
      <TextInput
        autoFocus={!ui.compact}
        value={query}
        onChangeText={setQuery}
        placeholder="Найти страницу…"
        placeholderTextColor={color.textFaint}
        style={dialogStyles.input}
        autoCorrect={false}
      />
      <FlatList
        data={targets}
        keyExtractor={(t) => t.id === null ? 'root' : 'note:' + t.id}
        style={styles.list}
        keyboardShouldPersistTaps="handled"
        initialNumToRender={30}
        ListEmptyComponent={<Text style={dialogStyles.emptyText}>Подходящих страниц нет</Text>}
        renderItem={({ item }) => (
          <Tap
            accessibilityRole="button"
            onPress={() => pick(item)}
            style={({ hovered, pressed }) => [
              dialogStyles.row,
              { paddingLeft: 12 + Math.min(8, item.depth) * 16, minHeight: 34 },
              (hovered || pressed) && { backgroundColor: color.hoverMain },
            ]}
          >
            {item.id === null ? <House size={17} color={color.textMuted} strokeWidth={1.8} /> : <PageIcon icon={item.icon} size={17} />}
            <Text numberOfLines={1} style={[dialogStyles.rowTitle, { flex: 1 }, item.id !== null && !item.title && { color: color.textMuted }]}>
              {item.title || untitled}
            </Text>
            {item.id === currentParent && <Check size={15} color={color.brand} strokeWidth={2.2} />}
          </Tap>
        )}
      />
    </Dialog>
  );
}

const styles = StyleSheet.create({
  list: { flexGrow: 0, flexShrink: 1, paddingVertical: 4 },
  stepBar: {
    flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 10, paddingBottom: 6,
    borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: color.hairline,
  },
  stepText: { flex: 1, fontFamily: font.regular, fontSize: 13, color: color.textMuted },
  placeLabel: { fontFamily: font.regular, fontSize: 14, color: color.textMuted },
});
