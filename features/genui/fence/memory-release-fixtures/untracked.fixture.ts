// Negative fixture for features/genui/fence/memory-release.test.ts: releases
// after each row, but loads the memory without loadedFenceMemory, so the
// release has nothing to dispose.
import { afterEach, beforeEach, it, vi } from "vitest";
import { releaseFenceMemories } from "../fence-memory.fixture";

beforeEach(() => {
  vi.resetModules();
});
afterEach(() => {
  releaseFenceMemories();
});

it("loads the memory", async () => {
  await import("../fence-memory");
});
