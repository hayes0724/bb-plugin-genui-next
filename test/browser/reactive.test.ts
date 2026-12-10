// @vitest-environment jsdom
// The reactive probe against a stub page: the DOM is jsdom, and a small model
// plays the fence (keys, exact entry, kept value, announcements) and scripts
// requests. It checks the probe's own logic (its steps, the DOM allowlist, a
// request while the slider changes, a value lost on reload), not BB,
// Chromium or the fence itself.
import { afterEach, describe, expect, it } from "vitest";
import { BB, replyPage } from "./bb-page";
import { loadProbe, runInPage } from "./probe-harness";

const BASE = "http://127.0.0.1:41000";
const DAEMON = "http://127.0.0.1:41001";

type Result = { pass: boolean; failures: Array<{ check: string }>; steps: Record<string, unknown>; requests: { duringChanges: Array<{ kind: string }>; realtimeDuringChanges: number } };

/** Compiles the probe like the runner does, with its waits shortened 50 times. */

interface Model {
  /** The Metric's text for a value. */
  metric?: (value: number) => string;
  /** Whether the value survives a reload. */
  keeps?: boolean;
  /** Extra markup inside the rendered fence. */
  extra?: string;
  /** Requests made on each key press. */
  onKey?: string[];
}

/** A page whose fence follows `model`. */
function stubBrowser(model: Model) {
  const listeners = new Set<(request: unknown) => void>();
  const emit = (url: string) => {
    for (const listener of listeners) listener({ url: () => url, resourceType: () => "fetch" });
  };
  const metric = model.metric ?? ((v: number) => `${v * 2}%`);
  let kept = 40;
  let value = 40;
  let announced = "";
  let draft: string | null = null;
  let focused: "range" | "field" | null = null;
  // The reply's fence in a captured thread page (replyPage), loaded on a navigation or reload; a
  // change in between redraws only the fence, where BB mounts it.
  const draw = (load = false) => {
    const fence =
      `<div data-gnx-fence="" data-gnx-fence-state="rendered"><section data-gnx-fence-view="core.card"><header><h3>Volume</h3></header>` +
      `<div data-gnx-fence-view="interactive.slider"><label for="r">Level</label><div><input id="r" type="range" min="0" max="100" step="5" value="${value}">` +
      `<input type="text" inputmode="decimal" aria-label="Level, exact value" value="${draft ?? value}"></div></div>` +
      `<div data-gnx-fence-view="interactive.metric"><span>Doubled</span><span>${metric(value)}</span></div>${model.extra ?? ""}</section>` +
      `<div role="status" aria-live="polite" data-gnx-fence-announce="">${announced}</div></div>`;
    const mount = load ? null : document.querySelector(BB.fenceMount!.css);
    if (mount === null) replyPage(fence);
    else mount.innerHTML = fence;
  };
  const set = (next: number) => {
    value = next;
    kept = model.keeps === false ? kept : next;
    announced = `Doubled, ${metric(value)}`;
    draw();
  };
  const page = {
    on: (event: string, listener: (request: unknown) => void) => event === "request" && listeners.add(listener),
    off: (event: string, listener: (request: unknown) => void) => event === "request" && listeners.delete(listener),
    goto: async () => draw(true),
    reload: async () => {
      value = kept;
      announced = "";
      draft = null;
      emit(`${BASE}/projects/p/threads/t`);
      draw(true);
    },
    evaluate: async (fn: (...args: unknown[]) => unknown, ...args: unknown[]) => runInPage(fn, ...args),
    focus: async (selector: string) => void (focused = selector.includes("range") ? "range" : "field"),
    click: async (selector: string) => void (focused = selector.includes("range") ? "range" : "field"),
    keyboard: {
      press: async (key: string) => {
        for (const url of model.onKey ?? []) emit(url);
        if (focused === "range" && key === "ArrowRight") set(Math.min(100, value + 5));
        else if (focused === "range" && key === "End") set(100);
        else if (focused === "field" && key === "Enter" && draft !== null) {
          const next = Number(draft);
          draft = null;
          set(next);
        }
      },
      type: async (text: string) => {
        draft = text;
        draw();
      },
    },
  };
  return { browser: { getPage: async () => page }, listeners, emit };
}

async function run(model: Model = {}) {
  const { browser, listeners } = stubBrowser(model);
  const result = JSON.parse(await loadProbe("reactive")(browser, BASE, { path: "/projects/p/threads/t", timeoutMs: 300, settleMs: 50, stepMs: 200 })) as Result;
  return { result, listeners };
}

const checks = (result: Result) => result.failures.map((f) => f.check);

afterEach(() => {
  document.body.innerHTML = "";
});

describe("reactive probe", () => {
  it("passes when keys and exact entry move the Metric, each is announced, and the value survives a reload", async () => {
    const { result, listeners } = await run({ onKey: [`${DAEMON}/status`] });
    expect(checks(result)).toEqual([]);
    expect(result.pass).toBe(true);
    expect(Object.keys(result.steps)).toEqual(["rendered", "arrow", "end", "exact", "reloaded"]);
    expect(result.requests.duringChanges).toEqual([]);
    expect(result.requests.realtimeDuringChanges).toBeGreaterThan(0);
    expect(listeners.size).toBe(0);
  });

  it("fails when the Metric does not follow the Slider", async () => {
    const { result } = await run({ metric: () => "80%" });
    expect(checks(result)).toEqual([
      'arrow: the fence shows {"range":"45","field":"45","metric":"90%","announced":"Doubled, 90%"}',
      'end: the fence shows {"range":"100","field":"100","metric":"200%","announced":"Doubled, 200%"}',
      'exact: the fence shows {"range":"55","field":"55","metric":"110%","announced":"Doubled, 110%"}',
      'reloaded: the fence shows {"range":"55","field":"55","metric":"110%","announced":""}',
    ]);
  });

  it("fails when the value is lost on reload", async () => {
    const { result } = await run({ keeps: false });
    expect(checks(result)).toEqual(['reloaded: the fence shows {"range":"55","field":"55","metric":"110%","announced":""}']);
  });

  it("fails on a request while the slider changes", async () => {
    const { result } = await run({ onKey: [`${BASE}/api/v1/plugins/genui-next/rpc/genui.activeSet`] });
    expect(checks(result)).toEqual(["no request while the slider changed, other than the daemon's status poll"]);
    // One per key press: ArrowRight, End and Enter.
    expect(result.requests.duringChanges.map((r) => r.kind)).toEqual(["server", "server", "server"]);
  });

  it("fails when the fence holds an element or attribute outside the allowlist", async () => {
    const { result } = await run({ extra: '<button style="color:red">x</button>' });
    expect(checks(result)).toEqual(["the rendered fence uses only the allowed elements and attributes"]);
  });

  it("fails when no reactive fence renders", async () => {
    const { browser } = stubBrowser({});
    const page = await browser.getPage();
    page.goto = async () => void replyPage("");
    const result = JSON.parse(await loadProbe("reactive")(browser, BASE, { path: "/projects/p/threads/t", timeoutMs: 100, settleMs: 10, stepMs: 100 })) as Result;
    expect(result.pass).toBe(false);
    expect(checks(result)[0]).toMatch(/^rendered: /);
  });
});
