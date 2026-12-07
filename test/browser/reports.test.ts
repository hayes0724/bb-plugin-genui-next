// @vitest-environment jsdom
// The reports probe against a stub page: the DOM is jsdom, and each
// navigation, click, upload and request is scripted. It checks the probe's
// own logic (what counts as the card, its source, a stand-in, a pressed
// Button and its draft, the import's preview, and which requests count), not
// BB, Chromium or the fence itself.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const BASE = "http://127.0.0.1:41000";
const DAEMON = "http://127.0.0.1:41001";
const HASH = "0123456789abcdef";
const THREAD = "/projects/p/threads/t";
const SETTINGS = "/settings/plugins/genui-next";

type Result = {
  pass: boolean;
  failures: Array<{ check: string; actual: unknown }>;
  seen?: Record<string, unknown>;
  listed?: string[];
  requestsAfterCard?: string[];
  backdropAfterCard?: string[];
};

/** Compiles the probe like the runner does, with its waits shortened 50 times. */
function loadProbe(): (browser: unknown, base: string, params: unknown) => Promise<string> {
  let source = readFileSync(join(__dirname, "reports.js"), "utf8");
  const sleep = "const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));";
  if (!source.includes(sleep)) throw new Error("the probe's sleep helper changed; update this test");
  source = source.replace(sleep, "const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms / 50));");
  const at = source.lastIndexOf("\nJSON.stringify(");
  const body = `${source.slice(0, at)}\nreturn JSON.stringify(${source.slice(at + "\nJSON.stringify(".length)}`;
  return new Function("browser", "BASE", "PARAMS", `return (async () => {${body}\n})();`) as never;
}

// ---- The page as the fence and the manager draw it. -------------------------
const FIRST = ["failed", "invoice › applies a credit note to the right lines", "src/invoice.test.ts:33", "AssertionError: expected 120.5 to equal 118"];
const ANSWER = "Please rerun the 4 failing tests.";
interface Card {
  counts?: number[];
  rows?: number;
  first?: string[];
  label?: string;
  pressed?: boolean;
  standIn?: string | null;
  status?: string;
}
function card({ counts = [4, 32, 2], rows = 38, first = FIRST, label = "Ask for a rerun", pressed = false, standIn = null, status = "" }: Card = {}) {
  const metric = (name: string, value: number) => `<div data-gnx-fence-view="interactive.metric"><span>${name}</span><span>${value}</span></div>`;
  const row = (cells: string[]) => `<tr>${cells.map((cell) => `<td>${cell}</td>`).join("")}</tr>`;
  const body = [first, ...Array.from({ length: rows - 1 }, () => ["passed", "t", "a.ts:1", ""])].map(row).join("");
  const table =
    standIn === null
      ? `<div data-gnx-fence-view="core.table"><table><thead><tr><th>Status</th><th>Test</th><th>Where</th><th>Message</th></tr></thead><tbody>${body}</tbody></table></div>`
      : `<div data-gnx-fence-stand-in="">${standIn}</div>`;
  const counts3 = ["Failed", "Passed", "Skipped"].map((name, i) => metric(name, counts[i]!)).join("");
  return `<div data-gnx-fence="" data-gnx-fence-state="rendered"><section data-gnx-fence-view="core.card"><h3>Tests</h3><div data-gnx-fence-view="core.stack">${counts3}</div>${table}<button data-gnx-fence-view="interactive.button" aria-pressed="${pressed}">${label}</button></section><p data-gnx-answer-status="">${status}</p></div>`;
}
const source = (note: string) =>
  `<div data-gnx-fence="" data-gnx-fence-state="source"><ul role="status" data-gnx-fence-notes=""><li>${note}</li></ul><pre><code>root = CustomTestsSummaryV1("Tests", 4, 32, 2, [table, source], "${ANSWER}")</code></pre></div>`;
const composer = (draft = "") => `<div data-app-composer=""><div contenteditable="true">${draft}</div></div>`;
const thread = (fence: string, draft = "") => `<div class="thread-scrollbar" data-message-column="">${fence}</div>${composer(draft)}`;

// ---- The stub browser. ------------------------------------------------------
interface Script {
  /** What a navigation (goto or reload) shows. */
  html: string;
  /** Requests the page makes once the probe has seen a fence. */
  after?: string[];
  /** What a click on the Button shows. */
  click?: string;
  /** The import: what choosing the file shows, what Add library shows, and the manager's components. */
  upload?: string;
  add?: string;
  manager?: string[];
}

function stubBrowser(script: Script) {
  const listeners = new Set<(request: unknown) => void>();
  const emit = (url: string) => {
    for (const listener of listeners) listener({ url: () => url });
  };
  let fenceSeen = false;
  const waitFor = async <T>(test: () => T, timeout: number) => {
    const deadline = Date.now() + timeout / 50;
    for (;;) {
      const value = test();
      if (value) return value;
      if (Date.now() > deadline) throw new Error("waiting failed: timeout");
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
  };
  const navigate = async () => {
    fenceSeen = false;
    document.body.innerHTML = script.html;
  };
  const page = {
    navigations: [] as string[],
    mouse: {
      move: async () => {},
      /** A wheel scrolls the thread, unless it is stuck at its end. */
      wheel: async ({ deltaY }: { deltaY: number }) => {
        layout.wheels.push(deltaY);
        if (!layout.stuck) layout.scrollTop = Math.max(0, Math.min(layout.scrollHeight - layout.clientHeight, layout.scrollTop + deltaY));
      },
    },
    on: (event: string, listener: (request: unknown) => void) => event === "request" && listeners.add(listener),
    off: (event: string, listener: (request: unknown) => void) => event === "request" && listeners.delete(listener),
    goto: async (url: string) => {
      page.navigations.push(`goto ${url}`);
      await navigate();
    },
    reload: async () => {
      page.navigations.push("reload");
      await navigate();
    },
    evaluate: async (fn: (...args: unknown[]) => unknown, ...args: unknown[]) => {
      const result = await fn(...args);
      if (!fenceSeen && document.querySelector("[data-gnx-fence]") !== null) {
        fenceSeen = true;
        setTimeout(() => script.after?.forEach(emit), 0);
      }
      return result;
    },
    waitForFunction: (fn: () => unknown, { timeout }: { timeout: number }) => waitFor(fn, timeout),
    waitForSelector: async (selector: string, { timeout }: { timeout: number }) => {
      const element = await waitFor(() => document.querySelector(selector), timeout);
      return {
        click: async () => {
          if (script.click !== undefined) document.body.innerHTML = script.click;
          else (element as HTMLElement).click();
        },
        uploadFile: async () => {
          if (script.upload !== undefined) document.body.innerHTML = script.upload;
        },
      };
    },
  };
  return { page, browser: { getPage: async () => page } };
}

async function run(params: Record<string, unknown>, script: Script) {
  const { page, browser } = stubBrowser(script);
  const result = JSON.parse(
    await loadProbe()(browser, BASE, {
      bundleHash: HASH,
      timeoutMs: 2000,
      quietMs: 200,
      ...params,
    }),
  ) as Result;
  return { result, page, checks: result.failures.map((f) => f.check) };
}

// ---- The manager's settings page. -------------------------------------------
const tabs = '<div role="tablist"><button role="tab">Overview</button><button role="tab">Generative UI</button></div>';
const settings = (panel = "") => `${tabs}<section data-gnx-components=""><button>Add library…</button>${panel}</section>`;
const addPanel = (preview = "") =>
  `<div role="group" aria-label="Add a library" data-gnx-manager-panel=""><p>Add a library</p><label for="f">Library files (JSON)</label><input id="f" type="file" accept=".json,application/json" multiple>${preview}<button>Add library</button><button>Cancel</button></div>`;
const previewOf = (step: string) => `<div><p><code>reports</code>: ${step}</p></div>`;
function settingsScript({ step = "new, revision 1", closes = true, manager = ["reports/test-counts@1", "reports/test-table@1"] } = {}): Script {
  return {
    html: settings(),
    upload: settings(addPanel(previewOf(step))),
    add: closes ? settings() : settings(addPanel(previewOf(step))),
    manager,
  };
}

// --- Layout: jsdom lays nothing out, so the thread's scroller and the summary have these places.
const SCROLLER_TOP = 48;
const startLayout = () => ({ scrollTop: 1400, clientHeight: 600, scrollHeight: 2000, summaryAt: 1200, stuck: false, wheels: [] as number[] });
/** At the thread's end, the summary's top 200 px above the view: the probe must wheel up to it. */
let layout = startLayout();
const isScroller = (el: Element) => el.classList.contains("thread-scrollbar");
/** The summary's fence, drawn or as its source; another reply's fence is not it. */
const isSummary = (el: Element) => el.hasAttribute("data-gnx-fence") && (el.textContent!.includes("CustomTestsSummaryV1") || el.querySelector('[data-gnx-fence-view="interactive.button"]') !== null);
beforeAll(() => {
  Object.defineProperty(Element.prototype, "getBoundingClientRect", {
    configurable: true,
    value(this: Element) {
      const top = isScroller(this) ? SCROLLER_TOP : isSummary(this) ? SCROLLER_TOP + layout.summaryAt - layout.scrollTop : 0;
      const height = isScroller(this) ? layout.clientHeight : 0;
      return { top, left: 0, width: 800, height, right: 800, bottom: top + height, x: 0, y: top, toJSON: () => ({}) };
    },
  });
  for (const [name, read] of [["scrollTop", () => layout.scrollTop], ["clientHeight", () => layout.clientHeight], ["scrollHeight", () => layout.scrollHeight]] as const) {
    Object.defineProperty(HTMLElement.prototype, name, {
      configurable: true,
      get(this: HTMLElement) {
        return isScroller(this) ? read() : 0;
      },
      set() {},
    });
  }
  // jsdom has no innerText; the probe reads the message box with it, as Chromium lays it out.
  Object.defineProperty(HTMLElement.prototype, "innerText", {
    configurable: true,
    get(this: HTMLElement) {
      return this.textContent ?? "";
    },
  });
});
let script: Script | null = null;
afterEach(() => {
  document.body.innerHTML = "";
  script = null;
  layout = startLayout();
  vi.unstubAllGlobals();
});
/** Opens the Generative UI tab, Add library…, and Add library by clicking in the stub DOM. */
function wireSettings(s: Script) {
  script = s;
  document.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    const text = target.textContent?.trim();
    if (text === "Add library…") document.body.innerHTML = settings(addPanel());
    if (text === "Add library" && script?.add !== undefined) document.body.innerHTML = script.add;
  });
  vi.stubGlobal("fetch", async (url: string) => ({
    json: async () =>
      url.endsWith("/rpc/genui.manager")
        ? {
            ok: true,
            result: {
              components: [...(s.manager ?? []), "core/card@1"].map((id) => ({
                id,
              })),
            },
          }
        : { ok: false, error: "no" },
  }));
  return s;
}

describe("reports probe: import", () => {
  it("passes when the preview names the new pack, the panel closes and the manager lists both components", async () => {
    const { checks, result } = await run({ phase: "import", path: SETTINGS, file: "/tmp/reports.json" }, wireSettings(settingsScript()));
    expect(checks).toEqual([]);
    expect(result.listed).toEqual(["reports/test-counts@1", "reports/test-table@1"]);
  });

  it("fails when the preview is a revision of a pack already there, or the panel stays open", async () => {
    expect((await run({ phase: "import", path: SETTINGS, file: "/tmp/reports.json" }, wireSettings(settingsScript({ step: "revision 1 → 2" })))).checks).toEqual(["the import preview names the new pack"]);
    document.body.innerHTML = "";
    expect((await run({ phase: "import", path: SETTINGS, file: "/tmp/reports.json" }, wireSettings(settingsScript({ closes: false })))).checks).toEqual(["the Add a library panel closes once it is added"]);
  });

  it("fails when the manager does not list the pack's components", async () => {
    const { checks } = await run({ phase: "import", path: SETTINGS, file: "/tmp/reports.json" }, wireSettings(settingsScript({ manager: ["reports/test-counts@1"] })));
    expect(checks).toEqual(["the manager lists the pack's components"]);
  });
});

const CARD = {
  counts: [4, 32, 2],
  rows: 38,
  firstRow: FIRST,
  label: "Ask for a rerun",
  pressed: false,
  draft: "",
};

describe("reports probe: open and reload", () => {
  it("passes on the card with only the daemon's status poll and other plugins' assets after it", async () => {
    const { checks, page } = await run(
      { phase: "open", path: THREAD, expect: CARD },
      {
        html: thread(card()),
        after: [`${DAEMON}/status`, `${BASE}/plugin-app-assets/fedcba9876543210/x.js`],
      },
    );
    expect(checks).toEqual([]);
    expect(page.navigations).toEqual([`goto ${BASE}${THREAD}`]);
  });

  it.each([
    ["the plugin's RPC", `${BASE}/api/v1/plugins/genui-next/rpc/genui.activeSet`],
    ["its own bundle", `${BASE}/plugin-app-assets/${HASH}/chunks/fence-AB12CD34.js`],
    ["another origin", "https://example.org/x.png"],
    ["the daemon, other than its status poll", `${DAEMON}/threads`],
    ["a data URL", "data:image/png;base64,AA=="],
    ["the plugin's other background routes", `${BASE}/api/v1/plugins/genui-next/http/background/other`],
    ["a route that only starts like the backdrop's media", `${BASE}/api/v1/plugins/genui-next/http/background/media-x`],
  ])("fails on a request to %s after the card shows", async (_, url) => {
    const { checks } = await run({ phase: "open", path: THREAD, expect: CARD }, { html: thread(card()), after: [url] });
    expect(checks).toEqual(["no request to the plugin, its own assets, another origin or the daemon after the card shows"]);
  });

  it("passes the backdrop's media (a video the page streams when it likes), and records it apart", async () => {
    const media = `${BASE}/api/v1/plugins/genui-next/http/background/media?id=c655640a8bf12c5199da029b`;
    const { checks, result } = await run({ phase: "open", path: THREAD, expect: CARD }, { html: thread(card()), after: [media] });
    expect(checks).toEqual([]);
    expect(result.requestsAfterCard).toEqual([]);
    expect(result.backdropAfterCard).toEqual([media]);
  });

  it("wheels the thread, after its checks in open, look and reload, until the summary's top is at the top of the view; not in stage", async () => {
    // Another reply's fence first: the summary is the one placed, not the first fence.
    const other = '<div data-gnx-fence="" data-gnx-fence-state="source"><pre>root = CoreTextV1("x")</pre></div>';
    const page = thread(card()).replace('data-message-column="">', `data-message-column="">${other}`);
    for (const phase of ["open", "reload", "look"]) {
      layout = startLayout();
      if (phase === "look") document.body.innerHTML = page;
      const { checks, result } = await run({ phase, path: THREAD, expect: CARD }, { html: phase === "look" ? "" : page });
      expect(checks).toEqual([]);
      expect(layout.wheels.length).toBeGreaterThan(0);
      expect(layout.wheels.every((d) => d < 0)).toBe(true);
      const offset = (result.seen!.place as { offset: number }).offset;
      expect(offset).toBeGreaterThanOrEqual(0);
      expect(offset).toBeLessThanOrEqual(40);
    }
    layout = startLayout();
    document.body.innerHTML = thread(card());
    const staged = thread(card({ pressed: true, status: "Added to your message" }), ANSWER);
    expect((await run({ phase: "stage", path: THREAD, answer: ANSWER }, { html: "", click: staged })).checks).toEqual([]);
    expect(layout.wheels).toEqual([]);
  });

  it("takes a summary at the thread's end as it lies, and fails when the thread will not scroll or has no scroller", async () => {
    layout = { ...startLayout(), summaryAt: 1700 };
    const end = await run({ phase: "open", path: THREAD, expect: CARD }, { html: thread(card()) });
    expect(end.checks).toEqual([]);
    expect(layout.wheels).toEqual([]);
    layout = { ...startLayout(), stuck: true };
    const stuck = await run({ phase: "open", path: THREAD, expect: CARD }, { html: thread(card()) });
    expect(stuck.checks).toEqual(["the summary's top is at the top of the view"]);
    layout = startLayout();
    const bare = await run({ phase: "open", path: THREAD, expect: CARD }, { html: thread(card()).replace('class="thread-scrollbar" ', "") });
    expect(bare.checks).toEqual(["the summary's top is at the top of the view"]);
  });

  it("lets its own empty orphan chunk load", async () => {
    const { checks } = await run(
      { phase: "open", path: THREAD, expect: CARD },
      {
        html: thread(card()),
        after: [`${BASE}/plugin-app-assets/${HASH}/chunks/ci-info-AB12CD34.js`],
      },
    );
    expect(checks).toEqual([]);
  });

  it("fails on the card's counts, rows, first row, label, pressed state or a stand-in nobody expected", async () => {
    const open = (c: Card) => run({ phase: "open", path: THREAD, expect: CARD, timeoutMs: 300 }, { html: thread(card(c)) });
    expect((await open({ counts: [3, 32, 2] })).checks).toEqual(["the counts"]);
    expect((await open({ rows: 37 })).checks).toEqual(["the table's rows"]);
    expect((await open({ first: ["passed", "x", "y", ""] })).checks).toEqual(["the first row"]);
    expect((await open({ label: "Ask for a rerun of the failures" })).checks).toEqual(["waited for the summary's fence", "the Button's label"]);
    expect((await open({ pressed: true })).checks).toEqual(["waited for the summary's fence", "the Button is pressed"]);
    expect((await open({ standIn: "ReportsTestTableV1 is turned off." })).checks).toEqual(["waited for the summary's fence", "the table's rows", "the first row", "the stand-ins"]);
  });

  it("fails when the card shows its source instead", async () => {
    const { checks } = await run({ phase: "open", path: THREAD, expect: CARD, timeoutMs: 300 }, { html: thread(source("CustomTestsSummaryV1 is turned off.")) });
    expect(checks).toEqual(["waited for the summary's fence", "the card is drawn"]);
  });

  it("reloads the page it is on, and checks the kept draft and pressed Button", async () => {
    const expected = { ...CARD, pressed: true, draft: ANSWER };
    const { checks, page } = await run({ phase: "reload", path: THREAD, expect: expected }, { html: thread(card({ pressed: true }), ANSWER) });
    expect(checks).toEqual([]);
    expect(page.navigations).toEqual(["reload"]);
    const lost = await run({ phase: "reload", path: THREAD, expect: expected }, { html: thread(card({ pressed: true }), "") });
    expect(lost.checks).toEqual(["the message box"]);
  });
});

describe("reports probe: stage and look", () => {
  it("clicks the Button: pressed, the answer in the message box and the status", async () => {
    document.body.innerHTML = thread(card());
    const staged = thread(card({ pressed: true, status: "Added to your message" }), ANSWER);
    expect((await run({ phase: "stage", path: THREAD, answer: ANSWER }, { html: "", click: staged })).checks).toEqual([]);
    document.body.innerHTML = thread(card());
    const unpressed = thread(card({ pressed: false }), ANSWER);
    expect((await run({ phase: "stage", path: THREAD, answer: ANSWER, timeoutMs: 300 }, { html: "", click: unpressed })).checks).toEqual([
      "waited for the Button pressed and its answer in the message box",
      "the Button is pressed",
      "the status says it was added",
    ]);
  });

  it("passes on the source with its note, and fails on another note", async () => {
    document.body.innerHTML = thread(source("CustomTestsSummaryV1 is turned off."));
    const look = (note: string) =>
      run(
        {
          phase: "look",
          path: THREAD,
          expect: { source: true, note },
          timeoutMs: 300,
        },
        { html: "" },
      );
    expect((await look("is turned off.")).checks).toEqual([]);
    document.body.innerHTML = thread(source("CustomTestsSummaryV1 is turned off."));
    expect((await look("is no longer installed.")).checks).toEqual(["waited for the change", "the source's note"]);
  });

  it("passes on a stand-in where the table was, and fails when the table is still drawn", async () => {
    const standIn = "ReportsTestTableV1 is turned off.";
    document.body.innerHTML = thread(card({ standIn }));
    const look = () =>
      run(
        {
          phase: "look",
          path: THREAD,
          expect: { label: "Ask for a rerun", standIn },
          timeoutMs: 300,
        },
        { html: "" },
      );
    expect((await look()).checks).toEqual([]);
    document.body.innerHTML = thread(card());
    expect((await look()).checks).toEqual(["waited for the change", "the stand-ins"]);
  });
});
