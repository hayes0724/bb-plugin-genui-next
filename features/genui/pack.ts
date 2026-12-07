// Checks one pack on its own: format, published limits, and every rule that
// needs nothing outside the pack. Rules that need other installed packs (alias
// uniqueness across packs, dependencies, examples, recipe types) live in the
// catalog. Shared by the server and the app bundle.
import type { CatalogIssue } from "./issues";
import {
  GENUI_LIMITS,
  packSchema,
  parseContractId,
  type Descriptor,
  type Field,
  type Pack,
  type PropType,
  type RecipeNode,
} from "./schema";
import { typeDepth } from "./signature";

export type PackResult = { ok: true; pack: Pack } | { ok: false; issues: CatalogIssue[] };

const encoder = new TextEncoder();

/** UTF-8 bytes of a value's JSON. */
export function jsonBytes(value: unknown): number {
  return encoder.encode(JSON.stringify(value)).length;
}

/**
 * The JSON form of a validated value: what saving and restoring it yields.
 * Optional keys set to `undefined` disappear, so a pack written in code equals
 * its own round trip and identical content compares equal.
 */
export function canonicalJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/**
 * The byte limits of a validated pack: each descriptor, then the whole pack.
 * Paths are relative to the pack. The catalog applies these to the packs a
 * change brings in, never on restore.
 */
export function packByteIssues(pack: Pack): CatalogIssue[] {
  const issues: CatalogIssue[] = [];
  pack.components.forEach((d, i) => {
    const bytes = jsonBytes(d);
    if (bytes > GENUI_LIMITS.maxDescriptorBytes) {
      issues.push({
        code: "too-large",
        packId: pack.id,
        contractId: d.id,
        path: `components[${i}]`,
        message: `${d.id} is ${bytes} bytes; the limit is ${GENUI_LIMITS.maxDescriptorBytes}`,
      });
    }
  });
  const bytes = jsonBytes(pack);
  if (bytes > GENUI_LIMITS.maxPackBytes) {
    issues.push({ code: "too-large", packId: pack.id, path: "", message: `${pack.id} is ${bytes} bytes; the limit is ${GENUI_LIMITS.maxPackBytes}` });
  }
  return issues;
}

function formatPath(path: readonly PropertyKey[]): string {
  return path.reduce<string>((out, part) => {
    if (typeof part === "number") return `${out}[${part}]`;
    return out ? `${out}.${String(part)}` : String(part);
  }, "");
}

export function validatePack(input: unknown): PackResult {
  let parsed;
  try {
    parsed = packSchema.safeParse(input);
  } catch {
    // Only an input nested deep enough to exhaust the stack reaches here.
    return { ok: false, issues: [{ code: "invalid-pack", message: "Pack is nested too deeply" }] };
  }
  if (!parsed.success) {
    const packId =
      typeof input === "object" && input !== null && typeof (input as { id?: unknown }).id === "string"
        ? (input as { id: string }).id
        : undefined;
    return {
      ok: false,
      issues: parsed.error.issues.map((issue) => ({
        code: "invalid-pack",
        message: issue.message,
        ...(packId === undefined ? {} : { packId }),
        path: formatPath(issue.path),
      })),
    };
  }
  const pack = canonicalJson(parsed.data);
  const issues = checkPack(pack);
  return issues.length ? { ok: false, issues } : { ok: true, pack };
}

function checkPack(pack: Pack): CatalogIssue[] {
  const issues: CatalogIssue[] = [];
  const ids = new Set<string>();
  const aliases = new Set<string>();

  pack.components.forEach((d, i) => {
    const at = `components[${i}]`;
    const add = (code: CatalogIssue["code"], path: string, message: string) =>
      issues.push({ code, packId: pack.id, contractId: d.id, path: `${at}${path}`, message });

    if (parseContractId(d.id)?.packId !== pack.id) {
      add("invalid-pack", ".id", `${d.id} must start with this pack's ID, ${pack.id}/`);
    }
    if (ids.has(d.id)) add("duplicate-id", ".id", `${d.id} is declared more than once`);
    ids.add(d.id);
    if (aliases.has(d.alias)) add("duplicate-alias", ".alias", `Alias ${d.alias} is declared more than once`);
    aliases.add(d.alias);

    checkDescriptor(d, (path, message) => add("invalid-pack", path, message));

    if (d.dependencies.includes(d.id)) add("cycle", ".dependencies", `${d.id} depends on itself`);

    d.examples.forEach((example, k) => {
      const bytes = jsonBytes(example);
      if (bytes > GENUI_LIMITS.maxExampleBytes) {
        add("invalid-pack", `.examples[${k}]`, `Example is ${bytes} bytes; the limit is ${GENUI_LIMITS.maxExampleBytes}`);
      }
    });

    if (d.implementation.kind === "recipe" && d.actions.length) {
      // Payloads flow out to a reply; a template has no way to raise them, and
      // its components' own events are not mapped to the recipe yet.
      add("invalid-recipe", ".actions", "A recipe cannot declare actions: nothing in its template raises them");
    }
    if (d.implementation.kind === "recipe") {
      checkRecipeShape(d, d.implementation.template, (code, path, message) =>
        add(code, `.implementation.template${path}`, message),
      );
    }
  });

  return issues;
}

type Report = (path: string, message: string) => void;

function duplicates(names: readonly string[]): string[] {
  const seen = new Set<string>();
  return names.filter((n) => (seen.has(n) ? true : (seen.add(n), false)));
}

function checkDescriptor(d: Descriptor, report: Report): void {
  for (const name of duplicates(d.props.map((p) => p.name))) report(".props", `Prop ${name} is declared more than once`);
  let sawOptional = false;
  d.props.forEach((prop, i) => {
    if (sawOptional && !prop.optional) report(`.props[${i}]`, `Required prop ${prop.name} follows an optional prop`);
    sawOptional ||= prop.optional;
    checkType(prop.type, `.props[${i}].type`, report);
  });

  const props = new Map(d.props.map((p) => [p.name, p]));
  for (const name of duplicates(d.stateBindings)) report(".stateBindings", `State binding ${name} is listed more than once`);
  d.stateBindings.forEach((name, i) => {
    const prop = props.get(name);
    if (!prop || prop.type.type === "slot") report(`.stateBindings[${i}]`, `${name} is not a value prop`);
  });

  for (const name of duplicates(d.actions.map((a) => a.name))) report(".actions", `Action ${name} is declared more than once`);
  d.actions.forEach((action, i) => checkFields(action.payload, `.actions[${i}].payload`, 1, report));

  for (const leaf of duplicates(d.style)) report(".style", `Style leaf ${leaf} is listed more than once`);

  for (const id of duplicates(d.dependencies)) report(".dependencies", `Dependency ${id} is listed more than once`);
}

function checkType(type: PropType, path: string, report: Report): void {
  const depth = typeDepth(type);
  if (depth > GENUI_LIMITS.maxTypeDepth) {
    report(path, `Type nests ${depth} levels; the limit is ${GENUI_LIMITS.maxTypeDepth}`);
    return;
  }
  walkType(type, path, report);
}

function walkType(type: PropType, path: string, report: Report): void {
  switch (type.type) {
    case "number":
      if (type.min !== undefined && type.max !== undefined && type.min > type.max) report(path, "min is above max");
      return;
    case "enum":
      for (const v of duplicates(type.values)) report(path, `Enum value ${JSON.stringify(v)} is listed more than once`);
      return;
    case "array":
      return walkType(type.items, `${path}.items`, report);
    case "object":
      return checkFields(type.fields, `${path}.fields`, 0, report);
    case "slot":
      if (type.multiple !== (type.maxItems !== undefined)) report(path, "A list slot needs maxItems; a single slot takes none");
      return;
    default:
      return;
  }
}

function checkFields(fields: readonly Field[], path: string, depth: number, report: Report): void {
  for (const name of duplicates(fields.map((f) => f.name))) report(path, `Field ${name} is declared more than once`);
  fields.forEach((field, i) => {
    if (depth > 0) checkType(field.type, `${path}[${i}].type`, report);
    else walkType(field.type, `${path}[${i}].type`, report);
  });
}

function checkRecipeShape(
  d: Descriptor,
  root: RecipeNode,
  add: (code: CatalogIssue["code"], path: string, message: string) => void,
): void {
  const own = new Set(d.props.map((p) => p.name));
  const deps = new Set(d.dependencies);
  let nodes = 0;
  let tooDeep = false;

  const visit = (node: RecipeNode, path: string, depth: number) => {
    nodes++;
    if (depth > GENUI_LIMITS.maxRecipeDepth) {
      if (!tooDeep) add("invalid-pack", path, `Template nests deeper than ${GENUI_LIMITS.maxRecipeDepth} levels`);
      tooDeep = true;
      return;
    }
    if (!deps.has(node.use)) add("invalid-recipe", `${path}.use`, `${node.use} is used but not listed in dependencies`);
    for (const [name, value] of Object.entries(node.props)) {
      const at = `${path}.props.${name}`;
      if ("input" in value) {
        if (!own.has(value.input)) add("invalid-recipe", at, `${value.input} is not a prop of ${d.id}`);
      } else if ("value" in value) {
        const bytes = jsonBytes(value.value);
        if (bytes > GENUI_LIMITS.maxRecipeValueBytes) {
          add("invalid-pack", at, `Literal is ${bytes} bytes; the limit is ${GENUI_LIMITS.maxRecipeValueBytes}`);
        }
      } else {
        value.nodes.forEach((child, i) => visit(child, `${at}.nodes[${i}]`, depth + 1));
      }
    }
  };
  visit(root, "", 1);
  if (nodes > GENUI_LIMITS.maxRecipeNodes) {
    add("invalid-pack", "", `Template has ${nodes} nodes; the limit is ${GENUI_LIMITS.maxRecipeNodes}`);
  }
}
