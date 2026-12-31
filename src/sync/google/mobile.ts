// The phone app's GoogleSignIn. Nothing native is touched until the build has a client id, so the
// app opens unchanged in Expo Go and in builds without one: `available` is then false.
import { isRunningInExpoGo, requireOptionalNativeModule } from 'expo';
import Storage from 'expo-sqlite/kv-store';
import { Platform } from 'react-native';
import { androidGoogle, iosGoogle, nativeGoogleSignIn, type GoogleAuthModule, type NativeGoogle, type NitroSignIn } from './nativeSignIn';
import type { GoogleSignIn } from './signin';

export type MobileGoogleSignInOptions = {
  /**
   * `process.env.EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID` at the call site so Expo inlines it at build time.
   * Set in the build environment, never in the repository. Empty or missing: unavailable on iOS.
   */
  iosClientId: string | undefined;
  /**
   * `process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID`. Android sends no client id: Play services know
   * the app by its package and signing key, registered as an Android client of the same Google
   * project. This one marks a build made for that project. Empty or missing: unavailable on Android.
   */
  webClientId: string | undefined;
};

function nativeLayer({ iosClientId: ios = '', webClientId: web = '' }: MobileGoogleSignInOptions): NativeGoogle | null {
  if (isRunningInExpoGo()) return null;
  if (Platform.OS === 'android') {
    if (!web) return null;
    const module = requireOptionalNativeModule<GoogleAuthModule>('MaelGoogleAuth');
    return module && androidGoogle(module);
  }
  if (Platform.OS === 'ios') {
    if (!ios) return null;
    return iosGoogle(async () => (await import('react-native-nitro-google-signin')).GoogleOneTapSignIn as NitroSignIn, { ios, web });
  }
  return null;
}

/** Notes stay in the notebook's database; this one holds only the remembered account. */
const storage = {
  getItem: (key: string) => Storage.getItemSync(key),
  setItem: (key: string, value: string) => Storage.setItemSync(key, value),
  removeItem: (key: string) => void Storage.removeItemSync(key),
};

let instance: GoogleSignIn | null = null;

/**
 * The app's one GoogleSignIn. The native session is one per process, so every call returns the
 * object the first call made. The ids are build constants: a later call with other ids gets the first.
 */
export function mobileGoogleSignIn(options: MobileGoogleSignInOptions): GoogleSignIn {
  instance ??= nativeGoogleSignIn({ native: nativeLayer(options), storage });
  return instance;
}
