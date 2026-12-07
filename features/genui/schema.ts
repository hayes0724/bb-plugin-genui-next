// The portable component pack format for generative UI.
// Shared by the server and the app bundle: no Node or SDK runtime imports, and
// nothing specific to one UI language. A language adapter compiles these
// descriptors into its own definitions.
//
// A pack is plain JSON. It declares component contracts (descriptors) and
// optional alternate implementations (bindings) of contracts that already
// exist. A contract's ID carries its major version and never changes meaning:
// a breaking change ships as a new ID with a new alias.
import { z } from "zod";

/** The pack format this engine reads. */
export const PACK_FORMAT = 1;

/**
 * Published bounds. Every pack is checked against them before it can enter a
 * catalog; a value equal to a bound is accepted, one past it is refused.
 */
export const GENUI_LIMITS = {
  /** Components one pack may declare. */
  maxComponentsPerPack: 200,
  /** Alternate implementation bindings one pack may declare. */
  maxBindingsPerPack: 200,
  /** Positional props (including slots) of one component. */
  maxProps: 16,
  /** Nesting of a prop type: a scalar is depth 1, an array of scalars 2. */
  maxTypeDepth: 4,
  /** Fields of one object type or action payload. */
  maxFields: 16,
  /** Values of one enum. */
  maxEnumValues: 64,
  /** Largest `maxLength` a string type may declare. */
  maxStringLength: 10_000,
  /** Largest `maxItems` an array or slot may declare. */
  maxArrayItems: 1_000,
  maxTags: 12,
  maxDependencies: 16,
  maxActions: 8,
  maxExamples: 4,
  /** UTF-8 bytes of one example's JSON. */
  maxExampleBytes: 4_096,
  /** Component nodes in one example, the example's own root included. */
  maxExampleNodes: 32,
  /**
   * Component nodes in a recipe once every recipe it uses is expanded: each
   * repeated reference counts, content passed to a slot counts once per place
   * the slot's recipe puts it, and each placement of the recipe's own slot
   * input counts as one node. A single template is held to the same bound.
   */
  maxRecipeNodes: 64,
  /** Depth of a recipe's full expansion, counted the same way; the root is 1. */
  maxRecipeDepth: 8,
  /** UTF-8 bytes of one literal value in a recipe template. */
  maxRecipeValueBytes: 1_024,
  /**
   * UTF-8 bytes of one pack's JSON once validated (defaults filled), however
   * the source formatted it. Checked when a change brings the pack in, not on
   * restore, so a lower limit later never makes a stored catalog unreadable.
   */
  maxPackBytes: 1_048_576,
  /** UTF-8 bytes of one descriptor's JSON once validated; checked like `maxPackBytes`. */
  maxDescriptorBytes: 65_536,
  maxPurposeLength: 200,
  maxDescriptionLength: 200,
  maxNameLength: 32,
  maxIdLength: 96,
  maxAliasLength: 64,
} as const;

const L = GENUI_LIMITS;

/** Pack IDs: lower-case words joined by dots, e.g. `core` or `acme.reports`. */
export const PACK_ID_PATTERN = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)*$/;
/** Contract IDs: `<pack id>/<name>@<major>`, e.g. `reports/test-summary@1`. */
export const CONTRACT_ID_PATTERN =
  /^([a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)*)\/([a-z][a-z0-9-]*)@([1-9][0-9]{0,3})$/;
/** The identifier written in a reply, e.g. `ReportsTestSummaryV1`. */
export const ALIAS_PATTERN = /^[A-Z][A-Za-z0-9]*$/;
/** Implementation IDs and native renderer keys, e.g. `core.table`. */
export const KEY_PATTERN = /^[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)*$/;
/** Prop, field, action and slot names. */
export const NAME_PATTERN = /^[a-z][A-Za-z0-9]*$/;
/** Tags, e.g. `chart` or `row-data`. */
export const TOKEN_PATTERN = /^[a-z][a-z0-9-]*$/;
/** Plain `major.minor.patch` versions. */
export const VERSION_PATTERN = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;

export interface ParsedContractId {
  packId: string;
  name: string;
  major: number;
}

export function parseContractId(id: string): ParsedContractId | null {
  const match = CONTRACT_ID_PATTERN.exec(id);
  if (!match || id.length > L.maxIdLength) return null;
  return { packId: match[1]!, name: match[2]!, major: Number(match[3]) };
}

/** Compares two `major.minor.patch` versions: negative, zero or positive. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

const packId = z.string().max(L.maxIdLength).regex(PACK_ID_PATTERN);
const contractId = z
  .string()
  .max(L.maxIdLength)
  .regex(CONTRACT_ID_PATTERN, "Expected <pack>/<name>@<major>");
const alias = z.string().max(L.maxAliasLength).regex(ALIAS_PATTERN);
const key = z.string().max(L.maxIdLength).regex(KEY_PATTERN);
const name = z.string().max(L.maxNameLength).regex(NAME_PATTERN);
const version = z.string().max(32).regex(VERSION_PATTERN, "Expected major.minor.patch");
const description = z.string().min(1).max(L.maxDescriptionLength);

// --- Value types ------------------------------------------------------------

export type ValueType =
  | { type: "string"; maxLength: number }
  | { type: "number"; min?: number; max?: number; integer?: boolean }
  | { type: "boolean" }
  | { type: "enum"; values: string[] }
  | { type: "array"; items: ValueType; maxItems: number }
  | { type: "object"; fields: Field[] };

export interface Field {
  name: string;
  type: ValueType;
  optional: boolean;
  description?: string;
}

/** A child position: one component, or a bounded list of them. */
export interface SlotType {
  type: "slot";
  multiple: boolean;
  /** Required when `multiple`; the most children the slot takes. */
  maxItems?: number;
  /** Contract IDs the slot takes. Absent means any available contract. */
  accepts?: string[];
}

export type PropType = ValueType | SlotType;

/** One positional prop of a component. Slots appear only at this level. */
export interface Prop {
  name: string;
  type: PropType;
  optional: boolean;
  description?: string;
}

const finite = z.number().refine(Number.isFinite, "Expected a finite number");

export const valueTypeSchema: z.ZodType<ValueType> = z.lazy(() =>
  z.discriminatedUnion("type", [
    z.strictObject({
      type: z.literal("string"),
      maxLength: z.number().int().min(1).max(L.maxStringLength),
    }),
    z.strictObject({
      type: z.literal("number"),
      min: finite.optional(),
      max: finite.optional(),
      integer: z.boolean().optional(),
    }),
    z.strictObject({ type: z.literal("boolean") }),
    z.strictObject({
      type: z.literal("enum"),
      values: z.array(z.string().min(1).max(L.maxNameLength * 2)).min(1).max(L.maxEnumValues),
    }),
    z.strictObject({
      type: z.literal("array"),
      items: valueTypeSchema,
      maxItems: z.number().int().min(1).max(L.maxArrayItems),
    }),
    z.strictObject({
      type: z.literal("object"),
      fields: z.array(fieldSchema).min(1).max(L.maxFields),
    }),
  ]),
);

export const fieldSchema: z.ZodType<Field> = z.lazy(() =>
  z.strictObject({
    name,
    type: valueTypeSchema,
    optional: z.boolean(),
    description: description.optional(),
  }),
);

export const slotTypeSchema = z.strictObject({
  type: z.literal("slot"),
  multiple: z.boolean(),
  maxItems: z.number().int().min(1).max(L.maxArrayItems).optional(),
  accepts: z.array(contractId).min(1).max(L.maxDependencies).optional(),
});

export const propSchema = z.strictObject({
  name,
  type: z.union([slotTypeSchema, valueTypeSchema]),
  optional: z.boolean(),
  description: description.optional(),
});

// --- Behaviour, style and examples --------------------------------------------

/** An event the view may raise, with its ordered payload. */
export const actionSchema = z.strictObject({
  name,
  description: description.optional(),
  payload: z.array(fieldSchema).max(L.maxFields).default([]),
});
export type Action = z.infer<typeof actionSchema>;

/**
 * The five generative-UI style settings (`genui.style.<leaf>`) and their values,
 * as the spec's settings table fixes them. A component lists the subset it
 * honours; `genui.componentStyle.<id>.<leaf>` overrides a shared leaf for one
 * component.
 */
export const STYLE_LEAVES = Object.freeze({
  density: Object.freeze(["compact", "comfortable", "roomy"] as const),
  radius: Object.freeze(["inherit", "small", "medium"] as const),
  surface: Object.freeze(["flat", "raised"] as const),
  border: Object.freeze(["none", "subtle", "strong"] as const),
  accent: Object.freeze(["neutral", "primary"] as const),
});
export type StyleLeaf = keyof typeof STYLE_LEAVES;
export type StyleValue<Leaf extends StyleLeaf = StyleLeaf> = (typeof STYLE_LEAVES)[Leaf][number];
export const STYLE_LEAF_NAMES = Object.freeze(Object.keys(STYLE_LEAVES) as StyleLeaf[]);

/** Each leaf's value when no layer sets it. */
export const STYLE_DEFAULTS: { readonly [Leaf in StyleLeaf]: StyleValue<Leaf> } = Object.freeze({
  density: "comfortable",
  radius: "inherit",
  surface: "flat",
  border: "subtle",
  accent: "primary",
});

export const styleLeafSchema = z.enum(STYLE_LEAF_NAMES as [StyleLeaf, ...StyleLeaf[]]);

/** Values for some of the leaves, each checked against its own values. */
export const styleValuesSchema = z.strictObject({
  density: z.enum(STYLE_LEAVES.density).optional(),
  radius: z.enum(STYLE_LEAVES.radius).optional(),
  surface: z.enum(STYLE_LEAVES.surface).optional(),
  border: z.enum(STYLE_LEAVES.border).optional(),
  accent: z.enum(STYLE_LEAVES.accent).optional(),
});
export type StyleValues = z.infer<typeof styleValuesSchema>;

/** A component call in an example; slot props hold more of these. */
export interface ExampleNode {
  use: string;
  props: Record<string, unknown>;
}

export const exampleNodeSchema = z.strictObject({
  use: contractId,
  props: z.record(z.string(), z.json()),
});

export const exampleSchema = z.strictObject({
  title: z.string().min(1).max(80),
  props: z.record(z.string(), z.json()),
});
export type Example = z.infer<typeof exampleSchema>;

// --- Implementations ----------------------------------------------------------

/**
 * A value in a recipe template: a projection of one of the recipe's own props,
 * a literal, or child nodes for a slot.
 */
export type RecipeValue =
  | { input: string }
  | { value: z.core.util.JSONType }
  | { nodes: RecipeNode[] };

export interface RecipeNode {
  use: string;
  props: Record<string, RecipeValue>;
}

export const recipeNodeSchema: z.ZodType<RecipeNode> = z.lazy(() =>
  z.strictObject({
    use: contractId,
    props: z.record(
      name,
      z.union([
        z.strictObject({ input: name }),
        z.strictObject({ value: z.json() }),
        z.strictObject({ nodes: z.array(recipeNodeSchema).min(1) }),
      ]),
    ),
  }),
);

export const nativeImplementationSchema = z.strictObject({
  kind: z.literal("native"),
  implementationId: key,
  rendererKey: key,
  version,
});

/** A declarative composition of installed contracts. No code, no URLs. */
export const recipeImplementationSchema = z.strictObject({
  kind: z.literal("recipe"),
  implementationId: key,
  version,
  template: recipeNodeSchema,
});

export const implementationSchema = z.discriminatedUnion("kind", [
  nativeImplementationSchema,
  recipeImplementationSchema,
]);
export type Implementation = z.infer<typeof implementationSchema>;

// --- Descriptors, bindings and packs -----------------------------------------

export const descriptorSchema = z.strictObject({
  /** Immutable contract ID including its major, e.g. `core/card@1`. */
  id: contractId,
  /** Immutable identifier written in replies, e.g. `Card`. */
  alias,
  purpose: z.string().min(1).max(L.maxPurposeLength),
  tags: z.array(z.string().min(1).max(L.maxNameLength).regex(TOKEN_PATTERN)).max(L.maxTags).default([]),
  /** Positional props in call order. Slots are props of type `slot`. */
  props: z.array(propSchema).max(L.maxProps),
  actions: z.array(actionSchema).max(L.maxActions).default([]),
  /** Value props a reply may bind to local reactive state. */
  stateBindings: z.array(name).max(L.maxProps).default([]),
  /** Contracts this one needs; a recipe must list every contract it uses. */
  dependencies: z.array(contractId).max(L.maxDependencies).default([]),
  /** The style leaves this component honours. */
  style: z.array(styleLeafSchema).max(STYLE_LEAF_NAMES.length).default([]),
  /** The canonical implementation. Alternates arrive as bindings. */
  implementation: implementationSchema,
  examples: z.array(exampleSchema).min(1).max(L.maxExamples),
  /** Whether a fresh install turns this component on. */
  enabledByDefault: z.boolean().default(true),
});
export type Descriptor = z.infer<typeof descriptorSchema>;
export type DescriptorInput = z.input<typeof descriptorSchema>;

/** An alternate native implementation of a contract that already exists. */
export const bindingSchema = z.strictObject({
  contractId,
  implementationId: key,
  rendererKey: key,
  version,
});
export type Binding = z.infer<typeof bindingSchema>;

export const packSchema = z.strictObject({
  format: z.literal(PACK_FORMAT),
  id: packId,
  name: z.string().min(1).max(80),
  owner: z.string().min(1).max(80),
  /** Display version of the pack, `major.minor.patch`. */
  version,
  /** Definition revision; each changed release increases it. */
  revision: z.number().int().min(1),
  /** Oldest engine version that can load this pack. */
  minEngineVersion: version,
  /** Whether a fresh install turns this pack on. */
  enabledByDefault: z.boolean().default(true),
  components: z.array(descriptorSchema).max(L.maxComponentsPerPack).default([]),
  bindings: z.array(bindingSchema).max(L.maxBindingsPerPack).default([]),
});
export type Pack = z.infer<typeof packSchema>;
export type PackInput = z.input<typeof packSchema>;
