import { useSyncExternalStore } from 'react';
import { isWeb, desktop } from './theme';

function subscribe(listener: () => void) {
  if (!isWeb) return () => {};
  window.addEventListener('listy-offline', listener);
  return () => window.removeEventListener('listy-offline', listener);
}
function read() {
  if (!isWeb || desktop) return 'ready';
  return (window as Window & { listyOffline?: string }).listyOffline;
}
export function useOffline() {
  return useSyncExternalStore(subscribe, read, () => undefined);
}
