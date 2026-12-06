// The packs the engine ships: the core pack, which cannot be removed or
// replaced, whose ID and aliases are reserved, and which every start brings
// up to its shipped revision without ever failing the start.
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { MIGRATIONS } from "../migrations";
import { applyCatalogChanges, emptyCatalog, type CatalogEnvironment } from "./catalog";
import { BUILTIN_PACKS, GENUI_ENGINE } from "./engine";
import { resolveActiveSet } from "./active-set";
import { DEFAULT_LIBRARIES, LIBRARIES_PATH } from "./paths";
import { selectionFromValues } from "./selection";
import { createCatalogTable } from "./persist";
import type { PackInput } from "./schema";
import { component, pack } from "./test-fixtures";

const opened: Database.Database[] = [];
afterEach(() => opened.splice(0).forEach((db) => db.close()));
function database(): Database.Database {
  const db = new Database(":memory:");
  opened.push(db);
  for (const statement of MIGRATIONS) db.exec(statement);
  return db;
}

const core = BUILTIN_PACKS.find((p) => p.id === "core")!;
const env: CatalogEnvironment = {
  engineVersion: GENUI_ENGINE.engineVersion,
  nativeRenderers: new Set([...GENUI_ENGINE.nativeRenderers, "other.thing", "other.metrics"]),
};
const options = { env, builtins: BUILTIN_PACKS };
const installed = () => {
  const result = applyCatalogChanges(emptyCatalog(), [{ op: "install", pack: core }], { expectedRevision: 0, ...options });
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  return result.snapshot;
};
const other = (alias: string) => pack("other", [component("other/thing@1", { alias, implementation: { kind: "native", implementationId: "other.thing", rendererKey: "other.thing", version: "1.0.0" } })]);

describe("the core pack", () => {
  it("ships card, stack and text with native renderers the engine compiles in", () => {
    const snapshot = installed();
    expect([...snapshot.contracts.values()].map((c) => [c.id, c.alias, c.available])).toEqual([
      ["core/card@1", "CoreCardV1", true],
      ["core/stack@1", "CoreStackV1", true],
      ["core/text@1", "CoreTextV1", true],
    ]);
    expect([...GENUI_ENGINE.nativeRenderers].sort()).toEqual(["core.card", "core.stack", "core.text"]);
  });

  it("is on by default", () => {
    expect(DEFAULT_LIBRARIES).toEqual(["core"]);
    // A resolved view with no choice anywhere holds the path's default.
    const active = resolveActiveSet(installed(), selectionFromValues({ [LIBRARIES_PATH]: DEFAULT_LIBRARIES }));
    expect(active.entries.get("core/card@1")!.status).toBe("callable");
  });

  it("stays installed but off under an explicit libraries list that leaves it out", () => {
    const active = resolveActiveSet(installed(), selectionFromValues({ [LIBRARIES_PATH]: [] }));
    expect([...active.entries.values()].map((e) => e.status)).toEqual(["pack-off", "pack-off", "pack-off"]);
  });
});

describe("built-in packs in catalog changes", () => {
  it("cannot be removed", () => {
    const result = applyCatalogChanges(installed(), [{ op: "remove", packId: "core" }], { expectedRevision: 1, ...options });
    expect(result).toMatchObject({ ok: false, issues: [{ code: "builtin-pack", packId: "core" }] });
  });

  it("cannot be replaced, even by a higher revision", () => {
    const replaced = { ...core, revision: 2, name: "Not core" };
    const result = applyCatalogChanges(installed(), [{ op: "install", pack: replaced }], { expectedRevision: 1, ...options });
    expect(result).toMatchObject({ ok: false, issues: [{ code: "builtin-pack", packId: "core" }] });
  });

  it("accept the engine's own built-in again, as a no-op", () => {
    const snapshot = installed();
    const result = applyCatalogChanges(snapshot, [{ op: "install", pack: core }], { expectedRevision: 1, ...options });
    expect(result).toMatchObject({ ok: true, changed: false });
  });

  it("reserve the aliases they ship", () => {
    const result = applyCatalogChanges(installed(), [{ op: "install", pack: other("CoreTextV1") }], { expectedRevision: 1, ...options });
    expect(result).toMatchObject({ ok: false, issues: [{ code: "reserved-alias", packId: "other" }] });
  });

  it("reserve their aliases even before the built-in is installed", () => {
    const result = applyCatalogChanges(emptyCatalog(), [{ op: "install", pack: other("CoreCardV1") }], { expectedRevision: 0, ...options });
    expect(result).toMatchObject({ ok: false, issues: [{ code: "reserved-alias" }] });
  });

  it("leave other names that start with Core alone", () => {
    const result = applyCatalogChanges(installed(), [{ op: "install", pack: other("CoreMetricsV1") }], { expectedRevision: 1, ...options });
    expect(result).toMatchObject({ ok: true, changed: true });
  });

  it("are ordinary packs when the caller names no built-ins", () => {
    const result = applyCatalogChanges(installed(), [{ op: "remove", packId: "core" }], { expectedRevision: 1, env });
    expect(result).toMatchObject({ ok: true, changed: true });
  });
});

describe("prepare on every start", () => {
  const table = (builtins: readonly PackInput[] = BUILTIN_PACKS) => createCatalogTable({ env, builtins });
  const packIds = (db: Database.Database, t = table()) => [...t.snapshot(db, t.head(db)).packs.values()].map((p) => [p.id, p.revision]);

  it("installs a built-in that is missing from an existing head, in a new revision", () => {
    const db = database();
    table([]).prepare(db);
    expect(packIds(db)).toEqual([]);
    const t = table();
    t.prepare(db);
    expect(t.head(db)).toBe(2);
    expect(packIds(db)).toEqual([["core", 1]]);
    t.prepare(db);
    expect(t.head(db)).toBe(2);
  });

  it("updates an older installed revision of a built-in and leaves a newer one alone", () => {
    const db = database();
    const older = { ...core, revision: 1 };
    const newer = { ...core, revision: 2, version: "1.1.0" };
    table([older]).prepare(db);
    table([newer]).prepare(db);
    expect(packIds(db, table([newer]))).toEqual([["core", 2]]);
    const t = table([older]);
    t.prepare(db);
    expect(t.head(db)).toBe(2);
    expect(packIds(db, t)).toEqual([["core", 2]]);
  });

  it("never throws for a broken built-in: it keeps the head and records the issues", () => {
    const db = database();
    const broken = { ...core, components: [{ ...core.components![0]!, alias: "not an alias" }] };
    const t = table([broken]);
    expect(() => t.prepare(db)).not.toThrow();
    expect(t.head(db)).toBe(1);
    expect(t.snapshot(db, 1).packs.size).toBe(0);
    expect(t.builtinIssues(db)).toEqual([expect.objectContaining({ code: "invalid-pack" })]);
    // A later start with a good built-in clears them.
    const good = table();
    good.prepare(db);
    expect(good.builtinIssues(db)).toEqual([]);
    expect(packIds(db, good)).toEqual([["core", 1]]);
  });
});
