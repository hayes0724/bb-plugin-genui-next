// What a fence's names mean, decided once from one active-set answer and
// shared by the app's OpenUI library (library.tsx) and the server's checker
// (../agent/vocabulary.ts), so the two read every fence the same way. Pure:
// no React, no OpenUI runtime.
//
// - A callable alias whose native view exists becomes a component with its
//   real signature (props in call order, so positional arguments map).
// - A callable recipe becomes a component with its own signature when its
//   whole expansion is drawable: every contract it reaches is such a native
//   or such a recipe. Otherwise it is a stand-in naming the first component
//   it reaches that has no view: "<Alias> needs <Component>, which this
//   version of GenUI Next cannot display." The pre-pass counts a recipe call
//   by its expansion.
// - A callable alias whose view is missing, and every unavailable alias, is a
//   stand-in with the same signature and a note saying why it is not shown.
//   A removed alias, whose signature the answer no longer carries, stands in
//   for a call with any arguments: as many as a component may declare, none
//   of them checked.
// - Anything else is unknown; the pre-pass refuses it.
// - A callable alias's slot takes one component or, when multiple, at most
//   maxItems; one that lists the contracts it accepts takes only their
//   aliases, a recipe's own slots included. `slotProblems` is the one rule
//   the fence and the agent checker both apply (the catalog's own rules).
// - `shapes` gives the pre-pass, per alias, its contract, prop types and the
//   props a $variable binds two-way (stateBindings; none for a stand-in or,
//   for now, a recipe).
//   The app marks those props reactive through `bind`; the server, which
//   only checks, does not need to.
import type { ElementNode, LibraryJSONSchema } from "@openuidev/lang-core";
import { z } from "zod";
import type { ActiveSetAnswer, AnswerRecipe, AnswerSignature, UnavailableReason } from "../active-answer";
import { GENUI_LIMITS, type RecipeNode } from "../schema";
import { validateSlot } from "../signature";

/** What the pre-pass checks a $variable binding against: an alias's contract, prop types and the props it writes. */
export interface AliasShape {
  contract: string;
  /** Each prop's declared type (`string`, `number`, `slot`, ...); `any` for a removed alias's, which takes anything. */
  params: ReadonlyMap<string, string>;
  /** The props a $variable binds two-way: the contract's stateBindings when it renders, none for a stand-in. */
  writes: ReadonlySet<string>;
  /** Each string prop's maxLength: the fence cuts a longer value to it (bounds.ts). */
  textBounds: ReadonlyMap<string, number>;
}

/** What the pre-pass reads: the library's JSON schema and how each name is treated. */
export interface FenceVocabulary {
  schema: LibraryJSONSchema;
  /** Aliases that render. */
  callable: ReadonlySet<string>;
  /** Aliases that stand in, with the note they show. */
  unavailable: ReadonlyMap<string, string>;
  /** Every alias the library knows, callable or a stand-in. */
  shapes: ReadonlyMap<string, AliasShape>;
  /** Callable aliases' slots: each one's prop, how many children it takes and, when restricted, the aliases it accepts. */
  slots: ReadonlyMap<string, readonly SlotRule[]>;
  /** Callable recipe aliases and their expansions, which the pre-pass counts. */
  recipes: ReadonlyMap<string, AnswerRecipe["expansion"]>;
}

export interface SlotRule {
  prop: string;
  /** A list of children; a single slot takes one component, never a list. */
  multiple: boolean;
  /** The most children a multiple slot takes. */
  maxItems?: number;
  /** Aliases (or, for a contract no longer known, IDs) the slot accepts; any when absent. */
  accepts?: readonly string[];
}

type ParamType = Record<string, unknown> & { type?: unknown };

/** The zod schema of a prop type as packs declare it (schema.ts). */
export function zodOf(type: ParamType): z.ZodType {
  switch (type.type) {
    case "string":
      return typeof type.maxLength === "number" ? z.string().max(type.maxLength) : z.string();
    case "number": {
      let schema = z.number();
      if (type.integer === true) schema = schema.int();
      if (typeof type.min === "number") schema = schema.min(type.min);
      if (typeof type.max === "number") schema = schema.max(type.max);
      return schema;
    }
    case "boolean":
      return z.boolean();
    case "enum":
      return Array.isArray(type.values) && type.values.length > 0 ? z.enum(type.values as [string, ...string[]]) : z.string();
    case "array": {
      const items = z.array(zodOf((type.items ?? {}) as ParamType));
      return typeof type.maxItems === "number" ? items.max(type.maxItems) : items;
    }
    case "object": {
      const fields = Array.isArray(type.fields) ? (type.fields as Array<{ name: string; type: ParamType; optional: boolean }>) : [];
      return z.object(Object.fromEntries(fields.map((f) => [f.name, f.optional ? zodOf(f.type).optional() : zodOf(f.type)])));
    }
    case "slot":
      return type.multiple === true ? z.array(z.any()) : z.any();
    default:
      return z.any();
  }
}

/** Marks a prop's schema as one a $variable binds (react-lang's reactive); identity where nothing binds. */
export type Bind = (schema: z.ZodType) => z.ZodType;

/** A component's props schema, in call order. Props in `writes` go through `bind`. */
export const propsOf = (signature: AnswerSignature, writes: ReadonlySet<string> = new Set(), bind: Bind = (schema) => schema) =>
  z.object(
    Object.fromEntries(
      [...signature.params]
        .sort((a, b) => a.position - b.position)
        .map((param) => {
          const type = param.optional ? zodOf(param.type).optional() : zodOf(param.type);
          // lang-core knows a reactive prop by its schema's identity, so the mark goes on the outermost schema.
          return [param.name, writes.has(param.name) ? bind(type) : type];
        }),
    ),
  );

/** A removed alias's positional props: as many as a component may declare. */
const REMOVED_PARAMS = Array.from({ length: GENUI_LIMITS.maxProps }, (_, i) => `arg${i + 1}`);

/** A removed alias's props schema: any argument in each place, none required. */
const removedProps = () => z.object(Object.fromEntries(REMOVED_PARAMS.map((name) => [name, z.any().optional()])));

const shapeOf = (contract: string, signature: AnswerSignature, writes: readonly string[]): AliasShape => ({
  contract,
  params: new Map(signature.params.map((p) => [p.name, typeof p.type.type === "string" ? p.type.type : "unknown"])),
  writes: new Set(writes),
  textBounds: new Map(
    signature.params.flatMap((p) => (p.type.type === "string" && typeof p.type.maxLength === "number" ? [[p.name, p.type.maxLength] as const] : [])),
  ),
});

/**
 * Why a name is not callable: the same words for the person and for an agent.
 * A component off on its own is "turned off"; one whose whole library is off
 * names the library, since turning the component on cannot help while its
 * library is off. What each surface adds after it is in HINTS.
 */
export const NOTES: Readonly<Record<UnavailableReason, (alias: string, library?: string) => string>> = {
  "component-off": (alias) => `${alias} is turned off.`,
  "pack-off": (alias, library) =>
    library === undefined ? `${alias} is unavailable because its library is turned off.` : `${alias} is unavailable because the ${library} library is turned off.`,
  "dependency-off": (alias) => `${alias} needs a component that is turned off.`,
  "renderer-missing": (alias) => `${alias} cannot be shown by this version.`,
  removed: (alias) => `${alias} is no longer installed.`,
};

/**
 * What each surface adds after a note, or null: the chat's stand-in points the
 * person at the settings page (the fence renders plain text, so no command or
 * backticks); an agent's tools name the command, when the library is known.
 * Only a component whose whole library is off has one.
 */
export const HINTS: Readonly<Record<"chat" | "agent", (reason: UnavailableReason, library?: string) => string | null>> = {
  chat: (reason) => (reason === "pack-off" ? "You can turn it on in GenUI Next → Generative UI → Components." : null),
  agent: (reason, library) => (reason === "pack-off" && library !== undefined ? `To turn on the library, use \`bb genui-next genui library enable ${library}\`.` : null),
};

/** A note with a surface's hint after it, when there is one. */
export const withHint = (note: string, hint: string | null): string => (hint === null ? note : `${note} ${hint}`);

/** One name a fence may use, in the order the library defines it. */
export type VocabularyEntry =
  | { kind: "callable"; alias: string; id: string; rendererKey: string; signature: AnswerSignature; props: z.ZodObject; description: string }
  | { kind: "recipe"; alias: string; id: string; recipe: AnswerRecipe; props: z.ZodObject; description: string }
  // reason: an answer's unavailable entry's, for the chat's hint (HINTS.chat).
  | { kind: "stand-in"; alias: string; id: string; props: z.ZodObject; description: string; note: string; reason?: UnavailableReason };

export interface Vocabulary extends Pick<FenceVocabulary, "callable" | "unavailable" | "slots" | "recipes" | "shapes"> {
  /** The library's components, in definition order. */
  entries: VocabularyEntry[];
}

/**
 * Every name a fence may use under `answer`, and how: callable only when
 * `hasView(rendererKey)`. A callable prop its contract binds to state goes
 * through `bind`.
 */
export function vocabularyOf(answer: ActiveSetAnswer, hasView: (rendererKey: string) => boolean, bind?: Bind): Vocabulary {
  const entries: VocabularyEntry[] = [];
  const callable = new Set<string>();
  const unavailable = new Map<string, string>();
  const slots = new Map<string, SlotRule[]>();
  /** A callable alias's slots, as rules: counts, and which aliases each takes where restricted. */
  const restrict = (alias: string, signature: AnswerSignature) => {
    const rules = signature.params.flatMap((param): SlotRule[] => {
      if (param.type.type !== "slot") return [];
      const multiple = param.type.multiple === true;
      return [
        {
          prop: param.name,
          multiple,
          ...(multiple && typeof param.type.maxItems === "number" ? { maxItems: param.type.maxItems } : {}),
          ...(Array.isArray(param.type.accepts) ? { accepts: (param.type.accepts as string[]).map((id) => aliasOf.get(id) ?? id) } : {}),
        },
      ];
    });
    if (rules.length > 0) slots.set(alias, rules);
  };
  const aliasOf = new Map([...answer.callable, ...answer.recipes, ...answer.unavailable].map((entry) => [entry.id, entry.alias]));
  const shapes = new Map<string, AliasShape>();
  for (const entry of answer.callable) {
    if (!hasView(entry.rendererKey)) {
      unavailable.set(entry.alias, NOTES["renderer-missing"](entry.alias));
      continue;
    }
    callable.add(entry.alias);
    shapes.set(entry.alias, shapeOf(entry.id, entry.signature, entry.stateBindings));
    entries.push({ kind: "callable", alias: entry.alias, id: entry.id, rendererKey: entry.rendererKey, signature: entry.signature, props: propsOf(entry.signature, new Set(entry.stateBindings), bind), description: entry.signature.text });
    restrict(entry.alias, entry.signature);
  }
  const recipes = new Map<string, AnswerRecipe["expansion"]>();
  const blockers = recipeBlockers(answer, new Set(entries.map((e) => e.id)));
  for (const recipe of answer.recipes) {
    if (callable.has(recipe.alias) || unavailable.has(recipe.alias)) continue;
    const props = propsOf(recipe.signature);
    // A recipe writes no $variable yet, whether it renders or stands in.
    shapes.set(recipe.alias, shapeOf(recipe.id, recipe.signature, []));
    const blocker = blockers.get(recipe.id) ?? null;
    if (blocker !== null) {
      const name = aliasOf.get(blocker);
      const note =
        name === undefined
          ? `${recipe.alias} needs a component this version of GenUI Next cannot display.`
          : `${recipe.alias} needs ${name}, which this version of GenUI Next cannot display.`;
      unavailable.set(recipe.alias, note);
      entries.push({ kind: "stand-in", alias: recipe.alias, id: recipe.id, props, description: recipe.signature.text, note });
      continue;
    }
    callable.add(recipe.alias);
    recipes.set(recipe.alias, recipe.expansion);
    // The catalog holds a slot input forwarded into a restricted slot to accept no more than it, so the recipe's own rules suffice.
    restrict(recipe.alias, recipe.signature);
    entries.push({ kind: "recipe", alias: recipe.alias, id: recipe.id, recipe, props, description: recipe.signature.text });
  }
  for (const entry of answer.unavailable) {
    if (callable.has(entry.alias) || unavailable.has(entry.alias)) continue;
    if (entry.reason === "removed") {
      const note = NOTES.removed(entry.alias);
      unavailable.set(entry.alias, note);
      shapes.set(entry.alias, { contract: entry.id, params: new Map(REMOVED_PARAMS.map((name) => [name, "any"])), writes: new Set(), textBounds: new Map() });
      entries.push({ kind: "stand-in", alias: entry.alias, id: entry.id, props: removedProps(), description: note, note, reason: entry.reason });
      continue;
    }
    const note = NOTES[entry.reason](entry.alias, entry.library);
    unavailable.set(entry.alias, note);
    shapes.set(entry.alias, shapeOf(entry.id, entry.signature, []));
    entries.push({
      kind: "stand-in",
      alias: entry.alias,
      id: entry.id,
      props: propsOf(entry.signature),
      description: entry.signature.text,
      note,
      reason: entry.reason,
    });
  }
  // Callable entries whose view is missing still need a stand-in component.
  for (const entry of answer.callable) {
    if (callable.has(entry.alias)) continue;
    shapes.set(entry.alias, shapeOf(entry.id, entry.signature, []));
    entries.push({ kind: "stand-in", alias: entry.alias, id: entry.id, props: propsOf(entry.signature), description: entry.signature.text, note: unavailable.get(entry.alias)! });
  }
  return { entries, callable, unavailable, slots, recipes, shapes };
}

/**
 * Per recipe, the first contract its expansion reaches, in template order,
 * that is neither in `natives` nor such a recipe: what keeps it from being
 * drawn. null when the whole expansion is drawable.
 */
function recipeBlockers(answer: ActiveSetAnswer, natives: ReadonlySet<string>): Map<string, string | null> {
  const byId = new Map(answer.recipes.map((r) => [r.id, r]));
  const known = new Map<string, string | null>();
  const blockerOf = (id: string): string | null => {
    if (natives.has(id)) return null;
    const recipe = byId.get(id);
    if (recipe === undefined) return id;
    if (!known.has(id)) {
      known.set(id, id); // a cycle draws nothing; the catalog refuses one anyway
      known.set(id, within(recipe.template));
    }
    return known.get(id)!;
  };
  const within = (node: RecipeNode): string | null => {
    const own = blockerOf(node.use);
    if (own !== null) return own;
    for (const value of Object.values(node.props)) {
      if (!("nodes" in value)) continue;
      for (const child of value.nodes) {
        const found = within(child);
        if (found !== null) return found;
      }
    }
    return null;
  };
  return new Map(answer.recipes.map((r) => [r.id, blockerOf(r.id)]));
}

/** A slot given too many children, a list where it takes one, or a child it does not take. */
export interface SlotProblem {
  /** The parent's alias, the statement it is written in and lang-core's id for the call. */
  parent: string;
  statement: string;
  componentId?: string;
  message: string;
}

/** The elements in a value: itself, or those in its arrays and plain objects. */
export function elementsIn(value: unknown, out: ElementNode[] = []): ElementNode[] {
  if (Array.isArray(value)) for (const item of value) elementsIn(item, out);
  else if (typeof value === "object" && value !== null) {
    if ((value as { type?: unknown }).type === "element") out.push(value as ElementNode);
    else for (const item of Object.values(value)) elementsIn(item, out);
  }
  return out;
}

/**
 * Each element of a parse once, in document order, with the statement it
 * was written in: the prefix of lang-core's id for the call (`statement` or
 * `statement.k`; statement names have no dot), else the nearest statement.
 */
export function eachElement(root: ElementNode, visit: (element: ElementNode, statement: string) => void): void {
  const seen = new Set<ElementNode>();
  const stack: Array<{ element: ElementNode; statement: string }> = [{ element: root, statement: root.statementId ?? "root" }];
  while (stack.length > 0) {
    const { element, statement } = stack.pop()!;
    if (seen.has(element)) continue;
    seen.add(element);
    const here = element.componentId?.split(".")[0] ?? element.statementId ?? statement;
    visit(element, here);
    for (const child of elementsIn(Object.values(element.props)).reverse()) stack.push({ element: child, statement: here });
  }
}

/** `A`, `A or B`, `A, B or C`. */
const orList = (items: readonly string[]) => (items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} or ${items[items.length - 1]}`);

/**
 * Every slot of a callable alias given what it does not take, by the
 * catalog's own rules (`validateSlot`), said in prose that names the place
 * and the repair:
 * - a list in a single slot, once, whatever it holds: "BoxBoxV1.aside is a
 *   list. Pass one CoreCardV1 directly." ("one component" where any is
 *   taken, "one component directly (A or B)" where several are);
 * - more children than maxItems, counting the components the slot draws
 *   through nested lists: "CoreStackV1.children has 51 components. Use at
 *   most 50 here.", then
 * - each child it does not take: "Item 2 in CoreStackV1.children is
 *   CoreCardV1. Use CoreTextV1 here." A single slot's has no item number.
 */
export function slotProblems(root: ElementNode, slots: FenceVocabulary["slots"]): SlotProblem[] {
  const problems: SlotProblem[] = [];
  eachElement(root, (element, statement) => {
    const problem = (message: string) =>
      problems.push({ parent: element.typeName, statement, ...(element.componentId === undefined ? {} : { componentId: element.componentId }), message });
    for (const rule of slots.get(element.typeName) ?? []) {
      const value = element.props[rule.prop];
      const where = `${element.typeName}.${rule.prop}`;
      if (!rule.multiple && Array.isArray(value)) {
        const accepts = rule.accepts ?? [];
        problem(`${where} is a list. Pass one ${accepts.length === 1 ? accepts[0] : "component"} directly${accepts.length > 1 ? ` (${orList(accepts)})` : ""}.`);
        continue;
      }
      const children = elementsIn(value);
      if (rule.maxItems !== undefined && children.length > rule.maxItems) problem(`${where} has ${children.length} components. Use at most ${rule.maxItems} here.`);
      const accepts = rule.accepts;
      if (accepts === undefined) continue;
      children.forEach((child, i) => {
        const { messages } = validateSlot({ type: "slot", multiple: false, accepts: [...accepts] }, { use: child.typeName, props: {} }, where);
        if (messages.length > 0) problem(`${rule.multiple ? `Item ${i + 1} in ${where}` : where} is ${child.typeName}. Use ${orList(accepts)} here.`);
      });
    }
  });
  return problems;
}
