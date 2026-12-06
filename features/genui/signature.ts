// The ordered validation and signature model shared by every consumer of a
// contract: the catalog, the checker, discovery and the language adapter.
// Shared by the server and the app bundle: no Node or SDK runtime imports.
import type { Descriptor, Field, Prop, PropType, SlotType, ValueType } from "./schema";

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

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * How the receiving side reads an object. Values flowing into a component are
 * read strictly: a field it does not declare is refused. Values flowing out of
 * a component to a reply (action payloads) are read by name: the reply takes
 * the fields it declared and ignores any others.
 */
export type ReadMode = "strict" | "named";

/**
 * Validates a JSON value against a value type. Returns one message per
 * problem, each prefixed with `path`; empty when the value is valid.
 */
export function validateValue(type: ValueType, value: unknown, path: string, read: ReadMode = "strict"): string[] {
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
      return value.flatMap((item, i) => validateValue(type.items, item, `${path}[${i}]`, read));
    }
    case "object":
      if (!isPlainObject(value)) return [`${path}: expected an object`];
      return validateFields(type.fields, value, path, read);
  }
}

/** Validates named values against fields: required present, and nothing unknown when read strictly. */
export function validateFields(
  fields: readonly Field[],
  value: Record<string, unknown>,
  path: string,
  read: ReadMode = "strict",
): string[] {
  const messages: string[] = [];
  const known = new Set(fields.map((f) => f.name));
  for (const field of fields) {
    const fieldPath = path ? `${path}.${field.name}` : field.name;
    if (!Object.hasOwn(value, field.name)) {
      if (!field.optional) messages.push(`${fieldPath}: required`);
      continue;
    }
    messages.push(...validateValue(field.type, value[field.name], fieldPath, read));
  }
  if (read === "strict") {
    for (const name of Object.keys(value)) {
      if (!known.has(name)) messages.push(`${path ? `${path}.${name}` : name}: unknown field`);
    }
  }
  return messages;
}

/** A component call written as data: in examples, and as slot content. */
export interface CallNode {
  use: string;
  props: Record<string, unknown>;
}

export interface SlotCheck {
  messages: string[];
  /** Children that passed the slot's own checks, for the caller to follow. */
  children: { node: CallNode; path: string }[];
}

/**
 * Validates a slot's content: one `{ use, props }` node for a single slot, a
 * bounded list of them for a list slot, each one a contract the slot takes.
 */
export function validateSlot(slot: SlotType, value: unknown, path: string): SlotCheck {
  const out: SlotCheck = { messages: [], children: [] };
  if (slot.multiple && !Array.isArray(value)) {
    out.messages.push(`${path}: expected a list of components`);
    return out;
  }
  if (!slot.multiple && Array.isArray(value)) {
    out.messages.push(`${path}: expected one component`);
    return out;
  }
  const items: unknown[] = slot.multiple ? (value as unknown[]) : [value];
  if (slot.multiple && items.length > slot.maxItems!) out.messages.push(`${path}: more than ${slot.maxItems} children`);
  items.forEach((child, i) => {
    const at = slot.multiple ? `${path}[${i}]` : path;
    if (!isPlainObject(child) || typeof child.use !== "string" || !isPlainObject(child.props) || Object.keys(child).length !== 2) {
      out.messages.push(`${at}: expected { use, props }`);
    } else if (slot.accepts && !slot.accepts.includes(child.use)) {
      out.messages.push(`${at}: does not take ${child.use}`);
    } else {
      out.children.push({ node: { use: child.use, props: child.props }, path: at });
    }
  });
  return out;
}

/** Validates one prop's value, a slot's content or a plain value. */
export function validatePropValue(type: PropType, value: unknown, path: string, read: ReadMode = "strict"): string[] {
  return type.type === "slot" ? validateSlot(type, value, path).messages : validateValue(type, value, path, read);
}

/**
 * Validates a call's named props: no unknown props, required ones present, and
 * each value valid. Slot children that pass the slot's checks go to `child`,
 * which validates them against their own contracts.
 */
export function validateProps(
  params: readonly Prop[],
  values: Record<string, unknown>,
  path: string,
  child?: (node: CallNode, path: string) => string[],
): string[] {
  const messages: string[] = [];
  const known = new Set(params.map((p) => p.name));
  for (const name of Object.keys(values)) if (!known.has(name)) messages.push(`${path}${name}: unknown prop`);
  for (const param of params) {
    const at = `${path}${param.name}`;
    if (!Object.hasOwn(values, param.name)) {
      if (!param.optional) messages.push(`${at}: required`);
      continue;
    }
    if (param.type.type !== "slot") {
      messages.push(...validateValue(param.type, values[param.name], at));
      continue;
    }
    const slot = validateSlot(param.type, values[param.name], at);
    messages.push(...slot.messages);
    if (child) for (const c of slot.children) messages.push(...child(c.node, c.path));
  }
  return messages;
}
