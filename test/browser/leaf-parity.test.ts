// @vitest-environment jsdom
// The leaf-parity probe's table against the registry, and its predicates'
// own logic against stub pages (jsdom; the runner's page is scripted). The
// table fails when a registered setting path has no row, when a row names a
// path the registry does not have, or when a live row has no predicate.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { settingsInventory } from "../../features/contract/contract";
import { LEAF_TITLES, valueLabel } from "../../features/genui/manager-model";
import { STYLE_DEFAULTS, STYLE_LEAF_NAMES, STYLE_LEAVES, type StyleLeaf } from "../../features/genui/schema";
import { presetAssets, presetSections, settingsGroups } from "../../features/settings";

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

/** Compiles the probe like the runner does, with its waits shortened 50 times. */
function loadProbe(): (browser: unknown, base: string, params: unknown) => Promise<string> {
  let source = readFileSync(join(__dirname, "leaf-parity.js"), "utf8");
  const sleep = "const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));";
  if (!source.includes(sleep)) throw new Error("the probe's sleep helper changed; update this test");
  source = source.replace(sleep, "const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms / 50));");
  const at = source.lastIndexOf("\nJSON.stringify(");
  const body = `${source.slice(0, at)}\nreturn JSON.stringify(${source.slice(at + "\nJSON.stringify(".length)}`;
  return new Function("browser", "BASE", "PARAMS", `return (async () => {${body}\n})();`) as never;
}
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
 * aside, as Chromium does.
 */
function stubBrowser() {
  const real = window.getComputedStyle.bind(window);
  window.getComputedStyle = ((element: Element, pseudo?: string | null) => {
    const off = [...document.querySelectorAll("style")].filter((style) => style.disabled);
    const texts = off.map((style) => style.textContent);
    for (const style of off) style.textContent = "";
    try {
      const computed = real(element, pseudo);
      const values = new Map([...Array.from(computed)].map((name) => [name, computed.getPropertyValue(name)]));
      return { getPropertyValue: (name: string) => values.get(name) ?? computed.getPropertyValue(name), opacity: computed.opacity } as CSSStyleDeclaration;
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

const PAGES = { thread: "/projects/p/threads/t", newThread: "/projects/p", running: "/r", unread: "/u", approval: "/a", terminal: "/t" };
let restore = () => {};
afterEach(() => {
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

  it("refuses a path with no live row, and a row's page it was not given", async () => {
    const stub = stubBrowser();
    restore = stub.restore;
    await expect(run({ step: "surface", path: "genui.libraries", value: [], pages: PAGES }, stub.browser)).rejects.toThrow(/no live row for genui.libraries/);
    await expect(run({ step: "surface", path: "chat.nothing", value: true, pages: PAGES }, stub.browser)).rejects.toThrow(/no live row/);
    await expect(run({ step: "surface", path: "chat.approvalCard", value: true, pages: { thread: "/t" } }, stub.browser)).rejects.toThrow(/PARAMS.pages.approval/);
  });
});
