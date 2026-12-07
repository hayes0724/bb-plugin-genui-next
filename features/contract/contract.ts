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
// Preset sections (PresetSection) register settings a preset may carry that
// have no editor leaf of their own: fixed paths, and families of one path per
// ID such as `genui.components.<id>`. A family is one record node in the tree,
// keyed by the whole ID, never split at its dots. Every path, leaf or section,
// maps to the tree through one lookup (registryLookup: specFor and
// treeSegments), the same one the appearance store resolves with.
//
// Shared by the server and the app bundle: no Node or SDK runtime imports.
import { z } from "zod";
import { createPathLookup, type PathFamily, type PathLookup, type PathSpec } from "../appearance/lookup";
import { invalidValues, type AnySettingsGroup, type Leaf } from "./descriptor";
import { packsEnvelopeJsonSchema, packsInvalidSamples, packsOkSample } from "./packs";

export const PRESET_VERSION = 2;
export const ENVELOPE_VERSION = 1;

/** The files `contractFiles` produces, relative to the repository root. */
export const CONTRACT_FILES = [
  "contract/preset.schema.json",
  "contract/preset-envelope.schema.json",
  "contract/settings.json",
  "contract/fixtures/round-trip.json",
  "contract/fixtures/invalid.json",
  "contract/packs-envelope.schema.json",
  "contract/fixtures/packs-ok.json",
  "contract/fixtures/packs-invalid.json",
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

/** A fixed path a section registers; `path` starts with the section's owner. */
export interface SectionPath extends PathSpec {
  title: string;
  /** The author's JSON Schema for the value. */
  jsonSchema: JsonObject;
  /** A valid value other than the default, for the round-trip fixture. */
  sample: unknown;
  /** Values every validator must refuse. */
  invalid: readonly unknown[];
}

/** A family a section registers; `prefix` starts with the section's owner. */
export interface SectionFamily extends PathFamily {
  title: string;
  /** The author's JSON Schema for the family's record node. */
  jsonSchema: JsonObject;
  /** Valid entries of the record node, for the round-trip fixture. */
  sample: Readonly<Record<string, unknown>>;
  /** Record nodes every validator must refuse: a malformed key, or a key with a bad value. */
  invalid: readonly Readonly<Record<string, unknown>>[];
}

/** Settings a preset may carry under `settings.<owner>` beyond the editor leaves. */
export interface PresetSection {
  owner: string;
  title: string;
  paths: readonly SectionPath[];
  families: readonly SectionFamily[];
}

/** A family's record node in a settings tree. */
export class FamilyNode {
  constructor(readonly family: SectionFamily) {}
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

/** An owner's settings as a tree: dotted keys become nested objects; a family is one record node. */
export type SettingsTree = Map<string, Leaf | SectionPath | FamilyNode | SettingsTree>;
type Tree = SettingsTree;
type TreeNode = Leaf | SectionPath | FamilyNode | Tree;

function place(root: Tree, segments: readonly string[], node: Exclude<TreeNode, Tree>): void {
  let at = root;
  for (const segment of segments.slice(0, -1)) {
    let child = at.get(segment);
    if (child === undefined) {
      child = new Map();
      at.set(segment, child);
    }
    at = child as Tree;
  }
  at.set(segments.at(-1)!, node);
}

export function treeOf(group: AnySettingsGroup): Tree {
  const root: Tree = new Map();
  for (const leaf of group.list) place(root, leaf.key.split("."), leaf);
  return root;
}

/** A section's tree, below its owner: fixed paths split at every dot, each family one record node. */
export function sectionTree(section: PresetSection): Tree {
  const root: Tree = new Map();
  const below = (path: string) => path.slice(section.owner.length + 1).split(".");
  for (const path of section.paths) place(root, below(path.path), path);
  for (const family of section.families) place(root, below(family.prefix.slice(0, -1)), new FamilyNode(family));
  return root;
}

/** Each owner's tree, groups first, in registry order. */
export function ownerTrees(
  groups: readonly AnySettingsGroup[],
  sections: readonly PresetSection[] = [],
): Array<{ owner: string; title: string; tree: Tree }> {
  checkGroups(groups, sections);
  return [
    ...groups.map((group) => ({ owner: group.owner, title: group.title, tree: treeOf(group) })),
    ...sections.map((section) => ({ owner: section.owner, title: section.title, tree: sectionTree(section) })),
  ];
}

/**
 * The one lookup over every path a preset may set: each leaf, each section
 * path and each section family. specFor checks a value; treeSegments places a
 * path in the settings tree (`settings.<segments>`).
 */
export function registryLookup(groups: readonly AnySettingsGroup[], sections: readonly PresetSection[] = []): PathLookup {
  checkGroups(groups, sections);
  return createPathLookup(
    [
      ...groups.flatMap((group) => group.list.map((leaf): PathSpec => ({ path: leaf.path, schema: leaf.schema, default: leaf.default }))),
      ...sections.flatMap((section) => section.paths),
    ],
    sections.flatMap((section) => section.families),
  );
}

function checkGroups(groups: readonly AnySettingsGroup[], sections: readonly PresetSection[] = []): void {
  const owners = new Set<string>();
  for (const { owner } of [...groups, ...sections]) {
    if (owners.has(owner)) throw new Error(`Two settings groups are owned by ${owner}.`);
    owners.add(owner);
  }
  for (const section of sections) {
    for (const path of [...section.paths.map((entry) => entry.path), ...section.families.map((family) => family.prefix)]) {
      if (!path.startsWith(`${section.owner}.`)) throw new Error(`Section ${section.owner} registers ${path} outside its owner.`);
    }
  }
}

/** A family record node's entries as paths: a depth 2 family nests a second level. Null where a level is not an object. */
export function familyEntries(
  family: SectionFamily,
  node: Readonly<Record<string, unknown>>,
): Array<{ key: string; segments: string[]; value: unknown } | { key: string; segments: string[]; notObject: true }> {
  const out: Array<{ key: string; segments: string[]; value: unknown } | { key: string; segments: string[]; notObject: true }> = [];
  for (const [first, value] of Object.entries(node)) {
    if ((family.depth ?? 1) === 1) {
      out.push({ key: first, segments: [first], value });
      continue;
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      out.push({ key: first, segments: [first], notObject: true });
      continue;
    }
    for (const [second, inner] of Object.entries(value)) out.push({ key: `${first}.${second}`, segments: [first, second], value: inner });
  }
  return out;
}

/** The strict validator of a family's record node: every key and value through specFor. */
function familyValidator(family: SectionFamily, lookup: PathLookup): z.ZodType {
  return z.record(z.string(), z.unknown()).superRefine((node, ctx) => {
    for (const entry of familyEntries(family, node)) {
      if ("notObject" in entry) {
        ctx.addIssue({ code: "custom", path: entry.segments, message: `${entry.key} must be an object.` });
        continue;
      }
      const spec = lookup.specFor(`${family.prefix}${entry.key}`);
      if (spec === undefined) {
        ctx.addIssue({ code: "custom", path: entry.segments, message: `${entry.key} is not a ${family.title} key.` });
        continue;
      }
      const parsed = spec.presetSchema.safeParse(entry.value);
      if (!parsed.success) ctx.addIssue({ code: "custom", path: entry.segments, message: parsed.error.issues[0]?.message ?? "Not allowed." });
    }
  });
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

/** Every section path and family sample, by path; what the round-trip fixture sets for sections. */
export function sectionSamples(sections: readonly PresetSection[]): Record<string, unknown> {
  const samples: Record<string, unknown> = {};
  for (const section of sections) {
    for (const path of section.paths) samples[path.path] = path.sample;
    for (const family of section.families) {
      for (const entry of familyEntries(family, family.sample)) {
        if (!("notObject" in entry)) samples[`${family.prefix}${entry.key}`] = entry.value;
      }
    }
  }
  return samples;
}

// ---- Validator ---------------------------------------------------------------

function treeValidator(tree: Tree, lookup: PathLookup): z.ZodType {
  return z.strictObject(
    Object.fromEntries(
      [...tree].map(([name, node]) => [
        name,
        (node instanceof Map
          ? treeValidator(node, lookup)
          : node instanceof FamilyNode
            ? familyValidator(node.family, lookup)
            : lookup.specFor(node.path)!.presetSchema
        ).optional(),
      ]),
    ),
  );
}

/** The strict validator for a version 2 preset: its settings and declared assets. Every leaf and asset is optional. */
export function presetValidator(
  groups: readonly AnySettingsGroup[],
  assets: readonly PresetAsset[] = [],
  sections: readonly PresetSection[] = [],
): z.ZodType<Preset> {
  checkAssets(assets);
  const lookup = registryLookup(groups, sections);
  return z.strictObject({
    version: z.literal(PRESET_VERSION),
    themeId: localThemeIdSchema,
    settings: z
      .strictObject(
        Object.fromEntries(ownerTrees(groups, sections).map(({ owner, tree }) => [owner, treeValidator(tree, lookup).optional()])),
      )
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
  sections: readonly PresetSection[] = [],
): z.ZodType<PresetEnvelope> {
  const preset = presetValidator(groups, assets, sections);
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
    case "family":
      return { oneOf: [{ type: "null" }, { ...leaf.name.json }], ...common };
  }
}

function nodeJsonSchema(node: TreeNode): JsonObject {
  if (node instanceof Map) return treeJsonSchema(node);
  if (node instanceof FamilyNode) return { title: node.family.title, ...node.family.jsonSchema };
  if ("jsonSchema" in node) return { title: node.title, ...node.jsonSchema, default: node.default };
  return leafJsonSchema(node);
}

function treeJsonSchema(tree: Tree, title?: string): JsonObject {
  return {
    type: "object",
    ...(title === undefined ? {} : { title }),
    additionalProperties: false,
    properties: Object.fromEntries([...tree].map(([name, node]) => [name, nodeJsonSchema(node)])),
  };
}

/** The author's JSON Schema (draft 2020-12) for a version 2 preset. */
export function presetJsonSchema(
  groups: readonly AnySettingsGroup[],
  assets: readonly PresetAsset[] = [],
  sections: readonly PresetSection[] = [],
): JsonObject {
  checkAssets(assets);
  const trees = ownerTrees(groups, sections);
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
        properties: Object.fromEntries(trees.map(({ owner, title, tree }) => [owner, treeJsonSchema(tree, title)])),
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
  sections: readonly PresetSection[] = [],
): JsonObject {
  const { $schema, $comment, ...preset } = presetJsonSchema(groups, assets, sections);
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

/** A section's setting: a fixed path, or a family (`path` ends with `<id>`). */
export interface InventorySectionPath {
  path: string;
  owner: string;
  title: string;
  /** personal: the person's choice outranks a theme's; themed: a theme's edits layer holds it. */
  kind: "themed" | "personal";
  family: boolean;
  default?: unknown;
}

/** Every registered leaf and asset declaration, for inspection by people, the CLI and theme tooling. */
export function settingsInventory(
  groups: readonly AnySettingsGroup[],
  assets: readonly PresetAsset[] = [],
  sections: readonly PresetSection[] = [],
): { version: number; leaves: InventoryLeaf[]; assets: InventoryAsset[]; sections?: InventorySectionPath[] } {
  checkGroups(groups, sections);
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
  const sectionPaths = sections.flatMap((section): InventorySectionPath[] => [
    ...section.paths.map((path) => ({
      path: path.path,
      owner: section.owner,
      title: path.title,
      kind: path.kind ?? "themed",
      family: false,
      default: path.default,
    })),
    ...section.families.map((family) => ({
      path: `${family.prefix}<id>`,
      owner: section.owner,
      title: family.title,
      kind: family.kind ?? "themed",
      family: true,
    })),
  ]);
  return {
    version: PRESET_VERSION,
    leaves,
    assets: assets.map(({ key, owner, title, description }) => ({ key, owner, title, description })),
    ...(sections.length === 0 ? {} : { sections: sectionPaths }),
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

/**
 * A sparse preset holding `values`, in registry order (family paths sorted
 * after the fixed ones). Throws on a path nothing registered.
 */
export function presetFromValues(
  groups: readonly AnySettingsGroup[],
  themeId: string,
  values: LeafValues,
  sections: readonly PresetSection[] = [],
): Preset {
  const lookup = registryLookup(groups, sections);
  const unknown = Object.keys(values).filter((path) => lookup.specFor(path) === undefined);
  if (unknown.length > 0) throw new Error(`No settings leaf is registered at ${unknown.join(", ")}.`);
  const fixed = lookup.fixed.map((spec) => spec.path).filter((path) => Object.hasOwn(values, path));
  const familyPaths = Object.keys(values)
    .filter((path) => lookup.specFor(path)!.family !== undefined)
    .sort();
  const settings: Record<string, Record<string, unknown>> = {};
  for (const path of [...fixed, ...familyPaths]) setIn(settings, lookup.treeSegments(path)!, values[path]);
  return Object.keys(settings).length === 0
    ? { version: PRESET_VERSION, themeId }
    : { version: PRESET_VERSION, themeId, settings };
}

/**
 * A validated preset's values as one patch per owner, keyed by the path below
 * the owner (a leaf's key; a family's `<family>.<id>`). Owners with no values
 * are left out.
 */
export function presetValues(
  groups: readonly AnySettingsGroup[],
  preset: Preset,
  sections: readonly PresetSection[] = [],
): Record<string, Record<string, unknown>> {
  const lookup = registryLookup(groups, sections);
  const patches: Record<string, Record<string, unknown>> = {};
  const put = (path: string, value: unknown) => {
    const owner = path.slice(0, path.indexOf("."));
    (patches[owner] ??= {})[path.slice(owner.length + 1)] = value;
  };
  for (const spec of lookup.fixed) {
    const value = getIn(preset.settings, lookup.treeSegments(spec.path)!);
    if (value !== undefined) put(spec.path, value);
  }
  for (const section of sections) {
    for (const family of section.families) {
      const node = getIn(preset.settings, family.prefix.slice(0, -1).split("."));
      if (typeof node !== "object" || node === null) continue;
      for (const entry of familyEntries(family, node as Record<string, unknown>)) {
        if (!("notObject" in entry) && lookup.specFor(`${family.prefix}${entry.key}`) !== undefined) {
          put(`${family.prefix}${entry.key}`, entry.value);
        }
      }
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
  sections: readonly PresetSection[] = [],
): Array<{ path: string; value: unknown; preset: Preset }> {
  checkAssets(assets);
  const lookup = registryLookup(groups, sections);
  const withSettings = (segments: readonly string[], value: unknown): Preset => {
    const settings: Record<string, Record<string, unknown>> = {};
    setIn(settings, segments, value);
    return { version: PRESET_VERSION, themeId: "invalid", settings };
  };
  return [
    ...[...leafIndex(groups).values()].flatMap((leaf) =>
      invalidValues(leaf).map((value) => ({
        path: leaf.path,
        value,
        preset: presetFromValues(groups, "invalid", { [leaf.path]: value }),
      })),
    ),
    ...sections.flatMap((section) => [
      ...section.paths.flatMap((path) =>
        path.invalid.map((value) => ({ path: path.path, value, preset: withSettings(lookup.treeSegments(path.path)!, value) })),
      ),
      ...section.families.flatMap((family) =>
        family.invalid.map((node) => {
          const prefix = family.prefix.slice(0, -1);
          return { path: `${prefix}.${Object.keys(node)[0]}`, value: node, preset: withSettings(prefix.split("."), node) };
        }),
      ),
    ]),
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
  sections: readonly PresetSection[] = [],
): Record<string, string> {
  const index = leafIndex(groups);
  checkAssets(assets);
  const lookup = registryLookup(groups, sections);
  const sectionValues = sectionSamples(sections);
  for (const [path, value] of Object.entries(sectionValues)) {
    const spec = lookup.specFor(path);
    if (spec === undefined || !spec.presetSchema.safeParse(value).success) throw new Error(`The section sample for ${path} is not allowed.`);
  }
  for (const section of sections) {
    for (const path of section.paths) {
      // A preset carries these values, so they are checked against what the
      // preset layer may hold, which can differ from the person's layers.
      const { presetSchema } = lookup.specFor(path.path)!;
      const accepted = path.invalid.filter((value) => presetSchema.safeParse(value).success);
      if (accepted.length > 0) throw new Error(`${path.path} accepts values listed as invalid: ${JSON.stringify(accepted)}.`);
    }
  }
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
    "contract/preset.schema.json": json(presetJsonSchema(groups, assets, sections)),
    "contract/preset-envelope.schema.json": json(presetEnvelopeJsonSchema(groups, assets, sections)),
    "contract/settings.json": json(settingsInventory(groups, assets, sections)),
    "contract/fixtures/round-trip.json": json({
      ...presetFromValues(groups, "round-trip", { ...samples, ...sectionValues }, sections),
      ...Object.fromEntries(assets.map((asset) => [asset.key, asset.example])),
    }),
    "contract/fixtures/invalid.json": json(invalidPresetCases(groups, assets, sections)),
    // packs.get: how another plugin offers component packs (packs.ts).
    "contract/packs-envelope.schema.json": json(packsEnvelopeJsonSchema()),
    "contract/fixtures/packs-ok.json": json(packsOkSample()),
    "contract/fixtures/packs-invalid.json": json(packsInvalidSamples()),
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
