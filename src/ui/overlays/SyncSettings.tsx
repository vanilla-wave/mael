// The sync section of the workspace settings. Whether the notebook is connected, and how sync goes, is
// what view() says; this screen keeps only the steps of the person's own actions: a sign-in with its
// count, an offer waiting for "Подключить", and which button's action runs.

import { useEffect, useRef, useState } from 'react';
import { Linking, StyleSheet, Text, View } from 'react-native';
import { firstLine } from '../../core/search';
import { AlreadyConnected, NotSignedOut, WrongAccount, type CloudSync, type Offer } from '../../sync/connection';
import { CloudError } from '../../sync/provider';
import { useUi } from '../context';
import { Button, Tap } from '../primitives';
import { lastSynced, pages, syncWords } from '../syncText';
import { font, themed, untitled, useTheme } from '../theme';
import { useSyncView } from '../useSync';

const PERMISSIONS = 'https://myaccount.google.com/permissions';

type Step =
  | { kind: 'idle' }
  /** The sign-in window and then the count; closing the settings aborts it. */
  | { kind: 'asking'; stop: AbortController }
  | { kind: 'offer'; offer: Offer; stop: AbortController }
  /** "Подключить" was pressed: from here on the way back is "Отключить". */
  | { kind: 'connecting' };

type Busy = null | 'cancel' | 'sync' | 'signin' | 'disconnect';
type Problem = { text: string; retry?: { label: string; run: () => void } };

const aborted = (e: unknown) => (e as { name?: unknown } | null)?.name === 'AbortError';

/** `reveal`: the offer appeared; the settings bring the section into sight. */
export function SyncSection({ sync, reveal }: { sync: CloudSync; reveal?: () => void }) {
  const ui = useUi();
  const styles = useStyles();
  const { color, text } = useTheme();
  const view = useSyncView(sync)!;
  const [step, setStep] = useState<Step>({ kind: 'idle' });
  const [busy, setBusy] = useState<Busy>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  // What runs now, for a second tap that comes before the screen shows the first, and for the close.
  const live = useRef({ step, busy: busy as Busy, signIn: null as AbortController | null, mounted: true });
  live.current.step = step;

  // The sign-in window has to open within the click: get it ready now. A failure only means the window
  // may need a second press.
  useEffect(() => {
    sync.prepare().catch(() => {});
    const current = live.current;
    current.mounted = true;
    return () => {
      current.mounted = false;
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

  const show = (next: Problem | null) => live.current.mounted && setProblem(next);
  /** Runs one button's action at a time; its buttons are disabled meanwhile. */
  const run = async (what: Exclude<Busy, null>, action: () => Promise<void>) => {
    if (live.current.busy) return;
    live.current.busy = what;
    setBusy(what);
    setProblem(null);
    try {
      await action();
    } finally {
      live.current.busy = null;
      if (live.current.mounted) setBusy(null);
    }
  };

  const signOutAgain = (): Problem => ({
    text: 'Синхронизация выключена, но выйти из аккаунта Google на этом устройстве не удалось.',
    retry: { label: 'Выйти из Google', run: () => void disconnect() },
  });

  const begin = async () => {
    if (live.current.step.kind !== 'idle' || live.current.busy) return;
    const stop = new AbortController();
    setProblem(null);
    setStep({ kind: 'asking', stop });
    live.current.step = { kind: 'asking', stop };
    try {
      const offer = await sync.preview(stop.signal);
      if (stop.signal.aborted) return;
      setStep({ kind: 'offer', offer, stop });
      // After it is laid out, so that its buttons count.
      setTimeout(() => live.current.mounted && reveal?.(), 0);
    } catch (e) {
      if (!live.current.mounted) return;
      setStep({ kind: 'idle' });
      if (aborted(e) || stop.signal.aborted) return;
      if (e instanceof AlreadyConnected) return show({ text: 'Пространство уже подключено, например в другой вкладке.' });
      show({ text: connectProblem(e), retry: { label: 'Попробовать снова', run: () => void begin() } });
    }
  };

  const cancel = (offer: Offer) => run('cancel', async () => {
    try {
      await offer.cancel();
    } catch (e) {
      if (e instanceof NotSignedOut) show({
        text: 'Подключение отменено, но выйти из аккаунта Google на этом устройстве не удалось.',
        retry: { label: 'Выйти из Google', run: () => void disconnect() },
      });
    }
    if (live.current.mounted) setStep({ kind: 'idle' });
  });

  const connect = async (offer: Offer) => {
    if (live.current.step.kind !== 'offer' || live.current.busy) return;
    setStep({ kind: 'connecting' });
    live.current.step = { kind: 'connecting' };
    try {
      await offer.connect();
    } catch (e) {
      // Ended by "Отключить", or by a connection another tab made to this account: nothing to say.
      if (!aborted(e)) {
        show(e instanceof AlreadyConnected
          ? { text: 'Пространство уже подключено к другому аккаунту Google, например в другой вкладке.' }
          : { text: 'Не удалось подключить синхронизацию. Попробуйте ещё раз.' });
      }
    }
    if (live.current.mounted) setStep({ kind: 'idle' });
  };

  const disconnect = () => run('disconnect', async () => {
    try {
      await sync.disconnect();
    } catch (e) {
      show(e instanceof NotSignedOut ? signOutAgain() : {
        text: 'Не удалось отключить синхронизацию.',
        retry: { label: 'Попробовать снова', run: () => void disconnect() },
      });
    }
  });

  const confirmDisconnect = () => ui.open({
    type: 'confirm',
    title: 'Отключить синхронизацию?',
    message: 'Заметки останутся на этом устройстве и в Google Drive. Синхронизация остановится только на этом устройстве.',
    confirmLabel: 'Отключить',
    destructive: true,
    onConfirm: () => void disconnect(),
  });

  const signIn = () => run('signin', async () => {
    const stop = new AbortController();
    live.current.signIn = stop;
    try {
      await sync.signIn(stop.signal);
    } catch (e) {
      if (aborted(e) || stop.signal.aborted) return;
      const email = sync.view().account?.email;
      show(e instanceof WrongAccount
        ? { text: email ? 'Это другой аккаунт. Войдите в ' + email + ': к нему подключено пространство.' : 'Это другой аккаунт. Войдите в тот, к которому подключено пространство.' }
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
  const openPage = (id: string) => {
    ui.close();
    ui.selectNote(id);
  };

  const problemView = problem && (
    <View style={styles.problem} accessibilityRole="alert">
      <Text style={[text.body, { color: color.dangerText }]}>{problem.text}</Text>
      {problem.retry && <Button label={problem.retry.label} onPress={problem.retry.run} disabled={!!busy} style={styles.self} />}
    </View>
  );

  const connected = view.status.state !== 'off' || step.kind === 'connecting';

  if (!connected && step.kind === 'offer') {
    const { offer } = step;
    return (
      <View style={styles.card}>
        <Text style={styles.strong}>{offer.account.email}</Text>
        <Text style={text.body}>
          На этом устройстве {pages(offer.here)}, в Google Drive {offer.cloud ? pages(offer.cloud) : 'страниц пока нет'}.
        </Text>
        {offer.cloud > 0 && (
          <Text style={styles.note}>
            Страницы объединятся, ничего не перезапишется: если страницу меняли в двух местах, появится её копия. Удалённые насовсем страницы могут вернуться.
          </Text>
        )}
        {problemView}
        <View style={styles.actions}>
          <Button label="Подключить" kind="primary" disabled={!!busy} onPress={() => void connect(offer)} />
          <Button label="Отмена" disabled={!!busy} onPress={() => void cancel(offer)} />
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
          Заметки будут храниться в вашем Google Drive, в папке «mael». Они не защищены сквозным шифрованием: технически Google может их прочитать.
        </Text>
        {asking && <Text style={styles.note} accessibilityLiveRegion="polite">Войдите в Google в открывшемся окне. Потом mael посчитает страницы здесь и в облаке.</Text>}
        {problemView}
        <View style={styles.actions}>
          <Button label="Подключить Google Drive" kind="primary" disabled={asking || !!busy} onPress={() => void begin()} />
          {asking && <Button label="Отмена" onPress={() => step.stop.abort()} />}
        </View>
      </View>
    );
  }

  // Confirmed, and storage does not show the connection yet.
  const words = step.kind === 'connecting' && view.status.state === 'off'
    ? { title: 'Подключение…', detail: '', step: null, attention: false, alarm: false }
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
      {problemView}
      <View style={styles.actions}>
        {words.step === 'signin' && <Button label="Войти снова" kind="primary" disabled={!!busy} onPress={() => void signIn()} />}
        {words.step === 'page' && damagedPage && <Button label="Открыть страницу" kind="primary" onPress={() => openPage(damagedPage)} />}
        {words.step !== 'signin' && <Button label="Синхронизировать сейчас" disabled={!!busy || step.kind === 'connecting'} onPress={() => void syncNow()} />}
        <Button label="Отключить" disabled={!!busy} onPress={confirmDisconnect} />
      </View>
      <View style={styles.revoke}>
        <Tap accessibilityRole="link" accessibilityLabel="Отозвать доступ в аккаунте Google"
          onPress={() => void Linking.openURL(PERMISSIONS).catch(() => ui.toast('Не удалось открыть ссылку'))}>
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
