// Control fixture for features/genui/fence/memory-release.test.ts: one module
// graph for the whole file, so one memory, which the file's worker ends.
import { it } from "vitest";
import { fenceMemory } from "../fence-memory";

it("reads the memory", () => {
  fenceMemory.clears();
});
