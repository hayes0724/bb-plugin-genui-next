// @vitest-environment jsdom
// The theme-selection probe against a stub page: the DOM is jsdom, the
// plugin's RPC is a scripted fetch, and the probe's sleeps are shortened 50
// times. It checks the probe's own verdicts (when a selection counts as
// matched, event or poll, a hover as writing, a Retry as folding), not BB,
// the engine or Chromium. Deadlines are real time, so those cases use small
// real values.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

type Failure = { check: string; actual?: unknown };
type Result = { pass: boolean; failures: Failure[]; [key: string]: unknown };
type Leaf = { value?: unknown; source?: string; base?: unknown; preset?: unknown; edit?: unknown };
type Status = { identity: string | null; phase: string; reason?: string; path?: string; revision: number; activationRev: number; seq: number; appliedAt?: number; memory: { phase: string; observedThemeId: string | null; hold: null; lastRun?: { cause: string; followUp: boolean; identity: string; at: number } | null }; leaves: Record<string, Leaf>; retry: null; assets: Record<string, unknown>; unsupported: string[] };

const BASE = location.origin;

/** Compiles the probe like the runner does, with its sleeps shortened 50 times. */
function loadProbe(): (browser: unknown, base: string, params: unknown) => Promise<string> {
  let source = readFileSync(join(__dirname, "theme-selection.js"), "utf8");
  const sleep = "const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));";
  if (!source.includes(sleep)) throw new Error("the probe's sleep helper changed; update this test");
  source = source.replace(sleep, "const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms / 50));");
  const at = source.lastIndexOf("\nJSON.stringify(");
  const body = `${source.slice(0, at)}\nreturn JSON.stringify(${source.slice(at + "\nJSON.stringify(".length)}`;
  return new Function("browser", "BASE", "PARAMS", `return (async () => {${body}\n})();`) as never;
}

/** Element handles over jsdom elements, as puppeteer's page.$$ gives them. */
const handle = (element: Element) => ({
  evaluate: async (fn: (element: Element) => unknown) => fn(element),
  hover: async () => element.dispatchEvent(new Event("pointerenter")),
  click: async () => (element as HTMLElement).click(),
});

function stubBrowser(onGoto: (url: string) => void = () => {}) {
  const visited: string[] = [];
  const page = {
    goto: async (url: string) => {
      visited.push(url);
      onGoto(url);
    },
    reload: async () => {},
    // A real click: BB's menu button opens on pointer down, which a DOM click() does not send.
    click: async (selector: string) => document.querySelector(selector)!.dispatchEvent(new Event("pointerdown")),
    evaluate: async (fn: (arg: unknown) => unknown, arg: unknown) => fn(arg),
    $$: async (selector: string) => [...document.querySelectorAll(selector)].map(handle),
    keyboard: { press: async (key: string) => document.dispatchEvent(new KeyboardEvent("keydown", { key })) },
  };
  return { browser: { getPage: async () => page }, visited };
}

/** The plugin's RPC: theme.status answers `status()`, background.updateSettings and theme.retry call their handlers. */
function stubRpc(handlers: { status: () => Status; update?: (input: Record<string, unknown>) => void; retry?: () => void }) {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init: { body: string }) => {
    const method = url.slice(url.lastIndexOf("/") + 1);
    calls.push(method);
    if (method === "background.updateSettings") handlers.update?.(JSON.parse(init.body));
    if (method === "theme.retry") handlers.retry?.();
    return { json: async () => ({ ok: true, result: handlers.status() }) };
  });
  return calls;
}

const run = async (params: Record<string, unknown>, onGoto?: (url: string) => void) => {
  const { browser, visited } = stubBrowser(onGoto);
  return { result: JSON.parse(await loadProbe()(browser, BASE, params)) as Result, visited };
};

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
  document.body.removeAttribute("style");
});

const DAWN = { "background.enabled": true, "background.scope": "all", "background.opacity": 0.9, "background.glass": 0.2, "background.fit": "cover" };
const preset = (leaves: Record<string, unknown>): Record<string, Leaf> =>
  Object.fromEntries(Object.entries(leaves).map(([path, value]) => [path, { value, source: "preset", preset: value }]));
const status = (over: Partial<Status>): Status => ({
  identity: "theme-fixture-dusk:dusk",
  phase: "applied",
  revision: 5,
  activationRev: 4,
  seq: 9,
  memory: { phase: "idle", observedThemeId: "dusk", hold: null },
  leaves: {},
  retry: null,
  assets: {},
  unsupported: [],
  ...over,
});

/** A selection of dawn committed at `since`: observed after `observeMs`, applied (leaves matching) after `applyMs`. */
const selecting = (since: number, observeMs: number, applyMs: number, applied: Record<string, Leaf> = preset(DAWN)) => () => {
  const at = Date.now() - since;
  if (at < observeMs) return status({});
  if (at < applyMs) return status({ identity: "theme-fixture-dawn:dawn", phase: "running", memory: { phase: "running", observedThemeId: "dawn", hold: null } });
  return status({ identity: "theme-fixture-dawn:dawn", appliedAt: since + applyMs, revision: 6, activationRev: 6, memory: { phase: "idle", observedThemeId: "dawn", hold: null }, leaves: applied });
};

describe("theme-selection await", () => {
  const want = { phase: "applied", identity: "theme-fixture-dawn:dawn", leaves: DAWN };

  it("passes when every preset leaf matches within the deadline, and records an early apply as the event", async () => {
    const since = Date.now();
    stubRpc({ status: selecting(since, 20, 60) });
    const { result } = await run({ step: "await", since, expect: want, eventMs: 100, deadlineMs: 2000 });
    expect(result.failures).toEqual([]);
    expect([result.wake, result.wakeBasis]).toEqual(["event", "applied"]);
    const timings = result.timings as Record<string, number>;
    expect(timings.observed).toBeGreaterThanOrEqual(20);
    expect(timings.matched).toBeGreaterThanOrEqual(60);
    expect(timings.applied).toBe(60);
  });

  it("classifies on the server's apply time: a late apply is a poll; and fails a match after the deadline", async () => {
    const since = Date.now();
    stubRpc({ status: selecting(since, 120, 160) });
    const { result } = await run({ step: "await", since, expect: want, eventMs: 40, deadlineMs: 100 });
    expect(result.wake).toBe("poll");
    expect(result.wakeBasis).toBe("applied");
    expect(result.failures.map((f) => f.check)).toEqual(["applied theme-fixture-dawn:dawn within 100 ms"]);
  });

  it("without an apply time, an early observation is the event and a late one is unknown", async () => {
    for (const [observeMs, wake] of [[0, "event"], [80, "unknown"]] as const) {
      const since = Date.now();
      const plain = { phase: "plain", identity: "theme-fixture-dawn:plugin:theme-fixture-dawn:dawn-plain" };
      stubRpc({ status: () => (Date.now() - since < observeMs ? status({}) : status({ ...plain, memory: { phase: "idle", observedThemeId: "plugin:theme-fixture-dawn:dawn-plain", hold: null } })) });
      const { result } = await run({ step: "await", since, expect: plain, eventMs: 40 });
      expect(result.failures).toEqual([]);
      expect([result.wake, result.wakeBasis]).toEqual([wake, "observed"]);
    }
  });

  it("does not count a leaf from another layer, or a wrong value, as matched", async () => {
    for (const leaf of [{ value: 0.2, source: "base" }, { value: 0.3, source: "preset" }]) {
      const since = Date.now();
      stubRpc({ status: selecting(since, 0, 0, { ...preset(DAWN), "background.glass": leaf }) });
      const { result } = await run({ step: "await", since, expect: want, timeoutMs: 100 });
      expect(result.failures).toEqual([expect.objectContaining({ check: "applied theme-fixture-dawn:dawn within 100 ms", actual: `background.glass ${leaf.value} from ${leaf.source}` })]);
    }
  });

  it("wants an edited leaf from the edit and the rest from the preset", async () => {
    const edited = { ...preset(DAWN), "background.glass": { value: 0.45, source: "edit", preset: 0.2, edit: 0.45 } };
    let since = Date.now();
    stubRpc({ status: selecting(since, 0, 0, edited) });
    expect((await run({ step: "await", since, expect: { ...want, edits: { "background.glass": 0.45 } }, timeoutMs: 100 })).result.failures).toEqual([]);
    since = Date.now();
    stubRpc({ status: selecting(since, 0, 0, preset(DAWN)) });
    const lost = (await run({ step: "await", since, expect: { ...want, edits: { "background.glass": 0.45 } }, timeoutMs: 100 })).result;
    expect(lost.failures[0]?.actual).toBe("background.glass 0.2 from preset");
  });

  it("wants a failure with a reason and a path, and no preset leaf", async () => {
    const failed = { phase: "failed", identity: "theme-fixture-dusk:dusk-malformed", path: true };
    const base = { identity: "theme-fixture-dusk:dusk-malformed", phase: "failed", reason: "invalid_preset" };
    for (const [over, why] of [
      [{ path: "settings.background.glass" }, null],
      [{}, "no path"],
      [{ path: "settings.background.glass", leaves: preset({ "background.glass": 0.7 }) }, "background.glass still from the preset"],
    ] as const) {
      stubRpc({ status: () => status({ ...base, ...over }) });
      const { result } = await run({ step: "await", since: Date.now(), expect: failed, timeoutMs: 100 });
      expect(result.failures.map((f) => f.actual ?? null)).toEqual(why === null ? [] : [why]);
    }
  });

  it("status and edit open the Theme view first too when the page is on another origin", async () => {
    let glass: Leaf = { value: 0.2, source: "preset" };
    stubRpc({ status: () => status({ leaves: { "background.glass": glass } }), update: (input) => (glass = { value: input.glass, source: "edit" }) });
    for (const params of [{ step: "status" }, { step: "edit", path: "background.glass", value: 0.45 }]) {
      const { browser, visited } = stubBrowser();
      const result = JSON.parse(await loadProbe()(browser, "http://bb.test", params)) as Result;
      expect(visited).toEqual(["http://bb.test/settings/plugins/genui-next"]);
      expect(result.failures).toEqual([]);
    }
  });

  it("asserts the run's cause when asked: the last run is for the palette and its cause is one allowed", async () => {
    const dawn = want.identity;
    const cases = [
      [{ cause: "event:system:config-changed", followUp: false, identity: dawn }, null],
      [{ cause: "poll", followUp: false, identity: dawn }, "the last run's cause"],
      [{ cause: "event:system:config-changed", followUp: false, identity: "theme-fixture-dusk:plugin:theme-fixture-dusk:dusk" }, "the last run's palette"],
      [null, "the last run's palette"],
    ] as const;
    for (const [lastRun, failed] of cases) {
      const since = Date.now();
      const applied = selecting(since, 0, 0);
      stubRpc({ status: () => {
        const s = applied();
        return { ...s, memory: { ...s.memory, lastRun: lastRun === null ? null : { ...lastRun, at: since + 5 } } };
      } });
      const { result } = await run({ step: "await", since, expect: { ...want, cause: ["event:system:config-changed", "event:system:changed"] }, timeoutMs: 100 });
      expect(result.failures.map((f) => f.check)).toEqual(failed === null ? [] : [failed]);
      expect(result.lastRun).toEqual(lastRun === null ? null : { ...lastRun, at: since + 5 });
    }
  });

  it("refuses a run for the palette that started before the selection, and takes runAfter as the bound", async () => {
    const since = Date.now();
    const applied = selecting(since, 0, 0);
    const withRun = (at: number) => () => {
      const s = applied();
      return { ...s, memory: { ...s.memory, lastRun: { cause: "event:system:config-changed", followUp: false, identity: want.identity, at } } };
    };
    stubRpc({ status: withRun(since - 50) });
    const stale = (await run({ step: "await", since, expect: { ...want, cause: "event:system:config-changed" }, timeoutMs: 100 })).result;
    expect(stale.failures.map((f) => f.check)).toEqual(["the last run started after the selection"]);
    stubRpc({ status: withRun(since - 50) });
    const bounded = (await run({ step: "await", since, expect: { ...want, cause: "event:system:config-changed", runAfter: since - 100 }, timeoutMs: 100 })).result;
    expect(bounded.failures).toEqual([]);
  });

  it("opens the Theme view first when the page is on another origin", async () => {
    const since = Date.now();
    stubRpc({ status: selecting(since, 0, 0) });
    const { browser, visited } = stubBrowser();
    const result = JSON.parse(await loadProbe()(browser, "http://bb.test", { step: "await", since, expect: want, timeoutMs: 100 })) as Result;
    expect(visited).toEqual(["http://bb.test/settings/plugins/genui-next"]);
    expect(result.failures).toEqual([]);
  });
});

/** BB's Appearance page: the Palette button and its menu; hovering an item paints its canvas, Escape puts the resting one back. */
function appearancePage({ preview = true, onSelect }: { preview?: boolean; onSelect?: (name: string) => void } = {}) {
  document.body.style.backgroundColor = "rgb(1, 1, 1)";
  document.body.innerHTML = '<button aria-label="Palette">Fixture Dawn</button>';
  const button = document.querySelector("button")!;
  button.addEventListener("pointerdown", () => {
    const menu = document.createElement("div");
    menu.setAttribute("role", "menu");
    for (const [name, plugin, colour] of [["Default", null, "rgb(9, 9, 9)"], ["Fixture Dawn", "theme-fixture-dawn", "rgb(1, 1, 1)"], ["Fixture Dawn Plain", "theme-fixture-dawn", "rgb(2, 2, 2)"], ["Fixture Dusk", "theme-fixture-dusk", "rgb(3, 3, 3)"]] as const) {
      const item = document.createElement("div");
      item.setAttribute("role", "menuitem");
      item.innerHTML = plugin === null ? name : `${name}<span>(${plugin})</span>`;
      if (preview) item.addEventListener("pointerenter", () => (document.body.style.backgroundColor = colour));
      item.addEventListener("click", () => {
        onSelect?.(name);
        menu.remove();
      });
      menu.append(item);
    }
    document.body.append(menu);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    document.querySelector('[role="menu"]')?.remove();
    document.body.style.backgroundColor = "rgb(1, 1, 1)";
  });
}

describe("theme-selection picker", () => {
  const hover = { step: "picker-hover", hover: ["Fixture Dusk", "Fixture Dawn Plain"], dwellMs: 50 };

  it("passes a hover that previews and writes nothing, telling Fixture Dawn from Fixture Dawn Plain", async () => {
    appearancePage();
    stubRpc({ status: () => status({}) });
    const { result } = await run(hover);
    expect(result.failures).toEqual([]);
    expect(result.previews).toEqual([
      { name: "Fixture Dusk", canvas: "rgb(3, 3, 3)" },
      { name: "Fixture Dawn Plain", canvas: "rgb(2, 2, 2)" },
    ]);
  });

  it("fails a hover that writes, and one that never previews", async () => {
    appearancePage();
    let seq = 9;
    stubRpc({ status: () => status({ seq: seq++ }) });
    const wrote = (await run(hover)).result;
    expect(wrote.failures.map((f) => f.check)).toEqual(["hovering writes nothing: seq"]);

    document.body.innerHTML = "";
    appearancePage({ preview: false });
    stubRpc({ status: () => status({}) });
    const still = (await run(hover)).result;
    expect(still.failures.map((f) => f.check)).toEqual(["hovering previews a palette"]);
  });

  it("selects a palette by its name and returns the time right before the click", async () => {
    const selected: string[] = [];
    appearancePage({ onSelect: (name) => selected.push(name) });
    stubRpc({ status: () => status({}) });
    const before = Date.now();
    const { result } = await run({ step: "picker-select", name: "Fixture Dawn" });
    expect(result.failures).toEqual([]);
    expect(selected).toEqual(["Fixture Dawn"]);
    expect(result.since).toBeGreaterThanOrEqual(before);
  });

  it("reaches the Appearance page through the Theme view's link", async () => {
    stubRpc({ status: () => status({}) });
    const { result, visited } = await run({ step: "picker-select", name: "Fixture Dusk" }, (url) => {
      if (url.endsWith("/settings/plugins/genui-next")) document.body.innerHTML = '<div data-gnx-theme-view=""><a href="/settings/appearance">Change in Appearance</a></div>';
      else appearancePage();
    });
    expect(visited).toEqual([`${BASE}/settings/plugins/genui-next`, `${BASE}/settings/appearance`]);
    expect(result.failures).toEqual([]);
  });
});

describe("theme-selection receipt", () => {
  it("reads a theme package's receipt from its own install.status", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      urls.push(url);
      return { json: async () => ({ ok: true, result: { receipt: { attemptedAt: "2026-12-07T00:00:00.000Z", finishedAt: "2026-12-07T00:00:00.400Z" } } }) };
    });
    const { result } = await run({ step: "receipt", pluginId: "theme-fixture-dawn" });
    expect(urls).toEqual(["/api/v1/plugins/theme-fixture-dawn/rpc/install.status"]);
    expect(result.receipt).toEqual({ attemptedAt: "2026-12-07T00:00:00.000Z", finishedAt: "2026-12-07T00:00:00.400Z" });
  });
});

describe("theme-selection edit and retry", () => {
  it("edit writes the leaf through background.updateSettings and wants it shown as an edit", async () => {
    let glass: Leaf = { value: 0.2, source: "preset" };
    const calls = stubRpc({ status: () => status({ leaves: { "background.glass": glass } }), update: (input) => (glass = { value: input.glass, source: "edit" }) });
    const { result } = await run({ step: "edit", path: "background.glass", value: 0.45 });
    expect(calls).toContain("background.updateSettings");
    expect(result.failures).toEqual([]);
  });

  /** The Theme view with a failed theme: Retry calls theme.retry. */
  const failedView = () => {
    document.body.innerHTML = '<div data-gnx-theme-view=""><header><p role="status">Fixture Dusk Malformed could not be applied: settings.background.glass</p><button>Retry</button></header></div>';
    document.querySelector("button")!.addEventListener("click", () => void fetch("/api/v1/plugins/genui-next/rpc/theme.retry", { method: "POST", body: "null" } as never));
  };
  const failed = (base: number) =>
    status({ identity: "theme-fixture-dusk:dusk-malformed", phase: "failed", reason: "invalid_preset", path: "settings.background.glass", leaves: { "background.glass": { value: base, source: "base", base } } });

  it("passes a Retry that still fails, shows no preset and folds nothing into base", async () => {
    let retried = false;
    const calls = stubRpc({ status: () => failed(0.3), retry: () => (retried = true) });
    const { result } = await run({ step: "retry" }, failedView);
    expect(retried).toBe(true);
    expect(calls).toContain("theme.retry");
    expect(result.failures).toEqual([]);
  });

  it("fails a Retry that folds the preset's value into base", async () => {
    let base = 0.3;
    stubRpc({ status: () => failed(base), retry: () => (base = 0.7) });
    const { result } = await run({ step: "retry" }, failedView);
    expect(result.failures.map((f) => f.check)).toEqual(["Retry folds nothing into base"]);
  });
});
