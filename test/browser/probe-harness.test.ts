// @vitest-environment jsdom
// The shared probe harness: probes load as the runner loads them (bb-dom.js first), and a stub
// page's evaluate runs its callback as Puppeteer does, rebuilt from its source in the page with only
// its arguments, so a callback that leans on the probe's own scope fails here as it would live.
import { describe, expect, it, vi } from "vitest";
import { loadProbeSource, onFakeClock, runInPage, SLEEP, SLEEP_FAST } from "./probe-harness";

describe("runInPage", () => {
  it("runs a callback from its source, with its arguments, in the page", () => {
    document.body.innerHTML = '<p class="x">one</p><p class="x">two</p>';
    expect(runInPage((sel: string) => document.querySelectorAll(sel).length, ".x")).toBe(2);
    expect(runInPage(() => typeof document)).toBe("object");
  });

  it("fails a callback that reads the probe's scope, as the live page would", () => {
    const fromTheProbe = ".x";
    // A direct call would see fromTheProbe; Puppeteer sends only the source.
    expect(() => runInPage(() => document.querySelectorAll(fromTheProbe).length)).toThrow(ReferenceError);
  });

  it("refuses a function as an argument, which Puppeteer cannot send", () => {
    expect(() => runInPage((f: unknown) => f, () => 1)).toThrow(/a function can't be an evaluate argument/);
  });

  it("evaluates a string as an expression, as Puppeteer does", () => {
    expect(runInPage("1 + 2")).toBe(3);
  });

  it("passes elements through, as an ElementHandle's evaluate does", () => {
    document.body.innerHTML = '<b id="b">hi</b>';
    expect(runInPage((el: Element) => el.id, document.getElementById("b")!)).toBe("b");
  });
});

describe("loadProbeSource", () => {
  it("puts bb-dom.js before the probe, so BB is in the probe's scope, and returns its result", async () => {
    const run = loadProbeSource("const out = typeof BB;\nJSON.stringify({ out, base: BASE, params: PARAMS });", { replace: [] });
    expect(JSON.parse(await run(null, "http://bb.test", { a: 1 }))).toEqual({ out: "object", base: "http://bb.test", params: { a: 1 } });
  });

  it("shortens the probe's sleep by default, and refuses a probe whose sleep text changed", async () => {
    const run = loadProbeSource(`${SLEEP}\nconst t = Date.now(); await sleep(500);\nJSON.stringify(Date.now() - t < 400);`, {});
    expect(JSON.parse(await run(null, "http://bb.test", {}))).toBe(true);
    expect(SLEEP_FAST).toContain("ms / 50");
    expect(() => loadProbeSource("\nJSON.stringify(1);", { replace: [["const missing = 1;", "x"]] })).toThrow(/const missing = 1;/);
  });

  it("passes extra globals by name", async () => {
    const run = loadProbeSource("const seven = EXTRA();\nJSON.stringify(seven);", { replace: [], globals: { EXTRA: () => 7 } });
    expect(JSON.parse(await run(null, "http://bb.test", {}))).toBe(7);
  });
});

describe("onFakeClock", () => {
  it("runs a probe on a fake clock to its end: its sleeps, Date, performance and animation frames move only with that clock", async () => {
    const realStart = Date.now();
    const out = await onFakeClock(async () => {
      const t0 = performance.now();
      const d0 = Date.now();
      let frames = 0;
      const tick = () => {
        frames += 1;
        if (frames < 1000) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
      await new Promise((resolve) => setTimeout(resolve, 10_000));
      return JSON.stringify({ waited: performance.now() - t0, dated: Date.now() - d0, frames });
    });
    const { waited, dated, frames } = JSON.parse(out) as { waited: number; dated: number; frames: number };
    expect(waited).toBeGreaterThanOrEqual(10_000);
    expect(dated).toBeGreaterThanOrEqual(10_000);
    // A frame every 16 ms of the fake clock: about 625 in its 10 s, however long the host took.
    expect(frames).toBeGreaterThan(600);
    expect(Date.now() - realStart).toBeLessThan(10_000);
    expect(vi.isFakeTimers()).toBe(false);
  });

  it("rejects as the probe does, and leaves the real clock in place", async () => {
    await expect(onFakeClock(async () => Promise.reject(new Error("refused")))).rejects.toThrow("refused");
    expect(vi.isFakeTimers()).toBe(false);
  });
});
