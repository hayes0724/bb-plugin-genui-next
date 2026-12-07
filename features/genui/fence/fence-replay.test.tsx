// @vitest-environment jsdom
//
// A fence's frame, settled height, reserved height on reload, and local
// state, on the fake host. jsdom does no layout, so the frame's size and its
// ResizeObserver are stubbed; a reload is page hide, then a fresh module
// graph on the same localStorage. Every row runs under the zero-request
// spies of fence.test.tsx.
import { act, within } from "@testing-library/react";
import { loadPluginApp, renderSlot, type RenderedSlot } from "@get-bb/plugin-sdk/testing/app";
import type { ComponentType } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActiveSetAnswer } from "../active-answer";
import { APPEARANCE_CHANGED_CHANNEL } from "../../appearance/model";
import { bindingPath, componentPath } from "../paths";
import { coreAnswer } from "./fixtures";

type Status = "streaming" | "closed" | "unclosed";
type UseFenceState = typeof import("./fence-state").useFenceState;
interface Loaded {
  admit(answer: ActiveSetAnswer): void;
  views: Record<string, ComponentType<{ props: Record<string, unknown> }>>;
  useFenceState: UseFenceState;
  fence(code: string, status?: Status): RenderedSlot & { update(code: string, status?: Status): void };
  overlay(get: () => unknown): RenderedSlot;
}

function Original({ code }: { code: string }) {
  return <pre data-gnx-test-original="">{code}</pre>;
}

const KEY = "gnx.fence.v1:m1#openui-lang#0";
const message = { id: "m1", threadId: "t1", turnId: null, projectId: null };
const slots: RenderedSlot[] = [];

async function load(rpc: Record<string, () => unknown> = {}): Promise<Loaded> {
  const app = await loadPluginApp(() => import("../../../app"));
  const { activeStore } = await import("../active-store");
  const { FENCE_VIEWS } = await import("./views");
  const { useFenceState } = await import("./fence-state");
  const registration = app.codeFenceRenderers.find((r) => r.id === "openui-fence")!;
  const sync = app.appOverlays.find((r) => r.id === "genui-sync")!;
  const props = (code: string, status: Status) => ({
    code,
    status,
    language: "openui-lang",
    index: 0,
    message,
    Original: () => <Original code={code} />,
  });
  return {
    admit: (answer) => act(() => activeStore.admit(answer)),
    views: FENCE_VIEWS as never,
    useFenceState,
    fence(code, status = "closed") {
      const slot = renderSlot(registration, props(code, status), { rpc: rpc as never });
      slots.push(slot);
      const Fence = registration.component;
      return Object.assign(slot, {
        update: (next: string, nextStatus: Status = "closed") => slot.lifecycle.rerender(<Fence {...props(next, nextStatus)} />),
      });
    },
    overlay: (get) => {
      const slot = renderSlot(sync, {}, { rpc: { "genui.activeSet": get } as never });
      slots.push(slot);
      return slot;
    },
  };
}

// --- Layout: the frame's content box, and the observers watching it. -----
const layout = { width: 640, height: 0 };
const observers = new Set<{ callback: ResizeObserverCallback; targets: Element[] }>();
class FakeResizeObserver {
  private readonly entry: { callback: ResizeObserverCallback; targets: Element[] };
  constructor(callback: ResizeObserverCallback) {
    this.entry = { callback, targets: [] };
    observers.add(this.entry);
  }
  observe(target: Element) {
    this.entry.targets.push(target);
  }
  unobserve(target: Element) {
    this.entry.targets = this.entry.targets.filter((t) => t !== target);
  }
  disconnect() {
    observers.delete(this.entry);
  }
}
/**
 * An element's content box: the frame has the layout's size (fractional, as a
 * browser reports it); anything else, such as the state inside the frame,
 * has a visibly different one, so measuring the wrong element shows.
 */
function boxOf(element: Element): { width: number; height: number } {
  if (element.hasAttribute("data-gnx-fence-frame")) return { width: layout.width + 0.3, height: layout.height - 0.2 };
  return { width: layout.width - 24, height: layout.height + 16 };
}
/** The frame takes this size; each observer hears of each element it observes, with that element's box. */
function resize(height: number, width = layout.width) {
  Object.assign(layout, { width, height });
  act(() => {
    for (const o of [...observers]) {
      const entries = o.targets.map((target) => ({ target, contentRect: boxOf(target) }));
      if (entries.length > 0) o.callback(entries as never, o as never);
    }
  });
}

const wait = (ms: number) => act(() => void vi.advanceTimersByTime(ms));
/** Long enough for any settle (250 ms and 2 frames) and the store's flush (250 ms). */
const quiet = () => wait(1_000);
const flushAsync = () => act(async () => void (await vi.advanceTimersByTimeAsync(0)));
const stored = (): { code: string; heights: [number, number][]; state: Record<string, { contract: string; value: unknown }> } | null => {
  const text = localStorage.getItem(KEY);
  return text === null ? null : JSON.parse(text);
};

const text = (slot: RenderedSlot) => slot.container.textContent ?? "";
const original = (slot: RenderedSlot) => slot.container.querySelector("[data-gnx-test-original]");
const frameOf = (slot: RenderedSlot) => slot.container.querySelector<HTMLElement>("[data-gnx-fence-frame]");
const reservedOf = (slot: RenderedSlot) => slot.container.querySelector<HTMLElement>("[data-gnx-fence-reserved]");
const renderedOf = (slot: RenderedSlot) => slot.container.querySelector('[data-gnx-fence-state="rendered"]');

const CARD = 'root = CoreCardV1("Status", [CoreTextV1("All good."), CoreTextV1("Second line")])';

/** Reload: page hide, then a fresh module graph on the same storage. */
async function reload(rpc: Record<string, () => unknown> = {}): Promise<Loaded> {
  act(() => void window.dispatchEvent(new Event("pagehide")));
  for (const slot of slots.splice(0)) slot.lifecycle.unmount();
  // The old page is gone: its memory writes nothing more.
  (await import("./fence-memory")).fenceMemory.dispose();
  vi.resetModules();
  return load(rpc);
}

/** A first session that renders CARD and settles it at `height`. */
async function settledSession(height = 120, code = CARD): Promise<void> {
  const host = await load();
  host.admit(coreAnswer());
  host.fence(code);
  resize(height);
  quiet();
  expect(stored()?.heights).toEqual([[layout.width, height]]);
}

// --- Requests: none, in any row. -------------------------------------------
const requests: string[] = [];
function spyOnRequests() {
  const spy = (name: string) =>
    vi.fn(function (this: unknown) {
      requests.push(name);
    });
  vi.stubGlobal("fetch", spy("fetch"));
  vi.spyOn(XMLHttpRequest.prototype, "open").mockImplementation(() => void requests.push("xhr"));
  vi.stubGlobal("WebSocket", spy("WebSocket"));
  vi.stubGlobal("EventSource", spy("EventSource"));
  vi.stubGlobal("Worker", spy("Worker"));
  Object.defineProperty(navigator, "sendBeacon", { value: spy("sendBeacon"), configurable: true });
}

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "requestAnimationFrame", "cancelAnimationFrame", "Date"] });
  localStorage.clear();
  Object.assign(layout, { width: 640, height: 0 });
  observers.clear();
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const { width, height } = boxOf(this);
    return { x: 0, y: 0, top: 0, left: 0, right: width, bottom: height, width, height, toJSON: () => ({}) } as DOMRect;
  });
  requests.length = 0;
  spyOnRequests();
});
afterEach(async () => {
  for (const slot of slots.splice(0)) slot.lifecycle.unmount();
  // This test's module graph has its own window memory: drop its pending flush so it cannot write into the next test's storage.
  (await import("./fence-memory")).fenceMemory.dispose();
  expect(requests).toEqual([]);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  document.body.innerHTML = "";
});

describe("a fence's frame", () => {
  it("is one plain element that stays the same node from loading to rendered", async () => {
    const host = await load();
    const slot = host.fence(CARD);
    const frame = frameOf(slot)!;
    expect(frame).not.toBeNull();
    expect(frame.className).toBe("");
    expect(text(slot)).toContain("Components are loading.");
    host.admit(coreAnswer());
    expect(frameOf(slot)).toBe(frame);
    expect(frame.contains(renderedOf(slot))).toBe(true);
  });

  it("carries the host's stream status, on the same node, in every state", async () => {
    const host = await load();
    const slot = host.fence('root = CoreCardV1("Status", [CoreTextV1("All', "streaming");
    const frame = frameOf(slot)!;
    expect(frame.getAttribute("data-gnx-fence-status")).toBe("streaming");
    host.admit(coreAnswer());
    slot.update('root = CoreCardV1("Status", [CoreTextV1("All good.")])\n', "streaming");
    expect(frameOf(slot)).toBe(frame);
    expect(frame.getAttribute("data-gnx-fence-status")).toBe("streaming");
    slot.update(CARD, "closed");
    expect(frameOf(slot)).toBe(frame);
    expect(frame.getAttribute("data-gnx-fence-status")).toBe("closed");
    expect(frame.contains(renderedOf(slot))).toBe(true);
    const unclosed = host.fence('root = MysteryV1("x")', "unclosed");
    expect(frameOf(unclosed)!.getAttribute("data-gnx-fence-status")).toBe("unclosed");
  });

  it("wraps every state: refused, an issue, generative UI off and the boundary's fallback", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const host = await load();
    host.admit(coreAnswer());
    const refused = host.fence('root = MysteryV1("x")');
    expect(frameOf(refused)!.contains(original(refused))).toBe(true);
    host.admit({ ...coreAnswer(), callable: [], unavailable: [], issues: [{ code: "too_large", message: "Too large." }] });
    const issue = host.fence(CARD);
    expect(frameOf(issue)!.contains(original(issue))).toBe(true);
    host.admit({ ...coreAnswer(), enabled: false });
    const off = host.fence(CARD);
    expect(frameOf(off)!.contains(original(off))).toBe(true);
    const { activeStore } = await import("../active-store");
    host.admit(coreAnswer({}, [], 2));
    (activeStore.getState().library as { library: unknown }).library = null;
    const broken = host.fence(CARD);
    expect(text(broken)).toContain("could not be shown");
    expect(frameOf(broken)!.contains(original(broken))).toBe(true);
  });
});

describe("settling a rendered fence's height", () => {
  it("measures the frame, and only the frame, not the state inside it", async () => {
    const host = await load();
    host.admit(coreAnswer());
    const slot = host.fence(CARD);
    const frame = frameOf(slot)!;
    const observed = [...observers].flatMap((o) => o.targets);
    expect(observed).toEqual([frame]);
    resize(120);
    quiet();
    expect(stored()?.heights).toEqual([[640, 120]]);
  });

  it("records nothing while streaming, then the quiet height once closed, under the normalized code", async () => {
    const host = await load();
    host.admit(coreAnswer());
    const slot = host.fence('root = CoreCardV1("Status", [CoreTextV1("All good.")])\n', "streaming");
    resize(80);
    quiet();
    expect(stored()).toBeNull();
    slot.update(CARD, "closed");
    wait(200);
    expect(stored()).toBeNull();
    quiet();
    const { fenceCode } = await import("./fence-memory");
    expect(stored()).toMatchObject({ code: fenceCode(CARD), heights: [[640, 80]] });
  });

  it("waits until the height has been still for 250 ms and two frames", async () => {
    const host = await load();
    host.admit(coreAnswer());
    host.fence(CARD);
    resize(100);
    wait(200);
    resize(110);
    wait(200);
    resize(120);
    wait(200);
    expect(stored()).toBeNull();
    quiet();
    expect(stored()?.heights).toEqual([[640, 120]]);
  });

  it("writes after the 250 ms and then two animation frames, not before", async () => {
    const host = await load();
    const { fenceMemory } = await import("./fence-memory");
    const settle = vi.spyOn(fenceMemory, "settle");
    host.admit(coreAnswer());
    host.fence(CARD);
    resize(120);
    wait(249);
    expect(settle).not.toHaveBeenCalled();
    wait(1);
    expect(settle).not.toHaveBeenCalled();
    act(() => void vi.advanceTimersToNextFrame());
    expect(settle).not.toHaveBeenCalled();
    act(() => void vi.advanceTimersToNextFrame());
    expect(settle).toHaveBeenCalledTimes(1);
    expect(settle).toHaveBeenCalledWith("m1#openui-lang#0", expect.any(String), 640, 120);
  });

  it("starts the wait again when the library changes", async () => {
    const host = await load();
    const { fenceMemory } = await import("./fence-memory");
    const settle = vi.spyOn(fenceMemory, "settle");
    host.admit(coreAnswer());
    host.fence(CARD);
    resize(120);
    wait(200);
    host.admit(coreAnswer({ [componentPath("core/stack@1")]: false }, [], 2));
    wait(200);
    expect(settle).not.toHaveBeenCalled();
    quiet();
    expect(settle).toHaveBeenCalledTimes(1);
    expect(stored()?.heights).toEqual([[640, 120]]);
  });

  it("keeps no height for a frame with none (hidden)", async () => {
    const host = await load();
    host.admit(coreAnswer());
    host.fence(CARD);
    resize(0);
    quiet();
    expect(stored()).toBeNull();
  });

  it("keeps heights per width and records a later stable height again", async () => {
    await settledSession(120);
    resize(150, 480);
    quiet();
    expect(stored()?.heights).toEqual([[640, 120], [480, 150]]);
    resize(130, 480);
    quiet();
    expect(stored()?.heights).toEqual([[640, 120], [480, 130]]);
  });

  it("settles an unclosed fence, which keeps its note", async () => {
    const host = await load();
    host.admit(coreAnswer());
    const slot = host.fence(CARD, "unclosed");
    resize(140);
    quiet();
    expect(stored()?.heights).toEqual([[640, 140]]);
    expect(text(slot)).toContain("The reply ended before this block closed.");
  });

  it("records nothing for a fence that shows the source", async () => {
    const host = await load();
    host.admit(coreAnswer());
    host.fence('root = MysteryV1("x")');
    resize(60);
    quiet();
    host.admit({ ...coreAnswer(), enabled: false });
    resize(70);
    quiet();
    expect(stored()).toBeNull();
  });
});

describe("a reload at the same width", () => {
  it("writes nothing when the finished fence measures the height it already holds, however often", async () => {
    await settledSession(120);
    const host = await reload();
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    host.admit(coreAnswer());
    host.fence(CARD);
    // Mount, then later re-measures at the same size (a scroll, a stream elsewhere on the page).
    for (let i = 0; i < 3; i += 1) {
      resize(120);
      quiet();
    }
    expect(setItem.mock.calls.filter(([name]) => name === KEY)).toEqual([]);
    // A real change is still kept.
    resize(130);
    quiet();
    expect(setItem.mock.calls.filter(([name]) => name === KEY)).toHaveLength(1);
    expect(stored()?.heights).toEqual([[layout.width, 130]]);
  });

  it("reserves the recorded height from the first render, busy and quiet, then shows the tree", async () => {
    await settledSession(120);
    const host = await reload();
    const slot = host.fence(CARD);
    const frame = frameOf(slot)!;
    const reserved = reservedOf(slot)!;
    expect(reserved).not.toBeNull();
    expect(reserved.style.height).toBe("120px");
    expect(reserved.classList).toContain("my-2");
    expect(original(slot)).toBeNull();
    expect(frame.getAttribute("aria-busy")).toBe("true");
    const hidden = frame.querySelector(".sr-only");
    expect(hidden?.textContent).toBe("Components are loading.");
    expect(frame.querySelector('[role="status"], [aria-live], [tabindex], a, button, input')).toBeNull();
    host.admit(coreAnswer());
    expect(renderedOf(slot)).not.toBeNull();
    expect(reservedOf(slot)).toBeNull();
    expect(frame.hasAttribute("aria-busy")).toBe(false);
    expect(frame.querySelector(".sr-only")).toBeNull();
  });

  it("reserves a whitespace-only variant of the same program", async () => {
    await settledSession(120);
    const host = await reload();
    const slot = host.fence(`\n${CARD.replace("[", "[ ")}  \n`);
    expect(reservedOf(slot)?.style.height).toBe("120px");
  });

  it("does not reserve at another width: the source and its note, as before", async () => {
    await settledSession(120);
    layout.width = 500;
    const host = await reload();
    const slot = host.fence(CARD);
    expect(reservedOf(slot)).toBeNull();
    expect(text(slot)).toContain("Components are loading.");
    expect(original(slot)).not.toBeNull();
    expect(frameOf(slot)!.hasAttribute("aria-busy")).toBe(false);
  });

  it("does not reserve another program under the same key, and replaces the record when it settles", async () => {
    await settledSession(120);
    const host = await reload();
    const other = 'root = CoreTextV1("Rewritten")';
    const slot = host.fence(other);
    expect(reservedOf(slot)).toBeNull();
    host.admit(coreAnswer());
    resize(40);
    quiet();
    const { fenceCode } = await import("./fence-memory");
    expect(stored()).toMatchObject({ code: fenceCode(other), heights: [[640, 40]] });
  });

  it("does not reserve while streaming", async () => {
    await settledSession(120);
    const host = await reload();
    const slot = host.fence(CARD, "streaming");
    expect(reservedOf(slot)).toBeNull();
  });
});

describe("the end of a reservation", () => {
  const cases: Array<[string, (host: Loaded) => Promise<void> | void, string | null]> = [
    [
      "a failed read",
      async (host) => {
        host.overlay(() => {
          throw new Error("server restarting");
        });
        await flushAsync();
      },
      "Components are unavailable right now.",
    ],
    ["an issue", (host) => host.admit({ ...coreAnswer(), callable: [], unavailable: [], issues: [{ code: "too_large", message: "Too large." }] }), "Too large."],
    ["no components on", (host) => host.admit(coreAnswer({ "genui.libraries": [] })), "No components are enabled."],
    ["a refusal", (host) => host.admit(coreAnswer({ [componentPath("core/card@1")]: false })), "CoreCardV1 is turned off"],
    ["generative UI off", (host) => host.admit({ ...coreAnswer(), enabled: false }), null],
  ];

  it.each(cases)("comes at once on %s, with its copy", async (_name, fallback, copy) => {
    await settledSession(120);
    const host = await reload();
    const slot = host.fence(CARD);
    expect(reservedOf(slot)).not.toBeNull();
    await fallback(host);
    expect(reservedOf(slot)).toBeNull();
    expect(frameOf(slot)!.hasAttribute("aria-busy")).toBe(false);
    expect(original(slot)).not.toBeNull();
    if (copy === null) expect(text(slot)).toBe(CARD);
    else expect(text(slot)).toContain(copy);
  });

  it("comes after 3 s of loading: the source and the visible note, then a late card", async () => {
    await settledSession(120);
    const host = await reload();
    const slot = host.fence(CARD);
    wait(2_999);
    expect(reservedOf(slot)).not.toBeNull();
    wait(1);
    expect(reservedOf(slot)).toBeNull();
    expect(frameOf(slot)!.hasAttribute("aria-busy")).toBe(false);
    expect(frameOf(slot)!.querySelector(".sr-only")).toBeNull();
    expect(text(slot)).toContain("Components are loading.");
    expect(original(slot)).not.toBeNull();
    host.admit(coreAnswer());
    expect(renderedOf(slot)).not.toBeNull();
    expect(original(slot)).toBeNull();
  });
});

describe("a stream that closes", () => {
  it("keeps the same views mounted: closing is not a new program", async () => {
    const host = await load();
    host.admit(coreAnswer());
    const slot = host.fence('root = CoreTextV1("Same")', "streaming");
    const before = slot.container.querySelector("p");
    expect(before?.textContent).toBe("Same");
    act(() => slot.update('root = CoreTextV1("Same")', "closed"));
    expect(slot.container.querySelector("p")).toBe(before);
  });

  it("mounts fresh views when a settled program is followed by another one", async () => {
    const host = await load();
    host.admit(coreAnswer());
    const slot = host.fence('root = CoreTextV1("One")', "closed");
    const before = slot.container.querySelector("p");
    act(() => slot.update('root = CoreTextV1("Two")', "closed"));
    expect(slot.container.querySelector("p")?.textContent).toBe("Two");
    expect(slot.container.querySelector("p")).not.toBe(before);
  });
});

describe("a stream that changes its prefix", () => {
  it("renders the new program", async () => {
    const host = await load();
    host.admit(coreAnswer());
    const slot = host.fence('root = CoreCardV1("Status", [CoreTextV1("All good.")])\n', "streaming");
    expect(text(slot)).toContain("Status");
    slot.update('root = CoreTextV1("Other")\n', "streaming");
    expect(text(slot)).toContain("Other");
    expect(text(slot)).not.toContain("Status");
    slot.update('root = CoreTextV1("Other")', "closed");
    resize(30);
    quiet();
    const { fenceCode } = await import("./fence-memory");
    expect(stored()?.code).toBe(fenceCode('root = CoreTextV1("Other")'));
  });
});

describe("a card's local state", () => {
  const TWO = 'root = CoreStackV1([CoreTextV1("a"), CoreTextV1("b")])';
  const setters = new Map<string, (value: number) => void>();

  /** A test-only stateful text: a count per node, set from the test. */
  function install(host: Loaded, persist = true) {
    setters.clear();
    host.views["core.text"] = ({ props }) => {
      const [count, setCount] = host.useFenceState(0, { persist });
      setters.set(String(props.value), setCount as (value: number) => void);
      return <p data-gnx-test-count="">{`${String(props.value)}=${count}`}</p>;
    };
  }
  const set = (label: string, value: number) => act(() => setters.get(label)!(value));
  const counts = (slot: RenderedSlot) => [...slot.container.querySelectorAll("[data-gnx-test-count]")].map((p) => p.textContent);

  it("keeps a value across remount and reload, under its contract", async () => {
    let host = await load();
    install(host);
    host.admit(coreAnswer());
    let slot = host.fence(TWO);
    expect(counts(slot)).toEqual(["a=0", "b=0"]);
    set("a", 3);
    expect(counts(slot)).toEqual(["a=3", "b=0"]);
    slot.lifecycle.unmount();
    slot = host.fence(TWO);
    expect(counts(slot)).toEqual(["a=3", "b=0"]);
    host = await reload();
    install(host);
    host.admit(coreAnswer());
    slot = host.fence(TWO);
    expect(counts(slot)).toEqual(["a=3", "b=0"]);
    const state = Object.values(stored()!.state);
    expect(state).toEqual([expect.objectContaining({ contract: "core/text@1", value: 3 })]);
  });

  // Another program under the same fence key (an edited or regenerated reply).
  const EDITED = 'root = CoreStackV1([CoreTextV1("a"), CoreTextV1("b"), CoreTextV1("c")])';

  it("gives nothing kept to another program under the same key, in the same mount, and keeps the old one's state out of the new record", async () => {
    const host = await load();
    install(host);
    host.admit(coreAnswer());
    const slot = host.fence(TWO);
    set("a", 3);
    act(() => slot.update(EDITED, "closed"));
    expect(counts(slot)).toEqual(["a=0", "b=0", "c=0"]);
    set("b", 2);
    expect(counts(slot)).toEqual(["a=0", "b=2", "c=0"]);
    resize(30);
    quiet();
    const { fenceCode } = await import("./fence-memory");
    expect(stored()?.code).toBe(fenceCode(EDITED));
    expect(Object.values(stored()!.state).map((entry) => (entry as { value: unknown }).value)).toEqual([2]);
  });

  it("gives nothing kept to another program under the same key, on a new mount", async () => {
    const host = await load();
    install(host);
    host.admit(coreAnswer());
    let slot = host.fence(TWO);
    set("a", 3);
    slot.lifecycle.unmount();
    slot = host.fence(EDITED);
    expect(counts(slot)).toEqual(["a=0", "b=0", "c=0"]);
  });

  it("keeps a value that may not persist for the session only", async () => {
    let host = await load();
    install(host, false);
    host.admit(coreAnswer());
    let slot = host.fence(TWO);
    set("a", 5);
    slot.lifecycle.unmount();
    slot = host.fence(TWO);
    expect(counts(slot)).toEqual(["a=5", "b=0"]);
    quiet();
    expect(JSON.stringify(stored()?.state ?? {})).not.toContain("5");
    host = await reload();
    install(host, false);
    host.admit(coreAnswer());
    slot = host.fence(TWO);
    expect(counts(slot)).toEqual(["a=0", "b=0"]);
  });

  it("gives none to a contract at another major and keeps the entry for the original", async () => {
    let host = await load();
    install(host);
    host.admit(coreAnswer());
    host.fence(TWO);
    set("a", 3);
    host = await reload();
    install(host);
    const answer = coreAnswer();
    const major2 = { ...answer, callable: answer.callable.map((c) => (c.id === "core/text@1" ? { ...c, id: "core/text@2" } : c)) };
    host.admit(major2);
    const slot = host.fence(TWO);
    expect(counts(slot)).toEqual(["a=0", "b=0"]);
    quiet();
    expect(Object.values(stored()!.state)).toEqual([expect.objectContaining({ contract: "core/text@1", value: 3 })]);
    host.admit(coreAnswer({}, [], 2));
    expect(counts(slot)).toEqual(["a=3", "b=0"]);
  });

  it("keeps it while a stand-in shows, for when the contract is back on", async () => {
    const host = await load();
    install(host);
    host.admit(coreAnswer());
    const slot = host.fence(TWO);
    set("a", 3);
    host.admit(coreAnswer({ [componentPath("core/text@1")]: false }, [], 2));
    expect(text(slot)).toContain("CoreTextV1 is turned off");
    quiet();
    expect(Object.values(stored()!.state)).toEqual([expect.objectContaining({ value: 3 })]);
    host.admit(coreAnswer({}, [], 3));
    expect(counts(slot)).toEqual(["a=3", "b=0"]);
  });

  it("ignores a value that is not JSON", async () => {
    const host = await load();
    install(host);
    host.admit(coreAnswer());
    const slot = host.fence(TWO);
    set("a", 2);
    set("a", Number.NaN);
    expect(counts(slot)).toEqual(["a=2", "b=0"]);
  });

  it("is plain local state while the fence streams: nothing is kept", async () => {
    const host = await load();
    install(host);
    host.admit(coreAnswer());
    const slot = host.fence(`${TWO}\n`, "streaming");
    set("a", 4);
    expect(counts(slot)).toEqual(["a=4", "b=0"]);
    quiet();
    expect(stored()).toBeNull();
  });
});

describe("a Table binding swap during a replay", () => {
  // A Card holding a Table with a footer, and a note after it.
  const FENCE = [
    'root = CoreCardV1("Status", [table, note])',
    'table = CoreTableV1(["Check", "Result"], [["Lint", "Passed"], ["Build", "Failed"]], "Checks", CoreTextV1("total"))',
    'note = CoreTextV1("note")',
  ].join("\n");
  const unbound = (seq = 1) => coreAnswer({}, [], seq);
  const bound = (seq: number) => coreAnswer({ [bindingPath("core/table@1")]: "core.table-stacked" }, [], seq);
  const setters = new Map<string, (value: number) => void>();
  /** Until the Slider and Button land, a test-only Text that keeps a count in fence state stands for an input. */
  function install(host: Loaded) {
    setters.clear();
    host.views["core.text"] = ({ props }) => {
      const [count, setCount] = host.useFenceState(0, { persist: true });
      setters.set(String(props.value), setCount as (value: number) => void);
      return <p data-gnx-test-count="">{`${String(props.value)}=${count}`}</p>;
    };
  }
  const counts = (slot: RenderedSlot) => [...slot.container.querySelectorAll("[data-gnx-test-count]")].map((p) => p.textContent);
  const viewOf = (slot: RenderedSlot, key: string) => slot.container.querySelector(`[data-gnx-fence-view="${key}"]`);
  /** The table as assistive technology reads it: its name, column headers and each row's cells. */
  function readTable(slot: RenderedSlot) {
    const named = (scope: HTMLElement, role: string) => {
      const names: string[] = [];
      within(scope).getAllByRole(role, { name: (name) => (names.push(name), true) });
      return names;
    };
    const [name] = named(slot.container, "table");
    const table = within(slot.container).getByRole("table");
    const [header, ...rows] = within(table).getAllByRole("row");
    return { name, columns: named(header!, "columnheader"), rows: rows.map((row) => named(row, "cell")) };
  }
  /** The person's half-written reply, outside the fence. */
  function composer(): HTMLTextAreaElement {
    const box = document.createElement("textarea");
    box.setAttribute("aria-label", "Reply");
    document.body.append(box);
    act(() => box.focus());
    box.value = "Half-written reply";
    return box;
  }

  it("re-renders the Table through the other view in the same frame, keeping state, the draft and the alias, then swaps back", async () => {
    const host = await load();
    install(host);
    host.admit(unbound());
    const slot = host.fence(FENCE);
    const frame = frameOf(slot)!;
    const card = viewOf(slot, "core.card")!;
    resize(200);
    quiet();
    expect(stored()?.heights).toEqual([[640, 200]]);
    act(() => setters.get("note")!(4));
    const reply = composer();
    const grid = readTable(slot);
    expect(grid).toEqual({ name: "Checks", columns: ["Check", "Result"], rows: [["Lint", "Passed"], ["Build", "Failed"]] });
    expect(viewOf(slot, "core.table")).not.toBeNull();

    for (const [answer, shown, gone] of [
      [bound(2), "core.table-stacked", "core.table"],
      [unbound(3), "core.table", "core.table-stacked"],
    ] as const) {
      host.admit(answer);
      expect(frameOf(slot)).toBe(frame);
      expect(viewOf(slot, "core.card")).toBe(card);
      expect(viewOf(slot, shown)).not.toBeNull();
      expect(viewOf(slot, gone)).toBeNull();
      expect(readTable(slot)).toEqual(grid);
      expect(counts(slot)).toEqual(["total=0", "note=4"]);
      expect(reply.value).toBe("Half-written reply");
      expect(document.activeElement).toBe(reply);
    }
    quiet();
    expect(Object.values(stored()!.state)).toEqual([expect.objectContaining({ contract: "core/text@1", value: 4 })]);
  });

  it("settles the new view's height, which a reload then reserves", async () => {
    let host = await load();
    host.admit(unbound());
    host.fence(FENCE);
    resize(200);
    quiet();
    host.admit(bound(2));
    resize(320);
    quiet();
    expect(stored()?.heights).toEqual([[640, 320]]);
    host = await reload();
    const slot = host.fence(FENCE);
    expect(reservedOf(slot)!.style.height).toBe("320px");
    host.admit(bound(2));
    expect(viewOf(slot, "core.table-stacked")).not.toBeNull();
  });

  it("follows the change signal with one read of the active set and nothing else: no bundle, script, style or image", async () => {
    const answers = [unbound(1), bound(2)];
    let reads = 0;
    const host = await load();
    const overlay = host.overlay(() => answers[Math.min(reads++, answers.length - 1)]);
    await flushAsync();
    expect(reads).toBe(1);
    const slot = host.fence(FENCE);
    expect(viewOf(slot, "core.table")).not.toBeNull();
    const card = viewOf(slot, "core.card")!;
    const loaded = () => document.querySelectorAll("script, link, img, iframe, style, object, embed").length;
    const before = loaded();

    await act(async () => void (await overlay.behavior.emitRealtime(APPEARANCE_CHANGED_CHANNEL, { seq: 2, epoch: "e" })));
    await flushAsync();
    expect(reads).toBe(2);
    expect(viewOf(slot, "core.table-stacked")).not.toBeNull();
    expect(viewOf(slot, "core.card")).toBe(card);
    expect(loaded()).toBe(before);
    // The zero-request spies (fetch, XHR, WebSocket, EventSource, Worker, beacons) are checked after every row.
  });
});

describe("refused storage", () => {
  const refusals: Array<[string, () => void]> = [
    ["getItem", () => vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("SecurityError"); })],
    ["setItem", () => vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("QuotaExceededError"); })],
    ["localStorage itself", () => vi.spyOn(window, "localStorage", "get").mockImplementation(() => { throw new Error("SecurityError"); })],
  ];

  it.each(refusals)("at %s: the card renders, settles and reloads without a throw", async (_name, refuse) => {
    refuse();
    let host = await load();
    host.admit(coreAnswer());
    let slot = host.fence(CARD);
    resize(120);
    quiet();
    expect(renderedOf(slot)).not.toBeNull();
    host = await reload();
    slot = host.fence(CARD);
    expect(text(slot)).toContain("Components are loading.");
    host.admit(coreAnswer());
    expect(renderedOf(slot)).not.toBeNull();
  });
});
