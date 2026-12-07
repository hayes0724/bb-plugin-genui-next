// Reading and changing the app-wide active set through the appearance store.
// Server only.
//
// - A read takes the head appearance revision, the catalog revision it names
//   and the resolved selection from one transaction, and resolves the active
//   set from them.
// - A selection write is a checked appearance write that carries the preview
//   the person confirmed: the contracts it gains, loses, breaks and rebinds.
//   Inside the write's transaction the server resolves the active set before
//   and after the write, both at the head (same catalog, same theme), and
//   refuses the write if it breaks a dependant (`invalid`, with the broken
//   IDs) or if its effect is no longer what was previewed (conflict
//   `preview`, with the fresh preview). Breakage that predates the write is
//   in both and does not count.
// - Every committed change (a write, a reset, a catalog change) is announced
//   through `publish` after its transaction returns, with the committed
//   stamp. Previews, no-ops, refusals and conflicts announce nothing, and a
//   failing `publish` never turns a committed change into an error.
// - A catalog change (import, refresh, update, removal) takes packs fetched
//   beforehand, outside any transaction. Inside one transaction it re-applies
//   them to the catalog head, records the new catalog revision and rebases
//   the appearance head onto it. A manager import carries its own preview
//   (contracts added and removed) and conflicts if the head changed it.
import type Database from "better-sqlite3";
import type { AppearanceStore, AppearanceView, Basis, WriteOutcome } from "../appearance/store";
import { diffActiveSets, resolveActiveSet, type ActiveSet } from "./active-set";
import { applyCatalogChanges, type CatalogChange, type CatalogSnapshot } from "./catalog";
import { CUSTOM_PACK_ID, definitionRevisionIssues, materialize, withoutDefinition } from "./custom";
import type { CatalogIssue } from "./issues";
import type { CatalogTable } from "./persist";
import { BINDINGS_PREFIX, COMPONENTS_PREFIX, LIBRARIES_PATH } from "./paths";
import { selectionFromValues } from "./selection";

/** A selection write's effect on the callable set; each list is sorted. */
export interface SelectionPreview {
  gained: string[];
  lost: string[];
  broken: string[];
  rebound: string[];
}

/** A catalog change's effect on the installed contracts; each list is sorted. */
export interface CatalogPreview {
  added: string[];
  removed: string[];
  /** Contracts installed before and after whose committed descriptor changes. */
  updated: string[];
  /** Each pack the change touches, by ID: its revision before and after (`null`: not installed). */
  packs: PackStep[];
}

export interface PackStep {
  id: string;
  from: number | null;
  to: number | null;
}

export interface GenuiView {
  appearance: AppearanceView;
  catalog: CatalogSnapshot;
  active: ActiveSet;
}

export interface SelectionChange {
  /** What the writer based the change on. Selection writes are always checked. */
  expected: Basis;
  set?: Record<string, unknown>;
  /** Paths whose entry is removed, giving the choice back to the theme or the default. */
  inherit?: readonly string[];
}

export type SelectionOutcome =
  | WriteOutcome
  | { ok: false; code: "conflict"; reason: "preview"; preview: SelectionPreview; revision: number }
  | { ok: false; code: "invalid"; issues: Array<{ path: string; message: string }>; broken: string[] };

export type CatalogOutcome<X extends object = object> =
  | ({
      ok: true;
      changed: boolean;
      revision: number;
      preview: CatalogPreview;
      /** The installed revision of every pack the changes name, read with the preview: what a commit names as `expected`. */
      expected: Record<string, number | null>;
    } & X)
  | { ok: false; code: "invalid"; issues: CatalogIssue[] }
  | { ok: false; code: "conflict"; reason: "preview"; preview: CatalogPreview; revision: number }
  | {
      ok: false;
      code: "conflict";
      reason: "revision";
      /** The packs that moved since the change was prepared. */
      packs: Array<{ id: string; expected: number | null; actual: number | null }>;
      /** The change's effect at the head, without the stale revisions. */
      preview: CatalogPreview;
      revision: number;
    };

/** What a definition save reports besides the catalog outcome. */
export interface DefinitionResult {
  contractId: string;
  /** 1 for a new definition, one more for each change (the recipe's version minor + 1). */
  definitionRevision: number;
}
export type CustomOutcome = CatalogOutcome<DefinitionResult>;

/** A catalog change planned from the head, or why it cannot be. */
type CatalogPlan<X extends object = object> = { changes: readonly CatalogChange[]; extra?: X } | { issues: CatalogIssue[] };

export interface GenuiService {
  read(): GenuiView;
  /** The effect `change` would have at the head, without writing it. */
  preview(change: SelectionChange): SelectionOutcome | { ok: true; preview: SelectionPreview };
  /** Writes `change` if its effect at the head is still `preview`. */
  write(change: SelectionChange & { preview: SelectionPreview }): SelectionOutcome;
  /**
   * Gives every generative-UI choice back to the theme or the default:
   * removes each path in `paths`, which must be every selection path the base
   * holds at commit. A list that misses one conflicts (`leaf`), so a choice
   * made after the basis is never removed unseen.
   */
  reset(change: { expected: Basis; paths: readonly string[]; preview: SelectionPreview }): SelectionOutcome;
  /** What applying `changes` to the catalog head would add and remove, without writing it. */
  previewCatalog(changes: readonly CatalogChange[]): CatalogOutcome;
  /** Applies packs fetched beforehand to the catalog head; with `preview`, only if its effect is still that. */
  changeCatalog(changes: readonly CatalogChange[], preview?: CatalogPreview): CatalogOutcome;
  /**
   * What saving a custom definition would do at the head. `expected` is the
   * Custom pack revision the caller works from (`null`: none yet).
   */
  previewDefinition(definition: unknown, expected: number | null): CustomOutcome;
  /** Saves a definition if the Custom pack is still at `expected` and the effect is still `preview`. */
  saveDefinition(definition: unknown, expected: number | null, preview: CatalogPreview): CustomOutcome;
  previewRemoveDefinition(contractId: string, expected: number | null): CatalogOutcome;
  /** Removes a saved definition; the ledger keeps it, so replies that used it still read. */
  removeDefinition(contractId: string, expected: number | null, preview: CatalogPreview): CatalogOutcome;
  /**
   * The catalog head with `definition` saved, in memory only, or why it
   * cannot be: what a preview of an unsaved definition draws against.
   */
  draftCatalog(definition: unknown): { ok: true; snapshot: CatalogSnapshot; contractId: string } | { ok: false; issues: CatalogIssue[] };
}

const sorted = (ids: Iterable<string>) => [...ids].sort();
const SELECTION_FIELDS = ["gained", "lost", "broken", "rebound"] as const satisfies ReadonlyArray<keyof SelectionPreview>;
const CATALOG_FIELDS = ["added", "removed", "updated"] as const satisfies ReadonlyArray<keyof CatalogPreview>;

/** Pack steps as comparable keys; anything malformed never matches. */
function stepKeys(steps: unknown): string[] | null {
  if (!Array.isArray(steps)) return null;
  const keys: string[] = [];
  for (const step of steps) {
    if (typeof step !== "object" || step === null) return null;
    const { id, from, to } = step as Record<string, unknown>;
    keys.push(JSON.stringify([id, from, to]));
  }
  return keys;
}

const sameCatalogPreview = (a: CatalogPreview, b: CatalogPreview) =>
  samePreview(CATALOG_FIELDS, a, b) && sameIds(stepKeys(a.packs), stepKeys(b.packs));

const packIdOf = (change: CatalogChange): string | undefined =>
  change.op === "remove"
    ? change.packId
    : typeof change.pack === "object" && change.pack !== null && typeof (change.pack as { id?: unknown }).id === "string"
      ? (change.pack as { id: string }).id
      : undefined;

/** What `changes` do to `head`, as `after` shows it. */
function catalogPreview(head: CatalogSnapshot, after: CatalogSnapshot): CatalogPreview {
  const updated = [...after.contracts.keys()].filter((id) => {
    const before = head.contracts.get(id);
    return before !== undefined && JSON.stringify(before.descriptor) !== JSON.stringify(after.contracts.get(id)!.descriptor);
  });
  const packIds = new Set([...head.packs.keys(), ...after.packs.keys()]);
  const packs = [...packIds]
    .filter((id) => head.packs.get(id) !== after.packs.get(id))
    .sort()
    .map((id) => ({ id, from: head.packs.get(id)?.revision ?? null, to: after.packs.get(id)?.revision ?? null }));
  return {
    added: sorted([...after.contracts.keys()].filter((id) => !head.contracts.has(id))),
    removed: sorted([...head.contracts.keys()].filter((id) => !after.contracts.has(id))),
    updated: sorted(updated),
    packs,
  };
}

/** The same IDs, whatever their order; a missing or malformed list never matches. */
function sameIds(a: unknown, b: unknown): boolean {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  const left = sorted(a as string[]);
  const right = sorted(b as string[]);
  return left.every((id, index) => id === right[index]);
}

/**
 * Whether two previews have the same effect, compared field by field: each
 * named list holds the same IDs. The order of fields and of entries does not
 * matter, and fields a preview does not name are ignored.
 */
function samePreview<F extends string>(fields: readonly F[], a: Record<F, unknown>, b: Record<F, unknown>): boolean {
  return fields.every((field) => sameIds(a[field], b[field]));
}

/** Rolls a transaction back while handing its result out. */
class Rollback<T> {
  constructor(readonly value: T) {}
}

export interface GenuiServiceOptions {
  /** Announces a committed change; the server publishes `appearance:changed`. */
  publish?: (signal: { seq: number; epoch: string }) => void;
  /** Where a failing `publish` is reported. */
  log?: (message: string, error: unknown) => void;
}

export function createGenuiService(
  db: Database.Database,
  store: AppearanceStore,
  catalog: CatalogTable,
  { publish, log }: GenuiServiceOptions = {},
): GenuiService {
  /** Announces a committed change; never throws. */
  const announce = (result: { changed: boolean; view: AppearanceView }) => {
    if (!result.changed || publish === undefined) return;
    try {
      publish({ seq: result.view.seq, epoch: result.view.epoch });
    } catch (error) {
      log?.("Publishing a generative UI change failed; the change is committed.", error);
    }
  };
  const activeOf = (view: AppearanceView): ActiveSet =>
    resolveActiveSet(catalog.snapshot(db, view.catalogRev!), selectionFromValues(view.values));

  const selectionPreview = (before: ActiveSet, after: ActiveSet): SelectionPreview => {
    const diff = diffActiveSets(before, after);
    return { gained: sorted(diff.gained), lost: sorted(diff.lost), broken: sorted(diff.broken), rebound: sorted(diff.rebound) };
  };

  /** The person's choices: the libraries list, component choices and bindings, not style. */
  const isSelectionPath = (path: string) =>
    path === LIBRARIES_PATH || path.startsWith(COMPONENTS_PREFIX) || path.startsWith(BINDINGS_PREFIX);
  const selectionPaths = (view: AppearanceView) => Object.keys(view.layers.base).filter(isSelectionPath);

  /** Refuses paths outside generative UI (or, for a reset, outside the selection) before anything runs. */
  const outside = (paths: readonly string[], allowed: (path: string) => boolean, what: string): SelectionOutcome | null => {
    const refused = paths.filter((path) => !allowed(path));
    if (refused.length === 0) return null;
    return {
      ok: false,
      code: "invalid",
      broken: [],
      issues: refused.map((path) => ({ path, message: `${path} is not ${what}.` })),
    };
  };
  const isGenuiPath = (path: string) => path.startsWith("genui.");
  const written = (change: { set?: Record<string, unknown>; inherit?: readonly string[] }) => [
    ...Object.keys(change.set ?? {}),
    ...(change.inherit ?? []),
  ];

  /**
   * Runs one checked write and judges its effect: `judge` returns null to
   * commit, or the outcome to report, which rolls the transaction back. A
   * write that breaks a dependant always rolls back.
   */
  function attempt(
    change: { expected: Basis; set?: Record<string, unknown>; inherit?: readonly string[] },
    judge: (preview: SelectionPreview, revision: number) => SelectionOutcome | null,
    guard?: (view: AppearanceView) => SelectionOutcome | null,
  ): { outcome: SelectionOutcome; preview?: SelectionPreview } {
    try {
      const result = store.transact((tx) => {
        const beforeView = tx.read();
        const refused = guard?.(beforeView);
        if (refused) throw new Rollback({ outcome: refused });
        const outcome = tx.write({ ...change, cause: "edit" });
        if (!outcome.ok) throw new Rollback({ outcome });
        const preview = selectionPreview(activeOf(beforeView), activeOf(tx.read()));
        if (preview.broken.length > 0) {
          throw new Rollback({
            outcome: {
              ok: false,
              code: "invalid",
              broken: preview.broken,
              issues: preview.broken.map((id) => ({
                path: id,
                message: `${id} would stop working because something it depends on turns off; turn it off in the same change.`,
              })),
            } satisfies SelectionOutcome,
            preview,
          });
        }
        const verdict = judge(preview, beforeView.revision);
        if (verdict !== null) throw new Rollback({ outcome: verdict, preview });
        return { outcome, preview };
      });
      announce(result);
      return result.value;
    } catch (error) {
      if (error instanceof Rollback) return error.value as { outcome: SelectionOutcome; preview?: SelectionPreview };
      throw error;
    }
  }

  const checkPreview = (expected: SelectionPreview) => (preview: SelectionPreview, revision: number) =>
    samePreview(SELECTION_FIELDS, preview, expected) ? null : ({ ok: false, code: "conflict", reason: "preview", preview, revision } as const);

  /** Saving a definition: the Custom pack it gives at the head, named against the revision the caller saw. */
  const saving =
    (definition: unknown, expected: number | null) =>
    (head: CatalogSnapshot): CatalogPlan<DefinitionResult> => {
      const made = materialize(definition, head, catalog.env);
      if (!made.ok) return { issues: made.issues };
      return {
        changes: [{ op: "install", pack: made.pack, expected }],
        extra: { contractId: made.contractId, definitionRevision: made.definitionRevision },
      };
    };

  const removing =
    (contractId: string, expected: number | null) =>
    (head: CatalogSnapshot): CatalogPlan => {
      const left = withoutDefinition(head, contractId);
      if (!left.ok) return { issues: left.issues };
      return { changes: [{ op: "install", pack: left.pack, expected }] };
    };

  /**
   * A refused change. Packs that moved since it was prepared make it a
   * `revision` conflict with its effect at the head, so the person reviews it
   * again; if the head would refuse it anyway (its definition revision
   * included), the head's issues are what there is to review.
   */
  function refusal(
    head: CatalogSnapshot,
    changes: readonly CatalogChange[],
    issues: CatalogIssue[],
    options: Parameters<typeof applyCatalogChanges>[2],
  ): CatalogOutcome {
    const stale = issues.filter((issue) => issue.code === "stale-pack");
    if (stale.length === 0) return { ok: false, code: "invalid", issues };
    const unnamed = changes.map(({ expected: _, ...change }) => change as CatalogChange);
    const fresh = applyCatalogChanges(head, unnamed, options);
    if (!fresh.ok) return { ok: false, code: "invalid", issues: fresh.issues };
    const definitionIssues = definitionRevisionIssues(head, fresh.snapshot);
    if (definitionIssues.length) return { ok: false, code: "invalid", issues: definitionIssues };
    // Every change to one pack names the same revision, or the batch is invalid.
    const packs = stale.map(({ packId }) => ({
      id: packId!,
      expected: changes.find((change) => packIdOf(change) === packId)!.expected ?? null,
      actual: head.packs.get(packId!)?.revision ?? null,
    }));
    return { ok: false, code: "conflict", reason: "revision", packs, preview: catalogPreview(head, fresh.snapshot), revision: head.revision };
  }

  /**
   * Plans a change from the head and applies it, inside one transaction. A
   * plan reads the head it is applied to, so a definition is projected onto
   * the contracts installed at commit, not at some earlier read.
   */
  function applyCatalog<X extends object = object>(
    plan: (head: CatalogSnapshot) => CatalogPlan<X>,
    expected: CatalogPreview | undefined,
    commit: boolean,
  ): CatalogOutcome<X> {
    const result = store.transact((tx): CatalogOutcome<X> => {
      const head = catalog.snapshot(db, catalog.head(db));
      const planned = plan(head);
      if ("issues" in planned) return { ok: false, code: "invalid", issues: planned.issues };
      const { changes, extra } = planned;
      const options = { expectedRevision: head.revision, env: catalog.env, builtins: catalog.builtins };
      const result = applyCatalogChanges(head, changes, options);
      if (!result.ok) return refusal(head, changes, result.issues, options);
      const after = result.snapshot;
      const definitionIssues = definitionRevisionIssues(head, after);
      if (definitionIssues.length) return { ok: false, code: "invalid", issues: definitionIssues };
      const preview = catalogPreview(head, after);
      if (expected !== undefined && !sameCatalogPreview(preview, expected)) {
        return { ok: false, code: "conflict", reason: "preview", preview, revision: head.revision } satisfies CatalogOutcome;
      }
      const named = Object.fromEntries(
        changes.flatMap((change) => {
          const id = packIdOf(change);
          return id === undefined ? [] : [[id, head.packs.get(id)?.revision ?? null]];
        }),
      );
      if (!commit || !result.changed) return { ok: true, changed: false, revision: head.revision, preview, expected: named, ...extra } as CatalogOutcome<X>;
      catalog.insert(db, after);
      tx.rebaseCatalog();
      return { ok: true, changed: true, revision: after.revision, preview, expected: named, ...extra } as CatalogOutcome<X>;
    });
    announce(result);
    return result.value;
  }

  return {
    read() {
      return store.read((appearance) => {
        const snapshot = catalog.snapshot(db, appearance.catalogRev!);
        return { appearance, catalog: snapshot, active: resolveActiveSet(snapshot, selectionFromValues(appearance.values)) };
      });
    },

    preview(change) {
      const refused = outside(written(change), isGenuiPath, "a generative UI setting");
      if (refused) return refused;
      // Judged as a write that never commits: the transaction always rolls back.
      const { outcome, preview } = attempt(change, () => ({ ok: true, changed: false }));
      return outcome.ok && preview !== undefined ? { ok: true, preview } : outcome;
    },

    write({ preview, ...change }) {
      return outside(written(change), isGenuiPath, "a generative UI setting") ?? attempt(change, checkPreview(preview)).outcome;
    },

    reset({ expected, paths, preview }) {
      const refused = outside(paths, isSelectionPath, "a generative UI choice (libraries, components or bindings)");
      if (refused) return refused;
      const listed = new Set(paths);
      return attempt({ expected, inherit: paths }, checkPreview(preview), (view) => {
        const unseen = selectionPaths(view).filter((path) => !listed.has(path));
        if (unseen.length === 0) return null;
        return {
          ok: false,
          code: "conflict",
          reason: "leaf",
          conflicts: unseen.map((path) => ({ path, current: view.values[path] })),
          revision: view.revision,
        };
      }).outcome;
    },

    previewCatalog(changes) {
      return applyCatalog(() => ({ changes }), undefined, false);
    },

    changeCatalog(changes, expected) {
      return applyCatalog(() => ({ changes }), expected, true);
    },

    previewDefinition(definition, expected) {
      return applyCatalog(saving(definition, expected), undefined, false);
    },

    saveDefinition(definition, expected, preview) {
      return applyCatalog(saving(definition, expected), preview, true);
    },

    previewRemoveDefinition(contractId, expected) {
      return applyCatalog(removing(contractId, expected), undefined, false);
    },

    removeDefinition(contractId, expected, preview) {
      return applyCatalog(removing(contractId, expected), preview, true);
    },

    draftCatalog(definition) {
      const head = catalog.snapshot(db, catalog.head(db));
      const planned = saving(definition, head.packs.get(CUSTOM_PACK_ID)?.revision ?? null)(head);
      if ("issues" in planned) return { ok: false, issues: planned.issues };
      const result = applyCatalogChanges(head, planned.changes, { expectedRevision: head.revision, env: catalog.env, builtins: catalog.builtins });
      if (!result.ok) return { ok: false, issues: result.issues };
      // Defence only, for parity with save: materialize always raises the minor, so a draft never trips it.
      const definitionIssues = definitionRevisionIssues(head, result.snapshot);
      if (definitionIssues.length) return { ok: false, issues: definitionIssues };
      return { ok: true, snapshot: result.snapshot, contractId: planned.extra!.contractId };
    },
  };
}
