// Sync as the app runs it: one engine for the account storage shows this notebook connected to, over
// the platform's Google sign-in and Drive. Knows nothing of React or of screens: a screen reads view(),
// subscribes, and calls the actions in whatever order the person chooses.
//
// Nothing runs in a build without a sign-in. A notebook that is not connected makes no request: an
// engine exists only while storage shows a connection, or for the connection being offered.
// Which account the notebook belongs to is what storage says. Every request goes out only while the
// sign-in holds that same account, so another account's token never reaches this notebook's engine.
//
// The engine is told: edited() after each save of this tab once it is stored, start() at launch and
// when another tab wrote (at most once a `settle` for typing there, at once for a sync commit),
// wake() by the app when it comes to the front or the network returns.

import type { Backend, SyncBackend, Written } from '../core';
import { SyncEngine, boundAccount, type SyncOptions, type SyncPreview, type SyncStatus } from './engine';
import { googleDriveProvider } from './google/drive';
import type { GoogleAccount, GoogleSignIn } from './google/signin';
import { CloudError, abortError, type AuthorizedFetch, type CloudProvider } from './provider';

export type SyncView = {
  /** The engine's status; 'off' while the notebook is not connected. */
  status: SyncStatus;
  /**
   * The account the notebook is connected to, as this device last knew it: also after the sign-in
   * forgot it, until a disconnect. Null while not connected, or when this device never knew its address.
   */
  account: GoogleAccount | null;
};

/** A connection that waits for the person to confirm, after a sign-in and a count of the pages. */
export type Offer = SyncPreview & {
  account: GoogleAccount;
  /** Connects the notebook to `account`. Rejects with AlreadyConnected when another tab connected it to another account meanwhile. */
  connect(): Promise<void>;
  /** Nothing stays: no connection, and the account is forgotten unless it was signed in before. Also on abort of preview's signal. */
  cancel(): Promise<void>;
};

export type CloudSync = {
  /** False when this build has no sign-in: everything else does nothing or rejects. */
  readonly available: boolean;
  view(): SyncView;
  /** Called whenever view() changes. */
  subscribe(listener: () => void): () => void;
  /** When the person opens the sync settings: makes the sign-in ready to open its window within the next click. May ask Google. */
  prepare(): Promise<void>;
  /**
   * Call from a user gesture. Signs in and counts the pages here and in the cloud; nothing is connected
   * until the offer's connect(). Rejects with AlreadyConnected when the notebook is connected already,
   * an AbortError when the person closed the sign-in. Any failure leaves no trace, as cancel() does.
   */
  preview(signal?: AbortSignal): Promise<Offer>;
  /** Forgets the connection, then signs out on this device. Notes and cloud files stay. When it rejects, the notebook is still connected, sync stays stopped and the account stays signed in. */
  disconnect(): Promise<void>;
  /** Exchanges now; also starts again after a failed disconnect. */
  sync(): Promise<void>;
  /** Call from a user gesture, when the status says signin. Rejects with WrongAccount, signed out again, for another account than the notebook's. */
  signIn(signal?: AbortSignal): Promise<void>;
  /** The app came to the front, or the network came back. */
  wake(): void;
  /** Stops everything this object started. */
  close(): void;
};

/** The notebook is connected already, maybe by another tab. */
export class AlreadyConnected extends Error {}
/** The account signed in is not the one the notebook is connected to. Names neither. */
export class WrongAccount extends Error {}

/** An open offer a new sign-in replaces: what it signed in, and what was there before it. */
type Replaced = { account: GoogleAccount; prior: GoogleAccount | null };
type KeyValueStore = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
type Timer = unknown;

export type CloudSyncOptions = {
  backend: Backend;
  /** Null when the platform has none. */
  signIn: GoogleSignIn | null;
  /** What prepare() runs. */
  prepare?: () => Promise<void>;
  /** Where the connected account's address is kept until a disconnect. Null: only while the app runs. */
  memory: KeyValueStore | null;
  /** Defaults to Google Drive over the sign-in's fetch. */
  provider?: (fetch: AuthorizedFetch) => CloudProvider;
  /** Passed to every engine. Its clock and timers also pace the announcements. */
  engine?: Omit<SyncOptions, 'backend' | 'provider' | 'account'>;
  /** At most one start() per this many ms for another tab's note writes. */
  settle?: number;
};

const OFF: SyncStatus = { state: 'off', synced: null, unsent: 0 };
const ACCOUNT_KEY = 'mael:sync-account';

const isSync = (backend: Backend): backend is SyncBackend =>
  typeof (backend as Partial<SyncBackend>).readSync === 'function' && typeof (backend as Partial<SyncBackend>).written === 'function';

const unavailable = () => new CloudError('auth', 'Google sign-in is not available in this build');

export function cloudSync(options: CloudSyncOptions): CloudSync {
  const backend = options.backend;
  const google = options.signIn;
  const available = !!google?.available && isSync(backend);
  const engineOptions = options.engine ?? {};
  const now = engineOptions.now ?? Date.now;
  const setTimer = engineOptions.setTimer ?? ((run, ms) => setTimeout(run, ms));
  const clearTimer = engineOptions.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
  const settle = options.settle ?? 1000;
  const makeProvider = options.provider ?? ((fetch) => googleDriveProvider({ fetch }));

  /** The account storage showed last, and its engine; both null while not connected. */
  let bound: string | null = null;
  let engine: SyncEngine | null = null;
  let unlisten = () => {};
  /** A disconnect failed: the engine stays stopped until sync() or another disconnect. */
  let stopped = false;
  /** This tab is connecting: the engine runs its join, announcements wait for its end. */
  let connecting = false;
  let known: GoogleAccount | null = null;
  let remembered: GoogleAccount | null = null;
  let view: SyncView = { status: OFF, account: null };
  const listeners = new Set<() => void>();
  let closed = false;

  /** Every sign-in this object starts; only the newest may undo itself. */
  let attempt = 0;
  /** The open offer, its account, and the account signed in before its sign-in. */
  let offered: Replaced & { drop(): boolean } | null = null;

  // ---- The view ----

  function changed() {
    const status = engine?.status() ?? OFF;
    const account = bound ? known : null;
    if (status === view.status && account === view.account) return;
    view = { status, account };
    for (const listener of [...listeners]) listener();
  }

  /** The address of the bound account, kept beside the sign-in's own memory and outliving it. */
  function recall(id: string): GoogleAccount | null {
    let value: unknown = remembered;
    try {
      const text = options.memory?.getItem(ACCOUNT_KEY);
      if (text) value = JSON.parse(text);
    } catch {
      // Storage refused: what this run knows.
    }
    const account = value as GoogleAccount | null;
    return account && account.id === id && typeof account.email === 'string' ? { id, email: account.email } : null;
  }

  function keep(account: GoogleAccount | null) {
    remembered = account && { id: account.id, email: account.email };
    try {
      if (remembered) options.memory?.setItem(ACCOUNT_KEY, JSON.stringify(remembered));
      else options.memory?.removeItem(ACCOUNT_KEY);
    } catch {
      // Lasts while the app runs.
    }
  }

  /** What the view says about the account, from the sign-in when it holds the bound one. */
  async function learn() {
    const id = bound;
    let account: GoogleAccount | null = null;
    if (id) {
      const signed = await google!.account().catch(() => null);
      if (signed?.id === id) {
        if (recall(id)?.email !== signed.email) keep(signed);
        account = { id, email: signed.email };
      } else account = recall(id);
    }
    if (id !== bound || (account?.email === known?.email && account?.id === known?.id)) return;
    known = account;
    changed();
  }

  // ---- The engine ----

  const providers = new Map<string, CloudProvider>();
  /** One provider per account, for the life of this object: the cloud's pace stays with it. */
  function providerFor(id: string) {
    let provider = providers.get(id);
    if (!provider) {
      const fetch: AuthorizedFetch = async (url, init) => {
        if ((await google!.account())?.id !== id) throw new CloudError('auth', 'Sign in to Google again');
        return google!.fetch(url, init);
      };
      providers.set(id, (provider = makeProvider(fetch)));
    }
    return provider;
  }

  const newEngine = (id: string) => new SyncEngine({ ...engineOptions, backend: backend as SyncBackend, provider: providerFor(id), account: id });

  /** Follows storage to `id`: the old engine stops before another starts. `made` is started by its caller. */
  function use(id: string | null, made?: SyncEngine) {
    if (engine) {
      unlisten();
      engine.stop();
    }
    [engine, bound, stopped, known] = [null, id, false, null];
    if (id) {
      engine = made ?? newEngine(id);
      unlisten = engine.subscribe(() => {
        changed();
        // Storage may show no connection, or another account: what does it say?
        const state = engine?.status().state;
        if (state === 'off' || state === 'account') void refresh();
      });
      if (!made) engine.start();
    }
    changed();
  }

  // Binding changes, connecting and disconnecting run one at a time.
  let chain: Promise<unknown> = Promise.resolve();
  function serial<T>(task: () => Promise<T>): Promise<T> {
    const run = chain.then(task);
    chain = run.catch(() => {});
    return run;
  }

  /** Reads which account storage shows, and follows it. */
  async function follow() {
    let id;
    try {
      id = boundAccount(await (backend as SyncBackend).readSync());
    } catch {
      // Storage did not answer: the next announcement asks again.
      return;
    }
    if (closed) return;
    if (id !== bound) use(id);
    await learn();
  }

  let waiting: Promise<void> | null = null;
  /** Joins a follow that has not begun yet. */
  function refresh(): Promise<void> {
    return (waiting ??= serial(() => {
      waiting = null;
      return follow();
    }));
  }

  // ---- Announcements ----

  let timer: Timer | undefined;
  let started = -Infinity;
  function start() {
    if (timer !== undefined) clearTimer(timer);
    timer = undefined;
    started = now();
    if (engine && !stopped && !connecting) engine.start();
  }

  function heard(what: Written) {
    if (what === 'saved') return engine?.edited();
    // Without an engine only a sync commit can have connected the notebook.
    if (!engine) return what === 'synced' ? void refresh() : undefined;
    if (what === 'synced') return start();
    // Typing in another tab: one start a `settle`, the last one never lost.
    if (timer !== undefined) return;
    const wait = started + settle - now();
    if (wait <= 0) start();
    else timer = setTimer(start, wait);
  }

  // ---- Signing in ----

  /**
   * Starts a sign-in within the gesture, reading the account it replaces in the same moment, or taking
   * what was there before an offer this one replaces.
   */
  async function signInNow(signal?: AbortSignal, replaced?: Replaced) {
    if (!available || closed) throw unavailable();
    const mine = ++attempt;
    const before = replaced ? Promise.resolve(replaced.prior) : google!.account().catch(() => null);
    const signing = google!.signIn(signal);
    const prior = await before;
    /**
     * Forgets what this sign-in, or an offer it replaced, signed in, unless it was signed in before, the
     * notebook belongs to it, or a newer sign-in came. Another tab's sign-in is left alone.
     */
    const undo = async () => {
      if (mine !== attempt) return;
      const current = (await google!.account().catch(() => null))?.id;
      if (!current || current === prior?.id || current === bound || mine !== attempt) return;
      if (current === account?.id || current === replaced?.account.id) await google!.signOut().catch(() => {});
    };
    let account: GoogleAccount | undefined;
    try {
      account = await signing;
    } catch (e) {
      await undo();
      throw e;
    }
    return { mine, prior, account, undo };
  }

  async function preview(signal?: AbortSignal): Promise<Offer> {
    const earlier = offered;
    const { mine, prior, account, undo } = await signInNow(signal, earlier?.drop() ? earlier : undefined);
    let candidate: SyncEngine | null = null;
    let counts: SyncPreview;
    try {
      await refresh();
      if (bound !== null) throw new AlreadyConnected('The notebook is connected already');
      if (mine !== attempt || signal?.aborted) throw abortError();
      const made = (candidate = newEngine(account.id));
      const stop = () => made.stop();
      signal?.addEventListener('abort', stop);
      try {
        counts = await made.preview();
      } finally {
        signal?.removeEventListener('abort', stop);
      }
      if (mine !== attempt || signal?.aborted) throw abortError();
    } catch (e) {
      candidate?.stop();
      await undo();
      throw e;
    }
    const made = candidate;
    let state: 'open' | 'connecting' | 'over' = 'open';
    let connected: Promise<void> | null = null;
    const open = {
      account,
      prior,
      drop() {
        if (state !== 'open') return false;
        state = 'over';
        made.stop();
        signal?.removeEventListener('abort', cancel);
        return true;
      },
    };
    const offer: Offer = {
      ...counts,
      account: { ...account },
      cancel: async () => {
        if (state !== 'open') return;
        open.drop();
        await undo();
      },
      connect() {
        if (connected) return connected;
        if (state !== 'open') return Promise.reject(abortError());
        state = 'connecting';
        signal?.removeEventListener('abort', cancel);
        return (connected = serial(async () => {
          try {
            await follow();
            if (closed) throw abortError();
            // Connected meanwhile, by another tab: to this account its engine runs already.
            if (bound === account.id) return made.stop();
            if (bound !== null) throw new AlreadyConnected('The notebook is connected to another account');
            use(account.id, made);
            connecting = true;
            await made.connect();
          } catch (e) {
            // Nothing was written: no connection, and no account that was not there before.
            if (engine === made) use(null);
            else made.stop();
            await undo();
            throw e;
          } finally {
            connecting = false;
            state = 'over';
            if (offered === open) offered = null;
          }
          // The sign-in holds the account now: its address is kept from there.
          await learn();
          // What other tabs wrote while this one joined.
          start();
        }).finally(() => void refresh()));
      },
    };
    const cancel = () => void offer.cancel();
    signal?.addEventListener('abort', cancel);
    offered = open;
    return offer;
  }

  // ---- Start ----

  let unwritten = () => {};
  if (available) {
    unwritten = (backend as SyncBackend).written(heard);
    // Launch: a connected notebook syncs, a notebook that is not makes no request.
    void refresh();
  }

  return {
    available,
    view: () => view,
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    async prepare() {
      if (!available) throw unavailable();
      await options.prepare?.();
    },
    preview,
    disconnect() {
      if (!available) return Promise.reject(unavailable());
      return serial(async () => {
        offered?.drop();
        attempt++;
        await follow();
        if (engine) {
          stopped = true;
          await engine.disconnect();
          use(null);
        }
        keep(null);
        await google!.signOut();
      });
    },
    async sync() {
      await (waiting ?? chain);
      if (!engine) return;
      if (stopped) {
        stopped = false;
        engine.start();
      }
      await engine.sync();
    },
    async signIn(signal) {
      const { account, undo } = await signInNow(signal);
      await refresh();
      if (account.id !== bound || !engine) {
        await undo();
        throw new WrongAccount('Signed in to another account than the notebook\'s');
      }
      await learn();
      if (stopped) {
        stopped = false;
        engine.start();
      }
      await engine.sync();
    },
    wake() {
      if (engine && !stopped) engine.wake();
    },
    close() {
      closed = true;
      unwritten();
      offered?.drop();
      if (timer !== undefined) clearTimer(timer);
      timer = undefined;
      if (engine) {
        unlisten();
        engine.stop();
      }
      engine = null;
    },
  };
}
