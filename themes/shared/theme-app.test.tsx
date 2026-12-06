// @vitest-environment jsdom
// The theme's settings section: one render
// per distinct view deriveInstall produces over its whole input space, fed
// from deriveInstall itself, plus navigation, refresh and failure.
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { act, cleanup } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEADLINE_MS, type Receipt } from "./install-hook";
import { deriveInstall, PENDING_GRACE_MS, selectionKind, type EngineView, type InstallFacts, type InstallStatus } from "./install-status";
import { ENGINE_TEXT, ENGINE_URL, HISTORY_TEXT, InstallSection, stateText } from "./theme-app";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const PKG = "theme-x";
const NOW = Date.parse("2026-12-06T12:00:00.000Z");
const full = (id: string) => `plugin:${PKG}:${id}`;
const palettes = [
  { id: "dawn", name: "Dawn" },
  { id: "dusk", name: "Dusk" },
];
const receipt = (patch: Partial<Receipt>): Receipt => ({
  schema: 1,
  attemptId: "a1",
  packageId: PKG,
  attemptedVersion: "1.0.0",
  attemptedAt: new Date(NOW - 60_000).toISOString(),
  target: full("dawn"),
  initialThemeId: "default",
  eventsLive: true,
  connectMs: 3,
  outcome: "selected",
  ...patch,
});
const RECEIPTS: Array<Receipt | null> = [
  null,
  receipt({ outcome: "attempted", attemptedAt: new Date(NOW).toISOString() }),
  receipt({ outcome: "attempted" }),
  receipt({ outcome: "selected" }),
  ...(["selection-changed", "config-changed", "deadline", "unloaded", "superseded-attempt"] as const).map((reason) => receipt({ outcome: "abandoned", reason })),
  ...(["setter-error", "read-error", "undeclared-palette"] as const).map((reason) => receipt({ outcome: "failed", reason, message: "HTTP 400" })),
];
const ENGINES: EngineView[] = [{ state: "absent" }, { state: "disabled" }, { state: "not-running", status: "error" }, { state: "running", status: "running" }];

function statusFor(facts: InstallFacts): InstallStatus {
  return {
    firstInstall: { palette: facts.firstInstall, target: facts.firstInstall === null ? null : full(facts.firstInstall) },
    receipt: facts.receipt as Record<string, unknown> | null,
    selection: { themeId: facts.themeId, kind: selectionKind(facts) },
    engine: facts.engine,
    palettes,
    view: deriveInstall(facts),
  };
}

/** Every distinct view over the input space, each with one status that produces it. */
const distinct = new Map<string, InstallStatus>();
for (const firstInstall of ["dawn", null]) {
  for (const value of RECEIPTS) {
    for (const themeId of [full("dawn"), full("dusk"), "nord"]) {
      for (const engine of ENGINES) {
        const status = statusFor({ receipt: value, themeId, pluginId: PKG, palettes: ["dawn", "dusk"], firstInstall, engine, now: NOW });
        const key = JSON.stringify({ ...status.view, refetchAt: status.view.refetchAt === null ? null : "set" });
        if (!distinct.has(key)) distinct.set(key, status);
      }
    }
  }
}

const render = (status: InstallStatus | (() => InstallStatus)) =>
  renderSlot({ component: InstallSection }, {}, { pluginId: PKG, rpc: { "install.status": () => (typeof status === "function" ? status() : status) } as never });

describe("the install section", () => {
  it("is the theme's one settings section", async () => {
    const app = await loadPluginApp(async () => ({ default: (await import("./theme-app")).themeApp() }));
    expect(app.settingsSections.map((section) => section.id)).toEqual(["install"]);
    expect(app.settingsSections[0]!.title).toBe("Theme");
  });

  it(`renders each of the ${distinct.size} distinct views with its words and actions`, async () => {
    expect(distinct.size).toBeGreaterThan(30);
    for (const status of distinct.values()) {
      const slot = render(status);
      const { view } = status;
      expect((await slot.findByRole("status")).textContent).toBe(stateText(status));
      if (view.history !== null) expect(slot.getByText(HISTORY_TEXT[view.history](status))).toBeTruthy();
      expect(slot.getByText(ENGINE_TEXT[view.engine.key as keyof typeof ENGINE_TEXT](status))).toBeTruthy();
      const use = slot.queryByRole("button", { name: /^Use / });
      expect(use !== null).toBe(view.action !== null);
      const plugins = slot.queryByRole("button", { name: "Open plugins" });
      expect(plugins !== null).toBe(view.engine.action === "open-plugins");
      const get = slot.queryByRole("link", { name: "Get GenUI Next" });
      expect(get !== null).toBe(view.engine.action === "get-engine");
      if (get !== null) expect(get.getAttribute("href")).toBe(ENGINE_URL);
      expect(slot.inspection.rpcCalls.every((call) => call.method === "install.status")).toBe(true);
      slot.unmount();
    }
  });

  it("names the palette in use, and only says the engine applies the look while it is", async () => {
    const inUse = render(statusFor({ receipt: receipt({}), themeId: full("dusk"), pluginId: PKG, palettes: ["dawn", "dusk"], firstInstall: "dawn", engine: ENGINES[3]!, now: NOW }));
    expect((await inUse.findByRole("status")).textContent).toBe("In use: Dusk.");
    expect(inUse.getByText(/applies this theme's full look/)).toBeTruthy();
    inUse.unmount();
    const away = render(statusFor({ receipt: receipt({ outcome: "abandoned", reason: "config-changed" }), themeId: "nord", pluginId: PKG, palettes: ["dawn", "dusk"], firstInstall: "dawn", engine: ENGINES[3]!, now: NOW }));
    expect((await away.findByRole("status")).textContent).toBe("Not in use.");
    expect(away.queryByText(/applies this theme's full look/)).toBeNull();
    expect(away.getByText("Your settings changed while it installed, so your choice was kept.")).toBeTruthy();
  });

  it("Use opens Appearance; Open plugins opens the plugin settings; nothing selects a palette", async () => {
    const status = statusFor({ receipt: null, themeId: "nord", pluginId: PKG, palettes: ["dawn", "dusk"], firstInstall: "dawn", engine: ENGINES[1]!, now: NOW });
    const slot = render(status);
    (await slot.findByRole("button", { name: "Use Dawn in Appearance" })).click();
    slot.getByRole("button", { name: "Open plugins" }).click();
    expect(slot.inspection.navigateCalls).toEqual([
      { method: "experimental_toSettings", target: { section: "appearance" } },
      { method: "experimental_toSettings", target: { section: "plugins" } },
    ]);
    expect(slot.inspection.rpcCalls.map((call) => call.method)).toEqual(["install.status"]);
  });

  it("re-reads a pending attempt once, when it is surely over", async () => {
    vi.useFakeTimers({ now: NOW, toFake: ["setTimeout", "clearTimeout", "Date"] });
    const attempted = receipt({ outcome: "attempted", attemptedAt: new Date(NOW).toISOString() });
    let current = statusFor({ receipt: attempted, themeId: "nord", pluginId: PKG, palettes: ["dawn", "dusk"], firstInstall: "dawn", engine: ENGINES[3]!, now: NOW });
    const slot = render(() => current);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(slot.getByRole("status").textContent).toBe("Not in use yet.");
    expect(slot.getByText("Finishing the install…")).toBeTruthy();
    current = statusFor({ receipt: { ...attempted, outcome: "selected" }, themeId: full("dawn"), pluginId: PKG, palettes: ["dawn", "dusk"], firstInstall: "dawn", engine: ENGINES[3]!, now: NOW });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DEADLINE_MS + PENDING_GRACE_MS);
    });
    expect(slot.getByRole("status").textContent).toBe("In use: Dawn.");
    expect(slot.inspection.rpcCalls).toHaveLength(2);
  });

  it("shows a read failure as an alert", async () => {
    const slot = renderSlot({ component: InstallSection }, {}, { rpc: { "install.status": () => { throw new Error("plugin is restarting"); } } as never });
    expect((await slot.findByRole("alert")).textContent).toBe("This theme's status couldn't be read: plugin is restarting");
  });
});
