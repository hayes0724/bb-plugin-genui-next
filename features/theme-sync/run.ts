// One reconciliation run (design §3), from its claim to its signal. The
// claim is made by the service before this starts; every commit here goes
// through the commit step under that claim. Server only.
//
// Every preset read and digest goes through the shared presetContract
// (invariant 12): this module never builds a contract or calls a validator.
import type { ChangeSignal } from "../appearance/model";
import type { Activation, AppearanceStore } from "../appearance/store";
import { presetDigest } from "../contract/digest";
import { readPresetCall, type PresetReading, type UnavailableReason } from "../contract/envelope";
import { presetContract } from "../settings";
import type { AssetStep } from "./assets";
import { commitStep, type CommitOp, type Fault } from "./commit";
import { isRunning, supplierState, type Observation, type ObservationHost, type Target, type Timers } from "./observe";

export interface RunHost extends ObservationHost {
  /** `preset.get` on the supplier through bb.sdk.plugins.callRpc, with presetAnswerSchema. */
  callPreset(args: { pluginId: string; localId: string; signal: AbortSignal }): Promise<unknown>;
}

export type FailureReason = UnavailableReason | "timeout";

export interface Intent {
  /** Reset to theme: retire the edits on success. */
  reapply: boolean;
  /** Which assets are read again: none, those whose head outcome failed, or all. */
  refetch: "none" | "failed" | "all";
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
  fault?: Fault;
}

export interface RunInput {
  target: Target;
  obs: Observation;
  intent: Intent;
  generation: number;
  expected: number;
  signal: AbortSignal;
  /** Called once the fetch starts: a request's intent merges into the next run from here on. */
  onFetch?: () => void;
}

/** Only these say nothing about the theme itself, so only they are retried. */
export const RETRYABLE: ReadonlySet<FailureReason> = new Set(["supplier_unreachable", "timeout"]);

const PRESENT_OUTCOMES = new Set(["promoted", "reused"]);

function commit(deps: RunDeps, op: CommitOp) {
  return commitStep({ store: deps.store, signal: deps.signal, ...(deps.fault === undefined ? {} : { fault: deps.fault }) }, op);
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

/** §3 step 6.1: the selection must still name the target after the last await. */
async function stillSelected(deps: RunDeps, input: RunInput): Promise<boolean> {
  try {
    const theme = await untilAborted(deps.host.themeGet(input.signal), input.signal);
    return theme.themeId === input.target.themeId;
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

  input.onFetch?.();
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
        const list = await untilAborted(deps.host.pluginsList(input.signal), input.signal);
        const now = supplierState(list, target.pluginId!);
        confirmed = isRunning(now) && now.fingerprint === target.fingerprint;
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
  const prepared = await deps.assets.prepare({
    reading,
    generation: input.generation,
    identity: target.identity,
    supplier: { pluginId: supplier.pluginId, version: supplier.version, rootDir: supplier.rootDir },
    refetch: (key) =>
      input.intent.refetch === "all" ||
      (input.intent.refetch === "failed" && headAssets[key] !== undefined && !PRESENT_OUTCOMES.has(headAssets[key]!.outcome)),
    signal: input.signal,
  });
  if (!prepared.ok || input.signal.aborted) return superseded();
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
    },
  });
  if (!result.ok) return superseded();
  return { kind: result.changed ? "published" : "unchanged" };
}
