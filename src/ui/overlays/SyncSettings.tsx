// The sync section of the workspace settings. Whether the notebook is connected, and how sync goes, is
// what view() says; this screen keeps only the steps of the person's own actions: a sign-in with its
// count, an offer waiting for "Подключить", which button's action runs, and what went wrong with it.

import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Linking, StyleSheet, Text, View } from 'react-native';
import type React from 'react';
import { firstLine } from '../../core/search';
import { AlreadyConnected, NotSignedOut, WrongAccount, type CloudSync, type Offer, type SyncView } from '../../sync/connection';
import { UpdateNeeded } from '../../sync/engine';
import { CloudError } from '../../sync/provider';
import { useUi } from '../context';
import { Button, FOCUS_RETURN, Tap } from '../primitives';
import { lastSynced, pages, syncWords } from '../syncText';
import { font, isWeb, themed, untitled, useTheme } from '../theme';
import { useSyncView } from '../useSync';

const PERMISSIONS = 'https://myaccount.google.com/permissions';

type Step =
  | { kind: 'idle' }
  /** The sign-in window and then the count; closing the settings aborts it. */
  | { kind: 'asking'; stop: AbortController }
  | { kind: 'offer'; offer: Offer; stop: AbortController };

type Busy = null | 'cancel' | 'sync' | 'signin';
/**
 * What went wrong with an action of this section, shown in the section while it is open. `state`: the
 * status it is about, if any; every failure of signing in again is about 'signin'.
 */
type Problem = { text: string; retry?: { label: string; run: () => void }; state?: 'signin' };

/** The connection as view() shows it: connected or not, and to which account if known. */
const connectionOf = (view: SyncView) => (view.status.state === 'off' ? 'off' : 'on:' + (view.account?.id ?? ''));
/**
 * The same connection: a connection whose account is not known yet is the same one once it is known;
 * only off, or two known and different accounts, differ. Problems and the disconnect confirmation both
 * go by this.
 */
const same = (a: string, b: string) => a === b || (a.startsWith('on:') && b.startsWith('on:') && (a === 'on:' || b === 'on:'));

/**
 * Which action runs and what went wrong, kept with the CloudSync rather than the screen: a disconnect
 * goes on when the settings close, and a failure that arrives while another section is open shows
 * there, without a retry (the retry belongs to the section that raised it).
 * `leaving`: a disconnect runs. It may start while another action runs: it ends them itself.
 * `making`: "Подключить" was pressed on this offer, and its attempt has not settled yet; from then on the
 * way back is "Отключить", also in a section opened later.
 * A problem is stored with the connection it was about, and deleted here, also while the settings are
 * closed, the moment that connection changes or the status it is about ends. Nothing else decides.
 */
type Shown = { busy: Busy; leaving: boolean; making: Offer | null; problem: (Problem & { connection: string }) | null };
const screens = new WeakMap<CloudSync, { shown: Shown; listeners: Set<() => void>; open: number }>();

function screenOf(sync: CloudSync) {
  let screen = screens.get(sync);
  if (!screen) {
    const made = (screen = { shown: { busy: null, leaving: false, making: null, problem: null } as Shown, listeners: new Set<() => void>(), open: 0 });
    screens.set(sync, made);
    sync.subscribe(() => {
      const problem = made.shown.problem;
      const view = sync.view();
      if (!problem || (same(problem.connection, connectionOf(view)) && (!problem.state || problem.state === view.status.state))) return;
      made.shown = { ...made.shown, problem: null };
      for (const listener of [...made.listeners]) listener();
    });
  }
  const it = screen;
  return {
    get: () => it.shown,
    /** The settings show the section: counts every open one, so that a closed one's late answer still shows in a new one. */
    opened() {
      it.open++;
      return () => void it.open--;
    },
    isOpen: () => it.open > 0,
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

/** What the person sees first of a card: the focus goes there, never to a button that acts. */
function Heading({ style, children, at }: { style: object; children: React.ReactNode; at: React.RefObject<Text | null> }) {
  return <Text ref={at} {...FOCUS_RETURN} accessibilityRole="header" style={style}>{children}</Text>;
}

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
  const { busy, leaving, making, problem } = useSyncExternalStore(screen.subscribe, screen.get, screen.get);
  /** Every button but "Отключить" waits for the action that runs. */
  const held = !!busy || leaving;
  const [step, setStep] = useState<Step>({ kind: 'idle' });
  // What runs now, for a second tap that comes before the screen shows the first, and for the close.
  const live = useRef({ step, signIn: null as AbortController | null, mounted: true });
  live.current.step = step;

  const connected = view.status.state !== 'off' || !!making;
  const card = !connected ? (step.kind === 'offer' ? 'offer' : 'start') : 'connected';
  useEffect(() => offering?.(card === 'offer'), [card]); // eslint-disable-line react-hooks/exhaustive-deps
  // A new card (the offer, the start again, the connection): when the focus was on nothing or on a
  // control that went with the old card, it goes to the new card's heading, never to a button that
  // acts. Focus the person put elsewhere, in the name field say, stays there. Only on the web.
  const heading = useRef<Text>(null);
  const shownCard = useRef(card);
  useEffect(() => {
    if (shownCard.current === card) return;
    shownCard.current = card;
    if (!isWeb) return;
    const active = document.activeElement;
    if (active && active !== document.body) return;
    const at = heading.current as unknown as HTMLElement | null;
    if (!at) return;
    at.tabIndex = -1;
    // The offer's heading without scrolling: the settings scroll the offer into sight at the same moment,
    // and a focus that scrolls would stop that. The other cards have no such scroll: their heading is
    // scrolled into sight by the focus. A screen reader lands on the heading either way.
    at.focus({ preventScroll: card === 'offer' });
  }, [card]);

  // The sign-in window has to open within the click: get it ready now. A failure only means the window
  // may need a second press.
  useEffect(() => {
    sync.prepare().catch(() => {});
    const current = live.current;
    current.mounted = true;
    const closed = screen.opened();
    return () => {
      current.mounted = false;
      closed();
      // A problem belongs to the section that showed it: none waits for the next opening.
      if (!screen.isOpen()) screen.set({ problem: null });
      offering?.(false);
      // Closing the settings during the sign-in or the count cancels; after "Подключить" it goes on.
      const s = current.step;
      // An open offer is cancelled here rather than by the abort, which says nothing of a failed sign-out.
      if (s.kind === 'offer') void s.offer.cancel().catch((e: unknown) => e instanceof NotSignedOut && show(notSignedOut(), 'off'));
      if (s.kind === 'asking' || s.kind === 'offer') s.stop.abort();
      current.signIn?.abort();
    };
  }, [sync]);

  // Signing in again is over once the status no longer asks for it (another tab signed in or
  // disconnected): the window this tab waits for has nothing left to do.
  const asksSignIn = view.status.state === 'signin';
  useEffect(() => {
    if (!asksSignIn) live.current.signIn?.abort();
  }, [asksSignIn]);

  // Connected meanwhile, by another tab: an offer waiting here is over, and the section shows the connection.
  const bound = view.status.state !== 'off';
  useEffect(() => {
    const s = live.current.step;
    if (!bound || (s.kind !== 'asking' && s.kind !== 'offer')) return;
    s.stop.abort();
    setStep({ kind: 'idle' });
  }, [bound]);

  /**
   * The failure of an action begun with the connection `began`. Once that connection is gone (another
   * tab disconnected it or connected another account) it concerns nobody, and nothing is said; `or` is
   * the action's own outcome ('off' for a disconnect). In an open section it shows there, otherwise as
   * a toast, without a retry.
   */
  const show = (next: Problem, began: string, or?: 'off') => {
    const view = sync.view();
    const now = connectionOf(view);
    if (!same(now, began) && now !== or) return;
    // About a status that is over already (signing in, once another tab signed in).
    if (next.state && next.state !== view.status.state) return;
    if (!screen.isOpen()) return ui.toast(next.text);
    // Kept with the known account of the two, and with a retry only in the section that raised it.
    screen.set({ problem: { ...next, retry: live.current.mounted ? next.retry : undefined, connection: now === 'on:' ? began : now } });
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

  const notSignedOut = (): Problem => ({
    text: 'Подключение отменено, но выйти из аккаунта Google на этом устройстве не удалось.',
    retry: { label: 'Выйти из Google', run: () => void disconnect() },
  });
  const signOutAgain = (): Problem => ({
    text: 'Синхронизация выключена, но выйти из аккаунта Google на этом устройстве не удалось.',
    retry: { label: 'Выйти из Google', run: () => void disconnect() },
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
      // Connected meanwhile: the section shows that connection now.
      if (e instanceof AlreadyConnected) return;
      // Trying again does not help before mael is updated.
      show({ text: connectProblem(e), retry: e instanceof UpdateNeeded ? undefined : { label: 'Попробовать снова', run: () => void begin() } }, 'off');
    }
  };

  const cancel = (offer: Offer) => run('cancel', async () => {
    try {
      await offer.cancel();
    } catch (e) {
      if (e instanceof NotSignedOut) show(notSignedOut(), 'off');
    }
    if (live.current.mounted) setStep({ kind: 'idle' });
  });

  const connect = async (offer: Offer) => {
    if (live.current.step.kind !== 'offer' || screen.get().busy || screen.get().leaving) return;
    setStep({ kind: 'idle' });
    live.current.step = { kind: 'idle' };
    screen.set({ making: offer });
    try {
      await offer.connect();
    } catch (e) {
      // Ended by "Отключить", or by a connection another tab made: that connection shows, nothing to say.
      if (!aborted(e) && !(e instanceof AlreadyConnected)) show({ text: connectProblem(e) }, 'off');
    } finally {
      if (screen.get().making === offer) screen.set({ making: null });
    }
  };

  /**
   * Also while another action runs: disconnect() ends a sign-in or an exchange itself. `asked`: the
   * connection the person confirmed; when its account is known, nothing but that one is disconnected.
   */
  const disconnect = async (asked?: string) => {
    if (screen.get().leaving) return;
    const began = connectionOf(sync.view());
    screen.set({ leaving: true, problem: null });
    const elsewhere = () => {
      const now = sync.view();
      // Not connected any more by now: there is nothing to disconnect, and nothing to say.
      if (connectionOf(now) === 'off') return;
      show({
        text: 'Пространство теперь подключено к ' + (now.account?.email ?? 'другому аккаунту') + '. Чтобы отключить его, нажмите «Отключить» ещё раз.',
      }, connectionOf(now));
    };
    try {
      const now = sync.view();
      if (asked !== undefined && now.account && !same(asked, connectionOf(now))) return elsewhere();
      await sync.disconnect(asked?.startsWith('on:') && asked.length > 3 ? asked.slice(3) : undefined);
    } catch (e) {
      // Another tab connected another account meanwhile: nothing was disconnected, and the section shows it.
      if (e instanceof AlreadyConnected) return elsewhere();
      // NotSignedOut: disconnected ('off' is its own outcome), only the sign-out failed. Any other failure
      // leaves the connection as it was, and "Отключить" itself is the way to try again; once another tab
      // changed it, nobody is told.
      if (e instanceof NotSignedOut) show(signOutAgain(), began, 'off');
      else show({ text: 'Не удалось отключить синхронизацию. Попробуйте ещё раз.' }, began);
    } finally {
      screen.set({ leaving: false });
    }
  };

  /**
   * A confirmed disconnect disconnects. Only when another tab connected another account than the one
   * asked about meanwhile, it does nothing but say so: disconnecting that one takes a fresh press.
   */
  const confirmDisconnect = () => {
    // Pressed while connecting, before the view knows the account: the connection being made, to the
    // offer's account. Another tab may connect another account meanwhile; this question is not about that one.
    const shown = connectionOf(sync.view());
    const making = screen.get().making;
    const asked = making && (shown === 'off' || shown === 'on:') ? 'on:' + making.account.id : shown;
    ui.open({
      type: 'confirm',
      title: 'Отключить синхронизацию?',
      message: 'Синхронизация остановится только на этом устройстве. Заметки останутся здесь, а отправленное — в Google Drive.'
        + (sync.view().status.unsent > 0 ? ' Отправка последних изменений ещё не подтверждена: на этом устройстве они останутся.' : ''),
      confirmLabel: 'Отключить',
      destructive: true,
      onConfirm: () => void disconnect(asked),
    });
  };

  const signIn = () => run('signin', async () => {
    const stop = new AbortController();
    const began = connectionOf(sync.view());
    live.current.signIn = stop;
    try {
      await sync.signIn(stop.signal);
    } catch (e) {
      if (aborted(e) || stop.signal.aborted) return;
      const email = sync.view().account?.email;
      show(e instanceof WrongAccount
        ? { text: email ? 'Это другой аккаунт. Войдите в ' + email + ': к нему подключено пространство.' : 'Это другой аккаунт. Войдите в тот, к которому подключено пространство.', state: 'signin' }
        : { text: connectProblem(e), state: 'signin' }, began);
    } finally {
      if (live.current.signIn === stop) live.current.signIn = null;
    }
  });

  const syncNow = () => run('sync', () => sync.sync().catch(() => {}));

  /** Null when the store has no such page to open. */
  const title = (id: string) => {
    const notes = ui.store.getSnapshot().notes;
    if (!Object.hasOwn(notes, id)) return null;
    return notes[id].title.trim() || firstLine(notes[id]) || untitled;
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

  if (!connected && step.kind === 'offer') {
    const { offer } = step;
    return (
      <View key="offer" style={styles.card} accessibilityLiveRegion="polite">
        <Heading at={heading} style={styles.strong}>{offer.account.email}</Heading>
        <Text style={text.body}>
          На этом устройстве {pages(offer.here)}, {cloudCount(offer)}.
        </Text>
        {offer.partial && (
          <Text style={styles.note}>Сейчас не удалось точно посчитать страницы в Google Drive. Подключить можно и так.</Text>
        )}
        <Text style={styles.note}>Страницы в корзине не посчитаны, но синхронизируются тоже.</Text>
        {(offer.cloud > 0 || offer.partial) && (
          <Text style={styles.note}>
            Страницы объединятся: если страница здесь и в облаке различается, может появиться её копия. Удалённые насовсем страницы могут вернуться.
          </Text>
        )}
        {problemView}
        <View style={styles.actions}>
          <Button label="Подключить" kind="primary" disabled={held} onPress={() => void connect(offer)} />
          <Button label="Отмена" disabled={held} onPress={() => void cancel(offer)} />
        </View>
      </View>
    );
  }

  if (!connected) {
    const asking = step.kind === 'asking';
    return (
      <View key="start" style={styles.card}>
        <Heading at={heading} style={text.body}>Заметки будут одинаковыми на всех устройствах, где вы подключите тот же аккаунт Google.</Heading>
        <Text style={styles.note}>
          Заметки, в том числе из корзины, будут храниться в вашем Google Drive, в папке «mael». Они не защищены сквозным шифрованием: технически Google может их прочитать.
        </Text>
        {asking && <Text style={styles.note} accessibilityLiveRegion="polite">Войдите в Google в открывшемся окне. Потом mael посчитает страницы здесь и в облаке.</Text>}
        {problemView}
        <View style={styles.actions}>
          <Button label="Подключить Google Drive" kind="primary" disabled={asking || held} onPress={() => void begin()} />
          {asking && <Button label="Отмена" onPress={() => step.stop.abort()} />}
        </View>
      </View>
    );
  }

  // Confirmed, and storage does not show the connection yet.
  const words = making && view.status.state === 'off'
    ? { title: 'Подключение…', detail: '', step: null, attention: false, alarm: false } as const
    : syncWords(view.status, title);
  const damagedPage = view.status.page;
  // The window's part: once signed in, signIn() still waits for the exchange, and nothing is to cancel.
  const signingIn = busy === 'signin' && view.status.state === 'signin';
  return (
    <View key="connected" style={styles.card}>
      <Heading at={heading} style={styles.strong}>{view.account ? 'Google Drive · ' + view.account.email : 'Google Drive'}</Heading>
      <View accessibilityLiveRegion="polite" style={styles.status}>
        <Text style={[styles.strong, words.alarm && { color: color.dangerText }]}>{words.title}</Text>
        {!!words.detail && <Text style={styles.note}>{words.detail}</Text>}
        <Text style={text.small}>{lastSynced(view.status.synced, Date.now())}</Text>
      </View>
      {signingIn && <Text style={styles.note} accessibilityLiveRegion="polite">Войдите в Google в открывшемся окне.</Text>}
      {problemView}
      <View style={styles.actions}>
        {words.step === 'signin' && <Button label="Войти снова" kind="primary" disabled={held} onPress={() => void signIn()} />}
        {signingIn && <Button label="Отмена" onPress={() => live.current.signIn?.abort()} />}
        {words.step === 'page' && damagedPage && <Button label="Открыть страницу" kind="primary" onPress={() => openPage(damagedPage)} />}
        {words.step === 'archive' && <Button label="Открыть архив" onPress={openArchive} />}
        {words.step !== 'signin' && <Button label="Синхронизировать сейчас" disabled={held || !!making} onPress={() => void syncNow()} />}
        <Button label="Отключить" disabled={leaving} onPress={() => confirmDisconnect()} />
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

/**
 * The pages in the cloud, as far as they could be counted. An incomplete count is neither the whole nor
 * a lower bound: a file not read may trash pages counted, or add others.
 */
function cloudCount(offer: Offer): string {
  if (!offer.partial) return 'в Google Drive ' + (offer.cloud ? pages(offer.cloud) : 'страниц пока нет');
  if (!offer.cloud) return 'а сколько их в Google Drive, сейчас посчитать не удалось';
  return 'в Google Drive по прочитанным файлам ' + pages(offer.cloud);
}

/** What went wrong with a sign-in or a count, in words: never the error's own text. */
function connectProblem(e: unknown): string {
  if (e instanceof CloudError && e.kind === 'offline') return 'Нет связи с Google. Проверьте интернет и попробуйте ещё раз.';
  // The web sign-in's own words for a window the browser did not open.
  if (e instanceof CloudError && e.kind === 'auth' && e.message === 'Google sign-in window was blocked') return 'Разрешите всплывающие окна для этого сайта и нажмите ещё раз.';
  if (e instanceof CloudError && e.kind === 'auth') return 'Google не дал доступ к Drive. Разрешите доступ в окне Google и попробуйте ещё раз.';
  if (e instanceof CloudError && e.kind === 'full') return 'В Google Drive закончилось место.';
  if (e instanceof UpdateNeeded) return 'В Google Drive есть данные новой версии приложения. Обновите mael, чтобы подключить синхронизацию.';
  if (e instanceof CloudError) return 'Не удалось связаться с Google Drive. Попробуйте ещё раз.';
  // Not the cloud: this device's own storage did not answer.
  return 'Не удалось прочитать или сохранить данные на этом устройстве. Попробуйте ещё раз.';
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
