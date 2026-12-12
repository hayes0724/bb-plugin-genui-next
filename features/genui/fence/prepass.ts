// Decides, for one fence chunk, whether and what to render. App side.
//
// 1. The scanner (../fence-scan.ts): the source bound, the grammar, the
//    counts, and the normalized text. Nothing reaches lang-core before it
//    passes.
// 2. Every component name must be one the library knows (callable or a
//    stand-in); anything else refuses the whole fence.
// 3. A $variable read but never declared refuses once the fence is
//    complete; while it streams, the fence waits for the declaration.
// 4. The normalized text is parsed with createStreamingParser, and the parse
//    is walked: elements of known names, literals, arrays and plain objects
//    only, and the same element limits again (a second check on the
//    scanner). Its statement count and $variables must match the
//    scanner's. A recipe call counts as its full expansion: its own nodes,
//    plus each slot's content once per place the expansion puts it, at the
//    depth it lands. Content of a slot it never places adds nothing but is
//    still walked. A $variable or expression may only be the whole value of
//    a prop of a native or a stand-in (not yet of a recipe), and holds only
//    declared variables, numbers, text, + - * / and negation. A number
//    expression goes in a number prop; text joined with + (lang-core joins
//    when either side is text) goes in a string prop (a removed component's
//    stand-in, which has no signature, takes either), and text is in no other
//    operator. The walk
//    also finds each variable's writers: callable native props in their
//    contract's stateBindings, bound to the whole variable.
// 5. Once the fence is complete (closed or unclosed), a parse error, a
//    missing root, a child in a slot that does not take it (vocabulary.ts,
//    also while streaming, since more text cannot fix it) or an unavailable
//    root refuses the fence, in that order:
//    a root call with a bad argument reports the argument, not "no root".
//    A call to a removed component with more arguments than any component
//    may declare says it was removed, not lang-core's count of its
//    stand-in's placeholder arguments.
//    While it streams, errors more text could fix are not shown.
import { createStreamingParser, type ElementNode, type ParseResult } from "@openuidev/lang-core";
import { FENCE_LIMITS, scanFence, type FenceDiagnostic } from "../fence-scan";
import type { FenceStatus } from "./library";
import { GENUI_LIMITS } from "../schema";
import { NOTES, slotProblems, type FenceVocabulary } from "./vocabulary";

/**
 * A refusal. Past the scanner, `line` and `column` stay 1, except a
 * $variable or expression refusal on a call, which gives its statement's
 * line: the fence shows these above the source. `name` (a component name) and
 * `statement` (a statement name) say what the refusal is about (with both:
 * that component as called in that statement), so the agent checker can
 * place it; the fence ignores them.
 */
export interface PrepassDiagnostic extends FenceDiagnostic {
  name?: string;
  statement?: string;
  /** lang-core's id for the call: its statement, or `statement.k` for the k-th call inside it. */
  componentId?: string;
  /** Set for a child in a slot that does not take it. */
  code?: "slot";
}

export type Prepass =
  /** Show the diagnostics above the source; do not render. */
  | { kind: "refused"; diagnostics: PrepassDiagnostic[] }
  /** Nothing complete to render yet (streaming). */
  | { kind: "waiting" }
  /**
   * Render `text`, the normalized program, whose parse root is `root`.
   * `state` holds each $variable's declared default; `writers` the writer
   * signature of each variable something writes: its sorted, distinct
   * `contract#prop` bindings. A variable without writers is a constant.
   */
  | { kind: "render"; text: string; root: ElementNode; state: Record<string, number>; writers: Record<string, string> };

const at = (message: string, line = 1, column = 1): FenceDiagnostic => ({ line, column, message });

const OVER = FENCE_LIMITS.elements + 1;

/** lang-core's AST discriminants (its isASTNode): an object with one of these as `k` is an expression, not a value. */
const AST_KINDS = new Set(["Comp", "Ref", "StateRef", "RuntimeRef", "BinOp", "UnaryOp", "Ternary", "Member", "Index", "Assign", "Str", "Num", "Bool", "Null", "Arr", "Obj", "Ph"]);
const isExpression = (value: object): value is { k: string } => !Array.isArray(value) && AST_KINDS.has((value as { k?: unknown }).k as string);

const NUMBER_OPERATORS = new Set(["+", "-", "*", "/"]);
const TEXT_ONLY_JOINS = "text can only be joined with +";

/** What a checked expression holds: one whole variable or not, and a number or text. */
interface Checked {
  variable: string | null;
  type: "number" | "string";
}

/**
 * Checks one expression a prop holds: only declared $variables, numbers,
 * text, the four number operators and negation, within the part limit. Text
 * joins with `+` only, and a `+` with text on either side is text (lang-core
 * joins it), so a join's type is decided here. Returns the variable when the
 * expression is exactly one, and its type; a message when refused.
 */
function checkExpression(root: { k: string }, declared: Record<string, unknown>): Checked | string {
  let parts = 0;
  const visit = (node: unknown, top: boolean): Checked["type"] | string => {
    if (++parts > FENCE_LIMITS.expressionNodes) return `an expression of more than ${FENCE_LIMITS.expressionNodes} parts is not allowed`;
    if (node === null || typeof node !== "object" || !isExpression(node)) return "a value of an unexpected kind is not allowed in an expression";
    const e = node as Record<string, unknown> & { k: string };
    switch (e.k) {
      case "StateRef":
        if (typeof e.n !== "string") return "a StateRef expression is not allowed";
        // Every declared variable is a finite number (sameState).
        return Object.hasOwn(declared, e.n) ? "number" : `${e.n} is read but never declared.`;
      case "Num":
        // A number on its own is a literal by the time lang-core is done; only an operand may be a Num.
        return !top && typeof e.v === "number" && Number.isFinite(e.v) ? "number" : "a Num expression is not allowed";
      case "Str":
        // The same for text: only a join's operand may be a Str.
        return !top && typeof e.v === "string" ? "string" : "a Str expression is not allowed";
      case "BinOp": {
        if (typeof e.op !== "string" || !NUMBER_OPERATORS.has(e.op)) return `the ${String(e.op)} operator is not allowed`;
        const left = visit(e.left, false);
        if (left !== "number" && left !== "string") return left;
        const right = visit(e.right, false);
        if (right !== "number" && right !== "string") return right;
        if (left === "number" && right === "number") return "number";
        return e.op === "+" ? "string" : TEXT_ONLY_JOINS;
      }
      case "UnaryOp": {
        if (e.op !== "-") return `the ${String(e.op)} operator is not allowed`;
        const operand = visit(e.operand, false);
        return operand === "string" ? TEXT_ONLY_JOINS : operand;
      }
      default:
        return `a ${e.k} expression is not allowed`;
    }
  };
  const type = visit(root, true);
  if (type !== "number" && type !== "string") return type;
  return { variable: root.k === "StateRef" ? (root as unknown as { n: string }).n : null, type };
}

/** Why an expression of this type cannot be the value of a prop of that type, or null when it can. */
function propTypeProblem(alias: string, prop: string, propType: string, type: Checked["type"]): string | null {
  // A removed alias's stand-in has no signature to check against.
  if (propType === type || propType === "any") return null;
  const head = `${alias}'s ${prop} is a ${propType} prop: `;
  if (propType === "string") return `${head}a number is not text: join it with text, as "Total " + $a.`;
  if (propType === "number") return `${head}joined text is not a number.`;
  return `${head}a $variable or expression can only be the value of a number prop, or of a string prop as text joined with +.`;
}

interface WalkContext {
  known: (name: string) => boolean;
  shapes: FenceVocabulary["shapes"];
  /** Callable recipes' expansions, which a recipe call counts as. */
  recipes: FenceVocabulary["recipes"];
  declared: Record<string, unknown>;
  /** The source line of a statement, by name. */
  lineOf: (statement: string) => number;
}

interface Walked {
  elements: number;
  depth: number;
  /** Each variable's writers, as `contract#prop`. */
  writers: Map<string, Set<string>>;
}

/**
 * Elements and nesting of a parse, memoized by node identity, and who writes
 * each variable; a diagnostic for a value outside the allowlist. A $variable
 * or expression may only be the whole value of a number prop, or a join
 * of text the whole value of a string prop.
 */
function walk(root: unknown, ctx: WalkContext): Walked | PrepassDiagnostic {
  const memo = new Map<object, { elements: number; depth: number }>();
  const writers = new Map<string, Set<string>>();
  const visit = (node: unknown, nesting: number): { elements: number; depth: number } | PrepassDiagnostic => {
    if (node === null || typeof node === "string" || typeof node === "number" || typeof node === "boolean") return { elements: 0, depth: 0 };
    if (typeof node !== "object") return at(`a ${typeof node} value is not allowed`);
    if (nesting > FENCE_LIMITS.valueDepth) return at(`values nested more than ${FENCE_LIMITS.valueDepth} deep`);
    const seen = memo.get(node);
    if (seen !== undefined) return seen;
    if (isExpression(node)) return at("$variables and expressions can only be a component's argument.");
    let children: unknown[];
    let isElement = false;
    if (Array.isArray(node)) children = node;
    else if ((node as { type?: unknown }).type === "element") {
      const element = node as ElementNode;
      if (!ctx.known(element.typeName)) return at(`${element.typeName} is not a known component`);
      const expansion = ctx.recipes.get(element.typeName);
      if (expansion !== undefined) {
        // Recipes take no $variables yet: their expansion is drawn from literal
        // props. lang-core sets hasDynamicProps when a slot child, at any
        // depth, uses one too, so that is refused here as well.
        if (element.hasDynamicProps) {
          const statement = typeof element.componentId === "string" ? element.componentId.split(".")[0]! : undefined;
          return {
            ...at(`${element.typeName} is a custom component, which cannot take $variables or expressions yet: not as an argument, and not in the components placed inside it.`, statement === undefined ? 1 : ctx.lineOf(statement)),
            name: element.typeName,
            ...(statement === undefined ? {} : { statement }),
          };
        }
        const result = { elements: expansion.nodes, depth: expansion.depth };
        for (const [name, value] of Object.entries(element.props)) {
          const counted = visit(value, nesting + 1);
          if ("message" in counted) return counted;
          const slot = expansion.slots[name];
          if (slot === undefined) {
            result.elements += counted.elements;
            result.depth = Math.max(result.depth, counted.depth + 1);
          } else if (slot.placements > 0) {
            // The count is capped already; multiply, then cap again.
            result.elements += slot.placements * counted.elements;
            result.depth = Math.max(result.depth, slot.depth - 1 + counted.depth);
          } else if (counted.elements > FENCE_LIMITS.elements || counted.depth > FENCE_LIMITS.elementDepth) {
            result.elements = OVER;
          }
          result.elements = Math.min(result.elements, OVER);
        }
        memo.set(node, result);
        return result;
      }
      isElement = true;
      children = [];
      const shape = ctx.shapes.get(element.typeName);
      const statement = typeof element.componentId === "string" ? element.componentId.split(".")[0]! : undefined;
      const on = (message: string): PrepassDiagnostic => ({
        ...at(message, statement === undefined ? 1 : ctx.lineOf(statement)),
        name: element.typeName,
        ...(statement === undefined ? {} : { statement }),
      });
      for (const [prop, value] of Object.entries(element.props)) {
        if (value === null || typeof value !== "object" || !isExpression(value)) {
          children.push(value);
          continue;
        }
        const checked = checkExpression(value, ctx.declared);
        if (typeof checked === "string") return on(checked);
        const problem = propTypeProblem(element.typeName, prop, shape?.params.get(prop) ?? "unknown", checked.type);
        if (problem !== null) return on(problem);
        if (checked.variable !== null && shape !== undefined && shape.writes.has(prop)) {
          const set = writers.get(checked.variable) ?? new Set<string>();
          set.add(`${shape.contract}#${prop}`);
          writers.set(checked.variable, set);
        }
      }
    } else if (Object.getPrototypeOf(node) === Object.prototype) {
      if ("type" in node && typeof (node as { type?: unknown }).type === "string") return at(`a ${(node as { type: string }).type} value is not allowed`);
      children = Object.values(node);
    } else return at("a value of an unexpected kind is not allowed");
    let elements = isElement ? 1 : 0;
    let depth = 0;
    for (const child of children) {
      const counted = visit(child, nesting + 1);
      if ("message" in counted) return counted;
      elements = Math.min(elements + counted.elements, OVER);
      depth = Math.max(depth, counted.depth);
    }
    const result = { elements, depth: depth + (isElement ? 1 : 0) };
    memo.set(node, result);
    return result;
  };
  const counted = visit(root, 1);
  return "message" in counted ? counted : { ...counted, writers };
}

/** Whether lang-core's declarations are exactly the scanner's, each a finite number. */
function sameState(declared: Record<string, unknown>, scanned: ReadonlyArray<{ name: string; value: number }>): boolean {
  const names = Object.keys(declared);
  if (names.length !== scanned.length) return false;
  return scanned.every(({ name, value }) => Object.hasOwn(declared, name) && declared[name] === value && Number.isFinite(value));
}

export function prepass(code: string, status: FenceStatus, fence: FenceVocabulary): Prepass {
  const complete = status !== "streaming";
  const scan = scanFence(code, { complete });
  if (!scan.ok) return { kind: "refused", diagnostics: scan.diagnostics };

  const known = (name: string) => fence.callable.has(name) || fence.unavailable.has(name);
  const unknown = scan.types.filter((name) => !known(name));
  if (unknown.length > 0) return { kind: "refused", diagnostics: unknown.map((name) => ({ ...at(`${name} is not a known component.`), name })) };
  if (scan.text === "") return complete ? { kind: "refused", diagnostics: [at("The block has no statements.")] } : { kind: "waiting" };

  if (scan.undeclaredState.length > 0) {
    // While the fence streams, a declaration may still be on its way.
    if (!complete) return { kind: "waiting" };
    return { kind: "refused", diagnostics: scan.undeclaredState.map((name) => at(`${name} is read but never declared.`)) };
  }

  const parsed: ParseResult = createStreamingParser(fence.schema).set(scan.text, complete);
  if (parsed.meta.statementCount !== scan.statements.length) {
    return { kind: "refused", diagnostics: [at(`The scanner and the parser disagree (${scan.statements.length} and ${parsed.meta.statementCount} statements).`)] };
  }
  if (parsed.rootExpression !== undefined || parsed.queryStatements.length > 0 || parsed.mutationStatements.length > 0) {
    return { kind: "refused", diagnostics: [at("Queries, mutations and top-level expressions are not allowed in a fence.")] };
  }
  const declared = parsed.stateDeclarations as Record<string, unknown>;
  if (!sameState(declared, scan.state)) return { kind: "refused", diagnostics: [at("The scanner and the parser disagree about the $variables.")] };
  const lines = new Map(scan.statements.map((s) => [s.name, s.line]));
  const counted = walk(parsed.root, { known, shapes: fence.shapes, recipes: fence.recipes, declared, lineOf: (name) => lines.get(name) ?? 1 });
  if ("message" in counted) return { kind: "refused", diagnostics: [counted] };
  if (counted.elements > FENCE_LIMITS.elements || counted.depth > FENCE_LIMITS.elementDepth) {
    return { kind: "refused", diagnostics: [at("The block is larger than a fence may render.")] };
  }

  if (complete) {
    // lang-core drops a root call that fails validation, so a null root
    // usually means a bad argument: its error comes first.
    const errors = parsed.meta.errors;
    const blocking = errors.filter((e) => e.severity !== "warning" && e.code !== "no-root");
    if (blocking.length > 0) {
      const message = (e: (typeof blocking)[number]) => {
        // A removed alias's stand-in declares placeholder arguments, as many as any component may; lang-core's
        // count of them says nothing about the component, so the refusal says it was removed and what no call takes.
        const note = e.component === undefined ? undefined : fence.unavailable.get(e.component);
        if (e.code === "excess-args" && note !== undefined && note === NOTES.removed(e.component!)) {
          return `${note} No call takes more than ${GENUI_LIMITS.maxProps} arguments.`;
        }
        return `${e.component}${e.path ? ` ${e.path}` : ""}: ${e.message}`;
      };
      return {
        kind: "refused",
        diagnostics: blocking.map((e) => ({
          ...at(message(e)),
          ...(e.component === undefined ? {} : { name: e.component }),
          ...(e.statementId === undefined ? {} : { statement: e.statementId }),
        })),
      };
    }
    if (errors.some((e) => e.code === "no-root") || !scan.statements.some((s) => s.name === "root")) {
      return { kind: "refused", diagnostics: [at("The block has no root: name the top component's statement `root`.")] };
    }
    if (parsed.root === null) return { kind: "refused", diagnostics: [at("The block's root could not be read.")] };
  }
  if (parsed.root !== null) {
    const problems = slotProblems(parsed.root, fence.slots);
    if (problems.length > 0) {
      return {
        kind: "refused",
        diagnostics: problems.map((p) => ({ ...at(p.message), name: p.parent, statement: p.statement, ...(p.componentId === undefined ? {} : { componentId: p.componentId }), code: "slot" as const })),
      };
    }
  }
  const rootName = parsed.root?.typeName;
  if (rootName !== undefined && fence.unavailable.has(rootName)) return { kind: "refused", diagnostics: [{ ...at(fence.unavailable.get(rootName)!), name: rootName, statement: "root" }] };
  if (parsed.root === null) return { kind: "waiting" };
  const state = Object.fromEntries(scan.state.map(({ name, value }) => [name, value]));
  const writers = Object.fromEntries([...counted.writers].map(([name, set]) => [name, [...set].sort().join(" ")]));
  return { kind: "render", text: scan.text, root: parsed.root, state, writers };
}
