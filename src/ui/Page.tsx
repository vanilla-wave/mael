import { memo, useCallback, useLayoutEffect, useRef, useState } from 'react';
import { Image, Keyboard, Platform, ScrollView, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { ImagePlus, Sticker, Trash } from '../icons';
import { children, type Note, type Store } from '../core';
import Editor from '../editor';
import PageIcon from '../PageIcon';
import { covers } from '../art';
import ErrorBoundary from './ErrorBoundary';
import { useNavigationSnapshot, useSnapshot, useUi } from './context';
import { Button, Tap } from './primitives';
import { themed, useTheme, font, isWeb, metrics, untitled } from './theme';
import { head, pathLabel } from './tree';
import WorkspaceHome from './WorkspaceHome';
import { confirmPurge } from './overlays/Trash';
import { useCloudSync } from './useSync';

// Reading positions are session-only and independent for each open notebook.
const readingPositions = new WeakMap<Store, Map<string, number>>();

type Target = { noteId: string; id: string; start: number; end: number };
type Props = { target: Target | null; freshId: string | null; insetBottom: number };

/** The white canvas: the selected note, a trashed note notice, or the empty state. */
export default memo(function Page({ target, freshId, insetBottom }: Props) {
  const state = useSnapshot((s) => {
    const id = s.selectedId;
    if (!id || !Object.prototype.hasOwnProperty.call(s.notes, id)) return 'none';
    return s.notes[id].deletedAt === null ? `live:${id}` : `trash:${id}`;
  });
  const { store } = useUi();
  const id = state.slice(state.indexOf(':') + 1);
  if (state === 'none') return <WorkspaceHome insetBottom={insetBottom} />;
  if (state.startsWith('trash:')) return <Trashed id={id} />;
  return <Document key={store.editorKey(id)} target={target?.noteId === id ? target : null} id={id} autoFocus={freshId === id} insetBottom={insetBottom} />;
});

function Document({ id, autoFocus, insetBottom, target }: { target: Target | null; id: string; autoFocus: boolean; insetBottom: number }) {
  const styles = useStyles();
  const { color } = useTheme();
  const ui = useUi();
  const note = useSnapshot((s) => s.notes[id]);
  const { width, height } = useWindowDimensions();
  const onChange = useCallback(
    (patch: Partial<Pick<Note, 'title' | 'blocks'>>, base?: Pick<Note, 'title' | 'blocks'>) =>
      ui.attempt(() => ui.store.update(id, patch, base), 'Не удалось применить изменение'),
    [ui, id],
  );

  const [toolbar, setToolbar] = useState<React.ReactNode>(null);
  const scroll = useRef<ScrollView>(null);
  const [positions] = useState(() => {
    let map = readingPositions.get(ui.store);
    if (!map) readingPositions.set(ui.store, (map = new Map()));
    return map;
  });
  const key = ui.store.editorKey(id);
  const [savedY] = useState(() => target ? 0 : positions.get(key) ?? 0);
  useLayoutEffect(() => {
    if (savedY) scroll.current?.scrollTo({ y: savedY, animated: false });
    const element = isWeb ? scroll.current?.getScrollableNode() as HTMLElement | undefined : undefined;
    if (!element) return;
    // RN Web sends a trailing scroll event with a zero offset after unmount.
    // Capture the live element instead, before the incoming page changes layout.
    const remember = () => positions.set(key, element.scrollTop);
    element.addEventListener('scroll', remember, { passive: true });
    return () => element.removeEventListener('scroll', remember);
  }, [key, positions, savedY]);

  if (!note) return null;
  const compact = ui.compact;
  const hasCover = !!note.cover && Object.prototype.hasOwnProperty.call(covers, note.cover);
  const coverHeight = compact ? Math.round(Math.min(150, Math.max(100, width * 0.27))) : Math.round(Math.min(235, Math.max(160, height * 0.28)));
  const iconSize = compact ? 56 : metrics.icon;
  const gutter = compact ? 20 : width < 1000 ? 48 : 96;
  const top = hasCover
    ? note.icon ? -Math.round(iconSize * 0.56) : compact ? 22 : 44
    : note.icon ? (compact ? 16 : 72) : compact ? 20 : 88;

  const iconGap = note.icon ? (compact ? 14 : 18) : 0;
  // Only mount the gap after entering the title. It keeps the buttons reachable
  // while crossing the whitespace without turning it into a hover trigger.
  const titleActions = isWeb && !compact && (!note.icon || !hasCover) && (
    <View style={[styles.actionGap, { height: iconGap || 8 }]}>
      <View style={[styles.controls, !!note.icon && { left: iconSize + 20, paddingBottom: 4 }]}>
        {!note.icon && (
          <SoftButton label="Добавить иконку" onPress={() => ui.open({ type: 'icon', id })}>
            <Sticker size={15} color={color.textMuted} strokeWidth={1.8} />
          </SoftButton>
        )}
        {!hasCover && (
          <SoftButton label="Добавить обложку" onPress={() => ui.open({ type: 'cover', id })}>
            <ImagePlus size={15} color={color.textMuted} strokeWidth={1.8} />
          </SoftButton>
        )}
      </View>
    </View>
  );

  const content = (
    <ScrollView
      ref={scroll}
      contentOffset={{ x: 0, y: savedY }}
      onScroll={isWeb ? undefined : event => positions.set(key, event.nativeEvent.contentOffset.y)}
      scrollEventThrottle={48}
      style={styles.flex}
      contentContainerStyle={{ paddingBottom: 140 + insetBottom }}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'none'}
    >
      {hasCover && <Cover id={id} cover={note.cover} height={coverHeight} hoverable={!compact} />}
      <View style={{ paddingHorizontal: gutter }}>
        <View style={styles.column}>
          <View style={{ marginTop: hasCover && note.icon ? top : 0, paddingTop: hasCover && note.icon ? 0 : top }}>
            {!!note.icon && (
              <Tap
                accessibilityRole="button"
                accessibilityLabel="Сменить иконку"
                onPress={() => ui.open({ type: 'icon', id })}
                style={({ hovered: over }) => [styles.icon, { width: iconSize + 8, height: iconSize + 8 }, over && { backgroundColor: color.hoverMain }]}
              >
                <PageIcon icon={note.icon} size={iconSize} />
              </Tap>
            )}
          </View>
          <View style={{ marginTop: iconGap }}>
            <ErrorBoundary title="Не удалось показать заметку">
              <Editor reveal={target} note={note} onChange={onChange} compact={compact} autoFocus={autoFocus}
                titleActions={titleActions} onNativeToolbar={isWeb ? undefined : setToolbar} />
            </ErrorBoundary>
          </View>
          <ChildLinks id={id} />
        </View>
      </View>
    </ScrollView>
  );
  if (isWeb) return content;
  return (
    <>
      {content}
      {toolbar && (
        <View style={{ paddingBottom: Keyboard.isVisible() ? 0 : insetBottom }}>
          {toolbar}
        </View>
      )}
    </>
  );
}

const Cover = memo(function Cover({ id, cover, height, hoverable }: { id: string; cover: string; height: number; hoverable: boolean }) {
  const styles = useStyles();
  const ui = useUi();
  const [hovered, setHovered] = useState(false);
  return (
    <View
      style={[styles.cover, { height }]}
      onPointerEnter={hoverable ? () => setHovered(true) : undefined}
      onPointerMove={hoverable && !hovered ? () => setHovered(true) : undefined}
      onPointerLeave={hoverable ? () => setHovered(false) : undefined}
    >
      <Image source={covers[cover]} style={styles.coverImage} resizeMode="cover" accessibilityIgnoresInvertColors />
      {hovered && (
        <View style={styles.coverActions}>
          <CoverButton label="Сменить обложку" onPress={() => ui.open({ type: 'cover', id })} />
          <CoverButton
            label="Убрать"
            onPress={() => ui.attempt(() => ui.store.update(id, { cover: '' }), 'Не удалось убрать обложку')}
          />
        </View>
      )}
    </View>
  );
});

const ChildLinks = memo(function ChildLinks({ id }: { id: string }) {
  const styles = useStyles();
  const { color } = useTheme();
  const ui = useUi();
  const kids = children(useNavigationSnapshot(), id).map(head);
  if (!kids.length) return null;
  return (
    <View style={styles.children}>
      {kids.map((kid) => (
        <Tap
          key={kid.id}
          accessibilityRole="link"
          onPress={() => ui.selectNote(kid.id)}
          style={({ hovered, pressed }) => [styles.childLink, (hovered || pressed) && { backgroundColor: color.hoverMain }]}
        >
          <PageIcon icon={kid.icon} size={19} />
          <Text numberOfLines={1} style={[styles.childTitle, !kid.title && { color: color.textMuted }]}>
            {kid.title || untitled}
          </Text>
        </Tap>
      ))}
    </View>
  );
});

function SoftButton({ label, onPress, children: icon }: { label: string; onPress: () => void; children: React.ReactNode }) {
  const styles = useStyles();
  const { color } = useTheme();
  return (
    <Tap
      accessibilityRole="button"
      onPress={onPress}
      style={({ hovered }) => [styles.soft, hovered && { backgroundColor: color.hoverMain }]}
    >
      {icon}
      <Text style={styles.softText}>{label}</Text>
    </Tap>
  );
}

function CoverButton({ label, onPress }: { label: string; onPress: () => void }) {
  const styles = useStyles();
  const { color } = useTheme();
  return (
    <Tap
      accessibilityRole="button"
      onPress={onPress}
      style={({ hovered }) => [styles.coverButton, hovered && { backgroundColor: color.hoverMain }]}
    >
      <Text style={styles.coverButtonText}>{label}</Text>
    </Tap>
  );
}

function Trashed({ id }: { id: string }) {
  const styles = useStyles();
  const { color, text } = useTheme();
  const ui = useUi();
  const sync = useCloudSync();
  const note = useSnapshot(s => s.notes[id]);
  const path = useSnapshot(s => pathLabel(s, id, untitled));
  const title = note ? head(note).title : '';
  const purge = () => confirmPurge(ui, id, sync);
  return (
    <ScrollView contentContainerStyle={styles.notice}>
      <Trash size={28} color={color.textFaint} strokeWidth={1.6} />
      <Text style={styles.noticeTitle} numberOfLines={3}>«{title || untitled}» в корзине</Text>
      {!!path && <Text style={[text.small, styles.center]}>{path}</Text>}
      <Text selectable style={[text.body, styles.center]}>{note?.blocks.map(b => b.text).join('\n')}</Text>
      <Text style={[text.small, styles.center]}>Восстановите заметку, чтобы снова её редактировать.</Text>
      <View style={styles.noticeActions}>
        <Button kind="primary" label="Восстановить" onPress={() => ui.attempt(() => ui.store.restore(id), 'Не удалось восстановить заметку')} />
        <Button kind="ghost" label="Удалить навсегда" onPress={purge} />
      </View>
    </ScrollView>
  );
}

const useStyles = themed(({ color }) => StyleSheet.create({
  flex: { flex: 1 },
  column: { width: '100%', maxWidth: metrics.column, alignSelf: 'center' },
  icon: { marginLeft: -4, borderRadius: 8, alignItems: 'center', justifyContent: 'center' },
  actionGap: { position: 'absolute', left: 0, right: 0, bottom: '100%' },
  controls: { position: 'absolute', left: -6, right: 0, bottom: '100%', flexDirection: 'row', gap: 2 },
  soft: { flexDirection: 'row', alignItems: 'center', gap: 6, height: 28, paddingHorizontal: 8, borderRadius: 6 },
  softText: { fontFamily: font.regular, fontSize: 14, color: color.textMuted },
  cover: { width: '100%', overflow: 'hidden', backgroundColor: color.hoverMain },
  coverImage: { width: '100%', height: '100%' },
  coverActions: { position: 'absolute', right: 16, top: 12, flexDirection: 'row', gap: 1, borderRadius: 6, overflow: 'hidden' },
  coverButton: { height: 28, paddingHorizontal: 10, justifyContent: 'center', backgroundColor: color.coverChip },
  coverButtonText: { fontFamily: font.medium, fontSize: 12.5, color: color.textSoft },
  children: { marginTop: 28, gap: 1 },
  childLink: { flexDirection: 'row', alignItems: 'center', gap: 8, height: 34, paddingHorizontal: 4, marginHorizontal: -4, borderRadius: 6 },
  childTitle: {
    fontFamily: font.medium, fontSize: 15.5, color: color.text, flexShrink: 1,
    textDecorationLine: 'underline', textDecorationColor: color.outline,
  },
  notice: { flexGrow: 1, alignItems: 'center', justifyContent: 'center', padding: 32, gap: 8 },
  noticeTitle: { fontFamily: font.semibold, fontSize: 17, color: color.text, textAlign: 'center', marginTop: 6 },
  center: { textAlign: 'center' },
  noticeActions: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', alignItems: 'center', gap: 10, marginTop: 14 },
}));
