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
  /**
   * Also on abort of preview's signal. Before connect(): nothing stays, no connection, and the account is
   * forgotten unless it was signed in before; rejects with NotSignedOut when that sign-out failed. After
   * connect(): stops the attempt only. When nothing was written yet, nothing stays and the sign-in is
   * undone; when the binding was written, by this tab or another, the notebook stays connected and
   * syncs, and disconnect() is how to leave it. Never removes a binding. Resolves once that is settled.
   */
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
  /**
   * Stops sync, forgets the connection whoever made it, also one being made, then signs out on this
   * device. Notes and cloud files stay. Rejects with NotSignedOut when only the sign-out failed: the notebook is disconnected, and
   * calling it again signs out again. Any other rejection: the notebook is still connected, sync stays
   * stopped and the account stays signed in.
   */
  disconnect(): Promise<void>;
  /** Exchanges now, through whichever tab of this notebook exchanges; also starts again after a failed disconnect. */
  sync(): Promise<void>;
  /** Call from a user gesture, when the status says signin. Rejects with WrongAccount, signed out again, for another account than the notebook's. */
  signIn(signal?: AbortSignal): Promise<void>;
  /** The app came to the front, or the network came back. Tells the other tabs too. */
  wake(): void;
  /** Stops everything this object started. */
  close(): void;
};

/** The notebook is connected already, maybe by another tab. */
export class AlreadyConnected extends Error {}
/** The account signed in is not the one the notebook is connected to. Names neither. */
export class WrongAccount extends Error {}
/** The notebook is disconnected, but the account is still signed in on this device. */
export class NotSignedOut extends Error {}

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
  /**
   * How long a cloud request may take before it counts as 'offline', in ms, on the engine's timers:
   * `request` plus `perUpload` for every 20 KB of an upload; `read`, body included, for a file.
   */
  limits?: { request?: number; perUpload?: number; read?: number };
};

const OFF: SyncStatus = { state: 'off', synced: null, unsent: 0 };
/** Storage did not say whether the notebook is connected: asked again soon. */
const UNKNOWN: SyncStatus = { state: 'working', synced: null, unsent: 0 };
const ACCOUNT_KEY = 'mael:sync-account';
/** The longest wait before storage is asked again for the binding. */
const MAX_RETRY = 60_000;
/** Statuses a Response is built without a body for. */
const NO_BODY = new Set([204, 205, 304]);

/** The size of a request body, in bytes as far as it is known. */
function size(body: RequestInit['body']): number {
  if (!body) return 0;
  if (typeof body === 'string') return new TextEncoder().encode(body).length;
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return body.byteLength;
  return 0;
}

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
  const limits = { request: 120_000, perUpload: 1000, read: 300_000, ...options.limits };
  const makeProvider = options.provider ?? ((fetch) => googleDriveProvider({ fetch }));

  /** The account storage showed last, and its engine; both null while not connected. */
  let bound: string | null = null;
  let engine: SyncEngine | null = null;
  let unlisten = () => {};
  /** A disconnect failed: the engine stays stopped until sync() or another disconnect. */
  let stopped = false;
  /** The last read of the binding failed: what storage shows is not known, which is not "not connected". */
  let unknown = false;
  let known: GoogleAccount | null = null;
  let remembered: GoogleAccount | null = null;
  let view: SyncView = { status: OFF, account: null };
  const listeners = new Set<() => void>();
  let closed = false;

  /** Every sign-in this object starts; only the newest may undo itself. */
  let attempt = 0;
  /** The open offer, and its sign-in. */
  let offered: { drop(): boolean } | null = null;
  /**
   * The newest sign-in of this object that nothing has confirmed yet (no connection, no match with the
   * notebook) and nothing has undone: the next sign-in replaces it and, failing, undoes it too.
   */
  let unconfirmed: Replaced | null = null;
  /**
   * The connection this tab is making, from connect() until it settles. It alone owns the engine that
   * joins; cancel() and disconnect() stop it here and wait for its end, which leaves nothing behind.
   */
  let making: { stop(): void; settled: Promise<unknown> } | null = null;
  /** The engine of `making` while it joins: storage is not followed meanwhile, and announcements wait for its end. */
  let joining: SyncEngine | null = null;
  /** The engine of a preview still counting: a newer preview, disconnect() and close() stop it. */
  let counting: SyncEngine | null = null;

  // ---- The view ----

  function changed() {
    const status = engine?.status() ?? (unknown ? UNKNOWN : OFF);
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

  /**
   * The current sign-in of this object until it settles; a newer one aborts it and takes its place, so
   * a replaced one never holds requests back. Sign-outs under way. A count of every one begun or ended.
   */
  let signing: AbortController | null = null;
  let signingOut = 0;
  let epoch = 0;
  /** Runs a sign-out of this object: no request leaves while it may change the account. */
  async function changing<T>(run: () => Promise<T>): Promise<T> {
    [signingOut, epoch] = [signingOut + 1, epoch + 1];
    try {
      return await run();
    } finally {
      [signingOut, epoch] = [signingOut - 1, epoch + 1];
    }
  }
  /** Opens the sign-in, as the current one: the one before is aborted. Ends when the caller's signal aborts. */
  function openSignIn(signal?: AbortSignal): Promise<GoogleAccount> {
    signing?.abort();
    const mine = (signing = new AbortController());
    const stop = () => mine.abort();
    if (signal?.aborted) stop();
    signal?.addEventListener('abort', stop);
    epoch++;
    return google!.signIn(mine.signal).finally(() => {
      // Also a replaced one: a request asked while it ended does not leave.
      epoch++;
      if (signing === mine) signing = null;
      signal?.removeEventListener('abort', stop);
    });
  }
  /** No sign-in or sign-out of this object may change the account now. */
  const settled = () => !signing && !signingOut;

  const providers = new Map<string, CloudProvider>();
  /**
   * Sends one request, and reads its answer whole, within `limits`: a request that never answers ends
   * as 'offline', so the engine backs off and its queue goes on.
   */
  async function timed(url: string, init: RequestInit | undefined): Promise<Response> {
    const outer = init?.signal ?? undefined;
    if (outer?.aborted) throw abortError();
    const read = /[?&]alt=media(&|$)/.test(url);
    const ms = read ? limits.read : limits.request + limits.perUpload * Math.ceil(size(init?.body) / 20_000);
    const controller = new AbortController();
    const stop = () => controller.abort();
    outer?.addEventListener('abort', stop);
    let late = false;
    const timeout = setTimer(() => {
      late = true;
      controller.abort();
    }, ms);
    try {
      const response = await google!.fetch(url, { ...init, signal: controller.signal });
      const body = NO_BODY.has(response.status) ? null : await response.arrayBuffer();
      return new Response(body, { status: response.status, headers: response.headers });
    } catch (e) {
      if (late && !outer?.aborted) throw new CloudError('offline', 'Google Drive did not answer in time');
      throw e;
    } finally {
      clearTimer(timeout);
      outer?.removeEventListener('abort', stop);
    }
  }

  /**
   * One provider per account, for the life of this object: the cloud's pace stays with it. A request
   * goes out only when the sign-in holds that account, and no sign-in or sign-out of this object began
   * or ended while that was asked: the account cannot change between the check and the request.
   */
  function providerFor(id: string) {
    let provider = providers.get(id);
    if (!provider) {
      const fetch: AuthorizedFetch = async (url, init) => {
        const asked = epoch;
        const holds = settled() && (await google!.account())?.id === id;
        if (!holds || !settled() || asked !== epoch) throw new CloudError('auth', 'Sign in to Google again');
        return timed(url, init);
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
    // Not connected any more, here or by another tab: the address goes too.
    if (!id) keep(null);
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

  // Binding changes and the steps of connecting and disconnecting run one at a time; a join runs
  // outside, so that nothing waits for its first exchange.
  let chain: Promise<unknown> = Promise.resolve();
  function serial<T>(task: () => Promise<T>): Promise<T> {
    const run = chain.then(task);
    chain = run.catch(() => {});
    return run;
  }

  // While the binding is unknown, storage is asked again by a timer that waits longer each time, and
  // at once on wake(), sync() and a save of this tab.
  let retry: Timer | undefined;
  let retries = 0;
  function missed() {
    unknown = true;
    changed();
    if (retry !== undefined || closed) return;
    retry = setTimer(() => {
      retry = undefined;
      void refresh();
    }, Math.min(MAX_RETRY, 1000 * 2 ** retries++));
  }
  function answered() {
    if (retry !== undefined) clearTimer(retry);
    [retry, retries, unknown] = [undefined, 0, false];
  }

  /** Reads which account storage shows, and follows it; not while this tab joins. */
  async function follow() {
    if (joining || closed) return;
    let id;
    try {
      id = boundAccount(await (backend as SyncBackend).readSync());
    } catch {
      // Storage did not answer: unknown, and asked again.
      return missed();
    }
    if (closed || joining) return;
    answered();
    if (id !== bound) use(id);
    else changed();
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
    if (engine && !stopped && !joining) engine.start();
  }

  function heard(what: Written) {
    if (unknown) void refresh();
    if (what === 'saved') return engine?.edited();
    if (what === 'wake' || what === 'sync') {
      if (!engine || stopped || joining) return;
      return what === 'wake' ? engine.wake() : void engine.sync();
    }
    // Without an engine, or with one a failed disconnect stopped, only a sync commit can have moved the binding.
    if (!engine || stopped) return what === 'synced' ? void refresh() : undefined;
    if (what === 'synced') return start();
    // Typing in another tab: one start a `settle`, the last one never lost. A clock set back waits no longer.
    if (timer !== undefined) return;
    const wait = Math.min(started + settle - now(), settle);
    if (wait <= 0) start();
    else timer = setTimer(start, wait);
  }

  // ---- Signing in ----

  /**
   * Starts a sign-in within the gesture, reading the account it replaces in the same moment, or taking
   * what was there before an unconfirmed sign-in this one replaces.
   */
  async function signInNow(signal?: AbortSignal) {
    if (!available || closed) throw unavailable();
    const mine = ++attempt;
    const replaced = unconfirmed;
    const before = replaced ? Promise.resolve(replaced.prior) : google!.account().catch(() => null);
    const signed = openSignIn(signal);
    const prior = await before;
    let mark: Replaced | null = null;
    /** A connection took this sign-in over: it undoes it, whatever sign-in came after. */
    let owned = false;
    /** This sign-in, not a newer one, is to undo what it signed in. */
    const mayUndo = () => owned ? !signing && unconfirmed?.account.id !== account?.id : mine === attempt;
    /**
     * Forgets what this sign-in, or one it replaced, signed in, unless it was signed in before, the
     * notebook belongs to it, or a newer sign-in is responsible for it. Another tab's sign-in is left alone.
     */
    const undo = async (report = false) => {
      if (!mayUndo()) return;
      const current = (await google!.account().catch(() => null))?.id;
      // A sign-in that began meanwhile took this one over, and undoes it if it fails.
      if (!mayUndo()) return;
      if (unconfirmed === mark || unconfirmed === replaced) unconfirmed = null;
      if (!current || current === prior?.id || current === bound) return;
      if (current !== account?.id && current !== replaced?.account.id) return;
      await changing(() => google!.signOut()).catch(() => {
        if (report) throw new NotSignedOut('The Google account is still signed in on this device');
      });
    };
    /** Nothing is to undo any more: the account is the notebook's, or a connection takes it over. */
    const confirm = () => {
      owned = true;
      if (unconfirmed === mark) unconfirmed = null;
    };
    let account: GoogleAccount | undefined;
    try {
      account = await signed;
    } catch (e) {
      await undo();
      throw e;
    }
    if (mine === attempt) unconfirmed = mark = { account, prior };
    return { mine, prior, account, undo, confirm };
  }

  async function preview(signal?: AbortSignal): Promise<Offer> {
    // Known connected, or connecting: no window opens.
    if (available && (bound !== null || making)) throw new AlreadyConnected('The notebook is connected already');
    offered?.drop();
    counting?.stop();
    const { mine, account, undo, confirm } = await signInNow(signal);
    let candidate: SyncEngine | null = null;
    let counts: SyncPreview;
    try {
      await refresh();
      if (bound !== null || making) throw new AlreadyConnected('The notebook is connected already');
      if (unknown) throw new Error('Could not read the connection on this device');
      if (mine !== attempt || signal?.aborted || closed) throw abortError();
      const made = (candidate = newEngine(account.id));
      const stop = () => made.stop();
      signal?.addEventListener('abort', stop);
      counting = made;
      try {
        counts = await made.preview();
      } finally {
        signal?.removeEventListener('abort', stop);
        if (counting === made) counting = null;
      }
      if (mine !== attempt || signal?.aborted) throw abortError();
    } catch (e) {
      candidate?.stop();
      await undo();
      throw e;
    }
    const made = candidate;
    let state: 'open' | 'connecting' | 'over' = 'open';
    /** Set by cancel(), the signal or disconnect(): the attempt stops. */
    let cancelled = false;
    let connected: Promise<void> | null = null;
    const open = {
      drop() {
        if (state !== 'open') return false;
        state = 'over';
        made.stop();
        signal?.removeEventListener('abort', cancel);
        return true;
      },
    };

    /**
     * Connects, from the confirmation on. Storage decides how it ends, also after a cancel: a binding
     * written by this tab or another stays and syncs; otherwise nothing stays, and the sign-in is undone.
     */
    async function connecting() {
      try {
        const own = await serial(async () => {
          await follow();
          if (closed || cancelled) throw abortError();
          if (unknown) throw new Error('Could not read the connection on this device');
          // Connected meanwhile, by another tab: to this account its engine runs here already.
          if (bound === account.id) return false;
          if (bound !== null) throw new AlreadyConnected('The notebook is connected to another account');
          use(account.id, made);
          joining = made;
          return true;
        });
        if (!own) {
          made.stop();
          return void (await learn());
        }
        try {
          await made.connect();
        } finally {
          if (joining === made) joining = null;
        }
        await refresh();
        if (bound === null) throw abortError();
        if (bound !== account.id) throw new AlreadyConnected('The notebook is connected to another account');
        // The address the person confirmed, once storage showed the binding; the sign-in may hold
        // another account by now. Not read: the engine reads storage itself, and the binding is followed.
        if (!unknown) {
          keep(account);
          known = { ...account };
          changed();
        }
        // What other tabs wrote while this one joined; a join a cancel cut short goes on from here.
        start();
      } catch (e) {
        made.stop();
        await refresh();
        await undo();
        throw e;
      }
    }

    const offer: Offer = {
      ...counts,
      account: { ...account },
      cancel: async () => {
        if (state === 'open') {
          open.drop();
          return undo(true);
        }
        if (state !== 'connecting' || !connected) return;
        stopAttempt();
        await connected.catch(() => {});
      },
      connect() {
        if (connected) return connected;
        if (state !== 'open') return Promise.reject(abortError());
        state = 'connecting';
        // The connection owns the sign-in from here: its own failure undoes it.
        confirm();
        const run = connecting();
        const mine = { stop: stopAttempt, settled: run.catch(() => {}) };
        making = mine;
        return (connected = run.finally(() => {
          state = 'over';
          signal?.removeEventListener('abort', cancel);
          if (offered === open) offered = null;
          if (making === mine) making = null;
        }));
      },
    };
    /** Stops the attempt: a join cut short before it wrote leaves nothing; storage decides the rest. */
    function stopAttempt() {
      cancelled = true;
      if (joining === made) made.stop();
    }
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
    async disconnect() {
      if (!available) throw unavailable();
      offered?.drop();
      counting?.stop();
      attempt++;
      // Sync stops first; it stays stopped when anything below fails.
      if (engine) {
        stopped = true;
        engine.stop();
      }
      // The connection being made ends first; storage then says what is to remove.
      const made = making;
      made?.stop();
      await made?.settled;
      await serial(async () => {
        if (engine) {
          stopped = true;
          engine.stop();
        }
        await follow();
        if (unknown) throw new Error('Could not read the connection on this device');
        if (engine) {
          stopped = true;
          await engine.disconnect();
          use(null);
        }
        keep(null);
      });
      unconfirmed = null;
      await changing(() => google!.signOut()).catch(() => {
        throw new NotSignedOut('Disconnected, but the Google account is still signed in on this device');
      });
    },
    async sync() {
      if (unknown) void refresh();
      await chain;
      if (!engine || joining) return;
      if (stopped) {
        stopped = false;
        engine.start();
      }
      // A tab that waits for the lock exchanges nothing itself: the tab that holds it does, at once.
      (backend as SyncBackend).nudge('sync');
      await engine.sync();
    },
    async signIn(signal) {
      const { mine, account, undo, confirm } = await signInNow(signal);
      await refresh();
      if (account.id !== bound || !engine) {
        await undo();
        // Refused: also when it was signed in before, or the next sign-in would offer it again.
        if (account.id !== bound && (await google!.account().catch(() => null))?.id === account.id) {
          await changing(() => google!.signOut()).catch(() => {});
        }
        throw new WrongAccount('Signed in to another account than the notebook\'s');
      }
      confirm();
      await learn();
      // A disconnect, a close or another tab may have moved the binding meanwhile.
      const current = engine;
      if (closed || mine !== attempt || account.id !== bound || !current) return;
      if (stopped) {
        stopped = false;
        current.start();
      }
      await current.sync();
    },
    wake() {
      if (unknown) void refresh();
      if (!engine || stopped || joining) return;
      engine.wake();
      (backend as SyncBackend).nudge('wake');
    },
    close() {
      closed = true;
      attempt++;
      unwritten();
      signing?.abort();
      offered?.drop();
      counting?.stop();
      making?.stop();
      if (timer !== undefined) clearTimer(timer);
      if (retry !== undefined) clearTimer(retry);
      [timer, retry] = [undefined, undefined];
      if (engine) {
        unlisten();
        engine.stop();
      }
      engine = null;
    },
  };
}
