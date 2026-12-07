// One reconciliation run (design §3), from its claim to its signal. The
// claim is made by the service before this starts; every commit here goes
// through the commit step under that claim. Server only.
//
// Every preset read and digest goes through the shared presetContract
// (invariant 12): this module never builds a contract or calls a validator.
//
// Every await is bounded: the fetch by fetchTimeoutMs, the host reads (the
// re-check of the selection, the plugin list after no_preset_method) by
// readTimeoutMs, and the asset step by assetTimeoutMs. A run never waits
// on the host for good.
import type { ChangeSignal } from "../appearance/model";
import { FAILURE_CODES, type FailureCode } from "../background/content";
import type { Activation, AppearanceStore } from "../appearance/store";
import { presetDigest } from "../contract/digest";
import { readPresetCall, type PresetReading, type UnavailableReason } from "../contract/envelope";
import { presetContract } from "../settings";
import type { AssetStep } from "./assets";
import { commitStep, type CommitOp, type Fault } from "./commit";
import { PRESENT_OUTCOMES } from "./model";
import { isRunning, supplierState, type Observation, type ObservationHost, type Target, type Timers } from "./observe";

export interface RunHost extends ObservationHost {
  /** `preset.get` on the supplier through bb.sdk.plugins.callRpc, with presetAnswerSchema. */
  callPreset(args: { pluginId: string; localId: string; signal: AbortSignal }): Promise<unknown>;
}

/** `internal`: an exception the run did not expect (a bug, or a host call that threw). */
export type FailureReason = UnavailableReason | "timeout" | "internal";

export interface Intent {
  /** Reset to theme: retire the edits on success. */
  reapply: boolean;
  /** Which assets are read again: none, those whose head outcome failed, or all. */
  refetch: "none" | "failed" | "all";
  /** With refetch "failed": only these asset reference ids (`theme retry PATH`); omitted, every failed one. */
  only?: readonly string[];
  /** With reapply: edits written after this revision (the one the person reviewed) are kept. */
  keepEditsAfter?: number;
}

export type RunOutcome =
  | { kind: "published" | "unchanged" }
  | { kind: "failed"; reason: FailureReason; path?: string; message: string; retryable: boolean; committed: boolean }
  | { kind: "superseded"; wake: boolean };

export interface RunDeps {
  store: AppearanceStore;
  host: RunHost;
  assets: AssetStep;
  signal: (view: ChangeSignal) => void;
  timers: Timers;
  fetchTimeoutMs: number;
  readTimeoutMs: number;
  assetTimeoutMs: number;
  fault?: Fault;
  /**
   * Called as soon as a commit has changed the head (before its signal).
   * Required, so only the service's commit guard, which supplies it, can run
   * anything here that commits.
   */
  onCommitted: () => void;
}

export interface RunInput {
  target: Target;
  obs: Observation;
  intent: Intent;
  generation: number;
  expected: number;
  signal: AbortSignal;
}

/** Only these say nothing about the theme itself, so only they are retried. */
export const RETRYABLE: ReadonlySet<FailureReason> = new Set(["supplier_unreachable", "timeout"]);

function commit(deps: RunDeps, op: CommitOp) {
  return commitStep(
    { store: deps.store, signal: deps.signal, committed: deps.onCommitted, ...(deps.fault === undefined ? {} : { fault: deps.fault }) },
    op,
  );
}

function supplierOf(obs: Observation) {
  const supplier = obs.supplier!;
  return { pluginId: supplier.pluginId, version: supplier.version, fingerprint: supplier.fingerprint };
}

/**
 * The failure path (§4.4): the store classifies it by the head's activation,
 * so a theme the head already shows keeps its snapshot and edits.
 */
export function commitFailure(
  deps: RunDeps,
  input: Pick<RunInput, "target" | "obs" | "generation" | "expected">,
  failure: { reason: FailureReason; path?: string; message: string },
): RunOutcome {
  const activation: Activation & { failure: NonNullable<Activation["failure"]> } = {
    identity: input.target.identity,
    themeId: input.target.themeId,
    supplier: supplierOf(input.obs),
    failure: { reason: failure.reason, message: failure.message, ...(failure.path === undefined ? {} : { path: failure.path }) },
  };
  const result = commit(deps, { kind: "fail", input: { generation: input.generation, expected: input.expected, activation } });
  if (!result.ok) return { kind: "superseded", wake: false };
  return { kind: "failed", ...failure, retryable: RETRYABLE.has(failure.reason), committed: result.changed };
}

function fold(deps: RunDeps, input: RunInput): RunOutcome {
  const result = commit(deps, { kind: "fold", input: { generation: input.generation, expected: input.expected, identity: input.target.identity } });
  if (!result.ok) return { kind: "superseded", wake: false };
  return { kind: result.changed ? "published" : "unchanged" };
}

/** Waits for `promise`, or rejects when `signal` aborts first. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const stop = () => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

/**
 * Runs `work` with a signal that aborts with the run's or after `ms`, and
 * rejects as soon as that signal aborts, whether or not `work` honours it.
 */
async function bounded<T>(
  deps: RunDeps,
  input: RunInput,
  ms: number,
  what: string,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<{ value: T; timedOut: false } | { timedOut: true }> {
  const timeout = new AbortController();
  const timer = deps.timers.setTimeout(() => timeout.abort(new Error(`${what} timed out.`)), ms);
  const signal = AbortSignal.any([input.signal, timeout.signal]);
  try {
    return { value: await untilAborted(work(signal), signal), timedOut: false };
  } catch (error) {
    if (timeout.signal.aborted && !input.signal.aborted) return { timedOut: true };
    throw error;
  } finally {
    deps.timers.clearTimeout(timer);
  }
}

async function fetchPreset(deps: RunDeps, input: RunInput): Promise<{ reading: PresetReading; timedOut: boolean }> {
  const timeout = new AbortController();
  const timer = deps.timers.setTimeout(() => timeout.abort(new Error("preset.get timed out.")), deps.fetchTimeoutMs);
  const signal = AbortSignal.any([input.signal, timeout.signal]);
  try {
    const { pluginId, localId } = { pluginId: input.target.pluginId!, localId: input.target.localId! };
    const reading = await readPresetCall(presetContract, localId, () =>
      untilAborted(deps.host.callPreset({ pluginId, localId, signal }), signal),
    );
    return { reading, timedOut: timeout.signal.aborted };
  } finally {
    deps.timers.clearTimeout(timer);
  }
}

/**
 * §3 step 6.1: the selection must still name the target after the last
 * await. A read that fails or outlasts readTimeoutMs counts as moved: the run
 * ends superseded and the service observes again.
 */
async function stillSelected(deps: RunDeps, input: RunInput): Promise<boolean> {
  try {
    const read = await bounded(deps, input, deps.readTimeoutMs, "theme.get", (signal) => deps.host.themeGet(signal));
    return !read.timedOut && read.value.themeId === input.target.themeId;
  } catch {
    return false;
  }
}

export async function executeRun(deps: RunDeps, input: RunInput): Promise<RunOutcome> {
  const { target } = input;
  const superseded = (wake = false): RunOutcome => ({ kind: "superseded", wake });

  if (target.plain) {
    if (!(await stillSelected(deps, input))) return superseded(!input.signal.aborted);
    return fold(deps, input);
  }

  const { reading, timedOut } = await fetchPreset(deps, input);
  if (input.signal.aborted) return superseded();

  if (reading.status === "none") {
    if (!(await stillSelected(deps, input))) return superseded(!input.signal.aborted);
    return fold(deps, input);
  }

  if (reading.status === "unavailable") {
    if (timedOut) return commitFailure(deps, input, { reason: "timeout", message: "The theme did not answer preset.get in time." });
    if (reading.reason === "no_preset_method") {
      // T3: plain only if the owner is still the supplier that was observed, running.
      let confirmed = false;
      try {
        const read = await bounded(deps, input, deps.readTimeoutMs, "plugins.list", (signal) => deps.host.pluginsList(signal));
        if (!read.timedOut) {
          const now = supplierState(read.value, target.pluginId!);
          confirmed = isRunning(now) && now.fingerprint === target.fingerprint;
        }
      } catch {
        if (input.signal.aborted) return superseded();
      }
      if (confirmed) {
        if (!(await stillSelected(deps, input))) return superseded(!input.signal.aborted);
        return fold(deps, input);
      }
      return commitFailure(deps, input, {
        reason: "supplier_unreachable",
        message: "The theme answered that it has no preset while it was reloading or updating; it will be asked again.",
      });
    }
    return commitFailure(deps, input, {
      reason: reading.reason,
      message: reading.message,
      ...(reading.path === undefined ? {} : { path: reading.path }),
    });
  }

  // ok: stage the assets, then publish.
  const supplier = input.obs.supplier!;
  const headAssets = deps.store.read().activation?.assets ?? {};
  const staged = await bounded(deps, input, deps.assetTimeoutMs, "Staging the theme's assets", (signal) =>
    deps.assets.prepare({
      reading,
      generation: input.generation,
      identity: target.identity,
      supplier: { pluginId: supplier.pluginId, version: supplier.version, rootDir: supplier.rootDir },
      refetch: (key) =>
        input.intent.refetch === "all" ||
        (input.intent.refetch === "failed" &&
          (input.intent.only === undefined || input.intent.only.includes(key)) &&
          headAssets[key] !== undefined &&
          !PRESENT_OUTCOMES.has(headAssets[key]!.outcome)),
      // A retry scoped to other assets keeps this one's staging failure without reading it.
      held: (key, source) => {
        const head = headAssets[key];
        const { only } = input.intent;
        if (input.intent.refetch !== "failed" || only === undefined || only.includes(key) || head === undefined) return null;
        return (FAILURE_CODES as readonly string[]).includes(head.outcome) && JSON.stringify(head.source) === JSON.stringify(source)
          ? (head.outcome as FailureCode)
          : null;
      },
      signal,
    }),
  );
  if (input.signal.aborted) return superseded();
  if (staged.timedOut) {
    return commitFailure(deps, input, { reason: "timeout", message: `The theme's assets did not finish staging within ${Math.round(deps.assetTimeoutMs / 1000)} s.` });
  }
  const prepared = staged.value;
  if (!prepared.ok) return superseded();
  const digest = presetDigest(presetContract, {
    supplier: { pluginId: supplier.pluginId, version: supplier.version },
    preset: reading.preset,
    assets: prepared.identities,
  });
  if (!(await stillSelected(deps, input))) return superseded(!input.signal.aborted);
  const activation: Activation = {
    identity: target.identity,
    themeId: target.themeId,
    supplier: supplierOf(input.obs),
    digest,
    ...(Object.keys(prepared.assets).length > 0 ? { assets: prepared.assets } : {}),
    ...(reading.unsupported.length > 0 ? { unsupported: reading.unsupported.map((entry) => entry.path) } : {}),
  };
  const result = commit(deps, {
    kind: "publish",
    input: {
      generation: input.generation,
      expected: input.expected,
      activation,
      preset: { ...reading.values, ...prepared.layer },
      ...(prepared.beforeCommit === undefined ? {} : { beforeCommit: prepared.beforeCommit }),
      ...(input.intent.reapply ? { reapply: true } : {}),
      ...(input.intent.reapply && input.intent.keepEditsAfter !== undefined ? { keepEditsAfter: input.intent.keepEditsAfter } : {}),
    },
  });
  if (!result.ok) return superseded();
  return { kind: result.changed ? "published" : "unchanged" };
}
