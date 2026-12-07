// Local custom definitions: what a person or an agent writes, materialized
// into a recipe contract in the local Custom pack. Shared by the server and
// the app bundle: pure data and logic.
//
// - Projection: each `use` in the template names an installed contract by ID
//   or by alias. It is stored as the contract ID it names now, so a stored
//   recipe never depends on what an alias means later. The descriptor's
//   dependencies are the contracts the template uses directly. The catalog
//   then checks the projection itself (type flow, slots, bounds, cycles).
// - Identity: `custom/<name>@<major>` and its alias, in the pack `custom`
//   (owner `local`), created by the first save.
// - Definition revision: the minor of the recipe's version, plus one. A save
//   continues from what the catalog knows of the contract ID, installed or
//   in the ledger, so removing a definition and saving it again never
//   restarts the count. An import of `custom` is held to the same rule
//   (`definitionRevisionIssues`): a recipe whose descriptor changes must raise
//   its minor.
import { z } from "zod";
import type { CatalogEnvironment, CatalogSnapshot } from "./catalog";
import type { CatalogIssue } from "./issues";
import { canonicalJson } from "./pack";
import {
  ALIAS_PATTERN,
  CONTRACT_ID_PATTERN,
  GENUI_LIMITS,
  PACK_FORMAT,
  descriptorSchema,
  exampleSchema,
  propSchema,
  styleLeafSchema,
  type Descriptor,
  type DescriptorInput,
  type Pack,
  type PackInput,
  type RecipeNode,
  type RecipeValue,
} from "./schema";

/** The local Custom pack: its stable ID and the fields its first save gives it. */
export const CUSTOM_PACK_ID = "custom";
const CUSTOM_PACK = { format: PACK_FORMAT, id: CUSTOM_PACK_ID, name: "Custom", owner: "local", version: "1.0.0" } as const;

/** A template node as written: `use` is a contract ID or an installed alias. */
export interface DefinitionNode {
  use: string;
  props: Record<string, DefinitionValue>;
}
export type DefinitionValue = { input: string } | { value: z.core.util.JSONType } | { nodes: DefinitionNode[] };

const L = GENUI_LIMITS;
const reference = z.string().min(1).max(L.maxIdLength);
const definitionNodeSchema: z.ZodType<DefinitionNode> = z.lazy(() =>
  z.strictObject({
    use: reference,
    props: z.record(
      z.string(),
      z.union([
        z.strictObject({ input: z.string() }),
        z.strictObject({ value: z.json() }),
        z.strictObject({ nodes: z.array(definitionNodeSchema).min(1) }),
      ]),
    ),
  }),
);

export const customDefinitionSchema = z.strictObject({
  /** The contract name: `custom/<name>@<major>`. */
  name: z.string().min(1).max(L.maxNameLength).regex(/^[a-z][a-z0-9-]*$/),
  major: z.number().int().min(1).max(9999).default(1),
  alias: z.string().min(1).max(L.maxAliasLength).regex(ALIAS_PATTERN),
  purpose: z.string().min(1).max(L.maxPurposeLength),
  tags: z.array(z.string()).optional(),
  props: z.array(propSchema).max(L.maxProps),
  stateBindings: z.array(z.string()).optional(),
  style: z.array(styleLeafSchema).optional(),
  template: definitionNodeSchema,
  examples: z.array(exampleSchema).min(1).max(L.maxExamples),
  enabledByDefault: z.boolean().optional(),
});
export type CustomDefinition = z.input<typeof customDefinitionSchema>;

export type Materialized =
  | {
      ok: true;
      /** The Custom pack after the save, to install. */
      pack: PackInput;
      contractId: string;
      /** 1 for a new definition; raised by one for each change. */
      definitionRevision: number;
    }
  | { ok: false; issues: CatalogIssue[] };

/** The minor of a `major.minor.patch` version. */
const minorOf = (version: string) => Number(version.split(".")[1] ?? 0);

/** The descriptor the catalog last committed for `id`: installed, or else the ledger's. */
function lastCommitted(head: CatalogSnapshot, id: string): Descriptor | undefined {
  return head.contracts.get(id)?.descriptor ?? head.ledger.get(id)?.descriptor;
}

/** JSON with object keys sorted, so two values compare by content alone. */
function stableJson(value: unknown): string {
  return JSON.stringify(value, (_, v: unknown) =>
    v !== null && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );
}

/** A descriptor as stored, with its implementation version left out: tells a real change from a re-save. */
function contentOf(d: DescriptorInput | Descriptor): string {
  // A descriptor the schema refuses is never equal to a committed one; the catalog reports why.
  const parsed = descriptorSchema.safeParse({ ...d, implementation: { ...d.implementation, version: "0.0.0" } });
  if (!parsed.success) return `invalid ${stableJson(d)}`;
  const stored = canonicalJson(parsed.data);
  return stableJson(stored);
}

/**
 * Builds the Custom pack that saving `input` at `head` gives. The catalog
 * still validates the result; this only reports what it alone can tell: a
 * malformed definition, or a `use` that names nothing installed.
 */
export function materialize(input: unknown, head: CatalogSnapshot, env: CatalogEnvironment): Materialized {
  const parsed = customDefinitionSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      issues: parsed.error.issues.map((issue) => ({
        code: "invalid-pack",
        packId: CUSTOM_PACK_ID,
        path: `definition${issue.path.map((part) => (typeof part === "number" ? `[${part}]` : `.${String(part)}`)).join("")}`,
        message: issue.message,
      })),
    };
  }
  const def = parsed.data;
  const contractId = `${CUSTOM_PACK_ID}/${def.name}@${def.major}`;
  const issues: CatalogIssue[] = [];
  const uses = new Set<string>();

  const project = (node: DefinitionNode, path: string): RecipeNode => {
    const id = CONTRACT_ID_PATTERN.test(node.use) ? node.use : head.aliases.get(node.use);
    if (id === undefined) {
      issues.push({
        code: "missing-dependency",
        packId: CUSTOM_PACK_ID,
        contractId,
        path: `${path}.use`,
        message: `${node.use} is neither a contract ID nor an installed alias`,
      });
    } else {
      uses.add(id);
    }
    const props: Record<string, RecipeValue> = {};
    for (const [name, value] of Object.entries(node.props)) {
      props[name] = "nodes" in value ? { nodes: value.nodes.map((child, i) => project(child, `${path}.props.${name}.nodes[${i}]`)) } : value;
    }
    return { use: id ?? node.use, props };
  };
  const template = project(def.template, "definition.template");
  if (issues.length) return { ok: false, issues };

  const prior = lastCommitted(head, contractId);
  const descriptor: DescriptorInput = {
    id: contractId,
    alias: def.alias,
    purpose: def.purpose,
    tags: def.tags ?? [],
    props: def.props,
    actions: [],
    stateBindings: def.stateBindings ?? [],
    dependencies: [...uses].sort(),
    style: def.style ?? [],
    implementation: { kind: "recipe", implementationId: `${CUSTOM_PACK_ID}.${def.name}`, version: "", template },
    examples: def.examples,
    enabledByDefault: def.enabledByDefault ?? true,
  };
  // A save whose content is the last committed one keeps its revision: a
  // re-save of an installed definition changes nothing, and saving a removed
  // one unchanged restores it as it was. Any other save raises the minor.
  const unchanged = prior !== undefined && contentOf(prior) === contentOf(descriptor);
  const minor = prior === undefined ? 0 : minorOf(prior.implementation.version) + (unchanged ? 0 : 1);
  descriptor.implementation = { ...descriptor.implementation, version: `${def.major}.${minor}.0` } as DescriptorInput["implementation"];

  const installed = head.packs.get(CUSTOM_PACK_ID);
  const components: DescriptorInput[] = [...(installed?.components ?? [])];
  const at = components.findIndex((d) => d.id === contractId);
  if (unchanged && at >= 0) return { ok: true, pack: installed!, contractId, definitionRevision: minor + 1 };
  if (at >= 0) components[at] = descriptor;
  else components.push(descriptor);
  const pack: PackInput = {
    ...(installed ?? { ...CUSTOM_PACK, minEngineVersion: env.engineVersion, enabledByDefault: true, bindings: [] }),
    revision: (installed?.revision ?? 0) + 1,
    components,
  };
  return { ok: true, pack, contractId, definitionRevision: minor + 1 };
}

/**
 * The definition a saved custom recipe came from, to edit: its template uses
 * contract IDs (what a save stores), so saving it unchanged changes nothing.
 * Null for anything but a recipe in the Custom pack.
 */
export function definitionOf(descriptor: Descriptor): CustomDefinition | null {
  const named = /^custom\/([a-z][a-z0-9-]*)@(\d+)$/.exec(descriptor.id);
  if (named === null || descriptor.implementation.kind !== "recipe") return null;
  return {
    name: named[1]!,
    major: Number(named[2]),
    alias: descriptor.alias,
    purpose: descriptor.purpose,
    ...(descriptor.tags.length > 0 ? { tags: [...descriptor.tags] } : {}),
    props: descriptor.props,
    ...(descriptor.stateBindings.length > 0 ? { stateBindings: [...descriptor.stateBindings] } : {}),
    ...(descriptor.style.length > 0 ? { style: [...descriptor.style] } : {}),
    template: descriptor.implementation.template as DefinitionNode,
    examples: descriptor.examples,
    ...(descriptor.enabledByDefault === false ? { enabledByDefault: false } : {}),
  };
}

/** The Custom pack without `contractId`, one revision up; an issue if it is not a saved definition. */
export function withoutDefinition(head: CatalogSnapshot, contractId: string): { ok: true; pack: Pack } | { ok: false; issues: CatalogIssue[] } {
  const installed = head.packs.get(CUSTOM_PACK_ID);
  if (installed === undefined || !installed.components.some((d) => d.id === contractId)) {
    return { ok: false, issues: [{ code: "unknown-pack", packId: CUSTOM_PACK_ID, contractId, message: `${contractId} is not a saved custom component` }] };
  }
  return { ok: true, pack: { ...installed, revision: installed.revision + 1, components: installed.components.filter((d) => d.id !== contractId) } };
}

/**
 * The definition-revision rule for packs that bring in `custom`: each recipe
 * whose descriptor differs from the last one committed for its ID must carry
 * a higher minor. Checked against the head inside the commit.
 */
export function definitionRevisionIssues(head: CatalogSnapshot, after: CatalogSnapshot): CatalogIssue[] {
  const next = after.packs.get(CUSTOM_PACK_ID);
  if (next === undefined || next === head.packs.get(CUSTOM_PACK_ID)) return [];
  const issues: CatalogIssue[] = [];
  next.components.forEach((d, i) => {
    if (d.implementation.kind !== "recipe") return;
    const prior = lastCommitted(head, d.id);
    if (prior === undefined || stableJson(prior) === stableJson(d)) return;
    const was = minorOf(prior.implementation.version);
    const now = minorOf(d.implementation.version);
    if (now <= was) {
      issues.push({
        code: "definition-revision",
        packId: CUSTOM_PACK_ID,
        contractId: d.id,
        path: `components[${i}].implementation.version`,
        message: `${d.id} changed, so its version minor must rise above ${was} (definition revision ${was + 1}); it is ${now}`,
      });
    }
  });
  return issues;
}
