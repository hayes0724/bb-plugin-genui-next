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
// Around every state is one frame, the only element measured, which also
// carries the host's stream status (streaming, closed, unclosed). A rendered
// fence's quiet height is kept per width; on a later load at the same width,
// with the same program, the frame holds that height, empty and busy, until
// the card or the source shows, for 3 s at most. The frame also tells the
// nodes where their local state is kept.
import { Renderer, useDataSources, useRenderNode, type Library } from "@openuidev/react-lang";
import { evaluateElementProps, type ElementNode } from "@openuidev/lang-core";
import { experimental_copyToClipboard, useBbNavigate, type ExperimentalCodeFenceRendererProps } from "@get-bb/plugin-sdk/app";
import { Component, createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentType, type ReactNode } from "react";
import { activeStore, type ActiveStore } from "../active-store";
import { answersStore, readSent } from "../answers/live";
import type { NoteKind } from "../answers/store";
import { scanFence, type FenceDiagnostic } from "../fence-scan";
import { FenceActionContext, raiseAction, type FenceActions } from "./actions";
import { cutToBounds } from "./bounds";
import { fenceCode, fenceMemory } from "./fence-memory";
import { CommitContext, FencePlaceContext, StateFallbackContext, type FencePlace } from "./fence-state";
import { FenceStatusContext, FenceViewsContext, type FenceLibrary, type FenceStatus } from "./library";
import { FenceLookContext } from "./look";
import { ANSWER_BUTTON_CLASS } from "./views/button";
import { prepass, type Prepass } from "./prepass";
import type { FenceVocabulary } from "./vocabulary";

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
 * normalized text the Renderer holds, evaluated here against the program's
 * $variables: react-lang's store, or before its first fill (it fills after
 * the first commit) the kept value, then the declared default. Reading the
 * store through useDataSources re-renders this on every change. A reactive
 * prop comes out as react-lang's binding marker, which the view resolves.
 * Text past its prop's bound is cut on a code-point boundary.
 */
function FenceContent({ root, library, shapes, read }: { root: ElementNode; library: Library; shapes: FenceVocabulary["shapes"]; read: (name: string) => unknown }) {
  const renderNode = useRenderNode();
  const sources = useDataSources();
  const store = sources?.state;
  const getState = useCallback((name: string) => store?.[name] ?? read(name), [store, read]);
  // Every string prop is held to its bound here, before any view sees it (bounds.ts).
  const evaluated = cutToBounds(evaluateElementProps(root, { ctx: { getState, resolveRef: () => undefined }, library: library as never, store: null, errors: [] }), shapes);
  return <StateFallbackContext.Provider value={getState}>{renderNode(evaluated)}</StateFallbackContext.Provider>;
}

type Rendered = Extract<Prepass, { kind: "render" }>;

/**
 * One program's Renderer, its store and its announcements. Keyed by the
 * fence on the program's identity (settled code and writer signatures), so
 * a different program never inherits this store.
 *
 * - Kept state comes in once, as initialState, the first time the fence has
 *   a settled place; nothing is read or written while it streams.
 * - Each change of a variable some component writes is copied to the fence
 *   memory, under the variable's writer signature: numbers persist, any
 *   other JSON value lives for the session.
 * - After each commit, the status region (present, empty, from the first
 *   render of a program with $variables) says "label, value" for each
 *   Metric whose result changed since it last spoke, in document order.
 */
function FenceProgram({ decision, status, library, shapes }: { decision: Rendered; status: FenceStatus; library: Library; shapes: FenceVocabulary["shapes"] }) {
  const place = useContext(FencePlaceContext);
  const { state: defaults, writers } = decision;

  // Read once per mount, at the first settled place (I3, O1, O3).
  const initial = useRef<Record<string, number> | null>(null);
  if (initial.current === null && place !== null) {
    const kept: Record<string, number> = {};
    for (const [name, signature] of Object.entries(writers)) {
      const value = place.memory.getState(place.key, place.code, name, signature);
      if (typeof value === "number" && Number.isFinite(value)) kept[name] = value;
    }
    initial.current = kept;
  }
  const initialState = initial.current ?? undefined;

  const latest = useRef<{ place: FencePlace | null; writers: Record<string, string> }>({ place, writers });
  latest.current = { place, writers };
  // What each written variable last held: a change is only a change against it (nothing is written on mount).
  const written = useRef<Record<string, unknown>>({ ...defaults, ...initialState });
  const onStateUpdate = useCallback((snapshot: Record<string, unknown>) => {
    const { place, writers } = latest.current;
    if (place === null) return;
    for (const [name, signature] of Object.entries(writers)) {
      if (!(name in snapshot) || Object.is(snapshot[name], written.current[name])) continue;
      const value = snapshot[name];
      written.current[name] = value;
      place.memory.setState(place.key, place.code, name, signature, value, typeof value === "number");
    }
  }, []);

  const read = useCallback((name: string) => initialState?.[name] ?? defaults[name], [initialState, defaults]);

  // O11: commits bump a counter; the effect after its render reads the Metrics.
  const [commits, setCommits] = useState(0);
  const commit = useCallback(() => setCommits((n) => n + 1), []);
  const [said, setSaid] = useState("");
  const spoken = useRef<string[] | null>(null);
  const tree = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const now = [...(tree.current?.querySelectorAll("[data-gnx-announce]") ?? [])].map((el) => el.getAttribute("data-gnx-announce") ?? "");
    const before = spoken.current;
    spoken.current = now;
    if (commits === 0 || before === null) return;
    const changed = now.filter((text, i) => before[i] !== text);
    if (changed.length > 0) setSaid(changed.join(". "));
  }, [commits]);

  return (
    <>
      <Renderer
        response={decision.text}
        library={library}
        isStreaming={status === "streaming"}
        toolProvider={null}
        publishObservability={false}
        initialState={initialState}
        onStateUpdate={onStateUpdate}
      >
        <CommitContext.Provider value={commit}>
          <div ref={tree} data-gnx-fence-tree="">
            <FenceContent root={decision.root} library={library} shapes={shapes} read={read} />
          </div>
        </CommitContext.Provider>
      </Renderer>
      {Object.keys(defaults).length > 0 ? (
        <div role="status" aria-live="polite" aria-atomic="true" data-gnx-fence-announce="" className="sr-only">
          {said}
        </div>
      ) : null}
    </>
  );
}

const NOTE_TEXT: Readonly<Record<NoteKind, string>> = {
  added: "Added to your message",
  removed: "Removed from your message",
  // BB may only have queued the message, so the card says submitted, not sent.
  sent: "Submitted",
  failed: "Couldn't add to your message",
  refused: "This button can't be used now",
  "no-composer": "There's no message box for this thread here",
};

/**
 * The card's answer parts: the dispatcher its views raise through, the
 * polite status line they point at, and the copy and open-thread offer
 * where the thread has no message box. Rendered only around a settled or
 * streaming program, never around the source.
 */
function Answers({ threadId, children }: { threadId: string; children: ReactNode }) {
  const place = useContext(FencePlaceContext);
  const statusId = useId();
  const [offer, setOffer] = useState<string | null>(null);
  useSyncExternalStore(answersStore.subscribe, answersStore.getVersion);
  const actions = useMemo<FenceActions>(
    () => ({
      threadId,
      statusId,
      raise(node, action, payload) {
        const outcome = raiseAction(
          { place, threadId, answer: () => activeStore.getState().answer, store: answersStore, offer: setOffer },
          node,
          action,
          payload,
        );
        if (outcome !== "no-composer" && outcome !== "streaming") setOffer(null);
        return outcome;
      },
    }),
    [place, threadId, statusId],
  );
  const note = place === null ? null : answersStore.note(place.key, place.code);
  const sent = place === null ? null : readSent(place.memory, place.key, place.code);
  const summary = place !== null && sent !== null && answersStore.staged(threadId, place.key, place.code) === null ? `Submitted answer · ${sent.text}` : null;
  // The fold made here is announced: the status line shows the summary. A
  // fold restored on a later mount is shown beside it, outside any live
  // region, so nothing is announced; either way there is one summary.
  const foldedHere = note?.kind === "sent" && summary !== null;
  return (
    <FenceActionContext.Provider value={actions}>
      {children}
      <p
        id={statusId}
        role="status"
        aria-live="polite"
        data-gnx-answer-status=""
        className={foldedHere ? SUMMARY_CLASS : "mt-1 text-xs text-muted-foreground empty:mt-0"}
      >
        {foldedHere ? summary : note === null ? "" : NOTE_TEXT[note.kind]}
      </p>
      {summary !== null && !foldedHere ? (
        <p data-gnx-answer-summary="" className={SUMMARY_CLASS}>
          {summary}
        </p>
      ) : null}
      {offer !== null && place !== null ? <Offer text={offer} threadId={threadId} /> : null}
    </FenceActionContext.Provider>
  );
}

/** The answer a fence submitted, at normal contrast and outside the disabled buttons. */
const SUMMARY_CLASS = "mt-1 break-words text-sm text-foreground";

const COPY_TEXT = { idle: "", copied: "Copied", failed: "Couldn't copy. Select the answer and copy it yourself." } as const;

/** Where there is no message box for the thread: the answer, to copy or take to the thread. */
function Offer({ text, threadId }: { text: string; threadId: string }) {
  const navigate = useBbNavigate();
  const [copy, setCopy] = useState<keyof typeof COPY_TEXT>("idle");
  useEffect(() => setCopy("idle"), [text]);
  const copyAnswer = () => {
    void experimental_copyToClipboard({ text })
      .catch(() => false)
      .then((ok) => setCopy(ok ? "copied" : "failed"));
  };
  return (
    <div data-gnx-answer-offer="" className="mt-2 flex flex-col gap-2 rounded-md border border-border p-2">
      <p className="whitespace-pre-wrap break-words text-sm">{text}</p>
      <div className="flex flex-row flex-wrap gap-2">
        <button type="button" className={ANSWER_BUTTON_CLASS} onClick={copyAnswer}>
          Copy answer
        </button>
        <button type="button" className={ANSWER_BUTTON_CLASS} onClick={() => navigate.toThread(threadId)}>
          Open thread
        </button>
      </div>
      <p role="status" aria-live="polite" className="text-xs text-muted-foreground empty:hidden">
        {COPY_TEXT[copy]}
      </p>
    </div>
  );
}

/** The active set a fence body renders against: the window's, or a preview's own. */
const FenceStoreContext = createContext<ActiveStore<FenceLibrary>>(activeStore);

function FenceBody({ code, status, threadId, Original }: { code: string; status: FenceStatus; threadId: string; Original: ComponentType }) {
  const store = useContext(FenceStoreContext);
  const state = useSyncExternalStore(store.subscribe, store.getState);
  const { answer, library } = state;
  const decision = useMemo(
    () => (answer !== null && library !== null && answer.enabled && answer.callable.length > 0 && answer.issues.length === 0 ? prepass(code, status, library) : null),
    [answer, library, code, status],
  );

  // The program's identity beyond its code: who writes each variable (O7).
  // Like the fence's generation, it moves only between settled programs, so
  // the stream's close never remounts the store.
  const signatures = decision?.kind === "render" && status !== "streaming" ? JSON.stringify(decision.writers) : null;
  const program = useRef({ signatures: null as string | null, n: 0 });
  if (signatures !== null) {
    if (program.current.signatures !== null && program.current.signatures !== signatures) program.current.n += 1;
    program.current.signatures = signatures;
  }
  // A clear of the remembered card data (Settings → Generative UI, here or in
  // another window) remounts the program, so its store and every view read
  // the memory again instead of showing what was cleared.
  const clears = useSyncExternalStore(fenceMemory.onClear, fenceMemory.clears);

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
        <FenceViewsContext.Provider value={library.views}>
          <FenceLookContext.Provider value={answer.style.perComponent}>
            <Answers threadId={threadId}>
              <FenceProgram key={`${clears}:${program.current.n}`} decision={decision} status={status} library={library.library} shapes={library.shapes} />
            </Answers>
          </FenceLookContext.Provider>
        </FenceViewsContext.Provider>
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
    <div ref={frameRef} data-gnx-fence-frame="" data-gnx-fence-status={status} aria-busy={reserving ? "true" : undefined}>
      {reserving ? (
        <Reserved height={reserved} />
      ) : (
        <FenceBoundary resetKey={`${status}|${libraryKey}|${code}`} Original={Original}>
          <FencePlaceContext.Provider value={place}>
            <FenceBody key={generation.current.n} code={code} status={status} threadId={message.threadId} Original={Original} />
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

/**
 * A closed fence drawn against `store` instead of the window's active set,
 * for the settings preview. It has no place and no thread, so nothing shown
 * in it reads or writes fence memory or a thread's draft: no state,
 * $variable, height or answer is kept, and a person may move a Slider or
 * press a Button in it freely.
 */
export function FencePreview({ code, store }: { code: string; store: ActiveStore<FenceLibrary> }) {
  const Original = useMemo(() => () => <pre data-gnx-preview-source="">{code}</pre>, [code]);
  const libraryKey = useSyncExternalStore(store.subscribe, () => store.getState().libraryKey);
  return (
    <FenceStoreContext.Provider value={store}>
      <FenceBoundary resetKey={`${libraryKey}|${code}`} Original={Original}>
        <FencePlaceContext.Provider value={null}>
          <FenceBody code={code} status="closed" threadId="" Original={Original} />
        </FencePlaceContext.Provider>
      </FenceBoundary>
    </FenceStoreContext.Provider>
  );
}
