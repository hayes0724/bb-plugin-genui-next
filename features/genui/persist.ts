// Installed packs on the plugin's database. Server only.
//
// genui_catalog_revision holds immutable catalog revisions; the head is the
// highest id. Each row records the engine it was resolved under (version and
// sorted native renderer keys) and the catalog state (packs and ledger). The
// appearance store names a catalog revision in each of its revisions through
// the CatalogLink this module provides, so one catalog revision number always
// means one active set:
//
// - On every start, the built-in packs are brought up to their shipped
//   revision: each is installed if missing or older, left alone if identical
//   or newer. An empty table gets revision 1; a head that changed, or that
//   was recorded under another engine, gets a new revision under the running
//   one. The appearance store then rebases. A built-in that does not apply
//   never fails the start: the head stays as it is and the issues are kept
//   for the active set to report (`builtinIssues`).
// - Reads only ever resolve revisions the head appearance revision names,
//   which start() guarantees were recorded under the running engine.
import type Database from "better-sqlite3";
import type { CatalogLink } from "../appearance/store";
import type { CatalogIssue } from "./issues";
import {
  applyCatalogChanges,
  emptyCatalog,
  restoreCatalog,
  type CatalogEnvironment,
  type CatalogSnapshot,
  type CatalogState,
} from "./catalog";
import type { PackInput } from "./schema";

/** The engine as a row records it. */
export interface EngineRecord {
  version: string;
  renderers: string[];
}

export function engineRecord(env: CatalogEnvironment): EngineRecord {
  return { version: env.engineVersion, renderers: [...env.nativeRenderers].sort() };
}

export interface CatalogTable extends CatalogLink {
  /**
   * The snapshot of one catalog revision under the running engine. Cached per
   * database handle, since rows never change: one table outlives a reload,
   * which opens a new handle, and may serve more than one database.
   */
  snapshot(db: Database.Database, revision: number): CatalogSnapshot;
  /** Records `snapshot` as the next catalog revision; it must be built on the head. */
  insert(db: Database.Database, snapshot: CatalogSnapshot): void;
  /** Why the built-in packs did not apply at the last start on `db`; empty when they did. */
  builtinIssues(db: Database.Database): readonly CatalogIssue[];
  readonly env: CatalogEnvironment;
  readonly builtins: readonly PackInput[];
}

export interface CatalogTableOptions {
  env: CatalogEnvironment;
  builtins: readonly PackInput[];
  now?: () => number;
}

export function createCatalogTable({ env, builtins, now = Date.now }: CatalogTableOptions): CatalogTable {
  const engine = JSON.stringify(engineRecord(env));
  const caches = new WeakMap<Database.Database, Map<number, CatalogSnapshot>>();
  const issuesByDb = new WeakMap<Database.Database, readonly CatalogIssue[]>();
  const cacheOf = (db: Database.Database) => {
    let cache = caches.get(db);
    if (cache === undefined) caches.set(db, (cache = new Map()));
    return cache;
  };

  const headRow = (db: Database.Database) =>
    db.prepare("SELECT id, engine, state FROM genui_catalog_revision ORDER BY id DESC LIMIT 1").get() as
      | { id: number; engine: string; state: string }
      | undefined;

  const write = (db: Database.Database, id: number, state: CatalogState) => {
    db.prepare("INSERT INTO genui_catalog_revision (id, committed_at, engine, state) VALUES (?, ?, ?, ?)").run(
      id,
      now(),
      engine,
      JSON.stringify({ ...state, revision: id }),
    );
  };

  const table: CatalogTable = {
    env,
    builtins,
    head(db) {
      const row = db.prepare("SELECT max(id) AS id FROM genui_catalog_revision").get() as { id: number | null };
      if (row.id === null) throw new Error("The component catalog has no revision; start the appearance store first.");
      return row.id;
    },
    prepare(db) {
      const head = headRow(db);
      let base: CatalogSnapshot = emptyCatalog();
      let restored = true;
      if (head !== undefined) {
        const result = restoreCatalog({ ...(JSON.parse(head.state) as CatalogState), revision: 0 }, env);
        restored = result.ok;
        if (result.ok) base = result.snapshot;
      }
      // Each built-in that is missing or older than shipped; identical and newer ones stay.
      const changes = builtins
        .filter((pack) => {
          const current = base.packs.get(String((pack as { id?: unknown }).id));
          return current === undefined || current.revision < Number((pack as { revision?: unknown }).revision);
        })
        .map((pack) => ({ op: "install" as const, pack }));
      let state: CatalogState | null = null;
      let issues: CatalogIssue[] = [];
      if (!restored) {
        issues = [{ code: "invalid-state", message: `Catalog revision ${head!.id} does not restore, so the built-in packs were not applied` }];
      } else if (changes.length > 0) {
        const result = applyCatalogChanges(base, changes, { expectedRevision: base.revision, env, builtins });
        if (result.ok && result.changed) state = result.snapshot.state;
        else if (!result.ok) issues = result.issues;
      }
      issuesByDb.set(db, Object.freeze(issues));
      if (head === undefined) write(db, 1, state ?? emptyCatalog().state);
      else if (state !== null) write(db, head.id + 1, state);
      else if (head.engine !== engine) write(db, head.id + 1, JSON.parse(head.state) as CatalogState);
    },
    builtinIssues(db) {
      return issuesByDb.get(db) ?? [];
    },
    collect(db, oldest) {
      db.prepare(
        "DELETE FROM genui_catalog_revision WHERE id < ? AND id < (SELECT max(id) FROM genui_catalog_revision)",
      ).run(oldest);
      const cache = cacheOf(db);
      for (const id of cache.keys()) if (id < oldest) cache.delete(id);
    },
    snapshot(db, revision) {
      const cache = cacheOf(db);
      const known = cache.get(revision);
      if (known !== undefined) return known;
      const row = db.prepare("SELECT state FROM genui_catalog_revision WHERE id = ?").get(revision) as
        | { state: string }
        | undefined;
      if (row === undefined) throw new Error(`Catalog revision ${revision} is missing.`);
      const result = restoreCatalog({ ...(JSON.parse(row.state) as CatalogState), revision }, env);
      if (!result.ok) throw new Error(`Catalog revision ${revision} does not restore: ${JSON.stringify(result.issues)}`);
      cache.set(revision, result.snapshot);
      return result.snapshot;
    },
    insert(db, snapshot) {
      const head = table.head(db);
      if (snapshot.revision !== head + 1) {
        throw new Error(`Catalog revision ${snapshot.revision} is not built on the head, ${head}.`);
      }
      write(db, snapshot.revision, snapshot.state);
      cacheOf(db).set(snapshot.revision, snapshot);
    },
  };
  return table;
}
