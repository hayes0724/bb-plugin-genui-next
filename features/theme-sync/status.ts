// `theme status` (design §8): the head and the service's memory, labelled
// apart. Server only by use.
import type { AppearanceView, FoldRecord } from "../appearance/store";
import { PRESENT_OUTCOMES, type StatusFilter, type ThemeStatus } from "./model";
import type { SupplierState } from "./observe";
import type { SyncState } from "./service";

const MEMORY_PHASES = new Set(["running", "waiting_retry", "holding", "waiting_supplier"]);

export function themeStatus(
  view: AppearanceView,
  sync: SyncState,
  extra: { fold: FoldRecord | null; supplier: SupplierState | null },
): ThemeStatus {
  const activation = view.activation;
  const identity = view.claim;
  const plain = identity === null || identity.startsWith("plain:");
  // The claim names the theme: while switching, the activation is still the previous one.
  const themeId =
    identity === null
      ? null
      : plain
        ? identity.slice("plain:".length)
        : activation?.identity === identity && activation.themeId !== undefined
          ? activation.themeId
          : identity.slice(identity.indexOf(":") + 1);
  const kind = sync.observed?.kind ?? (identity === null ? null : plain ? "builtin" : "plugin");

  let phase: ThemeStatus["phase"];
  if (MEMORY_PHASES.has(sync.phase)) phase = sync.phase as ThemeStatus["phase"];
  else if (view.switchPending) phase = "switching";
  else if (activation === null) phase = "plain";
  else if (activation.failure !== undefined) phase = "failed";
  else phase = "applied";

  const failure = sync.lastError ?? activation?.failure ?? null;
  const status: ThemeStatus = {
    identity,
    themeId,
    kind,
    supplier:
      activation?.supplier === undefined
        ? null
        : { pluginId: activation.supplier.pluginId, version: activation.supplier.version, status: extra.supplier?.status ?? null },
    phase,
    assets: Object.fromEntries(
      Object.entries(activation?.assets ?? {}).map(([key, asset]) => [key, { outcome: asset.outcome, requested: asset.source }]),
    ),
    unsupported: activation?.unsupported ?? [],
    dropped: activation?.dropped ?? [],
    retry: sync.retry === null ? null : { at: sync.retry.at, attempt: sync.retry.attempt },
    leaves: {},
    memory: { phase: sync.phase, observedThemeId: sync.observed?.themeId ?? null, hold: sync.hold, lastRun: sync.lastRun },
    revision: view.revision,
    activationRev: view.activationRev,
    seq: view.seq,
    epoch: view.epoch,
  };
  if (activation?.appliedAt !== undefined) status.appliedAt = activation.appliedAt;
  if (activation?.digest !== undefined) status.digest = activation.digest;
  // While a run is in flight it decides the outcome: no earlier failure is reported beside it (§8).
  if (phase !== "applied" && phase !== "plain" && phase !== "running" && failure !== null) {
    status.reason = failure.reason;
    status.message = failure.message;
    if (failure.path !== undefined) status.path = failure.path;
  }
  if (phase === "waiting_supplier" && sync.waitingSupplier !== null) {
    status.reason = "supplier_not_running";
    status.message = `The theme's plugin is ${sync.waitingSupplier.status}; it is applied once the plugin runs.`;
  }
  if (phase === "holding" && sync.hold !== null) {
    status.reason = "supplier_away";
    status.message = `BB reports a plain palette while ${sync.hold.supplierId} is not running; the theme is kept for up to 60 s.`;
  }
  // Plain after a fold whose theme's plugin is gone (row 22).
  if (phase === "plain" && extra.fold !== null && extra.supplier !== null && !extra.supplier.listed) {
    status.reason = "supplier_missing";
    status.message = `plain (${extra.fold.from}'s package is not installed)`;
  }

  const issueOf = new Map(view.issues.map((issue) => [issue.path, issue]));
  const folded = new Set(extra.fold === null || activation !== null ? [] : extra.fold.personal);
  for (const [path, source] of Object.entries(view.sources)) {
    const leaf: ThemeStatus["leaves"][string] = { value: view.values[path], source };
    if (Object.hasOwn(view.layers.base, path)) leaf.base = view.layers.base[path];
    if (view.layers.preset !== null && Object.hasOwn(view.layers.preset, path)) leaf.preset = view.layers.preset[path];
    if (Object.hasOwn(view.layers.edits, path)) leaf.edit = view.layers.edits[path];
    const issue = issueOf.get(path);
    if (issue !== undefined) {
      leaf.issue = issue.message;
      if (issue.requested !== undefined) leaf.requested = issue.requested;
    }
    // Only while the base entry is still the one the fold wrote: a later write or a reset of it ends the label.
    if (folded.has(path) && source === "base" && view.touched[path] === extra.fold!.revision) leaf.keptFrom = extra.fold!.from;
    status.leaves[path] = leaf;
  }
  return status;
}

/**
 * The status narrowed by `theme status --filter` (STATUS_FILTERS). Everything
 * but the leaves (and, for problems, the assets) is kept, so the answer still
 * names the theme, its phase, its revision and any failure.
 */
export function filterStatus(status: ThemeStatus, filter: StatusFilter): ThemeStatus {
  const keep =
    filter === "overrides"
      ? (leaf: ThemeStatus["leaves"][string]) => leaf.source === "edit" || leaf.source === "base"
      : (leaf: ThemeStatus["leaves"][string]) => leaf.issue !== undefined || leaf.source === "fallback";
  return {
    ...status,
    leaves: Object.fromEntries(Object.entries(status.leaves).filter(([, leaf]) => keep(leaf))),
    ...(filter === "problems"
      ? { assets: Object.fromEntries(Object.entries(status.assets).filter(([, asset]) => !PRESENT_OUTCOMES.has(asset.outcome))) }
      : {}),
  };
}
