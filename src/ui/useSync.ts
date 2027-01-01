// The app's CloudSync for the screens. A build without a sign-in gives them null, so that they show
// nothing of sync at all.

import { createContext, useContext, useSyncExternalStore } from 'react';
import type { CloudSync, SyncView } from '../sync/connection';

export const SyncContext = createContext<CloudSync | null>(null);

const none = () => () => {};
const nothing = () => null;

/** The app's sync, or null when this build has none. */
export function useCloudSync(): CloudSync | null {
  const sync = useContext(SyncContext);
  return sync?.available ? sync : null;
}

/** True while the notebook is connected, as view() says; false in a build without sync. */
export function useSyncConnected(): boolean {
  const view = useSyncView(useCloudSync());
  return !!view && view.status.state !== 'off';
}

/** What view() says, following it; null when this build has no sync. */
export function useSyncView(sync: CloudSync | null): SyncView | null {
  return useSyncExternalStore<SyncView | null>(sync ? sync.subscribe : none, sync ? sync.view : nothing, sync ? sync.view : nothing);
}
