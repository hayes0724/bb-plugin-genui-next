// @vitest-environment jsdom
// The catalog-agreement probe against a stub page: the DOM is jsdom, and each
// navigation and request is scripted. It checks the probe's own logic (the
// manager's Active rows, what each fence shows, which requests count, and
// whether the page was loaded again), not BB, Chromium or the fence itself.
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { replyPage } from "./bb-page";
import { loadProbe, runInPage } from "./probe-harness";

const BASE = "http://127.0.0.1:41000";
const HASH = "0123456789abcdef";
const THREAD = "/projects/p/threads/t";
const SETTINGS = "/settings/plugins/genui-next";

type Failure = { check: string; expected: unknown; actual: unknown };
type Result = { pass: boolean; failures: Failure[]; rows?: Array<{ id: string; status: string }>; seen?: { fences: Array<{ state: string; views: string[] }> }; requestsAfterFences?: string[] };

/** Compiles the probe like the runner does, with its waits shortened 50 times. */

// ---- The page as the manager and the fences draw it. -------------------------
const tabs = '<div role="tablist"><button role="tab">Overview</button><button role="tab">Generative UI</button></div>';
const manager = (rows: Array<[string, string]>) =>
  `${tabs}<ul data-gnx-components="">${rows.map(([id, status]) => `<li data-gnx-component="${id}"><code>${id}</code> · <span data-gnx-status="">${status}</span></li>`).join("")}</ul>`;
const rendered = (...views: string[]) => `<div data-gnx-fence="" data-gnx-fence-state="rendered">${views.map((v) => `<div data-gnx-fence-view="${v}"></div>`).join("")}</div>`;
const standIn = (note: string) => `<div data-gnx-fence="" data-gnx-fence-state="rendered"><div data-gnx-fence-view="core.card"><div data-gnx-fence-stand-in="">${note}</div></div></div>`;
const source = (note: string) => `<div data-gnx-fence="" data-gnx-fence-state="source"><ul data-gnx-fence-notes=""><li>${note}</li></ul><pre><code>root = x</code></pre></div>`;
/** A reply's fences, shown in a captured thread page where BB mounts a fence (replyPage). */
const thread = (...fences: string[]) => ({ reply: fences.join("") });
type Shown = string | { reply: string };
/** Shows a page: a reply in the captured thread page, or genui-next's settings markup as it is. */
const show = (page: Shown | undefined) => (typeof page === "object" ? void replyPage(page.reply) : void (document.body.innerHTML = page ?? ""));
const MARK = "__gnxCatalogAgreementLoad";

// ---- The stub browser. ------------------------------------------------------
interface Script {
  /** What a navigation shows, by path. */
  pages: Record<string, Shown>;
  /** Requests the page makes once the probe has seen a fence. */
  after?: string[];
}

function stubBrowser(script: Script) {
  const listeners = new Set<(request: unknown) => void>();
  let fenceSeen = false;
  const page = {
    navigations: [] as string[],
    on: (event: string, listener: (request: unknown) => void) => event === "request" && listeners.add(listener),
    off: (event: string, listener: (request: unknown) => void) => event === "request" && listeners.delete(listener),
    goto: async (url: string) => {
      const path = new URL(url).pathname;
      page.navigations.push(path);
      // A new load: the page's globals are gone.
      delete (window as unknown as Record<string, unknown>)[MARK];
      window.history.pushState({}, "", path);
      fenceSeen = false;
      show(script.pages[path]);
    },
    evaluate: async (fn: (...args: unknown[]) => unknown, ...args: unknown[]) => {
      const result = await runInPage(fn, ...args);
      if (!fenceSeen && document.querySelector("[data-gnx-fence]") !== null) {
        fenceSeen = true;
        setTimeout(() => script.after?.forEach((url) => listeners.forEach((listener) => listener({ url: () => url }))), 0);
      }
      return result;
    },
    waitForFunction: async (fn: () => unknown, { timeout }: { timeout: number }) => {
      const deadline = Date.now() + timeout / 50;
      while (!runInPage(fn)) {
        if (Date.now() > deadline) throw new Error("waiting failed: timeout");
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
    },
  };
  return { page, browser: { getPage: async () => page } };
}

let stub: ReturnType<typeof stubBrowser> | null = null;
/** One phase; a later call with `keep` reuses the page as the last phase left it. */
async function run(params: Record<string, unknown>, script: Script, keep = false) {
  if (!keep || stub === null) stub = stubBrowser(script);
  const result = JSON.parse(await loadProbe("catalog-agreement")(stub.browser, BASE, { bundleHash: HASH, timeoutMs: 500, quietMs: 200, ...params })) as Result;
  return { result, page: stub.page, checks: result.failures.map((f) => f.check) };
}
afterEach(() => {
  document.body.innerHTML = "";
  delete (window as unknown as Record<string, unknown>)[MARK];
  window.history.pushState({}, "", "/");
  stub = null;
});
// The Generative UI tab's click shows the rows; before it, only the tabs.
function managerScript(rows: Array<[string, string]>): Script {
  document.addEventListener("click", (event) => {
    if ((event.target as HTMLElement).textContent?.trim() === "Generative UI") document.body.innerHTML = manager(rows);
  });
  return { pages: { [SETTINGS]: tabs } };
}

describe("manager", () => {
  const rows: Array<[string, string]> = [["core/card@1", "Active"], ["reports/test-table@1", "Inactive · Reports is off"], ["core/text@1", "Active"]];
  it("answers the rows and passes when the Active ones are the expected IDs", async () => {
    const { result } = await run({ phase: "manager", path: SETTINGS, expect: { callable: ["core/card@1", "core/text@1"] } }, managerScript(rows));
    expect(result.failures).toEqual([]);
    expect(result.rows).toEqual(rows.map(([id, status]) => ({ id, status })));
  });
  it("fails when a row that should be Active is not, or one that should not be is", async () => {
    const { result, checks } = await run({ phase: "manager", path: SETTINGS, expect: { callable: ["core/card@1", "core/text@1", "reports/test-table@1"] } }, managerScript(rows));
    expect(checks).toEqual(["waited for the manager's Active rows", "the manager's Active rows"]);
    expect(result.failures[1]!.actual).toEqual(["core/card@1", "core/text@1"]);
    const extra = await run({ phase: "manager", path: SETTINGS, expect: { callable: ["core/card@1"] } }, managerScript(rows));
    expect(extra.checks).toContain("the manager's Active rows");
  });
});

describe("open and look", () => {
  const ten = thread(rendered("core.card", "core.text"), rendered("core.table"), source("ReportsTestCountsV1 is turned off."));
  const want = [{ state: "rendered", views: ["core.card", "core.text"] }, { state: "rendered", views: ["core.table"] }, { state: "source", note: "ReportsTestCountsV1" }];

  it("open passes when every fence shows what it should and nothing is requested after, answering what each fence shows", async () => {
    const { result, page } = await run({ phase: "open", path: THREAD, expect: { fences: want } }, { pages: { [THREAD]: ten }, after: [`${BASE}/plugin-app-assets/${HASH}/chunks/ci-info-ABCD1234.js`, "http://127.0.0.1:41001/status", `${BASE}/api/v1/threads/t`] });
    expect(result.failures).toEqual([]);
    expect(page.navigations).toEqual([THREAD]);
    expect(result.seen!.fences.map((f) => [f.state, f.views])).toEqual([["rendered", ["core.card", "core.text"]], ["rendered", ["core.table"]], ["source", []]]);
  });

  it.each([
    ["BB 0.51's", "ci-info-ABCD1234.js", []],
    ["BB 0.52's", "chunk-ABCD1234.js", []],
    ["neither", "chunk-ABCD123.js", ["no request to the plugin, its own assets, another origin or the daemon after the fences show"]],
  ])("open takes the plugin's orphan chunk by %s name, and fails another own asset", async (_bb, name, failed) => {
    const { checks } = await run({ phase: "open", path: THREAD, expect: { fences: want } }, { pages: { [THREAD]: ten }, after: [`${BASE}/plugin-app-assets/${HASH}/chunks/${name}`] });
    expect(checks).toEqual(failed);
  });

  it("open passes the backdrop's media (a video the page streams when it likes), and records it apart", async () => {
    const media = `${BASE}/api/v1/plugins/genui-next/http/background/media?id=c655640a8bf12c5199da029b`;
    const { result } = await run({ phase: "open", path: THREAD, expect: { fences: want } }, { pages: { [THREAD]: ten }, after: [media] });
    expect(result.failures).toEqual([]);
    expect(result.requestsAfterFences).toEqual([]);
    expect((result as { backdropAfterFences?: string[] }).backdropAfterFences).toEqual([media]);
  });

  it("open fails on a request to the plugin, its own assets, another origin or the daemon after the fences show", async () => {
    for (const url of [`${BASE}/api/v1/plugins/genui-next/rpc/genui.activeSet`, `${BASE}/api/v1/plugins/genui-next/http/background/other`, `${BASE}/api/v1/plugins/genui-next/http/background/media-x`, `${BASE}/plugin-app-assets/${HASH}/app.js`, "https://example.com/x", "http://127.0.0.1:41001/v1/x", "data:text/plain,x"]) {
      const { checks } = await run({ phase: "open", path: THREAD, expect: { fences: want } }, { pages: { [THREAD]: ten }, after: [url] });
      expect(checks, url).toEqual(["no request to the plugin, its own assets, another origin or the daemon after the fences show"]);
    }
  });

  it("fails a fence whose views, state, note, stand-ins or count differ, naming the fence", async () => {
    const stacked = [{ state: "rendered", views: ["core.card", "core.text"] }, { state: "rendered", views: ["core.table-stacked"] }, want[2]];
    expect((await run({ phase: "open", path: THREAD, expect: { fences: stacked } }, { pages: { [THREAD]: ten } })).checks).toEqual(["waited for the fences", "fence 2: views"]);
    const rendering = [want[0], want[1], { state: "rendered" }];
    expect((await run({ phase: "open", path: THREAD, expect: { fences: rendering } }, { pages: { [THREAD]: ten } })).checks).toEqual(["waited for the fences", "fence 3: state source"]);
    const otherNote = [want[0], want[1], { state: "source", note: "CustomTestsSummaryV1" }];
    expect((await run({ phase: "open", path: THREAD, expect: { fences: otherNote } }, { pages: { [THREAD]: ten } })).checks).toEqual(["waited for the fences", "fence 3: note"]);
    const withStandIn = thread(rendered("core.card", "core.text"), standIn("ReportsTestTableV1 is turned off."), source("ReportsTestCountsV1 is turned off."));
    expect((await run({ phase: "open", path: THREAD, expect: { fences: [want[0], { state: "rendered" }, want[2]] } }, { pages: { [THREAD]: withStandIn } })).checks).toEqual(["waited for the fences", "fence 2: stand-ins"]);
    expect((await run({ phase: "open", path: THREAD, expect: { fences: [...want, want[0]] } }, { pages: { [THREAD]: ten } })).checks).toEqual(["waited for the fences", "the number of fences", "fence 4: missing"]);
  });

  it("look opens the thread when the page is elsewhere, and judges the page as it is when it is there", async () => {
    const script = { pages: { [THREAD]: ten, [SETTINGS]: tabs } };
    await run({ phase: "open", path: THREAD, expect: { fences: want } }, script);
    show(thread(rendered("core.card", "core.text"), rendered("core.table-stacked"), source("ReportsTestCountsV1 is turned off.")));
    const there = await run({ phase: "look", path: THREAD, expect: { fences: [want[0], { state: "rendered", views: ["core.table-stacked"] }, want[2]] } }, script, true);
    expect(there.result.failures).toEqual([]);
    expect(there.page.navigations).toEqual([THREAD]);
    await stub!.page.goto(`${BASE}${SETTINGS}`);
    const elsewhere = await run({ phase: "look", path: THREAD, expect: { fences: want } }, script, true);
    expect(elsewhere.result.failures).toEqual([]);
    expect(elsewhere.page.navigations).toEqual([THREAD, SETTINGS, THREAD]);
  });

  it("look with sameLoad passes on the load an earlier phase made, and fails without opening it when the page was loaded again or is elsewhere", async () => {
    const script = { pages: { [THREAD]: ten, [SETTINGS]: tabs } };
    await run({ phase: "open", path: THREAD, expect: { fences: want } }, script);
    expect((await run({ phase: "look", path: THREAD, expect: { fences: want, sameLoad: true } }, script, true)).result.failures).toEqual([]);
    await stub!.page.goto(`${BASE}${THREAD}`); // a reload nobody asked for
    const reloaded = await run({ phase: "look", path: THREAD, expect: { fences: want, sameLoad: true } }, script, true);
    expect(reloaded.checks).toEqual(["the page is still the thread as an earlier phase loaded it"]);
    await stub!.page.goto(`${BASE}${SETTINGS}`);
    const away = await run({ phase: "look", path: THREAD, expect: { fences: want, sameLoad: true } }, script, true);
    expect(away.checks).toEqual(["the page is still the thread as an earlier phase loaded it", "waited for the fences", "the number of fences", "fence 1: missing", "fence 2: missing", "fence 3: missing"]);
    expect(away.page.navigations.at(-1)).toBe(SETTINGS);
  });

  it("refuses parameters it cannot run with", async () => {
    await expect(run({ phase: "reload", path: THREAD, expect: { fences: [] } }, { pages: {} })).rejects.toThrow(/manager, open or look/);
    await expect(run({ phase: "open", path: THREAD, bundleHash: "x", expect: { fences: [] } }, { pages: {} })).rejects.toThrow(/bundleHash/);
    await expect(run({ phase: "manager", path: SETTINGS, expect: {} }, { pages: {} })).rejects.toThrow(/expect\.callable/);
    await expect(run({ phase: "look", path: THREAD, expect: {} }, { pages: {} })).rejects.toThrow(/expect\.fences/);
  });
});
