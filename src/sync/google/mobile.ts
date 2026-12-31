// The phone app's GoogleSignIn. Nothing native is touched until the build has a client id, so the
// app opens unchanged in Expo Go and in builds without one: `available` is then false.
import { isRunningInExpoGo, requireOptionalNativeModule } from 'expo';
import Storage from 'expo-sqlite/kv-store';
import { Platform } from 'react-native';
import { androidGoogle, iosGoogle, nativeGoogleSignIn, type GoogleAuthModule, type NativeGoogle, type NitroSignIn } from './nativeSignIn';
import type { GoogleSignIn } from './signin';

function nativeLayer(): NativeGoogle | null {
  if (isRunningInExpoGo()) return null;
  // Inlined by Expo at build time; set in the build environment, never in the repository.
  const web = process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID ?? '';
  const ios = process.env.EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID ?? '';
  if (Platform.OS === 'android') {
    // Play services identify the app by its package and signing key, registered as an Android
    // client of the same Google project; the web client id marks a build made for that project.
    if (!web) return null;
    const module = requireOptionalNativeModule<GoogleAuthModule>('MaelGoogleAuth');
    return module && androidGoogle(module);
  }
  if (Platform.OS === 'ios') {
    if (!ios) return null;
    return iosGoogle(() => require('react-native-nitro-google-signin').GoogleOneTapSignIn as NitroSignIn, { ios, web });
  }
  return null;
}

/** Notes stay in the notebook's database; this one holds only the remembered account. */
const storage = {
  getItem: (key: string) => Storage.getItemSync(key),
  setItem: (key: string, value: string) => Storage.setItemSync(key, value),
  removeItem: (key: string) => void Storage.removeItemSync(key),
};

export function mobileGoogleSignIn(): GoogleSignIn {
  return nativeGoogleSignIn({ native: nativeLayer(), storage });
}
