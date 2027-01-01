import { useOffline } from './useOffline';
import { SyncSign } from './SyncSign';
import { Fragment, memo, useMemo, useRef } from 'react';
import { StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { Check, House, ChevronLeft, ChevronRight, CloudOff, Ellipsis, LoaderCircle, Menu, PanelLeft, Star } from '../icons';
import { ancestors } from '../core';
import PageIcon from '../PageIcon';
import { useNavigationSnapshot, useSaveStatus, useUi } from './context';
import { IconButton, Tap } from './primitives';
import { themed, useTheme, font, metrics, untitled, web } from './theme';
import { head, isLive, type NoteHead } from './tree';

type Props = {
  sidebarHidden: boolean;
  onShowSidebar: () => void;
  canBack: boolean;
  canForward: boolean;
  onBack: () => void;
  onForward: () => void;
  insetTop: number;
};

const NONE: NoteHead[] = [];

export default memo(function TopBar({ sidebarHidden, onShowSidebar, canBack, canForward, onBack, onForward, insetTop }: Props) {
  const styles = useStyles();
  const { color } = useTheme();
  const ui = useUi();
  const s = useNavigationSnapshot();
  const { width } = useWindowDimensions();
  const narrow = !ui.compact && width - (sidebarHidden ? 0 : metrics.sidebar) < 730;
  const crumbs = useMemo(() => {
    const id = s.selectedId;
    return isLive(s, id) ? [...ancestors(s, id), s.notes[id]].map(head) : NONE;
  }, [s]);
  const favorite = isLive(s, s.selectedId) && s.notes[s.selectedId].favorite;
  const more = useRef<View>(null);
  const current = crumbs.at(-1);

  const openMenu = () => {
    if (!current) return;
    if (ui.compact || !more.current) return ui.noteMenu(current.id, null, 'page');
    more.current.measureInWindow((x, y, width, height) => ui.noteMenu(current.id, { x, y, width, height }, 'page'));
  };

  const root = () => ui.selectNote(null);
  const showPath = () => ui.open({
    type: 'menu', anchor: null,
    items: [{ label: ui.workspaceName, icon: House, run: root }, ...crumbs.map((crumb, index) => ({
      label: (index + 1) + '. ' + (crumb.title || untitled),
      run: () => ui.selectNote(crumb.id),
    }))],
  });
  const visible = ui.compact ? crumbs.slice(-1)
    : narrow && crumbs.length > 2 ? [null, ...crumbs.slice(-2)]
    : crumbs.length > 4 ? [crumbs[0], null, ...crumbs.slice(-2)] : crumbs;

  return (
    <View style={[styles.bar, { paddingTop: insetTop, height: metrics.topBar + insetTop }]}>
      {sidebarHidden && (
        <IconButton label="Показать боковую панель" onPress={onShowSidebar}>
          {ui.compact ? (
            <Menu size={19} color={color.textSoft} strokeWidth={1.9} />
          ) : (
            <PanelLeft size={18} color={color.textMuted} strokeWidth={1.8} />
          )}
        </IconButton>
      )}
      <IconButton label="Назад" disabled={!canBack} onPress={onBack}>
        <ChevronLeft size={19} color={color.textMuted} strokeWidth={1.9} />
      </IconButton>
      {!ui.compact && (
        <IconButton label="Вперёд" disabled={!canForward} onPress={onForward}>
          <ChevronRight size={19} color={color.textMuted} strokeWidth={1.9} />
        </IconButton>
      )}

      <View style={styles.crumbs}>
        {(!ui.compact || !current) && (
          <Tap accessibilityRole="link" accessibilityLabel={'Пространство «' + ui.workspaceName + '»'}
            onPress={root} style={({hovered}) => [styles.crumb, styles.rootCrumb, hovered && { backgroundColor: color.hoverMain }]}>
            <House size={15} color={color.textMuted} strokeWidth={1.8} style={{flexShrink:0}} />
            {(!narrow || !current) && <Text numberOfLines={1} style={[styles.crumbText, !current && styles.crumbLast]}>{ui.workspaceName}</Text>}
          </Tap>
        )}
        {visible.map((crumb, i) => (
          <Fragment key={crumb ? crumb.id : 'gap'}>
            {(i > 0 || !ui.compact) && <Text style={styles.slash}>/</Text>}
            {crumb ? (
              <Crumb crumb={crumb} last={crumb === current} onPress={crumb === current ? showPath : () => ui.selectNote(crumb.id)} />
            ) : (
              <Tap accessibilityRole="button" accessibilityLabel="Показать весь путь" onPress={showPath}>
                <Text style={styles.gap}>…</Text>
              </Tap>
            )}
          </Fragment>
        ))}
      </View>

      {!current && (
        <View style={styles.right}>
          <SyncSign />
          <SaveState compact={ui.compact} />
          <IconButton label="Настройки рабочего пространства" onPress={() => ui.open({type:'settings'})}>
            <Ellipsis size={19} color={color.textSoft} strokeWidth={1.9} />
          </IconButton>
        </View>
      )}
      {current && (
        <View style={styles.right}>
          <SyncSign />
          <SaveState compact={ui.compact} />
          <IconButton label={favorite ? 'Убрать из избранного' : 'Добавить в избранное'}
            onPress={() => ui.attempt(() => ui.store.update(current.id, { favorite: !favorite }), 'Не удалось изменить избранное')}>
            <Star size={17} color={favorite ? color.star : color.textMuted} fill={favorite ? color.star : 'none'} strokeWidth={1.7} />
          </IconButton>
          <IconButton ref={more} label="Действия со страницей" onPress={openMenu}>
            <Ellipsis size={19} color={color.textSoft} strokeWidth={1.9} />
          </IconButton>
        </View>
      )}
    </View>
  );
});

function Crumb({ crumb, last, onPress }: { crumb: NoteHead; last: boolean; onPress: () => void }) {
  const styles = useStyles();
  const { color } = useTheme();
  return (
    <Tap
      accessibilityRole="link"
      onPress={onPress}
      style={({ hovered }) => [styles.crumb, hovered && { backgroundColor: color.hoverMain }, { flexShrink: last ? 1 : 3 }]}
    >
      {crumb.icon ? <PageIcon icon={crumb.icon} size={15} /> : null}
      <Text numberOfLines={1} style={[styles.crumbText, last && styles.crumbLast]}>
        {crumb.title || untitled}
      </Text>
    </Tap>
  );
}

function SaveState({ compact }: { compact: boolean }) {
  const styles = useStyles();
  const { color } = useTheme();
  const ui = useUi();
  const status = useSaveStatus();
  const offline = useOffline();
  if (status === 'error') {
    return (
      <Tap
        accessibilityRole="button"
        accessibilityLabel="Не сохранено. Повторить"
        onPress={() => ui.store.retry()}
        style={({ hovered }) => [styles.status, styles.statusError, hovered && { backgroundColor: color.dangerHover }]}
      >
        <CloudOff size={14} color={color.danger} strokeWidth={2} />
        <Text style={[styles.statusText, { color: color.danger }]}>{compact ? 'Повторить' : 'Не сохранено · Повторить'}</Text>
      </Tap>
    );
  }
  const saving = status === 'saving';
  return (
    <Tap style={styles.status} accessibilityRole="button" accessibilityLiveRegion="polite"
      accessibilityLabel={saving ? 'Сохранение' : offline === 'unavailable' ? 'Сохранено локально. Офлайн-запуск недоступен' : 'Сохранено локально. Открыть архив'}
      onPress={() => ui.open({ type: 'archive' })}>
      {saving ? (
        <LoaderCircle size={13} color={color.textFaint} strokeWidth={2} />
      ) : (
        <Check size={14} color={color.textFaint} strokeWidth={2.2} />
      )}
      {!compact && <Text style={styles.statusText}>{saving ? 'Сохранение…' : 'Сохранено'}</Text>}
      {offline === 'unavailable' && <CloudOff size={15} color={color.danger} />}
    </Tap>
  );
}

const useStyles = themed(({ color }) => StyleSheet.create({
  bar: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 10,
    gap: 2,
    backgroundColor: color.canvas,
    // Above the page, so that the sync sign's words are not covered by a page cover.
    zIndex: 5,
    ...web({ userSelect: 'none' }),
  },
  crumbs: { flex: 1, flexDirection: 'row', alignItems: 'center', minWidth: 0, marginLeft: 6, overflow: 'hidden' },
  crumb: { flexDirection: 'row', alignItems: 'center', gap: 5, height: 26, paddingHorizontal: 6, borderRadius: 5, minWidth: 0 },
  rootCrumb: { maxWidth: 168, minWidth: 28, flexShrink: 4 },
  crumbText: { fontFamily: font.regular, fontSize: 14, color: color.textSoft, flexShrink: 1 },
  crumbLast: { color: color.text, fontFamily: font.medium },
  slash: { fontFamily: font.regular, fontSize: 14, color: color.textFaint, marginHorizontal: 1 },
  gap: { fontFamily: font.regular, fontSize: 14, color: color.textMuted, paddingHorizontal: 4 },
  right: { flexDirection: 'row', alignItems: 'center', gap: 4, marginLeft: 8 },
  status: { flexDirection: 'row', alignItems: 'center', gap: 5, height: 26, paddingHorizontal: 6, borderRadius: 6, marginRight: 2 },
  statusError: { backgroundColor: color.dangerSoft },
  statusText: { fontFamily: font.regular, fontSize: 13, color: color.textFaint },
}));
