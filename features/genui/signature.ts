// The ordered validation and signature model shared by every consumer of a
// contract: the catalog, the checker, discovery and the language adapter.
// Shared by the server and the app bundle: no Node or SDK runtime imports.
import type { Descriptor, Field, PropType, ValueType } from "./schema";

export interface SignatureParam {
  position: number;
  name: string;
  type: PropType;
  optional: boolean;
  description?: string;
}

export interface ContractSignature {
  id: string;
  alias: string;
  /** Props in call order. */
  params: readonly SignatureParam[];
  /** One line, e.g. `Card(title: string, children?: Component[])`. */
  text: string;
}

export function compileSignature(descriptor: Descriptor): ContractSignature {
  const params = descriptor.props.map((prop, position) => ({
    position,
    name: prop.name,
    type: prop.type,
    optional: prop.optional,
    ...(prop.description === undefined ? {} : { description: prop.description }),
  }));
  const args = params.map((p) => `${p.name}${p.optional ? "?" : ""}: ${typeText(p.type)}`);
  return {
    id: descriptor.id,
    alias: descriptor.alias,
    params,
    text: `${descriptor.alias}(${args.join(", ")})`,
  };
}

export function typeText(type: PropType): string {
  switch (type.type) {
    case "string":
    case "boolean":
      return type.type;
    case "number":
      return type.integer ? "integer" : "number";
    case "enum":
      return type.values.map((v) => JSON.stringify(v)).join(" | ");
    case "array": {
      const inner = typeText(type.items);
      return type.items.type === "enum" ? `(${inner})[]` : `${inner}[]`;
    }
    case "object":
      return `{ ${type.fields.map((f) => `${f.name}${f.optional ? "?" : ""}: ${typeText(f.type)}`).join(", ")} }`;
    case "slot":
      return type.multiple ? "Component[]" : "Component";
  }
}

/** Nesting depth of a type: scalars and slots are 1. */
export function typeDepth(type: PropType): number {
  switch (type.type) {
    case "array":
      return 1 + typeDepth(type.items);
    case "object":
      return 1 + Math.max(...type.fields.map((f) => typeDepth(f.type)));
    default:
      return 1;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validates a JSON value against a value type. Returns one message per
 * problem, each prefixed with `path`; empty when the value is valid.
 */
export function validateValue(type: ValueType, value: unknown, path: string): string[] {
  switch (type.type) {
    case "string":
      if (typeof value !== "string") return [`${path}: expected a string`];
      return value.length > type.maxLength ? [`${path}: longer than ${type.maxLength} characters`] : [];
    case "number": {
      if (typeof value !== "number" || !Number.isFinite(value)) return [`${path}: expected a finite number`];
      if (type.integer && !Number.isInteger(value)) return [`${path}: expected an integer`];
      if (type.min !== undefined && value < type.min) return [`${path}: below ${type.min}`];
      if (type.max !== undefined && value > type.max) return [`${path}: above ${type.max}`];
      return [];
    }
    case "boolean":
      return typeof value === "boolean" ? [] : [`${path}: expected true or false`];
    case "enum":
      return typeof value === "string" && type.values.includes(value)
        ? []
        : [`${path}: expected one of ${type.values.map((v) => JSON.stringify(v)).join(", ")}`];
    case "array": {
      if (!Array.isArray(value)) return [`${path}: expected a list`];
      if (value.length > type.maxItems) return [`${path}: more than ${type.maxItems} items`];
      return value.flatMap((item, i) => validateValue(type.items, item, `${path}[${i}]`));
    }
    case "object":
      if (!isPlainObject(value)) return [`${path}: expected an object`];
      return validateFields(type.fields, value, path);
  }
}

/** Validates named values against fields: required present, nothing unknown. */
export function validateFields(fields: readonly Field[], value: Record<string, unknown>, path: string): string[] {
  const messages: string[] = [];
  const known = new Set(fields.map((f) => f.name));
  for (const field of fields) {
    const fieldPath = path ? `${path}.${field.name}` : field.name;
    if (!Object.hasOwn(value, field.name)) {
      if (!field.optional) messages.push(`${fieldPath}: required`);
      continue;
    }
    messages.push(...validateValue(field.type, value[field.name], fieldPath));
  }
  for (const name of Object.keys(value)) {
    if (!known.has(name)) messages.push(`${path ? `${path}.${name}` : name}: unknown field`);
  }
  return messages;
}

/**
 * Whether every value valid for `from` is also valid for `to`. Used to accept
 * widening updates and to type-check recipe projections.
 */
export function isAssignable(from: PropType, to: PropType): boolean {
  if (from.type === "slot" || to.type === "slot") {
    if (from.type !== "slot" || to.type !== "slot") return false;
    if (from.multiple && !to.multiple) return false;
    if (to.multiple && from.multiple && (from.maxItems ?? 0) > (to.maxItems ?? 0)) return false;
    if (to.accepts === undefined) return true;
    if (from.accepts === undefined) return false;
    return from.accepts.every((id) => to.accepts!.includes(id));
  }
  switch (to.type) {
    case "string":
      if (from.type === "string") return from.maxLength <= to.maxLength;
      if (from.type === "enum") return from.values.every((v) => v.length <= to.maxLength);
      return false;
    case "number":
      if (from.type !== "number") return false;
      if (to.integer && !from.integer) return false;
      if (to.min !== undefined && (from.min === undefined || from.min < to.min)) return false;
      if (to.max !== undefined && (from.max === undefined || from.max > to.max)) return false;
      return true;
    case "boolean":
      return from.type === "boolean";
    case "enum":
      return from.type === "enum" && from.values.every((v) => to.values.includes(v));
    case "array":
      return from.type === "array" && from.maxItems <= to.maxItems && isAssignable(from.items, to.items);
    case "object":
      return from.type === "object" && fieldsAssignable(from.fields, to.fields);
  }
}

/**
 * Whether two types are written the same way in a reply: the same kind at
 * every level, and a single slot stays single. Bounds, enum values and
 * optional fields may differ. A compatible update needs the same shape at
 * every existing position as well as `isAssignable`.
 */
export function sameShape(a: PropType, b: PropType): boolean {
  if (a.type !== b.type) return false;
  switch (a.type) {
    case "slot":
      return a.multiple === (b as typeof a).multiple;
    case "array":
      return sameShape(a.items, (b as typeof a).items);
    case "object":
      return fieldsSameShape(a.fields, (b as typeof a).fields);
    default:
      return true;
  }
}

/** Fields present in both lists keep their shape. */
export function fieldsSameShape(a: readonly Field[], b: readonly Field[]): boolean {
  const other = new Map(b.map((f) => [f.name, f]));
  return a.every((f) => {
    const match = other.get(f.name);
    return !match || sameShape(f.type, match.type);
  });
}

/** Whether every object valid for `from` fields is valid for `to` fields. */
export function fieldsAssignable(from: readonly Field[], to: readonly Field[]): boolean {
  const target = new Map(to.map((f) => [f.name, f]));
  for (const field of from) {
    const next = target.get(field.name);
    if (!next) return false;
    if (field.optional && !next.optional) return false;
    if (!isAssignable(field.type, next.type)) return false;
  }
  const source = new Set(from.map((f) => f.name));
  return to.every((f) => f.optional || source.has(f.name));
}
