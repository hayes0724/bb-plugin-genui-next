// @vitest-environment jsdom
//
// A bound program on the fake host: a Slider and a Metric that reads its
// $variable inside one fence. Keys change the Slider and the Metric follows
// with no request; kept state survives remount and reload under the same
// program and writers only; exact entry; the settled announcement; the
// fence's evaluation against react-lang's own. A reload is page hide, then
// a fresh module graph on the same localStorage. Every row runs under
// zero-request spies.
import { Renderer, useStateField } from "@openuidev/react-lang";
import { act, fireEvent, render } from "@testing-library/react";
import { loadPluginApp, renderSlot, type RenderedSlot } from "@get-bb/plugin-sdk/testing/app";
import { useLayoutEffect, type ComponentType } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActiveSetAnswer } from "../active-answer";
import { scanFence } from "../fence-scan";
import { componentPath } from "../paths";
import { fenceCode } from "./fence-memory";
import { loadedFenceMemory, releaseFenceMemories } from "./fence-memory.fixture";
import { component, pack } from "../test-fixtures";
import { coreAnswer, REACTIVE_EXAMPLE } from "./fixtures";

type Status = "streaming" | "closed" | "unclosed";
type Fence = RenderedSlot & { update(code: string, status?: Status): void };
interface Loaded {
  admit(answer: ActiveSetAnswer): void;
  views: Record<string, ComponentType<{ props: Record<string, unknown>; renderNode: (v: unknown) => unknown }>>;
  memory: typeof import("./fence-memory").fenceMemory;
  fence(code: string, status?: Status): Fence;
}

const KEY = "m1#openui-lang#0";
const STORAGE_KEY = `gnx.fence.v1:${KEY}`;
const WRITER = "interactive/slider@1#value";
const message = { id: "m1", threadId: "t1", turnId: null, projectId: null };
const slots: RenderedSlot[] = [];

const program = (lines: string[]) => lines.join("\n");
const VOLUME = REACTIVE_EXAMPLE;
const codeOf = (text: string) => {
  const scan = scanFence(text, { complete: true });
  if (!scan.ok) throw new Error(JSON.stringify(scan.diagnostics));
  return fenceCode(scan.text);
};

async function load(): Promise<Loaded> {
  const app = await loadPluginApp(() => import("../../../app"));
  const { activeStore } = await import("../active-store");
  const { FENCE_VIEWS } = await import("./views");
  const fenceMemory = await loadedFenceMemory();
  const registration = app.codeFenceRenderers.find((r) => r.id === "openui-fence")!;
  const props = (code: string, status: Status) => ({ code, status, language: "openui-lang", index: 0, message, Original: () => <pre data-gnx-test-original="">{code}</pre> });
  return {
    admit: (answer) => act(() => activeStore.admit(answer)),
    views: FENCE_VIEWS as never,
    memory: fenceMemory,
    fence(code, status = "closed") {
      const slot = renderSlot(registration, props(code, status), { rpc: {} as never });
      slots.push(slot);
      const Component = registration.component;
      return Object.assign(slot, { update: (next: string, nextStatus: Status = "closed") => slot.lifecycle.rerender(<Component {...props(next, nextStatus)} />) });
    },
  };
}

/** Reload: page hide, then a fresh module graph on the same storage. */
async function reload(): Promise<Loaded> {
  act(() => void window.dispatchEvent(new Event("pagehide")));
  for (const slot of slots.splice(0)) slot.lifecycle.unmount();
  (await import("./fence-memory")).fenceMemory.dispose();
  vi.resetModules();
  return load();
}

async function shown(text = VOLUME, answer = coreAnswer()): Promise<{ host: Loaded; slot: Fence }> {
  const host = await load();
  host.admit(answer);
  return { host, slot: host.fence(text) };
}

type Within = { container: ParentNode } | HTMLElement;
const root = (where: Within): ParentNode => ("container" in where ? where.container : where);
const range = (slot: Within, i = 0) => root(slot).querySelectorAll<HTMLInputElement>('input[type="range"]')[i]!;
const entry = (slot: RenderedSlot, i = 0) => slot.container.querySelectorAll<HTMLInputElement>('input[type="text"]')[i]!;
const metrics = (slot: Within) => [...root(slot).querySelectorAll('[data-gnx-fence-view="interactive.metric"]')].map((m) => m.lastElementChild?.textContent);
const announced = (slot: RenderedSlot) => slot.container.querySelector("[data-gnx-fence-announce]")?.textContent;
const stored = (): { code: string; state: Record<string, { contract: string; value: unknown }> } | null => {
  const text = localStorage.getItem(STORAGE_KEY);
  return text === null ? null : JSON.parse(text);
};
const quiet = () => act(() => void vi.advanceTimersByTime(1_000));
/** A key press on the range: down then up. */
function press(input: HTMLElement, key: string, repeats = 1) {
  for (let i = 0; i < repeats; i++) fireEvent.keyDown(input, { key, repeat: i > 0 });
  fireEvent.keyUp(input, { key });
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
  document.documentElement.lang = "en-US";
  requests.length = 0;
  spyOnRequests();
});
afterEach(async () => {
  for (const slot of slots.splice(0)) slot.lifecycle.unmount();
  releaseFenceMemories();
  expect(requests).toEqual([]);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  document.documentElement.lang = "";
  document.body.innerHTML = "";
});

describe("a Slider and a Metric bound to one $variable", () => {
  it("shows the declared default in both controls and the Metric", async () => {
    const { slot } = await shown();
    expect(range(slot).value).toBe("40");
    expect(entry(slot).value).toBe("40");
    expect(metrics(slot)).toEqual(["80%"]);
    expect(slot.container.querySelector("label")?.textContent).toBe("Level");
    expect(range(slot).labels?.[0]?.textContent).toBe("Level");
    expect(entry(slot).getAttribute("aria-label")).toBe("Level, exact value");
    expect(range(slot)).toMatchObject({ min: "0", max: "100", step: "5", disabled: false });
  });

  it("moves by step on the arrows, to the ends on Home and End, and the Metric follows", async () => {
    const { slot } = await shown();
    press(range(slot), "ArrowRight");
    expect([range(slot).value, entry(slot).value, metrics(slot)]).toEqual(["45", "45", ["90%"]]);
    press(range(slot), "ArrowUp");
    expect(metrics(slot)).toEqual(["100%"]);
    press(range(slot), "ArrowLeft");
    press(range(slot), "ArrowDown");
    expect(metrics(slot)).toEqual(["80%"]);
    press(range(slot), "End");
    expect([range(slot).value, metrics(slot)]).toEqual(["100", ["200%"]]);
    press(range(slot), "ArrowRight");
    expect(range(slot).value).toBe("100");
    press(range(slot), "Home");
    expect([range(slot).value, metrics(slot)]).toEqual(["0", ["0%"]]);
  });

  it("follows the range's own input (a drag) and writes each change once", async () => {
    const { host, slot } = await shown();
    const writes = vi.spyOn(host.memory, "setState");
    fireEvent.input(range(slot), { target: { value: "60" } });
    fireEvent.input(range(slot), { target: { value: "65" } });
    expect(metrics(slot)).toEqual(["130%"]);
    expect(writes.mock.calls.map((c) => c.slice(2, 6))).toEqual([
      ["$level", WRITER, 60, true],
      ["$level", WRITER, 65, true],
    ]);
  });

  it("shows the kept or default value in the first committed DOM, before the store fills", async () => {
    const host = await load();
    const first: string[] = [];
    const Metric = host.views["interactive.metric"]!;
    host.views["interactive.metric"] = function Watched(props) {
      useLayoutEffect(() => {
        // Before passive effects: react-lang's store is still empty here.
        if (first.length === 0) first.push(`${range(document.body).value} ${metrics(document.body).join()}`);
      });
      return <Metric {...props} />;
    };
    host.admit(coreAnswer()); // the library takes its views when it is built
    host.fence(VOLUME);
    expect(first).toEqual(["40 80%"]);
  });
});

describe("kept state", () => {
  it("survives a remount and a reload, and nothing is written on mount", async () => {
    const { host, slot } = await shown();
    press(range(slot), "ArrowRight");
    quiet();
    expect(stored()?.state).toEqual({ $level: expect.objectContaining({ contract: WRITER, value: 45 }) });
    slot.lifecycle.unmount();
    const again = host.fence(VOLUME);
    expect([range(again).value, metrics(again)]).toEqual(["45", ["90%"]]);

    const next = await reload();
    const writes = vi.spyOn(next.memory, "setState");
    next.admit(coreAnswer());
    const reloaded = next.fence(VOLUME);
    expect([range(reloaded).value, entry(reloaded).value, metrics(reloaded)]).toEqual(["45", "45", ["90%"]]);
    quiet();
    expect(writes).not.toHaveBeenCalled();
  });

  it("keeps a value that is not a number for its mount only: never stored, so a remount or reload starts from the default", async () => {
    // The pre-pass binds $variables only to number props and the Slider writes only numbers; a view that writes anything else is held, not stored.
    const host = await load();
    host.views["interactive.slider"] = function TextWriter({ props }) {
      const field = useStateField("value", props.value);
      return <button type="button" data-gnx-test-write="" onClick={() => field.setValue("high")} />;
    };
    host.admit(coreAnswer());
    const slot = host.fence(VOLUME);
    const writes = vi.spyOn(host.memory, "setState");
    fireEvent.click(slot.container.querySelector("[data-gnx-test-write]")!);
    quiet();
    expect(writes.mock.calls.map((c) => [c[2], c[3], c[4], c[5]])).toEqual([["$level", WRITER, "high", false]]);
    expect(stored()?.state ?? {}).toEqual({});
    slot.lifecycle.unmount();
    expect(metrics(host.fence(VOLUME))).toEqual(["80%"]);

    const next = await reload();
    next.admit(coreAnswer());
    expect([range(next.fence(VOLUME)).value, stored()?.state]).toEqual(["40", {}]);
  });

  it("keeps a literal-valued Slider's own value as node state", async () => {
    const text = 'root = InteractiveSliderV1("Fixed", 3, 0, 10)';
    const { host, slot } = await shown(text);
    press(range(slot), "ArrowRight");
    quiet();
    expect(stored()?.state).toEqual({ root: expect.objectContaining({ contract: "interactive/slider@1", value: 4 }) });
    const next = await reload();
    next.admit(coreAnswer());
    expect(range(next.fence(text)).value).toBe("4");
    void host;
  });

  it("applies nothing kept to a different program, in a new mount or the same one, and writes the old record no more", async () => {
    const { host, slot } = await shown();
    press(range(slot), "ArrowRight");
    quiet();
    const edited = VOLUME.replace('"Doubled"', '"Twice"');
    slot.update(edited);
    expect([range(slot).value, metrics(slot)]).toEqual(["40", ["80%"]]);
    quiet();
    expect(stored()?.code).toBe(codeOf(VOLUME));
    slot.lifecycle.unmount();
    const fresh = host.fence(edited);
    expect(range(fresh).value).toBe("40");
    press(range(fresh), "ArrowLeft");
    quiet();
    expect(stored()).toMatchObject({ code: codeOf(edited), state: { $level: { value: 35 } } });
  });

  it("does not apply or write a value while its Slider stands in, and restores it when the Slider is back", async () => {
    const { host, slot } = await shown();
    press(range(slot), "ArrowRight");
    quiet();
    host.admit(coreAnswer({ [componentPath("interactive/slider@1")]: false }, [], 2));
    expect(range(slot)).toBeUndefined();
    expect(metrics(slot)).toEqual(["80%"]);
    quiet();
    expect(stored()?.state.$level).toMatchObject({ value: 45 });
    host.admit(coreAnswer({}, [], 3));
    expect([range(slot).value, metrics(slot)]).toEqual(["45", ["90%"]]);
  });

  it("shows a kept value outside the range at the end, lets the Metric read it, and writes nothing", async () => {
    const host = await load();
    host.memory.setState(KEY, codeOf(VOLUME), "$level", WRITER, 500, true);
    host.memory.flush();
    const next = await reload();
    const writes = vi.spyOn(next.memory, "setState");
    next.admit(coreAnswer());
    const slot = next.fence(VOLUME);
    expect([range(slot).value, entry(slot).value, metrics(slot)]).toEqual(["100", "100", ["1,000%"]]);
    quiet();
    expect(writes).not.toHaveBeenCalled();
  });

  it("writes each of 50 key steps, and none twice", async () => {
    const text = VOLUME.replace("0, 100, 5", "0, 1000, 1");
    const { host, slot } = await shown(text);
    const writes = vi.spyOn(host.memory, "setState");
    for (let i = 0; i < 50; i++) press(range(slot), "ArrowRight");
    expect(writes).toHaveBeenCalledTimes(50);
    expect(writes.mock.calls.at(-1)?.[4]).toBe(90);
  });

  it("writes only the variable that changed, never another's default", async () => {
    const text = program([
      "$a = 2",
      "$b = 5",
      'root = CoreCardV1("Two", [InteractiveSliderV1("A", $a, 0, 10), InteractiveSliderV1("B", $b, 0, 10), InteractiveMetricV1("Sum", $a + $b)])',
    ]);
    const { host, slot } = await shown(text);
    const writes = vi.spyOn(host.memory, "setState");
    press(range(slot, 0), "ArrowRight");
    press(range(slot, 0), "ArrowRight");
    expect(writes.mock.calls.map((c) => [c[2], c[4]])).toEqual([
      ["$a", 3],
      ["$a", 4],
    ]);
    expect(metrics(slot)).toEqual(["9"]);
  });

  it("binds an optional prop its contract lists in stateBindings", async () => {
    const knob = pack(
      "extra",
      [
        component("extra/knob@1", {
          alias: "ExtraKnobV1",
          props: [
            { name: "label", type: { type: "string", maxLength: 80 }, optional: false },
            { name: "min", type: { type: "number" }, optional: false },
            { name: "max", type: { type: "number" }, optional: false },
            { name: "value", type: { type: "number" }, optional: true },
          ],
          examples: [{ title: "One", props: { label: "K", min: 0, max: 10, value: 1 } }],
          stateBindings: ["value"],
          implementation: { kind: "native", implementationId: "extra.knob", rendererKey: "interactive.slider", version: "1.0.0" },
        }),
      ],
      { minEngineVersion: "1.1.0" },
    );
    const text = program(["$k = 3", 'root = CoreCardV1("x", [ExtraKnobV1("K", 0, 10, $k), InteractiveMetricV1("M", $k)])']);
    const { slot } = await shown(text, coreAnswer({}, [knob]));
    press(range(slot), "ArrowRight");
    expect([range(slot).value, metrics(slot)]).toEqual(["4", ["4"]]);
  });

  it("shares one entry between two Sliders on one variable", async () => {
    const text = program([
      "$a = 2",
      'root = CoreCardV1("Two", [InteractiveSliderV1("One", $a, 0, 10), InteractiveSliderV1("Other", $a, 0, 10), InteractiveMetricV1("A", $a)])',
    ]);
    const { slot } = await shown(text);
    press(range(slot, 1), "ArrowRight");
    expect([range(slot, 0).value, range(slot, 1).value, metrics(slot)]).toEqual(["3", "3", ["3"]]);
    quiet();
    expect(Object.keys(stored()!.state)).toEqual(["$a"]);
  });
});

describe("while the fence streams", () => {
  it("renders or waits at every prefix of the example, never failing the block", async () => {
    const host = await load();
    host.admit(coreAnswer());
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const slot = host.fence("", "streaming");
    for (let n = 1; n <= VOLUME.length; n++) {
      slot.update(VOLUME.slice(0, n), "streaming");
      expect(slot.container.textContent, VOLUME.slice(0, n)).not.toContain("could not be shown");
      expect(slot.container.querySelector("[data-gnx-test-original]"), VOLUME.slice(0, n)).toBeNull();
    }
    slot.update(VOLUME, "closed");
    expect(metrics(slot)).toEqual(["80%"]);
    spy.mockRestore();
  });

  it("disables the controls, writes nothing, and keeps the same nodes when the stream closes", async () => {
    const host = await load();
    host.admit(coreAnswer());
    const writes = vi.spyOn(host.memory, "setState");
    const slot = host.fence(VOLUME, "streaming");
    expect(range(slot).disabled).toBe(true);
    expect(entry(slot).disabled).toBe(true);
    const before = range(slot);
    slot.update(VOLUME, "closed");
    expect(range(slot)).toBe(before);
    expect(range(slot).disabled).toBe(false);
    expect(writes).not.toHaveBeenCalled();
  });
});

describe("exact entry", () => {
  it("keeps typing as a draft, then commits a valid value once on Enter and blur", async () => {
    const { host, slot } = await shown();
    const writes = vi.spyOn(host.memory, "setState");
    const field = entry(slot);
    fireEvent.change(field, { target: { value: "55" } });
    expect([range(slot).value, metrics(slot)]).toEqual(["40", ["80%"]]);
    fireEvent.keyDown(field, { key: "Enter" });
    fireEvent.blur(field);
    expect([range(slot).value, field.value, metrics(slot)]).toEqual(["55", "55", ["110%"]]);
    expect(writes).toHaveBeenCalledTimes(1);
  });

  it("explains a value off step or out of range beside the field, keeps the last value, and restores on Escape", async () => {
    const { slot } = await shown();
    const field = entry(slot);
    for (const typed of ["57", "105", "abc"]) {
      fireEvent.change(field, { target: { value: typed } });
      fireEvent.keyDown(field, { key: "Enter" });
      expect(field.getAttribute("aria-invalid")).toBe("true");
      const note = document.getElementById(field.getAttribute("aria-describedby")!);
      expect(note?.textContent).toBe("Enter a number from 0 to 100, in steps of 5.");
      expect([field.value, metrics(slot)]).toEqual([typed, ["80%"]]);
    }
    fireEvent.keyDown(field, { key: "Escape" });
    expect(field.value).toBe("40");
    expect(field.hasAttribute("aria-invalid")).toBe(false);
  });

  it.each([
    ["a key", (input: HTMLInputElement) => press(input, "ArrowRight"), ["45", "45", ["90%"]]],
    ["the pointer", (input: HTMLInputElement) => fireEvent.change(input, { target: { value: "60" } }), ["60", "60", ["120%"]]],
  ] as const)("drops its own draft and note when its range moves by %s", async (_, move, expected) => {
    const { slot } = await shown();
    const field = entry(slot);
    fireEvent.change(field, { target: { value: "57" } });
    fireEvent.blur(field);
    expect(field.getAttribute("aria-invalid")).toBe("true");
    move(range(slot));
    expect([range(slot).value, field.value, metrics(slot)]).toEqual(expected);
    expect(field.hasAttribute("aria-invalid")).toBe(false);
    expect(field.hasAttribute("aria-describedby")).toBe(false);
  });

  it("keeps a draft while another Slider moves the variable", async () => {
    const text = program(["$a = 2", 'root = CoreCardV1("Two", [InteractiveSliderV1("One", $a, 0, 10), InteractiveSliderV1("Other", $a, 0, 10)])']);
    const { slot } = await shown(text);
    fireEvent.change(entry(slot, 0), { target: { value: "7" } });
    press(range(slot, 1), "ArrowRight");
    expect([entry(slot, 0).value, range(slot, 0).value]).toEqual(["7", "3"]);
    fireEvent.keyDown(entry(slot, 0), { key: "Enter" });
    expect([range(slot, 1).value]).toEqual(["7"]);
  });

  it("reads and shows the page's locale", async () => {
    document.documentElement.lang = "de-DE";
    const text = program(["$v = 1234.5", 'root = CoreCardV1("x", [InteractiveSliderV1("Wert", $v, 0, 5000, 0.5), InteractiveMetricV1("Wert", $v)])']);
    const { slot } = await shown(text);
    expect([entry(slot).value, metrics(slot)]).toEqual(["1.234,5", ["1.234,5"]]);
    fireEvent.change(entry(slot), { target: { value: "2.000,5" } });
    fireEvent.keyDown(entry(slot), { key: "Enter" });
    expect(metrics(slot)).toEqual(["2.000,5"]);
  });

  it("stores the snapped number for a fractional step", async () => {
    const text = program(["$v = 0.2", 'root = CoreCardV1("x", [InteractiveSliderV1("V", $v, 0, 1, 0.1), InteractiveMetricV1("V", $v)])']);
    const { host, slot } = await shown(text);
    const writes = vi.spyOn(host.memory, "setState");
    press(range(slot), "ArrowRight");
    fireEvent.change(entry(slot), { target: { value: "0.6" } });
    fireEvent.keyDown(entry(slot), { key: "Enter" });
    expect(writes.mock.calls.map((c) => c[4])).toEqual([0.3, 0.6]);
  });
});

describe("a clear of remembered card data", () => {
  const clearNews = () => new StorageEvent("storage", { key: "gnx.fence-clear.v1", oldValue: null, newValue: "1", storageArea: localStorage });

  it("puts a mounted bound Slider at 45 back to 40 and its Metric to 80%, with nothing stored and an empty announcement", async () => {
    const { host, slot } = await shown();
    press(range(slot), "ArrowRight");
    quiet();
    expect([range(slot).value, metrics(slot), stored()?.state.$level?.value]).toEqual(["45", ["90%"], 45]);
    let result: unknown;
    act(() => void (result = host.memory.clearAll()));
    expect(result).toEqual({ outcome: "cleared", cards: 1 });
    expect([range(slot).value, entry(slot).value, metrics(slot), announced(slot)]).toEqual(["40", "40", ["80%"], ""]);
    quiet();
    expect(stored()).toBeNull();
  });

  it("keeps a write after the clear as usual", async () => {
    const { host, slot } = await shown();
    press(range(slot), "ArrowRight");
    quiet();
    act(() => void host.memory.clearAll());
    press(range(slot), "ArrowRight");
    quiet();
    expect([range(slot).value, metrics(slot), announced(slot)]).toEqual(["45", ["90%"], "Doubled, 90%"]);
    expect(stored()?.state).toEqual({ $level: expect.objectContaining({ contract: WRITER, value: 45 }) });
  });

  it("puts a literal-valued Slider's node state back to its literal", async () => {
    const text = 'root = InteractiveSliderV1("Fixed", 3, 0, 10)';
    const { host, slot } = await shown(text);
    press(range(slot), "ArrowRight");
    quiet();
    expect(range(slot).value).toBe("4");
    act(() => void host.memory.clearAll());
    expect(range(slot).value).toBe("3");
    quiet();
    expect(stored()).toBeNull();
  });

  it("follows a clear in another window, and removes the record this window wrote meanwhile", async () => {
    const { host, slot } = await shown();
    host.memory.listen(); // as the plugin's overlay does while the plugin is on
    press(range(slot), "ArrowRight");
    quiet();
    // This window's flush landed after the other window's removal: the record is back until the news arrives.
    expect(stored()?.state.$level?.value).toBe(45);
    act(() => void window.dispatchEvent(clearNews()));
    expect([range(slot).value, metrics(slot), host.memory.clears()]).toEqual(["40", ["80%"], 1]);
    quiet();
    expect(stored()).toBeNull();
  });
});

describe("the settled announcement", () => {
  it("is empty on mount and restore, speaks once after held keys are released, and not for an unchanged result", async () => {
    const { slot } = await shown();
    expect(announced(slot)).toBe("");
    fireEvent.keyDown(range(slot), { key: "ArrowRight" });
    fireEvent.keyDown(range(slot), { key: "ArrowRight", repeat: true });
    fireEvent.change(range(slot));
    expect(announced(slot)).toBe("");
    fireEvent.keyUp(range(slot), { key: "ArrowRight" });
    expect(announced(slot)).toBe("Doubled, 100%");
    press(range(slot), "End");
    expect(announced(slot)).toBe("Doubled, 200%");
    const region = slot.container.querySelector("[data-gnx-fence-announce]")!;
    const changes: string[] = [];
    new MutationObserver(() => changes.push(region.textContent ?? "")).observe(region, { childList: true, characterData: true, subtree: true });
    press(range(slot), "End");
    await act(async () => {});
    expect(changes).toEqual([]);
  });

  it("speaks on a pointer release (the native change), not during the drag", async () => {
    const { slot } = await shown();
    fireEvent.input(range(slot), { target: { value: "50" } });
    fireEvent.input(range(slot), { target: { value: "55" } });
    expect(announced(slot)).toBe("");
    fireEvent.change(range(slot));
    expect(announced(slot)).toBe("Doubled, 110%");
  });

  it("speaks every changed Metric in document order, and 'no value' for a result that is not finite", async () => {
    const text = program([
      "$a = 1",
      'root = CoreCardV1("x", [InteractiveSliderV1("A", $a, 0, 10), InteractiveMetricV1("Same", 7), InteractiveMetricV1("Huge", $a * 1e308 * 10), InteractiveMetricV1("Plus", $a + 1, "ms")])',
    ]);
    const { slot } = await shown(text);
    expect(metrics(slot)).toEqual(["7", "—", "2 ms"]);
    press(range(slot), "ArrowRight");
    expect(announced(slot)).toBe("Plus, 3 ms");
    press(range(slot), "Home");
    expect(announced(slot)).toBe("Huge, 0. Plus, 1 ms");
    press(range(slot), "ArrowRight");
    expect(announced(slot)).toBe("Huge, no value. Plus, 2 ms");
  });

  it("is absent from a program without $variables", async () => {
    const { slot } = await shown('root = InteractiveSliderV1("Fixed", 3, 0, 10)');
    expect(slot.container.querySelector("[data-gnx-fence-announce]")).toBeNull();
  });
});

describe("the fence's evaluation", () => {
  const PROGRAMS = [
    VOLUME,
    program(["$a = 2", "$b = -1.5", 'root = CoreCardV1("x", [InteractiveSliderV1("A", $a, 0, 10), InteractiveMetricV1("M", -($a + $b) * 3 / ($a - 1)), InteractiveMetricV1("Z", $a / 0)])']),
    program(["$a = 2", "$b = 5", 'root = CoreStackV1([InteractiveSliderV1("A", $a, 0, 10), InteractiveSliderV1("B", $b, 0, 10), InteractiveMetricV1("Sum", $a + $b), InteractiveMetricV1("Lit", 4)])']),
    program(["$v = 0.2", 'root = CoreCardV1("x", [InteractiveSliderV1("V", $v, 0, 1, 0.1), InteractiveMetricV1("V", $v * 100, "%"), CoreTextV1("static")])']),
  ];

  /** What a person reads: texts, ranges and fields. */
  const reading = (where: ParentNode) => ({
    text: [...where.querySelectorAll("[data-gnx-fence-view]")].filter((v) => v.children.length === 0 || v.matches('[data-gnx-fence-view="interactive.metric"]')).map((v) => v.textContent),
    ranges: [...where.querySelectorAll<HTMLInputElement>('input[type="range"]')].map((r) => r.value),
    fields: [...where.querySelectorAll<HTMLInputElement>('input[type="text"]')].map((r) => r.value),
  });

  it.each(PROGRAMS.map((p, i) => [i, p]))("agrees with react-lang's own on program %s, at mount and after a step", async (_, text) => {
    const { slot } = await shown(text);
    const { activeStore } = await import("../active-store");
    const { FenceViewsContext } = await import("./library");
    // The same library, with the views its nodes draw from, as the fence provides them.
    const { library, views } = activeStore.getState().library!;
    const plain = render(
      <FenceViewsContext.Provider value={views}>
        <Renderer response={text} library={library} toolProvider={null} publishObservability={false} />
      </FenceViewsContext.Provider>,
    );
    try {
      const before = reading(slot.container);
      expect(before.text.length).toBeGreaterThan(0);
      expect(before).toEqual(reading(plain.container));
      press(range(slot), "ArrowRight");
      press(range(plain.container as HTMLElement), "ArrowRight");
      expect(reading(slot.container)).not.toEqual(before);
      expect(reading(slot.container)).toEqual(reading(plain.container));
    } finally {
      plain.unmount();
    }
  });
});

describe("a Slider that cannot be shown", () => {
  it.each([
    ["min not below max", 'root = CoreCardV1("x", [InteractiveSliderV1("Bad", 5, 10, 0), InteractiveMetricV1("M", 1)])'],
    ["a step that is not positive", 'root = CoreCardV1("x", [InteractiveSliderV1("Bad", 5, 0, 10, 0), InteractiveMetricV1("M", 1)])'],
  ])("says so for %s and shows its siblings", async (_, text) => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { slot } = await shown(text);
    expect(slot.container.textContent).toContain("InteractiveSliderV1 could not be shown.");
    expect(metrics(slot)).toEqual(["1"]);
    spy.mockRestore();
  });
});
