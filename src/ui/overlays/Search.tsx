import { useId, useMemo, useRef, useState } from 'react';
import { FlatList, StyleSheet, Text, TextInput, View, useWindowDimensions, type NativeSyntheticEvent, type TextInputKeyPressEventData } from 'react-native';
import { Search as SearchIcon, X } from '../../icons';
import { parentOf, type Note, type Snapshot } from '../../core';
import { bodyHit, firstLine, fold, shorterQuery } from '../../core/search';
import PageIcon from '../../PageIcon';
import { useSnapshot, useUi } from '../context';
import { IconButton, Tap } from '../primitives';
import { isWeb, themed, untitled, useTheme, web } from '../theme';
import { head, isLive } from '../tree';
import { Dialog, useDialogStyles } from './Dialog';

// React Native's role union omits the web-only listbox role.
const listbox: Record<string, string> = isWeb ? { role: 'listbox', 'aria-label': 'Результаты поиска' } : {};
const normalized = (s: string) => fold(s.trim()).replace(/\s+/g, ' ');

// The nearest parent disambiguates identical titles. Keep it visible even on very narrow screens.
function contextPath(snapshot: Snapshot, note: Note) {
  const names: string[] = [];
  let id = parentOf(snapshot, note.id);
  while (id && names.length < 3) {
    names.push(head(snapshot.notes[id]).title || untitled);
    id = parentOf(snapshot, id);
  }
  return names.join('  ‹  ') + (id ? '  ‹  …' : '');
}

/** Ctrl/Cmd+K opens a virtualized list of hits, or previously opened pages. */
export default function Search() {
  const ui = useUi();
  const { color, text, dark } = useTheme();
  const styles = useStyles();
  const dialogStyles = useDialogStyles();
  const snapshot = useSnapshot((s) => s);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const input = useRef<TextInput>(null);
  const list = useRef<FlatList<Note>>(null);
  const listId = useId();
  const { height } = useWindowDimensions();
  const short = height < 420;
  const q = normalized(query);

  const { results, failed, suggestion, rowHeight } = useMemo(() => {
    try {
      const results = q
        ? ui.store.search(q)
        : ui.recentIds().filter((id) => isLive(snapshot, id)).map((id) => snapshot.notes[id]);
      const shorter = q && !results.length ? shorterQuery(q) : '';
      // Most hits only need two lines. Reserve a third only when both an
      // ancestor and a matching paragraph can appear under a title.
      const rowHeight = q && results.some(n => parentOf(snapshot, n.id) && !fold(n.title).includes(q)) ? 64 : 48;
      return { results, rowHeight, failed: false, suggestion: shorter && ui.store.search(shorter).length ? shorter : '' };
    } catch {
      return { results: [] as Note[], rowHeight: 48, failed: true, suggestion: '' };
    }
  }, [ui, q, snapshot]);

  // Keep cursor navigation cheap on long notes. A changed note gets a new
  // object identity, so it cannot reuse an excerpt from an older version.
  const hitFor = useMemo(() => {
    const hits = new WeakMap<Note, ReturnType<typeof bodyHit>>();
    return (note: Note) => {
      if (!q) return undefined;
      if (!hits.has(note)) hits.set(note, bodyHit(note, q));
      return hits.get(note);
    };
  }, [q]);

  const selected = Math.min(active, results.length - 1);
  const choose = (note: Note | undefined) => {
    if (!note) return;
    const hit = hitFor(note);
    ui.close();
    ui.selectNote(note.id, hit && { blockId: hit.blockId, start: hit.start, end: hit.end });
  };

  const change = (value: string) => {
    setQuery(value);
    if (normalized(value) === q) return;
    setActive(0);
    list.current?.scrollToOffset({ offset: 0, animated: false });
  };

  const onKeyPress = (event: NativeSyntheticEvent<TextInputKeyPressEventData>) => {
    const key = event.nativeEvent.key;
    if (!results.length || (key !== 'ArrowDown' && key !== 'ArrowUp')) return;
    (event as unknown as { preventDefault?: () => void }).preventDefault?.();
    const next = Math.max(0, Math.min(results.length - 1, selected + (key === 'ArrowDown' ? 1 : -1)));
    setActive(next);
    list.current?.scrollToIndex({ index: next, viewPosition: 0.5, animated: false });
  };

  return (
    <Dialog titleLabel="Поиск заметок" placement="top" width={620}>
      <View style={styles.inputRow}>
        <SearchIcon size={18} color={color.textMuted} strokeWidth={1.9} />
        <TextInput
          ref={input}
          autoFocus
          value={query}
          onChangeText={change}
          onKeyPress={onKeyPress}
          onSubmitEditing={() => choose(results[selected])}
          blurOnSubmit={false}
          submitBehavior="submit"
          placeholder="Искать по заголовкам и тексту…"
          placeholderTextColor={color.textMuted}
          keyboardAppearance={dark ? 'dark' : 'light'}
          returnKeyType="go"
          autoCorrect={false}
          autoCapitalize="none"
          style={[dialogStyles.input, styles.input, short && { height: 44 }]}
          accessibilityLabel="Поиск"
          {...(isWeb && {
            'aria-controls': listId,
            'aria-activedescendant': selected >= 0 ? listId + '-' + selected : undefined,
          })}
        />
        {short && !!results.length && <Text style={text.small}>{results.length}</Text>}
        <IconButton label="Закрыть поиск" size={44} onPress={ui.close}>
          <X size={18} color={color.textMuted} strokeWidth={2} />
        </IconButton>
      </View>
      {!short && !!results.length && (
        <Text accessibilityLiveRegion="polite" style={styles.caption}>{q ? `Результаты · ${results.length}` : 'Недавние'}</Text>
      )}
      <FlatList
        {...listbox}
        nativeID={listId}
        ref={list}
        data={results}
        extraData={selected}
        keyExtractor={(n) => n.id}
        keyboardShouldPersistTaps="handled"
        scrollEventThrottle={16}
        onLayout={() => {
          if (selected > 0) list.current?.scrollToIndex({ index: selected, viewPosition: 0.5, animated: false });
        }}
        onScroll={isWeb ? ({ nativeEvent: { contentOffset, layoutMeasurement } }) => {
          // Wheel and trackpad scrolling can hide the previous selection.
          // Keep Enter tied to an entire row in the current viewport.
          const first = Math.max(0, Math.ceil(contentOffset.y / rowHeight));
          const last = Math.min(results.length - 1, Math.floor((contentOffset.y + layoutMeasurement.height) / rowHeight) - 1);
          if (last >= first) setActive((old) => Math.max(first, Math.min(last, old)));
        } : undefined}
        style={styles.list}
        contentContainerStyle={{ paddingBottom: 6 }}
        getItemLayout={isWeb ? (_, i) => ({ length: rowHeight, offset: i * rowHeight, index: i }) : undefined}
        onScrollToIndexFailed={({ index, averageItemLength }) => list.current?.scrollToOffset({ offset: index * averageItemLength, animated: false })}
        ListEmptyComponent={
          <View style={styles.empty}>
            <Text style={text.small}>
              {failed ? 'Поиск сейчас недоступен. Попробуйте ещё раз.' : q ? 'Ничего не найдено' : 'Заметок пока нет'}
            </Text>
            {!!suggestion && (
              <Tap accessibilityRole="button" onPress={() => { change(suggestion); input.current?.focus(); }} style={styles.suggest}>
                <Text style={[text.label, { color: color.brand }]}>Искать «{suggestion}»</Text>
              </Tap>
            )}
          </View>
        }
        renderItem={({ item, index }) => {
          const path = contextPath(snapshot, item);
          const preview = firstLine(item);
          const title = item.title.trim() || preview || untitled;
          const excerpt = hitFor(item)?.excerpt || (!path && preview);
          const current = index === selected;
          return (
            <Tap
              nativeID={listId + '-' + index}
              role={isWeb ? 'option' : 'button'}
              aria-selected={current}
              tabIndex={isWeb ? -1 : undefined}
              onPress={() => choose(item)}
              // A row can move under a stationary mouse when the list scrolls.
              // Never let that synthetic hover supersede a keyboard selection.
              onPointerMove={isWeb ? (e) => { if (e.nativeEvent.pointerType === 'mouse') setActive(index); } : undefined}
              style={({ pressed }) => [
                dialogStyles.row, styles.result, isWeb && { height: rowHeight }, ((current && isWeb) || pressed) && styles.active,
              ]}
            >
              <PageIcon icon={item.icon} size={20} />
              <View style={styles.resultText}>
                <Text numberOfLines={1} style={[dialogStyles.rowTitle, styles.title]}>{title}</Text>
                {!!path && <Text numberOfLines={1} style={[dialogStyles.rowMeta, styles.meta]}>{path}</Text>}
                {!!excerpt && excerpt !== title && <Text numberOfLines={1} style={[text.small, styles.meta]}>{excerpt}</Text>}
              </View>
            </Tap>
          );
        }}
      />
      {isWeb && !ui.compact && !short && <Text style={dialogStyles.footerHint}>↑ ↓ — выбрать · Enter — открыть · Esc — закрыть</Text>}
    </Dialog>
  );
}

const useStyles = themed(({ color, text }) => StyleSheet.create({
  inputRow: {
    flexDirection: 'row', alignItems: 'center', paddingLeft: 16,
    borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: color.hairline,
  },
  input: { flex: 1, minWidth: 0, height: 52, fontSize: 16, borderBottomWidth: 0, paddingLeft: 10, ...web({ outlineStyle: 'none' }) },
  caption: { ...text.section, paddingHorizontal: 18, paddingTop: 12, paddingBottom: 4 },
  list: { flexGrow: 0, flexShrink: 1 },
  result: { minHeight: 48, paddingVertical: 5, borderLeftWidth: 3, borderLeftColor: 'transparent' },
  active: { backgroundColor: color.selected, borderLeftColor: color.brand },
  resultText: { flex: 1, minWidth: 0, gap: 1 },
  title: { lineHeight: 18 },
  meta: { lineHeight: 16, color: color.textSoft },
  empty: { alignItems: 'center', paddingVertical: 18 },
  suggest: { padding: 12 },
}));
