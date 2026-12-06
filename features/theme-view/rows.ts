// The Theme view's model: one row per appearance path in a `theme.status`
// answer, grouped by feature in registry order, with what each filter counts
// and what each reset scope sends. Pure and browser-safe; view.tsx renders it.
//
// Labels, groups, owning editors and value formats come from the settings
// registry (features/settings.ts), the same one the editors, the CLI and the
// preset contract read, so a new leaf shows here without a change.
//
// What a reset does follows the store's write rules (appearance/store.ts):
// inherit deletes a themed path's edit while a theme is active, and the base
// entry otherwise (no theme, or a personal path). So a row offers a reset
// only where inherit changes something, and says what it reveals.
import type { PathKind } from "../appearance/lookup";
import type { LeafSpec } from "../contract/descriptor";
import { presetSections, settingsGroups } from "../settings";
import type { ThemeStatus } from "../theme-sync/model";

export type Source = "edit" | "preset" | "base" | "default" | "fallback";
export type Filter = "all" | "theme" | "edits" | "defaults" | "attention";

export const FILTERS: ReadonlyArray<{ id: Filter; label: string }> = [
  { id: "all", label: "All settings" },
  { id: "theme", label: "Theme values" },
  { id: "edits", label: "Your edits" },
  { id: "defaults", label: "Defaults" },
  { id: "attention", label: "Needs attention" },
];

/** Shown where the preset omits a key, and where there is no preset. */
export const OMITTED = "—";

export interface RowReset {
  /** The button's text: "Use 50%", or "Reset setting" without a preset. */
  label: string;
  /** Its accessible name: the row, the value it reveals and where that comes from. */
  name: string;
  /** The value the row shows once the reset lands, formatted. */
  revealed: string;
}

export interface Row {
  path: string;
  owner: string;
  label: string;
  /** The settings section that edits this row, or null when none does yet. */
  editor: string | null;
  themeValue: string;
  inUse: string;
  source: Source;
  sourceLabel: string;
  requested?: string;
  reason?: string;
  /** The theme a plain palette's fold kept this personal setting from. */
  keptFrom?: string;
  attention: boolean;
  /** An edit in this activation: what Reset to theme clears. */
  edited: boolean;
  reset: RowReset | null;
}

export interface Group {
  owner: string;
  title: string;
  /** Open on first visit: the group holds an edit, a personal setting or a problem. */
  open: boolean;
  rows: Row[];
}

export interface ThemeModel {
  /** A theme's activation is in the head: inherit removes edits, not personal settings. */
  activation: boolean;
  canResetToTheme: boolean;
  groups: Group[];
  counts: Record<Filter, number>;
  /** Preset keys the theme sent that this version cannot apply. */
  problems: Array<{ path: string; message: string }>;
}

// ---- The registry, by path ------------------------------------------------------

interface PathInfo {
  owner: string;
  label: string;
  editor: string | null;
  kind: PathKind;
  order: number;
  format: (value: unknown) => string;
  /** The factory value; absent for a family path, whose owner supplies it. */
  fallback?: { value: unknown };
}

interface GroupInfo {
  title: string;
  order: number;
}

function formatGeneric(value: unknown): string {
  if (value === null || value === undefined) return "None";
  if (typeof value === "boolean") return value ? "On" : "Off";
  if (Array.isArray(value)) return value.length === 0 ? "None" : value.map(formatGeneric).join(", ");
  if (typeof value === "string" || typeof value === "number") return String(value);
  return JSON.stringify(value);
}

function formatLeaf(leaf: LeafSpec): (value: unknown) => string {
  switch (leaf.kind) {
    case "boolean":
      return formatGeneric;
    case "choice":
      return (value) => leaf.choices.find((choice) => choice.value === value)?.label ?? formatGeneric(value);
    case "number":
      // A 0–1 range reads as a percentage, as the editors' sliders show it.
      return (value) => (typeof value === "number" && leaf.min >= 0 && leaf.max <= 1 ? `${Math.round(value * 100)}%` : formatGeneric(value));
    case "family":
      // Null is BB's own stack.
      return (value) => (value === null || value === undefined ? "BB default" : formatGeneric(value));
  }
}

/** The selected background media: a library item, or none. */
const MEDIA_PATH = "background.media";

/**
 * A person's layers name a library item; a theme's preset names content by
 * its address, or the source of an import that failed.
 */
function formatMedia(value: unknown): string {
  if (value === null || value === undefined) return "None";
  if (typeof value === "string") return value.startsWith("sha256:") ? "Theme media" : "Library item";
  if (typeof value === "object" && "source" in value) {
    const source = (value as { source: { url?: unknown; file?: unknown } }).source;
    for (const field of [source.url, source.file]) if (typeof field === "string") return field;
  }
  return "Theme media";
}

/** The font families a theme declares (features/fonts/paths.ts). */
const FONT_LIBRARY_PATH = "fonts.library";

/** A theme's font declaration, summarised: how many families it names. */
function formatFontLibrary(value: unknown): string {
  if (!Array.isArray(value) || value.length === 0) return "None";
  return value.length === 1 ? "1 family" : `${value.length} families`;
}

const groups = new Map<string, GroupInfo>();
const fixed = new Map<string, PathInfo>();
const families: Array<{ prefix: string; owner: string; title: string; kind: PathKind; order: number }> = [];
{
  let order = 0;
  for (const group of settingsGroups) {
    groups.set(group.owner, { title: group.title, order: groups.size });
    for (const leaf of group.list) {
      fixed.set(leaf.path, {
        owner: group.owner,
        label: leaf.label,
        editor: group.editor,
        kind: "themed",
        order: order++,
        format: formatLeaf(leaf),
        fallback: { value: leaf.default },
      });
    }
    if (group.owner === "background") {
      fixed.set(MEDIA_PATH, {
        owner: "background",
        label: "Media",
        editor: group.editor,
        kind: "themed",
        order: order++,
        format: formatMedia,
        fallback: { value: null },
      });
    }
    if (group.owner === "fonts") {
      fixed.set(FONT_LIBRARY_PATH, {
        owner: "fonts",
        label: "Theme fonts",
        editor: group.editor,
        kind: "themed",
        order: order++,
        format: formatFontLibrary,
        fallback: { value: null },
      });
    }
  }
  for (const section of presetSections) {
    if (!groups.has(section.owner)) groups.set(section.owner, { title: section.title, order: groups.size });
    for (const path of section.paths) {
      fixed.set(path.path, {
        owner: section.owner,
        label: path.title,
        editor: null,
        kind: path.kind ?? "themed",
        order: order++,
        format: formatGeneric,
        fallback: { value: path.default },
      });
    }
    for (const family of section.families) {
      families.push({ prefix: family.prefix, owner: section.owner, title: family.title, kind: family.kind ?? "themed", order: order++ });
    }
  }
}

function infoOf(path: string): PathInfo & { key: string } {
  const known = fixed.get(path);
  if (known !== undefined) return { ...known, key: "" };
  const family = families.find((candidate) => path.startsWith(candidate.prefix));
  if (family !== undefined) {
    const key = path.slice(family.prefix.length);
    return { owner: family.owner, label: `${family.title} › ${key}`, editor: null, kind: family.kind, order: family.order, format: formatGeneric, key };
  }
  const owner = path.split(".")[0] ?? path;
  return { owner, label: path, editor: null, kind: "themed", order: Number.MAX_SAFE_INTEGER, format: formatGeneric, key: path };
}

function groupOf(owner: string): GroupInfo {
  return groups.get(owner) ?? { title: owner, order: Number.MAX_SAFE_INTEGER };
}

// ---- Rows -------------------------------------------------------------------------

const SOURCE_LABELS: Record<Source, string> = {
  edit: "Your edit",
  preset: "Theme",
  base: "Your setting",
  default: "Default",
  fallback: "Fallback",
};

/** What a slot asked for, as a person would recognise it. */
function formatRequested(info: PathInfo, requested: unknown): string {
  if (typeof requested === "object" && requested !== null) {
    const source = requested as { url?: unknown; file?: unknown; name?: unknown };
    for (const field of [source.url, source.file, source.name]) if (typeof field === "string") return field;
  }
  if (typeof requested === "string" && requested.startsWith("sha256:")) return "Theme media";
  return info.format(requested);
}

type Leaf = ThemeStatus["leaves"][string];

function resetOf(info: PathInfo, leaf: Leaf, activation: boolean): RowReset | null {
  const has = (field: "edit" | "base" | "preset") => Object.hasOwn(leaf, field);
  // What the store's inherit deletes, and what that reveals.
  let revealed: { value: unknown; from: "theme" | "setting" | "default" } | null;
  if (has("edit")) {
    revealed = has("preset")
      ? { value: leaf.preset, from: "theme" }
      : has("base")
        ? { value: leaf.base, from: "setting" }
        : info.fallback === undefined
          ? null
          : { value: info.fallback.value, from: "default" };
  } else if (has("base") && (!activation || info.kind === "personal")) {
    revealed =
      activation && has("preset")
        ? { value: leaf.preset, from: "theme" }
        : info.fallback === undefined
          ? null
          : { value: info.fallback.value, from: "default" };
  } else {
    return null;
  }
  if (revealed === null) return { label: "Reset setting", name: `${info.label}: reset`, revealed: "" };
  const text = info.format(revealed.value);
  if (!activation && revealed.from === "default") {
    return { label: "Reset setting", name: `${info.label}: reset to the default, ${text}`, revealed: text };
  }
  const from = { theme: "the theme value", setting: "your setting", default: "the default" }[revealed.from];
  return { label: `Use ${text}`, name: `${info.label}: use ${text}, ${from}`, revealed: text };
}

export function buildModel(status: ThemeStatus): ThemeModel {
  // Every activation a run commits names its supplier; a plain palette's fold clears it.
  const activation = status.supplier !== null;
  const entries = Object.entries(status.leaves).map(([path, leaf]) => ({ path, leaf, info: infoOf(path) }));
  entries.sort((a, b) => a.info.order - b.info.order || a.info.key.localeCompare(b.info.key));

  const byOwner = new Map<string, Group>();
  for (const { path, leaf, info } of entries) {
    const source: Source = leaf.source ?? "default";
    const attention = source === "fallback" || leaf.issue !== undefined;
    const row: Row = {
      path,
      owner: info.owner,
      label: info.label,
      editor: info.editor,
      themeValue: Object.hasOwn(leaf, "preset") ? info.format(leaf.preset) : OMITTED,
      inUse: info.format(leaf.value),
      source,
      sourceLabel: SOURCE_LABELS[source],
      attention,
      edited: Object.hasOwn(leaf, "edit"),
      reset: resetOf(info, leaf, activation),
    };
    if (Object.hasOwn(leaf, "requested")) row.requested = formatRequested(info, leaf.requested);
    if (leaf.issue !== undefined) row.reason = leaf.issue;
    if (leaf.keptFrom !== undefined) row.keptFrom = leaf.keptFrom;
    let group = byOwner.get(info.owner);
    if (group === undefined) {
      group = { owner: info.owner, title: groupOf(info.owner).title, open: false, rows: [] };
      byOwner.set(info.owner, group);
    }
    group.rows.push(row);
    // Open on first visit for what the person set or what needs attention (the "Your edits" and "Needs attention" filters).
    if (source === "edit" || source === "base" || attention) group.open = true;
  }
  const groupsInOrder = [...byOwner.values()].sort((a, b) => groupOf(a.owner).order - groupOf(b.owner).order);

  const problems = [
    ...status.unsupported.map((path) => ({ path, message: "Unsupported in this version" })),
    ...status.dropped.map((entry) => ({ path: entry.path, message: entry.message })),
  ];
  const rows = groupsInOrder.flatMap((group) => group.rows);
  const counts: Record<Filter, number> = { all: rows.length, theme: 0, edits: 0, defaults: 0, attention: problems.length };
  for (const row of rows) for (const filter of categoriesOf(row)) counts[filter] += 1;

  return { activation, canResetToTheme: activation, groups: groupsInOrder, counts, problems };
}

function categoriesOf(row: Row): Filter[] {
  const categories: Filter[] = [];
  if (row.source === "preset") categories.push("theme");
  if (row.source === "edit" || row.source === "base") categories.push("edits");
  if (row.source === "default") categories.push("defaults");
  if (row.attention) categories.push("attention");
  return categories;
}

/** The groups and rows a filter and a search show; groups left empty are dropped. */
export function filterGroups(model: ThemeModel, filter: Filter, query: string): Group[] {
  const needle = query.trim().toLowerCase();
  return model.groups
    .map((group) => ({
      ...group,
      rows: group.rows.filter(
        (row) =>
          (filter === "all" || categoriesOf(row).includes(filter)) &&
          (needle === "" || [row.label, group.title, row.path].some((text) => text.toLowerCase().includes(needle))),
      ),
    }))
    .filter((group) => group.rows.length > 0);
}

/**
 * The theme's problems (unsupported and dropped settings) shown under a filter
 * and search: under All and Needs attention, those whose path or message holds
 * the search, so an exact path finds its problem.
 */
export function filterProblems(model: ThemeModel, filter: Filter, query: string): ThemeModel["problems"] {
  if (filter !== "all" && filter !== "attention") return [];
  const needle = query.trim().toLowerCase();
  return model.problems.filter((problem) => needle === "" || [problem.path, problem.message].some((text) => text.toLowerCase().includes(needle)));
}

// ---- Resets ---------------------------------------------------------------------

export type ResetScope = { kind: "row"; path: string } | { kind: "group"; owner: string } | { kind: "all" };

export interface ResetPlan {
  title: string;
  /** inherit: a checked `theme.inherit` of `paths`; reapply: Reset to theme, which fetches the theme and clears every edit. */
  action: "inherit" | "reapply";
  paths: string[];
  rows: Row[];
}

export function resetPlan(model: ThemeModel, scope: ResetScope): ResetPlan {
  const rows = model.groups.flatMap((group) => group.rows);
  switch (scope.kind) {
    case "row": {
      const found = rows.filter((row) => row.path === scope.path && row.reset !== null);
      return { title: found[0]?.reset?.label ?? "Reset setting", action: "inherit", paths: found.map((row) => row.path), rows: found };
    }
    case "group": {
      const group = model.groups.find((candidate) => candidate.owner === scope.owner);
      const title = group?.title ?? scope.owner;
      // Under a theme a group's reset hands back its edits only: personal choices stay (decision 7).
      const found = (group?.rows ?? []).filter((row) => (model.activation ? row.edited : row.reset !== null));
      return {
        title: model.activation ? `Use theme values in ${title}` : `Reset ${title} to defaults`,
        action: "inherit",
        paths: found.map((row) => row.path),
        rows: found,
      };
    }
    case "all": {
      const found = rows.filter((row) => row.edited);
      return { title: "Reset to theme", action: "reapply", paths: found.map((row) => row.path), rows: found };
    }
  }
}

/**
 * Where focus goes when `target` may have left the list: itself if still
 * shown, else the next row that is, else the previous, else null.
 */
export function focusAfter(before: readonly string[], target: string, remaining: readonly string[]): string | null {
  const left = new Set(remaining);
  if (left.has(target)) return target;
  const index = before.indexOf(target);
  for (let i = index + 1; i < before.length; i += 1) if (left.has(before[i]!)) return before[i]!;
  for (let i = index - 1; i >= 0; i -= 1) if (left.has(before[i]!)) return before[i]!;
  return null;
}

// ---- Header ---------------------------------------------------------------------

export interface Header {
  title: string;
  line: string;
  tone: "ok" | "busy" | "problem";
  retry: boolean;
}

export function formatTime(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/** `name`: the palette's display name from BB's theme catalog, when it has one. */
export function headerOf(status: ThemeStatus, name: string | null): Header {
  const title = name ?? status.themeId ?? "No theme";
  const message = status.message;
  switch (status.phase) {
    case "plain":
      return { title, line: message ?? "Colours from BB · No preset", tone: message === undefined ? "ok" : "problem", retry: false };
    case "switching":
    case "running":
      return { title, line: `Applying ${title}…`, tone: "busy", retry: false };
    case "failed":
      return { title, line: `Preset unavailable · ${message ?? status.reason ?? "unknown reason"}`, tone: "problem", retry: true };
    case "waiting_retry": {
      const at = status.retry === null ? "" : ` · Retrying at ${formatTime(status.retry.at)}`;
      return { title, line: `${message ?? "The theme could not be applied"}${at}`, tone: "problem", retry: true };
    }
    case "holding":
    case "waiting_supplier":
      return { title, line: message ?? "Waiting for the theme's plugin", tone: "busy", retry: false };
    case "applied": {
      const supplier = status.supplier === null ? "" : `Preset from ${status.supplier.pluginId} ${status.supplier.version}`;
      const applied = status.appliedAt === undefined ? "" : `Applied ${formatTime(status.appliedAt)}`;
      const fallbacks = Object.values(status.leaves).filter((leaf) => leaf.source === "fallback").length;
      const parts = [supplier, applied, fallbacks === 0 ? "" : `Applied with ${fallbacks} fallback${fallbacks === 1 ? "" : "s"}`];
      return { title, line: parts.filter((part) => part !== "").join(" · "), tone: fallbacks === 0 ? "ok" : "problem", retry: fallbacks > 0 };
    }
  }
}
