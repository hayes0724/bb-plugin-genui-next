// The OpenUI library a fence renders with, built from one active-set answer.
// App side. Rebuilt only when the answer's library key changes.
//
// - A callable alias becomes a component with its real signature (props in
//   call order, so positional arguments map) and the native view its
//   renderer key names, wrapped in a per-node boundary. Props its contract
//   lists in stateBindings are reactive: a $variable passed whole arrives as
//   react-lang's binding, which the view writes.
// - A callable recipe becomes a component with its own signature that draws
//   its template (recipe.tsx). Its call sits in a per-node boundary of its
//   own, so a template that throws as it expands shows the call's note,
//   never what an older library drew.
// - An unavailable alias becomes a stand-in with the same signature, so a
//   call still parses and maps, and its view says why it is not shown. Its
//   siblings render around it. A removed alias's stand-in takes any
//   arguments, the answer carrying no signature for it (vocabulary.ts).
// - Anything else is unknown; the pre-pass refuses it before rendering.
//
// Which names are callable or stand-ins, and their prop schemas, come from
// vocabulary.ts, which the server's checker shares.
//
// Each rendered node also says who it is for local state (fence-state.tsx):
// lang-core's id for the call, which react-lang exposes only through
// bindSource, and its contract.
//
// A rebuild keeps every node mounted. Each alias and contract has one Node
// component for the whole session (nodeFor), and every library built after
// points at it; a new function would be a new component type to React, and
// every node in a mounted fence would remount, losing view-local drafts and
// focus. What a Node draws (a view, a recipe's template or a stand-in), the
// templates' targets and its boundary's reset key come from the library
// being rendered, through FenceViewsContext, read at render time. So a
// binding swap changes only the swapped node's view, and a node that failed
// under one view retries under the next.
//
// A native view draws with its contract's look, read from FenceLookContext
// when it renders (look.ts), so a style edit never rebuilds the library.
import { createLibrary, defineComponent, reactive, type BindSource, type Library } from "@openuidev/react-lang";
import { Component, createContext, useContext, type ComponentType, type ReactNode } from "react";
import type { ActiveSetAnswer } from "../active-answer";
import { NodePlaceContext, type NodePlace } from "./fence-state";
import { FenceLookContext } from "./look";
import { expandTemplate, type Expansion, type RecipeTarget } from "./recipe";
import { HINTS, vocabularyOf, withHint, type FenceVocabulary } from "./vocabulary";
import type { AnswerRecipe } from "../active-answer";
import { FENCE_VIEWS, StandIn, type ViewProps } from "./views";

export type FenceStatus = "streaming" | "closed" | "unclosed";

/** The fence's status, for the node boundaries. */
export const FenceStatusContext = createContext<FenceStatus>("closed");

/** What one alias draws under a library: a native view, a recipe's template, or a stand-in with its note. */
type Rendering = { kind: "view"; View: ComponentType<ViewProps> } | { kind: "recipe"; recipe: AnswerRecipe } | { kind: "stand-in"; note: string };

/** What every alias draws under one library, what templates' contract IDs draw as, and the library's key. */
export interface FenceViews {
  libraryKey: string;
  byAlias: ReadonlyMap<string, Rendering>;
  targets: ReadonlyMap<string, RecipeTarget>;
}

/** The views of the library being rendered, which the fence provides around its Renderer. */
export const FenceViewsContext = createContext<FenceViews | null>(null);

/** The rendering library, its views, and the names the pre-pass reads (vocabulary.ts). */
export interface FenceLibrary extends FenceVocabulary {
  library: Library;
  views: FenceViews;
}

/** A short, stable digest of a node's props, so a boundary retries when they change. */
function digest(value: unknown): string {
  let text: string;
  try {
    text = JSON.stringify(value) ?? "";
  } catch {
    return "unhashable";
  }
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  return `${text.length}:${(hash >>> 0).toString(36)}`;
}

interface NodeBoundaryProps {
  alias: string;
  resetKey: string;
  children: ReactNode;
}

/**
 * Keeps a throwing view inside its node: while streaming it shows a small
 * placeholder (its props may still be partial), after that a note. A new
 * library or new props retry it.
 */
class NodeBoundary extends Component<NodeBoundaryProps, { failed: boolean; resetKey: string }> {
  static contextType = FenceStatusContext;
  declare context: FenceStatus;
  state = { failed: false, resetKey: this.props.resetKey };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  static getDerivedStateFromProps(props: NodeBoundaryProps, state: { failed: boolean; resetKey: string }) {
    return props.resetKey === state.resetKey ? null : { failed: false, resetKey: props.resetKey };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    if (this.context === "streaming") return <span data-gnx-fence-node-placeholder="" aria-busy="true" className="block h-6" />;
    return <StandIn note={`${this.props.alias} could not be shown.`} />;
  }
}

/**
 * The node's statement name, or lang-core's `name.n` for a call inside one:
 * the root of react-lang's source binding.
 */
function componentIdOf(bindSource: BindSource | undefined): string | null {
  const id = bindSource?.()?.["data-openui-source"];
  return typeof id === "string" && id !== "" ? id : null;
}

/**
 * One drawn node: its view in its own boundary, saying who it is. Keyed by
 * its contract, so a node a template now draws under another contract (a
 * nested recipe swapped at the same path) is a new node, with none of the
 * other's local state; a rebuild alone keeps it mounted.
 */
function drawn(alias: string, libraryKey: string, place: NodePlace | null, props: Record<string, unknown>, body: ReactNode): ReactNode {
  return (
    <NodeBoundary key={place?.contract ?? alias} alias={alias} resetKey={`${libraryKey}|${digest(props)}`}>
      <NodePlaceContext.Provider value={place}>{body}</NodePlaceContext.Provider>
    </NodeBoundary>
  );
}

/** Draws a recipe call's template, inside the call's own boundary. */
function RecipeBody({ recipe, props, callId, expansion }: { recipe: AnswerRecipe; props: Record<string, unknown>; callId: string | null; expansion: Expansion }) {
  return <>{expandTemplate(recipe, props, callId, expansion)}</>;
}

type NodeProps = ViewProps & { bindSource?: BindSource };
type FenceNodeComponent = ((props: NodeProps) => ReactNode) & { displayName?: string };

const nodes = new Map<string, FenceNodeComponent>();

/**
 * The one Node for `alias` under `contract`, made on first use. It closes
 * over nothing a rebuild changes: what it draws and its reset key are read
 * from the library being rendered. An alias reused for another contract is
 * another Node, and remounts.
 */
function nodeFor(alias: string, contract: string): FenceNodeComponent {
  const id = `${alias}\n${contract}`;
  const known = nodes.get(id);
  if (known !== undefined) return known;
  function FenceNode({ props, renderNode, bindSource }: NodeProps) {
    const views = useContext(FenceViewsContext);
    const looks = useContext(FenceLookContext);
    // A library draws only where its views are provided: the fence does, around its Renderer.
    if (views === null) throw new Error(`${alias} rendered without FenceViewsContext`);
    const rendering = views.byAlias.get(alias);
    if (rendering === undefined) return null;
    if (rendering.kind === "stand-in") return <StandIn note={rendering.note} />;
    const callId = componentIdOf(bindSource);
    const place = callId === null ? null : { componentId: callId, contract };
    if (rendering.kind === "view") return drawn(alias, views.libraryKey, place, props, <rendering.View props={props} renderNode={renderNode} look={looks[contract]} />);
    const expansion: Expansion = {
      targets: views.targets,
      renderNode,
      drawNative: (target, contractId, nodeProps, nodePlace, render) =>
        drawn(
          target.alias,
          views.libraryKey,
          nodePlace === null ? null : { ...nodePlace, libraryKey: views.libraryKey },
          nodeProps,
          <target.View props={nodeProps} renderNode={render} look={looks[contractId]} />,
        ),
    };
    return drawn(alias, views.libraryKey, place, props, <RecipeBody recipe={rendering.recipe} props={props} callId={callId} expansion={expansion} />);
  }
  FenceNode.displayName = `FenceNode(${alias})`;
  nodes.set(id, FenceNode);
  return FenceNode;
}

export function buildFenceLibrary(
  answer: ActiveSetAnswer,
  libraryKey: string,
  views: Readonly<Record<string, ComponentType<ViewProps>>> = FENCE_VIEWS,
): FenceLibrary {
  const { entries, callable, unavailable, slots, recipes, shapes } = vocabularyOf(answer, (key) => views[key] !== undefined, reactive);
  // What a template's contract IDs draw as: the callable natives with a view, and the drawable recipes.
  const targets = new Map<string, RecipeTarget>();
  const byAlias = new Map<string, Rendering>();
  for (const entry of entries) {
    if (entry.kind === "callable") {
      const View = views[entry.rendererKey]!;
      targets.set(entry.id, { kind: "native", alias: entry.alias, signature: entry.signature, View });
      byAlias.set(entry.alias, { kind: "view", View });
    } else if (entry.kind === "recipe") {
      targets.set(entry.id, { kind: "recipe", recipe: entry.recipe });
      byAlias.set(entry.alias, { kind: "recipe", recipe: entry.recipe });
    } else {
      byAlias.set(entry.alias, { kind: "stand-in", note: withHint(entry.note, entry.reason === undefined ? null : HINTS.chat(entry.reason)) });
    }
  }
  const components = entries.map((entry) =>
    defineComponent({ name: entry.alias, props: entry.props, description: entry.description, component: nodeFor(entry.alias, entry.id) }),
  );
  const library = createLibrary({ components });
  return { library, schema: library.toJSONSchema(), callable, unavailable, slots, recipes, shapes, views: { libraryKey, byAlias, targets } };
}
