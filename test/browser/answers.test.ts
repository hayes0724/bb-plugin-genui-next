// @vitest-environment jsdom
// The answers probe's stage step against a stub page: the DOM is jsdom, and a small model plays BB's
// message box, its "@" list and the fence's buttons. It checks the probe's own logic (the mention it
// asks for, and what it does when none is offered), not BB, Chromium or the fence.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

const BASE = "http://127.0.0.1:41000";
const CURRENT = "thr_answer1";
const PATH = `/projects/proj_p1/threads/${CURRENT}`;

type Result = { pass: boolean; failures: Array<{ check: string; expected: unknown; actual: unknown }>; seen: { mentionQuery?: string | null; mentionOption?: string; before?: { draft: string; pills: number }; after?: { draft: string; pills: number } } };

/** Compiles the probe like the runner does, with its waits shortened 50 times. */
function loadProbe(): (browser: unknown, base: string, params: unknown) => Promise<string> {
  let source = readFileSync(join(__dirname, "answers.js"), "utf8");
  const sleep = "const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));";
  if (!source.includes(sleep)) throw new Error("the probe's sleep helper changed; update this test");
  source = source.replace(sleep, "const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms / 50));");
  const at = source.lastIndexOf("\nJSON.stringify(");
  const body = `${source.slice(0, at)}\nreturn JSON.stringify(${source.slice(at + "\nJSON.stringify(".length)}`;
  return new Function("browser", "BASE", "PARAMS", `return (async () => {${body}\n})();`) as never;
}

interface Model {
  /** The sidebar's threads, as [id, title]. */
  threads: Array<[string, string]>;
  /** The titles BB's "@" list offers for a query (BB 0.51 searches only once there is text after "@"). */
  offers?: (query: string) => string[];
}

/** A page whose message box, "@" list and card follow `model`; `typed` collects what the probe types. */
function stubBrowser(model: Model) {
  const typed: string[] = [];
  const waits: number[] = [];
  let text = "";
  let pills: string[] = [];
  let staged = false;
  let options: string[] = [];
  const offers = model.offers ?? ((query: string) => (query === "" ? [] : model.threads.map(([, title]) => title).filter((title) => title.startsWith(query))));
  const queryNow = () => /(?:^|\s)@(\S*)$/.exec(text)?.[1] ?? null;
  const draw = () => {
    const draft = `${text}${pills.map((p) => `<span contenteditable="false">${p}</span>`).join("")}${staged ? "\n\nYes, deploy it" : ""}`;
    const sidebar = model.threads.map(([id, title]) => `<a data-sidebar-thread-id="${id}" href="/projects/proj_p1/threads/${id}">${title}</a>`).join("");
    const list = options.length === 0 ? "" : `<div role="listbox">${options.map((o) => `<div role="option">${o}</div>`).join("")}</div>`;
    document.body.innerHTML =
      `<nav>${sidebar}</nav>` +
      `<section data-gnx-fence-view="core.card"><button data-gnx-fence-view="interactive.button" aria-pressed="${staged}" data-gnx-answer-state="${staged ? "staged" : "idle"}" aria-describedby="st">Deploy</button>` +
      `<button data-gnx-fence-view="interactive.button" aria-pressed="false" data-gnx-answer-state="idle" aria-describedby="st">Wait</button>` +
      `<p id="st" aria-live="polite" data-gnx-answer-status="">${staged ? "Added to your message" : ""}</p></section>` +
      `<div data-app-composer=""><div contenteditable="true">${draft}</div></div>${list}`;
  };
  const refreshList = () => {
    const query = queryNow();
    options = query === null ? [] : offers(query);
  };
  const handle = (el: Element) => ({
    evaluate: async (fn: (el: Element) => unknown) => fn(el),
    click: async () => {
      if (el.getAttribute("role") === "option") {
        // BB replaces "@query" with the mention's chip.
        text = text.replace(/@\S*$/, "");
        pills = [...pills, el.textContent ?? ""];
        options = [];
      } else if (el.textContent === "Deploy") staged = true;
      draw();
    },
  });
  const page = {
    goto: async () => draw(),
    emulateMediaFeatures: async () => {},
    waitForFunction: async (fn: (arg: unknown) => unknown, _opts: unknown, arg: unknown) => {
      if (!fn(arg)) throw new Error("waitForFunction timed out");
    },
    click: async () => {},
    evaluate: async (fn: (arg?: unknown) => unknown, arg?: unknown) => fn(arg),
    $$: async (selector: string) => [...document.querySelectorAll(selector)].map(handle),
    waitForSelector: async (selector: string, opts: { timeout: number }) => {
      waits.push(opts.timeout);
      const el = document.querySelector(selector);
      return el === null ? null : handle(el);
    },
    keyboard: {
      type: async (value: string) => {
        typed.push(value);
        text += value;
        refreshList();
        draw();
      },
      press: async (key: string) => {
        if (key === "Backspace") text = text.slice(0, -1);
        refreshList();
        draw();
      },
    },
    on: () => {},
    off: () => {},
  };
  return { browser: { getPage: async () => page }, typed, waits, draft: () => ({ text, pills }) };
}

const RUN_THREADS: Array<[string, string]> = [
  ["thr_tests1", "Live check: tests report setup."],
  [CURRENT, "Live check staged answer"],
  ["thr_fixture", "Live check fixture"],
];

async function stage(model: Model) {
  const stub = stubBrowser(model);
  const result = JSON.parse(await loadProbe()(stub.browser, BASE, { path: PATH, step: "stage" })) as Result;
  return { result, ...stub };
}

const checks = (result: Result) => result.failures.map((f) => f.check);

beforeAll(() => {
  // jsdom has no innerText; the message box's text is its textContent here.
  Object.defineProperty(HTMLElement.prototype, "innerText", { configurable: true, get(this: HTMLElement) { return this.textContent ?? ""; } });
});

describe("answers stage: the mention", () => {
  it("types '@' and the leading word of another thread the run made, picks BB's option, and keeps the chip", async () => {
    const { result, typed } = await stage({ threads: RUN_THREADS });
    expect(checks(result)).toEqual([]);
    expect(result.pass).toBe(true);
    // The first other thread in the sidebar, its exact title prefix up to the first non-word character.
    expect(result.seen.mentionQuery).toBe("Live");
    expect(typed).toContain(" @Live");
    expect(result.seen.mentionOption).toBe("Live check: tests report setup.");
    expect(result.seen.before?.pills).toBe(1);
    expect(result.seen.after?.pills).toBe(1);
  });

  it("never takes the answer's own thread: with only it in the sidebar there is no query, and the check fails", async () => {
    const { result, typed } = await stage({ threads: [[CURRENT, "Live check staged answer"]] });
    expect(result.pass).toBe(false);
    expect(result.seen.mentionQuery).toBe(null);
    expect(checks(result)).toContain("another thread of the run to mention, by its title");
    // Nothing was typed for a mention: no bare "@".
    expect(typed.some((t) => t.includes("@"))).toBe(false);
  });

  it("an empty query fails: a title with no leading word gives none, and no bare '@' is typed", async () => {
    const { result, typed } = await stage({ threads: [["thr_x", " : untitled"], [CURRENT, "Live check staged answer"]] });
    expect(result.pass).toBe(false);
    expect(result.seen.mentionQuery).toBe(null);
    expect(checks(result)).toContain("another thread of the run to mention, by its title");
    expect(typed.some((t) => t.includes("@"))).toBe(false);
  });

  it("fails, not carries on, when BB's list offers no option within the wait, and leaves no '@query' in the draft", async () => {
    const { result, waits, draft } = await stage({ threads: RUN_THREADS, offers: () => [] });
    expect(result.pass).toBe(false);
    expect(checks(result)).toContain('BB\'s @ list offers an option for "Live"');
    expect(waits[0]).toBeGreaterThanOrEqual(5000);
    expect(draft().text).toBe("Before I decide:");
    expect(draft().pills).toEqual([]);
  });

  it("the old way, a bare '@', gets nothing from BB 0.51's list (the stub's model): the probe no longer types it", async () => {
    const { typed } = await stage({ threads: RUN_THREADS });
    expect(typed).not.toContain(" @");
  });
});
