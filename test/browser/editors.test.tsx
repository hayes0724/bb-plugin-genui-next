// @vitest-environment jsdom
// The editors probe's read step over the plugin's real settings section
// (rendered as features/shell/shell.test.tsx renders it; the runner's page is
// scripted over jsdom). Every live row of the leaf-parity table is read back
// through its own editor by the label `theme schema --json` gives it, at its
// sample and at its default, so the live read cannot miss a control the
// table names. Every live row is written the same way, through its control,
// and the plugin must come to hold the value; a component is turned off and
// on through the Components section; a background and a font are uploaded
// and must land as the same bytes; and the wrong writes fail by their checks.
// The page relays the plugin's realtime signals, as BB does.
import { act, cleanup, fireEvent } from "@testing-library/react";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import plugin from "../../server";
import { settingsInventory } from "../../features/contract/contract";
import { openAppearanceStore } from "../../features/appearance/server";
import { presetAssets, presetSections, settingsGroups } from "../../features/settings";
import { SETTINGS_SECTION_ID } from "../../features/shell/app";
import { loadProbe as loadProbeFile } from "./probe-harness";

type Row = { path: string; elsewhere?: string; label?: string; choices?: { value: string; label: string }[]; component?: string; valuePath?: string; defaultValue: unknown; sample: unknown; setup?: string[][] };
type Read = { pass: boolean; failures: { check: string; actual?: unknown }[]; value?: unknown; role?: string; name?: string; alerts?: string[]; used?: boolean; added?: boolean | "exists"; outcome?: string | null };

/** Compiles a probe like the runner does (bb-dom.js first), with its waits shortened 50 times. */
const loadProbe = (file: string) => loadProbeFile(file.replace(/\.js$/, ""));

const inventory = settingsInventory(settingsGroups, presetAssets, presetSections);
const leafOf = (path: string) => inventory.leaves.find((leaf) => leaf.path === path);
const rowsPromise = loadProbe("leaf-parity.js")(undefined, "http://bb.test", { step: "rows" }).then((text) => (JSON.parse(text) as { rows: Row[] }).rows.filter((row) => row.elsewhere === undefined));

// ---- Layout: jsdom has none; the tabs fit (as in the shell test).
class FakeResizeObserver {
  observe() {}
  disconnect() {}
  unobserve() {}
}
const hosts: ReturnType<typeof createFakePluginHost>[] = [];
beforeEach(() => {
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
    return this.hasAttribute("data-gnx-nav") ? 800 : 0;
  });
  vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(function (this: HTMLElement) {
    return this.hasAttribute("data-gnx-nav-measure") ? 400 : 0;
  });
});
afterEach(async () => {
  cleanup();
  // A hand-built page is not testing-library's to clean up.
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await Promise.all(hosts.splice(0).map((host) => host.harness.lifecycle.dispose()));
});

const TYPES: Record<string, string> = { ".png": "image/png", ".ttf": "font/ttf" };

/**
 * The settings section with `values` written as the person's own edits; a page over it whose goto keeps it.
 * `projects: false` gives BB no project list; `relay: false` keeps the plugin's change signals from the page.
 * A background upload lands `landMs` after its last chunk, as a live one does, never within the probe's own look.
 * A component style write answers `styleMs` after it is asked, as a live one does: till then its select shows the old value.
 * `fontAnswer` rewrites a font add's answer (a library that names another face), and may act before it is given.
 */
async function settingsPage(
  values: Record<string, unknown>,
  { projects = true, relay: relaying = true, landMs = 100, styleMs = 0, fontAnswer = (answer: Record<string, unknown>): Record<string, unknown> | Promise<Record<string, unknown>> => answer } = {},
) {
  // The BB a real page has: a project list (without one the Availability section alerts) and no other plugins.
  const list = projects ? async () => [{ id: "p", name: "Payroll" }] : async () => Promise.reject(new Error("no projects"));
  const host = createFakePluginHost({
    pluginId: "genui-next",
    sdk: { projects: { list }, plugins: { list: async () => ({ plugins: [] }) } } as never,
  });
  hosts.push(host);
  await plugin(host.bb);
  const store = openAppearanceStore(host.bb);
  if (Object.keys(values).length > 0) store.transact((tx) => tx.write({ expected: null, set: values, cause: "edit" }));
  const landed = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const rpc = Object.fromEntries(
    host.harness.registrations.rpcMethods.map((method) => [
      method,
      async (input: unknown) => {
        if (method === "background.finishUpload") await landed(landMs);
        if (method === "genui.style.set") await landed(styleMs);
        const answer = await host.harness.behavior.callRpc(method, input);
        return method === "fonts.addFromFile" ? await fontAnswer(answer as Record<string, unknown>) : answer;
      },
    ]),
  );
  const app = await loadPluginApp(() => import("../../app"));
  const section = app.settingsSections.find((registration) => registration.id === SETTINGS_SECTION_ID)!;
  const slot = renderSlot(section, {}, { rpc: rpc as never, pluginId: "genui-next", sdk: { theme: { catalog: async () => ({ plugins: [] }) } } as never });
  // The plugin's realtime publishes reach the page as BB delivers them: between the probe's looks.
  const signals = host.harness.inspection.realtimeSignals;
  let relayed = signals.length;
  const relay = async () => {
    while (relaying && relayed < signals.length) {
      const { channel, payload } = signals[relayed++]!;
      await slot.emitRealtime(channel, payload);
    }
  };
  const visits: string[] = [];
  const page = {
    goto: async (url: string) => void visits.push(url),
    evaluate: async (fn: (arg: unknown) => unknown, arg: unknown) => {
      await relay();
      let result: unknown;
      await act(async () => {
        result = fn(arg);
      });
      return result;
    },
    /** An element handle as the runner's has it: only a file input's uploadFile, as a file chooser sets it. */
    $: async (selector: string) => {
      const input = document.querySelector<HTMLInputElement>(selector);
      if (input === null) return null;
      return {
        uploadFile: async (file: string) => {
          const chosen = new File([readFileSync(file)], basename(file), { type: TYPES[extname(file)] ?? "application/octet-stream" });
          await act(async () => {
            Object.defineProperty(input, "files", { value: [chosen], configurable: true });
            fireEvent.change(input);
          });
        },
      };
    },
    /** As Puppeteer's: each option selected when its value is one of `values`, then input and change. */
    select: async (selector: string, ...values: string[]) => {
      await relay();
      await act(async () => {
        const element = document.querySelector<HTMLSelectElement>(selector)!;
        for (const option of element.options) option.selected = values.includes(option.value);
        element.dispatchEvent(new Event("input", { bubbles: true }));
        element.dispatchEvent(new Event("change", { bubbles: true }));
      });
    },
  };
  return { browser: { getPage: async () => page }, visits, rpc: rpc as Record<string, (input: unknown) => Promise<unknown>> };
}

/** The read step's parameters for a live row: its label from the registry, else the row's. */
function readParams(row: Row) {
  const leaf = leafOf(row.path);
  return {
    step: "read",
    path: row.path,
    label: leaf?.label ?? row.label,
    choices: leaf?.choices ?? row.choices ?? null,
    ...(row.component === undefined ? {} : { component: row.component }),
    timeoutMs: 4000,
  };
}
const read = async (browser: unknown, params: unknown): Promise<Read> => JSON.parse(await loadProbe("editors.js")(browser, "http://bb.test", params)) as Read;
const run = read;
/** The plugin's values now, as appearance.get gives them. */
const valuesOf = async (rpc: Record<string, (input: unknown) => Promise<unknown>>) => ((await rpc["appearance.get"]!(null)) as { values: Record<string, unknown> }).values;
/** The plugin's value at `path`, polled (an editor may save after a debounce) until it is `want` or 3 s pass. */
async function heldOf(rpc: Record<string, (input: unknown) => Promise<unknown>>, path: string, want: unknown) {
  const started = Date.now();
  let held = (await valuesOf(rpc))[path] ?? null;
  while (JSON.stringify(held) !== JSON.stringify(want) && Date.now() - started < 3000) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    held = (await valuesOf(rpc))[path] ?? null;
  }
  return held;
}

describe("the editors probe's read", () => {
  it("reads every live row's sample through its own control, after opening the settings page", async () => {
    const rows = await rowsPromise;
    const { browser, visits } = await settingsPage(Object.fromEntries(rows.map((row) => [row.valuePath ?? row.path, row.sample])));
    for (const row of rows) {
      const result = await read(browser, readParams(row));
      expect({ path: row.path, pass: result.pass, value: result.value, failures: result.failures }).toEqual({ path: row.path, pass: true, value: row.sample, failures: [] });
    }
    expect(new Set(visits)).toEqual(new Set(["http://bb.test/settings/plugins/genui-next"]));
  });

  it("reads every live row's default where nothing is set, a theme or default mark dropped", async () => {
    const rows = await rowsPromise;
    const { browser } = await settingsPage({});
    for (const row of rows) {
      const result = await read(browser, readParams(row));
      expect({ path: row.path, pass: result.pass, value: result.value }).toEqual({ path: row.path, pass: true, value: row.defaultValue });
    }
  });

  it("reads a slider, a switch and a radio group by the roles a person meets", async () => {
    const { browser } = await settingsPage({ "background.opacity": 0.4, "chat.loader": "orbit" });
    const slider = await read(browser, { step: "read", path: "background.opacity", label: leafOf("background.opacity")!.label, timeoutMs: 2000 });
    const choice = await read(browser, { step: "read", path: "chat.loader", label: leafOf("chat.loader")!.label, choices: leafOf("chat.loader")!.choices, timeoutMs: 2000 });
    const toggle = await read(browser, { step: "read", path: "chat.shimmer", label: leafOf("chat.shimmer")!.label, timeoutMs: 2000 });
    expect([slider, choice, toggle].map(({ role, value }) => ({ role, value }))).toEqual([
      { role: "slider", value: 0.4 },
      { role: "radiogroup", value: "orbit" },
      { role: expect.stringMatching(/^(checkbox|switch)$/), value: true },
    ]);
  });

  it("fails, with no value, when no control has the name", async () => {
    const { browser } = await settingsPage({});
    const result = await read(browser, { step: "read", path: "chat.loader", label: "No such setting", timeoutMs: 300 });
    expect(result.pass).toBe(false);
    expect(result.value).toBeUndefined();
    expect(result.failures[0]!.check).toMatch(/the control named "No such setting" within 300 ms/);
  });

  it("refuses a name two controls match alike, by prefix or exactly, and prefers one exact match to prefixes", async () => {
    // A hand-built view: the read needs only the tab, the view body and the controls.
    const page = (controls: string) => {
      document.body.innerHTML = `<div role="tablist"><button role="tab" aria-selected="true">Chat</button></div><div data-gnx-view="chat"><div data-gnx-view-body="">${controls}</div></div>`;
      const host = {
        goto: async () => {},
        evaluate: async (fn: (arg: unknown) => unknown, arg: unknown) => fn(arg),
      };
      return { getPage: async () => host };
    };
    const check = (name: string, on: boolean) => `<button role="checkbox" aria-checked="${on}" aria-label="${name}"></button>`;
    const prefix = await read(page(check("Shimmer on running steps", true) + check("Shimmer in banners", false)), { step: "read", path: "chat.shimmer", label: "Shimmer", timeoutMs: 300 });
    expect(prefix.pass).toBe(false);
    expect(prefix.value).toBeUndefined();
    expect(prefix.failures[0]!.actual).toMatch(/^2 controls named "Shimmer": "Shimmer on running steps", "Shimmer in banners"$/);
    const exact = await read(page(check("Shimmer", true) + check("Shimmer", false)), { step: "read", path: "chat.shimmer", label: "Shimmer", timeoutMs: 300 });
    expect(exact.pass).toBe(false);
    const one = await read(page(check("Shimmer", false) + check("Shimmer in banners", true)), { step: "read", path: "chat.shimmer", label: "Shimmer", timeoutMs: 300 });
    expect({ pass: one.pass, value: one.value }).toEqual({ pass: true, value: false });
  });

  it("fails a radio group's label it cannot map back to a value", async () => {
    const { browser } = await settingsPage({ "chat.loader": "orbit" });
    const result = await read(browser, { step: "read", path: "chat.loader", label: leafOf("chat.loader")!.label, choices: [], timeoutMs: 2000 });
    expect(result.pass).toBe(false);
    expect(result.value).toEqual({ unmapped: expect.any(String) });
  });
});

describe("the editors probe's write", () => {
  it("writes every live row's sample through its own control, then its default, and the plugin holds each", async () => {
    const rows = (await rowsPromise).filter((row) => row.setup === undefined);
    const { browser, rpc } = await settingsPage({});
    for (const row of rows) {
      for (const value of [row.sample, row.defaultValue]) {
        const result = await run(browser, { ...readParams(row), step: "write", value });
        expect({ path: row.path, value, pass: result.pass, shown: result.value, failures: result.failures }).toEqual({ path: row.path, value, pass: true, shown: value, failures: [] });
        expect({ path: row.path, held: await heldOf(rpc, row.valuePath ?? row.path, value) }).toEqual({ path: row.path, held: value });
      }
    }
  });
});

describe("the editors probe's write, when the plugin answers later", () => {
  it("waits for a component style select to show the value written, as the store answers", async () => {
    const { browser, rpc } = await settingsPage({}, { styleMs: 600 });
    const row = (await rowsPromise).find((entry) => entry.path === "genui.componentStyle.<id>")!;
    const result = await run(browser, { ...readParams(row), path: row.valuePath, step: "write", value: row.sample, timeoutMs: 3000 });
    expect({ pass: result.pass, shown: result.value, failures: result.failures }).toEqual({ pass: true, shown: row.sample, failures: [] });
    expect(await heldOf(rpc, row.valuePath!, row.sample)).toBe(row.sample);
  });
});

/** A row's setup as the values it writes: only `fonts set <slot> <family>` is known. */
function setupValues(setup: string[][]): Record<string, unknown> {
  return Object.fromEntries(
    setup.map((argv) => {
      if (argv.length !== 4 || argv[0] !== "fonts" || argv[1] !== "set") throw new Error(`unknown setup ${JSON.stringify(argv)}`);
      return [`fonts.${argv[2]}`, argv[3]];
    }),
  );
}

const fixture = (...parts: string[]) => join(__dirname, "../../themes/fixtures", ...parts);

describe("the editors probe's write, past the plain rows", () => {
  it("writes a row that needs a setup once its setup holds", async () => {
    const rows = (await rowsPromise).filter((row) => row.setup !== undefined);
    expect(rows.map((row) => row.path)).toEqual(["fonts.enabled"]);
    for (const row of rows) {
      const { browser, rpc } = await settingsPage(setupValues(row.setup!));
      for (const value of [row.sample, row.defaultValue]) {
        const result = await run(browser, { ...readParams(row), step: "write", value });
        expect({ value, pass: result.pass, shown: result.value, failures: result.failures }).toEqual({ value, pass: true, shown: value, failures: [] });
        expect(await heldOf(rpc, row.path, value)).toEqual(value);
      }
      cleanup();
      document.body.innerHTML = "";
    }
  });

  it("turns a component off and on through the Components section's batch action, read back from its row", async () => {
    const { browser, rpc } = await settingsPage({});
    const path = "genui.components.core/card@1";
    for (const value of [false, true]) {
      const result = await run(browser, { step: "write", path, component: "core/card@1", value, timeoutMs: 4000 });
      expect({ value, pass: result.pass, shown: result.value, failures: result.failures }).toEqual({ value, pass: true, shown: value, failures: [] });
      expect(await heldOf(rpc, path, value)).toEqual(value);
    }
  });

  it("uploads a background image and puts it in use", async () => {
    const { browser, rpc } = await settingsPage({});
    const result = await run(browser, { step: "upload", kind: "background", file: fixture("theme-fixture-dusk/assets/dusk.png"), timeoutMs: 4000 });
    expect({ pass: result.pass, used: result.used, name: result.name, failures: result.failures }).toEqual({ pass: true, used: true, name: "dusk", failures: [] });
    const media = (await valuesOf(rpc))["background.media"];
    const { library } = (await rpc["background.get"]!(null)) as { library: { id: string; name: string; size: number }[] };
    expect(library.filter((entry) => entry.id === media).map(({ name, size }) => ({ name, size }))).toEqual([{ name: "dusk", size: statSync(fixture("theme-fixture-dusk/assets/dusk.png")).size }]);
  });

  it("sets the file input by its own label: another file input earlier on the page is left alone", async () => {
    const { browser } = await settingsPage({});
    const decoy = document.createElement("input");
    decoy.type = "file";
    decoy.setAttribute("aria-label", "Another file");
    document.body.prepend(decoy);
    const result = await run(browser, { step: "upload", kind: "background", file: fixture("theme-fixture-dusk/assets/dusk.png"), timeoutMs: 4000 });
    expect({ pass: result.pass, used: result.used, failures: result.failures }).toEqual({ pass: true, used: true, failures: [] });
    expect(decoy.files?.length ?? 0).toBe(0);
    decoy.remove();
  });

  it("adds a font file and the plugin lists it", async () => {
    const { browser, rpc } = await settingsPage({});
    const result = await run(browser, { step: "upload", kind: "font", file: fixture("theme-fixture-dusk/assets/fonts/fixture-block.ttf"), family: "Fixture Block", weight: "400", style: "normal", timeoutMs: 4000 });
    expect({ pass: result.pass, added: result.added, outcome: result.outcome, failures: result.failures }).toEqual({ pass: true, added: true, outcome: "added", failures: [] });
    const sha = createHash("sha256").update(readFileSync(fixture("theme-fixture-dusk/assets/fonts/fixture-block.ttf"))).digest("hex");
    const { library } = (await rpc["fonts.get"]!(null)) as { library: { family: string; weight: string; style: string; content: string }[] };
    expect(library.map(({ family, weight, style, content }) => ({ family, weight, style, content }))).toEqual([{ family: "Fixture Block", weight: "400", style: "normal", content: `sha256:${sha}` }]);
  });
});

describe("the editors probe's write, at the edges", () => {
  it("takes the library's own answer for a font face it already holds, that face exactly, and records it", async () => {
    const { browser, rpc } = await settingsPage({});
    const font = { step: "upload", kind: "font", file: fixture("theme-fixture-dusk/assets/fonts/fixture-block.ttf"), family: "Fixture Block", weight: "400", style: "normal", timeoutMs: 400 };
    expect((await run(browser, font)).added).toBe(true);
    const again = await run(browser, font);
    // The editor says so in a polite status, in the Designer's words, so the view has no alert.
    expect({ pass: again.pass, added: again.added, outcome: again.outcome, alerts: again.alerts, failures: again.failures }).toEqual({
      pass: true,
      added: "exists",
      outcome: "exists",
      alerts: [],
      failures: [],
    });
    const { library } = (await rpc["fonts.get"]!(null)) as { library: unknown[] };
    expect(library).toHaveLength(1);
  });

  it("names a face with a weight range as the editor does, with an en dash", async () => {
    const { browser } = await settingsPage({});
    const font = { step: "upload", kind: "font", file: fixture("theme-fixture-dusk/assets/fonts/fixture-block.ttf"), family: "Fixture Block", weight: "100 900", style: "normal", timeoutMs: 400 };
    expect((await run(browser, font)).added).toBe(true);
    // Typed with other spacing, the face is the one stored ("100 900"), and named so.
    const again = await run(browser, { ...font, weight: " 100  900 " });
    expect({ pass: again.pass, added: again.added, alerts: again.alerts, failures: again.failures }).toEqual({ pass: true, added: "exists", alerts: [], failures: [] });
  });

  it("leaves a switch alone when it already shows the value", async () => {
    const { browser, rpc } = await settingsPage({});
    const row = (await rowsPromise).find((entry) => entry.path === "background.enabled")!;
    const result = await run(browser, { ...readParams(row), step: "write", value: true, timeoutMs: 400 });
    expect({ pass: result.pass, shown: result.value, failures: result.failures }).toEqual({ pass: true, shown: true, failures: [] });
    expect((await valuesOf(rpc))["background.enabled"]).toBe(true);
  });

  it("reads a component whose library is off as on once it is turned on (its status names the library, not the component)", async () => {
    const path = "genui.components.interactive/metric@1";
    const { browser, rpc } = await settingsPage({ "genui.libraries": ["core"], [path]: false });
    const result = await run(browser, { step: "write", path, component: "interactive/metric@1", value: true, timeoutMs: 4000 });
    expect({ pass: result.pass, shown: result.value, status: (result as { status?: string }).status, failures: result.failures }).toEqual({ pass: true, shown: true, status: expect.stringMatching(/^Inactive · .* is off$/), failures: [] });
    expect(await heldOf(rpc, path, true)).toBe(true);
  });

  it("narrows the batch to the component by Search: a row it hides drops out of the selection", async () => {
    const { browser, rpc } = await settingsPage({});
    // The Generative UI view open (a read there), then another row selected by hand.
    const density = (await rowsPromise).find((entry) => entry.path === "genui.style.density")!;
    expect((await run(browser, { ...readParams(density), timeoutMs: 4000 })).pass).toBe(true);
    await act(async () => void (document.querySelector('[data-gnx-component="core/table@1"] button[role="checkbox"]') as HTMLElement).click());
    const result = await run(browser, { step: "write", path: "genui.components.core/card@1", component: "core/card@1", value: false, timeoutMs: 4000 });
    expect({ pass: result.pass, failures: result.failures }).toEqual({ pass: true, failures: [] });
    expect(await heldOf(rpc, "genui.components.core/card@1", false)).toBe(false);
    expect((await valuesOf(rpc))["genui.components.core/table@1"] ?? true).toBe(true);
  });
});

describe("the editors probe's write fails", () => {
  const checks = (result: Read) => ({ pass: result.pass, checks: result.failures.map((failure) => failure.check) });

  it("on a choice the control does not offer, a label no control has, and a value the control will not show", async () => {
    const { browser } = await settingsPage({});
    const rows = await rowsPromise;
    const rowOf = (path: string) => rows.find((row) => row.path === path)!;
    const density = { ...readParams(rowOf("genui.style.density")), step: "write", timeoutMs: 400 };
    expect(checks(await run(browser, { ...density, value: "dense" }))).toEqual({ pass: false, checks: ["the control could be changed"] });
    expect(checks(await run(browser, { step: "write", path: "chat.loader", label: "No such setting", choices: [], value: "bb", timeoutMs: 400 }))).toEqual({
      pass: false,
      checks: ['the control named "No such setting" within 400 ms'],
    });
    // A range input keeps to its range: 5 shows as its top.
    const opacity = { ...readParams(rowOf("background.opacity")), step: "write", timeoutMs: 400 };
    const over = await run(browser, { ...opacity, value: 5 });
    expect({ ...checks(over), shown: over.value }).toEqual({ pass: false, checks: ["the control shows the value written"], shown: 1 });
  });

  it("on a component with no row, one already in the state written, and a batch that holds another component", async () => {
    const { browser } = await settingsPage({});
    const write = (component: string, value: boolean) => run(browser, { step: "write", path: `genui.components.${component}`, component, value, timeoutMs: 400 });
    expect(checks(await write("core/nothing@1", false))).toEqual({ pass: false, checks: ["the core/nothing@1 row within 400 ms"] });
    expect(checks(await write("core/card@1", true))).toEqual({ pass: false, checks: ["the confirmation panel within 400 ms"] });
    // A Search that also shows another row, selected first: the batch turns off two, so the write does not confirm it.
    await act(async () => void (document.querySelector('[data-gnx-component="core/table@1"] button[role="checkbox"]') as HTMLElement).click());
    const page = await (browser as { getPage(): Promise<{ evaluate(fn: unknown, arg: unknown): Promise<unknown> }> }).getPage();
    const evaluate = page.evaluate;
    page.evaluate = (fn, arg) => evaluate(fn, (arg as { label?: string; value?: string } | null)?.label === "Search" && (arg as { value: string }).value !== "" ? { ...(arg as object), value: "core/" } : arg);
    const swept = await write("core/card@1", false);
    page.evaluate = evaluate;
    expect({ ...checks(swept), actual: swept.failures[0]?.actual }).toEqual({ pass: false, checks: ["the batch changes this component alone"], actual: "Turn off 2 components" });
  });

  it("on a row that never shows the change, when the page hears no change signal", async () => {
    const { browser, rpc } = await settingsPage({}, { relay: false });
    const result = await run(browser, { step: "write", path: "genui.components.core/card@1", component: "core/card@1", value: false, timeoutMs: 400 });
    expect({ ...checks(result), shown: result.value, status: (result as { status?: string }).status }).toEqual({ pass: false, checks: ["the row shows the value written"], shown: true, status: "Active" });
    expect(await heldOf(rpc, "genui.components.core/card@1", false)).toBe(false);
  });

  it("on a component style select that does not show the value within the probe's time", async () => {
    const { browser, rpc } = await settingsPage({}, { styleMs: 1500 });
    const row = (await rowsPromise).find((entry) => entry.path === "genui.componentStyle.<id>")!;
    const result = await run(browser, { ...readParams(row), path: row.valuePath, step: "write", value: row.sample, timeoutMs: 400 });
    expect({ ...checks(result), shown: result.value }).toEqual({ pass: false, checks: ["the select shows the value written"], shown: null });
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(await heldOf(rpc, row.valuePath!, row.sample)).toBe(row.sample);
  });

  it("on a component style value its select does not offer", async () => {
    const { browser } = await settingsPage({});
    const row = (await rowsPromise).find((entry) => entry.path === "genui.componentStyle.<id>")!;
    const result = await run(browser, { ...readParams(row), path: row.valuePath, step: "write", value: "enormous", timeoutMs: 400 });
    expect({ ...checks(result), shown: result.value }).toEqual({ pass: false, checks: ["the select shows the value written"], shown: null });
  });

  it("on an alert in the view, though the value is written", async () => {
    const { browser, rpc } = await settingsPage({}, { projects: false });
    const density = (await rowsPromise).find((row) => row.path === "genui.style.density")!;
    const result = await run(browser, { ...readParams(density), step: "write", value: "compact", timeoutMs: 400 });
    expect({ ...checks(result), shown: result.value, alerts: result.alerts }).toEqual({
      pass: false,
      checks: ["no alert in the view"],
      shown: "compact",
      alerts: ["Couldn’t load the project list. Your selections are saved.Retry"],
    });
    expect(await heldOf(rpc, "genui.style.density", "compact")).toBe("compact");
  });

  it("on an upload when the library already holds an entry of its name, which neither stands in for it nor is made active", async () => {
    const { browser, rpc } = await settingsPage({});
    const dusk = { step: "upload", kind: "background", file: fixture("theme-fixture-dusk/assets/dusk.png"), timeoutMs: 400 };
    expect((await run(browser, dusk)).pass).toBe(true);
    const first = (await valuesOf(rpc))["background.media"];
    const again = await run(browser, dusk);
    expect({ ...checks(again), actual: again.failures[0]?.actual, used: again.used, entries: (again as { entries?: unknown }).entries }).toEqual({
      pass: false,
      checks: ['exactly one entry named "dusk" after the upload'],
      actual: 2,
      used: undefined,
      entries: { before: 1, after: 2 },
    });
    // The second upload is the one in use (the editor's own), and the probe clicked neither.
    expect((await valuesOf(rpc))["background.media"]).not.toBe(first);
  });

  it("on an upload the plugin rejects: no entry, and the view's alert says why", async () => {
    const { browser } = await settingsPage({});
    const file = join(mkdtempSync(join(tmpdir(), "editors-")), "notes.png");
    writeFileSync(file, "not an image");
    const result = await run(browser, { step: "upload", kind: "background", file, timeoutMs: 400 });
    expect({ ...checks(result), alerts: result.alerts?.length }).toEqual({ pass: false, checks: ['the entry "notes" within 400 ms', "no alert in the view"], alerts: 1 });
  });

  it("on a font the library says it holds as another face: the outcome is the editor's, but the face its status names is not this one", async () => {
    const other = (answer: Record<string, unknown>) => ({ ...answer, outcome: "exists", face: { ...(answer.face as Record<string, unknown>), weight: "700" } });
    const { browser } = await settingsPage({}, { fontAnswer: other });
    const result = await run(browser, { step: "upload", kind: "font", file: fixture("theme-fixture-dusk/assets/fonts/fixture-block.ttf"), family: "Fixture Block", weight: "400", style: "normal", timeoutMs: 400 });
    expect({ ...checks(result), added: result.added, outcome: result.outcome }).toEqual({
      pass: false,
      checks: ["the status names the face already there"],
      added: false,
      outcome: "exists",
    });
  });

  it("on a font the library says it holds, with an alert in the view as well: the outcome stands, and the alert fails the upload", async () => {
    // "Any alert fails the upload" holds for an exists answer too, not only for a fresh add.
    let calls = 0;
    const alerting = (answer: Record<string, unknown>) => {
      if (++calls === 2) document.body.insertAdjacentHTML("beforeend", '<p role="alert">The library could not be read.</p>');
      return answer;
    };
    const { browser } = await settingsPage({}, { fontAnswer: alerting });
    const font = { step: "upload", kind: "font", file: fixture("theme-fixture-dusk/assets/fonts/fixture-block.ttf"), family: "Fixture Block", weight: "400", style: "normal", timeoutMs: 400 };
    expect((await run(browser, font)).pass).toBe(true);
    const result = await run(browser, font);
    expect({ ...checks(result), added: result.added, outcome: result.outcome, alerts: result.alerts }).toEqual({
      pass: false,
      checks: ["no alert in the view"],
      added: "exists",
      outcome: "exists",
      alerts: ["The library could not be read."],
    });
  });

  it("on a font the library says it holds but whose row it does not mark: not taken as that face", async () => {
    let calls = 0;
    const elsewhere = (answer: Record<string, unknown>) => (++calls === 2 ? { ...answer, face: { ...(answer.face as Record<string, unknown>), id: "not-in-the-library" } } : answer);
    const { browser } = await settingsPage({}, { fontAnswer: elsewhere });
    const font = { step: "upload", kind: "font", file: fixture("theme-fixture-dusk/assets/fonts/fixture-block.ttf"), family: "Fixture Block", weight: "400", style: "normal", timeoutMs: 400 };
    expect((await run(browser, font)).pass).toBe(true);
    const result = await run(browser, font);
    expect({ ...checks(result), added: result.added, outcome: result.outcome }).toEqual({
      pass: false,
      checks: ["the library marks that face's row, and only it"],
      added: false,
      outcome: "exists",
    });
  });

  it("on a font the library says it holds, with another face's row marked as well: not taken as that face", async () => {
    let calls = 0;
    const markTwo = (answer: Record<string, unknown>) => {
      // The third add (the 400 face again): the 700 face's row comes up marked too.
      if (++calls === 3) document.querySelector('ul[aria-label="Font library"] li:has(button[aria-label="Remove Fixture Block 700 normal"])')?.setAttribute("data-gnx-face-existing", "");
      return answer;
    };
    const { browser } = await settingsPage({}, { fontAnswer: markTwo });
    const font = { step: "upload", kind: "font", file: fixture("theme-fixture-dusk/assets/fonts/fixture-block.ttf"), family: "Fixture Block", weight: "400", style: "normal", timeoutMs: 400 };
    expect((await run(browser, font)).pass).toBe(true);
    expect((await run(browser, { ...font, weight: "700" })).pass).toBe(true);
    const result = await run(browser, font);
    expect({ ...checks(result), added: result.added, outcome: result.outcome }).toEqual({
      pass: false,
      checks: ["the library marks that face's row, and only it"],
      added: false,
      outcome: "exists",
    });
  });

  it("on a font add the library refuses: no outcome, not added, and its alert fails the upload", async () => {
    const refuses = async (): Promise<Record<string, unknown>> => Promise.reject(new Error("The library is full."));
    const { browser } = await settingsPage({}, { fontAnswer: refuses });
    const result = await run(browser, { step: "upload", kind: "font", file: fixture("theme-fixture-dusk/assets/fonts/fixture-block.ttf"), family: "Fixture Block", weight: "400", style: "normal", timeoutMs: 400 });
    expect({ ...checks(result), added: result.added, outcome: result.outcome, alerts: result.alerts?.length }).toEqual({
      pass: false,
      checks: ["the add's outcome (data-gnx-add-outcome) within 400 ms", "no alert in the view"],
      added: false,
      outcome: null,
      alerts: 1,
    });
  });

  it("on a font add whose outcome is neither added nor exists: not added, and that fails", async () => {
    // The status comes up carrying another value: rewritten as it appears, before the probe looks.
    const other = (answer: Record<string, unknown>) => {
      new MutationObserver((_, observer) => {
        const status = document.querySelector('form[aria-label="Add a font"] [data-gnx-add-outcome]');
        if (status === null) return;
        observer.disconnect();
        status.setAttribute("data-gnx-add-outcome", "other");
      }).observe(document.body, { subtree: true, childList: true, attributes: true });
      return answer;
    };
    const { browser } = await settingsPage({}, { fontAnswer: other });
    const result = await run(browser, { step: "upload", kind: "font", file: fixture("theme-fixture-dusk/assets/fonts/fixture-block.ttf"), family: "Fixture Block", weight: "400", style: "normal", timeoutMs: 400 });
    expect({ ...checks(result), added: result.added, outcome: result.outcome }).toEqual({
      pass: false,
      checks: ["the add's outcome is added or exists"],
      added: false,
      outcome: "other",
    });
  });

  it("on a font add that changes a role as well: the role fields must keep their values", async () => {
    let rpcOf: Record<string, (input: unknown) => Promise<unknown>> = {};
    const setsRole = async (answer: Record<string, unknown>) => {
      await rpcOf["fonts.updateSettings"]!({ sans: "Fixture Block" });
      return answer;
    };
    const { browser, rpc } = await settingsPage({}, { fontAnswer: setsRole });
    rpcOf = rpc;
    const result = await run(browser, { step: "upload", kind: "font", file: fixture("theme-fixture-dusk/assets/fonts/fixture-block.ttf"), family: "Fixture Block", weight: "400", style: "normal", timeoutMs: 400 });
    expect({ ...checks(result), added: result.added, outcome: result.outcome }).toEqual({
      pass: false,
      checks: ["the role fields keep their values"],
      added: true,
      outcome: "added",
    });
  });

  it("on an upload whose entry never shows under the name given", async () => {
    const { browser } = await settingsPage({});
    const result = await run(browser, { step: "upload", kind: "background", file: fixture("theme-fixture-dusk/assets/dusk.png"), name: "dawn", timeoutMs: 400 });
    expect({ ...checks(result), used: result.used }).toEqual({ pass: false, checks: ['the entry "dawn" within 400 ms'], used: undefined });
  });
});
