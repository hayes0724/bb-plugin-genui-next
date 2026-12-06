// The theme sync service (design §1.2–§2, §7, §8): keeps the appearance
// layers reconciled with BB's palette selection. Wakes start an observation;
// an observation decides (decide.ts); a run claims, fetches, stages and
// commits (run.ts). Its state is in memory only and is rebuilt by one startup
// run. It never writes the palette selection (invariant 1). Server only.
import type { ChangeSignal } from "../appearance/model";
import type { AppearanceStore, AppearanceView } from "../appearance/store";
import type { AssetStep } from "./assets";
import type { Fault } from "./commit";
import { decide, type Cause, type Hold, type Last } from "./decide";
import { observe, type Observation, type Target, type Timers } from "./observe";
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
  holdMs?: number;
  /** Tests only: the run's commit fault points. */
  fault?: Fault;
}

export type Phase = "idle" | "observing" | "holding" | "waiting_supplier" | "running" | "waiting_retry" | "stopped";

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
const mergeIntent = (a: Intent, b: Intent): Intent => ({
  reapply: a.reapply || b.reapply,
  refetch: REFETCH_ORDER[a.refetch] >= REFETCH_ORDER[b.refetch] ? a.refetch : b.refetch,
});

interface Running {
  target: Target;
  generation: number;
  abort: AbortController;
  intent: Intent;
  fetched: boolean;
  again: boolean;
  againIntent: Intent;
  /** Requests merged into the follow-up observation, resolved with its result. */
  againWaiters: Array<(result: WakeResult) => void>;
  done: Promise<WakeResult>;
}

export interface SyncState {
  phase: Phase;
  observed: Observation | null;
  last: Last | null;
  hold: Hold | null;
  waitingSupplier: { identity: string; status: string } | null;
  retry: { identity: string; fingerprint: string | null; at: number; attempt: number; reason: string } | null;
  lastError: { reason: string; path?: string; message: string; at: number } | null;
}

export function createThemeSync(deps: SyncDeps) {
  const now = deps.now ?? Date.now;
  const timers: Timers = deps.timers ?? {
    setTimeout: (callback, ms) => setTimeout(callback, ms),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  };
  const pollMs = deps.pollMs ?? 10_000;
  const readTimeoutMs = deps.readTimeoutMs ?? 10_000;
  const holdMs = deps.holdMs ?? 60_000;
  const runDeps: RunDeps = {
    store: deps.store,
    host: deps.host,
    assets: deps.assets,
    signal: deps.signal,
    timers,
    fetchTimeoutMs: deps.fetchTimeoutMs ?? 10_000,
    ...(deps.fault === undefined ? {} : { fault: deps.fault }),
  };

  let stopped = true;
  let stopSignal: AbortSignal = AbortSignal.abort();
  let tickets = 0;
  let acted = 0;
  let observing = 0;
  let running: Running | null = null;
  let pollTimer: unknown = null;
  let retryTimer: unknown = null;
  const unsubscribes: Array<() => void> = [];
  const state: Omit<SyncState, "phase"> = { observed: null, last: null, hold: null, waitingSupplier: null, retry: null, lastError: null };

  const head = () => deps.store.read();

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
    const attempt = state.retry !== null && state.retry.identity === target.identity ? state.retry.attempt + 1 : 1;
    if (retryTimer !== null) timers.clearTimeout(retryTimer);
    const delay = backoffFor(attempt);
    state.retry = { identity: target.identity, fingerprint: target.fingerprint, at: now() + delay, attempt, reason };
    retryTimer = timers.setTimeout(() => {
      retryTimer = null;
      void wake("retry");
    }, delay);
  }

  function schedulePoll(): void {
    if (stopped) return;
    pollTimer = timers.setTimeout(() => {
      pollTimer = null;
      void wake("poll").finally(schedulePoll);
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

  function startRun(target: Target, obs: Observation, intent: Intent): Running {
    const { generation, expected } = deps.store.claim(target.identity);
    running?.abort.abort(new Error("superseded"));
    const abort = new AbortController();
    const onStop = () => abort.abort(stopSignal.reason);
    stopSignal.addEventListener("abort", onStop, { once: true });
    state.waitingSupplier = null;
    if (state.retry !== null && state.retry.identity !== target.identity) clearRetry();
    const run: Running = {
      target,
      generation,
      abort,
      intent,
      fetched: false,
      again: false,
      againIntent: NO_INTENT,
      againWaiters: [],
      done: Promise.resolve({ kind: "idle" }),
    };
    running = run;
    run.done = executeRun(runDeps, {
      target,
      obs,
      intent,
      generation,
      expected,
      signal: abort.signal,
      onFetch: () => {
        run.fetched = true;
      },
    })
      .catch((error: unknown): RunOutcome => {
        if (abort.signal.aborted) return { kind: "superseded", wake: false };
        return { kind: "failed", reason: "supplier_unreachable", message: error instanceof Error ? error.message : String(error), retryable: true, committed: false };
      })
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
        void wake(requested ? "request" : "again", requested ? run.againIntent : undefined).then((result) => waiters.forEach((resolve) => resolve(result)));
      } else if (outcome.kind === "superseded" && (outcome.wake || newest) && running === null) {
        // Superseded by another process, or the selection moved after the last await (N2, §3 step 6.1).
        void wake("superseded");
      }
    }
    return { kind: "ran", outcome };
  }

  /**
   * One wake: observe, then decide. A request carries its intent and the
   * identity it was made for; it waits for the run it starts or joins.
   */
  async function wake(cause: Cause, intent?: Intent, requestFor?: string | null): Promise<WakeResult> {
    if (stopped) return { kind: "skipped" };
    const ticket = (tickets += 1);
    if (cause === "retry") clearRetry();
    if (cause === "request") clearRetry();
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
      void wake("config");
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
        running?.abort.abort(new Error("superseded"));
        state.waitingSupplier = { identity: decision.target.identity, status: obs.supplier?.status ?? "missing" };
        if (state.retry !== null) clearRetry();
        const outcome = commitFailure(runDeps, { target: decision.target, obs, generation, expected }, {
          reason: "supplier_unreachable",
          message: `The theme's plugin is ${obs.supplier?.status ?? "missing"}.`,
        });
        if (outcome.kind === "failed") {
          state.last = { identity: decision.target.identity, fingerprint: decision.target.fingerprint, outcome: "failed", retryable: true };
          state.lastError = { reason: outcome.reason, message: outcome.message, at: now() };
        }
        return { kind: "waiting_supplier" };
      }
      case "again": {
        const current = running!;
        const merged = intent ?? NO_INTENT;
        if (!current.fetched) {
          current.intent = mergeIntent(current.intent, merged);
          if (intent !== undefined) return current.done;
          current.again = true;
          return { kind: "idle" };
        }
        current.again = true;
        current.againIntent = mergeIntent(current.againIntent, merged);
        if (intent === undefined) return { kind: "idle" };
        return new Promise<WakeResult>((resolve) => current.againWaiters.push(resolve));
      }
      case "run":
        state.waitingSupplier = null;
        return startRun(decision.target, obs, intent ?? NO_INTENT).done;
    }
  }

  async function start(signal: AbortSignal): Promise<void> {
    stopped = false;
    stopSignal = signal;
    const onEvent = (cause: Cause) => () => void wake(cause);
    unsubscribes.push(
      deps.host.subscribe("system:config-changed", onEvent("config")),
      deps.host.subscribe("system:changed", onEvent("supplier")),
      deps.host.subscribe("realtime:connection", (payload) => {
        if ((payload as { reconnected?: boolean } | null)?.reconnected === true) void wake("reconnect");
      }),
    );
    // T5: a service restart in the same process makes no client reconnect, so
    // a commit whose signal was lost would stay unseen. Panels already at this
    // seq skip the re-read.
    const view = head();
    deps.signal({ seq: view.seq, epoch: view.epoch });
    const stop = () => {
      stopped = true;
      unsubscribes.splice(0).forEach((unsubscribe) => unsubscribe());
      if (pollTimer !== null) timers.clearTimeout(pollTimer);
      pollTimer = null;
      clearRetry();
      running?.abort.abort(signal.reason);
      running = null;
      state.hold = null;
      state.waitingSupplier = null;
    };
    if (signal.aborted) return stop();
    const ended = new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    void wake("startup");
    schedulePoll();
    await ended;
    stop();
  }

  /** The targeted intent (§7), or null when there is nothing to retry. */
  function retryIntent(view: AppearanceView): Intent | null {
    const activation = view.activation;
    if (activation?.failure !== undefined) return NO_INTENT;
    if (state.last !== null && state.last.identity === view.claim && state.last.outcome === "failed") return NO_INTENT;
    const assets = Object.values(activation?.assets ?? {});
    if (activation !== null && assets.some((asset) => asset.outcome !== "promoted" && asset.outcome !== "reused")) {
      return { reapply: false, refetch: "failed" };
    }
    return null;
  }

  async function request(kind: "retry" | "reapply", waitMs = 30_000): Promise<WakeResult | { kind: "nothing" } | { kind: "timeout" }> {
    const view = head();
    const intent: Intent | null = kind === "reapply" ? { reapply: true, refetch: "all" } : retryIntent(view);
    if (intent === null) return { kind: "nothing" };
    let timer: unknown = null;
    const timeout = new Promise<{ kind: "timeout" }>((resolve) => {
      timer = timers.setTimeout(() => resolve({ kind: "timeout" }), waitMs);
    });
    try {
      return await Promise.race([wake("request", intent, view.claim), timeout]);
    } finally {
      if (timer !== null) timers.clearTimeout(timer);
    }
  }

  function snapshot(): SyncState {
    return { phase: phase(), ...state };
  }

  return { start, wake, request, state: snapshot };
}

export type ThemeSync = ReturnType<typeof createThemeSync>;
export type { FailureReason, Intent, RunOutcome };
