// @vitest-environment jsdom
// The answers probe's stage step against a stub page: the DOM is jsdom, and a small model plays BB's
// message box, its "@" list and the fence's buttons. BB's parts are its captured 0.51 pages (bb-page):
// the sidebar's rows, the "@" list's rows and the draft's chips are copies of captured ones under the
// model's ids and titles. It checks the probe's own logic (the mention it asks for, and what it does
// when none is offered), not BB, Chromium or the fence.
import { beforeAll, describe, expect, it } from "vitest";
import { BB, bbPage, from } from "./bb-page";
import { loadProbe as loadProbeFile } from "./probe-harness";

const BASE = "http://127.0.0.1:41000";
const CURRENT = "thr_answer1";
const PATH = `/projects/proj_p1/threads/${CURRENT}`;

type Result = { pass: boolean; failures: Array<{ check: string; expected: unknown; actual: unknown }>; seen: { mentionQuery?: string | null; mentionTitle?: string | null; mentionOption?: string; before?: { draft: string; pills: number }; after?: { draft: string; pills: number } } };

/** Compiles the probe like the runner does (bb-dom.js first), with its waits shortened 50 times. */
const loadProbe = () => loadProbeFile("answers");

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

/** Puts `to` for `from` in every text and attribute under `node`: a captured row becomes the model's. */
function relabel(node: Element, from: string, to: string) {
  for (const el of [node, ...node.querySelectorAll("*")]) {
    for (const { name, value } of [...el.attributes]) if (value.includes(from)) el.setAttribute(name, value.split(from).join(to));
    for (const child of el.childNodes) if (child.nodeType === child.TEXT_NODE && child.textContent!.includes(from)) child.textContent = child.textContent!.split(from).join(to);
  }
}

/** Copies of `template`, one per item, relabelled by `label`, in its place. */
function copies<T>(template: Element, items: T[], label: (copy: Element, item: T) => void) {
  template.replaceWith(
    ...items.map((item) => {
      const copy = template.cloneNode(true) as Element;
      label(copy, item);
      return copy;
    }),
  );
}

/** The text of a captured node's first title or text: what a row offers or a chip names. */
const named = (node: Element) => (node.getAttribute("title") ?? node.textContent ?? "").trim();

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
    // BB 0.51's message box with its "@" list open, the thread list beside it, a captured chip to copy,
    // and the banner stack's items the model asks for: an approval banner, or another item (a child
    // thread's notice).
    bbPage("mention.query", [
      from("sidebar.threads", BB.sidebarSection!.css, "body"),
      from("composer.chips", BB.mentionChip!.css, `${BB.composerEditor!.css} p`),
      ...(model.banner === undefined ? [] : [from("banner.approval", BB.banner!.css, BB.bannerStack!.css)]),
      ...(model.notice === undefined ? [] : [from("banner.child", BB.bannerCard!.css, BB.bannerStack!.css)]),
    ]);
    // The thread list: a captured row per model thread. Its link is an empty overlay whose name is
    // "Open <title>"; the title is the sibling .bb-thread-title, carrying it as its `title` too.
    const rows = [...document.querySelectorAll(BB.sidebarRowBox!.css)];
    for (const extra of rows.slice(1)) extra.remove();
    const captured = rows[0]!.querySelector(BB.sidebarRow!.css)!;
    const [capturedId, capturedTitle] = [captured.getAttribute(BB.sidebarRow!.attr!)!, named(rows[0]!.querySelector(BB.sidebarTitle!.css)!)];
    copies(rows[0]!, model.threads, (copy, [id, title]) => {
      relabel(copy, capturedId, id);
      relabel(copy, capturedTitle, title);
    });
    // The "@" list (live diagnostic, 37.1 R7): inside the message box's anchor, above the editor, rows
    // under group headings with no listbox or option role. Its threads' rows are the model's offers;
    // the projects group stays as captured. No offers: no list.
    const menu = document.querySelector(BB.mentionMenu!.css)!;
    if (options.length === 0) menu.remove();
    else {
      const row = menu.querySelector(BB.mentionRow!.css)!;
      const was = named(row);
      copies(row, options, (copy, option) => relabel(copy, was, option));
    }
    // The draft: the typed text, then the chips (copies of the captured one), then the answer once staged.
    const paragraph = document.querySelector(`${BB.composerEditor!.css} p`)!;
    const chip = document.querySelector(BB.mentionChip!.css)!;
    const chipName = chip.textContent!.trim();
    paragraph.replaceChildren(
      text,
      ...pills.map((pill) => {
        const copy = chip.cloneNode(true) as Element;
        relabel(copy, chipName, pill);
        return copy;
      }),
      staged ? "\n\nYes, deploy it" : "",
    );
    // A banner whose whole text is the model's: neither it nor what holds it is the row.
    if (model.banner !== undefined) document.querySelector(BB.banner!.css)!.textContent = model.banner;
    if (model.notice !== undefined) {
      const notice = [...document.querySelectorAll(BB.bannerCard!.css)].find((card) => !card.matches(BB.banner!.css))!;
      notice.querySelector("button")!.textContent = model.notice;
    }
    if (model.anchor === false) {
      const anchor = document.querySelector(BB.composerAnchor!.css)!;
      anchor.replaceWith(...anchor.childNodes);
    }
    // genui-next's own card, its two answers and their status line.
    document.body.insertAdjacentHTML(
      "beforeend",
      `<section data-gnx-fence-view="core.card"><button data-gnx-fence-view="interactive.button" aria-pressed="${staged}" data-gnx-answer-state="${staged ? "staged" : "idle"}" aria-describedby="st">Deploy</button>` +
        `<button data-gnx-fence-view="interactive.button" aria-pressed="false" data-gnx-answer-state="idle" aria-describedby="st">Wait</button>` +
        `<p id="st" aria-live="polite" data-gnx-answer-status="">${staged ? "Added to your message" : ""}</p></section>`,
    );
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
      const row = el.closest(BB.mentionRow!.css);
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
    expect(waits.find((w) => (w.arg as { title?: string } | null)?.title === "Live check: tests report setup.")?.timeout).toBeGreaterThanOrEqual(5000);
    expect(draft().text).toBe("Before I decide:");
    expect(draft().pills).toEqual([]);
  });

  it("reads each title from the row's title span: BB's link itself is an empty overlay", async () => {
    const { result } = await stage({ threads: RUN_THREADS });
    expect(result.seen.mentionTitle).toBe("Live check: tests report setup.");
    // Nothing of the title is the link's own text in BB's row (the run's first failure: every title read "").
    expect([...document.querySelectorAll(BB.sidebarRow!.css)].every((a) => a.textContent === "")).toBe(true);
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
    expect(document.querySelector(BB.banner!.css)?.querySelector("[data-gnx-probe-mention]") ?? null).toBe(null);
    expect(document.querySelector(BB.banner!.css)?.hasAttribute("data-gnx-probe-mention")).toBe(false);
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
