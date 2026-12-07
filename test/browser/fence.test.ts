// @vitest-environment jsdom
// The fence probe against a stub page: the DOM is jsdom and request events are
// scripted. It checks the probe's own logic (what counts as the card, the
// source fallback, the DOM allowlist and a request after the fence appeared),
// not BB, Chromium or the fence itself.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const BASE = "http://127.0.0.1:41000";
const DAEMON = "http://127.0.0.1:41001";

type Failure = { check: string };
type Result = {
  pass: boolean;
  failures: Failure[];
  requests: { beforeFence: number; afterFence: Array<{ url: string; kind: string }>; realtimeAfterFence: number };
};

/** Compiles the probe like the runner does, with its waits shortened 50 times. */
function loadProbe(): (browser: unknown, base: string, params: unknown) => Promise<string> {
  let source = readFileSync(join(__dirname, "fence.js"), "utf8");
  const sleep = "const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));";
  if (!source.includes(sleep)) throw new Error("the probe's sleep helper changed; update this test");
  source = source.replace(sleep, "const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms / 50));");
  const at = source.lastIndexOf("\nJSON.stringify(");
  const body = `${source.slice(0, at)}\nreturn JSON.stringify(${source.slice(at + "\nJSON.stringify(".length)}`;
  return new Function("browser", "BASE", "PARAMS", `return (async () => {${body}\n})();`) as never;
}

const CARD =
  '<div data-gnx-fence="" data-gnx-fence-state="rendered"><section data-gnx-fence-view="core.card" class="rounded-lg"><header><h3 class="text-sm">Status</h3></header>' +
  '<div class="mt-2"><div><p data-gnx-fence-view="core.text" class="text-sm">All good.</p></div></div></section>' +
  '<p id="_r_0_" role="status" aria-live="polite" data-gnx-answer-status="" class="mt-1 text-xs"></p></div>';
const SOURCE =
  '<div data-gnx-fence="" data-gnx-fence-state="source"><ul role="status" data-gnx-fence-notes=""><li>UnknownWidget is not a known component.</li></ul>' +
  '<pre><code>root = UnknownWidget("x")</code></pre></div>';
const THREAD = `<div data-message-column="">${CARD}${SOURCE}</div>`;

interface Script {
  /** The page once navigated. */
  html: string;
  /** Requests the page makes while loading. */
  before?: string[];
  /** Requests the page makes after the first poll that sees a rendered fence. */
  after?: string[];
}

/** A page that shows `html` on goto and emits the scripted requests. */
function stubBrowser(script: Script) {
  const listeners = new Set<(request: unknown) => void>();
  const emit = (url: string) => {
    for (const listener of listeners) listener({ url: () => url, resourceType: () => "fetch" });
  };
  let seen = false;
  const page = {
    on: (event: string, listener: (request: unknown) => void) => event === "request" && listeners.add(listener),
    off: (event: string, listener: (request: unknown) => void) => event === "request" && listeners.delete(listener),
    goto: async () => {
      document.body.innerHTML = script.html;
      for (const url of script.before ?? []) emit(url);
      // networkidle2: a real load settles 500 ms after its last request.
      await new Promise((resolve) => setTimeout(resolve, 5));
    },
    evaluate: async (fn: (...args: unknown[]) => unknown, ...args: unknown[]) => {
      const result = fn(...args) as { rendered: unknown[] };
      if (!seen && result.rendered.length > 0) {
        seen = true;
        setTimeout(() => (script.after ?? []).forEach(emit), 0);
      }
      return result;
    },
  };
  return { browser: { getPage: async () => page }, listeners };
}

async function run(script: Script) {
  const { browser, listeners } = stubBrowser(script);
  const result = JSON.parse(await loadProbe()(browser, BASE, { path: "/projects/p/threads/t", quietMs: 500, timeoutMs: 300 })) as Result;
  return { result, listeners };
}

const checks = (result: Result) => result.failures.map((f) => f.check);

afterEach(() => {
  document.body.innerHTML = "";
});

describe("fence probe", () => {
  it("passes on the card, the source fallback and only the daemon's status poll after the fence", async () => {
    const { result, listeners } = await run({
      html: THREAD,
      before: [`${BASE}/projects/p/threads/t`, `${BASE}/api/v1/plugin-app-assets/0123456789abcdef/app.js`],
      after: [`${DAEMON}/status`],
    });
    expect(checks(result)).toEqual([]);
    expect(result.pass).toBe(true);
    expect(result.requests.beforeFence).toBe(2);
    expect(result.requests.afterFence).toEqual([]);
    expect(result.requests.realtimeAfterFence).toBe(1);
    expect(listeners.size).toBe(0);
  });

  it("fails on any other request after the fence appeared", async () => {
    const { result } = await run({ html: THREAD, after: [`${BASE}/api/v1/plugins/genui-next/rpc/genui.activeSet`, "data:image/png;base64,AA=="] });
    expect(result.pass).toBe(false);
    expect(checks(result)).toEqual(["no request after the fence appeared, other than the daemon's status poll"]);
    expect(result.requests.afterFence.map((r) => r.kind)).toEqual(["server", "data"]);
  });

  it("fails when no fence renders", async () => {
    const { result } = await run({ html: `<div data-message-column="">${SOURCE}</div>` });
    expect(result.pass).toBe(false);
    expect(checks(result)).toContain("the card fence rendered");
  });

  it("fails when the card's content is not the fence's", async () => {
    const { result } = await run({ html: `<div data-message-column="">${CARD.replace("All good.", "Something else")}${SOURCE}</div>` });
    expect(checks(result)).toEqual(["the card shows the fence's title and text"]);
  });

  it("fails when a rendered fence holds an element or attribute outside the allowlist", async () => {
    const html = THREAD.replace('<h3 class="text-sm">', '<h3 class="text-sm" style="color:red"><img src="x">');
    const { result } = await run({ html });
    expect(checks(result)).toEqual(["the rendered fence uses only the allowed elements and attributes"]);
  });

  it.each(["_r_0_", "_r_1v_", "«r3»", ":r12:"])("allows the answers status line's React id, %s", async (id) => {
    const { result } = await run({ html: THREAD.replace('id="_r_0_"', `id="${id}"`) });
    expect(checks(result)).toEqual([]);
  });

  it.each([
    ["on another element", THREAD.replace('<h3 class="text-sm">', '<h3 id="_r_0_" class="text-sm">')],
    ["on a status line that is not the answers'", THREAD.replace('data-gnx-answer-status=""', "")],
    ["on the answers status line as another element", THREAD.replace(/<p (id="_r_0_"[^>]*)><\/p>/, "<span $1></span>")],
    ["on the answers status line without its role", THREAD.replace('role="status" aria-live', "aria-live")],
    ["that is not a React id", THREAD.replace('id="_r_0_"', 'id="answer-status"')],
  ])("fails on an id %s", async (_, html) => {
    const { result } = await run({ html });
    expect(checks(result)).toEqual(["the rendered fence uses only the allowed elements and attributes"]);
    expect(JSON.stringify(result)).toContain("[id]");
  });

  it("fails when the unknown component's fence is not BB's source with its note", async () => {
    const { result } = await run({ html: `<div data-message-column="">${CARD}${SOURCE.replace("UnknownWidget is not a known component.", "")}</div>` });
    expect(checks(result)).toEqual(["the unknown component's fence shows the source with its note"]);
  });

  it("fails when the rendered fence is outside a message", async () => {
    const { result } = await run({ html: `${CARD}<div data-message-column="">${SOURCE}</div>` });
    expect(checks(result)).toEqual(["the card is inside a message"]);
  });
});
