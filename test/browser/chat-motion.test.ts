// @vitest-environment jsdom
// The chat-motion probe's running phase on BB 0.51's captured running turn (chat restyle on): which
// step it reads as running. The capture is a summary, "Running 2 commands", whose own header shines,
// open over a finished step and the running one; the running step is the one whose own row is no
// summary. jsdom has no cascade or layout, so getComputedStyle reads the capture (computedOf).
import { afterEach, beforeEach, expect, it } from "vitest";
import { bbPage, COMPUTED, computedOf } from "./bb-page";
import { loadProbe, onFakeClock, runInPage } from "./probe-harness";

const BASE = "http://bb.test";
const PATH = "/projects/p/threads/thr_t1";

const kebab = (name: string) => name.replace(/^webkit/, "-webkit").replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
/** A computed style as the capture has it; what the capture does not record is jsdom's. */
function captured(real: typeof window.getComputedStyle) {
  return ((element: Element, pseudo?: string | null) => {
    const before = pseudo === "::before" ? "::before" : undefined;
    const jsdom = real(element, pseudo);
    const read = (name: string) => {
      const rule = COMPUTED[name];
      if (rule !== undefined && (rule.only === undefined || rule.only === before)) return computedOf(element, name, before);
      return jsdom.getPropertyValue(name);
    };
    return new Proxy({ getPropertyValue: read }, { get: (target, prop) => (prop === "getPropertyValue" ? read : typeof prop === "string" ? read(kebab(prop)) : undefined) });
  }) as unknown as typeof window.getComputedStyle;
}

/** The page: goto loads the capture; waits resolve at once when their condition holds, else time out. */
function stubBrowser() {
  const fail = () => Promise.reject(new Error("timed out"));
  const page = {
    goto: async () => void bbPage("timeline.running.chat-on"),
    waitForSelector: async (selector: string) => (document.querySelector(selector) ?? fail()),
    waitForFunction: async (fn: (arg: unknown) => unknown, _options: unknown, arg: unknown) => (runInPage(fn, arg) ? true : fail()),
    evaluate: async (fn: (...args: unknown[]) => unknown, ...args: unknown[]) => runInPage(fn, ...args),
    emulateMediaFeatures: async () => {},
  };
  return { getPage: async () => page };
}

const real = window.getComputedStyle.bind(window);
beforeEach(() => {
  window.getComputedStyle = captured(real);
  window.matchMedia = ((query: string) => ({ matches: false, media: query })) as unknown as typeof window.matchMedia;
});
afterEach(() => {
  window.getComputedStyle = real;
  delete (window as { matchMedia?: unknown }).matchMedia;
  document.body.innerHTML = "";
});

type Parts = { rowWork: string; stepTag: string; holderText: string; icon: { name: string; display: string }; loader: { animationName: string }; verb: { text: string } };
const running = async () =>
  JSON.parse(await onFakeClock(() => loadProbe("chat-motion", { replace: [] })(stubBrowser(), BASE, { phase: "running", path: PATH, timeoutMs: 200 }))) as {
    pass: boolean;
    failures: { check: string }[];
    parts: Parts | null;
  };

it("reads the running step's own header, not the summary that shines over it", async () => {
  const result = await running();
  expect(result.failures.map((failure) => failure.check)).toEqual([]);
  expect(result.parts).toMatchObject({
    rowWork: "command",
    stepTag: "BUTTON",
    holderText: expect.stringContaining("npm run build"),
    icon: { name: "Terminal", display: "none" },
    verb: { text: "Running" },
  });
  expect(result.parts!.loader.animationName).toMatch(/^gnx-chat-px-a\b/);
});
