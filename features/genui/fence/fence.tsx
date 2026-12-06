// The openui-lang code fence. App side.
//
// A pure function of (code, status, the window's active-set snapshot): it
// never calls RPC, fetch or import(). Its states (design note §6.5):
// loading, failed, generative UI off, nothing on, an issue, refused by the
// pre-pass, waiting while streaming, and rendered. Everything it renders
// sits inside its own boundary, so a throw never reaches the host's. What
// replaces BB's code block keeps its block gap (my-2), so adjacent fences do
// not touch.
import { Renderer, useRenderNode } from "@openuidev/react-lang";
import type { ElementNode } from "@openuidev/lang-core";
import type { ExperimentalCodeFenceRendererProps } from "@get-bb/plugin-sdk/app";
import { Component, useMemo, useSyncExternalStore, type ComponentType, type ReactNode } from "react";
import { activeStore } from "../active-store";
import type { FenceDiagnostic } from "../fence-scan";
import { FenceStatusContext, type FenceStatus } from "./library";
import { prepass } from "./prepass";

function Notes({ notes }: { notes: readonly string[] }) {
  return (
    <ul role="status" data-gnx-fence-notes="" className="mb-1 flex flex-col gap-0.5 text-xs text-muted-foreground">
      {notes.map((note, i) => (
        <li key={i}>{note}</li>
      ))}
    </ul>
  );
}

/** The source as BB shows it, with our notes above it. */
function WithSource({ notes, Original }: { notes: readonly string[]; Original: ComponentType }) {
  return (
    <div data-gnx-fence="" data-gnx-fence-state="source">
      {notes.length > 0 ? <Notes notes={notes} /> : null}
      <Original />
    </div>
  );
}

const lineNote = (d: FenceDiagnostic) => (d.line > 1 || d.column > 1 ? `Line ${d.line}, column ${d.column}: ${d.message}` : d.message);

interface FenceBoundaryProps {
  resetKey: string;
  Original: ComponentType;
  children: ReactNode;
}

/** Catches anything outside the nodes (the Renderer, the stand-ins, the context) and shows the source. */
class FenceBoundary extends Component<FenceBoundaryProps, { failed: boolean; resetKey: string }> {
  state = { failed: false, resetKey: this.props.resetKey };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  static getDerivedStateFromProps(props: FenceBoundaryProps, state: { failed: boolean; resetKey: string }) {
    return props.resetKey === state.resetKey ? null : { failed: false, resetKey: props.resetKey };
  }

  render() {
    if (this.state.failed) return <WithSource notes={["This block could not be shown."]} Original={this.props.Original} />;
    return this.props.children;
  }
}

/**
 * The rendered tree, without react-lang's default content wrapper, which
 * writes inline styles. The root is the pre-pass's parse of the same
 * normalized text the Renderer holds; fences allow no state or expressions,
 * so its props need no evaluation.
 */
function FenceContent({ root }: { root: ElementNode }) {
  const renderNode = useRenderNode();
  return <>{renderNode(root)}</>;
}

function FenceBody({ code, status, Original }: { code: string; status: FenceStatus; Original: ComponentType }) {
  const state = useSyncExternalStore(activeStore.subscribe, activeStore.getState);
  const { answer, library } = state;
  const decision = useMemo(
    () => (answer !== null && library !== null && answer.enabled && answer.callable.length > 0 && answer.issues.length === 0 ? prepass(code, status, library) : null),
    [answer, library, code, status],
  );

  if (state.phase === "loading") return <WithSource notes={["Components are loading."]} Original={Original} />;
  if (answer === null || library === null) return <WithSource notes={["Components are unavailable right now."]} Original={Original} />;
  if (!answer.enabled) return <Original />;
  if (answer.issues.length > 0) return <WithSource notes={answer.issues.map((issue) => issue.message)} Original={Original} />;
  if (answer.callable.length === 0) return <WithSource notes={["No components are enabled."]} Original={Original} />;
  if (decision === null || decision.kind === "refused") {
    return <WithSource notes={decision === null ? [] : decision.diagnostics.map(lineNote)} Original={Original} />;
  }
  if (decision.kind === "waiting") {
    return <div data-gnx-fence="" data-gnx-fence-placeholder="" aria-busy="true" className="my-2 h-10 rounded-md bg-muted/40" />;
  }
  return (
    <div data-gnx-fence="" data-gnx-fence-state="rendered" className="my-2">
      <FenceStatusContext.Provider value={status}>
        <Renderer
          response={decision.text}
          library={library.library}
          isStreaming={status === "streaming"}
          toolProvider={null}
          publishObservability={false}
        >
          <FenceContent root={decision.root} />
        </Renderer>
      </FenceStatusContext.Provider>
      {status === "unclosed" ? <Notes notes={["The reply ended before this block closed."]} /> : null}
    </div>
  );
}

export function OpenUiFence({ code, status, Original }: ExperimentalCodeFenceRendererProps) {
  const libraryKey = useSyncExternalStore(activeStore.subscribe, () => activeStore.getState().libraryKey);
  return (
    <FenceBoundary resetKey={`${status}|${libraryKey}|${code}`} Original={Original}>
      <FenceBody code={code} status={status} Original={Original} />
    </FenceBoundary>
  );
}
