import CornerUpLeft from 'lucide-react-native/icons/corner-up-left';
import { usePreferences } from './Preferences';
import WorkspaceSettings from './overlays/WorkspaceSettings';
import { moveWithUndo } from './drop';
import { usePageHistory } from './usePageHistory';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  Animated, AppState, BackHandler, Dimensions, Keyboard, KeyboardAvoidingView, Platform, Pressable, StyleSheet, Text, View, useWindowDimensions,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  ArrowDown, ArrowUp, CloudOff, Copy, FilePlus, FolderInput, House, ImageOff, ImagePlus, PanelLeft, Star, Sticker, Trash as TrashIcon,
} from '../icons';
import { children, type Store } from '../core';
import { setStringAsync } from 'expo-clipboard';
import { serializeDoc } from '../editor/model';
import { firstLine } from '../core/search';
import { covers } from '../art';
import { UiContext, useSaveStatus, useStoreSelector, useUi, type MenuItem, type Overlay, type Rect, type Ui } from './context';
import { useDialogLayer } from './overlays/useDialogLayer';
import { Confirm, Menu } from './overlays/Dialog';
import { PageNotice, Versions } from './Versions';
import Archive from './overlays/Archive';
import Move from './overlays/Move';
import { CoverPicker, IconPicker } from './overlays/Pickers';
import Search from './overlays/Search';
import Trash from './overlays/Trash';
import Page from './Page';
import { Button } from './primitives';
import Sidebar from './Sidebar';
import { themed, useTheme, font, isTouchScreen, isWeb, metrics, modKey, untitled } from './theme';
import TopBar from './TopBar';
import UpdateBanner from './UpdateBanner';
import { isLive, liveDescendants, parentIdOf, plural, revealNote } from './tree';

type Toast = { key: number; message: string; action?: { label: string; run: () => void } };

export default function Workspace({ store }: { store: Store }) {
  const styles = useStyles();
  const { width } = useWindowDimensions();
  const { dark } = useTheme();
  const { workspaceName, setScheme } = usePreferences();
  const insets = useSafeAreaInsets();
  // Use screen dimensions: opening the keyboard should not turn a tablet
  // into a phone, and rotating a phone should not expand the sidebar.
  const screen = Dimensions.get('screen');
  const phone = isTouchScreen() && Math.min(screen.width, screen.height) < 600;
  const compact = width < metrics.compactBreakpoint || phone;

  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [overlays, setOverlays] = useState<Overlay[]>([]);
  const [toast, setToast] = useState<Toast | null>(null);
  const recent = useRef<string[]>([]);
  const [target, setTarget] = useState<{ noteId: string; id: string; start: number; end: number } | null>(null);
  const [freshId, setFreshId] = useState<string | null>(null);
  const state = useRef({ compact, sidebarOpen, drawerOpen, overlays });
  state.current = { compact, sidebarOpen, drawerOpen, overlays };

  const ui = useMemo<Ui>(() => {
    const open = (overlay: Overlay) => {
      if (!isWeb) Keyboard.dismiss();
      setToast(null);
      setOverlays((s) => [...s, overlay]);
    };
    const close = () => setOverlays((s) => s.slice(0, -1));
    const showToast: Ui['toast'] = (message, action) => setToast({ key: Date.now(), message, action });
    const attempt: Ui['attempt'] = (run, failure) => {
      try {
        run();
      } catch (error) {
        console.warn(failure, error);
        showToast(failure);
      }
    };
    const closeDrawer = () => setDrawerOpen(false);

    const selectNote: Ui['selectNote'] = (id, match) =>
      attempt(() => {
        if (id && match) setTarget({ noteId: id, id: match.blockId, start: match.start, end: match.end });
        else setTarget(null);
        store.select(id);
        if (id) revealNote(store, id);
        closeDrawer();
      }, 'Не удалось открыть заметку');

    const createNote = (parentId: string | null) =>
      attempt(() => {
        const id = store.create(parentId);
        revealNote(store, id);
        setFreshId(id);
        closeDrawer();
      }, 'Не удалось создать заметку');

    const doTrash = (id: string) =>
      attempt(() => {
        const before = store.getSnapshot();
        if (!isLive(before, id)) return;
        const title = before.notes[id]?.title.trim() || firstLine(before.notes[id]) || untitled;
        const parentId = parentIdOf(before, id);
        store.trash(id);
        const after = store.getSnapshot();
        if (after.selectedId && !isLive(after, after.selectedId)) {
          const next = isLive(after, parentId) ? parentId : children(after, null)[0]?.id;
          if (next) store.select(next);
        }
        showToast(`«${title}» в корзине`, {
          label: 'Отменить',
          run: () => attempt(() => {
            store.restore(id, true);
            selectNote(before.selectedId === null || isLive(store.getSnapshot(), before.selectedId) ? before.selectedId : id);
          }, 'Не удалось восстановить заметку'),
        });
      }, 'Не удалось удалить заметку');

    const trashNote = (id: string) => {
      const s = store.getSnapshot();
      if (!isLive(s, id)) return;
      const nested = liveDescendants(s, id).size;
      if (!nested) return doTrash(id);
      open({
        type: 'confirm',
        title: `Удалить «${s.notes[id]?.title.trim() || firstLine(s.notes[id]) || untitled}»?`,
        message: `Вместе с ней в корзину попадут ${nested} ${plural(nested, 'вложенная заметка', 'вложенные заметки', 'вложенных заметок')}. Их можно будет восстановить.`,
        confirmLabel: 'В корзину',
        destructive: true,
        onConfirm: () => doTrash(id),
      });
    };

    const toggleSidebar = () => {
      if (state.current.compact) setDrawerOpen((v) => !v);
      else setSidebarOpen((v) => !v);
    };

    const noteMenu = (id: string, anchor: Rect | null, place: 'row' | 'page' | 'favorite') => {
      const s = store.getSnapshot();
      const note = s.notes[id];
      if (!note || note.deletedAt !== null) return;
      const parentId = parentIdOf(s, id);
      const siblings = children(s, parentId);
      const at = siblings.findIndex((n) => n.id === id);
      const hasCover = !!note.cover && Object.prototype.hasOwnProperty.call(covers, note.cover);
      const move = (to: string | null, beforeId?: string) =>
        moveWithUndo({ store, attempt, toast: showToast, workspaceName }, id, { parentId: to, beforeId });
      const reorder = (beforeId?: string) => move(parentId, beforeId);
      const items: (MenuItem | 'divider' | false)[] = [
        {
          label: note.favorite ? 'Убрать из избранного' : 'Добавить в избранное',
          icon: Star,
          run: () => attempt(() => store.update(id, { favorite: !note.favorite }), 'Не удалось изменить избранное'),
        },
        place === 'page' && {
          label: 'Копировать заметку', icon: Copy,
          run: () => {
            const text = serializeDoc(note);
            void setStringAsync(text).then(ok => showToast(ok ? 'Заметка скопирована' : 'Буфер обмена недоступен'),
              () => showToast('Буфер обмена недоступен'));
          },
        },
        { label: 'Новая вложенная заметка', icon: FilePlus, run: () => createNote(id) },
        'divider',
        { label: note.icon ? 'Сменить иконку' : 'Добавить иконку', icon: Sticker, run: () => open({ type: 'icon', id }) },
        { label: hasCover ? 'Сменить обложку' : 'Добавить обложку', icon: ImagePlus, run: () => open({ type: 'cover', id }) },
        hasCover && {
          label: 'Убрать обложку',
          icon: ImageOff,
          run: () => attempt(() => store.update(id, { cover: '' }), 'Не удалось убрать обложку'),
        },
        'divider',
        { label: 'Переместить в…', icon: FolderInput, run: () => open({ type: 'move', id }) },
        parentId !== null && {
          label: 'На уровень выше', icon: CornerUpLeft,
          run: () => {
            const outer = parentIdOf(s, parentId);
            const list = children(s, outer);
            move(outer, list[list.findIndex(n => n.id === parentId) + 1]?.id);
          },
        },
        parentId !== null && parentIdOf(s, parentId) !== null && {
          label: 'В корень пространства', icon: House, run: () => move(null),
        },
        place !== 'favorite' && { label: 'Поднять выше', icon: ArrowUp, disabled: at <= 0, run: () => reorder(siblings[at - 1]?.id) },
        place !== 'favorite' && {
          label: 'Опустить ниже',
          icon: ArrowDown,
          disabled: at < 0 || at >= siblings.length - 1,
          run: () => reorder(siblings[at + 2]?.id),
        },
        place === 'page' && !state.current.compact && {
          label: state.current.sidebarOpen ? 'Скрыть боковую панель' : 'Показать боковую панель',
          icon: PanelLeft,
          hint: `${modKey} \\`,
          run: toggleSidebar,
        },
        'divider',
        { label: 'Удалить', icon: TrashIcon, destructive: true, run: () => trashNote(id) },
      ];
      open({ type: 'menu', anchor, items: items.filter((i): i is MenuItem | 'divider' => i !== false) });
    };

    return { store, workspaceName, compact, recentIds: () => recent.current, open, close, toast: showToast, attempt, selectNote, createNote, trashNote, noteMenu, toggleSidebar };
  }, [store, compact, workspaceName]);

  // Back/forward history of opened notes.
  const selectedId = useStoreSelector(store, (s) => s.selectedId);
  useLayoutEffect(() => {
    if (selectedId) recent.current = [selectedId, ...recent.current.filter(id => id !== selectedId)].slice(0, 12);
    if (target && target.noteId !== selectedId) setTarget(null);
    if (freshId && selectedId !== freshId) setFreshId(null);
  }, [selectedId, freshId, target]);
  const { canBack, canForward, travel, findStep } = usePageHistory(ui, selectedId, () => {
    setDrawerOpen(false);
    setOverlays([]);
  });

  // Keyboard: shortcuts on web/desktop, back button on Android.
  useEffect(() => {
    const escape = () => {
      const { overlays: open, drawerOpen: drawer } = state.current;
      if (open.length) return ui.close(), true;
      if (drawer) return setDrawerOpen(false), true;
      return false;
    };
    if (!isWeb) {
      const sub = BackHandler.addEventListener('hardwareBackPress', () => {
        if (escape()) return true;
        if (findStep(-1) >= 0) return travel(-1), true;
        return false;
      });
      return () => sub.remove();
    }
    const onKey = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      const top = state.current.overlays.at(-1);
      if (e.key === 'Escape') {
        if (escape()) e.preventDefault();
        else if (!(e.target instanceof HTMLTextAreaElement)) (document.activeElement as HTMLElement | null)?.blur?.();
        return;
      }
      if (!mod || e.altKey) return;
      if (e.code === 'KeyL' && e.shiftKey) {
        e.preventDefault();
        if (!setScheme(dark ? 'light' : 'dark')) ui.toast('Тема изменена до закрытия приложения');
      } else if (e.code === 'KeyK' && !e.shiftKey) {
        e.preventDefault();
        // A held shortcut opens once: its repeats do not close what it opened.
        if (e.repeat) return;
        if (top?.type === 'search') ui.close();
        else if (!top) ui.open({ type: 'search' });
      } else if (((e.code === 'KeyN' && !e.shiftKey) || (e.code === 'Enter' && e.shiftKey)) && !top) {
        e.preventDefault();
        ui.createNote(null);
      } else if (e.code === 'Backslash' && !top) {
        e.preventDefault();
        ui.toggleSidebar();
      } else if ((e.code === 'BracketLeft' || e.code === 'BracketRight') && !top) {
        e.preventDefault();
        travel(e.code === 'BracketLeft' ? -1 : 1);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [ui, travel, findStep, dark, setScheme]);

  // Write pending changes whenever the app leaves the foreground or the page is closed.
  useEffect(() => {
    const flush = () => void store.flush().catch(() => undefined);
    const sub = AppState.addEventListener('change', (next) => next !== 'active' && flush());
    if (!isWeb || typeof window === 'undefined') return () => sub.remove();
    const closeWindow = (event: BeforeUnloadEvent) => {
      const safe = store.prepareClose();
      flush();
      if (!safe) {
        event.preventDefault();
        event.returnValue = true;
      }
    };
    window.addEventListener('pagehide', flush);
    window.addEventListener('beforeunload', closeWindow);
    return () => {
      sub.remove();
      window.removeEventListener('pagehide', flush);
      window.removeEventListener('beforeunload', closeWindow);
    };
  }, [store]);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), toast.action ? 6000 : 3200);
    return () => clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    if (!compact) setDrawerOpen(false);
    // Menu actions depend on the layout that was visible when it was opened.
    setOverlays(s => s.at(-1)?.type === 'menu' ? s.slice(0, -1) : s);
  }, [compact]);

  const drawerWidth = Math.min(312, Math.round(width * 0.86));
  const showSidebar = useCallback(() => {
    if (compact) {
      if (!isWeb) Keyboard.dismiss();
      setDrawerOpen(true);
    } else setSidebarOpen(true);
  }, [compact]);
  const hideSidebar = useCallback(() => (compact ? setDrawerOpen(false) : setSidebarOpen(false)), [compact]);

  return (
    <UiContext.Provider value={ui}>
      <KeyboardAvoidingView
        style={[styles.main, { paddingLeft: insets.left, paddingRight: insets.right }]}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <View style={styles.root}>
          {!compact && sidebarOpen && <Sidebar width={metrics.sidebar} onCollapse={hideSidebar} insetTop={insets.top} insetBottom={insets.bottom} />}
          <View style={styles.main}>
            <TopBar
              sidebarHidden={compact || !sidebarOpen}
              onShowSidebar={showSidebar}
              canBack={canBack}
              canForward={canForward}
              onBack={() => travel(-1)}
              onForward={() => travel(1)}
              insetTop={insets.top}
            />
            <SaveErrorBanner />
            <UpdateBanner />
            <PageNotice />
            <Page target={target} freshId={freshId} insetBottom={insets.bottom} />
          </View>
          {compact && (
            <Drawer open={drawerOpen} width={drawerWidth} onClose={hideSidebar}>
              <Sidebar width={drawerWidth} onCollapse={hideSidebar} insetTop={insets.top} insetBottom={insets.bottom} />
            </Drawer>
          )}
          {overlays.map((overlay) => (
            // A key of its own: a dialog that replaces another in the same place mounts afresh, with its own first focus.
            <OverlayView key={overlayKey(overlay)} overlay={overlay} />
          ))}
        </View>
        {toast && (
          <ToastView
            toast={toast}
            bottom={insets.bottom}
            docked={compact || overlays.length > 0}
            onDone={() => setToast(null)}
          />
        )}
      </KeyboardAvoidingView>
    </UiContext.Provider>
  );
}

const overlayKeys = new WeakMap<Overlay, number>();
let overlayCount = 0;
function overlayKey(overlay: Overlay) {
  let key = overlayKeys.get(overlay);
  if (key === undefined) overlayKeys.set(overlay, (key = ++overlayCount));
  return key;
}

function OverlayView({ overlay }: { overlay: Overlay }) {
  switch (overlay.type) {
    case 'menu':
      return <Menu anchor={overlay.anchor} items={overlay.items} />;
    case 'search':
      return <Search />;
    case 'versions':
      return <Versions id={overlay.id} />;
    case 'settings':
      return <WorkspaceSettings section={overlay.section} />;
    case 'archive':
      return <Archive />;
    case 'move':
      return <Move id={overlay.id} />;
    case 'icon':
      return <IconPicker id={overlay.id} />;
    case 'cover':
      return <CoverPicker id={overlay.id} />;
    case 'trash':
      return <Trash />;
    case 'confirm':
      return <Confirm {...overlay} />;
  }
}

function Drawer({ open, width, onClose, children }: { open: boolean; width: number; onClose: () => void; children: React.ReactNode }) {
  const styles = useStyles();
  const { color } = useTheme();
  const progress = useRef(new Animated.Value(open ? 1 : 0)).current;
  const [mounted, setMounted] = useState(open);
  useEffect(() => {
    if (open) setMounted(true);
    Animated.timing(progress, { toValue: open ? 1 : 0, duration: open ? 220 : 180, useNativeDriver: !isWeb }).start(
      ({ finished }) => finished && !open && setMounted(false),
    );
  }, [open, progress]);
  if (!mounted && !open) return null;
  return (
    <DrawerLayer open={open}>
      <Animated.View style={[StyleSheet.absoluteFill, { backgroundColor: color.scrim, opacity: progress }]}>
        <Pressable accessibilityLabel="Закрыть меню" style={StyleSheet.absoluteFill} onPress={onClose} />
      </Animated.View>
      <Animated.View
        style={[
          styles.drawer,
          { width, transform: [{ translateX: progress.interpolate({ inputRange: [0, 1], outputRange: [-width, 0] }) }] },
        ]}
      >
        {children}
      </Animated.View>
    </DrawerLayer>
  );
}

function DrawerLayer({ open, children }: { open: boolean; children: React.ReactNode }) {
  const ref = useDialogLayer(open);
  return (
    <View ref={ref} style={[StyleSheet.absoluteFill, { zIndex: 40 }]} pointerEvents={open ? 'auto' : 'none'}
      accessibilityViewIsModal={open} accessibilityElementsHidden={!open}
      importantForAccessibility={open ? 'yes' : 'no-hide-descendants'}>
      {children}
    </View>
  );
}

function SaveErrorBanner() {
  const styles = useStyles();
  const { color } = useTheme();
  const status = useSaveStatus();
  const { store } = useUi();
  const unreadable = useSyncExternalStore(store.subscribe, store.unreadableCount, store.unreadableCount);
  if (status !== 'error' && !unreadable) return null;
  const message = store.storageState() === 'recovery'
    ? 'Открыта сохранённая версия. Не удалось восстановить черновик. Новые изменения пока не записаны.'
    : status === 'error' ? 'Последние изменения не сохранены. Оставьте окно открытым и повторите запись.'
      : 'Не удалось прочитать записей — ' + unreadable + '. Исходные данные оставлены в хранилище.';
  return (
    <View style={styles.banner} accessibilityRole="alert">
      <CloudOff size={16} color={color.danger} strokeWidth={2} />
      <Text style={styles.bannerText}>{message}</Text>
      {status === 'error' && <Button label="Повторить" onPress={() => store.retry()} />}
    </View>
  );
}

// Reserve layout space on phones and in dialogs so notifications cannot
// intercept taps on the drawer footer or a confirmation button.
function ToastView({ toast, bottom, docked, onDone }: {
  toast: Toast; bottom: number; docked: boolean; onDone: () => void;
}) {
  const styles = useStyles();
  return (
    <View pointerEvents="box-none" style={[styles.toastLayer, docked ? { paddingBottom: bottom + 8 } : [styles.floating, { bottom: bottom + 18 }]]}>
      <View style={styles.toast} accessibilityLiveRegion="polite" accessibilityRole="alert">
        <Text style={styles.toastText} numberOfLines={2}>{toast.message}</Text>
        {toast.action && (
          <Pressable
            accessibilityRole="button"
            hitSlop={8}
            onPress={() => {
              onDone();
              toast.action?.run();
            }}
          >
            <Text style={styles.toastAction}>{toast.action.label}</Text>
          </Pressable>
        )}
      </View>
    </View>
  );
}

const useStyles = themed(({ color }) => StyleSheet.create({
  root: { flex: 1, flexDirection: 'row', backgroundColor: color.canvas },
  main: { flex: 1, minWidth: 0, backgroundColor: color.canvas },
  drawer: { position: 'absolute', top: 0, bottom: 0, left: 0 },
  banner: {
    flexDirection: 'row', alignItems: 'center', gap: 10, marginHorizontal: 12, marginBottom: 4,
    paddingLeft: 12, paddingRight: 6, paddingVertical: 6, borderRadius: 8, backgroundColor: color.dangerSoft,
  },
  bannerText: { flex: 1, fontFamily: font.regular, fontSize: 13, color: color.dangerText },

  toastLayer: { paddingHorizontal: 16, alignItems: 'center', zIndex: 60 },
  floating: { position: 'absolute', left: 0, right: 0 },
  toast: {
    flexDirection: 'row', alignItems: 'center', gap: 16, maxWidth: 520, paddingHorizontal: 16, paddingVertical: 11,
    borderRadius: 10, backgroundColor: color.toast,
  },
  toastText: { flexShrink: 1, fontFamily: font.regular, fontSize: 14, color: color.toastText },
  toastAction: { fontFamily: font.semibold, fontSize: 14, color: color.toastAction },
}));
