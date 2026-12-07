// Negative fixture for features/genui/fence/memory-release.test.ts: releases
// in the row's body, which a failing assertion skips, not in an afterEach.
import { beforeEach, it, vi } from "vitest";
import { loadedFenceMemory, releaseFenceMemories } from "../fence-memory.fixture";

beforeEach(() => {
  vi.resetModules();
});

it("loads the memory", async () => {
  await loadedFenceMemory();
  releaseFenceMemories();
});
