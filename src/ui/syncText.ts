// What the person reads about sync. Pure: every word comes from the status view() gives, the page
// titles the caller looks up, and the time the caller passes.

import type { SyncStatus } from '../sync/engine';
import { plural } from './tree';

/** What the person can do about a status, beside waiting. */
export type SyncStep = 'signin' | 'page' | 'archive' | null;

export type SyncWords = {
  /** One line, for the settings and for the sign. */
  title: string;
  /** What it means and what to do; empty when the title says it all. */
  detail: string;
  step: SyncStep;
  /** The person has to do something, or should know: the sign shows. */
  attention: boolean;
  /** Something is wrong (red), as opposed to an ordinary step such as signing in again after a reload. */
  alarm: boolean;
};

export const pages = (n: number) => n + ' ' + plural(n, 'страница', 'страницы', 'страниц');

/** The words for a status; `pageTitle` names the page a `damaged` status points to, null when there is none to open. */
export function syncWords(status: SyncStatus, pageTitle: (id: string) => string | null): SyncWords {
  // `unsent` counts pages and packets together: how many pages, it does not say.
  const unsent = status.unsent > 0 ? 'Есть неотправленные изменения.' : '';
  switch (status.state) {
    case 'synced':
      return { title: 'Всё синхронизировано', detail: '', step: null, attention: false, alarm: false };
    case 'working':
      return { title: 'Идёт синхронизация…', detail: unsent, step: null, attention: false, alarm: false };
    case 'offline':
      return {
        title: 'Нет связи с Google Drive',
        detail: [unsent, 'Изменения сохраняются на устройстве и отправятся, когда связь вернётся.'].filter(Boolean).join(' '),
        step: null, attention: false, alarm: false,
      };
    case 'signin':
      return {
        title: 'Нужно снова войти в Google',
        detail: 'Пока вы не войдёте, изменения сохраняются только на этом устройстве.',
        step: 'signin', attention: true, alarm: false,
      };
    case 'full':
      return {
        title: 'В Google Drive закончилось место',
        detail: 'Освободите место в Google Drive — синхронизация продолжится сама. Изменения сохраняются на устройстве.',
        step: null, attention: true, alarm: true,
      };
    case 'account':
      return {
        title: 'Пространство подключено к другому аккаунту',
        detail: 'Его подключили к другому аккаунту Google, например в другой вкладке. Отключите синхронизацию и подключите нужный аккаунт.',
        step: null, attention: true, alarm: true,
      };
    case 'update':
      return {
        title: 'Нужно обновить mael',
        detail: 'В Google Drive есть данные новой версии приложения. Обновите mael, чтобы синхронизация продолжилась. Заметки на этом устройстве работают как обычно.',
        step: null, attention: true, alarm: true,
      };
    case 'damaged':
      if (status.page && pageTitle(status.page) === null) {
        return {
          title: 'Одну страницу не удаётся отправить',
          detail: 'Остальные страницы синхронизируются. На всякий случай сохраните архив.',
          step: 'archive', attention: true, alarm: true,
        };
      }
      if (status.page) {
        return {
          title: 'Страницу «' + pageTitle(status.page) + '» не удаётся отправить',
          detail: 'Остальные страницы синхронизируются. Откройте страницу и проверьте её.',
          step: 'page', attention: true, alarm: true,
        };
      }
      return {
        title: 'Файл в Google Drive не читается или пропал',
        detail: 'Заметки на этом устройстве в безопасности, остальное синхронизируется дальше. mael сам попробует прочитать файл снова: он может ещё загружаться в Google Drive. На всякий случай сохраните архив.',
        step: 'archive', attention: true, alarm: true,
      };
    case 'off':
      return { title: 'Синхронизация выключена', detail: '', step: null, attention: false, alarm: false };
  }
}

const MONTHS = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
const two = (n: number) => String(n).padStart(2, '0');

/** When this device last exchanged everything, in local time. */
export function lastSynced(at: number | null, now: number): string {
  if (at === null) return 'Полного обмена ещё не было';
  const d = new Date(at);
  const today = new Date(now);
  const time = d.getHours() + ':' + two(d.getMinutes());
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  const sameDay = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  const day = sameDay(d, today) ? 'сегодня'
    : sameDay(d, yesterday) ? 'вчера'
    : d.getDate() + ' ' + MONTHS[d.getMonth()] + (d.getFullYear() === today.getFullYear() ? '' : ' ' + d.getFullYear());
  return 'Последний полный обмен: ' + day + ' в ' + time;
}
