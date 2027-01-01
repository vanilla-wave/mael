// Конфигурация electron-builder для «mael». Запускается из scripts/desktop-pack.mjs
// с --projectDir build/desktop-app (main.cjs, google.cjs, place.cjs, preload.cjs, icon.png, package.json), поэтому
// зависимости проекта (react-native и пр.) не попадают в пакет; пути ниже — от build/desktop-app.
const { existsSync } = require('node:fs');
const { rm } = require('node:fs/promises');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const electronVersion = require('electron/package.json').version;

/** @type {import('electron-builder').Configuration} */
module.exports = {
  appId: 'app.listy.notes',
  productName: 'mael',
  copyright: 'mael',
  electronVersion,
  // При первой упаковке бинарника ещё может не быть. Тогда его скачает electron-builder.
  electronDist: process.env.LISTY_ELECTRON_DIST || (({ platformName, arch }) => {
    if (platformName !== process.platform || arch !== process.arch) return null;
    const dist = path.join(root, 'node_modules', 'electron', 'dist');
    return existsSync(path.join(dist, 'version')) ? dist : null;
  }),
  // Удаляем демо-приложение до создания установщиков, только из текущей сборки.
  afterPack: ({ packager, appOutDir }) =>
    rm(path.join(packager.getResourcesDir(appOutDir), 'default_app.asar'), { force: true }),
  directories: {
    app: '.',
    output: path.join(root, 'release'),
    buildResources: path.join(root, 'desktop'),
  },
  // В app.asar только оболочка: всё остальное уже в веб-сборке.
  // google-client.json есть, только если при упаковке задан MAEL_GOOGLE_DESKTOP_CLIENT_ID.
  files: ['main.cjs', 'google.cjs', 'place.cjs', 'preload.cjs', 'icon.png', 'package.json', 'google-client.json'],
  // Веб-сборка копируется как есть в resources/web: её ассеты лежат в assets/node_modules/…,
  // а такие пути electron-builder вырезает из обычных files.
  extraResources: [{ from: path.join(root, 'build', 'desktop-web'), to: 'web', filter: ['**/*'] }],
  asar: true,
  npmRebuild: false,
  nodeGypRebuild: false,
  icon: path.join(root, 'assets', 'icon-rounded.png'),
  publish: null,
  linux: {
    executableName: 'mael',
    artifactName: 'mael-${version}-${arch}.${ext}',
    category: 'Office',
    synopsis: 'Личные заметки с вложенными страницами',
    target: ['dir', 'AppImage'],
    desktop: { entry: { Name: 'mael', StartupWMClass: 'mael' } },
  },
  win: {
    executableName: 'mael',
    artifactName: 'mael-${version}-${arch}.${ext}',
    target: ['nsis', 'portable'],
  },
  nsis: {
    oneClick: false,
    perMachine: false,
    allowToChangeInstallationDirectory: true,
    shortcutName: 'mael',
    artifactName: 'mael-Setup-${version}.${ext}',
  },
  portable: { artifactName: 'mael-Portable-${version}.${ext}' },
  mac: {
    category: 'public.app-category.productivity',
    artifactName: 'mael-${version}-${arch}.${ext}',
    target: ['dmg', 'zip'],
    extendInfo: { CFBundleDisplayName: 'mael', CFBundleDevelopmentRegion: 'ru' },
  },
};
