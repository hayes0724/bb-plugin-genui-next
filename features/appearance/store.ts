// The appearance store: one SQLite boundary for every feature's appearance.
// Server only. features/appearance/store.test.ts walks every interleaving
// this has to survive, one table row each.
//
// - appearance_revision holds immutable revisions. Each has three sparse
//   layers (base, preset, edits) mapping a path to a value, and `touched`, the
//   revision that last wrote each path's base or edit.
// - appearance_head is the only pointer to the active revision. It also holds
//   `seq`, bumped by every commit a client can see; `epoch`, rewritten on every
//   start; `activation_rev`, the revision where the edits were last retired;
//   and the preset claim state (`generation`, `claim`, `switch_pending`).
// - Each revision also names the component catalog revision it was committed
//   under (`catalog_rev`), set in one place, insertRevision, from the catalog
//   head. A catalog change commits a rebase revision with the same layers, so
//   a reader always resolves a revision against exactly one catalog.
//
// Every write runs in one BEGIN IMMEDIATE transaction that re-reads the head,
// so writers on any connection are serialized. Resolution runs on read, never
// at write time, per path by its kind (lookup.ts): a themed path resolves
// edit > preset > base > default, a personal path base > preset > default.
import type Database from "better-sqlite3";
import { createPathLookup, type PathFamily, type PathSpec, type ResolvedPath } from "./lookup";

export type { PathFamily, PathKind, PathSpec, Slot } from "./lookup";

/** One asset a preset named, as the publish that applied it recorded it. */
export interface ActivationAsset {
  /** Where the asset comes from, as the preset names it. */
  source: unknown;
  /** Its identity in the preset's digest: a content address, or a failure identity. */
  identity: string;
  /** What became of it: promoted, reused, full, missing, or a failure code. */
  outcome: string;
}

/**
 * A legacy copy of part of the resolved appearance, kept for builds that
 * predate this store. `read` and `write` use one text form, so the copy
 * can be compared with what this code last wrote.
 */
export interface LegacyCopy {
  /** The copy as it is now, in the text form, or null when there is none. */
  read(db: Database.Database): string | null;
  /** The path values the text holds; unknown keys are left out, nothing is validated. */
  parse(text: string): Record<string, unknown>;
  /** Writes the copy from resolved values and returns exactly what it wrote, in the text form. */
  write(db: Database.Database, values: Record<string, unknown>): string;
}

export type Layer = Record<string, unknown>;

/**
 * What a theme's reconciliation produced, stored with the revision it
 * committed: the engine's receipt. A plain palette has none.
 */
export interface Activation {
  /** `<supplier plugin id>:<full theme id>`; version and digest are not part of it. */
  identity: string;
  /** The full BB theme id. */
  themeId?: string;
  /** The supplier as observed when this was committed; `fingerprint` is `<version>|<updatedAt>`. */
  supplier?: { pluginId: string; version: string; fingerprint: string };
  /** The preset's canonical digest; absent on a failed activation. */
  digest?: string;
  /** Set only by a commit that changed the layers or the asset outcomes. */
  appliedAt?: number;
  /** Per asset reference id (`clip`): what the publish did with it. */
  assets?: Record<string, ActivationAsset>;
  /** Preset paths the contract does not know. */
  unsupported?: string[];
  /** Known paths whose values were refused at publish. */
  dropped?: Array<{ path: string; message: string }>;
  /** Set on a failed activation: the theme was selected but could not be read. */
  failure?: { reason: string; path?: string; message: string };
}

/** Where a resolved value came from; `fallback` is a slot whose asset is missing. */
export type Source = "edit" | "preset" | "base" | "default" | "fallback";
export type LayerName = "edits" | "preset" | "base";

export interface Issue {
  path: string;
  layer: LayerName;
  /** `invalid`: fails the path's schema, resolution fell through. `missing`: a slot's asset is gone. */
  kind: "invalid" | "missing";
  requested?: unknown;
  message: string;
}

/** What a client based a change on. Revisions are only compared within one epoch. */
export interface Basis {
  epoch: string;
  revision: number;
}

export interface AppearanceView {
  epoch: string;
  seq: number;
  revision: number;
  activationRev: number;
  /** The catalog revision this revision was committed under; null when the store has no catalog. */
  catalogRev: number | null;
  activation: Activation | null;
  /** The identity the newest claim named (`plain:<theme id>` for a plain palette); null before any claim. */
  claim: string | null;
  /** A claim for another identity has not committed yet: the layers still show the previous result. */
  switchPending: boolean;
  layers: { base: Layer; preset: Layer | null; edits: Layer };
  /** Per path, the revision that last changed it (a write, a fold, a reset): a label tied to one commit checks it is still that commit's. */
  touched: Readonly<Record<string, number>>;
  values: Record<string, unknown>;
  sources: Record<string, Source>;
  issues: Issue[];
}

/**
 * What the full appearance reset would do at the head (spec, Reset row): the
 * paths it clears from the base and the edits (their spec says `clear`, or no
 * spec knows them), the held paths it keeps (`keep`, generative UI's
 * selection), and how the head would resolve after it.
 */
export interface ResetPlan {
  clear: string[];
  kept: string[];
  /** Layer entries no path spec knows; cleared with the rest, without a spec lookup. */
  unknown: string[];
  after: { values: Record<string, unknown>; sources: Record<string, Source>; issues: Issue[] };
}

export type ResetOutcome =
  | { ok: true; changed: boolean }
  | {
      ok: false;
      code: "conflict";
      /** `effect`: the reset's plan at the head is not the one the caller accepted. */
      reason: "leaf" | "activation" | "epoch" | "effect";
      conflicts: Array<{ path: string; current: unknown }>;
      revision: number;
    }
  | { ok: false; code: "invalid"; issues: Array<{ path: string; message: string }> };

export interface AppearanceChange {
  /** What the writer based this on; null for a blind write (CLI, legacy RPC, a Use click, reset). */
  expected: Basis | null;
  set?: Record<string, unknown>;
  /**
   * Paths whose entry in the target layer is removed, revealing the layer
   * below. For a personal path that is the base entry, revealing the theme's
   * suggestion.
   */
  inherit?: readonly string[];
  cause: "edit" | "reset" | "media" | "import";
}

export type WriteOutcome =
  | { ok: true; changed: boolean }
  | {
      ok: false;
      code: "conflict";
      reason: "leaf" | "activation" | "epoch";
      conflicts: Array<{ path: string; current: unknown }>;
      revision: number;
    }
  | { ok: false; code: "invalid"; issues: Array<{ path: string; message: string }> };

export interface Tx {
  /**
   * Writes one change; commits with the transaction. Each path goes to its
   * kind's layer: a themed path to edits under an activation, else base; a
   * personal path always to base.
   */
  write(change: AppearanceChange): WriteOutcome;
  /** Marks an inventory change (a rename, an add or removal) that clients render. */
  bumpSeq(): void;
  /** The head as this transaction sees it, including its own writes so far. */
  read(): AppearanceView;
  /**
   * After a catalog change in the same transaction: commits a revision with
   * the same layers, touched paths and activation under the new catalog head.
   * It touches no path, so no checked write conflicts with it. False when the
   * head already names the catalog head.
   */
  rebaseCatalog(): boolean;
  /**
   * The full appearance reset: removes every `clear` path's entry (and every
   * entry no spec knows) from the base and the edits, keeping the activation,
   * the preset and every `keep` path, in one revision with cause `reset-all`
   * that also sets activation_rev. With a basis it is checked as a write is
   * (epoch; any cleared path touched after it; activation_rev or a theme
   * revision after it), and `accept` sees the plan at the head: false refuses
   * it as `effect`. Nothing to clear is a no-op.
   */
  resetAll(input: { expected: Basis | null; accept?: (plan: ResetPlan) => boolean }): ResetOutcome;
}

/** The claim a commit is made under: the generation and the revision the claim was made at. */
export interface ClaimInput {
  generation: number;
  expected: number;
  /** Tests only: runs first inside the transaction, after the generation check; a throw rolls everything back. */
  fault?: () => void;
}

export interface PublishInput extends ClaimInput {
  activation: Activation;
  preset: Layer;
  /**
   * Runs inside the publish's transaction, after the generation check and
   * before the revision is built, so what it writes commits with the revision
   * or not at all. Its outcomes are merged into `activation.assets`.
   *
   * It may also run once as a dry run, inside a savepoint that is rolled
   * back, to learn the outcomes a same-digest refresh would record.
   */
  beforeCommit?: (db: Database.Database) => Record<string, ActivationAsset> | void;
  /** Reset to theme: a switch with the same identity, retiring the edits. */
  reapply?: boolean;
  /**
   * Reset to theme against a reviewed revision: edits written after it are
   * kept as well as those after the claim, so a change the person never saw
   * in the confirmation is not cleared.
   */
  keepEditsAfter?: number;
}

export interface FailInput extends ClaimInput {
  /** The failed theme: identity, theme id, supplier and `failure`; no digest. */
  activation: Activation & { failure: NonNullable<Activation["failure"]> };
}

export interface FoldInput extends ClaimInput {
  /** The plain palette's identity, `plain:<theme id>`. */
  identity: string;
}

export type ClaimedOutcome<T> = { ok: true; value: T } | { ok: false; code: "superseded" };

type Superseded = { ok: false; code: "superseded" };

export type PublishOutcome =
  | { ok: true; changed: boolean; retired: boolean; dropped: Array<{ path: string; message: string }> }
  | Superseded;

export type FailOutcome = { ok: true; changed: boolean; retired: boolean } | Superseded;

export type FoldOutcome =
  | { ok: true; changed: boolean; retired: boolean; folded: { themed: string[]; personal: string[] } }
  | Superseded;

export interface AppearanceStore {
  /** Seeds the head once, writes a fresh epoch and imports an older build's changes to the legacy copy. Run on every start. */
  start(): void;
  /** The current view, read in one transaction; `project` runs inside it, so it can read inventory consistently. */
  read(): AppearanceView;
  read<P>(project: (view: AppearanceView) => P): P;
  /**
   * Runs `body` in one IMMEDIATE transaction. If it changed anything, `seq` is
   * bumped once and the legacy copy rewritten before commit. `project` reads
   * the result inside the same transaction.
   */
  transact<T>(body: (tx: Tx) => T): { value: T; view: AppearanceView; changed: boolean };
  transact<T, P>(body: (tx: Tx) => T, project: (view: AppearanceView) => P): { value: T; view: P; changed: boolean };
  /** Starts a preset reconciliation run; a later claim supersedes it. */
  claim(identity: string): { generation: number; expected: number };
  /**
   * Publishes a preset under a claim. Every operation that commits under
   * a claim (this one, and in later slices the plain-palette fold and Reset to
   * theme) must check the generation, clear switch_pending and, when it
   * retires edits, set activation_rev; leaving any of these out breaks the
   * A→B→A and stale-edit guarantees.
   *
   * The boundary is the publish's commit: an edit made after the claim is
   * carried into the new theme if it commits before the publish, and
   * conflicts (`activation`) if it is based on a revision from before it. A
   * drag that spans the publish keeps the value its first save committed and
   * conflicts on its next save.
   */
  publishPreset(input: PublishInput): PublishOutcome;
  publishPreset<P>(input: PublishInput, project: (view: AppearanceView) => P): PublishOutcome & { view?: P };
  /**
   * Records that the claimed theme could not be read. Classified by the
   * head's activation, not the claim: when it already names this identity (a
   * refresh, or a return to it while a switch is pending) nothing commits and
   * the head keeps its layers, edits and pending switch. Otherwise it commits a
   * failed activation as a switch: no preset, the old edits retired except
   * those made after the claim, the base untouched.
   */
  failActivation(input: FailInput): FailOutcome;
  failActivation<P>(input: FailInput, project: (view: AppearanceView) => P): FailOutcome & { view?: P };
  /**
   * The switch to a plain palette: every themed path whose value comes from an
   * edit or the preset, and every personal path whose value is the theme's
   * suggestion, is written to the base as it resolved (a slot that fell back
   * as null) and marked changed, so a stale write of it conflicts. Then the
   * edits, preset and activation are cleared. The revision's cause names the
   * theme, the plain palette and the personal paths folded. With no
   * activation it only clears a pending switch.
   */
  foldPlain(input: FoldInput): FoldOutcome;
  foldPlain<P>(input: FoldInput, project: (view: AppearanceView) => P): FoldOutcome & { view?: P };
  /**
   * Runs `body` in one IMMEDIATE transaction only while `generation` is the
   * current claim; otherwise writes nothing and answers `superseded`. It
   * records no revision and bumps no `seq`: for work a run stores before it
   * publishes (staged imports), which no client sees.
   */
  underClaim<T>(generation: number, body: (db: Database.Database) => T): ClaimedOutcome<T>;
  /** The newest plain fold still kept: the theme it folded, the plain palette and the personal paths it folded. */
  lastFold(): FoldRecord | null;
  /**
   * Whether what a person reviewed for Reset to theme still holds at the head.
   * `epoch` when the store was replaced; `activation` when the claim names
   * another palette, the edits were retired since (a switch, a return, another
   * reset), or any theme revision (a publish, a failure, a fold) committed
   * after the reviewed revision; `leaf` naming the themed paths written after
   * it. Each conflict lists the current values, as a checked write does.
   */
  checkReview(reviewed: ReviewedTheme): ReviewCheck;
  /**
   * How these layers would resolve, as a revision holding them does (slots
   * checked against their tables), with `active` saying whether an activation
   * would hold them (edits count only under one). Reads; commits nothing.
   */
  resolveWith(layers: { base: Layer; preset: Layer | null; edits: Layer }, active: boolean): Pick<AppearanceView, "values" | "sources" | "issues">;
  /** The full reset's plan at the head (Tx.resetAll), with the head it was made from. Reads; commits nothing. */
  planReset(): { plan: ResetPlan; view: AppearanceView };
}

/** What Reset to theme's confirmation showed: the head it was built from, and the palette and activation. */
export interface ReviewedTheme extends Basis {
  identity: string;
  activationRev: number;
}

export type ReviewCheck =
  | { ok: true }
  | { ok: false; code: "conflict"; reason: "leaf" | "activation" | "epoch"; conflicts: Array<{ path: string; current: unknown }> }
  | { ok: false; code: "invalid"; message: string };

/** What a plain fold's revision records in its cause. */
export interface FoldRecord {
  revision: number;
  from: string;
  to?: string;
  personal: string[];
}

/** The component catalog the revisions name; its tables belong to features/genui. */
export interface CatalogLink {
  /** The catalog head revision, read inside the caller's transaction. */
  head(db: Database.Database): number;
  /**
   * Runs first in start()'s transaction: makes sure a catalog revision exists
   * and that the head was recorded under the running engine.
   */
  prepare(db: Database.Database): void;
  /** Deletes catalog revisions below `oldest`, never the head. */
  collect(db: Database.Database, oldest: number): void;
}

export interface StoreOptions {
  paths: readonly PathSpec[];
  families?: readonly PathFamily[];
  catalog?: CatalogLink;
  copy?: LegacyCopy;
  now?: () => number;
  newEpoch?: () => string;
  /** How many revisions to keep; older ones are deleted on write. */
  keep?: number;
}

interface HeadRow {
  revision_id: number;
  seq: number;
  epoch: string;
  activation_rev: number;
  generation: number;
  claim: string | null;
  switch_pending: number;
  mirror: string;
}

interface Revision {
  id: number;
  /** NULL on revisions from before the catalog existed. */
  catalogRev: number | null;
  activation: Activation | null;
  base: Layer;
  preset: Layer | null;
  edits: Layer;
  touched: Record<string, number>;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function parseJson<T>(text: string | null, fallback: T): T {
  if (text === null) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

function randomEpoch(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function createAppearanceStore(db: Database.Database, options: StoreOptions): AppearanceStore {
  const { paths, copy, catalog } = options;
  const now = options.now ?? Date.now;
  const newEpoch = options.newEpoch ?? randomEpoch;
  const keep = options.keep ?? 50;
  const { specFor, fixed } = createPathLookup(paths, options.families ?? []);

  const loadHead = (): HeadRow | undefined =>
    db
      .prepare(
        `SELECT revision_id, seq, epoch, activation_rev, generation, claim, switch_pending, mirror
         FROM appearance_head WHERE id = 1`,
      )
      .get() as HeadRow | undefined;

  const requireHead = (): HeadRow => {
    const head = loadHead();
    if (head === undefined) throw new Error("The appearance store has not started; call start() first.");
    return head;
  };

  const loadRevision = (id: number): Revision => {
    const row = db
      .prepare("SELECT id, catalog_rev, activation, base, preset, edits, touched FROM appearance_revision WHERE id = ?")
      .get(id) as
      | {
          id: number;
          catalog_rev: number | null;
          activation: string | null;
          base: string;
          preset: string | null;
          edits: string;
          touched: string;
        }
      | undefined;
    if (row === undefined) throw new Error(`Appearance revision ${id} is missing.`);
    return {
      id: row.id,
      catalogRev: row.catalog_rev,
      activation: parseJson<Activation | null>(row.activation, null),
      base: parseJson<Layer>(row.base, {}),
      preset: parseJson<Layer | null>(row.preset, null),
      edits: parseJson<Layer>(row.edits, {}),
      touched: parseJson<Record<string, number>>(row.touched, {}),
    };
  };

  /**
   * Per path, the first layer holding a valid entry, in its kind's order; a
   * missing slot asset resolves to its fallback. Fixed paths resolve to their
   * default; a family path no layer holds is left out.
   */
  function resolve(revision: Revision) {
    const values: Record<string, unknown> = {};
    const sources: Record<string, Source> = {};
    const issues: Issue[] = [];
    const edits: [LayerName, Source, Layer | null] = ["edits", "edit", revision.activation === null ? null : revision.edits];
    const preset: [LayerName, Source, Layer | null] = ["preset", "preset", revision.preset];
    const base: [LayerName, Source, Layer | null] = ["base", "base", revision.base];
    const order = { themed: [edits, preset, base], personal: [base, preset] } as const;

    const familyPaths = new Set<string>();
    for (const layer of [revision.base, revision.preset ?? {}, revision.edits]) {
      for (const path of Object.keys(layer)) if (specFor(path)?.family !== undefined) familyPaths.add(path);
    }
    const specs: ResolvedPath[] = [...fixed, ...[...familyPaths].sort().map((path) => specFor(path)!)];

    for (const spec of specs) {
      if (spec.kind === "personal" && Object.hasOwn(revision.edits, spec.path)) {
        issues.push({
          path: spec.path,
          layer: "edits",
          kind: "invalid",
          requested: revision.edits[spec.path],
          message: "A personal setting is never an edit; this entry is ignored.",
        });
      }
      let found = false;
      for (const [layer, source, entries] of order[spec.kind]) {
        if (entries === null || !Object.hasOwn(entries, spec.path)) continue;
        const value = entries[spec.path];
        const parsed = (layer === "preset" ? spec.presetSchema : spec.schema).safeParse(value);
        if (!parsed.success) {
          issues.push({ path: spec.path, layer, kind: "invalid", message: parsed.error.issues[0]?.message ?? "invalid" });
          continue;
        }
        const hit = spec.slot === undefined || value === null ? { value } : spec.slot.resolve(db, value);
        if ("requested" in hit) {
          values[spec.path] = null;
          sources[spec.path] = "fallback";
          issues.push({ path: spec.path, layer, kind: "missing", requested: hit.requested, message: "The referenced asset does not exist." });
        } else {
          values[spec.path] = hit.value;
          sources[spec.path] = source;
        }
        found = true;
        break;
      }
      if (!found && spec.hasDefault) {
        values[spec.path] = spec.default;
        sources[spec.path] = "default";
      }
    }
    return { values, sources, issues };
  }

  function viewOf(head: HeadRow, revision: Revision = loadRevision(head.revision_id)): AppearanceView {
    return {
      epoch: head.epoch,
      seq: head.seq,
      revision: revision.id,
      activationRev: head.activation_rev,
      // A revision from before the catalog reads as catalog revision 1, the built-in catalog.
      catalogRev: catalog === undefined ? null : (revision.catalogRev ?? 1),
      activation: revision.activation,
      claim: head.claim,
      switchPending: head.switch_pending === 1,
      layers: { base: revision.base, preset: revision.preset, edits: revision.edits },
      touched: revision.touched,
      ...resolve(revision),
    };
  }

  /** Whether a theme revision (a publish, a failure, a fold, a Reset to theme) committed after `revision`. */
  function themeRevisionSince(revision: number): boolean {
    return (
      db
        .prepare("SELECT 1 FROM appearance_revision WHERE id > ? AND (cause IN ('preset', 'reapply', 'failed') OR cause LIKE 'fold %') LIMIT 1")
        .get(revision) !== undefined
    );
  }

  function planOf(revision: Revision): ResetPlan {
    const held = [...new Set([...Object.keys(revision.base), ...Object.keys(revision.edits)])].sort();
    const unknown = held.filter((path) => specFor(path) === undefined);
    const kept = held.filter((path) => specFor(path)?.reset === "keep");
    const clear = held.filter((path) => !kept.includes(path));
    const keepOnly = (layer: Layer) => Object.fromEntries(Object.entries(layer).filter(([path]) => kept.includes(path)));
    return { clear, kept, unknown, after: resolve({ ...revision, base: keepOnly(revision.base), edits: keepOnly(revision.edits) }) };
  }

  function resetAll(input: { expected: Basis | null; accept?: (plan: ResetPlan) => boolean }): ResetOutcome {
    const head = requireHead();
    const revision = loadRevision(head.revision_id);
    const plan = planOf(revision);
    const conflict = (reason: "leaf" | "activation" | "epoch" | "effect", paths: readonly string[]): ResetOutcome => {
      const { values } = resolve(revision);
      return { ok: false, code: "conflict", reason, conflicts: paths.map((path) => ({ path, current: values[path] })), revision: revision.id };
    };
    const { expected } = input;
    if (expected !== null) {
      if (expected.epoch !== head.epoch) return conflict("epoch", plan.clear);
      if (!Number.isInteger(expected.revision) || expected.revision < 0 || expected.revision > head.revision_id) {
        return { ok: false, code: "invalid", issues: [{ path: "expected", message: "The basis revision is not one this store has committed." }] };
      }
      const stale = plan.clear.filter((path) => (revision.touched[path] ?? 0) > expected.revision);
      if (stale.length > 0) return conflict("leaf", stale);
      if (head.activation_rev > expected.revision || themeRevisionSince(expected.revision)) return conflict("activation", plan.clear);
    }
    if (input.accept !== undefined && !input.accept(plan)) return conflict("effect", plan.clear);
    if (plan.clear.length === 0) return { ok: true, changed: false };
    const cleared = new Set(plan.clear);
    const without = (layer: Layer) => Object.fromEntries(Object.entries(layer).filter(([path]) => !cleared.has(path)));
    const id = revision.id + 1;
    const touched = { ...revision.touched };
    for (const path of plan.clear) touched[path] = id;
    insertRevision(id, revision.id, "reset-all", { ...revision, base: without(revision.base), edits: without(revision.edits), touched });
    movePointer(revision.id, id, { activationRev: id });
    return { ok: true, changed: true };
  }

  /** The only place a revision is written; it names the catalog head, so no writer can forget it. */
  function insertRevision(id: number, parent: number | null, cause: string, revision: Omit<Revision, "id" | "catalogRev">): void {
    db.prepare(
      `INSERT INTO appearance_revision (id, parent_id, committed_at, cause, catalog_rev, activation, base, preset, edits, touched)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      parent,
      now(),
      cause,
      catalog === undefined ? null : catalog.head(db),
      revision.activation === null ? null : JSON.stringify(revision.activation),
      JSON.stringify(revision.base),
      revision.preset === null ? null : JSON.stringify(revision.preset),
      JSON.stringify(revision.edits),
      JSON.stringify(revision.touched),
    );
  }

  /** Moves the pointer from `from` to `to`; throws (rolling back) if another writer moved it first. */
  function movePointer(from: number, to: number, extra: { activationRev?: number; clearSwitch?: boolean } = {}): void {
    const result = db
      .prepare(
        `UPDATE appearance_head
         SET revision_id = ?, activation_rev = coalesce(?, activation_rev),
             switch_pending = CASE WHEN ? THEN 0 ELSE switch_pending END
         WHERE id = 1 AND revision_id = ?`,
      )
      .run(to, extra.activationRev ?? null, extra.clearSwitch === true ? 1 : 0, from);
    if (result.changes !== 1) throw new Error("The appearance head moved during a write.");
  }

  /** Rewrites the legacy copy from the current head and records what was written. */
  function writeCopy(): void {
    if (copy === undefined) return;
    const view = viewOf(requireHead());
    const written = copy.write(db, view.values);
    db.prepare("UPDATE appearance_head SET mirror = ? WHERE id = 1").run(written);
  }

  /** The end of every committing transaction: one seq bump, the copy, GC. */
  function finishCommit(): void {
    db.prepare("UPDATE appearance_head SET seq = seq + 1 WHERE id = 1").run();
    writeCopy();
    const head = requireHead();
    db.prepare("DELETE FROM appearance_revision WHERE id <= ?").run(head.revision_id - keep);
    if (catalog !== undefined) {
      // MIN skips NULL, and a NULL row still reads as catalog revision 1.
      const { oldest } = db.prepare("SELECT min(coalesce(catalog_rev, 1)) AS oldest FROM appearance_revision").get() as {
        oldest: number;
      };
      catalog.collect(db, oldest);
    }
  }

  /** Commits the head's layers again under the catalog head; false when it already names it. */
  function rebase(): boolean {
    if (catalog === undefined) throw new Error("This appearance store has no catalog.");
    const head = requireHead();
    const revision = loadRevision(head.revision_id);
    if (revision.catalogRev === catalog.head(db)) return false;
    insertRevision(revision.id + 1, revision.id, "catalog", revision);
    movePointer(revision.id, revision.id + 1);
    return true;
  }

  function validate(set: Record<string, unknown>, inherit: readonly string[]): Array<{ path: string; message: string }> {
    const issues: Array<{ path: string; message: string }> = [];
    for (const [path, value] of Object.entries(set)) {
      const spec = specFor(path);
      if (spec === undefined) {
        issues.push({ path, message: `Unknown appearance path ${path}.` });
        continue;
      }
      const parsed = spec.schema.safeParse(value);
      if (!parsed.success) {
        issues.push({ path, message: parsed.error.issues[0]?.message ?? "Not accepted." });
      } else if (spec.slot !== undefined && value !== null && "requested" in spec.slot.resolve(db, value)) {
        issues.push({ path, message: `${path} names something that does not exist.` });
      }
    }
    for (const path of inherit) {
      if (specFor(path) === undefined) issues.push({ path, message: `Unknown appearance path ${path}.` });
    }
    return issues;
  }

  /**
   * One change, inside the caller's transaction. A checked write (non-null
   * `expected`) is refused, in this order: another epoch → conflict; a basis
   * this store never committed → invalid; any bad path or value → invalid; a
   * basis older than the last activation, when the change writes a themed
   * path → conflict; any written path touched after the basis → conflict. Any
   * refusal rejects the change whole.
   *
   * A change of personal paths only skips the activation check: a theme switch
   * retires edits, and personal paths are never edits.
   */
  function write(change: AppearanceChange): WriteOutcome {
    const head = requireHead();
    const revision = loadRevision(head.revision_id);
    const set = change.set ?? {};
    const inherit = change.inherit ?? [];
    const written = [...Object.keys(set), ...inherit];
    const conflict = (reason: "leaf" | "activation" | "epoch", conflicting: readonly string[]): WriteOutcome => {
      const { values } = resolve(revision);
      return {
        ok: false,
        code: "conflict",
        reason,
        conflicts: conflicting.map((path) => ({ path, current: values[path] })),
        revision: revision.id,
      };
    };
    const { expected } = change;
    if (expected !== null) {
      if (expected.epoch !== head.epoch) return conflict("epoch", written);
      if (!Number.isInteger(expected.revision) || expected.revision < 0 || expected.revision > head.revision_id) {
        return { ok: false, code: "invalid", issues: [{ path: "expected", message: "The basis revision is not one this store has committed." }] };
      }
    }
    const issues = validate(set, inherit);
    if (issues.length > 0) return { ok: false, code: "invalid", issues };
    if (expected !== null) {
      const themed = written.some((path) => specFor(path)!.kind === "themed");
      if (themed && expected.revision < head.activation_rev) return conflict("activation", written);
      const stale = written.filter((path) => (revision.touched[path] ?? 0) > expected.revision);
      if (stale.length > 0) return conflict("leaf", stale);
    }

    // Each path's layer by its kind. The no-op test compares that layer's
    // entry, not the resolved value, so a choice equal to a theme's suggestion
    // is still stored.
    const layers: { base: Layer; edits: Layer } = { base: { ...revision.base }, edits: { ...revision.edits } };
    const targetOf = (path: string): Layer =>
      specFor(path)!.kind === "personal" || revision.activation === null ? layers.base : layers.edits;
    const changed: string[] = [];
    for (const [path, value] of Object.entries(set)) {
      const layer = targetOf(path);
      if (!Object.hasOwn(layer, path) || !same(layer[path], value)) {
        layer[path] = value;
        changed.push(path);
      }
    }
    for (const path of inherit) {
      const layer = targetOf(path);
      if (Object.hasOwn(layer, path)) {
        delete layer[path];
        changed.push(path);
      }
    }
    if (changed.length === 0) return { ok: true, changed: false };

    const id = revision.id + 1;
    const touched = { ...revision.touched };
    for (const path of changed) touched[path] = id;
    insertRevision(id, revision.id, change.cause, { ...revision, ...layers, touched });
    movePointer(revision.id, id);
    return { ok: true, changed: true };
  }

  function read<P>(project?: (view: AppearanceView) => P): P | AppearanceView {
    return db.transaction(() => {
      const view = viewOf(requireHead());
      return project === undefined ? view : project(view);
    })();
  }

  function transact<T, P>(body: (tx: Tx) => T, project?: (view: AppearanceView) => P) {
    return db
      .transaction(() => {
        let changed = false;
        const tx: Tx = {
          write(change) {
            const outcome = write(change);
            if (outcome.ok && outcome.changed) changed = true;
            return outcome;
          },
          bumpSeq() {
            changed = true;
          },
          read() {
            return viewOf(requireHead());
          },
          rebaseCatalog() {
            const rebased = rebase();
            if (rebased) changed = true;
            return rebased;
          },
          resetAll(input) {
            const outcome = resetAll(input);
            if (outcome.ok && outcome.changed) changed = true;
            return outcome;
          },
        };
        const value = body(tx);
        if (changed) finishCommit();
        const view = viewOf(requireHead());
        return { value, view: project === undefined ? view : project(view), changed };
      })
      .immediate();
  }

  function start(): void {
    db.transaction(() => {
      catalog?.prepare(db);
      startHead();
      // The head names the catalog head from here on: a migrated revision
      // (NULL) or one from before an engine change is rebased once.
      if (catalog !== undefined && rebase()) finishCommit();
    }).immediate();
  }

  /** Seeds the head once, or writes a fresh epoch and imports the legacy copy. */
  function startHead(): void {
    const head = loadHead();
    if (head === undefined) {
      const base: Layer = {};
      const text = copy?.read(db) ?? null;
      if (copy !== undefined && text !== null) {
        // Personal settings are never seeded: their defaults stay defaults,
        // so a theme's suggestions apply until the person chooses.
        for (const [path, value] of Object.entries(copy.parse(text))) {
          const spec = specFor(path);
          if (spec !== undefined && spec.kind === "themed" && spec.schema.safeParse(value).success) base[path] = value;
        }
      }
      const touched = Object.fromEntries(Object.keys(base).map((path) => [path, 1]));
      insertRevision(1, null, "seed", { activation: null, base, preset: null, edits: {}, touched });
      db.prepare(
        `INSERT INTO appearance_head
           (id, revision_id, seq, epoch, activation_rev, generation, claim, switch_pending, mirror)
         VALUES (1, 1, 1, ?, 1, 0, NULL, 0, '')`,
      ).run(newEpoch());
      writeCopy();
      return;
    }
    db.prepare("UPDATE appearance_head SET epoch = ? WHERE id = 1").run(newEpoch());
    if (copy === undefined) return;
    // Anything an older build wrote to the copy since this code last wrote
    // it is imported once, as one blind write. An older build saves its full
    // settings, its own defaults included, so a leaf whose default differs
    // between the two builds comes back as an explicit value. That is
    // accepted: nothing the person set is lost.
    const current = copy.read(db);
    if (current !== null && current !== head.mirror) {
      const theirs = copy.parse(current);
      const ours = head.mirror === "" ? {} : copy.parse(head.mirror);
      const imported: Record<string, unknown> = {};
      for (const [path, value] of Object.entries(theirs)) {
        if (same(value, ours[path]) || specFor(path)?.kind !== "themed") continue;
        if (validate({ [path]: value }, []).length === 0) imported[path] = value;
      }
      if (Object.keys(imported).length > 0) {
        const outcome = write({ expected: null, set: imported, cause: "import" });
        if (outcome.ok && outcome.changed) {
          finishCommit();
          return;
        }
      }
    }
    writeCopy();
  }

  function claim(identity: string): { generation: number; expected: number } {
    return db
      .transaction(() => {
        const head = requireHead();
        const generation = head.generation + 1;
        db.prepare(
          `UPDATE appearance_head
           SET generation = ?, claim = ?, switch_pending = CASE WHEN ? THEN 1 ELSE switch_pending END
           WHERE id = 1`,
        ).run(generation, identity, identity !== head.claim ? 1 : 0);
        return { generation, expected: head.revision_id };
      })
      .immediate();
  }

  /**
   * What an operation under a claim decided: nothing at all (`none`), only
   * clear a pending switch (`noop`), or commit a revision.
   */
  type ClaimDecision<T> =
    | { kind: "none"; value: T }
    | { kind: "noop"; value: T }
    | { kind: "commit"; value: T; cause: string; next: Omit<Revision, "id" | "catalogRev">; retire: boolean };

  /**
   * The one way to commit under a claim (28.2): checks the generation first
   * and writes nothing when it moved; clears switch_pending whenever it
   * commits, a no-op included; sets activation_rev when it retires edits.
   */
  function commitUnderClaim<T, P>(
    input: ClaimInput,
    body: (head: HeadRow, revision: Revision) => ClaimDecision<T>,
    project?: (view: AppearanceView) => P,
  ): ({ ok: true; changed: boolean; value: T; view?: P }) | (Superseded & { changed: false }) {
    return db
      .transaction(() => {
        const head = requireHead();
        if (head.generation !== input.generation) return { ok: false as const, code: "superseded" as const, changed: false as const };
        input.fault?.();
        const revision = loadRevision(head.revision_id);
        const decision = body(head, revision);
        if (decision.kind === "noop" && head.switch_pending === 1) {
          db.prepare("UPDATE appearance_head SET switch_pending = 0 WHERE id = 1").run();
        }
        const changed = decision.kind === "commit";
        if (decision.kind === "commit") {
          const id = revision.id + 1;
          insertRevision(id, revision.id, decision.cause, decision.next);
          movePointer(revision.id, id, { clearSwitch: true, ...(decision.retire ? { activationRev: id } : {}) });
          finishCommit();
        }
        const out = { ok: true as const, changed, value: decision.value };
        return project === undefined ? out : { ...out, view: project(viewOf(requireHead())) };
      })
      .immediate();
  }

  /** Edits made after the claim (touched after `expected`) carry over a retirement: an intervening edit wins. */
  const keptEdits = (revision: Revision, expected: number): Layer =>
    Object.fromEntries(Object.entries(revision.edits).filter(([path]) => (revision.touched[path] ?? 0) > expected));

  /**
   * Asset outcomes in a comparable form. An entry the head records as
   * `promoted` is `reused` by every later publish while it exists, so the
   * head's `promoted` compares as `reused`. A predicted `promoted` means the
   * entry is gone and would be made again: a change.
   */
  const comparableOutcomes = (assets: Record<string, ActivationAsset> | undefined, recorded: boolean) =>
    Object.fromEntries(
      Object.entries(assets ?? {})
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([id, asset]) => [id, { ...asset, outcome: recorded && asset.outcome === "promoted" ? "reused" : asset.outcome }]),
    );

  /** Runs `body` in a savepoint that is always rolled back, and returns what it returned. */
  function dryRun<T>(body: () => T): T {
    const rollback = Symbol("dry run");
    let result: T | undefined;
    try {
      db.transaction(() => {
        result = body();
        throw rollback;
      })();
    } catch (error) {
      if (error !== rollback) throw error;
    }
    return result as T;
  }

  function publishPreset<P>(input: PublishInput, project?: (view: AppearanceView) => P) {
    const outcome = commitUnderClaim(
      input,
      (head, revision): ClaimDecision<{ retired: boolean; dropped: Array<{ path: string; message: string }> }> => {
        // Invalid or unknown values are dropped and reported; the rest apply.
        // A slot may name an asset that is missing: it resolves to its fallback on read.
        const preset: Layer = {};
        const dropped: Array<{ path: string; message: string }> = [];
        for (const [path, value] of Object.entries(input.preset)) {
          const spec = specFor(path);
          const parsed = spec?.presetSchema.safeParse(value);
          if (spec === undefined) dropped.push({ path, message: `Unknown appearance path ${path}.` });
          else if (!parsed!.success) dropped.push({ path, message: parsed!.error.issues[0]?.message ?? "Not accepted." });
          else preset[path] = value;
        }
        const current = revision.activation;
        const retire =
          input.reapply === true || current === null || current.identity !== input.activation.identity || head.switch_pending === 1;
        // The no-op (a refresh whose input matches the head): same identity, no
        // pending switch, the same digest, no failure on the head, and the
        // asset outcomes the promoter would record unchanged. The supplier's
        // fingerprint is deliberately not compared.
        if (!retire && current !== null && current.failure === undefined && input.activation.digest !== undefined && current.digest === input.activation.digest) {
          const predicted = { ...input.activation.assets, ...(input.beforeCommit === undefined ? {} : dryRun(() => input.beforeCommit!(db) ?? {})) };
          if (same(comparableOutcomes(predicted, false), comparableOutcomes(current.assets, true))) {
            return { kind: "noop", value: { retired: false, dropped } };
          }
        }
        const handled = input.beforeCommit?.(db) ?? {};
        const assets = { ...input.activation.assets, ...handled };
        const activation: Activation = { ...input.activation, appliedAt: now() };
        delete activation.assets;
        delete activation.dropped;
        if (Object.keys(assets).length > 0) activation.assets = assets;
        if (dropped.length > 0) activation.dropped = dropped;
        return {
          kind: "commit",
          value: { retired: retire, dropped },
          cause: input.reapply === true ? "reapply" : "preset",
          next: { ...revision, activation, preset, edits: retire ? keptEdits(revision, Math.min(input.expected, input.keepEditsAfter ?? input.expected)) : revision.edits },
          retire,
        };
      },
      project,
    );
    if (!outcome.ok) return outcome;
    const { value, ...rest } = outcome;
    return { ...rest, ...value };
  }

  function failActivation<P>(input: FailInput, project?: (view: AppearanceView) => P) {
    const outcome = commitUnderClaim(input, (_head, revision): ClaimDecision<{ retired: boolean }> => {
      // The head already shows this theme: keep its snapshot, edits and pending switch.
      if (revision.activation?.identity === input.activation.identity) return { kind: "none", value: { retired: false } };
      const activation: Activation = { ...input.activation, appliedAt: now() };
      delete activation.digest;
      return {
        kind: "commit",
        value: { retired: true },
        cause: "failed",
        next: { ...revision, activation, preset: null, edits: keptEdits(revision, input.expected) },
        retire: true,
      };
    }, project);
    if (!outcome.ok) return outcome;
    const { value, ...rest } = outcome;
    return { ...rest, ...value };
  }

  function foldPlain<P>(input: FoldInput, project?: (view: AppearanceView) => P) {
    type Folded = { retired: boolean; folded: { themed: string[]; personal: string[] } };
    const outcome = commitUnderClaim(input, (_head, revision): ClaimDecision<Folded> => {
      const none = { themed: [], personal: [] };
      if (revision.activation === null) return { kind: "noop", value: { retired: false, folded: none } };
      const { values, sources, issues } = resolve(revision);
      const base: Layer = { ...revision.base };
      const folded: Folded["folded"] = { themed: [], personal: [] };
      for (const [path, source] of Object.entries(sources)) {
        const spec = specFor(path)!;
        // A slot that fell back shows nothing; which layer it fell back in decides whether the theme owned it.
        const from = source === "fallback" ? issues.find((issue) => issue.path === path && issue.kind === "missing")?.layer : source;
        const themeOwned = from === "edit" || from === "edits" || from === "preset";
        if (spec.kind === "themed" ? !themeOwned : from !== "preset") continue;
        base[path] = values[path];
        (spec.kind === "themed" ? folded.themed : folded.personal).push(path);
      }
      const id = revision.id + 1;
      const touched = { ...revision.touched };
      for (const path of [...folded.themed, ...folded.personal]) touched[path] = id;
      return {
        kind: "commit",
        value: { retired: true, folded },
        cause: `fold ${JSON.stringify({ from: revision.activation.identity, to: input.identity, personal: folded.personal })}`,
        next: { activation: null, base, preset: null, edits: {}, touched },
        retire: true,
      };
    }, project);
    if (!outcome.ok) return outcome;
    const { value, ...rest } = outcome;
    return { ...rest, ...value };
  }

  function underClaim<T>(generation: number, body: (db: Database.Database) => T): ClaimedOutcome<T> {
    return db
      .transaction((): ClaimedOutcome<T> => {
        if (requireHead().generation !== generation) return { ok: false, code: "superseded" };
        return { ok: true, value: body(db) };
      })
      .immediate();
  }

  function lastFold(): FoldRecord | null {
    const row = db
      .prepare("SELECT id, cause FROM appearance_revision WHERE cause LIKE 'fold %' ORDER BY id DESC LIMIT 1")
      .get() as { id: number; cause: string } | undefined;
    if (row === undefined) return null;
    const detail = parseJson<{ from?: unknown; to?: unknown; personal?: unknown } | null>(row.cause.slice("fold ".length), null);
    if (detail === null || typeof detail.from !== "string") return null;
    return {
      revision: row.id,
      from: detail.from,
      ...(typeof detail.to === "string" ? { to: detail.to } : {}),
      personal: Array.isArray(detail.personal) ? detail.personal.filter((path): path is string => typeof path === "string") : [],
    };
  }

  function checkReview(reviewed: ReviewedTheme): ReviewCheck {
    return db.transaction((): ReviewCheck => {
      const head = requireHead();
      const revision = loadRevision(head.revision_id);
      const { values } = resolve(revision);
      const conflict = (reason: "leaf" | "activation" | "epoch", paths: readonly string[]): ReviewCheck => ({
        ok: false,
        code: "conflict",
        reason,
        conflicts: paths.map((path) => ({ path, current: values[path] })),
      });
      const edited = Object.keys(revision.edits);
      if (reviewed.epoch !== head.epoch) return conflict("epoch", edited);
      if (!Number.isInteger(reviewed.revision) || reviewed.revision < 0 || reviewed.revision > head.revision_id) {
        return { ok: false, code: "invalid", message: "The reviewed revision is not one this store has committed." };
      }
      if (head.claim !== reviewed.identity || head.activation_rev !== reviewed.activationRev || themeRevisionSince(reviewed.revision)) {
        return conflict("activation", edited);
      }
      const stale = Object.entries(revision.touched)
        .filter(([path, at]) => at > reviewed.revision && specFor(path)?.kind === "themed")
        .map(([path]) => path)
        .sort();
      return stale.length > 0 ? conflict("leaf", stale) : { ok: true };
    })();
  }

  function resolveWith(layers: { base: Layer; preset: Layer | null; edits: Layer }, active: boolean) {
    return db.transaction(() =>
      resolve({ id: 0, catalogRev: null, activation: active ? { identity: "preview" } : null, ...layers, touched: {} }),
    )();
  }

  function planReset() {
    return db.transaction(() => {
      const head = requireHead();
      const revision = loadRevision(head.revision_id);
      return { plan: planOf(revision), view: viewOf(head, revision) };
    })();
  }

  return { start, read, transact, claim, publishPreset, failActivation, foldPlain, underClaim, lastFold, checkReview, resolveWith, planReset } as AppearanceStore;
}
