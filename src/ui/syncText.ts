// What the person reads about sync. Pure: every word comes from the status view() gives, the page
// titles the caller looks up, and the time the caller passes.

import type { SyncStatus } from '../sync/engine';
import { plural } from './tree';

/** What the person can do about a status, beside waiting; the archive is only a precaution, the others lead. */
export type SyncStep = 'signin' | 'page' | 'archive' | 'disconnect' | null;

export type SyncWords = {
  /** One line, for the settings and for the sign. */
  title: string;
  /** What it means and what to do; empty when the title says it all. */
  detail: string;
  step: SyncStep;
  /** Whether syncing now can help: not while only the person can change something. */
  retry: boolean;
  /** The person has to do something, or should know: the sign shows. */
  attention: boolean;
  /** Something is wrong (red), as opposed to an ordinary step such as signing in again after a reload. */
  alarm: boolean;
};

export const pages = (n: number) => n + ' ' + plural(n, 'страница', 'страницы', 'страниц');

const calm = { step: null, retry: true, attention: false, alarm: false } as const;
const wrong = { retry: true, attention: true, alarm: true } as const;

/**
 * The words for a status; `pageTitle` names the page a `damaged` status points to, null when there is
 * none to open. `where`: a browser tab forgets the Google sign-in when it closes; the apps keep it.
 */
export function syncWords(status: SyncStatus, pageTitle: (id: string) => string | null, where: 'browser' | 'app' = 'app'): SyncWords {
  switch (status.state) {
    case 'synced':
      return { ...calm, title: 'Всё синхронизировано', detail: '' };
    case 'working':
      // Never a full exchange yet, and something stored to send: the first one, which takes long on a large
      // notebook. Before the connection is stored nothing is unsent: see connectingWords.
      if (status.synced === null && status.unsent > 0) {
        const later = where === 'browser'
          ? 'Если закрыть вкладку, отправленные заметки останутся в Google Drive. Остальные отправятся, когда вы снова войдёте в Google.'
          : 'Если закрыть mael, отправленные заметки останутся в Google Drive. Когда вы снова откроете mael, синхронизация продолжится. Возможно, потребуется снова войти в Google.';
        return { ...calm, title: 'Первая синхронизация…', detail: 'Это может занять время. Настройки можно закрыть. ' + later };
      }
      // `unsent` counts pages and packets together: how many pages, it does not say.
      return { ...calm, title: 'Идёт синхронизация…', detail: status.unsent > 0 ? 'Ещё не все изменения отправлены в Google Drive.' : '' };
    case 'offline':
      return {
        ...calm, title: 'Нет связи с Google Drive',
        detail: status.unsent > 0 ? 'Есть неотправленные изменения. Они сохранены на этом устройстве и отправятся, когда связь вернётся.'
          : 'Изменения сохраняются на этом устройстве и отправятся, когда связь вернётся.',
      };
    case 'signin':
      return {
        title: 'Нужно снова войти в Google',
        detail: 'Пока вы не войдёте, изменения сохраняются только на этом устройстве.',
        step: 'signin', retry: false, attention: true, alarm: false,
      };
    case 'full':
      return {
        ...wrong, title: 'В Google Drive закончилось место', step: null,
        detail: 'Освободите место в Google Drive — синхронизация продолжится сама. До тех пор изменения сохраняются на этом устройстве.',
      };
    case 'account':
      return {
        ...wrong, title: 'Пространство подключено к другому аккаунту', step: 'disconnect', retry: false,
        detail: 'Отключите синхронизацию на этом устройстве и подключите нужный аккаунт Google.',
      };
    case 'update':
      return {
        ...wrong, title: 'Нужно обновить mael', step: null, retry: false,
        detail: 'Заметки в Google Drive сохранены более новой версией mael. Обновите приложение, чтобы синхронизация продолжилась. Здесь заметки работают как обычно.',
      };
    case 'damaged':
      if (status.page && pageTitle(status.page) === null) {
        return {
          ...wrong, title: 'Одну страницу не удаётся отправить', step: 'archive',
          detail: 'Остальные страницы синхронизируются. На всякий случай можно сохранить архив заметок.',
        };
      }
      if (status.page) {
        return {
          ...wrong, title: 'Страницу «' + pageTitle(status.page) + '» не удаётся отправить', step: 'page',
          detail: 'Остальные страницы синхронизируются. Откройте страницу и убедитесь, что всё на месте.',
        };
      }
      return {
        ...wrong, title: 'Не удаётся прочитать файл в Google Drive', step: 'archive',
        detail: 'mael попробует снова: возможно, файл ещё загружается. Остальное синхронизируется, заметки на этом устройстве в безопасности. На всякий случай можно сохранить архив.',
      };
    case 'off':
      return { ...calm, title: 'Синхронизация выключена', detail: '', retry: false };
  }
}

/**
 * "Подключить" was pressed and the connection is not stored yet: the device reads the cloud. Closed now,
 * the tab or the app leaves nothing connected.
 */
export function connectingWords(where: 'browser' | 'app' = 'app'): SyncWords {
  const stay = where === 'browser' ? 'оставьте вкладку открытой. Если закрыть её' : 'оставьте mael открытым. Если закрыть его';
  return {
    title: 'Подключение…', step: null, retry: false, attention: false, alarm: false,
    detail: 'Настройки можно закрыть. Пока идёт подключение, ' + stay + ' сейчас, подключение может прерваться. Заметки на этом устройстве останутся.',
  };
}

const MONTHS = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
const two = (n: number) => String(n).padStart(2, '0');

/** When this device last exchanged everything, in local time; empty when it never did. */
export function lastSynced(at: number | null, now: number): string {
  if (at === null) return '';
  const d = new Date(at);
  const today = new Date(now);
  const time = d.getHours() + ':' + two(d.getMinutes());
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  const sameDay = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  const day = sameDay(d, today) ? 'сегодня'
    : sameDay(d, yesterday) ? 'вчера'
    : d.getDate() + ' ' + MONTHS[d.getMonth()] + (d.getFullYear() === today.getFullYear() ? '' : ' ' + d.getFullYear());
  // The time stays with its «в» on a narrow screen.
  return 'Последняя синхронизация — ' + day + ' в\u00a0' + time;
}
