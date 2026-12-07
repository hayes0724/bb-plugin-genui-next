// The manager's answer against a real store and service: totals over the
// whole catalog, library and component rows, why a component is inactive,
// what counts as the person's own, style sources, and one component's details.
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { appearanceFamilies, appearancePaths } from "../appearance/paths";
import { createAppearanceStore } from "../appearance/store";
import { backgroundCopy } from "../background/legacy-copy";
import { MIGRATIONS } from "../migrations";
import { definitionOf } from "./custom";
import { managerAnswerSchema, projectDetails, projectManager } from "./manager";
import { bindingPath, componentPath, componentStylePath, LIBRARIES_PATH, stylePath } from "./paths";
import { createCatalogTable } from "./persist";
import type { PackInput } from "./schema";
import { createGenuiService, type GenuiService, type GenuiView } from "./service";
import { component, envFor, pack, threePackFixture } from "./test-fixtures";

const [core, reports, custom] = threePackFixture() as [PackInput, PackInput, PackInput];
/** Depends on a Reports component. */
const dash = pack("dash", [component("dash/board@1", { dependencies: ["reports/view-00@1"] })]);
/** Depends on Dash's board: a dependant of a dependant. */
const deep = pack("deep", [component("deep/panel@1", { dependencies: ["dash/board@1"] })]);
/** Supports two style leaves. */
const styled = pack("styled", [component("styled/tile@1", { style: ["density", "surface"] })], { name: "Styled tiles", version: "2.3.4" });
/** Needs two contracts in two libraries; the first in its own order is the one named. */
const pair = pack("pair", [component("pair/both@1", { dependencies: ["dash/board@1", "reports/view-01@1"] })]);
const BUILTINS = new Set(["core"]);

const opened: Database.Database[] = [];
afterEach(() => opened.splice(0).forEach((db) => db.close()));

function service(packs: readonly PackInput[]): GenuiService {
  const db = new Database(":memory:");
  opened.push(db);
  for (const statement of MIGRATIONS) db.exec(statement);
  const table = { ...createCatalogTable({ env: envFor([...packs]), builtins: packs }), builtins: [] };
  const store = createAppearanceStore(db, { paths: appearancePaths, families: appearanceFamilies, copy: backgroundCopy, catalog: table });
  store.start();
  return createGenuiService(db, store, table);
}

function choose(genui: GenuiService, set: Record<string, unknown>, inherit: string[] = []): void {
  const { appearance } = genui.read();
  const expected = { epoch: appearance.epoch, revision: appearance.revision };
  const shown = genui.preview({ expected, set, inherit });
  if (!shown.ok || !("preview" in shown)) throw new Error(`preview refused: ${JSON.stringify(shown)}`);
  const done = genui.write({ expected, set, inherit, preview: shown.preview });
  if (!done.ok) throw new Error(`write refused: ${JSON.stringify(done)}`);
}

const project = (genui: GenuiService) => managerAnswerSchema.parse(projectManager(genui.read(), BUILTINS));
const row = (answer: ReturnType<typeof project>, id: string) => answer.components.find((r) => r.id === id)!;

describe("totals", () => {
  it("are the active set's counts over the whole catalog: 100 installed, 80 active", () => {
    const genui = service([core, reports, custom]);
    const off = reports.components!.slice(0, 20).map((c) => c.id);
    choose(genui, { [LIBRARIES_PATH]: ["core", "reports", "custom"], ...Object.fromEntries(off.map((id) => [componentPath(id), false])) });
    const answer = project(genui);
    expect(answer.totals).toEqual({ installed: 100, active: 80 });
    expect(answer.components).toHaveLength(100);
    expect(answer.components.filter((r) => r.status === "callable")).toHaveLength(80);
    const view = genui.read();
    expect(answer.stamp).toEqual({ epoch: view.appearance.epoch, revision: view.appearance.revision, catalog: view.catalog.revision });
    expect({ epoch: answer.epoch, seq: answer.seq }).toEqual({ epoch: view.appearance.epoch, seq: view.appearance.seq });
  });
});

describe("library rows", () => {
  it("give version, origin, on, counts and whether it can be removed", () => {
    const genui = service([core, reports, custom, styled]);
    choose(genui, { [LIBRARIES_PATH]: ["core", "reports", "custom"], [componentPath("reports/view-00@1")]: false });
    const libraries = project(genui).libraries;
    const library = (id: string) => libraries.find((l) => l.id === id)!;
    expect(libraries.map((l) => l.id).sort()).toEqual(["core", "custom", "reports", "styled"]);
    expect(library("core")).toEqual({ id: "core", name: "core", version: "1.0.0", revision: 1, origin: "builtin", on: true, available: true, reason: null, installed: 40, active: 40, removable: false });
    expect(library("reports")).toMatchObject({ origin: "installed", on: true, installed: 35, active: 34, removable: true });
    expect(library("custom")).toMatchObject({ origin: "custom" });
    expect(library("styled")).toMatchObject({ name: "Styled tiles", version: "2.3.4", on: false, installed: 1, active: 0 });
  });

  it("are on as the default list says while the person has no list of their own", () => {
    const genui = service([core, reports]);
    expect(project(genui).libraries.map((l) => [l.id, l.on]).sort()).toEqual([
      ["core", true],
      ["reports", false],
    ]);
  });

  it("carry an unusable library's reason", () => {
    const genui = service([core]);
    const view = genui.read();
    const unusable: GenuiView = { ...view, catalog: { ...view.catalog, unavailablePacks: new Map([["core", "needs engine 9.0.0"]]) } };
    expect(projectManager(unusable, BUILTINS).libraries[0]).toMatchObject({ available: false, reason: "needs engine 9.0.0" });
  });
});

describe("component rows", () => {
  it("name the library, kind, origin and purpose", () => {
    const answer = project(service([core, reports, custom]));
    expect(row(answer, "core/card@1")).toMatchObject({ alias: "Card", packId: "core", library: "core", kind: "native", origin: "builtin", purpose: "Show card.", status: "callable", reason: null, blocker: null });
    expect(row(answer, "custom/status-card@1")).toMatchObject({ kind: "recipe", origin: "custom" });
  });

  it("name the first dependency that holds a component back, and what holds it back", () => {
    const genui = service([core, reports, dash, deep]);
    choose(genui, { [LIBRARIES_PATH]: ["core", "dash", "deep"] });
    let answer = project(genui);
    expect(row(answer, "dash/board@1")).toMatchObject({
      status: "dependency-off",
      blocker: { id: "reports/view-00@1", alias: "ReportsView00V1", status: "pack-off", packId: "reports", library: "reports" },
    });
    expect(row(answer, "deep/panel@1").blocker).toMatchObject({ id: "dash/board@1", status: "dependency-off" });

    choose(genui, { [LIBRARIES_PATH]: ["core", "reports", "dash", "deep"], [componentPath("reports/view-00@1")]: false });
    answer = project(genui);
    expect(row(answer, "dash/board@1").blocker).toMatchObject({ id: "reports/view-00@1", status: "component-off" });
    expect(row(answer, "reports/view-00@1")).toMatchObject({ status: "component-off", blocker: null });
  });

  it("name the first of several dependencies that are not callable, and no blocker for a component turned off itself", () => {
    const genui = service([core, reports, dash, pair]);
    choose(genui, { [LIBRARIES_PATH]: ["core", "dash", "pair"] });
    expect(row(project(genui), "pair/both@1").blocker).toMatchObject({ id: "dash/board@1", status: "dependency-off" });
    choose(genui, { [componentPath("dash/board@1")]: false });
    expect(row(project(genui), "dash/board@1")).toMatchObject({ status: "component-off", blocker: null });
  });

  it("count the person's own component choice, binding or component style as overridden, and nothing else", () => {
    const genui = service([core, reports, styled]);
    choose(genui, { [LIBRARIES_PATH]: ["core", "reports", "styled"] });
    expect(project(genui).components.filter((r) => r.overridden)).toEqual([]);
    choose(genui, {
      [componentPath("core/text@1")]: true,
      [bindingPath("core/table@1")]: "reports.table",
      [componentStylePath("styled/tile@1", "density")]: "compact",
    });
    expect(
      project(genui)
        .components.filter((r) => r.overridden)
        .map((r) => r.id),
    ).toEqual(["core/text@1", "core/table@1", "styled/tile@1"]);
  });
});

describe("style", () => {
  it("says each shared value's source: the default, then the person's own", () => {
    const genui = service([core]);
    expect(project(genui).style.shared.density).toEqual({ value: "comfortable", source: "default", theme: null, own: false });
    choose(genui, { [stylePath("density")]: "compact" });
    expect(project(genui).style.shared.density).toEqual({ value: "compact", source: "own", theme: null, own: true });
  });

  it("marks a preset's value as the theme's, and an edit over it as own", () => {
    const genui = service([core]);
    const view = genui.read();
    const themed = (edits: Record<string, unknown>): GenuiView => ({
      ...view,
      appearance: {
        ...view.appearance,
        activation: { id: "a" } as never,
        layers: { base: { [stylePath("surface")]: "flat" }, preset: { [stylePath("surface")]: "raised" }, edits },
        values: { ...view.appearance.values, [stylePath("surface")]: edits[stylePath("surface")] ?? "raised" },
      },
    });
    // Under a theme the base entry is not what Reset to theme removes.
    expect(projectManager(themed({}), BUILTINS).style.shared.surface).toEqual({ value: "raised", source: "theme", theme: "raised", own: false });
    expect(projectManager(themed({ [stylePath("surface")]: "flat" }), BUILTINS).style.shared.surface).toEqual({ value: "flat", source: "own", theme: "raised", own: true });
  });

  it("lists a component's supported leaves, and only the per-component values someone set", () => {
    const genui = service([core, styled]);
    choose(genui, { [LIBRARIES_PATH]: ["core", "styled"], [componentStylePath("styled/tile@1", "surface")]: "raised" });
    const answer = project(genui);
    expect(row(answer, "styled/tile@1").style).toEqual(["density", "surface"]);
    expect(row(answer, "core/card@1").style).toEqual([]);
    expect(answer.style.perComponent).toEqual({ "styled/tile@1": { surface: { value: "raised", source: "own", theme: null, own: true } } });
  });
});

describe("details", () => {
  it("give the signature, dependencies, dependants, implementations, binding, examples and source", () => {
    const genui = service([core, reports, dash, deep]);
    choose(genui, { [LIBRARIES_PATH]: ["core", "reports", "dash", "deep"], [bindingPath("core/table@1")]: "reports.table" });
    const table = projectDetails(genui.read(), "core/table@1")!;
    expect(table.signature).toMatch(/^Table\(/);
    expect(table.implementation).toBe("reports.table");
    expect(table.binding).toBe("reports.table");
    expect(table.implementations).toEqual([
      { id: "core.table", version: "1.0.0", available: true, canonical: true },
      { id: "reports.table", version: "2.1.0", available: true, canonical: false },
    ]);
    expect(table.examples).toEqual([{ title: "Two rows", source: JSON.stringify({ columns: ["a"], rows: [["1"], ["2"]] }, null, 2) }]);
    expect(JSON.parse(table.source)).toMatchObject({ id: "core/table@1", alias: "Table" });

    const board = projectDetails(genui.read(), "dash/board@1")!;
    expect(board.dependencies).toEqual([{ id: "reports/view-00@1", alias: "ReportsView00V1", status: "callable" }]);
    expect(board.dependants).toEqual([{ id: "deep/panel@1", alias: "DeepPanelV1", status: "callable" }]);
    expect(board.binding).toBeNull();
  });

  it("is null for a component that is not installed", () => {
    expect(projectDetails(service([core]).read(), "core/nope@1")).toBeNull();
  });

  it("give a custom recipe's editable definition, and none for anything else", () => {
    const view = service([core, reports, custom]).read();
    const card = projectDetails(view, "custom/status-card@1")!;
    expect(JSON.parse(card.definition!)).toEqual(definitionOf(view.catalog.contracts.get("custom/status-card@1")!.descriptor));
    expect(JSON.parse(card.definition!)).toMatchObject({ name: "status-card", major: 1 });
    expect(projectDetails(view, "core/card@1")!.definition).toBeNull();
  });
});
