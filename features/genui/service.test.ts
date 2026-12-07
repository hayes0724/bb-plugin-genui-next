// The active set persisted through the appearance store: 100 installed / 80
// callable across restarts and a binding swap, the empty list, a later import,
// and the write rules for selections and catalog changes, one interleaving
// each, on a real database.
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { appearanceFamilies, appearancePaths } from "../appearance/paths";
import { createAppearanceStore, type AppearanceStore, type Basis } from "../appearance/store";
import { backgroundCopy } from "../background/legacy-copy";
import { MIGRATIONS } from "../migrations";
import type { CatalogEnvironment } from "./catalog";
import { bindingPath, componentPath, componentStylePath, LIBRARIES_PATH, stylePath } from "./paths";
import { createCatalogTable } from "./persist";
import type { PackInput } from "./schema";
import {
  createGenuiService,
  type CatalogPreview,
  type GenuiService,
  type SelectionChange,
  type SelectionOutcome,
  type SelectionPreview,
} from "./service";
import { component, envFor, pack, threePackFixture } from "./test-fixtures";

const fixture = threePackFixture();
const extra = pack("extra", [component("extra/widget@1", { enabledByDefault: false }), component("extra/other@1")], {
  bindings: [{ contractId: "extra/widget@1", implementationId: "extra.widget-alt", rendererKey: "extra.widget-alt", version: "1.0.0" }],
});
const other = pack("other", [component("other/thing@1")]);
const extraV2 = { ...extra, revision: 2, components: [...extra.components!, component("extra/third@1")] };
const env: CatalogEnvironment = envFor([...fixture, extraV2, other]);
const idsOf = (packId: string) => fixture.find((p) => p.id === packId)!.components!.map((c) => c.id);
const lastTen = [...idsOf("reports").slice(-10), ...idsOf("custom").slice(-10)];
const expected80 = [...idsOf("core"), ...idsOf("reports").slice(0, 25), ...idsOf("custom").slice(0, 15)];
const CARD = "core/card@1";
const STATUS = "custom/status-card@1";

const opened: Database.Database[] = [];
afterEach(() => opened.splice(0).forEach((db) => db.close()));

function database(): Database.Database {
  const db = new Database(":memory:");
  opened.push(db);
  for (const statement of MIGRATIONS) db.exec(statement);
  return db;
}

interface Opened {
  store: AppearanceStore;
  genui: GenuiService;
  /** What the service published, in order. */
  signals: Array<{ seq: number; epoch: string }>;
}

/**
 * One server start over `db`: a fresh store, catalog table and service, as a
 * restart builds them. The table's built-ins seed the catalog, but these
 * fixtures stand in for installed packs, not shipped ones, so the service
 * sees none reserved unless `reserved` is set.
 */
function start(db: Database.Database, builtins: readonly PackInput[] = fixture, reserved = false): Opened {
  const seeded = createCatalogTable({ env, builtins });
  const table = reserved ? seeded : { ...seeded, builtins: [] };
  const store = createAppearanceStore(db, {
    paths: appearancePaths,
    families: appearanceFamilies,
    copy: backgroundCopy,
    catalog: table,
  });
  store.start();
  const signals: Opened["signals"] = [];
  return { store, signals, genui: createGenuiService(db, store, table, { publish: (signal) => void signals.push(signal) }) };
}

const basis = (genui: GenuiService): Basis => {
  const { appearance } = genui.read();
  return { epoch: appearance.epoch, revision: appearance.revision };
};

/** Previews `change` and confirms exactly what was previewed, as the manager does. */
function confirm(genui: GenuiService, change: Omit<SelectionChange, "expected"> & { expected?: Basis }): SelectionOutcome {
  const full = { ...change, expected: change.expected ?? basis(genui) };
  const shown = genui.preview(full);
  if (!shown.ok || !("preview" in shown)) return shown;
  return genui.write({ ...full, preview: shown.preview });
}

/** The preview an outcome carries; fails the test when it carries none. */
function previewOf(outcome: object): SelectionPreview {
  expect(outcome).toHaveProperty("preview");
  return (outcome as { preview: SelectionPreview }).preview;
}
function catalogPreviewOf(outcome: object): CatalogPreview {
  expect(outcome).toHaveProperty("preview");
  return (outcome as { preview: CatalogPreview }).preview;
}

const tenOff = {
  [LIBRARIES_PATH]: ["core", "reports", "custom"],
  ...Object.fromEntries(lastTen.map((id) => [componentPath(id), false])),
};

function assert100And80(genui: GenuiService) {
  const { active } = genui.read();
  expect(active.counts.installed).toBe(100);
  expect(active.counts.callable).toBe(80);
  // The catalog lists packs by ID.
  expect([...active.callable].sort()).toEqual([...expected80].sort());
  expect(Object.fromEntries([...active.counts.byPack].map(([id, c]) => [id, [c.installed, c.callable]]))).toEqual({
    core: [40, 40],
    reports: [35, 25],
    custom: [25, 15],
  });
}

const publish = (store: AppearanceStore, identity: string, preset: Record<string, unknown>) => {
  const claim = store.claim(identity);
  expect(store.publishPreset({ ...claim, activation: { identity }, preset })).toMatchObject({ ok: true });
};

describe("the active set through the appearance store", () => {
  it("keeps 100 installed / 80 callable after a restart and after the Table binding swap", () => {
    const db = database();
    const first = start(db);
    expect(confirm(first.genui, { set: tenOff })).toEqual({ ok: true, changed: true });
    assert100And80(first.genui);

    const second = start(db);
    assert100And80(second.genui);
    const swap = second.genui.preview({ expected: basis(second.genui), set: { [bindingPath("core/table@1")]: "reports.table" } });
    expect(swap).toEqual({ ok: true, preview: { gained: [], lost: [], broken: [], rebound: ["core/table@1"] } });
    expect(confirm(second.genui, { set: { [bindingPath("core/table@1")]: "reports.table" } })).toEqual({ ok: true, changed: true });
    assert100And80(second.genui);

    const third = start(db);
    assert100And80(third.genui);
    const table = third.genui.read().active.entries.get("core/table@1")!;
    expect({ alias: table.alias, implementation: table.implementation.implementationId }).toEqual({
      alias: "Table",
      implementation: "reports.table",
    });
  });

  it("disables everything with an empty libraries list and keeps the choices", () => {
    const db = database();
    const { genui } = start(db);
    confirm(genui, { set: tenOff });
    expect(confirm(genui, { set: { [LIBRARIES_PATH]: [] } })).toEqual({ ok: true, changed: true });
    const { active, appearance } = genui.read();
    expect(active.counts).toMatchObject({ installed: 100, callable: 0 });
    expect(appearance.values[componentPath(lastTen[0]!)]).toBe(false);
    expect(confirm(genui, { set: { [LIBRARIES_PATH]: ["core", "reports", "custom"] } })).toEqual({ ok: true, changed: true });
    assert100And80(genui);
  });

  it("resolves a missing ID when a later import brings it, keeping the person's edits", () => {
    const db = database();
    const { genui } = start(db);
    confirm(genui, { set: tenOff });
    const edits = {
      [LIBRARIES_PATH]: ["core", "reports", "custom", "extra"],
      [componentPath("extra/widget@1")]: true,
      [componentPath("extra/other@1")]: false,
      [bindingPath("extra/widget@1")]: "extra.widget-alt",
      [componentStylePath("extra/widget@1", "accent")]: "neutral",
    };
    expect(confirm(genui, { set: edits })).toEqual({ ok: true, changed: true });
    assert100And80(genui);
    expect(genui.read().active.issues.filter((i) => i.kind === "pending").map((i) => i.id)).toEqual([
      "extra/other@1",
      "extra/widget@1",
    ]);
    const base = genui.read().appearance.layers.base;

    const imported = genui.changeCatalog([{ op: "install", pack: extra }]);
    expect(imported).toEqual({
      ok: true,
      changed: true,
      revision: 2,
      preview: { added: ["extra/other@1", "extra/widget@1"], removed: [], updated: [], packs: [{ id: "extra", from: null, to: 1 }] },
      expected: { extra: null },
    });
    const { active, appearance } = genui.read();
    expect(appearance.catalogRev).toBe(2);
    expect(appearance.layers.base).toEqual(base);
    expect(active.counts).toMatchObject({ installed: 102, callable: 81 });
    const widget = active.entries.get("extra/widget@1")!;
    expect({ callable: widget.callable, implementation: widget.implementation.implementationId, style: widget.style }).toEqual({
      callable: true,
      implementation: "extra.widget-alt",
      style: {},
    });
    expect(active.entries.get("extra/other@1")!.status).toBe("component-off");
    expect(active.issues.filter((i) => i.kind === "pending")).toEqual([]);
  });
});

describe("selection writes", () => {
  it("go to the base under a theme and outrank its suggestion", () => {
    const db = database();
    const { store, genui } = start(db);
    publish(store, "theme:a", { [LIBRARIES_PATH]: ["core"], [componentPath(CARD)]: false, [stylePath("density")]: "roomy" });
    // Under A: only Core, without Card, and roomy.
    expect(genui.read().active.entries.get(CARD)!.status).toBe("component-off");
    expect(confirm(genui, { set: { [componentPath(CARD)]: true } })).toEqual({ ok: true, changed: true });
    const { appearance, active } = genui.read();
    expect(appearance.layers.base).toEqual({ [componentPath(CARD)]: true });
    expect(appearance.layers.edits).toEqual({});
    expect(active.entries.get(CARD)!.callable).toBe(true);
    expect(active.counts.callable).toBe(40);
  });

  it("refuse a toggle that breaks a dependant, naming it, and take both turned off together", () => {
    const db = database();
    const { genui } = start(db);
    confirm(genui, { set: tenOff });
    const outcome = confirm(genui, { set: { [componentPath(CARD)]: false } });
    expect(outcome).toMatchObject({ ok: false, code: "invalid", broken: [STATUS] });
    expect(genui.read().appearance.layers.base[componentPath(CARD)]).toBeUndefined();
    const shown = genui.preview({ expected: basis(genui), set: { [componentPath(CARD)]: false, [componentPath(STATUS)]: false } });
    expect(shown).toEqual({ ok: true, preview: { gained: [], lost: [CARD, STATUS], broken: [], rebound: [] } });
    expect(confirm(genui, { set: { [componentPath(CARD)]: false, [componentPath(STATUS)]: false } })).toEqual({ ok: true, changed: true });
  });

  it("conflict (`preview`) when a concurrent toggle changed the effect, and commit once confirmed again", () => {
    const db = database();
    const { genui } = start(db);
    confirm(genui, { set: tenOff });
    // Window 1 previews dropping Reports: it loses its 25 callable views.
    const window1 = basis(genui);
    const swap = { [LIBRARIES_PATH]: ["core", "custom"] };
    const shown = genui.preview({ expected: window1, set: swap });
    expect(shown).toMatchObject({ ok: true, preview: { lost: idsOf("reports").slice(0, 25).sort() } });
    // Window 2 turns five more Reports views on.
    const fiveMore = Object.fromEntries(idsOf("reports").slice(25, 30).map((id) => [componentPath(id), true]));
    expect(confirm(genui, { set: fiveMore })).toEqual({ ok: true, changed: true });
    // Window 1's confirm would now lose 30: refused with the fresh preview.
    const stale = genui.write({ expected: window1, set: swap, preview: previewOf(shown) });
    expect(stale).toMatchObject({ ok: false, code: "conflict", reason: "preview", preview: { lost: idsOf("reports").slice(0, 30).sort() } });
    expect(genui.read().appearance.layers.base[LIBRARIES_PATH]).toEqual(["core", "reports", "custom"]);
    expect(genui.write({ expected: window1, set: swap, preview: previewOf(stale) })).toEqual({ ok: true, changed: true });
  });

  it("compare a confirmed preview field by field: the order of its fields and entries does not matter", () => {
    const db = database();
    const { genui } = start(db);
    confirm(genui, { set: tenOff });
    const change = { set: { [componentPath(CARD)]: false, [componentPath(STATUS)]: false } };
    const shown = previewOf(genui.preview({ ...change, expected: basis(genui) }));
    expect(shown.lost).toEqual([CARD, STATUS]);
    // As a client might send it back: fields in another order, entries reversed.
    const resent = { rebound: [...shown.rebound], broken: [...shown.broken], lost: [...shown.lost].reverse(), gained: [...shown.gained] };
    expect(genui.write({ ...change, expected: basis(genui), preview: resent })).toEqual({ ok: true, changed: true });
    // A field that differs still conflicts.
    const off = { set: { [componentPath("core/table@1")]: false } };
    const stale = { gained: [], lost: [], broken: [], rebound: [] };
    expect(genui.write({ ...off, expected: basis(genui), preview: stale })).toMatchObject({ ok: false, code: "conflict", reason: "preview" });
  });

  it("do not conflict after an unrelated import", () => {
    const db = database();
    const { genui } = start(db);
    confirm(genui, { set: tenOff });
    const window1 = basis(genui);
    const change = { expected: window1, set: { [componentPath("core/view-05@1")]: false } };
    const shown = genui.preview(change);
    expect(genui.changeCatalog([{ op: "install", pack: extra }])).toMatchObject({ ok: true, changed: true });
    expect(genui.write({ ...change, preview: previewOf(shown) })).toEqual({ ok: true, changed: true });
  });

  it("conflict (`preview`) when a theme switch changed the suggestion the preview was made under", () => {
    const db = database();
    const { store, genui } = start(db);
    publish(store, "theme:a", { [LIBRARIES_PATH]: ["core", "reports"] });
    const window1 = basis(genui);
    const swap = { expected: window1, set: { [LIBRARIES_PATH]: ["core", "custom"] } };
    const shown = genui.preview(swap);
    expect(shown).toMatchObject({ ok: true, preview: { lost: idsOf("reports").sort() } });
    publish(store, "theme:b", { [LIBRARIES_PATH]: ["core"] });
    // Personal-only, so no activation conflict; the preview check catches the changed effect.
    const outcome = genui.write({ ...swap, preview: previewOf(shown) });
    expect(outcome).toMatchObject({ ok: false, code: "conflict", reason: "preview", preview: { lost: [], gained: idsOf("custom").sort() } });
  });

  it("conflict (`preview`) when a refresh of the same theme changed its suggestion", () => {
    const db = database();
    const { store, genui } = start(db);
    publish(store, "theme:a", { [LIBRARIES_PATH]: ["core", "custom"] });
    const change = { expected: basis(genui), set: { [componentPath(CARD)]: false, [componentPath(STATUS)]: false } };
    const shown = genui.preview(change);
    expect(shown).toMatchObject({ ok: true, preview: { lost: [CARD, STATUS] } });
    // The refresh drops Custom from the suggestion, so Status Card is no longer lost by this change.
    publish(store, "theme:a", { [LIBRARIES_PATH]: ["core"] });
    expect(genui.write({ ...change, preview: previewOf(shown) })).toMatchObject({
      ok: false,
      code: "conflict",
      reason: "preview",
      preview: { lost: [CARD] },
    });
  });

  it("commit an unrelated toggle after an import has already broken a dependant", () => {
    const db = database();
    const { genui } = start(db);
    confirm(genui, { set: { [LIBRARIES_PATH]: ["core", "custom"] } });
    // A Core update that ships Card off by default: Status Card's dependency turns off.
    const core = fixture.find((p) => p.id === "core")!;
    const coreV2 = {
      ...core,
      revision: 2,
      components: core.components!.map((c) => (c.id === CARD ? { ...c, enabledByDefault: false } : c)),
    };
    expect(genui.changeCatalog([{ op: "install", pack: coreV2 }])).toMatchObject({ ok: true, changed: true });
    expect(genui.read().active.entries.get(STATUS)!.status).toBe("dependency-off");
    expect(confirm(genui, { set: { [componentPath("core/view-05@1")]: false } })).toEqual({ ok: true, changed: true });
  });

  it("commit an unrelated toggle while a theme publish has already broken a dependant", () => {
    const db = database();
    const { store, genui } = start(db);
    confirm(genui, { set: { [LIBRARIES_PATH]: ["core", "custom"] } });
    // The theme suggests Card off; the base never chose, so Status Card's dependency is off.
    publish(store, "theme:a", { [componentPath(CARD)]: false });
    expect(genui.read().active.entries.get(STATUS)!.status).toBe("dependency-off");
    expect(confirm(genui, { set: { [componentPath("core/view-05@1")]: false } })).toEqual({ ok: true, changed: true });
  });

  it("give a choice back to the theme with a checked inherit, which conflicts when stale", () => {
    const db = database();
    const { store, genui } = start(db);
    publish(store, "theme:a", { [LIBRARIES_PATH]: ["core"], [componentPath(CARD)]: false });
    confirm(genui, { set: { [componentPath(CARD)]: true, [LIBRARIES_PATH]: ["core", "reports"] } });
    const window1 = basis(genui);
    // Window 2 changes its mind about Card.
    confirm(genui, { set: { [componentPath(CARD)]: false } });
    const stale = genui.preview({ expected: window1, inherit: [componentPath(CARD)] });
    expect(stale).toMatchObject({ ok: false, code: "conflict", reason: "leaf" });
    // Clearing the libraries brings the theme's list back.
    expect(confirm(genui, { inherit: [LIBRARIES_PATH] })).toEqual({ ok: true, changed: true });
    expect(genui.read().appearance).toMatchObject({
      values: { [LIBRARIES_PATH]: ["core"] },
      sources: { [LIBRARIES_PATH]: "preset" },
    });
  });

  it("reset every choice in one checked change, and conflict when a choice made after the basis is not listed", () => {
    const db = database();
    const { genui } = start(db);
    confirm(genui, { set: { ...tenOff, [stylePath("density")]: "roomy" } });
    const window1 = basis(genui);
    const listed = Object.keys(genui.read().appearance.layers.base).filter((path) => path !== stylePath("density"));
    const shown = genui.preview({ expected: window1, inherit: listed });
    // Window 2 adds a choice the reset never showed.
    confirm(genui, { set: { [componentPath("core/view-05@1")]: false } });
    const outcome = genui.reset({ expected: window1, paths: listed, preview: previewOf(shown) });
    expect(outcome).toMatchObject({ ok: false, code: "conflict", reason: "leaf", conflicts: [{ path: componentPath("core/view-05@1") }] });
    expect(genui.read().appearance.layers.base[componentPath("core/view-05@1")]).toBe(false);

    const now = basis(genui);
    const all = Object.keys(genui.read().appearance.layers.base).filter((path) => path !== stylePath("density"));
    const fresh = genui.preview({ expected: now, inherit: all });
    expect(genui.reset({ expected: now, paths: all, preview: previewOf(fresh) })).toEqual({ ok: true, changed: true });
    expect(genui.read().appearance.layers.base).toEqual({ [stylePath("density")]: "roomy" });
  });

  it("take only generative-UI paths, and a reset only the selection: style stays and cannot be listed", () => {
    const db = database();
    const { genui } = start(db);
    expect(genui.preview({ expected: basis(genui), set: { "background.glass": 0.5 } })).toMatchObject({
      ok: false,
      code: "invalid",
      issues: [{ path: "background.glass" }],
    });
    const styled = componentStylePath(CARD, "surface");
    confirm(genui, { set: { [componentPath(CARD)]: true, [styled]: "raised", [stylePath("accent")]: "neutral" } });
    const now = basis(genui);
    const fresh = previewOf(genui.preview({ expected: now, inherit: [componentPath(CARD)] }));
    expect(genui.reset({ expected: now, paths: [componentPath(CARD), styled], preview: fresh })).toMatchObject({
      ok: false,
      code: "invalid",
      issues: [{ path: styled }],
    });
    // The selection is Card's choice alone; the style entries are not listed and stay.
    expect(genui.reset({ expected: now, paths: [componentPath(CARD)], preview: fresh })).toEqual({ ok: true, changed: true });
    expect(genui.read().appearance.layers.base).toEqual({ [styled]: "raised", [stylePath("accent")]: "neutral" });
  });

  it("never seed a selection: a fresh install's libraries are the default, so a theme's suggestion applies", () => {
    const db = database();
    const { store, genui } = start(db);
    expect(genui.read().appearance.layers.base).toEqual({});
    publish(store, "theme:a", { [LIBRARIES_PATH]: ["core"] });
    expect(genui.read().active.counts.callable).toBe(40);
  });
});

describe("catalog changes", () => {

  it("let a manager import commit after an unrelated refresh, and conflict when the same pack moved", () => {
    const db = database();
    const { genui } = start(db, [...fixture, extra]);
    const managed = genui.previewCatalog([{ op: "install", pack: other }]);
    expect(managed).toMatchObject({ ok: true, changed: false, preview: { added: ["other/thing@1"], removed: [] } });
    // A background refresh of another pack commits first.
    expect(genui.changeCatalog([{ op: "install", pack: extraV2 }])).toMatchObject({ ok: true, changed: true, revision: 2 });
    expect(genui.changeCatalog([{ op: "install", pack: other }], catalogPreviewOf(managed))).toMatchObject({
      ok: true,
      changed: true,
      revision: 3,
    });

    const update = genui.previewCatalog([{ op: "install", pack: { ...other, revision: 2, components: [] } }]);
    expect(update).toMatchObject({ ok: true, preview: { added: [], removed: ["other/thing@1"] } });
    genui.changeCatalog([{ op: "remove", packId: "other" }]);
    expect(
      genui.changeCatalog([{ op: "install", pack: { ...other, revision: 2, components: [] } }], catalogPreviewOf(update)),
    ).toMatchObject({ ok: false, code: "conflict", reason: "preview", preview: { removed: [] } });
  });

  it("compare a confirmed catalog preview field by field", () => {
    const db = database();
    const { genui } = start(db, [...fixture, extra]);
    const shown = catalogPreviewOf(genui.previewCatalog([{ op: "install", pack: other }, { op: "remove", packId: "extra" }]));
    expect(shown).toEqual({
      added: ["other/thing@1"],
      removed: ["extra/other@1", "extra/widget@1"],
      updated: [],
      packs: [
        { id: "extra", from: 1, to: null },
        { id: "other", from: null, to: 1 },
      ],
    });
    const resent = { packs: [...shown.packs].reverse(), updated: [], removed: [...shown.removed].reverse(), added: [...shown.added] };
    expect(genui.changeCatalog([{ op: "install", pack: other }, { op: "remove", packId: "extra" }], resent)).toMatchObject({
      ok: true,
      changed: true,
    });
  });

  it("refuse to remove or replace a built-in pack", () => {
    const db = database();
    const { genui } = start(db, fixture, true);
    expect(genui.changeCatalog([{ op: "remove", packId: "custom" }])).toMatchObject({
      ok: false,
      code: "invalid",
      issues: [{ code: "builtin-pack", packId: "custom" }],
    });
    const core = fixture.find((p) => p.id === "core")!;
    expect(genui.previewCatalog([{ op: "install", pack: { ...core, revision: 2 } }])).toMatchObject({
      ok: false,
      issues: [{ code: "builtin-pack", packId: "core" }],
    });
  });

  it("refuse a change the head does not accept, committing nothing", () => {
    const db = database();
    const { genui } = start(db);
    const before = genui.read().appearance;
    expect(genui.changeCatalog([{ op: "remove", packId: "missing" }])).toMatchObject({ ok: false, code: "invalid" });
    expect(genui.read().appearance).toMatchObject({ revision: before.revision, seq: before.seq, catalogRev: 1 });
  });
});

describe("the change signal", () => {
  const head = (genui: GenuiService) => {
    const { appearance } = genui.read();
    return { seq: appearance.seq, epoch: appearance.epoch };
  };

  it("is published once by a write, a reset and a catalog change, with the committed stamp", () => {
    const db = database();
    const { genui, signals } = start(db, fixture);
    expect(confirm(genui, { set: { [componentPath(CARD)]: false } })).toEqual({ ok: true, changed: true });
    expect(signals).toEqual([head(genui)]);

    const now = basis(genui);
    const paths = [componentPath(CARD)];
    const shown = genui.preview({ expected: now, inherit: paths });
    expect(genui.reset({ expected: now, paths, preview: previewOf(shown) })).toEqual({ ok: true, changed: true });
    expect(signals).toHaveLength(2);
    expect(signals[1]).toEqual(head(genui));

    expect(genui.changeCatalog([{ op: "install", pack: other }])).toMatchObject({ ok: true, changed: true });
    expect(signals).toHaveLength(3);
    expect(signals[2]).toEqual(head(genui));
  });

  it("is not published by previews, no-ops, refusals or conflicts", () => {
    const db = database();
    const { genui, signals } = start(db, fixture);
    expect(confirm(genui, { set: { [componentPath(CARD)]: false } })).toEqual({ ok: true, changed: true });
    expect(signals).toHaveLength(1);
    const now = basis(genui);
    genui.preview({ expected: now, set: { [componentPath(CARD)]: true } });
    genui.previewCatalog([{ op: "install", pack: other }]);
    // A no-op: the value the base already holds.
    expect(confirm(genui, { set: { [componentPath(CARD)]: false } })).toEqual({ ok: true, changed: false });
    // A refusal outside generative UI.
    expect(genui.write({ expected: now, set: { "background.opacity": 0.5 }, preview: { gained: [], lost: [], broken: [], rebound: [] } })).toMatchObject({ ok: false });
    // A conflict: the preview no longer matches what the write would do.
    expect(genui.write({ expected: now, set: { [componentPath(CARD)]: true }, preview: { gained: [], lost: [], broken: [], rebound: [] } })).toMatchObject({
      ok: false,
      code: "conflict",
    });
    expect(genui.changeCatalog([{ op: "install", pack: fixture[0]! }])).toMatchObject({ ok: true, changed: false });
    expect(genui.changeCatalog([{ op: "remove", packId: "missing" }])).toMatchObject({ ok: false });
    expect(signals).toHaveLength(1);
  });

  it("never turns a committed write into an error when publishing throws", () => {
    const db = database();
    const table = createCatalogTable({ env, builtins: fixture });
    const store = createAppearanceStore(db, { paths: appearancePaths, families: appearanceFamilies, copy: backgroundCopy, catalog: table });
    store.start();
    const logged: unknown[] = [];
    const genui = createGenuiService(db, store, { ...table, builtins: [] }, {
      publish: () => {
        throw new Error("realtime is down");
      },
      log: (_message, error) => void logged.push(error),
    });
    expect(confirm(genui, { set: { [componentPath(CARD)]: false } })).toEqual({ ok: true, changed: true });
    expect(genui.read().active.entries.get(CARD)!.callable).toBe(false);
    expect(logged).toEqual([expect.objectContaining({ message: "realtime is down" })]);
  });
});

