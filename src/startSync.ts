// Sync in the web app and in the Electron window. React Native resolves startSync.native.ts instead.
import type { Backend } from './core';
import { cloudSync, type CloudSync } from './sync/connection';
import { desktopGoogleSignIn } from './sync/google/desktop';
import { preloadGoogleSignIn, webGoogleSignIn } from './sync/google/webSignIn';

function localStorageOrNull(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/** Starts sync for the notebook on `backend`, the store's own. Without a sign-in in this build nothing starts. */
export function startSync(backend: Backend): CloudSync {
  // The desktop window has no network: its main process signs in and sends every Drive request.
  const desktop = desktopGoogleSignIn();
  const sync = cloudSync({
    backend,
    // Read here, so that Expo inlines the id at build time.
    signIn: desktop ?? webGoogleSignIn({ clientId: process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID }),
    prepare: desktop ? undefined : preloadGoogleSignIn,
    // One window: no other tab shares its sign-in.
    alone: !!desktop,
    memory: localStorageOrNull(),
    // The desktop window knows where it runs; a browser does not.
    engine: { place: desktop ? (globalThis as { maelPlace?: string }).maelPlace ?? null : null },
  });
  if (sync.available) {
    const wake = () => sync.wake();
    globalThis.document?.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') wake();
    });
    globalThis.addEventListener?.('online', wake);
    // A window another one covers stays "visible" on Windows and Linux: coming back to it is a focus.
    globalThis.addEventListener?.('focus', wake);
  }
  // For the browser test, which connects through this object while no screen offers it; only in a
  // build made with the variable set, and absent from the bundle otherwise.
  if (process.env.EXPO_PUBLIC_MAEL_SYNC_HANDLE === '1') (globalThis as { maelSync?: CloudSync }).maelSync = sync;
  return sync;
}
