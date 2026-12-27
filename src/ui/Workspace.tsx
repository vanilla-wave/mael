import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Animated, AppState, BackHandler, Keyboard, KeyboardAvoidingView, Platform, Pressable, StyleSheet, Text, View, useWindowDimensions,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  ArrowDown, ArrowUp, CloudOff, FilePlus, FolderInput, ImageOff, ImagePlus, PanelLeft, Star, Sticker, Trash as TrashIcon,
} from '../icons';
import { children, type Store } from '../core';
import { covers } from '../art';
import { UiContext, useSaveStatus, useStoreSelector, useUi, type MenuItem, type Overlay, type Rect, type Ui } from './context';
import { Confirm, Menu } from './overlays/Dialog';
import Move from './overlays/Move';
import { CoverPicker, IconPicker } from './overlays/Pickers';
import Search from './overlays/Search';
import Trash from './overlays/Trash';
import Page from './Page';
import { Button } from './primitives';
import Sidebar from './Sidebar';
import { color, font, isWeb, metrics, modKey, untitled } from './theme';
import TopBar from './TopBar';
import { isLive, liveDescendants, parentIdOf, plural, revealNote } from './tree';

type Toast = { key: number; message: string; action?: { label: string; run: () => void } };

export default function Workspace({ store }: { store: Store }) {
  const { width } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const compact = width < metrics.compactBreakpoint;

  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [overlays, setOverlays] = useState<Overlay[]>([]);
  const [toast, setToast] = useState<Toast | null>(null);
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

    const selectNote = (id: string) =>
      attempt(() => {
        store.select(id);
        revealNote(store, id);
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
        const title = before.notes[id]?.title || untitled;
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
            store.restore(id);
            selectNote(id);
          }, 'Не удалось восстановить заметку'),
        });
      }, 'Не удалось удалить заметку');

    const trashNote = (id: string) => {
      const s = store.getSnapshot();
      const nested = liveDescendants(s, id).size;
      if (!nested) return doTrash(id);
      open({
        type: 'confirm',
        title: `Удалить «${s.notes[id]?.title || untitled}»?`,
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

    const noteMenu = (id: string, anchor: Rect | null, place: 'row' | 'page') => {
      const s = store.getSnapshot();
      const note = s.notes[id];
      if (!note || note.deletedAt !== null) return;
      const parentId = parentIdOf(s, id);
      const siblings = children(s, parentId);
      const at = siblings.findIndex((n) => n.id === id);
      const hasCover = !!note.cover && Object.prototype.hasOwnProperty.call(covers, note.cover);
      const reorder = (beforeId: string | undefined) =>
        attempt(() => store.move(id, parentId, beforeId), 'Не удалось переместить заметку');
      const items: (MenuItem | 'divider' | false)[] = [
        {
          label: note.favorite ? 'Убрать из избранного' : 'Добавить в избранное',
          icon: Star,
          run: () => attempt(() => store.update(id, { favorite: !note.favorite }), 'Не удалось изменить избранное'),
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
        { label: 'Поднять выше', icon: ArrowUp, disabled: at <= 0, run: () => reorder(siblings[at - 1]?.id) },
        {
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

    return { store, compact, open, close, toast: showToast, attempt, selectNote, createNote, trashNote, noteMenu, toggleSidebar };
  }, [store, compact]);

  // Back/forward history of opened notes.
  const selectedId = useStoreSelector(store, (s) => s.selectedId);
  const [history, setHistory] = useState<{ stack: string[]; index: number }>({ stack: [], index: -1 });
  const travelling = useRef<string | null>(null);
  useEffect(() => {
    if (freshId && selectedId !== freshId) setFreshId(null);
    if (!selectedId) return;
    if (travelling.current === selectedId) {
      travelling.current = null;
      return;
    }
    setHistory(({ stack, index }) => {
      if (stack[index] === selectedId) return { stack, index };
      const next = [...stack.slice(0, index + 1), selectedId].slice(-100);
      return { stack: next, index: next.length - 1 };
    });
  }, [selectedId]); // eslint-disable-line react-hooks/exhaustive-deps

  const findStep = useCallback(
    (dir: -1 | 1) => {
      const s = store.getSnapshot();
      for (let i = history.index + dir; i >= 0 && i < history.stack.length; i += dir) {
        if (isLive(s, history.stack[i]) && history.stack[i] !== s.selectedId) return i;
      }
      return -1;
    },
    [store, history],
  );
  const canBack = useStoreSelector(store, () => findStep(-1) >= 0);
  const canForward = useStoreSelector(store, () => findStep(1) >= 0);
  const travel = useCallback(
    (dir: -1 | 1) => {
      const i = findStep(dir);
      if (i < 0) return;
      const id = history.stack[i];
      travelling.current = id;
      setHistory((h) => ({ ...h, index: i }));
      ui.selectNote(id);
    },
    [findStep, history, ui],
  );
  const travelRef = useRef(travel);
  travelRef.current = travel;
  const findStepRef = useRef(findStep);
  findStepRef.current = findStep;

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
        if (findStepRef.current(-1) >= 0) return travelRef.current(-1), true;
        return false;
      });
      return () => sub.remove();
    }
    const onKey = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      const top = state.current.overlays.at(-1);
      if (e.key === 'Escape') {
        if (escape()) e.preventDefault();
        else (document.activeElement as HTMLElement | null)?.blur?.();
        return;
      }
      if (!mod || e.altKey) return;
      if (e.code === 'KeyK' && !e.shiftKey) {
        e.preventDefault();
        if (top?.type === 'search') ui.close();
        else if (!top) ui.open({ type: 'search' });
      } else if (e.code === 'KeyN' && !e.shiftKey && !top) {
        e.preventDefault();
        ui.createNote(null);
      } else if (e.code === 'Backslash' && !top) {
        e.preventDefault();
        ui.toggleSidebar();
      } else if ((e.code === 'BracketLeft' || e.code === 'BracketRight') && !top) {
        e.preventDefault();
        travelRef.current(e.code === 'BracketLeft' ? -1 : 1);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [ui]);

  // Write pending changes whenever the app leaves the foreground or the page is closed.
  useEffect(() => {
    const flush = () => void store.flush().catch(() => undefined);
    const sub = AppState.addEventListener('change', (next) => next !== 'active' && flush());
    if (!isWeb || typeof window === 'undefined') return () => sub.remove();
    window.addEventListener('pagehide', flush);
    window.addEventListener('beforeunload', flush);
    return () => {
      sub.remove();
      window.removeEventListener('pagehide', flush);
      window.removeEventListener('beforeunload', flush);
    };
  }, [store]);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), toast.action ? 6000 : 3200);
    return () => clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    if (!compact) setDrawerOpen(false);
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
            <Page freshId={freshId} insetBottom={insets.bottom} />
          </View>
          {compact && (
            <Drawer open={drawerOpen} width={drawerWidth} onClose={hideSidebar}>
              <Sidebar width={drawerWidth} onCollapse={hideSidebar} insetTop={insets.top} insetBottom={insets.bottom} />
            </Drawer>
          )}
          {overlays.map((overlay, i) => (
            <OverlayView key={i} overlay={overlay} />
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

function OverlayView({ overlay }: { overlay: Overlay }) {
  switch (overlay.type) {
    case 'menu':
      return <Menu anchor={overlay.anchor} items={overlay.items} />;
    case 'search':
      return <Search />;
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
  const progress = useRef(new Animated.Value(open ? 1 : 0)).current;
  const [mounted, setMounted] = useState(open);
  useEffect(() => {
    if (open) setMounted(true);
    Animated.timing(progress, { toValue: open ? 1 : 0, duration: open ? 220 : 180, useNativeDriver: !isWeb }).start(
      ({ finished }) => finished && !open && setMounted(false),
    );
  }, [open, progress]);
  if (!mounted) return null;
  return (
    <View style={[StyleSheet.absoluteFill, { zIndex: 40 }]} pointerEvents={open ? 'auto' : 'none'}>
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
    </View>
  );
}

function SaveErrorBanner() {
  const status = useSaveStatus();
  const { store } = useUi();
  if (status !== 'error') return null;
  return (
    <View style={styles.banner} accessibilityRole="alert">
      <CloudOff size={16} color={color.danger} strokeWidth={2} />
      <Text style={styles.bannerText}>Хранилище недоступно — последние изменения пока не сохранены.</Text>
      <Button label="Повторить" onPress={() => store.retry()} style={styles.bannerButton} />
    </View>
  );
}

// Reserve layout space on phones and in dialogs so notifications cannot
// intercept taps on the drawer footer or a confirmation button.
function ToastView({ toast, bottom, docked, onDone }: {
  toast: Toast; bottom: number; docked: boolean; onDone: () => void;
}) {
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

const styles = StyleSheet.create({
  root: { flex: 1, flexDirection: 'row', backgroundColor: color.canvas },
  main: { flex: 1, minWidth: 0, backgroundColor: color.canvas },
  drawer: { position: 'absolute', top: 0, bottom: 0, left: 0 },
  banner: {
    flexDirection: 'row', alignItems: 'center', gap: 10, marginHorizontal: 12, marginBottom: 4,
    paddingLeft: 12, paddingRight: 6, paddingVertical: 6, borderRadius: 8, backgroundColor: color.dangerSoft,
  },
  bannerText: { flex: 1, fontFamily: font.regular, fontSize: 13, color: '#8f2e27' },
  bannerButton: { height: 28 },
  toastLayer: { paddingHorizontal: 16, alignItems: 'center', zIndex: 60 },
  floating: { position: 'absolute', left: 0, right: 0 },
  toast: {
    flexDirection: 'row', alignItems: 'center', gap: 16, maxWidth: 520, paddingHorizontal: 16, paddingVertical: 11,
    borderRadius: 10, backgroundColor: '#2c2c2a',
  },
  toastText: { flexShrink: 1, fontFamily: font.regular, fontSize: 14, color: '#f4f4f2' },
  toastAction: { fontFamily: font.semibold, fontSize: 14, color: '#9dbcf2' },
});
