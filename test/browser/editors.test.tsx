// @vitest-environment jsdom
// The editors probe's read step over the plugin's real settings section
// (rendered as features/shell/shell.test.tsx renders it; the runner's page is
// scripted over jsdom). Every live row of the leaf-parity table is read back
// through its own editor by the label `theme schema --json` gives it, at its
// sample and at its default, so the live read cannot miss a control the
// table names.
import { act, cleanup, fireEvent } from "@testing-library/react";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import plugin from "../../server";
import { settingsInventory } from "../../features/contract/contract";
import { openAppearanceStore } from "../../features/appearance/server";
import { presetAssets, presetSections, settingsGroups } from "../../features/settings";
import { SETTINGS_SECTION_ID } from "../../features/shell/app";

type Row = { path: string; elsewhere?: string; label?: string; choices?: { value: string; label: string }[]; component?: string; valuePath?: string; defaultValue: unknown; sample: unknown };
type Read = { pass: boolean; failures: { check: string }[]; value?: unknown; role?: string; name?: string };

/** Compiles a probe like the runner does, with its waits shortened 50 times. */
function loadProbe(file: string): (browser: unknown, base: string, params: unknown) => Promise<string> {
  let source = readFileSync(join(__dirname, file), "utf8");
  const sleep = "const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));";
  if (!source.includes(sleep)) throw new Error(`${file}'s sleep helper changed; update this test`);
  source = source.replace(sleep, "const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms / 50));");
  const at = source.lastIndexOf("\nJSON.stringify(");
  const body = `${source.slice(0, at)}\nreturn JSON.stringify(${source.slice(at + "\nJSON.stringify(".length)}`;
  return new Function("browser", "BASE", "PARAMS", `return (async () => {${body}\n})();`) as never;
}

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

/** The settings section with `values` written as the person's own edits; a page over it whose goto keeps it. */
async function settingsPage(values: Record<string, unknown>) {
  const host = createFakePluginHost({ pluginId: "genui-next" });
  hosts.push(host);
  await plugin(host.bb);
  const store = openAppearanceStore(host.bb);
  if (Object.keys(values).length > 0) store.transact((tx) => tx.write({ expected: null, set: values, cause: "edit" }));
  const rpc = Object.fromEntries(host.harness.registrations.rpcMethods.map((method) => [method, (input: unknown) => host.harness.behavior.callRpc(method, input)]));
  const app = await loadPluginApp(() => import("../../app"));
  const section = app.settingsSections.find((registration) => registration.id === SETTINGS_SECTION_ID)!;
  renderSlot(section, {}, { rpc: rpc as never, pluginId: "genui-next", sdk: { theme: { catalog: async () => ({ plugins: [] }) } } as never });
  const visits: string[] = [];
  const page = {
    goto: async (url: string) => void visits.push(url),
    evaluate: async (fn: (arg: unknown) => unknown, arg: unknown) => {
      let result: unknown;
      await act(async () => {
        result = fn(arg);
      });
      return result;
    },
    select: async (selector: string, value: string) => {
      await act(async () => {
        fireEvent.change(document.querySelector(selector)!, { target: { value } });
      });
    },
  };
  return { browser: { getPage: async () => page }, visits };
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
