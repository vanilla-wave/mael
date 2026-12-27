# Листы

Личные заметки с вложенными страницами. Приложение работает полностью локально:
без аккаунтов, без синхронизации и без сервера. Одна кодовая база на Expo SDK 55
(React Native + TypeScript) для веба, iOS, Android и десктопа (Electron).

Данные хранятся на устройстве: на iOS/Android — в SQLite (`expo-sqlite`),
в браузере и десктопе — в IndexedDB.

## Требования

- **Node.js 24** (версия закреплена в `.nvmrc`). Например:
  ```bash
  nvm install && nvm use        # или fnm use / volta
  node -v                       # v24.x
  ```
- Для iOS — macOS с Xcode; для Android — Android Studio / SDK (или Expo Go / dev build).
- Для QA-сценариев на Playwright один раз: `npx playwright install chromium`.

## Установка

```bash
npm install
```

npm 11 запускает install-скрипты только у разрешённых пакетов (`allowScripts` в `package.json`).
Бинарник Electron скачивается при первом запуске `npm run desktop`.

## Команды

| Команда | Что делает |
| --- | --- |
| `npm run web` | Веб-версия в режиме разработки: http://localhost:8081 |
| `npm start` | Dev-сервер Expo (QR-код для Expo Go / dev build) |
| `npm run ios` / `npm run android` | Запуск в симуляторе/эмуляторе или на устройстве |
| `npm run build:web` | Статический экспорт веб-версии в `dist/` + офлайн-PWA (`scripts/offline.mjs`) |
| `npm run serve` | Отдать собранный `dist/` на http://localhost:4173 |
| `npm run build:mobile` | Проверочный экспорт JS-бандлов iOS/Android в `build/mobile` |
| `npm run desktop` | Собрать `dist/` и открыть его в нативном окне Electron |
| `npm run desktop -- --no-build` | Открыть уже собранный `dist/` без пересборки |
| `npm run desktop:pack` | Упаковать десктоп-приложение (по умолчанию — распакованная сборка Linux) |
| `npm run typecheck` | Проверка типов TypeScript |
| `npm test` | Тесты (`tsx --test tests/*.test.ts`) |
| `npm run test:ui` | UI-проверки веб-версии на Playwright |
| `npm run icons` | Перегенерировать все иконки из `scripts/generate-icons.mjs` |

## Десктоп

`npm run desktop` не использует dev-сервер, хостинг или сеть: Electron отдаёт файлы
локальной сборки через собственный протокол `listy://app`. Это стабильный безопасный
origin, поэтому заметки в IndexedDB сохраняются между запусками и между версиями.
Данные лежат в папке пользователя `Listy` (Linux: `~/.config/Listy`,
Windows: `%APPDATA%\Listy`, macOS: `~/Library/Application Support/Listy`).

Десктоп собирает `dist/` сам (`expo export`, без service worker — он здесь не нужен).
Окно изолировано: `contextIsolation`, `sandbox`, без Node.js в странице, строгий CSP,
любые сетевые запросы блокируются, внешние ссылки открываются в системном браузере.

### Упаковка

```bash
npm run desktop:pack                          # release/linux-unpacked/listy
npm run desktop:pack -- --linux AppImage      # release/Listy-<версия>-x86_64.AppImage
npm run desktop:pack -- --win nsis portable   # установщик и portable .exe (на Windows или Linux с Wine)
npm run desktop:pack -- --mac dmg zip         # только на macOS
```

Скрипт собирает веб-версию, готовит `build/desktop-app` (только оболочка из `desktop/`)
и `build/desktop-web` (веб-сборка, попадает в `resources/web`), затем вызывает
electron-builder с `desktop/electron-builder.config.cjs`. Зависимости проекта в пакет
не попадают. Сборка под текущую ОС берёт Electron из `node_modules` и работает офлайн;
для других ОС electron-builder скачает нужный Electron. Подпись кода не настроена.

## Мобильные сборки

Нативная конфигурация — в `app.json` (идентификатор `app.listy.notes`, иконки,
adaptive/monochrome-иконка Android, заставка). Папки `ios/` и `android/` не хранятся в
репозитории и генерируются при необходимости:

```bash
npx expo prebuild            # сгенерировать ios/ и android/
npx expo run:android         # локальная сборка и запуск
npx expo run:ios             # только на macOS
```

## Иконки

Синий скруглённый квадрат `#376AC6` с белыми перекрывающимися листами. Исходник —
`assets/icon.svg`; PNG для iOS, Android, веба (favicon) и десктопа генерирует
`npm run icons` (через Chromium из Playwright).

## Структура

- `index.ts` — точка входа (`registerRootComponent(App)`), `App.tsx` и `src/` — приложение.
- `tests/` — тесты.
- `desktop/` — Electron: `main.cjs`, конфигурация упаковки, иконка.
- `scripts/` — запуск/упаковка десктопа, генерация иконок.
- `public/index.html` — HTML-шаблон веб-версии.
