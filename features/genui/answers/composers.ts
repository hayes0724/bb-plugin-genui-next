// The thread composers on screen, by thread, oldest first. App side.
//
// The `genui-sync` overlay calls `useComposers()` once and publishes the list
// here on every render. Only `kind: "thread"` handles are kept: never the
// new-thread composer or a queued-message editor. Handles are stable while
// their composer stays on screen, so the feed compares them by identity,
// thread and key (a composer may keep its handle while it moves to another
// thread), and notifies only when those change, not on keystrokes. Buttons do
// not re-render while the person types.
import type { PluginComposerApi } from "@get-bb/plugin-sdk/app";

/** The parts of a composer handle the answers read and call. */
export type ComposerHandle = Pick<PluginComposerApi, "scope" | "key" | "draft" | "replace" | "onSubmitted">;

export interface ComposerFeed {
  /** The overlay's `useComposers()` list, every render. */
  publish(list: readonly ComposerHandle[]): void;
  /** The thread-scope composers for this thread, oldest first. */
  threadComposers(threadId: string): readonly ComposerHandle[];
  /** Every thread with a thread-scope composer on screen. */
  threads(): Iterable<string>;
  subscribe(listener: () => void): () => void;
  /** Changes whenever the set of thread handles does. */
  getVersion(): number;
}

const NONE: readonly ComposerHandle[] = Object.freeze([]);

const nameOf = (h: ComposerHandle): string => `${h.scope.kind === "thread" ? h.scope.threadId : ""}\u0000${h.key}`;

export function createComposerFeed(): ComposerFeed {
  let handles: readonly ComposerHandle[] = NONE;
  let names: readonly string[] = [];
  let byThread = new Map<string, ComposerHandle[]>();
  let version = 0;
  const listeners = new Set<() => void>();

  return {
    publish(list) {
      const next = list.filter((h) => h.scope.kind === "thread");
      const nextNames = next.map(nameOf);
      if (next.length === handles.length && next.every((h, i) => h === handles[i] && nextNames[i] === names[i])) return;
      handles = next;
      names = nextNames;
      byThread = new Map();
      for (const h of next) {
        if (h.scope.kind !== "thread") continue;
        const forThread = byThread.get(h.scope.threadId);
        if (forThread === undefined) byThread.set(h.scope.threadId, [h]);
        else forThread.push(h);
      }
      version += 1;
      for (const listener of [...listeners]) listener();
    },
    threadComposers: (threadId) => byThread.get(threadId) ?? NONE,
    threads: () => byThread.keys(),
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getVersion: () => version,
  };
}

/** The window's one feed. */
export const composerFeed: ComposerFeed = createComposerFeed();
