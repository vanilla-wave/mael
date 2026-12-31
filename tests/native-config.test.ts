// The Expo config of native builds, and the workflow that builds them.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const read = (path: string) => readFileSync(join(__dirname, '..', path), 'utf8');
const appJson = JSON.parse(read('app.json'));
const pkg = JSON.parse(read('package.json'));
const appConfig: (context: { config: any }) => any = require('../app.config.js');

function configWith(env: Record<string, string | undefined>) {
  const saved = { ...process.env };
  Object.assign(process.env, env);
  for (const [key, value] of Object.entries(env)) if (value === undefined) delete process.env[key];
  try {
    return appConfig({ config: structuredClone(appJson.expo) });
  } finally {
    process.env = saved;
  }
}

const pluginNames = (config: any) => config.plugins.map((p: unknown) => (Array.isArray(p) ? p[0] : p));

test('without a client id the config is app.json plus the pods GoogleSignIn needs', () => {
  const config = configWith({ EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID: undefined, EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID: undefined });
  assert.deepEqual({ ...config, plugins: undefined }, { ...appJson.expo, plugins: undefined });
  assert.ok(!pluginNames(config).includes('react-native-nitro-google-signin'));
  assert.equal(pluginNames(config).length, appJson.expo.plugins.length + 1);
});

test('an iOS client id adds only its callback scheme; ids, backup and permissions stay', () => {
  const config = configWith({ EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID: '123-abc.apps.googleusercontent.com' });
  const plugin = config.plugins.find((p: unknown) => Array.isArray(p) && p[0] === 'react-native-nitro-google-signin');
  assert.deepEqual(plugin, ['react-native-nitro-google-signin', { iosUrlScheme: 'com.googleusercontent.apps.123-abc' }]);
  assert.equal(config.ios.bundleIdentifier, 'app.listy.notes');
  assert.equal(config.android.package, 'app.listy.notes');
  assert.equal(config.android.allowBackup, false);
  assert.deepEqual(config.android.permissions, []);
  assert.throws(() => configWith({ EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID: 'com.googleusercontent.apps.123-abc' }), /not an iOS OAuth client id/);
});

test('native sign-in libraries are pinned, and nitro is left out of Android', () => {
  assert.equal(pkg.dependencies['react-native-nitro-google-signin'], '2.4.0');
  assert.equal(pkg.dependencies['react-native-nitro-modules'], '0.37.2');
  assert.deepEqual(pkg.expo.autolinking.android.exclude, ['react-native-nitro-google-signin', 'react-native-nitro-modules']);
  // nativeSignIn.ts relies on GoogleSignIn's one pending operation and AppAuth's error text.
  assert.deepEqual((appConfig as any).GOOGLE_SIGN_IN_PODS, { GoogleSignIn: '10.1.0', AppAuth: '3.0.0' });
  const gradle = read('modules/mael-google-auth/android/build.gradle');
  assert.match(gradle, /play-services-auth:\d+\.\d+\.\d+"/);
});

test('the native build workflow starts by hand only, reads only, and pins every action', () => {
  const workflow = read('.github/workflows/native.yml');
  const on = /^on:\n((?: {2}.*\n)+)/m.exec(workflow)?.[1] ?? '';
  assert.deepEqual(on.trimEnd().split('\n'), ['  workflow_dispatch:']);
  assert.match(workflow, /^permissions:\n {2}contents: read\n/m);
  assert.doesNotMatch(workflow, /secrets\./);
  const uses = [...workflow.matchAll(/uses: (\S+)/g)].map((m) => m[1]);
  assert.ok(uses.length > 0);
  for (const action of uses) assert.match(action, /@[0-9a-f]{40}$/, action);
});
