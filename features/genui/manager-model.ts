// The component manager's model: filtering, the words for each row's state,
// and the style choices. Pure and browser-safe; components-section.tsx and
// style-section.tsx render it.
//
// Filters narrow the rows only. The totals come from the answer, so "100
// installed · 80 active" never changes with a filter or a search; the
// filtered count is a separate line.
import type { ComponentRow, Origin, StyleCell } from "./manager";
import { STYLE_DEFAULTS, STYLE_LEAVES, type StyleLeaf } from "./schema";

export type StatusFilter = "all" | "active" | "inactive" | "unavailable";
export interface Filters {
  query: string;
  library: string;
  type: "all" | "native" | "recipe";
  origin: "all" | Origin;
  status: StatusFilter;
  overridden: boolean;
}

export const NO_FILTERS: Filters = { query: "", library: "all", type: "all", origin: "all", status: "all", overridden: false };

export const isFiltered = (filters: Filters) =>
  filters.query.trim() !== "" || filters.library !== "all" || filters.type !== "all" || filters.origin !== "all" || filters.status !== "all" || filters.overridden;

const statusGroup = (row: ComponentRow): Exclude<StatusFilter, "all"> => (row.status === "callable" ? "active" : row.status === "unavailable" ? "unavailable" : "inactive");

/** Whether `row` passes every filter; the search matches name, ID, library and purpose. */
export function matches(row: ComponentRow, filters: Filters): boolean {
  const query = filters.query.trim().toLowerCase();
  if (query !== "" && ![row.alias, row.id, row.library, row.purpose].some((field) => field.toLowerCase().includes(query))) return false;
  if (filters.library !== "all" && row.packId !== filters.library) return false;
  if (filters.type !== "all" && row.kind !== filters.type) return false;
  if (filters.origin !== "all" && row.origin !== filters.origin) return false;
  if (filters.status !== "all" && statusGroup(row) !== filters.status) return false;
  if (filters.overridden && !row.overridden) return false;
  return true;
}

export const filterRows = (rows: readonly ComponentRow[], filters: Filters): ComponentRow[] => rows.filter((row) => matches(row, filters));

export const TYPE_LABELS: Record<ComponentRow["kind"], string> = { native: "Native", recipe: "Recipe" };
export const ORIGIN_LABELS: Record<Origin, string> = { builtin: "Built-in", installed: "Installed", custom: "Custom" };
export const STATUS_LABELS: Record<StatusFilter, string> = { all: "All", active: "Active", inactive: "Inactive", unavailable: "Unavailable" };

/**
 * A row's state in words. A component held back by a dependency names it:
 * "Table is off" when the manager knows it is off (or its library is),
 * "requires Table" when only the relationship is known.
 */
export function statusText(row: ComponentRow): string {
  switch (row.status) {
    case "callable":
      return "Active";
    case "unavailable":
      return `Unavailable · ${row.reason ?? "cannot be shown here"}`;
    case "pack-off":
      return `Inactive · ${row.library} is off`;
    case "component-off":
      return "Inactive · turned off";
    case "dependency-off": {
      const blocker = row.blocker;
      if (blocker === null) return "Inactive · requires a component that is not active";
      if (blocker.status === "pack-off") return `Inactive · ${blocker.library} is off`;
      if (blocker.status === "component-off") return `Inactive · ${blocker.alias} is off`;
      return `Inactive · requires ${blocker.alias}`;
    }
  }
}

/** "Turn off 5 components", naming the total with dependants. */
export const countText = (verb: "Turn on" | "Turn off", n: number) => `${verb} ${n} component${n === 1 ? "" : "s"}`;

// ---------------------------------------------------------------- style

export const LEAF_TITLES: Record<StyleLeaf, string> = { density: "Density", radius: "Corner radius", surface: "Surface", border: "Borders", accent: "Accent" };

const VALUE_LABELS: { [Leaf in StyleLeaf]: Record<(typeof STYLE_LEAVES)[Leaf][number], string> } = {
  density: { compact: "Compact", comfortable: "Comfortable", roomy: "Roomy" },
  radius: { inherit: "Follow BB radius", small: "Small", medium: "Medium" },
  surface: { flat: "Flat", raised: "Raised" },
  border: { none: "None", subtle: "Subtle", strong: "Strong" },
  accent: { neutral: "Neutral", primary: "Primary" },
};

export const valueLabel = (leaf: StyleLeaf, value: string): string => (VALUE_LABELS[leaf] as Record<string, string>)[value] ?? value;

/**
 * A shared leaf's radio choices. The checked one is the effective value. The
 * preset's value is marked "Theme" when the preset supplies the leaf;
 * otherwise the fallback is marked "Default".
 */
export function sharedChoices(leaf: StyleLeaf, cell: StyleCell): Array<{ value: string; label: string }> {
  const marked = cell.theme ?? STYLE_DEFAULTS[leaf];
  const mark = cell.theme !== null ? "Theme" : "Default";
  return STYLE_LEAVES[leaf].map((value) => ({ value, label: value === marked ? `${valueLabel(leaf, value)} · ${mark}` : valueLabel(leaf, value) }));
}

/** Where an inherited value comes from, in words. */
const SOURCE_WORDS: Record<StyleCell["source"], string> = { own: "your shared setting", theme: "the theme", default: "the default" };

/**
 * A component's leaf as a select. The first choice is what it inherits:
 * the theme's value for this component when the preset supplies one, else
 * the shared value, with where that comes from. When the person set their
 * own, that choice reads "Remove override (…)". Then each explicit value
 * (radius `inherit` reads "Follow BB radius", which is not the same as
 * removing the override).
 */
export function componentChoices(leaf: StyleLeaf, shared: StyleCell, cell: StyleCell | undefined): { value: string; options: Array<{ value: string; label: string }> } {
  const fromTheme = cell?.theme ?? null;
  const inherited = fromTheme !== null ? `${valueLabel(leaf, fromTheme)}, from the theme` : `${valueLabel(leaf, shared.value)}, from ${SOURCE_WORDS[shared.source]}`;
  const own = cell?.own === true ? cell.value : null;
  return {
    value: own ?? "",
    options: [
      { value: "", label: own === null ? `Inherit: ${inherited}` : `Remove override (${inherited})` },
      ...STYLE_LEAVES[leaf].map((value) => ({ value, label: valueLabel(leaf, value) })),
    ],
  };
}
