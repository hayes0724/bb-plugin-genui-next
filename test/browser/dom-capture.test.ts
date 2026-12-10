// @vitest-environment jsdom
// The DOM capture probe over a stub page: each region loads the page afresh, a reached root is returned
// whole with the <html> attributes, and a region it can't reach is still recorded, found: false, with
// a failure naming why. The pages here carry no BB markup: the capture itself is what reads BB's DOM.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COMPUTED, computedOf } from "./bb-page.ts";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProbe, runInPage } from "./probe-harness.ts";

const BASE = "http://bb.test";
const BB = new Function(`${readFileSync(join(dirname(fileURLToPath(import.meta.url)), "bb-dom.js"), "utf8")}\nreturn BB;`)() as Record<string, { css: string }>;
const probe = loadProbe("dom-capture");

/**
 * A stub page. `lenient` stands in for BB's own page, which these tests don't build: every wait and
 * click succeeds, and each step is recorded, so the steps a state takes can be checked in order.
 */
function stubPage(pages: Record<string, string>, lenient = false) {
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
    waitForSelector: async (css: string) => (lenient ? true : (document.querySelector(css) ?? fail(css))),
    waitForFunction: async (fn: (...args: unknown[]) => unknown, _options: unknown, ...args: unknown[]) => (lenient || runInPage(fn, ...args) ? true : fail("a function")),
    click: async (css: string) => {
      calls.push(`click ${css}`);
      if (!lenient && document.querySelector(css) === null) throw new Error(`No element found for selector: ${css}`);
    },
    $: async (css: string) => {
      calls.push(`$ ${css}`);
      return lenient ? { boundingBox: async () => ({ x: 10, y: 20, width: 200, height: 16 }) } : null;
    },
    $$: async () => [],
    $$eval: async () => [],
    evaluate: async (fn: (...args: unknown[]) => unknown, ...args: unknown[]) => runInPage(fn, ...args),
    evaluateHandle: async () => ({ asElement: () => null }),
    keyboard: {
      type: async (text: string) => void calls.push(`type ${text}`),
      press: async (key: string) => void calls.push(`press ${key}`),
      down: async (key: string) => void calls.push(`down ${key}`),
      up: async (key: string) => void calls.push(`up ${key}`),
    },
    mouse: { move: async () => {}, down: async () => void calls.push("mouse down"), up: async () => void calls.push("mouse up") },
  };
  return { calls, browser: { getPage: async () => page } };
}

// jsdom has no cascade: a stub getComputedStyle gives each element its data-want values (its ::before
// its data-want-before), the inherited ones from its parent and the rest initial, as a browser would.
const ROOT_STYLE: Record<string, string> = { "font-family": '"Inter", system-ui, sans-serif', "font-size": "16px", color: "rgb(0, 0, 0)", "accent-color": "auto", "--canvas": "#fff" };
const want = (el: Element | null, prop: string, pseudo?: string): string => {
  if (el === null) return ROOT_STYLE[prop] ?? "";
  const rule = COMPUTED[prop];
  if (pseudo === "::before") {
    const own = JSON.parse(el.getAttribute("data-want-before") ?? "{}")[prop];
    if (own !== undefined) return own;
    if (prop === "content") return el.hasAttribute("data-want-before") ? "normal" : "none";
    if (rule.inherited) return want(el, prop);
    return rule.initial === "currentcolor" ? want(el, "color", pseudo) : rule.initial!;
  }
  const own = JSON.parse(el.getAttribute("data-want") ?? "{}")[prop];
  if (own !== undefined) return own;
  if (rule.inherited) return want(el.parentElement, prop);
  return rule.initial === "currentcolor" ? want(el, "color") : rule.initial!;
};
const first = (family: string) => family.split(",")[0].trim().replace(/^"|"$/g, "");
const HTML_COMPUTED = Object.fromEntries(
  Object.entries(COMPUTED)
    .filter(([, rule]) => rule.inherited)
    .map(([prop]) => [prop, prop === "font-family" ? first(want(null, prop)) : want(null, prop)]),
);
beforeEach(() => {
  vi.spyOn(window, "getComputedStyle").mockImplementation((el: Element, pseudo?: string | null) => ({ getPropertyValue: (prop: string) => want(el, prop, pseudo ?? undefined) }) as CSSStyleDeclaration);
});

const run = async (pages: Record<string, string>, params: Record<string, unknown>, lenient = false) => {
  const stub = stubPage(pages, lenient);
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
        html: "<main><h1>GenUI Next</h1></main>",
        htmlAttributes: { class: "dark" },
        htmlComputed: HTML_COMPUTED,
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

  it("D5: the computed styles the probes read, and a ::before's with content, come back through computedOf for every element; the page is not written to", async () => {
    const markup =
      '<main data-want=\'{"gap":"8px","background-color":"rgb(1, 2, 3)","display":"block"}\'>' +
      '<section data-want=\'{"font-family":"gnx-font-0123456789abcdef, Inter","padding-left":"4px","border-top-color":"rgb(7, 7, 7)"}\'>' +
      '<p data-want=\'{"color":"rgb(9, 9, 9)","opacity":"0.5"}\' data-want-before=\'{"content":"\\"\\"","width":"12px","animation-name":"spin","background-image":"url(x)"}\'>a</p><svg><g></g></svg></section>' +
      "<p>b</p></main>";
    const out = await run({ "/s": markup }, { path: "/s", regions: ["settings.view"] });
    expect(document.querySelector("[data-computed], [data-computed-before]")).toBeNull();
    const doc = new DOMParser().parseFromString(out.captures[0].html, "text/html");
    doc.documentElement.setAttribute("data-computed", JSON.stringify(out.captures[0].htmlComputed));
    const captured = doc.body.firstElementChild!;
    const live = [document.querySelector("main")!, ...document.querySelectorAll("main *")];
    const back = [captured, ...captured.querySelectorAll("*")];
    expect(back).toHaveLength(live.length);
    for (const [at, el] of live.entries()) {
      for (const [prop, rule] of Object.entries(COMPUTED)) {
        const where = `<${el.localName}> #${at} ${prop}`;
        if (rule.only === undefined) expect(computedOf(back[at], prop), where).toBe(prop === "font-family" ? first(want(el, prop)) : want(el, prop));
        expect(computedOf(back[at], prop, "::before"), `${where} ::before`).toBe(prop === "font-family" ? first(want(el, prop, "::before")) : want(el, prop, "::before"));
      }
    }
    // Only what the cascade doesn't imply is written, and a ::before only where it has content.
    expect(back.filter((el) => el.hasAttribute("data-computed")).map((el) => el.localName)).toEqual(["main", "section", "p"]);
    expect(back.filter((el) => el.hasAttribute("data-computed-before")).map((el) => el.localName)).toEqual(["p"]);
    expect(JSON.parse(back[2].getAttribute("data-computed-before")!)).toEqual({ content: '""', width: "12px", "animation-name": "spin", "background-image": "url(x)" });
  });

  it("D4: every region loads the page afresh, so one region's state never leaks into the next", async () => {
    const out = await run({ "/s": "<main></main>" }, { path: "/s", regions: ["settings.view", "settings.view"] });
    expect(out.calls.filter((call: string) => call.startsWith("goto"))).toEqual([`goto ${BASE}/s`, `goto ${BASE}/s`]);
    expect(out.captures).toHaveLength(2);
  });

  it("D6: a draft BB kept from an earlier region is cleared before typing, since the page reload keeps it", async () => {
    const out = await run({}, { path: "/t", regions: ["composer.text", "send.menu"] }, true);
    const typed = out.calls.filter((call: string) => !call.startsWith("goto") && !call.startsWith("$"));
    const clear = [`click ${BB.composerEditor.css}`, "down Control", "press a", "up Control", "press Backspace"];
    expect(typed.slice(0, 6)).toEqual([...clear, "type Fixture draft for the DOM capture."]);
    expect(typed.filter((call: string) => call === "press Backspace")).toHaveLength(2);
  });

  it("D7: the mention menu is opened with text after @ (a bare @ searches nothing), on a cleared draft", async () => {
    const out = await run({}, { path: "/t", regions: ["mention.at", "mention.query"], mention: { query: "Live", title: "Live check leaf parity" } }, true);
    const typed = out.calls.filter((call: string) => call.startsWith("type "));
    expect(typed).toEqual(["type @L", "type @Live"]);
    for (const at of out.calls.flatMap((call: string, i: number) => (call.startsWith("type ") ? [i] : []))) expect(out.calls[at - 1]).toBe("press Backspace");
    // The stub builds no markup, so only the roots fail: every state was made.
    expect(out.failures.map((f: { check: string }) => f.check)).toEqual(["mention.at: its root", "mention.query: its root"]);
  });

  it("D8: the selection is made over an agent reply's prose, which BB tracks, not the person's own message", async () => {
    const out = await run({}, { path: "/t", regions: ["selection.pill"] }, true);
    expect(out.calls).toContain(`$ ${BB.agentProse.css}`);
    expect(out.calls.filter((call: string) => call.startsWith("$ "))).toEqual([`$ ${BB.agentProse.css}`]);
    expect(out.calls.indexOf("mouse down")).toBeLessThan(out.calls.indexOf("mouse up"));
  });

  it("D9: the turn is opened at a folded step inside its running bundle, not at the environment row or a message's menu", async () => {
    const out = await run({}, { path: "/t", regions: ["timeline.running.open"] }, true);
    expect(out.calls.filter((call: string) => call.startsWith("click "))).toEqual([`click ${BB.rowListBundle.css} ${BB.foldedSteps.css}`]);
  });
});
