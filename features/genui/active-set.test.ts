import { describe, expect, it } from "vitest";
import {
  DEFAULT_SELECTION,
  diffActiveSets,
  resolveActiveSet,
  selectionSchema,
  type ActiveSet,
  type Selection,
} from "./active-set";
import {
  applyCatalogChanges,
  emptyCatalog,
  restoreCatalog,
  type CatalogChange,
  type CatalogEnvironment,
  type CatalogSnapshot,
} from "./catalog";
import { STYLE_DEFAULTS, type PackInput } from "./schema";
import { component, envFor, pack, threePackFixture } from "./test-fixtures";

const install = (p: PackInput): CatalogChange => ({ op: "install", pack: p });

function catalogOf(packs: PackInput[], env: CatalogEnvironment = envFor(packs)): CatalogSnapshot {
  const result = applyCatalogChanges(emptyCatalog(), packs.map(install), { expectedRevision: 0, env });
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  return result.snapshot;
}

const fixture = threePackFixture();
const fixtureEnv = envFor(fixture);
const catalog = catalogOf(fixture, fixtureEnv);
const idsOf = (packId: string) => fixture.find((p) => p.id === packId)!.components!.map((c) => c.id);

/** The last ten stable IDs of Reports and of Custom, in fixture order, turned off. */
const tenOff: Selection = {
  ...DEFAULT_SELECTION,
  components: Object.fromEntries([...idsOf("reports").slice(-10), ...idsOf("custom").slice(-10)].map((id) => [id, false])),
};
const expected80 = [...idsOf("core"), ...idsOf("reports").slice(0, 25), ...idsOf("custom").slice(0, 15)];

function assert100And80(set: ActiveSet) {
  expect(set.counts.installed).toBe(100);
  expect(set.counts.callable).toBe(80);
  expect(new Set(set.callable)).toEqual(new Set(expected80));
  expect(set.callable).toHaveLength(80);
  expect(Object.fromEntries(set.counts.byPack)).toEqual({
    core: { installed: 40, callable: 40 },
    reports: { installed: 35, callable: 25 },
    custom: { installed: 25, callable: 15 },
  });
}

/** Saves the catalog and the selection as JSON, as storage would, and reads them back. */
function roundTrip(snapshot: CatalogSnapshot, selection: Selection, env = fixtureEnv) {
  const saved = JSON.parse(JSON.stringify({ catalog: snapshot.state, selection }));
  const restored = restoreCatalog(saved.catalog, env);
  if (!restored.ok) throw new Error(JSON.stringify(restored.issues));
  return { catalog: restored.snapshot, selection: selectionSchema.parse(saved.selection) };
}

describe("the three-pack fixture", () => {
  it("resolves exactly 100 installed and 80 callable with the last ten of Reports and Custom off", () => {
    const set = resolveActiveSet(catalog, tenOff);
    assert100And80(set);
    expect(set.catalogRevision).toBe(catalog.revision);
    expect(set.entries.get("custom/view-24@1")).toMatchObject({ callable: false, status: "component-off" });
    expect(set.entries.get("custom/status-card@1")).toMatchObject({ callable: true, status: "callable" });
    expect(set.aliases.get("Table")).toBe("core/table@1");
    expect(set.aliases.has(set.entries.get("reports/view-34@1")!.alias)).toBe(false);
  });

  it("keeps the same 100 and 80 after the catalog and the selection go through JSON", () => {
    const back = roundTrip(catalog, tenOff);
    assert100And80(resolveActiveSet(back.catalog, back.selection));
    expect(back.selection).toEqual(tenOff);
  });

  it("swaps the Table binding without changing its identity, alias, membership or counts", () => {
    const swapped: Selection = { ...tenOff, bindings: { "core/table@1": "reports.table" } };
    const before = resolveActiveSet(catalog, tenOff);
    const after = resolveActiveSet(catalog, swapped);
    assert100And80(after);
    expect(after.callable).toEqual(before.callable);
    expect(before.entries.get("core/table@1")!.implementation).toMatchObject({ implementationId: "core.table", canonical: true });
    expect(after.entries.get("core/table@1")).toMatchObject({
      id: "core/table@1",
      alias: "Table",
      callable: true,
      implementation: { implementationId: "reports.table", rendererKey: "reports.table", canonical: false },
    });
    expect(diffActiveSets(before, after)).toEqual({ gained: [], lost: [], broken: [], rebound: ["core/table@1"] });

    const back = roundTrip(catalog, swapped);
    const restored = resolveActiveSet(back.catalog, back.selection);
    assert100And80(restored);
    expect(restored.entries.get("core/table@1")!.implementation.implementationId).toBe("reports.table");
  });

  it("calls nothing with an empty pack list, and keeps every choice for later", () => {
    const none: Selection = { ...tenOff, packs: [] };
    const set = resolveActiveSet(catalog, none);
    expect(set.counts).toMatchObject({ installed: 100, callable: 0 });
    expect(set.callable).toEqual([]);
    expect(set.aliases.size).toBe(0);
    expect(set.entries.get("core/card@1")).toMatchObject({ status: "pack-off" });
    // Turning the packs back on restores exactly the earlier choice.
    assert100And80(resolveActiveSet(catalog, { ...none, packs: ["core", "reports", "custom"] }));
  });

  it("keeps a disabled pack's child choices", () => {
    const set = resolveActiveSet(catalog, { ...tenOff, packs: ["core", "custom"] });
    expect(set.counts.callable).toBe(55);
    expect(set.entries.get("reports/view-00@1")).toMatchObject({ status: "pack-off" });
    expect(set.entries.get("reports/view-34@1")).toMatchObject({ status: "pack-off" });
    assert100And80(resolveActiveSet(catalog, { ...tenOff, packs: ["core", "reports", "custom"] }));
  });
});

describe("a later import", () => {
  const extra = pack("extra", [
    component("extra/widget@1", { enabledByDefault: false }),
    component("extra/other@1"),
  ]);
  const edits: Selection = {
    ...tenOff,
    components: { ...tenOff.components, "extra/widget@1": true, "extra/other@1": false },
    bindings: { "extra/widget@1": "extra.widget-alt" },
    style: { shared: {}, components: { "extra/widget@1": { accent: "neutral" } } },
  };

  it("resolves a missing ID while preserving the person's edits", () => {
    const before = resolveActiveSet(catalog, edits);
    assert100And80(before);
    expect(before.issues.filter((i) => i.kind === "pending").map((i) => i.id).sort()).toEqual([
      "extra/other@1",
      "extra/widget@1",
    ]);

    const altBinding = {
      ...extra,
      bindings: [{ contractId: "extra/widget@1", implementationId: "extra.widget-alt", rendererKey: "extra.widget-alt", version: "1.0.0" }],
    };
    const env = envFor([...fixture, altBinding]);
    const imported = applyCatalogChanges(catalog, [install(altBinding)], { expectedRevision: catalog.revision, env });
    if (!imported.ok) throw new Error(JSON.stringify(imported.issues));
    const saved = JSON.stringify(edits);
    const after = resolveActiveSet(imported.snapshot, edits);
    expect(JSON.stringify(edits)).toBe(saved);
    expect(after.counts).toMatchObject({ installed: 102, callable: 81 });
    expect(after.entries.get("extra/widget@1")).toMatchObject({
      callable: true,
      implementation: { implementationId: "extra.widget-alt" },
    });
    expect(after.entries.get("extra/other@1")).toMatchObject({ callable: false, status: "component-off" });
    expect(after.issues.filter((i) => i.kind === "pending")).toEqual([]);
    expect(diffActiveSets(before, after).gained).toEqual(["extra/widget@1"]);
  });
});

describe("dependencies", () => {
  it("leaves a contract uncallable when something it depends on is off, and reports it as broken", () => {
    const before = resolveActiveSet(catalog, tenOff);
    const after = resolveActiveSet(catalog, { ...tenOff, components: { ...tenOff.components, "core/card@1": false } });
    expect(after.entries.get("custom/status-card@1")).toMatchObject({
      callable: false,
      status: "dependency-off",
      reason: expect.stringContaining("core/card@1"),
    });
    expect(diffActiveSets(before, after)).toMatchObject({
      lost: ["core/card@1", "custom/status-card@1"],
      broken: ["custom/status-card@1"],
    });
  });
});

describe("unavailable packs", () => {
  const withoutText: CatalogEnvironment = {
    ...fixtureEnv,
    nativeRenderers: new Set([...fixtureEnv.nativeRenderers].filter((k) => k !== "core.text")),
  };

  it("leaves an unavailable pack's contracts and their dependants uncallable, and keeps the choices", () => {
    const restored = restoreCatalog(JSON.parse(JSON.stringify(catalog.state)), withoutText);
    if (!restored.ok) throw new Error("restore failed");
    const set = resolveActiveSet(restored.snapshot, tenOff);
    expect(set.counts).toMatchObject({ installed: 100, callable: 39 });
    expect(set.entries.get("core/card@1")).toMatchObject({ status: "unavailable", reason: expect.stringContaining("core.text") });
    expect(set.entries.get("custom/status-card@1")).toMatchObject({ status: "unavailable" });
    // The renderer comes back: the same choices give the same 80.
    assert100And80(resolveActiveSet(catalog, tenOff));
  });

  it("falls back to the canonical implementation when the chosen binding is gone or unavailable", () => {
    const chosen: Selection = { ...tenOff, bindings: { "core/table@1": "reports.table", "core/text@1": "nope" } };
    const withoutAlt: CatalogEnvironment = {
      ...fixtureEnv,
      nativeRenderers: new Set([...fixtureEnv.nativeRenderers].filter((k) => k !== "reports.table")),
    };
    const restored = restoreCatalog(JSON.parse(JSON.stringify(catalog.state)), withoutAlt);
    if (!restored.ok) throw new Error("restore failed");
    const set = resolveActiveSet(restored.snapshot, chosen);
    assert100And80(set);
    expect(set.entries.get("core/table@1")!.implementation.implementationId).toBe("core.table");
    expect(set.entries.get("core/text@1")!.implementation.implementationId).toBe("core.text");
    expect(set.issues.filter((i) => i.kind === "binding-fallback").map((i) => [i.id, i.requested])).toEqual([
      ["core/text@1", "nope"],
      ["core/table@1", "reports.table"],
    ]);
  });
});

describe("style", () => {
  const styled = catalogOf([
    pack("ui", [
      component("ui/badge@1", { style: ["density", "accent", "border"] }),
      component("ui/chip@1", { style: ["accent"] }),
      component("ui/plain@1"),
    ]),
  ]);

  it("gives each component its supported leaves: its own value, then the shared one, then the default", () => {
    const set = resolveActiveSet(styled, {
      ...DEFAULT_SELECTION,
      style: { shared: { accent: "neutral", surface: "raised" }, components: { "ui/chip@1": { accent: "primary" } } },
    });
    expect(set.entries.get("ui/badge@1")!.style).toEqual({
      density: STYLE_DEFAULTS.density,
      accent: "neutral",
      border: STYLE_DEFAULTS.border,
    });
    expect(set.entries.get("ui/chip@1")!.style).toEqual({ accent: "primary" });
    expect(set.entries.get("ui/plain@1")!.style).toEqual({});
    expect(set.issues).toEqual([]);
  });

  it("ignores a per-component value for a leaf the component does not support, and records it", () => {
    const set = resolveActiveSet(styled, {
      ...DEFAULT_SELECTION,
      style: { shared: {}, components: { "ui/chip@1": { density: "roomy", accent: "neutral" } } },
    });
    expect(set.entries.get("ui/chip@1")!.style).toEqual({ accent: "neutral" });
    expect(set.issues.map((i) => [i.kind, i.id, "leaf" in i ? i.leaf : undefined])).toEqual([
      ["unsupported-style", "ui/chip@1", "density"],
    ]);
  });

  it("accepts only the spec's five leaves and their values", () => {
    const withStyle = (style: unknown) => selectionSchema.safeParse({ ...DEFAULT_SELECTION, style }).success;
    expect(withStyle({ shared: { density: "roomy", radius: "small", surface: "flat", border: "none", accent: "neutral" }, components: {} })).toBe(true);
    expect(withStyle({ shared: { density: "huge" }, components: {} })).toBe(false);
    expect(withStyle({ shared: { gap: "4px" }, components: {} })).toBe(false);
    expect(withStyle({ shared: {}, components: { "ui/chip@1": { accent: "red" } } })).toBe(false);
    expect(withStyle({ shared: {}, components: { "ui/chip@1": { tone: "calm" } } })).toBe(false);
  });
});

describe("the active set", () => {
  it("is frozen, with read-only lookups", () => {
    const set = resolveActiveSet(catalog, tenOff);
    expect(Object.isFrozen(set)).toBe(true);
    expect(Object.isFrozen(set.callable)).toBe(true);
    expect(Object.isFrozen(set.entries.get("core/card@1"))).toBe(true);
    for (const lookup of [set.entries, set.aliases, set.counts.byPack]) {
      expect((lookup as unknown as { set?: unknown }).set).toBeUndefined();
    }
  });

  it("refuses a malformed selection and accepts the default", () => {
    expect(selectionSchema.safeParse(DEFAULT_SELECTION).success).toBe(true);
    expect(selectionSchema.safeParse({ ...DEFAULT_SELECTION, packs: ["Bad Id"] }).success).toBe(false);
    expect(selectionSchema.safeParse({ ...DEFAULT_SELECTION, components: { "core/card@1": "yes" } }).success).toBe(false);
    expect(selectionSchema.safeParse({ ...DEFAULT_SELECTION, extra: 1 }).success).toBe(false);
  });
});
