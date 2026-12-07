// A Custom recipe drawn in a fence: its template expanded from the answer
// alone, on each render. App side. No request, no import, no new element
// kind: each node is the view its contract's callable entry names now.
//
// - Projection. `{input: p}` takes the call's prop `p` (left out while it is
//   missing or still streaming in), `{value: v}` is the literal, and
//   `{nodes: [...]}` passes the template's own children, which this module
//   draws when the view renders them.
// - A nested recipe expands in place; the catalog bounded its depth and
//   refused cycles.
// - Identity. A drawn node is `<call's componentId>~<path>`, the path being
//   the prop names and indexes down the template (`p.children.n.0`), with
//   `/` where it enters a nested recipe's template. Its contract is the chain
//   from the called recipe down to the node's own contract:
//   `custom/outer@1>custom/inner@1>core/text@1`.
// - A reply's own child, passed through a slot input, is not drawn here: it
//   goes to react-lang's renderNode with its own identity.
import { Fragment, type ComponentType, type ReactNode } from "react";
import type { AnswerRecipe, AnswerSignature } from "../active-answer";
import type { RecipeNode } from "../schema";
import type { ViewProps } from "./views";

/** What a contract ID in a template draws as: a native view, or another recipe. */
export type RecipeTarget = { kind: "native"; alias: string; signature: AnswerSignature; View: ComponentType<ViewProps> } | { kind: "recipe"; recipe: AnswerRecipe };

/** Where a node of an expansion is: the call's props it projects from, and its identity so far. */
interface Scope {
  input: Readonly<Record<string, unknown>>;
  /** The call's componentId; null when react-lang gave none. */
  callId: string | null;
  /** Recipe IDs from the called recipe down: `custom/outer@1>custom/inner@1`. */
  chain: string;
  path: string;
}

export interface Expansion {
  targets: ReadonlyMap<string, RecipeTarget>;
  /** Draws one native node with its projected props, inside its own boundary and place. */
  drawNative(target: Extract<RecipeTarget, { kind: "native" }>, contractId: string, props: Record<string, unknown>, place: { componentId: string; contract: string } | null, renderNode: (value: unknown) => ReactNode): ReactNode;
  /** react-lang's renderNode, for anything the template did not make. */
  renderNode(value: unknown): ReactNode;
}

const EXPANDED = Symbol("gnx.expanded");
interface Expanded {
  readonly [EXPANDED]: true;
  readonly node: RecipeNode;
  readonly scope: Scope;
}
const isExpanded = (value: unknown): value is Expanded => typeof value === "object" && value !== null && EXPANDED in value;

const step = (path: string, segment: string) => (path === "" || path.endsWith("/") ? `${path}${segment}` : `${path}.${segment}`);

/** A node's props: the call's inputs, the literals, and its template children as values only this module draws. */
function project(node: RecipeNode, scope: Scope, signature: AnswerSignature): Record<string, unknown> {
  const props: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(node.props)) {
    if ("input" in value) {
      const given = scope.input[value.input];
      if (given !== undefined) props[name] = given;
    } else if ("value" in value) {
      props[name] = value.value;
    } else {
      const children = value.nodes.map((child, i): Expanded => ({ [EXPANDED]: true, node: child, scope: { ...scope, path: step(scope.path, `p.${name}.n.${i}`) } }));
      const param = signature.params.find((p) => p.name === name);
      props[name] = param?.type.multiple === true ? children : children[0];
    }
  }
  return props;
}

/**
 * The template of `recipe`, called with `input` as `callId`, drawn. Every
 * `use` must be in `targets`; the library only makes a recipe callable when
 * its whole expansion is.
 */
export function expandTemplate(recipe: AnswerRecipe, input: Readonly<Record<string, unknown>>, callId: string | null, expansion: Expansion): ReactNode {
  const draw = (node: RecipeNode, scope: Scope): ReactNode => {
    const target = expansion.targets.get(node.use);
    if (target === undefined) throw new Error(`${node.use} is not drawable here`);
    if (target.kind === "recipe") {
      const props = project(node, scope, target.recipe.signature);
      return draw(target.recipe.template, { input: props, callId: scope.callId, chain: `${scope.chain}>${node.use}`, path: `${scope.path}/` });
    }
    const props = project(node, scope, target.signature);
    const place = scope.callId === null ? null : { componentId: `${scope.callId}~${scope.path}`, contract: `${scope.chain}>${node.use}` };
    return expansion.drawNative(target, node.use, props, place, renderNode);
  };
  const renderNode = (value: unknown): ReactNode => {
    if (isExpanded(value)) return draw(value.node, value.scope);
    if (Array.isArray(value) && value.some(isExpanded)) return value.map((item, i) => <Fragment key={i}>{renderNode(item)}</Fragment>);
    return expansion.renderNode(value);
  };
  return draw(recipe.template, { input, callId, chain: recipe.id, path: "" });
}
