import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { backgroundCopy } from "../background/legacy-copy";
import { appearancePaths } from "../appearance/paths";
import { createAppearanceStore } from "../appearance/store";
import { MIGRATIONS } from "../migrations";
import { applyCatalogChanges, type CatalogEnvironment } from "./catalog";
import { createCatalogTable, engineRecord } from "./persist";
import { envFor, threePackFixture } from "./test-fixtures";

const opened: Database.Database[] = [];
afterEach(() => opened.splice(0).forEach((db) => db.close()));

function database(): Database.Database {
  const db = new Database(":memory:");
  opened.push(db);
  for (const statement of MIGRATIONS) db.exec(statement);
  return db;
}

const fixture = threePackFixture();
const env = envFor(fixture);
/** The same engine without the Table renderer, as a later build might ship it. */
const withoutTable: CatalogEnvironment = {
  ...env,
  nativeRenderers: new Set([...env.nativeRenderers].filter((key) => key !== "core.table")),
};
const rows = (db: Database.Database) =>
  (db.prepare("SELECT id, engine FROM genui_catalog_revision ORDER BY id").all() as Array<{ id: number; engine: string }>).map(
    (row) => [row.id, JSON.parse(row.engine)],
  );

describe("the catalog table", () => {
  it("starts with revision 1 holding the built-in packs, recorded under the running engine, once", () => {
    const db = database();
    const table = createCatalogTable({ env, builtins: fixture });
    table.prepare(db);
    table.prepare(db);
    expect(rows(db)).toEqual([[1, engineRecord(env)]]);
    expect(table.head(db)).toBe(1);
    const snapshot = table.snapshot(db, 1);
    expect(snapshot.revision).toBe(1);
    expect(snapshot.contracts.size).toBe(100);
    expect(table.snapshot(db, 1)).toBe(snapshot);
  });

  it("keeps each database's revisions apart when one table serves several, as the server's shared table does across reloads", () => {
    const table = createCatalogTable({ env, builtins: fixture });
    const first = database();
    const second = database();
    table.prepare(first);
    table.prepare(second);
    const without = (db: Database.Database, packId: string) => {
      const result = applyCatalogChanges(table.snapshot(db, 1), [{ op: "remove", packId }], { expectedRevision: 1, env });
      if (!result.ok) throw new Error(JSON.stringify(result.issues));
      table.insert(db, result.snapshot);
    };
    without(first, "custom");
    without(second, "reports");
    expect([...table.snapshot(first, 2).packs.keys()].sort()).toEqual(["core", "reports"]);
    expect([...table.snapshot(second, 2).packs.keys()].sort()).toEqual(["core", "custom"]);
    // A fresh table reads the same rows: the cache never answers for another database.
    const fresh = createCatalogTable({ env, builtins: fixture });
    expect([...fresh.snapshot(first, 2).packs.keys()].sort()).toEqual(["core", "reports"]);
  });

  it("starts empty with no built-in packs", () => {
    const db = database();
    const table = createCatalogTable({ env, builtins: [] });
    table.prepare(db);
    expect(table.snapshot(db, 1)).toMatchObject({ revision: 1 });
    expect(table.snapshot(db, 1).packs.size).toBe(0);
  });

  it("commits a new revision, same packs, when the engine changed; one number means one active set", () => {
    const db = database();
    createCatalogTable({ env, builtins: fixture }).prepare(db);
    const before = createCatalogTable({ env, builtins: fixture }).snapshot(db, 1);
    expect(before.contracts.get("core/table@1")!.available).toBe(true);

    const later = createCatalogTable({ env: withoutTable, builtins: fixture });
    later.prepare(db);
    expect(rows(db)).toEqual([
      [1, engineRecord(env)],
      [2, engineRecord(withoutTable)],
    ]);
    const after = later.snapshot(db, 2);
    expect(after.revision).toBe(2);
    expect([...after.packs.keys()]).toEqual([...before.packs.keys()]);
    expect(after.contracts.get("core/table@1")!.available).toBe(false);
    // The same engine again: nothing new.
    later.prepare(db);
    expect(later.head(db)).toBe(2);
  });

  it("collects revisions below the oldest one named, never the head", () => {
    const db = database();
    const table = createCatalogTable({ env, builtins: [] });
    table.prepare(db);
    createCatalogTable({ env: withoutTable, builtins: [] }).prepare(db);
    createCatalogTable({ env, builtins: [] }).prepare(db);
    table.collect(db, 2);
    expect(rows(db).map(([id]) => id)).toEqual([2, 3]);
    table.collect(db, 9);
    expect(rows(db).map(([id]) => id)).toEqual([3]);
  });

  it("refuses to insert a revision not built on the head", () => {
    const db = database();
    const table = createCatalogTable({ env, builtins: fixture });
    table.prepare(db);
    expect(() => table.insert(db, table.snapshot(db, 1))).toThrow(/not built on the head/);
  });

  it("makes the appearance store rebase when a start finds another engine", () => {
    const db = database();
    const open = (catalogEnv: CatalogEnvironment) =>
      createAppearanceStore(db, {
        paths: appearancePaths,
        copy: backgroundCopy,
        catalog: createCatalogTable({ env: catalogEnv, builtins: fixture }),
      });
    open(env).start();
    expect(open(env).read()).toMatchObject({ revision: 1, catalogRev: 1 });
    open(env).start();
    expect(open(env).read()).toMatchObject({ revision: 1, catalogRev: 1 });
    open(withoutTable).start();
    expect(open(withoutTable).read()).toMatchObject({ revision: 2, catalogRev: 2 });
  });
});
