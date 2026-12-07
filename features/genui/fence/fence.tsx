// The openui-lang code fence. App side.
//
// A pure function of (code, status, the window's active-set snapshot): it
// never calls RPC, fetch or import(). Its states (design note §6.5):
// loading, failed, generative UI off, nothing on, an issue, refused by the
// pre-pass, waiting while streaming, and rendered. Everything it renders
// sits inside its own boundary, so a throw never reaches the host's. What
// replaces BB's code block keeps its block gap (my-2), so adjacent fences do
// not touch.
//
// Around every state is one frame, the only element measured. A rendered
// fence's quiet height is kept per width; on a later load at the same width,
// with the same program, the frame holds that height, empty and busy, until
// the card or the source shows, for 3 s at most. The frame also tells the
// nodes where their local state is kept.
import { Renderer, useRenderNode } from "@openuidev/react-lang";
import type { ElementNode } from "@openuidev/lang-core";
import type { ExperimentalCodeFenceRendererProps } from "@get-bb/plugin-sdk/app";
import { Component, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentType, type ReactNode } from "react";
import { activeStore } from "../active-store";
import { scanFence, type FenceDiagnostic } from "../fence-scan";
import { fenceCode, fenceMemory } from "./fence-memory";
import { FencePlaceContext } from "./fence-state";
import { FenceStatusContext, type FenceStatus } from "./library";
import { prepass } from "./prepass";

/** How long a reservation may wait for the card or the source. */
export const RESERVE_MS = 3_000;
/** How long a rendered height must stay still, before two more frames, to be kept. */
export const SETTLE_MS = 250;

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

/** The record `code` of the program a complete fence would render, or null. */
function settledCode(code: string): string | null {
  try {
    const scan = scanFence(code, { complete: true });
    return scan.ok && scan.text !== "" ? fenceCode(scan.text) : null;
  } catch {
    return null;
  }
}

/** The frame's content width in whole pixels (it has no padding or border). */
const widthOf = (frame: HTMLElement): number => Math.round(frame.getBoundingClientRect().width);

export function OpenUiFence({ code, status, language, index, message, Original }: ExperimentalCodeFenceRendererProps) {
  const libraryKey = useSyncExternalStore(activeStore.subscribe, () => activeStore.getState().libraryKey);
  const loading = useSyncExternalStore(activeStore.subscribe, () => activeStore.getState().phase === "loading");
  const key = `${message.id}#${language}#${index}`;
  const recordCode = useMemo(() => (status === "streaming" ? null : settledCode(code)), [code, status]);
  const frameRef = useRef<HTMLDivElement>(null);
  const [reserved, setReserved] = useState<number | null>(null);

  useEffect(() => fenceMemory.attach(), []);

  // At mount, before the first paint: while components load, hold the height
  // this program last settled at, at this width. Reading also marks the
  // record as used.
  useLayoutEffect(() => {
    if (recordCode === null || frameRef.current === null) return;
    const height = fenceMemory.heightFor(key, recordCode, widthOf(frameRef.current));
    if (height !== null && loading) setReserved(height);
  }, []);
  useEffect(() => {
    if (reserved === null) return;
    const timer = setTimeout(() => setReserved(null), RESERVE_MS);
    return () => clearTimeout(timer);
  }, [reserved]);

  // Keep the rendered height once it has been still for SETTLE_MS and two
  // frames. A new size, program, library or load phase starts the wait again.
  const latest = useRef({ key, recordCode });
  latest.current = { key, recordCode };
  const size = useRef<{ width: number; height: number } | null>(null);
  const restart = useRef<() => void>(() => {});
  useEffect(() => {
    const frame = frameRef.current;
    if (frame === null || typeof ResizeObserver === "undefined") return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let raf = 0;
    const cancel = () => {
      if (timer !== null) clearTimeout(timer);
      cancelAnimationFrame(raf);
      timer = null;
    };
    const write = () => {
      const { key, recordCode } = latest.current;
      const now = size.current;
      if (recordCode === null || now === null || now.height <= 0) return;
      if (frame.querySelector('[data-gnx-fence-state="rendered"]') === null) return;
      fenceMemory.settle(key, recordCode, now.width, now.height);
    };
    restart.current = () => {
      cancel();
      timer = setTimeout(() => {
        timer = null;
        raf = requestAnimationFrame(() => {
          raf = requestAnimationFrame(write);
        });
      }, SETTLE_MS);
    };
    const observer = new ResizeObserver((entries) => {
      const box = entries[entries.length - 1]!.contentRect;
      size.current = { width: Math.round(box.width), height: Math.round(box.height) };
      restart.current();
    });
    observer.observe(frame);
    return () => {
      observer.disconnect();
      cancel();
      restart.current = () => {};
    };
  }, []);
  useEffect(() => restart.current(), [key, recordCode, libraryKey, loading]);

  // The content's generation: it goes up when a settled program differs from
  // the last settled one, so an edited or regenerated program mounts fresh
  // views and no state of the old one carries over. Streaming to the first
  // settled program is not a change, and going back to streaming keeps the
  // last settled program. Idempotent across re-renders of the same props.
  const generation = useRef({ code: null as string | null, n: 0 });
  if (recordCode !== null) {
    if (generation.current.code !== null && generation.current.code !== recordCode) generation.current.n += 1;
    generation.current.code = recordCode;
  }

  const place = useMemo(() => (recordCode === null ? null : { key, code: recordCode, memory: fenceMemory }), [key, recordCode]);
  const reserving = reserved !== null && loading;
  return (
    <div ref={frameRef} data-gnx-fence-frame="" aria-busy={reserving ? "true" : undefined}>
      {reserving ? (
        <Reserved height={reserved} />
      ) : (
        <FenceBoundary resetKey={`${status}|${libraryKey}|${code}`} Original={Original}>
          <FencePlaceContext.Provider value={place}>
            <FenceBody key={generation.current.n} code={code} status={status} Original={Original} />
          </FencePlaceContext.Provider>
        </FenceBoundary>
      )}
    </div>
  );
}

/**
 * The height a card took last time, held empty while its components load.
 * Busy for assistive technology, with the loading note in reading order but
 * not announced, and nothing to focus.
 */
function Reserved({ height }: { height: number }) {
  return (
    <div data-gnx-fence-reserved="" className="my-2" style={{ height: `${height}px` }}>
      <span className="sr-only">Components are loading.</span>
    </div>
  );
}
