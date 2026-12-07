// @vitest-environment jsdom
//
// Turning the plugin off leaves no storage listener on the window. On the
// fake host, the Generative UI overlay and an openui-lang fence mount and
// then unmount, as the host does when the plugin is turned off. The window's
// listeners are counted from before the plugin's modules load, so one added
// at import is counted too.
import { act } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { coreAnswer } from "./fixtures";
import { loadedFenceMemory, releaseFenceMemories } from "./fence-memory.fixture";

const message = { id: "m1", threadId: "t1", turnId: null, projectId: null };
const CARD = 'root = CoreTextV1("a")';

/** The window's storage listeners now: added and not yet removed. */
const storageListeners = new Set<unknown>();

beforeEach(() => {
  vi.resetModules();
  localStorage.clear();
  storageListeners.clear();
  const add = window.addEventListener.bind(window);
  const remove = window.removeEventListener.bind(window);
  vi.spyOn(window, "addEventListener").mockImplementation((type: string, listener: unknown, options?: unknown) => {
    if (type === "storage") storageListeners.add(listener);
    add(type, listener as EventListener, options as AddEventListenerOptions);
  });
  vi.spyOn(window, "removeEventListener").mockImplementation((type: string, listener: unknown, options?: unknown) => {
    if (type === "storage") storageListeners.delete(listener);
    remove(type, listener as EventListener, options as EventListenerOptions);
  });
});
afterEach(() => {
  releaseFenceMemories();
  vi.restoreAllMocks();
  localStorage.clear();
});

async function load() {
  const app = await loadPluginApp(() => import("../../../app"));
  const { activeStore } = await import("../active-store");
  const fenceMemory = await loadedFenceMemory();
  const { FENCE_MEMORY } = await import("./fence-memory");
  const sync = app.appOverlays.find((r) => r.id === "genui-sync")!;
  const fence = app.codeFenceRenderers.find((r) => r.id === "openui-fence")!;
  const rpc = { "genui.activeSet": vi.fn(async () => coreAnswer()) } as never;
  const clearNews = (value: string) => new StorageEvent("storage", { key: FENCE_MEMORY.clearKey, oldValue: null, newValue: value, storageArea: localStorage });
  return {
    fenceMemory,
    hearsClear: (value: string) => {
      const before = fenceMemory.clears();
      act(() => void window.dispatchEvent(clearNews(value)));
      return fenceMemory.clears() - before;
    },
    mount() {
      act(() => activeStore.admit(coreAnswer()));
      const overlay = renderSlot(sync, {}, { rpc, context: { threadId: "t1", projectId: "p1" } });
      const card = renderSlot(fence, { code: CARD, status: "closed", language: "openui-lang", index: 0, message, Original: () => null }, { rpc });
      return [overlay, card];
    },
  };
}

describe("turning the plugin off", () => {
  it("leaves no storage listener once the overlay and the fences unmount; while on, one listener hears other windows' clears", async () => {
    const host = await load();
    expect(storageListeners.size, "none at import").toBe(0);
    const slots = host.mount();
    expect(storageListeners.size, "one while the plugin is on").toBe(1);
    expect(host.hearsClear("1"), "a clear is heard while on").toBe(1);
    for (const slot of slots) slot.lifecycle.unmount();
    expect(storageListeners.size, "none once off").toBe(0);
    expect(host.hearsClear("2"), "no clear is heard once off").toBe(0);
  });

  it("listens again when it is turned back on with the same modules, and leaves none when turned off again", async () => {
    const host = await load();
    for (const slot of host.mount()) slot.lifecycle.unmount();
    const slots = host.mount();
    expect([storageListeners.size, host.hearsClear("3")]).toEqual([1, 1]);
    for (const slot of slots) slot.lifecycle.unmount();
    expect(storageListeners.size).toBe(0);
  });
});
