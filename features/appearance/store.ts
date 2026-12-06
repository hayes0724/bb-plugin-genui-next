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

export interface Activation {
  /** `<supplier plugin id>:<full theme id>`, or `plain:<full theme id>`; version and digest are not part of it. */
  identity: string;
  supplierVersion?: string;
  digest?: string;
  appliedAt?: number;
  /** Per asset reference id (`clip`): what the publish did with it. */
  assets?: Record<string, ActivationAsset>;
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
  layers: { base: Layer; preset: Layer | null; edits: Layer };
  values: Record<string, unknown>;
  sources: Record<string, Source>;
  issues: Issue[];
}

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
}

export interface PublishInput {
  generation: number;
  expected: number;
  activation: Activation;
  preset: Layer;
  /**
   * Runs inside the publish's transaction, after the generation check and
   * before the revision is built, so what it writes commits with the revision
   * or not at all. Its outcomes are merged into `activation.assets`.
   */
  beforeCommit?: (db: Database.Database) => Record<string, ActivationAsset> | void;
}

export type ClaimedOutcome<T> = { ok: true; value: T } | { ok: false; code: "superseded" };

export type PublishOutcome =
  | { ok: true; dropped: Array<{ path: string; message: string }> }
  | { ok: false; code: "superseded" };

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
  publishPreset<P>(input: PublishInput, project: (view: AppearanceView) => P): PublishOutcome & { view?: P; changed: boolean };
  /**
   * Runs `body` in one IMMEDIATE transaction only while `generation` is the
   * current claim; otherwise writes nothing and answers `superseded`. It
   * records no revision and bumps no `seq`: for work a run stores before it
   * publishes (staged imports), which no client sees.
   */
  underClaim<T>(generation: number, body: (db: Database.Database) => T): ClaimedOutcome<T>;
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
      layers: { base: revision.base, preset: revision.preset, edits: revision.edits },
      ...resolve(revision),
    };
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

  function publishPreset<P>(input: PublishInput, project?: (view: AppearanceView) => P) {
    return db
      .transaction(() => {
        const head = requireHead();
        if (head.generation !== input.generation) return { ok: false as const, code: "superseded" as const, changed: false };
        const revision = loadRevision(head.revision_id);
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
        const retire =
          revision.activation === null ||
          revision.activation.identity !== input.activation.identity ||
          head.switch_pending === 1;
        // Edits made after this run's claim carry over: an intervening edit during apply wins.
        const edits = retire
          ? Object.fromEntries(Object.entries(revision.edits).filter(([path]) => (revision.touched[path] ?? 0) > input.expected))
          : revision.edits;
        const handled = input.beforeCommit?.(db) ?? {};
        const assets = { ...input.activation.assets, ...handled };
        const id = revision.id + 1;
        insertRevision(id, revision.id, "preset", {
          ...revision,
          activation: { ...input.activation, ...(Object.keys(assets).length > 0 ? { assets } : {}), appliedAt: now() },
          preset,
          edits,
        });
        movePointer(revision.id, id, { clearSwitch: true, ...(retire ? { activationRev: id } : {}) });
        finishCommit();
        const view = viewOf(requireHead());
        return { ok: true as const, dropped, changed: true, ...(project === undefined ? {} : { view: project(view) }) };
      })
      .immediate();
  }

  function underClaim<T>(generation: number, body: (db: Database.Database) => T): ClaimedOutcome<T> {
    return db
      .transaction((): ClaimedOutcome<T> => {
        if (requireHead().generation !== generation) return { ok: false, code: "superseded" };
        return { ok: true, value: body(db) };
      })
      .immediate();
  }

  return { start, read, transact, claim, publishPreset, underClaim } as AppearanceStore;
}
