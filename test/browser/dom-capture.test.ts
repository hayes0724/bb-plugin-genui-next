// @vitest-environment jsdom
// The DOM capture probe over a stub page: each region loads the page afresh, a reached root is returned
// whole with the <html> attributes, and a region it can't reach is still recorded, found: false, with
// a failure naming why. The pages here carry no BB markup: the capture itself is what reads BB's DOM.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computedOf, type ComputedProp } from "./bb-page.ts";
import { loadProbe, runInPage } from "./probe-harness.ts";

const BASE = "http://bb.test";
const probe = loadProbe("dom-capture");

function stubPage(pages: Record<string, string>) {
  const calls: string[] = [];
  let url = "about:blank";
  const fail = (what: string) => Promise.reject(new Error(`Waiting for ${what} failed: timeout`));
  const page = {
    goto: async (to: string) => {
      calls.push(`goto ${to}`);
      url = to;
      document.body.innerHTML = pages[new URL(to).pathname] ?? "";
    },
    url: () => url,
    viewport: () => ({ width: 1400, height: 900 }),
    waitForSelector: async (css: string) => document.querySelector(css) ?? fail(css),
    waitForFunction: async (fn: (...args: unknown[]) => unknown, _options: unknown, ...args: unknown[]) => (runInPage(fn, ...args) ? true : fail("a function")),
    click: async (css: string) => {
      calls.push(`click ${css}`);
      if (document.querySelector(css) === null) throw new Error(`No element found for selector: ${css}`);
    },
    $: async () => null,
    $$: async () => [],
    $$eval: async () => [],
    evaluate: async (fn: (...args: unknown[]) => unknown, ...args: unknown[]) => runInPage(fn, ...args),
    evaluateHandle: async () => ({ asElement: () => null }),
    keyboard: { type: async (text: string) => void calls.push(`type ${text}`), press: async (key: string) => void calls.push(`press ${key}`) },
    mouse: { move: async () => {}, down: async () => {}, up: async () => {} },
  };
  return { calls, browser: { getPage: async () => page } };
}

// jsdom has no cascade: a stub getComputedStyle gives each element its data-want values, the inherited
// ones from its parent and the rest initial, as a browser's cascade would.
const PROPS: ComputedProp[] = ["font-family", "color", "background-color", "opacity", "padding", "gap"];
const ROOT_STYLE: Record<string, string> = { "font-family": '"Inter", system-ui, sans-serif', color: "rgb(0, 0, 0)" };
const INITIAL: Record<string, string> = { "background-color": "rgba(0, 0, 0, 0)", opacity: "1", padding: "0px", gap: "normal" };
const want = (el: Element | null, prop: string): string => {
  if (el === null) return ROOT_STYLE[prop];
  const own = JSON.parse(el.getAttribute("data-want") ?? "{}")[prop];
  if (own !== undefined) return own;
  return prop === "font-family" || prop === "color" ? want(el.parentElement, prop) : INITIAL[prop];
};
beforeEach(() => {
  vi.spyOn(window, "getComputedStyle").mockImplementation((el: Element) => ({ getPropertyValue: (prop: string) => want(el, prop) }) as CSSStyleDeclaration);
});

const run = async (pages: Record<string, string>, params: Record<string, unknown>) => {
  const stub = stubPage(pages);
  return { ...JSON.parse(await probe(stub.browser, BASE, { timeoutMs: 50, ...params })), calls: stub.calls };
};

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = "";
  document.documentElement.removeAttribute("class");
});

describe("dom-capture", () => {
  it("D1: a reached region comes back whole, with the <html> attributes, the URL and the viewport", async () => {
    document.documentElement.setAttribute("class", "dark");
    const out = await run({ "/settings/plugins/genui-next": "<main><h1>GenUI Next</h1></main>" }, { path: "/settings/plugins/genui-next", regions: ["settings.view"] });
    expect(out.pass).toBe(true);
    expect(out.captures).toEqual([
      {
        region: "settings.view",
        root: { css: "main" },
        state: "genui-next's settings page inside BB's settings",
        found: true,
        html: '<main data-computed="{&quot;font-family&quot;:&quot;Inter&quot;,&quot;color&quot;:&quot;rgb(0, 0, 0)&quot;}"><h1>GenUI Next</h1></main>',
        htmlAttributes: { class: "dark" },
        url: `${BASE}/settings/plugins/genui-next`,
        viewport: { width: 1400, height: 900 },
      },
    ]);
  });

  it("D2: a region it doesn't know, or whose root never shows, fails by name and is still recorded, found: false", async () => {
    const out = await run({ "/t": "<p>nothing of BB's here</p>" }, { path: "/t", regions: ["nowhere", "settings.view"] });
    expect(out.pass).toBe(false);
    expect(out.failures.map((f: { check: string }) => f.check)).toEqual(["nowhere is a region the capture knows", "settings.view: its state"]);
    expect(out.captures).toMatchObject([{ region: "settings.view", found: false, html: null, url: `${BASE}/t` }]);
  });

  it("D3: a state that can't be made fails naming it, and what a person would undo is undone all the same", async () => {
    const out = await run({ "/t": "<main></main>" }, { path: "/t", regions: ["composer.text", "send.menu"] });
    expect(out.failures).toMatchObject([
      { check: "composer.text: its state", expected: "the message box holding a draft" },
      { check: "send.menu: its state", expected: "the message box's send menu open" },
    ]);
    expect(out.captures.map((c: { found: boolean }) => c.found)).toEqual([false, false]);
    expect(out.calls.at(-1)).toBe("press Escape");
  });

  it("D5: the computed styles the probes read come back through computedOf for every element, and the page is not written to", async () => {
    const markup =
      '<main data-want=\'{"gap":"8px","background-color":"rgb(1, 2, 3)"}\'>' +
      '<section data-want=\'{"font-family":"gnx-font-0123456789abcdef, Inter","padding":"4px 8px"}\'><p data-want=\'{"color":"rgb(9, 9, 9)","opacity":"0.5"}\'>a</p><svg><g></g></svg></section>' +
      "<p>b</p></main>";
    const out = await run({ "/s": markup }, { path: "/s", regions: ["settings.view"] });
    expect(document.querySelector("[data-computed]")).toBeNull();
    const captured = new DOMParser().parseFromString(out.captures[0].html, "text/html").body.firstElementChild!;
    const live = [document.querySelector("main")!, ...document.querySelectorAll("main *")];
    const back = [captured, ...captured.querySelectorAll("*")];
    expect(back).toHaveLength(live.length);
    const first = (family: string) => family.split(",")[0].trim().replace(/^"|"$/g, "");
    for (const [at, el] of live.entries()) {
      for (const prop of PROPS) {
        const expected = prop === "font-family" ? first(want(el, prop)) : want(el, prop);
        expect(computedOf(back[at], prop), `<${el.localName}> #${at} ${prop}`).toBe(expected);
      }
    }
    // Only what the cascade doesn't imply is written.
    expect(back.filter((el) => el.hasAttribute("data-computed")).map((el) => el.localName)).toEqual(["main", "section", "p"]);
  });

  it("D4: every region loads the page afresh, so one region's state never leaks into the next", async () => {
    const out = await run({ "/s": "<main></main>" }, { path: "/s", regions: ["settings.view", "settings.view"] });
    expect(out.calls.filter((call: string) => call.startsWith("goto"))).toEqual([`goto ${BASE}/s`, `goto ${BASE}/s`]);
    expect(out.captures).toHaveLength(2);
  });
});
