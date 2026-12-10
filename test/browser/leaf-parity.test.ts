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
import { loadProbe as loadProbeFile } from "./probe-harness";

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

/** Compiles the probe like the runner does (bb-dom.js first), with its waits shortened 50 times. */
const loadProbe = () => loadProbeFile("leaf-parity");
const run = async (params: unknown, browser?: unknown): Promise<Result> => JSON.parse(await loadProbe()(browser, "http://bb.test", params)) as Result;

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

// ---------------------------------------------------------------- predicates on stub pages

/**
 * A page over jsdom: evaluate runs the function here. jsdom ignores a disabled
 * <style>, so while one is disabled getComputedStyle reads with its text set
 * aside, as Chromium does. jsdom also computes few of the properties the exact
 * predicates read (object-fit, mask-image, backdrop-filter, accent-color, a
 * pseudo-element's, var()), so a test states them: `data-computed` (JSON, the
 * element's), `data-computed-before` (its ::before) and `data-computed-bb`
 * (what it shows while the plugin's sheets are off); an element styled inline
 * with var(--x) reads `vars["--x"]` for that property.
 */
function stubBrowser(vars: Record<string, string> = {}) {
  const real = window.getComputedStyle.bind(window);
  window.getComputedStyle = ((element: Element, pseudo?: string | null) => {
    const off = [...document.querySelectorAll("style")].filter((style) => style.disabled);
    const texts = off.map((style) => style.textContent);
    for (const style of off) style.textContent = "";
    try {
      const computed = real(element, pseudo);
      const values = new Map([...Array.from(computed)].map((name) => [name, computed.getPropertyValue(name)]));
      const attribute = pseudo === "::before" ? "data-computed-before" : off.length > 0 && element.hasAttribute("data-computed-bb") ? "data-computed-bb" : "data-computed";
      for (const [name, value] of Object.entries(JSON.parse(element.getAttribute(attribute) ?? "{}") as Record<string, string>)) values.set(name, value);
      for (const declaration of ((element as HTMLElement).style?.cssText ?? "").split(";")) {
        const match = /^\s*([\w-]+)\s*:\s*var\((--[\w-]+)\)\s*$/.exec(declaration);
        if (match === null) continue;
        const value = vars[match[2]!] ?? "";
        values.set(match[1]!, value);
        if (match[1] === "border-radius") values.set("border-top-left-radius", value);
      }
      const read = (name: string) => values.get(name) ?? computed.getPropertyValue(name);
      return { getPropertyValue: read, opacity: read("opacity"), display: read("display"), color: read("color"), borderTopLeftRadius: read("border-top-left-radius") } as unknown as CSSStyleDeclaration;
    } finally {
      off.forEach((style, i) => (style.textContent = texts[i]!));
    }
  }) as typeof window.getComputedStyle;
  const visits: string[] = [];
  const page = {
    goto: async (url: string) => void visits.push(url),
    evaluate: async (fn: (arg: unknown) => unknown, arg: unknown) => fn(arg),
    evaluateOnNewDocument: async () => {},
  };
  return { browser: { getPage: async () => page }, visits, restore: () => (window.getComputedStyle = real) };
}

/** A shown icon's display, split so the plugin build's Tailwind scan does not take it for a class and add a rule to dist/app.css. */
const INLINE_BLOCK = "inline-" + "block";
const PAGES = { thread: "/projects/p/threads/t", newThread: "/projects/p", running: "/r", unread: "/u", approval: "/a", terminal: "/t" };
let restore = () => {};
// The root's font size, which a card's rem padding is read against.
beforeEach(() => document.documentElement.setAttribute("data-computed", JSON.stringify({ "font-size": "16px" })));
afterEach(() => {
  document.documentElement.removeAttribute("data-computed");
  restore();
  document.head.innerHTML = "";
  document.body.innerHTML = "";
});

/** BB's prompt box, with the chat stylesheet restyling it when `restyled`. */
function promptPage(restyled: boolean) {
  document.head.innerHTML = `<style data-gnx-chat-style="">${restyled ? "[data-promptbox] { box-shadow: 0 1px 2px black; }" : ""}</style>`;
  document.body.innerHTML = '<div data-app-composer=""><form data-promptbox=""></form></div>';
}

describe("the surface step", () => {
  it("holds for a part that shows when its consumer differs from BB's own look, and opens the row's page", async () => {
    promptPage(true);
    const stub = stubBrowser();
    restore = stub.restore;
    const result = await run({ step: "surface", path: "chat.promptBar", value: true, pages: PAGES, timeoutMs: 200 }, stub.browser);
    expect(result).toMatchObject({ pass: true, holds: true });
    expect(stub.visits).toEqual(["http://bb.test/projects/p/threads/t"]);
  });

  it("fails a part said to show when its consumer is BB's own, and a part said off when it is restyled", async () => {
    promptPage(false);
    let stub = stubBrowser();
    restore = stub.restore;
    expect(await run({ step: "surface", path: "chat.promptBar", value: true, pages: PAGES, timeoutMs: 200 }, stub.browser)).toMatchObject({ pass: false, holds: false });
    stub.restore();
    promptPage(true);
    stub = stubBrowser();
    restore = stub.restore;
    expect(await run({ step: "surface", path: "chat.promptBar", value: false, pages: PAGES, timeoutMs: 200 }, stub.browser)).toMatchObject({ pass: false, holds: false });
  });

  it("fails, with nothing read, when the consumer never shows", async () => {
    document.body.innerHTML = "<main></main>";
    const stub = stubBrowser();
    restore = stub.restore;
    const result = await run({ step: "surface", path: "chat.promptBar", value: false, pages: PAGES, timeoutMs: 100 }, stub.browser);
    expect(result).toMatchObject({ pass: false, holds: false, readings: [] });
    expect(result.failures[0]!.check).toMatch(/form\[data-promptbox\] on thread within 100 ms/);
  });

  it("reads a family as the stack's first name, and null as BB's own stack", async () => {
    const page = (stack: string | null) => {
      document.head.innerHTML = `<style>[data-markdown-preview] p { font-family: system-ui, sans-serif; }</style><style data-gnx-fonts="">${stack === null ? "" : `[data-markdown-preview] p { font-family: ${stack}; }`}</style>`;
      document.body.innerHTML = '<div data-message-column=""><div data-markdown-preview=""><p>Hello</p></div></div>';
    };
    const check = async (shown: string | null, value: string | null) => {
      page(shown);
      const stub = stubBrowser();
      restore = stub.restore;
      const result = await run({ step: "surface", path: "fonts.sans", value, pages: PAGES, timeoutMs: 200 }, stub.browser);
      stub.restore();
      return result.holds;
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
    const check = async (path: string, selector: "p" | "code", stack: string, value: string, roles: Record<string, unknown> | null = ROLES) => {
      document.head.innerHTML = `<style data-gnx-fonts="">[data-markdown-preview] ${selector} { font-family: ${stack}; }</style>`;
      document.body.innerHTML = '<div data-message-column=""><div data-markdown-preview=""><p>Hello <code>x</code></p></div></div>';
      const fonts = answerFontsGet(roles);
      const stub = stubBrowser();
      restore = stub.restore;
      try {
        return [(await run({ step: "surface", path, value, pages: PAGES, timeoutMs: 200 }, stub.browser)).holds, fonts.asked];
      } finally {
        stub.restore();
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
      document.head.innerHTML = '<style data-gnx-fonts=""></style>';
      document.body.innerHTML = '<div id="thread-detail-timeline-panel"></div><button aria-label="Hide right panel"></button><div role="toolbar"><button><span>Terminal 1</span></button></div><div class="xterm"><canvas></canvas></div>';
      document.documentElement.setAttribute("data-computed", JSON.stringify({ "font-size": "16px", "--font-terminal": `"${FIRA}", Menlo, monospace` }));
      document.documentElement.setAttribute("data-computed-bb", JSON.stringify({ "--font-terminal": "Menlo, monospace" }));
      (window as unknown as { __gnxProbeCanvasFonts?: string[] }).__gnxProbeCanvasFonts = drawn;
      const fonts = answerFontsGet(roles);
      const stub = stubBrowser();
      restore = stub.restore;
      try {
        return (await run({ step: "surface", path: "fonts.terminal", value, pages: PAGES, terminalTitle: "Terminal 1", timeoutMs: 200 }, stub.browser)).holds;
      } finally {
        stub.restore();
        fonts.restore();
        document.documentElement.removeAttribute("data-computed-bb");
        delete (window as unknown as { __gnxProbeCanvasFonts?: string[] }).__gnxProbeCanvasFonts;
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
    document.head.innerHTML = '<style data-gnx-background="">.gnx-bg-layer { opacity: 0.4; }</style>';
    document.body.innerHTML = '<div id="thread-detail-timeline-panel"><div class="gnx-bg-layer"></div></div>';
    let stub = stubBrowser();
    restore = stub.restore;
    expect(await run({ step: "surface", path: "background.opacity", value: 0.4, pages: PAGES, timeoutMs: 200 }, stub.browser)).toMatchObject({ holds: true });
    stub.restore();
    stub = stubBrowser();
    restore = stub.restore;
    expect(await run({ step: "surface", path: "background.opacity", value: 1, pages: PAGES, timeoutMs: 200 }, stub.browser)).toMatchObject({ holds: false });
  });

  it("opens a folded summary once to reach a finished step, as a person does", async () => {
    document.head.innerHTML = '<style data-gnx-chat-style="">[data-gnx-chat-step="command"] { padding-left: 3px; }</style>';
    document.body.innerHTML = '<div data-gnx-chat-work="summary"><button data-gnx-chat-step="summary">Ran 2 commands</button></div>';
    let clicks = 0;
    // BB opens it after a render, so the probe polls again before the step shows; a second click would fold it.
    document.querySelector("button")!.addEventListener("click", () => {
      clicks += 1;
      setTimeout(() => {
        const step = document.createElement("div");
        step.setAttribute("data-gnx-chat-step", "command");
        if (clicks === 1) document.body.append(step);
      }, 60);
    });
    const stub = stubBrowser();
    restore = stub.restore;
    const result = await run({ step: "surface", path: "chat.workRows", value: true, pages: PAGES, timeoutMs: 500 }, stub.browser);
    expect(result).toMatchObject({ pass: true, holds: true });
    expect(clicks).toBe(1);
    expect(stub.visits).toEqual(["http://bb.test/r"]);
  });

  /**
   * BB 0.51's running turn as a live run showed it: one summary, "Running 2 commands", whose own
   * header shines, opened over a finished step and the running one. The summary's row carries the
   * running mark, so both steps sit inside a running row; only the running step's header shines.
   * A step's `now` and `bb` are its padding-left with the plugin's sheets on and off.
   */
  const runningGroup = (steps: string[]) =>
    `<div data-timeline-row-id="t:summary:1" data-gnx-chat-work="summary" data-gnx-chat-running=""><div><div class="group/timeline-row"><button data-gnx-chat-step="summary" data-gnx-probe-opened=""><span><span data-gnx-chat-icon=""><span title="Running 2 commands"><span class="animate-shine">Running</span><span>2 commands</span></span></span></span></button></div><div><div><div><div data-timeline-row-list="" data-gnx-chat-tree="">${steps.join("")}</div></div></div></div></div></div>`;
  const pad = (now: string, bb: string) => `data-computed='${JSON.stringify({ "padding-left": now })}' data-computed-bb='${JSON.stringify({ "padding-left": bb })}'`;
  const finishedStep = (padding: string) =>
    `<div data-timeline-row-id="t:command:1" data-gnx-chat-work="command"><div><div class="group/timeline-row"><button data-gnx-chat-step="command" ${padding}><span><span><span data-icon="Terminal"></span><span title="Ran npm test"><span>Ran</span><span data-gnx-chat-label="code">npm test</span></span></span></span></button></div></div></div>`;
  const runningStep = (padding: string, before: Record<string, string> = {}, iconDisplay = INLINE_BLOCK) =>
    `<div data-timeline-row-id="t:command:2" data-gnx-chat-work="command" data-gnx-chat-running=""><div><div class="group/timeline-row"><button data-gnx-chat-step="command" ${padding}><span><span data-gnx-chat-icon="" data-computed-before='${JSON.stringify(before)}'><span data-icon="Terminal" data-computed='${JSON.stringify({ display: iconDisplay })}'></span><span title="Running npm run build"><span class="animate-shine">Running</span><span data-gnx-chat-label="code">npm run build</span></span></span></span></button></div></div></div>`;
  const checkOn = async (path: string, value: unknown, markup: string) => {
    document.head.innerHTML = '<style data-gnx-chat-style=""></style>';
    document.body.innerHTML = markup;
    const stub = stubBrowser();
    restore = stub.restore;
    try {
      return (await run({ step: "surface", path, value, pages: PAGES, timeoutMs: 200 }, stub.browser)).holds;
    } finally {
      stub.restore();
    }
  };

  it("workRows reads a finished step inside a running summary, and never the running step", async () => {
    const restyled = pad("4px", "8px");
    const bbs = pad("8px", "8px");
    // As shown: the finished step first. Then the running one first, which must be passed over.
    const table: [boolean, string, boolean][] = [
      [true, runningGroup([finishedStep(restyled), runningStep(bbs)]), true],
      [false, runningGroup([finishedStep(restyled), runningStep(bbs)]), false],
      [false, runningGroup([finishedStep(bbs), runningStep(restyled)]), true],
      [true, runningGroup([finishedStep(bbs), runningStep(restyled)]), false],
      [true, runningGroup([runningStep(bbs), finishedStep(restyled)]), true],
      [false, runningGroup([runningStep(restyled), finishedStep(bbs)]), true],
    ];
    const got = [];
    for (const [value, markup] of table) got.push(await checkOn("chat.workRows", value, markup));
    expect(got).toEqual(table.map(([, , holds]) => holds));
  });

  it("the loader reads the running step's own icon, not the shining summary over it", async () => {
    const drive = { "background-image": "linear-gradient(red 0px, red 0px)", "animation-name": "gnx-chat-px-a, gnx-chat-px-b" };
    const bbOwn = { "background-image": "none", "animation-name": "none" };
    const step = (before: Record<string, string>, display: string) => runningGroup([finishedStep(pad("8px", "8px")), runningStep(pad("8px", "8px"), before, display)]);
    const table: [unknown, string, boolean][] = [
      ["drive", step(drive, "none"), true],
      ["bb", step(drive, "none"), false],
      ["bb", step(bbOwn, INLINE_BLOCK), true],
      ["drive", step(bbOwn, INLINE_BLOCK), false],
    ];
    const got = [];
    for (const [value, markup] of table) got.push(await checkOn("chat.loader", value, markup));
    expect(got).toEqual(table.map(([, , holds]) => holds));
  });

  it("the loader opens a folded summary that shines over its steps, and reads the running step that shows after the click", async () => {
    // As a page first shows the turn: the summary alone, its own header shining, no steps until it is opened.
    const drive = { "background-image": "linear-gradient(red 0px, red 0px)", "animation-name": "gnx-chat-px-a, gnx-chat-px-b" };
    const bbOwn = { "background-image": "none", "animation-name": "none" };
    const folded = async (value: unknown, before: Record<string, string>, display: string) => {
      document.head.innerHTML = '<style data-gnx-chat-style=""></style>';
      document.body.innerHTML = runningGroup([]).replace(' data-gnx-probe-opened=""', "");
      let clicks = 0;
      document.querySelector('button[data-gnx-chat-step="summary"]')!.addEventListener("click", () => {
        clicks += 1;
        // BB opens it after a render; a second click would fold it again.
        setTimeout(() => {
          if (clicks === 1) document.querySelector("[data-timeline-row-list]")!.innerHTML = finishedStep(pad("8px", "8px")) + runningStep(pad("8px", "8px"), before, display);
        }, 60);
      });
      const stub = stubBrowser();
      restore = stub.restore;
      try {
        const result = await run({ step: "surface", path: "chat.loader", value, pages: PAGES, timeoutMs: 500 }, stub.browser);
        return [result.holds, clicks];
      } finally {
        stub.restore();
      }
    };
    expect(await folded("drive", drive, "none")).toEqual([true, 1]);
    expect(await folded("bb", drive, "none")).toEqual([false, 1]);
    expect(await folded("bb", bbOwn, INLINE_BLOCK)).toEqual([true, 1]);
    expect(await folded("drive", bbOwn, INLINE_BLOCK)).toEqual([false, 1]);
  });

  it("the unread marker reads BB's divider by its divider:<id> key, as a live run recorded it", async () => {
    // BB 0.51 keys the window item `divider:thread-unread-divider`; the first unread row after it is a step.
    const divider = (now: string, bb: string) =>
      `<div id="thread-detail-timeline-panel"><div data-timeline-window-key="divider:thread-unread-divider" data-computed='${JSON.stringify({ overflow: now })}' data-computed-bb='${JSON.stringify({ overflow: bb })}'></div>${finishedStep(pad("8px", "8px"))}</div>`;
    const table: [boolean, string, boolean][] = [
      [true, divider("hidden", "visible"), true],
      [false, divider("hidden", "visible"), false],
      [false, divider("visible", "visible"), true],
      [true, divider("visible", "visible"), false],
    ];
    const got = [];
    for (const [value, markup] of table) got.push(await checkOn("chat.unreadMarker", value, markup));
    expect(got).toEqual(table.map(([, , holds]) => holds));
  });

  it("reads an exact value where one maps to one result: the right value holds, a near or wrong one fails", async () => {
    const computed = (values: Record<string, string>, attribute = "data-computed") => `${attribute}='${JSON.stringify(values)}'`;
    const sheet = '<style data-gnx-background=""></style>';
    const timeline = (layer: string) => `<div id="thread-detail-timeline-panel">${layer}<div class="thread-scrollbar"><div><div class="mx-auto" ${computed({ "backdrop-filter": "blur(8px)" })} ${computed({ "backdrop-filter": "none" }, "data-computed-bb")}></div></div></div></div>`;
    const root = (mask: string) => `<div id="root-compose-main-panel"><div class="gnx-bg-layer" ${computed({ "mask-image": mask })}></div></div>`;
    const card = `<div data-gnx-fence-view="core.card" ${computed({ "padding-top": "8px", "border-top-left-radius": "10px", "box-shadow": "rgba(0, 0, 0, 0.1) 0px 4px 6px", "border-top-color": "rgb(1, 2, 3)" })}></div><div data-gnx-fence-view="interactive.slider"><label>Level</label><div ${computed({ "column-gap": "4px" })}><input type="range" ${computed({ "accent-color": "rgb(9, 9, 9)" })}></div></div>`;
    const vars = { "--radius": "6px", "--border": "rgb(1, 2, 3)", "--primary": "rgb(9, 9, 9)", "--foreground": "rgb(0, 0, 0)" };
    const pages: [string, string, [unknown, boolean][]][] = [
      ["background.enabled", timeline('<div class="gnx-bg-layer"></div>'), [[true, true], [false, false]]],
      ["background.enabled", timeline(""), [[false, true], [true, false]]],
      ["background.scope", timeline('<div class="gnx-bg-layer"></div>') + root("none"), [["all", true], ["new-thread", false]]],
      ["background.scope", timeline("") + root("none"), [["new-thread", true], ["all", false]]],
      ["background.halfOnNewThread", root("linear-gradient(black 0%, black 35%, transparent 55%)"), [[true, true], [false, false]]],
      ["background.halfOnNewThread", root("none"), [[false, true], [true, false]]],
      ["background.opacity", timeline(`<div class="gnx-bg-layer" ${computed({ opacity: "0.4" })}></div>`), [[0.4, true], [0.45, false], [0.401, false], [1, false]]],
      ["background.glass", timeline(""), [[0.5, true], [0.55, false], [0.4, false], [0, false]]],
      ["background.fit", timeline(`<div class="gnx-bg-layer"><video ${computed({ "object-fit": "contain" })}></video></div>`), [["contain", true], ["cover", false], ["fill", false]]],
      ["genui.style.density", card, [["compact", true], ["comfortable", false], ["roomy", false]]],
      ["genui.componentStyle.<id>", card, [["compact", true], [null, false], ["roomy", false]]],
      ["genui.style.radius", card, [["medium", true], ["small", false], ["inherit", false]]],
      ["genui.style.surface", card, [["raised", true], ["flat", false]]],
      ["genui.style.border", card, [["subtle", true], ["strong", false], ["none", false]]],
      ["genui.style.accent", card, [["primary", true], ["neutral", false]]],
    ];
    const results: [string, unknown, boolean][] = [];
    for (const [path, markup, cases] of pages) {
      for (const [value] of cases) {
        document.head.innerHTML = sheet;
        document.body.innerHTML = markup;
        const stub = stubBrowser(vars);
        restore = stub.restore;
        const result = await run({ step: "surface", path, value, pages: PAGES, timeoutMs: 200 }, stub.browser);
        stub.restore();
        results.push([path, value, result.holds === true]);
      }
    }
    expect(results).toEqual(pages.flatMap(([path, , cases]) => cases.map(([value, holds]) => [path, value, holds])));
  });

  it("the card's other style leaves: a flat card has no shadow, no border is transparent, the theme's radius is BB's, a neutral accent is the foreground", async () => {
    const stated = (values: Record<string, string>) => `data-computed='${JSON.stringify(values)}'`;
    const vars = { "--radius": "6px", "--border": "rgb(1, 2, 3)", "--primary": "rgb(9, 9, 9)", "--foreground": "rgb(0, 0, 0)" };
    const check = async (path: string, value: unknown, card: Record<string, string>, accent = "rgb(0, 0, 0)", gap = "16px") => {
      document.body.innerHTML = `<div data-gnx-fence-view="core.card" ${stated(card)}></div><div data-gnx-fence-view="interactive.slider"><label>Level</label><div ${stated({ "column-gap": gap })}><input type="range" ${stated({ "accent-color": accent })}></div></div>`;
      const stub = stubBrowser(vars);
      restore = stub.restore;
      const result = await run({ step: "surface", path, value, pages: PAGES, timeoutMs: 200 }, stub.browser);
      stub.restore();
      return result.holds;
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
      const stub = stubBrowser();
      restore = stub.restore;
      const result = await run({ step: "surface", path: "genui.style.density", value, pages: PAGES, timeoutMs: 200, ...(cardDensity === undefined ? {} : { cardDensity }) }, stub.browser);
      stub.restore();
      return result;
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
    document.head.innerHTML = '<style data-gnx-background=""></style>';
    const column = (now: string, bb: string) => `<div id="thread-detail-timeline-panel"><div class="gnx-bg-layer"><video></video></div><div class="thread-scrollbar"><div><div class="mx-auto" data-computed='${JSON.stringify({ "backdrop-filter": now })}' data-computed-bb='${JSON.stringify({ "backdrop-filter": bb })}'></div></div></div></div>`;
    const glass = async (now: string, value: number) => {
      document.body.innerHTML = column(now, "none");
      const stub = stubBrowser();
      restore = stub.restore;
      const result = await run({ step: "surface", path: "background.glass", value, pages: PAGES, timeoutMs: 200 }, stub.browser);
      stub.restore();
      return result.holds;
    };
    expect(await glass("none", 0)).toBe(true);
    expect(await glass("blur(0px)", 0)).toBe(false);
    expect(await glass("none", 0.5)).toBe(false);
    // The engine, as backdrop.ts: on a window blur it pauses when pauseOnBlur is on and BB has no focus.
    const pauses = async (setting: boolean, value: boolean) => {
      document.body.innerHTML = column("none", "none");
      const video = document.querySelector("video")!;
      let paused = false;
      Object.defineProperty(video, "paused", { get: () => paused });
      const onBlur = () => {
        if (setting && !document.hasFocus()) paused = true;
      };
      window.addEventListener("blur", onBlur);
      const stub = stubBrowser();
      restore = stub.restore;
      try {
        return (await run({ step: "surface", path: "background.pauseOnBlur", value, pages: PAGES, timeoutMs: 200 }, stub.browser)).holds;
      } finally {
        stub.restore();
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
    const running = (before: Record<string, string>, iconDisplay: string, verbAnimation = "none") =>
      `<div data-timeline-row-id="t:command:2"><div data-gnx-chat-step="command"><span data-gnx-chat-icon="" data-computed-before='${JSON.stringify(before)}'><span data-icon="terminal" data-computed='${JSON.stringify({ display: iconDisplay })}'></span><span class="animate-shine" data-computed='${JSON.stringify({ "animation-name": verbAnimation })}'>Running</span></span></div></div>`;
    const check = async (path: string, value: unknown, markup: string) => {
      document.head.innerHTML = '<style data-gnx-chat-style=""></style>';
      document.body.innerHTML = markup;
      const stub = stubBrowser();
      restore = stub.restore;
      const result = await run({ step: "surface", path, value, pages: PAGES, timeoutMs: 200 }, stub.browser);
      stub.restore();
      return result.holds;
    };
    const drive = running({ "background-image": "linear-gradient(red 0px, red 0px)", "animation-name": "gnx-chat-px-a, gnx-chat-px-b" }, "none");
    const dots = running({ "background-image": "radial-gradient(closest-side, red 90%, transparent)", "animation-name": "gnx-chat-px-a" }, "none");
    const orbit = running({ "background-image": "linear-gradient(red 0px, red 0px)", "animation-name": "gnx-chat-orb-0, gnx-chat-orb-1" }, "none");
    const bb = running({ "background-image": "none", "animation-name": "none" }, INLINE_BLOCK);
    // BB's icon showing with a loader still painted beside it is not BB's own; square and round pixels at once are neither drive nor orbit.
    const bbPainted = running({ "background-image": "linear-gradient(red 0px, red 0px)", "animation-name": "none" }, INLINE_BLOCK);
    const mixed = running({ "background-image": "linear-gradient(red 0px, red 0px), radial-gradient(closest-side, red 90%, transparent)", "animation-name": "gnx-chat-px-a" }, "none");
    const table: [unknown, string, boolean][] = [
      ["drive", drive, true], ["dots", drive, false], ["orbit", drive, false], ["bb", drive, false],
      ["dots", dots, true], ["drive", dots, false],
      ["orbit", orbit, true], ["drive", orbit, false],
      ["bb", bb, true], ["drive", bb, false],
      ["bb", bbPainted, false], ["drive", mixed, false],
    ];
    const got = [];
    for (const [value, markup] of table) got.push([value, await check("chat.loader", value, markup)]);
    expect(got).toEqual(table.map(([value, , holds]) => [value, holds]));
    expect(await check("chat.shimmer", true, running({}, "none", "gnx-chat-shimmer"))).toBe(true);
    expect(await check("chat.shimmer", false, running({}, "none", "gnx-chat-shimmer"))).toBe(false);
    expect(await check("chat.shimmer", false, running({}, "none", "shine"))).toBe(true);
    expect(await check("chat.shimmer", true, running({}, "none", "shine"))).toBe(false);
    // BB's hidden "Working..." placeholder shines on every thread page, outside the timeline's rows:
    // the verb read is the running row's, wherever the placeholder sits.
    const placeholder = `<div class="animate-shine" data-computed='${JSON.stringify({ "animation-name": "shine" })}'>Working...</div>`;
    expect(await check("chat.shimmer", true, placeholder + running({}, "none", "gnx-chat-shimmer"))).toBe(true);
  });

  it("a tool row's label is a chip unless plain, and chat.enabled needs the root mark as well as the prompt box", async () => {
    const label = (now: Record<string, string>, bb: Record<string, string>) =>
      `<div data-gnx-chat-step="command"><span data-gnx-chat-label="code" data-computed='${JSON.stringify(now)}' data-computed-bb='${JSON.stringify(bb)}'>npm test</span></div>`;
    const check = async (path: string, value: unknown, markup: string, rootMark = false) => {
      document.head.innerHTML = '<style data-gnx-chat-style=""></style>';
      document.body.innerHTML = markup;
      if (rootMark) document.documentElement.setAttribute("data-gnx-chat", "promptBar");
      const stub = stubBrowser();
      restore = stub.restore;
      try {
        return (await run({ step: "surface", path, value, pages: PAGES, timeoutMs: 200 }, stub.browser)).holds;
      } finally {
        stub.restore();
        document.documentElement.removeAttribute("data-gnx-chat");
      }
    };
    const bbLook = { "box-shadow": "none", "background-color": "rgba(0, 0, 0, 0)" };
    const outline = label({ "box-shadow": "rgb(1, 2, 3) 0px 0px 0px 1px inset", "background-color": "rgba(0, 0, 0, 0)" }, bbLook);
    const plain = label(bbLook, bbLook);
    expect(await check("chat.toolChips", "outline", outline)).toBe(true);
    expect(await check("chat.toolChips", "plain", outline)).toBe(false);
    expect(await check("chat.toolChips", "plain", plain)).toBe(true);
    expect(await check("chat.toolChips", "surface", plain)).toBe(false);
    const prompt = `<div data-app-composer=""><form data-promptbox="" data-computed='${JSON.stringify({ "box-shadow": "black 0px 1px 2px" })}' data-computed-bb='${JSON.stringify({ "box-shadow": "none" })}'></form></div>`;
    expect(await check("chat.enabled", true, prompt, true)).toBe(true);
    expect(await check("chat.enabled", true, prompt, false)).toBe(false);
    expect(await check("chat.enabled", false, prompt, true)).toBe(false);
  });

  it("the terminal draws the set family first, or BB's own stack's first family for null", async () => {
    const check = async (drawn: string[], value: string | null) => {
      document.head.innerHTML = '<style data-gnx-fonts=""></style>';
      document.body.innerHTML = '<div id="thread-detail-timeline-panel"></div><button aria-label="Hide right panel"></button><div role="toolbar"><button><span>Terminal 1</span></button></div><div class="xterm"><canvas></canvas></div>';
      document.documentElement.setAttribute("data-computed", JSON.stringify({ "font-size": "16px", "--font-terminal": '"Iosevka Term", Menlo, monospace' }));
      document.documentElement.setAttribute("data-computed-bb", JSON.stringify({ "--font-terminal": "Menlo, monospace" }));
      (window as unknown as { __gnxProbeCanvasFonts?: string[] }).__gnxProbeCanvasFonts = drawn;
      const stub = stubBrowser();
      restore = stub.restore;
      try {
        return (await run({ step: "surface", path: "fonts.terminal", value, pages: PAGES, terminalTitle: "Terminal 1", timeoutMs: 200 }, stub.browser)).holds;
      } finally {
        stub.restore();
        document.documentElement.removeAttribute("data-computed-bb");
        delete (window as unknown as { __gnxProbeCanvasFonts?: string[] }).__gnxProbeCanvasFonts;
      }
    };
    const set = '400 13px "Iosevka Term", Menlo, monospace';
    const bbs = "400 13px Menlo, monospace";
    // The last monospace canvas font counts; a sample's sans-serif canvas font does not.
    expect(await check([bbs, set, "12px sans-serif"], "Iosevka Term")).toBe(true);
    expect(await check([set, bbs], "Iosevka Term")).toBe(false);
    expect(await check([set], "Courier New")).toBe(false);
    expect(await check([bbs], null)).toBe(true);
    expect(await check([set], null)).toBe(false);
    expect(await check([], null)).toBe(false);
    expect(await check(["12px sans-serif"], "Iosevka Term")).toBe(false);
    // Later in the stack it is only a fallback.
    expect(await check(['400 13px Menlo, "Iosevka Term", monospace'], "Iosevka Term")).toBe(false);
  });

  it("opens a closed right panel with its Show toggle, and leaves a Hide toggle beside it alone", async () => {
    document.head.innerHTML = '<style data-gnx-fonts=""></style>';
    document.body.innerHTML = '<div id="thread-detail-timeline-panel"></div><button aria-label="Hide right panel (Ctrl + J)"></button><button aria-label="Show right panel (Ctrl + J)"></button>';
    const [hide, show] = [...document.querySelectorAll("button")];
    const opened = document.createElement("div");
    opened.innerHTML = '<div role="toolbar"><button><span>Terminal 1</span></button></div><div class="xterm"><canvas></canvas></div>';
    show!.addEventListener("click", () => document.body.append(opened));
    hide!.addEventListener("click", () => opened.remove());
    document.documentElement.setAttribute("data-computed-bb", JSON.stringify({ "--font-terminal": "Menlo, monospace" }));
    (window as unknown as { __gnxProbeCanvasFonts?: string[] }).__gnxProbeCanvasFonts = ["400 13px Menlo, monospace"];
    const stub = stubBrowser();
    restore = stub.restore;
    try {
      const result = await run({ step: "surface", path: "fonts.terminal", value: null, pages: PAGES, terminalTitle: "Terminal 1", timeoutMs: 200 }, stub.browser);
      expect(result).toMatchObject({ pass: true, holds: true });
    } finally {
      stub.restore();
      document.documentElement.removeAttribute("data-computed-bb");
      delete (window as unknown as { __gnxProbeCanvasFonts?: string[] }).__gnxProbeCanvasFonts;
    }
  });

  it("waits for the terminal's canvas after its tab: a tab with no terminal drawn yet is no terminal", async () => {
    document.head.innerHTML = '<style data-gnx-fonts=""></style>';
    document.body.innerHTML = '<div id="thread-detail-timeline-panel"></div><button aria-label="Hide right panel"></button><div role="toolbar"><button><span>Terminal 1</span></button></div>';
    (window as unknown as { __gnxProbeCanvasFonts?: string[] }).__gnxProbeCanvasFonts = ["400 13px Menlo, monospace"];
    const stub = stubBrowser();
    restore = stub.restore;
    try {
      const result = await run({ step: "surface", path: "fonts.terminal", value: null, pages: PAGES, terminalTitle: "Terminal 1", timeoutMs: 200 }, stub.browser);
      expect(result.pass).toBe(false);
      expect(result.failures.map((f: { check: string }) => f.check)).toContain("the terminal's tab Terminal 1 within 200 ms");
    } finally {
      stub.restore();
      delete (window as unknown as { __gnxProbeCanvasFonts?: string[] }).__gnxProbeCanvasFonts;
    }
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
   * A thread as BB lays it out: the person's question first, the agent's prose after. BB makes only an
   * agent's message body selectable for its actions, so its pill opens only over a selection there.
   * Each paragraph's box is its data-rect (x, y, width, height); the pill's box-shadow is restyled or BB's.
   */
  async function thread(restyled: boolean, { late = false } = {}) {
    document.head.innerHTML = '<style data-gnx-chat-style=""></style>';
    const question = '<div data-message-column=""><div class="ml-auto"><div class="items-end"><div class="rounded-xl"><div data-markdown-preview=""><p data-rect="900,60,200,20">Fixture question: show the parts.</p></div></div></div></div></div>';
    // The agent's column may hold an end-aligned box deeper down (its actions row); only the person's has one as a child.
    // An agent's reply, as BB 0.51 renders it: its prose inside the selectable wrapper a person's message lacks.
    const reply = '<div data-message-column=""><div data-sidebar-swipe-selectable="true"><div data-markdown-preview=""><p data-prose="" data-rect="500,300,600,20">Fixture prose for the interface font, long enough to select a few words of it with the mouse.</p></div></div><div class="flex"><button class="ml-auto">More</button></div></div>';
    // `late`: the reply renders after the question, as when the thread is still loading.
    document.body.innerHTML = question + (late ? "" : reply);
    if (late) setTimeout(() => document.body.insertAdjacentHTML("beforeend", reply), 60);
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const [x, y, width, height] = (this.getAttribute("data-rect") ?? "0,0,0,0").split(",").map(Number) as [number, number, number, number];
      return { left: x, top: y, x, y, width, height, right: x + width, bottom: y + height, toJSON: () => ({}) } as DOMRect;
    });
    const stub = stubBrowser();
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
        if (from?.hasAttribute("data-prose") !== true || at.x <= from.getBoundingClientRect().left) return;
        document.body.insertAdjacentHTML("beforeend", `<div role="group" aria-label="Selection actions" data-computed='${JSON.stringify({ "box-shadow": restyled ? "rgba(0, 0, 0, 0.2) 0px 2px 8px" : "rgba(0, 0, 0, 0.1) 0px 1px 2px" })}' data-computed-bb='${JSON.stringify({ "box-shadow": "rgba(0, 0, 0, 0.1) 0px 1px 2px" })}'></div>`);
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
