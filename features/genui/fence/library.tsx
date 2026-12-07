// The OpenUI library a fence renders with, built from one active-set answer.
// App side. Rebuilt only when the answer's library key changes.
//
// - A callable alias becomes a component with its real signature (props in
//   call order, so positional arguments map) and the native view its
//   renderer key names, wrapped in a per-node boundary.
// - An unavailable alias becomes a stand-in with the same signature, so a
//   call still parses and maps, and its view says why it is not shown. Its
//   siblings render around it.
// - Anything else is unknown; the pre-pass refuses it before rendering.
//
// Which names are callable or stand-ins, and their prop schemas, come from
// vocabulary.ts, which the server's checker shares.
//
// Each rendered node also says who it is for local state (fence-state.tsx):
// lang-core's id for the call, which react-lang exposes only through
// bindSource, and its contract.
import { createLibrary, defineComponent, type BindSource, type Library } from "@openuidev/react-lang";
import { Component, createContext, type ComponentType, type ReactNode } from "react";
import type { ActiveSetAnswer } from "../active-answer";
import { NodePlaceContext } from "./fence-state";
import { vocabularyOf, type FenceVocabulary } from "./vocabulary";
import { FENCE_VIEWS, StandIn, type ViewProps } from "./views";

export type FenceStatus = "streaming" | "closed" | "unclosed";

/** The fence's status, for the node boundaries. */
export const FenceStatusContext = createContext<FenceStatus>("closed");

/** The rendering library, and the names the pre-pass reads (vocabulary.ts). */
export interface FenceLibrary extends FenceVocabulary {
  library: Library;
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

export function buildFenceLibrary(
  answer: ActiveSetAnswer,
  libraryKey: string,
  views: Readonly<Record<string, ComponentType<ViewProps>>> = FENCE_VIEWS,
): FenceLibrary {
  const { entries, callable, unavailable, slots } = vocabularyOf(answer, (key) => views[key] !== undefined);
  const components = entries.map((entry) => {
    if (entry.kind === "stand-in") {
      const note = entry.note;
      return defineComponent({ name: entry.alias, props: entry.props, description: entry.description, component: () => <StandIn note={note} /> });
    }
    const View = views[entry.rendererKey]!;
    const contract = entry.id;
    const Node = ({ props, renderNode, bindSource }: ViewProps & { bindSource?: BindSource }) => {
      const componentId = componentIdOf(bindSource);
      return (
        <NodeBoundary alias={entry.alias} resetKey={`${libraryKey}|${digest(props)}`}>
          <NodePlaceContext.Provider value={componentId === null ? null : { componentId, contract }}>
            <View props={props} renderNode={renderNode} />
          </NodePlaceContext.Provider>
        </NodeBoundary>
      );
    };
    return defineComponent({ name: entry.alias, props: entry.props, description: entry.description, component: Node });
  });
  const library = createLibrary({ components });
  return { library, schema: library.toJSONSchema(), callable, unavailable, slots };
}
