// The appearance paths generative UI keeps, by the spec's names. Shared by the
// server and the app bundle.
//
// | Path                               | Kind     | Value                         |
// |------------------------------------|----------|-------------------------------|
// | genui.libraries                    | personal | complete list of pack IDs     |
// | genui.components.<id>              | personal | boolean                       |
// | genui.bindings.<id>                | personal | implementation ID             |
// | genui.style.<leaf>                 | themed   | the leaf's values             |
// | genui.componentStyle.<id>.<leaf>   | themed   | the leaf's values             |
//
// Selection (libraries, components, bindings) is personal: always written to
// the base, and the base outranks a theme's suggestion, so a theme switch
// never undoes a choice. Style is themed like every other appearance setting.
// SELECTION_KIND is the one place that decides it. The full appearance reset
// keeps the selection (SELECTION_RESET): it decides what agents may call, in
// every project, so it counts as participation, not look (spec, Reset row).
//
// A family key is the whole rest of the path, never split, so a contract ID
// may contain dots. `componentStyle` splits at the last dot: contract IDs end
// in `@<major>` and no leaf name has a dot.
import { z } from "zod";
import type { PathKind, ResetClass } from "../appearance/lookup";
import type { PresetSection, SectionFamily, SectionPath } from "../contract/contract";
import { BUILTIN_PACKS } from "./engine";
import {
  CONTRACT_ID_PATTERN,
  KEY_PATTERN,
  PACK_ID_PATTERN,
  STYLE_DEFAULTS,
  STYLE_LEAF_NAMES,
  STYLE_LEAVES,
  type StyleLeaf,
} from "./schema";

/** Where component and pack choices and bindings live (decision 7). */
export const SELECTION_KIND: PathKind = "personal";
/** What the full appearance reset does with the selection: kept. Style is cleared like every other look setting. */
export const SELECTION_RESET: ResetClass = "keep";

export const LIBRARIES_PATH = "genui.libraries";
export const COMPONENTS_PREFIX = "genui.components.";
export const BINDINGS_PREFIX = "genui.bindings.";
export const STYLE_PREFIX = "genui.style.";
export const COMPONENT_STYLE_PREFIX = "genui.componentStyle.";

export const componentPath = (id: string) => `${COMPONENTS_PREFIX}${id}`;
export const bindingPath = (id: string) => `${BINDINGS_PREFIX}${id}`;
export const stylePath = (leaf: StyleLeaf) => `${STYLE_PREFIX}${leaf}`;
export const componentStylePath = (id: string, leaf: StyleLeaf) => `${COMPONENT_STYLE_PREFIX}${id}.${leaf}`;

const contractIdSchema = z.string().max(96).regex(CONTRACT_ID_PATTERN);

/** A `componentStyle` key split into its contract ID and leaf, or null. */
export function splitComponentStyleKey(key: string): { id: string; leaf: StyleLeaf } | null {
  const dot = key.lastIndexOf(".");
  if (dot < 0) return null;
  const id = key.slice(0, dot);
  const leaf = key.slice(dot + 1);
  if (!contractIdSchema.safeParse(id).success || !(STYLE_LEAF_NAMES as readonly string[]).includes(leaf)) return null;
  return { id, leaf: leaf as StyleLeaf };
}

/** The packs a fresh install turns on: the built-in packs that default on. */
export const DEFAULT_LIBRARIES: readonly string[] = Object.freeze(
  BUILTIN_PACKS.filter((pack) => pack.enabledByDefault !== false).map((pack) => pack.id),
);

export const librariesSchema = z
  .array(z.string().max(96).regex(PACK_ID_PATTERN))
  .max(256)
  .refine((ids) => new Set(ids).size === ids.length, "A library is listed more than once.");

const STYLE_TITLES: Record<StyleLeaf, string> = {
  density: "Density",
  radius: "Corner radius",
  surface: "Surface",
  border: "Borders",
  accent: "Accent",
};

const contractIdJson = { type: "string", maxLength: 96, pattern: CONTRACT_ID_PATTERN.source };
const leafJson = (leaf: StyleLeaf) => ({ type: "string", enum: [...STYLE_LEAVES[leaf]] });

export const genuiPaths: readonly SectionPath[] = [
  {
    path: LIBRARIES_PATH,
    title: "Libraries",
    schema: librariesSchema,
    default: DEFAULT_LIBRARIES,
    kind: SELECTION_KIND,
    reset: SELECTION_RESET,
    jsonSchema: {
      description:
        "The complete list of component libraries (pack IDs) to turn on. A present list replaces the whole list below it; [] turns every library off. A person's own list outranks a theme's.",
      type: "array",
      maxItems: 256,
      uniqueItems: true,
      items: { type: "string", maxLength: 96, pattern: PACK_ID_PATTERN.source },
    },
    sample: ["core", "acme.reports"],
    invalid: [["core", "core"], ["Not A Pack"], "core", null],
  },
  ...STYLE_LEAF_NAMES.map(
    (leaf): SectionPath => ({
      path: stylePath(leaf),
      title: STYLE_TITLES[leaf],
      schema: z.enum(STYLE_LEAVES[leaf]),
      default: STYLE_DEFAULTS[leaf],
      jsonSchema: leafJson(leaf),
      sample: STYLE_LEAVES[leaf].find((value) => value !== STYLE_DEFAULTS[leaf]),
      invalid: ["not-a-choice", 0, null],
    }),
  ),
];

export const genuiFamilies: readonly SectionFamily[] = [
  {
    prefix: COMPONENTS_PREFIX,
    title: "Components",
    key: contractIdSchema,
    value: () => z.boolean(),
    kind: SELECTION_KIND,
    reset: SELECTION_RESET,
    jsonSchema: {
      description:
        "Components to turn on or off, by contract ID (`<pack>/<name>@<major>`); an omitted one follows its library's default. A person's own choice outranks a theme's.",
      type: "object",
      propertyNames: contractIdJson,
      additionalProperties: { type: "boolean" },
    },
    sample: { "core/card@1": false, "acme.reports/test-summary@1": true },
    invalid: [{ "Not An Id": true }, { "core/card@1": "yes" }],
  },
  {
    prefix: BINDINGS_PREFIX,
    title: "Implementations",
    key: contractIdSchema,
    value: () => z.string().max(96).regex(KEY_PATTERN),
    kind: SELECTION_KIND,
    reset: SELECTION_RESET,
    jsonSchema: {
      description:
        "The implementation that renders each component, by contract ID; an omitted one uses the canonical implementation. A person's own choice outranks a theme's.",
      type: "object",
      propertyNames: contractIdJson,
      additionalProperties: { type: "string", maxLength: 96, pattern: KEY_PATTERN.source },
    },
    sample: { "core/table@1": "acme.reports.table" },
    invalid: [{ "core/table@1": "Not A Key" }, { "core/table": "core.table" }],
  },
  {
    prefix: COMPONENT_STYLE_PREFIX,
    title: "Per-component style",
    key: z.string().refine((key) => splitComponentStyleKey(key) !== null, "Expected <contract id>.<style leaf>."),
    value: (key) => z.enum(STYLE_LEAVES[splitComponentStyleKey(key)!.leaf]),
    kind: "themed",
    depth: 2,
    jsonSchema: {
      description:
        "Style settings for one component, by contract ID, over the shared genui.style settings. A component uses only the settings it supports.",
      type: "object",
      propertyNames: contractIdJson,
      additionalProperties: {
        type: "object",
        additionalProperties: false,
        properties: Object.fromEntries(STYLE_LEAF_NAMES.map((leaf) => [leaf, leafJson(leaf)])),
      },
    },
    sample: { "acme.reports/test-summary@1": { surface: "raised", density: "compact" } },
    invalid: [{ "core/card@1": { surface: "glossy" } }, { "core/card@1": { gap: "wide" } }, { "core/card@1": "raised" }],
  },
];

/** Generative UI's preset settings: what a theme may suggest under `settings.genui`. */
export const genuiSection: PresetSection = {
  owner: "genui",
  title: "Generative UI",
  paths: genuiPaths,
  families: genuiFamilies,
};
