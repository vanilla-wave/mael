// Десктопная оболочка «mael»: Electron открывает локальный статический экспорт веб-версии.
// Без сервера и без сети: файлы отдаются через собственный протокол listy://app,
// это стабильный безопасный origin, поэтому IndexedDB/localStorage не теряются между запусками.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const { app, BrowserWindow, Menu, ipcMain, protocol, safeStorage, session, shell } = require('electron');
const { fromAppFrame, googleAuth, safeStore, serveIpc } = require('./google.cjs');
const { placeWithin } = require('./place.cjs');

// Keep the original origin and profile so existing IndexedDB notes remain accessible.
const SCHEME = 'listy';
const HOST = 'app';
const ORIGIN = `${SCHEME}://${HOST}`;
const APP_TITLE = 'mael';

// Где лежит веб-сборка: в упакованном приложении — resources/web, в разработке — dist/ в корне проекта.
function resolveWebRoot() {
  const candidates = app.isPackaged
    ? [path.join(process.resourcesPath, 'web')]
    : [process.env.LISTY_WEB_DIR, path.join(__dirname, '..', 'dist')];
  for (const dir of candidates) {
    if (dir && fs.existsSync(path.join(dir, 'index.html'))) return path.resolve(dir);
  }
  return null;
}

// Одно и то же место данных и в разработке, и в собранном приложении.
app.setName(APP_TITLE);
app.setPath('userData', path.join(app.getPath('appData'), 'Listy'));

protocol.registerSchemesAsPrivileged([
  {
    scheme: SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, codeCache: true },
  },
]);

const CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "media-src 'self' data: blob:",
  "connect-src 'self' data: blob:",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
].join('; ');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
};

function registerAppProtocol(webRoot) {
  protocol.handle(SCHEME, (request) => {
    const url = new URL(request.url);
    if (url.host !== HOST) return new Response('Not found', { status: 404 });

    let rel;
    try {
      rel = decodeURIComponent(url.pathname);
    } catch {
      return new Response('Bad request', { status: 400 });
    }
    let file = path.normalize(path.join(webRoot, rel));
    if (file !== webRoot && !file.startsWith(webRoot + path.sep)) {
      return new Response('Forbidden', { status: 403 });
    }
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      // SPA: пути без расширения ведут на index.html, отсутствующие файлы — 404.
      if (path.extname(rel)) return new Response('Not found', { status: 404 });
      file = path.join(webRoot, 'index.html');
    }

    const headers = {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': String(fs.statSync(file).size),
      'Content-Security-Policy': CSP,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': file.endsWith('.html') ? 'no-cache' : 'max-age=31536000, immutable',
    };
    return new Response(Readable.toWeb(fs.createReadStream(file)), { status: 200, headers });
  });
}

// Приложение полностью офлайн: любые сетевые запросы из окна блокируются.
function lockDownSession() {
  const allowed = new Set([`${SCHEME}:`, 'data:', 'blob:', 'devtools:', 'chrome-extension:']);
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
    let protocolName = '';
    try {
      protocolName = new URL(details.url).protocol;
    } catch {}
    callback({ cancel: !allowed.has(protocolName) });
  });
  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(permission === 'clipboard-sanitized-write');
  });
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => permission === 'clipboard-sanitized-write');
}

// Google client of this build: written by desktop:pack from MAEL_GOOGLE_DESKTOP_CLIENT_ID and
// MAEL_GOOGLE_DESKTOP_CLIENT_SECRET, or taken from the environment in development. Without one
// sign-in is unavailable and nothing else changes.
function googleClient() {
  let source = null;
  if (app.isPackaged) {
    try {
      source = JSON.parse(fs.readFileSync(path.join(__dirname, 'google-client.json'), 'utf8'));
    } catch {}
  } else {
    source = { clientId: process.env.MAEL_GOOGLE_DESKTOP_CLIENT_ID, clientSecret: process.env.MAEL_GOOGLE_DESKTOP_CLIENT_SECRET };
  }
  if (!source || typeof source.clientId !== 'string' || !source.clientId) return null;
  return { clientId: source.clientId, clientSecret: typeof source.clientSecret === 'string' && source.clientSecret ? source.clientSecret : undefined };
}

let google = null;
// Where this installation runs (place.cjs), read once at launch; null: unknown.
let place = null;

// Sign-in and Drive requests run here, never in the window, which keeps its network lock.
function setUpGoogle() {
  google = googleAuth({
    client: googleClient(),
    store: safeStore(safeStorage, path.join(app.getPath('userData'), 'google-account')),
    // Fixed https://accounts.google.com URL built in google.cjs.
    openBrowser: (url) => shell.openExternal(url),
  });
  serveIpc(ipcMain, google, (event) => fromAppFrame(event, mainWindow?.webContents));
  app.on('will-quit', () => google.close());
}

function openExternalSafely(url) {
  if (/^(https?|mailto):/i.test(url)) shell.openExternal(url).catch(() => {});
}

function buildMenu(isDev) {
  const isMac = process.platform === 'darwin';
  const template = [
    ...(isMac
      ? [
          {
            label: APP_TITLE,
            submenu: [
              { role: 'about', label: `О программе «${APP_TITLE}»` },
              { type: 'separator' },
              { role: 'hide', label: `Скрыть «${APP_TITLE}»` },
              { role: 'hideOthers', label: 'Скрыть остальные' },
              { role: 'unhide', label: 'Показать все' },
              { type: 'separator' },
              { role: 'quit', label: `Завершить «${APP_TITLE}»` },
            ],
          },
        ]
      : [{ label: 'Файл', submenu: [{ role: 'quit', label: 'Выход' }] }]),
    {
      label: 'Правка',
      submenu: [
        { role: 'undo', label: 'Отменить' },
        { role: 'redo', label: 'Повторить' },
        { type: 'separator' },
        { role: 'cut', label: 'Вырезать' },
        { role: 'copy', label: 'Копировать' },
        { role: 'paste', label: 'Вставить' },
        { role: 'selectAll', label: 'Выделить всё' },
      ],
    },
    {
      label: 'Вид',
      submenu: [
        { role: 'reload', label: 'Перезагрузить' },
        ...(isDev ? [{ role: 'toggleDevTools', label: 'Инструменты разработчика' }] : []),
        { type: 'separator' },
        { role: 'resetZoom', label: 'Обычный масштаб' },
        { role: 'zoomIn', label: 'Увеличить' },
        { role: 'zoomOut', label: 'Уменьшить' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: 'Во весь экран' },
      ],
    },
    {
      label: 'Окно',
      submenu: [
        { role: 'minimize', label: 'Свернуть' },
        { role: 'close', label: 'Закрыть' },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

let mainWindow = null;

function createWindow() {
  const iconPath = path.join(__dirname, 'icon.png');
  mainWindow = new BrowserWindow({
    title: APP_TITLE,
    width: 1200,
    height: 800,
    minWidth: 360,
    minHeight: 480,
    show: false,
    backgroundColor: '#ffffff',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    autoHideMenuBar: process.platform !== 'darwin',
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      preload: path.join(__dirname, 'preload.cjs'),
      additionalArguments: [...(google?.available ? ['--mael-google-available'] : []), ...(place ? [`--mael-place=${place}`] : [])],
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: true,
      devTools: !app.isPackaged || process.env.LISTY_DEVTOOLS === '1',
    },
  });

  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('page-title-updated', (event) => event.preventDefault());
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    openExternalSafely(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(ORIGIN + '/')) {
      event.preventDefault();
      openExternalSafely(url);
    }
  });
  mainWindow.webContents.on('will-attach-webview', (event) => event.preventDefault());
  mainWindow.webContents.on('will-prevent-unload', (event) => {
    const { dialog } = require('electron');
    const choice = dialog.showMessageBoxSync(mainWindow, {
      type: 'warning', title: APP_TITLE,
      message: 'Часть изменений не сохранена',
      detail: 'Не удалось записать резервную копию. При выходе последние изменения будут потеряны.',
      buttons: ['Остаться', 'Закрыть без сохранения'], defaultId: 0, cancelId: 0,
    });
    // Electron keeps the page open unless this event is explicitly prevented.
    if (choice === 1) event.preventDefault();
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  mainWindow.loadURL(`${ORIGIN}/`);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  app.whenReady().then(async () => {
    const webRoot = resolveWebRoot();
    if (!webRoot) {
      const { dialog } = require('electron');
      dialog.showErrorBox(APP_TITLE, 'Не найдена веб-сборка. Выполните «npm run build:web» или «npm run desktop».');
      app.quit();
      return;
    }
    registerAppProtocol(webRoot);
    lockDownSession();
    setUpGoogle();
    buildMenu(!app.isPackaged);
    // Only sync asks for it.
    if (google?.available) place = await placeWithin(3000, app.getPath('userData')).catch(() => null);
    createWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
