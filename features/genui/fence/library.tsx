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
// Each rendered node also says who it is for local state (fence-state.tsx):
// lang-core's id for the call, which react-lang exposes only through
// bindSource, and its contract.
import { createLibrary, defineComponent, type BindSource, type Library } from "@openuidev/react-lang";
import type { LibraryJSONSchema } from "@openuidev/lang-core";
import { Component, createContext, type ReactNode } from "react";
import { z } from "zod";
import type { ActiveSetAnswer, AnswerSignature, UnavailableReason } from "../active-answer";
import { NodePlaceContext } from "./fence-state";
import { FENCE_VIEWS, StandIn, type ViewProps } from "./views";

export type FenceStatus = "streaming" | "closed" | "unclosed";

/** The fence's status, for the node boundaries. */
export const FenceStatusContext = createContext<FenceStatus>("closed");

export interface FenceLibrary {
  library: Library;
  schema: LibraryJSONSchema;
  /** Aliases that render. */
  callable: ReadonlySet<string>;
  /** Aliases that stand in, with the note they show. */
  unavailable: ReadonlyMap<string, string>;
}

type ParamType = Record<string, unknown> & { type?: unknown };

/** The zod schema of a prop type as packs declare it (schema.ts). */
function zodOf(type: ParamType): z.ZodType {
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

const propsOf = (signature: AnswerSignature) =>
  z.object(
    Object.fromEntries(
      [...signature.params]
        .sort((a, b) => a.position - b.position)
        .map((param) => [param.name, param.optional ? zodOf(param.type).optional() : zodOf(param.type)]),
    ),
  );

const NOTES: Readonly<Record<UnavailableReason, (alias: string) => string>> = {
  "component-off": (alias) => `${alias} is turned off.`,
  "pack-off": (alias) => `${alias} is turned off.`,
  "dependency-off": (alias) => `${alias} needs a component that is turned off.`,
  "renderer-missing": (alias) => `${alias} cannot be shown by this version.`,
  recipe: (alias) => `${alias} is a custom component; those do not render in fences yet.`,
  removed: (alias) => `${alias} is no longer installed.`,
};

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

export function buildFenceLibrary(answer: ActiveSetAnswer, libraryKey: string): FenceLibrary {
  const components = [];
  const callable = new Set<string>();
  const unavailable = new Map<string, string>();
  for (const entry of answer.callable) {
    const View = FENCE_VIEWS[entry.rendererKey];
    if (View === undefined) {
      unavailable.set(entry.alias, NOTES["renderer-missing"](entry.alias));
      continue;
    }
    callable.add(entry.alias);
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
    components.push(defineComponent({ name: entry.alias, props: propsOf(entry.signature), description: entry.signature.text, component: Node }));
  }
  for (const entry of answer.unavailable) {
    if (callable.has(entry.alias) || unavailable.has(entry.alias)) continue;
    const note = NOTES[entry.reason](entry.alias);
    unavailable.set(entry.alias, note);
    components.push(defineComponent({ name: entry.alias, props: propsOf(entry.signature), description: entry.signature.text, component: () => <StandIn note={note} /> }));
  }
  // Callable entries whose view is missing still need a stand-in component.
  for (const entry of answer.callable) {
    if (callable.has(entry.alias)) continue;
    const note = unavailable.get(entry.alias)!;
    components.push(defineComponent({ name: entry.alias, props: propsOf(entry.signature), description: entry.signature.text, component: () => <StandIn note={note} /> }));
  }
  const library = createLibrary({ components });
  return { library, schema: library.toJSONSchema(), callable, unavailable };
}
