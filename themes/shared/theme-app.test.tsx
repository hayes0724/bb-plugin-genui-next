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

/** BB's realtime events, for rows that send none. */
const QUIET = { subscribe: () => () => {} } as never;

const render = (status: InstallStatus | (() => InstallStatus)) =>
  renderSlot({ component: InstallSection }, {}, { pluginId: PKG, rpc: { "install.status": () => (typeof status === "function" ? status() : status) } as never, sdk: QUIET });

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
      sdk: QUIET,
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
      sdk: QUIET,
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

describe("a selection made elsewhere (the CLI, another window)", () => {
  type Listener = (payload: unknown) => void;
  type Connection = { state: "connected" | "connecting" | "disconnected"; reconnected: boolean; reconnectDelayMs: number | null };
  /**
   * BB's realtime client (0.51), faked where the section depends on it: a
   * system frame reaches every system:changed listener and, when it carries
   * config-changed, every system:config-changed listener too; a new
   * realtime:connection listener is sent the last connection event in a
   * microtask.
   */
  function bbEvents(last: Connection | null = null) {
    const listeners = new Map<string, Set<Listener>>();
    const order: string[] = [];
    const subscribe = vi.fn(({ event, callback }: { event: string; callback: Listener }) => {
      order.push(`subscribe ${event}`);
      const set = listeners.get(event) ?? new Set<Listener>();
      listeners.set(event, set);
      set.add(callback);
      if (event === "realtime:connection" && last !== null) {
        const replayed = last;
        queueMicrotask(() => set.has(callback) && last === replayed && callback(replayed));
      }
      return () => void set.delete(callback);
    });
    const send = (event: string, payload: unknown) => {
      for (const callback of [...(listeners.get(event) ?? [])]) callback(payload);
    };
    const frame = (changes: string[]) =>
      act(async () => {
        const payload = { entity: "system", changes };
        send("system:changed", payload);
        if (changes.includes("config-changed")) send("system:config-changed", payload);
      });
    const connection = (event: Connection) =>
      act(async () => {
        last = event;
        send("realtime:connection", event);
      });
    const live = () => [...listeners.entries()].filter(([, set]) => set.size > 0).map(([event]) => event).sort();
    return { subscribe, frame, connection, live, order };
  }
  /** install.status answers the test releases one by one, in any order. */
  function heldReads(order?: string[]) {
    const reads: Array<{ resolve(status: InstallStatus): void; reject(error: Error): void }> = [];
    const handler = () => {
      order?.push("read");
      return new Promise<InstallStatus>((resolve, reject) => reads.push({ resolve, reject }));
    };
    const answer = (i: number, status: InstallStatus) => act(async () => reads[i]!.resolve(status));
    const fail = (i: number, message: string) => act(async () => reads[i]!.reject(new Error(message)));
    return { handler, reads, answer, fail };
  }
  const CONFIG = ["config-changed"];
  const connected = (reconnected: boolean): Connection => ({ state: "connected", reconnected, reconnectDelayMs: null });
  const base = { receipt: receipt({}), firstInstall: "dawn", presets: { dawn: ["background"] as PresetFeature[] }, engine: ENGINES.running };
  const DAWN = statusFor({ ...base, themeId: full("dawn") });
  const DUSK = statusFor({ ...base, themeId: full("dusk") });
  const mount = (events: ReturnType<typeof bbEvents>, read: () => Promise<InstallStatus> | InstallStatus) =>
    renderSlot({ component: InstallSection }, {}, { pluginId: PKG, rpc: { "install.status": read } as never, sdk: { subscribe: events.subscribe } as never });
  const headline = (slot: ReturnType<typeof mount>) => slot.getByRole("status").textContent;
  const reads = (slot: ReturnType<typeof mount>) => slot.inspection.rpcCalls.filter((call) => call.method === "install.status").length;

  it.each([
    ["a theme selection's config frame", CONFIG],
    ["any other system frame", ["plugins-changed"]],
  ])("re-reads once on %s: the headline and the engine line follow, with no focus or reload", async (_, changes) => {
    const events = bbEvents();
    let current = DAWN;
    const slot = mount(events, () => current);
    expect((await slot.findByRole("status")).textContent).toBe("In use: Dawn.");
    expect(slot.getByText("GenUI Next → Theme shows whether Dawn's background applied.")).toBeTruthy();
    current = DUSK;
    await events.frame(changes);
    expect(headline(slot)).toBe("In use: Dusk.");
    expect(slot.getByText("Choosing Dusk applies its BB colours and keeps your current background and other GenUI Next settings.")).toBeTruthy();
    expect(reads(slot)).toBe(2);
  });

  it("subscribes before its first read", async () => {
    const events = bbEvents();
    const held = heldReads(events.order);
    mount(events, held.handler);
    await act(async () => {});
    expect(events.order).toEqual(["subscribe system:changed", "subscribe realtime:connection", "read"]);
  });

  it("drops a read that answers after a newer one", async () => {
    const events = bbEvents();
    const held = heldReads();
    const slot = mount(events, held.handler);
    await held.answer(0, DAWN);
    await events.frame(CONFIG);
    await events.frame(CONFIG);
    await held.answer(2, DUSK);
    expect(headline(slot)).toBe("In use: Dusk.");
    await held.answer(1, DAWN);
    expect(headline(slot)).toBe("In use: Dusk.");
  });

  it("keeps the newer read when the older answers first", async () => {
    const events = bbEvents();
    const held = heldReads();
    const slot = mount(events, held.handler);
    await held.answer(0, DAWN);
    await events.frame(CONFIG);
    await events.frame(["plugins-changed"]);
    await held.answer(1, DAWN);
    expect(headline(slot)).toBe("In use: Dawn.");
    await held.answer(2, DUSK);
    expect(headline(slot)).toBe("In use: Dusk.");
  });

  it("shows no error for an older read that fails after a newer one answered", async () => {
    const events = bbEvents();
    const held = heldReads();
    const slot = mount(events, held.handler);
    await held.answer(0, DAWN);
    await events.frame(CONFIG);
    await events.frame(CONFIG);
    await held.answer(2, DUSK);
    await held.fail(1, "timed out");
    expect(slot.queryByRole("alert")).toBeNull();
    expect(headline(slot)).toBe("In use: Dusk.");
  });

  it("through an outage, re-reads once, when connected: not on disconnected, nor on each connecting attempt", async () => {
    const events = bbEvents();
    let current = DAWN;
    const slot = mount(events, () => current);
    expect((await slot.findByRole("status")).textContent).toBe("In use: Dawn.");
    await events.connection({ state: "disconnected", reconnected: false, reconnectDelayMs: 1000 });
    await events.connection({ state: "connecting", reconnected: true, reconnectDelayMs: null });
    await events.connection({ state: "disconnected", reconnected: false, reconnectDelayMs: 2000 });
    await events.connection({ state: "connecting", reconnected: true, reconnectDelayMs: null });
    expect(reads(slot)).toBe(1);
    current = DUSK;
    await events.connection(connected(true));
    expect(headline(slot)).toBe("In use: Dusk.");
    expect(reads(slot)).toBe(2);
  });

  it("catches a selection made before the first connection: BB delivers system frames only from then", async () => {
    const events = bbEvents();
    const held = heldReads();
    const slot = mount(events, held.handler);
    await held.answer(0, DAWN);
    expect(headline(slot)).toBe("In use: Dawn.");
    // The selection changes to dusk before the socket opens: no frame reaches the section.
    await events.connection({ state: "connecting", reconnected: false, reconnectDelayMs: null });
    await events.connection(connected(false));
    await held.answer(1, DUSK);
    expect(headline(slot)).toBe("In use: Dusk.");
  });

  it("re-reads on the connection event BB replays to a new listener when the socket is already open", async () => {
    const events = bbEvents(connected(false));
    let current = DAWN;
    const slot = mount(events, () => {
      const answer = current;
      current = DUSK;
      return answer;
    });
    await act(async () => {});
    expect(reads(slot)).toBe(2);
    expect(headline(slot)).toBe("In use: Dusk.");
  });

  it("drops both subscriptions when it unmounts, and a late answer or failure then sets nothing", async () => {
    const events = bbEvents();
    const held = heldReads();
    const slot = mount(events, held.handler);
    await held.answer(0, DAWN);
    await events.frame(CONFIG);
    expect(events.live()).toEqual(["realtime:connection", "system:changed"]);
    await events.frame(CONFIG);
    slot.lifecycle.unmount();
    expect(events.live()).toEqual([]);
    await held.answer(1, DUSK);
    await held.fail(2, "late");
  });
});
