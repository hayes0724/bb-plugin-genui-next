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
// Top-level asset declarations (a preset's `clip`, for example) are registered
// beside the groups as PresetAsset entries (features/presets.ts); a key no
// declaration names is refused by the strict validator. A preset's themeId is
// the theme's local id in its package manifest, in BB's manifest form.
//
// Theme plugins answer `preset.get` with a versioned envelope around the
// preset (presetEnvelopeValidator, presetEnvelopeJsonSchema); the caller's
// lenient reading of answers is features/contract/envelope.ts.
//
// Shared by the server and the app bundle: no Node or SDK runtime imports.
import { z } from "zod";
import { invalidValues, type AnySettingsGroup, type Leaf } from "./descriptor";

export const PRESET_VERSION = 2;
export const ENVELOPE_VERSION = 1;

/** The files `contractFiles` produces, relative to the repository root. */
export const CONTRACT_FILES = [
  "contract/preset.schema.json",
  "contract/preset-envelope.schema.json",
  "contract/settings.json",
  "contract/fixtures/round-trip.json",
  "contract/fixtures/invalid.json",
] as const;

export interface Preset {
  version: typeof PRESET_VERSION;
  themeId: string;
  /** Owner → leaves; dotted keys nest. Omitted owners and leaves inherit. */
  settings?: Record<string, Record<string, unknown>>;
  /** Declared assets by key (PresetAsset); an omitted one inherits and null clears. */
  [asset: string]: unknown;
}

/** One file or URL a preset's asset value points at. */
export interface AssetReference {
  /** Stable within the preset, e.g. `clip`; the digest keys asset identities by it. */
  id: string;
  kind: "file" | "url";
  /** A `./`-relative path inside the theme package, or an http(s) URL. */
  location: string;
}

/**
 * A top-level asset declaration, such as the background's `clip`. Its value is
 * either null (clear) or an object `schema` accepts; omitted, it inherits.
 */
export interface PresetAsset {
  key: string;
  /** The settings owner whose feature imports and selects the asset. */
  owner: string;
  title: string;
  description: string;
  /** The strict value schema, null included. */
  schema: z.ZodType;
  /** The same rules for authors, null included. */
  jsonSchema: JsonObject;
  /** The keys an object value may hold; a reader reports others as unsupported paths instead of refusing the value. */
  objectKeys: readonly string[];
  /** The files and URLs a valid value names. */
  references(value: unknown): AssetReference[];
  /** A valid, non-null value for the round-trip fixture. */
  example: unknown;
  /** Values the schema must refuse. */
  invalid: readonly unknown[];
  /** Version 1 presets used null to mean "no asset"; when set, a v1 null is read as omitted rather than as clear. */
  v1NullMeansOmitted?: boolean;
}

// ---- Theme ids -----------------------------------------------------------------

/** BB's manifest theme id rule (a local id, not the `plugin:<pluginId>:<id>` form). */
const LOCAL_THEME_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const LOCAL_THEME_ID_MAX = 64;

export const localThemeIdSchema = z.string().max(LOCAL_THEME_ID_MAX).regex(LOCAL_THEME_ID);

export function isLocalThemeId(value: unknown): value is string {
  return localThemeIdSchema.safeParse(value).success;
}

const localThemeIdJsonSchema = {
  type: "string",
  minLength: 1,
  maxLength: LOCAL_THEME_ID_MAX,
  pattern: LOCAL_THEME_ID.source,
  description: "The theme's local id in its package manifest.",
};

/** Values by leaf path, e.g. `{ "background.glass": 0.5 }`. */
export type LeafValues = Readonly<Record<string, unknown>>;

type JsonObject = { [key: string]: unknown };

/** A group's leaves as a tree: dotted keys become nested objects. */
export type SettingsTree = Map<string, Leaf | SettingsTree>;
type Tree = SettingsTree;

export function treeOf(group: AnySettingsGroup): Tree {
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

const DOCUMENT_KEYS: readonly string[] = ["version", "themeId", "settings"];

function checkAssets(assets: readonly PresetAsset[]): void {
  const keys = new Set<string>();
  for (const asset of assets) {
    if (DOCUMENT_KEYS.includes(asset.key)) throw new Error(`An asset declaration uses the preset's own key ${asset.key}.`);
    if (keys.has(asset.key)) throw new Error(`Two asset declarations use the key ${asset.key}.`);
    keys.add(asset.key);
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

/** The strict validator for a version 2 preset: its settings and declared assets. Every leaf and asset is optional. */
export function presetValidator(
  groups: readonly AnySettingsGroup[],
  assets: readonly PresetAsset[] = [],
): z.ZodType<Preset> {
  checkGroups(groups);
  checkAssets(assets);
  return z.strictObject({
    version: z.literal(PRESET_VERSION),
    themeId: localThemeIdSchema,
    settings: z
      .strictObject(Object.fromEntries(groups.map((group) => [group.owner, treeValidator(treeOf(group)).optional()])))
      .optional(),
    ...Object.fromEntries(assets.map((asset) => [asset.key, asset.schema.optional()])),
  }) as unknown as z.ZodType<Preset>;
}

/**
 * The strict validator for a `preset.get` answer: `ok` with a preset whose
 * themeId matches the envelope's, `none`, or `unavailable` with a stable reason.
 */
export function presetEnvelopeValidator(
  groups: readonly AnySettingsGroup[],
  assets: readonly PresetAsset[] = [],
): z.ZodType<PresetEnvelope> {
  const preset = presetValidator(groups, assets);
  const base = { envelopeVersion: z.literal(ENVELOPE_VERSION), themeId: localThemeIdSchema };
  return z
    .discriminatedUnion("status", [
      z.strictObject({ ...base, status: z.literal("ok"), preset }),
      z.strictObject({ ...base, status: z.literal("none") }),
      z.strictObject({
        ...base,
        status: z.literal("unavailable"),
        reason: z.string().regex(REASON),
        path: z.string().min(1).optional(),
        message: z.string().optional(),
      }),
    ])
    .refine((envelope) => envelope.status !== "ok" || envelope.preset.themeId === envelope.themeId, {
      message: "The preset's themeId differs from the envelope's.",
      path: ["preset", "themeId"],
    }) as unknown as z.ZodType<PresetEnvelope>;
}

/** A stable reason: lower snake case. */
const REASON = /^[a-z][a-z0-9_]*$/;

export type PresetEnvelope =
  | { envelopeVersion: typeof ENVELOPE_VERSION; themeId: string; status: "ok"; preset: Preset }
  | { envelopeVersion: typeof ENVELOPE_VERSION; themeId: string; status: "none" }
  | {
      envelopeVersion: typeof ENVELOPE_VERSION;
      themeId: string;
      status: "unavailable";
      reason: string;
      path?: string;
      message?: string;
    };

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
export function presetJsonSchema(groups: readonly AnySettingsGroup[], assets: readonly PresetAsset[] = []): JsonObject {
  checkGroups(groups);
  checkAssets(assets);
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
      themeId: localThemeIdJsonSchema,
      settings: {
        type: "object",
        additionalProperties: false,
        properties: Object.fromEntries(groups.map((group) => [group.owner, treeJsonSchema(treeOf(group), group.title)])),
      },
      ...Object.fromEntries(
        assets.map((asset) => [asset.key, { title: asset.title, description: asset.description, ...asset.jsonSchema }]),
      ),
    },
  };
}

/** The author's JSON Schema for a `preset.get` answer (presetEnvelopeValidator). */
export function presetEnvelopeJsonSchema(
  groups: readonly AnySettingsGroup[],
  assets: readonly PresetAsset[] = [],
): JsonObject {
  const { $schema, $comment, ...preset } = presetJsonSchema(groups, assets);
  const base = (status: string) => ({
    envelopeVersion: { const: ENVELOPE_VERSION },
    themeId: localThemeIdJsonSchema,
    status: { const: status },
  });
  return {
    $schema,
    $comment,
    title: "GenUI Next preset.get answer",
    description:
      "A theme's answer to preset.get: ok with the preset, none when the theme has no preset, or unavailable with a stable reason. The preset's themeId must equal the envelope's.",
    oneOf: [
      {
        type: "object",
        additionalProperties: false,
        required: ["envelopeVersion", "themeId", "status", "preset"],
        properties: { ...base("ok"), preset },
      },
      {
        type: "object",
        additionalProperties: false,
        required: ["envelopeVersion", "themeId", "status"],
        properties: base("none"),
      },
      {
        type: "object",
        additionalProperties: false,
        required: ["envelopeVersion", "themeId", "status", "reason"],
        properties: {
          ...base("unavailable"),
          reason: { type: "string", pattern: REASON.source, description: "A stable, lower snake case reason." },
          path: { type: "string", minLength: 1, description: "The preset field at fault, dotted." },
          message: { type: "string" },
        },
      },
    ],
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

export interface InventoryAsset {
  key: string;
  owner: string;
  title: string;
  description: string;
}

/** Every registered leaf and asset declaration, for inspection by people, the CLI and theme tooling. */
export function settingsInventory(
  groups: readonly AnySettingsGroup[],
  assets: readonly PresetAsset[] = [],
): { version: number; leaves: InventoryLeaf[]; assets: InventoryAsset[] } {
  checkGroups(groups);
  checkAssets(assets);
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
  return {
    version: PRESET_VERSION,
    leaves,
    assets: assets.map(({ key, owner, title, description }) => ({ key, owner, title, description })),
  };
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

/**
 * One preset per invalid value of every leaf and asset declaration; each must
 * be refused, at `settings.<path>` for a leaf and at the key for an asset.
 */
export function invalidPresetCases(
  groups: readonly AnySettingsGroup[],
  assets: readonly PresetAsset[] = [],
): Array<{ path: string; value: unknown; preset: Preset }> {
  checkAssets(assets);
  return [
    ...[...leafIndex(groups).values()].flatMap((leaf) =>
      invalidValues(leaf).map((value) => ({
        path: leaf.path,
        value,
        preset: presetFromValues(groups, "invalid", { [leaf.path]: value }),
      })),
    ),
    ...assets.flatMap((asset) =>
      asset.invalid.map((value) => ({
        path: asset.key,
        value,
        preset: { version: PRESET_VERSION, themeId: "invalid", [asset.key]: value } as Preset,
      })),
    ),
  ];
}

// ---- Vendored files ------------------------------------------------------------

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

/**
 * The vendored contract. `samples` holds one valid, non-default value per leaf
 * (from the features' round-trip fixtures); the round-trip fixture sets them all.
 */
export function contractFiles(
  groups: readonly AnySettingsGroup[],
  samples: LeafValues,
  assets: readonly PresetAsset[] = [],
): Record<string, string> {
  const index = leafIndex(groups);
  checkAssets(assets);
  for (const asset of assets) {
    if (asset.example === null || !asset.schema.safeParse(asset.example).success) {
      throw new Error(`The example for the asset ${asset.key} is not an allowed, non-null value.`);
    }
    const accepted = asset.invalid.filter((value) => asset.schema.safeParse(value).success);
    if (accepted.length > 0) throw new Error(`The asset ${asset.key} accepts values listed as invalid: ${JSON.stringify(accepted)}.`);
  }
  const missing = [...index.keys()].filter((path) => !Object.hasOwn(samples, path));
  if (missing.length > 0) throw new Error(`No round-trip sample for ${missing.join(", ")}.`);
  for (const [path, value] of Object.entries(samples)) {
    const leaf = index.get(path);
    if (leaf === undefined) throw new Error(`A round-trip sample names ${path}, which no group registered.`);
    if (!leaf.schema.safeParse(value).success) throw new Error(`The round-trip sample for ${path} is not allowed.`);
  }
  return {
    "contract/preset.schema.json": json(presetJsonSchema(groups, assets)),
    "contract/preset-envelope.schema.json": json(presetEnvelopeJsonSchema(groups, assets)),
    "contract/settings.json": json(settingsInventory(groups, assets)),
    "contract/fixtures/round-trip.json": json({
      ...presetFromValues(groups, "round-trip", samples),
      ...Object.fromEntries(assets.map((asset) => [asset.key, asset.example])),
    }),
    "contract/fixtures/invalid.json": json(invalidPresetCases(groups, assets)),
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
