import { useMemo, useRef, useState } from 'react';
import { FlatList, StyleSheet, Text, TextInput, View, type NativeSyntheticEvent, type TextInputKeyPressEventData } from 'react-native';
import { Search as SearchIcon, X } from '../../icons';
import type { Note } from '../../core';
import PageIcon from '../../PageIcon';
import { useUi } from '../context';
import { IconButton, Tap } from '../primitives';
import { color, isWeb, text, untitled, web } from '../theme';
import { pathLabel, recentNotes, snippet } from '../tree';
import { Dialog, dialogStyles } from './Dialog';

/** Ctrl/Cmd+K: finds notes by title and body text; with an empty query lists recent notes. */
export default function Search() {
  const ui = useUi();
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const list = useRef<FlatList<Note>>(null);
  const q = query.trim();

  const { results, failed } = useMemo(() => {
    try {
      const snapshot = ui.store.getSnapshot();
      return { results: q ? ui.store.search(q).slice(0, 50) : recentNotes(snapshot, 8), failed: false };
    } catch {
      return { results: [] as Note[], failed: true };
    }
  }, [ui.store, q]);

  const choose = (note: Note | undefined) => {
    if (!note) return;
    ui.close();
    ui.selectNote(note.id);
  };

  const onKeyPress = (e: NativeSyntheticEvent<TextInputKeyPressEventData>) => {
    const key = e.nativeEvent.key;
    if (key !== 'ArrowDown' && key !== 'ArrowUp') return;
    (e as unknown as { preventDefault?: () => void }).preventDefault?.();
    const next = Math.max(0, Math.min(results.length - 1, active + (key === 'ArrowDown' ? 1 : -1)));
    setActive(next);
    if (results.length) list.current?.scrollToIndex({ index: next, viewPosition: 0.5, animated: false });
  };

  const snapshot = ui.store.getSnapshot();

  return (
    <Dialog placement="top" width={620}>
      <View style={styles.inputRow}>
        <SearchIcon size={18} color={color.textMuted} strokeWidth={1.9} />
        <TextInput
          autoFocus
          value={query}
          onChangeText={(value) => {
            setQuery(value);
            setActive(0);
          }}
          onKeyPress={onKeyPress}
          onSubmitEditing={() => choose(results[active])}
          placeholder="Искать по заголовкам и тексту…"
          placeholderTextColor={color.textFaint}
          returnKeyType="go"
          autoCorrect={false}
          autoCapitalize="none"
          style={[dialogStyles.input, styles.input]}
          accessibilityLabel="Поиск"
        />
        {ui.compact && (
          <IconButton label="Закрыть поиск" size={44} onPress={ui.close}>
            <X size={18} color={color.textMuted} strokeWidth={2} />
          </IconButton>
        )}
      </View>
      {!!results.length && <Text style={styles.caption}>{q ? 'Результаты' : 'Недавние'}</Text>}
      <FlatList
        ref={list}
        data={results}
        keyExtractor={(n) => n.id}
        keyboardShouldPersistTaps="handled"
        style={styles.list}
        contentContainerStyle={{ paddingBottom: 6 }}
        onScrollToIndexFailed={() => undefined}
        ListEmptyComponent={
          <Text style={dialogStyles.emptyText}>
            {failed ? 'Поиск сейчас недоступен. Попробуйте ещё раз.' : q ? 'Ничего не найдено' : 'Заметок пока нет'}
          </Text>
        }
        renderItem={({ item, index }) => {
          const path = pathLabel(snapshot, item.id, untitled);
          const excerpt = q ? snippet(item, q) : '';
          return (
            <Tap
              accessibilityRole="button"
              onPress={() => choose(item)}
              onHoverIn={() => setActive(index)}
              style={({ pressed }) => [dialogStyles.row, styles.result, (index === active && isWeb) || pressed ? { backgroundColor: color.hoverMain } : null]}
            >
              <PageIcon icon={item.icon} size={20} />
              <View style={styles.resultText}>
                <Text numberOfLines={1} style={[dialogStyles.rowTitle, !item.title && { color: color.textMuted }]}>
                  {item.title || untitled}
                </Text>
                {!!path && <Text numberOfLines={1} style={dialogStyles.rowMeta}>{path}</Text>}
                {!!excerpt && <Text numberOfLines={1} style={[text.small, { color: color.textSoft }]}>{excerpt}</Text>}
              </View>
            </Tap>
          );
        }}
      />
      {isWeb && !ui.compact && <Text style={dialogStyles.footerHint}>↑ ↓ — выбрать · Enter — открыть · Esc — закрыть</Text>}
    </Dialog>
  );
}

const styles = StyleSheet.create({
  inputRow: {
    flexDirection: 'row', alignItems: 'center', paddingLeft: 16,
    borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: color.hairline,
  },
  input: { flex: 1, height: 52, fontSize: 16, borderBottomWidth: 0, paddingLeft: 10, ...web({ outlineStyle: 'none' }) },
  caption: { ...text.section, paddingHorizontal: 18, paddingTop: 12, paddingBottom: 4 },
  list: { flexGrow: 0, flexShrink: 1 },
  result: { paddingVertical: 7 },
  resultText: { flex: 1, minWidth: 0, gap: 1 },
});
