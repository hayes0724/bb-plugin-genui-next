// The theme sync service (design §1.2–§2, §7, §8): keeps the appearance
// layers reconciled with BB's palette selection. Wakes start an observation;
// an observation decides (decide.ts); a run claims, fetches, stages and
// commits (run.ts). It never writes the palette selection (invariant 1).
// Server only.
//
// BB keeps one service object and calls start() again after each stop. Each
// start is a session with its own memory, subscriptions, timers and run, so
// a restart begins with empty memory (rebuilt by one startup run), and an
// older session's teardown cannot touch a newer one.
import type { ChangeSignal } from "../appearance/model";
import type { AppearanceStore, AppearanceView, Tx } from "../appearance/store";
import type { AssetStep } from "./assets";
import type { Fault } from "./commit";
import { decide, type Cause, type Hold, type Last } from "./decide";
import { PRESENT_OUTCOMES, type LastRun, type RunCause } from "./model";
import { observe, type Observation, type Target, type Timers } from "./observe";
import { retryScope } from "./retry-scope";
import { commitFailure, executeRun, type FailureReason, type Intent, type RunDeps, type RunHost, type RunOutcome } from "./run";

export type SyncEvent = "system:config-changed" | "system:changed" | "realtime:connection";

export interface SyncHost extends RunHost {
  subscribe(event: SyncEvent, callback: (payload: unknown) => void): () => void;
}

export interface SyncDeps {
  host: SyncHost;
  store: AppearanceStore;
  assets: AssetStep;
  /** signalAll bound to the host. */
  signal: (view: ChangeSignal) => void;
  now?: () => number;
  timers?: Timers;
  pollMs?: number;
  readTimeoutMs?: number;
  fetchTimeoutMs?: number;
  assetTimeoutMs?: number;
  holdMs?: number;
  /** Tests only: the run's commit fault points. */
  fault?: Fault;
  /** Where the service reports what it cannot otherwise surface (bb.log.warn). */
  log?: (message: string) => void;
}

export type Phase = "idle" | "observing" | "holding" | "waiting_supplier" | "running" | "waiting_retry" | "stopped";

export interface RequestOptions {
  /** Reset to theme against a reviewed revision: edits written after it survive the reset. */
  keepEditsAfter?: number;
  /** A retry of one setting or asset (`theme retry PATH`, retry-scope.ts). */
  path?: string;
}

/** What a wake led to; a request waits for its run. */
export type WakeResult =
  | { kind: "skipped" }
  | { kind: "stale" }
  | { kind: "idle" }
  | { kind: "holding" }
  | { kind: "waiting_supplier" }
  | { kind: "superseded" }
  | { kind: "ran"; outcome: RunOutcome };

/** Backoff for retryable failures: 2, 4, 8, 16, 32 s, then every 60 s. */
export const BACKOFF_MS = [2_000, 4_000, 8_000, 16_000, 32_000, 60_000] as const;
export const backoffFor = (attempt: number) => BACKOFF_MS[Math.min(attempt - 1, BACKOFF_MS.length - 1)]!;

const NO_INTENT: Intent = { reapply: false, refetch: "none" };
const REFETCH_ORDER = { none: 0, failed: 1, all: 2 } as const;
/** Merged requests keep every edit any of them would keep: the earliest reviewed revision wins. */
const mergeIntent = (a: Intent, b: Intent): Intent => {
  const keep = [a.keepEditsAfter, b.keepEditsAfter].filter((value): value is number => value !== undefined);
  const refetch = REFETCH_ORDER[a.refetch] >= REFETCH_ORDER[b.refetch] ? a.refetch : b.refetch;
  // Scoped retries merge to the union of their assets; any unscoped one reads every failed asset.
  const failing = [a, b].filter((intent) => intent.refetch === "failed");
  const only = refetch === "failed" && failing.every((intent) => intent.only !== undefined) ? [...new Set(failing.flatMap((intent) => intent.only!))] : undefined;
  return {
    reapply: a.reapply || b.reapply,
    refetch,
    ...(only === undefined ? {} : { only }),
    ...(keep.length > 0 ? { keepEditsAfter: Math.min(...keep) } : {}),
  };
};

interface Running {
  target: Target;
  generation: number;
  abort: AbortController;
  again: boolean;
  againIntent: Intent;
  /** Requests merged into the follow-up observation, resolved with its result. */
  againWaiters: Array<(result: WakeResult) => void>;
  /** What asked for the follow-up: a request's cause wins over an event's, else the latest. */
  againCause: RunCause | null;
  done: Promise<WakeResult>;
}

/** Why a wake happened, for the run it may start. Required for a request's or a follow-up's wake. */
export interface Origin {
  cause: RunCause;
  followUp: boolean;
}

export interface SyncState {
  phase: Phase;
  observed: Observation | null;
  last: Last | null;
  hold: Hold | null;
  waitingSupplier: { identity: string; status: string } | null;
  retry: { identity: string; fingerprint: string | null; at: number; attempt: number; reason: string } | null;
  lastError: { reason: string; path?: string; message: string; at: number } | null;
  /** What woke the last run this session started (memory only). */
  lastRun: LastRun | null;
}

/** Staging may download for up to 60 s (the download limit) and wait for the hasher. */
export const ASSET_TIMEOUT_MS = 120_000;

const STOPPED: SyncState = { phase: "stopped", observed: null, last: null, hold: null, waitingSupplier: null, retry: null, lastError: null, lastRun: null };

/**
 * A wake's own cause, as a run records it: every cause but a request's and a
 * follow-up's, which only the wake's caller knows and must pass in. The type
 * makes the table exhaustive, so a new cause fails to compile until it has
 * one.
 */
const RUN_CAUSE: Record<Exclude<Cause, "request" | "again">, RunCause> = {
  config: "event:system:config-changed",
  supplier: "event:system:changed",
  poll: "poll",
  retry: "retry",
  startup: "startup",
  reconnect: "reconnect",
  superseded: "superseded",
};


type RequestResult = WakeResult | { kind: "nothing" } | { kind: "timeout" } | { kind: "refused"; message: string };

export function createThemeSync(deps: SyncDeps) {
  const now = deps.now ?? Date.now;
  const timers: Timers = deps.timers ?? {
    setTimeout: (callback, ms) => setTimeout(callback, ms),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  };
  const pollMs = deps.pollMs ?? 10_000;
  const readTimeoutMs = deps.readTimeoutMs ?? 10_000;
  const holdMs = deps.holdMs ?? 60_000;
  const head = () => deps.store.read();
  const log = deps.log ?? (() => {});
  const describeError = (error: unknown) => (error instanceof Error ? error.message : String(error));

  /** Everything a commit needs except its signal and callback; only guarded() completes it. */
  const baseDeps: Omit<RunDeps, "onCommitted" | "signal"> = {
    store: deps.store,
    host: deps.host,
    assets: deps.assets,
    timers,
    fetchTimeoutMs: deps.fetchTimeoutMs ?? 10_000,
    readTimeoutMs,
    assetTimeoutMs: deps.assetTimeoutMs ?? ASSET_TIMEOUT_MS,
    ...(deps.fault === undefined ? {} : { fault: deps.fault }),
  };

  /**
   * How a guarded commit is signalled. A session sends through its own
   * signal, which records what it sent, and when the commit ends signals a
   * head past the last signal once. Without a session (the service is
   * stopped) a commit signals through the host and nothing catches up: the
   * next start signals the head (T5).
   */
  interface Signals {
    send(view: ChangeSignal): void;
    catchUp(): void;
  }
  const detached: Signals = { send: (view) => deps.signal({ seq: view.seq, epoch: view.epoch }), catchUp: () => {} };

  /**
   * The one way the service commits: a run, the failure it commits when the
   * selected theme's plugin is not running, and an edit (commit-paths.test.ts
   * holds every committing call to this form, on the syntax tree). `work`
   * gets the deps; an exception it throws goes to `failed`, told whether one
   * of its commits had changed the head. Whatever happens, when it ends a
   * head past the last signal is signalled once.
   */
  async function guarded<T>(
    signals: Signals,
    work: (deps: RunDeps) => Promise<T> | T,
    failed: (error: unknown, committed: boolean) => T,
  ): Promise<T> {
    let committed = false;
    try {
      return await work({ ...baseDeps, signal: signals.send, onCommitted: () => (committed = true) });
    } catch (error) {
      return failed(error, committed);
    } finally {
      signals.catchUp();
    }
  }

  /**
   * A run's failure handler: it never throws, so a run's guard never rejects.
   * An exception the run did not expect is `internal`, committed if one of its
   * commits changed the head, retried only if none did.
   */
  const runFailed =
    (abort: AbortSignal | null) =>
    (error: unknown, committed: boolean): RunOutcome => {
      if (abort?.aborted === true) return { kind: "superseded", wake: false };
      log(`theme sync: ${committed ? "after a commit" : "before any commit"}: ${describeError(error)}`);
      return { kind: "failed", reason: "internal", message: describeError(error), retryable: !committed, committed };
    };

  /**
   * An edit (one store transaction), committed and signalled through the
   * guard. It rejects only when nothing committed; once the transaction has
   * committed, a signal that throws is logged and the edit answers with its
   * value (the guard, or the next poll tick, signals the head).
   */
  async function edit<T>(body: (tx: Tx) => T): Promise<T> {
    const done: { value?: T } = {};
    return guarded(
      current?.signals ?? detached,
      (deps) => {
        const result = deps.store.transact(body);
        done.value = result.value;
        if (result.changed) {
          deps.onCommitted();
          deps.signal(result.view);
        }
        return result.value;
      },
      (error, committed) => {
        if (!committed) throw error;
        log(`theme sync: an edit's signal: ${describeError(error)}`);
        return done.value as T;
      },
    );
  }

  /** The newest start's session; null while stopped. */
  let current: Session | null = null;

  interface Session {
    signals: Signals;
    open(): void;
    close(reason: unknown): void;
    wake(cause: Cause, intent?: Intent, requestFor?: string | null, origin?: Origin): Promise<WakeResult>;
    request(kind: "retry" | "reapply", waitMs: number, options?: RequestOptions): Promise<RequestResult>;
    featureSignalled(view: ChangeSignal): void;
    snapshot(): SyncState;
  }

  function session(stopSignal: AbortSignal): Session {
    let stopped = false;
    let tickets = 0;
    let acted = 0;
    let observing = 0;
    let running: Running | null = null;
    let pollTimer: unknown = null;
    let retryTimer: unknown = null;
    /**
     * Consecutive retryable failures of one target (its identity and supplier
     * fingerprint). Kept apart from the pending retry, which a retry wake
     * clears before it observes (idle clause 1 would otherwise find it
     * waiting). Reset by a request and by a run for any other target (§7):
     * startRun is the one place a run begins, so every path that changes the
     * target passes it. A success needs no reset of its own: the same target
     * with the same fingerprint runs again only on a request. A new session
     * starts with none.
     */
    let backoff: { identity: string; fingerprint: string | null; attempt: number } | null = null;
    const counting = (target: Target) => backoff !== null && backoff.identity === target.identity && backoff.fingerprint === target.fingerprint;
    const unsubscribes: Array<() => void> = [];
    const state: Omit<SyncState, "phase"> = { observed: null, last: null, hold: null, waitingSupplier: null, retry: null, lastError: null, lastRun: null };
    /** The last {seq, epoch} this session signalled, the start signal included. */
    let signalled: ChangeSignal | null = null;

    function signal(view: ChangeSignal): void {
      deps.signal({ seq: view.seq, epoch: view.epoch });
      signalled = { seq: view.seq, epoch: view.epoch };
    }

    /**
     * When a run ends, however it ends: a head past the last signal (a commit
     * whose signal threw or was skipped) is signalled once. Panels already at
     * that seq skip the re-read.
     */
    function signalIfBehind(): void {
      const view = head();
      if (signalled !== null && signalled.epoch === view.epoch && signalled.seq >= view.seq) return;
      try {
        signal(view);
      } catch {
        // Tried again when the next run ends.
      }
    }

    /**
     * A feature's own commit (an edit in background, chat, fonts or generative
     * UI), already signalled on the channels whose panels read what it changed.
     * When it directly follows the last signal (same epoch, the next seq),
     * every other channel is still current, so the record moves to it and the
     * next tick signals nothing. After a gap (a commit nobody signalled, or one
     * whose signal failed) the record stays, and the tick signals every
     * channel as before.
     */
    function featureSignalled(view: ChangeSignal): void {
      if (signalled !== null && signalled.epoch === view.epoch && signalled.seq + 1 === view.seq) signalled = { seq: view.seq, epoch: view.epoch };
    }

    /** This session's commits signal through it; once stopped, nothing catches up. */
    const signals: Signals = {
      send: signal,
      catchUp: () => {
        if (!stopped) signalIfBehind();
      },
    };

    /** Starts a wake nobody awaits; whatever goes wrong in it is logged, never left unhandled. */
    function fire(cause: Cause, origin?: Origin): void {
      wake(cause, undefined, undefined, origin).catch((error: unknown) => log(`theme sync: ${cause} wake: ${describeError(error)}`));
    }

    function phase(): Phase {
      if (stopped) return "stopped";
      if (running !== null) return "running";
      if (state.hold !== null) return "holding";
      if (state.waitingSupplier !== null) return "waiting_supplier";
      if (state.retry !== null) return "waiting_retry";
      if (observing > 0) return "observing";
      return "idle";
    }

    function clearRetry(): void {
      if (retryTimer !== null) timers.clearTimeout(retryTimer);
      retryTimer = null;
      state.retry = null;
    }

    function scheduleRetry(target: Target, reason: string): void {
      const attempt = counting(target) ? backoff!.attempt + 1 : 1;
      backoff = { identity: target.identity, fingerprint: target.fingerprint, attempt };
      if (retryTimer !== null) timers.clearTimeout(retryTimer);
      const delay = backoffFor(attempt);
      state.retry = { identity: target.identity, fingerprint: target.fingerprint, at: now() + delay, attempt, reason };
      retryTimer = timers.setTimeout(() => {
        retryTimer = null;
        fire("retry");
      }, delay);
    }

    /**
     * The poll re-arms when it fires, so a long run never stops the polling
     * (invariant 2). Only its own timer re-arms it, and close() clears that.
     * Each tick also signals a head past the last signal (a start signal that
     * threw, a new epoch, any commit whose signal failed): one comparison.
     */
    function schedulePoll(): void {
      pollTimer = timers.setTimeout(() => {
        pollTimer = null;
        schedulePoll();
        signalIfBehind();
        fire("poll");
      }, pollMs);
    }

    function record(target: Target, outcome: RunOutcome): void {
      if (outcome.kind === "superseded") return;
      if (outcome.kind === "failed") {
        state.last = { identity: target.identity, fingerprint: target.fingerprint, outcome: "failed", retryable: outcome.retryable };
        state.lastError = { reason: outcome.reason, ...(outcome.path === undefined ? {} : { path: outcome.path }), message: outcome.message, at: now() };
        if (outcome.retryable) scheduleRetry(target, outcome.reason);
        else clearRetry();
        return;
      }
      state.last = { identity: target.identity, fingerprint: target.fingerprint, outcome: outcome.kind, retryable: false };
      state.lastError = null;
      clearRetry();
    }

    function startRun(target: Target, obs: Observation, intent: Intent, origin: Origin): Running {
      const { generation, expected } = deps.store.claim(target.identity);
      state.lastRun = { ...origin, identity: target.identity, at: now() };
      running?.abort.abort(new Error("superseded"));
      const abort = new AbortController();
      const onStop = () => abort.abort(stopSignal.reason);
      stopSignal.addEventListener("abort", onStop, { once: true });
      state.waitingSupplier = null;
      if (state.retry !== null && state.retry.identity !== target.identity) clearRetry();
      if (!counting(target)) backoff = null;
      const run: Running = {
        target,
        generation,
        abort,
        again: false,
        againIntent: NO_INTENT,
        againWaiters: [],
        againCause: null,
        done: Promise.resolve({ kind: "idle" }),
      };
      running = run;
      run.done = guarded(signals, (deps) => executeRun(deps, { target, obs, intent, generation, expected, signal: abort.signal }), runFailed(abort.signal))
        .then((outcome) => {
          stopSignal.removeEventListener("abort", onStop);
          return finish(run, outcome);
        });
      return run;
    }

    function finish(run: Running, outcome: RunOutcome): WakeResult {
      const newest = running === run;
      if (newest) running = null;
      if (!stopped) {
        record(run.target, outcome);
        if (run.again) {
          const waiters = run.againWaiters.splice(0);
          const requested = waiters.length > 0;
          const origin = run.againCause === null ? undefined : { cause: run.againCause, followUp: true };
          wake(requested ? "request" : "again", requested ? run.againIntent : undefined, undefined, origin).then(
            (result) => waiters.forEach((resolve) => resolve(result)),
            (error: unknown) => {
              log(`theme sync: follow-up wake: ${describeError(error)}`);
              waiters.forEach((resolve) => resolve({ kind: "skipped" }));
            },
          );
        } else if (outcome.kind === "superseded" && (outcome.wake || newest) && running === null) {
          // Superseded by another process, or the selection moved after the last await (N2, §3 step 6.1).
          fire("superseded");
        }
      }
      return { kind: "ran", outcome };
    }

    /**
     * One wake: observe, then decide. A request carries its intent and the
     * identity it was made for; it waits for the run it starts or joins.
     */
    async function wake(cause: Cause, intent?: Intent, requestFor?: string | null, given?: Origin): Promise<WakeResult> {
      const origin = given ?? (cause === "request" || cause === "again" ? null : { cause: RUN_CAUSE[cause], followUp: false });
      if (origin === null) throw new Error(`theme sync: a ${cause} wake needs the cause that asked for it`);
      if (stopped) return { kind: "skipped" };
      const ticket = (tickets += 1);
      if (cause === "retry") clearRetry();
      if (cause === "request") {
        clearRetry();
        backoff = null;
      }
      observing += 1;
      let obs: Observation | null;
      try {
        obs = await observe(deps.host, {
          ticket,
          activePluginId: head().activation?.supplier?.pluginId ?? null,
          signal: stopSignal,
          timeoutMs: readTimeoutMs,
          timers,
        });
      } finally {
        observing -= 1;
      }
      if (stopped) return { kind: "skipped" };
      if (obs === null) return { kind: "skipped" };
      if (ticket < acted) return { kind: "stale" };
      acted = ticket;
      state.observed = obs;
      const view = head();
      const decision = decide({
        obs,
        head: { claim: view.claim, switchPending: view.switchPending, activation: view.activation },
        last: state.last,
        retry: state.retry === null ? null : { identity: state.retry.identity, fingerprint: state.retry.fingerprint },
        hold: state.hold,
        running: running === null ? null : { identity: running.target.identity, fingerprint: running.target.fingerprint },
        cause,
        now: now(),
        holdMs,
      });
      if (decision.kind === "hold") {
        state.hold = decision.hold;
        return { kind: "holding" };
      }
      state.hold = null;
      if (decision.kind !== "waiting_supplier" && decision.kind !== "not_ready") state.waitingSupplier = null;
      if (decision.kind !== "idle" && requestFor !== undefined && requestFor !== decision.target.identity) {
        // The selection moved while the request was made: it is dropped, and the observation decides as usual.
        fire("config", { cause: "superseded", followUp: false });
        return { kind: "superseded" };
      }
      switch (decision.kind) {
        case "idle":
          return { kind: "idle" };
        case "waiting_supplier":
          state.waitingSupplier = { identity: decision.target.identity, status: obs.supplier?.status ?? "missing" };
          return { kind: "waiting_supplier" };
        case "not_ready": {
          // The selection moved to a supplier that is not running: claim (superseding older runs), then the failure path.
          const { generation, expected } = deps.store.claim(decision.target.identity);
          state.lastRun = { ...origin, identity: decision.target.identity, at: now() };
          running?.abort.abort(new Error("superseded"));
          state.waitingSupplier = { identity: decision.target.identity, status: obs.supplier?.status ?? "missing" };
          if (state.retry !== null) clearRetry();
          const target = decision.target;
          const status = obs.supplier?.status ?? "missing";
          const outcome = await guarded(
            signals,
            (deps) => commitFailure(deps, { target, obs, generation, expected }, { reason: "supplier_unreachable", message: `The theme's plugin is ${status}.` }),
            runFailed(null),
          );
          // No timer: every poll re-observes without fetching (§7).
          if (outcome.kind === "failed") {
            state.last = { identity: target.identity, fingerprint: target.fingerprint, outcome: "failed", retryable: true };
            state.lastError = { reason: outcome.reason, message: outcome.message, at: now() };
          }
          return { kind: "waiting_supplier" };
        }
        case "again": {
          // The same target is running: observe once more after it, with the merged intent.
          const current = running!;
          current.again = true;
          current.againIntent = mergeIntent(current.againIntent, intent ?? NO_INTENT);
          if (current.againCause === null || !current.againCause.startsWith("request:") || origin.cause.startsWith("request:")) current.againCause = origin.cause;
          if (intent === undefined) return { kind: "idle" };
          return new Promise<WakeResult>((resolve) => current.againWaiters.push(resolve));
        }
        case "run":
          state.waitingSupplier = null;
          return startRun(decision.target, obs, intent ?? NO_INTENT, origin).done;
      }
    }

    /** The targeted intent (§7), or null when there is nothing to retry. */
    function retryIntent(view: AppearanceView): Intent | null {
      const activation = view.activation;
      if (activation?.failure !== undefined) return NO_INTENT;
      if (state.last !== null && state.last.identity === view.claim && state.last.outcome === "failed") return NO_INTENT;
      const assets = Object.values(activation?.assets ?? {});
      if (activation !== null && assets.some((asset) => !PRESENT_OUTCOMES.has(asset.outcome))) {
        return { reapply: false, refetch: "failed" };
      }
      return null;
    }

    async function request(kind: "retry" | "reapply", waitMs: number, options: RequestOptions = {}): Promise<RequestResult> {
      const view = head();
      const plain = view.claim === null || view.claim.startsWith("plain:");
      const keep = options.keepEditsAfter === undefined ? {} : { keepEditsAfter: options.keepEditsAfter };
      // A plain palette has no theme to reset to.
      let intent: Intent | null;
      if (kind === "reapply") intent = plain ? null : { reapply: true, refetch: "all", ...keep };
      else if (options.path === undefined) intent = retryIntent(view);
      else {
        // One setting or asset: only its failed assets are read again.
        const scope = retryScope(view, options.path);
        if (!scope.ok) return { kind: "refused", message: scope.message };
        const failed = scope.ids.filter((id) => !PRESENT_OUTCOMES.has(view.activation!.assets![id]!.outcome));
        intent = failed.length === 0 ? null : { reapply: false, refetch: "failed", only: failed };
      }
      if (intent === null) return { kind: "nothing" };
      // Every wake settles: its reads and its run are bounded, and close() answers a request waiting for a follow-up run.
      let timer: unknown = null;
      const timeout = new Promise<{ kind: "timeout" }>((resolve) => {
        timer = timers.setTimeout(() => resolve({ kind: "timeout" }), waitMs);
      });
      try {
        return await Promise.race([wake("request", intent, view.claim, { cause: `request:${kind}`, followUp: false }), timeout]);
      } finally {
        timers.clearTimeout(timer);
      }
    }

    function open(): void {
      const onEvent = (cause: Cause) => () => fire(cause);
      unsubscribes.push(deps.host.subscribe("system:config-changed", onEvent("config")));
      unsubscribes.push(deps.host.subscribe("system:changed", onEvent("supplier")));
      unsubscribes.push(
        deps.host.subscribe("realtime:connection", (payload) => {
          if ((payload as { reconnected?: boolean } | null)?.reconnected === true) fire("reconnect");
        }),
      );
      // T5: a service restart in the same process makes no client reconnect, so
      // a commit whose signal was lost would stay unseen. Panels already at this
      // seq skip the re-read. If it throws, the first poll tick sends it.
      try {
        signal(head());
      } catch (error) {
        log(`theme sync: the start signal failed: ${describeError(error)}`);
      }
      if (stopSignal.aborted) return;
      fire("startup");
      schedulePoll();
    }

    function close(reason: unknown): void {
      if (stopped) return;
      stopped = true;
      unsubscribes.splice(0).forEach((unsubscribe) => unsubscribe());
      if (pollTimer !== null) timers.clearTimeout(pollTimer);
      pollTimer = null;
      clearRetry();
      if (running !== null) {
        running.abort.abort(reason);
        running.againWaiters.splice(0).forEach((resolve) => resolve({ kind: "skipped" }));
      }
      running = null;
      state.hold = null;
      state.waitingSupplier = null;
    }

    return { signals, open, close, wake, request, featureSignalled, snapshot: () => ({ phase: phase(), ...state }) };
  }

  async function start(signal: AbortSignal): Promise<void> {
    const mine = session(signal);
    current = mine;
    try {
      mine.open();
    } catch (error) {
      mine.close(error);
      if (current === mine) current = null;
      throw error;
    }
    if (!signal.aborted) await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    mine.close(signal.reason);
    if (current === mine) current = null;
  }

  return {
    start,
    wake: (cause: Cause, intent?: Intent, requestFor?: string | null, origin?: Origin): Promise<WakeResult> =>
      current === null ? Promise.resolve({ kind: "skipped" }) : current.wake(cause, intent, requestFor, origin),
    request: (kind: "retry" | "reapply", waitMs = 30_000, options: RequestOptions = {}): Promise<RequestResult> =>
      current === null ? Promise.resolve({ kind: "skipped" }) : current.request(kind, waitMs, options),
    state: (): SyncState => (current === null ? { ...STOPPED } : current.snapshot()),
    /** A feature signalled its own commit on its own channels; while stopped, nothing (the next start signals the head). */
    featureSignalled: (view: ChangeSignal): void => current?.featureSignalled(view),
    edit,
  };
}

export type ThemeSync = ReturnType<typeof createThemeSync>;
export type { FailureReason, Intent, RunOutcome };
