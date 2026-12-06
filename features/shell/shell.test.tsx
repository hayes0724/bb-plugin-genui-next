// @vitest-environment jsdom
// The plugin's one settings section: a shell with Theme first and a detail
// view per feature. Every view the registry names is reachable from the tab
// list and from the narrow picker; the tab list has one Tab stop and arrow,
// Home and End keys; a Theme row opens its owner at the control, and Back to
// Theme restores the filter, the groups and the row.
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import plugin from "../../server";
import { openAppearanceStore } from "../appearance/server";
import { signalAll } from "../appearance/signal";
import { settingsViews } from "../app";
import { settingsGroups } from "../settings";
import { commitStep } from "../theme-sync/commit";
import { SETTINGS_SECTION_ID } from "./app";

type Host = ReturnType<typeof createFakePluginHost>;
const hosts: Host[] = [];

// ---- Layout: jsdom has none, so the nav's available width and the tabs' width are set here.
let available = 800;
const TABS_WIDTH = 400;
const observers = new Set<() => void>();
class FakeResizeObserver {
  constructor(private readonly callback: () => void) {}
  observe() {
    observers.add(this.callback);
  }
  disconnect() {
    observers.delete(this.callback);
  }
  unobserve() {}
}
async function resize(width: number) {
  available = width;
  await act(async () => observers.forEach((callback) => callback()));
}

beforeEach(() => {
  available = 800;
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
    return this.hasAttribute("data-gnx-nav") ? available : 0;
  });
  vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(function (this: HTMLElement) {
    return this.hasAttribute("data-gnx-nav-measure") ? TABS_WIDTH : 0;
  });
});
afterEach(async () => {
  cleanup();
  observers.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await Promise.all(hosts.splice(0).map((host) => host.harness.lifecycle.dispose()));
});

const RAIN = "acme-themes:plugin:acme-themes:rain";

async function load(options: { edited?: boolean } = {}) {
  const host = createFakePluginHost({ pluginId: "genui-next" });
  hosts.push(host);
  await plugin(host.bb);
  const store = openAppearanceStore(host.bb);
  if (options.edited) {
    const claim = store.claim(RAIN);
    commitStep(
      { store, signal: (view) => signalAll(host.bb, view) },
      {
        kind: "publish",
        input: {
          ...claim,
          activation: { identity: RAIN, themeId: "plugin:acme-themes:rain", supplier: { pluginId: "acme-themes", version: "1.2.0", fingerprint: "f" }, digest: "sha256:" + "a".repeat(64) },
          preset: { "background.glass": 0.5 },
        },
      },
    );
    store.transact((tx) => tx.write({ expected: null, set: { "background.glass": 0.2, "background.fit": "contain" }, cause: "edit" }));
  }
  const rpc = Object.fromEntries(host.harness.registrations.rpcMethods.map((method) => [method, (input: unknown) => host.harness.behavior.callRpc(method, input)]));
  const app = await loadPluginApp(() => import("../../app"));
  const section = app.settingsSections.find((registration) => registration.id === SETTINGS_SECTION_ID)!;
  const slot = renderSlot(section, {}, { rpc: rpc as never, pluginId: "genui-next", sdk: { theme: { catalog: async () => ({ plugins: [] }) } } as never });
  await screen.findByRole("combobox", { name: "Show" });
  return { host, store, app, slot };
}

const tablist = () => screen.getByRole("tablist", { name: "Settings section" });
const tab = (label: string) => within(tablist()).getByRole("tab", { name: label });
const panelOf = (id: string) => document.querySelector<HTMLElement>(`[data-gnx-view="${id}"]`);

/** A view has mounted and drawn something of its own. */
async function shows(id: string) {
  await waitFor(() => {
    const panel = panelOf(id);
    expect(panel, `the ${id} view`).not.toBeNull();
    expect(panel!.querySelector("[data-gnx-view-body]")!.childElementCount, `the ${id} view's content`).toBeGreaterThan(0);
  });
}

describe("registration", () => {
  it("registers one settings section; the detail views are the registry's, Theme first", async () => {
    const { app } = await load();
    expect(app.settingsSections.map((registration) => registration.id)).toEqual([SETTINGS_SECTION_ID]);
    expect(settingsViews[0]?.id).toBe("theme");
    expect(new Set(settingsViews.map((view) => view.id)).size).toBe(settingsViews.length);
  });

  it("every settings group's editor is a detail view, so each Theme row can open its owner", () => {
    const ids = new Set(settingsViews.map((view) => view.id));
    for (const group of settingsGroups) expect(ids.has(group.editor), `${group.owner} → ${group.editor}`).toBe(true);
  });
});

describe("tab list", () => {
  it("opens on Theme; one Tab stop; the panel is labelled by its tab", async () => {
    await load();
    const tabs = within(tablist()).getAllByRole("tab");
    expect(tabs.map((element) => element.textContent)).toEqual(settingsViews.map((view) => view.label));
    expect(tabs.map((element) => element.getAttribute("aria-selected"))).toEqual(settingsViews.map((_, index) => String(index === 0)));
    expect(tabs.map((element) => element.tabIndex)).toEqual(settingsViews.map((_, index) => (index === 0 ? 0 : -1)));
    const panel = screen.getByRole("tabpanel");
    expect(panel.getAttribute("aria-labelledby")).toBe(tabs[0]!.id);
    expect(screen.queryByRole("combobox", { name: "Settings section" })).toBeNull();
  });

  it("every detail view the registry names is reachable from the tab list", async () => {
    await load();
    for (const view of settingsViews) {
      fireEvent.click(tab(view.label));
      expect(tab(view.label).getAttribute("aria-selected")).toBe("true");
      await shows(view.id);
    }
  });

  it("arrows move and activate, wrapping; Home and End go to the ends; focus stays on the tab", async () => {
    await load();
    const last = settingsViews.at(-1)!;
    tab("Theme").focus();
    fireEvent.keyDown(tab("Theme"), { key: "ArrowRight" });
    expect(document.activeElement).toBe(tab(settingsViews[1]!.label));
    expect(tab(settingsViews[1]!.label).getAttribute("aria-selected")).toBe("true");
    expect(tab(settingsViews[1]!.label).tabIndex).toBe(0);
    fireEvent.keyDown(document.activeElement!, { key: "End" });
    expect(document.activeElement).toBe(tab(last.label));
    fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
    expect(document.activeElement).toBe(tab("Theme"));
    fireEvent.keyDown(document.activeElement!, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(tab(last.label));
    fireEvent.keyDown(document.activeElement!, { key: "Home" });
    expect(document.activeElement).toBe(tab("Theme"));
    await shows("theme");
  });
});

describe("narrow picker", () => {
  it("swaps the tab list for a labelled select when the tabs do not fit; every view is reachable from it", async () => {
    await load();
    await resize(TABS_WIDTH - 1);
    expect(screen.queryByRole("tablist")).toBeNull();
    const picker = screen.getByRole("combobox", { name: "Settings section" });
    expect(within(picker).getAllByRole("option").map((option) => option.textContent)).toEqual(settingsViews.map((view) => view.label));
    for (const view of settingsViews) {
      fireEvent.change(picker, { target: { value: view.id } });
      await shows(view.id);
    }
    await resize(TABS_WIDTH);
    expect(screen.queryByRole("combobox", { name: "Settings section" })).toBeNull();
    expect(tab(settingsViews.at(-1)!.label).getAttribute("aria-selected")).toBe("true");
  });

  it("keeps the view on resize, and moves focus to the new control only if it was in the old one", async () => {
    await load();
    fireEvent.click(tab(settingsViews[1]!.label));
    tab(settingsViews[1]!.label).focus();
    await resize(200);
    const picker = screen.getByRole("combobox", { name: "Settings section" });
    expect(document.activeElement).toBe(picker);
    expect((picker as HTMLSelectElement).value).toBe(settingsViews[1]!.id);
    (document.activeElement as HTMLElement).blur();
    await resize(800);
    expect(document.activeElement).toBe(document.body);
    expect(tab(settingsViews[1]!.label).getAttribute("aria-selected")).toBe("true");
  });
});

describe("from a Theme row to its owner and back", () => {
  it("Edit opens the owning view at the control; Back to Theme restores the filter, the groups and the row", async () => {
    await load({ edited: true });
    fireEvent.change(screen.getByRole("combobox", { name: "Show" }), { target: { value: "edits" } });
    fireEvent.click(screen.getByRole("button", { name: "Background" }));
    expect(screen.getByRole("button", { name: "Background" }).getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: "Background" }));
    fireEvent.click(screen.getByRole("button", { name: "Edit Glass in Background" }));
    expect(tab("Background").getAttribute("aria-selected")).toBe("true");
    await waitFor(() => expect(document.activeElement?.closest('[data-gnx-leaf="background.glass"]')).not.toBeNull());

    fireEvent.click(screen.getByRole("button", { name: "Back to Theme" }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Edit Glass in Background" })));
    expect((screen.getByRole("combobox", { name: "Show" }) as HTMLSelectElement).value).toBe("edits");
    expect(screen.getByRole("button", { name: "Background" }).getAttribute("aria-expanded")).toBe("true");
    expect(tab("Theme").getAttribute("aria-selected")).toBe("true");
    expect(screen.queryByRole("button", { name: "Back to Theme" })).toBeNull();
  });

  it("if the edit took the row out of the filter, focus goes to the nearest row left, or the filter", async () => {
    const { store } = await load({ edited: true });
    fireEvent.change(screen.getByRole("combobox", { name: "Show" }), { target: { value: "edits" } });
    fireEvent.click(screen.getByRole("button", { name: "Edit Glass in Background" }));
    await waitFor(() => expect(document.activeElement?.closest('[data-gnx-leaf="background.glass"]')).not.toBeNull());
    store.transact((tx) => tx.write({ expected: null, inherit: ["background.glass"], cause: "edit" }));
    fireEvent.click(screen.getByRole("button", { name: "Back to Theme" }));
    await waitFor(() => expect(document.activeElement).toBe(document.querySelector('[data-gnx-row="background.fit"]')));

    fireEvent.click(screen.getByRole("button", { name: "Edit Fit in Background" }));
    await waitFor(() => expect(document.activeElement?.closest('[data-gnx-leaf="background.fit"]')).not.toBeNull());
    store.transact((tx) => tx.write({ expected: null, inherit: ["background.fit"], cause: "edit" }));
    fireEvent.click(screen.getByRole("button", { name: "Back to Theme" }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("combobox", { name: "Show" })));
  });

  it("choosing another view by tab drops Back to Theme", async () => {
    await load({ edited: true });
    fireEvent.click(screen.getByRole("button", { name: "Edit Glass in Background" }));
    await screen.findByRole("button", { name: "Back to Theme" });
    fireEvent.click(tab("Chat"));
    await shows("chat");
    fireEvent.click(tab("Background"));
    await shows("background");
    expect(screen.queryByRole("button", { name: "Back to Theme" })).toBeNull();
  });

  it("a plain tab change back to Theme keeps its filter but leaves focus on the tab", async () => {
    await load({ edited: true });
    fireEvent.change(screen.getByRole("combobox", { name: "Show" }), { target: { value: "edits" } });
    fireEvent.click(tab("Background"));
    await shows("background");
    tab("Theme").focus();
    fireEvent.click(tab("Theme"));
    await screen.findByRole("combobox", { name: "Show" });
    expect((screen.getByRole("combobox", { name: "Show" }) as HTMLSelectElement).value).toBe("edits");
    expect(document.activeElement).toBe(tab("Theme"));
  });
});
