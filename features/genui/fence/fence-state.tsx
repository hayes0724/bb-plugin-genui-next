// A card's local state, kept per fence and component. App side.
//
// The fence provides where it is (its key and settled code), and each node
// provides who it is (lang-core's componentId and its contract). A view
// asks with useFenceState. Hooks on one entry follow each other's sets
// (memory.watch). State is applied only under the same contract,
// kept when another major, a stand-in or nothing reads it, and never kept
// while the fence streams. A value that may not persist stays in memory for
// the session.
import { createContext, useContext, useEffect, useState } from "react";
import type { FenceMemory } from "./fence-memory";

/** Where the fence is: null while it streams or has no settled program. */
export interface FencePlace {
  key: string;
  code: string;
  memory: FenceMemory;
}
export const FencePlaceContext = createContext<FencePlace | null>(null);

/**
 * Who the node is: its componentId (or statement name) and its contract,
 * id@major. A node a recipe draws has the chain from the recipe down as its
 * contract (`custom/x@1>interactive/button@1`), and names the library key it
 * was drawn under, so an action it raises can be checked against the set as
 * it is now (actions.ts).
 */
export interface NodePlace {
  componentId: string;
  contract: string;
  libraryKey?: string;
}
export const NodePlaceContext = createContext<NodePlace | null>(null);

export interface FenceStateOptions {
  /** Whether the contract allows this value to outlive the session. Free text a person types does not, by default. */
  persist?: boolean;
}

/**
 * A component's state, remembered for its fence: the kept value under the
 * same contract, else `initial`. Outside a settled fence it is plain local
 * state. The setter keeps only JSON values; any other is ignored.
 */
export function useFenceState<T>(initial: T, options: FenceStateOptions = {}): [T, (next: T) => void] {
  const fence = useContext(FencePlaceContext);
  const node = useContext(NodePlaceContext);
  const [value, setValue] = useState<T>(() => {
    if (fence === null || node === null) return initial;
    const kept = fence.memory.getState(fence.key, fence.code, node.componentId, node.contract);
    return kept === undefined ? initial : (kept as T);
  });
  // Copies of one entry (a node placed twice) follow each other's sets live.
  const key = fence?.key;
  const code = fence?.code;
  const componentId = node?.componentId;
  const contract = node?.contract;
  useEffect(() => {
    if (fence === null || node === null) return undefined;
    // On settle the copies may have diverged while the fence streamed (plain
    // local state, kept nowhere): every copy takes the kept value, or the
    // initial one, so they show one value.
    const kept = fence.memory.getState(fence.key, fence.code, node.componentId, node.contract);
    setValue(kept === undefined ? initial : (kept as T));
    return fence.memory.watch(fence.key, fence.code, node.componentId, node.contract, (v) => setValue(v as T));
    // The entry, not the context objects' identity, decides the subscription.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fence?.memory, key, code, componentId, contract]);
  const set = (next: T) => {
    if (fence !== null && node !== null) {
      const result = fence.memory.setState(fence.key, fence.code, node.componentId, node.contract, next, options.persist === true);
      if (result === "refused") return;
    }
    setValue(next);
  };
  return [value, set];
}

/**
 * A $variable's value for the first render (F2): react-lang's store fills
 * after the first commit, so until then a read falls back to the kept value
 * the fence passed in, then the declared default. Null outside a fence's
 * program.
 */
export const StateFallbackContext = createContext<((name: string) => unknown) | null>(null);

/**
 * Says a person finished an adjustment (a release, a keyup after repeats, an
 * exact-entry commit): the fence then announces each Metric whose result
 * changed. A no-op outside a fence's program.
 */
export const CommitContext = createContext<() => void>(() => {});
