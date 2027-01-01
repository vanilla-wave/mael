// Sync in the phone app. Metro picks this file over startSync.ts on iOS and Android.
import { AppState } from 'react-native';
import { File, Paths } from 'expo-file-system';
import Storage from 'expo-sqlite/kv-store';
import { newId, type Backend } from './core';
import { cloudSync, type CloudSync } from './sync/connection';
import { mobileGoogleSignIn } from './sync/google/mobile';
import { markedPlace } from './sync/place';

const memory = {
  getItem: (key: string) => Storage.getItemSync(key),
  setItem: (key: string, value: string) => Storage.setItemSync(key, value),
  removeItem: (key: string) => void Storage.removeItemSync(key),
};

/** Starts sync for the notebook on `backend`, the store's own. Without a sign-in in this build nothing starts. */
export function startSync(backend: Backend): CloudSync {
  // Read here, so that Expo inlines the ids at build time.
  const signIn = mobileGoogleSignIn({
    iosClientId: process.env.EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID,
    webClientId: process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID,
  });
  const sync = cloudSync({
    backend,
    signIn,
    memory,
    alone: true,
    // Caches travel in no backup (iOS) and no transfer (Android): a restored phone is another place.
    engine: { place: signIn.available ? markedPlace(() => new File(Paths.cache, 'mael-place'), newId) : null },
  });
  // The phone tells no network change without another library: coming to the front wakes it.
  if (sync.available) AppState.addEventListener('change', (state) => state === 'active' && sync.wake());
  return sync;
}
