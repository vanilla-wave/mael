import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { StatusBar } from 'expo-status-bar';
import { useFonts } from 'expo-font';
import { Inter_400Regular } from '@expo-google-fonts/inter/400Regular';
import { Inter_500Medium } from '@expo-google-fonts/inter/500Medium';
import { Inter_600SemiBold } from '@expo-google-fonts/inter/600SemiBold';
import { Inter_700Bold } from '@expo-google-fonts/inter/700Bold';
import { localBackend, openStoreWith, type Store } from './src/core';
import type { CloudSync } from './src/sync/connection';
import { seed } from './src/seed';
import { startSync } from './src/startSync';
import { BrandMark, Button } from './src/ui/primitives';
import { themed, useTheme, font } from './src/ui/theme';
import { PreferencesProvider } from './src/ui/Preferences';
import { openNoteLink } from './src/ui/usePageHistory';
import { SyncContext } from './src/ui/useSync';
import Workspace from './src/ui/Workspace';

type Boot = { status: 'loading' } | { status: 'ready'; store: Store } | { status: 'failed'; error: unknown };

export default function App() {
  return <PreferencesProvider><Application /></PreferencesProvider>;
}

function Application() {
  const styles = useStyles();
  const { color, dark } = useTheme();
  const [fontsLoaded, fontError] = useFonts({ Inter_400Regular, Inter_500Medium, Inter_600SemiBold, Inter_700Bold });
  const [boot, setBoot] = useState<Boot>({ status: 'loading' });
  const [sync, setSync] = useState<CloudSync | null>(null);

  const load = useCallback(() => {
    setBoot({ status: 'loading' });
    // The store and sync share one backend: sync hears this tab's saves from it.
    const backend = localBackend();
    openStoreWith(seed, backend).then(
      (store) => {
        if (store.storageState() === 'ready') openNoteLink(store);
        setBoot({ status: 'ready', store });
        // Only once the notebook is open and storage read: sync never delays it, nor exchanges what the
        // error screen promises to leave as it is.
        let begun = false;
        const begin = () => {
          if (begun || store.storageState() === 'unavailable') return;
          begun = true;
          unsubscribe?.();
          setSync(startSync(backend));
        };
        let unsubscribe: (() => void) | undefined;
        unsubscribe = store.subscribe(begin);
        begin();
      },
      (error) => setBoot({ status: 'failed', error }),
    );
  }, []);
  useEffect(load, [load]);

  const fontsReady = fontsLoaded || !!fontError;

  return (
    <SafeAreaProvider style={styles.root}>
      <StatusBar style={dark ? "light" : "dark"} />
      {boot.status === 'ready' && fontsReady ? (
        <Notebook store={boot.store} sync={sync} />
      ) : boot.status === 'failed' ? (
        <View style={styles.center}>
          <BrandMark size={40} />
          <Text style={styles.title}>Не удалось открыть заметки</Text>
          <Text style={styles.message}>
            {boot.error instanceof Error ? boot.error.message : 'Хранилище на устройстве недоступно.'}
          </Text>
          <Button kind="primary" label="Попробовать снова" onPress={load} />
        </View>
      ) : (
        <View style={styles.center}>
          <BrandMark size={40} />
          <ActivityIndicator color={color.textFaint} style={styles.spinner} />
        </View>
      )}
    </SafeAreaProvider>
  );
}

function Notebook({ store, sync }: { store: Store; sync: CloudSync | null }) {
  const styles = useStyles();
  const state = useSyncExternalStore(store.subscribe, store.storageState, store.storageState);
  // The screens show sync only when this build has a sign-in; before sync starts they show none.
  if (state !== 'unavailable') return <SyncContext.Provider value={sync}><Workspace store={store} /></SyncContext.Provider>;
  return (
    <View style={styles.center} accessibilityRole="alert">
      <BrandMark size={40} />
      <Text style={styles.title}>Не удалось прочитать заметки</Text>
      <Text style={styles.message}>
        Проверьте доступ к локальному хранилищу. Данные на устройстве не изменены.
      </Text>
      <Button kind="primary" label="Попробовать снова" onPress={store.retry} />
    </View>
  );
}

const useStyles = themed(({ color }) => StyleSheet.create({
  root: { flex: 1, backgroundColor: color.canvas },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 10, padding: 32, backgroundColor: color.canvas },
  title: { fontFamily: font.semibold, fontSize: 17, color: color.text, marginTop: 8 },
  message: { fontFamily: font.regular, fontSize: 14, color: color.textMuted, textAlign: 'center', marginBottom: 10, maxWidth: 360 },
  spinner: { marginTop: 18 },
}));
