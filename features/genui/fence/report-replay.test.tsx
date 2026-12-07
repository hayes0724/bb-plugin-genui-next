// @vitest-environment jsdom
//
// One mixed-pack reply, written from the Tests fixture's prepared rows, on
// the fake host: Custom at the root, a handwritten Reports table and Core
// text in its slot, Interactive and Core through the recipes. The answers it
// renders against come from the whole plugin on its own fake host, through
// the production CLI, as JSON over the RPC. The reply goes through a
// compatible revision, disable, removal, a Reports revision, a send while it
// is off, a click racing an answer that turns it off (refused, nothing
// staged), and a restart with a cold reload that reserves the kept height:
// the Button's pick and the draft stay the person's, and the fence makes no
// request.
import { act, fireEvent } from "@testing-library/react";
import type { PluginComposerApi } from "@get-bb/plugin-sdk/app";
import { loadPluginApp, renderSlot, type RenderedSlot } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActiveSetAnswer } from "../active-answer";
import { liftPrepared, majorTwo, mixedReply, reportServer, reportsTwo, revisedSummary, SUMMARY, TABLE, type Prepared, type ReportServer } from "../report-world.fixture";

const message = { id: "m1", threadId: "t1", turnId: null, projectId: "p1" };
type Status = "streaming" | "closed" | "unclosed";

/** The plugin's app on the fake host, with the overlay's composer feed; `answer` is what genui.activeSet returns. */
async function loadApp(answer: () => ActiveSetAnswer) {
  const app = await loadPluginApp(() => import("../../../app"));
  const { activeStore } = await import("../active-store");
  const { fenceMemory } = await import("./fence-memory");
  const sdk = await import("@get-bb/plugin-sdk/app");
  // A later row shares this jsdom: the page's memory is emptied, then disposed, so no flush it left pending lands in that row's storage.
  teardown.push(() => {
    fenceMemory.clearAll();
    fenceMemory.dispose();
  });
  const fenceReg = app.codeFenceRenderers.find((r) => r.id === "openui-fence")!;
  const Sync = app.appOverlays.find((r) => r.id === "genui-sync")!.component;
  const rpc = { "genui.activeSet": () => answer() };
  let handles: readonly PluginComposerApi[] = [];
  function Probe() {
    handles = sdk.useComposers();
    return null;
  }
  return {
    admit: (next: ActiveSetAnswer) => act(() => activeStore.admit(next)),
    /** A click on `el` racing an answer: admitted first, the click in the same batch, before the fence redraws. */
    race: (next: ActiveSetAnswer, el: Element) =>
      act(() => {
        activeStore.admit(next);
        fireEvent.click(el);
      }),
    overlay(text = "") {
      const slot = renderSlot(
        {
          component: () => (
            <>
              <Probe />
              <Sync />
            </>
          ),
        },
        {},
        { rpc: rpc as never, context: { threadId: "t1", projectId: "p1" }, composer: { text } },
      );
      teardown.push(() => slot.lifecycle.unmount());
      return Object.assign(slot, { handle: () => handles[0]! });
    },
    fence(code: string, status: Status = "closed") {
      const slot = renderSlot(fenceReg, { code, status, language: "openui-lang", index: 0, message, Original: () => <pre data-gnx-test-original="">{code}</pre> }, { rpc: rpc as never });
      teardown.push(() => slot.unmount());
      return slot;
    },
  };
}

const flush = () => act(async () => void (await new Promise<void>((resolve) => setTimeout(resolve, 0))));
const click = (el: Element) => act(() => void fireEvent.click(el));
const text = (slot: RenderedSlot) => slot.container.textContent ?? "";
const original = (slot: RenderedSlot) => slot.container.querySelector("[data-gnx-test-original]");
const ask = (slot: RenderedSlot) => slot.container.querySelector<HTMLButtonElement>('[data-gnx-fence-view="interactive.button"]');
const status = (slot: RenderedSlot) => slot.container.querySelector("[data-gnx-answer-status]")?.textContent ?? "";
const metrics = (slot: RenderedSlot) => [...slot.container.querySelectorAll('[data-gnx-fence-view="interactive.metric"]')].map((m) => [...m.children].map((c) => c.textContent));
const tableRows = (slot: RenderedSlot) => [...slot.container.querySelectorAll('[data-gnx-fence-view="core.table"] tbody tr')].map((tr) => [...tr.children].map((td) => td.textContent));

// --- Requests: none from the fence, in any row. --------------------------
let requests: string[] = [];
let teardown: Array<() => void> = [];
const servers: ReportServer[] = [];
beforeEach(() => {
  vi.resetModules();
  localStorage.clear();
  requests = [];
  const spy = (name: string) =>
    vi.fn(function () {
      requests.push(name);
      return Promise.reject(new Error("no requests"));
    });
  vi.stubGlobal("fetch", spy("fetch"));
  vi.spyOn(XMLHttpRequest.prototype, "open").mockImplementation(() => void requests.push("xhr"));
  vi.stubGlobal("WebSocket", spy("WebSocket"));
  vi.stubGlobal("EventSource", spy("EventSource"));
  vi.stubGlobal("Worker", spy("Worker"));
  Object.defineProperty(navigator, "sendBeacon", { value: spy("sendBeacon"), configurable: true });
});
afterEach(async () => {
  for (const fn of teardown.reverse()) fn();
  teardown = [];
  await Promise.all(servers.splice(0).map((s) => s.dispose()));
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** The server with Reports and the summary installed, the reply written from the prepared rows, and the app showing it with the Button picked. */
async function shown() {
  const server = await reportServer();
  servers.push(server);
  await server.install();
  const prepared: Prepared = liftPrepared(await server.prepare());
  const reply = mixedReply(prepared);
  let current = await server.answer();
  const app = await loadApp(() => current);
  const overlay = app.overlay("Looking at the run:");
  app.admit(current);
  const card = app.fence(reply);
  await flush();
  /** Runs a CLI change on the server, then admits the answer it gives, as the overlay would on the signal. */
  const change = async (run: () => Promise<{ exitCode: number; stderr: string }>) => {
    const ran = await run();
    if (ran.exitCode !== 0) throw new Error(ran.stderr);
    current = await server.answer();
    app.admit(current);
    await flush();
  };
  const ANSWER = `Please rerun the ${prepared.counts.failed} failing tests.`;
  return { server, prepared, reply, app, overlay, card, change, ANSWER, current: () => current, draft: () => overlay.inspection.composer.draft.text };
}

describe("the mixed Tests reply, from prepared rows", () => {
  it("draws the counts, every prepared row in order, the caption, the Source and the Button, with no request", async () => {
    const { card, prepared } = await shown();
    expect(original(card)).toBeNull();
    expect(metrics(card)).toEqual([
      ["Failed", "4"],
      ["Passed", "32"],
      ["Skipped", "2"],
    ]);
    expect(tableRows(card)).toEqual(prepared.rows);
    expect(card.container.querySelector('[data-gnx-fence-view="core.table"] caption')?.textContent).toBe(prepared.caption);
    expect(text(card)).toContain("Source: thread storage reports/vitest.json");
    expect(ask(card)?.textContent).toBe("Ask for a rerun");
    expect(requests).toEqual([]);
  });

  it("stages the Button's answer from inside the recipe, after the person's text", async () => {
    const { card, draft, ANSWER } = await shown();
    await click(ask(card)!);
    expect(status(card)).toBe("Added to your message");
    expect(draft()).toBe(`Looking at the run:\n\n${ANSWER}`);
    expect(ask(card)!.getAttribute("aria-pressed")).toBe("true");
    expect(requests).toEqual([]);
  });
});

describe("the reply through catalog changes, with the Button picked", () => {
  it("keeps the pick and the draft through a compatible revision, and draws the revised label", async () => {
    const { server, card, change, draft, ANSWER } = await shown();
    await click(ask(card)!);
    await change(() => server.cliWith("summary-r2.json", revisedSummary(), "component", "save"));
    expect(ask(card)?.textContent).toBe("Ask for a rerun of the failures");
    expect(ask(card)!.getAttribute("aria-pressed")).toBe("true");
    expect(draft()).toBe(`Looking at the run:\n\n${ANSWER}`);
    expect(requests).toEqual([]);
  });

  it("shows Source while the summary is off, keeps the draft, and draws it picked again when it is back", async () => {
    const { server, card, change, draft, ANSWER } = await shown();
    await click(ask(card)!);
    await change(() => server.cli("component", "disable", SUMMARY));
    expect(original(card)).not.toBeNull();
    expect(text(card)).toContain("CustomTestsSummaryV1 is turned off.");
    expect(draft()).toBe(`Looking at the run:\n\n${ANSWER}`);
    await change(() => server.cli("component", "enable", SUMMARY));
    expect(original(card)).toBeNull();
    expect(ask(card)!.getAttribute("aria-pressed")).toBe("true");
    expect(requests).toEqual([]);
  });

  it("shows Source when Interactive goes off with its dependants, and the summary stays off when Interactive is back", async () => {
    const { server, card, change, draft, ANSWER } = await shown();
    await click(ask(card)!);
    await change(() => server.cli("library", "disable", "interactive", "--disable-dependants"));
    expect(original(card)).not.toBeNull();
    expect(text(card)).toContain("CustomTestsSummaryV1 is turned off.");
    await change(() => server.cli("library", "enable", "interactive"));
    expect(original(card)).not.toBeNull();
    await change(() => server.cli("component", "enable", SUMMARY, "reports/test-counts@1"));
    expect(ask(card)!.getAttribute("aria-pressed")).toBe("true");
    expect(draft()).toBe(`Looking at the run:\n\n${ANSWER}`);
  });

  it("stands in for the handwritten Reports table alone when it is off, the summary around it still drawn", async () => {
    const { server, card, change } = await shown();
    await change(() => server.cli("component", "disable", TABLE));
    expect(original(card)).toBeNull();
    expect(card.container.querySelector("[data-gnx-fence-stand-in]")?.textContent).toBe("ReportsTestTableV1 is turned off.");
    expect(metrics(card)).toHaveLength(3);
    expect(ask(card)).not.toBeNull();
    expect(text(card)).toContain("Source: thread storage reports/vitest.json");
  });

  it("shows Source once the summary is removed, never draws the new major in its place, and is picked again once it is saved back", async () => {
    const { server, card, change, draft, ANSWER } = await shown();
    await click(ask(card)!);
    await change(() => server.cliWith("summary-v2.json", majorTwo(), "component", "save"));
    await change(() => server.cli("component", "remove", SUMMARY));
    expect(original(card)).not.toBeNull();
    expect(text(card)).toContain("CustomTestsSummaryV1 is no longer installed.");
    expect(draft()).toBe(`Looking at the run:\n\n${ANSWER}`);
    await change(() => server.cli("component", "save", "packs/tests-summary.json"));
    expect(original(card)).toBeNull();
    expect(ask(card)!.getAttribute("aria-pressed")).toBe("true");
    expect(requests).toEqual([]);
  });

  it("draws the same rows after a compatible Reports revision", async () => {
    const { server, card, change, prepared } = await shown();
    await click(ask(card)!);
    await change(() => server.cliWith("reports-2.json", reportsTwo(), "library", "import"));
    expect(tableRows(card)).toEqual(prepared.rows);
    expect(ask(card)!.getAttribute("aria-pressed")).toBe("true");
  });

  it("folds a send made while the summary is off, and shows it submitted once it is back", async () => {
    const { server, card, change, overlay, ANSWER } = await shown();
    await click(ask(card)!);
    await change(() => server.cli("component", "disable", SUMMARY));
    await act(() => overlay.handle().submit());
    expect(overlay.inspection.composer.submits).toHaveLength(1);
    await change(() => server.cli("component", "enable", SUMMARY));
    expect(ask(card)!.disabled).toBe(true);
    expect(`${status(card)}${card.container.querySelector("[data-gnx-answer-summary]")?.textContent ?? ""}`).toBe(`Submitted answer · ${ANSWER}`);
  });
});

describe("a click racing an answer", () => {
  it("refuses a click that lands after an answer turning the summary off is admitted, before the card redraws: nothing is staged", async () => {
    const { server, app, card, overlay, draft } = await shown();
    const button = ask(card)!;
    const ran = await server.cli("component", "disable", SUMMARY);
    expect(ran.exitCode).toBe(0);
    const off = await server.answer();
    await app.race(off, button);
    await flush();
    expect(draft()).toBe("Looking at the run:");
    expect(overlay.inspection.composer.draft.text).toBe("Looking at the run:");
    expect(text(card)).toContain("CustomTestsSummaryV1 is turned off.");
    expect(ask(card)).toBeNull();
    expect(requests).toEqual([]);
  });
});

// --- Layout, for the kept height: the fence's frame has this content box. -
const FRAME = { width: 640, height: 412 };
/** The frame reports FRAME once observed; anything else a visibly different box. */
class FrameObserver {
  constructor(private readonly callback: ResizeObserverCallback) {}
  observe(target: Element) {
    const box = target.hasAttribute("data-gnx-fence-frame") ? FRAME : { width: FRAME.width - 24, height: FRAME.height + 16 };
    setTimeout(() => this.callback([{ target, contentRect: box } as never], this as never), 0);
  }
  unobserve() {}
  disconnect() {}
}
/** The heights the fence memory keeps for the reply's fence (message m1, its first openui-lang block). */
const keptHeights = () => (JSON.parse(localStorage.getItem("gnx.fence.v1:m1#openui-lang#0") ?? "null") as { heights: [number, number][] } | null)?.heights ?? null;

describe("a restart and a cold reload", () => {
  it("reserves the kept height, then draws the reply picked again from the restarted server's answer, with no request from the fence", async () => {
    vi.stubGlobal("ResizeObserver", FrameObserver);
    // The width the fence reads at mount to pick the kept height: the frame's, as laid out.
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const width = this.hasAttribute("data-gnx-fence-frame") ? FRAME.width : 0;
      return { width, height: 0, x: 0, y: 0, top: 0, left: 0, right: width, bottom: 0, toJSON: () => ({}) } as DOMRect;
    });
    const { server, card, overlay, reply, draft, prepared } = await shown();
    await click(ask(card)!);
    // Settled: the frame's height is recorded (after the settle and the store's flush, about 500 ms; 5 s at most).
    for (const deadline = Date.now() + 5_000; keptHeights() === null && Date.now() < deadline; ) {
      await act(async () => void (await new Promise<void>((resolve) => setTimeout(resolve, 50))));
    }
    expect(keptHeights()).toEqual([[FRAME.width, FRAME.height]]);
    const kept = draft();
    const before = (await server.answer()).catalogRev;

    // A reload: page hide, then a fresh module graph over the same localStorage, BB keeping the draft.
    act(() => void window.dispatchEvent(new Event("pagehide")));
    card.lifecycle.unmount();
    overlay.lifecycle.unmount();
    // The old page is gone: its memory writes nothing more.
    (await import("./fence-memory")).fenceMemory.dispose();
    await server.restart();
    const answer = await server.answer();
    expect(answer.catalogRev).toBe(before);
    vi.resetModules();
    const app = await loadApp(() => answer);
    const again = app.overlay(kept);
    // The fence mounts before the answer arrives: it reserves the kept height and shows nothing it would fetch.
    const restored = app.fence(reply);
    const reserved = restored.container.querySelector<HTMLElement>("[data-gnx-fence-reserved]");
    expect(reserved?.style.height).toBe(`${FRAME.height}px`);
    expect(ask(restored)).toBeNull();
    app.admit(answer);
    await flush();
    expect(tableRows(restored)).toEqual(prepared.rows);
    expect(ask(restored)!.getAttribute("aria-pressed")).toBe("true");
    expect(again.inspection.composer.draft.text).toBe(kept);
    expect(requests).toEqual([]);
  });
});
