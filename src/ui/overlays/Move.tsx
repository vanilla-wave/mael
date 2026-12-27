import { useId, useMemo, useRef, useState } from 'react';
import { FlatList, StyleSheet, Text, TextInput, useWindowDimensions, View, type NativeSyntheticEvent, type TextInputKeyPressEventData } from 'react-native';
import { ArrowLeft, Check, ChevronRight, CornerDownRight, House } from '../../icons';
import { children } from '../../core';
import { firstLine, fold } from '../../core/search';
import PageIcon from '../../PageIcon';
import { useNavigationSnapshot, useUi } from '../context';
import { moveWithUndo } from '../drop';
import { IconButton, Tap } from '../primitives';
import { isWeb, themed, useTheme, untitled } from '../theme';
import { head, moveTargets, parentIdOf } from '../tree';
import { Dialog, useDialogStyles } from './Dialog';

type Target = { id: string | null; title: string; icon: string; depth: number };
const ROOT: Target = { id: null, title: 'Верхний уровень', icon: '', depth: 0 };
const END: Target = { id: null, title: 'В конец', icon: '', depth: 0 };

/** Choose a parent, then (if it has other pages) a position among its children. */
export default function Move({ id }: { id: string }) {
  const ui = useUi();
  const { color, text, dark } = useTheme();
  const dialogStyles = useDialogStyles();
  const styles = useStyles();
  const snapshot = useNavigationSnapshot();
  const { height } = useWindowDimensions();
  const short = height < 360;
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
    return q ? candidates.filter(t => fold(t.title || untitled).includes(q) ||
      (t === ROOT && fold(ui.workspaceName).includes(q))) : candidates;
  }, [destinations, q, id, parent, siblings, ui.workspaceName]);
  // An ordinal still disambiguates two empty, identically named siblings.
  const duplicates = useMemo(() => {
    const counts = new Map<string, number>();
    const index = new Map<string, number>();
    for (const item of targets) {
      if (item.id === null) continue;
      const key = fold(item.title || untitled);
      const n = (counts.get(key) ?? 0) + 1;
      counts.set(key, n);
      index.set(item.id, n);
    }
    return { counts, index };
  }, [targets]);
  const at = siblings.findIndex((n) => n.id === id);
  const currentBefore = at < 0 ? undefined : siblings[at + 1]?.id ?? null;
  const disabledAt = (index: number) => {
    const item = targets[index];
    if (!item) return true;
    return parent ? item.id === currentBefore
      : item.id === currentParent && children(snapshot, item.id).length === 1;
  };
  const enabledNear = (at: number, from = 0, to = targets.length - 1) => {
    if (!disabledAt(at)) return at;
    for (let d = 1; at + d <= to || at - d >= from; d++) {
      if (at + d <= to && !disabledAt(at + d)) return at + d;
      if (at - d >= from && !disabledAt(at - d)) return at - d;
    }
    return -1;
  };
  const selected = enabledNear(Math.min(active, targets.length - 1));
  const rowHeight = short ? 46 : q ? 56 : ui.compact ? 50 : 44;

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
    const direction = key === 'ArrowDown' ? 1 : -1;
    let next = selected + direction;
    if (selected < 0) next = 0;
    while (next >= 0 && next < targets.length && disabledAt(next)) next += direction;
    if (next < 0 || next >= targets.length) return;
    setActive(next);
    list.current?.scrollToIndex({ index: next, viewPosition: 0.5, animated: false });
  };

  const title = note && head(note).title || untitled;
  return (
    <Dialog placement={short ? 'top' : 'center'} title={parent ? `Место в «${parent.title || untitled}»` : `Переместить «${title}»`} width={480}>
      <View style={styles.inputRow}>
        {parent && (
          <IconButton label="Назад к выбору страницы" onPress={() => changeParent(null)}>
            <ArrowLeft size={16} color={color.textMuted} strokeWidth={2} />
          </IconButton>
        )}
        <TextInput
          ref={input}
          autoFocus={!ui.compact}
          keyboardAppearance={dark ? 'dark' : 'light'}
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
              const rowId = listId + '-' + selected;
              // A keyboard resize can clip the path for one frame. When
              // filtering leaves a single match, its visible title suffices.
              const checkTitle = q && targets.length === 1;
              const row = document.getElementById(checkTitle ? rowId + '-title' : rowId)?.getBoundingClientRect();
              if (!box || !row || !row.height || row.top < box.top - 1 || row.bottom > box.bottom + 1) {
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
          style={[dialogStyles.input, styles.input, short && { height: 38 }]}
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
        extraData={selected}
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
          if (last >= first) {
            const next = enabledNear(Math.max(first, Math.min(last, selected)), first, last);
            if (next >= 0 && next !== selected) {
              // Tab can put focus on a row. After wheel scrolling, Enter must
              // follow the visible selection instead of activating a hidden row.
              const listNode = document.getElementById(listId);
              if (listNode?.contains(document.activeElement) && document.activeElement !== listNode) {
                input.current?.focus();
              }
              setActive(next);
            }
          }
        } : undefined}
        getItemLayout={(_, index) => ({ index, length: rowHeight, offset: rowHeight * index })}
        ListEmptyComponent={<Text style={dialogStyles.emptyText}>Подходящих страниц нет</Text>}
        renderItem={({ item, index }) => {
          const current = !parent && item.id === currentParent;
          const disabled = disabledAt(index);
          const hasStep = !parent && children(snapshot, item.id).length > (current ? 1 : 0);
          const duplicate = item.id !== null && (duplicates.counts.get(fold(item.title || untitled)) ?? 0) > 1;
          const path: string[] = [];
          if (item === ROOT) path.push(ui.workspaceName);
          if (duplicate && item.id) {
            const excerpt = firstLine(snapshot.notes[item.id]);
            path.push('#' + duplicates.index.get(item.id) + (excerpt && excerpt !== item.title ? ' · ' + excerpt : ''));
          }
          if (!parent && (q || duplicate) && item.id !== null) {
            let next = parentIdOf(snapshot, item.id);
            while (next && path.length < 4) {
              path.push(head(snapshot.notes[next]).title || untitled);
              next = parentIdOf(snapshot, next);
            }
            if (next) path.push('…');
            if (!path.length) path.push(ui.workspaceName);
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
                <Text nativeID={listId + '-' + index + '-title'} numberOfLines={1} style={dialogStyles.rowTitle}>
                  {item.title || untitled}
                </Text>
                {!!path.length && <Text numberOfLines={1} style={dialogStyles.rowMeta}>{path.join('  ‹  ')}</Text>}
              </View>
              {disabled && <Text style={dialogStyles.rowMeta}>сейчас здесь</Text>}
              {current && !disabled && <Check size={15} color={color.brand} strokeWidth={2.2} />}
              {hasStep && <ChevronRight size={16} color={color.textMuted} accessibilityLabel="Выбрать место" />}
              {!parent && !disabled && !hasStep && selected === index && (
                <Text style={[dialogStyles.rowMeta, { color: color.brand }]}>Сюда</Text>
              )}
            </Tap>
          );
        }}
      />
    </Dialog>
  );
}

const useStyles = themed(({ color }) => StyleSheet.create({
  list: { flexGrow: 0, flexShrink: 1, paddingVertical: 4 },
  inputRow: {
    flexDirection: 'row', alignItems: 'center', paddingHorizontal: 10,
    borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: color.hairline,
  },
  input: { flex: 1, minWidth: 0, paddingHorizontal: 6, borderBottomWidth: 0 },
  label: { flex: 1, minWidth: 0 },
}));
