// The sync section of the workspace settings. Whether the notebook is connected, and how sync goes, is
// what view() says; this screen keeps only the steps of the person's own actions: a sign-in with its
// count, an offer waiting for "Подключить", which button's action runs, and what went wrong with it.

import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Linking, StyleSheet, Text, View } from 'react-native';
import { firstLine } from '../../core/search';
import { AlreadyConnected, NotSignedOut, WrongAccount, type CloudSync, type Offer, type SyncView } from '../../sync/connection';
import { UpdateNeeded } from '../../sync/engine';
import { CloudError } from '../../sync/provider';
import { useUi } from '../context';
import { Button, Tap } from '../primitives';
import { lastSynced, pages, syncWords } from '../syncText';
import { font, isWeb, themed, untitled, useTheme } from '../theme';
import { useSyncView } from '../useSync';

const PERMISSIONS = 'https://myaccount.google.com/permissions';

type Step =
  | { kind: 'idle' }
  /** The sign-in window and then the count; closing the settings aborts it. */
  | { kind: 'asking'; stop: AbortController }
  | { kind: 'offer'; offer: Offer; stop: AbortController }
  /** "Подключить" was pressed: from here on the way back is "Отключить". */
  | { kind: 'connecting' };

type Busy = null | 'cancel' | 'sync' | 'signin';
/**
 * `signin`: only while the status asks to sign in again (a wrong account). `keep`: still shown when the
 * settings open again (a disconnect's failure); any other problem ends with the settings, and one that
 * comes after they closed shows as a toast.
 */
type Problem = { text: string; retry?: { label: string; run: () => void }; signin?: boolean; keep?: boolean };

/**
 * The connection a problem or a confirmation was about. Another tab may disconnect it or connect
 * another account meanwhile: what was said or asked about the old one is over then.
 */
const bindingOf = (view: SyncView) => (view.status.state === 'off' ? 'off' : 'on:' + (view.account?.id ?? ''));

/**
 * Which action runs and what went wrong, kept with the CloudSync rather than the screen: a disconnect
 * goes on when the settings close, and its failure still shows, with its retry, when they open again.
 * `leaving`: a disconnect runs. It may start while another action runs: it ends them itself.
 */
type Shown = { busy: Busy; leaving: boolean; problem: (Problem & { of: string }) | null };
const screens = new WeakMap<CloudSync, { shown: Shown; listeners: Set<() => void> }>();

function screenOf(sync: CloudSync) {
  let screen = screens.get(sync);
  if (!screen) screens.set(sync, (screen = { shown: { busy: null, leaving: false, problem: null }, listeners: new Set() }));
  const it = screen;
  return {
    get: () => it.shown,
    set(next: Partial<Shown>) {
      it.shown = { ...it.shown, ...next };
      for (const listener of [...it.listeners]) listener();
    },
    subscribe(listener: () => void) {
      it.listeners.add(listener);
      return () => void it.listeners.delete(listener);
    },
  };
}

const aborted = (e: unknown) => (e as { name?: unknown } | null)?.name === 'AbortError';

/**
 * `reveal`: the offer appeared; the settings bring the section into sight. `offering`: whether an offer
 * waits for "Подключить", so that the settings' own button steps back meanwhile.
 */
export function SyncSection({ sync, reveal, offering }: { sync: CloudSync; reveal?: () => void; offering?: (open: boolean) => void }) {
  const ui = useUi();
  const styles = useStyles();
  const { color, text } = useTheme();
  const view = useSyncView(sync)!;
  const [screen] = useState(() => screenOf(sync));
  const shown = useSyncExternalStore(screen.subscribe, screen.get, screen.get);
  const { busy, leaving } = shown;
  /** Every button but "Отключить" waits for the action that runs. */
  const held = !!busy || leaving;
  // A problem about a connection that is over, or a wrong account once signing in is no longer asked, is not shown.
  const problem = shown.problem && shown.problem.of === bindingOf(view) && (!shown.problem.signin || view.status.state === 'signin')
    ? shown.problem : null;
  const [step, setStep] = useState<Step>({ kind: 'idle' });
  // What runs now, for a second tap that comes before the screen shows the first, and for the close.
  const live = useRef({ step, signIn: null as AbortController | null, mounted: true });
  live.current.step = step;
  // The step's own first button takes the focus when the step changes, so that the keyboard and a screen
  // reader are not left on a button that is gone. Only on the web, where the focus is the page's.
  const first = useRef<View>(null);
  const kind = step.kind;
  const stepped = useRef(false);
  useEffect(() => {
    offering?.(kind === 'offer');
    if (!stepped.current) return void (stepped.current = true);
    if (isWeb && (kind === 'offer' || kind === 'idle')) (first.current as unknown as HTMLElement | null)?.focus?.();
  }, [kind]); // eslint-disable-line react-hooks/exhaustive-deps

  // The sign-in window has to open within the click: get it ready now. A failure only means the window
  // may need a second press.
  useEffect(() => {
    sync.prepare().catch(() => {});
    const current = live.current;
    current.mounted = true;
    return () => {
      current.mounted = false;
      offering?.(false);
      if (!screen.get().problem?.keep) screen.set({ problem: null });
      // Closing the settings during the sign-in or the count cancels; after "Подключить" it goes on.
      const s = current.step;
      if (s.kind === 'asking' || s.kind === 'offer') s.stop.abort();
      current.signIn?.abort();
    };
  }, [sync]);

  // Connected meanwhile, by another tab: an offer waiting here is over, and the section shows the connection.
  const bound = view.status.state !== 'off';
  useEffect(() => {
    const s = live.current.step;
    if (!bound || (s.kind !== 'asking' && s.kind !== 'offer')) return;
    s.stop.abort();
    setStep({ kind: 'idle' });
  }, [bound]);

  /** Shown for the connection as it is now; once the settings closed, kept or told in a toast. */
  const show = (next: Problem | null) => {
    if (next && !next.keep && !live.current.mounted) return ui.toast(next.text);
    screen.set({ problem: next && { ...next, of: bindingOf(sync.view()) } });
  };
  /** Runs one button's action at a time; its buttons are disabled meanwhile. */
  const run = async (what: Exclude<Busy, null>, action: () => Promise<void>) => {
    if (screen.get().busy || screen.get().leaving) return;
    screen.set({ busy: what, problem: null });
    try {
      await action();
    } finally {
      screen.set({ busy: null });
    }
  };

  const signOutAgain = (): Problem => ({
    text: 'Синхронизация выключена, но выйти из аккаунта Google на этом устройстве не удалось.',
    retry: { label: 'Выйти из Google', run: () => void disconnect() },
    keep: true,
  });

  const begin = async () => {
    if (live.current.step.kind !== 'idle' || screen.get().busy || screen.get().leaving) return;
    const stop = new AbortController();
    screen.set({ problem: null });
    setStep({ kind: 'asking', stop });
    live.current.step = { kind: 'asking', stop };
    try {
      const offer = await sync.preview(stop.signal);
      // Cancelled just as the count came: the offer cancels itself on that abort.
      if (stop.signal.aborted) {
        if (live.current.mounted) setStep({ kind: 'idle' });
        return;
      }
      setStep({ kind: 'offer', offer, stop });
      // After it is laid out, so that its buttons count.
      setTimeout(() => live.current.mounted && reveal?.(), 0);
    } catch (e) {
      if (!live.current.mounted) return;
      setStep({ kind: 'idle' });
      if (aborted(e) || stop.signal.aborted) return;
      if (e instanceof AlreadyConnected) return show({ text: 'Пространство уже подключено, например в другой вкладке.' });
      // Trying again does not help before mael is updated.
      show({ text: connectProblem(e), retry: e instanceof UpdateNeeded ? undefined : { label: 'Попробовать снова', run: () => void begin() } });
    }
  };

  const cancel = (offer: Offer) => run('cancel', async () => {
    try {
      await offer.cancel();
    } catch (e) {
      if (e instanceof NotSignedOut) show({
        text: 'Подключение отменено, но выйти из аккаунта Google на этом устройстве не удалось.',
        retry: { label: 'Выйти из Google', run: () => void disconnect() },
        keep: true,
      });
    }
    if (live.current.mounted) setStep({ kind: 'idle' });
  });

  const connect = async (offer: Offer) => {
    if (live.current.step.kind !== 'offer' || screen.get().busy || screen.get().leaving) return;
    setStep({ kind: 'connecting' });
    live.current.step = { kind: 'connecting' };
    try {
      await offer.connect();
    } catch (e) {
      // Ended by "Отключить", or by a connection another tab made to this account: nothing to say.
      if (!aborted(e)) {
        show(e instanceof AlreadyConnected
          ? { text: 'Пространство уже подключено к другому аккаунту Google, например в другой вкладке.' }
          : { text: connectProblem(e) });
      }
    }
    if (live.current.mounted) setStep({ kind: 'idle' });
  };

  /** Also while another action runs: disconnect() ends a sign-in or an exchange itself. */
  const disconnect = async () => {
    if (screen.get().leaving) return;
    screen.set({ leaving: true, problem: null });
    try {
      await sync.disconnect();
    } catch (e) {
      show(e instanceof NotSignedOut ? signOutAgain() : {
        text: 'Не удалось отключить синхронизацию.',
        retry: { label: 'Попробовать снова', run: () => void disconnect() },
        keep: true,
      });
    } finally {
      screen.set({ leaving: false });
    }
  };

  const confirmDisconnect = () => {
    // Asked about this connection: once another tab changed it, the answer is about a connection that is gone.
    const asked = bindingOf(sync.view());
    ui.open({
      type: 'confirm',
      title: 'Отключить синхронизацию?',
      message: 'Синхронизация остановится только на этом устройстве. Заметки останутся здесь, а отправленное — в Google Drive.'
        + (sync.view().status.unsent > 0 ? ' Последние изменения ещё не отправлены и останутся только на этом устройстве.' : ''),
      confirmLabel: 'Отключить',
      destructive: true,
      onConfirm: () => void (bindingOf(sync.view()) === asked && disconnect()),
    });
  };

  const signIn = () => run('signin', async () => {
    const stop = new AbortController();
    live.current.signIn = stop;
    try {
      await sync.signIn(stop.signal);
    } catch (e) {
      if (aborted(e) || stop.signal.aborted) return;
      const email = sync.view().account?.email;
      show(e instanceof WrongAccount
        ? { text: email ? 'Это другой аккаунт. Войдите в ' + email + ': к нему подключено пространство.' : 'Это другой аккаунт. Войдите в тот, к которому подключено пространство.', signin: true }
        : { text: connectProblem(e) });
    } finally {
      if (live.current.signIn === stop) live.current.signIn = null;
    }
  });

  const syncNow = () => run('sync', () => sync.sync().catch(() => {}));

  const title = (id: string) => {
    const note = ui.store.getSnapshot().notes[id];
    return (note && (note.title.trim() || firstLine(note))) || untitled;
  };
  const openArchive = () => {
    ui.close();
    ui.open({ type: 'archive' });
  };
  const openPage = (id: string) => {
    ui.close();
    ui.selectNote(id);
  };

  const problemView = problem && (
    <View style={styles.problem} accessibilityRole="alert">
      <Text style={[text.body, { color: color.dangerText }]}>{problem.text}</Text>
      {problem.retry && <Button label={problem.retry.label} onPress={problem.retry.run} disabled={held} style={styles.self} />}
    </View>
  );

  const connected = view.status.state !== 'off' || step.kind === 'connecting';

  if (!connected && step.kind === 'offer') {
    const { offer } = step;
    return (
      <View style={styles.card} accessibilityLiveRegion="polite">
        <Text style={styles.strong}>{offer.account.email}</Text>
        <Text style={text.body}>
          На этом устройстве {pages(offer.here)}, в Google Drive {offer.cloud ? pages(offer.cloud) : 'страниц пока нет'}.
        </Text>
        <Text style={styles.note}>Страницы в корзине не посчитаны, но синхронизируются тоже.</Text>
        {offer.cloud > 0 && (
          <Text style={styles.note}>
            Страницы объединятся. Текст не потеряется: если страницу меняли в двух местах, появится её копия. Удалённые насовсем страницы могут вернуться.
          </Text>
        )}
        {problemView}
        <View style={styles.actions}>
          <Button ref={first} label="Подключить" kind="primary" disabled={held} onPress={() => void connect(offer)} />
          <Button label="Отмена" disabled={held} onPress={() => void cancel(offer)} />
        </View>
      </View>
    );
  }

  if (!connected) {
    const asking = step.kind === 'asking';
    return (
      <View style={styles.card}>
        <Text style={text.body}>Заметки будут одинаковыми на всех устройствах, где вы подключите тот же аккаунт Google.</Text>
        <Text style={styles.note}>
          Заметки, в том числе из корзины, будут храниться в вашем Google Drive, в папке «mael». Они не защищены сквозным шифрованием: технически Google может их прочитать.
        </Text>
        {asking && <Text style={styles.note} accessibilityLiveRegion="polite">Войдите в Google в открывшемся окне. Потом mael посчитает страницы здесь и в облаке.</Text>}
        {problemView}
        <View style={styles.actions}>
          <Button ref={first} label="Подключить Google Drive" kind="primary" disabled={asking || held} onPress={() => void begin()} />
          {asking && <Button label="Отмена" onPress={() => step.stop.abort()} />}
        </View>
      </View>
    );
  }

  // Confirmed, and storage does not show the connection yet.
  const words = step.kind === 'connecting' && view.status.state === 'off'
    ? { title: 'Подключение…', detail: '', step: null, attention: false, alarm: false } as const
    : syncWords(view.status, title);
  const damagedPage = view.status.page;
  return (
    <View style={styles.card}>
      <Text style={styles.strong}>{view.account ? 'Google Drive · ' + view.account.email : 'Google Drive'}</Text>
      <View accessibilityLiveRegion="polite" style={styles.status}>
        <Text style={[styles.strong, words.alarm && { color: color.dangerText }]}>{words.title}</Text>
        {!!words.detail && <Text style={styles.note}>{words.detail}</Text>}
        <Text style={text.small}>{lastSynced(view.status.synced, Date.now())}</Text>
      </View>
      {busy === 'signin' && <Text style={styles.note} accessibilityLiveRegion="polite">Войдите в Google в открывшемся окне.</Text>}
      {problemView}
      <View style={styles.actions}>
        {words.step === 'signin' && <Button label="Войти снова" kind="primary" disabled={held} onPress={() => void signIn()} />}
        {busy === 'signin' && <Button label="Отмена" onPress={() => live.current.signIn?.abort()} />}
        {words.step === 'page' && damagedPage && Object.hasOwn(ui.store.getSnapshot().notes, damagedPage) && <Button label="Открыть страницу" kind="primary" onPress={() => openPage(damagedPage)} />}
        {words.step === 'archive' && <Button label="Открыть архив" onPress={openArchive} />}
        {words.step !== 'signin' && <Button label="Синхронизировать сейчас" disabled={held || step.kind === 'connecting'} onPress={() => void syncNow()} />}
        <Button label="Отключить" disabled={leaving} onPress={confirmDisconnect} />
      </View>
      <View style={styles.revoke}>
        <Tap accessibilityRole="link" accessibilityLabel="Отозвать доступ в аккаунте Google"
          // On the web a real link, so that Enter opens it too; the desktop app opens it in the browser.
          {...(isWeb ? { href: PERMISSIONS, hrefAttrs: { target: '_blank', rel: 'noopener noreferrer' } } as object
            : { onPress: () => void Linking.openURL(PERMISSIONS).catch(() => ui.toast('Не удалось открыть ссылку')) })}>
          {({ hovered }) => <Text style={[styles.link, hovered && styles.linkHover]}>Отозвать доступ в аккаунте Google</Text>}
        </Tap>
        <Text style={text.small}>Это остановит синхронизацию на всех ваших устройствах.</Text>
      </View>
    </View>
  );
}

/** What went wrong with a sign-in or a count, in words: never the error's own text. */
function connectProblem(e: unknown): string {
  if (e instanceof CloudError && e.kind === 'offline') return 'Нет связи с Google. Проверьте интернет и попробуйте ещё раз.';
  if (e instanceof CloudError && e.kind === 'auth') return 'Google не дал доступ к Drive. Разрешите доступ в окне Google; если окно не открылось, нажмите ещё раз.';
  if (e instanceof CloudError && e.kind === 'full') return 'В Google Drive закончилось место.';
  if (e instanceof UpdateNeeded) return 'В Google Drive есть данные новой версии приложения. Обновите mael, чтобы подключить синхронизацию.';
  return 'Не удалось связаться с Google Drive. Попробуйте ещё раз.';
}

const useStyles = themed(({ color, text }) => StyleSheet.create({
  card: { gap: 10, padding: 14, borderRadius: 8, borderWidth: 1, borderColor: color.outline, backgroundColor: color.canvas },
  strong: { fontFamily: font.medium, fontSize: 14, color: color.text },
  note: { ...text.small, lineHeight: 18 },
  status: { gap: 4 },
  problem: { gap: 8 },
  self: { alignSelf: 'flex-start' },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  revoke: { gap: 2 },
  link: { ...text.small, color: color.brand, alignSelf: 'flex-start' },
  linkHover: { textDecorationLine: 'underline' },
}));
