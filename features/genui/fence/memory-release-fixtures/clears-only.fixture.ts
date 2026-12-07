// Negative fixture for features/genui/fence/memory-release.test.ts: loads the
// memory afresh and clears it after each row, but never disposes it.
import { afterEach, beforeEach, it, vi } from "vitest";

beforeEach(() => {
  vi.resetModules();
});
afterEach(async () => {
  (await import("../fence-memory")).fenceMemory.clearAll();
});

it("loads the memory", async () => {
  await import("../fence-memory");
});
