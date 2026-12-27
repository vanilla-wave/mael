import { useLayoutEffect, useRef, useState } from 'react';
import { FlatList, StyleSheet, Text, View } from 'react-native';
import Settings from 'lucide-react-native/icons/settings';
import { children, type Note, type Store } from '../core';
import { Ellipsis, Plus } from '../icons';
import PageIcon from '../PageIcon';
import { useNavigationSnapshot, useUi } from './context';
import { BrandMark, Button, IconButton, Tap } from './primitives';
import { font, isWeb, metrics, themed, untitled, useTheme, web } from './theme';
import { head, plural } from './tree';

const positions = new WeakMap<Store, number>();
const rowHeight = 52 + StyleSheet.hairlineWidth;

/** The root is a view of the existing tree. It has no note id and cannot be deleted. */
export default function WorkspaceHome({ insetBottom }: { insetBottom: number }) {
  const ui = useUi();
  const styles = useStyles();
  const { color, text } = useTheme();
  const snapshot = useNavigationSnapshot();
  const roots = children(snapshot, null);
  const list = useRef<FlatList<Note>>(null);
  const [savedY] = useState(() => positions.get(ui.store) ?? 0);
  useLayoutEffect(() => {
    if (savedY) list.current?.scrollToOffset({ offset: savedY, animated: false });
    if (!isWeb) return;
    const element = list.current?.getScrollableNode() as HTMLElement | undefined;
    if (!element) return;
    const remember = () => positions.set(ui.store, element.scrollTop);
    element.addEventListener('scroll', remember, { passive: true });
    return () => element.removeEventListener('scroll', remember);
  }, [savedY, ui.store]);
  const settings = () => ui.open({ type: 'settings' });
  return (
    <FlatList
      ref={list}
      contentOffset={{ x: 0, y: savedY }}
      onScroll={isWeb ? undefined : event => positions.set(ui.store, event.nativeEvent.contentOffset.y)}
      scrollEventThrottle={48}
      data={roots}
      getItemLayout={(_, index) => ({ length: rowHeight, offset: rowHeight * index, index })}
      contentContainerStyle={[styles.container, { paddingHorizontal: ui.compact ? 20 : 48, paddingBottom: 64 + insetBottom }]}
      keyExtractor={item => item.id}
      ListHeaderComponent={
        <View style={[styles.header, { paddingTop: ui.compact ? 34 : 70 }]}>
          <BrandMark size={ui.compact ? 40 : 50} />
          <View style={styles.heading}>
            <Text style={[styles.title, {fontSize: ui.compact ? 31 : 40}]} accessibilityRole="header">{ui.workspaceName}</Text>
            <IconButton label="Изменить название и тему" size={38} onPress={settings}>
              <Settings size={19} color={color.textMuted} strokeWidth={1.7} />
            </IconButton>
          </View>
          <View style={styles.toolbar}>
            <Text style={text.label}>Страницы</Text>
            <Button label="Новая страница" icon={<Plus size={16} color={color.text} />} onPress={() => ui.createNote(null)} />
          </View>
        </View>
      }
      renderItem={({item}) => <RootPage note={item} childCount={children(snapshot,item.id).length} />}
      ListEmptyComponent={
        <View style={styles.empty}>
          <Text style={text.label}>Нет открытой заметки</Text>
          <Text style={text.small}>Создайте страницу или восстановите записи из архива.</Text>
          <Button label="Открыть архив" onPress={() => ui.open({type:'archive'})} />
        </View>
      }
    />
  );
}

function RootPage({note, childCount}: {note: Note; childCount: number}) {
  const { color, text } = useTheme();
  const styles = useStyles();
  const ui = useUi();
  const more = useRef<View>(null);
  const title = head(note).title || untitled;
  const open = () => {
    if (!more.current || ui.compact) return ui.noteMenu(note.id, null, 'row');
    more.current.measureInWindow((x,y,width,height) => ui.noteMenu(note.id,{x,y,width,height},'row'));
  };
  return (
    <View style={styles.row}>
      <Tap accessibilityRole="link" accessibilityLabel={title} onPress={() => ui.selectNote(note.id)}
        style={({ hovered, pressed }) => [styles.link, (hovered || pressed) && { backgroundColor: color.hoverMain }]}>
        <PageIcon icon={note.icon} size={22} />
        <Text numberOfLines={1} style={styles.name}>{title}</Text>
        {childCount > 0 &&
          <Text style={text.small}>{childCount}{!ui.compact && ' ' + plural(childCount,'вложенная','вложенные','вложенных')}</Text>}
      </Tap>
      <IconButton ref={more} size={40} label={'Действия со страницей «' + title + '»'} onPress={open}>
        <Ellipsis size={18} color={color.textMuted} />
      </IconButton>
    </View>
  );
}

const useStyles = themed(({color}) => StyleSheet.create({
  container: { alignSelf: 'center', width: '100%', maxWidth: metrics.column + 96 },
  header: { gap: 16 },
  heading: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  title: { fontFamily: font.bold, color: color.text, letterSpacing: -1, flex: 1, minWidth: 0, ...web({ overflowWrap: 'anywhere' }) },
  toolbar: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingBottom: 12, marginTop: 15, borderBottomColor: color.outline, borderBottomWidth: StyleSheet.hairlineWidth },
  row: { height: rowHeight, flexDirection: 'row', alignItems: 'center', borderBottomColor: color.hairline, borderBottomWidth: StyleSheet.hairlineWidth, paddingVertical: 3 },
  link: { flexDirection: 'row', flex: 1, alignItems: 'center', gap: 12, paddingHorizontal: 8, minHeight: 46, borderRadius: 7 },
  name: { fontFamily: font.medium, fontSize: 15, color: color.text, flex: 1, minWidth: 0 },
  empty: { paddingTop: 32, alignItems: 'center', gap: 14 },
}));
