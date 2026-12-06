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

export type CatalogOutcome =
  | { ok: true; changed: boolean; revision: number; preview: CatalogPreview }
  | { ok: false; code: "invalid"; issues: CatalogIssue[] }
  | { ok: false; code: "conflict"; reason: "preview"; preview: CatalogPreview; revision: number };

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
}

const sorted = (ids: Iterable<string>) => [...ids].sort();
const SELECTION_FIELDS = ["gained", "lost", "broken", "rebound"] as const satisfies ReadonlyArray<keyof SelectionPreview>;
const CATALOG_FIELDS = ["added", "removed"] as const satisfies ReadonlyArray<keyof CatalogPreview>;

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

  function applyCatalog(changes: readonly CatalogChange[], expected: CatalogPreview | undefined, commit: boolean): CatalogOutcome {
    const result = store.transact((tx) => {
      const head = catalog.snapshot(db, catalog.head(db));
      const result = applyCatalogChanges(head, changes, { expectedRevision: head.revision, env: catalog.env, builtins: catalog.builtins });
      if (!result.ok) return { ok: false, code: "invalid", issues: result.issues } satisfies CatalogOutcome;
      const after = result.snapshot;
      const preview: CatalogPreview = {
        added: sorted([...after.contracts.keys()].filter((id) => !head.contracts.has(id))),
        removed: sorted([...head.contracts.keys()].filter((id) => !after.contracts.has(id))),
      };
      if (expected !== undefined && !samePreview(CATALOG_FIELDS, preview, expected)) {
        return { ok: false, code: "conflict", reason: "preview", preview, revision: head.revision } satisfies CatalogOutcome;
      }
      if (!commit || !result.changed) return { ok: true, changed: false, revision: head.revision, preview } satisfies CatalogOutcome;
      catalog.insert(db, after);
      tx.rebaseCatalog();
      return { ok: true, changed: true, revision: after.revision, preview } satisfies CatalogOutcome;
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
      return applyCatalog(changes, undefined, false);
    },

    changeCatalog(changes, expected) {
      return applyCatalog(changes, expected, true);
    },
  };
}
