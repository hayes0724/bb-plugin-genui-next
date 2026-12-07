// A card's local state, kept per fence and component. App side.
//
// The fence provides where it is (its key and settled code), and each node
// provides who it is (lang-core's componentId and its contract). A view
// asks with useFenceState. State is applied only under the same contract,
// kept when another major, a stand-in or nothing reads it, and never kept
// while the fence streams. A value that may not persist stays in memory for
// the session.
import { createContext, useContext, useState } from "react";
import type { FenceMemory } from "./fence-memory";

/** Where the fence is: null while it streams or has no settled program. */
export interface FencePlace {
  key: string;
  code: string;
  memory: FenceMemory;
}
export const FencePlaceContext = createContext<FencePlace | null>(null);

/** Who the node is: its componentId (or statement name) and its contract, id@major. */
export interface NodePlace {
  componentId: string;
  contract: string;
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
  const set = (next: T) => {
    if (fence !== null && node !== null) {
      const result = fence.memory.setState(fence.key, fence.code, node.componentId, node.contract, next, options.persist === true);
      if (result === "refused") return;
    }
    setValue(next);
  };
  return [value, set];
}
