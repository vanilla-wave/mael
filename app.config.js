// Native Google sign-in on top of app.json. Client ids come from the build environment; none
// lives in the repository. Without one the build is the same app with sign-in unavailable.
const { withPodfile } = require('expo/config-plugins');
const { mergeContents } = require('@expo/config-plugins/build/utils/generateCode');

const GOOGLE_SIGN_IN = 'react-native-nitro-google-signin';

// GoogleSignIn for iOS pulls AppCheckCore, GoogleUtilities and RecaptchaInterop, which need modular
// headers with Expo's static pods. The library's plugin adds these lines under this tag, but only
// together with a client id; nitro is linked in every iOS build, so they are added here too.
// nitro asks for GoogleSignIn ~> 10.0 and there is no Podfile.lock in the repository, so the two pods
// nativeSignIn.ts relies on are pinned: GoogleSignIn (one pending operation at a time) and AppAuth
// (invalid_grant in its error text). Raise them together with a native build and a look at both.
const GOOGLE_SIGN_IN_PODS = { GoogleSignIn: '10.1.0', AppAuth: '3.0.0' };

const withGooglePods = (config) =>
  withPodfile(config, (config) => {
    const result = mergeContents({
      tag: `${GOOGLE_SIGN_IN}-google-pods`,
      src: config.modResults.contents,
      newSrc: [
        "  pod 'AppCheckCore', :modular_headers => true",
        "  pod 'GoogleUtilities', :modular_headers => true",
        "  pod 'RecaptchaInterop', :modular_headers => true",
        ...Object.entries(GOOGLE_SIGN_IN_PODS).map(([pod, version]) => `  pod '${pod}', '${version}'`),
      ].join('\n'),
      anchor: /use_native_modules/,
      offset: 0,
      comment: '#',
    });
    config.modResults.contents = result.contents;
    return config;
  });

/** com.googleusercontent.apps.<id> for <id>.apps.googleusercontent.com: the callback scheme GoogleSignIn needs. */
function reversedClientId(clientId) {
  const match = /^([a-z0-9-]+)\.apps\.googleusercontent\.com$/.exec(clientId);
  if (!match) throw new Error('EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID is not an iOS OAuth client id');
  return `com.googleusercontent.apps.${match[1]}`;
}

module.exports = Object.assign(({ config }) => {
  const iosClientId = process.env.EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID;
  const plugins = [...(config.plugins ?? []), withGooglePods];
  if (iosClientId) plugins.push([GOOGLE_SIGN_IN, { iosUrlScheme: reversedClientId(iosClientId) }]);
  return { ...config, plugins };
}, { GOOGLE_SIGN_IN_PODS });
