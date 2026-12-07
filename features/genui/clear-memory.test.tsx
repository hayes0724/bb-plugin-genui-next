// @vitest-environment jsdom
// Generative UI → Remembered card data: the section's place in the view, its
// inline confirmation (focus in and back, Cancel and Escape clear nothing),
// what it says after a finished clear and after one storage refused, and
// which storage events count as another window's clear.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, describe, expect, it, vi } from "vitest";
import plugin from "../../server";
import { detailSection } from "../app";
import { CLEAR_ACTION, CLEAR_CONFIRM_BODY, CLEAR_HEADING, CLEAR_HINT, ClearMemorySection, clearedText, unfinishedText } from "./clear-memory";
import { FENCE_MEMORY, fenceMemory, type ClearResult, type FenceMemory } from "./fence/fence-memory";

// The window's one memory stays live across rows; rows read clears() as a difference.
afterEach(() => {
  cleanup();
  localStorage.clear();
});

/** A memory whose clearAll finishes with `cards` and counts its calls. */
function stubMemory(cards: number) {
  const clearAll = vi.fn((): ClearResult => ({ outcome: "cleared", cards }));
  return { memory: { clearAll } as unknown as FenceMemory, clearAll };
}

const action = () => screen.getByRole("button", { name: CLEAR_ACTION });
const status = () => screen.getByRole("status");
const RECORD = `${FENCE_MEMORY.prefix}m1#openui-lang#0`;
const confirmClear = () => {
  fireEvent.click(action());
  fireEvent.click(screen.getByRole("button", { name: "Clear" }));
};

describe("Generative UI → Remembered card data", () => {
  it("is the view's last section, after Availability, Components and Style, labelled by its heading, with a rule above it", async () => {
    const host = createFakePluginHost({
      pluginId: "genui-next",
      sdk: { projects: { list: async () => [] }, plugins: { list: async () => ({ plugins: [] }) } } as never,
    });
    await plugin(host.bb);
    await loadPluginApp(() => import("../../app"));
    const rpc = Object.fromEntries(host.harness.registrations.rpcMethods.map((method) => [method, (input: unknown) => host.harness.behavior.callRpc(method, input)]));
    const slot = renderSlot(detailSection("genui")!, {}, { rpc: rpc as never });
    await screen.findByRole("checkbox", { name: (name) => name.startsWith("Let agents use generative UI") });
    const sections = [...slot.container.querySelectorAll("section")];
    const headings = sections.map((section) => document.getElementById(section.getAttribute("aria-labelledby") ?? "")?.textContent);
    expect(headings).toEqual(["Availability", "Components", "Style", CLEAR_HEADING]);
    expect(sections.at(-1)!.className.split(" ")).toEqual(expect.arrayContaining(["border-t", "pt-6"]));
    expect(screen.getByRole("region", { name: CLEAR_HEADING })).toBe(sections.at(-1));
    slot.lifecycle.unmount();
    await host.harness.lifecycle.dispose();
  });

  it("asks first: the confirmation takes focus and names what is lost, and the button describes the data", () => {
    const { memory, clearAll } = stubMemory(3);
    render(<ClearMemorySection memory={memory} />);
    expect(action().getAttribute("aria-describedby")).toBe(screen.getByText(CLEAR_HINT).id);
    expect(status().textContent).toBe("");
    fireEvent.click(action());
    const dialog = screen.getByRole("dialog", { name: `${CLEAR_ACTION}?` });
    expect(document.activeElement).toBe(dialog);
    expect(dialog.getAttribute("aria-describedby")).toBe(screen.getByText(CLEAR_CONFIRM_BODY).id);
    expect(screen.queryByRole("button", { name: CLEAR_ACTION })).toBeNull();
    expect(clearAll).not.toHaveBeenCalled();
  });

  it.each([
    ["Cancel", () => fireEvent.click(screen.getByRole("button", { name: "Cancel" }))],
    ["Escape", () => fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" })],
  ])("clears nothing on %s, and gives focus back to the button", (_, dismiss) => {
    const { memory, clearAll } = stubMemory(3);
    render(<ClearMemorySection memory={memory} />);
    fireEvent.click(action());
    act(dismiss);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(action());
    expect([clearAll.mock.calls.length, status().textContent]).toEqual([0, ""]);
  });

  it("clears once on Clear, says how many cards, gives focus back, and drops the line when asked again", () => {
    const { memory, clearAll } = stubMemory(3);
    render(<ClearMemorySection memory={memory} />);
    fireEvent.click(action());
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(clearAll).toHaveBeenCalledTimes(1);
    expect(status().textContent).toBe("Cleared remembered data for 3 cards.");
    expect(document.activeElement).toBe(action());
    fireEvent.click(action());
    expect(status().textContent).toBe("");
  });

  it.each([
    [0, "No card data was remembered."],
    [1, "Cleared remembered data for 1 card."],
    [12, "Cleared remembered data for 12 cards."],
  ])("says %i as %j", (cards, text) => {
    expect(clearedText(cards)).toBe(text);
  });

  it("clears the window's real memory", () => {
    const before = fenceMemory.clears();
    localStorage.setItem(`${FENCE_MEMORY.prefix}m1#openui-lang#0`, "{}");
    localStorage.setItem("bb.other", "kept");
    render(<ClearMemorySection />);
    fireEvent.click(action());
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect([status().textContent, fenceMemory.clears() - before, Object.keys(localStorage)]).toEqual(["Cleared remembered data for 1 card.", 1, ["bb.other"]]);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says a key was left when storage refuses its removal, shows no count, and finishes on the retry", () => {
    localStorage.setItem(RECORD, "{}");
    const remove = Storage.prototype.removeItem;
    const refuse = vi.spyOn(Storage.prototype, "removeItem").mockImplementation(function (this: Storage, name: string) {
      if (name === RECORD) throw new DOMException("refused", "SecurityError");
      remove.call(this, name);
    });
    render(<ClearMemorySection />);
    confirmClear();
    expect(screen.getByRole("alert").textContent).toBe("Couldn’t remove remembered data for 1 card from this browser’s storage. Clear again to try once more.");
    expect([status().textContent, Object.keys(localStorage)]).toEqual(["", [RECORD]]);
    expect(document.activeElement).toBe(action());
    refuse.mockRestore();
    confirmClear();
    expect([screen.queryByRole("alert"), status().textContent, Object.keys(localStorage)]).toEqual([null, "Cleared remembered data for 1 card.", []]);
  });

  it("says other windows were not told when storage refuses the news, shows no count, and finishes on the retry", () => {
    localStorage.setItem(RECORD, "{}");
    const set = Storage.prototype.setItem;
    const refuse = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, name: string, value: string) {
      if (name === FENCE_MEMORY.clearKey) throw new DOMException("refused", "SecurityError");
      set.call(this, name, value);
    });
    render(<ClearMemorySection />);
    confirmClear();
    expect(screen.getByRole("alert").textContent).toBe("Cleared here, but other open BB windows weren’t told, so they may show old values until they reload. Clear again to try once more.");
    expect([status().textContent, Object.keys(localStorage)]).toEqual(["", []]);
    refuse.mockRestore();
    confirmClear();
    expect([screen.queryByRole("alert"), status().textContent]).toEqual([null, "No card data was remembered."]);
  });

  it("says storage could not be read when a record's read is refused, leaves it, shows no count, and finishes on the retry", () => {
    localStorage.setItem(RECORD, "{}");
    const get = Storage.prototype.getItem;
    const refuse = vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (this: Storage, name: string) {
      if (name === RECORD) throw new DOMException("refused", "SecurityError");
      return get.call(this, name);
    });
    render(<ClearMemorySection />);
    confirmClear();
    expect(screen.getByRole("alert").textContent).toBe("Couldn’t reach this browser’s storage, so remembered card data may still be there. Clear again to try once more.");
    expect([status().textContent, Object.keys(localStorage)]).toEqual(["", [RECORD]]);
    refuse.mockRestore();
    confirmClear();
    expect([screen.queryByRole("alert"), status().textContent, Object.keys(localStorage)]).toEqual([null, "Cleared remembered data for 1 card.", []]);
  });

  it("says storage could not be read when the browser refuses localStorage itself, not that nothing was remembered", () => {
    localStorage.setItem(RECORD, "{}");
    const refuse = vi.spyOn(window, "localStorage", "get").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    render(<ClearMemorySection />);
    confirmClear();
    expect(screen.getByRole("alert").textContent).toBe("Couldn’t reach this browser’s storage, so remembered card data may still be there. Clear again to try once more.");
    expect(status().textContent).toBe("");
    refuse.mockRestore();
    expect(Object.keys(localStorage)).toEqual([RECORD]);
  });

  it.each<[ClearResult, string | null]>([
    [{ outcome: "cleared", cards: 2 }, null],
    [{ outcome: "incomplete", cards: 3, remaining: 2 }, "Couldn’t remove remembered data for 2 cards from this browser’s storage. Clear again to try once more."],
    [{ outcome: "incomplete", cards: 3, remaining: null }, "Couldn’t reach this browser’s storage, so remembered card data may still be there. Clear again to try once more."],
    [{ outcome: "unannounced", cards: 0 }, "Cleared here, but other open BB windows weren’t told, so they may show old values until they reload. Clear again to try once more."],
  ])("words %j as %j", (result, text) => {
    expect(unfinishedText(result)).toBe(text);
  });
});

describe("another window's clear, as a storage event", () => {
  const event = (init: StorageEventInit) => new StorageEvent("storage", { storageArea: localStorage, ...init });
  it.each<[string, number, StorageEventInit]>([
    ["the clear key set", 1, { key: FENCE_MEMORY.clearKey, oldValue: null, newValue: "1" }],
    ["the clear key removed (the second half of the same clear)", 0, { key: FENCE_MEMORY.clearKey, oldValue: "1", newValue: null }],
    ["the storage emptied (key null)", 1, { key: null }],
    ["one of our records removed (an eviction)", 0, { key: `${FENCE_MEMORY.prefix}m1#openui-lang#0`, oldValue: "{}", newValue: null }],
    ["another key", 0, { key: "bb.other", newValue: "x" }],
    ["the clear key in session storage", 0, { key: FENCE_MEMORY.clearKey, newValue: "1", storageArea: sessionStorage }],
])("%s: clears() goes up by %i", (_, by, init) => {
    // The plugin's overlay holds listen() while the plugin is on.
    const stop = fenceMemory.listen();
    try {
      const before = fenceMemory.clears();
      window.dispatchEvent(event(init));
      expect(fenceMemory.clears() - before).toBe(by);
    } finally {
      stop();
    }
  });

  it("is not heard once the last listen() has stopped, as when the plugin is turned off", () => {
    const stops = [fenceMemory.listen(), fenceMemory.listen()];
    const before = fenceMemory.clears();
    stops[0]!();
    window.dispatchEvent(event({ key: FENCE_MEMORY.clearKey, newValue: "1" }));
    stops[1]!();
    window.dispatchEvent(event({ key: FENCE_MEMORY.clearKey, newValue: "2" }));
    expect(fenceMemory.clears() - before).toBe(1);
  });
});
