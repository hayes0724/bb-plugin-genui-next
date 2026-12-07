// @vitest-environment jsdom
// The theme's settings section: one render per distinct view deriveInstall
// produces over its whole input space, fed from deriveInstall itself; the
// engine line's literal words for a palette with and without a preset; and
// navigation, refresh, and recovery when the status can't be read.
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { act, cleanup } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEADLINE_MS, type Receipt } from "./install-hook";
import { deriveInstall, PENDING_GRACE_MS, selectionKind, type EngineView, type InstallFacts, type InstallStatus, type PresetFeature } from "./install-status";
import { ENGINE_TEXT, ENGINE_URL, featureText, HISTORY_TEXT, InstallSection, stateText } from "./theme-app";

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
const ENGINES: Record<EngineView["state"], EngineView> = {
  absent: { state: "absent" },
  disabled: { state: "disabled" },
  "not-running": { state: "not-running", status: "error" },
  running: { state: "running", status: "running" },
};
/** dawn's preset as the background alone, as several features, and as something this template can't name. dusk has none. */
const PRESET_SETS: Array<Record<string, PresetFeature[]>> = [{ dawn: ["background"] }, { dawn: ["background", "chat", "genui"] }, { dawn: [] }];

type Facts = Omit<InstallFacts, "pluginId" | "palettes" | "now"> & { palettes?: Array<{ id: string; name: string }> };
function statusFor(input: Facts): InstallStatus {
  const list = input.palettes ?? palettes;
  const facts: InstallFacts = { ...input, pluginId: PKG, palettes: list.map((palette) => palette.id), now: NOW };
  return {
    firstInstall: { palette: facts.firstInstall, target: facts.firstInstall === null ? null : full(facts.firstInstall) },
    receipt: facts.receipt as Record<string, unknown> | null,
    selection: { themeId: facts.themeId, kind: selectionKind(facts) },
    engine: facts.engine,
    palettes: list,
    view: deriveInstall(facts),
  };
}

/** Every distinct view over the input space, each with one status that produces it. */
const distinct = new Map<string, InstallStatus>();
for (const presets of PRESET_SETS) {
  for (const firstInstall of ["dawn", null]) {
    for (const value of RECEIPTS) {
      for (const themeId of [full("dawn"), full("dusk"), "nord"]) {
        for (const engine of Object.values(ENGINES)) {
          const status = statusFor({ receipt: value, themeId, firstInstall, presets, engine });
          const key = JSON.stringify({ ...status.view, refetchAt: status.view.refetchAt === null ? null : "set" });
          if (!distinct.has(key)) distinct.set(key, status);
        }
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

  it("covers more than 30 distinct views", () => {
    expect(distinct.size).toBeGreaterThan(30);
  });

  // One test per view, so each stays short under load.
  it.each([...distinct.entries()])("renders view %s with its words and actions", async (_, status) => {
    const slot = render(status);
    const { view } = status;
    expect((await slot.findByRole("status")).textContent).toBe(stateText(status));
    if (view.history !== null) expect(slot.getByText(HISTORY_TEXT[view.history](status))).toBeTruthy();
    expect(slot.getByText(ENGINE_TEXT[view.engine.key](status))).toBeTruthy();
    const open = slot.queryByRole("button", { name: "Open Appearance" });
    expect(open !== null).toBe(view.action !== null);
    if (view.action !== null) expect(slot.getByText(`Choose ${palettes.find((p) => p.id === view.action!.palette)!.name} in Appearance.`)).toBeTruthy();
    const plugins = slot.queryByRole("button", { name: "Open plugins" });
    expect(plugins !== null).toBe(view.engine.action === "open-plugins");
    const get = slot.queryByRole("link", { name: "Get GenUI Next" });
    expect(get !== null).toBe(view.engine.action === "get-engine");
    if (get !== null) expect(get.getAttribute("href")).toBe(ENGINE_URL);
    expect(slot.queryByText(/full look/)).toBeNull();
    expect(slot.inspection.rpcCalls.every((call) => call.method === "install.status")).toBe(true);
  });

  describe("says only what the palette's preset supplies", () => {
    const sample = [
      { id: "sample", name: "Sample" },
      { id: "sample-plain", name: "Sample Plain" },
    ];
    const at = (palette: string, engine: EngineView) =>
      render(statusFor({ receipt: null, themeId: `plugin:${PKG}:${palette}`, firstInstall: "sample", presets: { sample: ["background"] }, engine, palettes: sample }));
    const rows: Array<[palette: string, engine: EngineView["state"], line: string, link: boolean]> = [
      ["sample", "running", "GenUI Next → Theme shows whether Sample's background applied.", false],
      ["sample", "absent", "Install GenUI Next to use Sample's background.", true],
      ["sample-plain", "running", "Choosing Sample Plain applies its BB colours and keeps your current background and other GenUI Next settings.", false],
      ["sample-plain", "disabled", "Choosing Sample Plain applies its BB colours and keeps your current background and other GenUI Next settings.", false],
      ["sample-plain", "not-running", "Choosing Sample Plain applies its BB colours and keeps your current background and other GenUI Next settings.", false],
      ["sample-plain", "absent", "Sample Plain applies its BB colours without GenUI Next.", false],
    ];
    it.each(rows)("%s selected, engine %s: %s", async (palette, engine, line, link) => {
      const slot = at(palette, ENGINES[engine]);
      expect((await slot.findByRole("status")).textContent).toBe(`In use: ${palette === "sample" ? "Sample" : "Sample Plain"}.`);
      expect(slot.getByText(line)).toBeTruthy();
      expect(slot.queryByRole("link", { name: "Get GenUI Next" }) !== null).toBe(link);
      expect(slot.queryByRole("button", { name: "Open plugins" })).toBeNull();
    });

    it("names the palette offered when another theme is selected", async () => {
      const slot = render(statusFor({ receipt: receipt({ target: `plugin:${PKG}:sample` }), themeId: "nord", firstInstall: "sample", presets: { sample: ["background"] }, engine: ENGINES.disabled, palettes: sample }));
      expect((await slot.findByRole("status")).textContent).toBe("Not in use.");
      expect(slot.getByText("Selected when installed; a different theme is now selected.")).toBeTruthy();
      expect(slot.getByText("Choose Sample in Appearance.")).toBeTruthy();
      expect(slot.getByText("GenUI Next is turned off. Turn it on to use Sample's background.")).toBeTruthy();
    });

    it("links to the engine's public page", () => {
    expect(ENGINE_URL).toBe("https://github.com/hayes0724/bb-plugin-genui-next");
  });

  it("lists several features, and says preset when it can't tell", () => {
      expect(featureText(["background"])).toBe("background");
      expect(featureText(["background", "chat"])).toBe("background and chat styling");
      expect(featureText(["background", "chat", "genui"])).toBe("background, chat styling and generative UI styling");
      expect(featureText(["fonts"])).toBe("fonts");
      expect(featureText(["background", "chat", "fonts", "genui"])).toBe("background, chat styling, fonts and generative UI styling");
      expect(featureText([])).toBe("preset");
    });
  });

  it("Open Appearance and Open plugins navigate; nothing selects a palette", async () => {
    const status = statusFor({ receipt: null, themeId: "nord", firstInstall: "dawn", presets: { dawn: ["background"] }, engine: ENGINES.disabled });
    const slot = render(status);
    expect(await slot.findByText("Choose Dawn in Appearance.")).toBeTruthy();
    slot.getByRole("button", { name: "Open Appearance" }).click();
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
    const base = { firstInstall: "dawn", presets: { dawn: ["background"] as PresetFeature[] }, engine: ENGINES.running };
    let current = statusFor({ ...base, receipt: attempted, themeId: "nord" });
    const slot = render(() => current);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(slot.getByRole("status").textContent).toBe("Not in use yet.");
    expect(slot.getByText("Finishing the install…")).toBeTruthy();
    current = statusFor({ ...base, receipt: { ...attempted, outcome: "selected" }, themeId: full("dawn") });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DEADLINE_MS + PENDING_GRACE_MS);
    });
    expect(slot.getByRole("status").textContent).toBe("In use: Dawn.");
    expect(slot.inspection.rpcCalls).toHaveLength(2);
  });

  it("when the first read fails: an alert, Try again that only re-reads, and Open Appearance", async () => {
    let fail = true;
    const status = statusFor({ receipt: receipt({}), themeId: full("dawn"), firstInstall: "dawn", presets: { dawn: ["background"] }, engine: ENGINES.running });
    const slot = renderSlot({ component: InstallSection }, {}, {
      rpc: {
        "install.status": () => {
          if (fail) throw new Error("plugin is restarting");
          return status;
        },
      } as never,
    });
    expect((await slot.findByRole("alert")).textContent).toBe("This theme's status couldn't be read: plugin is restarting");
    expect(slot.getByText("You can still choose its palettes in Appearance.")).toBeTruthy();
    slot.getByRole("button", { name: "Open Appearance" }).click();
    expect(slot.inspection.navigateCalls).toEqual([{ method: "experimental_toSettings", target: { section: "appearance" } }]);
    fail = false;
    await act(async () => {
      slot.getByRole("button", { name: "Try again" }).click();
    });
    expect((await slot.findByRole("status")).textContent).toBe("In use: Dawn.");
    expect(slot.queryByRole("alert")).toBeNull();
    expect(slot.inspection.rpcCalls.map((call) => call.method)).toEqual(["install.status", "install.status"]);
  });

  it("when a refresh fails: the status it keeps is marked last known, with Try again", async () => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    let fail = false;
    const status = statusFor({ receipt: receipt({}), themeId: full("dawn"), firstInstall: "dawn", presets: { dawn: ["background"] }, engine: ENGINES.running });
    const slot = renderSlot({ component: InstallSection }, {}, {
      rpc: {
        "install.status": () => {
          if (fail) throw new Error("timed out");
          return status;
        },
      } as never,
    });
    expect((await slot.findByRole("status")).textContent).toBe("In use: Dawn.");
    fail = true;
    vi.setSystemTime(NOW + 5_000);
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect((await slot.findByRole("alert")).textContent).toBe("Couldn't refresh this theme's status: timed out. Showing the last known status.");
    expect(slot.getByRole("status").textContent).toBe("Last known: In use: Dawn.");
    fail = false;
    await act(async () => {
      slot.getByRole("button", { name: "Try again" }).click();
    });
    expect((await slot.findByRole("status")).textContent).toBe("In use: Dawn.");
    expect(slot.queryByRole("alert")).toBeNull();
    expect(slot.inspection.rpcCalls).toHaveLength(3);
  });
});
