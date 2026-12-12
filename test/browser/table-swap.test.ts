// @vitest-environment jsdom
// The table-swap probe against a stub page: the DOM is jsdom, the
// accessibility tree is derived from it, and the resources the page loads
// are scripted. It checks the probe's own logic (the same frame, the same
// accessible table, the kept draft, and which requests count), not BB,
// Chromium or the fence itself.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BB, bbPage, own, remove, replyPage } from "./bb-page";
import { loadProbe, onFakeClock, runInPage } from "./probe-harness";

const BASE = "http://127.0.0.1:41000";
const HASH = "0123456789abcdef";

type Failure = { check: string };
type Result = { pass: boolean; failures: Failure[]; table: unknown; requests: { total: number; byKind: Record<string, string[]> } | null; [key: string]: unknown };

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
/** The fence in its frame, as genui-next mounts it in a captured BB thread. */
const frame = (fence: string) => `<div data-gnx-fence-frame="">${fence}</div>`;
const THREAD = (table: string, edit: (fence: string) => string = (f) => f) => () => void replyPage(frame(edit(fence(table))));
const COMPOSER = BB.followUpEditor!.css;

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
  // The scheme the page was asked for: BB takes it on load, so a load keeps it.
  let scheme: string | null = null;
  const takeScheme = () => scheme !== null && document.documentElement.classList.toggle("dark", scheme === "dark");
  const page = {
    on: (event: string, listener: (error: unknown) => void) => event === "pageerror" && errors.add(listener),
    off: (event: string, listener: (error: unknown) => void) => errors.delete(listener),
    goto: async () => {
      onGoto();
      takeScheme();
      await new Promise((resolve) => setTimeout(resolve, 2));
    },
    evaluate: async (fn: (...args: unknown[]) => unknown, ...args: unknown[]) => runInPage(fn, ...args),
    $: async (selector: string) => document.querySelector(selector),
    accessibility: { snapshot: async ({ root }: { root: Element }) => ax(root) },
    focus: async (selector: string) => (document.querySelector(selector) as HTMLElement).focus(),
    keyboard: { type: async (text: string) => void ((document.activeElement as HTMLElement).textContent += text) },
    emulateMediaFeatures: async ([{ value }]: Array<{ value: string }>) => {
      scheme = value;
      takeScheme();
    },
    setViewport: async () => {},
  };
  return { browser: { getPage: async () => page }, error: (message: string) => errors.forEach((listener) => listener(new Error(message))) };
}

const PARAMS = { path: "/projects/p/threads/t", bundleHash: HASH, timeoutMs: 300, settleMs: 50 };
// On a fake clock the probe's waits cost no time, so they run as written rather than shortened.
const probe = loadProbe("table-swap", { replace: [] });
/** The probe on a fake clock: its waits and polls advance frame by frame, never on the host's speed. */
const run = async (browser: unknown, step: string, expectView: string, extra: Record<string, unknown> = {}) =>
  JSON.parse(await onFakeClock(() => probe(browser, BASE, { ...PARAMS, step, expect: expectView, ...extra }))) as Result;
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
  const stub = stubBrowser(THREAD(grid()));
  const result = await run(stub.browser, "before", "core.table");
  return { stub, result };
}

describe("before", () => {
  it("reads the grid's accessible table, marks the frame and leaves a draft in the focused composer", async () => {
    const { result } = await before();
    expect(checks(result)).toEqual([]);
    expect(result.table).toEqual({ role: "table", name: "Checks", columns: COLUMNS, rows: ROWS });
    expect(document.querySelector(COMPOSER)!.textContent).toBe("Half-written reply");
  });

  it("fails when the Table shows through the other view, or an attribute is outside the allowlist", async () => {
    const other = stubBrowser(THREAD(stacked()));
    expect(checks(await run(other.browser, "before", "core.table"))).toContain("the Table shows through core.table, inside the message");
    const href = stubBrowser(THREAD(grid().replace("<caption>", '<caption title="x">')));
    expect(checks(await run(href.browser, "before", "core.table"))).toContain("the rendered fence uses only the allowed elements and attributes");
    const bold = stubBrowser(THREAD(grid().replace("<caption>Checks</caption>", "<caption><b>Checks</b></caption>")));
    expect(checks(await run(bold.browser, "before", "core.table"))).toEqual(["the rendered fence uses only the allowed elements and attributes"]);
    // A Table under the thread, in its footer, is not in the message.
    const footer = stubBrowser(() => void bbPage("thread.column", [remove("[data-gnx-fence-frame]"), own(BB.footerColumn!.css, frame(fence(grid())))]));
    expect(checks(await run(footer.browser, "before", "core.table"))).toContain("the Table shows through core.table, inside the message");
  });

  it("allows an id only on the answers' status line, and only in the form React's useId gives", async () => {
    const elsewhere = stubBrowser(THREAD(grid().replace("<caption>", '<caption id="_r_1_">')));
    expect(checks(await run(elsewhere.browser, "before", "core.table"))).toContain("the rendered fence uses only the allowed elements and attributes");
    const named = stubBrowser(THREAD(grid(), (f) => f.replace('id="_r_0_"', 'id="status"')));
    expect(checks(await run(named.browser, "before", "core.table"))).toContain("the rendered fence uses only the allowed elements and attributes");
    const unmarked = stubBrowser(THREAD(grid(), (f) => f.replace(' data-gnx-answer-status=""', "")));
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
    const fresh = Object.assign(document.createElement("div"), { innerHTML: fence(stacked()) });
    fresh.setAttribute("data-gnx-fence-frame", "");
    document.querySelector("[data-gnx-fence-frame]")!.replaceWith(fresh);
    loaded(ACTIVE_SET);
    expect(checks(await run(stub.browser, "after", "core.table-stacked"))).toContain("in the same frame node");

    ({ stub } = await before());
    swapTo(stacked());
    document.querySelector(COMPOSER)!.textContent = "";
    loaded(ACTIVE_SET);
    expect(checks(await run(stub.browser, "after", "core.table-stacked"))).toContain("the draft is still in the focused composer");

    // The draft kept, but focus gone from the composer.
    ({ stub } = await before());
    swapTo(stacked());
    document.querySelector<HTMLElement>(COMPOSER)!.blur();
    loaded(ACTIVE_SET);
    expect(checks(await run(stub.browser, "after", "core.table-stacked"))).toEqual(["the draft is still in the focused composer"]);

    ({ stub } = await before());
    swapTo(stacked().replace(">Build<", ">Deploy<"));
    loaded(ACTIVE_SET);
    expect(checks(await run(stub.browser, "after", "core.table-stacked"))).toContain("the accessible table is the same");

    ({ stub } = await before());
    loaded(ACTIVE_SET);
    expect(checks(await run(stub.browser, "after", "core.table-stacked"))).toContain("the Table shows through core.table-stacked");
  });

  it("counts requests: exactly one activeSet read, and none other to the plugin (no feature panel re-reads), its assets or another origin; the empty orphan chunk is allowed", async () => {
    const cases: Array<[string[], string[]]> = [
      [[], ["one genui.activeSet read"]],
      [[ACTIVE_SET, ACTIVE_SET], ["one genui.activeSet read"]],
      [[ACTIVE_SET, `${BASE}/api/v1/plugins/genui-next/rpc/genui.import.preview`], ["no plugin request"]],
      // theme-sync's catch-up signals only the channels a write touched; the swap's write touches
      // appearance alone, so the background, chat and fonts panels do not re-read.
      ...["background.get", "chat.get", "fonts.get"].map((m): [string[], string[]] => [[ACTIVE_SET, `${BASE}/api/v1/plugins/genui-next/rpc/${m}`], ["no plugin request"]]),
      [[ACTIVE_SET, `${BASE}/api/v1/plugins/genui-next/rpc/background.updateSettings`], ["no plugin request"]],
      [[ACTIVE_SET, `${BASE}/api/v1/plugins/genui-next/rpc/genui.get`], ["no plugin request"]],
      [[ACTIVE_SET, `${BASE}/api/v1/plugins/genui-next/rpc/theme.get`], ["no plugin request"]],
      [[ACTIVE_SET, `${BASE}/api/v1/plugin-app-assets/${HASH}/app.js`], ["no own request"]],
      [[ACTIVE_SET, `${BASE}/api/v1/plugin-app-assets/${HASH}/chunks/ci-info-V6PAPRVH.js`], []],
      // BB 0.52 names the same orphan chunk-<id>.js.
      [[ACTIVE_SET, `${BASE}/api/v1/plugin-app-assets/${HASH}/chunks/chunk-PVI4MR4D.js`], []],
      [[ACTIVE_SET, `${BASE}/api/v1/plugin-app-assets/${HASH}/chunks/chunk-PVI4MR4.js`], ["no own request"]],
      // The orphan's name anchors: a source map of it, and its name outside chunks/, are own requests.
      [[ACTIVE_SET, `${BASE}/api/v1/plugin-app-assets/${HASH}/chunks/chunk-PVI4MR4D.js.map`], ["no own request"]],
      [[ACTIVE_SET, `${BASE}/api/v1/plugin-app-assets/${HASH}/other/chunk-PVI4MR4D.js`], ["no own request"]],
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
    THREAD(stacked())();
    expect(checks(await run(stub.browser, "after", "core.table-stacked"))).toContain("the before step ran on this page");
  });
});

describe("look", () => {
  it("asks for the scheme and checks the page took it", async () => {
    const stub = stubBrowser(THREAD(stacked()));
    expect(checks(await run(stub.browser, "look", "core.table-stacked", { scheme: "dark", width: 600 }))).toEqual([]);
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    const stuck = stubBrowser(THREAD(grid()));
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

// ---- keyboard: the wide grid in a message card, narrow. ----------------------
const WIDE_COLUMNS = ["Service", "Region", "Owner", "Status", "Last deploy", "Notes"];
const wide = ({ focusable = true } = {}) =>
  `<div data-gnx-fence="" data-gnx-fence-state="rendered"><section data-gnx-fence-view="core.card"><header><h3>Release status</h3></header><div>` +
  `<div data-gnx-fence-view="core.table"><div role="group" aria-label="Scrollable table"${focusable ? ' tabindex="0"' : ""}><table><caption>Deployments</caption>` +
  `<thead><tr>${WIDE_COLUMNS.map((c) => `<th scope="col">${c}</th>`).join("")}</tr></thead>` +
  `<tbody><tr>${WIDE_COLUMNS.map((c) => `<td>${c} 1</td>`).join("")}</tr><tr>${WIDE_COLUMNS.map((c) => `<td>${c} 2</td>`).join("")}</tr></tbody></table></div></div>` +
  `</div></section><p id="_r_0_" role="status" aria-live="polite" data-gnx-answer-status=""></p></div>`;
const WIDE_THREAD = (options?: { focusable?: boolean }) => () => void replyPage(frame(wide(options)));
const box = (left: number, right: number) => ({ left, right, top: 0, bottom: 20, width: right - left, height: 20, x: left, y: 0, toJSON: () => ({}) }) as DOMRect;

/**
 * Lays the wide grid out as Chrome would at a narrow width: the scroller shows
 * 300 of the table's `scrollWidth` px, its last column is the table's last 100
 * px, and ArrowRight on the focused scroller scrolls 40 px. Tab moves from the
 * focused element to the next one in the tab order.
 * The thread's scroller is 390 px wide, showing `threadWidth`.
 * `threadShift` also moves it sideways on each ArrowRight; `blurAtEnd` moves
 * focus to the composer when the grid reaches its end. `mouseFocus` focuses
 * without a keyboard focus ring; `pastEdge` keeps the last header or cell past
 * the scroller's right edge, or (`left`) the last header past its left edge.
 * `card: null` moves the grid out of its card; `pageScrollX` scrolls
 * the page sideways without making it wider.
 */
function layOut(
  page: Record<string, unknown>,
  { scrollWidth = 700, arrows = true, card = 330 as number | null, pageWidth = 0, pageScrollX = 0, threadShift = false, threadWidth = 390, blurAtEnd = false, mouseFocus = false, pastEdge = "" } = {},
) {
  const scroller = document.querySelector<HTMLElement>('[data-gnx-fence-view="core.table"] > [role="group"]')!;
  Object.defineProperty(scroller, "clientWidth", { configurable: true, get: () => 300 });
  Object.defineProperty(scroller, "scrollWidth", { configurable: true, get: () => scrollWidth });
  scroller.getBoundingClientRect = () => box(10, 310);
  const lastAt = () => 10 + scrollWidth - 100 - scroller.scrollLeft;
  for (const last of [scroller.querySelector("thead th:last-child")!, scroller.querySelector("tbody tr:last-child td:last-child")!]) {
    last.getBoundingClientRect = () => box(lastAt(), lastAt() + 100);
  }
  // A last header or cell that always runs past the scroller's right edge.
  if (pastEdge === "header") scroller.querySelector("thead th:last-child")!.getBoundingClientRect = () => box(lastAt(), 400);
  if (pastEdge === "cell") scroller.querySelector("tbody tr:last-child td:last-child")!.getBoundingClientRect = () => box(lastAt(), 400);
  // A last header that fits on the right but starts left of the scroller.
  if (pastEdge === "left") scroller.querySelector("thead th:last-child")!.getBoundingClientRect = () => box(lastAt() - 205, lastAt() + 100);
  const cardElement = document.querySelector('[data-gnx-fence-view="core.card"]')!;
  // No card around the grid: the titled card stays, and the grid sits after it.
  if (card === null) cardElement.after(scroller.closest('[data-gnx-fence-view="core.table"]')!);
  else cardElement.getBoundingClientRect = () => box(0, card);
  // The thread: BB's scroller, 390 px wide (jsdom computes no overflow from its classes).
  const thread = document.querySelector<HTMLElement>(BB.threadScroller!.css)!;
  thread.style.overflowY = "auto";
  thread.getBoundingClientRect = () => box(0, 390);
  Object.defineProperty(thread, "clientWidth", { configurable: true, get: () => 390 });
  Object.defineProperty(thread, "scrollWidth", { configurable: true, get: () => threadWidth });
  Object.defineProperty(document.documentElement, "scrollWidth", { configurable: true, get: () => pageWidth });
  Object.defineProperty(window, "scrollX", { configurable: true, get: () => pageScrollX });
  let keyboard = false;
  scroller.matches = (selector: string) => (selector === ":focus-visible" ? document.activeElement === scroller && keyboard : Element.prototype.matches.call(scroller, selector));
  page.keyboard = {
    type: async () => {},
    press: async (key: string) => {
      if (key === "Tab") {
        const from = document.activeElement;
        const order = [...document.querySelectorAll<HTMLElement>("[tabindex]")].filter((el) => el.tabIndex >= 0);
        const next = from === null || from === document.body ? order[0] : order.find((el) => from.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
        keyboard = !mouseFocus;
        next?.focus();
      } else if (key === "ArrowRight" && arrows && document.activeElement === scroller) {
        scroller.scrollLeft = Math.min(scroller.scrollLeft + 40, scrollWidth - 300);
        // A page that also scrolls the message column sideways under the keys.
        if (threadShift) document.querySelector<HTMLElement>(BB.threadScroller!.css)!.scrollLeft += 8;
        // A page that takes focus away once the grid reaches its end.
        if (blurAtEnd && scroller.scrollLeft === scrollWidth - 300) document.querySelector<HTMLElement>(COMPOSER)!.focus();
      }
    },
  };
}

type KeyboardRun = Parameters<typeof layOut>[1] & {
  focusable?: boolean;
  /** Draws the page instead of the wide thread. */
  draw?: () => void;
  /** Runs after the page loads, before the layout. */
  loaded?: () => void;
  params?: Record<string, unknown>;
};
/** The keyboard step on the wide thread (or what `draw` draws), laid out by `layOut` once the page loads. */
async function keyboardRun({ focusable = true, draw, loaded, params = { scheme: "light", width: 320 }, ...layout }: KeyboardRun = {}) {
  const stub = stubBrowser(draw ?? WIDE_THREAD({ focusable }));
  const page = await (stub.browser as unknown as { getPage: () => Promise<Record<string, unknown>> }).getPage();
  const goto = page.goto as () => Promise<void>;
  page.goto = async () => {
    await goto();
    loaded?.();
    layOut(page, layout);
  };
  return run(stub.browser, "keyboard", "core.table", params);
}

describe("keyboard", () => {
  const scrollX = Object.getOwnPropertyDescriptor(window, "scrollX");
  afterEach(() => {
    delete (document.documentElement as { scrollWidth?: number }).scrollWidth;
    if (scrollX === undefined) delete (window as { scrollX?: number }).scrollX;
    else Object.defineProperty(window, "scrollX", scrollX);
  });

  it("Tabs to the overflowing grid's scroller and scrolls it with ArrowRight until the last column shows, the page and thread staying put", async () => {
    const result = await keyboardRun();
    expect(checks(result)).toEqual([]);
    const keys = result.keyboard as Record<"before" | "after", Record<string, unknown>> & { presses: number };
    expect(keys.before).toMatchObject({ focused: "scroller", focusVisible: true, scroller: { scrollLeft: 0, scrollWidth: 700, clientWidth: 300 }, lastVisible: false });
    expect(keys.after).toMatchObject({ focused: "scroller", scroller: { scrollLeft: 400 }, lastVisible: true });
    // The last column's bounds against the scroller's, as recorded for review.
    expect(keys.after.lastCell).toMatchObject({ left: 210, right: 310 });
    expect(keys.after.scroller).toMatchObject({ bounds: { left: 10, right: 310 } });
    expect(keys.presses).toBe(10);
  });

  it("fails a grid that does not overflow, a scroller Tab cannot reach, and keys that do not scroll it", async () => {
    expect(checks(await keyboardRun({ scrollWidth: 300 }))).toContain("the grid overflows its scroller");
    const unreachable = checks(await keyboardRun({ focusable: false }));
    expect(unreachable).toContain("Tab reaches the grid's scroller, with a keyboard focus ring");
    const stuck = await keyboardRun({ arrows: false });
    expect(checks(stuck)).toEqual(["ArrowRight scrolls the grid", "the last column shows inside the scroller"]);
    // It gives up after three presses that leave the scroller where it was.
    expect((stuck.keyboard as { presses: number }).presses).toBe(3);
  });

  it("fails when the page scrolls sideways or the card leaves the pane", async () => {
    expect(checks(await keyboardRun({ pageWidth: 2000 }))).toEqual(["the page does not scroll sideways"]);
    expect(checks(await keyboardRun({ card: 2000 }))).toEqual(["the card stays within the pane"]);
  });

  it("fails a page scrolled sideways even when it is no wider than the window", async () => {
    expect(checks(await keyboardRun({ pageScrollX: 40 }))).toEqual(["the page does not scroll sideways"]);
  });

  it("fails a grid with no card around it: the card check never passes on nothing", async () => {
    expect(checks(await keyboardRun({ card: null }))).toEqual(["the card stays within the pane"]);
  });

  it("fails when Tab or the keys scroll the thread sideways", async () => {
    expect(checks(await keyboardRun({ threadShift: true }))).toEqual(["the thread keeps its own sideways scroll position"]);
    expect(checks(await keyboardRun({ threadWidth: 500 }))).toEqual(["the thread keeps its own sideways scroll position"]);
  });

  it("fails without a keyboard focus ring, and when the last header or cell never fits", async () => {
    expect(checks(await keyboardRun({ mouseFocus: true }))).toEqual(["Tab reaches the grid's scroller, with a keyboard focus ring"]);
    expect(checks(await keyboardRun({ pastEdge: "header" }))).toEqual(["the last column shows inside the scroller"]);
    expect(checks(await keyboardRun({ pastEdge: "cell" }))).toEqual(["the last column shows inside the scroller"]);
    // Its left edge counts too: a last column that starts left of the scroller doesn't show whole.
    expect(checks(await keyboardRun({ pastEdge: "left" }))).toEqual(["the last column shows inside the scroller"]);
  });

  it("starts Tab from the card's title and leaves the title as it was", async () => {
    const result = await keyboardRun();
    expect(checks(result)).toEqual([]);
    expect(document.querySelector('[data-gnx-fence-view="core.card"] h3')!.hasAttribute("tabindex")).toBe(false);
    // No title to start from: nothing is pressed.
    const late = await keyboardRun({ loaded: () => document.querySelector('[data-gnx-fence-view="core.card"] h3')!.remove() });
    expect(checks(late)).toEqual(["the card has a title to start from"]);
    expect(late.keyboard).toBeNull();
    // A title that does not take focus: nothing is pressed either.
    const refused = await keyboardRun({ loaded: () => void (document.querySelector<HTMLElement>('[data-gnx-fence-view="core.card"] h3')!.focus = () => {}) });
    expect(checks(refused)).toEqual(["the card has a title to start from"]);
    expect(refused.keyboard).toBeNull();
  });

  it("fails when the page is not in the scheme asked for", async () => {
    const light = () => void document.documentElement.classList.remove("dark");
    expect(checks(await keyboardRun({ loaded: light, params: { scheme: "dark", width: 320 } }))).toEqual(["the page is dark"]);
  });

  it("fails when focus leaves the scroller, and on a table that is not the wide one", async () => {
    expect(checks(await keyboardRun({ blurAtEnd: true }))).toEqual(["focus stays on the scroller"]);
    expect(checks(await keyboardRun({ draw: THREAD(grid()) }))).toEqual(["the wide table reads as Deployments, 6 columns"]);
    // Deployments, but three columns.
    const threeColumns = () => {
      for (const row of document.querySelectorAll("[data-gnx-fence] tr")) for (const cell of [...row.children].slice(0, 3)) cell.remove();
    };
    expect(checks(await keyboardRun({ loaded: threeColumns }))).toEqual(["the wide table reads as Deployments, 6 columns"]);
  });

  it("needs a scheme and a width", async () => {
    const stub = stubBrowser(() => {});
    await expect(run(stub.browser, "keyboard", "core.table", { width: 320 })).rejects.toThrow(/keyboard needs/);
    await expect(run(stub.browser, "keyboard", "core.table-stacked", { scheme: "light", width: 320 })).rejects.toThrow(/keyboard reads the grid/);
  });
});
