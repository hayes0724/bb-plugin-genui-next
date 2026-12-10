// @vitest-environment jsdom
// The fence-stream probe against a stub page: the DOM is jsdom, each
// navigation plays a scripted timeline of frames and fence-record writes,
// and page errors are scripted. It checks the probe's own logic (what counts
// as streaming, growing, closed and settled once, and which writes count),
// not BB, the scripted agent or the fence itself.
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BB, replyPage } from "./bb-page";
import { loadProbe, runInPage } from "./probe-harness";

const BASE = "http://127.0.0.1:41000";
const PREFIX = "gnx.fence.v1:";
const OLD_KEY = "m-old#openui-lang#0";
const NEW_KEY = "m-new#openui-lang#0";
const CODE = "245:g6aawknjhy";
const OLD_CODE = "198:mowsp15qg6";
const MARKER = "Fourth line closes the card.";

type Failure = { check: string };
type Result = { pass: boolean; failures: Failure[]; [key: string]: unknown };

/** Compiles the probe like the runner does, with its waits shortened 50 times. */

// ---- Frames as the fence draws them, sized for the stubbed layout. ----------
const sized = (h: number, w = 700) => `data-test-w="${w}" data-test-h="${h}"`;
const placeholder = () => `<div data-gnx-fence-frame="" data-gnx-fence-status="streaming" ${sized(40)}><div data-gnx-fence="" data-gnx-fence-placeholder="" aria-busy="true"></div></div>`;
const card = (status: string, lines: string[], h = 40 + 20 * lines.length) =>
  `<div data-gnx-fence-frame="" data-gnx-fence-status="${status}" ${sized(h)}><div data-gnx-fence="" data-gnx-fence-state="rendered"><h3>Stream check</h3>${lines.map((line) => `<p>${line}</p>`).join("")}</div></div>`;
/** A reply's fence frames, shown in a captured thread page where BB mounts a fence (replyPage). */
const thread = (...frames: string[]) => frames.join("");
const LINES = ["First line arrives.", "Second line arrives.", "Third line arrives.", MARKER];
const recordOf = (code: string, heights: Array<[number, number]>) => JSON.stringify({ v: 1, at: 1, code, heights, state: {} });

// ---- The stub browser. ------------------------------------------------------
interface Page {
  show(html: string): void;
  after(ms: number, fn: () => void): void;
  /** What the app writes: a fence record, through localStorage as the fence memory does. */
  write(key: string, value: string): void;
  remove(key: string): void;
  error(message: string): void;
}
type Script = (page: Page) => void;

function stubBrowser(script: Script) {
  const listeners = { pageerror: new Set<(arg: unknown) => void>() };
  const beforeLoad = new Map<string, string>();
  let next = 0;
  const timers: ReturnType<typeof setTimeout>[] = [];
  const control: Page = {
    // The thread page loads once per navigation; then, as BB does while a fence streams, only the
    // reply's fence mount changes.
    show: (html) => {
      const mount = document.querySelector(BB.fenceMount!.css);
      if (mount === null) replyPage(html);
      else mount.innerHTML = html;
    },
    after: (ms, fn) => void timers.push(setTimeout(fn, ms)),
    write: (key, value) => localStorage.setItem(PREFIX + key, value),
    remove: (key) => localStorage.removeItem(PREFIX + key),
    error: (message) => listeners.pageerror.forEach((listener) => listener(new Error(message))),
  };
  const page = {
    on: (event: keyof typeof listeners, listener: (arg: unknown) => void) => listeners[event]?.add(listener),
    off: (event: keyof typeof listeners, listener: (arg: unknown) => void) => listeners[event]?.delete(listener),
    goto: async () => {
      timers.splice(0).forEach(clearTimeout);
      document.body.innerHTML = "";
      for (const source of beforeLoad.values()) (0, eval)(source);
      script(control);
      await new Promise((resolve) => setTimeout(resolve, 5));
    },
    evaluate: async (fn: string | ((...args: unknown[]) => unknown), ...args: unknown[]) => runInPage(fn, ...args),
    evaluateOnNewDocument: async (source: string) => {
      const identifier = String(++next);
      beforeLoad.set(identifier, source);
      return { identifier };
    },
    removeScriptToEvaluateOnNewDocument: async (identifier: string) => void beforeLoad.delete(identifier),
  };
  return { browser: { getPage: async () => page }, beforeLoad, stop: () => timers.splice(0).forEach(clearTimeout) };
}

const PARAMS = { path: "/projects/p/threads/t", code: CODE, marker: MARKER, timeoutMs: 2000, quietMs: 10_000 };
let stops: Array<() => void> = [];
/** The clocks the stub, the probe and its watcher read: all fake, so time moves only when run() moves it. */
const CLOCKS = ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance", "requestAnimationFrame", "cancelAnimationFrame"] as const;
/** One animation frame of the fake clock: the watcher samples the fence on each. */
const FRAME_MS = 16;
/**
 * Runs the probe on a fake clock, one animation frame at a time until it returns: the stub's frames
 * and writes, the probe's polls and the watcher's samples come in the same order however loaded the
 * host is, so no state is missed and nothing passes by timing.
 */
async function run(step: string, script: Script, extra: Record<string, unknown> = {}) {
  vi.useFakeTimers({ toFake: [...CLOCKS] });
  try {
    const stub = stubBrowser(script);
    stops.push(stub.stop);
    // Its outcome is taken as it comes, so a probe that refuses its params rejects run(), not the loop.
    let outcome: { value: string } | { error: unknown } | null = null;
    loadProbe("fence-stream")(stub.browser, BASE, { ...PARAMS, step, ...extra }).then(
      (value: string) => (outcome = { value }),
      (error: unknown) => (outcome = { error }),
    );
    for (let frames = 0; outcome === null; frames += 1) {
      if (frames > 100_000) throw new Error("the probe never returned on the fake clock");
      await vi.advanceTimersByTimeAsync(FRAME_MS);
    }
    const done = outcome as { value: string } | { error: unknown };
    if ("error" in done) throw done.error;
    return { result: JSON.parse(done.value) as Result, stub };
  } finally {
    vi.useRealTimers();
  }
}
const checks = (result: Result) => result.failures.map((f) => f.check);

interface Stream {
  /** Frames before the growing one, as the thread shows them. */
  before?: string[];
  /** The stream's states, one every STEP ms from STEP; the closed card comes STEP ms after the last. */
  states?: string[];
  closed?: string;
  /** Fence-record writes, at ms after navigation. */
  writes?: Array<[number, string, string | null]>;
}
/** Fake-clock ms between the stub stream's states: several animation frames, so each is sampled. */
const STEP = 80;
/** When the default stream's record is written: 120 ms after its close. */
const AFTER = STEP * 5 + 120;
const growing = [placeholder(), card("streaming", LINES.slice(0, 1)), card("streaming", LINES.slice(0, 2)), card("streaming", LINES.slice(0, 3))];
const closedCard = card("closed", LINES);
/** A stream: the frames, then the record written once, 120 ms after the close, at the closed card's height. */
function stream({ before = [], states = growing, closed = closedCard, writes }: Stream = {}): Script {
  const closeAt = STEP * (states.length + 1);
  const all = writes ?? [[closeAt + 120, NEW_KEY, recordOf(CODE, [[700, 120]])]];
  return (page) => {
    page.show(thread(...before));
    states.forEach((state, i) => page.after(STEP * (i + 1), () => page.show(thread(...before, state))));
    page.after(closeAt, () => page.show(thread(...before, closed)));
    for (const [at, key, value] of all) page.after(at, () => (value === null ? page.remove(key) : page.write(key, value)));
  };
}

const storage = {} as Record<"getItem" | "setItem" | "removeItem", (...args: never[]) => unknown>;
beforeEach(() => {
  localStorage.clear();
  for (const name of ["getItem", "setItem", "removeItem"] as const) storage[name] = Storage.prototype[name];
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const width = Number(this.getAttribute("data-test-w") ?? 0);
    const height = Number(this.getAttribute("data-test-h") ?? 0);
    return { x: 0, y: 0, top: 0, left: 0, right: width, bottom: height, width, height, toJSON: () => ({}) } as DOMRect;
  });
});
afterEach(() => {
  stops.splice(0).forEach((stop) => stop());
  for (const name of ["getItem", "setItem", "removeItem"] as const) Object.assign(Storage.prototype, { [name]: storage[name] });
  vi.restoreAllMocks();
  localStorage.clear();
  document.body.innerHTML = "";
});

describe("fence-stream probe: growing", () => {
  it("passes when the fence grows while streaming, nothing is written until it closes, and its record is written once", async () => {
    const { result, stub } = await run("growing", stream());
    expect(checks(result)).toEqual([]);
    expect(result.pass).toBe(true);
    expect(result).toMatchObject({ probe: "fence-stream", step: "growing", record: { key: NEW_KEY, code: CODE, heights: [[700, 120]] } });
    expect((result.stream as { growing: number }).growing).toBeGreaterThanOrEqual(3);
    expect(stub.beforeLoad.size).toBe(0);
  });

  it("fails when a record is written while the fence streams", async () => {
    const { result } = await run("growing", stream({ writes: [[STEP * 2 + 10, NEW_KEY, recordOf("1:x", [[700, 60]])], [AFTER, NEW_KEY, recordOf(CODE, [[700, 120]])]] }));
    expect(checks(result)).toContain("nothing is written to a fence record while it streams");
  });

  it("fails when a record there at load is written while the fence streams, even unchanged", async () => {
    localStorage.setItem(PREFIX + OLD_KEY, recordOf(OLD_CODE, [[700, 100]]));
    const { result } = await run("growing", stream({ writes: [[STEP * 2 + 10, OLD_KEY, recordOf(OLD_CODE, [[700, 100]])], [AFTER, NEW_KEY, recordOf(CODE, [[700, 120]])]] }));
    expect(checks(result)).toEqual(["nothing is written to a fence record while it streams"]);
  });

  it("fails when a new record is written before the stream starts", async () => {
    const { result } = await run("growing", stream({ writes: [[10, NEW_KEY, recordOf("1:x", [[700, 60]])], [AFTER, NEW_KEY, recordOf(CODE, [[700, 120]])]] }));
    expect(checks(result)).toContain("nothing is written to a new fence record before the stream closes");
  });

  it("fails when the closed fence's record is written again in the quiet window", async () => {
    const { result } = await run("growing", stream({ writes: [[AFTER, NEW_KEY, recordOf(CODE, [[700, 120]])], [AFTER + 80, NEW_KEY, recordOf(CODE, [[700, 120]])]] }));
    expect(checks(result)).toContain("the closed fence's record is written once");
  });

  it("fails when nothing is written after the close", async () => {
    const { result } = await run("growing", stream({ writes: [] }));
    expect(checks(result)).toContain("the closed fence's record is written once");
  });

  it("fails when the record is removed after it is written", async () => {
    const { result } = await run("growing", stream({ writes: [[AFTER, NEW_KEY, recordOf(CODE, [[700, 120]])], [AFTER + 40, NEW_KEY, null]] }));
    expect(checks(result)).toContain("the closed fence's record is written once");
    expect(checks(result)).toContain("the record is still there after the quiet window");
  });

  it("fails when the page only ever shows the closed fence", async () => {
    const { result } = await run("growing", stream({ states: [] }));
    expect(checks(result)).toContain("the fence streams while the page watches");
  });

  it("fails when the fence shows fewer than three states while streaming", async () => {
    const { result } = await run("growing", stream({ states: [placeholder(), card("streaming", LINES.slice(0, 1))] }));
    expect(checks(result)).toContain("the fence grows through at least 3 states while streaming");
  });

  it("fails when the fence never renders while streaming", async () => {
    const waiting = [1, 2, 3].map((n) => placeholder().replace('data-test-h="40"', `data-test-h="${40 + n}"`));
    const { result } = await run("growing", stream({ states: waiting }));
    expect(checks(result)).toContain("the card renders while streaming");
  });

  it("fails when the stream never closes", async () => {
    const { result } = await run("growing", stream({ closed: card("streaming", LINES.slice(0, 3)), writes: [] }));
    expect(checks(result)).toContain("the stream closes");
  });

  it("fails when the closed card lacks the marker, or is not rendered", async () => {
    const { result } = await run("growing", stream({ closed: card("closed", LINES.slice(0, 3), 120) }));
    expect(checks(result)).toContain("the closed card is rendered and shows its last line");
    const unclosed = await run("growing", stream({ closed: card("unclosed", LINES) }));
    expect(checks(unclosed.result)).toContain("the closed card is rendered and shows its last line");
  });

  it("fails when the record's code is not the program's, or its height is not the closed card's", async () => {
    const { result } = await run("growing", stream({ writes: [[AFTER, NEW_KEY, recordOf("9:other", [[700, 110]])]] }));
    expect(checks(result)).toEqual(expect.arrayContaining(["the record's code is the program's", "the record holds the closed card's height at its width"]));
  });

  it("fails when a record there at load changes or goes", async () => {
    localStorage.setItem(PREFIX + OLD_KEY, recordOf(OLD_CODE, [[700, 100]]));
    localStorage.setItem(PREFIX + "m-other#openui-lang#0", recordOf("3:abc", [[700, 50]]));
    const changed = await run("growing", stream({ writes: [[20, OLD_KEY, recordOf(OLD_CODE, [[700, 101]])], [AFTER, NEW_KEY, recordOf(CODE, [[700, 120]])], [AFTER + 10, "m-other#openui-lang#0", null]] }));
    expect(checks(changed.result)).toContain("every record there at load keeps its code, heights and state");
  });

  it("passes when a record there at load is rewritten with the same code, heights and state", async () => {
    localStorage.setItem(PREFIX + OLD_KEY, JSON.stringify({ v: 1, at: 1, code: OLD_CODE, heights: [[700, 100]], state: {} }));
    const { result } = await run("growing", stream({ writes: [[20, OLD_KEY, JSON.stringify({ v: 1, at: 2, code: OLD_CODE, heights: [[700, 100]], state: {} })], [AFTER, NEW_KEY, recordOf(CODE, [[700, 120]])]] }));
    expect(checks(result)).toEqual([]);
  });

  it("fails on a page error", async () => {
    const { result } = await run("growing", (page) => {
      stream()(page);
      page.after(STEP * 2, () => page.error("boom"));
    });
    expect(checks(result)).toContain("no page error");
  });
});

describe("fence-stream probe: follow-up", () => {
  const oldCard = card("closed", ["Fourth line closes the card."], 100);
  beforeEach(() => localStorage.setItem(PREFIX + OLD_KEY, recordOf(OLD_CODE, [[700, 100]])));

  it("passes when the follow-up reply streams under a new key below the first, settles once, and the first record stays", async () => {
    const { result } = await run("follow-up", stream({ before: [oldCard] }), { previousCode: OLD_CODE });
    expect(checks(result)).toEqual([]);
    expect(result).toMatchObject({ step: "follow-up", record: { key: NEW_KEY, code: CODE }, previous: { key: OLD_KEY, code: OLD_CODE } });
  });


  it("fails when no record with the earlier program's code is there at load", async () => {
    const { result } = await run("follow-up", stream(), { previousCode: "1:missing" });
    expect(checks(result)).toContain("the earlier reply's record is there at load");
  });

  it("fails when the follow-up reply writes over the earlier reply's key", async () => {
    const { result } = await run("follow-up", stream({ writes: [[AFTER, OLD_KEY, recordOf(CODE, [[700, 120]])]] }), { previousCode: OLD_CODE });
    expect(checks(result)).toEqual(expect.arrayContaining(["the closed fence's record is written once", "every record there at load keeps its code, heights and state"]));
  });

  it("requires previousCode", async () => {
    await expect(run("follow-up", stream())).rejects.toThrow(/previousCode/);
  });
});
