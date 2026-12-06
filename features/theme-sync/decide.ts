// What one observation leads to (design §2.3–§2.5): the hold, the not-ready
// rule, the idle clauses, or a run. Pure: no store, no host, no clock.
import type { Activation } from "../appearance/store";
import { isRunning, targetOf, type Observation, type Target } from "./observe";

export type Cause = "startup" | "config" | "reconnect" | "supplier" | "poll" | "retry" | "request" | "superseded" | "again";

/** The head as the decision needs it. */
export interface HeadState {
  claim: string | null;
  switchPending: boolean;
  activation: Activation | null;
}

/** What a run last checked for one exact target and fingerprint (memory only, T1). */
export interface Last {
  identity: string;
  fingerprint: string | null;
  outcome: "published" | "unchanged" | "failed";
  retryable: boolean;
}

/** A plain observation held while the active theme's supplier is away (§2.4). */
export interface Hold {
  supplierId: string;
  since: number;
  /** The supplier runs again but BB still reports the plain palette: confirm one observation later (R3). */
  confirming: boolean;
}

export interface DecideInput {
  obs: Observation;
  head: HeadState;
  last: Last | null;
  retry: { identity: string; fingerprint: string | null } | null;
  hold: Hold | null;
  running: { identity: string; fingerprint: string | null } | null;
  cause: Cause;
  now: number;
  holdMs: number;
}

export type Decision =
  | { kind: "hold"; hold: Hold }
  | { kind: "idle" }
  | { kind: "waiting_supplier"; target: Target }
  | { kind: "not_ready"; target: Target }
  | { kind: "again"; target: Target }
  | { kind: "run"; target: Target };

const sameTarget = (a: { identity: string; fingerprint: string | null } | null, target: Target) =>
  a !== null && a.identity === target.identity && a.fingerprint === target.fingerprint;

/** §2.4: the hold to keep or start, or null when the observation is not held. */
function holdFor(input: DecideInput, target: Target): Hold | null {
  const { head, obs, hold, now } = input;
  if (!target.plain) return null;
  const activation = head.activation;
  const supplierId = activation?.supplier?.pluginId;
  // Held only while the head still claims the theme it shows: the person has not moved elsewhere.
  if (activation === null || supplierId === undefined || head.claim !== activation.identity) return null;
  const running = isRunning(obs.activeSupplier);
  const current = hold !== null && hold.supplierId === supplierId ? hold : null;
  if (current === null) return running ? null : { supplierId, since: now, confirming: false };
  // The bound: a real uninstall, or a disable the person meant.
  if (now - current.since >= input.holdMs) return null;
  if (!running) return { ...current, confirming: false };
  // Running again but still plain: confirm on the next observation (R3).
  return current.confirming ? null : { ...current, confirming: true };
}

export function decide(input: DecideInput): Decision {
  const { obs, head, last, cause } = input;
  const target = targetOf(obs);

  const hold = holdFor(input, target);
  if (hold !== null) return { kind: "hold", hold };

  // §2.5: a plugin target whose supplier is not listed, enabled and running is never fetched.
  if (!target.plain && !isRunning(obs.supplier)) {
    return head.claim === target.identity ? { kind: "waiting_supplier", target } : { kind: "not_ready", target };
  }

  if (cause !== "startup" && cause !== "request" && input.running === null) {
    // 1. A retry is waiting for this exact target and fingerprint.
    if (sameTarget(input.retry, target)) return { kind: "idle" };
    // 2. A recorded non-retried failure, even while switching (R1).
    if (head.claim === target.identity && last !== null && sameTarget(last, target) && last.outcome === "failed" && !last.retryable) {
      return { kind: "idle" };
    }
    // 3. The layers are current.
    if (head.claim === target.identity && !head.switchPending) {
      if (target.plain) return { kind: "idle" };
      const activation = head.activation;
      if (activation !== null && activation.failure === undefined && activation.supplier?.fingerprint === target.fingerprint) {
        return { kind: "idle" };
      }
      if (last !== null && sameTarget(last, target) && (last.outcome === "unchanged" || last.outcome === "published")) {
        return { kind: "idle" };
      }
    }
  }

  if (input.running !== null && sameTarget(input.running, target)) return { kind: "again", target };
  return { kind: "run", target };
}
