// Конфигурация electron-builder для «Листов». Запускается из scripts/desktop-pack.mjs
// с --projectDir build/desktop-app (main.cjs + icon.png + package.json), поэтому
// зависимости проекта (react-native и пр.) не попадают в пакет; пути ниже — от build/desktop-app.
const { existsSync } = require('node:fs');
const { rm } = require('node:fs/promises');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const electronVersion = require('electron/package.json').version;

/** @type {import('electron-builder').Configuration} */
module.exports = {
  appId: 'app.listy.notes',
  productName: 'Листы',
  copyright: 'Листы',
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
  files: ['main.cjs', 'icon.png', 'package.json'],
  // Веб-сборка копируется как есть в resources/web: её ассеты лежат в assets/node_modules/…,
  // а такие пути electron-builder вырезает из обычных files.
  extraResources: [{ from: path.join(root, 'build', 'desktop-web'), to: 'web', filter: ['**/*'] }],
  asar: true,
  npmRebuild: false,
  nodeGypRebuild: false,
  icon: path.join(root, 'assets', 'icon-rounded.png'),
  publish: null,
  linux: {
    executableName: 'listy',
    artifactName: 'Listy-${version}-${arch}.${ext}',
    category: 'Office',
    synopsis: 'Личные заметки с вложенными страницами',
    target: ['dir', 'AppImage'],
    desktop: { entry: { Name: 'Листы', StartupWMClass: 'Листы' } },
  },
  win: {
    executableName: 'Listy',
    artifactName: 'Listy-${version}-${arch}.${ext}',
    target: ['nsis', 'portable'],
  },
  nsis: {
    oneClick: false,
    perMachine: false,
    allowToChangeInstallationDirectory: true,
    shortcutName: 'Листы',
    artifactName: 'Listy-Setup-${version}.${ext}',
  },
  portable: { artifactName: 'Listy-Portable-${version}.${ext}' },
  mac: {
    category: 'public.app-category.productivity',
    artifactName: 'Listy-${version}-${arch}.${ext}',
    target: ['dmg', 'zip'],
    extendInfo: { CFBundleDisplayName: 'Листы', CFBundleDevelopmentRegion: 'ru' },
  },
};
