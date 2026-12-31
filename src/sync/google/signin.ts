import type { AuthorizedFetch } from '../provider';

/** The Google account sync uses. `id` stays the same when the address changes. */
export type GoogleAccount = { id: string; email: string };

/**
 * Access to the user's Google Drive on one platform. drive.file is the only Drive scope everywhere.
 * Our code asks for no other scope; on iOS Google's library always adds the basic email and profile scopes.
 * Tokens never leave the implementation: not to callers, logs or errors.
 */
export type GoogleSignIn = {
  /** False when this build has no client id for the platform. */
  available: boolean;
  /** The account connected earlier, without any window or network. Null when none. */
  account(): Promise<GoogleAccount | null>;
  /** Call from a user gesture. Rejects with an AbortError when the user closes the window. */
  signIn(signal?: AbortSignal): Promise<GoogleAccount>;
  /**
   * Forgets the account and its tokens on this device only. Never revokes: Google revokes for the whole
   * project, which would cut off the user's other devices. Notes and cloud files stay.
   */
  signOut(): Promise<void>;
  /** Rejects with CloudError 'auth' when only the user can renew access. Never opens a window. */
  fetch: AuthorizedFetch;
};
