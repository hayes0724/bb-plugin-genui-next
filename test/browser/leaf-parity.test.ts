// @vitest-environment jsdom
// The leaf-parity probe's table against the registry, and its predicates'
// own logic against stub pages (jsdom; the runner's page is scripted). The
// table fails when a registered setting path has no row, when a row names a
// path the registry does not have, or when a live row has no predicate.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { settingsInventory } from "../../features/contract/contract";
import { LEAF_TITLES, valueLabel } from "../../features/genui/manager-model";
import { STYLE_DEFAULTS, STYLE_LEAF_NAMES, STYLE_LEAVES, type StyleLeaf } from "../../features/genui/schema";
import { presetAssets, presetSections, settingsGroups } from "../../features/settings";
import { attr, BB, bbOwnOf, bbPage, COMPUTED, computed, computedOf, type Edit, from, later, remove } from "./bb-page";
import { loadProbe as loadProbeFile, onFakeClock, runInPage } from "./probe-harness";

type Row = {
  path: string;
  elsewhere?: string;
  evidence?: string[];
  label?: string;
  choices?: { value: string; label: string }[];
  component?: string;
  leaf?: string;
  valuePath?: string;
  defaultValue?: unknown;
  sample?: unknown;
  write?: string[];
  inherit?: string[];
  pages?: string[];
  needs?: string[];
  setup?: string[][];
  teardown?: string[][];
};
type Reading = { check: string; ok: boolean; expected: unknown; actual: unknown };
type Result = { pass: boolean; failures: { check: string }[]; rows?: Row[]; predicates?: string[]; readings?: Reading[]; holds?: boolean };

/**
 * The probe compiled like the runner does (bb-dom.js first), run on a fake clock: its waits and polls
 * advance frame by frame, so they run as written and nothing passes on the host's speed.
 */
const probe = loadProbeFile("leaf-parity", { replace: [] });
const run = async (params: unknown, browser?: unknown): Promise<Result> => JSON.parse(await onFakeClock(() => probe(browser, "http://bb.test", params))) as Result;

const inventory = settingsInventory(settingsGroups, presetAssets, presetSections);
const registered = [...inventory.leaves.map((leaf) => leaf.path), ...(inventory.sections ?? []).map((section) => section.path)];
const groupOf = (path: string) => settingsGroups.find((group) => group.list.some((leaf: { path: string }) => leaf.path === path))!;
const leafOf = (path: string) => inventory.leaves.find((leaf) => leaf.path === path);
const sectionOf = (path: string) => (inventory.sections ?? []).find((section) => section.path === path);

describe("the leaf-parity table", () => {
  it("has exactly one row for every registered setting path, personal and family ones included", async () => {
    const { rows } = await run({ step: "rows" });
    const paths = rows!.map((row) => row.path);
    expect(new Set(paths).size).toBe(paths.length);
    expect([...paths].sort()).toEqual([...registered].sort());
  });

  it("gives every live row a predicate, and no predicate lacks a live row", async () => {
    const { rows, predicates } = await run({ step: "rows" });
    const live = rows!.filter((row) => row.elsewhere === undefined).map((row) => row.path);
    expect([...predicates!].sort()).toEqual([...live].sort());
  });

  it("leaves only personal selections elsewhere, each with its reason and evidence", async () => {
    const { rows } = await run({ step: "rows" });
    const elsewhere = rows!.filter((row) => row.elsewhere !== undefined);
    expect(elsewhere.map((row) => row.path).sort()).toEqual(
      (inventory.sections ?? []).filter((section) => section.kind === "personal").map((section) => section.path).sort(),
    );
    for (const row of elsewhere) {
      expect(row.elsewhere).toMatch(/^a personal selection, not a look leaf: \S/);
      expect(row.evidence!.length).toBeGreaterThan(0);
      expect(row.write).toBeUndefined();
      expect(row.inherit).toBeUndefined();
    }
  });

  it("writes each leaf's sample with the leaf's own CLI command, and inherits it back", async () => {
    const { rows } = await run({ step: "rows" });
    for (const row of rows!.filter((entry) => leafOf(entry.path) !== undefined)) {
      const leaf = leafOf(row.path)!;
      const group = groupOf(row.path);
      const text = row.write!.at(-1)!;
      expect(row.write, row.path).toEqual(group.command(leaf.key, text));
      expect(group.parseText(leaf.key, text), row.path).toEqual({ ok: true, value: row.sample });
      expect(group.schema.shape[leaf.key].safeParse(row.sample).success, row.path).toBe(true);
      expect(row.defaultValue, row.path).toEqual(leaf.default);
      expect(row.sample, row.path).not.toEqual(leaf.default);
      expect(row.inherit, row.path).toEqual(["theme", "inherit", row.path]);
      // The editor's name for a leaf is its label in `theme schema --json`; the row adds none.
      expect(row.label, row.path).toBeUndefined();
      expect(row.pages!.length, row.path).toBeGreaterThan(0);
    }
  });

  it("names each style setting as the Style section does, with its values' labels, sample and default", async () => {
    const { rows } = await run({ step: "rows" });
    const style = rows!.filter((row) => row.path.startsWith("genui.style.") || row.path === "genui.componentStyle.<id>");
    expect(style.map((row) => row.path)).toEqual([...STYLE_LEAF_NAMES.map((leaf) => `genui.style.${leaf}`), "genui.componentStyle.<id>"]);
    for (const row of style) {
      const leaf = (row.leaf ?? row.path.slice("genui.style.".length)) as StyleLeaf;
      expect(row.label, row.path).toBe(LEAF_TITLES[leaf]);
      expect((STYLE_LEAVES[leaf] as readonly string[]).includes(row.sample as string), row.path).toBe(true);
      if (row.component === undefined) {
        expect(row.choices, row.path).toEqual(STYLE_LEAVES[leaf].map((value) => ({ value, label: valueLabel(leaf, value) })));
        expect(row.defaultValue, row.path).toBe(sectionOf(row.path)!.default);
        expect(row.defaultValue, row.path).toBe(STYLE_DEFAULTS[leaf]);
        expect(row.write, row.path).toEqual(["genui", "style", "set", leaf, row.sample]);
        expect(row.inherit, row.path).toEqual(["genui", "style", "inherit", leaf]);
      } else {
        // A component's own style inherits the shared one when unset.
        expect(row.defaultValue).toBeNull();
        expect(row.valuePath).toBe(`genui.componentStyle.${row.component}.${leaf}`);
        expect(row.write).toEqual(["genui", "style", "set", leaf, row.sample, "--component", row.component]);
        expect(row.inherit).toEqual(["genui", "style", "inherit", leaf, "--component", row.component]);
      }
      expect(row.sample, row.path).not.toBe(STYLE_DEFAULTS[leaf]);
    }
  });
});


// ---------------------------------------------------------------- predicates on captured pages

const statedIn = (element: Element, attribute: string, prop: string): string | undefined => {
  const json = element.getAttribute(attribute);
  return json === null ? undefined : (JSON.parse(json) as Record<string, string>)[prop];
};
/** A property an element is styled with inline as var(--x): `vars["--x"]`, as the browser resolves it. */
function inlineVar(element: Element, prop: string, vars: Record<string, string>): string | undefined {
  for (const declaration of ((element as HTMLElement).style?.cssText ?? "").split(";")) {
    const match = /^\s*([\w-]+)\s*:\s*var\((--[\w-]+)\)\s*$/.exec(declaration);
    if (match !== null && (match[1] === prop || (match[1] === "border-radius" && prop === "border-top-left-radius"))) return vars[match[2]!] ?? "";
  }
  return undefined;
}

/**
 * A page over jsdom, as Puppeteer runs it: evaluate rebuilds the callback in this window, and the page
 * is what the step's goto draws. jsdom has no cascade, so getComputedStyle reads the capture
 * (computedOf). With genui-next's sheets on, a `data-computed-gnx` edit (`-gnx-before` for a ::before)
 * states what they change on a page captured with them off; the chat-on page is captured restyled. With
 * a <style data-gnx-*> disabled the page shows BB's own: the element's restyle-off twin (bbOwnOf) where
 * it has one, else the element as captured. An element styled inline with var(--x) reads `vars["--x"]`;
 * genui-next's own markup reads its `data-computed`, and anything else is jsdom's.
 */
function stubBrowser({ vars = {}, draw = {} }: { vars?: Record<string, string>; draw?: Record<string, () => void> } = {}) {
  const real = window.getComputedStyle.bind(window);
  window.getComputedStyle = ((element: Element, pseudo?: string | null) => {
    const before = pseudo === "::before";
    const off = [...document.querySelectorAll("style")].some((style) => style.disabled);
    const jsdom = real(element, pseudo);
    const read = (name: string): string => {
      if (!off) {
        const restyled = statedIn(element, before ? "data-computed-gnx-before" : "data-computed-gnx", name);
        if (restyled !== undefined) return restyled;
      } else {
        // BB's own where no capture holds it: see THREAD_GAP.
        const own = statedIn(element, "data-computed-bb", name);
        if (own !== undefined) return own;
      }
      const inline = inlineVar(element, name, vars);
      if (inline !== undefined) return inline;
      const shown = off ? (bbOwnOf(element) ?? element) : element;
      const rule = COMPUTED[name];
      if (rule !== undefined && (rule.only === undefined || (before && rule.only === "::before"))) {
        try {
          return computedOf(shown, name, before ? "::before" : undefined);
        } catch {
          // Outside a captured region: genui-next's own markup on a page of its own.
        }
      }
      return statedIn(shown, before ? "data-computed-before" : "data-computed", name) ?? jsdom.getPropertyValue(name);
    };
    return { getPropertyValue: read, opacity: read("opacity"), display: read("display"), color: read("color"), borderTopLeftRadius: read("border-top-left-radius") } as unknown as CSSStyleDeclaration;
  }) as typeof window.getComputedStyle;
  const visits: string[] = [];
  const page = {
    goto: async (url: string) => {
      visits.push(url);
      draw[new URL(url).pathname]?.();
    },
    evaluate: async (fn: (arg: unknown) => unknown, arg: unknown) => runInPage(fn, arg),
    evaluateOnNewDocument: async () => {},
  };
  return { browser: { getPage: async () => page }, visits, restore: () => (window.getComputedStyle = real) };
}

const PAGES = { thread: "/projects/p/threads/t", newThread: "/projects/p", running: "/r", unread: "/u", approval: "/a", terminal: "/t" };
let restore = () => {};
// The root's font size, which a card's rem padding is read against, on a page of genui-next's own markup.
const ROOT_FONT = () => document.documentElement.setAttribute("data-computed", JSON.stringify({ "font-size": "16px" }));
beforeEach(ROOT_FONT);
afterEach(() => {
  restore();
  for (const name of document.documentElement.getAttributeNames()) document.documentElement.removeAttribute(name);
  document.head.innerHTML = "";
  document.body.innerHTML = "";
});

/** genui-next's sheets, empty: jsdom has no cascade, so what they change is stated by `gnx`. */
const sheets = (...names: string[]) => void (document.head.innerHTML = names.map((name) => `<style data-gnx-${name}=""></style>`).join(""));
/** What genui-next's sheets show on every match while they are on. */
const gnx = (css: string, props: Record<string, string>, pseudo?: "::before") => computed(css, props, pseudo === undefined ? "data-computed-gnx" : "data-computed-gnx-before");
/**
 * BB's own `props` on every match while the sheets are on, as a part set to BB's look shows them:
 * each one's restyle-off twin's, read from the capture.
 */
function asBB(css: string, props: string[], pseudo?: "::before") {
  const found = [...document.querySelectorAll(css)];
  if (found.length === 0) throw new Error(`asBB: ${css} matches nothing`);
  for (const element of found) {
    const twin = bbOwnOf(element);
    if (twin === null) throw new Error(`asBB: ${css} has no restyle-off twin`);
    const attribute = pseudo === undefined ? "data-computed-gnx" : "data-computed-gnx-before";
    const values = Object.fromEntries(props.map((prop) => [prop, computedOf(twin, prop, pseudo)]));
    element.setAttribute(attribute, JSON.stringify({ ...JSON.parse(element.getAttribute(attribute) ?? "{}"), ...values }));
  }
}

/** The surface step for `path` on the page as drawn, or as `draw` draws each path it opens. */
async function surface(path: string, value: unknown, { vars, draw, ...params }: { vars?: Record<string, string>; draw?: Record<string, () => void>; [param: string]: unknown } = {}) {
  const stub = stubBrowser({ vars, draw });
  restore = stub.restore;
  try {
    return { result: await run({ step: "surface", path, value, pages: PAGES, timeoutMs: 200, ...params }, stub.browser), visits: stub.visits };
  } finally {
    stub.restore();
  }
}
const holds = async (path: string, value: unknown, params: Parameters<typeof surface>[2] = {}) => (await surface(path, value, params)).result.holds;

// The probe's BB reads, by the registry; and genui-next's chat marks on the running turn.
const PARAGRAPH = `${BB.messageColumn!.css} ${BB.markdownParagraph!.css}`;
const LAYER = `${BB.timelinePanel!.css} > .gnx-bg-layer`;
const COLUMN = `${BB.timelinePanel!.css} ${BB.readingColumn!.css}`;
const ROOT_LAYER = `${BB.newThreadPanel!.css} > .gnx-bg-layer`;
const FINISHED = '[data-gnx-chat-work="command"]:not([data-gnx-chat-running])';
const RUNNING = '[data-gnx-chat-work="command"][data-gnx-chat-running]';
const header = (row: string) => `${row} [data-gnx-chat-step]`;
const HOLDER = `${RUNNING} [data-gnx-chat-icon]`;
const GLYPH = `${HOLDER} > ${BB.stepIcon!.css}`;
const TERMINAL = "bash";

/** BB's prompt box, with the chat restyle's shadow when `restyled`. */
function promptPage(restyled: boolean, edits: Edit[] = []) {
  sheets("chat-style");
  bbPage("composer.empty", [...(restyled ? [gnx(BB.promptForm!.css, { "box-shadow": "rgb(0, 0, 0) 0px 1px 2px 0px" })] : []), ...edits]);
}
/**
 * BB 0.51's running turn, captured with the chat restyle on: one summary, "Running 2 commands", open
 * over a finished step and the running one, the running one's icon replaced by the drive loader, both
 * verbs shimmering and the labels surface chips. BB's own look is its restyle-off twin. `prepare` runs
 * on the loaded page.
 */
function runningTurn(edits: Edit[] = [], prepare = () => {}) {
  sheets("chat-style");
  bbPage("timeline.running.chat-on", edits, { bbOwn: "timeline.running" });
  prepare();
}
/** The running step's row moved before the finished one's. */
const runningFirst = () => void document.querySelector(FINISHED)!.before(document.querySelector(RUNNING)!);
/** BB's own loader place: the running step's icon showing, nothing painted before it. */
const loaderAsBB = () => {
  asBB(HOLDER, ["background-image", "animation-name"], "::before");
  asBB(GLYPH, ["display"]);
};
/**
 * The running turn as a page first shows it: the summary's steps folded away until a click on it
 * opens them after a render (a second click would fold them again). Counts the clicks. The render
 * takes longer than one of the probe's 150 ms polls, so a probe that clicks on every poll clicks twice.
 */
function foldedTurn(prepare = () => {}) {
  runningTurn([], prepare);
  const tree = document.querySelector("[data-gnx-chat-tree]")!;
  const steps = [...tree.children];
  for (const step of steps) step.remove();
  let clicks = 0;
  document.querySelector('button[data-gnx-chat-step="summary"]')!.addEventListener("click", () => {
    clicks += 1;
    setTimeout(() => clicks === 1 && tree.append(...steps), 400);
  });
  return () => clicks;
}
/**
 * The thread pages were captured with genui-next's background on, so the reading column's captured
 * backdrop is its glass: BB's own, no backdrop, is stated here until a capture holds it.
 */
const THREAD_GAP = computed(COLUMN, { "backdrop-filter": "none" }, "data-computed-bb");
/** A finished thread with genui-next's background layer (its video), as captured. */
function threadPage(edits: Edit[] = []) {
  sheets("background");
  bbPage("thread.column", [THREAD_GAP, ...edits]);
}
function newThreadPage(edits: Edit[] = []) {
  sheets("background");
  bbPage("newThread", edits);
}
/**
 * The thread's right panel open on its terminal tab, as captured; its toggles work as BB's do: Hide
 * (inside the panel) shuts it, taking out the panel with its toolbar and terminal, and Show opens it.
 * `shut` starts it shut; `hideFirst` puts Show after the panel, so Hide comes first in the page.
 */
function terminalPage(edits: Edit[] = [], { shut = false, hideFirst = false } = {}) {
  sheets("fonts");
  bbPage("terminal.open", edits);
  const panel = document.querySelector(BB.secondaryPanel!.css)!;
  const [parent, next] = [panel.parentElement!, panel.nextSibling];
  const show = document.querySelector<HTMLElement>(BB.rightPanelShow!.css)!;
  show.addEventListener("click", () => panel.isConnected || parent.insertBefore(panel, next));
  panel.querySelector<HTMLElement>(BB.rightPanelToggle!.css)!.addEventListener("click", () => panel.remove());
  if (shut) panel.remove();
  if (hideFirst) panel.after(show);
  return panel;
}
/** BB's own terminal stack, as captured, drawn by xterm. */
const bbTerminalFont = () => `400 13px ${computedOf(document.documentElement, "--font-terminal")}`;
const canvasFonts = (fonts: string[] | undefined) => {
  if (fonts === undefined) delete (window as unknown as { __gnxProbeCanvasFonts?: string[] }).__gnxProbeCanvasFonts;
  else (window as unknown as { __gnxProbeCanvasFonts?: string[] }).__gnxProbeCanvasFonts = fonts;
};
afterEach(() => canvasFonts(undefined));

describe("the surface step", () => {
  it("holds for a part that shows when its consumer differs from BB's own look, and opens the row's page", async () => {
    promptPage(true);
    const { result, visits } = await surface("chat.promptBar", true);
    expect(result).toMatchObject({ pass: true, holds: true });
    expect(visits).toEqual(["http://bb.test/projects/p/threads/t"]);
  });

  it("fails a part said to show when its consumer is BB's own, and a part said off when it is restyled", async () => {
    promptPage(false);
    expect((await surface("chat.promptBar", true)).result).toMatchObject({ pass: false, holds: false });
    promptPage(true);
    expect((await surface("chat.promptBar", false)).result).toMatchObject({ pass: false, holds: false });
  });

  it("fails, with nothing read, when the consumer never shows", async () => {
    promptPage(false, [remove(BB.promptForm!.css)]);
    const { result } = await surface("chat.promptBar", false, { timeoutMs: 100 });
    expect(result).toMatchObject({ pass: false, holds: false, readings: [] });
    expect(result.failures[0]!.check).toMatch(/form\[data-promptbox\] on thread within 100 ms/);
  });

  it("reads a family as the stack's first name, and null as BB's own stack", async () => {
    const check = async (shown: string | null, value: string | null) => {
      sheets("fonts");
      bbPage("message.prose", shown === null ? [] : [gnx(PARAGRAPH, { "font-family": shown })]);
      return holds("fonts.sans", value);
    };
    expect(await check('"Georgia", system-ui', "Georgia")).toBe(true);
    expect(await check(null, null)).toBe(true);
    expect(await check('"Georgia", system-ui', null)).toBe(false);
    expect(await check(null, "Georgia")).toBe(false);
    expect(await check('"Courier New", system-ui', "Georgia")).toBe(false);
    // The family must come first: later in the stack it is only a fallback.
    expect(await check('"Courier New", "Georgia", system-ui', "Georgia")).toBe(false);
  });

  /**
   * A family with faces in the library is drawn under genui-next's alias (features/fonts/compose.ts):
   * the probe reads each role's resolution with fonts.get, from the page as fonts.js does. Here
   * fetch answers it; a role it does not name reads as BB's own.
   */
  const INTER = "gnx-font-0123456789abcdef";
  const FIRA = "gnx-font-fedcba9876543210";
  const ROLES = {
    sans: { kind: "library", family: "Inter", alias: INTER, faces: [{}] },
    mono: { kind: "library", family: "Fira Code", alias: FIRA, faces: [{}] },
    terminal: { kind: "library", family: "Fira Code", alias: FIRA, faces: [{}] },
  };
  function answerFontsGet(roles: Record<string, unknown> | null) {
    const asked: string[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (url: string, init?: { body?: string }) => {
      asked.push(`${url} ${init?.body ?? ""}`);
      if (roles === null) return { json: async () => ({ ok: false, error: { code: "not_found" } }) };
      return { json: async () => ({ ok: true, result: { roles } }) };
    }) as never;
    return { asked, restore: () => (globalThis.fetch = real) };
  }

  it("a library family is drawn under its alias: the role's alias holds for its family, nothing else does", async () => {
    const check = async (path: string, consumer: "p" | "code", stack: string, value: string, roles: Record<string, unknown> | null = ROLES) => {
      sheets("fonts");
      bbPage("message.prose", [gnx(consumer === "p" ? PARAGRAPH : `${PARAGRAPH} > code`, { "font-family": stack })]);
      const fonts = answerFontsGet(roles);
      try {
        return [await holds(path, value), fonts.asked];
      } finally {
        fonts.restore();
      }
    };
    const rpc = "/api/v1/plugins/genui-next/rpc/fonts.get null";
    expect(await check("fonts.sans", "p", `"${INTER}", system-ui`, "Inter")).toEqual([true, [rpc]]);
    // CSS matches a family without ASCII case.
    expect(await check("fonts.sans", "p", `"${INTER}", system-ui`, "inter")).toEqual([true, [rpc]]);
    expect(await check("fonts.sans", "p", `"${INTER}", system-ui`, "Fira Code")).toEqual([false, [rpc]]);
    // The mono role's alias on the text is not the sans role's family.
    expect(await check("fonts.sans", "p", `"${FIRA}", system-ui`, "Inter")).toEqual([false, [rpc]]);
    // A library role drawn by its family name is not drawing the library's faces.
    expect(await check("fonts.sans", "p", '"Inter", system-ui', "Inter")).toEqual([false, [rpc]]);
    expect(await check("fonts.mono", "code", `"${FIRA}", monospace`, "Fira Code")).toEqual([true, [rpc]]);
    expect(await check("fonts.mono", "code", `"${INTER}", monospace`, "Fira Code")).toEqual([false, [rpc]]);
    // A system family is drawn by its name, never an alias.
    const system = { ...ROLES, sans: { kind: "system", family: "Georgia", declared: false } };
    expect((await check("fonts.sans", "p", '"Georgia", system-ui', "Georgia", system))[0]).toBe(true);
    expect((await check("fonts.sans", "p", `"${INTER}", system-ui`, "Georgia", system))[0]).toBe(false);
    // With no resolution to read, only the family's own name holds.
    expect((await check("fonts.sans", "p", '"Georgia", system-ui', "Georgia", null))[0]).toBe(true);
    expect((await check("fonts.sans", "p", `"${INTER}", system-ui`, "Inter", null))[0]).toBe(false);
  });

  it("the terminal draws a library family under the terminal role's alias", async () => {
    const check = async (drawn: string[], value: string, roles: Record<string, unknown> = ROLES) => {
      terminalPage();
      canvasFonts(drawn);
      const fonts = answerFontsGet(roles);
      try {
        return await holds("fonts.terminal", value, { terminalTitle: TERMINAL });
      } finally {
        fonts.restore();
      }
    };
    expect(await check([`400 13px "${FIRA}", Menlo, monospace`], "Fira Code")).toBe(true);
    expect(await check([`400 13px "${FIRA}", Menlo, monospace`], "Inter")).toBe(false);
    expect(await check([`400 13px "${INTER}", Menlo, monospace`], "Fira Code")).toBe(false);
    expect(await check(['400 13px "Fira Code", Menlo, monospace'], "Fira Code")).toBe(false);
    // The terminal role, not the mono one, is read: here they differ.
    expect(await check([`400 13px "${FIRA}", Menlo, monospace`], "Fira Code", { ...ROLES, terminal: { kind: "library", family: "Fira Code", alias: INTER, faces: [{}] } })).toBe(false);
  });

  it("reads an exact value where one maps to one result", async () => {
    // The layer as captured: fully opaque.
    threadPage();
    expect(await holds("background.opacity", 1)).toBe(true);
    threadPage();
    expect(await holds("background.opacity", 0.4)).toBe(false);
  });

  it("opens a folded summary once to reach a finished step, as a person does", async () => {
    const clicks = foldedTurn();
    const { result, visits } = await surface("chat.workRows", true, { timeoutMs: 1000 });
    expect(result).toMatchObject({ pass: true, holds: true });
    expect(clicks()).toBe(1);
    expect(visits).toEqual(["http://bb.test/r"]);
  });

  it("workRows reads a finished step inside a running summary, and never the running step", async () => {
    // Both steps' headers are restyled as captured; one at a time shows BB's own padding. Then the
    // running step's row comes first, and must be passed over.
    const finishedOwn = () => asBB(header(FINISHED), ["padding-left"]);
    const runningOwn = () => asBB(header(RUNNING), ["padding-left"]);
    const table: [boolean, () => void, boolean][] = [
      [true, runningOwn, true],
      [false, runningOwn, false],
      [false, finishedOwn, true],
      [true, finishedOwn, false],
      [true, () => (runningOwn(), runningFirst()), true],
      [false, () => (finishedOwn(), runningFirst()), true],
    ];
    const got = [];
    for (const [value, prepare] of table) {
      runningTurn([], prepare);
      got.push(await holds("chat.workRows", value));
    }
    expect(got).toEqual(table.map(([, , held]) => held));
  });

  it("the loader reads the running step's own icon, not the shining summary over it", async () => {
    // The summary's own icon keeps the drive loader throughout.
    const table: [unknown, () => void, boolean][] = [
      ["drive", () => {}, true],
      ["bb", () => {}, false],
      ["bb", loaderAsBB, true],
      ["drive", loaderAsBB, false],
    ];
    const got = [];
    for (const [value, prepare] of table) {
      runningTurn([], prepare);
      got.push(await holds("chat.loader", value));
    }
    expect(got).toEqual(table.map(([, , held]) => held));
  });

  it("the loader opens a folded summary that shines over its steps, and reads the running step that shows after the click", async () => {
    const folded = async (value: unknown, prepare: () => void) => {
      const clicks = foldedTurn(prepare);
      return [await holds("chat.loader", value, { timeoutMs: 1000 }), clicks()];
    };
    expect(await folded("drive", () => {})).toEqual([true, 1]);
    expect(await folded("bb", () => {})).toEqual([false, 1]);
    expect(await folded("bb", loaderAsBB)).toEqual([true, 1]);
    expect(await folded("drive", loaderAsBB)).toEqual([false, 1]);
  });

  it("the unread marker reads BB's divider by its divider:<id> key, as a live run recorded it", async () => {
    // BB 0.51 keys the window item `divider:thread-unread-divider`; its overflow is visible as captured.
    const unread = (restyled: boolean) => () => {
      sheets("chat-style");
      bbPage("timeline.unread", restyled ? [gnx(BB.unreadDivider!.css, { overflow: "hidden" })] : []);
    };
    const table: [boolean, () => void, boolean][] = [
      [true, unread(true), true],
      [false, unread(true), false],
      [false, unread(false), true],
      [true, unread(false), false],
    ];
    const got = [];
    for (const [value, draw] of table) {
      draw();
      got.push(await holds("chat.unreadMarker", value));
    }
    expect(got).toEqual(table.map(([, , held]) => held));
  });

  it("reads an exact value where one maps to one result: the right value holds, a near or wrong one fails", async () => {
    const stated = (values: Record<string, string>) => `data-computed='${JSON.stringify(values)}'`;
    // A fence of genui-next's own on a page of its own.
    const card = () => {
      ROOT_FONT();
      document.body.innerHTML = `<div data-gnx-fence-view="core.card" ${stated({ "padding-top": "8px", "border-top-left-radius": "10px", "box-shadow": "rgba(0, 0, 0, 0.1) 0px 4px 6px", "border-top-color": "rgb(1, 2, 3)" })}></div><div data-gnx-fence-view="interactive.slider"><label>Level</label><div ${stated({ "column-gap": "4px" })}><input type="range" ${stated({ "accent-color": "rgb(9, 9, 9)" })}></div></div>`;
    };
    const vars = { "--radius": "6px", "--border": "rgb(1, 2, 3)", "--primary": "rgb(9, 9, 9)", "--foreground": "rgb(0, 0, 0)" };
    // scope opens the thread, then New thread: each its own page.
    const both = (thread: Edit[]) => ({ [PAGES.thread]: () => threadPage(thread), [PAGES.newThread]: () => newThreadPage() });
    const half = [gnx(ROOT_LAYER, { "mask-image": "linear-gradient(black 0%, black 35%, transparent 55%)" })];
    const pages: [string, Record<string, () => void> | (() => void), [unknown, boolean][]][] = [
      ["background.enabled", () => threadPage(), [[true, true], [false, false]]],
      ["background.enabled", () => threadPage([remove(LAYER)]), [[false, true], [true, false]]],
      ["background.scope", both([]), [["all", true], ["new-thread", false]]],
      ["background.scope", both([remove(LAYER)]), [["new-thread", true], ["all", false]]],
      ["background.halfOnNewThread", () => newThreadPage(half), [[true, true], [false, false]]],
      ["background.halfOnNewThread", () => newThreadPage(), [[false, true], [true, false]]],
      ["background.opacity", () => threadPage([gnx(LAYER, { opacity: "0.4" })]), [[0.4, true], [0.45, false], [0.401, false], [1, false]]],
      // The captured glass: 0.3 of 16px.
      ["background.glass", () => threadPage(), [[0.3, true], [0.35, false], [0.2, false], [0, false]]],
      ["background.fit", () => threadPage([gnx(`${LAYER} > video`, { "object-fit": "contain" })]), [["contain", true], ["cover", false], ["fill", false]]],
      ["background.fit", () => threadPage(), [["cover", true], ["contain", false]]],
      ["genui.style.density", card, [["compact", true], ["comfortable", false], ["roomy", false]]],
      ["genui.componentStyle.<id>", card, [["compact", true], [null, false], ["roomy", false]]],
      ["genui.style.radius", card, [["medium", true], ["small", false], ["inherit", false]]],
      ["genui.style.surface", card, [["raised", true], ["flat", false]]],
      ["genui.style.border", card, [["subtle", true], ["strong", false], ["none", false]]],
      ["genui.style.accent", card, [["primary", true], ["neutral", false]]],
    ];
    const results: [string, unknown, boolean][] = [];
    for (const [path, draw, cases] of pages) {
      for (const [value] of cases) {
        if (typeof draw === "function") draw();
        results.push([path, value, (await holds(path, value, { vars, ...(typeof draw === "function" ? {} : { draw }) })) === true]);
      }
    }
    expect(results).toEqual(pages.flatMap(([path, , cases]) => cases.map(([value, held]) => [path, value, held])));
  });

  it("the card's other style leaves: a flat card has no shadow, no border is transparent, the theme's radius is BB's, a neutral accent is the foreground", async () => {
    const stated = (values: Record<string, string>) => `data-computed='${JSON.stringify(values)}'`;
    const vars = { "--radius": "6px", "--border": "rgb(1, 2, 3)", "--primary": "rgb(9, 9, 9)", "--foreground": "rgb(0, 0, 0)" };
    const check = async (path: string, value: unknown, card: Record<string, string>, accent = "rgb(0, 0, 0)", gap = "16px") => {
      document.body.innerHTML = `<div data-gnx-fence-view="core.card" ${stated(card)}></div><div data-gnx-fence-view="interactive.slider"><label>Level</label><div ${stated({ "column-gap": gap })}><input type="range" ${stated({ "accent-color": accent })}></div></div>`;
      return holds(path, value, { vars });
    };
    expect(await check("genui.style.surface", "flat", { "box-shadow": "none" })).toBe(true);
    expect(await check("genui.style.surface", "raised", { "box-shadow": "none" })).toBe(false);
    expect(await check("genui.style.border", "none", { "border-top-color": "rgba(0, 0, 0, 0)" })).toBe(true);
    expect(await check("genui.style.border", "subtle", { "border-top-color": "rgba(0, 0, 0, 0)" })).toBe(false);
    expect(await check("genui.style.border", "strong", { "border-top-color": "rgb(100, 100, 100)" })).toBe(true);
    expect(await check("genui.style.border", "strong", { "border-top-color": "rgb(1, 2, 3)" })).toBe(false);
    expect(await check("genui.style.border", "subtle", { "border-top-color": "rgb(100, 100, 100)" })).toBe(false);
    expect(await check("genui.style.radius", "inherit", { "border-top-left-radius": "6px" })).toBe(true);
    expect(await check("genui.style.radius", "small", { "border-top-left-radius": "6px" })).toBe(false);
    expect(await check("genui.style.radius", "small", { "border-top-left-radius": "3px" })).toBe(true);
    expect(await check("genui.style.accent", "neutral", {})).toBe(true);
    expect(await check("genui.style.accent", "primary", {})).toBe(false);
    expect(await check("genui.style.density", "roomy", { "padding-top": "20px" })).toBe(true);
    expect(await check("genui.style.density", "roomy", { "padding-top": "19px" })).toBe(false);
    expect(await check("genui.componentStyle.<id>", null, { "padding-top": "12px" })).toBe(true);
  });

  it("density: the slider's row shows the shared value and the Card its own, so an override on the Card is read on both sides", async () => {
    const stated = (values: Record<string, string>) => `data-computed='${JSON.stringify(values)}'`;
    // A div inside the label comes first in the document: only the view's own div child is the row.
    const fence = (pad: string, gap: string | null) =>
      `<div data-gnx-fence-view="core.card" ${stated({ "padding-top": pad })}></div><div data-gnx-fence-view="interactive.slider"><label><div ${stated({ "column-gap": "0px" })}>Level</div></label>${gap === null ? "" : `<div ${stated({ "column-gap": gap })}><input type="range"></div>`}</div>`;
    const check = async (value: string, pad: string, gap: string | null, cardDensity?: string) => {
      document.body.innerHTML = fence(pad, gap);
      return (await surface("genui.style.density", value, cardDensity === undefined ? {} : { cardDensity })).result;
    };
    // No override: both follow the shared value (comfortable: p-3 and gap-2 at 16px).
    expect((await check("comfortable", "12px", "8px")).holds).toBe(true);
    // A Card showing roomy over a compact shared density (Paper): it holds only when the Card's override is named.
    expect((await check("compact", "20px", "4px", "roomy")).holds).toBe(true);
    const unnamed = await check("compact", "20px", "4px");
    expect(unnamed.holds).toBe(false);
    expect(unnamed.readings!.map((r) => [r.check, r.ok])).toEqual([["the card's padding (the shared density)", false], ["the slider row's gap (the shared density)", true]]);
    // The slider row is the shared side: a slider that took the Card's roomy, or no shared density at all, fails.
    const sliderRoomy = await check("compact", "20px", "16px", "roomy");
    expect(sliderRoomy.readings!.map((r) => [r.check, r.ok])).toEqual([["the card's padding (its own roomy)", true], ["the slider row's gap (the shared density)", false]]);
    expect((await check("compact", "8px", "8px")).holds).toBe(false);
    // An override that is not the one shown fails, and so does one that is no density.
    expect((await check("compact", "20px", "4px", "comfortable")).holds).toBe(false);
    await expect(check("compact", "20px", "4px", "huge")).rejects.toThrow(/PARAMS.cardDensity must be one of compact, comfortable, roomy/);
    // A fence with no slider row: nothing is read and the step fails.
    const noRow = await check("compact", "8px", null);
    expect(noRow).toMatchObject({ pass: false, holds: false, readings: [] });
  });

  it("glass 0 is BB's own column, and the video pauses on blur exactly when pauseOnBlur is on", async () => {
    const glass = async (now: string, value: number) => {
      threadPage([gnx(COLUMN, { "backdrop-filter": now })]);
      return holds("background.glass", value);
    };
    expect(await glass("none", 0)).toBe(true);
    expect(await glass("blur(0px)", 0)).toBe(false);
    expect(await glass("none", 0.5)).toBe(false);
    // The engine, as backdrop.ts: on a window blur it pauses when pauseOnBlur is on and BB has no focus.
    const pauses = async (setting: boolean, value: boolean) => {
      threadPage();
      const video = document.querySelector(`${LAYER} > video`)!;
      let paused = false;
      Object.defineProperty(video, "paused", { get: () => paused });
      const onBlur = () => {
        if (setting && !document.hasFocus()) paused = true;
      };
      window.addEventListener("blur", onBlur);
      try {
        return await holds("background.pauseOnBlur", value);
      } finally {
        window.removeEventListener("blur", onBlur);
      }
    };
    expect(await pauses(true, true)).toBe(true);
    expect(await pauses(false, false)).toBe(true);
    expect(await pauses(false, true)).toBe(false);
    expect(await pauses(true, false)).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(document, "hasFocus"), "hasFocus put back").toBe(false);
  });

  it("the running step: the loader paints in BB's icon's place by its kind, bb shows BB's icon, and the shimmer is the band's animation", async () => {
    const painted = (paint: Record<string, string>) => [gnx(HOLDER, paint, "::before")];
    const dots = painted({ "background-image": "radial-gradient(closest-side, red 90%, transparent)", "animation-name": "gnx-chat-px-a" });
    const orbit = painted({ "background-image": "linear-gradient(red 0px, red 0px)", "animation-name": "gnx-chat-orb-0, gnx-chat-orb-1" });
    // Square and round pixels at once are neither drive nor orbit.
    const mixed = painted({ "background-image": "linear-gradient(red 0px, red 0px), radial-gradient(closest-side, red 90%, transparent)", "animation-name": "gnx-chat-px-a" });
    const drive: [Edit[], () => void] = [[], () => {}];
    const bb: [Edit[], () => void] = [[], loaderAsBB];
    // BB's icon showing with the loader still painted beside it is not BB's own.
    const bbPainted: [Edit[], () => void] = [[], () => asBB(GLYPH, ["display"])];
    const table: [unknown, [Edit[], () => void], boolean][] = [
      ["drive", drive, true], ["dots", drive, false], ["orbit", drive, false], ["bb", drive, false],
      ["dots", [dots, () => {}], true], ["drive", [dots, () => {}], false],
      ["orbit", [orbit, () => {}], true], ["drive", [orbit, () => {}], false],
      ["bb", bb, true], ["drive", bb, false],
      ["bb", bbPainted, false], ["drive", [mixed, () => {}], false],
    ];
    const got = [];
    for (const [value, [edits, prepare]] of table) {
      runningTurn(edits, prepare);
      got.push([value, await holds("chat.loader", value)]);
    }
    expect(got).toEqual(table.map(([value, , held]) => [value, held]));
    // BB's hidden "Working..." placeholder shines on every thread page, outside the timeline's rows, and
    // comes first here: the verb read is the running row's.
    const shimmer = async (value: boolean, own: boolean) => {
      runningTurn([], () => {
        const placeholder = [...document.querySelectorAll(BB.shine!.css)].find((shine) => shine.closest("[data-timeline-row-id]") === null)!;
        document.body.prepend(placeholder);
        if (own) asBB(BB.runningVerb!.css, ["animation-name"]);
      });
      return holds("chat.shimmer", value);
    };
    expect(await shimmer(true, false)).toBe(true);
    expect(await shimmer(false, false)).toBe(false);
    expect(await shimmer(false, true)).toBe(true);
    expect(await shimmer(true, true)).toBe(false);
  });

  it("a tool row's label is a chip unless plain, and chat.enabled needs the root mark as well as the prompt box", async () => {
    // The captured labels are surface chips; an outline chip differs from BB's label by its ring alone.
    const chips = async (value: string, own: string[]) => {
      runningTurn([], () => own.length > 0 && asBB("[data-gnx-chat-label]", own));
      return holds("chat.toolChips", value);
    };
    expect(await chips("surface", [])).toBe(true);
    expect(await chips("plain", [])).toBe(false);
    expect(await chips("outline", ["background-color"])).toBe(true);
    expect(await chips("plain", ["background-color"])).toBe(false);
    expect(await chips("plain", ["box-shadow", "background-color"])).toBe(true);
    expect(await chips("outline", ["box-shadow", "background-color"])).toBe(false);
    const enabled = async (value: boolean, rootMark: boolean) => {
      promptPage(true, rootMark ? [attr(":root", "data-gnx-chat", "promptBar")] : []);
      return holds("chat.enabled", value);
    };
    expect(await enabled(true, true)).toBe(true);
    expect(await enabled(true, false)).toBe(false);
    expect(await enabled(false, true)).toBe(false);
  });

  it("the terminal draws the set family first, or BB's own stack's first family for null", async () => {
    const check = async (drawn: (bbs: string) => string[], value: string | null) => {
      terminalPage();
      canvasFonts(drawn(bbTerminalFont()));
      return holds("fonts.terminal", value, { terminalTitle: TERMINAL });
    };
    const set = '400 13px "Iosevka Term", Menlo, monospace';
    // The last monospace canvas font counts; a sample's sans-serif canvas font does not.
    expect(await check((bbs) => [bbs, set, "12px sans-serif"], "Iosevka Term")).toBe(true);
    expect(await check((bbs) => [set, bbs], "Iosevka Term")).toBe(false);
    expect(await check(() => [set], "Courier New")).toBe(false);
    expect(await check((bbs) => [bbs], null)).toBe(true);
    expect(await check(() => [set], null)).toBe(false);
    expect(await check(() => [], null)).toBe(false);
    expect(await check(() => ["12px sans-serif"], "Iosevka Term")).toBe(false);
    // Later in the stack it is only a fallback.
    expect(await check(() => ['400 13px Menlo, "Iosevka Term", monospace'], "Iosevka Term")).toBe(false);
  });

  it("opens a closed right panel with its Show toggle, and leaves a Hide toggle beside it alone", async () => {
    // Shut: the panel, with its Hide toggle, its toolbar and the terminal, is out until Show opens it.
    let panel = terminalPage([], { shut: true });
    canvasFonts([bbTerminalFont()]);
    expect((await surface("fonts.terminal", null, { terminalTitle: TERMINAL })).result).toMatchObject({ pass: true, holds: true });
    expect(panel.isConnected).toBe(true);
    // Open already, Hide first in the page: the probe must click Show by its label, never Hide.
    panel = terminalPage([], { hideFirst: true });
    canvasFonts([bbTerminalFont()]);
    expect((await surface("fonts.terminal", null, { terminalTitle: TERMINAL })).result).toMatchObject({ pass: true, holds: true });
    expect(panel.isConnected).toBe(true);
  });

  it("waits for the terminal's canvas after its tab: a tab with no terminal drawn yet is no terminal", async () => {
    terminalPage([remove(BB.terminalCanvas!.css)]);
    canvasFonts([bbTerminalFont()]);
    const { result } = await surface("fonts.terminal", null, { terminalTitle: TERMINAL });
    expect(result.pass).toBe(false);
    expect(result.failures.map((f: { check: string }) => f.check)).toContain(`the terminal's tab ${TERMINAL} within 200 ms`);
  });

  it("refuses a path with no live row, and a row's page it was not given", async () => {
    const stub = stubBrowser();
    restore = stub.restore;
    await expect(run({ step: "surface", path: "genui.libraries", value: [], pages: PAGES }, stub.browser)).rejects.toThrow(/no live row for genui.libraries/);
    await expect(run({ step: "surface", path: "chat.nothing", value: true, pages: PAGES }, stub.browser)).rejects.toThrow(/no live row/);
    await expect(run({ step: "surface", path: "chat.approvalCard", value: true, pages: { thread: "/t" } }, stub.browser)).rejects.toThrow(/PARAMS.pages.approval/);
  });
});

describe("the selection pill", () => {
  /**
   * A captured thread: the person's question first, the agent's prose after. BB makes only an agent's
   * message body selectable for its actions, so its pill opens only over a selection there. Each
   * paragraph's box is its data-rect (x, y, width, height); the pill is BB's captured one, its
   * box-shadow restyled or BB's own.
   */
  async function thread(restyled: boolean, { late = false } = {}) {
    // Drawn when the step opens the thread, so a late reply comes on the probe's clock.
    let pill: Element;
    const draw = () => {
      sheets("chat-style");
      bbPage("message.prose", [
        from("selection.pill", BB.selectionActions!.css, "body"),
        ...(restyled ? [gnx(BB.selectionActions!.css, { "box-shadow": "rgba(0, 0, 0, 0.2) 0px 2px 8px 0px" })] : []),
        attr(`${BB.userBubble!.css} p`, "data-rect", "900,60,200,20"),
        attr(BB.agentProse!.css, "data-rect", "500,300,600,20"),
        // `late`: the agent's messages render after the question, as when the thread is still loading.
        ...(late ? [later(`${BB.messageColumn!.css}:has(${BB.agentProse!.css})`, 60)] : []),
      ]);
      pill = document.querySelector(BB.selectionActions!.css)!;
      pill.remove();
    };
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const [x, y, width, height] = (this.getAttribute("data-rect") ?? "0,0,0,0").split(",").map(Number) as [number, number, number, number];
      return { left: x, top: y, x, y, width, height, right: x + width, bottom: y + height, toJSON: () => ({}) } as DOMRect;
    });
    const stub = stubBrowser({ draw: { [PAGES.thread]: draw } });
    restore = stub.restore;
    const page = (await stub.browser.getPage()) as Record<string, unknown>;
    let at = { x: 0, y: 0 };
    let pressed: { x: number; y: number } | null = null;
    const under = (point: { x: number; y: number }) =>
      [...document.querySelectorAll("[data-rect]")].find((element) => {
        const box = element.getBoundingClientRect();
        return point.x >= box.left && point.x <= box.right && point.y >= box.top && point.y <= box.bottom;
      }) ?? null;
    page.mouse = {
      move: async (x: number, y: number) => void (at = { x, y }),
      down: async () => void (pressed = at),
      up: async () => {
        const from = pressed === null ? null : under(pressed);
        pressed = null;
        if (from?.matches(BB.agentProse!.css) !== true || at.x <= from.getBoundingClientRect().left) return;
        document.body.append(pill);
      },
    };
    return stub;
  }

  it("is opened by dragging over the agent's prose, not the person's question, and read against BB's own", async () => {
    let stub = await thread(true);
    expect(await run({ step: "surface", path: "chat.selectionPill", value: true, pages: PAGES, timeoutMs: 300 }, stub.browser)).toMatchObject({ pass: true, holds: true });
    stub.restore();
    vi.restoreAllMocks();
    stub = await thread(false);
    expect(await run({ step: "surface", path: "chat.selectionPill", value: false, pages: PAGES, timeoutMs: 300 }, stub.browser)).toMatchObject({ pass: true, holds: true });
    stub.restore();
    vi.restoreAllMocks();
    stub = await thread(false);
    expect(await run({ step: "surface", path: "chat.selectionPill", value: true, pages: PAGES, timeoutMs: 300 }, stub.browser)).toMatchObject({ holds: false });
    stub.restore();
    vi.restoreAllMocks();
    // The reply rendering after the question: the step waits for the agent's prose, not any paragraph.
    stub = await thread(true, { late: true });
    expect(await run({ step: "surface", path: "chat.selectionPill", value: true, pages: PAGES, timeoutMs: 1000 }, stub.browser)).toMatchObject({ pass: true, holds: true });
    vi.restoreAllMocks();
  });
});
