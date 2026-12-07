// The packs the engine ships: the core pack, which cannot be removed or
// replaced, whose ID and aliases are reserved, and which every start brings
// up to its shipped revision without ever failing the start.
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { MIGRATIONS } from "../migrations";
import { applyCatalogChanges, emptyCatalog, restoreCatalog, type CatalogEnvironment } from "./catalog";
import { BUILTIN_PACKS, CORE_PACK, CORE_RENDERERS, GENUI_ENGINE, INTERACTIVE_PACK, INTERACTIVE_RENDERERS } from "./engine";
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
const interactive = BUILTIN_PACKS.find((p) => p.id === "interactive")!;
const env: CatalogEnvironment = {
  engineVersion: GENUI_ENGINE.engineVersion,
  nativeRenderers: new Set([...GENUI_ENGINE.nativeRenderers, "other.thing", "other.metrics", "asks.button"]),
};
const options = { env, builtins: BUILTIN_PACKS };
const installed = () => {
  const result = applyCatalogChanges(emptyCatalog(), [{ op: "install", pack: core }], { expectedRevision: 0, ...options });
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  return result.snapshot;
};
const other = (alias: string) => pack("other", [component("other/thing@1", { alias, implementation: { kind: "native", implementationId: "other.thing", rendererKey: "other.thing", version: "1.0.0" } })]);

describe("the core pack", () => {
  it("ships card, stack, text and table with native renderers the engine compiles in, Table's alternate included", () => {
    const snapshot = installed();
    expect([...snapshot.contracts.values()].map((c) => [c.id, c.alias, c.available])).toEqual([
      ["core/card@1", "CoreCardV1", true],
      ["core/stack@1", "CoreStackV1", true],
      ["core/text@1", "CoreTextV1", true],
      ["core/table@1", "CoreTableV1", true],
    ]);
    expect([...CORE_RENDERERS]).toEqual(["core.card", "core.stack", "core.text", "core.table", "core.table-stacked"]);
  });

  it("declares the style leaves each view draws (fence/look.ts), with the interactive pack's", () => {
    const style = [...CORE_PACK.components!, ...INTERACTIVE_PACK.components!].map((c) => [c.id, c.style ?? []]);
    expect(style).toEqual([
      ["core/card@1", ["density", "radius", "surface", "border"]],
      ["core/stack@1", ["density"]],
      ["core/text@1", []],
      ["core/table@1", []],
      ["interactive/slider@1", ["density", "border", "accent"]],
      ["interactive/metric@1", []],
      ["interactive/button@1", ["radius", "border"]],
    ]);
    expect(CORE_PACK).toMatchObject({ version: "1.2.0", revision: 3 });
  });

  it("is on by default", () => {
    expect(DEFAULT_LIBRARIES).toContain("core");
    // A resolved view with no choice anywhere holds the path's default.
    const active = resolveActiveSet(installed(), selectionFromValues({ [LIBRARIES_PATH]: DEFAULT_LIBRARIES }));
    expect(active.entries.get("core/card@1")!.status).toBe("callable");
  });

  it("stays installed but off under an explicit libraries list that leaves it out", () => {
    const active = resolveActiveSet(installed(), selectionFromValues({ [LIBRARIES_PATH]: [] }));
    expect([...active.entries.values()].map((e) => e.status)).toEqual(["pack-off", "pack-off", "pack-off", "pack-off"]);
  });
});

describe("the interactive pack", () => {
  const both = () => {
    const result = applyCatalogChanges(emptyCatalog(), [{ op: "install", pack: core }, { op: "install", pack: interactive }], { expectedRevision: 0, ...options });
    if (!result.ok) throw new Error(JSON.stringify(result.issues));
    return result.snapshot;
  };

  it("ships a slider, a metric and a button, the slider's value bound to state, the button's answer declared, on engine 1.2.0", () => {
    expect(interactive).toMatchObject({ id: "interactive", name: "Interactive", owner: "GenUI Next", version: "1.2.0", revision: 3, minEngineVersion: "1.2.0" });
    const snapshot = both();
    expect([...snapshot.contracts.values()].filter((c) => c.id.startsWith("interactive/")).map((c) => [c.id, c.alias, c.available])).toEqual([
      ["interactive/slider@1", "InteractiveSliderV1", true],
      ["interactive/metric@1", "InteractiveMetricV1", true],
      ["interactive/button@1", "InteractiveButtonV1", true],
    ]);
    const [slider, metric, button] = interactive.components!;
    expect(slider!.props.map((p) => [p.name, (p.type as { type: string }).type, p.optional])).toEqual([
      ["label", "string", false],
      ["value", "number", false],
      ["min", "number", false],
      ["max", "number", false],
      ["step", "number", true],
    ]);
    expect(slider!.stateBindings).toEqual(["value"]);
    expect(metric!.props.map((p) => [p.name, (p.type as { type: string }).type, p.optional])).toEqual([
      ["label", "string", false],
      ["value", "number", false],
      ["unit", "string", true],
    ]);
    expect(metric!.stateBindings ?? []).toEqual([]);
    expect(button!.props.map((p) => [p.name, p.type, p.optional])).toEqual([
      ["label", { type: "string", maxLength: 80 }, false],
      ["answer", { type: "string", maxLength: 500 }, true],
    ]);
    expect(button!.actions).toEqual([{ name: "answer", payload: [{ name: "text", type: { type: "string", maxLength: 500 }, optional: false }] }]);
    expect(button!.stateBindings ?? []).toEqual([]);
    expect([...INTERACTIVE_RENDERERS]).toEqual(["interactive.slider", "interactive.metric", "interactive.button"]);
    expect([...GENUI_ENGINE.nativeRenderers].sort()).toEqual([...CORE_RENDERERS, ...INTERACTIVE_RENDERERS].sort());
    expect(GENUI_ENGINE.engineVersion).toBe("1.2.0");
    expect(core.minEngineVersion).toBe("1.0.0");
  });

  it("is on by default beside core, and installed but off under an explicit list that names only core", () => {
    expect(DEFAULT_LIBRARIES).toEqual(["core", "interactive"]);
    const on = resolveActiveSet(both(), selectionFromValues({ [LIBRARIES_PATH]: DEFAULT_LIBRARIES }));
    expect(on.entries.get("interactive/slider@1")!.status).toBe("callable");
    expect(on.entries.get("interactive/metric@1")!.status).toBe("callable");
    const coreOnly = resolveActiveSet(both(), selectionFromValues({ [LIBRARIES_PATH]: ["core"] }));
    expect(coreOnly.entries.get("core/card@1")!.status).toBe("callable");
    expect(coreOnly.entries.get("interactive/slider@1")!.status).toBe("pack-off");
  });
});

describe("the engine a pack needs", () => {
  const bound = (minEngineVersion: string) =>
    pack("other", [component("other/thing@1", { props: [{ name: "level", type: { type: "number" }, optional: false }], examples: [{ title: "One", props: { level: 1 } }], stateBindings: ["level"], implementation: { kind: "native", implementationId: "other.thing", rendererKey: "other.thing", version: "1.0.0" } })], { minEngineVersion });

  it("is 1.1.0 at least for a pack that binds state: an install asking for less is refused", () => {
    const refused = applyCatalogChanges(installed(), [{ op: "install", pack: bound("1.0.0") }], { expectedRevision: 1, ...options });
    expect(refused).toMatchObject({ ok: false, issues: [{ code: "engine-too-old", packId: "other", message: expect.stringContaining("binds state") }] });
    expect(applyCatalogChanges(installed(), [{ op: "install", pack: bound("1.1.0") }], { expectedRevision: 1, ...options }).ok).toBe(true);
    // The same rule against an older engine: a pack that binds state needs 1.1.0 whatever it asks for.
    const old = { ...options, env: { ...env, engineVersion: "1.0.0" } };
    expect(applyCatalogChanges(emptyCatalog(), [{ op: "install", pack: bound("1.0.0") }], { expectedRevision: 0, ...old }).ok).toBe(false);
  });

  const acting = (minEngineVersion: string) =>
    pack("asks", [component("asks/button@1", { actions: [{ name: "answer", payload: [{ name: "text", type: { type: "string", maxLength: 500 }, optional: false }] }] })], { minEngineVersion });

  it("is 1.2.0 at least for a pack that declares actions: an install asking for less is refused", () => {
    const refused = applyCatalogChanges(installed(), [{ op: "install", pack: acting("1.1.0") }], { expectedRevision: 1, ...options });
    expect(refused).toMatchObject({ ok: false, issues: [{ code: "engine-too-old", packId: "asks", message: expect.stringContaining("declares actions") }] });
    expect(applyCatalogChanges(installed(), [{ op: "install", pack: acting("1.2.0") }], { expectedRevision: 1, ...options }).ok).toBe(true);
  });

  it("asks for the newest capability a pack uses when it both binds state and declares actions", () => {
    const thing = bound("1.1.0").components![0]!;
    const both = pack("other", [{ ...thing, actions: acting("1.2.0").components![0]!.actions }], { minEngineVersion: "1.1.0" });
    const refused = applyCatalogChanges(installed(), [{ op: "install", pack: both }], { expectedRevision: 1, ...options });
    expect(refused).toMatchObject({ ok: false, issues: [{ code: "engine-too-old", message: expect.stringContaining("declares actions, which needs engine 1.2.0") }] });
    expect(applyCatalogChanges(installed(), [{ op: "install", pack: { ...both, minEngineVersion: "1.2.0" } }], { expectedRevision: 1, ...options }).ok).toBe(true);
  });

  it("leaves a pack installed before the rule in the catalog, unavailable, when it declares actions and asks for less", () => {
    const result = applyCatalogChanges(installed(), [{ op: "install", pack: acting("1.2.0") }], { expectedRevision: 1, ...options });
    if (!result.ok) throw new Error(JSON.stringify(result.issues));
    const state = JSON.parse(JSON.stringify(result.snapshot.state)) as { packs: Array<{ id: string; minEngineVersion: string }> };
    state.packs.find((p) => p.id === "asks")!.minEngineVersion = "1.0.0";
    const restored = restoreCatalog(state, env);
    expect(restored.ok).toBe(true);
    expect(restored.snapshot.packs.has("asks")).toBe(true);
    expect(restored.snapshot.unavailablePacks.get("asks")).toMatch(/declares actions/);
    expect(restored.snapshot.contracts.get("asks/button@1")!.available).toBe(false);
  });

  it("leaves a pack installed before the rule in the catalog, unavailable, when it binds state and asks for less", () => {
    const result = applyCatalogChanges(installed(), [{ op: "install", pack: bound("1.1.0") }], { expectedRevision: 1, ...options });
    if (!result.ok) throw new Error(JSON.stringify(result.issues));
    const state = JSON.parse(JSON.stringify(result.snapshot.state)) as { packs: Array<{ id: string; minEngineVersion: string }> };
    state.packs.find((p) => p.id === "other")!.minEngineVersion = "1.0.0";
    const restored = restoreCatalog(state, env);
    expect(restored.ok).toBe(true);
    expect(restored.snapshot.packs.has("other")).toBe(true);
    expect(restored.snapshot.unavailablePacks.get("other")).toMatch(/binds state/);
    expect(restored.snapshot.contracts.get("other/thing@1")!.available).toBe(false);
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
    expect(packIds(db)).toEqual([["core", core.revision], ["interactive", interactive.revision]]);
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
    expect(packIds(db, good)).toEqual([["core", core.revision], ["interactive", interactive.revision]]);
  });
});
