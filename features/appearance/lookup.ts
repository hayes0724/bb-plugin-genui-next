// The one lookup from an appearance path to its rules: `specFor`, and to its
// place in a preset's settings tree: `treeSegments`. Every entry point that
// reads, writes, validates or publishes a path goes through them, so a fixed
// path and a family path (one setting per ID, such as `genui.components.<id>`)
// are handled alike everywhere: the store, the preset contract and the preset
// reader.
//
// Shared by the server and the app bundle: type-only imports.
import type Database from "better-sqlite3";
import type { z } from "zod";

/**
 * How a path layers.
 *
 * - `themed`: written to the edits layer while a theme is active, otherwise to
 *   the base; resolved edits > preset > base > default; edits are retired on a
 *   theme switch.
 * - `personal`: always written to the base, even while a theme is active;
 *   resolved base > preset > default, so a theme only suggests a value where
 *   the person made no choice. Never held by the edits layer, so a theme
 *   switch never undoes it.
 */
export type PathKind = "themed" | "personal";

/**
 * What the full appearance reset (`bb genui-next reset`) does with a path's
 * base and edits entries: `clear` removes them, so the path resolves to the
 * active theme's value or its default; `keep` leaves them, for choices that
 * count as participation, not look (generative UI's libraries, components and
 * bindings). Declared where each path is; `root.test.ts` names every path's
 * class, so a new path cannot be added without deciding.
 */
export type ResetClass = "clear" | "keep";

/**
 * A reference slot's lookup: the value it resolves to, or what was requested
 * when nothing holds it. Runs inside the reading or writing transaction.
 */
export interface Slot {
  resolve(db: Database.Database, value: unknown): { value: unknown } | { requested: unknown };
}

/** One path a layer may hold: a settings leaf or a reference slot. */
export interface PathSpec {
  path: string;
  /** What the person's layers (base and edits) may hold. */
  schema: z.ZodType;
  /**
   * What a theme's preset layer may hold, when a theme names the value
   * differently: the background's media is a content address there, never a
   * library id. Defaults to `schema`.
   */
  presetSchema?: z.ZodType;
  default: unknown;
  /** Defaults to `themed`. */
  kind?: PathKind;
  /** Defaults to `clear`. */
  reset?: ResetClass;
  /**
   * Set for a reference slot (selected media, a font asset). A non-null value
   * names something in another table. A slot whose asset is missing resolves
   * to `null`, its plain fallback, and never to a lower layer.
   */
  slot?: Slot;
}

/**
 * Open-ended paths `<prefix><key>`, one per ID. Keys are checked by form only:
 * a choice for something not installed must be storable. A family path has no
 * default in the store; its owner supplies one when it resolves the value.
 */
export interface PathFamily {
  /** Ends with a dot; no family prefix may start another, or a fixed path. */
  prefix: string;
  /** The rest of the path after the prefix. */
  key: z.ZodType;
  /** The value schema for one key. */
  value: (key: string) => z.ZodType;
  /** Defaults to `themed`. */
  kind?: PathKind;
  /** Defaults to `clear`. */
  reset?: ResetClass;
  /**
   * How many levels the key spans in a preset's settings tree. 1 (the
   * default) keeps the whole key as one level, dots included; 2 splits it at
   * its last dot, as `<contract id>.<style leaf>` nests a leaf under its ID.
   */
  depth?: 1 | 2;
}

/** What `specFor` returns: the rules for one concrete path. */
export interface ResolvedPath {
  path: string;
  /** The person's layers: what a write may hold. */
  schema: z.ZodType;
  /** The preset layer: what a theme may publish and author. Equal to `schema` unless the path sets its own. */
  presetSchema: z.ZodType;
  kind: PathKind;
  reset: ResetClass;
  /** Whether the store resolves a default (fixed paths) or leaves the path out (families). */
  hasDefault: boolean;
  default?: unknown;
  slot?: Slot;
  /** Set for a family path. */
  family?: { prefix: string; key: string };
}

/** A family key as tree levels: whole, or split at its last dot. Null when it has no dot to split at. */
export function keySegments(key: string, depth: 1 | 2 = 1): string[] | null {
  if (depth === 1) return [key];
  const dot = key.lastIndexOf(".");
  return dot <= 0 || dot === key.length - 1 ? null : [key.slice(0, dot), key.slice(dot + 1)];
}

export interface PathLookup {
  /** The rules for `path`, or undefined when no fixed path or family accepts it. */
  specFor(path: string): ResolvedPath | undefined;
  /**
   * Where `path` sits in a preset's settings tree. A fixed path splits at
   * every dot; a family path is its prefix's segments then its key, kept
   * whole (or split once at its last dot, for a depth 2 family). Undefined
   * for a path `specFor` does not know.
   */
  treeSegments(path: string): string[] | undefined;
  /** The fixed paths, in registry order. */
  readonly fixed: readonly ResolvedPath[];
  readonly families: readonly PathFamily[];
}

export function createPathLookup(paths: readonly PathSpec[], families: readonly PathFamily[] = []): PathLookup {
  const fixed = paths.map(
    (spec): ResolvedPath => ({
      path: spec.path,
      schema: spec.schema,
      presetSchema: spec.presetSchema ?? spec.schema,
      kind: spec.kind ?? "themed",
      reset: spec.reset ?? "clear",
      hasDefault: true,
      default: spec.default,
      ...(spec.slot === undefined ? {} : { slot: spec.slot }),
    }),
  );
  const byPath = new Map(fixed.map((spec) => [spec.path, spec]));
  for (const family of families) {
    if (!family.prefix.endsWith(".")) throw new Error(`Family prefix ${family.prefix} must end with a dot.`);
    const clash =
      families.find((other) => other !== family && other.prefix.startsWith(family.prefix)) ??
      paths.find((spec) => spec.path.startsWith(family.prefix));
    if (clash !== undefined) {
      const name = "prefix" in clash ? clash.prefix : clash.path;
      throw new Error(`Family prefix ${family.prefix} overlaps ${name}.`);
    }
  }
  const specFor = (path: string): ResolvedPath | undefined => {
    const known = byPath.get(path);
    if (known !== undefined) return known;
    const family = families.find((candidate) => path.startsWith(candidate.prefix));
    if (family === undefined) return undefined;
    const key = path.slice(family.prefix.length);
    if (!family.key.safeParse(key).success || keySegments(key, family.depth) === null) return undefined;
    const schema = family.value(key);
    return {
      path,
      schema,
      presetSchema: schema,
      kind: family.kind ?? "themed",
      reset: family.reset ?? "clear",
      hasDefault: false,
      family: { prefix: family.prefix, key },
    };
  };
  const treeSegments = (path: string): string[] | undefined => {
    const spec = specFor(path);
    if (spec === undefined) return undefined;
    if (spec.family === undefined) return path.split(".");
    const family = families.find((candidate) => candidate.prefix === spec.family!.prefix)!;
    return [...family.prefix.slice(0, -1).split("."), ...keySegments(spec.family.key, family.depth)!];
  };
  return { fixed, families, specFor, treeSegments };
}
