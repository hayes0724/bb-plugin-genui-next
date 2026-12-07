// @vitest-environment jsdom
// The theme-install probe against a stub page: the DOM is jsdom and the
// probe's waits are shortened. It checks the probe's own logic (when the
// palette and the background count as visible, and what the theme's section
// must say), not BB, the engine or Chromium. The page's own delays and the
// probe's sleeps are shortened 50 times; the gate and timeout are real time,
// so the gate cases use small real values.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

type Failure = { check: string };
type Result = { pass: boolean; failures: Failure[]; timings?: Record<string, number | null> };

/** Compiles the probe like the runner does, with its waits shortened 50 times. */
function loadProbe(): (browser: unknown, base: string, params: unknown) => Promise<string> {
  let source = readFileSync(join(__dirname, "theme-install.js"), "utf8");
  const sleep = "const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));";
  if (!source.includes(sleep)) throw new Error("the probe's sleep helper changed; update this test");
  source = source.replace(sleep, "const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms / 50));");
  const at = source.lastIndexOf("\nJSON.stringify(");
  const body = `${source.slice(0, at)}\nreturn JSON.stringify(${source.slice(at + "\nJSON.stringify(".length)}`;
  return new Function("browser", "BASE", "PARAMS", `return (async () => {${body}\n})();`) as never;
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
    evaluate: async (fn: (arg: unknown) => unknown, arg: unknown) => fn(arg),
  };
  return { browser: { getPage: async () => page }, visited };
}

const THREAD = "/projects/p1/threads/t1";
const CANVAS = { light: "#eef6f5", dark: "#12201f" };
const later = (ms: number, fn: () => void) => setTimeout(fn, ms / 50);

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
    const { result, visited } = await run({ ...base, since: Date.now(), background: true }, threadPage({ canvasAfter: 1000, imageAfter: 3000 }));
    expect(visited).toEqual([`http://bb.test${THREAD}`]);
    expect(result.failures).toEqual([]);
    expect(result.pass).toBe(true);
    expect(result.timings!.colours).toBeGreaterThan(0);
    expect(result.timings!.background).toBeGreaterThanOrEqual(result.timings!.colours!);
  });

  it("fails the gate when the background shows only after it", async () => {
    const { result } = await run({ ...base, since: Date.now(), background: true, gateMs: 60, timeoutMs: 1000 }, threadPage({ canvasAfter: 0, imageAfter: 10_000 }));
    expect(result.pass).toBe(false);
    expect(result.failures.map((f) => f.check)).toEqual(["visible: the background shows within the gate"]);
  });

  it("fails when the background never shows, and names it", async () => {
    const { result } = await run({ ...base, since: Date.now(), background: true, gateMs: 200, timeoutMs: 300 }, threadPage({ canvasAfter: 500, imageAfter: null }));
    expect(result.pass).toBe(false);
    expect(result.failures.map((f) => f.check)).toContain("visible: the background shows");
    expect(result.timings!.background).toBeNull();
  });

  it("with the engine absent: colours only, and no background after the settle", async () => {
    const colours = await run({ ...base, since: Date.now(), background: false }, threadPage({ canvasAfter: 500, imageAfter: null }));
    expect(colours.result.failures).toEqual([]);
    const stray = await run({ ...base, since: Date.now(), background: false }, threadPage({ canvasAfter: 500, imageAfter: 800 }));
    expect(stray.result.failures.map((f) => f.check)).toEqual(["visible: no background (colours only)"]);
  });

  it("fails when the palette's colours never apply", async () => {
    const { result } = await run({ ...base, since: Date.now(), background: false, gateMs: 200, timeoutMs: 300 }, threadPage({ canvasAfter: null, imageAfter: null }));
    expect(result.failures.map((f) => f.check)).toContain("visible: the palette's colours apply");
  });

  it("fails on a page that shows BB's default canvas, not the palette's", async () => {
    const { result } = await run(
      { ...base, since: Date.now(), background: false, gateMs: 200, timeoutMs: 300 },
      threadPage({ canvasAfter: 0, imageAfter: null, canvas: DEFAULT_CANVAS }),
    );
    expect(result.failures.map((f) => f.check)).toEqual(["visible: the palette's colours apply"]);
    expect(result.timings!.colours).toBeNull();
  });

  it("fails the gate when the colours apply only after it", async () => {
    const { result } = await run({ ...base, since: Date.now(), background: false, gateMs: 60, timeoutMs: 1000 }, threadPage({ canvasAfter: 10_000, imageAfter: null }));
    expect(result.failures.map((f) => f.check)).toEqual(["visible: the palette's colours apply within the gate"]);
    expect(result.timings!.colours).toBeGreaterThan(60);
  });

  it("does not count media in an engine layer outside the thread panel", async () => {
    const { result } = await run(
      { ...base, since: Date.now(), background: true, gateMs: 200, timeoutMs: 300 },
      threadPage({ canvasAfter: 0, imageAfter: 0, outsidePanel: true }),
    );
    expect(result.failures.map((f) => f.check)).toEqual(["visible: the background shows"]);
  });

  it.each([
    ["an image", false],
    ["a video", true],
  ])("counts %s only once it can be seen", async (_name, video) => {
    const params = { ...base, since: Date.now(), background: true, gateMs: 200, timeoutMs: 300 };
    const unloaded = await run(params, threadPage({ canvasAfter: 0, imageAfter: 0, loaded: false, video }));
    expect(unloaded.result.failures.map((f) => f.check)).toEqual(["visible: the background shows"]);
    const loaded = await run({ ...params, since: Date.now() }, threadPage({ canvasAfter: 0, imageAfter: 0, video }));
    expect(loaded.result.failures).toEqual([]);
  });

  it.each([
    ["never answers", "hang", "no answer by the timeout"],
    ["fails", "reject", "net::ERR_CONNECTION_REFUSED"],
  ] as const)("fails, naming it, when the page %s", async (_name, outcome, actual) => {
    const { result } = await run({ ...base, since: Date.now(), background: false, gateMs: 100, timeoutMs: 200 }, () => outcome);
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
    await expect(loadProbe()(browser, "http://bb.test", { ...base, since: Date.now(), background: false, ...wrong })).rejects.toThrow(/PARAMS/);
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
      later(25_000, () => render("in-use", "In use: Sample.", "Install GenUI Next to use Sample's background."));
    });
    expect(result.failures).toEqual([]);
    expect(result.timings!.headline).toBeGreaterThanOrEqual(result.timings!.section!);
  });

  it.each([
    ["never answers", "hang", "no answer by the timeout"],
    ["fails", "reject", "net::ERR_CONNECTION_REFUSED"],
  ] as const)("fails, naming it, when the settings page %s", async (_name, outcome, actual) => {
    const { result } = await run({ ...base, timeoutMs: 200, status: "In use: Sample.", link: true }, () => outcome);
    expect(result.failures).toEqual([{ check: "disclosure: the settings page loads", expected: "http://bb.test/settings/plugins/genui-theme-default", actual: expect.stringContaining(actual) }]);
  });
});
