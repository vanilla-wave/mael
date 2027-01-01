// Sync as the app runs it: one engine for the account storage shows this notebook connected to, over
// the platform's Google sign-in and Drive. Knows nothing of React or of screens: a screen reads view(),
// subscribes, and calls the actions in whatever order the person chooses.
//
// Nothing runs in a build without a sign-in. A notebook that is not connected makes no request: an
// engine exists only while storage shows a connection, or for the connection being offered.
// Which account the notebook belongs to is what storage says. Every request goes out only while the
// sign-in holds that same account, so another account's token never reaches this notebook's engine.
// One rule for the sign-in: while no operation of this tab is under way, it holds the account the
// notebook is bound to in storage, or none. settleSignIn() makes it true at the end of every operation.
//
// The engine is told: edited() after each save of this tab once it is stored, start() at launch and
// when another tab wrote (at most once a `settle` for typing there, at once for a sync commit),
// wake() by the app when it comes to the front or the network returns.

import type { Backend, SyncBackend, Written } from '../core';
import { SyncEngine, boundAccount, type SyncOptions, type SyncPreview, type SyncStatus } from './engine';
import { googleDriveProvider } from './google/drive';
import type { GoogleAccount, GoogleSignIn } from './google/signin';
import { CloudError, abortError, untilAborted, type AuthorizedFetch, type CloudProvider } from './provider';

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
   * Also on abort of preview's signal. Before connect(): no connection, and no account signed in but
   * the notebook's; rejects with NotSignedOut when that sign-out failed. After connect(): stops the
   * attempt only. When nothing was written yet, nothing stays; when the binding was written, by this tab
   * or another, the notebook stays connected and syncs, and disconnect() is how to leave it. Never
   * removes a binding. Resolves once that is settled.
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
   * an AbortError when the person closed the sign-in. Any failure leaves no connection and no account
   * signed in but the notebook's, as cancel() does; also one signed in before. On the web, where tabs
   * share the sign-in, that may end another tab's attempt that has not connected yet with 'auth'.
   */
  preview(signal?: AbortSignal): Promise<Offer>;
  /**
   * Forgets the connection whoever made it, also one being made, then signs out on this device. Notes
   * and cloud files stay. Rejects with NotSignedOut when only the sign-out failed: the notebook is
   * disconnected, and calling it again signs out again. Any other rejection leaves everything as it was,
   * connected and syncing: the screen shows the error and offers to try again.
   */
  disconnect(): Promise<void>;
  /** Exchanges now, through whichever tab of this notebook exchanges. */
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
   * `request` plus `per10KB` for every 10 KB of an upload; for reading a file, body included, `read`,
   * or `request` plus `per10KB` for every 10 KB of its announced length when that is longer; twice as
   * long again after each read that ended late, and half again after one done in a quarter of its time.
   */
  limits?: { request?: number; per10KB?: number; read?: number };
  /** No other tab shares the sign-in (desktop, phone): the sign-in is settled at launch too. */
  alone?: boolean;
};

const OFF: SyncStatus = { state: 'off', synced: null, unsent: 0 };
/** Storage did not say whether the notebook is connected: asked again soon. */
const UNKNOWN: SyncStatus = { state: 'working', synced: null, unsent: 0 };
const ACCOUNT_KEY = 'mael:sync-account';
/** The longest wait before storage is asked again for the binding. */
const MAX_RETRY = 60_000;
/** A file read waits at most `read` times 2 to this: 40 minutes by default, about 24 MB at 10 KB/s. */
const MAX_LEVEL = 3;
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
  const limits = { request: 120_000, per10KB: 1000, read: 300_000, ...options.limits };
  const makeProvider = options.provider ?? ((fetch) => googleDriveProvider({ fetch }));

  /** The account storage showed last, and its engine; both null while not connected. */
  let bound: string | null = null;
  let engine: SyncEngine | null = null;
  let unlisten = () => {};
  /** The last read of the binding failed: what storage shows is not known, which is not "not connected". */
  let unknown = false;
  let known: GoogleAccount | null = null;
  let remembered: GoogleAccount | null = null;
  let view: SyncView = { status: OFF, account: null };
  const listeners = new Set<() => void>();
  let closed = false;

  /** Every preview, sign-in and disconnect; a preview that a newer one replaced stops. */
  let attempt = 0;
  /** The open offer. */
  let offered: { drop(): boolean } | null = null;
  /** Operations under way (preview, connect, sign-in again) and open offers: the sign-in is theirs meanwhile. */
  let operations = 0;
  let offers = 0;
  /** Storage could not be read when the sign-in was to be settled: the next read settles it. */
  let due = false;
  /**
   * The connection this tab is making, from connect() until it settles. It alone owns the engine that
   * joins; cancel() and disconnect() stop it here and wait for its end.
   */
  let making: {
    stop(): void;
    /** Stops the attempt as engine.disconnect() does: records go, the tab lock stays until they are gone. True when its engine did so. */
    disconnect(): Promise<boolean>;
    settled: Promise<unknown>;
  } | null = null;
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
      // Disconnected or moved meanwhile: nothing of this answer is kept.
      if (id !== bound) return;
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
  const slow = (bytes: number) => limits.request + limits.per10KB * Math.ceil(bytes / 10_000);
  /**
   * How slow the line has shown itself, and what each file that once ended late needs: a file read gets
   * `read` times 2 to the larger of the two, at most 2^MAX_LEVEL. A read that ends late raises both by
   * one. A read that arrives sets the line's to what four times its time needs, so one fast read brings
   * it back, and its file's to what twice its time needs: a slow file keeps its time while fast ones
   * pass. wake() forgets the line's. Desktop and phones answer only once the whole body is in, so a long
   * file on a slow line arrives after a try or two, also after a restart. The latest hundred slow files
   * are kept.
   */
  let slowness = 0;
  const needs = new Map<string, number>();
  /**
   * File reads under way. wake() and sync() end those that have run longer than the plain limit, so the
   * network's return or "sync now" gets through; but a file only once in a row, and not one whose length
   * says it needs long, so a long file on a slow line still gets to its end.
   */
  const reading = new Set<{ begun: number; long: boolean; cut(): void }>();
  const spared = new Set<string>();
  function cutLongReads() {
    let cut = 0;
    for (const read of [...reading]) if (!read.long && now() - read.begun > limits.read) (read.cut(), cut++);
    // The exchange it ended backs off as after any 'offline'; once that is in, the engine goes again at once.
    if (cut && engine) {
      const target = engine;
      void target.sync().then(() => target.sync()).catch(() => {});
    }
  }
  /** The least level whose read limit covers `ms`. */
  const levelFor = (ms: number) => Math.min(MAX_LEVEL, Math.max(0, Math.ceil(Math.log2(ms / limits.read))));

  async function timed(url: string, init: RequestInit | undefined): Promise<Response> {
    const outer = init?.signal ?? undefined;
    if (outer?.aborted) throw abortError();
    const read = /[?&]alt=media(&|$)/.test(url);
    const file = read ? /\/files\/([^/?]+)/.exec(url)?.[1] ?? '' : '';
    const level = Math.max(slowness, needs.get(file) ?? 0);
    const begun = now();
    const controller = new AbortController();
    const stop = () => controller.abort();
    outer?.addEventListener('abort', stop);
    let ended = false;
    /** Cut by wake() or sync(): it ends as 'offline' too, but says nothing about the line. */
    let cut = false;
    const expire = () => {
      ended = true;
      controller.abort();
    };
    // At the top level a request's own time comes on top, as for an announced length.
    const plain = read ? limits.read * 2 ** level + (level === MAX_LEVEL ? limits.request : 0) : slow(size(init?.body));
    let timeout = setTimer(expire, plain);
    const entry = {
      begun,
      long: spared.has(file),
      cut: () => {
        cut = true;
        spared.add(file);
        if (spared.size > 100) spared.delete(spared.values().next().value!);
        expire();
      },
    };
    if (read) reading.add(entry);
    try {
      // Ended also when the sign-in's fetch does not listen to the signal.
      const response = await untilAborted(google!.fetch(url, { ...init, signal: controller.signal }), controller.signal);
      // Where the length is announced before the body (the web), a long file gets the time it needs.
      const length = Number(response.headers.get('content-length'));
      if (read && length > 0 && slow(length) > plain) {
        entry.long = true;
        clearTimer(timeout);
        // A clock set back waits no longer than the length needs.
        timeout = setTimer(expire, Math.min(slow(length), Math.max(0, begun + slow(length) - now())));
      }
      // Files as bytes; answers as text, which every platform's Response decodes as UTF-8.
      const body = NO_BODY.has(response.status) ? null
        : await untilAborted<ArrayBuffer | string>(read ? response.arrayBuffer() : response.text(), controller.signal);
      if (read && response.ok) {
        spared.delete(file);
        // A clock set back counts as a fast read.
        const took = Math.max(0, now() - begun);
        slowness = levelFor(4 * took);
        const need = needs.has(file) ? levelFor(2 * took) : 0;
        needs.delete(file);
        if (need) needs.set(file, need);
      }
      return new Response(body, { status: response.status, headers: response.headers });
    } catch (e) {
      if (ended && !outer?.aborted) {
        if (read && !cut) {
          slowness = Math.min(MAX_LEVEL, slowness + 1);
          needs.delete(file);
          needs.set(file, Math.min(MAX_LEVEL, level + 1));
          if (needs.size > 100) needs.delete(needs.keys().next().value!);
        }
        throw new CloudError('offline', 'Google Drive did not answer in time');
      }
      throw e;
    } finally {
      reading.delete(entry);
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
    [engine, bound, known] = [null, id, null];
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

  let launched = false;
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
    // At launch, what a crash or a reload left: always where no other tab shares the sign-in; on the web
    // only while the notebook is bound, as no other tab can be signing in for a connection then.
    const launch = !launched;
    launched = true;
    if (due || (launch && (id !== null || options.alone))) void settleSignIn(launch && !due).catch(() => {});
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
    if (engine && !joining) engine.start();
  }

  function heard(what: Written) {
    if (unknown) void refresh();
    if (what === 'saved') return engine?.edited();
    if (what === 'wake' || what === 'sync') {
      // As if pressed here: a read of this tab that runs longer than usual goes.
      if (what === 'wake') slowness = 0;
      cutLongReads();
      if (!engine || joining) return;
      return what === 'wake' ? engine.wake() : void engine.sync();
    }
    // Without an engine only a sync commit can have connected the notebook.
    if (!engine) return what === 'synced' ? void refresh() : undefined;
    if (what === 'synced') return start();
    // Typing in another tab: one start a `settle`, the last one never lost. A clock set back waits no longer.
    if (timer !== undefined) return;
    const wait = Math.min(started + settle - now(), settle);
    if (wait <= 0) start();
    else timer = setTimer(start, wait);
  }

  // ---- Signing in ----

  /**
   * Makes the rule about the sign-in true once no operation of this tab is under way: it holds the
   * account the notebook is bound to in storage, or none. Storage unreadable: due, for the next read.
   * Rejects with NotSignedOut when the sign-out failed.
   */
  function settleSignIn(launch = false): Promise<void> {
    const idle = () => available && !operations && !offers && !signing && !closed;
    return serial(async () => {
      if (!idle()) return;
      // The account first, then what storage binds: a sign-in another tab makes meanwhile shows as a change.
      const before = (await google!.account().catch(() => null))?.id;
      let id: string | null;
      try {
        id = boundAccount(await (backend as SyncBackend).readSync());
      } catch {
        // Asked again, as the binding is: the read that succeeds settles it.
        due = true;
        return missed();
      }
      due = false;
      // On the web a launch settles only a bound notebook: no other tab can be signing in for one then.
      if (launch && id === null && !options.alone) return;
      const current = (await google!.account().catch(() => null))?.id;
      if (!current || current !== before || current === id || !idle()) return;
      await changing(() => google!.signOut()).catch(() => {
        throw new NotSignedOut('The Google account is still signed in on this device');
      });
    });
  }

  /** Runs a preview, a connect or a sign-in again; at its end, however it ends, the sign-in is settled. */
  async function operation<T>(run: () => Promise<T>): Promise<T> {
    operations++;
    try {
      return await run();
    } finally {
      operations--;
      await settleSignIn().catch(() => {});
    }
  }

  /** Opens the sign-in within the gesture. */
  async function signInNow(signal?: AbortSignal) {
    if (!available || closed) throw unavailable();
    const mine = ++attempt;
    return { mine, account: await openSignIn(signal) };
  }

  async function preview(signal?: AbortSignal): Promise<Offer> {
    // Known connected, or connecting: no window opens.
    if (available && (bound !== null || making)) throw new AlreadyConnected('The notebook is connected already');
    offered?.drop();
    counting?.stop();
    return operation(() => offerFrom(signal));
  }

  async function offerFrom(signal?: AbortSignal): Promise<Offer> {
    const { mine, account } = await signInNow(signal);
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
      throw e;
    }
    const made = candidate;
    let state: 'open' | 'connecting' | 'over' = 'open';
    /** Set by cancel(), the signal or disconnect(): the attempt stops. */
    let cancelled = false;
    /** The engine's own disconnect() that disconnect() started while this joined: it keeps the lock. */
    let disconnecting: Promise<void> | null = null;
    let connected: Promise<void> | null = null;
    const open = {
      drop() {
        if (state !== 'open') return false;
        state = 'over';
        offers--;
        made.stop();
        signal?.removeEventListener('abort', cancel);
        return true;
      },
    };

    /**
     * Connects, from the confirmation on. Storage decides how it ends, also after a cancel: a binding
     * written by this tab or another stays and syncs; otherwise nothing stays.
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
          // A disconnect between the queue and here ends it before it begins.
          if (cancelled) throw abortError();
          await made.connect();
        } finally {
          if (joining === made) joining = null;
        }
        await refresh();
        if (unknown) throw new Error('Could not read the connection on this device');
        if (bound === null) throw abortError();
        if (bound !== account.id) throw new AlreadyConnected('The notebook is connected to another account');
        // The address the person confirmed, once storage showed the binding; the sign-in may hold
        // another account by now.
        keep(account);
        known = { ...account };
        changed();
        // What other tabs wrote while this one joined; a join a cancel cut short goes on from here.
        start();
      } catch (e) {
        // A disconnect under way owns the engine until its records are gone; otherwise it stops here.
        if (disconnecting) await disconnecting.catch(() => {});
        else made.stop();
        await refresh();
        // Bound to this account all the same (another tab, or storage unread): the engine is the notebook's.
        if (engine === made) start();
        throw e;
      }
    }

    const offer: Offer = {
      ...counts,
      account: { ...account },
      cancel: async () => {
        if (state === 'open') {
          open.drop();
          return settleSignIn();
        }
        if (state !== 'connecting' || !connected) return;
        stopAttempt();
        await connected.catch(() => {});
      },
      connect() {
        if (connected) return connected;
        if (state !== 'open') return Promise.reject(abortError());
        state = 'connecting';
        offers--;
        const run = operation(connecting);
        const mine = {
          stop: stopAttempt,
          disconnect: () => {
            cancelled = true;
            if (joining !== made) return Promise.resolve(false);
            disconnecting = made.disconnect();
            return disconnecting.then(() => true);
          },
          settled: run.catch(() => {}),
        };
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
      if (joining === made && !disconnecting) made.stop();
    }
    // The caller learns of a failed sign-out only from its own cancel().
    const cancel = () => void offer.cancel().catch(() => {});
    signal?.addEventListener('abort', cancel);
    offers++;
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
      signing?.abort();
      // The connection being made ends first, in its engine's own disconnect: it keeps the tab lock until
      // the records are gone, so no other tab exchanges meanwhile; storage then says what is left.
      const made = making;
      let failed: { error: unknown } | null = null;
      let removed = false;
      if (made) {
        const stopping = made.disconnect().then((done) => void (removed = done), (error: unknown) => void (failed = { error }));
        await made.settled;
        await stopping;
      }
      if (failed) {
        // Its binding stays, and the connection syncs on.
        await settleSignIn().catch(() => {});
        throw (failed as { error: unknown }).error;
      }
      try {
        await serial(async () => {
          await follow();
          if (unknown) {
            // The records are gone already, removed by the connection's own engine: nothing is left to read.
            if (!removed) throw new Error('Could not read the connection on this device');
            if (engine) use(null);
          }
          const current = engine;
          if (current) {
            try {
              await current.disconnect();
            } catch (e) {
              // Everything as it was: connected, and syncing again. The engine kept the tab lock all along.
              if (engine === current) current.start();
              throw e;
            }
            use(null);
          }
          keep(null);
        });
      } catch (e) {
        // Still connected, or not known: the sign-in follows what storage shows, as after any operation.
        await settleSignIn().catch(() => {});
        throw e;
      }
      await changing(() => google!.signOut()).catch(() => {
        throw new NotSignedOut('Disconnected, but the Google account is still signed in on this device');
      });
    },
    async sync() {
      // "Sync now" does not wait for a read that has run longer than usual.
      cutLongReads();
      if (unknown) void refresh();
      await chain;
      if (!engine || joining) return;
      // A tab that waits for the lock exchanges nothing itself: the tab that holds it does, at once.
      (backend as SyncBackend).nudge('sync');
      await engine.sync();
    },
    signIn(signal) {
      // An open offer would keep a refused account signed in: signing in again replaces it.
      offered?.drop();
      counting?.stop();
      return operation(async () => {
        const { mine, account } = await signInNow(signal);
        await refresh();
        if (unknown) throw new Error('Could not read the connection on this device');
        // Refused: its end signs it out, also when it was signed in before.
        if (account.id !== bound || !engine) throw new WrongAccount('Signed in to another account than the notebook\'s');
        await learn();
        // A disconnect, a close or another tab may have moved the binding meanwhile.
        const current = engine;
        if (closed || mine !== attempt || account.id !== bound || !current) return;
        await current.sync();
        // Other tabs of the notebook may wait for a sign-in: the exchange shows them it holds.
        (backend as SyncBackend).nudge('sync');
      });
    },
    wake() {
      // Back to the front, or the network is back: how slow the line was is old news, and a read that
      // has run longer than usual goes, so the exchange starts again.
      slowness = 0;
      cutLongReads();
      if (unknown) void refresh();
      if (!engine || joining) return;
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
