import { useEffect, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { X } from '../icons';
import { useSaveStatus, useUi } from './context';
import { IconButton, Tap } from './primitives';
import { desktop, font, isWeb, themed, useTheme } from './theme';
import { useOffline } from './useOffline';

function useWaitingWorker() {
  const ready = useOffline() === 'ready';
  const [worker, setWorker] = useState<ServiceWorker | null>(null);
  useEffect(() => {
    if (!ready || !isWeb || desktop) return;
    let disposed = false;
    let checking = false;
    let registration: ServiceWorkerRegistration | undefined;
    let installing: ServiceWorker | null = null;
    const check = () => {
      if (registration?.active && registration.waiting) setWorker(registration.waiting);
      else setWorker(old => old?.state === 'redundant' ? null : old);
    };
    const watch = () => {
      installing?.removeEventListener('statechange', check);
      installing = registration?.installing ?? null;
      installing?.addEventListener('statechange', check);
      check();
    };
    const refresh = async () => {
      // Focus and visibilitychange can arrive together when switching tabs.
      if (!registration || document.hidden || registration.installing || checking) return;
      checking = true;
      try { await registration.update(); }
      catch { /* A failed check does not invalidate the existing offline app. */ }
      finally { checking = false; }
    };
    void navigator.serviceWorker.ready.then(reg => {
      if (disposed) return;
      registration = reg;
      reg.addEventListener('updatefound', watch);
      watch();
      window.addEventListener('focus', refresh);
      window.addEventListener('online', refresh);
      document.addEventListener('visibilitychange', refresh);
    });
    return () => {
      disposed = true;
      registration?.removeEventListener('updatefound', watch);
      installing?.removeEventListener('statechange', check);
      window.removeEventListener('focus', refresh);
      window.removeEventListener('online', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [ready]);
  return worker;
}

// Only the requesting tab waits for activation. No global controllerchange
// reload: another tab may still have a draft or a modal open.
function activate(worker: ServiceWorker) {
  return new Promise<'ready' | 'tabs' | 'failed'>(resolve => {
    const { port1, port2 } = new MessageChannel();
    const timer = setTimeout(() => done('failed'), 10000);
    function done(result: 'ready' | 'tabs' | 'failed') {
      clearTimeout(timer);
      worker.removeEventListener('statechange', check);
      port1.close();
      resolve(result);
    }
    function check() {
      if (worker.state === 'activated') done('ready');
      if (worker.state === 'redundant') done('failed');
    }
    if (worker.state === 'activated') return done('ready');
    port1.onmessage = event => done(event.data === 'tabs' ? 'tabs' : 'failed');
    worker.addEventListener('statechange', check);
    try {
      worker.postMessage('listy-apply-update', [port2]);
    } catch {
      done('failed');
    }
  });
}

export default function UpdateBanner() {
  const worker = useWaitingWorker();
  const [dismissed, dismiss] = useState<ServiceWorker | null>(null);
  if (!worker || worker === dismissed) return null;
  return <UpdatePrompt worker={worker} onDismiss={() => dismiss(worker)} />;
}

function UpdatePrompt({ worker, onDismiss }: { worker: ServiceWorker; onDismiss(): void }) {
  const [busy, setBusy] = useState(false);
  const [hint, setHint] = useState('');
  const { store } = useUi();
  const { color } = useTheme();
  const styles = useStyles();
  const status = useSaveStatus();
  const apply = async () => {
    setBusy(true);
    try {
      await store.flush();
      if (store.status() !== 'saved') return setHint('');
      const result = await activate(worker);
      if (result === 'tabs') return setHint('Закройте другие вкладки «Листов» и попробуйте снова.');
      if (result !== 'ready') return setHint('Не удалось обновить. Закройте все вкладки «Листов» и откройте заново.');
      // The user could have continued typing while the worker was starting.
      if (store.status() !== 'saved') return setHint('Версия готова. Нажмите «Обновить» после сохранения.');
      window.location.reload();
    } catch {
      setHint('Не удалось обновить. Попробуйте ещё раз.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={styles.notice}>
      <Text accessibilityLiveRegion="polite" style={styles.message}>
        {busy ? 'Обновляем приложение…'
          : status === 'error' ? 'Сначала сохраните изменения.'
          : hint || 'Доступна новая версия'}
      </Text>
      <Tap accessibilityRole="button" disabled={busy} onPress={apply}
        style={({ pressed, hovered }) => [styles.action, (pressed || hovered) && { backgroundColor: color.hoverMain }]}>
        <Text style={styles.label}>Обновить</Text>
      </Tap>
      <IconButton label="Отложить обновление" disabled={busy} onPress={onDismiss}>
        <X size={16} color={color.textMuted} />
      </IconButton>
    </View>
  );
}

const useStyles = themed(({ color }) => StyleSheet.create({
  notice: {
    flexDirection: 'row', alignItems: 'center', paddingLeft: 14, paddingRight: 6, paddingVertical: 4,
    backgroundColor: color.notice, gap: 6, borderBottomColor: color.outline, borderBottomWidth: StyleSheet.hairlineWidth,
  },
  message: { flex: 1, fontFamily: font.regular, fontSize: 13, color: color.noticeText },
  action: { minHeight: 32, paddingHorizontal: 8, borderRadius: 6, justifyContent: 'center' },
  label: { fontFamily: font.semibold, fontSize: 13, color: color.brand },
}));
