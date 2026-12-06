// The active set a window's fences render against. App side.
//
// One store per window, at module scope: the genui overlay feeds it through
// useSyncedRead, and every fence reads it with useSyncExternalStore, so a
// render pass sees exactly one snapshot. Three keys decide what a change
// costs:
//
// - the library key (the callable and unavailable projections, renderer keys
//   and reasons included): the OpenUI library is rebuilt only when it
//   changes, so a binding swap rebuilds and a slider drag does not;
// - the style key: style reaches the views through context, so a style edit
//   re-renders without rebuilding the library;
// - the status key: `enabled` and `issues`.
//
// An admitted snapshot whose three keys are unchanged notifies no fence.
import type { ActiveSetAnswer } from "./active-answer";
import { buildFenceLibrary, type FenceLibrary } from "./fence/library";

export type ActivePhase = "loading" | "failed" | "ready";

export interface ActiveState<L> {
  /** `failed` only while nothing was ever admitted. */
  readonly phase: ActivePhase;
  readonly answer: ActiveSetAnswer | null;
  readonly library: L | null;
  readonly libraryKey: string;
}

export interface ActiveStore<L> {
  getState(): ActiveState<L>;
  subscribe(listener: () => void): () => void;
  admit(answer: ActiveSetAnswer): void;
  fail(): void;
}

export const libraryKeyOf = (answer: ActiveSetAnswer): string =>
  JSON.stringify([
    answer.callable.map((c) => [c.id, c.alias, c.signature, c.rendererKey]),
    answer.unavailable.map((u) => [u.id, u.alias, u.signature, u.reason]),
  ]);
const styleKeyOf = (answer: ActiveSetAnswer) => JSON.stringify(answer.style);
const statusKeyOf = (answer: ActiveSetAnswer) => JSON.stringify([answer.enabled, answer.issues]);

export function createActiveStore<L>(build: (answer: ActiveSetAnswer, libraryKey: string) => L): ActiveStore<L> {
  let state: ActiveState<L> = { phase: "loading", answer: null, library: null, libraryKey: "" };
  let keys: { style: string; status: string } | null = null;
  const listeners = new Set<() => void>();
  const set = (next: ActiveState<L>) => {
    state = next;
    for (const listener of [...listeners]) listener();
  };
  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    admit(answer) {
      const libraryKey = libraryKeyOf(answer);
      const style = styleKeyOf(answer);
      const status = statusKeyOf(answer);
      if (state.phase === "ready" && keys !== null && libraryKey === state.libraryKey && style === keys.style && status === keys.status) return;
      const library = state.library !== null && libraryKey === state.libraryKey ? state.library : build(answer, libraryKey);
      keys = { style, status };
      set({ phase: "ready", answer, library, libraryKey });
    },
    fail() {
      if (state.answer !== null || state.phase === "failed") return;
      set({ ...state, phase: "failed" });
    },
  };
}

/** The window's store, fed by the genui overlay and read by every fence. */
export const activeStore: ActiveStore<FenceLibrary> = createActiveStore(buildFenceLibrary);
