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

type Result = { pass: boolean; failures: Array<{ check: string; expected: unknown; actual: unknown }>; seen: { mentionQuery?: string | null; mentionTitle?: string | null; mentionOption?: string; before?: { draft: string; pills: number }; after?: { draft: string; pills: number } } };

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
  /** The labels BB's "@" list offers for a query (BB 0.51 searches only once there is text after "@"). */
  offers?: (query: string) => string[];
  /** Mention chips already in the draft. */
  pills?: string[];
  /** The list shows only after this many of the probe's polls (BB's debounce and fetch). */
  lateBy?: number;
  /** A banner's text in the message box's banner stack (above the editor and its menu). */
  banner?: string;
  /** A notice in the banner stack that is not a banner section (any other item there). */
  notice?: string;
  /** false: a message box without BB 0.51's anchor (menu and editor straight in it, after the banners). */
  anchor?: boolean;
}

/** A page whose message box, "@" list and card follow `model`; `typed` collects what the probe types. */
function stubBrowser(model: Model) {
  const typed: string[] = [];
  const waits: Array<{ timeout: number; arg: unknown }> = [];
  let text = "";
  let pills: string[] = [...(model.pills ?? [])];
  let staged = false;
  let options: string[] = [];
  const offers = model.offers ?? ((query: string) => (query === "" ? [] : model.threads.map(([, title]) => title).filter((title) => title.startsWith(query))));
  const queryNow = () => /(?:^|\s)@(\S*)$/.exec(text)?.[1] ?? null;
  const draw = () => {
    const draft = `${text}${pills.map((p) => `<span contenteditable="false">${p}</span>`).join("")}${staged ? "\n\nYes, deploy it" : ""}`;
    // BB 0.51's thread-list row: the link is an empty overlay (its name is "Open <title>"), and the title is
    // a sibling span carrying it as its `title`.
    const sidebar = model.threads
      .map(([id, title]) => `<span class="row"><a data-sidebar-thread-id="${id}" href="/projects/proj_p1/threads/${id}" aria-label="Open ${title}"></a><span><span class="bb-thread-title" title="${title}"><span>${title}</span></span></span></span>`)
      .join("");
    // BB 0.51's "@" menu (live diagnostic, 37.1 R7): inside the message box, above the editor, in groups
    // under a heading; its rows carry no listbox or option role: an icon and the title.
    const list = options.length === 0 ? "" : `<div class="stub-menu"><div>Threads</div>${options.map((o) => `<div class="stub-row"><svg></svg><span>${o}</span></div>`).join("")}</div>`;
    document.body.innerHTML =
      `<nav>${sidebar}</nav>` +
      `<section data-gnx-fence-view="core.card"><button data-gnx-fence-view="interactive.button" aria-pressed="${staged}" data-gnx-answer-state="${staged ? "staged" : "idle"}" aria-describedby="st">Deploy</button>` +
      `<button data-gnx-fence-view="interactive.button" aria-pressed="false" data-gnx-answer-state="idle" aria-describedby="st">Wait</button>` +
      `<p id="st" aria-live="polite" data-gnx-answer-status="">${staged ? "Added to your message" : ""}</p></section>` +
      // BB 0.51's message box: the banner stack first, then the anchor holding the menu and the editor.
      `<div data-app-composer=""><div class="grid">${model.banner === undefined ? "" : `<section data-testid="stub-banner"><p>${model.banner}</p></section>`}${model.notice === undefined ? "" : `<div class="notice">${model.notice}</div>`}</div>` +
      (model.anchor === false ? `${list}<div contenteditable="true">${draft}</div></div>` : `<div data-follow-up-composer-anchor="">${list}<div contenteditable="true">${draft}</div></div></div>`);
  };
  let pending: string[] | null = null;
  let late = 0;
  const refreshList = () => {
    const query = queryNow();
    const next = query === null ? [] : offers(query);
    if ((model.lateBy ?? 0) > 0 && next.length > 0) {
      pending = next;
      late = model.lateBy ?? 0;
      options = [];
    } else options = next;
  };
  const tick = () => {
    if (pending === null) return;
    late -= 1;
    if (late <= 0) {
      options = pending;
      pending = null;
      draw();
    }
  };
  const handle = (el: Element) => ({
    evaluate: async (fn: (el: Element, ...args: unknown[]) => unknown, ...args: unknown[]) => fn(el, ...args),
    click: async () => {
      const row = el.closest(".stub-row");
      if (row !== null) {
        // BB replaces "@query" with the mention's chip.
        text = text.replace(/@\S*$/, "");
        pills = [...pills, row.textContent ?? ""];
        options = [];
      } else if (el.textContent === "Deploy") staged = true;
      draw();
    },
  });
  const page = {
    goto: async () => draw(),
    emulateMediaFeatures: async () => {},
    waitForFunction: async (fn: (arg: unknown) => unknown, opts: { timeout: number }, arg: unknown) => {
      waits.push({ timeout: opts.timeout, arg });
      // Polls like Puppeteer: the page may change between polls (a late list).
      for (let poll = 0; poll < 5; poll += 1) {
        if (fn(arg)) return;
        tick();
      }
      throw new Error("waitForFunction timed out");
    },
    click: async () => {},
    evaluate: async (fn: (arg?: unknown) => unknown, arg?: unknown) => fn(arg),
    $$: async (selector: string) => [...document.querySelectorAll(selector)].map(handle),
    waitForSelector: async (selector: string, opts: { timeout: number }) => {
      waits.push({ timeout: opts.timeout, arg: selector });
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
    expect(checks(result)).toContain('BB\'s @ list offers the thread "Live check: tests report setup." for "@Live"');
    // The wait for the thread's option, by its title, lasts MENTION_WAIT_MS.
    expect(waits.find((w) => w.arg === "Live check: tests report setup.")?.timeout).toBeGreaterThanOrEqual(5000);
    expect(draft().text).toBe("Before I decide:");
    expect(draft().pills).toEqual([]);
  });

  it("reads each title from the row's title span: BB's link itself is an empty overlay", async () => {
    const { result } = await stage({ threads: RUN_THREADS });
    expect(result.seen.mentionTitle).toBe("Live check: tests report setup.");
    // Nothing of the title is the link's own text in BB's row (the run's first failure: every title read "").
    expect([...document.querySelectorAll("a[data-sidebar-thread-id]")].every((a) => a.textContent === "")).toBe(true);
  });

  it("picks the option holding the thread's title, not BB's first option (files and folders come first)", async () => {
    const files = (query: string) => (query === "" ? [] : ["Live notes.md", "Live/", ...RUN_THREADS.map(([, title]) => title).filter((title) => title.startsWith(query))]);
    const { result, draft } = await stage({ threads: RUN_THREADS, offers: files });
    expect(checks(result)).toEqual([]);
    expect(result.seen.mentionOption).toBe("Live check: tests report setup.");
    expect(draft().pills).toEqual(["Live check: tests report setup."]);
  });

  it("fails when the list offers options but none is the thread, and leaves no '@query' in the draft", async () => {
    const { result, draft } = await stage({ threads: RUN_THREADS, offers: (query) => (query === "" ? [] : ["Live notes.md"]) });
    expect(result.pass).toBe(false);
    expect(checks(result)).toContain('BB\'s @ list offers the thread "Live check: tests report setup." for "@Live"');
    expect(draft().text).toBe("Before I decide:");
    expect(draft().pills).toEqual([]);
  });

  it("finds the row by its title in BB 0.51's menu, which has no option role, inside the message box", async () => {
    const { result } = await stage({ threads: RUN_THREADS });
    expect(document.querySelectorAll('[role="option"], [role="listbox"]').length).toBe(0);
    expect(checks(result)).toEqual([]);
    expect(result.seen.mentionOption).toBe("Live check: tests report setup.");
  });

  it("never takes a chip already in the draft for the menu's row", async () => {
    const { result, draft } = await stage({ threads: RUN_THREADS, pills: ["Live check: tests report setup."] });
    expect(checks(result)).toEqual([]);
    expect(draft().pills).toEqual(["Live check: tests report setup.", "Live check: tests report setup."]);
  });

  it("never clicks a chip in the draft when the menu has no row for the thread", async () => {
    const { result, draft } = await stage({ threads: RUN_THREADS, pills: ["Live check: tests report setup."], offers: (query) => (query === "" ? [] : ["Live notes.md"]) });
    expect(result.pass).toBe(false);
    expect(checks(result)).toContain('BB\'s @ list offers the thread "Live check: tests report setup." for "@Live"');
    expect(draft().pills).toEqual(["Live check: tests report setup."]);
  });

  it("waits for a list that comes after the first poll (BB's debounce and search)", async () => {
    const { result } = await stage({ threads: RUN_THREADS, lateBy: 2 });
    expect(checks(result)).toEqual([]);
    expect(result.seen.mentionOption).toBe("Live check: tests report setup.");
  });

  it("never clicks a banner in the message box whose text is the title; the row is in the anchor", async () => {
    const { result, draft } = await stage({ threads: RUN_THREADS, banner: "Live check: tests report setup." });
    expect(checks(result)).toEqual([]);
    expect(draft().pills).toEqual(["Live check: tests report setup."]);
    expect(document.querySelector('section[data-testid="stub-banner"]')?.hasAttribute("data-gnx-probe-mention")).toBe(false);
  });

  it("searches only the anchor: any other item in the banner stack with the title is never clicked", async () => {
    const { result, draft } = await stage({ threads: RUN_THREADS, notice: "Live check: tests report setup." });
    expect(checks(result)).toEqual([]);
    expect(draft().pills).toEqual(["Live check: tests report setup."]);
  });

  it("without the anchor, still never clicks a banner whose text is the title", async () => {
    const { result, draft } = await stage({ threads: RUN_THREADS, banner: "Live check: tests report setup.", anchor: false });
    expect(checks(result)).toEqual([]);
    expect(draft().pills).toEqual(["Live check: tests report setup."]);
  });

  it("with no row for the thread, the failure names the menu's own text, not the banner stack's", async () => {
    const { result } = await stage({ threads: RUN_THREADS, banner: "Update ready", offers: (query) => (query === "" ? [] : ["Live notes.md"]) });
    const failure = result.failures.find((f) => f.check.startsWith("BB's @ list offers the thread"));
    expect(String(failure?.actual)).toContain("Live notes.md");
    expect(String(failure?.actual)).not.toContain("Update ready");
    expect(String(failure?.actual)).not.toContain("Before I decide:");
  });

  it("the old way, a bare '@', gets nothing from BB 0.51's list (the stub's model): the probe no longer types it", async () => {
    const { typed } = await stage({ threads: RUN_THREADS });
    expect(typed).not.toContain(" @");
  });
});
