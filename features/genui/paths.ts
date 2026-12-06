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
// SELECTION_KIND is the one place that decides it.
//
// A family key is the whole rest of the path, never split, so a contract ID
// may contain dots. `componentStyle` splits at the last dot: contract IDs end
// in `@<major>` and no leaf name has a dot.
import { z } from "zod";
import type { PathFamily, PathKind, PathSpec } from "../appearance/lookup";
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

export const genuiPaths: readonly PathSpec[] = [
  { path: LIBRARIES_PATH, schema: librariesSchema, default: DEFAULT_LIBRARIES, kind: SELECTION_KIND },
  ...STYLE_LEAF_NAMES.map(
    (leaf): PathSpec => ({ path: stylePath(leaf), schema: z.enum(STYLE_LEAVES[leaf]), default: STYLE_DEFAULTS[leaf] }),
  ),
];

export const genuiFamilies: readonly PathFamily[] = [
  { prefix: COMPONENTS_PREFIX, key: contractIdSchema, value: () => z.boolean(), kind: SELECTION_KIND },
  {
    prefix: BINDINGS_PREFIX,
    key: contractIdSchema,
    value: () => z.string().max(96).regex(KEY_PATTERN),
    kind: SELECTION_KIND,
  },
  {
    prefix: COMPONENT_STYLE_PREFIX,
    key: z.string().refine((key) => splitComponentStyleKey(key) !== null, "Expected <contract id>.<style leaf>."),
    value: (key) => z.enum(STYLE_LEAVES[splitComponentStyleKey(key)!.leaf]),
    kind: "themed",
  },
];
