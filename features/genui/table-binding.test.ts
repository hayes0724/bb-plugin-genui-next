// Table's two implementations, swapped without changing its contract: the
// shipped Core through the real catalog and resolver (no CLI), and a
// personal binding through theme switches on the real store.
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { appearanceFamilies, appearancePaths } from "../appearance/paths";
import { createAppearanceStore, type AppearanceStore } from "../appearance/store";
import { backgroundCopy } from "../background/legacy-copy";
import { MIGRATIONS } from "../migrations";
import { projectActiveSet } from "./active-answer";
import { diffActiveSets, resolveActiveSet } from "./active-set";
import { applyCatalogChanges, emptyCatalog } from "./catalog";
import { BUILTIN_PACKS, CORE_PACK, GENUI_ENGINE } from "./engine";
import { bindingPath, DEFAULT_LIBRARIES, LIBRARIES_PATH } from "./paths";
import { createCatalogTable } from "./persist";
import { selectionFromValues } from "./selection";
import { createGenuiService, type GenuiService } from "./service";

const TABLE = "core/table@1";
const BOUND = { [bindingPath(TABLE)]: "core.table-stacked" };

function shippedCatalog() {
  const result = applyCatalogChanges(
    emptyCatalog(),
    BUILTIN_PACKS.map((pack) => ({ op: "install" as const, pack })),
    { expectedRevision: 0, env: GENUI_ENGINE },
  );
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  return result.snapshot;
}

const resolve = (values: Record<string, unknown> = {}) =>
  resolveActiveSet(shippedCatalog(), selectionFromValues({ [LIBRARIES_PATH]: [...DEFAULT_LIBRARIES], ...values }));

describe("Table in the shipped Core", () => {
  it("is core/table@1 with a canonical view and an alternate Core declares, both served by this engine", () => {
    const entry = shippedCatalog().contracts.get(TABLE)!;
    expect(entry.alias).toBe("CoreTableV1");
    expect(entry.packId).toBe("core");
    expect(entry.implementations.map((i) => [i.implementationId, i.rendererKey, i.available])).toEqual([
      ["core.table", "core.table", true],
      ["core.table-stacked", "core.table-stacked", true],
    ]);
    expect(CORE_PACK).toMatchObject({ revision: 2, version: "1.1.0" });
  });

  it("swaps implementation and nothing else when bound to the alternate", () => {
    const before = resolve();
    const after = resolve(BOUND);
    expect(after.callable).toEqual(before.callable);
    const counts = (set: typeof before) => [set.counts.installed, set.counts.callable, [...set.counts.byPack]];
    expect(counts(after)).toEqual(counts(before));
    expect([...after.aliases]).toEqual([...before.aliases]);
    expect(before.entries.get(TABLE)!.implementation.implementationId).toBe("core.table");
    expect(after.entries.get(TABLE)!.implementation.implementationId).toBe("core.table-stacked");
    expect(after.issues).toEqual([]);
    expect(diffActiveSets(before, after)).toEqual({ gained: [], lost: [], broken: [], rebound: [TABLE] });
    expect(diffActiveSets(after, before)).toEqual({ gained: [], lost: [], broken: [], rebound: [TABLE] });
  });

  it("projects the same alias and signature, with only Table's renderer key changed", () => {
    const project = (values: Record<string, unknown>) => {
      const catalog = shippedCatalog();
      const resolved = { [LIBRARIES_PATH]: [...DEFAULT_LIBRARIES], ...values };
      return projectActiveSet(
        { appearance: { epoch: "e", seq: 1, catalogRev: catalog.revision, values: resolved }, catalog, active: resolveActiveSet(catalog, selectionFromValues(resolved)) },
        [],
      );
    };
    const before = project({});
    const after = project(BOUND);
    expect(after.callable.length).toBe(before.callable.length);
    expect(after.unavailable).toEqual(before.unavailable);
    const strip = (entries: typeof before.callable) => entries.map(({ rendererKey: _, ...rest }) => rest);
    expect(strip(after.callable)).toEqual(strip(before.callable));
    const keys = (entries: typeof before.callable) => Object.fromEntries(entries.map((e) => [e.id, e.rendererKey]));
    expect(keys(after.callable)).toEqual({ ...keys(before.callable), [TABLE]: "core.table-stacked" });
    expect(keys(before.callable)[TABLE]).toBe("core.table");
  });
});

// --- A personal binding through theme switches (real store). ---------------

const opened: Database.Database[] = [];
afterEach(() => opened.splice(0).forEach((db) => db.close()));

function open(): { store: AppearanceStore; genui: GenuiService } {
  const db = new Database(":memory:");
  opened.push(db);
  for (const statement of MIGRATIONS) db.exec(statement);
  const table = createCatalogTable({ env: GENUI_ENGINE, builtins: BUILTIN_PACKS });
  const store = createAppearanceStore(db, { paths: appearancePaths, families: appearanceFamilies, copy: backgroundCopy, catalog: table });
  store.start();
  return { store, genui: createGenuiService(db, store, table, { publish: () => {} }) };
}

/** Activates the theme `identity` with its suggestion `preset`. */
function switchTo(store: AppearanceStore, identity: string, preset: Record<string, unknown>) {
  const claim = store.claim(identity);
  expect(store.publishPreset({ ...claim, activation: { identity }, preset })).toMatchObject({ ok: true });
}

function bind(genui: GenuiService, set: Record<string, unknown>, inherit: string[] = []) {
  const { appearance } = genui.read();
  const change = { expected: { epoch: appearance.epoch, revision: appearance.revision }, set, inherit };
  const shown = genui.preview(change);
  if (!shown.ok || !("preview" in shown)) throw new Error(JSON.stringify(shown));
  expect(genui.write({ ...change, preview: shown.preview })).toMatchObject({ ok: true });
}

const served = (genui: GenuiService) => genui.read().active.entries.get(TABLE)!.implementation.implementationId;
const based = (genui: GenuiService) => genui.read().appearance.layers.base[bindingPath(TABLE)];

// Theme A suggests nothing for Table; theme B suggests the alternate, which
// only B can be the source of.
const A = ["theme:a", {}] as const;
const B = ["theme:b", { [bindingPath(TABLE)]: "core.table-stacked" }] as const;

describe("a personal Table binding across theme switches", () => {
  it("keeps the alternate through A → B → A", () => {
    const { store, genui } = open();
    bind(genui, BOUND);
    for (const [identity, preset] of [A, B, A]) {
      switchTo(store, identity, preset);
      expect(served(genui), identity).toBe("core.table-stacked");
      expect(based(genui), identity).toBe("core.table-stacked");
    }
  });

  it("keeps an explicit canonical choice over B's suggestion, and gives B's back on inherit", () => {
    const { store, genui } = open();
    switchTo(store, ...B);
    expect(served(genui)).toBe("core.table-stacked");
    bind(genui, { [bindingPath(TABLE)]: "core.table" });
    for (const [identity, preset] of [A, B, A, B]) {
      switchTo(store, identity, preset);
      expect(served(genui), identity).toBe("core.table");
      expect(based(genui), identity).toBe("core.table");
    }
    bind(genui, {}, [bindingPath(TABLE)]);
    expect(based(genui)).toBeUndefined();
    expect(served(genui)).toBe("core.table-stacked");
    switchTo(store, ...A);
    expect(served(genui)).toBe("core.table");
  });
});
