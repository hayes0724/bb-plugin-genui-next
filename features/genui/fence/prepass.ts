// Decides, for one fence chunk, whether and what to render. App side.
//
// 1. The scanner (../fence-scan.ts): the source bound, the grammar, the
//    counts, and the normalized text. Nothing reaches lang-core before it
//    passes.
// 2. Every component name must be one the library knows (callable or a
//    stand-in); anything else refuses the whole fence.
// 3. The normalized text is parsed with createStreamingParser, and the parse
//    is walked: elements of known names, literals, arrays and plain objects
//    only, and the same element limits again (a second check on the
//    scanner). Its statement count must match the scanner's. A recipe call
//    counts as its full expansion: its own nodes, plus each slot's content
//    once per place the expansion puts it, at the depth it lands. Content
//    of a slot it never places adds nothing but is still walked.
// 4. Once the fence is complete (closed or unclosed), a parse error, a
//    missing root, a child in a slot that does not take it (vocabulary.ts,
//    also while streaming, since more text cannot fix it) or an unavailable
//    root refuses the fence, in that order:
//    a root call with a bad argument reports the argument, not "no root".
//    While it streams, errors more text could fix are not shown.
import { createStreamingParser, type ElementNode, type ParseResult } from "@openuidev/lang-core";
import { FENCE_LIMITS, scanFence, type FenceDiagnostic } from "../fence-scan";
import type { FenceStatus } from "./library";
import { slotProblems, type FenceVocabulary } from "./vocabulary";

/**
 * A refusal. Past the scanner, `line` and `column` stay 1: the fence shows
 * these above the source without a position. `name` (a component name) and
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
  /** Render `text`, the normalized program, whose parse root is `root`. */
  | { kind: "render"; text: string; root: ElementNode };

const at = (message: string, line = 1, column = 1): FenceDiagnostic => ({ line, column, message });

const OVER = FENCE_LIMITS.elements + 1;

/** Elements and nesting of a parse, memoized by node identity; a message for a value outside the allowlist. */
function walk(root: unknown, known: (name: string) => boolean, recipes: FenceVocabulary["recipes"]): { elements: number; depth: number } | string {
  const memo = new Map<object, { elements: number; depth: number }>();
  const visit = (node: unknown, nesting: number): { elements: number; depth: number } | string => {
    if (node === null || typeof node === "string" || typeof node === "number" || typeof node === "boolean") return { elements: 0, depth: 0 };
    if (typeof node !== "object") return `a ${typeof node} value is not allowed`;
    if (nesting > FENCE_LIMITS.valueDepth) return `values nested more than ${FENCE_LIMITS.valueDepth} deep`;
    const seen = memo.get(node);
    if (seen !== undefined) return seen;
    let children: unknown[];
    let isElement = false;
    if (Array.isArray(node)) children = node;
    else if ((node as { type?: unknown }).type === "element") {
      const element = node as ElementNode;
      if (!known(element.typeName)) return `${element.typeName} is not a known component`;
      if (element.hasDynamicProps) return `${element.typeName} uses state or expressions, which fences do not allow`;
      const expansion = recipes.get(element.typeName);
      if (expansion !== undefined) {
        const result = { elements: expansion.nodes, depth: expansion.depth };
        for (const [name, value] of Object.entries(element.props)) {
          const counted = visit(value, nesting + 1);
          if (typeof counted === "string") return counted;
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
      children = Object.values(element.props);
    } else if (Object.getPrototypeOf(node) === Object.prototype) {
      if ("type" in node && typeof (node as { type?: unknown }).type === "string") return `a ${(node as { type: string }).type} value is not allowed`;
      children = Object.values(node);
    } else return "a value of an unexpected kind is not allowed";
    let elements = isElement ? 1 : 0;
    let depth = 0;
    for (const child of children) {
      const counted = visit(child, nesting + 1);
      if (typeof counted === "string") return counted;
      elements = Math.min(elements + counted.elements, OVER);
      depth = Math.max(depth, counted.depth);
    }
    const result = { elements, depth: depth + (isElement ? 1 : 0) };
    memo.set(node, result);
    return result;
  };
  return visit(root, 1);
}

export function prepass(code: string, status: FenceStatus, fence: FenceVocabulary): Prepass {
  const complete = status !== "streaming";
  const scan = scanFence(code, { complete });
  if (!scan.ok) return { kind: "refused", diagnostics: scan.diagnostics };

  const known = (name: string) => fence.callable.has(name) || fence.unavailable.has(name);
  const unknown = scan.types.filter((name) => !known(name));
  if (unknown.length > 0) return { kind: "refused", diagnostics: unknown.map((name) => ({ ...at(`${name} is not a known component.`), name })) };
  if (scan.text === "") return complete ? { kind: "refused", diagnostics: [at("The block has no statements.")] } : { kind: "waiting" };

  const parsed: ParseResult = createStreamingParser(fence.schema).set(scan.text, complete);
  if (parsed.meta.statementCount !== scan.statements.length) {
    return { kind: "refused", diagnostics: [at(`The scanner and the parser disagree (${scan.statements.length} and ${parsed.meta.statementCount} statements).`)] };
  }
  if (parsed.rootExpression !== undefined || Object.keys(parsed.stateDeclarations).length > 0 || parsed.queryStatements.length > 0 || parsed.mutationStatements.length > 0) {
    return { kind: "refused", diagnostics: [at("State, queries and expressions are not allowed in a fence.")] };
  }
  const counted = walk(parsed.root, known, fence.recipes);
  if (typeof counted === "string") return { kind: "refused", diagnostics: [at(counted)] };
  if (counted.elements > FENCE_LIMITS.elements || counted.depth > FENCE_LIMITS.elementDepth) {
    return { kind: "refused", diagnostics: [at("The block is larger than a fence may render.")] };
  }

  if (complete) {
    // lang-core drops a root call that fails validation, so a null root
    // usually means a bad argument: its error comes first.
    const errors = parsed.meta.errors;
    const blocking = errors.filter((e) => e.severity !== "warning" && e.code !== "no-root");
    if (blocking.length > 0) {
      const message = (e: (typeof blocking)[number]) => `${e.component}${e.path ? ` ${e.path}` : ""}: ${e.message}`;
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
  return { kind: "render", text: scan.text, root: parsed.root };
}
