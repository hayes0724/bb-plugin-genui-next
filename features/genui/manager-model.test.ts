// The manager's model: each filter and the search, the words for a row's
// state, and the style choices with their Theme / Default marks.
import { describe, expect, it } from "vitest";
import type { ComponentRow, StyleCell } from "./manager";
import { componentChoices, countText, filterRows, isFiltered, NO_FILTERS, sharedChoices, statusText, type Filters } from "./manager-model";

const row = (over: Partial<ComponentRow>): ComponentRow => ({
  id: "core/text@1",
  alias: "Text",
  packId: "core",
  library: "Core",
  kind: "native",
  origin: "builtin",
  purpose: "Show text.",
  status: "callable",
  reason: null,
  blocker: null,
  overridden: false,
  style: [],
  ...over,
});

const ROWS: ComponentRow[] = [
  row({}),
  row({ id: "reports/tests@1", alias: "Tests", packId: "reports", library: "Reports", origin: "installed", purpose: "Test results grouped by suite.", status: "pack-off", reason: "pack reports is off" }),
  row({ id: "custom/status@1", alias: "StatusCard", packId: "custom", library: "Custom", kind: "recipe", origin: "custom", purpose: "A status card.", overridden: true }),
  row({ id: "old/chart@1", alias: "Chart", packId: "old", library: "Old", origin: "installed", status: "unavailable", reason: "needs engine 9.0.0" }),
];
const ids = (filters: Partial<Filters>) => filterRows(ROWS, { ...NO_FILTERS, ...filters }).map((r) => r.id);

describe("filters", () => {
  it("search name, ID, library and purpose, case-insensitively and trimmed", () => {
    expect(ids({ query: "  tests " })).toEqual(["reports/tests@1"]);
    expect(ids({ query: "CUSTOM/" })).toEqual(["custom/status@1"]);
    expect(ids({ query: "reports" })).toEqual(["reports/tests@1"]);
    expect(ids({ query: "grouped by" })).toEqual(["reports/tests@1"]);
    expect(ids({ query: "nothing like it" })).toEqual([]);
  });

  it("narrow by library, type, origin, status and overridden", () => {
    expect(ids({ library: "core" })).toEqual(["core/text@1"]);
    expect(ids({ type: "recipe" })).toEqual(["custom/status@1"]);
    expect(ids({ origin: "installed" })).toEqual(["reports/tests@1", "old/chart@1"]);
    expect(ids({ status: "active" })).toEqual(["core/text@1", "custom/status@1"]);
    expect(ids({ status: "inactive" })).toEqual(["reports/tests@1"]);
    expect(ids({ status: "unavailable" })).toEqual(["old/chart@1"]);
    expect(ids({ overridden: true })).toEqual(["custom/status@1"]);
    expect(ids({ origin: "installed", status: "inactive" })).toEqual(["reports/tests@1"]);
  });

  it("say whether any is set", () => {
    expect(isFiltered(NO_FILTERS)).toBe(false);
    expect(isFiltered({ ...NO_FILTERS, query: "  " })).toBe(false);
    for (const set of [{ query: "a" }, { library: "core" }, { type: "native" }, { origin: "custom" }, { status: "active" }, { overridden: true }] as Partial<Filters>[]) {
      expect(isFiltered({ ...NO_FILTERS, ...set })).toBe(true);
    }
  });
});

describe("a row's state", () => {
  const blocked = (blocker: ComponentRow["blocker"]) => row({ status: "dependency-off", blocker });
  const table = { id: "core/table@1", alias: "Table", packId: "core", library: "Core" };

  it("names what holds a component back", () => {
    expect(statusText(row({}))).toBe("Active");
    expect(statusText(row({ status: "component-off" }))).toBe("Inactive · turned off");
    expect(statusText(ROWS[1]!)).toBe("Inactive · Reports is off");
    expect(statusText(ROWS[3]!)).toBe("Unavailable · needs engine 9.0.0");
    expect(statusText(blocked({ ...table, status: "component-off" }))).toBe("Inactive · Table is off");
    expect(statusText(blocked({ ...table, status: "pack-off", library: "Reports" }))).toBe("Inactive · Reports is off");
    expect(statusText(blocked({ ...table, status: "dependency-off" }))).toBe("Inactive · requires Table");
    expect(statusText(blocked({ ...table, status: "unavailable" }))).toBe("Inactive · requires Table");
  });

  it("counts a confirmation's total", () => {
    expect(countText("Turn off", 5)).toBe("Turn off 5 components");
    expect(countText("Turn on", 1)).toBe("Turn on 1 component");
  });
});

describe("style choices", () => {
  const cell = (over: Partial<StyleCell>): StyleCell => ({ value: "comfortable", source: "default", theme: null, own: false, ...over });

  it("marks the default when the preset does not supply the leaf, and the theme's value when it does", () => {
    expect(sharedChoices("density", cell({})).map((c) => c.label)).toEqual(["Compact", "Comfortable · Default", "Roomy"]);
    expect(sharedChoices("density", cell({ value: "compact", source: "own", theme: "roomy", own: true })).map((c) => c.label)).toEqual(["Compact", "Comfortable", "Roomy · Theme"]);
    expect(sharedChoices("radius", cell({ value: "inherit" })).map((c) => c.label)).toEqual(["Follow BB radius · Default", "Small", "Medium"]);
  });

  it("offers a component's inherited value first, then each value, and tells removing an override from Follow BB radius", () => {
    const shared = cell({ value: "small", source: "theme", theme: "small" });
    expect(componentChoices("radius", shared, undefined)).toEqual({
      value: "",
      options: [
        { value: "", label: "Inherit: Small, from the theme" },
        { value: "inherit", label: "Follow BB radius" },
        { value: "small", label: "Small" },
        { value: "medium", label: "Medium" },
      ],
    });
    const own = componentChoices("radius", shared, cell({ value: "inherit", source: "own", own: true }));
    expect(own.value).toBe("inherit");
    expect(own.options[0]).toEqual({ value: "", label: "Remove override (Small, from the theme)" });
    expect(componentChoices("radius", cell({ value: "medium", source: "own", own: true }), undefined).options[0]!.label).toBe("Inherit: Medium, from your shared setting");
    expect(componentChoices("density", cell({}), cell({ value: "roomy", source: "theme", theme: "roomy" })).options[0]!.label).toBe("Inherit: Roomy, from the theme");
  });
});
