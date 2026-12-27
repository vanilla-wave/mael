import { useId, useMemo, useRef, useState } from 'react';
import { FlatList, StyleSheet, Text, TextInput, View, type NativeSyntheticEvent, type TextInputKeyPressEventData } from 'react-native';
import { ArrowLeft, Check, CornerDownRight, House } from '../../icons';
import { children } from '../../core';
import { fold } from '../../core/search';
import PageIcon from '../../PageIcon';
import { useNavigationSnapshot, useUi } from '../context';
import { moveWithUndo } from '../drop';
import { IconButton, Tap } from '../primitives';
import { color, isWeb, text, untitled } from '../theme';
import { head, moveTargets, parentIdOf } from '../tree';
import { Dialog, dialogStyles } from './Dialog';

type Target = { id: string | null; title: string; icon: string; depth: number };
const ROOT: Target = { id: null, title: 'Верхний уровень', icon: '', depth: 0 };
const END: Target = { id: null, title: 'В конец', icon: '', depth: 0 };

/** Choose a parent, then (if it has other pages) a position among its children. */
export default function Move({ id }: { id: string }) {
  const ui = useUi();
  const snapshot = useNavigationSnapshot();
  const note = snapshot.notes[id];
  const currentParent = parentIdOf(snapshot, id);
  const [query, setQuery] = useState('');
  const [positionQuery, setPositionQuery] = useState('');
  const [parent, setParent] = useState<Target | null>(null);
  const [active, setActive] = useState(0);
  const input = useRef<TextInput>(null);
  const list = useRef<FlatList<Target>>(null);
  const listId = useId();
  const filter = parent ? positionQuery : query;
  const q = fold(filter.trim());

  const destinations = useMemo(() => [ROOT, ...moveTargets(snapshot, id)], [snapshot, id]);
  const siblings = parent ? children(snapshot, parent.id) : [];
  const targets = useMemo(() => {
    const candidates = parent
      ? [...siblings.filter((n) => n.id !== id).map((n) => ({ ...head(n), depth: 0 })), END]
      : destinations;
    return q ? candidates.filter((t) => fold(t.title || untitled).includes(q)) : candidates;
  }, [destinations, q, id, parent, siblings]);
  const selected = Math.min(active, targets.length - 1);
  const at = siblings.findIndex((n) => n.id === id);
  const currentBefore = at < 0 ? undefined : siblings[at + 1]?.id ?? null;
  const rowHeight = !parent && q ? 56 : ui.compact ? 48 : 40;

  const reset = () => {
    setActive(0);
    list.current?.scrollToOffset({ offset: 0, animated: false });
  };

  const changeParent = (next: Target | null) => {
    setParent(next);
    setPositionQuery('');
    reset();
    if (!ui.compact) input.current?.focus();
  };

  const pick = (item: Target | undefined) => {
    if (!item) return;
    if (parent) {
      if (item.id === currentBefore) return;
      ui.close();
      moveWithUndo(ui, id, { parentId: parent.id, beforeId: item.id ?? undefined });
      return;
    }
    if (children(snapshot, item.id).some((n) => n.id !== id)) return changeParent(item);
    if (item.id === currentParent) return;
    ui.close();
    moveWithUndo(ui, id, { parentId: item.id });
  };

  const onKeyPress = (event: NativeSyntheticEvent<TextInputKeyPressEventData>) => {
    const key = event.nativeEvent.key;
    if (!targets.length || (key !== 'ArrowDown' && key !== 'ArrowUp')) return;
    event.preventDefault();
    const next = Math.max(0, Math.min(targets.length - 1, selected + (key === 'ArrowDown' ? 1 : -1)));
    setActive(next);
    list.current?.scrollToIndex({ index: next, viewPosition: 0.5, animated: false });
  };

  const title = note && head(note).title || untitled;
  return (
    <Dialog title={parent ? `Место в «${parent.title || untitled}»` : `Переместить «${title}»`} width={480}>
      <View style={styles.inputRow}>
        {parent && (
          <IconButton label="Назад к выбору страницы" onPress={() => changeParent(null)}>
            <ArrowLeft size={16} color={color.textMuted} strokeWidth={2} />
          </IconButton>
        )}
        <TextInput
          ref={input}
          autoFocus={!ui.compact}
          value={filter}
          onChangeText={(value) => {
            if (parent) setPositionQuery(value);
            else setQuery(value);
            reset();
          }}
          onKeyPress={onKeyPress}
          onSubmitEditing={() => {
            // A wheel event can arrive immediately before Enter, even before
            // the virtualized list has reported its new visible rows.
            if (isWeb && selected >= 0) {
              const box = document.getElementById(listId)?.getBoundingClientRect();
              const row = document.getElementById(listId + '-' + selected)?.getBoundingClientRect();
              if (!box || !row || row.top < box.top - 1 || row.bottom > box.bottom + 1) {
                list.current?.scrollToIndex({ index: selected, viewPosition: 0.5, animated: false });
                return;
              }
            }
            pick(targets[selected]);
          }}
          blurOnSubmit={false}
          submitBehavior="submit"
          placeholder={parent ? 'Перед какой заметкой поставить…' : 'Найти страницу…'}
          accessibilityLabel={parent ? 'Выбрать позицию' : 'Найти страницу'}
          placeholderTextColor={color.textMuted}
          style={[dialogStyles.input, styles.input]}
          autoCorrect={false}
          {...(isWeb && {
            'aria-controls': listId,
            'aria-activedescendant': selected >= 0 ? listId + '-' + selected : undefined,
          })}
        />
      </View>
      <FlatList
        nativeID={listId}
        ref={list}
        data={targets}
        keyExtractor={(t) => (parent ? 'place:' : 'target:') + (t.id === null ? 'root' : 'note:' + t.id)}
        style={styles.list}
        keyboardShouldPersistTaps="handled"
        initialNumToRender={24}
        scrollEventThrottle={16}
        onScroll={isWeb ? ({ nativeEvent: { contentOffset, layoutMeasurement } }) => {
          const top = contentOffset.y - 4;
          const first = Math.max(0, Math.ceil(top / rowHeight));
          const last = Math.min(targets.length - 1, Math.floor((top + layoutMeasurement.height) / rowHeight) - 1);
          if (last >= first) setActive(old => Math.max(first, Math.min(last, old)));
        } : undefined}
        getItemLayout={(_, index) => ({ index, length: rowHeight, offset: rowHeight * index })}
        ListEmptyComponent={<Text style={dialogStyles.emptyText}>Подходящих страниц нет</Text>}
        renderItem={({ item, index }) => {
          const current = !parent && item.id === currentParent;
          const disabled = parent ? item.id === currentBefore : current && children(snapshot, item.id).length === 1;
          const path: string[] = [];
          if (!parent && q && item.id !== null) {
            let next = parentIdOf(snapshot, item.id);
            while (next && path.length < 4) {
              path.push(head(snapshot.notes[next]).title || untitled);
              next = parentIdOf(snapshot, next);
            }
            if (next) path.push('…');
            if (!path.length) path.push(ROOT.title);
          }
          return (
            <Tap
              nativeID={listId + '-' + index}
              accessibilityRole="button"
              disabled={disabled}
              onFocus={() => setActive(index)}
              onPress={() => pick(item)}
              style={({ hovered, pressed }) => [
                dialogStyles.row,
                { height: rowHeight, paddingLeft: 12 + (q ? 0 : Math.min(8, item.depth) * 12) },
                (hovered || pressed) && { backgroundColor: color.hoverMain },
                isWeb && selected === index && { backgroundColor: color.selected },
                disabled && { opacity: 0.65 },
              ]}
            >
              {parent && <CornerDownRight size={15} color={color.textMuted} strokeWidth={1.8} />}
              {parent && item.id !== null && <Text style={text.body}>Перед</Text>}
              {item.id !== null
                ? <PageIcon icon={item.icon} size={17} />
                : !parent && <House size={17} color={color.textMuted} strokeWidth={1.8} />}
              <View style={styles.label}>
                <Text numberOfLines={1} style={dialogStyles.rowTitle}>{item.title || untitled}</Text>
                {!!path.length && <Text numberOfLines={1} style={dialogStyles.rowMeta}>{path.join('  ‹  ')}</Text>}
              </View>
              {disabled && <Text style={dialogStyles.rowMeta}>сейчас здесь</Text>}
              {current && <Check size={15} color={color.brand} strokeWidth={2.2} />}
            </Tap>
          );
        }}
      />
    </Dialog>
  );
}

const styles = StyleSheet.create({
  list: { flexGrow: 0, flexShrink: 1, paddingVertical: 4 },
  inputRow: {
    flexDirection: 'row', alignItems: 'center', paddingHorizontal: 10,
    borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: color.hairline,
  },
  input: { flex: 1, minWidth: 0, paddingHorizontal: 6, borderBottomWidth: 0 },
  label: { flex: 1, minWidth: 0 },
});
