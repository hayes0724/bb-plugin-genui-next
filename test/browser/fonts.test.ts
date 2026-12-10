// @vitest-environment jsdom
// The fonts probe's terminal phase opening the terminal on BB 0.51's captured thread (terminal.open),
// whose right panel toggles work as BB's do: it must open a shut panel with Show, leave an open one
// open (never clicking Hide, wherever it sits), and wait for the tab and the terminal drawn in it.
// xterm draws on a canvas, so the fonts it set are given; fonts.get is answered with BB's own.
import { afterEach, beforeEach, expect, it } from "vitest";
import { BB, computedOf, remove } from "./bb-page";
import { TERMINAL_TAB, terminalPage } from "./bb-terminal";
import { loadProbe, onFakeClock, runInPage } from "./probe-harness";

const BASE = "http://bb.test";
type Result = { pass: boolean; failures: { check: string }[]; opened?: boolean; terminal?: { token: string; xtermFont: string | null } };

/** BB's own terminal stack as the capture has it, drawn by xterm. */
const bbFont = () => `400 13px ${computedOf(document.documentElement, "--font-terminal")}`;

/** The page: goto loads the captured thread as `draw` sets it up, and xterm draws its canvas. */
function stubBrowser(draw: () => Element | void) {
  let panel: Element | void;
  const page = {
    goto: async () => {
      panel = draw();
      (window as unknown as { __gnxProbeCanvasFonts?: string[] }).__gnxProbeCanvasFonts = [bbFont()];
    },
    evaluate: async (fn: (arg: unknown) => unknown, arg: unknown) => runInPage(fn, arg),
    evaluateOnNewDocument: async () => {},
    setViewport: async () => {},
  };
  return { browser: { getPage: async () => page }, panel: () => panel };
}

const real = { style: window.getComputedStyle.bind(window), fetch: globalThis.fetch };
beforeEach(() => {
  // jsdom has no cascade: <html>'s --font-terminal is the capture's.
  window.getComputedStyle = ((element: Element, pseudo?: string | null) => {
    const jsdom = real.style(element, pseudo);
    return { getPropertyValue: (name: string) => (name === "--font-terminal" ? computedOf(element, name) : jsdom.getPropertyValue(name)) };
  }) as unknown as typeof window.getComputedStyle;
  globalThis.fetch = (async () => ({ json: async () => ({ ok: true, result: { settings: { terminal: null }, roles: { terminal: { kind: "bb" } } } }) })) as never;
});
afterEach(() => {
  window.getComputedStyle = real.style;
  globalThis.fetch = real.fetch;
  delete (window as unknown as { __gnxProbeCanvasFonts?: string[] }).__gnxProbeCanvasFonts;
  for (const name of document.documentElement.getAttributeNames()) document.documentElement.removeAttribute(name);
  document.body.innerHTML = "";
});

const probe = loadProbe("fonts", { replace: [] });
/** The terminal phase's open step, expecting BB's stack, on a fake clock with the probe's waits as written. */
const open = async (browser: unknown, title = TERMINAL_TAB) =>
  JSON.parse(await onFakeClock(() => probe(browser, BASE, { phase: "terminal", step: "open", threadPath: "/projects/p/threads/t", terminalTitle: title, expect: "bb", timeoutMs: 1000 }))) as Result;
const checks = (result: Result) => result.failures.map((failure) => failure.check);

it("opens a shut right panel with Show, then the terminal's tab, and reads what xterm drew", async () => {
  const stub = stubBrowser(() => terminalPage([], { shut: true }));
  const result = await open(stub.browser);
  expect(checks(result)).toEqual([]);
  expect(result.opened).toBe(true);
  expect(stub.panel()!.isConnected).toBe(true);
  expect(result.terminal!.xtermFont).toBe(bbFont());
});

it("clicks the terminal's tab when another tab shows, and waits for the terminal drawn in it", async () => {
  // Another tab showing: the terminal's canvases are out until its tab is clicked.
  const stub = stubBrowser(() => {
    const panel = terminalPage([], { shut: true });
    const canvases = [...panel.querySelectorAll(BB.terminalCanvas!.css)];
    const homes = canvases.map((canvas) => [canvas.parentElement!, canvas.nextSibling] as const);
    for (const canvas of canvases) canvas.remove();
    const tab = [...panel.querySelectorAll(`${BB.panelToolbar!.css} span`)].find((span) => span.textContent!.trim() === TERMINAL_TAB)!.closest("button")!;
    // Put back last first, so each one's next sibling is in place.
    tab.addEventListener("click", () => {
      for (let i = canvases.length - 1; i >= 0; i -= 1) homes[i]![0].insertBefore(canvases[i]!, homes[i]![1]);
    });
    return panel;
  });
  const result = await open(stub.browser);
  expect(checks(result)).toEqual([]);
  expect(result.opened).toBe(true);
});

it("leaves an open panel open: Hide is never clicked, even when it comes first", async () => {
  for (const hideFirst of [false, true]) {
    const stub = stubBrowser(() => terminalPage([], { hideFirst }));
    const result = await open(stub.browser);
    expect(checks(result), `hideFirst ${hideFirst}`).toEqual([]);
    expect(stub.panel()!.isConnected, `hideFirst ${hideFirst}`).toBe(true);
  }
});

it("fails without the terminal's tab, and when the tab has no terminal drawn in it yet", async () => {
  const missing = await open(stubBrowser(() => terminalPage([], { shut: true })).browser, "zsh");
  expect(checks(missing)).toEqual(["the terminal's tab within 1000 ms", "the terminal opened"]);
  const undrawn = await open(stubBrowser(() => terminalPage([remove(BB.terminalCanvas!.css)])).browser);
  expect(checks(undrawn)).toEqual(["the terminal within 1000 ms", "the terminal opened"]);
});
