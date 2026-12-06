// A reconciliation run's commit step (design §3 steps 6.2 and 7): one store
// operation under the run's claim, then one signal on every feature channel
// when it changed something. Server only.
//
// Fault points, for tests only (named apart from a publish's `beforeCommit`
// promoter): `before-commit` throws inside the transaction, after the
// generation check, so nothing commits; `after-commit` throws once the
// transaction has returned, before the signal; `before-signal` answers "drop"
// and the signal is not sent.
import type { ChangeSignal } from "../appearance/model";
import type { AppearanceStore, FailInput, FoldInput, PublishInput } from "../appearance/store";

export type FaultPoint = "before-commit" | "after-commit" | "before-signal";
export type Fault = (point: FaultPoint) => "drop" | void;

export type CommitOp =
  | { kind: "publish"; input: PublishInput }
  | { kind: "fail"; input: FailInput }
  | { kind: "fold"; input: FoldInput };

export type CommitResult = { ok: true; changed: boolean; signalled: boolean } | { ok: false; code: "superseded" };

export interface CommitDeps {
  store: AppearanceStore;
  /** signalAll bound to the host; called with the commit's `{seq, epoch}`. */
  signal: (view: ChangeSignal) => void;
  fault?: Fault;
  /** Called as soon as the transaction has committed a change, before anything that can throw after it. */
  committed?: () => void;
}

export function commitStep(deps: CommitDeps, op: CommitOp): CommitResult {
  const { store, fault } = deps;
  const inside = fault === undefined ? {} : { fault: () => void fault("before-commit") };
  const project = (view: { seq: number; epoch: string }) => ({ seq: view.seq, epoch: view.epoch });
  let outcome: { ok: true; changed: boolean; view?: ChangeSignal } | { ok: false; code: "superseded" };
  if (op.kind === "publish") outcome = store.publishPreset({ ...op.input, ...inside }, project);
  else if (op.kind === "fail") outcome = store.failActivation({ ...op.input, ...inside }, project);
  else outcome = store.foldPlain({ ...op.input, ...inside }, project);
  if (!outcome.ok) return { ok: false, code: "superseded" };
  if (outcome.changed) deps.committed?.();
  fault?.("after-commit");
  if (!outcome.changed) return { ok: true, changed: false, signalled: false };
  if (fault?.("before-signal") === "drop") return { ok: true, changed: true, signalled: false };
  deps.signal(outcome.view!);
  return { ok: true, changed: true, signalled: true };
}
