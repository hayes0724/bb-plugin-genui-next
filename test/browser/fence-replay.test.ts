// @vitest-environment jsdom
// The fence-replay probe against a stub page: the DOM is jsdom, each
// navigation plays a scripted timeline, and requests, page errors and wheel
// events are scripted. It checks the probe's own logic (what counts as held,
// released, settled or remounted, and which requests count), not BB,
// Chromium or the fence itself.
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BB, replyPage } from "./bb-page";
import { loadProbe, onFakeClock, runInPage } from "./probe-harness";

const BASE = "http://127.0.0.1:41000";
const DAEMON = "http://127.0.0.1:41001";
const PREFIX = "gnx.fence.v1:";

type Failure = { check: string };
type Result = { pass: boolean; failures: Failure[]; [key: string]: unknown };

/** Compiles the probe like the runner does, with its waits shortened 50 times. */

// ---- Frames as the fence draws them, sized for the stubbed layout. ----------
interface Box {
  w?: number;
  h: number;
}
const sized = ({ w = 700, h }: Box) => `data-test-w="${w}" data-test-h="${h}"`;
const reserved = (box: Box, busy = true) =>
  `<div data-gnx-fence-frame="" ${busy ? 'aria-busy="true"' : ""} ${sized(box)}><div data-gnx-fence-reserved="" class="my-2"><span class="sr-only">Components are loading.</span></div></div>`;
const rendered = (box: Box, ended = false) =>
  `<div data-gnx-fence-frame="" ${sized(box)}><div data-gnx-fence="" data-gnx-fence-state="rendered"><p>card</p>${
    ended ? '<ul data-gnx-fence-notes=""><li>The reply ended before this block closed.</li></ul>' : ""
  }</div></div>`;
const source = (box: Box, notes: string[], busy = false) =>
  `<div data-gnx-fence-frame="" ${busy ? 'aria-busy="true"' : ""} ${sized(box)}><div data-gnx-fence="" data-gnx-fence-state="source"><ul data-gnx-fence-notes="">${notes
    .map((note) => `<li>${note}</li>`)
    .join("")}</ul><pre>code</pre></div></div>`;
/** A reply's fence frames, shown in a captured thread page where BB mounts a fence (replyPage). */
const thread = (...frames: string[]) => frames.join("");
/**
 * Shows a reply's frames: the captured thread page loads once per navigation, and then, as BB
 * redraws a fence in place, only the fence mount changes.
 */
const display = (frames: string) => {
  const mount = document.querySelector(BB.fenceMount!.css);
  if (mount === null) replyPage(frames);
  else mount.innerHTML = frames;
};
const record = (key: string, heights: Array<[number, number]>) => localStorage.setItem(PREFIX + key, JSON.stringify({ v: 1, at: 1, code: "1:a", heights, state: {} }));

// ---- The stub browser. ------------------------------------------------------
interface Page {
  show(html: string): void;
  after(ms: number, fn: () => void): void;
  /** A request, then its response with `body`; null makes reading the body throw. */
  request(url: string, body?: string | null): void;
  error(message: string): void;
  /**
   * Shows each page in turn, the next only once the probe's sampler has recorded the one before
   * (and, for an [atMs, html] entry, no sooner than atMs after the navigation): every state is
   * sampled however late the animation frames come, so no row races real time.
   */
  showEach(pages: Array<string | [number, string]>): void;
  /** Runs `fn` in a task of its own once the probe has read frames whose first is the rendered card. */
  afterProbeSeesCard(fn: () => void): void;
}
interface Script {
  /** What a navigation shows, over time. */
  goto(page: Page): void;
  /** A wheel event: deltaY < 0 scrolls up. */
  wheel?(page: Page, deltaY: number): void;
}

function stubBrowser(script: Script) {
  const listeners = { request: new Set<(arg: unknown) => void>(), response: new Set<(arg: unknown) => void>(), pageerror: new Set<(arg: unknown) => void>() };
  const beforeLoad = new Map<string, string>();
  let next = 0;
  const timers: ReturnType<typeof setTimeout>[] = [];
  const onCard: Array<() => void> = [];
  const control: Page = {
    show: (html) => display(html),
    after: (ms, fn) => void timers.push(setTimeout(fn, ms)),
    showEach: (pages) => {
      // Each page's delay counts from the first frame's mount, as the probe measures it: the first
      // display loads the whole thread page.
      let start = Date.now();
      const sampled = () => ((window as { __gnxSamples?: unknown[] }).__gnxSamples ?? []).length;
      const entry = (i: number) => (typeof pages[i] === "string" ? [0, pages[i]] : pages[i]) as [number, string];
      const step = (i: number) => {
        display(entry(i)[1]);
        if (i === 0) start = Date.now();
        if (i + 1 === pages.length) return;
        const before = sampled();
        const wait = () => {
          if (sampled() > before && Date.now() - start >= entry(i + 1)[0]) step(i + 1);
          else timers.push(setTimeout(wait, 5));
        };
        timers.push(setTimeout(wait, 5));
      };
      step(0);
    },
    afterProbeSeesCard: (fn) => void onCard.push(fn),
    request: (url, body = "") => {
      listeners.request.forEach((listener) => listener({ url: () => url, resourceType: () => "fetch" }));
      const buffer = async () => {
        if (body === null) throw new Error("Could not load body for this request.");
        return Buffer.from(body);
      };
      listeners.response.forEach((listener) => listener({ url: () => url, buffer }));
    },
    error: (message) => listeners.pageerror.forEach((listener) => listener(new Error(message))),
  };
  const page = {
    on: (event: keyof typeof listeners, listener: (arg: unknown) => void) => listeners[event]?.add(listener),
    off: (event: keyof typeof listeners, listener: (arg: unknown) => void) => listeners[event]?.delete(listener),
    goto: async () => {
      timers.splice(0).forEach(clearTimeout);
      document.body.innerHTML = "";
      for (const source of beforeLoad.values()) (0, eval)(source);
      script.goto(control);
      await new Promise((resolve) => setTimeout(resolve, 5));
    },
    evaluate: async (fn: string | ((...args: unknown[]) => unknown), ...args: unknown[]) => {
      const value = runInPage(fn, ...args);
      if (Array.isArray(value) && (value[0] as { state?: string } | undefined)?.state === "rendered") {
        for (const run of onCard.splice(0)) timers.push(setTimeout(run, 0));
      }
      return value;
    },
    evaluateOnNewDocument: async (source: string) => {
      const identifier = String(++next);
      beforeLoad.set(identifier, source);
      return { identifier };
    },
    removeScriptToEvaluateOnNewDocument: async (identifier: string) => void beforeLoad.delete(identifier),
    mouse: {
      move: async () => {},
      wheel: async ({ deltaY }: { deltaY: number }) => script.wheel?.(control, deltaY),
    },
  };
  return { browser: { getPage: async () => page }, listeners, beforeLoad, stop: () => timers.splice(0).forEach(clearTimeout) };
}

const HASH = "0123456789abcdef";
const OTHER = "fedcba9876543210";
const OWN = `${BASE}/api/v1/plugin-app-assets/${HASH}`;
const PARAMS = { path: "/projects/p/threads/t", bundleHash: HASH, timeoutMs: 400, quietMs: 10_000, holdMs: 400, reserveMs: 300 };
let stops: Array<() => void> = [];
/**
 * Runs the probe on a fake clock (onFakeClock): the script's timed frames, the probe's holds and
 * windows and its sampler's animation frames come in the same order however loaded the host is.
 */
async function run(step: string, script: Script, params: Partial<typeof PARAMS> = {}) {
  const stub = stubBrowser(script);
  stops.push(stub.stop);
  const result = JSON.parse(await onFakeClock(() => loadProbe("fence-replay")(stub.browser, BASE, { ...PARAMS, ...params, step }))) as Result;
  return { result, stub };
}
const checks = (result: Result) => result.failures.map((f) => f.check);

const storage = {} as Record<"getItem" | "setItem" | "removeItem", (...args: never[]) => unknown>;
beforeEach(() => {
  localStorage.clear();
  for (const name of ["getItem", "setItem", "removeItem"] as const) storage[name] = Storage.prototype[name];
  vi.stubGlobal("fetch", async () => new Response("{}"));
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
  vi.unstubAllGlobals();
  localStorage.clear();
  document.body.innerHTML = "";
});

describe("fence-replay probe: settle", () => {
  it("passes when both fences render, the unclosed one keeps its note, and both heights are stored", async () => {
    const { result, stub } = await run("settle", {
      goto: (page) => {
        page.show(thread(rendered({ h: 120 }), rendered({ h: 90 }, true)));
        page.after(20, () => (record("m1#openui-lang#0", [[700, 120]]), record("m2#openui-lang#0", [[700, 90]])));
      },
    });
    expect(checks(result)).toEqual([]);
    expect(stub.listeners.request.size + stub.listeners.pageerror.size).toBe(0);
  });

  it("fails when a fence's height is not stored at its width", async () => {
    const { result } = await run("settle", {
      goto: (page) => {
        page.show(thread(rendered({ h: 120 }), rendered({ h: 90 }, true)));
        record("m1#openui-lang#0", [[700, 120]]);
        record("m2#openui-lang#0", [[640, 90]]);
      },
    });
    expect(checks(result)).toEqual(["fence 2's height is stored at its width"]);
  });

  it("fails when the unclosed fence lost its note", async () => {
    const { result } = await run("settle", {
      goto: (page) => {
        page.show(thread(rendered({ h: 120 }), rendered({ h: 90 })));
        record("m1#openui-lang#0", [[700, 120]]);
        record("m2#openui-lang#0", [[700, 90]]);
      },
    });
    expect(checks(result)).toEqual(["the unclosed fence keeps its note"]);
  });
});

/** A settled end thread on screen, as the settle step leaves it. */
function settledPage() {
  replyPage(thread(rendered({ h: 120 }), rendered({ h: 90 }, true)));
  record("m1#openui-lang#0", [[700, 120]]);
}

describe("fence-replay probe: reload", () => {
  it("passes when the frame is held at the settled height until the card shows, with only the daemon's poll after", async () => {
    settledPage();
    const { result, stub } = await run("reload", {
      goto: (page) => {
        page.showEach([thread(reserved({ h: 120 })), thread(rendered({ h: 120 }))]);
        page.afterProbeSeesCard(() => {
          page.request(`${DAEMON}/status`);
          page.request(`${BASE}/assets/Lazy-abc.js`);
          page.request(`${BASE}/api/v1/plugin-app-assets/${OTHER}/chunks/lazy-ABC.js`, "export{}");
          page.request(`${OWN}/chunks/ci-info-V6PAPRVH.js`);
        });
      },
    });
    expect(checks(result)).toEqual([]);
    expect(result.requestsAfterCard).toEqual({
      outside: [],
      orphan: [`/api/v1/plugin-app-assets/${HASH}/chunks/ci-info-V6PAPRVH.js`],
      assets: [`/api/v1/plugin-app-assets/${OTHER}/chunks/lazy-ABC.js`],
      server: ["/assets/Lazy-abc.js"],
    });
    expect(result.orphanFetches).toEqual([{ url: `${OWN}/chunks/ci-info-V6PAPRVH.js`, bytes: 0 }]);
    expect(stub.beforeLoad.size).toBe(0);
    expect((result.samples as Array<{ state: string }>).map((s) => s.state)).toEqual(["reserved", "rendered"]);
  });

  it("fails when the frame shows another height before the card", async () => {
    settledPage();
    const { result } = await run("reload", {
      goto: (page) => {
        page.showEach([thread(reserved({ h: 120 })), thread(source({ h: 89 }, ["Components are loading."])), thread(rendered({ h: 120 }))]);
      },
    });
    expect(checks(result)).toEqual(["the frame's height never differs from the settled height until the card shows"]);
  });

  it("fails when the frame is not reserved from its first frame", async () => {
    settledPage();
    const { result } = await run("reload", {
      goto: (page) => {
        page.show(thread(source({ h: 120 }, ["Components are loading."])));
        page.after(150, () => page.show(thread(rendered({ h: 120 }))));
      },
    });
    expect(checks(result)).toEqual(["the frame is reserved from its first sampled frame, busy, with the hidden note"]);
  });

  it("fails on a request after the card shows", async () => {
    settledPage();
    const { result } = await run("reload", {
      goto: (page) => {
        page.show(thread(reserved({ h: 120 })));
        page.after(150, () => page.show(thread(rendered({ h: 120 }))));
        page.after(250, () => page.request(`${BASE}/api/v1/plugins/genui-next/rpc/genui.activeSet`));
      },
    });
    expect(checks(result)).toEqual(["no request to the plugin's RPC, its own assets or another origin after the card shows"]);
  });

  it("fails on a fetch of the plugin's own assets after the card shows, other than the orphan", async () => {
    settledPage();
    const { result } = await run("reload", {
      goto: (page) => {
        page.show(thread(reserved({ h: 120 })));
        page.after(150, () => page.show(thread(rendered({ h: 120 }))));
        page.after(250, () => page.request(`${OWN}/chunks/lazy-ABCDEFGH.js`, "export{}"));
      },
    });
    expect(checks(result)).toEqual(["no request to the plugin's RPC, its own assets or another origin after the card shows"]);
  });

  it.each([
    ["BB 0.51's", "ci-info-V6PAPRVH.js"],
    ["BB 0.52's", "chunk-PVI4MR4D.js"],
  ])("takes %s name for the orphan chunk: fetched empty after the card, it passes", async (_bb, name) => {
    settledPage();
    const { result } = await run("reload", {
      goto: (page) => {
        page.show(thread(reserved({ h: 120 })));
        page.after(150, () => page.show(thread(rendered({ h: 120 }))));
        page.after(250, () => page.request(`${OWN}/chunks/${name}`));
      },
    });
    expect(checks(result)).toEqual([]);
    expect(result.orphanFetches).toEqual([{ url: `${OWN}/chunks/${name}`, bytes: 0 }]);
  });

  it("fails a chunk of BB 0.52's name with code in it, which every chunk of that build would be named: the orphan must be empty", async () => {
    settledPage();
    const { result } = await run("reload", {
      goto: (page) => {
        page.show(thread(reserved({ h: 120 })));
        page.after(150, () => page.show(thread(rendered({ h: 120 }))));
        page.after(250, () => page.request(`${OWN}/chunks/chunk-ABCDEFGH.js`, "export{}"));
      },
    });
    expect(checks(result)).toEqual(["every fetch of the plugin's orphan chunk is empty"]);
  });

  it("fails when the orphan chunk has a body, whenever it is fetched", async () => {
    settledPage();
    const { result } = await run("reload", {
      goto: (page) => {
        page.request(`${OWN}/chunks/ci-info-WIKVR4DX.js`, "var c=[{name:'Agola CI'}];");
        page.show(thread(reserved({ h: 120 })));
        page.after(150, () => page.show(thread(rendered({ h: 120 }))));
      },
    });
    expect(checks(result)).toEqual(["every fetch of the plugin's orphan chunk is empty"]);
  });

  it("fails when the orphan chunk's body cannot be read", async () => {
    settledPage();
    const { result } = await run("reload", {
      goto: (page) => {
        page.request(`${OWN}/chunks/ci-info-V6PAPRVH.js`, null);
        page.show(thread(reserved({ h: 120 })));
        page.after(150, () => page.show(thread(rendered({ h: 120 }))));
      },
    });
    expect(checks(result)).toEqual(["every fetch of the plugin's orphan chunk is empty"]);
    expect(result.orphanFetches).toEqual([{ url: `${OWN}/chunks/ci-info-V6PAPRVH.js`, bytes: null }]);
  });

  it.each([
    ["a source map", "chunks/ci-info-V6PAPRVH.js.map"],
    ["a longer name", "chunks/x-ci-info-V6PAPRVH.js"],
    ["outside chunks/", "ci-info-V6PAPRVH.js"],
    ["a short hash", "chunks/ci-info-V6PAPRV.js"],
    ["one under another directory", "nested/chunks/ci-info-V6PAPRVH.js"],
    ["a source map of BB 0.52's name", "chunks/chunk-PVI4MR4D.js.map"],
    ["BB 0.52's name with a short hash", "chunks/chunk-PVI4MR4.js"],
    ["a longer name ending in BB 0.52's", "chunks/x-chunk-PVI4MR4D.js"],
  ])("does not take %s for the orphan: fetched after the card, it fails", async (_name, file) => {
    settledPage();
    const { result } = await run("reload", {
      goto: (page) => {
        page.show(thread(reserved({ h: 120 })));
        page.after(150, () => page.show(thread(rendered({ h: 120 }))));
        page.after(250, () => page.request(`${OWN}/${file}`));
      },
    });
    expect(checks(result)).toEqual(["no request to the plugin's RPC, its own assets or another origin after the card shows"]);
    expect((result.requestsAfterCard as { outside: Array<{ kind: string }> }).outside.map((r) => r.kind)).toEqual(["own"]);
  });

  it("needs the installed bundle's hash", async () => {
    const stub = stubBrowser({ goto: () => {} });
    await expect(loadProbe("fence-replay")(stub.browser, BASE, { ...PARAMS, step: "reload", bundleHash: undefined })).rejects.toThrow("bundleHash");
  });

  it("fails before reloading when the card was never settled", async () => {
    replyPage(thread(rendered({ h: 120 })));
    const { result } = await run("reload", { goto: () => {} });
    expect(checks(result)).toEqual(["the card is rendered and settled before the reload"]);
  });
});

describe("fence-replay probe: delayed", () => {
  it("fails when the card shows with no source before it", async () => {
    settledPage();
    const { result } = await run("delayed", { goto: (page) => page.showEach([thread(reserved({ h: 120 })), [300, thread(rendered({ h: 120 }))]]) });
    expect(checks(result)).toContain("the card replaces the source once the read returns");
  });

  /** The page reads the active set through fetch, as BB's plugin RPC does. */
  const read = () => void fetch(`${BASE}/api/v1/plugins/genui-next/rpc/genui.activeSet`);

  it("passes when the reserved frame gives way to the source at the limit, then to the card; the read returns holdMs after the mount", async () => {
    settledPage();
    let returned: number | null = null;
    const { result } = await run("delayed", {
      goto: (page) => {
        page.after(100, () => {
          void fetch(`${BASE}/api/v1/plugins/genui-next/rpc/genui.activeSet`).then(() => (returned = performance.now()));
          page.show(thread(reserved({ h: 120 })));
        });
        page.after(400, () => page.show(thread(source({ h: 89 }, ["Components are loading."]))));
        page.after(600, () => page.show(thread(rendered({ h: 120 }))));
      },
    });
    expect(checks(result)).toEqual([]);
    expect(result.heldReads).toBe(1);
    const mounted = (window as unknown as { __gnxMountedAt: number }).__gnxMountedAt;
    expect(returned).not.toBeNull();
    expect(returned! - mounted).toBeGreaterThanOrEqual(PARAMS.holdMs);
  });

  it("fails when the source is still busy", async () => {
    settledPage();
    const { result } = await run("delayed", {
      goto: (page) => {
        read();
        page.showEach([thread(reserved({ h: 120 })), [300, thread(source({ h: 89 }, ["Components are loading."], true))], thread(rendered({ h: 120 }))]);
      },
    });
    expect(checks(result)).toEqual(["only the reserved frame is busy or carries the hidden note", "the source shows with the visible loading note"]);
  });

  it("fails when the read was not held, or the source came at the wrong time", async () => {
    settledPage();
    // The window is 50 ms before to 750 ms after reserveMs; the source comes 850 ms after the
    // mount, so a late sample only puts it further out.
    const { result } = await run(
      "delayed",
      { goto: (page) => page.showEach([thread(reserved({ h: 120 })), [850, thread(source({ h: 89 }, ["Components are loading."]))], thread(rendered({ h: 120 }))]) },
      { reserveMs: 50, timeoutMs: 3_000 },
    );
    expect(checks(result)).toEqual(["the active-set read was held back", "the source shows 50 ms after the frame mounts"]);
  });
});

describe("fence-replay probe: refused", () => {
  /** The fence store's first read, refused by the probe's page script. */
  const census = () => {
    try {
      localStorage.getItem(`${PREFIX}m1#openui-lang#0`);
    } catch {
      // the store falls back to memory
    }
  };

  it("passes when both fences render with storage refused, and BB's own keys still work", async () => {
    const { result } = await run("refused", {
      goto: (page) => {
        census();
        localStorage.setItem("bb.other", "1");
        page.show(thread(rendered({ h: 120 }), rendered({ h: 90 }, true)));
      },
    });
    expect(checks(result)).toEqual([]);
    expect(result.refusedCalls).toBe(1);
    expect(localStorage.getItem("bb.other")).toBe("1");
  });

  it("fails on a page error, or a frame left busy", async () => {
    const { result } = await run("refused", {
      goto: (page) => {
        census();
        page.show(thread(rendered({ h: 120 }), rendered({ h: 90 }, true).replace("data-gnx-fence-frame=\"\"", 'data-gnx-fence-frame="" aria-busy="true"')));
        page.after(10, () => page.error("QuotaExceededError"));
      },
    });
    expect(checks(result)).toEqual(["nothing stays busy", "no page error"]);
  });
});

describe("fence-replay probe: scroll", () => {
  /**
   * A thread whose first fence leaves the window on a wheel down and comes back on a wheel up: BB's
   * virtualised list drops the fence's content from its mount, and draws it again.
   */
  function scroller({ reuse = false, height = 120, during = [] as string[], stays = false } = {}): Script {
    let node: Element | null = null;
    return {
      goto: (page) => {
        page.show(thread(rendered({ h: 120 })));
        node = document.querySelector("[data-gnx-fence-frame]");
        record("t1#openui-lang#0", [[700, 120]]);
      },
      wheel: (page, deltaY) => {
        const root = document.querySelector(BB.fenceMount!.css)!;
        if (deltaY > 0) {
          if (!stays) root.innerHTML = "";
          during.forEach((url) => page.request(url));
        } else if (root.childElementCount === 0) {
          if (reuse && node !== null) {
            node.setAttribute("data-test-h", String(height));
            root.append(node);
          } else root.innerHTML = rendered({ h: height });
        }
      },
    };
  }

  it("fails when scrolling away leaves the fence mounted", async () => {
    const { result } = await run("scroll", scroller({ stays: true }));
    expect(checks(result)).toContain("scrolling away unmounts the fence");
  });

  it("passes when the fence comes back as a new node at its height, with only BB's own requests meanwhile", async () => {
    const { result } = await run("scroll", scroller({ during: [`${BASE}/api/v1/threads/t/timeline?before=9`, `${DAEMON}/status`] }));
    expect(checks(result)).toEqual([]);
    expect(result.requestsWhileScrolling).toEqual({ plugin: [], orphan: 0, assets: 0, server: 1 });
  });

  it("fails on a fetch of the plugin's own chunk, other than the orphan, while scrolling", async () => {
    const { result } = await run("scroll", scroller({ during: [`${OWN}/chunks/lazy-ABCDEFGH.js`] }));
    expect(checks(result)).toEqual(["no request to the plugin's RPC, its own assets or another origin while scrolling"]);
    expect(result.requestsWhileScrolling).toMatchObject({ plugin: [{ url: `${OWN}/chunks/lazy-ABCDEFGH.js`, kind: "own" }] });
  });

  it("fails when the same node comes back", async () => {
    const { result } = await run("scroll", scroller({ reuse: true }));
    expect(checks(result)).toEqual(["it comes back as a new node"]);
  });

  it("fails when it comes back at another height", async () => {
    const { result } = await run("scroll", scroller({ height: 89 }));
    expect(checks(result)).toEqual(["it keeps its height"]);
  });

  it("fails on a request to the plugin while scrolling", async () => {
    const { result } = await run("scroll", scroller({ during: [`${BASE}/api/v1/plugins/genui-next/rpc/genui.activeSet`] }));
    expect(checks(result)).toEqual(["no request to the plugin's RPC, its own assets or another origin while scrolling"]);
  });
});
