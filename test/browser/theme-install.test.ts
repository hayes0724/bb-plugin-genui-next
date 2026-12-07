// @vitest-environment jsdom
// The theme-install probe against a stub page: the DOM is jsdom. It checks the
// probe's own logic (when the palette and the background count as visible, and
// what the theme's section must say), not BB, the engine or Chromium.
//
// Time is virtual: the probe's Date.now() reads a clock that moves only when
// the probe sleeps, and the page changes on that clock. So every read lands at
// a known time, and load cannot move one across a gate. Only a navigation that
// never answers waits for real, for its timeout.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

type Failure = { check: string };
type Result = { pass: boolean; failures: Failure[]; timings?: Record<string, number | null> };

/** The virtual clock, and the page changes waiting for it. */
const START = 1_000_000;
const clock = { now: START, due: [] as { at: number; apply: () => void }[] };
/** The page changes `ms` after now, on the virtual clock. */
const later = (ms: number, apply: () => void) => {
  clock.due.push({ at: clock.now + ms, apply });
};
/** Applies the page changes that are due, oldest first. */
const applyDue = () => {
  clock.due.sort((a, b) => a.at - b.at);
  while (clock.due.length > 0 && clock.due[0].at <= clock.now) clock.due.shift()!.apply();
};
/** The probe's sleep: moves the clock, then yields once for real. */
const virtualSleep = (ms: number) => {
  clock.now += ms;
  return new Promise((resolve) => setTimeout(resolve, 0));
};

/** Date on the virtual clock: `Date.now()` and `new Date()` read it; any other use is the real Date's. */
class VirtualDate extends Date {
  constructor(...args: [] | [string | number | Date]) {
    if (args.length === 0) super(clock.now);
    else super(args[0]);
  }
  static override now() {
    return clock.now;
  }
}

/** Compiles the probe like the runner does, with Date and its sleeps on the virtual clock. */
function loadProbe(): (browser: unknown, base: string, params: unknown) => Promise<string> {
  let source = readFileSync(join(__dirname, "theme-install.js"), "utf8");
  const sleep = "const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));";
  if (!source.includes(sleep)) throw new Error("the probe's sleep helper changed; update this test");
  source = source.replace(sleep, "const sleep = (ms) => VIRTUAL_SLEEP(ms);");
  const at = source.lastIndexOf("\nJSON.stringify(");
  const body = `${source.slice(0, at)}\nreturn JSON.stringify(${source.slice(at + "\nJSON.stringify(".length)}`;
  // `Date` shadows the global inside the probe only.
  const compiled = new Function("browser", "BASE", "PARAMS", "Date", "VIRTUAL_SLEEP", `return (async () => {${body}\n})();`);
  return (browser, base, params) => compiled(browser, base, params, VirtualDate, virtualSleep);
}

/** A page whose goto runs `onGoto` (the app rendering after a delay), never answers when it returns "hang" and rejects when it returns "reject", and whose evaluate runs in jsdom. */
function stubBrowser(onGoto: (url: string) => void | "hang" | "reject") {
  const visited: string[] = [];
  const page = {
    goto: async (url: string) => {
      visited.push(url);
      const outcome = onGoto(url);
      if (outcome === "hang") await new Promise(() => {});
      if (outcome === "reject") throw new Error("net::ERR_CONNECTION_REFUSED");
    },
    evaluate: async (fn: (arg: unknown) => unknown, arg: unknown) => {
      applyDue();
      return fn(arg);
    },
  };
  return { browser: { getPage: async () => page }, visited };
}

const THREAD = "/projects/p1/threads/t1";
const CANVAS = { light: "#eef6f5", dark: "#12201f" };

/** BB's own default canvas, which a page shows when the palette never applies. */
const DEFAULT_CANVAS = "oklch(100% 0 0)";

function threadPage({ canvasAfter, imageAfter, canvas = CANVAS.light, loaded = true, outsidePanel = false, video = false }: { canvasAfter: number | null; imageAfter: number | null; canvas?: string; loaded?: boolean; outsidePanel?: boolean; video?: boolean }) {
  return () => {
    document.documentElement.className = "light";
    document.body.innerHTML = '<div id="thread-detail-timeline-panel"></div><div id="elsewhere"></div>';
    if (canvasAfter !== null) later(canvasAfter, () => document.documentElement.style.setProperty("--canvas", canvas));
    if (imageAfter !== null) {
      later(imageAfter, () => {
        const layer = document.createElement("div");
        layer.className = "gnx-bg-layer";
        // jsdom loads no media: say whether this has.
        const media = document.createElement(video ? "video" : "img");
        media.src = "/api/v1/plugins/genui-next/http/background/media?id=abc";
        if (video) Object.defineProperty(media, "readyState", { value: loaded ? 2 : 1 });
        else {
          Object.defineProperty(media, "complete", { value: loaded });
          Object.defineProperty(media, "naturalWidth", { value: loaded ? 640 : 0 });
        }
        layer.append(media);
        document.getElementById(outsidePanel ? "elsewhere" : "thread-detail-timeline-panel")!.append(layer);
      });
    }
  };
}

beforeEach(() => {
  clock.now = START;
  clock.due = [];
});

it("the probe's Date reads the virtual clock, with or without new", () => {
  clock.now = START + 1234;
  expect(VirtualDate.now()).toBe(START + 1234);
  expect(new VirtualDate().getTime()).toBe(START + 1234);
  expect(new VirtualDate(5).getTime()).toBe(5);
  expect(VirtualDate.parse("1970-01-01T00:00:01Z")).toBe(1000);
});

afterEach(() => {
  document.documentElement.removeAttribute("style");
  document.documentElement.className = "";
  document.body.innerHTML = "";
});

const run = async (params: Record<string, unknown>, onGoto: (url: string) => void | "hang" | "reject") => {
  const { browser, visited } = stubBrowser(onGoto);
  const result = JSON.parse(await loadProbe()(browser, "http://bb.test", params)) as Result;
  return { result, visited };
};

describe("theme-install visible", () => {
  const base = { step: "visible", path: THREAD, canvas: CANVAS, gateMs: 15_000, timeoutMs: 30_000 };

  it("passes when the palette's colours and the background show within the gate, and times each", async () => {
    const { result, visited } = await run({ ...base, since: START, background: true }, threadPage({ canvasAfter: 1000, imageAfter: 3000 }));
    expect(visited).toEqual([`http://bb.test${THREAD}`]);
    expect(result.failures).toEqual([]);
    expect(result.pass).toBe(true);
    expect(result.timings).toMatchObject({ colours: 1000, background: 3000 });
  });

  it("fails the gate when the background shows only after it", async () => {
    const { result } = await run({ ...base, since: START, background: true, gateMs: 2000, timeoutMs: 30_000 }, threadPage({ canvasAfter: 0, imageAfter: 10_000 }));
    expect(result.pass).toBe(false);
    expect(result.failures.map((f) => f.check)).toEqual(["visible: the background shows within the gate"]);
    expect(result.timings).toMatchObject({ colours: 0, background: 10_000 });
  });

  it.each([
    [2000, []],
    [2100, ["visible: the palette's colours apply within the gate", "visible: the background shows within the gate"]],
  ])("counts the gate inclusively: colours and background at %i ms against a 2000 ms gate", async (after, failures) => {
    const { result } = await run({ ...base, since: START, background: true, gateMs: 2000 }, threadPage({ canvasAfter: after, imageAfter: after }));
    expect(result.failures.map((f) => f.check)).toEqual(failures);
    expect(result.timings).toMatchObject({ colours: after, background: after });
  });

  it("fails when the background never shows, and names it", async () => {
    const { result } = await run({ ...base, since: START, background: true, gateMs: 200, timeoutMs: 300 }, threadPage({ canvasAfter: 500, imageAfter: null }));
    expect(result.pass).toBe(false);
    expect(result.failures.map((f) => f.check)).toContain("visible: the background shows");
    expect(result.timings!.background).toBeNull();
  });

  it("with the engine absent: colours only, and no background after the settle", async () => {
    const colours = await run({ ...base, since: START, background: false }, threadPage({ canvasAfter: 500, imageAfter: null }));
    expect(colours.result.failures).toEqual([]);
    const stray = await run({ ...base, since: START, background: false }, threadPage({ canvasAfter: 500, imageAfter: 800 }));
    expect(stray.result.failures.map((f) => f.check)).toEqual(["visible: no background (colours only)"]);
  });

  it("fails when the palette's colours never apply", async () => {
    const { result } = await run({ ...base, since: START, background: false, gateMs: 200, timeoutMs: 300 }, threadPage({ canvasAfter: null, imageAfter: null }));
    expect(result.failures.map((f) => f.check)).toContain("visible: the palette's colours apply");
  });

  it("fails on a page that shows BB's default canvas, not the palette's", async () => {
    const { result } = await run(
      { ...base, since: START, background: false, gateMs: 200, timeoutMs: 300 },
      threadPage({ canvasAfter: 0, imageAfter: null, canvas: DEFAULT_CANVAS }),
    );
    expect(result.failures.map((f) => f.check)).toEqual(["visible: the palette's colours apply"]);
    expect(result.timings!.colours).toBeNull();
  });

  it("fails the gate when the colours apply only after it", async () => {
    const { result } = await run({ ...base, since: START, background: false, gateMs: 2000, timeoutMs: 30_000 }, threadPage({ canvasAfter: 10_000, imageAfter: null }));
    expect(result.failures.map((f) => f.check)).toEqual(["visible: the palette's colours apply within the gate"]);
    expect(result.timings!.colours).toBe(10_000);
  });

  it("does not count media in an engine layer outside the thread panel", async () => {
    const { result } = await run(
      { ...base, since: START, background: true, gateMs: 200, timeoutMs: 300 },
      threadPage({ canvasAfter: 0, imageAfter: 0, outsidePanel: true }),
    );
    expect(result.failures.map((f) => f.check)).toEqual(["visible: the background shows"]);
  });

  it.each([
    ["an image", false],
    ["a video", true],
  ])("counts %s only once it can be seen", async (_name, video) => {
    const params = { ...base, since: START, background: true, gateMs: 200, timeoutMs: 300 };
    const unloaded = await run(params, threadPage({ canvasAfter: 0, imageAfter: 0, loaded: false, video }));
    expect(unloaded.result.failures.map((f) => f.check)).toEqual(["visible: the background shows"]);
    clock.now = START;
    clock.due = [];
    const loaded = await run(params, threadPage({ canvasAfter: 0, imageAfter: 0, video }));
    expect(loaded.result.failures).toEqual([]);
  });

  it.each([
    ["never answers", "hang", "no answer by the timeout"],
    ["fails", "reject", "net::ERR_CONNECTION_REFUSED"],
  ] as const)("fails, naming it, when the page %s", async (_name, outcome, actual) => {
    const { result } = await run({ ...base, since: START, background: false, gateMs: 100, timeoutMs: 200 }, () => outcome);
    expect(result.failures).toEqual([{ check: "visible: the thread page loads", expected: `http://bb.test${THREAD}`, actual: expect.stringContaining(actual) }]);
  });

  it.each([
    ["an empty light canvas", { canvas: { light: "", dark: CANVAS.dark } }],
    ["a missing dark canvas", { canvas: { light: CANVAS.light } }],
    ["a zero gate", { gateMs: 0 }],
    ["a negative timeout", { timeoutMs: -1 }],
    ["a timeout that is not a number", { timeoutMs: "30000" }],
    ["an endless timeout", { timeoutMs: Number.POSITIVE_INFINITY }],
  ])("refuses %s before it navigates", async (_name, wrong) => {
    const { browser, visited } = stubBrowser(() => {});
    await expect(loadProbe()(browser, "http://bb.test", { ...base, since: START, background: false, ...wrong })).rejects.toThrow(/PARAMS/);
    expect(visited).toEqual([]);
  });
});

describe("theme-install disclosure", () => {
  const render = (state: string, status: string, text: string) => {
    document.body.innerHTML = `<div data-gnx-theme-install="${state}"><p role="status">${status}</p><p>${text}</p><a href="https://github.com/hayes0724/bb-plugin-genui-next">Get GenUI Next</a></div>`;
  };
  const section = (text: string, status = "In use: Sample.") => () => {
    later(300, () => render("in-use", status, text));
  };
  const base = { step: "disclosure", pluginId: "genui-theme-default", timeoutMs: 10_000 };

  it("reads the theme's settings section and checks what it must and must not say", async () => {
    const { result, visited } = await run(
      { ...base, status: "In use: Sample.", says: ["Install GenUI Next to use Sample's background."], saysNot: ["full look"], link: true },
      section("Install GenUI Next to use Sample's background."),
    );
    expect(visited).toEqual(["http://bb.test/settings/plugins/genui-theme-default"]);
    expect(result.failures).toEqual([]);
  });

  it("fails on missing words, words it must not say, or a link it must not show", async () => {
    const { result } = await run(
      { ...base, status: "In use: Sample.", says: ["GenUI Next → Theme shows whether"], saysNot: ["Install GenUI Next"], link: false },
      section("Install GenUI Next to use Sample's background."),
    );
    expect(result.failures.map((f) => f.check)).toEqual([
      'disclosure: says "GenUI Next → Theme shows whether"',
      'disclosure: does not say "Install GenUI Next"',
      "disclosure: no Get GenUI Next link",
    ]);
  });

  it("fails when the section shows a different headline", async () => {
    const { result } = await run({ ...base, timeoutMs: 300, status: "In use: Sample.", link: true }, section("Sample is a theme.", "Not in use."));
    expect(result.failures.map((f) => f.check)).toEqual(["disclosure: headline"]);
  });

  it("waits through a pending section for the expected headline", async () => {
    const { result } = await run({ ...base, timeoutMs: 5000, status: "In use: Sample.", says: ["Sample's background"], link: true }, () => {
      later(300, () => render("pending", "Not in use yet.", "Checking."));
      later(2000, () => render("in-use", "In use: Sample.", "Install GenUI Next to use Sample's background."));
    });
    expect(result.failures).toEqual([]);
    expect(result.timings).toMatchObject({ section: 300, headline: 2000 });
  });

  it.each([
    ["never answers", "hang", "no answer by the timeout"],
    ["fails", "reject", "net::ERR_CONNECTION_REFUSED"],
  ] as const)("fails, naming it, when the settings page %s", async (_name, outcome, actual) => {
    const { result } = await run({ ...base, timeoutMs: 200, status: "In use: Sample.", link: true }, () => outcome);
    expect(result.failures).toEqual([{ check: "disclosure: the settings page loads", expected: "http://bb.test/settings/plugins/genui-theme-default", actual: expect.stringContaining(actual) }]);
  });
});

describe("theme-install section-open and section-await", () => {
  const PLAIN = { status: "In use: Sample Plain.", says: ["Choosing Sample Plain applies its BB colours and keeps your current background and other GenUI Next settings."] };
  /** A new section (a mount, or a remount). */
  const render = (status: string, text: string) => {
    document.body.innerHTML = `<div data-gnx-theme-install="in-use"><p role="status">${status}</p><p>${text}</p></div>`;
  };
  /** The same section's nodes with new words, as React updates them in place. */
  const update = (status: string, text: string) => {
    const [headline, line] = document.querySelectorAll("[data-gnx-theme-install] p");
    headline!.textContent = status;
    line!.textContent = text;
  };
  const SAMPLE = () => render("In use: Sample.", "GenUI Next → Theme shows whether Sample's background applied.");
  const open = () => run({ step: "section-open", pluginId: "genui-theme-default", timeoutMs: 5000 }, () => later(300, SAMPLE));
  /** section-await on the page section-open left; `change` runs on the virtual clock after `since`. */
  const awaitIt = async (change: (() => void) | null, params: Record<string, unknown> = {}) => {
    const since = clock.now;
    change?.();
    return run({ step: "section-await", ...PLAIN, since, timeoutMs: 20_000, ...params }, () => {
      throw new Error("section-await must not navigate");
    });
  };
  afterEach(() => {
    delete (window as { __gnxSectionWatch?: unknown }).__gnxSectionWatch;
  });

  it("section-open opens the theme's settings page and waits for its section", async () => {
    const { result, visited } = await open();
    expect(visited).toEqual(["http://bb.test/settings/plugins/genui-theme-default"]);
    expect(result.failures).toEqual([]);
    expect(result.timings).toMatchObject({ section: 300 });
  });

  it("section-open fails, naming it, when the page has no install section", async () => {
    const { result } = await run({ step: "section-open", pluginId: "genui-theme-default", timeoutMs: 500 }, () => {
      document.body.innerHTML = "<h1>Plugin details</h1>";
    });
    expect(result.failures.map((f) => f.check)).toEqual(["section-open: the theme's install section renders"]);
  });

  it("section-await passes an update in place within the gate, timed from the selection, without navigating", async () => {
    await open();
    const { result, visited } = await awaitIt(() => later(1200, () => update(PLAIN.status, PLAIN.says[0])));
    expect(result.failures).toEqual([]);
    expect(result.timings).toMatchObject({ matched: 1200 });
    expect(visited).toEqual([]);
  });

  it("section-await fails a section that stays stale, or changes only its headline, and one that changes after the gate", async () => {
    await open();
    const stale = await awaitIt(null, { timeoutMs: 2000, gateMs: 1000 });
    expect(stale.result.failures.map((f) => f.check)).toEqual(["section-await: the open section shows the selection"]);
    const headlineOnly = await awaitIt(() => later(100, () => update(PLAIN.status, "GenUI Next → Theme shows whether Sample's background applied.")), { timeoutMs: 2000, gateMs: 1000 });
    expect(headlineOnly.result.failures.map((f) => f.check)).toEqual(["section-await: the open section shows the selection"]);
    update("In use: Sample.", "GenUI Next → Theme shows whether Sample's background applied.");
    const late = await awaitIt(() => later(16_000, () => update(PLAIN.status, PLAIN.says[0])));
    expect(late.result.failures.map((f) => f.check)).toEqual(["section-await: within the 15000 ms gate"]);
    expect(late.result.timings).toMatchObject({ matched: 16_000 });
  });

  it("section-await fails a section that was remounted in the same document", async () => {
    await open();
    const { result } = await awaitIt(() => later(500, () => render(PLAIN.status, PLAIN.says[0])));
    expect(result.failures.map((f) => f.check)).toEqual(["section-await: the section's root is the node section-open marked (not remounted)"]);
  });

  it("section-await fails an update that came by a focus or in another document", async () => {
    await open();
    update(PLAIN.status, PLAIN.says[0]);
    window.dispatchEvent(new Event("focus"));
    const focused = await awaitIt(null);
    expect(focused.result.failures.map((f) => f.check)).toEqual(["section-await: no focus event reached the page"]);
    delete (window as { __gnxSectionWatch?: unknown }).__gnxSectionWatch;
    const reloaded = await awaitIt(null);
    expect(reloaded.result.failures.map((f) => f.check)).toEqual(["section-await: the document section-open marked (no reload or navigation)"]);
  });
});
