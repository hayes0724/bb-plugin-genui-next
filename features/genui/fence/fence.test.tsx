// @vitest-environment jsdom
//
// An openui-lang fence on the fake host: the states of §6.5, stand-ins for
// unavailable components, boundaries, the DOM allowlist and zero requests.
// Each test loads a fresh module graph, so the window's store starts empty.
import { act, fireEvent } from "@testing-library/react";
import { loadPluginApp, renderSlot, type RenderedSlot } from "@get-bb/plugin-sdk/testing/app";
import { useState, type ComponentType } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActiveSetAnswer } from "../active-answer";
import { bindingPath, componentPath } from "../paths";
import { component, pack } from "../test-fixtures";
import { coreAnswer } from "./fixtures";
import { DEFAULT_LIBRARIES } from "../paths";
import { agentContextOf } from "../agent/context";
import { poolOf } from "../agent/pool";
import { prepareAnswer, type PrepareOutcome } from "../agent/prepare";
import { viewOf as serverView, withBuiltins } from "../agent/scenarios.fixture";
import TESTS_FIXTURE from "../reports/tests.fixture.json";
import { readTestReport } from "../reports/tests";

const parserCalls = vi.hoisted(() => ({ count: 0 }));
const rendered = vi.hoisted(() => ({ responses: [] as Array<string | null> }));
vi.mock("@openuidev/lang-core", async (original) => {
  const actual = await original<typeof import("@openuidev/lang-core")>();
  return {
    ...actual,
    createStreamingParser: (...args: Parameters<typeof actual.createStreamingParser>) => {
      parserCalls.count++;
      return actual.createStreamingParser(...args);
    },
  };
});
vi.mock("@openuidev/react-lang", async (original) => {
  const actual = await original<typeof import("@openuidev/react-lang")>();
  const Renderer = (props: Parameters<typeof actual.Renderer>[0]) => {
    rendered.responses.push(props.response);
    return actual.Renderer(props);
  };
  return { ...actual, Renderer };
});

type Status = "streaming" | "closed" | "unclosed";
interface Loaded {
  admit(answer: ActiveSetAnswer): void;
  views: Record<string, ComponentType<{ props: Record<string, unknown> }>>;
  fence(code: string, status?: Status): RenderedSlot & { update(code: string, status?: Status): void };
  overlay(get: () => unknown): RenderedSlot;
}

function Original({ code }: { code: string }) {
  return <pre data-gnx-test-original="">{code}</pre>;
}

const message = { id: "m1", threadId: "t1", turnId: null, projectId: null };

async function load(rpc: Record<string, () => unknown> = {}): Promise<Loaded> {
  const app = await loadPluginApp(() => import("../../../app"));
  const { activeStore } = await import("../active-store");
  const { FENCE_VIEWS } = await import("./views");
  const registration = app.codeFenceRenderers.find((r) => r.id === "openui-fence")!;
  expect(registration.languages).toEqual(["openui-lang"]);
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
    fence(code, status = "closed") {
      const slot = renderSlot(registration, props(code, status), { rpc: rpc as never });
      const Fence = registration.component;
      return Object.assign(slot, {
        update: (next: string, nextStatus: Status = "closed") => slot.lifecycle.rerender(<Fence {...props(next, nextStatus)} />),
      });
    },
    overlay: (get) => renderSlot(sync, {}, { rpc: { "genui.activeSet": get } as never }),
  };
}

const flush = () => act(async () => void (await new Promise<void>((resolve) => setTimeout(resolve, 0))));
const text = (slot: RenderedSlot) => slot.container.textContent ?? "";
const original = (slot: RenderedSlot) => slot.container.querySelector("[data-gnx-test-original]");

const CARD = 'root = CoreCardV1("Status", [CoreTextV1("All good."), CoreTextV1("Second line")])';

beforeEach(() => {
  vi.resetModules();
  parserCalls.count = 0;
  rendered.responses = [];
});
afterEach(async () => {
  // This test's module graph has its own window memory: drop its pending flush so it cannot write into the next test's storage.
  (await import("./fence-memory")).fenceMemory.dispose();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("an openui-lang fence", () => {
  it("streams a core card chunk by chunk: a placeholder, then the tree, then closed", async () => {
    const host = await load();
    host.admit(coreAnswer());
    const slot = host.fence("root = CoreCa", "streaming");
    expect(slot.container.querySelector("[data-gnx-fence-placeholder]")).not.toBeNull();
    expect(original(slot)).toBeNull();
    slot.update('root = CoreCardV1("Status", [CoreTextV1("All good.")])\n', "streaming");
    expect(text(slot)).toContain("Status");
    expect(text(slot)).toContain("All good.");
    slot.update(CARD, "closed");
    expect(text(slot)).toContain("Second line");
    expect(original(slot)).toBeNull();
    expect(text(slot)).not.toContain("ended before");
  });

  it("keeps BB's block gap (my-2, like its code block) on the rendered fence and its placeholder, so adjacent fences do not touch", async () => {
    const host = await load();
    host.admit(coreAnswer());
    const slot = host.fence("root = CoreCa", "streaming");
    expect(slot.container.querySelector("[data-gnx-fence-placeholder]")!.classList).toContain("my-2");
    slot.update(CARD, "closed");
    expect(slot.container.querySelector('[data-gnx-fence-state="rendered"]')!.classList).toContain("my-2");
  });

  it("notes a reply that ended before the block closed", async () => {
    const host = await load();
    host.admit(coreAnswer());
    const slot = host.fence(CARD, "unclosed");
    expect(text(slot)).toContain("All good.");
    expect(text(slot)).toContain("The reply ended before this block closed");
  });

  it("gives the renderer the normalized text, never the source", async () => {
    const host = await load();
    host.admit(coreAnswer());
    host.fence(`// a comment\r\n  root = CoreTextV1('it''s')`.replace("''", "\\'"), "closed");
    expect(rendered.responses.length).toBeGreaterThan(0);
    expect(new Set(rendered.responses)).toEqual(new Set(['root = CoreTextV1("it\\u0027s")']));
  });

  it("shows a turned-off middle child's stand-in between its rendered siblings", async () => {
    const host = await load();
    host.admit(coreAnswer({ [componentPath("core/card@1")]: false }));
    const slot = host.fence('root = CoreStackV1([CoreTextV1("before"), CoreCardV1("Hidden"), CoreTextV1("after")])');
    const all = text(slot);
    expect(all).toMatch(/before.*CoreCardV1 is turned off.*after/s);
    expect(all).not.toContain("Hidden");
  });

  it("shows diagnostics above the source for an unavailable root", async () => {
    const host = await load();
    host.admit(coreAnswer({ [componentPath("core/card@1")]: false }));
    const slot = host.fence('root = CoreCardV1("Hidden")');
    expect(text(slot)).toContain("CoreCardV1 is turned off");
    expect(original(slot)).not.toBeNull();
  });

  it("refuses an unknown name for the whole fence", async () => {
    const host = await load();
    host.admit(coreAnswer());
    const slot = host.fence('root = CoreStackV1([CoreTextV1("a"), MysteryV1("b")])');
    expect(text(slot)).toContain("MysteryV1 is not a known component");
    expect(original(slot)).not.toBeNull();
    expect(rendered.responses).toEqual([]);
  });

  it("refuses a missing root once closed", async () => {
    const host = await load();
    host.admit(coreAnswer());
    const slot = host.fence('a = CoreTextV1("x")');
    expect(text(slot)).toContain("no root");
    expect(original(slot)).not.toBeNull();
  });

  it("refuses the review's fenced chain without parsing or rendering", async () => {
    const host = await load();
    host.admit(coreAnswer());
    const chain = ["```openui-lang", ...Array.from({ length: 18 }, (_, i) => `a${i + 1} = CoreStackV1([a${i}, a${i}])`), "root = CoreStackV1([a18])", "```", "a0 = []"];
    const slot = host.fence(chain.join("\n"));
    expect(text(slot)).toContain("backtick");
    expect(original(slot)).not.toBeNull();
    expect(parserCalls.count).toBe(0);
    expect(rendered.responses).toEqual([]);
  });

  it("refuses the unresolved 30-level chain by its count, without parsing", async () => {
    const host = await load();
    host.admit(coreAnswer());
    const rows = ["a0 = CoreStackV1([missing])", ...Array.from({ length: 29 }, (_, i) => `a${i + 1} = CoreStackV1([a${i}, a${i}])`), "root = CoreStackV1([a29])"];
    const slot = host.fence(rows.join("\n"));
    expect(text(slot)).toContain("more than 400 components");
    expect(parserCalls.count).toBe(0);
  });

  it("shows a type error after closing, but not while streaming", async () => {
    const host = await load();
    host.admit(coreAnswer());
    const slot = host.fence('root = CoreTextV1(12)\n', "streaming");
    expect(original(slot)).toBeNull();
    slot.update("root = CoreTextV1(12)", "closed");
    expect(original(slot)).not.toBeNull();
    expect(text(slot)).toMatch(/CoreTextV1/);
  });

  it("keeps a throwing view inside its node: a placeholder while streaming, a diagnostic after, and recovers when its props change", async () => {
    const host = await load();
    host.views["core.text"] = ({ props }) => {
      if (props.value === "boom") throw new Error("view failed");
      return <p>{String(props.value)}</p>;
    };
    vi.spyOn(console, "error").mockImplementation(() => {});
    host.admit(coreAnswer());
    const code = 'root = CoreStackV1([CoreTextV1("left"), CoreTextV1("boom"), CoreTextV1("right")])';
    const slot = host.fence(code, "streaming");
    expect(text(slot)).toContain("left");
    expect(text(slot)).toContain("right");
    expect(slot.container.querySelector("[data-gnx-fence-node-placeholder]")).not.toBeNull();
    slot.update(code, "closed");
    expect(text(slot)).toMatch(/left.*could not be shown.*right/s);
    slot.update(code.replace("boom", "fine"), "closed");
    expect(text(slot)).toContain("fine");
    expect(text(slot)).not.toContain("could not be shown");
  });

  it("catches a throw outside the nodes in its own boundary, never the host's", async () => {
    const host = await load();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { activeStore } = await import("../active-store");
    host.admit(coreAnswer());
    // Break the library the Renderer is given.
    (activeStore.getState().library as { library: unknown }).library = null;
    let slot: RenderedSlot | null = null;
    expect(() => (slot = host.fence(CARD))).not.toThrow();
    expect(text(slot!)).toContain("could not be shown");
    expect(original(slot!)).not.toBeNull();
  });

  it("re-renders an old message when a contract is turned off while it is mounted", async () => {
    const host = await load();
    host.admit(coreAnswer());
    const slot = host.fence('root = CoreStackV1([CoreCardV1("Visible"), CoreTextV1("x")])');
    expect(text(slot)).toContain("Visible");
    host.admit(coreAnswer({ [componentPath("core/card@1")]: false }, [], 2));
    expect(text(slot)).not.toContain("Visible");
    expect(text(slot)).toContain("CoreCardV1 is turned off");
  });
});

describe("a binding swap on a mounted fence", () => {
  const SWAP = 'root = CoreStackV1([CoreTextV1("Note"), CoreTableV1(["Check", "Result"], [["Lint", "Passed"]], "Checks")])';
  const bound = (seq: number) => coreAnswer({ [bindingPath("core/table@1")]: "core.table-stacked" }, [], seq);
  const viewOf = (slot: RenderedSlot, key: string) => slot.container.querySelector(`[data-gnx-fence-view="${key}"]`);

  it("re-renders only the swapped node: every other node keeps its DOM, its focus and its view-local draft", async () => {
    const host = await load();
    // A Text that keeps a draft in view-local state, as the Slider's exact value does.
    host.views["core.text"] = ({ props }) => {
      const [draft, setDraft] = useState(String(props.value));
      return <input aria-label={String(props.value)} value={draft} onChange={(event) => setDraft(event.target.value)} />;
    };
    host.admit(coreAnswer());
    const slot = host.fence(SWAP);
    const stack = viewOf(slot, "core.stack")!;
    const input = slot.container.querySelector("input")!;
    const grid = viewOf(slot, "core.table")!;
    expect(grid).not.toBeNull();
    act(() => input.focus());
    fireEvent.change(input, { target: { value: "47" } });

    host.admit(bound(2));
    expect(viewOf(slot, "core.table")).toBeNull();
    expect(viewOf(slot, "core.table-stacked")).not.toBeNull();
    expect(grid.isConnected).toBe(false);
    expect(viewOf(slot, "core.stack")).toBe(stack);
    expect(slot.container.querySelector("input")).toBe(input);
    expect(input.value).toBe("47");
    expect(document.activeElement).toBe(input);

    host.admit(coreAnswer({}, [], 3));
    expect(viewOf(slot, "core.table")).not.toBeNull();
    expect(viewOf(slot, "core.stack")).toBe(stack);
    expect(slot.container.querySelector("input")).toBe(input);
    expect(input.value).toBe("47");
    expect(document.activeElement).toBe(input);
  });

  it("retries a node that failed under one implementation once the other serves it", async () => {
    const host = await load();
    host.views["core.table"] = () => {
      throw new Error("grid failed");
    };
    vi.spyOn(console, "error").mockImplementation(() => {});
    host.admit(coreAnswer());
    const slot = host.fence(SWAP);
    expect(text(slot)).toContain("CoreTableV1 could not be shown.");
    expect(text(slot)).toContain("Note");
    host.admit(bound(2));
    expect(text(slot)).not.toContain("could not be shown");
    expect(viewOf(slot, "core.table-stacked")).not.toBeNull();
    expect(text(slot)).toContain("Lint");
  });
});

describe("a fence's states before it can render", () => {
  it("shows the source with a loading note before the first answer", async () => {
    const host = await load();
    const slot = host.fence(CARD);
    expect(text(slot)).toContain("Components are loading");
    expect(original(slot)).not.toBeNull();
  });

  it("shows the source with an unavailable note after a failed first read, and renders once a read succeeds", async () => {
    const host = await load();
    let fail = true;
    const overlay = host.overlay(() => {
      if (fail) throw new Error("server restarting");
      return coreAnswer();
    });
    await flush();
    const slot = host.fence(CARD);
    expect(text(slot)).toContain("Components are unavailable right now");
    fail = false;
    await act(async () => void window.dispatchEvent(new Event("focus")));
    await flush();
    expect(text(slot)).toContain("All good.");
    overlay.lifecycle.unmount();
  });

  it("shows only the source when generative UI is off", async () => {
    const host = await load();
    host.admit({ ...coreAnswer(), enabled: false });
    const slot = host.fence(CARD);
    expect(original(slot)).not.toBeNull();
    expect(text(slot)).toBe(CARD);
  });

  it("says no components are enabled for an empty active set", async () => {
    const host = await load();
    host.admit(coreAnswer({ "genui.libraries": [] }));
    const slot = host.fence(CARD);
    expect(text(slot)).toContain("No components are enabled.");
    expect(original(slot)).not.toBeNull();
  });

  it("shows an issue such as too_large with the source", async () => {
    const host = await load();
    host.admit({ ...coreAnswer(), callable: [], unavailable: [], issues: [{ code: "too_large", message: "The component list is larger than 512 KiB." }] });
    const slot = host.fence(CARD);
    expect(text(slot)).toContain("larger than 512 KiB");
    expect(original(slot)).not.toBeNull();
  });
});

describe("what a fence puts in the page", () => {
  const TAGS = new Set(["DIV", "SECTION", "HEADER", "H3", "P", "SPAN", "UL", "LI", "BUTTON", "TABLE", "CAPTION", "THEAD", "TBODY", "TR", "TH", "TD"]);
  // A button's type and disabled, the one id on the card's status line, which aria-describedby names,
  // a header cell's scope, and the grid's sideways scroller, the only element that takes focus.
  const allowedAttribute = (name: string, element: Element) =>
    name === "class" ||
    name === "role" ||
    name.startsWith("aria-") ||
    name.startsWith("data-") ||
    (element.tagName === "BUTTON" && (name === "type" || name === "disabled")) ||
    (name === "id" && element.hasAttribute("data-gnx-answer-status")) ||
    (name === "scope" && element.tagName === "TH" && element.getAttribute("scope") === "col") ||
    (name === "tabindex" && element.getAttribute("tabindex") === "0" && element.parentElement?.getAttribute("data-gnx-fence-view") === "core.table");
  const ADVERSARIAL = ["javascript:alert(1)", "https://example.invalid/x.png", "url(https://example.invalid/a)", "<img src=x onerror=alert(1)>", '"><script>alert(1)</script>'];

  it.each(["core.table", "core.table-stacked"])("uses only the allowed tags and attributes, whatever the props hold, with Table bound to %s", async (table) => {
    const host = await load();
    host.admit(coreAnswer({ [componentPath("core/stack@1")]: true, [bindingPath("core/table@1")]: table }));
    const cases = [
      CARD,
      'root = CoreStackV1([InteractiveButtonV1("Yes", "Yes, go"), InteractiveButtonV1("No")])',
      ...ADVERSARIAL.map((value) => `root = InteractiveButtonV1(${JSON.stringify(value.slice(0, 80))}, ${JSON.stringify(value)})`),
      'root = CoreStackV1([CoreTextV1("a"), CoreTextV1("b")], "horizontal")',
      ...ADVERSARIAL.map((value) => `root = CoreCardV1(${JSON.stringify(value)}, [CoreTextV1(${JSON.stringify(value)})])`),
      ...ADVERSARIAL.map((v) => {
        const value = JSON.stringify(v);
        return `root = CoreTableV1([${value}, "b"], [[${value}, ${value}], ["c"]], ${value}, CoreTextV1(${value}))`;
      }),
    ];
    for (const code of cases) {
      const slot = host.fence(code);
      const fence = slot.container.querySelector("[data-gnx-fence]")!;
      expect(fence, code).not.toBeNull();
      for (const element of [fence, ...fence.querySelectorAll("*")]) {
        expect(TAGS.has(element.tagName), `${code}: <${element.tagName.toLowerCase()}>`).toBe(true);
        for (const attribute of element.getAttributeNames()) expect(allowedAttribute(attribute, element), `${code}: ${attribute}`).toBe(true);
      }
      slot.lifecycle.unmount();
    }
  });

  it("makes no request of any kind while streaming and rendering", async () => {
    const calls: string[] = [];
    const spy = (name: string) =>
      vi.fn(function (this: unknown) {
        calls.push(name);
      });
    vi.stubGlobal("fetch", spy("fetch"));
    vi.spyOn(XMLHttpRequest.prototype, "open").mockImplementation(() => void calls.push("xhr"));
    vi.stubGlobal("WebSocket", spy("WebSocket"));
    vi.stubGlobal("EventSource", spy("EventSource"));
    vi.stubGlobal("RTCPeerConnection", spy("RTCPeerConnection"));
    vi.stubGlobal("Worker", spy("Worker"));
    vi.stubGlobal("SharedWorker", spy("SharedWorker"));
    Object.defineProperty(navigator, "sendBeacon", { value: spy("sendBeacon"), configurable: true });
    Object.defineProperty(navigator, "serviceWorker", { value: { register: spy("serviceWorker.register") }, configurable: true });
    const rpc = vi.fn(() => coreAnswer());
    const host = await load({ "genui.activeSet": rpc });
    host.admit(coreAnswer());
    const slot = host.fence("root = CoreCa", "streaming");
    for (let end = 14; end <= CARD.length; end += 7) slot.update(CARD.slice(0, end), "streaming");
    slot.update(CARD, "closed");
    await flush();
    expect(text(slot)).toContain("Second line");
    expect(calls).toEqual([]);
    expect(rpc).not.toHaveBeenCalled();
  });
});

describe("a block genui_prepare wrote", () => {
  /** The block `genui_prepare` answers for `outcome`, as the server writes it. */
  const prepared = (outcome: PrepareOutcome) => {
    const context = agentContextOf(serverView(withBuiltins(), DEFAULT_LIBRARIES).source, []);
    const { text, refused } = prepareAnswer(context, poolOf(context), outcome);
    expect(refused).toBe(false);
    return text.slice(text.indexOf("\nroot = ") + 1);
  };
  const run = () => {
    const result = readTestReport(JSON.stringify(TESTS_FIXTURE));
    if (!result.ok) throw new Error(result.reason);
    return result.run;
  };

  /** Every way a page can make a request, recorded. */
  function blockRequests(): string[] {
    const calls: string[] = [];
    const spy = (name: string) =>
      vi.fn(function (this: unknown) {
        calls.push(name);
      });
    vi.stubGlobal("fetch", spy("fetch"));
    vi.spyOn(XMLHttpRequest.prototype, "open").mockImplementation(() => void calls.push("xhr"));
    vi.stubGlobal("WebSocket", spy("WebSocket"));
    vi.stubGlobal("EventSource", spy("EventSource"));
    vi.stubGlobal("RTCPeerConnection", spy("RTCPeerConnection"));
    vi.stubGlobal("Worker", spy("Worker"));
    vi.stubGlobal("SharedWorker", spy("SharedWorker"));
    Object.defineProperty(navigator, "sendBeacon", { value: spy("sendBeacon"), configurable: true });
    Object.defineProperty(navigator, "serviceWorker", { value: { register: spy("serviceWorker.register") }, configurable: true });
    return calls;
  }

  it("renders the run's rows from the block alone, with no request of any kind", async () => {
    const block = prepared({ kind: "run", run: run(), source: { root: "thread storage", path: "reports/vitest.json" }, paths: { rootPath: "/work/acme", reportDir: "/work/acme" } });
    const calls = blockRequests();
    const rpc = vi.fn(() => coreAnswer());
    const host = await load({ "genui.activeSet": rpc });
    host.admit(coreAnswer());
    const slot = host.fence(block);
    await flush();
    const table = slot.container.querySelector("table")!;
    expect(table).not.toBeNull();
    expect([...table.querySelectorAll("thead th")].map((th) => th.textContent)).toEqual(["Status", "Test", "Where", "Message"]);
    const rows = [...table.querySelectorAll("tbody tr")];
    expect(rows).toHaveLength(38);
    expect([...rows[0]!.querySelectorAll("td, th")].map((cell) => cell.textContent)).toEqual([
      "failed",
      "invoice › applies a credit note to the right lines",
      "src/invoice.test.ts:33",
      "AssertionError: expected 120.5 to equal 118",
    ]);
    expect(table.querySelector("caption")!.textContent).toBe("Showing 38 of 38, failures first.");
    expect(text(slot)).toContain("4 failed, 32 passed, 2 skipped of 38, in 325 ms.");
    expect(text(slot)).toContain("Source: thread storage reports/vitest.json");
    expect(text(slot)).toContain('names "reverse charge" on the line, not C:\\notes');
    expect(original(slot)).toBeNull();
    expect(calls).toEqual([]);
    expect(rpc).not.toHaveBeenCalled();
  });

  it("renders the reason a report is not shown, and its Source, with no request of any kind", async () => {
    const block = prepared({ kind: "reason", reason: "outside-root", source: { root: null, path: "../secret.json" } });
    const calls = blockRequests();
    const rpc = vi.fn(() => coreAnswer());
    const host = await load({ "genui.activeSet": rpc });
    host.admit(coreAnswer());
    const slot = host.fence(block);
    await flush();
    expect(text(slot)).toContain("The report isn't shown: this path is outside the thread's storage and workspace.");
    expect(text(slot)).toContain("Source: ../secret.json");
    expect(original(slot)).toBeNull();
    expect(calls).toEqual([]);
    expect(rpc).not.toHaveBeenCalled();
  });
});
