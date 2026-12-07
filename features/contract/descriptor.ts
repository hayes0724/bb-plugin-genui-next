// Settings leaf descriptors: the one place a feature declares each appearance
// setting it owns. A leaf has a typed value, a default, an owner, a scope, the
// surface it changes, the editor that owns it and the labels that editor shows.
// The feature's storage schema, its CLI parsing, the preset validator, the
// author JSON Schema and the inventory under contract/ are all derived from
// these descriptors (see contract.ts), so they cannot drift apart.
//
// Shared by the server and the app bundle: no Node or SDK runtime imports.
import { z } from "zod";

/**
 * Where a leaf's value applies. Every engine appearance choice is app-wide;
 * device constraints (reduced motion, a missing font) resolve at display time
 * and never change the stored value.
 */
export type LeafScope = "app";

export interface LeafChoice<C extends string = string> {
  value: C;
  /** What the editor shows for this choice. */
  label: string;
}

interface LeafCommon<T> {
  /** The control's label in the owning editor and the row name in Theme. */
  label: string;
  /** One line under the control; also the description in the author schema. */
  hint?: string;
  /** The part of BB this leaf changes, for inspection and docs. */
  surface: string;
  /** Defaults to "app", the only scope today. */
  scope?: LeafScope;
  /** The factory value on a fresh install. */
  default: T;
}

export interface BooleanLeafSpec extends LeafCommon<boolean> {
  kind: "boolean";
}

export interface ChoiceLeafSpec<C extends string = string> extends LeafCommon<C> {
  kind: "choice";
  choices: readonly LeafChoice<C>[];
}

export interface NumberLeafSpec extends LeafCommon<number> {
  kind: "number";
  min: number;
  max: number;
  /** The editor control's step; stored values may fall between steps. */
  step: number;
}

/**
 * A family name, or null for BB's own stack. The feature supplies the name
 * rule twice, as Zod and as the same rule in JSON Schema, so the descriptor
 * stays free of any one feature's rules.
 */
export interface FamilyLeafSpec extends LeafCommon<string | null> {
  kind: "family";
  name: { schema: z.ZodType<string>; json: Readonly<Record<string, unknown>> };
}

/** The CLI text that sets a family leaf to null, BB's own stack. */
export const FAMILY_DEFAULT_TEXT = "default";

/** A leaf as a feature declares it. Adding a kind means one more case in each switch below. */
export type LeafSpec = BooleanLeafSpec | ChoiceLeafSpec | NumberLeafSpec | FamilyLeafSpec;

export type LeafValue<L extends LeafSpec> = L["default"];

/** A switch: `true`/`false`. */
export function booleanLeaf(spec: Omit<BooleanLeafSpec, "kind">): BooleanLeafSpec {
  return { kind: "boolean", ...spec };
}

/** One of a fixed list of strings; the value type is the union of the choices. */
export function choiceLeaf<const C extends string>(
  spec: Omit<ChoiceLeafSpec<C>, "kind" | "default"> & { default: NoInfer<C> },
): ChoiceLeafSpec<C> {
  return { kind: "choice", ...spec };
}

/** A number in an inclusive range; the editor shows a slider with `step`. */
export function numberLeaf(spec: Omit<NumberLeafSpec, "kind">): NumberLeafSpec {
  return { kind: "number", ...spec };
}

/** A family name or null (BB's stack); the editor shows a combobox of families. */
export function familyLeaf(spec: Omit<FamilyLeafSpec, "kind">): FamilyLeafSpec {
  return { kind: "family", ...spec };
}

/** A leaf bound to its group: what every consumer of the registry reads. */
export type Leaf<L extends LeafSpec = LeafSpec> = L & {
  /** The owning feature, the first segment of `path` and the key under `settings` in a preset. */
  readonly owner: string;
  /** The leaf's name inside its feature; dots nest it in a preset (`style.density`). */
  readonly key: string;
  /** `owner.key`, the leaf's address everywhere outside the feature. */
  readonly path: string;
  /** The id of the settings detail view that edits this leaf (`settingsViews` in features/app.ts). */
  readonly editor: string;
  readonly scope: LeafScope;
  readonly schema: z.ZodType<LeafValue<L>>;
};

type LeafRecord = Record<string, LeafSpec>;

export interface SettingsGroupSpec<Leaves extends LeafRecord> {
  /** The feature name: lower camel case, the same as its RPC and CLI prefix. */
  owner: string;
  /** The group heading in the author schema and in Theme. */
  title: string;
  /** The id of the settings detail view that edits these leaves (`settingsViews` in features/app.ts). */
  editor: string;
  /** The leaves in display order. */
  leaves: Leaves;
  /**
   * The CLI arguments after `bb genui-next` that set one leaf to `value`, for
   * example `["background", "set", "glass", "0.5"]`. Used by the round-trip
   * tests and printed in the inventory.
   */
  setCommand: (key: string, value: string) => readonly string[];
}

export type ParsedText = { ok: true; value: unknown } | { ok: false; message: string };

type Shape<Leaves extends LeafRecord> = { [K in keyof Leaves]: z.ZodType<LeafValue<Leaves[K]>> };

export interface SettingsGroup<Leaves extends LeafRecord = LeafRecord> {
  readonly owner: string;
  readonly title: string;
  readonly editor: string;
  readonly leaves: { readonly [K in keyof Leaves]: Leaf<Leaves[K]> };
  /** Every leaf in registration order. */
  readonly list: readonly Leaf[];
  readonly keys: ReadonlyArray<keyof Leaves & string>;
  /** Factory values, frozen, in registration order. */
  readonly defaults: Readonly<{ [K in keyof Leaves]: LeafValue<Leaves[K]> }>;
  /** Every leaf required, nothing else allowed. */
  readonly schema: z.ZodObject<Shape<Leaves>, z.core.$strict>;
  /** Any subset of the leaves, nothing else allowed. */
  readonly patchSchema: z.ZodObject<{ [K in keyof Leaves]: z.ZodOptional<Shape<Leaves>[K]> }, z.core.$strict>;
  /** The CLI arguments that set `key` to `value`. */
  command(key: string, value: string): string[];
  /**
   * Turns a CLI argument into the value to validate: booleans and numbers are
   * coerced, choices pass through as text, and a family's `default` is null. The range and the choice list are
   * the schema's to check, so its message is the one people see.
   */
  parseText(key: string, raw: string): ParsedText;
}

/** Any registered group, whatever its leaves. */
export type AnySettingsGroup = SettingsGroup<any>;

/** The stored values of a group: `SettingsValues<typeof backgroundSettings>`. */
export type SettingsValues<G extends AnySettingsGroup> = { -readonly [K in keyof G["defaults"]]: G["defaults"][K] };

const OWNER_PATTERN = /^[a-z][A-Za-z0-9]*$/;
const KEY_PATTERN = /^[a-z][A-Za-z0-9]*(\.[a-z][A-Za-z0-9]*)*$/;

function leafSchema(leaf: LeafSpec): z.ZodType {
  switch (leaf.kind) {
    case "boolean":
      return z.boolean();
    case "choice":
      return z.enum(leaf.choices.map((choice) => choice.value) as [string, ...string[]]);
    case "number":
      return z.number().min(leaf.min).max(leaf.max);
    case "family":
      return leaf.name.schema.nullable();
  }
}

function checkLeaf(path: string, leaf: LeafSpec): void {
  const fail = (what: string) => {
    throw new Error(`Settings leaf ${path}: ${what}.`);
  };
  if (leaf.label.trim() === "") fail("label is empty");
  if (leaf.surface.trim() === "") fail("surface is empty");
  if (leaf.kind === "number") {
    if (!(Number.isFinite(leaf.min) && Number.isFinite(leaf.max) && leaf.min < leaf.max)) fail("min must be below max");
    if (!(Number.isFinite(leaf.step) && leaf.step > 0)) fail("step must be positive");
  }
  if (leaf.kind === "choice") {
    const values = leaf.choices.map((choice) => choice.value);
    if (values.length === 0) fail("needs at least one choice");
    if (new Set(values).size !== values.length) fail("a choice value repeats");
    if (leaf.choices.some((choice) => choice.value === "" || choice.label.trim() === "")) fail("a choice is empty");
  }
  if (!leafSchema(leaf).safeParse(leaf.default).success) fail(`default ${JSON.stringify(leaf.default)} is not allowed`);
}

/** Declares a feature's settings. Throws on a malformed descriptor, so a bad one fails at load. */
export function defineSettings<const Leaves extends LeafRecord>(spec: SettingsGroupSpec<Leaves>): SettingsGroup<Leaves> {
  const { owner, title, editor } = spec;
  if (!OWNER_PATTERN.test(owner)) throw new Error(`Settings owner "${owner}" must be lower camel case.`);
  const entries = Object.entries(spec.leaves);
  if (entries.length === 0) throw new Error(`Settings group ${owner} needs at least one leaf.`);
  for (const [key] of entries) {
    if (!KEY_PATTERN.test(key)) throw new Error(`Settings key ${owner}.${key} must be dotted lower camel case.`);
    // "style" and "style.density" cannot both exist: a preset nests the second inside the first.
    const clash = entries.find(([other]) => other !== key && other.startsWith(`${key}.`));
    if (clash !== undefined) throw new Error(`Settings key ${owner}.${key} clashes with ${owner}.${clash[0]}.`);
  }

  const list: Leaf[] = entries.map(([key, leaf]) => {
    const path = `${owner}.${key}`;
    checkLeaf(path, leaf);
    return Object.freeze({ ...leaf, owner, key, path, editor, scope: leaf.scope ?? "app", schema: leafSchema(leaf) }) as Leaf;
  });
  const byKey = new Map(list.map((leaf) => [leaf.key, leaf]));
  const shape = Object.fromEntries(list.map((leaf) => [leaf.key, leaf.schema])) as Shape<Leaves>;

  const leafFor = (key: string): Leaf => {
    const leaf = byKey.get(key);
    if (leaf === undefined) throw new Error(`Unknown settings leaf ${owner}.${key}.`);
    return leaf;
  };

  return {
    owner,
    title,
    editor,
    leaves: Object.freeze(Object.fromEntries(list.map((leaf) => [leaf.key, leaf]))) as SettingsGroup<Leaves>["leaves"],
    list: Object.freeze(list),
    keys: Object.freeze(list.map((leaf) => leaf.key)) as SettingsGroup<Leaves>["keys"],
    defaults: Object.freeze(Object.fromEntries(list.map((leaf) => [leaf.key, leaf.default]))) as SettingsGroup<Leaves>["defaults"],
    schema: z.strictObject(shape),
    patchSchema: z.strictObject(shape).partial() as SettingsGroup<Leaves>["patchSchema"],
    command: (key, value) => [...spec.setCommand(leafFor(key).key, value)],
    parseText: (key, raw) => parseLeafText(leafFor(key), raw),
  };
}

function parseLeafText(leaf: Leaf, raw: string): ParsedText {
  switch (leaf.kind) {
    case "boolean": {
      const text = raw.trim().toLowerCase();
      if (["true", "on", "yes", "1"].includes(text)) return { ok: true, value: true };
      if (["false", "off", "no", "0"].includes(text)) return { ok: true, value: false };
      return { ok: false, message: `${leaf.key} must be true or false.` };
    }
    case "number": {
      const value = Number(raw);
      if (raw.trim() === "" || !Number.isFinite(value)) return { ok: false, message: `${leaf.key} must be a number.` };
      return { ok: true, value };
    }
    case "choice":
      return { ok: true, value: raw };
    case "family":
      return { ok: true, value: raw === FAMILY_DEFAULT_TEXT ? null : raw };
  }
}

/** The allowed values as the docs write them: `boolean`, `` `all`, `new-thread` ``, `number 0.1–1`. */
export function leafValuesText(leaf: LeafSpec): string {
  switch (leaf.kind) {
    case "boolean":
      return "boolean";
    case "choice":
      return leaf.choices.map((choice) => `\`${choice.value}\``).join(", ");
    case "number":
      return `number ${leaf.min}–${leaf.max}`;
    case "family":
      return "family name, or null for BB's stack";
  }
}

/** Drops float noise so generated fixtures read `0.05`, not `0.05000000000000002`. */
const tidy = (value: number) => Number(value.toPrecision(12));

/** JSON values the leaf must refuse wherever they arrive: wrong types, out of range, not a choice. */
export function invalidValues(leaf: LeafSpec): unknown[] {
  switch (leaf.kind) {
    case "boolean":
      return ["true", 1, null];
    case "choice": {
      const values = leaf.choices.map((choice) => choice.value);
      const candidates = ["not-a-choice", values[0]!.toUpperCase(), `${values[0]} `];
      return [...candidates.filter((value) => !values.includes(value)), 0, null];
    }
    case "number":
      return [tidy(leaf.min - leaf.step), tidy(leaf.max + leaf.step), String(leaf.default), null];
    case "family":
      return ["", 'A"B', 7, false];
  }
}

/** CLI texts the leaf must refuse. */
export function invalidTexts(leaf: LeafSpec): string[] {
  switch (leaf.kind) {
    case "boolean":
      return ["maybe"];
    case "choice":
      return invalidValues(leaf).filter((value): value is string => typeof value === "string" && value.trim() === value);
    case "number":
      return ["abc", String(tidy(leaf.min - leaf.step)), String(tidy(leaf.max + leaf.step))];
    case "family":
      return ["", 'A"B'];
  }
}
