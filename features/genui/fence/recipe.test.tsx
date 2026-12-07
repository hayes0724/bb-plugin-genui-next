// @vitest-environment jsdom
//
// Custom recipes in an openui-lang fence, on the fake host: a recipe call
// draws its template from the installed contracts with no request, with the
// same diagnostics, stand-ins and per-node boundaries as a native call, and
// each node it draws keeps its own local state, named by the call, the path
// down the template and the chain of contracts.
import { act, fireEvent } from "@testing-library/react";
import { loadPluginApp, renderSlot, type RenderedSlot } from "@get-bb/plugin-sdk/testing/app";
import { useContext, useEffect, useRef, useState, type ComponentType } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActiveSetAnswer } from "../active-answer";
import type { CustomDefinition } from "../custom";
import { bindingPath, componentPath, componentStylePath, stylePath } from "../paths";
import { component, pack } from "../test-fixtures";
import { coreAnswer, customAnswer, RECIPES } from "./fixtures";
import { loadedFenceMemory, releaseFenceMemories } from "./fence-memory.fixture";
import { ANSWER_BUTTON_CLASS } from "./views/button";

/** When on, the recipe expansion throws, outside any node it would draw. */
const expansion = vi.hoisted(() => ({ fail: false }));
vi.mock("./recipe", async (original) => {
  const actual = await original<typeof import("./recipe")>();
  return {
    ...actual,
    expandTemplate: (...args: Parameters<typeof actual.expandTemplate>) => {
      if (expansion.fail) throw new Error("expansion failed");
      return actual.expandTemplate(...args);
    },
  };
});

type Status = "streaming" | "closed" | "unclosed";
type UseFenceState = typeof import("./fence-state").useFenceState;
interface Loaded {
  admit(answer: ActiveSetAnswer): void;
  views: Record<string, ComponentType<{ props: Record<string, unknown> }>>;
  useFenceState: UseFenceState;
  NodePlaceContext: typeof import("./fence-state").NodePlaceContext;
  fence(code: string, status?: Status): RenderedSlot & { update(code: string, status?: Status): void };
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
  const { useFenceState, NodePlaceContext } = await import("./fence-state");
  await loadedFenceMemory();
  const registration = app.codeFenceRenderers.find((r) => r.id === "openui-fence")!;
  const props = (code: string, status: Status) => ({ code, status, language: "openui-lang", index: 0, message, Original: () => <Original code={code} /> });
  return {
    admit: (answer) => act(() => activeStore.admit(answer)),
    views: FENCE_VIEWS as never,
    useFenceState,
    NodePlaceContext,
    fence(code, status = "closed") {
      const slot = renderSlot(registration, props(code, status), { rpc: rpc as never });
      slots.push(slot);
      const Fence = registration.component;
      return Object.assign(slot, {
        update: (next: string, nextStatus: Status = "closed") => slot.lifecycle.rerender(<Fence {...props(next, nextStatus)} />),
      });
    },
  };
}

const text = (slot: RenderedSlot) => slot.container.textContent ?? "";
const original = (slot: RenderedSlot) => slot.container.querySelector("[data-gnx-test-original]");
const views = (slot: RenderedSlot) => [...slot.container.querySelectorAll("[data-gnx-fence-view]")].map((e) => e.getAttribute("data-gnx-fence-view"));
/** Long enough for the fence memory's flush. */
const quiet = () => act(() => void vi.advanceTimersByTime(1_000));
const stored = (): { state: Record<string, { contract: string; value: unknown }> } | null => {
  const raw = localStorage.getItem(KEY);
  return raw === null ? null : JSON.parse(raw);
};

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
  expansion.fail = false;
  requests.length = 0;
  spyOnRequests();
});
afterEach(() => {
  for (const slot of slots.splice(0)) slot.lifecycle.unmount();
  releaseFenceMemories();
  expect(requests).toEqual([]);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  document.body.innerHTML = "";
});

// --- A stateful test component, and recipes that use it. --------------------
const TEST = pack("test", [
  component("test/stateful@1"),
  component("test/plain@1"),
  component("test/frame@1", {
    props: [
      { name: "child", type: { type: "slot", multiple: false }, optional: false },
      { name: "items", type: { type: "slot", multiple: true, maxItems: 10 }, optional: true },
    ],
    examples: [{ title: "Basic", props: { child: { use: "core/text@1", props: { value: "x" } } } }],
    dependencies: ["core/text@1"],
  }),
]);
const testAnswer = (definitions: CustomDefinition[], values: Record<string, unknown> = {}, seq = 1, removed: string[] = []) =>
  customAnswer(definitions, values, [TEST], seq, removed);

const card = (name: string, alias: string, children: CustomDefinition["template"][], major = 1): CustomDefinition => ({
  name,
  major,
  alias,
  purpose: "A card holding test components.",
  props: [{ name: "title", type: { type: "string", maxLength: 200 }, optional: false }],
  template: { use: "CoreCardV1", props: { title: { input: "title" }, children: { nodes: children } } },
  examples: [{ title: "Basic", props: { title: "T" } }],
});
const stateful = (label: string): CustomDefinition["template"] => ({ use: "TestStatefulV1", props: { label: { value: label } } });
const note = (value: string): CustomDefinition["template"] => ({ use: "CoreTextV1", props: { value: { value } } });

/**
 * Renders test/stateful@1 as `label=count`, with who it is; its setter by
 * label, and each mounted copy's setter by label in mount order.
 */
const setters = new Map<string, (value: number) => void>();
const copies = new Map<string, Array<(value: number) => void>>();
function installStateful(host: Loaded) {
  setters.clear();
  copies.clear();
  host.views["test.stateful"] = ({ props }) => {
    const place = useContext(host.NodePlaceContext);
    const [count, setCount] = host.useFenceState(0, { persist: true });
    const label = String(props.label);
    setters.set(label, setCount as (value: number) => void);
    const latest = useRef(setCount);
    latest.current = setCount;
    useEffect(() => {
      const mine = (value: number) => latest.current(value);
      copies.set(label, [...(copies.get(label) ?? []), mine]);
      return () => void copies.set(label, (copies.get(label) ?? []).filter((s) => s !== mine));
    }, [label]);
    return (
      <p data-gnx-test-stateful="" data-id={place?.componentId} data-contract={place?.contract}>
        {`${String(props.label)}=${count}`}
      </p>
    );
  };
}
const set = (label: string, value: number) => act(() => setters.get(label)!(value));
/** Sets one mounted copy, by mount order. */
const setCopy = (label: string, index: number, value: number) => act(() => copies.get(label)![index]!(value));
const statefuls = (slot: RenderedSlot) =>
  [...slot.container.querySelectorAll("[data-gnx-test-stateful]")].map((p) => ({ text: p.textContent, id: p.getAttribute("data-id"), contract: p.getAttribute("data-contract") }));

describe("a recipe call in a fence", () => {
  it("draws the fixture recipe from the installed contracts, with its projected input and literal, and makes no request", async () => {
    const rpc = vi.fn(() => customAnswer([RECIPES.status]));
    const host = await load({ "genui.activeSet": rpc });
    host.admit(customAnswer([RECIPES.status]));
    const slot = host.fence('root = StatusCardV1("Build")');
    expect(original(slot)).toBeNull();
    expect(views(slot)).toEqual(["core.card", "core.text"]);
    expect(slot.container.querySelector("h3")!.textContent).toBe("Build");
    expect(slot.container.querySelector('[data-gnx-fence-view="core.text"]')!.textContent).toBe("Details");
    expect(rpc).not.toHaveBeenCalled();
  });

  it("streams a recipe call: what has arrived draws, then the whole", async () => {
    const host = await load();
    host.admit(customAnswer([RECIPES.status]));
    const slot = host.fence('root = StatusCardV1("Bui', "streaming");
    expect(text(slot)).not.toContain("could not be shown");
    slot.update('root = StatusCardV1("Build")', "closed");
    expect(text(slot)).toBe("BuildDetails");
  });

  it("draws a reply's child passed to a slot in every place the template puts it, nested recipes included", async () => {
    const host = await load();
    host.admit(customAnswer([RECIPES.status, RECIPES.twice, RECIPES.four]));
    const twice = host.fence('root = TwiceV1([CoreTextV1("hello")])');
    expect(views(twice)).toEqual(["core.stack", "core.card", "core.text", "core.card", "core.text"]);
    expect(text(twice)).toBe("AhelloBhello");
    const four = host.fence('root = FourV1([CoreTextV1("x")])');
    expect(text(four)).toBe("AxBxAxBx");
  });

  it("gives a reply's child its own identity in a slot, and each drawn node the call's, its path and its contract chain", async () => {
    const host = await load();
    installStateful(host);
    const wrap: CustomDefinition = {
      name: "wrap",
      alias: "WrapV1",
      purpose: "A stack with a fixed stateful item and a slot.",
      props: [{ name: "body", type: { type: "slot", multiple: true, maxItems: 10 }, optional: true }],
      template: { use: "CoreStackV1", props: { children: { nodes: [stateful("fixed"), { use: "CoreCardV1", props: { title: { value: "In" }, children: { input: "body" } } }] } } },
      examples: [{ title: "Empty", props: {} }],
    };
    const outer = card("outer", "OuterV1", [{ use: "WrapV1", props: {} }]);
    host.admit(testAnswer([wrap, outer]));
    const slot = host.fence('root = WrapV1([TestStatefulV1("reply")])');
    expect(statefuls(slot)).toEqual([
      { text: "fixed=0", id: "root~p.children.n.0", contract: "custom/wrap@1>test/stateful@1" },
      { text: "reply=0", id: expect.not.stringContaining("~"), contract: "test/stateful@1" },
    ]);
    const nested = host.fence('root = OuterV1("t")');
    expect(statefuls(nested)).toEqual([{ text: "fixed=0", id: "root~p.children.n.0/p.children.n.0", contract: "custom/outer@1>custom/wrap@1>test/stateful@1" }]);
  });
});

describe("a recipe's slots in a native view", () => {
  it("gives a single slot one node and a multiple slot a list, as a reply would, whether the view draws items or the whole list", async () => {
    const host = await load();
    host.views["test.frame"] = ({ props, renderNode }: { props: Record<string, unknown>; renderNode?: (value: unknown) => unknown }) => (
      <div data-gnx-test-frame={Array.isArray(props.child) ? "list" : "one"}>
        {renderNode!(props.child) as never}
        {renderNode!(props.items) as never}
      </div>
    );
    const framed: CustomDefinition = {
      name: "framed",
      alias: "FramedV1",
      purpose: "A frame with fixed content.",
      props: [],
      template: { use: "TestFrameV1", props: { child: { nodes: [note("one")] }, items: { nodes: [note("a"), note("b")] } } },
      examples: [{ title: "Basic", props: {} }],
    };
    host.admit(testAnswer([framed]));
    const slot = host.fence("root = FramedV1()");
    expect(slot.container.querySelector("[data-gnx-test-frame]")!.getAttribute("data-gnx-test-frame")).toBe("one");
    expect(text(slot)).toBe("oneab");
  });
});

describe("a recipe's diagnostics and fallbacks", () => {
  it("refuses a call with a wrong argument type with lang-core's message, as for a native call", async () => {
    const host = await load();
    host.admit(customAnswer([RECIPES.status]));
    const slot = host.fence("root = StatusCardV1(12)", "streaming");
    slot.update("root = StatusCardV1(12)", "closed");
    expect(original(slot)).not.toBeNull();
    expect(text(slot)).toMatch(/StatusCardV1/);
  });

  it("keeps a throwing inner view inside its node: the note, and its siblings stay", async () => {
    const host = await load();
    host.views["core.text"] = ({ props }) => {
      if (props.value === "Details") throw new Error("view failed");
      return <p>{String(props.value)}</p>;
    };
    vi.spyOn(console, "error").mockImplementation(() => {});
    host.admit(customAnswer([RECIPES.status]));
    const slot = host.fence('root = StatusCardV1("Build")');
    expect(text(slot)).toBe("BuildCoreTextV1 could not be shown.");
  });

  it("shows the call's note, never the old drawing, when a compatible revision's template throws as it expands", async () => {
    const host = await load();
    vi.spyOn(console, "error").mockImplementation(() => {});
    host.admit(testAnswer([card("box", "BoxV1", [note("old drawing")])]));
    const slot = host.fence('root = CoreStackV1([BoxV1("t"), CoreTextV1("sibling")])');
    expect(text(slot)).toContain("old drawing");
    expansion.fail = true;
    host.admit(testAnswer([card("box", "BoxV1", [note("new drawing")])], {}, 2));
    expect(text(slot)).not.toContain("old drawing");
    expect(text(slot)).toContain("BoxV1 could not be shown.");
    expect(text(slot)).toContain("sibling");
  });

  it("draws again when a later revision fixes a template that threw, with the same call", async () => {
    const host = await load();
    vi.spyOn(console, "error").mockImplementation(() => {});
    host.admit(testAnswer([card("box", "BoxV1", [note("old drawing")])]));
    const slot = host.fence('root = CoreStackV1([BoxV1("t")])');
    expansion.fail = true;
    host.admit(testAnswer([card("box", "BoxV1", [note("broken drawing")])], {}, 2));
    expect(text(slot)).toBe("BoxV1 could not be shown.");
    expansion.fail = false;
    host.admit(testAnswer([card("box", "BoxV1", [note("fixed drawing")])], {}, 3));
    expect(text(slot)).toBe("tfixed drawing");
  });

  it("draws again under the same library when the call's props change after its expansion threw", async () => {
    const host = await load();
    vi.spyOn(console, "error").mockImplementation(() => {});
    host.admit(testAnswer([card("box", "BoxV1", [note("drawing")])]));
    expansion.fail = true;
    const slot = host.fence('root = CoreStackV1([BoxV1("t"), CoreTextV1("sibling")])');
    expect(text(slot)).toBe("BoxV1 could not be shown.sibling");
    expansion.fail = false;
    slot.update('root = CoreStackV1([BoxV1("u"), CoreTextV1("sibling")])');
    expect(text(slot)).toBe("udrawingsibling");
  });

  it("shows Source with a diagnostic for a root whose dependency is off, and a stand-in nested", async () => {
    const host = await load();
    host.admit(customAnswer([RECIPES.status], { [componentPath("core/text@1")]: false }));
    const root = host.fence('root = StatusCardV1("Build")');
    expect(original(root)).not.toBeNull();
    expect(text(root)).toContain("StatusCardV1 needs a component that is turned off.");
    const nested = host.fence('root = CoreStackV1([StatusCardV1("Build"), CoreCardV1("Visible")])');
    expect(original(nested)).toBeNull();
    expect(text(nested)).toBe("StatusCardV1 needs a component that is turned off.Visible");
  });

  it("stands in for a recipe that reaches a component with no view here, naming that component, even through a nested recipe", async () => {
    const host = await load();
    const plain = card("plain", "PlainCardV1", [note("before"), { use: "TestPlainV1", props: { label: { value: "x" } } }]);
    const outer = card("outer", "OuterV1", [{ use: "PlainCardV1", props: { title: { value: "in" } } }]);
    host.admit(testAnswer([plain, outer]));
    const NOTE = "PlainCardV1 needs TestPlainV1, which this version of GenUI Next cannot display.";
    const nested = host.fence('root = CoreStackV1([PlainCardV1("t"), CoreTextV1("after")])');
    expect(text(nested)).toBe(`${NOTE}after`);
    const root = host.fence('root = PlainCardV1("t")');
    expect(original(root)).not.toBeNull();
    expect(text(root)).toContain(NOTE);
    const through = host.fence('root = CoreStackV1([OuterV1("t")])');
    expect(text(through)).toBe("OuterV1 needs TestPlainV1, which this version of GenUI Next cannot display.");
  });

  it("keeps a breaking revision apart: a new major under a new alias, the old alias drawing the old recipe until it is removed", async () => {
    const host = await load();
    const v1 = card("box", "BoxV1", [note("one")]);
    const v2 = card("box", "BoxV2", [note("two")], 2);
    host.admit(testAnswer([v1, v2]));
    const old = host.fence('root = CoreStackV1([BoxV1("t")])');
    const next = host.fence('root = CoreStackV1([BoxV2("t")])');
    expect(text(old)).toBe("tone");
    expect(text(next)).toBe("ttwo");
    host.admit(testAnswer([v1, v2], {}, 2, ["custom/box@1"]));
    expect(text(old)).toBe("BoxV1 is no longer installed.");
    expect(text(next)).toBe("ttwo");
  });
});

describe("a recipe's drafts", () => {
  const CALL = 'root = CoreStackV1([BoxV1("t")])';

  it("keeps a value under the call, its template path and the chain of contracts", async () => {
    const host = await load();
    installStateful(host);
    host.admit(testAnswer([card("box", "BoxV1", [stateful("s")])]));
    let slot = host.fence(CALL);
    set("s", 3);
    slot.lifecycle.unmount();
    slot = host.fence(CALL);
    expect(statefuls(slot).map((s) => s.text)).toEqual(["s=3"]);
    quiet();
    expect(Object.values(stored()!.state)).toEqual([expect.objectContaining({ contract: "custom/box@1>test/stateful@1", value: 3 })]);
  });

  it("keeps it through a compatible revision that leaves the node's path alone", async () => {
    const host = await load();
    installStateful(host);
    host.admit(testAnswer([card("box", "BoxV1", [stateful("s")])]));
    const slot = host.fence(CALL);
    set("s", 3);
    host.admit(testAnswer([card("box", "BoxV1", [stateful("s"), note("added")])], {}, 2));
    expect(text(slot)).toContain("added");
    expect(statefuls(slot).map((s) => s.text)).toEqual(["s=3"]);
  });

  it("does not apply it to a node a compatible revision moved, and keeps the entry", async () => {
    const host = await load();
    installStateful(host);
    host.admit(testAnswer([card("box", "BoxV1", [stateful("s")])]));
    const slot = host.fence(CALL);
    set("s", 3);
    host.admit(testAnswer([card("box", "BoxV1", [note("first"), stateful("s")])], {}, 2));
    expect(statefuls(slot).map((s) => s.text)).toEqual(["s=0"]);
    quiet();
    expect(Object.values(stored()!.state)).toContainEqual(expect.objectContaining({ contract: "custom/box@1>test/stateful@1", value: 3 }));
  });

  it("keeps it while a dependency is off, and shows it again when it is back", async () => {
    const host = await load();
    installStateful(host);
    host.admit(testAnswer([card("box", "BoxV1", [stateful("s")])]));
    const slot = host.fence(CALL);
    set("s", 3);
    host.admit(testAnswer([card("box", "BoxV1", [stateful("s")])], { [componentPath("test/stateful@1")]: false }, 2));
    expect(text(slot)).toBe("BoxV1 needs a component that is turned off.");
    host.admit(testAnswer([card("box", "BoxV1", [stateful("s")])], {}, 3));
    expect(statefuls(slot).map((s) => s.text)).toEqual(["s=3"]);
  });

  it("does not apply it across when a compatible outer revision swaps the nested recipe at the same path", async () => {
    const host = await load();
    installStateful(host);
    const innerA = card("inner-a", "InnerAV1", [stateful("s")]);
    const innerB = card("inner-b", "InnerBV1", [stateful("s")]);
    const outer = (use: string) => card("outer", "OuterV1", [{ use, props: { title: { value: "in" } } }]);
    host.admit(testAnswer([innerA, innerB, outer("InnerAV1")]));
    const slot = host.fence('root = OuterV1("t")');
    set("s", 3);
    expect(statefuls(slot).map((s) => s.text)).toEqual(["s=3"]);
    host.admit(testAnswer([innerA, innerB, outer("InnerBV1")], {}, 2));
    expect(statefuls(slot)).toEqual([{ text: "s=0", id: "root~p.children.n.0/p.children.n.0", contract: "custom/outer@1>custom/inner-b@1>test/stateful@1" }]);
  });

  it("remounts what a nested recipe swapped at the same path draws: no node or view-local draft carries over", async () => {
    const host = await load();
    installStateful(host);
    host.views["core.text"] = ({ props }) => {
      const [draft, setDraft] = useState(String(props.value));
      return <input aria-label={String(props.value)} value={draft} onChange={(event) => setDraft(event.target.value)} />;
    };
    const innerA = card("inner-a", "InnerAV1", [stateful("s"), note("draft")]);
    const innerB = card("inner-b", "InnerBV1", [stateful("s"), note("draft")]);
    const outer = (use: string) => card("outer", "OuterV1", [{ use, props: { title: { value: "in" } } }]);
    host.admit(testAnswer([innerA, innerB, outer("InnerAV1")]));
    const slot = host.fence('root = OuterV1("t")');
    const node = slot.container.querySelector("[data-gnx-test-stateful]");
    const input = slot.container.querySelector("input")!;
    fireEvent.change(input, { target: { value: "47" } });
    expect(input.value).toBe("47");
    host.admit(testAnswer([innerA, innerB, outer("InnerBV1")], {}, 2));
    expect(slot.container.querySelector("[data-gnx-test-stateful]")).not.toBe(node);
    expect(slot.container.querySelector("input")).not.toBe(input);
    expect(slot.container.querySelector("input")!.value).toBe("draft");
  });

  describe("a reply's child placed twice, kept in sync", () => {
    const CODE = 'root = TwiceV1([TestStatefulV1("r")])';
    const start = async () => {
      const host = await load();
      installStateful(host);
      host.admit(customAnswer([RECIPES.twice], {}, [TEST]));
      return host;
    };
    const nodes = (slot: RenderedSlot) => [...slot.container.querySelectorAll("[data-gnx-test-stateful]")];

    it("shows a change through one copy in the other, without a remount, under one entry", async () => {
      const host = await start();
      const slot = host.fence(CODE);
      const before = nodes(slot);
      expect(before).toHaveLength(2);
      setCopy("r", 0, 3);
      expect(statefuls(slot).map((s) => s.text)).toEqual(["r=3", "r=3"]);
      setCopy("r", 1, 5);
      expect(statefuls(slot).map((s) => s.text)).toEqual(["r=5", "r=5"]);
      expect(nodes(slot)).toEqual(before);
      quiet();
      expect(Object.values(stored()!.state)).toEqual([expect.objectContaining({ contract: "test/stateful@1", value: 5 })]);
    });

    it("keeps two mounts of one settled fence in sync", async () => {
      const host = await start();
      const one = host.fence(CODE);
      const two = host.fence(CODE);
      setCopy("r", 0, 7);
      expect(statefuls(one).map((s) => s.text)).toEqual(["r=7", "r=7"]);
      expect(statefuls(two).map((s) => s.text)).toEqual(["r=7", "r=7"]);
    });

    it("shows one value once the stream closes, after the copies diverged while it streamed", async () => {
      const host = await start();
      const slot = host.fence(CODE, "streaming");
      setCopy("r", 0, 9);
      expect(statefuls(slot).map((s) => s.text)).toEqual(["r=9", "r=0"]);
      const before = nodes(slot);
      slot.update(CODE, "closed");
      // Nothing is kept from streaming: both copies show the initial value, and nothing remounted.
      expect(statefuls(slot).map((s) => s.text)).toEqual(["r=0", "r=0"]);
      expect(nodes(slot)).toEqual(before);
    });

    it("shows the kept value in both copies once the stream closes", async () => {
      const host = await start();
      let slot = host.fence(CODE);
      setCopy("r", 0, 4);
      slot.lifecycle.unmount();
      slot = host.fence(CODE, "streaming");
      setCopy("r", 1, 8);
      slot.update(CODE, "closed");
      expect(statefuls(slot).map((s) => s.text)).toEqual(["r=4", "r=4"]);
    });
  });

  it("keeps a recipe call's DOM, its nodes' state and an inner draft, when a Table its template draws is bound to its other implementation", async () => {
    const host = await load();
    installStateful(host);
    // A Text that keeps a draft in view-local state, as the Slider's exact value does.
    host.views["core.text"] = ({ props }) => {
      const [draft, setDraft] = useState(String(props.value));
      return <input aria-label={String(props.value)} value={draft} onChange={(event) => setDraft(event.target.value)} />;
    };
    const table: CustomDefinition["template"] = { use: "CoreTableV1", props: { columns: { value: ["Check"] }, rows: { value: [["Lint"]] } } };
    const report = card("report", "ReportV1", [stateful("s"), note("draft"), table]);
    host.admit(testAnswer([report]));
    const slot = host.fence('root = ReportV1("t")');
    set("s", 3);
    const kept = slot.container.querySelector("[data-gnx-test-stateful]");
    const call = slot.container.querySelector('[data-gnx-fence-view="core.card"]');
    const input = slot.container.querySelector("input")!;
    act(() => input.focus());
    fireEvent.change(input, { target: { value: "47" } });
    expect(slot.container.querySelector('[data-gnx-fence-view="core.table"]')).not.toBeNull();
    host.admit(testAnswer([report], { [bindingPath("core/table@1")]: "core.table-stacked" }, 2));
    expect(slot.container.querySelector('[data-gnx-fence-view="core.table-stacked"]')).not.toBeNull();
    expect(slot.container.querySelector('[data-gnx-fence-view="core.table"]')).toBeNull();
    expect(slot.container.querySelector("[data-gnx-test-stateful]")).toBe(kept);
    expect(slot.container.querySelector('[data-gnx-fence-view="core.card"]')).toBe(call);
    expect(statefuls(slot).map((s) => s.text)).toEqual(["s=3"]);
    expect(slot.container.querySelector("input")).toBe(input);
    expect(input.value).toBe("47");
    expect(document.activeElement).toBe(input);
  });

  it("retries a Table its template draws that failed under one implementation, once the other serves it", async () => {
    const host = await load();
    host.views["core.table"] = () => {
      throw new Error("grid failed");
    };
    vi.spyOn(console, "error").mockImplementation(() => {});
    const table: CustomDefinition["template"] = { use: "CoreTableV1", props: { columns: { value: ["Check"] }, rows: { value: [["Lint"]] } } };
    const report = card("report", "ReportV1", [note("kept"), table]);
    host.admit(testAnswer([report]));
    const slot = host.fence('root = ReportV1("t")');
    expect(text(slot)).toContain("CoreTableV1 could not be shown.");
    expect(text(slot)).toContain("kept");
    host.admit(testAnswer([report], { [bindingPath("core/table@1")]: "core.table-stacked" }, 2));
    expect(text(slot)).not.toContain("could not be shown");
    expect(slot.container.querySelector('[data-gnx-fence-view="core.table-stacked"]')).not.toBeNull();
    expect(text(slot)).toContain("Lint");
  });

  it("gives a reply's child placed twice one entry, which both copies read", async () => {
    const host = await load();
    installStateful(host);
    host.admit(customAnswer([RECIPES.twice], {}, [TEST]));
    const CODE = 'root = TwiceV1([TestStatefulV1("r")])';
    let slot = host.fence(CODE);
    set("r", 4);
    slot.lifecycle.unmount();
    slot = host.fence(CODE);
    expect(statefuls(slot).map((s) => s.text)).toEqual(["r=4", "r=4"]);
    quiet();
    expect(Object.values(stored()!.state)).toEqual([expect.objectContaining({ contract: "test/stateful@1", value: 4 })]);
  });
});

// --- Looks, in a real fence. ------------------------------------------------
// The style a view draws with (look.ts): every built-in view, the Slider
// included, draws exactly what it drew before style existed when it has no
// look and when every leaf is at its default; and a native that a recipe
// expands draws with that native's own look.
describe("looks in a fence", () => {
  const PROGRAM = [
    "root = CoreStackV1([c, s, b])",
    'c = CoreCardV1("T", [t])',
    't = CoreTextV1("x")',
    's = InteractiveSliderV1("Level", 40, 0, 100, 5)',
    'b = InteractiveButtonV1("Go")',
  ].join("\n");
  const tokens = (el: Element | null | undefined) => (el?.getAttribute("class") ?? "").split(/\s+/).filter(Boolean).sort();
  /** The classes each built-in view drew before style existed. */
  const PRE_STYLE: Record<string, string> = {
    card: "rounded-lg border border-border bg-card p-3 text-card-foreground",
    cardChildren: "mt-2 flex flex-col gap-2",
    stack: "flex flex-col gap-2",
    sliderRow: "flex flex-wrap items-center gap-2",
    range: "min-w-32 flex-1 accent-primary",
    exact: "w-24 rounded-md border border-input bg-background px-2 py-1 text-sm tabular-nums",
    button: ANSWER_BUTTON_CLASS,
  };
  const drawn = (slot: RenderedSlot) => {
    const q = (selector: string) => slot.container.querySelector(selector);
    return {
      card: tokens(q('[data-gnx-fence-view="core.card"]')),
      cardChildren: tokens(q('[data-gnx-fence-view="core.card"] > div')),
      stack: tokens(q('[data-gnx-fence-view="core.stack"]')),
      sliderRow: tokens(q('[data-gnx-fence-view="interactive.slider"] > div')),
      range: tokens(q('[data-gnx-fence-view="interactive.slider"] input[type="range"]')),
      exact: tokens(q('[data-gnx-fence-view="interactive.slider"] input[type="text"]')),
      button: tokens(q('[data-gnx-fence-view="interactive.button"]')),
    };
  };

  it("draws every built-in view with exactly its pre-style classes, with no look and with every leaf at its default", async () => {
    const expected = Object.fromEntries(Object.entries(PRE_STYLE).map(([key, classes]) => [key, classes.split(/\s+/).filter(Boolean).sort()]));
    const defaults = coreAnswer({}, [], 2);
    expect(defaults.style.perComponent["core/card@1"]).toEqual({ density: "comfortable", radius: "inherit", surface: "flat", border: "subtle" });
    expect(defaults.style.perComponent["interactive/slider@1"]).toEqual({ density: "comfortable", border: "subtle", accent: "primary" });
    const none = coreAnswer({}, [], 1);
    const looks = (slot: RenderedSlot) => [...slot.container.querySelectorAll("[data-gnx-fence-view]")].map((v) => v.getAttribute("data-gnx-look"));

    const loaded = await load();
    loaded.admit({ ...none, style: { ...none.style, perComponent: {} } });
    const bare = loaded.fence(PROGRAM);
    expect(looks(bare)).toEqual([null, null, null, null, null]);
    expect(drawn(bare)).toEqual(expected);
    bare.lifecycle.unmount();

    loaded.admit(defaults);
    const styled = loaded.fence(PROGRAM);
    expect(looks(styled).filter((look) => look !== null)).toHaveLength(4);
    expect(drawn(styled)).toEqual(expected);
  });

  it("draws a native a recipe expands with that native's own look", async () => {
    const loaded = await load();
    loaded.admit(customAnswer([RECIPES.status], { [stylePath("density")]: "compact", [componentStylePath("core/card@1", "border")]: "strong" }));
    const slot = loaded.fence('root = StatusCardV1("Build")');
    const view = slot.container.querySelector('[data-gnx-fence-view="core.card"]');
    expect(view?.getAttribute("data-gnx-look")).toBe("density=compact radius=inherit surface=flat border=strong");
    expect(tokens(view)).toEqual(expect.arrayContaining(["p-2", "border-foreground/50"]));
  });
});
