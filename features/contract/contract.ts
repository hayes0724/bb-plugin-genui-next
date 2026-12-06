// The settings contract, generated from the registered leaf descriptors:
//
// - presetValidator: the engine's strict Zod validator for the `settings` part
//   of a version 2 preset.
// - presetJsonSchema: the same rules as JSON Schema, for theme authors.
// - settingsInventory: every leaf with its owner, scope, surface, editor,
//   default, bounds or choices and the CLI command that sets it.
// - contractFiles: the files vendored under contract/, including a round-trip
//   fixture that sets every leaf and the invalid cases every validator must
//   refuse. A test fails when the committed files differ from these, so a
//   changed descriptor cannot ship with stale output.
//
// The top-level asset declarations (`clip`, `fonts`) are not part of this
// contract yet; until they are, the strict validator refuses them.
//
// Shared by the server and the app bundle: no Node or SDK runtime imports.
import { z } from "zod";
import { invalidValues, type AnySettingsGroup, type Leaf } from "./descriptor";

export const PRESET_VERSION = 2;

/** The files `contractFiles` produces, relative to the repository root. */
export const CONTRACT_FILES = [
  "contract/preset.schema.json",
  "contract/settings.json",
  "contract/fixtures/round-trip.json",
  "contract/fixtures/invalid.json",
] as const;

export interface Preset {
  version: typeof PRESET_VERSION;
  themeId: string;
  /** Owner → leaves; dotted keys nest. Omitted owners and leaves inherit. */
  settings?: Record<string, Record<string, unknown>>;
}

/** Values by leaf path, e.g. `{ "background.glass": 0.5 }`. */
export type LeafValues = Readonly<Record<string, unknown>>;

type JsonObject = { [key: string]: unknown };

/** A group's leaves as a tree: dotted keys become nested objects. */
type Tree = Map<string, Leaf | Tree>;

function treeOf(group: AnySettingsGroup): Tree {
  const root: Tree = new Map();
  for (const leaf of group.list) {
    const segments = leaf.key.split(".");
    let node = root;
    for (const segment of segments.slice(0, -1)) {
      let child = node.get(segment);
      if (child === undefined) {
        child = new Map();
        node.set(segment, child);
      }
      node = child as Tree;
    }
    node.set(segments.at(-1)!, leaf);
  }
  return root;
}

function checkGroups(groups: readonly AnySettingsGroup[]): void {
  const owners = new Set<string>();
  for (const group of groups) {
    if (owners.has(group.owner)) throw new Error(`Two settings groups are owned by ${group.owner}.`);
    owners.add(group.owner);
  }
}

function leafIndex(groups: readonly AnySettingsGroup[]): Map<string, Leaf> {
  checkGroups(groups);
  return new Map(groups.flatMap((group) => group.list.map((leaf) => [leaf.path, leaf] as const)));
}

// ---- Validator ---------------------------------------------------------------

function treeValidator(tree: Tree): z.ZodType {
  return z.strictObject(
    Object.fromEntries(
      [...tree].map(([name, node]) => [name, (node instanceof Map ? treeValidator(node) : node.schema).optional()]),
    ),
  );
}

/** The strict validator for a version 2 preset's settings. Every leaf is optional. */
export function presetValidator(groups: readonly AnySettingsGroup[]): z.ZodType<Preset> {
  checkGroups(groups);
  return z.strictObject({
    version: z.literal(PRESET_VERSION),
    themeId: z.string().min(1),
    settings: z
      .strictObject(Object.fromEntries(groups.map((group) => [group.owner, treeValidator(treeOf(group)).optional()])))
      .optional(),
  }) as unknown as z.ZodType<Preset>;
}

// ---- JSON Schema -------------------------------------------------------------

function leafJsonSchema(leaf: Leaf): JsonObject {
  const common = {
    title: leaf.label,
    ...(leaf.hint === undefined ? {} : { description: leaf.hint }),
    default: leaf.default,
  };
  switch (leaf.kind) {
    case "boolean":
      return { type: "boolean", ...common };
    case "choice":
      return { type: "string", enum: leaf.choices.map((choice) => choice.value), ...common };
    case "number":
      return { type: "number", minimum: leaf.min, maximum: leaf.max, ...common };
  }
}

function treeJsonSchema(tree: Tree, title?: string): JsonObject {
  return {
    type: "object",
    ...(title === undefined ? {} : { title }),
    additionalProperties: false,
    properties: Object.fromEntries(
      [...tree].map(([name, node]) => [name, node instanceof Map ? treeJsonSchema(node) : leafJsonSchema(node)]),
    ),
  };
}

/** The author's JSON Schema (draft 2020-12) for a version 2 preset. */
export function presetJsonSchema(groups: readonly AnySettingsGroup[]): JsonObject {
  checkGroups(groups);
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $comment: "Generated from the GenUI Next settings registry by `npm run contract`. Do not edit.",
    title: "GenUI Next preset",
    description: "A theme's requested GenUI Next settings. Every leaf is optional; an omitted leaf inherits.",
    type: "object",
    additionalProperties: false,
    required: ["version", "themeId"],
    properties: {
      version: { const: PRESET_VERSION },
      themeId: { type: "string", minLength: 1, description: "The theme's local id in its package manifest." },
      settings: {
        type: "object",
        additionalProperties: false,
        properties: Object.fromEntries(groups.map((group) => [group.owner, treeJsonSchema(treeOf(group), group.title)])),
      },
    },
  };
}

// ---- Inventory ---------------------------------------------------------------

export interface InventoryLeaf {
  path: string;
  owner: string;
  key: string;
  kind: Leaf["kind"];
  label: string;
  hint?: string;
  scope: Leaf["scope"];
  surface: string;
  editor: string;
  default: unknown;
  choices?: Array<{ value: string; label: string }>;
  min?: number;
  max?: number;
  step?: number;
  /** The command that sets the leaf. */
  cli: string;
}

/** Every registered leaf, for inspection by people, the CLI and theme tooling. */
export function settingsInventory(groups: readonly AnySettingsGroup[]): { version: number; leaves: InventoryLeaf[] } {
  checkGroups(groups);
  const leaves = groups.flatMap((group) =>
    group.list.map((leaf): InventoryLeaf => ({
      path: leaf.path,
      owner: leaf.owner,
      key: leaf.key,
      kind: leaf.kind,
      label: leaf.label,
      ...(leaf.hint === undefined ? {} : { hint: leaf.hint }),
      scope: leaf.scope,
      surface: leaf.surface,
      editor: leaf.editor,
      default: leaf.default,
      ...(leaf.kind === "choice" ? { choices: leaf.choices.map(({ value, label }) => ({ value, label })) } : {}),
      ...(leaf.kind === "number" ? { min: leaf.min, max: leaf.max, step: leaf.step } : {}),
      cli: `bb genui-next ${group.command(leaf.key, "<value>").join(" ")}`,
    })),
  );
  return { version: PRESET_VERSION, leaves };
}

// ---- Presets from values and back ----------------------------------------------

function setIn(target: Record<string, unknown>, segments: readonly string[], value: unknown): void {
  let node = target;
  for (const segment of segments.slice(0, -1)) {
    node[segment] ??= {};
    node = node[segment] as Record<string, unknown>;
  }
  node[segments.at(-1)!] = value;
}

function getIn(source: unknown, segments: readonly string[]): unknown {
  let node = source;
  for (const segment of segments) {
    if (typeof node !== "object" || node === null || !Object.hasOwn(node, segment)) return undefined;
    node = (node as Record<string, unknown>)[segment];
  }
  return node;
}

/** A sparse preset holding `values`, in registry order. Throws on a path no group registered. */
export function presetFromValues(groups: readonly AnySettingsGroup[], themeId: string, values: LeafValues): Preset {
  const index = leafIndex(groups);
  const unknown = Object.keys(values).filter((path) => !index.has(path));
  if (unknown.length > 0) throw new Error(`No settings leaf is registered at ${unknown.join(", ")}.`);
  const settings: Record<string, Record<string, unknown>> = {};
  for (const leaf of index.values()) {
    if (!Object.hasOwn(values, leaf.path)) continue;
    setIn(settings, [leaf.owner, ...leaf.key.split(".")], values[leaf.path]);
  }
  return Object.keys(settings).length === 0
    ? { version: PRESET_VERSION, themeId }
    : { version: PRESET_VERSION, themeId, settings };
}

/** A validated preset's values as one patch per owner, keyed by leaf key. Owners with no values are left out. */
export function presetValues(
  groups: readonly AnySettingsGroup[],
  preset: Preset,
): Record<string, Record<string, unknown>> {
  checkGroups(groups);
  const patches: Record<string, Record<string, unknown>> = {};
  for (const group of groups) {
    for (const leaf of group.list) {
      const value = getIn(preset.settings, [leaf.owner, ...leaf.key.split(".")]);
      if (value === undefined) continue;
      (patches[group.owner] ??= {})[leaf.key] = value;
    }
  }
  return patches;
}

/** One preset per invalid value of every leaf; each must be refused at `settings.<path>`. */
export function invalidPresetCases(
  groups: readonly AnySettingsGroup[],
): Array<{ path: string; value: unknown; preset: Preset }> {
  return [...leafIndex(groups).values()].flatMap((leaf) =>
    invalidValues(leaf).map((value) => ({
      path: leaf.path,
      value,
      preset: presetFromValues(groups, "invalid", { [leaf.path]: value }),
    })),
  );
}

// ---- Vendored files ------------------------------------------------------------

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

/**
 * The vendored contract. `samples` holds one valid, non-default value per leaf
 * (from the features' round-trip fixtures); the round-trip fixture sets them all.
 */
export function contractFiles(groups: readonly AnySettingsGroup[], samples: LeafValues): Record<string, string> {
  const index = leafIndex(groups);
  const missing = [...index.keys()].filter((path) => !Object.hasOwn(samples, path));
  if (missing.length > 0) throw new Error(`No round-trip sample for ${missing.join(", ")}.`);
  for (const [path, value] of Object.entries(samples)) {
    const leaf = index.get(path);
    if (leaf === undefined) throw new Error(`A round-trip sample names ${path}, which no group registered.`);
    if (!leaf.schema.safeParse(value).success) throw new Error(`The round-trip sample for ${path} is not allowed.`);
  }
  return {
    "contract/preset.schema.json": json(presetJsonSchema(groups)),
    "contract/settings.json": json(settingsInventory(groups)),
    "contract/fixtures/round-trip.json": json(presetFromValues(groups, "round-trip", samples)),
    "contract/fixtures/invalid.json": json(invalidPresetCases(groups)),
  };
}

/** Paths whose committed text differs from the generated text, or that exist on one side only; sorted. */
export function staleContractFiles(
  generated: Readonly<Record<string, string>>,
  committed: Readonly<Record<string, string>>,
): string[] {
  const paths = new Set([...Object.keys(generated), ...Object.keys(committed)]);
  return [...paths].filter((path) => generated[path] !== committed[path]).sort();
}
