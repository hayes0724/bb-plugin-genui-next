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

/** A page whose goto runs `onGoto` (the app rendering after a delay) and whose evaluate runs in jsdom. */
function stubBrowser(onGoto: (url: string) => void) {
  const visited: string[] = [];
  const page = {
    goto: async (url: string) => {
      visited.push(url);
      onGoto(url);
    },
    evaluate: async (fn: (arg: unknown) => unknown, arg: unknown) => fn(arg),
  };
  return { browser: { getPage: async () => page }, visited };
}

const THREAD = "/projects/p1/threads/t1";
const CANVAS = { light: "#eef6f5", dark: "#12201f" };
const later = (ms: number, fn: () => void) => setTimeout(fn, ms / 50);

function threadPage({ canvasAfter, imageAfter }: { canvasAfter: number | null; imageAfter: number | null }) {
  return () => {
    document.documentElement.className = "light";
    document.body.innerHTML = '<div id="thread-detail-timeline-panel"></div>';
    if (canvasAfter !== null) later(canvasAfter, () => document.documentElement.style.setProperty("--canvas", CANVAS.light));
    if (imageAfter !== null) {
      later(imageAfter, () => {
        const layer = document.createElement("div");
        layer.className = "gnx-bg-layer";
        layer.innerHTML = '<img src="/api/v1/plugins/genui-next/http/background/media?id=abc">';
        document.getElementById("thread-detail-timeline-panel")!.append(layer);
      });
    }
  };
}

afterEach(() => {
  document.documentElement.removeAttribute("style");
  document.documentElement.className = "";
  document.body.innerHTML = "";
});

const run = async (params: Record<string, unknown>, onGoto: (url: string) => void) => {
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
});

describe("theme-install disclosure", () => {
  const section = (text: string) => () => {
    later(300, () => {
      document.body.innerHTML = `<div data-gnx-theme-install="in-use"><p role="status">In use: Sample.</p><p>${text}</p><a href="https://github.com/hayes0724/bb-plugin-genui-next">Get GenUI Next</a></div>`;
    });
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
});
