// For test files that load the plugin's modules afresh in each row
// (vi.resetModules): every load has its own window fence memory, with its own
// flush timer and listeners. A memory still running after its row can write
// into a later row's storage, after that row has cleared it. clearAll does
// not stop it, because sent answers outlive a clear and keep their pending
// flush.
//
// Each loader takes its memory through loadedFenceMemory, and the file's
// afterEach calls releaseFenceMemories, after unmounting its slots.
// features/genui/fence/memory-release.test.ts fails a test file that loads
// the memory afresh without both.
import type { FenceMemory } from "./fence-memory";

const loaded = new Set<FenceMemory>();

/** The window fence memory of the modules loaded now, released by the next releaseFenceMemories. */
export async function loadedFenceMemory(): Promise<FenceMemory> {
  const { fenceMemory } = await import("./fence-memory");
  loaded.add(fenceMemory);
  return fenceMemory;
}

/**
 * Disposes every memory loaded since the last call: its pending flush is
 * dropped and its listeners removed, so it writes nothing more. Storage is
 * the file's to clear.
 */
export function releaseFenceMemories(): void {
  for (const memory of loaded) memory.dispose();
  loaded.clear();
}
