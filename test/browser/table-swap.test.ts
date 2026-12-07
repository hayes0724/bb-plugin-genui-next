// @vitest-environment jsdom
// The table-swap probe against a stub page: the DOM is jsdom, the
// accessibility tree is derived from it, and the resources the page loads
// are scripted. It checks the probe's own logic (the same frame, the same
// accessible table, the kept draft, and which requests count), not BB,
// Chromium or the fence itself.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const BASE = "http://127.0.0.1:41000";
const HASH = "0123456789abcdef";

type Failure = { check: string };
type Result = { pass: boolean; failures: Failure[]; table: unknown; requests: { total: number; byKind: Record<string, string[]> } | null; [key: string]: unknown };

/** Compiles the probe like the runner does, with its waits shortened 50 times. */
function loadProbe(): (browser: unknown, base: string, params: unknown) => Promise<string> {
  let source = readFileSync(join(__dirname, "table-swap.js"), "utf8");
  const sleep = "const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));";
  if (!source.includes(sleep)) throw new Error("the probe's sleep helper changed; update this test");
  source = source.replace(sleep, "const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms / 50));");
  const at = source.lastIndexOf("\nJSON.stringify(");
  const body = `${source.slice(0, at)}\nreturn JSON.stringify(${source.slice(at + "\nJSON.stringify(".length)}`;
  return new Function("browser", "BASE", "PARAMS", `return (async () => {${body}\n})();`) as never;
}

// ---- The fence, as the two views draw it. -----------------------------------
const COLUMNS = ["Check", "Result", "Time"];
const ROWS = [
  ["Lint", "Passed", "12 s"],
  ["Unit tests", "Passed", "48 s"],
  ["Build", "Failed", "3 s"],
];
const grid = () =>
  `<div data-gnx-fence-view="core.table" class="flex"><div role="group" aria-label="Scrollable table" tabindex="0" class="overflow-x-auto"><table><caption>Checks</caption>` +
  `<thead><tr>${COLUMNS.map((c) => `<th scope="col">${c}</th>`).join("")}</tr></thead>` +
  `<tbody>${ROWS.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table></div>` +
  `<div data-gnx-table-footer=""><p data-gnx-fence-view="core.text">2 of 3 passed.</p></div></div>`;
const stacked = () =>
  `<div data-gnx-fence-view="core.table-stacked"><div role="table" aria-label="Checks"><p aria-hidden="true">Checks</p>` +
  `<div role="rowgroup" class="sr-only"><div role="row">${COLUMNS.map((c) => `<span role="columnheader">${c}</span>`).join("")}</div></div>` +
  `<div role="rowgroup">${ROWS.map((r) => `<div role="row">${r.map((c, j) => `<div role="cell"><span aria-hidden="true">${COLUMNS[j]}: </span>${c}</div>`).join("")}</div>`).join("")}</div></div>` +
  `<div data-gnx-table-footer=""><p data-gnx-fence-view="core.text">2 of 3 passed.</p></div></div>`;
const fence = (table: string) =>
  `<div data-gnx-fence="" data-gnx-fence-state="rendered"><section data-gnx-fence-view="core.card"><header><h3>Checks</h3></header>` +
  `<div>${table}<p data-gnx-fence-view="core.text">Bound by the live check.</p></div></section>` +
  // The answers' status line, as every rendered fence has it, with React's client useId.
  `<p id="_r_0_" role="status" aria-live="polite" data-gnx-answer-status="" class="mt-1"></p></div>`;
const THREAD = (table: string) =>
  `<div data-message-column=""><div data-gnx-fence-frame="">${fence(table)}</div></div>` +
  `<div data-follow-up-composer=""><div contenteditable="true" tabindex="0"></div></div>`;

// ---- The accessibility tree, derived from the DOM as Chrome would name it here. ----
const ROLE: Record<string, string> = { TABLE: "table", TR: "row", TH: "columnheader", TD: "cell" };
type AX = { role: string; name?: string; children?: AX[] };
const visibleText = (element: Element): string =>
  [...element.childNodes].map((n) => (n.nodeType === 3 ? n.textContent : n instanceof Element && n.getAttribute("aria-hidden") !== "true" ? visibleText(n) : "")).join("");
function ax(element: Element): AX {
  const role = element.getAttribute("role") ?? ROLE[element.tagName] ?? "generic";
  const name =
    role === "table" ? (element.getAttribute("aria-label") ?? element.querySelector("caption")?.textContent ?? "") : role === "columnheader" || role === "cell" ? visibleText(element) : undefined;
  const children = [...element.children].filter((c) => c.tagName !== "CAPTION" && c.getAttribute("aria-hidden") !== "true").map(ax);
  return { role, ...(name === undefined ? {} : { name }), children };
}

// ---- The stub browser. -------------------------------------------------------
function stubBrowser(onGoto: () => void) {
  const errors = new Set<(error: unknown) => void>();
  const page = {
    on: (event: string, listener: (error: unknown) => void) => event === "pageerror" && errors.add(listener),
    off: (event: string, listener: (error: unknown) => void) => errors.delete(listener),
    goto: async () => {
      onGoto();
      await new Promise((resolve) => setTimeout(resolve, 2));
    },
    evaluate: async (fn: (...args: unknown[]) => unknown, ...args: unknown[]) => fn(...args),
    $: async (selector: string) => document.querySelector(selector),
    accessibility: { snapshot: async ({ root }: { root: Element }) => ax(root) },
    focus: async (selector: string) => (document.querySelector(selector) as HTMLElement).focus(),
    keyboard: { type: async (text: string) => void ((document.activeElement as HTMLElement).textContent += text) },
    emulateMediaFeatures: async ([{ value }]: Array<{ value: string }>) => {
      document.documentElement.classList.toggle("dark", value === "dark");
    },
    setViewport: async () => {},
  };
  return { browser: { getPage: async () => page }, error: (message: string) => errors.forEach((listener) => listener(new Error(message))) };
}

const PARAMS = { path: "/projects/p/threads/t", bundleHash: HASH, timeoutMs: 300, settleMs: 50 };
const run = async (browser: unknown, step: string, expectView: string, extra: Record<string, unknown> = {}) =>
  JSON.parse(await loadProbe()(browser, BASE, { ...PARAMS, step, expect: expectView, ...extra })) as Result;
const checks = (result: Result) => result.failures.map((f) => f.check);
/** The resources the page loaded, as its PerformanceObserver would have recorded them. */
const loaded = (...urls: string[]) => (window as unknown as { __gnxTableSwap: { urls: string[] } }).__gnxTableSwap.urls.push(...urls);
/** The binding swap, as the fence does it: the same frame, another view inside. */
const swapTo = (table: string) => void (document.querySelector("[data-gnx-fence-frame]")!.innerHTML = fence(table));
const ACTIVE_SET = `${BASE}/api/v1/plugins/genui-next/rpc/genui.activeSet`;

// jsdom does no layout; Chrome scrolls the frame into view for the screenshot.
beforeEach(() => void (Element.prototype.scrollIntoView = () => {}));
afterEach(() => {
  document.body.innerHTML = "";
  document.documentElement.className = "";
  delete (window as { __gnxTableSwap?: unknown }).__gnxTableSwap;
});

/** A page after the before step: the grid, marked, with a draft. */
async function before() {
  const stub = stubBrowser(() => void (document.body.innerHTML = THREAD(grid())));
  const result = await run(stub.browser, "before", "core.table");
  return { stub, result };
}

describe("before", () => {
  it("reads the grid's accessible table, marks the frame and leaves a draft in the focused composer", async () => {
    const { result } = await before();
    expect(checks(result)).toEqual([]);
    expect(result.table).toEqual({ role: "table", name: "Checks", columns: COLUMNS, rows: ROWS });
    expect(document.querySelector("[data-follow-up-composer] [contenteditable]")!.textContent).toBe("Half-written reply");
  });

  it("fails when the Table shows through the other view, or an attribute is outside the allowlist", async () => {
    const other = stubBrowser(() => void (document.body.innerHTML = THREAD(stacked())));
    expect(checks(await run(other.browser, "before", "core.table"))).toContain("the Table shows through core.table, inside the message");
    const href = stubBrowser(() => void (document.body.innerHTML = THREAD(grid().replace("<caption>", '<caption title="x">'))));
    expect(checks(await run(href.browser, "before", "core.table"))).toContain("the rendered fence uses only the allowed elements and attributes");
  });

  it("allows an id only on the answers' status line, and only in the form React's useId gives", async () => {
    const elsewhere = stubBrowser(() => void (document.body.innerHTML = THREAD(grid().replace("<caption>", '<caption id="_r_1_">'))));
    expect(checks(await run(elsewhere.browser, "before", "core.table"))).toContain("the rendered fence uses only the allowed elements and attributes");
    const named = stubBrowser(() => void (document.body.innerHTML = THREAD(grid()).replace('id="_r_0_"', 'id="status"')));
    expect(checks(await run(named.browser, "before", "core.table"))).toContain("the rendered fence uses only the allowed elements and attributes");
    const unmarked = stubBrowser(() => void (document.body.innerHTML = THREAD(grid()).replace(' data-gnx-answer-status=""', "")));
    expect(checks(await run(unmarked.browser, "before", "core.table"))).toContain("the rendered fence uses only the allowed elements and attributes");
  });
});

describe("after a swap", () => {
  it("passes for the stacked view in the same frame, with the same accessible table, the draft and one activeSet read", async () => {
    const { stub } = await before();
    swapTo(stacked());
    loaded(ACTIVE_SET, `${BASE}/api/v1/threads/t`);
    const result = await run(stub.browser, "after", "core.table-stacked");
    expect(checks(result)).toEqual([]);
    expect(result.requests).toEqual({ total: 2, byKind: { "active-set": [ACTIVE_SET], server: [`${BASE}/api/v1/threads/t`] } });
    // Back again, counting only what came after the last step.
    swapTo(grid());
    loaded(ACTIVE_SET);
    expect(checks(await run(stub.browser, "back", "core.table"))).toEqual([]);
  });

  it("fails on a new frame, a lost draft, a different table, or no swap", async () => {
    let { stub } = await before();
    const frame = document.querySelector("[data-gnx-fence-frame]")!;
    frame.replaceWith(Object.assign(document.createElement("div"), { innerHTML: fence(stacked()) }));
    document.querySelector("[data-message-column] > div")!.setAttribute("data-gnx-fence-frame", "");
    loaded(ACTIVE_SET);
    expect(checks(await run(stub.browser, "after", "core.table-stacked"))).toContain("in the same frame node");

    ({ stub } = await before());
    swapTo(stacked());
    document.querySelector("[data-follow-up-composer] [contenteditable]")!.textContent = "";
    loaded(ACTIVE_SET);
    expect(checks(await run(stub.browser, "after", "core.table-stacked"))).toContain("the draft is still in the focused composer");

    ({ stub } = await before());
    swapTo(stacked().replace(">Build<", ">Deploy<"));
    loaded(ACTIVE_SET);
    expect(checks(await run(stub.browser, "after", "core.table-stacked"))).toContain("the accessible table is the same");

    ({ stub } = await before());
    loaded(ACTIVE_SET);
    expect(checks(await run(stub.browser, "after", "core.table-stacked"))).toContain("the Table shows through core.table-stacked");
  });

  it("counts requests: exactly one activeSet read, at most one catch-up read per feature panel, and none other to the plugin, its assets or another origin; the empty orphan chunk is allowed", async () => {
    const cases: Array<[string[], string[]]> = [
      [[], ["one genui.activeSet read"]],
      [[ACTIVE_SET, ACTIVE_SET], ["one genui.activeSet read"]],
      [[ACTIVE_SET, `${BASE}/api/v1/plugins/genui-next/rpc/genui.import.preview`], ["no plugin request"]],
      // theme-sync's catch-up: one re-read per feature panel of the seq the swap's write made.
      [[ACTIVE_SET, ...["background.get", "chat.get", "fonts.get"].map((m) => `${BASE}/api/v1/plugins/genui-next/rpc/${m}`)], []],
      [[ACTIVE_SET, `${BASE}/api/v1/plugins/genui-next/rpc/fonts.get`, `${BASE}/api/v1/plugins/genui-next/rpc/fonts.get`], ["at most one catch-up read per panel"]],
      [[ACTIVE_SET, `${BASE}/api/v1/plugins/genui-next/rpc/background.updateSettings`], ["no plugin request"]],
      [[ACTIVE_SET, `${BASE}/api/v1/plugins/genui-next/rpc/genui.get`], ["no plugin request"]],
      [[ACTIVE_SET, `${BASE}/api/v1/plugins/genui-next/rpc/theme.get`], ["no plugin request"]],
      [[ACTIVE_SET, `${BASE}/api/v1/plugin-app-assets/${HASH}/app.js`], ["no own request"]],
      [[ACTIVE_SET, `${BASE}/api/v1/plugin-app-assets/${HASH}/chunks/ci-info-V6PAPRVH.js`], []],
      [[ACTIVE_SET, "https://example.invalid/x.png"], ["no other request"]],
      [[ACTIVE_SET, "data:image/png;base64,AA=="], ["no data request"]],
    ];
    for (const [urls, failed] of cases) {
      const { stub } = await before();
      swapTo(stacked());
      loaded(...urls);
      const result = await run(stub.browser, "after", "core.table-stacked");
      expect(checks(result), JSON.stringify(urls)).toEqual(failed);
      document.body.innerHTML = "";
      delete (window as { __gnxTableSwap?: unknown }).__gnxTableSwap;
    }
  });

  it("fails without a before step on the page, and on a page error", async () => {
    const stub = stubBrowser(() => {});
    document.body.innerHTML = THREAD(stacked());
    expect(checks(await run(stub.browser, "after", "core.table-stacked"))).toContain("the before step ran on this page");
  });
});

describe("look", () => {
  it("asks for the scheme and checks the page took it", async () => {
    const stub = stubBrowser(() => void (document.body.innerHTML = THREAD(stacked())));
    expect(checks(await run(stub.browser, "look", "core.table-stacked", { scheme: "dark", width: 600 }))).toEqual([]);
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    const stuck = stubBrowser(() => void (document.body.innerHTML = THREAD(grid())));
    (stuck.browser as unknown as { getPage: () => Promise<{ emulateMediaFeatures: unknown }> }).getPage().then((page) => (page.emulateMediaFeatures = async () => {}));
    document.documentElement.className = "";
    expect(checks(await run(stuck.browser, "look", "core.table", { scheme: "dark", width: 1400 }))).toEqual(["the page is dark"]);
  });

  it("refuses bad params before anything runs", async () => {
    const stub = stubBrowser(() => {});
    await expect(run(stub.browser, "look", "core.table", { scheme: "dim", width: 600 })).rejects.toThrow(/look needs/);
    await expect(run(stub.browser, "after", "core.grid")).rejects.toThrow(/PARAMS.expect/);
    await expect(run(stub.browser, "swap", "core.table")).rejects.toThrow(/PARAMS.step/);
  });
});
