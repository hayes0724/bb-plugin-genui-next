// The one lookup from an appearance path to its rules: `specFor`. Every entry
// point that reads, writes, validates or publishes a path goes through it, so
// a fixed path and a family path (one setting per ID, such as
// `genui.components.<id>`) are handled alike everywhere.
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

/** One path a layer may hold: a settings leaf or a reference slot. */
export interface PathSpec {
  path: string;
  schema: z.ZodType;
  default: unknown;
  /** Defaults to `themed`. */
  kind?: PathKind;
  /**
   * Set for a reference slot (selected media, a font asset). A non-null value
   * names something in another table; `exists` checks it inside the reading or
   * writing transaction. A slot whose asset is missing resolves to `null`, its
   * plain fallback, and never to a lower layer.
   */
  slot?: { exists(db: Database.Database, value: unknown): boolean };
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
}

/** What `specFor` returns: the rules for one concrete path. */
export interface ResolvedPath {
  path: string;
  schema: z.ZodType;
  kind: PathKind;
  /** Whether the store resolves a default (fixed paths) or leaves the path out (families). */
  hasDefault: boolean;
  default?: unknown;
  slot?: PathSpec["slot"];
  /** Set for a family path. */
  family?: { prefix: string; key: string };
}

export interface PathLookup {
  /** The rules for `path`, or undefined when no fixed path or family accepts it. */
  specFor(path: string): ResolvedPath | undefined;
  /** The fixed paths, in registry order. */
  readonly fixed: readonly ResolvedPath[];
}

export function createPathLookup(paths: readonly PathSpec[], families: readonly PathFamily[] = []): PathLookup {
  const fixed = paths.map(
    (spec): ResolvedPath => ({
      path: spec.path,
      schema: spec.schema,
      kind: spec.kind ?? "themed",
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
  return {
    fixed,
    specFor(path) {
      const known = byPath.get(path);
      if (known !== undefined) return known;
      const family = families.find((candidate) => path.startsWith(candidate.prefix));
      if (family === undefined) return undefined;
      const key = path.slice(family.prefix.length);
      if (!family.key.safeParse(key).success) return undefined;
      return {
        path,
        schema: family.value(key),
        kind: family.kind ?? "themed",
        hasDefault: false,
        family: { prefix: family.prefix, key },
      };
    },
  };
}
